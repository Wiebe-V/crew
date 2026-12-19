import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../lib/model.mjs';
import { plan } from '../lib/plan.mjs';

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, ...over });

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

const question = (number, asked = false) => ({ number, title: `question ${number}`, kind: 'question', state: null, labels: ['needs-owner', ...(asked ? ['asked'] : [])], deps: [], area: [] });

function pr(number, issue, over = {}) {
  return { number, issue, title: `pr ${number}`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over };
}

function snap({ issues = [], prs = [], runs = {}, releases = {}, closed = [] } = {}) {
  const deps = {};
  for (const i of issues) deps[i.number] = { state: 'OPEN' };
  for (const n of closed) deps[n] = { state: 'CLOSED' };
  return { now: NOW, issues, prs, deps, runs, releases, playbook: null };
}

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

test('drafts and blocked tasks are never started', () => {
  const p = plan(snap({ issues: [task(1, 'draft'), task(2, 'blocked')] }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.equal(p.heartbeat, 'pause');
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
  const p = plan(snap({ issues: [task(1, 'in-progress')], prs: [pr(10, 1, { isDraft: true })], runs: { 1: [{ role: 'worker', at: ago(10) }] } }), cfg());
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

test('approved but GitHub has not computed mergeability: wait', () => {
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'SUCCESS', at: ago(1) }, mergeable: 'UNKNOWN' })] }), cfg());
  assert.deepEqual(kinds(p), []);
  assert.equal(p.heartbeat, 'run');
});

test('a rejected pull request goes back to the worker that wrote it', () => {
  const p = plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'FAILURE', at: ago(1) }, verdicts: [{ result: 'reject' }] })], runs: { 1: [{ role: 'worker', thread: 'T1', at: ago(60) }] } }), cfg());
  assert.deepEqual(p.actions, [{ do: 'rework', pr: 10, issue: 1, title: 'task 1', reason: 'review', round: 1, thread: 'T1' }]);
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

test('a silent worker is checked, a silent reviewer too', () => {
  const issues = [task(1, 'in-progress'), task(2, 'in-review')];
  const prs = [pr(11, 2, { review: { state: 'PENDING', at: ago(200) }, reviewRuns: [{ role: 'reviewer', ref: 'R9', sha: 'sha11', at: ago(200) }] })];
  const p = plan(snap({ issues, prs, runs: { 1: [{ role: 'worker', ref: 'W7', at: ago(300) }] } }), cfg());
  assert.deepEqual(p.actions, [
    { do: 'check', role: 'reviewer', pr: 11, issue: 2, title: 'task 2', ref: 'R9', ageMinutes: 200 },
    { do: 'check', role: 'worker', issue: 1, title: 'task 1', ref: 'W7', ageMinutes: 300 },
  ]);
});

test('a task reserved but never given a worker is checked after the time limit', () => {
  const p = plan(snap({ issues: [task(1, 'in-progress', { updatedAt: ago(300) })] }), cfg());
  assert.deepEqual(p.actions, [{ do: 'check', role: 'worker', issue: 1, title: 'task 1', ref: null, ageMinutes: 300 }]);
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
  assert.deepEqual(p.actions, [{ do: 'ask-owner', questions: [{ issue: 5, title: 'question 5' }, { issue: 7, title: 'question 7' }] }]);
  assert.equal(p.queue.waitingOnOwner, 3);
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
  assert.equal(plan(snap({ issues: [task(1, 'draft'), question(2, true)] }), cfg()).heartbeat, 'pause');
  assert.equal(plan(snap({ issues: [task(1, 'in-progress')], runs: { 1: [{ role: 'worker', at: ago(5) }] } }), cfg()).heartbeat, 'run');
  assert.equal(plan(snap({ issues: [task(1, 'in-review')], prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(5) } })] }), cfg()).heartbeat, 'run');
});
