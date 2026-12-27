// What belongs to this machine and not to any repository: T3 Code thread ids, who runs each project, the owner's usual models, the list of
// private terms, the rules every project here must follow, until when GitHub's limits are used up, and the one allowed
// cache: a copy of each project's board, used for at most SNAPSHOT_REUSE_MS, and GitHub's earlier answers, used only
// when GitHub says they still hold (AGENTS.md rule 3). lib/claude-keeper.mjs keeps the agents of Claude Code there. It lives in the user's home folder so that it survives
// reinstalling crew and is never committed.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { freemem, homedir, totalmem } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { appFor, readApps } from './app.mjs';
import { hostTag, readHosts } from './hosts.mjs';
import { readCarry } from './load.mjs';
import { isDecideAfter } from './model.mjs';
import { LOST_KEPT_DAYS, WAYS, silenceAfter, withoutPlaces } from './plan.mjs';
import { CrewError, pause } from './sh.mjs';
import { readWorkerKeys } from './worker-key.mjs';

/** `CREW_HOME`, or `.crew` in the home folder. */
export const HOME = (process.env.CREW_HOME || join(homedir(), '.crew')).replace(/\\/g, '/');

let readOnly = false;

/** From now on this process writes nothing into the machine's folder. For a command that only looks (`crew run --dry-run`). */
export function keepFolderAsIs() {
  readOnly = true;
}

/** Whether this process may write into the machine's folder. */
export const mayKeep = () => !readOnly;

const projectPath = (slug) => join(HOME, 'projects', `${slug.replace('/', '__')}.json`);

// Windows refuses to open or replace a file for the instant another process is replacing or scanning it.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Runs `fn`, and again for up to five seconds while the file or folder it touches is busy. Tried often: between two
 * readers the file may be free for a moment only.
 */
export function whenFree(fn) {
  const until = Date.now() + 5000;
  for (;;) {
    try {
      return fn();
    } catch (e) {
      if (!BUSY.has(e.code) || Date.now() > until) throw e;
      pause(2);
    }
  }
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  const text = whenFree(() => readFileSync(path, 'utf8'));
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new CrewError(`${path} is not valid JSON: ${e.message}`);
  }
}

/** Local facts about one project on this machine: its engine thread, its heartbeat, who runs it, cached lookups. */
export const readState = (slug) => readJson(projectPath(slug), {});

export function writeState(slug, patch) {
  const next = { ...readState(slug), ...patch };
  if (readOnly) return next;
  mkdirSync(join(HOME, 'projects'), { recursive: true });
  // Whole under another name first: commands of one project run side by side, and one must not read half a record.
  const temp = `${projectPath(slug)}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
  try {
    whenFree(() => renameSync(temp, projectPath(slug)));
  } finally {
    rmSync(temp, { force: true });
  }
  return next;
}

/**
 * The last snapshot of a project's board a crew command read (lib/snapshot.mjs `loadSnapshot`), kept for a few seconds
 * so the commands that follow it need not read it again: `{ key, readAt, snap, changedAt }`. `changedAt` is when a crew
 * command on this machine last wrote to the board, which makes any snapshot read before it useless. It lives beside the
 * project's record, not in it: every engine on the machine reads every record on every tick, and a snapshot is large.
 */
const snapshotPath = (slug) => join(HOME, 'snapshots', `${slug.replace('/', '__')}.json`);

/** The kept snapshot, or null. One that cannot be read (caught half-written, say) counts as none: it is read anew. */
export function readSnapshot(slug) {
  try {
    return JSON.parse(readFileSync(snapshotPath(slug), 'utf8'));
  } catch {
    return null;
  }
}

/** Writes the whole file under a temporary name first, so a reader never sees half of it. */
function writeSnapshotFile(slug, value) {
  mkdirSync(join(HOME, 'snapshots'), { recursive: true });
  const file = snapshotPath(slug);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, file);
}

/**
 * Keeps a snapshot, unless the board changed after its read began. Keeping one is only a saving: when the file cannot
 * be written (another process has it open, say), it is not kept, and nothing fails.
 */
export function saveSnapshot(slug, { key, readAt, snap }) {
  if (readOnly) return false;
  const changedAt = readSnapshot(slug)?.changedAt ?? null;
  if (changedAt && Date.parse(changedAt) >= Date.parse(readAt)) return false;
  try {
    writeSnapshotFile(slug, { key, readAt, snap, changedAt });
    return true;
  } catch {
    return false;
  }
}

/**
 * Forgets the kept snapshot: a crew command has just written to the board. The time is kept, so that a read which
 * began earlier and ends later is not kept either. This must not fail quietly: a snapshot that outlives a change
 * would show the board as it was. If the file cannot be replaced, it is emptied in place.
 */
export function forgetSnapshot(slug, at = new Date().toISOString()) {
  if (readOnly) return;
  const value = { changedAt: at };
  try {
    writeSnapshotFile(slug, value);
  } catch {
    writeFileSync(snapshotPath(slug), JSON.stringify(value));
  }
}

// ---- GitHub's earlier answers (lib/conditional.mjs) --------------------------------------------------------------------

const answersDir = (slug) => join(HOME, 'answers', slug.replace('/', '__'));
// A path of GitHub's holds characters a file name cannot, and can be longer than one.
const answerPath = (slug, key) => join(answersDir(slug), `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`);

/** What GitHub answered before to `key`, as `{ tag, value }`, or null. One that cannot be read counts as none. */
export function readAnswer(slug, key) {
  try {
    const kept = JSON.parse(readFileSync(answerPath(slug, key), 'utf8'));
    return kept.key === key ? kept : null;
  } catch {
    return null;
  }
}

/** Keeps an answer. Only a saving: when the file cannot be written, the answer is asked for in full the next time. */
export function saveAnswer(slug, key, kept) {
  if (readOnly) return;
  const file = answerPath(slug, key);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(answersDir(slug), { recursive: true });
    writeFileSync(temp, JSON.stringify({ key, ...kept }));
    renameSync(temp, file);
  } catch {
    rmSync(temp, { force: true });
  }
}

/** Marks an answer as used now, so that `pruneAnswers` leaves it. */
export function touchAnswer(slug, key) {
  if (readOnly) return;
  try {
    const now = new Date();
    utimesSync(answerPath(slug, key), now, now);
  } catch {}
}

/** Deletes the answers nothing has asked for in `days`: of commits, pull requests and tasks long done. */
export function pruneAnswers(slug, days = 7, now = Date.now()) {
  try {
    for (const name of readdirSync(answersDir(slug))) {
      const file = join(answersDir(slug), name);
      if (now - statSync(file).mtimeMs > days * DAY) rmSync(file, { force: true });
    }
  } catch {}
}

const limitsPath = () => join(HOME, 'limits.json');

/** Until when GitHub's limits are used up, as lib/limits.mjs wrote it: by who asked, `{ graphql, core, secondary }`, each `{ until, known }`. */
export function readLimits() {
  try {
    return JSON.parse(readFileSync(limitsPath(), 'utf8')) ?? {};
  } catch {
    return {};
  }
}

/** Whole under another name first: every crew command on the machine reads it. When it cannot be written, the next command is refused by GitHub itself. */
export function saveLimits(limits) {
  if (readOnly) return;
  const temp = `${limitsPath()}.${process.pid}.tmp`;
  try {
    mkdirSync(HOME, { recursive: true });
    writeFileSync(temp, `${JSON.stringify(limits, null, 2)}\n`);
    renameSync(temp, limitsPath());
  } catch {
    rmSync(temp, { force: true });
  }
}

/**
 * Every project this machine keeps a record for, as `{ repo, ...record }`. `projectPath` writes the slash of the slug
 * as `__`; an owner name on GitHub cannot contain an underscore, so the first `__` is always that slash.
 */
export function listStates() {
  const dir = join(HOME, 'projects');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f.includes('__'))
    .map((f) => ({ repo: f.slice(0, -'.json'.length).replace('__', '/'), ...readJson(join(dir, f), {}) }));
}

/** The projects this machine keeps a record for, by name only: nothing in a record can keep them from being listed. */
export function projectNames() {
  try {
    return readdirSync(join(HOME, 'projects')).filter((f) => f.endsWith('.json') && f.includes('__')).map((f) => f.slice(0, -'.json'.length).replace('__', '/'));
  } catch {
    return [];
  }
}

/**
 * Every project record, as `listStates` gives them, for a report of all projects: a record that cannot be read
 * (caught half-written by an engine, or broken) is `{ repo, broken: <why> }` instead of stopping the report.
 */
export function readRecords() {
  const dir = join(HOME, 'projects');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f.includes('__'))
    .map((f) => {
      const repo = f.slice(0, -'.json'.length).replace('__', '/');
      try {
        return { repo, ...readJson(join(dir, f), {}) };
      } catch (e) {
        if (!(e instanceof CrewError)) throw e;
        return { repo, broken: e.message };
      }
    });
}

/**
 * The count of running agents each project's engine last wrote, as `{ repo, running }` (`running` is
 * `{ agents, at }` or null). Every engine on the machine reads these on every tick while others write theirs, so a
 * record caught half-written, or broken, counts as no record here instead of stopping every project's engine.
 */
export function runningCounts() {
  const dir = join(HOME, 'projects');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f.includes('__'))
    .map((f) => {
      let running = null;
      try {
        // Not to be read for an instant, while its tick replaces it, must not make a project count as one without agents.
        running = JSON.parse(whenFree(() => readFileSync(join(dir, f), 'utf8'))).running ?? null;
      } catch {
        running = null;
      }
      return { repo: f.slice(0, -'.json'.length).replace('__', '/'), running };
    });
}

/**
 * Writes the project's count of running agents, when it was counted, and how often its engine ticks, for the other
 * projects' engines to read: a count older than three of its heartbeats is ignored. `agents` run on this machine;
 * `hosts` is how many run on each other one, by its environment id, left out when none do. `more` is what else the
 * others plan by: how many of `agents` are `workers` and `reviewers`, and the agents that started in the last minutes
 * on any machine (`recent`, see "how full a machine is" in lib/plan.mjs), and what idle work goes by ("idle work" there). `planned` is where this tick sends each new
 * agent and why, for `recordPlaced`. `more.taken`, from the program, are the places it has yet to fill, by key.
 */
export const recordRunning = (slug, agents, at = new Date().toISOString(), heartbeatMinutes = null, hosts = {}, more = {}, planned = null) =>
  writeState(slug, { running: { agents, at, ...(heartbeatMinutes == null ? {} : { heartbeatMinutes }), ...(Object.keys(hosts).length ? { hosts } : {}), ...more }, ...(planned ? { planned } : {}) });

/** Changes the project's count of running agents with `change`, which gives the new one. */
function changeRunning(slug, change) {
  const { running } = readState(slug);
  if (running) writeState(slug, { running: change(running) });
}

/**
 * The program begins to fill the place `key` of its last plan (`taken`, see "places that are taken before their agents
 * start" in lib/plan.mjs): it is no longer given back when the tick is broken off. Returns the place, or null without one.
 */
export function usePlace(slug, key) {
  const place = readState(slug).running?.taken?.[key] ?? null;
  if (place) changeRunning(slug, ({ taken: { [key]: _, ...taken }, ...running }) => ({ ...running, taken }));
  return place;
}

/** Gives back a place that `usePlace` gave: no agent started in it. */
export const giveBackPlace = (slug, place) => changeRunning(slug, (running) => withoutPlaces(running, [place]));

/** A count without the places its tick had taken and not begun to fill. */
export const withoutTaken = ({ taken, ...running }) => withoutPlaces(running, Object.values(taken ?? {}));

/** Gives back every place the project's tick did not begin to fill: that tick is over. */
export function giveBackTaken(slug) {
  if (readState(slug).running?.taken) changeRunning(slug, withoutTaken);
}

/** How many of the last agents `crew host` can say the reason for, per project. */
const PLACED_KEPT = 10;

/**
 * Records that the agent `crew next` planned as `key` (`worker:12`) was really started: where and why there, for
 * `crew host` and `crew overview`. Without a plan for it (started by hand) there is no reason to record.
 */
export function recordPlaced(slug, key, at = new Date().toISOString()) {
  const { planned = {}, placed = [] } = readState(slug);
  if (planned?.[key]) writeState(slug, { placed: [...placed, { at, ...planned[key] }].slice(-PLACED_KEPT) });
}

const DAY = 24 * 3600_000;

/**
 * Records that a task was started for a new worker, for the daily cap. Only the last 24 hours are kept: an older
 * start counts for nothing, and the record must not grow for ever. Those of idle work (`idle`) are kept apart: they never
 * use up what other tasks may start (lib/plan.mjs).
 */
export function recordStart(slug, at = new Date().toISOString(), { idle = false } = {}) {
  const key = idle ? 'idleStarts' : 'starts';
  const keep = (readState(slug)[key] ?? []).filter((t) => Date.parse(t) > Date.parse(at) - DAY);
  return writeState(slug, { [key]: [...keep, at] });
}

/**
 * What this machine holds for a project that the planner reads: limits set with `crew limit`, a pause, the
 * recorded starts, and the agents on other machines that were replaced and are still to be stopped (`noteLost`).
 */
export function machineRecord(slug) {
  const { limits = null, paused = null, starts = [], idleStarts = [], lostAgents = [] } = readState(slug);
  return { limits, paused, starts, ...(idleStarts.length ? { idleStarts } : {}), ...(lostAgents.length ? { lostAgents } : {}) };
}

/**
 * Records that the agent of a run on another machine was replaced while that did not answer, so that it is stopped once it
 * can be reached (`stop-lost` in lib/plan.mjs). `run` is its marker; one that no agent was recorded for has nothing to stop.
 */
export function noteLost(slug, run, at = new Date().toISOString()) {
  if (!run?.host || !(run.ref || run.thread)) return;
  const id = run.ref ?? run.thread;
  const kept = (readState(slug).lostAgents ?? []).filter((a) => a.id !== id && Date.parse(a.at) > Date.parse(at) - LOST_KEPT_DAYS * DAY);
  writeState(slug, { lostAgents: [...kept, { id, ref: run.ref ?? null, thread: run.thread ?? null, host: run.host, at }] });
}

/** Forgets such an agent: it was stopped. Returns whether it was there. */
export function forgetLost(slug, id) {
  const before = readState(slug).lostAgents ?? [];
  const lostAgents = before.filter((a) => a.id !== id);
  if (lostAgents.length < before.length) writeState(slug, { lostAgents });
  return lostAgents.length < before.length;
}

/**
 * What this machine may carry across all its projects (`machine.maxAgents` and `readCarry` in lib/load.mjs), its load
 * now, every project's last written count of running agents, the other machines agents may run on (`machineHosts`), and
 * after how many hours crew decides a question by itself (`machineDecideAfter`); the last two are left out when there
 * are none. `askLoad` is true when this machine cannot be measured from here, so
 * the engine has to read its load as it does another's.
 */
export function machineLoad() {
  const hosts = machineHosts();
  const here = measureHere();
  const kept = readKeptLoads();
  const decideAfterHours = machineDecideAfter();
  return { maxAgents: machineMaxAgents(), ...readCarry(machineDefaults().machine, defaultsPath()), load: here ?? kept.readings[HERE] ?? null, ...(here ? {} : { askLoad: true, unanswered: kept.unanswered[HERE] ?? null }), others: runningCounts(), ...(hosts.length ? { hosts } : {}), ...(decideAfterHours === null ? {} : { decideAfterHours }) };
}

/**
 * The memory this process and all beside it are held to on Linux (`crew autostart on --memory-gb`), in bytes: `{ most, left }`,
 * or null when they are not. Each group of processes it is in may have a limit, and the tightest counts. What the system
 * keeps of files only until the room is wanted is no use of it. `read` is for tests.
 */
export function shareLeft(read = (path) => readFileSync(path, 'utf8')) {
  let least = null;
  try {
    let group = /^0::(\/.*)$/m.exec(read('/proc/self/cgroup'))?.[1] ?? '/';
    for (; group !== '/'; group = group.slice(0, group.lastIndexOf('/')) || '/') {
      const at = `/sys/fs/cgroup${group}`;
      let most;
      let left;
      try {
        most = Number(read(`${at}/memory.max`));
        if (!Number.isFinite(most)) continue; // "max": no limit
        left = most - Number(read(`${at}/memory.current`)) + Number(/^inactive_file (\d+)$/m.exec(read(`${at}/memory.stat`))?.[1] ?? 0);
      } catch {
        continue; // this group does not count memory
      }
      if (!least || left < least.left) least = { most, left };
    }
  } catch {
    return null;
  }
  return least;
}

/**
 * The load of this machine, in the form T3 Code gives a machine's (lib/load.mjs), without the pressure, which only T3
 * Code follows. null on macOS: what the system calls free there leaves out most of what it would give at once, so
 * every machine would look full.
 */
export function measureHere(at = new Date().toISOString()) {
  if (process.platform === 'darwin') return null;
  const gb = (bytes) => Math.round(bytes / 1e8) / 10;
  const memory = process.platform === 'linux' ? shareLeft() : null;
  let disk = {};
  try {
    const s = statfsSync(homedir());
    disk = { diskFreeGb: gb(s.bavail * s.bsize) };
  } catch {
    // A disk that cannot be asked says nothing; the memory still does.
  }
  return { at, memoryAvailableGb: gb(Math.min(freemem(), memory?.left ?? Infinity)), memoryTotalGb: gb(Math.min(totalmem(), memory?.most ?? Infinity)), ...disk };
}

// The last reading of each machine's load the engine passed on (`crew next --load`), by environment id, or HERE for this
// machine, and when one was asked for and did not come: `{ readings: { <id>: { at, memoryAvailableGb, ... } }, unanswered:
// { <id>: <ISO time> } }`. Every project's engine goes by it while it is fresh.
const HERE = 'here';
const loadPath = () => join(HOME, 'load.json');

/** What is kept of them, or nothing when it cannot be read: then the fixed numbers decide, and the engine reads again. */
function readKeptLoads() {
  try {
    const { readings = {}, unanswered = {} } = JSON.parse(readFileSync(loadPath(), 'utf8'));
    return { readings, unanswered };
  } catch {
    return { readings: {}, unanswered: {} };
  }
}

/**
 * Keeps what came of reading the machines' loads, as `readLoads` in lib/load.mjs gives it. That one did not answer is
 * kept too, or it would be asked again at once; a host is then also marked down. When a host was heard, and since when it
 * is silent, is kept beside that mark.
 */
export function saveLoads(loads, at = new Date().toISOString()) {
  if (!loads.length) return;
  const { readings, unanswered } = readKeptLoads();
  for (const { host, reading } of loads) {
    const id = host?.environmentId ?? HERE;
    if (reading) {
      readings[id] = reading;
      delete unanswered[id];
    } else unanswered[id] = at;
  }
  mkdirSync(HOME, { recursive: true });
  // Whole under another name first: other projects' engines read it on every tick.
  const temp = `${loadPath()}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ readings, unanswered }, null, 2)}\n`);
  whenFree(() => renameSync(temp, loadPath()));
  for (const { host, reading, answers = reading !== null } of loads) {
    if (!host) continue;
    if (!reading) markHost(host, at, 'its load could not be read');
    if (answers !== null) hearHost(host, answers, at);
  }
}

/**
 * What this machine's owner wants by default: `models` for the roles (applied whenever a project's config leaves
 * them unset, because provider names differ from machine to machine), and any other config key (written into the
 * config of projects created here).
 */
export const machineDefaults = () => readJson(join(HOME, 'defaults.json'), {});

/**
 * `machine.maxAgents` in defaults.json: how many agents may run at once across every project on this machine. null
 * when unset, which means no machine-wide limit.
 */
export function machineMaxAgents() {
  const value = machineDefaults().machine?.maxAgents ?? null;
  if (value !== null && !(Number.isInteger(value) && value >= 0)) {
    throw new CrewError(`machine.maxAgents in ${join(HOME, 'defaults.json').replace(/\\/g, '/')} must be a whole number of 0 or more, or left out for no limit; it is ${JSON.stringify(value)}.`);
  }
  return value;
}

const defaultsPath = () => join(HOME, 'defaults.json').replace(/\\/g, '/');

/**
 * `machine.decideAfterHours` in defaults.json: after how many hours without an answer crew decides a question that can
 * be undone, in every project here that does not say otherwise (`decideAfter` in lib/model.mjs). null when unset: never.
 */
export function machineDecideAfter() {
  const value = machineDefaults().machine?.decideAfterHours ?? null;
  if (value !== null && !isDecideAfter(value)) {
    throw new CrewError(`machine.decideAfterHours in ${defaultsPath()} must be a whole number of hours, 1 or more, or left out for never; it is ${JSON.stringify(value)}.`);
  }
  return value;
}

/**
 * `machine.hosts` in defaults.json: the other machines the crew's agents may run on, checked (`readHosts`), each with
 * the `tag` that stands for it on the board, the last reading of its load (`load`, or null), when a reading
 * was last asked for in vain (`unanswered`, an ISO time or null) and, while it is marked down, since when (`down`, an
 * ISO time or null) and why (`downWhy`). `heard` is when it last answered, `silence` since when it does not
 * (`silenceAfter` in lib/plan.mjs), and `left` since when it was told to leave (`crew host leave`), each null without.
 */
export function machineHosts() {
  const hosts = readHosts(machineDefaults().machine?.hosts, defaultsPath());
  if (!hosts.length) return [];
  const secret = tagSecret();
  const { down = {}, why = {}, heard = {}, silence = {}, left = {} } = readJson(hostsPath(), {});
  const { readings, unanswered } = readKeptLoads();
  return hosts.map((h) => ({ ...h, tag: hostTag(secret, h.environmentId), load: readings[h.environmentId] ?? null, unanswered: unanswered[h.environmentId] ?? null, down: down[h.environmentId] ?? null, downWhy: why[h.environmentId] ?? null, heard: heard[h.environmentId] ?? readings[h.environmentId]?.at ?? null, silence: silence[h.environmentId] ?? null, left: left[h.environmentId] ?? null }));
}

/**
 * The secret the hosts' tags are made with, created the first time it is needed. Engines of several projects may need
 * it at the same moment, so it is written whole under a name of its own first, and the first to put it in place wins.
 * It is never replaced: with another one, the tags already on the board would name nobody.
 */
function tagSecret() {
  const file = join(HOME, 'host-tags.key');
  if (!existsSync(file)) {
    // Without a secret there is no tag on any board yet, so any will do for a look.
    if (readOnly) return randomBytes(32).toString('hex');
    mkdirSync(HOME, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, randomBytes(32).toString('hex'));
    try {
      linkSync(temp, file);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    } finally {
      rmSync(temp, { force: true });
    }
  }
  return readFileSync(file, 'utf8').trim();
}

/**
 * What this machine is called on GitHub where two share the engine of a project (lib/engine-lock.mjs): an id that says
 * nothing of it, made with the same secret. Another one for each project, so that nobody can tell that two are run by one.
 */
export const engineId = (slug) => hostTag(tagSecret(), `engine of ${slug.toLowerCase()}`);

/**
 * What is known of whether the hosts are there, each by environment id: `{ down, why, heard, silence, left }`. `down` is since
 * when one is left out and `why` the reason; the others are as `machineHosts` gives them.
 */
const hostsPath = () => join(HOME, 'hosts.json');

/** Changes what is kept of a host: `change` gets that and gives what is new of it, null for what goes. */
function changeHost({ environmentId: id }, change) {
  const next = readJson(hostsPath(), {});
  const now = Object.fromEntries(['down', 'why', 'heard', 'silence', 'left'].map((k) => [k, next[k]?.[id] ?? null]));
  for (const [k, value] of Object.entries(change(now))) {
    next[k] = { ...next[k], [id]: value };
    if (value === null) delete next[k][id];
  }
  mkdirSync(HOME, { recursive: true });
  // Whole under another name first: other projects' engines read it on every tick.
  const temp = `${hostsPath()}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
  whenFree(() => renameSync(temp, hostsPath()));
}

/** Marks a host as not answering since `at`, with the reason, or with null as answering again: then it is not silent either. */
export const markHost = (host, at, reason = null) => changeHost(host, () => ({ down: at, why: at === null ? null : reason, ...(at === null ? { silence: null } : {}) }));

/** Records whether a host answered at `at`. */
const hearHost = (host, answers, at) => changeHost(host, ({ silence }) => (answers ? { heard: at, silence: null } : { silence: silenceAfter(silence, at) }));

/** Tells a host that it is leaving since `at` (`crew host leave`), or with null that it is back. */
export const leaveHost = (host, at) => changeHost(host, ({ left }) => ({ left: at === null ? null : (left ?? at) }));

/**
 * `machine.cleanupOnStart` in defaults.json: true when the briefs printed on this machine ask the agent to run
 * `crew cleanup` first. For a machine no engine runs on, where nothing else removes the worktrees of finished work.
 */
export function cleanupOnStart() {
  const value = machineDefaults().machine?.cleanupOnStart ?? false;
  if (typeof value !== 'boolean') throw new CrewError(`machine.cleanupOnStart in ${defaultsPath()} must be true or false; it is ${JSON.stringify(value)}.`);
  return value;
}

/**
 * `machine.noCleanup` in defaults.json: the projects (`owner/name`) crew does not clean up after by itself on this machine,
 * for one whose finished worktrees something else clears. Whether `slug` is one of them. A name that is mistyped would let
 * the two work in the same folders, so a value of another form is refused, not passed over.
 */
export function cleanupIsOff(slug) {
  const value = machineDefaults().machine?.noCleanup ?? [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(v))) {
    throw new CrewError(`machine.noCleanup in ${defaultsPath()} must be a list of projects, ["<owner>/<repository>"]; it is ${JSON.stringify(value)}.`);
  }
  return value.some((v) => v.toLowerCase() === slug.toLowerCase());
}

/**
 * `machine.project` in defaults.json: the GitHub Project this machine's crew projects are shown on, as
 * `{ owner, number }`. null when unset. It names an account, so it is kept here and never in a repository.
 */
export function machineProject() {
  const value = machineDefaults().machine?.project ?? null;
  if (value !== null && !(typeof value?.owner === 'string' && value.owner && Number.isInteger(value.number) && value.number > 0)) {
    throw new CrewError(`machine.project in ${join(HOME, 'defaults.json').replace(/\\/g, '/')} must be { "owner": "<login>", "number": <n> }; it is ${JSON.stringify(value)}.`);
  }
  return value;
}

/**
 * `machine.sandbox` in defaults.json: the project (`owner/name`) a new version of crew is tried on before this machine
 * runs it. null when unset. It names an account, so it is kept here and never in a repository.
 */
export function machineSandbox() {
  const value = machineDefaults().machine?.sandbox ?? null;
  if (value !== null && !(typeof value === 'string' && /^[\w.-]+\/[\w.-]+$/.test(value))) {
    throw new CrewError(`machine.sandbox in ${defaultsPath()} must be "<owner>/<repository>"; it is ${JSON.stringify(value)}.`);
  }
  return value;
}

/** How the name of a trial's throwaway folder begins; the crew folder of the version tried is `home` in it (lib/trial.mjs). */
export const TRIAL_FOLDER = 'crew-trial-';
/**
 * Whether this process is a version of crew being tried. Told by where its folder is, since the crew that runs the trial
 * is an older one, which cannot be made to say it in another way.
 */
const inTrial = () => basename(dirname(HOME)).startsWith(TRIAL_FOLDER) && basename(HOME) === 'home';

/**
 * Whether nobody but a trial has business on this project: it is the machine's sandbox. Not in a trial itself, which asks
 * the version tried what whoever runs a project would do there.
 */
export const isSandbox = (slug) => !inTrial() && slug.toLowerCase() === machineSandbox()?.toLowerCase();

/**
 * `machine.autoUpgrade` in defaults.json: true when `crew upgrade --try`, which crew's own after-merge steps run, may
 * also move this machine to the version that passed. Without it, moving is always someone's own `crew upgrade`.
 */
export function machineAutoUpgrade() {
  const value = machineDefaults().machine?.autoUpgrade ?? false;
  if (typeof value !== 'boolean') throw new CrewError(`machine.autoUpgrade in ${defaultsPath()} must be true or false; it is ${JSON.stringify(value)}.`);
  return value;
}

/**
 * `machine.agentsWith` in defaults.json: what agents are started with, `t3-code` or `claude-code`. null when unset: what
 * is on the machine decides (`wayOf` in lib/plan.mjs, asked through lib/way.mjs).
 */
export function machineAgentsWith() {
  const value = machineDefaults().machine?.agentsWith ?? null;
  if (value !== null && !Object.hasOwn(WAYS, value)) throw new CrewError(`machine.agentsWith in ${defaultsPath()} must be ${Object.keys(WAYS).map((w) => `"${w}"`).join(' or ')}, or left out for what is on this machine; it is ${JSON.stringify(value)}.`);
  return value;
}

/**
 * `machine.agentsInSidebar` in defaults.json: false when the agents of `crew run` are to stay out of T3 Code's sidebar.
 * Left out, they stand there while they work.
 */
export function machineAgentsInSidebar() {
  const value = machineDefaults().machine?.agentsInSidebar ?? true;
  if (typeof value !== 'boolean') throw new CrewError(`machine.agentsInSidebar in ${defaultsPath()} must be true or false; it is ${JSON.stringify(value)}.`);
  return value;
}

/**
 * `machine.helperModel` in defaults.json: the model of the short-lived agents with which `crew run` stops and steers
 * others (lib/agents.mjs), as `{ provider, model, effort }`. null when unset: the project's reviewer model.
 */
export function machineHelperModel() {
  const value = machineDefaults().machine?.helperModel ?? null;
  const text = (v) => typeof v === 'string' && v !== '';
  if (value !== null && !(text(value?.provider) && text(value.model) && (value.effort === undefined || text(value.effort)))) {
    throw new CrewError(`machine.helperModel in ${defaultsPath()} must be { "provider": "...", "model": "..." }, with an "effort" if you like; it is ${JSON.stringify(value)}.`);
  }
  return value;
}

/** Makes `{ owner, number }` this machine's project, keeping everything else in defaults.json as it is. */
export function setMachineProject(project) {
  const defaults = machineDefaults();
  mkdirSync(HOME, { recursive: true });
  writeFileSync(join(HOME, 'defaults.json'), `${JSON.stringify({ ...defaults, machine: { ...defaults.machine, project } }, null, 2)}\n`);
}

/**
 * `machine.app` in defaults.json: crew's own GitHub Apps, checked (`readApps` in lib/app.mjs), empty without one. Where
 * their private keys lie, never a key.
 */
export const machineApps = () => readApps(machineDefaults().machine?.app, defaultsPath(), HOME);

/** The App as it is set up for one project (`appFor`), or null: crew then acts there with the `gh` login only. */
export const projectApp = (slug) => appFor(machineApps(), slug);

/**
 * `machine.workerKeys` in defaults.json: the file that holds the workers' own GitHub key of each project, checked
 * (`readWorkerKeys` in lib/worker-key.mjs). Where the keys lie, never a key.
 */
export const machineWorkerKeys = () => readWorkerKeys(machineDefaults().machine?.workerKeys, defaultsPath(), HOME);

/** The file with the workers' key for one project, or null: its workers then use the `gh` login, as everyone does. */
export const workerKeyFile = (slug) => machineWorkerKeys()[slug.toLowerCase()] ?? null;

export const privateTermsPath = () => join(HOME, 'private-terms.txt');
export const readPrivateTerms = () => (existsSync(privateTermsPath()) ? readFileSync(privateTermsPath(), 'utf8') : '');

/**
 * Rules for every project on this machine (a shared container runtime, a memory limit, a server several projects
 * use), in the same `## ` sections as a project's playbook. They describe a private setup, so they only ever go into
 * briefs and `crew next`, which are local messages, and are never sent to GitHub.
 */
export const machinePlaybookPath = () => join(HOME, 'playbook.md');
export const readMachinePlaybook = () => (existsSync(machinePlaybookPath()) ? readFileSync(machinePlaybookPath(), 'utf8') : '');

export function writeMachinePlaybook(text) {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(machinePlaybookPath(), text);
}
