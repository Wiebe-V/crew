// `crew cleanup`, as it is run: real git, real worktrees and real processes in throwaway folders. Only `gh` is a
// stand-in, and the process that empties the trash can be told to stop half-way, so that no test depends on timing.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

const { LOOKS_AT_ONCE } = await import('../lib/cleanup.mjs');

const CREW = fileURLToPath(new URL('../bin/crew.mjs', import.meta.url));
const windowsOnly = process.platform === 'win32' ? false : 'only Windows refuses to rename a folder in use';
const dir = mkdtempSync(join(tmpdir(), 'crew-trash-'));
// How long anything here waits for another process. Only there to end a test that hangs: with the whole suite running on a
// busy machine, processes take many times as long to start as alone.
const WAIT_MS = 5 * 60_000;
// Processes a failed test may have left; each is one this file started.
const started = new Set();
const stop = (pid) => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {} // already ended
  started.delete(pid);
};
after(() => {
  for (const pid of started) stop(pid);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const put = (name, text) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
// Every branch `t/<n>-...` has a merged pull request, and its task is closed.
const fake = put('gh.mjs', `
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const ok = (v) => { process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0); };
const all = args.join(' ');
if (args[0] === 'repo') ok('PRIVATE');
if (args.includes('--input')) {
  const repository = {};
  for (const [, k, n] of JSON.parse(readFileSync(0, 'utf8')).query.matchAll(/b(\\d+): pullRequests\\(headRefName: "t\\/(\\d+)/g)) {
    repository['b' + k] = { nodes: [{ number: 100 + Number(n), state: 'MERGED', isCrossRepository: false, closingIssuesReferences: { nodes: [] } }] };
    repository['t' + k] = { number: Number(n), state: 'CLOSED' };
  }
  ok({ data: { repository } });
}
if (args[1] === 'graphql') ok({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'd'.repeat(40), file: { object: { text: '{}' } } } } } } });
process.stderr.write('unexpected request: ' + all);
process.exit(1);
`);
// Loaded into crew and, through NODE_OPTIONS, into the process that empties the trash. With HOLD set, that process
// deletes two files, writes its process id to the file HOLD names, and then stands still. With DONE set, it writes
// the file DONE names when it ends. With STEPS set, crew stops before it makes the folder for a tree's changes and
// before and after it moves a tree: it writes a file (`mkdir`, `rename`, `moved`) in the folder STEPS names, and goes on once
// `<file>.go` is there. With LOOKS set, each `git status` takes a tenth of a second longer, and how many were under way when
// it began is added to the file LOOKS names.
const hook = put('preload.mjs', `
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawnSync = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) => (cmd === 'gh' ? spawnSync(process.execPath, [process.env.FAKE_GH, ...args], opts) : spawnSync(cmd, args, opts));
if (process.env.LOOKS) {
  const { spawn } = cp;
  let underWay = 0;
  cp.spawn = (cmd, args, opts) => {
    if (cmd !== 'git' || !args.includes('status')) return spawn(cmd, args, opts);
    fs.appendFileSync(process.env.LOOKS, (underWay += 1) + '\\n');
    const slow = 'setTimeout(() => process.exit(require("child_process").spawnSync("git", process.argv.slice(1), { stdio: "inherit" }).status), 100)';
    return spawn(process.execPath, ['-e', slow, '--', ...args], { ...opts, env: { ...process.env, NODE_OPTIONS: '' } }).on('exit', () => (underWay -= 1));
  };
}
if (process.env.DONE && /trash\\.mjs$/.test(process.argv[1] ?? '')) process.on('exit', () => fs.writeFileSync(process.env.DONE, ''));
if (process.env.STEPS && /crew\\.mjs$/.test(process.argv[1] ?? '')) {
  const { mkdirSync, renameSync, writeFileSync, existsSync } = fs;
  const step = (name) => {
    const file = process.env.STEPS + '/' + name;
    if (existsSync(file)) return; // only the first time
    writeFileSync(file, '');
    for (const end = Date.now() + ${WAIT_MS}; !existsSync(file + '.go') && Date.now() < end; ) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  };
  fs.mkdirSync = (p, o) => {
    if (/leftovers.*t__/.test(p)) step('mkdir');
    return mkdirSync(p, o);
  };
  fs.renameSync = (from, to) => {
    if (!/crew-trash/.test(to)) return renameSync(from, to);
    step('rename');
    renameSync(from, to);
    step('moved');
  };
}
if (process.env.HOLD && /trash\\.mjs$/.test(process.argv[1] ?? '')) {
  const unlinkSync = fs.unlinkSync;
  let left = 2;
  fs.unlinkSync = (p) => {
    if (left === 0) {
      fs.writeFileSync(process.env.HOLD + '.part', String(process.pid));
      fs.renameSync(process.env.HOLD + '.part', process.env.HOLD);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${WAIT_MS});
    }
    left -= 1;
    unlinkSync(p);
  };
}
syncBuiltinESMExports();
`);

async function until(what, fn) {
  const end = Date.now() + WAIT_MS;
  while (!fn()) {
    assert.ok(Date.now() < end, `waited ${WAIT_MS / 60_000} minutes for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

let made = 0;
/** Where crew puts the worktrees it makes itself, with the machine folder these tests use. */
const CREWS_OWN = ['crew', 'worktrees', 'acme__tools'];
/** A project with an origin, a machine folder of its own, and the place its worktrees go. */
function project(place = ['.t3', 'worktrees', 'tools']) {
  const home = join(dir, `machine ${(made += 1)}`);
  const cwd = join(home, 'a checkout');
  const origin = join(home, 'origin.git');
  const trees = join(home, ...place);
  const trash = join(trees, '.crew-trash');
  mkdirSync(cwd, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(cwd, 'a.txt'), 'one\n');
  writeFileSync(join(cwd, '.gitignore'), 'node_modules\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'Start');
  git('push', '-q', 'origin', 'main');
  /** A finished worktree on a branch of its own, with a few ignored files in it, as an install leaves. */
  const tree = (branch, folder = trees) => {
    const path = join(folder, branch.replace('/', '-'));
    git('worktree', 'add', '-q', '-b', branch, path);
    mkdirSync(join(path, 'node_modules', 'pkg'), { recursive: true });
    for (let i = 0; i < 6; i += 1) writeFileSync(join(path, 'node_modules', 'pkg', `${i}.js`), 'x');
    return path;
  };
  let running = null;
  const cleanup = (env = {}) =>
    new Promise((resolve, reject) => {
      const all = { ...process.env, CREW_HOME: join(home, 'crew'), FAKE_GH: fake, NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`, ...env };
      running = execFile(process.execPath, [CREW, 'cleanup', '--min-age-minutes', '0', '--repo', 'acme/tools'], { cwd, encoding: 'utf8', env: all, windowsHide: true }, (e, out, err) => (e ? reject(new Error(err)) : resolve(JSON.parse(out))));
    });
  /** A cleanup that is killed when it comes to `step`. */
  const brokenOff = async (step) => {
    const steps = mkdtempSync(join(home, 'steps-'));
    for (const s of ['mkdir', 'rename', 'moved']) if (s !== step) writeFileSync(join(steps, `${s}.go`), '');
    const ended = cleanup({ STEPS: steps }).then(() => assert.fail('it was not broken off'), () => {});
    await until(`the cleanup to be at ${step}`, () => existsSync(join(steps, step)));
    running.kill('SIGKILL');
    await ended;
  };
  const inTrash = () => (existsSync(trash) ? readdirSync(trash) : []);
  const saved = () => {
    const folder = join(home, 'crew', 'leftovers', 'acme__tools');
    return existsSync(folder) ? readdirSync(folder).map((f) => join(folder, f)) : [];
  };
  // Emptied, and the process that did it is done: its notes and its lock are gone too.
  const emptied = () => until('the trash to be emptied', () => !inTrash().length && !readdirSync(join(home, 'crew', 'trash')).length);
  return { home, git, tree, trash, cleanup, brokenOff, inTrash, saved, emptied };
}

/** Every file below a folder, so that "nothing is missing" can be said of all of them. */
const filesIn = (path) => readdirSync(path, { recursive: true }).map(String).sort();

/** Runs a node program and waits until it says it is ready. */
async function running(code, cwd) {
  const child = spawn(process.execPath, ['-e', `${code}; console.log('ready'); setInterval(() => {}, 1000)`], { cwd, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  started.add(child.pid);
  await new Promise((resolve) => child.stdout.once('data', resolve));
  return () => new Promise((resolve) => {
    child.once('exit', resolve);
    stop(child.pid);
  });
}

describe('crew cleanup', { concurrency: 4 }, () => {
  test('a worktree stays whole while a process works in it or holds a file in it open, and goes once that has ended', { skip: windowsOnly }, async () => {
    const p = project();
    const uses = {
      't/1-works-in-it': (path) => running('', path),
      't/2-works-deep-inside': (path) => running('', join(path, 'node_modules', 'pkg')),
      't/3-holds-a-file': (path) => running(`require('fs').openSync(${JSON.stringify(join(path, 'node_modules', 'pkg', '3.js'))}, 'r')`, dir),
    };
    const trees = Object.keys(uses).map((branch) => ({ branch, path: p.tree(branch) }));
    const before = trees.map((t) => filesIn(t.path));
    const ends = await Promise.all(trees.map((t) => uses[t.branch](t.path)));
    const out = await p.cleanup();
    assert.deepEqual(out.removed, []);
    for (const t of trees) {
      assert.match(out.kept.find((k) => k.branch === t.branch).why, /It is in use/);
      assert.ok(p.git('worktree', 'list').includes(t.branch), 'git still knows it');
    }
    assert.deepEqual(trees.map((t) => filesIn(t.path)), before);
    assert.deepEqual(p.inTrash(), []);
    await Promise.all(ends.map((end) => end()));
    assert.equal((await p.cleanup()).removed.length, 3);
    for (const t of trees) assert.equal(existsSync(t.path), false);
    await p.emptied();
  });

  test('a worktree with links to a folder outside it is removed and emptied, and that folder is untouched', async () => {
    const p = project();
    const path = p.tree('t/5-links');
    const outside = join(p.home, 'outside');
    mkdirSync(join(outside, 'deep'), { recursive: true });
    for (const f of ['keep.txt', join('deep', 'keep.txt')]) writeFileSync(join(outside, f), 'precious');
    symlinkSync(outside, join(path, 'node_modules', 'linked'), 'junction');
    symlinkSync(outside, join(path, 'node_modules', 'pkg', 'linked'), 'junction');
    const out = await p.cleanup();
    assert.equal(out.removed.length, 1);
    assert.equal(out.removed[0].branchDeleted, true);
    assert.equal(existsSync(path), false);
    assert.doesNotMatch(p.git('worktree', 'list'), /t\/5-links/);
    assert.equal(p.git('branch', '--list', 't/5-links'), '');
    await p.emptied();
    assert.deepEqual(filesIn(outside), ['deep', join('deep', 'keep.txt'), 'keep.txt'].sort());
    for (const f of ['keep.txt', join('deep', 'keep.txt')]) assert.equal(readFileSync(join(outside, f), 'utf8'), 'precious');
  });

  test('a finished worktree in crew\'s own folder goes, a link in it goes as a link, and what that points to is still there', async () => {
    const p = project(CREWS_OWN);
    const path = p.tree('t/11-own');
    const outside = join(p.home, 'outside');
    mkdirSync(join(outside, 'deep'), { recursive: true });
    writeFileSync(join(outside, 'deep', 'keep.txt'), 'precious');
    symlinkSync(outside, join(path, 'node_modules', 'linked'), 'junction');
    const out = await p.cleanup();
    assert.deepEqual(out.removed.map((r) => r.branch), ['t/11-own']);
    assert.equal(existsSync(path), false);
    assert.doesNotMatch(p.git('worktree', 'list'), /t\/11-own/);
    await p.emptied();
    assert.deepEqual(filesIn(outside), ['deep', join('deep', 'keep.txt')].sort());
    assert.equal(readFileSync(join(outside, 'deep', 'keep.txt'), 'utf8'), 'precious');
  });

  test('changes left in a worktree in crew\'s own folder are saved before it goes', async () => {
    const p = project(CREWS_OWN);
    const path = p.tree('t/12-own-changes');
    writeFileSync(join(path, 'a.txt'), 'one changed\n');
    writeFileSync(join(path, 'new.txt'), 'new\n');
    const out = await p.cleanup();
    assert.equal(out.removed.length, 1);
    assert.equal(existsSync(path), false);
    assert.match(readFileSync(out.removed[0].patch, 'utf8'), /\+one changed/);
    assert.equal(readFileSync(out.removed[0].untrackedList, 'utf8'), 'new.txt\n');
    await p.emptied();
  });

  test('a worktree in another folder named worktrees stays, and so does one in the folder of another CREW_HOME', async () => {
    const p = project(CREWS_OWN);
    const own = p.tree('t/13-own');
    const elsewhere = p.tree('t/14-elsewhere', join(p.home, 'worktrees', 'acme__tools'));
    const other = p.tree('t/15-other', join(p.home, 'crew-other', 'worktrees', 'acme__tools'));
    // In crew's folder by name only: the way there is a link to somewhere else.
    const linked = p.tree('t/16-linked', join(p.home, 'far away'));
    symlinkSync(join(p.home, 'far away'), join(p.home, 'crew', 'worktrees', 'link'), 'junction');
    p.git('worktree', 'repair', join(p.home, 'crew', 'worktrees', 'link', 't-16-linked'));
    const out = await p.cleanup();
    assert.deepEqual(out.removed.map((r) => r.branch), ['t/13-own']);
    assert.equal(existsSync(own), false);
    for (const [branch, path] of [['t/14-elsewhere', elsewhere], ['t/15-other', other], ['t/16-linked', linked]]) {
      assert.match(out.kept.find((k) => k.branch === branch).why, /^It is not under \.t3\/worktrees\/ or under worktrees\/ in crew's own folder/);
      assert.ok(existsSync(join(path, 'a.txt')), branch);
    }
    // With that other folder as crew's own, written another way where the system does not mind, it is the other's turn.
    const home = join(p.home, 'crew-other');
    const turned = await p.cleanup({ CREW_HOME: process.platform === 'win32' ? home.toUpperCase() : home });
    assert.deepEqual(turned.removed.map((r) => r.branch), ['t/15-other']);
    assert.ok(existsSync(elsewhere));
    await p.emptied();
    await until('the other trash to be emptied', () => !readdirSync(join(home, 'trash')).length);
  });

  test('it returns while the trash is being emptied, a later run finishes what was interrupted, and what crew did not put there stays', async () => {
    const p = project();
    const path = p.tree('t/6-many');
    const files = filesIn(path).length;
    const hold = join(p.home, 'hold');
    const out = await p.cleanup({ HOLD: hold });
    // The process that empties stands still until it is stopped below, so the command cannot have waited for it.
    assert.equal(out.removed.length, 1);
    assert.equal(out.deletingInBackground, 1);
    assert.equal(existsSync(path), false);
    await until('the emptying to be half-way', () => existsSync(hold));
    const pid = Number(readFileSync(hold, 'utf8'));
    started.add(pid);
    process.kill(pid, 0); // throws when it is not running
    assert.equal(p.inTrash().length, 1);
    assert.equal(filesIn(join(p.trash, p.inTrash()[0])).length, files - 2, 'two files are gone, the rest is there');

    // While it is at it, another run leaves the trash to it. That run's own process must have ended before the first is
    // stopped, or it would take over and finish the trash before the later run below.
    const done = join(p.home, 'done');
    assert.equal((await p.cleanup({ DONE: done })).deletingInBackground, 1);
    await until('the second process to give up', () => existsSync(done));
    process.kill(pid, 0);
    assert.equal(filesIn(join(p.trash, p.inTrash()[0])).length, files - 2, 'the second process deleted nothing');

    stop(pid);
    mkdirSync(join(p.trash, 'not-from-crew'));
    writeFileSync(join(p.trash, 'not-from-crew', 'mine.txt'), 'mine');
    await until('the stopped process to be gone', () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    const later = await p.cleanup();
    assert.deepEqual(later.removed, []);
    assert.equal(later.deletingInBackground, 1);
    await until('the rest to be deleted', () => p.inTrash().length === 1);
    assert.equal(readFileSync(join(p.trash, 'not-from-crew', 'mine.txt'), 'utf8'), 'mine');
    await until('its notes to be gone', () => !readdirSync(join(p.home, 'crew', 'trash')).length);
    assert.equal((await p.cleanup()).deletingInBackground, undefined);
  });

  test('the number of a process that was stopped while it emptied the trash holds nothing back when another program has it', async () => {
    const p = project();
    const path = p.tree('t/10-number');
    // As a stopped process left it when the lock was a file with its number, which this program now has.
    mkdirSync(join(p.home, 'crew', 'trash'), { recursive: true });
    writeFileSync(join(p.home, 'crew', 'trash', 'emptying.pid'), String(process.pid));
    const done = join(p.home, 'done');
    assert.equal((await p.cleanup({ DONE: done })).removed.length, 1);
    assert.equal(existsSync(path), false);
    await until('the emptying to end', () => existsSync(done));
    assert.deepEqual(p.inTrash(), []);
  });

  test('changes left in a worktree are saved before it goes', async () => {
    const p = project();
    const path = p.tree('t/7-changes');
    writeFileSync(join(path, 'a.txt'), 'one changed\n');
    writeFileSync(join(path, 'new.txt'), 'new\n');
    const out = await p.cleanup();
    assert.equal(out.removed.length, 1);
    assert.equal(existsSync(path), false);
    assert.equal(p.saved().length, 1);
    assert.match(readFileSync(out.removed[0].patch, 'utf8'), /\+one changed/);
    assert.equal(readFileSync(out.removed[0].untrackedList, 'utf8'), 'new.txt\n');
    await p.emptied();
  });

  test('two runs at once never take back each other\'s saved copy: the patch a run names is there', async () => {
    const p = project();
    const path = p.tree('t/9-twice');
    writeFileSync(join(path, 'a.txt'), 'one changed\n');
    // Both have chosen where to save before either has saved anything.
    const start = async (name) => {
      const steps = join(p.home, name);
      mkdirSync(steps);
      writeFileSync(join(steps, 'moved.go'), '');
      const ended = p.cleanup({ STEPS: steps });
      await until(`run ${name} to be about to save`, () => existsSync(join(steps, 'mkdir')));
      return { ended, go: (step) => writeFileSync(join(steps, `${step}.go`), ''), at: (step) => until(`run ${name} to be at ${step}`, () => existsSync(join(steps, step))) };
    };
    const [first, second] = await Promise.all([start('first'), start('second')]);
    // The second saves, the first saves and moves the tree, and only then does the second try to move it.
    second.go('mkdir');
    await second.at('rename');
    first.go('mkdir');
    first.go('rename');
    const won = await first.ended;
    second.go('rename');
    const lost = await second.ended;

    assert.equal(won.removed.length, 1);
    assert.match(readFileSync(won.removed[0].patch, 'utf8'), /\+one changed/);
    assert.equal(existsSync(won.removed[0].untrackedList), true);
    assert.deepEqual(lost.removed, []);
    // The tree was gone when the second came to it, so it left its own copy too, and says where.
    const kept = lost.kept.find((k) => k.branch === 't/9-twice');
    assert.match(kept.why, /no longer there/);
    assert.match(readFileSync(kept.patch, 'utf8'), /\+one changed/);
    assert.notEqual(kept.patch, won.removed[0].patch);
    assert.equal(p.saved().length, 2);
    await p.emptied();
  });

  test('a cleanup broken off after saving changes loses nothing, and the next one finishes the work', async () => {
    const p = project();
    const path = p.tree('t/17-saved');
    writeFileSync(join(path, 'a.txt'), 'one changed\n');
    const before = filesIn(path);
    await p.brokenOff('rename');
    assert.deepEqual(filesIn(path), before);
    assert.equal(readFileSync(join(path, 'a.txt'), 'utf8'), 'one changed\n');
    assert.match(readFileSync(join(p.saved()[0], 'changes.patch'), 'utf8'), /\+one changed/);
    const out = await p.cleanup();
    assert.deepEqual([out.removed.map((r) => r.branch), out.removed[0].branchDeleted, existsSync(path)], [['t/17-saved'], true, false]);
    // What the first saved was not written over.
    assert.equal(p.saved().length, 2);
    for (const folder of p.saved()) assert.match(readFileSync(join(folder, 'changes.patch'), 'utf8'), /\+one changed/);
    // The note of the move that never happened stays an hour: another cleanup may be about to make it.
    await until('the trash to be emptied', () => !p.inTrash().length);
  });

  test('a cleanup broken off right after the move loses nothing, and the next one has git forget the tree and empties the trash', async () => {
    const p = project();
    const path = p.tree('t/18-moved');
    writeFileSync(join(path, 'a.txt'), 'one changed\n');
    const before = filesIn(path);
    await p.brokenOff('moved');
    assert.equal(existsSync(path), false);
    assert.deepEqual(filesIn(join(p.trash, p.inTrash()[0])), before);
    assert.match(readFileSync(join(p.saved()[0], 'changes.patch'), 'utf8'), /\+one changed/);
    assert.match(p.git('worktree', 'list'), /t\/18-moved/);
    const out = await p.cleanup();
    assert.deepEqual([out.removed, out.deletingInBackground], [[], 1]);
    assert.doesNotMatch(p.git('worktree', 'list'), /t\/18-moved/);
    assert.equal(p.git('branch', '--list', 't/18-moved'), '');
    assert.equal(p.saved().length, 1);
    await p.emptied();
  });

  test('looking into a worktree leaves its index alone, whose lock a `git add` of the agent there needs', async () => {
    const p = project();
    const path = p.tree('t/9-at-work');
    p.git('worktree', 'lock', path);
    // Another time on the same file: a plain `git status` takes the lock to write that down.
    utimesSync(join(path, 'a.txt'), new Date(2020, 1, 1), new Date(2020, 1, 1));
    const index = () => readFileSync(p.git('-C', path, 'rev-parse', '--path-format=absolute', '--git-path', 'index'));
    const before = index();
    assert.ok((await p.cleanup()).kept.some((k) => k.branch === 't/9-at-work'));
    assert.ok(index().equals(before), 'the index was written');
  });

  test('of thirty worktrees no more than the limit are looked at at the same time', async () => {
    const p = project();
    for (let i = 0; i < 30; i += 1) p.tree(`x/${i}`);
    const looks = join(p.home, 'looks.txt');
    const out = await p.cleanup({ LOOKS: looks });
    const underWay = readFileSync(looks, 'utf8').trim().split('\n').map(Number);
    // Once each, and once more before each is moved.
    assert.equal(out.removed.length, 30);
    assert.equal(underWay.length, 60);
    assert.equal(Math.max(...underWay), LOOKS_AT_ONCE);
    await p.emptied();
  });

  test('a worktree in use with changes left in it gains no saved copies, and is saved once when it goes', { skip: windowsOnly }, async () => {
    const p = project();
    const path = p.tree('t/8-both');
    writeFileSync(join(path, 'a.txt'), 'one changed\n');
    const end = await running('', path);
    for (let i = 0; i < 2; i += 1) {
      const out = await p.cleanup();
      assert.match(out.kept.find((k) => k.branch === 't/8-both').why, /It is in use/);
      assert.deepEqual(p.saved(), []);
      assert.equal(readFileSync(join(path, 'a.txt'), 'utf8'), 'one changed\n');
    }
    await end();
    const out = await p.cleanup();
    assert.match(readFileSync(out.removed[0].patch, 'utf8'), /\+one changed/);
    assert.equal(p.saved().length, 1);
    await p.emptied();
  });
});
