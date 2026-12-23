// An approved pull request whose commit has no run of a required check: the planner has GitHub merge the base branch in,
// or sends its worker, and `crew update-branch` asks once for each commit, also when two turns run at the same time. It
// does the same for a finished one that is behind; when that is planned is in test/plan.test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, readMarkers } from '../lib/model.mjs';
import { CHECK_STARTS_MINUTES, plan } from '../lib/plan.mjs';
import { CrewError } from '../lib/sh.mjs';
import { updateOnce } from '../lib/update-branch.mjs';

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const SHA = 'b'.repeat(40);
const OLD = 'c'.repeat(40);

// ---- the planner --------------------------------------------------------------------------------------------------

const ran = (name, state = 'green') => ({ name, state, at: ago(50) });
const task = (state) => ({ number: 4, title: 'task 4', kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5) });
const pr = (over = {}) => ({ number: 40, issue: 4, title: 'pr 40', sha: SHA, isDraft: false, mergeable: 'MERGEABLE', behind: true, checks: [ran('build')], review: { state: 'SUCCESS', at: ago(30) }, reviewRuns: [], verdicts: [], updates: [], ...over });
const worker = { role: 'worker', ref: 'a1', thread: 'T1', at: ago(200) };
const planned = (over = {}, { state = 'in-review', runs = [worker], required = ['build', 'lint'] } = {}) => {
  const p = plan({ now: NOW, issues: [task(state)], prs: [pr(over)], deps: { 4: { state: 'OPEN' } }, runs: { 4: runs }, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null }, { ...DEFAULT_CONFIG, minStock: 0, requiredChecks: required });
  return { did: p.actions.filter((a) => a.pr === 40), notes: p.notes.join('\n') };
};
const kinds = (r) => r.did.map((a) => a.reason && a.do === 'rework' ? a.reason : a.do);
const update = { do: 'update-branch', pr: 40, issue: 4, title: 'task 4', sha: SHA };

test('no run and no conflict: GitHub is asked to bring it up to date, and the note names the check', () => {
  const r = planned();
  assert.deepEqual(r.did, [update]);
  assert.match(r.notes, /#40 is approved, but bbbbbbb has no run of lint, which is required/);
  // GitHub has not said whether it merges: the update itself is refused when it does not.
  assert.deepEqual(planned({ mergeable: 'UNKNOWN' }).did, [update]);
  // A check that only a rule of the base branch asks for.
  assert.deepEqual(planned({ ruleChecks: ['scan'] }, { required: ['build'] }).did, [update]);
  // An approval whose status call failed counts as one.
  assert.deepEqual(planned({ review: { state: 'PENDING', at: ago(40) }, reviewRuns: [{ role: 'reviewer', ref: 'r', sha: SHA, at: ago(40) }], verdicts: [{ result: 'approve', sha: SHA, at: ago(30) }] }).did, [update]);
});

test('no run and a conflict: its worker brings it up to date, and after two tries the crew gives up', () => {
  const r = planned({ mergeable: 'CONFLICTING' });
  assert.deepEqual(kinds(r), ['outdated']);
  assert.equal(r.did[0].thread, 'T1');
  assert.match(r.did[0].detail, /no run of lint/);
  const tried = { role: 'rework', reason: 'outdated', sha: SHA, thread: 'T1', at: ago(150) };
  assert.deepEqual(kinds(planned({ mergeable: 'CONFLICTING' }, { runs: [worker, tried, tried] })), ['escalate']);
  // With every check run, a conflict is what it was.
  assert.deepEqual(kinds(planned({ mergeable: 'CONFLICTING', checks: [ran('build'), ran('lint')] })), ['conflict']);
});

test('a run still going, or a check that failed, is as before', () => {
  assert.deepEqual(planned({ checks: [ran('build'), ran('lint', 'pending')] }).did, []);
  assert.deepEqual(kinds(planned({ checks: [ran('build'), ran('lint', 'failed')] })), ['checks']);
  // A job that waits for another has no run until that one is done.
  assert.deepEqual(planned({ checks: [ran('build', 'pending')] }).did, []);
  assert.deepEqual(planned({ checks: [ran('build'), ran('preview', 'pending')] }).did, []);
  // One that is not required and never ends holds it for the worker time limit only.
  assert.deepEqual(planned({ checks: [ran('build'), ran('preview', 'pending')], review: { state: 'SUCCESS', at: ago(DEFAULT_CONFIG.workerTimeoutMinutes + 1) } }).did, [update]);
  // One this machine's key cannot read may have run.
  assert.deepEqual(planned({ checks: [ran('build'), { name: 'lint', state: 'unknown' }] }).did, []);
});

test('a worker on it: nothing is planned', () => {
  const runs = [worker, { role: 'rework', reason: 'review', sha: OLD, thread: 'T1', at: ago(20) }];
  for (const mergeable of ['MERGEABLE', 'CONFLICTING']) {
    const r = planned({ mergeable }, { state: 'in-progress', runs });
    assert.deepEqual(r.did, []);
    assert.match(r.notes, /no run of lint.*A worker is on it/);
  }
});

test('a commit that has only just arrived gets time to start its checks', () => {
  const at = (minutes) => planned({ review: { state: 'SUCCESS', at: ago(minutes) } }).did;
  assert.deepEqual(at(CHECK_STARTS_MINUTES - 1), []);
  assert.deepEqual(at(CHECK_STARTS_MINUTES), [update]);
  // The review began on it long before it was approved.
  assert.deepEqual(planned({ review: { state: 'SUCCESS', at: ago(1) }, reviewRuns: [{ role: 'reviewer', ref: 'r', sha: SHA, at: ago(25) }] }).did, [update]);
});

test('an update is planned once for a commit; one that came to nothing goes to its worker', () => {
  const r = planned({ updates: [{ sha: SHA, at: ago(2) }] });
  assert.deepEqual(r.did, []);
  assert.match(r.notes, /GitHub was asked to merge main into it/);
  assert.deepEqual(kinds(planned({ updates: [{ sha: SHA, at: ago(DEFAULT_CONFIG.startTimeoutMinutes + 1) }] })), ['outdated']);
});

test('an update that cannot help is not asked for, and the note says so', () => {
  const same = planned({ behind: false });
  assert.deepEqual(same.did, []);
  assert.match(same.notes, /no run of lint.*up to date with main/);
  assert.deepEqual(planned({ updates: [{ sha: OLD, at: ago(300) }] }).did, [update]);
  // Two turns that overlapped left two markers for one update.
  assert.deepEqual(planned({ updates: [{ sha: OLD, at: ago(300) }, { sha: OLD, at: ago(300) }] }).did, [update]);
  // Nor do those count that brought it up to date before a review.
  const before = ['1', '2', '3'].map((c) => ({ sha: c.repeat(40), for: 'review', at: ago(300) }));
  assert.deepEqual(planned({ updates: before }).did, [update]);
  const twice = planned({ updates: [{ sha: OLD, at: ago(300) }, { sha: 'd'.repeat(40), at: ago(200) }] });
  assert.deepEqual(twice.did, []);
  assert.match(twice.notes, /no run of lint.*brought up to date 2 times/);
});

test('the commit GitHub makes is reviewed before it merges', () => {
  const next = { sha: 'e'.repeat(40), review: null, verdicts: [{ result: 'approve', sha: SHA, at: ago(30) }], updates: [{ sha: SHA, at: ago(5) }] };
  assert.deepEqual(planned({ ...next, checks: [ran('build'), ran('lint', 'pending')] }).did, []);
  assert.deepEqual(kinds(planned({ ...next, checks: [ran('build'), ran('lint')] })), ['review']);
});

// ---- crew update-branch ---------------------------------------------------------------------------------------------

/** A pull request on GitHub: its comments in the order they came, and the updates asked for. */
function github() {
  const comments = [];
  const asked = [];
  return { asked, comments: () => [...comments], comment: (body) => comments.push({ body, createdAt: NOW, authorAssociation: 'OWNER', canWrite: true }), update: (sha) => asked.push(sha) };
}
const ask = (gh, over = {}) => updateOnce({ pr: pr(), sha: SHA, base: 'main', ...gh, ...over });

test('it asks GitHub once for each commit, and leaves a marker the planner reads', () => {
  const gh = github();
  assert.deepEqual(ask(gh), { updated: true });
  assert.equal(ask(gh).updated, false);
  assert.deepEqual(gh.asked, [SHA]);
  assert.deepEqual(readMarkers(gh.comments(), 'update').map((m) => [m.sha, m.at]), [[SHA, NOW]]);
  assert.deepEqual(ask(gh, { pr: pr({ sha: OLD }), sha: OLD }), { updated: true });
  assert.deepEqual(gh.asked, [SHA, OLD]);
});

test('of two turns that overlap, one asks', () => {
  const gh = github();
  let other;
  // The second turn runs in full after the first looked and before it left its marker.
  const comments = () => {
    const seen = gh.comments();
    if (!other) {
      other = {};
      other = ask(gh);
    }
    return seen;
  };
  assert.equal(ask(gh, { comments }).updated, false);
  assert.deepEqual(other, { updated: true });
  assert.deepEqual(gh.asked, [SHA]);
  // Or both leave theirs before either looks again.
  const both = github();
  let second;
  const comment = (body) => {
    both.comment(body);
    second = ask({ ...both, comments: (() => { let looked = false; return () => (looked ? both.comments() : ((looked = true), [])); })() });
  };
  assert.deepEqual(ask(both, { comment }), { updated: true });
  assert.equal(second.updated, false);
  assert.deepEqual(both.asked, [SHA]);
});

test('it asks nothing for another commit, a draft or one that is not approved', () => {
  const gh = github();
  for (const over of [{ sha: OLD }, { isDraft: true }, { review: null }, { review: { state: 'FAILURE', at: ago(1) } }]) assert.equal(ask(gh, { pr: pr(over) }).updated, false);
  assert.deepEqual([gh.asked, gh.comments()], [[], []]);
});

test('a finished pull request is updated without an approval, and its marker says what for', () => {
  const waits = { review: null, handIns: [] };
  const gh = github();
  assert.deepEqual(ask(gh, { pr: pr(waits), task: task('in-review') }), { updated: true });
  assert.deepEqual(gh.asked, [SHA]);
  assert.deepEqual(readMarkers(gh.comments(), 'update').map((m) => [m.sha, m.for]), [[SHA, 'review']]);
  assert.match(gh.comments()[0].body, /main has changed files that this pull request changes too.*stays handed in/);
  assert.equal(ask(gh, { pr: pr(waits), task: task('in-review') }).updated, false);
});

test('what changed since the plan is looked at again: a worker, a reviewer or a verdict on it stops the update', () => {
  const gh = github();
  const reserved = (minutes) => ({ review: { state: 'PENDING', at: ago(minutes) }, reviewRuns: [{ role: 'reviewer', sha: SHA, at: ago(minutes) }] });
  const no = (over, state = 'in-review') => assert.equal(ask(gh, { pr: pr({ review: null, ...over }), task: task(state), now: Date.parse(NOW) }).updated, false, JSON.stringify([over, state]));
  no({}, 'in-progress');
  no({}, 'ready');
  no({ fork: true });
  no({ verdicts: [{ result: 'reject', sha: OLD, at: ago(5) }], handIns: [{ sha: OLD, at: ago(50) }] });
  no({ review: { state: 'PENDING', at: ago(5) }, reviewRuns: [{ role: 'reviewer', ref: 'r', sha: SHA, at: ago(5) }] });
  no(reserved(2));
  assert.deepEqual([gh.asked, gh.comments()], [[], []]);
  // A reservation that got no reviewer in time holds nothing.
  assert.equal(ask(gh, { pr: pr(reserved(DEFAULT_CONFIG.startTimeoutMinutes + 1)), task: task('in-review'), now: Date.parse(NOW) }).updated, true);
});

test('a refusal of GitHub\'s is an error, and the commit is not asked for again', () => {
  const gh = github();
  assert.throws(() => ask(gh, { update: () => { throw new CrewError('HTTP 422: merge conflict between base and head'); } }), /merge conflict/);
  assert.equal(ask(gh).updated, false);
  assert.deepEqual(gh.asked, []);
});
