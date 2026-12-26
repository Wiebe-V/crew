// Two machines and one project, with the real commands: a GitHub that keeps what is written (testing/fake-github.mjs), a
// crew folder for each machine, and stand-ins for `claude`. The usual one goes off with a worker at work, and the stand-in
// goes on. Time passes by making everything on the board older, which is all either machine can see of it.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'crew-switch-')));
process.env.CREW_HOME = join(dir, 'home');

const { PRELOAD, logged, noT3 } = await import('../testing/fake-github.mjs');
const { cleanupsDone, removeWhenFree } = await import('../testing/cleanups-done.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { readMarkers } = await import('../lib/model.mjs');
const { isWrite } = await import('../lib/writes.mjs');

const FAKE = fileURLToPath(new URL('../testing/fake-claude.mjs', import.meta.url));
const windows = process.platform === 'win32';
const bin = join(dir, 'programs');
mkdirSync(bin);
const claude = join(bin, windows ? 'claude.cmd' : 'claude');
writeFileSync(claude, windows ? `@echo off\r\n"${process.execPath}" "${FAKE}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
chmodSync(claude, 0o755);

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const issue = (number, title, labels, body = '## Goal\n\nSomething small.\n') => ({ number, title, url: `https://example.test/${number}`, createdAt: ago(200), updatedAt: ago(100), state: 'OPEN', labels, body, comments: [] });
async function until(ready, what) {
  for (const from = Date.now(); Date.now() - from < 10 * 60_000; await new Promise((resolve) => setTimeout(resolve, 100))) {
    const found = ready();
    if (found) return found;
  }
  throw new Error(`It took too long: ${what()}`);
}

const made = [];
let boards = 0;
/** A project on a board of its own, and `machine(place)` for each machine that shares its engine. */
function project(issues) {
  const root = join(dir, `project ${(boards += 1)}`);
  const origin = join(root, 'origin.git');
  mkdirSync(root);
  const gitIn = (cwd) => (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  gitIn(root)('init', '-q', '--bare', '-b', 'main', origin);
  const file = join(root, 'board.json');
  writeFileSync(file, JSON.stringify({ config: { managerRounds: false }, issues, prs: [], origin }));
  const board = () => JSON.parse(readFileSync(file, 'utf8'));
  const change = (fn) => {
    const b = board();
    writeFileSync(file, JSON.stringify(fn(b) ?? b));
  };
  const p = {
    board,
    change,
    /**
     * Lets `minutes` pass: every time on the board is so much longer ago. A commit crew made is then another one, with a name
     * of its own: crew keeps what it read of a commit, which never changes on GitHub.
     */
    pass: (minutes) => {
      const older = readFileSync(file, 'utf8').replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, (t) => {
        const then = new Date(Date.parse(t) - minutes * 60_000).toISOString();
        return t.includes('.') ? then : `${then.slice(0, 19)}Z`;
      });
      const names = Object.keys(JSON.parse(older).git?.commits ?? {});
      writeFileSync(file, names.reduce((text, sha) => text.replaceAll(sha, createHash('sha1').update(`${sha} ${minutes}`).digest('hex')), older));
    },
    /** The same while whoever holds the engine goes on renewing it: only that is as fresh as it was. */
    passHeld: (minutes) => {
      p.pass(minutes);
      p.change((b) => {
        const lock = b.git.commits[b.git.refs['refs/crew/engine']];
        const at = lock.message.indexOf('{');
        const said = JSON.parse(lock.message.slice(at));
        lock.message = lock.message.slice(0, at) + JSON.stringify({ ...said, since: said.since ?? lock.committer.date });
        lock.committer.date = `${new Date().toISOString().slice(0, 19)}Z`;
        const sha = createHash('sha1').update(`${lock.sha} renewed`).digest('hex');
        return JSON.parse(JSON.stringify(b).replaceAll(lock.sha, sha));
      });
    },
    said: (n) => board().issues.find((i) => i.number === n).comments.map((c) => c.body),
    task: (n) => board().issues.find((i) => i.number === n),
    machine(place, settings = {}) {
      const at = join(root, place ?? 'other');
      const [home, user, sessions, checkout] = ['crew', 'user', 'sessions', 'a checkout'].map((n) => join(at, n));
      for (const d of [join(home, 'projects'), user, sessions, checkout]) mkdirSync(d, { recursive: true });
      const git = gitIn(checkout);
      git('init', '-q', '-b', 'main');
      git('remote', 'add', 'origin', origin);
      if (existsSync(join(origin, 'refs', 'heads', 'main'))) git('pull', '-q', 'origin', 'main');
      else {
        git('commit', '-q', '--allow-empty', '-m', 'Begin');
        git('push', '-q', 'origin', 'main');
      }
      writeFileSync(join(home, 'projects', 'acme__tools.json'), JSON.stringify({ folder: checkout, runBy: 'program', ...(place ? { place } : {}), ...settings }));
      writeFileSync(join(home, 'defaults.json'), '{}');
      const [log, launches] = ['gh.log', 'claude.log'].map((n) => join(at, n));
      const { CREW_PINNED: _, CREW_AGENT: __, T3CODE_CLI_PATH: ___, T3CODE_HOME: ____, ...inherited } = process.env;
      const pathName = Object.keys(inherited).find((k) => k.toLowerCase() === 'path');
      const env = { ...inherited, [pathName]: `${bin}${delimiter}${inherited[pathName]}`, ...noT3(user), CREW_HOME: home, FAKE_BOARD: file, FAKE_LIVE: '1', FAKE_LOG: log, FAKE_CLAUDE_LOG: launches, FAKE_CLAUDE_SESSIONS: sessions, NODE_OPTIONS: `--import=${PRELOAD}` };
      const crew = (args, cwd = checkout) => new Promise((resolve) => execFile(process.execPath, [`${KIT}/bin/crew.mjs`, ...args, '--repo', 'acme/tools'], { cwd, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })));
      const agents = () => (existsSync(join(home, 'agents')) ? readdirSync(join(home, 'agents')).filter((id) => existsSync(join(home, 'agents', id, 'agent.json'))).map((id) => JSON.parse(readFileSync(join(home, 'agents', id, 'agent.json'), 'utf8'))) : []);
      const ticks = [];
      const m = {
        checkout,
        home,
        crew,
        json: async (...args) => {
          const r = await crew(args);
          assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
          return r.out ? JSON.parse(r.out) : null;
        },
        /** One tick, as what it did in a line for each. */
        tick: async () => {
          const r = await m.json('run', '--once');
          ticks.push(r);
          return r.done.flatMap((d) => (d.failed ? [`FAILED ${d.action}: ${d.failed.map((f) => f.why).join('; ')}`] : [d.action]));
        },
        launched: () => logged(launches).filter((l) => l.args[0] === '-p').length,
        idle: () => until(() => agents().every((a) => ['ended', 'stopped', 'failed'].includes(a.state)), () => JSON.stringify(agents())),
        writes: () => logged(log).filter((c) => isWrite(c.args, c.input)),
        /** What there is to go by when a test fails: what each tick gave, the log, and how each agent ended and what it said went wrong. */
        account: () => {
          const errors = (id) => (existsSync(join(home, 'agents', id, 'errors.txt')) ? readFileSync(join(home, 'agents', id, 'errors.txt'), 'utf8') : '');
          return [...ticks.map((t) => `tick: ${JSON.stringify(t)}`), `run.log: ${m.log()}`, ...agents().map((a) => `agent ${a.title}: ${a.state}${a.why ? `, ${a.why}` : ''}\n${errors(a.id)}`)].join('\n');
        },
        log: () => (existsSync(join(home, 'run.log')) ? readFileSync(join(home, 'run.log'), 'utf8') : ''),
        /** The folder of an agent of this machine, as crew makes one: the worker in it is played by the test. */
        worktree: (name) => {
          const path = join(home, 'worktrees', 'acme__tools', name);
          git('fetch', '-q', 'origin');
          git('worktree', 'add', '-q', '--detach', path, 'origin/main');
          return { path, git: gitIn(path) };
        },
      };
      made.push(m);
      return m;
    },
  };
  return p;
}
after(async () => {
  for (const m of made) await m.idle();
  await cleanupsDone(made.map((m) => m.home));
  await removeWhenFree(dir);
});

/** The usual machine has a worker at work on task 12, played by the test, and goes off. */
async function goesOff({ pushes }) {
  const p = project([issue(12, 'Add the field', ['task', 'ready']), issue(14, 'Move the data', ['task', 'ready'], '## Goal\n\nMove it.\n\n---\nRuns on: main machine\n')]);
  const usual = p.machine('usual');
  const standIn = p.machine('stand-in');
  // Set up, but the usual machine never held it: the stand-in starts nothing.
  assert.deepEqual([await standIn.tick(), p.board().git], [[], undefined]);
  await usual.json('run-hold');
  assert.match(usual.log(), /acme\/tools: this machine, the usual one, holds the engine from now on/);
  await usual.json('claim', '12');
  const w = usual.worktree('first');
  assert.equal((await usual.crew(['brief', 'worker', '12'], w.path)).code, 0);
  await usual.json('claim', '12', '--ref', 'r1', '--thread', 't1');
  w.git('switch', '-q', '-c', 't/12-add-the-field');
  writeFileSync(join(w.path, 'first.txt'), 'half\n');
  w.git('add', '.');
  w.git('commit', '-q', '-m', 'Begin the field');
  if (pushes) {
    w.git('push', '-q', 'origin', 'HEAD');
    p.change((b) => void (b.branches = { 'refs/heads/t/12-add-the-field': w.git('rev-parse', 'HEAD').trim() }));
  }
  // While the usual machine holds the engine, the other does nothing, by itself or when told.
  assert.deepEqual(await standIn.tick(), []);
  assert.match((await standIn.crew(['claim', '14'])).err, /this machine does not hold the engine.*held by the usual machine/s);
  return { p, usual, standIn, w };
}

/** Ticks until the task has merged, letting each agent hand in between two. When it does not merge, it says what happened. */
async function toTheEnd(p, m) {
  const did = [];
  for (let i = 0; i < 8 && p.task(12).state === 'OPEN'; i += 1) {
    did.push(...(await m.tick()));
    await m.idle();
  }
  assert.equal(p.task(12).state, 'CLOSED', `The task did not merge.\n${m.account()}\npull requests: ${JSON.stringify(p.board().prs)}\ntask: ${JSON.stringify(p.task(12))}`);
  return did;
}

describe('the engine goes on on a second machine', { concurrency: 3 }, () => {
  test('one task through a switch: its worker is waited for, then another goes on from what it pushed, and it merges once', async () => {
    const { p, usual, standIn, w } = await goesOff({ pushes: true });
    p.pass(18);
    assert.deepEqual(await standIn.tick(), [], 'it takes over, and leaves the task to the worker there may still be');
    const lock = (await standIn.json('engine')).lock;
    assert.deepEqual([lock.state, lock.by, lock.here], ['held', 'stand-in', true]);
    assert.match((await usual.crew(['claim', '14'])).err, /does not hold the engine/);
    // What only the usual machine can do waits, and the board says so on either.
    for (const m of [usual, standIn]) {
      const { out } = await m.crew(['board']);
      assert.match(out, /#14 Move the data · waits for the usual machine/);
      assert.match(out, /The engine is held by the stand-in machine/);
    }

    // The time limit of a worker passes, counted from the switch.
    p.passHeld(118);
    assert.deepEqual(await standIn.tick(), []);
    assert.equal(p.said(12).length, 2);
    p.passHeld(4);
    const did = await toTheEnd(p, standIn);
    assert.deepEqual(did.filter((d) => !d.startsWith('cleanup')), ['release #12 Add the field', 'start #12 Add the field', 'review #15 Add the field', 'merge #15 Add the field']);
    assert.equal(standIn.launched(), 2, 'one worker and one reviewer');
    assert.equal(p.task(12).state, 'CLOSED');
    assert.equal(p.task(14).labels.includes('ready'), true);
    const merges = [usual, standIn].flatMap((m) => m.writes()).filter((c) => c.args[0] === 'pr' && c.args[1] === 'merge');
    assert.equal(merges.length, 1);
    // The first one's marker and the second's say under which machine each was started.
    const by = readMarkers(p.task(12).comments, 'run').filter((r) => r.role === 'worker').map((r) => r.by);
    assert.deepEqual([by.length, new Set(by).size, by[0] === by[1], by[2] === by[3]], [4, 2, true, true]);
    // The second went on from the first one's commit, which the brief named.
    w.git('fetch', '-q', 'origin', '+refs/heads/*:refs/seen/*');
    assert.match(w.git('log', '--format=%s', p.board().prs[0].headRefOid), /^Do it\nBegin the field\n/);
  });

  test('the first worker hands in late, once another has the task: refused with nothing pushed, and the task merges once', async () => {
    const { p, usual, standIn, w } = await goesOff({ pushes: false });
    p.pass(18);
    await standIn.tick();
    p.passHeld(122);
    const hand = (cwd) => usual.crew(['submit', '12', '--title', 'Add the field', '--text', 'Done.'], cwd);
    // The task goes to another worker, and the first one's machine is there again a moment later.
    assert.deepEqual((await standIn.tick()).slice(0, 2), ['release #12 Add the field', 'start #12 Add the field']);
    const refused = await hand(w.path);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /Not handed in, and nothing was pushed or changed: #12 is no longer yours, since another worker has it now/);
    await standIn.idle();
    assert.deepEqual(p.board().prs.map((x) => [x.number, x.state]), [[15, 'OPEN']]);
    await toTheEnd(p, standIn);
    assert.deepEqual([p.task(12).state, p.board().prs.map((x) => x.state)], ['CLOSED', ['MERGED']]);
    // Also when all is over.
    assert.match((await hand(w.path)).err, /no longer yours/);
    assert.equal(p.board().prs.length, 1);
  });

  test('the first worker hands in while its task still waits for it: that is reviewed and merged, and no second one starts', async () => {
    const intime = await goesOff({ pushes: false });
    intime.p.pass(18);
    await intime.standIn.tick();
    const r = await intime.usual.crew(['submit', '12', '--title', 'Add the field', '--text', 'Done.'], intime.w.path);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual((await toTheEnd(intime.p, intime.standIn)).filter((d) => !d.startsWith('cleanup')), ['review #15 Add the field', 'merge #15 Add the field']);
    assert.equal(intime.standIn.launched(), 1, 'a reviewer, and no second worker');
  });

  test('the usual machine is back: it asks, gets the engine between two looks and does what waited for it', async () => {
    const { p, usual, standIn } = await goesOff({ pushes: false });
    p.pass(18);
    await standIn.json('run-hold');
    assert.match(standIn.log(), /acme\/tools: this machine, the stand-in, holds the engine from now on/);
    assert.deepEqual(readdirSync(join(standIn.home, 'wakes')), ['acme__tools'], 'it looks at the project at once');
    // Back: its own tick asks, and does nothing yet.
    assert.deepEqual(await usual.tick(), []);
    assert.match((await usual.json('engine')).lockSays, /held by the stand-in machine .* The usual machine is back and has asked for it/);
    assert.deepEqual(await standIn.tick(), []);
    assert.match((await standIn.json('engine')).lockSays, /Nobody holds the engine: the stand-in gave it back/);
    const did = await usual.tick();
    assert.ok(did.includes('start #14 Move the data'), did.join('\n'));
    assert.deepEqual(await standIn.tick(), []);
  });

  test('a worker on a machine that is the stand-in too hands in to the usual one that started it, and not once another has its task', async () => {
    const p = project([issue(12, 'Add the field', ['task', 'ready'])]);
    const usual = p.machine('usual');
    const standIn = p.machine('stand-in');
    await usual.json('run-hold');
    await usual.json('claim', '12');
    // The message its agent is started with, there by T3 Code, says under which machine that is.
    const under = /--under ([0-9a-f]{12})/.exec((await usual.crew(['brief', 'worker', '12', '--start'])).out)[1];
    const w = standIn.worktree('sent');
    assert.equal((await standIn.crew(['brief', 'worker', '12', '--under', under], w.path)).code, 0);
    await usual.json('claim', '12', '--ref', 'r1', '--thread', 't1');
    w.git('switch', '-q', '-c', 't/12-add-the-field');
    w.git('commit', '-q', '--allow-empty', '-m', 'Add the field');
    const hand = () => standIn.crew(['submit', '12', '--title', 'Add the field', '--text', 'Done.'], w.path);
    const r = await hand();
    assert.equal(r.code, 0, r.err);
    assert.equal(p.board().prs.length, 1);
    // The usual machine goes off, and the stand-in has another agent rework it.
    p.pass(18);
    await standIn.json('run-hold');
    await standIn.json('claim', '12', '--rework', '--reason', 'review', '--ref', 'r2', '--thread', 't2');
    const late = await hand();
    assert.equal(late.code, 1);
    assert.match(late.err, /no longer yours, since another worker has it now/);
  });

  test('two that try at once: `crew run-hold` on both, and one holds it', async () => {
    const p = project([]);
    const [a, b] = [p.machine('usual'), p.machine('stand-in')];
    await a.json('run-hold');
    p.pass(18);
    await Promise.all([a.json('run-hold'), b.json('run-hold')]);
    const { lock } = await a.json('engine');
    const other = (await b.json('engine')).lock;
    assert.deepEqual([lock.state, lock.here, other.here], ['held', !other.here, !lock.here]);
  });

  test('the place of a machine: set, shown and taken back, and one that was not told stands aside', async () => {
    const p = project([issue(12, 'Add the field', ['task', 'ready'])]);
    const [a, b, c] = [p.machine(null), p.machine('stand-in'), p.machine('none')];
    assert.match((await a.crew(['engine', '--place', 'both'])).err, /--place takes only, usual, stand-in, none/);
    assert.match((await a.crew(['engine', '--after-merge', 'yes'])).err, /whether a stand-in runs the after-merge steps/);
    const set = await a.json('engine', '--place', 'usual');
    assert.equal(set.place, 'usual');
    assert.match(set.nextForPlace, /--place stand-in.*`crew run` is not up here: start it/);
    assert.deepEqual([(await b.json('engine', '--after-merge', 'yes')).afterMergeSteps, (await b.json('engine')).afterMergeSteps], [true, true]);
    await a.json('run-hold');
    // Its word is gone, say with its folder: it does not run the project beside a lock that is held.
    p.pass(18);
    await b.json('run-hold');
    writeFileSync(join(a.home, 'projects', 'acme__tools.json'), JSON.stringify({ folder: a.checkout, runBy: 'program' }));
    const alone = await a.json('run', '--once');
    assert.deepEqual(alone.done, []);
    assert.match(alone.notes[0], /Another machine holds the engine of this project, and this one is not set up to share it/);
    assert.equal(a.launched(), 0);
    assert.match((await b.crew(['engine', '--place', 'only'])).err, /this machine is the stand-in/);
    // The stand-in is taken out of it, and the project is one machine's again.
    assert.equal((await b.json('engine', '--place', 'none')).lock.state, 'free');
    assert.match((await b.crew(['claim', '12'])).err, /set not to run/);
    assert.deepEqual((await c.json('next', '--as', 'program')).actions, []);
    await a.json('engine', '--place', 'usual');
    assert.equal((await a.json('engine', '--place', 'only')).lock.state, 'off');
  });
});
