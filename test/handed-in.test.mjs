// What an agent on another machine hands in: the program finds it between two looks, with one small question to GitHub
// (lib/handed-in.mjs), on a clock of the test's own. GitHub is testing/fake-github.mjs. Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-handed-in-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

const { answer } = await import('../testing/fake-github.mjs');
const { asker, walk } = await import('../lib/conditional.mjs');
const { handInsSince } = await import('../lib/handed-in.mjs');
const { DEFAULT_CONFIG, SIGN_LABEL, jobReportComment, marker } = await import('../lib/model.mjs');
const { plan } = await import('../lib/plan.mjs');
const { fetchSnapshot } = await import('../lib/snapshot.mjs');
const { ASK_EVERY_MS, questions, stayUp, untilDue } = await import('../lib/stay.mjs');
const { leaveWake, takeWake } = await import('../lib/wake.mjs');
const { peopleOf } = await import('../lib/writers.mjs');

const MINUTE = 60_000;
const NOW = Date.parse('2026-06-01T12:00:00Z');
const at = (minutes) => new Date(NOW + minutes * MINUTE).toISOString();
const SHA = 'f'.repeat(40);
const BODY = '## Goal\n\nSomething.\n';

let made = 0;
/** A project in a repository of its own, with an agent at work on each of three things, and what may happen to it. */
function project() {
  const slug = `acme/away-${(made += 1)}`;
  let id = 1000;
  const comment = (body, minutes, more = {}) => ({ id: (id += 1), body, createdAt: at(minutes), authorAssociation: 'OWNER', ...more });
  const run = (data) => marker('run', { ref: 'r', thread: 't', host: 'a'.repeat(12), ...data });
  const issue = (number, labels, comments = [], more = {}) => ({ number, title: `Issue ${number}`, labels, body: BODY, comments, createdAt: at(-900), updatedAt: at(-60), ...more });
  const pull = (number, task, minutes, more = {}) => ({ number, title: 'x', url: 'u', body: `Closes #${task}`, headRefName: `t/${task}-x`, headRefOid: SHA, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', createdAt: at(minutes), updatedAt: at(minutes), closingIssuesReferences: [{ number: task }], statusCheckRollup: [], comments: [], ...more });
  const board = {
    config: {},
    rights: { ada: 'write', eve: 'read' },
    issues: [
      issue(12, ['task', 'in-progress'], [comment(run({ role: 'worker' }), -60)]),
      issue(14, ['task', 'in-review']),
      issue(20, ['task', 'job', 'in-progress'], [comment(run({ role: 'worker' }), -60)]),
      // Handed in long ago: no look for these.
      issue(9, ['task'], [comment(marker('report', { result: 'done' }), -800)], { state: 'CLOSED' }),
      issue(5, [SIGN_LABEL], [], { body: 'One.' }),
    ],
    prs: [pull(40, 14, -70, { comments: [comment(run({ role: 'reviewer', sha: SHA }), -60), comment(marker('handed-in', { sha: SHA }), -65)] })],
  };
  const find = (n) => [...board.issues, ...board.prs].find((i) => i.number === n);
  const say = (n, body, more) => (minutes) => {
    find(n).comments.push(comment(body, minutes, more));
    find(n).updatedAt = at(minutes);
  };
  const calls = [];
  // What happens just before GitHub answers the first request that has this in it.
  const upon = [];
  const go = (args, input) => {
    calls.push(args);
    const i = upon.findIndex(([what]) => args.some((a) => a.includes(what)));
    if (i >= 0) upon.splice(i, 1)[0][1]();
    return answer(board, args, input);
  };
  const ask = (seen) => walk(handInsSince(asker(slug, (args) => (({ status, stdout, stderr }) => ({ code: status, out: stdout, err: stderr }))(go(args))), slug, seen, peopleOf(slug, { ask: (args) => (({ status, stdout, stderr }) => ({ code: status, out: stdout, err: stderr }))(go(args)) })));
  const read = () => fetchSnapshot({ slug, root: null, R: ['-R', slug] }, DEFAULT_CONFIG, { run: async (_, args, { input } = {}) => go(args, input), sleep: async () => {} });
  return { slug, board, find, say, pull, calls, upon, comment, run, ask, read };
}

/**
 * The program's own loop over this project for `minutes`, with a look at every heartbeat. `events` are `[minute, what]`.
 * Gives when each look was, what it planned, and every request of the questions between them.
 */
async function during(p, { minutes, events = [], heartbeat = 30 }) {
  let clock = NOW;
  const left = [...events].sort((a, b) => a[0] - b[0]);
  const passed = () => (clock - NOW) / MINUTE;
  const looks = [];
  const plans = [];
  const asked = [];
  const wake = () => takeWake(p.slug);
  const pause = async (ms) => {
    clock += ms;
    while (left.length && passed() >= left[0][0]) left[0][1](left.shift()[0]);
  };
  const over = new Error('over');
  await stayUp({
    round: async () => {
      if (passed() >= minutes) throw over;
      looks.push(passed());
      const snap = await p.read();
      const { seen } = snap;
      plans.push(plan({ ...snap, now: new Date(clock).toISOString(), machine: {} }, { ...DEFAULT_CONFIG, managerRounds: false }).actions.map((a) => `${a.do} #${a.pr ?? a.issue}`));
      return { said: { again: clock + heartbeat * MINUTE, version: 'v1', asks: { [p.slug]: { seen, from: clock } } }, failed: null };
    },
    ask: async (repo, seen) => {
      const from = p.calls.length;
      // What it is passed goes through a command line.
      const r = p.ask(JSON.parse(JSON.stringify(seen)));
      asked.push(...p.calls.slice(from));
      if (r.handIns.length) leaveWake(repo);
      return { said: { seen: r.seen }, failed: null };
    },
    log: () => {},
    print: () => {},
    wake,
    now: () => clock,
    sleep: (due, more) => untilDue(Math.min(due, NOW + minutes * MINUTE), wake, { ...more, now: () => clock, pause }),
  }).catch((e) => {
    if (e !== over) throw e;
  });
  return { looks, plans, asked };
}

const HAND_INS = {
  'an approval': (p) => p.say(40, `Fine. ${marker('verdict', { result: 'approve', sha: SHA })}`),
  'a pull request': (p) => (minutes) => void p.board.prs.push(p.pull(41, 12, minutes)),
  'a report': (p) => p.say(20, jobReportComment('done', 'Moved.', at(0))),
  'a rework handed in again': (p) => p.say(40, `Handed in again. ${marker('handed-in', { sha: SHA })}`),
};

test('an approval, a pull request and a report from another machine each lead to one look, within two minutes', async () => {
  for (const [what, happens] of Object.entries(HAND_INS)) {
    // Just after a question, just before one, and in between.
    for (const when of [2.01, 5, 7.99]) {
      const p = project();
      const { looks } = await during(p, { minutes: 25, events: [[when, happens(p)]] });
      assert.equal(looks.length, 2, `${what} at ${when}: looks at ${looks}`);
      assert.ok(looks[1] >= when && looks[1] <= when + ASK_EVERY_MS / MINUTE, `${what} at ${when} was noticed at ${looks[1]}`);
    }
  }
});

test('an hour in which nothing happens costs at most 30 requests between the looks, all of them reads', async () => {
  // However often the whole looks come: each begins the count anew.
  for (const heartbeat of [15, 30, 180]) {
    const p = project();
    const { looks, asked } = await during(p, { minutes: 60, heartbeat });
    assert.equal(looks.length, Math.max(1, 60 / heartbeat), `${looks}`);
    assert.ok(asked.length > 20 && asked.length <= 30, `${asked.length} requests at a heartbeat of ${heartbeat}`);
    assert.deepEqual([...new Set(asked.map((args) => args.slice(0, 3).join(' ')))], [`api -i repos/${p.slug}/issues?state=open&sort=updated&direction=desc&per_page=100`]);
  }
});

test('whatever else happens leads to no look: a comment, a label, a record, the sign of life, and what a stranger wrote', async () => {
  const p = project();
  const eve = { author: { login: 'eve' }, authorAssociation: 'MEMBER' };
  const verdict = marker('verdict', { result: 'approve', sha: SHA });
  const { looks } = await during(p, {
    minutes: 28,
    events: [
      [3, p.say(12, 'Going well.')],
      [5, (m) => Object.assign(p.find(14), { labels: ['task', 'in-review', 'priority'], updatedAt: at(m) })],
      [7, p.say(12, `A worker has started. ${marker('run', { role: 'worker', ref: 'r2' })}`)],
      [9, (m) => Object.assign(p.find(5), { body: 'Two.', updatedAt: at(m) })],
      [11, p.say(40, verdict, eve)],
      [13, p.say(40, verdict, { author: { login: 'mallory' }, authorAssociation: 'NONE' })],
      [15, (m) => void p.board.prs.push(p.pull(50, 12, m, { author: { login: 'mallory' } }))],
      // Quoted, a marker counts for nothing.
      [17, p.say(20, 'It printed <\u200b!-- crew:report {} -->')],
    ],
  });
  assert.deepEqual(looks, [0]);
  // Someone else than the owner who may write counts.
  assert.deepEqual((await during(project(), { minutes: 1 })).looks, [0]);
  const q = project();
  const { looks: again } = await during(q, { minutes: 20, events: [[3, q.say(40, verdict, { author: { login: 'ada' }, authorAssociation: 'COLLABORATOR' })]] });
  assert.equal(again.length, 2);
});

const LISTED = '/issues?state=open&sort=created';
const CHANGES = '/issues/comments?sort=updated';
/** The two halves of a hand-in, in the order an agent makes them; the label in the same second as the comment, or later. */
const reported = (p) => () => p.say(20, jobReportComment('done', 'Moved.', at(0)))(0);
const againHandedIn = (p) => () => p.say(40, `Handed in again. ${marker('handed-in', { sha: SHA })}`)(0);
const labelled = (p, n, minutes = 0) => () => Object.assign(p.find(n), { labels: p.find(n).labels.map((l) => (l === 'in-progress' ? 'in-review' : l)), updatedAt: at(minutes) });
/** #14 was sent back, and its worker is on the same commit. */
function sentBack(p) {
  p.find(40).comments = [p.comment(marker('handed-in', { sha: SHA }), -65), p.comment(p.run({ role: 'reviewer', sha: SHA }), -60), p.comment(marker('verdict', { result: 'reject', sha: SHA, at: at(-50) }), -50)];
  p.find(40).statusCheckRollup = [{ __typename: 'StatusContext', context: 'crew/review', state: 'FAILURE', createdAt: at(-50) }];
  Object.assign(p.find(14), { labels: ['task', 'in-progress'], comments: [p.comment(p.run({ role: 'worker', at: at(-90) }), -90), p.comment(p.run({ role: 'rework', reason: 'review', sha: SHA, at: at(-40) }), -40)] });
}

test('a hand-in while a look reads the board leads to one more look, which sees it whole, and to no further one', async () => {
  const cases = {
    'a report and its label, after the rows were read': [(p) => p.upon.push([CHANGES, () => (reported(p)(), labelled(p, 20)())]), 'review #20'],
    'the label of a report, after the rows were read': [(p) => (reported(p)(), p.upon.push([CHANGES, labelled(p, 20)])), 'review #20'],
    'the label of a report, long after its comment': [(p) => (reported(p)(), p.upon.push([CHANGES, labelled(p, 20, 1)])), 'review #20'],
    'a rework handed in again and its label, after the rows were read': [(p) => (sentBack(p), p.upon.push([CHANGES, () => (againHandedIn(p)(), labelled(p, 14)())])), 'review #40'],
    'the label of a rework handed in again': [(p) => (sentBack(p), againHandedIn(p)(), p.upon.push([CHANGES, labelled(p, 14)])), 'review #40'],
    // The first comment there: the rows said that there is nothing to read.
    'a report on a job without any comment': [(p) => ((p.find(20).comments = []), p.upon.push([CHANGES, () => (reported(p)(), labelled(p, 20)())])), 'review #20'],
  };
  for (const [what, [happens, then]] of Object.entries(cases)) {
    const p = project();
    happens(p);
    const { looks, plans } = await during(p, { minutes: 25 });
    assert.equal(p.upon.length, 0, `${what}: it did not happen`);
    assert.equal(plans[0].includes(then), false, `${what}: the first look already plans ${plans[0]}`);
    assert.deepEqual(looks, [0, ASK_EVERY_MS / MINUTE], what);
    assert.ok(plans[1].includes(then), `${what}: the second look plans ${plans[1]}`);
  }
  // Both there before the rows are read: the look sees it, and no other follows.
  const p = project();
  p.upon.push([LISTED, () => (reported(p)(), labelled(p, 20)())]);
  const { looks, plans } = await during(p, { minutes: 25 });
  assert.deepEqual([looks, plans[0].includes('review #20')], [[0], true]);
});

test('a hand-in whose label never comes leads to no look again and again, and an earlier one is not taken for it', async () => {
  const p = project();
  reported(p)();
  const { looks, asked } = await during(p, { minutes: 60, heartbeat: 180 });
  assert.deepEqual(looks, [0]);
  assert.ok(asked.length <= 30, `${asked.length} requests`);
  // Sent back after an earlier report: its worker is at work, and the label it takes off then is about the next.
  const back = project();
  reported(back)();
  back.say(20, back.run({ role: 'rework' }))(0);
  assert.deepEqual((await back.read()).seen.late, []);
  sentBack(back);
  assert.deepEqual((await back.read()).seen.late, []);
});

test('a hand-in in the very second of the last change that was seen is not missed', async () => {
  const p = project();
  p.say(12, 'A note.')(0);
  const { seen } = await p.read();
  assert.deepEqual(p.ask(seen), { seen, handIns: [] });
  HAND_INS['an approval'](p)(0);
  assert.deepEqual(p.ask(seen).handIns, [{ number: 40, what: 'verdict' }]);
  // It is reported once: the next question goes on from there.
  assert.deepEqual(p.ask(p.ask(seen).seen).handIns, []);
  // Of what was seen before, nothing is known or understood: rather one look too many.
  for (const lost of [{}, null, { prs: 'x', comment: 'y', late: 'z', board: 3 }]) assert.ok(p.ask(lost).handIns.length > 0);
});

test('a look overwrites the sign of life, and that makes no question dearer', async () => {
  const p = project();
  const { seen } = await p.read();
  Object.assign(p.find(5), { body: 'Two.', updatedAt: at(1) });
  p.calls.length = 0;
  assert.deepEqual(p.ask(seen).handIns, []);
  assert.equal(p.calls.length, 1);
});

test('a question that fails is asked again and logged once, one refused for a limit waits for it, and one with nothing to ask ends', async () => {
  let clock = NOW;
  const lines = [];
  const asked = [];
  const answers = [{ said: null, failed: 'no such host' }, { said: null, failed: 'no such host' }, { said: { seen: 'two' }, failed: null }, { said: { seen: 'two', again: NOW + 60 * MINUTE }, failed: null }, { said: { seen: null }, failed: null }];
  const q = questions({ ask: async (repo, seen) => (asked.push([repo, seen, (clock - NOW) / MINUTE]), answers.shift()), log: (who, text) => lines.push(`${who}: ${text}`), now: () => clock });
  q.set('acme/a', { seen: 'one', from: NOW });
  q.set('acme/b', { seen: 'never', from: NOW });
  q.set('acme/b', null);
  for (; clock <= NOW + 90 * MINUTE; clock += MINUTE) await q.due();
  assert.deepEqual(asked.map(([, ...rest]) => rest), [['one', 2], ['one', 4], ['one', 6], ['two', 8], ['two', 60]]);
  assert.deepEqual(lines, ['acme/a: asking what was handed in FAILED, asked again every 2 minutes: no such host']);
});

test('a record that only restarted the clock of a rework is no second try at it', () => {
  const pr = { number: 40, issue: 12, issues: [12], title: 'x', sha: SHA, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [] };
  const task = { number: 12, title: 'x', kind: 'task', state: 'in-progress', labels: ['task', 'in-progress'], deps: [], area: [], priority: false, updatedAt: at(-5), createdAt: at(-9000) };
  const rework = (minutes, more = {}) => ({ role: 'rework', reason: 'review', ref: 'r', thread: 't', sha: SHA, at: at(minutes), ...more });
  const does = (...runs) => plan({ repo: 'acme/tools', now: at(0), issues: [task], prs: [pr], deps: {}, runs: { 12: runs }, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null, machine: {} }, DEFAULT_CONFIG).actions.map((a) => a.do);
  assert.deepEqual(does(rework(-6000), rework(-5000, { again: true })), ['rework']);
  assert.deepEqual(does(rework(-6000), rework(-5000)), ['escalate']);
});
