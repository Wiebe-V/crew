// The calls on agents that lib/run.mjs needs, for Claude Code by itself: its command `claude`, without T3 Code. The same
// calls as lib/agents.mjs, and the comment at the top of lib/run.mjs says what each takes and gives.
//
// Each agent has a process of crew's own that stays with it, its keeper (lib/claude-keeper.mjs). These calls start one or
// ask it something, so any later process can go on with an agent that an earlier one started.
//
// An agent's id is both its `ref` and its `thread`. It is made from what the work is and which try at it this is, so a
// start that is asked for again finds the agent that is there, and two at the same moment meet at its keeper's lock.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS, KEPT, askKeeper, claudeCommand, errorsFile, folderOf, forgetAgent, isAgentId, isOver, lastSeen, lockName, readAgent, saidFile, tailOf, writeAgent } from './claude-keeper.mjs';
import { endTree, isRunning } from './processes.mjs';
import { tryLock } from './run-lock.mjs';
import { CrewError, spawnAsync } from './sh.mjs';
import { HOME } from './state.mjs';

const KEEPER = fileURLToPath(new URL('./claude-keeper.mjs', import.meta.url));
const windows = process.platform === 'win32';

/** How often to look whether an agent has begun, and for how long: a large repository takes a while to fetch and lay out. */
const EVERY_MS = 200;
const START_LIMIT_MS = 5 * 60_000;
/** How long a keeper may take to answer. It does nothing that takes long before it does. */
const ANSWER_LIMIT_MS = 10_000;
const TRIES = 20;
/** How long a stop may take: all it started is looked up, more than once. */
const STOP_LIMIT_MS = 90_000;
const SIGNED_IN_LIMIT_MS = 60_000;
/** How long after its reservation a thread that was never recorded may have been opened. One opened later is another's. */
const OPENED_WITHIN_MS = 2 * 60_000;
/** An agent that is over is remembered this long, so that a start asked for again still finds it. */
const FORGET_MS = 24 * 3600_000;
/** How much of the end of what an agent said is read to find its last messages. */
const SAID_BYTES = 2 * 1024 * 1024;
const SAID_KEPT = 10;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---- the command --------------------------------------------------------------------------------------------------------

/** Where `claude` is, as a list of the program and what comes before its arguments. Its own installer puts it in `.local/bin`, which is not on every PATH. */
export function findClaude({ path = process.env.PATH ?? '', home = homedir(), onWindows = windows } = {}) {
  const names = onWindows ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const folders = [...path.split(delimiter).filter(Boolean), join(home, '.local', 'bin')];
  const found = folders.flatMap((f) => names.map((n) => join(f, n))).find((f) => existsSync(f));
  if (!found) throw new CrewError("Claude Code's command `claude` was not found on this machine, and crew starts its agents with it. Install Claude Code, or put `claude` on the PATH.");
  return [found];
}

// How the owner signs in, and where Claude Code finds its settings and its shell: these go along. So does where T3 Code is,
// if it is here: crew, run by the agent, must find the same as the crew that started it (`wayHere` in lib/way.mjs).
const GOES_ALONG = /^(T3CODE_HOME|T3CODE_CLI_PATH|CLAUDE_CONFIG_DIR|CLAUDE_CODE_(OAUTH_TOKEN|GIT_BASH_PATH|USE_\w+|SKIP_\w+_AUTH))$/;
const STAYS_BEHIND = /^(T3CODE_|CLAUDE|ELECTRON_|AI_AGENT$|CREW_AGENT$|CREW_PINNED$)/;

/**
 * The environment for an agent. crew may itself be run by an agent, and what tells that one which session it is, how hard
 * to think or where its messages go is not for the new one.
 */
export const envFor = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k]) => GOES_ALONG.test(k) || !STAYS_BEHIND.test(k)));

/** Why the `claude` that `command` runs cannot be used, or null when it is signed in. */
export async function claudeProblem(command) {
  const [cmd, args, options] = claudeCommand(command, ['auth', 'status']);
  const r = await spawnAsync(cmd, args, { timeoutMs: SIGNED_IN_LIMIT_MS, env: envFor(), options });
  let status = null;
  try {
    status = JSON.parse(r.stdout);
  } catch {}
  if (status?.loggedIn === false) return 'Claude Code is not signed in on this machine, so crew cannot start agents with it. Run `claude auth login`, then try again.';
  if (r.error || r.status !== 0 || status?.loggedIn !== true) return `Claude Code did not say whether it is signed in: ${r.error?.message ?? (r.timedOut ? 'no answer in time' : (r.stderr || r.stdout).trim().slice(0, 300) || `it ended with ${r.status}`)}`;
  return null;
}

/**
 * The calls for one project: `project` is its folder, `base` the branch agents start from. `measure` gives this machine's
 * load. `command` (as `findClaude` gives it), `now` and the limits are for tests.
 */
export function claudeAgents({ repo, project, base, measure = () => null, command = null, now = Date.now, startLimitMs = START_LIMIT_MS, answerLimitMs = ANSWER_LIMIT_MS, stopLimitMs = STOP_LIMIT_MS }) {
  const claude = () => command ?? findClaude();

  const here = ({ environmentId, target }) => {
    if (environmentId ?? target?.environmentId) throw new CrewError('This agent belongs on another machine, and without T3 Code crew can only handle agents on this one.');
  };
  const find = ({ ref, thread }) => readAgent(isAgentId(thread) ? thread : ref);
  const found = (id) => ({ ref: id, thread: id });

  /** What tells one try at a piece of work from every other: `start` and `stopStarted` must make the same of it. */
  const keyOf = ({ work, title, attempt }) => `${repo} ${work ?? `start ${title}`} ${attempt ?? now()}`;
  /** The id of the agent of a key, and of the `n`th one, when those before it came to nothing. */
  const idOf = (key, n = 1) => createHash('sha256').update(n === 1 ? key : `${key} /${n}`).digest('hex').slice(0, 32);

  // ---- starting

  /** Starts a keeper with this order. Returns `{ exited }`: the code it ended with, or null while it is there. */
  function keeper(order) {
    // Before anything runs: `stopStarted` goes by this folder.
    mkdirSync(folderOf(order.id), { recursive: true });
    const errors = openSync(errorsFile(order.id), 'a');
    // Not in the agent's folder, which a process that works in it would keep from being removed.
    const child = spawn(process.execPath, [KEEPER], { cwd: homedir(), env: { ...envFor(), CREW_HOME: resolve(HOME) }, detached: true, windowsHide: true, stdio: ['pipe', 'ignore', errors] });
    closeSync(errors);
    const seen = { exited: null };
    child.on('error', () => (seen.exited = -1));
    child.on('exit', (code) => (seen.exited = code ?? -1));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(order));
    child.unref();
    return seen;
  }

  /**
   * Gives an order to a new keeper and waits for what comes of it: the agent as it is known then, whoever's order it took
   * up, or null when another keeper has it and that one is still to be asked.
   */
  async function give(order) {
    const by = randomUUID();
    const kept = keeper({ by, command: claude(), ...order });
    for (const from = Date.now(); Date.now() - from < startLimitMs; await sleep(EVERY_MS)) {
      // Asked before the agent is read: a keeper writes first and ends then.
      const { exited } = kept;
      const agent = readAgent(order.id);
      if (agent?.by === by && (agent.began === by || isOver(agent))) return agent;
      if (exited === null) continue;
      if (exited !== KEPT && exited !== 0) throw new CrewError(`Claude Code started no agent: ${tailOf(errorsFile(order.id), 500).trim() || 'the process that was to keep it ended at once'}`);
      if (!order.start) return null;
      if (agent && agent.state !== 'starting') return agent;
      // The one that had it was killed before it got anywhere.
      if (exited === 0 || (await askKeeper(order.id, { do: 'look' }, answerLimitMs)) === null) return null;
    }
    // Whoever hears of the failure starts another, so this one must not begin after all.
    await stopAgent(order.id, order.start?.title);
    throw new CrewError('Claude Code started no agent: it had not begun in time');
  }

  const modelOf = (m) => ({ model: m?.model ?? null, effort: m?.options?.effort ?? null });

  /** Starts the agent of `key`, or finds it: also one that is over, unless it never began or was stopped. */
  async function launch(key, message, { title, base: from = null, target }) {
    // Tried again where another process had it and was cut off, and under the next id where an earlier try came to nothing.
    for (let n = 1, tries = 0; tries < TRIES; tries += 1) {
      const id = idOf(key, n);
      const there = readAgent(id);
      if (there && ['failed', 'stopped'].includes(there.state)) {
        n += 1;
        continue;
      }
      if (there && there.state !== 'starting') return found(id);
      const agent = await give({ id, message, start: { repo, title, project, base: from, ...modelOf(target) } });
      if (!agent) {
        await sleep(EVERY_MS);
        continue;
      }
      if (agent.state === 'failed' || (agent.state === 'stopped' && !agent.began)) throw new CrewError(`Claude Code started no agent: ${agent.why}`);
      return found(id);
    }
    throw new CrewError(`Claude Code started no agent: ${TRIES} tries at this work came to nothing`);
  }

  // ---- looking

  async function look(given) {
    here(given);
    const agent = find(given);
    if (!agent) return { state: 'ended' };
    const said = await askKeeper(agent.id, { do: 'look' }, answerLimitMs);
    if (said?.state) return { state: said.state };
    if (said) throw new CrewError(`The process that keeps the agent did not answer${said.why ? `: ${said.why}` : ' in time'}.`);
    // No keeper. It wrote down how the agent ended, unless it was killed; `claude` may then still be there, or not.
    const now = readAgent(agent.id);
    return { state: now && !isOver(now) && now.claude && (await isRunning(now.claude)) ? 'working' : 'ended' };
  }

  // ---- stopping

  /**
   * Stops the agent `id`, also when it is only being started. Without a keeper its place is taken for a moment, by its lock,
   * and it is written down as stopped: a keeper that was started for it and has not come up yet then leaves it so.
   */
  async function stopAgent(id, title = '') {
    let said;
    for (const from = Date.now(); Date.now() - from < stopLimitMs; await sleep(EVERY_MS)) {
      said = await askKeeper(id, { do: 'stop' }, stopLimitMs);
      if (said?.stopped) return;
      if (said) break;
      const { release } = await tryLock({ name: lockName(id), what: 'the process that keeps an agent' });
      // One that is just coming up, or on its way out.
      if (!release) continue;
      try {
        const agent = readAgent(id);
        if (agent && isOver(agent)) return;
        if (agent) await endTree(lastSeen(agent), id);
        writeAgent({ id, repo, title, project, folder: project, worktree: false, createdAt: new Date(now()).toISOString(), ...agent, state: 'stopped', attempts: [] });
        return;
      } finally {
        release();
      }
    }
    // Its keeper is there, and does not do it.
    const agent = readAgent(id);
    if (agent && !isOver(agent)) await endTree(lastSeen(agent), id);
    if ((await look({ thread: id })).state !== 'ended') throw new CrewError(`The agent was told to stop, but it goes on${said?.why ? `: ${said.why}` : '.'}`);
  }

  const known = () => (existsSync(AGENTS) ? readdirSync(AGENTS) : []).filter(isAgentId);
  const mine = () => known().map(readAgent).filter((a) => a?.repo === repo);

  /**
   * Forgets the agents nobody can need any more: those that are over since a day or more and have no worktree, since
   * `crew cleanup` takes that once the work is done, or they never had one. They are those of every project, and the ticks
   * of several begin at the same moment: one of them does it, and the others go on.
   */
  async function forgetOver() {
    const { release } = await tryLock({ name: 'forget', what: 'forgetting the agents that are over', tries: 50 });
    if (!release) return;
    try {
      for (const id of known()) {
        const agent = readAgent(id);
        if (agent ? agent.worktree && existsSync(agent.folder) : false) continue;
        // One that is gone by now was forgotten by another version of crew, which knows no such lock.
        const since = statSync(folderOf(id), { throwIfNoEntry: false })?.mtimeMs;
        if (since === undefined || Date.now() - since < FORGET_MS) continue;
        if ((await look({ thread: id })).state !== 'ended') continue;
        try {
          forgetAgent(id);
        } catch (e) {
          // Something holds a file in it. It is no reason not to start agents, and the next tick tries again.
          if (!e.code) throw e;
        }
      }
    } finally {
      release();
    }
  }

  return {
    /** Whether agents can be started at all, checked before anything is reserved. */
    async ready() {
      const problem = await claudeProblem(claude());
      if (problem) throw new CrewError(problem);
      await forgetOver();
    },

    async start({ work, title, message, target, attempt }) {
      here({ target });
      return launch(keyOf({ work, title, attempt }), message, { title, base, target });
    },

    look,

    /** What an agent has said of late, oldest first. */
    async said(given) {
      here(given);
      const agent = find(given);
      if (!agent) return [];
      const texts = tailOf(saidFile(agent.id), SAID_BYTES).split('\n').flatMap((l) => {
        try {
          const e = JSON.parse(l);
          if (e.type !== 'assistant' || e.parent_tool_use_id) return [];
          return e.message.content.filter((c) => c.type === 'text').map((c) => c.text);
        } catch {
          return []; // the first line may be cut off, and the last half written
        }
      });
      return texts.slice(-SAID_KEPT);
    },

    /** The agents of this project that have not ended and whose title starts with `title`, as `{ ref }`. */
    async going(title) {
      const its = mine().filter((a) => !isOver(a) && a.title.startsWith(title));
      const states = await Promise.all(its.map((a) => look({ thread: a.id })));
      return its.filter((_, i) => states[i].state !== 'ended').map((a) => ({ ref: a.id }));
    },

    // One at work reads it in the turn it is in, after the tool call it is making. One that has ended takes its session up
    // again, in the same folder.
    async message({ threadId, message, environmentId, attempt = randomUUID() }) {
      here({ environmentId });
      for (const from = Date.now(); Date.now() - from < startLimitMs; await sleep(EVERY_MS)) {
        // Read anew each time: another process may have sent it meanwhile, and the agent be done with it already.
        const agent = readAgent(threadId);
        if (!agent?.session) throw new CrewError('The agent this message is for is not known on this machine any more.');
        if (agent.attempts.includes(attempt)) return { ref: agent.id };
        const said = await askKeeper(agent.id, { do: 'message', text: message, attempt }, answerLimitMs);
        if (said?.taken) return { ref: agent.id };
        // It is only just starting, or on its way out: then it is there to be taken up again in a moment.
        if (said?.taken === false) continue;
        if (said) throw new CrewError(`The process that keeps the agent did not say whether the message arrived${said.why ? `: ${said.why}` : ''}.`);
        const now = await give({ id: agent.id, message, attempt });
        if (!now) continue;
        if (now.began !== now.by) throw new CrewError(`The agent did not take up its work again: ${now.why}`);
        return { ref: agent.id };
      }
      throw new CrewError('The agent did not take the message in time.');
    },

    async stop({ ref, thread, environmentId }) {
      here({ environmentId });
      const agent = find({ ref, thread });
      if (agent) await stopAgent(agent.id);
      return {};
    },

    /** The agent that `start` with the same `work`, `title` and `attempt` started, if it did, under whichever id. Nothing is started by looking. */
    async stopStarted(given) {
      const key = keyOf(given);
      for (let n = 1; existsSync(folderOf(idOf(key, n))); n += 1) await stopAgent(idOf(key, n), given.title);
      return {};
    },

    // In the project's own folder, since it changes nothing there. It has no key either, so one that may be there already is
    // looked for: `lapsed` are when it was reserved, each time, and `known` are threads that are something else's.
    async openThread({ title, message, modelSelection, environmentId, lapsed = [], known: others = [] }) {
      here({ environmentId });
      const its = (a) => lapsed.some((at) => Date.parse(a.createdAt) >= Date.parse(at) && Date.parse(a.createdAt) - Date.parse(at) < OPENED_WITHIN_MS);
      const there = lapsed.length ? mine().find((a) => a.title === title && !a.worktree && a.state !== 'failed' && !others.includes(a.id) && its(a)) : null;
      return { thread: there?.id ?? (await launch(`${repo} thread ${randomUUID()}`, message, { title, target: modelSelection })).thread };
    },

    // Nobody can answer an agent here, so questions wait on the board (`opensChats` in lib/plan.mjs) and no plan asks for this.
    // Should one do so all the same, it must fail: a question put to nobody would count as shown.
    async questionChat() {
      throw new CrewError('Without T3 Code there is no chat with the owner to put questions in: they wait on the board.');
    },

    // There is no sidebar.
    ungroup: async () => ({}),
    settle: async () => ({}),

    async load({ machines }) {
      machines.forEach(here);
      return JSON.stringify(Object.fromEntries(machines.map((m) => [m.host, measure()])));
    },
  };
}
