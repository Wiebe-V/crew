import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bodyFor, keyOf, planImport, planUpdates, withKey } from '../lib/import.mjs';
import { parseFields } from '../lib/model.mjs';

const entry = (key, dependsOn = [], over = {}) => ({ key, title: `task ${key}`, body: '## Goal\nx\n\n## Acceptance criteria\n- [ ] y\n', dependsOn, ...over });
const keys = (list) => list.map((e) => e.key);

test('creates dependencies before what depends on them', () => {
  const p = planImport([entry('c', ['b']), entry('b', ['a']), entry('a')]);
  assert.deepEqual(keys(p.create), ['a', 'b', 'c']);
  assert.deepEqual(p.skip, []);
});

test('keeps the given order where dependencies allow', () => {
  const p = planImport([entry('x'), entry('y'), entry('z', ['x'])]);
  assert.deepEqual(keys(p.create), ['x', 'y', 'z']);
});

test('skips what is already on the board, and lets new entries depend on it', () => {
  const existing = new Map([['a', 12]]);
  const p = planImport([entry('a'), entry('b', ['a'])], existing);
  assert.deepEqual(keys(p.create), ['b']);
  assert.deepEqual(p.skip, ['a']);
  assert.deepEqual(parseFields(bodyFor(p.create[0], existing)).deps, [12]);
});

test('a dependency may be given as an issue number', () => {
  const p = planImport([entry('a', ['#7', 9])]);
  assert.deepEqual(parseFields(bodyFor(p.create[0], new Map())).deps, [7, 9]);
});

test('a dependency may be an issue of another repository', () => {
  const p = planImport([entry('b', ['a', 'acme/tools#34']), entry('a')]);
  assert.deepEqual(keys(p.create), ['a', 'b']);
  assert.deepEqual(parseFields(bodyFor(p.create[1], new Map([['a', 5]]))).deps, [5, 'acme/tools#34']);
});

test('an update keeps an outside dependency that was added on the board', () => {
  const e = entry('a', ['#1']);
  const issues = new Map([['a', { number: 10, title: e.title, body: bodyFor(entry('a', ['#1', 'acme/tools#34']), new Map()), state: 'OPEN', labels: ['task', 'ready'] }]]);
  const u = planUpdates([e], issues, new Map([['a', 10]]));
  assert.deepEqual(u.unchanged, ['a']);
});

test('refuses a circle and names it', () => {
  assert.throws(() => planImport([entry('a', ['b']), entry('b', ['c']), entry('c', ['a'])]), /circle: a → b → c → a/);
});

test('refuses a dependency that exists nowhere', () => {
  assert.throws(() => planImport([entry('a', ['ghost'])]), /"a" depends on "ghost"/);
});

test('refuses duplicate keys and incomplete entries', () => {
  assert.throws(() => planImport([entry('a'), entry('a')]), /appears twice/);
  assert.throws(() => planImport([{ key: 'a', title: 't' }]), /needs "key", "title" and "body"/);
});

test('the key travels in the body, hidden, and reads back', () => {
  const body = withKey('## Goal\nx', 'S4-091');
  assert.equal(keyOf(body), 'S4-091');
  assert.equal(keyOf('no key here'), null);
  assert.match(bodyFor(entry('k', []), new Map()), /Depends on: none/);
});

const onBoard = (number, e, numbers, over = {}) => ({ number, title: e.title, body: bodyFor(e, numbers), state: 'OPEN', labels: ['task', 'ready'], ...over });

test('an update rewrites tasks that have not started and leaves the rest alone', () => {
  const a = entry('a', [], { ready: true });
  const b = entry('b', ['a'], { ready: true });
  const c = entry('c', [], { ready: true });
  const d = entry('d', [], { ready: true });
  const numbers = new Map([['a', 1], ['b', 2], ['c', 3], ['d', 4]]);
  const issues = new Map([
    ['a', onBoard(1, a, numbers)],
    ['b', onBoard(2, b, numbers, { labels: ['task', 'in-progress'] })],
    ['c', onBoard(3, c, numbers, { state: 'CLOSED' })],
    ['d', onBoard(4, d, numbers)],
  ]);
  const changed = [{ ...a, title: 'a, reworded' }, { ...b, body: b.body + 'more' }, { ...c, body: 'x' }, d];
  const u = planUpdates(changed, issues, numbers);
  assert.deepEqual(u.update.map((x) => [x.key, x.number, x.title]), [['a', 1, 'a, reworded']]);
  assert.deepEqual(u.inFlight, ['b']);
  assert.deepEqual(u.closed, ['c']);
  assert.deepEqual(u.unchanged, ['d']);
});

test('an update turns a draft stub into a ready task once the file says so', () => {
  const stub = entry('s', [], { body: 'Stub.', ready: false });
  const numbers = new Map([['s', 9]]);
  const issues = new Map([['s', onBoard(9, stub, numbers, { labels: ['task'] })]]);
  const written = entry('s', [], { ready: true });
  const [change] = planUpdates([written], issues, numbers).update;
  assert.equal(change.makeReady, true);
  assert.match(change.body, /## Acceptance criteria/);
  // A blocked task is not silently made ready again.
  const blocked = new Map([['s', onBoard(9, written, numbers, { labels: ['task', 'blocked'] })]]);
  assert.deepEqual(planUpdates([written], blocked, numbers).unchanged, ['s']);
});

test('an update keeps a dependency that was added on the board', () => {
  const a = entry('a');
  const b = entry('b', ['a']);
  const numbers = new Map([['a', 1], ['b', 2]]);
  // #50 is a question a worker raised with `crew ask --blocks 2`; the file knows nothing of it.
  const issues = new Map([['b', onBoard(2, b, numbers, { body: bodyFor(b, numbers, [50]) })]]);
  assert.deepEqual(planUpdates([b], issues, numbers).unchanged, ['b']);
  const [change] = planUpdates([{ ...b, title: 'renamed' }], issues, numbers).update;
  assert.deepEqual(parseFields(change.body).deps, [1, 50]);
});
