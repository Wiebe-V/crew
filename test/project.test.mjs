import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LimitError } from '../lib/limits.mjs';
import { DEFAULT_CONFIG } from '../lib/model.mjs';
import { plan } from '../lib/plan.mjs';
import { CrewError } from '../lib/sh.mjs';
import { STATUSES, SYNC_EVERY_MS, boardChanges, boardOrder, createBoard, linkRepo, missingOptions, moveCard, moveTarget, parseProjectRef, savedOrder, statusOf, syncBeforePlan, syncDue, withNote } from '../lib/project.mjs';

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

test('cards are added oldest first, so tasks filed together start in the order they were filed', () => {
  // `gh issue list` gives issues newest first; GitHub puts each added card at the bottom of the board.
  const issues = [issue(122, ['task', 'ready']), issue(121, ['task', 'ready']), issue(5, ['task', 'ready']), issue(120, ['needs-owner'])];
  assert.deepEqual(boardChanges(REPO, issues, [item(5, 'Ready')]).add.map((a) => a.number), [120, 121, 122]);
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

test("a sync that GitHub refused for a limit ends the tick instead, and the order saved last is kept", () => {
  const saved = [];
  const refused = () => {
    throw new LimitError({ limit: 'graphql', until: NOW + 60_000 }, NOW);
  };
  assert.throws(() => syncBeforePlan({ project: () => PROJECT, record: () => ({}), now: NOW, sync: refused, save: (s) => saved.push(s) }), LimitError);
  assert.deepEqual(saved, []);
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

// ---- the board's order ----------------------------------------------------------------------------------------------

test('the order is this repository\'s open tasks, in the order of the board\'s items', () => {
  const items = [
    item(7, 'Ready'),
    item(3, 'Ready', { repo: 'acme/other' }),
    item(5, 'Waiting on you'),
    { id: 'PVTI_d', type: 'DRAFT_ISSUE', repo: null, number: null, state: null, status: 'Ready' },
    item(2, 'Done', { state: 'CLOSED' }),
    item(4, 'In progress'),
    item(1, 'Ready', { repo: 'ACME/Tools' }),
  ];
  // #5 is a question, #2 is closed, #3 is another repository's #3, #9 is not on the board.
  assert.deepEqual(boardOrder(REPO, items, [1, 2, 3, 4, 7, 9]), [7, 4, 1]);
  assert.deepEqual(boardOrder(REPO, [], [1, 2]), []);
});

test('the saved order is used only with a project, a repository on it, and a last sync that worked', () => {
  const sync = (over) => ({ projectSync: { at: new Date(NOW).toISOString(), ok: true, order: [3, 1], ...over } });
  assert.deepEqual(savedOrder({ project: PROJECT, record: sync() }), [3, 1]);
  assert.equal(savedOrder({ project: null, record: sync() }), null);
  assert.equal(savedOrder({ project: PROJECT, record: { ...sync(), projectOff: true } }), null);
  assert.equal(savedOrder({ project: PROJECT, record: sync({ ok: false, error: 'no network' }) }), null);
  assert.equal(savedOrder({ project: PROJECT, record: sync({ order: undefined }) }), null);
  assert.equal(savedOrder({ project: PROJECT, record: sync({ order: ['3'] }) }), null);
  assert.equal(savedOrder({ project: PROJECT, record: {} }), null);
});

test('a sync that works saves the board\'s order with it; a failed one saves none, so the old order is not used', () => {
  const saved = [];
  syncBeforePlan({ project: () => PROJECT, record: () => ({}), now: NOW, sync: () => ({ tracked: 3, order: [4, 2, 9] }), save: (s) => saved.push(s) });
  assert.deepEqual(saved, [{ at: new Date(NOW).toISOString(), ok: true, order: [4, 2, 9] }]);
  assert.deepEqual(savedOrder({ project: PROJECT, record: { projectSync: saved[0] } }), [4, 2, 9]);
  const failed = [];
  const fail = () => {
    throw new Error('no network');
  };
  syncBeforePlan({ project: () => PROJECT, record: () => ({ projectSync: saved[0] }), now: NOW + SYNC_EVERY_MS, sync: fail, save: (s) => failed.push(s) });
  assert.equal(failed[0].ok, false);
  assert.equal(savedOrder({ project: PROJECT, record: { projectSync: failed[0] } }), null);
});

test('a saved order reaches the planner: the top card starts first', () => {
  const snap = { ...snapshot(), order: savedOrder({ project: PROJECT, record: { projectSync: { ok: true, order: [2, 1] } } }) };
  const starts = plan(snap, { ...DEFAULT_CONFIG, maxWorkers: 1 }).actions.filter((a) => a.do === 'start').map((a) => a.issue);
  assert.deepEqual(starts, [2]);
});

test('a card goes to the top, or just before or after another card', () => {
  const items = [item(1, 'Ready'), item(9, 'Ready', { repo: 'acme/other' }), item(2, 'Ready'), item(3, 'Ready'), item(4, 'Ready')];
  assert.deepEqual(moveTarget(REPO, items, 4, { top: true }), { itemId: 'PVTI_4', afterId: null });
  assert.deepEqual(moveTarget(REPO, items, 4, { after: 1 }), { itemId: 'PVTI_4', afterId: 'PVTI_1' });
  // Before #2 is after the card above it, whichever repository that card is from.
  assert.deepEqual(moveTarget(REPO, items, 4, { before: 2 }), { itemId: 'PVTI_4', afterId: 'PVTI_9' });
  // Before the first card is the top.
  assert.deepEqual(moveTarget(REPO, items, 4, { before: 1 }), { itemId: 'PVTI_4', afterId: null });
  // Before the card just under it leaves it where it is: after the card above it, never after itself.
  assert.deepEqual(moveTarget(REPO, items, 2, { before: 3 }), { itemId: 'PVTI_2', afterId: 'PVTI_9' });
});

test('moving a card that is not on the board, or next to itself, says what to do', () => {
  const items = [item(1, 'Ready'), item(2, 'Ready'), item(7, 'Ready', { repo: 'acme/other' })];
  assert.throws(() => moveTarget(REPO, items, 5, { top: true }), (e) => e instanceof CrewError && /#5 is not on the board yet\. `crew project sync`/.test(e.message));
  // Another repository's #7 is not this repository's #7.
  assert.throws(() => moveTarget(REPO, items, 1, { before: 7 }), /#7 is not on the board yet/);
  assert.throws(() => moveTarget(REPO, items, 1, { after: 1 }), /next to itself/);
});

// ---- what GitHub refuses ------------------------------------------------------------------------------------------

/**
 * GitHub in place of `gh`: answers each request with the first of `answers` whose key is in the document, as `gh` does:
 * the body on stdout, and exit code 1 when it holds errors. `sent` keeps the documents.
 */
function github(answers, sent = []) {
  const run = (cmd, args, { input }) => {
    const { query } = JSON.parse(input);
    sent.push(query);
    const key = Object.keys(answers).find((k) => query.includes(k));
    assert.ok(key, `unexpected request: ${query}`);
    const { errors } = answers[key];
    return { status: errors ? 1 : 0, stdout: JSON.stringify(answers[key]), stderr: errors ? `gh: ${errors[0].message}` : '' };
  };
  return { run, sent };
}
const NO = 'acme does not have permission to do this.';
const refusal = (field) => ({ data: { [field]: null }, errors: [{ type: 'FORBIDDEN', path: [field], message: NO }] });
const BOARD = { id: 'PVT_1', number: 7, title: 'Board', url: 'https://example.test/projects/7', public: false, field: { id: 'F_1', options: [{ id: 'o1', name: 'Done' }] }, repositories: { nodes: [] } };
const READS = {
  'projectV2(number': { data: { repositoryOwner: { projectV2: BOARD } } },
  'items(first': { data: { node: { items: { pageInfo: { hasNextPage: false }, nodes: [1, 2].map((number) => ({ id: `PVTI_${number}`, type: 'ISSUE', content: { number, state: 'OPEN', repository: { nameWithOwner: REPO } }, fieldValueByName: { name: 'Ready' } })) } } } },
  viewer: { data: { viewer: { id: 'U_1', login: 'acme' }, repository: { id: 'R_1' } } },
};
const saysNo = (e) => e instanceof CrewError && e.message.includes('acme does not have permission to do this');

test('a card GitHub refuses to move is an error with its reason, not a move', () => {
  const move = (answer) => moveCard(PROJECT, REPO, 2, { top: true }, github({ updateProjectV2ItemPosition: answer, ...READS }));
  assert.throws(() => move(refusal('updateProjectV2ItemPosition')), (e) => saysNo(e) && /#2/.test(e.message));
  // A move that works answers with a result that holds nothing.
  assert.equal(move({ data: { updateProjectV2ItemPosition: { clientMutationId: null } } }).moved, 2);
});

test('a repository GitHub refuses to link is an error with its reason', () => {
  const link = (answer) => linkRepo({ id: 'PVT_1' }, 'R_1', github({ linkProjectV2ToRepository: answer }));
  assert.throws(() => link(refusal('linkProjectV2ToRepository')), saysNo);
  link({ data: { linkProjectV2ToRepository: { repository: { id: 'R_1' } } } });
});

test('a project GitHub refuses to create is an error with its reason', () => {
  const gh = github({ createProjectV2: refusal('createProjectV2'), ...READS });
  assert.throws(() => createBoard(REPO, 'Board', gh), saysNo);
  assert.equal(gh.sent.length, 2, 'nothing is asked after the refusal');
});

test('a project whose status options are refused is named, so that nobody makes a second one', () => {
  const create = (answer) => createBoard(REPO, 'Board', github({ createProjectV2: { data: { createProjectV2: { projectV2: BOARD } } }, updateProjectV2Field: answer, ...READS }));
  const named = (e) => saysNo(e) && /acme\/7 was made/.test(e.message);
  assert.throws(() => create(refusal('updateProjectV2Field')), named);
  // GitHub gives no `data` at all when it does not take what was sent.
  assert.throws(() => create({ errors: [{ message: NO }] }), named);
  assert.equal(create({ data: { updateProjectV2Field: { projectV2Field: { id: 'F_1' } } } }).number, 7);
});

test('a board made public is made private, or is an error that names it, so that nobody makes a second one', () => {
  const create = (answer) => {
    const gh = github({ createProjectV2: { data: { createProjectV2: { projectV2: { ...BOARD, public: true } } } }, 'updateProjectV2(': answer, updateProjectV2Field: { data: { updateProjectV2Field: { projectV2Field: { id: 'F_1' } } } }, ...READS });
    return createBoard(REPO, 'Board', gh);
  };
  const isStillPublic = (e) => e instanceof CrewError && /still public/.test(e.message) && e.message.includes(BOARD.url) && /Do not create another/.test(e.message);
  const answered = (isPublic) => ({ data: { updateProjectV2: { projectV2: { id: 'PVT_1', public: isPublic } } } });
  assert.throws(() => create(refusal('updateProjectV2')), (e) => isStillPublic(e) && saysNo(e));
  assert.throws(() => create({ errors: [{ message: NO }] }), isStillPublic);
  // Taken without an error, and not done.
  assert.throws(() => create(answered(true)), isStillPublic);
  assert.equal(create(answered(false)).number, 7);
});
