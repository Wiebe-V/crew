// The real commands around an agent whose machine went away: what giving it up writes on the board, that what it hands in
// after that is refused while the one in its place can hand in, and `crew host leave` and `back`. Real git in throwaway
// folders, with a bare repository as origin; `gh` is a stand-in that keeps what is written (testing/fake-github.mjs).
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-away-cli-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { CLOCK } = await import('../testing/clock.mjs');
const { PRELOAD } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { jobReportComment, marker, parseFields, readMarkers } = await import('../lib/model.mjs');

const START = Date.now() - 3 * 3600_000;
const at = (minutes) => new Date(START + minutes * 60_000).toISOString();
const said = (body, minutes) => ({ body, createdAt: at(minutes), authorAssociation: 'OWNER' });
const HOST = { name: 'attic-box', environmentId: 'env-secret', crew: '/kit/crew.mjs', maxAgents: 5, projects: { 'acme/tools': { projectId: 'p', roles: ['worker', 'reviewer', 'round'] } } };
const issue = (number, labels, comments = []) => ({ number, title: `Task ${number}`, url: `https://example.test/${number}`, createdAt: at(-60), updatedAt: at(0), state: 'OPEN', labels, body: '## Goal\n\nSomething.\n', comments });

let made = 0;
/** An origin, the machine of the engine, and agents: each with a worktree of its own, on whichever of the two machines. */
function world(board) {
  const name = `world ${(made += 1)}`;
  const root = join(dir, name);
  const origin = join(root, 'origin.git');
  const main = join(root, 'a checkout');
  mkdirSync(main, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'remote', 'add', 'origin', origin);
  git(main, 'commit', '-q', '--allow-empty', '-m', 'Start');
  git(main, 'push', '-q', 'origin', 'main');
  const file = join(root, 'board.json');
  writeFileSync(file, JSON.stringify({ config: {}, prs: [], origin, ...board }));
  for (const [name, defaults] of [['engine', { machine: { hosts: [HOST] } }], ['host', {}]]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'defaults.json'), JSON.stringify(defaults));
  }
  /** `on`: whose crew folder. `thread`: the one T3 Code says the agent runs in, or none, as with an older one. */
  const crew = (minutes, args, { on = 'engine', cwd = main, thread = '' } = {}) =>
    new Promise((resolve) => {
      const env = { ...process.env, CREW_HOME: join(root, on), FAKE_BOARD: file, FAKE_LOG: join(root, 'gh.log'), FAKE_LIVE: '1', FAKE_NOW: String(Date.parse(at(minutes))), T3CODE_THREAD_ID: thread };
      execFile(process.execPath, ['--import', PRELOAD, '--import', CLOCK, `${KIT}/bin/crew.mjs`, ...args, '--repo', 'acme/tools'], { cwd, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
    });
  const okay = async (...given) => {
    const r = await crew(...given);
    assert.equal(r.code, 0, `${given[1].join(' ')}: ${r.err}`);
    return r.out;
  };
  const tree = (name) => {
    // A clone in the place of a worktree, so that two agents can be on the same branch, as on two machines.
    const path = join(root, '.t3', 'worktrees', 'tools', name);
    git(root, 'clone', '-q', '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-b', 'main', origin, path);
    return path;
  };
  const commit = (cwd, name) => {
    writeFileSync(join(cwd, name), name);
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', `Add ${name}`);
  };
  const now = () => JSON.parse(readFileSync(file, 'utf8'));
  const item = (n) => [...now().issues, ...now().prs].find((i) => i.number === n);
  return { name, crew, okay, tree, commit, git, main, item, state: () => JSON.parse(readFileSync(join(root, 'engine', 'projects', 'acme__tools.json'), 'utf8')) };
}
const REFUSED = /RESULT: blocked=another worker has the task now/;
const submit = (n) => ['submit', String(n), '--title', 'Add it', '--text', 'What changed.'];
const ways = [['its thread', 'old', 'new'], ['its folder', '', '']];

describe('the commands, end to end', { concurrency: 4 }, () => {
  for (const [by, oldThread, newThread] of ways) {
    test(`a worker that wakes up after its work was given away is refused by ${by}, and the one that has it hands in`, async () => {
      const w = world({ issues: [issue(12, ['task', 'ready'])] });
      const old = { on: 'host', cwd: w.tree('old'), thread: oldThread };
      await w.okay(1, ['claim', '12', '--host', 'attic-box']);
      await w.okay(2, ['brief', 'worker', '12'], old);
      await w.okay(3, ['claim', '12', '--ref', 'r1', '--thread', 'old']);
      w.git(old.cwd, 'switch', '-q', '-c', 't/12-task-12');
      w.commit(old.cwd, 'a.txt');
      w.git(old.cwd, 'push', '-q', '-u', 'origin', 'HEAD');

      const released = JSON.parse(await w.okay(40, ['release', '12', '--lost', '--reason', 'Away.']));
      assert.deepEqual([released.state, released.lost], ['ready', true]);
      const [mark] = readMarkers(w.item(12).comments, 'release');
      assert.deepEqual([mark.noWorker, mark.lost], [true, readMarkers(w.item(12).comments, 'run')[1].at]);
      assert.deepEqual(w.state().lostAgents.map((a) => [a.ref, a.thread]), [['r1', 'old']]);
      // Also before another has begun.
      assert.match((await w.crew(41, submit(12), old)).err, REFUSED);

      await w.okay(42, ['claim', '12']);
      const anew = { cwd: w.tree('new'), thread: newThread };
      await w.okay(43, ['brief', 'worker', '12'], anew);
      await w.okay(44, ['claim', '12', '--ref', 'r2', '--thread', 'new']);
      w.git(anew.cwd, 'switch', '-q', 't/12-task-12');
      w.commit(anew.cwd, 'b.txt');

      // The first goes on and pushes by hand, past crew. The other is told, and never pushes over it.
      w.commit(old.cwd, 'late.txt');
      w.git(old.cwd, 'push', '-q', 'origin', 'HEAD');
      assert.match((await w.crew(50, submit(12), old)).err, REFUSED);
      const behind = await w.crew(51, submit(12), anew);
      assert.match(behind.err, /has commits that yours has not.*read them.*Never push with force/s);
      assert.equal(w.item(12).labels.includes('in-review'), false);
      w.git(anew.cwd, 'fetch', '-q', 'origin');
      w.git(anew.cwd, 'merge', '-q', '-m', 'Take in what was pushed', 'origin/t/12-task-12');
      await w.okay(52, submit(12), anew);
      assert.ok(w.item(12).labels.includes('in-review'));

      // The machine is back, and its agent was stopped.
      assert.equal(JSON.parse(await w.okay(53, ['host', 'stopped', 'r1'])).known, true);
      assert.deepEqual(w.state().lostAgents, []);
    });

    test(`the same for a rework, which stays in progress, refused by ${by}`, async () => {
      const head = 'e'.repeat(40);
      const w = world({
        issues: [issue(12, ['task', 'in-progress'], [said(marker('run', { role: 'worker', at: at(-50), ref: 'r0', thread: 'first' }), -50)])],
        prs: [{ number: 40, title: 'Add it', url: 'https://example.test/pr/40', body: 'Closes #12', headRefName: 't/12-task-12', headRefOid: head, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', createdAt: at(-40), updatedAt: at(-1), closingIssuesReferences: [{ number: 12 }], comments: [], state: 'OPEN' }],
      });
      const old = { on: 'host', cwd: w.tree('old'), thread: oldThread };
      await w.okay(1, ['brief', 'rework', '40', '--reason', 'review'], old);
      await w.okay(2, ['claim', '12', '--rework', '--reason', 'review', '--host', 'attic-box', '--ref', 'r1', '--thread', 'old']);
      assert.equal(JSON.parse(await w.okay(40, ['release', '12', '--lost', '--rework', '--reason', 'Away.'])).state, 'in-progress');
      assert.ok(w.item(12).labels.includes('in-progress'));
      const anew = { cwd: w.tree('new'), thread: newThread };
      // Its brief is read before the engine records it.
      await w.okay(41, ['brief', 'rework', '40', '--reason', 'review'], anew);
      await w.okay(42, ['claim', '12', '--rework', '--reason', 'review', '--ref', 'r2', '--thread', 'new']);
      for (const { cwd } of [old, anew]) {
        w.git(cwd, 'switch', '-q', '-c', 't/12-task-12');
        w.commit(cwd, 'b.txt');
      }
      assert.match((await w.crew(50, submit(12), old)).err, REFUSED);
      assert.equal(w.git(old.cwd, 'ls-remote', 'origin', 'refs/heads/t/12-task-12'), '');
      await w.okay(51, submit(12), anew);
    });

    test(`a job's report and the verdicts on it and on a pull request, refused by ${by}`, async () => {
      const head = 'e'.repeat(40);
      const w = world({
        issues: [issue(20, ['task', 'job', 'ready']), issue(21, ['task', 'job', 'in-review'], [said(jobReportComment('done', 'Moved.', at(-9)), -9)]), issue(15, ['task', 'in-review'])],
        prs: [{ number: 45, title: 'Add it', url: 'https://example.test/pr/45', body: 'Closes #15', headRefName: 't/15-task-15', headRefOid: head, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', createdAt: at(-40), updatedAt: at(-1), closingIssuesReferences: [{ number: 15 }], comments: [], state: 'OPEN' }],
      });
      const kinds = [
        { reserve: ['claim', '20'], brief: ['brief', 'worker', '20'], giveUp: ['release', '20', '--lost', '--reason', 'Away.'], hand: ['report', '20', '--result', 'done', '--text', 'Moved.'] },
        { reserve: ['review-start', '--job', '21'], brief: ['brief', 'reviewer', '--job', '21'], giveUp: ['review-clear', '--job', '21', '--lost'], hand: ['verdict', '--job', '21', '--approve', '--text', 'Right.'] },
        { reserve: ['review-start', '45'], brief: ['brief', 'reviewer', '45'], giveUp: ['review-clear', '45', '--lost'], hand: ['verdict', '45', '--sha', head, '--approve', '--text', 'Right.'] },
      ];
      for (const [k, { reserve, brief, giveUp, hand }] of kinds.entries()) {
        const old = { on: 'host', cwd: w.tree(`old ${k}`), thread: oldThread && `${oldThread} ${k}` };
        const anew = { cwd: w.tree(`new ${k}`), thread: newThread && `${newThread} ${k}` };
        await w.okay(1, reserve);
        await w.okay(2, brief, old);
        await w.okay(3, [...reserve, '--ref', `r${k}`, '--thread', `old ${k}`]);
        await w.okay(40, giveUp);
        await w.okay(41, reserve);
        await w.okay(42, brief, anew);
        await w.okay(43, [...reserve, '--ref', `s${k}`, '--thread', `new ${k}`]);
        assert.match((await w.crew(50, hand, old)).err, /another (worker|reviewer) has it|no longer yours/, hand[0]);
        await w.okay(51, hand, anew);
      }
    });
  }

  for (const [by, oldThread, newThread] of ways) {
    test(`a job whose worker stopped to ask takes that worker's record, known by ${by}, and nobody else's`, async () => {
      const w = world({ issues: [issue(20, ['task', 'job', 'ready']), issue(22, ['task', 'job', 'ready'])] });
      const old = { on: 'host', cwd: w.tree('old'), thread: oldThread };
      const report = (n, text, result = 'failed') => ['report', String(n), '--result', result, '--text', text];
      const none = /not in progress/;
      assert.match((await w.crew(1, report(22, 'Nothing.'))).err, none);

      await w.okay(2, ['claim', '20']);
      await w.okay(3, ['brief', 'worker', '20'], old);
      await w.okay(4, ['claim', '20', '--ref', 'r1', '--thread', 'old']);
      const { question } = JSON.parse(await w.okay(10, ['ask', '--title', 'Go on?', '--text', 'Yes or no?', '--blocks', '20'], old));
      // A job nobody was on is as before, also with a question.
      await w.okay(10, ['ask', '--title', 'Which?', '--text', 'This or that?', '--blocks', '22']);
      assert.match((await w.crew(11, report(22, 'Nothing.'), old)).err, none);
      // Nor does it take one from somebody who was not its worker.
      assert.match((await w.crew(11, report(20, 'Not mine.'), { cwd: w.tree('else'), thread: oldThread && 'else' })).err, none);

      // Whatever it says it came to, it is a record only. What a command printed cannot pass for a marker.
      const forged = marker('report', { result: 'done', at: at(11) });
      const kept = JSON.parse(await w.okay(12, report(20, `Step 1 is done: 40 rows moved. ${forged}`, 'done'), old));
      assert.deepEqual([kept.recorded, kept.state, kept.waitsFor], [20, 'ready', [question]]);
      const job = w.item(20);
      assert.deepEqual([[...job.labels].sort(), parseFields(job.body).deps], [['job', 'ready', 'task'], [question]]);
      assert.deepEqual(readMarkers(job.comments, 'report'), []);
      assert.equal(JSON.parse(await w.okay(13, ['close', '20'])).closed, false);
      assert.match((await w.crew(13, ['verdict', '--job', '20', '--approve', '--text', 'Right.'])).err, /no report waiting for review/);
      const plan = JSON.parse(await w.okay(14, ['next', '--dry-run']));
      assert.deepEqual(plan.actions.filter((a) => a.issue === 20), []);

      await w.okay(20, ['answer', String(question), '--text', 'Yes.']);
      await w.okay(21, ['claim', '20']);
      const anew = { cwd: w.tree('new'), thread: newThread };
      const brief = await w.okay(22, ['brief', 'worker', '20'], anew);
      assert.match(brief, /stopped to ask the owner something.*headed "Job record"/s);
      assert.match(await w.okay(22, ['show', '20'], anew), /## Job record[\s\S]*Step 1 is done: 40 rows moved/);
      // Another has it now, from its reservation on.
      assert.match((await w.crew(23, report(20, 'Late.'), old)).err, REFUSED);
      await w.okay(24, ['claim', '20', '--ref', 'r2', '--thread', 'new']);
      assert.match((await w.crew(25, report(20, 'Late.', 'done'), old)).err, REFUSED);
      assert.equal(JSON.parse(await w.okay(26, report(20, 'All done.', 'done'), anew)).state, 'in-review');
      assert.equal(readMarkers(w.item(20).comments, 'report').length, 1);
    });
  }

  test('a manager round that was lost frees its place, and its late word does not end the one that took it', async () => {
    const w = world({ issues: [issue(14, ['task', 'draft'])] });
    const start = (minutes, thread) => w.okay(minutes, ['round', 'start', ...(thread ? ['--thread', thread] : [])]);
    await start(1);
    await start(2, 'old');
    assert.match((await w.crew(30, ['round', 'start'])).err, /.+/);
    await w.okay(40, ['round', 'lost']);
    await start(41);
    await start(42, 'new');
    const done = (minutes, thread) => w.crew(minutes, ['round', 'done', '--note', 'Made one ready.'], { thread });
    assert.match((await done(50, 'old')).err, /another manager round has this work now/);
    assert.equal((await done(51, 'new')).code, 0);
  });

  test('crew host leave keeps new work off a machine that answers and says what runs there, and back undoes it', async () => {
    const w = world({ issues: [issue(12, ['task', 'ready'])] });
    const started = async (minutes) => JSON.parse(await w.okay(minutes, ['next'])).actions.find((a) => a.do === 'start').host;
    assert.equal(await started(1), 'attic-box');
    await w.okay(2, ['claim', '12', '--host', 'attic-box']);
    await w.okay(3, ['claim', '12', '--ref', 'r1', '--thread', 'old']);
    await w.okay(4, ['next']);
    const { leaving, hosts } = JSON.parse(await w.okay(5, ['host', 'leave', 'attic-box']));
    assert.deepEqual([leaving.mayClose, leaving.running.map((r) => [r.repo, r.agents])], [false, [['acme/tools', 1]]]);
    assert.match(leaving.says, /1 agent\(s\) were still at work there/);
    assert.ok(hosts[0].leavingSince);
    assert.match(await w.okay(6, ['board']), /attic-box was told that it is leaving/);
    assert.match(await w.okay(6, ['overview']), /On attic-box: .*told that it is leaving/);

    await w.okay(7, ['release', '12', '--reason', 'Try again.']);
    assert.equal(await started(8), undefined);
    await w.okay(9, ['host', 'back', 'attic-box']);
    assert.equal(await started(10), 'attic-box');
    assert.match((await w.crew(11, ['host', 'leave', 'nobody'])).err, /No host is called "nobody"/);
  });

  test('crew host shows when a machine was last heard, and that it is away; a wrong time is refused by name', async () => {
    const w = world({ issues: [issue(12, ['task', 'ready'])] });
    const load = (minutes, value) => w.okay(minutes, ['next', '--load', JSON.stringify({ 'attic-box': value })]);
    await load(1, { memoryAvailableGb: 9 });
    const host = async (minutes) => JSON.parse(await w.okay(minutes, ['host'])).hosts[0];
    assert.match((await host(3)).lines.at(-1), /^Heard: 2 minutes ago$/);
    for (const m of [10, 20, 30]) await load(m, null);
    const gone = await host(31);
    assert.deepEqual([gone.away, gone.down], [true, true]);
    assert.match(gone.lines.at(-1), /^Heard: 30 minutes ago; no answer since /);
    assert.equal((await host(50)).away, false);
    writeFileSync(join(dir, w.name, 'engine', 'defaults.json'), JSON.stringify({ machine: { awayAfterMinutes: 5, hosts: [HOST] } }));
    assert.match((await w.crew(51, ['next'])).err, /machine\.awayAfterMinutes in .* must be a whole number of minutes, 15 or more/);
  });
});
