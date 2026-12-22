// `crew brief ... --start`: the short message an agent starts from, which names the command that prints its brief. The
// real command runs here, in a git worktree of a made-up project, as an agent runs it. Only `gh` is a stand-in: a small
// program that answers from a made-up board. Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-start-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');

const { CREW, KIT, briefCommand, startMessage, starts } = await import('../lib/briefs.mjs');
const { jobReportComment, marker } = await import('../lib/model.mjs');

// ---- the made-up project -------------------------------------------------------------------------------------------

const SHA = 'd'.repeat(40);
const AT = '2026-06-01T12:00:00.000Z';
// As long as GitHub lets a title be, so the limit on the message's length is tested at its worst.
const LONG = `A task with ${'a very long title '.repeat(20)}`.slice(0, 256);
const said = (body) => ({ body, createdAt: AT, authorAssociation: 'OWNER' });
const issue = (number, title, labels, { body = '## Goal\n\nSomething small.\n', comments = [], state = 'OPEN' } = {}) => ({ number, title, url: `https://example.test/${number}`, createdAt: AT, updatedAt: AT, author: { __typename: 'User', login: 'acme' }, state, labels, body, comments });

const board = {
  sha: SHA,
  issues: [
    issue(1, 'Playbook', ['playbook'], { body: '## Everyone\n\nBe kind to the build.\n\n## After a merge\n\n1. Run the tests.\n2. Clear the old folders.\n' }),
    issue(12, LONG, ['task', 'in-progress'], { comments: [said(`Reserved. ${marker('run', { role: 'worker', at: AT })}`)] }),
    issue(13, 'Show the field', ['task', 'ready']),
    issue(14, 'Document the field', ['task', 'ready']),
    issue(15, 'Add the footer', ['task', 'in-review']),
    issue(20, 'Move the data', ['task', 'job', 'in-review'], { comments: [said(jobReportComment('done', 'Moved.', AT))] }),
    issue(30, 'Which colour?', ['needs-owner'], { body: 'Red or blue?' }),
    issue(31, 'Which size?', ['needs-owner'], { body: 'Large or small?' }),
    issue(99, 'Finished', ['task'], { state: 'CLOSED' }),
  ],
  prs: [{ number: 40, title: LONG, url: 'https://example.test/pr/40', body: 'Closes #15', headRefName: 't/15-add-the-footer', headRefOid: 'f'.repeat(40), isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: AT, closingIssuesReferences: [{ number: 15 }], statusCheckRollup: [], comments: [], state: 'OPEN' }],
};

const fakeGh = `
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const b = JSON.parse(readFileSync(process.env.FAKE_BOARD, 'utf8'));
const ok = (value) => { process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value)); process.exit(0); };
const no = (why) => { process.stderr.write(why); process.exit(1); };
const node = (i) => ({ ...i, labels: { nodes: i.labels.map((name) => ({ name })) }, comments: { totalCount: i.comments.length, nodes: i.comments } });
const [a, c, n] = args;
if (a === 'repo') ok('PRIVATE');
if (a === 'pr' && c === 'list') ok(b.prs);
if (a === 'pr' && c === 'view') { const p = b.prs.find((x) => String(x.number) === n); p ? ok(p) : no('no such pull request'); }
if (a === 'issue' && c === 'view') ok({ comments: b.issues.find((i) => String(i.number) === n).comments });
if (a === 'api' && c.includes('/statuses')) ok([]);
if (a === 'api' && c.includes('/compare/')) ok({ ahead_by: 0, files: [] });
if (a === 'api' && c.includes('/git/ref/heads/')) ok({ object: { sha: b.sha } });
if (a === 'api' && c.includes('/commits/')) ok(b.sha);
if (c !== 'graphql') no('unexpected request: ' + args.join(' '));
const query = args.find((x) => x.startsWith('query=')).slice(6);
const op = /^query (\\w+)/.exec(query)[1];
const repository = {};
if (op === 'DefaultBranchFile') repository.defaultBranchRef = { name: 'main', target: { oid: b.sha, file: { object: { text: '{"checks":["npm test"]}' } } } };
else if (op === 'AfterMergeHistory') repository.ref = { target: { history: { nodes: [{ oid: b.sha, messageHeadline: 'Add the footer', status: null }] } } };
else if (op === 'IssuesByNumber') for (const m of query.matchAll(/i(\\d+): issue\\(/g)) { const i = b.issues.find((x) => x.number === Number(m[1])); if (i) repository['i' + m[1]] = node(i); }
else for (const m of query.matchAll(/(\\w+): issues\\(states: (\\w+)[^{]*(?:\\{[^}]*\\}[^{)]*(?:labels: (\\[[^\\]]*\\]))?)?\\)/g)) {
  const labels = m[3] ? JSON.parse(m[3]) : null;
  repository[m[1]] = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: b.issues.filter((i) => i.state === m[2] && (!labels || i.labels.some((l) => labels.includes(l)))).map(node) };
}
ok({ data: { repository } });
`;

// Loaded before crew: every \`gh\` it starts becomes the program above. \`git\` stays the real one.
const preload = `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
for (const name of ['spawn', 'spawnSync']) {
  const real = cp[name];
  cp[name] = (cmd, args, opts) => (cmd === 'gh' ? real(process.execPath, [process.env.FAKE_GH, ...args], opts) : real(cmd, args, opts));
}
syncBuiltinESMExports();
`;

const file = (name, text) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
const gh = file('gh.mjs', fakeGh);
const hook = file('preload.mjs', preload);
const boardFile = file('board.json', JSON.stringify(board));

// A folder with a space in its name, and a worktree of it: where an agent stands when it runs the command.
const main = join(dir, 'main project');
const tree = join(dir, 'a worktree');
const git = (args, cwd = main) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
mkdirSync(main);
git(['init', '-q']);
git(['remote', 'add', 'origin', 'https://github.com/acme/tools.git']);
git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'start']);
git(['worktree', 'add', '-q', '--detach', tree]);

// Every run has a machine folder of its own, so runs side by side share nothing.
let runs = 0;
function crew(args, { cwd = tree, from = boardFile } = {}) {
  runs += 1;
  const env = { ...process.env, CREW_HOME: join(dir, `home ${runs}`), FAKE_GH: gh, FAKE_BOARD: from };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', pathToFileURL(hook).href, `${KIT}/bin/crew.mjs`, ...args], { cwd, encoding: 'utf8', env, windowsHide: true }, (e, stdout, stderr) =>
      resolve({ code: e ? e.code : 0, out: stdout.trimEnd(), err: stderr.trim() }));
  });
}

/** The words of the command a start message names, after crew itself. */
function commandIn(message) {
  const line = message.split('\n').find((l) => l.startsWith(CREW));
  assert.ok(line, `the message names crew by its full path:\n${message}`);
  return [...line.slice(CREW.length).matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => (m[1] === undefined ? m[2] : JSON.parse(`"${m[1]}"`)));
}
const endings = (text) => text.split('\n').filter((l) => l.startsWith('RESULT: '));

// ---- every form ----------------------------------------------------------------------------------------------------

const WORKER = ['RESULT: pr=<url of the pull request>', 'RESULT: question=#<number of the question you raised>', 'RESULT: blocked=<one-line reason>'];
const JOB = ['RESULT: report=done', 'RESULT: report=failed', ...WORKER.slice(1)];
const REVIEWER = ['RESULT: approved', 'RESULT: rejected', 'RESULT: failed=<one-line reason you could not finish the review>'];

// What is asked, the command the message must name (the same words when null), who the agent is, and its last lines.
const FORMS = [
  { ask: ['worker', '12'], who: `You are a crew worker on acme/tools, for task #12 "${LONG}".`, ends: WORKER },
  { ask: ['worker', '12', '--also', '13,14'], who: `You are a crew worker on acme/tools, for task #12 "${LONG}", together with #13 and #14.`, ends: WORKER },
  { ask: ['worker', '20'], who: 'You are a crew worker on acme/tools, for job #20 "Move the data".', ends: JOB },
  { ask: ['reviewer', '40'], who: `You are a crew reviewer on acme/tools, for pull request #40 "${LONG}".`, ends: REVIEWER },
  { ask: ['reviewer', '--job', '20'], who: 'You are a crew reviewer on acme/tools, for the report on job #20 "Move the data".', ends: REVIEWER },
  { ask: ['rework', '40'], who: `You are a crew worker on acme/tools, for pull request #40 "${LONG}", which needs more work before it can merge.`, ends: WORKER },
  { ask: ['rework', '40', '--reason', 'conflict'], who: `You are a crew worker on acme/tools, for pull request #40 "${LONG}", which needs more work before it can merge.`, ends: WORKER },
  { ask: ['rework', '--job', '20'], who: 'You are a crew worker on acme/tools, for job #20 "Move the data", whose report did not pass review.', ends: JOB },
  { ask: ['after-merge', '--sha', SHA], who: `You are the crew after-merge agent on acme/tools, for commit ${SHA} on main.`, ends: ['RESULT: ok', 'RESULT: broken=<one-line reason>', 'RESULT: blocked=<one-line reason>'] },
  // Left to the head: the message pins the commit, so a merge in between does not move it.
  { ask: ['after-merge'], names: ['after-merge', '--sha', SHA], who: `You are the crew after-merge agent on acme/tools, for commit ${SHA} on main.`, ends: ['RESULT: ok', 'RESULT: broken=<one-line reason>', 'RESULT: blocked=<one-line reason>'] },
  { ask: ['round'], who: 'You are the crew manager for acme/tools, for one manager round.', ends: [] },
  { ask: ['inbox'], who: 'You are the crew manager for acme/tools, for the open questions that work is waiting on: #30 and #31.', ends: [] },
];

// Each form runs the command three times, so a few forms go side by side.
describe('every form of crew brief', { concurrency: 4 }, () => {
  for (const { ask, names = ask, who, ends } of FORMS) {
    test(`crew brief ${ask.join(' ')} --start prints a short message whose command prints the brief`, async () => {
      const [start, plain] = await Promise.all([crew(['brief', ...ask, '--start']), crew(['brief', ...ask])]);
      assert.equal(start.code, 0, start.err);
      assert.ok(start.out.length < 1200, `${start.out.length} characters`);
      assert.equal(start.out.split('\n')[0], who);
      assert.match(start.out, /Run this command first, in the folder you were started in:/);
      assert.match(start.out, /Read it completely before you do anything else: it is your whole instruction\./);
      assert.deepEqual(endings(start.out), ends);

      const command = commandIn(start.out);
      assert.deepEqual(command, ['brief', ...names]);
      const full = await crew(command);
      assert.equal(full.code, 0, full.err);
      // The same text as asked for without --start, and a whole brief: it says how to run crew, which the message does not.
      assert.equal(full.out, plain.out);
      assert.match(full.out, /Wherever these instructions say `crew`, run:/);
      assert.deepEqual(endings(full.out), ends);
    });
  }
});

test('--start may come before the words, and --repo goes into the command', async () => {
  const start = await crew(['brief', '--start', 'worker', '13', '--repo', 'acme/tools'], { cwd: dir });
  assert.equal(start.code, 0, start.err);
  assert.deepEqual(commandIn(start.out), ['brief', 'worker', '13', '--repo', 'acme/tools']);
});

test('a start message is refused for the reasons the brief is', async () => {
  const held = { ...board, issues: board.issues.filter((i) => i.number !== 31).map((i) => (i.number === 30 ? { ...i, body: 'Depends on: #13\n\nRed or blue?' } : i)) };
  const waits = { from: file('waits.json', JSON.stringify(held)) };
  const cases = [
    [['worker', '99'], /#99 is not an open task\./],
    [['worker', '12', '--also', '99'], /#99 is not an open task\./],
    [['reviewer', '41'], /./],
    [['reviewer', '--job', '13'], /#13 is not an open job\./],
    [['inbox'], /No questions are waiting on the owner\./, waits],
  ];
  await Promise.all(cases.map(async ([args, why, opts]) => {
    const [full, start] = await Promise.all([crew(['brief', ...args], opts), crew(['brief', ...args, '--start'], opts)]);
    assert.deepEqual([full.code, start.code, start.out], [1, 1, ''], args.join(' '));
    assert.match(start.err, why);
    assert.equal(start.err, full.err);
  }));
});

test('a value with more than plain characters is quoted in the command', () => {
  assert.equal(briefCommand('rework 40', { reason: 'two words', also: null }), `${CREW} brief rework 40 --reason "two words"`);
  assert.deepEqual(commandIn(startMessage(starts.round({ slug: 'o/r' }), briefCommand('round', { reason: 'say "so"' }))), ['brief', 'round', '--reason', 'say "so"']);
});

// ---- the roles -----------------------------------------------------------------------------------------------------

const role = (name) => readFileSync(`${KIT}/roles/${name}.md`, 'utf8');

test('the engine starts every agent and thread from a start message, never from a full brief', () => {
  const engine = role('engine');
  // Every command it is told to run, that is every one with an argument or a form of its own.
  const commands = [...engine.matchAll(/`crew brief ([^`]*)`/g)].map((m) => m[1]).filter((c) => c !== 'worker');
  assert.deepEqual(commands.filter((c) => !c.endsWith('--start')), []);
  for (const form of ['worker <issue>', 'reviewer <pr>', 'reviewer --job <issue>', 'rework <pr>', 'rework --job <issue>', 'after-merge --sha <sha>', 'inbox', 'round']) {
    assert.ok(commands.some((c) => c.startsWith(form)), form);
  }
  assert.doesNotMatch(engine, /that text|the text it prints|rework text/);
  // Every call that starts an agent or a thread, and the rework sent to a worker's own thread.
  assert.equal(engine.match(/(task|message): <what it printed, word for word>/g).length, 6);
});

test('the worker role leaves where the branch starts to the brief', () => {
  const step = role('worker').split('\n').find((l) => l.startsWith('3. **Make your branch**'));
  assert.match(step, /as your brief says: it gives the branch's name and where it starts/);
  assert.doesNotMatch(step, /origin\/<base>|latest base branch/);
});

test('the after-merge role says a failed housekeeping step leaves the result ok, with a note and a flag', () => {
  const text = role('after-merge');
  assert.match(text, /The result judges the steps that check or ship the merge, not the housekeeping/);
  assert.match(text, /--result ok --note "<the housekeeping step that failed, and why, in one line>"/);
  assert.match(text, /leave it and do the other steps/);
  assert.match(text, /Never report success for a step you did not see succeed/);
});
