import assert from 'node:assert/strict';
import { test } from 'node:test';
import { missedOnHead, pickPlaybook } from '../lib/snapshot.mjs';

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
