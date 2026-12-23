// The order of `crew claim`'s writes (lib/claim.mjs), with a stand-in for `gh` that records each call and fails the
// ones a test picks; and what a refused claim of a task in progress tells the caller.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { refuseInProgress, writeClaim } from '../lib/claim.mjs';
import { CrewError } from '../lib/sh.mjs';

const ctx = { slug: 'someone/project', R: ['-R', 'someone/project'] };
const TEXT = 'Reserved for a worker. <!-- crew:run {"role":"worker","at":"2026-01-01T12:00:00.000Z"} -->';

// What a call does, in words: `comment #12`, `label #12`, or `look #12` for reading the labels it has.
const what = (method, path) => `${path.endsWith('/comments') ? 'comment' : method === 'GET' ? 'look' : 'label'} #${/issues\/(\d+)\//.exec(path)[1]}`;

/** A runner like `ghApi` that fails every call named in `fails`, as GitHub out of reach would. */
function runner(fails = []) {
  const calls = [];
  const run = (method, path, body) => {
    calls.push({ what: what(method, path), call: `${method} ${path}`, body });
    if (fails.includes(what(method, path))) throw new CrewError(`gh api -X ${method} ${path}\nerror connecting to api.github.com`);
    return [];
  };
  return { run, calls };
}

test('the run marker is posted before the label is set', () => {
  const { run, calls } = runner();
  const done = writeClaim(ctx, { n: 12, text: TEXT, label: true }, run);
  assert.deepEqual(calls.map((c) => c.what), ['comment #12', 'look #12', 'label #12']);
  assert.deepEqual([calls[0].call, calls[0].body], ['POST repos/someone/project/issues/12/comments', { body: TEXT }]);
  assert.deepEqual([calls[2].call, calls[2].body], ['PUT repos/someone/project/issues/12/labels', { labels: ['in-progress'] }]);
  assert.deepEqual(done, ['posted the run marker on #12', 'set the in-progress label on #12']);
});

test('when setting the label fails, the claim fails and says the marker was already posted', () => {
  const { run, calls } = runner(['label #12']);
  assert.throws(
    () => writeClaim(ctx, { n: 12, text: TEXT, label: true }, run),
    (e) => {
      assert.ok(e instanceof CrewError);
      assert.match(e.message, /^#12 is only partly claimed\. Already done: posted the run marker on #12\. Then setting the in-progress label on #12 failed\./);
      assert.match(e.message, /not reserved and no worker may be started on it/);
      assert.match(e.message, /`crew claim 12` tries again/);
      // GitHub's own words come along, for whoever has to look into it.
      assert.match(e.message, /error connecting to api\.github\.com/);
      return true;
    },
  );
  assert.deepEqual(calls.map((c) => c.what), ['comment #12', 'look #12', 'label #12']);
});

test('when posting the marker fails, no label is set', () => {
  const { run, calls } = runner(['comment #12']);
  assert.throws(() => writeClaim(ctx, { n: 12, text: TEXT, label: true }, run), (e) => e instanceof CrewError && /^#12 was not claimed: posting its run marker failed, and nothing else was changed\./.test(e.message));
  assert.deepEqual(calls.map((c) => c.what), ['comment #12']);
});

test('the second claim of a task already in progress sets no label, and says to run it again when it fails', () => {
  const ok = runner();
  writeClaim(ctx, { n: 12, text: TEXT, label: false, attach: true }, ok.run);
  assert.deepEqual(ok.calls.map((c) => c.what), ['comment #12']);

  const failing = runner(['comment #12']);
  assert.throws(() => writeClaim(ctx, { n: 12, text: TEXT, label: false, attach: true }, failing.run), /The worker's id is not recorded: run the same `crew claim 12 --ref \.\.\.` again/);
});

test('a group is claimed lead first, marker before label, then each task that goes with it', () => {
  const followers = [
    { m: 13, label: true, text: 'Reserved for a worker, together with #12.' },
    { m: 14, label: false, text: 'Reserved for a worker, together with #12.' },
  ];
  const { run, calls } = runner();
  writeClaim(ctx, { n: 12, text: TEXT, label: true, followers }, run);
  assert.deepEqual(calls.map((c) => c.what), ['comment #12', 'look #12', 'label #12', 'look #13', 'label #13', 'comment #13', 'comment #14']);

  // A follower that fails leaves the lead reserved without a worker, which the planner frees; the message says what was done.
  const failing = runner(['label #13']);
  assert.throws(
    () => writeClaim(ctx, { n: 12, text: TEXT, label: true, followers }, failing.run),
    /Already done: posted the run marker on #12; set the in-progress label on #12\. Then setting the in-progress label on #13 failed\.\nNo worker may be started/,
  );
  assert.deepEqual(failing.calls.map((c) => c.what), ['comment #12', 'look #12', 'label #12', 'look #13', 'label #13']);
});

test('a fresh claim of a task in progress is refused without telling the caller to release it, lead or --also', () => {
  const labels = ['task', 'in-progress'];
  const refused = (fn, first) =>
    assert.throws(fn, (e) => {
      assert.ok(e instanceof CrewError);
      assert.match(e.message, first);
      // The caller may be retrying its own failed call; releasing could put a second worker on the task.
      assert.doesNotMatch(e.message, /crew release/);
      assert.match(e.message, /do not release it/);
      assert.match(e.message, /freed by the planner after `startTimeoutMinutes`/);
      assert.match(e.message, /released by the action `crew next` gives for it/);
      return true;
    });
  refused(() => refuseInProgress(12, labels), /^#12 is already in progress\. Skip it/);
  refused(() => refuseInProgress(13, labels, { lead: 12 }), /^#13 is already in progress, so it cannot go with #12\. Skip it/);

  // What claim still lets through: a task not in progress, the second call (--ref) and a rework.
  assert.doesNotThrow(() => refuseInProgress(12, ['task', 'ready']));
  assert.doesNotThrow(() => refuseInProgress(12, labels, { attach: true }));
  assert.doesNotThrow(() => refuseInProgress(13, labels, { rework: true, lead: 12 }));
});

test('crew claim refuses through refuseInProgress for the lead and each task with it, and nowhere suggests a release', () => {
  const bin = readFileSync(new URL('../bin/crew.mjs', import.meta.url), 'utf8');
  const body = bin.slice(bin.indexOf('  claim({ pos, flags }) {'), bin.indexOf('\n  },', bin.indexOf('  claim({ pos, flags }) {')));
  assert.match(body, /refuseInProgress\(n, labels, \{ attach, rework: Boolean\(flags\.rework\) \}\)/);
  assert.match(body, /refuseInProgress\(m, fl, \{ attach, rework: Boolean\(flags\.rework\), lead: n \}\)/);
  assert.doesNotMatch(body, /already in progress/);
  assert.doesNotMatch(body, /crew release/);
});

test('a bug in a step is not dressed up as a failed claim', () => {
  const run = () => {
    throw new TypeError('boom');
  };
  assert.throws(() => writeClaim(ctx, { n: 12, text: TEXT, label: true }, run), TypeError);
});
