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

const { fetchAround, fetchSnapshot, loadConfigFresh, loadSnapshot, SNAPSHOT_REUSE_MS } = await import('../lib/snapshot.mjs');
const { limiter, MAX_AT_ONCE, setAfterWrite, sh } = await import('../lib/sh.mjs');
const { forgetSnapshot } = await import('../lib/state.mjs');
const { plan } = await import('../lib/plan.mjs');
const { DEFAULT_CONFIG, fixMainKey, marker } = await import('../lib/model.mjs');
const { withKey } = await import('../lib/import.mjs');
const { KIT } = await import('../lib/briefs.mjs');

const SLUG = 'acme/tools';
const ctx = { slug: SLUG, root: null, R: ['-R', SLUG] };
const cfg = { ...DEFAULT_CONFIG, maxAttempts: 3 };
const NOW = '2026-06-01T12:00:00.000Z';
const at = (minutesAgo) => new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString();

// The fields asked for, without those of the comments (which have a body of their own).
const withoutComments = (fields) => fields.replace(/comments(\(first|\s*\{)[^]*$/, '');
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
        updatedAt: at(10),
        closingIssuesReferences: [{ number: 15 }, { number: 21 }],
        statusCheckRollup: [],
        comments: [],
        state: 'OPEN',
      },
    ],
    statuses: [{ context: 'crew/after-merge', state: broken ? 'failure' : 'success', description: broken ? 'broken: tests fail' : 'ok', created_at: at(30), url: `https://api.example.test/repos/${SLUG}/statuses/${'a'.repeat(40)}` }],
    chores: chores ? JSON.stringify([{ key: 'tidy', title: 'Tidy up', every: '1d', body: brief() }]) : null,
  };
}

/**
 * Stands in for `gh`: answers from `b` the way GitHub would, after `delay` milliseconds, and records each request with
 * when it started and ended. `failFirst(args)` makes the first try of a matching request lose its connection.
 */
function fakeGitHub(b, { delay = 5, failFirst = () => false } = {}) {
  const calls = [];
  let active = 0;
  let most = 0;
  const failed = new Set();
  const answer = (args) => {
    const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
    const joined = args.join(' ');
    if (args[0] === 'pr' && args[1] === 'list') return ok(b.prs);
    if (args[0] === 'pr' && args[1] === 'view') return ok(b.prs.find((p) => String(p.number) === args[2]) ?? null);
    if (args[0] === 'issue' && args[1] === 'list') return ok([]);
    if (joined.includes('/statuses')) return ok(b.statuses);
    // What `--jq` leaves of a comparison (lib/outdated.mjs): not behind, unless the board says which files each side changed.
    const compared = /\/compare\/(.+?)\.\.\.(.+?)\?/.exec(joined);
    if (compared) return ok(b.compared?.[`${compared[1]}...${compared[2]}`] ?? { ahead_by: 0, files: [] });
    if (b.limitedKey && b.limitedKey[args[1]]) return ok(b.limitedKey[args[1]]);
    if (args[1] !== 'graphql') throw new Error(`unexpected request: ${joined}`);
    const query = args.find((a) => a.startsWith('query=')).slice(6);
    const op = /^query (\w+)/.exec(query)?.[1];
    const node = (i, fields) => ({
      number: i.number,
      title: i.title,
      url: i.url,
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
      state: 'OPEN',
      author: { __typename: 'User', login: 'acme' },
      editor: null,
      lastEditedAt: null,
      labels: { nodes: i.labels.map((name) => ({ name })) },
      ...(/\bbody\b/.test(withoutComments(fields)) ? { body: i.body } : {}),
      ...(/comments\((first|last)/.test(fields) ? { comments: { nodes: i.comments } } : /comments \{ totalCount/.test(fields) ? { comments: { totalCount: i.comments.length } } : {}),
    });
    if (['Board', 'BoardMore', 'PlaybookAndCounters'].includes(op)) {
      // Each list the query names, with the fields it asks for (up to the brace that closes its `nodes {`).
      const repository = query.includes('chores: object(expression: "HEAD:.crew/chores.json")') ? { chores: b.chores ? { text: b.chores } : null } : {};
      // The newest answered questions, closed with the `decision` label.
      if (query.includes('answered: issues(states: CLOSED, first: 20, labels: ["decision"]')) repository.answered = { nodes: b.answered ?? [] };
      const list = /(\w+): issues\(states: OPEN, first: 100(?:, after: \$after)?, orderBy: \{ field: CREATED_AT, direction: DESC \}(?:, labels: (\[[^\]]*\]))?\) \{ pageInfo \{ hasNextPage endCursor \} nodes \{ /g;
      for (const m of query.matchAll(list)) {
        let depth = 1;
        let end = m.index + m[0].length;
        for (; depth > 0; end += 1) depth += query[end] === '{' ? 1 : query[end] === '}' ? -1 : 0;
        const fields = query.slice(m.index + m[0].length, end - 1);
        const labels = m[2] ? JSON.parse(m[2]) : null;
        const rows = b.issues.filter((i) => !labels || i.labels.some((l) => labels.includes(l))).sort((x, y) => y.number - x.number);
        // Pages of 100, the cursor being where the next one starts.
        const from = Number(args.find((a) => a.startsWith('after='))?.slice(6) ?? 0);
        const more = from + 100 < rows.length;
        repository[m[1]] = { pageInfo: { hasNextPage: more, endCursor: more ? String(from + 100) : null }, nodes: rows.slice(from, from + 100).map((i) => node(i, fields)) };
      }
      return ok({ data: { repository } });
    }
    if (op === 'IssuesByNumber') {
      const repository = {};
      for (const m of query.matchAll(/i(\d+): issue\(number: \d+\) \{ number ([^]*?)(?= i\d+: issue|\s*\} \}$)/g)) {
        const i = b.issues.find((x) => x.number === Number(m[1]));
        if (i) repository[`i${m[1]}`] = node(i, m[2]);
      }
      return ok({ data: { repository } });
    }
    if (op === 'DefaultBranchFile') return ok({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'c'.repeat(40), file: { object: { text: JSON.stringify({ branchPrefix: 'w/' }) } } } } } } });
    if (op === 'ClosedIssues' || op === 'OutsideIssues') return ok({ data: { repository: {} } });
    if (op === 'BaseChecks') return b.limitedKey ? { status: 1, stdout: '', stderr: 'gh: Resource not accessible by personal access token' } : ok({ data: { repository: { ref: { target: b.base } } } });
    if (op === 'AfterMergeHistory') return ok({ data: { repository: { ref: { target: { history: { nodes: [] } } } } } });
    throw new Error(`unexpected query: ${op}`);
  };
  const run = async (cmd, args) => {
    const call = { args, op: /^query=query (\w+)/.exec(args.find((a) => a.startsWith('query=')) ?? '')?.[1] ?? args.slice(0, 2).join(' '), start: performance.now() };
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
    return answer(args);
  };
  return { run, calls, most: () => most };
}

const io = (fake) => ({ run: fake.run, sleep: async () => {}, limit: limiter(MAX_AT_ONCE) });
const planOf = (snap) => plan({ ...snap, now: NOW }, cfg);
/** The issues a request read by number asked for `what` ('body' or 'comments'). */
const askedFor = (calls, what) =>
  calls
    .filter((c) => c.op === 'IssuesByNumber')
    .flatMap((c) => [...c.args.find((a) => a.startsWith('query=')).matchAll(/i(\d+): issue\(number: \d+\) \{ number ([^]*?)(?= i\d+: issue|\s*\} \}$)/g)])
    .filter((m) => (what === 'body' ? /\bbody\b/.test(withoutComments(m[2])) : /comments\(first/.test(m[2])))
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);

// ---- side by side ----------------------------------------------------------------------------------------------

test('the requests of a snapshot overlap, never more than the limit at once, and a dropped one is retried alone', async () => {
  const fake = fakeGitHub(board(), { delay: 20, failFirst: (args) => args[0] === 'pr' });
  const snap = await fetchSnapshot(ctx, cfg, io(fake));
  const overlapping = fake.calls.some((a) => fake.calls.some((b) => a !== b && a.start < b.start && b.start < a.end));
  assert.ok(overlapping, 'requests that do not depend on each other run at the same time');
  assert.ok(fake.most() <= MAX_AT_ONCE, `at most ${MAX_AT_ONCE} at once, saw ${fake.most()}`);
  assert.ok(fake.most() > 1);
  // The pull requests were read twice, the first try having lost its connection; everything else once, and it all
  // arrived.
  assert.equal(fake.calls.filter((c) => c.op === 'pr list').length, 2);
  assert.deepEqual(snap.prs.map((p) => p.number), [40]);
  assert.deepEqual(snap.issues.map((i) => i.number), [31, 30, 24, 23, 22, 21, 20, 16, 15, 14, 13, 12, 11, 10, 1]);

  // A tighter limit holds as well.
  const tight = fakeGitHub(board(), { delay: 10 });
  await fetchSnapshot(ctx, cfg, { run: tight.run, sleep: async () => {}, limit: limiter(2) });
  assert.equal(tight.most(), 2);
});

test('a list longer than a page is read page by page, and only that list', async () => {
  const fake = fakeGitHub(board({ manyDrafts: 230, manyReady: 120 }));
  const snap = await fetchSnapshot(ctx, cfg, io(fake));
  assert.equal(snap.issues.length, 15 + 230 + 120);
  assert.deepEqual(snap.issues.slice(0, 3).map((i) => i.number), [2119, 2118, 2117]);
  // Every open issue: four pages, three after the first; the bodies: two pages, one after; the tasks in flight: one.
  assert.equal(fake.calls.filter((c) => c.op === 'BoardMore').length, 3 + 1);
  assert.equal(snap.issues.filter((i) => i.state === 'ready' && i.deps.includes(11)).length, 120);
  const full = await fetchSnapshot(ctx, cfg, { ...io(fakeGitHub(board({ manyDrafts: 230, manyReady: 120 }))), full: true });
  assert.deepEqual(planOf(snap), planOf(full));
});

test('crew next reads its settings and the board at the same time', async () => {
  const fake = fakeGitHub(board(), { delay: 20 });
  const cfgP = loadConfigFresh(ctx, io(fake));
  const [settings, snap] = await Promise.all([cfgP, loadSnapshot(ctx, cfgP, { ...io(fake), fresh: true })]);
  assert.equal(settings.branchPrefix, 'w/');
  assert.equal(settings.source.from, 'base');
  const config = fake.calls.find((c) => c.op === 'DefaultBranchFile');
  const issues = fake.calls.find((c) => c.op === 'Board');
  assert.ok(issues.start < config.end, 'the board is asked for before the settings arrive');
  // The head's statuses need the base branch the settings name, so they wait for them.
  const statuses = fake.calls.find((c) => c.args.some((a) => a.includes('/commits/main/statuses')));
  assert.ok(statuses.start >= config.end);
  assert.equal(snap.prs[0].issue, 15);
});

// ---- reading less ------------------------------------------------------------------------------------------------

test('ready tasks without comments and drafts nobody needs are not read, and the plan is that of the full read', async () => {
  const lean = fakeGitHub(board());
  const snap = await fetchSnapshot(ctx, cfg, io(lean));
  // Comments: only the ready tasks that have any. #10, #11 and #16 have none; the tasks in flight came with theirs.
  assert.deepEqual(askedFor(lean.calls, 'comments'), [12, 13]);
  // Bodies: the draft a task depends on (#20) and the one a pull request covers (#21); not #22 or #23.
  assert.deepEqual(askedFor(lean.calls, 'body'), [20, 21]);
  assert.equal(snap.issues.find((i) => i.number === 22).body, '');

  const full = fakeGitHub(board());
  const all = await fetchSnapshot(ctx, cfg, { ...io(full), full: true });
  const p = planOf(snap);
  assert.deepEqual(p, planOf(all));
  // The fixture exercises what the comments and bodies decide.
  assert.deepEqual(p.actions.filter((a) => a.do === 'start').map((a) => a.issue), [10]);
  assert.ok(p.actions.some((a) => a.do === 'escalate' && a.issue === 12));
  assert.ok(p.actions.some((a) => a.do === 'stop' && a.issue === 13));
  assert.ok(p.actions.some((a) => a.do === 'review' && a.pr === 40));
});

test('every draft body is read when a rule needs them all: a broken branch, or a project with chores', async () => {
  for (const variant of [{ broken: true }, { chores: true }]) {
    const lean = fakeGitHub(board(variant));
    const snap = await fetchSnapshot(ctx, cfg, io(lean));
    assert.deepEqual(askedFor(lean.calls, 'body'), [20, 21, 22, 23], JSON.stringify(variant));
    const all = await fetchSnapshot(ctx, cfg, { ...io(fakeGitHub(board(variant))), full: true });
    assert.deepEqual(planOf(snap), planOf(all), JSON.stringify(variant));
  }
  // The fix for the broken branch is among the drafts: no second one is filed.
  const p = planOf(await fetchSnapshot(ctx, cfg, io(fakeGitHub(board({ broken: true })))));
  assert.equal(p.actions.some((a) => a.do === 'fix-main'), false);
  assert.ok(p.notes.some((n) => n.includes('#22 fixes it')));
});

test('a brief about one pull request reads it, the tasks it closes, the playbook and the counters, not the board', async () => {
  const fake = fakeGitHub(board());
  const snap = await fetchAround(ctx, cfg, { pr: 40, ...io(fake) });
  assert.deepEqual(fake.calls.map((c) => c.op).sort(), ['IssuesByNumber', 'PlaybookAndCounters', 'pr view']);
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

test('the record of manager rounds and the notes for the manager are read with the board, and plan the same either way', async () => {
  const snap = await fetchSnapshot(ctx, cfg, io(fakeGitHub(board({ rounds: true }))));
  assert.deepEqual(snap.rounds.runs.map((r) => Boolean(r.reserved)), [true, false]);
  assert.deepEqual(snap.notes, [{ number: 51, at: at(20) }]);
  const p = planOf(snap);
  assert.equal(p.managerRound.running.thread, 'thread-r');
  const all = await fetchSnapshot(ctx, cfg, { ...io(fakeGitHub(board({ rounds: true }))), full: true });
  assert.deepEqual(p, planOf(all));
});

test('the owner\'s newest answers are read in the same request as the board', async () => {
  const b = { ...board(), answered: [{ number: 33, closedAt: at(10) }, { number: 32, closedAt: at(300) }] };
  const fake = fakeGitHub(b);
  const snap = await fetchSnapshot(ctx, cfg, io(fake));
  assert.deepEqual(snap.answers, [{ number: 33, at: at(10) }, { number: 32, at: at(300) }]);
  assert.equal(fake.calls.filter((c) => c.op === 'Board').length, 1);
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
    return { outdated: snap.prs[0].outdated, asked, did: planOf(snap).actions.filter((a) => a.pr === 40).map((a) => a.reason ?? a.do) };
  };
  const ours = { ahead_by: 1, files: ['src/a.js', 'src/old.js'] };
  // Not behind at all: one request.
  assert.deepEqual(await read({}), { outdated: [], asked: 1, did: ['review'] });
  // Behind, on other files only, and behind on its own.
  assert.deepEqual(await read({ [`${head}...main`]: { ahead_by: 2, files: ['src/b.js'] }, [`main...${head}`]: ours }), { outdated: [], asked: 2, did: ['review'] });
  assert.deepEqual(await read({ [`${head}...main`]: { ahead_by: 2, files: ['src/old.js', 'src/b.js'] }, [`main...${head}`]: ours }), { outdated: ['src/old.js'], asked: 2, did: ['outdated'] });
  // It conflicts, or is approved: nothing to look up.
  assert.deepEqual(await read({}, { mergeable: 'CONFLICTING' }), { outdated: undefined, asked: 0, did: ['conflict'] });
  assert.equal((await read({}, { statusCheckRollup: [{ __typename: 'StatusContext', context: 'crew/review', state: 'SUCCESS' }] })).asked, 0);
});

// ---- not reading twice -------------------------------------------------------------------------------------------

test('a second command within the reuse time reads nothing, a write forgets the copy, and a fresh read always reads', async () => {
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
  let clock = Date.parse(NOW) + 3_600_000;
  const fake = fakeGitHub(board());
  // Another command writes while this one reads.
  const run = async (cmd, args) => {
    if (args[0] === 'pr') forgetSnapshot(SLUG, new Date(clock + 1).toISOString());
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
  const next = source.slice(source.indexOf('async next({ flags })'), source.indexOf('/** The board in words'));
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
  const sha = 'b'.repeat(40);
  const repo = `repos/${SLUG}`;
  const limitedKey = {
    [`${repo}/commits/main`]: { sha, commit: { committer: { date: at(90) } } },
    [`${repo}/commits/${sha}/status?per_page=100`]: { statuses: [] },
    [`${repo}/actions/runs?head_sha=${sha}&per_page=100`]: { workflow_runs: [{ id: 5, workflow_id: 1, event: 'push', run_number: 1 }] },
    [`${repo}/actions/runs/5/jobs?per_page=100`]: { jobs: [{ name: 'audit', status: 'completed', conclusion: 'failure', completed_at: at(80) }] },
  };
  const snap = await fetchSnapshot(ctx, checked, io(fakeGitHub(failing({ limitedKey }))));
  assert.deepEqual(snap.base, { sha, at: at(90), checks: [{ name: 'audit', state: 'failed', at: at(80) }] });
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
