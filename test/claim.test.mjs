// The order of `crew claim`'s writes (lib/claim.mjs), with a stand-in for `gh` that records each call and fails the
// ones a test picks.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeClaim } from '../lib/claim.mjs';
import { CrewError } from '../lib/sh.mjs';

const ctx = { slug: 'someone/project', R: ['-R', 'someone/project'] };
const TEXT = 'Reserved for a worker. <!-- crew:run {"role":"worker","at":"2026-01-01T12:00:00.000Z"} -->';

// What a call does, in words: `comment #12` or `label #12`.
const what = (args) => `${args[1] === 'comment' ? 'comment' : 'label'} #${args[2]}`;

/** A runner like `gh` that fails every call named in `fails`, as GitHub out of reach would. */
function runner(fails = []) {
  const calls = [];
  const run = (args, opts) => {
    calls.push({ what: what(args), args, input: opts?.input });
    if (fails.includes(what(args))) throw new CrewError(`gh ${args.join(' ')}\nerror connecting to api.github.com`);
    return '';
  };
  return { run, calls };
}

test('the run marker is posted before the label is set', () => {
  const { run, calls } = runner();
  const done = writeClaim(ctx, { n: 12, text: TEXT, label: true }, run);
  assert.deepEqual(calls.map((c) => c.what), ['comment #12', 'label #12']);
  assert.equal(calls[0].input, TEXT);
  assert.deepEqual(calls[1].args, ['issue', 'edit', '12', '-R', 'someone/project', '--remove-label', 'ready,in-review,blocked', '--add-label', 'in-progress']);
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
  assert.deepEqual(calls.map((c) => c.what), ['comment #12', 'label #12']);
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
  assert.deepEqual(calls.map((c) => c.what), ['comment #12', 'label #12', 'label #13', 'comment #13', 'comment #14']);

  // A follower that fails leaves the lead reserved without a worker, which the planner frees; the message says what was done.
  const failing = runner(['label #13']);
  assert.throws(
    () => writeClaim(ctx, { n: 12, text: TEXT, label: true, followers }, failing.run),
    /Already done: posted the run marker on #12; set the in-progress label on #12\. Then setting the in-progress label on #13 failed\.\nNo worker may be started/,
  );
  assert.deepEqual(failing.calls.map((c) => c.what), ['comment #12', 'label #12', 'label #13']);
});

test('a bug in a step is not dressed up as a failed claim', () => {
  const run = () => {
    throw new TypeError('boom');
  };
  assert.throws(() => writeClaim(ctx, { n: 12, text: TEXT, label: true }, run), TypeError);
});
