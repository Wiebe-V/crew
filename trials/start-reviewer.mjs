#!/usr/bin/env node
// A trial (#94), not a part of crew: nothing in `bin/`, `lib/` or `roles/` uses it. It starts one reviewer for one pull
// request with no agent in between, follows it to its end, reads its last message, and stops it when it runs too long.
// What it taught is in `trials/start-reviewer.md`.
//
//   node trials/start-reviewer.mjs <project folder> <pr> --provider P --model M --effort E --minutes N
//     [--base <ref>]            what the reviewer's worktree starts from (default origin/main)
//     [--poll <seconds>]        how often to look (default 10)
//     [--t3-home <folder>]      another T3 Code data folder than the usual one: a server of its own, for trying things
//     [--mcp-token-file <file>] a token for that server's MCP address; without it, nothing can be stopped (see below)
//     [--message-file <file>]   start with this text instead of the reviewer's brief, and leave the board alone
//
// It prints one JSON object. Exit code: 0 it ended by itself, 1 it failed or could not start, 2 it waits for a
// person, 3 it ran too long.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const CREW = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'crew.mjs');
const ENDED = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back']);

const started = Date.now();
const log = (text) => console.error(`${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s  ${text}`);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function run(command, args, { input, cwd, env = process.env } = {}) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.on('error', (e) => done({ code: -1, out, err: e.message }));
    child.on('close', (code) => done({ code, out, err }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

/**
 * The `t3` command. On Windows it is a `.cmd` file, which Node does not start without a shell, so `cmd.exe` starts it
 * from its own folder (a path with spaces is then never the first word) and only arguments that mean nothing to a
 * shell are let through. Text goes through stdin.
 */
function t3(args, { input, home } = {}) {
  const all = home ? [...args, '--base-dir', home] : args;
  // A script started from inside a thread would hand on that thread's settings.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^T3CODE_/.test(k)));
  if (process.platform !== 'win32') return run('t3', all, { input, env });
  const odd = all.find((a) => /["%!^&|<>\r\n]/.test(a));
  if (odd !== undefined) throw new Error(`Not passed to cmd.exe: ${odd}`);
  const command = process.env.T3CODE_CLI_PATH ?? join(homedir(), '.t3', 'bin', 't3.cmd');
  return run('cmd.exe', ['/d', '/c', basename(command), ...all], { input, env, cwd: dirname(command) });
}

async function crew(args, cwd) {
  const r = await run(process.execPath, [CREW, ...args], { cwd });
  if (r.code !== 0) throw new Error(`crew ${args.slice(0, 2).join(' ')}: ${(r.err || r.out).trim()}`);
  return r.out.trim();
}

/** One tool call to T3 Code's MCP address, which is what every `t3 thread` command does underneath. */
async function mcp(url, token, name, args) {
  let session;
  const post = async (body) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(session ? { 'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18' } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status} ${text.slice(0, 200)}`);
    session = r.headers.get('mcp-session-id') ?? session;
    const line = text.startsWith('{') ? text : text.split(/\r?\n/).findLast((l) => l.startsWith('data:'))?.slice(5);
    return line ? JSON.parse(line) : null;
  };
  await post({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'crew-trial', version: '0' } } });
  await post({ method: 'notifications/initialized' });
  const answer = await post({ id: 2, method: 'tools/call', params: { name, arguments: args } });
  if (answer?.error || answer?.result?.isError) throw new Error(`${name}: ${answer.error?.message ?? answer.result.content?.[0]?.text}`);
  return answer?.result?.structuredContent ?? answer?.result;
}

/** The thread as it is now, or null while T3 Code does not answer: a restart must not look like an ending. */
async function look(thread, home) {
  const r = await t3(['thread', 'show', thread, '--messages', '3', '--json'], { home });
  try {
    if (r.code === 0) return JSON.parse(r.out);
  } catch {
    // Printed half of it: the same as no answer.
  }
  log(`no answer from T3 Code: ${(r.err || r.out).trim().split(/\r?\n/).filter(Boolean).at(-1)}`);
  return null;
}

async function stop(thread, { home, tokenFile }) {
  if (!tokenFile) return 'not stopped: `t3 thread` has no command for it, and no --mcp-token-file was given';
  const { out } = await t3(['mcp', 'url'], { home });
  const answer = await mcp(out.trim(), readFileSync(tokenFile, 'utf8').trim(), 't3_thread_interrupt', { threadId: thread, reason: 'It ran past its time limit.' });
  return answer?.status ?? 'asked';
}

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: Object.fromEntries(['provider', 'model', 'effort', 'minutes', 'base', 'poll', 't3-home', 'mcp-token-file', 'message-file'].map((k) => [k, { type: 'string' }])),
});
const [folder, pr] = positionals;
if (!folder || !/^\d+$/.test(pr ?? '') || !o.provider || !o.model || !o.effort || !(Number(o.minutes) > 0)) {
  console.error('usage: start-reviewer.mjs <project folder> <pr> --provider P --model M --effort E --minutes N');
  process.exit(1);
}
const project = resolve(folder).replaceAll('\\', '/');
const home = o['t3-home'] && resolve(o['t3-home']).replaceAll('\\', '/');
const onBoard = !o['message-file'];

// Reserve, start, record: the order the engine keeps, so a script that dies halfway leaves a reservation and not a
// second reviewer.
if (onBoard) await crew(['review-start', pr], project);
const message = onBoard ? await crew(['brief', 'reviewer', pr, '--start'], project) : readFileSync(o['message-file'], 'utf8');
const launch = await t3(
  ['thread', 'start', project, '-', '--title', `review #${pr}`, '--worktree', o.base ?? 'origin/main', '--provider', o.provider, '--model', o.model, '--option', `effort=${o.effort}`, '--json'],
  { input: message, home },
);
if (launch.code !== 0) {
  if (onBoard) await crew(['review-clear', pr], project);
  console.error(launch.err || launch.out);
  process.exit(1);
}
const { threadId, runId } = JSON.parse(launch.out);
if (onBoard) await crew(['review-start', pr, '--ref', threadId, '--thread', threadId], project);
log(`started ${threadId}`);

const deadline = Date.now() + Number(o.minutes) * 60_000;
let stopped = null;
let seen = null;
let last = '';
for (;;) {
  const now = await look(threadId, home);
  if (now) {
    seen = now;
    const { status, pendingBackgroundTasks = [], pendingRequestCount = 0 } = now.thread;
    if (status !== last) log((last = status));
    // A turn that left something running in the background is woken again by it: that is not the end.
    if (ENDED.has(status) && !pendingBackgroundTasks.length) break;
    if (pendingRequestCount > 0) break;
  }
  // Asked to stop two minutes ago and still going: a person has to look.
  if (stopped && Date.now() > deadline + 120_000) break;
  if (Date.now() > deadline && !stopped) {
    stopped = await stop(threadId, { home, tokenFile: o['mcp-token-file'] }).catch((e) => `not stopped: ${e.message}`);
    log(`too long: ${stopped}`);
    if (stopped.startsWith('not stopped')) break;
  }
  await wait(Number(o.poll ?? 10) * 1000);
}

const { thread, messages, error } = seen ?? { thread: {}, messages: [] };
const reply = messages.findLast((m) => m.role === 'assistant')?.text ?? null;
console.log(JSON.stringify({
  thread: threadId,
  run: runId,
  seconds: Math.round((Date.now() - started) / 1000),
  status: thread.status ?? null,
  model: `${thread.providerInstanceId}/${thread.model}`,
  permissions: thread.runtimeMode ?? null,
  branch: thread.branch ?? null,
  worktree: thread.worktreePath ?? null,
  stopped,
  error: error ?? null,
  // A hint only, as for the engine: what counts is the verdict on the board.
  result: reply?.match(/^RESULT: .*$/m)?.[0] ?? null,
  reply,
}, null, 2));
process.exitCode = stopped ? 3 : thread.pendingRequestCount > 0 ? 2 : thread.status === 'completed' ? 0 : 1;
