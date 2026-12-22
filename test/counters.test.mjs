// The numbers the crew hands out: reading `Takes:`, the counters issue, handing out and telling. Briefs read the
// machine's playbook, so CREW_HOME points at a throwaway folder before crew's modules are loaded.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-counters-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { DEFAULT_CONFIG, marker, parseFields, readMarkers } = await import('../lib/model.mjs');
const { formatCounters, givenNumbers, handOut, owedNumbers, parseCounters, pickCounters, takesProblems } = await import('../lib/counters.mjs');
const { reviewerBrief, workerBrief } = await import('../lib/briefs.mjs');
const { plan } = await import('../lib/plan.mjs');

const body = (takes) => `## Goal\nAdd a table.\n\n---\nArea: db\n${takes === undefined ? '' : `Takes: ${takes}\n`}Depends on: none\n`;

test('Takes: several names, each one number', () => {
  const f = parseFields(body('schema-version, migration'));
  assert.deepEqual(f.takes, [{ name: 'schema-version', count: 1 }, { name: 'migration', count: 1 }]);
  assert.deepEqual(f.badTakes, []);
});

test('Takes: a count with xN, repeats added up, names lower-cased, bullets and bold allowed', () => {
  assert.deepEqual(parseFields(body('migration x2')).takes, [{ name: 'migration', count: 2 }]);
  assert.deepEqual(parseFields(body('Migration x2, migration, schema ×3')).takes, [{ name: 'migration', count: 3 }, { name: 'schema', count: 3 }]);
  assert.deepEqual(parseFields('- **Takes:** `migration`\n').takes, [{ name: 'migration', count: 1 }]);
  // A name that ends in a digit is a name, not a count.
  assert.deepEqual(parseFields(body('box2')).takes, [{ name: 'box2', count: 1 }]);
});

test('Takes: none, or no line at all, takes nothing', () => {
  for (const b of [body(), body('none'), body('')]) {
    const f = parseFields(b);
    assert.deepEqual(f.takes, []);
    assert.deepEqual(f.badTakes, []);
  }
});

test('Takes: an entry that cannot be read is kept as written, to be reported', () => {
  const f = parseFields(body('migration twice, two words x2, schema x0, ok'));
  assert.deepEqual(f.takes, [{ name: 'ok', count: 1 }]);
  assert.deepEqual(f.badTakes, ['migration twice', 'two words x2', 'schema x0']);
  assert.match(takesProblems(f, { ok: 1 }).join(' '), /"migration twice", "two words x2", "schema x0"/);
});

test('the counters issue reads back what it was written with, and its text lines are not counters', () => {
  const text = formatCounters({ migration: 12, 'schema-version': 3 });
  assert.deepEqual(parseCounters(text), { migration: 12, 'schema-version': 3 });
  assert.deepEqual(parseCounters('Some words: about it\n- demo: 5\n* `other`: 0\nnot: a number 4\n'), { demo: 5, other: 0 });
  assert.equal(pickCounters([{ number: 9, kind: 'counters' }, { number: 4, kind: 'counters' }, { number: 1, kind: 'task' }]).number, 4);
});

test('taking numbers moves each counter on by the count asked', () => {
  const { takes } = parseFields(body('migration x2, schema-version'));
  const r = handOut({ migration: 12, 'schema-version': 3, other: 7 }, takes);
  assert.deepEqual(r.took, { migration: [12, 13], 'schema-version': [3] });
  assert.deepEqual(r.numbers, { migration: [12, 13], 'schema-version': [3] });
  assert.deepEqual(r.counters, { migration: 14, 'schema-version': 4, other: 7 });
});

test('a second claim of the same task gives the same numbers and moves no counter', () => {
  const { takes } = parseFields(body('demo'));
  const first = handOut({ demo: 5 }, takes);
  // What `crew claim` writes in its comment, read back as a later claim reads it.
  const comments = [
    { authorAssociation: 'OWNER', createdAt: '2026-01-01T10:00:00Z', body: `Reserved for a worker. ${marker('run', { role: 'worker', at: 'x', numbers: first.numbers })}` },
    { authorAssociation: 'OWNER', createdAt: '2026-01-01T10:01:00Z', body: `A worker has started. ${marker('run', { role: 'worker', at: 'y', ref: 'r1' })}` },
    { authorAssociation: 'OWNER', createdAt: '2026-01-01T11:00:00Z', body: `Released: gone. ${marker('release', { at: 'z' })}` },
  ];
  const given = givenNumbers(readMarkers(comments, 'run'));
  assert.deepEqual(given, { demo: [5] });
  assert.deepEqual(owedNumbers(takes, given), []);
  const again = handOut(first.counters, takes, given);
  assert.deepEqual(again.numbers, { demo: [5] });
  assert.deepEqual(again.took, {});
  assert.deepEqual(again.counters, { demo: 6 });
  // A task given its numbers needs no counter any more.
  assert.deepEqual(takesProblems({ takes }, {}, given), []);
});

test('a task that asks for more after it was given some gets only the difference', () => {
  const { takes } = parseFields(body('demo x3'));
  const r = handOut({ demo: 9 }, takes, { demo: [5] });
  assert.deepEqual(r.took, { demo: [9, 10] });
  assert.deepEqual(r.numbers, { demo: [5, 9, 10] });
  assert.deepEqual(r.counters, { demo: 11 });
});

test('a name without a counter is reported, with the command that sets one', () => {
  const f = parseFields(body('migration, schema'));
  const problems = takesProblems(f, { migration: 1 });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /"schema", which has no counter/);
  assert.match(problems[0], /crew counter set <name> <next free number>/);
  assert.deepEqual(takesProblems(f, { migration: 1, schema: 0 }), []);
  assert.equal(takesProblems(f, null).length, 1);
});

// ---- the planner -------------------------------------------------------------------------------------------------

const NOW = '2026-01-01T12:00:00.000Z';
const readyTask = (number, takes) => ({ number, title: `task ${number}`, kind: 'task', state: 'ready', labels: ['task', 'ready'], deps: [], area: [], priority: false, updatedAt: NOW, ...parseFields(body(takes)) });
const snapWith = (issues, { counters = null, runs = {} } = {}) => ({ now: NOW, issues, prs: [], deps: {}, runs, releases: {}, playbook: null, counters, afterMerge: null });

test('the planner holds a task whose numbers cannot be handed out, and says why', () => {
  const p = plan(snapWith([readyTask(1, 'demo'), readyTask(2, 'none'), readyTask(3, 'demo x2')], { counters: { other: 4 } }), { ...DEFAULT_CONFIG, minStock: 0 });
  assert.deepEqual(p.actions.map((a) => `${a.do}:${a.issue}`), ['start:2']);
  assert.ok(p.notes.some((n) => /Task #1 waits: its numbers cannot be handed out\..*"demo", which has no counter/.test(n)));
  assert.ok(p.notes.some((n) => /Task #3 waits/.test(n)));
});

test('the planner starts it once the counter exists, or when it already holds its numbers', () => {
  assert.deepEqual(plan(snapWith([readyTask(1, 'demo')], { counters: { demo: 5 } }), DEFAULT_CONFIG).actions.map((a) => a.do), ['start']);
  const runs = { 1: [{ role: 'worker', at: NOW, numbers: { demo: [5] } }] };
  assert.deepEqual(plan(snapWith([readyTask(1, 'demo')], { runs }), DEFAULT_CONFIG).actions.map((a) => a.do), ['start']);
});

// ---- the briefs ----------------------------------------------------------------------------------------------------

const ctx = { slug: 'o/r', public: false };
const cfg = { ...DEFAULT_CONFIG, checks: [] };
const pr = { number: 9, sha: 'a'.repeat(40), verdicts: [] };

test("the worker's and the reviewer's brief show the numbers the task was given", () => {
  const task = { number: 7, title: 'Add a table', ...parseFields(body('migration x2, demo')) };
  const snap = { playbook: null, counters: { migration: 14, demo: 6, other: 1 }, runs: { 7: [{ role: 'worker', at: NOW, numbers: { migration: [12, 13], demo: [5] } }] } };
  const worker = workerBrief(ctx, cfg, snap, task);
  assert.match(worker, /these numbers: migration 12, 13; demo 5\. Use exactly these\./);
  assert.match(worker, /Never take a number of a counted kind \(`demo`, `migration`, `other`\) that was not given to you/);
  assert.match(worker, /RESULT: blocked=<which number you need and why>/);
  const reviewer = reviewerBrief(ctx, cfg, snap, pr, task);
  assert.match(reviewer, /these numbers: migration 12, 13; demo 5\./);
  assert.match(reviewer, /A number of a counted kind that was not given to this task .* is a required change: reject it\./);
});

test('a task that asks for numbers but was given none is told not to choose any', () => {
  const task = { number: 7, title: 'Add a table', ...parseFields(body('demo')) };
  const snap = { playbook: null, counters: { demo: 5 }, runs: {} };
  assert.match(workerBrief(ctx, cfg, snap, task), /none were handed out to it\. Do not choose any yourself/);
  assert.match(reviewerBrief(ctx, cfg, snap, pr, task), /none were handed out to it\. .*reject it\./);
});

test('the briefs say nothing about numbers for a task without Takes:', () => {
  const NUMBERS = /number(s)? (of a counted kind|were handed out)|handed this task|Takes/i;
  const task = { number: 7, title: 'Add a page', ...parseFields(body()) };
  const snap = { playbook: null, counters: { demo: 5 }, runs: { 7: [{ role: 'worker', at: NOW }] } };
  assert.doesNotMatch(workerBrief(ctx, cfg, snap, task), NUMBERS);
  assert.doesNotMatch(reviewerBrief(ctx, cfg, snap, pr, task), NUMBERS);
  // Nor for a task as older code built it, with no fields for numbers at all.
  assert.doesNotMatch(workerBrief(ctx, cfg, { playbook: null }, { number: 7, title: 'x' }), NUMBERS);
});
