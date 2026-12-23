import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileEntries, planImport } from '../lib/import.mjs';
import { GH_TIME_LIMIT_MS, GIT_NETWORK_TIME_LIMIT_MS, RETRY_PAUSES_MS, isConnectionFailure, sh, shAsync, spawn1, spawnAsync, timeLimitFor } from '../lib/sh.mjs';

const WINDOWS =
  'Post "https://api.github.com/graphql": read tcp 10.0.0.2:51234->140.82.121.6:443: wsarecv: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.';

test('the Windows and the common Unix wordings of a dropped connection count as connection failures', () => {
  for (const text of [
    WINDOWS,
    'Post "https://api.github.com/graphql": read tcp 10.0.0.2:51234->140.82.121.6:443: read: connection reset by peer',
    'Get "https://api.github.com/repos/acme/tools/issues": dial tcp 140.82.121.6:443: i/o timeout',
    'Post "https://api.github.com/graphql": proxyconnect tcp: dial tcp 127.0.0.1:9: connectex: No connection could be made because the target machine actively refused it.',
    'Post "https://api.github.com/graphql": EOF',
    'Post "https://api.github.com/graphql": unexpected EOF',
    'Get "https://api.github.com/user": net/http: TLS handshake timeout',
    'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com',
  ]) {
    assert.equal(isConnectionFailure(text), true, text);
  }
});

test('a refusal, a missing thing or a validation error is not a connection failure', () => {
  for (const text of [
    'GraphQL: Could not resolve to an issue or pull request with the number of 999. (repository.issue)',
    'HTTP 404: Not Found (https://api.github.com/repos/acme/tools/issues/999)',
    'HTTP 403: Resource not accessible by integration (https://api.github.com/repos/acme/tools/issues)',
    'GraphQL: Must have admin rights to Repository. (createLabel)',
    'HTTP 422: Validation Failed (https://api.github.com/repos/acme/tools/issues)\nIssue.title can\'t be blank',
    "could not add label: 'nonsense' not found",
    'unknown flag: --nonsense',
    '',
  ]) {
    assert.equal(isConnectionFailure(text), false, text);
  }
});

/** Stands in for `gh`: answers from a list, one answer per call, and remembers what it was asked. */
function fakeGh(answers) {
  const calls = [];
  const run = (cmd, args) => {
    calls.push(args);
    return answers[Math.min(calls.length, answers.length) - 1];
  };
  return { run, calls };
}
const dropped = { status: 1, stdout: '', stderr: WINDOWS };
const ok = (stdout) => ({ status: 0, stdout, stderr: '' });

test('a read that lost its connection is tried again, with a growing pause', () => {
  const { run, calls } = fakeGh([dropped, dropped, ok('[]')]);
  const pauses = [];
  const r = sh('gh', ['issue', 'list', '-R', 'acme/tools', '--json', 'number'], { run, sleep: (ms) => pauses.push(ms) });
  assert.equal(r.out, '[]');
  assert.equal(calls.length, 3);
  assert.deepEqual(pauses, RETRY_PAUSES_MS.slice(0, 2));
  assert.ok(pauses[1] > pauses[0]);
});

test('a read gives up after three more tries and says the connection was the cause', () => {
  const { run, calls } = fakeGh([dropped]);
  assert.throws(
    () => sh('gh', ['api', 'repos/acme/tools/issues'], { run, sleep: () => {} }),
    (e) => e.connection === true && /wsarecv/.test(e.message),
  );
  assert.equal(calls.length, 1 + 3);
});

test('a write that lost its connection is not tried again', () => {
  for (const args of [
    ['issue', 'create', '-R', 'acme/tools', '--title', 'x', '--body-file', '-'],
    ['api', '-X', 'POST', 'repos/acme/tools/labels', '--input', '-'],
  ]) {
    const { run, calls } = fakeGh([dropped, ok('https://github.com/acme/tools/issues/1')]);
    assert.throws(() => sh('gh', args, { run, sleep: () => {} }), (e) => e.connection === true);
    assert.equal(calls.length, 1, args.join(' '));
  }
});

test('a read that GitHub refused is not tried again', () => {
  const { run, calls } = fakeGh([{ status: 1, stdout: '', stderr: 'HTTP 404: Not Found' }]);
  assert.throws(() => sh('gh', ['api', 'repos/acme/tools/issues/9'], { run, sleep: () => {} }), (e) => e.connection === false);
  assert.equal(calls.length, 1);
});

// A stand-in for a call to GitHub that never answers: a process that ends only long after its time limit. So one that is
// not stopped fails its test by answering after all, and how long a busy machine takes to start and stop it does not matter.
const LONG_MS = 5 * 60_000;
const HANG = ['-e', `setTimeout(() => {}, ${LONG_MS})`];
const LIMIT = 500;

/** Whether a process with this id still runs. */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

test('a command that never exits is stopped at its time limit and fails as a connection failure, and is gone afterwards', () => {
  const pids = [];
  const run = (cmd, args, opts) => {
    const r = spawn1(cmd, args, opts);
    pids.push(r.pid);
    return r;
  };
  const start = Date.now();
  assert.throws(
    () => sh(process.execPath, HANG, { timeoutMs: LIMIT, run }),
    (e) => e.constructor.name === 'CrewError' && e.connection === true && e.timedOut === true && /No answer within 0\.5 seconds/.test(e.message),
  );
  const took = Date.now() - start;
  assert.ok(took >= LIMIT && took < LONG_MS, `took ${took} ms`);
  assert.equal(pids.length, 1);
  assert.equal(alive(pids[0]), false);
});

test('the same holds without blocking', async () => {
  const pids = [];
  const run = async (cmd, args, opts) => {
    const r = await spawnAsync(cmd, args, opts);
    pids.push(r.pid);
    return r;
  };
  const start = Date.now();
  await assert.rejects(
    shAsync(process.execPath, HANG, { timeoutMs: LIMIT, run }),
    (e) => e.constructor.name === 'CrewError' && e.connection === true && e.timedOut === true,
  );
  const took = Date.now() - start;
  assert.ok(took >= LIMIT - 50 && took < LONG_MS, `took ${took} ms`);
  assert.equal(pids.length, 1);
  assert.equal(alive(pids[0]), false);
});

test('a command that ends within its time limit is not touched by it', async () => {
  const quick = ['-e', 'process.stdout.write("done")'];
  assert.equal(sh(process.execPath, quick, { timeoutMs: LONG_MS }).out, 'done');
  assert.equal((await shAsync(process.execPath, quick, { timeoutMs: LONG_MS })).out, 'done');
});

test('a read that got no answer in time is tried again before it fails, and says running it again is safe', async () => {
  // The real spawning, with the stand-in in place of gh: each try is stopped at the limit.
  const tries = [];
  const run = (cmd, args, opts) => {
    tries.push(opts.timeoutMs);
    return spawn1(process.execPath, HANG, opts);
  };
  const pauses = [];
  assert.throws(
    () => sh('gh', ['issue', 'list', '-R', 'acme/tools', '--json', 'number'], { timeoutMs: 200, run, sleep: (ms) => pauses.push(ms) }),
    (e) => e.connection === true && e.timedOut === true && /on each of 4 tries/.test(e.message) && /running the command again is safe/.test(e.message),
  );
  assert.deepEqual(tries, [200, 200, 200, 200]);
  assert.deepEqual(pauses, RETRY_PAUSES_MS);

  // And one that answers on a later try succeeds, in both paths.
  const timedOut = { status: null, stdout: '', stderr: '', timedOut: true };
  const { run: fake, calls } = fakeGh([timedOut, ok('[]')]);
  assert.equal(sh('gh', ['api', 'repos/acme/tools/issues'], { run: fake, sleep: () => {} }).out, '[]');
  assert.equal(calls.length, 2);
  const { run: fake2, calls: calls2 } = fakeGh([timedOut, timedOut, ok('[]')]);
  const r = await shAsync('gh', ['api', 'repos/acme/tools/issues'], { run: async (...a) => fake2(...a), sleep: async () => {}, limit: (fn) => fn() });
  assert.equal(r.out, '[]');
  assert.equal(calls2.length, 3);
});

test('a write that got no answer in time is not tried again, and says it may have been done', () => {
  const timedOut = { status: null, stdout: '', stderr: '', timedOut: true };
  const { run, calls } = fakeGh([timedOut, ok('https://github.com/acme/tools/issues/1')]);
  assert.throws(
    () => sh('gh', ['issue', 'create', '-R', 'acme/tools', '--title', 'x', '--body-file', '-'], { input: 'y', run, sleep: () => {} }),
    (e) => e.connection === true && e.timedOut === true && /may have done it/.test(e.message) && !/again is safe/.test(e.message),
  );
  assert.equal(calls.length, 1);
});

test('an import whose filing got no answer in time looks on the board before filing again', () => {
  const list = planImport([{ key: 'a', title: 'task a', body: '## Goal\nx\n\n## Acceptance criteria\n- [ ] y\n', dependsOn: [] }]).create;
  const timedOut = { status: null, stdout: '', stderr: '', timedOut: true };
  const { run, calls } = fakeGh([timedOut]);
  const file = (e, body) => Number(sh('gh', ['issue', 'create', '-R', 'acme/tools', '--title', e.title, '--body-file', '-'], { input: body, run }).out.trim().split('/').pop());
  const r = fileEntries(list, { file, find: (key) => (key === 'a' ? 7 : null) });
  assert.equal(calls.length, 1);
  assert.deepEqual(r.created, [{ key: 'a', issue: 7 }]);
});

test('every gh call has a time limit, git only where it talks to the remote', () => {
  assert.equal(timeLimitFor('gh', ['api', 'graphql']), GH_TIME_LIMIT_MS);
  assert.equal(timeLimitFor('gh', ['issue', 'create']), GH_TIME_LIMIT_MS);
  for (const args of [['fetch', '-q', 'origin'], ['push', '-q', '-u', 'origin', 'HEAD'], ['pull'], ['ls-remote', 'origin']]) {
    assert.equal(timeLimitFor('git', args), GIT_NETWORK_TIME_LIMIT_MS, args.join(' '));
  }
  for (const args of [['status', '--porcelain'], ['worktree', 'list'], ['diff', 'origin/main...HEAD']]) {
    assert.equal(timeLimitFor('git', args), null, args.join(' '));
  }
  // Far above what a healthy call takes (about a second; ten for a thousand issues with their bodies).
  assert.ok(GH_TIME_LIMIT_MS >= 30_000);
});
