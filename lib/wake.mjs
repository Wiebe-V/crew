// Waking the program that runs a project (`crew run`, lib/stay.mjs), as a message in its thread wakes the engine thread.
// A wake is an empty file named after the project in the machine's folder. `crew wake` leaves it, and so does a command with
// which an agent hands in its work (`handedIn` in bin/crew.mjs). The program takes it away when it sees it, before it looks at
// the board: one given while it looks is a new sign, so nothing is missed, and several given before it looks are one. It says
// that there is something to look at and never what, so it is no record of anything (AGENTS.md rule 3), and finding it asks
// GitHub nothing.
//
// The part of `crew run` that looks for it goes on with the code it was started with, while `crew wake` is always the
// version in use. So the form of the sign must not change.
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOME, whenFree } from './state.mjs';

const folder = () => join(HOME, 'wakes');

/** Leaves the sign that the project at `slug` is to be looked at now. */
export function leaveWake(slug) {
  mkdirSync(folder(), { recursive: true });
  whenFree(() => writeFileSync(join(folder(), slug.replace('/', '__')), ''));
}

/**
 * Takes one sign away and gives the project it was for, or null when there is none. `only`: signs for that project alone.
 * One that cannot be taken away now (another process has it open) is left for the next time; the program must not end over it.
 */
export function takeWake(only = null) {
  let names;
  try {
    names = readdirSync(folder());
  } catch {
    return null;
  }
  for (const name of names) {
    // As in `listStates` (lib/state.mjs): the first `__` is always the slash.
    const repo = name.replace('__', '/');
    if (only && repo.toLowerCase() !== only.toLowerCase()) continue;
    try {
      unlinkSync(join(folder(), name));
      return repo;
    } catch {}
  }
  return null;
}
