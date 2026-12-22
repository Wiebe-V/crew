// The real command against a made-up board, for what only shows end to end: what a run on another machine writes on the
// board, that the next `crew next` finds it again from that, and that crew works with a key that may not read checks.
// Only `gh` is a stand-in: a small program that answers from a made-up board and logs every call. The refusal it gives
// is GitHub's own text. Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-hosts-cli-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');

const { KIT } = await import('../lib/briefs.mjs');
const { jobReportComment, marker, readMarkers } = await import('../lib/model.mjs');

const SHA = 'd'.repeat(40);
const HEAD = 'f'.repeat(40);
const AT = new Date(Date.now() - 5 * 60_000).toISOString();
const said = (body) => ({ body, createdAt: AT, authorAssociation: 'OWNER' });
const issue = (number, title, labels, comments = [], body = '## Goal\n\nSomething small.\n') => ({ number, title, url: `https://example.test/${number}`, createdAt: AT, updatedAt: AT, author: { __typename: 'User', login: 'acme' }, state: 'OPEN', labels, body, comments });

/** `statuses` and `jobs` are what GitHub holds on the pull request's commit, as its REST API gives them. */
const board = ({ limited = false, statuses = [], jobs = [], actions = true, prComments = [], issues = [] } = {}) => ({
  sha: SHA, limited, statuses, jobs, actions,
  config: { checks: ['npm test'], requiredChecks: ['ci / test', 'outside app'] },
  issues: [
    issue(1, 'Playbook', ['playbook'], [], '## After a merge\n\n1. Run the tests.\n'),
    issue(12, 'Add the field', ['task', 'ready']),
    issue(15, 'Add the footer', ['task', 'in-review']),
    issue(20, 'Move the data', ['task', 'job', 'in-review'], [said(jobReportComment('done', 'Moved.', AT))]),
    issue(30, 'Which colour?', ['needs-owner']),
    ...issues,
  ],
  prs: [{ number: 40, title: 'Add the footer', url: 'https://example.test/pr/40', body: 'Closes #15', headRefName: 't/15-add-the-footer', headRefOid: HEAD, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: AT, closingIssuesReferences: [{ number: 15 }], comments: prComments, state: 'OPEN' }],
});

const fakeGh = `
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const b = JSON.parse(readFileSync(process.env.FAKE_BOARD, 'utf8'));
const input = args.includes('-') ? readFileSync(0, 'utf8') : '';
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, input }) + '\\n');
const ok = (value) => { process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value)); process.exit(0); };
const no = (why) => { process.stderr.write(why); process.exit(1); };
const node = (i) => ({ ...i, labels: { nodes: i.labels.map((name) => ({ name })) }, comments: { totalCount: i.comments.length, nodes: i.comments } });
const [a, c, n] = args;
const rollup = () => [
  ...b.statuses.map((s) => ({ __typename: 'StatusContext', context: s.context, state: s.state.toUpperCase(), startedAt: s.created_at })),
  ...b.jobs.map((j) => ({ __typename: 'CheckRun', name: j.name, status: j.status.toUpperCase(), conclusion: (j.conclusion ?? '').toUpperCase() })),
];
if (a === 'pr' && (c === 'list' || c === 'view')) {
  const asked = args.join(' ').includes('statusCheckRollup');
  if (asked && b.limited) no('GraphQL: Resource not accessible by personal access token (repository.pullRequest' + (c === 'list' ? 's.nodes.0' : '') + '.statusCheckRollup.nodes.0.commit.statusCheckRollup.contexts.nodes.0)');
  const rows = b.prs.map((p) => (asked ? { ...p, statusCheckRollup: rollup() } : p));
  c === 'list' ? ok(rows) : ok(rows.find((x) => String(x.number) === n));
}
if (a === 'repo') ok('PRIVATE');
if (a === 'issue' && c === 'list') ok([]);
if (a === 'issue' && c === 'view') ok({ comments: b.issues.find((x) => String(x.number) === n).comments });
if (a === 'issue' || a === 'pr' || a === 'label') ok('');
if (args.includes('POST')) ok({});
if (a === 'api' && c.includes('/actions/runs?')) b.actions ? ok({ workflow_runs: [{ id: 8, workflow_id: 1, event: 'pull_request', run_number: 8 }, { id: 7, workflow_id: 1, event: 'pull_request', run_number: 7 }] }) : no('gh: Resource not accessible by personal access token (HTTP 403)');
if (a === 'api' && c.includes('/actions/runs/7/')) ok({ jobs: [{ name: 'ci / test', status: 'completed', conclusion: 'failure' }] });
if (a === 'api' && c.includes('/actions/runs/8/')) ok({ jobs: b.jobs });
if (a === 'api' && c.includes('/status?')) ok({ state: 'pending', statuses: b.statuses });
if (a === 'api' && c.includes('/statuses')) ok([]);
if (a === 'api' && c.includes('/compare/')) ok({ ahead_by: 0, files: [] });
if (a === 'api' && c.includes('/git/ref/heads/')) ok({ object: { sha: b.sha } });
if (a === 'api' && c.includes('/rulesets')) ok([]);
if (a === 'api' && c.includes('/commits/')) ok(b.sha);
if (c !== 'graphql') no('unexpected request: ' + args.join(' '));
const query = args.find((x) => x.startsWith('query=')).slice(6);
const op = /^query (\\w+)/.exec(query)[1];
const repository = {};
if (op === 'DefaultBranchFile') repository.defaultBranchRef = { name: 'main', target: { oid: b.sha, file: { object: { text: JSON.stringify(b.config) } } } };
else if (op === 'AfterMergeHistory') repository.ref = { target: { history: { nodes: [{ oid: b.sha, messageHeadline: 'x', status: null }] } } };
else if (op === 'IssuesByNumber') for (const m of query.matchAll(/i(\\d+): issue\\(/g)) { const i = b.issues.find((x) => x.number === Number(m[1])); if (i) repository['i' + m[1]] = node(i); }
else if (op === 'IssueView') repository.issueOrPullRequest = node(b.issues.find((x) => args.includes('number=' + x.number)));
else if (op === 'RoundIssues') repository.issues = { nodes: b.issues.filter((i) => i.labels.includes('manager-rounds')).map(node) };
else for (const m of query.matchAll(/(\\w+): issues\\(states: (\\w+|\\[OPEN, CLOSED\\])[^{]*(?:\\{[^}]*\\}[^{)]*(?:labels: (\\[[^\\]]*\\]))?)?\\)/g)) {
  const labels = m[3] ? JSON.parse(m[3]) : null;
  repository[m[1]] = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: b.issues.filter((i) => m[2].includes(i.state) && (!labels || i.labels.some((l) => labels.includes(l)))).map(node) };
}
ok({ data: { repository } });
`;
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
const folder = join(dir, 'a project');
mkdirSync(folder);
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/tools.git']]) execFileSync('git', args, { cwd: folder });

const HOST = { name: 'attic-box', environmentId: 'env-1234-secret', crew: '/srv/kit/bin/crew.mjs', maxAgents: 5, projects: { 'acme/tools': { projectId: 'proj-9', roles: ['worker', 'reviewer', 'round'] } } };

/** A machine of its own (its crew folder), on which each run of the command sees board `b` and is logged. */
let machines = 0;
function machine(b, { hosts = null } = {}) {
  const id = (machines += 1);
  const home = join(dir, `machine ${id}`);
  mkdirSync(home);
  if (hosts) writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: { hosts } }));
  const log = join(home, 'gh.log');
  const boardFile = join(home, 'board.json');
  const set = (next) => writeFileSync(boardFile, JSON.stringify(next));
  set(b);
  const run = (...args) =>
    new Promise((resolve) => {
      const env = { ...process.env, CREW_HOME: home, FAKE_GH: gh, FAKE_BOARD: boardFile, FAKE_LOG: log };
      execFile(process.execPath, ['--import', pathToFileURL(hook).href, `${KIT}/bin/crew.mjs`, ...args], { cwd: folder, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out: out.trimEnd(), err: err.trim() }));
    });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { run, set, calls, comments: () => calls().filter((x) => x.args[1] === 'comment').map((x) => x.input) };
}
const okay = (r) => {
  assert.equal(r.code, 0, r.err);
  return r;
};

describe('the command, end to end', { concurrency: 3 }, () => {
  // ---- a run on a host ----------------------------------------------------------------------------------------------

  test('a run on a host is written as a tag alone, and the next crew next finds its agent from the board', async () => {
    const m = machine(board(), { hosts: [HOST] });
    const first = JSON.parse(okay(await m.run('next')).out);
    const start = first.actions.find((a) => a.do === 'start');
    assert.deepEqual([start.host, start.target], ['attic-box', { environmentId: HOST.environmentId, projectId: 'proj-9' }]);
    assert.ok(start.message.includes('node "/srv/kit/bin/crew.mjs" brief worker 12'));

    okay(await m.run('claim', '12', '--host', 'attic-box'));
    // The call that records the agent keeps the machine of the reservation, also when it is not named again.
    const reservation = m.comments()[0];
    const withRun = (list) => {
      const b = board();
      Object.assign(b.issues.find((i) => i.number === 12), { labels: ['task', 'in-progress'], comments: list.map(said) });
      return b;
    };
    m.set(withRun([reservation]));
    okay(await m.run('claim', '12', '--ref', 'agent-1', '--thread', 'thread-1'));
    okay(await m.run('review-start', '40', '--host', 'attic-box'));

    const written = m.comments();
    assert.equal(written.length, 3);
    const tags = written.map((text) => readMarkers([said(text)], 'run')[0].host);
    assert.match(tags[0], /^[0-9a-f]{12}$/);
    assert.deepEqual(tags, [tags[0], tags[0], tags[0]]);
    // Nothing sent to GitHub, in a text or in an argument, names the machine.
    const sent = m.calls().map((c) => `${c.args.join(' ')} ${c.input}`).join('\n');
    for (const secret of [HOST.name, HOST.environmentId, HOST.crew, 'proj-9']) assert.equal(sent.includes(secret), false, secret);

    const steer = said(`**New directions from the manager:**\n\nBlue.\n\n${marker('steer', { at: new Date(Date.now() + 1000).toISOString() })}`);
    const then = withRun(written.slice(0, 2));
    then.issues.find((i) => i.number === 12).comments.push(steer);
    m.set(then);
    const later = JSON.parse(okay(await m.run('next')).out);
    const found = later.actions.find((a) => a.do === 'steer');
    assert.deepEqual([found.thread, found.host, found.environmentId], ['thread-1', 'attic-box', HOST.environmentId]);
    assert.equal(later.running.workers, 0);
    assert.equal(later.running.hosts[0].workers, 1);
    const shown = JSON.parse(okay(await m.run('host')).out).hosts[0];
    assert.ok(shown.agents >= 1);
  });

  test('a round on a host is recorded the same way, and an unknown host is refused before anything is written', async () => {
    const rounds = (comments) => board({ issues: [issue(50, 'Manager rounds', ['manager-rounds'], comments)] });
    const m = machine(rounds([]), { hosts: [HOST] });
    okay(await m.run('round', 'start', '--host', 'attic-box'));
    m.set(rounds(m.comments().map(said)));
    okay(await m.run('round', 'start', '--thread', 'thread-r'));
    const tags = m.comments().map((text) => readMarkers([said(text)], 'round')[0].host);
    assert.match(tags[0], /^[0-9a-f]{12}$/);
    assert.equal(tags[1], tags[0]);
    const before = m.comments().length;
    const refused = await m.run('claim', '12', '--host', 'nowhere');
    assert.equal(refused.code, 1);
    assert.match(refused.err, /No host is called "nowhere"/);
    assert.equal(m.comments().length, before);
  });

  // ---- a key that may not read checks -------------------------------------------------------------------------------

  const status = (context, state) => ({ context, state, description: 'x', created_at: AT });
  const approved = { statuses: [status('crew/review', 'success'), status('outside app', 'success')], jobs: [{ name: 'ci / test', status: 'completed', conclusion: 'success' }] };
  const merges = (r) => JSON.parse(okay(r).out).actions.filter((a) => a.do === 'merge').map((a) => a.pr);

  test('with a limited key the checks come from commit statuses and Actions jobs, and plan the same', async () => {
    const [full, limited] = [machine(board(approved)), machine(board({ ...approved, limited: true }))];
    const [a, b] = await Promise.all([full.run('next'), limited.run('next')]);
    // Also: the older run of the same workflow, which failed, does not count.
    assert.deepEqual([merges(a), merges(b)], [[40], [40]]);
    // A key that can read the checks costs no call more.
    assert.equal(full.calls().some((c) => /\/status\?|\/actions\//.test(c.args.join(' '))), false);
    assert.equal(full.calls().filter((c) => c.args[0] === 'pr').length, 1);

    const failed = machine(board({ ...approved, jobs: [{ name: 'ci / test', status: 'completed', conclusion: 'failure' }], limited: true }));
    const actions = JSON.parse(okay(await failed.run('next')).out).actions;
    assert.equal(actions.find((x) => x.pr === 40).reason, 'checks');
  });

  test('a check that cannot be read either way is shown as unknown and never lets a merge through', async () => {
    // One by another app, and with a key that may not read Actions either, all of them.
    const app = machine(board({ limited: true, statuses: [approved.statuses[0]], jobs: approved.jobs }));
    const none = machine(board({ limited: true, statuses: [approved.statuses[0]], jobs: approved.jobs, actions: false }));
    const [next, shown, merge, blind] = await Promise.all([app.run('next'), app.run('board'), app.run('merge', '40'), none.run('board')]);
    assert.deepEqual(merges(next), []);
    assert.match(okay(shown).out, /Pull request #40: outside app unknown\./);
    assert.match(okay(blind).out, /Pull request #40: ci \/ test, outside app unknown\./);
    const answer = JSON.parse(okay(merge).out);
    assert.equal(answer.merged, false);
    assert.match(answer.why, /Required checks are unknown \(this machine's GitHub key cannot read them\): outside app\./);
    assert.equal(app.calls().some((c) => c.args[1] === 'merge'), false);
  });

  const FORMS = [['worker', '12'], ['reviewer', '40'], ['reviewer', '--job', '20'], ['rework', '40'], ['rework', '--job', '20'], ['after-merge'], ['round'], ['inbox']];
  test('every form of crew brief works with a limited key', async () => {
    await Promise.all([0, 1, 2, 3].map(async (lane) => {
      for (const form of FORMS.filter((_, i) => i % 4 === lane)) {
        const r = okay(await machine(board({ ...approved, limited: true })).run('brief', ...form));
        assert.match(r.out, /Wherever these instructions say `crew`, run:/, form.join(' '));
      }
    }));
  });
});
