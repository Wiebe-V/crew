// How deep a review goes (`review` in .crew/config.json), and what the briefs and the reviewer's role say about it.
// Briefs read the machine's playbook, so CREW_HOME points at a throwaway folder before crew's modules are loaded.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-review-mode-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { DEFAULT_CONFIG, configProblems, reviewModeProblem, reviewsByReading } = await import('../lib/model.mjs');
const { KIT, reviewerBrief, reworkBrief, workerBrief } = await import('../lib/briefs.mjs');

const SHA = 'a'.repeat(40);
const ctx = { slug: 'o/r', public: false };
const base = { ...DEFAULT_CONFIG, baseBranch: 'main', checks: ['npm test'], requiredChecks: [] };
const read = { ...base, review: 'read' };
const snap = { playbook: null };
const task = { number: 7, title: 'Make a thing' };
const pr = { number: 9, sha: SHA, verdicts: [] };

const RUN = /Run these yourself\. The worker says they pass; you are the one who finds out:\n- npm test/;
const READ = /This project reviews by reading\. Do not run the checks, and you need not install anything\./;
const PASTE = /Nobody runs your checks again: this project's reviewer judges by reading, so paste their real output/;

test('a project has its reviewers run the checks by default', () => {
  assert.equal(DEFAULT_CONFIG.review, 'run');
  assert.equal(reviewsByReading(base), false);
  // A config written before the key existed has no review at all.
  const { review, ...old } = base;
  assert.equal(reviewsByReading(old), false);
  for (const cfg of [base, old]) {
    const text = reviewerBrief(ctx, cfg, snap, pr, task);
    assert.match(text, RUN);
    assert.doesNotMatch(text, READ);
  }
});

test('with "read" the reviewer is told not to run the checks, and when to reject the worker\'s results', () => {
  const text = reviewerBrief(ctx, read, snap, pr, task);
  assert.doesNotMatch(text, /Run these yourself/);
  assert.match(text, READ);
  assert.match(text, /The worker's own results, in the pull request, are the evidence\. Reject when they are missing, are not of the branch merged with `origin\/main`, or do not show real counts/);
  assert.match(text, /The checks the worker must have run:\n- npm test/);
  assert.match(text, /Judging by reading is what the project asks: for each acceptance criterion, does the change do what it says; is it sound; does it stay inside the task\./);
  assert.match(text, /"When the project reviews by reading"/);
  // Without check commands the reviewer is still not told to run anything.
  const none = reviewerBrief(ctx, { ...read, checks: [] }, snap, pr, task);
  assert.match(none, READ);
  assert.doesNotMatch(none, /Run the tests that cover the change/);
});

test('a value other than "run" or "read" keeps the review that runs the checks', () => {
  for (const bad of ['Read', 'reading', '', null, 1]) assert.match(reviewerBrief(ctx, { ...base, review: bad }, snap, pr, task), RUN, String(bad));
});

test('the worker hears that nobody runs its checks again only with "read"', () => {
  assert.doesNotMatch(workerBrief(ctx, base, snap, task), PASTE);
  assert.doesNotMatch(reworkBrief(ctx, base, snap, pr, task, 'review'), PASTE);
  const worker = workerBrief(ctx, read, snap, task);
  assert.match(worker, PASTE);
  assert.match(worker, /run on your branch merged with the latest `origin\/main`/);
  // Apart from that one sentence, the worker's brief is the same in both modes.
  assert.equal(worker.replace(/\nNobody runs your checks again:[^\n]*\n/, ''), workerBrief(ctx, base, snap, task));
  // A rework may be a new agent that never saw the worker's brief, and its results are what the next round reads.
  assert.match(reworkBrief(ctx, read, snap, pr, task, 'review'), PASTE);
});

test('crew doctor reports any value of "review" other than the two', () => {
  assert.equal(reviewModeProblem(base), null);
  assert.equal(reviewModeProblem(read), null);
  assert.equal(reviewModeProblem({}), null);
  for (const bad of ['Read', 'reading', 'none', '', null, 1, true]) {
    const cfg = { ...base, review: bad };
    assert.match(reviewModeProblem(cfg), /"review" in \.crew\/config\.json is .*; it must be "run" or "read"\./, String(bad));
    // configProblems is what `crew doctor` adds to its list of problems.
    assert.ok(configProblems(cfg).includes(reviewModeProblem(cfg)), String(bad));
  }
  assert.deepEqual(configProblems(base), []);
  assert.deepEqual(configProblems(read), []);
});

test('crew doctor takes its config problems from configProblems', () => {
  const bin = readFileSync(`${KIT}/bin/crew.mjs`, 'utf8');
  const start = bin.search(/^ {2}(async )?doctor\(\{ flags \}\)/m);
  assert.ok(start >= 0);
  const doctor = bin.slice(start, bin.indexOf('  help()', start));
  assert.match(doctor, /problems\.push\(\.\.\.configProblems\(cfg\)\)/);
});

test('the reviewer role says what changes with "read", and what holds in both modes', () => {
  const role = readFileSync(`${KIT}/roles/reviewer.md`, 'utf8');
  const start = role.indexOf('## When the project reviews by reading');
  assert.ok(start >= 0);
  const part = role.slice(start, role.indexOf('\n## ', start + 1));
  assert.match(part, /Only steps 5 and 6 change/);
  assert.match(part, /step 7 always applies/);
  assert.match(part, /the verdict is on the exact commit you read/);
  assert.match(part, /says plainly that nothing was run/);
  // The default review: the verdict is on the commit reviewed, and an approval needs nothing in step 7 to stand.
  assert.match(role, /`crew verdict <pr> --sha <commit you reviewed> --approve/);
  assert.match(role, /nothing in step 7 stands/);
});
