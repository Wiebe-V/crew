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
  assert.equal(isWrite(['api', '-X', 'DELETE', 'repos/o/r/issues/3/labels/ready']), true);
  assert.equal(isWrite(['api', '-i', 'repos/o/r/issues', '-H', 'If-None-Match: "x"']), false);
  assert.equal(isWrite(['api', 'repos/o/r/rulesets']), false);
  assert.equal(isWrite(['api', 'graphql', '-f', 'query=...']), false);
  assert.equal(isWrite(['issue', 'list', '--json', 'number']), false);
  assert.equal(isWrite(['pr', 'view', '3']), false);
  assert.equal(isWrite(['label', 'create', 'task']), false);
});

test('a GraphQL query is a read, a GraphQL mutation is a write', () => {
  const body = (query) => JSON.stringify({ query, variables: {} });
  // Given inline, as crew reads issues.
  assert.equal(isWrite(['api', 'graphql', '-f', 'query=query($o: String!) { repository(owner: $o, name: "x") { id } }', '-f', 'o=acme']), false);
  assert.equal(isWrite(['api', 'graphql', '-f', 'query={ viewer { login } }']), false);
  assert.equal(isWrite(['api', 'graphql', '-f', 'query=mutation { addProjectV2ItemById(input: {}) { item { id } } }']), true);
  // Sent as the body, as crew talks to a project.
  assert.equal(isWrite(['api', 'graphql', '--input', '-'], body('query($id: ID!) { node(id: $id) { id } }')), false);
  assert.equal(isWrite(['api', 'graphql', '--input', '-'], body('mutation { m0: updateProjectV2ItemFieldValue(input: {}) { projectV2Item { id } } }')), true);
  assert.equal(isWrite(['api', 'graphql', '--input', '-'], body('  # a comment\n mutation($t: String!) { createProjectV2(input: {title: $t}) { projectV2 { id } } }')), true);
  // The word inside a selection, a string or a comment names no operation.
  assert.equal(isWrite(['api', 'graphql', '--input', '-'], body('query { mutation: viewer { login } search(query: "} mutation {") { issueCount } } # mutation')), false);
  // A body that cannot be read counts as a write: the cautious answer.
  assert.equal(isWrite(['api', 'graphql', '--input', '-'], 'not json'), true);
  assert.equal(isWrite(['api', 'graphql', '--input', '-']), true);
});

test('the guard checks a GraphQL mutation for private terms, and lets a query through', () => {
  const guard = makeOutgoingGuard(terms);
  const body = (query, variables = {}) => JSON.stringify({ query, variables });
  assert.throws(() => guard(['api', 'graphql', '--input', '-'], body('mutation($t: String!) { createProjectV2(input: {title: $t}) { projectV2 { id } } }', { t: 'Acme Billing board' })), /Not sent/);
  assert.doesNotThrow(() => guard(['api', 'graphql', '--input', '-'], body('query($q: String!) { search(query: $q) { issueCount } }', { q: 'Acme Billing' })));
});

test('the guard stops a write that carries a private term, in the text or the arguments', () => {
  const guard = makeOutgoingGuard(terms);
  assert.throws(() => guard(['issue', 'comment', '3', '--body-file', '-'], 'as in Acme Billing'), /Not sent.*"Acme Billing"/s);
  assert.throws(() => guard(['issue', 'create', '--title', 'Port the fix from acme billing'], ''), /Not sent/);
  assert.doesNotThrow(() => guard(['issue', 'comment', '3', '--body-file', '-'], 'a clean sentence'));
  // Reading is never blocked, whatever it mentions.
  assert.doesNotThrow(() => guard(['issue', 'list', '--search', 'Acme Billing'], undefined));
});

test('a term is found in text sent as JSON, where a quote and a backslash are written differently', () => {
  const guard = makeOutgoingGuard(parseTerms('the "blue" shop\nd:\\work'));
  const post = (body) => () => guard(['api', '-X', 'POST', 'repos/o/r/issues/3/comments', '--input', '-'], JSON.stringify({ body }));
  assert.throws(post('as in the "Blue" shop'), /Not sent/);
  assert.throws(post('it is in D:\\work'), /Not sent/);
  assert.doesNotThrow(post('a "clean" sentence'));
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
