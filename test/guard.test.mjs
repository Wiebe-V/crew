import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findPrivate, isWrite, makeOutgoingGuard, parseTerms, privateTerms } from '../lib/guard.mjs';

const terms = parseTerms(`
# projects
Acme Billing
/[A-Za-z]:[\\\\/]+Users[\\\\/]/
/\\bstaging-\\d+\\b/
`);

test('terms are plain text or regular expressions, and case never matters', () => {
  assert.equal(terms.length, 3);
  assert.deepEqual(findPrivate('see the ACME billing repo', terms), ['Acme Billing']);
  assert.deepEqual(findPrivate('ran it in C:/Users/someone/x', terms), ['/[A-Za-z]:[\\\\/]+Users[\\\\/]/']);
  assert.deepEqual(findPrivate('ran it in c:\\Users\\someone', terms), ['/[A-Za-z]:[\\\\/]+Users[\\\\/]/']);
  assert.deepEqual(findPrivate('deployed to staging-2', terms), ['/\\bstaging-\\d+\\b/']);
  assert.deepEqual(findPrivate('nothing private here', terms), []);
  assert.deepEqual(findPrivate(undefined, terms), []);
});

test('plain terms are not treated as patterns', () => {
  const [t] = parseTerms('a.b (c)');
  assert.deepEqual(findPrivate('xa.b (c)x', [t]), ['a.b (c)']);
  assert.deepEqual(findPrivate('aXb c', [t]), []);
});

test('a broken pattern is reported, not ignored', () => {
  assert.throws(() => parseTerms('/(/'), /not a valid regular expression/);
});

test('only calls that change something on GitHub are checked', () => {
  assert.equal(isWrite(['issue', 'create', '-R', 'o/r', '--title', 'x']), true);
  assert.equal(isWrite(['issue', 'comment', '3', '--body-file', '-']), true);
  assert.equal(isWrite(['pr', 'edit', '3', '--title', 'x']), true);
  assert.equal(isWrite(['api', '-X', 'POST', 'repos/o/r/statuses/abc', '--input', '-']), true);
  assert.equal(isWrite(['api', 'repos/o/r/rulesets']), false);
  assert.equal(isWrite(['api', 'graphql', '-f', 'query=...']), false);
  assert.equal(isWrite(['issue', 'list', '--json', 'number']), false);
  assert.equal(isWrite(['pr', 'view', '3']), false);
  assert.equal(isWrite(['label', 'create', 'task']), false);
});

test('the guard stops a write that carries a private term, in the text or the arguments', () => {
  const guard = makeOutgoingGuard(terms);
  assert.throws(() => guard(['issue', 'comment', '3', '--body-file', '-'], 'as in Acme Billing'), /Not sent.*"Acme Billing"/s);
  assert.throws(() => guard(['issue', 'create', '--title', 'Port the fix from acme billing'], ''), /Not sent/);
  assert.doesNotThrow(() => guard(['issue', 'comment', '3', '--body-file', '-'], 'a clean sentence'));
  // Reading is never blocked, whatever it mentions.
  assert.doesNotThrow(() => guard(['issue', 'list', '--search', 'Acme Billing'], undefined));
});

test("nothing tracked in this repository matches this machine's private terms", (t) => {
  const mine = privateTerms();
  if (!mine.length) return t.skip('no private terms on this machine');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const leaks = [];
  for (const f of files) {
    if (/\.(png|jpg|jpeg|gif|ico|woff2?)$/i.test(f)) continue;
    const hits = findPrivate(readFileSync(join(root, f), 'utf8'), mine);
    if (hits.length) leaks.push(`${f}: ${hits.join(', ')}`);
  }
  assert.deepEqual(leaks, []);
});
