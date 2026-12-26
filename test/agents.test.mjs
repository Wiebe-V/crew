// The calls on agents (lib/agents.mjs) against a stand-in for `t3`: what is run, what is read from the answer, and that a
// refusal or no answer is a CrewError. The answers are those T3 Code gave when the calls were tried for real.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { LOOK_AGAIN_MS, installWorkflow, keepWorkflow, stateOf, t3Agents } from '../lib/agents.mjs';
import { KIT } from '../lib/briefs.mjs';
import { blockedReason } from '../lib/model.mjs';
import { carryOut, stepsOf } from '../lib/run.mjs';
import { CrewError } from '../lib/sh.mjs';
import { TooLongError, t3, t3Command } from '../lib/t3.mjs';

const dir = mkdtempSync(join(tmpdir(), 'crew-agents-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const OURS = readFileSync(`${KIT}/templates/crew-agent.workflow.ts`, 'utf8');
const THREAD = 'workflow:t1';
const runId = (n) => String(n).padStart(32, '0');
const small = { provider: 'p', model: 'small', effort: 'low' };
const FAR = 'env-far';

/**
 * A T3 Code with threads and runs. `threads[id]` is the list of statuses the next looks find, the last of which stays; a
 * status is a word or a whole thread. `on(args, input)` may answer a call itself: `{ code, out, err }`, or nothing.
 * `away` are the threads on the linked machine FAR, which only a helper can read, `loads` what it hears of the load of a
 * machine by its id, and `says(brief)` what a helper answers instead. `link` is how FAR stands in the list of machines.
 */
function server({ threads = {}, on = () => null, helped = () => {}, away = {}, loads = {}, says = () => undefined, link = ['reachable'] } = {}) {
  const calls = [];
  const slept = [];
  const runs = new Map();
  const sent = {};
  const ok = (value) => ({ code: 0, out: JSON.stringify(value), err: '' });
  const no = (err) => ({ code: 1, out: '', err });
  const next = (list) => (list.length > 1 ? list.shift() : list[0]);
  const asThread = (now) => (typeof now === 'string' ? { status: now } : now);
  const helperSays = (brief) => {
    const own = says(brief);
    if (own !== undefined) return own;
    const [, tool] = /Call `(\w+)`/.exec(brief);
    const id = /threadId "([^"]+)"/.exec(brief)?.[1];
    if (tool === 't3_environment_read') return JSON.stringify({ environmentId: /environmentId "([^"]+)"/.exec(brief)?.[1], machine: loads[/environmentId "([^"]+)"/.exec(brief)?.[1]] });
    if (tool !== 't3_thread_read') return '{"status":"interrupt_requested"}';
    if (!brief.includes(`environmentId "${FAR}"`) || !away[id]) return '{"_tag":"OrchestratorMcpFailure","code":"thread_not_found","message":"Thread is no longer available."}';
    const thread = asThread(next(away[id]));
    if (brief.includes('"pendingBackgroundTasks": <how many')) {
      const last = (sent[id] ?? []).findLast((i) => i.type === 'assistant_message')?.text ?? null;
      return JSON.stringify({ threadId: id, status: thread.status, pendingRequestCount: thread.pendingRequestCount ?? 0, pendingBackgroundTasks: thread.pendingBackgroundTasks?.length ?? 0, ...(brief.includes('"last"') ? { last: last?.split('\n').findLast((l) => l.includes('RESULT:')) ?? last } : {}) });
    }
    // As a model gives it now and then.
    return `\`\`\`json\n${JSON.stringify({ thread: { threadId: id, pendingRequestCount: 0, activeRunId: thread.status === 'running' ? 'run:1' : null, ...thread }, items: sent[id] ?? [] })}\n\`\`\``;
  };
  const t3 = async (args, { input } = {}) => {
    const given = args.filter((a) => a !== '--json');
    calls.push(input === undefined ? given : [...given, { stdin: input }]);
    const special = on(given, input);
    if (special) return special;
    const [what, verb, id] = given;
    if (what === 'workflow' && verb === 'start') {
      const key = given[given.indexOf('--key') + 1];
      const payload = JSON.parse(given[given.indexOf('--input') + 1]);
      if (!runs.has(key)) {
        const helper = payload.title.startsWith('helper: ');
        runs.set(key, { runId: runId(runs.size + 1), status: helper ? 'completed' : 'running', detail: null, result: null, endedAt: helper ? 'now' : null, threadId: payload.thread?.threadId ?? (helper ? 'workflow:h' : THREAD), environmentId: payload.environment ?? payload.thread?.environment ?? null });
        if (helper) helped(payload.brief, { threads, sent, away });
        if (helper) runs.get(key).result = { outcome: 'done', value: helperSays(payload.brief) };
      }
      return ok({ run: runs.get(key), steps: [] });
    }
    if (what === 'workflow' && verb === 'show') {
      const run = [...runs.values()].find((r) => r.runId === id);
      return run ? ok({ run, steps: run.threadId ? [{ threadId: run.threadId, environmentId: run.environmentId ?? null }] : [] }) : no(`Workflow run ${id} was not found.`);
    }
    if (what === 'thread' && verb === 'show') {
      const list = threads[id];
      if (!list) return no(`Thread ${id} is no longer available. Thread ids belong to one environment: for a thread on a linked one, ...`);
      const thread = asThread(next(list));
      return ok({ thread: { pendingRequestCount: 0, activeRunId: thread.status === 'running' ? 'run:1' : null, ...thread }, messages: sent[id] ?? [] });
    }
    if (what === 'thread' && verb === 'start') return ok({ threadId: 'opened-1' });
    if (what === 'environment' && verb === 'list') return ok([{ environmentId: FAR, status: next(link), lastError: null }].filter((e) => e.status));
    if (what === 'workflow' && verb === 'cancel') {
      const run = [...runs.values()].find((r) => r.runId === id && r.environmentId);
      if (run) Object.assign(run, { status: 'cancelled', endedAt: 'now' });
    }
    return ok([]);
  };
  const agents = (more = {}) => t3Agents({ repo: 'acme/tools', project: 'C:/work/tools', base: 'main', helper: small, t3, sleep: async (ms) => void slept.push(ms), now: () => 1000, install: () => calls.push(['install']), ...more });
  const verbs = () => calls.map((c) => c.slice(0, 2).join(' '));
  const started = () => calls.filter((c) => c[1] === 'start' && c[0] === 'workflow').map((c) => ({ key: c[c.indexOf('--key') + 1], ...JSON.parse(c[c.indexOf('--input') + 1]) }));
  return { agents, calls, slept, runs, verbs, started, t3 };
}

const refused = (err) => ({ code: 1, out: '', err });
const silent = { code: null, out: '', err: '' };
const background = { status: 'waiting', pendingBackgroundTasks: [{ taskId: 'b', awaited: true }] };
// The same, as T3 Code gives it as often: the turn is over, and nothing says that the agent will be woken.
const unmarked = { status: 'completed', pendingBackgroundTasks: [{ taskId: 'b', runId: 'r', kind: 'command', description: 'Run 40-second delay in background' }] };
const START = { title: '#12 Add the field', role: 'implementation', message: 'Read your brief.\nAll of it.', target: { providerInstanceId: 'p', model: 'm', options: { effort: 'high' } }, attempt: '2026-01-01T12:00:00Z' };

// ---- start ------------------------------------------------------------------------------------------------------------

test('start: a run of the workflow, in a worktree from the base branch, with the model and effort asked for', async () => {
  const s = server();
  assert.deepEqual(await s.agents().start(START), { ref: runId(1), thread: THREAD });
  assert.deepEqual(s.calls[0].slice(0, 3), ['workflow', 'start', 'crew-agent']);
  const [{ key, made, tag, timeout, ...input }] = s.started();
  assert.deepEqual(input, { title: START.title, brief: START.message, project: 'C:/work/tools', base: 'main', permissions: 'full-access', model: { instanceId: 'p', model: 'm', options: [{ id: 'effort', value: 'high' }] } });
  assert.ok(key.includes('acme/tools') && key.includes(START.title));
  assert.equal(made, 5);
  // How it is found again without starting it.
  assert.equal(tag, key);
  assert.ok(timeout);
  // Without a model of its own the agent takes what is usual in the project.
  const usual = server();
  await usual.agents().start({ ...START, target: undefined });
  assert.equal('model' in usual.started()[0], false);
});

test('a start that got no answer is tried again with the same key, and the next attempt has another', async () => {
  let silentOnce = 1;
  const s = server({ on: (args) => (args[1] === 'start' && silentOnce-- > 0 ? silent : null) });
  const agents = s.agents();
  const one = await agents.start(START);
  assert.deepEqual(await agents.start(START), one);
  await agents.start({ ...START, attempt: '2026-01-01T13:00:00Z' });
  const keys = s.started().map((x) => x.key);
  assert.equal(keys.length, 4);
  assert.equal(new Set(keys.slice(0, 3)).size, 1);
  assert.notEqual(keys[3], keys[0]);
  assert.equal(s.runs.size, 2);
});

test('a start waits for T3 Code to load the workflow, and gives up on any other refusal at once', async () => {
  for (const err of ['This server defines no workflows yet. Add a file to the workflows folder of its T3 home.', 'No workflow named crew-agent is registered.', 'The payload does not fit workflow crew-agent: Expected 1\n  at ["made"]']) {
    let left = 1;
    const s = server({ on: (args) => (args[1] === 'start' && left-- > 0 ? refused(err) : null) });
    assert.equal((await s.agents().start(START)).thread, THREAD, err);
  }
  const s = server({ on: (args) => (args[1] === 'start' ? refused('Something else.') : null) });
  await assert.rejects(s.agents().start(START), (e) => e instanceof CrewError && /Something else/.test(e.message));
  assert.equal(s.calls.length, 1);
  const never = server({ on: () => silent });
  await assert.rejects(never.agents().start(START), (e) => e instanceof CrewError && /no answer in time/.test(e.message));
});

test('a run without an agent in it is cancelled and a CrewError, and its key is not used for the next try', async () => {
  const over = { status: 'completed', result: { outcome: 'failed', reason: 'no such model' }, endedAt: 'now', threadId: null };
  const s = server();
  s.runs.set(`acme/tools start ${START.title} ${START.attempt}`, { runId: runId(1), ...over });
  s.runs.set(`acme/tools start ${START.title} ${START.attempt} /2`, { runId: runId(2), status: 'paused', detail: 'Invalid Input', result: null, endedAt: null, threadId: null });
  await assert.rejects(s.agents().start(START), (e) => e instanceof CrewError && /started no agent: Invalid Input/.test(e.message));
  assert.deepEqual(s.calls.at(-1).slice(0, 3), ['workflow', 'cancel', runId(2)]);
});

/** Answers the calls `workflow show` in turn: true as usual, false not at all. After the last one, as the last. */
const shows = (...answers) => {
  let i = 0;
  return (args) => (args[0] === 'workflow' && args[1] === 'show' && !answers[Math.min(i++, answers.length - 1)] ? silent : null);
};

test('one look without an answer after a start is no failure: the same agent is given, and nothing is started twice', async () => {
  for (const missed of [silent, refused('fetch failed'), { code: 0, out: 'not json', err: '' }]) {
    let left = 2;
    const s = server({ on: (args) => (args[1] === 'show' && left-- > 0 ? missed : null) });
    assert.deepEqual(await s.agents().start(START), { ref: runId(1), thread: THREAD });
    assert.equal(s.runs.size, 1);
    assert.equal(s.verbs().includes('workflow cancel'), false);
  }
  // A rework: its message is under way in the old thread, so no new worker may start beside it.
  const s = server({ threads: { [THREAD]: ['completed'] }, on: shows(false, true) });
  const { calls, failed } = await steps(s.agents(), { do: 'rework', pr: 40, issue: 12, title: 'x', reason: 'review', thread: THREAD, attempt: 'a' });
  assert.deepEqual(failed, []);
  assert.deepEqual(calls.slice(1), [`claim 12 --rework --reason review --ref ${runId(1)} --thread ${THREAD}`]);
  assert.equal(s.runs.size, 1);
});

test('a start that is given up has had its run cancelled, also when the cancel needs a second try', async () => {
  const s = server({ on: shows(false) });
  await assert.rejects(s.agents().start(START), (e) => e instanceof CrewError && /started no agent: .*no answer in time/.test(e.message));
  assert.deepEqual(s.calls.at(-1).slice(0, 3), ['workflow', 'cancel', runId(1)]);
  for (const missed of [silent, refused('fetch failed')]) {
    let cancels = 0;
    const slow = server({ on: (args) => (args[1] === 'show' ? silent : args[1] === 'cancel' && (cancels += 1) === 1 ? missed : null) });
    await assert.rejects(slow.agents().start(START), CrewError);
    assert.equal(cancels, 2);
  }
});

// ---- look -------------------------------------------------------------------------------------------------------------

test('look: by the thread, or by the run when no thread is known', async () => {
  const s = server({ threads: { [THREAD]: ['running'], 'thread:engine': ['running'] } });
  const agents = s.agents();
  const { ref } = await agents.start(START);
  assert.deepEqual(await agents.look({ ref }), { state: 'working' });
  // One that the engine's thread started: its ref means nothing here, its thread does.
  assert.deepEqual(await agents.look({ ref: 'node:delegated-task:x', thread: 'thread:engine' }), { state: 'working' });
  assert.deepEqual(s.calls.at(-1).slice(0, 3), ['thread', 'show', 'thread:engine']);
  await assert.rejects(agents.look({ ref: 'node:delegated-task:x' }), CrewError);
});

test('an agent has ended only when two looks in a row say so', async () => {
  // As when T3 Code restarts: the turn is cancelled, and a moment later the agent goes on in a new one.
  const s = server({ threads: { [THREAD]: ['cancelled', 'running'] } });
  assert.deepEqual(await s.agents().look({ thread: THREAD }), { state: 'working' });
  assert.deepEqual(s.slept, [LOOK_AGAIN_MS]);
  for (const over of ['completed', 'interrupted', 'failed', 'cancelled']) {
    const t = server({ threads: { [THREAD]: [over] } });
    assert.deepEqual(await t.agents().look({ thread: THREAD }), { state: 'ended' });
    assert.equal(t.calls.length, 2, over);
  }
  assert.deepEqual(await server().agents().look({ thread: 'gone' }), { state: 'ended' });
  assert.deepEqual(await server().agents().look({ ref: runId(9) }), { state: 'ended' });
});

test('one that waits for a background command works, one that waits for a person waits, and an unknown state is an error', () => {
  assert.equal(stateOf(background), 'working');
  assert.equal(stateOf({ status: 'completed', pendingBackgroundTasks: [{ awaited: true }] }), 'working');
  assert.equal(stateOf(unmarked), 'working');
  assert.equal(stateOf({ status: 'completed', pendingBackgroundTasks: [] }), 'ended');
  assert.equal(stateOf({ status: 'running', pendingRequestCount: 1 }), 'waiting');
  assert.equal(stateOf({ status: 'preparing', pendingRequestCount: 0 }), 'working');
  assert.throws(() => stateOf({ status: 'dreaming' }), CrewError);
});

test('look at one whose turn is over while its command runs: it works, also when the command starts to show in between', async () => {
  const s = server({ threads: { [THREAD]: [unmarked] } });
  assert.deepEqual(await s.agents().look({ thread: THREAD }), { state: 'working' });
  assert.deepEqual(await server({ threads: { [THREAD]: ['completed', unmarked] } }).agents().look({ thread: THREAD }), { state: 'working' });
  // So a silent worker that waits this way keeps its task.
  const check = await steps(s.agents(), { do: 'check', role: 'worker', issue: 1, title: 'x', ref: runId(1), thread: THREAD });
  assert.deepEqual(check.calls, [`claim 1 --ref ${runId(1)}`]);
});

test('T3 Code that does not answer or is not running is an error, never an agent that ended', async () => {
  for (const answer of [silent, refused('No running T3 Code server uses C:\\x. Start T3 Code, then retry.'), { code: 0, out: 'not json', err: '' }]) {
    const agents = server({ on: () => answer }).agents();
    for (const call of [() => agents.start(START), () => agents.look({ thread: THREAD }), () => agents.stop({ ref: runId(1), thread: THREAD }), () => agents.message({ threadId: THREAD, message: 'm' }), () => agents.openThread({ title: 't', message: 'm' }), () => agents.ready()]) {
      await assert.rejects(call, CrewError);
    }
  }
});

/** Does an action by its steps, with crew commands that only note what was asked. */
async function steps(agents, action) {
  const calls = [];
  const done = await carryOut(stepsOf(action, { repo: 'acme/tools' }), { agents, crew: async (args) => (calls.push(args.join(' ')), args.includes('--start') ? 'Read your brief.' : '{"at":"2026-01-01T12:00:00.000Z"}'), wait: () => {} });
  return { calls, ...done };
}

test('a `t3` that is missing says nothing about an agent: it has not ended, and no stop is reported', async () => {
  const before = process.env.T3CODE_CLI_PATH;
  process.env.T3CODE_CLI_PATH = join(dir, 'nowhere', 't3.cmd');
  try {
    // The real command, with its real error.
    const agents = server().agents({ t3 });
    const missing = (e) => e instanceof CrewError && /`t3` was not found/.test(e.message);
    await assert.rejects(agents.look({ ref: runId(1), thread: THREAD }), missing);
    await assert.rejects(agents.look({ ref: runId(1) }), missing);
    for (const ref of [runId(1), 'node:x']) await assert.rejects(agents.stop({ ref, thread: THREAD }), missing);
    // So the work of a silent worker is not given away, and a cancelled task not put back.
    const check = await steps(agents, { do: 'check', role: 'worker', issue: 1, title: 'x', ref: runId(1), thread: THREAD });
    assert.deepEqual([check.calls, check.failed.length], [[], 1]);
    const stop = await steps(agents, { do: 'stop', issue: 1, title: 'x', refs: ['node:x'], threads: [THREAD] });
    assert.deepEqual([stop.calls, stop.failed.length], [[], 1]);
  } finally {
    if (before === undefined) delete process.env.T3CODE_CLI_PATH;
    else process.env.T3CODE_CLI_PATH = before;
  }
  // Nor does any other failure that happens to use such words.
  const agents = server({ on: () => refused('The provider was not found.') }).agents();
  await assert.rejects(agents.look({ thread: THREAD }), CrewError);
});

test('said: what the agent itself has said; going: the runs of crew that have not ended, by the start of their title', async () => {
  const messages = [{ role: 'user', text: 'AT WORK?' }, { role: 'assistant', text: 'AT WORK' }, { role: 'assistant', text: null }];
  const runs = [
    { runId: runId(1), workflow: 'crew-agent', title: 'Trial, v1: an agent', endedAt: null },
    { runId: runId(2), workflow: 'crew-agent', title: 'Trial, v1: an agent', endedAt: 'now' },
    { runId: runId(3), workflow: 'theirs', title: 'Trial, v1: an agent', endedAt: null },
    { runId: runId(4), workflow: 'crew-agent', title: '#12 Trial', endedAt: null },
  ];
  const s = server({ on: ([what, verb]) => (verb === 'list' ? { code: 0, out: JSON.stringify(runs), err: '' } : what === 'thread' ? { code: 0, out: JSON.stringify({ thread: { status: 'running' }, messages }), err: '' } : null) });
  assert.deepEqual(await s.agents().said({ thread: THREAD }), ['AT WORK', '']);
  assert.deepEqual(await s.agents().going('Trial'), [{ ref: runId(1) }]);
  assert.deepEqual(await server().agents().said({ thread: 'gone' }), []);
});

// ---- stop -------------------------------------------------------------------------------------------------------------

/** T3 Code's list of runs: `lists` are the answers without a tag, the last of which stays; `tagged` that with one. */
const listing = (tagged, lists = [[]]) => (args) => (args[1] === 'list' && args[0] === 'workflow' ? { code: 0, out: JSON.stringify(args.includes('--tag') ? tagged : lists.length > 1 ? lists.shift() : lists[0]), err: '' } : null);
const NAME = 'acme/tools start #12 2026-01-01T12:00:00Z';
const LOOKED = { work: 'start #12', attempt: START.attempt };
const named = (n, over = {}) => ({ runId: runId(n), workflow: 'crew-agent', version: 4, title: START.title, endedAt: null, tags: [NAME], ...over });

test('stopStarted: the agent of a start is found by the name it was given, and stopped; none is started, also when there is none', async () => {
  const started = server();
  await started.agents().start({ ...START, work: LOOKED.work });
  assert.equal(started.started()[0].tag, NAME);

  const none = server({ on: listing([]) });
  assert.deepEqual(await none.agents().stopStarted(LOOKED), {});
  assert.deepEqual(none.calls, [['workflow', 'list', '--limit', '500'], ['workflow', 'list', '--tag', NAME]]);

  // The run may be over while its agent goes on: only the thread says that it stopped.
  for (const endedAt of [null, 'now']) {
    const s = server({ on: listing([named(1, { endedAt })]), threads: { [THREAD]: ['running', 'interrupted'] } });
    s.runs.set(NAME, { ...named(1, { endedAt }), threadId: THREAD });
    assert.deepEqual(await s.agents().stopStarted(LOOKED), {});
    assert.ok(s.calls.some((c) => c[1] === 'cancel' && c[2] === runId(1)));
    assert.equal(s.started().length, 0);
  }
  const goes = server({ on: listing([named(1)]), threads: { [THREAD]: ['running'] } });
  goes.runs.set(NAME, { ...named(1), threadId: THREAD });
  await assert.rejects(goes.agents().stopStarted(LOOKED), /goes on/);
});

test('stopStarted: a run with another name is never touched, whatever T3 Code lists', async () => {
  const theirs = [named(1, { tags: ['acme/tools-two start #12 2026-01-01T12:00:00Z'] }), named(2, { tags: [`${NAME}0`] }), named(3, { tags: undefined, version: 3 }), named(4, { workflow: 'theirs' })];
  const s = server({ on: listing(theirs, [theirs]) });
  assert.deepEqual(await s.agents().stopStarted(LOOKED), {});
  assert.deepEqual(s.verbs(), ['workflow list', 'workflow list']);
});

test('stopStarted: a run that has not begun has no name yet, so it is waited for, and is no answer when that takes long', async () => {
  const fresh = named(1, { tags: undefined });
  const s = server({ on: listing([named(1)], [[fresh], [fresh], [named(1)]]) });
  s.runs.set(NAME, { ...named(1), threadId: null, environmentId: 'here' });
  assert.deepEqual(await s.agents().stopStarted(LOOKED), {});
  assert.equal(s.verbs().filter((v) => v === 'workflow list').length, 4);
  const stuck = server({ on: listing([], [[fresh]]) });
  await assert.rejects(stuck.agents().stopStarted(LOOKED), (e) => e instanceof CrewError && /not begun yet/.test(e.message));
  await assert.rejects(server({ on: () => silent }).agents().stopStarted(LOOKED), CrewError);
  // The second answer is the one that matters.
  await assert.rejects(server({ on: (args) => (args.includes('--tag') ? silent : null) }).agents().stopStarted(LOOKED), CrewError);
});

test('stopStarted: an agent on another machine is found here and stopped there; not on a machine the settings do not name', async () => {
  const far = () => {
    const s = server({ on: listing([named(1)]), away: { [THREAD]: ['running'] }, helped: (brief, { away }) => brief.includes('t3_thread_interrupt') && (away[THREAD] = ['interrupted']) });
    s.runs.set(NAME, { ...named(1), status: 'running', threadId: THREAD, environmentId: FAR });
    return s;
  };
  const s = far();
  assert.deepEqual(await s.agents({ hosts: [{ name: 'attic-box', environmentId: FAR }] }).stopStarted(LOOKED), {});
  assert.match(s.started()[0].brief, /`t3_thread_interrupt` with environmentId "env-far", threadId "workflow:t1", stop true/);
  assert.ok(s.started().every((r) => r.title.startsWith('helper: ')));
  const unnamed = far();
  await assert.rejects(unnamed.agents().stopStarted(LOOKED), /machine\.hosts/);
  assert.equal(unnamed.verbs().includes('workflow cancel'), false);
});

test('stop: the run is cancelled, and that is enough when the thread then says so', async () => {
  const s = server({ threads: { [THREAD]: ['running', 'interrupted'] } });
  assert.deepEqual(await s.agents().stop({ ref: runId(1), thread: THREAD }), {});
  assert.deepEqual(s.verbs(), ['workflow cancel', 'thread show', 'thread show', 'thread show']);
  assert.equal(s.calls[0][2], runId(1));
});

test('a cancel that leaves the thread waiting or running leads to a helper, on the small model, in the project itself', async () => {
  for (const left of [background, unmarked, 'running']) {
    const s = server({ threads: { [THREAD]: [left] }, helped: (brief, { threads }) => (threads[THREAD] = ['interrupted']) });
    assert.deepEqual(await s.agents().stop({ ref: runId(7), thread: THREAD }), {});
    const [helper] = s.started();
    assert.match(helper.brief, /`t3_thread_interrupt` with threadId "workflow:t1", stop true/);
    assert.deepEqual(helper.model, { instanceId: 'p', model: 'small', options: [{ id: 'effort', value: 'low' }] });
    assert.equal(helper.base, undefined);
    assert.ok(s.verbs().indexOf('workflow cancel') < s.verbs().indexOf('workflow start'));
    // Two looks after the helper, whatever it said.
    assert.deepEqual(s.verbs().slice(-2), ['thread show', 'thread show']);
  }
});

test('a stop is not reported while the thread goes on, whatever the cancel and the helper say', async () => {
  // The last one: the turn is broken off, and the command that wakes the agent still runs.
  for (const left of ['running', background, unmarked, { ...unmarked, status: 'interrupted' }]) {
    const s = server({ threads: { [THREAD]: [left] } });
    await assert.rejects(s.agents().stop({ ref: runId(7), thread: THREAD }), (e) => e instanceof CrewError && /goes on.*interrupt_requested/.test(e.message));
    assert.equal(s.started().length, 1);
  }
});

test('stop of an agent the engine thread started: there is no run to cancel, so a helper does it; one that has ended needs none', async () => {
  const s = server({ threads: { 'thread:e': ['running'] }, helped: (brief, { threads }) => (threads['thread:e'] = ['interrupted']) });
  await s.agents().stop({ ref: 'node:delegated-task:x', thread: 'thread:e' });
  assert.equal(s.verbs().includes('workflow cancel'), false);
  assert.equal(s.started().length, 1);
  const over = server({ threads: { 'thread:e': ['completed'] } });
  await over.agents().stop({ ref: 'node:delegated-task:x', thread: 'thread:e' });
  assert.equal(over.started().length, 0);
});

test('one look without an answer while a helper works is no failure, and a helper that is given up is cancelled', async () => {
  const s = server({ threads: { 'thread:e': ['running'] }, on: shows(true, false, true), helped: (brief, { threads }) => (threads['thread:e'] = ['interrupted']) });
  assert.deepEqual(await s.agents().stop({ ref: 'node:x', thread: 'thread:e' }), {});
  assert.equal(s.started().length, 1);
  assert.equal(s.verbs().includes('workflow cancel'), false);
  // Its thread was seen, and then nothing more.
  const lost = server({ threads: { 'thread:e': ['running'] }, on: shows(true, false) });
  await assert.rejects(lost.agents().stop({ ref: 'node:x', thread: 'thread:e' }), (e) => e instanceof CrewError && /goes on.*no answer in time/.test(e.message));
  assert.deepEqual(lost.calls.find((c) => c[1] === 'cancel').slice(0, 3), ['workflow', 'cancel', runId(1)]);
});

// ---- message ----------------------------------------------------------------------------------------------------------

test('message to an agent that has ended: a new run in its thread', async () => {
  const s = server({ threads: { [THREAD]: ['completed'] } });
  assert.deepEqual(await s.agents().message({ threadId: THREAD, message: 'Rework it.', attempt: 'a' }), { ref: runId(1) });
  const [{ thread, brief, project, base }] = s.started();
  assert.deepEqual([thread, brief, project, base], [{ threadId: THREAD }, 'Rework it.', undefined, undefined]);
});

test('message to an agent at work: a helper steers it, and it counts once it is in the thread', async () => {
  const text = 'New directions:\nuse "blue".';
  const arrives = (brief, { sent }) => (sent[THREAD] = [{ role: 'user', text: 'New directions:  use "blue".' }]);
  const s = server({ threads: { [THREAD]: ['running'] }, helped: arrives });
  assert.deepEqual(await s.agents().message({ threadId: THREAD, message: text }), { ref: THREAD });
  assert.match(s.started()[0].brief, /`t3_thread_send` with threadId "workflow:t1", mode "steer"/);
  assert.ok(s.started()[0].brief.includes(`\n${text}\n`));
  const lost = server({ threads: { [THREAD]: ['running'] } });
  await assert.rejects(lost.agents().message({ threadId: THREAD, message: text }), (e) => e instanceof CrewError && /did not arrive/.test(e.message));
});

test('message to an agent that only waits for a command in the background: a new turn, since T3 Code steers a running one only', async () => {
  for (const waits of [background, unmarked]) {
    const s = server({ threads: { [THREAD]: [waits] } });
    assert.deepEqual(await s.agents().message({ threadId: THREAD, message: 'Rework it.', attempt: 'a' }), { ref: runId(1) });
    assert.deepEqual(s.started().map((x) => x.thread), [{ threadId: THREAD }]);
  }
  // Its turn ends while the helper is on its way.
  const s = server({ threads: { [THREAD]: ['running'] }, helped: (brief, { threads }) => (threads[THREAD] = [unmarked]) });
  assert.deepEqual(await s.agents().message({ threadId: THREAD, message: 'Rework it.', attempt: 'a' }), { ref: runId(2) });
  assert.deepEqual(s.started().map((x) => x.thread), [undefined, { threadId: THREAD }]);
});

test('a text too long for the command line goes through stdin, whole', async () => {
  const text = 'x'.repeat(20_000);
  for (const state of ['running', 'completed']) {
    const s = server({ threads: { [THREAD]: [state] }, on: (args) => { if (args[1] === 'start') throw new TooLongError('too long'); return null; } });
    assert.deepEqual(await s.agents().message({ threadId: THREAD, message: text }), { ref: THREAD });
    assert.deepEqual(s.calls.at(-1), ['thread', 'send', THREAD, '-', { stdin: text }]);
  }
});

// ---- the rest ---------------------------------------------------------------------------------------------------------

test('openThread: an ordinary thread in the project, with its message through stdin', async () => {
  const s = server();
  const agents = s.agents();
  assert.deepEqual(await agents.openThread({ title: 'Questions for you', message: 'Two\nlines' }), { thread: 'opened-1' });
  assert.deepEqual(s.calls[0], ['thread', 'start', 'C:/work/tools', '-', '--title', 'Questions for you', { stdin: 'Two\nlines' }]);
  await agents.openThread({ title: 'Round', message: 'm', modelSelection: { instanceId: 'p', model: 'm', options: { effort: 'high' } } });
  assert.deepEqual(s.calls[1].slice(6, -1), ['--provider', 'p', '--model', 'm', '--option', 'effort=high']);
  assert.deepEqual(await agents.ungroup({ threadId: 'opened-1' }), {});
  assert.equal(s.calls.length, 2);
});

test('openThread after a reservation that lapsed: the thread opened for it is found, and no other taken for it', async () => {
  const lapsed = ['2026-01-01T11:00:00.000Z', '2026-01-01T12:00:00.000Z'];
  const opened = (threadId, createdAt, title = 'Round') => ({ threadId, title, createdAt });
  const asked = async (threads, known) => {
    const s = server({ on: ([what, verb]) => (what === 'thread' && verb === 'list' ? { code: 0, out: JSON.stringify(threads), err: '' } : null) });
    return (await s.agents().openThread({ title: 'Round', message: 'm', lapsed, known })).thread;
  };
  const its = opened('its', '2026-01-01T12:00:04.000Z');
  assert.equal(await asked([opened('x', '2026-01-01T12:00:03.000Z', 'Something else'), its]), 'its');
  // From before it, long after it, or on the board already: then this one was never opened.
  assert.equal(await asked([opened('old', '2026-01-01T11:59:59.000Z'), opened('late', '2026-01-01T12:30:00.000Z')]), 'opened-1');
  assert.equal(await asked([its], ['its']), 'opened-1');
});

// ---- an agent on another machine --------------------------------------------------------------------------------------

const AWAY = { threadId: 'mcp:launch:a1' };
const farTarget = { environmentId: FAR, projectId: 'proj-9', providerInstanceId: 'there', model: 'm', options: { effort: 'high' } };
const farStart = { ...START, work: 'rework #12', target: farTarget };
const briefs = (s) => s.started().map((x) => x.brief);
const refusal = (e) => e instanceof CrewError;

test('start there: the same workflow with its machine, and the project and model it has there; the key holds as here', async () => {
  const s = server();
  assert.deepEqual(await s.agents().start(farStart), { ref: runId(1), thread: THREAD });
  assert.deepEqual(await s.agents().start(farStart), { ref: runId(1), thread: THREAD });
  assert.equal(s.runs.size, 1);
  const [{ key: _, made: __, tag: ___, timeout: ____, ...input }] = s.started();
  assert.deepEqual(input, { title: START.title, brief: START.message, environment: FAR, project: 'proj-9', base: 'main', permissions: 'full-access', model: { instanceId: 'there', model: 'm', options: [{ id: 'effort', value: 'high' }] } });
  // A host without a model of its own, on a project without one.
  const usual = server();
  await usual.agents().start({ ...farStart, target: { environmentId: FAR, projectId: 'proj-9' } });
  assert.equal('model' in usual.started()[0], false);
});

test('a start that finds the agent of its attempt on another machine than it was to be on says which', async () => {
  const hosts = [{ name: 'attic-box', environmentId: FAR }];
  const far = server();
  await far.agents({ hosts }).start(farStart);
  const here = { ...farStart, target: START.target };
  assert.deepEqual(await far.agents({ hosts }).start(here), { ref: runId(1), thread: THREAD, elsewhere: 'attic-box' });
  await assert.rejects(far.agents().start(here), (e) => refusal(e) && /do not name/.test(e.message));
  const near = server();
  await near.agents({ hosts }).start(here);
  assert.deepEqual(await near.agents({ hosts }).start(farStart), { ref: runId(1), thread: THREAD, elsewhere: null });
});

test('a start there that is refused is a CrewError with what T3 Code said', async () => {
  const refusing = server({ on: (args) => (args[1] === 'show' ? { code: 0, out: JSON.stringify({ run: { status: 'completed', result: { outcome: 'failed', reason: 'the agent could not be started: The project was not found.' }, endedAt: 'now' }, steps: [] }), err: '' } : null) });
  await assert.rejects(refusing.agents().start(farStart), (e) => refusal(e) && /project was not found/.test(e.message));
});

test('no answer from T3 Code is a CrewError for each call there, and a helper that says something else is no answer', async () => {
  const at = { ref: runId(1), thread: AWAY.threadId, environmentId: FAR };
  const calls = (a) => [() => a.start(farStart), () => a.look(at), () => a.said(at), () => a.stop(at), () => a.message({ threadId: AWAY.threadId, message: 'm', environmentId: FAR }), () => a.message({ threadId: AWAY.threadId, message: 'm', environmentId: FAR, attempt: 'a' })];
  for (const answer of [silent, refused('No running T3 Code server uses it.')]) for (const call of calls(server({ on: () => answer }).agents())) await assert.rejects(call, refusal);
  for (const words of ['I did it.', '{"thread":{"threadId":"another","status":"completed"}}', '{"thread":', '{"thread":{}}']) {
    const s = server({ says: () => words });
    for (const call of [() => s.agents().look({ ...at, ref: 'node:x' }), () => s.agents().stop(at), () => s.agents().message({ threadId: AWAY.threadId, message: 'm', environmentId: FAR })]) await assert.rejects(call, refusal, words);
  }
  await assert.rejects(server().agents().look({ ref: 'node:x', environmentId: FAR }), refusal);
});

test('look there: a run that goes on works, without a helper, unless its machine is off', async () => {
  const s = server();
  const { ref, thread } = await s.agents().start(farStart);
  const at = { ref, thread, environmentId: FAR };
  assert.deepEqual(await s.agents().look(at), { state: 'working' });
  assert.equal(s.started().length, 1);
  // Asked twice before it counts as off.
  for (const [link, works] of [[['unreachable', 'reachable'], true], [['unreachable'], false], [[null], false]]) {
    const t = server({ link });
    await t.agents().start(farStart);
    if (works) assert.deepEqual(await t.agents().look(at), { state: 'working' });
    else await assert.rejects(t.agents().look(at), refusal);
  }
});

test('look there: a run that is over says nothing of the agent, so its thread is read, twice when that has ended', async () => {
  const over = async (states, ref = runId(1)) => {
    const s = server({ away: { [THREAD]: states } });
    await s.agents().start(farStart);
    Object.assign([...s.runs.values()][0], { status: 'completed', endedAt: 'now' });
    const { state } = await s.agents().look({ ref, thread: THREAD, environmentId: FAR });
    return [state, s.started().length - 1];
  };
  assert.deepEqual(await over([unmarked]), ['working', 1]);
  assert.deepEqual(await over([{ status: 'running', pendingRequestCount: 1 }]), ['waiting', 1]);
  assert.deepEqual(await over(['completed']), ['ended', 2]);
  assert.deepEqual(await over(['cancelled', 'running']), ['working', 2]);
  // One that the engine's thread started has no run here.
  assert.deepEqual(await over(['running'], 'node:delegated-task:x'), ['working', 1]);
  // Gone, when two helpers say so.
  const gone = server();
  assert.deepEqual(await gone.agents().look({ ref: 'node:x', thread: 'nope', environmentId: FAR }), { state: 'ended' });
  assert.equal(gone.started().length, 4);
  let once = 0;
  const slip = server({ away: { [THREAD]: ['running'] }, says: () => ((once += 1) === 1 ? '{"code":"thread_not_found"}' : undefined) });
  assert.deepEqual(await slip.agents().look({ ref: 'node:x', thread: THREAD, environmentId: FAR }), { state: 'working' });
});

test('look there: a helper is asked for a few fields and not for the whole thread, and those are enough', async () => {
  const at = { ref: 'node:x', thread: THREAD, environmentId: FAR };
  const look = async (...answers) => {
    const s = server({ says: () => (answers.length > 1 ? answers.shift() : answers[0]) });
    return [(await s.agents().look(at)).state, briefs(s)];
  };
  const answer = (over) => JSON.stringify({ threadId: THREAD, status: 'completed', pendingRequestCount: 0, pendingBackgroundTasks: 0, ...over });
  const [state, asked] = await look(answer());
  assert.deepEqual([state, asked.length], ['ended', 2]);
  assert.match(asked[0], /`t3_thread_read` with environmentId "env-far", threadId "workflow:t1", limit 1 /);
  assert.match(asked[0], /answer with only this JSON/);
  assert.doesNotMatch(asked[0], /only the JSON the tool gave|"last"/);
  assert.equal((await look(answer({ status: 'running' })))[0], 'working');
  assert.equal((await look(answer({ status: 'waiting', pendingRequestCount: 1 })))[0], 'waiting');
  assert.equal((await look(answer({ pendingBackgroundTasks: 1 })))[0], 'working');
  // Between other words, and the tool's whole answer after all.
  assert.equal((await look(`Here it is:\n\`\`\`json\n${answer()}\n\`\`\``))[0], 'ended');
  assert.equal((await look(JSON.stringify({ thread: { threadId: THREAD, status: 'completed', pendingRequestCount: 0 }, items: [] })))[0], 'ended');

  // Garbled, about another thread, or without what says that it waits: never an agent that ended. The next helper may do better.
  const { pendingBackgroundTasks: _, ...without } = JSON.parse(answer());
  const wrong = [answer().slice(0, -5), answer({ threadId: 'workflow:t2' }), JSON.stringify(without), answer({ pendingRequestCount: 'none' }), answer({ pendingBackgroundTasks: null }), answer({ status: 'done' }), answer({ status: '<its status>' }), '{}', 'It has ended.'];
  for (const words of wrong) {
    await assert.rejects(look(words), (e) => refusal(e) && /could not be read/.test(e.message), words);
    assert.equal((await look(words, answer({ status: 'running' })))[0], 'working', words);
  }
});

test('said there: the result of its run when that was its last word, else what a helper reads in the thread', async () => {
  const s = server({ away: { [THREAD]: ['completed'] }, helped: (brief, { sent }) => (sent[THREAD] = [{ type: 'user_message', text: 'Go.' }, { type: 'assistant_message', text: 'Gone.' }]) });
  const { ref } = await s.agents().start(farStart);
  assert.deepEqual(await s.agents().said({ ref, thread: THREAD, environmentId: FAR }), ['Gone.']);
  // The helper sees it whole, since a message that is cut off has lost its last line, and repeats that line alone.
  assert.match(s.started().at(-1).brief, /maxCharsPerItem 8000/);
  assert.match(s.started().at(-1).brief, /"last" is one line of the newest item whose type is `assistant_message`/);
  // Its run ends with its first turn, and a command that it waited for woke it after that.
  const its = [...s.runs.values()][0];
  its.result = { outcome: 'done', value: 'I wait for the tests.' };
  assert.deepEqual(await s.agents().said({ ref, thread: THREAD, environmentId: FAR }), ['Gone.']);
  its.result = { outcome: 'done', value: 'Handed in.\n\nRESULT: pr=x' };
  const before = s.started().length;
  assert.deepEqual(await s.agents().said({ ref, thread: THREAD, environmentId: FAR }), ['Handed in.\n\nRESULT: pr=x']);
  assert.equal(s.started().length, before);
  // A worker woken after its first turn, which then gave up: the reason is on the one line that is asked for.
  const woken = server({ away: { [THREAD]: ['completed'] }, helped: (brief, { sent }) => (sent[THREAD] = [{ type: 'assistant_message', text: 'I tried it.\n\nRESULT: blocked=The key is missing.\n' }]) });
  assert.equal(blockedReason(await woken.agents().said({ ref: 'node:x', thread: THREAD, environmentId: FAR })), 'The key is missing.');
});

test('message there: a rework is a new run in the thread, new directions go by a helper and count once they are read in it', async () => {
  const s = server();
  assert.deepEqual(await s.agents().message({ threadId: THREAD, message: 'Rework it.', environmentId: FAR, attempt: 'a' }), { ref: runId(1) });
  assert.deepEqual([s.started()[0].thread, s.started()[0].brief], [{ threadId: THREAD, environment: FAR }, 'Rework it.']);

  const text = `New directions:\n${'use "blue" '.repeat(30)}`;
  const arrives = (brief, { sent }) => brief.includes('t3_thread_send') && (sent[THREAD] = [{ type: 'user_message', text: text.slice(0, 400) }]);
  const steer = { threadId: THREAD, message: text, environmentId: FAR };
  const works = server({ away: { [THREAD]: ['running'] }, helped: arrives });
  assert.deepEqual(await works.agents().message(steer), { ref: THREAD });
  assert.match(briefs(works)[0], /`t3_thread_send` with environmentId "env-far", threadId "workflow:t1", mode "steer"/);
  assert.ok(briefs(works)[0].includes(`\n${text}\n`));
  const lost = server({ away: { [THREAD]: ['running'] } });
  await assert.rejects(lost.agents().message(steer), (e) => refusal(e) && /did not arrive/.test(e.message));
  // Its turn was over, so there was nothing to steer.
  const ended = server({ away: { [THREAD]: [unmarked] } });
  assert.deepEqual(await ended.agents().message(steer), { ref: runId(3) });
  assert.deepEqual(ended.started()[2].thread, { threadId: THREAD, environment: FAR });
});

test('stop there: always a helper, also when the cancel says cancelled, and done only once the thread was read as stopped', async () => {
  const stopped = (brief, { away }) => brief.includes('t3_thread_interrupt') && (away[THREAD] = ['interrupted']);
  const s = server({ away: { [THREAD]: ['running'] }, helped: stopped });
  const { ref } = await s.agents().start(farStart);
  assert.deepEqual(await s.agents().stop({ ref, thread: THREAD, environmentId: FAR }), {});
  assert.equal([...s.runs.values()][0].status, 'cancelled');
  assert.deepEqual(briefs(s).slice(1).map((b) => /Call `(\w+)`/.exec(b)[1]), ['t3_thread_interrupt', 't3_thread_read', 't3_thread_read']);
  assert.match(briefs(s)[1], /environmentId "env-far", threadId "workflow:t1", stop true/);

  // As after a restart there: the cancel says so, and the agent works on. Or its thread cannot be read.
  for (const left of ['running', unmarked]) {
    const goes = server({ away: { [THREAD]: [left] } });
    const { ref: r } = await goes.agents().start(farStart);
    await assert.rejects(goes.agents().stop({ ref: r, thread: THREAD, environmentId: FAR }), (e) => refusal(e) && /goes on/.test(e.message));
    assert.equal([...goes.runs.values()][0].status, 'cancelled');
  }
  // One the engine's thread started, and one whose thread was never recorded.
  const theirs = server({ away: { 'thread:e': ['running'] }, helped: (b, { away }) => b.includes('t3_thread_interrupt') && (away['thread:e'] = ['interrupted']) });
  assert.deepEqual(await theirs.agents().stop({ ref: 'node:x', thread: 'thread:e', environmentId: FAR }), {});
  assert.equal(theirs.verbs().includes('workflow cancel'), false);
  const byRun = server({ away: { [THREAD]: ['completed'] } });
  const { ref: only } = await byRun.agents().start(farStart);
  assert.deepEqual(await byRun.agents().stop({ ref: only, environmentId: FAR }), {});
  assert.match(briefs(byRun)[1], /t3_thread_interrupt.*workflow:t1/);
});

test('load: each other machine by a helper, all at the same time; a wrong form, another machine or no answer is null', async () => {
  const good = { memoryAvailableGb: 9, memoryTotalGb: 32, pressure: { memory: 'none' } };
  const machines = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => ({ host: `box-${x}`, environmentId: `env-${x}` }));
  const answers = { 'env-b': 'It has plenty of room.', 'env-c': JSON.stringify({ environmentId: 'env-a', machine: good }), 'env-d': '{"environmentId":"env-d","machine":{"memoryAvailableGb":"9"}}', 'env-e': '{"error":"no answer"}' };
  const s = server({
    loads: { 'env-a': good },
    says: (brief) => answers[/environmentId "([^"]+)"/.exec(brief)?.[1]],
    on: (args) => (args[1] === 'start' && args.join(' ').includes('env-f') ? refused('Something else.') : null),
  });
  // T3 Code answers no helper before all have been started.
  let begun = 0;
  let all;
  const begunAll = new Promise((resolve) => (all = resolve));
  const agents = s.agents({ measure: () => ({ memoryAvailableGb: 3 }) });
  const waits = s.agents({ t3: async (args, o) => {
    if (args[1] === 'start' && (begun += 1) === machines.length) all();
    if (args[1] === 'show') await begunAll;
    return s.t3(args, o);
  } });
  assert.deepEqual(JSON.parse(await waits.load({ machines })), { 'box-a': good, 'box-b': null, 'box-c': null, 'box-d': null, 'box-e': null, 'box-f': null });
  assert.equal(await agents.load({ machines: [{ host: 'main machine' }] }), '{"main machine":{"memoryAvailableGb":3}}');
  // Where crew cannot measure this machine, a helper reads that as well.
  const mac = server({ loads: { undefined: good } });
  assert.deepEqual(JSON.parse(await mac.agents().load({ machines: [{ host: 'main machine' }] })), { 'main machine': good });
});

test('load: a helper that fails says nothing of a machine that is there, nor does a T3 Code that gives no answer', async () => {
  const machines = [{ host: 'box', environmentId: FAR }];
  const load = async (link, on) => JSON.parse(await server({ link, on, says: () => 'I could not do that.' }).agents().load({ machines })).box;
  assert.deepEqual(await load(['reachable']), { answers: true });
  assert.equal(await load(['unreachable']), null);
  assert.deepEqual(await load(['reachable'], (args) => (args[0] === 'environment' ? refused('Something else.') : null)), { answers: null });
});

// ---- in the sidebar -----------------------------------------------------------------------------------------------------

/**
 * A T3 Code whose helpers open threads: `opened` are those that are there, `{ threadId, branch, environmentId }`, and
 * `names(thread)` is what a helper says it opened, which may be wrong.
 */
function sidebar({ names = (t) => JSON.stringify({ threadId: t.threadId }), listed = [], away = {}, ...more } = {}) {
  const opened = [];
  const threads = { theirs: [{ status: 'completed', branch: 'theirs' }] };
  const says = (brief) => {
    const wanted = /`t3_thread_launch`, with exactly these arguments and no message: (\{.*?\})\. Two things/.exec(brief)?.[1];
    if (!wanted) return more.says?.(brief);
    const { workspaceStrategy: { branch }, environmentId = null, title } = JSON.parse(wanted);
    let one = opened.find((t) => t.branch === branch);
    if (!one) {
      opened.push((one = { threadId: `idle-${opened.length + 1}`, branch, environmentId, title }));
      (environmentId ? away : threads)[one.threadId] = [{ status: 'idle', branch }];
    }
    return names(one, opened.length);
  };
  const s = server({ ...more, threads, away, says, on: (args) => (args[0] === 'thread' && args[1] === 'list' ? { code: 0, out: JSON.stringify(listed), err: '' } : args[0] === 'workflow' && args[1] === 'list' ? { code: 0, out: JSON.stringify(s.listing(args)), err: '' } : null) });
  /** The runs as T3 Code lists them, newest first, with the tags they were given. */
  s.listing = (args) => {
    const given = new Map(s.started().map((g) => [g.key, g]));
    const runs = [...s.runs].map(([key, r]) => ({ ...r, workflow: 'crew-agent', version: 5, tags: [given.get(key)?.tag, ...(given.get(key)?.tags ?? [])].filter(Boolean) })).reverse();
    return args.includes('--tag') ? runs.filter((r) => r.tags.includes(args[args.indexOf('--tag') + 1])) : runs;
  };
  return { ...s, opened, agents: (more2 = {}) => s.agents({ sidebar: true, hosts: [{ name: 'attic-box', environmentId: FAR }], ...more2 }), briefed: () => s.started().filter((g) => !g.title.startsWith('helper: ')), helpers: () => s.started().filter((g) => g.title.startsWith('helper: ')) };
}

test('start in the sidebar: a helper opens a thread in the group of the project, and the run of the agent gives it its brief', async () => {
  const s = sidebar();
  const { ref, thread } = await s.agents().start(START);
  assert.equal(thread, 'idle-1');
  assert.equal(s.opened[0].title, '#12 Add the field · tools');
  const [helper] = s.helpers();
  assert.equal(helper.model.model, 'small');
  const { workspaceStrategy: { branch, ...workspace }, ...launch } = JSON.parse(/no message: (\{.*?\})\. Two things/.exec(helper.brief)[1]);
  assert.deepEqual(launch, { title: '#12 Add the field · tools', runtimeMode: 'full-access', modelSelection: { instanceId: 'p', model: 'm', options: { effort: 'high' } } });
  assert.deepEqual(workspace, { type: 'worktree', baseRef: 'main', startFromOrigin: true });
  assert.match(branch, /^t3\/12-add-the-field-[0-9a-f]{12}$/);
  assert.match(helper.brief, /"action":"group","group":\{"id":"[0-9a-f-]{36}","name":"tools"\}/);
  const [{ key, tag, made, timeout, ...given }] = s.briefed();
  assert.deepEqual(given, { title: START.title, brief: START.message, thread: { threadId: 'idle-1' } });
  assert.equal(tag, key);
  // Tried again, the same agent: no thread is opened for it, and no helper asked.
  assert.deepEqual(await s.agents().start(START), { ref, thread });
  assert.deepEqual([s.opened.length, s.helpers().length], [1, 1]);
  // Another project's threads stand in another group.
  const other = sidebar();
  await other.agents({ repo: 'acme/zoo' }).start(START);
  const id = (x) => /"id":"([^"]+)"/.exec(x.helpers()[0].brief)[1];
  assert.notEqual(id(other), id(s));
});

test('a thread that a helper opened without saying so is found by its branch; a thread of someone else never gets the brief', async () => {
  for (const wrong of ['Done.', '{"threadId":"theirs"}', '{"threadId":"nowhere"}']) {
    let first = 1;
    const s = sidebar({ names: (t) => (first-- > 0 ? wrong : JSON.stringify({ threadId: t.threadId })) });
    assert.equal((await s.agents().start(START)).thread, 'idle-1', wrong);
    assert.deepEqual([s.opened.length, s.helpers().length, s.briefed().length], [1, 2, 1]);
    // Never the right one: the agent works out of sight, in a worktree of its own.
    const never = sidebar({ names: () => wrong });
    assert.deepEqual(await never.agents().start(START), { ref: runId(3), thread: THREAD, unseen: 'no helper opened a thread for it' }, wrong);
    assert.deepEqual(never.briefed().map((g) => [g.base, g.thread]), [['main', undefined]]);
  }
});

test('an agent whose model is not named takes the usual one: that of the project here; on another machine it starts out of sight', async () => {
  const s = sidebar();
  await s.agents().start({ ...START, target: undefined });
  assert.equal('model' in s.helpers()[0], false);
  assert.equal(s.helpers()[0].brief.includes('modelSelection'), false);
  const far = sidebar();
  await far.agents().start({ ...START, target: { environmentId: FAR, projectId: 'p9' } });
  assert.deepEqual([far.opened, far.briefed()[0].environment], [[], FAR]);
});

test('start in the sidebar of another machine: the thread is opened and read there, and crew finds it again by its runs', async () => {
  const s = sidebar();
  const started = await s.agents().start({ ...START, target: { ...START.target, environmentId: FAR, projectId: 'p9' } });
  assert.equal(started.thread, 'idle-1');
  assert.equal('elsewhere' in started, false);
  assert.match(s.helpers()[0].brief, /"environmentId":"env-far","projectId":"p9"/);
  assert.match(s.helpers()[1].brief, /`t3_thread_read` with environmentId "env-far", threadId "idle-1"/);
  const [given] = s.briefed();
  assert.deepEqual([given.thread, given.tags], [{ threadId: 'idle-1', environment: FAR }, ['acme/tools shown', `on ${FAR}`, 'thread idle-1']]);
});

/** A thread as T3 Code lists it. */
const inList = (threadId, group, over = {}) => ({ threadId, status: 'completed', settled: false, pinned: false, pendingBackgroundTasks: [], updatedAt: '2026-01-01T12:00:00.000Z', group: { id: group, name: 'tools' }, ...over });
const LATER = Date.parse('2026-01-01T13:00:00.000Z');

test('settle: the thread of an agent that ended leaves the sidebar, that of one at work and what is not crew\'s stay', async () => {
  const known = sidebar();
  await known.agents().start(START);
  const group = /"id":"([^"]+)"/.exec(known.helpers()[0].brief)[1];
  const listed = [
    inList('ended', group),
    inList('stopped', group, { status: 'interrupted' }),
    inList('works', group, { status: 'running' }),
    inList('waits for a command', group, { pendingBackgroundTasks: [{ taskId: 'b' }] }),
    inList('not recorded', group),
    inList('gone', group, { settled: true }),
    inList('of the owner', 'another-group'),
    inList('loose', group, { group: undefined }),
  ];
  const s = sidebar({ listed });
  await s.agents({ hosts: [], now: () => LATER }).settle({ atWork: ['not recorded'] });
  assert.deepEqual(s.calls.filter((c) => c[1] === 'settle').map((c) => c[2]), ['ended', 'stopped']);
  // `t3` does all of it here.
  assert.deepEqual(s.started(), []);
});

test('settle on another machine: by a helper, once its run is over and the board has its work, and again after a rework', async () => {
  let refuses = true;
  const s = sidebar({ says: (brief) => (!brief.includes('t3_thread_organize') ? undefined : refuses ? '{"code":"orchestration_error","message":"still running"}' : '{"sequence":7}') });
  let clock = LATER;
  const agents = s.agents({ now: () => clock });
  await agents.start({ ...START, target: { ...START.target, environmentId: FAR, projectId: 'p9' } });
  const run = () => [...s.runs.values()].filter((r) => r.threadId === 'idle-1').at(-1);
  const over = () => Object.assign(run(), { status: 'completed', endedAt: new Date(clock).toISOString() });
  const settling = () => s.helpers().filter((h) => h.brief.includes('t3_thread_organize'));
  const settle = async (atWork = []) => {
    clock += 10 * 60_000;
    const before = settling().length;
    await agents.settle({ atWork });
    for (const r of s.runs.values()) r.startedAt ??= new Date(clock).toISOString();
    return settling().length - before;
  };
  assert.equal(await settle(), 0, 'it works');
  over();
  assert.equal(await settle(['idle-1']), 0, 'the board has it at work');
  assert.equal(await settle(), 1);
  assert.match(settling()[0].brief, /`t3_thread_organize` with environmentId "env-far", threadId "idle-1" and action "settle"/);
  // T3 Code refused, since it was woken by a command: not asked again in every tick.
  assert.equal(await settle(), 0);
  clock += 3_600_000;
  refuses = false;
  assert.equal(await settle(), 1);
  assert.equal(await settle(), 0, 'it is gone');
  await agents.message({ threadId: 'idle-1', message: 'More work.', environmentId: FAR, attempt: 'a2' });
  assert.equal(await settle(), 0, 'it works again');
  over();
  assert.equal(await settle(), 1);
  // One whose machine the settings no longer name is left alone.
  over().endedAt = new Date(clock).toISOString();
  const calls = settling().length;
  await s.agents({ now: () => clock + 9e6, hosts: [{ name: 'x', environmentId: 'other' }] }).settle({ atWork: [] });
  assert.equal(settling().length, calls);
});

test('openThread is for this machine only', async () => {
  const s = server();
  await assert.rejects(s.agents().openThread({ title: 't', message: 'm', environmentId: FAR }), refusal);
  assert.deepEqual(s.calls, []);
});

test('ready: workflows that are off, or a project T3 Code does not know, are said in its own words before the file is put there', async () => {
  const off = server({ on: (args) => (args[0] === 'workflow' ? refused('Workflows are off on this server. Turn them on in its Settings → Labs → Workflows') : null) });
  await assert.rejects(off.agents().ready(), (e) => e instanceof CrewError && /Settings → Labs/.test(e.message));
  assert.deepEqual(off.verbs(), ['workflow list']);
  const unknown = server({ on: (args) => (args[0] === 'thread' ? refused("No T3 Code project matches 'C:/work/tools'.") : null) });
  await assert.rejects(unknown.agents().ready(), /No T3 Code project matches/);
  assert.equal(unknown.verbs().includes('install'), false);
  const fine = server();
  await fine.agents().ready();
  assert.deepEqual(fine.verbs(), ['workflow list', 'thread list', 'install']);
});

// ---- the workflow file --------------------------------------------------------------------------------------------------

test('the workflow file is put there when missing or older, and nothing else in the folder is touched', () => {
  const home = join(dir, 'home');
  const file = join(home, 'workflows', 'crew-agent.ts');
  assert.equal(installWorkflow(home), true);
  assert.equal(readFileSync(file, 'utf8'), OURS);
  assert.equal(installWorkflow(home), false);

  writeFileSync(join(home, 'workflows', 'theirs.ts'), 'mine');
  writeFileSync(file, OURS.replace(/version: \d+,/g, 'version: 1,'));
  assert.equal(installWorkflow(home), true);
  assert.equal(readFileSync(file, 'utf8'), OURS);
  // A newer crew put it there, and an older one runs again.
  const newer = OURS.replace('version: 5,', 'version: 10,');
  writeFileSync(file, newer);
  assert.equal(installWorkflow(home), false);
  assert.equal(readFileSync(file, 'utf8'), newer);
  writeFileSync(file, 'something else');
  assert.throws(() => installWorkflow(home), (e) => e instanceof CrewError && /is not crew's/.test(e.message));
  assert.equal(readFileSync(file, 'utf8'), 'something else');
  assert.deepEqual(readdirSync(join(home, 'workflows')).sort(), ['crew-agent.ts', 'theirs.ts']);
  // A folder that cannot be made.
  mkdirSync(join(dir, 'blocked'));
  writeFileSync(join(dir, 'blocked', 'workflows'), 'a file');
  assert.throws(() => installWorkflow(join(dir, 'blocked')), CrewError);
});

test('ticks of several projects that put the workflow file there at the same moment all succeed', async () => {
  const code = `const { installWorkflow } = await import(${JSON.stringify(pathToFileURL(join(KIT, 'lib', 'agents.mjs')).href)});
    const [from, home] = process.argv.slice(1);
    for (let i = 0; i < 20; i += 1) {
      while (Date.now() < Number(from) + i * 50);
      installWorkflow(home + i);
    }`;
  const home = join(dir, 'at once ');
  const from = String(Date.now() + 1500);
  const errors = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve) => execFile(process.execPath, ['--input-type=module', '-e', code, from, home], { windowsHide: true }, (e, _, err) => resolve(e ? err : null)))));
  assert.deepEqual(errors, [null, null, null, null]);
  for (let i = 0; i < 20; i += 1) assert.deepEqual(readdirSync(`${home}${i}/workflows`), ['crew-agent.ts']);
});

test('the workflow a tried version of crew put there is taken back: the one before it, or none', () => {
  const home = join(dir, 'kept');
  const file = join(home, 'workflows', 'crew-agent.ts');
  const none = keepWorkflow(home);
  none();
  installWorkflow(home);
  const ours = keepWorkflow(home);
  writeFileSync(file, 'broken');
  ours();
  assert.equal(readFileSync(file, 'utf8'), OURS);
  none();
  assert.deepEqual(readdirSync(join(home, 'workflows')), []);
});

test('a version of the workflow, once shipped, stays as it is: a change is a new version beside it', () => {
  // The definition of each version, by its hash. Do not change one: add a version to the file, and its hash here. The
  // file's first lines say why.
  const SHIPPED = { 2: '4fc6ae5f9aad88f1', 3: '993adf29801459e4', 4: '9bfa783b484f6bd9', 5: 'b4112a4dc3ec0575' };
  const parts = OURS.split(/^(?=workflow\($)/m).slice(1);
  const found = Object.fromEntries(parts.map((p) => [/version: (\d+),/.exec(p)[1], createHash('sha256').update(p.trim()).digest('hex').slice(0, 16)]));
  assert.deepEqual(found, SHIPPED);
});

// ---- t3 itself ----------------------------------------------------------------------------------------------------------

test('on Windows t3 is started through cmd.exe by its whole path; a text that does not fit is refused, not cut off', () => {
  const windows = (args) => t3Command(args, { onWindows: true, file: 'C:\\my tools\\t3.cmd' });
  const [cmd, args, options] = windows(['thread', 'show']);
  assert.deepEqual([cmd, args.slice(0, 3), options], ['cmd.exe', ['/d', '/s', '/c'], { windowsVerbatimArguments: true }]);
  assert.ok(args[3].startsWith('"C:\\my^ tools\\t3.cmd '));
  assert.throws(() => windows(['x'.repeat(8000)]), (e) => e instanceof TooLongError && e instanceof CrewError && /Nothing was cut off/.test(e.message));
  assert.deepEqual(t3Command(['a b'], { onWindows: false, file: 't3' }), ['t3', ['a b'], {}]);
});

test('t3 that is not there is a clear error; no answer in time is a code of null, and noise of its own is left out', async () => {
  const gone = Object.assign(new Error('spawn t3 ENOENT'), { code: 'ENOENT' });
  await assert.rejects(t3(['x'], { run: async () => ({ error: gone }) }), (e) => e instanceof CrewError && /`t3` was not found/.test(e.message));
  assert.deepEqual(await t3(['x'], { run: async () => ({ status: null, timedOut: true, stdout: '', stderr: '' }) }), { code: null, out: '', err: '' });
  const noisy = '[1222/204414.058:ERROR:electron\\shell\\common\\node_util.cc:78] CompileAndCall failed\nThe reason.\n';
  assert.equal((await t3(['x'], { run: async () => ({ status: 1, stdout: '', stderr: noisy }) })).err, 'The reason.');
  let env;
  process.env.T3CODE_THREAD_ID = 'mine';
  await t3(['x'], { run: async (c, a, o) => ((env = o.env), { status: 0 }) });
  delete process.env.T3CODE_THREAD_ID;
  assert.equal(env.T3CODE_THREAD_ID, undefined);
});
