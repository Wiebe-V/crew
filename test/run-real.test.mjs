// `crew run` with real agents that stays up, and what wakes it: the real commands against a made-up GitHub
// (testing/fake-github.mjs) and a made-up T3 Code (testing/fake-t3.mjs). Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'crew-run-real-'));
after(async () => {
  await cleanupsDoneIn(dir);
  await removeWhenFree(dir);
});
process.env.CREW_HOME = join(dir, 'home');

const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { cleanupsDoneIn, removeWhenFree } = await import('../testing/cleanups-done.mjs');
const { LINKED, fakeT3 } = await import('../testing/fake-t3.mjs');
const { hostTag } = await import('../lib/hosts.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { ROUNDS_LABEL, marker, readMarkers } = await import('../lib/model.mjs');
const { T3_AGAIN_MS, runCrew } = await import('../lib/stay.mjs');
const { takeTick } = await import('../lib/run-lock.mjs');
const { isWrite } = await import('../lib/writes.mjs');

const MINUTE = 60_000;
const SHA = 'f'.repeat(40);
const T3 = fakeT3(dir);
const BIN = `${KIT}/bin/crew.mjs`;
const ago = (minutes) => new Date(Date.now() - minutes * MINUTE).toISOString();
const said = (kind, data, minutes) => ({ body: `x ${marker(kind, { ...data, at: ago(minutes) })}`, createdAt: ago(minutes), authorAssociation: 'OWNER' });
const issue = (number, title, labels, comments = []) => ({ number, title, url: `https://example.test/${number}`, createdAt: ago(100), updatedAt: ago(5), state: 'OPEN', labels, body: '## Goal\n\nSomething small.\n', comments });
const config = { managerRounds: false };
const SECRET = 'e'.repeat(64);

/** A checkout of acme/tools whose origin is a folder, on the branch of a task, with a commit to hand in. */
function checkout(name) {
  const [origin, cwd] = [join(dir, `${name}.git`), join(dir, name)];
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', origin);
  git('commit', '-q', '--allow-empty', '-m', 'Begin');
  git('push', '-q', 'origin', 'main');
  git('switch', '-q', '-c', 't/12-add-the-field');
  git('commit', '-q', '--allow-empty', '-m', 'Add the field');
  return cwd;
}

let machines = 0;
/** A machine with these records of projects and the board `b` behind `gh`; `board(b)` replaces that. `hosts` are its other machines, `settings` the rest of its settings. */
function machine(b, records, { hosts, settings } = {}) {
  const name = `machine ${(machines += 1)}`;
  const home = join(dir, name);
  const cwd = checkout(`${name} checkout`);
  mkdirSync(join(home, 'projects'), { recursive: true });
  for (const [repo, record] of Object.entries(records)) writeFileSync(join(home, 'projects', `${repo.replace('/', '__')}.json`), JSON.stringify({ folder: cwd, ...record }));
  if (hosts || settings) writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: { ...settings, ...(hosts ? { hosts } : {}) } }));
  if (hosts) writeFileSync(join(home, 'host-tags.key'), SECRET);
  const [boardFile, log, t3Log] = ['json', 'log', 't3.log'].map((x) => join(dir, `${name}.${x}`));
  const board = (now) => writeFileSync(boardFile, JSON.stringify(now));
  board(b);
  const { CREW_PINNED: _, ...inherited } = process.env;
  const env = { ...inherited, CREW_HOME: home, FAKE_BOARD: boardFile, FAKE_LOG: log, NODE_OPTIONS: `--import=${PRELOAD}`, T3CODE_CLI_PATH: T3, T3CODE_HOME: join(dir, `${name} t3`), FAKE_T3_LOG: t3Log };
  const runWith = (more, ...args) => new Promise((resolve) => execFile(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...env, ...more }, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })));
  const run = (...args) => runWith({}, ...args);
  return {
    cwd,
    board,
    /** The board as it is now, for one that goes on by itself (FAKE_LIVE). */
    now: () => JSON.parse(readFileSync(boardFile, 'utf8')),
    run,
    with: runWith,
    start: (more, ...args) => spawn(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...more }, windowsHide: true }),
    /** One tick as `crew run` starts it: what it told, and why it failed. */
    look: (more = {}, repo = 'acme/tools') => runCrew(BIN, ['run', '--once', '--repo', repo], { cwd, env: { ...env, ...more } }),
    home,
    /** The count of running agents a project last wrote. */
    count: (repo) => JSON.parse(readFileSync(join(home, 'projects', `${repo.replace('/', '__')}.json`), 'utf8')).running,
    calls: () => logged(log),
    writes: () => logged(log).filter((c) => isWrite(c.args, c.input)),
    t3: () => logged(t3Log).map((c) => c.args),
    t3Inputs: () => logged(t3Log).map((c) => c.input).filter(Boolean),
    log: () => (existsSync(join(home, 'run.log')) ? readFileSync(join(home, 'run.log'), 'utf8') : ''),
    signs: () => (existsSync(join(home, 'wakes')) ? readdirSync(join(home, 'wakes')) : []),
  };
}

/** Waits until `ready()` gives something. The limit only ends a test that hangs: a busy machine takes many times as long. */
async function until(ready, what) {
  for (const from = Date.now(); Date.now() - from < 5 * MINUTE; await new Promise((resolve) => setTimeout(resolve, 100))) {
    const found = ready();
    if (found) return found;
  }
  throw new Error(`It took too long: ${what()}`);
}
const keyOf = (args) => args[args.indexOf('--key') + 1];
const inputOf = (args) => JSON.parse(args[args.indexOf('--input') + 1]);
const allStarts = (m) => m.t3().filter(([what, verb]) => what === 'workflow' && verb === 'start');
/** The helpers that open a thread for an agent, and every other start. */
const opens = (m) => allStarts(m).filter((args) => inputOf(args).title === 'helper: open');
const starts = (m) => allStarts(m).filter((args) => inputOf(args).title !== 'helper: open');
const commentsOn = (m, n) => m.writes().filter((c) => c.args.some((a) => a.endsWith(`/issues/${n}/comments`))).map((c) => JSON.parse(c.input).body);

describe('crew run with real agents', { concurrency: 4 }, () => {
  test('it stays up, ticks for the projects set to the program past one that fails, and looks again at a hand-in', async () => {
    const job = issue(20, 'Move it', ['task', 'job', 'in-progress'], [said('run', { role: 'worker', ref: 'r', thread: 't' }, 5)]);
    const m = machine(
      { config, issues: [issue(12, 'Add the field', ['task', 'ready']), job], prs: [], elsewhere: { 'acme/zoo': { config, issues: [issue(12, 'Feed the lion', ['task', 'ready'])], prs: [] } }, refusals: [{ match: 'acme/gone', stderr: 'gh: Not Found (HTTP 404)' }] },
      { 'acme/gone': { runBy: 'program' }, 'acme/tools': { runBy: 'program' }, 'acme/zoo': {} },
    );
    const child = m.start({}, 'run');
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => (out += d));
    const ended = new Promise((resolve) => child.on('close', resolve));
    const rounds = (n) => until(() => (out.match(/acme\/tools: next look at/g) ?? []).length >= n || child.exitCode !== null, () => out);
    try {
      await rounds(1);
      const log = m.log();
      assert.match(log, /Z crew: started as process \d+ \(with real agents\)\n/);
      assert.match(log, /Z acme\/gone: FAILED, tried again in the next round: /);
      assert.match(log, /Z acme\/tools: done: start #12 Add the field\n/);
      assert.equal(starts(m).length, 1);
      // An engine thread runs the other: no line about it, and nothing asked about it.
      assert.doesNotMatch(log, /acme\/zoo/);
      assert.deepEqual(m.calls().filter((c) => JSON.stringify(c).includes('zoo')), []);

      const second = await m.run('run', '--dry-run');
      assert.equal(second.code, 1);
      assert.match(second.err, new RegExp(`already up on this machine \\(process ${child.pid}, since .*with real agents`));

      const from = Date.now();
      const r = await m.run('report', '20', '--result', 'done', '--text', 'Moved.', '--repo', 'acme/tools');
      assert.equal(r.code, 0, r.err);
      // By the wake, not by the next heartbeat half an hour later: `until` does not wait that long. How soon the program
      // looks for one is tested in wake.test.mjs with a clock of its own; here that would be the machine's affair.
      await rounds(2);
      const noticed = Date.parse(/^(\S+) acme\/tools: woken$/m.exec(m.log())[1]);
      assert.ok(noticed >= from, `noticed ${from - noticed} ms before the hand-in began`);
      assert.deepEqual(m.signs(), []);
    } finally {
      child.kill('SIGKILL');
      await ended;
    }
  });

  test('a tick says when to look again: at the heartbeat, when a limit has reset, or soon when T3 Code is not there', async () => {
    const small = { config: { ...config, heartbeatMinutes: 7 }, issues: [], prs: [] };
    const records = { 'acme/tools': { runBy: 'program' } };
    // Counted from some moment while it ran, however long that took.
    const look = async (m, more) => {
      const from = Date.now();
      const r = await m.look(more);
      return { ...r, from, to: Date.now() };
    };
    const isDue = ({ said, from, to }, minutes) => said.again >= from + minutes * MINUTE && said.again <= to + minutes * MINUTE;
    const [fine, away, limited] = await Promise.all([
      look(machine(small, records)),
      look(machine(small, records), { FAKE_T3_REFUSES: 'No running T3 Code server uses it.' }),
      look(machine({ ...small, refusals: [{ match: 'issues?', stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' }] }, records)),
    ]);
    assert.equal(fine.failed, null);
    assert.ok(isDue(fine, 7), `${fine.said.again}`);
    assert.match(away.failed, /No running T3 Code server/);
    assert.ok(isDue(away, T3_AGAIN_MS / MINUTE), `${away.said.again}`);
    assert.equal(limited.failed, null);
    assert.equal(limited.said.again, Date.parse('2030-01-01T00:00:00Z'), 'when the limit resets, as testing/fake-github.mjs has it');
  });

  for (const [when, cut] of [['after the start and before its record', { of: starts, FAKE_T3_HANGS_AT: '"thread"' }], ['while the thread is opened that the agent is to work in', { of: opens }]]) test(`a tick killed ${when}: the next finds what is there, reserves nothing, and starts and records one agent`, async () => {
    const { of, ...at } = cut;
    const b = { config: { ...config, startTimeoutMinutes: 0 }, issues: [issue(12, 'Add the field', ['task', 'ready'])], prs: [] };
    const m = machine(b, { 'acme/tools': { runBy: 'program' } });
    // T3 Code has taken the start, and the program is gone before it hears so.
    const child = m.start({ FAKE_T3_HANGS: 'workflow start', ...at }, 'run', '--once', '--repo', 'acme/tools');
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => (out += d));
    const ended = new Promise((resolve) => child.on('close', resolve));
    await until(() => of(m).length || child.exitCode !== null, () => out);
    assert.equal(of(m).length, 1, out);
    child.kill('SIGKILL');
    await ended;
    const [reservation, ...others] = commentsOn(m, 12);
    assert.match(reservation, /"role":"worker"/);
    assert.deepEqual(others, []);

    // The board as that left it. A title that was changed meanwhile does not hide the agent.
    m.board({ ...b, issues: [issue(12, 'Add the other field', ['task', 'in-progress'], [{ body: reservation, createdAt: ago(1), authorAssociation: 'OWNER' }])] });
    const next = await m.look();
    assert.equal(next.failed, null);
    assert.ok(next.said.actions.includes('done: start #12 Add the other field'), next.said.actions.join('\n'));
    const keys = of(m).map(keyOf);
    assert.equal(keys.length, 2);
    assert.equal(keys[1], keys[0], 'the same name, so T3 Code gives the one that has it');
    assert.equal(new Set(starts(m).map(keyOf)).size, 1);
    const [record, ...more] = commentsOn(m, 12).slice(1);
    assert.match(record, /"ref":"a{32}"/);
    assert.deepEqual(more, []);
  });
});

describe('two projects on one machine', { concurrency: 3 }, () => {
  const records = { 'acme/tools': { runBy: 'program' }, 'acme/zoo': { runBy: 'program' } };
  const boards = { config, issues: [issue(12, 'Add the field', ['task', 'ready'])], prs: [], elsewhere: { 'acme/zoo': { config, issues: [issue(12, 'Feed the lion', ['task', 'ready'])], prs: [] } } };
  const PLACES = { settings: { maxAgents: 1, agentsInSidebar: false } };

  test('that start agents at the same moment, with one free place, start one', async () => {
    for (let i = 0; i < 3; i += 1) {
      const m = machine(boards, records, PLACES);
      const both = await Promise.all(['acme/tools', 'acme/zoo'].map((repo) => m.look({}, repo)));
      assert.deepEqual(both.map((r) => r.failed), [null, null]);
      assert.equal(starts(m).length, 1, JSON.stringify(both.map((r) => r.said.actions)));
      assert.equal(m.count('acme/tools').agents + m.count('acme/zoo').agents, 1);
    }
  });

  test('a start that fails gives its place back, and the other project takes it', async () => {
    const m = machine(boards, records, PLACES);
    const first = await m.look({ FAKE_T3_REFUSES_START: 'no such model' });
    assert.match(first.said.actions.join('\n'), /FAILED: start #12 Add the field: start an agent/);
    assert.equal(m.count('acme/tools').agents, 0);
    assert.deepEqual((await m.look({}, 'acme/zoo')).said.actions, ['done: start #12 Feed the lion']);
  });

  test('a tick that was killed gives back the places it had not begun to fill, and one under way keeps them', async () => {
    const at = new Date().toISOString();
    const running = { agents: 1, at, heartbeatMinutes: 30, workers: 1, reviewers: 0, recent: [{ at, role: 'worker', on: null }], taken: { 'worker:12': { role: 'worker', on: null } } };
    const m = machine(boards, { ...records, 'acme/tools': { runBy: 'program', running } }, PLACES);
    // The lock a tick holds goes with its process.
    const end = await takeTick('acme/tools', { home: m.home });
    assert.deepEqual((await m.look({}, 'acme/zoo')).said.actions, []);
    end();
    assert.deepEqual((await m.look({}, 'acme/zoo')).said.actions, ['done: start #12 Feed the lion']);
  });

  test('the agents of a project whose tick hangs count however long ago that wrote them down, and no more once it is gone', async () => {
    const running = { agents: 1, at: ago(45), heartbeatMinutes: 5, workers: 1, reviewers: 0, recent: [] };
    const m = machine(boards, { ...records, 'acme/tools': { runBy: 'program', running } }, PLACES);
    const end = await takeTick('acme/tools', { home: m.home });
    assert.deepEqual((await m.look({}, 'acme/zoo')).said.actions, []);
    end();
    assert.deepEqual((await m.look({}, 'acme/zoo')).said.actions, ['done: start #12 Feed the lion']);
  });

  test('a tick killed while its first agent starts gives back the place of the second, and the first keeps its own', async () => {
    const two = { ...boards, issues: [issue(12, 'Add the field', ['task', 'ready']), issue(13, 'Add the footer', ['task', 'ready'])] };
    const m = machine(two, records, { settings: { maxAgents: 2, agentsInSidebar: false } });
    // It hangs at the first request for the first task's reservation, so it began nothing with the second.
    const free = join(dir, 'first start goes on');
    const child = m.start({ FAKE_GH_HANGS: 'issues/12/comments', FAKE_HANGS_UNTIL: free }, 'run', '--once', '--repo', 'acme/tools');
    const ended = new Promise((resolve) => child.on('close', resolve));
    const begun = () => existsSync(join(m.home, 'projects', 'acme__tools.json')) && Object.keys(m.count('acme/tools')?.taken ?? {}).join() === 'worker:13';
    await until(() => begun() || child.exitCode !== null, () => 'the first start');
    child.kill('SIGKILL');
    await ended;
    writeFileSync(free, '');
    assert.equal(m.count('acme/tools').agents, 2);
    assert.deepEqual((await m.look({}, 'acme/zoo')).said.actions, ['done: start #12 Feed the lion']);
  });

  test('one whose tick hangs does not keep the other from being looked at, nor from starting its work when that is woken', async () => {
    const calm = { ...boards, elsewhere: { 'acme/zoo': { ...boards.elsewhere['acme/zoo'], issues: [] } } };
    const m = machine(calm, records, { settings: { agentsInSidebar: false } });
    const free = join(dir, 'the tick goes on');
    const child = m.start({ FAKE_T3_HANGS: 'workflow start', FAKE_T3_HANGS_AT: 'Add the field', FAKE_HANGS_UNTIL: free }, 'run');
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => (out += d));
    const ended = new Promise((resolve) => child.on('close', resolve));
    try {
      await until(() => (starts(m).length && /acme\/zoo: next look at/.test(out)) || child.exitCode !== null, () => out);
      m.board(boards);
      assert.equal((await m.run('wake', '--repo', 'acme/zoo')).code, 0);
      await until(() => /acme\/zoo: done: start #12 Feed the lion/.test(m.log()) || child.exitCode !== null, () => out);
      assert.doesNotMatch(m.log(), /acme\/tools: /);
      assert.doesNotMatch(out, /acme\/tools: next look at/);
    } finally {
      child.kill('SIGKILL');
      await ended;
      writeFileSync(free, '');
    }
  });
});

describe('crew run with another machine', { concurrency: 4 }, () => {
  const HOST = { name: 'attic-box', environmentId: LINKED, crew: '/srv/kit/bin/crew.mjs', maxAgents: 9, projects: { 'acme/tools': { projectId: 'proj-9', roles: ['worker', 'reviewer', 'round'] } } };
  const TAG = hostTag(SECRET, LINKED);
  const room = { t3_environment_read: { environmentId: LINKED, machine: { memoryAvailableGb: 900, memoryTotalGb: 999, diskFreeGb: 900 } } };
  const pull = (n, task) => ({ number: n, title: 'x', url: `https://example.test/pr/${n}`, body: `Closes #${task}`, headRefName: `t/${task}-x`, headRefOid: SHA, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: ago(5), closingIssuesReferences: [{ number: task }], comments: [], state: 'OPEN', statusCheckRollup: [] });
  const records = { 'acme/tools': { runBy: 'program' } };
  const inputs = (m) => starts(m).map(inputOf);
  /** Everything it sent to GitHub, which must name neither the machine, nor its id, nor a path on it. */
  const nothingNamed = (m) => {
    const all = m.writes().map((c) => [...c.args, c.input].join(' ')).join('\n');
    assert.ok(all.length > 0);
    for (const secret of ['attic', LINKED, 'proj-9', '/srv/', 'C:\\\\', 'secret']) assert.equal(all.includes(secret), false, `${secret} in ${all}`);
    return all;
  };

  test('its load is read, a worker and a reviewer start there, a manager round stays here, and the board has only the tag', async () => {
    const b = { config: { managerRounds: true, minStock: 0, maxWorkers: 2 }, issues: [issue(12, 'Add the field', ['task', 'ready']), issue(15, 'Add the footer', ['task', 'in-review']), issue(16, 'An idea', ['task', 'draft']), issue(9, 'Rounds', [ROUNDS_LABEL])], prs: [pull(40, 15)] };
    const m = machine(b, records, { hosts: [HOST] });
    const { said, failed } = await m.look({ FAKE_T3_SAYS: JSON.stringify(room) });
    assert.equal(failed, null);
    const [load, ...agents] = inputs(m);
    assert.match(load.brief, /`t3_environment_read` with environmentId "env-1234-secret"/);
    assert.deepEqual(agents.map((a) => [a.title, a.environment, a.project]).sort(), [['#12 Add the field', LINKED, 'proj-9'], ['review #40', LINKED, 'proj-9']]);
    for (const a of agents) assert.match(a.brief, /node "\/srv\/kit\/bin\/crew\.mjs" brief (worker 12|reviewer 40)/);
    const opened = m.t3().filter(([what, verb]) => what === 'thread' && verb === 'start');
    assert.equal(opened.length, 1, said.actions.join('\n'));
    assert.match(opened[0].join(' '), /Manager round/);
    assert.equal(opened[0].join(' ').includes(LINKED), false);
    assert.equal(nothingNamed(m).split(TAG).length - 1, 4, 'a reservation and a record for each of the two');
  });

  test('failures there leave nothing of it on GitHub: a start, a look at a silent worker, a message; the work then starts here', async () => {
    const run = (n) => said('run', { role: 'worker', ref: 'node:x', thread: `t${n}`, host: TAG }, 5000);
    const silent = issue(13, 'Add the header', ['task', 'in-progress'], [run(13)]);
    const back = { ...pull(41, 14), comments: [said('verdict', { result: 'reject', sha: SHA }, 5)], statusCheckRollup: [{ __typename: 'StatusContext', context: 'crew/review', state: 'FAILURE', startedAt: ago(5), createdAt: ago(5) }] };
    const b = { config: { ...config, maxWorkers: 5 }, issues: [issue(12, 'Add the field', ['task', 'ready']), silent, issue(14, 'Add the menu', ['task', 'in-review'], [run(14)])], prs: [back] };
    const why = 'Environment env-1234-secret refused: C:\\\\srv\\\\attic is off';
    const m = machine(b, records, { hosts: [HOST] });
    const { said: told, failed } = await m.look({ FAKE_T3_SAYS: JSON.stringify({ ...room, t3_thread_read: { error: why } }), FAKE_T3_AWAY: why });
    assert.equal(failed, null);
    const all = nothingNamed(m);
    for (const reason of ['Released: could not start an agent', 'Released: the machine of its worker did not answer']) assert.ok(all.includes(reason), all);
    for (const what of ['start #12 .*: start an agent', 'check #13 .*: look at the agent', 'rework #41 .*: send a message']) assert.match(told.actions.join('\n'), new RegExp(`^FAILED: ${what}`, 'm'));
    // Not on the machine that failed: that is left out, and the plan made again.
    for (const title of ['#12 Add the field', '#14 Add the menu']) assert.ok(inputs(m).some((a) => a.title === title && (a.project || a.thread) && !a.environment && !a.thread?.environment), told.actions.join('\n'));
    const { hosts } = JSON.parse((await m.run('host')).out);
    assert.equal(hosts[0].down, true);
  });
});

describe('a hand-in on another machine', { concurrency: 2 }, () => {
  const HOST = { name: 'attic-box', environmentId: LINKED, crew: '/srv/kit/bin/crew.mjs', maxAgents: 9, projects: { 'acme/tools': { projectId: 'proj-9', roles: ['worker', 'reviewer'] } } };
  const away = said('run', { role: 'worker', ref: 'r', thread: 't', host: hostTag(SECRET, LINKED) }, 5);
  const calm = { ...config, heartbeatMinutes: 100_000, workerTimeoutMinutes: 100_000, reviewTimeoutMinutes: 100_000, maxReviewers: 0 };
  const boardOf = (state, ...comments) => ({ config: calm, issues: [issue(20, 'Move it', ['task', 'job', state], [away, ...comments])], prs: [] });
  const records = { 'acme/tools': { runBy: 'program' } };
  const atWork = { FAKE_T3_SAYS: JSON.stringify({ t3_thread_read: { threadId: 't', status: 'running', pendingRequestCount: 0, pendingBackgroundTasks: 0 } }) };

  test('the program that is up asks GitHub, and looks at the project once the report is there', async () => {
    // Its clock runs sixty times as fast as the real one, or this would take the two minutes between two questions.
    const fast = join(dir, 'fast-clock.mjs');
    writeFileSync(fast, `const real = Date.now; const from = ${Date.now()}; Date.now = () => from + (real() - from) * 60;`);
    const m = machine(boardOf('in-progress'), records, { hosts: [HOST] });
    const child = m.start({ ...atWork, NODE_OPTIONS: `--import=${PRELOAD} --import=${pathToFileURL(fast).href}` }, 'run');
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => (out += d));
    const ended = new Promise((resolve) => child.on('close', resolve));
    const questionsAsked = () => m.calls().filter((c) => c.args.some((a) => a.includes('/issues?state=open&sort=updated'))).length;
    try {
      await until(() => questionsAsked() >= 2 || child.exitCode !== null, () => out);
      assert.doesNotMatch(m.log(), /woken|handed in/);
      m.board(boardOf('in-review', { ...said('report', { result: 'done' }, 0), id: 99_999 }));
      await until(() => /acme\/tools: woken/.test(m.log()) || child.exitCode !== null, () => out);
      assert.match(m.log(), /Z acme\/tools: handed in: report on #20\n\S+ acme\/tools: woken\n/);
      assert.equal(starts(m).filter((args) => !args.join(' ').includes('helper: ')).length, 0, 'no agent is started to ask');
    } finally {
      child.kill('SIGKILL');
      await ended;
    }
  });

  test('a look says what to ask from only while an agent is at work there, and a question starts nothing', async () => {
    const m = machine(boardOf('in-progress'), records, { hosts: [HOST] });
    const { said: told, failed } = await m.look(atWork);
    assert.equal(failed, null);
    assert.deepEqual(told.ask.seen.prs, []);
    assert.ok(told.ask.from <= Date.now() && told.ask.seen.comment > 0);
    const [before, t3] = [m.calls().length, m.t3().length];
    const quiet = await m.run('run-ask', '--seen', JSON.stringify(told.ask.seen), '--repo', 'acme/tools');
    assert.deepEqual(JSON.parse(quiet.out), { repo: 'acme/tools', seen: told.ask.seen, handIns: [] });
    assert.deepEqual([m.calls().length - before, m.t3().length - t3, m.signs()], [1, 0, []]);

    const here = machine({ ...boardOf('in-progress'), issues: [issue(20, 'Move it', ['task', 'job', 'in-progress'], [said('run', { role: 'worker', ref: 'r', thread: 't' }, 5)])] }, records, { hosts: [HOST] });
    assert.equal((await here.look()).said.ask, null);
  });

  test('a limit of GitHub that is used up is no failure, and says when asking is of use again', async () => {
    const m = machine({ ...boardOf('in-progress'), refusals: [{ match: 'issues?', stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' }] }, records);
    const seen = { prs: [40], comment: 7, board: 'x' };
    const r = await m.run('run-ask', '--seen', JSON.stringify(seen), '--repo', 'acme/tools');
    const { again, ...rest } = JSON.parse(r.out);
    assert.deepEqual([r.code, rest], [0, { repo: 'acme/tools', seen, handIns: [] }]);
    assert.ok(again > Date.now());
  });
});

describe('an agent that ended', { concurrency: 4 }, () => {
  const records = { 'acme/tools': { runBy: 'program' } };
  const at = 5;
  const worker = (role = 'worker', more = {}) => said('run', { role, ref: 'r12', thread: 't12', ...more }, at);
  const pull = { number: 40, title: 'x', url: 'https://example.test/pr/40', body: 'Closes #12', headRefName: 't/12-x', headRefOid: SHA, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: ago(5), closingIssuesReferences: [{ number: 12 }], comments: [], state: 'OPEN', statusCheckRollup: [] };
  // One place, which the agent holds, and nothing else to do: what is written on #12 is about its end.
  const board = (state, comments, more = {}) => ({ config: { ...config, maxWorkers: 1 }, issues: [issue(12, 'Add the field', ['task', state], comments), issue(45, 'Mend the audit', ['task', 'blocked'])], prs: [], ...more });
  const ended = (...texts) => ({ FAKE_LIVE: '1', FAKE_T3_ENDED: JSON.stringify({ t12: texts }) });
  const on12 = (m) => m.writes().filter((c) => c.args.some((a) => /\/issues\/12\//.test(a)) || (c.args[1] === 'edit' && c.args[2] === '12'));

  test('a worker without a pull request that ended as blocked: the task is blocked with its words, once', async () => {
    const m = machine(board('in-progress', [worker()]), records);
    const words = ended('Working.', 'The brief asks for a file that is not there.\n\nRESULT: blocked=The brief names lib/none.mjs, which does not exist.');
    const { said: told, failed } = await m.look(words);
    assert.equal(failed, null);
    const comments = commentsOn(m, 12);
    assert.equal(comments.length, 1);
    assert.match(comments[0], /^Blocked: The brief names lib\/none\.mjs, which does not exist\. <!-- crew:release \{.*"blocked":true/);
    assert.ok(told.actions.includes('done: check #12 Add the field'), told.actions.join('\n'));
    // The next tick finds it blocked, and writes nothing more.
    const before = on12(m).length;
    assert.equal((await m.look(words)).failed, null);
    assert.equal(on12(m).length, before);
    assert.equal(starts(m).length, 0);
  });

  test('a rework that ended as blocked goes to crew wait, with what its reason names', async () => {
    const m = machine(board('in-progress', [worker('rework', { sha: SHA, reason: 'checks' })], { prs: [pull] }), records);
    assert.equal((await m.look(ended('RESULT: blocked=The audit fails on main too, and #45 mends it.'))).failed, null);
    const [comment, ...others] = commentsOn(m, 12);
    assert.match(comment, /^Waiting for #45: The audit fails on main too, and #45 mends it\./);
    assert.match(comment, /<!-- crew:wait \{.*"on":\[45\],"pr":40/);
    assert.deepEqual(others, []);
    assert.equal(starts(m).length, 0);
  });

  test('a worker that gave its place back itself causes no second write', async () => {
    const m = machine(board('in-progress', [worker('rework', { sha: SHA, reason: 'checks' })], { prs: [pull] }), records);
    const env = ended('RESULT: blocked=#45 has to land first.');
    const byWorker = m.start(env, 'wait', '12', '--on', '45', '--reason', '#45 has to land first.', '--repo', 'acme/tools');
    assert.equal(await new Promise((resolve) => byWorker.on('close', resolve)), 0);
    const before = on12(m).length;
    assert.ok(before > 0);
    assert.equal((await m.look(env)).failed, null);
    assert.equal(on12(m).length, before);
  });

  test('one that ended without a word frees its place at the next round, long before its time limit, and another starts', async () => {
    const m = machine(board('in-progress', [worker()]), records);
    const { said: told, failed } = await m.look(ended('I think I am done here.'));
    assert.equal(failed, null);
    const [released, reserved] = commentsOn(m, 12);
    assert.match(released, /^Released: the worker stopped without a pull request /);
    assert.match(reserved, /^Reserved for a worker/);
    assert.equal(starts(m).length, 1, told.actions.join('\n'));
  });

  test('an agent stands in the sidebar in the group of its project, and leaves it once it ended and the board has its work', async () => {
    const m = machine({ config, issues: [issue(12, 'Add the field', ['task', 'ready'])], prs: [] }, records);
    assert.equal((await m.look()).failed, null);
    const [open] = opens(m).map(inputOf);
    assert.match(open.brief, /"title":"#12 Add the field · tools"/);
    assert.deepEqual(starts(m).map((args) => inputOf(args).thread), [{ threadId: 'opened-idle' }]);
    const group = JSON.parse(/"group":(\{[^}]*\})/.exec(open.brief)[1]);
    assert.equal(group.name, 'tools');
    // #12 is still at work by the board; `t9` handed in, `t8` goes on, and `t7` is no agent of crew's.
    m.board(board('in-progress', [worker()]));
    const thread = (threadId, status, more = {}) => ({ threadId, status, settled: false, pinned: false, pendingBackgroundTasks: [], updatedAt: ago(20), group, ...more });
    const listed = JSON.stringify([thread('t12', 'completed'), thread('t9', 'completed'), thread('t8', 'running'), thread('t7', 'completed', { group: undefined })]);
    assert.equal((await m.look({ FAKE_LIVE: '1', FAKE_T3_LISTED: listed })).failed, null);
    assert.deepEqual(m.t3().filter((args) => args[1] === 'settle').map((args) => args[2]), ['t9']);
  });

  // ---- the one chat with a project's open questions

  const recommends = (undo = 'Yes: change it back.') => `## The situation\n\nIt needs a word.\n\n## Options\n\n1. **Theme**: a word.\n2. **Look**: another.\n\n## Recommended\n\nOption 1, because people expect it.\n\n## Can it be undone\n\n${undo}\n`;
  const ask = (number, title = `Which word for ${number}?`, body = recommends()) => ({ ...issue(number, title, ['needs-owner']), body });
  const TITLE = 'Questions for you · tools';
  const listed = (...rows) => JSON.stringify(rows.map(([threadId, more]) => ({ threadId, title: TITLE, status: 'completed', settled: false, pinned: false, createdAt: ago(60), updatedAt: ago(20), ...more })));
  const live = { FAKE_LIVE: '1' };
  const chatCalls = (m) => m.t3().filter(([what, verb]) => what === 'thread' && ['start', 'send'].includes(verb)).map((args) => (args[1] === 'send' ? ['send', args[2]] : ['start']));
  const chatOf = (m, n) => readMarkers(m.now().issues.find((i) => i.number === n).comments, 'asked').at(-1)?.thread;
  const addTo = (m, ...more) => { const b = m.now(); b.issues.push(...more); m.board(b); };
  const crewLive = (m, ...args) => m.with(live, ...args, '--repo', 'acme/tools');
  /** What the agent in the chat reads when it gets the message: the numbers in the brief, in its two groups. */
  const listIn = async (m) => {
    const { out, err } = await crewLive(m, 'brief', 'inbox');
    const [yes, own = ''] = out.slice(out.indexOf('A yes to the rec')).split('These need an answer');
    return [yes, own.split('\n3. ')[0]].map((t) => [...t.split('\n3. ')[0].matchAll(/^#(\d+) /gm)].map((x) => Number(x[1])).sort()).concat(err ? [err] : []);
  };

  test('three questions that come up at three looks end in one chat, whose last message lists all three', async () => {
    const m = machine({ config, issues: [ask(5)], prs: [] }, records);
    assert.equal((await m.look(live)).failed, null);
    for (const n of [6, 7]) {
      addTo(m, ask(n));
      assert.equal((await m.look({ ...live, FAKE_T3_LISTED: listed(['opened']) })).failed, null);
    }
    assert.deepEqual(chatCalls(m), [['start'], ['send', 'opened'], ['send', 'opened']]);
    assert.deepEqual([5, 6, 7].map((n) => chatOf(m, n)), ['opened', 'opened', 'opened']);
    const last = m.t3Inputs().at(-1);
    for (const n of [5, 6, 7]) assert.match(last, new RegExp(`#${n}\\b`));
    assert.match(last, /brief inbox/);
    assert.deepEqual(await listIn(m), [[5, 6, 7], []]);
  });

  test('with the chat settled in between, the next question opens a new one with every open question, and the old one is over', async () => {
    const m = machine({ config, issues: [ask(5), ask(6)], prs: [] }, records);
    await m.look(live);
    addTo(m, ask(7));
    const r = await m.look({ ...live, FAKE_T3_LISTED: listed(['opened', { settled: true }]), FAKE_T3_OPENS: 'second' });
    assert.equal(r.failed, null);
    assert.deepEqual(chatCalls(m), [['start'], ['start']]);
    for (const n of [5, 6, 7]) assert.match(m.t3Inputs().at(-1), new RegExp(`#${n}\\b`));
    assert.deepEqual([5, 6, 7].map((n) => chatOf(m, n)), ['second', 'second', 'second']);
    // Other chats of that name have nothing open any more: they leave the sidebar, but for a pinned one and one at work.
    await m.look({ ...live, FAKE_T3_LISTED: listed(['second'], ['old'], ['kept', { pinned: true }], ['busy', { status: 'running' }], ['other', { title: 'Something else' }]) });
    assert.deepEqual(m.t3().filter((args) => args[1] === 'settle').map((args) => args[2]), ['old']);
    // And the one chat too, once all is answered.
    for (const n of [5, 6, 7]) assert.equal((await crewLive(m, 'answer', String(n), '--text', 'Look.')).code, 0);
    await m.look({ ...live, FAKE_T3_LISTED: listed(['second'], ['old', { settled: true }]) });
    assert.deepEqual(m.t3().filter((args) => args[1] === 'settle').map((args) => args[2]), ['old', 'second']);
  });

  test('a chat that cannot be reached loses no question: it is asked again at the next look', async () => {
    const m = machine({ config, issues: [ask(5)], prs: [] }, records);
    await m.look({ ...live, FAKE_T3_LISTED: listed(['asks', { waitingForInput: true }]) });
    assert.deepEqual([chatCalls(m), chatOf(m, 5)], [[], undefined]);
    await m.look({ ...live, FAKE_T3_LISTED: listed(['asks', { status: 'running' }]) });
    assert.deepEqual([chatCalls(m), chatOf(m, 5)], [[['send', 'asks']], 'asks']);
  });

  test('"yes to all" records an answer only for the questions of the first group', async () => {
    const m = machine({ config, issues: [ask(5), ask(6, 'Which size?'), ask(7, 'Which colour?', recommends('No.')), ask(8, 'Which font?', recommends().replace('Option 1, because people expect it.', 'None: it is your taste.')), ask(9, 'Shall we deploy it?')], prs: [] }, records);
    await m.look(live);
    assert.deepEqual(await listIn(m), [[5, 6], [7, 8, 9]]);
    addTo(m, ask(10));
    const r = await crewLive(m, 'answer', '5', '6', '7', '8', '9', '10', '--recommended');
    assert.equal(r.code, 0, r.err);
    const { recorded, left } = JSON.parse(r.out);
    assert.deepEqual(recorded.map((x) => [x.question, x.option]), [[5, 'Option 1, because people expect it.'], [6, 'Option 1, because people expect it.']]);
    const why = Object.fromEntries(left.map((x) => [x.question, x.why]));
    assert.match(why[7], /does not say that its recommended option can be undone/);
    assert.match(why[8], /does not recommend one of its options/);
    assert.match(why[9], /publishing or deploying/);
    assert.match(why[10], /does not say that the owner was shown it/);
    const state = m.now().issues.map((i) => [i.number, i.state, readMarkers(i.comments, 'answer').length]);
    assert.deepEqual(state, [[5, 'CLOSED', 1], [6, 'CLOSED', 1], [7, 'OPEN', 0], [8, 'OPEN', 0], [9, 'OPEN', 0], [10, 'OPEN', 0]]);
  });

  test('two looks at the same moment do not open two chats, whatever questions each has', async () => {
    await Promise.all([1, 2].map(async () => {
      const m = machine({ config, issues: [ask(5), ask(6)], prs: [] }, records);
      // What each does before it may open or write in the chat, one with #5 and one with #6, as two machines would.
      const both = await Promise.all([crewLive(m, 'asked', '5'), crewLive(m, 'asked', '6')]);
      assert.deepEqual(both.map((r) => r.code).sort(), [0, 1], both.map((r) => r.err).join('\n'));
      const won = both[0].code === 0 ? 5 : 6;
      assert.match(both.find((r) => r.code).err, /Someone else has the chat with open questions/);
      // A look meanwhile opens none either.
      await m.look(live);
      assert.deepEqual(chatCalls(m), []);
      assert.equal((await crewLive(m, 'asked', String(won), '--thread', 'opened')).code, 0);
      await m.look({ ...live, FAKE_T3_LISTED: listed(['opened']) });
      assert.deepEqual([chatCalls(m), chatOf(m, 5), chatOf(m, 6)], [[['send', 'opened']], 'opened', 'opened']);
    }));
  });

  test('switched off, an agent starts out of the sidebar, and a value that is neither says so before anything is reserved', async () => {
    const b = { config, issues: [issue(12, 'Add the field', ['task', 'ready'])], prs: [] };
    const m = machine(b, records, { settings: { agentsInSidebar: false } });
    assert.equal((await m.look()).failed, null);
    assert.deepEqual([opens(m).length, starts(m).map((args) => inputOf(args).base)], [0, ['main']]);
    const wrong = machine(b, records, { settings: { agentsInSidebar: 'no' } });
    assert.match(String((await wrong.look()).failed), /machine\.agentsInSidebar in .* must be true or false/);
    assert.deepEqual(wrong.writes(), []);
  });

  test('one that is at work is only looked at', async () => {
    const m = machine(board('in-progress', [worker()]), records);
    const { said: told, failed } = await m.look({ FAKE_LIVE: '1' });
    assert.equal(failed, null);
    assert.deepEqual([on12(m), told.actions], [[], []]);
    assert.deepEqual(m.t3().filter((args) => args[0] === 'thread' && args[1] === 'show').map((args) => args[2]), ['t12']);
  });
});

describe('a check of an agent that is still at work', { concurrency: 4 }, () => {
  const records = { 'acme/tools': { runBy: 'program' } };
  const LATE = 5000;
  const boardOf = (labels, ...comments) => ({ config: { ...config, maxWorkers: 1 }, issues: [issue(12, 'Add the field', ['task', ...labels], comments)], prs: [] });
  const recorded = (m) => commentsOn(m, 12).map((body) => readMarkers([{ body, createdAt: ago(0), authorAssociation: 'OWNER' }], 'run')[0]);
  const shown = (m) => m.t3().filter(([what, verb]) => what === 'thread' && verb === 'show').map((args) => args[2]);

  test('its record is written anew with its thread, and all else it said, so the next look finds it', async () => {
    // As an engine thread records one: its id is of a kind only that thread can look up. #13, done with it, is closed by now.
    const m = machine(boardOf(['in-progress'], said('run', { role: 'worker', ref: 'node:x', thread: 't12', also: [13] }, LATE)), records);
    const { said: told, failed } = await m.look({ FAKE_LIVE: '1' });
    assert.equal(failed, null);
    assert.ok(told.actions.includes('done: check #12 Add the field'), told.actions.join('\n'));
    const [{ at, ...record }, ...more] = recorded(m);
    assert.deepEqual([record, more], [{ role: 'worker', ref: 'node:x', thread: 't12', also: [13], again: true }, []]);
    assert.ok(Date.parse(at) > Date.parse(ago(LATE / 2)));
    // Its clock was restarted, so it is looked at as one at work, at the end of a tick, once it is two minutes old.
    m.board(boardOf(['in-progress'], said('run', { role: 'worker', ref: 'node:x', thread: 't12' }, LATE), said('run', record, 5)));
    const before = shown(m).length;
    const next = await m.look({ FAKE_LIVE: '1' });
    assert.deepEqual([next.failed, next.said.actions], [null, []]);
    assert.deepEqual(shown(m).slice(before), ['t12']);
  });

  test('the rework of a job stays a rework, with its reason', async () => {
    const m = machine(boardOf(['job', 'in-progress'], said('run', { role: 'worker', ref: 'r12', thread: 't12' }, LATE + 9), said('run', { role: 'rework', reason: 'review', ref: 'r12', thread: 't12' }, LATE)), records);
    assert.equal((await m.look({ FAKE_LIVE: '1' })).failed, null);
    const [{ at: _, ...record }] = recorded(m);
    assert.deepEqual(record, { role: 'rework', reason: 'review', ref: 'r12', thread: 't12', again: true });
  });

  test('one whose record lost its thread is found by the record before it, and looked at', async () => {
    const m = machine(boardOf(['in-progress'], said('run', { role: 'worker', ref: 'node:x', thread: 't12' }, 90), said('run', { role: 'worker', ref: 'node:x' }, 5)), records);
    const { said: told, failed } = await m.look({ FAKE_LIVE: '1' });
    assert.deepEqual([failed, told.actions, shown(m)], [null, [], ['t12']]);
    // Another agent's thread is not its own: that would be asked how someone else is doing.
    const other = machine(boardOf(['in-progress'], said('run', { role: 'worker', ref: 'node:y', thread: 't-other' }, 90), said('run', { role: 'worker', ref: 'node:x' }, 5)), records);
    const second = await other.look({ FAKE_LIVE: '1' });
    assert.deepEqual(shown(other), []);
    assert.match(second.said.actions.join('\n'), /Neither a thread nor a run of this agent is recorded/);
  });
});

describe('crew cleanup', () => {
  test('a round ends, and the next one starts an agent, while a cleanup of the project hangs', async () => {
    const b = { config, issues: [], prs: [] };
    const m = machine(b, { 'acme/tools': { runBy: 'program' } });
    const [seen, go] = ['cleanups.txt', 'cleanup goes on'].map((f) => join(dir, f));
    const hold = { CLEANUPS: seen, CLEANUP_HELD_UNTIL: go, NODE_OPTIONS: `--import=${PRELOAD} --import=${new URL('../testing/hold-cleanup.mjs', import.meta.url).href}` };
    const cleanups = () => (existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n') : []);
    try {
      const first = await m.look(hold);
      assert.deepEqual([first.failed, first.said.actions], [null, []]);
      await until(() => cleanups().length, () => 'the cleanup to begin');
      m.board({ ...b, issues: [issue(12, 'Add the field', ['task', 'ready'])] });
      const second = await m.look(hold);
      assert.deepEqual([second.failed, second.said.actions], [null, ['done: start #12 Add the field']]);
      assert.equal(starts(m).length, 1);
      assert.deepEqual(cleanups(), ['begin acme/tools'], 'the first still hangs, and no second runs beside it');
    } finally {
      writeFileSync(go, '');
    }
    // The second round asked for one too, which was not lost.
    await until(() => cleanups().length === 4, () => cleanups().join());
    assert.deepEqual(cleanups(), ['begin', 'end', 'begin', 'end'].map((what) => `${what} acme/tools`));
  });

  test('a fetch that git refuses once because the ref is locked is tried again, and the cleanup goes on', async () => {
    const m = machine({ config, issues: [], prs: [] }, {});
    const git = (...args) => execFileSync('git', args, { cwd: m.cwd, encoding: 'utf8' }).trim();
    // The branch moved on at the origin, so that the fetch has a ref to write, which another process holds.
    git('push', '-q', 'origin', 'HEAD:main');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    const lock = join(m.cwd, '.git', 'refs', 'remotes', 'origin', 'main.lock');
    mkdirSync(join(lock, '..'), { recursive: true });
    writeFileSync(lock, '');
    const trace = join(dir, 'fetches.txt');
    const child = m.start({ GIT_TRACE2_EVENT: trace.replace(/\\/g, '/') }, 'cleanup', '--repo', 'acme/tools');
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => (out += d));
    const ended = new Promise((resolve) => child.on('close', resolve));
    const fetches = () => (existsSync(trace) ? readFileSync(trace, 'utf8') : '').split('\n').filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    }).filter((e) => e.event === 'start' && e.argv.includes('fetch') && !e.sid.includes('/'));
    const refused = () => existsSync(trace) && /"event":"exit"[^\n]*"code":1[,}]/.test(readFileSync(trace, 'utf8'));
    await until(() => refused() || child.exitCode !== null, () => out);
    rmSync(lock, { force: true });
    assert.equal(await ended, 0, out);
    assert.deepEqual(JSON.parse(out).removed, []);
    assert.equal(fetches().length, 2, 'refused once, then done');
    assert.equal(git('rev-parse', 'refs/remotes/origin/main'), git('rev-parse', 'HEAD'));

    // Any other refusal is reported, and not tried again.
    git('remote', 'set-url', 'origin', join(dir, 'nowhere.git'));
    const other = await m.run('cleanup', '--repo', 'acme/tools');
    assert.equal(other.code, 1);
    assert.match(other.err, /nowhere\.git/);
  });
});

describe('a hand-in', { concurrency: 4 }, () => {
  const pull = { number: 40, title: 'x', url: 'https://example.test/pr/40', body: 'Closes #15', headRefName: 't/15-x', headRefOid: SHA, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: ago(5), closingIssuesReferences: [{ number: 15 }], comments: [], state: 'OPEN', statusCheckRollup: [] };
  const jobReviewed = [said('report', { result: 'done' }, 9)];
  const b = { config, issues: [issue(12, 'Add the field', ['task', 'in-progress']), issue(15, 'Add the footer', ['task', 'in-review']), issue(20, 'Move it', ['task', 'job', 'in-progress']), issue(21, 'Copy it', ['task', 'job', 'in-review'], jobReviewed), issue(9, 'Rounds', [ROUNDS_LABEL], [said('round', { reserved: true }, 9)])], prs: [pull] };
  const handIns = {
    'a pull request': ['submit', '12', '--title', 'Add the field', '--text', 'Done.'],
    'a verdict': ['verdict', '40', '--sha', SHA, '--approve', '--text', 'Fine.'],
    'a report': ['report', '20', '--result', 'done', '--text', 'Moved.'],
    'a verdict on a report': ['verdict', '--job', '21', '--approve', '--text', 'Fine.'],
    'a manager round that is done': ['round', 'done', '--note', 'Nothing to do.'],
    'the result of the after-merge steps': ['after-merge', 'done', '--sha', SHA, '--result', 'ok'],
  };
  /** What it wrote on GitHub, without the times and commits that differ from one run to the next. */
  const wrote = (m) => m.writes().map((c) => [...c.args, c.input].join(' ').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'then').replace(/"sha":"\w+"/g, 'sha'));
  for (const [what, args] of Object.entries(handIns)) {
    test(`${what} wakes the program where that runs the project, and does what it did where the engine thread does`, async () => {
      const [program, thread] = [machine(b, { 'acme/tools': { runBy: 'program' } }), machine(b, { 'acme/tools': { thread: 'thread-1' } })];
      const [one, other] = await Promise.all([program, thread].map((m) => m.run(...args, '--repo', 'acme/tools')));
      assert.equal(one.code, 0, one.err);
      assert.equal(other.code, 0, other.err);
      assert.deepEqual([program.signs(), thread.signs()], [['acme__tools'], []]);
      assert.deepEqual(Object.keys(JSON.parse(one.out)), Object.keys(JSON.parse(other.out)));
      assert.ok(wrote(thread).length > 0);
      assert.deepEqual(wrote(program), wrote(thread));
      assert.deepEqual([program.t3(), thread.t3()], [[], []]);
    });
  }
});
