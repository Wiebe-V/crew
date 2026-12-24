// Briefs for a pull request that covers several tasks. CREW_HOME points at a throwaway folder before crew's modules
// load, so the machine's own playbook and records stay out of the test.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-group-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { KIT, reviewerBrief, reworkBrief, workerBrief } = await import('../lib/briefs.mjs');

const ctx = { slug: 'o/r', public: false };
const cfg = { baseBranch: 'main', branchPrefix: 't/', checks: [], requiredChecks: [], titlePattern: null };
const snap = { playbook: null };
const lead = { number: 12, title: 'Add a field' };
const others = [{ number: 13, title: 'Show the field' }, { number: 14, title: 'Document the field' }];
const pr = { number: 30, sha: 'abc1234', verdicts: [] };

test('a worker brief for a group names every task, has it read each, and hands in with --also', () => {
  const text = workerBrief(ctx, cfg, snap, lead, others);
  assert.match(text, /task #12 "Add a field", together with #13 "Show the field" and #14 "Document the field": one change, in one pull request/);
  assert.match(text, /`crew show 12`, `crew show 13`, `crew show 14`/);
  assert.match(text, /crew submit 12 --also 13,14 --title/);
  // The branch is the first task's.
  assert.match(text, /`t\/12-add-a-field`/);
});

test('a worker brief lists a group in an order that respects its dependencies, whichever task it is started as', () => {
  const first = { ...lead, deps: [] };
  const [second, third] = [{ ...others[0], deps: [12] }, { ...others[1], deps: [13] }];
  assert.match(workerBrief(ctx, cfg, snap, first, [third, second]), /`crew show 12`, `crew show 13`, `crew show 14`.* Do them in this order/);
  const text = workerBrief(ctx, cfg, snap, third, [second, first]);
  assert.match(text, /task #12 "Add a field", together with #13 "Show the field" and #14 "Document the field"/);
  assert.match(text, /`crew show 12`, `crew show 13`, `crew show 14`/);
  // It is claimed, and so branched and handed in, as the task the group was started as.
  assert.match(text, /crew submit 14 --also 13,12 /);
  assert.doesNotMatch(workerBrief(ctx, cfg, snap, lead, others), /Do them in this order/);
});

test('the briefs of a group give the numbers handed to its first task, for the whole pull request', () => {
  const taker = { ...others[0], takes: [{ name: 'migration', count: 1 }] };
  const given = { playbook: null, runs: { 12: [{ role: 'worker', numbers: { migration: [7] } }] }, counters: { migration: 8 } };
  for (const text of [workerBrief(ctx, cfg, given, lead, [taker]), reviewerBrief(ctx, cfg, given, pr, lead, [taker])]) assert.match(text, /these numbers: migration 7\..*\nOne pull request takes one set of numbers/);
  // None were handed out: that is said, also when only a task that goes with the first asks for one.
  assert.match(workerBrief(ctx, cfg, snap, lead, [taker]), /none were handed out/);
});

test('a worker brief for one task is as it was', () => {
  const text = workerBrief(ctx, cfg, snap, lead);
  assert.match(text, /Your whole job is task #12: "Add a field"\./);
  assert.match(text, /crew submit 12 --title/);
  assert.doesNotMatch(text, /--also/);
});

test('a reviewer brief lists every covered task and holds the change to all of their acceptance criteria', () => {
  const text = reviewerBrief(ctx, cfg, snap, pr, lead, others);
  assert.match(text, /complete 3 tasks at once: #12 "Add a field", #13 "Show the field" and #14 "Document the field"/);
  assert.match(text, /only if it meets the acceptance criteria of every one of them/);
  assert.match(text, /Read every task before you read the pull request: `crew show 12`, `crew show 13`, `crew show 14`/);
});

test('a rework brief names every task and resubmits the whole group', () => {
  const text = reworkBrief(ctx, cfg, snap, pr, lead, 'review', others);
  assert.match(text, /Pull request #30 for tasks #12 "Add a field", #13 "Show the field" and #14 "Document the field"/);
  assert.match(text, /crew submit 12 --also 13,14 --comment-file/);
});

test('the roles, the template and the README agree on the size of a task, groups, their numbers and what is ready', () => {
  const file = (path) => readFileSync(`${KIT}/${path}`, 'utf8');
  for (const path of ['roles/manager.md', 'roles/setup.md', 'README.md', 'templates/task.md']) {
    const text = file(path);
    assert.match(text, /[Oo]ne whole feature that one agent builds, with its tests and docs/, path);
    assert.match(text, /## Before this is ready/, path);
    assert.match(text, /[Tt]ogether with/, path);
    assert.match(text, /[Tt]akes?\b/, path);
    assert.match(text, /depend on each other|need from each other/, path);
    assert.doesNotMatch(text, /a day or two of work|cuts? (?:the )?work so|small tasks in the same part/, path);
  }
  for (const path of ['roles/manager.md', 'README.md', 'templates/task.md']) assert.match(file(path), /up to about 4,000 changed lines/, path);
  // What a round does with a low stock.
  assert.match(file('roles/manager.md'), /it does not cut a task to raise the stock/);
  assert.match(file('roles/setup.md'), /it does not cut them finer/);
  assert.match(file('README.md'), /It does not cut work finer to raise the stock/);
  // The example of an import says nothing where the rule does.
  assert.doesNotMatch(file('templates/import.json'), /"ready": true/);
});

test('the roles say how a group is reviewed, done, put together and moved', () => {
  const role = (name) => readFileSync(`${KIT}/roles/${name}.md`, 'utf8');
  assert.match(role('reviewer'), /it passes only if it meets the acceptance criteria of each/);
  assert.match(role('worker'), /hand in with `--also`/);
  assert.match(role('manager'), /`Together with: #13, #14`/);
  assert.match(role('engine'), /Pass `--also <those numbers, comma-separated>`/);
  assert.match(readFileSync(`${KIT}/README.md`, 'utf8'), /^Together with: #\d+$/m);
});
