import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineState, missedOnHead, normalisePr, pickPlaybook, sinceGood } from '../lib/snapshot.mjs';

const issue = (number, kind) => ({ number, kind });

test('the snapshot has no playbook when no open issue is one', () => {
  assert.equal(pickPlaybook([issue(4, 'task'), issue(5, 'other')]), null);
});

test('with two open playbooks the snapshot picks the oldest, as crew playbook does, whatever the listing order', () => {
  // `gh issue list` returns the newest first.
  assert.equal(pickPlaybook([issue(24, 'playbook'), issue(9, 'task'), issue(1, 'playbook')]).number, 1);
  assert.equal(pickPlaybook([issue(1, 'playbook'), issue(24, 'playbook')]).number, 1);
});

const c = (sha, marked) => ({ sha: sha.repeat(40), marked });

test('a head without an after-merge status after an earlier commit with one missed its steps', () => {
  assert.deepEqual(missedOnHead([c('a', false), c('b', false), c('c', true)]), { sha: 'a'.repeat(40), missed: true });
});

test('a head without an after-merge status in a branch that never had one missed nothing', () => {
  assert.deepEqual(missedOnHead([c('a', false), c('b', false)]), { sha: 'a'.repeat(40), missed: false });
  assert.deepEqual(missedOnHead([]), { sha: null, missed: false });
});

test('a head that has a status by the time the history is read missed nothing', () => {
  assert.deepEqual(missedOnHead([c('a', true), c('b', true)]), { sha: 'a'.repeat(40), missed: false });
});

// A commit of the history as `afterMergeHistory` reads it.
const h = (sha, result, note = null) => ({ sha: sha.repeat(40), marked: result != null, result, note, headline: `commit ${sha}` });

test('the branch is broken while the newest verdict on the code is broken, whatever runs above it', () => {
  assert.deepEqual(lineState([h('a', 'broken', 'tests fail'), h('b', 'success')]), { state: 'broken', sha: 'a'.repeat(40), note: 'tests fail' });
  // A fix merged on top: its steps are queued, running, could not run, or were never queued. None of that is a verdict.
  for (const head of ['queued', 'running', 'blocked', 'other', null]) {
    assert.deepEqual(lineState([h('c', head), h('a', 'broken', 'tests fail'), h('b', 'success')]).state, 'broken', String(head));
  }
  assert.deepEqual(lineState([h('c', 'success'), h('a', 'broken')]), { state: 'ok', sha: 'c'.repeat(40), note: null });
  assert.equal(lineState([h('c', 'blocked'), h('a', null)]), null);
  assert.equal(lineState([]), null);
});

test('the merges since the last good commit are listed from the broken one back', () => {
  const history = [h('d', 'queued'), h('c', 'broken'), h('b', null), h('a', 'success'), h('z', 'broken')];
  assert.deepEqual(sinceGood(history, 'c'.repeat(40)), {
    commits: [
      { sha: 'c'.repeat(40), headline: 'commit c' },
      { sha: 'b'.repeat(40), headline: 'commit b' },
    ],
    good: 'a'.repeat(40),
  });
  // Not within the history read, or no good commit in it.
  assert.deepEqual(sinceGood(history, 'f'.repeat(40)), { commits: [], good: null });
  assert.deepEqual(sinceGood([h('c', 'broken')], 'c'.repeat(40)), { commits: [{ sha: 'c'.repeat(40), headline: 'commit c' }], good: null });
});

const rawPr = (over = {}) => ({ number: 30, title: 'pr', url: 'u', headRefName: 't/12-three-things', headRefOid: 'abc', isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', comments: [], statusCheckRollup: [], closingIssuesReferences: [], body: '', ...over });
const prCfg = { branchPrefix: 't/' };

test('a pull request that closes three tasks carries all three, in the order written', () => {
  // GitHub links all three, but lists them in its own order.
  const linked = [{ number: 12 }, { number: 13 }, { number: 14 }];
  const raw = rawPr({ headRefName: 'three-things', body: 'Three small things.\n\nCloses #14, #12, #13\n', closingIssuesReferences: linked });
  const pr = normalisePr(raw, prCfg, new Set([12, 13, 14]));
  assert.deepEqual(pr.issues, [14, 12, 13]);
  assert.equal(pr.issue, 14);
  // A worker's branch names the task it was started on: that one leads, the rest keep the order written.
  const fromWorker = normalisePr({ ...raw, headRefName: 't/13-three-things' }, prCfg, new Set([12, 13, 14]));
  assert.deepEqual([fromWorker.issue, fromWorker.issues], [13, [13, 14, 12]]);
});

test('a closing keyword quoted in code, in a comment or in passing covers no task and does not move the lead', () => {
  const body = [
    '- crew submit now appends `Closes #29` when missing.',
    '- This does not resolve #31; it stays open.',
    '',
    '```',
    'Closes #32',
    '```',
    '<!-- fixes #33 -->',
    '',
    'Closes #30',
  ].join('\r\n');
  const pr = normalisePr(rawPr({ headRefName: 't/30-x', body, closingIssuesReferences: [{ number: 30 }] }), prCfg, new Set([29, 30, 31, 32, 33]));
  assert.deepEqual([pr.issue, pr.issues], [30, [30]]);
});

test('a pull request covers only the open tasks GitHub links, and falls back on its branch', () => {
  const tasks = new Set([12, 13, 15]);
  // #12 is written but not linked, #99 is not a task: only #15 is covered, and the branch's #12 does not lead.
  const one = normalisePr(rawPr({ body: 'Fixes #12 and #99', closingIssuesReferences: [{ number: 15 }, { number: 99 }] }), prCfg, tasks);
  assert.deepEqual([one.issue, one.issues], [15, [15]]);
  const bare = normalisePr(rawPr({ body: 'No keywords here.' }), prCfg, tasks);
  assert.deepEqual([bare.issue, bare.issues], [12, [12]]);
  const none = normalisePr(rawPr({ headRefName: 'other' }), prCfg, tasks);
  assert.deepEqual([none.issue, none.issues], [null, []]);
});
