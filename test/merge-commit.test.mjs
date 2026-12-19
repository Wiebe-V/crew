import assert from 'node:assert/strict';
import { test } from 'node:test';
import { queueAfterMerge } from '../lib/after-merge.mjs';
import { CrewError } from '../lib/sh.mjs';

const MERGE = 'm'.repeat(40);
const HEAD = 'h'.repeat(40);

// A merge as `crew merge` sees it: GitHub reports the merge commit from the given try on (null: never).
function world({ appearsOn = 1, steps = true, head = () => HEAD, queue } = {}) {
  const calls = { reads: 0, sleeps: [], queued: [] };
  const result = queueAfterMerge({
    steps,
    readCommit: () => {
      calls.reads += 1;
      return appearsOn != null && calls.reads >= appearsOn ? MERGE : null;
    },
    readHead: head,
    queue: queue ?? ((sha) => calls.queued.push(sha)),
    tries: 5,
    stepMs: 2000,
    sleep: (ms) => calls.sleeps.push(ms),
  });
  return { result, calls };
}

test('a merge commit that appears on the third try is used', () => {
  const { result, calls } = world({ appearsOn: 3 });
  assert.equal(calls.reads, 3);
  assert.deepEqual(calls.sleeps, [2000, 2000]);
  assert.deepEqual(calls.queued, [MERGE]);
  assert.deepEqual(result, { commit: MERGE, afterMerge: 'queued', queuedOn: MERGE });
});

test('a merge commit that never appears leaves the steps on the head of the base branch', () => {
  const { result, calls } = world({ appearsOn: null });
  assert.equal(calls.reads, 5);
  assert.deepEqual(calls.queued, [HEAD]);
  assert.deepEqual(result, { commit: null, afterMerge: 'queued', queuedOn: HEAD });
});

test('a failing read of the merge commit is retried like a missing one', () => {
  let reads = 0;
  const result = queueAfterMerge({
    steps: true,
    readCommit: () => {
      reads += 1;
      if (reads < 2) throw new CrewError('gh pr view\nHTTP 502');
      return MERGE;
    },
    readHead: () => HEAD,
    queue: () => {},
    sleep: () => {},
  });
  assert.deepEqual(result, { commit: MERGE, afterMerge: 'queued', queuedOn: MERGE });
});

test('without after-merge steps nothing is queued and the output says null', () => {
  const { result, calls } = world({ steps: false });
  assert.deepEqual(calls.queued, []);
  assert.deepEqual(result, { commit: MERGE, afterMerge: null, queuedOn: null });
});

test('steps that could not be queued say so in words, never null', () => {
  const noHead = world({ appearsOn: null, head: () => { throw new CrewError('gh api repos/o/r/git/ref/heads/main\nHTTP 404: Not Found'); } }).result;
  assert.equal(noHead.queuedOn, null);
  assert.match(noHead.afterMerge, /^not queued: GitHub reported no merge commit after 5 tries, and the head of the base branch could not be read: HTTP 404: Not Found$/);

  const refused = world({ queue: () => { throw new CrewError('gh api -X POST repos/o/r/statuses/x\nHTTP 403: Forbidden'); } }).result;
  assert.equal(refused.commit, MERGE);
  assert.match(refused.afterMerge, /^not queued: marking mmmmmmm failed: HTTP 403: Forbidden$/);

  // No steps and steps not queued are told apart.
  assert.notEqual(world({ steps: false }).result.afterMerge, refused.afterMerge);
});

test('a bug in reading or queueing is not dressed up as "not queued"', () => {
  assert.throws(() => world({ queue: () => { throw new TypeError('boom'); } }), TypeError);
});
