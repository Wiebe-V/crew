import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../lib/model.mjs';
import { plan } from '../lib/plan.mjs';
import { STATUSES, SYNC_EVERY_MS, boardChanges, missingOptions, parseProjectRef, statusOf, syncBeforePlan, syncDue, withNote } from '../lib/project.mjs';

const REPO = 'acme/tools';
const issue = (number, labels, state = 'OPEN') => ({ id: `I_${number}`, number, labels: labels.map((name) => ({ name })), state });
const item = (number, status, over = {}) => ({ id: `PVTI_${number}`, type: 'ISSUE', repo: REPO, number, state: 'OPEN', status, ...over });

// ---- the status of one issue -----------------------------------------------------------------------------------

test('a task shows its state label, and a task without one is a draft', () => {
  assert.equal(statusOf(issue(1, ['task'])), 'Draft');
  assert.equal(statusOf(issue(2, ['task', 'ready'])), 'Ready');
  assert.equal(statusOf(issue(3, ['task', 'in-progress'])), 'In progress');
  assert.equal(statusOf(issue(4, ['task', 'in-review', 'priority'])), 'In review');
  assert.equal(statusOf(issue(5, ['task', 'blocked'])), 'Blocked');
});

test('an open question is waiting on the owner, and anything closed is done', () => {
  assert.equal(statusOf(issue(6, ['needs-owner'])), 'Waiting on you');
  assert.equal(statusOf(issue(7, ['needs-owner', 'asked'])), 'Waiting on you');
  assert.equal(statusOf(issue(8, ['needs-owner', 'decision'], 'CLOSED')), 'Done');
  assert.equal(statusOf(issue(9, ['task', 'in-review'], 'CLOSED')), 'Done');
});

test('the seven outcomes are the seven options, and other open issues have none', () => {
  const outcomes = new Set([['task'], ['task', 'ready'], ['task', 'in-progress'], ['task', 'in-review'], ['task', 'blocked'], ['needs-owner']].map((l) => statusOf(issue(1, l))));
  outcomes.add(statusOf(issue(1, ['task'], 'CLOSED')));
  assert.deepEqual([...outcomes].sort(), [...STATUSES].sort());
  assert.equal(statusOf(issue(1, ['playbook'])), null);
  assert.equal(statusOf(issue(1, [])), null);
  // gh gives labels as objects; plain names work too.
  assert.equal(statusOf({ labels: ['task', 'ready'], state: 'OPEN' }), 'Ready');
});

// ---- what must change on the board --------------------------------------------------------------------------------

test('a task missing from the board is added with its status', () => {
  assert.deepEqual(boardChanges(REPO, [issue(1, ['task', 'ready'])], []), { add: [{ contentId: 'I_1', number: 1, status: 'Ready' }], set: [] });
});

test('a task whose status changed is set, and one that did not change produces nothing', () => {
  const issues = [issue(1, ['task', 'in-review']), issue(2, ['task', 'ready']), issue(3, ['needs-owner'])];
  const items = [item(1, 'In progress'), item(2, 'Ready'), item(3, 'Waiting on you')];
  assert.deepEqual(boardChanges(REPO, issues, items), { add: [], set: [{ itemId: 'PVTI_1', number: 1, status: 'In review' }] });
  assert.deepEqual(boardChanges(REPO, issues.slice(1), items), { add: [], set: [] });
});

test('an item without a status is given one', () => {
  assert.deepEqual(boardChanges(REPO, [issue(1, ['task'])], [item(1, null)]).set, [{ itemId: 'PVTI_1', number: 1, status: 'Draft' }]);
});

test('items of another repository and draft items are never touched', () => {
  const items = [
    item(1, 'Ready', { repo: 'acme/other' }),
    item(2, 'Ready', { repo: 'acme/other', state: 'CLOSED' }),
    { id: 'PVTI_d', type: 'DRAFT_ISSUE', repo: null, number: null, state: null, status: 'Blocked' },
    item(3, 'Ready', { type: 'PULL_REQUEST', state: 'MERGED' }),
  ];
  // Issue 1 of this repository has the same number as the other repository's item: it is still added.
  const { add, set } = boardChanges(REPO, [issue(1, ['task', 'blocked'])], items);
  assert.deepEqual(add, [{ contentId: 'I_1', number: 1, status: 'Blocked' }]);
  assert.deepEqual(set, []);
});

test('the repository name is compared without regard to case', () => {
  assert.deepEqual(boardChanges('Acme/Tools', [issue(1, ['task', 'ready'])], [item(1, 'Ready')]), { add: [], set: [] });
});

test('a closed task on the board becomes done; one that is not on the board is not added', () => {
  // Closed issues the board shows but the open list does not: the item itself says the issue closed.
  const items = [item(1, 'In review', { state: 'CLOSED' }), item(2, 'Done', { state: 'CLOSED' })];
  assert.deepEqual(boardChanges(REPO, [], items), { add: [], set: [{ itemId: 'PVTI_1', number: 1, status: 'Done' }] });
  // A closed task the caller passes in, on the board and off it.
  const closed = [issue(3, ['task', 'in-review'], 'CLOSED'), issue(4, ['task'], 'CLOSED')];
  assert.deepEqual(boardChanges(REPO, closed, [item(3, 'In review')]), { add: [], set: [{ itemId: 'PVTI_3', number: 3, status: 'Done' }] });
});

test('an open issue on the board that is no longer a task or a question is left alone', () => {
  assert.deepEqual(boardChanges(REPO, [issue(1, ['playbook'])], [item(1, 'Ready')]), { add: [], set: [] });
  assert.deepEqual(boardChanges(REPO, [], [item(1, 'Ready')]), { add: [], set: [] });
});

// ---- the project's setup --------------------------------------------------------------------------------------------

test('options missing from the Status field are named', () => {
  const options = Object.fromEntries(STATUSES.map((s) => [s, `id-${s}`]));
  assert.deepEqual(missingOptions({ status: { id: 'F', options } }), []);
  delete options['Waiting on you'];
  assert.deepEqual(missingOptions({ status: { id: 'F', options } }), ['Waiting on you']);
  assert.deepEqual(missingOptions({ status: null }), STATUSES);
});

test('--project takes owner/number', () => {
  assert.deepEqual(parseProjectRef('octo-cat/12'), { owner: 'octo-cat', number: 12 });
  assert.throws(() => parseProjectRef('octo-cat'), /owner>\/<number/);
  assert.throws(() => parseProjectRef(true), /owner>\/<number/);
});

// ---- the sync in `crew next` ------------------------------------------------------------------------------------------

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const PROJECT = { owner: 'octo-cat', number: 3 };

test('the sync runs only with a project, for a repository that is on the board, at most every two minutes', () => {
  assert.equal(syncDue({ project: null, record: {}, now: NOW }), false);
  assert.equal(syncDue({ project: PROJECT, record: { projectOff: true }, now: NOW }), false);
  assert.equal(syncDue({ project: PROJECT, record: {}, now: NOW }), true);
  assert.equal(syncDue({ project: PROJECT, record: { projectSync: { at: new Date(NOW - SYNC_EVERY_MS + 1000).toISOString() } }, now: NOW }), false);
  assert.equal(syncDue({ project: PROJECT, record: { projectSync: { at: new Date(NOW - SYNC_EVERY_MS).toISOString() } }, now: NOW }), true);
});

test('a sync that is not due does not run', () => {
  let ran = 0;
  const note = syncBeforePlan({ project: () => PROJECT, record: () => ({ projectOff: true }), now: NOW, sync: () => (ran += 1), save: () => {} });
  assert.equal(note, null);
  assert.equal(ran, 0);
});

test('a sync that works leaves no note and records when it ran', () => {
  const saved = [];
  const note = syncBeforePlan({ project: () => PROJECT, record: () => ({}), now: NOW, sync: (ref) => assert.deepEqual(ref, PROJECT), save: (s) => saved.push(s) });
  assert.equal(note, null);
  assert.deepEqual(saved, [{ at: new Date(NOW).toISOString(), ok: true }]);
});

/** A board with something to start, review, merge and ask, so a changed plan would show. */
function snapshot() {
  const ago = (m) => new Date(NOW - m * 60_000).toISOString();
  const task = (number, state) => ({ number, title: `t${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5) });
  return {
    now: new Date(NOW).toISOString(),
    issues: [task(1, 'ready'), task(2, 'ready'), task(3, 'in-review'), task(4, 'in-review')],
    prs: [
      { number: 10, issue: 3, title: 'p', sha: 'a1', isDraft: false, mergeable: 'MERGEABLE', checks: [], review: { state: 'SUCCESS' }, reviewRuns: [], verdicts: [] },
      { number: 11, issue: 4, title: 'p', sha: 'b1', isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [] },
    ],
    deps: {},
    runs: {},
    releases: {},
    playbook: null,
    afterMerge: null,
  };
}

test('a failing sync inside `crew next` leaves the planned actions exactly as they are, plus one note', () => {
  const cfg = { ...DEFAULT_CONFIG };
  const without = plan(snapshot(), cfg);
  assert.ok(without.actions.length > 0);
  const failures = [
    () => {
      throw new Error('gh api graphql\nGitHub refused a Projects request: Your token has not been granted the required scopes.');
    },
    () => {
      throw new TypeError("Cannot read properties of undefined (reading 'items')");
    },
  ];
  for (const sync of failures) {
    const saved = [];
    const note = syncBeforePlan({ project: () => PROJECT, record: () => ({}), now: NOW, sync, save: (s) => saved.push(s) });
    const p = withNote(plan(snapshot(), cfg), note);
    assert.deepEqual(p.actions, without.actions);
    assert.deepEqual({ ...p, notes: without.notes }, without);
    assert.equal(p.notes.length, without.notes.length + 1);
    assert.match(p.notes.at(-1), /^The GitHub Project was not updated: /);
    assert.doesNotMatch(p.notes.at(-1), /\n/);
    assert.equal(saved[0].ok, false);
  }
});

test('a broken machine setting or record is one note too, never an exception', () => {
  const broken = () => {
    throw new Error('defaults.json is not valid JSON');
  };
  const note = syncBeforePlan({ project: broken, record: () => ({}), now: NOW, sync: () => {}, save: () => {} });
  assert.match(note, /not updated: defaults\.json is not valid JSON/);
  const note2 = syncBeforePlan({ project: () => PROJECT, record: broken, now: NOW, sync: () => {}, save: () => {} });
  assert.match(note2, /not updated/);
});

test('without a note the plan is returned as it is', () => {
  const p = plan(snapshot(), { ...DEFAULT_CONFIG });
  assert.equal(withNote(p, null), p);
});
