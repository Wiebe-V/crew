// Waking whoever runs a project (`crew wake`): the sign the program finds, what its loop does with it, and what the command
// prints for the engine thread and for the program. The last ones run the real command against a made-up GitHub
// (testing/fake-github.mjs). Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-wake-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
process.env.CREW_HOME = join(dir, 'home');

const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { BOOT_PROMPT, KIT, TICK_PROMPT, wakeStep } = await import('../lib/briefs.mjs');
const { EVERY, takeLock, whoIsUp } = await import('../lib/run-lock.mjs');
const { WAKE_EVERY_MS } = await import('../lib/stay.mjs');
const { rounds } = await import('../testing/rounds.mjs');
const { leaveWake, takeWake } = await import('../lib/wake.mjs');

const NOW = Date.parse('2026-06-01T12:00:00Z');
const MINUTE = 60_000;

// ---- the sign -----------------------------------------------------------------------------------------------------

test('a sign is gone once it is taken, several for one project are one, and one project can be asked for alone', () => {
  assert.equal(takeWake(), null);
  for (const slug of ['acme/my__tools', 'acme/my__tools', 'acme/zoo']) leaveWake(slug);
  assert.equal(takeWake('acme/other'), null);
  assert.equal(takeWake('Acme/Zoo'), 'acme/zoo');
  assert.equal(takeWake(), 'acme/my__tools');
  assert.equal(takeWake(), null);
});

test('a sign that cannot be taken away does not stop the program, nor hide the next one', () => {
  const stuck = join(process.env.CREW_HOME, 'wakes', 'acme__a');
  mkdirSync(stuck, { recursive: true });
  leaveWake('acme/b');
  assert.equal(takeWake(), 'acme/b');
  assert.equal(takeWake(), null);
  rmSync(stuck, { recursive: true });
});

// ---- the loop -----------------------------------------------------------------------------------------------------

/**
 * The program's loop on a clock of its own, with real signs, for two projects. `during[i]()` happens in the i-th round.
 * `events` are `[minutes, what]`. Gives what each round looked at, and when, for as long as `minutes`.
 */
const loop = ({ minutes, during = {}, events, every = 30, takes = 0, only = null }) =>
  rounds({ from: NOW, minutes, events, projects: () => (only ? [only] : ['acme/tools', 'acme/zoo']), wake: () => takeWake(only), round: (repo, i) => (during[i]?.(), { every, takes }) });
const SOON = WAKE_EVERY_MS / MINUTE;
const START = [['acme/tools', 0], ['acme/zoo', 0]];

test('the loop notices a wake within seconds, looks at that project alone, and the others keep their time', async () => {
  const { looks, lines } = await loop({ minutes: 41, events: [[10, () => leaveWake('acme/zoo')]] });
  assert.ok(WAKE_EVERY_MS <= 5000);
  assert.deepEqual(looks.map(([repo]) => repo), ['acme/tools', 'acme/zoo', 'acme/zoo', 'acme/tools', 'acme/zoo']);
  assert.ok(looks[2][1] >= 10 && looks[2][1] <= 10 + SOON, `noticed at ${looks[2][1]}`);
  // Due 30 minutes after its own look, whatever happened to the other.
  assert.equal(looks[3][1], 30);
  assert.ok(looks[4][1] >= 40);
  assert.deepEqual(lines, ['acme/zoo: woken']);
});

test('a wake given during a round leads to one more round of that project after it, and several at once lead to one', async () => {
  const several = () => [1, 2, 3].forEach(() => leaveWake('acme/tools'));
  const { looks } = await loop({ minutes: 29, takes: 5, during: { 0: several, 2: several } });
  assert.deepEqual(looks.slice(0, 2), START);
  assert.deepEqual(looks.slice(2).map(([repo, at]) => [repo, Math.floor(at)]), [['acme/tools', 5], ['acme/tools', 10]]);
});

test('wakes of two projects lead to a look at each', async () => {
  const { looks } = await loop({ minutes: 20, events: [[10, () => ['acme/zoo', 'acme/tools'].forEach(leaveWake)]] });
  assert.deepEqual(looks.slice(2).map(([repo]) => repo).sort(), ['acme/tools', 'acme/zoo']);
});

test('the first round answers the wakes from before it, and one kept to a project leaves those of others', async () => {
  leaveWake('acme/tools');
  leaveWake('acme/zoo');
  assert.deepEqual((await loop({ minutes: 31, only: 'acme/tools' })).looks, [['acme/tools', 0], ['acme/tools', 30]]);
  assert.equal(takeWake(), 'acme/zoo');
  leaveWake('acme/zoo');
  assert.deepEqual((await loop({ minutes: 29 })).looks, START);
  assert.equal(takeWake(), null);
});

test('a project whose round hangs keeps no other from being looked at, when that is due or woken, and has no second round itself', async () => {
  const wakes = () => ['acme/tools', 'acme/zoo'].forEach(leaveWake);
  const { looks } = await rounds({ from: NOW, minutes: 100, events: [[45, wakes]], projects: () => ['acme/tools', 'acme/zoo'], wake: () => takeWake(), round: (repo) => ({ takes: repo === 'acme/tools' ? Infinity : 0 }) });
  assert.deepEqual(looks.map(([repo, at]) => [repo, Math.floor(at)]), [['acme/tools', 0], ['acme/zoo', 0], ['acme/zoo', 30], ['acme/zoo', 45], ['acme/zoo', 75]]);
});

test('a question that is slow to be answered holds up no look and is not asked twice at once', async () => {
  const asked = [];
  const { looks } = await rounds({ from: NOW, minutes: 29, events: [[10, () => leaveWake('acme/zoo')]], projects: () => ['acme/tools', 'acme/zoo'], wake: () => takeWake(), round: (repo) => (repo === 'acme/tools' ? { asks: { [repo]: { seen: 'x', from: NOW } } } : {}), ask: (repo) => (asked.push(repo), new Promise((resolve) => setTimeout(() => resolve({ said: null, failed: null }), 0))) });
  assert.equal(looks.length, 3);
  assert.ok(asked.length && asked.every((repo) => repo === 'acme/tools'));
});

test('a project that is new is looked at at once, one whose record is gone no more, and a wake without a record leads to one look', async () => {
  let names = ['acme/tools'];
  const { looks } = await rounds({ from: NOW, minutes: 80, events: [[10, () => (names = ['acme/tools', 'acme/new'])], [20, () => (names = ['acme/new'])], [50, () => leaveWake('acme/other')]], projects: () => names, wake: () => takeWake(), round: () => ({}) });
  assert.deepEqual(looks.map(([repo, at]) => [repo, Math.floor(at)]), [['acme/tools', 0], ['acme/new', 10], ['acme/new', 40], ['acme/other', 50], ['acme/new', 70]]);
});

// ---- the words ----------------------------------------------------------------------------------------------------

test('what is left to do says who is up, and never names an id this machine does not know', () => {
  const program = (up) => wakeStep('acme/tools', { runBy: 'program' }, up);
  assert.match(program({ pid: 7, wakes: EVERY, dry: false }), /^Nothing: the program \(process 7\) looks at this project within seconds/);
  assert.match(program({ pid: 7, wakes: 'Acme/Tools', dry: false }), /^Nothing: /);
  // A dry run sees the wake and does nothing; one from before there was another kind does not say that it is one.
  for (const dry of [true, undefined]) assert.match(program({ pid: 7, wakes: EVERY, dry }), /\(process 7\) is a dry run.*nobody acts on the board now\. Tell the owner/);
  // One of another project, and one started before crew looked for wakes.
  for (const up of [{ pid: 7, wakes: 'acme/zoo' }, { pid: 7 }, {}]) assert.match(program(up), /does not look for wakes of this project.*stopped and started again/);
  assert.match(program(null), /not up on this machine.*Tell the owner/);
  assert.match(wakeStep('acme/tools', { runBy: 'thread' }), /knows no engine thread.*manager round.*do nothing.*crew role setup/);
  assert.match(wakeStep('acme/tools', { runBy: 'thread', thread: 't' }), /knows no schedule.*"crew tick · tools".*crew engine --schedule.*threadId: "t", message: <bootPrompt/);
  for (const text of [program(null), program({}), wakeStep('acme/tools', { runBy: 'thread' }), wakeStep('acme/tools', { runBy: 'thread', thread: 't' })]) assert.doesNotMatch(text, /null|undefined/);
});

test('the copy that is up says whose wakes it looks for', async () => {
  const home = join(dir, 'locked');
  mkdirSync(home);
  assert.equal(await whoIsUp({ home }), null);
  const release = await takeLock({ home, wakes: 'acme/tools' });
  const { pid, wakes } = await whoIsUp({ home });
  assert.deepEqual([pid, wakes], [process.pid, 'acme/tools']);
  release();
});

// ---- the command --------------------------------------------------------------------------------------------------

const at = new Date(Date.now() - 5 * MINUTE).toISOString();
const task = (number, title) => ({ number, title, url: `https://example.test/${number}`, createdAt: at, updatedAt: at, labels: ['task', 'ready'], body: '## Goal\n\nSomething small.\n', comments: [] });
const boardOf = (title) => ({ config: { managerRounds: false }, issues: [task(12, title)], prs: [] });

/** A machine with these records of projects, and a board for each of the two behind `gh`. */
function machine(name, records) {
  const home = join(dir, name);
  mkdirSync(join(home, 'projects'), { recursive: true });
  for (const [repo, record] of Object.entries(records)) writeFileSync(join(home, 'projects', `${repo.replace('/', '__')}.json`), JSON.stringify(record));
  const boardFile = join(dir, `${name}.board.json`);
  writeFileSync(boardFile, JSON.stringify({ ...boardOf('Add the field'), elsewhere: { 'acme/zoo': boardOf('Feed the lion') } }));
  const log = join(dir, `${name}.calls`);
  const { CREW_PINNED: _, ...inherited } = process.env;
  const options = { cwd: dir, env: { ...inherited, CREW_HOME: home, FAKE_BOARD: boardFile, FAKE_LOG: log }, windowsHide: true };
  const command = (args) => ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, ...args];
  const crew = (...args) => new Promise((resolve) => execFile(process.execPath, command(args), { ...options, encoding: 'utf8' }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })));
  const json = async (...args) => {
    const r = await crew(...args);
    assert.equal(r.code, 0, r.err);
    return JSON.parse(r.out);
  };
  const signs = () => (existsSync(join(home, 'wakes')) ? readdirSync(join(home, 'wakes')) : []);
  return { crew, json, signs, calls: () => (existsSync(log) ? logged(log) : []), start: (...args) => spawn(process.execPath, command(args), options), log: () => readFileSync(join(home, 'run.log'), 'utf8') };
}

/** Only there to end a test whose program hangs: on a busy machine each of its processes takes many times as long as alone. */
const PRINT_LIMIT_MS = 5 * MINUTE;

/** What `child` prints; `until(test)` waits for the first text that `test` holds for, and fails at once if it ends without. */
function reading(child) {
  let out = '';
  const listeners = new Set();
  for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => ((out += d), listeners.forEach((l) => l())));
  return (test) =>
    new Promise((resolve, reject) => {
      const fail = () => reject(new Error(`It did not print what was waited for: ${out}`));
      const timer = setTimeout(fail, PRINT_LIMIT_MS);
      child.on('close', () => (clearTimeout(timer), fail()));
      const look = () => test(out) && (clearTimeout(timer), listeners.delete(look), resolve(out));
      listeners.add(look);
      look();
    });
}

describe('crew wake', { concurrency: 2 }, () => {
  test('with the thread set it prints what to send and where, asks GitHub nothing and leaves no sign', async () => {
    const m = machine('thread', { 'acme/tools': { thread: 'thread-1', schedule: 'schedule-1' } });
    const r = await m.json('wake', '--repo', 'acme/tools');
    assert.deepEqual(m.calls(), []);
    assert.deepEqual([r.runBy, r.thread, r.schedule, r.tickPrompt], ['thread', 'thread-1', 'schedule-1', TICK_PROMPT]);
    assert.match(r.next, /t3_thread_send\(\{ threadId: "thread-1", message: <tickPrompt, word for word>, mode: "auto" \}\).*schedule_task\(\{ scheduledTaskId: "schedule-1", enabled: true \}\)/);
    const shown = await m.json('engine', '--repo', 'acme/tools');
    assert.deepEqual([shown.thread, shown.schedule, shown.tickPrompt], [r.thread, r.schedule, r.tickPrompt]);
    assert.deepEqual(m.signs(), []);
  });

  test('a thread without a schedule is sent what has it make one, and following that ends in the usual wake', async () => {
    const m = machine('no schedule', { 'acme/tools': { thread: 'thread-1' } });
    const r = await m.json('wake', '--repo', 'acme/tools');
    assert.deepEqual([r.bootPrompt, r.tickPrompt], [BOOT_PROMPT, undefined]);
    assert.match(r.next, /t3_thread_send\(\{ threadId: "thread-1", message: <bootPrompt, word for word>/);
    // What that message asks for is in the engine's role: the heartbeat is made, and recorded with this command.
    assert.match(readFileSync(join(KIT, 'roles', 'engine.md'), 'utf8').split('## First run\n')[1], /Create your heartbeat, unless[\s\S]*crew engine --thread <this thread id> --schedule <scheduledTaskId>/);
    await m.json('engine', '--repo', 'acme/tools', '--schedule', 'schedule-1');
    const then = await m.json('wake', '--repo', 'acme/tools');
    assert.deepEqual([then.bootPrompt, then.tickPrompt], [undefined, TICK_PROMPT]);
    assert.match(then.next, /^Two calls/);
  });

  test('with the program set and not up it leaves the sign, says so, and asks GitHub nothing', async () => {
    const m = machine('program down', { 'acme/tools': { runBy: 'program', thread: 'thread-1' } });
    const r = await m.json('wake', '--repo', 'acme/tools');
    assert.equal(r.runBy, 'program');
    assert.match(r.next, /not up on this machine/);
    // Nothing to send: a manager must not wake the thread too.
    assert.deepEqual([r.thread, r.tickPrompt], [undefined, undefined]);
    assert.deepEqual(m.signs(), ['acme__tools']);
    assert.deepEqual(m.calls(), []);
  });

  test('the program that is up looks at the woken project within seconds, and asks GitHub nothing until then', async () => {
    const m = machine('program up', { 'acme/tools': { runBy: 'program' }, 'acme/zoo': { runBy: 'program' } });
    const child = m.start('run', '--dry-run');
    const ended = new Promise((resolve) => child.on('close', resolve));
    const until = reading(child);
    const count = (out, re) => out.match(re)?.length ?? 0;
    try {
      await until((out) => count(out, /next look at/g) === 2);
      const before = m.calls().length;
      await new Promise((resolve) => setTimeout(resolve, 3 * WAKE_EVERY_MS));
      assert.equal(m.calls().length, before, 'looking for a wake asked GitHub something');

      const from = Date.now();
      const r = await m.json('wake', '--repo', 'acme/zoo');
      assert.match(r.next, new RegExp(`\\(process ${child.pid}\\) is a dry run`));
      const out = await until((text) => count(text, /next look at/g) === 3);
      assert.deepEqual([count(out, /^acme\/zoo · /gm), count(out, /^acme\/tools · /gm)], [2, 1]);
      assert.deepEqual(m.signs(), []);
      // Noticed by the wake, not by the next heartbeat half an hour later, which `until` does not wait for. How soon the
      // program looks for one is tested above with a clock of its own; here that would be the machine's affair.
      const noticed = Date.parse(/^(\S+) acme\/zoo: woken$/m.exec(m.log())[1]);
      assert.ok(noticed >= from, `noticed ${from - noticed} ms before the command began`);
    } finally {
      child.kill('SIGKILL');
      await ended;
    }
  });

  test('the README, crew help and the roles describe it, and the roles send nobody round it', async () => {
    assert.match((await machine('help', {}).crew('help')).out, /^ {2}wake +after a change on the board/m);
    const read = (file) => readFileSync(join(KIT, file), 'utf8');
    for (const file of ['README.md', 'roles/manager.md', 'roles/setup.md']) assert.match(read(file), /`crew wake`[^\n]*`next` in its output says/, file);
    const section = read('roles/manager.md').split('## Waking the engine\n')[1].split('\n## ')[0];
    // One instruction for both: nothing to choose by who runs the project.
    assert.doesNotMatch(section, /crew engine|t3_thread_send|schedule_task/);
  });
});
