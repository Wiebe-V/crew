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
//
// T3 Code leaves a thread that a workflow made out of its sidebar, and nothing brings it back (`trials/in-the-sidebar.md`).
// A thread that only gets its message from one does stand there. So a start is two runs, each with a key: a helper opens a
// thread that does nothing yet, on a branch named after the start, and once crew has seen that it is that one, the agent's
// run gives it its brief. T3 Code makes no second thread on a branch that is there, so a start that is tried again finds the
// first. When no thread can be opened the agent starts out of sight, as it does with the setting off: work goes before
// being seen.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readingOf } from './load.mjs';
import { openChat, questionsTitle, threadsToSettle } from './plan.mjs';
import { CrewError } from './sh.mjs';
import { whenFree } from './state.mjs';
import { TooLongError, t3 as callT3, t3Home } from './t3.mjs';

const WORKFLOW = 'crew-agent';
const WORKFLOW_FILE = fileURLToPath(new URL('../templates/crew-agent.workflow.ts', import.meta.url));
/** The first version of the workflow whose runs have the name they were started under as their tag. */
const TAGGED_SINCE = 4;

/** The time between two looks that must agree. T3 Code marks a turn cancelled when it restarts, and goes on in a new one. */
export const LOOK_AGAIN_MS = 10_000;
/** How long to look for the end of something, every so often: a start, a helper, a stop. */
const EVERY_MS = 2000;
const TRIES = { start: 30, helper: 100, cancelled: 3, begun: 5, stopped: 10, read: 2, stoppedAway: 2, open: 2 };
/** The most threads on other machines that one tick takes out of the sidebar: each takes a helper. */
const SETTLED_AWAY = 3;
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
    const there = whenFree(() => readFileSync(file, 'utf8'));
    if (!there.includes(`'${WORKFLOW}'`) || !versionIn(there)) throw new CrewError(`${file} is not crew's, and crew needs that name for its own workflow. Move the file, then run this again.`);
    if (versionIn(there) >= versionIn(ours)) return false;
  }
  // Whole under a name T3 Code does not load first: it watches this folder.
  const temp = join(folder, `.${WORKFLOW}.${process.pid}.tmp`);
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(temp, ours);
    // Ticks of other projects may be putting theirs there at the same moment.
    whenFree(() => renameSync(temp, file));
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
/** How much of a message a helper gets to see for its last line: cut off by T3 Code, a message has lost that line. */
const SAID_CHARS = 8000;

/** The JSON object in what a helper said, which may stand between other words; null when there is none. */
function objectIn(said) {
  try {
    return JSON.parse(said.slice(said.indexOf('{'), said.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
}

/** How many there are of something: a list as T3 Code gives it, or the number a helper was asked for; null for neither. */
const countOf = (value) => (Array.isArray(value) ? value.length : Number.isInteger(value) && value >= 0 ? value : null);

/**
 * What a helper found of thread `id`, `{ thread, last }`, from the few fields it was asked for; null when that is not
 * what it gave. A field that is missing or a status T3 Code does not have may be a slip, and a slip must never read as an
 * agent that ended. One that gave the tool's whole answer after all did no harm: there, a list that is left out is empty.
 */
function shortRead(given, id) {
  const whole = given?.thread;
  const { threadId, status, pendingRequestCount, pendingBackgroundTasks } = whole ?? given ?? {};
  const requests = countOf(pendingRequestCount);
  const tasks = countOf(whole ? (pendingBackgroundTasks ?? []) : pendingBackgroundTasks);
  if (threadId !== id || !(LIVE.has(status) || OVER.has(status)) || requests === null || tasks === null) return null;
  const said = whole ? (given.items ?? []).findLast?.((i) => i?.type === 'assistant_message')?.text : given.last;
  return { thread: { threadId, status, pendingRequestCount: requests, pendingBackgroundTasks: Array(tasks).fill({}) }, last: typeof said === 'string' ? said : null };
}

const pauseFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The calls for one project: `project` is its folder as T3 Code knows it, `base` the branch agents start from, `helper` the
 * model of a helper as `{ provider, model, effort }`, or null for the project's usual one. `hosts` are the other machines
 * in this one's settings (`{ name, environmentId }`). `measure` gives this machine's load, or null when crew cannot
 * measure it. `sidebar`: whether the agents stand in T3 Code's sidebar. `t3`, `sleep`, `now` and `install` are for tests.
 */
export function t3Agents({ repo, project, base, helper = null, hosts = [], measure = () => null, sidebar = false, t3 = callT3, sleep = pauseFor, now = Date.now, install = installWorkflow }) {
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

  const dead = (r) => ['cancelled', 'failed'].includes(r.status) || r.result?.outcome === 'failed';

  /** A run with an agent at work in it: `{ ref, thread, on }`, where `on` is the environment id of its machine, null for this one. */
  async function launch(key, given) {
    // The same for every try below, so that whoever looks for the name finds them all (`runsNamed`).
    const input = { tag: key, ...given };
    let run = await begin(key, input);
    // Planned again after a failed try that left nothing on the board: a key never starts anything twice, so take the next.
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
  /**
   * Has a helper make one call, and gives what it said about it. With a `key` it is one helper however often that is asked.
   * `usual`: on the project's usual model. `answer` is what it is asked for.
   */
  async function help(what, call, { key, tags, usual = false, answer = 'Then answer with only the JSON the tool gave, or its error.' } = {}) {
    helpers += 1;
    const model = usual ? null : helper && { providerInstanceId: helper.provider, model: helper.model, options: helper.effort ? { effort: helper.effort } : {} };
    const brief = `You carry out one call for a program and end. ${call}\n\nDo nothing else. ${answer}`;
    const { ref } = await launch(key ?? `${repo} helper ${what} ${now()} ${helpers}`, { title: `helper: ${what}`, brief, timeout: HELPER_TIMEOUT, project, permissions: PERMISSIONS, ...(tags ? { tags } : {}), ...modelOf(model) });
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
   * A thread on another machine as a helper reads it, or null when it is gone. A helper is a model and may give something
   * else: `take` makes of its answer what is asked for, or null when it is not that, and a thread is gone when two
   * helpers say so.
   */
  async function read(environmentId, id, { limit = 1, chars = COMPARED * 4, answer, take }) {
    let missing = 0;
    let said;
    for (let i = 0; i < TRIES.read; i += 1) {
      said = await help('read', `Call \`t3_thread_read\` with environmentId "${environmentId}", threadId "${id}", limit ${limit} and maxCharsPerItem ${chars}.`, { answer });
      const given = objectIn(said);
      const found = take(given);
      if (found) return found;
      if (given?.code === 'thread_not_found') missing += 1;
    }
    if (missing === TRIES.read) return null;
    throw new CrewError(`The agent's thread on the other machine could not be read. The helper that was to read it said: ${inShort(said)}`);
  }

  // Only what crew goes by, a few words: a small model that has to repeat a whole thread as JSON gets it wrong now and then.
  const shortAnswer = (last) => `Then answer with only this JSON, each value taken from what the tool gave about the thread:
{"threadId": "<its threadId>", "status": "<its status>", "pendingRequestCount": <its pendingRequestCount>, "pendingBackgroundTasks": <how many entries its pendingBackgroundTasks has, 0 without any>${last ? ', "last": <text, see below>' : ''}}${last ? '\n"last" is one line of the newest item whose type is `assistant_message`: the last line in it with `RESULT:`, or without one its last line; word for word, and no more than that line. It is null when there is no such item.' : ''}
When the tool gives an error, answer with only {"code": "<the code of the error>"}.`;

  /** What a look needs of a thread there, `{ thread, last }`; `last` is null unless it is asked for. */
  const readShort = (environmentId, id, { last = false } = {}) => read(environmentId, id, { ...(last ? { limit: 3, chars: SAID_CHARS } : {}), answer: shortAnswer(last), take: (given) => shortRead(given, id) });

  /** The thread with its newest items, `{ thread, items }`, to see whether a message arrived in it. */
  const readItems = (environmentId, id, limit) => read(environmentId, id, { limit, take: (given) => (given?.thread?.threadId === id && given.thread.status ? { thread: given.thread, items: Array.isArray(given.items) ? given.items : [] } : null) });

  /** The branch of a thread there, or null when the thread is gone. */
  const branchAway = async (environmentId, id) =>
    (await read(environmentId, id, {
      answer: 'Then answer with only this JSON, each value taken from what the tool gave about the thread: {"threadId": "<its threadId>", "branch": "<its branch>"}. When the tool gives an error, answer with only {"code": "<the code of the error>"}.',
      take: (given) => { const its = given?.thread ?? given; return its?.threadId === id && typeof its.branch === 'string' ? its : null; },
    }))?.branch ?? null;

  const stateAway = async (environmentId, id) => {
    const seen = await readShort(environmentId, id);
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
    const seen = id && (await readShort(given.environmentId, id, { last: true }));
    return seen?.last ? [seen.last] : first;
  }

  /** Puts a message into the turn an agent there is in; false when it is in none. */
  async function steerAway(environmentId, id, message) {
    const said = await help('steer', steering(id, message, environmentId));
    const seen = await readItems(environmentId, id, 5);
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

  // ---- in the sidebar

  const hash = (text) => createHash('sha256').update(text).digest('hex');
  const name = repo.split('/').pop();
  // The same on every machine and in every tick, so that all of a project's threads come together in it.
  const group = { id: hash(`crew ${repo.toLowerCase()}`).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-4$3-8$4-$5'), name };

  // How crew finds what stands in the sidebar of another machine, where `t3` lists nothing: by the runs here.
  const SHOWN = `${repo} shown`;
  const SETTLED = `${repo} settled`;
  const shownAs = (environment, thread) => (sidebar && environment ? { tags: [SHOWN, `on ${environment}`, ...(thread ? [`thread ${thread}`] : [])] } : {});
  const tagged = async (tag) => (await json(['workflow', 'list', '--tag', tag, '--limit', '500'])).filter((r) => r.workflow === WORKFLOW && r.tags?.includes(tag));
  const tagOf = (run, kind) => run.tags.find((t) => t.startsWith(`${kind} `))?.slice(kind.length + 1);

  /**
   * Opens a thread for the agent of the start `start`, in the project's group, or finds the one that an earlier try opened.
   * It does nothing until it gets a message. Gives its id, or null when there is none to be sure of: a helper is a model, and
   * a brief in someone else's thread is worse than an agent out of sight, so only one on the branch of this start counts.
   */
  async function open(start, { title, target }) {
    const environmentId = target?.environmentId;
    // Not named, the model would be the helper's here, and on another machine one that it may not have.
    if (!base || (environmentId && !target.model)) return null;
    // By its end it is known, since a title may be changed between two tries. Its beginning is as T3 Code itself names one.
    const mark = `-${hash(start).slice(0, 12)}`;
    const branch = `t3/${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, 40).replace(/-$/, '')}${mark}`;
    const there = environmentId ? { environmentId } : {};
    const thread = {
      ...there, ...(environmentId ? { projectId: target.projectId } : {}), title: `${title} · ${name}`, runtimeMode: PERMISSIONS,
      ...(target?.model ? { modelSelection: { instanceId: target.providerInstanceId, model: target.model, ...(target.options ? { options: target.options } : {}) } } : {}),
      workspaceStrategy: { type: 'worktree', baseRef: base, startFromOrigin: true, branch },
    };
    const call = `The call is \`t3_thread_launch\`, with exactly these arguments and no message: ${JSON.stringify(thread)}. Two things belong to it. If it is refused because the branch exists already, the thread was opened before: find it with \`t3_thread_list\`${environmentId ? ' there' : ''} (titleContains ${JSON.stringify(thread.title)}) and \`t3_thread_read\`. It is the one whose \`branch\` is "${branch}", and no other will do. Then put the thread in its group: call \`t3_thread_group\` with ${JSON.stringify({ ...there, action: 'group', group })} and its threadId.`;
    const answer = 'Then answer with only the JSON {"threadId": "<the id of that thread>"}, or the error that kept you from it.';
    for (let i = 1; i <= TRIES.open; i += 1) {
      const id = objectIn(await help('open', call, { key: `${start} open ${environmentId ?? 'here'} ${i}`, usual: !target?.model, answer, ...shownAs(environmentId) }))?.threadId;
      if (typeof id !== 'string') continue;
      const its = environmentId ? await branchAway(environmentId, id) : (await json(['thread', 'show', id, '--messages', '1']).catch(gone))?.thread.branch;
      if (its?.endsWith(mark)) return id;
    }
    return null;
  }

  /**
   * The thread for a start, as `{ opened }`, or `{}` for an agent out of sight: also when the start has its agent already.
   * `unseen` is why none could be opened.
   */
  async function threadFor(start, given) {
    if (!sidebar || (await tagged(start)).some((r) => !dead(r))) return {};
    try {
      const opened = await open(start, given);
      return opened ? { opened } : { unseen: 'no helper opened a thread for it' };
    } catch (e) {
      return { unseen: unlessCrewError(e).message };
    }
  }

  /** What stands in the sidebar here, as `threadsToSettle` takes it. */
  const shownHere = (threads) => threads.map((t) => ({ thread: t.threadId, state: stateOf(t), settled: t.settled, pinned: t.pinned, since: t.updatedAt }));

  /** The same of other machines, by the last run of each thread. T3 Code there refuses to settle one that still works. */
  async function shownAway() {
    const [shown, tries] = await Promise.all([tagged(SHOWN), tagged(SETTLED)]);
    const threads = new Map();
    // Newest first.
    for (const run of shown) {
      const environmentId = tagOf(run, 'on');
      const thread = tagOf(run, 'thread') ?? objectIn(String(run.result?.value ?? ''))?.threadId;
      if (!thread || threads.has(thread) || !hosts.some((h) => h.environmentId === environmentId)) continue;
      const own = tries.filter((r) => tagOf(r, 'run') === run.runId);
      const settled = own.some((r) => {
        const said = r.result?.outcome === 'done' ? objectIn(String(r.result.value)) : null;
        return said && (!said.code || said.code === 'thread_not_found');
      });
      threads.set(thread, { thread, environmentId, run: run.runId, state: run.endedAt === null ? 'working' : 'ended', settled, since: run.endedAt, tried: own[0]?.startedAt });
    }
    return [...threads.values()];
  }

  async function settle({ atWork, chats, quietMinutes }) {
    const rule = { atWork, quietMinutes, now: new Date(now()).toISOString() };
    // A refusal is no failure: something began in it since, and a later tick looks again.
    const threads = await json(['thread', 'list', '--project', project]);
    const over = threadsToSettle(shownHere(threads.filter((t) => t.group?.id === group.id)), rule);
    // Chats with questions that are all answered, or were asked again in the one chat.
    const done = chats ? threadsToSettle(shownHere(threads.filter((t) => t.title === questionsTitle(repo))), { ...rule, atWork: [...atWork, ...chats] }) : [];
    for (const t of [...over, ...done]) await t3(['thread', 'settle', t.thread, '--json']);
    if (!hosts.length) return {};
    await Promise.all(threadsToSettle(await shownAway(), rule).slice(0, SETTLED_AWAY).map((t) =>
      help('settle', `Call \`t3_thread_organize\` with environmentId "${t.environmentId}", threadId "${t.thread}" and action "settle".`, { tags: [SETTLED, `run ${t.run}`] })));
    return {};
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

  /** Whether T3 Code here says that another machine is reachable: true, false, or null when it did not say. */
  const isThere = (environmentId) =>
    json(['environment', 'list']).then((all) => all.find((e) => e.environmentId === environmentId)?.status === 'reachable', (e) => (unlessCrewError(e), null));

  /**
   * How busy a machine is, as a helper read it (this one without `environmentId`), or null when it gave no usable answer. A
   * helper that fails says nothing of another machine, whose agents would be given up for it. So that one's link is asked
   * too: `{ answers }`, as `readLoads` in lib/load.mjs takes it, or null when it really is not there.
   */
  async function loadOf(environmentId) {
    const read = await helperLoad(environmentId);
    if (read || !environmentId) return read;
    const there = await isThere(environmentId);
    return there === false ? null : { answers: there };
  }

  async function helperLoad(environmentId) {
    try {
      const given = objectIn(await help(`load ${environmentId ?? 'here'}`, `Call \`t3_environment_read\` with ${environmentId ? `environmentId "${environmentId}"` : 'no arguments'}.`));
      // The load of another machine than was asked for would send agents to a full one.
      return (!environmentId || given?.environmentId === environmentId) && readingOf(given?.machine) ? given.machine : null;
    } catch (e) {
      unlessCrewError(e);
      return null;
    }
  }

  /** Opens an ordinary thread in the project, through no workflow: T3 Code leaves the threads of those out of the sidebar. */
  async function newThread({ title, message, modelSelection: m }) {
    const model = m ? ['--provider', m.instanceId, '--model', m.model, ...optionsOf(m.options).flatMap((o) => ['--option', `${o.id}=${o.value}`])] : [];
    return { thread: (await json(['thread', 'start', project, '-', '--title', title, ...model], { input: message })).threadId };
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
      const start = nameOf({ work, title, attempt });
      const { opened, unseen } = await threadFor(start, { title, target });
      const said = unseen ? { unseen } : {};
      const { ref, thread, on } = await launch(start, opened ? { title, brief: message, timeout: AGENT_TIMEOUT, thread: { threadId: opened, ...(environment ? { environment } : {}) }, ...shownAs(environment, opened) } : {
        title, brief: message, timeout: AGENT_TIMEOUT, base, permissions: PERMISSIONS, ...(environment ? { environment, project: target.projectId } : { project }), ...(target?.model ? modelOf(target) : {}),
      });
      if (on === (environment ?? null)) return { ref, thread, ...said };
      const host = hosts.find((h) => h.environmentId === on);
      if (on && !host) throw new CrewError("This work has an agent already, on a machine that this one's settings (machine.hosts) do not name.");
      return { ref, thread, ...said, elsewhere: host?.name ?? null };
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
        const { ref } = await launch(`${repo} message ${threadId} ${attempt ?? now()}`, { title: plain(message).slice(0, 60), brief: message, timeout: AGENT_TIMEOUT, thread: { threadId, environment: environmentId }, ...shownAs(environmentId, threadId) });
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
      return newThread({ title, message, modelSelection: m });
    },

    /**
     * Puts `message` in the project's one chat with open questions, or opens that when there is none (`openChat`). A busy one
     * takes it as its next turn, so nothing is lost and the owner is not interrupted. When T3 Code gives no answer nobody knows
     * whether there is one, so none is opened: this fails, and a later look asks again.
     */
    async questionChat({ title, message, modelSelection, chats = [] }) {
      const chat = openChat(await json(['thread', 'list', '--project', project]), { chats, title });
      if (!chat) return newThread({ title, message, modelSelection });
      // T3 Code would take this message for the owner's answer to what it asks.
      if (chat.waitingForInput) throw new CrewError('The chat with open questions waits for an answer of the owner in a dialog, so nothing was sent to it. A later look tries again.');
      await json(['thread', 'send', chat.threadId, '-'], { input: message });
      return { thread: chat.threadId };
    },

    // A thread that a program opened stands on its own already: T3 Code groups only those that an agent opened.
    ungroup: async () => ({}),

    /**
     * Takes the threads of agents that ended out of the sidebar, here and on other machines (`threadsToSettle` in
     * lib/plan.mjs). `atWork` are the threads the board shows at work. A new message brings a thread back.
     */
    settle,

    async load({ machines }) {
      return JSON.stringify(Object.fromEntries(await Promise.all(machines.map(async (m) => [m.host, (m.environmentId ? null : measure()) ?? (await loadOf(m.environmentId))]))));
    },
  };
}
