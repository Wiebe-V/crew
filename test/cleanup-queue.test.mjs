// The cleanups ticks ask for (lib/cleanup-queue.mjs): which are done, in what order, and what is left of one that fails or is
// cut off. The last test runs the real commands for three projects.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-cleanup-queue-'));
const home = join(dir, 'home');
process.env.CREW_HOME = home;
const { PRELOAD } = await import('../testing/fake-github.mjs');
const { cleanupsDoneIn } = await import('../testing/cleanups-done.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { doCleanups, keepsFailing, leaveDue } = await import('../lib/cleanup-queue.mjs');
const { STEP_FAILS } = await import('../lib/plan.mjs');
const { tryLock } = await import('../lib/run-lock.mjs');
const { CrewError } = await import('../lib/sh.mjs');
after(async () => {
  await cleanupsDoneIn(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const signs = () => (existsSync(join(home, 'cleanups')) ? readdirSync(join(home, 'cleanups')).sort() : []);
beforeEach(() => rmSync(join(home, 'cleanups'), { recursive: true, force: true }));
const due = (repo, minute = 0) => leaveDue({ repo, folder: dir }, new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString());
/** Does what is due. `clean(repo)` gives why one failed, or nothing. */
async function doing(clean = () => null, off = () => false) {
  const lines = [];
  const done = [];
  await doCleanups({ clean: async ({ repo }) => (done.push(repo), { failed: (await clean(repo)) ?? null }), off, log: (who, text) => lines.push(`${who}: ${text}`) });
  return { lines, done };
}

test('the one that waits longest goes first, one asked for twice is done once, and keeps its turn', async () => {
  due('acme/b', 1);
  due('acme/a', 2);
  due('acme/B', 3);
  assert.deepEqual(signs(), ['acme__a.due', 'acme__b.due']);
  assert.deepEqual((await doing()).done.map((r) => r.toLowerCase()), ['acme/b', 'acme/a']);
  assert.deepEqual(signs(), []);
});

test('one asked for while it is under way is done once more, since that one may have looked already', async () => {
  due('acme/a');
  let first = true;
  const r = await doing((repo) => {
    if (first) for (let i = 0; i < 3; i += 1) due(repo);
    first = false;
  });
  assert.deepEqual([r.done, signs()], [['acme/a', 'acme/a'], []]);
});

test('while another process is at it nothing is done, and the sign stays for that one', async () => {
  due('acme/a');
  const { release } = await tryLock({ name: 'cleanup', what: 'the cleanups' });
  assert.deepEqual([(await doing()).done, signs()], [[], ['acme__a.due']]);
  release();
});

test('one that fails leaves a line with its project and the reason, and the others are done', async () => {
  due('acme/a', 1);
  due('acme/b', 2);
  leaveDue({ repo: 'acme/gone', folder: join(dir, 'nowhere') });
  const r = await doing((repo) => (repo === 'acme/a' ? 'git fetch -q origin: no answer' : null));
  assert.deepEqual(r.done, ['acme/a', 'acme/b']);
  assert.deepEqual(r.lines.length, 2);
  assert.ok(r.lines.includes('acme/a: FAILED: cleanup: git fetch -q origin: no answer'));
  assert.match(r.lines.find((l) => l.startsWith('acme/gone')), /^acme\/gone: FAILED: cleanup: its folder .*nowhere is no longer there$/);
});

test('one that keeps failing makes the next request fail, for the manager to hear of; one that works ends that', async () => {
  for (let i = 0; i < STEP_FAILS; i += 1) {
    assert.equal(keepsFailing('acme/a'), null);
    due('acme/a');
    await doing(() => 'no answer');
  }
  assert.match(keepsFailing('acme/a'), /The last 3 cleanups of this project failed\..*no answer/);
  due('acme/a');
  await doing();
  assert.equal(keepsFailing('acme/a'), null);
});

test('one that was cut off is logged and done again', async () => {
  due('acme/a');
  await assert.rejects(doing(() => { throw new Error('the process ended'); }));
  assert.deepEqual(signs(), ['acme__a.now']);
  const r = await doing();
  assert.deepEqual([r.lines, r.done, signs()], [['acme/a: FAILED: cleanup: it was cut off in the middle, and is done again'], ['acme/a'], []]);
});

test('a project crew no longer cleans up after is left alone, and a setting that is wrong is said once', async () => {
  due('acme/a', 1);
  due('acme/b', 2);
  const r = await doing(undefined, (repo) => repo === 'acme/a');
  assert.deepEqual([r.done, r.lines, signs()], [['acme/b'], [], []]);
  due('acme/a');
  const wrong = await doing(undefined, () => { throw new CrewError('machine.noCleanup must be a list'); });
  assert.deepEqual([wrong.done, wrong.lines], [[], ['acme/a: FAILED: cleanup: machine.noCleanup must be a list']]);
});

test('three projects due at the same moment: never two at a time, and all are done in the end', async () => {
  const machine = join(dir, 'machine');
  mkdirSync(machine);
  const names = ['tools', 'zoo', 'shop'];
  const folders = names.map((name) => {
    const cwd = join(dir, `checkout ${name}`);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' });
    mkdirSync(cwd);
    execFileSync('git', ['init', '-q', '--bare', `${cwd}.git`]);
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', `${cwd}.git`);
    git('commit', '-q', '--allow-empty', '-m', 'Begin');
    git('push', '-q', 'origin', 'main');
    return cwd;
  });
  const [boardFile, seen, go] = ['board.json', 'seen.txt', 'go'].map((f) => join(dir, f));
  writeFileSync(boardFile, JSON.stringify({ config: {}, issues: [], prs: [] }));
  const hold = new URL('../testing/hold-cleanup.mjs', import.meta.url).href;
  const env = { ...process.env, CREW_HOME: machine, FAKE_BOARD: boardFile, NODE_OPTIONS: `--import=${PRELOAD} --import=${hold}`, CLEANUPS: seen, CLEANUP_HELD_UNTIL: go };
  const ask = (name, i) => new Promise((resolve, reject) => execFile(process.execPath, [`${KIT}/bin/crew.mjs`, 'cleanup', '--due', '--repo', `acme/${name}`], { cwd: folders[i], encoding: 'utf8', env, windowsHide: true }, (e, out, err) => (e ? reject(new Error(err)) : resolve(JSON.parse(out)))));
  // The first is held, so each of these returned without waiting for it, and all three were due before any was done.
  assert.deepEqual(await Promise.all(names.map(ask)), names.map((name) => ({ due: `acme/${name}` })));
  writeFileSync(go, '');
  await cleanupsDoneIn(dir);
  const lines = readFileSync(seen, 'utf8').trim().split('\n').map((l) => l.split(' '));
  assert.deepEqual(lines.map(([what]) => what), ['begin', 'end', 'begin', 'end', 'begin', 'end']);
  for (let i = 0; i < 6; i += 2) assert.equal(lines[i][1], lines[i + 1][1]);
  assert.deepEqual(new Set(lines.map(([, repo]) => repo)), new Set(names.map((name) => `acme/${name}`)));
  assert.equal(existsSync(join(machine, 'run.log')), false, 'none failed');
});
