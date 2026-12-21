// A task started on the branch of a dependency in review (`stackOnReview`, lib/plan.mjs "stacking"): what its worker,
// reviewer and reworks are told, and that `crew merge` refuses it while the dependency is open. CREW_HOME points at a
// throwaway folder before crew's modules load, so the machine's own playbook and records stay out of the test.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-stack-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { KIT, reviewerBrief, reworkBrief, workerBrief } = await import('../lib/briefs.mjs');
const { mergeIfApproved } = await import('../lib/verdict.mjs');
const { stackHold } = await import('../lib/plan.mjs');
const { DEFAULT_CONFIG, configProblems } = await import('../lib/model.mjs');

const ctx = { slug: 'o/r', public: false };
const cfg = { ...DEFAULT_CONFIG, stackOnReview: true };
const task = { number: 12, title: 'Show the field' };
const stackOn = { issue: 11, pr: 30, branch: 't/11-add-the-field', sha: 'a'.repeat(40) };
const stacked = { playbook: null, runs: { 12: [{ role: 'worker', at: '2026-01-01T10:00:00Z', stackOn }] } };
const plain = { playbook: null, runs: {} };
const pr = { number: 31, sha: 'b'.repeat(40), verdicts: [] };

test("a stacked task's worker brief starts its branch from the dependency's branch, into the base branch as usual", () => {
  const text = workerBrief(ctx, cfg, stacked, task);
  assert.match(text, /new branch named `t\/12-show-the-field`, made from `origin\/t\/11-add-the-field`: the branch of pull request #30, for task #11/);
  assert.match(text, /Your pull request still goes into `main`/);
  assert.match(text, /does not merge before #11 does: `crew merge` refuses it until then/);
  // Not stacked: from the base branch, as before.
  assert.match(workerBrief(ctx, cfg, plain, task), /new branch named `t\/12-show-the-field`, made from `origin\/main`, in the checkout/);
});

test("a stacked pull request's reviewer judges its own changes and is told it does not merge before its dependency", () => {
  const text = reviewerBrief(ctx, cfg, stacked, pr, task, [], { stackOpen: true });
  assert.match(text, /started on the branch of pull request #30 \(`t\/11-add-the-field`\), for task #11, which is still in review/);
  assert.match(text, /git diff origin\/t\/11-add-the-field\.\.\.HEAD/);
  assert.match(text, /does not merge before #11/);
  // Once the dependency is closed the branch has merged the base branch: an ordinary review.
  assert.doesNotMatch(reviewerBrief(ctx, cfg, stacked, pr, task, [], { stackOpen: false }), /stacked|started on the branch/);
  assert.doesNotMatch(reviewerBrief(ctx, cfg, plain, pr, task), /started on the branch/);
});

test("the stacking reworks tell the worker which branch to merge", () => {
  assert.match(reworkBrief(ctx, cfg, stacked, pr, task, 'restack'), /merge `origin\/t\/11-add-the-field` into your branch/);
  assert.match(reworkBrief(ctx, cfg, stacked, pr, task, 'stack-merged'), /for task #11, which has closed\. .*merge `origin\/main` into your branch/);
});

test('crew merge refuses a stacked pull request while its dependency is open', () => {
  const calls = [];
  const io = {
    pr: { ...pr, isDraft: false, mergeable: 'MERGEABLE', title: 't', review: { state: 'SUCCESS', at: '2026-01-01T11:00:00Z' } },
    checks: { state: 'green', failed: [] },
    setStatus: (s) => calls.push(`status:${s.state}`),
    merge: () => calls.push('merge'),
  };
  const runs = stacked.runs[12];
  const out = mergeIfApproved({ ...io, stacked: () => stackHold(runs, pr.sha, (n) => n === 11, 'main') });
  assert.equal(out.merged, false);
  assert.match(out.why, /stacked on the branch of pull request #30, for task #11, which is still open: it merges only after #11/);
  // Closed, but the base branch not merged in since: still refused.
  assert.match(mergeIfApproved({ ...io, stacked: () => stackHold(runs, pr.sha, () => false, 'main') }).why, /main was not merged into this branch since/);
  assert.deepEqual(calls, []);
  // Closed, and a stack-merged rework moved the head on: it merges.
  const done = [...runs, { role: 'rework', reason: 'stack-merged', sha: 'c'.repeat(40), at: '2026-01-01T11:30:00Z' }];
  assert.equal(mergeIfApproved({ ...io, stacked: () => stackHold(done, pr.sha, () => false, 'main') }).merged, true);
  assert.deepEqual(calls, ['merge']);
});

test('crew merge asks whether a pull request is stacked, and crew doctor reports a stackOnReview that is not true or false', () => {
  assert.match(readFileSync(`${KIT}/bin/crew.mjs`, 'utf8'), /stacked: \(\) => stackHoldOf\(ctx, cfg, task, pr\.sha\)/);
  assert.deepEqual(configProblems({ stackOnReview: true }), []);
  assert.match(configProblems({ stackOnReview: 'yes' }).join(' '), /"stackOnReview" in \.crew\/config\.json is "yes"/);
});

test('the engine passes --stack-on to the first claim of a stacked start, and the README and manager role describe the key', () => {
  const engine = readFileSync(`${KIT}/roles/engine.md`, 'utf8');
  assert.match(engine, /An action with `stackOn`.*Add `--stack-on <stackOn\.pr>` to step 1, and only to step 1/);
  assert.match(engine, /`restack` or `stack-merged`/);
  assert.match(readFileSync(`${KIT}/README.md`, 'utf8'), /\| `stackOnReview` \| `false` \|/);
  assert.match(readFileSync(`${KIT}/roles/manager.md`, 'utf8'), /"stackOnReview": true/);
});
