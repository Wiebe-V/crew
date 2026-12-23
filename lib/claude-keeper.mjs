// The process that stays with one agent of Claude Code from its start to its end, so that the agent does not depend on who
// started it: `crew run` is a new process each round and may be stopped at any moment. It makes the agent's worktree, runs
// `claude` in it, writes down what it says, and answers whoever asks how the agent does, has a message for it, or wants it
// stopped. lib/claude.mjs starts it, and is the one that asks.
//
// `claude` is run with its input open (`--input-format stream-json`). A message given while it works then reaches it after
// the tool call it is in, within the same turn. It also means that `claude` ends only when the keeper closes that input:
// when the turn is over and no command is left running in the background, whose end would start another turn.
//
// There is one keeper to an agent, by a lock the system gives up when it ends, however it ends (lib/run-lock.mjs). What is
// known of an agent lies in a folder of its own, `agents/<id>` in crew's folder on this machine:
//   agent.json   what crew must know to find it again (`readAgent`); only the keeper writes it while there is one
//   said.jsonl   the events `claude` printed
//   errors.txt   what `claude` and the keeper said went wrong
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MARK, endTree, identityOf, processTime } from './processes.mjs';
import { lockAddress, tryLock } from './run-lock.mjs';
import { CrewError, shAsync } from './sh.mjs';
import { HOME, whenFree } from './state.mjs';
import { t3Command } from './t3.mjs';

/** The code a keeper ends with when the agent has one already. */
export const KEPT = 3;

/** How long `claude` may be silent, with nothing left to wait for, before its input is closed. A next turn begins within a second. */
const QUIET_MS = 3000;
/** Without a word from the model for this long, an agent whose session is up counts as started: it may be thinking. */
const BEGUN_MS = 20_000;
/** How long `claude` may take to come up at all: it may have to start the tools it is set up with first. */
const UP_MS = 90_000;
/** How long what `claude` printed last may take to arrive after it ended. */
const DRAIN_MS = 1000;
/** How often git is tried when it changes the project's repository, and how long after a try that failed. */
const GIT_TRIES = 3;
const GIT_PAUSE_MS = 2000;
/** What `claude` starts for a tool call begins this soon after it printed the call. It takes well under a second when nothing else is busy. */
const STARTS_WITHIN_MS = 10_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- what is known of an agent ------------------------------------------------------------------------------------------

export const AGENTS = join(HOME, 'agents');
export const folderOf = (id) => join(AGENTS, id);
export const isAgentId = (id) => /^[0-9a-f]{32}$/.test(id ?? '');

/**
 * What is known of an agent, or null: `{ id, repo, title, project, folder, worktree, session, model, effort, createdAt,
 * state, by, began, why, claude, attempts }`. `state` is `starting`, `failed` (it never began), `going`, `resuming`, `ended` or
 * `stopped`; `by` the last order for it, `began` the last one it got to work on, and `why` what went wrong; `claude` is its
 * process (`identityOf`); `attempts` are the messages it took, by what tells each from the next.
 */
export function readAgent(id) {
  const file = join(folderOf(id), 'agent.json');
  if (!isAgentId(id) || !existsSync(file)) return null;
  try {
    return JSON.parse(whenFree(() => readFileSync(file, 'utf8')));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new CrewError(`What crew knows of an agent cannot be read (${file}): ${e.message}`);
  }
}

/** Whether an agent is not at work and will not be by itself, as far as what is known of it says. */
export const isOver = (agent) => ['failed', 'ended', 'stopped'].includes(agent.state);

/** Whole under another name first: others read it at any moment. */
export function writeAgent(agent) {
  const file = join(folderOf(agent.id), 'agent.json');
  const temp = `${file}.${process.pid}.tmp`;
  mkdirSync(folderOf(agent.id), { recursive: true });
  writeFileSync(temp, `${JSON.stringify(agent, null, 2)}\n`);
  try {
    whenFree(() => renameSync(temp, file));
  } finally {
    rmSync(temp, { force: true });
  }
}

export const saidFile = (id) => join(folderOf(id), 'said.jsonl');
export const errorsFile = (id) => join(folderOf(id), 'errors.txt');

/**
 * The process of an agent without a keeper, for `endTree`: nobody saw it end, so it is known to have lived until it last
 * printed something, and what it started for that began a moment later.
 */
export function lastSeen({ id, claude }) {
  const printed = statSync(saidFile(id), { throwIfNoEntry: false })?.mtimeMs;
  return claude && printed !== undefined ? { ...claude, until: processTime(printed + STARTS_WITHIN_MS) } : claude;
}

/** The end of a text file, at most `bytes` of it, or nothing when it is not there. */
export function tailOf(file, bytes) {
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch {
    return '';
  }
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, bytes));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** The lock that keeps an agent to one keeper. */
export const lockName = (id) => `agent-${id}`;
const talkAddress = (id) => lockAddress(HOME, process.platform, `talk-${id}`);

/** Forgets an agent that is over. */
export function forgetAgent(id) {
  rmSync(folderOf(id), { recursive: true, force: true, maxRetries: 3 });
  // A socket stays behind when its keeper was killed. On Windows there is no file.
  if (process.platform !== 'win32') for (const address of [talkAddress(id), lockAddress(HOME, process.platform, lockName(id))]) rmSync(address, { force: true });
}

/** One question to the keeper of an agent: its answer, null when there is no keeper, or undefined when it ended before it answered. */
const askOnce = (id, question, limitMs) =>
  new Promise((resolve) => {
    let text = '';
    const socket = connect(talkAddress(id));
    const done = (answer) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => done({}), limitMs);
    socket.on('connect', () => socket.write(`${JSON.stringify(question)}\n`));
    socket.setEncoding('utf8').on('data', (d) => (text += d));
    socket.on('end', () => {
      try {
        done(JSON.parse(text));
      } catch {
        done(undefined);
      }
    });
    socket.on('error', (e) => done(['ECONNREFUSED', 'ENOENT'].includes(e.code) ? null : undefined));
  });

/** Asks the keeper of an agent something: what it answers, null when there is no keeper, or `{}` when it said nothing in time. */
export async function askKeeper(id, question, limitMs) {
  for (const until = Date.now() + limitMs; ; await sleep(100)) {
    const answer = await askOnce(id, question, Math.max(1, until - Date.now()));
    // One that is just ending is asked again, until nobody is there.
    if (answer !== undefined) return answer;
    if (Date.now() > until) return {};
  }
}

/** The program, arguments and options that run `claude` with `args`; `command` is the program with what comes before them. */
export function claudeCommand([file, ...before], args) {
  // Installed with npm it is a .cmd file on Windows, which only cmd.exe can start.
  return /\.cmd$/i.test(file) ? t3Command([...before, ...args], { onWindows: true, file }) : [file, [...before, ...args], {}];
}

// ---- the process itself -------------------------------------------------------------------------------------------------

/**
 * Runs `step`, which has git change the repository of the project, and again when it fails. Other agents may start in the
 * same repository at the same moment, and git does not wait for itself there: two fetches want the same lock, and git
 * gives up when it comes across a worktree that is only half made ("failed to read .git/worktrees/<id>/commondir").
 */
async function besideOthers(step) {
  for (let tries = 1; ; tries += 1) {
    try {
      return await step();
    } catch (e) {
      if (!(e instanceof CrewError) || tries === GIT_TRIES) throw e;
    }
    await sleep(GIT_PAUSE_MS);
  }
}

/** A worktree for the agent, from the newest `base` on GitHub. Without a branch: its brief says which one to make. */
async function makeWorktree({ id, repo, project, base }) {
  const parent = join(HOME, 'worktrees', repo.toLowerCase().replace('/', '__'));
  mkdirSync(parent, { recursive: true });
  const name = join(parent, id.slice(0, 12));
  await besideOthers(() => shAsync('git', ['fetch', '--quiet', 'origin', base], { cwd: project }));
  return besideOthers(async () => {
    let path = name;
    // One that a start left behind when it was cut off may be half made, and so may one of a try that failed.
    for (let n = 2; existsSync(path); n += 1) path = `${name}-${n}`;
    await shAsync('git', ['worktree', 'add', '--quiet', '--detach', path, `origin/${base}`], { cwd: project });
    return path;
  });
}

/** What `claude` says went wrong in a result that is an error. */
const errorIn = (e) => (e.errors?.length ? e.errors.join(' ') : e.result) || `it ended with ${e.subtype}`;
const lastLines = (text) => text.trim().split(/\r?\n/).slice(-3).join(' ').slice(-500);

/**
 * Runs `claude` for `agent` and gives it `message`. Returns `{ claude, begun, ended, end, say }`: `claude` resolves to its process
 * as `identityOf` gives it, `begun` when the agent is at work and fails with a CrewError when it does not get that
 * far, `ended` with its exit code. `end()` ends it. `say(text)` gives it a message, and resolves to whether it can still take one.
 */
function runClaude(agent, message, { command, resume }) {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', resume ? '--resume' : '--session-id', agent.session];
  // Nobody watches it, so one that asks before it acts would wait for ever. A resumed session does not remember this.
  args.push('--permission-mode', 'bypassPermissions', '--permission-prompts', 'none');
  if (agent.model) args.push('--model', agent.model);
  if (agent.effort) args.push('--effort', agent.effort);
  const [cmd, list, options] = claudeCommand(command, args);
  const errors = openSync(errorsFile(agent.id), 'a');
  const from = fstatSync(errors).size;
  const child = spawn(cmd, list, { ...options, cwd: agent.folder, env: { ...process.env, [MARK]: agent.id }, windowsHide: true, stdio: ['pipe', 'pipe', errors] });
  closeSync(errors);
  child.stdin.on('error', () => {});

  // Whether a turn is under way, and how many commands and helpers of its own go on in the background.
  let turn = true;
  let tasks = 0;
  let quiet = null;
  const closeWhenDone = () => {
    clearTimeout(quiet);
    if (!turn && !tasks) quiet = setTimeout(() => child.stdin.end(), QUIET_MS);
  };
  const say = (text) =>
    new Promise((resolve) => {
      if (!child.stdin.writable) return resolve(false);
      turn = true;
      closeWhenDone();
      child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null })}\n`, (e) => resolve(!e));
    });

  let until;
  const ended = new Promise((resolve) => {
    child.on('error', () => resolve(null));
    child.on('close', resolve);
    child.on('exit', (code) => {
      until = processTime();
      // Something it started may hold its output open after it is gone.
      setTimeout(() => resolve(code), DRAIN_MS);
    });
  });
  ended.then(() => clearTimeout(quiet));

  const begun = new Promise((resolve, reject) => {
    let up = false;
    const fail = (why) => reject(new CrewError(why));
    const first = setTimeout(() => up && resolve(), BEGUN_MS);
    const last = setTimeout(() => (up ? resolve() : fail('Claude Code did not come up in time')), UP_MS);
    ended.then((code) => {
      clearTimeout(first);
      clearTimeout(last);
      fail(lastLines(readFileSync(errorsFile(agent.id)).subarray(from).toString('utf8')) || `Claude Code ended at once, with ${code}`);
    });
    child.on('error', (e) => fail(`Claude Code could not be run: ${e.message}`));
    const heard = (e) => {
      if (e.type === 'system' && e.subtype === 'init') up = true;
      if (e.type === 'result' && e.is_error) fail(errorIn(e));
      // An answer that is an error is followed by a result that says so.
      if (e.type === 'result' || (e.type === 'assistant' && !e.error)) resolve();
      if (e.type === 'result') turn = false;
      else if (e.subtype === 'init' || (['assistant', 'user'].includes(e.type) && !e.parent_tool_use_id)) turn = true;
      if (e.subtype === 'background_tasks_changed') tasks = e.tasks.filter((t) => !t.ambient).length;
      closeWhenDone();
    };
    let line = '';
    child.stdout.setEncoding('utf8').on('data', (d) => {
      const lines = (line + d).split('\n');
      line = lines.pop();
      for (const l of lines) {
        let e;
        try {
          e = JSON.parse(l);
        } catch {
          continue;
        }
        // Several a second while it thinks, and they say nothing else.
        if (e.subtype !== 'thinking_tokens') appendFileSync(saidFile(agent.id), `${l}\n`);
        heard(e);
      }
    });
  });
  // It may fail while the keeper still waits for something else, and must not end it then.
  begun.catch(() => {});
  say(message);
  const claude = child.pid === undefined ? Promise.resolve(null) : identityOf(child.pid);
  /** Ends it with all it started. When it has ended by itself, the keeper saw when. */
  const end = async () => {
    const it = await claude;
    await endTree(it && { ...it, until }, agent.id);
  };
  return { claude, begun, ended, end, say };
}

/**
 * Keeps an agent, by an order as lib/claude.mjs gives it: `{ id, by, command, message, attempt, start }`. `start` is
 * what a new agent is made with (`{ repo, title, project, base, model, effort }`), and without it the agent there is takes
 * up its session again. Returns the code to end with.
 */
async function keep({ id, by, command, message, attempt, start = null }) {
  const { release } = await tryLock({ name: lockName(id), what: 'the process that keeps an agent' });
  if (!release) return KEPT;
  const before = readAgent(id);
  // Started by another process a moment ago and over already, or stopped before this keeper came up.
  if (start && before && before.state !== 'starting') return 0;
  if (!start && !before?.session) return 1;
  // The same message, taken by the keeper that was there until now.
  if (!start && before.attempts.includes(attempt)) return 0;

  let agent = start
    ? { id, repo: start.repo, title: start.title, project: start.project, folder: start.project, worktree: false, session: randomUUID(), model: start.model, effort: start.effort, createdAt: new Date().toISOString(), attempts: [] }
    : before;
  const note = (more) => writeAgent((agent = { ...agent, ...more }));
  note({ state: start ? 'starting' : 'resuming', by, why: null, claude: null });

  let stopping = false;
  let run = null;
  let over;
  const done = new Promise((resolve) => (over = resolve));

  const answers = {
    look: async () => ({ state: 'working' }),
    async message({ text, attempt: a }) {
      if (agent.attempts.includes(a)) return { taken: true };
      if (agent.state !== 'going' || stopping || !(await run.say(text))) return { taken: false };
      note({ attempts: [...agent.attempts, a] });
      return { taken: true };
    },
    async stop() {
      stopping = true;
      if (run) await run.end();
      await done;
      return { stopped: true };
    },
  };
  const talks = new Set();
  const talk = createServer((socket) => {
    let text = '';
    socket.on('error', () => {});
    socket.setEncoding('utf8').on('data', (d) => {
      text += d;
      if (!text.endsWith('\n')) return;
      const answer = Promise.resolve()
        .then(() => JSON.parse(text))
        .then((q) => answers[q.do](q))
        .catch((e) => ({ why: e.message }))
        .then((a) => {
          socket.end(JSON.stringify(a));
          // Read by the other side, or given up on: this process may end right after.
          return Promise.race([new Promise((resolve) => socket.once('close', resolve)), sleep(DRAIN_MS)]);
        });
      talks.add(answer);
      answer.finally(() => talks.delete(answer));
    });
  });
  // Left over from a keeper that was killed: the lock says that there is no other.
  if (process.platform !== 'win32') rmSync(talkAddress(id), { force: true });
  await new Promise((resolve, reject) => talk.once('error', reject).listen(talkAddress(id), resolve));

  const goOn = () => {
    if (stopping) throw new CrewError('it was stopped before it began');
  };
  try {
    // What a keeper that was killed had started may still go on, and it may not have come to writing that down.
    if (before && !isOver(before)) await endTree(lastSeen(before), id);
    if (start?.base) note({ folder: await makeWorktree({ id, ...start }), worktree: true });
    if (!existsSync(agent.folder)) throw new CrewError('the folder it worked in is no longer there');
    goOn();
    run = runClaude(agent, message, { command, resume: !start });
    const [claude] = await Promise.all([run.claude, run.begun]);
    goOn();
    note({ state: 'going', began: by, claude, attempts: [...agent.attempts, ...(attempt ? [attempt] : [])] });
    const code = await run.ended;
    // One that crashed leaves behind what it had started. Another agent may take its place, so that goes first.
    if (code !== 0 && !stopping) await run.end();
    note(stopping ? { state: 'stopped', attempts: [] } : { state: 'ended', ...(code === 0 ? {} : { why: `Claude Code ended with ${code}` }) });
  } catch (e) {
    if (run) await run.end();
    if (start && agent.worktree) {
      // Nothing was done in it. Without `--force`, git leaves one where something was.
      await besideOthers(() => shAsync('git', ['worktree', 'remove', agent.folder], { cwd: agent.project })).catch((left) => {
        if (!(left instanceof CrewError)) throw left;
      });
    }
    note({ state: stopping ? 'stopped' : start ? 'failed' : 'ended', why: e.message });
    if (!(e instanceof CrewError)) throw e;
  } finally {
    over();
    talk.close();
    await Promise.all(talks);
    release();
  }
  return 0;
}

// Run as a program. What it is to do comes on its input: whole, or whoever started it was cut off and it does nothing.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let text = '';
  for await (const d of process.stdin.setEncoding('utf8')) text += d;
  let order = null;
  try {
    order = JSON.parse(text);
  } catch {}
  process.exit(order ? await keep(order) : 1);
}
