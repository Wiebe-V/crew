// T3 Code's `t3` as the tests of the real command see it: it starts what it is told to, and logs each call. Not a test
// itself. `fakeT3(folder)` makes the program, for T3CODE_CLI_PATH; FAKE_T3_LOG says where to log, and FAKE_T3_REFUSES is
// what every call answers instead. FAKE_T3_HANGS names a call that is taken and not answered for some seconds, as `workflow start`.
import { appendFileSync, chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

export function fakeT3(folder) {
  const windows = process.platform === 'win32';
  const file = join(folder, windows ? 't3.cmd' : 't3');
  // As T3 Code's own launcher passes its arguments on, `%*` included.
  writeFileSync(file, windows ? `@echo off\r\n"${process.execPath}" "${SELF}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${SELF}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

const RUN = 'a'.repeat(32);
function answer([what, verb]) {
  const run = { runId: RUN, status: 'running', detail: null, result: null, endedAt: null };
  if (what === 'workflow' && verb === 'start') return { run, steps: [] };
  if (what === 'workflow' && verb === 'show') return { run, steps: [{ threadId: 'workflow:made' }] };
  if (what === 'thread' && verb === 'start') return { threadId: 'opened' };
  if (what === 'thread' && verb === 'show') return { thread: { status: 'running', pendingRequestCount: 0 }, messages: [] };
  return [];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  appendFileSync(process.env.FAKE_T3_LOG, `${JSON.stringify({ args, input: args.includes('-') ? readFileSync(0, 'utf8') : null })}\n`);
  if (process.env.FAKE_T3_HANGS === args.slice(0, 2).join(' ')) await new Promise((resolve) => setTimeout(resolve, 5000));
  if (process.env.FAKE_T3_REFUSES) {
    process.stderr.write(`${process.env.FAKE_T3_REFUSES}\n`);
    process.exitCode = 1;
  } else process.stdout.write(JSON.stringify(answer(args)));
}
