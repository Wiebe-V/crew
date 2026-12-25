// T3 Code's `t3` as the tests of the real command see it: it starts what it is told to, and logs each call. Not a test
// itself. `fakeT3(folder)` makes the program, for T3CODE_CLI_PATH; FAKE_T3_LOG says where to log, and FAKE_T3_REFUSES is
// what every call answers instead, FAKE_T3_REFUSES_START what a start does. FAKE_T3_SAYS is what a helper answers, by the tool it is to call, and FAKE_T3_AWAY why no
// agent starts on another machine; the only one that is linked is LINKED. FAKE_T3_ENDED holds the threads
// of agents that ended, each with what it said (`{ <thread>: ["...", ...] }`); every other agent is at work. FAKE_T3_HANGS names a call that is taken and not answered for some seconds, or with FAKE_HANGS_UNTIL until that file is there, as `workflow start`,
// and with FAKE_T3_HANGS_AT only when its arguments hold that text.
// A helper opens the thread `opened-idle` for an agent; FAKE_T3_LISTED holds the threads of the project, as JSON, and
// FAKE_T3_OPENS is the id of one that is opened without a helper.
import { appendFileSync, chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hang } from './hang.mjs';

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
// The first that a brief names: the one that opens a thread names others too.
const TOOLS = ['t3_thread_launch', 't3_thread_organize', 't3_environment_read', 't3_thread_read', 't3_thread_interrupt', 't3_thread_send'];
const helperRun = (i) => String(i).repeat(32);
function runOf(args) {
  if (args[1] === 'show') return args[2];
  const { title, brief, environment, thread } = JSON.parse(args[args.indexOf('--input') + 1]);
  return title.startsWith('helper: ') ? helperRun(TOOLS.findIndex((t) => brief.includes(t))) : (environment ?? thread?.environment) ? AWAY : RUN;
}
/** What a helper says when a test does not: it did what it was told, but for reading, which it could not. */
const usually = { t3_thread_launch: { threadId: 'opened-idle' }, t3_thread_organize: { sequence: 1 } };
/** The branch of the thread that was opened last, from the log: this remembers nothing else. */
const openedOn = () => {
  const briefs = readFileSync(process.env.FAKE_T3_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l).args).filter((a) => a[0] === 'workflow' && a[1] === 'start').map((a) => JSON.parse(a[a.indexOf('--input') + 1]).brief);
  return /"branch":"([^"]+)"/.exec(briefs.filter((b) => b.includes(TOOLS[0])).at(-1) ?? '')?.[1] ?? null;
};
function answer(args) {
  const [what, verb] = args;
  if (what === 'workflow' && (verb === 'start' || verb === 'show')) {
    const runId = runOf(args);
    const tool = TOOLS.find((_, i) => helperRun(i) === runId);
    const failed = runId === AWAY && process.env.FAKE_T3_AWAY;
    const result = verb === 'start' ? null : tool ? { outcome: 'done', value: JSON.stringify({ ...usually, ...JSON.parse(process.env.FAKE_T3_SAYS ?? '{}') }[tool] ?? 'I could not.') } : failed ? { outcome: 'failed', reason: process.env.FAKE_T3_AWAY } : null;
    const run = { runId, status: result ? 'completed' : 'running', detail: null, result, endedAt: result ? 'now' : null };
    return { run, steps: verb === 'show' && !failed ? [{ threadId: 'workflow:made', environmentId: runId === AWAY ? LINKED : null }] : [] };
  }
  if (what === 'environment' && verb === 'list') return [{ environmentId: LINKED, status: 'reachable', lastError: null }];
  if (what === 'thread' && verb === 'start') return { threadId: process.env.FAKE_T3_OPENS ?? 'opened' };
  const ended = JSON.parse(process.env.FAKE_T3_ENDED ?? '{}')[args[2]];
  if (what === 'thread' && verb === 'show' && ended) return { thread: { status: 'completed', pendingRequestCount: 0 }, messages: ended.map((text) => ({ role: 'assistant', text })) };
  if (what === 'thread' && verb === 'list') return JSON.parse(process.env.FAKE_T3_LISTED ?? '[]');
  if (what === 'thread' && verb === 'show' && args[2] === 'opened-idle') return { thread: { status: 'idle', pendingRequestCount: 0, branch: openedOn() }, messages: [] };
  if (what === 'thread' && verb === 'show') return { thread: { status: 'running', pendingRequestCount: 0 }, messages: [] };
  return [];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  appendFileSync(process.env.FAKE_T3_LOG, `${JSON.stringify({ args, input: args.includes('-') ? readFileSync(0, 'utf8') : null })}\n`);
  if (process.env.FAKE_T3_HANGS === args.slice(0, 2).join(' ') && args.join(' ').includes(process.env.FAKE_T3_HANGS_AT ?? '')) await hang();
  const refusal = process.env.FAKE_T3_REFUSES ?? (args[0] === 'workflow' && args[1] === 'start' ? process.env.FAKE_T3_REFUSES_START : undefined);
  if (refusal) {
    process.stderr.write(`${refusal}\n`);
    process.exitCode = 1;
  } else process.stdout.write(JSON.stringify(answer(args)));
}
