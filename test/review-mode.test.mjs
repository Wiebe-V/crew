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

const { DEFAULT_CONFIG, configProblems, reviewAsked, reviewModeProblem, reviewsByReading } = await import('../lib/model.mjs');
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
  assert.match(text, /"When the review is by reading"/);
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

// ---- a task that asks for its own review (`Review:` line) -----------------------------------------------------------

const RUN_ANY = /Run these yourself\./;
const READ_ANY = /Do not run the checks, and you need not install anything\./;
const PASTE_ANY = /Nobody runs your checks again:/;
/** Which review the three briefs of a pull request describe: they must agree. */
function reviewIn(cfg, lead, others = []) {
  const reviewer = reviewerBrief(ctx, cfg, snap, pr, lead, others);
  const reads = READ_ANY.test(reviewer);
  assert.equal(RUN_ANY.test(reviewer), !reads);
  assert.equal(PASTE_ANY.test(workerBrief(ctx, cfg, snap, lead, others)), reads);
  assert.equal(PASTE_ANY.test(reworkBrief(ctx, cfg, snap, pr, lead, 'review', others)), reads);
  return reads ? 'read' : 'run';
}

test('a `Review:` line is read from its own line, and only "read" makes a review lighter', () => {
  for (const body of ['Review: run', '- **Review:** run\n', 'x\nreview: Run.', 'Review: `run`', 'Review: run, it touches sign-in', 'Review: raed', 'Review: read (only the text)']) assert.equal(reviewAsked(body), 'run', body);
  for (const body of ['Review: read', '**Review**: Read\r\nArea: docs', '* Review: `read`.']) assert.equal(reviewAsked(body), 'read', body);
  for (const body of ['', undefined, null, 'Review:', 'Review:\nArea: docs', 'Review: none', 'Review: —', 'A line `Review: run` does it', 'Reviewer: run']) assert.equal(reviewAsked(body), null, String(body));
});

test('a task\'s `Review:` line decides over the project\'s setting, in all four combinations', () => {
  assert.equal(reviewIn(base, { ...task, review: 'run' }), 'run');
  assert.equal(reviewIn(base, { ...task, review: 'read' }), 'read');
  assert.equal(reviewIn(read, { ...task, review: 'run' }), 'run');
  assert.equal(reviewIn(read, { ...task, review: 'read' }), 'read');
  // A task that asks for what the project does anyway gets the same briefs as one that asks for nothing.
  for (const cfg of [base, read]) {
    const same = { ...task, review: cfg.review };
    assert.equal(reviewerBrief(ctx, cfg, snap, pr, same), reviewerBrief(ctx, cfg, snap, pr, task));
    assert.equal(workerBrief(ctx, cfg, snap, same), workerBrief(ctx, cfg, snap, task));
  }
});

test('the briefs say it is the task that asks, when it asks for another review than the project', () => {
  const running = reviewerBrief(ctx, read, snap, pr, { ...task, review: 'run' });
  assert.match(running, /This project reviews by reading, but #7 asks for a reviewer who runs the checks \(`Review: run`\)\./);
  assert.match(running, RUN);
  const reading = reviewerBrief(ctx, base, snap, pr, { ...task, review: 'read' });
  assert.match(reading, /This task asks for a review by reading \(`Review: read`\)\. Do not run the checks/);
  assert.match(reading, /Judging by reading is what the task asks:/);
  assert.doesNotMatch(reading, /This project reviews by reading/);
  assert.match(workerBrief(ctx, base, snap, { ...task, review: 'read' }), /the reviewer judges by reading, as your task asks, so paste their real output/);
});

test('with several tasks in one pull request, running wins', () => {
  const other = (number, review) => ({ number, title: `Other ${number}`, ...(review ? { review } : {}) });
  // One `Review: run`, wherever it stands in the group.
  assert.equal(reviewIn(read, task, [other(8), other(9, 'run')]), 'run');
  assert.equal(reviewIn(read, { ...task, review: 'run' }, [other(8), other(9, 'read')]), 'run');
  assert.match(reviewerBrief(ctx, read, snap, pr, task, [other(8, 'run'), other(9, 'run')]), /but #8 and #9 ask for a reviewer who runs the checks/);
  assert.equal(reviewIn(read, task, [other(8), other(9, 'read')]), 'read');
  // Where the project runs the checks, a task without the line is one to run them for.
  assert.equal(reviewIn(base, { ...task, review: 'read' }, [other(8)]), 'run');
  assert.equal(reviewIn(base, { ...task, review: 'read' }, [other(8, 'read')]), 'read');
  assert.match(reviewerBrief(ctx, base, snap, pr, { ...task, review: 'read' }, [other(8, 'read')]), /These tasks ask for a review by reading/);
});

test('the template, the README and the roles describe the `Review:` line', () => {
  const file = (path) => readFileSync(`${KIT}/${path}`, 'utf8');
  const template = file('templates/task.md');
  assert.match(template, /"Review: run" .*"Review: read"/);
  // What explains the line must not be read as one, in a brief that kept it.
  assert.equal(reviewAsked(template), null);
  assert.match(file('README.md'), /^Review: run$/m);
  assert.match(file('README.md'), /With several tasks in one pull request, running wins/);
  assert.match(file('roles/manager.md'), /In a project that reviews by reading, write `Review: run` on a task where a mistake is costly/);
  assert.match(file('roles/reviewer.md'), /one that is to be reviewed by running decides for all of it/);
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
  const start = role.indexOf('## When the review is by reading');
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
