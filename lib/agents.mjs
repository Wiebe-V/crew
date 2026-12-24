// The calls on agents that lib/run.mjs needs, through T3 Code on this machine. Crew holds no key to T3 Code: it asks for none,
// makes none and keeps none. `trials/without-a-key.md` has what was tried to get here; what it comes down to:
//
// - An agent is started as a run of crew's own workflow (templates/crew-agent.workflow.ts), since only that takes a key
//   against a double start. The run is its `ref`.
// - `t3 workflow cancel` stops the one turn it started. An agent that waits for a background command, or that was woken
//   by one, goes on although the run says `cancelled`. So only the thread says whether an agent stopped.
// - What no command of `t3` can do, stopping such an agent and speaking to one at work, a tool of T3 Code's agents can. A
//   helper does it: an agent on a small model that makes one call and ends. Its answer is no proof either.
//
// An agent may also be on another machine, one that T3 Code here is linked to (`environmentId`). Its run is here all the
// same, so a key holds for it too. But `t3` reads no thread there, and what the run says is less: it is over when the
// agent's first turn is, also when the agent waits for a command that will wake it, and after a restart there a cancel
// reaches nothing and says `cancelled` all the same. So a run that goes on says that the agent works, and for anything
// else a helper reads the thread.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readingOf } from './load.mjs';
import { CrewError } from './sh.mjs';
import { TooLongError, t3 as callT3, t3Home } from './t3.mjs';

const WORKFLOW = 'crew-agent';
const WORKFLOW_FILE = fileURLToPath(new URL('../templates/crew-agent.workflow.ts', import.meta.url));
/** The first version of the workflow whose runs have the name they were started under as their tag. */
const TAGGED_SINCE = 4;

/** The time between two looks that must agree. T3 Code marks a turn cancelled when it restarts, and goes on in a new one. */
export const LOOK_AGAIN_MS = 10_000;
/** How long to look for the end of something, every so often: a start, a helper, a stop. */
const EVERY_MS = 2000;
const TRIES = { start: 30, helper: 100, cancelled: 3, begun: 5, stopped: 10, read: 2, stoppedAway: 2 };
/** How long one of those looks may take: it is asked again anyway. */
const POLL_LIMIT_MS = 10_000;
/** The pauses before a start that got no answer is tried again, with the same key. */
const START_PAUSES_MS = [2000, 5000, 10_000];

// How long an agent may take is the planner's to say, so this is only longer than any run.
const AGENT_TIMEOUT = '7 days';
const HELPER_TIMEOUT = '3 minutes';
/** When a helper is given up: a little after it would have ended by itself. */
const HELPER_LIMIT_MS = 4 * 60_000;
/** How long after its reservation a thread that was never recorded may have been opened. One opened later is another's. */
const OPENED_WITHIN_MS = 2 * 60_000;
// Nobody watches an agent, so one that asks before it acts would wait for ever.
const PERMISSIONS = 'full-access';

const LIVE = new Set(['preparing', 'queued', 'starting', 'running', 'waiting']);
const OVER = new Set(['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back', 'idle']);

/**
 * How an agent is doing (`look` in lib/run.mjs), from its thread as `t3 thread show` gives it. One with a command still
 * running in the background has not ended, whatever its status: the end of the command wakes it. T3 Code calls such a
 * thread `waiting` and the command `awaited` only at times; as often it says `completed` and marks nothing. So a server that
 * an agent left running keeps it at work too: nothing T3 Code says tells the two apart.
 */
export function stateOf(thread) {
  if (LIVE.has(thread?.status)) return thread.pendingRequestCount > 0 ? 'waiting' : 'working';
  if (thread?.pendingBackgroundTasks?.length) return 'working';
  if (OVER.has(thread?.status)) return 'ended';
  throw new CrewError(`T3 Code says that the agent's thread is "${thread?.status}", which crew does not know.`);
}

/** Whether `t3` got no answer from T3 Code, as opposed to a refusal: then nobody knows whether it did what was asked. */
const unanswered = (r) => r.code === null || /fetch failed|could not reach/i.test(r.err);

const workflowPath = (home) => join(home, 'workflows', `${WORKFLOW}.ts`);

/**
 * Remembers crew's workflow as T3 Code has it now, and gives the function that puts it back so, for when the version of
 * crew being tried replaced it and cannot work with it: the version in use would not get its own back by itself.
 */
export function keepWorkflow(home = t3Home()) {
  const file = workflowPath(home);
  const read = () => (existsSync(file) ? readFileSync(file, 'utf8') : null);
  const before = read();
  return () => {
    if (read() === before) return;
    if (before === null) return rmSync(file, { force: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, before);
    renameSync(temp, file);
  };
}

/** The newest version a workflow file defines; 0 for none. */
const versionIn = (text) => Math.max(0, ...[...text.matchAll(/^\s*version: (\d+),/gm)].map((m) => Number(m[1])));

/**
 * Puts crew's workflow in T3 Code's folder when it is missing there or older; returns whether it did. No other file there
 * is touched, and neither is one with this name that is not crew's.
 */
export function installWorkflow(home = t3Home()) {
  const folder = join(home, 'workflows');
  const file = workflowPath(home);
  const ours = readFileSync(WORKFLOW_FILE, 'utf8');
  if (existsSync(file)) {
    const there = readFileSync(file, 'utf8');
    if (!there.includes(`'${WORKFLOW}'`) || !versionIn(there)) throw new CrewError(`${file} is not crew's, and crew needs that name for its own workflow. Move the file, then run this again.`);
    if (versionIn(there) >= versionIn(ours)) return false;
  }
  // Whole under a name T3 Code does not load first: it watches this folder.
  const temp = join(folder, `.${WORKFLOW}.${process.pid}.tmp`);
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(temp, ours);
    renameSync(temp, file);
  } catch (e) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // What went wrong first is what to say. On Linux this throws as well when the folder is not one.
    }
    throw new CrewError(`crew's workflow could not be put in ${folder}: ${e.message}`);
  }
  return true;
}

// A run's id. The engine's thread records other ids, of tasks only it can look up.
const isRun = (ref) => /^[0-9a-f]{32}$/.test(ref ?? '');
const optionsOf = (options = {}) => Object.entries(options).map(([id, value]) => ({ id, value }));
const plain = (text) => text.replace(/\s+/g, ' ').trim();
/** How many characters of a message are compared to see that it arrived on another machine. */
const COMPARED = 120;
/** How much of each message is read there to know what an agent said last: its last line counts, so not less than it all. */
const SAID_CHARS = 8000;

/** The JSON object in what a helper said, which may stand between other words; null when there is none. */
function objectIn(said) {
  try {
    return JSON.parse(said.slice(said.indexOf('{'), said.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
}
const pauseFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The calls for one project: `project` is its folder as T3 Code knows it, `base` the branch agents start from, `helper` the
 * model of a helper as `{ provider, model, effort }`, or null for the project's usual one. `hosts` are the other machines
 * in this one's settings (`{ name, environmentId }`). `measure` gives this machine's load, or null when crew cannot
 * measure it. `t3`, `sleep`, `now` and `install` are for tests.
 */
export function t3Agents({ repo, project, base, helper = null, hosts = [], measure = () => null, t3 = callT3, sleep = pauseFor, now = Date.now, install = installWorkflow }) {
  // What T3 Code says of a thread or a run that is not there. Only its own answer counts: any other failure, a `t3` that is
  // missing among them, says nothing about the agent.
  const GONE = /^(Thread \S+ is no longer available|Workflow run \S+ was not found)\b/m;

  function failed(args, r) {
    const e = new CrewError(`t3 ${args.slice(0, 2).join(' ')}: ${r.code === null ? 'no answer in time' : r.err || r.out.trim() || `it ended with code ${r.code}`}`);
    e.gone = r.code !== null && GONE.test(r.err);
    return e;
  }

  const parsed = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const noJson = (args, r) => new CrewError(`t3 ${args.slice(0, 2).join(' ')} gave no JSON: ${r.out.slice(0, 200)}`);

  async function json(args, { input, timeoutMs } = {}) {
    const r = await t3([...args, '--json'], { input, timeoutMs });
    if (r.code !== 0) throw failed(args, r);
    const value = parsed(r.out);
    if (value === null) throw noJson(args, r);
    return value;
  }

  const unlessCrewError = (e) => {
    if (!(e instanceof CrewError)) throw e;
    return e;
  };

  /** A run as it is now, for a look that comes again: `{ shown }`, or `{ why }` when there was no answer this time. */
  const peek = (run) => json(['workflow', 'show', run], { timeoutMs: POLL_LIMIT_MS }).then((shown) => ({ shown }), (e) => ({ why: unlessCrewError(e).message }));

  /** Asks every so often until `ask` gives something, at most `tries` times and for `limitMs`; null when it never did. */
  async function until(tries, ask, limitMs = Infinity) {
    const from = now();
    for (let i = 0; i < tries && now() - from < limitMs; i += 1) {
      if (i) await sleep(EVERY_MS);
      const found = await ask();
      if (found) return found;
    }
    return null;
  }

  const cancel = (run, reason) => t3(['workflow', 'cancel', run, '--reason', reason, '--json']);

  /**
   * Cancels a run that crew gives up on, trying again while there is no answer. Whoever hears that it was given up may
   * start another in its place. When this cannot be done either, the reason for giving up is still what to say.
   */
  const abandon = (run, reason) => until(TRIES.cancelled, () => cancel(run, reason).then((r) => !unanswered(r), (e) => !unlessCrewError(e)));

  // ---- starting a run

  /** Starts a run, or finds the one with this key. Without an answer nobody knows whether it started, so the same key asks again. */
  async function begin(key, input) {
    const args = ['workflow', 'start', WORKFLOW, '--key', key, '--input', JSON.stringify({ made: versionIn(readFileSync(WORKFLOW_FILE, 'utf8')), ...input })];
    for (let i = 0; ; i += 1) {
      const r = await t3([...args, '--json']);
      const run = r.code === 0 ? parsed(r.out)?.run : null;
      if (run?.runId) return run;
      // The last kind: the file was only just put there, or replaced, and T3 Code has not loaded it yet.
      const again = r.code === 0 || unanswered(r) || /defines no workflows yet|no workflow named|does not fit workflow/i.test(r.err);
      if (!again || i >= START_PAUSES_MS.length) throw r.code === 0 ? noJson(args, r) : failed(args, r);
      await sleep(START_PAUSES_MS[i]);
    }
  }

  /** The name of a start, the same each time for one attempt at one piece of work, and never that of another project's. */
  const nameOf = ({ work, title, attempt }) => `${repo} ${work ?? `start ${title}`} ${attempt ?? now()}`;

  /** A run with an agent at work in it: `{ ref, thread, on }`, where `on` is the environment id of its machine, null for this one. */
  async function launch(key, given) {
    // The same for every try below, so that whoever looks for the name finds them all (`runsNamed`).
    const input = { tag: key, ...given };
    let run = await begin(key, input);
    // Planned again after a failed try that left nothing on the board: a key never starts anything twice, so take the next.
    const dead = (r) => ['cancelled', 'failed'].includes(r.status) || r.result?.outcome === 'failed';
    for (let n = 2; dead(run) && n < 10; n += 1) run = await begin(`${key} /${n}`, input);
    const ref = run.runId;
    let why = null;
    try {
      const step = await until(TRIES.start, async () => {
        const now = await peek(ref);
        why = now.why ?? null;
        if (!now.shown) return null;
        const { run: r, steps } = now.shown;
        if (r.result?.outcome === 'failed') throw new CrewError(r.result.reason ?? 'no reason given');
        if (['paused', 'failed', 'cancelled'].includes(r.status)) throw new CrewError(r.detail ?? `its run is ${r.status}`);
        return steps[0]?.threadId ? steps[0] : null;
      });
      if (!step) throw new CrewError(why ?? 'it had no thread in time');
      return { ref, thread: step.threadId, on: step.environmentId ?? null };
    } catch (e) {
      // Whoever hears of the failure starts another, so this one must not begin after all.
      await abandon(ref, 'crew saw no agent start');
      throw new CrewError(`T3 Code started no agent: ${unlessCrewError(e).message}`);
    }
  }

  /**
   * The runs that were started under a name, as their ids. Starting one by that name would find it too, but starts one when
   * there is none. A run gets its tag as the first thing it does, so while one has none yet, nobody knows whose it is. The
   * tag is compared here as well: what is found is stopped, and it must never be another project's.
   */
  async function runsNamed(name) {
    const begun = async () => !(await json(['workflow', 'list', '--limit', '500'])).some((r) => r.workflow === WORKFLOW && r.version >= TAGGED_SINCE && r.endedAt === null && !r.tags?.length);
    if (!(await until(TRIES.begun, begun))) throw new CrewError('T3 Code has a run that has not begun yet, so crew cannot tell whether it is the agent it looks for.');
    return (await json(['workflow', 'list', '--tag', name])).filter((r) => r.workflow === WORKFLOW && r.tags?.includes(name)).map((r) => r.runId);
  }

  const modelOf = (m) => (m ? { model: { instanceId: m.providerInstanceId ?? m.instanceId, model: m.model, options: optionsOf(m.options) } } : {});

  // ---- looking

  const gone = (e) => {
    if (e.gone) return null;
    throw e;
  };

  /**
   * One look: `{ state, turn, messages }`, where `turn` says whether a turn is running, as it is not in an agent that only
   * waits for a command. A thread or run that is gone has ended.
   */
  async function once({ ref, thread }) {
    let id = thread;
    if (!id) {
      if (!isRun(ref)) throw new CrewError('Neither a thread nor a run of this agent is recorded, so crew cannot look at it.');
      const shown = await json(['workflow', 'show', ref]).catch(gone);
      id = shown?.steps[0]?.threadId;
      if (!id) return { state: shown && shown.run.endedAt === null ? 'working' : 'ended' };
    }
    const shown = await json(['thread', 'show', id, '--messages', '10']).catch(gone);
    return shown ? { state: stateOf(shown.thread), turn: Boolean(shown.thread.activeRunId), messages: shown.messages ?? [] } : { state: 'ended' };
  }

  async function look(given) {
    if (given.environmentId) return lookAway(given);
    const { state } = await once(given);
    if (state !== 'ended') return { state };
    await sleep(LOOK_AGAIN_MS);
    return { state: (await once(given)).state };
  }

  const ends = (given, tries) => until(tries, async () => (await look(given)).state === 'ended');

  // ---- a helper

  let helpers = 0;
  /** Has a helper make one call, and gives what it said about it. */
  async function help(what, call) {
    helpers += 1;
    const model = helper && { providerInstanceId: helper.provider, model: helper.model, options: helper.effort ? { effort: helper.effort } : {} };
    const brief = `You carry out one call for a program and end. ${call}\n\nDo nothing else. Then answer with only the JSON the tool gave, or its error.`;
    const { ref } = await launch(`${repo} helper ${what} ${now()} ${helpers}`, { title: `helper: ${what}`, brief, timeout: HELPER_TIMEOUT, project, permissions: PERMISSIONS, ...modelOf(model) });
    let why = null;
    const run = await until(TRIES.helper, async () => {
      const now = await peek(ref);
      why = now.why ?? null;
      return now.shown && (now.shown.run.endedAt !== null || now.shown.run.status === 'paused') ? now.shown.run : null;
    }, HELPER_LIMIT_MS);
    if (run?.result?.outcome === 'done') return String(run.result.value);
    await abandon(ref, 'The helper did not finish');
    return run?.result?.reason ?? run?.detail ?? why ?? 'it did not finish in time';
  }

  const inShort = (said) => said.slice(0, 300);
  const at = (environmentId) => (environmentId ? `environmentId "${environmentId}", ` : '');
  const steering = (id, message, environmentId) => `Call \`t3_thread_send\` with ${at(environmentId)}threadId "${id}", mode "steer" and, as the message, exactly the text between the two lines of dashes, word for word and without those lines.\n----------\n${message}\n----------`;
  const stopping = (id, environmentId) => `Call \`t3_thread_interrupt\` with ${at(environmentId)}threadId "${id}", stop true and reason "crew stopped this agent".`;
  const notArrived = (said) => new CrewError(`The message did not arrive in the agent's thread. The helper that was to send it said: ${inShort(said)}`);
  const goesOn = (said) => new CrewError(`The agent was told to stop, but its thread says that it goes on. The helper that was to stop it said: ${inShort(said)}`);

  /** Puts a message into the turn an agent is in. */
  async function steer(thread, message) {
    const said = await help('steer', steering(thread, message));
    const messages = () => once({ thread }).then((seen) => seen.messages ?? [], (e) => (unlessCrewError(e), []));
    const arrived = await until(TRIES.cancelled, async () => (await messages()).some((m) => m.role !== 'assistant' && plain(m.text ?? '').includes(plain(message))));
    if (!arrived) throw notArrived(said);
  }

  // ---- an agent on another machine

  /** Whether another machine answers now, asked twice before it counts as off: an agent there would be given up for it. */
  async function answers(environmentId) {
    const there = async () => (await json(['environment', 'list'])).find((e) => e.environmentId === environmentId);
    const first = await there();
    if (first?.status === 'reachable') return;
    if (first) await sleep(LOOK_AGAIN_MS);
    const link = first && (await there());
    if (link?.status !== 'reachable') throw new CrewError(link ? `Its machine does not answer${link.lastError ? `: ${link.lastError}` : '.'}` : 'T3 Code here is not linked to its machine any more.');
  }

  /**
   * A thread on another machine as a helper reads it, `{ thread, items }`, or null when it is gone. A helper is a model
   * and may give something else: only the thread that was asked for counts, and one is gone when two helpers say so.
   */
  async function read(environmentId, id, limit = 1, chars = COMPARED * 4) {
    let missing = 0;
    let said;
    for (let i = 0; i < TRIES.read; i += 1) {
      said = await help('read', `Call \`t3_thread_read\` with environmentId "${environmentId}", threadId "${id}", limit ${limit} and maxCharsPerItem ${chars}.`);
      const given = objectIn(said);
      if (given?.thread?.threadId === id && given.thread.status) return { thread: given.thread, items: Array.isArray(given.items) ? given.items : [] };
      if (given?.code === 'thread_not_found') missing += 1;
    }
    if (missing === TRIES.read) return null;
    throw new CrewError(`The agent's thread on the other machine could not be read. The helper that was to read it said: ${inShort(said)}`);
  }

  const stateAway = async (environmentId, id) => {
    const seen = await read(environmentId, id);
    return seen ? stateOf(seen.thread) : 'ended';
  };

  /** Whether an agent there has ended, by its thread and nothing else: two looks must agree, as here. */
  async function endedAway(environmentId, id) {
    if ((await stateAway(environmentId, id)) !== 'ended') return false;
    await sleep(LOOK_AGAIN_MS);
    return (await stateAway(environmentId, id)) === 'ended';
  }

  /** The run of an agent there and its thread: `{ run, id }`, each null when there is none. */
  async function runAway({ ref, thread }) {
    const shown = isRun(ref) ? await json(['workflow', 'show', ref]).catch(gone) : null;
    if (!thread && !isRun(ref)) throw new CrewError('Neither a thread nor a run of this agent is recorded, so crew cannot reach it.');
    return { run: shown?.run ?? null, id: thread ?? shown?.steps[0]?.threadId ?? null };
  }

  async function lookAway(given) {
    const { run, id } = await runAway(given);
    if (run && run.endedAt === null) {
      // Its run is here, and says the same while the other machine is off.
      await answers(given.environmentId);
      return { state: 'working' };
    }
    if (!id) return { state: 'ended' };
    const state = await stateAway(given.environmentId, id);
    if (state !== 'ended') return { state };
    await sleep(LOOK_AGAIN_MS);
    return { state: await stateAway(given.environmentId, id) };
  }

  async function saidAway(given) {
    const { run, id } = await runAway(given);
    // Its run ends with its first turn. When that was not its last word, a command that it waited for has woken it since.
    const first = run?.result?.outcome === 'done' ? [String(run.result.value)] : [];
    if (/^\W*RESULT:/m.test(first[0] ?? '')) return first;
    const seen = id && (await read(given.environmentId, id, 3, SAID_CHARS));
    const said = (seen?.items ?? []).filter((i) => i.type === 'assistant_message').map((i) => i.text ?? '');
    return said.length ? said : first;
  }

  /** Puts a message into the turn an agent there is in; false when it is in none. */
  async function steerAway(environmentId, id, message) {
    const said = await help('steer', steering(id, message, environmentId));
    const seen = await read(environmentId, id, 5);
    if (seen?.items.some((i) => i.type === 'user_message' && plain(i.text ?? '').includes(plain(message).slice(0, COMPARED)))) return true;
    if (seen && !seen.thread.activeRunId) return false;
    throw notArrived(said);
  }

  async function stopAway(given) {
    const { environmentId, ref } = given;
    if (isRun(ref)) await cancel(ref, 'crew stopped this agent');
    const { id } = await runAway(given);
    // Its run was cancelled before there was an agent.
    if (!id) return {};
    // Always, since the cancel may have reached nothing and does not say so.
    const said = await help('stop', stopping(id, environmentId));
    if (await until(TRIES.stoppedAway, () => endedAway(environmentId, id))) return {};
    throw goesOn(said);
  }

  async function stop({ ref, thread, environmentId }) {
    if (environmentId) return stopAway({ ref, thread, environmentId });
    const agent = { ref, thread };
    // It ends the run, and the turn when that is the one the run started. Whether it did, the thread says.
    if (isRun(ref)) await cancel(ref, 'crew stopped this agent');
    if (await ends(agent, isRun(ref) ? TRIES.cancelled : 1)) return {};
    const id = thread ?? (await json(['workflow', 'show', ref])).steps[0]?.threadId;
    const said = await help('stop', stopping(id));
    if (await ends(agent, TRIES.stopped)) return {};
    throw goesOn(said);
  }

  /** Stops the agent of a run of which only the id is known, wherever it is. */
  async function stopRun(ref) {
    const step = async () => (await json(['workflow', 'show', ref])).steps[0];
    let its = await step();
    if (!its?.threadId) {
      // It has no agent yet. One that came just before the cancel is there after it.
      await cancel(ref, 'crew stopped this agent');
      its = await step();
    }
    const on = its?.environmentId;
    if (on && !hosts.some((h) => h.environmentId === on)) throw new CrewError("Its agent is on a machine that this one's settings (machine.hosts) do not name.");
    await stop({ ref, thread: its?.threadId, environmentId: on });
  }

  /** How busy a machine is, as a helper read it (this one without `environmentId`); null when it gave no usable answer. */
  async function loadOf(environmentId) {
    try {
      const given = objectIn(await help(`load ${environmentId ?? 'here'}`, `Call \`t3_environment_read\` with ${environmentId ? `environmentId "${environmentId}"` : 'no arguments'}.`));
      // The load of another machine than was asked for would send agents to a full one.
      return (!environmentId || given?.environmentId === environmentId) && readingOf(given?.machine) ? given.machine : null;
    } catch (e) {
      unlessCrewError(e);
      return null;
    }
  }

  return {
    /** Whether agents can be started at all, checked before anything is reserved. Puts crew's workflow in place. */
    async ready() {
      await json(['workflow', 'list']);
      await json(['thread', 'list', '--project', project]);
      install();
    },

    /**
     * With `target.environmentId` the agent starts on that machine, in the project it has there. One that the same
     * attempt started already may be on another than is asked for now; `elsewhere` then says which, by its name in the
     * settings, null for this one.
     */
    async start({ work, title, message, target, attempt }) {
      const environment = target?.environmentId;
      const { ref, thread, on } = await launch(nameOf({ work, title, attempt }), {
        title, brief: message, timeout: AGENT_TIMEOUT, base, permissions: PERMISSIONS, ...(environment ? { environment, project: target.projectId } : { project }), ...(target?.model ? modelOf(target) : {}),
      });
      if (on === (environment ?? null)) return { ref, thread };
      const host = hosts.find((h) => h.environmentId === on);
      if (on && !host) throw new CrewError("This work has an agent already, on a machine that this one's settings (machine.hosts) do not name.");
      return { ref, thread, elsewhere: host?.name ?? null };
    },

    look,

    /** What an agent has said of late, oldest first. */
    async said(given) {
      if (given.environmentId) return saidAway(given);
      return ((await once(given)).messages ?? []).filter((m) => m.role === 'assistant').map((m) => m.text ?? '');
    },

    /** The runs of crew's workflow that have not ended and whose title starts with `title`, as `{ ref }`. */
    async going(title) {
      const runs = await json(['workflow', 'list', '--limit', '500']);
      return runs.filter((r) => r.workflow === WORKFLOW && r.endedAt === null && String(r.title).startsWith(title)).map((r) => ({ ref: r.runId }));
    },

    /** `attempt` is for work on something anew, by an agent that ended its turn. Without it the message is for one at work. */
    async message({ threadId, message, environmentId, attempt }) {
      if (environmentId) {
        if (!attempt && (await steerAway(environmentId, threadId, message))) return { ref: threadId };
        // T3 Code keeps it until the turn is over, when the agent is in one after all.
        const { ref } = await launch(`${repo} message ${threadId} ${attempt ?? now()}`, { title: plain(message).slice(0, 60), brief: message, timeout: AGENT_TIMEOUT, thread: { threadId, environment: environmentId } });
        return { ref };
      }
      const inTurn = async () => Boolean((await once({ thread: threadId })).turn);
      try {
        if (await inTurn()) {
          try {
            await steer(threadId, message);
            return { ref: threadId };
          } catch (e) {
            // T3 Code steers a running turn only, and this one may have ended meanwhile.
            if (e instanceof TooLongError || !(e instanceof CrewError) || (await inTurn())) throw e;
          }
        }
        // Also for one that waits for a command in the background: it takes this up at once, and is still woken later.
        return { ref: (await launch(`${repo} message ${threadId} ${attempt ?? now()}`, { title: plain(message).slice(0, 60), brief: message, timeout: AGENT_TIMEOUT, thread: { threadId } })).ref };
      } catch (e) {
        if (!(e instanceof TooLongError)) throw e;
        // This way takes any length, but an agent at work reads it only when its turn is over.
        await json(['thread', 'send', threadId, '-'], { input: message });
      }
      return { ref: threadId };
    },

    stop,

    /** The agent that `start` with the same `work`, `title` and `attempt` started, if it did: nothing is started by looking. */
    async stopStarted(given) {
      // Also a run that is over: its agent may go on, and only the thread says so.
      for (const ref of await runsNamed(nameOf(given))) await stopRun(ref);
      return {};
    },

    // Not by the workflow: T3 Code leaves its threads out of the sidebar, and the owner has to find these.
    // It takes no key either, so one that may be open already is looked for among the project's threads: `lapsed`
    // are when it was reserved, each time, and `known` are threads that are something else's.
    async openThread({ title, message, modelSelection: m, environmentId, lapsed = [], known = [] }) {
      if (environmentId) throw new CrewError('crew run opens threads on this machine only.');
      if (lapsed.length) {
        const its = (t) => lapsed.some((at) => Date.parse(t.createdAt) >= Date.parse(at) && Date.parse(t.createdAt) - Date.parse(at) < OPENED_WITHIN_MS);
        const there = (await json(['thread', 'list', '--project', project])).find((t) => t.title === title && !known.includes(t.threadId) && its(t));
        if (there) return { thread: there.threadId };
      }
      const model = m ? ['--provider', m.instanceId, '--model', m.model, ...optionsOf(m.options).flatMap((o) => ['--option', `${o.id}=${o.value}`])] : [];
      return { thread: (await json(['thread', 'start', project, '-', '--title', title, ...model], { input: message })).threadId };
    },

    // A thread that a program opened stands on its own already: T3 Code groups only those that an agent opened.
    ungroup: async () => ({}),

    async load({ machines }) {
      return JSON.stringify(Object.fromEntries(await Promise.all(machines.map(async (m) => [m.host, (m.environmentId ? null : measure()) ?? (await loadOf(m.environmentId))]))));
    },
  };
}
