// The stock (lib/plan.mjs): how many tasks could run side by side, the manager round that is due when it is low, and how
// many tasks may be in one area at once. Every board here is made up. CREW_HOME points at a throwaway folder before crew's
// modules load, so that nothing is read from, or written to, the machine's own.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-stock-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { roundBrief } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, areaLimits, configProblems, minStockOf } = await import('../lib/model.mjs');
const { boardView, roundLines } = await import('../lib/overview.mjs');
const { chainsOf, plan, roundBasis } = await import('../lib/plan.mjs');
const { writeState } = await import('../lib/state.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
// Without bundles (test/plan.test.mjs), which would put together what is counted here one by one.
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, maxTasksPerWorker: 1, ...over });

const task = (number, state, over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', ...(state === 'draft' ? [] : [state])], deps: [], area: [], priority: false, createdAt: ago(1000), updatedAt: ago(5), ...over });
const question = (number) => ({ number, title: `question ${number}`, kind: 'question', state: null, labels: ['needs-owner', 'asked'], deps: [], area: [] });
const pr = (number, issue, over = {}) => ({ number, issue, title: `pr ${number}`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: { state: 'PENDING', at: ago(5) }, reviewRuns: [], verdicts: [], ...over });

/** A board on which every task in progress has a worker. */
function snap({ issues = [], prs = [], rounds = { runs: [], done: [] }, answers = [], ...over } = {}) {
  const deps = Object.fromEntries(issues.map((i) => [i.number, { state: 'OPEN' }]));
  const runs = Object.fromEntries(issues.filter((i) => i.state === 'in-progress').map((i) => [i.number, [{ role: 'worker', at: ago(5), ref: `agent-${i.number}`, thread: `thread-${i.number}` }]]));
  return { now: NOW, issues, prs, deps, runs, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null, rounds, notes: [], answers, ...over };
}

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const chain = (from, to) => range(from, to).map((n) => task(n, 'ready', n === from ? {} : { deps: [n - 1] }));
const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue ?? a.pr ?? ''}`);
const round = (p) => p.actions.find((a) => a.do === 'round');
const counts = (p) => [p.stock.now, p.stock.afterMerges];

/** A round that started `started` minutes ago and ended ten minutes later, on board `then`. */
const ranOn = (then, started) => ({
  runs: [{ reserved: true, at: ago(started) }, { begun: ago(started), thread: 'thread-r', ref: null, at: ago(started) }],
  done: [{ at: ago(started - 10), basis: roundBasis(then), note: 'cut #3 in two' }],
});

// ---- counting ------------------------------------------------------------------------------------------------------

test('ten ready tasks in one chain count as one, ten loose ones as ten', () => {
  const p = plan(snap({ issues: chain(1, 10) }), cfg());
  assert.deepEqual(counts(p), [1, 1]);
  assert.deepEqual(p.stock.chains, [{ from: 1, waiting: 9, longest: range(1, 10) }]);
  assert.deepEqual(counts(plan(snap({ issues: range(1, 10).map((n) => task(n, 'ready')) }), cfg())), [10, 10]);
});

test('the stock after the merges under way counts what they let start, by dependency and by area', () => {
  const issues = [task(1, 'in-progress', { area: ['api'] }), task(2, 'ready', { deps: [1] }), task(3, 'ready', { deps: [1] }), task(4, 'ready', { area: ['api'] }), task(5, 'ready', { deps: [3] }), task(6, 'ready', { deps: [9] }), question(9)];
  const p = plan(snap({ issues }), cfg());
  // #5 waits for a task that is itself in stock, #6 for the owner.
  assert.deepEqual(counts(p), [0, 3]);
  // Work in review counts as under way; work that is only a draft does not.
  assert.deepEqual(counts(plan(snap({ issues: [task(1, 'in-review'), task(2, 'ready', { deps: [1] })], prs: [pr(10, 1)] }), cfg())), [0, 1]);
  assert.deepEqual(counts(plan(snap({ issues: [task(1, 'draft'), task(2, 'ready', { deps: [1] })] }), cfg())), [0, 0]);
});

test('tasks in one area count as one, a group as one, and areas and dependencies are taken together', () => {
  const inArea = plan(snap({ issues: range(1, 4).map((n) => task(n, 'ready', { area: ['api'] })) }), cfg());
  assert.deepEqual(counts(inArea), [1, 1]);
  assert.deepEqual(inArea.stock.areas, [{ area: 'api', limit: 1, waiting: [2, 3, 4] }]);
  assert.deepEqual(counts(plan(snap({ issues: range(1, 4).map((n) => task(n, 'ready', { area: ['api'] })) }), cfg({ maxTasksPerArea: 2 }))), [2, 2]);
  assert.deepEqual(counts(plan(snap({ issues: [task(1, 'ready', { together: [2, 3] }), task(2, 'ready'), task(3, 'ready'), task(4, 'ready')] }), cfg())), [2, 2]);
  // After #1 merges, #2 and #3 no longer wait for it, but they share an area.
  assert.deepEqual(counts(plan(snap({ issues: [task(1, 'in-progress'), task(2, 'ready', { deps: [1], area: ['web'] }), task(3, 'ready', { deps: [1], area: ['web'] })] }), cfg())), [0, 1]);
});

test('the stock does not depend on how many workers may start now', () => {
  const issues = range(1, 5).map((n) => task(n, 'ready'));
  for (const over of [{ maxWorkers: 1 }, { maxWorkers: 5 }, { maxAgents: 0 }]) assert.deepEqual(counts(plan(snap({ issues }), cfg(over))), [5, 5]);
});

test('chainsOf puts what most tasks wait behind first, and ends on a circle and on a board with very many ways through', () => {
  const waits = [{ issue: 2, on: [1] }, { issue: 3, on: [2] }, { issue: 4, on: [1] }, { issue: 6, on: ['acme/tools#5'] }];
  assert.deepEqual(chainsOf(waits), [{ from: 1, waiting: 3, longest: [1, 2, 3] }, { from: 'acme/tools#5', waiting: 1, longest: ['acme/tools#5', 6] }]);
  assert.deepEqual(chainsOf([{ issue: 2, on: [1, 3] }, { issue: 3, on: [2] }]), [{ from: 1, waiting: 2, longest: [1, 2, 3] }]);
  // Forty layers of three, each waiting for all of the layer before: 3^40 ways through.
  const layers = range(1, 40).flatMap((l) => [0, 1, 2].map((k) => ({ issue: l * 3 + k, on: [0, 1, 2].map((j) => (l - 1) * 3 + j) })));
  assert.equal(chainsOf(layers)[0].longest.length, 41);
});

// ---- the round ------------------------------------------------------------------------------------------------------

const busyWith = (...rest) => [task(1, 'in-progress'), task(2, 'in-progress'), ...rest];

test('a low stock plans a round while all places are taken', () => {
  const issues = busyWith(...chain(3, 12));
  const p = plan(snap({ issues }), cfg({ maxWorkers: 2 }));
  assert.deepEqual(kinds(p), ['round:']);
  assert.equal(p.stock.low, true);
  assert.equal(p.stock.min, 4);
  assert.match(round(p).why, /the stock is low: 1 task\(s\) could start side by side now, 1 once the work under way has merged \(wanted: at least 4\)/);
  // Enough to go on with: none. Nor with the minimum at 0, or rounds off.
  assert.equal(round(plan(snap({ issues: busyWith(...range(3, 6).map((n) => task(n, 'ready')), task(7, 'draft')) }), cfg({ maxWorkers: 2 }))), undefined);
  assert.equal(round(plan(snap({ issues }), cfg({ maxWorkers: 2, minStock: 0 }))), undefined);
  assert.equal(round(plan(snap({ issues }), cfg({ maxWorkers: 2, managerRounds: false }))), undefined);
  // The minimum is a setting.
  assert.equal(round(plan(snap({ issues }), cfg({ maxWorkers: 2, minStock: 1 }))), undefined);
  assert.ok(round(plan(snap({ issues }), cfg({ maxWorkers: 2, minStock: 2 }))));
});

test('a low stock plans no round when nothing on the board waits, while one runs, or while paused', () => {
  const none = plan(snap({ issues: busyWith(task(3, 'ready')) }), cfg({ maxWorkers: 2 }));
  assert.equal(none.stock.low, true);
  assert.deepEqual(kinds(none), []);
  const issues = busyWith(...chain(3, 6));
  const running = { runs: [{ reserved: true, at: ago(5) }], done: [] };
  assert.equal(round(plan(snap({ issues, rounds: running }), cfg({ maxWorkers: 2 }))), undefined);
  assert.equal(round(plan(snap({ issues, machine: { paused: { at: ago(5), reason: null } } }), cfg({ maxWorkers: 2 }))), undefined);
});

test('a round for a low stock does not start again when nothing changed since the last', () => {
  const issues = busyWith(...chain(3, 6), task(7, 'draft'));
  const rounds = ranOn(snap({ issues }), 600);
  const same = plan(snap({ issues, rounds }), cfg({ maxWorkers: 2 }));
  assert.equal(same.stock.low, true);
  assert.deepEqual(kinds(same), []);
  assert.equal(same.managerRound.waitsUntil, null);
  // A ready task that a worker started is no change in how the work is cut.
  const started = issues.map((i) => (i.number === 3 ? task(3, 'in-progress') : i));
  assert.equal(round(plan(snap({ issues: started, rounds }), cfg({ maxWorkers: 3 }))), undefined);
  // A ready task that is new, or whose brief was edited, is; so is a merge.
  assert.match(round(plan(snap({ issues: [...issues, task(8, 'ready', { deps: [6] })], rounds }), cfg({ maxWorkers: 2 }))).why, /new or changed ready tasks: #8/);
  assert.match(round(plan(snap({ issues: issues.map((i) => (i.number === 5 ? { ...i, editedAt: ago(20) } : i)), rounds }), cfg({ maxWorkers: 2 }))).why, /new or changed ready tasks: #5/);
  assert.match(round(plan(snap({ issues: issues.filter((i) => i.number !== 1), rounds }), cfg({ maxWorkers: 1 }))).why, /closed since: #1/);
  // A round recorded before ready tasks were part of the basis says nothing about them.
  const old = { ...rounds, done: [{ ...rounds.done[0], basis: { ...rounds.done[0].basis, others: undefined } }] };
  assert.deepEqual(kinds(plan(snap({ issues, rounds: old }), cfg({ maxWorkers: 2 }))), []);
});

test('a round for a low stock keeps its own least time between rounds', () => {
  const before = busyWith(...chain(3, 6));
  const issues = [...before, task(7, 'draft')];
  const rounds = ranOn(snap({ issues: before }), 60);
  const p = plan(snap({ issues, rounds }), cfg({ maxWorkers: 2, stockRoundEveryMinutes: 90, managerRoundEveryMinutes: 30 }));
  assert.deepEqual(kinds(p), []);
  const at = new Date(Date.parse(ago(60)) + 90 * 60_000).toISOString();
  assert.deepEqual([p.managerRound.waitsUntil, p.managerRound.waitsFor], [at, 'stock']);
  assert.match(p.notes.join(' '), /The stock is low: .* A manager round starts at .* \(stockRoundEveryMinutes is 90\)/);
  assert.match(roundLines(p.managerRound, NOW)[0], /^Manager round due: little is left that can start side by side; it starts at /);
  assert.equal(p.heartbeat, 'run');
  assert.ok(round(plan(snap({ issues, rounds }), cfg({ maxWorkers: 2, stockRoundEveryMinutes: 60 }))));
  // With a place empty, the round for idle workers keeps its own time, whatever this one's is.
  assert.ok(round(plan(snap({ issues, rounds }), cfg({ maxWorkers: 4, stockRoundEveryMinutes: 500, managerRoundEveryMinutes: 30 }))));
});

// ---- areas ----------------------------------------------------------------------------------------------------------

test('with maxTasksPerArea at 2 two tasks in one area both start and a third waits; an excepted area stays at one', () => {
  const issues = [task(1, 'ready', { area: ['api'] }), task(2, 'ready', { area: ['api'] }), task(3, 'ready', { area: ['api'] }), task(4, 'ready', { area: ['migrations'] }), task(5, 'ready', { area: ['migrations'] })];
  const settings = { maxWorkers: 9, minStock: 0, maxTasksPerArea: 2, singleTaskAreas: ['Migrations'] };
  const p = plan(snap({ issues }), cfg(settings));
  assert.deepEqual(kinds(p), ['start:1', 'start:2', 'start:4']);
  assert.match(p.notes.join(' '), /same area: #3, #5/);
  // Those under way count too, and one in both areas is held by the excepted one.
  const under = [task(1, 'in-progress', { area: ['api'] }), task(2, 'ready', { area: ['api'] }), task(4, 'in-progress', { area: ['migrations'] }), task(5, 'ready', { area: ['api', 'migrations'] })];
  assert.deepEqual(kinds(plan(snap({ issues: under }), cfg(settings))), ['start:2']);
  // Left out, an area holds one task, as before.
  assert.deepEqual(kinds(plan(snap({ issues }), cfg({ maxWorkers: 9, minStock: 0 }))), ['start:1', 'start:4']);
});

test('a group is one worker, so it takes one place in an area', () => {
  const issues = [task(1, 'ready', { area: ['api'], together: [2] }), task(2, 'ready', { area: ['api'] }), task(3, 'ready', { area: ['api'] }), task(4, 'ready', { area: ['api'] })];
  const p = plan(snap({ issues }), cfg({ maxWorkers: 9, minStock: 0, maxTasksPerArea: 2 }));
  assert.deepEqual(kinds(p), ['start:1', 'start:3']);
  assert.deepEqual(p.actions[0].also, [2]);
  // The same once its pull request is open.
  const open = issues.map((i) => (i.number <= 2 ? { ...i, state: 'in-review' } : i));
  assert.deepEqual(kinds(plan(snap({ issues: open, prs: [pr(10, 1, { issues: [1, 2] })] }), cfg({ maxWorkers: 9, minStock: 0, maxTasksPerArea: 2 }))), ['start:3']);
});

// ---- settings, and what people see ------------------------------------------------------------------------------------

test('crew doctor reports a setting that is not valid, and its default holds until it is fixed', () => {
  assert.deepEqual(configProblems(cfg()), []);
  assert.deepEqual(configProblems({ minStock: 0, stockRoundEveryMinutes: 0, maxTasksPerArea: 3, singleTaskAreas: ['migrations'], maxTasksPerWorker: 1 }), []);
  const bad = { minStock: -1, stockRoundEveryMinutes: 'often', maxTasksPerArea: 0, singleTaskAreas: 'migrations', maxTasksPerWorker: 0 };
  assert.equal(configProblems(bad).length, 5);
  for (const key of Object.keys(bad)) assert.match(configProblems(bad).join('\n'), new RegExp(`"${key}" in \\.crew/config\\.json is `));
  assert.equal(minStockOf(bad, 3), 6);
  assert.equal(areaLimits(bad)('api'), 1);
  // Twice the limit on workers in force on this machine, not the project's own.
  assert.equal(plan(snap({ machine: { limits: { workers: 1 } } }), cfg({ maxWorkers: 5 })).stock.min, 2);
});

test('crew board shows the stock in one line', () => {
  const show = (issues) => {
    const s = snap({ issues });
    const c = { ...cfg({ maxWorkers: 1 }), source: { from: 'branch', branch: 'main', sha: 'abc1234', at: NOW } };
    return boardView({ ctx: { slug: 'someone/app', public: false }, cfg: c, snap: s, p: plan(s, c), done: [], answered: [], flagged: [], engine: { thread: null }, isProtected: true });
  };
  const low = show(chain(1, 5));
  assert.match(low.text, /^Stock LOW: 1 task\(s\) could start side by side now, 1 once the work under way has merged \(wanted: at least 2\)$/m);
  assert.equal(low.board.stock.now, 1);
  assert.match(show([task(1, 'ready'), task(2, 'ready')]).text, /^Stock: 2 task\(s\) could start/m);
});

test("the round's brief says what the stock is and what holds it down, and does not ask to split when it is low", () => {
  const board = snap({ issues: [...chain(3, 15), task(20, 'ready', { area: ['api'] }), task(21, 'ready', { area: ['api'] })] });
  // Known to be public, as if GitHub had just said so: the brief does not ask GitHub.
  writeState('someone/app', { visibility: { value: 'PUBLIC', at: new Date().toISOString() } });
  const text = roundBrief({ slug: 'someone/app' }, board, plan(board, cfg()).stock);
  for (const needle of [
    /2 task\(s\) could start side by side now, 2 once the work under way has merged \(wanted: at least 6\)\. That is low/,
    /- #3: 12 ready task\(s\) wait behind it; the longest line is #3 → #4 → .*#12 → … \(13 in all\)/,
    /- api \(1 at a time\): #21/,
    /Check for each dependency whether it is real/,
    /Put linked tasks in one group.*`Together with: #13, #14`/,
    /Do not cut a task to raise the stock/,
    /files no new work that nobody asked for/,
  ]) assert.match(text, needle);
  assert.doesNotMatch(text, /Cut the work|split along|smaller tasks/);
  // Every time it speaks of splitting, it is about a task a worker found too big.
  for (const [sentence] of text.matchAll(/[^.\n]*\bsplit\b[^.\n]*/gi)) assert.match(sentence, /too big|Before you close one you split/);
  assert.deepEqual([...text.matchAll(/^(\d)\. /gm)].map((m) => Number(m[1])), range(1, 8));
});

test('crew board shows a group as one, and names a draft that does not say what it waits for', () => {
  const issues = [task(1, 'ready', { together: [2] }), task(2, 'ready', { deps: [1] }), task(3, 'ready', { together: [4] }), task(4, 'ready', { deps: [9] }), question(9), task(5, 'draft', { body: '## Goal\n\nx\n' }), task(6, 'draft', { body: '## Goal\n\nx\n\n## Before this is ready\n\nThe layout is still to be chosen.\n' })];
  const s = snap({ issues });
  const c = { ...cfg(), source: { from: 'branch', branch: 'main', sha: 'abc1234', at: NOW } };
  const { board, text } = boardView({ ctx: { slug: 'someone/app', public: false }, cfg: c, snap: s, p: plan(s, c), done: [], answered: [], flagged: [], engine: { thread: null }, isProtected: true });
  assert.deepEqual(board.ready.map((t) => [t.number, t.waitsFor, t.together]), [[1, [], [2]], [2, [], [1]], [3, [9], [4]], [4, [9], [3]]]);
  assert.match(text, /#2 task 2 · starts on the next tick · together with #1$/m);
  assert.match(text, /#3 task 3 · waits for #9 · together with #4$/m);
  assert.match(text, /#5 task 5 · does not say what it waits for$/m);
  assert.match(text, /#6 task 6$/m);
});

test('the README says what holds when the settings are left out', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /^\| `minStock` \| twice `maxWorkers` \|/m);
  assert.match(readme, /^\| `maxTasksPerArea` \| 1 \|/m);
  for (const key of ['minStock', 'stockRoundEveryMinutes', 'maxTasksPerArea', 'singleTaskAreas', 'maxTasksPerWorker']) assert.match(readme, new RegExp(`^\\| \`${key}\` \\|`, 'm'));
});
