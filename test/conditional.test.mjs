// Reading the board with conditional requests: what GitHub says is unchanged is taken from the copy kept here, and
// whatever someone else changed is always seen. GitHub is testing/fake-github.mjs, which tags its answers and says "304"
// as GitHub does. Each change is made to the board between two reads, and the second read must equal one that starts
// from nothing.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-conditional-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { answer } = await import('../testing/fake-github.mjs');
const { fetchSnapshot } = await import('../lib/snapshot.mjs');
const { asker, walk } = await import('../lib/conditional.mjs');
const { commentsOn, oneRow } = await import('../lib/reads.mjs');
const { pruneAnswers, readAnswer, saveAnswer } = await import('../lib/state.mjs');
const { DEFAULT_CONFIG, marker } = await import('../lib/model.mjs');

const NOW = Date.now();
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();
const said = (body, minutesAgo = 100, more = {}) => ({ body, createdAt: at(minutesAgo), authorAssociation: 'OWNER', ...more });
const run = (ref) => marker('run', { role: 'worker', ref, thread: 'thread-1' });
const BODY = '## Goal\n\nSomething.\n';

let made = 0;
/** A board in a repository of its own, so that nothing is kept of it yet, and the ways to read it. */
function project() {
  const slug = `acme/tools-${(made += 1)}`;
  const issue = (number, labels, more = {}) => ({ number, title: `Issue ${number}`, labels, body: BODY, comments: [], createdAt: at(5000 - number), updatedAt: at(100), ...more });
  const board = {
    config: {},
    rights: { ada: 'write', eve: 'read' },
    issues: [
      issue(1, ['playbook'], { body: '## After a merge\n\nRun the tests.\n' }),
      issue(12, ['task', 'in-progress'], { comments: [said(`A worker has started. ${run('agent-1')}`)] }),
      issue(13, ['task', 'ready'], { author: { login: 'ada' }, comments: [said('A note.')] }),
      issue(14, ['task', 'in-review']),
      issue(15, ['task']),
      issue(9, ['task'], { state: 'CLOSED' }),
      issue(16, ['task', 'ready'], { body: `${BODY}\nDepends on: #9\n` }),
    ],
    prs: [{ number: 40, title: 'Two', url: 'u', body: 'Closes #14', headRefName: 't/14-two', headRefOid: 'f'.repeat(40), isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', createdAt: at(90), updatedAt: at(90), closingIssuesReferences: [{ number: 14 }], statusCheckRollup: [], comments: [said('Review started.', 90)] }],
    statuses: [{ context: 'crew/after-merge', state: 'success', description: 'ok', created_at: at(300), url: `u/statuses/${'a'.repeat(40)}` }],
  };
  const calls = [];
  const go = (args, input) => {
    const r = answer(board, args, input);
    calls.push({ args, status: Number(/^HTTP\/[\d.]+ (\d+)/.exec(r.stdout)?.[1] ?? 0), graphql: args.includes('graphql') });
    return r;
  };
  const read = async () => {
    calls.length = 0;
    const { now, ...snap } = await fetchSnapshot({ slug, root: null, R: ['-R', slug] }, DEFAULT_CONFIG, { run: async (cmd, args, { input } = {}) => go(args, input), sleep: async () => {} });
    // Measured anew by every read, like the time of it: nothing GitHub said.
    delete snap.machine.load;
    return snap;
  };
  const forget = () => rmSync(join(home, 'answers', slug.replace('/', '__')), { recursive: true, force: true });
  const find = (n) => [...board.issues, ...board.prs].find((i) => i.number === n);
  const q = asker(slug, (args) => {
    const r = go(args);
    return { code: r.status, out: r.stdout, err: r.stderr };
  });
  return { slug, board, calls, read, forget, find, q };
}

/** Makes `change` between two reads. Returns both; the second must be what a read from nothing gives. */
async function around(change, prepare = () => {}) {
  const p = project();
  prepare(p);
  const before = await p.read();
  change(p);
  const seen = await p.read();
  p.forget();
  assert.deepEqual(seen, await p.read(), 'as a read from nothing');
  return { before, seen, p };
}

test('while nothing changes, a second read is answered "not modified" and costs one point of GraphQL', async () => {
  const p = project();
  const first = await p.read();
  assert.deepEqual(await p.read(), first);
  const rest = p.calls.filter((c) => !c.graphql);
  assert.ok(rest.length >= 4);
  // The file that is not there has no tag; everything else is as it was.
  assert.deepEqual([...new Set(rest.filter((c) => !c.args.some((a) => a.includes('/contents/'))).map((c) => c.status))], [304]);
  assert.deepEqual(p.calls.filter((c) => c.graphql).map((c) => /query (\w+)/.exec(c.args.join(' '))[1]), ['OpenPullRequests']);
});

test('a new comment is seen, on a task and on a pull request', async () => {
  const add = (n, body) => (p) => {
    p.find(n).comments.push(said(body, 5));
    p.find(n).updatedAt = at(5);
  };
  const task = await around(add(12, `Another. ${run('agent-2')}`));
  assert.deepEqual([task.before, task.seen].map((s) => s.runs[12].map((r) => r.ref)), [['agent-1'], ['agent-1', 'agent-2']]);
  const pr = await around(add(40, `## Review ${marker('verdict', { result: 'approve', sha: 'f'.repeat(40) })}`));
  assert.deepEqual([pr.before, pr.seen].map((s) => s.prs[0].verdicts.length), [0, 1]);
});

test('a comment that was edited is seen, although GitHub moves nothing on its issue for that', async () => {
  const edit = (p) => Object.assign(p.find(12).comments[0], { body: `Changed. ${run('agent-9')}`, updatedAt: at(3) });
  assert.equal((await around(edit)).seen.runs[12][0].ref, 'agent-9');
  // Also in the very second its last change was made in, and when so much was said since that the list of changes does not reach back to it.
  assert.equal((await around((p) => (p.find(12).comments[0].body = `Changed. ${run('agent-8')}`))).seen.runs[12][0].ref, 'agent-8');
  const busy = (p) => {
    edit(p);
    p.find(15).comments = Array.from({ length: 130 }, () => said('Talk.', 2));
    Object.assign(p.find(15), { updatedAt: at(2) });
  };
  assert.equal((await around(busy)).seen.runs[12][0].ref, 'agent-9');
});

test('a comment that was deleted is gone, also when another took its place', async () => {
  const gone = await around((p) => Object.assign(p.find(12), { comments: [], updatedAt: at(4) }));
  assert.deepEqual(gone.seen.runs[12], []);
  const swapped = await around((p) => Object.assign(p.find(12), { comments: [said(`New. ${run('agent-3')}`, 4, { id: 777 })], updatedAt: at(4) }));
  assert.deepEqual(swapped.seen.runs[12].map((r) => r.ref), ['agent-3']);
});

test('a label, a new issue, a closed one and an edited text are seen', async () => {
  const labelled = await around((p) => Object.assign(p.find(15), { labels: ['task', 'ready'], updatedAt: at(4) }));
  assert.deepEqual([labelled.before, labelled.seen].map((s) => s.issues.find((i) => i.number === 15).state), ['draft', 'ready']);
  const opened = await around((p) => p.board.issues.push({ ...p.find(15), number: 50 }));
  assert.ok(opened.seen.issues.some((i) => i.number === 50));
  const closed = await around((p) => Object.assign(p.find(15), { state: 'CLOSED', updatedAt: at(4) }));
  assert.equal(closed.seen.issues.some((i) => i.number === 15), false);
  const edited = await around((p) => Object.assign(p.find(15), { body: 'Else.', updatedAt: at(4) }));
  assert.equal(edited.seen.issues.find((i) => i.number === 15).body, 'Else.');
});

test('a status on the head, a check, a conflict and a new head of a pull request are seen', async () => {
  const status = await around((p) => p.board.statuses.unshift({ context: 'crew/after-merge', state: 'failure', description: 'broken: tests fail', created_at: at(1), url: `u/statuses/${'a'.repeat(40)}` }));
  assert.deepEqual([status.before, status.seen].map((s) => s.afterMerge.state), ['success', 'broken']);
  // None of these moves the pull request's own time.
  const check = await around((p) => p.find(40).statusCheckRollup.push({ __typename: 'StatusContext', context: 'crew/review', state: 'SUCCESS', createdAt: at(1) }));
  assert.equal(check.seen.prs[0].review.state, 'SUCCESS');
  assert.equal((await around((p) => (p.find(40).mergeable = 'CONFLICTING'))).seen.prs[0].mergeable, 'CONFLICTING');
  assert.equal((await around((p) => (p.find(40).headRefOid = 'e'.repeat(40)))).seen.prs[0].sha, 'e'.repeat(40));
});

test('a closed dependency is asked about once, and is open again the moment it is opened again', async () => {
  const p = project();
  assert.equal((await p.read()).deps[9].state, 'CLOSED');
  await p.read();
  assert.equal(p.calls.some((c) => c.args.join(' ').includes('ClosedIssues')), false);
  Object.assign(p.find(9), { state: 'OPEN', updatedAt: at(1) });
  assert.equal((await p.read()).deps[9].state, 'OPEN');
});

test('a text a stranger edited last is no task from the next read on, and is one again once the project wrote it anew', async () => {
  const eve = { __typename: 'User', login: 'eve' };
  const p = project();
  assert.ok((await p.read()).issues.some((i) => i.number === 13));
  Object.assign(p.find(13), { body: 'EVIL', editor: eve, lastEditedAt: at(4), updatedAt: at(4) });
  const evil = await p.read();
  assert.deepEqual(evil.strangers.map((s) => [s.number, s.did, s.who]), [[13, 'edited', 'eve']]);
  assert.equal(evil.issues.some((i) => i.number === 13), false);
  // The same words, now written by someone who may: only the issue's time tells.
  Object.assign(p.find(13), { editor: { __typename: 'User', login: 'ada' }, lastEditedAt: at(2), updatedAt: at(2) });
  assert.deepEqual((await p.read()).strangers, []);
});

test('a text and its editor are taken from one answer, so a stranger\'s words never pass for the project\'s', async () => {
  // REST still gives the stranger's text; by the time GraphQL is asked, a colleague has written it anew.
  const p = project();
  Object.assign(p.find(13), { body: 'EVIL', editor: { __typename: 'User', login: 'ada' }, lastEditedAt: at(1) });
  const real = p.find(13);
  const late = { ...real, body: 'Written anew.' };
  const run2 = async (cmd, args) => answer(args.includes('graphql') ? { ...p.board, issues: p.board.issues.map((i) => (i === real ? late : i)) } : p.board, args);
  const snap = await fetchSnapshot({ slug: p.slug, root: null, R: [] }, DEFAULT_CONFIG, { run: run2, sleep: async () => {} });
  assert.equal(snap.issues.find((i) => i.number === 13).body, 'Written anew.');
});

test('one task is read on its own, each time asked of GitHub, and its new comment is seen at once', () => {
  const p = project();
  const show = () => ({ row: walk(oneRow(p.q, p.slug, 13)), comments: walk(commentsOn(p.q, p.slug, 13)) });
  assert.equal(show().comments.length, 1);
  assert.deepEqual([show().row.number, p.calls.slice(-2).map((c) => c.status)], [13, [304, 304]]);
  p.find(13).comments.push(said('More.', 1));
  assert.deepEqual(show().comments.map((c) => c.body), ['A note.', 'More.']);
  assert.equal(walk(oneRow(p.q, p.slug, 999)), null);
});

test('an answer nobody asked for in a week is deleted, and one that cannot be read counts as none', () => {
  saveAnswer('acme/old', 'a', { tag: 'x', value: 1 });
  pruneAnswers('acme/old');
  assert.equal(readAnswer('acme/old', 'a').value, 1);
  pruneAnswers('acme/old', 7, Date.now() + 8 * 24 * 3600_000);
  assert.equal(readAnswer('acme/old', 'a'), null);
});
