#!/usr/bin/env node
// The experiments of the trial in `trials/in-the-sidebar.md` (#206), not a part of crew. They need the two servers that
// `trials/without-a-key.mjs up` starts, and real agents, so they cost a little of a subscription.
//
//   node trials/in-the-sidebar-try.mjs <folder> <experiment> [<project id>] --provider P --model M
//
// An experiment is one of: opened, shown, idle, far. They can run side by side. `idle` needs the id of the project on the
// first server and `far` that on the second, as `up` printed them, while there is no thread yet to read it from. Each prints what it did and what came
// back, with the seconds since it began. "Listed" is what `t3 thread list` gives: it leaves out what the sidebar does.
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { t3, wait } from './without-a-key.mjs';

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { provider: { type: 'string' }, model: { type: 'string' } } });
const folder = resolve(positionals[0]);
const experiment = positionals[1];
const stamp = Date.now().toString(36);
const began = Date.now();
const short = (text) => String(text).replaceAll(JSON.stringify(folder).slice(1, -1), '<trial>').replaceAll(folder, '<trial>').replaceAll(/([0-9a-f]{6})[0-9a-f-]{20,}/g, '$1…');
const log = (...what) => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(5)}s ${experiment}: ${what.map((w) => short(typeof w === 'string' ? w : JSON.stringify(w))).join(' ')}`);

async function json(server, args, input) {
  const r = await t3(folder, server, [...args, '--json'], input);
  if (r.code !== 0) throw new Error((r.err || r.out).trim());
  return JSON.parse(r.out);
}
async function until(what, seconds = 60) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(700)) {
    const found = await what();
    if (found) return found;
  }
  return null;
}
const project = (server) => join(folder, `project-${server}`);
const model = { instanceId: o.provider, model: o.model, options: [] };
const run = async (key, payload) => (await json(1, ['workflow', 'start', 'crew-agent', '--key', `${key} ${stamp}`, '--input', JSON.stringify({ title: `${key} ${stamp}`, timeout: '5 minutes', ...payload })])).run.runId;
const over = (id) => until(async () => { const { run: r } = await json(1, ['workflow', 'show', id]); return r.endedAt !== null && r; }, 100);
const threadOf = (id) => until(async () => (await json(1, ['workflow', 'show', id])).steps[0]?.threadId);
const listed = async (title, server = 1) => (await json(server, ['thread', 'list', '--project', project(server)])).filter((t) => t.title === title).map((t) => ({ threadId: t.threadId, status: t.status, settled: t.settled, group: t.group?.name ?? null }));
const show = async (id, server = 1) => {
  const { thread, messages } = await json(server, ['thread', 'show', id, '--messages', '3']);
  return { status: thread.status, branch: thread.branch, worktree: thread.worktreePath, mode: thread.runtimeMode, model: thread.model, last: messages.findLast((m) => m.role === 'assistant')?.text };
};
const settle = async (id, server = 1) => {
  const r = await t3(folder, server, ['thread', 'settle', id]);
  return `code ${r.code}: ${(r.out + r.err).trim().split('\n').slice(-1)[0].slice(0, 220)}`;
};
let helpers = 0;
async function helper(call) {
  const at = Date.now();
  helpers += 1;
  const id = await run(`helper ${experiment} ${helpers}`, { project: project(1), base: 'main', permissions: 'full-access', model, brief: `You carry out calls for a program and end. ${call} Do nothing else. Then answer with only the JSON the last tool gave, or its error.` });
  const r = await over(id);
  const said = r?.result?.value ?? r?.result?.reason ?? r?.detail ?? 'no end in time';
  log(`helper (${((Date.now() - at) / 1000).toFixed(0)} s):`, String(said).slice(0, 500));
  return String(said);
}
const idOf = (said) => /"threadId"\s*:\s*"([^"]+)"/.exec(said)?.[1];
const SLOW = 'Run `node tick.mjs 1`, `node tick.mjs 2` and `node tick.mjs 3`, each as a command of its own, in the foreground. Then answer with only: ALL DONE.';
const group = JSON.stringify({ id: randomUUID(), name: `trial ${experiment}` });

/** Opens an idle thread by a helper: in a worktree on a branch of its own, in a group. */
const open = (title, branch, { environment, projectId }) =>
  helper(`First call \`t3_thread_launch\` with ${JSON.stringify({ ...(environment ? { environmentId: environment } : {}), projectId, title, runtimeMode: 'full-access', modelSelection: { instanceId: o.provider, model: o.model }, workspaceStrategy: { type: 'worktree', baseRef: 'main', startFromOrigin: true, branch } })}, and give no message. When it gives a thread, call \`t3_thread_group\` with action "group", ${environment ? `environmentId "${environment}", ` : ''}the threadId it gave and group ${group}. Answer with the JSON the first call gave.`);

const EXPERIMENTS = {
  /** A thread of `t3 thread start`, then its brief by a run on it. */
  async opened() {
    const title = `opened ${stamp}`;
    const start = () => json(1, ['thread', 'start', project(1), '-', '--title', title, '--provider', o.provider, '--model', o.model, '--worktree', 'main'], 'Answer with only: READY.');
    const { threadId } = await start();
    log('listed:', await listed(title));
    await until(async () => (await show(threadId)).status === 'completed');
    const [a, b] = [await run('opened', { brief: SLOW, thread: { threadId } }), await run('opened', { brief: SLOW, thread: { threadId } })];
    log('the same key twice gives runs', a, b);
    await wait(6000);
    log('while the run works, listed:', await listed(title), 'and it is', await show(threadId));
    await start();
    log('the start tried again, listed:', (await listed(title)).length, 'threads');
    await over(a);
    log('after:', await show(threadId));
  },

  /** A thread that the workflow made, then every way to show it. */
  async shown() {
    const title = `shown ${stamp}`;
    const id = await run('shown', { title, brief: SLOW, project: project(1), base: 'main', permissions: 'full-access', model });
    const threadId = await threadOf(id);
    log('listed:', await listed(title));
    await helper(`Call \`t3_thread_group\` with action "group", threadId "${threadId}" and group ${group}. Then call \`t3_thread_organize\` with action "pin" and threadId "${threadId}".`);
    log('grouped and pinned, listed:', await listed(title));
    await over(id);
    log('unsettle:', (await t3(folder, 1, ['thread', 'unsettle', threadId])).code, 'listed:', await listed(title));
  },

  /** An idle thread that a helper opens, then its brief by a run on it. */
  idle: () => onIdle(1),
  /** The same on the linked machine. */
  far: () => onIdle(2),
};

async function onIdle(server) {
  const title = `idle ${server} ${stamp}`;
  const branch = `t3/idle-${server}-${stamp}`;
  const projectId = JSON.parse((await t3(folder, server, ['thread', 'list', '--project', project(server), '--json'])).out)[0]?.projectId ?? positionals[2];
  const environment = server === 2 ? (await json(1, ['environment', 'list']))[0].environmentId : undefined;
  const at = { environment, projectId };
  const threadId = idOf(await open(title, branch, at));
  log('listed:', await listed(title, server));
  if (!threadId) throw new Error('The helper opened no thread.');
  log('it is', await show(threadId, server));
  await open(title, branch, at);
  log('opened again on the same branch, listed:', (await listed(title, server)).length, 'threads');
  log('settled before its brief:', await settle(threadId, server));
  const thread = { threadId, ...(environment ? { environment } : {}) };
  const [a, b] = [await run(`agent ${server}`, { brief: SLOW, thread }), await run(`agent ${server}`, { brief: SLOW, thread })];
  log('the same key twice gives runs', a, b);
  await until(async () => (await show(threadId, server)).status === 'running');
  log('while it works, listed:', await listed(title, server), 'and it is', await show(threadId, server));
  log('settle while it works:', await settle(threadId, server));
  if (environment) await helper(`Call \`t3_thread_organize\` with action "settle", environmentId "${environment}" and threadId "${threadId}".`);
  log('its run:', (await over(a))?.result);
  if (environment) await helper(`Call \`t3_thread_organize\` with action "settle", environmentId "${environment}" and threadId "${threadId}".`);
  else log('settle after:', await settle(threadId, server));
  log('listed:', await listed(title, server));
  await over(await run(`again ${server}`, { brief: 'Answer with only: AGAIN.', thread }));
  log('after a new message, listed:', await listed(title, server));
}

await EXPERIMENTS[experiment]();
