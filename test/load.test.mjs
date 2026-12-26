// How busy each machine is, and what that means for where an agent starts: the settings, the readings the engine passes
// on, and the planner's choice. Every machine, project and board here is made up. CREW_HOME points at a throwaway folder
// before crew's modules are loaded.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-load-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { DEFAULT_CONFIG } = await import('../lib/model.mjs');
const { EQUAL_GB, HOST_DOWN_MINUTES, HOST_REST_MINUTES, LOAD_FRESH_MINUTES, LOW_DISK_GB, SETTLE_MINUTES, hostIsDown, mostRoom, othersRunning, placeKey, plan, reserveOf, roomOf, soonTaken, withoutPlaces } = await import('../lib/plan.mjs');
const { HOST_AWAY_MINUTES, NEED_GB, readCarry, readLoads } = await import('../lib/load.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { giveBackPlace, giveBackTaken, machineLoad, measureHere, readState, recordPlaced, recordRunning, saveLoads, usePlace } = await import('../lib/state.mjs');
const { machineLines, overviewText } = await import('../lib/overview.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const now = Date.parse(NOW);
const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
const REPO = 'acme/tools';
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, maxWorkers: 10, maxReviewers: 10, managerRounds: false, ...over });

const TAG = 'aaaaaaaaaaaa';
/** What a machine reported a minute ago: this much memory free, of 40 GB. */
const free = (gb, over = {}) => ({ at: ago(1), memoryAvailableGb: gb, memoryTotalGb: 40, diskFreeGb: 200, pressure: { memory: 'none', cpu: 'none' }, ...over });
// Reserves are set, so that a test says what is to spare: 4 GB everywhere.
const host = (over = {}, project = {}) => ({
  name: 'box', environmentId: 'env-box', crew: '/opt/crew.mjs', maxAgents: 10, minFreeGb: 4, tag: TAG, down: null, load: null,
  projects: { [REPO]: { projectId: 'proj', roles: ['worker', 'reviewer', 'round'], ...project } }, ...over,
});
const task = (number, state = 'ready', over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5), createdAt: ago(900), ...over });
const pr = (number, issue, over = {}) => ({ number, issue, issues: [issue], title: `pr ${number}`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over });
const sentBack = (number, issue) => pr(number, issue, { review: { state: 'FAILURE', at: ago(20) }, verdicts: [{ result: 'reject', sha: `sha${number}`, at: ago(20) }] });
const worker = (n, tag = null, at = ago(60)) => ({ role: 'worker', at, ref: `agent-${n}`, thread: `thread-${n}`, ...(tag ? { host: tag } : {}) });
/** The board, with this machine's load as `here` and its other settings in `machine`. */
const snap = ({ issues = [], hosts = [host()], here = null, machine = {}, ...over } = {}) => ({
  repo: REPO, now: NOW, issues, prs: [], deps: {}, runs: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null,
  ...over, machine: { hosts, load: here, minFreeGb: 4, ...machine },
});
/** Where each action goes: `start:1@box`, or `start:1` for here. */
const where = (p) => p.actions.map((a) => `${a.do}:${a.pr ?? a.issue ?? ''}${a.host ? `@${a.host}` : ''}`);
const at = (over, config) => where(plan(snap(over), cfg(config)));
const ready = (...numbers) => numbers.map((n) => task(n));

// ---- choosing among the machines ----------------------------------------------------------------------------------------

test('of two machines with different room the fuller one is spared, whichever it is', () => {
  assert.deepEqual(at({ issues: ready(1), hosts: [host({ load: free(8) })], here: free(20) }), ['start:1']);
  assert.deepEqual(at({ issues: ready(1), hosts: [host({ load: free(20) })], here: free(8) }), ['start:1@box']);
  // Room is what is left above the reserve, not what is free.
  assert.deepEqual(at({ issues: ready(1), hosts: [host({ load: free(20), minFreeGb: 18 })], here: free(12) }), ['start:1']);
  // For every kind of work.
  const p = plan(snap({ issues: [task(1), task(2, 'in-review'), task(3, 'draft'), task(4, 'in-review')], prs: [pr(20, 2), sentBack(40, 4)], hosts: [host({ load: free(5) })], here: free(30) }), cfg({ managerRounds: true }));
  assert.deepEqual(where(p), ['rework:40', 'review:20', 'start:1', 'round:']);
});

test('five starts in one tick are spread, not all sent to the emptiest', () => {
  const went = at({ issues: ready(1, 2, 3, 4, 5), hosts: [host({ load: free(16) })], here: free(13) });
  assert.deepEqual(went, ['start:1@box', 'start:2@box', 'start:3', 'start:4@box', 'start:5']);
});

test('what started in the last minutes, here or in another project, is taken off the room it will need', () => {
  const issues = [task(8, 'in-progress'), task(9, 'in-progress'), task(1)];
  const load = { hosts: [host({ load: free(20) })], here: free(18) };
  const started = (at_) => ({ 8: [worker(8, TAG, at_)], 9: [worker(9, TAG, at_)] });
  assert.deepEqual(at({ issues, ...load, runs: started(ago(3)) }), ['start:1'], '20 less two workers is less than 18');
  assert.deepEqual(at({ issues, ...load, runs: started(ago(SETTLE_MINUTES + 2)) }), ['start:1@box'], 'by now the reading shows them');
  const others = (at_) => [{ repo: 'acme/else', running: { agents: 0, at: ago(3), recent: [{ at: at_, role: 'worker', on: 'env-box' }, { at: at_, role: 'reviewer', on: 'env-box' }] } }];
  assert.deepEqual(at({ issues: ready(1), ...load, machine: { others: others(ago(3)) } }), ['start:1']);
  assert.deepEqual(at({ issues: ready(1), ...load, machine: { others: others(ago(30)) } }), ['start:1@box']);
  // The setting says how much each takes.
  assert.deepEqual(at({ issues: ready(1), ...load, machine: { others: others(ago(3)), needGb: { ...NEED_GB, worker: 0.2, reviewer: 0.2 } } }), ['start:1@box']);
});

test('this tick tells the other projects what it started, by role and machine', () => {
  const s = snap({ issues: [task(1), task(2, 'in-review')], prs: [pr(20, 2)], hosts: [host({ load: free(5) })], here: free(30) });
  const { counts } = plan(s, cfg()).running;
  assert.deepEqual(counts, { workers: 1, reviewers: 1, recent: [{ at: NOW, role: 'reviewer', on: null }, { at: NOW, role: 'worker', on: null }] });
  s.machine.paused = { at: ago(5) };
  const held = plan(s, cfg());
  assert.deepEqual(held.running.counts, { workers: 0, reviewers: 0, recent: [] });
  assert.deepEqual([held.placing, 'loadWanted' in held], [{}, false]);
});

test('with as much room elsewhere this machine comes last, and machine.mainFirst turns that round', () => {
  const equal = { issues: ready(1), hosts: [host({ load: free(20) })], here: free(20 + EQUAL_GB / 2) };
  assert.deepEqual(at(equal), ['start:1@box']);
  assert.deepEqual(at({ ...equal, machine: { mainFirst: true } }), ['start:1']);
  assert.deepEqual(at({ ...equal, here: free(20 + EQUAL_GB * 1.5) }), ['start:1'], 'really more room');
  assert.deepEqual([mostRoom([3, 9, 8.5]), mostRoom([9, null]), mostRoom([null, 9]), mostRoom([2])], [1, 0, 0, 0]);
});

test('each action says why it went where it went', () => {
  const p = plan(snap({ issues: [task(1), task(2, 'ready', { mainMachine: true })], hosts: [host({ load: free(20) })], here: free(10) }), cfg());
  assert.deepEqual(p.placing['worker:1'], { on: 'env-box', what: 'task #1', why: 'most room: 16.0 GB to spare, this machine 6.0 GB' });
  assert.deepEqual(p.placing['worker:2'], { on: null, what: 'task #2', why: 'it can run nowhere else' });
});

// ---- places taken before their agents start -------------------------------------------------------------------------------

/** What a plan writes down for the other projects, as `tick` in bin/crew.mjs does. */
const countOf = (p) => ({ agents: p.running.agents + p.running.starting, at: NOW, hosts: Object.fromEntries((p.running.hosts ?? []).filter((h) => h.agents + h.starting).map((h) => [h.environmentId, h.agents + h.starting])), ...p.running.counts });

test('a plan says which places its agents take, by the key of each action, and without them the count is as if it had not planned them', () => {
  const over = { issues: [task(1), task(2, 'in-review'), task(3, 'draft'), task(4, 'in-review'), task(5, 'in-progress')], runs: { 5: [worker(5)] }, prs: [pr(20, 2), sentBack(40, 4)], hosts: [] };
  const p = plan(snap(over), cfg({ managerRounds: true }));
  assert.deepEqual(p.taking, { 'worker:4': { role: 'worker', on: null }, 'reviewer:20': { role: 'reviewer', on: null }, 'worker:1': { role: 'worker', on: null }, round: { role: 'round', on: null } });
  assert.deepEqual(p.actions.map(placeKey).sort(), Object.keys(p.taking).sort());
  assert.deepEqual([countOf(p).agents, countOf(p).recent.length], [5, 4]);
  const left = withoutPlaces(countOf(p), Object.values(p.taking));
  assert.deepEqual(left, { agents: 1, at: NOW, workers: 1, reviewers: 0, recent: [] });
  // One that is held or paused takes none.
  assert.deepEqual(plan(snap({ ...over, machine: { paused: { at: ago(5) } } }), cfg()).taking, {});
  assert.deepEqual([placeKey({ do: 'review', job: true, issue: 7 }), placeKey({ do: 'merge', pr: 7 })], ['reviewer:job-7', null]);
});

test('a place on another machine is given back there, and work that had a place on one keeps that', () => {
  const p = plan(snap({ issues: ready(1), hosts: [host({ load: free(20) })], here: free(8) }), cfg());
  assert.deepEqual([p.taking, countOf(p).hosts], [{ 'worker:1': { role: 'worker', on: 'env-box' } }, { 'env-box': 1 }]);
  assert.equal('hosts' in withoutPlaces(countOf(p), Object.values(p.taking)), false);
  // Its worker is on a machine that is down, so the rework starts here, in place of that one.
  const lost = plan(snap({ issues: [task(4, 'in-progress')], runs: { 4: [worker(4, TAG)] }, prs: [sentBack(40, 4)], hosts: [host({ down: ago(1) })], here: free(20) }), cfg());
  assert.deepEqual(lost.taking, { 'worker:4': { role: 'worker', on: null, from: 'env-box' } });
  const count = countOf(lost);
  assert.equal(count.agents, 1);
  const { agents, hosts } = withoutPlaces(count, Object.values(lost.taking));
  assert.deepEqual([agents, hosts], [0, { 'env-box': 1 }]);
});

test('of the places a tick took, one it began to fill stays when the rest are given back, and goes when its start failed', () => {
  const slug = 'acme/places';
  const taken = { 'worker:1': { role: 'worker', on: null }, 'worker:2': { role: 'worker', on: null }, 'worker:3': { role: 'worker', on: null } };
  recordRunning(slug, 4, NOW, 30, {}, { workers: 4, reviewers: 0, recent: Object.keys(taken).map(() => ({ at: NOW, role: 'worker', on: null })), taken });
  assert.equal(usePlace(slug, 'worker:9'), null);
  const [one] = [usePlace(slug, 'worker:1'), usePlace(slug, 'worker:2')];
  assert.equal(readState(slug).running.agents, 4);
  giveBackPlace(slug, one);
  assert.deepEqual([readState(slug).running.agents, Object.keys(readState(slug).running.taken)], [3, ['worker:3']]);
  giveBackTaken(slug);
  assert.deepEqual(readState(slug).running, { agents: 2, at: NOW, heartbeatMinutes: 30, workers: 2, reviewers: 0, recent: [{ at: NOW, role: 'worker', on: null }] });
  giveBackTaken(slug);
  assert.equal(readState(slug).running.agents, 2);
});

// ---- a full machine -----------------------------------------------------------------------------------------------------

test('a machine below its reserve gets none, the main one too, and the board says why', () => {
  assert.deepEqual(at({ issues: ready(1, 2), hosts: [host({ load: free(3.9) })], here: free(9) }), ['start:1', 'start:2']);
  assert.deepEqual(at({ issues: ready(1, 2), hosts: [host({ load: free(30) })], here: free(3.9) }), ['start:1@box', 'start:2@box']);
  const p = plan(snap({ issues: [task(1), task(2, 'in-review')], prs: [pr(20, 2)], hosts: [host({ load: free(3) })], here: free(2) }), cfg());
  assert.deepEqual(where(p), []);
  assert.match(p.notes.join('\n'), /Nothing new starts on this machine for now: 2\.0 GB of memory is free, and 4\.0 GB is to stay free\. Held back: review of #20, task #1\./);
  assert.match(p.notes.join('\n'), /Nothing new starts on box for now: 3\.0 GB of memory is free/);
  // Nothing else wakes the engine when memory comes free.
  assert.equal(plan(snap({ issues: ready(1), hosts: [], here: free(2) }), cfg()).heartbeat, 'run');
  // A single machine is held to its reserve as well, and only as many start as it has room for.
  assert.deepEqual(at({ issues: ready(1, 2, 3, 4, 5), hosts: [], here: free(7) }), ['start:1', 'start:2']);
});

test('little free disk and severe pressure count as full; a minFreeGb of 0 holds nothing', () => {
  const full = [{ diskFreeGb: LOW_DISK_GB - 1 }, { pressure: { memory: 'none', cpu: 'severe' } }];
  for (const over of full) {
    assert.deepEqual(at({ issues: ready(1), hosts: [host({ load: free(30, over) })], here: free(9) }), ['start:1'], JSON.stringify(over));
    assert.deepEqual(at({ issues: ready(1), hosts: [host({ load: free(30, over), minFreeGb: 0 })], here: free(9) }), ['start:1@box']);
  }
  assert.deepEqual(at({ issues: ready(1), hosts: [host({ load: free(30, { pressure: { memory: 'elevated' } }) })], here: free(9) }), ['start:1@box']);
  assert.match(roomOf({ reading: free(30, full[0]), minFreeGb: 4 }).full, /only 9\.0 GB of disk is free/);
  assert.match(roomOf({ reading: free(30, full[1]), minFreeGb: 4 }).full, /stalls for lack of cpu/);
});

test('without a setting the reserve is a share of the machine, larger on the main one', () => {
  const of = (total, main) => reserveOf(null, { memoryTotalGb: total }, main);
  assert.deepEqual([of(8, true), of(32, true), of(128, true)], [1.2, 4.8, 6]);
  assert.deepEqual([of(8, false), of(48, false), of(128, false)], [0.6, 3.8, 4]);
  assert.deepEqual([reserveOf(3, free(9), true), reserveOf(null, {}, true)], [3, 6]);
});

test('what is soon taken is counted by role and machine, from the time of the reading', () => {
  const recent = [{ at: ago(2), role: 'worker', on: null }, { at: ago(2), role: 'reviewer', on: 'e' }, { at: ago(SETTLE_MINUTES + 5), role: 'worker', on: null }];
  assert.equal(soonTaken(recent, null, free(9)), NEED_GB.worker);
  assert.equal(soonTaken(recent, 'e', free(9)), NEED_GB.reviewer);
  assert.equal(soonTaken(undefined, 'e', free(9)), 0);
});

// ---- work that must be here ---------------------------------------------------------------------------------------------

test('a task for the main machine waits there while that is full; its review goes elsewhere only by reading', () => {
  const full = { hosts: [host({ load: free(30) })], here: free(2) };
  assert.deepEqual(at({ issues: [task(1, 'ready', { mainMachine: true }), task(2)], ...full }), ['start:2@box']);
  const review = (over) => ({ issues: [task(1, 'in-review', { mainMachine: true, ...over })], prs: [pr(10, 1)], ...full });
  assert.deepEqual(at(review(), { review: 'run' }), []);
  assert.deepEqual(at(review({ review: 'read' })), ['review:10@box']);
  assert.deepEqual(at(review(), { review: 'read' }), ['review:10@box']);
  assert.deepEqual(at(review({ review: 'run' }), { review: 'read' }), []);
  // A job is reviewed against the world, here.
  const jobs = { 1: { reports: [{ result: 'done', at: ago(5) }], verdicts: [], reviewRuns: [], reviewCleared: [] } };
  assert.deepEqual(at({ issues: [task(1, 'in-review', { job: true })], jobs, ...full }, { review: 'read' }), []);
});

// ---- readings -------------------------------------------------------------------------------------------------------------

test('without readings, or with old ones, it plans by the fixed numbers as before', () => {
  const old = { at: ago(LOAD_FRESH_MINUTES) };
  for (const [there, here] of [[null, null], [free(1, old), free(30, old)], [null, free(30)], [free(6), null]]) {
    assert.deepEqual(at({ issues: ready(1, 2, 3), hosts: [host({ maxAgents: 2, load: there })], here }), ['start:1@box', 'start:2@box', 'start:3']);
  }
});

test('the engine is asked for one reading per machine that could take something, and none when nothing is to start', () => {
  const second = host({ name: 'other', environmentId: 'env-other', tag: 'b'.repeat(12) });
  const wanted = (over, config) => plan(snap({ hosts: [host(), second], here: free(20), ...over }), cfg(config)).loadWanted;
  const both = [{ host: 'box', environmentId: 'env-box' }, { host: 'other', environmentId: 'env-other' }];
  assert.deepEqual(wanted({ issues: ready(1, 2, 3, 4) }), both);
  // Nothing to start: an empty board, one where all is under way, a merge, and one where a limit or an area holds all.
  assert.equal(wanted({}), undefined);
  assert.equal(wanted({ issues: [task(1, 'in-progress')], runs: { 1: [worker(1)] } }), undefined);
  assert.equal(wanted({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'SUCCESS', at: ago(1) } })] }), undefined);
  assert.equal(wanted({ issues: ready(1), machine: { starts: [ago(5)] } }, { maxStartsPerDay: 1 }), undefined);
  assert.equal(wanted({ issues: [task(1, 'in-progress', { area: ['a'] }), task(2, 'ready', { area: ['a'] })], runs: { 1: [worker(1)] } }), undefined);
  assert.equal(wanted({ issues: [task(1, 'ready', { mainMachine: true })] }), undefined, 'it can only start here');
  // Only the machines that could take it, and no reading that is still fresh is asked again.
  assert.deepEqual(wanted({ issues: ready(1), hosts: [host({}, { roles: ['reviewer'] }), second] }), [both[1]]);
  assert.deepEqual(wanted({ issues: ready(1), hosts: [host({ load: free(9) }), second] }), [both[1]]);
  assert.equal(wanted({ issues: ready(1), hosts: [host({ load: free(9) })] }), undefined);
  // This machine is measured by crew; where that cannot be done it is asked for like another, by a name of its own.
  assert.deepEqual(wanted({ issues: ready(1), hosts: [], here: null, machine: { askLoad: true } }), [{ host: 'main machine' }]);
});

test('a machine that failed is left out, asked for its load once it has rested, and in use again when that comes', () => {
  const down = (minutes, load = null) => host({ down: ago(minutes), downWhy: 'a start failed', load });
  const board = (h) => plan(snap({ issues: ready(1), hosts: [h], here: free(9) }), cfg());
  const justNow = board(down(HOST_REST_MINUTES - 1));
  assert.deepEqual([where(justNow), justNow.loadWanted], [['start:1'], undefined], 'not in the tick that saw it fail');
  assert.match(justNow.notes.join(' '), /box is left out since 2026-01-01 11:59 UTC: a start failed\. It is in use again once a tick can read its load\./);
  const next = board(down(HOST_REST_MINUTES + 1));
  assert.deepEqual([where(next), next.loadWanted], [['start:1'], [{ host: 'box', environmentId: 'env-box' }]]);
  assert.deepEqual(where(board(down(HOST_REST_MINUTES + 1, free(30)))), ['start:1@box']);
  // A reading from before it failed says nothing; with none at all it is tried again after a time.
  assert.equal(hostIsDown(down(4, free(30, { at: ago(4.5) })), now), true);
  assert.equal(hostIsDown(down(HOST_DOWN_MINUTES), now), false);
  assert.match(board(host({ until: '2025-12-31' })).notes.join(' '), /box is left out: it is past its date \(2025-12-31\)/);
});

// ---- limits per role, and what goes first -----------------------------------------------------------------------------------

test('machine.maxWorkers holds over all projects, and reviews still start when it is reached', () => {
  const others = [{ repo: 'acme/else', running: { agents: 3, workers: 2, reviewers: 1, at: ago(5) } }];
  const board = { issues: [task(1), task(2, 'in-review'), task(3, 'in-review')], prs: [pr(20, 2), sentBack(30, 3)], runs: { 3: [worker(3)] }, hosts: [] };
  const p = plan(snap({ ...board, machine: { others, maxWorkers: 2 } }), cfg());
  assert.deepEqual(where(p), ['review:20']);
  assert.match(p.notes.join(' '), /this machine's limit of 2 workers across all its projects \(2 running in other projects, 0 here\): rework of #30, task #1\./);
  assert.equal(p.heartbeat, 'run');
  assert.deepEqual(at({ ...board, machine: { others, maxWorkers: 3 } }), ['rework:30', 'review:20']);
  const q = plan(snap({ ...board, machine: { others, maxReviewers: 1 } }), cfg());
  assert.deepEqual(where(q), ['rework:30', 'start:1']);
  assert.match(q.notes.join(' '), /limit of 1 reviewers across all its projects \(1 running in other projects, 0 here\): review of #20\./);
  // A host has its own numbers.
  assert.deepEqual(at({ ...board, hosts: [host()], machine: { others, maxWorkers: 2 } }), ['review:20@box', 'start:1@box']);
});

test('the other projects\' workers and reviewers are counted apart; an older count says only how many agents', () => {
  const row = (repo, running) => ({ repo, running: { at: ago(5), ...running } });
  const recent = [{ at: ago(5), role: 'worker', on: null }];
  const r = othersRunning([row('a/a', { agents: 3, workers: 1, reviewers: 2, recent }), row('b/b', { agents: 2 }), row('c/c', { agents: 9, workers: 9, at: ago(900) })], null, now);
  assert.deepEqual([r.agents, r.workers, r.reviewers, r.recent], [5, 3, 2, recent]);
});

test('a rework waits for a place like any other work, also in the thread that wrote the change', () => {
  const waits = { issues: [task(1, 'in-progress'), task(2, 'in-review'), task(3)], prs: [sentBack(20, 2)], runs: { 1: [worker(1)], 2: [worker(2)] }, hosts: [] };
  const p = plan(snap(waits), cfg({ maxWorkers: 1 }));
  assert.deepEqual(where(p), []);
  assert.match(p.notes.join(' '), /Waiting for a worker's place: rework of #20\./);
  // Before a new task, and counted for the other projects.
  const one = plan(snap(waits), cfg({ maxWorkers: 2 }));
  assert.deepEqual([where(one), one.actions[0].thread, one.running.starting], [['rework:20'], 'thread-2', 1]);
  // On another machine it waits for a place there, and is not sent anywhere else.
  const away = (h) => plan(snap({ ...waits, runs: { 1: [worker(1, TAG)], 2: [worker(2, TAG)] }, hosts: [h] }), cfg());
  const full = away(host({}, { maxWorkers: 1 }));
  assert.deepEqual(where(full), ['start:3']);
  assert.match(full.notes.join(' '), /Waiting for a place on the machine its worker is on: rework of #20\./);
  assert.deepEqual(where(away(host({ load: free(2) }))), ['start:3']);
  assert.deepEqual(where(away(host({ load: free(20) })))[0], 'rework:20@box');
});

test('a rework whose worker still holds its place needs no other, and a new worker in its stead takes that one over', () => {
  const run = (over) => ({ ...worker(1), ...over });
  const board = (runs) => ({ issues: [task(1, 'in-progress')], prs: [sentBack(10, 1)], runs: { 1: runs }, hosts: [] });
  assert.deepEqual(at(board([run()]), { maxWorkers: 1, maxAgents: 1 }), ['rework:10']);
  const silent = plan(snap(board([run({ role: 'rework', sha: 'sha10', reason: 'review', at: ago(500) })])), cfg({ maxWorkers: 1, maxAgents: 1 }));
  assert.deepEqual([where(silent), silent.actions[0].fresh, silent.running.starting], [['rework:10'], true, 0]);
});

test('priority work goes first, then reworks, reviews and new tasks', () => {
  const issues = [task(1), task(2, 'in-review'), task(3, 'in-review'), task(4, 'ready', { priority: true })];
  const board = { issues, prs: [pr(20, 2), sentBack(30, 3)], runs: { 3: [worker(3)] }, hosts: [] };
  const first = (maxAgents) => at(board, { maxAgents }).sort();
  assert.deepEqual(first(1), ['start:4']);
  assert.deepEqual(first(2), ['rework:30', 'start:4']);
  assert.deepEqual(first(3), ['review:20', 'rework:30', 'start:4']);
  assert.deepEqual(first(4), ['review:20', 'rework:30', 'start:1', 'start:4']);
});

// ---- settings, and what the engine passes on ----------------------------------------------------------------------------------

test('the settings of this machine are checked by name, and have defaults', () => {
  assert.deepEqual(readCarry(undefined), { maxWorkers: null, maxReviewers: null, minFreeGb: null, needGb: NEED_GB, mainFirst: false, awayAfterMinutes: HOST_AWAY_MINUTES });
  assert.deepEqual(readCarry({ maxWorkers: 3, minFreeGb: 0, needGb: { worker: 4 }, mainFirst: true }), { maxWorkers: 3, maxReviewers: null, minFreeGb: 0, needGb: { ...NEED_GB, worker: 4 }, mainFirst: true, awayAfterMinutes: HOST_AWAY_MINUTES });
  assert.equal(readCarry({ awayAfterMinutes: 45 }).awayAfterMinutes, 45);
  for (const [name, value] of [['maxWorkers', 1.5], ['maxReviewers', 'two'], ['minFreeGb', -1], ['needGb', { builder: 2 }], ['needGb', { worker: 'much' }], ['mainFirst', 'yes'], ['awayAfterMinutes', 14], ['awayAfterMinutes', 'soon'], ['awayAfterMinutes', 20.5]]) {
    assert.throws(() => readCarry({ [name]: value }, 'the file'), (e) => e.message.startsWith(`machine.${name} in the file must be`), name);
  }
});

test('--load takes what t3_environment_read gave, whole or its machine, and refuses what it cannot read', () => {
  const hosts = [host()];
  const machine = { memoryAvailableGb: 10, memoryTotalGb: 48, cpuCount: 8, cpuUsedPercent: 40, diskFreeGb: null, pressure: { memory: 'none', disk: 'severe' }, more: 'x' };
  const reading = { at: NOW, memoryAvailableGb: 10, memoryTotalGb: 48, cpuCount: 8, cpuUsedPercent: 40, pressure: { memory: 'none', disk: 'severe' } };
  assert.deepEqual(readLoads(JSON.stringify({ Box: machine, 'main machine': { label: 'x', machine } }), hosts, NOW), [{ host: hosts[0], reading, answers: true }, { host: null, reading, answers: true }]);
  assert.deepEqual(readLoads('{"box": null}', hosts, NOW), [{ host: hosts[0], reading: null, answers: false }]);
  for (const answers of [true, null]) assert.deepEqual(readLoads(JSON.stringify({ box: { answers } }), hosts, NOW), [{ host: hosts[0], reading: null, answers }]);
  for (const [text, says] of [['{box: {}}', /--load takes JSON.*standard input/], ['[]', /--load takes JSON/], ['{"bax": null}', /No host is called "bax"/], ['{"box": {"memory": 4}}', /no memoryAvailableGb for "box"/]]) assert.throws(() => readLoads(text, hosts, NOW), says);
});

test('a reading is kept for every project, no answer marks the host down, and this machine is measured', () => {
  const { tag: _t, down: _d, load: _l, ...setting } = host();
  writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: { maxWorkers: 4, hosts: [setting] } }));
  const load = (value) => saveLoads(readLoads(JSON.stringify({ box: value }), machineLoad().hosts, new Date().toISOString()));
  load(free(12));
  let m = machineLoad();
  assert.deepEqual([m.maxWorkers, m.hosts[0].load.memoryAvailableGb, m.hosts[0].down], [4, 12, null]);
  load(null);
  m = machineLoad();
  assert.ok(hostIsDown(m.hosts[0], Date.now()));
  assert.deepEqual([m.hosts[0].downWhy, m.hosts[0].load.memoryAvailableGb], ['its load could not be read', 12]);
  if (process.platform === 'darwin') assert.deepEqual([measureHere(), m.askLoad], [null, true]);
  else assert.ok(m.load.memoryAvailableGb > 0 && m.load.memoryTotalGb >= m.load.memoryAvailableGb && !('askLoad' in m));
  // A file that is broken counts as no reading: the fixed numbers decide.
  writeFileSync(join(home, 'load.json'), '{"readi');
  assert.equal(machineLoad().hosts[0].load, null);
});

/**
 * A tick as roles/engine.md has the engine do it, with the real settings and the real record of readings: it plans, reads
 * what `loadWanted` names (`answers`, by name; null: no answer) and plans again. Returns the last plan and what was read.
 */
function tick(answers, board, machine = {}) {
  const read = [];
  for (;;) {
    // Planned on the clock of the readings, which are kept with the real time.
    const p = plan({ ...snap(board), now: new Date().toISOString(), machine: { ...machineLoad(), ...machine } }, cfg());
    if (!p.loadWanted) return { p, read };
    const names = p.loadWanted.map((w) => w.host);
    read.push(...names);
    assert.equal(new Set(read).size, read.length, `no machine is asked for twice: ${read.join(', ')}`);
    saveLoads(readLoads(JSON.stringify(Object.fromEntries(names.map((n) => [n, answers[n]]))), machineLoad().hosts ?? [], new Date().toISOString()));
  }
}
const setMachines = (...hosts) => {
  for (const f of ['load.json', 'hosts.json']) rmSync(join(home, f), { force: true });
  writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: { hosts: hosts.map(({ tag: _t, down: _d, load: _l, ...h }) => h) } }));
};

test('this machine, where crew cannot measure it, is asked for its load once: without an answer the numbers decide', () => {
  setMachines();
  // As `machineLoad` gives it on macOS, whatever system the test runs on.
  const unmeasured = () => {
    const file = join(home, 'load.json');
    const kept = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    return { askLoad: true, load: kept.readings?.here ?? null, unanswered: kept.unanswered?.here ?? null };
  };
  const machine = Object.defineProperties({}, Object.fromEntries(['askLoad', 'load', 'unanswered'].map((k) => [k, { enumerable: true, get: () => unmeasured()[k] }])));
  const silent = tick({ 'main machine': null }, { issues: ready(1, 2) }, machine);
  assert.deepEqual([silent.read, where(silent.p)], [['main machine'], ['start:1', 'start:2']]);
  // Nor in a tick right after it, of this project or another.
  assert.deepEqual(tick({}, { issues: ready(1) }, machine).read, []);
  // It holds as long as a reading would, and then it is asked again.
  const later = (minutes) => plan(snap({ issues: ready(1), hosts: [], machine: { askLoad: true, unanswered: ago(minutes) } }), cfg()).loadWanted;
  assert.deepEqual([later(LOAD_FRESH_MINUTES - 1), later(LOAD_FRESH_MINUTES)], [undefined, [{ host: 'main machine' }]]);
  // An answer ends it.
  setMachines();
  const full = tick({ 'main machine': { memoryAvailableGb: 1, memoryTotalGb: 40 } }, { issues: ready(1) }, machine);
  assert.deepEqual([full.read, where(full.p)], [['main machine'], []]);
});

test('a second host that matters only once the first did not answer is asked too, and each only once', () => {
  const second = host({ name: 'other', environmentId: 'env-other' }, { roles: ['worker'] });
  setMachines(host({}, { roles: ['reviewer'] }), second);
  const tag = machineLoad().hosts[0].tag;
  // The rework goes on in its thread on the first host, so only that one's load is wanted at first.
  const board = { issues: [task(2, 'in-review')], prs: [sentBack(20, 2)], runs: { 2: [worker(2, tag)] } };
  const there = tick({ box: free(30) }, board);
  assert.deepEqual([there.read, where(there.p)], [['box'], ['rework:20@box']]);
  setMachines(host({}, { roles: ['reviewer'] }), second);
  const moved = tick({ box: null, other: free(30) }, board, { load: free(9, { at: new Date().toISOString() }) });
  assert.deepEqual([moved.read, where(moved.p), moved.p.actions[0].fresh], [['box', 'other'], ['rework:20@other'], true]);
  // Neither answers: the work starts here, and nothing is asked a second time.
  setMachines(host({}, { roles: ['reviewer'] }), second);
  const none = tick({ box: null, other: null }, board, { load: free(30, { at: new Date().toISOString() }) });
  assert.deepEqual([none.read, where(none.p)], [['box', 'other'], ['rework:20']]);
});

test('a host that did not answer is not asked again before a reading would have gone stale, though it has rested', () => {
  const wanted = (minutes) => plan(snap({ issues: ready(1), hosts: [host({ down: ago(minutes), unanswered: ago(minutes) })], here: free(9) }), cfg()).loadWanted;
  assert.ok(HOST_REST_MINUTES < LOAD_FRESH_MINUTES);
  assert.deepEqual([wanted(LOAD_FRESH_MINUTES - 1), wanted(LOAD_FRESH_MINUTES)?.length], [undefined, 1]);
});

test('only an agent that really started is recorded with its reason', () => {
  const planned = { 'worker:1': { on: null, what: 'task #1', why: 'most room' }, 'worker:2': { on: 'env-box', what: 'task #2', why: 'most room' } };
  recordRunning(REPO, 1, NOW, 30, {}, { workers: 1, reviewers: 0, recent: [] }, planned);
  recordPlaced(REPO, 'worker:2', NOW);
  recordPlaced(REPO, 'worker:7', NOW);
  assert.deepEqual(readState(REPO).placed, [{ at: NOW, ...planned['worker:2'] }]);
  assert.deepEqual(readState(REPO).running, { agents: 1, at: NOW, heartbeatMinutes: 30, workers: 1, reviewers: 0, recent: [] });
});

// ---- what the owner sees --------------------------------------------------------------------------------------------------------

test('a machine is three lines: its load, what runs there, and why the last agents went there', () => {
  const reading = free(3, { cpuUsedPercent: 40 });
  const row = { load: reading, agents: 5, maxAgents: 8, workers: 3, maxWorkers: 3, reviewers: 2, maxReviewers: null, lastAgents: [{ repo: REPO, at: ago(4), what: 'task #1', why: 'most room: 9.0 GB to spare, box 2.0 GB' }] };
  const lines = machineLines(row, roomOf({ reading, minFreeGb: 4 }), NOW);
  assert.deepEqual(lines, [
    'Load: 3 of 40 GB of memory free (4 is to stay free) · CPU 40% · 200 GB of disk free · read 1 minute ago · FULL: 3.0 GB of memory is free, and 4.0 GB is to stay free',
    'Runs: 5/8 agents, workers 3/3, reviewers 2',
    'Last: acme/tools task #1, 4 minutes ago (most room: 9.0 GB to spare, box 2.0 GB)',
  ]);
  assert.match(machineLines({ load: free(3, { at: ago(90) }), agents: 0, maxAgents: 4 }, null, NOW)[0], /read 90 minutes ago, too long ago to go by$/);
  assert.match(machineLines({ load: null, agents: 0, maxAgents: 4 }, null, NOW)[0], /^Load: not known/);
  const machine = { maxAgents: 8, running: 5, stale: [], lines, hosts: [{ name: 'box', inDate: true, down: true, downSince: ago(5), downWhy: 'a start failed', agents: 0, maxAgents: 4, lines: ['Load: x'] }] };
  const out = overviewText({ machine, projects: [], now: NOW });
  assert.match(out, /^ {2}Last: acme\/tools task #1/m);
  assert.match(out, /^ {2}On box: 0\/4 agents · left out since 2026-01-01 11:55 UTC: a start failed\n {4}Load: x$/m);
});

test('the roles and the README describe it', () => {
  const read = (f) => readFileSync(`${KIT}/${f}`, 'utf8');
  assert.match(read('roles/engine.md'), /If it also has `loadWanted`[\s\S]*?crew next --load/);
  assert.match(read('roles/engine.md'), /\*\*Read no machine twice in one tick\.\*\*/);
  assert.match(read('roles/setup.md'), /## How much a machine may carry/);
  for (const name of ['maxWorkers', 'maxReviewers', 'minFreeGb', 'needGb', 'mainFirst']) assert.ok(read('roles/setup.md').includes(`\`${name}`), name);
  assert.ok(read('roles/setup.md').includes(`{ "worker": ${NEED_GB.worker}, "reviewer": ${NEED_GB.reviewer}, "round": ${NEED_GB.round} }`));
  assert.match(read('README.md'), /the most memory to spare at that moment/);
});
