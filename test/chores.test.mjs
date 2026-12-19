import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choreBody, choreToFile, parseEvery, readChores } from '../lib/chores.mjs';
import { keyOf } from '../lib/import.mjs';
import { parseFields } from '../lib/model.mjs';
import { CrewError } from '../lib/sh.mjs';

const BRIEF = '## Goal\nThe documentation says what was decided.\n\n## Acceptance criteria\n- [ ] Every decision of the week is in it.\n';
const entry = (over = {}) => ({ key: 'docs', every: '7d', title: 'Bring the documentation in line', body: BRIEF, area: 'docs', ...over });
const read = (list) => readChores(JSON.stringify(list));

test('every is a whole number of minutes, hours or days', () => {
  assert.equal(parseEvery('30m'), 30 * 60_000);
  assert.equal(parseEvery('12h'), 12 * 3_600_000);
  assert.equal(parseEvery('7d'), 7 * 86_400_000);
  assert.equal(parseEvery(' 2 d '), 2 * 86_400_000);
});

test('every refuses anything else', () => {
  for (const bad of ['', '7', 'd', '0d', '1.5h', '-1d', '7w', '7 days', 7, null, undefined]) assert.equal(parseEvery(bad), null, String(bad));
});

test('a complete chore is read with its interval in milliseconds', () => {
  const { chores, problems } = read([entry()]);
  assert.deepEqual(problems, []);
  assert.equal(chores.length, 1);
  assert.equal(chores[0].key, 'docs');
  assert.equal(chores[0].everyMs, 7 * 86_400_000);
});

test('no chores file means no chores and nothing wrong', () => {
  assert.deepEqual(readChores(null), { chores: [], problems: [] });
});

test('a chore whose body is not a complete brief is refused, and the others still count', () => {
  const { chores, problems } = read([entry({ key: 'stub', body: '## Goal\nTidy up.\n' }), entry()]);
  assert.deepEqual(chores.map((c) => c.key), ['docs']);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^Chore "stub" .*Acceptance criteria/);
  assert.throws(() => choreToFile({ chores, problems }, 'stub'), (e) => e instanceof CrewError && /Acceptance criteria/.test(e.message));
});

test('a chore with a bad interval, no title or a duplicate key is refused and named', () => {
  const { chores, problems } = read([entry({ key: 'a', every: 'weekly' }), entry({ key: 'b', title: '' }), entry({ key: 'c' }), entry({ key: 'c' })]);
  assert.deepEqual(chores.map((c) => c.key), ['c']);
  assert.match(problems[0], /^Chore "a" .*"every"/);
  assert.match(problems[1], /^Chore "b" .*"title"/);
  assert.match(problems[2], /^Chore "c" .*twice/);
});

test('a file that is not JSON, or not a list, is reported instead of thrown', () => {
  assert.match(readChores('{ nope').problems[0], /not valid JSON/);
  assert.match(readChores('{"key":"docs"}').problems[0], /must hold a list/);
  assert.deepEqual(readChores('{ nope').chores, []);
});

test('filing a chore that is not in the file says which ones are', () => {
  assert.throws(() => choreToFile(read([entry()]), 'nightly'), /no chore "nightly".*It has: docs/);
});

test('a chore is filed with its key hidden in the body and its area', () => {
  const body = choreBody(read([entry()]).chores[0]);
  assert.equal(keyOf(body), 'docs');
  assert.deepEqual(parseFields(body).area, ['docs']);
  // A brief that names its own area keeps it.
  const own = choreBody(read([entry({ body: `${BRIEF}\n---\nArea: site\n` })]).chores[0]);
  assert.deepEqual(parseFields(own).area, ['site']);
});
