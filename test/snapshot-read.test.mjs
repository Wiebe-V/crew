// How a snapshot is read: side by side, only what the planner needs, and kept for a few seconds. GitHub is a fake here
// that answers from a made-up board and records every request. CREW_HOME points at a throwaway folder before crew's
// modules are loaded, so the kept snapshot and the machine's record stay out of the real one.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-snapshot-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

await import('../testing/roomy.mjs');
const { answer } = await import('../testing/fake-github.mjs');
const { fetchAround, fetchSnapshot, loadConfigFresh, loadSnapshot, SNAPSHOT_REUSE_MS } = await import('../lib/snapshot.mjs');
const { limiter, MAX_AT_ONCE, setAfterWrite, sh } = await import('../lib/sh.mjs');
const { forgetSnapshot } = await import('../lib/state.mjs');
const { plan } = await import('../lib/plan.mjs');
const { DEFAULT_CONFIG, ESCALATED_HEADING, fixMainKey, marker } = await import('../lib/model.mjs');
const { withKey } = await import('../lib/import.mjs');
const { KIT } = await import('../lib/briefs.mjs');

const SLUG = 'acme/tools';
const ctx = { slug: SLUG, root: null, R: ['-R', SLUG] };
const cfg = { ...DEFAULT_CONFIG, maxAttempts: 3 };
const NOW = '2026-06-01T12:00:00.000Z';
const at = (minutesAgo) => new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString();

const said = (body, minutesAgo = 30) => ({ body, createdAt: at(minutesAgo), authorAssociation: 'OWNER' });
const brief = (extra = '') => `${extra}\n\n## Goal\n\nSomething small.\n\n## Acceptance criteria\n\n- [ ] It works.\n`;
const issue = (number, labels, body = brief(), comments = []) => ({ number, title: `Issue ${number}`, url: `https://example.test/${number}`, createdAt: at(1000 - number), updatedAt: at(60), labels, body, comments });

/** A made-up board with something for every rule that reads a body or a comment. */
function board({ broken = false, chores = false, manyDrafts = 0, manyReady = 0, rounds = false } = {}) {
  return {
    issues: [
      ...(rounds
        ? [
            issue(50, ['manager-rounds'], 'The record.', [
              said(`Manager round reserved. ${marker('round', { reserved: true, at: at(40) })}`, 40),
              said(`Manager round started. ${marker('round', { begun: at(40), thread: 'thread-r', at: at(39) })}`, 39),
            ]),
            issue(51, ['task', 'attention'], brief(), [said(`**Needs a look:** odd. ${marker('flag', { at: at(20) })}`, 20)]),
          ]
        : []),
      ...Array.from({ length: manyDrafts }, (_, k) => issue(1000 + k, ['task'])),
      ...Array.from({ length: manyReady }, (_, k) => issue(2000 + k, ['task', 'ready'], brief('Depends on: #11'))),
      issue(1, ['playbook'], '## After a merge\n\nRun the tests on the merged commit.\n'),
      issue(10, ['task', 'ready'], brief('Area: docs')),
      // Waits for a draft: the draft's number is named, so its body is read.
      issue(11, ['task', 'ready'], brief('Depends on: #20')),
      // Released three times: escalated, which only its comments can say.
      issue(12, ['task', 'ready'], brief(), [1, 2, 3].map((k) => said(`Released. ${marker('release', { blocked: false })}`, 100 - k))),
      // The manager cancelled it: a stop action, which only its comments can say.
      issue(13, ['task', 'ready'], brief(), [said(`**Cancelled by the manager:** not wanted. ${marker('cancel', { draft: false })}`)]),
      issue(14, ['task', 'in-progress'], brief('Area: db'), [said(`A worker has started. ${marker('run', { role: 'worker', ref: 'agent-1', thread: 'thread-1' })}`, 20)]),
      issue(15, ['task', 'in-review'], brief('Area: api'), [said(`A worker has started. ${marker('run', { role: 'worker', ref: 'agent-2', thread: 'thread-2' })}`, 50)]),
      // Its area is held by the draft the pull request of #15 covers too, so it does not start.
      issue(16, ['task', 'ready'], brief('Area: ui')),
      issue(20, ['task'], brief('Area: ops')),
      issue(21, ['task'], brief('Area: ui')),
      // Nothing needs these bodies, unless the branch is broken (one of them fixes it) or the project has chores.
      issue(22, ['task'], withKey(brief(), fixMainKey('a'.repeat(40)))),
      issue(23, ['task'], withKey(brief(), 'tidy')),
      issue(24, ['task', 'blocked'], brief()),
      issue(30, ['needs-owner', 'asked'], 'Which colour?', [said(`Shown to the owner. ${marker('asked', { thread: 'thread-q' })}`)]),
      issue(31, ['needs-owner'], 'Which size?'),
    ],
    prs: [
      {
        number: 40,
        title: 'Both',
        url: 'https://example.test/pr/40',
        body: 'Closes #15, #21',
        headRefName: 't/15-both',
        headRefOid: 'f'.repeat(40),
        isDraft: false,
        isCrossRepository: false,
        mergeable: 'MERGEABLE',
        closingIssuesReferences: [{ number: 15 }, { number: 21 }],
        statusCheckRollup: [],
        comments: [],
        state: 'OPEN',
        updatedAt: at(10),
      },
    ],
    statuses: [{ context: 'crew/after-merge', state: broken ? 'failure' : 'success', description: broken ? 'broken: tests fail' : 'ok', created_at: at(30), url: `https://api.example.test/repos/${SLUG}/statuses/${'a'.repeat(40)}` }],
    files: chores ? { '.crew/chores.json': JSON.stringify([{ key: 'tidy', title: 'Tidy up', every: '1d', body: brief() }]) } : {},
    config: { branchPrefix: 'w/' },
  };
}

/**
 * Stands in for `gh`: answers from `b` the way GitHub would (testing/fake-github.mjs), after `delay` milliseconds, and
 * records each request with when it started and ended. `failFirst(args)` makes the first try of a matching request lose
 * its connection. Each call has `op`: the name of a query, or the path asked for within the repository.
 */
function fakeGitHub(b, { delay = 5, failFirst = () => false } = {}) {
  const calls = [];
  let active = 0;
  let most = 0;
  const failed = new Set();
  const run = async (cmd, args, { input } = {}) => {
    const op = /^query=query (\w+)/.exec(args.find((a) => a.startsWith('query=')) ?? '')?.[1] ?? (args.find((a) => a.startsWith('repos/')) ?? args.slice(0, 2).join(' ')).replace(`repos/${SLUG}/`, '');
    const call = { args, op, start: performance.now() };
    calls.push(call);
    active += 1;
    most = Math.max(most, active);
    await new Promise((resolve) => setTimeout(resolve, delay));
    active -= 1;
    call.end = performance.now();
    if (failFirst(args) && !failed.has(args.join(' '))) {
      failed.add(args.join(' '));
      return { status: 1, stdout: '', stderr: 'read: connection reset by peer' };
    }
    const r = answer(b, args, input);
    call.status = Number(/^HTTP\/[\d.]+ (\d+)/.exec(r.stdout)?.[1] ?? 0);
    return r;
  };
  return { run, calls, most: () => most };
}

const io = (fake) => ({ run: fake.run, sleep: async () => {}, limit: limiter(MAX_AT_ONCE) });
const planOf = (snap) => plan({ ...snap, now: NOW }, cfg);
/** The issues whose comments were asked for. */
const commentsAsked = (calls) => [...new Set(calls.map((c) => /^issues\/(\d+)\/comments/.exec(c.op)?.[1]).filter(Boolean).map(Number))].sort((a, b) => a - b);
/** What is kept on this machine is forgotten: the next read starts from nothing. */
const forget = () => rmSync(join(home, 'answers'), { recursive: true, force: true });
/** The board has been read before: the next read asks only what every read asks. No snapshot is kept. */
const readBefore = () => fetchSnapshot(ctx, cfg, io(fakeGitHub(board())));

// ---- side by side ----------------------------------------------------------------------------------------------

test('the requests of a snapshot overlap, never more than the limit at once, and a dropped one is retried alone', async () => {
  const fake = fakeGitHub(board(), { delay: 20, failFirst: (args) => args.join(' ').includes('query OpenPullRequests') });
  const snap = await fetchSnapshot(ctx, cfg, io(fake));
  const overlapping = fake.calls.some((a) => fake.calls.some((b) => a !== b && a.start < b.start && b.start < a.end));
  assert.ok(overlapping, 'requests that do not depend on each other run at the same time');
  assert.ok(fake.most() <= MAX_AT_ONCE, `at most ${MAX_AT_ONCE} at once, saw ${fake.most()}`);
  assert.ok(fake.most() > 1);
  // The pull requests were read twice, the first try having lost its connection; everything else once, and it all
  // arrived.
  assert.equal(fake.calls.filter((c) => c.op === 'OpenPullRequests').length, 2);
  assert.deepEqual(snap.prs.map((p) => p.number), [40]);
  assert.deepEqual(snap.issues.map((i) => i.number), [31, 30, 24, 23, 22, 21, 20, 16, 15, 14, 13, 12, 11, 10, 1]);

  // A tighter limit holds as well.
  const tight = fakeGitHub(board(), { delay: 10 });
  await fetchSnapshot(ctx, cfg, { run: tight.run, sleep: async () => {}, limit: limiter(2) });
  assert.equal(tight.most(), 2);
});

test('a list longer than a page is read page by page, and counts only when two reads in a row agree', async () => {
  forget();
  const b = board({ manyDrafts: 230, manyReady: 120 });
  const fake = fakeGitHub(b);
  const snap = await fetchSnapshot(ctx, cfg, io(fake));
  assert.equal(snap.issues.length, 15 + 230 + 120);
  assert.deepEqual(snap.issues.slice(0, 3).map((i) => i.number), [2119, 2118, 2117]);
  assert.equal(snap.issues.filter((i) => i.state === 'ready' && i.deps.includes(11)).length, 120);
  // Four pages, twice: nothing was known of the list. The second time each is answered "not modified".
  const pages = (calls) => calls.filter((c) => c.op.startsWith('issues?state=open&sort=created')).map((c) => c.status);
  assert.deepEqual(pages(fake.calls).sort(), [200, 200, 200, 200, 304, 304, 304, 304]);
  const again = fakeGitHub(b);
  await fetchSnapshot(ctx, cfg, io(again));
  assert.deepEqual(pages(again.calls), [304, 304, 304, 304]);
});

test('an issue that slips from one page to another while the list is read is not missed', async () => {
  forget();
  const b = board({ manyDrafts: 150 });
  const fake = fakeGitHub(b);
  // Between the first page and the second, the newest issue is closed: what headed the second page is on the first now.
  const run = async (cmd, args, opts) => {
    const r = await fake.run(cmd, args, opts);
    if (args.some((a) => a.endsWith('&page=1')) && args.some((a) => a.includes('sort=created'))) b.issues = b.issues.filter((i) => i.number !== 1149);
    return r;
  };
  const snap = await fetchSnapshot(ctx, cfg, { ...io(fake), run });
  assert.deepEqual(snap.issues.map((i) => i.number), b.issues.map((i) => i.number).sort((x, y) => y - x));
});

test('crew next reads its settings and the board at the same time', async () => {
  const fake = fakeGitHub(board(), { delay: 20 });
  const cfgP = loadConfigFresh(ctx, io(fake));
  const [settings, snap] = await Promise.all([cfgP, loadSnapshot(ctx, cfgP, { ...io(fake), fresh: true })]);
  assert.equal(settings.branchPrefix, 'w/');
  assert.equal(settings.source.from, 'base');
  const config = fake.calls.find((c) => c.op.startsWith('contents/.crew/config.json'));
  const issues = fake.calls.find((c) => c.op.startsWith('issues?state=open&sort=created'));
  assert.ok(issues.start < config.end, 'the board is asked for before the settings arrive');
  // The head's statuses need the base branch the settings name, so they wait for them.
  const statuses = fake.calls.find((c) => c.op.startsWith('commits/main/statuses'));
  assert.ok(statuses.start >= config.end);
  assert.equal(snap.prs[0].issue, 15);
});

// ---- reading less ------------------------------------------------------------------------------------------------

test('comments are read only where a rule reads them, and every body comes with the list', async () => {
  forget();
  const fake = fakeGitHub(board());
  const snap = await fetchSnapshot(ctx, cfg, io(fake));
  // The ready tasks that have any, the tasks in flight and the question shown. #10, #11 and #16 have none.
  assert.deepEqual(commentsAsked(fake.calls), [12, 13, 14, 15, 30]);
  assert.notEqual(snap.issues.find((i) => i.number === 22).body, '');
  // GraphQL only for what REST does not have.
  assert.deepEqual(fake.calls.filter((c) => c.args.includes('graphql')).map((c) => c.op).sort(), ['OpenPullRequests', 'TextEditors']);
  const p = planOf(snap);
  assert.deepEqual(p.actions.filter((a) => a.do === 'start').map((a) => a.issue), [10]);
  assert.ok(p.actions.some((a) => a.do === 'escalate' && a.issue === 12));
  assert.ok(p.actions.some((a) => a.do === 'stop' && a.issue === 13));
  assert.ok(p.actions.some((a) => a.do === 'review' && a.pr === 40));
});

test('a blocked task the crew gave up is known by its comments, and makes a round due', async () => {
  forget();
  const b = board();
  b.issues.find((i) => i.number === 24).comments = [said(`${ESCALATED_HEADING} It was sent back 3 times.\n\nA manager looks at it next. ${marker('release', { at: at(3), blocked: true, escalated: true })}`, 3)];
  const snap = await fetchSnapshot(ctx, cfg, io(fakeGitHub(b)));
  assert.deepEqual(snap.escalations, { 24: { at: at(3), reason: 'It was sent back 3 times.', stands: true } });
  assert.deepEqual(planOf(snap).actions.filter((a) => a.do === 'round').map((a) => a.escalated), [[24]]);
});

test('a draft that fixes the broken branch, and one that is a chore, are known by their text', async () => {
  const p = planOf(await fetchSnapshot(ctx, cfg, io(fakeGitHub(board({ broken: true })))));
  assert.equal(p.actions.some((a) => a.do === 'fix-main'), false);
  assert.ok(p.notes.some((n) => n.includes('#22 fixes it')));
  const snap = await fetchSnapshot(ctx, cfg, io(fakeGitHub(board({ chores: true }))));
  assert.deepEqual(snap.chores.filed.map((f) => [f.key, f.number]), [['tidy', 23]]);
});

test('a brief about one pull request reads it, the tasks it closes, the playbook and the counters, not the board', async () => {
  await readBefore();
  const fake = fakeGitHub(board());
  const snap = await fetchAround(ctx, cfg, { pr: 40, ...io(fake) });
  assert.deepEqual(fake.calls.map((c) => /labels=\w+/.exec(c.op)?.[0] ?? c.op.split('?')[0]).sort(), ['PullRequest', 'issues/15', 'issues/15/comments', 'issues/21', 'issues/40/comments', 'labels=counters', 'labels=playbook'].sort());
  assert.deepEqual(snap.issues.map((i) => i.number).sort((a, b) => a - b), [15, 21]);
  assert.deepEqual([snap.prs[0].issue, snap.prs[0].issues], [15, [15, 21]]);
  assert.equal(snap.playbook.number, 1);
});

test('the review a task asks for is read with the board and for a brief, and never on a job', async () => {
  const asking = () => {
    const b = board();
    const add = (n, line) => Object.assign(b.issues.find((i) => i.number === n), { body: brief(line) });
    add(10, 'Review: read');
    add(21, 'Review: run');
    b.issues.push(issue(60, ['task', 'job', 'ready'], brief('Review: run')));
    return b;
  };
  const reviews = (snap) => Object.fromEntries(snap.issues.filter((i) => 'review' in i).map((i) => [i.number, i.review]));
  assert.deepEqual(reviews(await fetchSnapshot(ctx, cfg, io(fakeGitHub(asking())))), { 10: 'read', 21: 'run' });
  assert.deepEqual(reviews(await fetchAround(ctx, cfg, { pr: 40, ...io(fakeGitHub(asking())) })), { 21: 'run' });
});

test('the record of manager rounds and the notes for the manager are read with the board', async () => {
  const snap = await fetchSnapshot(ctx, cfg, io(fakeGitHub(board({ rounds: true }))));
  assert.deepEqual(snap.rounds.runs.map((r) => Boolean(r.reserved)), [true, false]);
  assert.deepEqual(snap.notes, [{ number: 51, at: at(20) }]);
  const p = planOf(snap);
  assert.equal(p.managerRound.running.thread, 'thread-r');
});

test('the owner\'s newest answers are read with the board', async () => {
  const answered = (number, minutesAgo) => ({ ...issue(number, ['decision']), state: 'CLOSED', closedAt: at(minutesAgo), updatedAt: at(minutesAgo) });
  const b = board();
  b.issues.push(answered(33, 10), answered(32, 300));
  assert.deepEqual((await fetchSnapshot(ctx, cfg, io(fakeGitHub(b)))).answers, [{ number: 33, at: at(10) }, { number: 32, at: at(300) }]);
  // A repository with none answered yet.
  assert.deepEqual((await fetchSnapshot(ctx, cfg, io(fakeGitHub(board())))).answers, []);
});

test('the files both sides changed are read for a pull request that waits for a review, and only as far as needed', async () => {
  const head = 'f'.repeat(40);
  const read = async (compared, over = {}) => {
    const b = { ...board(), compared };
    Object.assign(b.prs[0], over);
    const fake = fakeGitHub(b);
    const snap = await fetchSnapshot(ctx, cfg, io(fake));
    const asked = fake.calls.flatMap((c) => c.args.filter((a) => a.includes('/compare/'))).length;
    return { outdated: snap.prs[0].outdated, asked, did: planOf(snap).actions.filter((a) => a.pr === 40).map((a) => (a.do === 'rework' ? a.reason : a.do)) };
  };
  const ours = { ahead_by: 1, files: ['src/a.js', 'src/old.js'] };
  // Not behind at all: one request.
  assert.deepEqual(await read({}), { outdated: [], asked: 1, did: ['review'] });
  // Behind, on other files only, and behind on its own.
  assert.deepEqual(await read({ [`${head}...main`]: { ahead_by: 2, files: ['src/b.js'] }, [`main...${head}`]: ours }), { outdated: [], asked: 2, did: ['review'] });
  assert.deepEqual(await read({ [`${head}...main`]: { ahead_by: 2, files: ['src/old.js', 'src/b.js'] }, [`main...${head}`]: ours }), { outdated: ['src/old.js'], asked: 2, did: ['update-branch'] });
  // It conflicts, or is approved: nothing to look up.
  assert.deepEqual(await read({}, { mergeable: 'CONFLICTING' }), { outdated: undefined, asked: 0, did: ['conflict'] });
  assert.equal((await read({}, { statusCheckRollup: [{ __typename: 'StatusContext', context: 'crew/review', state: 'SUCCESS' }] })).asked, 0);
});

test('what a check without a run needs is read only for an approved pull request that lacks one', async () => {
  const head = 'f'.repeat(40);
  const review = { __typename: 'StatusContext', context: 'crew/review', state: 'SUCCESS', createdAt: at(60) };
  const ran = (name, status = 'COMPLETED') => ({ __typename: 'CheckRun', name, status, conclusion: status === 'COMPLETED' ? 'SUCCESS' : null, completedAt: null });
  const read = async (requiredChecks, checks, over = {}, more = {}) => {
    const b = { ...board(), rules: ['crew/review', 'ruled'], protection: ['guarded'], compared: { [`${head}...main`]: { ahead_by: 3, files: [] } }, ...more };
    Object.assign(b.prs[0], { mergeStateStatus: 'CLEAN', statusCheckRollup: [review, ...checks], ...over });
    const fake = fakeGitHub(b);
    const mine = { ...cfg, requiredChecks };
    const snap = await fetchSnapshot(ctx, mine, io(fake));
    const asked = fake.calls.map((c) => c.op).filter((op) => /^(compare|rules|branches)\//.test(op)).map((op) => op.split('?')[0]).sort();
    return { asked, did: plan({ ...snap, now: NOW }, mine).actions.filter((a) => a.pr === 40).map((a) => a.reason ?? a.do) };
  };
  const [compare, rules] = [`compare/${head}...main`, ['branches/main', 'rules/branches/main']];
  // Everything required has run: nothing is asked.
  assert.deepEqual(await read(['ci'], [ran('ci')]), { asked: [], did: ['merge'] });
  assert.deepEqual(await read(['ci'], [ran('ci', 'IN_PROGRESS')]), { asked: [], did: [] });
  // The project's own setting names it.
  assert.deepEqual(await read(['ci'], []), { asked: [compare], did: ['update-branch'] });
  assert.deepEqual(await read(['ci'], [], { mergeable: 'CONFLICTING' }), { asked: [], did: ['outdated'] });
  // Only the base branch's rules name them, by a ruleset or by branch protection.
  const blocked = { mergeStateStatus: 'BLOCKED' };
  assert.deepEqual(await read([], [ran('guarded')], blocked), { asked: [...rules, compare].sort(), did: ['update-branch'] });
  assert.deepEqual(await read([], [ran('ruled')], blocked), { asked: [...rules, compare].sort(), did: ['update-branch'] });
  assert.deepEqual(await read([], [ran('ruled'), ran('guarded')], blocked), { asked: rules, did: ['merge'] });
  // Not approved: it is not merged now, so nothing is asked but what its review needs.
  assert.ok(!(await read(['ci'], [], { ...blocked, statusCheckRollup: [] })).did.includes('update-branch'));
  // A key that sees only some checks cannot tell that one did not run.
  assert.deepEqual((await read([], [], blocked, { limited: true, prStatuses: [{ context: 'crew/review', state: 'success', created_at: at(60) }], jobs: [] })).asked, []);
});

test('whether a stacked branch holds the merge of the pull request it was started on is asked once for each head', async () => {
  const merge = 'e'.repeat(40);
  const [head, next] = ['f'.repeat(40), '9'.repeat(40)];
  const b = board();
  const behind = (sha, n) => (b.compared = { ...b.compared, [`${merge}...${sha}`]: n === null ? null : { behind_by: n } });
  b.issues.find((i) => i.number === 15).comments = [
    said(`Reserved. ${marker('run', { role: 'worker', at: at(55), stackOn: { issue: 9, pr: 39, branch: 't/9-base', sha: 'c'.repeat(40) } })}`, 55),
    said(`A worker has started. ${marker('run', { role: 'worker', ref: 'agent-2', thread: 'thread-2', at: at(50) })}`, 50),
  ];
  const read = async () => {
    const fake = fakeGitHub(b);
    const snap = await fetchSnapshot(ctx, cfg, io(fake));
    const asked = fake.calls.filter((c) => c.op.startsWith(`compare/${merge}`)).length;
    return { holds: snap.prs[0].holdsStack, asked, lookups: fake.calls.filter((c) => c.op === 'ClosedIssues').length, did: planOf(snap).actions.filter((a) => a.pr === 40).map((a) => a.reason ?? a.do) };
  };
  const base = { ...b.prs[0], number: 39, headRefName: 't/9-base', headRefOid: 'c'.repeat(40), closingIssuesReferences: [], body: '' };
  b.prs.push(base);
  forget();
  // Still open: nothing to ask.
  assert.deepEqual(await read(), { holds: undefined, asked: 0, lookups: 0, did: ['review'] });
  // Merged, and GitHub does not name the commit yet: the rule without an answer, and it is looked up again.
  Object.assign(base, { state: 'MERGED', mergeCommit: null });
  assert.deepEqual(await read(), { holds: null, asked: 0, lookups: 1, did: ['stack-merged'] });
  base.mergeCommit = { oid: merge };
  // No answer to the question itself: asked again the next time.
  behind(head, null);
  assert.deepEqual(await read(), { holds: null, asked: 1, lookups: 1, did: ['stack-merged'] });
  behind(head, 2);
  assert.deepEqual(await read(), { holds: false, asked: 1, lookups: 0, did: ['stack-merged'] });
  assert.deepEqual(await read(), { holds: false, asked: 0, lookups: 0, did: ['stack-merged'] });
  // Its worker merged the base in, without having been asked to.
  b.prs[0].headRefOid = next;
  behind(next, 0);
  assert.deepEqual(await read(), { holds: true, asked: 1, lookups: 0, did: ['review'] });
  assert.deepEqual(await read(), { holds: true, asked: 0, lookups: 0, did: ['review'] });
});

test('a board without a stacked pull request is read with the same requests as before stacks were asked about', async () => {
  forget();
  const fake = fakeGitHub(board());
  const snap = await fetchSnapshot(ctx, cfg, io(fake));
  // The one comparison is whether the pull request that waits for a review is out of date.
  assert.deepEqual(fake.calls.filter((c) => c.op.startsWith('compare/')).map((c) => c.op), [`compare/${'f'.repeat(40)}...main?per_page=1`]);
  assert.equal(fake.calls.some((c) => c.op === 'ClosedIssues'), false);
  assert.equal('holdsStack' in snap.prs[0], false);
});

// ---- not reading twice -------------------------------------------------------------------------------------------

test('a second command within the reuse time reads nothing, a write forgets the copy, and a fresh read always reads', async () => {
  await readBefore();
  const fake = fakeGitHub(board());
  let clock = Date.parse(NOW);
  const opts = { ...io(fake), now: () => clock };
  const first = await loadSnapshot(ctx, cfg, opts);
  const asked = fake.calls.length;
  assert.ok(asked > 0);

  clock += SNAPSHOT_REUSE_MS - 1000;
  const second = await loadSnapshot(ctx, cfg, opts);
  assert.equal(fake.calls.length, asked, 'no request for the snapshot');
  assert.equal(second.reused, true);
  assert.deepEqual(planOf(second), planOf(first));

  // `crew next` reads anew whatever is kept.
  await loadSnapshot(ctx, cfg, { ...opts, fresh: true });
  assert.equal(fake.calls.length, 2 * asked);

  // A command that writes to the board forgets the copy (crew installs this in every command, bin/crew.mjs).
  setAfterWrite(() => forgetSnapshot(SLUG, new Date(clock).toISOString()));
  try {
    sh('gh', ['issue', 'edit', '12', '-R', SLUG, '--add-label', 'ready'], { run: () => ({ status: 0, stdout: '', stderr: '' }) });
  } finally {
    setAfterWrite(null);
  }
  clock += 1;
  await loadSnapshot(ctx, cfg, opts);
  assert.equal(fake.calls.length, 3 * asked, 'read again after the write');

  // Too old to use.
  clock += SNAPSHOT_REUSE_MS;
  await loadSnapshot(ctx, cfg, opts);
  assert.equal(fake.calls.length, 4 * asked);
});

test('a read that began before the board changed is not kept', async () => {
  await readBefore();
  let clock = Date.parse(NOW) + 3_600_000;
  const fake = fakeGitHub(board());
  // Another command writes while this one reads.
  const run = async (cmd, args) => {
    if (args.join(' ').includes('OpenPullRequests')) forgetSnapshot(SLUG, new Date(clock + 1).toISOString());
    return fake.run(cmd, args);
  };
  await loadSnapshot(ctx, cfg, { run, sleep: async () => {}, limit: limiter(MAX_AT_ONCE), now: () => clock });
  const asked = fake.calls.length;
  clock += 2;
  await loadSnapshot(ctx, cfg, { ...io(fake), now: () => clock });
  assert.equal(fake.calls.length, 2 * asked);
});

test('crew next reads the board anew, and every command forgets the kept copy when it writes', () => {
  const source = readFileSync(`${KIT}/bin/crew.mjs`, 'utf8');
  const next = source.slice(source.indexOf('async function tick('), source.indexOf('const commands = {'));
  assert.match(next, /loadSnapshot\(ctx, \w+, \{ fresh: true \}\)/);
  assert.doesNotMatch(next, /loadSnapshot\(ctx, \w+\)/);
  assert.match(source, /setAfterWrite\(\(\) => forgetSnapshot\(ctx\.slug\)\)/);
});

// ---- a check that may fail everywhere, and work that waits ---------------------------------------------------------

const checked = { ...cfg, requiredChecks: ['audit'] };
const failing = (over = {}) => {
  const b = board();
  b.prs[0].statusCheckRollup = [{ __typename: 'CheckRun', name: 'audit', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: at(15) }];
  b.base = { oid: 'b'.repeat(40), committedDate: at(90), statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'audit', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: at(80) }, { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS', createdAt: at(81) }] } } };
  return { ...b, ...over };
};

test('the base branch\'s checks are read only when a pull request fails a required one, with when each finished', async () => {
  const quiet = fakeGitHub(board());
  assert.equal((await fetchSnapshot(ctx, checked, io(quiet))).base, null);
  assert.ok(!quiet.calls.some((c) => c.op === 'BaseChecks'));
  const snap = await fetchSnapshot(ctx, checked, io(fakeGitHub(failing())));
  assert.deepEqual(snap.base, { sha: 'b'.repeat(40), at: at(90), checks: [{ name: 'audit', state: 'failed', at: at(80) }, { name: 'lint', state: 'green', at: at(81) }] });
  assert.deepEqual(snap.prs[0].checks, [{ name: 'audit', state: 'failed', at: at(15) }]);
  assert.ok(!plan({ ...snap, now: NOW }, checked).actions.some((a) => a.do === 'rework'));
});

test('with a key that may not read checks, the base branch\'s come from its statuses and its Actions jobs', async () => {
  const audit = (minutesAgo) => [{ name: 'audit', status: 'completed', conclusion: 'failure', completed_at: at(minutesAgo) }];
  const b = failing({ limited: true, sha: 'b'.repeat(40), jobs: audit(15), baseJobs: audit(80) });
  const snap = await fetchSnapshot(ctx, checked, io(fakeGitHub(b)));
  assert.deepEqual(snap.base, { sha: 'b'.repeat(40), at: at(90), checks: [{ name: 'audit', state: 'failed', at: at(80) }] });
});

test('a worker\'s wait and the check a brief fixes are read from the board', async () => {
  const b = board();
  const waits = b.issues.find((i) => i.number === 10);
  waits.comments = [said(`Waiting for #14. ${marker('wait', { on: [14], pr: 40 })}`, 3)];
  waits.body = brief('Fixes check: audit');
  const snap = await fetchSnapshot(ctx, cfg, io(fakeGitHub(b)));
  assert.deepEqual(snap.waits[10], [{ at: at(3), on: [14], pr: 40 }]);
  assert.equal(snap.issues.find((i) => i.number === 10).fixesCheck, 'audit');
});

test('a draft that names the check it fixes is found while a pull request fails that check', async () => {
  const b = failing();
  b.issues.find((i) => i.number === 22).body = brief('Fixes check: audit');
  const p = plan({ ...(await fetchSnapshot(ctx, checked, io(fakeGitHub(b)))), now: NOW }, checked);
  assert.match(p.notes.join('\n'), /audit fails on main itself.*#22 fixes it and goes before everything else, but #22 is still a draft/);
});
