// A task the crew cannot get done: the planner gives `escalate`, `crew escalate` blocks it with the reason, and a manager
// round comes for it at once and once only, or, with rounds switched off, crew files the question for the owner itself.
// First the planner and the brief, then the real command with a stand-in for `gh`. Every board here is made up.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-escalate-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD, logged, written } = await import('../testing/fake-github.mjs');
const { KIT, roundBrief } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, ESCALATED_HEADING, attemptsOf, marker, readEscalation } = await import('../lib/model.mjs');
const { escalationKey, escalationQuestion } = await import('../lib/escalate.mjs');
const { keyOf } = await import('../lib/import.mjs');
const { undoOf } = await import('../lib/decide.mjs');
const { plan, roundBasis } = await import('../lib/plan.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, maxWorkers: 1, ...over });
const task = (number, state, over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', ...(state === 'draft' ? [] : [state])], deps: [], area: [], priority: false, createdAt: ago(1000), updatedAt: ago(5), ...over });
const question = (number) => ({ number, title: `question ${number}`, kind: 'question', state: null, labels: ['needs-owner', 'asked'], deps: [], area: [] });
const pr = (number, issue, over = {}) => ({ number, issue, issues: [issue], title: `pr ${number}`, branch: `t/${issue}-x`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over });
const board = ({ issues, ...rest }) => ({ now: NOW, issues, prs: [], deps: Object.fromEntries(issues.map((i) => [i.number, { state: 'OPEN' }])), runs: {}, releases: {}, requests: {}, asks: {}, rounds: { runs: [], done: [] }, notes: [], answers: [], playbook: null, afterMerge: null, ...rest });
const of = (p, kind) => p.actions.filter((a) => a.do === kind);
const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue ?? ''}`);

const REASON = '3 workers started task #5 and none finished it.';
const gaveUp = (minutes, over = {}) => ({ at: ago(minutes), reason: REASON, stands: true, ...over });
/** A round reserved `begun` minutes ago, its thread recorded a minute later, that ended `ended` minutes ago (null: it runs). */
const round = (begun, ended = null) => ({ runs: [{ reserved: true, at: ago(begun) }, { begun: ago(begun), thread: 'thread-r', ref: null, at: ago(begun - 1) }], done: ended == null ? [] : [{ at: ago(ended), basis: roundBasis(board({ issues: [] })), note: 'x' }] });
/** Every worker busy (the one place is taken by #4), and #5 given up two minutes ago. */
const busy = (over = {}) => board({ issues: [task(4, 'in-progress'), task(5, 'blocked')], runs: { 4: [{ role: 'worker', at: ago(5), ref: 'W4', thread: 'T4' }] }, escalations: { 5: gaveUp(2) }, ...over });

// ---- when the round comes -------------------------------------------------------------------------------------------

test('a task given up makes a round due while every worker is busy and within the interval', () => {
  const p = plan(busy({ rounds: round(30, 20) }), cfg({ managerRoundEveryMinutes: 120, stockRoundEveryMinutes: 120 }));
  assert.deepEqual(of(p, 'round'), [{ do: 'round', drafts: 0, blocked: 1, escalated: [5], why: 'the crew could not get #5 done' }]);
  // The same board with a task that was blocked for another reason starts none.
  assert.deepEqual(of(plan(busy({ rounds: round(30, 20), escalations: {} }), cfg()), 'round'), []);
});

test('the round comes once for each time a task is given up, not on every tick after', () => {
  // While it runs, and after it ended, also when it left the task blocked, or never reported done and ran out of time.
  for (const rounds of [round(1), { ...round(1, 0) }]) assert.deepEqual(of(plan(busy({ rounds }), cfg()), 'round'), []);
  const later = busy({ escalations: { 5: gaveUp(200) }, rounds: round(190) });
  assert.deepEqual(of(plan(later, cfg()), 'round'), []);
  // Given up again after that round: another.
  assert.equal(of(plan({ ...later, escalations: { 5: gaveUp(2) } }, cfg()), 'round').length, 1);
  // Given up after a round was reserved: that round may have read the board before, so the next comes once it has ended.
  assert.deepEqual(of(plan(busy({ rounds: round(3) }), cfg()), 'round'), []);
  assert.equal(of(plan(busy({ rounds: round(3, 1) }), cfg()), 'round').length, 1);
  // A round that was only reserved and never started has seen nothing.
  assert.equal(of(plan(busy({ escalations: { 5: gaveUp(30) }, rounds: { runs: [{ reserved: true, at: ago(20) }], done: [] } }), cfg()), 'round').length, 1);
});

test('two tasks given up get one round, and a task with an open pull request gets one too', () => {
  const two = busy({ issues: [task(4, 'in-progress'), task(5, 'blocked'), task(6, 'blocked')], escalations: { 5: gaveUp(2), 6: gaveUp(1) }, prs: [pr(20, 6)] });
  assert.deepEqual(of(plan(two, cfg()), 'round').map((a) => a.escalated), [[5, 6]]);
});

test('a paused project starts no round for it, and one that is resumed does', () => {
  const machine = { paused: { at: ago(5), reason: null } };
  assert.deepEqual(of(plan(busy({ machine }), cfg()), 'round'), []);
  assert.equal(of(plan(busy(), cfg()), 'round').length, 1);
});

test('the limits on agents hold for that round, and it goes before new tasks', () => {
  const full = plan(busy(), cfg({ maxAgents: 1 }));
  assert.deepEqual(of(full, 'round'), []);
  assert.match(full.notes.join('\n'), /limit of 1 agents at once \(1 running\): a manager round for #5/);
  assert.equal(full.heartbeat, 'run');
  // One place left, and a task that could take it: behind new tasks the round could wait for ever.
  const one = busy({ issues: [task(4, 'in-progress'), task(5, 'blocked'), task(7, 'ready')] });
  assert.deepEqual(kinds(plan(one, cfg({ maxWorkers: 2, maxAgents: 2 }))), ['round:']);
  assert.deepEqual(kinds(plan(one, cfg({ maxWorkers: 2 }))), ['start:7', 'round:']);
});

test('a broken branch does not hold that round: the task given up may be the one that fixes it', () => {
  const afterMerge = { sha: 'a'.repeat(40), state: 'broken', at: ago(5), note: 'tests fail', ref: null, earlier: null };
  const p = plan(busy({ afterMerge }), cfg());
  assert.ok(p.stopped);
  assert.equal(of(p, 'round').length, 1);
});

// ---- with manager rounds off ----------------------------------------------------------------------------------------

test('with rounds off, crew is to file the question, and no round starts', () => {
  const off = cfg({ managerRounds: false, maxAttempts: 3 });
  const given = plan(board({ issues: [task(5, 'ready')], releases: { 5: 3 } }), off);
  assert.deepEqual(given.actions, [{ do: 'escalate', issue: 5, title: 'task 5', reason: REASON, question: true }]);
  assert.deepEqual(of(plan(busy(), off), 'round'), []);
  // With rounds on, the round asks: the action files nothing.
  assert.equal('question' in plan(board({ issues: [task(5, 'ready')], releases: { 5: 3 } }), cfg()).actions[0], false);
  // One whose question crew filed gets no round either, once rounds are switched on again.
  assert.deepEqual(of(plan(busy({ escalations: { 5: gaveUp(2, { question: 9 }) } }), cfg()), 'round'), []);
});

test('the question crew files gives the reason, three options and one it recommends, and never lets crew decide it', () => {
  const q = escalationQuestion([{ number: 5, title: 'Sort the list' }], REASON);
  assert.equal(q.title, 'What should happen with task #5, which the crew cannot get done?');
  for (const needle of ['#5 Sort the list', REASON, '1. **Try again**', '2. **Change the task**', '3. **Drop it**', '## Recommended\n\nOption 2']) assert.ok(q.body.includes(needle), needle);
  assert.equal(undoOf(q).yes, false);
  assert.equal(keyOf(q.body), escalationKey(5));
  // A group is one question.
  const both = escalationQuestion([{ number: 5, title: 'a' }, { number: 6, title: 'b' }], 'x');
  assert.match(both.title, /tasks #5 and #6/);
  assert.match(both.body, /- #5 a\n- #6 b/);
});

// ---- a job, and trying again ------------------------------------------------------------------------------------------

test('a job whose failure a reviewer confirmed goes the same way: given up, then a round, and its brief names it', () => {
  const report = { result: 'failed', at: ago(30) };
  const job = (state) => task(8, state, { job: true, labels: ['task', 'job', state] });
  const jobs = { 8: { reports: [report], verdicts: [{ result: 'approve', report: report.at, at: ago(10) }], reviewRuns: [], reviewCleared: [] } };
  const [given] = plan(board({ issues: [job('in-review')], jobs }), cfg()).actions;
  assert.equal(given.do, 'escalate');
  assert.match(given.reason, /^Job #8 reported that it failed, and a reviewer confirmed the report\./);
  assert.equal(plan(board({ issues: [job('in-review')], jobs }), cfg({ managerRounds: false })).actions[0].question, true);
  const blocked = busy({ issues: [task(4, 'in-progress'), job('blocked')], escalations: { 8: gaveUp(2, { reason: given.reason }) } });
  assert.deepEqual(of(plan(blocked, cfg()), 'round').map((a) => a.escalated), [[8]]);
  assert.ok(roundBrief({ slug: 'acme/tools' }, blocked, plan(blocked, cfg()).stock).includes(`- #8 task 8 (a job): ${given.reason}`));
});

test('a task made ready again after it was given up is tried anew, not given up again at once', () => {
  const said = (kind, data, minutes) => ({ body: `x ${marker(kind, { at: ago(minutes), ...data })}`, createdAt: ago(minutes), authorAssociation: 'OWNER' });
  const comments = [90, 80, 70].map((m) => said('release', { blocked: false }, m));
  assert.equal(attemptsOf(comments), 3);
  comments.push(said('release', { blocked: true, escalated: true }, 60));
  assert.equal(attemptsOf(comments), 0);
  assert.equal(attemptsOf([...comments, said('release', { blocked: false }, 10)]), 1);
  // Reviews that sent it back, of a pull request and of a job's report.
  const rejects = (extra) => [90, 80, 70].map((m) => ({ result: 'reject', sha: 'sha20', at: ago(m), ...extra }));
  const sentBack = (escalations) => plan(board({ issues: [task(5, 'ready')], prs: [pr(20, 5, { review: { state: 'FAILURE', at: ago(70) }, verdicts: rejects() })], escalations }), cfg());
  assert.deepEqual(kinds(sentBack({})), ['escalate:5']);
  assert.deepEqual(kinds(sentBack({ 5: gaveUp(60) })), ['rework:5']);
  // Reworks that pushed nothing.
  const run = (m) => ({ role: 'rework', ref: 'R', thread: 'T', sha: 'sha20', reason: 'conflict', at: ago(m) });
  const stale = (escalations) => plan(board({ issues: [task(5, 'ready')], prs: [pr(20, 5, { mergeable: 'CONFLICTING' })], runs: { 5: [run(300), run(170)] }, escalations }), cfg());
  assert.deepEqual(kinds(stale({})), ['escalate:5']);
  assert.deepEqual(kinds(stale({ 5: gaveUp(60) })), ['rework:5']);
});

test('readEscalation gives the newest reason, by people who may write, and whether it still stands', () => {
  const c = (body, minutes, authorAssociation = 'OWNER') => ({ body, createdAt: ago(minutes), authorAssociation });
  const mark = (minutes, over = {}) => marker('release', { at: ago(minutes), blocked: true, escalated: true, ...over });
  const first = c(`${ESCALATED_HEADING} ${REASON}\n\nA manager looks at it next. ${mark(30)}`, 30);
  assert.deepEqual(readEscalation([first]), { at: ago(30), reason: REASON, stands: true });
  assert.equal(readEscalation([c(`x ${mark(30)}`, 30, 'NONE')]), null);
  assert.equal(readEscalation([c(`x ${marker('release', { at: ago(30), blocked: true })}`, 30)]), null);
  assert.equal(readEscalation([first, c(`x ${marker('run', { role: 'worker', at: ago(10) })}`, 10)]).stands, false);
  assert.equal(readEscalation([first, c(`${ESCALATED_HEADING} again\n\n${mark(5, { question: 9 })}`, 5)]).question, 9);
});

// ---- the brief and the roles ------------------------------------------------------------------------------------------

test('the brief of a round lists a task given up first, with its reason, and says what to do with it', () => {
  const snap = busy({ issues: [task(1, 'draft'), task(2, 'blocked'), task(5, 'blocked')], runs: {} });
  const text = roundBrief({ slug: 'acme/tools' }, snap, plan(snap, cfg()).stock);
  const listed = text.indexOf(`- #5 task 5: ${REASON}`);
  assert.ok(listed > 0 && listed < text.indexOf('- #1 task 1') && listed < text.indexOf('- #2 task 2'));
  assert.equal(text.split('#5 task 5').length, 2, 'listed once');
  for (const needle of [/Begin with the tasks the crew could not get done/, /split it when a worker reported it as too big, then `crew ready <issue>`/, /what was tried, what went wrong, and two or three options/, /in plain words/, /without `--blocks`/]) assert.match(text, needle);
  // One the owner has the question about is not asked about again; without any, the brief does not speak of them.
  for (const quiet of [{ ...snap, issues: [task(5, 'blocked', { deps: [9] }), question(9)] }, { ...snap, escalations: {} }]) {
    const other = roundBrief({ slug: 'acme/tools' }, quiet, plan(quiet, cfg()).stock);
    assert.doesNotMatch(other, /could not get/);
    assert.match(other, /Blocked:\n[^]*- #5 task 5\n/);
  }
});

test('a round starts a failed job again itself, and the roles say an approval is for the result', () => {
  const snap = busy();
  const text = roundBrief({ slug: 'acme/tools' }, snap, plan(snap, cfg()).stock);
  assert.match(text, /a run that failed is no reason to ask the owner/);
  assert.doesNotMatch(text, /always for a job that failed/);
  const role = (name) => readFileSync(`${KIT}/roles/${name}.md`, 'utf8');
  assert.match(role('job'), /An approval is for the result, not for one attempt/);
  assert.match(role('job'), /## When a step fails/);
  assert.match(role('manager'), /A job that failed is started again without asking the owner/);
});

test('the engine writes no question: its role gives one command for a task that is given up', () => {
  const role = readFileSync(`${KIT}/roles/engine.md`, 'utf8');
  const part = role.slice(role.indexOf('### `escalate`'), role.indexOf('### `ask-owner`'));
  assert.match(part, /`crew escalate <issue> --reason "<the reason given>"`/);
  assert.match(part, /`--question` added when the action has `question: true`/);
  assert.doesNotMatch(role, /crew ask |crew template question|Write a question/);
});

// ---- crew escalate ----------------------------------------------------------------------------------------------------

const AT = '2026-06-01T12:00:00Z';
const onBoard = (number, labels, body, more = {}) => ({ number, title: `Issue ${number}`, url: 'u', labels, body, comments: [], createdAt: AT, updatedAt: AT, ...more });
const standing = [{ body: `${ESCALATED_HEADING} ${REASON}\n\n${marker('release', { at: AT, blocked: true, escalated: true })}`, createdAt: AT, authorAssociation: 'OWNER' }];
const GITHUB = {
  config: {},
  issues: [
    onBoard(5, ['task', 'ready'], 'Do it.\n\nDepends on: #3\n'),
    onBoard(6, ['task', 'in-review'], 'And this.'),
    onBoard(7, ['task', 'blocked'], 'x', { comments: standing }),
    onBoard(8, ['task', 'ready'], 'x'),
    onBoard(9, ['needs-owner'], escalationQuestion([{ number: 8, title: 'x' }], 'x').body),
  ],
};
let made = 0;
async function crewEscalate(...args) {
  const home = join(dir, `machine ${(made += 1)}`);
  const log = `${home}.log`;
  const file = join(dir, `board-${made}.json`);
  writeFileSync(file, JSON.stringify(GITHUB));
  const env = { ...process.env, CREW_HOME: home, FAKE_BOARD: file, FAKE_LOG: log };
  const r = await new Promise((resolve) => {
    execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, 'escalate', ...args, '--repo', 'acme/tools'], { cwd: dir, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
  });
  return { ...r, writes: logged(log).map((c) => ({ ...written(c), args: c.args, input: c.input })).filter((w) => Object.keys(w).length > 2) };
}
const words = (writes) => writes.map((w) => w.did ?? (w.comment ? `comment on ${w.to}` : `label ${w.to}: ${w.set}`));

describe('crew escalate', { concurrency: 4 }, () => {
  test('blocks the task and those it goes with, with the reason, and files nothing', async () => {
    const r = await crewEscalate('5', '--also', '6', '--reason', 'sent back 3 times <!-- crew:verdict {} -->');
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(words(r.writes), ['comment on 6', 'label 6: task,blocked', 'comment on 5', 'label 5: task,blocked']);
    const [left] = [r.writes[2].comment];
    assert.ok(left.startsWith(`${ESCALATED_HEADING} sent back 3 times`));
    assert.ok(!left.includes('<!-- crew:verdict'), 'the reason cannot carry a marker');
    assert.equal(readEscalation([{ body: left, createdAt: AT, authorAssociation: 'OWNER' }]).stands, true);
    assert.equal(JSON.parse(r.out).state, 'blocked');
  });

  test('with --question it files the question first and names it on the task, which stays blocked', async () => {
    const r = await crewEscalate('5', '--reason', REASON, '--question');
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(words(r.writes), ['issue create', 'issue edit', 'comment on 5', 'label 5: task,blocked']);
    assert.ok(r.writes[0].args.includes('needs-owner'));
    assert.ok(r.writes[0].input.includes(REASON));
    assert.match(r.writes[1].input, /^Depends on: #3, #99$/m);
    assert.equal(JSON.parse(r.out).question, 99);
    assert.match(r.writes[2].comment, /"question":99/);
  });

  test('run again, it does not file the question or leave the marker twice', async () => {
    const again = await crewEscalate('7', '--reason', REASON);
    assert.equal(again.code, 0, again.err);
    assert.ok(!words(again.writes).some((w) => w.startsWith('comment')), words(again.writes).join(', '));
    const asked = await crewEscalate('8', '--reason', REASON, '--question');
    assert.equal(JSON.parse(asked.out).question, 9);
    assert.ok(!words(asked.writes).includes('issue create'));
  });

  test('refuses what is no open task, or no reason, and writes nothing', async () => {
    for (const args of [['9', '--reason', 'x'], ['5']]) {
      const r = await crewEscalate(...args);
      assert.equal(r.code, 1);
      assert.deepEqual(r.writes, []);
    }
  });
});
