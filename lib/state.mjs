// What belongs to this machine and not to any repository: T3 Code thread ids, the owner's usual models, the list of
// private terms, the rules every project here must follow, and the one allowed cache: a copy of each project's board,
// used for at most SNAPSHOT_REUSE_MS (AGENTS.md rule 3). It lives in the user's home folder so that it survives
// reinstalling crew and is never committed.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CrewError } from './sh.mjs';

/** `CREW_HOME`, or `.crew` in the home folder. */
export const HOME = (process.env.CREW_HOME || join(homedir(), '.crew')).replace(/\\/g, '/');

const projectPath = (slug) => join(HOME, 'projects', `${slug.replace('/', '__')}.json`);

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new CrewError(`${path} is not valid JSON: ${e.message}`);
  }
}

/** Local facts about one project on this machine: its engine thread, its heartbeat, cached lookups. */
export const readState = (slug) => readJson(projectPath(slug), {});

export function writeState(slug, patch) {
  const next = { ...readState(slug), ...patch };
  mkdirSync(join(HOME, 'projects'), { recursive: true });
  writeFileSync(projectPath(slug), `${JSON.stringify(next, null, 2)}\n`);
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
  const value = { changedAt: at };
  try {
    writeSnapshotFile(slug, value);
  } catch {
    writeFileSync(snapshotPath(slug), JSON.stringify(value));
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
        running = JSON.parse(readFileSync(join(dir, f), 'utf8')).running ?? null;
      } catch {
        running = null;
      }
      return { repo: f.slice(0, -'.json'.length).replace('__', '/'), running };
    });
}

/**
 * Writes the project's count of running agents, when it was counted, and how often its engine ticks, for the other
 * projects' engines to read: a count older than three of its heartbeats is ignored.
 */
export const recordRunning = (slug, agents, at = new Date().toISOString(), heartbeatMinutes = null) =>
  writeState(slug, { running: { agents, at, ...(heartbeatMinutes == null ? {} : { heartbeatMinutes }) } });

const DAY = 24 * 3600_000;

/**
 * Records that a task was started for a new worker, for the daily cap. Only the last 24 hours are kept: an older
 * start counts for nothing, and the record must not grow for ever.
 */
export function recordStart(slug, at = new Date().toISOString()) {
  const keep = (readState(slug).starts ?? []).filter((t) => Date.parse(t) > Date.parse(at) - DAY);
  return writeState(slug, { starts: [...keep, at] });
}

/**
 * What this machine holds for a project that the planner reads: limits set with `crew limit`, a pause, and the
 * recorded starts.
 */
export function machineRecord(slug) {
  const { limits = null, paused = null, starts = [] } = readState(slug);
  return { limits, paused, starts };
}

/** The machine's limit on agents across all its projects, and every project's last written count of running agents. */
export const machineLoad = () => ({ maxAgents: machineMaxAgents(), others: runningCounts() });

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

/** Makes `{ owner, number }` this machine's project, keeping everything else in defaults.json as it is. */
export function setMachineProject(project) {
  const defaults = machineDefaults();
  mkdirSync(HOME, { recursive: true });
  writeFileSync(join(HOME, 'defaults.json'), `${JSON.stringify({ ...defaults, machine: { ...defaults.machine, project } }, null, 2)}\n`);
}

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
