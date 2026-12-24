// What the planner does with the work of the machine that held the engine before, and what a stand-in leaves to the usual
// one ("which machine holds the engine" in lib/plan.mjs). Pure: boards made up here, no GitHub.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DEFAULT_CONFIG } from '../lib/model.mjs';
import { forProgram, plan } from '../lib/plan.mjs';
import { stepsOf } from '../lib/run.mjs';
import { boardView } from '../lib/overview.mjs';

const NOW = Date.parse('2027-01-10T12:00:00Z');
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const [U, S] = ['aaaa', 'bbbb'];
const SHA = 'f'.repeat(40);
const cfg = { ...DEFAULT_CONFIG, managerRounds: false, minStock: 0, maxWorkers: 5, maxReviewers: 5, source: {} };
const task = (number, state, more = {}) => ({ number, title: `Task ${number}`, body: '', kind: 'task', state, labels: ['task', state], deps: [], area: [], createdAt: ago(900), updatedAt: ago(900), ...more });
const board = (issues, engine, more = {}) => ({ repo: 'acme/tools', now: new Date(NOW).toISOString(), issues, prs: [], deps: {}, runs: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null, machine: engine ? { engine } : {}, ...more });
const pull = (number, issue, more = {}) => ({ number, issue, issues: [issue], sha: SHA, branch: `t/${issue}-x`, isDraft: false, fork: false, mergeable: 'MERGEABLE', checks: [], verdicts: [], reviewRuns: [], review: null, ...more });
const standIn = (minutes, more = {}) => ({ id: S, place: 'stand-in', since: ago(minutes), ...more });
const usual = (minutes) => ({ id: U, place: 'usual', since: ago(minutes) });
const worker = (minutes, more = {}) => ({ role: 'worker', at: ago(minutes), ref: 'r1', thread: 't1', by: U, ...more });
const does = (snap) => plan(snap, cfg).actions.map((a) => `${a.do} ${a.pr ?? a.issue ?? a.sha}`);

describe('the agents of the machine that held the engine before', () => {
  test('a task is left to its worker for the time limit from when this machine took over, and then starts anew, without a failed attempt', () => {
    // Its worker started long before the switch: only the time since that counts.
    const at = (since, run = worker(since + 100)) => board([task(12, 'in-progress')], standIn(since), { runs: { 12: [run] } });
    for (const minutes of [1, 119, 120]) assert.deepEqual(does(at(minutes)), [], `${minutes} minutes`);
    const [release] = plan(at(121), cfg).actions;
    assert.deepEqual([release.do, release.issue, release.noWorker], ['release', 12, true]);
    assert.match(release.reason, /handed in nothing in the 121 minutes since another one took over/);
    // The program frees it, and never goes on with a reservation of the other machine: its agent would be a second one.
    for (const run of [worker(221), worker(221, { ref: undefined, thread: undefined })]) {
      const snap = at(121, run);
      const actions = forProgram(plan(snap, cfg).actions, snap);
      assert.deepEqual(actions.map((a) => a.do), ['release']);
      assert.ok(stepsOf(actions[0], { repo: 'acme/tools' })[0].crew.includes('--no-worker'));
    }
    // One that was only reserved may have got its agent all the same, so it is no quicker.
    assert.deepEqual(does(at(60, worker(160, { ref: undefined, thread: undefined }))), []);
    // One of its own is followed as ever.
    const own = plan(at(300, worker(5, { by: S })), cfg);
    assert.deepEqual([own.actions, own.atWork.map((a) => a.ref)], [[], ['r1']]);
    assert.deepEqual(plan(at(60), cfg).atWork, []);
    assert.match(plan(at(60), cfg).notes.join('\n'), /1 agent\(s\) of this project were started by the machine that held the engine before/);
    // It may still hand in, and nothing here would wake the program for that, so GitHub is asked between two looks.
    assert.deepEqual([plan(at(60), cfg).agentsAway, own.agentsAway], [true, false]);
  });

  test('a run from before there were two is the usual machine\'s', () => {
    const old = worker(300, { by: undefined });
    assert.deepEqual(does(board([task(12, 'in-progress')], standIn(60), { runs: { 12: [old] } })), []);
    assert.deepEqual(does(board([task(12, 'in-progress')], usual(60), { runs: { 12: [old] } })), ['check 12']);
  });

  test('a review, a rework and a job\'s review are waited for in the same way, and then done by another', () => {
    const reviewRun = { role: 'reviewer', ref: 'r2', thread: 't2', sha: SHA, at: ago(400), by: U };
    const reviewed = (since, run = reviewRun) => board([task(15, 'in-review')], standIn(since), { prs: [pull(40, 15, { reviewRuns: [run], review: { state: 'PENDING', at: ago(400) } })] });
    assert.deepEqual(does(reviewed(60)), []);
    const [check] = plan(reviewed(61), cfg).actions;
    assert.deepEqual([check.do, check.role, check.ref, check.host], ['check', 'reviewer', null, undefined]);
    assert.deepEqual(stepsOf(check, { repo: 'acme/tools' }).map((s) => s.crew), [['review-clear', '40']]);
    // Reserved there with no reviewer recorded: the same, and then it is reserved here anew.
    const { ref: _, thread: __, ...reserved } = reviewRun;
    assert.deepEqual(does(reviewed(60, reserved)), []);
    const again = reviewed(61, reserved);
    assert.deepEqual(forProgram(plan(again, cfg).actions, again).map((a) => [a.do, a.reserved]), [['review', undefined]]);

    const rework = { role: 'rework', ref: 'r3', thread: 't3', sha: SHA, reason: 'review', at: ago(400), by: U };
    const reworked = (since) => board([task(16, 'in-progress')], standIn(since), { runs: { 16: [worker(500), rework] }, prs: [pull(41, 16, { review: { state: 'FAILURE', at: ago(410) }, verdicts: [{ result: 'reject', sha: SHA, at: ago(410) }] })] });
    assert.deepEqual(does(reworked(120)), []);
    const [anew] = plan(reworked(121), cfg).actions;
    assert.deepEqual([anew.do, anew.fresh, anew.thread, anew.host], ['rework', true, null, undefined]);

    const report = { result: 'done', at: ago(500) };
    const job = (since) => board([task(20, 'in-review', { job: true, anyMachine: true })], standIn(since), { jobs: { 20: { reports: [report], verdicts: [], reviewRuns: [{ ...reviewRun, report: report.at }], reviewCleared: [] } } });
    assert.deepEqual([does(job(60)), does(job(61))], [[], ['check 20']]);
  });

  test('a pull request that is sent back goes to a new worker, since the thread that wrote it is out of reach', () => {
    const snap = board([task(16, 'in-review')], standIn(5), { runs: { 16: [worker(500)] }, prs: [pull(41, 16, { review: { state: 'FAILURE', at: ago(3) }, verdicts: [{ result: 'reject', sha: SHA, at: ago(3) }] })] });
    const [rework] = plan(snap, cfg).actions;
    assert.deepEqual([rework.do, rework.fresh, rework.thread], ['rework', true, null]);
    // What was approved merges, whoever wrote and reviewed it.
    const passed = board([task(16, 'in-review')], standIn(5), { runs: { 16: [worker(500)] }, prs: [pull(41, 16, { review: { state: 'SUCCESS', at: ago(3) } })] });
    assert.deepEqual(does(passed), ['merge 41']);
  });

  test('a cancelled task goes back at once, and new directions for such a worker are not sent', () => {
    const snap = board([task(12, 'in-progress')], standIn(5), { runs: { 12: [worker(30)] }, requests: { 12: { cancel: [{ at: ago(1), reason: 'no' }], stopped: [], steer: [], steered: [] } } });
    const p = plan(snap, cfg);
    const [stop] = forProgram(p.actions, snap);
    assert.deepEqual([stop.do, stop.refs, stop.unrecorded, stop.host], ['stop', [], undefined, undefined]);
    assert.match(p.notes.join('\n'), /cannot be stopped from here; what they hand in is refused/);
    const steer = board([task(12, 'in-progress')], standIn(5), { runs: { 12: [worker(30)] }, requests: { 12: { cancel: [], stopped: [], steer: [{ at: ago(1), message: 'left' }], steered: [] } } });
    assert.deepEqual(does(steer), []);
    assert.match(plan(steer, cfg).notes.join('\n'), /runs on the machine that held the engine before, so they cannot be sent/);
  });

  test('back on the usual machine the same holds for the agents of the stand-in, and its own are looked at', () => {
    const snap = (since) => board([task(12, 'in-progress'), task(13, 'in-progress')], usual(since), { runs: { 12: [worker(300, { by: S })], 13: [worker(300)] } });
    assert.deepEqual([does(snap(10)), does(snap(121))], [['check 13'], ['release 12', 'check 13']]);
  });

  test('after-merge steps running there are waited for too', () => {
    const steps = (since, more) => board([], standIn(since, more), { afterMerge: { state: 'running', sha: SHA, at: ago(400), ref: null, thread: null, reserved: false, earlier: null, line: null, lastStart: null } });
    assert.deepEqual([does(steps(90)), does(steps(91))], [[], [`check ${SHA}`]]);
  });
});

describe('what a stand-in leaves to the usual machine', () => {
  const issues = [task(12, 'ready', { mainMachine: true }), task(13, 'ready'), task(20, 'ready', { job: true }), task(21, 'ready', { job: true, anyMachine: true })];
  const due = { state: 'queued', sha: SHA, at: ago(5), ref: null, thread: null, earlier: null, line: null, lastStart: null };

  test('nothing starts with `Runs on: main machine`, nor a job tied to it, nor after-merge steps, and the board says why', () => {
    const snap = board(issues, standIn(5), { afterMerge: due });
    const p = plan(snap, cfg);
    assert.deepEqual(p.actions.map((a) => `${a.do} ${a.issue}`), ['start 13', 'start 21']);
    assert.deepEqual(p.waitsForUsual, [12, 20]);
    const note = p.notes.find((n) => n.startsWith('Waiting for the usual machine'));
    assert.match(note, /off or has not taken the engine back yet: after-merge steps for f{7}, task #12, task #20\. .*and the after-merge steps\./);
    assert.equal(p.waitsForPlace, false);

    const view = boardView({ ctx: { slug: 'acme/tools' }, cfg, snap, p, done: [], answered: [], flagged: [], engine: { runBy: 'program', place: 'stand-in', lock: { by: 'stand-in' }, lockSays: 'The engine is held by the stand-in machine (this one).' }, isProtected: true });
    assert.match(view.text, /#12 Task 12 · waits for the usual machine, which only can do it/);
    assert.match(view.text, /The engine is held by the stand-in machine \(this one\)\.\nThis machine is the stand-in for this project\./);
    assert.ok(view.text.includes(note));
    assert.deepEqual(view.board.engine.lock, { by: 'stand-in' });
  });

  test('the after-merge steps run there when its settings say so, and the usual machine does all of it', () => {
    const p = plan(board(issues, standIn(5, { afterMerge: true }), { afterMerge: due }), cfg);
    assert.deepEqual(p.actions.map((a) => a.do), ['after-merge', 'start', 'start']);
    assert.deepEqual(does(board(issues, usual(5), { afterMerge: due })), [`after-merge ${SHA}`, 'start 12', 'start 13', 'start 20', 'start 21']);
  });

  test('a stopped line that only the usual machine can open does not ask the other projects here for a place', () => {
    const p = plan(board([], standIn(5), { afterMerge: { ...due, line: { state: 'broken', sha: 'e'.repeat(40), note: 'x' } } }), cfg);
    assert.deepEqual([p.lineWaitsFor, p.running.counts.lineWaits], [[], undefined]);
  });

  test('the review of tied work waits too, unless it is by reading', () => {
    const snap = (more) => board([task(12, 'in-review', { mainMachine: true, ...more })], standIn(5), { prs: [pull(40, 12)] });
    assert.deepEqual([does(snap()), does(snap({ review: 'read' }))], [[], ['review 40']]);
  });
});

test('without a second machine the plan is what it was, down to the last field', () => {
  // Markers of a project that was shared once say nothing where one machine runs it.
  const runs = (by) => ({ 12: [worker(300, by)], 16: [worker(500, by), { role: 'rework', ref: 'r3', thread: 't3', sha: SHA, reason: 'review', at: ago(400), ...by }] });
  const snap = (by) => board([task(11, 'ready', { mainMachine: true }), task(12, 'in-progress'), task(15, 'in-review'), task(16, 'in-progress')], null, {
    runs: runs(by),
    prs: [pull(40, 15, { reviewRuns: [{ role: 'reviewer', sha: SHA, at: ago(20), ...by }], review: { state: 'PENDING', at: ago(20) } }), pull(41, 16, { review: { state: 'FAILURE', at: ago(410) } })],
    afterMerge: { state: 'running', sha: SHA, at: ago(400), ref: null, thread: null, reserved: false, earlier: null, line: null, lastStart: null },
  });
  const [alone, once] = [plan(snap({ by: undefined }), cfg), plan(snap({ by: S }), cfg)];
  assert.deepEqual(once, alone);
  assert.deepEqual(alone.actions.map((a) => `${a.do} ${a.pr ?? a.issue ?? a.sha.slice(0, 1)}`), ['rework 41', 'review 40', 'start 11', 'check f', 'check 12']);
  assert.deepEqual(alone.actions.find((a) => a.issue === 12), { do: 'check', role: 'worker', issue: 12, title: 'Task 12', ref: 'r1', thread: 't1', ageMinutes: 300 });
  assert.deepEqual(alone.waitsForUsual, []);
});
