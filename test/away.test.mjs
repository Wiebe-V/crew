// A host that goes away while agents are at work on it, and one that is told to leave ("other machines" in lib/plan.mjs): how
// the planner tells, where the work goes, and what is kept of it on this machine. Pure but for the machine's own folder,
// which is a throwaway one; the commands themselves are in test/away-cli.test.mjs.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-away-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { DEFAULT_CONFIG, attemptsOf, marker, readRounds } = await import('../lib/model.mjs');
const { HOST_GAP_MINUTES, HOST_LOOK_MINUTES, HOST_SILENT_MINUTES, LOST_KEPT_DAYS, forProgram, hostIsAway, hostIsDown, nextLookMinutes, plan, silenceAfter, wasReplaced } = await import('../lib/plan.mjs');
const { stepsOf } = await import('../lib/run.mjs');
const { machineHosts, machineLoad, machineRecord, forgetLost, leaveHost, markHost, noteLost, saveLoads } = await import('../lib/state.mjs');
const { KIT } = await import('../lib/briefs.mjs');

const NOW = Date.parse('2027-01-10T12:00:00Z');
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const REPO = 'acme/tools';
const SHA = 'f'.repeat(40);
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, maxTasksPerWorker: 1, minStock: 0, workerTimeoutMinutes: 240, reviewTimeoutMinutes: 240, managerRoundTimeoutMinutes: 240, ...over });
const box = (over = {}) => ({ name: 'box', environmentId: 'env-box', crew: '/kit/crew.mjs', maxAgents: 10, tag: 'a'.repeat(12), down: null, projects: { [REPO]: { projectId: 'p', roles: ['worker', 'reviewer', 'round'] } }, ...over });
const other = (over = {}) => box({ name: 'other', environmentId: 'env-other', tag: 'b'.repeat(12), ...over });
/** `box` silent for so many minutes: the last reading failed a minute ago, and it is marked down for that. */
const silent = (minutes, over = {}) => box({ silence: { from: ago(minutes + 1), last: ago(1) }, unanswered: ago(1), down: ago(1), ...over });
const task = (number, state, over = {}) => ({ number, title: `task ${number}`, body: '', kind: 'task', state, labels: ['task', state], deps: [], area: [], updatedAt: ago(5), createdAt: ago(900), ...over });
const pr = (number, issue, over = {}) => ({ number, issue, issues: [issue], closes: [issue], branch: `t/${issue}-x`, sha: SHA, isDraft: false, fork: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over });
const run = (role, minutes, over = {}) => ({ role, at: ago(minutes), ref: `r-${role}`, thread: `t-${role}`, host: box().tag, ...over });
const snap = ({ issues = [], hosts, machine = {}, ...over }) => ({ repo: REPO, now: new Date(NOW).toISOString(), issues, prs: [], deps: {}, runs: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null, ...over, machine: { hosts, ...machine } });
const does = (p) => p.actions.map((a) => `${a.do} ${a.pr ?? a.issue ?? a.key ?? ''}${a.host ? `@${a.host}` : ''}`.trim().replace(' @', '@'));

// One board for each kind of work, at work on the host for half an hour. `then` is the board once the work was put back.
const reject = { review: { state: 'FAILURE', at: ago(60) }, verdicts: [{ result: 'reject', sha: SHA, at: ago(60) }] };
const rework = run('rework', 30, { sha: SHA, reason: 'review' });
const reviewer = run('reviewer', 30, { sha: SHA });
const roundRuns = [{ reserved: true, at: ago(31), host: box().tag }, { begun: ago(31), at: ago(30), thread: 't-round', host: box().tag }];
const WORK = {
  worker: {
    board: { issues: [task(1, 'in-progress')], runs: { 1: [run('worker', 30)] } },
    lost: 'release 1', steps: ['release', '1', '--reason', 'The machine of its worker has not answered for 26 minutes. Another worker goes on from what was pushed.', '--lost'],
    then: { issues: [task(1, 'ready')], runs: { 1: [run('worker', 30)] }, lost: { 1: [ago(30)] } }, anew: 'start 1@other',
  },
  reviewer: {
    board: { issues: [task(2, 'in-review')], prs: [pr(20, 2, { review: { state: 'PENDING', at: ago(30) }, reviewRuns: [reviewer] })] },
    lost: 'check 20', steps: ['review-clear', '20', '--lost'],
    then: { issues: [task(2, 'in-review')], prs: [pr(20, 2, { review: { state: 'ERROR', at: ago(0) }, reviewRuns: [reviewer] })] }, anew: 'review 20@other',
  },
  rework: {
    board: { issues: [task(3, 'in-progress')], runs: { 3: [run('worker', 300), rework] }, prs: [pr(30, 3, reject)] },
    lost: 'release 30', steps: ['release', '3', '--reason', 'The machine of its worker has not answered for 26 minutes. Another worker goes on from what was pushed.', '--lost', '--rework'],
    then: { issues: [task(3, 'in-progress')], runs: { 3: [run('worker', 300), rework] }, prs: [pr(30, 3, reject)], lost: { 3: [rework.at] } }, anew: 'rework 30@other',
  },
  round: {
    board: { issues: [task(4, 'draft')], rounds: { runs: roundRuns, done: [] } },
    lost: 'check manager round', steps: ['round', 'lost'],
    then: { issues: [task(4, 'draft')], rounds: { runs: [], done: [] } }, anew: 'round@other',
  },
};

describe('a host that does not answer', () => {
  for (const [role, w] of Object.entries(WORK)) {
    test(`its ${role} is left alone for less than the set time, and after it another does the work, long before the time limit`, () => {
      const at = (host, board = w.board, machine = {}) => plan(snap({ ...board, hosts: [host, other()], machine }), cfg());
      for (const host of [box(), silent(5), silent(19)]) assert.deepEqual(does(at(host)), [], JSON.stringify(host.silence));
      const p = at(silent(25));
      assert.deepEqual(does(p), [w.lost]);
      const [step] = stepsOf(p.actions[0], { repo: REPO });
      assert.deepEqual([step.crew, step.again], [w.steps, true]);
      // The board never says which machine it was.
      assert.doesNotMatch(JSON.stringify(p.actions), /box/);
      // The program does not take it for a reservation to go on with.
      assert.deepEqual(does({ actions: forProgram(p.actions, snap({ ...w.board, hosts: [silent(25), other()] })) }), [w.lost]);
      // The next plan of the same tick, with what that wrote.
      assert.deepEqual(does(at(silent(25), w.then)), [w.anew]);
      // The time is the owner's to set.
      assert.deepEqual([does(at(silent(25), w.board, { awayAfterMinutes: 40 })), does(at(silent(41), w.board, { awayAfterMinutes: 40 }))], [[], [w.lost]]);
    });
  }

  test('the review of a job is given to another in the same way, and a job goes back like any task', () => {
    const report = { result: 'done', at: ago(40) };
    const p = plan(snap({ issues: [task(5, 'in-review', { job: true, anyMachine: true })], jobs: { 5: { reports: [report], verdicts: [], reviewRuns: [{ ...reviewer, report: report.at }], reviewCleared: [] } }, hosts: [silent(25)] }), cfg());
    assert.deepEqual(stepsOf(p.actions[0], { repo: REPO })[0].crew, ['review-clear', '--job', '5', '--lost']);
    const doing = plan(snap({ issues: [task(5, 'in-progress', { job: true, anyMachine: true })], runs: { 5: [run('worker', 30)] }, hosts: [silent(25)] }), cfg());
    assert.deepEqual(does(doing), ['release 5']);
  });

  test('one failed reading, or a time in which nobody asked, puts nothing back', () => {
    const once = silenceAfter(null, ago(0));
    assert.deepEqual(once, { from: ago(0), last: ago(0) });
    // Read every six minutes: silent since the first that failed.
    let s = null;
    for (const m of [24, 18, 12, 6, 0]) s = silenceAfter(s, ago(m));
    assert.deepEqual([s, hostIsAway({ silence: s }, NOW)], [{ from: ago(24), last: ago(0) }, true]);
    // The engine did not run for hours, or for just as long as crew no longer believes: the count begins anew.
    for (const gap of [HOST_GAP_MINUTES, 600]) assert.deepEqual(silenceAfter({ from: ago(gap + 10), last: ago(gap) }, ago(0)), once);
    // Nor does a silence that was long enough count once nobody has asked since.
    const old = { silence: { from: ago(100), last: ago(HOST_GAP_MINUTES) } };
    assert.equal(hostIsAway(old, NOW), false);
    for (const host of [box({ silence: once, down: ago(0) }), box(old)]) {
      for (const w of Object.values(WORK)) assert.deepEqual(does(plan(snap({ ...w.board, hosts: [host, other()] }), cfg())), []);
    }
  });

  test('a rework lost with its machine is none of the two tries', () => {
    const board = (lost) => ({ issues: [task(3, 'in-progress')], prs: [pr(30, 3, reject)], hosts: [other()], runs: { 3: [run('worker', 300), run('rework', 290, { sha: SHA, reason: 'review' }), run('rework', 250, { sha: SHA, reason: 'review', host: undefined })] }, lost });
    assert.deepEqual(does(plan(snap(board()), cfg())), ['escalate 30']);
    assert.deepEqual(does(plan(snap(board({ 3: [ago(290)] })), cfg())), ['rework 30@other']);
  });

  test('a release for a lost worker is no attempt, and a lost round never was', () => {
    const said = (kind, data) => ({ body: marker(kind, data), createdAt: ago(1), authorAssociation: 'OWNER' });
    assert.equal(attemptsOf([said('release', { at: ago(2), noWorker: true, lost: ago(30) }), said('release', { at: ago(1) })]), 1);
    const rounds = roundRuns.map((r) => said('round', r));
    assert.equal(readRounds(rounds).runs.length, 2);
    assert.deepEqual(readRounds([...rounds, said('round-lost', { begun: ago(31), at: ago(1) })]).runs, []);
  });

  test('a reservation there without a worker goes back too, and one on a machine that leaves is not gone on with', () => {
    const board = { issues: [task(1, 'in-progress')], runs: { 1: [run('worker', 30, { ref: undefined, thread: undefined })] } };
    const steps = (host) => {
      const s = snap({ ...board, hosts: [host] });
      const [a] = forProgram(plan(s, cfg()).actions, s);
      return [a.do, a.lost];
    };
    assert.deepEqual([steps(silent(25)), steps(box({ left: ago(5) })), steps(box())], [['release', true], ['release', true], ['start', undefined]]);
  });

  test('a cancelled task goes back without its agent, which is stopped later, and directions wait for the next worker', () => {
    const cancel = { 1: { cancel: [{ at: ago(1), reason: 'no' }], stopped: [], steer: [], steered: [] } };
    const [stop] = plan(snap({ ...WORK.worker.board, requests: cancel, hosts: [silent(25)] }), cfg()).actions;
    assert.deepEqual([stop.refs, stop.lost], [[], ['r-worker']]);
    assert.deepEqual(stepsOf(stop, { repo: REPO }).map((s) => s.crew), [['stopped', '1', '--left', 'r-worker']]);
    const steer = { 1: { cancel: [], stopped: [], steer: [{ at: ago(1), message: 'left' }], steered: [] } };
    assert.deepEqual(does(plan(snap({ ...WORK.worker.board, requests: steer, hosts: [silent(25)] }), cfg())), ['release 1']);
  });

  test('a machine with agents is asked whether it is there, also when nothing starts, and sooner while it is silent', () => {
    const at = (host, more = {}) => plan(snap({ ...WORK.worker.board, hosts: [host], ...more }), cfg());
    const calm = at(box());
    assert.deepEqual([calm.loadWanted, calm.lookWithin, calm.lookAgain], [[{ host: 'box', environmentId: 'env-box' }], HOST_LOOK_MINUTES, undefined]);
    const quiet = at(silent(5));
    assert.deepEqual([quiet.lookWithin, quiet.atWork[0].silent], [HOST_SILENT_MINUTES, true]);
    // The thread's wake comes before the next reading would be too late, and two ticks in a row ask for the same one.
    const wait = (Date.parse(quiet.lookAgain.at) - NOW) / 60_000;
    assert.ok(wait >= 5 && wait + 1 < HOST_GAP_MINUTES, String(wait));
    assert.equal(plan({ ...snap({ ...WORK.worker.board, hosts: [silent(5)] }), now: ago(-0.5) }, cfg()).lookAgain.key, quiet.lookAgain.key);
    assert.deepEqual([nextLookMinutes(30, false, 6), nextLookMinutes(30, true, 10), nextLookMinutes(5, true, 10), nextLookMinutes(30, false, null)], [6, 10, 5, 30]);
    const none = plan(snap({ issues: [task(1, 'draft')], hosts: [box()] }), cfg({ managerRounds: false }));
    assert.deepEqual([none.loadWanted, none.lookWithin], [undefined, null]);
  });

  test('once it answers, an agent that was given up is stopped, and the machine is used again by itself', () => {
    const lostAgents = [{ id: 'r9', ref: 'r9', thread: 't9', host: box().tag, at: ago(60) }];
    const at = (host, agents = lostAgents) => plan(snap({ issues: [task(1, 'ready')], hosts: [host], machine: { lostAgents: agents } }), cfg());
    const back = box({ heard: ago(1), load: { at: ago(1), memoryAvailableGb: 20, memoryTotalGb: 32 }, down: ago(8) });
    const p = at(back);
    assert.deepEqual(does(p), ['stop-lost r9@box', 'start 1@box']);
    assert.deepEqual(stepsOf(p.actions[0], { repo: REPO }).map((s) => s.crew ?? [s.agent, s.with]), [['stop', { ref: 'r9', thread: 't9', environmentId: 'env-box' }], ['host', 'stopped', 'r9']]);
    // Not while it is away, nor before it was heard, nor for ever.
    for (const [host, agents] of [[silent(25), lostAgents], [box({ heard: ago(90) }), lostAgents], [back, [{ ...lostAgents[0], at: ago(LOST_KEPT_DAYS * 1440 + 1) }]]]) assert.equal(does(at(host, agents)).some((a) => a.startsWith('stop-lost')), false);
    assert.equal(at(box({ heard: ago(90) })).loadWanted.length, 1);
  });
});

describe('a host that is told to leave', () => {
  const left = box({ left: ago(5) });

  test('nothing new is planned there while it answers, and its agents finish', () => {
    const board = { issues: [task(1, 'ready'), task(2, 'in-review'), task(4, 'draft'), task(6, 'in-progress')], prs: [pr(20, 2)], runs: { 6: [run('worker', 30)] } };
    const p = plan(snap({ ...board, hosts: [left] }), cfg());
    assert.deepEqual(does(p), ['review 20', 'start 1', 'round']);
    assert.deepEqual([p.running.hosts[0].workers, p.atWork.map((a) => a.ref)], [1, ['r-worker']]);
    assert.match(p.notes.join('\n'), /box was told that it is leaving, at .*nothing new starts there until `crew host back box`/);
    assert.deepEqual(does(plan(snap({ ...board, hosts: [box()] }), cfg())), ['review 20@box', 'start 1@box', 'round@box']);
    // Closed before they were done, they are lost as on any other.
    assert.deepEqual(does(plan(snap({ ...WORK.worker.board, hosts: [silent(25, { left: ago(50) })] }), cfg())), ['release 1']);
  });

  test('work that is sent back goes to a new worker elsewhere, not into its thread there', () => {
    const board = { issues: [task(3, 'in-review')], prs: [pr(30, 3, reject)], runs: { 3: [run('worker', 300)] } };
    const [there] = plan(snap({ ...board, hosts: [box()] }), cfg()).actions;
    const [here] = plan(snap({ ...board, hosts: [left] }), cfg()).actions;
    assert.deepEqual([[there.thread, there.host], [here.thread, here.fresh, here.host]], [['t-worker', 'box'], [null, true, undefined]]);
  });
});

test('a machine without hosts plans as before', () => {
  const p = plan(snap({ issues: [task(1, 'in-progress')], runs: { 1: [run('worker', 30, { host: undefined })] }, hosts: undefined }), cfg());
  assert.deepEqual([p.actions, p.lookWithin, p.lookAgain, p.loadWanted, p.atWork[0].silent], [[], null, undefined, undefined, undefined]);
});

test('whose hand-in is refused: by its thread, else by when its work was reserved, else by a clock that may differ', () => {
  const runs = [{ at: ago(100) }, { at: ago(99), thread: 'old' }, { at: ago(50) }, { at: ago(49), thread: 'new' }];
  const lost = [{ at: ago(51), lost: ago(99) }];
  const is = (more) => wasReplaced({ runs, lost, ...more });
  assert.deepEqual([is({ thread: 'old' }), is({ thread: 'new' }), is({ thread: 'new', mine: { at: ago(100) } })], [true, false, false]);
  assert.deepEqual([is({ mine: { run: ago(100), at: ago(10) } }), is({ mine: { run: ago(50), at: ago(49) } })], [true, false]);
  // Read its brief just after the marker, on a machine whose clock is two minutes behind.
  assert.deepEqual([is({ mine: { at: ago(98) } }), is({ mine: { at: ago(53) } })], [true, false]);
  assert.deepEqual([is({}), wasReplaced({ runs, thread: 'old' })], [false, false]);
});

test('what is kept of a host on this machine: heard, silent, left, and which of its agents are to be stopped', () => {
  mkdirSync(home, { recursive: true });
  const { tag: _t, down: _d, ...setting } = box();
  writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: { awayAfterMinutes: 30, hosts: [setting] } }));
  const now = () => machineHosts()[0];
  const read = (minutes, reading, answers) => saveLoads([{ host: now(), reading: reading && { at: ago(minutes), memoryAvailableGb: 9 }, answers }], ago(minutes));
  assert.deepEqual([machineLoad().awayAfterMinutes, now().heard, now().silence, now().left], [30, null, null, null]);
  read(60, true, true);
  assert.deepEqual([now().heard, now().silence], [ago(60), null]);
  read(50, false, false);
  read(44, false, false);
  assert.deepEqual([now().heard, now().silence], [ago(60), { from: ago(50), last: ago(44) }]);
  // That it could not be asked says nothing about it, and is no answer either.
  read(38, false, null);
  assert.deepEqual(now().silence, { from: ago(50), last: ago(44) });
  // It is there, though its load could not be read.
  read(32, false, true);
  assert.deepEqual([now().heard, now().silence, hostIsDown(now(), NOW - 31 * 60_000)], [ago(32), null, true]);
  read(20, false, false);
  leaveHost(now(), ago(15));
  leaveHost(now(), ago(10));
  assert.equal(now().left, ago(15), 'said twice, it is leaving since the first');
  markHost(now(), null);
  assert.deepEqual([now().silence, now().down, now().left], [null, null, ago(15)]);
  leaveHost(now(), null);
  assert.equal(now().left, null);

  const tag = now().tag;
  noteLost(REPO, { ref: 'r1', thread: 't1', host: tag, at: ago(90) }, ago(30));
  noteLost(REPO, { ref: 'r1', thread: 't1', host: tag, at: ago(90) }, ago(20));
  // One without an agent, and one that runs here, have nothing to be stopped there.
  noteLost(REPO, { host: tag });
  noteLost(REPO, { ref: 'r2' });
  noteLost(REPO, null);
  assert.deepEqual(machineRecord(REPO).lostAgents, [{ id: 'r1', ref: 'r1', thread: 't1', host: tag, at: ago(20) }]);
  assert.deepEqual([forgetLost(REPO, 'r1'), forgetLost(REPO, 'r1'), machineRecord(REPO).lostAgents], [true, false, undefined]);
});

test('the roles and the README describe it', () => {
  const text = (f) => readFileSync(`${KIT}/${f}`, 'utf8');
  for (const f of ['README.md', 'roles/setup.md', 'roles/manager.md']) assert.match(text(f), /crew host leave/, f);
  for (const f of ['README.md', 'roles/setup.md']) assert.match(text(f), /awayAfterMinutes/, f);
  assert.match(text('roles/engine.md'), /### `stop-lost`/);
  assert.match(text('roles/engine.md'), /lookAgain/);
});
