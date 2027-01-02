// Trying a version of crew on a sandbox project, and `crew upgrade` as a whole: a version that fails its trial is not
// moved to. The version tried is a stand-in that answers what the trial asks, or this code with a broken planner; `gh`
// is a stand-in too. Nothing here reaches GitHub.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-versions-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
process.env.CREW_HOME = join(dir, 'home');

const { KIT } = await import('../lib/briefs.mjs');
const { CrewError } = await import('../lib/sh.mjs');
const { TRIAL_TITLE, clearWorktrees, runTrial, stopLeftAgents, triesAgent } = await import('../lib/trial.mjs');
const { untoldMoves } = await import('../lib/trash.mjs');
const { noT3 } = await import('../testing/fake-github.mjs');
const { fakeT3 } = await import('../testing/fake-t3.mjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const forward = (path) => path.replace(/\\/g, '/');

// ---- the trial ----------------------------------------------------------------------------------------------------

/** A version that does everything right, on a board of its own; `broken` replaces the answer to some commands. */
function fakeVersion(broken = {}) {
  const on = { task: null, job: null, question: null, undoable: null, pr: null, approved: false, agent: 'none', looks: 0 };
  let next = 100;
  const calls = [];
  const crew = async (args, { input } = {}) => {
    calls.push({ args, input });
    if (args[0] === 'as-worker') args = args.slice(1);
    const [cmd, a, b] = args;
    if (broken[cmd]) return broken[cmd](args, on);
    const ok = (v) => ({ code: 0, out: typeof v === 'string' ? v : JSON.stringify(v), err: '' });
    if (cmd === 'task' && args.includes('--here')) return ok({ claimed: (on[args.includes('--mission') ? 'mission' : 'chat'] = next++), here: true, ...(args.includes('--mission') ? { mission: true } : {}) });
    if (cmd === 'note') return ok({ noted: Number(a), round: 1 });
    if (cmd === 'show') return ok('Showed: That a note can be added.');
    if (cmd === 'task') return ok({ issue: (on[args.includes('--job') ? 'job' : 'task'] = next++) });
    if (cmd === 'ask') return ok({ question: (on[args.includes('--undo') ? 'undoable' : 'question'] = next++) });
    if (cmd === 'decide') return ok({ left: Number(a) });
    if (cmd === 'answer') return ok({ recorded: [{ question: Number(a) }] });
    if (cmd === 'asked') return ok({ onBoard: [Number(a)] });
    if (cmd === 'submit') return ok({ pr: `https://example.test/pull/${(on.pr = next++)}` });
    if (cmd === 'verdict' && a !== '--job') on.approved = true;
    if (cmd === 'review-start') return ok({ sha: 'a'.repeat(40) });
    if (cmd === 'release') return ok({ released: Number(a) });
    if (cmd === 'update-branch') return ok({ updated: false });
    if (cmd === 'wait') return ok({ waiting: Number(a), state: 'blocked' });
    if (cmd === 'escalate') return ok({ escalated: Number(a), state: 'blocked' });
    if (cmd === 'next') return ok({ actions: on.approved ? [{ do: 'merge', pr: on.pr }] : on.pr ? [{ do: 'review', pr: on.pr }] : [{ do: 'start', issue: on.task }] });
    if (cmd === 'role') return ok({ builder: 'run crew task --here', mission: 'run crew note', hunter: 'run crew hunt done' }[a] ?? 'run crew next');
    if (cmd === 'run' || cmd === 'run-round') return ok('- crew cleanup');
    if (cmd === 'run-ask') return ok({ seen: {}, handIns: [] });
    if (cmd === 'wake') return ok({ runBy: 'thread', tickPrompt: 'Crew tick.' });
    if (cmd === 'watch') return ok({ standsStill: false });
    if (cmd === 'run-hold' || cmd === 'run-cleanup') return ok('');
    if (cmd === 'engine') return ok({ runBy: 'thread' });
    if (cmd === 'after-merge') return ok({ opened: false });
    if (cmd === 'agent') {
      if (broken[`agent ${a}`]) return broken[`agent ${a}`](args, on);
      if (a === 'start') return (on.agent = 'working'), ok({ ref: 'run-1', thread: 'thread-1' });
      // A new one says nothing at first.
      if (a === 'look') return ok({ state: on.agent, said: (on.looks += 1) > 2 ? ['AT WORK'] : [] });
      return (on.agent = 'ended'), ok({ stopped: b });
    }
    if (cmd === 'brief') {
      if (args.includes('--start')) return ok(`node "/v/bin/crew.mjs" brief ${a}`);
      return ok(`#${on.task} #${on.job} #${on.question} #${on.pr} #${b} RESULT: pr= RESULT: approved RESULT: report=done RESULT: ok RESULT: nothing crew role hunter crew round done crew decide`);
    }
    return ok({});
  };
  return { crew, calls, on };
}
const tryFake = async (broken, more = {}) => {
  const v = fakeVersion(broken);
  const tidied = [];
  const result = await runTrial({ tag: 'v0.1.1', folder: '/v', crew: v.crew, makeWork: async () => '/work', tidy: async (n) => tidied.push([...n]), sleep: async () => {}, ...more });
  return { ...result, calls: v.calls, on: v.on, closed: tidied };
};

test('where the sandbox\'s workers have a key of their own, what a worker runs is tried with it, and nothing else', async () => {
  const withKey = (r) => [...new Set(r.calls.filter((c) => c.args[0] === 'as-worker').map((c) => c.args[1]))].sort();
  const r = await tryFake({}, { workerKey: true });
  assert.equal(r.failed, null);
  assert.deepEqual(withKey(r), ['report', 'submit', 'wait']);
  assert.deepEqual(withKey(await tryFake()), []);
});

test('a version that works passes its trial: a plan, a brief of each kind, a start and a review', async () => {
  const r = await tryFake();
  assert.equal(r.failed, null);
  assert.equal(r.ok, true);
  const briefs = new Set(r.calls.filter((c) => c.args[0] === 'brief').map((c) => [c.args[1], c.args[2] === '--job' ? 'job' : ''].join(' ').trim()));
  assert.deepEqual([...briefs].sort(), ['after-merge', 'decide', 'hunter', 'inbox', 'reviewer', 'reviewer job', 'rework', 'rework job', 'round', 'worker']);
  for (const c of ['next', 'claim', 'submit', 'review-start', 'verdict', 'wait', 'release', 'run', 'run-round', 'run-ask', 'wake', 'watch', 'after-merge', 'asked', 'run-hold', 'run-cleanup', 'engine']) assert.ok(r.calls.some((x) => x.args[0] === c), c);
  assert.equal(r.calls.some((c) => c.args[0] === 'merge'), false, 'a trial merges nothing');
  // Tidied before, for what an earlier trial left, and after, with everything this one made.
  assert.deepEqual(r.closed[0], []);
  assert.deepEqual(r.closed[1].sort(), [r.on.task, r.on.job, r.on.question, r.on.undoable, r.on.chat, r.on.mission, r.on.pr].sort());
});

test('a version whose planner is broken fails its trial, and what the trial made is closed', async () => {
  const cases = {
    crashes: [() => ({ code: 1, out: '', err: 'TypeError: x is not a function' }), /ended with 1.*TypeError/s],
    'plans nothing': [() => ({ code: 0, out: '{"actions":[]}', err: '' }), /does not plan to start task .* It plans: nothing/],
    'prints no list': [() => ({ code: 0, out: '{}', err: '' }), /no list of actions/],
    'prints no JSON': [() => ({ code: 0, out: 'hello', err: '' }), /did not print JSON/],
    'starts a task twice': [(args, on) => ({ code: 0, out: JSON.stringify({ actions: [{ do: 'start', issue: on.task }, { do: 'review', pr: on.pr }] }), err: '' }), /still plans to start task/],
  };
  for (const [name, [next, why]] of Object.entries(cases)) {
    const r = await tryFake({ next });
    assert.equal(r.ok, false, name);
    assert.match(r.failed.step, /^plan its (start|review)$/, name);
    assert.match(r.failed.why, why, name);
    assert.ok(r.closed.at(-1).includes(r.on.task), name);
  }
});

test('where the program runs the projects, the version is asked as the program, and must say that it runs them', async () => {
  const wake = () => ({ code: 0, out: '{"runBy":"program","next":"Tell the owner."}', err: '' });
  const engine = () => ({ code: 0, out: '{"runBy":"program"}', err: '' });
  const r = await tryFake({ wake, engine }, { runBy: 'program' });
  assert.equal(r.failed, null);
  const asked = r.calls.filter((c) => c.args[0] === 'next').map((c) => c.args.join(' '));
  assert.deepEqual([...new Set(asked)], ['next --as program']);
  assert.match((await tryFake({}, { runBy: 'program' })).failed.why, /does not say that the program runs the project/);
  assert.match((await tryFake({ wake })).failed.why, /does not say that the thread runs the project/);
});

test('a brief that fails, or names another crew than the version tried, fails the trial', async () => {
  const wrong = await tryFake({ brief: (args) => ({ code: 0, out: args.includes('--start') ? 'node "/other/bin/crew.mjs" brief worker' : fullBrief, err: '' }) });
  assert.match(wrong.failed.why, /does not name the command that prints its brief/);
  const fails = await tryFake({ brief: () => ({ code: 1, out: '', err: 'crew: no' }) });
  assert.equal(fails.ok, false);
});
const fullBrief = `${Array.from({ length: 20 }, (_, i) => `#${100 + i}`).join(' ')} RESULT: pr= RESULT: approved RESULT: report=done RESULT: ok crew round done`;

test('a sandbox without after-merge steps does not fail a version, any other failure of that brief does', async () => {
  // A version of its own for each trial: on the board of the one before, everything is approved already.
  const answer = (err, good = fakeVersion()) => async (args, opts) => (args[1] === 'after-merge' ? { code: 1, out: '', err } : good.crew(args, opts));
  const go = (crew) => runTrial({ tag: 'v0.1.1', folder: '/v', crew, makeWork: async () => '/work', tidy: async () => {}, sleep: async () => {} });
  assert.equal((await go(answer('crew: The playbook has no "After a merge" section with steps in it, so there is nothing to run.'))).ok, true);
  assert.equal((await go(answer('crew: boom'))).failed.step, 'brief of the after-merge steps');
});

// ---- one real agent -----------------------------------------------------------------------------------------------

/** A trial with an agent: what the version does with it, and what the crew in use then finds. `stopLeft` may replace that. */
const tryAgent = async (broken, stopLeft = null) => {
  const known = [];
  let on;
  const v = fakeVersion(broken);
  on = v.on;
  const agent = {
    project: '/sandbox',
    stopLeft: async (a) => {
      known.push(a);
      if (stopLeft) return stopLeft(a, on);
      const wentOn = on.agent === 'working' ? ['run-1'] : [];
      on.agent = on.agent === 'working' ? 'ended' : on.agent;
      return { wentOn, failed: [] };
    },
  };
  const r = await runTrial({ tag: 'v0.1.1', folder: '/v', crew: v.crew, makeWork: async () => '/work', tidy: async () => {}, sleep: async () => {}, agent });
  return { ...r, on, known, asked: v.calls.filter((c) => c.args[0] === 'agent') };
};
const said = (value) => ({ code: 0, out: JSON.stringify(value), err: '' });
const AGENT = { ref: 'run-1', thread: 'thread-1' };

test('one agent is started, seen at work once it has said so itself, stopped, and seen to have stopped', async () => {
  const r = await tryAgent();
  assert.equal(r.failed, null);
  assert.deepEqual(r.skipped, []);
  const names = r.steps.map((s) => s.step);
  assert.deepEqual(names.filter((s) => ['start an agent', 'see it at work', 'stop it'].includes(s)), ['start an agent', 'see it at work', 'stop it']);
  assert.deepEqual(r.asked.map((c) => c.args[1]), ['start', 'look', 'look', 'look', 'stop', 'look']);
  const [start, look] = r.asked;
  assert.ok(start.args[start.args.indexOf('--title') + 1].startsWith(TRIAL_TITLE));
  assert.match(start.input, /Change nothing/);
  assert.deepEqual(look.args.slice(2), ['--project', '/sandbox', '--ref', 'run-1', '--thread', 'thread-1']);
  assert.deepEqual([r.on.agent, r.known, r.tidied], ['ended', [AGENT], true]);
});

test('the trial fails when the agent does not start, or never gets to work', async () => {
  const cases = {
    refused: [{ 'agent start': () => ({ code: 1, out: '', err: 'crew: T3 Code started no agent: Workflows are off' }) }, 'start an agent', /Workflows are off/],
    'says nothing of it': [{ 'agent start': () => said({}) }, 'start an agent', /did not say which agent/],
    // As when its model is refused: T3 Code calls it running for some seconds first.
    'ends at once': [{ 'agent look': (args, on) => said({ state: (on.looks += 1) > 2 ? 'ended' : 'working', said: ['API Error: 400'] }) }, 'see it at work', /it is "ended".*API Error: 400/],
    'waits for a person': [{ 'agent look': () => said({ state: 'waiting', said: [] }) }, 'see it at work', /it is "waiting"/],
    'is never heard': [{ 'agent look': () => said({ state: 'working', said: [] }) }, 'see it at work', /never said/],
  };
  for (const [name, [broken, step, why]] of Object.entries(cases)) {
    const r = await tryAgent(broken);
    assert.equal(r.ok, false, name);
    assert.equal(r.failed.step, step, name);
    assert.match(r.failed.why, why, name);
    assert.notEqual(r.on.agent, 'working', name);
  }
  const nowhere = fakeVersion();
  const r = await runTrial({ tag: 'v0.1.1', folder: '/v', crew: nowhere.crew, makeWork: async () => '/work', tidy: async () => {}, sleep: async () => {}, agent: { project: null, stopLeft: async () => ({ wentOn: [], failed: [] }) } });
  assert.match(r.failed.why, /folder of the sandbox project .* is not known/);
});

test('the trial fails when the agent does not stop, whoever finds that out', async () => {
  const cases = {
    'the version says so': [{ 'agent stop': () => ({ code: 1, out: '', err: 'crew: its thread says that it goes on' }) }, /goes on/],
    'the version sees it go on': [{ 'agent stop': () => said({ stopped: 'run-1' }) }, /still "working"/],
    'only the crew in use sees it': [{ 'agent stop': () => said({ stopped: 'run-1' }), 'agent look': (args, on) => said({ state: (on.looks += 1) > 1 ? 'ended' : 'working', said: ['AT WORK'] }) }, /but the agent went on/],
  };
  for (const [name, [broken, why]] of Object.entries(cases)) {
    const r = await tryAgent(broken);
    assert.equal(r.failed?.step, 'stop it', name);
    assert.match(r.failed.why, why, name);
    assert.equal(r.on.agent, 'ended', `${name}: the crew in use stopped it`);
  }
});

test('a trial that fails halfway still stops the agent it started, also when nobody heard which one that was', async () => {
  const halfway = await tryAgent({ 'agent look': () => { throw new Error('killed'); } });
  assert.equal(halfway.failed.step, 'see it at work');
  assert.deepEqual([halfway.on.agent, halfway.known], ['ended', [AGENT]]);
  const unheard = await tryAgent({ 'agent start': (args, on) => ((on.agent = 'working'), { code: null, out: '', err: '', timedOut: true }) });
  assert.match(unheard.failed.why, /did not end in time/);
  assert.deepEqual([unheard.on.agent, unheard.known], ['ended', [null]]);
  // Another step that fails does not keep the agent from being stopped either.
  const elsewhere = await tryAgent({ role: () => ({ code: 1, out: '', err: 'no' }) });
  assert.deepEqual([elsewhere.failed.step, elsewhere.on.agent], ['role of the engine', 'ended']);
  // One that nobody could stop is named.
  const lost = await tryAgent({ 'agent stop': () => ({ code: 1, out: '', err: 'no' }) }, async () => ({ wentOn: ['run-1'], failed: ['T3 Code is gone.'] }));
  assert.match(lost.tidied, /may still be at work.*T3 Code is gone/);
});

test('a version that can do it passes when only the crew in use cannot: it may be the one that knows a changed T3 Code', async () => {
  const r = await tryAgent({}, async () => ({ wentOn: [], failed: ['T3 Code answers in another form.'] }));
  assert.deepEqual([r.ok, r.tidied], [true, true]);
});

test('where the program runs no project the step is skipped, and a line says so', async () => {
  const r = await tryFake();
  assert.equal(r.ok, true);
  assert.equal(r.calls.some((c) => c.args[0] === 'agent'), false);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0], /^start and stop an agent: skipped, .*runs no project on this machine.*crew upgrade --agent/);
  assert.deepEqual([[], [{ repo: 'a/b' }, { repo: 'a/c', runBy: 'thread' }], [{ repo: 'a/b' }, { repo: 'a/c', runBy: 'program' }]].map((records) => triesAgent(records)), [false, false, true]);
  assert.equal(triesAgent([], true), true);
});

test('what still goes on is stopped by the crew in use: the known agent and any other of a trial, whatever fails on the way', async () => {
  const going = new Set(['run-1', 'run-2', 'run-3']);
  const stops = [];
  const agents = {
    look: async ({ ref }) => {
      if (ref === 'run-2') throw new TypeError('no such field');
      return { state: going.has(ref) ? 'working' : 'ended' };
    },
    stop: async (a) => (stops.push(a), going.delete(a.ref)),
    going: async (title) => (assert.equal(title, TRIAL_TITLE), [...going].map((ref) => ({ ref }))),
  };
  assert.deepEqual(await stopLeftAgents(agents, AGENT), { wentOn: ['run-1', 'run-3'], failed: ['no such field'] });
  assert.deepEqual(stops, [AGENT, { ref: 'run-3' }]);
  assert.deepEqual(await stopLeftAgents({ ...agents, going: async () => [] }, AGENT), { wentOn: [], failed: [] });
  const off = { going: async () => { throw new CrewError('T3 Code is off.'); } };
  assert.deepEqual(await stopLeftAgents(off, null), { wentOn: [], failed: ['T3 Code is off.'] });
});

test('the worktrees of a trial\'s agents go, and no other one, nor one with something in it', () => {
  const main = join(dir, 'sandbox trees');
  const bare = join(dir, 'sandbox.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  git(dir, 'clone', '-q', bare, main);
  git(main, 'commit', '-q', '--allow-empty', '-m', 'start');
  git(main, 'push', '-q', 'origin', 'HEAD:main');
  const tree = (name, branch) => {
    const path = join(dir, '.t3', 'worktrees', 'sandbox', name);
    git(main, 'worktree', 'add', '-q', '-b', branch, path);
    return path;
  };
  const trial = tree('one', 't3/trial-of-a-crew-version-v0-1-1-an-agent');
  const kept = [tree('two', 't3/something-else'), tree('three', 't3/trial-of-a-crew-version-changed'), tree('four', 't3/trial-of-a-crew-version-committed')];
  writeFileSync(join(kept[1], 'a.txt'), 'work');
  git(kept[2], 'commit', '-q', '--allow-empty', '-m', 'work');
  assert.equal(clearWorktrees(main), 1);
  assert.deepEqual([trial, ...kept].map((p) => existsSync(p)), [false, true, true, true]);
  assert.equal(git(main, 'branch', '--list', 't3/trial-of-a-crew-version-v0*'), '');
  assert.deepEqual(readdirSync(join(process.env.CREW_HOME, 'trash')).filter((f) => f.endsWith('.git')), [], 'git was told, so no note says it is still to be');
  assert.equal(clearWorktrees(main), 0);
});

test('a note of a moved worktree that names no project goes, and one of another project or half-written stays', () => {
  const notes = join(process.env.CREW_HOME, 'trash');
  mkdirSync(notes, { recursive: true });
  const note = (id, text) => writeFileSync(join(notes, `${id}.git`), text);
  const from = join(dir, 'gone');
  const at = new Date().toISOString();
  note('none', JSON.stringify({ from, at }));
  note('other', JSON.stringify({ slug: 'o/other', branch: 't/1-x', head: 'a', from, at }));
  note('own', JSON.stringify({ slug: 'o/own', branch: 't/2-x', head: 'b', from, at }));
  note('half', '{"from":');
  assert.deepEqual(untoldMoves('o/own'), [{ id: 'own', branch: 't/2-x', head: 'b' }]);
  const left = readdirSync(notes).filter((f) => f.endsWith('.git')).sort();
  for (const f of left) rmSync(join(notes, f));
  assert.deepEqual(left, ['half.git', 'other.git', 'own.git']);
});

// ---- crew upgrade, whole ------------------------------------------------------------------------------------------

// `gh` for the tests that run `crew upgrade` whole: an empty sandbox, and a clone of it.
const stub = join(dir, 'gh.mjs');
writeFileSync(stub, `
import { execFileSync } from 'node:child_process';
const [a, b, , folder] = process.argv.slice(2);
if (a === 'repo' && b === 'clone') execFileSync('git', ['init', '-q', folder]);
else if (a === 'api') process.stdout.write(/issues\\/\\d+$/.test(b) ? '{"state":"closed","title":""}' : '[]');
else { process.stderr.write('unexpected request: ' + process.argv.slice(2).join(' ')); process.exit(1); }
`);
const hook = join(dir, 'preload.mjs');
writeFileSync(hook, `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
for (const name of ['spawn', 'spawnSync']) {
  const real = cp[name];
  cp[name] = (cmd, args, opts) => (cmd === 'gh' ? real(process.execPath, [${JSON.stringify(stub)}, ...args], opts) : real(cmd, args, opts));
}
syncBuiltinESMExports();
`);

/** Runs the crew in folder `kit` with this machine's folder `home`. */
// No test may reach the T3 Code of whoever runs it.
const T3 = { T3CODE_CLI_PATH: fakeT3(dir), T3CODE_HOME: join(dir, 't3'), FAKE_T3_LOG: join(dir, 't3.log'), FAKE_T3_REFUSES: 'No running T3 Code server uses it.' };
const crewIn = (kit, home, ...args) => crewWith(T3, kit, home, ...args);
const crewWith = (env, kit, home, ...args) =>
  new Promise((resolve) => {
    execFile(process.execPath, ['--import', pathToFileURL(hook).href, join(kit, 'bin', 'crew.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env, CREW_HOME: home }, windowsHide: true }, (e, out, err) => {
      const code = e ? e.code : 0;
      // What it printed is only read of one that worked: of another, what matters is why it did not.
      const json = () => (assert.equal(code, 0, err), JSON.parse(out));
      resolve({ code, err: err.trim(), json });
    });
  });

// A version that answers the trial's questions as a good one would, from a board kept in its own crew folder.
const answers = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2);
const file = (k) => process.env.CREW_HOME + '/' + k;
const get = (k) => (existsSync(file(k)) ? Number(readFileSync(file(k), 'utf8')) : null);
const set = (k, n) => (writeFileSync(file(k), String(n)), n);
const ok = (v) => { process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0); };
const [cmd, a] = args;
const me = fileURLToPath(import.meta.url).replace(/\\\\/g, '/');
if (cmd === 'task') args.includes('--here') ? ok({ claimed: args.includes('--mission') ? set('mission', 10) : set('chat', 9), here: true, mission: args.includes('--mission') }) : ok({ issue: args.includes('--job') ? set('job', 2) : set('task', 1) });
if (cmd === 'ask') ok({ question: set('question', 3) });
if (cmd === 'submit') ok({ pr: 'https://example.test/pull/' + set('pr', 4) });
if (cmd === 'review-start') ok({ sha: 'a'.repeat(40) });
if (cmd === 'verdict' && a !== '--job') ok({ v: set('approved', 1) });
if (cmd === 'next') ok({ actions: get('approved') ? [{ do: 'merge', pr: 4 }] : get('pr') ? [{ do: 'review', pr: 4 }] : [{ do: 'start', issue: 1 }] });
if (cmd === 'release') ok({ released: Number(a) });
if (cmd === 'update-branch') ok({ updated: false });
if (cmd === 'decide') ok({ left: Number(a) });
if (cmd === 'answer') ok({ recorded: [{ question: Number(a) }] });
if (cmd === 'asked') ok({ onBoard: [Number(a)] });
if (cmd === 'wait') ok({ waiting: Number(a), state: 'blocked' });
if (cmd === 'escalate') ok({ escalated: Number(a), state: 'blocked' });
if (cmd === 'role') ok({ builder: 'crew task --here', mission: 'crew note', hunter: 'crew hunt done' }[args[1]] ?? 'crew next');
if (cmd === 'note') ok({ noted: Number(a), round: 1 });
if (cmd === 'show') ok('That a note can be added.');
if (cmd === 'run' || cmd === 'run-round') ok('- crew cleanup');
if (cmd === 'run-ask') ok({ seen: {}, handIns: [] });
if (cmd === 'wake') ok(process.env.FAKE_NO_T3 ? { runBy: 'program' } : { runBy: 'thread', tickPrompt: 'Crew tick.' });
if (cmd === 'watch') ok({ standsStill: false });
if (cmd === 'run-hold' || cmd === 'run-cleanup') ok('');
if (cmd === 'engine') ok({ runBy: process.env.FAKE_NO_T3 ? 'program' : 'thread' });
if (cmd === 'after-merge') ok({ opened: false });
if (cmd === 'agent') {
  if (a === 'start') ok({ ref: 'run-1', thread: 'thread-1', started: set('agent', 1) });
  if (a === 'stop') ok({ stopped: 'run-1', now: set('agent', 2) });
  ok({ state: get('agent') === 1 ? 'working' : 'ended', said: ['AT WORK'] });
}
if (cmd === 'brief') ok(args.includes('--start') ? 'node "' + me + '" brief ' + a : '#1 #2 #3 #4 RESULT: pr= RESULT: approved RESULT: report=done RESULT: ok RESULT: nothing crew role hunter crew round done crew decide');
ok({});
`;

/** Crew's own repository with version v1.0.0, a stand-in that passes its trial, and a checkout that runs this code. */
const origin = join(dir, 'origin');
mkdirSync(origin);
for (const f of ['bin', 'lib', 'roles', 'package.json']) cpSync(join(KIT, f), join(origin, f), { recursive: true });
const commit = (message) => {
  git(origin, 'add', '-A');
  git(origin, 'commit', '-q', '-m', message);
};
git(origin, 'init', '-q', '-b', 'main');
commit('this code');
const checkout = join(dir, 'a checkout');
// By an address, as from GitHub. From a path git makes hard links, and then the clones of upgrades that run side by side
// share their files: deleting one clone makes the files of the others writable, and git gives up on a clone whose files
// change meanwhile ("hardlink different from source").
git(dir, 'clone', '-q', pathToFileURL(origin).href, checkout);
writeFileSync(join(origin, 'bin', 'crew.mjs'), answers);
commit('a version');
git(origin, 'tag', 'v1.0.0');

const machine = (name, settings) => {
  const home = join(dir, name);
  mkdirSync(home);
  writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: settings }));
  const pointer = join(home, 'version.json');
  return { home, inUse: () => (existsSync(pointer) ? JSON.parse(readFileSync(pointer, 'utf8')) : null) };
};

test('without T3 Code crew upgrade tries an agent of Claude Code, and the crew in use stops what the version left at work', async () => {
  const m = machine('no t3', { sandbox: 'acme/sandbox' });
  const sandbox = join(dir, 'no t3 checkout');
  git(dir, 'init', '-q', sandbox);
  mkdirSync(join(m.home, 'projects'));
  writeFileSync(join(m.home, 'projects', 'acme__sandbox.json'), JSON.stringify({ folder: forward(sandbox) }));
  const r = await crewWith(noT3(join(dir, 'nobody')), checkout, m.home, 'upgrade', '--try');
  assert.equal(r.code, 0, r.err);
  const { steps, skipped, tidied } = r.json().tried;
  assert.ok(steps.some((s) => s.step === 'stop it'));
  // The crew in use looked for one in the version's own folder, found none, and said so without a complaint.
  assert.deepEqual([skipped, tidied], [undefined, true]);
});

test('crew upgrade moves to a version that passed on the sandbox, and stays where it is when the next one has a broken planner', async () => {
  const none = machine('no sandbox', {});
  const careful = machine('careful', { sandbox: 'acme/sandbox' });
  const automatic = machine('automatic', { sandbox: 'acme/sandbox', autoUpgrade: true });
  // The program runs a project here. The sandbox's record says where its checkout is.
  const program = machine('program', { sandbox: 'acme/sandbox' });
  const sandbox = join(dir, 'sandbox checkout');
  git(dir, 'init', '-q', sandbox);
  mkdirSync(join(program.home, 'projects'));
  writeFileSync(join(program.home, 'projects', 'acme__tools.json'), JSON.stringify({ runBy: 'program' }));
  writeFileSync(join(program.home, 'projects', 'acme__sandbox.json'), JSON.stringify({ folder: forward(sandbox) }));
  const [unnamed, tried, moved, withAgent, asked] = await Promise.all([
    crewIn(checkout, none.home, 'upgrade'),
    crewIn(checkout, careful.home, 'upgrade', '--try'),
    crewIn(checkout, automatic.home, 'upgrade', '--try'),
    crewIn(checkout, program.home, 'upgrade', '--try'),
    crewIn(checkout, machine('asked', { sandbox: 'acme/sandbox' }).home, 'upgrade', '--try', '--agent'),
  ]);
  for (const r of [tried, moved, withAgent]) assert.equal(r.code, 0, r.err);
  const { steps, skipped } = withAgent.json().tried;
  assert.ok(steps.some((s) => s.step === 'stop it'));
  assert.equal(skipped, undefined);
  assert.match(tried.json().tried.skipped[0], /^start and stop an agent: skipped/);
  // With --agent it is tried anywhere, and here nobody ever used the sandbox's checkout.
  assert.equal(asked.code, 1, asked.err);
  assert.match(asked.err, /failed its trial .* at "start an agent"[^]*folder of the sandbox project/);
  assert.equal(unnamed.code, 1, unnamed.err);
  assert.match(unnamed.err, /names no sandbox project/);
  assert.equal(none.inUse(), null);

  assert.equal(tried.json().moved, false);
  assert.equal(tried.json().tried.version, 'v1.0.0');
  assert.equal(careful.inUse(), null, '--try leaves the machine where it is');

  assert.equal(moved.json().to, 'v1.0.0', 'unless its settings say to move');
  const before = automatic.inUse();
  assert.equal(before.current, 'v1.0.0');

  // The next version is this code, with a planner that does not even load.
  cpSync(join(KIT, 'bin', 'crew.mjs'), join(origin, 'bin', 'crew.mjs'));
  writeFileSync(join(origin, 'lib', 'plan.mjs'), 'export const plan = (;\n');
  commit('broken');
  git(origin, 'tag', 'v1.0.1');
  // By this code itself: the version in use here is only a stand-in, without an `upgrade` of its own.
  const refused = await crewIn(KIT, automatic.home, 'upgrade');
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /Version v1\.0\.1 failed its trial on the sandbox project/);
  assert.match(refused.err, /This machine still runs v1\.0\.0/);
  assert.match(refused.err, /SyntaxError/);
  assert.deepEqual(automatic.inUse(), before);
});
