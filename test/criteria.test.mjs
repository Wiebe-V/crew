// Acceptance criteria a worker cannot meet alone (lib/criteria.mjs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { beyondWorker, criteriaOf, criteriaProblems, filedAs } from '../lib/criteria.mjs';
import { requiredChecksNote } from '../lib/model.mjs';

const brief = (items, fields = 'Depends on: none') => `## Goal\n\nSomething.\n\n## Acceptance criteria\n\n${items.map((i) => `- [ ] ${i}`).join('\n')}\n\n---\n${fields}\n`;

// Criteria that use the same words for what the product does.
const CAN = [
  'An order that is approved by the owner moves to "Ready to ship", and the approve button is gone.',
  'The invoice page shows paid and unpaid invoices apart, with a test for each.',
  'The deploy script refuses to run without a version and exits with code 1.',
  '`npm test` passes, and a test shows that a signature by the wrong person is refused.',
  'The bug from #12 no longer happens: opening the page twice sends one request.',
];
const CANNOT = [
  ['The owner has approved the new wording of the home page.', 'approval or a signature by a person'],
  ['The processing agreement is signed by the legal team.', 'approval or a signature by a person'],
  ['A paid run over the full data set stays under 2% errors.', 'a paid run'],
  ['The new version is deployed to production and the page loads there.', 'a deploy'],
  ['The table holds the results of #45.', "another task's result"],
];

test('of ten criteria, the five a worker can meet raise nothing and the five it cannot are each named with why', () => {
  for (const text of CAN) assert.equal(beyondWorker(text), null, text);
  for (const [text, what] of CANNOT) assert.equal(beyondWorker(text), what, text);
  const problems = criteriaProblems(brief([...CAN, ...CANNOT.map(([text]) => text)]));
  assert.equal(problems.length, 5);
  CANNOT.forEach(([text, what], i) => assert.ok(problems[i].includes(`"${text}"`) && problems[i].includes(what), problems[i]));
});

test('more criteria that are a worker\'s to meet, though they speak of approving, paying, deploying or other tasks', () => {
  for (const text of [
    'The approve button is disabled until every field is filled in.',
    'A manager can approve a leave request from the list.',
    'No paid run is started by the tests.',
    'The page warns before a paid run and shows its price.',
    'The dashboard lists which version is deployed on each server.',
    'The lock is released after the last write.',
    'The build works in production mode.',
    'The page greets the manager signed in on it.',
    'Debug output is never shown in production.',
    'The page says “Approved by the owner” under an approved text.',
    'Planner tests for both kinds of outdated branch, and for one that is behind only on other files: that one is reviewed.',
    'A signed request is accepted, an unsigned one gets a 401.',
    'The client signs each request with its key.',
    'Closes the gap that #12 left in the export.',
    'It needs no approval by a person, paid run, deploy or other help.',
  ]) assert.equal(beyondWorker(text), null, text);
});

test('the template a manager writes a brief from raises nothing when its lines are left in', () => {
  const template = readFileSync(new URL('../templates/task.md', import.meta.url), 'utf8');
  assert.ok(criteriaOf(template).length > 0);
  assert.deepEqual(criteriaProblems(template), []);
  // Nor does a section left in make a draft of it: what explains it is no text.
  assert.deepEqual(filedAs(template), { ready: true, why: [] });
});

test('more criteria that are not', () => {
  // Denied in the sentence before, not in this one.
  assert.equal(beyondWorker('Nothing else changes. The new version is deployed to production.'), 'a deploy');
  for (const [text, what] of [
    ['Written approval from the security team is in the pull request.', 'approval'],
    ['Approved by a designer.', 'approval'],
    ['Accuracy is measured with a paid run on the large model.', 'a paid run'],
    ['Deployed to staging.', 'a deploy'],
    ['The import runs in production for a day without errors.', 'a deploy'],
    ['The old table is dropped once #45 has merged.', 'another task'],
    ["The limits follow another task's findings.", 'another task'],
  ]) assert.ok(beyondWorker(text)?.startsWith(what), text);
});

test('the result of a task it depends on is there when it starts', () => {
  const item = 'The table holds the results of #45.';
  assert.deepEqual(criteriaProblems(brief([item], 'Depends on: #45')), []);
  assert.equal(criteriaProblems(brief([item], 'Depends on: #46')).length, 1);
});

test('a job may deploy and may spend, but cannot sign for a person', () => {
  const items = ['The new version is deployed to production.', 'A paid run over the full set is done.', 'The owner has approved the result.'];
  assert.equal(criteriaProblems(brief(items)).length, 3);
  assert.deepEqual(criteriaProblems(brief(items), { job: true }).map((p) => p.includes('approved the result')), [true]);
});

test('only checklist items of the acceptance criteria are read, each with the lines that continue it', () => {
  const body = `## Context\n\n- [ ] The owner has approved this.\n\n${brief(['The page loads\n  and is deployed to production.', 'It is fast.'])}`;
  assert.deepEqual(criteriaOf(body), ['The page loads and is deployed to production.', 'It is fast.']);
  assert.deepEqual(criteriaOf(''), []);
});

test('crew doctor says what a project without required checks pays, and nothing to one that has them', () => {
  assert.match(requiredChecksNote({ requiredChecks: [] }), /No required checks.*costs a review, a rework and a second review/);
  assert.equal(requiredChecksNote({ requiredChecks: ['ci'] }), null);
});
