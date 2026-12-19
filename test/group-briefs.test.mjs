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

test('the roles say how a group is reviewed, done, put together and moved', () => {
  const role = (name) => readFileSync(`${KIT}/roles/${name}.md`, 'utf8');
  assert.match(role('reviewer'), /it passes only if it meets the acceptance criteria of each/);
  assert.match(role('worker'), /hand in with `--also`/);
  assert.match(role('manager'), /`Together with: #13, #14`/);
  assert.match(role('engine'), /Pass `--also <those numbers, comma-separated>`/);
  assert.match(readFileSync(`${KIT}/README.md`, 'utf8'), /^Together with: #\d+$/m);
});
