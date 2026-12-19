// What belongs to this machine and not to any repository: T3 Code thread ids, the owner's usual models, the list of
// private terms. It lives in the user's home folder so that it survives reinstalling crew and is never committed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
 * What this machine's owner wants by default: `models` for the roles (applied whenever a project's config leaves
 * them unset, because provider names differ from machine to machine), and any other config key (written into the
 * config of projects created here).
 */
export const machineDefaults = () => readJson(join(HOME, 'defaults.json'), {});

export const privateTermsPath = () => join(HOME, 'private-terms.txt');
export const readPrivateTerms = () => (existsSync(privateTermsPath()) ? readFileSync(privateTermsPath(), 'utf8') : '');
