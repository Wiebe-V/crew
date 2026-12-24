// T3 Code's `t3` as the tests of the real command see it: it starts what it is told to, and logs each call. Not a test
// itself. `fakeT3(folder)` makes the program, for T3CODE_CLI_PATH; FAKE_T3_LOG says where to log, and FAKE_T3_REFUSES is
// what every call answers instead. FAKE_T3_SAYS is what a helper answers, by the tool it is to call, and FAKE_T3_AWAY why no
// agent starts on another machine; the only one that is linked is LINKED. FAKE_T3_ENDED holds the threads
// of agents that ended, each with what it said (`{ <thread>: ["...", ...] }`); every other agent is at work. FAKE_T3_HANGS names a call that is taken and not answered for some seconds, as `workflow start`.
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

export const LINKED = 'env-1234-secret';
// It remembers nothing between two calls, so the id of a run says what it is: an agent here, one there, or a helper.
const RUN = 'a'.repeat(32);
const AWAY = 'f'.repeat(32);
const TOOLS = ['t3_environment_read', 't3_thread_read', 't3_thread_interrupt', 't3_thread_send'];
const helperRun = (i) => String(i).repeat(32);
function runOf(args) {
  if (args[1] === 'show') return args[2];
  const { title, brief, environment, thread } = JSON.parse(args[args.indexOf('--input') + 1]);
  return title.startsWith('helper: ') ? helperRun(TOOLS.findIndex((t) => brief.includes(t))) : (environment ?? thread?.environment) ? AWAY : RUN;
}
function answer(args) {
  const [what, verb] = args;
  if (what === 'workflow' && (verb === 'start' || verb === 'show')) {
    const runId = runOf(args);
    const tool = TOOLS.find((_, i) => helperRun(i) === runId);
    const failed = runId === AWAY && process.env.FAKE_T3_AWAY;
    const result = verb === 'start' ? null : tool ? { outcome: 'done', value: JSON.stringify(JSON.parse(process.env.FAKE_T3_SAYS ?? '{}')[tool] ?? 'I could not.') } : failed ? { outcome: 'failed', reason: process.env.FAKE_T3_AWAY } : null;
    const run = { runId, status: result ? 'completed' : 'running', detail: null, result, endedAt: result ? 'now' : null };
    return { run, steps: verb === 'show' && !failed ? [{ threadId: 'workflow:made', environmentId: runId === AWAY ? LINKED : null }] : [] };
  }
  if (what === 'environment' && verb === 'list') return [{ environmentId: LINKED, status: 'reachable', lastError: null }];
  if (what === 'thread' && verb === 'start') return { threadId: 'opened' };
  const ended = JSON.parse(process.env.FAKE_T3_ENDED ?? '{}')[args[2]];
  if (what === 'thread' && verb === 'show' && ended) return { thread: { status: 'completed', pendingRequestCount: 0 }, messages: ended.map((text) => ({ role: 'assistant', text })) };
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
