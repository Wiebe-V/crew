// When a worktree whose run is known may go: what the board says of the run (lib/run-ends.mjs), what `decide` in
// lib/cleanup.mjs makes of it, and how it is asked of GitHub for many worktrees at once (lib/cleanup-reads.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PARTS_PER_QUERY, readWorktreeFacts } from '../lib/cleanup-reads.mjs';
import { DIRTY, decide } from '../lib/cleanup.mjs';
import { marker } from '../lib/model.mjs';
import { runText } from '../lib/run-ends.mjs';

const NOW = Date.parse('2026-06-01T12:00:00Z');
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const HEAD = 'a'.repeat(40);
const STEPS = 'b'.repeat(40);

const said = (kind, minutes, data = {}, canWrite = true) => ({ body: `Words. ${marker(kind, { at: ago(minutes), ...data })}`, createdAt: ago(minutes), canWrite });
/** A run as the board holds it: reserved, then with its agent recorded. */
const reserved = (role, minutes, data = {}) => [said('run', minutes, { role, ...data }), said('run', minutes - 1, { role, ref: 'agent', thread: 'thread', ...data })];
const task = (comments, over = {}) => ({ state: 'OPEN', createdAt: ago(900), closedAt: null, labels: ['task', 'in-progress'], comments, ...over });
const pull = (comments, over = {}) => ({ state: 'OPEN', createdAt: ago(400), closedAt: null, labels: [], headRefOid: HEAD, comments, ...over });

const tree = (runs, over = {}) => ({ path: 'C:/Users/me/.t3/worktrees/proj/t3-abc', branch: 't/12-x', head: HEAD, main: false, dirty: false, createdMs: NOW - 300 * 60_000, inBase: true, runs, notedAt: ago(299), ...over });
const one = (t, board = {}, opts = {}) => decide([t], { minAgeMinutes: 120, now: NOW, board: { items: {}, steps: {}, ...board }, ...opts })[0];
const worker = (over = {}) => ({ role: 'worker', issue: 12, at: ago(299), run: ago(300), ...over });
const reviewer = (over = {}) => ({ role: 'reviewer', pr: 40, at: ago(299), run: ago(300), ...over });
const goes = (d, why) => (assert.equal(d.remove, true, d.reason), assert.match(d.reason, why));
const stays = (d, why) => (assert.equal(d.remove, false, d.reason), assert.match(d.reason, why));

test('a run of five hours that has not ended stays, clean and with its HEAD in the base branch', () => {
  stays(one(tree([worker()]), { items: { 12: task(reserved('worker', 300)) } }), /#12 is in progress, and its run has not ended/);
  stays(one(tree([reviewer()]), { items: { 40: pull(reserved('reviewer', 300)) } }), /no verdict yet/);
  stays(one(tree([{ role: 'after-merge', sha: STEPS, at: ago(300) }]), { steps: { [STEPS]: { state: 'PENDING', description: 'running', createdAt: ago(300) } } }), /No result/);
  // No age makes a difference, and neither does a lower minimum.
  stays(one(tree([worker()], { createdMs: 0 }), { items: { 12: task(reserved('worker', 300)) } }, { minAgeMinutes: 0 }), /has not ended/);
});

test('a run that ended an hour ago is cleared', () => {
  const merged = pull([], { state: 'MERGED', createdAt: ago(60), closedAt: ago(5) });
  goes(one(tree([worker({ pr: 40 })]), { items: { 12: task(reserved('worker', 300), { state: 'CLOSED', closedAt: ago(5) }), 40: merged } }), /60 minutes ago: it handed in pull request #40, which is merged/);
  goes(one(tree([reviewer()], { inBase: false }), { items: { 40: pull([...reserved('reviewer', 300), said('verdict', 60, { result: 'reject' })]) } }), /60 minutes ago: its verdict is given.*pull request #40/);
  for (const [state, description] of [['SUCCESS', 'done'], ['FAILURE', 'broken: a test'], ['ERROR', 'blocked: no key']]) {
    goes(one(tree([{ role: 'after-merge', sha: STEPS, at: ago(300) }]), { steps: { [STEPS]: { state, description, createdAt: ago(60) } } }), /their result is recorded/);
  }
  goes(one(tree([worker()]), { items: { 12: task([...reserved('worker', 300), said('release', 60)], { labels: ['task', 'ready'] }) } }), /its task was given back/);
});

test('it goes ten minutes after the end, not before', () => {
  const at = (minutes) => one(tree([reviewer()]), { items: { 40: pull([...reserved('reviewer', 300), said('verdict', minutes, { result: 'approve' })]) } });
  stays(at(9), /ended 9 minutes ago.*until 10 minutes after/);
  stays(at(10), /until 10 minutes after/);
  goes(at(11), /ended 11 minutes ago/);
});

test('a worker keeps its folder while its pull request, or its job, can still be sent back to it', () => {
  const handedIn = pull([], { createdAt: ago(60) });
  stays(one(tree([worker({ pr: 40 })]), { items: { 12: task(reserved('worker', 300), { labels: ['task', 'in-review'] }), 40: handedIn } }), /#40 is open, and a rework of it goes on in this folder/);
  // Handed in by a version of crew that did not note its number.
  stays(one(tree([worker()]), { items: { 12: task(reserved('worker', 300), { labels: ['task', 'in-review'] }) } }), /#12 is in review/);
  const job = (over) => one(tree([worker({ job: true })]), { items: { 12: task([...reserved('worker', 300), said('report', 60, { result: 'done' })], { labels: ['task', 'job', 'in-review'], ...over }) } });
  stays(job({}), /Job #12 is open/);
  goes(job({ state: 'CLOSED', closedAt: ago(20) }), /its report is handed in/);
});

test('every run a folder had must have ended: a rework goes on in the folder of the worker', () => {
  const items = (comments) => ({ 12: task(reserved('worker', 300), { state: 'CLOSED', closedAt: ago(30) }), 40: pull(comments, { state: 'CLOSED', createdAt: ago(200), closedAt: ago(30) }) });
  const runs = [worker({ pr: 40 }), { role: 'rework', issue: 12, pr: 40, at: ago(100) }];
  goes(one(tree(runs), { items: items([said('handed-in', 60)]) }), /60 minutes ago/);
  // Closed while the rework was going on: nobody saw it end.
  stays(one(tree(runs), { items: items([]) }), /handed nothing in.*until 120 minutes after/);
});

test('an end nobody is certain of counts only after the longest time an agent may run', () => {
  const released = (minutes, comments, data) => one(tree([worker()]), { items: { 12: task([...comments, said('release', minutes, data)], { labels: ['task', 'ready'] }) } });
  // Released as a reservation without an agent, though one read its brief: it may be at work.
  const lone = [said('run', 300, { role: 'worker' })];
  stays(released(60, lone, { noWorker: true }), /its agent may not have ended/);
  goes(released(121, lone, { noWorker: true }), /given back/);
  // On another machine than the engine's, a release may only mean that the machine did not answer.
  stays(released(60, reserved('worker', 300, { host: 'f00d' })), /its agent may not have ended/);
  // Closed before the reviewer even began: it is given its time all the same.
  stays(one(tree([reviewer({ run: ago(60) })]), { items: { 40: pull(reserved('reviewer', 60), { state: 'CLOSED', closedAt: ago(200) }) } }), /60 minutes ago.*may not have ended/);
  // A question ends a worker without a time: its task is only no longer in progress.
  goes(one(tree([worker()]), { items: { 12: task(reserved('worker', 300), { labels: ['task', 'ready'] }) } }), /no longer in progress/);
  stays(one(tree([worker({ run: ago(60) })]), { items: { 12: task(reserved('worker', 60), { labels: ['task', 'ready'] }) } }), /may not have ended/);
});

test('what another run of the same work did says nothing about this one', () => {
  // The first reviewer was given up, and the same commit given to another; the verdict is the second one's.
  const board = { items: { 40: pull([...reserved('reviewer', 300, { sha: 'A' }), ...reserved('reviewer', 50, { sha: 'A' }), said('verdict', 5, { result: 'approve', sha: 'A' })]) } };
  goes(one(tree([reviewer()]), board), /50 minutes ago: the review was given to another reviewer/);
  stays(one(tree([reviewer({ run: ago(50) })]), board), /5 minutes ago: its verdict is given.*until 10 minutes/);
  // A second worker on a task nobody released: the first was not looked at.
  const twice = { items: { 12: task([...reserved('worker', 300), ...reserved('worker', 50)]) } };
  stays(one(tree([worker()]), twice), /given to another worker.*until 120 minutes after/);
  // A verdict from before it started is not its own, and neither is one by somebody who may not write.
  stays(one(tree([reviewer({ run: ago(50) })]), { items: { 40: pull([said('verdict', 90, { result: 'reject' }), ...reserved('reviewer', 50)]) } }), /no verdict yet/);
  stays(one(tree([reviewer()]), { items: { 40: pull([...reserved('reviewer', 300), said('verdict', 60, { result: 'approve' }, false)]) } }), /no verdict yet/);
});

test('a reviewer whose pull request gets a new commit goes on: its folder and the next reviewer\'s stay', () => {
  const [first, second] = [reserved('reviewer', 30, { sha: 'A' }), reserved('reviewer', 25, { sha: 'B' })];
  const at = (began, comments) => one(tree([reviewer({ run: ago(began) })]), { items: { 40: pull([...first, ...second, ...comments]) } });
  const verdict = (minutes) => said('verdict', minutes, { result: 'approve', sha: 'B' });
  // Nobody looked at the first when the second was started, 25 minutes ago.
  stays(at(30, []), /25 minutes ago: a review of a newer commit was started.*until 120 minutes after/);
  stays(at(25, []), /no verdict yet/);
  // One verdict on the new commit: either may have given it, and the other is still at work.
  stays(at(30, [verdict(12)]), /until 120 minutes after/);
  stays(at(25, [verdict(12)]), /12 minutes ago: a verdict is given, by it or by an earlier reviewer.*until 120 minutes after/);
  // With the second verdict both have spoken.
  stays(at(25, [verdict(20), verdict(5)]), /5 minutes ago: its verdict is given.*until 10 minutes after/);
  goes(at(25, [verdict(20), verdict(12)]), /12 minutes ago: its verdict is given/);
  // A first reviewer that gave its verdict before the new commit leaves no doubt about the second.
  const settled = [...first, said('verdict', 28, { result: 'reject', sha: 'A' }), ...second, verdict(12)];
  goes(one(tree([reviewer({ run: ago(25) })]), { items: { 40: pull(settled) } }), /12 minutes ago: its verdict is given/);
  goes(one(tree([reviewer({ run: ago(30) })]), { items: { 40: pull(settled) } }), /28 minutes ago: its verdict is given/);
  // In the end the longest limit has passed since, and the folder goes.
  goes(one(tree([reviewer()]), { items: { 40: pull([...reserved('reviewer', 300, { sha: 'A' }), ...reserved('reviewer', 121, { sha: 'B' })]) } }), /121 minutes ago: a review of a newer commit/);
  // The same for a job, where a report stands in the place of the commit.
  const reports = [...reserved('reviewer', 30, { report: 'one' }), ...reserved('reviewer', 25, { report: 'two' })];
  stays(one(tree([{ role: 'reviewer', issue: 20, job: true, at: ago(30), run: ago(30) }]), { items: { 20: task(reports) } }), /newer report was started.*until 120 minutes/);
});

test('a run on another machine is never decided here', () => {
  const items = { 12: task([...reserved('worker', 300, { host: 'f00d' }), said('release', 200)], { labels: ['task', 'ready'] }) };
  stays(one(tree([worker()]), { items }, { hostTags: ['f00d'] }), /on another machine/);
  const verdict = { 40: pull([...reserved('reviewer', 300, { host: 'f00d' }), said('verdict', 200, { result: 'approve' })]) };
  stays(one(tree([reviewer()]), { items: verdict }, { hostTags: ['f00d'] }), /on another machine/);
  // On that other machine itself the tag is nobody it knows: there the folder is its own to clear.
  goes(one(tree([reviewer()]), { items: verdict }), /its verdict is given/);
});

test('a folder without a record follows the rule of its age', () => {
  for (const runs of [undefined, []]) {
    goes(one(tree(runs)), /^Its HEAD aaaaaaa is in origin\/main\.$/);
    stays(one(tree(runs, { createdMs: NOW - 60 * 60_000 })), /created 60 minutes ago, not more than the minimum of 120/);
  }
});

test('what protects a folder still does when its run has ended', () => {
  const board = { items: { 12: task(reserved('worker', 300), { state: 'CLOSED', closedAt: ago(60) }), 40: pull([], { state: 'MERGED', createdAt: ago(200), closedAt: ago(60), headRefOid: 'c'.repeat(40) }) } };
  const at = (over) => one(tree([worker({ pr: 40 })], over), board);
  stays(at({ main: true }), /main checkout/);
  stays(at({ locked: true }), /locked/);
  stays(at({ current: true }), /running in it/);
  // Commits that were never handed over.
  stays(at({ inBase: false, prs: [] }), /no pull request has it/);
  stays(at({ inBase: false, prs: [{ number: 41, state: 'open', merged: false }] }), /#41 is still open/);
  // Changes left in it: the old rule, its age and all, and they are saved first.
  const left = { dirty: true, branchPrs: [{ number: 40, state: 'closed', merged: true, closes: [12] }], tasks: [{ number: 12, state: 'closed' }] };
  assert.equal(at(left).save, true);
  stays(at({ ...left, createdMs: NOW - 60 * 60_000 }), /created 60 minutes ago/);
  assert.ok(at({ ...left, branchPrs: [] }).reason.includes(DIRTY));
  // Another folder made later in the same place is not the one that was noted.
  stays(at({ createdMs: NOW - 60 * 60_000 }), /created 60 minutes ago/);
});

test('a pull request closed without merging is known by its number, once its branch is gone', () => {
  const board = { items: { 12: task([...reserved('worker', 300), said('stopped', 60)], { labels: ['task', 'ready'] }), 40: pull([], { state: 'CLOSED', createdAt: ago(200), closedAt: ago(60) }) } };
  goes(one(tree([worker({ pr: 40 })], { inBase: false, prs: [] }), board), /head of pull request #40/);
});

test('GitHub is asked only about a run that can have ended', () => {
  assert.equal(one(tree([worker()], { inBase: false })).needsRuns, true);
  assert.equal(one(tree([worker()], { inBase: false })).needsPullRequests, true, 'with its pull requests in the same request');
  assert.equal(one(tree([worker()])).needsPullRequests, undefined);
  assert.equal(one(tree([worker({ run: ago(9) })])).needsRuns, undefined);
  assert.equal(one(tree([worker()], { locked: true })).needsRuns, undefined);
  stays(one(tree([worker()]), { items: { 12: null } }), /GitHub shows no #12/);
});

test('a run in words', () => {
  assert.equal(runText(worker({ pr: 40 })), `worker on task #12 (pull request #40), started ${ago(300)}`);
  assert.equal(runText({ role: 'rework', issue: 12, pr: 40, at: ago(5) }), `rework of pull request #40 (task #12), started ${ago(5)}`);
  assert.equal(runText(reviewer({ pr: undefined, issue: 20, job: true })), `reviewer of job #20, started ${ago(300)}`);
  assert.equal(runText({ role: 'after-merge', sha: STEPS, at: ago(5) }), `after-merge steps of bbbbbbb, started ${ago(5)}`);
});

// ---- asking GitHub -------------------------------------------------------------------------------------------------

/** Answers each query with what `answer(query)` gives, and keeps the queries. */
function github(answer) {
  const asked = [];
  const run = (args, input) => {
    asked.push(JSON.parse(input).query);
    const body = answer(asked.at(-1), asked.length);
    return { code: body.errors ? 1 : 0, out: JSON.stringify(body), err: body.errors ? `gh: ${body.errors[0].message}` : '' };
  };
  return { asked, io: { run, mark: (lists) => lists } };
}

test('everything wanted is read in one request, and what does not exist is no failure', () => {
  const { asked, io } = github(() => ({
    data: { repository: {
      i0: { state: 'OPEN', createdAt: 'x', closedAt: null, labels: { nodes: [{ name: 'task' }] }, comments: { nodes: [{ body: 'hi' }] } },
      i1: null,
      s2: { status: { context: { state: 'SUCCESS', description: 'done', createdAt: 'y' } } },
      c3: { associatedPullRequests: { nodes: [{ number: 40, state: 'MERGED', isCrossRepository: false }, { number: 41, state: 'CLOSED', isCrossRepository: true }] } },
      c4: null,
      b5: { nodes: [{ number: 42, state: 'CLOSED', isCrossRepository: false, closingIssuesReferences: { nodes: [] } }] },
      t5: null,
    } },
    errors: [{ type: 'NOT_FOUND', path: ['repository', 'i1'], message: 'none' }, { type: 'NOT_FOUND', path: ['repository', 't5'], message: 'none' }],
  }));
  const facts = readWorktreeFacts('acme/tools', { numbers: [12, 13, 12], steps: [STEPS], heads: [HEAD, 'c'.repeat(40)], branches: [{ branch: 't/7-x', own: 7 }, { branch: 't/7-x', own: 7 }] }, io);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /t5: issue\(number: 7\)/);
  assert.equal(facts.failed, null);
  assert.deepEqual(facts.items[12], { state: 'OPEN', createdAt: 'x', closedAt: null, headRefOid: null, labels: ['task'], comments: [{ body: 'hi' }] });
  assert.equal(facts.items[13], null);
  assert.equal(facts.steps[STEPS].state, 'SUCCESS');
  assert.deepEqual(facts.prs, { [HEAD]: [{ number: 40, state: 'closed', merged: true }], ['c'.repeat(40)]: [] });
  assert.deepEqual(facts.branches, { 't/7-x': { branchPrs: [{ number: 42, state: 'closed', merged: false, closes: [] }], tasks: [] } });
});

test('a request that fails leaves out what it asked for and says why', () => {
  const { asked, io } = github((_, k) => (k === 1 ? { data: { repository: { i0: null } }, errors: [{ message: 'Something went wrong' }] } : { data: { repository: { i0: null } } }));
  const facts = readWorktreeFacts('acme/tools', { numbers: Array.from({ length: PARTS_PER_QUERY + 1 }, (_, i) => i + 1) }, io);
  assert.equal(asked.length, 2);
  assert.equal(facts.failed, 'Something went wrong');
  assert.deepEqual(Object.keys(facts.items), [String(PARTS_PER_QUERY + 1)]);
});

test('nothing wanted asks nothing', () => {
  const { asked, io } = github(() => assert.fail());
  readWorktreeFacts('acme/tools', {}, io);
  assert.equal(asked.length, 0);
});
