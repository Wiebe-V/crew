// Which version of crew a machine runs, and moving to another and back. The versions are tags of a throwaway
// repository, real copies of this code. Nothing here reaches GitHub.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-versions-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
process.env.CREW_HOME = join(dir, 'home');

const { KIT } = await import('../lib/briefs.mjs');
const { VERSIONS_DIR, checkoutFor, compareTags, installVersion, moveBack, moveTo, movedBack, movedTo, newestTag, nextTag, parseTag, readPointer, remoteTags, versionToRun } = await import('../lib/versions.mjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const forward = (path) => path.replace(/\\/g, '/');

// ---- what is decided without touching anything --------------------------------------------------------------------

test('only tags like v1.2.3 are versions, and the newest is by number, not by text', () => {
  assert.deepEqual(parseTag('v1.20.3'), [1, 20, 3]);
  for (const t of ['1.2.3', 'v1.2', 'v1.2.3-rc1', 'latest', null]) assert.equal(parseTag(t), null);
  assert.equal(newestTag(['v0.9.0', 'v0.10.0', 'nightly', 'v0.2.11']), 'v0.10.0');
  assert.equal(newestTag(['nightly']), null);
  assert.ok(compareTags('v1.0.0', 'v0.99.99') > 0);
});

test('a new version is one patch above the newest, or the one in package.json when that is higher', () => {
  assert.equal(nextTag([], '0.1.0'), 'v0.1.0');
  assert.equal(nextTag(['v0.1.0', 'v0.1.9'], '0.1.0'), 'v0.1.10');
  assert.equal(nextTag(['v0.1.9'], '0.2.0'), 'v0.2.0');
  assert.throws(() => nextTag([], 'next'), /must look like 1\.2\.3/);
});

test('each move remembers the version it left, and going back returns to them one after another', () => {
  let p = { checkout: '/kit', current: null, before: [] };
  p = movedTo(p, 'v0.1.0', 'a');
  p = movedTo(p, 'v0.1.1', 'b');
  assert.deepEqual(p, { checkout: '/kit', current: 'v0.1.1', before: ['v0.1.0', null], at: 'b' });
  p = movedBack(p, 'c');
  assert.deepEqual(p, { checkout: '/kit', current: 'v0.1.0', before: [null], at: 'c' });
  p = movedBack(p, 'd');
  assert.equal(p.current, null, 'before its first version the machine ran the checkout itself');
  assert.throws(() => movedBack(p, 'e'), /no version to go back to/);
  assert.throws(() => movedBack(null, 'e'), /no version to go back to/);
});

// ---- versions on disk ---------------------------------------------------------------------------------------------

/** Runs the crew in folder `kit` with this machine's folder `home`. */
function crewIn(kit, home, ...args) {
  const r = spawnSync(process.execPath, [join(kit, 'bin', 'crew.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CREW_HOME: home }, windowsHide: true });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim(), json: () => JSON.parse(r.stdout) };
}

/** A repository of crew's own code, its versions made by `change(n)` for each tag, and a checkout of it. */
function repository(name, tags) {
  const origin = join(dir, `${name}-origin`);
  mkdirSync(origin);
  for (const f of ['bin', 'lib', 'roles', 'package.json']) cpSync(join(KIT, f), join(origin, f), { recursive: true });
  git(origin, 'init', '-q', '-b', 'main');
  for (const [tag, change] of tags) {
    change(origin);
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '--allow-empty', '-m', tag);
    git(origin, 'tag', tag);
  }
  const checkout = join(dir, `${name} checkout`);
  git(dir, 'clone', '-q', origin, checkout);
  // Where the machine's checkout is: some commit that works. Upgrading never moves it.
  git(checkout, 'checkout', '-q', '--detach', tags[0][0]);
  return { origin, checkout: forward(checkout) };
}
const says = (text) => (origin) => writeFileSync(join(origin, 'roles', 'engine.md'), `${text}: run crew next\n`);
const breaks = (origin) => writeFileSync(join(origin, 'lib', 'plan.mjs'), 'export const plan = (;\n');

const { origin, checkout } = repository('real', [['v9.0.0', says('first')], ['v9.0.1', says('second')], ['v9.0.2', breaks]]);

test('a version is fetched by its tag into a folder of its own, whole and without .git', () => {
  assert.deepEqual(remoteTags(checkout).map((r) => r.tag).sort(), ['v9.0.0', 'v9.0.1', 'v9.0.2']);
  assert.equal(remoteTags(checkout)[0].sha, git(origin, 'rev-parse', 'v9.0.0'));
  for (const tag of ['v9.0.0', 'v9.0.1', 'v9.0.2']) installVersion(checkout, tag);
  assert.deepEqual(readdirSync(VERSIONS_DIR).sort(), ['v9.0.0', 'v9.0.1', 'v9.0.2'], 'and nothing half made beside them');
  assert.match(readFileSync(`${VERSIONS_DIR}/v9.0.0/roles/engine.md`, 'utf8'), /^first/);
  assert.equal(existsSync(`${VERSIONS_DIR}/v9.0.0/.git`), false);
  assert.throws(() => installVersion(checkout, 'v8.0.0'), /v8\.0\.0/);
  assert.equal(readdirSync(VERSIONS_DIR).length, 3, 'a failed fetch leaves nothing behind');
});

test('the checkout runs the version in use; another checkout runs its own code', () => {
  assert.equal(versionToRun(checkout), null, 'no version yet');
  moveTo(checkout, 'v9.0.0');
  assert.equal(versionToRun(checkout), `${VERSIONS_DIR}/v9.0.0/bin/crew.mjs`);
  assert.equal(versionToRun(KIT), null);
  const shown = crewIn(checkout, process.env.CREW_HOME, 'version').json();
  assert.deepEqual([shown.version, shown.inUse, shown.checkout, shown.before], ['v9.0.0', 'v9.0.0', checkout, [null]]);
  assert.equal(crewIn(KIT, process.env.CREW_HOME, 'version').json().version, null);
  const where = crewIn(checkout, process.env.CREW_HOME, 'where').json();
  assert.equal(where.checkout, checkout);
  assert.match(where.kit, /versions\/v9\.0\.0$/);
});

test('an engine in the middle of a tick stays on its version when the machine goes back, and the next tick is on the other', () => {
  const home = process.env.CREW_HOME;
  moveTo(checkout, 'v9.0.1');
  // A tick begins as its prompt says: by the checkout's command, which is the same before and after a move.
  const begins = () => crewIn(checkout, home, 'role', 'engine').out;
  const tick = begins();
  assert.match(tick, /second: run crew next/);
  // Woken by a result, it is not given the role again: that tick begins with the checkout's command too.
  assert.ok(tick.includes(`Begin it with \`node "${checkout}/bin/crew.mjs" next\``), tick);
  const named = /run: {2}node "(.+)\/bin\/crew\.mjs"/.exec(tick)[1];
  assert.equal(named, `${VERSIONS_DIR}/v9.0.1`);

  assert.deepEqual(crewIn(checkout, home, 'upgrade', '--back').json(), { moved: true, from: 'v9.0.1', to: 'v9.0.0', before: [null] });

  // The rest of that tick.
  assert.equal(crewIn(named, home, 'version').json().version, 'v9.0.1');
  assert.match(crewIn(named, home, 'role', 'engine').out, /second: run crew next/);
  // The next tick, by the same prompt.
  assert.match(begins(), /first: run crew next/);
});

test('going back works when the version in use does not even start', () => {
  const home = process.env.CREW_HOME;
  moveTo(checkout, 'v9.0.2');
  assert.notEqual(crewIn(checkout, home, 'version').code, 0);
  assert.equal(crewIn(checkout, home, 'upgrade', '--back').json().to, 'v9.0.0');
  assert.equal(crewIn(checkout, home, 'version').json().version, 'v9.0.0');
});

test('the prompt of a heartbeat names the checkout, whichever version prints it', async () => {
  const url = pathToFileURL(`${VERSIONS_DIR}/v9.0.0/lib/briefs.mjs`).href;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `const b = await import(${JSON.stringify(url)}); console.log(JSON.stringify([b.TICK_PROMPT, b.CREW]))`], { encoding: 'utf8' });
  const [prompt, crew] = JSON.parse(out);
  assert.ok(prompt.includes(`node "${checkout}/bin/crew.mjs" role engine`), prompt);
  assert.match(crew, /versions\/v9\.0\.0\/bin/);
});

test('whoever reads which version is in use while it changes reads one or the other, never half', async () => {
  // Far more often than commands read it, but not without a pause: Windows refuses to replace a file someone has open.
  // They read until the moves are over, and say when they have seen both: how long that takes is the machine's affair.
  const over = join(dir, 'the moves are over');
  const reader = `
    import { existsSync } from 'node:fs';
    import { readPointer } from ${JSON.stringify(pathToFileURL(join(KIT, 'lib', 'versions.mjs')).href)};
    const seen = {}; let n = 0; const rest = new Int32Array(new SharedArrayBuffer(4));
    process.stdout.write('ready\\n');
    for (let both = false; !existsSync(${JSON.stringify(over)}); n += 1) {
      const v = readPointer().current; seen[v] = (seen[v] ?? 0) + 1;
      if (!both && Object.keys(seen).length > 1) both = process.stdout.write('both\\n') || true;
      Atomics.wait(rest, 0, 0, 1);
    }
    process.stdout.write(JSON.stringify({ n, seen }));`;
  const children = [1, 2].map(() => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', reader], { env: process.env, windowsHide: true });
    const r = { out: '', err: '', ended: false };
    p.stdout.on('data', (d) => (r.out += d));
    p.stderr.on('data', (d) => (r.err += d));
    return Object.assign(r, { done: new Promise((resolve) => p.on('close', (code) => ((r.ended = true), resolve(code)))) });
  });
  const waitsFor = (word) => children.some((c) => !c.out.includes(word)) && !children.some((c) => c.ended);
  while (waitsFor('ready')) await new Promise((r) => setTimeout(r, 10));
  let moves = 0;
  // For a while, and on until there were enough moves and each reader saw both. The five minutes only end a test that hangs.
  const from = Date.now();
  const enough = () => Date.now() - from >= 1200 && moves >= 10 && !waitsFor('both');
  for (; !enough() && Date.now() - from < 5 * 60_000; moves += 2) {
    // A pause after each: readers woken by the same clock would otherwise only ever see the one before it.
    moveTo(checkout, 'v9.0.1');
    await new Promise((r) => setTimeout(r, 1));
    moveBack();
    await new Promise((r) => setTimeout(r, 1));
  }
  writeFileSync(over, '');
  for (const c of children) {
    assert.equal(await c.done, 0, c.err);
    const { n, seen } = JSON.parse(c.out.split('\n').at(-1));
    assert.deepEqual(Object.keys(seen).sort(), ['v9.0.0', 'v9.0.1'], `${n} reads during ${moves} moves`);
  }
  assert.ok(moves >= 10, `only ${moves} moves`);
  assert.equal(readPointer().current, 'v9.0.0');
  assert.deepEqual(readdirSync(process.env.CREW_HOME).filter((f) => f.endsWith('.tmp')), []);
});

test('a project\'s record is never read half written, as a trial runs several commands of one project at once', async () => {
  const state = JSON.stringify(pathToFileURL(join(KIT, 'lib', 'state.mjs')).href);
  const reader = `
    import { readState } from ${state};
    const rest = new Int32Array(new SharedArrayBuffer(4)); let n = 0;
    for (const end = Date.now() + 1500; Date.now() < end; n += 1) { readState('acme/tools'); Atomics.wait(rest, 0, 0, 1); }
    process.stdout.write(String(n));`;
  const { writeState } = await import('../lib/state.mjs');
  // Large, so that writing it takes long enough to be caught halfway.
  const filler = 'x'.repeat(3_000_000);
  writeState('acme/tools', { filler });
  let running = 2;
  const children = [1, 2].map(() => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', reader], { env: process.env, windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    return new Promise((resolve) => p.on('close', (code) => resolve({ code, err, left: (running -= 1) })));
  });
  for (let i = 0; running; i += 1) {
    writeState('acme/tools', { i });
    await new Promise((r) => setTimeout(r, 1));
  }
  for (const { code, err } of await Promise.all(children)) assert.equal(code, 0, err);
});

test('a worktree cannot become the checkout this machine depends on', () => {
  assert.equal(checkoutFor(KIT), checkout, 'once there is one, that one is used');
  const tree = join(dir, 'a worktree');
  git(checkout, 'worktree', 'add', '-q', '--detach', tree);
  const other = join(dir, 'home of another machine');
  const r = crewIn(tree, other, 'upgrade');
  assert.equal(r.code, 1);
  assert.match(r.err, /Run this from the checkout crew was installed from/);
  assert.equal(existsSync(join(other, 'version.json')), false);
});

test('the settings for a sandbox and for moving by itself are checked', () => {
  const home = join(dir, 'checked home');
  mkdirSync(home);
  const run = (machine) => {
    writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine }));
    return spawnSync(process.execPath, ['--input-type=module', '-e', `const s = await import(${JSON.stringify(pathToFileURL(join(KIT, 'lib', 'state.mjs')).href)}); console.log(s.machineSandbox(), s.machineAutoUpgrade());`], { encoding: 'utf8', env: { ...process.env, CREW_HOME: home } });
  };
  assert.equal(run({}).stdout.trim(), 'null false');
  assert.equal(run({ sandbox: 'acme/sandbox', autoUpgrade: true }).stdout.trim(), 'acme/sandbox true');
  assert.match(run({ sandbox: 'a folder' }).stderr, /machine\.sandbox .* must be/);
  assert.match(run({ autoUpgrade: 'yes' }).stderr, /machine\.autoUpgrade .* must be true or false/);
});

test('no command is defined twice: the later one would silently replace the earlier', () => {
  const source = readFileSync(join(KIT, 'bin', 'crew.mjs'), 'utf8');
  const names = [...source.slice(source.indexOf('\nconst commands = {')).matchAll(/^ {2}(?:async )?'?([a-z][a-z-]*)'?\(.*\) \{$/gm)].map((m) => m[1]);
  assert.ok(names.length > 40, `only ${names.length} commands found`);
  assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), []);
});

// `crew make-version` against a stand-in for GitHub that knows one merged commit and one that is on a branch only.
test('a version is made only of a commit on the default branch, once, with the next number', () => {
  const at = { merged: 'a'.repeat(40), loose: 'b'.repeat(40) };
  const log = join(dir, 'gh.log');
  const gh = join(dir, 'gh.mjs');
  writeFileSync(gh, `
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const p = args.find((a) => a.startsWith('repos/')) ?? '';
if (args.includes('POST')) { appendFileSync(${JSON.stringify(log)}, p + ' ' + readFileSync(0, 'utf8') + '\\n'); console.log('{}'); }
else if (args[0] === 'repo') console.log(args.includes('defaultBranchRef') ? '{"defaultBranchRef":{"name":"main"}}' : 'PRIVATE');
else if (p.includes('/compare/')) console.log(JSON.stringify({ status: p.includes('${at.merged}') ? 'behind' : 'diverged' }));
else if (p.includes('/commits/')) console.log(p.split('/').pop());
else if (p.includes('/contents/package.json')) console.log('{"version":"0.1.0"}');
else { console.error('unexpected request: ' + args.join(' ')); process.exit(1); }
`);
  // git is real, except that the tags on GitHub are these.
  const hook = join(dir, 'preload.mjs');
  const tags = `${'c'.repeat(40)}\trefs/tags/v0.1.4\n`;
  const run = (sha, listed) => {
    writeFileSync(hook, `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) => (cmd === 'gh' ? real(process.execPath, [${JSON.stringify(gh)}, ...args], opts) : args[0] === 'ls-remote' ? { status: 0, stdout: ${JSON.stringify(listed)}, stderr: '' } : args[0] === 'remote' ? { status: 0, stdout: 'https://github.com/acme/crew.git', stderr: '' } : real(cmd, args, opts));
syncBuiltinESMExports();
`);
    const home = join(dir, 'maker home');
    mkdirSync(home, { recursive: true });
    return spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, join(checkout, 'bin', 'crew.mjs'), 'make-version', '--sha', sha], { cwd: dir, encoding: 'utf8', env: { ...process.env, CREW_HOME: home } });
  };
  const made = run(at.merged, tags);
  assert.equal(made.status, 0, made.stderr);
  assert.deepEqual(JSON.parse(made.stdout), { version: 'v0.1.5', commit: at.merged, made: true });
  assert.equal(readFileSync(log, 'utf8').trim(), `repos/acme/crew/git/refs {"ref":"refs/tags/v0.1.5","sha":"${at.merged}"}`);
  assert.equal(JSON.parse(run(at.merged, `${tags}${at.merged}\trefs/tags/v0.1.5\n`).stdout).made, false);
  const loose = run(at.loose, tags);
  assert.equal(loose.status, 1);
  assert.match(loose.stderr, /is not on main/);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1, 'nothing more was tagged');
});

// ---- what is written down -----------------------------------------------------------------------------------------

test('the setup role and the README describe versions, and the required checks are the workflow\'s own', () => {
  const read = (f) => readFileSync(join(KIT, f), 'utf8');
  for (const f of ['README.md', 'roles/setup.md']) for (const word of ['crew version', 'crew upgrade', 'crew upgrade --back', 'crew upgrade --try', 'crew make-version', '"sandbox"', 'autoUpgrade']) assert.ok(read(f).includes(word), `${f}: ${word}`);
  const workflow = read('.github/workflows/test.yml');
  const systems = [...workflow.matchAll(/- system: (\w+)/g)].map((m) => `test (${m[1]})`);
  assert.deepEqual(JSON.parse(read('.crew/config.json')).requiredChecks.sort(), systems.sort());
});
