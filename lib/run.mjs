// What the engine does with a plan, as code: `roles/engine.md`, "Actions", written as steps. lib/plan.mjs decides what is
// to be done and every choice on the way (`afterFailedStart`, `afterLook`); here is only how.
//
// `stepsOf` gives the steps of one action as plain objects, so that `crew run --dry-run` prints exactly what `carryOut`
// would do. A step is one of
//   { crew: [...args] }              a crew command
//   { agent: <call>, with: {...} }   a call on agents, one of those below
//   { wait: <ISO time> }             nothing before then
// and may carry
//   saves     the name its answer is kept under for later steps (`message`, `loads`, `reserved`)
//   reads     what of its answer that is, a function of it; without it, all
//   ifFails   what to do when it fails: GO_ON, AGAIN (once more, then go on), or a function of the error that gives the
//             steps to do instead of the rest. Without it, the rest of the action is left; the next plan finds it
//   cases     `[{ when, is(answer), steps }]`: the first that holds is done instead of the rest
//   again     true, or a function of the answer: plan again after the last action, since other work can start now
//
// The calls on agents are passed in, so that tests can stand in for them; the real ones are in lib/agents.mjs, and in
// lib/claude.mjs for a machine without T3 Code (lib/way.mjs chooses). `attempt`,
// where there is one, tells this try at the work from the next one, so that no agent is started twice for one: when the work
// was reserved, or for a rework, what the plan gives (`forProgram` in lib/plan.mjs). Each call may be async, and throws a CrewError when it got no answer or was refused:
//   start({ work, title, role, message, target, attempt })   an agent of its own, in a worktree; gives `{ ref, thread }`.
//                                             `work` says what for, in words that stay the same when a title is changed.
//                                             One that this attempt started before may be on another machine than
//                                             `target` says: then also `elsewhere`, its host's name, null for this one.
//                                             `unseen`: why it could not be put in the sidebar, for the log
//   look({ ref, thread, environmentId })      gives `{ state }`: `working`, `waiting` (for a person's input) or `ended`,
//                                             which is also the answer for one that cannot be found
//   said({ ref, thread, environmentId })      what it said of late, oldest first
//   message({ threadId, message, environmentId, attempt })   into the thread of an agent; gives `{ ref }`
//   stop({ ref, thread, environmentId })      one that has ended, or cannot be found, is fine
//   stopStarted({ work, title, attempt })     the agent that `start` with these started, if it did; none is fine
//   openThread({ title, message, ... })       a thread that is no task under the engine; gives `{ thread }`
//   questionChat({ title, message, chats })   puts a message in the project's one chat with open questions, or opens that when
//                                             there is none (`openChat` in lib/plan.mjs); gives `{ thread }`
//   ungroup({ threadId, environmentId })      it stands on its own in the sidebar
//   settle({ atWork, chats })                 the threads of agents that ended leave the sidebar, but for those in `atWork`,
//                                             the threads the board shows at work; and the chats with questions that are not in
//                                             `chats`, those with open ones, where it is given
//   load({ machines })                        how busy each of `machines` (the plan's `loadWanted`) is, all read at the same
//                                             time: the JSON `crew next --load` takes, with null for one that did not answer
import { shellWord } from './briefs.mjs';
import { saysMovedOn } from './claim.mjs';
import { LostEngine, actsForEngine, lostSaid } from './engine-lock.mjs';
import { LimitError } from './limits.mjs';
import { blockedReason, inertMarkers } from './model.mjs';
import { STEP_FAILS, afterFailedStart, afterLook, countFailures, placeKey, questionsTitle } from './plan.mjs';
import { CrewError } from './sh.mjs';

export const GO_ON = 'go on';
export const AGAIN = 'again';

// What is known only once an earlier step was done.
const later = (name, text) => Object.freeze({ later: name, text });
export const MESSAGE = later('message', '<what it printed>');
export const REF = later('ref', '<taskId>');
export const THREAD = later('thread', '<threadId>');
const ELSEWHERE = later('elsewhere', '<the machine it is on>');
const LOADS = later('loads', '<what it gave>');
const RESERVED = later('reserved', '<when it was reserved>');

const crew = (args, more = {}) => ({ crew: args.map((a) => (typeof a === 'number' ? String(a) : a)), ...more });
const agent = (call, given, more = {}) => ({ agent: call, with: Object.fromEntries(Object.entries(given).filter(([, v]) => v != null)), ...more });

const also = (a) => (a.also?.length ? ['--also', a.also.join(',')] : []);
const onHost = (a) => (a.host ? ['--host', a.host] : []);
const started = ['--ref', REF, '--thread', THREAD];

const firstLine = (error) => (String(error).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? 'no reason given').slice(0, 200);

/**
 * An error as it may stand on the board, which anyone may be able to read: its first line, unless it could name a path,
 * an address or an account of this machine's.
 */
export function forBoard(error) {
  const line = firstLine(error);
  return /[\\/@]/.test(line) ? 'the error may name a path or an address, so it is not repeated here' : inertMarkers(line);
}

/** The start of a path on some machine, up to the next space or quote; not that of an address. */
const PATHS = /(?<![\w:/.])(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:home|Users|root|tmp|var|mnt|srv|opt|etc)\/)[^\s"'`)]*/g;

/**
 * Why a worker could not go on, in its own words, as it may stand on the board. It wrote them for whoever started it, so a
 * path on its machine is left out.
 */
export const wordsForBoard = (reason) => inertMarkers(reason).replace(PATHS, '(a path)').replace(/\s+/g, ' ').trim().slice(0, 1000);

/** The model of a role as a new agent takes it, or null: the agent then takes what is usual where it starts. */
export const targetOf = (m) => (m ? { providerInstanceId: m.provider, model: m.model, ...(m.effort ? { options: { effort: m.effort } } : {}) } : null);
const selectionOf = (models, m = models.manager ?? models.worker) => (m ? { instanceId: m.provider, model: m.model, ...(m.effort ? { options: { effort: m.effort } } : {}) } : null);

/** The machine of an action is left out for a while. The reason stays on this machine, so it may say what went wrong. */
const hostDown = (a, what, error, more = {}) => crew(['host', 'down', a.host, '--reason', `${what}: ${firstLine(error)}`], more);

/**
 * What to do when the agent of an action did not start. `undo(why)` gives the crew commands that free what was reserved;
 * `why` is the error, or null for an agent on another machine, whose errors may name it.
 */
const notStarted = (a, undo) => (error) => {
  const away = afterFailedStart(a).hostDown;
  return [...undo(away ? null : forBoard(error)).map((args) => crew(args, { ifFails: GO_ON })), ...(away ? [hostDown(a, 'an agent could not be started', error, { again: true })] : [])];
};

/**
 * Reserve, start, record: every action that starts an agent or a thread. The reservation comes first, so that a turn
 * that dies in between leaves nothing worse than a reservation, which frees itself. A reserving call that fails or is
 * refused ends the action: nobody can tell one's own failed call from another turn that has the work. With
 * `a.reserved`, a reservation is there already, left by a tick that was cut off, and its agent may be too: the start then
 * finds that one (`forProgram` in lib/plan.mjs). `record(on)` is the command that records the agent, `on` the words
 * that name its machine, and `recording(on)` the step that runs it.
 */
function starting(a, { reserve, brief, call = 'start', start, record, recording = (on) => crew(record(on), { ifFails: AGAIN }), undo = () => [] }) {
  const ifFails = notStarted(a, undo);
  // `t3 thread start` takes no key: one that may be open already is looked for (`lapsed`).
  const thread = call !== 'start';
  const key = thread ? { lapsed: a.lapsed, known: a.known } : { attempt: a.reserved ?? (reserve ? RESERVED : a.attempt) };
  // Only work without a reservation can be found on another machine than the plan has for it now: a rework.
  const found = (when, is, on) => ({ when: `that attempt had started one ${when} already`, is, steps: [recording(on)] });
  const cases = reserve || thread ? {} : { cases: [found('on another machine', (r) => Boolean(r.elsewhere), ['--host', ELSEWHERE]), found('on this machine', (r) => r.elsewhere === null, [])] };
  return [
    ...(reserve && !a.reserved ? [crew(reserve, thread ? {} : { saves: 'reserved', reads: (out) => JSON.parse(out).at })] : []),
    // On another machine the plan has the message, made for there.
    ...(a.host ? [] : [crew([...brief, '--start'], { saves: 'message', ifFails })]),
    agent(call, { ...start, message: a.host ? a.message : MESSAGE, ...key }, { ifFails, ...cases }),
    ...(thread ? [agent('ungroup', { threadId: THREAD, environmentId: a.launch?.environmentId }, { ifFails: GO_ON })] : []),
    recording(onHost(a)),
  ];
}

const workOf = (kind, issue) => `${kind} #${issue}`;
const reviewTitle = (a) => (a.job ? `review job #${a.issue}` : `review #${a.pr}`);

const newWorker = (a, models) => ({ work: workOf(a.do, a.issue), title: `#${a.issue} ${a.title}`, role: 'implementation', target: a.target ?? targetOf(models.worker) });

/** What frees the work of an agent that is gone, so that another starts. `waited`: it was stopped, waiting for a person. */
function putBack(a, waited) {
  // The program saw it end, or its machine is away, and its place can be used in the same tick.
  const freed = a.ended || a.lost ? { again: true } : {};
  // The board then says that it was given up for its machine: no failed attempt, and what it hands in after all is refused.
  const lost = a.lost ? ['--lost'] : [];
  const note = (who) => (waited ? [crew(['flag', a.issue, '--note', `The ${who} was stopped: it waited for a person's input past its time limit, and nobody watches it. Another starts.`], { ifFails: GO_ON })] : []);
  if (a.role === 'worker') return [crew(['release', a.issue, ...also(a), ...lost, '--reason', a.lost ? 'the machine of its worker did not answer' : waited ? "the worker waited for a person's input and was stopped" : 'the worker stopped without a pull request'], freed), ...note('worker')];
  if (a.role === 'reviewer') return [crew(['review-clear', ...(a.job ? ['--job', a.issue] : [a.pr]), ...lost], freed), ...note('reviewer')];
  if (a.role === 'round') return [crew(['round', 'lost'], freed)];
  const why = waited ? "waited for a person's input and was stopped" : 'stopped';
  return [
    crew(['after-merge', 'done', '--sha', a.sha, '--result', 'blocked', '--note', `the agent ${why}`], freed),
    crew(['flag', 'playbook', '--note', `The after-merge agent for ${a.sha} ${why} without reporting; its steps may be half done.`]),
  ];
}

/**
 * What a worker that ended as blocked asks for: the task is blocked, or its pull request waits, with its words. When those
 * hold a private term, which crew refuses to send to a public repository, the board says so instead: without any reason
 * the task would keep its place, or start again with the same brief.
 */
function gaveUp(a, then) {
  const args = then === 'wait' ? ['wait', a.issue, ...(a.ended.on?.length ? ['--on', a.ended.on.join(',')] : [])] : ['release', a.issue, ...also(a), '--block'];
  const say = (reason, ifFails) => crew([...args, '--reason', reason], { again: true, ...(ifFails ? { ifFails } : {}) });
  const unsaid = say('the worker ended as blocked, and its reason holds a private term, so it is only in its thread');
  return [say(wordsForBoard(a.ended.reason), (error) => (/list of private terms/.test(error) ? [unsaid] : []))];
}

function lookedAt(a, look, error = '') {
  const { then, hostDown: down } = afterLook(a, look);
  if (then === 'clock') return [crew(['claim', a.issue, ...also(a), '--ref', a.ref])];
  // One that ended is read, with every other that did, at the end of the tick (`readEnds`).
  if (then === 'leave' || then === 'read') return [];
  if (then === 'block' || then === 'wait') return gaveUp(a, then);
  // One that cannot be stopped is not replaced either: the two would do the same work.
  return [...(then === 'stop' ? [agent('stop', { ref: a.ref, thread: a.thread, environmentId: a.environmentId })] : []), ...putBack(look === 'no-answer' ? { ...a, lost: true } : a, then === 'stop'), ...(down ? [hostDown(a, 'an agent there could not be looked at', error)] : [])];
}

const whereIs = ({ ref, thread, environmentId }) => ({ ref, thread, environmentId });

// The name of a hunter's start, by which it is found again: one runs at a time.
const HUNT = 'hunt for bugs';

const STEPS = {
  'come-back': (a) => [{ wait: a.at }],

  // The place of an agent that was stopped can be used in the same tick.
  stop: (a) => [...a.refs.map((ref, i) => agent('stop', { ref, thread: a.threads?.[i], environmentId: a.environmentIds?.[i] })), ...(a.unrecorded ?? []).map((u) => agent('stopStarted', { ...(u.role === 'worker' ? { work: workOf('start', a.issue) } : { title: reviewTitle({ ...a, ...u }) }), attempt: u.reserved })), crew(['stopped', a.issue, ...also(a), ...(a.lost?.length ? ['--left', a.lost.join(',')] : [])], a.refs.length || a.lost?.length || a.unrecorded?.length ? { again: true } : {})],

  // Idle work that something else needs the place of. It is stopped before anything is put back or started: whatever takes its
  // place waits for this action (`carryOutTick`). Without a `ref` its agent was never recorded, and may be there all the same.
  'give-way'(a) {
    const started = a.role === 'worker' ? (a.pr == null ? { work: workOf('start', a.issue) } : null) : { title: a.role === 'hunter' ? HUNT : reviewTitle(a) };
    const back = { worker: ['release', a.issue, ...also(a), '--gave-way', '--reason', a.why], reviewer: ['review-clear', a.pr], hunter: ['hunt', 'stopped', '--reason', a.why] }[a.role];
    return [...(a.ref || a.thread ? [agent('stop', whereIs(a))] : started ? [agent('stopStarted', { ...started, attempt: a.at })] : []), crew(back, { again: true })];
  },

  // Its machine is back, and another has its work.
  'stop-lost': (a) => [agent('stop', whereIs(a)), crew(['host', 'stopped', a.key])],

  steer: (a) => [agent('message', { threadId: a.thread, message: a.message, environmentId: a.environmentId }), crew(['steered', a.issue])],

  start: (a, { models }) =>
    starting(a, {
      reserve: ['claim', a.issue, ...also(a), ...(a.stackOn ? ['--stack-on', a.stackOn.pr] : []), ...onHost(a)],
      brief: ['brief', 'worker', a.issue, ...also(a)],
      start: newWorker(a, models),
      record: (on) => ['claim', a.issue, ...also(a), ...on, ...started],
      undo: (why) => [['release', a.issue, ...also(a), '--reason', ...(why === null ? ['could not start an agent', '--no-worker'] : [`could not start a worker: ${why}`])]],
    }),

  review(a, { models }) {
    const what = a.job ? ['--job', a.issue] : [a.pr];
    return starting(a, {
      reserve: ['review-start', ...what, ...onHost(a)],
      brief: ['brief', 'reviewer', ...what],
      start: { title: reviewTitle(a), role: 'review', target: a.target ?? targetOf(models.reviewer) },
      record: (on) => ['review-start', ...what, ...on, ...started],
      undo: () => [['review-clear', ...what]],
    });
  },

  // Nothing is reserved for a rework: its pull request is there, and nobody else takes it up.
  rework(a, { models }) {
    // The commit it was decided on. Both commands refuse once the pull request has another head: the first before the worker
    // hears anything, the second right before the board is written.
    const decided = a.sha ? ['--sha', a.sha] : [];
    const brief = ['brief', 'rework', ...(a.job ? ['--job', a.issue] : [a.pr, '--reason', a.reason, ...decided])];
    // On another machine the message is there already, so there the first only looks.
    const look = a.host && a.sha ? [crew([...brief, '--start'], { ifFails: () => [] })] : [];
    const record = (on) => ['claim', a.issue, ...also(a), '--rework', '--reason', a.reason, ...decided, ...on];
    // Refused, a new agent would work beside the hand-in with nothing on the board about it, so it is stopped. One in its own
    // thread is left alone: it is the worker that handed in.
    const recorded = (args, stop = []) => {
      const refused = (otherwise) => (error) => (saysMovedOn(error) ? stop : otherwise);
      return crew(args, { ifFails: refused([crew(args, { ifFails: refused([]) })]) });
    };
    const recording = (on) => recorded([...record(on), ...started], [agent('stop', { ref: REF, thread: THREAD, environmentId: on.includes(a.host) ? a.target?.environmentId : null })]);
    const anew = starting(a, { brief, start: newWorker(a, models), recording });
    if (!a.thread || a.fresh) return [...look, ...anew];
    // The owner's own chat: when the message does not arrive, nobody else takes the work over, and a later plan sends it again.
    if (a.here) {
      return [
        ...(a.host ? [] : [crew([...brief, '--start'], { saves: 'message' })]),
        ...look,
        agent('message', { threadId: a.thread, message: a.host ? a.message : MESSAGE, environmentId: a.environmentId, attempt: a.attempt }),
        recorded([...record(onHost(a)), '--ref', REF, '--thread', a.thread]),
      ];
    }
    // The worker that wrote the change still knows it.
    const next = afterFailedStart(a, { sending: true });
    return [
      ...look,
      ...(a.host ? [] : [crew([...brief, '--start'], { saves: 'message' })]),
      agent('message', { threadId: a.thread, message: a.host ? a.message : MESSAGE, environmentId: a.environmentId, attempt: a.attempt }, {
        // A new agent starts from the message that is there already, so without its first step.
        ifFails: (error) => (next.then === 'start' ? anew.slice(1) : [hostDown(a, 'a message could not be sent', error, { again: true })]),
      }),
      recorded([...record(onHost(a)), '--ref', REF, '--thread', a.thread]),
    ];
  },

  // It answers `merged: false` when the verdict or the commit is no longer what the plan saw.
  merge: (a) => [crew(['merge', a.pr], { again: (out) => JSON.parse(out).merged === true })],
  close: (a) => [crew(['close', a.issue])],
  'update-branch': (a) => [crew(['update-branch', a.pr, '--sha', a.sha])],

  'after-merge': (a, { models }) =>
    starting(a, {
      reserve: ['after-merge', 'start', '--sha', a.sha],
      brief: ['brief', 'after-merge', '--sha', a.sha],
      start: { title: `after merge ${a.sha.slice(0, 7)}`, role: 'general', target: targetOf(models.worker) },
      record: () => ['after-merge', 'start', '--sha', a.sha, ...started],
      undo: (why) => [
        ['after-merge', 'done', '--sha', a.sha, '--result', 'blocked', '--note', `could not start an agent: ${why}`],
        ['flag', 'playbook', '--note', `Could not start an agent for the after-merge steps of ${a.sha}: ${why}`],
      ],
    }),

  // It answers `opened: false` when the checks or the commit are no longer what the plan saw.
  'open-line': (a) => [crew(['after-merge', 'open', '--sha', a.sha], { again: (out) => JSON.parse(out).opened === true })],
  'fix-main': (a) => [crew(['fix-main', '--sha', a.sha])],
  // Work of the machine that held the engine before, or of one that is away, has waited long enough: it starts anew in the same tick.
  release: (a) => [crew(['release', a.issue, ...also(a), '--reason', a.reason, ...(a.lost ? ['--lost', ...(a.rework ? ['--rework'] : [])] : a.noWorker ? ['--no-worker'] : [])], a.elsewhere || a.lost ? { again: true } : {})],
  chore: (a) => [crew(['chore', a.key])],

  check: (a) =>
    a.ended || a.ref == null
      ? lookedAt(a, null)
      : [agent('look', whereIs(a), { cases: ['working', 'waiting', 'ended'].map((state) => ({ when: `it is ${state}`, is: (r) => r.state === state, steps: lookedAt(a, state) })), ifFails: (error) => lookedAt(a, 'no-answer', error) })],

  // Then a manager round is due for it, or the question crew filed is to be asked.
  escalate: (a) => [crew(['escalate', a.issue, ...also(a), '--reason', a.reason, ...(a.question ? ['--question'] : [])], { again: true })],

  'ask-owner'(a, { repo, models }) {
    const numbers = a.questions.map((q) => q.issue);
    // An agent nobody can answer would ask in vain, so none is started: the board says that it waits.
    if (a.onBoard) return [crew(['asked', '--on-board', ...numbers])];
    return starting(a, {
      reserve: ['asked', ...numbers],
      brief: ['brief', 'inbox'],
      call: 'questionChat',
      start: { title: questionsTitle(repo), chats: a.chats, ...(models.questions ? { modelSelection: selectionOf(models, models.questions) } : {}) },
      record: () => ['asked', ...numbers, '--thread', THREAD, ...(a.also?.length ? ['--also', a.also.join(',')] : [])],
      undo: () => [['asked', '--clear', ...numbers]],
    });
  },

  // The reservation frees itself, and nothing else can be done for it.
  decide(a, { repo, models }) {
    const numbers = a.questions.map((q) => q.issue);
    return starting(a, {
      reserve: ['decide', 'start', ...numbers],
      brief: ['brief', 'decide', ...numbers],
      call: 'openThread',
      start: { title: `Deciding for you · ${shortName(repo)}`, modelSelection: selectionOf(models) },
      record: () => ['decide', 'start', ...numbers, '--thread', THREAD],
    });
  },

  // The same, but a person must hear of it if it keeps failing.
  round: (a, { repo, models }) =>
    starting(a, {
      reserve: ['round', 'start', ...onHost(a), ...(a.outside?.length ? ['--outside', a.outside.join(',')] : []), ...(a.unsorted?.length ? ['--unsorted', a.unsorted.join(',')] : [])],
      brief: ['brief', 'round'],
      call: 'openThread',
      start: { title: `Manager round · ${shortName(repo)}`, ...(a.host ? { ...a.launch, notifyOnCompletion: true } : { modelSelection: selectionOf(models) }) },
      record: (on) => ['round', 'start', ...on, '--thread', THREAD],
      undo: (why) => [['flag', 'playbook', '--note', `Could not start a manager round: ${why ?? 'could not start an agent'}`]],
    }),

  hunt: (a, { models }) =>
    starting(a, {
      reserve: ['hunt', 'start'],
      brief: ['brief', 'hunter'],
      start: { title: HUNT, role: 'review', target: targetOf(models.reviewer) },
      record: () => ['hunt', 'start', ...started],
      undo: (why) => [['hunt', 'stopped', '--reason', `could not start an agent: ${why}`]],
    }),
};

const shortName = (repo) => repo.split('/').pop();

// The program says who asks: `crew next` gives no actions to the one that does not run the project (`standAside` in
// lib/plan.mjs), and takes anyone who does not say so for the engine thread.
const NEXT = ['next', '--as', 'program'];

/** The steps of one action of the planner's, in order. `models` are those of `crew next`, `repo` is `owner/name`. */
export function stepsOf(action, { repo, models = {} }) {
  if (!Object.hasOwn(STEPS, action.do)) throw new Error(`The planner gave an action nobody knows how to do: ${action.do}.`);
  return STEPS[action.do](action, { repo, models });
}

/**
 * What comes before the first action when the plan wants to know how busy some machines are (`loadWanted`): they are read,
 * and the plan made with that takes this one's place. Work goes to the machine with most room, so without it an agent
 * could start on a full one. No machine is read twice in a tick: a plan that wants only those is carried out as it is.
 */
export const loadSteps = (loadWanted) => (loadWanted?.length ? [agent('load', { machines: loadWanted }, { saves: 'loads' }), crew([...NEXT, '--load', LOADS])] : []);

const comesBack = (p) => p.actions.some((a) => a.do === 'come-back');

/**
 * What comes after the last action of a tick with plan `p`. While GitHub refuses, nothing does: it would be refused too.
 * The threads of agents that ended leave the sidebar where the plan says who is at work (`atWork`); without that, nobody
 * knows whose may. The cleanup is only asked for: a process of its own does it, and the tick does not wait
 * (lib/cleanup-queue.mjs). The worktrees are left alone where the plan says that crew does not clean up after this project here
 * (`cleanup` in lib/plan.mjs).
 */
export const closingSteps = (p) =>
  comesBack(p) ? [] : [...(p.atWork ? [agent('settle', { atWork: [...p.atWork.map((a) => a.thread).filter(Boolean), ...(p.ownersThreads ?? [])], chats: p.questionChats }, { ifFails: GO_ON })] : []), ...(p.cleanup === false ? [] : [crew(['cleanup', '--due'])])];

/** The calls on agents that change something. */
const ACTS = ['start', 'message', 'stop', 'stopStarted', 'openThread', 'questionChat'];

/**
 * `doing` for a machine that shares the engine of the project with another: looks right before each step that it still holds
 * the engine, and throws a LostEngine when it does not, which ends the tick. `stillMine` is what `keepHeld` in
 * lib/engine-lock.mjs gives. A crew command that acts for the engine looks itself; any other would write on the board, or on
 * this machine, that the action failed.
 */
export function whileHeld({ crew: command, agents }, stillMine) {
  const look = async () => {
    const why = await stillMine({ begun: true });
    if (why) throw new LostEngine(why);
  };
  const looksItself = ([name, ...pos]) => actsForEngine(name, { pos, flags: { here: pos.includes('--here'), clear: pos.includes('--clear') } });
  return {
    async crew(args) {
      if (!looksItself(args)) await look();
      try {
        return await command(args);
      } catch (e) {
        throw (e instanceof CrewError && lostSaid(e.message)) || e;
      }
    },
    agents: { ...agents, ...Object.fromEntries(ACTS.map((call) => [call, async (given) => (await look(), agents[call](given))])) },
  };
}

/** The calls after which an agent is at work. */
const STARTS = new Set(['start', 'message', 'openThread', 'questionChat']);

/** Lets one go on at a time, in the order they asked: `take()` waits for the turn, `give()` passes it on. */
function oneAtATime() {
  const waiting = [];
  let busy = false;
  return {
    take: () => (busy ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve(void (busy = true))),
    give() {
      if (waiting.length) waiting.shift()();
      else busy = false;
    },
  };
}

/** The tasks and pull requests an action is about. GitHub numbers them together. */
const numbersIn = (a) => [a.issue, a.pr, ...(a.also ?? [])].filter((n) => n != null);

/**
 * Does the steps of one action. `crew(args)` runs a crew command and gives what it printed, `agents` are the calls
 * above, `wait(at)` waits. Those that fail do so with a CrewError; anything else is a bug and is thrown. So is a
 * limit of GitHub's that is used up, and the loss of the engine: no other action can work either.
 * `line`, where other actions go on beside this one, is given up while it waits for an agent (`oneAtATime`).
 * Returns what failed (`[{ step, why }]`), what else is to be told (`notes`), whether to plan again after the last action,
 * and `unstarted`: its agent did not start, and what was reserved for it is free again.
 */
export async function carryOut(steps, { crew: command, agents, wait, line = null }) {
  const known = {};
  const failed = [];
  const notes = [];
  let again = false;
  let started = false;
  let unstarted = false;
  const fill = (v) => {
    if (!v?.later) return v;
    if (known[v.later] === undefined) throw new Error(`No step gave ${v.text}.`);
    return known[v.later];
  };
  const once = async (step) => {
    if (step.crew) return command(step.crew.map(fill));
    if (step.agent) {
      const given = Object.fromEntries(Object.entries(step.with).map(([k, v]) => [k, fill(v)]));
      line?.give();
      try {
        return await agents[step.agent](given);
      } finally {
        await line?.take();
      }
    }
    return wait(step.wait);
  };
  const run = async (list) => {
    for (const step of list) {
      let answer;
      let error = null;
      for (let left = step.ifFails === AGAIN ? 2 : 1; left > 0; left -= 1) {
        try {
          answer = await once(step);
          error = null;
          break;
        } catch (e) {
          if (!(e instanceof CrewError) || e instanceof LimitError || e instanceof LostEngine) throw e;
          error = e;
          failed.push({ step: stepText(step), call: step.crew ? `crew ${step.crew[0]}` : step.agent, why: e.message });
        }
      }
      if (error) {
        if (step.ifFails === GO_ON || step.ifFails === AGAIN) continue;
        if (step.ifFails) {
          const before = failed.length;
          await run(step.ifFails(error.message));
          // When freeing it failed as well, the board may still hold the place.
          if (!started && failed.length === before) unstarted = true;
        }
        return;
      }
      if (STARTS.has(step.agent)) started = true;
      if (step.saves) known[step.saves] = step.reads ? step.reads(answer) : answer;
      if (step.agent) for (const key of ['ref', 'thread', 'elsewhere']) if (answer?.[key] !== undefined) known[key] = answer[key];
      if (step.agent && answer?.unseen) notes.push(`its agent works, but out of T3 Code's sidebar: ${answer.unseen}`);
      if (typeof step.again === 'function' ? step.again(answer) : step.again) again = true;
      const hit = step.cases?.find((c) => c.is(answer));
      if (hit) return void (await run(hit.steps));
    }
  };
  await run(steps);
  return { failed, notes, again, unstarted };
}

const present = (given) => Object.fromEntries(Object.entries(given).filter(([, v]) => v != null));
const whose = (a) => a.role === 'hunter' ? 'the hunter' : `the ${{ worker: 'worker on', reviewer: 'reviewer of', 'after-merge': 'after-merge agent of' }[a.role]} ${a.pr != null && a.role === 'reviewer' ? `#${a.pr}` : a.issue != null ? `#${a.issue}` : a.sha.slice(0, 7)}`;

/**
 * Looks at agents of a plan's `atWork`, all at the same time. Returns `{ ended, failed }`: those that ended as the next plan
 * takes them (`{ ref, at, reason }`, "an agent that ended" in lib/plan.mjs), and what went wrong, by agent. One that ended
 * and whose last message cannot be read is left to the next tick, but not past its time limit.
 */
async function readEnds(list, agents) {
  const ended = [];
  const failed = [];
  await Promise.all(list.map(async (a) => {
    const at = present(whereIs(a));
    const end = (reason) => ended.push({ ref: a.ref, at: a.at, reason });
    let step = 'look';
    try {
      if ((await agents.look(at)).state !== 'ended') return;
      if (a.role !== 'worker') return end(null);
      step = 'said';
      end(blockedReason(await agents.said(at)));
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      failed.push({ action: `look at ${whose(a)}`, failed: [{ step: stepText(agent(step, at)), call: step, why: e.message }] });
      if (step === 'said' && a.late) end(null);
    }
  }));
  return { ended, failed };
}

/**
 * Has the manager hear of what keeps failing (`countFailures` in lib/plan.mjs), with a note for which a round is due.
 * `tried` is what `carryOutTick` gave, `before` what `save` was given last. The error goes on the board only as far as anyone
 * may read it; what is left out stands in the log. One that crew refuses to send, for a private term, is left out too.
 * Returns the lines for the log and whether a note was left.
 */
export async function tellFailures({ tried, before, save, crew: command, now }) {
  const { failing, tell } = countFailures(before, tried, now);
  // Before any note: one that cannot be left is tried again after the next failure.
  if (tried.length) save(failing);
  const lines = [];
  let told = false;
  for (const { key, tried: t, call, why } of tell) {
    const note = (error) => `This has failed the same way ${STEP_FAILS} times in a row, and is tried again at every look: ${t.what}, at the step "${CALLS[call] ?? call}". ${error} \`~/.crew/run.log\` on the machine that runs the project has it in full. Find out what stands in the way.`;
    const error = t.away ? 'It is about another machine, so the error is not repeated here.' : `The error: ${forBoard(why)}`;
    const flag = async (on) => {
      const leave = (text) => command(['flag', String(on), '--round', '--note', text]);
      try {
        await leave(note(error));
      } catch (e) {
        if (!/list of private terms/.test(e.message)) throw e;
        await leave(note('The error holds a private term, so it is not repeated here.'));
      }
    };
    try {
      try {
        await flag(t.issue ?? 'playbook');
      } catch (e) {
        // What fails may be every write on that very issue.
        if (t.issue == null || !(e instanceof CrewError) || e instanceof LimitError || e instanceof LostEngine) throw e;
        await flag('playbook');
      }
      failing[key].told = true;
      save(failing);
      told = true;
      lines.push(`note for the manager: ${t.what} keeps failing`);
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      lines.push(`FAILED: note for the manager that ${t.what} keeps failing: ${e.message}`);
      if (e instanceof LimitError || e instanceof LostEngine) break;
    }
  }
  return { lines, told };
}

/** The most often one tick plans: a merge makes other work startable, and that may merge something again. */
const TICK_ROUNDS = 3;

/**
 * One tick with real agents. `plan(loads, ended)` gives a plan as `crew next` does, with `loads` as `crew next --load` does
 * and `ended` the agents this tick saw had ended. Those are looked for once, after the actions, so that a machine that is
 * slow to answer keeps no work waiting; when there are any, it plans again.
 * `doing` is what `carryOut` takes, without `wait` and `line`. `usePlace(key)` is told when an action begins that takes the
 * place `key` of the plan (`taking` in lib/plan.mjs) and gives that, and `giveBackPlace(place)` when no agent came of it.
 * `stop()` is asked before each action: why no more may begin now, or null; it may be async. `say(lines)` is told, before and after each
 * action, what was done so far, a line per action: whoever listens knows it also when the tick is cut off.
 * Returns `{ done, notes, until, stopped, waits }`: `until` is when GitHub's limit
 * resets if that ended it (ISO), `stopped` what `stop` said. `waits` and `within` are `waitsForPlace` and `lookWithin` of its last plan, and `ask` what
 * that plan said to ask from between two looks (`tick` in bin/crew.mjs), or null. `tried` is every action and look that came to
 * its end, in order, for `tellFailures`: `{ action, what, issue, away, failed }`, `what` as it may stand on the board.
 */
export async function carryOutTick({ plan, repo, doing, stop = () => null, say = async () => {}, usePlace = () => null, giveBackPlace = () => {} }) {
  const done = [];
  const notes = new Set();
  const tried = [];
  let until = null;
  let stopped = null;
  let waits = false;
  let within = null;
  let ask = null;
  let closing = [];
  const read = new Set();
  const looked = new Set();
  const ended = [];
  /** Whether agents at work in this plan had ended, of those not looked at yet. */
  const sawEnds = async (p) => {
    const key = (a) => `${a.ref} ${a.thread} ${a.at}`;
    // Those on a machine that does not answer cannot be looked at. How long that may last is the planner's to say.
    const list = (p.atWork ?? []).filter((a) => !a.silent && !looked.has(key(a)));
    if (!list.length || (stopped = await stop())) return false;
    process.stderr.write(`crew run: looking at ${list.length} agent(s) at work\n`);
    list.forEach((a) => looked.add(key(a)));
    const seen = await readEnds(list, doing.agents);
    done.push(...seen.failed);
    for (const a of list) {
      const action = `look at ${whose(a)}`;
      tried.push({ action, what: action, issue: a.issue ?? null, away: a.host !== undefined, failed: seen.failed.find((f) => f.action === action)?.failed ?? [] });
    }
    ended.push(...seen.ended);
    return seen.ended.length > 0;
  };
  /** A plan that knows how busy the machines are that matter for it (`loadSteps`): no machine is read twice in a tick. */
  const planned = async () => {
    let p = await plan(undefined, ended);
    for (;;) {
      const machines = (p.loadWanted ?? []).filter((m) => !read.has(m.host));
      if (!machines.length) return p;
      process.stderr.write(`crew run: reading how busy ${machines.map((m) => m.host).join(', ')} is\n`);
      machines.forEach((m) => read.add(m.host));
      p = await plan(await doing.agents.load({ machines }), ended);
    }
  };
  const line = oneAtATime();
  // What ended the tick before its time, an error: nothing more begins, and what is under way ends first.
  let broken = null;
  /** Does one action, whose turn it is. `place` is the key of the place its agent takes, or null. */
  const one = async (action, steps, place = null, about = {}) => {
    // Returns whether to plan again, and whether a step failed.
    // Not `crew: `, which begins the reason of a command that failed (`whyFailed` in lib/stay.mjs).
    process.stderr.write(`crew run: ${action}\n`);
    // In the order they began, whichever ends first.
    const entry = { action, underWay: true };
    done.push(entry);
    try {
      await say(actionLines(done));
      const taken = place && usePlace(place);
      const { failed, notes: told, again, unstarted } = await carryOut(steps, { ...doing, line, wait: (at) => void (until = at) });
      if (taken && unstarted) giveBackPlace(taken);
      delete entry.underWay;
      tried.push({ action, what: action, issue: null, away: false, ...about, failed });
      Object.assign(entry, failed.length ? { failed } : {}, told.length ? { notes: told } : {});
      return { again, bad: failed.length > 0 };
    } catch (e) {
      if (e instanceof LimitError || e instanceof LostEngine) {
        delete entry.underWay;
        entry.left = `not finished: ${e.message}`;
      }
      throw e;
    }
  };
  /**
   * Does the actions of a plan. They begin in its order and each does its crew commands while no other does, so numbers
   * are handed out one after another and GitHub gets no more at once than before. Only while one waits for an agent, the
   * next goes on. Two about the same task or pull request do not: the second waits for the first.
   * Nor does what starts an agent begin before idle work has made room for it. Returns whether to plan again.
   */
  const all = async (p) => {
    const begun = [];
    let again = false;
    /** Whether another may begin now. */
    const mayBegin = async () => !broken && !(stopped ??= await stop());
    for (const a of p.actions) {
      await line.take();
      let begins = false;
      try {
        begins = await mayBegin();
        // One on a machine the settings do not name. Treating it as gone would start a second agent.
        if (begins && a.host === null) {
          done.push({ action: actionText(a), left: "its agent is on a machine that this one's settings (machine.hosts) do not name" });
          await say(actionLines(done));
        }
      } catch (e) {
        // Those under way go on to their end all the same, before the tick ends.
        broken ??= e;
        begins = false;
      }
      if (!begins || a.host === null) line.give();
      if (!begins) break;
      if (a.host === null) continue;
      const about = numbersIn(a);
      const first = begun.filter((b) => b.about.some((n) => about.includes(n)) || (b.givesWay && placeKey(a)));
      const before = first.map((b) => b.ended);
      const its = { about, givesWay: a.do === 'give-way', bad: false };
      const work = async () => {
        try {
          if (before.length) {
            line.give();
            await Promise.all(before);
            await line.take();
            if (!(await mayBegin())) return;
            // The two would hold one place, or edit the same part. The next look tries again.
            if (first.some((b) => b.givesWay && b.bad)) {
              done.push({ action: actionText(a), left: 'the idle agent that was to make room for it could not be stopped' });
              return;
            }
          }
          // The reservation for a round stays when no thread could be opened, and holds the place until it lapses.
          const { again: anew, bad } = await one(actionText(a), stepsOf(a, { repo, models: p.models }), a.do === 'round' ? null : placeKey(a), { what: subject({ ...a, title: null, host: null }), issue: a.issue ?? null, away: a.host !== undefined });
          if (anew) again = true;
          its.bad = bad;
          await say(actionLines(done));
        } catch (e) {
          its.bad = true;
          broken ??= e;
        } finally {
          line.give();
        }
      };
      begun.push(Object.assign(its, { ended: work() }));
    }
    await Promise.all(begun.map((b) => b.ended));
    if (broken) throw broken;
    return again;
  };
  try {
    let rounds = TICK_ROUNDS;
    for (let round = 1; round <= rounds && !stopped; round += 1) {
      const p = await planned();
      waits = Boolean(p.waitsForPlace);
      within = p.lookWithin ?? null;
      ask = p.ask ?? null;
      closing = closingSteps({ ...p, actions: [] });
      p.notes.forEach((n) => notes.add(n));
      const again = await all(p);
      if (stopped) break;
      if (again && round < rounds) continue;
      if (!(await sawEnds(p))) break;
      // What they held is put back in the next round, and can start in the one after it.
      rounds = Math.max(rounds, round + 2);
    }
    if (!stopped && closing.length) {
      await line.take();
      await one('cleanup', closing);
      // Said only when it went wrong.
      if (!done.at(-1).failed) done.pop();
    }
  } catch (e) {
    if (e instanceof LostEngine) stopped = e.message;
    else if (e instanceof LimitError) {
      // Nothing works before it resets. What was reserved without an agent is taken up again then (`forProgram`).
      until = new Date(e.until).toISOString();
      notes.add(e.message);
    } else throw e;
  }
  if (stopped) notes.add(stopped);
  return { done, notes: [...notes], until, stopped, waits, within, ask, tried };
}

/**
 * The actions of a tick as the log has them: done, under way (which is all it hears of one that was cut off), left alone, or a
 * line for each step that failed, and what else is to be told.
 */
export const actionLines = (done) =>
  done.flatMap(({ action, left, failed, underWay, notes = [] }) => {
    if (underWay) return [`FAILED: ${action}: the tick was cut off in the middle of this`];
    if (left) return [`left alone: ${action}: ${left}`];
    return [...(failed ? failed.map((f) => `FAILED: ${action}: ${f.step}: ${f.why}`) : [`done: ${action}`]), ...notes.map((n) => `note: ${action}: ${n}`)];
  });

// ---- in words: `crew run --dry-run` ----------------------------------------------------------------------------------

const CALLS = { start: 'start an agent', look: 'look at the agent', said: 'read what the agent said last', message: 'send a message', stop: 'stop the agent', stopStarted: 'stop the agent that this started, if it did', openThread: 'open a thread', questionChat: 'put in the chat with open questions, or open one', ungroup: 'take the thread out of its group', settle: 'take the threads of agents that ended out of the sidebar', load: 'read how busy these are' };

function valueText(v) {
  if (v?.later) return v.text;
  if (typeof v !== 'string') return JSON.stringify(v);
  const [first, ...rest] = v.split(/\r?\n/);
  return rest.length ? `${JSON.stringify(first)} and ${rest.length} more lines` : shellWord(v);
}

/** One step on one line. */
export function stepText(step) {
  if (step.crew) return ['crew', ...step.crew.map(valueText)].join(' ');
  if (step.agent) return `${CALLS[step.agent]}: ${Object.entries(step.with).map(([k, v]) => `${k} ${valueText(v)}`).join(', ')}`;
  return `wait until ${step.wait}`;
}

/** Steps as lines, each with what follows when it fails or by what it answers. */
export function stepLines(steps, indent = '') {
  const instead = (step) => (typeof step.ifFails === 'function' ? step.ifFails('<error>') : []);
  const branch = (when, list) => (list.length ? [`${indent}  ${when}:`, ...stepLines(list, `${indent}    `)] : [`${indent}  ${when}: leave this action`]);
  return steps.flatMap((step) => [
    `${indent}- ${stepText(step)}`,
    ...(step.cases ?? []).flatMap((c) => branch(`if ${c.when}`, c.steps)),
    ...(step.ifFails === GO_ON ? [`${indent}  if it fails: go on`] : []),
    ...(step.ifFails === AGAIN ? [`${indent}  if it fails: run it once more`] : []),
    ...(instead(step).length ? branch('if it fails', instead(step)) : []),
    ...(step.again ? [`${indent}  ${step.again === true ? 'then' : 'if it did'}: plan again after the last action, at most three rounds in all`] : []),
  ]);
}

const subject = (a) => [a.do, a.pr != null ? `#${a.pr}` : a.issue != null ? `${a.job ? 'job ' : ''}#${a.issue}` : (a.sha?.slice(0, 7) ?? a.key ?? a.questions?.map((q) => `#${q.issue}`).join(', ') ?? (a.do === 'hunt' ? 'for bugs and needless code' : a.role === 'hunter' ? 'hunter' : undefined)), a.pr != null || a.issue != null ? a.title : null, a.host ? `on ${a.host}` : null].filter(Boolean).join(' ');

/** An action on one line, for what `crew run` logs and prints. */
export function actionText(a) {
  if (a.do === 'come-back') return `wait until ${a.at}: ${a.why}`;
  return a.onBoard ? `${subject(a)}: no chat can be opened from here, so it waits on the board until you open one in the project` : subject(a);
}

/**
 * A tick in words. `p` is the plan (as `crew next` prints it), `statuses` the review statuses that reading the board for
 * it would set (`statusesToSet` in lib/plan.mjs), `at` when it was made.
 */
export function tickText({ repo, at, p, models, statuses = [] }) {
  const known = { repo, models };
  const last = closingSteps(p);
  return [
    `${repo} · ${at.slice(0, 16).replace('T', ' ')} UTC · a dry run: nothing below is done`,
    'A step that fails ends its action, unless it says otherwise.',
    '',
    'plan',
    ...stepLines([crew(NEXT)]),
    ...statuses.map((s) => `  it sets the review status of #${s.pr}, which was ${s.result === 'approve' ? 'approved' : 'sent back'}`),
    ...(p.loadWanted?.length ? [...stepLines(loadSteps(p.loadWanted)), '  that plan takes the place of the one below, which goes by what is known without it'] : []),
    ...p.actions.flatMap((a, i) => ['', `${i + 1}. ${a.onBoard ? actionText(a) : subject(a)}`, ...stepLines(stepsOf(a, known))]),
    ...(p.actions.length ? [] : ['', 'No actions.']),
    ...(p.atWork?.some((a) => !a.silent) ? ['', 'agents at work', ...p.atWork.filter((a) => !a.silent).map((a) => `- ${stepText(agent('look', whereIs(a)))}`), '  for a worker that has ended: read what it said last; then plan again with those that ended, once'] : []),
    ...(!comesBack(p) ? ['', 'end of the tick', ...stepLines(last), `- set the heartbeat to ${p.heartbeat}`] : []),
    ...(p.notes.length ? ['', 'Notes', ...p.notes.map((n) => `- ${n}`)] : []),
  ].join('\n');
}
