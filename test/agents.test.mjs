// The calls on agents (lib/agents.mjs) against a stand-in for `t3`: what is run, what is read from the answer, and that a
// refusal or no answer is a CrewError. The answers are those T3 Code gave when the calls were tried for real.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { LOOK_AGAIN_MS, installWorkflow, keepWorkflow, stateOf, t3Agents } from '../lib/agents.mjs';
import { KIT } from '../lib/briefs.mjs';
import { carryOut, stepsOf } from '../lib/run.mjs';
import { CrewError } from '../lib/sh.mjs';
import { TooLongError, t3, t3Command } from '../lib/t3.mjs';

const dir = mkdtempSync(join(tmpdir(), 'crew-agents-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const OURS = readFileSync(`${KIT}/templates/crew-agent.workflow.ts`, 'utf8');
const THREAD = 'workflow:t1';
const runId = (n) => String(n).padStart(32, '0');
const small = { provider: 'p', model: 'small', effort: 'low' };

/**
 * A T3 Code with threads and runs. `threads[id]` is the list of statuses the next looks find, the last of which stays; a
 * status is a word or a whole thread. `on(args, input)` may answer a call itself: `{ code, out, err }`, or nothing.
 */
function server({ threads = {}, on = () => null, helped = () => {} } = {}) {
  const calls = [];
  const slept = [];
  const runs = new Map();
  const sent = {};
  const ok = (value) => ({ code: 0, out: JSON.stringify(value), err: '' });
  const no = (err) => ({ code: 1, out: '', err });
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
        runs.set(key, { runId: runId(runs.size + 1), status: helper ? 'completed' : 'running', detail: null, result: helper ? { outcome: 'done', value: '{"status":"interrupt_requested"}' } : null, endedAt: helper ? 'now' : null, threadId: payload.thread?.threadId ?? (helper ? 'workflow:h' : THREAD) });
        if (helper) helped(payload.brief, { threads, sent });
      }
      return ok({ run: runs.get(key), steps: [] });
    }
    if (what === 'workflow' && verb === 'show') {
      const run = [...runs.values()].find((r) => r.runId === id);
      return run ? ok({ run, steps: run.threadId ? [{ threadId: run.threadId }] : [] }) : no(`Workflow run ${id} was not found.`);
    }
    if (what === 'thread' && verb === 'show') {
      const list = threads[id];
      if (!list) return no(`Thread ${id} is no longer available. Thread ids belong to one environment: for a thread on a linked one, ...`);
      const now = list.length > 1 ? list.shift() : list[0];
      const thread = typeof now === 'string' ? { status: now } : now;
      return ok({ thread: { pendingRequestCount: 0, activeRunId: thread.status === 'running' ? 'run:1' : null, ...thread }, messages: sent[id] ?? [] });
    }
    if (what === 'thread' && verb === 'start') return ok({ threadId: 'opened-1' });
    return ok([]);
  };
  const agents = (more = {}) => t3Agents({ repo: 'acme/tools', project: 'C:/work/tools', base: 'main', helper: small, t3, sleep: async (ms) => void slept.push(ms), now: () => 1000, install: () => calls.push(['install']), ...more });
  const verbs = () => calls.map((c) => c.slice(0, 2).join(' '));
  const started = () => calls.filter((c) => c[1] === 'start' && c[0] === 'workflow').map((c) => ({ key: c[c.indexOf('--key') + 1], ...JSON.parse(c[c.indexOf('--input') + 1]) }));
  return { agents, calls, slept, runs, verbs, started };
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
  const [{ key, made, timeout, ...input }] = s.started();
  assert.deepEqual(input, { title: START.title, brief: START.message, project: 'C:/work/tools', base: 'main', permissions: 'full-access', model: { instanceId: 'p', model: 'm', options: [{ id: 'effort', value: 'high' }] } });
  assert.ok(key.includes('acme/tools') && key.includes(START.title));
  assert.equal(made, 2);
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

test('an agent on another machine: every call says that this is not there yet, and does nothing', async () => {
  const s = server();
  const a = s.agents();
  const environmentId = 'env-1';
  for (const call of [() => a.start({ ...START, target: { environmentId } }), () => a.look({ ref: 'r', environmentId }), () => a.message({ threadId: 't', message: 'm', environmentId }), () => a.stop({ ref: 'r', environmentId }), () => a.openThread({ title: 't', message: 'm', environmentId }), () => a.load({ machines: [{ host: 'attic-box', environmentId }] })]) {
    await assert.rejects(call, (e) => e instanceof CrewError && /another machine/.test(e.message));
  }
  assert.deepEqual(s.calls, []);
  assert.equal(await s.agents({ measure: () => ({ memoryAvailableGb: 9 }) }).load({ machines: [{ host: 'main machine' }] }), '{"main machine":{"memoryAvailableGb":9}}');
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
  writeFileSync(file, OURS.replace('version: 2,', 'version: 1,'));
  assert.equal(installWorkflow(home), true);
  assert.equal(readFileSync(file, 'utf8'), OURS);
  // A newer crew put it there, and an older one runs again.
  const newer = OURS.replace('version: 2,', 'version: 10,');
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
  const SHIPPED = { 2: '4fc6ae5f9aad88f1' };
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
