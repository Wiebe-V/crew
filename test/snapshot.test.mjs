import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CrewError } from '../lib/sh.mjs';
import { editLabels, lastAfterMergeStart, lineState, missedOnHead, normalisePr, pickPlaybook, sinceGood, setState, sinceLastRun } from '../lib/snapshot.mjs';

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
  // A note its agent left on steps that succeeded is kept; the words crew records without one are not a note.
  assert.equal(lineState([h('d', 'queued'), h('c', 'success', 'old images not removed')]).note, 'old images not removed');
  for (const words of ['The after-merge steps succeeded', 'baseline']) assert.equal(lineState([h('c', 'success', words)]).note, null);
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

// Every status of a commit, newest first, as GitHub lists them.
const st = (state, description, at) => ({ context: 'crew/after-merge', state, description, created_at: at });

test('the last start of the after-merge steps is read from the newest commit whose steps ran', () => {
  const statuses = {
    ['c'.repeat(40)]: [st('success', 'deployed', '2026-01-01T11:40:00Z'), st('pending', 'running', '2026-01-01T11:00:00Z'), st('pending', 'queued', '2026-01-01T10:59:00Z')],
    ['a'.repeat(40)]: [st('pending', 'queued', '2026-01-01T11:50:00Z')],
  };
  const read = [];
  const of = (sha) => (read.push(sha[0]), statuses[sha] ?? []);
  // Queued commits above it, waiting for a batch, are passed over; nothing older is read.
  const history = [h('a', 'queued'), h('b', 'queued'), h('c', 'success'), h('d', 'success')];
  assert.deepEqual(lastAfterMergeStart(history, of), { sha: 'c'.repeat(40), at: '2026-01-01T11:00:00Z' });
  assert.deepEqual(read, ['a', 'c']);
  // Steps queued again by hand on a head that ran them before: the head's own start.
  statuses['a'.repeat(40)].push(st('error', 'blocked: down', '2026-01-01T11:30:00Z'), st('pending', 'running', '2026-01-01T11:20:00Z'));
  assert.deepEqual(lastAfterMergeStart(history, of), { sha: 'a'.repeat(40), at: '2026-01-01T11:20:00Z' });
  // A baseline never ran, and a commit marked without a start (set by hand) gives no time: nothing to wait from.
  assert.equal(lastAfterMergeStart([h('b', 'queued'), h('c', 'success', 'baseline')], of), null);
  assert.equal(lastAfterMergeStart([h('e', 'success')], () => [st('success', 'done by hand', '2026-01-01T11:00:00Z')]), null);
  assert.equal(lastAfterMergeStart([h('a', null), h('b', null)], of), null);
  assert.equal(lastAfterMergeStart([], of), null);
});

test('the merges a run of the after-merge steps covers reach back to the last commit whose steps ran', () => {
  const history = [h('d', 'queued'), h('c', null), h('b', 'queued'), h('a', 'success'), h('z', 'success')];
  assert.deepEqual(sinceLastRun(history, 'd'.repeat(40)), {
    commits: [
      { sha: 'd'.repeat(40), headline: 'commit d' },
      { sha: 'c'.repeat(40), headline: 'commit c' },
      { sha: 'b'.repeat(40), headline: 'commit b' },
    ],
    since: 'a'.repeat(40),
  });
  // After every merge, as before: the commit alone.
  assert.deepEqual(sinceLastRun([h('d', 'queued'), h('c', 'blocked')], 'd'.repeat(40)), { commits: [{ sha: 'd'.repeat(40), headline: 'commit d' }], since: 'c'.repeat(40) });
  assert.deepEqual(sinceLastRun(history, 'f'.repeat(40)), { commits: [], since: null });
  assert.deepEqual(sinceLastRun([h('d', 'queued'), h('c', null)], 'd'.repeat(40)).since, null);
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

test('a hand-in on a pull request is read only from someone with write access', () => {
  const handIn = (authorAssociation) => ({ body: 'Handed in again. <!-- crew:handed-in {"sha":"abc","at":"2026-01-01T11:00:00.000Z"} -->', createdAt: '2026-01-01T11:00:00.000Z', authorAssociation });
  const stranger = normalisePr(rawPr({ comments: [handIn('NONE'), handIn('CONTRIBUTOR')] }), prCfg, new Set([12]));
  assert.deepEqual(stranger.handIns, []);
  const owner = normalisePr(rawPr({ comments: [handIn('OWNER')] }), prCfg, new Set([12]));
  assert.deepEqual(owner.handIns, [{ sha: 'abc', at: '2026-01-01T11:00:00.000Z' }]);
});

/** Labels on issue 12 as GitHub keeps them, and the calls that change them. `meanwhile` is taken off by someone else. */
function labelled(names, meanwhile = null) {
  let now = names;
  const calls = [];
  const run = (method, path, body) => {
    calls.push(`${method} ${path.replace('repos/o/r/issues/12/', '')}${body ? ` ${body.labels}` : ''}`);
    if (method === 'POST') now = [...new Set([...now, ...body.labels])];
    if (method === 'PUT') now = body.labels;
    if (method === 'DELETE') {
      const gone = decodeURIComponent(path.split('/').pop());
      if (gone === meanwhile) throw new CrewError('gh api\ngh: Label does not exist (HTTP 404)');
      now = now.filter((n) => n !== gone);
    }
    return now.map((name) => ({ name }));
  };
  return { run, calls, now: () => now };
}

test('a task gets its new state in one request, and labels that are no state stay', () => {
  const l = labelled(['task', 'ready', 'priority']);
  setState({ slug: 'o/r' }, 12, 'in-progress', l.run);
  assert.deepEqual(l.calls, ['GET labels?per_page=100', 'PUT labels task,priority,in-progress']);
  assert.deepEqual(l.now(), ['task', 'priority', 'in-progress']);
  // One that is in that state already is not written.
  setState({ slug: 'o/r' }, 12, 'in-progress', l.run);
  assert.equal(l.calls.filter((c) => c.startsWith('PUT')).length, 1);
  // A draft has no state label.
  setState({ slug: 'o/r' }, 12, 'draft', l.run);
  assert.deepEqual(l.now(), ['task', 'priority']);
});

test('a label someone else took off meanwhile is no failure, and any other error is', () => {
  const l = labelled(['task', 'ready'], 'ready');
  assert.doesNotThrow(() => editLabels({ slug: 'o/r' }, 12, { remove: ['ready', 'blocked'] }, l.run));
  assert.deepEqual(l.calls, ['GET labels?per_page=100', 'DELETE labels/ready']);
  const down = (method) => {
    if (method === 'DELETE') throw new CrewError('gh api\ngh: Server Error (HTTP 502)');
    return [{ name: 'ready' }];
  };
  assert.throws(() => editLabels({ slug: 'o/r' }, 12, { remove: ['ready'] }, down), /502/);
});
