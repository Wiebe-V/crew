// A machine without T3 Code: which way agents are started and who runs a project there, and `crew run` that does the
// engine's work with agents of Claude Code. The rules alone first, then the real commands with stand-ins for `claude`
// (testing/fake-claude.mjs) and for a GitHub that keeps what is written (testing/fake-github.mjs, FAKE_LIVE). There is no
// `t3` anywhere. Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'crew-no-t3-')));
process.env.CREW_HOME = join(dir, 'home');

const { PRELOAD, logged, noT3 } = await import('../testing/fake-github.mjs');
const { cleanupsDone } = await import('../testing/cleanups-done.mjs');
const { KIT, roundBrief, scheduleStep, wakeStep } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, marker } = await import('../lib/model.mjs');
const { decisionOf, hostsForProgram, opensChats, plan, questionHolder, runnerOf, standAside, wayOf } = await import('../lib/plan.mjs');
const { actionText, stepsOf } = await import('../lib/run.mjs');
const { triesAgent } = await import('../lib/trial.mjs');

const windows = process.platform === 'win32';
const HOUR = 3600_000;
const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();

// ---- the rules -----------------------------------------------------------------------------------------------------

test('agents are started as the setting says, and without one with T3 Code where that is, else with Claude Code', () => {
  const way = (set, installed) => {
    const w = wayOf({ set, installed });
    return [w.way, w.t3];
  };
  assert.deepEqual([way(null, true), way(null, false)], [['t3-code', true], ['claude-code', false]]);
  // T3 Code stays there when agents are started without it, and is taken to be there when it is asked for.
  assert.deepEqual([way('t3-code', true), way('t3-code', false)], [['t3-code', true], ['t3-code', true]]);
  assert.deepEqual([way('claude-code', true), way('claude-code', false)], [['claude-code', true], ['claude-code', false]]);
  assert.match(wayOf({ set: 'claude-code', installed: true }).why, /`machine\.agentsWith` .* says so/);
  assert.match(wayOf({ installed: false }).why, /T3 Code is not on this machine/);
});

test('with nothing set the program runs a project where there is no T3 Code, and the thread where there is', () => {
  const by = (record, t3) => runnerOf(record, { t3 });
  assert.deepEqual([by({}, true), by({}, false), by(undefined, false)], ['thread', 'program', 'program']);
  // What was set stands.
  assert.deepEqual([by({ runBy: 'program' }, true), by({ runBy: 'thread' }, false)], ['program', 'thread']);
  // The trial of a version tries an agent wherever the program runs something.
  assert.deepEqual([triesAgent([{ repo: 'a/b' }], false, false), triesAgent([{ repo: 'a/b' }])], [true, false]);
});

test('without T3 Code nobody runs the sandbox when nothing is set, and the program when that is set', () => {
  const by = (record, t3, sandbox) => runnerOf(record, { t3, sandbox });
  assert.deepEqual([by({}, false, true), by(undefined, false, true), by({}, false, false)], ['nobody', 'nobody', 'program']);
  assert.deepEqual([by({ runBy: 'program' }, false, true), by({ runBy: 'thread' }, false, true), by({}, true, true)], ['program', 'thread', 'thread']);
  for (const as of ['program', undefined]) {
    const aside = standAside({ runBy: 'nobody', as, t3: false });
    assert.deepEqual(aside.actions, []);
    assert.match(aside.notes.join(), /it is the sandbox.*--run-by program/);
  }
});

const cfg = { ...DEFAULT_CONFIG, managerRounds: false, decideAfterHours: 1 };
const BODY = '## Recommended\n\nOption 1.\n\n## Can it be undone\n\nYes: change the word back.\n';
const ask = (number, labels = []) => ({ number, title: 'Which word?', body: BODY, kind: 'question', state: 'draft', labels: ['needs-owner', ...labels], deps: [], area: [], createdAt: ago(90), updatedAt: ago(90) });
const board = (issues, machine, more = {}) => ({ repo: 'acme/tools', now: new Date().toISOString(), issues, prs: [], deps: {}, runs: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null, machine, ...more });

test('a question is left on the board once where no chat can be opened, and put to the owner as ever where one can', () => {
  assert.deepEqual([['thread', 'claude-code'], ['program', 't3-code'], ['program', 'claude-code']].map(([runBy, way]) => opensChats({ runBy, way })), [true, true, false]);
  const asks = (machine, more) => plan(board([ask(5), ask(6)], machine, more), cfg).actions;
  assert.deepEqual(asks({}).map((a) => [a.do, a.onBoard, a.questions.length]), [['ask-owner', undefined, 2]]);
  const [left, ...others] = asks({ noChats: true });
  assert.deepEqual([left.do, left.onBoard, left.questions.map((q) => q.issue), others], ['ask-owner', true, [5, 6], []]);
  // Only the one that is new.
  assert.deepEqual(asks({ noChats: true }, { onBoard: [5] })[0].questions.map((q) => q.issue), [6]);
  assert.deepEqual(asks({ noChats: true }, { onBoard: [5, 6] }), []);
  // Where a chat can be opened after all, one left on the board is put to the owner.
  assert.equal(asks({}, { onBoard: [5, 6] })[0].questions.length, 2);

  // It is a crew command and nothing else: no agent, no thread.
  assert.deepEqual(stepsOf(left, { repo: 'acme/tools' }), [{ crew: ['asked', '--on-board', '5', '6'] }]);
  assert.match(actionText(left), /^ask-owner #5, #6: no chat can be opened from here, so it waits on the board/);
});

test('the hours of decideAfterHours do not run for a question that was only left on the board', () => {
  const now = Date.now();
  const stands = (labels, asks) => decisionOf(ask(5, labels), { hours: 1, record: { asks } }, now).state;
  const left = { board: true, at: ago(80) };
  assert.equal(stands([], [left]), 'unseen');
  assert.equal(stands(['asked'], [left]), 'unseen');
  assert.equal(questionHolder({ labels: ['asked'], asks: [left] }, now), null);
  assert.equal(stands(['asked'], [left, { here: true, at: ago(0.5) }]), 'counting');
  assert.equal(stands(['asked'], [left, { here: true, at: ago(2) }]), 'over');
  assert.deepEqual(plan(board([ask(5)], { noChats: true }, { onBoard: [5] }), cfg).decides, []);
});

test('no work is sent to another machine, which only T3 Code reaches', () => {
  const host = { name: 'attic', projects: { 'acme/tools': { projectId: 'p', roles: ['worker', 'reviewer', 'round'] } } };
  assert.deepEqual(['t3-code', 'claude-code'].map((way) => hostsForProgram([host], way)[0].projects['acme/tools'].roles), [['worker', 'reviewer'], []]);
});

test('a manager round that nobody reads files its questions as not shown, and waits for nobody', () => {
  const snap = (machine) => board([{ ...ask(2), kind: 'task', state: 'blocked', labels: ['task', 'blocked'] }], machine, { escalations: { 2: { stands: true, reason: 'it failed' } } });
  const brief = (machine) => roundBrief({ slug: 'acme/tools', public: false }, snap(machine), plan(snap(machine), cfg).stock);
  const [alone, read] = [brief({ noChats: true }), brief({})];
  assert.doesNotMatch(alone, /crew ask --here/);
  assert.match(alone, /`crew ask --blocks <issue>/);
  assert.match(alone, /Nobody can answer you here, so do not wait and do not use `--here`/);
  assert.equal(read.match(/crew ask --here/g).length, 4);
  assert.match(read, /Then stop and wait\. When the owner answers/);
});

test('no text sends someone without T3 Code to T3 Code', () => {
  const t3 = false;
  const texts = [
    scheduleStep('acme/tools', 'program', { t3 }),
    wakeStep('acme/tools', { runBy: 'program', t3 }),
    wakeStep('acme/tools', { runBy: 'thread', t3 }),
    wakeStep('acme/tools', { runBy: 'nobody', t3 }),
    ...['thread', 'program'].map((as) => standAside({ runBy: as === 'thread' ? 'program' : 'thread', as, t3 }).notes.join(' ')),
  ];
  for (const text of texts) assert.doesNotMatch(text, /t3_|in T3 Code|schedule_task|crew role setup|--run-by thread/, text);
  assert.match(texts[1], /not up on this machine.*start `crew run`/);
  assert.match(texts[2], /cannot exist without T3 Code.*--run-by program/);
});

// ---- the real commands ---------------------------------------------------------------------------------------------

const FAKE = fileURLToPath(new URL('../testing/fake-claude.mjs', import.meta.url));
const bin = join(dir, 'programs');
mkdirSync(bin);
const claude = join(bin, windows ? 'claude.cmd' : 'claude');
writeFileSync(claude, windows ? `@echo off\r\n"${process.execPath}" "${FAKE}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
chmodSync(claude, 0o755);

/** Waits until `ready()` gives something. The limit only ends a test that hangs: a busy machine takes many times as long. */
async function until(ready, what) {
  for (const from = Date.now(); Date.now() - from < 10 * 60_000; await new Promise((resolve) => setTimeout(resolve, 100))) {
    const found = ready();
    if (found) return found;
  }
  throw new Error(`It took too long: ${what()}`);
}

const issue = (number, title, labels, body = '## Goal\n\nSomething small.\n') => ({ number, title, url: `https://example.test/${number}`, createdAt: ago(2), updatedAt: ago(1), state: 'OPEN', labels, body, comments: [] });
const QUESTION = issue(5, 'Which word?', ['needs-owner'], BODY);
const made = [];
let machines = 0;
/** A machine without T3 Code, unless `t3`, with a checkout of acme/tools and this board. `record` is what it holds of the project.
 * `trial`: its crew folder is one a trial made, which holds no record. */
function machine({ issues = [], config = {}, record = {}, settings = {}, t3 = false, trial = false }) {
  const root = join(dir, `machine ${(machines += 1)}`);
  const [home, user, sessions, project, origin] = ['crew', 'user', 'sessions', 'a checkout', 'origin.git'].map((n) => join(root, n === 'crew' && trial ? 'crew-trial-x/home' : n));
  for (const d of [join(home, 'projects'), user, sessions, project]) mkdirSync(d, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '--bare', '-b', 'main', origin);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', origin);
  git('commit', '-q', '--allow-empty', '-m', 'Begin');
  git('push', '-q', 'origin', 'main');
  if (!trial) writeFileSync(join(home, 'projects', 'acme__tools.json'), JSON.stringify({ folder: project, ...record }));
  writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: settings }));
  const [file, log, launches] = ['board.json', 'gh.log', 'claude.log'].map((n) => join(root, n));
  writeFileSync(file, JSON.stringify({ config: { managerRounds: false, ...config }, issues, prs: [], origin }));
  const { CREW_PINNED: _, CREW_AGENT: __, T3CODE_CLI_PATH: ___, T3CODE_HOME: ____, ...inherited } = process.env;
  // Windows has one PATH, whatever its letters are.
  const pathName = Object.keys(inherited).find((k) => k.toLowerCase() === 'path');
  const env = { ...inherited, [pathName]: `${bin}${delimiter}${inherited[pathName]}`, ...(t3 ? {} : noT3(user)), CREW_HOME: home, FAKE_BOARD: file, FAKE_LIVE: '1', FAKE_LOG: log, FAKE_CLAUDE_LOG: launches, FAKE_CLAUDE_SESSIONS: sessions, NODE_OPTIONS: `--import=${PRELOAD}` };
  const words = (args) => [`${KIT}/bin/crew.mjs`, ...args, '--repo', 'acme/tools'];
  const crew = (args, more = {}) => new Promise((resolve) => execFile(process.execPath, words(args), { cwd: project, encoding: 'utf8', env: { ...env, ...more }, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })));
  const m = {
    home,
    crew,
    json: async (...args) => {
      const r = await crew(args);
      assert.equal(r.code, 0, r.err);
      return JSON.parse(r.out);
    },
    start: (...args) => spawn(process.execPath, words(args), { cwd: project, env, windowsHide: true }),
    board: () => JSON.parse(readFileSync(file, 'utf8')),
    change: (fn) => {
      const b = m.board();
      fn(b);
      writeFileSync(file, JSON.stringify(b));
    },
    /** What `claude` was run for: agents only, not whether it is signed in. */
    agents: () => logged(launches).filter((l) => l.args[0] === '-p'),
    ended: () => {
      const at = join(home, 'agents');
      const states = existsSync(at) ? readdirSync(at).map((id) => JSON.parse(readFileSync(join(at, id, 'agent.json'), 'utf8')).state) : [];
      return states.every((s) => ['ended', 'stopped', 'failed'].includes(s));
    },
    log: () => (existsSync(join(home, 'run.log')) ? readFileSync(join(home, 'run.log'), 'utf8') : ''),
  };
  made.push(m);
  return m;
}
after(async () => {
  for (const m of made) await until(() => m.ended(), () => 'the agents to end');
  await cleanupsDone(made.map((m) => m.home));
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

describe('crew without T3 Code', { concurrency: 3 }, () => {
  test('crew run takes a task from ready through worker, review and merge, and logs a question once', async () => {
    const m = machine({ issues: [issue(12, 'Add the field', ['task', 'ready']), QUESTION] });
    const child = m.start('run');
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => (out += d));
    const ended = new Promise((resolve) => child.on('close', resolve));
    try {
      await until(() => /done: merge /.test(m.log()) || child.exitCode !== null, () => `${out}\n${m.log()}`);
    } finally {
      child.kill('SIGKILL');
      await ended;
    }
    const log = m.log();
    assert.match(out, /with real agents, started with Claude Code\. Its log/);
    assert.doesNotMatch(log, /FAILED/);
    const [start, review, merge] = ['done: start #12 Add the field', 'done: review #13', 'done: merge #13'].map((l) => log.indexOf(l));
    assert.ok(start > 0 && review > start && merge > review, log);
    // Several rounds went by, each a plan of its own.
    assert.ok(log.match(/acme\/tools: woken/g).length >= 2, log);
    assert.equal(log.match(/ask-owner/g).length, 1, log);
    assert.match(log, /done: ask-owner #5: no chat can be opened from here, so it waits on the board/);

    const { issues, prs } = m.board();
    assert.deepEqual([issues[0].state, issues[0].labels, prs[0].state], ['CLOSED', ['task'], 'MERGED']);
    // A worker and a reviewer, each in a worktree of its own, and nobody for the question.
    assert.equal(m.agents().length, 2);
    assert.equal(new Set(m.agents().map((a) => a.cwd)).size, 2);
    assert.deepEqual([issues[1].labels, issues[1].comments.length], [['needs-owner'], 1]);
  });

  test('a question waits as not shown until a chat showed it, and only then do the hours to decide it run', async () => {
    const m = machine({ issues: [QUESTION], config: { decideAfterHours: 1 } });
    const tick = async () => (await m.json('run', '--once')).done.map((d) => d.action);
    assert.match((await tick()).join(), /^ask-owner #5: /);
    // As if that was long ago: nothing starts to run by it.
    m.change((b) => (b.issues[0].comments[0].body = `x ${marker('asked', { board: true, at: ago(50) })}`));
    assert.deepEqual(await tick(), []);
    assert.equal(m.agents().length, 0);
    const before = (await m.crew(['board'])).out;
    assert.match(before, /Waiting on the owner \(1\)\n {2}#5 Which word\? · not shown yet\n.*`crew asked 5 --here`/);
    assert.match(before, /Run by the program on this machine \(`crew run`\), with agents of Claude Code\./);
    assert.doesNotMatch(before, /T3 Code|setup\.md/);

    // An agent crew started is no chat with the owner, whatever it says.
    const inAgent = await m.crew(['asked', '5', '--here'], { CREW_AGENT: 'a'.repeat(32) });
    assert.match(inAgent.err, /nobody can answer you here/);

    await m.json('asked', '5', '--here');
    assert.match((await m.crew(['board'])).out, /#5 Which word\? · crew takes the recommended option at /);
    assert.deepEqual(await tick(), []);
    m.change((b) => (b.issues[0].comments.at(-1).body = `x ${marker('asked', { here: true, at: ago(2) })}`));
    assert.deepEqual(await tick(), ['decide #5']);
    // The decision is an agent's, in the project's own folder.
    assert.equal(m.agents().length, 1);
  });

  test('a question an agent files with --here counts as not shown', async () => {
    const m = machine({ issues: [issue(12, 'Add the field', ['task', 'blocked'])] });
    const filed = await m.crew(['ask', '--here', '--title', 'Which word?', '--text', BODY], { CREW_AGENT: 'a'.repeat(32) });
    assert.equal(filed.code, 0, filed.err);
    assert.match(JSON.parse(filed.out).note, /not shown yet/);
    assert.equal((await m.json('ask', '--here', '--title', 'Which size?', '--text', BODY)).asked, true);
    assert.deepEqual(m.board().issues.slice(1).map((i) => i.labels), [['needs-owner'], ['needs-owner', 'asked']]);
  });

  test('the engine thread is refused, and stays the default where T3 Code is, however agents are started there', async () => {
    const m = machine({});
    const refused = await m.crew(['engine', '--run-by', 'thread']);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /an engine thread is a thread in T3 Code, which is not on this machine/);
    const shown = await m.json('engine');
    assert.deepEqual([shown.runBy, shown.tickPrompt], ['program', undefined]);
    assert.match((await m.json('engine', '--run-by', 'program')).next, /`crew run` is up/);

    for (const settings of [{}, { agentsWith: 'claude-code' }]) {
      const other = machine({ t3: true, settings });
      assert.equal((await other.json('engine')).runBy, 'thread');
      assert.equal((await other.json('engine', '--run-by', 'thread')).runBy, 'thread');
    }
  });

  test('crew run leaves the sandbox alone, takes any other project, and takes the sandbox once it is set to the program', async () => {
    const issues = [QUESTION];
    const signs = (m) => existsSync(join(m.home, 'wakes', 'acme__tools'));
    const m = machine({ issues, settings: { sandbox: 'Acme/tools' } });
    const round = await m.crew(['run-round']);
    assert.equal(round.code, 0, round.err);
    assert.match(round.out, /No project here is set to the program/);
    const once = await m.crew(['run', '--once']);
    assert.equal(once.code, 1);
    assert.match(once.err, /did nothing for acme\/tools\. Nobody runs this project on this machine: it is the sandbox/);
    assert.deepEqual([m.log(), m.board().issues[0].comments], ['', []]);

    // Every command that says who runs it says the same.
    assert.deepEqual((await m.json('where')).runBy, { 'acme/tools': 'nobody' });
    const doctor = await m.json('doctor');
    assert.equal(doctor.engine.runBy, 'nobody');
    assert.doesNotMatch(doctor.problems.join('\n'), /engine|program/i);
    assert.match((await m.crew(['board'])).out, /Nobody runs this project on this machine: it is the sandbox/);
    assert.deepEqual((await m.json('next', '--as', 'program')).actions, []);
    const woken = await m.json('wake');
    assert.deepEqual([woken.runBy, signs(m)], ['nobody', false]);
    assert.match(woken.next, /^Nothing\. Nobody runs/);
    assert.match((await m.json('engine', '--place', 'usual')).nextForPlace, /Nobody runs/);
    await m.json('engine', '--place', 'only');

    // A look that only prints is at every project, whoever runs it.
    assert.match((await m.crew(['run-round', '--dry-run'])).out, /ask-owner #5/);

    const other = machine({ issues, settings: { sandbox: 'acme/other' } });
    assert.equal((await m.json('engine', '--run-by', 'program')).runBy, 'program');
    for (const runs of [other, m]) {
      assert.deepEqual((await runs.json('where')).runBy, { 'acme/tools': 'program' });
      const r = await runs.crew(['run-round']);
      assert.equal(r.code, 0, r.err);
      assert.match(runs.log(), /acme\/tools: done: ask-owner #5/);
      assert.equal(runs.board().issues[0].comments.length, 1);
      await runs.json('wake');
      assert.ok(signs(runs));
    }
  });

  test('a version that is tried answers as the program on the sandbox, though the folder the trial made holds no record', async () => {
    const m = machine({ trial: true, issues: [issue(12, 'Add the field', ['task', 'ready'])], settings: { sandbox: 'acme/tools', minFreeGb: 0 } });
    const planned = async () => (await m.json('next', '--as', 'program')).actions.map((a) => [a.do, a.issue]);
    assert.deepEqual((await planned())[0], ['start', 12]);
    assert.deepEqual([(await m.json('wake')).runBy, (await m.json('engine')).runBy], ['program', 'program']);
    // By now it has a record, which says nothing of who runs it.
    assert.deepEqual((await planned())[0], ['start', 12]);
  });

  test('crew where and crew doctor say what agents are started with and why, and doctor what is wrong with it', async () => {
    const said = async (m) => [(await m.json('where')).agentsWith, (await m.json('doctor')).agentsWith];
    const [none, set, t3] = [machine({}), machine({ t3: true, settings: { agentsWith: 'claude-code' } }), machine({ t3: true })];
    for (const [m, way, why] of [[none, 'Claude Code', /not on this machine/], [set, 'Claude Code', /says so/], [t3, 'T3 Code', /is on this machine/]]) {
      for (const s of await said(m)) {
        assert.equal(s.with, way);
        assert.match(s.why, why);
      }
    }
    assert.doesNotMatch((await none.json('doctor')).problems.join('\n'), /T3 Code|engine|claude/i);
    const lost = await machine({ record: { runBy: 'thread' } }).json('doctor');
    assert.match(lost.problems.join('\n'), /cannot exist without T3 Code.*--run-by program/);
    const asked = await machine({ settings: { agentsWith: 't3-code' } }).json('doctor');
    assert.match(asked.problems.join('\n'), /started with T3 Code, which was not found here/);
    // Also of a `crew run` that would stay up: it ends.
    for (const words of [['where'], ['run']]) {
      const wrong = await machine({ settings: { agentsWith: 'codex' } }).crew(words);
      assert.equal(wrong.code, 1);
      assert.match(wrong.err, /machine\.agentsWith .* must be "t3-code" or "claude-code"/);
    }
  });

  test('crew help and the README describe the setting', async () => {
    assert.match((await machine({}).crew(['help'])).out, /"agentsWith": "t3-code" \| "claude-code"/);
    assert.match(readFileSync(`${KIT}/README.md`, 'utf8'), /## Configuration[\s\S]*"agentsWith": "claude-code"[\s\S]*Left out, it is T3 Code where that is on the machine[\s\S]*### Who runs a project/);
    assert.match(readFileSync(`${KIT}/README.md`, 'utf8'), /\*\*Without T3 Code\*\* it does the same[^]*?It leaves the \[sandbox project\]/);
  });
});
