import assert from 'node:assert/strict';
import { test } from 'node:test';
import { playbookNumbers, waitUntil } from '../lib/setup.mjs';

/** A clock that only moves when the code under test sleeps. */
const fakeClock = () => {
  let t = 0;
  const slept = [];
  return { now: () => t, sleep: (ms) => { slept.push(ms); t += ms; }, slept };
};

test('waiting stops as soon as the check passes, without sleeping if it passes at once', () => {
  const clock = fakeClock();
  assert.equal(waitUntil(() => true, { timeoutMs: 30_000, ...clock }), true);
  assert.deepEqual(clock.slept, []);
});

test('waiting retries until the check passes', () => {
  const clock = fakeClock();
  let calls = 0;
  assert.equal(waitUntil(() => ++calls === 4, { timeoutMs: 30_000, stepMs: 1000, ...clock }), true);
  assert.equal(calls, 4);
  assert.equal(clock.slept.length, 3);
});

test('waiting gives up after the timeout and says so', () => {
  const clock = fakeClock();
  assert.equal(waitUntil(() => false, { timeoutMs: 5000, stepMs: 1000, ...clock }), false);
  assert.equal(clock.now(), 5000);
});

/** A row as the REST issues endpoint returns it, cut to the fields that matter here. */
const row = (number, over = {}) => ({ number, state: 'open', labels: [{ name: 'playbook' }], ...over });

test('no rows means no playbook', () => {
  assert.deepEqual(playbookNumbers([]), []);
  assert.deepEqual(playbookNumbers(null), []);
});

test('several open playbooks come back oldest first', () => {
  assert.deepEqual(playbookNumbers([row(12), row(3), row(7)]), [3, 7, 12]);
});

test('a pull request with the label is not a playbook', () => {
  assert.deepEqual(playbookNumbers([row(5, { pull_request: { url: 'x' } }), row(9)]), [9]);
});

test('closed issues and issues without the label are left out', () => {
  assert.deepEqual(playbookNumbers([row(2, { state: 'closed' }), row(4, { labels: [{ name: 'task' }] }), row(6)]), [6]);
});
