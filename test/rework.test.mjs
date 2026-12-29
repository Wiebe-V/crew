// A rework is decided on a commit. When the worker hands in another before it starts, nothing of it is carried out, and
// one that slips through all the same is put right by a later tick. The real commands on a made-up GitHub that keeps what
// is written (testing/fake-github.mjs), and the program's steps (lib/run.mjs) with stand-ins for the agents.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-rework-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, marker, readMarkers } = await import('../lib/model.mjs');
const { forProgram, handedInMeanwhile, plan } = await import('../lib/plan.mjs');
const { carryOut, stepsOf } = await import('../lib/run.mjs');
const { CrewError } = await import('../lib/sh.mjs');
const { dropLeftover } = await import('../lib/snapshot.mjs');

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const said = (name, data, minutes) => ({ body: `x ${marker(name, { ...data, at: ago(minutes) })}`, createdAt: ago(minutes), authorAssociation: 'OWNER' });

let made = 0;
/** A project whose pull request #40, for task #12, was sent back on commit A. `run` is what its worker's record says too. */
function project(run = {}) {
  const home = join(dir, `machine ${(made += 1)}`);
  const file = `${home}.json`;
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const change = (fn) => {
    const b = read();
    fn(b.issues[0], b.prs.find((p) => p.number === 40), b);
    writeFileSync(file, JSON.stringify(b));
  };
  writeFileSync(file, JSON.stringify({
    config: { managerRounds: false },
    issues: [{ number: 12, title: 'Add the field', url: 'u', state: 'OPEN', labels: ['task', 'in-review'], body: '## Goal\n\nSmall.\n', createdAt: ago(100), updatedAt: ago(5), comments: [said('run', { role: 'worker', ref: 'W', thread: 'T', ...run }, 60)] }],
    prs: [{ number: 40, title: 'Add the field', url: 'https://example.test/pr/40', body: 'Closes #12', headRefName: 't/12-x', baseRefName: 'main', headRefOid: A, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', state: 'OPEN', createdAt: ago(50), updatedAt: ago(5), closingIssuesReferences: [{ number: 12 }], comments: [said('verdict', { result: 'reject', sha: A }, 10)], statusCheckRollup: [{ __typename: 'StatusContext', context: 'crew/review', state: 'FAILURE', createdAt: ago(10) }] }],
  }));
  const crew = (args) =>
    new Promise((resolve, reject) => {
      const env = { ...process.env, CREW_HOME: home, FAKE_BOARD: file, FAKE_LOG: `${home}.log`, FAKE_LIVE: '1' };
      execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, ...args, '--repo', 'acme/tools'], { cwd: dir, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => (e ? reject(new CrewError(err)) : resolve(out)));
    });
  return {
    crew,
    change,
    task: () => read().issues[0],
    next: async () => JSON.parse(await crew(['next'])),
    // What `crew submit` leaves on the board for a new commit.
    handIn: (minutes = 0) => change((task, pr) => {
      Object.assign(pr, { headRefOid: B, statusCheckRollup: [] });
      pr.comments.push(said('handed-in', { sha: B }, minutes));
      task.labels = ['task', 'in-review'];
    }),
  };
}

/** Carries an action out as the program does. `calls` are those on agents; `during` is done while an agent is called. */
async function carry(p, action, during = () => {}) {
  const calls = [];
  const call = (name, value) => async (given) => {
    calls.push([name, given.thread ?? given.threadId ?? null]);
    if (name !== 'stop') during();
    return value;
  };
  const agents = { message: call('message', { ref: 'R' }), start: call('start', { ref: 'N', thread: 'new' }), stop: call('stop', {}) };
  const done = await carryOut(stepsOf(action, { repo: 'acme/tools' }), { crew: p.crew, agents, wait: () => {} });
  return { calls, ...done };
}
const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue}`);
const reworksOn = (task) => readMarkers(task.comments, 'run').filter((r) => r.role === 'rework').map((r) => r.sha);

describe('a rework planned on one commit, with another handed in before it starts', { concurrency: 3 }, () => {
  const ways = {
    'in the thread of its worker': [{}, {}],
    'in the chat of the owner': [{ here: true }, {}],
    'by a new agent': [{}, { fresh: true, thread: null }],
    'on another machine': [{}, { host: 'attic-box', message: 'Read your brief.', environmentId: 'env-1' }],
  };
  for (const [way, [run, more]] of Object.entries(ways)) {
    test(`${way}: nothing is written, nobody hears of it, and the new commit is reviewed next`, async () => {
      const p = project(run);
      const [action] = (await p.next()).actions;
      assert.deepEqual([action.do, action.sha], ['rework', A]);
      p.handIn();
      const before = p.task();
      const { calls } = await carry(p, { ...action, ...more });
      assert.deepEqual(calls, []);
      assert.deepEqual([p.task().labels, p.task().comments], [before.labels, before.comments]);
      const [then] = (await p.next()).actions;
      assert.deepEqual([then.do, then.pr, then.sha], ['review', 40, B]);
    });
  }

  test('handed in after the message went out: the claim writes nothing, and only an agent that is new is stopped', async () => {
    for (const [more, expected] of [[{}, [['message', 'T']]], [{ fresh: true, thread: null }, [['start', null], ['stop', 'new']]]]) {
      const p = project();
      const [action] = (await p.next()).actions;
      const { calls } = await carry(p, { ...action, ...more }, p.handIn);
      assert.deepEqual(calls, expected);
      assert.deepEqual([p.task().labels, reworksOn(p.task())], [['task', 'in-review'], []]);
    }
  });

  test('while its commit is still the head it starts as before, whatever the reason', async () => {
    for (const reason of ['review', 'conflict', 'checks']) {
      const p = project();
      const [action] = (await p.next()).actions;
      const { calls, failed } = await carry(p, { ...action, reason });
      assert.deepEqual([calls, failed], [[['message', 'T']], []], reason);
      assert.deepEqual([p.task().labels, reworksOn(p.task())], [['task', 'in-progress'], [A]], reason);
    }
  });

  test('a newer pull request from a fork that closes the same task does not stand in the way', async () => {
    const p = project();
    const [action] = (await p.next()).actions;
    // GitHub gives the newest first.
    p.change((_, pr, b) => b.prs.unshift({ ...pr, number: 41, url: 'https://example.test/pr/41', headRefName: 'mine', headRefOid: B, isCrossRepository: true, author: { __typename: 'User', login: 'mallory' }, authorAssociation: 'NONE', comments: [], statusCheckRollup: [] }));
    const { calls, failed } = await carry(p, action);
    assert.deepEqual([calls, failed], [[['message', 'T']], []]);
    assert.deepEqual([p.task().labels, reworksOn(p.task())], [['task', 'in-progress'], [A]]);
  });

  test('a claim that fails and is refused at its second try stops the new agent too', async () => {
    const p = project();
    const [action] = (await p.next()).actions;
    let claims = 0;
    const crew = async (args) => {
      if (args[0] !== 'claim' || (claims += 1) > 1) return p.crew(args);
      p.handIn();
      throw new CrewError('No answer within 60 seconds.');
    };
    const { calls } = await carry({ ...p, crew }, { ...action, fresh: true, thread: null });
    assert.deepEqual([claims, calls], [2, [['start', null], ['stop', 'new']]]);
    assert.deepEqual([p.task().labels, reworksOn(p.task())], [['task', 'in-review'], []]);
  });

  test('a hand-in between the last look and the write: a later tick puts the task back in review', async () => {
    const p = project();
    const [action] = (await p.next()).actions;
    await carry(p, action);
    // The hand-in's own label came first, and that of the rework over it.
    p.handIn(3);
    p.change((task) => (task.labels = ['task', 'in-progress']));
    const later = await p.next();
    assert.deepEqual(p.task().labels, ['task', 'in-review']);
    assert.deepEqual(later.repaired, [{ issue: 12, state: 'in-review', removed: ['in-progress'] }]);
    assert.match(later.notes.join('\n'), /#40 was handed in after that was decided/);
    assert.deepEqual(kinds(later), ['review:12']);
  });
});

// ---- the planner ----------------------------------------------------------------------------------------------------------

const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, managerRounds: false, ...over });
const board = (state, runs, pr) => ({
  now: new Date().toISOString(), deps: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null, runs: { 12: runs },
  issues: [{ number: 12, title: 't', kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5) }],
  prs: [{ number: 40, issue: 12, issues: [12], title: 'p', branch: 't/12-x', sha: A, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], handIns: [], ...pr }],
});
const worker = { role: 'worker', ref: 'W', thread: 'T', at: ago(60) };

test('a rework names the commit it was decided on, for every reason, and a newer commit makes it another attempt', () => {
  const sentBack = { review: { state: 'FAILURE', at: ago(9) }, verdicts: [{ result: 'reject', sha: A, at: ago(10) }] };
  const stack = { role: 'worker', at: ago(61), stackOn: { issue: 11, pr: 39, branch: 't/11-x', sha: B } };
  const cases = {
    review: [[worker], sentBack],
    conflict: [[worker], { mergeable: 'CONFLICTING' }],
    checks: [[worker], { checks: [{ name: 'ci', state: 'failed' }] }, { requiredChecks: ['ci'] }],
    outdated: [[worker], { outdated: ['a.txt'], updates: [{ sha: A, at: ago(300) }] }],
    'stack-merged': [[stack, worker], {}, {}, { stackPrs: { 39: 'MERGED' } }],
    // The pull request it was started on moved on to another commit.
    restack: [[stack, worker], {}, {}, (snap) => ({ issues: [...snap.issues, { ...snap.issues[0], number: 11 }], prs: [...snap.prs, { ...snap.prs[0], number: 39, issue: 11, issues: [11], branch: 't/11-x', sha: 'c'.repeat(40) }] })],
    waited: [[worker], {}, {}, (snap) => ({ issues: [{ ...snap.issues[0], state: 'ready', labels: ['task', 'ready'] }], waits: { 12: [{ on: [], at: ago(5) }] } })],
  };
  for (const [reason, [runs, pr, over, more = {}]] of Object.entries(cases)) {
    const plain = board('in-review', runs, pr);
    const snap = { ...plain, ...(typeof more === 'function' ? more(plain) : more) };
    const a = plan(snap, cfg(over)).actions.find((x) => x.issue === 12);
    assert.deepEqual([a?.do, a?.reason, a?.sha], ['rework', reason, A]);
    const attempt = (sha) => forProgram([{ ...a, sha }], snap)[0].attempt;
    assert.equal(attempt(A), attempt(A));
    assert.notEqual(attempt(A), attempt(B));
  }
});

test('only a hand-in that came after the rework was decided puts a task back in review', () => {
  const rework = (sha) => ({ ...worker, role: 'rework', reason: 'review', sha, at: ago(10) });
  const of = (run, handIns, state = 'in-progress') => {
    const snap = board(state, [worker, run], { handIns });
    return handedInMeanwhile(snap.issues[0], snap)?.state ?? null;
  };
  assert.equal(of(rework(B), [{ sha: A, at: ago(11) }]), 'in-review', 'whatever the clocks say, another commit came later');
  assert.equal(of(rework(A), [{ sha: A, at: ago(5) }]), 'in-review', 'the same commit, handed in again');
  assert.equal(of(rework(B), [{ sha: A, at: ago(1) }]), null, 'its own command may be about to set the label');
  assert.equal(of(rework(A), [{ sha: A, at: ago(30) }]), null, 'the hand-in the verdict was on');
  assert.equal(of(rework(B), []), null, 'pushed and not handed in');
  assert.equal(of(rework(B), [{ sha: B, at: ago(5) }]), null, 'pushed more since');
  assert.equal(of(worker, [{ sha: A, at: ago(5) }]), null, 'no rework');
  assert.equal(of(rework(B), [{ sha: A, at: ago(5) }], 'in-review'), null);
});

test('a task that moved on since the board was read is not put back in review', () => {
  const mend = { issue: 12, state: 'in-review', leftover: ['in-progress'], handedIn: 40 };
  const on = (labels) => {
    const writes = [];
    const run = (method, _path, body) => (method === 'GET' ? labels.map((name) => ({ name })) : void writes.push(body.labels));
    return [dropLeftover({ slug: 'acme/tools' }, mend, run), writes];
  };
  assert.deepEqual(on(['task', 'in-progress']), [['in-progress'], [['task', 'in-review']]]);
  for (const now of ['ready', 'in-review', 'blocked']) assert.deepEqual(on(['task', now]), [[], []]);
});
