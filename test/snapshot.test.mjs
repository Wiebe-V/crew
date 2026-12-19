import assert from 'node:assert/strict';
import { test } from 'node:test';
import { missedOnHead, normalisePr, pickPlaybook } from '../lib/snapshot.mjs';

const issue = (number, kind) => ({ number, kind });

test('the snapshot has no playbook when no open issue is one', () => {
  assert.equal(pickPlaybook([issue(4, 'task'), issue(5, 'other')]), null);
});

test('with two open playbooks the snapshot picks the oldest, as crew playbook does, whatever the listing order', () => {
  // `gh issue list` returns the newest first.
  assert.equal(pickPlaybook([issue(24, 'playbook'), issue(9, 'task'), issue(1, 'playbook')]).number, 1);
  assert.equal(pickPlaybook([issue(1, 'playbook'), issue(24, 'playbook')]).number, 1);
});

const c = (sha, marked) => ({ sha: sha.repeat(40), marked });

test('a head without an after-merge status after an earlier commit with one missed its steps', () => {
  assert.deepEqual(missedOnHead([c('a', false), c('b', false), c('c', true)]), { sha: 'a'.repeat(40), missed: true });
});

test('a head without an after-merge status in a branch that never had one missed nothing', () => {
  assert.deepEqual(missedOnHead([c('a', false), c('b', false)]), { sha: 'a'.repeat(40), missed: false });
  assert.deepEqual(missedOnHead([]), { sha: null, missed: false });
});

test('a head that has a status by the time the history is read missed nothing', () => {
  assert.deepEqual(missedOnHead([c('a', true), c('b', true)]), { sha: 'a'.repeat(40), missed: false });
});

const rawPr = (over = {}) => ({ number: 30, title: 'pr', url: 'u', headRefName: 't/12-three-things', headRefOid: 'abc', isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', comments: [], statusCheckRollup: [], closingIssuesReferences: [], body: '', ...over });
const prCfg = { branchPrefix: 't/' };

test('a pull request that closes three tasks carries all three, in the order written', () => {
  // GitHub links only the first of `Closes #12, #13, #14`, and does not keep the order of what it does link.
  const raw = rawPr({ body: 'Three small things.\n\nCloses #14, #12, #13\n', closingIssuesReferences: [{ number: 12 }, { number: 14 }] });
  const pr = normalisePr(raw, prCfg, new Set([12, 13, 14]));
  assert.deepEqual(pr.issues, [14, 12, 13]);
  assert.equal(pr.issue, 14);
});

test('a pull request carries only open tasks, adds what GitHub links beyond its description, and falls back on its branch', () => {
  const tasks = new Set([12, 13, 15]);
  assert.deepEqual(normalisePr(rawPr({ body: 'Fixes #12 and #99', closingIssuesReferences: [{ number: 15 }] }), prCfg, tasks).issues, [12, 15]);
  const bare = normalisePr(rawPr({ body: 'No keywords here.' }), prCfg, tasks);
  assert.deepEqual([bare.issue, bare.issues], [12, [12]]);
  const none = normalisePr(rawPr({ headRefName: 'other' }), prCfg, tasks);
  assert.deepEqual([none.issue, none.issues], [null, []]);
});
