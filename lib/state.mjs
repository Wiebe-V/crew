// What belongs to this machine and not to any repository: T3 Code thread ids, the owner's usual models, the list of
// private terms, the rules every project here must follow. It lives in the user's home folder so that it survives
// reinstalling crew and is never committed.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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

/**
 * What this machine's owner wants by default: `models` for the roles (applied whenever a project's config leaves
 * them unset, because provider names differ from machine to machine), and any other config key (written into the
 * config of projects created here).
 */
export const machineDefaults = () => readJson(join(HOME, 'defaults.json'), {});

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
