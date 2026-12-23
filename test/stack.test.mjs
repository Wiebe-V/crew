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
  assert.match(text, /does not merge before pull request #30 has: `crew merge` refuses it until then, and refuses it for good if #30 closes without merging/);
  // Not stacked: from the base branch, as before.
  assert.match(workerBrief(ctx, cfg, plain, task), /new branch named `t\/12-show-the-field`, made from `origin\/main`, in the checkout/);
});

test("a stacked pull request's reviewer judges its own changes and is told it does not merge before its dependency", () => {
  const text = reviewerBrief(ctx, cfg, stacked, pr, task, [], { stackState: 'OPEN' });
  assert.match(text, /started on the branch of pull request #30 \(`t\/11-add-the-field`\), for task #11, which is still in review/);
  assert.match(text, /git diff origin\/t\/11-add-the-field\.\.\.HEAD/);
  assert.match(text, /does not merge before #30: `crew merge` refuses it until #30 has merged/);
  // Once the dependency's pull request has merged the branch has merged the base branch: an ordinary review.
  assert.doesNotMatch(reviewerBrief(ctx, cfg, stacked, pr, task, [], { stackState: 'MERGED' }), /stacked|started on the branch/);
  // Closed without merging: it never merges, and the reviewer is told so.
  assert.match(reviewerBrief(ctx, cfg, stacked, pr, task, [], { stackState: 'CLOSED' }), /#30, for task #11, which closed without merging: .*never merges\. Cancel it \(`crew cancel 12`\).*reject it/);
  assert.doesNotMatch(reviewerBrief(ctx, cfg, plain, pr, task), /started on the branch/);
});

test("the stacking reworks tell the worker which branch to merge", () => {
  assert.match(reworkBrief(ctx, cfg, stacked, pr, task, 'restack'), /merge `origin\/t\/11-add-the-field` into your branch/);
  assert.match(reworkBrief(ctx, cfg, stacked, pr, task, 'stack-merged'), /for task #11, which has merged\. .*merge `origin\/main` into your branch/);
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
  // The state of pull request #30, the one #12 was started on, as `crew merge` reads it from GitHub.
  const gate = (list, state) => mergeIfApproved({ ...io, stacked: () => stackHold(list, pr.sha, (n) => (n === 30 ? state : null), 'main', 12) });
  const out = gate(runs, 'OPEN');
  assert.equal(out.merged, false);
  assert.match(out.why, /stacked on the branch of pull request #30, for task #11, which has not merged yet: it merges only after #30/);
  // Merged, but the base branch not merged in since: still refused.
  assert.match(gate(runs, 'MERGED').why, /main was not merged into this branch since/);
  assert.deepEqual(calls, []);
  // Merged, and a stack-merged rework moved the head on: it merges.
  const done = [...runs, { role: 'rework', reason: 'stack-merged', sha: 'c'.repeat(40), at: '2026-01-01T11:30:00Z' }];
  assert.equal(gate(done, 'MERGED').merged, true);
  assert.deepEqual(calls, ['merge']);
});

test("crew merge refuses a stacked pull request whose dependency's issue closed while its pull request never merged", () => {
  // Task #11 was cancelled (`crew stopped` closed pull request #30 unmerged) and then closed as not planned. #12's
  // worker merged main after that, and a reviewer approved: its branch still carries #30's unmerged commits.
  const calls = [];
  const io = {
    pr: { ...pr, isDraft: false, mergeable: 'MERGEABLE', title: 't', review: { state: 'SUCCESS', at: '2026-01-01T11:00:00Z' } },
    checks: { state: 'green', failed: [] },
    setStatus: (s) => calls.push(`status:${s.state}`),
    merge: () => calls.push('merge'),
  };
  const done = [...stacked.runs[12], { role: 'rework', reason: 'stack-merged', sha: 'c'.repeat(40), at: '2026-01-01T11:30:00Z' }];
  for (const state of ['CLOSED', null]) {
    const out = mergeIfApproved({ ...io, stacked: () => stackHold(done, pr.sha, () => state, 'main', 12) });
    assert.equal(out.merged, false, String(state));
    assert.match(out.why, /never merges\. Cancel it \(`crew cancel 12`\) and start it again/);
  }
  assert.deepEqual(calls, []);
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

test('the board reads whether each pull request a task in flight was stacked on merged or closed without merging', async () => {
  const { lookupStackPrs } = await import('../lib/snapshot.mjs');
  const asked = [];
  // GitHub as `askerAsync` gives it: one GraphQL query naming the pull requests that are no longer open.
  const book = {};
  const q = {
    book: (name) => book[name] ?? null,
    keep: (name, value) => (book[name] = value),
    graphql: async (args) => {
      asked.push(args.find((a) => a.startsWith('query=')));
      return { repository: { i30: { __typename: 'PullRequest', state: 'MERGED', title: 'a', mergeCommit: { oid: 'e'.repeat(40) } }, i40: { __typename: 'PullRequest', state: 'CLOSED', title: 'b' } } };
    },
  };
  const at = '2026-01-01T10:00:00Z';
  const runs = {
    12: [{ role: 'worker', at, stackOn: { issue: 11, pr: 30 } }],
    13: [{ role: 'worker', at, stackOn: { issue: 14, pr: 40 } }],
    15: [{ role: 'worker', at, stackOn: { issue: 16, pr: 50 } }],
    17: [{ role: 'worker', at }],
  };
  // #50 is still open: it is among the open pull requests, and is not looked up.
  const out = await lookupStackPrs(q, { slug: 'o/r' }, runs, [{ number: 50 }]);
  assert.deepEqual(out, { 30: 'MERGED', 40: 'CLOSED' });
  assert.equal(asked.length, 1);
  assert.match(asked[0], /i30: issueOrPullRequest\(number: 30\).*i40: issueOrPullRequest\(number: 40\)/);
  assert.doesNotMatch(asked[0], /number: 50/);
  // One that merged stays merged; one closed without merging can be opened again and merge, so it is asked about again.
  await lookupStackPrs(q, { slug: 'o/r' }, runs, [{ number: 50 }]);
  assert.doesNotMatch(asked[1], /number: 30/);
  assert.match(asked[1], /number: 40/);
  // Nothing stacked: no request at all.
  assert.deepEqual(await lookupStackPrs(q, { slug: 'o/r' }, { 17: runs[17] }, []), {});
  assert.equal(asked.length, 2);
});
