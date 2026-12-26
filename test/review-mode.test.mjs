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

const { DEFAULT_CONFIG, configProblems, reviewAsked, reviewModeProblem, reviewsByReading, testerOf } = await import('../lib/model.mjs');
const { KIT, builderFacts, reviewerBrief, reworkBrief, workerBrief } = await import('../lib/briefs.mjs');

const SHA = 'a'.repeat(40);
const ctx = { slug: 'o/r', public: false };
const read = { ...DEFAULT_CONFIG, baseBranch: 'main', checks: ['npm test'], requiredChecks: [] };
const base = { ...read, review: 'run' };
const github = { ...read, requiredChecks: ['test'] };
const snap = { playbook: null };
const task = { number: 7, title: 'Make a thing' };
const pr = { number: 9, sha: SHA, verdicts: [] };

const TESTS = /You are the one who tests this work/;
const NO_CHECKS = /run no checks before you hand in/;
const BY_READING = /This review is by reading\. Run no checks and install nothing/;

test('one step tests: GitHub, else the worker, else a reviewer who was asked to', () => {
  assert.equal(DEFAULT_CONFIG.review, 'read');
  assert.equal(testerOf(github), 'github');
  assert.equal(testerOf({ ...github, review: 'run' }), 'github');
  assert.equal(testerOf(read), 'worker');
  assert.equal(testerOf(base), 'reviewer');
  assert.equal(testerOf(github, [task, { ...task, review: 'run' }]), 'reviewer');
  // A config written before the key existed, and one with a typing error.
  const { review, ...old } = read;
  assert.equal(testerOf(old), 'worker');
  for (const bad of ['Read', 'reading', '', null, 1]) assert.equal(testerOf({ ...read, review: bad }), 'reviewer', String(bad));
  assert.deepEqual([github, read, base].map((c) => reviewsByReading(c)), [true, true, false]);
});

test('exactly one of the briefs tells its reader to test, and the others not to', () => {
  for (const [cfg, tester] of [[github, 'github'], [read, 'worker'], [base, 'reviewer']]) {
    const builders = [workerBrief(ctx, cfg, snap, task), builderFacts(ctx, cfg)];
    // What a `Review:` line on the task would change comes after it, and has a test of its own.
    for (const text of builders.map((b) => b.split('Only when the task you build')[0])) {
      assert.equal(TESTS.test(text), tester === 'worker', tester);
      assert.equal(NO_CHECKS.test(text), tester !== 'worker', tester);
      assert.equal(/- npm test/.test(text), tester === 'worker', tester);
    }
    const reviewer = reviewerBrief(ctx, cfg, snap, pr, task);
    assert.equal(TESTS.test(reviewer), tester === 'reviewer', tester);
    assert.equal(BY_READING.test(reviewer), tester !== 'reviewer', tester);
  }
  assert.match(workerBrief(ctx, github, snap, task), /GitHub tests this work, on the pull request: `test`\./);
  assert.match(reviewerBrief(ctx, github, snap, pr, task), /do not ask for results/);
});

test('a chat that builds is told who tests when its task has a `Review:` line, as `testerOf` says', () => {
  for (const cfg of [github, read, base]) {
    for (const review of ['run', 'read']) {
      const tester = testerOf(cfg, [{ ...task, review }]);
      const [usual, ...lines] = builderFacts(ctx, cfg).split('Only when the task you build has the line ');
      const holds = lines.find((l) => l.startsWith(`\`Review: ${review}\``)) ?? usual;
      assert.equal(TESTS.test(holds), tester === 'worker', `${testerOf(cfg)} ${review}`);
      assert.equal(NO_CHECKS.test(holds), tester !== 'worker', `${testerOf(cfg)} ${review}`);
      assert.equal(TESTS.test(reviewerBrief(ctx, cfg, snap, pr, { ...task, review })), tester === 'reviewer');
    }
  }
});

test('a worker who tests does it once: not again to hand in, and after a rejection only what it mends', () => {
  assert.match(workerBrief(ctx, read, snap, task), /Run these once, when the work is finished[^]*Do not run them again to hand in/);
  const again = reworkBrief(ctx, read, snap, pr, task, 'review');
  assert.match(again, /Run only the tests of what you mend now/);
  assert.doesNotMatch(again, /- npm test/);
  for (const cfg of [github, base]) assert.match(reworkBrief(ctx, cfg, snap, pr, task, 'review'), NO_CHECKS);
  // Without check commands the reviewer is still not told to run anything.
  assert.match(reviewerBrief(ctx, { ...read, checks: [] }, snap, pr, task), BY_READING);
});

// ---- a task that asks for its own review (`Review:` line) -----------------------------------------------------------

/** Which review the three briefs of a pull request describe: they must agree. */
function reviewIn(cfg, lead, others = []) {
  const reviewer = reviewerBrief(ctx, cfg, snap, pr, lead, others);
  const reads = BY_READING.test(reviewer);
  assert.equal(TESTS.test(reviewer), !reads);
  assert.equal(TESTS.test(workerBrief(ctx, cfg, snap, lead, others)), reads);
  assert.equal(TESTS.test(reworkBrief(ctx, cfg, snap, pr, lead, 'review', others)), reads);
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
});

test('the reviewer hears that it is the task that asks for a run, and what GitHub covered already', () => {
  const running = reviewerBrief(ctx, github, snap, pr, { ...task, review: 'run' });
  assert.match(running, /#7 asks for a reviewer who runs the checks \(`Review: run`\)/);
  assert.match(running, /do not run again what they cover: `test`/);
});

test('with several tasks in one pull request, running wins', () => {
  const other = (number, review) => ({ number, title: `Other ${number}`, ...(review ? { review } : {}) });
  // One `Review: run`, wherever it stands in the group.
  assert.equal(reviewIn(read, task, [other(8), other(9, 'run')]), 'run');
  assert.equal(reviewIn(read, { ...task, review: 'run' }, [other(8), other(9, 'read')]), 'run');
  assert.match(reviewerBrief(ctx, read, snap, pr, task, [other(8, 'run'), other(9, 'run')]), /#8 and #9 ask for a reviewer who runs the checks/);
  assert.equal(reviewIn(read, task, [other(8), other(9, 'read')]), 'read');
  // Where the project runs the checks, a task without the line is one to run them for.
  assert.equal(reviewIn(base, { ...task, review: 'read' }, [other(8)]), 'run');
  assert.equal(reviewIn(base, { ...task, review: 'read' }, [other(8, 'read')]), 'read');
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
