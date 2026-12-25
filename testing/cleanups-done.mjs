// The cleanup a tick asks for is done by a process that outlives the tick (lib/cleanup-queue.mjs). A test that ran one waits
// here for it before its folders go: Windows does not delete a folder a program works in.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tryLock } from '../lib/run-lock.mjs';

/** Waits until no cleanup is due or under way on the machines whose folders are `homes`. The limit only ends a test that hangs. */
export async function cleanupsDone(homes) {
  for (const home of homes.filter((h) => existsSync(join(h, 'cleanups')))) {
    for (const from = Date.now(); ; await new Promise((resolve) => setTimeout(resolve, 100))) {
      if (Date.now() - from > 5 * 60_000) throw new Error(`The cleanups of ${home} did not end: ${readdirSync(join(home, 'cleanups')).join(', ')}`);
      if (readdirSync(join(home, 'cleanups')).some((f) => /\.(due|now)$/.test(f))) continue;
      const { release } = await tryLock({ home, name: 'cleanup', what: 'the cleanups' });
      if (!release) continue;
      release();
      break;
    }
  }
}

/**
 * Deletes a test's folder once the processes in it are gone: the one that did the cleanups, or found nothing to do, works in
 * the made-up home folder for a moment longer. `maxRetries` of `rmSync` is no help there: Node 20 gives up at once on a
 * folder that is in use (EBUSY), where later versions try again.
 */
export async function removeWhenFree(dir) {
  for (const from = Date.now(); ; await new Promise((resolve) => setTimeout(resolve, 200))) {
    try {
      return rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(e.code) || Date.now() - from > 60_000) throw e;
    }
  }
}

/** `cleanupsDone` for every machine whose folder lies right in `dir`. */
export const cleanupsDoneIn = (dir) => cleanupsDone(readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)));
