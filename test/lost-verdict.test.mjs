// A reviewer's verdict is a comment and then a status, two calls. When the status call fails, the verdict still counts:
// `crew verdict` tries again and can be run again, the planner reads the marker, and `crew merge` sets the status.
// GitHub is a stand-in that records what is written. CREW_HOME points at a throwaway folder before crew's modules are
// loaded, since lib/snapshot.mjs reads the machine's folder.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-verdict-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { DEFAULT_CONFIG, marker, readMarkers } = await import('../lib/model.mjs');
const { plan, verdictWithoutStatus } = await import('../lib/plan.mjs');
const { CrewError } = await import('../lib/sh.mjs');
const { giveVerdict, mergeIfApproved } = await import('../lib/verdict.mjs');
const { normalisePr } = await import('../lib/snapshot.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, ...over });
const SHA = 'b'.repeat(40);
const OLD = 'c'.repeat(40);

// ---- crew verdict ---------------------------------------------------------------------------------------------------

/** GitHub as `crew verdict` writes to it: the status call fails the first `fails` times. */
function github(fails) {
  const calls = [];
  let left = fails;
  return {
    calls,
    comment: (text) => calls.push({ comment: text }),
    setStatus: (status) => {
      if (left > 0) {
        left -= 1;
        calls.push({ statusFailed: status.state });
        throw new CrewError('gh api -X POST repos/o/r/statuses/x\nHTTP 502: Bad Gateway');
      }
      calls.push({ status: status.state });
    },
  };
}

const prAt = (over = {}) => ({ number: 40, sha: SHA, reviewRuns: [{ role: 'reviewer', sha: SHA, at: ago(30), ref: 'r1' }], verdicts: [], ...over });
const verdict = (gh, pr = prAt(), result = 'approve') => giveVerdict({ pr, result, body: 'Looks right.', at: ago(1), comment: gh.comment, setStatus: gh.setStatus, sleep: () => {} });

test('a status call that fails once succeeds on its own retry, with one comment', () => {
  const gh = github(1);
  assert.deepEqual(verdict(gh), { commented: true });
  assert.deepEqual(gh.calls.map((c) => Object.keys(c)[0]), ['comment', 'statusFailed', 'status']);
  assert.match(gh.calls[0].comment, /crew:verdict \{"result":"approve","sha":"b{40}"/);
  assert.equal(gh.calls[2].status, 'success');
});

test('a status call that keeps failing ends in an error, and a second run adds no second comment and sets the status', () => {
  const first = github(10);
  assert.throws(() => verdict(first), (e) => e instanceof CrewError && /The verdict is not complete/.test(e.message) && /Run the same command again/.test(e.message));
  assert.equal(first.calls.filter((c) => c.comment).length, 1);
  // The comment is now on the pull request: the second run reads it back as a marker.
  const posted = readMarkers([{ body: first.calls[0].comment, createdAt: ago(1), authorAssociation: 'MEMBER', canWrite: true }], 'verdict');
  const second = github(0);
  assert.deepEqual(verdict(second, prAt({ verdicts: posted })), { commented: false });
  assert.deepEqual(second.calls, [{ status: 'success' }]);
});

test('a second run with the other result, or after a new review started, does comment', () => {
  const earlier = [{ result: 'approve', sha: SHA, at: ago(40) }];
  // The review that is under way started after that verdict: it is a new verdict.
  const gh = github(0);
  verdict(gh, prAt({ verdicts: earlier }));
  assert.equal(gh.calls.filter((c) => c.comment).length, 1);
  const other = github(0);
  verdict(other, prAt({ verdicts: [{ result: 'approve', sha: SHA, at: ago(1) }] }), 'reject');
  assert.deepEqual(other.calls.map((c) => Object.keys(c)[0]), ['comment', 'status']);
  assert.equal(other.calls[1].status, 'failure');
});

test('a verdict changed back is posted again, since the newest one counts: with crew\'s own App the comment is all there is', () => {
  for (const [result, between] of [['reject', 'approve'], ['approve', 'reject']]) {
    const given = [{ result, sha: SHA, at: ago(20) }, { result: between, sha: SHA, at: ago(10) }];
    const comments = [];
    const give = (verdicts) => giveVerdict({ pr: prAt({ verdicts }), result, body: 'After all.', at: ago(1), comment: (text) => comments.push(text), setStatus: null });
    assert.deepEqual(give(given), { commented: true });
    const posted = readMarkers([{ body: comments[0], createdAt: ago(1), authorAssociation: 'MEMBER', canWrite: true }], 'verdict');
    assert.equal(verdictWithoutStatus(pr({ verdicts: [...given, ...posted] })).result, result);
    // Now it is the newest, so the same command run again adds nothing.
    assert.deepEqual(give([...given, ...posted]), { commented: false });
    assert.equal(comments.length, 1);
  }
});

test('a bug in setting the status is not taken for a failed call', () => {
  assert.throws(() => giveVerdict({ pr: prAt(), result: 'approve', body: '', at: NOW, comment: () => {}, setStatus: () => { throw new TypeError('boom'); }, sleep: () => {} }), TypeError);
});

// ---- the planner --------------------------------------------------------------------------------------------------

const task = (number, state) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5) });
const pending = { state: 'PENDING', at: ago(30) };
const pr = (over = {}) => ({ number: 40, issue: 4, title: 'pr 40', sha: SHA, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: pending, reviewRuns: [{ role: 'reviewer', sha: SHA, at: ago(30), ref: 'r1' }], verdicts: [], ...over });
const planFor = (p, c = cfg()) => plan({ now: NOW, issues: [task(4, 'in-review')], prs: [p], deps: { 4: { state: 'OPEN' } }, runs: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null }, c);
const kinds = (p) => p.actions.map((a) => a.do);

test('an approving verdict marker on the head commit with a pending status is planned as a merge, and no review', () => {
  const p = planFor(pr({ verdicts: [{ result: 'approve', sha: SHA, at: ago(10) }] }));
  assert.deepEqual(kinds(p), ['merge']);
  assert.equal(p.running.reviewers, 0);
  assert.match(p.notes.join(' '), /status still says pending: the call that sets it failed/);
});

test('a rejecting verdict marker on the head commit with a pending status is planned as a rework, and no review', () => {
  const p = planFor(pr({ verdicts: [{ result: 'reject', sha: SHA, at: ago(10) }] }));
  assert.deepEqual(kinds(p), ['rework']);
  assert.equal(p.actions[0].reason, 'review');
  assert.equal(p.running.reviewers, 0);
});

test('a marker for an older commit, older than the review\'s start, or by an author without write access changes nothing', () => {
  const still = (p) => {
    const out = planFor(p);
    assert.deepEqual(kinds(out), []);
    assert.equal(out.running.reviewers, 1, 'the review is still under way');
  };
  still(pr({ verdicts: [{ result: 'approve', sha: OLD, at: ago(10) }] }));
  still(pr({ verdicts: [{ result: 'approve', sha: SHA, at: ago(40) }] }));
  // Read as lib/snapshot.mjs reads a pull request: a stranger's comment carries no marker.
  const raw = {
    number: 40,
    title: 'pr 40',
    body: 'Closes #4',
    headRefName: 't/4-x',
    headRefOid: SHA,
    isDraft: false,
    isCrossRepository: false,
    mergeable: 'MERGEABLE',
    closingIssuesReferences: [{ number: 4 }],
    statusCheckRollup: [{ __typename: 'StatusContext', context: 'crew/review', state: 'PENDING', startedAt: ago(30) }],
    comments: [
      { body: `Review started. ${marker('run', { role: 'reviewer', ref: 'r1', sha: SHA, at: ago(30) })}`, createdAt: ago(30), authorAssociation: 'OWNER' },
      { body: `## Review: approved ${marker('verdict', { result: 'approve', sha: SHA, at: ago(10) })}`, createdAt: ago(10), authorAssociation: 'NONE' },
    ],
  };
  const stranger = normalisePr(raw, cfg(), new Set([4]));
  assert.deepEqual(stranger.verdicts, []);
  still(stranger);
  // The same comment by someone with write access counts.
  const member = normalisePr({ ...raw, comments: raw.comments.map((c) => ({ ...c, authorAssociation: 'MEMBER', canWrite: true })) }, cfg(), new Set([4]));
  assert.deepEqual(kinds(planFor(member)), ['merge']);
});

test('a verdict from before the pending status was set is not the verdict of the review that status began', () => {
  const again = (at) => pr({ review: { state: 'PENDING', at }, verdicts: [{ result: 'reject', sha: SHA, at: ago(20) }], handIns: [{ sha: SHA, at: ago(15) }] });
  assert.equal(verdictWithoutStatus(again(ago(5))), null);
  assert.equal(verdictWithoutStatus(again(ago(30))).result, 'reject');
  // So crew's own App sets no status from it again either.
  const byApp = { byApp: true, reviewRuns: [{ role: 'reviewer', sha: SHA, at: ago(30), ref: 'r1', byApp: true }] };
  assert.equal(verdictWithoutStatus({ ...again(ago(5)), ...byApp }), null);
  assert.equal(verdictWithoutStatus({ ...again(ago(30)), ...byApp }).result, 'reject');
});

test('a quick verdict counts on a machine whose clock is behind, so that the status looks later than the verdict', () => {
  // GitHub dates the status, the machine the markers: here its clock is 20 seconds behind.
  const quick = (result, over = {}) => pr({ review: { state: 'PENDING', at: ago(2) }, reviewRuns: [{ role: 'reviewer', sha: SHA, at: ago(2 + 19 / 60), ref: 'r1', byApp: true }], verdicts: [{ result, sha: SHA, at: ago(2 + 12 / 60) }], ...over });
  for (const over of [{}, { byApp: true }]) {
    for (const [result, does] of [['approve', 'merge'], ['reject', 'rework']]) {
      const p = quick(result, over);
      assert.equal(verdictWithoutStatus(p)?.result, result);
      const planned = planFor(p);
      assert.deepEqual([kinds(planned), planned.running.reviewers, planned.reviewReserved], [[does], 0, []]);
    }
  }
});

test('a marker counts only while the status is pending', () => {
  assert.equal(verdictWithoutStatus(pr({ review: { state: 'FAILURE', at: ago(5) }, verdicts: [{ result: 'approve', sha: SHA, at: ago(10) }] })), null);
  assert.equal(verdictWithoutStatus(pr({ review: null, verdicts: [{ result: 'approve', sha: SHA, at: ago(10) }] })), null);
});

// ---- crew merge ---------------------------------------------------------------------------------------------------

test('crew merge sets the status from the marker, then merges', () => {
  const calls = [];
  const out = mergeIfApproved({
    pr: pr({ verdicts: [{ result: 'approve', sha: SHA, at: ago(10) }] }),
    checks: { state: 'green', failed: [] },
    setStatus: (s) => calls.push(`status:${s.state}:${s.context}`),
    merge: () => calls.push('merge'),
  });
  assert.deepEqual(calls, ['status:success:crew/review', 'merge']);
  assert.deepEqual(out, { merged: true, statusSet: true });
});

test('crew merge leaves the status alone when it says success, and refuses without an approving verdict', () => {
  const calls = [];
  const io = { checks: { state: 'green', failed: [] }, setStatus: (s) => calls.push(`status:${s.state}`), merge: () => calls.push('merge') };
  assert.deepEqual(mergeIfApproved({ ...io, pr: pr({ review: { state: 'SUCCESS', at: ago(5) } }) }), { merged: true, statusSet: false });
  assert.deepEqual(calls, ['merge']);
  calls.length = 0;
  for (const verdicts of [[], [{ result: 'reject', sha: SHA, at: ago(10) }], [{ result: 'approve', sha: OLD, at: ago(10) }]]) {
    const out = mergeIfApproved({ ...io, pr: pr({ verdicts }) });
    assert.equal(out.merged, false);
    assert.match(out.why, /has no passing crew\/review verdict/);
  }
  // A pull request that may not merge for another reason gets no status either.
  assert.equal(mergeIfApproved({ ...io, checks: { state: 'failed', failed: ['ci'] }, pr: pr({ verdicts: [{ result: 'approve', sha: SHA, at: ago(10) }] }) }).merged, false);
  assert.equal(mergeIfApproved({ ...io, titlePattern: '^feat', pr: pr({ verdicts: [{ result: 'approve', sha: SHA, at: ago(10) }] }) }).why, 'Its title does not match ^feat.');
  assert.deepEqual(calls, []);
});
