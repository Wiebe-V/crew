// The real command against a made-up board, for what only shows end to end: what a run on another machine writes on the
// board, that the next `crew next` finds it again from that, and that crew works with a key that may not read checks.
// Only `gh` is a stand-in (testing/fake-github.mjs) that answers from a made-up board and logs every call. The refusal it
// gives is GitHub's own text. Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-hosts-cli-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');

const { CLOCK } = await import('../testing/clock.mjs');
const { PRELOAD, logged, written } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { jobReportComment, marker, readMarkers } = await import('../lib/model.mjs');

const SHA = 'd'.repeat(40);
const HEAD = 'f'.repeat(40);
const START = Date.now();
const AT = new Date(START - 5 * 60_000).toISOString();
const said = (body) => ({ body, createdAt: AT, authorAssociation: 'OWNER' });
const issue = (number, title, labels, comments = [], body = '## Goal\n\nSomething small.\n') => ({ number, title, url: `https://example.test/${number}`, createdAt: AT, updatedAt: AT, author: { __typename: 'User', login: 'acme' }, state: 'OPEN', labels, body, comments });

/** `statuses` and `jobs` are what GitHub holds on the pull request's commit, as its REST API gives them. */
const board = ({ limited = false, statuses = [], jobs = [], actions = true, prComments = [], issues = [] } = {}) => ({
  sha: SHA, limited, prStatuses: statuses, jobs, actions,
  config: { checks: ['npm test'], requiredChecks: ['ci / test', 'outside app'] },
  issues: [
    issue(1, 'Playbook', ['playbook'], [], '## After a merge\n\n1. Run the tests.\n'),
    issue(12, 'Add the field', ['task', 'ready']),
    issue(15, 'Add the footer', ['task', 'in-review']),
    issue(20, 'Move the data', ['task', 'job', 'in-review'], [said(jobReportComment('done', 'Moved.', AT))]),
    issue(30, 'Which colour?', ['needs-owner']),
    ...issues,
  ],
  prs: [{ number: 40, title: 'Add the footer', url: 'https://example.test/pr/40', body: 'Closes #15', headRefName: 't/15-add-the-footer', headRefOid: HEAD, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: AT, closingIssuesReferences: [{ number: 15 }], comments: prComments, state: 'OPEN' }],
});

const folder = join(dir, 'a project');
mkdirSync(folder);
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/tools.git']]) execFileSync('git', args, { cwd: folder });

const HOST = { name: 'attic-box', environmentId: 'env-1234-secret', crew: '/srv/kit/bin/crew.mjs', maxAgents: 5, projects: { 'acme/tools': { projectId: 'proj-9', roles: ['worker', 'reviewer', 'round'] } } };

/**
 * A machine of its own (its crew folder), on which each run of the command sees board `b` and is logged. Its clock is the
 * test's: each run is a second after the one before it, however long they take. `now()` is the time of the last one.
 */
let machines = 0;
function machine(b, { hosts = null, freeGb = 32 } = {}) {
  const id = (machines += 1);
  const home = join(dir, `machine ${id}`);
  mkdirSync(home);
  if (hosts) writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: { hosts } }));
  const log = join(home, 'gh.log');
  const boardFile = join(home, 'board.json');
  const set = (next) => writeFileSync(boardFile, JSON.stringify(next));
  set(b);
  let clock = START;
  const run = (...args) =>
    new Promise((resolve) => {
      const env = { ...process.env, CREW_HOME: home, FAKE_BOARD: boardFile, FAKE_LOG: log, FAKE_FREE_GB: String(freeGb), FAKE_NOW: String((clock += 1000)) };
      execFile(process.execPath, ['--import', PRELOAD, '--import', CLOCK, `${KIT}/bin/crew.mjs`, ...args], { cwd: folder, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out: out.trimEnd(), err: err.trim() }));
    });
  const calls = () => logged(log);
  return { run, set, calls, now: () => clock, comments: () => calls().map(written).filter((w) => w?.comment).map((w) => w.comment) };
}
const okay = (r) => {
  assert.equal(r.code, 0, r.err);
  return r;
};

describe('the command, end to end', { concurrency: 3 }, () => {
  // ---- a run on a host ----------------------------------------------------------------------------------------------

  test('a run on a host is written as a tag alone, and the next crew next finds its agent from the board', async () => {
    const m = machine(board(), { hosts: [HOST] });
    const first = JSON.parse(okay(await m.run('next')).out);
    const start = first.actions.find((a) => a.do === 'start');
    assert.deepEqual([start.host, start.target], ['attic-box', { environmentId: HOST.environmentId, projectId: 'proj-9' }]);
    assert.ok(start.message.includes('node "/srv/kit/bin/crew.mjs" brief worker 12'));

    okay(await m.run('claim', '12', '--host', 'attic-box'));
    // The call that records the agent keeps the machine of the reservation, also when it is not named again.
    const reservation = m.comments()[0];
    const withRun = (list) => {
      const b = board();
      Object.assign(b.issues.find((i) => i.number === 12), { labels: ['task', 'in-progress'], comments: list.map(said) });
      return b;
    };
    m.set(withRun([reservation]));
    okay(await m.run('claim', '12', '--ref', 'agent-1', '--thread', 'thread-1'));
    okay(await m.run('review-start', '40', '--host', 'attic-box'));

    const written = m.comments();
    assert.equal(written.length, 3);
    const tags = written.map((text) => readMarkers([said(text)], 'run')[0].host);
    assert.match(tags[0], /^[0-9a-f]{12}$/);
    assert.deepEqual(tags, [tags[0], tags[0], tags[0]]);
    // Nothing sent to GitHub, in a text or in an argument, names the machine.
    const sent = m.calls().map((c) => `${c.args.join(' ')} ${c.input}`).join('\n');
    for (const secret of [HOST.name, HOST.environmentId, HOST.crew, 'proj-9']) assert.equal(sent.includes(secret), false, secret);

    const steer = said(`**New directions from the manager:**\n\nBlue.\n\n${marker('steer', { at: new Date(m.now() + 900).toISOString() })}`);
    const then = withRun(written.slice(0, 2));
    then.issues.find((i) => i.number === 12).comments.push(steer);
    m.set(then);
    const later = JSON.parse(okay(await m.run('next')).out);
    const found = later.actions.find((a) => a.do === 'steer');
    assert.deepEqual([found.thread, found.host, found.environmentId], ['thread-1', 'attic-box', HOST.environmentId]);
    assert.equal(later.running.workers, 0);
    assert.equal(later.running.hosts[0].workers, 1);
    const shown = JSON.parse(okay(await m.run('host')).out).hosts[0];
    assert.ok(shown.agents >= 1);
  });

  test('a round on a host is recorded the same way, and an unknown host is refused before anything is written', async () => {
    const rounds = (comments) => board({ issues: [issue(50, 'Manager rounds', ['manager-rounds'], comments)] });
    const m = machine(rounds([]), { hosts: [HOST] });
    okay(await m.run('round', 'start', '--host', 'attic-box'));
    m.set(rounds(m.comments().map(said)));
    okay(await m.run('round', 'start', '--thread', 'thread-r'));
    const tags = m.comments().map((text) => readMarkers([said(text)], 'round')[0].host);
    assert.match(tags[0], /^[0-9a-f]{12}$/);
    assert.equal(tags[1], tags[0]);
    const before = m.comments().length;
    const refused = await m.run('claim', '12', '--host', 'nowhere');
    assert.equal(refused.code, 1);
    assert.match(refused.err, /No host is called "nowhere"/);
    assert.equal(m.comments().length, before);
  });

  // ---- the load of the machines ---------------------------------------------------------------------------------------

  test('crew next asks for a load once, sends the work where there is room, and crew host says why', async () => {
    const m = machine(board(), { hosts: [HOST], freeGb: 20 });
    const next = async (...args) => JSON.parse(okay(await m.run('next', ...args)).out);
    const startOf = (p) => p.actions.find((a) => a.do === 'start');
    assert.deepEqual((await next()).loadWanted, [{ host: 'attic-box', environmentId: HOST.environmentId }]);
    const load = (memoryAvailableGb) => JSON.stringify({ 'attic-box': { memoryAvailableGb, memoryTotalGb: 48, diskFreeGb: 100, pressure: { memory: 'none' } } });
    const full = await next('--load', load(5));
    assert.deepEqual([full.loadWanted, startOf(full).host], [undefined, undefined]);
    assert.ok(!('placing' in full) && !('counts' in full.running), 'what is only for the record is not printed');
    assert.equal(startOf(await next()).host, undefined, 'the reading is still fresh, so none is asked again');
    assert.equal(startOf(await next('--load', load(40))).host, 'attic-box');

    okay(await m.run('claim', '12', '--host', 'attic-box'));
    const { main, hosts } = JSON.parse(okay(await m.run('host')).out);
    assert.match(hosts[0].lines[0], /^Load: 40 of 48 GB of memory free \(3\.8 is to stay free\) · 100 GB of disk free · read just now$/);
    assert.match(hosts[0].lines[2], /^Last: acme\/tools task #12, just now \(most room: \d+\.\d GB to spare, this machine \d+\.\d GB\)$/);
    assert.equal(main.lines[2], 'Last: no agent recorded here');
    // Why an agent went somewhere names machines, so it stays on this one.
    assert.equal(m.calls().some((c) => `${c.args.join(' ')} ${c.input}`.includes('to spare')), false);

    const silent = await next('--load', '{"attic-box": null}');
    assert.deepEqual([silent.loadWanted, startOf(silent).host], [undefined, undefined]);
    assert.match(okay(await m.run('board')).out, /attic-box is left out since .* UTC: its load could not be read\./);
    const refused = await m.run('next', '--load', '{attic-box: null}');
    assert.deepEqual([refused.code, /--load takes JSON/.test(refused.err)], [1, true]);
  });

  test('a main machine under its reserve starts nothing itself', async () => {
    const m = machine(board(), { freeGb: 2 });
    const p = JSON.parse(okay(await m.run('next')).out);
    assert.equal(p.actions.some((a) => a.do === 'start' || a.do === 'review'), false);
    assert.match(p.notes.join(' '), /Nothing new starts on this machine for now: 2\.0 GB of memory is free, and 6\.0 GB is to stay free\. Held back: .*task #12/);
  });

  // ---- a review reserved only halfway -------------------------------------------------------------------------------

  // Per case, by how long ago the pending status was set: what `crew next` does with the pull request, and whether
  // `crew review-start` takes the review. It must take whatever is planned.
  const past = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const reviewed = (kind, minutes, data) => ({ ...said(`x ${marker(kind, { ...data, sha: HEAD, at: past(minutes) })}`), createdAt: past(minutes) });
  const byReviewer = (minutes) => reviewed('run', minutes, { role: 'reviewer', ref: 'r1', thread: 't1' });
  const cases = [
    ['no run marker', 5, [], null, false],
    ['no run marker', 11, [], 'review', true],
    ['an earlier review that was rejected', 5, [byReviewer(50), reviewed('verdict', 40, { result: 'reject' }), reviewed('handed-in', 30, {})], null, false],
    ['an earlier review that was rejected', 11, [byReviewer(50), reviewed('verdict', 40, { result: 'reject' }), reviewed('handed-in', 30, {})], 'review', true],
    ['a recorded reviewer', 50, [byReviewer(50)], null, false],
    ['a verdict whose status call failed', 50, [byReviewer(50), reviewed('verdict', 11, { result: 'approve' })], 'merge', null],
    ['a verdict that looks older, by a clock that is behind', 1, [byReviewer(1.4), reviewed('verdict', 1.2, { result: 'approve' })], 'merge', null],
  ];
  for (const [name, minutes, prComments, does, takes] of cases) {
    test(`crew next and crew review-start agree on a pending status of ${minutes} minutes with ${name}`, async () => {
      const statuses = [{ context: 'crew/review', state: 'pending', description: 'x', created_at: past(minutes) }];
      const m = machine({ ...board({ statuses, prComments }), config: { managerRounds: false } });
      const p = JSON.parse(okay(await m.run('next')).out);
      assert.equal(p.actions.find((a) => a.pr === 40)?.do ?? null, does);
      assert.equal(/The review of #40 was reserved 11 minutes ago, but no reviewer was recorded/.test(p.notes.join(' ')), does === 'review');
      if (takes == null) return;
      const before = m.comments().length;
      const r = await m.run('review-start', '40');
      assert.equal(r.code, takes ? 0 : 1, r.err);
      if (takes) assert.equal(readMarkers([said(m.comments().at(-1))], 'run')[0].sha, HEAD);
      else {
        assert.match(r.err, /Someone else has the review of #40/);
        assert.equal(m.comments().length, before);
      }
    });
  }

  // ---- a key that may not read checks -------------------------------------------------------------------------------

  const status = (context, state) => ({ context, state, description: 'x', created_at: AT });
  const approved = { statuses: [status('crew/review', 'success'), status('outside app', 'success')], jobs: [{ name: 'ci / test', status: 'completed', conclusion: 'success' }] };
  const merges = (r) => JSON.parse(okay(r).out).actions.filter((a) => a.do === 'merge').map((a) => a.pr);

  test('with a limited key the checks come from commit statuses and Actions jobs, and plan the same', async () => {
    const [full, limited] = [machine(board(approved)), machine(board({ ...approved, limited: true }))];
    const [a, b] = await Promise.all([full.run('next'), limited.run('next')]);
    // Also: the older run of the same workflow, which failed, does not count.
    assert.deepEqual([merges(a), merges(b)], [[40], [40]]);
    // A key that can read the checks costs no call more.
    assert.equal(full.calls().some((c) => /\/status\?|\/actions\//.test(c.args.join(' '))), false);
    assert.equal(full.calls().filter((c) => c.args.join(' ').includes('query OpenPullRequests')).length, 1);

    const failed = machine(board({ ...approved, jobs: [{ name: 'ci / test', status: 'completed', conclusion: 'failure' }], limited: true }));
    const actions = JSON.parse(okay(await failed.run('next')).out).actions;
    assert.equal(actions.find((x) => x.pr === 40).reason, 'checks');
  });

  test('a check that cannot be read either way is shown as unknown and never lets a merge through', async () => {
    // One by another app, and with a key that may not read Actions either, all of them.
    const app = machine(board({ limited: true, statuses: [approved.statuses[0]], jobs: approved.jobs }));
    const none = machine(board({ limited: true, statuses: [approved.statuses[0]], jobs: approved.jobs, actions: false }));
    const [next, shown, merge, blind] = await Promise.all([app.run('next'), app.run('board'), app.run('merge', '40'), none.run('board')]);
    assert.deepEqual(merges(next), []);
    assert.match(okay(shown).out, /Pull request #40: outside app unknown\./);
    assert.match(okay(blind).out, /Pull request #40: ci \/ test, outside app unknown\./);
    const answer = JSON.parse(okay(merge).out);
    assert.equal(answer.merged, false);
    assert.match(answer.why, /Required checks are unknown \(this machine's GitHub key cannot read them\): outside app\./);
    assert.equal(app.calls().some((c) => c.args[1] === 'merge'), false);
  });

  const FORMS = [['worker', '12'], ['reviewer', '40'], ['reviewer', '--job', '20'], ['rework', '40'], ['rework', '--job', '20'], ['after-merge'], ['round'], ['inbox']];
  test('every form of crew brief works with a limited key', async () => {
    await Promise.all([0, 1, 2, 3].map(async (lane) => {
      for (const form of FORMS.filter((_, i) => i % 4 === lane)) {
        const r = okay(await machine(board({ ...approved, limited: true })).run('brief', ...form));
        assert.match(r.out, /Wherever these instructions say `crew`, run:/, form.join(' '));
      }
    }));
  });
});
