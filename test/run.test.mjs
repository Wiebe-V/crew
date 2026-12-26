// What the engine does with a plan, as steps (lib/run.mjs): those of every action roles/engine.md names, in order, and
// what follows when one fails. Agents and the crew commands are stand-ins that note what was asked of them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { KIT } from '../lib/briefs.mjs';
import { LimitError } from '../lib/limits.mjs';
import { DEFAULT_CONFIG } from '../lib/model.mjs';
import { afterFailedStart, afterLook, plan } from '../lib/plan.mjs';
import { actionLines, carryOut, carryOutTick, closingSteps, forBoard, loadSteps, stepLines, stepText, stepsOf, tickText, wordsForBoard } from '../lib/run.mjs';
import { CrewError } from '../lib/sh.mjs';

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const model = (name) => ({ provider: 'p', model: name, effort: 'high' });
const models = { worker: model('w'), reviewer: model('r'), manager: null };
const env = { repo: 'acme/tools', models };
const steps = (action) => stepsOf(action, env);

const target = { environmentId: 'env-1', projectId: 'proj-1', providerInstanceId: 'far', model: 'm' };
const away = { host: 'attic-box', target, message: 'Start there.' };

/**
 * Carries an action out. `fails(what, args)` gives the error of a call, or nothing; `says` the answers of the calls on agents
 * and, under `crew`, that of each crew command, which is otherwise that it was done `RESERVED`. Returns every call in order, as words for a crew command and as
 * `[call, arguments]` for one on agents, with what `carryOut` returned.
 */
const RESERVED = '2026-01-01T12:00:00.000Z';
async function carry(action, { fails = () => null, says = {} } = {}) {
  const calls = [];
  const answer = async (what, given, value) => {
    calls.push(what === 'crew' ? given.join(' ') : [what, given]);
    const why = fails(what, given);
    if (why) throw typeof why === 'string' ? new CrewError(why) : why;
    return value;
  };
  const usual = { start: { ref: 'agent-1', thread: 'thread-1' }, look: { state: 'working' }, message: { ref: 'run-2' }, stop: {}, stopStarted: {}, openThread: { thread: 'thread-1' }, questionChat: { thread: 'thread-1' }, ungroup: {}, settle: {}, load: '{"attic-box":null}' };
  const agents = Object.fromEntries(Object.keys(usual).map((name) => [name, (given) => answer(name, given, says[name] ?? usual[name])]));
  const done = await carryOut(Array.isArray(action) ? action : steps(action), {
    agents,
    crew: (args) => answer('crew', args, args.includes('--start') ? 'Read your brief.' : (says.crew ?? JSON.stringify({ at: RESERVED }))),
    wait: (at) => answer('wait', at),
  });
  return { calls, ...done };
}
const on = (call, error) => ({ fails: (what) => (what === call ? error : null) });
const onCrew = (words, error) => ({ fails: (what, args) => (what === 'crew' && args.join(' ').startsWith(words) ? error : null) });
/** The names of the calls, for where only the order matters. */
const names = (calls) => calls.map((c) => (typeof c === 'string' ? c : c[0]));

const at = (m) => ({ providerInstanceId: 'p', model: m, options: { effort: 'high' } });
/** A start of work that was reserved, or with `work` one of a worker, named for that. */
const started = (title, role, m, more = { attempt: RESERVED }) => ['start', { title, role, target: at(m), message: 'Read your brief.', ...more }];

// ---- every action has its steps ---------------------------------------------------------------------------------------

test('every action the role names, and every one the planner gives, has steps', () => {
  const role = readFileSync(`${KIT}/roles/engine.md`, 'utf8');
  const named = [...role.slice(role.indexOf('## Actions'), role.indexOf('## First run')).matchAll(/^### `([\w-]+)`/gm)].map((m) => m[1]);
  const planned = [...readFileSync(`${KIT}/lib/plan.mjs`, 'utf8').matchAll(/\bdo: '([\w-]+)'/g)].map((m) => m[1]);
  assert.ok(named.length >= 16, named.join(' '));
  const base = { issue: 1, title: 't', pr: 2, sha: SHA, refs: [], questions: [{ issue: 3 }], reason: 'r', key: 'k', role: 'worker', ref: 'a', thread: 't', message: 'm', at: 'later' };
  for (const kind of new Set([...named, ...planned])) assert.ok(steps({ ...base, do: kind }).length, kind);
  assert.throws(() => steps({ do: 'dance' }), /nobody knows how to do: dance/);
});

// ---- before the actions --------------------------------------------------------------------------------------------------

test('a plan that wants to know how busy machines are: all are read at once, and the plan is made again with that', async () => {
  const wanted = [{ host: 'attic-box', environmentId: 'env-1' }, { host: 'main machine' }];
  const { calls } = await carry(loadSteps(wanted));
  assert.deepEqual(calls, [['load', { machines: wanted }], 'next --as program --load {"attic-box":null}']);
  assert.deepEqual([loadSteps(undefined), loadSteps([])], [[], []]);
  const text = tickText({ repo: 'a/b', at: '2026-01-01T12:00:00.000Z', p: { loadWanted: wanted, actions: [], heartbeat: 'run', notes: [] }, models });
  assert.match(text, /- crew next --as program\n- read how busy these are: .*attic-box.*\n- crew next --as program --load <what it gave>\n  that plan takes the place of the one below/);
});

test('a start carries when it was reserved, a rework the attempt of the plan, and a look and a stop the thread, where the plan has them', async () => {
  const given = (calls, name) => calls.find((c) => c[0] === name)[1];
  assert.equal(given((await carry({ do: 'start', issue: 12, title: 'x' })).calls, 'start').attempt, RESERVED);
  const rework = { do: 'rework', pr: 40, issue: 12, title: 'x', reason: 'review', thread: 't', attempt: 'a2' };
  assert.equal(given((await carry(rework)).calls, 'message').attempt, 'a2');
  assert.equal(given((await carry(rework, on('message', 'no'))).calls, 'start').attempt, 'a2');
  const check = { do: 'check', role: 'worker', issue: 12, title: 'x', ref: 'r', thread: 't' };
  const { calls } = await carry(check, { says: { look: { state: 'waiting' } } });
  assert.deepEqual([given(calls, 'look'), given(calls, 'stop')], [{ ref: 'r', thread: 't' }, { ref: 'r', thread: 't' }]);
  const stop = await carry({ do: 'stop', issue: 12, title: 'x', refs: ['a', 'b'], threads: [null, 'tb'] });
  assert.deepEqual(stop.calls.slice(0, 2), [['stop', { ref: 'a' }], ['stop', { ref: 'b', thread: 'tb' }]]);
});

// ---- start --------------------------------------------------------------------------------------------------------------

test('start: reserve, brief, start, record', async () => {
  const { calls, failed, again } = await carry({ do: 'start', issue: 12, title: 'Add the field' });
  assert.deepEqual(calls, ['claim 12', 'brief worker 12 --start', started('#12 Add the field', 'implementation', 'w', { work: 'start #12', attempt: RESERVED }), 'claim 12 --ref agent-1 --thread thread-1']);
  assert.deepEqual([failed, again], [[], false]);
});

test('start of a job is the same; a group is named in every command, and a stack in the first claim only', async () => {
  const job = await carry({ do: 'start', issue: 12, title: 'Move it', job: true });
  assert.deepEqual(names(job.calls), ['claim 12', 'brief worker 12 --start', 'start', 'claim 12 --ref agent-1 --thread thread-1']);
  const group = await carry({ do: 'start', issue: 12, title: 'x', also: [13, 14], stackOn: { issue: 9, pr: 40, branch: 'b' } });
  assert.deepEqual(names(group.calls), ['claim 12 --also 13,14 --stack-on 40', 'brief worker 12 --also 13,14 --start', 'start', 'claim 12 --also 13,14 --ref agent-1 --thread thread-1']);
});

test('start without a model of its own leaves the target out', async () => {
  const [, , start] = stepsOf({ do: 'start', issue: 1, title: 't' }, { repo: 'a/b', models: { worker: null } });
  assert.equal('target' in start.with, false);
});

test('start on a host: the message and target of the action, the host on both claims, and no brief', async () => {
  const { calls } = await carry({ do: 'start', issue: 12, title: 'x', ...away });
  assert.deepEqual(calls, [
    'claim 12 --host attic-box',
    ['start', { work: 'start #12', title: '#12 x', role: 'implementation', target, message: 'Start there.', attempt: RESERVED }],
    'claim 12 --host attic-box --ref agent-1 --thread thread-1',
  ]);
});

test('start that fails: the task is released, group and all, and nothing is recorded', async () => {
  const { calls, failed } = await carry({ do: 'start', issue: 12, title: 'x', also: [13] }, on('start', 'no such model'));
  assert.deepEqual(names(calls), ['claim 12 --also 13', 'brief worker 12 --also 13 --start', 'start', 'release 12 --also 13 --reason could not start a worker: no such model']);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].why, 'no such model');
  // Without a message there is no worker either.
  const brief = await carry({ do: 'start', issue: 12, title: 'x' }, onCrew('brief', 'it has no brief'));
  assert.deepEqual(names(brief.calls), ['claim 12', 'brief worker 12 --start', 'release 12 --reason could not start a worker: it has no brief']);
});

test('start that fails on a host: no attempt counted, nothing of its error on the board, the host down, and a new plan', async () => {
  const { calls, again } = await carry({ do: 'start', issue: 12, title: 'x', ...away }, on('start', 'attic-box refused'));
  assert.deepEqual(names(calls).slice(2), ['release 12 --reason could not start an agent --no-worker', 'host down attic-box --reason an agent could not be started: attic-box refused']);
  assert.equal(again, true);
  // The host is marked down also when the release fails.
  const both = await carry({ do: 'start', issue: 12, title: 'x', ...away }, { fails: (what, a) => what === 'start' || a[0] === 'release' ? 'no' : null });
  assert.match(names(both.calls).at(-1), /^host down attic-box /);
});

test('a reservation that fails or is refused ends the action, and frees nothing', async () => {
  for (const action of [{ do: 'start', issue: 12, title: 'x' }, { do: 'review', pr: 40, issue: 12, title: 'x' }, { do: 'after-merge', sha: SHA }, { do: 'round' }, { do: 'ask-owner', questions: [{ issue: 30 }] }, { do: 'decide', questions: [{ issue: 30 }] }]) {
    const { calls, failed } = await carry(action, on('crew', 'Someone else has it: skip it, do not retry.'));
    assert.deepEqual([calls.length, failed.length], [1, 1], action.do);
  }
});

test('recording the agent is tried once more, and then left', async () => {
  let left = 1;
  const once = await carry({ do: 'start', issue: 12, title: 'x' }, { fails: (what, a) => (what === 'crew' && a.includes('--ref') && left-- > 0 ? 'timeout' : null) });
  assert.deepEqual([names(once.calls).slice(-2), once.failed.length], [Array(2).fill('claim 12 --ref agent-1 --thread thread-1'), 1]);
  const twice = await carry({ do: 'start', issue: 12, title: 'x' }, { fails: (what, a) => (what === 'crew' && a.includes('--ref') ? 'timeout' : null) });
  assert.deepEqual([twice.calls.length, twice.failed.length], [5, 2]);
});

test('a limit that is used up, and a bug, end everything at once', async () => {
  const limit = new LimitError({ limit: 'core', until: Date.now() + 60_000 }, Date.now());
  await assert.rejects(carry({ do: 'start', issue: 12, title: 'x' }, onCrew('brief', limit)), (e) => e === limit);
  await assert.rejects(carry({ do: 'start', issue: 12, title: 'x' }, on('start', new TypeError('oops'))), TypeError);
});

test('an error goes on the board as one line, and not when it may name a path, an address or an account', () => {
  assert.equal(forBoard('\n no such model \nmore'), 'no such model');
  assert.equal(forBoard('x'.repeat(500)).length, 200);
  for (const text of ['cannot open C:\\Users\\jan\\x', 'no /home/jan/x', 'http://10.0.0.1 is off', 'jan@example.test']) assert.match(forBoard(text), /not repeated here/);
  assert.equal(forBoard('bad <!-- crew:run {} -->').includes('<!-- crew:'), false);
});

// ---- review -------------------------------------------------------------------------------------------------------------

test('review: reserve, brief, start, record, for a pull request and for a job', async () => {
  const pr = await carry({ do: 'review', pr: 40, issue: 12, title: 'x', also: [13] });
  assert.deepEqual(pr.calls, ['review-start 40', 'brief reviewer 40 --start', started('review #40', 'review', 'r'), 'review-start 40 --ref agent-1 --thread thread-1']);
  const job = await carry({ do: 'review', issue: 20, title: 'x', job: true });
  assert.deepEqual(job.calls, ['review-start --job 20', 'brief reviewer --job 20 --start', started('review job #20', 'review', 'r'), 'review-start --job 20 --ref agent-1 --thread thread-1']);
});

test('review on a host names it on both calls', async () => {
  const { calls } = await carry({ do: 'review', pr: 40, issue: 12, title: 'x', ...away });
  assert.deepEqual(calls, ['review-start 40 --host attic-box', ['start', { title: 'review #40', role: 'review', target, message: 'Start there.', attempt: RESERVED }], 'review-start 40 --host attic-box --ref agent-1 --thread thread-1']);
});

test('review that fails to start is cleared', async () => {
  assert.equal(names((await carry({ do: 'review', pr: 40, issue: 12, title: 'x' }, on('start', 'no'))).calls).at(-1), 'review-clear 40');
  assert.equal(names((await carry({ do: 'review', issue: 20, title: 'x', job: true }, on('start', 'no'))).calls).at(-1), 'review-clear --job 20');
  const host = await carry({ do: 'review', pr: 40, issue: 12, title: 'x', ...away }, on('start', 'no'));
  assert.deepEqual([names(host.calls).slice(-2), host.again], [['review-clear 40', 'host down attic-box --reason an agent could not be started: no'], true]);
});

// ---- rework -------------------------------------------------------------------------------------------------------------

const rework = { do: 'rework', pr: 40, issue: 12, title: 'x', reason: 'checks' };

test('rework goes to the thread that wrote the change', async () => {
  const { calls } = await carry({ ...rework, also: [13], thread: 'thread-9' });
  assert.deepEqual(calls, ['brief rework 40 --reason checks --start', ['message', { threadId: 'thread-9', message: 'Read your brief.' }], 'claim 12 --also 13 --rework --reason checks --ref run-2 --thread thread-9']);
  const job = await carry({ do: 'rework', issue: 20, title: 'x', job: true, reason: 'review', thread: 'thread-9' });
  assert.deepEqual(names(job.calls), ['brief rework --job 20 --start', 'message', 'claim 20 --rework --reason review --ref run-2 --thread thread-9']);
});

test('rework without a thread, marked fresh, or whose message does not arrive starts a new worker', async () => {
  const anew = ['brief rework 40 --reason checks --start', started('#12 x', 'implementation', 'w', { work: 'rework #12' }), 'claim 12 --rework --reason checks --ref agent-1 --thread thread-1'];
  assert.deepEqual((await carry({ ...rework, thread: null })).calls, anew);
  assert.deepEqual((await carry({ ...rework, thread: 'thread-9', fresh: true })).calls, anew);
  const lost = await carry({ ...rework, thread: 'thread-9' }, on('message', 'no such thread'));
  assert.deepEqual(names(lost.calls), [anew[0], 'message', 'start', anew[2]]);
});

test('rework that fails to start has no reservation to free', async () => {
  const { calls, failed } = await carry({ ...rework, thread: null }, on('start', 'no'));
  assert.deepEqual([names(calls), failed.length], [['brief rework 40 --reason checks --start', 'start'], 1]);
});

test('rework on a host: a message to its thread there, a new worker without one, and the host down when either fails', async () => {
  const there = { ...rework, host: 'attic-box', message: 'Rework there.' };
  const send = { ...there, thread: 'thread-9', environmentId: 'env-1' };
  assert.deepEqual((await carry(send)).calls, [['message', { threadId: 'thread-9', message: 'Rework there.', environmentId: 'env-1' }], 'claim 12 --rework --reason checks --host attic-box --ref run-2 --thread thread-9']);
  const start = { ...there, thread: null, target };
  assert.deepEqual(names((await carry(start)).calls), ['start', 'claim 12 --rework --reason checks --host attic-box --ref agent-1 --thread thread-1']);
  for (const [action, call, why] of [[send, 'message', 'a message could not be sent'], [start, 'start', 'an agent could not be started']]) {
    const r = await carry(action, on(call, 'no answer'));
    assert.deepEqual([names(r.calls).slice(-2), r.again], [[call, `host down attic-box --reason ${why}: no answer`], true]);
  }
});

// ---- the after-merge steps ------------------------------------------------------------------------------------------------

test('after-merge: reserve, brief, start, record; a failed start is recorded as blocked and noted', async () => {
  const { calls } = await carry({ do: 'after-merge', sha: SHA, retry: 1 });
  assert.deepEqual(calls, [`after-merge start --sha ${SHA}`, `brief after-merge --sha ${SHA} --start`, started('after merge abcdef0', 'general', 'w'), `after-merge start --sha ${SHA} --ref agent-1 --thread thread-1`]);
  const failed = await carry({ do: 'after-merge', sha: SHA }, on('start', 'no room'));
  assert.deepEqual(names(failed.calls).slice(-2), [`after-merge done --sha ${SHA} --result blocked --note could not start an agent: no room`, `flag playbook --note Could not start an agent for the after-merge steps of ${SHA}: no room`]);
});

// ---- threads: questions, decisions, rounds --------------------------------------------------------------------------------

test('ask-owner: reserve, brief, put in the chat, ungroup, record; the questions are handed back when that fails', async () => {
  const action = { do: 'ask-owner', questions: [{ issue: 30, title: 'a' }, { issue: 31, title: 'b' }] };
  assert.deepEqual((await carry(action)).calls, ['asked 30 31', 'brief inbox --start', ['questionChat', { title: 'Questions for you · tools', message: 'Read your brief.' }], ['ungroup', { threadId: 'thread-1' }], 'asked 30 31 --thread thread-1']);
  assert.deepEqual(names((await carry(action, on('questionChat', 'no'))).calls), ['asked 30 31', 'brief inbox --start', 'questionChat', 'asked --clear 30 31']);
  // Those shown before are listed there again, and recorded as in that chat.
  const more = await carry({ ...action, chats: ['t9'], also: [28, 29] });
  assert.deepEqual([more.calls[2][1].chats, more.calls.at(-1)], [['t9'], 'asked 30 31 --thread thread-1 --also 28,29']);
  // A model of its own, when the settings have one for these chats.
  const own = stepsOf(action, { ...env, models: { ...models, questions: { provider: 'q', model: 'm', effort: 'low' } } }).find((s) => s.agent === 'questionChat');
  assert.deepEqual(own.with.modelSelection, { instanceId: 'q', model: 'm', options: { effort: 'low' } });
  // One that stays in its group is asked all the same.
  assert.equal(names((await carry(action, on('ungroup', 'no'))).calls).at(-1), 'asked 30 31 --thread thread-1');
});

test('decide: the same, by the manager\'s model; a failed start leaves the reservation to lapse', async () => {
  const action = { do: 'decide', questions: [{ issue: 30, title: 'a' }] };
  const modelSelection = { instanceId: 'p', model: 'w', options: { effort: 'high' } };
  assert.deepEqual((await carry(action)).calls, ['decide start 30', 'brief decide 30 --start', ['openThread', { title: 'Deciding for you · tools', modelSelection, message: 'Read your brief.' }], ['ungroup', { threadId: 'thread-1' }], 'decide start 30 --thread thread-1']);
  const failed = await carry(action, on('openThread', 'no'));
  assert.deepEqual([names(failed.calls), failed.failed.length], [['decide start 30', 'brief decide 30 --start', 'openThread'], 1]);
  const own = stepsOf(action, { ...env, models: { ...models, manager: { provider: 'q', model: 'm' } } }).find((s) => s.agent === 'openThread');
  assert.deepEqual(own.with.modelSelection, { instanceId: 'q', model: 'm' });
});

test('round: reserve, brief, open, ungroup, record; a failed start is noted and its reservation left to lapse', async () => {
  const action = { do: 'round', drafts: 1, blocked: 0, why: 'x' };
  assert.deepEqual(names((await carry(action)).calls), ['round start', 'brief round --start', 'openThread', 'ungroup', 'round start --thread thread-1']);
  assert.deepEqual(names((await carry(action, on('openThread', 'no room'))).calls).slice(-2), ['openThread', 'flag playbook --note Could not start a manager round: no room']);
  assert.equal(names((await carry(action, onCrew('brief', 'no brief'))).calls).at(-1), 'flag playbook --note Could not start a manager round: no brief');
});

test('round on a host: opened there, told to wake us, and nothing of an error there on the board', async () => {
  const launch = { environmentId: 'env-1', projectId: 'proj-1' };
  const action = { do: 'round', host: 'attic-box', launch, message: 'Round there.' };
  assert.deepEqual((await carry(action)).calls, [
    'round start --host attic-box',
    ['openThread', { title: 'Manager round · tools', ...launch, notifyOnCompletion: true, message: 'Round there.' }],
    ['ungroup', { threadId: 'thread-1', environmentId: 'env-1' }],
    'round start --host attic-box --thread thread-1',
  ]);
  const failed = await carry(action, on('openThread', 'attic-box is off'));
  assert.deepEqual([names(failed.calls).slice(-2), failed.again], [['flag playbook --note Could not start a manager round: could not start an agent', 'host down attic-box --reason an agent could not be started: attic-box is off'], true]);
});

test('a reservation that is there already is not made again: its agent is found or started, and recorded', async () => {
  const reserved = '2026-01-01T11:00:00.000Z';
  const start = await carry({ do: 'start', issue: 12, title: 'x', also: [13], reserved });
  assert.deepEqual(start.calls, ['brief worker 12 --also 13 --start', started('#12 x', 'implementation', 'w', { work: 'start #12', attempt: reserved }), 'claim 12 --also 13 --ref agent-1 --thread thread-1']);
  assert.deepEqual(names((await carry({ do: 'review', pr: 40, issue: 12, title: 'x', reserved })).calls), ['brief reviewer 40 --start', 'start', 'review-start 40 --ref agent-1 --thread thread-1']);
  assert.deepEqual(names((await carry({ do: 'after-merge', sha: SHA, reserved })).calls)[0], `brief after-merge --sha ${SHA} --start`);
  // A thread has no key to be found by, so it is reserved anew and the call gets what it takes to look for it.
  const { calls } = await carry({ do: 'decide', questions: [{ issue: 30 }], lapsed: [reserved], known: ['t1'] });
  assert.deepEqual([calls[0], calls[2][1]], ['decide start 30', { title: 'Deciding for you · tools', modelSelection: { instanceId: 'p', model: 'w', options: { effort: 'high' } }, message: 'Read your brief.', lapsed: [reserved], known: ['t1'] }]);
});

// ---- actions that start nothing -----------------------------------------------------------------------------------------

test('stop: every agent, then the task is put back; not while one could not be stopped', async () => {
  const action = { do: 'stop', issue: 12, title: 'x', also: [13], refs: ['a', 'b'], host: 'attic-box', environmentId: 'env-1' };
  assert.deepEqual((await carry(action)).calls, [['stop', { ref: 'a' }], ['stop', { ref: 'b' }], 'stopped 12 --also 13']);
  assert.deepEqual((await carry({ do: 'stop', issue: 20, job: true, refs: [] })).calls, ['stopped 20']);
  assert.deepEqual(names((await carry(action, on('stop', 'no answer'))).calls), ['stop']);
  // One that no agent was recorded for is looked for by what its start was given, and not put back without an answer.
  const unrecorded = [{ role: 'worker', reserved: RESERVED }, { role: 'reviewer', reserved: RESERVED }];
  const looked = { ...action, refs: [], pr: 40, unrecorded };
  assert.deepEqual((await carry(looked)).calls, [['stopStarted', { work: 'start #12', attempt: RESERVED }], ['stopStarted', { title: 'review #40', attempt: RESERVED }], 'stopped 12 --also 13']);
  assert.deepEqual((await carry({ ...looked, pr: null, unrecorded: [{ ...unrecorded[1], job: true }] })).calls[0], ['stopStarted', { title: 'review job #12', attempt: RESERVED }]);
  assert.deepEqual(names((await carry(looked, on('stopStarted', 'no answer'))).calls), ['stopStarted']);
});

test('steer: send, then say so; a message that did not arrive is sent again by a later plan', async () => {
  const action = { do: 'steer', issue: 12, title: 'x', thread: 'thread-9', message: 'Blue.' };
  assert.deepEqual((await carry(action)).calls, [['message', { threadId: 'thread-9', message: 'Blue.' }], 'steered 12']);
  const there = { ...action, host: 'attic-box', environmentId: 'env-1' };
  assert.deepEqual((await carry(there)).calls[0], ['message', { threadId: 'thread-9', message: 'Blue.', environmentId: 'env-1' }]);
  // No machine is marked down for it.
  assert.deepEqual(names((await carry(there, on('message', 'no answer'))).calls), ['message']);
});

test('merge asks for a new plan only when it merged; close does not', async () => {
  const merge = { do: 'merge', pr: 40, issue: 12, title: 'x', also: [13] };
  const yes = await carry(merge, { says: { crew: '{"merged":true}' } });
  const no = await carry(merge, { says: { crew: '{"merged":false}' } });
  assert.deepEqual([yes.calls, yes.again, no.again], [['merge 40'], true, false]);
  const close = await carry({ do: 'close', issue: 20, title: 'x', job: true });
  assert.deepEqual([close.calls, close.again], [['close 20'], false]);
});

test('update-branch is one command, for the commit the plan saw, and asks for no new plan', async () => {
  const done = await carry({ do: 'update-branch', pr: 40, issue: 12, title: 'x', sha: SHA });
  assert.deepEqual([done.calls, done.again], [[`update-branch 40 --sha ${SHA}`], false]);
  // The same for a finished pull request that is only behind: no agent is started or told anything.
  const behind = await carry({ do: 'update-branch', pr: 40, issue: 12, title: 'x', sha: SHA, reason: 'outdated', detail: 'main has since changed files it changes too: a.js.' });
  assert.deepEqual([behind.calls, behind.again], [[`update-branch 40 --sha ${SHA}`], false]);
});

test('fix-main, chore and release are one command each', async () => {
  assert.deepEqual((await carry({ do: 'fix-main', sha: SHA, note: 'x' })).calls, [`fix-main --sha ${SHA}`]);
  // Once the line is open, what it held back can start in the same tick.
  const open = { do: 'open-line', sha: SHA, checks: ['CI'], owed: 'x' };
  for (const opened of [true, false]) {
    const r = await carry(open, { says: { crew: JSON.stringify({ opened }) } });
    assert.deepEqual([r.calls, r.again], [[`after-merge open --sha ${SHA}`], opened]);
  }
  assert.deepEqual((await carry({ do: 'chore', key: 'weekly', title: 'x' })).calls, ['chore weekly']);
  assert.deepEqual((await carry({ do: 'release', issue: 12, also: [13], reason: 'It was reserved.', noWorker: true })).calls, ['release 12 --also 13 --reason It was reserved. --no-worker']);
  assert.deepEqual((await carry({ do: 'release', issue: 20, job: true, reason: 'No report.' })).calls, ['release 20 --reason No report.']);
});

test('escalate is one command without any writing, after which the engine plans again for the round', async () => {
  const group = await carry({ do: 'escalate', issue: 12, also: [13], title: 'x', reason: 'Twice.' });
  assert.deepEqual(group.calls, ['escalate 12 --also 13 --reason Twice.']);
  assert.equal(group.again, true);
  // With manager rounds off, crew files the question itself.
  assert.deepEqual((await carry({ do: 'escalate', issue: 20, job: true, title: 'x', reason: 'Twice.', question: true })).calls, ['escalate 20 --reason Twice. --question']);
});

test('come-back only waits, and the tick ends there', async () => {
  const action = { do: 'come-back', at: '2026-01-01T12:00:30.000Z', limit: 'core', key: 'k', why: 'x' };
  assert.deepEqual((await carry(action)).calls, [['wait', action.at]]);
  assert.deepEqual(closingSteps({ actions: [action] }), []);
  assert.deepEqual(closingSteps({ actions: [] }).map(stepText), ['crew cleanup --due']);
  assert.deepEqual(closingSteps({ actions: [], cleanup: false }), []);
  // Its worktrees are its own to clear, but the threads of its agents still leave the sidebar.
  assert.deepEqual(closingSteps({ actions: [], cleanup: false, atWork: [{ thread: 't1' }] }).map((x) => [x.agent, x.with]), [['settle', { atWork: ['t1'] }]]);
});

// ---- a whole tick ---------------------------------------------------------------------------------------------------------

/** Does a tick over these plans, one after another. Returns what it gave, the crew commands it ran and what it said. */
async function ticking(plans, { fails = () => null, stop, agents = {}, places = {} } = {}) {
  const commands = [];
  const said = [];
  const given = [];
  const doing = {
    crew: async (args) => {
      commands.push(args.join(' '));
      const e = fails(args.join(' '));
      if (e) throw typeof e === 'string' ? new CrewError(e) : e;
      return '{"merged":true}';
    },
    agents: { settle: async () => ({}), ...agents },
  };
  const result = await carryOutTick({ plan: async (_, ended) => (given.push([...ended]), { models, notes: [], ...plans.shift() }), repo: 'acme/tools', doing, stop, say: async (lines) => void said.push(lines), ...places });
  return { ...result, commands, said, given };
}
const chore = (key) => ({ do: 'chore', key });
const merging = { do: 'merge', pr: 40, issue: 12, title: 'x' };

test('a tick does every action past one that fails, plans again after a merge, and ends with the cleanup', async () => {
  const r = await ticking([{ actions: [chore('a'), merging, chore('b')], notes: ['n'] }, { actions: [{ do: 'check', issue: 9, title: 'far', host: null }] }], { fails: (c) => (c === 'chore a' ? 'no such chore' : null) });
  assert.deepEqual(r.commands, ['chore a', 'merge 40', 'chore b', 'cleanup --due']);
  assert.deepEqual([r.until, r.stopped, r.notes], [null, null, ['n']]);
  assert.deepEqual(actionLines(r.done), ['FAILED: chore a: crew chore a: no such chore', 'done: merge #40 x', 'done: chore b', "left alone: check #9 far: its agent is on a machine that this one's settings (machine.hosts) do not name"]);
});

test('a tick of a project crew does not clean up after ends without the cleanup, also after a merge, and its dry run says none', async () => {
  const r = await ticking([{ actions: [merging], cleanup: false }, { actions: [chore('b')], cleanup: false }]);
  assert.deepEqual([r.commands, r.done.length], [['merge 40', 'chore b'], 2]);
  const text = (more) => tickText({ repo: 'a/b', at: '2026-01-01T12:00:00.000Z', p: { actions: [], heartbeat: 'pause', notes: [], ...more }, models });
  assert.equal(text({ cleanup: false }), text({}).replace('- crew cleanup --due\n', ''));
  assert.match(text({ cleanup: false }), /end of the tick\n- set the heartbeat to pause/);
});

test('a tick reads how busy the machines are that a plan asks for, each once however often it plans, and goes by the plan after that', async () => {
  const [box, main, other] = [{ host: 'attic-box', environmentId: 'env-1' }, { host: 'main machine' }, { host: 'other', environmentId: 'env-2' }];
  const plans = [{ loadWanted: [box, main], actions: [chore('never')] }, { loadWanted: [box, other], actions: [chore('nor this')] }, { loadWanted: [other], actions: [merging] }, { loadWanted: [box], actions: [chore('b')] }];
  const [read, planned, commands] = [[], [], []];
  const doing = { crew: async (args) => (commands.push(args.join(' ')), '{"merged":true}'), agents: { load: async ({ machines }) => (read.push(machines.map((m) => m.host)), `load ${read.length}`) } };
  await carryOutTick({ plan: async (loads) => (planned.push(loads), { models, notes: [], ...plans.shift() }), repo: 'acme/tools', doing });
  assert.deepEqual(read, [['attic-box', 'main machine'], ['other']]);
  assert.deepEqual(planned, [undefined, 'load 1', 'load 2', undefined]);
  assert.deepEqual(commands, ['merge 40', 'chore b', 'cleanup --due']);
});

test('an agent on another machine is looked at and stopped there, each of a stop on its own machine', async () => {
  const there = { ref: 'agent-9', thread: 't9', environmentId: 'env-1' };
  const { calls } = await carry({ do: 'check', role: 'worker', issue: 12, title: 'x', host: 'attic-box', ...there }, { says: { look: { state: 'waiting' } } });
  assert.deepEqual(calls.slice(0, 2), [['look', there], ['stop', there]]);
  const stop = await carry({ do: 'stop', issue: 12, title: 'x', refs: ['a', 'b'], threads: ['ta', 'tb'], environmentIds: [null, 'env-1'], host: 'attic-box', environmentId: 'env-1' });
  assert.deepEqual(stop.calls, [['stop', { ref: 'a', thread: 'ta' }], ['stop', { ref: 'b', thread: 'tb', environmentId: 'env-1' }], 'stopped 12']);
});

test('a rework whose agent an earlier tick started on another machine than the plan has now is recorded where it is', async () => {
  const record = async (action, elsewhere) => names((await carry({ do: 'rework', pr: 40, issue: 12, title: 'x', reason: 'checks', ...action }, { says: { start: { ref: 'r', thread: 't', ...elsewhere } } })).calls).at(-1);
  const line = (host) => `claim 12 --rework --reason checks${host} --ref r --thread t`;
  assert.equal(await record({}, { elsewhere: 'attic-box' }), line(' --host attic-box'));
  assert.equal(await record(away, { elsewhere: null }), line(''));
  assert.equal(await record(away, { elsewhere: 'other' }), line(' --host other'));
  assert.equal(await record(away, {}), line(' --host attic-box'));
});

test('whoever listens knows after each action what was done, and which one a tick was cut off in', async () => {
  const { said } = await ticking([{ actions: [chore('a'), chore('b')] }]);
  assert.deepEqual(said.slice(0, 4), [
    ['FAILED: chore a: the tick was cut off in the middle of this'],
    ['done: chore a'],
    ['done: chore a', 'FAILED: chore b: the tick was cut off in the middle of this'],
    ['done: chore a', 'done: chore b'],
  ]);
});

/** Something to wait for, and what ends the wait. */
const held = () => {
  let end;
  return { until: new Promise((resolve) => (end = resolve)), end: () => end() };
};
const start = (issue) => ({ do: 'start', issue, title: 'x' });

test('while one action waits for an agent the next begins, and their crew commands stay one after another, in the order of the plan', async () => {
  const slow = held();
  let atOnce = 0;
  const commands = [];
  const doing = {
    crew: async (args) => {
      assert.equal((atOnce += 1), 1, 'two crew commands at once');
      await new Promise((resolve) => setImmediate(resolve));
      atOnce -= 1;
      commands.push(args.slice(0, 2).join(' '));
      return JSON.stringify({ at: RESERVED, merged: false });
    },
    agents: {
      settle: async () => ({}),
      stop: async () => (await slow.until, {}),
      // The helper that stops #9 ends only once the last of the others has started.
      start: async ({ title }) => (title.startsWith('#14') && slow.end(), { ref: `r${title}`, thread: 't' }),
    },
  };
  const plans = [[{ do: 'stop', issue: 9, title: 'x', refs: ['r'] }, merging, start(13), start(14)]];
  const plan = async () => ({ models, notes: [], actions: plans.shift() ?? [] });
  const { done } = await carryOutTick({ plan, repo: 'acme/tools', doing });
  assert.deepEqual(actionLines(done), ['done: stop #9 x', 'done: merge #40 x', 'done: start #13 x', 'done: start #14 x']);
  assert.deepEqual(commands.filter((c) => c === 'claim 13' || c === 'claim 14'), ['claim 13', 'claim 14', 'claim 13', 'claim 14']);
  assert.ok(commands.indexOf('stopped 9') > commands.indexOf('claim 14'), commands.join(', '));
});

test('the place of a stopped agent is used in the same tick, and never before that agent is gone', async () => {
  const at = '2026-01-01T12:00:00.000Z';
  const early = '2026-01-01T11:55:00.000Z';
  let [working, most] = [1, 1];
  const issue = (number, state) => ({ number, title: 'x', kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: early, createdAt: early });
  const review = { number: 10, issue: 1, issues: [1], title: 'x', sha: SHA, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: { state: 'PENDING', at: early }, reviewRuns: [{ role: 'reviewer', ref: 'r', sha: SHA, at: early }], verdicts: [] };
  const board = { issues: [issue(1, 'in-review'), issue(2, 'ready')], prs: [review], requests: { 1: { cancel: [{ at: early, draft: true }], stopped: [], steer: [], steered: [] } } };
  const commands = [];
  const doing = {
    crew: async (args) => {
      commands.push(args.slice(0, 2).join(' '));
      if (args[0] === 'stopped') Object.assign(board, { issues: [issue(1, 'draft'), board.issues[1]], prs: [], requests: {} });
      if (args[0] === 'claim') board.issues[1] = issue(2, 'in-progress');
      return JSON.stringify({ at: RESERVED });
    },
    agents: {
      settle: async () => ({}),
      look: async () => ({ state: 'working' }),
      stop: async () => (await new Promise((resolve) => setTimeout(resolve, 30)), (working -= 1), {}),
      start: async () => ((most = Math.max(most, (working += 1))), { ref: 'w', thread: 't' }),
    },
  };
  const planned = async () => ({ models, ...plan({ repo: 'acme/tools', now: at, deps: {}, runs: {}, releases: {}, asks: {}, playbook: null, afterMerge: null, machine: { maxAgents: 1 }, ...board }, { ...DEFAULT_CONFIG, managerRounds: false }) });
  const { done } = await carryOutTick({ plan: planned, repo: 'acme/tools', doing });
  assert.deepEqual(actionLines(done), ['done: stop #10 x', 'done: start #2 x']);
  assert.deepEqual([most, working], [1, 1]);
  assert.ok(commands.indexOf('claim 2') > commands.indexOf('stopped 1'), commands.join(', '));
});

test('a stop leads to a new plan only when it stopped an agent', async () => {
  const stop = async (more) => (await carry({ do: 'stop', issue: 12, title: 'x', refs: [], ...more })).again;
  assert.deepEqual([await stop({ refs: ['r'] }), await stop({ unrecorded: [{ role: 'worker', reserved: RESERVED }] }), await stop({})], [true, true, false]);
});

test('when it cannot be told whether more may begin, those under way still end before the tick does', async () => {
  let ended = false;
  let asked = 0;
  const agents = { stop: async () => (await new Promise((resolve) => setTimeout(resolve, 20)), (ended = true), {}) };
  await assert.rejects(ticking([{ actions: [{ do: 'stop', issue: 9, title: 'x', refs: ['r'] }, chore('a')] }], { agents, stop: () => { if ((asked += 1) > 1) throw new Error('unreadable'); return null; } }), /unreadable/);
  assert.equal(ended, true);
});

test('two actions about one task stay one after the other', async () => {
  const calls = [];
  const agents = {
    message: async () => (calls.push('message'), await new Promise((resolve) => setTimeout(resolve, 20)), calls.push('sent'), { ref: 'r' }),
    look: async () => (calls.push('look'), { state: 'working' }),
  };
  await ticking([{ actions: [{ do: 'steer', issue: 12, title: 'x', thread: 't', message: 'm' }, { do: 'check', role: 'worker', issue: 12, title: 'x', ref: 'r', thread: 't' }] }], { agents });
  assert.deepEqual(calls, ['message', 'sent', 'look']);
});

test('a limit that one action meets lets those under way end, and nothing more begins', async () => {
  const until = Date.parse('2026-01-01T13:00:00.000Z');
  let ended = false;
  const agents = { stop: async () => (await new Promise((resolve) => setTimeout(resolve, 20)), (ended = true), {}) };
  const r = await ticking([{ actions: [{ do: 'stop', issue: 9, title: 'x', refs: ['r'] }, chore('a'), chore('b')] }], { agents, fails: (c) => (c === 'chore a' ? new LimitError({ limit: 'core', until }, until - 1000) : null) });
  assert.deepEqual([ended, r.commands, r.until], [true, ['chore a', 'stopped 9'], '2026-01-01T13:00:00.000Z']);
});

test('a place is used when its action begins, and given back when no agent started and what was reserved is free again', async () => {
  const placesOf = async (actions, options = {}) => {
    const [used, back] = [[], []];
    const places = { usePlace: (key) => (used.push(key), { key }), giveBackPlace: ({ key }) => void back.push(key) };
    await ticking([{ actions }], { places, ...options, agents: { start: async ({ title }) => { if (title.includes('12')) throw new CrewError('no'); return { ref: 'r', thread: 't' }; }, openThread: async () => { throw new CrewError('no'); }, ungroup: async () => ({}), ...options.agents } });
    return [used, back];
  };
  const reserved = { fails: () => null };
  assert.deepEqual(await placesOf([{ ...start(12), reserved: RESERVED }, { ...start(13), reserved: RESERVED }, chore('a')], reserved), [['worker:12', 'worker:13'], ['worker:12']]);
  // Not freed on the board: the next plan sees who has it.
  assert.deepEqual(await placesOf([{ ...start(12), reserved: RESERVED }], { fails: (c) => (c.startsWith('release') ? 'GitHub is away' : null) }), [['worker:12'], []]);
  // Its reservation stays until it lapses.
  assert.deepEqual((await placesOf([{ do: 'round' }]))[1], []);
  // Those of actions that never began are left for whoever ends the tick.
  let asked = 0;
  assert.deepEqual(await placesOf([{ ...start(13), reserved: RESERVED }, { ...start(14), reserved: RESERVED }], { stop: () => ((asked += 1) > 1 ? 'It took long.' : null) }), [['worker:13'], []]);
});

test('a tick that is to stop begins nothing more, the cleanup included, and says why', async () => {
  let asked = 0;
  const r = await ticking([{ actions: [chore('a'), chore('b')] }], { stop: () => ((asked += 1) > 1 ? 'It took long.' : null) });
  assert.deepEqual([r.commands, r.stopped, r.notes], [['chore a'], 'It took long.', ['It took long.']]);
});

test('a limit of GitHub\'s ends a tick with the time it resets: in the middle of an action, or as the plan itself', async () => {
  const until = Date.parse('2026-01-01T13:00:00.000Z');
  const r = await ticking([{ actions: [chore('a'), chore('b')] }], { fails: () => new LimitError({ limit: 'core', until }, until - 1000) });
  assert.deepEqual([r.commands, r.until], [['chore a'], '2026-01-01T13:00:00.000Z']);
  assert.match(actionLines(r.done)[0], /^left alone: chore a: not finished: /);
  const waits = await ticking([{ actions: [{ do: 'come-back', at: 'then', why: 'x' }] }]);
  assert.equal(waits.until, 'then');
});

// ---- check --------------------------------------------------------------------------------------------------------------

const worker = { do: 'check', role: 'worker', issue: 12, title: 'x', also: [13], ref: 'agent-9' };
const reviewer = { do: 'check', role: 'reviewer', pr: 40, issue: 12, title: 'x', ref: 'agent-9' };
const jobReviewer = { do: 'check', role: 'reviewer', issue: 20, title: 'x', job: true, ref: 'agent-9' };
const steward = { do: 'check', role: 'after-merge', sha: SHA, ref: 'agent-9' };
const looking = async (action, state) => names((await carry(action, { says: { look: { state } } })).calls);

test('check on one that works: a worker\'s clock starts again, the others are left', async () => {
  assert.deepEqual((await carry(worker)).calls, [['look', { ref: 'agent-9' }], 'claim 12 --also 13 --ref agent-9']);
  for (const action of [reviewer, jobReviewer, steward]) assert.deepEqual(await looking(action, 'working'), ['look']);
});

test('check on one that ended, or was never recorded: what it held is put back, and its place can be used at once', async () => {
  const back = [
    [worker, ['release 12 --also 13 --reason the worker stopped without a pull request']],
    [reviewer, ['review-clear 40']],
    [jobReviewer, ['review-clear --job 20']],
    [steward, [`after-merge done --sha ${SHA} --result blocked --note the agent stopped`, `flag playbook --note The after-merge agent for ${SHA} stopped without reporting; its steps may be half done.`]],
  ];
  for (const [action, then] of back) {
    // Seen by the look of the check itself: it is read at the end of the tick, for what it said.
    assert.deepEqual(await looking(action, 'ended'), ['look']);
    const ended = await carry({ ...action, ended: { reason: null } });
    assert.deepEqual([ended.calls, ended.again], [then, true]);
    assert.deepEqual((await carry({ ...action, ref: null })).calls, then);
  }
});

test('check on a worker that ended as blocked: the task is blocked with its words, or its pull request waits', async () => {
  const reason = 'The brief contradicts rule 3, see docs/rules.md.';
  const job = await carry({ ...worker, also: undefined, job: true, ended: { reason } });
  assert.deepEqual([job.calls, job.again], [[`release 12 --block --reason ${reason}`], true]);
  assert.deepEqual((await carry({ ...worker, ended: { reason } })).calls, [`release 12 --also 13 --block --reason ${reason}`]);
  const waits = { ...worker, pr: 40, ended: { reason: 'the audit fails on main, #45 mends it', on: [45] } };
  assert.deepEqual((await carry(waits)).calls, ['wait 12 --on 45 --reason the audit fails on main, #45 mends it']);
  assert.deepEqual((await carry({ ...waits, ended: { reason: 'nothing to do here', on: [] } })).calls, ['wait 12 --reason nothing to do here']);
  // A reason that may not be sent does not keep the task in its place. Any other failure is left to the next tick.
  const hidden = await carry({ ...worker, ended: { reason: 'as in the other project' } }, { fails: (what, a) => (a.join(' ').includes('other project') ? "Not sent. The text contains something on this machine's list of private terms" : null) });
  assert.deepEqual([hidden.calls.length, hidden.again], [2, true]);
  assert.match(hidden.calls[1], /^release 12 --also 13 --block --reason the worker ended as blocked, and its reason holds a private term/);
  assert.equal((await carry(waits, on('crew', 'no answer'))).calls.length, 1);
});

test('a worker\'s words go on the board without paths of its machine and without markers', () => {
  assert.equal(wordsForBoard('cannot open C:\\Users\\jan\\x.txt or /home/jan/y; see docs/a.md, https://example.test/home/b and #4'), 'cannot open (a path) or (a path) see docs/a.md, https://example.test/home/b and #4');
  assert.equal(wordsForBoard('two\nlines <!-- crew:run {} -->').includes('<!-- crew:'), false);
});

const busy = (issue, more = {}) => ({ role: 'worker', issue, ref: `r${issue}`, thread: `t${issue}`, at: 'then', late: false, ...more });
/** Calls on agents of whom `said` holds, by thread, what each that ended said; one that is not in it is at work. */
const crowd = (said) => {
  const asked = [];
  return { asked, look: async ({ thread }) => (asked.push(thread), { state: thread in said ? 'ended' : 'working' }), said: async ({ thread }) => said[thread] };
};

test('a tick looks at every agent at work once, after its actions, and plans again with those that ended and why', async () => {
  const atWork = [busy(1), busy(2), busy(3), { role: 'reviewer', pr: 40, issue: 4, ref: 'r4', thread: 't4', at: 'then' }];
  const agents = crowd({ t1: ['Hello.', 'It cannot be done.\n\nRESULT: blocked=no such file'], t2: ['RESULT: pr=x'], t4: null });
  const r = await ticking([{ actions: [chore('a')], atWork }, { actions: [chore('b')], atWork }], { agents });
  assert.deepEqual(r.given.map((list) => list.map((e) => [e.ref, e.at, e.reason]).sort()), [[], [['r1', 'then', 'no such file'], ['r2', 'then', null], ['r4', 'then', null]]]);
  assert.deepEqual(r.commands, ['chore a', 'chore b', 'cleanup --due']);
  assert.deepEqual([...agents.asked].sort(), ['t1', 't2', 't3', 't4']);
  // Nobody ended: no second plan. One that works leaves no line in the log.
  const quiet = await ticking([{ actions: [], atWork: [busy(3)] }], { agents });
  assert.deepEqual([quiet.given.length, quiet.done], [1, []]);
});

test('an agent that could not be put in the sidebar is at work all the same, and the log says why it is not seen', async () => {
  const start = { do: 'start', issue: 12, title: 'x', reserved: 'then' };
  const agents = { start: async () => ({ ref: 'r', thread: 't', unseen: 'no helper opened a thread for it' }) };
  const r = await ticking([{ actions: [start] }], { agents });
  assert.equal(r.commands.at(-2), 'claim 12 --ref r --thread t');
  assert.deepEqual(actionLines(r.done), ['done: start #12 x', "note: start #12 x: its agent works, but out of T3 Code's sidebar: no helper opened a thread for it"]);
});

test('a tick ends with the threads that may leave the sidebar: not those its last plan has at work; a failure there stops nothing', async () => {
  const asked = [];
  const agents = { ...crowd({ t1: [] }), settle: async (given) => (asked.push(given), Promise.reject(new CrewError('no answer'))) };
  const r = await ticking([{ actions: [], atWork: [busy(1), busy(2)] }, { actions: [], atWork: [busy(2), busy(3, { thread: undefined })] }], { agents });
  assert.deepEqual(asked, [{ atWork: ['t2'] }]);
  assert.deepEqual([r.commands, actionLines(r.done)], [['cleanup --due'], ['FAILED: cleanup: take the threads of agents that ended out of the sidebar: atWork ["t2"]: no answer']]);
  // Without a plan that says who is at work, or while GitHub refuses, nobody's thread is touched.
  await ticking([{ actions: [] }], { agents });
  await ticking([{ actions: [chore('a')], atWork: [] }], { agents, fails: () => new LimitError({ limit: 'core', until: 2000 }, 1000) });
  assert.equal(asked.length, 1);
});

test('a place that an ended agent held is used in the same tick, also after rounds that merged', async () => {
  const again = { actions: [merging] };
  const plans = [again, again, { actions: [], atWork: [busy(1)] }, { actions: [{ do: 'check', role: 'worker', issue: 1, title: 'x', ref: 'r1', ended: { reason: null } }] }, { actions: [chore('next')] }];
  const r = await ticking(plans, { agents: crowd({ t1: [] }) });
  assert.deepEqual(r.commands.slice(2), ['release 1 --reason the worker stopped without a pull request', 'chore next', 'cleanup --due']);
});

test('an agent that gives no answer, or whose words cannot be read, is left to the next tick, but not past its time limit', async () => {
  const no = async () => { throw new CrewError('no answer'); };
  const silent = await ticking([{ actions: [], atWork: [busy(1)] }], { agents: { look: no } });
  assert.deepEqual([silent.given.length, actionLines(silent.done)], [1, ['FAILED: look at the worker on #1: look at the agent: ref r1, thread t1: no answer']]);
  const agents = { look: async () => ({ state: 'ended' }), said: no };
  assert.equal((await ticking([{ actions: [], atWork: [busy(1)] }], { agents })).given.length, 1);
  assert.deepEqual((await ticking([{ actions: [], atWork: [busy(1, { late: true })] }, { actions: [] }], { agents })).given.at(-1), [{ ref: 'r1', at: 'then', reason: null }]);
  // One that has to stop begins no looks either.
  const over = await ticking([{ actions: [], atWork: [busy(1)] }], { agents, stop: () => 'It took long.' });
  assert.deepEqual([over.given.length, over.commands, over.stopped], [1, [], 'It took long.']);
});

test('check on one that waits for a person: it is stopped, replaced and noted; not replaced when it cannot be stopped', async () => {
  const w = await looking(worker, 'waiting');
  assert.deepEqual(w.slice(0, 3), ['look', 'stop', "release 12 --also 13 --reason the worker waited for a person's input and was stopped"]);
  assert.match(w[3], /^flag 12 --note The worker was stopped/);
  const r = await looking(reviewer, 'waiting');
  assert.deepEqual(r.slice(0, 3), ['look', 'stop', 'review-clear 40']);
  assert.match(r[3], /^flag 12 --note The reviewer was stopped/);
  assert.deepEqual((await looking(steward, 'waiting')).map((c) => c.split(' ')[0]), ['look', 'stop', 'after-merge', 'flag']);
  const stuck = await carry(worker, { says: { look: { state: 'waiting' } }, fails: (what) => (what === 'stop' ? 'no answer' : null) });
  assert.deepEqual(names(stuck.calls), ['look', 'stop']);
});

test('check that gets no answer: on a host the agent counts as gone and the host is down; here it is left', async () => {
  const away = await carry({ ...worker, host: 'attic-box', environmentId: 'env-1' }, on('look', 'no answer'));
  assert.deepEqual([names(away.calls), away.again], [['look', 'release 12 --also 13 --lost --reason the machine of its worker did not answer', 'host down attic-box --reason an agent there could not be looked at: no answer'], true]);
  assert.deepEqual(names((await carry(worker, on('look', 'no answer'))).calls), ['look']);
});

// ---- the rules (lib/plan.mjs) -------------------------------------------------------------------------------------------

test('rule: a failed start', () => {
  assert.deepEqual(afterFailedStart({}), { then: 'undo', hostDown: false });
  assert.deepEqual(afterFailedStart({}, { sending: true }), { then: 'start', hostDown: false });
  for (const sending of [false, true]) assert.deepEqual(afterFailedStart({ host: 'attic-box' }, { sending }), { then: 'undo', hostDown: true });
});

test('rule: a look at a silent agent', () => {
  const then = (over, look) => afterLook({ role: 'worker', ref: 'a', ...over }, look);
  assert.equal(then({}, 'working').then, 'clock');
  assert.equal(then({ role: 'reviewer' }, 'working').then, 'leave');
  assert.equal(then({ role: 'after-merge' }, 'working').then, 'leave');
  for (const role of ['worker', 'reviewer', 'after-merge']) {
    assert.equal(then({ role }, 'waiting').then, 'stop');
    assert.equal(then({ role }, 'ended').then, 'read');
    assert.equal(then({ role, ended: { reason: null } }, null).then, 'replace');
    assert.equal(then({ role, ref: null }, null).then, 'replace');
  }
  assert.equal(then({ ended: { reason: 'x' } }, null).then, 'block');
  assert.equal(then({ ended: { reason: 'x' }, pr: 40 }, null).then, 'wait');
  assert.deepEqual(then({}, 'no-answer'), { then: 'leave', hostDown: false });
  assert.deepEqual(then({ host: 'attic-box' }, 'no-answer'), { then: 'replace', hostDown: true });
  // A machine the settings no longer name: gone, and there is nothing to mark down.
  assert.deepEqual(then({ host: null }, 'no-answer'), { then: 'replace', hostDown: false });
});

// ---- in words -------------------------------------------------------------------------------------------------------------

test('steps in words name each command, and what follows a failure', () => {
  assert.deepEqual(stepLines(steps({ do: 'start', issue: 12, title: 'Add it' })), [
    '- crew claim 12',
    '- crew brief worker 12 --start',
    '  if it fails:',
    '    - crew release 12 --reason "could not start a worker: <error>"',
    '      if it fails: go on',
    '- start an agent: work "start #12", title "#12 Add it", role implementation, target {"providerInstanceId":"p","model":"w","options":{"effort":"high"}}, message <what it printed>, attempt <when it was reserved>',
    '  if it fails:',
    '    - crew release 12 --reason "could not start a worker: <error>"',
    '      if it fails: go on',
    '- crew claim 12 --ref <taskId> --thread <threadId>',
    '  if it fails: run it once more',
  ]);
  assert.ok(stepLines(steps(reviewer)).includes('  if it is working: leave this action'));
  // That a failed step ends its action is said once, at the top.
  assert.equal(stepLines(steps({ ...rework, thread: null })).filter((l) => /^ {2}if it fails/.test(l)).length, 1);
});

test('a tick in words: the plan, each action, the statuses it would set, and the end', () => {
  const p = { actions: [{ do: 'merge', pr: 40, issue: 12, title: 'x' }, { do: 'chore', key: 'weekly', title: 'y' }], heartbeat: 'run', notes: ['A note.'] };
  const text = tickText({ repo: 'acme/tools', at: '2026-01-01T12:00:00.000Z', p, models, statuses: [{ pr: 40, result: 'approve' }] });
  for (const line of ['1. merge #40 x', '- crew merge 40', '2. chore weekly', '- crew cleanup --due', '- set the heartbeat to run', '- A note.', '  it sets the review status of #40, which was approved']) assert.ok(text.split('\n').includes(line), line);
  assert.match(tickText({ repo: 'a/b', at: '2026-01-01T12:00:00.000Z', p: { actions: [], heartbeat: 'pause', notes: [] }, models }), /No actions\./);
  assert.match(tickText({ repo: 'a/b', at: '2026-01-01T12:00:00.000Z', p: { actions: [], atWork: [busy(1)], heartbeat: 'run', notes: [] }, models }), /\nagents at work\n- look at the agent: ref r1, thread t1\n  for a worker that has ended: read what it said last/);
});
