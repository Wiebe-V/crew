// How `crew run` stays up: a round that passes over a project that fails, one copy at a time, its log, and which version
// each round runs. The last ones run the real command against a made-up GitHub (testing/fake-github.mjs).
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { whenFree } from '../testing/when-free.mjs';

const dir = mkdtempSync(join(tmpdir(), 'crew-stay-'));
// What a killed `crew run` had started may live a moment longer, with a folder in here as its working folder. Windows then
// refuses to remove that one, and Node 20 gives up at the first refusal of a folder, whatever `maxRetries` says.
after(() => whenFree(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })));
process.env.CREW_HOME = join(dir, 'home');

const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { isWrite } = await import('../lib/writes.mjs');
const { logLine, openLog, withoutSecrets } = await import('../lib/run-log.mjs');
const { lockAddress, takeLock, takeTick, tickIsUp, withCounts } = await import('../lib/run-lock.mjs');
const { goRound, lookAgainAt, runCrew, whyFailed } = await import('../lib/stay.mjs');
const { rounds } = await import('../testing/rounds.mjs');
const { DEFAULT_CONFIG } = await import('../lib/model.mjs');
const { plan } = await import('../lib/plan.mjs');
const { carryOutTick } = await import('../lib/run.mjs');

const NOW = Date.parse('2026-06-01T12:00:00Z');
const HEARTBEAT = 30 * 60_000;
const forward = (path) => path.replace(/\\/g, '/');
const script = (name, text) => {
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
};

// ---- a round ------------------------------------------------------------------------------------------------------

test('a project that throws, fails or has a broken record is logged, and the others are looked at', async () => {
  const lines = [];
  const looked = [];
  const answers = {
    'acme/b': () => { throw new Error('out of the blue'); },
    'acme/c': () => ({ said: null, failed: 'gh: no such host' }),
    'acme/d': () => ({ said: null, failed: null }),
    'acme/e': () => ({ said: { again: NOW + 60_000, dry: true, actions: ['start #12 Add the field', 'merge #41'] }, failed: null }),
  };
  const again = await goRound({
    projects: [{ repo: 'acme/a', broken: 'not valid JSON' }, ...Object.keys(answers).map((repo) => ({ repo }))],
    look: async ({ repo }) => (looked.push(repo), answers[repo]()),
    log: (who, text) => lines.push(`${who}: ${text}`),
    now: () => NOW,
  });
  assert.deepEqual(looked, Object.keys(answers));
  assert.deepEqual(lines.sort(), [
    'acme/a: FAILED, tried again in the next round: not valid JSON',
    'acme/b: FAILED, tried again in the next round: out of the blue',
    'acme/c: FAILED, tried again in the next round: gh: no such host',
    'acme/d: FAILED, tried again in the next round: it did not say when to look again',
    'acme/e: dry run, not done: merge #41',
    'acme/e: dry run, not done: start #12 Add the field',
  ]);
  // The next round is due when the first project asks for it; one that failed waits for a heartbeat at most.
  assert.equal(again, NOW + 60_000);
  assert.equal(await goRound({ projects: [{ repo: 'acme/a', broken: 'x' }], look: null, log: () => {}, now: () => NOW }), NOW + HEARTBEAT);
  assert.equal(await goRound({ projects: [], look: null, log: () => {}, now: () => NOW }), NOW + HEARTBEAT);
});

test('a project that is not the program\'s is passed over without a look or a line', async () => {
  const lines = [];
  const looked = [];
  const given = new Set(['acme/a']);
  const again = await goRound({
    projects: [{ repo: 'acme/a' }, { repo: 'acme/b' }, { repo: 'acme/c' }, { repo: 'acme/d', broken: 'not valid JSON' }],
    look: async ({ repo }) => (looked.push(repo), { said: { again: NOW + 5 * HEARTBEAT, actions: ['done: merge #41 x', 'FAILED: start #12 y: crew claim 12: no'] }, failed: null }),
    mine: ({ repo }) => given.has(repo),
    log: (who, text) => lines.push(`${who}: ${text}`),
    now: () => NOW,
  });
  assert.deepEqual(looked, ['acme/a']);
  assert.deepEqual(lines.sort(), ['acme/a: done: merge #41 x', 'acme/a: FAILED: start #12 y: crew claim 12: no', 'acme/d: FAILED, tried again in the next round: not valid JSON'].sort());
  assert.equal(again, NOW + HEARTBEAT);
});

test('with work held back the program looks again within a quarter of an hour, by a clock of its own, whatever the heartbeat', async () => {
  const issue = (number, state) => ({ number, title: 'x', kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: new Date(NOW).toISOString() });
  /** When the program looks at a project whose heartbeat is three hours: `held` tells whether its machine has no place left. */
  const looksAt = async (held) => {
    const cfg = { ...DEFAULT_CONFIG, minStock: 0, managerRounds: false, heartbeatMinutes: 180 };
    const snap = (at) => ({ now: new Date(at).toISOString(), issues: [issue(1, held ? 'ready' : 'draft')], prs: [], deps: {}, runs: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null, machine: { maxAgents: 0 } });
    const round = async (_repo, _i, passed) => {
      const at = NOW + passed * 60_000;
      const tick = await carryOutTick({ plan: async () => ({ models: {}, ...plan(snap(at), cfg) }), repo: 'acme/a', doing: { crew: async () => '{}', agents: { settle: async () => ({}) } } });
      return { again: lookAgainAt(tick, cfg.heartbeatMinutes, at) };
    };
    const { looks } = await rounds({ from: NOW, minutes: 200, projects: () => ['acme/a'], round });
    return looks.map(([, at]) => at).slice(0, 3);
  };
  assert.deepEqual(await looksAt(true), [0, 15, 30]);
  assert.deepEqual(await looksAt(false), [0, 180]);
  // A limit that resets, and a tick that ran out of time, say when themselves.
  assert.equal(lookAgainAt({ until: '2026-06-01T12:03:00Z', waits: true }, 30, NOW), NOW + 3 * 60_000);
  assert.equal(lookAgainAt({ stopped: 'It took long.', waits: true }, 30, NOW), NOW);
});

test('a look that crashes, ends by itself or hangs is a failure with its reason, and no more than that', async () => {
  const bin = script('look.mjs', `
    const how = process.argv[2];
    if (how === 'fine') process.send({ again: 5 });
    if (how === 'says why') { console.error('crew: GitHub is away.'); process.exitCode = 1; }
    if (how === 'crashes') null.x;
    if (how === 'exits') process.exit(3);
    if (how === 'hangs') setInterval(() => {}, 1000);`);
  const [fine, says, crashes, exits, hangs] = await Promise.all(['fine', 'says why', 'crashes', 'exits', 'hangs'].map((how) => runCrew(bin, [how], { limitMs: how === 'hangs' ? 1500 : null })));
  assert.deepEqual(fine, { said: { again: 5 }, failed: null });
  assert.equal(says.failed, 'GitHub is away.');
  assert.match(crashes.failed, /^TypeError: /);
  assert.match(exits.failed, /ended with 3/);
  assert.match(hangs.failed, /it was stopped: it had not ended after/);
  assert.equal(whyFailed(''), 'it gave no reason');
});

test('a round that fails as a whole is logged and tried again, and the wait between rounds has bounds', async () => {
  const said = [
    { failed: 'Unknown command "run-round".' },
    { every: -5 / 60_000, version: 'v0.0.1' },
    { every: 1, version: 'v0.0.2' },
    { again: null, version: 'v0.0.2' },
  ];
  const { looks, lines } = await rounds({ from: NOW, minutes: 70, projects: () => ['acme/a'], round: () => said.shift() ?? { every: 1000, version: 'v0.0.2' } });
  const at = looks.map(([, minutes]) => minutes);
  assert.deepEqual([at[0], at[1]].map(Math.round), [0, 30]);
  assert.ok(at[2] > at[1] && at[2] <= 30.1, `${at[2]}`);
  for (const [i, wanted] of [[3, 1], [4, 30]]) assert.ok(at[i] - at[i - 1] >= wanted - 0.02 && at[i] - at[i - 1] <= wanted + 0.05, `${at}`);
  assert.deepEqual(lines, ['acme/a: its round FAILED, tried again at the next heartbeat: Unknown command "run-round".', 'acme/a: the round that just ended ran v0.0.2, the ones before it v0.0.1']);
});

// ---- the log ------------------------------------------------------------------------------------------------------

test('the log stays under its limit, and keeps what came last', () => {
  const file = join(dir, 'a folder', 'run.log');
  const limit = 2000;
  const log = openLog({ file, limit });
  for (let i = 0; i < 200; i += 1) {
    log('acme/tools', `start #${i} ${'x'.repeat(i)}`);
    for (const f of [file, `${file}.old`]) if (existsSync(f)) assert.ok(statSync(f).size <= limit, `${f} is ${statSync(f).size}`);
  }
  assert.match(readFileSync(file, 'utf8'), /start #199 x+\n$/);
  assert.match(readFileSync(`${file}.old`, 'utf8'), /start #1\d\d /);
  assert.deepEqual(readdirSync(join(dir, 'a folder')).sort(), ['run.log', 'run.log.old']);
});

test('a line is one line, not longer than useful, and holds no secret', () => {
  const at = '2026-06-01T12:00:00.000Z';
  assert.equal(logLine('acme/tools', 'gh api x\n  gone\r\n', at), `${at} acme/tools: gh api x gone\n`);
  assert.ok(logLine('acme/tools', 'y'.repeat(9000)).length < 600);
  // Made up, and put together here so that nothing takes them for real ones.
  const token = `gh${'s'}_${'a1B2'.repeat(9)}`;
  const jwt = `ey${'J'}hbGciOi.eyJpc3MiOi.c2lnbmF0dXJl`;
  const key = `-----BEGIN RSA PRIVATE ${'KEY'}-----\nMIIabc\n-----END RSA PRIVATE ${'KEY'}-----`;
  for (const [text, secret] of [[`a ${token} b`, token], [`Bearer ${jwt}`, jwt], [key, 'MIIabc'], ['https://me:hunter22@example.test/x', 'hunter22'], ['password: hunter22', 'hunter22'], ['"token":"hunter22"', 'hunter22']]) {
    assert.equal(withoutSecrets(text, {}).includes(secret), false, text);
  }
  assert.equal(withoutSecrets('it said plainvalue1', { GH_TOKEN: 'plainvalue1' }), 'it said (secret)');
  // Hidden before it is cut, or the first half of one would stand there.
  assert.equal(logLine('x', `${'y'.repeat(490)} ${token}`).includes('a1B2'), false);
  assert.equal(withoutSecrets('start #12 Add the token field', {}), 'start #12 Add the token field');
});

test('a log that cannot be written does not stop the program', () => {
  const file = join(dir, 'a folder in its place');
  mkdirSync(file);
  openLog({ file })('crew', 'started');
});

// ---- one copy -----------------------------------------------------------------------------------------------------

test('a second copy is told who has the lock, and one given back can be taken again', async () => {
  const home = join(dir, 'locked');
  const release = await takeLock({ home });
  await assert.rejects(takeLock({ home }), new RegExp(`already up on this machine \\(process ${process.pid}, since `));
  release();
  // It says which kind is up, whichever kind asks: the two share the one place.
  for (const [dry, words] of [[true, 'as a dry run, which only prints'], [false, 'with real agents']]) {
    const free = await takeLock({ home, dry });
    for (const other of [true, false]) await assert.rejects(takeLock({ home, dry: other }), (e) => e.message.includes(words));
    free();
  }
  // Another folder is another machine, as far as crew knows.
  const again = await takeLock({ home });
  (await takeLock({ home: join(dir, 'other') }))();
  again();
  (await takeLock({ home }))();
});

test('ticks with real agents are one at a time for a project: a second waits for the first, and after a while says which it waits for', async () => {
  const home = join(dir, 'ticks');
  const release = await takeTick('acme/tools', { home });
  assert.equal(await tickIsUp('Acme/Tools', { home }), true);
  await assert.rejects(takeTick('Acme/Tools', { home, waitMs: 0 }), new RegExp(`Another tick .* for Acme/Tools .*process ${process.pid}`));
  // Another project has its own.
  (await takeTick('acme/zoo', { home, waitMs: 0 }))();
  const second = takeTick('acme/tools', { home });
  release();
  (await second)();
  // It has nothing to do with the one place of `crew run`, which its own ticks run beside.
  const up = await takeLock({ home });
  (await takeTick('acme/tools', { home, waitMs: 0 }))();
  up();
});

test('whoever has the counts of agents has them alone, also among many, and gives them back when it fails', async () => {
  const home = join(dir, 'counts');
  let [inside, most, done] = [0, 0, 0];
  const one = async () => {
    most = Math.max(most, (inside += 1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    inside -= 1;
    done += 1;
  };
  await assert.rejects(withCounts(async () => { throw new Error('no'); }, { home }), /no/);
  await Promise.all(Array.from({ length: 12 }, () => withCounts(one, { home })));
  assert.deepEqual([most, done], [1, 12]);
});

test('a lock whose process is gone is taken over, by one of those that try', async () => {
  const home = join(dir, 'crashed');
  const holder = script('hold.mjs', `const { takeLock } = await import(${JSON.stringify(pathToFileURL(join(KIT, 'lib', 'run-lock.mjs')).href)}); await takeLock({ home: ${JSON.stringify(home)} }); console.log('held');`);
  const child = spawn(process.execPath, [holder], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = new Promise((resolve) => child.on('exit', resolve));
  await new Promise((resolve, reject) => (child.stdout.once('data', resolve), child.once('exit', () => reject(new Error('It did not take the lock.')))));
  await assert.rejects(takeLock({ home }), new RegExp(`process ${child.pid}, since`));
  child.kill('SIGKILL');
  await ended;
  const tries = await Promise.allSettled([takeLock({ home }), takeLock({ home })]);
  assert.equal(tries.filter((t) => t.status === 'fulfilled').length, 1);
  assert.match(tries.find((t) => t.status === 'rejected').reason.message, /already up/);
  tries.find((t) => t.status === 'fulfilled').value();
});

test('the address of the lock fits every system, however long the path of the folder', () => {
  const home = join(dir, 'h'.repeat(120));
  mkdirSync(home);
  assert.match(lockAddress(home, 'win32'), /^\\\\\.\\pipe\\crew-run-[0-9a-f]{24}$/);
  assert.match(lockAddress(home, 'linux'), /^\/tmp\/crew-run-[0-9a-f]{24}\.sock$/);
  assert.notEqual(lockAddress(home, 'win32'), lockAddress(dir, 'win32'));
  for (const system of ['win32', 'linux']) assert.notEqual(lockAddress(home, system, 'trash'), lockAddress(home, system), 'each lock has its own');
});

// ---- the command --------------------------------------------------------------------------------------------------

const at = new Date(Date.now() - 5 * 60_000).toISOString();
const task = (number, title) => ({ number, title, url: `https://example.test/${number}`, createdAt: at, updatedAt: at, labels: ['task', 'ready'], body: '## Goal\n\nSomething small.\n', comments: [] });
const boardOf = (title, heartbeatMinutes = 30) => ({ config: { managerRounds: false, heartbeatMinutes }, issues: [task(12, title)], prs: [] });

/**
 * How long a started program may take to print what a test waits for. Only there to end a test whose program hangs: each
 * round is several processes one after another, and with the whole suite running on a busy machine those take many times
 * as long as alone.
 */
const PRINT_LIMIT_MS = 5 * 60_000;

/** A machine with records of `projects`, and the board `b` behind `gh`. */
function machine(name, b, projects, kit = KIT) {
  const home = join(dir, name);
  mkdirSync(join(home, 'projects'), { recursive: true });
  for (const [repo, text] of Object.entries(projects)) writeFileSync(join(home, 'projects', `${repo.replace('/', '__')}.json`), text);
  const boardFile = script(`${name}.board.json`, JSON.stringify(b));
  const calls = join(dir, `${name}.calls`);
  const { CREW_PINNED: _, ...inherited } = process.env;
  const env = { ...inherited, CREW_HOME: home, FAKE_BOARD: boardFile, FAKE_LOG: calls };
  const command = (args) => ['--import', PRELOAD, `${kit}/bin/crew.mjs`, ...args];
  const run = (...args) => new Promise((resolve) => execFile(process.execPath, command(args), { cwd: dir, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })));
  /** Starts it; `until(re)` waits for what it prints and fails at once if it ends without, `kill()` ends it as a crash would. */
  const start = (...args) => {
    const child = spawn(process.execPath, command(args), { cwd: dir, env, windowsHide: true });
    let out = '';
    const listeners = new Set();
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => ((out += d), listeners.forEach((l) => l())));
    const ended = new Promise((resolve) => child.on('close', resolve));
    const until = (re) =>
      new Promise((resolve, reject) => {
        const fail = (why) => reject(new Error(`It did not print ${re} ${why}: ${out}`));
        const timer = setTimeout(() => fail(`within ${PRINT_LIMIT_MS / 60_000} minutes`), PRINT_LIMIT_MS);
        ended.then(() => (clearTimeout(timer), fail('before it ended')));
        const look = () => re.test(out) && (clearTimeout(timer), listeners.delete(look), resolve(out));
        listeners.add(look);
        look();
      });
    return { child, until, kill: () => (child.kill('SIGKILL'), ended) };
  };
  return { home, run, start, calls: () => logged(calls), log: () => readFileSync(join(home, 'run.log'), 'utf8') };
}
const contents = (root) => readdirSync(root, { recursive: true, withFileTypes: true }).map((e) => [join(e.parentPath ?? e.path, e.name), e]).sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, e]) => (e.isFile() ? [p, statSync(p).mtimeMs, readFileSync(p, 'utf8')] : [p]));

describe('crew run --dry-run', { concurrency: 2 }, () => {
  test('it goes round every project, past those that fail; a second copy ends, one look still works and changes nothing', async () => {
    const m = machine('one copy', { ...boardOf('Add the field'), elsewhere: { 'acme/zoo': boardOf('Feed the lion') }, refusals: [{ match: 'acme/gone', stderr: 'gh: Not Found (HTTP 404)' }] }, { 'acme/broken': '{ half', 'acme/gone': '{}', 'acme/tools': '{}', 'acme/zoo': '{}' });
    const first = m.start('run', '--dry-run');
    try {
      const out = await first.until(/tools: next look at[\s\S]*zoo: next look at|zoo: next look at[\s\S]*tools: next look at/);
      assert.match(out, /acme\/tools · .* a dry run: nothing below is done/);
      assert.match(out, /acme\/zoo · .* a dry run: nothing below is done/);
      const log = m.log();
      assert.match(log, /Z crew: started as process \d+ \(dry run\)\n/);
      assert.match(log, /Z acme\/broken: FAILED, tried again in the next round: .* is not valid JSON/);
      assert.match(log, /Z acme\/gone: FAILED, tried again in the next round: /);
      assert.match(log, /Z acme\/tools: dry run, not done: start #12 Add the field\n/);
      assert.match(log, /Z acme\/zoo: dry run, not done: start #12 Feed the lion\n/);

      const before = contents(m.home);
      const [second, real, once] = await Promise.all([m.run('run', '--dry-run'), m.run('run'), m.run('run', '--dry-run', '--once', '--repo', 'acme/tools')]);
      assert.equal(real.code, 1);
      assert.match(real.err, /already up on this machine .*as a dry run, which only prints/);
      assert.equal(second.code, 1);
      assert.match(second.err, new RegExp(`already up on this machine \\(process ${first.child.pid}, since .*This one ends`));
      assert.equal(second.out, '');
      assert.equal(once.code, 0, once.err);
      assert.match(once.out, /1\. start #12 Add the field/);
      assert.deepEqual(contents(m.home), before);
      assert.deepEqual(m.calls().filter((c) => isWrite(c.args, c.input)), []);
    } finally {
      await first.kill();
    }
    // It ended as in a crash. The next one is not kept out, and begins again from the board.
    const next = m.start('run', '--dry-run');
    try {
      assert.match(await next.until(/tools: next look at .* UTC/), /1\. start #12 Add the field/);
    } finally {
      await next.kill();
    }
  });

  test('a change of version is taken up between two rounds and never within one', async () => {
    // Three crews that differ in what they call themselves: the checkout's own code, and two versions. The first look of
    // the first two moves the machine on, as `crew upgrade` would in the middle of a round.
    const home = join(dir, 'versions');
    const checkout = forward(join(dir, 'checkout'));
    const kits = { checkout, 'v0.0.1': `${forward(home)}/versions/v0.0.1`, 'v0.0.2': `${forward(home)}/versions/v0.0.2` };
    const names = Object.keys(kits);
    for (const [i, name] of names.entries()) {
      for (const part of ['bin', 'lib', 'package.json']) cpSync(join(KIT, part), join(kits[name], part), { recursive: true });
      const file = join(kits[name], 'lib', 'run.mjs');
      const code = readFileSync(file, 'utf8');
      const move = names[i + 1] ? `writeFileSync(${JSON.stringify(join(home, 'version.json'))}, ${JSON.stringify(JSON.stringify({ checkout, current: names[i + 1], before: [], at: null }))});` : '';
      const changed = code.replace('a dry run: nothing below is done', `looked at by ${name}.`).replace('  const known = { repo, models };', `  ${move}\n  const known = { repo, models };`);
      assert.notEqual(changed, code);
      writeFileSync(file, `import { writeFileSync } from 'node:fs';\n${changed}`);
    }
    const m = machine('versions', { ...boardOf('Add the field', 0.01), elsewhere: { 'acme/zoo': boardOf('Feed the lion', 0.01) } }, { 'acme/tools': '{}', 'acme/zoo': '{}' }, checkout);
    const program = m.start('run', '--dry-run');
    let out;
    try {
      out = await program.until(/tools · .* looked at by v0\.0\.2[\s\S]*tools: next look at/);
    } finally {
      await program.kill();
    }
    const looks = [...out.matchAll(/^acme\/(\w+) · .* looked at by (.*)\.$/gm)].map((x) => [x[1], x[2]]);
    // Its rounds go through them in order, and each look was by one from beginning to end.
    const ofTools = looks.filter(([repo]) => repo === 'tools').map(([, by]) => by);
    assert.deepEqual(ofTools, [...ofTools].sort((a, b) => names.indexOf(a) - names.indexOf(b)));
    assert.equal(ofTools[0], 'checkout');
    assert.equal(ofTools.at(-1), 'v0.0.2');
    assert.match(m.log(), /acme\/tools: the round that just ended ran v0\.0\.[12], the ones before it the checkout's own code\n/);
  });
});

test('the README says how to start it, stop it and read its log', () => {
  const readme = readFileSync(join(KIT, 'README.md'), 'utf8');
  for (const words of ['`crew run`', '`crew run --dry-run`', '`~/.crew/run.log`', 'Ctrl+C', 'Stop-Process -Id']) assert.ok(readme.includes(words), words);
});
