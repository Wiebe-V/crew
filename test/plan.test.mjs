import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, attemptsOf, fixMainKey } from '../lib/model.mjs';
import { withKey } from '../lib/import.mjs';
import { ASK_RESERVATION_MINUTES, afterMergeHolder, choreDue, currentReviewRun, limitsInForce, mayGetReview, mayReserve, othersRunning, plan, questionHolder, reviewHolder, staleAfterMinutes, forProgram, hostsForProgram, LOOK_WITHIN_MINUTES, nextLookMinutes, SETTLE_AGAIN_MINUTES, threadsToSettle } from '../lib/plan.mjs';

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
// No manager round for a low stock (test/stock.test.mjs): these small boards would all plan one next to what is tested.
// Nor bundles, which have tests of their own at the end of this file.
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, maxTasksPerWorker: 1, ...over });

function task(number, state, over = {}) {
  return {
    number,
    title: `task ${number}`,
    kind: 'task',
    state,
    labels: ['task', ...(state === 'draft' ? [] : [state]), ...(over.priority ? ['priority'] : [])],
    deps: [],
    area: [],
    priority: false,
    updatedAt: ago(5),
    ...over,
  };
}

const question = (number, asked = false, deps = []) => ({ number, title: `question ${number}`, kind: 'question', state: null, labels: ['needs-owner', ...(asked ? ['asked'] : [])], deps, area: [] });

function pr(number, issue, over = {}) {
  return { number, issue, title: `pr ${number}`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over };
}

function snap({ issues = [], prs = [], runs = {}, releases = {}, requests = {}, asks = {}, closed = [], outside = {}, afterMerge = null, machine, stackPrs } = {}) {
  const deps = {};
  for (const i of issues) deps[i.number] = { state: 'OPEN' };
  for (const n of closed) deps[n] = { state: 'CLOSED' };
  // Issues of other repositories, as lib/snapshot.mjs looks them up: OPEN, CLOSED or MISSING (unreadable).
  for (const [ref, state] of Object.entries(outside)) deps[ref] = { state };
  return { now: NOW, issues, prs, deps, runs, releases, requests, asks, playbook: null, afterMerge, machine, stackPrs };
}

// The after-merge state of the default branch's head, as lib/snapshot.mjs reads it.
const HEAD = 'a'.repeat(40);
const am = (state, over = {}) => ({ sha: HEAD, state, at: ago(5), ref: null, earlier: null, ...over });

const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue ?? a.pr ?? ''}`);

test('starts ready tasks up to the worker limit, oldest first', () => {
  const p = plan(snap({ issues: [task(3, 'ready'), task(1, 'ready'), task(2, 'ready'), task(4, 'ready')] }), cfg({ maxWorkers: 3 }));
  assert.deepEqual(kinds(p), ['start:1', 'start:2', 'start:3']);
  assert.equal(p.queue.startable, 1);
  assert.equal(p.heartbeat, 'run');
});

test('counts workers already running against the limit', () => {
  const p = plan(snap({ issues: [task(1, 'in-progress'), task(2, 'in-progress'), task(3, 'ready'), task(4, 'ready')], runs: { 1: [{ role: 'worker', at: ago(5) }], 2: [{ role: 'worker', at: ago(5) }] } }), cfg({ maxWorkers: 3 }));
  assert.deepEqual(kinds(p), ['start:3']);
});

test('a priority task goes before older ones', () => {
  const p = plan(snap({ issues: [task(1, 'ready'), task(2, 'ready', { priority: true })] }), cfg({ maxWorkers: 1 }));
  assert.deepEqual(kinds(p), ['start:2']);
});

// ---- the board's order: the owner drags cards on the GitHub Project, and the last sync saved where they are ----------

const ordered = (order, over) => ({ ...snap(over), order });

test('ready tasks start in the board\'s order, not in number order', () => {
  const issues = [task(1, 'ready'), task(2, 'ready'), task(3, 'ready')];
  assert.deepEqual(kinds(plan(ordered([3, 1, 2], { issues }), cfg({ maxWorkers: 3 }))), ['start:3', 'start:1', 'start:2']);
  // With one worker free, the top card is the one that starts.
  assert.deepEqual(kinds(plan(ordered([2, 3, 1], { issues }), cfg({ maxWorkers: 1 }))), ['start:2']);
});

test('a priority task still goes first, wherever its card is', () => {
  const issues = [task(1, 'ready'), task(2, 'ready'), task(3, 'ready', { priority: true })];
  assert.deepEqual(kinds(plan(ordered([2, 1, 3], { issues }), cfg({ maxWorkers: 3 }))), ['start:3', 'start:2', 'start:1']);
  // Among priority tasks, the board's order holds too.
  const urgent = [task(1, 'ready', { priority: true }), task(2, 'ready', { priority: true })];
  assert.deepEqual(kinds(plan(ordered([2, 1], { issues: urgent }), cfg({ maxWorkers: 2 }))), ['start:2', 'start:1']);
});

test('a task the order does not know goes after those it knows, by number', () => {
  const issues = [task(1, 'ready'), task(2, 'ready'), task(3, 'ready'), task(4, 'ready'), task(5, 'ready')];
  assert.deepEqual(kinds(plan(ordered([5, 3], { issues }), cfg({ maxWorkers: 5 }))), ['start:5', 'start:3', 'start:1', 'start:2', 'start:4']);
  // Numbers of tasks that are not ready, or not open, change nothing.
  assert.deepEqual(kinds(plan(ordered([9, 4, 8], { issues }), cfg({ maxWorkers: 2 }))), ['start:4', 'start:1']);
});

test('without a saved order, or with an empty one, tasks start by number as before', () => {
  const issues = [task(3, 'ready'), task(1, 'ready'), task(2, 'ready')];
  for (const order of [undefined, null, []]) {
    assert.deepEqual(kinds(plan(ordered(order, { issues }), cfg({ maxWorkers: 3 }))), ['start:1', 'start:2', 'start:3']);
  }
});

test('dependencies and areas hold a task back, however high its card is', () => {
  const issues = [task(1, 'ready'), task(2, 'ready', { deps: [1] }), task(3, 'ready', { area: ['api'] }), task(4, 'in-progress', { area: ['api'] }), task(5, 'ready')];
  const runs = { 4: [{ role: 'worker', at: ago(5), ref: 'agent-4' }] };
  const p = plan(ordered([2, 3, 5, 1], { issues, runs }), cfg({ maxWorkers: 3 }));
  assert.deepEqual(kinds(p), ['start:5', 'start:1']);
  assert.equal(p.queue.waitingOnDependencies, 1);
  assert.match(p.notes.join(' '), /same area: #3/);
});

test('a task waits until everything it depends on is closed', () => {
  const issues = [task(1, 'ready'), task(2, 'ready', { deps: [1] }), task(3, 'ready', { deps: [9] })];
  const p = plan(snap({ issues, closed: [9] }), cfg());
  assert.deepEqual(kinds(p), ['start:1', 'start:3']);
  assert.equal(p.queue.waitingOnDependencies, 1);
});

test('a task that depends on an open question waits for the answer', () => {
  const p = plan(snap({ issues: [task(1, 'ready', { deps: [2] }), question(2, true)] }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.equal(p.queue.waitingOnOwner, 1);
});

test('a dependency that does not exist is reported, not silently treated as met', () => {
  const p = plan(snap({ issues: [task(1, 'ready', { deps: [77] })] }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.match(p.notes.join(' '), /#77, which does not exist/);
});

test('a dependency in another repository holds a task back while it is open, and lets it start once closed', () => {
  const issues = [task(1, 'ready', { deps: ['acme/tools#34'] }), task(2, 'ready', { deps: [9, 'acme/tools#35'] })];
  const open = plan(snap({ issues, closed: [9], outside: { 'acme/tools#34': 'OPEN', 'acme/tools#35': 'OPEN' } }), cfg());
  assert.deepEqual(kinds(open), []);
  assert.equal(open.queue.waitingOnDependencies, 2);
  const closed = plan(snap({ issues, closed: [9], outside: { 'acme/tools#34': 'CLOSED', 'acme/tools#35': 'CLOSED' } }), cfg());
  assert.deepEqual(kinds(closed), ['start:1', 'start:2']);
});

test('a dependency in another repository that cannot be read is not met, and the note names it', () => {
  const p = plan(snap({ issues: [task(1, 'ready', { deps: [2, 'acme/secret#3'] }), task(2, 'ready')], outside: { 'acme/secret#3': 'MISSING' } }), cfg());
  assert.deepEqual(kinds(p), ['start:2']);
  assert.match(p.notes.join(' '), /Task #1 depends on acme\/secret#3, which cannot be read from here/);
  // Not looked up at all counts the same.
  const none = plan(snap({ issues: [task(1, 'ready', { deps: ['acme/tools#4'] })] }), cfg());
  assert.deepEqual(kinds(none), []);
  assert.match(none.notes.join(' '), /acme\/tools#4, which cannot be read/);
});

test('drafts and blocked tasks are never started', () => {
  const p = plan(snap({ issues: [task(1, 'draft'), task(2, 'blocked')] }), cfg({ managerRounds: false }));
  assert.deepEqual(kinds(p), []);
  assert.equal(p.heartbeat, 'pause');
  // With manager rounds on, a round is planned for them; still neither starts.
  assert.deepEqual(kinds(plan(snap({ issues: [task(1, 'draft'), task(2, 'blocked')] }), cfg())), ['round:']);
});

test('two tasks in the same area do not run at once', () => {
  const issues = [task(1, 'in-review', { area: ['api'] }), task(2, 'ready', { area: ['api'] }), task(3, 'ready', { area: ['web'] }), task(4, 'ready', { area: ['web'] })];
  const p = plan(snap({ issues, prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(5) } })] }), cfg());
  assert.deepEqual(kinds(p), ['start:3']);
  assert.match(p.notes.join(' '), /same area: #2, #4/);
});

test('a pull request with no verdict on its head gets a reviewer', () => {
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1)] }), cfg());
  assert.deepEqual(p.actions, [{ do: 'review', pr: 10, issue: 1, title: 'task 1', sha: 'sha10', round: 1 }]);
});

test('a draft pull request is left with its worker', () => {
  const p = plan(snap({ issues: [task(1, 'in-progress')], prs: [pr(10, 1, { isDraft: true })], runs: { 1: [{ role: 'worker', at: ago(30) }, { role: 'worker', ref: 'W1', thread: 'T1', at: ago(29) }] } }), cfg());
  assert.deepEqual(kinds(p), []);
});

test('reviews wait for required CI checks, and a failed check goes back to the worker', () => {
  const required = cfg({ requiredChecks: ['ci-ok'] });
  const waiting = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { checks: [{ name: 'ci-ok', state: 'pending' }] })] }), required);
  assert.deepEqual(kinds(waiting), []);
  const absent = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1)] }), required);
  assert.deepEqual(kinds(absent), []);
  const failed = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { checks: [{ name: 'ci-ok', state: 'failed' }] })], runs: { 1: [{ role: 'worker', thread: 'T1', at: ago(30) }] } }), required);
  assert.equal(failed.actions[0].do, 'rework');
  assert.equal(failed.actions[0].reason, 'checks');
  assert.equal(failed.actions[0].thread, 'T1');
  const green = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { checks: [{ name: 'ci-ok', state: 'green' }] })] }), required);
  assert.deepEqual(kinds(green), ['review:1']);
});

test('only as many reviews start as there are free reviewers', () => {
  const issues = [task(1, 'in-review'), task(2, 'in-review'), task(3, 'in-review')];
  const prs = [pr(10, 1, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [{ role: 'reviewer', sha: 'sha10', at: ago(5) }] }), pr(11, 2), pr(12, 3)];
  const p = plan(snap({ issues, prs }), cfg({ maxReviewers: 2 }));
  assert.deepEqual(kinds(p), ['review:2']);
  assert.equal(p.running.reviewers, 1);
});

test('an approved, mergeable pull request is merged, before anything else', () => {
  const issues = [task(1, 'in-review'), task(2, 'ready')];
  const p = plan(snap({ issues, prs: [pr(10, 1, { review: { state: 'SUCCESS', at: ago(1) } })] }), cfg());
  assert.deepEqual(kinds(p), ['merge:1', 'start:2']);
});

test('an approved pull request that conflicts goes back to its worker', () => {
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'SUCCESS', at: ago(1) }, mergeable: 'CONFLICTING' })], runs: { 1: [{ role: 'worker', thread: 'T1', at: ago(60) }] } }), cfg());
  assert.equal(p.actions[0].do, 'rework');
  assert.equal(p.actions[0].reason, 'conflict');
});

// ---- out of date with the base branch: back to the worker before a review, not after one -----------------------------

const written = { 1: [{ role: 'worker', ref: 'a1', thread: 'T1', at: ago(60) }] };

test('a pull request that conflicts goes back to its worker before any review, whatever its checks say', () => {
  const issues = [task(1, 'in-review')];
  for (const over of [{}, { review: { state: 'ERROR', at: ago(1) } }, { checks: [{ name: 'ci', state: 'pending' }] }]) {
    const p = plan(snap({ issues, prs: [pr(10, 1, { mergeable: 'CONFLICTING', ...over })], runs: written }), cfg({ requiredChecks: over.checks ? ['ci'] : [] }));
    assert.deepEqual(p.actions, [{ do: 'rework', pr: 10, issue: 1, title: 'task 1', reason: 'conflict', thread: 'T1', sha: 'sha10' }]);
  }
});

const behind = { outdated: ['src/a.js', 'src/b.js'] };
const updated = { do: 'update-branch', pr: 10, issue: 1, title: 'task 1', sha: 'sha10', reason: 'outdated', detail: 'main has since changed files it changes too: src/a.js, src/b.js.' };
const about = (p) => p.actions.filter((a) => a.pr === 10).map((a) => a.reason ?? a.do);

test('a finished pull request behind on files it changes itself is updated by GitHub before any review, without a place', () => {
  const issues = [task(1, 'in-review'), task(2, 'in-progress')];
  const runs = { ...written, 2: [{ role: 'worker', ref: 'a2', thread: 'T2', at: ago(5) }] };
  const at = (over, more = {}) => plan(snap({ issues, prs: [pr(10, 1, { ...behind, ...over })], runs, ...more }), cfg({ maxWorkers: 1, maxAgents: 1, requiredChecks: ['ci'] }));
  // Every place is taken, and its checks have not run.
  assert.deepEqual(at({}).actions, [updated]);
  // It starts no agent, so a pause does not hold it either.
  assert.deepEqual(at({}, { machine: { paused: { at: ago(5) } } }).actions, [updated]);
  // GitHub has not said yet whether the two conflict: it is asked once for a commit, so not before that is known.
  const unknown = at({ mergeable: 'UNKNOWN' });
  assert.deepEqual(about(unknown), []);
  assert.match(unknown.notes.join('\n'), /#10 is finished, but main has since changed .*has not yet said whether the two conflict/);
  assert.equal(unknown.heartbeat, 'run');
});

test('an update is asked for once for a commit; one that GitHub refused gives the rework it always gave', () => {
  const at = (over) => plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { ...behind, ...over })], runs: written }), cfg());
  const asked = (minutes, sha = 'sha10') => ({ updates: [{ sha, for: 'review', at: ago(minutes) }] });
  const waits = at(asked(2));
  assert.deepEqual(waits.actions, []);
  assert.match(waits.notes.join('\n'), /GitHub was asked to merge main into it/);
  const [refused] = at(asked(DEFAULT_CONFIG.startTimeoutMinutes + 1)).actions;
  assert.deepEqual([refused.do, refused.reason, refused.thread], ['rework', 'outdated', 'T1']);
  assert.match(refused.detail, /src\/a\.js, src\/b\.js\. GitHub did not merge it in when asked\./);
  // A conflict goes to the worker at once, asked or not.
  for (const over of [{}, asked(2)]) assert.deepEqual(about(at({ ...over, mergeable: 'CONFLICTING' })), ['conflict']);
  // The base branch moved again after the update: another commit, so another update.
  assert.deepEqual(at(asked(60, 'older')).actions, [updated]);
});

test('the commit GitHub makes keeps the hand-in: it is reviewed once its checks are green, and counts as no attempt or round', () => {
  const verdicts = [{ result: 'reject', sha: 'first', at: ago(90) }];
  const at = (state) => plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { outdated: [], verdicts, handIns: [{ sha: 'older', at: ago(60) }], updates: [{ sha: 'older', for: 'review', at: ago(5) }], checks: [{ name: 'ci', state }] })], runs: written }), cfg({ requiredChecks: ['ci'], maxReviewRounds: 2 }));
  assert.deepEqual(at('pending').actions, []);
  assert.deepEqual(at('green').actions, [{ do: 'review', pr: 10, issue: 1, title: 'task 1', sha: 'sha10', round: 2 }]);
});

test('GitHub never updates a pull request that was sent back and not handed in again', () => {
  const reject = (sha) => ({ verdicts: [{ result: 'reject', sha, at: ago(20) }] });
  const at = (over) => about(plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { ...behind, ...over })], runs: written }), cfg()));
  assert.deepEqual(at({ ...reject('sha10'), review: { state: 'FAILURE', at: ago(20) } }), ['review']);
  // Something was pushed since, but it was not handed in.
  assert.deepEqual(plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { ...behind, ...reject('older'), handIns: [{ sha: 'older', at: ago(40) }] })], runs: written }), cfg()).actions.map((a) => a.do), ['rework']);
  assert.deepEqual(plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { ...behind, ...reject('older'), handIns: [{ sha: 'sha10', at: ago(5) }] })], runs: written }), cfg()).actions, [updated]);
});

test('GitHub never updates a draft, or a pull request from a fork', () => {
  for (const over of [{ isDraft: true }, { fork: true }]) {
    assert.deepEqual(about(plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { ...behind, ...over })], runs: written }), cfg())), [], JSON.stringify(over));
  }
});

test('GitHub never updates a pull request whose worker is still at work', () => {
  // On its first round, or pushing during a rework that was asked for on an earlier commit.
  for (const run of [{ role: 'worker' }, { role: 'rework', reason: 'review', sha: 'older' }, { role: 'rework', reason: 'review', sha: 'sha10' }]) {
    const p = plan(snap({ issues: [task(1, 'in-progress')], prs: [pr(10, 1, behind)], runs: { 1: [{ ref: 'a1', thread: 'T1', at: ago(10), ...run }] } }), cfg());
    assert.deepEqual(about(p), [], JSON.stringify(run));
  }
});

test('GitHub never updates a pull request stacked on one that is being reworked', () => {
  const runs = { ...written, 2: [{ role: 'worker', at: ago(50), stackOn: { issue: 1, pr: 10, branch: 't/1-x', sha: 'sha10' } }, { role: 'worker', ref: 'a2', thread: 'T2', at: ago(49) }] };
  const at = (state, below = {}) => plan(snap({ issues: [task(1, state), task(2, 'in-review', { deps: [1] })], prs: [pr(10, 1, below), pr(11, 2, { outdated: ['b.js'] })], runs }), cfg({ stackOnReview: true }));
  const above = (p) => p.actions.filter((a) => a.pr === 11).map((a) => a.do);
  assert.deepEqual(above(at('in-progress')), []);
  assert.deepEqual(above(at('in-review')), ['update-branch']);
  // The one below is updated itself: this one takes its new commit in after that, and the board says so.
  const both = at('in-review', { outdated: ['a.js'] });
  assert.deepEqual(both.actions.map((a) => [a.do, a.pr]), [['update-branch', 10]]);
  assert.match(both.notes.join('\n'), /Task #2 was started on .*, which is brought up to date with main first\. After that, #2's worker merges its branch again/);
});

test('between a waiting review and a new task, the review gets the free place, here and on another machine', () => {
  const host = { name: 'box', tag: 'h1', environmentId: 'env-box', maxAgents: 1, projects: { 'o/r': { projectId: 'p-box', roles: ['worker', 'reviewer'] } } };
  const at = (machine, over) => plan({ ...snap({ issues: [task(1, 'in-review'), task(2, 'ready'), task(3, 'ready')], prs: [pr(10, 1)], runs: written, machine }), repo: 'o/r' }, cfg(over)).actions.map((a) => [a.do, a.issue, a.host ?? 'here']);
  // One place, here only.
  assert.deepEqual(at({}, { maxAgents: 1 }), [['review', 1, 'here']]);
  // One place, on the other machine only.
  assert.deepEqual(at({ hosts: [host] }, { maxAgents: 0 }), [['review', 1, 'box']]);
  // One on each: the review goes first, and the new task gets what is left.
  assert.deepEqual(at({ hosts: [host] }, { maxAgents: 1 }), [['review', 1, 'box'], ['start', 2, 'here']]);
});

test('a pull request behind on other files only is reviewed', () => {
  // lib/outdated.mjs found no file changed on both sides.
  for (const mergeable of ['MERGEABLE', 'UNKNOWN']) {
    const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { mergeable, outdated: [] })], runs: written }), cfg());
    assert.deepEqual(kinds(p), ['review:1']);
  }
});

test('a rejected commit handed in again, and a review whose reservation lapsed, are not reviewed while out of date', () => {
  const again = { review: { state: 'FAILURE', at: ago(20) }, verdicts: [{ result: 'reject', sha: 'sha10', at: ago(20) }], handIns: [{ sha: 'sha10', at: ago(5) }] };
  const lapsed = { review: { state: 'PENDING', at: ago(30) }, reviewRuns: [{ role: 'reviewer', sha: 'sha10', at: ago(30) }] };
  for (const over of [again, lapsed]) {
    const at = (outdated) => plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { ...over, outdated })], runs: written }), cfg()).actions;
    assert.deepEqual(at(['a.js']).map((a) => [a.do, a.reason]), [['update-branch', 'outdated']]);
    assert.deepEqual(at([]).map((a) => a.do), ['review']);
    assert.equal(mayGetReview(pr(10, 1, over)), true);
  }
});

test('an outdated pull request whose worker has not handed in yet is left to it, until that worker is silent too long', () => {
  // The rework was asked for on an earlier commit: the worker has pushed since and is still at it.
  const at = (minutes) => plan(snap({ issues: [task(1, 'in-progress')], prs: [pr(10, 1, { outdated: ['a.js'] })], runs: { 1: [{ role: 'rework', reason: 'review', ref: 'a1', thread: 'T1', sha: 'older', at: ago(minutes) }] } }), cfg());
  assert.deepEqual(kinds(at(10)), []);
  assert.deepEqual(at(500).actions.map((a) => [a.do, a.reason]), [['rework', 'outdated']]);
});

test('two attempts to bring a pull request up to date that pushed nothing go to the owner', () => {
  const tried = (sha) => ({ role: 'rework', reason: 'outdated', ref: 'a1', thread: 'T1', sha, at: ago(20) });
  // GitHub was asked first, and did not do it.
  const updates = [{ sha: 'sha10', for: 'review', at: ago(60) }];
  const at = (runs) => plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { outdated: ['a.js'], updates })], runs: { 1: runs } }), cfg()).actions.map((a) => a.do);
  assert.deepEqual(at([tried('older'), tried('older'), tried('sha10')]), ['rework']);
  assert.deepEqual(at([tried('sha10'), tried('sha10')]), ['escalate']);
});

test('a stacked pull request waits while the one it stands on is out of date, and goes back for its own files after that', () => {
  const issues = [task(1, 'in-review'), task(2, 'in-review', { deps: [1] })];
  const runs = { ...written, 2: [{ role: 'worker', at: ago(50), stackOn: { issue: 1, pr: 10, branch: 't/1-x', sha: 'sha10' } }, { role: 'worker', ref: 'a2', thread: 'T2', at: ago(49) }] };
  const at = (below, above) => plan(snap({ issues, prs: [pr(10, 1, below), pr(11, 2, above)], runs }), cfg({ stackOnReview: true })).actions.map((a) => `${a.do}:${a.issue}:${a.reason ?? ''}`);
  assert.deepEqual(at({ mergeable: 'CONFLICTING' }, { mergeable: 'CONFLICTING' }), ['rework:1:conflict']);
  assert.deepEqual(at({ outdated: [] }, { outdated: ['b.js'] }), ['update-branch:2:outdated', 'review:1:']);
});

test('no task starts on the branch of a pull request that is out of date', () => {
  const issues = [task(1, 'in-review'), task(2, 'ready', { deps: [1] })];
  const starts = (over) => plan(snap({ issues, prs: [pr(10, 1, over)], runs: written }), cfg({ stackOnReview: true })).actions.filter((a) => a.do === 'start').length;
  assert.equal(starts({ outdated: [] }), 1);
  assert.equal(starts({ outdated: ['a.js'] }), 0);
});

test('only a pull request that may get a review is looked up', () => {
  assert.equal(mayGetReview(pr(10, 1)), true);
  const run = { role: 'reviewer', sha: 'sha10', at: ago(5), ref: 'r1' };
  for (const over of [{ isDraft: true }, { fork: true }, { issue: null }, { review: { state: 'SUCCESS' } }, { review: { state: 'FAILURE' }, verdicts: [{ result: 'reject', sha: 'sha10', at: ago(1) }] }, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [run] }]) assert.equal(mayGetReview(pr(10, 1, over)), false, JSON.stringify(over));
});

test('approved but GitHub has not computed mergeability: wait', () => {
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'SUCCESS', at: ago(1) }, mergeable: 'UNKNOWN' })] }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.equal(p.heartbeat, 'run');
});

test('a rejected pull request goes back to the worker that wrote it', () => {
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'FAILURE', at: ago(1) }, verdicts: [{ result: 'reject' }] })], runs: { 1: [{ role: 'worker', thread: 'T1', at: ago(60) }] } }), cfg());
  assert.deepEqual(p.actions, [{ do: 'rework', pr: 10, issue: 1, title: 'task 1', reason: 'review', round: 1, thread: 'T1', sha: 'sha10' }]);
});

test('while a rework is under way on the rejected commit, nothing is sent again', () => {
  const runs = { 1: [{ role: 'worker', thread: 'T1', at: ago(60) }, { role: 'rework', thread: 'T1', sha: 'sha10', reason: 'review', at: ago(10) }] };
  const p = plan(snap({ issues: [task(1, 'in-progress')], prs: [pr(10, 1, { review: { state: 'FAILURE', at: ago(11) }, verdicts: [{ result: 'reject' }] })], runs }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.equal(p.running.workers, 1);
});

test('after the rework is pushed, the new commit gets a new review', () => {
  const runs = { 1: [{ role: 'rework', thread: 'T1', sha: 'old', reason: 'review', at: ago(10) }] };
  const p = plan(snap({ issues: [task(1, 'in-progress')], prs: [pr(10, 1, { verdicts: [{ result: 'reject' }] })], runs }), cfg());
  assert.deepEqual(kinds(p), ['review:1']);
  assert.equal(p.actions[0].round, 2);
});

test('a rework that never pushes is retried once with a new worker, then escalated', () => {
  const stale = { role: 'rework', thread: 'T1', sha: 'sha10', reason: 'review', at: ago(500) };
  const base = { issues: [task(1, 'in-progress')], prs: [pr(10, 1, { review: { state: 'FAILURE', at: ago(501) }, verdicts: [{ result: 'reject' }] })] };
  const first = plan(snap({ ...base, runs: { 1: [stale] } }), cfg());
  assert.equal(first.actions[0].do, 'rework');
  assert.equal(first.actions[0].fresh, true);
  const second = plan(snap({ ...base, runs: { 1: [stale, { ...stale, at: ago(400) }] } }), cfg());
  assert.equal(second.actions[0].do, 'escalate');
});

test('too many review rounds are escalated to the owner', () => {
  const verdicts = [{ result: 'reject' }, { result: 'reject' }, { result: 'reject' }];
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'FAILURE', at: ago(1) }, verdicts })] }), cfg({ maxReviewRounds: 3 }));
  assert.equal(p.actions[0].do, 'escalate');
});

// A reject that asked only for a new description: the worker fixes it and hands in on the same commit.
const rejected = (over = {}) => pr(10, 1, { review: { state: 'FAILURE', at: ago(30) }, verdicts: [{ result: 'reject', sha: 'sha10', at: ago(30) }], ...over });

test('a pull request handed in again on the rejected commit gets a new review of that commit', () => {
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [rejected({ handIns: [{ sha: 'sha10', at: ago(5) }] })] }), cfg());
  assert.deepEqual(p.actions, [{ do: 'review', pr: 10, issue: 1, title: 'task 1', sha: 'sha10', round: 2 }]);
});

test('a reject on the head commit with no newer hand-in still plans a rework', () => {
  const rework = { do: 'rework', pr: 10, issue: 1, title: 'task 1', reason: 'review', round: 1, thread: null, sha: 'sha10' };
  for (const handIns of [[], [{ sha: 'sha10', at: ago(40) }], [{ sha: 'older', at: ago(5) }]]) {
    const p = plan(snap({ issues: [task(1, 'in-review')], prs: [rejected({ handIns })] }), cfg());
    assert.deepEqual(p.actions, [rework], JSON.stringify(handIns));
  }
});

test('a hand-in on the rejected commit waits for green checks before its review, like any review', () => {
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [rejected({ handIns: [{ sha: 'sha10', at: ago(5) }], checks: [{ name: 'test', state: 'pending' }] })] }), cfg({ requiredChecks: ['test'] }));
  assert.deepEqual(p.actions, []);
});

test('rejects of reviews on the same commit keep counting towards maxReviewRounds', () => {
  const reject = (at) => ({ result: 'reject', sha: 'sha10', at: ago(at) });
  const on = (verdicts, handIns) => plan(snap({ issues: [task(1, 'in-review')], prs: [rejected({ verdicts, handIns })] }), cfg({ maxReviewRounds: 3 }));
  // Rejected twice on the commit, handed in again after each: reviewed a third time.
  assert.equal(on([reject(50), reject(30)], [{ sha: 'sha10', at: ago(40) }, { sha: 'sha10', at: ago(20) }]).actions[0].do, 'review');
  // Rejected again after the second hand-in: sent back with round 2.
  assert.deepEqual(on([reject(50), reject(30)], [{ sha: 'sha10', at: ago(40) }]).actions[0], { do: 'rework', pr: 10, issue: 1, title: 'task 1', reason: 'review', round: 2, thread: null, sha: 'sha10' });
  // The third reject escalates, even with a hand-in after it.
  const third = on([reject(50), reject(30), reject(10)], [{ sha: 'sha10', at: ago(40) }, { sha: 'sha10', at: ago(20) }, { sha: 'sha10', at: ago(5) }]);
  assert.equal(third.actions[0].do, 'escalate');
});

test('a reject whose status call failed counts for a hand-in as any reject does', () => {
  const lost = rejected({ review: { state: 'PENDING', at: ago(40) }, reviewRuns: [{ role: 'reviewer', ref: 'R1', sha: 'sha10', at: ago(40) }] });
  assert.equal(plan(snap({ issues: [task(1, 'in-review')], prs: [lost] }), cfg()).actions[0].do, 'rework');
  assert.equal(plan(snap({ issues: [task(1, 'in-review')], prs: [{ ...lost, handIns: [{ sha: 'sha10', at: ago(5) }] }] }), cfg()).actions[0].do, 'review');
});

test('a silent worker is checked, a silent reviewer too', () => {
  const issues = [task(1, 'in-progress'), task(2, 'in-review')];
  const prs = [pr(11, 2, { review: { state: 'PENDING', at: ago(200) }, reviewRuns: [{ role: 'reviewer', ref: 'R9', sha: 'sha11', at: ago(200) }] })];
  const p = plan(snap({ issues, prs, runs: { 1: [{ role: 'worker', ref: 'W7', at: ago(300) }] } }), cfg());
  assert.deepEqual(p.actions, [
    { do: 'check', role: 'reviewer', pr: 11, issue: 2, title: 'task 2', ref: 'R9', ageMinutes: 200 },
    { do: 'check', role: 'worker', issue: 1, title: 'task 1', ref: 'W7', ageMinutes: 300 },
  ]);
});

test('a check and a stop name the thread of the agent, where it is recorded: a program finds the agent by it', () => {
  const issues = [task(1, 'in-progress'), task(2, 'in-review')];
  const prs = [pr(11, 2, { review: { state: 'PENDING', at: ago(200) }, reviewRuns: [{ role: 'reviewer', ref: 'R9', thread: 'T9', sha: 'sha11', at: ago(200) }] })];
  const runs = { 1: [{ role: 'worker', ref: 'W7', thread: 'T7', at: ago(300) }], 2: [{ role: 'rework', ref: 'W8', at: ago(400) }] };
  assert.deepEqual(plan(snap({ issues, prs, runs }), cfg()).actions.map((a) => [a.do, a.ref, a.thread]), [['check', 'R9', 'T9'], ['check', 'W7', 'T7']]);
  const steps = plan(snap({ afterMerge: am('running', { at: ago(120), ref: 'A1', thread: 'T1' }) }), cfg({ afterMergeTimeoutMinutes: 90 }));
  assert.equal(steps.actions[0].thread, 'T1');
  const cancel = { cancel: [{ at: ago(2) }], stopped: [], steer: [], steered: [] };
  const both = plan(snap({ issues: [task(1, 'in-progress'), task(2, 'in-progress')], prs, runs, requests: { 2: cancel } }), cfg());
  const stop = both.actions.find((a) => a.do === 'stop');
  assert.deepEqual([stop.refs, stop.threads], [['W8', 'R9'], [null, 'T9']]);
});

// ---- what a tick of the program that was cut off left behind (`forProgram`) -----------------------------------------------

test('a rework has the same attempt while no newer agent is on the task, and another once one is', () => {
  const rework = { do: 'rework', issue: 1, pr: 10 };
  const at = (runs) => forProgram([rework], snap({ issues: [task(1, 'in-review')], runs }))[0].attempt;
  const runs = [{ role: 'worker', ref: 'W', at: ago(50) }];
  assert.deepEqual([at({}), at({ 1: runs }), at({ 1: [...runs, { role: 'rework', ref: 'W2', at: ago(5) }] })], ['first', ago(50), ago(5)]);
  assert.deepEqual(forProgram([{ do: 'merge', pr: 10 }], snap({})), [{ do: 'merge', pr: 10 }]);
});

test('for the program a lapsed reservation of a task is gone on with, not released; while paused it is left', () => {
  const planned = (run, machine) => {
    const s = snap({ issues: [task(1, 'in-progress')], runs: { 1: [startedAt(300), run].filter(Boolean) }, machine });
    return forProgram(plan(s, cfg()).actions, s);
  };
  assert.deepEqual(planned(reservedAt(9)), []);
  assert.deepEqual(planned(reservedAt(11)), [{ do: 'start', issue: 1, title: 'task 1', reserved: ago(11) }]);
  assert.deepEqual(planned(reservedAt(11), { paused: { at: ago(1), reason: null } }), []);
  // On a machine the settings do not name, or labelled without any reservation: no agent of this program's.
  assert.deepEqual(forProgram([releaseOf(11)], snap({ runs: { 1: [{ ...reservedAt(11), host: 'h' }] } })), [releaseOf(11)]);
  assert.deepEqual(forProgram([releaseOf(11)], snap({})), [releaseOf(11)]);
  // Any other release stays one.
  const other = { do: 'release', issue: 1, title: 'task 1', reason: 'Its pull request was closed without merging.' };
  assert.deepEqual(forProgram([other], snap({ runs: { 1: [reservedAt(11)] } })), [other]);
});

test('for the program a review goes on with a reservation nobody completed or gave up, and is a new one otherwise', () => {
  const action = { do: 'review', issue: 1, pr: 10, sha: 'sha10' };
  const reserved = (reviewRuns, over = {}) => forProgram([action], snap({ prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(11) }, reviewRuns, ...over })] }))[0].reserved;
  const run = { role: 'reviewer', ref: null, sha: 'sha10', at: ago(11) };
  assert.equal(reserved([run]), ago(11));
  assert.equal(reserved([]), undefined);
  assert.equal(reserved([{ ...run, sha: 'older' }]), undefined);
  assert.equal(reserved([{ ...run, host: 'h' }]), undefined);
  assert.equal(reserved([run, { ...run, ref: 'R', at: ago(10) }]), undefined);
  assert.equal(reserved([run], { review: { state: 'ERROR', at: ago(10) } }), undefined, 'crew review-clear');
  assert.equal(reserved([run], { verdicts: [{ sha: 'sha10', result: 'reject', at: ago(5) }] }), undefined);
  const job = (more) => forProgram([{ do: 'review', issue: 1, job: true, report: ago(20) }], { ...snap({}), jobs: { 1: { reviewRuns: [{ role: 'reviewer', ref: null, report: ago(20), at: ago(11) }], ...more } } })[0].reserved;
  assert.deepEqual([job({}), job({ reviewCleared: [{ at: ago(5) }] })], [ago(11), undefined]);
});

test('for the program work goes on where it was reserved, whatever machine the plan has for it now', () => {
  const box = { name: 'box', environmentId: 'env-box', tag: 'aaaa', models: { worker: { provider: 'q', model: 'big' } }, projects: { 'Acme/Tools': { projectId: 'proj-9', roles: ['worker'] } } };
  const of = (action, over, machine = { hosts: [box] }) => forProgram([action], { ...snap({ ...over, machine }), repo: 'acme/tools' }, { reviewer: { provider: 'p', model: 'r', effort: 'low' } })[0];
  const at = { environmentId: 'env-box', projectId: 'proj-9' };
  const there = { ...reservedAt(11), host: 'aaaa' };
  assert.deepEqual(of(releaseOf(11), { runs: { 1: [there] } }), { do: 'start', issue: 1, title: 'task 1', host: 'box', target: { ...at, providerInstanceId: 'q', model: 'big' }, reserved: ago(11) });
  assert.equal(forProgram([releaseOf(11)], { ...snap({ runs: { 1: [there] }, machine: { hosts: [box], paused: { at: ago(1) } } }), repo: 'acme/tools' }).length, 0);
  // The settings name that machine for other projects only: nothing can be started there.
  assert.deepEqual(of(releaseOf(11), { runs: { 1: [there] } }, { hosts: [{ ...box, projects: {} }] }), releaseOf(11));
  // It was told to leave: a worker that did start there is given up with it.
  assert.deepEqual(of(releaseOf(11), { runs: { 1: [there] } }, { hosts: [{ ...box, left: ago(5) }] }), { ...releaseOf(11), lost: true });

  const review = { do: 'review', issue: 1, pr: 10, sha: 'sha10' };
  const placed = { ...review, host: 'other', target: { environmentId: 'env-other', projectId: 'x' } };
  const reserved = (host) => ({ prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(11) }, reviewRuns: [{ role: 'reviewer', ref: null, sha: 'sha10', at: ago(11), ...(host ? { host } : {}) }] })] });
  const its = { ...review, host: 'box', target: { ...at, providerInstanceId: 'p', model: 'r', options: { effort: 'low' } }, reserved: ago(11) };
  assert.deepEqual([of(review, reserved('aaaa')), of(placed, reserved('aaaa'))], [its, its]);
  assert.deepEqual(of(placed, reserved(null)), { ...review, reserved: ago(11) });
  // Reserved on a machine nobody knows here: it is reserved anew, where the plan has it.
  assert.deepEqual(of(placed, reserved('bbbb')), placed);
});

test('the program is offered every machine for all it serves but manager rounds', () => {
  const box = { name: 'box', projects: { 'a/b': { projectId: 'p', roles: ['worker', 'round', 'reviewer'], maxWorkers: 2 }, 'a/c': { projectId: 'q', roles: ['round'] } } };
  assert.deepEqual(hostsForProgram([box])[0].projects, { 'a/b': { projectId: 'p', roles: ['worker', 'reviewer'], maxWorkers: 2 }, 'a/c': { projectId: 'q', roles: [] } });
  assert.deepEqual(hostsForProgram(), []);
});

test('for the program after-merge steps go on with their reservation, those of an earlier commit first', () => {
  const action = { do: 'after-merge', sha: HEAD };
  const of = (afterMerge) => forProgram([action], snap({ afterMerge }))[0];
  const left = { reserved: true, reservedAt: ago(12) };
  assert.deepEqual(of(am('running', left)), { ...action, reserved: ago(12) });
  assert.deepEqual(of(am('queued', { earlier: { sha: 'e', ...left } })), { do: 'after-merge', sha: 'e', reserved: ago(12) });
  assert.deepEqual(of(am('queued')), action);
  // They failed to start and were recorded as blocked: that reservation is over.
  assert.deepEqual(of(am('blocked', left)), action);
});

test('for the program a round and a decision say after which reservations their thread may be open, apart from new ones', () => {
  const round = (rounds) => forProgram([{ do: 'round' }], { ...snap({}), rounds })[0].lapsed;
  const begun = (minutes) => ({ reserved: true, at: ago(minutes) });
  assert.equal(round({ runs: [], done: [] }), undefined);
  assert.deepEqual(round({ runs: [begun(80), begun(40)], done: [] }), [ago(80), ago(40)]);
  assert.equal(round({ runs: [begun(40), { begun: ago(40), thread: 't', at: ago(39) }], done: [] }), undefined);
  assert.deepEqual(round({ runs: [begun(80), begun(40)], done: [{ at: ago(60) }] }), [ago(40)]);
  const several = { do: 'decide', questions: [{ issue: 5 }, { issue: 6 }, { issue: 7 }] };
  const decides = { 5: { starts: [begun(90), { thread: 'T5', at: ago(89) }, begun(41)] }, 6: { starts: [begun(40)] } };
  assert.deepEqual(forProgram([several], { ...snap({}), decides }), [
    { do: 'decide', questions: [{ issue: 5 }, { issue: 6 }], lapsed: [ago(41), ago(40)], known: ['T5'] },
    { do: 'decide', questions: [{ issue: 7 }] },
  ]);
  // There is one chat for questions, which is looked for each time: they are never taken apart.
  const ask = { do: 'ask-owner', questions: [{ issue: 5 }, { issue: 6 }] };
  assert.deepEqual(forProgram([ask], snap({ asks: { 5: [begun(41)] } })), [ask]);
  const decide = { do: 'decide', questions: [{ issue: 5 }] };
  const decided = (...starts) => forProgram([decide], { ...snap({}), decides: { 5: { starts } } });
  assert.deepEqual(decided(begun(30)), [{ ...decide, lapsed: [ago(30)], known: [] }]);
  assert.deepEqual(decided(begun(30), { thread: 'T', at: ago(29) }), [decide]);
});

// `crew claim` reserves a task (a run marker without a worker's id), then records the worker it started (--ref, --thread).
const reservedAt = (minutes) => ({ role: 'worker', at: ago(minutes) });
const startedAt = (minutes) => ({ role: 'worker', ref: 'W1', thread: 'T1', at: ago(minutes) });
const releaseOf = (minutes) => ({ do: 'release', issue: 1, title: 'task 1', reason: `It was reserved ${minutes} minutes ago, but no worker was started.`, noWorker: true });

test('a task reserved but never given a worker is released after the start time limit, and not before', () => {
  const before = plan(snap({ issues: [task(1, 'in-progress')], runs: { 1: [reservedAt(9)] } }), cfg());
  assert.deepEqual(before.actions, []);
  assert.deepEqual(before.reserved, [1]);
  const after = plan(snap({ issues: [task(1, 'in-progress')], runs: { 1: [reservedAt(10)] } }), cfg());
  assert.deepEqual(after.actions, [releaseOf(10)]);
  // The limit is the project's to set; at 0 a reservation is released on the next tick.
  assert.deepEqual(plan(snap({ issues: [task(1, 'in-progress')], runs: { 1: [reservedAt(0)] } }), cfg({ startTimeoutMinutes: 0 })).actions, [releaseOf(0)]);
  assert.deepEqual(plan(snap({ issues: [task(1, 'in-progress')], runs: { 1: [reservedAt(25)] } }), cfg({ startTimeoutMinutes: 30 })).actions, []);
});

test('a task labelled in progress without any run marker counts as reserved from its last update', () => {
  assert.deepEqual(plan(snap({ issues: [task(1, 'in-progress', { updatedAt: ago(5) })] }), cfg()).actions, []);
  assert.deepEqual(plan(snap({ issues: [task(1, 'in-progress', { updatedAt: ago(300) })] }), cfg()).actions, [releaseOf(300)]);
});

test('a task whose run marker names its worker is left to the worker time limit', () => {
  const runs = (minutes) => ({ 1: [reservedAt(minutes + 1), startedAt(minutes)] });
  const quiet = plan(snap({ issues: [task(1, 'in-progress')], runs: runs(60) }), cfg());
  assert.deepEqual(quiet.actions, []);
  assert.deepEqual(quiet.reserved, []);
  const silent = plan(snap({ issues: [task(1, 'in-progress')], runs: runs(121) }), cfg());
  assert.deepEqual(silent.actions, [{ do: 'check', role: 'worker', issue: 1, title: 'task 1', ref: 'W1', thread: 'T1', ageMinutes: 121 }]);
  // A task reserved again after an earlier worker is a reservation again: the newest marker counts.
  const again = plan(snap({ issues: [task(1, 'in-progress')], runs: { 1: [startedAt(300), reservedAt(11)] } }), cfg());
  assert.deepEqual(again.actions, [releaseOf(11)]);
});

test('a reservation that was released is no attempt: it does not lead to an escalation', () => {
  // As lib/snapshot.mjs counts them, from the release markers on the task.
  const marker = (data) => ({ authorAssociation: 'OWNER', createdAt: ago(1), body: `Released: x <!-- crew:release ${JSON.stringify(data)} -->` });
  const noWorker = Array.from({ length: 5 }, () => marker({ at: ago(1), blocked: false, noWorker: true }));
  assert.equal(attemptsOf(noWorker), 0);
  const p = plan(snap({ issues: [task(1, 'ready')], releases: { 1: attemptsOf(noWorker) } }), cfg({ maxAttempts: 3 }));
  assert.deepEqual(kinds(p), ['start:1']);
  // Workers that were started and gave up still count, as before.
  const tried = [...noWorker, ...Array.from({ length: 3 }, () => marker({ at: ago(1), blocked: false }))];
  assert.equal(attemptsOf(tried), 3);
  assert.deepEqual(kinds(plan(snap({ issues: [task(1, 'ready')], releases: { 1: attemptsOf(tried) } }), cfg({ maxAttempts: 3 }))), ['escalate:1']);
});

test('a reserved group is released together, and its followers are listed as reserved', () => {
  const issues = [task(12, 'in-progress'), task(13, 'in-progress')];
  const p = plan(snap({ issues, runs: { 12: [{ ...reservedAt(15), also: [13] }] } }), cfg());
  assert.deepEqual(p.actions, [{ do: 'release', issue: 12, title: 'task 12', also: [13], reason: 'It was reserved 15 minutes ago, but no worker was started.', noWorker: true }]);
  assert.deepEqual(p.reserved, [12, 13]);
});

test('a task in review whose pull request is gone is released', () => {
  const p = plan(snap({ issues: [task(1, 'in-review')] }), cfg());
  assert.equal(p.actions[0].do, 'release');
});

test('a task that workers keep abandoning is escalated instead of restarted', () => {
  const p = plan(snap({ issues: [task(1, 'ready')], releases: { 1: 3 } }), cfg({ maxAttempts: 3 }));
  assert.deepEqual(kinds(p), ['escalate:1']);
});

test('a blocked task with an open pull request is left alone', () => {
  const p = plan(snap({ issues: [task(1, 'blocked')], prs: [pr(10, 1, { review: { state: 'SUCCESS', at: ago(1) } })] }), cfg());
  assert.deepEqual(kinds(p), []);
});

test('new questions are put to the owner once', () => {
  const p = plan(snap({ issues: [question(5), question(6, true), question(7)] }), cfg());
  assert.deepEqual(p.actions, [{ do: 'ask-owner', also: [6], questions: [{ issue: 5, title: 'question 5' }, { issue: 7, title: 'question 7' }] }]);
  assert.equal(p.queue.waitingOnOwner, 3);
});

test('a question filed as already shown (`crew ask --here`) is never put to the owner again, until the mark is cleared', () => {
  const p = plan(snap({ issues: [question(5, true)] }), cfg());
  assert.deepEqual(p.actions, []);
  assert.equal(p.queue.waitingOnOwner, 1);
  // `crew asked --clear 5`: the chat it was asked in has ended, and the engine asks it in a thread of its own.
  const cleared = plan(snap({ issues: [question(5)] }), cfg());
  assert.deepEqual(cleared.actions, [{ do: 'ask-owner', questions: [{ issue: 5, title: 'question 5' }] }]);
});

test('a question that waits for work (`crew ask --after`) is not put to the owner while that work is open', () => {
  const p = plan(snap({ issues: [task(1, 'in-progress'), question(5, false, [1])], runs: { 1: [{ role: 'worker', at: ago(5) }] } }), cfg());
  assert.deepEqual(p.actions.filter((a) => a.do === 'ask-owner'), []);
  assert.equal(p.queue.waitingOnOwner, 0);
  assert.equal(p.queue.questionsWaitingForWork, 1);
});

test('a question that waited for work is put to the owner once that work is closed', () => {
  const p = plan(snap({ issues: [question(5, false, [1])], closed: [1] }), cfg());
  assert.deepEqual(p.actions, [{ do: 'ask-owner', questions: [{ issue: 5, title: 'question 5' }] }]);
  assert.equal(p.queue.waitingOnOwner, 1);
  assert.equal(p.queue.questionsWaitingForWork, 0);
});

test('a question waits until everything it names is closed, not just some of it', () => {
  const p = plan(snap({ issues: [task(2, 'ready'), question(5, false, [1, 2])], closed: [1] }), cfg());
  assert.deepEqual(p.actions.filter((a) => a.do === 'ask-owner'), []);
  assert.equal(p.queue.questionsWaitingForWork, 1);
});

test('a question without dependencies is asked straight away, beside one that waits', () => {
  const p = plan(snap({ issues: [task(1, 'blocked'), question(5), question(6, false, [1])] }), cfg({ managerRounds: false }));
  assert.deepEqual(p.actions, [{ do: 'ask-owner', questions: [{ issue: 5, title: 'question 5' }] }]);
  assert.equal(p.queue.waitingOnOwner, 1);
  assert.equal(p.queue.questionsWaitingForWork, 1);
});

test('a question already shown to the owner is never put to them again, whatever it depends on', () => {
  for (const closed of [[], [1]]) {
    const p = plan(snap({ issues: [task(1, 'blocked'), question(5, true, [1])].filter((i) => !closed.includes(i.number)), closed }), cfg());
    assert.deepEqual(p.actions.filter((a) => a.do === 'ask-owner'), []);
    // Shown is shown: it waits on the owner, not on the work.
    assert.equal(p.queue.waitingOnOwner, 1);
    assert.equal(p.queue.questionsWaitingForWork, 0);
  }
});

test('a question that waits for an issue that does not exist is reported, not asked or dropped silently', () => {
  const p = plan(snap({ issues: [question(5, false, [77])] }), cfg());
  assert.deepEqual(p.actions, []);
  assert.match(p.notes.join(' '), /Question #5 waits for #77, which does not exist/);
});

test('a question is not held back by an issue of another repository', () => {
  const p = plan(snap({ issues: [question(5, false, ['other/repo#3'])], outside: { 'other/repo#3': 'OPEN' } }), cfg());
  assert.deepEqual(p.actions, [{ do: 'ask-owner', questions: [{ issue: 5, title: 'question 5' }] }]);
});

test('a question whose reservation to be asked lapsed goes back to waiting for its work while that work is open', () => {
  const asks = { 5: [{ reserved: true, at: ago(ASK_RESERVATION_MINUTES + 1) }] };
  const open = plan(snap({ issues: [task(1, 'blocked'), question(5, true, [1])], asks }), cfg({ managerRounds: false }));
  assert.deepEqual(open.actions, []);
  assert.equal(open.queue.questionsWaitingForWork, 1);
  assert.equal(open.queue.waitingOnOwner, 0);
  const done = plan(snap({ issues: [question(5, true, [1])], asks, closed: [1] }), cfg());
  assert.deepEqual(done.actions, [{ do: 'ask-owner', questions: [{ issue: 5, title: 'question 5' }] }]);
});

// Reserve first: `crew asked`, `crew review-start` and `crew after-merge start` reserve before the thread or agent is
// started, and are called again with its id. A second reservation is refused; the caller's own completion is not.
const T = Date.parse(NOW);

test('a question reserved by `crew asked` refuses a second reservation, and takes its own thread', () => {
  const asked = ['needs-owner', 'asked'];
  assert.equal(questionHolder({ labels: ['needs-owner'], asks: [] }, T), null);
  const reserved = questionHolder({ labels: asked, asks: [{ reserved: true, at: ago(1) }] }, T);
  assert.equal(reserved.reserved, true);
  assert.equal(mayReserve(reserved, false), false);
  assert.equal(mayReserve(reserved, true), true);
  // Shown already: in a thread, in a manager's chat, or marked by hand. Nobody may reserve it or record a thread on it.
  for (const asks of [[{ reserved: true, at: ago(3) }, { thread: 'th-1', at: ago(1) }], [{ here: true, at: ago(1) }], []]) {
    const holder = questionHolder({ labels: asked, asks }, T);
    assert.equal(mayReserve(holder, false), false);
    assert.equal(mayReserve(holder, true), false);
  }
  assert.equal(questionHolder({ labels: asked, asks: [{ thread: 'th-1', at: ago(1) }] }, T).thread, 'th-1');
});

test('a question reservation whose thread was never recorded is free after the time limit, and asked again', () => {
  const asks = { 5: [{ reserved: true, at: ago(ASK_RESERVATION_MINUTES + 1) }], 6: [{ reserved: true, at: ago(1) }], 7: [{ thread: 'th-7', at: ago(600) }] };
  assert.equal(questionHolder({ labels: ['needs-owner', 'asked'], asks: asks[5] }, T), null);
  const issues = [question(5, true), question(6, true), question(7, true)];
  // Another turn may be opening the chat for #6 now, so #5 waits for that.
  const waits = plan(snap({ issues, asks }), cfg());
  assert.deepEqual([waits.actions, waits.heartbeat, waits.questionChats], [[], 'run', undefined]);
  const p = plan(snap({ issues, asks: { ...asks, 6: [{ here: true, at: ago(1) }] } }), cfg());
  assert.deepEqual(p.actions, [{ do: 'ask-owner', chats: ['th-7'], also: [6, 7], questions: [{ issue: 5, title: 'question 5' }] }]);
  assert.match(p.notes.join(' '), /no thread was recorded .* asked again: #5/);
});

test('a review reserved by `crew review-start` refuses a second one on the same commit, and takes its own reviewer', () => {
  const runs = [{ role: 'reviewer', ref: null, sha: 'abc', at: ago(1) }];
  const held = reviewHolder({ sha: 'abc', runs }, T, 60);
  assert.equal(mayReserve(held, false), false);
  assert.equal(mayReserve(held, true), true);
  // Once its reviewer is recorded, the review is taken: not even a second --ref.
  const started = reviewHolder({ sha: 'abc', runs: [...runs, { role: 'reviewer', ref: 'task-1', thread: 'th-1', sha: 'abc', at: ago(1) }] }, T, 60);
  assert.equal(started.ref, 'task-1');
  assert.equal(mayReserve(started, false), false);
  assert.equal(mayReserve(started, true), false);
  // A new commit is a new review.
  assert.equal(reviewHolder({ sha: 'def', runs }, T, 60), null);
  // A worker's run on the task is not a review.
  assert.equal(reviewHolder({ sha: 'abc', runs: [{ role: 'worker', sha: 'abc', at: ago(1) }] }, T, 60), null);
});

test('a review with its reviewer recorded is free after the review time limit, and any review once `crew review-clear` cleared it', () => {
  // With a `ref` the start time limit does not count, so only the review time limit frees it.
  const recorded = (minutes) => [{ role: 'reviewer', ref: 'R1', sha: 'abc', at: ago(minutes) }];
  assert.equal(reviewHolder({ sha: 'abc', runs: recorded(60) }, T, 60)?.ref, 'R1');
  assert.equal(reviewHolder({ sha: 'abc', runs: recorded(61) }, T, 60), null);
  const recent = [{ role: 'reviewer', ref: null, sha: 'abc', at: ago(5) }];
  assert.equal(reviewHolder({ sha: 'abc', runs: recent, status: { state: 'error', at: ago(2) } }, T, 60), null);
  // An error from before the reservation does not free it.
  assert.notEqual(reviewHolder({ sha: 'abc', runs: recent, status: { state: 'error', at: ago(9) } }, T, 60), null);
  // A verdict on the commit after the run ends that review, so the commit, handed in again, can be reviewed anew.
  const started = [{ role: 'reviewer', ref: 'R1', sha: 'abc', at: ago(20) }];
  assert.notEqual(reviewHolder({ sha: 'abc', runs: started }, T, 60), null);
  assert.equal(reviewHolder({ sha: 'abc', runs: started, verdicts: [{ result: 'reject', sha: 'abc', at: ago(10) }] }, T, 60), null);
  // A verdict from before the run, or on another commit, does not.
  assert.notEqual(reviewHolder({ sha: 'abc', runs: started, verdicts: [{ result: 'reject', sha: 'abc', at: ago(30) }] }, T, 60), null);
  assert.notEqual(reviewHolder({ sha: 'abc', runs: started, verdicts: [{ result: 'reject', sha: 'old', at: ago(10) }] }, T, 60), null);
  // A reviewer that was recorded and has gone silent past the review time limit is checked.
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(61) }, reviewRuns: [{ role: 'reviewer', ref: 'R1', sha: 'sha10', at: ago(61) }] })] }), cfg());
  assert.deepEqual(p.actions.map((a) => [a.do, a.role, a.ref]), [['check', 'reviewer', 'R1']]);
});

// ---- reservations that never got their agent ----------------------------------------------------------------------

// A review reserved by `crew review-start` without --ref: a pending status and a run marker with no reviewer.
const reviewReservedAgo = (minutes, over = {}) => pr(10, 1, { review: { state: 'PENDING', at: ago(minutes) }, reviewRuns: [{ role: 'reviewer', ref: null, sha: 'sha10', at: ago(minutes) }], ...over });

test('a review reserved with no reviewer is free after the start time limit, long before the review time limit', () => {
  const runs = [{ role: 'reviewer', ref: null, sha: 'abc', at: ago(11) }];
  assert.equal(reviewHolder({ sha: 'abc', runs }, T, 150, 10), null);
  assert.equal(mayReserve(reviewHolder({ sha: 'abc', runs }, T, 150, 10), false), true);
  // Exactly at the limit it has lapsed, as a claimed task without a worker is released then.
  assert.equal(reviewHolder({ sha: 'abc', runs: [{ ...runs[0], at: ago(10) }] }, T, 150, 10), null);
  // Without a start limit given, the default one applies.
  assert.equal(reviewHolder({ sha: 'abc', runs }, T, 150), null);
});

test('a review reserved with no reviewer is planned again after the start time limit, and holds no reviewer', () => {
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [reviewReservedAgo(25)] }), cfg({ reviewTimeoutMinutes: 150, maxReviewers: 1 }));
  assert.deepEqual(p.actions, [{ do: 'review', pr: 10, issue: 1, title: 'task 1', sha: 'sha10', round: 1 }]);
  assert.equal(p.running.reviewers, 0);
  assert.equal(p.running.agents, 0);
  assert.deepEqual(p.reviewReserved, [{ issue: 1, pr: 10, at: ago(25), lapsed: true }]);
  assert.match(p.notes.join(' '), /The review of #10 was reserved 25 minutes ago, but no reviewer was recorded, so it is planned again\./);
  // Its slot is free for another pull request: with one reviewer allowed, the lapsed one and a new one compete for it.
  const two = plan(snap({ issues: [task(1, 'in-review'), task(2, 'in-review')], prs: [reviewReservedAgo(25), pr(11, 2)] }), cfg({ maxReviewers: 1 }));
  assert.deepEqual(kinds(two), ['review:1']);
  // Its checks are still waited for, as for any review.
  const red = plan(snap({ issues: [task(1, 'in-review')], prs: [reviewReservedAgo(25, { checks: [{ name: 'ci', state: 'pending' }] })] }), cfg({ requiredChecks: ['ci'] }));
  assert.deepEqual(red.actions, []);
});

test('a review reserved within the start time limit, or whose reviewer was recorded, holds as before', () => {
  const young = plan(snap({ issues: [task(1, 'in-review')], prs: [reviewReservedAgo(5)] }), cfg({ maxReviewers: 1 }));
  assert.deepEqual(young.actions, []);
  assert.equal(young.running.reviewers, 1);
  assert.deepEqual(young.reviewReserved, [{ issue: 1, pr: 10, at: ago(5), lapsed: false }]);
  const runs = [{ role: 'reviewer', ref: null, sha: 'abc', at: ago(5) }];
  assert.equal(mayReserve(reviewHolder({ sha: 'abc', runs }, T, 150, 10), false), false);
  // A recorded reviewer holds for the review time limit, however long ago it started.
  const started = { role: 'reviewer', ref: 'R1', thread: 'T1', sha: 'sha10', at: ago(100) };
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(101) }, reviewRuns: [{ role: 'reviewer', ref: null, sha: 'sha10', at: ago(101) }, started] })] }), cfg({ reviewTimeoutMinutes: 150 }));
  assert.deepEqual(p.actions, []);
  assert.equal(p.running.reviewers, 1);
  assert.deepEqual(p.reviewReserved, []);
  assert.equal(mayReserve(reviewHolder({ sha: 'sha10', runs: [started] }, T, 150, 10), false), false);
  assert.equal(mayReserve(reviewHolder({ sha: 'sha10', runs: [started] }, T, 150, 10), true), false);
});

// `crew review-start` sets the pending status and then writes its run marker. These boards hold the status alone, set
// `minutes` ago: on a commit never reviewed, on one whose earlier review ended with a reject and that was handed in
// again, and on one whose recorded reviewer was cleared since.
const HALFWAY = {
  'no run marker': (minutes) => ({ review: { state: 'PENDING', at: ago(minutes) } }),
  'the marker of a review that ended with a verdict': (minutes) => ({
    review: { state: 'PENDING', at: ago(minutes) },
    reviewRuns: [{ role: 'reviewer', ref: null, sha: 'sha10', at: ago(52) }, { role: 'reviewer', ref: 'R1', thread: 'T1', sha: 'sha10', at: ago(51) }],
    verdicts: [{ result: 'reject', sha: 'sha10', at: ago(40) }],
    handIns: [{ sha: 'sha10', at: ago(35) }],
  }),
  'the marker of a reviewer cleared since': (minutes) => ({ review: { state: 'PENDING', at: ago(minutes) }, reviewRuns: [{ role: 'reviewer', ref: 'R1', thread: 'T1', sha: 'sha10', at: ago(50) }] }),
};
const holderOf = (p) => reviewHolder({ sha: p.sha, runs: p.reviewRuns, status: { state: p.review.state.toLowerCase(), at: p.review.at }, verdicts: p.verdicts }, T, 60, 10);

for (const [name, halfway] of Object.entries(HALFWAY)) {
  test(`a pending status alone, with ${name}, holds a reviewer for the start time limit and is then planned again`, () => {
    const at = (minutes, over = {}) => {
      const p = pr(10, 1, { ...halfway(minutes), ...over });
      return { p, planned: plan(snap({ issues: [task(1, 'in-review')], prs: [p] }), cfg({ maxReviewers: 1 })) };
    };
    const young = at(5);
    assert.deepEqual(young.planned.actions, []);
    assert.equal(young.planned.running.reviewers, 1);
    assert.deepEqual(young.planned.reviewReserved, [{ issue: 1, pr: 10, at: ago(5), lapsed: false }]);
    assert.equal(mayReserve(holderOf(young.p), false), false);
    // The turn that made it may still complete it.
    assert.equal(mayReserve(holderOf(young.p), true), true);
    for (const minutes of [10, 25]) {
      const { p, planned } = at(minutes);
      assert.deepEqual(kinds(planned), ['review:1'], `${minutes} minutes`);
      assert.equal(planned.running.reviewers, 0);
      assert.deepEqual(planned.reviewReserved, [{ issue: 1, pr: 10, at: ago(minutes), lapsed: true }]);
      assert.match(planned.notes.join(' '), new RegExp(`The review of #10 was reserved ${minutes} minutes ago, but no reviewer was recorded, so it is planned again\\.`));
      assert.equal(mayReserve(holderOf(p), false), true);
      assert.equal(mayGetReview(p), true);
      // `crew run` reserves it anew: no agent was started on such a reservation.
      assert.equal(forProgram(planned.actions, snap({ prs: [p] }))[0].reserved, undefined);
    }
  });
}

test('a pending status alone whose time is not known is planned again', () => {
  const p = pr(10, 1, { review: { state: 'PENDING', at: null } });
  const planned = plan(snap({ issues: [task(1, 'in-review')], prs: [p] }), cfg());
  assert.deepEqual(kinds(planned), ['review:1']);
  assert.match(planned.notes.join(' '), /reserved at an unknown time/);
  assert.equal(holderOf(p), null);
});

test('a pending status next to the marker it came with is no reservation of its own', () => {
  const run = (minutes, ref = null) => ({ role: 'reviewer', ref, sha: 'sha10', at: ago(minutes) });
  const of = (minutes, reviewRuns, verdicts = []) => currentReviewRun(pr(10, 1, { review: { state: 'PENDING', at: ago(minutes) }, reviewRuns, verdicts }));
  // `review-start --ref` sets the status again before it records the reviewer, also long after the reservation.
  assert.deepEqual(of(28, [run(30)]), run(30));
  assert.deepEqual(of(5, [run(30)]), run(30));
  // A recorded reviewer keeps its place, also when GitHub's clock is a little ahead of the machine's.
  assert.deepEqual(of(31, [run(30, 'R1')]), run(30, 'R1'));
  assert.deepEqual(of(27, [run(30, 'R1')]), run(30, 'R1'));
  const recorded = pr(10, 1, { review: { state: 'PENDING', at: ago(57) }, reviewRuns: [run(60), run(59, 'R1')] });
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [recorded] }), cfg({ maxReviewers: 1 }));
  assert.deepEqual([p.actions, p.running.reviewers, p.reviewReserved], [[], 1, []]);
  assert.equal(mayReserve(holderOf(recorded), false), false);
  // A second review of the same commit that was recorded in full stands on its own marker.
  assert.deepEqual(of(5, [run(50, 'R1'), run(5)], [{ result: 'reject', sha: 'sha10', at: ago(40) }]), run(5));
  // A verdict given after the status was set does not make the status a new reservation: its own call failed.
  assert.deepEqual(of(50, [run(50, 'R1')], [{ result: 'approve', sha: 'sha10', at: ago(20) }]), run(50, 'R1'));
});

test('after-merge steps reserved and never given an agent are free after the start time limit, and planned again', () => {
  const sha = HEAD;
  const reservedHere = { sha, ref: null, at: ago(15) };
  assert.equal(afterMergeHolder({ sha, status: { state: 'running', at: ago(15) }, record: reservedHere }, T, 90, 10), null);
  const p = plan(snap({ afterMerge: am('running', { at: ago(15), reserved: true }) }), cfg({ afterMergeTimeoutMinutes: 90 }));
  assert.deepEqual(p.actions, [{ do: 'after-merge', sha }]);
  assert.equal(p.running.afterMerge, 0);
  assert.match(p.notes.join(' '), /after-merge steps for aaaaaaa were reserved 15 minutes ago, but no agent was recorded, so they hold nothing and are planned again/);
  // Steps of an earlier commit reserved and never given an agent do not hold back the head's.
  const earlier = { sha: 'b'.repeat(40), at: ago(15), ref: null, reserved: true };
  assert.deepEqual(plan(snap({ afterMerge: am('queued', { earlier }) }), cfg()).actions, [{ do: 'after-merge', sha }]);
});

test('after-merge steps reserved within the start time limit, given an agent, or reserved elsewhere hold as before', () => {
  const sha = HEAD;
  assert.notEqual(afterMergeHolder({ sha, status: { state: 'running', at: ago(5) }, record: { sha, ref: null } }, T, 90, 10), null);
  assert.deepEqual(plan(snap({ afterMerge: am('running', { at: ago(5), reserved: true }) }), cfg()).actions, []);
  // An agent recorded: held for the after-merge time limit.
  assert.notEqual(afterMergeHolder({ sha, status: { state: 'running', at: ago(30) }, record: { sha, ref: 'A1' } }, T, 90, 10), null);
  const started = plan(snap({ afterMerge: am('running', { at: ago(30), ref: 'A1' }) }), cfg({ afterMergeTimeoutMinutes: 90 }));
  assert.deepEqual(started.actions, []);
  assert.equal(started.running.afterMerge, 1);
  // No record of this machine's: nobody here can say it is a mere reservation, so it holds for the time limit.
  assert.notEqual(afterMergeHolder({ sha, status: { state: 'running', at: ago(30) }, record: null }, T, 90, 10), null);
  assert.deepEqual(plan(snap({ afterMerge: am('running', { at: ago(30) }) }), cfg({ afterMergeTimeoutMinutes: 90 })).actions, []);
  const earlier = { sha: 'b'.repeat(40), at: ago(5), ref: null, reserved: true };
  assert.deepEqual(plan(snap({ afterMerge: am('queued', { earlier }) }), cfg()).actions, []);
});

// ---- the order of the review queue --------------------------------------------------------------------------------

test('with more reviews waiting than reviewers, priority tasks go first, then the oldest pull request', () => {
  // GitHub lists open pull requests newest first.
  const issues = [task(1, 'in-review'), task(2, 'in-review'), task(3, 'in-review'), task(4, 'in-review', { priority: true }), task(5, 'in-review')];
  const prs = [pr(25, 5), pr(24, 4), pr(23, 3), pr(22, 2), pr(21, 1)];
  assert.deepEqual(kinds(plan(snap({ issues, prs }), cfg({ maxReviewers: 3 }))), ['review:4', 'review:1', 'review:2']);
  assert.deepEqual(kinds(plan(snap({ issues, prs }), cfg({ maxReviewers: 1 }))), ['review:4']);
  // A pull request is a priority one when any task it covers is.
  const group = [task(1, 'in-review'), task(2, 'in-review'), task(6, 'in-review', { priority: true })];
  const covering = [pr(30, 2, { issues: [2, 6] }), pr(21, 1)];
  assert.deepEqual(kinds(plan(snap({ issues: group, prs: covering }), cfg({ maxReviewers: 1 }))), ['review:2']);
  // A review whose reservation lapsed takes its place by its number like any other.
  const lapsed = [pr(12, 2), reviewReservedAgo(25)];
  assert.deepEqual(kinds(plan(snap({ issues: [task(1, 'in-review'), task(2, 'in-review')], prs: lapsed }), cfg({ maxReviewers: 1 }))), ['review:1']);
});

test('after-merge steps reserved by `crew after-merge start` refuse a second reservation, and take their own agent', () => {
  const sha = 'a'.repeat(40);
  const running = { state: 'running', at: ago(1) };
  const reserved = afterMergeHolder({ sha, status: running, record: { sha, ref: null, at: ago(1) } }, T, 90);
  assert.equal(mayReserve(reserved, false), false);
  assert.equal(mayReserve(reserved, true), true);
  const started = afterMergeHolder({ sha, status: running, record: { sha, ref: 'task-1', thread: 'th-1', at: ago(1) } }, T, 90);
  assert.equal(started.ref, 'task-1');
  assert.equal(mayReserve(started, true), false);
  // Running without a record of this machine's for that commit: someone else's, never taken for the caller's own.
  assert.equal(mayReserve(afterMergeHolder({ sha, status: running, record: { sha: 'b'.repeat(40), ref: null } }, T, 90), true), false);
  // Due, done or failed: free.
  for (const state of ['queued', 'success', 'failure', null]) assert.equal(afterMergeHolder({ sha, status: { state, at: ago(1) } }, T, 90), null);
});

test('after-merge steps not known to be a mere reservation are free after the after-merge time limit, and checked as silent', () => {
  const sha = 'a'.repeat(40);
  // An agent recorded, or no record of this machine's: the start time limit does not count for either.
  for (const record of [{ sha, ref: 'A1' }, null]) {
    assert.notEqual(afterMergeHolder({ sha, status: { state: 'running', at: ago(90) }, record }, T, 90), null);
    assert.equal(afterMergeHolder({ sha, status: { state: 'running', at: ago(91) }, record }, T, 90), null);
  }
  const p = plan(snap({ afterMerge: am('running', { at: ago(91) }) }), cfg());
  assert.deepEqual(p.actions.map((a) => [a.do, a.role, a.ref]), [['check', 'after-merge', null]]);
});

test('pull requests without a task are noted and ignored', () => {
  const p = plan(snap({ issues: [task(1, 'ready')], prs: [pr(10, null), pr(11, 99)] }), cfg());
  assert.deepEqual(kinds(p), ['start:1']);
  assert.equal(p.notes.filter((n) => n.includes('not linked')).length, 2);
});

test('a pull request from a fork is never reviewed or merged, even when it claims a task', () => {
  const approved = pr(10, 1, { fork: true, review: { state: 'SUCCESS', at: ago(1) } });
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [approved, pr(11, 1, { fork: true })] }), cfg());
  assert.deepEqual(kinds(p).filter((k) => k.startsWith('merge') || k.startsWith('review')), []);
  assert.equal(p.notes.filter((n) => n.includes('comes from a fork')).length, 2);
});

test('the heartbeat pauses only when nothing is in flight', () => {
  assert.equal(plan(snap({ issues: [task(1, 'draft'), question(2, true)] }), cfg({ managerRounds: false })).heartbeat, 'pause');
  assert.equal(plan(snap({ issues: [task(1, 'in-progress')], runs: { 1: [{ role: 'worker', at: ago(5) }] } }), cfg()).heartbeat, 'run');
  assert.equal(plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(5) } })] }), cfg()).heartbeat, 'run');
});

// ---- after-merge steps --------------------------------------------------------------------------------------------

test('after-merge steps queued on the head get an agent', () => {
  const p = plan(snap({ afterMerge: am('queued') }), cfg());
  assert.deepEqual(p.actions, [{ do: 'after-merge', sha: HEAD }]);
  assert.equal(p.heartbeat, 'run');
});

test('after-merge steps that are running and recent need nothing, but keep the heartbeat on', () => {
  const p = plan(snap({ afterMerge: am('running', { at: ago(30), ref: 'A1' }) }), cfg({ afterMergeTimeoutMinutes: 90 }));
  assert.deepEqual(p.actions, []);
  assert.equal(p.heartbeat, 'run');
  assert.equal(p.running.afterMerge, 1);
});

test('after-merge steps running past their time limit are checked', () => {
  const p = plan(snap({ afterMerge: am('running', { at: ago(120), ref: 'A1' }) }), cfg({ afterMergeTimeoutMinutes: 90 }));
  assert.deepEqual(p.actions, [{ do: 'check', role: 'after-merge', sha: HEAD, ref: 'A1', ageMinutes: 120 }]);
  assert.equal(p.running.afterMerge, 0);
});

test('after-merge steps that finished, were never queued, or have no playbook section need nothing', () => {
  for (const afterMerge of [am('success'), am('blocked', { blockedRuns: 4 }), am(null, { sha: null, at: null }), am('other'), null]) {
    const p = plan(snap({ afterMerge }), cfg());
    assert.deepEqual(p.actions, [], JSON.stringify(afterMerge));
    assert.equal(p.heartbeat, 'pause', JSON.stringify(afterMerge));
  }
});

test('steps queued on a new head wait while those of an earlier commit still run', () => {
  const earlier = { sha: 'b'.repeat(40), at: ago(10), ref: 'A1' };
  const p = plan(snap({ afterMerge: am('queued', { earlier }) }), cfg());
  assert.deepEqual(p.actions, []);
  assert.match(p.notes.join(' '), /wait for those on bbbbbbb to finish/);
  const stale = plan(snap({ afterMerge: am('queued', { earlier: { ...earlier, at: ago(200) } }) }), cfg());
  assert.deepEqual(stale.actions, [{ do: 'check', role: 'after-merge', sha: 'b'.repeat(40), ref: 'A1', ageMinutes: 200 }]);
});

// A head without any status, as lib/snapshot.mjs reads it: `missed` when an earlier commit of the branch has one.
const bare = (missed) => am(null, { at: null, missed });

test('a head without the status, after an earlier commit with it, gets its after-merge steps as if queued', () => {
  const p = plan(snap({ afterMerge: bare(true) }), cfg());
  assert.deepEqual(p.actions, [{ do: 'after-merge', sha: HEAD }]);
  assert.equal(p.heartbeat, 'run');
  assert.match(p.notes.join(' '), /aaaaaaa has no crew\/after-merge status while an earlier commit has one/);
});

test('a head without the status in a project whose steps never ran plans nothing', () => {
  for (const afterMerge of [bare(false), am(null, { at: null })]) {
    const p = plan(snap({ afterMerge }), cfg());
    assert.deepEqual(p.actions, [], JSON.stringify(afterMerge));
    assert.equal(p.heartbeat, 'pause');
  }
});

test('a head with success, blocked or running behaves as before, whatever came earlier', () => {
  for (const state of ['success', 'blocked']) {
    const p = plan(snap({ afterMerge: am(state, { missed: true, blockedRuns: 1 }) }), cfg());
    assert.deepEqual(p.actions, [], state);
  }
  const running = plan(snap({ afterMerge: am('running', { at: ago(30), missed: true }) }), cfg());
  assert.deepEqual(running.actions, []);
  assert.equal(running.running.afterMerge, 1);
});

test('missed steps on the head wait while those of an earlier commit still run, and hold while paused', () => {
  const earlier = { sha: 'b'.repeat(40), at: ago(10), ref: 'A1' };
  const p = plan(snap({ afterMerge: { ...bare(true), earlier } }), cfg());
  assert.deepEqual(p.actions, []);
  assert.match(p.notes.join(' '), /wait for those on bbbbbbb to finish/);
  const paused = plan(snap({ afterMerge: bare(true), machine: { paused: { at: ago(5) } } }), cfg());
  assert.deepEqual(paused.actions, []);
});

test('missed steps take a slot under the limit on agents like queued ones', () => {
  const p = plan(snap({ issues: [task(1, 'ready')], afterMerge: bare(true) }), cfg({ maxAgents: 1 }));
  assert.deepEqual(kinds(p), ['after-merge:']);
});

// ---- after-merge steps for a batch of merges ----------------------------------------------------------------------

// The steps last started on an earlier commit, `minutes` ago; a task in progress, so the project is not quiet.
const EARLIER = 'b'.repeat(40);
const startedAgo = (minutes, over = {}) => am('queued', { lastStart: { sha: EARLIER, at: ago(minutes) }, ...over });
const amBusy = () => ({ issues: [task(1, 'in-progress')], runs: { 1: [{ role: 'worker', at: ago(5), ref: 'W', thread: 'T' }] } });

test('with afterMergeEveryMinutes, due steps wait until that long after the last start, and a note names the time', () => {
  const p = plan(snap({ ...amBusy(), afterMerge: startedAgo(20) }), cfg({ afterMergeEveryMinutes: 60 }));
  assert.deepEqual(p.actions.filter((a) => a.do === 'after-merge'), []);
  assert.match(p.notes.join(' '), /after-merge steps for aaaaaaa wait to cover later merges too: they last started 20 minutes ago, on bbbbbbb, and start at 2026-01-01 12:40 UTC/);
  assert.deepEqual(p.afterMergeWaits, { sha: HEAD, at: '2026-01-01T12:40:00.000Z' });
  assert.match(plan(snap({ ...amBusy(), afterMerge: startedAgo(1) }), cfg({ afterMergeEveryMinutes: 60 })).notes.join(' '), /last started 1 minute ago/);
  // Nothing else wakes the engine when the wait is over.
  assert.equal(p.heartbeat, 'run');
});

test('with afterMergeEveryMinutes, due steps are planned for the head once the wait is over', () => {
  for (const minutes of [60, 61, 300]) {
    const p = plan(snap({ ...amBusy(), afterMerge: startedAgo(minutes) }), cfg({ afterMergeEveryMinutes: 60 }));
    assert.deepEqual(p.actions, [{ do: 'after-merge', sha: HEAD }], String(minutes));
    assert.equal(p.afterMergeWaits, null);
  }
  // Missed steps on the head (never queued) are held and freed the same way.
  const missed = (minutes) => am(null, { at: null, missed: true, lastStart: { sha: EARLIER, at: ago(minutes) } });
  assert.deepEqual(plan(snap({ ...amBusy(), afterMerge: missed(20) }), cfg({ afterMergeEveryMinutes: 60 })).actions, []);
  assert.deepEqual(plan(snap({ ...amBusy(), afterMerge: missed(60) }), cfg({ afterMergeEveryMinutes: 60 })).actions, [{ do: 'after-merge', sha: HEAD }]);
});

test('with afterMergeEveryMinutes, due steps start at once when the project is quiet', () => {
  const p = plan(snap({ issues: [task(2, 'ready'), task(3, 'draft')], afterMerge: startedAgo(20) }), cfg({ afterMergeEveryMinutes: 60, managerRounds: false }));
  assert.deepEqual(kinds(p), ['after-merge:', 'start:2']);
  assert.equal(p.afterMergeWaits, null);
  // Not quiet: a review under way, or a pull request waiting to merge.
  const reviewing = { issues: [task(4, 'in-review')], prs: [pr(14, 4, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [{ role: 'reviewer', sha: 'sha14', at: ago(5) }] })] };
  const approved = { issues: [task(4, 'in-review')], prs: [pr(14, 4, { review: { state: 'SUCCESS', at: ago(5) } })] };
  for (const busyNow of [reviewing, approved]) {
    const q = plan(snap({ ...busyNow, afterMerge: startedAgo(20) }), cfg({ afterMergeEveryMinutes: 60 }));
    assert.equal(q.actions.some((a) => a.do === 'after-merge'), false);
    assert.notEqual(q.afterMergeWaits, null);
  }
});

test('with afterMergeEveryMinutes, a retry and the run after a fix for a broken branch are not held', () => {
  const c = cfg({ afterMergeEveryMinutes: 60, afterMergeRetryMinutes: 30 });
  // Blocked steps whose retry wait is over, last started (on the head itself or elsewhere) 30 minutes ago.
  for (const sha of [HEAD, EARLIER]) {
    const retry = am('blocked', { at: ago(30), blockedRuns: 1, lastStart: { sha, at: ago(30) } });
    assert.deepEqual(plan(snap({ ...amBusy(), afterMerge: retry }), c).actions, [{ do: 'after-merge', sha: HEAD, retry: 1 }], sha);
  }
  // Queued again by hand after they could not run three times.
  assert.deepEqual(plan(snap({ ...amBusy(), afterMerge: startedAgo(20, { blockedRuns: 4 }) }), c).actions, [{ do: 'after-merge', sha: HEAD }]);
  // Queued again by hand on a commit whose steps ran before.
  assert.deepEqual(plan(snap({ ...amBusy(), afterMerge: am('queued', { lastStart: { sha: HEAD, at: ago(20) } }) }), c).actions, [{ do: 'after-merge', sha: HEAD }]);
  // A fix merged on top of a broken commit: its steps are what starts the line again.
  const line = { state: 'broken', sha: EARLIER, note: 'the build fails' };
  const repairs = [{ number: 7, sha: EARLIER, closedAt: ago(5) }];
  assert.deepEqual(kinds(plan(snap({ ...amBusy(), afterMerge: startedAgo(20, { line, repairs }) }), c)), ['after-merge:']);
});

test('with afterMergeEveryMinutes at 0, missing, or not a whole number, steps run after every merge', () => {
  for (const every of [0, undefined, -5, 1.5, '60', null]) {
    const p = plan(snap({ ...amBusy(), afterMerge: startedAgo(1) }), cfg({ afterMergeEveryMinutes: every }));
    assert.deepEqual(p.actions, [{ do: 'after-merge', sha: HEAD }], String(every));
  }
  // Without any start known there is nothing to wait from.
  assert.deepEqual(plan(snap({ ...amBusy(), afterMerge: am('queued') }), cfg({ afterMergeEveryMinutes: 60 })).actions, [{ do: 'after-merge', sha: HEAD }]);
});

// ---- a broken branch stops the line -------------------------------------------------------------------------------

// The head's steps found what was merged at fault.
const broken = (over = {}) => am('broken', { note: 'npm test fails in the parser', line: null, ...over });
// The task `crew fix-main` filed for a broken commit: ready, priority, and marked with the commit.
const fixTask = (number, sha = HEAD, state = 'ready') => task(number, state, { priority: true, body: withKey('## Goal\nFix it.', fixMainKey(sha)) });

test('with the head broken, ordinary ready tasks are not started and a note says why', () => {
  const p = plan(snap({ issues: [task(1, 'ready'), task(2, 'ready')], afterMerge: broken() }), cfg());
  assert.deepEqual(kinds(p), ['fix-main:']);
  assert.match(p.notes.join(' '), /The line is stopped: the after-merge steps found the branch broken at aaaaaaa: npm test fails in the parser\. Only priority tasks start/);
  assert.match(p.notes.join(' '), /Held back while the line is stopped: #1, #2\./);
  assert.deepEqual(p.stopped, { sha: HEAD, note: 'npm test fails in the parser' });
  assert.equal(p.queue.startable, 0);
});

test('with the head broken, a priority task is started', () => {
  const p = plan(snap({ issues: [task(1, 'ready'), task(2, 'ready', { priority: true })], afterMerge: broken() }), cfg());
  assert.deepEqual(kinds(p), ['start:2', 'fix-main:']);
});

test('with the head broken, fix-main is planned once, with the commit and the note', () => {
  const p = plan(snap({ afterMerge: broken() }), cfg());
  assert.deepEqual(p.actions, [{ do: 'fix-main', sha: HEAD, note: 'npm test fails in the parser' }]);
  assert.equal(p.heartbeat, 'run');
});

test('fix-main is not planned again while its task is open, whatever state that task is in', () => {
  for (const state of ['ready', 'in-progress', 'in-review', 'blocked', 'draft']) {
    const p = plan(snap({ issues: [fixTask(7, HEAD, state), task(1, 'ready')], runs: { 7: [{ role: 'worker', at: ago(5), ref: 'W', thread: 'T' }] }, afterMerge: broken() }), cfg());
    assert.equal(p.actions.some((a) => a.do === 'fix-main'), false, state);
    assert.equal(p.actions.some((a) => a.do === 'start' && a.issue === 1), false, state);
    assert.match(p.notes.join(' '), /#7 fixes it/, state);
  }
  // The fix task itself is priority, so it starts.
  assert.deepEqual(kinds(plan(snap({ issues: [fixTask(7), task(1, 'ready')], afterMerge: broken() }), cfg())), ['start:7']);
});

test('with the head broken, merges, reviews and reworks are still planned', () => {
  const issues = [task(1, 'ready'), task(2, 'in-review'), task(3, 'in-review'), task(4, 'in-review')];
  const prs = [
    pr(12, 2, { checks: [{ name: 'ci', state: 'green' }] }),
    pr(13, 3, { review: { state: 'SUCCESS', at: ago(5) } }),
    pr(14, 4, { review: { state: 'FAILURE', at: ago(5) }, verdicts: [{ result: 'reject' }] }),
  ];
  const p = plan(snap({ issues, prs, runs: { 4: [{ role: 'worker', thread: 'T4', at: ago(60) }] }, afterMerge: broken() }), cfg());
  assert.deepEqual(p.actions.map((a) => `${a.do}:${a.pr ?? ''}`), ['merge:13', 'rework:14', 'review:12', 'fix-main:']);
});

test('a broken commit that nobody mends gets its fix filed, once, although a newer head has steps that have not finished', () => {
  // Something else merged on top, and its steps can be a long time coming: waiting for them left the line standing still.
  const sha = 'b'.repeat(40);
  const line = { state: 'broken', sha, note: 'the build fails', nextAt: ago(30) };
  const fixes = (afterMerge, issues = []) => plan(snap({ issues: [task(1, 'ready'), ...issues], afterMerge }), cfg()).actions.filter((a) => a.do === 'fix-main');
  const heads = [['queued'], ['running', { at: ago(5) }], ['blocked', { blockedRuns: 4 }], [null, { missed: true }]];
  for (const [state, over] of heads) {
    const at = (repairs, issues) => fixes(am(state, { line, repairs, ...over }), issues);
    assert.deepEqual(at([]), [{ do: 'fix-main', sha, note: 'the build fails' }], state);
    // Being mended, for this commit or an earlier one of the same break.
    assert.deepEqual(at([], [fixTask(7, sha, 'in-progress')]), [], state);
    assert.deepEqual(at([], [fixTask(7, 'c'.repeat(40), 'in-review')]), [], state);
    // Mended by a task that closed: for this commit, or for an earlier one and merged on top of this one.
    assert.deepEqual(at([{ number: 7, sha, closedAt: ago(20) }]), [], state);
    assert.deepEqual(at([{ number: 7, sha: 'c'.repeat(40), closedAt: ago(29) }]), [], state);
    // One that closed before the next commit was made is in the broken commit, so it did not mend it.
    assert.deepEqual(at([{ number: 7, sha: 'c'.repeat(40), closedAt: ago(31) }]).length, 1, state);
  }
  // Its own steps are to run again: they judge it anew. And checks that open the line leave nothing to mend.
  assert.deepEqual(fixes(am('queued', { line: { ...line, sha: HEAD } })), []);
  const opening = { names: ['CI'], owed: 'x', runs: [{ name: 'CI', workflow: 1, event: 'push', number: 1, sha: HEAD, state: 'green' }] };
  assert.deepEqual(fixes(am('queued', { line, opening })), []);
});

test('a fix that was closed while its commit is still the newest is not filed again, and a note says what to do', () => {
  const p = plan(snap({ afterMerge: broken({ repairs: [{ number: 7, sha: HEAD, closedAt: ago(5) }] }) }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.match(p.notes.join(' '), /#7, which was to fix it, is closed, so no second task is filed for it\. If the branch is still broken, `crew fix-main --sha aaaaaaa` files another/);
  // One for an earlier commit is in this one: the branch broke again.
  assert.deepEqual(kinds(plan(snap({ afterMerge: broken({ repairs: [{ number: 7, sha: 'c'.repeat(40), closedAt: ago(5) }] }) }), cfg())), ['fix-main:']);
});

test('a broken commit under a newer head whose steps have not finished keeps the line stopped, and files no second fix', () => {
  // Its fix merged on top: until its own steps pass, the branch is still known to be broken.
  const line = { state: 'broken', sha: 'b'.repeat(40), note: 'the build fails' };
  const repairs = [{ number: 7, sha: line.sha, closedAt: ago(5) }];
  for (const head of [am('queued', { line, repairs }), am('running', { at: ago(5), line, repairs }), am('blocked', { line, repairs, blockedRuns: 4 })]) {
    const p = plan(snap({ issues: [task(1, 'ready')], afterMerge: head }), cfg());
    assert.equal(p.actions.some((a) => a.do === 'start' || a.do === 'fix-main'), false, head.state);
    assert.match(p.notes.join(' '), /broken at bbbbbbb: the build fails/, head.state);
  }
  // The steps of the newer head still run: their passing is what starts the line again.
  assert.deepEqual(kinds(plan(snap({ issues: [task(1, 'ready')], afterMerge: am('queued', { line, repairs }) }), cfg())), ['after-merge:']);
});

test('once a later commit passes its after-merge steps, everything starts as before', () => {
  const issues = [task(1, 'ready'), task(2, 'ready'), fixTask(7, 'b'.repeat(40), 'in-review')];
  const prs = [pr(17, 7, { review: { state: 'PENDING', at: ago(5) } })];
  const p = plan(snap({ issues, prs, afterMerge: am('success', { line: { state: 'ok', sha: HEAD } }) }), cfg());
  assert.deepEqual(kinds(p), ['start:1', 'start:2']);
  assert.equal(p.stopped, null);
  assert.equal(p.notes.some((n) => /line is stopped/.test(n)), false);
  // The same with a newer head still running its steps above the commit that passed.
  const above = plan(snap({ issues: [task(1, 'ready')], afterMerge: am('queued', { line: { state: 'ok', sha: 'b'.repeat(40) } }) }), cfg());
  assert.deepEqual(kinds(above), ['after-merge:', 'start:1']);
});

test('with the head blocked, tasks start as usual and the steps wait before they are tried again', () => {
  const p = plan(snap({ issues: [task(1, 'ready')], afterMerge: am('blocked', { at: ago(10), note: 'the server is down', blockedRuns: 1 }) }), cfg({ afterMergeRetryMinutes: 30 }));
  assert.deepEqual(kinds(p), ['start:1']);
  assert.equal(p.stopped, null);
  assert.match(p.notes.join(' '), /could not run \(the server is down\)\. They are tried again at 2026-01-01 12:20 UTC \(1 of 3\)/);
  // Nothing else wakes the engine when the wait is over.
  assert.equal(plan(snap({ afterMerge: am('blocked', { at: ago(10), blockedRuns: 1 }) }), cfg()).heartbeat, 'run');
});

test('blocked steps are planned again after the wait, three times at most', () => {
  const blocked = (runs) => am('blocked', { at: ago(30), blockedRuns: runs });
  for (const runs of [1, 2, 3]) {
    assert.deepEqual(plan(snap({ afterMerge: blocked(runs) }), cfg({ afterMergeRetryMinutes: 30 })).actions, [{ do: 'after-merge', sha: HEAD, retry: runs }], String(runs));
  }
  const p = plan(snap({ afterMerge: blocked(4) }), cfg({ afterMergeRetryMinutes: 30 }));
  assert.deepEqual(p.actions, []);
  assert.equal(p.heartbeat, 'pause');
  assert.match(p.notes.join(' '), /tried again 3 times\. They are not tried again by themselves: `crew after-merge queue`/);
  // The wait is the project's to set.
  assert.deepEqual(kinds(plan(snap({ afterMerge: am('blocked', { at: ago(10), blockedRuns: 1 }) }), cfg({ afterMergeRetryMinutes: 5 }))), ['after-merge:']);
});

test('a stopped line holds the tasks a priority task names in "Together with", and says why', () => {
  const issues = [task(1, 'ready', { priority: true, together: [2] }), task(2, 'ready')];
  const p = plan(snap({ issues, afterMerge: broken() }), cfg());
  assert.deepEqual(p.actions.filter((a) => a.do === 'start'), [{ do: 'start', issue: 1, title: 'task 1' }]);
  assert.match(p.notes.join(' '), /names #2 in "Together with", but the line is stopped and it is not a priority task/);
});

test('fix-main is filed while paused: it starts no agent', () => {
  const p = plan(snap({ issues: [task(1, 'ready', { priority: true })], afterMerge: broken(), machine: { paused: { at: ago(5) } } }), cfg());
  assert.deepEqual(kinds(p), ['fix-main:']);
});

// ---- a project crew does not clean up after ------------------------------------------------------------------------

test('the plan says that crew does not clean up only where the machine says so, and is the same for the rest', () => {
  const at = (machine) => plan(snap({ issues: [task(1, 'ready')], machine }), cfg());
  const { cleanup, ...rest } = at({ noCleanup: true });
  assert.equal(cleanup, false);
  assert.deepEqual(rest, at({}));
  assert.equal('cleanup' in at({}), false);
});

// ---- a limit on agents in total -----------------------------------------------------------------------------------

// Two workers and one reviewer at work; task 4 is ready, pull request 13 waits for a reviewer, after-merge steps are due.
function busy() {
  const issues = [task(1, 'in-progress'), task(2, 'in-progress'), task(3, 'in-review'), task(4, 'ready'), task(5, 'in-review')];
  const prs = [pr(12, 3, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [{ role: 'reviewer', sha: 'sha12', at: ago(5) }] }), pr(13, 5)];
  const runs = { 1: [{ role: 'worker', at: ago(5) }], 2: [{ role: 'worker', at: ago(5) }] };
  return { issues, prs, runs, afterMerge: am('queued') };
}
const roomy = { maxWorkers: 5, maxReviewers: 5 };

test('with every agent slot taken, nothing new starts and a note says why', () => {
  const p = plan(snap(busy()), cfg({ ...roomy, maxAgents: 3 }));
  assert.deepEqual(p.actions, []);
  assert.equal(p.running.agents, 3);
  assert.match(p.notes.join(' '), /limit of 3 agents at once \(3 running\): after-merge steps for aaaaaaa, review of #13, task #4/);
});

test('one free slot goes to the after-merge steps that wait, before a review and a new task', () => {
  const p = plan(snap(busy()), cfg({ ...roomy, maxAgents: 4 }));
  assert.deepEqual(kinds(p), ['after-merge:']);
  assert.match(p.notes.join(' '), /review of #13, task #4/);
});

test('two free slots go to the review and the after-merge steps', () => {
  const p = plan(snap(busy()), cfg({ ...roomy, maxAgents: 5 }));
  assert.deepEqual(kinds(p), ['review:5', 'after-merge:']);
  assert.match(p.notes.join(' '), /limit of 5 agents at once \(3 running\): task #4\./);
});

test('running after-merge steps count against the limit', () => {
  const p = plan(snap({ ...busy(), afterMerge: am('running', { at: ago(5) }) }), cfg({ ...roomy, maxAgents: 5 }));
  assert.equal(p.running.agents, 4);
  assert.deepEqual(kinds(p), ['review:5']);
});

test('a merge is planned even when no agent slot is free', () => {
  const b = busy();
  b.issues.push(task(6, 'in-review'));
  b.prs.push(pr(14, 6, { review: { state: 'SUCCESS', at: ago(1) } }));
  const p = plan(snap(b), cfg({ ...roomy, maxAgents: 3 }));
  assert.deepEqual(kinds(p), ['merge:6']);
});

test('reworks take a slot before reviews, also one sent to its own thread; one in the place of a silent worker takes over its slot', () => {
  const stale = { role: 'rework', thread: 'T1', sha: 'sha20', reason: 'review', at: ago(500) };
  const issues = [task(1, 'in-progress'), task(2, 'in-review'), task(3, 'in-review')];
  const prs = [
    pr(20, 1, { review: { state: 'FAILURE', at: ago(501) }, verdicts: [{ result: 'reject' }] }),
    pr(21, 2),
    pr(22, 3, { review: { state: 'FAILURE', at: ago(1) }, verdicts: [{ result: 'reject' }] }),
  ];
  const runs = { 1: [stale], 3: [{ role: 'worker', thread: 'T3', at: ago(60) }] };
  // One agent at work (the task in progress), room for one more.
  const p = plan(snap({ issues, prs, runs }), cfg({ ...roomy, maxAgents: 2 }));
  assert.deepEqual(kinds(p), ['rework:1', 'rework:3']);
  assert.equal(p.actions[0].fresh, true);
  assert.equal(p.actions[1].thread, 'T3');
  assert.match(p.notes.join(' '), /review of #21/);
});

test('without maxAgents only the per-role limits apply', () => {
  const p = plan(snap(busy()), cfg(roomy));
  assert.equal(cfg().maxAgents, null);
  assert.deepEqual(kinds(p), ['review:5', 'after-merge:', 'start:4']);
  assert.equal(p.notes.some((n) => n.includes('limit of')), false);
});

// ---- limits set on this machine, a pause, a daily cap --------------------------------------------------------------

test('the limit in force is the smaller of the project\'s and the machine\'s', () => {
  const project = cfg({ maxWorkers: 3, maxReviewers: 2, maxAgents: 4, maxStartsPerDay: null });
  assert.deepEqual(limitsInForce(project, { workers: 1, reviewers: 1, agents: 2, startsPerDay: 5 }), { maxWorkers: 1, maxReviewers: 1, maxAgents: 2, maxStartsPerDay: 5 });
  // A machine value larger than the project's changes nothing; one left out leaves the project's.
  assert.deepEqual(limitsInForce(project, { workers: 9, reviewers: 9, agents: 9 }), { maxWorkers: 3, maxReviewers: 2, maxAgents: 4, maxStartsPerDay: null });
  assert.deepEqual(limitsInForce(project, null), { maxWorkers: 3, maxReviewers: 2, maxAgents: 4, maxStartsPerDay: null });
});

test('a machine limit on workers holds starts to it; a larger one changes nothing', () => {
  const issues = [task(1, 'ready'), task(2, 'ready'), task(3, 'ready')];
  const tight = plan(snap({ issues, machine: { limits: { workers: 1 } } }), cfg({ maxWorkers: 3 }));
  assert.deepEqual(kinds(tight), ['start:1']);
  assert.equal(tight.running.maxWorkers, 1);
  assert.deepEqual(tight.limits.tightenedHere, ['maxWorkers']);
  const loose = plan(snap({ issues, machine: { limits: { workers: 10 } } }), cfg({ maxWorkers: 2 }));
  assert.deepEqual(kinds(loose), ['start:1', 'start:2']);
  assert.equal(loose.running.maxWorkers, 2);
  assert.deepEqual(loose.limits.tightenedHere, []);
});

test('a machine limit on reviewers holds reviews to it; a larger one changes nothing', () => {
  const issues = [task(1, 'in-review'), task(2, 'in-review'), task(3, 'in-review')];
  const prs = [pr(10, 1), pr(11, 2), pr(12, 3)];
  assert.deepEqual(kinds(plan(snap({ issues, prs, machine: { limits: { reviewers: 1 } } }), cfg({ maxReviewers: 2 }))), ['review:1']);
  assert.deepEqual(kinds(plan(snap({ issues, prs, machine: { limits: { reviewers: 5 } } }), cfg({ maxReviewers: 2 }))), ['review:1', 'review:2']);
});

test('a machine limit on agents in total holds new agents to it, also where the project sets none; a larger one changes nothing', () => {
  const none = plan(snap({ ...busy(), machine: { limits: { agents: 4 } } }), cfg(roomy));
  assert.deepEqual(kinds(none), ['after-merge:']);
  assert.equal(none.running.maxAgents, 4);
  assert.match(none.notes.join(' '), /limit of 4 agents at once \(3 running\)/);
  const smaller = plan(snap({ ...busy(), machine: { limits: { agents: 4 } } }), cfg({ ...roomy, maxAgents: 5 }));
  assert.deepEqual(kinds(smaller), ['after-merge:']);
  const larger = plan(snap({ ...busy(), machine: { limits: { agents: 9 } } }), cfg({ ...roomy, maxAgents: 4 }));
  assert.deepEqual(kinds(larger), ['after-merge:']);
  assert.equal(larger.running.maxAgents, 4);
});

// Something of every kind to do: a task to start, a review, a rework, after-merge steps, and an approved pull request.
function everything() {
  const issues = [task(1, 'ready'), task(2, 'in-review'), task(3, 'in-review'), task(4, 'in-review')];
  const prs = [
    pr(20, 2),
    pr(21, 3, { review: { state: 'FAILURE', at: ago(1) }, verdicts: [{ result: 'reject' }] }),
    pr(22, 4, { review: { state: 'SUCCESS', at: ago(1) } }),
  ];
  return { issues, prs, runs: { 3: [{ role: 'worker', thread: 'T3', at: ago(60) }] }, afterMerge: am('queued') };
}

test('paused: no agent starts, the approved pull request still merges, a note says so and the heartbeat rests', () => {
  assert.deepEqual(kinds(plan(snap(everything()), cfg())), ['merge:4', 'rework:3', 'review:2', 'after-merge:', 'start:1']);
  const p = plan(snap({ ...everything(), machine: { paused: { at: ago(30), reason: 'memory is short today' } } }), cfg());
  assert.deepEqual(kinds(p), ['merge:4']);
  for (const kind of ['start', 'review', 'rework', 'after-merge']) assert.equal(p.actions.some((a) => a.do === kind), false, kind);
  assert.equal(p.heartbeat, 'pause');
  assert.match(p.notes.join(' '), /paused on this machine since 2026-01-01 11:30 UTC \(memory is short today\)/);
  assert.equal(p.paused.reason, 'memory is short today');
});

test('paused with nothing to merge plans nothing that starts an agent', () => {
  const p = plan(snap({ issues: [task(1, 'ready'), task(2, 'ready')], machine: { paused: { at: ago(1), reason: null } } }), cfg());
  assert.deepEqual(p.actions, []);
  assert.equal(p.heartbeat, 'pause');
  assert.match(p.notes.join(' '), /paused/);
});

test('at the daily cap no task starts and a note names when the next may; a review is still planned', () => {
  const issues = [task(1, 'ready'), task(2, 'ready'), task(3, 'in-review')];
  const machine = { starts: [ago(600), ago(60)] };
  const p = plan(snap({ issues, prs: [pr(10, 3)], machine }), cfg({ maxStartsPerDay: 2 }));
  assert.deepEqual(kinds(p), ['review:3']);
  // The older of the two starts was 10 hours ago, so a start is free again 14 hours from now.
  assert.equal(p.limits.nextStartAt, '2026-01-02T02:00:00.000Z');
  assert.match(p.notes.join(' '), /daily cap of 2 started tasks \(2 in the last 24 hours\): #1, #2; the next may start at 2026-01-02 02:00 UTC/);
  assert.equal(p.running.startsLast24h, 2);
  assert.equal(p.heartbeat, 'run');
});

test('the daily cap also holds when it was set on this machine only', () => {
  const p = plan(snap({ issues: [task(1, 'ready')], machine: { limits: { startsPerDay: 2 }, starts: [ago(600), ago(60)] } }), cfg());
  assert.deepEqual(p.actions, []);
  assert.equal(p.limits.atDailyCap, true);
  assert.deepEqual(p.limits.tightenedHere, ['maxStartsPerDay']);
  // Nothing else would wake the engine when the cap frees a start.
  assert.equal(p.heartbeat, 'run');
});

test('a start older than 24 hours does not count against the daily cap', () => {
  const issues = [task(1, 'ready'), task(2, 'ready')];
  const p = plan(snap({ issues, machine: { starts: [ago(25 * 60), ago(60)] } }), cfg({ maxStartsPerDay: 2 }));
  assert.deepEqual(kinds(p), ['start:1']);
  assert.equal(p.limits.atDailyCap, false);
  assert.match(p.notes.join(' '), /daily cap of 2 started tasks \(1 in the last 24 hours\): #2/);
});

test('a daily cap of 0 starts no task, names no time for the next, and holds nothing else', () => {
  const issues = [task(1, 'ready'), task(4, 'in-review')];
  const prs = [pr(22, 4, { review: { state: 'SUCCESS', at: ago(1) } })];
  const p = plan(snap({ issues, prs }), cfg({ maxStartsPerDay: 0 }));
  assert.deepEqual(kinds(p), ['merge:4']);
  assert.equal(p.limits.nextStartAt, null);
  assert.equal(p.limits.atDailyCap, true);
  assert.match(p.notes.join(' '), /daily cap of 0 started tasks \(0 in the last 24 hours\): #1;/);
  // Starts from before the cap was set free no place either, and an empty board plans as well.
  assert.equal(plan(snap({ issues, machine: { starts: [ago(60)] } }), cfg({ maxStartsPerDay: 0 })).limits.nextStartAt, null);
  assert.deepEqual(plan(snap(), cfg({ maxStartsPerDay: 0 })).actions, []);
});

test('a rework is not held by the daily cap', () => {
  const issues = [task(1, 'ready'), task(3, 'in-review')];
  const prs = [pr(10, 3, { review: { state: 'FAILURE', at: ago(1) }, verdicts: [{ result: 'reject' }] })];
  const p = plan(snap({ issues, prs, runs: { 3: [{ role: 'worker', thread: 'T3', at: ago(60) }] }, machine: { starts: [ago(5)] } }), cfg({ maxStartsPerDay: 1 }));
  assert.deepEqual(kinds(p), ['rework:3']);
});

// ---- one limit on agents across all projects on this machine -------------------------------------------------------

// This project runs one worker; two tasks are ready and pull request 14 waits for a reviewer.
const HERE = 'someone/here';
function oneRunning() {
  const issues = [task(1, 'in-progress'), task(2, 'ready'), task(3, 'ready'), task(4, 'in-review')];
  return { issues, prs: [pr(14, 4)], runs: { 1: [{ role: 'worker', at: ago(5) }] } };
}
// Counts other projects' engines wrote, as lib/state.mjs reads them.
const counted = (repo, agents, minutes = 5) => ({ repo, running: { agents, at: ago(minutes) } });
const onMachine = (maxAgents, others) => ({ ...snap({ ...oneRunning(), machine: { maxAgents, others } }), repo: HERE });

test('the machine is full: with a limit of 4, others running 3 and this project 1, nothing new starts and a note says why', () => {
  const p = plan(onMachine(4, [counted('someone/a', 2), counted('someone/b', 1)]), cfg(roomy));
  assert.deepEqual(p.actions, []);
  assert.equal(p.running.otherProjectsAgents, 3);
  assert.equal(p.running.machineMaxAgents, 4);
  assert.match(p.notes.join(' '), /this machine's limit of 4 agents across all its projects \(3 running in other projects, 1 here\): review of #14, task #2, task #3\./);
  // Nothing else wakes this engine when the other projects' agents finish.
  assert.equal(p.heartbeat, 'run');
});

test('with others running 2, exactly one new agent is planned, and the agents it starts are counted', () => {
  const p = plan(onMachine(4, [counted('someone/a', 2)]), cfg(roomy));
  assert.deepEqual(kinds(p), ['review:4']);
  assert.equal(p.running.starting, 1);
  assert.match(p.notes.join(' '), /\(2 running in other projects, 1 here\): task #2, task #3\./);
});

test('a merge is never held back by the machine\'s limit', () => {
  const s = onMachine(4, [counted('someone/a', 3)]);
  s.issues.push(task(5, 'in-review'));
  s.prs.push(pr(15, 5, { review: { state: 'SUCCESS', at: ago(1) } }));
  const p = plan(s, cfg(roomy));
  assert.deepEqual(kinds(p), ['merge:5']);
  // Even with the other projects over the limit on their own.
  s.machine.others = [counted('someone/a', 9)];
  assert.deepEqual(kinds(plan(s, cfg(roomy))), ['merge:5']);
});

test('the project\'s own limits still apply under a roomier machine limit', () => {
  const p = plan(onMachine(10, [counted('someone/a', 2)]), cfg({ ...roomy, maxAgents: 2 }));
  assert.deepEqual(kinds(p), ['review:4']);
  assert.match(p.notes.join(' '), /limit of 2 agents at once \(1 running\): task #2, task #3\./);
  assert.equal(p.notes.some((n) => n.includes('across all its projects')), false);
});

test('without a machine limit the other projects\' counts change nothing', () => {
  const p = plan(onMachine(null, [counted('someone/a', 50)]), cfg(roomy));
  assert.deepEqual(kinds(p), ['review:4', 'start:2', 'start:3']);
  assert.equal(p.running.machineMaxAgents, null);
  assert.equal(p.running.starting, 3);
});

test('a count older than three heartbeats is ignored and mentioned; this project\'s own record is left out', () => {
  const others = [counted('someone/a', 1), counted('someone/gone', 3, 200), counted(HERE, 7)];
  const p = plan(onMachine(4, others), cfg(roomy));
  assert.equal(p.running.otherProjectsAgents, 1);
  // Room for two: 4, less 1 elsewhere and 1 here.
  assert.deepEqual(kinds(p), ['review:4', 'start:2']);
  assert.match(p.notes.join(' '), /1 other project\(s\) on this machine last counted agents longer ago than three of their heartbeats \(3 at 2026-01-01 08:40 UTC\)\. Their engines are not ticking, so those counts were ignored/);
  // The note does not name the other project: it can be read in a public one.
  assert.equal(p.notes.some((n) => n.includes('someone/gone')), false);
});

test('reading the other projects\' counts: a missing count is skipped, an old or unreadable time is stale unless the count is zero', () => {
  const now = Date.parse(NOW);
  const records = [
    counted('someone/a', 2, 10),
    counted('someone/b', 1, 90),
    counted('someone/old', 4, 91),
    counted('someone/idle', 0, 600),
    { repo: 'someone/never', running: null },
    { repo: 'someone/broken', running: { agents: 2, at: 'not a time' } },
    counted(HERE, 3),
  ];
  const r = othersRunning(records, HERE, now);
  assert.equal(r.agents, 3);
  assert.deepEqual(r.counted.map((x) => x.repo), ['someone/a', 'someone/b', 'someone/idle']);
  assert.deepEqual(r.stale.map((x) => x.repo), ['someone/old', 'someone/broken']);
  // Asked by no project, every count is included.
  assert.equal(othersRunning(records, null, now).agents, 6);
  assert.deepEqual(othersRunning(undefined, HERE, now), { agents: 0, counted: [], stale: [] });
});

test('a count is stale after three of its project\'s heartbeats, never sooner than 30 minutes; a fresh one is counted', () => {
  const now = Date.parse(NOW);
  const beat = (repo, agents, minutes, heartbeatMinutes) => ({ repo, running: { agents, at: ago(minutes), heartbeatMinutes } });
  assert.equal(staleAfterMinutes(30), 90);
  assert.equal(staleAfterMinutes(60), 180);
  assert.equal(staleAfterMinutes(5), 30);
  // A count written before the heartbeat was recorded with it is judged by the default heartbeat.
  assert.equal(staleAfterMinutes(undefined), 3 * DEFAULT_CONFIG.heartbeatMinutes);
  const records = [
    beat('someone/fresh', 1, 5, 30),
    beat('someone/slow', 2, 170, 60),
    beat('someone/slow-dead', 2, 181, 60),
    beat('someone/fast', 1, 29, 5),
    beat('someone/fast-dead', 1, 31, 5),
    // A trial run on a test repository: it wrote a count once and will never tick again.
    beat('someone/trial', 1, 95, 30),
  ];
  const r = othersRunning(records, HERE, now);
  assert.deepEqual(r.counted.map((x) => x.repo), ['someone/fresh', 'someone/slow', 'someone/fast']);
  assert.deepEqual(r.stale.map((x) => x.repo), ['someone/slow-dead', 'someone/fast-dead', 'someone/trial']);
  assert.equal(r.agents, 4);

  // In a plan: the trial's count is ignored with a note, the fresh one takes room.
  const p = plan(onMachine(3, [beat('someone/fresh', 1, 5, 30), beat('someone/trial', 1, 95, 30)]), cfg(roomy));
  assert.equal(p.running.otherProjectsAgents, 1);
  assert.deepEqual(kinds(p), ['review:4']);
  assert.match(p.notes.join(' '), /1 other project\(s\) on this machine last counted agents longer ago than three of their heartbeats \(1 at 2026-01-01 10:25 UTC\)/);
});

// Recurring chores, as lib/snapshot.mjs reads them: what .crew/chores.json holds, and the tasks that carry a key.
const DAY_MS = 24 * 60 * 60_000;
const chore = (key, everyMs = 7 * DAY_MS) => ({ key, every: '7d', everyMs, title: `chore ${key}`, body: '', area: null });
const filed = (key, minutesAgo, open = false) => ({ key, number: 100 + minutesAgo, open, createdAt: ago(minutesAgo) });
const withChores = (chores, rows = [], problems = []) => ({ ...snap(), chores: { chores, problems, filed: rows } });
const choreKeys = (p) => p.actions.filter((a) => a.do === 'chore').map((a) => a.key);

test('a chore that was never filed is due', () => {
  const p = plan(withChores([chore('docs')]), cfg());
  assert.deepEqual(p.actions.filter((a) => a.do === 'chore'), [{ do: 'chore', key: 'docs', title: 'chore docs' }]);
  assert.equal(choreDue(chore('docs'), [], Date.parse(NOW)), true);
});

test('a chore with an open task is not due, however old that task is', () => {
  assert.deepEqual(choreKeys(plan(withChores([chore('docs')], [filed('docs', 30 * 24 * 60, true)]), cfg())), []);
});

test('a chore whose last task closed but was filed less than `every` ago is not due', () => {
  assert.deepEqual(choreKeys(plan(withChores([chore('docs')], [filed('docs', 6 * 24 * 60)]), cfg())), []);
});

test('a chore whose last task was filed `every` ago or longer is due', () => {
  assert.deepEqual(choreKeys(plan(withChores([chore('docs')], [filed('docs', 7 * 24 * 60)]), cfg())), ['docs']);
  assert.deepEqual(choreKeys(plan(withChores([chore('docs')], [filed('docs', 8 * 24 * 60)]), cfg())), ['docs']);
});

test('a chore is measured from the newest task that carries its key', () => {
  assert.deepEqual(choreKeys(plan(withChores([chore('docs')], [filed('docs', 20 * 24 * 60), filed('docs', 60)]), cfg())), []);
});

test('two chores are independent of each other', () => {
  const chores = [chore('docs'), chore('build', DAY_MS)];
  // docs was filed yesterday (not due on a week), build two days ago (due on a day).
  assert.deepEqual(choreKeys(plan(withChores(chores, [filed('docs', 24 * 60), filed('build', 2 * 24 * 60)]), cfg())), ['build']);
  // An open task for one holds back only that one.
  assert.deepEqual(choreKeys(plan(withChores(chores, [filed('build', 5, true)]), cfg())), ['docs']);
});

test('filing a chore starts no agent, so limits and a pause do not hold it back', () => {
  const p = plan({ ...withChores([chore('docs')]), machine: { paused: { at: ago(10), reason: null } } }, cfg({ maxAgents: 0 }));
  assert.deepEqual(choreKeys(p), ['docs']);
});

test('a project with chores keeps its heartbeat on, since nothing else wakes the engine when one falls due', () => {
  assert.equal(plan(withChores([chore('docs')], [filed('docs', 60)]), cfg()).heartbeat, 'run');
  assert.equal(plan(withChores([]), cfg()).heartbeat, 'pause');
});

test('what is wrong with the chores file is in the notes and does not stop the tick', () => {
  const p = plan({ ...withChores([chore('docs')], [], ['Chore "tidy" in .crew/chores.json is not filed: it has no "title".']), issues: [task(1, 'ready')] }, cfg());
  assert.deepEqual(kinds(p), ['start:1', 'chore:']);
  assert.match(p.notes.join(' '), /Chore "tidy" .* is not filed/);
});

// ---- several tasks in one pull request ---------------------------------------------------------------------------

test('a ready task with "Together with" starts as one action that carries the tasks it names', () => {
  const issues = [task(12, 'ready', { together: [13, 14] }), task(13, 'ready'), task(14, 'ready'), task(15, 'ready')];
  const p = plan(snap({ issues }), cfg({ maxWorkers: 3 }));
  assert.deepEqual(p.actions.filter((a) => a.do === 'start'), [
    { do: 'start', issue: 12, title: 'task 12', also: [13, 14] },
    { do: 'start', issue: 15, title: 'task 15' },
  ]);
  // A group is one worker and one start, and all its tasks leave the queue.
  assert.equal(p.queue.startable, 0);
});

test('a task named in "Together with" starts with the task that names it, even when it would come first', () => {
  const issues = [task(12, 'ready', { together: [13] }), task(13, 'ready', { priority: true })];
  const p = plan(snap({ issues }), cfg({ maxWorkers: 1 }));
  assert.deepEqual(p.actions, [{ do: 'start', issue: 12, title: 'task 12', also: [13] }]);
});

test('a named task that is not ready is left out of the group with a note', () => {
  const issues = [task(12, 'ready', { together: [13, 15, 16] }), task(13, 'draft'), task(15, 'ready'), task(16, 'blocked')];
  const p = plan(snap({ issues }), cfg({ maxWorkers: 1 }));
  assert.deepEqual(p.actions, [{ do: 'start', issue: 12, title: 'task 12', also: [15] }]);
  const notes = p.notes.join('\n');
  assert.match(notes, /Task #12 names #13 in "Together with", but it is draft; #12 starts without it\./);
  assert.match(notes, /#16 .* but it is blocked/);
  const missing = plan(snap({ issues: [task(12, 'ready', { together: [99] })] }), cfg());
  assert.deepEqual(missing.actions, [{ do: 'start', issue: 12, title: 'task 12' }]);
  assert.match(missing.notes.join(' '), /#99 .* it is not an open task/);
});

test('a group waits as a whole while any of its tasks would work in a busy area', () => {
  const issues = [task(1, 'in-progress', { area: ['api'] }), task(12, 'ready', { together: [13], area: ['web'] }), task(13, 'ready', { area: ['api'] })];
  const p = plan(snap({ issues, runs: { 1: [{ role: 'worker', at: ago(5) }] } }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.match(p.notes.join(' '), /same area: #12/);
});

test('tasks covered by an open pull request are never started, and hold their areas', () => {
  // #13 still says ready: a pull request closing it was opened by hand. It counts as in review all the same.
  const issues = [task(12, 'in-review', { area: ['api'] }), task(13, 'ready', { area: ['web'] }), task(14, 'ready', { area: ['web'] }), task(15, 'ready', { together: [13] })];
  const p = plan(snap({ issues, prs: [pr(20, 12, { issues: [12, 13], review: { state: 'PENDING', at: ago(5) } })] }), cfg());
  assert.deepEqual(kinds(p), ['start:15']);
  assert.match(p.notes.join(' '), /same area: #14/);
  assert.match(p.notes.join(' '), /names #13 in "Together with", but pull request #20 covers it/);
});

test('the tasks of a group are one worker, and only its lead is ever checked', () => {
  const issues = [task(12, 'in-progress'), task(13, 'in-progress', { updatedAt: ago(500) }), task(14, 'ready')];
  const runs = { 12: [{ role: 'worker', also: [13], ref: 'R', at: ago(500) }] };
  const p = plan(snap({ issues, runs }), cfg({ maxWorkers: 2 }));
  assert.equal(p.running.workers, 1);
  assert.deepEqual(p.actions, [
    { do: 'start', issue: 14, title: 'task 14' },
    { do: 'check', role: 'worker', issue: 12, title: 'task 12', also: [13], ref: 'R', ageMinutes: 500 },
  ]);
});

const group = (over = {}) => pr(20, 12, { issues: [12, 13, 14], ...over });
const inReview = () => [task(12, 'in-review'), task(13, 'in-review'), task(14, 'in-review')];

test('a review and a merge of a pull request that covers several tasks name every one of them', () => {
  const review = plan(snap({ issues: inReview(), prs: [group()] }), cfg());
  assert.deepEqual(review.actions, [{ do: 'review', pr: 20, issue: 12, title: 'task 12', also: [13, 14], sha: 'sha20', round: 1 }]);
  const merge = plan(snap({ issues: inReview(), prs: [group({ review: { state: 'SUCCESS', at: ago(1) } })] }), cfg());
  assert.deepEqual(merge.actions, [{ do: 'merge', pr: 20, issue: 12, title: 'task 12', also: [13, 14] }]);
});

test('a rework of a pull request that covers several tasks names every one of them', () => {
  const runs = { 12: [{ role: 'worker', also: [13, 14], thread: 'T1', at: ago(60) }] };
  const p = plan(snap({ issues: inReview(), runs, prs: [group({ review: { state: 'FAILURE', at: ago(1) }, verdicts: [{ result: 'reject' }] })] }), cfg());
  assert.deepEqual(p.actions, [{ do: 'rework', pr: 20, issue: 12, title: 'task 12', also: [13, 14], reason: 'review', round: 1, thread: 'T1', sha: 'sha20' }]);
  // While the lead is reworked, the others stay in review and count as no worker.
  const busy = plan(snap({ issues: [task(12, 'in-progress'), task(13, 'in-review'), task(14, 'in-review')], runs: { 12: [...runs[12], { role: 'rework', sha: 'sha20', thread: 'T1', at: ago(5) }] }, prs: [group({ review: { state: 'FAILURE', at: ago(6) }, verdicts: [{ result: 'reject' }] })] }), cfg());
  assert.deepEqual(kinds(busy), []);
  assert.equal(busy.running.workers, 1);
});

test('an escalation of a pull request that covers several tasks names every one of them', () => {
  const verdicts = [{ result: 'reject' }, { result: 'reject' }, { result: 'reject' }];
  const p = plan(snap({ issues: inReview(), prs: [group({ review: { state: 'FAILURE', at: ago(1) }, verdicts })] }), cfg({ maxReviewRounds: 3 }));
  assert.deepEqual(p.actions, [{ do: 'escalate', pr: 20, issue: 12, title: 'task 12', also: [13, 14], reason: 'Pull request #20 was sent back 3 times and still does not pass review.' }]);
});

test('when the pull request of a group is closed, one release names every task of the group', () => {
  const runs = { 12: [{ role: 'worker', also: [13, 14], at: ago(60) }] };
  const p = plan(snap({ issues: inReview(), runs }), cfg());
  assert.deepEqual(p.actions, [{ do: 'release', issue: 12, title: 'task 12', also: [13, 14], reason: 'Its pull request was closed without merging.' }]);
});

test('a task whose group has merged is left alone, holds no place and no area, and the board says what to do', () => {
  const groups = { 13: { lead: 12, at: ago(60) }, 14: { lead: 12, at: ago(60) } };
  const left = [task(13, 'in-review', { area: ['api'] }), task(14, 'in-progress')];
  const at = (over = {}, issues = left) => plan({ ...snap({ issues, ...over }), groups, groupPrs: { 12: [{ number: 20, mergedAt: ago(5) }] }, ...over }, cfg({ maxWorkers: 1 }));
  const p = at();
  assert.deepEqual([p.actions, p.running.workers], [[], 0]);
  for (const n of [13, 14]) assert.match(p.notes.join('\n'), new RegExp(`Task #${n} is still open, but pull request #20 of its group has merged.*gh issue close ${n} --reason completed.*crew cancel ${n}`));
  assert.deepEqual(kinds(at({}, [...left, task(15, 'ready', { area: ['api'] })])), ['start:15']);
  // The first task too, where the merged pull request named none.
  const whole = plan({ ...snap({ issues: inReview(), runs: { 12: [{ role: 'worker', also: [13, 14], at: ago(60) }] } }), groups: { ...groups, 12: { lead: 12, at: ago(60) } }, groupPrs: { 12: [{ number: 20, mergedAt: ago(5) }] } }, cfg());
  assert.deepEqual(whole.actions, []);
  // Cancelled, they are put back.
  assert.deepEqual(kinds(at({ requests: { 13: { cancel: [{ at: ago(1) }] } } })), ['stop:13']);
});

test('a group none of whose pull requests merged since it was claimed goes back to ready', () => {
  const groups = { 13: { lead: 12, at: ago(60) }, 14: { lead: 12, at: ago(60) } };
  const issues = [task(13, 'in-review'), task(14, 'in-review')];
  for (const groupPrs of [{}, { 12: [] }, { 12: [{ number: 9, mergedAt: ago(90) }] }]) {
    const p = plan({ ...snap({ issues }), groups, groupPrs }, cfg());
    assert.deepEqual(p.actions.filter((a) => a.do === 'release').map((a) => [a.issue, a.reason]), [13, 14].map((n) => [n, 'Its pull request was closed without merging.']), JSON.stringify(groupPrs));
  }
});

test('a task closed by two open pull requests counts with the first', () => {
  const issues = [task(12, 'in-review'), task(13, 'in-review'), task(14, 'in-review')];
  const p = plan(snap({ issues, prs: [pr(20, 12, { issues: [12, 13] }), pr(21, 14, { issues: [14, 13] })] }), cfg());
  assert.deepEqual(p.actions, [
    { do: 'review', pr: 20, issue: 12, title: 'task 12', also: [13], sha: 'sha20', round: 1 },
    { do: 'review', pr: 21, issue: 14, title: 'task 14', sha: 'sha21', round: 1 },
  ]);
  assert.match(p.notes.join(' '), /Task #13 is closed by two open pull requests \(#20 and #21\)/);
});

// The groups of a plan's start actions, the first task first.
const groupsStarted = (p) => p.actions.filter((a) => a.do === 'start').map((a) => [a.issue, ...(a.also ?? [])]);

test('a chain can be one group: it starts as one, in an order that respects its dependencies', () => {
  const chain = (over = {}) => [task(12, 'ready', { together: [14, 13], ...over }), task(13, 'ready', { deps: [12] }), task(14, 'ready', { deps: [13] })];
  const p = plan(snap({ issues: chain() }), cfg({ maxWorkers: 3 }));
  assert.deepEqual(p.actions, [{ do: 'start', issue: 12, title: 'task 12', also: [13, 14] }]);
  assert.deepEqual([p.queue.startable, p.queue.waitingOnDependencies, p.stock.now], [0, 0, 1]);
  assert.deepEqual(p.groups, [{ tasks: [12, 13, 14], on: [] }]);
  // Named by its last task, it is started as that one, and the others keep their order.
  const last = [task(12, 'ready'), task(13, 'ready', { deps: [12] }), task(14, 'ready', { deps: [13], together: [13, 12] })];
  assert.deepEqual(groupsStarted(plan(snap({ issues: last }), cfg({ maxWorkers: 3 }))), [[14, 12, 13]]);
  // Each naming only the next is the same group, whichever would start first.
  const linked = [task(12, 'ready', { together: [13] }), task(13, 'ready', { deps: [12], together: [14], priority: true }), task(14, 'ready', { deps: [13] })];
  assert.deepEqual(groupsStarted(plan(snap({ issues: linked }), cfg({ maxWorkers: 3 }))), [[12, 13, 14]]);
});

test('a group waits as a whole for a dependency outside it, and none of its tasks starts alone', () => {
  const issues = [task(12, 'ready', { together: [13, 14] }), task(13, 'ready', { deps: [12, 9] }), task(14, 'ready', { deps: [13], priority: true }), task(20, 'ready')];
  const p = plan(snap({ issues: [...issues, question(9, true)] }), cfg({ maxWorkers: 5 }));
  assert.deepEqual(groupsStarted(p), [[20]]);
  assert.deepEqual([p.queue.waitingOnDependencies, p.stock.now], [3, 1]);
  assert.deepEqual(p.groups, [{ tasks: [12, 13, 14], on: [9] }]);
  assert.deepEqual(p.couldStart, [20]);
  assert.deepEqual(groupsStarted(plan(snap({ issues, closed: [9] }), cfg({ maxWorkers: 5 }))), [[12, 13, 14], [20]]);
  // A draft is no part of the group, so a task that needs it holds the others.
  const draft = [task(12, 'ready', { together: [13, 14] }), task(13, 'draft'), task(14, 'ready', { deps: [13] })];
  assert.deepEqual(groupsStarted(plan(snap({ issues: draft }), cfg())), []);
  // Work under way that it waits for is what joins the stock once merged, as one.
  const under = plan(snap({ issues: [task(9, 'in-review'), ...issues.slice(0, 3)], prs: [pr(10, 9)] }), cfg());
  assert.deepEqual([under.stock.now, under.stock.afterMerges], [0, 1]);
});

test('a group whose tasks name each other in a circle is reported, and does not hang the plan', () => {
  const byName = plan(snap({ issues: [task(12, 'ready', { together: [13] }), task(13, 'ready', { together: [14] }), task(14, 'ready', { together: [12] })] }), cfg());
  assert.deepEqual(groupsStarted(byName), [[12, 13, 14]]);
  assert.match(byName.notes.join('\n'), /Tasks #12, #13, #14 name each other in a circle in "Together with"\. They count as one group, led by #12/);
  const byNeed = plan(snap({ issues: [task(12, 'ready', { together: [13, 14], deps: [14] }), task(13, 'ready', { deps: [12] }), task(14, 'ready', { deps: [13] })] }), cfg());
  assert.deepEqual(byNeed.actions.map((a) => [a.issue, [...a.also].sort()]), [[12, [13, 14]]]);
  assert.match(byNeed.notes.join('\n'), /Tasks #12, #13, #14, which are done together, depend on each other in a circle/);
  const fine = plan(snap({ issues: [task(12, 'ready', { together: [13] }), task(13, 'ready', { deps: [12] })] }), cfg());
  assert.doesNotMatch(fine.notes.join('\n'), /circle/);
});

test('a group that waits for work which waits for one of its own tasks is reported: neither could ever start', () => {
  const issues = [task(12, 'ready', { together: [14] }), task(13, 'ready', { deps: [12] }), task(14, 'ready', { deps: [13] })];
  const p = plan(snap({ issues }), cfg());
  assert.deepEqual(groupsStarted(p), []);
  assert.match(p.notes.join('\n'), /Tasks #12, #14 are done together and wait for #13, which itself waits for one of them, so none can ever start\. Put #13 in the group too/);
});

test('a group whose tries are used up is given up as one, and none of its tasks starts alone', () => {
  const chain = [task(12, 'ready', { together: [13, 14] }), task(13, 'ready', { deps: [12] }), task(14, 'ready', { deps: [13] })];
  const loose = [task(12, 'ready', { together: [13, 14] }), task(13, 'ready'), task(14, 'ready')];
  const board = (issues, releases, over = {}) => ({ ...snap({ issues, ...over }), releases });
  for (const issues of [chain, loose]) {
    const p = plan(board(issues, { 12: 3, 13: 3, 14: 3 }), cfg({ maxAttempts: 3, minStock: 0 }));
    assert.deepEqual(p.actions, [{ do: 'escalate', issue: 12, title: 'task 12', also: [13, 14], reason: '3 workers started tasks #12, #13, #14 together and none finished them.' }]);
    // Its tries counted anew, it starts as the group it was.
    assert.deepEqual(groupsStarted(plan(board(issues, {}), cfg())), [[12, 13, 14]]);
    // Only some have used up theirs, whichever: the others go with them. The one named first is blocked last, so an
    // escalation that was cut off is planned again.
    for (const n of [12, 13, 14]) {
      const some = plan(board(issues, { 12: 1, 13: 1, 14: 1, [n]: 3 }), cfg({ maxAttempts: 3, minStock: 0 }));
      const rest = [12, 13, 14].filter((m) => m !== n);
      assert.deepEqual(some.actions, [{ do: 'escalate', issue: n, title: `task ${n}`, also: rest, reason: `3 workers started task #${n} and none finished it. #${rest.join(', #')} are done together with it.` }]);
    }
  }
  // Also while the line is stopped, when only one of them may start.
  const urgent = [task(12, 'ready', { together: [13] }), task(13, 'ready', { priority: true })];
  const p = plan(board(urgent, { 12: 3, 13: 1 }, { afterMerge: broken() }), cfg({ maxAttempts: 3 }));
  assert.deepEqual([groupsStarted(p), p.actions.filter((a) => a.do === 'escalate').map((a) => [a.issue, a.also])], [[], [[12, [13]]]]);
});

test('a stopped line does not break up a group that waits: none of its tasks starts by itself', () => {
  const takes = [{ name: 'migration', count: 1 }];
  const urgent = { priority: true };
  const boards = [
    [task(12, 'ready', { ...urgent, together: [13] }), task(13, 'ready', { deps: [12, 9] })],
    [task(12, 'ready', { together: [13], deps: [9] }), task(13, 'ready', urgent)],
    // The same for numbers that cannot be handed out.
    [task(12, 'ready', { ...urgent, together: [13] }), task(13, 'ready', { takes })],
  ];
  for (const [i, tasks] of boards.entries()) {
    for (const afterMerge of [null, broken()]) {
      const p = plan(snap({ issues: [...tasks, question(9, true)], afterMerge }), cfg({ minStock: 0 }));
      assert.deepEqual(groupsStarted(p), [], `board ${i}`);
      // The board shows them as the one group they are.
      assert.deepEqual(p.groups, [{ tasks: [12, 13], on: i < 2 ? [9] : [] }]);
    }
  }
  // Once what it waited for is there, the line holds only the task that is not urgent, as in any group.
  const there = plan(snap({ issues: boards[0], closed: [9], afterMerge: broken() }), cfg({ minStock: 0 }));
  assert.deepEqual(groupsStarted(there), [[12]]);
});

test('a group whose tasks take numbers starts as one, and waits as a whole while one cannot be handed out', () => {
  const takes = [{ name: 'migration', count: 1 }];
  const issues = [task(12, 'ready', { together: [13, 14] }), task(13, 'ready', { takes }), task(14, 'ready'), task(15, 'ready', { takes, together: [16] }), task(16, 'ready', { takes })];
  const p = plan({ ...snap({ issues }), counters: { migration: 7 } }, cfg({ maxWorkers: 3 }));
  assert.deepEqual(groupsStarted(p), [[12, 13, 14], [15, 16]]);
  const none = plan(snap({ issues }), cfg({ maxWorkers: 3 }));
  assert.deepEqual(groupsStarted(none), []);
  assert.match(none.notes.join('\n'), /Tasks #12, #13, #14, which are done together, wait: the numbers for them cannot be handed out\. .*"migration", which has no counter/);
  // What the first task was given in an earlier try is what the whole group has.
  const again = snap({ issues: issues.slice(0, 3), runs: { 12: [{ role: 'worker', at: ago(90), numbers: { migration: [7] } }] } });
  assert.deepEqual(groupsStarted(plan(again, cfg())), [[12, 13, 14]]);
});

// ---- the manager's requests: stopping and redirecting work under way ----------------------------------------------

// The requests on one task, as lib/model.mjs reads them from its comments.
const requests = (over = {}) => ({ cancel: [], stopped: [], steer: [], steered: [], ...over });
const working = { 1: [{ role: 'worker', ref: 'task-w', thread: 'T-w', at: ago(30) }] };

test('a cancel request newer than the last run gives one stop action with the worker’s task id', () => {
  const p = plan(snap({ issues: [task(1, 'in-progress')], runs: working, requests: { 1: requests({ cancel: [{ at: ago(5), reason: 'not wanted', draft: false }] }) } }), cfg());
  assert.deepEqual(p.actions, [{ do: 'stop', issue: 1, title: 'task 1', refs: ['task-w'], threads: ['T-w'], pr: null, draft: false, reason: 'not wanted' }]);
});

test('a stop names the reviewer too while a review is in progress, and the pull request', () => {
  const issues = [task(1, 'in-review')];
  const prs = [pr(10, 1, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [{ role: 'reviewer', ref: 'task-r', sha: 'sha10', at: ago(5) }] })];
  const p = plan(snap({ issues, prs, runs: working, requests: { 1: requests({ cancel: [{ at: ago(2), reason: 'goal changed', draft: true }] }) } }), cfg());
  assert.deepEqual(p.actions, [{ do: 'stop', issue: 1, title: 'task 1', refs: ['task-r'], pr: 10, draft: true, reason: 'goal changed' }]);
  // A worker still on it, on a rework, is named as well.
  const rework = plan(snap({ issues: [task(1, 'in-progress')], prs, runs: { 1: [...working[1], { role: 'rework', ref: 'task-rw', sha: 'sha10', at: ago(10) }] }, requests: { 1: requests({ cancel: [{ at: ago(2) }] }) } }), cfg());
  assert.deepEqual(rework.actions[0].refs, ['task-rw', 'task-r']);
});

test('the program is told of the reservations on a cancelled task that no agent was recorded for', () => {
  const stopOf = (over) => {
    const s = { ...snap({ requests: { 1: requests({ cancel: [{ at: ago(1) }] }) }, ...over }), jobs: over.jobs };
    return forProgram(plan(s, cfg()).actions, s).find((a) => a.do === 'stop').unrecorded;
  };
  const reserved = { role: 'worker', at: ago(5) };
  assert.deepEqual(stopOf({ issues: [task(1, 'in-progress')], runs: { 1: [reserved] } }), [{ role: 'worker', reserved: ago(5) }]);
  assert.equal(stopOf({ issues: [task(1, 'in-progress')], runs: { 1: [reserved, { ...reserved, ref: 'w', thread: 'T', at: ago(4) }] } }), undefined);
  assert.equal(stopOf({ issues: [task(1, 'ready')] }), undefined);
  const review = (reviewRuns, over = {}) => stopOf({ issues: [task(1, 'in-review')], runs: working, prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(5) }, reviewRuns, ...over })] });
  const reviewer = { role: 'reviewer', ref: null, sha: 'sha10', at: ago(5) };
  assert.deepEqual(review([reviewer]), [{ role: 'reviewer', reserved: ago(5) }]);
  assert.equal(review([{ ...reviewer, ref: 'r' }]), undefined);
  // Its status was set and nothing more, or it was given back.
  assert.equal(review([]), undefined);
  assert.equal(review([reviewer], { review: { state: 'ERROR', at: ago(4) } }), undefined);
  const jobs = (run) => ({ 1: { reports: [{ at: ago(20) }], verdicts: [], reviewCleared: [], reviewRuns: [{ role: 'reviewer', ref: null, report: ago(20), at: ago(5), ...run }] } });
  const job = (run) => stopOf({ issues: [{ ...task(1, 'in-review'), job: true }], runs: working, jobs: jobs(run) });
  assert.deepEqual(job({}), [{ role: 'reviewer', reserved: ago(5), job: true }]);
  assert.equal(job({ ref: 'r' }), undefined);
});

test('once a cancel is marked stopped it is not repeated', () => {
  const r = requests({ cancel: [{ at: ago(10), reason: 'x', draft: false }], stopped: [{ at: ago(5) }] });
  const p = plan(snap({ issues: [task(1, 'ready')], requests: { 1: r } }), cfg());
  assert.deepEqual(kinds(p), ['start:1']);
  // A new request after that is honoured again.
  const again = plan(snap({ issues: [task(1, 'in-progress')], runs: working, requests: { 1: { ...r, cancel: [...r.cancel, { at: ago(1) }] } } }), cfg());
  assert.deepEqual(kinds(again), ['stop:1']);
});

test('a task being stopped is not merged, reviewed, checked or started meanwhile', () => {
  const cancel = requests({ cancel: [{ at: ago(1) }] });
  const approved = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'SUCCESS' } })], requests: { 1: cancel } }), cfg());
  assert.deepEqual(kinds(approved), ['stop:1']);
  const unreviewed = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1)], requests: { 1: cancel } }), cfg());
  assert.deepEqual(kinds(unreviewed), ['stop:1']);
  const silent = plan(snap({ issues: [task(1, 'in-progress')], runs: { 1: [{ role: 'worker', ref: 'w', at: ago(500) }] }, requests: { 1: cancel } }), cfg());
  assert.deepEqual(kinds(silent), ['stop:1']);
  const ready = plan(snap({ issues: [task(1, 'ready'), task(2, 'ready')], requests: { 1: cancel } }), cfg());
  assert.deepEqual(kinds(ready), ['stop:1', 'start:2']);
  assert.deepEqual(ready.actions[0].refs, []);
});

test('the reviewer of a cancelled task keeps its place until it is stopped, also one that was only reserved', () => {
  const cancel = requests({ cancel: [{ at: ago(1) }] });
  const under = (run, over, machine = {}) => plan(snap({ issues: [task(1, 'in-review'), task(2, 'ready')], prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [{ role: 'reviewer', sha: 'sha10', at: ago(5), ...run }] })], requests: { 1: cancel }, machine }), cfg(over));
  for (const run of [{ ref: 'r' }, { ref: null }, { ref: 'r', at: ago(5000) }]) {
    for (const [over, machine] of [[{}, { maxAgents: 1 }], [{ maxAgents: 1 }, {}]]) {
      const p = under(run, over, machine);
      assert.deepEqual(kinds(p), ['stop:1']);
      // The count the other projects go by.
      assert.deepEqual([p.running.agents, p.running.counts.reviewers, p.running.starting], [1, 1, 0]);
    }
  }
  assert.deepEqual(kinds(under({ ref: 'r' }, {}, { maxAgents: 2 })), ['stop:1', 'start:2']);
  // Stopped: its pull request is closed, and the place is free.
  const after = plan(snap({ issues: [task(1, 'draft'), task(2, 'ready')], requests: { 1: requests({ ...cancel, stopped: [{ at: ago(0) }] }) }, machine: { maxAgents: 1 } }), cfg());
  assert.deepEqual(kinds(after), ['start:2']);
});

test('stopping and redirecting are not held by a pause', () => {
  const p = plan(snap({ issues: [task(1, 'in-progress')], runs: working, requests: { 1: requests({ cancel: [{ at: ago(1) }] }) }, machine: { paused: { at: ago(60) } } }), cfg());
  assert.deepEqual(kinds(p), ['stop:1']);
});

test('a cancel of the lead of a group stops the group; one of a follower says to cancel the lead', () => {
  const issues = [task(1, 'in-progress'), task(2, 'in-progress')];
  const runs = { 1: [{ role: 'worker', ref: 'w', thread: 'T', also: [2], at: ago(10) }] };
  const lead = plan(snap({ issues, runs, requests: { 1: requests({ cancel: [{ at: ago(1) }] }) } }), cfg());
  assert.deepEqual(lead.actions.map((a) => [a.do, a.issue, a.also]), [['stop', 1, [2]]]);
  const follower = plan(snap({ issues, runs, requests: { 2: requests({ cancel: [{ at: ago(1) }] }) } }), cfg());
  assert.deepEqual(kinds(follower), []);
  assert.match(follower.notes.join(' '), /Task #2 was cancelled, but one worker does it together with #1\. To stop that worker, cancel #1\./);
});

test('a steer request gives steer with the worker’s thread, once', () => {
  const r = requests({ steer: [{ at: ago(2), message: 'Use the existing parser.' }] });
  const p = plan(snap({ issues: [task(1, 'in-progress')], runs: working, requests: { 1: r } }), cfg());
  assert.equal(p.actions.length, 1);
  assert.deepEqual({ ...p.actions[0], message: undefined }, { do: 'steer', issue: 1, title: 'task 1', thread: 'T-w', message: undefined });
  assert.match(p.actions[0].message, /New directions for task #1, from the manager/);
  assert.match(p.actions[0].message, /Use the existing parser\.$/);
  const done = plan(snap({ issues: [task(1, 'in-progress')], runs: working, requests: { 1: { ...r, steered: [{ at: ago(1) }] } } }), cfg());
  assert.deepEqual(kinds(done), []);
});

test('a steer goes to the thread of the worker on the task now, a rework included', () => {
  const runs = { 1: [...working[1], { role: 'rework', thread: 'T-rw', sha: 'sha10', at: ago(10) }] };
  const p = plan(snap({ issues: [task(1, 'in-progress')], prs: [pr(10, 1)], runs, requests: { 1: requests({ steer: [{ at: ago(2), message: 'm' }] }) } }), cfg());
  assert.deepEqual(kinds(p), ['steer:1']);
  assert.equal(p.actions[0].thread, 'T-rw');
});

test('a steer for a task whose worker has finished gives a note instead of an action', () => {
  const r = requests({ steer: [{ at: ago(2), message: 'm' }] });
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(5) } })], runs: working, requests: { 1: r } }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.match(p.notes.join(' '), /Task #1 has new directions, but no worker is on it now \(it is in-review\), so they were not sent\. If the work must change, `crew cancel 1` stops it/);
});

test('a steer waits for its worker’s thread, and goes with a stop', () => {
  const steer = { steer: [{ at: ago(2), message: 'm' }] };
  const claimed = plan(snap({ issues: [task(1, 'in-progress')], runs: { 1: [{ role: 'worker', at: ago(1) }] }, requests: { 1: requests(steer) } }), cfg());
  assert.deepEqual(kinds(claimed), []);
  assert.match(claimed.notes.join(' '), /whose thread is not recorded yet/);
  // Cancelled as well: only the stop.
  const both = plan(snap({ issues: [task(1, 'in-progress')], runs: working, requests: { 1: requests({ ...steer, cancel: [{ at: ago(1) }] }) } }), cfg());
  assert.deepEqual(kinds(both), ['stop:1']);
  // Directions older than the last stop were for a worker that is gone.
  const old = plan(snap({ issues: [task(1, 'in-progress')], runs: working, requests: { 1: requests({ ...steer, cancel: [{ at: ago(4) }], stopped: [{ at: ago(1) }] }) } }), cfg());
  assert.deepEqual(kinds(old), []);
});

// ---- stacking: a task starts on the branch of a dependency in review (`stackOnReview`) --------------------------------

const stackCfg = (over = {}) => cfg({ stackOnReview: true, ...over });
// Task 1 is in review in pull request #10, on branch t/1-base; task 2 depends on it.
const depInReview = (over = {}) => pr(10, 1, { branch: 't/1-base', issues: [1], ...over });
const stackOn = { issue: 1, pr: 10, branch: 't/1-base', sha: 'sha10' };
// Task 2's run markers once it was started stacked: the reservation carries the stack, the second claim the agent.
const stackedRuns = (extra = []) => ({ 2: [{ role: 'worker', at: ago(60), stackOn }, { role: 'worker', at: ago(59), ref: 'w2', thread: 'th2' }, ...extra] });
const startOf = (p, n) => p.actions.find((a) => a.do === 'start' && a.issue === n);

test('with stackOnReview, a task whose dependency is in review starts on its branch', () => {
  const issues = [task(1, 'in-review'), task(2, 'ready', { deps: [1] })];
  const p = plan(snap({ issues, prs: [depInReview()] }), stackCfg());
  assert.deepEqual(startOf(p, 2)?.stackOn, { issue: 1, pr: 10, branch: 't/1-base' });
  assert.equal(p.queue.waitingOnDependencies, 0);
  assert.match(p.notes.join(' '), /#2 starts on the branch of pull request #10 \(`t\/1-base`\).*merges only after #1/);
  // Its dependency's areas do not hold it back: it builds on that work. Another task's still do.
  const areas = [task(1, 'in-review', { area: ['api'] }), task(2, 'ready', { deps: [1], area: ['api'] })];
  assert.ok(startOf(plan(snap({ issues: areas, prs: [depInReview()] }), stackCfg()), 2));
  const other = [...areas, task(3, 'in-progress', { area: ['api'] })];
  assert.equal(startOf(plan(snap({ issues: other, prs: [depInReview()], runs: { 3: [{ role: 'worker', at: ago(5), ref: 'w3' }] } }), stackCfg()), 2), undefined);
});

test('without stackOnReview, a task whose dependency is in review waits as before', () => {
  const issues = [task(1, 'in-review'), task(2, 'ready', { deps: [1] })];
  for (const c of [cfg(), cfg({ stackOnReview: false }), cfg({ stackOnReview: 'yes' })]) {
    const p = plan(snap({ issues, prs: [depInReview()] }), c);
    assert.equal(startOf(p, 2), undefined);
    assert.equal(p.queue.waitingOnDependencies, 1);
  }
});

test('a dependency in rework, in a draft pull request, or without one does not count as in review', () => {
  const ready = task(2, 'ready', { deps: [1] });
  const cases = {
    'sent back by a reviewer': { issues: [task(1, 'in-review'), ready], prs: [depInReview({ review: { state: 'FAILURE', at: ago(5) }, verdicts: [{ result: 'reject', sha: 'sha10', at: ago(5) }] })] },
    'its worker reworking it': { issues: [task(1, 'in-progress'), ready], prs: [depInReview()], runs: { 1: [{ role: 'rework', sha: 'sha10', at: ago(5), ref: 'w1' }] } },
    'failed checks': { issues: [task(1, 'in-review'), ready], prs: [depInReview({ checks: [{ name: 'ci', state: 'failed' }] })], c: { requiredChecks: ['ci'] } },
    'a draft pull request': { issues: [task(1, 'in-review'), ready], prs: [depInReview({ isDraft: true })] },
    'a draft task': { issues: [task(1, 'draft'), ready] },
    'a task in progress without a pull request': { issues: [task(1, 'in-progress'), ready], runs: { 1: [{ role: 'worker', at: ago(5), ref: 'w1' }] } },
  };
  for (const [name, { c = {}, ...board }] of Object.entries(cases)) {
    const p = plan(snap(board), stackCfg(c));
    assert.equal(startOf(p, 2), undefined, name);
    assert.equal(p.queue.waitingOnDependencies, 1, name);
  }
  // A reject handed in again on the same commit is in review once more.
  const again = depInReview({ review: { state: 'FAILURE', at: ago(9) }, verdicts: [{ result: 'reject', sha: 'sha10', at: ago(9) }], handIns: [{ sha: 'sha10', at: ago(2) }] });
  assert.ok(startOf(plan(snap({ issues: [task(1, 'in-review'), ready], prs: [again] }), stackCfg()), 2));
});

test('a task starts on one pull request at most, one level deep, and never as a job', () => {
  // Two open dependencies in two pull requests in review: it waits, and the board says why.
  const two = plan(snap({ issues: [task(1, 'in-review'), task(3, 'in-review'), task(2, 'ready', { deps: [1, 3] })], prs: [depInReview(), pr(12, 3, { branch: 't/3-x' })] }), stackCfg());
  assert.equal(startOf(two, 2), undefined);
  assert.match(two.notes.join(' '), /#2 waits for #1, #3: they are in review in different pull requests/);
  // One closed and one in review: it starts on the one in review.
  assert.ok(startOf(plan(snap({ issues: [task(1, 'in-review'), task(2, 'ready', { deps: [1, 9] })], prs: [depInReview()], closed: [9] }), stackCfg()), 2));
  // The dependency is itself stacked on open work: refused, with a note.
  const deep = plan(
    snap({ issues: [task(5, 'in-review'), task(1, 'in-review', { deps: [5] }), task(2, 'ready', { deps: [1] })], prs: [pr(15, 5, { branch: 't/5-x' }), depInReview()], runs: { 1: [{ role: 'worker', at: ago(60), stackOn: { issue: 5, pr: 15, branch: 't/5-x', sha: 'sha15' } }] } }),
    stackCfg(),
  );
  assert.equal(startOf(deep, 2), undefined);
  assert.match(deep.notes.join(' '), /#2 waits for #1: pull request #10 is in review, but is itself stacked on #15 \(task #5\), and crew stacks only one level deep/);
  // A job never starts on a branch.
  assert.equal(startOf(plan(snap({ issues: [task(1, 'in-review'), task(2, 'ready', { deps: [1], job: true })], prs: [depInReview()] }), stackCfg()), 2), undefined);
  // Nor a group: it waits as a whole until the dependency has merged, also the task that needs nothing.
  const group = plan(snap({ issues: [task(1, 'in-review'), task(2, 'ready', { deps: [1] }), task(3, 'ready', { together: [2] })], prs: [depInReview()] }), stackCfg());
  assert.deepEqual(group.actions.filter((a) => a.do === 'start'), []);
  assert.deepEqual(group.groups, [{ tasks: [3, 2], on: [1] }]);
});

test('a stacked pull request is reviewed while its dependency is open, but never merged before it', () => {
  const approved = pr(11, 2, { branch: 't/2-top', review: { state: 'SUCCESS', at: ago(5) } });
  const issues = [task(1, 'in-review'), task(2, 'in-review', { deps: [1] })];
  const p = plan(snap({ issues, prs: [depInReview(), approved], runs: stackedRuns() }), stackCfg());
  assert.ok(!kinds(p).includes('merge:2'));
  assert.match(p.notes.join(' '), /#11 is approved and waits\. It is stacked on the branch of pull request #10, for task #1, which has not merged yet: it merges only after #10/);
  // Not stacked: the same approved pull request merges.
  assert.ok(kinds(plan(snap({ issues, prs: [depInReview(), approved] }), stackCfg())).includes('merge:2'));
  // The hold is the marker's, not the key's: turning the key off does not let it merge early.
  assert.ok(!kinds(plan(snap({ issues, prs: [depInReview(), approved], runs: stackedRuns() }), cfg())).includes('merge:2'));
  // Without a verdict it gets a review as any pull request.
  const fresh = pr(11, 2, { branch: 't/2-top' });
  assert.ok(kinds(plan(snap({ issues, prs: [depInReview(), fresh], runs: stackedRuns() }), stackCfg())).includes('review:2'));
});

test('once the pull request it was started on has merged, a stacked branch merges the base branch and is reviewed again before it merges', () => {
  const approved = (sha) => pr(11, 2, { sha, branch: 't/2-top', review: { state: 'SUCCESS', at: ago(5) } });
  const issues = [task(2, 'in-review', { deps: [1] })];
  const merged = { stackPrs: { 10: 'MERGED' }, closed: [1] };
  const p = plan(snap({ issues, prs: [approved('old')], runs: stackedRuns(), ...merged }), stackCfg());
  const rework = p.actions.find((a) => a.do === 'rework');
  assert.deepEqual([rework?.pr, rework?.reason, rework?.thread], [11, 'stack-merged', 'th2']);
  assert.ok(!kinds(p).includes('merge:2'));
  // The rework was handed out on `old` and the worker pushed a merge commit: a new head, approved again, merges.
  const done = [{ role: 'rework', reason: 'stack-merged', sha: 'old', at: ago(30), ref: 'w2', thread: 'th2' }];
  assert.deepEqual(kinds(plan(snap({ issues, prs: [approved('new')], runs: stackedRuns(done), ...merged }), stackCfg())), ['merge:2']);
  // Handed in again without a new commit, twice: it goes to the owner rather than round and round.
  const twice = [...done, { role: 'rework', reason: 'stack-merged', sha: 'old', at: ago(10), ref: 'w2', thread: 'th2' }];
  assert.deepEqual(kinds(plan(snap({ issues, prs: [approved('old')], runs: stackedRuns(twice), ...merged }), stackCfg())), ['escalate:2']);
});

test('a stacked branch that already holds its base is reviewed without a rework, whoever merged the base in', () => {
  const issues = [task(2, 'in-review', { deps: [1] })];
  const merged = { stackPrs: { 10: 'MERGED' }, closed: [1] };
  const at = (over, extra = [], state = 'in-review') => kinds(plan(snap({ issues: [{ ...issues[0], state }], prs: [pr(11, 2, { branch: 't/2-top', ...over })], runs: stackedRuns(extra), ...merged }), stackCfg()));
  const asked = (sha, minutes = 30) => ({ role: 'rework', reason: 'stack-merged', sha, at: ago(minutes), ref: 'w2', thread: 'th2' });
  const passed = { review: { state: 'SUCCESS', at: ago(5) } };
  // The worker merged it in by itself, before anyone was asked to.
  assert.deepEqual(at({ holdsStack: true }), ['review:2']);
  assert.deepEqual(at({ holdsStack: true, ...passed }), ['merge:2']);
  // A rework handed in on the same head, which had the base already, is done, also after two of them.
  assert.deepEqual(at({ holdsStack: true }, [asked('sha11')]), ['review:2']);
  assert.deepEqual(at({ holdsStack: true }, [asked('sha11'), asked('sha11', 10)]), ['review:2']);
  // Not yet handed in: its worker is still on it.
  assert.deepEqual(at({ holdsStack: true }, [asked('sha11')], 'in-progress'), []);
  // The base is not in it: the rework, before a review and before a merge.
  assert.deepEqual(at({ holdsStack: false }), ['rework:2']);
  assert.deepEqual(at({ holdsStack: false, ...passed }), ['rework:2']);
  // Pushed after the rework, but not the base: asked once more, and then it goes to the owner.
  assert.deepEqual(at({ holdsStack: false, ...passed }, [asked('older')]), ['rework:2']);
  assert.deepEqual(at({ holdsStack: false }, [asked('oldest'), asked('older', 10)]), ['escalate:2']);
});

test('a rework to merge the base in that ended or ran out of time is done when the branch holds the base, and no other is planned', () => {
  // Handed out while GitHub did not say what the head holds: its worker found nothing to merge, and ended without a hand-in.
  const asked = (minutes) => ({ role: 'rework', reason: 'stack-merged', sha: 'sha11', at: ago(minutes), ref: `w${minutes}`, thread: 'th2' });
  const at = (over, reworks, { over: ended = true, ...more } = {}) => {
    const s = snap({ issues: [task(2, 'in-progress', { deps: [1] })], prs: [pr(11, 2, { branch: 't/2-top', ...over })], runs: stackedRuns(reworks), stackPrs: { 10: 'MERGED' }, closed: [1], ...(ended ? endedAs(reworks.at(-1)) : {}), ...more });
    return kinds(plan(s, stackCfg()));
  };
  const late = { over: false };
  for (const tries of [[asked(30)], [asked(50), asked(30)]]) {
    const timedOut = tries.map((r) => ({ ...r, at: ago(500 - tries.indexOf(r)) }));
    const [held, not, unknown] = [{ holdsStack: true }, { holdsStack: false }, { holdsStack: null }];
    const again = tries.length > 1 ? ['escalate:2'] : ['rework:2'];
    for (const [runs, how] of [[tries, {}], [timedOut, late]]) {
      assert.deepEqual(at(held, runs, how), ['review:2']);
      // Approved before the rework was handed out, on this same commit.
      assert.deepEqual(at({ ...held, review: { state: 'SUCCESS', at: ago(600) } }, runs, how), ['merge:2']);
      // The base is not in it, or nobody knows: as any rework that pushed nothing.
      assert.deepEqual(at(not, runs, how), again);
      assert.deepEqual(at(unknown, runs, how), again);
      // A rework for something else is not done by that.
      assert.deepEqual(at(held, runs.map((r) => ({ ...r, reason: 'review' })), how), again);
    }
    // Its worker is still on it.
    assert.deepEqual(at(held, tries, late), []);
  }
});

test('while GitHub does not say what a stacked branch holds, the reworks handed out answer for it, and nothing merges early', () => {
  const issues = [task(2, 'in-review', { deps: [1] })];
  const asked = (sha) => [{ role: 'rework', reason: 'stack-merged', sha, at: ago(30), ref: 'w2', thread: 'th2' }];
  for (const over of [{}, { holdsStack: null }]) {
    const at = (more, extra = []) => kinds(plan(snap({ issues, prs: [pr(11, 2, { branch: 't/2-top', ...over, ...more })], runs: stackedRuns(extra), stackPrs: { 10: 'MERGED' }, closed: [1] }), stackCfg()));
    const passed = { review: { state: 'SUCCESS', at: ago(5) } };
    assert.deepEqual(at({}), ['rework:2']);
    assert.deepEqual(at(passed), ['rework:2']);
    assert.deepEqual(at(passed, asked('sha11')), ['rework:2']);
    assert.deepEqual(at({}, asked('older')), ['review:2']);
    assert.deepEqual(at(passed, asked('older')), ['merge:2']);
  }
});

test('a stacked pull request whose dependency closed without its pull request merging waits, and never merges', () => {
  // Task #1 was cancelled and closed as not planned: its issue is closed, and pull request #10 closed unmerged.
  const approved = (sha) => pr(11, 2, { sha, branch: 't/2-top', review: { state: 'SUCCESS', at: ago(5) } });
  const issues = [task(2, 'in-review', { deps: [1] })];
  for (const stackPrs of [{ 10: 'CLOSED' }, undefined]) {
    const p = plan(snap({ issues, prs: [approved('old')], runs: stackedRuns(), closed: [1], stackPrs }), stackCfg());
    // No merge of the base branch, no merge, no review: its branch carries #10's unmerged commits.
    assert.deepEqual(kinds(p), [], JSON.stringify(stackPrs));
    const why = stackPrs ? 'closed without merging' : 'cannot be found as merged';
    assert.match(p.notes.join(' '), new RegExp(`Task #2 waits\\. It is stacked on the branch of pull request #10, for task #1, which ${why}: .*never merges\\. Cancel it \\(\`crew cancel 2\\\`\\)`));
    // Without a verdict it is not reviewed either.
    assert.deepEqual(kinds(plan(snap({ issues, prs: [pr(11, 2)], runs: stackedRuns(), closed: [1], stackPrs }), stackCfg())), []);
  }
  // Even after a stack-merged rework moved its head on, before the fix: still no merge.
  const done = [{ role: 'rework', reason: 'stack-merged', sha: 'old', at: ago(30), ref: 'w2', thread: 'th2' }];
  assert.deepEqual(kinds(plan(snap({ issues, prs: [approved('new')], runs: stackedRuns(done), closed: [1], stackPrs: { 10: 'CLOSED' } }), stackCfg())), []);
});

test("when its dependency's branch moves on, a stacked branch merges it again; when it goes back to work or is cancelled, the board says so", () => {
  const top = pr(11, 2, { branch: 't/2-top' });
  const issues = [task(1, 'in-review'), task(2, 'in-review', { deps: [1] })];
  // The dependency was reworked and handed in again on a new head: the stacked branch is sent to merge it again.
  const moved = plan(snap({ issues, prs: [depInReview({ sha: 'sha10b' }), top], runs: stackedRuns() }), stackCfg());
  const rework = moved.actions.find((a) => a.do === 'rework');
  assert.deepEqual([rework?.pr, rework?.reason], [11, 'restack']);
  // Once that was asked for the new head, the stacked branch is reviewed as usual.
  const asked = [{ role: 'rework', reason: 'restack', sha: 'sha11', depSha: 'sha10b', at: ago(30), ref: 'w2', thread: 'th2' }];
  assert.ok(kinds(plan(snap({ issues, prs: [depInReview({ sha: 'sha10b' }), pr(11, 2, { sha: 'sha11b' })], runs: stackedRuns(asked) }), stackCfg())).includes('review:2'));
  // The dependency is back in rework: a note on the stacked task, which waits.
  const back = plan(snap({ issues: [task(1, 'in-progress'), task(2, 'in-review', { deps: [1] })], prs: [depInReview(), top], runs: { ...stackedRuns(), 1: [{ role: 'rework', sha: 'sha10', at: ago(5), ref: 'w1' }] } }), stackCfg());
  assert.match(back.notes.join(' '), /Task #2 was started on the branch of pull request #10, for task #1, which went back to work\. Once #1 is handed in again, #2's worker merges its branch again/);
  // Cancelled: the dependency is open again, and its pull request closed without merging. The stacked task waits.
  const approved = pr(11, 2, { branch: 't/2-top', review: { state: 'SUCCESS', at: ago(5) } });
  const gone = plan(snap({ issues: [task(1, 'ready'), task(2, 'in-review', { deps: [1] })], prs: [approved], runs: stackedRuns(), stackPrs: { 10: 'CLOSED' } }), stackCfg());
  assert.ok(!kinds(gone).includes('merge:2'));
  assert.match(gone.notes.join(' '), /Task #2 waits\. It is stacked on the branch of pull request #10, for task #1, which closed without merging/);
});

test('what a task is stacked on comes from its newest reservation', async () => {
  const { stackOf, stackHold } = await import('../lib/plan.mjs');
  assert.deepEqual(stackOf(stackedRuns()[2]), { ...stackOn, at: ago(60) });
  // Released and started again without a stack: the old one no longer counts.
  assert.equal(stackOf([...stackedRuns()[2], { role: 'worker', at: ago(5) }]), null);
  assert.equal(stackOf([]), null);
  const state = (s) => (n) => (n === 10 ? s : null);
  assert.match(stackHold(stackedRuns()[2], 'sha11', state('OPEN'), 'main'), /has not merged yet: it merges only after #10/);
  assert.match(stackHold(stackedRuns()[2], 'sha11', state('MERGED'), 'main'), /main was not merged into this branch since/);
  // What GitHub says of the branch goes before what the markers say, but never before the state of the other pull request.
  const moved = [...stackedRuns()[2], { role: 'rework', reason: 'stack-merged', sha: 'older', at: ago(5) }];
  assert.equal(stackHold(stackedRuns()[2], 'sha11', state('MERGED'), 'main', 2, true), null);
  assert.equal(stackHold(moved, 'sha11', state('MERGED'), 'main', 2, null), null);
  assert.match(stackHold(moved, 'sha11', state('MERGED'), 'main', 2, false), /main was not merged into this branch since/);
  assert.match(stackHold(stackedRuns()[2], 'sha11', state('OPEN'), 'main', 2, true), /has not merged yet/);
  assert.match(stackHold(stackedRuns()[2], 'sha11', state('CLOSED'), 'main', 2), /closed without merging: .*never merges\. Cancel it \(`crew cancel 2`\)/);
  assert.match(stackHold(stackedRuns()[2], 'sha11', state(null), 'main'), /cannot be found as merged/);
  assert.equal(stackHold([{ role: 'worker', at: ago(5) }], 'sha11', state('OPEN'), 'main'), null);
});

// ---- an agent that ended, as the program saw it ----------------------------------------------------------------------------

const runOf = (role, ref, minutes, more = {}) => ({ role, ref, thread: `T${ref}`, at: ago(minutes), ...more });
const endedAs = (run, reason = null) => ({ machine: { ended: [{ ref: run.ref, at: run.at, reason }] } });

test('the program is given every agent at work to look at, and the engine\'s plan is the same without it', () => {
  const s = snap({
    issues: [task(1, 'in-progress'), task(2, 'in-review'), task(3, 'in-progress'), task(4, 'in-progress'), task(5, 'in-review', { job: true }), task(6, 'in-progress'), task(7, 'in-progress')],
    prs: [pr(12, 2, { review: { state: 'PENDING', at: ago(10) }, reviewRuns: [runOf('reviewer', 'R2', 10, { sha: 'sha12' })] })],
    runs: { 1: [runOf('worker', 'W1', 30)], 3: [runOf('worker', 'W3', 500)], 4: [{ role: 'worker', at: ago(3) }], 6: [runOf('worker', 'W6', 1)], 7: [runOf('worker', 'W7', 30, { host: 'unknown' })] },
    afterMerge: am('running', { ref: 'A', thread: 'TA', at: ago(20) }),
  });
  s.jobs = { 5: { reports: [{ at: ago(20), result: 'done' }], reviewRuns: [runOf('reviewer', 'R5', 10, { report: ago(20) })], verdicts: [], reviewCleared: [] } };
  const p = plan(s, cfg());
  // Not one that is only reserved, one that was recorded a moment ago, or one on a machine the settings do not name.
  assert.deepEqual(p.atWork.map((a) => [a.role, a.issue ?? a.sha, a.ref, a.late]).sort(), [['after-merge', HEAD, 'A', false], ['reviewer', 2, 'R2', false], ['reviewer', 5, 'R5', false], ['worker', 1, 'W1', false], ['worker', 3, 'W3', true]]);
  assert.deepEqual(p.actions.filter((a) => a.do === 'check').map((a) => a.issue), [3]);
});

test('a worker that ended is dealt with at once: with a reason to be blocked, without one to be replaced', () => {
  const run = runOf('worker', 'W1', 5);
  const after = (reason, over = {}) => plan(snap({ issues: [task(1, 'in-progress', over)], runs: { 1: [run] }, ...endedAs(run, reason) }), cfg()).actions;
  for (const over of [{}, { job: true }]) {
    for (const reason of ['the brief is wrong', null]) assert.deepEqual(after(reason, over).map((a) => [a.do, a.issue, a.pr, a.ended]), [['check', 1, undefined, { reason }]]);
  }
  // On a board where it handed in, asked, or gave its place back itself, there is nothing left to do for it.
  for (const state of ['blocked', 'draft', 'in-review']) {
    const p = plan(snap({ issues: [task(1, state)], prs: state === 'in-review' ? [pr(11, 1)] : [], runs: { 1: [run] }, ...endedAs(run, 'x') }), cfg());
    assert.equal(p.actions.some((a) => a.do === 'check'), false, state);
  }
  // The same agent at work again, on a rework, is another run of it.
  const back = { ...runOf('rework', 'W1', 3), sha: 'sha11' };
  assert.deepEqual(plan(snap({ issues: [task(1, 'in-progress')], prs: [pr(11, 1)], runs: { 1: [run, back] }, ...endedAs(run, 'x') }), cfg()).actions, []);
});

test('a rework that ended as blocked waits for what its reason names that is open and does not wait for it', () => {
  const run = { ...runOf('rework', 'W1', 5), sha: 'sha11', reason: 'checks' };
  const issues = [task(1, 'in-progress'), task(45, 'ready'), task(46, 'ready', { deps: [1] }), question(47)];
  const on = (reason, more = {}) => {
    const actions = plan(snap({ issues, prs: [pr(11, 1, more), pr(12, 45)], runs: { 1: [run] }, closed: [9], ...endedAs(run, reason) }), cfg()).actions;
    const [check, ...others] = actions.filter((a) => a.issue === 1);
    assert.deepEqual([check.do, check.role, others], ['check', 'worker', []]);
    return check.ended.on;
  };
  assert.deepEqual(on('the audit fails on main too; #45 (pull request #12) mends it, and #47 decides'), [45, 12, 47]);
  // Closed, unknown, its own, waiting for it, and of another repository.
  assert.deepEqual(on('not #9, #99, #1, #11, #46 or acme/zoo#45'), []);
  assert.deepEqual(on('#45', { isDraft: true }), [45]);
});

test('a rework that ended without a word gets a new worker at once, by the rules for one past its time limit', () => {
  const run = { ...runOf('rework', 'W1', 5), sha: 'sha11', reason: 'checks' };
  const after = (runs) => plan(snap({ issues: [task(1, 'in-progress')], prs: [pr(11, 1)], runs: { 1: runs }, ...endedAs(run) }), cfg()).actions;
  assert.deepEqual(after([run]).map((a) => [a.do, a.fresh, a.reason]), [['rework', true, 'checks']]);
  assert.deepEqual(after([{ ...run, ref: 'W0', at: ago(50) }, run]).map((a) => a.do), ['escalate']);
});

test('a reviewer or an after-merge agent that ended without a result is replaced at once', () => {
  const review = runOf('reviewer', 'R', 5, { sha: 'sha11' });
  const reviewing = snap({ issues: [task(1, 'in-review')], prs: [pr(11, 1, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [review] })], ...endedAs(review) });
  assert.deepEqual(plan(reviewing, cfg()).actions.map((a) => [a.do, a.role, a.pr, a.ended]), [['check', 'reviewer', 11, { reason: null }]]);
  const steps = runOf('after-merge', 'A', 5);
  const p = plan(snap({ afterMerge: am('running', { ref: 'A', thread: 'TA', at: steps.at }), ...endedAs(steps) }), cfg());
  assert.deepEqual(p.actions.map((a) => [a.do, a.role, a.ended]), [['check', 'after-merge', { reason: null }]]);
});

test('work that waits for a place or for memory brings the program back within a quarter of an hour, and nothing else does', () => {
  const waits = (over, machine, issues = [task(1, 'ready'), task(2, 'ready')]) => plan(snap({ issues, machine }), cfg(over)).waitsForPlace;
  assert.equal(waits({}), false);
  assert.equal(waits({ maxWorkers: 1 }), true);
  assert.equal(waits({ maxAgents: 1 }), true);
  assert.equal(waits({}, { maxAgents: 1 }), true);
  assert.equal(waits({}, { minFreeGb: 6, load: { at: NOW, memoryAvailableGb: 1, memoryTotalGb: 32 } }), true);
  // A time that is known, a dependency and a pause are no such wait.
  assert.equal(waits({ maxStartsPerDay: 1 }), false);
  assert.equal(waits({}, undefined, [task(1, 'ready', { deps: [2] }), task(2, 'draft')]), false);
  assert.equal(waits({ maxWorkers: 1 }, { paused: { at: NOW } }), false);
  assert.deepEqual([nextLookMinutes(30, true), nextLookMinutes(5, true), nextLookMinutes(30, false)], [LOOK_WITHIN_MINUTES, 5, 30]);
});

test('the thread of an agent that ended leaves the sidebar once the board has its work, and that of one at work never does', () => {
  const thread = (id, over = {}) => ({ thread: id, state: 'ended', settled: false, pinned: false, since: ago(10), ...over });
  const leave = (list, more = {}) => threadsToSettle(list, { atWork: [], now: NOW, ...more }).map((t) => t.thread);
  assert.deepEqual(leave([thread('a'), thread('b', { state: 'working' }), thread('c', { state: 'waiting' })]), ['a']);
  // It ended, and nobody has recorded what became of its work.
  assert.deepEqual(leave([thread('a'), thread('b')], { atWork: ['b'] }), ['a']);
  // The board does not name one that only just began, and a restart of T3 Code looks like an end for a moment.
  assert.deepEqual(leave([thread('a', { since: ago(1) })]), []);
  assert.deepEqual(leave([thread('a', { since: ago(1) })], { quietMinutes: 0 }), ['a']);
  // Gone already, or kept by the owner.
  assert.deepEqual(leave([thread('a', { settled: true }), thread('b', { pinned: true })]), []);
  // Refused a while ago: asked again, but not in every tick.
  assert.deepEqual(leave([thread('a', { tried: ago(SETTLE_AGAIN_MINUTES - 1) }), thread('b', { tried: ago(SETTLE_AGAIN_MINUTES) })]), ['b']);
});

// ---- bundles: crew puts ready tasks together by itself ------------------------------------------------------------------

const bundled = (issues, over = {}, more = {}) => plan(snap({ issues, ...more }), { ...DEFAULT_CONFIG, minStock: 0, maxWorkers: 1, ...over }).actions.filter((a) => a.do === 'start').map((a) => [a.issue, ...(a.also ?? [])]);
const many = (from, to, over = {}) => Array.from({ length: to - from + 1 }, (_, i) => task(from + i, 'ready', over));

test('one worker is given up to maxTasksPerWorker ready tasks, six unless it is set', () => {
  assert.deepEqual(bundled(many(1, 8)), [[1, 2, 3, 4, 5, 6]]);
  assert.deepEqual(bundled(many(1, 8), { maxTasksPerWorker: 3 }), [[1, 2, 3]]);
  assert.deepEqual(bundled(many(1, 8), { maxTasksPerWorker: 1 }), [[1]]);
  assert.deepEqual(bundled(many(1, 14), { maxWorkers: 3 }), [[1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12], [13, 14]]);
});

test('bundling unrelated tasks leaves no place for a worker empty', () => {
  assert.deepEqual(bundled(many(1, 3), { maxWorkers: 3 }), [[1], [2], [3]]);
  assert.deepEqual(bundled(many(1, 4), { maxWorkers: 3 }), [[1, 2], [3], [4]]);
  // Two in one area are work for one place.
  assert.deepEqual(bundled([task(1, 'ready'), task(2, 'ready', { area: ['web'] }), task(3, 'ready', { area: ['web'] })], { maxWorkers: 2 }), [[1], [2, 3]]);
});

test('tasks in the same area join first, then those that wait only for the bundle', () => {
  const issues = [task(1, 'ready', { area: ['web'] }), task(2, 'ready'), task(3, 'ready', { area: ['web'] }), task(4, 'ready', { deps: [3] }), task(5, 'ready', { deps: [4, 9] }), question(9)];
  assert.deepEqual(bundled(issues, { maxTasksPerWorker: 3 }), [[1, 3, 4]]);
  assert.deepEqual(bundled(issues), [[1, 3, 4, 2]]);
  const p = plan(snap({ issues }), { ...DEFAULT_CONFIG, minStock: 0, maxWorkers: 1 });
  assert.deepEqual([p.queue.startable, p.queue.waitingOnDependencies], [0, 1]);
  // Not into an area where another worker is busy.
  assert.deepEqual(bundled([task(1, 'ready'), task(2, 'ready', { area: ['api'] }), task(7, 'in-progress', { area: ['api'] })], { maxWorkers: 2 }, { runs: { 7: [{ role: 'worker', at: ago(5), ref: 'a' }] } }), [[1]]);
});

test('what needs a worker or a review of its own is never bundled by rule', () => {
  for (const over of [{ job: true }, { review: 'run' }, { priority: true }, { mainMachine: true }]) {
    assert.ok(bundled([task(1, 'ready'), task(2, 'ready', over), task(3, 'ready')]).every((b) => !b.includes(2) || b.length === 1), JSON.stringify(over));
  }
  assert.deepEqual(bundled(many(1, 3), {}, { releases: { 1: 1 } }), [[1]]);
  assert.deepEqual(bundled(many(1, 3), {}, { releases: { 2: 1 } }), [[1, 3]]);
  // One that starts on the branch of a pull request in review, as lead and as one that would join.
  const stacked = [task(1, 'in-review'), task(2, 'ready', { deps: [1], area: ['web'] }), task(3, 'ready', { area: ['web'] })];
  assert.ok(bundled(stacked, { stackOnReview: true }, { prs: [pr(10, 1)] }).every((b) => b.length === 1));
  // While the line is stopped, the repair goes alone.
  const stop = { afterMerge: am('broken', { stopped: { sha: HEAD, at: ago(5), note: 'x' } }) };
  assert.ok(bundled(many(1, 3, { priority: true }), {}, stop).every((b) => b.length === 1));
});

test('a task left out of "Together with" is named in a note, also for a task that joined a bundle', () => {
  const left = (issues) => plan(snap({ issues }), cfg({ maxWorkers: 1, maxTasksPerWorker: 6 })).notes.filter((n) => n.includes('Together with'));
  assert.deepEqual(left([task(1, 'ready'), task(2, 'ready', { together: [5] }), task(5, 'draft')]), ['Task #2 names #5 in "Together with", but it is draft; #2 starts without it.']);
  // Nothing is said of one that is in the bundle.
  assert.deepEqual(left([task(1, 'ready'), task(2, 'ready', { together: [5] }), task(5, 'ready')]), []);
});

test('priority tasks go together, and long briefs are not piled up', () => {
  assert.deepEqual(bundled([task(1, 'ready'), ...many(2, 3, { priority: true })]), [[2, 3]]);
  assert.deepEqual(bundled([task(1, 'ready', { body: 'x'.repeat(20_000) }), task(2, 'ready', { body: 'x'.repeat(20_000) }), task(3, 'ready', { body: 'x' })]), [[1, 3]]);
});
