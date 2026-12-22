#!/usr/bin/env node
// The experiments of the trial in `trials/without-a-key.md` (#121). They need the two servers that
// `trials/without-a-key.mjs up` starts, and real agents, so they cost a little of a subscription.
//
//   node trials/without-a-key-try.mjs <folder> <experiment> --provider P --model M --helper-model M
//
// An experiment is one of: start, stop, steer, far, limits, restart-1, restart-2, helper-restart. All but the last three
// can run side by side. Each prints what it did and what came back, with the seconds since it began.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { kill, start as startServer, t3, wait } from './without-a-key.mjs';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: Object.fromEntries(['provider', 'model', 'helper-model'].map((k) => [k, { type: 'string' }])),
});
const folder = resolve(positionals[0]);
const experiment = positionals[1];
const stamp = Date.now().toString(36);
const began = Date.now();
const short = (text) => String(text).replaceAll(JSON.stringify(folder).slice(1, -1), '<trial>').replaceAll(folder, '<trial>').replaceAll(/((?:workflow:|mcp:|launch:)+)([0-9a-f-]{6})[0-9a-f-]{20,}/g, '$1$2…');
const log = (who, ...what) => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(5)}s ${who}: ${what.map((w) => short(typeof w === 'string' ? w : JSON.stringify(w))).join(' ')}`);

// ---- What the program does itself: `t3`, and nothing else

async function json(server, args, input) {
  const r = await t3(folder, server, [...args, '--json'], input);
  if (r.code !== 0) throw new Error((r.err || r.out).trim());
  return JSON.parse(r.out);
}
const show = async (id, server = 1) => {
  const { thread, messages } = await json(server, ['thread', 'show', id, '--messages', '4']);
  return { ...thread, waitsFor: thread.pendingBackgroundTasks?.length ?? 0, last: messages.findLast((m) => m.role === 'assistant')?.text };
};
async function until(what, seconds = 60) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(700)) {
    const found = await what();
    if (found) return found;
  }
  return null;
}

const project = (server) => join(folder, `project-${server}`);
const model = { instanceId: o.provider, model: o.model, options: [{ id: 'effort', value: 'low' }] };
const fresh = { project: project(1), base: 'main', permissions: 'full-access', model };
const linked = async () => (await json(1, ['environment', 'list']))[0].environmentId;

/** Start a run of the workflow; a text for a shell is never made of it, so any brief goes through. */
const run = async (key, payload) =>
  (await json(1, ['workflow', 'start', 'crew-agent', '--key', `${key} ${stamp}`, '--input', JSON.stringify({ title: `${key} ${stamp}`, timeout: '30 minutes', ...payload })])).run.runId;
const runState = async (id) => (await json(1, ['workflow', 'show', id])).run;
const threadOfRun = (id) => until(async () => (await json(1, ['workflow', 'show', id])).steps[0]?.threadId);
const ended = (id, seconds) => until(async () => { const r = await runState(id); return !['running', 'waiting'].includes(r.status) && r; }, seconds);
const cancel = async (who, id) => {
  const at = Date.now();
  const r = await t3(folder, 1, ['workflow', 'cancel', id, '--reason', 'It ran past its time limit.']);
  log(who, `t3 workflow cancel (${Date.now() - at} ms, code ${r.code}):`, (r.out + r.err).trim().replaceAll(/\s*\n\s*/g, ' / '));
};

// ---- What only an agent can do: a helper with one call

async function helper(who, call) {
  const at = Date.now();
  const text = `You carry out one call for a program and end. ${call} Do nothing else. Then answer with only the JSON the tool gave, or its error.`;
  const r = await t3(folder, 1, ['thread', 'start', project(1), '-', '--title', `helper: ${who}`, '--provider', o.provider, '--model', o['helper-model'], '--wait', '--json'], text);
  let reply = (r.err || r.out).trim();
  try { reply = JSON.parse(r.out).reply; } catch { /* It never got to an answer: show what `t3` said. */ }
  log(who, `helper (${Date.now() - at} ms, code ${r.code}):`, reply.slice(0, 700));
  return reply;
}
const at = (environment) => (environment ? `environmentId "${environment}", ` : '');
const helperStop = (who, id, environment) => helper(who, `Call \`t3_thread_interrupt\` with ${at(environment)}threadId "${id}", stop true and reason "It ran past its time limit".`);
const helperSteer = (who, id, text, environment) => helper(who, `Call \`t3_thread_send\` with ${at(environment)}threadId "${id}", mode "steer" and this message: "${text}"`);

// ---- The agents that are stopped and steered: slow work in small steps, seen from outside in ticks.txt

const TICKS = 'Run `node tick.mjs 1`, then `node tick.mjs 2`, and so on up to 40, in this folder. Each is a command of its own: never two in one command, never in the background, no loop. Say nothing in between. When you are done, answer with only: ALL DONE.';
const WOKEN = (seconds) => `Start \`node -e "setTimeout(() => {}, ${seconds * 1000})"\` as a background command, and end your turn at once with only: WAITING. You are woken when it ends. Then do this. ${TICKS}`;
const NEW = (word) => `New directions: stop counting. Run \`node tick.mjs ${word}\` once and answer with only: ${word.toUpperCase()}.`;
const ticks = (thread) => (existsSync(join(thread.worktreePath, 'ticks.txt')) ? readFileSync(join(thread.worktreePath, 'ticks.txt'), 'utf8').trim().split('\n').length : 0);
const works = (id, n = 1, server = 1) => until(async () => { const t = await show(id, server); return t.worktreePath && ticks(t) >= n && t; }, 90);
const idles = (id) => until(async () => { const t = await show(id); return t.status === 'waiting' && t; });
async function plain(server, title, text) {
  return (await json(server, ['thread', 'start', project(server), '-', '--title', title, '--worktree', 'main', '--provider', o.provider, '--model', o.model, '--option', 'effort=low'], text)).threadId;
}
/** Whether it is really still: nothing new in ticks.txt for seven seconds, which is longer than a step takes. */
async function still(who, id, server = 1) {
  const before = ticks(await show(id, server));
  await wait(7000);
  const t = await show(id, server);
  log(who, `7 s later: thread ${t.status}, ticks ${before} -> ${ticks(t)}`);
  return t.status !== 'running';
}

const experiments = {
  async start() {
    const brief = 'Say "ready" & nothing else: 100% <sure> | %PATH% ^ !x! \\"quoted\\"\nSecond line, é.';
    await Promise.all([
      (async () => {
        const key = { ...fresh, permissions: 'auto', brief };
        const [a, b] = [await run('start', key), await run('start', key)];
        const t = await until(async () => { const t = await show(await threadOfRun(a)); return t.status === 'completed' && t; });
        log('workflow', 'the same key twice gives run', a.slice(0, 6), b.slice(0, 6), '| thread', { model: t.model, runtimeMode: t.runtimeMode, branch: t.branch, worktreePath: t.worktreePath });
        log('workflow', 't3 thread configure:', (await t3(folder, 1, ['thread', 'configure', t.threadId])).out.trim(), '| last message:', t.last);
        log('workflow', 'brief arrived unchanged:', (await json(1, ['thread', 'show', t.threadId, '--messages', '4'])).messages[0].text === brief);
        log('workflow', 'run:', (await ended(a)).result);
      })(),
      (async () => {
        const call = `Call \`t3_thread_launch\` once, for the project titled "project-1" (find its id with \`t3_project_list\`), with title "by helper ${stamp}", message "Answer with only: READY.", clientRequestId "once-${stamp}", runtimeMode "auto", workspaceStrategy type "worktree" with baseRef "main", and as model instanceId "${o.provider}", model "${o.model}", option effort "low".`;
        await helper('start by helper', call);
        await helper('the same start again', call);
        const all = (await json(1, ['thread', 'list', '--project', project(1)])).filter((t) => t.title === `by helper ${stamp}`);
        log('start by helper', `threads with that title: ${all.length}`, { model: all[0]?.model, runtimeMode: all[0]?.runtimeMode, branch: all[0]?.branch });
      })(),
    ]);
  },

  async stop() {
    const byRun = async (who, brief, ready, more = {}) => {
      const id = await run(who, { ...fresh, ...more, brief });
      const thread = await threadOfRun(id);
      await ready(thread);
      return [id, thread];
    };
    await Promise.all([
      (async () => {
        const [id, thread] = await byRun('works, cancel', TICKS, works);
        await cancel('works, cancel', id);
        await still('works, cancel', thread);
      })(),
      (async () => {
        const who = 'waits, cancel';
        const [id, thread] = await byRun(who, WOKEN(20), idles, { quiet: '10 minutes' });
        await cancel(who, id);
        log(who, 'after the cancel:', (await show(thread)).status);
        await works(thread);
        if (!(await still(`${who}, woken all the same`, thread))) await helperStop(`${who}, then helper`, thread);
        await still(`${who}, then helper`, thread);
      })(),
      (async () => {
        const who = 'waits, helper';
        const [id, thread] = await byRun(who, WOKEN(20), idles, { quiet: '10 minutes' });
        await helperStop(who, thread);
        await wait(20000);
        const t = await show(thread);
        log(who, `20 s later: thread ${t.status}, turns ${t.runCount}, background commands ${t.waitsFor}, ticks ${ticks(t)} | run:`, (await runState(id)).status);
        await cancel(who, id);
      })(),
      (async () => {
        const [id, thread] = await byRun('works, helper', TICKS, works);
        await helperStop('works, helper', thread);
        await still('works, helper', thread);
        log('works, helper', 'run:', (await runState(id)).result);
      })(),
      (async () => {
        const who = 'waits, plain message';
        const thread = await plain(1, who, WOKEN(20));
        await idles(thread);
        await json(1, ['thread', 'send', thread, '-'], 'Your task is withdrawn. Stop the background command you started, do nothing else, and answer with only: STOPPED.');
        await wait(20000);
        const t = await show(thread);
        log(who, `20 s later: thread ${t.status}, turns ${t.runCount}, background commands ${t.waitsFor}, ticks ${ticks(t)}, last message: ${t.last}`);
      })(),
    ]);
  },

  async steer() {
    await Promise.all([
      (async () => {
        const who = 'send, then cancel';
        const id = await run(who, { ...fresh, brief: TICKS });
        const thread = await threadOfRun(id);
        await works(thread, 1);
        log(who, 't3 thread send:', (await json(1, ['thread', 'send', thread, '-'], NEW('steered'))).delivery);
        await still(who, thread);
        const from = Date.now();
        await cancel(who, id);
        const t = await until(async () => { const t = await show(thread); return t.last === 'STEERED.' || t.last === 'STEERED' ? t : null; });
        log(who, `followed ${Date.now() - from} ms after the cancel: turns ${t?.runCount}, ticks ${t && ticks(t)}, last message: ${t?.last}`);
      })(),
      (async () => {
        const who = 'helper, steer';
        const thread = await plain(1, who, TICKS);
        await works(thread, 1);
        await helperSteer(who, thread, NEW('steered').replaceAll('"', "'"));
        const t = await until(async () => { const t = await show(thread); return t.status === 'completed' && t; });
        log(who, `turns ${t?.runCount}, ticks ${t && ticks(t)}, last message: ${t?.last}`);
      })(),
    ]);
  },

  async far() {
    const environment = await linked();
    const there = { ...fresh, project: project(2), environment, permissions: 'auto' };
    await Promise.all([
      (async () => {
        const who = 'workflow, far';
        const id = await run(who, { ...there, brief: 'Remember the word heron. Answer with only: FIRST ANSWER.' });
        const r = await ended(id);
        log(who, 't3 workflow show:', r.result);
        const { threadId } = r.result.thread;
        await json(1, ['thread', 'show', threadId]).catch((e) => log(who, 't3 thread show:', e.message));
        const t = await show(threadId, 2);
        log(who, 'as server 2 sees it:', { model: t.model, runtimeMode: t.runtimeMode, branch: t.branch, last: t.last });
        const again = await run(`${who}, message`, { brief: 'Which word did I ask you to remember? Answer with only that word.', thread: { threadId, environment } });
        log(who, 'message to it:', (await ended(again)).result.value);
      })(),
      (async () => {
        const who = 'workflow, far stop';
        const id = await run(who, { ...there, brief: TICKS });
        const thread = await threadOfRun(id);
        await works(thread, 1, 2);
        log(who, 't3 workflow show while it works:', (await json(1, ['workflow', 'show', id])).steps[0]);
        await cancel(who, id);
        await still(who, thread, 2);
      })(),
      (async () => {
        const thread = await plain(2, 'helper, far stop', TICKS);
        await works(thread, 1, 2);
        await helperStop('helper, far stop', thread, environment);
        await still('helper, far stop', thread, 2);
      })(),
      (async () => {
        const who = 'helper, far';
        await helper(`${who} start`, `Call \`t3_thread_launch\` once with environmentId "${environment}", for the project titled "project-2" there (find its id with \`t3_project_list\` and the same environmentId), title "far by helper", message "${TICKS.replaceAll('"', "'")}", clientRequestId "far-${stamp}", runtimeMode "auto", workspaceStrategy type "worktree" with baseRef "main", and as model instanceId "${o.provider}", model "${o.model}", option effort "low".`);
        const { threadId } = (await json(2, ['thread', 'list', '--project', project(2)])).find((t) => t.title === 'far by helper');
        await works(threadId, 1, 2);
        await helperSteer(`${who} steer`, threadId, NEW('steered').replaceAll('"', "'"), environment);
        await until(async () => (await show(threadId, 2)).status === 'completed');
        await helper(`${who} read`, `Call \`t3_thread_read\` with environmentId "${environment}", threadId "${threadId}" and limit 1. Answer with only the last message it shows, instead of the JSON.`);
      })(),
    ]);
  },

  async limits() {
    await Promise.all([
      (async () => {
        const id = await run('asks', { ...fresh, permissions: 'approval-required', brief: 'Run `node tick.mjs 1` and answer with only: DONE.' });
        const t = await until(async () => { const t = await show(await threadOfRun(id)); return t.pendingRequestCount > 0 && t; });
        log('asks', `thread ${t?.status}, ${t?.runtimeMode}, questions ${t?.pendingRequestCount} | run ${(await runState(id)).status}`);
        await cancel('asks', id);
      })(),
      (async () => {
        const id = await run('too long', { ...fresh, timeout: '20 seconds', brief: TICKS });
        const r = await ended(id);
        log('too long', r.status, r.result, '| thread', (await show(r.result.thread.threadId)).status);
      })(),
      (async () => {
        const id = await run('hands in later', { ...fresh, quiet: '10 minutes', brief: `${WOKEN(8).split(' Then do this.')[0]} Then hand in the result PASS with \`t3_submit_output\`. Hand in nothing before.` });
        const r = await ended(id);
        log('hands in later', r?.status, r?.result, '| turns', (await show(await threadOfRun(id))).runCount);
      })(),
      (async () => {
        const id = await run('waits, no quiet', { ...fresh, brief: WOKEN(8) });
        const r = await ended(id);
        const thread = await threadOfRun(id);
        log('waits, no quiet', r.status, r.result.value, '| thread', (await show(thread)).status);
        await works(thread);
        await cancel('waits, no quiet', id);
        if (!(await still('waits, no quiet', thread))) await helperStop('waits, no quiet', thread);
      })(),
    ]);
  },

  async restart(which) {
    const environment = await linked();
    const seven = TICKS.replace('up to 40', 'up to 6');
    const far = { ...fresh, project: project(2), environment };
    const jobs = which === 1 ? [['here', fresh, seven, 1], ['here, cancelled', fresh, TICKS, 1], ['far', far, seven, 2]] : [['far', far, seven, 2], ['far, cancelled', far, TICKS, 2]];
    const all = await Promise.all(jobs.map(async ([who, where, brief, server]) => {
      const id = await run(`${who}, restart ${which}`, { ...where, brief });
      const thread = await threadOfRun(id);
      await works(thread, 2, server);
      return { who, id, thread, server };
    }));
    kill(folder, which);
    log(`server ${which}`, 'killed. t3 workflow show:', await runState(all[0].id).catch((e) => e.message));
    await startServer(folder, which);
    log(`server ${which}`, 'answers again');
    await Promise.all(all.map(async ({ who, id, thread, server }) => {
      if (!who.endsWith('cancelled')) {
        const r = await ended(id, 90);
        const t = await show(thread, server);
        return log(who, r?.status, r?.result, `| turns ${t.runCount}, ticks ${ticks(t)}`);
      }
      await works(thread, 4, server);
      await cancel(who, id);
      if (!(await still(who, thread, server))) await helperStop(`${who}, then helper`, thread, server === 2 ? environment : undefined);
      await still(who, thread, server);
    }));
  },
  'restart-1': () => experiments.restart(1),
  'restart-2': () => experiments.restart(2),

  async 'helper-restart'() {
    const thread = await plain(1, 'helper cut off', TICKS);
    await works(thread, 1);
    const asked = helperStop('helper cut off', thread);
    await wait(2500);
    kill(folder, 1);
    log('server 1', 'killed 2.5 s after the helper was asked');
    await startServer(folder, 1);
    await asked;
    const t = await until(async () => { const t = await show(thread); return t.status !== 'running' && t; }, 40);
    const h = (await json(1, ['thread', 'list', '--project', project(1)])).find((x) => x.title === 'helper: helper cut off');
    log('helper cut off', `40 s at most later: its target ${t?.status ?? 'running'}, the helper ${h.status}`, h.status === 'completed' ? (await show(h.threadId)).last : '');
    if (!t) await helperStop('helper cut off, again', thread);
  },
};

if (!experiments[experiment] || !o.provider || !o.model || !o['helper-model']) {
  console.error('usage: without-a-key-try.mjs <folder> <experiment> --provider P --model M --helper-model M');
  process.exit(1);
}
await experiments[experiment]();
