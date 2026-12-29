// Manager rounds (lib/plan.mjs): when a worker slot would stay empty while drafts or blocked tasks wait, the engine
// starts one agent with the manager's role. Every board here is made up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, readRounds } from '../lib/model.mjs';
import { answersSince, plan, roundBasis, roundChanges, roundState } from '../lib/plan.mjs';
import { roundLines } from '../lib/overview.mjs';
import { roundBrief } from '../lib/briefs.mjs';

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, ...over });

const task = (number, state, over = {}) => ({
  number,
  title: `task ${number}`,
  kind: 'task',
  state,
  labels: ['task', ...(state === 'draft' ? [] : [state])],
  deps: [],
  area: [],
  priority: false,
  createdAt: ago(1000),
  updatedAt: ago(5),
  ...over,
});
const question = (number) => ({ number, title: `question ${number}`, kind: 'question', state: null, labels: ['needs-owner', 'asked'], deps: [], area: [] });
const worker = (n) => ({ [n]: [{ role: 'worker', at: ago(5), ref: `agent-${n}`, thread: `thread-${n}` }] });

function snap({ issues = [], runs = {}, rounds = { runs: [], done: [] }, notes = [], answers = [], machine, afterMerge = null } = {}) {
  const deps = Object.fromEntries(issues.map((i) => [i.number, { state: 'OPEN' }]));
  return { now: NOW, issues, prs: [], deps, runs, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge, rounds, notes, answers, machine };
}

const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue ?? a.pr ?? ''}`);
const planned = (p) => p.actions.some((a) => a.do === 'round');

// Round markers, as `crew round start` and `crew round done` write them.
const reserved = (minutes) => ({ reserved: true, at: ago(minutes) });
const recorded = (minutes, begun = minutes) => ({ begun: ago(begun), thread: 'thread-r', ref: null, at: ago(minutes) });
const done = (minutes, basis, note = 'made #3 ready') => ({ at: ago(minutes), basis, note });
/** A round that started `started` minutes ago and ended `ended` minutes ago, on board `then`. */
const ranOn = (then, started = 200, ended = 180) => ({ runs: [reserved(started), recorded(started - 1, started)], done: [done(ended, roundBasis(then))] });

// ---- when a round is planned --------------------------------------------------------------------------------------

test('a free worker slot, nothing startable and a draft on the board plan a round', () => {
  const p = plan(snap({ issues: [task(1, 'draft')] }), cfg());
  assert.deepEqual(kinds(p), ['round:']);
  assert.equal(p.actions[0].drafts, 1);
  assert.equal(p.actions[0].blocked, 0);
  // A blocked task does the same.
  assert.deepEqual(kinds(plan(snap({ issues: [task(2, 'blocked')] }), cfg())), ['round:']);
  // Fewer startable tasks than free slots: the tasks start, and a round takes a slot after them.
  assert.deepEqual(kinds(plan(snap({ issues: [task(1, 'draft'), task(4, 'ready')] }), cfg({ maxWorkers: 3 }))), ['start:4', 'round:']);
});

test('enough startable tasks to fill the free worker slots plan no round', () => {
  const p = plan(snap({ issues: [task(1, 'draft'), task(4, 'ready'), task(5, 'ready')] }), cfg({ maxWorkers: 2, minStock: 2 }));
  assert.deepEqual(kinds(p), ['start:4', 'start:5']);
  // Workers already busy in every slot: none is free.
  const busy = plan(snap({ issues: [task(1, 'draft'), task(4, 'in-progress')], runs: worker(4) }), cfg({ maxWorkers: 1, minStock: 0 }));
  assert.equal(planned(busy), false);
  // Nothing waits: no round.
  assert.equal(planned(plan(snap({ issues: [task(4, 'in-progress')], runs: worker(4) }), cfg())), false);
});

test('no round while one is running or reserved', () => {
  const issues = [task(1, 'draft')];
  const running = plan(snap({ issues, rounds: { runs: [reserved(20), recorded(19, 20)], done: [] } }), cfg());
  assert.equal(planned(running), false);
  assert.equal(running.managerRound.running.thread, 'thread-r');
  const held = plan(snap({ issues, rounds: { runs: [reserved(3)], done: [] } }), cfg());
  assert.equal(planned(held), false);
  assert.equal(held.managerRound.running.reserved, true);
});

test('no round within managerRoundEveryMinutes of the last one starting, even when the board changed', () => {
  const then = snap({ issues: [task(1, 'draft')] });
  const now = snap({ issues: [task(1, 'draft'), task(2, 'draft')], rounds: ranOn(then, 60, 50) });
  const p = plan(now, cfg({ managerRoundEveryMinutes: 120 }));
  assert.equal(planned(p), false);
  assert.equal(p.managerRound.waitsUntil, new Date(Date.parse(ago(59)) + 120 * 60_000).toISOString());
  assert.match(p.notes.join(' '), /A manager round starts at/);
  // Once the interval has passed, it is planned.
  assert.equal(planned(plan(now, cfg({ managerRoundEveryMinutes: 30 }))), true);
});

test('no round while nothing changed since the last one ended', () => {
  const board = { issues: [task(1, 'draft'), task(2, 'blocked'), question(9)] };
  const p = plan(snap({ ...board, rounds: ranOn(snap(board)) }), cfg());
  assert.equal(planned(p), false);
  assert.equal(p.managerRound.waitsUntil, null);
  assert.equal(p.managerRound.last.note, 'made #3 ready');
});

test('no round with managerRounds: false, while the project is paused, or while its line is stopped', () => {
  const issues = [task(1, 'draft')];
  assert.equal(planned(plan(snap({ issues }), cfg({ managerRounds: false }))), false);
  assert.equal(planned(plan(snap({ issues, machine: { paused: { at: ago(5), reason: null } } }), cfg())), false);
  const broken = { sha: 'a'.repeat(40), state: 'broken', at: ago(5), note: 'tests fail', ref: null, earlier: null };
  // A draft that fixes the branch is open already, so nothing else is planned for the break.
  const fixing = task(7, 'draft', { body: '<!-- crew:key fix-main:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->' });
  const stopped = plan(snap({ issues: [...issues, fixing], afterMerge: broken }), cfg());
  assert.ok(stopped.stopped);
  assert.equal(planned(stopped), false);
});

// ---- what makes a round due again ---------------------------------------------------------------------------------

test('after a round ended, closing a task, answering a question, or filing or editing a draft makes a round due again', () => {
  const board = [task(1, 'draft'), task(2, 'blocked'), task(3, 'ready', { deps: [9] }), question(9)];
  const then = snap({ issues: board });
  const again = (issues) => plan(snap({ issues, rounds: ranOn(then) }), cfg());
  // Nothing changed: no round.
  assert.equal(planned(again(board)), false);
  // A task closed (it is no longer among the open issues).
  const closedTask = again(board.filter((i) => i.number !== 3));
  assert.equal(planned(closedTask), true);
  assert.match(closedTask.actions.find((a) => a.do === 'round').why, /closed since: #3/);
  // A question answered (answering closes it).
  assert.equal(planned(again(board.filter((i) => i.number !== 9))), true);
  // A new draft.
  const filed = again([...board, task(4, 'draft')]);
  assert.match(filed.actions.find((a) => a.do === 'round').why, /new or changed drafts or blocked tasks: #4/);
  // A draft whose text was edited, or whose title changed.
  assert.equal(planned(again([task(1, 'draft', { editedAt: ago(10) }), ...board.slice(1)])), true);
  assert.equal(planned(again([task(1, 'draft', { title: 'a better title' }), ...board.slice(1)])), true);
  // A task that became blocked.
  assert.equal(planned(again([...board.slice(0, 2), task(3, 'blocked', { deps: [9] }), board[3]])), true);
});

test('a new note for the manager makes a round due again; one already seen does not', () => {
  const board = { issues: [task(1, 'draft')], notes: [{ number: 5, at: ago(300) }] };
  const rounds = ranOn(snap(board));
  assert.equal(planned(plan(snap({ ...board, rounds }), cfg())), false);
  assert.equal(planned(plan(snap({ ...board, notes: [{ number: 5, at: ago(30) }], rounds }), cfg())), true);
  assert.equal(planned(plan(snap({ ...board, notes: [...board.notes, { number: 6, at: ago(30) }], rounds }), cfg())), true);
});

test('a round that never reported done leaves the next one due once the interval has passed', () => {
  const rounds = { runs: [reserved(200), recorded(199, 200)], done: [] };
  assert.equal(planned(plan(snap({ issues: [task(1, 'draft')], rounds }), cfg())), true);
});

// ---- an owner's answer -------------------------------------------------------------------------------------------

/** An answer as lib/snapshot.mjs reads it: the question's number and when it was closed. */
const answer = (number, minutes) => ({ number, at: ago(minutes) });
const dueAfter = (startedMinutes, every) => new Date(Date.parse(ago(startedMinutes)) + every * 60_000).toISOString();

test('an owner answer after the last round started plans a round now, not at the end of managerRoundEveryMinutes', () => {
  // The round started 30 minutes ago (its thread recorded a minute later) and ended 20 minutes ago, with #9 open.
  const then = snap({ issues: [task(2, 'blocked'), question(9)] });
  const rounds = ranOn(then, 30, 20);
  // Ten minutes ago the owner answered #9, which closed it.
  const p = plan(snap({ issues: [task(2, 'blocked')], rounds, answers: [answer(9, 10)] }), cfg({ managerRoundEveryMinutes: 120 }));
  assert.deepEqual(kinds(p), ['round:']);
  assert.equal(p.actions[0].blocked, 1);
  assert.match(p.actions[0].why, /the owner answered #9/);
  assert.doesNotMatch(p.actions[0].why, /closed since/);
  assert.equal(p.managerRound.waitsUntil, null);
  const note = p.notes.find((n) => /manager round/.test(n));
  assert.match(note, /The owner answered #9 since the last manager round started, so a manager round starts on the next tick, not at /);
  assert.ok(note.includes(`${dueAfter(29, 120).slice(0, 16).replace('T', ' ')} UTC`), note);
  // An answer to a question asked after that round ended counts as well: it was never among the round's open issues.
  const later = plan(snap({ issues: [task(2, 'blocked'), question(9)], rounds: ranOn(snap({ issues: [task(2, 'blocked'), question(9)] }), 30, 20), answers: [answer(11, 5)] }), cfg());
  assert.deepEqual(kinds(later), ['round:']);
  assert.match(later.actions[0].why, /the owner answered #11/);
  // A round that never reported done and ran out of time 30 minutes ago: an answer since it started plans the next at
  // once too.
  const unreported = plan(snap({ issues: [task(2, 'blocked')], rounds: { runs: [reserved(90), recorded(89, 90)], done: [] }, answers: [answer(9, 10)] }), cfg({ managerRoundEveryMinutes: 120 }));
  assert.deepEqual(kinds(unreported), ['round:']);
});

test('without an answer since the last round started, the round waits for managerRoundEveryMinutes as before', () => {
  const then = snap({ issues: [task(2, 'blocked'), question(9)] });
  const rounds = ranOn(then, 30, 20);
  const every = cfg({ managerRoundEveryMinutes: 120 });
  // The board changed (the blocked task was edited), but no answer came: the round starts at the interval's time.
  const changed = [task(2, 'blocked', { editedAt: ago(10) }), question(9)];
  for (const answers of [[], [answer(8, 40)]]) {
    const p = plan(snap({ issues: changed, rounds, answers }), every);
    assert.equal(planned(p), false);
    assert.equal(p.managerRound.waitsUntil, dueAfter(29, 120));
    const note = p.notes.find((n) => /manager round/.test(n));
    assert.equal(note, `Workers stand idle while 0 draft(s) and 1 blocked task(s) wait. A manager round starts at ${dueAfter(29, 120).slice(0, 16).replace('T', ' ')} UTC (managerRoundEveryMinutes is 120).`);
  }
  // An answer given while the round ran, before it reported done, is in what that round saw: it does not count again.
  const during = ranOn(snap({ issues: [task(2, 'blocked')] }), 30, 20);
  const p = plan(snap({ issues: [task(2, 'blocked'), task(3, 'draft')], rounds: during, answers: [answer(9, 25)] }), every);
  assert.equal(planned(p), false);
  assert.equal(p.managerRound.waitsUntil, dueAfter(29, 120));
  // Nothing else changed and the answer was seen: no round, and nothing waits.
  const quiet = plan(snap({ issues: [task(2, 'blocked')], rounds: during, answers: [answer(9, 25)] }), every);
  assert.equal(planned(quiet), false);
  assert.equal(quiet.managerRound.waitsUntil, null);
});

test('an owner answer does not plan a round when another condition holds it back', () => {
  const issues = [task(2, 'blocked')];
  const rounds = ranOn(snap({ issues: [task(2, 'blocked'), question(9)] }), 30, 20);
  const answers = [answer(9, 10)];
  assert.equal(planned(plan(snap({ issues, rounds, answers }), cfg({ managerRounds: false }))), false);
  assert.equal(planned(plan(snap({ issues, rounds, answers, machine: { paused: { at: ago(5), reason: null } } }), cfg())), false);
  // A round running already.
  const running = { runs: [...rounds.runs, reserved(5), recorded(4, 5)], done: rounds.done };
  assert.equal(planned(plan(snap({ issues, rounds: running, answers: [answer(9, 10)] }), cfg())), false);
  // No free slot.
  const busy = plan(snap({ issues: [...issues, task(4, 'in-progress')], runs: worker(4), rounds, answers }), cfg({ maxWorkers: 1 }));
  assert.equal(planned(busy), false);
  // Nothing stuck.
  assert.equal(planned(plan(snap({ issues: [task(4, 'in-progress')], runs: worker(4), rounds, answers }), cfg())), false);
});

test('answersSince counts answers after the last round started, and after it ended when it reported done', () => {
  const snapWith = (answers) => snap({ answers });
  const started = roundState({ runs: [reserved(30), recorded(29, 30)], done: [] }, Date.parse(NOW));
  assert.deepEqual(answersSince(started, snapWith([answer(9, 40), answer(12, 10), answer(11, 20)])), [11, 12]);
  const ended = roundState(ranOn(snap(), 30, 20), Date.parse(NOW));
  assert.deepEqual(answersSince(ended, snapWith([answer(9, 25), answer(12, 10)])), [12]);
  // No round yet: every answer counts. A board read without answers has none.
  assert.deepEqual(answersSince(roundState({}, Date.parse(NOW)), snapWith([answer(9, 400)])), [9]);
  assert.deepEqual(answersSince(started, { issues: [] }), []);
});

test('roundChanges without a basis says no round has ended yet', () => {
  assert.deepEqual(roundChanges(null, snap()), ['no round has ended yet']);
});

// ---- a round as an agent ------------------------------------------------------------------------------------------

test('a running round counts against the project\'s limit on agents', () => {
  const rounds = { runs: [reserved(20), recorded(19, 20)], done: [] };
  const issues = [task(1, 'draft'), task(4, 'in-progress'), task(5, 'ready')];
  const p = plan(snap({ issues, runs: worker(4), rounds }), cfg({ maxAgents: 2 }));
  assert.equal(p.running.managerRound, 1);
  assert.equal(p.running.agents, 2);
  assert.deepEqual(kinds(p), []);
  assert.match(p.notes.join(' '), /limit of 2 agents at once \(2 running\): task #5/);
  // A round takes its slot after a new task: with one slot left, the task gets it.
  const one = plan(snap({ issues: [task(1, 'draft'), task(5, 'ready')] }), cfg({ maxAgents: 1, maxWorkers: 3 }));
  assert.deepEqual(kinds(one), ['start:5']);
  assert.match(one.notes.join(' '), /a manager round/);
});

test('a running round counts against the machine\'s limit on agents', () => {
  const rounds = { runs: [reserved(20), recorded(19, 20)], done: [] };
  const machine = { maxAgents: 1, others: [] };
  const p = plan(snap({ issues: [task(5, 'ready')], rounds, machine }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.match(p.notes.join(' '), /this machine's limit of 1 agents/);
  // And it is written into the count the other projects read.
  assert.equal(p.running.agents, 1);
});

test('of two machines that share the engine, a running round counts on the one that started it', () => {
  const by = (id, minutes) => ({ runs: [reserved(minutes), recorded(minutes - 1, minutes)].map((r) => ({ ...r, by: id })), done: [] });
  const issues = [task(1, 'draft'), task(5, 'ready')];
  const limit = cfg({ maxAgents: 1 });
  // The usual machine took the engine back while a round of the stand-in runs.
  const usual = plan(snap({ issues, rounds: by('bbbb', 20), machine: { engine: { id: 'aaaa', place: 'usual', since: ago(10) } } }), limit);
  assert.equal(usual.running.managerRound, 0);
  assert.deepEqual(kinds(usual), ['start:5']);
  // With places to spare it is still the only round.
  const roomy = plan(snap({ issues, rounds: by('bbbb', 20), machine: { engine: { id: 'aaaa', place: 'usual', since: ago(10) } } }), cfg());
  assert.deepEqual(kinds(roomy), ['start:5']);
  // The stand-in took it again while a round from its own earlier turn runs.
  const standIn = plan(snap({ issues, rounds: by('bbbb', 20), machine: { engine: { id: 'bbbb', place: 'stand-in', since: ago(10) } } }), limit);
  assert.equal(standIn.running.managerRound, 1);
  assert.deepEqual(kinds(standIn), []);
});

test('a round stops counting when it reports done, or when its time limit passes', () => {
  const issues = [task(5, 'ready')];
  const limit = cfg({ maxAgents: 1 });
  const ended = plan(snap({ issues, rounds: { runs: [reserved(20), recorded(19, 20)], done: [done(2, null)] } }), limit);
  assert.equal(ended.running.managerRound, 0);
  assert.deepEqual(kinds(ended), ['start:5']);
  const late = plan(snap({ issues, rounds: { runs: [reserved(61), recorded(60, 61)], done: [] } }), cfg({ maxAgents: 1, managerRoundTimeoutMinutes: 60 }));
  assert.equal(late.running.managerRound, 0);
  assert.deepEqual(kinds(late), ['start:5']);
});

test('a round reserved with no thread recorded frees itself after startTimeoutMinutes', () => {
  const issues = [task(1, 'draft')];
  const fresh = plan(snap({ issues, rounds: { runs: [reserved(5)], done: [] } }), cfg({ startTimeoutMinutes: 10 }));
  assert.equal(fresh.running.managerRound, 1);
  assert.equal(planned(fresh), false);
  const lapsed = plan(snap({ issues, rounds: { runs: [reserved(11)], done: [] } }), cfg({ startTimeoutMinutes: 10 }));
  assert.equal(lapsed.running.managerRound, 0);
  // It never started, so it does not count as the last round: the next one is planned at once.
  assert.equal(planned(lapsed), true);
});

test('roundState reads the holder from the newest reservation and its record', () => {
  const s = roundState({ runs: [reserved(30), recorded(29, 30)], done: [] }, Date.parse(NOW), 60, 10);
  assert.deepEqual(s.holder, { at: ago(30), ref: null, thread: 'thread-r', reserved: false });
  assert.equal(s.lastStart, ago(29));
  // Two engines: the second reservation is the one that counts; the first's record does not complete it.
  const two = roundState({ runs: [reserved(8), reserved(4), recorded(3, 8)], done: [] }, Date.parse(NOW), 60, 10);
  assert.equal(two.holder.reserved, true);
});

test('readRounds keeps only markers by people with write access, and the round\'s line without its marker', () => {
  const comments = [
    { body: 'Manager round started. <!-- crew:round {"begun":"x","thread":"t","at":"2026-01-01T10:00:00.000Z"} -->', createdAt: ago(100), authorAssociation: 'OWNER' },
    { body: '**Manager round done:** made #3 ready\n\n<!-- crew:round-done {"at":"2026-01-01T11:00:00.000Z","basis":{"open":[3]}} -->', createdAt: ago(60), authorAssociation: 'OWNER' },
    { body: '<!-- crew:round-done {"at":"2026-01-01T11:30:00.000Z","basis":null} -->', createdAt: ago(30), authorAssociation: 'NONE' },
  ];
  const r = readRounds(comments);
  assert.equal(r.runs.length, 1);
  assert.deepEqual(r.done.map((d) => [d.note, d.basis]), [['made #3 ready', { open: [3] }]]);
});

// ---- the heartbeat ------------------------------------------------------------------------------------------------

test('the heartbeat runs while a round runs, and while one is held only by its interval', () => {
  const running = plan(snap({ issues: [task(1, 'draft')], rounds: { runs: [reserved(20), recorded(19, 20)], done: [] } }), cfg());
  assert.deepEqual(running.actions, []);
  assert.equal(running.heartbeat, 'run');
  const then = snap({ issues: [task(1, 'draft')] });
  const waiting = plan(snap({ issues: [task(1, 'draft'), task(2, 'draft')], rounds: ranOn(then, 30, 20) }), cfg());
  assert.deepEqual(waiting.actions, []);
  assert.equal(waiting.heartbeat, 'run');
  // Nothing changed since the last one: it rests, and a change on the board wakes the engine.
  const quiet = plan(snap({ issues: [task(1, 'draft')], rounds: ranOn(then) }), cfg());
  assert.equal(quiet.heartbeat, 'pause');
});

// ---- what people see ----------------------------------------------------------------------------------------------

test('crew board and crew overview show a running round and the last one\'s line', () => {
  const rounds = { runs: [reserved(300), recorded(299, 300), reserved(20), recorded(19, 20)], done: [done(240, null, 'made #12 ready, asked about #15')] };
  const p = plan(snap({ issues: [task(1, 'draft')], rounds }), cfg());
  const lines = roundLines(p.managerRound, NOW);
  assert.match(lines[0], /^Manager round running, started 20 minutes ago/);
  assert.equal(lines[1], 'Last manager round ended 4 hours ago: made #12 ready, asked about #15');
  assert.deepEqual(roundLines({ running: null, waitsUntil: null, last: null }, NOW), []);
});

test('the round\'s brief says everything a round does', () => {
  const board = snap({ issues: [task(1, 'draft'), task(2, 'blocked')], notes: [{ number: 5, at: ago(5) }] });
  const text = roundBrief({ slug: 'someone/app' }, board, plan(board, cfg()).stock);
  for (const needle of [
    /Nobody reads along/,
    /from the board alone/,
    /- #1 task 1/,
    /- #2 task 2/,
    /Notes for the manager: #5/,
    /## Before this is ready/,
    /crew ready <issue>/,
    /split it/,
    /close it with the reason/,
    /crew ask --here --blocks <issue>/,
    /still waits on other work:\*\* leave it/,
    /not made ready on a guess/,
    /issue's history/,
    /ask the owner once/,
    /write it into the draft/,
    /crew unflag <issue>/,
    /wake the engine/,
    /crew round done --note/,
    /no longer counts as an agent/,
    /this thread is done: settle it/,
    /does not cancel or steer work under way, change limits, pause/,
    /never answers a question that is the owner's/,
    /crew role manager/,
  ]) assert.match(text, needle);
  // A draft's question never goes through `--blocks`, which would make the unfinished draft ready.
  const guessing = text.slice(text.indexOf('not made ready on a guess'));
  assert.match(guessing.slice(0, guessing.indexOf('\n')), /`crew ask --here` without `--blocks`/);
  for (const line of text.split('\n').filter((l) => /--blocks/.test(l) && /draft/i.test(l))) {
    assert.match(line, /without `--blocks`|leave off `--blocks`/, `a line that could send a draft through --blocks: ${line}`);
  }
  assert.match(text, /Unless you closed it, make it ready/);
});

test('the engine\'s role describes the round action step by step, and what to do when a step fails', async () => {
  const { readFileSync } = await import('node:fs');
  const { KIT } = await import('../lib/briefs.mjs');
  const role = readFileSync(`${KIT}/roles/engine.md`, 'utf8');
  const part = role.slice(role.indexOf('### `round`'), role.indexOf('## First run'));
  for (const needle of [/1\. `crew round start`/, /2\. `crew brief round --start`/, /3\. `t3_thread_launch/, /4\. `t3_thread_group\(\{ action: "ungroup"/, /5\. `crew round start --thread/, /models\.manager/, /If step 2 or 3 fails/]) assert.match(part, needle);
});
