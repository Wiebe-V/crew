// Idle work (lib/plan.mjs): tasks and hunts for bugs that take nothing other work waits for, and give way to everything. The
// last tests run the real commands against a made-up GitHub, in a throwaway folder. Every board here is made up.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-idle-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
process.env.CREW_HOME = join(dir, 'home');

const { PRELOAD } = await import('../testing/fake-github.mjs');
const { KIT, hunterBrief } = await import('../lib/briefs.mjs');
const { PART_BYTES, filesIn, namesPlace, partsOf } = await import('../lib/hunts.mjs');
const { DEFAULT_CONFIG, HUNTS_LABEL, HUNT_FOUND_LABEL, configProblems, idleText, marker, parseFields, readHunts, readMarkers } = await import('../lib/model.mjs');
const { idleLines } = await import('../lib/overview.mjs');
const { huntState, partToHunt, plan, seenAs, takenOver, withoutPlaces } = await import('../lib/plan.mjs');
const { carryOutTick, stepLines, stepsOf } = await import('../lib/run.mjs');
const { CrewError } = await import('../lib/sh.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, maxWorkers: 3, ...over });
const task = (number, state, over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, createdAt: ago(1000), updatedAt: ago(5), ...over });
const idle = (number, state = 'ready', over = {}) => task(number, state, { idle: true, ...over });
const pr = (number, issue, over = {}) => ({ number, issue, issues: [issue], title: `pr ${number}`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over });
const worker = (n, at = ago(30), over = {}) => ({ role: 'worker', at, ref: `agent-${n}`, thread: `thread-${n}`, ...over });
/** A board on which every task in progress has a worker. */
function snap({ issues = [], runs = {}, ...over } = {}) {
  const working = Object.fromEntries(issues.filter((i) => i.state === 'in-progress').map((i) => [i.number, [worker(i.number)]]));
  return { repo: 'acme/tools', now: NOW, issues, prs: [], deps: Object.fromEntries(issues.map((i) => [i.number, { state: 'OPEN' }])), runs: { ...working, ...runs }, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null, ...over };
}
const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue ?? a.pr ?? ''}`);
const beside = (running) => ({ others: [{ repo: 'acme/other', running: { agents: 1, at: NOW, heartbeatMinutes: 30, ...running } }] });

// ---- when it starts ------------------------------------------------------------------------------------------------------------

describe('idle work starts last', () => {
  test('alone it starts, one at a time, on this machine', () => {
    const p = plan(snap({ issues: [idle(1), idle(2)] }), cfg());
    assert.deepEqual(kinds(p), ['start:1']);
    assert.equal(p.actions[0].idle, true);
    assert.equal(p.running.counts.idle, 1);
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1, 'in-progress'), idle(2)] }), cfg())), []);
    const box = { name: 'box', environmentId: 'env', maxAgents: 9, tag: 'a'.repeat(12), down: null, projects: { 'acme/tools': { projectId: 'p', roles: ['worker', 'reviewer'] } } };
    assert.deepEqual(plan(snap({ issues: [idle(1)], machine: { hosts: [box] } }), cfg()).actions.map((a) => [a.do, a.host]), [['start', undefined]]);
  });

  test('not in a tick in which anything ordinary starts, nor bundled with it', () => {
    assert.deepEqual(plan(snap({ issues: [idle(1, 'ready', { area: ['api'] }), task(2, 'ready', { area: ['api'] })] }), cfg()).actions.map((a) => [a.do, a.issue, a.also]), [['start', 2, undefined]]);
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1), task(2, 'in-review')], prs: [pr(20, 2)] }), cfg())), ['review:2']);
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1), task(2, 'draft')] }), cfg())), ['round:']);
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1)], afterMerge: { sha: 'a'.repeat(40), state: 'queued', at: ago(1), ref: null, earlier: null, line: null } }), cfg())), ['after-merge:']);
    const rejected = pr(20, 2, { review: { state: 'FAILURE', at: ago(3) }, verdicts: [{ sha: 'sha20', result: 'reject', at: ago(3) }] });
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1), task(2, 'in-review')], prs: [rejected], runs: { 2: [worker(2)] } }), cfg())), ['rework:2']);
  });

  test('not while ordinary work waits for a place, an area or the daily cap; work that is merely under way does not hold it', () => {
    const busy = [task(2, 'in-progress'), task(3, 'in-progress')];
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1), ...busy, task(4, 'ready')] }), cfg({ maxWorkers: 2, maxAgents: 9 }))), []);
    // An area that waiting work needs is not taken, also not one it needs beside the one it waits for. Any other is.
    const inArea = (...area) => kinds(plan(snap({ issues: [idle(1, 'ready', { area }), task(2, 'in-progress', { area: ['api'] }), task(4, 'ready', { area: ['api', 'web'] })] }), cfg({ maxWorkers: 9 })));
    assert.deepEqual([inArea('api'), inArea('web'), inArea('docs'), inArea()], [[], [], ['start:1'], ['start:1']]);
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1), task(4, 'ready')], machine: { starts: [ago(5)] } }), cfg({ maxStartsPerDay: 1 }))), []);
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1), task(2, 'in-progress')] }), cfg())), ['start:1']);
  });

  test('not while another project on the machine waits for a place here; idle work there, or a wait for its own limits, holds nothing back', () => {
    const at = (running) => kinds(plan(snap({ issues: [idle(1)], machine: beside(running) }), cfg()));
    assert.deepEqual(at({}), ['start:1']);
    for (const kind of ['machine', 'load', 'line', 'machineWorkers']) assert.deepEqual(at({ waitsHere: [kind] }), [], kind);
    for (const running of [{ waitsHere: ['machineReviewers'] }, { idle: 1 }]) assert.deepEqual(at(running), ['start:1'], JSON.stringify(running));
    // An engine that stopped ticking holds nothing back for ever.
    assert.deepEqual(at({ waitsHere: ['machine'], at: ago(24 * 60) }), ['start:1']);
    // And this is what such a project says.
    const full = plan(snap({ issues: [task(1, 'ready')], machine: { maxAgents: 1, ...beside({}) } }), cfg());
    assert.deepEqual([full.running.counts.waitsHere, full.running.counts.wants], [['machine'], { agents: 1, workers: 1, reviewers: 0 }]);
    const own = plan(snap({ issues: [task(1, 'in-progress'), task(2, 'ready')] }), cfg({ maxWorkers: 1 }));
    assert.deepEqual([own.running.counts.waitsHere, own.running.counts.wants], [undefined, undefined]);
  });

  test('never in the last free place, by any limit, nor with the last memory', () => {
    const at = (over, machine) => kinds(plan(snap({ issues: [idle(1)], machine }), cfg(over)));
    assert.deepEqual(at({ maxWorkers: 1 }), []);
    assert.deepEqual(at({ maxWorkers: 2 }), ['start:1']);
    assert.deepEqual(at({ maxAgents: 1 }), []);
    assert.deepEqual(at({}, { maxAgents: 2, ...beside({}) }), []);
    assert.deepEqual(at({}, { maxAgents: 3, ...beside({}) }), ['start:1']);
    assert.deepEqual(at({}, { maxWorkers: 1 }), []);
    assert.deepEqual(at({}, { limits: { agents: 1 } }), []);
    const load = (free) => ({ load: { at: NOW, memoryAvailableGb: free, memoryTotalGb: 32, diskFreeGb: 100 }, minFreeGb: 4 });
    assert.deepEqual(at({}, load(5)), []);
    assert.deepEqual(at({}, load(7)), ['start:1']);
    // Its review neither.
    const review = (maxReviewers) => kinds(plan(snap({ issues: [idle(1, 'in-review')], prs: [pr(20, 1)] }), cfg({ maxReviewers })));
    assert.deepEqual([review(1), review(2)], [[], ['review:1']]);
  });

  test('not while paused or while the line is stopped, and its starts are counted apart from the daily cap of others', () => {
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1)], machine: { paused: { at: ago(1) } } }), cfg())), []);
    const am = { sha: 'b'.repeat(40), state: 'broken', at: ago(1), note: 'x', ref: null, earlier: null };
    assert.equal(kinds(plan(snap({ issues: [idle(1)], afterMerge: am }), cfg())).includes('start:1'), false);
    const capped = (machine, issue) => kinds(plan(snap({ issues: [issue], machine }), cfg({ maxStartsPerDay: 1 })));
    assert.deepEqual(capped({ idleStarts: [ago(5)] }, idle(1)), []);
    assert.deepEqual(capped({ idleStarts: [ago(5)] }, task(1, 'ready')), ['start:1']);
  });

  test('its review and rework wait for a quiet moment too, and one of its own does not hold up another', () => {
    const inReview = { issues: [idle(1, 'in-review')], prs: [pr(20, 1)] };
    assert.deepEqual(kinds(plan(snap({ ...inReview, issues: [...inReview.issues, task(2, 'ready')] }), cfg())), ['start:2']);
    // Finishing before starting, and one of the two.
    assert.deepEqual(kinds(plan(snap({ ...inReview, issues: [...inReview.issues, idle(3)] }), cfg())), ['review:1']);
    assert.deepEqual(kinds(plan(snap({ ...inReview, issues: [...inReview.issues, idle(3, 'in-progress')] }), cfg())), []);
    const sentBack = pr(20, 1, { review: { state: 'FAILURE', at: ago(3) }, verdicts: [{ sha: 'sha20', result: 'reject', at: ago(3) }] });
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1, 'in-review')], prs: [sentBack], runs: { 1: [worker(1)] } }), cfg())), ['rework:1']);
  });

  test('it is no stock, no reason for a manager round, no sign of standing still, and shown apart', () => {
    const p = plan(snap({ issues: [idle(1, 'ready', { deps: [2] }), task(2, 'in-progress')] }), cfg({ minStock: 4 }));
    assert.deepEqual([p.stock.now, p.stock.afterMerges, kinds(p)], [0, 0, []]);
    assert.deepEqual(plan(snap({ issues: [idle(1)] }), cfg()).couldStart, []);
    assert.deepEqual(p.idle.tasks, [{ number: 1, title: 'task 1', state: 'ready' }]);
    assert.deepEqual(idleLines({ tasks: p.idle.tasks, hunts: null }, NOW), ['#1 task 1 · starts when nothing else can']);
  });
});

// ---- giving way ------------------------------------------------------------------------------------------------------------------

describe('idle work gives way', () => {
  const gives = (p) => p.actions.filter((a) => a.do === 'give-way').map((a) => [a.role, a.issue ?? null]);

  test('an ordinary task that needs its place gets it in the same tick, and the idle task is ready again, its tries unchanged', () => {
    const board = snap({ issues: [idle(1, 'in-progress'), task(2, 'in-progress'), task(3, 'ready')], releases: { 1: 2 } });
    const p = plan(board, cfg({ maxWorkers: 2 }));
    assert.deepEqual(kinds(p), ['give-way:1', 'start:3']);
    assert.match(p.actions[0].why, /makes room for task #3/);
    assert.equal(p.running.workers + p.running.starting, 2);
    assert.equal(p.running.counts.idle, undefined);
    // As the board is after it: ready, and not one try more, so it is not given up. It waits for the next quiet moment.
    const later = snap({ issues: [idle(1), task(2, 'in-progress'), task(3, 'in-progress')], releases: { 1: 2 }, lost: { 1: [ago(30)] }, runs: { 1: [worker(1)] } });
    assert.deepEqual(kinds(plan(later, cfg({ maxWorkers: 2 }))), []);
    assert.deepEqual(kinds(plan({ ...later, issues: [idle(1)] }, cfg({ maxWorkers: 2 }))), ['start:1']);
  });

  test('one that needs its area or its memory does too', () => {
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1, 'in-progress', { area: ['api'] }), task(3, 'ready', { area: ['api'] })] }), cfg())), ['give-way:1', 'start:3']);
    const machine = (free) => ({ load: { at: NOW, memoryAvailableGb: free, memoryTotalGb: 32, diskFreeGb: 100 }, minFreeGb: 4 });
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1, 'in-progress'), task(3, 'ready')], machine: machine(3) }), cfg())), ['give-way:1', 'start:3']);
    // Where stopping it would not help, it goes on.
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1, 'in-progress'), task(3, 'ready')], machine: machine(1) }), cfg())), []);
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1, 'in-progress'), task(2, 'in-progress', { area: ['api'] }), task(3, 'ready', { area: ['api'] })] }), cfg())), []);
  });

  test('it goes on beside work that has a place without it', () => {
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1, 'in-progress'), task(3, 'ready')] }), cfg())), ['start:3']);
  });

  test('a review, a rework and a hunt of it give way too, to anything', () => {
    const reviewed = pr(20, 1, { review: { state: 'PENDING', at: ago(20) }, reviewRuns: [{ role: 'reviewer', sha: 'sha20', at: ago(20), ref: 'R', thread: 'T' }] });
    const p = plan(snap({ issues: [idle(1, 'in-review'), task(2, 'in-review')], prs: [reviewed, pr(21, 2)] }), cfg({ maxReviewers: 1 }));
    assert.deepEqual([gives(p), kinds(p)], [[['reviewer', 1]], ['give-way:1', 'review:2']]);
    const sentBack = pr(20, 1, { review: { state: 'FAILURE', at: ago(40) }, verdicts: [{ sha: 'sha20', result: 'reject', at: ago(40) }] });
    const rework = plan(snap({ issues: [idle(1, 'in-progress'), task(3, 'ready')], prs: [sentBack], runs: { 1: [worker(1, ago(20), { role: 'rework', sha: 'sha20', reason: 'review' })] } }), cfg({ maxWorkers: 1 }));
    assert.deepEqual(kinds(rework), ['give-way:1', 'start:3']);
    assert.equal(rework.actions[0].pr, 20);
    const hunts = { runs: [{ reserved: true, at: ago(9), part: 'lib/' }, { begun: ago(9), ref: 'H', thread: 'TH', at: ago(8) }], done: [] };
    const hunting = plan(snap({ issues: [task(3, 'ready')], hunts }), cfg({ maxAgents: 1, huntBugs: true }));
    assert.deepEqual(hunting.actions.map((a) => [a.do, a.role ?? null, a.ref ?? null]), [['give-way', 'hunter', 'H'], ['start', null, null]]);
  });

  test('handed in and with nobody on it, it holds no area against ordinary work', () => {
    const issues = [idle(1, 'in-review', { area: ['api'] }), task(3, 'ready', { area: ['api'] })];
    assert.deepEqual(kinds(plan(snap({ issues, prs: [pr(20, 1)] }), cfg())), ['start:3']);
    assert.deepEqual(kinds(plan(snap({ issues: [issues[0], idle(3, 'ready', { area: ['api'] })], prs: [pr(20, 1, { review: { state: 'PENDING', at: ago(200) } })] }), cfg())), ['review:1']);
  });

  test('another project on the machine that waits for its place: its own engine stops it, and each wakes the other', () => {
    const machine = (running) => ({ maxAgents: 2, ...beside(running) });
    const waiting = plan(snap({ issues: [task(3, 'ready')], machine: { maxAgents: 1, ...beside({ idle: 1 }) } }), cfg());
    assert.deepEqual([kinds(waiting), waiting.wake], [[], ['acme/other']]);
    const holds = snap({ issues: [idle(1, 'in-progress')], machine: machine({ waitsHere: ['machine'] }) });
    const p = plan(holds, cfg());
    assert.deepEqual([kinds(p), p.wake, p.running.agents, p.running.counts.idle], [['give-way:1'], ['acme/other'], 0, undefined]);
    // Also while this one is paused. Not when the other waits for what it does not hold.
    assert.deepEqual(kinds(plan({ ...holds, machine: { ...holds.machine, paused: { at: ago(1) } } }, cfg())), ['give-way:1']);
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1, 'in-progress')], machine: machine({ waitsHere: ['machineReviewers'] }) }), cfg())), []);
    assert.deepEqual(kinds(plan(snap({ issues: [idle(1, 'in-progress')], machine: machine({}) }), cfg())), []);
  });

  test('what it still hands in is refused, and says why', () => {
    const why = takenOver({ runs: [worker(1)], lost: [{ at: ago(1), lost: ago(30), gaveWay: true }], thread: 'thread-1' });
    assert.match(why, /make room for other work/);
  });

  test('a place taken for it and not filled is given back whole', () => {
    const p = plan(snap({ issues: [idle(1)] }), cfg());
    const count = { agents: 1, at: NOW, ...p.running.counts };
    assert.deepEqual(withoutPlaces(count, Object.values(p.taking)).idle, undefined);
    assert.equal(count.idle, 1);
  });

  test('the program stops it before anything else, and what takes its place starts only once it is stopped', async () => {
    const actions = [{ do: 'give-way', role: 'worker', issue: 1, title: 'x', ref: 'R', thread: 'T', at: ago(9), why: 'it makes room for task #3' }, { do: 'start', issue: 3, title: 'y' }];
    assert.deepEqual(stepLines(stepsOf(actions[0], { repo: 'a/b' })).slice(0, 2), ['- stop the agent: ref R, thread T', '- crew release 1 --gave-way --reason "it makes room for task #3"']);
    assert.deepEqual(stepsOf({ ...actions[0], ref: null, thread: undefined }, { repo: 'a/b' })[0], { agent: 'stopStarted', with: { work: 'start #1', attempt: ago(9) } });
    const tick = async (stops) => {
      const calls = [];
      let plans = 0;
      const doing = {
        crew: async (args) => (calls.push(args.slice(0, 2).join(' ')), args[0] === 'claim' ? '{"at":"now"}' : '{}'),
        agents: { stop: async () => { await new Promise((r) => setTimeout(r, 20)); calls.push('stop'); if (!stops) throw new CrewError('it goes on'); }, start: async () => (calls.push('start'), { ref: 'r', thread: 't' }) },
      };
      const r = await carryOutTick({ plan: async () => ({ actions: (plans += 1) === 1 ? actions : [], notes: [], models: {}, cleanup: false }), repo: 'a/b', doing });
      return { calls, done: r.done };
    };
    assert.deepEqual((await tick(true)).calls, ['stop', 'release 1', 'claim 3', 'brief worker', 'start', 'claim 3']);
    const failed = await tick(false);
    assert.deepEqual(failed.calls, ['stop']);
    assert.match(failed.done.at(-1).left, /could not be stopped/);
  });
});

// ---- hunts ------------------------------------------------------------------------------------------------------------------------

describe('hunts for bugs', () => {
  const on = (over) => cfg({ huntBugs: true, ...over });
  const hunt = (minutes, { started = true, done, ...over } = {}) => ({
    runs: [{ reserved: true, at: ago(minutes), part: 'lib/', sha: 'c'.repeat(40), seen: [], ...over }, ...(started ? [{ begun: ago(minutes), ref: 'H', thread: 'TH', at: ago(minutes) }] : [])],
    done: done === undefined ? [] : [{ begun: ago(minutes), at: ago(minutes - 5), ...done }],
  });
  const all = (...list) => ({ runs: list.flatMap((h) => h.runs), done: list.flatMap((h) => h.done) });
  const hunts = (board, c = on()) => kinds(plan(snap(board), c)).filter((k) => k === 'hunt:').length;

  test('one starts when the project is quiet, and only where it is turned on', () => {
    assert.equal(hunts({}), 1);
    assert.equal(hunts({}, cfg()), 0);
    assert.equal(hunts({}, cfg({ huntBugs: 'yes' })), 0);
    assert.equal(plan(snap({}), on()).heartbeat, 'run');
    assert.equal(plan(snap({}), cfg()).heartbeat, 'pause');
  });

  test('none above the day\'s number, those that gave way included, nor during a pause or while an idle task is open', () => {
    const two = all(hunt(300, { done: {} }), hunt(200, { done: { stopped: true } }));
    assert.equal(hunts({ hunts: two }), 0);
    assert.equal(hunts({ hunts: two }, on({ maxHuntsPerDay: 3 })), 1);
    assert.equal(hunts({ hunts: all(hunt(25 * 60, { done: {} }), hunt(200, { done: {} })) }), 1);
    // A reservation that got no agent is none.
    assert.equal(hunts({ hunts: all(hunt(300, { done: {} }), hunt(200, { started: false })) }), 1);
    assert.equal(hunts({ machine: { paused: { at: ago(1) } } }), 0);
    for (const state of ['ready', 'in-progress', 'in-review', 'blocked', 'draft']) assert.equal(hunts({ issues: [idle(1, state)] }), 0, state);
  });

  test('none while one runs in the project, while anything ordinary starts or waits for its place, or in the last place', () => {
    assert.equal(hunts({ hunts: hunt(5) }), 0);
    assert.equal(hunts({ hunts: hunt(5, { started: false }) }), 0);
    assert.equal(hunts({ issues: [task(1, 'ready')] }), 0);
    assert.equal(hunts({}, on({ maxAgents: 1 })), 0);
    assert.equal(hunts({ machine: beside({ waitsHere: ['machine'] }) }), 0);
  });

  // Several projects on one machine, planned one after another as `crew next` does: each with the counts of the others.
  const load = (free) => ({ load: { at: NOW, memoryAvailableGb: free, memoryTotalGb: 32, diskFreeGb: 100 }, minFreeGb: 4 });
  function machineOf(boards, limits) {
    const running = new Map();
    const look = (name) => {
      const { config, ...board } = boards[name];
      const others = [...running].filter(([repo]) => repo !== name).map(([repo, count]) => ({ repo, running: count }));
      const p = plan(snap({ ...board, repo: name, machine: { ...limits, others } }), config ?? on());
      running.set(name, { agents: p.running.agents + p.running.starting, at: NOW, heartbeatMinutes: 30, ...p.running.counts });
      return p;
    };
    return { look, does: (name) => kinds(look(name)), boards };
  }
  const waitsForWorker = { issues: [task(1, 'in-progress'), task(2, 'ready')] };

  test('one starts while tasks wait for a worker\'s place, in another project or its own', () => {
    const m = machineOf({ a: { ...waitsForWorker, config: cfg({ maxWorkers: 1 }) }, b: {} }, { maxAgents: 12, ...load(12) });
    assert.deepEqual([m.does('a'), m.does('b')], [[], ['hunt:']]);
    const own = (maxAgents) => hunts(waitsForWorker, on({ maxWorkers: 1, maxAgents }));
    assert.deepEqual([own(3), own(2)], [1, 0]);
    // It takes no worker's place of the machine either, and an idle task does.
    assert.equal(hunts({ ...waitsForWorker, machine: { maxWorkers: 1 } }), 1);
    assert.deepEqual(kinds(plan(snap({ issues: [idle(3), ...waitsForWorker.issues] }), cfg({ maxWorkers: 1 }))), []);
  });

  test('none while work waits for a place on the machine or for memory, nor when no memory would be left for one more', () => {
    const beside = (limits) => {
      const m = machineOf({ a: { issues: [task(1, 'ready')] }, b: {} }, limits);
      return [m.does('a'), m.look('a').running.counts.waitsHere, m.does('b')];
    };
    assert.deepEqual(beside({ maxAgents: 0 }), [[], ['machine'], []]);
    assert.deepEqual(beside(load(3)), [[], ['load'], []]);
    assert.equal(hunts({ issues: [task(1, 'ready')], machine: load(3) }), 0);
    // The other's wait alone is enough, with places and memory to spare as this project sees it.
    for (const kind of ['machine', 'load']) assert.equal(hunts({ machine: { maxAgents: 9, ...load(20), others: [{ repo: 'a', running: { agents: 1, at: NOW, waitsHere: [kind] } }] } }), 0, kind);
    assert.deepEqual([hunts({ machine: load(5.9) }), hunts({ machine: load(6) })], [0, 1]);
  });

  test('two projects each have one at the same time, and together they leave the last place and the memory for one more', () => {
    const both = (limits) => {
      const m = machineOf({ a: {}, b: {} }, limits);
      return [m.does('a'), m.does('b')];
    };
    assert.deepEqual(both({ maxAgents: 3 }), [['hunt:'], ['hunt:']]);
    assert.deepEqual(both({ maxAgents: 2 }), [['hunt:'], []]);
    // The first is not in the reading yet, and needs 1.5 GB: with 7 GB one more agent would find none.
    assert.deepEqual([both(load(7)), both(load(8))], [[['hunt:'], []], [['hunt:'], ['hunt:']]]);
    // A second one in the same project does not start.
    const m = machineOf({ a: { hunts: hunt(5) }, b: { hunts: hunt(5) } }, { maxAgents: 9 });
    assert.deepEqual([m.does('a'), m.does('b'), m.does('a')], [[], [], []]);
  });

  test('of hunters in two projects, only as many stop as the work of a third needs places', () => {
    const third = (maxAgents, ready, limits = {}) => {
      const m = machineOf({ a: { hunts: hunt(30) }, b: { hunts: hunt(30) }, c: { issues: ready.map((n) => task(n, 'ready')), config: cfg({ maxTasksPerWorker: 1 }) } }, { maxAgents, ...limits });
      m.does('a');
      m.does('b');
      const c = m.look('c');
      return { c, does: [kinds(c), m.does('a'), m.does('b')], after: () => m.does('c') };
    };
    const one = third(2, [1]);
    assert.deepEqual([one.does, one.c.wake], [[[], ['give-way:'], []], ['a', 'b']]);
    assert.deepEqual(one.after(), ['start:1']);
    assert.deepEqual(third(2, [1, 2]).does, [[], ['give-way:'], ['give-way:']]);
    assert.deepEqual(third(3, [1, 2]).does, [['start:1'], ['give-way:'], []]);
    // What one gives back of memory shows only in a later reading, so both stop.
    assert.deepEqual(third(9, [1], load(3)).does, [[], ['give-way:'], ['give-way:']]);
    // A record that does not say how much is wanted.
    const old = { others: [{ repo: 'c', running: { agents: 0, at: NOW, waitsHere: ['machine'] } }] };
    assert.deepEqual(kinds(plan(snap({ hunts: hunt(30), machine: { maxAgents: 9, ...old } }), on())), ['give-way:']);
  });

  test('one that runs stops in the tick in which work of its own project needs its place or its memory, and one elsewhere goes on', () => {
    const own = (limits) => {
      const m = machineOf({ a: { hunts: hunt(30), issues: [task(1, 'ready')] }, b: { hunts: hunt(30) } }, limits);
      m.does('b');
      return [m.does('a'), m.does('b')];
    };
    assert.deepEqual(own({ maxAgents: 2 }), [['give-way:', 'start:1'], []]);
    assert.deepEqual(own(load(3))[0], ['give-way:', 'start:1']);
  });

  test('the board says in one line why none starts, and only when one could be due', () => {
    const line = (board, c = on()) => {
      const lines = idleLines(plan(snap(board), c).idle, NOW).filter((l) => l.startsWith('Hunts for bugs'));
      assert.equal(lines.length, 1);
      return lines[0].split('none starts now: ')[1] ?? null;
    };
    assert.match(line({ issues: [task(1, 'ready')], machine: { maxAgents: 0 } }), /^task #1 waits for a place on this machine$/);
    assert.match(line({ machine: { others: [{ repo: 'secret/name', running: { agents: 1, at: NOW, waitsHere: ['load'] } }] } }), /^work in another project on this machine waits for room/);
    assert.match(line({ machine: { maxAgents: 1 } }), /this machine's limit of 1 agents leaves only the last place/);
    assert.match(line({}, on({ maxAgents: 1 })), /this project's limit of 1 agents leaves only the last place/);
    assert.match(line({ machine: load(5) }), /memory on this machine for one more agent/);
    assert.match(line({ machine: load(3) }), /3\.0 GB of memory is free/);
    assert.match(line({ issues: [task(1, 'ready')] }), /goes first/);
    assert.match(line({ issues: [idle(1, 'draft')] }), /an idle task is open/);
    assert.match(line({ machine: { paused: { at: ago(1) } } }), /paused/);
    // One starts, one runs, or the day's number is used up.
    for (const board of [{}, { hunts: hunt(5) }]) assert.equal(line(board), null);
    assert.equal(line({ hunts: hunt(200, { done: {} }), machine: { maxAgents: 1 } }, on({ maxHuntsPerDay: 1 })), null);
  });

  test('one that ended without a word, or takes too long, is stopped, and its part does not count', () => {
    assert.deepEqual(plan(snap({ hunts: hunt(30) }), on()).actions, []);
    assert.deepEqual(plan(snap({ hunts: hunt(90) }), on()).actions.map((a) => [a.do, a.role]), [['give-way', 'hunter']]);
    const ended = plan(snap({ hunts: hunt(30), machine: { ended: [{ ref: 'H', at: ago(30), reason: null }] } }), on());
    assert.match(ended.actions[0].why, /without a report/);
    assert.equal(huntState(hunt(90, { done: { stopped: true } }), Date.parse(NOW)).last, null);
  });

  test('the repository is cut into parts that one agent can read, and nothing is left out or read twice', () => {
    const file = (path, size = 1000) => ({ path, size, sha: path.padEnd(40, '0'), type: 'blob' });
    const tree = { tree: [file('README.md'), file('big.mjs', PART_BYTES * 2), file('logo.png'), file('package-lock.json'), { path: 'lib', type: 'tree' }, ...['a', 'b', 'c', 'd'].map((n) => file(`lib/${n}.mjs`, PART_BYTES * 0.4)), file('web/x/one.js'), file('web/y/two.js')] };
    const files = filesIn(tree);
    assert.equal(files.some((f) => /png|lock/.test(f.path)), false);
    const parts = partsOf(files);
    assert.deepEqual(parts.map((p) => p.paths), [['README.md'], ['big.mjs'], ['lib/a.mjs', 'lib/b.mjs'], ['lib/c.mjs', 'lib/d.mjs'], ['web/']]);
    assert.deepEqual(parts.flatMap((p) => p.files.map((f) => f.path)).sort(), files.map((f) => f.path).sort());
    assert.deepEqual(partsOf([]), []);
  });

  test('the lock files of package managers are left out, and code named after a lock is not', () => {
    const kept = (...paths) => filesIn({ tree: paths.map((path) => ({ path, size: 1000, sha: '1', type: 'blob' })) }).map((f) => f.path);
    const code = ['lib/engine-lock.mjs', 'testing/clock.mjs', 'src/block.ts', 'bin/with-lock'];
    assert.deepEqual(kept(...code), code);
    assert.deepEqual(kept('package-lock.json', 'yarn.lock', 'web/pnpm-lock.yaml', 'pnpm-lock.yaml', 'Cargo.lock', 'bun.lockb', '.terraform.lock.hcl'), []);
  });

  test('the next part: what changed before what did not, and of those the one looked at longest ago', () => {
    const part = (name, sha = '1') => ({ name, files: [{ path: `${name}x`, sha: sha.repeat(40) }] });
    const [a, b, c] = [part('a/'), part('b/'), part('c/')];
    const looked = (minutes, p, done = {}) => hunt(minutes, { seen: p.files.map(seenAs), done });
    const next = (parts, ...list) => partToHunt(parts, all(...list))?.name ?? null;
    assert.equal(next([a, b, c]), 'a/');
    assert.equal(next([a, b, c], looked(300, a)), 'b/');
    assert.equal(next([a, b, c], looked(300, a), looked(200, b), looked(100, c)), 'a/');
    // #c changed since: it goes first, though it was looked at last. With two that changed, the older.
    assert.equal(next([a, b, part('c/', '2')], looked(300, a), looked(200, b), looked(100, c)), 'c/');
    assert.equal(next([a, part('b/', '2'), part('c/', '2')], looked(300, a), looked(200, b), looked(100, c)), 'b/');
    // One that was stopped did not look at it.
    assert.equal(next([a, b], looked(300, a, { stopped: true }), looked(200, b)), 'a/');
    assert.equal(next([]), null);
  });

  test('what was turned down is in the next brief for that part as not to be filed, and in no other part\'s', () => {
    const findings = [
      { number: 5, title: 'Mend two bugs', body: '- `lib/a.mjs:12` returns null for an empty list\n- `web/x.js:3` counts one too many', state: 'CLOSED', turnedDown: true, dropped: [] },
      { number: 6, title: 'Mend one', body: '- lib/b.mjs:7 x', state: 'CLOSED', turnedDown: false, dropped: ['lib/b.mjs:9: the caller checks it already'] },
      { number: 7, title: 'Rethink lib/c.mjs:1', body: '', state: 'OPEN', turnedDown: false, dropped: [] },
    ];
    const brief = (paths) => hunterBrief({ slug: 'acme/tools', public: false }, cfg(), snap({}), { name: paths[0], paths, sha: 'c'.repeat(40) }, findings, ['lib/a.mjs:40 sends mail twice']);
    const lib = brief(['lib/']);
    const [, down] = lib.split('NOT to be filed again');
    assert.match(down, /#5 "Mend two bugs" was closed as not wanted\.\n {2}- `lib\/a\.mjs:12` returns null/);
    assert.doesNotMatch(down, /web\/x\.js/);
    assert.match(down, /In #6, found to be none: lib\/b\.mjs:9/);
    assert.doesNotMatch(down, /lib\/b\.mjs:7/);
    assert.match(down, /On the board already.*\n- #7/);
    assert.match(down, /sends mail twice/);
    assert.match(brief(['docs/']), /Nothing about this part was turned down before/);
  });

  test('settings: off by default, checked, and said when they leave it no room', () => {
    assert.deepEqual([DEFAULT_CONFIG.huntBugs, DEFAULT_CONFIG.maxHuntsPerDay], [false, 2]);
    assert.deepEqual(configProblems(cfg()), []);
    assert.deepEqual(configProblems(on()), []);
    assert.match(configProblems(cfg({ huntBugs: 'yes' }))[0], /"huntBugs".*must be true or false/);
    for (const n of [0, 1.5, '2', null]) assert.match(configProblems(cfg({ maxHuntsPerDay: n }))[0], /"maxHuntsPerDay"/, String(n));
    assert.match(configProblems(on({ maxWorkers: 1, maxReviewers: 1 }))[0], /"maxWorkers" is 1 and "maxReviewers" is 1/);
  });

  test('the field and the place of a finding are read however they are written', () => {
    assert.equal(parseFields('- **Idle:** yes').idle, true);
    assert.equal(parseFields('Idle: no').idle, undefined);
    assert.equal(parseFields(idleText('## Goal\n\nx\n\n---\nDepends on: none\nArea: api')).idle, true);
    assert.equal(idleText('Idle: yes'), 'Idle: yes');
    assert.equal(namesPlace('see `src/app/[id]/page.tsx:12`'), true);
    for (const place of ['docker/Dockerfile:3', 'Dockerfile:3', 'Makefile:12', '.gitignore:4', '- [ ] (`docker/.env:1`)', './gradlew:7']) assert.equal(namesPlace(place), true, place);
    for (const none of ['at 12:30', 'localhost:3000', 'http://localhost:3000', 'on 24/12:30']) assert.equal(namesPlace(none), false, none);
  });
});

// ---- the commands -----------------------------------------------------------------------------------------------------------------

describe('the commands', { concurrency: 3 }, () => {
  const since = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const issue = (number, title, labels, more = {}) => ({ number, title, url: `https://example.test/${number}`, createdAt: since(100), updatedAt: since(5), state: 'OPEN', labels, body: '## Goal\n\nx\n', comments: [], ...more });
  const said = (kind, data, minutes) => ({ body: `x ${marker(kind, { ...data, at: since(minutes) })}`, createdAt: since(minutes), authorAssociation: 'OWNER' });
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let made = 0;
  function machine(b, cwd = dir) {
    const name = join(dir, `machine ${(made += 1)}`);
    mkdirSync(join(name, 'projects'), { recursive: true });
    writeFileSync(`${name}.json`, JSON.stringify({ config: { huntBugs: true }, prs: [], ...b }));
    const { CREW_PINNED: _, T3CODE_THREAD_ID: __, ...inherited } = process.env;
    // crew commits a worker's unfinished work itself, which must not wait on this machine's signing key.
    const env = { ...inherited, CREW_HOME: name, FAKE_BOARD: `${name}.json`, FAKE_LIVE: '1', NODE_OPTIONS: `--import=${PRELOAD}`, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
    const run = (...args) => new Promise((resolve) => execFile(process.execPath, [`${KIT}/bin/crew.mjs`, ...args, '--repo', 'acme/tools'], { cwd, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })));
    const okay = async (...args) => {
      const r = await run(...args);
      assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
      return r.out;
    };
    return { home: name, run, okay, now: () => JSON.parse(readFileSync(`${name}.json`, 'utf8')) };
  }
  const file = (name, text) => (writeFileSync(join(dir, name), text), join(dir, name));

  test('a hunt from its reservation to the task it files, and the next part after it', async () => {
    const blob = (path) => ({ path, type: 'blob', size: 100_000, sha: 'a1'.repeat(20) });
    const m = machine({ issues: [], tree: [blob('lib/a.mjs'), blob('web/b.js')] });
    assert.equal(JSON.parse(await m.okay('hunt', 'start')).part, 'lib/');
    assert.match((await m.run('hunt', 'start')).err, /Someone else has the hunt/);
    await m.okay('hunt', 'start', '--ref', 'R', '--thread', 'T');
    assert.match(await m.okay('brief', 'hunter'), /- lib\/ \(everything in it\)/);
    const body = '## Goal\n\nTwo bugs are mended.\n\n## Scope\n\n- `lib/a.mjs:3` fails on an empty list.\n\n## Acceptance criteria\n\n- [ ] A test calls it with an empty list.\n';
    assert.match((await m.run('hunt', 'done', '--title', 'Mend it', '--body-file', file('vague.md', body.replace(':3', '')))).err, /No finding says where it is/);
    const draft = file('draft.md', `${body}\n## Before this is ready\n\nChoose what an empty list means.\n`);
    const { issue: big } = JSON.parse(await m.okay('hunt', 'draft', '--title', 'Rethink it', '--body-file', draft));
    const { issue: filed } = JSON.parse(await m.okay('hunt', 'done', '--title', 'Mend it', '--body-file', file('found.md', body), '--tell', 'lib/a.mjs:9 charges twice'));
    const b = m.now();
    const of = (n) => b.issues.find((i) => i.number === n);
    assert.deepEqual([of(filed).labels.sort(), parseFields(of(filed).body).idle], [[HUNT_FOUND_LABEL, 'ready', 'task'], true]);
    assert.deepEqual([of(big).labels.sort(), parseFields(of(big).body).idle], [[HUNT_FOUND_LABEL, 'task'], undefined]);
    const record = b.issues.find((i) => i.labels.includes(HUNTS_LABEL));
    assert.ok(record.labels.includes('attention'));
    const kept = readHunts(record.comments);
    assert.deepEqual([kept.runs[0].sha, kept.done[0].issue, kept.done[0].told], ['d'.repeat(40), filed, 'lib/a.mjs:9 charges twice']);
    // It ended, so a late word is refused, and the next reads the other part.
    assert.match((await m.run('hunt', 'done', '--nothing')).err, /No hunt runs/);
    assert.equal(JSON.parse(await m.okay('hunt', 'start')).part, 'web/');
    await m.okay('hunt', 'stopped', '--reason', 'a trial');
    // A finding in the task turns out to be none.
    await m.okay('hunt', 'drop', String(filed), '--note', 'lib/a.mjs:3: nobody calls it with an empty list');
    assert.equal(readMarkers(m.now().issues.find((i) => i.number === filed).comments, 'hunt-dropped').length, 1);
  });

  test('with more parts than the newest comments tell of, each has its turn before one is read twice', async () => {
    // Forty parts of one file each, all but the last looked at: 117 comments, of which GitHub gives the newest 100 at once.
    const blobs = Array.from({ length: 40 }, (_, i) => ({ path: `p${String(i).padStart(2, '0')}.js`, type: 'blob', size: 100_000, sha: 'a1'.repeat(20) }));
    const comments = blobs.slice(0, 39).flatMap((f, i) => {
      const at = since(5000 - i * 10);
      const by = (kind, data) => ({ ...said(kind, data, 5000 - i * 10), body: `x ${marker(kind, { ...data, at })}` });
      return [by('hunt', { reserved: true, part: f.path, paths: [f.path], sha: 'c'.repeat(40), seen: [seenAs(f)] }), by('hunt', { begun: at, ref: 'R', thread: 'T' }), by('hunt-done', { begun: at })];
    });
    assert.ok(comments.length > 100);
    const m = machine({ issues: [issue(9, 'Hunts', [HUNTS_LABEL], { comments })], tree: blobs });
    assert.equal(JSON.parse(await m.okay('hunt', 'start')).part, 'p39.js');
    await m.okay('hunt', 'start', '--ref', 'R', '--thread', 'T');
    await m.okay('hunt', 'done', '--nothing');
    assert.equal(JSON.parse(await m.okay('hunt', 'start')).part, 'p00.js');
  });

  test('a finding turned down before the newest hundred is still not to be filed, and one that is not small goes to the manager', async () => {
    const found = Array.from({ length: 130 }, (_, i) => issue(100 + i, `Mend ${i}`, ['task', HUNT_FOUND_LABEL], { state: 'CLOSED', stateReason: i ? 'COMPLETED' : 'NOT_PLANNED', body: `- lib/a.mjs:${i + 1} goes wrong` }));
    const m = machine({ issues: found });
    const brief = await m.okay('brief', 'hunter');
    assert.match(brief, /NOT to be filed again.*\n- #100 "Mend 0" was closed as not wanted\.\n {2}- lib\/a\.mjs:1 goes wrong/);
    assert.doesNotMatch(brief, /#101/);

    // The worker on a task from a hunt, with no hunt running.
    const body = file('big.md', '## Goal\n\nlib/a.mjs:7 goes wrong.\n\n## Before this is ready\n\nChoose how.\n');
    const { issue: draft, from } = JSON.parse(await m.okay('hunt', 'draft', '--from', '129', '--title', 'Rethink it', '--body-file', body));
    assert.equal(from, 129);
    assert.deepEqual(m.now().issues.find((i) => i.number === draft).labels.sort(), [HUNT_FOUND_LABEL, 'task']);
    const next = await m.okay('brief', 'hunter');
    assert.match(next, new RegExp(`On the board already.*\\n- #${draft} "Rethink it"`));
    assert.doesNotMatch(next, /found to be none/);
    assert.match((await m.run('hunt', 'draft', '--title', 'x', '--body-file', body)).err, /No hunt runs/);
  });

  test('a worker that gives way: what it had is on its branch, the task is ready, and the next goes on from there', async () => {
    const root = join(dir, 'work');
    mkdirSync(root);
    git(root, 'init', '-q', '--bare', '-b', 'main', join(dir, 'origin.git'));
    git(root, 'init', '-q', '-b', 'main', 'main');
    const main = join(root, 'main');
    git(main, 'remote', 'add', 'origin', join(dir, 'origin.git'));
    writeFileSync(join(main, 'a.txt'), 'one\n');
    git(main, 'add', '.');
    git(main, 'commit', '-q', '-m', 'Begin');
    git(main, 'push', '-q', '-u', 'origin', 'main');
    const claimed = [said('run', { role: 'worker' }, 20), said('run', { role: 'worker', ref: 'R', thread: 'T' }, 19)];
    const b = { config: {}, issues: [issue(12, 'Mend it', ['task', 'in-progress'], { body: '## Goal\n\nx\n\nIdle: yes\n', comments: claimed })], branches: { 'refs/heads/t/12-mend-it': 'e'.repeat(40) } };
    const tree = join(root, '.t3', 'worktrees', 'tools', 'w');
    mkdirSync(join(root, '.t3', 'worktrees', 'tools'), { recursive: true });
    git(main, 'worktree', 'add', '-q', '-b', 't/12-mend-it', tree);
    const m = machine(b, tree);
    // Its brief, read in its folder, is what tells crew whose folder that is.
    assert.match(await m.okay('brief', 'worker', '12'), /This is idle work[\s\S]*real but not small[\s\S]*crew hunt draft --from/);
    writeFileSync(join(tree, 'a.txt'), 'two\n');
    writeFileSync(join(tree, 'new.txt'), 'new\n');
    const given = JSON.parse(await m.okay('release', '12', '--gave-way', '--reason', 'it makes room for task #3'));
    assert.deepEqual([given.gaveWay, given.state, given.kept, given.note], [true, 'ready', 't/12-mend-it', undefined]);
    assert.equal(git(join(dir, 'origin.git'), 'show', 't/12-mend-it:a.txt'), 'two');
    assert.equal(git(join(dir, 'origin.git'), 'show', 't/12-mend-it:new.txt'), 'new');
    const it = m.now().issues[0];
    assert.deepEqual(it.labels.sort(), ['ready', 'task']);
    const [release] = readMarkers(it.comments, 'release');
    assert.deepEqual([release.noWorker, release.gaveWay, release.lost], [true, true, claimed[1].createdAt]);
    assert.match(await m.okay('brief', 'worker', '12'), /Go on with the branch `t\/12-mend-it`.*stopped to make room for other work/);
    assert.match((await m.run('release', '12', '--gave-way', '--block', '--reason', 'x')).err, /not both/);
    assert.ok(readdirSync(tree).includes('new.txt'));
  });

  describe('a question a worker stopped on, answered, and the task claimed again', () => {
    const branches = { 'refs/heads/t/12-mend-it': 'e'.repeat(40) };
    const anew = /Work on a new branch named `t\/12-mend-it`, made from `origin\/main`/;
    /** The brief of the worker that starts after the answer. */
    const briefAfter = async (state, comments, more) => {
      const m = machine({ config: {}, issues: [issue(12, 'Mend it', ['task', state], { comments })], ...more });
      const { question } = JSON.parse(await m.okay('ask', '--title', 'Which word?', '--text', 'Red or blue?', '--blocks', '12'));
      const task = m.now().issues.find((i) => i.number === 12);
      assert.deepEqual([task.labels.sort(), parseFields(task.body).deps], [['ready', 'task'], [question]]);
      await m.okay('answer', String(question), '--text', 'Red.');
      await m.okay('claim', '12');
      return m.okay('brief', 'worker', '12');
    };
    const worked = () => [said('run', { role: 'worker' }, 20), said('run', { role: 'worker', ref: 'R', thread: 'T' }, 19)];

    test('the next goes on with the branch it pushed, and is told why', async () => {
      const brief = await briefAfter('in-progress', worked(), { branches });
      assert.match(brief, /Go on with the branch `t\/12-mend-it`.*pushed it before it stopped to ask the owner something/);
      assert.doesNotMatch(brief, anew);
    });

    test('without a branch on GitHub the next makes a new one', async () => {
      const brief = await briefAfter('in-progress', worked(), {});
      assert.match(brief, anew);
      assert.doesNotMatch(brief, /Go on with the branch/);
    });

    test('a question on a task no worker had says nothing of a branch', async () => {
      const brief = await briefAfter('ready', [], { branches });
      assert.match(brief, anew);
      assert.doesNotMatch(brief, /Go on with the branch/);
    });

    test('only a pull request of the repository itself keeps the task where it is', async () => {
      const pull = (isCrossRepository) => [{ number: 40, title: 'Mend it', url: 'https://example.test/pr/40', body: 'Closes #12', headRefName: 't/12-mend-it', headRefOid: 'e'.repeat(40), isDraft: false, isCrossRepository, mergeable: 'MERGEABLE', createdAt: since(15), updatedAt: since(15), closingIssuesReferences: [{ number: 12 }], comments: [], state: 'OPEN' }];
      for (const [cross, state, asked] of [[true, 'ready', 1], [false, 'in-progress', 0]]) {
        const m = machine({ config: {}, issues: [issue(12, 'Mend it', ['task', 'in-progress'], { comments: worked() })], prs: pull(cross) });
        await m.okay('ask', '--title', 'Which word?', '--text', 'Red or blue?', '--blocks', '12');
        const task = m.now().issues.find((i) => i.number === 12);
        assert.deepEqual([[...task.labels].sort(), readMarkers(task.comments, 'worker-asked').length], [[state, 'task'].sort(), asked]);
      }
    });

    test('of a worker that asked and one that gave way, the last is named', async () => {
      const gave = said('release', { blocked: false, noWorker: true, gaveWay: true }, 30);
      assert.match(await briefAfter('in-progress', [gave, ...worked()], { branches }), /stopped to ask the owner something/);
    });
  });

  test('`crew task` and `crew ready` make idle work, and not of what cannot be', async () => {
    const body = file('task.md', '## Goal\n\nx\n\n## Acceptance criteria\n\n- [ ] A test shows it.\n');
    const m = machine({ issues: [issue(5, 'A draft', ['task'], { body: readFileSync(body, 'utf8') }), issue(6, 'Urgent', ['task', 'priority'], { body: readFileSync(body, 'utf8') })] });
    const filed = JSON.parse(await m.okay('task', '--idle', '--title', 'Tidy up', '--body-file', body));
    assert.deepEqual([filed.state, filed.idle], ['ready', true]);
    assert.equal(parseFields(m.now().issues.find((i) => i.number === filed.issue).body).idle, true);
    assert.match((await m.run('task', '--idle', '--priority', '--title', 'x', '--body-file', body)).err, /--idle does not go with --priority/);
    assert.deepEqual(JSON.parse(await m.okay('ready', '5', '--idle')), { ready: [5], idle: [5] });
    assert.match((await m.run('ready', '6', '--idle')).err, /no idle work/);
    assert.match(await m.okay('board'), /Idle work, only while there is nothing else to do \(2\)\n {2}#5 A draft · starts when nothing else can/);
    assert.match(await m.okay('board'), /Hunts for bugs: 0 of 2 in the last 24 hours; none starts now: an idle task is open/);
    assert.match(await m.okay('role', 'hunter'), /# Crew hunter/);
  });
});
