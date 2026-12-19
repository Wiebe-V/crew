// How `crew merge` merges, and what the briefs tell workers and reviewers about it. Briefs read the machine's
// playbook, so CREW_HOME points at a throwaway folder before crew's modules are loaded.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-merge-method-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { DEFAULT_CONFIG, mergeArgs, mergeMethodProblem } = await import('../lib/model.mjs');
const { reviewerBrief, reworkBrief, workerBrief } = await import('../lib/briefs.mjs');
const { CrewError } = await import('../lib/sh.mjs');

const SHA = 'a'.repeat(40);
const R = ['-R', 'o/r'];
const ctx = { slug: 'o/r', public: false };
const base = { ...DEFAULT_CONFIG, checks: [], requiredChecks: [] };
const snap = { playbook: null };
const task = { number: 7, title: 'Make a thing' };
const pr = { number: 9, sha: SHA, verdicts: [] };

test('a project squashes by default', () => {
  assert.equal(DEFAULT_CONFIG.mergeMethod, 'squash');
  assert.deepEqual(mergeArgs(base, 9, R, SHA), ['pr', 'merge', '9', '-R', 'o/r', '--squash', '--match-head-commit', SHA]);
  // A config written before the key existed has no mergeMethod at all.
  const { mergeMethod, ...old } = base;
  assert.deepEqual(mergeArgs(old, 9, R, SHA), ['pr', 'merge', '9', '-R', 'o/r', '--squash', '--match-head-commit', SHA]);
});

test('mergeMethod "merge" merges with a merge commit, still pinned to the reviewed commit', () => {
  assert.deepEqual(mergeArgs({ ...base, mergeMethod: 'merge' }, 9, R, SHA), ['pr', 'merge', '9', '-R', 'o/r', '--merge', '--match-head-commit', SHA]);
});

test('any other mergeMethod is refused with a message that names the key', () => {
  for (const bad of ['rebase', 'Merge', '', null, 3]) {
    const cfg = { ...base, mergeMethod: bad };
    assert.throws(() => mergeArgs(cfg, 9, R, SHA), (e) => e instanceof CrewError && /"mergeMethod"/.test(e.message) && /"squash" or "merge"/.test(e.message));
    assert.match(mergeMethodProblem(cfg), /"mergeMethod" in \.crew\/config\.json/);
  }
  assert.equal(mergeMethodProblem(base), null);
  assert.equal(mergeMethodProblem({ ...base, mergeMethod: 'merge' }), null);
});

const COMMITS = /every commit of the branch lands on main unchanged/;

test('workers and reviewers hear about kept commits only when the project merges with a merge commit', () => {
  const squash = base;
  const merge = { ...base, mergeMethod: 'merge' };
  assert.doesNotMatch(workerBrief(ctx, squash, snap, task), COMMITS);
  assert.doesNotMatch(reviewerBrief(ctx, squash, snap, pr, task), COMMITS);
  assert.doesNotMatch(reworkBrief(ctx, squash, snap, pr, task, 'review'), COMMITS);

  const worker = workerBrief(ctx, merge, snap, task);
  assert.match(worker, COMMITS);
  assert.match(worker, /each commit must stand on its own/);
  assert.match(worker, /rules for commit messages \(`crew show` or the playbook says what they are\)/);

  const reviewer = reviewerBrief(ctx, merge, snap, pr, task);
  assert.match(reviewer, COMMITS);
  assert.match(reviewer, /Check each commit's subject/);
  assert.match(reviewer, /rules for commit messages \(`crew show` or the playbook says what they are\)/);
  // A rework that brought the base branch in by merging is not something to reject.
  assert.match(reviewer, /A commit that merges `origin\/main` into the branch is how a rework catches up, and is correct/);

  // A rework adds commits too, and may be a new agent that never saw the worker's brief.
  assert.match(reworkBrief(ctx, merge, snap, pr, task, 'conflict'), COMMITS);
});

test('with a merge commit the title is no longer said to become the commit', () => {
  const titled = { ...base, titlePattern: '^[A-Z]' };
  assert.match(workerBrief(ctx, titled, snap, task), /\(the title becomes the commit on main\): \^\[A-Z\]/);
  const text = workerBrief(ctx, { ...titled, mergeMethod: 'merge' }, snap, task);
  assert.match(text, /Pull request titles must match this pattern: \^\[A-Z\]/);
  assert.doesNotMatch(text, /the title becomes the commit/);
});
