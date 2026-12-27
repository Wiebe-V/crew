// An agent may run outside T3 Code, without the tools only T3 Code gives. So where a brief or a role names one, the same
// sentence says what to do without it. A tool is recognised by its form, words joined by underscores (`t3_thread_read`,
// `delegate_task`), so one nobody has used here yet is seen too; and by the words "push notification", which name one
// without its name. CREW_HOME points at a throwaway folder before crew's modules load.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-tools-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const briefs = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG } = await import('../lib/model.mjs');
const { plan } = await import('../lib/plan.mjs');
const { writeState } = await import('../lib/state.mjs');

const TOOL = /\b[a-z0-9]+(?:_[a-z0-9]+)+\b|\bpush notifications?\b/i;
const WITHOUT = /\bif you have (?:that|a) tool\b[^;]*; if not, \w/;
const sentences = (text) => text.split(/\n|(?<=[.!?]\)?) +/);
/**
 * The sentences that name a tool and do not say what to do without it. Every brief prints where crew is installed (`kit`).
 * That path is taken out first: a folder in it may have an underscore in its name, and is no tool.
 */
const stuck = (text, kit = briefs.KIT) => sentences(text.replaceAll(kit, '')).filter((s) => TOOL.test(s) && !WITHOUT.test(s));

const cli = readFileSync(`${briefs.KIT}/bin/crew.mjs`, 'utf8');
const usage = /const usage = '(Usage: crew brief .*)';/.exec(cli)[1];
const REASONS = /--reason ([\w|-]+)/.exec(usage)[1].split('|');

const ctx = { slug: 'o/r' };
// Known to be public, as if GitHub had just said so: a brief says more then, and no brief here asks GitHub.
writeState(ctx.slug, { visibility: { value: 'PUBLIC', at: new Date().toISOString() } });
const NOW = '2026-01-01T12:00:00.000Z';
const task = (number, state = 'ready', over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], createdAt: NOW, updatedAt: NOW, ...over });
const pr = { number: 30, title: 'a change', sha: 'abc1234', verdicts: [{ sha: 'abc0000', result: 'reject' }] };
const board = (issues, over = {}) => ({ now: NOW, issues, prs: [], deps: {}, runs: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null, ...over });
const questions = [{ number: 7, title: 'Which colour?', shown: NOW, thread: 'thread-7' }, { number: 8, title: 'Which size?', shown: null, thread: null }];

/** Every brief by the function that makes it, each in the forms that differ in what they say. */
function every() {
  const plain = { ...DEFAULT_CONFIG };
  const other = { ...DEFAULT_CONFIG, checks: ['npm test'], requiredChecks: ['test'], review: 'read', mergeMethod: 'merge', titlePattern: '^x' };
  const cfgs = [plain, other];
  const alone = board([task(1)]);
  const stacked = board([task(1)], { runs: { 1: [{ role: 'worker', at: NOW, stackOn: { pr: 29, branch: 't/2-x', issue: 2 } }] } });
  const round = (snap) => briefs.roundBrief(ctx, snap, plan(snap, plain).stock);
  const drafts = [task(1, 'draft'), task(2, 'blocked')];
  return {
    workerBrief: cfgs.flatMap((c) => [alone, stacked].flatMap((s) => [briefs.workerBrief(ctx, c, s, task(1)), briefs.workerBrief(ctx, c, s, task(1), [task(3)])])),
    reviewerBrief: cfgs.flatMap((c) => ['OPEN', 'MERGED', 'CLOSED'].map((stackState) => briefs.reviewerBrief(ctx, c, stacked, pr, task(1), [task(3)], { stackState }))),
    reworkBrief: cfgs.flatMap((c) => REASONS.map((reason) => briefs.reworkBrief(ctx, c, stacked, pr, task(1), reason))),
    jobBrief: [briefs.jobBrief(ctx, plain, alone, task(1))],
    jobReviewerBrief: [briefs.jobReviewerBrief(ctx, plain, alone, task(1), { result: 'done', at: NOW }, 2)],
    jobReworkBrief: [briefs.jobReworkBrief(ctx, plain, alone, task(1))],
    inboxBrief: [briefs.inboxBrief(ctx, questions)],
    decideBrief: [briefs.decideBrief(ctx, questions)],
    roundBrief: [round(board(drafts)), round(board(drafts, { escalations: { 2: { stands: true, reason: 'it failed three times' } } }))],
    hunterBrief: [briefs.hunterBrief(ctx, plain, alone, { name: 'lib/', paths: ['lib/'], sha: 'abc1234' }, [{ number: 5, title: 'x', body: '- lib/a.mjs:3 x', state: 'CLOSED', turnedDown: true, dropped: [] }], ['lib/a.mjs:4 costs money'])],
    afterMergeBrief: [briefs.afterMergeBrief(ctx, plain, alone, 'abc1234', '1. Build it.', { since: 'abc0000', commits: [{ sha: 'abc1234', headline: 'a change' }] })],
  };
}

test('a tool named without what to do when it is not there is found, and one named with it is not', () => {
  for (const bad of [
    'Say so in one line and settle the thread (`t3_thread_organize` with `action: "settle"`).',
    'Look in the thread named above (`t3_thread_read`): if they did, leave it.',
    'Send one push notification that says how many questions are waiting, then stop and wait.',
    'Start it with `delegate_task`.',
    'Settle it with `t3_thread_organize` if you have that tool.',
    'Read it with `t3_thread_read`. Settle it with `t3_thread_organize` if you have that tool; if not, just end.',
  ]) assert.equal(stuck(bad).length, 1, bad);
  assert.deepEqual(stuck('Run `crew board`. Settle it with `t3_thread_organize` (`action: "settle"`) if you have that tool; if not, just end.'), []);
});

test('the folder crew is installed in is not taken for a tool, and a tool named beside it is still found', () => {
  const kit = 'C:/Users/some_one/my_tools/crew';
  const moved = (text) => text.replaceAll(briefs.KIT, kit);
  const texts = [briefs.inboxBrief(ctx, questions), briefs.startMessage(briefs.starts.inbox(ctx, questions), briefs.briefCommand('inbox'))].map(moved);
  for (const text of texts) {
    assert.ok(text.includes(`node "${kit}/bin/crew.mjs"`));
    assert.deepEqual(stuck(text, kit), []);
    assert.equal(stuck(`${text}\nRun ${kit}/bin/crew.mjs with \`delegate_task\`.`, kit).length, 1);
  }
});

test('every kind of brief says what to do without each tool it names', () => {
  const made = every();
  // A new kind of brief must be added above, and so must a new word after `crew brief`.
  assert.deepEqual(Object.keys(made).sort(), Object.keys(briefs).filter((name) => name.endsWith('Brief')).sort());
  const printed = [...new Set([...cli.matchAll(/\b(\w+Brief)\(ctx/g)].map((m) => m[1]))];
  assert.deepEqual(printed.sort(), Object.keys(made).sort(), 'what `crew brief` prints');
  const check = (all) => {
    for (const [name, texts] of Object.entries(all)) for (const text of texts) assert.deepEqual(stuck(text), [], name);
  };
  assert.match(made.workerBrief[2], /made from `origin\/t\/2-x`/, 'the stacked form');
  assert.match(made.roundBrief[1], /could not get these done/);
  for (const text of Object.values(made).flat()) assert.match(text, /This repository is PUBLIC/);
  check(made);
  // What a machine's settings add to a brief.
  writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: { cleanupOnStart: true, workerKeys: { 'o/r': 'key' } } }));
  const more = every();
  assert.match(more.workerBrief[0], /as-worker/);
  assert.match(more.roundBrief[0], /crew cleanup/);
  check(more);
});

test('the message an agent is started with names no tool', () => {
  const texts = {
    worker: [task(1), [task(3)]], job: [task(1)], reviewer: [pr], jobReviewer: [task(1)], rework: [pr], chatRework: [pr], jobRework: [task(1)],
    afterMerge: [DEFAULT_CONFIG, 'abc1234'], round: [], hunter: [], decide: [questions], inbox: [questions],
  };
  assert.deepEqual(Object.keys(texts).sort(), Object.keys(briefs.starts).sort());
  for (const [name, args] of Object.entries(texts)) assert.deepEqual(stuck(briefs.startMessage(briefs.starts[name](ctx, ...args), 'crew brief')), [], name);
});

test('the roles of agents that may run outside T3 Code say what to do without each tool they name', () => {
  for (const role of ['manager', 'builder', 'mission', 'worker', 'reviewer', 'hunter', 'after-merge', 'job']) {
    assert.deepEqual(stuck(readFileSync(`${briefs.KIT}/roles/${role}.md`, 'utf8')), [], role);
  }
});

test('the manager\'s texts still name the tools an agent in T3 Code uses', () => {
  const { inboxBrief: [inbox], decideBrief: [decide], roundBrief: [round] } = every();
  const role = readFileSync(`${briefs.KIT}/roles/manager.md`, 'utf8');
  for (const text of [inbox, decide, round, role]) assert.match(text, /this thread is done: settle it with `t3_thread_organize` \(`action: "settle"`\)/);
  for (const text of [inbox, round]) assert.match(text, /one push notification/);
  assert.match(decide, /in the thread named above \(read it with `t3_thread_read`/);
});
