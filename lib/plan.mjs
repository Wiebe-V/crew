// The planner: given a snapshot of the board, decide what the engine should do now.
// Pure on purpose. The engine is a language model with no memory between ticks, so every decision that can be
// made by rule is made here, where it is the same every time and can be tested.

import { AFTER_MERGE_BLOCKED, AFTER_MERGE_BROKEN, AFTER_MERGE_CONTEXT, AFTER_MERGE_RETRIES, DEFAULT_CONFIG, REVIEW_CONTEXT, STATE_LABELS, TAKEN_LABELS, afterMergeEvery, areaLimits, decideAfter, huntsOn, huntsPerDay, inDependencyOrder, isFixMainKey, isOutside, isOwnApp, minStockOf, namesCheck, outsideText, outsideWayOut, refText, reviewsByReading, stockRoundEvery, tasksPerWorker } from './model.mjs';
import { undoOf, undoProblem } from './decide.mjs';
import { keyOf } from './import.mjs';
import { givenNumbers, groupTakes, takesProblems } from './counters.mjs';
import { HOST_AWAY_LEAST, HOST_AWAY_MINUTES, MAIN, NEED_GB } from './load.mjs';
import { someFiles } from './outdated.mjs';

const MINUTE = 60_000;
const minutesSince = (now, iso) => (iso ? Math.round((now - Date.parse(iso)) / MINUTE) : null);
const last = (list) => (list.length ? list[list.length - 1] : null);
const short = (sha) => String(sha ?? '').slice(0, 7);

/**
 * green: all required checks passed · pending: one has not finished or not appeared · failed: one failed · unknown: one
 * could not be read with this machine's key (lib/snapshot.mjs, "a limited key"), which is never as good as passed;
 * `unknown` then names them.
 */
export function requiredChecksState(pr, required = []) {
  const failed = [];
  const unknown = [];
  let pending = false;
  for (const name of required) {
    const c = pr.checks.find((x) => x.name === name);
    if (!c || c.state === 'pending') pending = true;
    else if (c.state === 'unknown') unknown.push(name);
    else if (c.state === 'failed') failed.push(name);
  }
  return { state: failed.length ? 'failed' : unknown.length ? 'unknown' : pending ? 'pending' : 'green', failed, ...(unknown.length ? { unknown } : {}) };
}

const DAY = 24 * 60 * MINUTE;
const tighter = (project, machine) => (machine == null ? (project ?? null) : project == null ? machine : Math.min(project, machine));

/**
 * The limits in force: the project's (`.crew/config.json`), each tightened by what the owner set on this machine with
 * `crew limit`. A machine value can only tighten: a project's config says what it intends, the machine what it can
 * take today, and neither should be overruled upwards by the other. null means no limit.
 */
export function limitsInForce(cfg, machineLimits = null) {
  const m = machineLimits ?? {};
  return {
    maxWorkers: tighter(cfg.maxWorkers, m.workers),
    maxReviewers: tighter(cfg.maxReviewers, m.reviewers),
    maxAgents: tighter(cfg.maxAgents, m.agents),
    maxStartsPerDay: tighter(cfg.maxStartsPerDay, m.startsPerDay),
  };
}

const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * A project's count of agents is stale once it is older than three of its heartbeats, and never sooner than this. Its
 * engine writes a count on every tick and ticks at least once a heartbeat while it has agents, so a count that old
 * means the engine has stopped, or the count was written by someone trying crew out who will not tick again.
 */
export const STALE_COUNT_MIN_MINUTES = 30;

/** How old a count may be before it is ignored, for a project whose heartbeat is `heartbeatMinutes` (unknown: the default). */
export const staleAfterMinutes = (heartbeatMinutes) => {
  const beat = Number.isFinite(heartbeatMinutes) && heartbeatMinutes > 0 ? heartbeatMinutes : DEFAULT_CONFIG.heartbeatMinutes;
  return Math.max(STALE_COUNT_MIN_MINUTES, 3 * beat);
};

/** How long after a limit of GitHub's resets the engine comes back: a clock may be some seconds off. */
export const COME_BACK_MARGIN_MS = 30_000;

/**
 * The plan of a tick GitHub refused for a limit that holds until `until` (milliseconds): nothing is known of the board,
 * so nothing is done but coming back right after the reset, by a wake of its own. The heartbeat can be half an hour
 * later; it stays on, for when that wake is lost. `key` is the same for every tick refused until that time.
 */
export function planRefused({ repo, limit, until, why }) {
  const at = new Date(until + COME_BACK_MARGIN_MS).toISOString();
  return { actions: [{ do: 'come-back', at, limit, key: `crew-back:${repo}:${at}`, why }], heartbeat: 'run', notes: [why] };
}

// ---- how agents are started, and who runs a project -------------------------------------------------------------------

/** What `crew run` can start agents with, by the value of `machine.agentsWith` in defaults.json. */
export const WAYS = { 't3-code': 'T3 Code', 'claude-code': 'Claude Code' };

/**
 * How agents are started on this machine: `{ way, why, t3 }`. `set` is the setting, null when it is left out, and
 * `installed` whether T3 Code was found here. `t3` says whether T3 Code is here, so whether there can be threads: also
 * where agents are started without it, since an engine thread there starts its own.
 */
export function wayOf({ set = null, installed }) {
  const t3 = installed || set === 't3-code';
  if (set) return { way: set, why: '`machine.agentsWith` in this machine\'s defaults.json says so', t3 };
  const why = `T3 Code is ${installed ? '' : 'not '}on this machine, and \`machine.agentsWith\` in its defaults.json is not set`;
  return { way: installed ? 't3-code' : 'claude-code', why, t3 };
}

// The engine thread or the program (`crew run`), as set on this machine with `crew engine --run-by`. When nothing is set
// it is the thread, or the program where T3 Code is not there to have a thread in. Never both: each plans alone, and two
// that act on one board would start work twice. Pausing the thread's schedule is not enough to keep it out, since agents
// it started before a switch still wake it.
//
// The sandbox, on which new versions of crew are tried, is run by nobody where the program would be the default: it would
// start agents on the tasks of a trial that is under way. Only a setting in so many words has the program run it.

export const RUNNERS = ['thread', 'program'];

/**
 * Who runs the project whose record on this machine this is: one of RUNNERS, or `nobody`. `t3`: whether T3 Code is here
 * (`wayOf`). `sandbox`: whether it is the machine's sandbox project.
 */
export function runnerOf(record, { t3 = true, sandbox = false } = {}) {
  if (RUNNERS.includes(record?.runBy)) return record.runBy;
  if (t3) return 'thread';
  return sandbox ? 'nobody' : 'program';
}

/** Why nobody runs the sandbox, and what changes that: for every command that says who runs a project. */
export const NOBODY_RUNS = 'Nobody runs this project on this machine: it is the sandbox, on which new versions of crew are tried, and the program would take up the tasks of a trial. `crew engine --run-by program` has the program run it all the same.';

/**
 * Whether whoever runs a project can open a chat that puts something to the owner. An agent of Claude Code that crew
 * starts has nobody to answer it, so then what is for the owner waits on the board until they open a chat themselves.
 */
export const opensChats = ({ runBy, way }) => runBy === 'thread' || way === 't3-code';

/**
 * What the program says of a board with no open task or question, as one that was just made: nothing comes of waiting
 * there, so it says what to do. null while there is one. `folder` is the project's on this machine.
 */
export const emptyBoardNote = (issues, folder) =>
  issues.some((i) => i.kind === 'task' || i.kind === 'question' || i.unsorted) ? null : `No task is open, so there is nothing to do. Open a chat with your agent in ${folder ?? "the project's folder"} and say what you want.`;

/**
 * The plan for one that asks what to do and does not run the project: nothing, and why. null for the one that runs it.
 * `as` is who asks: the program says that it is the program, and anything else is the thread. The thread's schedule
 * is paused with it; about the program asking there is nothing to say of a schedule, which is the thread's own. Without
 * T3 Code (`t3`) nobody is sent to the engine thread.
 */
export function standAside({ runBy, as, t3 = true }) {
  const asker = as === 'program' ? 'program' : 'thread';
  if (asker === runBy) return null;
  if (runBy === 'nobody') return { actions: [], notes: [NOBODY_RUNS] };
  if (asker === 'program') return { actions: [], notes: ['The engine thread runs this project on this machine, not the program, so the program does nothing here. `crew engine --run-by program` changes that.'] };
  return {
    actions: [],
    heartbeat: 'pause',
    notes: ['The program runs this project on this machine, not the engine thread, so do nothing here: no action, no `crew cleanup`, and nothing about an agent that has just ended, whatever its result says. The program finds the agents this thread started on the board and follows them.' + (t3 ? ' `crew engine --run-by thread` changes that.' : '')],
  };
}

// ---- which machine holds the engine ------------------------------------------------------------------------------------
//
// A project's engine can go on on a second machine, the stand-in, while the usual one is off. Two engines on one board
// would start work twice, so one machine at a time holds the engine, by a lock on GitHub (lib/engine-lock.mjs): for
// LOCK_MINUTES, which it renews while it runs. What a machine does about the lock is decided here.
//
// Every time in it is GitHub's own: when the lock was renewed is the date GitHub gave that commit, and "now" is what
// GitHub's answer to the read is dated. So it does not matter what the clock of either machine says. A holder uses its own
// only while GitHub does not answer, to count from its last renewal, and stops LOCK_STOP_MINUTES before the end. Another
// machine takes the lock LOCK_SPARE_MINUTES after the end. The clock of a holder may be put back by so much meanwhile,
// and a call to GitHub it had begun has ended (GH_TIME_LIMIT_MS in lib/sh.mjs) before anyone else acts.

/**
 * What a machine is for a project (`crew engine --place`): the `only` one that runs it (when nothing is set, and then there
 * is no lock), the `usual` one, the `stand-in`, or `none`: it never runs it.
 */
export const PLACES = ['only', 'usual', 'stand-in', 'none'];
export const placeOf = (record) => (PLACES.includes(record?.place) ? record.place : 'only');
/** Whether a machine shares the engine of a project with another, and so needs the lock. */
export const sharesEngine = (record) => ['usual', 'stand-in'].includes(placeOf(record));

/** How long the program holds the engine without renewing. */
export const LOCK_MINUTES = 15;
/** How long before the end a holder stops acting. */
export const LOCK_STOP_MINUTES = 3;
/** How long after the end another machine takes over: by so much the holder's clock may be put back while it holds. */
export const LOCK_SPARE_MINUTES = 2;
/** How often a machine that waits for the lock, or may be asked for it, looks. */
export const LOCK_LOOK_MINUTES = 1;

/**
 * For how long whoever runs a project holds the engine. An engine thread renews only when it ticks, once a heartbeat, so it
 * holds as long as its count of agents is believed.
 */
export const lockMinutes = ({ runBy, heartbeatMinutes }) => (runBy === 'program' ? LOCK_MINUTES : staleAfterMinutes(heartbeatMinutes));

/** When a held lock ends, in milliseconds, by GitHub's clock. */
export const lockEnds = (lock) => Date.parse(lock.renewed) + lock.minutes * MINUTE;

/**
 * What a machine does about the lock now: `{ do, holds, again, why }`. `lock` is what stands on GitHub (null: it was never
 * made): `{ state, id, kind, since, renewed, minutes, wanted, afterMerge }`, `state` being `held`, `free` (given back) or
 * `off` (one machine runs the project alone again). `me` is `{ id, place, afterMerge }`, `now` GitHub's time and `minutes`
 * how long this machine would hold it. `busy`: a tick is under way here, so it is not given back yet.
 *   keep       it is this machine's, and need not be renewed yet
 *   renew      it is this machine's, and a third of its time has passed, or it says something of this machine that changed
 *   take       nobody holds it (any more)
 *   ask        the usual machine is back, and asks the stand-in for it
 *   give-back  the stand-in was asked for it
 *   wait       another machine holds it, or it is for another to take
 * `holds` is whether this machine may act on the project once that is done, `again` when to look next.
 *
 * A stand-in never takes a lock that no usual machine ever made: that one might be running the project without a lock.
 * One that was given back is left to the usual machine for as long as a lock lasts.
 */
export function lockMove({ lock, me, now, minutes, busy = false }) {
  const soon = now + LOCK_LOOK_MINUTES * MINUTE;
  const to = (what, holds, again, why = null) => ({ do: what, holds, again, why });
  const spare = LOCK_SPARE_MINUTES * MINUTE;
  const standIn = me.place === 'stand-in';
  const third = (minutes * MINUTE) / 3;
  const taken = () => to('take', true, standIn ? soon : now + third);
  if (!lock || lock.state === 'off') {
    return standIn ? to('wait', false, soon, lock ? 'One machine runs this project alone again, so there is nothing to stand in for.' : 'The usual machine has not held the engine of this project yet, so it may run it without a lock. Run `crew engine --place usual` there first.') : taken();
  }
  if (lock.state === 'free') {
    const from = Date.parse(lock.renewed) + LOCK_MINUTES * MINUTE + spare;
    return !standIn || now >= from ? taken() : to('wait', false, soon, `The engine was given back at ${utc(Date.parse(lock.renewed))} for the usual machine to take.`);
  }
  if (lock.id === me.id) {
    if (lock.wanted && standIn && !busy) return to('give-back', false, soon, 'The usual machine is back and asked for the engine.');
    const due = lockEnds(lock) - 2 * third;
    const changed = lock.kind !== me.place || lock.minutes !== minutes || Boolean(lock.afterMerge) !== Boolean(standIn && me.afterMerge);
    if (now >= due || changed) return to('renew', true, standIn ? soon : now + third);
    return to('keep', true, standIn ? soon : due);
  }
  if (now >= lockEnds(lock) + spare) return taken();
  const holder = lock.kind === me.place ? `Another machine that is set as the ${lock.kind === 'usual' ? 'usual one' : 'stand-in'} too` : `The ${lock.kind === 'usual' ? 'usual' : 'stand-in'} machine`;
  const why = `${holder} holds the engine since ${utc(Date.parse(lock.since))}, until ${utc(lockEnds(lock))} unless it renews.`;
  if (!standIn && lock.kind === 'stand-in') return to(lock.wanted ? 'wait' : 'ask', false, soon, `${why} It was asked to give it back, which it does once what it is doing is done.`);
  return to('wait', false, soon, why);
}

/**
 * The plan of an engine thread whose machine does not hold the engine (`held`: what `holdEngine` in lib/engine-lock.mjs gave):
 * nothing. On the usual machine a wake of its own brings it back: soon when it has just asked the stand-in for the engine,
 * and else once the other's time is over.
 */
export function planNotHeld({ repo, held, place, now }) {
  const notes = [`This machine does not hold the engine of this project now, so do nothing here. ${held.why}`];
  if (place !== 'usual' || held.lock?.state !== 'held') return { actions: [], heartbeat: 'run', notes };
  const ends = now + (lockEnds(held.lock) - held.now) + LOCK_SPARE_MINUTES * MINUTE;
  const at = new Date(held.do === 'ask' ? now + 2 * LOCK_LOOK_MINUTES * MINUTE : Math.max(ends, now + LOCK_LOOK_MINUTES * MINUTE)).toISOString();
  return { actions: [{ do: 'come-back', at, key: `crew-back:${repo}:${at}`, why: held.why }], heartbeat: 'run', notes };
}

/** The plan for a machine that is set not to run the project (`crew engine --place none`), whoever asks. */
export const planNoPlace = () => ({ actions: [], heartbeat: 'pause', notes: ['This machine is set not to run this project (`crew engine --place none`), so do nothing here.'] });

/** Whether a machine that runs a project alone finds another holding the engine all the same: it was set up on one side only. */
export const heldElsewhere = ({ lock, id, now }) => lock?.state === 'held' && lock.id !== id && now < lockEnds(lock) + LOCK_SPARE_MINUTES * MINUTE;

/**
 * Whether the agent of a run was started under another machine that held the engine, so that this one can neither look at it
 * nor stop it. `engine` is who holds it now: `{ id, place, since }`, null without a second machine. A run from before there
 * were two says nothing of it, and is the usual machine's.
 *
 * Such an agent may be gone with its machine, or go on and hand in: nobody can tell. So its work is left to it for the time
 * limit of its role, counted from when this machine took over, and then starts anew, from what was pushed. An agent that
 * hands in after that is refused (`takenOver`).
 */
export const startedElsewhere = (run, engine) => Boolean(engine && run) && (run.by ? run.by !== engine.id : engine.place === 'stand-in' && Date.parse(run.at) < Date.parse(engine.since));

/**
 * Why the agent that hands in a task is no longer the one it belongs to, or null. `runs` and `stopped` are the task's markers,
 * oldest first, `mine` what its folder says of it (`{ run, at, by }`: when its work was reserved, when its brief was read and
 * under which machine it was started; null when nothing does) and `me` what this machine is called in the markers of a
 * project whose engine two machines share, else null. That says something only of an agent nothing else is known of, and
 * that runs where it was started: the machine a worker was sent to (`machine.hosts`) may be the stand-in as well.
 * `lost` are the markers that gave an agent up because its machine did not answer or (`gaveWay`) to make room for other work, and `thread` the one it runs in
 * (`wasReplaced`). Without those and without a second machine for the engine it is never so: the engine looks at an agent
 * before it gives its task to another.
 */
export function takenOver({ runs = [], stopped = [], lost = [], mine = null, me = null, thread = null }) {
  const its = runs.filter((r) => r.role === 'worker' || r.role === 'rework');
  if (wasReplaced({ runs: its, lost, mine, thread }) && last(lost).gaveWay) return 'it was given back to make room for other work, and somebody goes on later from what was pushed';
  if (wasReplaced({ runs: its, lost, mine, thread })) return 'another worker has it now: the machine you run on did not answer for too long, so your work was given to another, who goes on from what was pushed';
  if (wasReplaced({ runs: its, lost: stopped.filter((s) => s.lost), mine, thread })) return 'the task was cancelled while the machine you run on did not answer';
  const newest = last(its);
  if (!newest?.by) return null;
  const from = Date.parse(mine?.run ?? mine?.at ?? '');
  const under = mine?.by ?? its.find((r) => r.at === mine?.run)?.by ?? (newest.host ? null : me);
  const other = its.some((r) => r.role === 'worker' && !r.ref && r.by && Date.parse(r.at) > from) || (under !== null && newest.by !== under);
  if (other) return 'another worker has it now: the machine that ran you was off or could not be reached for longer than a worker may be silent, and the work was started anew';
  return stopped.some((s) => Date.parse(s.at) > from) ? 'the task was cancelled while the machine that ran you could not be reached' : null;
}

/**
 * Whether the agent that hands in was given up because its machine did not answer, by the markers that did so (`lost`), each
 * later than the run it gave up and earlier than any that took its place. Its own thread says best which run is its
 * (`runs`, those of its role). One that was never recorded goes by what its folder says (`mine`, see `takenOver`): when its
 * work was reserved, by the engine's clock, or else when it read its brief, by the clock of its own machine. That one may
 * differ, and whoever took the work over read its brief right after the marker, so it must have been well before.
 */
export function wasReplaced({ runs = [], lost = [], mine = null, thread = null }) {
  const own = thread ? runs.findLast((r) => r.thread === thread) : null;
  if (own) return lost.some((l) => Date.parse(l.at) > Date.parse(own.at));
  const from = Date.parse(mine?.run ?? mine?.at ?? '') + (mine?.run ? 0 : CLOCKS_DIFFER_MINUTES * MINUTE);
  return lost.some((l) => Date.parse(l.at) > from);
}

/**
 * What a report on a job is, by who hands it in: `hand-in` from the worker that is on it; `record` from one that stopped to
 * ask the owner, which says what it did and is never reviewed; `other` from one whose job another worker has by now; null when
 * there is no worker whose report it could be. `runs` and `asked` are the job's markers (`run`, `worker-asked`), oldest first,
 * `working` whether it is in progress, `mine` and `thread` as `takenOver` takes them. Every new worker begins with a
 * reservation, a run without a `ref`, so one later than the reporter's own work is somebody else's. Of a job in progress it is
 * no matter that nothing is known of the reporter; a record is taken only from the worker that had the job.
 */
export function jobReportIs({ runs = [], asked = [], working, mine = null, thread = null }) {
  const its = runs.filter((r) => r.role === 'worker' || r.role === 'rework');
  const reservation = its.findLast((r) => r.role === 'worker' && !r.ref);
  const own = thread ? its.findLast((r) => r.thread === thread) : null;
  const known = [own?.at, mine?.run ?? mine?.at].map((at) => Date.parse(at ?? '')).filter(Number.isFinite);
  const since = known.length ? Math.max(...known) : null;
  if (since !== null && reservation && Date.parse(reservation.at) > since) return 'other';
  if (working) return 'hand-in';
  const begun = reservation ?? its[0];
  return since !== null && begun && asked.some((a) => Date.parse(a.at) > Date.parse(begun.at)) ? 'record' : null;
}

/** Every agent of a project's count, on this machine and on others. */
const allAgents = (row) => row.agents + Object.values(row.hosts ?? {}).reduce((sum, n) => sum + n, 0);

/**
 * What the other projects on this machine run, from the counts their engines wrote into their records
 * (`{ repo, running: { agents, at, heartbeatMinutes } }`, see `runningCounts` in lib/state.mjs). Each engine plans
 * alone, so these counts are the only way one project can know what the others take. A count older than three of that
 * project's heartbeats (`staleAfterMinutes`) while agents are still counted means its engine is not ticking: it is
 * counted as zero and listed as stale, so a dead engine or a one-off trial does not hold the machine's room. `slug` is
 * the project asking, which is left out; null leaves out none. `agents` run on this machine; `hosts` is what they run
 * on each other one, by its environment id, held to that machine's own limit. `workers` and `reviewers` are how many of
 * `agents` are those (all are workers in a count from before they were told apart), and `recent` the agents that started
 * in the last minutes anywhere (see "how full a machine is"); each is left out when there are none. `first` names the
 * projects whose line is stopped and whose after-merge steps wait for a place here (see "a stopped line goes first").
 * Two are for idle work: `idle` names the projects that run some here, and `waitsHere` those in which other work waits for a
 * place or memory on this machine, `{ repo, for, wants }` (`wantsOf`).
 */
export function othersRunning(records, slug, now) {
  const counted = [];
  const stale = [];
  const hosts = {};
  const kinds = { workers: 0, reviewers: 0 };
  const recent = [];
  const first = [];
  const [idle, waitsHere] = [[], []];
  for (const r of records ?? []) {
    if (r.repo === slug || !r.running) continue;
    const row = { repo: r.repo, agents: r.running.agents ?? 0, at: r.running.at ?? null, ...(r.running.hosts ? { hosts: r.running.hosts } : {}) };
    // A time that does not parse is as good as none: it cannot show the engine is alive. A count of zero holds no
    // room, however old.
    const age = row.at == null ? NaN : (now - Date.parse(row.at)) / MINUTE;
    // Also of a project that runs nothing: an engine that has stopped must not keep a place empty for ever.
    if (r.running.lineWaits && age <= staleAfterMinutes(r.running.heartbeatMinutes)) first.push(r.repo);
    if (age <= staleAfterMinutes(r.running.heartbeatMinutes)) {
      if (r.running.idle) idle.push(r.repo);
      if (r.running.waitsHere?.length) waitsHere.push({ repo: r.repo, for: r.running.waitsHere, wants: r.running.wants ?? null });
    }
    if (allAgents(row) && (Number.isNaN(age) || age > staleAfterMinutes(r.running.heartbeatMinutes))) stale.push(row);
    else {
      counted.push(row);
      kinds.workers += r.running.workers ?? row.agents;
      kinds.reviewers += r.running.reviewers ?? 0;
      recent.push(...(r.running.recent ?? []));
      for (const [id, n] of Object.entries(row.hosts ?? {})) hosts[id] = (hosts[id] ?? 0) + n;
    }
  }
  const some = Object.fromEntries(Object.entries(kinds).filter(([, n]) => n));
  return { agents: counted.reduce((sum, r) => sum + r.agents, 0), ...some, ...(recent.length ? { recent } : {}), ...(Object.keys(hosts).length ? { hosts } : {}), ...(first.length ? { first } : {}), ...(idle.length ? { idle } : {}), ...(waitsHere.length ? { waitsHere } : {}), counted, stale };
}

// ---- places that are taken before their agents start ---------------------------------------------------------------------
//
// The projects of a machine are looked at side by side, so two plans may want its last place at the same moment. Each is
// therefore made with the counts as they are then, and its own written down before another is made (`tick` in
// bin/crew.mjs): from then on the places of the agents it is to start are taken. The count also names those the program has
// not begun to fill (`taken`), so that they are given back when it never does. One it has begun to fill stays taken until
// the project's next plan, which sees on the board what came of it, unless the start is known to have failed.

/** The key of the place an action starts its agent in, as in `taking` and `placing` of the plan, or null. */
export function placeKey(a) {
  if (a.do === 'start' || a.do === 'rework') return `worker:${a.issue}`;
  if (a.do === 'review') return `reviewer:${a.job ? `job-${a.issue}` : a.pr}`;
  return ['after-merge', 'round', 'hunt'].includes(a.do) ? a.do : null;
}

/**
 * A project's count of running agents (`recordRunning` in lib/state.mjs) without the places in `list`, which nobody fills:
 * `{ role, on, from }`, `on` the environment id of the machine, null for this one. `from`, where there is one, is the
 * machine on which the work had a place already: it has that again.
 */
export function withoutPlaces(running, list) {
  const next = { ...running, hosts: { ...running.hosts }, recent: [...(running.recent ?? [])] };
  const add = (on, role, n) => {
    if (on !== null) next.hosts[on] = Math.max(0, (next.hosts[on] ?? 0) + n);
    else {
      next.agents = Math.max(0, next.agents + n);
      const kind = { worker: 'workers', reviewer: 'reviewers' }[role];
      if (kind && next[kind] != null) next[kind] = Math.max(0, next[kind] + n);
    }
  };
  for (const { role, on, from, idle } of list) {
    add(on, role, -1);
    if (idle && next.idle) next.idle -= 1;
    if (from !== undefined) add(from, role, 1);
    // Nor does it need memory any more. Those of the plan carry the time of the count.
    const i = next.recent.findIndex((r) => r.at === running.at && (r.on ?? null) === on && r.role === ({ 'after-merge': 'worker', hunter: 'reviewer' }[role] ?? role));
    if (i >= 0) next.recent.splice(i, 1);
  }
  for (const [id, n] of Object.entries(next.hosts)) if (!n) delete next.hosts[id];
  if (!Object.keys(next.hosts).length) delete next.hosts;
  if (!running.recent) delete next.recent;
  if (!next.idle) delete next.idle;
  return next;
}

// ---- a stopped line goes first --------------------------------------------------------------------------------------
//
// While a project's branch is broken nearly all its work waits for one run of its after-merge steps, and that run takes a
// place on this machine, where the agents of other projects may hold all of them. So a project whose steps found no place
// here says so beside its count of agents (`lineWaits`), and every other project then leaves one place free for each that
// does, whatever it wants to start here. Only a place on this machine: the steps run nowhere else. A project whose own
// line is stopped leaves none for its own steps, or two such projects would wait for each other.
//
// A project may also name CI workflows that open the line without an agent (`lineOpeners` in lib/model.mjs).

/** Whether the branch is broken, from where the after-merge steps stand: `{ state: 'ok' | 'broken', sha, note }` or null. */
export const lineOf = (am) =>
  !am ? null : am.state === 'success' ? { state: 'ok', sha: am.sha } : am.state === AFTER_MERGE_BROKEN ? { state: AFTER_MERGE_BROKEN, sha: am.sha, note: am.note ?? null } : (am.line ?? null);

/**
 * The closed task that was to mend the broken commit of `line`, or null. `repairs` are the closed tasks with a `fix-main`
 * key, as `{ number, sha, closedAt }`, `sha` the commit each was filed for. One for this commit counts, and so does one for
 * an earlier commit that closed after the next commit (`line.nextAt`) was made: the branch was still broken when this
 * one's steps ran, and that repair landed on top of it. One that closed before is in the broken commit, and did not mend it.
 */
export const repairOf = (line, repairs = []) =>
  (repairs ?? []).find((r) => r.sha === line.sha || (line.nextAt && Date.parse(r.closedAt) >= Date.parse(line.nextAt))) ?? null;

/**
 * How the checks a project named stand on the newest commit of its stopped branch: `{ state, sha, names, owed, failed,
 * pending }`, or null when they have no say. `state`: `green` (all passed: the line may open), `pending` (one runs or has
 * not begun), `failed`, `unknown` (they cannot be read) or `unnamed` (the section names none). They have no say while no
 * line is stopped, on the very commit whose steps found it broken (its verdict stands until a later commit is good), and
 * while an agent is at work on the head's steps, which gives the result itself.
 *
 * Only runs on that commit count: green on an older one says nothing of what was merged since. Of one workflow started
 * several times for the same reason the newest counts; one that failed for any reason keeps the line closed.
 */
export function lineOpening(am, now, startLimit = DEFAULT_CONFIG.startTimeoutMinutes) {
  const line = lineOf(am);
  if (!am?.opening || !am.sha || line?.state !== AFTER_MERGE_BROKEN || line.sha === am.sha) return null;
  if (am.state === 'running' && !(am.reserved && reservationLapsed(am.at, now, startLimit))) return null;
  const { names, owed, runs } = am.opening;
  const of = (state, more = {}) => ({ state, sha: am.sha, names, owed, failed: [], pending: [], ...more });
  if (!names.length) return of('unnamed');
  if (!runs) return of('unknown');
  const stateOf = (name) => {
    const newest = new Map();
    for (const run of runs.filter((x) => x.name === name && x.sha === am.sha)) {
      const key = `${run.workflow} ${run.event}`;
      if (!(newest.get(key)?.number > run.number)) newest.set(key, run);
    }
    const states = [...newest.values()].map((x) => x.state);
    if (states.includes('failed')) return 'failed';
    return states.length && states.every((s) => s === 'green') ? 'green' : 'pending';
  };
  const those = (state) => names.filter((n) => stateOf(n) === state);
  const [failed, pending] = [those('failed'), those('pending')];
  return of(failed.length ? 'failed' : pending.length ? 'pending' : 'green', { failed, pending });
}

// ---- other machines (`machine.hosts`, lib/hosts.mjs) ---------------------------------------------------------------
//
// One machine runs out of memory long before it runs out of work, so workers, reviewers and manager rounds may also run
// on another machine of the owner's. The engine, the board and the merging stay here. What runs there comes on top of
// what runs here: the project's own limits and `machine.maxAgents` count only the agents here, and each host has limits
// of its own. What is about the project's spending holds for all machines together: `maxStartsPerDay`, a pause, and a
// limit set with `crew limit`. A run on a host carries the host's opaque tag in its marker (`host`), which only this
// machine can read; a run without one is here.

/** How long a host that did not answer (`crew host down`) is left out when nothing is heard of it since. */
export const HOST_DOWN_MINUTES = 30;

/**
 * How long it is left out at least. One failed start says little: after this the engine asks for its load, and once
 * that came the host is in use again. Not sooner, or one tick could try and fail there over and over.
 */
export const HOST_REST_MINUTES = 2;

const restsStill = (host, now) => now - Date.parse(host.down) < HOST_REST_MINUTES * MINUTE;

/** Whether a host is left out now. `down` is when it was marked, or null; `load` the last reading of its load. */
export const hostIsDown = (host, now) => {
  if (host.down == null || !(now - Date.parse(host.down) < HOST_DOWN_MINUTES * MINUTE)) return false;
  return restsStill(host, now) || !(Date.parse(host.load?.at) > Date.parse(host.down));
};

/** Whether anything new may still start on a host: its `until` has not come yet. */
export const hostInDate = (host, now) => host.until == null || now < Date.parse(host.until);

// A host may also go away while agents are at work on it: it is closed, taken along, or loses its network. A failed look says
// little, but one that gives no answer for a while without a break (`machine.awayAfterMinutes`) has its agents counted as
// lost: their work is put back and starts elsewhere, from what was pushed. That is judged only from times at which it was
// really asked. This machine may have slept, and then nobody knows how the host was: a gap between two failed readings
// begins the count anew. When it is this machine that has no network, GitHub cannot be read either, and no host is asked.
//
// Such an agent may go on all the same, or wake up with its machine. The board says that it was given up (`lost` in its
// `release` or `review-cleared` marker), so what it hands in is refused (`takenOver`), and once the host answers it is
// stopped (`stop-lost`).

/** The longest time between two failed readings of a host in which it counts as silent. Below what may be set. */
export const HOST_GAP_MINUTES = HOST_AWAY_LEAST;

/** After how many minutes the program looks again while agents are at work on a host, and while one of those is silent. */
export const HOST_LOOK_MINUTES = 10;
export const HOST_SILENT_MINUTES = 6;

/** For how many days an agent that was given up with its machine is still stopped when that comes back. */
export const LOST_KEPT_DAYS = 7;

const followsOn = (silence, now) => Boolean(silence) && now >= Date.parse(silence.last) && now - Date.parse(silence.last) < HOST_GAP_MINUTES * MINUTE;

/** A host's silence after another reading that failed at `at`: `{ from, last }`, the first and last of those in a row. */
export const silenceAfter = (before, at) => ({ from: followsOn(before, Date.parse(at)) ? before.from : at, last: at });

/** Whether a host has given no answer for `minutes` without a break, so that its agents count as lost. */
export const hostIsAway = (host, now, minutes = HOST_AWAY_MINUTES) => followsOn(host.silence, now) && Date.parse(host.silence.last) - Date.parse(host.silence.from) >= minutes * MINUTE;

/** Why work is put back whose worker was lost with its machine, for the board: which machine that is, it does not say. */
const lostWords = (minutes) => `The machine of its worker has not answered for ${minutes} minutes. Another worker goes on from what was pushed.`;

/** Whether anything new may start on a host as far as its owner is concerned: in date, and not told to leave (`crew host leave`). */
const hostIsOpen = (host, now) => hostInDate(host, now) && !host.left;

/** What a host's settings say about a project, or null when it does not serve it. GitHub's names ignore case. */
export const hostProject = (host, repo) => Object.entries(host.projects ?? {}).find(([name]) => name.toLowerCase() === String(repo ?? '').toLowerCase())?.[1] ?? null;

// The machine of a run whose tag this machine cannot read: another engine's, or one taken out of the settings.
const UNKNOWN_HOST = { name: null, environmentId: null };
// That of a run another machine started while it held the engine (`startedElsewhere`).
const OTHER_ENGINE = { name: null, environmentId: null };

/**
 * What the engine needs to start an agent for `role` on a host, with nothing left to work out: `target` for
 * `delegate_task`, or for a manager round `launch`, the matching fields of `t3_thread_launch`. The model is the host's
 * for that role, since provider names differ between machines: the one this project has for it there, else the
 * host's own. Without either it is the one the role has here (`models`).
 */
function startOn(host, repo, role, models) {
  const own = hostProject(host, repo);
  const at = { environmentId: host.environmentId, projectId: own.projectId };
  const pick = (m) => (role === 'round' ? (m?.manager ?? m?.worker) : m?.[role]) ?? null;
  const there = { ...host.models, ...Object.fromEntries(Object.entries(own.models ?? {}).filter(([, v]) => v)) };
  const m = pick(there) ?? pick(models);
  const options = m?.effort ? { options: { effort: m.effort } } : {};
  if (role === 'round') return { host: host.name, launch: { ...at, ...(m ? { modelSelection: { instanceId: m.provider, model: m.model, ...options } } : {}) } };
  return { host: host.name, target: { ...at, ...(m ? { providerInstanceId: m.provider, model: m.model, ...options } : {}) } };
}

// ---- how full a machine is ------------------------------------------------------------------------------------------
//
// Limits on numbers of agents say what a machine may carry, not what it has left: what else runs there, and what each
// agent runs, differs by the hour. So a new agent goes to the machine with the most memory to spare at that moment, and
// none to one that is full. The engine reads each host's load (`crew next --load`, lib/load.mjs), this machine is
// measured by crew itself. A reading is only so good: an agent that started a moment ago does not show in it yet, so
// what it is expected to need is taken off until it does. A machine without a fresh reading is judged by the fixed
// numbers alone.

/** How old a reading of a machine's load may be to go by. */
export const LOAD_FRESH_MINUTES = 5;

/** How long after its start an agent may still take more memory than a reading shows. */
export const SETTLE_MINUTES = 10;

/** Below this much free disk a machine is full: a worktree with what it installs can take gigabytes. */
export const LOW_DISK_GB = 10;

/** Machines whose room differs by less than this have the same: a reading moves by as much from one minute to the next. */
export const EQUAL_GB = 1;

/** A reading of a machine's load, or null when there is none to go by any more. */
export const freshLoad = (reading, now) => (reading && now - Date.parse(reading.at) < LOAD_FRESH_MINUTES * MINUTE ? reading : null);

/**
 * The memory that must stay free on a machine, in GB: what its owner set (`minFreeGb`), else a share of what it has, so
 * that it fits a small machine and a large one. The share is higher on this machine, which its owner works on.
 */
export function reserveOf(minFreeGb, reading, main) {
  if (minFreeGb != null) return minFreeGb;
  const [share, most] = main ? [0.15, 6] : [0.08, 4];
  return Math.round(Math.min(most, share * (reading?.memoryTotalGb ?? most / share)) * 10) / 10;
}

/** What the agents in `recent` that a reading of machine `on` (an environment id, null: this one) cannot show yet will need, in GB. */
export const soonTaken = (recent, on, reading, needGb = NEED_GB) =>
  (recent ?? []).filter((r) => (r.on ?? null) === on && Date.parse(r.at) > Date.parse(reading.at) - SETTLE_MINUTES * MINUTE).reduce((sum, r) => sum + (needGb[r.role] ?? needGb.worker), 0);

/**
 * How full a machine is, from a fresh reading: `left`, the memory it has to spare above its reserve once the agents that
 * just started have taken theirs (`soon`), and `full`, why nothing starts there, or null. A `minFreeGb` of 0 is an
 * owner's word that nothing is to be held for the machine's load.
 */
export function roomOf({ reading, minFreeGb = null, main = false, soon = 0 }) {
  const reserve = reserveOf(minFreeGb, reading, main);
  const left = reading.memoryAvailableGb - soon - reserve;
  const severe = Object.entries(reading.pressure ?? {}).filter(([, level]) => level === 'severe').map(([kind]) => kind);
  const why =
    left < 0
      ? `${gb(reading.memoryAvailableGb)} of memory is free${soon ? `, less ${gb(soon)} for agents that just started` : ''}, and ${gb(reserve)} is to stay free`
      : reading.diskFreeGb < LOW_DISK_GB
        ? `only ${gb(reading.diskFreeGb)} of disk is free`
        : severe.length
          ? `work there stalls for lack of ${severe.join(' and ')}`
          : null;
  return { reserve, left, full: minFreeGb === 0 ? null : why };
}

const gb = (n) => `${n.toFixed(1)} GB`;

/**
 * Which of the machines that may take an agent gets it: the index in `rooms` (what each has `left`, null when it is not
 * known), which are in the owner's order. The one with most room, or the first of those that have as much. When one's
 * room is not known they cannot be compared, and the first is taken, as it was before crew looked at load.
 */
export function mostRoom(rooms) {
  if (rooms.some((r) => r == null)) return 0;
  const most = Math.max(...rooms);
  return rooms.findIndex((r) => r > most - EQUAL_GB);
}

/**
 * Whether a recurring chore (`.crew/chores.json`, see lib/chores.mjs) is due. `filed` lists the tasks that carry a
 * chore's key: `{ key, open, createdAt }`. Due when no open task carries this chore's key and the newest that does was
 * created at least `every` ago, or none ever was. Measured from when the last one was filed, not from when it was done,
 * so a chore that took a while to get through still comes back on its own rhythm.
 */
export function choreDue(chore, filed, now) {
  const mine = (filed ?? []).filter((f) => f.key === chore.key);
  if (mine.some((f) => f.open)) return false;
  const times = mine.map((f) => Date.parse(f.createdAt)).filter((t) => !Number.isNaN(t));
  return !times.length || now - Math.max(...times) >= chore.everyMs;
}

/**
 * What the engine sends into a worker's thread for `crew steer`: the manager's words, with enough around them that a
 * worker deep in its task knows where they come from and what to do with them.
 */
export const steerMessage = (issue, text) =>
  [
    `New directions for task #${issue}, from the manager, passed on by the engine.`,
    `Follow them over what you were doing. The task's brief has been updated to match: read it again with \`crew show ${issue}\`. Say in your pull request that you followed these directions.`,
    '',
    String(text ?? '').trim(),
  ].join('\n');

// Reserve first. Every action that starts an agent or a thread is reserved by a `crew` command before it starts, and
// recorded with the agent's or thread's id after. The reservation is what refuses a second taker: two engine turns
// that overlap (GitHub's listings lag by seconds, and a slow command can cut a turn in two) both see the action as
// due, and only the first to reserve it goes on. A holder is null when the action is free, else
// `{ at, ref, thread, reserved }`, where `reserved` is true while no id has been recorded yet.

/** How long a question reserved by `crew asked` waits for its thread to be recorded before it is asked again. */
export const ASK_RESERVATION_MINUTES = 30;

/**
 * Whether a reservation may be made: the action is free, or `completing` (the call that records the id) finds the
 * reservation that call's own turn made a moment ago. Anything else is someone else's.
 */
export const mayReserve = (holder, completing) => !holder || Boolean(completing && holder.reserved);

/**
 * The `asked` markers of a question that still count: without a reservation that lost to another turn's (`lost` names its
 * `id`), and without what came before the question was handed back (`cleared`).
 */
function standingAsks(asks) {
  const lost = new Set((asks ?? []).map((m) => m.lost).filter(Boolean));
  const left = (asks ?? []).filter((m) => !m.lost && !(m.id && lost.has(m.id)));
  return left.slice(left.findLastIndex((m) => m.cleared) + 1);
}

/** The reservations of a question that may still have a turn at work on them: made since it was last shown or handed back, and not lapsed. */
function openReservations(asks, now, limit = ASK_RESERVATION_MINUTES) {
  const marks = standingAsks(asks);
  return marks.slice(marks.findLastIndex((m) => !m.reserved || m.thread || m.here) + 1).filter((m) => !(minutesSince(now, m.at) > limit));
}

/**
 * The reservation that goes first among all open questions of a project, or null. A project has one chat for its questions,
 * so one turn at a time may open it or write in it, whatever questions it has: two that see different ones would open two.
 * `questions` are `{ number, labels, asks }`, each of `asks` with `posted` (GitHub's time for its comment) and `order` (the
 * comment's id, for two in one second) where they were read for this. GitHub's order decides, not the clocks of two machines.
 */
export function firstReservation(questions, now) {
  const all = questions.filter((q) => q.labels.includes('asked')).flatMap((q) => openReservations(q.asks, now).map((m) => ({ ...m, question: q.number })));
  const time = (m) => Date.parse(m.posted ?? m.at);
  return all.sort((a, b) => time(a) - time(b) || (a.order ?? 0) - (b.order ?? 0))[0] ?? null;
}

// ---- the one chat with a project's open questions ---------------------------------------------------------------------
//
// The owner finds every open question in one chat. Which one that is stands on the questions themselves (`thread` of their
// newest `asked` marker), and whether it is still open only T3 Code knows, so a look asks it for the project's threads.

/** The title of that chat. Threads are found by it too, so it stays the same. */
export const questionsTitle = (repo) => `Questions for you · ${repo.split('/').pop()}`;

/** The threads that open questions were last put to the owner in, the newest first. */
export function questionChats(questions, asks = {}) {
  const marks = questions.map((q) => last(standingAsks(asks[q.number]))).filter((m) => m?.thread);
  return [...new Set(marks.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((m) => m.thread))];
}

/**
 * The chat a new question goes to, or null when a new one is to be opened. `threads` are the project's, as T3 Code lists
 * them; `chats` those the board names (`questionChats`). One that is settled, or not there any more, is over. One the board
 * does not name is found by its title: a look that was cut off may have opened it and not recorded it.
 */
export function openChat(threads, { chats = [], title }) {
  const open = threads.filter((t) => !t.settled);
  const named = chats.map((id) => open.find((t) => t.threadId === id)).find(Boolean);
  return named ?? open.filter((t) => t.title === title).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ?? null;
}

/**
 * Who holds a question (`labels`, and `asks`: its `asked` markers, oldest first). Without the `asked` label it is
 * free. A reservation whose thread was never recorded frees itself after `limit` minutes, as a claimed task without a
 * worker does. A label without a marker was set by hand or before markers: it holds, since nobody can say when.
 */
export function questionHolder({ labels = [], asks = [] }, now, limit = ASK_RESERVATION_MINUTES) {
  if (!labels.includes('asked')) return null;
  const mark = last(standingAsks(asks));
  if (!mark && asks?.length) return null;
  // Left on the board for the owner (`crew asked --on-board`): nobody has shown it.
  if (mark?.board) return null;
  if (!mark) return { at: null, ref: null, thread: null, reserved: false };
  const reserved = Boolean(mark.reserved) && !mark.thread && !mark.here;
  if (reserved && minutesSince(now, mark.at) > limit) return null;
  return { at: mark.at ?? null, ref: null, thread: mark.thread ?? null, reserved };
}

// ---- questions crew decides by itself (`decideAfterHours`) ----------------------------------------------------------
//
// A question can hold a project up for days when the owner is away. Where the owner switched it on, a question whose
// recommended option can be undone is decided once they had it before them for so many hours: a manager, in a thread of
// its own, takes that option and records it, or leaves the question to the owner. What a question must say for that, and
// what is never decided so, is lib/decide.mjs's. Its markers are on the question: `deciding`, when the thread is
// reserved and when it is recorded, and `decide-left`, when the manager left it to the owner.

const HOUR = 60 * MINUTE;

/**
 * Where a question stands on being decided by crew. `q` is `{ number, title, body, labels, editedAt }`, `record` its
 * markers `{ asks, starts, left }`, `hours` the setting in force (`decideAfter`), `jobs` the open jobs that depend on it.
 * `state` is:
 *   fixed     it does not say that its recommended option can be undone, so it always waits
 *   off       the owner did not switch this on
 *   refused   it says so, but may not (`undoProblem`), or a job waits for it
 *   left      a manager looked at it and left it to the owner
 *   unseen    it is not before the owner now, or nobody can say since when
 *   counting  the hours run, until `at` (milliseconds)
 *   over      they are over: `after` how many whole hours, with `how` to undo it, `holder` who is deciding it now, and
 *             `tries`, how many threads were opened for it
 * and `why` says in words why crew does not decide it, for all but the last. The hours count from when it was last shown,
 * so the time between a chat it was asked in and the next one does not count, and anew when its text was edited since:
 * the owner has not seen that text.
 */
export function decisionOf(q, { hours = null, record = {}, jobs = [] } = {}, now, { startLimit = DEFAULT_CONFIG.startTimeoutMinutes, limit = DEFAULT_CONFIG.managerRoundTimeoutMinutes } = {}) {
  const undo = undoOf(q);
  if (!undo.yes) return { state: 'fixed', why: 'it does not say that its recommended option can be undone, so it waits for the owner' };
  if (hours == null) return { state: 'off', why: 'deciding without the owner is not switched on here (`decideAfterHours`)' };
  const problem = undoProblem(undo);
  if (problem) return { state: 'refused', why: problem };
  if (jobs.length) return { state: 'refused', why: `Job ${jobs.map((n) => `#${n}`).join(', ')} waits for it, and a job takes the answer for the owner's approval.` };
  if (last(record.left ?? [])) return { state: 'left', why: 'a manager looked at it and left it to the owner' };
  const shown = questionHolder({ labels: q.labels, asks: record.asks }, now);
  const seen = shown && !shown.reserved ? Math.max(Date.parse(shown.at ?? ''), q.editedAt ? Date.parse(q.editedAt) : -Infinity) : NaN;
  if (Number.isNaN(seen)) return { state: 'unseen', why: 'the owner has not been shown it, or nothing says when' };
  const at = seen + hours * HOUR;
  if (now < at) return { state: 'counting', at, why: `the owner has until ${utc(at)} to answer it` };
  const starts = (record.starts ?? []).filter((s) => Date.parse(s.at) >= seen);
  const run = last(starts);
  const over = !run || (run.thread ? minutesSince(now, run.at) > limit : reservationLapsed(run.at, now, startLimit));
  const holder = over ? null : { at: run.at, ref: null, thread: run.thread ?? null, reserved: !run.thread };
  return { state: 'over', at, after: Math.floor((now - seen) / HOUR), how: undo.how, holder, tries: starts.filter((s) => s.thread).length };
}

/**
 * Whether a reservation made at `at` whose agent was never recorded has lapsed: `startLimit` minutes (the project's
 * `startTimeoutMinutes`) have passed. A reservation is not work under way, so it does not get the agent's own time
 * limit, which a project may set to hours: the reserving call may have reached GitHub and still failed for its caller
 * (a network timeout), and nobody else will start the agent. The holders below and the planner both judge by this one
 * rule, so the planner plans an action again exactly when the `crew` command that reserves it accepts it again. A time
 * that does not parse has lapsed: nothing shows the reservation is recent.
 */
export const reservationLapsed = (at, now, startLimit) => !(now - Date.parse(at) < startLimit * MINUTE);

/** How much later than a run's marker its status may be dated, by clocks that differ (`currentReviewRun`). */
const CLOCKS_DIFFER_MINUTES = 5;

/**
 * The reviewer run the review of a pull request's head commit stands on now, or null: the newest one on that commit, or
 * the reservation a pending status stands for on its own. `crew review-start` sets that status and then writes the run
 * marker, and the second call can fail. Such a status is a reservation like any other (no `ref`), made when it was
 * set, with `half: true`. It stands on its own when the commit has no run, or when it is clearly later than the newest
 * run and that run recorded a reviewer (its record is written right after the status, so that reviewer was cleared or
 * ran out of time since) or ended with a verdict before the status was set. Clearly: GitHub dates the status and the
 * machine the markers. On a machine whose clock is behind, a review's own status looks later than its quick verdict, and
 * that verdict must still count. A status later than a reservation is that reservation's: `review-start --ref` sets it
 * again before it records the reviewer, however long starting that one took.
 */
export function currentReviewRun({ sha, review = null, reviewRuns = [], verdicts = [] }) {
  const run = last((reviewRuns ?? []).filter((r) => r.sha === sha));
  if (review?.state?.toUpperCase() !== 'PENDING') return run;
  const half = { role: 'reviewer', ref: null, sha, at: review.at ?? null, half: true };
  if (!run) return half;
  const [began, set] = [Date.parse(run.at), Date.parse(review.at)];
  if (!(set - began > CLOCKS_DIFFER_MINUTES * MINUTE)) return run;
  const ended = (verdicts ?? []).some((v) => v.sha === sha && Date.parse(v.at) >= began && Date.parse(v.at) < set);
  return run.ref || ended ? half : run;
}

/**
 * Who holds the review of commit `sha`: the newest reviewer run on it (`crew review-start`), or a pending status that
 * is a reservation of its own (`currentReviewRun`), unless it is older than `limit` minutes, `crew review-clear` set
 * the `error` status after it (`status`: `{ state, at }` of the review status on that commit, or null), or a verdict on
 * that commit came after it (`verdicts`: the pull request's verdict markers): that review is over, and a commit handed
 * in again after a reject (`handedInAgain`) can be reviewed anew.
 * A run that recorded no reviewer (a reservation) holds for `startLimit` minutes only.
 */
export function reviewHolder({ sha, runs = [], status = null, verdicts = [] }, now, limit, startLimit = DEFAULT_CONFIG.startTimeoutMinutes) {
  const run = currentReviewRun({ sha, review: status, reviewRuns: (runs ?? []).filter((r) => r.role === 'reviewer'), verdicts });
  if (!run) return null;
  if (status?.state === 'error' && Date.parse(status.at) >= Date.parse(run.at)) return null;
  if ((verdicts ?? []).some((v) => v.sha === sha && Date.parse(v.at) >= Date.parse(run.at))) return null;
  if (minutesSince(now, run.at) > limit) return null;
  if (!run.ref && reservationLapsed(run.at, now, startLimit)) return null;
  return { at: run.at, ref: run.ref ?? null, thread: run.thread ?? null, reserved: !run.ref };
}

/**
 * Who holds the review of a job's report (`report`: its `at`): the newest reviewer run on that report (`crew
 * review-start --job`), unless it is older than `limit` minutes or `crew review-clear --job` came after it. `job` is
 * the job's record, as `readJob` reads it. The same rule as `reviewHolder`, with the report where the commit is.
 */
export function jobReviewHolder({ report, job = {} }, now, limit, startLimit = DEFAULT_CONFIG.startTimeoutMinutes) {
  const run = last((job.reviewRuns ?? []).filter((r) => r.report === report));
  if (!run) return null;
  const cleared = last(job.reviewCleared ?? []);
  if (cleared && Date.parse(cleared.at) >= Date.parse(run.at)) return null;
  if (minutesSince(now, run.at) > limit) return null;
  if (!run.ref && reservationLapsed(run.at, now, startLimit)) return null;
  return { at: run.at, ref: run.ref ?? null, thread: run.thread ?? null, reserved: !run.ref };
}

/**
 * Who holds the after-merge steps of commit `sha`: they are marked running (`status`, from `afterMergeStatus`) less
 * than `limit` minutes ago. `record` is this machine's note of the agent on them; without one for this commit, the
 * holder is unknown and is never taken for the caller's own reservation. Steps this machine reserved and never gave an
 * agent hold for `startLimit` minutes only, counted from the status, which is set when they are reserved.
 */
export function afterMergeHolder({ sha, status = null, record = null }, now, limit, startLimit = DEFAULT_CONFIG.startTimeoutMinutes) {
  if (status?.state !== 'running') return null;
  if (minutesSince(now, status.at) > limit) return null;
  const mine = record?.sha === sha ? record : null;
  const reserved = Boolean(mine) && !mine.ref;
  if (reserved && reservationLapsed(status.at, now, startLimit)) return null;
  return { at: status.at, ref: mine?.ref ?? null, thread: mine?.thread ?? null, reserved };
}

// ---- manager rounds ------------------------------------------------------------------------------------------------
//
// Only a manager turns a draft into a ready task, unblocks a blocked task or handles a note, and a manager exists only
// while the owner has a chat open. An owner who only answers questions would find the workers idle and drafts waiting.
// So when a worker slot would stay empty and drafts or blocked tasks wait, the engine starts a round: one agent with
// the manager's role that moves what it can and asks the owner the rest. Its markers live on an issue of its own
// (ROUNDS_LABEL in lib/model.mjs): `round` when reserved (`reserved: true`) and when its thread is recorded (`begun`
// naming the reservation), `round-done` when it reports done, with what the board held then (`basis`).
//
// A round that starts when a slot is already empty comes too late: the slot stays empty while it works. So one is also
// due while the workers are busy, once the stock is low (see "the stock" below) and something on the board holds it
// down that a round could move. It has a least time between rounds of its own (`stockRoundEveryMinutes`).
//
// And one is due at once for a task the crew could not get done (`crew escalate`): it is blocked, and only someone who
// has read it can mend its brief or put the question to the owner. That round waits for no idle worker and no interval,
// and comes once for each escalation. The same holds for what else nobody would hear of: a note left because a step of the
// program keeps failing (`crew flag --round`), and an issue labelled as a task that does not count because of who opened it.
// So is one for an issue that someone with write access filed by hand, without crew's labels: it is no task yet, and nobody
// would look at it. It is their own wish, so it waits for no interval (`unsortedDue`).
// The first comes once for each note. The second comes once for each issue, which every reservation of a round names
// (`outside`), and keeps to `managerRoundEveryMinutes`: a form can put the label on what anyone files, and nobody outside may
// have crew start one agent after another.

/**
 * Where manager rounds stand, from their markers (`readRounds`): `holder`, the round running or reserved now
 * (`{ at, ref, thread, reserved }`, as the other holders), or null; `lastStart`, when the newest round that really
 * started was recorded, and `lastBegun`, when it was reserved; `lastDone`, the newest `round-done` marker; and `basis`,
 * what the board held when the last started round ended, or null when it never reported done (it timed out, or none has
 * run). A round holds from its reservation until it reports done, or `limit` minutes pass (`managerRoundTimeoutMinutes`); a reservation with no
 * thread recorded holds for `startLimit` minutes only, and then does not count as a round that started. `outside`, where
 * there are any, are the issues that do not count because of who opened them which a started round was given; and
 * `sorted` the issues filed by hand that no other round comes for: given to one that reported done, or to two that did not.
 */
export function roundState({ runs = [], done = [] } = {}, now, limit = DEFAULT_CONFIG.managerRoundTimeoutMinutes, startLimit = DEFAULT_CONFIG.startTimeoutMinutes) {
  const recorded = (r) => !r.reserved && (r.thread || r.ref);
  const records = (runs ?? []).filter(recorded);
  const lastStart = last(records)?.at ?? null;
  const lastBegun = last(records)?.begun ?? lastStart;
  const lastDone = last(done ?? []);
  const basis = lastDone && (!lastStart || Date.parse(lastDone.at) >= Date.parse(lastStart)) ? (lastDone.basis ?? null) : null;
  const begin = last((runs ?? []).filter((r) => r.reserved));
  let holder = null;
  if (begin) {
    const record = last(records.filter((r) => r.begun === begin.at));
    const ended = (done ?? []).some((d) => Date.parse(d.at) >= Date.parse(begin.at));
    const over = record ? minutesSince(now, begin.at) > limit : reservationLapsed(begin.at, now, startLimit);
    const host = record?.host ?? begin.host;
    // Which of two machines that share the engine started it (`startedElsewhere`).
    const by = record?.by ?? begin.by;
    if (!ended && !over) holder = { at: begin.at, ref: record?.ref ?? null, thread: record?.thread ?? null, reserved: !record, ...(host ? { host } : {}), ...(by ? { by } : {}) };
  }
  // The last round ran on another machine, where nothing the owner says in its thread later can wake this engine.
  const away = Boolean(last(records)?.host);
  const outside = [...new Set((runs ?? []).filter((r) => r.reserved && records.some((x) => x.begun === r.at)).flatMap((r) => r.outside ?? []))];
  const begun = (runs ?? []).filter((r) => r.reserved);
  const given = new Map();
  begun.forEach((r, i) => {
    if (!records.some((x) => x.begun === r.at)) return;
    const until = Date.parse(begun[i + 1]?.at ?? '') || Infinity;
    const ended = (done ?? []).some((d) => Date.parse(d.at) >= Date.parse(r.at) && Date.parse(d.at) < until);
    for (const n of r.unsorted ?? []) given.set(n, (given.get(n) ?? 0) + (ended ? 2 : 1));
  });
  const sorted = [...given].filter(([, count]) => count >= 2).map(([n]) => n);
  return { holder, lastStart, lastBegun, lastDone: lastDone ?? null, basis, ...(away ? { away } : {}), ...(outside.length ? { outside } : {}), ...(sorted.length ? { sorted } : {}) };
}

// A short, stable fingerprint of a text: enough to tell that something changed, without keeping the text.
const fingerprint = (text) => {
  let h = 0x811c9dc5;
  for (const ch of String(text)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};

/**
 * What the board holds that a manager round works from, as `crew round done` records it: `open`, the numbers of the
 * open tasks and questions (one that is gone later was closed); `waiting`, each draft and blocked task as
 * `<number>:<fingerprint of its state, title and last edit>`; and `notes`, each open issue with a note for the manager
 * as `<number>:<fingerprint of its newest note's time>`; and `others`, the tasks that are neither draft nor blocked, as
 * `<number>:<fingerprint of its title and last edit>`. Those leave their state out: a task that starts, or is released,
 * says nothing new about how the work is cut. Idle work comes and goes without changing what a round can do, so there it is
 * only among what waits. `snap` is the board as lib/snapshot.mjs reads it.
 */
export function roundBasis(snap) {
  const issues = snap.issues ?? [];
  const open = issues.filter((i) => (i.kind === 'task' && !i.idle) || i.kind === 'question').map((i) => i.number).sort((a, b) => a - b);
  const waiting = issues
    .filter((i) => i.kind === 'task' && (i.state === 'draft' || i.state === 'blocked'))
    .map((t) => `${t.number}:${fingerprint([t.state, t.title, t.editedAt ?? t.createdAt ?? ''].join('\n'))}`)
    .sort();
  const notes = (snap.notes ?? []).map((n) => `${n.number}:${fingerprint(n.at ?? '')}`).sort();
  const others = issues
    .filter((i) => i.kind === 'task' && !i.idle && i.state !== 'draft' && i.state !== 'blocked')
    .map((t) => `${t.number}:${fingerprint([t.title, t.editedAt ?? t.createdAt ?? ''].join('\n'))}`)
    .sort();
  return { open, waiting, notes, others };
}

/**
 * The questions the owner answered that no manager round has seen: answered (`snap.answers`, `{ number, at }` as
 * lib/snapshot.mjs reads them) after the last round started, and, when that round reported done, after it did, as
 * what the board held then (its basis) includes an answer given while it ran. Any answer counts, whatever it was
 * about: a round is planned only while drafts or blocked tasks wait, and it reads for itself what the answer moves.
 * `rounds` is `roundState`. Returns their numbers, lowest first.
 */
export function answersSince(rounds, snap) {
  const started = rounds?.lastStart ? Date.parse(rounds.lastStart) : -Infinity;
  const ended = rounds?.basis && rounds.lastDone ? Date.parse(rounds.lastDone.at) : -Infinity;
  const since = Math.max(started, ended);
  return (snap.answers ?? [])
    .filter((a) => Date.parse(a.at) > since)
    .map((a) => a.number)
    .sort((a, b) => a - b);
}

/** How many runs of a job failed for certain: its reports that say so and that a reviewer confirmed (`readJob`). */
export const failuresOf = ({ reports = [], verdicts = [] } = {}) =>
  reports.filter((r) => r.result === 'failed' && last(verdicts.filter((v) => v.report === r.at))?.result === 'approve').length;

/**
 * Why job `n` is given up after its failure number `failures`, which is what the manager round goes by: most failures
 * are the round's to deal with, and every `maxAttempts`th is the owner's. Counting on after it, instead of from the
 * owner's answer, gives a job they want tried again as many tries as it had before. Without manager rounds nobody can
 * mend a job, so there the reason promises nothing.
 */
export function failureReason(n, failures, cfg) {
  const said = `Job #${n} reported that it failed, and a reviewer confirmed the report.`;
  if (cfg.managerRounds === false) return said;
  const left = cfg.maxAttempts - (failures % cfg.maxAttempts);
  if (left === cfg.maxAttempts) return `${said} ${failures === 1 ? 'It has failed once' : `It has failed ${failures} times`} now: ask the owner before it runs again.`;
  return `${said} This is failure ${failures}: a manager finds the cause and starts it again. The owner is asked after ${left} more.`;
}

/**
 * The tasks the crew gave up that no manager round has been started for, lowest number first: still blocked for that
 * reason (`snap.escalations`, `readEscalation` in lib/model.mjs), with no question about them filed by crew, and
 * escalated after the last round was reserved. A round reserved before may have read the board too early to see it.
 */
export function escalatedSince(rounds, snap) {
  const begun = rounds?.lastBegun ? Date.parse(rounds.lastBegun) : -Infinity;
  return (snap.issues ?? [])
    .filter((i) => i.kind === 'task' && i.state === 'blocked')
    .filter(({ number: n }) => {
      const e = snap.escalations?.[n];
      return e?.stands && !e.question && Date.parse(e.at) > begun;
    })
    .map((t) => t.number)
    .sort((a, b) => a - b);
}

/**
 * The issues with a note that a round is to come for at once (`crew flag --round`), lowest number first: left after the
 * last round was reserved, and not cleared since.
 */
export function notedSince(rounds, snap) {
  const begun = rounds?.lastBegun ? Date.parse(rounds.lastBegun) : -Infinity;
  return (snap.notes ?? []).filter((n) => Date.parse(n.due ?? '') > begun).map((n) => n.number).sort((a, b) => a - b);
}

/**
 * The open issues labelled as a task that do not count because of who opened them, lowest number first. One that an
 * outsider only edited is not among them: whoever may edit it could make it new again and again.
 */
export const openedOutside = (snap) => (snap.strangers ?? []).filter((s) => !s.question && s.did === 'opened').map((s) => s.number).sort((a, b) => a - b);

/** The open issues someone with write access filed by hand, without crew's labels, lowest number first. */
export const unsortedIssues = (snap) => (snap.issues ?? []).filter((i) => i.unsorted).map((i) => i.number).sort((a, b) => a - b);

/** Those a round is still to come for. One that ended without a word was cut off, so its issues get one more. */
export const unsortedDue = (rounds, snap) => unsortedIssues(snap).filter((n) => !rounds?.sorted?.includes(n));

/** Those no started round was given yet. By number and not by time: the label may come long after the issue. */
export const outsideUnseen = (rounds, snap) => openedOutside(snap).filter((n) => !rounds?.outside?.includes(n));

/**
 * Whether the board changed since a round ended in a way that could let the next achieve more: a task, job or question
 * was closed, the owner answered a question (`answered`, from `answersSince`), or a draft, a blocked task or a note
 * for the manager is new or its text changed. `basis` is what the board held then (`roundBasis`); without one (no
 * round ended, or the last one never reported) it counts as changed. Returns the reasons, in words; empty when nothing
 * changed.
 */
export function roundChanges(basis, snap, answered = []) {
  if (!basis) return ['no round has ended yet'];
  const now = roundBasis(snap);
  const openNow = new Set(now.open);
  const was = (list) => new Set(list ?? []);
  // An answered question is closed too; it is named once, as an answer.
  const closed = (basis.open ?? []).filter((n) => !openNow.has(n) && !answered.includes(n));
  const waiting = now.waiting.filter((e) => !was(basis.waiting).has(e)).map((e) => Number(e.split(':')[0]));
  const notes = now.notes.filter((e) => !was(basis.notes).has(e)).map((e) => Number(e.split(':')[0]));
  const list = (ns) => ns.map((n) => `#${n}`).join(', ');
  return [
    ...(answered.length ? [`the owner answered ${list(answered)}`] : []),
    ...(closed.length ? [`closed since: ${list(closed)}`] : []),
    ...(waiting.length ? [`new or changed drafts or blocked tasks: ${list(waiting)}`] : []),
    ...(notes.length ? [`new notes for the manager on ${list(notes)}`] : []),
  ];
}

/**
 * The same for a round that is due because the stock is low, which also works on tasks that are ready: one that is new
 * or whose text changed (its dependencies, its area) counts too. A basis from before `others` was recorded says nothing
 * about those, so then they do not count.
 */
export function stockChanges(basis, snap, answered = []) {
  const changes = roundChanges(basis, snap, answered);
  if (!basis?.others) return changes;
  const seen = new Set(basis.others);
  const ready = new Set((snap.issues ?? []).filter((i) => i.kind === 'task' && i.state === 'ready').map((t) => t.number));
  const fresh = roundBasis(snap).others.filter((e) => !seen.has(e)).map((e) => Number(e.split(':')[0])).filter((n) => ready.has(n));
  return fresh.length ? [...changes, `new or changed ready tasks: ${fresh.map((n) => `#${n}`).join(', ')}`] : changes;
}

// ---- groups ----------------------------------------------------------------------------------------------------------
//
// A feature that was cut into linked tasks can still reach one worker as a whole: a task names others under `Together
// with`, and all of them are done by one worker in one pull request. What they need from each other holds nothing back,
// since that worker does both; what any of them needs from outside holds all of them back, also those that could start.
// Starting those by themselves would cut the feature up again.

/**
 * The groups among these tasks, given in starting order: `[{ lead, members }]`, the lead first among its members and a
 * task without company a group of one. A group is a task that names others, those it names, and those they name. It is led
 * by the task nobody names, so that it is the same group whichever of them would start first; where they name each other
 * in a circle, by the first in the order. A task that two groups name goes with the first.
 */
export function groupsOf(tasks) {
  const byNumber = new Map(tasks.map((t) => [t.number, t]));
  const names = (t) => (t.together ?? []).filter((n) => n !== t.number && byNumber.has(n));
  const named = new Set(tasks.flatMap(names));
  const taken = new Set();
  const groups = [];
  const gather = (lead) => {
    const members = [];
    const todo = [lead];
    while (todo.length) {
      const t = todo.shift();
      if (taken.has(t.number)) continue;
      taken.add(t.number);
      members.push(t);
      todo.push(...names(t).map((n) => byNumber.get(n)));
    }
    if (members.length) groups.push({ lead, members });
  };
  tasks.filter((t) => !named.has(t.number)).forEach(gather);
  tasks.forEach(gather);
  return groups;
}

// ---- bundles ---------------------------------------------------------------------------------------------------------
//
// Every pull request costs a start, a review, a merge and after-merge steps, however small it is. Whoever files tasks
// cannot be counted on to name the others under `Together with`, so crew bundles by itself when it starts a worker: the
// groups above are put together until the worker has `maxTasksPerWorker` tasks.

/** The most text the briefs of a bundle may hold together, in characters. A task with a long brief is a bundle already. */
export const BUNDLE_BRIEFS = 30_000;

/**
 * What joins `first`, a group a worker is about to be started on: the groups to add, in the order they joined. First
 * those that `related(group, bundle)` says belong with it. Then any other, as long as `spare(group, bundle)` says that no
 * free place stays empty for want of it: tasks done side by side are done sooner than one after another. Each time one has joined, more may be related. `fits(bundle)` has the last word.
 */
export function bundleOf(first, candidates, { max, related, spare, fits }) {
  const size = (groups, of) => groups.flatMap((g) => g.members).reduce((sum, t) => sum + of(t), 0);
  const bundle = [first];
  let rest = [...candidates];
  const joins = (g) => {
    const next = [...bundle, g];
    return size(next, () => 1) <= max && size(next, (t) => t.body?.length ?? 0) <= BUNDLE_BRIEFS && fits(next);
  };
  for (;;) {
    const found = rest.find((g) => related(g, bundle) && joins(g)) ?? rest.find((g) => !g.on.length && joins(g) && spare(g, bundle));
    if (!found) return bundle.slice(1);
    bundle.push(found);
    rest = rest.filter((g) => g !== found);
  }
}

/** Whether going from these numbers by `next(n)` leads to one of `goal`. Goes round a circle once. */
function leadsTo(from, goal, next) {
  const seen = new Set();
  const todo = [...from];
  while (todo.length) {
    const n = todo.pop();
    if (goal.has(n)) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    todo.push(...next(n));
  }
  return false;
}

/** Those of these tasks that lead back to themselves within them, going by the numbers `of(t)` gives. */
function inCircle(tasks, of) {
  const byNumber = new Map(tasks.map((t) => [t.number, t]));
  const next = (n) => (byNumber.has(n) ? of(byNumber.get(n)) : []);
  return tasks.map((t) => t.number).filter((n) => leadsTo(next(n), new Set([n]), next));
}

// ---- the stock -------------------------------------------------------------------------------------------------------
//
// How much work is left that workers could do side by side. The number of ready tasks does not say: ten that wait for
// each other are work for one worker, and so are ten in one area. So the planner lays them side by side as it would
// start them with a worker for each, by the same rules (dependencies, areas, groups), and counts the workers that takes:
// once as the board is now, and once with all work under way merged. What is under way itself is not stock.

/**
 * What keeps ready tasks waiting on other tasks, for a manager round: per open issue that waits for nothing here itself
 * (one that could start, is under way, a draft, blocked, a question, or in another repository), how many ready tasks
 * wait behind it (`waiting`), and the longest line of them, itself first (`longest`). `waits` is
 * `[{ issue, on: [deps] }]`. The one with most tasks behind it first.
 */
export function chainsOf(waits) {
  const behind = new Map();
  for (const w of waits) for (const d of w.on) behind.set(d, [...(behind.get(d) ?? []), w.issue]);
  const isWaiting = new Set(waits.map((w) => w.issue));
  // The issues behind each, by the longest way there. Kept once worked out: a board can hold very many ways through.
  const lines = new Map();
  const lineFrom = (n, path) => {
    if (lines.has(n)) return lines.get(n);
    let best = [];
    for (const next of behind.get(n) ?? []) {
      // Tasks that depend on each other in a circle: go round once.
      if (path.has(next)) continue;
      const line = lineFrom(next, new Set([...path, next]));
      if (line.length > best.length) best = line;
    }
    const line = [n, ...best];
    lines.set(n, line);
    return line;
  };
  const allBehind = (root) => {
    const seen = new Set();
    const todo = [root];
    while (todo.length) {
      for (const n of behind.get(todo.pop()) ?? []) {
        if (seen.has(n)) continue;
        seen.add(n);
        todo.push(n);
      }
    }
    return seen.size;
  };
  return [...behind.keys()]
    .filter((n) => !isWaiting.has(n))
    .map((n) => ({ from: n, waiting: allBehind(n), longest: lineFrom(n, new Set([n])) }))
    .sort((a, b) => b.waiting - a.waiting || b.longest.length - a.longest.length);
}

/** The stock in one line, for `crew board`, the note about a round and the round's brief. `stock` is the plan's. */
export const stockLine = (stock) =>
  `${stock.now} task(s) could start side by side now, ${stock.afterMerges} once the work under way has merged (${stock.min > 0 ? `wanted: at least ${stock.min}` : 'no minimum set'})`;

/**
 * A rework handed in again on the very commit that was rejected: a reject asked only for a change that needs no
 * commit (the description, say), and the worker made it and ran `crew submit`, which records a `handed-in` marker on
 * the pull request. Without this the reject on the head commit would plan `rework` until someone pushed a commit.
 * Counts only a marker for the head commit newer than the newest reject on it, so a second reject on that commit
 * sends it back again; the rejects keep counting towards `maxReviewRounds`. Markers are read only from people with
 * write access (lib/model.mjs), so nobody outside can start a review round. Returns the marker or null.
 */
export function handedInAgain(pr) {
  const reject = last((pr?.verdicts ?? []).filter((v) => v.sha === pr.sha && v.result === 'reject'));
  if (!reject) return null;
  const handIn = last((pr.handIns ?? []).filter((h) => h.sha === pr.sha));
  return handIn && Date.parse(handIn.at) > Date.parse(reject.at) ? handIn : null;
}

// ---- out of date with the base branch ---------------------------------------------------------------------------
//
// A review of a branch that conflicts with the base branch, or that is behind on files it changes itself, is wasted: the
// base branch has to be merged in first, and what lands is then not what was reviewed. So that comes before a review, not
// after one. Being behind on other files only is no reason to wait: on a busy project every branch is.
//
// A conflict goes back to the worker. Without one there is nothing to decide, so GitHub is asked to merge the base branch
// in (`crew update-branch`), once for each head commit: that takes no agent and no place, where a rework waits for one
// while others merge, and is often behind again after it. Only work that is handed in is touched (`isFinished`), since a
// worker still at it would find its branch moved. The new commit keeps the hand-in, as the task stays `in-review`: it is
// reviewed once its checks are green. A call that came to nothing goes to the worker after all.

/** The rework reason for a branch that is behind on its own files and does not conflict (`conflict` when it does). */
export const OUTDATED = 'outdated';

/**
 * Whether a pull request is out of date in a way that must be mended before a review. `outdated` holds the files both
 * it and the base branch changed (lib/outdated.mjs), read only for one that waits for a review. While GitHub has not
 * said yet whether it merges cleanly, those files answer for it: a conflict needs a file changed on both sides.
 */
export const isOutdated = (pr) => pr?.mergeable === 'CONFLICTING' || (pr?.outdated ?? []).length > 0;

/**
 * Whether a review could be planned for the head of a pull request now, as far as the pull request itself says: it has
 * no verdict and no reviewer recorded on it. lib/snapshot.mjs reads `outdated` for these.
 */
export function mayGetReview(pr) {
  if (pr.isDraft || pr.fork || pr.issue == null || verdictWithoutStatus(pr)) return false;
  const state = pr.review?.state ?? null;
  if (state === 'SUCCESS') return false;
  if (state === 'FAILURE') return Boolean(handedInAgain(pr));
  if (state !== 'PENDING') return true;
  // Reserved with no reviewer recorded: planned again once the reservation lapsed.
  return !currentReviewRun(pr).ref;
}

/** Whether a pull request was sent back and not handed in since, also when something was pushed to it after that. */
function isSentBack(pr) {
  const reject = last((pr.verdicts ?? []).filter((v) => v.result === 'reject'));
  return Boolean(reject) && !(pr.handIns ?? []).some((h) => Date.parse(h.at) > Date.parse(reject.at));
}

/**
 * Whether a pull request is handed in and waits for a review, with nobody at work on it: only then may crew have its
 * branch updated. `task` is its lead task.
 */
export const isFinished = (pr, task) => task?.state === 'in-review' && mayGetReview(pr) && !isSentBack(pr);

// ---- a required check that never started ---------------------------------------------------------------------------------
//
// A check that became required after a branch was last pushed gets no run on its head: nothing happens there any more
// that would start it. An approved pull request then never merges. Merging the base branch in starts it, and GitHub does
// that by itself when asked (`crew update-branch`); a conflict, or a call that came to nothing, goes to the worker.
// The new commit is reviewed as any other.

/** How long after a commit reached GitHub a required check without a run counts as one that will not start by itself. */
export const CHECK_STARTS_MINUTES = 10;

/**
 * How often a pull request is brought up to date for this. A check that did not start after that needs a person. Updates
 * before a review (`for: 'review'` in their marker) do not count: each of those answers a change of the base branch.
 */
export const MAX_UPDATES = 2;

/** The names of the checks a pull request must have: the project's, and those the base branch's rules ask for (`ruleChecks`, read by lib/snapshot.mjs only where GitHub blocks it). */
const requiredOf = (pr, required = []) => [...new Set([...required, ...(pr.ruleChecks ?? [])])];

/**
 * Since when the head commit is known to be on GitHub: the first thing crew recorded on it, its review being reserved
 * or its verdict. The commit's own date says when it was made, which can be long before it was pushed. Infinity: not known.
 */
const onGitHubSince = (pr) =>
  Math.min(...[pr.review, ...[...(pr.reviewRuns ?? []), ...(pr.verdicts ?? [])].filter((x) => x.sha === pr.sha)].map((x) => timeOf(x?.at)).filter((t) => !Number.isNaN(t)));

/**
 * The required checks that have no run on the head commit and will not get one by themselves; empty while that cannot be
 * said. A job that waits for another shows no run until that one is done, so a check still going holds this back: a
 * required one always, any other for the worker time limit, since some never end. So does one that could not be read.
 */
export function lateChecks(pr, cfg, now) {
  const names = requiredOf(pr, cfg.requiredChecks);
  const age = (now - onGitHubSince(pr)) / MINUTE;
  if (age < CHECK_STARTS_MINUTES || pr.checks.some((c) => c.state === 'unknown')) return [];
  const going = pr.checks.filter((c) => c.state === 'pending');
  if (going.some((c) => names.includes(c.name)) || (going.length && age <= cfg.workerTimeoutMinutes)) return [];
  return names.filter((name) => !pr.checks.some((c) => c.name === name));
}

/** Whether the head commit of a pull request passed its review, also when the call that sets its status failed. */
export const isApproved = (pr) => pr.review?.state === 'SUCCESS' || verdictWithoutStatus(pr)?.result === 'approve';

// ---- a check that fails everywhere, and work that can only wait ----------------------------------------------------
//
// A required check can fail for a reason no pull request brought in: a new advisory for a package, a server that is
// gone. Every pull request then fails it, and a worker sent back for it can do nothing. So before a rework for a failed
// check is planned, the planner looks whether the check fails everywhere (`brokenChecks`), and holds the rework if so.
// A worker that finds by itself that it can only wait says so with `crew wait`: its task goes back to `ready` with what
// it waits for as a dependency, which frees its place, and a `wait` marker says that its pull request goes on after
// that (a `waited` rework) instead of the task starting anew.

/** The rework reason of a pull request whose worker gave its place back, once what it waited for is closed. */
export const WAITED = 'waited';

/** The least number of pull requests that must fail a check before "most of them fail it" says anything. */
export const MOST_MIN = 3;

const timeOf = (iso) => Date.parse(iso ?? '');

/**
 * Which required checks fail for everyone: a Map of the name to `{ on: 'base', sha, since }` when the newest commit of
 * the base branch fails it, or `{ on: 'most', failing, of, since }` when at least MOST_MIN and more than half of the
 * open pull requests do. `base` is `{ sha, at, checks }`, that commit, when it was made and its checks; null when it was
 * not read. The base branch's own answer decides, but only for its time: an advisory published after its check passed
 * leaves that old pass standing. So only failures newer than that pass count towards "most", or, when the check has no
 * result there (it is still running, or runs on pull requests only), those newer than the commit. That is also what
 * ends it: once a fix has merged, every failure is older than the base branch.
 */
export function brokenChecks(prs, base, required = []) {
  const broken = new Map();
  if (!base) return broken;
  for (const name of required) {
    const results = base.checks.filter((c) => c.name === name && ['green', 'failed'].includes(c.state));
    const own = results.reduce((newest, c) => (newest && !(timeOf(c.at) > timeOf(newest.at)) ? newest : c), null);
    if (own?.state === 'failed') {
      broken.set(name, { on: 'base', sha: base.sha, since: timeOf(own.at ?? base.at) });
      continue;
    }
    const since = Math.max(timeOf(base.at), own ? timeOf(own.at ?? base.at) : -Infinity);
    const finished = prs.map((pr) => pr.checks.find((c) => c.name === name)).filter((c) => c && ['green', 'failed'].includes(c.state));
    const failing = finished.filter((c) => c.state === 'failed' && timeOf(c.at) > since);
    if (failing.length >= MOST_MIN && failing.length * 2 > finished.length) broken.set(name, { on: 'most', failing: failing.length, of: finished.length, since });
  }
  return broken;
}

// ---- stacking (`stackOnReview`) ---------------------------------------------------------------------------------
//
// A task whose only open dependency has its pull request in review can start on that pull request's branch, instead
// of waiting hours for a slow review or CI run to finish. The start action names the branch (`stackOn`); `crew claim
// --stack-on <pr>` records it in the task's run marker, and from then on the marker is what says the task is stacked,
// whether or not the key is still on. A stacked pull request goes into the base branch as usual, and never merges
// before the pull request it was started on has merged: then the branch merges the base branch (a `stack-merged`
// rework, unless its worker did so by itself already) and is reviewed again on the result. What counts is that pull
// request, not its task's issue: an issue closed without that merge (the task cancelled, or done in another pull
// request) leaves its unmerged commits in the stacked branch, which then never merges. While that pull request is open
// and its branch moves on (a rework of its own), the stacked branch merges it again (a `restack` rework).

/** The rework reasons stacking adds: merge the dependency's branch again; merge the base branch once it has merged. */
export const RESTACK = 'restack';
export const STACK_MERGED = 'stack-merged';

/** The tasks done together with a task, as its newest worker was given them (`crew claim <task> --also ...`), from its run markers. */
export const claimedWith = (runs = []) => last((runs ?? []).filter((r) => r.role === 'worker'))?.also ?? [];

/**
 * The merged pull request that finished the group task `n` was claimed in (`snap.groups`), or null. One that merged
 * before that claim was for earlier work. Nor does it count while an open pull request covers the task.
 */
function groupMerged(n, snap) {
  const group = snap.groups?.[n];
  if (!group || snap.prs.some((p) => !p.fork && (p.issues ?? [p.issue]).includes(n))) return null;
  return (snap.groupPrs?.[group.lead] ?? []).find((p) => Date.parse(p.mergedAt) > Date.parse(group.at)) ?? null;
}

/**
 * What a task is stacked on, from its run markers (`runs`, oldest first): `{ issue, pr, branch, sha, at }` from the
 * newest reservation (a worker run without `ref`, which `crew claim` writes before the agent exists), or null. A task
 * released and started again unstacked has a newer reservation without it, so an old stack no longer counts.
 */
export function stackOf(runs = []) {
  const run = last((runs ?? []).filter((r) => r.role === 'worker' && !r.ref));
  const s = run?.stackOn;
  return s && Number.isInteger(s.issue) && Number.isInteger(s.pr) ? { issue: s.issue, pr: s.pr, branch: s.branch ?? null, sha: s.sha ?? null, at: run.at } : null;
}

/**
 * Whether the base branch was merged into a stacked branch after the pull request it was started on merged. `holds` is
 * what GitHub says of the head (`sha`): whether it contains the commit that pull request was merged as (`holdsCommit` in
 * lib/reads.mjs). That decides, whoever merged it in and whether or not anyone was asked to. Where GitHub did not say
 * (null), the run markers answer for it: a `stack-merged` rework was handed out after the stack began, and the head has
 * moved on from the commit it was asked for.
 */
export const stackMergedIn = (runs, stack, sha, holds = null) =>
  holds ?? (runs ?? []).some((r) => r.role === 'rework' && r.reason === STACK_MERGED && Date.parse(r.at) >= Date.parse(stack.at) && r.sha && r.sha !== sha);

/**
 * Why a stacked pull request may not merge now, or null when it may (or is not stacked). `runs` are the run markers of
 * its lead task, `sha` its head, `prState(n)` the state of pull request `n` (`OPEN`, `MERGED`, `CLOSED` for closed
 * without merging, or null when it is not known), `base` the base branch, `holds` as `stackMergedIn` takes it. Only a
 * merged pull request lets it go: one not known holds it too. The planner plans no merge while this says no, and `crew
 * merge` refuses with these words.
 */
export function stackHold(runs, sha, prState, base, task = null, holds = null) {
  const stack = stackOf(runs);
  if (!stack) return null;
  const state = prState(stack.pr) ?? null;
  if (state === 'OPEN') return `It is stacked on the branch of pull request #${stack.pr}, for task #${stack.issue}, which has not merged yet: it merges only after #${stack.pr}.`;
  if (state !== 'MERGED') return stackGoneText(stack, state, task);
  if (!stackMergedIn(runs, stack, sha, holds)) return `Pull request #${stack.pr}, on whose branch it was started, has merged, but ${base} was not merged into this branch since: that comes first, and a review of the result.`;
  return null;
}

/** Why a stacked pull request never merges once the pull request it was started on closed without merging. */
export const stackGoneText = (stack, state, task = null) =>
  `It is stacked on the branch of pull request #${stack.pr}, for task #${stack.issue}, which ${state === 'CLOSED' ? 'closed without merging' : 'cannot be found as merged'}: its branch carries #${stack.pr}'s unmerged commits, so it never merges. Cancel it (\`crew cancel ${task ?? '<task>'}\`) and start it again on what is there now.`;

// ---- the review status, on a project with crew's own GitHub App -------------------------------------------------
//
// Anyone who can write to a repository can set a commit status, a worker included. On a project with an App
// (`machine.app`, lib/app.mjs) `crew/review` is therefore the App's alone. A reviewer hands in its verdict as a comment,
// by the login; the engine, which acts as the App, checks it and sets the status from it (`crew next`, `crew merge`).

/**
 * The review of a pull request as far as crew's own App (`app`, its slug) says it: `{ byApp: true, review }`, with
 * `foreignStatus` (who set it, a login or null) when the newest status is not the App's. That one says nothing: not
 * that the commit passed, and not that it failed. It hides what the App set before it, so where the review stands is
 * then read from the reviewers recorded on the commit: one started means pending since then, none means no review yet.
 */
export function ownReview({ review, reviewRuns = [], sha }, app) {
  if (!review) return { byApp: true, review: null };
  const { creator = null, ...status } = review;
  if (isOwnApp(creator, app)) return { byApp: true, review: status };
  const run = last(reviewRuns.filter((r) => r.sha === sha));
  return { byApp: true, review: run ? { state: 'PENDING', at: run.at } : null, foreignStatus: creator?.login ?? null };
}

/**
 * The review statuses the engine still has to set from verdicts handed in, on a project with crew's own App:
 * `{ pr, sha, result }`. Which verdicts count is `verdictWithoutStatus`'s to say.
 */
export const statusesToSet = (prs) =>
  prs
    .filter((pr) => pr.byApp && !pr.fork && pr.issue != null)
    .map((pr) => ({ pr: pr.number, sha: pr.sha, result: verdictWithoutStatus(pr)?.result }))
    .filter((s) => s.result);

/**
 * A reviewer's verdict whose status never landed: `crew verdict` writes its comment and then sets `crew/review`, in
 * two calls, and the second can fail; on a project with crew's own App it never sets it. While the status on the head
 * commit is still `pending`, the newest verdict marker on that commit counts as the verdict, if it is newer than the
 * start of that review (`currentReviewRun`): one from before the status was set is the verdict of an earlier review of
 * that commit. A marker for an older commit counts for nothing, and only markers by people with write access are ever
 * read. With an App (`byApp`), that review must also be one the App recorded: a
 * verdict counts only as the answer to a review the engine itself started. Returns the marker (`{ result, sha, at }`)
 * or null.
 */
export function verdictWithoutStatus(pr) {
  if (pr?.review?.state !== 'PENDING') return null;
  const runs = (pr.reviewRuns ?? []).filter((r) => r.sha === pr.sha && (!pr.byApp || r.byApp));
  if (pr.byApp && !runs.length) return null;
  const began = Date.parse(currentReviewRun({ ...pr, reviewRuns: runs }).at ?? '');
  if (Number.isNaN(began)) return null;
  const v = last((pr.verdicts ?? []).filter((x) => x.sha === pr.sha && ['approve', 'reject'].includes(x.result)));
  return v && Date.parse(v.at) > began ? v : null;
}

/**
 * What a question still waits for before it can be put to the owner: the issues of this repository it depends on
 * (`crew ask --after`) that are not closed. A question like "which of the options in the comparison do you choose?"
 * means nothing while the comparison is still being made. Issues of other repositories are not looked up for
 * questions (lib/snapshot.mjs), so they do not hold one back.
 */
export const questionWaitsFor = (q, deps) => (q.deps ?? []).filter((d) => !isOutside(d) && deps?.[d]?.state !== 'CLOSED');

/**
 * Whether a question is held back until the work it names is done: nobody holds it (it has not been shown to the
 * owner, and no reservation to ask it is current, see `questionHolder`) and that work is still open. `snap` is the
 * board as lib/snapshot.mjs reads it.
 */
export const waitsForWork = (q, snap) =>
  !questionHolder({ labels: q.labels, asks: snap.asks?.[q.number] }, Date.parse(snap.now)) && questionWaitsFor(q, snap.deps).length > 0;

/**
 * The order ready tasks start in: `priority` first, since it is for urgent work that must jump every queue; then
 * their place on the board, where the owner drags the cards (`order`, this repository's task numbers top first, as
 * the last sync saved them; null without a board); then by number. A task the order does not know (added to the
 * board after the last sync, or not on it) comes after those it knows. Returns a comparator for `sort`.
 */
export function startOrder(order) {
  const place = new Map((order ?? []).map((n, i) => [n, i]));
  const rank = (t) => place.get(t.number) ?? place.size;
  return (a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)) || rank(a) - rank(b) || a.number - b.number;
}

/**
 * The order waiting reviews get a reviewer in, so none starves while newer work is reviewed: first those of priority
 * tasks (a pull request of which any task it covers is priority), then the one that has waited longest. GitHub lists
 * open pull requests newest first, so without this each free slot went to the newest. Among pull requests the oldest
 * is the lowest number; among job reports, the one handed in first. A pull request's number and a report's time do not
 * compare, so job reports go before pull requests: jobs are few, and behind a steady stream of pull requests a report
 * could wait for ever. `taskByNumber` maps open task numbers to tasks. Returns a comparator for `sort`.
 */
export function reviewOrder(taskByNumber) {
  const priority = (r) => [r.issue, ...(r.also ?? [])].some((n) => taskByNumber.get(n)?.priority);
  const handedIn = (r) => {
    const t = Date.parse(r.report);
    return Number.isNaN(t) ? Infinity : t;
  };
  return (a, b) =>
    Number(priority(b)) - Number(priority(a)) ||
    Number(Boolean(b.job)) - Number(Boolean(a.job)) ||
    (a.job ? handedIn(a) - handedIn(b) || a.issue - b.issue : a.pr - b.pr);
}

// ---- while an action is carried out (lib/run.mjs) ------------------------------------------------------------------
//
// What a plan cannot know: whether an agent started, and how a silent one is doing. An engine that is a model weighs these itself, by its role; for `crew run` each is a rule here.

/**
 * What follows when the agent of an action could not be started, or with `sending`, when the message for the worker
 * of a rework did not reach its thread: `then` is `start` (a new agent in its place) or `undo` (the reservation), and
 * `hostDown` whether its machine is left out for a while. Nothing more is tried on a machine that does not answer: the
 * next plan finds the work another place.
 */
export function afterFailedStart(action, { sending = false } = {}) {
  if (action.host) return { then: 'undo', hostDown: true };
  return { then: sending ? 'start' : 'undo', hostDown: false };
}

/** How an agent that is looked at can be doing. `no-answer`: its machine, or T3 Code there, did not say. */
export const LOOKS = ['working', 'waiting', 'ended', 'no-answer'];

/**
 * What to do about the agent of a `check`, by how it is doing (LOOKS). It has been silent past its time limit, or the
 * program saw that it ended (`ended`, see "an agent that ended" below):
 *   clock     it works: its time starts again (a worker's; the others have none to start again)
 *   leave     nothing
 *   read      it ended: the program reads its last message at the end of the tick and plans again with that (`atWork`)
 *   replace   it is gone: what it held is put back, so that another starts
 *   block     it is a worker that said why it cannot go on: the task is blocked with that, for the manager
 *   wait      the same, with a pull request open that closes the task: that stays, and goes on once what it waits for is closed
 *   stop      it waits for a person's input. Nobody watches an agent, so it would wait for ever and hold its place:
 *             it is stopped and replaced, and the manager gets a note
 * and `hostDown`, whether its machine is left out for a while. An agent on another machine that does not answer, now that
 * its time is over, counts as gone, and as lost with that machine. When this machine's own T3 Code does not answer, nothing is known of the agent, and another beside it could
 * do the same work twice: the next plan looks again.
 */
export function afterLook(action, look) {
  // Also for a machine that this one's settings do not name (`host: null`).
  const away = action.host !== undefined;
  if (action.ended?.reason) return { then: action.pr == null ? 'block' : 'wait', hostDown: false };
  if (action.ended || action.ref == null) return { then: 'replace', hostDown: false };
  if (look === 'ended') return { then: 'read', hostDown: false };
  if (look === 'working') return { then: action.role === 'worker' ? 'clock' : 'leave', hostDown: false };
  if (look === 'waiting') return { then: 'stop', hostDown: false };
  return { then: away ? 'replace' : 'leave', hostDown: Boolean(action.host) };
}

/**
 * Whether open pull request `pr` closes task `n`, so that the task can wait with it (`crew wait`) and go on in it. `closes`
 * is GitHub's word. A task's branch alone says less: its worker may have left a draft there that only refers to the task.
 */
export const closesTask = (pr, n) => !pr.fork && (pr.closes ?? pr.issues ?? [pr.issue]).includes(n);

/** After how many tries in a row that fail the same way a person has to hear of a step. */
export const STEP_FAILS = 3;

/** After how many days a failure is forgotten whose action was not tried again. */
export const FAILURE_KEPT_DAYS = 7;

/** An error without what differs from one try to the next: times, counts, and ids. */
const sameWay = (text) => String(text).replace(/\b(?=[a-z]*\d)[0-9a-f]{7,}(?:-[0-9a-f]+)*\b/gi, 'N').replace(/\d+/g, 'N');

/**
 * What the program knows of steps that failed, after a tick. Nothing else remembers them: the next plan has the same action
 * again, and it would fail for ever with nobody told. `before` is what this gave last time (`failing`), `tried` the actions
 * of the tick in order, `{ action, failed: [{ call, why }] }`; one tried twice counts once, as it went last. Any other
 * outcome than the same failure begins the count anew. Returns `{ failing, tell }`: `tell` are the failures the manager is to get
 * a note about, `{ key, tried, call, why }`. Each is among them until `told` is set on its entry in `failing`, which stays through another
 * failure of the same action, and goes once that action succeeds.
 */
export function countFailures(before, tried, now) {
  const old = Object.entries(before ?? {}).filter(([, f]) => now - Date.parse(f.at) < FAILURE_KEPT_DAYS * 24 * 60 * MINUTE);
  const failing = Object.fromEntries(old);
  const tell = [];
  for (const [action, t] of new Map(tried.map((x) => [x.action, x]))) {
    const of = `${fingerprint(action)}:`;
    const failed = new Map(t.failed.map((f) => [`${of}${fingerprint(sameWay(`${f.call}\n${f.why}`))}`, f]));
    for (const key of Object.keys(failing).filter((k) => k.startsWith(of) && !failed.has(k))) {
      if (failed.size && failing[key].told) failing[key] = { ...failing[key], count: 0 };
      else delete failing[key];
    }
    for (const [key, f] of failed) {
      failing[key] = { ...failing[key], count: (failing[key]?.count ?? 0) + 1, at: new Date(now).toISOString() };
      if (failing[key].count >= STEP_FAILS && !failing[key].told) tell.push({ key, tried: t, call: f.call, why: f.why });
    }
  }
  return { failing, tell };
}

// ---- an agent that ended ------------------------------------------------------------------------------------------------
//
// T3 Code wakes the engine thread with the result of an agent it started, and the thread acts on that. Nothing tells the
// program, so it looks: once in a tick, after the actions, at every agent the board shows at work (`atWork`). Of a worker
// that ended it reads the last message, for `RESULT: blocked=<reason>`. Then it plans again, on the board as it is after
// that look, with who ended (`snap.machine.ended`: `{ ref, at, reason }`, `at` as in its run marker, since an agent that
// is reworking has the `ref` it always had). One that handed in, or did itself what its reason asks for, is no longer at
// work on that board, so nothing is written twice. Any other is treated at once as one past its time limit.

/** An agent recorded more recently is not looked at yet: its turn may not have begun. */
export const LOOK_AFTER_MINUTES = 2;

/** After how many minutes crew asks T3 Code on another machine again to settle a thread there: each time costs a helper. */
export const SETTLE_AGAIN_MINUTES = 60;

/**
 * Which threads of crew's agents leave T3 Code's sidebar (`settle` in lib/agents.mjs). `threads` are those that stand
 * there: `{ thread, state, settled, pinned, since, tried }`, where `state` is one of LOOKS, `since` when something last
 * happened in it, and `tried` when settling it was last tried in vain. `atWork` are the threads the board shows at work:
 * what an agent there did is not recorded yet, also when it has ended. The board leaves out one that began less than
 * `quietMinutes` ago, and T3 Code calls an agent ended for a moment when it restarts, so one has to be quiet that long.
 * One the owner pinned is theirs to put away.
 */
export function threadsToSettle(threads, { atWork, now, quietMinutes = LOOK_AFTER_MINUTES }) {
  const held = new Set(atWork);
  const long = (at, minutes) => minutesSince(Date.parse(now), at) >= minutes;
  return threads.filter((t) => t.state === 'ended' && !t.settled && !t.pinned && !held.has(t.thread) && long(t.since, quietMinutes) && (!t.tried || long(t.tried, SETTLE_AGAIN_MINUTES)));
}

/**
 * How long the program may leave a project in which work waits for a place or for memory, in minutes. Such work can start
 * when an agent of another project ends or a program is closed, and nothing wakes the program for either.
 */
export const LOOK_WITHIN_MINUTES = 15;

/** After how many minutes the program looks at a project again. `waits` and `within`: `waitsForPlace` and `lookWithin` of its last plan. */
export const nextLookMinutes = (heartbeatMinutes, waits, within = null) => Math.min(heartbeatMinutes, waits ? LOOK_WITHIN_MINUTES : Infinity, within ?? Infinity);

// ---- what a tick that was cut off left behind --------------------------------------------------------------------------
//
// The program (`crew run`) can end in the middle of an action: it is stopped, it crashes, or a tick runs past its time
// limit. Whatever it had reserved by then stands on the board without an agent, and that does not say whether one was
// started: the end may have come just before the start, or just after it. The engine thread frees such a reservation once
// it has lapsed and starts another agent. The program can do better, since each agent it starts has a name in T3 Code made
// from the time of its reservation (lib/agents.mjs), and a start under a name that is taken gives the agent that has it.
// So it goes on with the reservation, whose agent is then found or started, and there is never a second one. When the task
// was cancelled meanwhile, that agent is looked for by its name and stopped, and none is started. The threads for
// decisions and rounds have no such name. They are reserved anew, and one that was opened right after an earlier
// reservation is looked for first. The chat with questions is found each time, whoever opened it (`openChat`).

/** When each reservation was made that no thread was recorded for since the last that was, from markers oldest first. */
const unanswered = (marks = []) => marks.slice(marks.findLastIndex((m) => !m.reserved || m.thread) + 1).map((m) => m.at);

/** An action on questions, with those apart that have such reservations: a thread may be open that shows only these. */
function questionActions(a, marks) {
  const lapsed = (q) => unanswered(marks[q.issue]);
  const left = a.questions.filter((q) => lapsed(q).length);
  const rest = a.questions.filter((q) => !lapsed(q).length);
  const known = [...new Set(Object.values(marks).flat().map((m) => m.thread).filter(Boolean))];
  return [
    ...(left.length ? [{ ...a, questions: left, lapsed: [...new Set(left.flatMap(lapsed))].sort(), known }] : []),
    ...(rest.length ? [{ ...a, questions: rest }] : []),
  ];
}

/**
 * The actions of a plan as the program carries them out. `reserved` on one says that it goes on with a reservation left
 * over from a tick that was cut off, by when that was made: nothing is reserved again. A task whose reservation lapsed is
 * started so instead of released; not while the project is paused, when it is left as it is. `lapsed`, on one that opens a
 * thread, are when the reservations were made after which that thread may be open already, and `known` the threads the board
 * names, which are not it. A rework reserves nothing, so it has an `attempt`: the time of the newest record of an agent on
 * the task, which is the same when it is planned again because it was not recorded, with the commit it was decided on: one
 * that was not recorded because a newer commit came must not be taken for the rework of that one. `unrecorded`, on a `stop`, are the
 * reservations on the task that no agent was recorded for, `{ role, reserved, job }`: each may have one all the same.
 *
 * Work goes on where it was reserved, whatever machine the plan has for it now: its agent may be there, and it is recorded
 * where it was reserved. `models` are the project's, for a machine without its own. A machine that the settings do not
 * name any more, or not for this project, cannot be given work, so what was reserved there is reserved anew. So is what was
 * reserved on one that is away or told to leave; a worker that did start there is then given up like any other (`lost`).
 */
export function forProgram(actions, snap, models = {}) {
  const now = Date.parse(snap.now);
  const forEver = [now, Infinity, Infinity];
  // What another machine reserved while it held the engine is not gone on with: its agent would be there, not here.
  const others = (run) => startedElsewhere(run, snap.machine?.engine);
  const goOn = (a, reserved, tag, role) => {
    const host = tag ? (snap.machine?.hosts ?? []).find((h) => h.tag === tag && hostProject(h, snap.repo)) : null;
    if (tag && (!host || host.left || hostIsAway(host, now, snap.machine.awayAfterMinutes))) return null;
    const { host: _, target: __, ...rest } = a;
    return { ...rest, ...(host ? startOn(host, snap.repo, role, models) : {}), reserved };
  };
  // One reserved only halfway had its status set and nothing more: no agent was started on it, so it is made anew.
  const reviewOf = (pr) => {
    if (currentReviewRun(pr)?.half) return null;
    const status = pr.review?.state ? { state: pr.review.state.toLowerCase(), at: pr.review.at } : null;
    return reviewHolder({ sha: pr.sha, runs: pr.reviewRuns, status, verdicts: pr.verdicts }, ...forEver);
  };
  const jobReviewOf = (issue, report) => jobReviewHolder({ report, job: snap.jobs?.[issue] }, ...forEver);
  const review = (a, h, run) => [(h?.reserved && !others(run) && goOn(a, h.at, run?.host, 'reviewer')) || a];
  const of = {
    stop(a) {
      const run = last((snap.runs[a.issue] ?? []).filter((r) => r.role === 'worker' || r.role === 'rework'));
      const pr = snap.prs.find((p) => p.number === a.pr);
      const report = last(snap.jobs?.[a.issue]?.reports ?? []);
      const reviewing = pr ? reviewOf(pr) : report ? jobReviewOf(a.issue, report.at) : null;
      const unrecorded = [
        ...(run?.role === 'worker' && !run.ref && !run.thread && !others(run) ? [{ role: 'worker', reserved: run.at }] : []),
        ...(reviewing?.reserved ? [{ role: 'reviewer', reserved: reviewing.at, ...(pr ? {} : { job: true }) }] : []),
      ];
      return [{ ...a, ...(unrecorded.length ? { unrecorded } : {}) }];
    },
    release(a) {
      const run = last((snap.runs[a.issue] ?? []).filter((r) => r.role === 'worker' || r.role === 'rework'));
      if (!a.noWorker || a.lost || run?.role !== 'worker' || others(run)) return [a];
      const { reason: _, noWorker: __, ...task } = a;
      const start = goOn({ ...task, do: 'start' }, run.at, run.host, 'worker');
      return !start ? [run.host && (snap.machine?.hosts ?? []).some((h) => h.tag === run.host && h.left) ? { ...a, lost: true } : a] : snap.machine?.paused ? [] : [start];
    },
    review(a) {
      if (a.job) {
        return review(a, jobReviewOf(a.issue, a.report), last((snap.jobs?.[a.issue]?.reviewRuns ?? []).filter((r) => r.report === a.report)));
      }
      const pr = snap.prs.find((p) => p.number === a.pr);
      return review(a, reviewOf(pr), last(pr.reviewRuns.filter((r) => r.sha === a.sha)));
    },
    'after-merge'(a) {
      // Those of an earlier commit first: its agent may be at work, and there is one at a time.
      const am = snap.afterMerge;
      const left = am?.earlier?.reserved ? am.earlier : am?.state === 'running' && am.reserved ? am : null;
      return left ? [{ ...a, sha: left.sha, reserved: left.reservedAt }] : [a];
    },
    rework: (a) => [{ ...a, attempt: [last(snap.runs[a.issue] ?? [])?.at ?? 'first', a.sha].filter(Boolean).join(' ') }],
    round(a) {
      const { runs = [], done = [] } = snap.rounds ?? {};
      const lapsed = unanswered([...runs, ...done].sort((x, y) => Date.parse(x.at) - Date.parse(y.at)));
      return [{ ...a, ...(lapsed.length ? { lapsed } : {}) }];
    },
    hunt(a) {
      const { holder } = roundState(snap.hunts, ...forEver);
      const run = holder?.reserved ? snap.hunts.runs.findLast((r) => r.at === holder.at) : null;
      return [run && !others(run) ? { ...a, reserved: run.at } : a];
    },
    decide: (a) => questionActions(a, Object.fromEntries(Object.entries(snap.decides ?? {}).map(([n, d]) => [n, d.starts]))),
  };
  return actions.flatMap((a) => of[a.do]?.(a) ?? [a]);
}

/**
 * The other machines as the program is offered them: for all they serve but manager rounds. The owner must be able to find
 * a round's thread, and the only way the program has to start one there hides it from the sidebar, or could start two.
 * Without T3 Code to start agents with (`way`) they get nothing at all, since only that reaches another machine.
 */
export const hostsForProgram = (hosts = [], way = 't3-code') =>
  hosts.map((h) => ({ ...h, projects: Object.fromEntries(Object.entries(h.projects ?? {}).map(([repo, p]) => [repo, { ...p, roles: way === 't3-code' ? p.roles.filter((r) => r !== 'round') : [] }])) }));

// ---- a task with two state labels --------------------------------------------------------------------------------------
//
// A task has one state label. crew sets it in one request, but an older crew or a person can leave two, and then the task
// would be planned by the wrong one: `ready` left beside `in-progress` started a second worker on it.

/**
 * What to do about a task that is taken and has other state labels too: `{ issue, state, leftover }`, the state it is in
 * and the labels to take off, or null when there is nothing to mend. With both `in-progress` and `in-review` it is in
 * review once its work was handed in after its worker started, else that worker is still on it. `ready` beside
 * `blocked` is left alone: neither starts anything twice, and nothing says which of them is meant.
 */
export function leftoverState(task, snap) {
  const on = STATE_LABELS.filter((s) => task.labels?.includes(s));
  const taken = TAKEN_LABELS.filter((s) => on.includes(s));
  if (on.length < 2 || !taken.length) return null;
  const n = task.number;
  const handedIn = last((task.job ? snap.jobs?.[n]?.reports : snap.prs.find((p) => p.issue === n)?.handIns) ?? []);
  const run = last((snap.runs[n] ?? []).filter((r) => r.role === 'worker' || r.role === 'rework'));
  const inReview = handedIn && (!run || Date.parse(handedIn.at) > Date.parse(run.at));
  const state = taken.length === 1 ? taken[0] : inReview ? 'in-review' : 'in-progress';
  return { issue: n, state, leftover: on.filter((s) => s !== state) };
}

/** How long after a hand-in its label may still be under way: `crew submit` writes the marker first and sets the label after it. */
export const LABEL_WITHIN_MINUTES = 2;

/**
 * What to do about a task that was set back for a rework while its pull request was handed in: `{ issue, state, leftover,
 * handedIn }`, or null. `crew claim --rework --sha` looks at the head right before it writes, but a hand-in can still land
 * in between. The task then reads as in progress with nobody on it. The run marker names the commit the rework was
 * decided on, so a hand-in of the head that names another came after that, whatever the clocks of two machines say; one of
 * that same commit (a change of the description only) did when it is newer than the marker. A hand-in
 * of just now is left alone: its own command is about to set the label.
 */
export function handedInMeanwhile(task, snap) {
  if (task.state !== 'in-progress' || task.job) return null;
  const run = last((snap.runs[task.number] ?? []).filter((r) => r.role === 'worker' || r.role === 'rework'));
  const pr = snap.prs.find((p) => p.issue === task.number && !p.fork);
  const handIn = last(pr?.handIns ?? []);
  if (run?.role !== 'rework' || !run.sha || !handIn || handIn.sha !== pr.sha) return null;
  if (run.sha === pr.sha && !(Date.parse(handIn.at) > Date.parse(run.at))) return null;
  if (!(minutesSince(Date.parse(snap.now), handIn.at) >= LABEL_WITHIN_MINUTES)) return null;
  return { issue: task.number, state: 'in-review', leftover: ['in-progress'], handedIn: pr.number };
}

// ---- in the owner's chat -------------------------------------------------------------------------------------------------
//
// A task the owner builds together with the agent of one chat (`crew task --here`, `crew claim --here`). Its run marker says
// `here`. That agent answers the owner, so it is silent for as long as they are, and only the owner knows whether it goes on.
// So nobody looks at it, times it out or replaces it, and it takes no worker's place: the owner started it, not crew. What it
// hands in is reviewed and merged as any other, and what needs more work goes back into that chat, whatever places are free
// and however often. There the owner sees it, and the agent stops and asks them when a round changes nothing (roles/builder.md).

/** How long such a task holds its areas without handing anything in. A chat the owner left must not keep other work waiting. */
export const CHAT_HOLDS_MINUTES = 24 * 60;

/** After how many days without a hand-in the board asks whether the owner still wants it. */
export const CHAT_QUIET_DAYS = 3;

export const isOwnersChat = (run) => run?.here === true;

// A mission (lib/model.mjs, "missions") is such a task, and all of the above holds for it however many rounds it takes. More
// than that: only a chat takes one. So while no chat has it, because the one that had it was given up, it waits for another,
// also when it is ready: no worker starts on it, it is no stock, and no manager round comes for it.

/** More open missions than this and the board says so: long branches drift apart, and all of them share one machine. */
export const MANY_MISSIONS = 2;

/** What the board says of the open missions (`missions` of the plan) when they are many, or null. */
export const missionsNotice = (missions = []) =>
  missions.length > MANY_MISSIONS ? `${missions.length} missions are open (${missions.map((m) => `#${m.number}`).join(', ')}). Each keeps a branch of its own for long, so they drift away from each other, and they share one machine: finish or close one before another starts.` : null;

/** Whether chat `thread` is another than the one that has a task, by its newest run. False when either is not known. */
export const inOtherChat = (run, thread) => Boolean(isOwnersChat(run) && run.thread && thread && run.thread !== thread);

// ---- idle work ---------------------------------------------------------------------------------------------------------------
//
// Work that nobody waits for: a task with a line `Idle: yes`, and the hunter that looks for bugs and needless code
// (`huntBugs`). The owner's one condition is that it never holds up anything else, so it is planned after everything else, and
// only in a tick that has nothing else to do:
//   - not while ordinary work waits for something the idle agent would take (`holdsFor`): a place on this machine or memory,
//     in any project here; or, in its own project, a place within a limit it counts towards, or an area. A hunter takes no
//     worker's or reviewer's place and no area, so it may start while tasks wait for one of those. A project says beside its
//     count of agents what its work waits for on this machine, and that it runs idle work (`waitsHere`, `wants`, `idle`);
//   - one agent at a time in a project, whatever it does for idle work, a review and a rework too. Projects may each have one;
//   - never in the last free place, and with memory left for one more agent, so that whatever comes up next has both. The
//     agents of every project count, those that start at the same moment too: plans are made one after another, each with
//     what the one before took (see "places that are taken before their agents start"). It stays on this machine: what
//     runs on another cannot be made to give way at once.
// When ordinary work could start but for what idle work holds, that is stopped in the same tick (`give-way`), and what it had
// goes on later from its branch. Whether it could is not guessed: the board is planned once more as it is without that agent,
// and it gives way when more ordinary work starts then. An idle task that is handed in and has nobody on it holds no area
// against ordinary work either; it is brought up to date when its turn comes.
//
// Work of another project is not planned here, so that one says how many places it wants. Each project with idle work looks
// in its turn, and stops its own only while what is free, with what those before it gave up, is not enough. Memory given up
// shows only in a later reading, so for memory all give way that look before there is room.
//
// The starts of idle tasks are counted apart (`machine.idleStarts`): the daily cap on starts holds for them, all starts
// together, but they never use up what ordinary work may start.

/**
 * Where hunts stand, from their markers (`readHunts` in lib/model.mjs): `holder`, the one running or reserved now, with the
 * part it reads, until it reports done or is stopped; `today`, how many began in the last 24 hours, the holder included, also
 * those that were stopped; and `last`, the newest that finished. A reservation that got no agent counts for nothing.
 */
export function huntState({ runs = [], done = [] } = {}, now, startLimit = DEFAULT_CONFIG.startTimeoutMinutes) {
  const { holder } = roundState({ runs, done }, now, Infinity, startLimit);
  const reservation = (at) => runs.findLast((r) => r.reserved && r.at === at);
  const began = runs.filter((r) => r.reserved && (r.at === holder?.at || runs.some((x) => x.begun === r.at) || done.some((d) => d.begun === r.at && !d.stopped)) && now - Date.parse(r.at) < DAY);
  const ended = done.findLast((d) => !d.stopped);
  const its = reservation(holder?.at);
  return {
    holder: holder && { ...holder, part: its?.part ?? null, paths: its?.paths ?? [], sha: its?.sha ?? null },
    today: began.length,
    last: ended ? { at: ended.at, part: reservation(ended.begun)?.part ?? null, issue: ended.issue ?? null } : null,
  };
}

/** How a hunt's record names a file and what was in it: short, and without the path, since a part can have many. */
export const seenAs = ({ path, sha }) => `${fingerprint(path)}:${String(sha).slice(0, 8)}`;

/**
 * The part of the repository a hunt reads next (`parts` as `partsOf` in lib/hunts.mjs cuts them), or null without any: of
 * those in which something changed since they were looked at, or that never were, the one looked at longest ago; and only when
 * nothing changed anywhere, of all of them. A part was looked at when the file in it that was looked at longest ago was; one
 * that is new says nothing about the others. Only a hunt that finished counts.
 */
export function partToHunt(parts, { runs = [], done = [] } = {}) {
  const looked = new Map();
  for (const d of done.filter((x) => !x.stopped)) {
    for (const entry of runs.find((r) => r.reserved && r.at === d.begun)?.seen ?? []) {
      const [path, sha] = entry.split(':');
      looked.set(path, { at: Date.parse(d.at), sha });
    }
  }
  const row = (part) => {
    const files = part.files.map((f) => seenAs(f).split(':')).map(([path, sha]) => ({ sha, before: looked.get(path) }));
    const times = files.filter((f) => f.before).map((f) => f.before.at);
    return { part, changed: files.some((f) => f.before?.sha !== f.sha), at: times.length ? Math.min(...times) : -Infinity };
  };
  const rows = parts.map(row).sort((a, b) => Number(b.changed) - Number(a.changed) || (a.at === b.at ? 0 : a.at - b.at));
  return rows[0]?.part ?? null;
}

/** What each agent of idle work takes of the memory that a reading shows, by the role it is counted as. A hunter only reads. */
const idleNeed = (a, needGb) => (a.role === 'worker' ? needGb.worker : needGb.reviewer);

/** The board as it is once these agents of idle work (`idle.atWork` of a plan) were stopped and `crew` has put back what they had. */
function withoutIdle(snap, agents, now) {
  const next = { ...snap, issues: [...snap.issues], prs: [...snap.prs], lost: { ...snap.lost } };
  const change = (list, n, to) => {
    const i = list.findIndex((x) => x.number === n);
    if (i >= 0) list[i] = { ...list[i], ...to };
  };
  for (const a of agents) {
    if (a.role === 'worker') {
      const state = a.pr == null ? 'ready' : 'in-review';
      for (const n of [a.issue, ...(a.also ?? [])]) {
        const labels = (snap.issues.find((i) => i.number === n)?.labels ?? []).filter((l) => !STATE_LABELS.includes(l));
        change(next.issues, n, { state, labels: [...labels, state] });
      }
      next.lost[a.issue] = [...(next.lost[a.issue] ?? []), a.at];
    } else if (a.role === 'reviewer') change(next.prs, a.pr, { review: { state: 'ERROR', at: snap.now } });
    else next.hunts = { ...snap.hunts, done: [...(snap.hunts?.done ?? []), { at: snap.now, begun: a.at, stopped: true }] };
  }
  // A reading shows what they hold, unless they began only just now: then it was counted as still to come, and no longer is.
  const load = freshLoad(snap.machine?.load, now);
  if (load) {
    const held = agents.filter((a) => Date.parse(a.at) <= Date.parse(load.at) - SETTLE_MINUTES * MINUTE).reduce((sum, a) => sum + idleNeed(a, { ...NEED_GB, ...snap.machine.needGb }), 0);
    next.machine = { ...snap.machine, load: { ...load, memoryAvailableGb: load.memoryAvailableGb + held } };
  }
  return next;
}

/** The ordinary work a plan starts an agent for, each by what it is about, so that two plans can be compared. */
const startsOf = (p) =>
  p.actions.flatMap((a) => {
    if (a.do === 'start') return [a.issue, ...(a.also ?? [])].map((n) => `task #${n}`);
    if (a.do === 'rework') return [`the rework of ${a.job ? `job #${a.issue}` : `#${a.pr}`}`];
    if (a.do === 'review') return [`the review of ${a.job ? `job #${a.issue}` : `#${a.pr}`}`];
    return a.do === 'after-merge' ? ['the after-merge steps'] : a.do === 'round' ? ['a manager round'] : [];
  });

// What ordinary work can wait for (`held` in `planBoard`) that an agent of idle work takes: any agent, and one of each role.
const TAKES = { any: ['limit', 'together', 'machine', 'load', 'line'], worker: ['worker', 'machineWorkers'], reviewer: ['reviewer', 'machineReviewers'], hunter: [] };
/** Of what other work waits for (`kinds`), what an agent of idle work holds, or would take. */
const heldFrom = (role, kinds) => kinds.filter((k) => TAKES.any.includes(k) || TAKES[role].includes(k));
const holdsFor = (a, kinds) => heldFrom(a.role, kinds).length > 0;
// In words, for `crew board`.
const WAITS_FOR = { machine: 'a place on this machine', load: 'room on this machine, which is too full', line: "a place that is kept for another project's stopped line" };

/**
 * How many more agents of ordinary work a project would start here now if this machine had room for all, its own limits as
 * they are: `{ agents, workers, reviewers }`, or null when that cannot be told.
 */
function wantsOf(snap, cfg) {
  const { maxAgents: _, maxWorkers: __, maxReviewers: ___, load: ____, askLoad: _____, ...machine } = snap.machine ?? {};
  const [now, all] = [snap, { ...snap, machine }].map((s) => planBoard(s, cfg, { noIdle: true }).running);
  const more = (of) => Math.max(0, of(all) - of(now));
  const agents = more((r) => r.starting);
  return agents ? { agents, workers: more((r) => r.counts.workers), reviewers: more((r) => r.counts.reviewers) } : null;
}

/** A plan with what its waiting work wants of this machine beside its count, for the projects whose idle work may hold it. */
function withWants(p, snap, cfg) {
  const wants = p.running.counts.waitsHere ? wantsOf(snap, cfg) : null;
  return wants ? { ...p, running: { ...p.running, counts: { ...p.running.counts, wants } } } : p;
}

/** Whether what is free here (`free`: `idle.free` of a plan) is enough for the work in other projects that waits for what `a` holds. */
function enoughFree(a, waiting, free) {
  if (waiting.some((w) => !w.wants || (w.for.includes('load') && !free.known))) return false;
  const sum = (kind) => waiting.reduce((n, w) => n + w.wants[kind], 0);
  const ofRole = { worker: 'workers', reviewer: 'reviewers' }[a.role];
  return sum('agents') <= Math.min(free.agents, free.byMemory) && (!ofRole || sum(ofRole) <= free[ofRole]);
}

/**
 * What the engine should do now. `snap` is the board as lib/snapshot.mjs reads it, `cfg` the project's settings. The rules are
 * `planBoard`'s; here idle work gives way when that lets anything else start (see "idle work" above).
 */
export function plan(snap, cfg) {
  const first = planBoard(snap, cfg);
  const agents = first.idle.atWork;
  if (!agents.length) return withWants(first, snap, cfg);
  const without = withoutIdle(snap, agents, Date.parse(snap.now));
  const second = planBoard(without, cfg, { noIdle: true });
  const already = new Set(startsOf(first));
  const freed = startsOf(second).filter((s) => !already.has(s));
  const elsewhere = [...new Set(agents.flatMap((a) => {
    const waiting = first.idle.wantedBy.filter((w) => holdsFor(a, w.for));
    return enoughFree(a, waiting, first.idle.free) ? [] : waiting;
  }))];
  // Neither may hold a place for ever: nobody else looks at a hunter, and one that ended reported nothing.
  const over = agents.filter((a) => a.over);
  if (!freed.length && !elsewhere.length && !over.length) return withWants(first, snap, cfg);
  const why = freed.length ? `it makes room for ${freed.join(', ')}` : elsewhere.length ? 'other work on this machine waits for its place' : over[0].over;
  const stops = agents.map(({ over: _, ...a }) => ({ do: 'give-way', ...a, why }));
  const what = (a) => (a.role === 'worker' ? `the worker on idle task #${a.issue}` : a.role === 'reviewer' ? `the reviewer of #${a.pr}, which is idle work,` : 'the hunter');
  return {
    ...withWants(second, without, cfg),
    actions: [...stops, ...second.actions],
    heartbeat: 'run',
    wake: [...new Set([...second.wake, ...elsewhere.map((w) => w.repo)])],
    notes: [...second.notes, `Idle work gives way: ${agents.map(what).join(', ')} is stopped, since ${why}. It goes on later from what is on its branch, and this is no failed try.`],
  };
}

function planBoard(snap, cfg, { noIdle = false } = {}) {
  const now = Date.parse(snap.now);
  const notes = [];
  // What this machine holds for the project (lib/state.mjs): limits set on the spot, a pause, the starts it recorded.
  const machine = snap.machine ?? {};
  const lim = limitsInForce(cfg, machine.limits);
  const paused = machine.paused ?? null;
  // Notes about what is held back from starting. While paused they are beside the point: nothing starts anyway.
  const holdNotes = [];
  const out = { stop: [], stopLost: [], steer: [], merge: [], close: [], update: [], openLine: [], rework: [], review: [], afterMerge: [], release: [], start: [], round: [], fixMain: [], chore: [], check: [], escalate: [], decide: [], ask: [], hunt: [] };

  // Labelled a task or a question, but written by someone without write access, who can change what it says at any
  // time. lib/snapshot.mjs keeps these out of `snap.issues`, so no rule below sees one; here the board says why.
  for (const s of snap.strangers ?? []) {
    const flying = ['in-progress', 'in-review'].includes(s.state) ? ` It is labelled ${s.state}: an agent started on it earlier may still be running.` : '';
    notes.push(`#${s.number} is labelled ${s.question ? 'needs-owner' : 'task'}, but ${outsideText(s)}, so it is not ${s.question ? 'put to the owner' : 'a task and nothing starts for it'}.${flying} ${outsideWayOut(s.number, s.question)}`);
  }

  // The manager's requests (`crew cancel`, `crew steer`). Each is honoured once: it waits while it is newer than the
  // marker that says it was done (`crew stopped`, `crew steered`). Directions older than the last stop were for a
  // worker that is gone, and are dropped with it.
  const requestsOf = (n) => snap.requests?.[n] ?? {};
  const newer = (a, b) => Boolean(a) && (!b || Date.parse(a.at) > Date.parse(b.at));
  const pendingCancel = (n) => {
    const r = requestsOf(n);
    const c = last(r.cancel ?? []);
    return newer(c, last(r.stopped ?? [])) ? c : null;
  };

  const repair = [];
  const open = snap.issues.filter((i) => i.kind === 'task').map((t) => {
    const mend = leftoverState(t, snap) ?? handedInMeanwhile(t, snap);
    if (!mend) return t;
    repair.push(mend);
    if (mend.handedIn) notes.push(`Task #${t.number} is labelled in-progress for a rework, but pull request #${mend.handedIn} was handed in after that was decided. It counts as in-review, and \`crew next\` puts it back there.`);
    else notes.push(`Task #${t.number} is labelled ${mend.leftover.join(' and ')} beside ${mend.state}. It counts as ${mend.state}, and \`crew next\` takes the rest off.`);
    return { ...t, state: mend.state };
  });
  // Work that has merged while its task stayed open: a group whose pull request was merged by hand and named only some of
  // its tasks, or a `crew merge` that was cut off. Nothing is done for such a task, since a new worker would build it a
  // second time, and it holds no place and no area. Cancelling it is the way to have it done again after all.
  const merged = new Map();
  for (const t of open) {
    const pr = TAKEN_LABELS.includes(t.state) && !pendingCancel(t.number) ? groupMerged(t.number, snap) : null;
    if (pr) merged.set(t.number, pr);
  }
  for (const [n, pr] of merged) {
    notes.push(`Task #${n} is still open, but pull request #${pr.number} of its group has merged, so nothing is started for it. Close it if that work completes it (\`gh issue close ${n} --reason completed\`); if not, \`crew cancel ${n}\` puts it back.`);
  }
  const tasks = open.filter((t) => !merged.has(t.number));
  const taskByNumber = new Map(tasks.map((t) => [t.number, t]));
  const runsOf = (n) => snap.runs[n] ?? [];
  const workerRun = (n) => last(runsOf(n).filter((r) => r.role === 'worker' || r.role === 'rework'));
  const inChat = (n) => isOwnersChat(workerRun(n));
  const missionOf = (n) => snap.missions?.[n] ?? { rounds: 0, last: null };
  // The open missions, whether a chat has them or not, each with how many rounds it went and the note of the last.
  const missions = tasks.filter((t) => t.mission).map((t) => ({ number: t.number, title: t.title, state: t.state, ...missionOf(t.number) })).sort((a, b) => a.number - b.number);
  if (missionsNotice(missions)) notes.push(missionsNotice(missions));
  // Whether a run marker names the agent that was started: the engine's second `crew claim`, with --ref and --thread.
  const hasWorker = (run) => Boolean(run?.ref || run?.thread);

  // The other machines (see "other machines" above): where a run is (null: here), what an action that follows up on it
  // carries, and how many of this project's agents each host runs.
  const hosts = machine.hosts ?? [];
  // Which machine holds the engine, where two share it (see "which machine holds the engine" above).
  const engine = machine.engine ?? null;
  const elsewhere = (run) => startedElsewhere(run, engine);
  const hostOf = (run) => (elsewhere(run) ? OTHER_ENGINE : run?.host ? (hosts.find((h) => h.tag === run.host) ?? UNKNOWN_HOST) : null);
  const outOfReach = (h) => h === UNKNOWN_HOST || h === OTHER_ENGINE;
  // How long an agent has been silent, in minutes: one nobody here can look at, only since this machine took over.
  const silentFor = (run, at = run?.at) => (elsewhere(run) ? Math.min(minutesSince(now, at), minutesSince(now, engine.since)) : minutesSince(now, at));
  // Whether an agent is lost with its machine: that is away now, or the board says that it was given up for it already.
  const isAway = (h) => Boolean(h) && !outOfReach(h) && hostIsAway(h, now, machine.awayAfterMinutes);
  const givenUpRun = (n, run) => Boolean(run) && (snap.lost?.[n] ?? []).includes(run.at);
  const awayMinutes = (run) => minutesSince(now, hostOf(run)?.silence?.from ?? run.at);
  const followUp = (run) => {
    const h = hostOf(run);
    return h ? { host: h.name, environmentId: h.environmentId } : {};
  };
  // An agent the engine's thread started has a `ref` only that thread can look up; its thread can be found by a program too.
  const threadOf = (run) => (run?.thread ? { thread: run.thread } : {});
  // The agents at work, for the program to look at, and what it saw of those that ended (see "an agent that ended" above).
  const atWork = [];
  const follow = (role, a, run, limit) => {
    const age = minutesSince(now, run?.at);
    const on = followUp(run);
    if (!hasWorker(run) || on.host === null || age < LOOK_AFTER_MINUTES) return;
    atWork.push({ role, ...a, ref: run.ref ?? null, ...threadOf(run), at: run.at, late: age > limit, ...(hostOf(run)?.silence ? { silent: true } : {}), ...on });
  };
  const endOf = (run) => (run ? (machine.ended ?? []).find((e) => e.at === run.at && e.ref === (run.ref ?? null)) : undefined);
  const withEnd = (run) => (endOf(run) ? { ended: { reason: endOf(run).reason ?? null } } : {});
  // What a `check` says of the agent to look at. One of another machine that held the engine counts as gone: `ref` is null.
  // So does one whose machine is away, and what is put back then says that it was lost with it.
  const lookAt = (run) => (elsewhere(run) ? { ref: null } : isAway(hostOf(run)) ? { ref: null, lost: true } : { ref: run.ref ?? null, ...threadOf(run), ...followUp(run), ...withEnd(run) });
  // What a worker on task `n` says it waits for: what its reason names that is open here, and does not wait for this work.
  const waitsOn = (reason, n, pr) =>
    [...new Set([...reason.matchAll(/([\w.-]+\/[\w.-]+)?#(\d+)/g)].filter((m) => !m[1]).map((m) => Number(m[2])))].filter((m) => {
      if (m === n || m === pr.number || (pr.issues ?? []).includes(m)) return false;
      const named = snap.issues.find((i) => i.number === m);
      return named ? !(named.deps ?? []).some((d) => d === n || d === pr.number) : snap.prs.some((p) => p.number === m);
    });
  // How a `check` says that a worker with an open pull request ended with a reason: `pr` only when the task can wait with
  // it. Without, the task is blocked with the reason (`afterLook`), and the pull request stays as it is.
  const waitsWith = (end, n, pr) => (closesTask(pr, n) ? { pr: pr.number, ended: { ...end, on: waitsOn(end.reason, n, pr) } } : { pr: undefined, ended: end });
  const inUse = new Map();
  const useOf = (h) => inUse.get(h) ?? inUse.set(h, { workers: 0, reviewers: 0, rounds: 0, starting: 0 }).get(h);
  const agentsOn = (h) => useOf(h).workers + useOf(h).reviewers + useOf(h).rounds;

  // One open pull request per task. Anything else is not the crew's to touch. A pull request covers every open task it
  // closes; the first is its lead, which carries its run markers and review rounds. `prByIssue` is keyed by the lead,
  // `coveredBy` by every task covered.
  const prByIssue = new Map();
  const coveredBy = new Map();
  for (const pr of snap.prs) {
    if (pr.fork) {
      // Reviewing means checking the code out and running it. Code from a fork is a stranger's code.
      notes.push(`Pull request #${pr.number} comes from a fork. crew never runs or merges code from outside the repository: a person has to look at it.`);
    } else if (pr.issue == null || !taskByNumber.has(pr.issue)) {
      notes.push(`Pull request #${pr.number} is not linked to an open task; the crew leaves it alone.`);
    } else if (taskByNumber.get(pr.issue).job) {
      // A job is done when its report is verified, never by merging something: a pull request cannot finish one.
      notes.push(`Pull request #${pr.number} is linked to job #${pr.issue}. A job ends in a report, not a pull request, so the crew leaves the pull request alone.`);
    } else if (pr.isDraft && !closesTask(pr, pr.issue) && !TAKEN_LABELS.includes(taskByNumber.get(pr.issue).state)) {
      // Left by a worker that gave the task back. Counted as its work, it would keep the task from ever starting again.
      notes.push(`Draft pull request #${pr.number} is on the branch of task #${pr.issue} but does not close it, so the crew leaves it alone and it holds nothing back.`);
    } else if (coveredBy.has(pr.issue)) {
      notes.push(`Task #${pr.issue} has two open pull requests (#${coveredBy.get(pr.issue).number} and #${pr.number}); the crew uses the first.`);
    } else {
      prByIssue.set(pr.issue, pr);
      for (const n of (pr.issues ?? [pr.issue]).filter((m) => taskByNumber.has(m) && !taskByNumber.get(m).job)) {
        if (!coveredBy.has(n)) coveredBy.set(n, pr);
        else if (coveredBy.get(n) !== pr) notes.push(`Task #${n} is closed by two open pull requests (#${coveredBy.get(n).number} and #${pr.number}); the crew counts it with the first.`);
      }
    }
  }

  // Tasks done together with another, by that task's worker: the tasks a pull request covers besides its lead, and
  // before there is one, the tasks its lead was claimed with (`crew claim <lead> --also ...`). A follower is never
  // checked, released or counted as a worker on its own: its lead's actions name it in `also`, and act for it.
  const leadOf = new Map();
  for (const [n, pr] of coveredBy) if (n !== pr.issue) leadOf.set(n, pr.issue);
  const busy = (t) => t && (t.state === 'in-progress' || t.state === 'in-review');
  for (const t of tasks) {
    if (!busy(t) || leadOf.has(t.number)) continue;
    for (const n of claimedWith(runsOf(t.number))) {
      if (n !== t.number && busy(taskByNumber.get(n)) && !leadOf.has(n) && !coveredBy.has(n)) leadOf.set(n, t.number);
    }
  }
  const alsoOf = (lead) => [...leadOf].filter(([, l]) => l === lead).map(([n]) => n);
  const withAlso = (lead) => {
    const also = alsoOf(lead);
    return also.length ? { also } : {};
  };

  const pendingSteer = (n) => {
    const r = requestsOf(n);
    const s = last(r.steer ?? []);
    return newer(s, last(r.steered ?? [])) && newer(s, last(r.stopped ?? [])) ? s : null;
  };

  // A job's report stands where a pull request's head commit stands for a task: reviewers are started on it and
  // verdicts are given on it, each naming it, so nothing said about an earlier report counts for a later one.
  const jobOf = (n) => snap.jobs?.[n] ?? {};
  const latestReport = (n) => last(jobOf(n).reports ?? []);
  const verdictsOn = (n, report) => (jobOf(n).verdicts ?? []).filter((v) => v.report === report.at);
  const jobReviewRun = (n, report) => {
    const run = last((jobOf(n).reviewRuns ?? []).filter((r) => r.report === report.at));
    return run && newer(run, last(jobOf(n).reviewCleared ?? [])) ? run : null;
  };

  // A cancelled task is stopped before anything else is done for it: its pull request is not reviewed, reworked or
  // merged, and it is not started again, until `crew stopped` has put it back.
  const stopping = new Set();
  // The reviewers of cancelled tasks. Each holds its place until it is stopped, or another agent could start beside it: a
  // stop can take minutes, and other work goes on meanwhile. One that is only reserved counts too, as it may be there all
  // the same. The worker of a cancelled task counts like any other.
  const reviewsStopping = [];
  for (const t of tasks) {
    const c = pendingCancel(t.number);
    if (!c) continue;
    if (leadOf.has(t.number)) {
      notes.push(`Task #${t.number} was cancelled, but one worker does it together with #${leadOf.get(t.number)}. To stop that worker, cancel #${leadOf.get(t.number)}.`);
      continue;
    }
    stopping.add(t.number);
    const pr = prByIssue.get(t.number) ?? null;
    // The agents working on it now: its worker while the task is in progress, its reviewer while a review runs.
    const refs = [];
    const onIt = [];
    const add = (r) => {
      refs.push(r.ref);
      onIt.push(r);
    };
    const run = workerRun(t.number);
    // The owner's own chat is theirs: it is not stopped, and what it hands in after this starts from its task again.
    if (t.state === 'in-progress' && run?.ref && !isOwnersChat(run)) add(run);
    const reviewRun = pr?.review?.state === 'PENDING' ? last(pr.reviewRuns.filter((r) => r.sha === pr.sha)) : null;
    if (reviewRun?.ref) add(reviewRun);
    const report = t.job && t.state === 'in-review' ? latestReport(t.number) : null;
    const jobReview = report && !verdictsOn(t.number, report).length ? jobReviewRun(t.number, report) : null;
    if (jobReview?.ref) add(jobReview);
    // Those of another machine that held the engine cannot be stopped from here. The task goes back all the same, and what
    // they hand in is refused (`takenOver`). Nor can those on a host that is away: they are stopped once it is back.
    const left = onIt.filter((r) => isAway(hostOf(r)));
    const gone = onIt.filter(elsewhere);
    for (const r of [...gone, ...left]) onIt.splice(onIt.indexOf(r), 1);
    refs.splice(0, refs.length, ...onIt.map((r) => r.ref));
    if (gone.length) {
      notes.push(`Task #${t.number} was cancelled. ${gone.length} agent(s) on it run on the machine that held the engine before, and cannot be stopped from here; what they hand in is refused.`);
    }
    reviewsStopping.push(...[reviewRun, jobReview].filter((r) => r && !elsewhere(r) && !left.includes(r)));
    out.stop.push({ do: 'stop', issue: t.number, title: t.title, ...withAlso(t.number), refs, ...(left.length ? { lost: left.map((r) => r.ref) } : {}), ...(onIt.some((r) => r.thread) ? { threads: onIt.map((r) => r.thread ?? null) } : {}), ...(onIt.some(hostOf) ? { environmentIds: onIt.map((r) => hostOf(r)?.environmentId ?? null) } : {}), pr: pr?.number ?? null, draft: Boolean(c.draft), reason: c.reason ?? null, ...followUp(onIt.find((r) => hostOf(r) === UNKNOWN_HOST) ?? onIt.find(hostOf)) });
  }

  // New directions go into the thread of the worker on the task now. A worker that has finished is not sent them:
  // a message to a finished thread starts it again, on work already handed in.
  for (const t of tasks) {
    const s = pendingSteer(t.number);
    if (!s) continue;
    const lead = leadOf.get(t.number) ?? t.number;
    if (stopping.has(lead)) continue;
    const run = workerRun(lead);
    if (taskByNumber.get(lead).state === 'in-progress' && run?.thread && outOfReach(hostOf(run))) {
      notes.push(`Task #${t.number} has new directions for its worker, which runs on ${elsewhere(run) ? 'the machine that held the engine before' : "a machine this one's settings (machine.hosts) do not name"}, so they cannot be sent.`);
    } else if (taskByNumber.get(lead).state === 'in-progress' && run?.thread && (isAway(hostOf(run)) || givenUpRun(lead, run))) {
      notes.push(`Task #${t.number} has new directions for its worker, whose machine does not answer; whoever takes the work over is sent them.`);
    } else if (taskByNumber.get(lead).state === 'in-progress' && run?.thread) {
      out.steer.push({ do: 'steer', issue: t.number, title: t.title, thread: run.thread, ...followUp(run), message: steerMessage(t.number, s.message) });
    } else if (taskByNumber.get(lead).state === 'in-progress') {
      notes.push(`Task #${t.number} has new directions for its worker, whose thread is not recorded yet; they are sent once it is.`);
    } else {
      notes.push(
        `Task #${t.number} has new directions, but no worker is on it now (it is ${taskByNumber.get(lead).state}), so they were not sent. If the work must change, \`crew cancel ${t.number}\` stops it; \`crew steered ${t.number}\` drops the directions. If a worker takes it up again first, they are sent to that worker.`,
      );
    }
  }

  // Work whose worker gave its place back (`crew wait`): the newest `wait` marker, while the task is ready again and no
  // worker was started on it since.
  const lastWait = (n) => last(snap.waits?.[n] ?? []);
  const waitOf = (n) => (taskByNumber.get(n)?.state === 'ready' && newer(lastWait(n), workerRun(n)) ? lastWait(n) : null);
  // A rework that ended in a wait did what it could, so it is no failed attempt at the commit.
  // Nor do tries, or rejected reviews, from before the crew last gave the task up count: whoever made it ready after that
  // wants it tried again, and counting them would give it up again at once.
  const afterEscalation = (n) => (x) => newer(x, snap.escalations?.[n]);
  // Nor is one whose worker was lost with its machine.
  // Nor is a record that only restarted the clock of the one at work (`recordAgain` in lib/model.mjs).
  const triesOf = (n) => runsOf(n).filter((r) => r.role === 'rework' && !r.again && !givenUpRun(n, r) && (!lastWait(n) || newer(r, lastWait(n)))).filter(afterEscalation(n));
  const unmetOf = (t) => t.deps.filter((d) => snap.deps[d]?.state !== 'CLOSED');

  // The checks that fail for everyone (see "a check that fails everywhere" above), and the tasks that mend them: those
  // whose brief names the check, the task that fixes the branch, and what the workers of pull requests that fail it said
  // they wait for (`known`). Without any, the pull requests that pass it since it broke, which most likely mend it.
  const crewPrs = [...prByIssue.values()].filter((p) => !p.isDraft);
  const broken = brokenChecks(crewPrs, snap.base ?? null, cfg.requiredChecks);
  const checkOf = (pr, name) => pr.checks.find((c) => c.name === name);
  // An issue or a pull request of this repository as the task that a worker would be on for it, or null.
  const workOf = (n) => {
    const t = taskByNumber.has(n) ? n : (snap.prs.find((p) => p.number === n && !p.fork)?.issue ?? null);
    return taskByNumber.has(t) ? (leadOf.get(t) ?? t) : null;
  };
  const fixing = new Set();
  for (const [name, b] of broken) {
    const failing = crewPrs.filter((p) => checkOf(p, name)?.state === 'failed');
    const named = [
      ...tasks.filter((t) => (t.fixesCheck && namesCheck(t.fixesCheck, name)) || (b.on === 'base' && isFixMainKey(keyOf(t.body ?? '')))).map((t) => t.number),
      ...failing.filter((p) => waitOf(p.issue)).flatMap((p) => unmetOf(taskByNumber.get(p.issue))),
    ];
    const known = [...new Set(named.map(workOf))].filter((n) => n != null);
    const from = b.on === 'base' ? b.since : Math.min(...failing.map((p) => timeOf(checkOf(p, name).at)).filter((t) => t > b.since));
    const passing = crewPrs.filter((p) => checkOf(p, name)?.state === 'green' && timeOf(checkOf(p, name).at) > from).map((p) => p.issue);
    Object.assign(b, { known: known.length > 0, fixes: known.length ? known : passing, holds: [] });
    b.fixes.forEach((n) => fixing.add(n));
  }
  // Whether a failed check of a pull request is not its own fault, so that no rework starts for it. A task that mends the
  // check has to get it to pass itself. That most pull requests fail a check is no proof, unlike the base branch failing
  // it: they may each have broken it. So without a task known to mend it, such a failure is held for the worker time
  // limit only, and then a worker looks.
  const isHeld = (pr, name) => {
    const b = broken.get(name);
    if (!b || b.fixes.includes(pr.issue)) return false;
    if (b.on === 'base') return true;
    const at = timeOf(checkOf(pr, name).at);
    return at > b.since && (b.known || now - at <= cfg.workerTimeoutMinutes * MINUTE);
  };
  // While the base branch's newest commit still runs the check, nobody can say whether a failure from before that commit
  // is mended there or fails for everyone. Its rework waits for the answer, or every merge would start them all; not
  // longer than the worker time limit, for a check that never finishes.
  const undecided = (pr, name) => {
    const results = (snap.base?.checks ?? []).filter((c) => c.name === name);
    const pending = results.length > 0 && results.every((c) => c.state === 'pending');
    const since = timeOf(snap.base?.at);
    return pending && !broken.has(name) && !(timeOf(checkOf(pr, name).at) > since) && now - since <= cfg.workerTimeoutMinutes * MINUTE;
  };
  // Idle work (above): a task of it, or several done together. Not one that turns out to mend what fails for everyone, nor
  // one the owner builds in a chat.
  const idleWork = (numbers) => numbers.length > 0 && numbers.every((n) => taskByNumber.get(n)?.idle && !fixing.has(n) && !inChat(n));
  const isIdle = (a) => idleWork([a.issue, ...(a.also ?? [])]);
  // Its agents at work here, which can be stopped from here, for `plan` above. One that was seen to have ended is not among
  // them: that is a `check`, as for any other.
  const idleAtWork = [];
  const countIdle = (role, a, run) => {
    if (!isIdle(a) || hostOf(run) || endOf(run) || stopping.has(a.issue)) return;
    idleAtWork.push({ role, ...a, ref: run.ref ?? null, ...threadOf(run), at: run.at });
  };
  const awaitsBase = [];
  // The pull requests nobody works on until something else is done: `{ issue, pr, on }`, `on` what that is.
  const parked = [];

  // Stacking (see "stacking" above). A pull request is in review, and not in rework, while its lead is labelled
  // in-review, it is no draft and not being cancelled, its checks have not failed, it is not out of date with the base
  // branch, and its head was not sent back.
  // The state of a pull request a task was stacked on: `OPEN` while it is among the open ones, else as lib/snapshot.mjs
  // looked it up (`snap.stackPrs`: `MERGED`, or `CLOSED` for closed without merging), else null: not known.
  const prState = (n) => (snap.prs.some((p) => p.number === n) ? 'OPEN' : (snap.stackPrs?.[n] ?? null));
  const inReview = (pr) => {
    const lead = taskByNumber.get(pr.issue);
    if (!lead || lead.state !== 'in-review' || pr.isDraft || pr.fork || stopping.has(pr.issue)) return false;
    if (requiredChecksState(pr, cfg.requiredChecks).state === 'failed' || isOutdated(pr)) return false;
    const lost = verdictWithoutStatus(pr);
    const state = lost ? (lost.result === 'approve' ? 'SUCCESS' : 'FAILURE') : (pr.review?.state ?? null);
    return !(state === 'FAILURE' && !handedInAgain(pr));
  };
  // Where the pull request each stacked task in flight was started on stands, until it merges: `review` (in review;
  // `behind` when its head moved on since the stacked branch last took it), `rework`, or `gone` (it closed without
  // merging, or is not known to have merged: the stacked task waits, and never merges).
  const stackNow = new Map();
  for (const t of tasks) {
    if (!busy(t) || leadOf.has(t.number)) continue;
    const stack = stackOf(runsOf(t.number));
    if (!stack) continue;
    const prNow = prState(stack.pr);
    if (prNow === 'MERGED') continue;
    const depPr = prNow === 'OPEN' ? snap.prs.find((p) => p.number === stack.pr) : null;
    const taken = last(runsOf(t.number).filter((r) => r.role === 'rework' && r.reason === RESTACK && r.depSha && Date.parse(r.at) >= Date.parse(stack.at)))?.depSha ?? stack.sha;
    const state = !depPr ? 'gone' : inReview(depPr) ? 'review' : 'rework';
    stackNow.set(t.number, { stack, depPr, state, behind: state === 'review' && depPr.sha !== taken });
    const on = `#${t.number} was started on the branch of pull request #${stack.pr}, for task #${stack.issue}`;
    if (state === 'gone') {
      notes.push(`Task #${t.number} waits. ${stackGoneText(stack, prNow, t.number)}`);
    } else if (state === 'rework' && isOutdated(depPr) && depPr.mergeable !== 'CONFLICTING' && isFinished(depPr, taskByNumber.get(depPr.issue))) {
      notes.push(`Task ${on}, which is brought up to date with ${cfg.baseBranch} first. After that, #${t.number}'s worker merges its branch again.`);
    } else if (state === 'rework') {
      notes.push(`Task ${on}, which went back to work. Once #${stack.issue} is handed in again, #${t.number}'s worker merges its branch again.`);
    }
  }
  // The rework a stacked pull request needs before its next review or its merge, or null: merge the base branch once
  // its dependency closed, or merge the dependency's branch again when that moved on. Two attempts that pushed nothing
  // go to the owner, and so do two that pushed something else, where GitHub says that the base branch is still not in it.
  const stackWork = (pr, base, thread) => {
    const runs = runsOf(pr.issue);
    const stack = stackOf(runs);
    if (!stack) return null;
    if (prState(stack.pr) === 'MERGED') {
      const holds = pr.holdsStack ?? null;
      if (stackMergedIn(runs, stack, pr.sha, holds)) return null;
      const asked = triesOf(pr.issue).filter((r) => r.reason === STACK_MERGED && Date.parse(r.at) >= Date.parse(stack.at));
      const tries = asked.filter((r) => holds === false || r.sha === pr.sha).length;
      if (tries >= 2) return { do: 'escalate', ...base, reason: `Two attempts to merge ${cfg.baseBranch} into pull request #${pr.number}, after #${stack.pr} on whose branch it was started had merged, did not bring it in.` };
      return { do: 'rework', ...base, reason: STACK_MERGED, thread, detail: `#${stack.pr} has merged; merge ${cfg.baseBranch} into the branch.` };
    }
    const where = stackNow.get(pr.issue);
    if (where?.behind) return { do: 'rework', ...base, reason: RESTACK, thread, detail: `Pull request #${stack.pr} moved on to ${short(where.depPr.sha)}; merge its branch again.` };
    return null;
  };
  const pushWork = (w) => out[{ escalate: 'escalate', 'update-branch': 'update' }[w.do] ?? 'rework'].push(w);
  // What an outdated pull request needs instead of a review (see "out of date" above): an update by GitHub, or a rework.
  // Null when it is not its turn: its worker is still on it and has not handed in, or it is stacked on a pull request
  // that is itself being reworked, whose branch it merges again after that (`restack`), base branch and all. Null too
  // while GitHub is at it, or has not said whether the two conflict: asking then could use up the one try on a conflict.
  const outdatedWork = (pr, base, thread, task, run) => {
    if (stackNow.get(pr.issue)?.state === 'rework') return null;
    if (task.state === 'in-progress' && run && (isOwnersChat(run) || (!endOf(run) && !givenUpRun(pr.issue, run) && silentFor(run) <= cfg.workerTimeoutMinutes))) return null;
    const detail = `${cfg.baseBranch} has since changed files it changes too: ${someFiles(pr.outdated ?? [])}.`;
    const asked = last((pr.updates ?? []).filter((u) => u.sha === pr.sha));
    if (pr.mergeable !== 'CONFLICTING' && isFinished(pr, task)) {
      const behind = `Pull request #${pr.number} is finished, but ${detail}`;
      if (asked && !reservationLapsed(asked.at, now, cfg.startTimeoutMinutes)) {
        notes.push(`${behind} GitHub was asked to merge ${cfg.baseBranch} into it; it is reviewed after that.`);
        return null;
      }
      if (!asked && pr.mergeable !== 'MERGEABLE') {
        notes.push(`${behind} GitHub has not yet said whether the two conflict.`);
        return null;
      }
      if (!asked) return { do: 'update-branch', ...base, sha: pr.sha, reason: OUTDATED, detail };
    }
    const mine = (r) => ['conflict', OUTDATED].includes(r.reason) && r.sha === pr.sha;
    if (triesOf(pr.issue).filter(mine).length >= 2 && !inChat(pr.issue)) return { do: 'escalate', ...base, reason: `Two attempts to merge ${cfg.baseBranch} into pull request #${pr.number}, which is out of date with it, produced no new commit.` };
    if (pr.mergeable === 'CONFLICTING') return { do: 'rework', ...base, reason: 'conflict', thread };
    return { do: 'rework', ...base, reason: OUTDATED, thread, detail: `${detail}${asked ? ' GitHub did not merge it in when asked.' : ''}` };
  };

  // An approved pull request whose required checks `late` have no run and will get none (see "a required check that never
  // started" above): GitHub is asked to bring it up to date, once for each head commit, or its worker does it.
  const startChecks = (pr, base, thread, task, run, late) => {
    const lacks = `Pull request #${pr.number} is approved, but ${short(pr.sha)} has no run of ${late.join(', ')}, which ${late.length === 1 ? 'is' : 'are'} required`;
    if (task.state === 'in-progress' && run && (isOwnersChat(run) || (!endOf(run) && !givenUpRun(pr.issue, run) && silentFor(run) <= cfg.workerTimeoutMinutes))) {
      notes.push(`${lacks}. A worker is on it, so it is left to that worker.`);
      return;
    }
    const updates = pr.updates ?? [];
    const asked = last(updates.filter((u) => u.sha === pr.sha));
    // Two turns that overlapped each left a marker on the same commit, for one update.
    const times = new Set(updates.filter((u) => u.for !== 'review').map((u) => u.sha)).size;
    const byWorker = (why) => {
      const tries = triesOf(pr.issue).filter((r) => r.reason === OUTDATED && r.sha === pr.sha).length;
      if (tries >= 2 && !inChat(pr.issue)) {
        pushWork({ do: 'escalate', ...base, reason: `Two attempts to merge ${cfg.baseBranch} into pull request #${pr.number}, which has no run of ${late.join(', ')}, produced no new commit.` });
        return;
      }
      pushWork({ do: 'rework', ...base, reason: OUTDATED, thread, detail: `It has no run of ${late.join(', ')}, which only starts once ${cfg.baseBranch} is merged in, and ${why}.` });
      notes.push(`${lacks}. Its worker merges ${cfg.baseBranch} in, since ${why}.`);
    };
    if (pr.mergeable === 'CONFLICTING') byWorker('the two conflict');
    else if (asked && !reservationLapsed(asked.at, now, cfg.startTimeoutMinutes)) notes.push(`${lacks}. GitHub was asked to merge ${cfg.baseBranch} into it, which starts that.`);
    else if (asked) byWorker('GitHub did not do so when asked');
    else if (pr.behind === false) notes.push(`${lacks}, and it is up to date with ${cfg.baseBranch}, so crew cannot start it. See whether a check of that name still runs on pull requests.`);
    else if (times >= MAX_UPDATES) notes.push(`${lacks}. It was brought up to date ${times} times for a check without a run, so crew does not try again. See whether a check of that name still runs on pull requests.`);
    else {
      out.update.push({ do: 'update-branch', ...base, sha: pr.sha });
      notes.push(`${lacks}. GitHub is asked to merge ${cfg.baseBranch} into it, which starts that; the result is reviewed again.`);
    }
  };

  // The agents at work that started in the last minutes, on whichever machine (see "how full a machine is" above).
  const justStarted = [];
  const countRecent = (role, run) => {
    const h = hostOf(run);
    if (!outOfReach(h) && now - Date.parse(run?.at) < (SETTLE_MINUTES + LOAD_FRESH_MINUTES) * MINUTE) justStarted.push({ at: run.at, role, on: h?.environmentId ?? null });
  };
  let reviewing = 0;
  // A review under way, counted on the machine its reviewer runs on.
  const countReview = (run) => {
    countRecent('reviewer', run);
    const h = hostOf(run);
    if (h) useOf(h).reviewers += 1;
    else reviewing += 1;
  };
  reviewsStopping.forEach(countReview);
  const reviewQueue = [];
  // Reviews reserved with `crew review-start` whose reviewer was never recorded (see `reservationLapsed`), also those
  // of which only the status landed (`currentReviewRun`). One still within `startTimeoutMinutes` holds a reviewer's
  // slot, as its reviewer is likely being started; one past it holds nothing and is planned again. `crew board` shows
  // both apart from a review that is under way.
  const reviewReserved = [];
  const reservedReview = (base, run) => {
    // One that another machine reserved may have a reviewer that was never recorded.
    const lapsed = elsewhere(run) ? silentFor(run) > cfg.reviewTimeoutMinutes : reservationLapsed(run.at, now, cfg.startTimeoutMinutes);
    reviewReserved.push({ issue: base.issue, ...(base.job ? { job: true } : { pr: base.pr }), at: run.at, lapsed });
    if (lapsed) {
      const minutes = minutesSince(now, run.at);
      const what = base.job ? `job #${base.issue}'s report` : `#${base.pr}`;
      notes.push(`The review of ${what} was reserved ${Number.isFinite(minutes) ? `${minutes} minutes ago` : 'at an unknown time'}, but no reviewer was recorded, so it is planned again.`);
    }
    return lapsed;
  };

  for (const [issue, pr] of prByIssue) {
    const task = taskByNumber.get(issue);
    if (pr.isDraft || task.state === 'blocked' || stopping.has(issue)) continue;

    const run = workerRun(issue);
    // Every action on a pull request names all the tasks it covers: a rework, a merge or an escalation is the group's.
    const base = { pr: pr.number, issue, title: task.title, ...withAlso(issue) };

    // Its worker gave its place back: nothing happens to it until what it waits for is closed. What it is stacked on is
    // no such thing: it was started before that closed.
    const wait = waitOf(issue);
    if (wait) {
      const under = stackOf(runsOf(issue));
      const on = unmetOf(task).filter((d) => !under || (d !== under.issue && coveredBy.get(d)?.number !== under.pr));
      if (on.length) {
        parked.push({ issue, pr: pr.number, on });
        continue;
      }
    }
    // Its worker ended, and said why it cannot go on.
    const end = task.state === 'in-progress' ? withEnd(run).ended : null;
    if (end?.reason) {
      out.check.push({ do: 'check', role: 'worker', ...base, ref: run.ref ?? null, ...threadOf(run), ...followUp(run), ...waitsWith(end, issue, pr) });
      continue;
    }

    // Its worker is lost with its machine. The board says so first, so that a late hand-in is refused; then another goes on.
    const replaced = givenUpRun(issue, run);
    if (task.state === 'in-progress' && isAway(hostOf(run)) && !replaced) {
      out.release.push({ do: 'release', ...base, reason: lostWords(awayMinutes(run)), noWorker: true, lost: true, rework: true });
      continue;
    }

    const checks = requiredChecksState(pr, cfg.requiredChecks);
    // The failed checks that are its own to mend, apart from those that fail for everyone.
    const held = checks.failed.filter((name) => isHeld(pr, name));
    const own = checks.failed.filter((name) => !held.includes(name));
    const onlyHeld = held.length > 0 && !own.length;

    // A rework was handed out for exactly this commit and nothing was pushed since: the worker is still on it. When it no
    // longer is, and all it was to do was merge the base branch in, there was nothing to push if the commit holds that
    // already (`stackMergedIn`): that is done, and the pull request goes on below.
    const age = run ? silentFor(run) : null;
    const gone = !isOwnersChat(run) && (Boolean(end) || replaced || age > cfg.workerTimeoutMinutes);
    const nothingToMerge = gone && run?.reason === STACK_MERGED && pr.holdsStack === true;
    if (task.state === 'in-progress' && run?.role === 'rework' && run.sha === pr.sha && !nothingToMerge) {
      if (gone) {
        const tries = triesOf(issue).filter((r) => r.sha === pr.sha).length;
        if (onlyHeld && ['checks', WAITED].includes(run.reason)) {
          // Another worker could do no more than this one did.
          out.release.push({ do: 'release', ...base, reason: `Its rework started ${age} minutes ago and pushed nothing, and ${held.join(', ')} fails for a reason outside its pull request, which stays open and goes on once that is mended.`, ...(replaced ? { noWorker: true } : {}) });
        } else if (tries >= 2) {
          out.escalate.push({ do: 'escalate', ...base, reason: `Two attempts to rework pull request #${pr.number} produced no new commit.` });
        } else {
          out.rework.push({ do: 'rework', ...base, reason: run.reason ?? 'review', fresh: true, thread: null, why: replaced ? 'The machine of the worker that had it does not answer.' : `The rework started ${age} minutes ago and nothing was pushed.` });
        }
      }
      continue;
    }

    const thread = run?.thread ?? null;
    if (checks.unknown) {
      notes.push(`Pull request #${pr.number}: ${checks.unknown.join(', ')} unknown. This machine's GitHub key may not read all checks, and nothing it can read shows ${checks.unknown.length === 1 ? 'this one' : 'these'} on ${short(pr.sha)}. Unknown never counts as passed, so its review and merge wait.`);
    }

    if (onlyHeld) {
      held.forEach((name) => broken.get(name).holds.push(pr.number));
      parked.push({ issue, pr: pr.number, on: held.flatMap((name) => broken.get(name).fixes) });
      continue;
    }
    if (wait) {
      const done = (wait.on ?? []).map(refText).join(', ');
      out.rework.push({ do: 'rework', ...base, reason: WAITED, detail: `${done ? `It waited for ${done}, which is closed` : 'It was made ready again'}: merge ${cfg.baseBranch} and hand in.`, thread });
      continue;
    }
    if (own.length && own.every((name) => undecided(pr, name))) {
      awaitsBase.push(pr.number);
      continue;
    }
    if (own.length) {
      const others = held.length ? `; not its own fault, as it fails for everyone: ${held.join(', ')}` : '';
      out.rework.push({ do: 'rework', ...base, reason: 'checks', detail: `Failed: ${own.join(', ')}${others}`, thread });
      continue;
    }

    // A verdict whose status call failed: its marker is on the head commit and the status still says pending. It
    // counts as given; `crew merge` sets the status from it before it merges.
    const lost = verdictWithoutStatus(pr);
    if (pr.foreignStatus !== undefined) {
      notes.push(`Pull request #${pr.number}: the ${REVIEW_CONTEXT} status on ${short(pr.sha)} was set by ${pr.foreignStatus ?? 'someone GitHub does not name'}, not by crew's own GitHub App, so it does not count.`);
    }
    if (lost && pr.byApp) {
      notes.push(`Pull request #${pr.number} has a ${lost.result === 'approve' ? 'passing' : 'rejecting'} verdict on ${short(pr.sha)}. The verdict counts; the engine sets its ${REVIEW_CONTEXT} status.`);
    } else if (lost) {
      notes.push(`Pull request #${pr.number} has a ${lost.result === 'approve' ? 'passing' : 'rejecting'} verdict on ${short(pr.sha)}, but its ${REVIEW_CONTEXT} status still says pending: the call that sets it failed. The verdict counts.`);
    }
    const state = lost ? (lost.result === 'approve' ? 'SUCCESS' : 'FAILURE') : (pr.review?.state ?? null);
    const reviewRun = state === 'PENDING' ? currentReviewRun(pr) : null;
    // Reserved, and no reviewer recorded in time: no review is under way, whatever the pending status says.
    const lapsed = Boolean(reviewRun && !reviewRun.ref) && reservedReview(base, reviewRun);
    // A stacked pull request that must take in its base branch or its dependency's new commits first: before a review
    // or a merge, never in the middle of one, and only once its worker has handed in.
    const stacking = task.state === 'in-review' ? stackWork(pr, base, thread) : null;
    // Stacked on a pull request that closed without merging: it never merges, so it is not reviewed either. The board
    // says so (above).
    const stuck = stackNow.get(issue)?.state === 'gone';
    // The commit wants a review: what must happen first instead, or a place in the queue. A branch that is out of date
    // does not wait for its checks: GitHub runs none on one that conflicts, and they would run on the old base.
    const wantReview = () => {
      if (stacking) pushWork(stacking);
      else if (stuck) return;
      else if (isOutdated(pr)) {
        const work = outdatedWork(pr, base, thread, task, run);
        if (work) pushWork(work);
      } else if (checks.state === 'green') reviewQueue.push({ do: 'review', ...base, sha: pr.sha, round: pr.verdicts.length + 1 });
    };
    if (state === null || state === 'ERROR' || state === 'EXPECTED' || lapsed) {
      // No verdict on this commit yet. Wait for CI first: a review of a red build is wasted.
      wantReview();
    } else if (state === 'PENDING') {
      const age = silentFor(reviewRun);
      follow('reviewer', base, reviewRun, cfg.reviewTimeoutMinutes);
      if (endOf(reviewRun) || isAway(hostOf(reviewRun)) || age > cfg.reviewTimeoutMinutes) {
        out.check.push({ do: 'check', role: 'reviewer', ...base, ageMinutes: age, ...lookAt(reviewRun) });
      } else countReview(reviewRun);
      countIdle('reviewer', base, reviewRun);
    } else if (state === 'FAILURE') {
      const rejects = pr.verdicts.filter((v) => v.result === 'reject').filter(afterEscalation(issue)).length;
      if (rejects >= cfg.maxReviewRounds && !inChat(issue)) {
        out.escalate.push({ do: 'escalate', ...base, reason: `Pull request #${pr.number} was sent back ${rejects} times and still does not pass review.` });
      } else if (handedInAgain(pr)) {
        // Reworked without a new commit and handed in again: the same commit gets a new review.
        wantReview();
      } else out.rework.push({ do: 'rework', ...base, reason: 'review', round: rejects, thread });
    } else if (state === 'SUCCESS') {
      // A stacked pull request never merges before the pull request it was started on has (see "stacking" above).
      const late = lateChecks(pr, cfg, now);
      const hold = stacking ? null : stackHold(runsOf(issue), pr.sha, prState, cfg.baseBranch, issue, pr.holdsStack ?? null);
      if (stacking) pushWork(stacking);
      else if (hold) {
        if (!stuck) notes.push(`Pull request #${pr.number} is approved and waits. ${hold}`);
      }
      else if (late.length) startChecks(pr, base, thread, task, run, late);
      else if (pr.mergeable === 'CONFLICTING') {
        out.rework.push({ do: 'rework', ...base, reason: 'conflict', thread });
      } else if (pr.mergeable !== 'MERGEABLE') {
        notes.push(`Pull request #${pr.number} is approved; GitHub has not yet said whether it can merge.`);
      } else if (checks.state === 'green') out.merge.push({ do: 'merge', ...base });
    }
  }

  for (const [name, b] of broken) {
    const where = b.on === 'base' ? `on ${cfg.baseBranch} itself (${short(b.sha)})` : `on ${b.failing} of the ${b.of} open pull requests that ran it`;
    const holds = b.holds.length ? `, so no rework starts for it on ${b.holds.map((n) => `#${n}`).join(', ')}` : '';
    const list = b.fixes.map((n) => `#${n}`).join(', ');
    const drafts = b.fixes.filter((n) => taskByNumber.get(n)?.state === 'draft').map((n) => `#${n}`).join(', ');
    const fix = b.known ? `${list} fixes it and goes before everything else${drafts ? `, but ${drafts} is still a draft and starts only once it is made ready` : ''}.` : list ? `${list} passes it, so it likely has the fix and goes before everything else.` : `No open task is known to fix it: file one with a line \`Fixes check: ${name}\` in its brief.`;
    notes.push(`The check ${name} fails ${where}${holds}. ${fix}`);
  }
  if (awaitsBase.length) {
    notes.push(`Failed a check that ${cfg.baseBranch} now runs on a newer commit (${short(snap.base.sha)}), so their reworks wait for its result there: ${awaitsBase.map((n) => `#${n}`).join(', ')}.`);
  }
  const heldByCheck = new Set([...broken.values()].flatMap((b) => b.holds));
  const gaveBack = parked.filter((w) => !heldByCheck.has(w.pr));
  if (gaveBack.length) {
    notes.push(`Without a worker until what they wait for is closed, then their pull requests go on: ${gaveBack.map((w) => `#${w.issue} (waits for ${w.on.map(refText).join(', ')})`).join(', ')}.`);
  }

  // Jobs handed in with `crew report`. A reviewer, always a new agent, verifies the newest report against the world.
  // Approved, a job that is done is closed; one that failed, with its report confirmed, goes to a manager round, which
  // mends the cause and starts it again inside what the owner approved: a run that failed is no reason to ask them. So
  // that it cannot fail for ever, every `maxAttempts`th failure does go to them (`failureReason`). Rejected, it goes back
  // to its worker, with the same limit on rounds as a pull request. A job never merges anything.
  for (const job of tasks.filter((t) => t.job && t.state === 'in-review' && !stopping.has(t.number))) {
    const n = job.number;
    const base = { issue: n, title: job.title, job: true };
    const report = latestReport(n);
    if (!report) {
      out.release.push({ do: 'release', ...base, reason: 'It is in review without a report from `crew report`.' });
      continue;
    }
    const verdict = last(verdictsOn(n, report));
    const rejects = (jobOf(n).verdicts ?? []).filter((v) => v.result === 'reject').filter(afterEscalation(n)).length;
    if (verdict?.result === 'approve') {
      if (report.result === 'done') out.close.push({ do: 'close', ...base });
      else out.escalate.push({ do: 'escalate', ...base, reason: failureReason(n, failuresOf(jobOf(n)), cfg) });
    } else if (verdict?.result === 'reject') {
      if (rejects >= cfg.maxReviewRounds) {
        out.escalate.push({ do: 'escalate', ...base, reason: `Job #${n} was sent back ${rejects} times and its report still does not pass review.` });
      } else out.rework.push({ do: 'rework', ...base, reason: 'review', round: rejects, thread: workerRun(n)?.thread ?? null });
    } else {
      const run = jobReviewRun(n, report);
      const age = run ? silentFor(run) : null;
      const lapsed = Boolean(run && !run.ref) && reservedReview(base, run);
      follow('reviewer', base, run, cfg.reviewTimeoutMinutes);
      if (!run || lapsed) reviewQueue.push({ do: 'review', ...base, report: report.at, round: (jobOf(n).verdicts ?? []).length + 1 });
      else if (endOf(run) || isAway(hostOf(run)) || age > cfg.reviewTimeoutMinutes) out.check.push({ do: 'check', role: 'reviewer', ...base, ageMinutes: age, ...lookAt(run) });
      else countReview(run);
    }
  }

  // After-merge steps: at most one agent at a time, on the newest commit that has them due.
  const am = snap.afterMerge ?? null;
  // Whether the branch is broken: the newest verdict of the after-merge steps on the code (see "A broken branch stops
  // the line" below).
  const line = lineOf(am);
  const stopped = line?.state === AFTER_MERGE_BROKEN ? { sha: line.sha, note: line.note ?? null } : null;
  // Steps reserved with `crew after-merge start` whose agent was never recorded (`reserved`, which only the machine that
  // reserved them can tell) run nowhere once `startTimeoutMinutes` have passed: they hold nothing, and the head's are
  // due again, as `afterMergeHolder` lets them be reserved again.
  const amLapsed = (x) => Boolean(x?.reserved) && reservationLapsed(x.at, now, cfg.startTimeoutMinutes);
  const headLapsed = am?.state === 'running' && amLapsed(am);
  const earlierLapsed = am?.state !== 'running' && amLapsed(am?.earlier);
  for (const x of [headLapsed && am, earlierLapsed && am.earlier].filter(Boolean)) {
    const since = minutesSince(now, x.at);
    notes.push(`The after-merge steps for ${short(x.sha)} were reserved ${Number.isNaN(since) ? 'at an unknown time' : `${since} minutes ago`}, but no agent was recorded, so they hold nothing${x === am ? ' and are planned again' : ''}.`);
  }
  // The steps of an earlier commit may still be running after another merge moved the head on.
  const amActive = headLapsed || earlierLapsed ? null : am?.state === 'running' ? am : (am?.earlier ?? null);
  let amRunning = 0;
  if (amActive) {
    // Without a note of it on this machine, another one may be running them (`crew after-merge start` notes it here).
    const age = engine && !amActive.ref && !amActive.reserved ? Math.min(minutesSince(now, amActive.at), minutesSince(now, engine.since)) : minutesSince(now, amActive.at);
    follow('after-merge', { sha: amActive.sha }, amActive, cfg.afterMergeTimeoutMinutes);
    if (endOf(amActive) || (age != null && age > cfg.afterMergeTimeoutMinutes)) {
      out.check.push({ do: 'check', role: 'after-merge', sha: amActive.sha, ref: amActive.ref ?? null, ...threadOf(amActive), ageMinutes: age, ...withEnd(amActive) });
    } else {
      amRunning = 1;
      countRecent('worker', { at: amActive.at });
    }
  }
  // Due: queued on the head, or missed there. A head without any status while an earlier commit of the branch has
  // one was merged without its steps being queued; they are due exactly as if they had been. A project whose steps
  // never ran has no such commit, so setting crew up or adding steps does not run them for what is already there.
  const amMissed = am?.state === null && am.missed === true;
  // Steps that could not run (blocked) stay due: they are tried again once `afterMergeRetryMinutes` have passed since
  // the last try, AFTER_MERGE_RETRIES times for one commit. Something outside the code (a locked secret store, a server
  // that was down) is often gone a while later. After that it is the manager's: `crew after-merge queue`.
  let amRetry = null;
  let amRetryWaiting = false;
  if (am?.state === AFTER_MERGE_BLOCKED && am.sha) {
    const retried = Math.max(0, (am.blockedRuns ?? 1) - 1);
    const note = am.note ? ` (${am.note})` : '';
    if (retried >= AFTER_MERGE_RETRIES) {
      notes.push(`The after-merge steps for ${short(am.sha)} could not run${note}, and were tried again ${retried} times. They are not tried again by themselves: \`crew after-merge queue\` runs them once the cause is fixed.`);
    } else {
      const at = Date.parse(am.at) + cfg.afterMergeRetryMinutes * MINUTE;
      if (!(now < at)) amRetry = retried + 1;
      else {
        amRetryWaiting = true;
        notes.push(`The after-merge steps for ${short(am.sha)} could not run${note}. They are tried again at ${utc(at)} (${retried + 1} of ${AFTER_MERGE_RETRIES}).`);
      }
    }
  }
  // Checks the project named may open a stopped line instead ("a stopped line goes first" above). Their steps then count
  // as passed, so no agent starts for them.
  const opening = lineOpening(am, now, cfg.startTimeoutMinutes);
  if (opening?.state === 'green') out.openLine.push({ do: 'open-line', sha: am.sha, checks: opening.names, owed: opening.owed });
  let amWanted = (am?.state === 'queued' || amMissed || amRetry != null || headLapsed) && Boolean(am.sha) && opening?.state !== 'green';
  // Batching (`afterMergeEveryMinutes`): steps due after a merge wait until that long after the steps last started on
  // any commit of the branch, so one run, for the head, covers every merge in between. Slow steps (a deploy, a long
  // test run) otherwise hold an agent slot after every merge. Never held: a retry of steps that could not run, steps
  // on a commit that ran them before (queued again by hand), and steps while the branch is broken, since a later
  // commit passing them is what starts the line again. Nor are they held once the project is quiet: nothing being
  // worked on, reviewed or waiting to merge, so the last merge of a day is not left without its steps.
  let amWaits = null;
  const every = afterMergeEvery(cfg);
  const lastStart = am?.lastStart ?? null;
  if (amWanted && every > 0 && amRetry == null && !(am.blockedRuns > 0) && stopped == null && lastStart?.at && lastStart.sha !== am.sha) {
    const at = Date.parse(lastStart.at) + every * MINUTE;
    const quiet = !tasks.some((t) => (t.state === 'in-progress' || t.state === 'in-review') && !idleWork([t.number])) && [...coveredBy.keys()].every((n) => idleWork([n]));
    if (now < at && !quiet) {
      amWanted = false;
      amWaits = { sha: am.sha, at: new Date(at).toISOString() };
      const since = minutesSince(now, lastStart.at);
      notes.push(
        `The after-merge steps for ${short(am.sha)} wait to cover later merges too: they last started ${since} minute${since === 1 ? '' : 's'} ago, on ${short(lastStart.sha)}, and start at ${utc(at)} (afterMergeEveryMinutes is ${every}), or sooner once nothing is being worked on, reviewed or waiting to merge.`,
      );
    }
  }
  const amDue = amWanted && !amActive;
  if (amWanted && amActive) {
    notes.push(`After-merge steps for ${short(am.sha)} wait for those on ${short(amActive.sha)} to finish.`);
  }
  if (amDue && amMissed) {
    notes.push(`The head ${short(am.sha)} has no ${AFTER_MERGE_CONTEXT} status while an earlier commit has one: its after-merge steps were never queued, so they are due now.`);
  }

  // The limit on agents in total. Every agent that starts to work takes a place, in this order: whatever mends a check
  // that fails for everyone, after-merge steps, the work of priority tasks, reworks, reviews, a manager round for a task
  // the crew could not get done, new tasks, any other manager round. After-merge steps come this early because they are one agent at a time, and behind work that keeps coming
  // they would wait for ever. Merges, releases, checks and questions start no agent and are never held. A group of
  // tasks is one worker.
  let workers = 0;
  // One that was given up with its machine has no place there any more; whoever takes its work over needs one.
  const isWorkedOn = (t) => t.state === 'in-progress' && !givenUpRun(t.number, workerRun(t.number));
  for (const t of tasks.filter((x) => isWorkedOn(x) && !leadOf.has(x.number) && !inChat(x.number))) {
    if (!stopping.has(t.number)) follow('worker', { issue: t.number, title: t.title }, workerRun(t.number), cfg.workerTimeoutMinutes);
    countRecent('worker', workerRun(t.number));
    const h = hostOf(workerRun(t.number));
    if (h) useOf(h).workers += 1;
    else workers += 1;
    const run = workerRun(t.number);
    const pr = prByIssue.get(t.number);
    if (run) countIdle('worker', { issue: t.number, title: t.title, ...withAlso(t.number), ...(run.role === 'rework' && pr ? { pr: pr.number } : {}) }, run);
  }
  // A manager round counts as one agent from its reservation until it reports done or its time limit passes.
  const rounds = roundState(snap.rounds ?? {}, now, cfg.managerRoundTimeoutMinutes ?? DEFAULT_CONFIG.managerRoundTimeoutMinutes, cfg.startTimeoutMinutes);
  const roundHost = hostOf(rounds.holder);
  if (isAway(roundHost)) out.check.push({ do: 'check', role: 'round', key: 'manager round', ref: null, lost: true, ageMinutes: minutesSince(now, rounds.holder.at) });
  if (roundHost) useOf(roundHost).rounds += 1;
  if (rounds.holder) countRecent('round', rounds.holder);
  const roundRunning = rounds.holder && !roundHost ? 1 : 0;
  // A hunter counts as one agent from its reservation until it reports done. Nobody watches it, so one that ended without a
  // word, or is at it past the time a reviewer gets, is stopped (`over`).
  const hunts = huntState(snap.hunts, now, cfg.startTimeoutMinutes);
  const hunting = hunts.holder && !elsewhere(hunts.holder) ? 1 : 0;
  if (hunting) {
    const run = hunts.holder;
    countRecent('reviewer', run);
    follow('hunter', {}, run, cfg.reviewTimeoutMinutes);
    const over = endOf(run) ? 'it ended without a report' : minutesSince(now, run.at) > cfg.reviewTimeoutMinutes ? 'it took longer than a hunt may' : null;
    idleAtWork.push({ role: 'hunter', part: run.part, ref: run.ref ?? null, ...threadOf(run), at: run.at, ...(over ? { over } : {}) });
  }
  const agents = workers + reviewing + amRunning + roundRunning + hunting;
  // What is left of each limit. Below zero when more runs than it allows, so that a place given up is not one free.
  const leftOf = (limit, n) => (limit == null ? Infinity : limit - n);
  let slots = leftOf(lim.maxAgents, agents);
  let free = leftOf(lim.maxWorkers, workers);
  let reviewSlots = leftOf(lim.maxReviewers, reviewing);

  // What this project runs on other machines, before anything is planned. A limit set with `crew limit` counts it too.
  const awayAgents = [...inUse.keys()].reduce((sum, h) => sum + agentsOn(h), 0);
  const awayOf = (kind) => [...inUse.values()].reduce((sum, u) => sum + u[kind], 0);
  let agentsLeft = leftOf(machine.limits?.agents, agents + awayAgents);
  let workersLeft = leftOf(machine.limits?.workers, workers + awayOf('workers'));
  let reviewersLeft = leftOf(machine.limits?.reviewers, reviewing + awayOf('reviewers'));

  // The machine's limits across all its projects (`machine.maxAgents`, `maxWorkers` and `maxReviewers` in its
  // defaults.json). The room is what a limit leaves after the other projects' agents and this project's own. Whoever
  // ticks first takes it.
  const machineMax = machine.maxAgents ?? null;
  const others = othersRunning(machine.others, snap.repo, now);
  const othersOn = (h) => others.hosts?.[h.environmentId] ?? 0;
  let room = leftOf(machineMax, others.agents + agents);
  let workerRoom = leftOf(machine.maxWorkers, (others.workers ?? 0) + workers);
  let reviewerRoom = leftOf(machine.maxReviewers, (others.reviewers ?? 0) + reviewing);
  if ((machineMax != null || machine.maxWorkers != null || machine.maxReviewers != null || hosts.length) && others.stale.length) {
    const words = others.stale.map((r) => `${allAgents(r)} at ${r.at && !Number.isNaN(Date.parse(r.at)) ? utc(Date.parse(r.at)) : 'an unknown time'}`).join(', ');
    // The other projects are not named: these notes can be read in any project, a public one too.
    holdNotes.push(`${others.stale.length} other project(s) on this machine last counted agents longer ago than three of their heartbeats (${words}). Their engines are not ticking, so those counts were ignored and those agents are not counted against the machine's limit. \`crew where\` shows which projects.`);
  }

  const onHosts = hosts
    .filter((h) => hostProject(h, snap.repo) || inUse.has(h))
    .concat([UNKNOWN_HOST, OTHER_ENGINE].filter((h) => inUse.has(h)))
    .map((h) => ({ of: h, row: { name: h === OTHER_ENGINE ? 'the machine that held the engine before' : h.name, environmentId: h.environmentId, workers: useOf(h).workers, reviewers: useOf(h).reviewers, managerRound: useOf(h).rounds, agents: agentsOn(h), maxAgents: h.maxAgents ?? null, otherProjectsAgents: othersOn(h) } }));
  if (inUse.has(UNKNOWN_HOST)) {
    notes.push(`${agentsOn(UNKNOWN_HOST)} agent(s) of this project run on a machine that this one's settings (machine.hosts) do not name, so they cannot be reached from here.`);
  }
  if (inUse.has(OTHER_ENGINE)) {
    notes.push(`${agentsOn(OTHER_ENGINE)} agent(s) of this project were started by the machine that held the engine before this one took over at ${utc(Date.parse(engine.since))}, and cannot be looked at from here. Each may still hand in; work of one that has not after its time limit, counted from then, starts anew.`);
  }

  // How full a machine is now (`roomOf`), null for this one, or null when that is not known. What this tick sends there is
  // in `justStarted` too.
  // `leave`: how many places are to stay free there for other projects' stopped lines, each with a worker's need.
  const everyRecent = () => [...justStarted, ...(others.recent ?? [])];
  const standing = (h, leave = 0) => {
    const of = h ?? machine;
    const reading = freshLoad(of.load, now);
    return reading && roomOf({ reading, minFreeGb: of.minFreeGb, main: !h, soon: soonTaken(everyRecent(), h?.environmentId ?? null, reading, machine.needGb) + leave * (machine.needGb ?? NEED_GB).worker });
  };
  const isFull = (h, leave = 0) => Boolean(standing(h, leave)?.full);
  // How many places here an agent for `role` leaves to them: none for the steps of this project's own stopped line, nor
  // for one that takes over a place its work has already (`inPlace`), which would stay taken and serve nobody.
  const waitFirst = others.first?.length ?? 0;
  const leaves = (role, inPlace = false) => (inPlace || (role === 'after-merge' && stopped) ? 0 : waitFirst);

  // Whether a host's settings and limits let it take an agent for `role`. Its `maxAgents` holds over all projects
  // together, the project's entry for this project alone. A worker that takes up its own work again (`again`) starts
  // nothing new there, so it may also after the host's date.
  const under = (n, limit) => limit == null || n < limit;
  const hostTakes = (h, role, again = false) => {
    const p = hostProject(h, snap.repo);
    if (!again && (!p?.roles.includes(role) || !hostIsOpen(h, now))) return false;
    const u = useOf(h);
    if (!under(agentsOn(h) + othersOn(h), h.maxAgents) || !under(agentsOn(h), p?.maxAgents)) return false;
    return role === 'worker' ? under(u.workers, p?.maxWorkers) : role === 'reviewer' ? under(u.reviewers, p?.maxReviewers) : true;
  };
  // What keeps this machine from taking an agent for `role`, or null.
  const hereStops = (role, inPlace) => {
    if (role === 'worker' && free <= 0) return 'worker';
    if (role === 'reviewer' && reviewSlots <= 0) return 'reviewer';
    if (slots <= 0) return 'limit';
    if (room <= 0) return 'machine';
    if (role === 'worker' && workerRoom <= 0) return 'machineWorkers';
    if (role === 'reviewer' && reviewerRoom <= 0) return 'machineReviewers';
    if (isFull(null)) return 'load';
    const leave = leaves(role, inPlace);
    return leave && (room <= leave || isFull(null, leave)) ? 'line' : null;
  };

  // The machines whose load the engine is to read: those that could take something this tick wants to start, had it been
  // known how full they are. Read once, a reading serves every project here while it is fresh. That one did not come
  // holds as long as one that did: the machine is not asked again meanwhile, and the fixed numbers decide, or a tick
  // could go on asking for ever. A host that is left out is asked again once it has rested.
  const loadWanted = new Set();
  const wantLoad = (h) => {
    const { load, unanswered } = h ?? machine;
    if (!h && !machine.askLoad) return;
    if (unanswered && now - Date.parse(unanswered) < LOAD_FRESH_MINUTES * MINUTE) return;
    if (h && hostIsDown(h, now) ? !restsStill(h, now) : !freshLoad(load, now)) loadWanted.add(h);
  };

  // Also those that have agents of this project, whether anything starts or not: it is how a machine that went away is
  // noticed. And those with an agent that is still to be stopped.
  const lostAgents = (machine.lostAgents ?? []).map((a) => ({ ...a, on: hosts.find((h) => h.tag === a.host) })).filter((a) => a.on && now - Date.parse(a.at) < LOST_KEPT_DAYS * DAY);
  for (const h of hosts.filter((x) => (inUse.has(x) && agentsOn(x) > 0) || lostAgents.some((a) => a.on === x))) wantLoad(h);
  for (const { id, ref, thread, on, at } of lostAgents) {
    if (Date.parse(on.heard) > Date.parse(at) && !on.silence && !hostIsDown(on, now)) out.stopLost.push({ do: 'stop-lost', key: id, ref, ...(thread ? { thread } : {}), host: on.name, environmentId: on.environmentId });
  }

  // What only the usual machine can do waits for that while a stand-in holds the engine. After-merge steps too, unless its
  // owner said that they can run there (`crew engine --after-merge yes`).
  const USUAL = 'usual';
  const standIn = engine?.place === 'stand-in';
  const mainHere = standIn ? USUAL : null;

  // Where an agent for `role` starts: `{ host, why }`, `host` null for this machine, or `{ stop }`, what keeps it from
  // starting. Of the machines that may take it and are not full, the one with most room (`mostRoom`), and among equals
  // the hosts in the order the owner listed them and then this machine (`machine.mainFirst` puts it first): taking load
  // off this one is what a host is for. `only` leaves one machine to choose from: null for this one, or a host. `ask`
  // false is for a look that starts nothing yet, for which no load is worth reading.
  const nameOf = (h) => h?.name ?? 'this machine';
  const placeFor = (role, only, ask = true, inPlace = false) => {
    if (only === USUAL) return { stop: 'usual' };
    if (role === 'worker' && workersLeft <= 0) return { stop: 'worker' };
    if (role === 'reviewer' && reviewersLeft <= 0) return { stop: 'reviewer' };
    const away = only === null ? [] : only ? [only].filter((h) => hostTakes(h, role, true)) : hosts.filter((h) => hostTakes(h, role));
    const open = away.filter((h) => !hostIsDown(h, now) && !isFull(h));
    const stop = only ? 'host' : hereStops(role, inPlace);
    if (ask && agentsLeft > 0) [...away, ...(!only && (!stop || stop === 'load') ? [null] : [])].forEach(wantLoad);
    if (!stop) open.splice(machine.mainFirst ? 0 : open.length, 0, null);
    if (!open.length) return { stop };
    if (agentsLeft <= 0) return { stop: 'together' };
    const rooms = open.map((h) => standing(h, h ? 0 : leaves(role, inPlace))?.left ?? null);
    const i = mostRoom(rooms);
    const rest = open.map((h, k) => [h, rooms[k]]).filter((_, k) => k !== i);
    const words = ([h, left]) => `${nameOf(h)} ${left == null ? 'not known' : gb(left)}`;
    const why = only !== undefined ? 'it can run nowhere else' : !rest.length ? 'the only machine with a place for it' : rooms.includes(null) ? `first in line; memory to spare: ${open.map((h, k) => words([h, rooms[k]])).join(', ')}` : `${rooms[i] < Math.max(...rooms) ? 'as much room as any, and first in line' : 'most room'}: ${gb(rooms[i])} to spare, ${rest.map(words).join(', ')}`;
    return { host: open[i], why };
  };

  // An agent for `role` takes a place on a machine (`n` 1), or gives its place up (-1). What this tick adds here is in
  // `startingHere`, by role.
  const KINDS = { worker: 'workers', reviewer: 'reviewers', round: 'rounds' };
  const startingHere = { worker: 0, reviewer: 0, round: 0, 'after-merge': 0, hunter: 0 };
  const occupy = (host, role, n) => {
    agentsLeft -= n;
    if (role === 'worker') workersLeft -= n;
    if (role === 'reviewer') reviewersLeft -= n;
    if (host) {
      useOf(host)[KINDS[role]] += n;
      useOf(host).starting += n;
      return;
    }
    startingHere[role] += n;
    slots -= n;
    room -= n;
    if (role === 'worker') [free, workerRoom] = [free - n, workerRoom - n];
    if (role === 'reviewer') [reviewSlots, reviewerRoom] = [reviewSlots - n, reviewerRoom - n];
  };
  // Where each agent of this tick goes and why, for `crew host`: by the key `recordPlaced` (lib/state.mjs) is called with.
  const placing = {};
  // The places those agents take, by the same key (see "places that are taken before their agents start").
  const taking = {};
  // What waits, by what holds it (`stop`).
  const held = { worker: [], reviewer: [], limit: [], together: [], machine: [], machineWorkers: [], machineReviewers: [], load: [], line: [], host: [], usual: [] };
  /** Gives `what` a place for `role`, or notes what holds it. Returns `{ host }` or null. */
  const take = (what, role, { only, key, inPlace = false, from }) => {
    const place = placeFor(role, only, true, inPlace);
    if (place.stop) {
      held[place.stop].push(what);
      return null;
    }
    occupy(place.host, role, 1);
    justStarted.push({ at: snap.now, role: { 'after-merge': 'worker', hunter: 'reviewer' }[role] ?? role, on: place.host?.environmentId ?? null });
    placing[key] = { on: place.host?.environmentId ?? null, what, why: place.why };
    taking[key] = { role, on: place.host?.environmentId ?? null, ...(from === undefined ? {} : { from }) };
    return place;
  };
  const placed = (host, role) => (host ? startOn(host, snap.repo, role, cfg.models) : {});
  // Work that only this machine can do: a brief that says `Runs on: main machine`, or a job whose brief does not say
  // `Runs on: any machine`. For a pull request, the work of any task it covers. That line is about the work, so a review
  // of it stays here too when the reviewer runs things, and may run anywhere when it judges by reading. Not so for a job:
  // its report is checked against the world, from where the job itself may run.
  const coveredTasks = (a) => [a.issue, ...(a.also ?? [])].map((n) => taskByNumber.get(n)).filter(Boolean);
  const tied = (t) => Boolean(t.mainMachine || (t.job && !t.anyMachine));
  const mainOnly = (a) => coveredTasks(a).some(tied);
  const reviewHere = (r) => coveredTasks(r).some((t) => t.job && tied(t)) || (mainOnly(r) && !reviewsByReading(cfg, coveredTasks(r)));

  // What to start. A task holds its areas until it is merged, so no more workers edit the same part at once than the
  // project allows there (`maxTasksPerArea`, one unless it is set). A task an open pull request covers is in flight
  // whatever its label says.
  // One in a chat the owner left lets its areas go after a day (CHAT_HOLDS_MINUTES), also when its pull request was closed.
  const leftInChat = (t) => !t.job && TAKEN_LABELS.includes(t.state) && inChat(t.number) && !coveredBy.has(t.number) && minutesSince(now, workerRun(t.number).at) > CHAT_HOLDS_MINUTES;
  const inFlight = tasks.filter((t) => (t.state === 'in-progress' || t.state === 'in-review' || coveredBy.has(t.number)) && !leftInChat(t));
  // Who holds each area. A group is one worker, so it holds an area once, under its lead. A stacked task is not held
  // back by the areas of the tasks it is stacked on (`exempt`): it builds on their work, which is in review and not
  // being edited.
  const areaLimit = areaLimits(cfg);
  const areaBook = () => {
    const holders = new Map();
    return {
      hold: (t, lead) => t.area.forEach((a) => holders.set(a, new Set([...(holders.get(a) ?? []), lead]))),
      // Those of a worker's areas that have no room for it.
      full: (members, exempt) => [...new Set(members.flatMap((t) => t.area))].filter((a) => [...(holders.get(a) ?? [])].filter((n) => !exempt.has(n)).length >= areaLimit(a)),
    };
  };
  // Idle work that nobody is on holds none against the rest, only against other idle work (`all`).
  const areasInFlight = (all = false) => {
    const book = areaBook();
    for (const t of inFlight) {
      const lead = leadOf.get(t.number) ?? t.number;
      if (all || !idleWork([t.number]) || idleAtWork.some((a) => a.role === 'worker' && a.issue === lead) || taskByNumber.get(lead)?.state === 'in-progress') book.hold(t, lead);
    }
    return book;
  };
  const areas = areasInFlight();
  // Nor is a task held back by one that waits for it, with its pull request open and nobody on it (`parked`): that one
  // would hold the area until it merges, and wait for ever.
  const inOrder = startOrder(snap.order);
  const goesFirst = (a, b) => Number(fixing.has(b.number)) - Number(fixing.has(a.number)) || inOrder(a, b);
  // The ready tasks, and the group each goes in (see "groups" above). Covered by an open pull request: its work is handed
  // in already, and starting it again would do it twice. Cancelled: it goes back to ready or to a draft with `crew
  // stopped` first. A job ends in a report, not in a pull request, so it is never done together with anything. A mission waits
  // for a chat.
  const readyNow = tasks.filter((t) => t.state === 'ready' && !t.mission && !coveredBy.has(t.number) && !stopping.has(t.number));
  const givenUpOn = (t) => (snap.releases[t.number] ?? 0) >= cfg.maxAttempts;
  const lineHolds = (t) => Boolean(stopped) && !t.priority && !fixing.has(t.number);
  // A group with what keeps it from starting, whatever the line does: `on` is what it waits for, `numberProblems` why its
  // numbers cannot be handed out (to the task a worker is started on, which records them for all), and `tried` which of
  // its tasks have used up their tries.
  const withHolds = ({ lead, members }) => {
    const own = new Set(members.length > 1 ? members.map((t) => t.number) : []);
    return {
      lead,
      members,
      on: [...new Set(members.flatMap(unmetOf))].filter((d) => !own.has(d)),
      numberProblems: takesProblems(groupTakes(members), snap.counters ?? {}, givenNumbers(runsOf(lead.number))),
      tried: members.filter(givenUpOn),
    };
  };
  // While the line is stopped, the tasks of a group that may start do not wait for those that may not. Only of a group
  // that could start if the line were open: any other stays whole, or a broken branch would start what waits without one.
  const splitByLine = (group) => {
    if (group.on.length || group.numberProblems.length || group.tried.length) return [group];
    return [group.members.filter((t) => !lineHolds(t)), group.members.filter(lineHolds)].flatMap(groupsOf).map(withHolds);
  };
  const inTurn = [...readyNow].sort(goesFirst);
  const groups = [...inTurn.filter((t) => t.job).map((t) => ({ lead: t, members: [t] })), ...groupsOf(inTurn.filter((t) => !t.job))];
  const groupOf = new Map(groups.map(withHolds).flatMap(splitByLine).flatMap((g) => g.members.map((t) => [t.number, g])));
  const needsOf = (n) => groupOf.get(n)?.on ?? (taskByNumber.has(n) ? unmetOf(taskByNumber.get(n)) : []);

  const neededBy = parked.map((w) => {
    const needs = new Set();
    const todo = w.on.filter((d) => !isOutside(d));
    while (todo.length) {
      const n = workOf(todo.pop());
      if (n == null || needs.has(n)) continue;
      needs.add(n);
      todo.push(...needsOf(n).filter((d) => !isOutside(d)));
    }
    return { issue: w.issue, needs };
  });
  const stackOnOf = new Map();
  const exemptFor = ({ lead, members }) => {
    const pr = stackOnOf.get(lead.number)?.pr;
    return new Set([...(pr ? [pr.issue, ...(pr.issues ?? [])] : []), ...neededBy.filter((w) => members.some((t) => w.needs.has(t.number))).map((w) => w.issue)]);
  };

  // The daily cap counts the tasks this machine started for a new worker in the last 24 hours. Reviews and reworks are
  // not counted or held: they finish work already started.
  const cap = lim.maxStartsPerDay;
  const recent = (machine.starts ?? []).map((at) => Date.parse(at)).filter((t) => t > now - DAY && t <= now).sort((a, b) => a - b);
  let startsLeft = cap == null ? Infinity : Math.max(0, cap - recent.length);
  const atDailyCap = startsLeft === 0;
  // When the count drops below the cap: once the oldest starts that keep it there are 24 hours old. Never with a cap of 0.
  const nextStartAt = atDailyCap && cap > 0 ? new Date(recent[recent.length - cap] + DAY).toISOString() : null;
  const heldByCap = [];

  // What goes first (see "the limit on agents in total" above): the work that mends a check which fails for everyone,
  // then that of priority tasks. In each of these, finishing comes before starting: reworks, reviews, new tasks.
  const isFix = (a) => [a.issue, ...(a.also ?? [])].some((n) => fixing.has(n));
  const isUrgent = (a) => [a.issue, ...(a.also ?? [])].some((n) => taskByNumber.get(n)?.priority);
  const turnOf = (a) => (isFix(a) ? 'fix' : isUrgent(a) ? 'priority' : isIdle(a) ? 'idle' : 'rest');

  // What a held action is called in a note: a pull request by its number, a job (which has none) by its issue.
  const subject = (a) => (a.job ? `job #${a.issue}` : `#${a.pr}`);

  // A rework is a worker at work, whether it is sent to the thread that wrote the change or to a new one, so it waits
  // for a place like any other. In its thread it goes on where that is, and waits for a place there. One without a
  // thread, or marked fresh, is placed as any new worker, and so is one whose thread is on a host that does not answer
  // or is no longer in the settings: nothing can be sent there.
  // Each names the commit it was decided on: when the worker hands in another before it starts, it is not carried out.
  const reworks = out.rework.map((r) => (r.pr == null ? r : { ...r, sha: prByIssue.get(r.issue).sha }));
  out.rework = [];
  const placeRework = (planned) => {
    let r = planned;
    const run = workerRun(r.issue);
    // It goes into the owner's chat and nowhere else, and takes no place there.
    if (isOwnersChat(run)) {
      if (run.thread) out.rework.push({ ...r, fresh: false, thread: run.thread, here: true, ...followUp(run) });
      else notes.push(`${subject(r)} needs more work (${r.reason}), and the owner's chat that builds it has no thread on record, so nothing can be sent there: that chat has to look itself (\`crew show ${r.issue}\`).`);
      return;
    }
    const away = hostOf(run);
    // Nor does it go to a machine that was told to leave, unless its worker is still at it there.
    const lost = away && (outOfReach(away) || hostIsDown(away, now) || (away.left && !isWorkedOn(taskByNumber.get(r.issue))));
    if (r.thread && !r.fresh && lost) r = { ...r, fresh: true, thread: null };
    const own = Boolean(r.thread) && !r.fresh;
    // Its task still counts as worked on: its worker has a place, which a new one in its stead takes over.
    const hasPlace = isWorkedOn(taskByNumber.get(r.issue));
    const what = `rework of ${subject(r)}`;
    const key = `worker:${r.issue}`;
    if (own && hasPlace) {
      out.rework.push({ ...r, ...followUp(run) });
      return;
    }
    if (hasPlace) occupy(away, 'worker', -1);
    const place = take(what, 'worker', { key, only: own ? away : mainOnly(r) || isIdle(r) ? mainHere : undefined, inPlace: hasPlace && !away, from: !hasPlace ? undefined : away ? (away.environmentId ?? undefined) : null });
    if (!place && hasPlace) occupy(away, 'worker', 1);
    if (place && own) placing[key].why = 'its worker is there';
    if (place) out.rework.push({ ...r, ...(own ? followUp(run) : placed(place.host, 'worker')) });
  };

  reviewQueue.sort(reviewOrder(taskByNumber));
  const placeReview = (r) => {
    const place = take(`review of ${subject(r)}`, 'reviewer', { key: `reviewer:${r.job ? `job-${r.issue}` : r.pr}`, only: reviewHere(r) || isIdle(r) ? mainHere : undefined });
    if (place) out.review.push({ ...r, ...placed(place.host, 'reviewer') });
  };

  // Tasks without a pull request to judge them by.
  const reserved = [];
  for (const task of tasks) {
    // A follower's lead answers for it. A task being stopped is checked again once it is back.
    if (leadOf.has(task.number) || stopping.has(task.number)) continue;
    const pr = prByIssue.get(task.number);
    if (pr && !pr.isDraft) continue;
    if (task.state === 'in-progress' && inChat(task.number) && task.mission) {
      const heard = Math.max(...[workerRun(task.number).at, missionOf(task.number).last?.at].map((at) => Date.parse(at) || 0));
      const days = Math.floor((now - heard) / DAY);
      if (days >= CHAT_QUIET_DAYS) notes.push(`Mission #${task.number} has had no note of a round for ${days} days. Another chat can go on with it (\`crew claim ${task.number} --here --take-over\`), and \`crew cancel ${task.number} --draft\` keeps it for later.`);
      continue;
    }
    if (task.state === 'in-progress' && inChat(task.number)) {
      const days = Math.floor(minutesSince(now, workerRun(task.number).at) / 1440);
      if (days >= CHAT_QUIET_DAYS) notes.push(`Task #${task.number} has been in a chat with the owner for ${days} days, and nothing is handed in. If they do not want to go on with it there, \`crew cancel ${task.number}\` gives it to a worker, and \`--draft\` keeps it for later.`);
      continue;
    }
    if (task.state === 'in-progress') {
      const run = workerRun(task.number);
      const since = run?.at ?? task.updatedAt;
      if (elsewhere(run)) {
        // Nobody here can look at its worker, nor say whether a reservation got one.
        const age = silentFor(run);
        if (age > cfg.workerTimeoutMinutes) {
          out.release.push({ do: 'release', issue: task.number, title: task.title, ...withAlso(task.number), reason: `Its worker was started by the machine that held the engine before, and has handed in nothing in the ${age} minutes since another one took over. A new worker goes on from what it pushed.`, noWorker: true, elsewhere: true });
        }
        continue;
      }
      if (isAway(hostOf(run)) || givenUpRun(task.number, run)) {
        // Also when no worker was recorded: one may have started there all the same. And once more when the board says that
        // it was given up, but still has it in progress.
        out.release.push({ do: 'release', issue: task.number, title: task.title, ...withAlso(task.number), reason: lostWords(awayMinutes(run)), noWorker: true, lost: true });
        continue;
      }
      if (!hasWorker(run)) {
        // Reserved, but no run marker names a worker: `crew claim` ran and the agent was never started, or the label
        // was set without a claim at all. A reservation is not real work, so it does not get the worker's time limit,
        // which a project may set to hours; it is freed after minutes. No worker tried, so it is no attempt either.
        reserved.push(task.number, ...alsoOf(task.number));
        const ms = now - Date.parse(since);
        if (!(ms < cfg.startTimeoutMinutes * MINUTE)) {
          const minutes = Math.round(ms / MINUTE);
          const words = Number.isNaN(ms) ? 'at an unknown time' : `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
          out.release.push({
            do: 'release',
            issue: task.number,
            title: task.title,
            ...withAlso(task.number),
            reason: `It was reserved ${words}, but no worker was started.`,
            noWorker: true,
          });
        }
        continue;
      }
      const age = minutesSince(now, since);
      const { ended } = withEnd(run);
      if (ended || age > cfg.workerTimeoutMinutes) {
        // A draft pull request is open too: with a reason, the task waits with it when it can.
        const how = ended?.reason && pr ? waitsWith(ended, task.number, pr) : ended ? { ended } : {};
        out.check.push({ do: 'check', role: 'worker', issue: task.number, title: task.title, ...withAlso(task.number), ref: run?.ref ?? null, ...threadOf(run), ageMinutes: age, ...followUp(run), ...how });
      }
    } else if (task.state === 'in-review' && !pr && !task.job && inChat(task.number)) {
      // Back to ready, a worker would start on what the owner is building.
      notes.push(`The pull request of task #${task.number}, which the owner builds in a chat, was closed without merging. Nothing is started for it: hand it in again from that chat (\`crew submit ${task.number}\`), or ${task.mission ? `\`crew cancel ${task.number} --draft\` keeps it for later` : `\`crew cancel ${task.number}\` gives it to a worker, and \`--draft\` keeps it for later`}.`);
    } else if (task.state === 'in-review' && !pr && !task.job) {
      out.release.push({ do: 'release', issue: task.number, title: task.title, ...withAlso(task.number), reason: 'Its pull request was closed without merging.' });
    }
  }

  // A broken branch stops the line. While the newest verdict of the after-merge steps on the code is `broken`, only
  // priority tasks start: every other worker would build on a base that does not build, and fail for the same reason.
  // Reviews, reworks and merges go on, since the fix has to get through them, and so do the after-merge steps, since a
  // later commit that passes them is what starts the line again.
  const heldByLine = [];
  if (stopped) {
    const fixing = tasks.filter((t) => isFixMainKey(keyOf(t.body ?? '')));
    // The task that fixes it is filed once: when none is open, and none that closed already was for it. Also under a newer
    // head whose steps have not finished: without such a task nobody is known to be mending it, and that head may well be
    // other work, whose steps can be a long time coming. Not while the broken commit's own steps are to run again, or when
    // checks open the line in this tick.
    const closed = fixing.length ? null : repairOf(line, am.repairs);
    const judgedAnew = stopped.sha === am.sha && am.state !== AFTER_MERGE_BROKEN;
    if (!fixing.length && !closed && !judgedAnew && opening?.state !== 'green') out.fixMain.push({ do: 'fix-main', sha: stopped.sha, note: stopped.note });
    const why = stopped.note ? `: ${stopped.note}` : '';
    const byHand = stopped.sha === am.sha ? ` If the branch is still broken, \`crew fix-main --sha ${short(stopped.sha)}\` files another; if not, \`crew after-merge queue\` runs the steps again.` : '';
    const by = fixing.length ? ` ${fixing.map((t) => `#${t.number}`).join(', ')} fixes it.` : closed ? ` #${closed.number}, which was to fix it, is closed, so no second task is filed for it.${byHand}` : '';
    notes.push(`The line is stopped: the after-merge steps found the branch broken at ${short(stopped.sha)}${why}. Only priority tasks start until a later commit passes its after-merge steps.${by}`);
  }

  // What a ready task with open dependencies `unmet` could start on (`stackOnReview`): `{ pr, on }`, the pull request
  // in review that covers every one of them and what the start action names; `{ why }` when it is refused for a reason
  // worth a note; null when it simply waits. A pull request that is itself stacked on open work is refused: crew
  // stacks one level deep. Kept in `stackOnOf`.
  const stackBase = (task, unmet) => {
    if (unmet.some(isOutside)) return null;
    const prs = [...new Set(unmet.map((d) => coveredBy.get(d) ?? null))];
    if (prs.some((p) => !p || !inReview(p))) return null;
    const deps = unmet.map(refText).join(', ');
    if (prs.length > 1) return { why: `Task #${task.number} waits for ${deps}: they are in review in different pull requests (${prs.map((p) => `#${p.number}`).join(', ')}), and a task starts on the branch of one at most.` };
    const pr = prs[0];
    const under = stackOf(runsOf(pr.issue));
    if (under && prState(under.pr) !== 'MERGED') {
      return { why: `Task #${task.number} waits for ${deps}: pull request #${pr.number} is in review, but is itself stacked on #${under.pr} (task #${under.issue}), and crew stacks only one level deep.` };
    }
    return { pr, on: { issue: unmet[0], pr: pr.number, branch: pr.branch } };
  };

  const waiting = [];
  const startable = [];
  // Idle tasks that wait for nothing but a quiet moment.
  const idleStartable = [];
  const isIdleGroup = (group) => idleWork(group.members.map((t) => t.number));
  const listed = (ns) => ns.map((n) => `#${n}`).join(', ');
  for (const group of new Set(readyNow.map((t) => groupOf.get(t.number)))) {
    const { lead, members, on } = group;
    const numbers = members.map((t) => t.number);
    const many = members.length > 1;
    for (const task of members) {
      // A dependency in another repository (`owner/name#34`) is held to the same rule: met once it is closed.
      const missing = unmetOf(task).filter((d) => on.includes(d) && (!snap.deps[d] || snap.deps[d].state === 'MISSING'));
      const missingHere = missing.filter((d) => !isOutside(d));
      const unreadable = missing.filter(isOutside);
      if (missingHere.length) notes.push(`Task #${task.number} depends on ${missingHere.map(refText).join(', ')}, which does not exist.`);
      if (unreadable.length) {
        // Not met: nobody here could see it close. GitHub does not say whether it is missing or out of reach.
        notes.push(`Task #${task.number} depends on ${unreadable.join(', ')}, which cannot be read from here: no such issue, or no access to that repository. It waits until it can be read and is closed.`);
      }
    }
    if (many) {
      const naming = inCircle(members, (t) => t.together ?? []);
      if (naming.length) notes.push(`Tasks ${listed(naming)} name each other in a circle in "Together with". They count as one group, led by #${lead.number}: only that one need name the others.`);
      const depending = inCircle(members, (t) => t.deps);
      if (depending.length) notes.push(`Tasks ${listed(depending)}, which are done together, depend on each other in a circle. One worker does them all, so that holds nothing back, but one of those dependencies is not real: take it out.`);
      // Work outside the group that needs one of its tasks, and that another of them needs, would wait for ever.
      const own = new Set(numbers);
      if (leadsTo(on, own, needsOf)) {
        const between = tasks.map((t) => t.number).filter((n) => !own.has(n) && leadsTo(on, new Set([n]), needsOf) && leadsTo(needsOf(n), own, needsOf));
        notes.push(`Tasks ${listed(numbers)} are done together and wait for ${listed(between)}, which itself waits for one of them, so none can ever start. Put ${listed(between)} in the group too ("Together with"), or take a task out of it.`);
      }
    }
    if (on.length) {
      // With `stackOnReview`, a task whose only open dependencies are in one pull request in review starts on its
      // branch. Never a job: it ends in a report on the world, not in a branch. Nor a group: it waits as a whole.
      const stack = cfg.stackOnReview === true && !lead.job && !many ? stackBase(lead, on) : null;
      if (stack?.why) notes.push(stack.why);
      if (!stack?.pr) {
        waiting.push(...numbers.map((issue) => ({ issue, on })));
        continue;
      }
      stackOnOf.set(lead.number, stack);
    }
    // Numbers it asks for (`Takes:`) that `crew claim` could not hand out: it would fail there on every tick. The
    // manager sets the counter or fixes the line; until then the task waits.
    if (group.numberProblems.length) {
      notes.push(`${many ? `Tasks ${listed(numbers)}, which are done together, wait: the numbers for them` : `Task #${lead.number} waits: its numbers`} cannot be handed out. ${group.numberProblems.join(' ')}`);
      continue;
    }
    if (group.tried.length) {
      // As one, like the work it was: `crew escalate` blocks them all and counts the tries of each anew. It blocks the
      // action's own task last, so that is one whose tries are used up: cut off halfway, the action is planned again.
      const first = group.tried.includes(lead) ? lead : group.tried[0];
      const also = inDependencyOrder(members).filter((t) => t !== first).map((t) => t.number);
      const what = group.tried.length > 1 ? `tasks ${listed(inDependencyOrder(group.tried).map((t) => t.number))} together and none finished them` : `task #${first.number} and none finished it`;
      const rest = members.length - group.tried.length;
      out.escalate.push({ do: 'escalate', issue: first.number, title: first.title, ...(also.length ? { also } : {}), reason: `${cfg.maxAttempts} workers started ${what}.${rest ? ` ${listed(members.filter((t) => !group.tried.includes(t)).map((t) => t.number))} ${rest > 1 ? 'are' : 'is'} done together with it.` : ''}` });
      continue;
    }
    if (lineHolds(lead)) {
      heldByLine.push(...numbers);
      continue;
    }
    (isIdleGroup(group) ? idleStartable : startable).push(...members);
  }
  startable.sort(goesFirst);
  idleStartable.sort(goesFirst);

  // Why a named task cannot start with the task that names it.
  const whyNot = (n) => {
    const t = taskByNumber.get(n);
    if (!t) return 'it is not an open task';
    if (coveredBy.has(n)) return `pull request #${coveredBy.get(n).number} covers it`;
    const wait = waiting.find((w) => w.issue === n);
    if (wait) return `it waits for ${wait.on.map(refText).join(', ')}`;
    if (out.escalate.some((e) => e.issue === n || e.also?.includes(n))) return 'it is escalated after too many attempts';
    if (t.job) return 'it is a job, which ends in a report and never goes with other tasks';
    if (t.mission) return 'it is a mission, which only a chat takes';
    if (t.state !== 'ready') return `it is ${t.state}`;
    if (heldByLine.includes(n)) return 'the line is stopped and it is not a priority task';
    const leader = groupOf.get(n)?.lead.number ?? n;
    if (leader !== n) return `it goes with #${leader}`;
    return 'it cannot start now';
  };

  // The stock (see "the stock" above), before this tick starts anything. First what could start now, then, with all work
  // under way merged and its areas free, what could join that. A task that waits for one in stock is not in it.
  const inStock = new Set();
  const heldInArea = new Map();
  const layOut = (list, book) => {
    const placedNow = [];
    for (const group of new Set(list.map((t) => groupOf.get(t.number)))) {
      const { lead, members } = group;
      const full = book.full(members, exemptFor(group));
      for (const a of full) heldInArea.set(a, new Set([...(heldInArea.get(a) ?? []), ...members.map((t) => t.number)]));
      if (full.length) continue;
      members.forEach((t) => book.hold(t, lead.number));
      members.forEach((t) => inStock.add(t.number));
      placedNow.push([lead, members]);
    }
    return placedNow;
  };
  const stockNow = layOut(startable, areasInFlight());
  const waitingNow = readyNow.filter((t) => !inStock.has(t.number) && !isIdleGroup(groupOf.get(t.number)));
  const underWay = new Set(inFlight.filter((t) => !stopping.has(t.number)).map((t) => t.number));
  const freed = areaBook();
  for (const [lead, members] of stockNow) members.forEach((t) => freed.hold(t, lead.number));
  const joins = waitingNow
    .filter((t) => needsOf(t.number).every((d) => underWay.has(d)) && !groupOf.get(t.number).numberProblems.length && !groupOf.get(t.number).tried.length)
    .sort(inOrder);
  const minStock = minStockOf(cfg, lim.maxWorkers);
  const afterMerges = stockNow.length + layOut(joins, freed).length;
  const stock = {
    now: stockNow.length,
    afterMerges,
    min: minStock,
    low: afterMerges < minStock,
    // What holds it down, for the round's brief: the issues most ready tasks wait behind, and the areas ready tasks
    // wait for. Only the first few chains: `crew next` prints this on every tick.
    chains: chainsOf(waitingNow.map((t) => ({ issue: t.number, on: needsOf(t.number) })).filter((w) => w.on.length)).slice(0, 5),
    areas: [...heldInArea].map(([area, waits]) => ({ area, limit: areaLimit(area), waiting: [...waits].sort((a, b) => a - b) })).sort((a, b) => b.waiting.length - a.waiting.length),
  };

  // How many more workers could start now, at most: `all`, what every limit leaves on this machine and on the hosts, and
  // `main`, how many of those can take work that only the main machine does: none on a stand-in.
  const placesLeft = () => {
    const here = isFull(null) ? 0 : Math.max(0, Math.min(free, slots, room, workerRoom));
    const there = hosts.filter((h) => hostTakes(h, 'worker') && !hostIsDown(h, now) && !isFull(h)).map((h) => {
      const [p, u] = [hostProject(h, snap.repo), useOf(h)];
      return Math.min(leftOf(p?.maxWorkers, u.workers), leftOf(p?.maxAgents, agentsOn(h)), leftOf(h.maxAgents, agentsOn(h) + othersOn(h)));
    });
    const all = Math.min(there.reduce((sum, n) => sum + n, here), workersLeft, agentsLeft, startsLeft);
    return { all, main: mainHere === USUAL ? 0 : Math.min(here, all) };
  };
  // The tasks that go along with a group a worker is being started on (see "bundles" above). Left alone: a job; a task
  // that asks for a review by running, which is to be looked at closely; one that starts on another's branch; one a
  // worker gave up before, which may be what a bundle failed on; and what mends something that is broken for everyone,
  // which must not wait for other work. Nor idle work, which other work would then wait for. A priority task never waits for one that is not.
  const alone = ({ lead, members }) =>
    Boolean(stopped) || stackOnOf.has(lead.number) || idleWork(members.map((t) => t.number)) || members.some((t) => t.job || t.review === 'run' || fixing.has(t.number) || snap.releases[t.number]);
  const alongWith = (group) => {
    const max = tasksPerWorker(cfg);
    if (max <= group.members.length || alone(group)) return [];
    const urgent = (g) => g.members.some((t) => t.priority);
    const here = (g) => g.members.some(tied);
    const all = (groups) => groups.flatMap((g) => g.members);
    const numbersOf = (groups) => new Set(all(groups).map((t) => t.number));
    const areasOf = (groups) => new Set(all(groups).flatMap((t) => t.area));
    const mayStart = new Set(startable.map((t) => groupOf.get(t.number)));
    const open = [...new Set(inTurn.map((t) => groupOf.get(t.number)))].filter((g) => g !== group && !decided.has(g.lead.number));
    // One that waits is a candidate too: it can go along once all it waits for is in the bundle.
    const candidates = open.filter((g) => !alone(g) && urgent(g) === urgent(group) && here(g) === here(group) && !g.numberProblems.length && !g.tried.length && !areas.full(g.members, exemptFor(g)).length);
    const places = placesLeft();
    // How many of those places the groups outside a bundle fill, laid side by side as they would start, areas and all.
    const filledBeside = (bundle) => {
      const inBundle = numbersOf(bundle);
      const book = areasInFlight();
      for (const a of out.start) for (const n of [a.issue, ...(a.also ?? [])]) book.hold(taskByNumber.get(n), a.issue);
      all(bundle).forEach((t) => book.hold(t, group.lead.number));
      const beside = { main: 0, any: 0 };
      for (const g of open.filter((x) => mayStart.has(x) && !inBundle.has(x.lead.number))) {
        if (book.full(g.members, exemptFor(g)).length) continue;
        g.members.forEach((t) => book.hold(t, g.lead.number));
        beside[here(g) ? 'main' : 'any'] += 1;
      }
      return Math.min(Math.min(beside.main, places.main) + beside.any, places.all);
    };
    return bundleOf(group, candidates, {
      max,
      related: (g, bundle) => (g.on.length ? g.on.every((d) => numbersOf(bundle).has(d)) : g.members.some((t) => t.area.some((a) => areasOf(bundle).has(a)))),
      // Whether the others fill as many places without it as with it.
      spare: (g, bundle) => filledBeside([...bundle, g]) >= filledBeside(bundle),
      fits: (bundle) => !takesProblems(groupTakes(all(bundle)), snap.counters ?? {}, givenNumbers(runsOf(group.lead.number))).length,
    });
  };

  const heldByArea = [];
  const decided = new Set();
  let waitsForWorker = false;
  const waitsForUsual = [];
  const placeStart = (item) => {
    // A group starts as one, at the place of whichever of its tasks comes first.
    const group = groupOf.get(item.number);
    const { lead: task } = group;
    let { members } = group;
    if (decided.has(task.number)) return;
    decided.add(task.number);
    const alsoOf = () => inDependencyOrder(members).map((t) => t.number).filter((n) => n !== task.number);
    let also = alsoOf();
    const idle = isIdleGroup(group);
    const only = idle || mainOnly({ issue: task.number, also }) ? mainHere : undefined;
    // Every worker's place is taken, which is as it should be; another task may be allowed elsewhere.
    if (placeFor('worker', only, false).stop === 'worker') {
      waitsForWorker = true;
      return;
    }
    const stack = stackOnOf.get(task.number) ?? null;
    if (areas.full(members, exemptFor(group)).length) {
      heldByArea.push(task.number);
      return;
    }
    if (startsLeft === 0) {
      heldByCap.push(task.number);
      return;
    }
    const place = take(`task #${task.number}`, 'worker', { key: `worker:${task.number}`, only });
    if (!place) {
      if (only === USUAL) waitsForUsual.push(task.number, ...also);
      return;
    }
    startsLeft -= 1;
    // Once it has its place, so that what is left are the places for others.
    const along = alongWith(group);
    along.forEach((g) => decided.add(g.lead.number));
    members = [...members, ...along.flatMap((g) => g.members)];
    also = alsoOf();
    const left = members.flatMap((t) => (t.together ?? []).filter((n) => !members.some((m) => m.number === n)).map((n) => ({ by: t.number, n })));
    out.start.push({ do: 'start', issue: task.number, title: task.title, ...(task.job ? { job: true } : {}), ...(idle ? { idle: true } : {}), ...(also.length ? { also } : {}), ...(stack ? { stackOn: stack.on } : {}), ...placed(place.host, 'worker') });
    for (const { by, n } of left) notes.push(`Task #${by} names #${n} in "Together with", but ${whyNot(n)}; #${by} starts without it.`);
    if (stack) notes.push(`Task #${task.number} starts on the branch of pull request #${stack.on.pr} (\`${stack.on.branch}\`), which is in review; it merges only after #${stack.on.pr} has merged.`);
    members.forEach((t) => areas.hold(t, task.number));
  };

  // A manager round for what nobody would hear of otherwise, such as tasks the crew could not get done (see "manager
  // rounds" above). It takes its place before new tasks do, save those that go first: behind work that keeps coming it would wait for ever. A broken branch does not
  // hold it either: the task that was to fix it may be the one given up.
  const roundOn = cfg.managerRounds !== false;
  // Nor does a pull request that does not close a blocked task move it on.
  const movedBy = (t) => coveredBy.has(t.number) && (t.state !== 'blocked' || closesTask(coveredBy.get(t.number), t.number));
  const stuck = tasks.filter((t) => (t.state === 'draft' || t.state === 'blocked') && !t.mission && !movedBy(t));
  const draftCount = stuck.filter((t) => t.state === 'draft').length;
  const blockedCount = stuck.length - draftCount;
  const roundNow = roundOn && !paused && !rounds.holder;
  // An idle task that was given up waits for a round that comes for something else.
  const escalated = roundNow ? escalatedSince(rounds, snap).filter((n) => !idleWork([n])) : [];
  const noted = roundNow ? notedSince(rounds, snap) : [];
  const unseen = roundNow ? outsideUnseen(rounds, snap) : [];
  const filed = roundNow ? unsortedDue(rounds, snap) : [];
  const roundEvery = cfg.managerRoundEveryMinutes ?? DEFAULT_CONFIG.managerRoundEveryMinutes;
  const roundEveryAt = rounds.lastStart ? Date.parse(rounds.lastStart) + roundEvery * MINUTE : -Infinity;
  const outside = now >= roundEveryAt ? unseen : [];
  // Every round is given these, whatever it is for, so that none comes for them alone after it.
  const given = openedOutside(snap);
  const unsorted = unsortedIssues(snap);
  const alsoGiven = { ...(given.length ? { outside: given } : {}), ...(unsorted.length ? { unsorted } : {}) };
  const urgent = [...new Set([...escalated, ...noted, ...filed, ...outside])];
  const placeUrgent = () => {
    const list = (ns) => ns.map((n) => `#${n}`).join(', ');
    const place = take(`a manager round for ${list(urgent)}`, 'round', { key: 'round' });
    const why = [
      ...(escalated.length ? [`the crew could not get ${list(escalated)} done`] : []),
      ...(noted.length ? [`a step of the engine keeps failing, see the note on ${list(noted)}`] : []),
      ...(filed.length ? [`${list(filed)} ${filed.length > 1 ? 'were' : 'was'} filed by hand and ${filed.length > 1 ? 'are' : 'is'} not a task yet`] : []),
      ...(outside.length ? [`${list(outside)} ${outside.length > 1 ? 'are' : 'is'} labelled task but opened by someone without write access, so nothing starts for ${outside.length > 1 ? 'them' : 'it'}`] : []),
    ];
    if (place) out.round.push({ do: 'round', drafts: draftCount, blocked: blockedCount, ...(escalated.length ? { escalated } : {}), ...alsoGiven, why: why.join('; '), ...placed(place.host, 'round') });
  };

  // Everything that starts an agent, in its turn.
  const amSteps = `after-merge steps for ${short(am?.sha)}`;
  for (const turn of ['fix', 'priority', 'rest']) {
    if (turn === 'priority' && amDue && take(amSteps, 'after-merge', { key: 'after-merge', only: engine?.afterMerge ? null : mainHere })) {
      out.afterMerge.push({ do: 'after-merge', sha: am.sha, ...(amRetry != null ? { retry: amRetry } : {}) });
    }
    reworks.filter((r) => turnOf(r) === turn).forEach(placeRework);
    reviewQueue.filter((r) => turnOf(r) === turn).forEach(placeReview);
    if (turn === 'rest' && urgent.length) placeUrgent();
    startable.filter((t) => turnOf({ issue: t.number }) === turn).forEach(placeStart);
  }

  // What a stopped line waits for once a later commit is there: a place for an agent, checks, or whichever comes first.
  // Only for a place that other projects can free (`lineWaits`) do they leave one; this project's own limits are its own.
  const lineHeld = Boolean(stopped) && !paused && amDue && !out.afterMerge.length && !held.usual.includes(amSteps);
  const lineWaits = lineHeld && [held.machine, held.load].some((l) => l.includes(amSteps));
  const lineWaitsFor = [...(lineHeld ? ['place'] : []), ...(stopped && opening?.state === 'pending' ? ['checks'] : [])];
  if (lineHeld) notes.push(`The stopped line waits for a free place for an agent: the ${amSteps} run in ${lineWaits ? 'the next one on this machine, which its other projects leave free for them' : 'the next one this project\'s own limits allow'}.`);
  if (opening && opening.state !== 'green') {
    const at = `on ${short(opening.sha)}`;
    const list = (l) => l.join(', ');
    notes.push(
      {
        pending: `The stopped line waits for checks ${at}: ${list(opening.pending)}. It opens without an agent once they are green.`,
        failed: `The checks do not open the stopped line: ${list(opening.failed)} did not pass ${at}.`,
        unknown: `The checks that may open the stopped line (${list(opening.names)}) cannot be read: the key crew uses here may not read GitHub Actions.`,
        unnamed: 'The playbook\'s "Opens the line" section names no checks, so none open the stopped line. Each is a list item with the name of a CI workflow.',
      }[opening.state],
    );
  }

  // A manager round, when workers would stand idle while drafts or blocked tasks wait (see "manager rounds" above). It
  // takes its slot after everything else that starts an agent, new tasks included: a task that can start is better
  // use of a slot than a round that looks for one. It is planned only when the board changed since the last round
  // ended in a way that could let it achieve more, and at most once in `managerRoundEveryMinutes`, unless the owner
  // answered a question since the last round: an answer is often all a blocked task or a draft waits for, and the
  // owner who gave it should not find the workers idle for up to the whole interval.
  //
  // It is also due when the stock is low, whether or not a slot is empty, while drafts, blocked tasks or waiting ready
  // tasks are there for it to work on: with nothing left on the board but work that can start, a round has nothing to
  // move. An answer does not shorten that wait: the workers are not idle, and when they are, the rule above holds.
  let roundWaits = null;
  let roundWaitsFor = null;
  const idleSlot = workersLeft > 0 && (free > 0 || hosts.some((h) => hostTakes(h, 'worker') && !hostIsDown(h, now) && !isFull(h))) && stuck.length > 0;
  const lowStock = stock.low && stuck.length + waitingNow.length > 0;
  if (roundOn && !paused && !stopped && !rounds.holder && !urgent.length && (idleSlot || lowStock)) {
    const answered = answersSince(rounds, snap);
    // Nothing it could act on is different from when the last one ended: another would find what that one found.
    const changes = idleSlot ? roundChanges(rounds.basis, snap, answered) : [];
    const forStock = lowStock ? stockChanges(rounds.basis, snap, answered) : [];
    const every = roundEvery;
    const stockEvery = stockRoundEvery(cfg);
    const after = (minutes) => (rounds.lastStart ? Date.parse(rounds.lastStart) + minutes * MINUTE : -Infinity);
    const dueAt = roundEveryAt;
    const stockDueAt = after(stockEvery);
    const idleDue = changes.length > 0 && (now >= dueAt || answered.length > 0);
    const stockDue = forStock.length > 0 && now >= stockDueAt;
    const idle = `Workers stand idle while ${draftCount} draft(s) and ${blockedCount} blocked task(s) wait.`;
    if (!idleDue && !stockDue) {
      if (changes.length && !(forStock.length && stockDueAt < dueAt)) {
        roundWaits = new Date(dueAt).toISOString();
        roundWaitsFor = 'idle';
        notes.push(`${idle} A manager round starts at ${utc(dueAt)} (managerRoundEveryMinutes is ${every}).`);
      } else if (forStock.length) {
        roundWaits = new Date(stockDueAt).toISOString();
        roundWaitsFor = 'stock';
        notes.push(`The stock is low: ${stockLine(stock)}. A manager round starts at ${utc(stockDueAt)} (stockRoundEveryMinutes is ${stockEvery}).`);
      }
    } else {
      const place = take('a manager round', 'round', { key: 'round' });
      const why = [...(lowStock ? [`the stock is low: ${stockLine(stock)}`] : []), ...(stockDue ? forStock : changes)];
      if (place) out.round.push({ do: 'round', drafts: draftCount, blocked: blockedCount, ...alsoGiven, why: why.join('; '), ...placed(place.host, 'round') });
      if (place && idleDue && now < dueAt && !stockDue) {
        const which = answered.map((n) => `#${n}`).join(', ');
        notes.push(`${idle} The owner answered ${which} since the last manager round started, so a manager round starts on the next tick, not at ${utc(dueAt)} (managerRoundEveryMinutes is ${every}).`);
      }
    }
  }
  // On the board until it is sorted, so that nothing filed by hand is passed over without a word.
  if (unsorted.length) {
    const many = unsorted.length > 1;
    const it = many ? 'them' : 'it';
    const left = unsorted.filter((n) => rounds.sorted?.includes(n));
    const next = !roundOn ? `Manager rounds are off here, so a manager has to sort ${it} in a chat.` : paused ? `The project is paused, so a manager round comes for ${it} once it goes on.` : left.length < unsorted.length ? `A manager round makes ${many ? 'tasks' : 'a task'} of ${it} or asks the owner.` : '';
    const wasLeft = left.length ? `A manager round left ${left.map((n) => `#${n}`).join(', ')} as it was, and no other comes: make a task of it, or close it.` : '';
    notes.push([`Filed by hand and not sorted yet, so nothing starts for ${it}: ${unsorted.map((n) => `#${n}`).join(', ')}.`, next, wasLeft].filter(Boolean).join(' '));
  }
  if (unseen.length && !outside.length && !out.round.length && !(Date.parse(roundWaits ?? '') <= roundEveryAt)) {
    roundWaits = new Date(roundEveryAt).toISOString();
    roundWaitsFor = 'outside';
    notes.push(`A manager round looks at ${unseen.map((n) => `#${n}`).join(', ')}, which someone without write access opened, at ${utc(roundEveryAt)} (managerRoundEveryMinutes is ${roundEvery}).`);
  }
  if (heldByLine.length) holdNotes.push(`Held back while the line is stopped: ${heldByLine.map((n) => `#${n}`).join(', ')}.`);
  if (heldByArea.length) holdNotes.push(`Held back because another task is working in the same area: ${heldByArea.map((n) => `#${n}`).join(', ')}.`);
  if (heldByCap.length) {
    const when = nextStartAt ? `the next may start at ${utc(Date.parse(nextStartAt))}` : 'more may start on a later tick';
    holdNotes.push(`Held back by the daily cap of ${cap} started tasks (${recent.length} in the last 24 hours): ${heldByCap.map((n) => `#${n}`).join(', ')}; ${when}.`);
  }
  if (held.reviewer.length) {
    const jobs = held.reviewer.filter((r) => r.includes('job #')).length;
    const prs = held.reviewer.length - jobs;
    holdNotes.unshift(`${[prs ? `${prs} pull request(s)` : '', jobs ? `${jobs} job report(s)` : ''].filter(Boolean).join(' and ')} wait for a free reviewer.`);
  }
  if (held.worker.length) holdNotes.push(`Waiting for a worker's place: ${held.worker.join(', ')}. A rework is a worker at work, also in the thread that wrote the change.`);
  if (held.usual.length) holdNotes.push(`Waiting for the usual machine, which is off or has not taken the engine back yet: ${held.usual.join(', ')}. The stand-in, which holds the engine now, leaves what is tied to the main machine${engine.afterMerge ? '' : ', and the after-merge steps'}.`);
  if (held.host.length) holdNotes.push(`Waiting for a place on the machine its worker is on: ${held.host.join(', ')}.`);
  if (held.limit.length) {
    holdNotes.push(`Held back by the limit of ${lim.maxAgents} agents at once (${agents} running): ${held.limit.join(', ')}.`);
  }
  if (held.together.length) {
    holdNotes.push(`Held back by the limit of ${machine.limits.agents} agents at once set with \`crew limit\`, which holds for all machines together (${agents} running here, ${awayAgents} on others): ${held.together.join(', ')}.`);
  }
  if (held.machine.length) {
    holdNotes.push(
      `Held back by this machine's limit of ${machineMax} agents across all its projects (${others.agents} running in other projects, ${agents} here): ${held.machine.join(', ')}.`,
    );
  }
  if (held.machineWorkers.length) {
    holdNotes.push(`Held back by this machine's limit of ${machine.maxWorkers} workers across all its projects (${others.workers ?? 0} running in other projects, ${workers} here): ${held.machineWorkers.join(', ')}.`);
  }
  if (held.machineReviewers.length) {
    holdNotes.push(`Held back by this machine's limit of ${machine.maxReviewers} reviewers across all its projects (${others.reviewers ?? 0} running in other projects, ${reviewing} here): ${held.machineReviewers.join(', ')}.`);
  }
  if (held.line.length) {
    holdNotes.push(`Held back for ${waitFirst} other project(s) on this machine whose line is stopped: the next free place here is for their after-merge steps. Held back: ${held.line.join(', ')}.`);
  }
  // Which machines take nothing now, and why.
  const hereFull = standing(null)?.full;
  if (hereFull) holdNotes.push(`Nothing new starts on this machine for now: ${hereFull}.${held.load.length ? ` Held back: ${held.load.join(', ')}.` : ''}`);
  for (const h of hosts.filter((x) => hostProject(x, snap.repo))) {
    const full = standing(h)?.full;
    if (!hostInDate(h, now)) holdNotes.push(`${h.name} is left out: it is past its date (${h.until}).`);
    else if (h.left) holdNotes.push(`${h.name} was told that it is leaving, at ${utc(Date.parse(h.left))}: nothing new starts there until \`crew host back ${h.name}\`.`);
    else if (isAway(h)) holdNotes.push(`${h.name} is away: it has not answered since ${utc(Date.parse(h.silence.from))}, so what its agents had goes on elsewhere. It is in use again once a tick can read its load.`);
    else if (hostIsDown(h, now)) holdNotes.push(`${h.name} is left out since ${utc(Date.parse(h.down))}: ${h.downWhy ?? 'it did not answer'}. It is in use again once a tick can read its load.`);
    else if (full) holdNotes.push(`Nothing new starts on ${h.name} for now: ${full}.`);
  }

  // Why a host with a free place for a worker gets none of the ready tasks left over: without it, a manager sees free
  // places there, ready work, and no reason. Not when a limit over all machines leaves no place anywhere. A task is named
  // under one reason: what keeps it from that host whatever else happens goes before what will pass by itself.
  const startedNow = new Set(out.start.flatMap((a) => [a.issue, ...(a.also ?? [])]));
  const givenUp = new Set(out.escalate.flatMap((e) => [e.issue, ...(e.also ?? [])]));
  const leftOver = readyNow.filter((t) => !isIdleGroup(groupOf.get(t.number)) && !startedNow.has(t.number) && !givenUp.has(t.number));
  const waits = new Set(waiting.map((w) => w.issue));
  const notThere = (t) => {
    // Tasks done together go as one: each is held by what holds any of them.
    const { lead, members } = groupOf.get(t.number);
    if (t.job && !t.mainMachine && tied(t)) return 'job';
    if (members.some(tied)) return 'tied';
    if (heldByArea.includes(lead.number)) return 'area';
    return waits.has(t.number) ? 'waits' : null;
  };
  const NOT_THERE = {
    job: 'a job, whose brief does not say `Runs on: any machine`',
    tied: 'tied to the main machine by its brief (`Runs on: main machine`)',
    area: 'its area is taken',
    waits: 'waits for another task or an answer',
    role: 'this project has no `worker` role there',
  };
  for (const h of agentsLeft > 0 && workersLeft > 0 ? hosts : []) {
    const serves = Boolean(hostProject(h, snap.repo)?.roles.includes('worker'));
    const hasPlace = serves ? hostTakes(h, 'worker') : hostIsOpen(h, now) && under(agentsOn(h) + othersOn(h), h.maxAgents);
    if (!hasPlace || hostIsDown(h, now) || isFull(h)) continue;
    const by = Object.keys(NOT_THERE).map((why) => [why, leftOver.filter((t) => (serves ? notThere(t) : 'role') === why)]).filter(([, list]) => list.length);
    if (by.length) holdNotes.push(`${h.name} has a free place for a worker, but is not offered these ready tasks: ${by.map(([why, list]) => `${list.map((t) => `#${t.number}`).join(', ')} (${NOT_THERE[why]})`).join('; ')}.`);
  }

  // Paused: nothing that starts an agent. Agents already running finish, and a merge of approved work still happens:
  // it costs nothing and leaves no finished work stranded.
  if (paused) {
    const stopped = out.rework.length + out.review.length + out.afterMerge.length + out.start.length;
    out.rework = [];
    out.review = [];
    out.afterMerge = [];
    out.start = [];
    const why = paused.reason ? ` (${paused.reason})` : '';
    notes.push(`The project is paused on this machine since ${utc(Date.parse(paused.at ?? snap.now))}${why}: no agent is started${stopped ? `, ${stopped} action(s) held` : ''}. \`crew resume\` lifts it.`);
  } else notes.push(...holdNotes);

  // Recurring chores that are due are filed as ready tasks; the next tick starts them like any other. Filing starts no
  // agent, so it is not held by limits or a pause. A broken chores file is reported and does not stop the tick.
  const chores = snap.chores ?? { chores: [], problems: [], filed: [] };
  for (const chore of chores.chores) {
    if (choreDue(chore, chores.filed, now)) out.chore.push({ do: 'chore', key: chore.key, title: chore.title });
  }
  notes.push(...chores.problems);

  // A question that waits for work is put to the owner once that work is closed, by the tick that sees it closed; a
  // question already shown stays shown, whatever it depends on. A dependency that does not exist would hold it for
  // ever, so it is reported, as it is for a task.
  const questions = snap.issues.filter((i) => i.labels.includes('needs-owner'));
  // A question reserved by `crew asked` whose thread was never recorded is asked again once the reservation is stale.
  const notHeld = questions.filter((q) => !questionHolder({ labels: q.labels, asks: snap.asks?.[q.number] }, now));
  const forWork = notHeld.filter((q) => waitsForWork(q, snap));
  for (const q of forWork) {
    const missing = questionWaitsFor(q, snap.deps).filter((d) => !snap.deps[d] || snap.deps[d].state === 'MISSING');
    if (missing.length) notes.push(`Question #${q.number} waits for ${missing.map(refText).join(', ')}, which does not exist. It is not put to the owner until that is fixed.`);
  }
  const unasked = notHeld.filter((q) => !forWork.includes(q));
  const notHeldBack = questions.filter((q) => !forWork.includes(q));
  // Where nothing can open a chat for them (`opensChats`), they are left on the board, each once: `onBoard` are those that
  // were. Nobody is shown one by that, so the hours of `decideAfterHours` do not run for it.
  const toAsk = machine.noChats ? unasked.filter((q) => !snap.onBoard?.includes(q.number)) : unasked;
  const lapsed = machine.noChats ? [] : unasked.filter((q) => q.labels.includes('asked'));
  if (lapsed.length) notes.push(`Reserved to be asked, but no thread was recorded within ${ASK_RESERVATION_MINUTES} minutes, so asked again: ${lapsed.map((q) => `#${q.number}`).join(', ')}.`);
  // One turn at a time writes in the project's one chat for questions. A new question waits while another turn does.
  const shown = questions.filter((q) => !notHeld.includes(q));
  const reserving = firstReservation(questions.map((q) => ({ number: q.number, labels: q.labels, asks: snap.asks?.[q.number] })), now);
  const chats = questionChats(shown, snap.asks);
  const askWaits = !machine.noChats && toAsk.length > 0 && Boolean(reserving);
  if (toAsk.length && !askWaits) {
    // `chats`: where that chat may be. `also`: the open questions shown before, which are listed there again and so move to it.
    const chat = machine.noChats ? { onBoard: true } : { ...(chats.length ? { chats } : {}), ...(shown.length ? { also: shown.map((q) => q.number) } : {}) };
    out.ask.push({ do: 'ask-owner', ...chat, questions: toAsk.map((q) => ({ issue: q.number, title: q.title })) });
  }

  // Questions the owner left unanswered for longer than they said crew should wait (see "questions crew decides by
  // itself" above). `decides` are those crew will decide or is deciding: nothing wakes the engine when their time comes.
  const decideHours = decideAfter(cfg, machine.decideAfterHours ?? null);
  const decides = [];
  for (const q of questions) {
    const record = { asks: snap.asks?.[q.number], ...snap.decides?.[q.number] };
    const jobs = tasks.filter((t) => t.job && t.deps.includes(q.number)).map((t) => t.number);
    const d = decisionOf(q, { hours: decideHours, record, jobs }, now, { startLimit: cfg.startTimeoutMinutes, limit: cfg.managerRoundTimeoutMinutes });
    if (d.state === 'refused') notes.push(`Question #${q.number} waits for the owner, however long that takes. ${d.why}`);
    if (d.state !== 'counting' && d.state !== 'over') continue;
    if (d.state === 'over' && !d.holder && d.tries >= cfg.maxAttempts) {
      notes.push(`Question #${q.number} was to be decided without the owner, but ${d.tries} threads opened for it ended without a decision, so it waits for the owner.`);
      continue;
    }
    decides.push({ issue: q.number, at: new Date(d.at).toISOString() });
    if (d.state === 'over' && !d.holder && !paused) out.decide.push({ issue: q.number, title: q.title });
  }
  if (out.decide.length) out.decide = [{ do: 'decide', questions: out.decide }];

  // With manager rounds off nobody would write the question about a task the crew gives up, so crew files a fixed one.
  if (!roundOn) out.escalate = out.escalate.map((e) => ({ ...e, question: true }));

  // What other work waits for, which idle work here must not take; and which of this machine's limits are among it, which idle
  // work in another project may hold.
  const placeKinds = Object.keys(held).filter((k) => held[k].length || (k === 'worker' && waitsForWorker));
  const waitsHere = paused ? [] : placeKinds.filter((k) => ['machine', 'machineWorkers', 'machineReviewers', 'load', 'line'].includes(k));

  // What is free here for work of other projects, before idle work takes any: places by each limit, and how many agents the
  // memory is enough for (`known`: whether a reading says so). One may start while anything is left above the reserve.
  const memory = standing(null);
  const freeHere = {
    agents: room,
    workers: workerRoom,
    reviewers: reviewerRoom,
    known: Boolean(memory),
    byMemory: !memory ? Infinity : isFull(null) ? 0 : machine.minFreeGb === 0 ? Infinity : 1 + Math.floor(memory.left / (machine.needGb ?? NEED_GB).worker),
  };

  // Idle work, last of all (see "idle work" above): one agent, in a tick that has nothing else to do.
  const idleReworks = reworks.filter((r) => turnOf(r) === 'idle');
  const idleReviews = reviewQueue.filter((r) => turnOf(r) === 'idle');
  const recentIdle = (machine.idleStarts ?? []).map((at) => Date.parse(at)).filter((t) => t > now - DAY && t <= now);
  // Why no idle work starts in this tick, whatever its role, or null.
  const whyNoIdle = () => {
    if (paused) return 'the project is paused';
    if (stopped) return 'the line is stopped';
    if (noIdle) return 'idle work was stopped just now';
    return Object.values(out).some((l) => l.length) ? 'other work can go on now, and goes first' : null;
  };
  const idleStop = whyNoIdle();
  // Why none for `role` does, since other work waits for what it would take, or null.
  const wantedStop = (role) => {
    const [own] = heldFrom(role, placeKinds);
    if (own) return `${held[own][0] ?? 'a task'} waits for ${WAITS_FOR[own] ?? "a place within this project's limits"}`;
    const [other] = (others.waitsHere ?? []).flatMap((w) => heldFrom(role, w.for));
    return other ? `work in another project on this machine waits for ${WAITS_FOR[other] ?? 'a place here'}` : null;
  };
  // Why there is no place for `role` that is not the last, by every limit there is and with memory for one more agent after
  // it, or null.
  const spareStop = (role) => {
    if (mainHere === USUAL) return 'only the usual machine does idle work, and a stand-in holds the engine';
    const left = [
      [slots, `this project's limit of ${lim.maxAgents} agents`],
      [room, `this machine's limit of ${machineMax} agents`],
      [agentsLeft, `the limit of ${machine.limits?.agents} agents set with \`crew limit\``],
      ...(role === 'worker' ? [free, workerRoom, workersLeft] : role === 'reviewer' ? [reviewSlots, reviewerRoom, reviewersLeft] : []).map((n) => [n, `a limit on ${role}s`]),
    ].find(([n]) => n <= 1);
    if (left) return `${left[1]} leaves ${left[0] === 1 ? 'only the last place, which stays free for other work' : 'no place'}`;
    if (placeFor(role, mainHere).stop) return `there is no room on this machine${isFull(null) ? `: ${standing(null).full}` : ''}`;
    return isFull(null, 1) ? 'it would not leave memory on this machine for one more agent' : null;
  };
  const spare = (role) => !wantedStop(role) && !spareStop(role);
  // Why no hunt starts, for `crew board`; null when one does or runs, or when the day's number is used up.
  const mayHunt = huntsOn(cfg) && !hunts.holder && hunts.today < huntsPerDay(cfg);
  const huntStop = () => {
    if (!mayHunt) return null;
    if (tasks.some((t) => t.idle)) return 'an idle task is open, which goes first';
    if (idleAtWork.length) return 'other idle work is under way';
    return idleStop ?? wantedStop('hunter') ?? spareStop('hunter');
  };
  const whyNoHunt = huntStop();
  if (!idleStop) {
    const none = idleAtWork.length === 0;
    // Nor does it take an area that waiting work needs, also when that waits for another one beside it.
    const wantedAreas = new Set(heldByArea.flatMap((n) => groupOf.get(n).members.flatMap((t) => t.area)));
    const areasLeft = (members) => !members.some((t) => t.area.some((a) => wantedAreas.has(a)));
    // One that follows on an agent that is gone takes over the place that still counts as its own.
    const rework = idleReworks.find((r) => areasLeft(coveredTasks(r)) && (isWorkedOn(taskByNumber.get(r.issue)) ? !wantedStop('worker') && idleAtWork.every((a) => a.issue === r.issue) : none && spare('worker')));
    const review = !rework && none ? idleReviews.find(() => spare('reviewer')) : null;
    const book = areasInFlight(true);
    const capLeft = cap == null || recent.length + recentIdle.length < cap;
    const mayStart = ({ members, ...group }) => areasLeft(members) && !book.full(members, exemptFor({ members, ...group })).length;
    const task = !rework && !review && none && capLeft ? idleStartable.find((t) => mayStart(groupOf.get(t.number)) && spare('worker')) : null;
    if (rework) placeRework(rework);
    else if (review) placeReview(review);
    else if (task) placeStart(task);
    else if (mayHunt && !whyNoHunt && take('a hunt for bugs', 'hunter', { key: 'hunt', only: mainHere })) out.hunt.push({ do: 'hunt' });
    for (const place of Object.values(taking)) place.idle = true;
  }
  // Nothing wakes the engine when a quiet moment comes, or a new day for hunts.
  const idleWaits = !paused && (huntsOn(cfg) || idleReworks.length + idleReviews.length + idleStartable.length > 0);
  const idleHere = idleAtWork.length + (paused ? 0 : Object.values(taking).filter((p) => p.idle).length);

  // Stopping and redirecting come first: every minute an unwanted worker goes on is wasted. Neither starts an agent,
  // so neither is held by limits or a pause. Nor are closing an approved job, merging an approved pull request and
  // having GitHub bring one up to date.
  const actions = [...out.stop, ...out.stopLost, ...out.steer, ...out.merge, ...out.close, ...out.update, ...out.openLine, ...out.rework, ...out.review, ...out.afterMerge, ...out.release, ...out.start, ...out.round, ...out.fixMain, ...out.chore, ...out.check, ...out.escalate, ...out.decide, ...out.ask, ...out.hunt];
  const openTaskPrs = [...prByIssue.values()].filter((p) => !p.isDraft).length;
  // A job in review is in flight like a pull request: its reviewer finishing is what moves it on.
  const jobsInReview = tasks.filter((t) => t.job && t.state === 'in-review').length;
  // Work a host would take that found no room here either: nothing wakes this engine when the host has room again.
  const waitsForHost = hosts.some((h) => hostProject(h, snap.repo)?.roles.includes('worker') && hostIsOpen(h, now)) && startable.some((t) => !out.start.some((a) => a.issue === t.number || a.also?.includes(t.number)));
  // The owner answers a round's questions in its thread. On another machine that thread cannot wake this engine, so the
  // heartbeat goes on until they are answered and what they move has started.
  const awaitsAway = Boolean(rounds.away) && notHeldBack.length > 0;
  // Agents this tick hands out here: what `crew next` adds to the count it writes, so a project that ticks a moment later
  // already sees them.
  const starting = paused ? 0 : Object.values(startingHere).reduce((sum, n) => sum + n, 0);
  // Work that waits for something no agent of this project frees: nothing else wakes this engine when it does.
  const waitsForRoom = [held.machine, held.machineWorkers, held.machineReviewers, held.load, held.line].some((l) => l.length);
  // The projects a place here is left to, while there is one: nothing else tells their engines that it came free.
  // And while other work waits for one here, the projects whose idle work may hold it: only their own engines can stop that.
  const wake = [...(waitFirst && room > 0 && !isFull(null) ? others.first : []), ...(waitsHere.length ? (others.idle ?? []) : [])];

  // Whether agents of this project are at work on another machine once this tick is done: nothing wakes the program when
  // one of those hands in, so it asks GitHub between two looks (lib/handed-in.mjs).
  const agentsAway = onHosts.some(({ of, row }) => row.agents + (paused ? 0 : useOf(of).starting) > 0);

  // A silent machine is asked again soon, or half an hour would pass between two readings. The wake is at a round time, so
  // that several ticks in a row ask for the same one.
  const usedNow = paused ? [] : hosts.filter((h) => inUse.has(h) && agentsOn(h) > 0);
  const isSilent = usedNow.some((h) => h.silence);
  const lookWithin = !usedNow.length ? null : isSilent ? HOST_SILENT_MINUTES : HOST_LOOK_MINUTES;
  const slot = HOST_SILENT_MINUTES * MINUTE;
  const wakeAt = new Date(Math.ceil((now + LOAD_FRESH_MINUTES * MINUTE) / slot) * slot).toISOString();
  const lookAgain = isSilent ? { at: wakeAt, key: `crew-look:${snap.repo}:${wakeAt}` } : null;

  // The same for the program, which comes back sooner for it (`nextLookMinutes`). It is not told of a silent end either, so
  // work that waits for a place of this project's own counts too.
  const waitsForPlace = !paused && (Object.entries(held).some(([by, l]) => by !== USUAL && l.length) || waitsForWorker || waitsForHost || lineWaitsFor.length > 0);

  // The heartbeat only needs to run while something is in flight; new work and answers wake the engine directly.
  // While paused it rests: resuming wakes the engine. Work held by the daily cap or by the machine's limit keeps it
  // on, since nothing else will wake this engine when a start frees up or another project's agents finish. So do
  // chores: nothing else wakes the engine when one falls due. So does a manager round that runs, or that is due and
  // held only by its interval, and a question crew decides once its hours are over.
  const heartbeat =
    !paused && (actions.length || workers || awayAgents || waitsForHost || awaitsAway || openTaskPrs || jobsInReview || amRunning || roundRunning || roundWaits || amDue || amRetryWaiting || amWaits || heldByCap.length || waitsForRoom || lineWaitsFor.length || chores.chores.length || decides.length || askWaits || idleWaits || hunting) ? 'run' : 'pause';

  // The sign of life `crew next` leaves on the board (SIGN_LABEL in lib/model.mjs), for `crew watch`, which sees nothing
  // of this machine: whether the engine comes back by itself, and which of its own reasons hold work back. null when
  // nothing is ready and nothing runs: there is then nothing to stand still. A machine that is too full is a `limit` like
  // any other there: what is wrong with it is not for the board.
  const heldFor = paused ? ['paused'] : [...(held.limit.length || held.together.length || waitsForRoom ? ['limit'] : []), ...(heldByCap.length ? ['daily-cap'] : [])];
  const signOfLife = () => {
    if (!startable.length && !inFlight.length && !agents && !awayAgents) return null;
    // The starts of this tick count towards the cap as well.
    const counted = [...recent, ...out.start.filter((a) => !a.idle).map(() => now)];
    const until = heldFor.includes('daily-cap') ? counted[counted.length - cap] + DAY : NaN;
    return { back: heartbeat === 'run', held: heldFor, ...(Number.isNaN(until) ? {} : { until: new Date(until).toISOString() }) };
  };

  return {
    actions,
    // For the program alone: the agents it looks at, `{ role, ref, thread, at, late, ... }`, `late` past their time limit,
    // whether work is held back for lack of a place or memory, and whether agents are at work on another machine.
    atWork,
    waitsForPlace,
    agentsAway,
    // Within how many minutes to look again while agents are at work on other machines, or null; and for the engine thread,
    // whose heartbeat may be long, the wake it leaves itself while one of those is silent.
    lookWithin,
    ...(lookAgain ? { lookAgain } : {}),
    // The chats with open questions: any other chat of that title is over, and leaves the sidebar. Left out while a question
    // is being put to the owner, or is to be: its chat may not be on the board yet.
    ...(machine.noChats || toAsk.length || reserving ? {} : { questionChats: chats }),
    // Only where the machine says that something else clears this project's worktrees (`machine.noCleanup`): then neither
    // the program nor the engine thread ends its tick with `crew cleanup --due`.
    ...(snap.machine?.noCleanup ? { cleanup: false } : {}),
    // State labels to mend on tasks that are taken (`leftoverState`, `handedInMeanwhile`), which `crew next` does itself.
    repair,
    sign: signOfLife(),
    // The ready tasks that wait for nothing but a place: a free worker, or an area another task holds.
    couldStart: startable.map((t) => t.number),
    running: {
      workers,
      maxWorkers: lim.maxWorkers,
      reviewers: reviewing,
      maxReviewers: lim.maxReviewers,
      afterMerge: amRunning,
      managerRound: roundRunning,
      ...(hunting ? { hunter: hunting } : {}),
      agents,
      maxAgents: lim.maxAgents,
      starting,
      // For the other projects' engines (`recordRunning` in lib/state.mjs): how many of the agents here, these included,
      // are workers and reviewers, and the agents that started in the last minutes on any machine.
      counts: { workers: workers + (paused ? 0 : startingHere.worker), reviewers: reviewing + (paused ? 0 : startingHere.reviewer), recent: paused ? justStarted.filter((r) => r.at !== snap.now) : justStarted, ...(lineWaits ? { lineWaits } : {}), ...(idleHere ? { idle: idleHere } : {}), ...(waitsHere.length ? { waitsHere } : {}) },
      startsLast24h: recent.length,
      maxStartsPerDay: cap,
      // The machine's limit across all its projects, and what the other projects run (stale counts left out).
      machineMaxAgents: machineMax,
      otherProjectsAgents: others.agents,
      // What runs on each other machine that serves this project, on top of all of the above, and what this tick adds.
      ...(onHosts.length ? { hosts: onHosts.map(({ of, row }) => ({ ...row, starting: paused ? 0 : useOf(of).starting })) } : {}),
    },
    // The machines whose load the engine reads before it starts anything (`crew next --load`), by name; this one has no
    // `environmentId`. Left out when nothing is to start, or every reading is fresh.
    ...(loadWanted.size && !paused ? { loadWanted: [...loadWanted].map((h) => (h ? { host: h.name, environmentId: h.environmentId } : { host: MAIN })) } : {}),
    // Where each agent of this tick goes, and why there.
    placing: paused ? {} : placing,
    // The places they take, for the program to give back those it does not fill.
    taking: paused ? {} : taking,
    limits: {
      // Each limit in force, and which of them this machine tightened below the project's own.
      inForce: lim,
      tightenedHere: Object.keys(lim).filter((k) => lim[k] !== (cfg[k] ?? null)),
      atDailyCap,
      nextStartAt,
    },
    paused,
    // The branch is broken (`{ sha, note }`): only priority tasks start. null while it is not.
    stopped,
    // What the stopped line waits for, now that a later commit is there: `place` (for an agent to run its after-merge
    // steps), `checks` (those the playbook names), or both, when whichever comes first opens it.
    lineWaitsFor,
    // Other projects on this machine to wake, since a place here is theirs. Not for the board: they are not named there.
    wake,
    // After-merge steps that are due and wait to cover later merges too (`{ sha, at }`, `at` when they start). null
    // when none wait.
    afterMergeWaits: amWaits,
    // How many tasks could run side by side (`now`, and `afterMerges` once the work under way has merged), the least
    // wanted (`min`), whether it is below that (`low`), and what holds it down (`chains`, `areas`).
    stock,
    // The ready tasks one worker does together (`Together with`), each group with what it waits for as a whole.
    groups: [...new Set(groupOf.values())].filter((g) => g.members.length > 1).map((g) => ({ tasks: [g.lead.number, ...inDependencyOrder(g.members).map((t) => t.number).filter((n) => n !== g.lead.number)], on: g.on })),
    // Manager rounds: `running` (`{ at, ref, thread, reserved }`) or null, `waitsUntil` when one is due and held by its
    // least time between rounds, `waitsFor` what makes it due (`idle` workers, the `stock`, or an issue from `outside`), and the last that
    // reported done (`{ at, note }`), for `crew board` and `crew overview`.
    managerRound: { running: rounds.holder, waitsUntil: roundWaits, waitsFor: roundWaitsFor, last: rounds.lastDone ? { at: rounds.lastDone.at, note: rounds.lastDone.note ?? null } : null },
    // Idle work (above), apart from the rest: its agents at work here, which can be stopped; the other projects on this
    // machine that wait for a place here, and what is free for them (neither for the board); its open tasks; and the hunts, null where they are off,
    // with `why` none starts now.
    idle: {
      atWork: idleAtWork,
      wantedBy: others.waitsHere ?? [],
      free: freeHere,
      tasks: tasks.filter((t) => t.idle && !inChat(t.number)).map((t) => ({ number: t.number, title: t.title, state: t.state })).sort((x, y) => x.number - y.number),
      hunts: huntsOn(cfg) || hunts.holder ? { on: huntsOn(cfg), running: hunts.holder ? { at: hunts.holder.at, part: hunts.holder.part, reserved: hunts.holder.reserved } : null, today: hunts.today, perDay: huntsPerDay(cfg), last: hunts.last, why: whyNoHunt } : null,
    },
    // The open questions crew decides by itself, each with when (`at`, which has passed for one being decided).
    decides,
    // Tasks in progress that no worker was started on yet, followers included: `crew board` shows them apart.
    reserved,
    // Tasks the owner builds in a chat of their own (see "in the owner's chat" above).
    inChats: tasks.filter((t) => t.state === 'in-progress' && inChat(t.number)).map((t) => t.number),
    // The open missions (see "in the owner's chat" above): `{ number, title, state, rounds, last }`.
    missions,
    // Those chats, also while what they handed in is reviewed: the owner opened them, so crew does not put them away.
    ownersThreads: tasks.filter((t) => inChat(t.number)).map((t) => workerRun(t.number).thread).filter(Boolean),
    // Ready tasks that only the usual machine can do, while a stand-in holds the engine.
    waitsForUsual,
    // Reviews reserved with no reviewer recorded: `{ issue, pr | job, at, lapsed }`. `lapsed` ones are planned again.
    reviewReserved,
    queue: {
      // The tasks of a group or a bundle all leave the queue when it starts, also those that waited for another of them.
      startable: startable.filter((t) => !out.start.some((a) => a.issue === t.number || a.also?.includes(t.number))).length,
      waitingOnDependencies: waiting.filter((w) => !startedNow.has(w.issue) && !idleWork([w.issue])).length + parked.filter((w) => waitOf(w.issue)).length,
      blocked: tasks.filter((t) => t.state === 'blocked' && !t.idle).length,
      drafts: tasks.filter((t) => t.state === 'draft').length,
      waitingOnOwner: notHeldBack.length,
      // Questions held back until the work they name is done (`crew ask --after`).
      questionsWaitingForWork: forWork.length,
    },
    heartbeat,
    notes,
  };
}
