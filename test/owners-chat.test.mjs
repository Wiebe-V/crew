// A task the owner builds in a chat with one agent (`crew task --here`). First the planner, which leaves it to that chat and
// treats what it hands in as any other work; then the steps the program takes for it; then the real commands, with a stand-in
// for `gh` (testing/fake-github.mjs) and real git in throwaway folders.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-chat-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { KIT, reworkBrief, startMessage, starts } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, marker } = await import('../lib/model.mjs');
const { CHAT_HOLDS_MINUTES, plan } = await import('../lib/plan.mjs');
const { closingSteps, stepsOf } = await import('../lib/run.mjs');
const { atWork } = await import('../lib/watch.mjs');
const { decide } = await import('../lib/cleanup.mjs');
const { actsForEngine } = await import('../lib/engine-lock.mjs');
const { boardView } = await import('../lib/overview.mjs');
const { pointerBlock } = await import('../lib/setup.mjs');

const NOW = '2026-01-10T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const DAY = 24 * 60;
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, maxWorkers: 1, maxReviewers: 1, ...over });
const task = (number, state, over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5), ...over });
const pr = (number, issue, over = {}) => ({ number, issue, issues: [issue], title: `pr ${number}`, branch: `t/${issue}-x`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over });
const chat = (minutes, over = {}) => ({ role: 'worker', here: true, thread: 'chat-1', at: ago(minutes), ...over });
const board = ({ issues, prs = [], ...rest }) => ({ now: NOW, issues, prs, deps: {}, runs: {}, releases: {}, requests: {}, ...rest });
const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue ?? ''}`);
const rejected = (n, times = 1) => ({ review: { state: 'FAILURE' }, verdicts: Array.from({ length: times }, (_, k) => ({ sha: `sha${n}`, result: 'reject', at: ago(30 + k) })) });

// ---- the planner ----------------------------------------------------------------------------------------------------

test('a chat with the owner is left alone however long it is silent, and takes no worker\'s place', () => {
  for (const minutes of [1, 300, 20 * DAY]) {
    const p = plan(board({ issues: [task(1, 'in-progress'), task(2, 'ready')], runs: { 1: [chat(minutes)] } }), cfg());
    assert.deepEqual(kinds(p), ['start:2'], `${minutes} minutes`);
    assert.equal(p.running.workers, 0);
    assert.deepEqual(p.inChats, [1]);
    assert.deepEqual(p.atWork ?? [], [], 'the program looks at nobody for it');
  }
  // Also without a thread on record, which for a worker is a reservation that nobody filled.
  const bare = plan(board({ issues: [task(1, 'in-progress')], runs: { 1: [chat(600, { thread: undefined })] } }), cfg());
  assert.deepEqual(kinds(bare), []);
  // The same record without `here` is a worker's.
  const worker = plan(board({ issues: [task(1, 'in-progress'), task(2, 'ready')], runs: { 1: [chat(600, { here: undefined })] } }), cfg());
  assert.deepEqual(kinds(worker), ['check:1']);
});

test('its area is held for a day, and the board asks after three', () => {
  const at = (minutes) => plan(board({ issues: [task(1, 'in-progress', { area: ['pages'] }), task(2, 'ready', { area: ['pages'] })], runs: { 1: [chat(minutes)] } }), cfg());
  assert.deepEqual(kinds(at(CHAT_HOLDS_MINUTES - 1)), []);
  assert.deepEqual(kinds(at(CHAT_HOLDS_MINUTES + 1)), ['start:2']);
  const asks = (p) => p.notes.some((n) => /#1 has been in a chat with the owner for \d+ days/.test(n));
  assert.equal(asks(at(2 * DAY)), false);
  assert.equal(asks(at(3 * DAY)), true);
});

test('what it hands in is reviewed and merged as any other', () => {
  const on = (over) => kinds(plan(board({ issues: [task(1, 'in-review')], prs: [pr(10, 1, over)], runs: { 1: [chat(600)] } }), cfg()));
  assert.deepEqual(on({}), ['review:1']);
  assert.deepEqual(on({ review: { state: 'SUCCESS' }, verdicts: [{ sha: 'sha10', result: 'approve', at: ago(5) }] }), ['merge:1']);
});

test('sent back, it goes into the chat: with every place taken, as often as it takes, and to nobody else', () => {
  const busy = { issues: [task(1, 'in-review'), task(5, 'in-progress')], runs: { 1: [chat(600)], 5: [{ role: 'worker', ref: 'W5', thread: 'T5', at: ago(3) }] } };
  for (const times of [1, DEFAULT_CONFIG.maxReviewRounds, DEFAULT_CONFIG.maxReviewRounds + 4]) {
    const [r, ...rest] = plan(board({ ...busy, prs: [pr(10, 1, rejected(10, times))] }), cfg()).actions;
    assert.deepEqual([r.do, r.issue, r.reason, r.thread, r.here, r.fresh], ['rework', 1, 'review', 'chat-1', true, false], `${times} rejects`);
    assert.deepEqual(rest, []);
  }
  const [conflict] = plan(board({ ...busy, prs: [pr(10, 1, { mergeable: 'CONFLICTING', review: { state: 'SUCCESS' }, verdicts: [{ sha: 'sha10', result: 'approve', at: ago(5) }] })] }), cfg()).actions;
  assert.deepEqual([conflict.do, conflict.thread, conflict.here], ['rework', 'chat-1', true]);
  // A chat that crew cannot write to has to look itself, and the board says so.
  const p = plan(board({ issues: [task(1, 'in-review')], prs: [pr(10, 1, rejected(10))], runs: { 1: [chat(600, { thread: undefined })] } }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.match(p.notes.join('\n'), /#10 needs more work \(review\).*no thread on record/);
});

test('merging the base branch in goes back to the chat too, however often it was tried on the same commit', () => {
  const again = (reason) => [chat(6000), ...[40, 30].map((at) => ({ role: 'rework', here: true, ref: `run-${at}`, thread: 'chat-1', sha: 'sha10', reason, at: ago(at) }))];
  const as = (runs, here) => runs.map((r) => ({ ...r, here }));
  const old = { mergeable: 'CONFLICTING', outdated: ['a.txt'] };
  const approved = { ...old, outdated: null, review: { state: 'SUCCESS' }, verdicts: [{ sha: 'sha10', result: 'approve', at: ago(20) }], headAt: ago(900) };
  // Out of date before its review, and approved without a run of a check that became required since.
  for (const [change, reason, more] of [[old, 'conflict', {}], [approved, 'outdated', { requiredChecks: ['lint'] }]]) {
    const on = (runs) => plan(board({ issues: [task(1, 'in-review')], prs: [pr(10, 1, change)], runs: { 1: runs } }), cfg(more)).actions;
    assert.deepEqual(on(again(reason)).map((a) => [a.do, a.thread, a.here]), [['rework', 'chat-1', true]], reason);
    assert.deepEqual(on(as(again(reason), undefined)).map((a) => a.do), ['escalate'], `${reason}, by a worker`);
  }
});

test('while the chat works on what was sent back, however long, nothing is done for it', () => {
  const runs = { 1: [chat(6000), { role: 'rework', here: true, ref: 'run-2', thread: 'chat-1', sha: 'sha10', reason: 'review', at: ago(3000) }] };
  const p = plan(board({ issues: [task(1, 'in-progress')], prs: [pr(10, 1, rejected(10))], runs }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.deepEqual([p.running.workers, p.inChats], [0, [1]]);
});

test('its pull request closed without merging, the task stays the chat\'s, and the board says what can be done', () => {
  const closed = (run) => plan(board({ issues: [task(1, 'in-review'), task(2, 'ready')], runs: { 1: [run] } }), cfg());
  const p = closed(chat(600));
  assert.deepEqual(kinds(p), ['start:2']);
  assert.match(p.notes.join('\n'), /task #1, .*closed without merging.*`crew submit 1`.*`crew cancel 1`/);
  // As before a hand-in, it holds its area for a day and no longer. In review it holds it as any other.
  const area = { area: ['pages'] };
  const beside = (minutes, prs = []) => kinds(plan(board({ issues: [task(1, 'in-review', area), task(2, 'ready', area)], prs, runs: { 1: [chat(minutes)] } }), cfg()));
  assert.deepEqual(beside(CHAT_HOLDS_MINUTES - 1), []);
  assert.deepEqual(beside(CHAT_HOLDS_MINUTES + 1), ['start:2']);
  assert.deepEqual(beside(CHAT_HOLDS_MINUTES + 1, [pr(10, 1)]), ['review:1']);
  // A worker's goes to another worker.
  const worker = closed(chat(600, { here: undefined }));
  assert.ok(kinds(worker).includes('release:1'));
  assert.doesNotMatch(worker.notes.join('\n'), /closed without merging/);
});

test('a cancel puts the task back and does not stop the owner\'s chat', () => {
  const requests = { 1: { cancel: [{ at: ago(1), reason: 'a worker finishes it' }] } };
  const [a] = plan(board({ issues: [task(1, 'in-progress')], runs: { 1: [chat(60), { ...chat(30), role: 'rework', ref: 'run-2' }] }, requests }), cfg()).actions;
  assert.deepEqual([a.do, a.refs], ['stop', []]);
});

test('it is no sign that crew works', () => {
  const snap = (run) => board({ issues: [task(1, 'in-progress')], runs: { 1: [run] } });
  const none = { running: { reviewers: 0, afterMerge: 0, managerRound: 0 } };
  assert.equal(atWork(snap(chat(3)), none, cfg()), false);
  assert.equal(atWork(snap(chat(3, { here: undefined })), none, cfg()), true);
});

test('a second machine may take a task for a chat, though the other holds the engine', () => {
  assert.equal(actsForEngine('claim', { pos: ['1'], flags: { here: true } }), false);
  assert.equal(actsForEngine('claim', { pos: ['1'], flags: {} }), true);
});

test('the board names it apart from what workers do', () => {
  const snap = { ...board({ issues: [task(1, 'in-progress'), task(2, 'in-progress')], runs: { 1: [chat(60)], 2: [{ role: 'worker', ref: 'W2', at: ago(3) }] } }), flags: {}, asks: {} };
  const p = plan(snap, cfg());
  const text = String(boardView({ ctx: { slug: 'o/r' }, cfg: { ...cfg(), source: {} }, snap, p, done: [], answered: [], flagged: [], engine: {}, isProtected: true }).text);
  assert.match(text, /In a chat with the owner \(1\)[^]*#1 task 1/);
});

// ---- the program ----------------------------------------------------------------------------------------------------

test('the message goes into the chat, and when it does not arrive nobody else starts', () => {
  const action = { do: 'rework', pr: 10, issue: 1, title: 'x', reason: 'review', thread: 'chat-1', here: true, attempt: 'a' };
  const steps = stepsOf(action, { repo: 'o/r', models: {} });
  assert.deepEqual(steps.map((s) => s.agent ?? s.crew[0]), ['brief', 'message', 'claim']);
  assert.equal(steps[1].with.threadId, 'chat-1');
  assert.equal(steps[1].ifFails, undefined);
  // A worker's goes to a new one then.
  assert.equal(typeof stepsOf({ ...action, here: undefined }, { repo: 'o/r', models: {} })[1].ifFails, 'function');
});

test('an engine thread is told the same: into the chat, else to nobody, and no claim', () => {
  const role = readFileSync(`${KIT}/roles/engine.md`, 'utf8');
  const rework = role.split(/^### /m).find((s) => s.startsWith('`rework`'));
  assert.match(rework, /^2\. If the action has `here: true`, see below\./m);
  assert.match(rework, /With `here: true` it goes to its `thread` and nowhere else\./);
  assert.match(rework, /If the send fails, start nobody and leave out step 3: a later tick then plans it again/);
  assert.match(rework, /One with `here: true` takes no place and waits for none\./);
});

test('what the chat is told when work comes back speaks to that chat, not to a worker', () => {
  const change = { number: 10, title: 'a change', sha: 'abc1234', branch: 't/1-x', verdicts: [] };
  const of = (run) => reworkBrief({ slug: 'o/r' }, cfg(), { runs: { 1: [run] }, playbook: null }, change, task(1, 'in-review'), 'review');
  const said = of(chat(60));
  for (const right of [/built with the owner in this chat/, /crew role builder/, /crew submit 1 --comment-file/, /tell the owner/]) assert.match(said, right);
  assert.doesNotMatch(said, /RESULT:|crew role worker|crew wait/);
  assert.match(of(chat(60, { here: undefined })), /RESULT:/);
  assert.doesNotMatch(startMessage(starts.chatRework({ slug: 'o/r' }, change), 'crew brief rework 10'), /You are a crew worker|RESULT:/);
});

test('its chat stays in the sidebar until its work has merged', () => {
  const p = plan(board({ issues: [task(1, 'in-review')], prs: [pr(10, 1)], runs: { 1: [chat(600)] } }), cfg());
  assert.deepEqual(p.ownersThreads, ['chat-1']);
  const settle = closingSteps({ ...p, atWork: [{ thread: 'w' }], actions: [] }).find((s) => s.agent === 'settle');
  assert.deepEqual(settle.with.atWork, ['w', 'chat-1']);
});

// ---- its folder -----------------------------------------------------------------------------------------------------

test('the folder of a chat stays for three days after its work is handed in and merged', () => {
  const run = { role: 'worker', issue: 1, pr: 10, run: ago(5 * DAY), at: ago(5 * DAY) };
  const tree = (handedIn, over) => ({ path: 'C:/x/.t3/worktrees/p/t', branch: 't/1-x', head: 'a'.repeat(40), main: false, current: false, locked: false, prunable: false, dirty: false, inBase: true, createdMs: Date.parse(ago(6 * DAY)), notedAt: ago(5 * DAY), runs: [{ ...run, ...over }], handedIn });
  const goes = (handedIn, over, merged = handedIn) => {
    const board = { items: { 1: { state: 'CLOSED', labels: ['task'], comments: [] }, 10: { state: 'MERGED', createdAt: ago(handedIn), closedAt: ago(merged), comments: [] } }, steps: {} };
    return decide([tree(handedIn, over)], { minAgeMinutes: 240, now: Date.parse(NOW), board })[0];
  };
  assert.equal(goes(60, {}).remove, true);
  assert.equal(goes(60, { here: true }).remove, false);
  assert.match(goes(60, { here: true }).reason, /the owner may go on in that chat/);
  assert.equal(goes(4 * DAY, { here: true }).remove, true);
  // The days count from the merge, however long that took.
  assert.equal(goes(4.5 * DAY, { here: true }, 60).remove, false);
  assert.equal(goes(4.5 * DAY, { here: true }, 3.5 * DAY).remove, true);
  assert.equal(goes(4.5 * DAY, {}, 60).remove, true, 'a worker\'s goes as before');
});

// ---- the commands ---------------------------------------------------------------------------------------------------

const AT = new Date(Date.now() - 5 * 60_000).toISOString();
const ROUGH = '## Goal\n\nA better page.\n';
const AGREED = '## Goal\n\nA better page.\n\n## Acceptance criteria\n\n- [ ] The page says hello.\n\n---\nArea: pages\n';
let made = 0;
/** A checkout with an origin, a board that keeps what is written on it, and the commands as a chat runs them. */
function project(issues = []) {
  const home = join(dir, `machine ${(made += 1)}`);
  const cwd = join(home, 'a checkout');
  mkdirSync(cwd, { recursive: true });
  const git = (args, at = cwd) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: at, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', join(home, 'origin.git')]);
  git(['init', '-q', '-b', 'main']);
  git(['remote', 'add', 'origin', join(home, 'origin.git')]);
  git(['commit', '-q', '--allow-empty', '-m', 'Start']);
  git(['push', '-q', 'origin', 'main']);
  const file = join(home, 'board.json');
  const log = join(home, 'gh.log');
  writeFileSync(file, JSON.stringify({ config: {}, issues: [{ number: 1, title: 'Playbook', labels: ['playbook'], body: '## Everyone\n- Be kind.\n\n## Workers\n- Test it.\n\n## Manager\n- Only for the manager.\n' }, ...issues].map((i) => ({ state: 'OPEN', comments: [], createdAt: AT, updatedAt: AT, ...i })), prs: [] }));
  const crew = (args, { chat: thread = 'chat-1', at = cwd } = {}) =>
    new Promise((resolve) => {
      const env = { ...process.env, CREW_HOME: join(home, 'crew'), FAKE_BOARD: file, FAKE_LOG: log, FAKE_LIVE: '1', T3CODE_THREAD_ID: thread ?? '' };
      execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, ...args, '--repo', 'acme/tools'], { cwd: at, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
    });
  const put = (name, text) => {
    writeFileSync(join(home, name), text);
    return join(home, name);
  };
  const issue = (n) => JSON.parse(readFileSync(file, 'utf8')).issues.find((i) => i.number === n);
  const words = ({ args }) => (args[1] === '-X' ? args.slice(2, 4).join(' ') : args.slice(0, 2).join(' '));
  return { crew, git, put, issue, home, calls: () => logged(log).map(words) };
}

describe('the commands', { concurrency: 3 }, () => {
  test('crew task --here files a task that is in progress in this chat, and it is handed in with what was agreed', async () => {
    const p = project();
    const filed = await p.crew(['task', '--here', '--title', 'A better page', '--body-file', p.put('rough.md', ROUGH)]);
    assert.equal(filed.code, 0, filed.err);
    const said = JSON.parse(filed.out);
    const n = said.claimed;
    assert.deepEqual([said.here, said.thread, said.branch], [true, 'chat-1', `t/${n}-a-better-page`]);
    assert.match(said.next, new RegExp(`crew claim ${n} --here`));
    assert.deepEqual(p.issue(n).labels.sort(), ['in-progress', 'task']);
    const mark = /<!-- crew:run (.*?) -->/.exec(p.issue(n).comments.at(-1).body);
    assert.deepEqual({ ...JSON.parse(mark[1]), at: undefined }, { role: 'worker', here: true, thread: 'chat-1', at: undefined });

    // Its own folder, which it names once it has it.
    const tree = join(p.home, '.t3', 'worktrees', 'tools', 'chat');
    p.git(['worktree', 'add', '-q', '-b', said.branch, tree, 'origin/main']);
    const again = await p.crew(['claim', String(n), '--here'], { at: tree });
    assert.deepEqual(JSON.parse(again.out), { claimed: n, here: true, already: true, branch: said.branch });

    writeFileSync(join(tree, 'page.txt'), 'hello\n');
    p.git(['add', '-A'], tree);
    p.git(['commit', '-q', '-m', 'Say hello'], tree);
    const submit = (...more) => p.crew(['submit', String(n), '--title', 'Say hello', '--text', 'What changed.', ...more], { at: tree });
    // The task as it was filed has nothing to hold the work against.
    const early = await submit();
    assert.equal(early.code, 1);
    assert.match(early.err, /nothing was pushed[^]*Acceptance criteria[^]*--task-file/);
    assert.equal(p.git(['ls-remote', 'origin', `refs/heads/${said.branch}`]), '');
    const done = await submit('--task-file', p.put('agreed.md', AGREED));
    assert.equal(done.code, 0, done.err);
    assert.equal(p.issue(n).body, AGREED);
    assert.deepEqual(p.issue(n).labels.sort(), ['in-review', 'task']);
    const calls = p.calls();
    assert.ok(calls.indexOf('issue edit') >= 0 && calls.indexOf('issue edit') < calls.indexOf('POST repos/acme/tools/pulls'), 'the task is written out before the pull request is there');
  });

  test('crew claim --here takes a task from the board, and none that somebody else has', async () => {
    const run = (data) => ({ body: marker('run', { role: 'worker', at: AT, ...data }), createdAt: AT, authorAssociation: 'OWNER' });
    const p = project([
      { number: 2, title: 'Ready', labels: ['task', 'ready'], body: AGREED },
      { number: 3, title: 'A worker has it', labels: ['task', 'in-progress'], body: AGREED, comments: [run({ ref: 'w', thread: 'w' })] },
      { number: 4, title: 'Another chat has it', labels: ['task', 'in-progress'], body: AGREED, comments: [run({ here: true, thread: 'chat-2' })] },
      { number: 5, title: 'A job', labels: ['task', 'job', 'ready'], body: AGREED },
    ]);
    const took = await p.crew(['claim', '2', '--here']);
    assert.equal(took.code, 0, took.err);
    assert.deepEqual(p.issue(2).labels.sort(), ['in-progress', 'task']);
    for (const [n, why] of [[3, /being worked on by a worker/], [4, /in another chat with the owner/], [5, /is a job/]]) {
      const r = await p.crew(['claim', String(n), '--here']);
      assert.equal(r.code, 1);
      assert.match(r.err, why);
    }
    assert.match((await p.crew(['claim', '2', '--here', '--rework'])).err, /--here does not go with --rework/);
    assert.match((await p.crew(['task', '--here', '--job', '--title', 'T', '--text', ROUGH])).err, /--here does not go with --job/);
  });

  test('chats without an id are told apart by the folder: only the one on the task\'s branch has it', async () => {
    const p = project([{ number: 2, title: 'Ready', labels: ['task', 'ready'], body: AGREED }]);
    const claim = (at) => p.crew(['claim', '2', '--here'], { chat: null, at });
    const first = JSON.parse((await claim()).out);
    assert.deepEqual([first.claimed, first.thread], [2, null]);
    const other = await claim();
    assert.equal(other.code, 1);
    assert.match(other.err, /is being built in a chat with the owner\. If that is this chat, run this in its own folder, on the branch t\/2-ready\. If not, go on there, or `crew cancel 2/);
    const tree = join(p.home, '.t3', 'worktrees', 'tools', 'chat');
    p.git(['worktree', 'add', '-q', '-b', first.branch, tree, 'origin/main']);
    const own = await claim(tree);
    assert.equal(own.code, 0, own.err);
    assert.equal(JSON.parse(own.out).already, true);
  });

  test('work sent back stays the chat\'s, and a worker cannot change the task it is judged by', async () => {
    const p = project([{ number: 2, title: 'In review', labels: ['task', 'in-review'], body: AGREED, comments: [{ body: marker('run', { role: 'worker', here: true, thread: 'chat-1', at: AT }), createdAt: AT, authorAssociation: 'OWNER' }] }, { number: 3, title: 'Work', labels: ['task', 'in-progress'], body: AGREED, comments: [{ body: marker('run', { role: 'worker', ref: 'w', at: AT }), createdAt: AT, authorAssociation: 'OWNER' }] }]);
    const r = await p.crew(['claim', '2', '--rework', '--reason', 'review', '--ref', 'run-2', '--thread', 'chat-1']);
    assert.equal(r.code, 0, r.err);
    const mark = JSON.parse(/<!-- crew:run (.*?) -->/.exec(p.issue(2).comments.at(-1).body)[1]);
    assert.deepEqual([mark.role, mark.here, mark.thread], ['rework', true, 'chat-1']);
    p.git(['switch', '-q', '-c', 't/3-work']);
    const no = await p.crew(['submit', '3', '--title', 'T', '--text', 'Done.', '--task-file', p.put('other.md', ROUGH)]);
    assert.equal(no.code, 1);
    assert.match(no.err, /--task-file is for a chat with the owner/);
    assert.equal(p.issue(3).body, AGREED);
  });

  test('crew role builder gives the role, the project\'s settings and the rules for workers', async () => {
    const p = project();
    const r = await p.crew(['role', 'builder']);
    assert.equal(r.code, 0, r.err);
    for (const said of [/^# Crew builder/, /base branch is `main`/, /Be kind\./, /Test it\./]) assert.match(r.out, said);
    assert.doesNotMatch(r.out, /Only for the manager/);
  });
});

test('every place a chat starts from sends it to the role', () => {
  const read = (path) => readFileSync(`${KIT}/${path}`, 'utf8');
  for (const [name, text] of [['the Crew section', pointerBlock()], ['the skill', read('skill/SKILL.md')], ['the manager', read('roles/manager.md')]]) assert.match(text, /crew role builder/, name);
});
