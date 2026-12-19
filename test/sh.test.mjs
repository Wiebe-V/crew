import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RETRY_PAUSES_MS, isConnectionFailure, sh } from '../lib/sh.mjs';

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
