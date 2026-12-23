// Who runs a project on a machine, the engine thread or the program: `crew engine --run-by` sets it, `crew next` gives
// actions only to the one that does and has the other change nothing. The rule and its words alone first, then the real
// command against a made-up GitHub (testing/fake-github.mjs). Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-run-by-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
process.env.CREW_HOME = join(dir, 'home');

const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { KIT, scheduleStep } = await import('../lib/briefs.mjs');
const { MAIN } = await import('../lib/load.mjs');
const { marker } = await import('../lib/model.mjs');
const { runnerOf, standAside } = await import('../lib/plan.mjs');
const { loadSteps } = await import('../lib/run.mjs');
const { isWrite } = await import('../lib/writes.mjs');

// ---- the rule and its words ----------------------------------------------------------------------------------------

test('the thread runs a project unless the program was set', () => {
  assert.deepEqual([undefined, {}, { runBy: 'thread' }, { runBy: 'program' }].map(runnerOf), ['thread', 'thread', 'thread', 'program']);
});

test('only the one that runs the project gets a plan; anyone who does not say it is the program is the thread', () => {
  for (const as of [undefined, true, 'thread', 'Program', 'someone']) {
    assert.equal(standAside({ runBy: 'thread', as }), null);
    const aside = standAside({ runBy: 'program', as });
    assert.deepEqual([aside.actions, aside.heartbeat], [[], 'pause']);
    assert.match(aside.notes[0], /^The program runs this project/);
  }
  assert.equal(standAside({ runBy: 'program', as: 'program' }), null);
  const aside = standAside({ runBy: 'thread', as: 'program' });
  assert.deepEqual(aside.actions, []);
  assert.match(aside.notes[0], /^The engine thread runs this project/);
  // The schedule is the thread's, which goes on.
  assert.equal('heartbeat' in aside, false);
});

test('without an engine on this machine the step says what to do instead of naming an id', () => {
  assert.match(scheduleStep('acme/tools', 'program'), /knows no schedule.*"crew tick · tools", pause it/);
  assert.match(scheduleStep('acme/tools', 'thread'), /knows no engine thread, so nobody runs this project yet.*crew role setup/);
  assert.match(scheduleStep('acme/tools', 'thread', { thread: 't' }), /knows no schedule/);
  for (const runBy of ['program', 'thread']) assert.doesNotMatch(scheduleStep('acme/tools', runBy), /null|undefined/);
});

// ---- the command ---------------------------------------------------------------------------------------------------

const HEAD = 'f'.repeat(40);
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const said = (body, minutes) => ({ body, createdAt: ago(minutes), authorAssociation: 'OWNER' });
const issue = (number, title, labels, comments = []) => ({ number, title, url: `https://example.test/${number}`, createdAt: ago(300), updatedAt: ago(5), author: { __typename: 'User', login: 'acme' }, state: 'OPEN', labels, body: '## Goal\n\nSomething small.\n', comments });
const run = (minutes, data) => said(`x ${marker('run', { ...data, at: ago(minutes) })}`, minutes);

// One task to start, one worker that has gone silent, one that has new directions, and a review under way. The agents
// were started by whoever ran the project before.
const board = {
  config: { managerRounds: false, maxWorkers: 3 },
  issues: [
    issue(12, 'Add the field', ['task', 'ready']),
    issue(13, 'Add the footer', ['task', 'in-progress'], [run(200, { role: 'worker', ref: 'agent-13', thread: 'thread-13' })]),
    issue(14, 'Add the header', ['task', 'in-progress'], [run(20, { role: 'worker', ref: 'agent-14', thread: 'thread-14' }), said(`**New directions from the manager:**\n\nBlue.\n\n${marker('steer', { at: ago(5) })}`, 5)]),
    issue(15, 'Add the menu', ['task', 'in-review']),
  ],
  prs: [{ number: 40, title: 'Add the menu', url: 'https://example.test/pr/40', body: 'Closes #15', headRefName: 't/15-x', headRefOid: HEAD, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: ago(5), closingIssuesReferences: [{ number: 15 }], comments: [run(10, { role: 'reviewer', ref: 'agent-40', thread: 'thread-40', sha: HEAD })], state: 'OPEN', statusCheckRollup: [{ __typename: 'StatusContext', context: 'crew/review', state: 'PENDING', createdAt: ago(10), creator: { __typename: 'User', login: 'acme' } }] }],
};

const folder = join(dir, 'a project');
mkdirSync(folder);
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/tools.git']]) execFileSync('git', args, { cwd: folder });

// Signing in as crew's own App asks GitHub for a token, which is a writing request too: each one is logged.
const keyFile = join(dir, 'app-key.pem');
writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey);
const signIn = join(dir, 'sign-in.mjs');
writeFileSync(signIn, `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url) => {
  appendFileSync(process.env.FAKE_SIGNED, url + '\\n');
  return { ok: true, status: 201, json: async () => ({ token: 'ghs_madeup' }) };
};
`);
const workerKey = join(dir, 'worker-key.txt');
writeFileSync(workerKey, 'github_pat_madeup0123456789ABCDEF');
const APP = { slug: 'acme-crew', id: 42, keyFile, projects: { 'acme/tools': { installation: 7 } } };

let machines = 0;
/** A machine whose record of the project is `record`, with a GitHub Project and, with `app`, crew's own App and a key for its workers. */
function machine(record = null, { app = false } = {}) {
  const name = `machine ${(machines += 1)}`;
  const home = join(dir, name);
  mkdirSync(join(home, 'projects'), { recursive: true });
  writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: { project: { owner: 'acme', number: 1 }, ...(app ? { app: APP, workerKeys: { 'acme/tools': workerKey } } : {}) } }));
  const file = join(home, 'projects', 'acme__tools.json');
  if (record) writeFileSync(file, JSON.stringify(record));
  const boardFile = join(dir, `${name}.json`);
  writeFileSync(boardFile, JSON.stringify(board));
  const [log, signed] = [join(dir, `${name}.log`), join(dir, `${name}.signed`)];
  const { GH_TOKEN: _own, GITHUB_TOKEN: _too, ...clean } = process.env;
  const env = { ...clean, CREW_HOME: home, FAKE_BOARD: boardFile, FAKE_LOG: log, FAKE_SIGNED: signed };
  const args = ['--import', PRELOAD, ...(app ? ['--import', pathToFileURL(signIn).href] : []), `${KIT}/bin/crew.mjs`];
  const crew = (...words) => new Promise((resolve) => execFile(process.execPath, [...args, ...words], { cwd: folder, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })));
  const json = async (...words) => {
    const r = await crew(...words);
    assert.equal(r.code, 0, r.err);
    return JSON.parse(r.out);
  };
  return { home, crew, json, calls: () => logged(log), signed: () => (existsSync(signed) ? readFileSync(signed, 'utf8').trim().split('\n') : []), record: () => JSON.parse(readFileSync(file, 'utf8')) };
}

/** Every file under a folder with its content. */
const contents = (root) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath ?? e.path, e.name)).sort().map((p) => [p, readFileSync(p, 'utf8')]);
const does = (p) => p.actions.map((a) => `${a.do} #${a.pr ?? a.issue}`).sort();
const PLANNED = ['check #13', 'start #12', 'steer #14'];
const ENGINE = { thread: 'thread-1', schedule: 'schedule-1' };
// What the engine passes on of a machine's load is kept in the machine's folder too, by the one that runs the project.
const LOAD = JSON.stringify({ [MAIN]: { memoryAvailableGb: 20, memoryTotalGb: 64 } });
const COUNT = { agents: 7, at: ago(1), heartbeatMinutes: 30 };

describe('who runs a project, end to end', { concurrency: 3 }, () => {
  test('with nothing set the thread gets the actions, as always, and the program none', async () => {
    const [m, other] = [machine(ENGINE), machine(ENGINE)];
    const p = await m.json('next');
    assert.deepEqual(does(p), PLANNED);
    assert.deepEqual([p.engine.thread, p.engine.schedule, p.heartbeat], ['thread-1', 'schedule-1', 'run']);
    assert.equal(p.notes.some((n) => /runs this project/.test(n)), false);
    assert.equal(m.record().running.agents, 4);

    const aside = await other.json('next', '--as', 'program');
    assert.deepEqual(aside.actions, []);
    assert.match(aside.notes[0], /^The engine thread runs this project/);
  });

  test('with the program set it gets the actions, and the thread none; and the other way round', async () => {
    const m = machine(ENGINE);
    await m.json('engine', '--run-by', 'program');
    const thread = await m.json('next');
    assert.deepEqual([thread.actions, thread.heartbeat, thread.engine.runBy, thread.engine.schedule], [[], 'pause', 'program', 'schedule-1']);
    assert.match(thread.notes[0], /^The program runs this project/);
    assert.deepEqual(does(await m.json('next', '--as', 'program')), PLANNED);

    await m.json('engine', '--run-by', 'thread');
    assert.deepEqual((await m.json('next', '--as', 'program')).actions, []);
    assert.deepEqual(does(await m.json('next')), PLANNED);
  });

  test('the one that does not run the project asks GitHub to change nothing and leaves the machine\'s folder as it was', async () => {
    for (const [runBy, args] of [['program', ['next']], ['program', ['next', '--load', LOAD]], ['thread', ['next', '--as', 'program']], ['thread', ['next', '--as', 'program', '--load', LOAD]]]) {
      const m = machine({ ...ENGINE, runBy, running: COUNT }, { app: true });
      const before = contents(m.home);
      assert.deepEqual((await m.json(...args)).actions, []);
      assert.deepEqual(m.calls().filter((c) => isWrite(c.args, c.input)), []);
      assert.deepEqual(m.signed(), []);
      assert.deepEqual(m.record().running, COUNT);
      assert.deepEqual(contents(m.home), before);
    }
    // The one that runs it does write, on the same board: its sign of life, as the App, and its count.
    const m = machine({ ...ENGINE, runBy: 'program', running: COUNT }, { app: true });
    await m.json('next', '--as', 'program', '--load', LOAD);
    assert.ok(existsSync(join(m.home, 'load.json')));
    assert.ok(m.calls().some((c) => isWrite(c.args, c.input)));
    assert.equal(m.signed().length, 1);
    assert.equal(m.record().running.agents, 4);
  });

  test('with as-worker the workers\' key is used, and the App\'s token is never asked for beside it', async () => {
    const m = machine(ENGINE, { app: true });
    assert.deepEqual(does(await m.json('as-worker', 'next')), PLANNED);
    assert.deepEqual(m.signed(), []);
    assert.deepEqual([...new Set(m.calls().map((c) => c.as))], ['worker']);
  });

  test('agents started before a switch are followed and counted by the one that took over', async () => {
    for (const [runBy, args] of [['program', ['next', '--as', 'program']], ['thread', ['next']]]) {
      const m = machine({ ...ENGINE, runBy: runBy === 'program' ? 'thread' : 'program', running: COUNT });
      await m.json('engine', '--run-by', runBy);
      const p = await m.json(...args);
      const action = (name) => p.actions.find((a) => a.do === name);
      // The silent worker is looked at and the other one steered, by what the board says of each; neither starts again.
      assert.deepEqual([action('check').issue, action('check').ref], [13, 'agent-13']);
      assert.deepEqual([action('steer').issue, action('steer').thread], [14, 'thread-14']);
      assert.deepEqual(p.actions.filter((a) => a.do === 'start').map((a) => a.issue), [12]);
      assert.equal(p.actions.some((a) => a.do === 'review'), false);
      // Two workers and a reviewer run already; with the one it starts, that is the count other projects see.
      assert.deepEqual([p.running.workers, p.running.reviewers, p.running.agents], [2, 1, 3]);
      assert.equal(m.record().running.agents, 4);
    }
  });

  test('crew run --dry-run prints its plan whoever runs the project, and asks as the program', async () => {
    const printed = [];
    for (const record of [ENGINE, { ...ENGINE, runBy: 'thread' }, { ...ENGINE, runBy: 'program' }]) {
      const r = await machine(record).crew('run', '--dry-run', '--once');
      assert.equal(r.code, 0, r.err);
      printed.push([...r.out.matchAll(/^\d+\. ([\w-]+ #\d+)/gm)].map((x) => x[1]).sort());
      assert.match(r.out, /^- crew next --as program$/m);
    }
    assert.deepEqual(printed, [PLANNED, PLANNED, PLANNED]);
    // Also when it asks again with the load of the machines: without its name it would get no actions there.
    assert.deepEqual(loadSteps([{ host: MAIN }]).at(-1).crew.slice(0, 4), ['next', '--as', 'program', '--load']);
  });

  test('switching prints what must happen to the schedule, in both directions; showing it changes nothing', async () => {
    const m = machine(ENGINE);
    const shown = await m.json('engine');
    assert.deepEqual([shown.runBy, shown.next], ['thread', undefined]);

    const program = await m.json('engine', '--run-by', 'program');
    assert.equal(program.runBy, 'program');
    assert.match(program.next, /^Pause the engine's schedule in T3 Code.*schedule_task\(\{ scheduledTaskId: "schedule-1", enabled: false \}\)/);
    assert.equal((await m.json('engine')).runBy, 'program');

    const thread = await m.json('engine', '--run-by', 'thread');
    assert.equal(thread.runBy, 'thread');
    assert.match(thread.next, /^Start the engine's schedule in T3 Code again.*schedule_task\(\{ scheduledTaskId: "schedule-1", enabled: true \}\)/);
    assert.deepEqual([m.record().thread, m.record().schedule], ['thread-1', 'schedule-1']);
  });

  test('another value is refused and changes nothing', async () => {
    const m = machine({ ...ENGINE, runBy: 'program' });
    for (const words of [['--run-by', 'both'], ['--run-by']]) {
      const r = await m.crew('engine', ...words);
      assert.equal(r.code, 1);
      assert.match(r.err, /--run-by takes thread or program/);
    }
    assert.equal(m.record().runBy, 'program');
  });

  test('crew board, crew where and crew doctor say who runs the project', async () => {
    const [thread, program] = [machine(ENGINE), machine({ runBy: 'program' })];
    assert.match((await thread.crew('board')).out, /Run by the engine thread: thread-1/);
    assert.match((await program.crew('board')).out, /Run by the program on this machine/);
    for (const [m, runBy] of [[thread, 'thread'], [program, 'program']]) {
      assert.equal((await m.json('board', '--json')).engine.runBy, runBy);
      assert.deepEqual((await m.json('where')).runBy, { 'acme/tools': runBy });
      assert.equal((await m.json('doctor')).engine.runBy, runBy);
    }
  });

  test('the README and crew help describe the setting', async () => {
    const help = (await machine().crew('help')).out;
    assert.match(help, /engine --run-by thread\|program/);
    assert.match(help, /next \[--load <json>\] \[--as program\]/);
    assert.match(readFileSync(`${KIT}/README.md`, 'utf8'), /### Who runs a project[\s\S]*crew engine --run-by program/);
  });
});
