// How `crew run` stays up. Five kinds of process, so that what goes wrong in one ends there:
//   crew run              stays. It holds the lock and starts the rounds: for each project one of its own, when that is due
//                         or woken (lib/wake.mjs), beside those of the others and never two for one project. Between them
//                         it has asked what agents on another machine handed in. Nothing else, because this is the one part
//                         that goes on with the code it was started with.
//   crew run-round        one round of one project, then it ends. Without --repo it is one over every project, all at the same
//                         time, for a `crew run` started before each had its own. It is started through the
//                         checkout, which hands every command to the version in use (lib/versions.mjs): each round runs
//                         one version from beginning to end, and the next takes the version the machine has moved to by
//                         then.
//   crew run --once       one look at one project. One that throws, hangs or runs out of memory costs that look only.
//   crew run-hold         sees to who holds the engine of projects that two machines share, then it ends. Beside the rounds.
//   crew run-ask          one question to GitHub about one project (lib/handed-in.mjs), through the checkout like a round.
//                         It starts no agent, and leaves a wake when something was handed in.
// The last four tell the process that started them what it needs in a message, and end when it does. Nothing is kept from
// one round to the next: each reads the machine's projects and their boards anew (AGENTS.md rule 3). Only what the last
// look saw is held in memory, to pass it to the question: `crew run` never reads it, and without it the next look is due as ever.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { DEFAULT_CONFIG } from './model.mjs';
import { LOCK_LOOK_MINUTES, LOCK_MINUTES, nextLookMinutes } from './plan.mjs';
import { HOME } from './state.mjs';

/** How long one look of a dry run may take before it is stopped. */
export const LOOK_LIMIT_MS = 10 * 60_000;
/**
 * For a look with real agents, a tick, there are two limits. After the first it begins no other action and ends by itself,
 * between two actions, with nothing half done; it asks for another look at once. The second is for one that hangs, and is
 * longer than any action takes that gets answers at all: the longest, a stop on another machine by helpers that never
 * end, takes about half an hour. What a tick stopped there leaves behind is taken up by the next one (`forProgram` in lib/plan.mjs).
 */
export const TICK_BEGIN_MS = 10 * 60_000;
export const TICK_LIMIT_MS = 40 * 60_000;
/** How soon a project is looked at again when no agents can be started: after signing in T3 Code may only be starting. */
export const T3_AGAIN_MS = 5 * 60_000;
/** The least and the most time between two rounds of a project, whatever a round asks for. */
const PAUSE_MIN_MS = 1000;
const PAUSE_MAX_MS = 24 * 3600_000;
/** How often is looked for a sign that a project is woken, and for what is due. */
export const WAKE_EVERY_MS = 1000;
/**
 * How often GitHub is asked what was handed in on another machine, from the start of one question to that of the next: 30
 * times an hour for a project, and a hand-in is noticed within this time.
 */
export const ASK_EVERY_MS = 2 * 60_000;
/** How long one such question may take. */
export const ASK_LIMIT_MS = 60_000;
/** How much of what a process writes on standard error is kept to find the reason in. */
const ERR_KEPT = 20_000;

const nextHeartbeat = (now) => now + DEFAULT_CONFIG.heartbeatMinutes * 60_000;

/**
 * When a project is to be looked at again after a tick, in milliseconds. `until`, `stopped`, `waits` and `within` are what the tick
 * gave (`carryOutTick` in lib/run.mjs): when a limit of GitHub's has reset, at once when it left actions for lack of time,
 * else at the next heartbeat, or sooner while work waits for a place or for memory, or agents are at work on another machine.
 */
export const lookAgainAt = ({ until = null, stopped = null, waits = false, within = null }, heartbeatMinutes, now = Date.now()) =>
  until ? Date.parse(until) : stopped ? now : now + nextLookMinutes(heartbeatMinutes, waits, within) * 60_000;

/** Why a crew command failed, from what it wrote on standard error: crew's own message, else the error it crashed on. */
export function whyFailed(err) {
  const lines = err.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const own = lines.findIndex((l) => l.startsWith('crew: '));
  if (own >= 0) return lines.slice(own).join(' ').slice('crew: '.length);
  return lines.find((l) => /^(\w*Error\b.*:|FATAL ERROR)/.test(l)) ?? lines.at(-1) ?? 'it gave no reason';
}

/**
 * Runs `bin` with `args` as a crew command of its own and waits for its end. What it prints goes where this process
 * prints. Returns `{ said, failed }`: the last message it sent (`tellParent`) or null, and why it failed or null.
 */
export function runCrew(bin, args, { cwd, env = process.env, limitMs = null } = {}) {
  return new Promise((resolve) => {
    let said = null;
    let err = '';
    let timedOut = false;
    let timer = null;
    const child = spawn(process.execPath, [...process.execArgv, bin, ...args], { cwd, env, windowsHide: true, stdio: ['ignore', 'inherit', 'pipe', 'ipc'] });
    const done = (failed) => {
      clearTimeout(timer);
      resolve({ said, failed });
    };
    const ended = (code, signal) => done(timedOut ? `it was stopped: it had not ended after ${limitMs / 60_000} minutes` : code === 0 ? null : whyFailed(err || (signal ? `it was ended by ${signal}` : `it ended with ${code}`)));
    if (limitMs != null) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, limitMs);
    }
    child.on('message', (m) => (said = m));
    child.stderr.setEncoding('utf8').on('data', (d) => {
      process.stderr.write(d);
      err = (err + d).slice(0, ERR_KEPT);
    });
    child.on('error', (e) => done(e.message));
    child.on('close', ended);
    // Something it started may hold its output open after it is gone.
    child.on('exit', (code, signal) => setTimeout(() => ended(code, signal), 1000).unref());
  });
}

/** For a command started by `runCrew`: ends with the process that started it, so that nothing goes on behind a stopped `crew run`. */
export function endWithParent() {
  if (!process.send) return;
  process.on('disconnect', () => process.exit(1));
  // Listening for that must not keep a command that is done from ending.
  process.channel?.unref();
}

/** Tells the process that started this one something, if it was started by `runCrew`. */
export const tellParent = (message) => new Promise((resolve) => (process.send ? process.send(message, () => resolve()) : resolve()));

/**
 * One round: a look at each of `projects` (records as `readRecords` gives them), all at the same time. `look(project)` gives
 * what `runCrew` does, its message being `{ again, dry, actions }`. A project that fails is logged and passed over, with
 * what it had done by then. `mine(project)` says whether it is looked at at all: one that is not is no failure, and leaves
 * no line. Returns when the next round is due, in milliseconds: at the first time any project
 * asks for. `asking(repo, ask)` is told what a look says to ask between two looks (`stayUp`), null for nothing; it is not
 * called for one that failed before it could say.
 */
export async function goRound({ projects, look, log, mine = () => true, asking = () => {}, now = Date.now }) {
  const one = async (project) => {
    let again = null;
    let why;
    try {
      if (!project.broken && !mine(project)) {
        asking(project.repo, null);
        return Infinity;
      }
      const { said, failed } = project.broken ? { failed: project.broken } : await look(project);
      for (const action of said?.actions ?? []) log(project.repo, `${said.dry ? 'dry run, not done: ' : ''}${action}`);
      if (said?.ask !== undefined) asking(project.repo, said.ask);
      again = said?.again ?? null;
      why = failed ?? (again === null ? 'it did not say when to look again' : null);
    } catch (e) {
      why = e.message;
    }
    if (why) log(project.repo, `FAILED, tried again in the next round: ${why}`);
    return again ?? nextHeartbeat(now());
  };
  const due = Math.min(...(await Promise.all(projects.map(one))));
  return Number.isFinite(due) ? due : nextHeartbeat(now());
}

/** One look at a project, as a process of its own that runs the crew in folder `kit` whatever version is in use by then. */
export const lookAt = (kit, mode) => (project) =>
  runCrew(`${kit}/bin/crew.mjs`, ['run', ...mode, '--once', '--repo', project.repo], {
    cwd: project.folder && existsSync(project.folder) ? project.folder : HOME,
    env: { ...process.env, CREW_PINNED: kit },
    limitMs: mode.includes('--dry-run') ? LOOK_LIMIT_MS : TICK_LIMIT_MS,
  });

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** How often the program sees to who holds the engine, when nothing says otherwise, and the longest it leaves that. */
const HOLD_EVERY_MS = LOCK_LOOK_MINUTES * 60_000;
const HOLD_MAX_MS = (LOCK_MINUTES / 3) * 60_000;

/**
 * Beside the rounds, for projects whose engine another machine shares (lib/engine-lock.mjs): has this machine's hold on them
 * renewed, taken over or given back, also while a long tick is under way. `shared()` says whether there are any, without
 * asking GitHub: where there are none nothing is started. `hold()` runs `crew run-hold` as `runCrew` does, its message being
 * `{ again }`. One that fails is logged once and tried again a minute later. `rounds` is for tests.
 */
export async function keepHolding({ shared, hold, log, pause = wait, now = Date.now, rounds = Infinity }) {
  let failing = false;
  for (let i = 0; i < rounds; i += 1) {
    let next = now() + HOLD_EVERY_MS;
    try {
      if (shared()) {
        const { said, failed } = await hold();
        if (failed && !failing) log('crew', `who holds the engine could not be seen to, tried again every minute: ${failed}`);
        failing = Boolean(failed);
        if (Number.isFinite(said?.again)) next = said.again;
      }
    } catch (e) {
      log('crew', `who holds the engine could not be seen to: ${e.message}`);
    }
    await pause(Math.min(Math.max(next - now(), PAUSE_MIN_MS), HOLD_MAX_MS));
  }
}

/**
 * The questions between two looks, by project: `set(repo, { seen, from })` has it asked from ASK_EVERY_MS after `from` on,
 * the time of the look that saw `seen`, and `set(repo, null)` no more. `due(resting)` asks all whose time has come, at the same
 * time, but for those `resting(repo)` is false for: a look at them is under way or due. `ask(repo, seen)` gives what
 * `runCrew` does, its message being `{ seen, again }`: what to pass on the next time, or null when there is no more to ask,
 * and before when asking is of no use. A question that fails is asked again when the next is due, and the log says so once.
 */
export function questions({ ask, log, now = Date.now }) {
  const asked = new Map();
  const one = async (repo, q) => {
    q.at = now() + ASK_EVERY_MS;
    const { said, failed } = await ask(repo, q.seen);
    if (failed && !q.failed) log(repo, `asking what was handed in FAILED, asked again every ${ASK_EVERY_MS / 60_000} minutes: ${failed}`);
    q.failed = Boolean(failed);
    // A look that ended meanwhile has said anew what to ask.
    if (!said || asked.get(repo) !== q) return;
    if (!said.seen) return void asked.delete(repo);
    q.seen = said.seen;
    q.at = Math.max(q.at, said.again ?? 0);
  };
  return {
    set: (repo, q) => void (q ? asked.set(repo, { seen: q.seen, at: q.from + ASK_EVERY_MS, failed: false }) : asked.delete(repo)),
    due: (resting = () => true) => Promise.all([...asked].filter(([repo, q]) => q.at <= now() && resting(repo)).map(([repo, q]) => one(repo, q))),
  };
}

/**
 * Round after round of each project, until the process is stopped. `projects()` gives their names, asked all along: a new one
 * is looked at at once. `round(repo)` looks at that one, and gives what `runCrew` does, its message being
 * `{ again, version, asks }`, `asks` holding by project what to `ask` before the next look at it (`questions`), and
 * `passedOver` when it is not the program's to look at. The rounds of different projects go on side by side, so one that is
 * slow or hangs holds up no other; a project has one at a time. `wake()` takes one sign that a project is woken and gives
 * that project, or null: its next round then begins at once, or right after the one under way. A round that fails as a
 * whole, because the version in use is broken say, is logged and tried again at the next heartbeat, when the machine may be
 * back on another version. `now`, `pause` and `ended`, which says whether to begin no more, are for tests.
 */
export async function stayUp({ projects, round, log, print, wake = () => null, ask = async () => ({ said: null, failed: null }), now = Date.now, pause = wait, ended = () => false }) {
  const between = questions({ ask, log, now });
  // By name as GitHub sees it, whatever its case.
  const known = new Map();
  const keyOf = (repo) => repo.toLowerCase();
  const of = (repo) => {
    if (!known.has(keyOf(repo))) known.set(keyOf(repo), { repo, due: now(), woken: false, underWay: null });
    return known.get(keyOf(repo));
  };
  const lookAtIt = async (p) => {
    const { said, failed } = await round(p.repo).catch((e) => ({ said: null, failed: e.message }));
    if (failed) log(p.repo, `its round FAILED, tried again at the next heartbeat: ${failed}`);
    for (const [repo, q] of Object.entries(said?.asks ?? {})) between.set(repo, q);
    if (said && said.version !== p.version) {
      if (p.version !== undefined) log(p.repo, `the round that just ended ran ${said.version}, the ones before it ${p.version}`);
      p.version = said.version;
    }
    const wanted = Number.isFinite(said?.again) ? said.again : nextHeartbeat(now());
    p.due = Math.min(Math.max(wanted, now() + PAUSE_MIN_MS), now() + PAUSE_MAX_MS);
    p.underWay = null;
    if (!said?.passedOver) print(`\n${p.repo}: next look at ${new Date(p.due).toISOString().slice(0, 16).replace('T', ' ')} UTC, or when it is woken.\n`);
  };
  while (!ended()) {
    const names = projects();
    names.forEach(of);
    // Not waited for: a question that is slow to be answered holds up nobody either.
    between.due((repo) => !known.get(keyOf(repo))?.underWay && known.get(keyOf(repo))?.due > now());
    for (let repo = wake(); repo; repo = wake()) of(repo).woken = true;
    const here = new Set(names.map(keyOf));
    for (const [key, p] of known) {
      if (p.underWay) continue;
      const isDue = p.due <= now();
      if (p.woken || (isDue && here.has(key))) {
        // One that is due answers the signs from before it as well.
        if (!isDue) log(p.repo, 'woken');
        p.woken = false;
        p.underWay = lookAtIt(p);
      } else if (!here.has(key)) {
        known.delete(key);
        between.set(p.repo, null);
      }
    }
    const next = Math.min(...[...known.values()].filter((p) => !p.underWay).map((p) => p.due));
    await pause(Math.max(1, Math.min(next - now(), WAKE_EVERY_MS)));
  }
  await Promise.all([...known.values()].map((p) => p.underWay));
}
