// Loaded before crew in a test (`node --import`): notes in the file CLEANUPS when a cleanup begins and when it ends, a line
// each, and keeps it from doing anything until the file CLEANUP_HELD_UNTIL is there. One that only asks for a cleanup
// (`--due`) goes on as ever.
import { appendFileSync, existsSync } from 'node:fs';

const [, bin, name, ...rest] = process.argv;
if (process.env.CLEANUPS && /crew\.mjs$/.test(bin ?? '') && name === 'cleanup' && !rest.includes('--due')) {
  const note = (what) => appendFileSync(process.env.CLEANUPS, `${what} ${rest[rest.indexOf('--repo') + 1]}\n`);
  note('begin');
  process.on('exit', () => note('end'));
  const until = process.env.CLEANUP_HELD_UNTIL;
  // A limit, so that a test that fails leaves nothing behind for ever.
  for (const from = Date.now(); until && !existsSync(until) && Date.now() - from < 5 * 60_000; ) await new Promise((resolve) => setTimeout(resolve, 50));
}
