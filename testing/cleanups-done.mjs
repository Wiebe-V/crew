// The cleanup a tick asks for is done by a process that outlives the tick (lib/cleanup-queue.mjs). A test that ran one waits
// here for it before its folders go: Windows does not delete a folder a program works in.
import { existsSync, readdirSync } from 'node:fs';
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

/** The same for every machine whose folder lies right in `dir`. */
export const cleanupsDoneIn = (dir) => cleanupsDone(readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)));
