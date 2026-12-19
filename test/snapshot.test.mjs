import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickPlaybook } from '../lib/snapshot.mjs';

const issue = (number, kind) => ({ number, kind });

test('the snapshot has no playbook when no open issue is one', () => {
  assert.equal(pickPlaybook([issue(4, 'task'), issue(5, 'other')]), null);
});

test('with two open playbooks the snapshot picks the oldest, as crew playbook does, whatever the listing order', () => {
  // `gh issue list` returns the newest first.
  assert.equal(pickPlaybook([issue(24, 'playbook'), issue(9, 'task'), issue(1, 'playbook')]).number, 1);
  assert.equal(pickPlaybook([issue(1, 'playbook'), issue(24, 'playbook')]).number, 1);
});
