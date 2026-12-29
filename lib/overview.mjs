// `crew overview`: every project this machine has a record for, at once, for an owner who runs several. Collecting
// the facts talks to GitHub and happens in bin/crew.mjs; what they mean and how they read is decided here, by pure
// functions, so each case can be tested without a repository. The words `crew board` uses for a review live here too,
// for the same reason.
import { TAKEN_LABELS, draftWaitsFor, refText } from './model.mjs';
import { NOBODY_RUNS, closesTask, handedInAgain, missionsNotice, questionWaitsFor, startOrder, stockLine, waitsForWork } from './plan.mjs';

// The limits a project can have, in the order they are shown, with the key `crew limit` keeps each under on this
// machine and the words for it.
const LIMITS = [
  ['maxWorkers', 'workers'],
  ['maxReviewers', 'reviewers'],
  ['maxAgents', 'agents in total'],
  ['maxStartsPerDay', 'tasks started per 24 hours'],
];

/**
 * One project's row, from what was collected for it: its record on this machine, its config, its board (`snap`, see
 * lib/snapshot.mjs), the plan for that board (lib/plan.mjs) and how many issues carry notes for the manager.
 */
export function projectRow({ record, cfg, snap, p, needsALook }) {
  const tasks = snap.issues.filter((i) => i.kind === 'task');
  // A mission is listed apart: it waits for a chat, not for a worker. So is idle work, which waits for a quiet moment.
  const count = (state) => tasks.filter((t) => t.state === state && !isIdle(t, p) && !(t.mission && state === 'ready')).length;
  return {
    repo: record.repo,
    folder: record.folder ?? null,
    error: null,
    configMissing: Boolean(cfg.missing),
    paused: p.paused ?? null,
    // Each limit in force, the project's own value, and whether this machine tightened it below that.
    limits: Object.fromEntries(
      LIMITS.map(([key]) => [key, { value: p.limits.inForce[key] ?? null, project: cfg[key] ?? null, tightenedHere: p.limits.tightenedHere.includes(key) }]),
    ),
    dailyCap: { startsLast24h: p.running.startsLast24h, reached: p.limits.atDailyCap, nextStartAt: p.limits.nextStartAt ?? null },
    running: { workers: p.running.workers, reviewers: p.running.reviewers, afterMerge: p.running.afterMerge, managerRound: p.running.managerRound ?? 0, ...(p.running.hunter ? { hunter: p.running.hunter } : {}), agents: p.running.agents, ...(p.running.hosts ? { hosts: p.running.hosts } : {}) },
    // A manager round running, one due and waiting, and the last one's line (lib/plan.mjs).
    managerRound: p.managerRound ?? null,
    // Every `crew next` writes the project's count into its record, so the time of that count is the engine's last tick.
    lastTick: record.running?.at ?? null,
    tasks: { ready: count('ready'), readyWaiting: p.queue.waitingOnDependencies, blocked: count('blocked'), inReview: count('in-review') },
    // Built in a chat with the owner, so no worker of crew's is counted for it.
    inChats: tasks.filter((t) => p.inChats?.includes(t.number) && !t.mission).map((t) => ({ number: t.number, title: t.title })),
    // The open missions, each with the note of its last round.
    missions: missionRows(p, snap.now),
    idle: idleWork(p),
    // Not those that still wait for work (`crew ask --after`): the owner cannot answer them yet.
    questions: snap.issues.filter((i) => i.labels.includes('needs-owner') && !waitsForWork(i, snap)).map((q) => ({ number: q.number, title: q.title })),
    needsALook,
  };
}

/**
 * The open missions of a project as the board and the overview show them (`missions` of the plan): where each stands in
 * words, how many rounds it went, and the note of the last on one line.
 */
export const missionRows = (p, now) =>
  (p.missions ?? []).map(({ number, title, state, rounds, last }) => ({
    number,
    title,
    state,
    says: { 'in-progress': 'in a chat with the owner', 'in-review': 'handed in', blocked: 'blocked' }[state] ?? `no chat has it: \`crew claim ${number} --here\` goes on with it`,
    rounds,
    lastNote: last ? `Round ${last.round}, ${ago(last.at, now)}. ${last.text.split('\n').map((l) => l.replace(/^[-*]\s+/, '').trim()).filter(Boolean).join(' ')}` : null,
  }));

const isIdle = (t, p) => Boolean(p.idle?.tasks.some((i) => i.number === t.number));

/** Idle work as the board and the overview show it, apart from the rest: `{ tasks, hunts }` of the plan, or null without any. */
const idleWork = (p) => (p.idle?.tasks.length || p.idle?.hunts ? { tasks: p.idle.tasks, hunts: p.idle.hunts } : null);

/** That in lines. `now` is an ISO time, `extra(task)` what else is known of a task. */
export function idleLines(idle, now, extra = () => '') {
  if (!idle) return [];
  const says = { ready: 'starts when nothing else can', 'in-progress': 'a worker is on it', 'in-review': 'in review', blocked: 'blocked', draft: 'a draft' };
  const h = idle.hunts;
  const running = h?.running ? `a hunter ${h.running.reserved ? 'is being started for' : 'reads'} ${h.running.part ?? 'a part'}, since ${ago(h.running.at, now)}` : null;
  const last = h?.last ? `the last, of ${h.last.part ?? 'a part that is not known any more'}, ended ${ago(h.last.at, now)}: ${h.last.issue ? `filed #${h.last.issue}` : 'nothing to mend'}` : null;
  return [
    ...idle.tasks.map((t) => `#${t.number} ${t.title} · ${says[t.state] ?? t.state}${extra(t)}`),
    ...(h ? [`Hunts for bugs: ${[h.on ? `${h.today} of ${h.perDay} in the last 24 hours` : 'off', running, h.why ? `none starts now: ${h.why}` : null, last].filter(Boolean).join('; ')}`] : []),
  ];
}

/** Those rows in lines, the note under each. */
const missionLines = (rows, extra = () => '') => rows.flatMap((m) => [`  #${m.number} ${m.title} · ${m.says}${extra(m)}`, `      ${m.lastNote ?? 'No note of a round yet.'}`]);

/**
 * What runs here and on other machines, side by side: `4/4` when this project has no other machine, else
 * `4/4 here, 5 on box`. `hosts` as the plan gives them (`running.hosts`), `count` what to count of one.
 */
export function hereAndOn(here, hosts, count) {
  if (!hosts?.length) return here;
  return [`${here} here`, ...hosts.map((h) => `${count(h)} on ${h.name ?? 'a machine this one does not know'}`)].join(', ');
}

// ---- `crew board`: where a review stands ---------------------------------------------------------------------------

// A review reserved with `crew review-start` and no reviewer recorded is not under way, as a task reserved with no
// worker is not worked on, so it is shown apart; once the reservation has lapsed, the review waits again, and the
// planner has planned it again. `p` is the plan for the board (lib/plan.mjs), which lists these in `reviewReserved`.
const reservedWord = (p, match) => {
  const r = (p.reviewReserved ?? []).find(match);
  if (!r) return null;
  return r.lapsed ? 'waiting for a reviewer (a reservation got none)' : 'reserved, no reviewer yet · freed if none starts';
};

/** Where the review of pull request `pr` (as lib/snapshot.mjs reads it) stands, in the words `crew board` shows. */
export function prReviewWord(pr, p) {
  const state = pr?.review?.state;
  const reserved = state === 'PENDING' ? reservedWord(p, (x) => !x.job && x.pr === pr.number) : null;
  // Sent back, and handed in again on the same commit (`handedInAgain`): it waits for its next reviewer.
  if (state === 'FAILURE' && handedInAgain(pr)) return 'handed in again, waiting for a reviewer';
  return reserved ?? { SUCCESS: 'approved', FAILURE: `sent back (round ${pr?.verdicts?.length ?? 0})`, PENDING: 'being reviewed' }[state] ?? 'waiting for a reviewer';
}

/**
 * Where the review of job `n`'s newest report stands, in the words `crew board` shows: a verdict on it, a reviewer on
 * it, a reservation, or none yet. `job` is the job's record, as `readJob` reads it.
 */
export function jobReviewWord(n, job, p) {
  const j = job ?? {};
  const report = (j.reports ?? []).at(-1);
  if (!report) return 'no report';
  const v = (j.verdicts ?? []).filter((x) => x.report === report.at).at(-1);
  if (v) return v.result === 'approve' ? (report.result === 'done' ? 'approved' : 'failure confirmed') : `sent back (round ${(j.verdicts ?? []).filter((x) => x.result === 'reject').length})`;
  return reservedWord(p, (x) => x.job && x.issue === n) ?? ((j.reviewRuns ?? []).some((r) => r.report === report.at) ? 'being reviewed' : 'waiting for a reviewer');
}

/**
 * What `crew board` and `crew overview` say about manager rounds (`managerRound` of the plan, lib/plan.mjs): one running
 * or reserved, one due and waiting for its least time between rounds, and when the last one ended, with its line. `now` is
 * an ISO time. [] when there is nothing to say.
 */
export function roundLines(round, now, indent = '') {
  if (!round) return [];
  const lines = [];
  if (round.running) {
    const since = round.running.at ? `, started ${ago(round.running.at, now)}` : '';
    lines.push(round.running.reserved ? `Manager round reserved${since}: its thread is being opened · freed if none starts` : `Manager round running${since}: moving drafts and blocked tasks, asking the owner the rest`);
  } else if (round.waitsUntil) lines.push(`Manager round due: ${round.waitsFor === 'stock' ? 'little is left that can start side by side' : round.waitsFor === 'outside' ? 'an issue labelled task does not count because of who opened it' : 'workers stand idle while drafts or blocked tasks wait'}; it starts at ${utc(round.waitsUntil)}`);
  if (round.last) lines.push(`Last manager round ended ${ago(round.last.at, now)}: ${round.last.note || 'no line given'}`);
  return lines.map((l) => `${indent}${l}`);
}

// The review a task asks for with its `Review:` line, on each row of the board that has one, as data and in words.
const asksReview = (t) => (t.review ? { asksReview: t.review } : {});
const asksWord = (row) => (row.asksReview ? ` · asks for a review ${row.asksReview === 'run' ? 'that runs the checks' : 'by reading'}` : '');

// ---- `crew board`: the board in words ------------------------------------------------------------------------------

/**
 * What `crew board` prints, from what it collected: the repository (`ctx`), its config, its board (`snap`, see
 * lib/snapshot.mjs), the plan for that board (lib/plan.mjs), the tasks done and questions answered in the last 24
 * hours, the questions crew decided by itself in the last week, the issues flagged for a look, the engine's state on
 * this machine and whether merges are gated. Returns the board as data (`--json`) and as text. Pure, so every case
 * can be tested without a repository.
 */
export function boardView({ ctx, cfg, snap, p, done, answered, decided = [], flagged, engine, isProtected }) {
  // Idle work is shown apart from the rest, whatever its state.
  const idle = idleWork(p);
  const all = snap.issues.filter((i) => i.kind === 'task');
  const tasks = all.filter((t) => !isIdle(t, p));
  const by = (state) => tasks.filter((t) => t.state === state);
  // A pull request covers every open task it closes; the first that does is the one shown. One from a fork is never a
  // task's own, whatever it names: the planner does not count it either.
  const names = (x, n) => !x.fork && (x.issues ?? [x.issue]).includes(n);
  // Nor is a draft that does not close the task, once no worker has the task: a worker that gave it back left it there.
  const leftBehind = (x, t) => x.isDraft && !closesTask(x, t.number) && !TAKEN_LABELS.includes(t.state);
  const prOf = (t) => snap.prs.find((x) => names(x, t.number) && !leftBehind(x, t));
  // A task an open pull request covers counts as in review, even one still labelled ready.
  const reviewing = (t) => t.state === 'in-review' || (['ready', 'draft'].includes(t.state) && prOf(t));
  // A question that waits for work (`crew ask --after`) is not on the owner yet: it is shown with the work it names.
  const questions = snap.issues.filter((i) => i.labels.includes('needs-owner'));
  const forWork = questions.filter((q) => waitsForWork(q, snap));
  const usual = new Set(p.waitsForUsual ?? []);
  const startNow = new Set(p.actions.filter((a) => a.do === 'start').flatMap((a) => [a.issue, ...(a.also ?? [])]));
  // Labelled in review with no open pull request: its pull request was closed without merging, or the label was set
  // by hand. Nothing will review it, so the board says what is wrong, and that the planner releases it when it does.
  const released = new Set(p.actions.filter((a) => a.do === 'release').flatMap((a) => [a.issue, ...(a.also ?? [])]));
  const noPrWord = (n) => `in review, but no open pull request${released.has(n) ? ' · the engine releases it to ready' : ''}`;
  const ready = by('ready')
    .filter((t) => !reviewing(t) && !t.mission)
    .map((t) => {
      // Tasks done together wait, and start, as one.
      const group = p.groups?.find((g) => g.tasks.includes(t.number));
      const unmet = group?.on ?? t.deps.filter((d) => snap.deps[d]?.state !== 'CLOSED');
      return { number: t.number, title: t.title, priority: t.priority, waitsFor: unmet, ...(group ? { together: group.tasks.filter((n) => n !== t.number) } : {}), ...asksReview(t) };
    })
    // What can start comes first, in the order the engine will take it: priority, then the board's order.
    .sort((a, b) => Math.sign(a.waitsFor.length) - Math.sign(b.waitsFor.length) || startOrder(snap.order)(a, b));
  // Steps that succeeded can still carry a note: a housekeeping step that failed. Shown until a later run passes.
  const passed = snap.afterMerge?.line;
  const afterMergeNote = passed?.state === 'ok' && passed.note ? { sha: passed.sha, note: passed.note } : null;
  // When crew decides an open question by itself, if the owner does not answer it first.
  const decidesAt = new Map((p.decides ?? []).map((d) => [d.issue, d.at]));
  const decidesWord = (q) => (!q.decidedAt ? '' : Date.parse(q.decidedAt) > Date.parse(snap.now) ? ` · crew takes the recommended option at ${utc(q.decidedAt)} if you have not answered` : ' · crew is taking the recommended option');
  const board = {
    repo: ctx.slug,
    public: ctx.public,
    at: snap.now,
    // What crew decided because the owner did not answer, in the last week: `{ number, title, words }`.
    decidedByCrew: decided,
    // A task reserved for a worker that was never started holds a slot, but nobody works on it: shown apart.
    working: by('in-progress').filter((t) => !p.reserved.includes(t.number) && !p.inChats.includes(t.number)).map((t) => ({ number: t.number, title: t.title, pullRequest: prOf(t)?.number ?? null, ...asksReview(t) })),
    // Built in a chat with the owner (`crew task --here`): no worker of crew's is on it.
    inChats: by('in-progress').filter((t) => p.inChats.includes(t.number) && !t.mission).map((t) => ({ number: t.number, title: t.title, pullRequest: prOf(t)?.number ?? null, ...(t.partOf ? { partOf: t.partOf } : {}) })),
    // The open missions, whether a chat has them now or not: those are not under the ready tasks and the drafts.
    missions: missionRows(p, snap.now).map((m) => ({ ...m, pullRequest: snap.prs.find((x) => names(x, m.number))?.number ?? null })),
    reserved: by('in-progress').filter((t) => p.reserved.includes(t.number)).map((t) => ({ number: t.number, title: t.title, ...asksReview(t) })),
    inReview: tasks.filter(reviewing).map((t) => (t.job ? { number: t.number, title: t.title, job: true, pullRequest: null, review: jobReviewWord(t.number, snap.jobs?.[t.number], p) } : { number: t.number, title: t.title, pullRequest: prOf(t)?.number ?? null, review: prOf(t) ? prReviewWord(prOf(t), p) : noPrWord(t.number), ...asksReview(t) })),
    ready,
    blocked: by('blocked').map((t) => ({ number: t.number, title: t.title, ...asksReview(t) })),
    // `says`: whether it says what it waits for, without which nobody can tell when it can move.
    drafts: by('draft').filter((t) => !reviewing(t) && !t.mission).map((t) => ({ number: t.number, title: t.title, says: Boolean(draftWaitsFor(t.body)) })),
    needsALook: flagged,
    waitingOnOwner: questions.filter((q) => !forWork.includes(q)).map((q) => ({ number: q.number, title: q.title, shown: q.labels.includes('asked'), ...(decidesAt.has(q.number) ? { decidedAt: decidesAt.get(q.number) } : {}) })),
    waitingForWork: forWork.map((q) => ({ number: q.number, title: q.title, waitsFor: questionWaitsFor(q, snap.deps) })),
    doneLast24h: done,
    answeredLast24h: answered,
    capacity: p.running,
    limits: p.limits,
    paused: p.paused,
    // Where the settings in force come from: the base branch at a commit, or this folder's copy when it has none.
    settings: { from: cfg.source.from, branch: cfg.source.branch, commit: cfg.source.sha, readAt: cfg.source.at },
    // The branch is broken (`{ sha, note }`), and only priority tasks start. null while it is not.
    stopped: p.stopped,
    // After-merge steps that are due and wait to cover later merges too (`{ sha, at }`). null when none wait.
    afterMergeWaits: p.afterMergeWaits,
    // The note on the newest after-merge steps that succeeded (`{ sha, note }`). null when they left none.
    afterMergeNote,
    // Manager rounds: one running (`{ at, thread, reserved }`), one due and waiting for its interval, the last one's line.
    managerRound: p.managerRound,
    // Idle work: its open tasks, each with its state, and the hunts for bugs. null without any.
    idle,
    // How many tasks could run side by side, now and once the work under way has merged, and what holds it down.
    stock: p.stock,
    engine,
    protected: isProtected,
    notes: p.notes,
  };
  const unshown = board.waitingOnOwner.filter((q) => !q.shown).map((q) => q.number);
  const line = (i, extra = '') => `  #${i.number} ${i.title}${extra}`;
  const block = (title, rows, count = rows.length) => (rows.length ? [`${title} (${count})`, ...rows, ''] : []);
  const shownReady = ready.slice(0, 15);
  // What holds this project back on this machine today, beyond what its config says.
  const limitWords = { maxWorkers: 'workers', maxReviewers: 'reviewers', maxAgents: 'agents in total', maxStartsPerDay: 'tasks started per 24 hours' };
  const holds = [
    ...(p.stopped
      ? [`LINE STOPPED: the after-merge steps found ${cfg.baseBranch} broken at ${p.stopped.sha.slice(0, 7)}${p.stopped.note ? `: ${p.stopped.note}` : ''}. Only priority tasks start, so the fix comes first; reviews and merges go on. It starts again by itself once a later commit passes its after-merge steps.`]
      : []),
    ...(p.afterMergeWaits
      ? [`After-merge steps for ${p.afterMergeWaits.sha.slice(0, 7)} are due and wait to cover later merges too: they start at ${utc(p.afterMergeWaits.at)}, or sooner once nothing is being worked on, reviewed or waiting to merge (afterMergeEveryMinutes is ${cfg.afterMergeEveryMinutes}).`]
      : []),
    ...(p.paused ? [`PAUSED on this machine since ${utc(p.paused.at ?? snap.now)}${p.paused.reason ? `: ${p.paused.reason}` : ''}. No agent is started; approved work still merges. \`crew resume\` lifts it.`] : []),
    ...(p.limits.tightenedHere.length
      ? [`Limits set on this machine: ${p.limits.tightenedHere.map((k) => `${limitWords[k]}: ${p.limits.inForce[k]} (the project's own: ${cfg[k] ?? 'none'})`).join(', ')}. \`crew limit --clear\` removes them.`]
      : []),
    ...(p.limits.atDailyCap ? [`At its daily cap: ${p.running.startsLast24h} task(s) started in the last 24 hours. ${nextStart(p.limits.nextStartAt)}`] : []),
  ];
  const text = [
    `${ctx.slug}${ctx.public ? ' (PUBLIC: anyone can read what is written here)' : ''} · ${snap.now.slice(0, 16).replace('T', ' ')} UTC`,
    '',
    ...block('Decided by crew in the last 7 days, because the owner had not answered', decided.flatMap((d) => [line(d), ...d.words.map((w) => `      ${w}`), `      To decide otherwise: crew answer ${d.number} --text "..."`]), decided.length),
    ...(holds.length ? [...holds, ''] : []),
    ...(afterMergeNote ? [`After-merge steps for ${afterMergeNote.sha.slice(0, 7)} succeeded, with a note: ${afterMergeNote.note}`, ''] : []),
    `Stock${p.stock.low ? ' LOW' : ''}: ${stockLine(p.stock)}`,
    '',
    ...(roundLines(p.managerRound, snap.now).length ? [...roundLines(p.managerRound, snap.now), ''] : []),
    ...block(`Working ${hereAndOn(`${p.running.workers}/${p.running.maxWorkers}`, p.running.hosts, (h) => h.workers)}`, board.working.map((t) => line(t, `${t.pullRequest ? ` · reworking PR #${t.pullRequest}` : ''}${asksWord(t)}`))),
    ...block('In a chat with the owner', board.inChats.map((t) => line(t, `${t.partOf ? ` · part of mission #${t.partOf}` : ''}${t.pullRequest ? ` · sent back there, PR #${t.pullRequest}` : ''}`))),
    ...block('Missions', missionLines(board.missions, (m) => (!m.pullRequest ? '' : m.state === 'in-progress' ? ` · sent back there, PR #${m.pullRequest}` : ` · PR #${m.pullRequest}`)), board.missions.length),
    ...block('Reserved, no worker yet', board.reserved.map((t) => line(t, ` · released if none starts${asksWord(t)}`))),
    ...block(p.running.hosts ? `In review · reviewers ${hereAndOn(`${p.running.reviewers}/${p.running.maxReviewers}`, p.running.hosts, (h) => h.reviewers)}` : 'In review', board.inReview.map((t) => line(t, `${t.job ? ` · job report ${t.review}` : t.pullRequest ? ` · PR #${t.pullRequest} ${t.review}` : ` · ${t.review}`}${asksWord(t)}`))),
    ...block('Needs a look', flagged.flatMap((f) => [line(f), ...f.notes.map((n) => `      ${n}`)]), flagged.length),
    ...block('Waiting on the owner', [
      ...board.waitingOnOwner.map((q) => line(q, q.shown ? decidesWord(q) : ' · not shown yet')),
      // Nobody else will: whoever reads this in a chat with the owner is the one to ask.
      ...(snap.machine?.noChats && unshown.length ? [`  No chat is opened for those not shown yet. In a chat with the owner, put them to the owner there, then run \`crew asked ${unshown.join(' ')} --here\`.`] : []),
    ], board.waitingOnOwner.length),
    ...block('Questions waiting for work', board.waitingForWork.map((q) => line(q, ` · put to the owner when ${q.waitsFor.map(refText).join(', ')} ${q.waitsFor.length === 1 ? 'is' : 'are'} done`))),
    ...block('Blocked', board.blocked.map((t) => line(t, asksWord(t)))),
    ...block('Ready', [
      ...shownReady.map((t) => line(t, `${t.priority ? ' · priority' : ''}${t.waitsFor.length ? ` · waits for ${t.waitsFor.map(refText).join(', ')}` : usual.has(t.number) ? ' · waits for the usual machine, which only can do it' : startNow.has(t.number) ? ' · starts on the next tick' : ''}${t.together ? ` · together with ${t.together.map(refText).join(', ')}` : ''}${asksWord(t)}`)),
      ...(ready.length > shownReady.length ? [`  … and ${ready.length - shownReady.length} more`] : []),
    ], ready.length),
    ...block('Drafts, not ready yet', board.drafts.map((t) => line(t, t.says ? '' : ' · does not say what it waits for'))),
    ...block('Idle work, only while there is nothing else to do', idleLines(idle, snap.now, (t) => (prOf(t) ? ` · PR #${prOf(t).number} ${prReviewWord(prOf(t), p)}` : '')).map((l) => `  ${l}`), idle?.tasks.length ?? 0),
    ...block('Done in the last 24 hours', done.map((t) => line(t))),
    ...block('Answered in the last 24 hours', answered.map((t) => line(t))),
    ...(p.notes.length ? ['Notes', ...p.notes.map((n) => `  ${n}`), ''] : []),
    // With a second machine: which of the two holds the engine, since when and until when (lib/engine-lock.mjs).
    ...(board.engine.lockSays ? [board.engine.lockSays] : []),
    ...(board.engine.place && board.engine.place !== 'none' ? [`This machine is the ${board.engine.place === 'usual' ? 'usual one' : 'stand-in'} for this project.`] : []),
    board.engine.place === 'none' ? 'This machine is set not to run this project (`crew engine --place none`).'
    : board.engine.runBy === 'nobody' ? NOBODY_RUNS
    : board.engine.runBy === 'program'
      ? `Run by the program on this machine${board.engine.t3 === false ? ' (\`crew run\`), with agents of Claude Code' : ', not by an engine thread'}.`
      : board.engine.t3 === false ? 'Set to the engine thread, which cannot exist without T3 Code, so nobody runs it here: run `crew engine --run-by program`.'
      : board.engine.thread ? `Run by the engine thread: ${board.engine.thread}` : 'No engine is registered on this machine: see roles/setup.md.',
    board.protected ? '' : `Merges are not gated yet: run \`crew protect\`.`,
  ];
  return { board, text: text.join('\n').trimEnd() };
}

/** The row of a project that could not be read, with why. */
export const unreadableRow = (record, reason) => ({ repo: record.repo, folder: record.folder ?? null, error: reason });

/**
 * What is left of GitHub's hourly limits (`limitsLeft` in lib/limits.mjs): those of the login, which every machine that
 * uses it draws on, and those of crew's own GitHub App (`of`: its name and the account).
 */
function limitsBlock({ of, limits }) {
  const names = { graphql: 'GraphQL', core: 'REST' };
  const row = (l) => {
    if (l.error) return `  ${names[l.limit]}: not known. ${l.error}`;
    return `  ${names[l.limit]}: ${l.left === 0 ? 'used up' : `${l.left} of ${l.size} left`}, resets at ${utc(l.resetAt)}`;
  };
  return [`GitHub's hourly limits for ${of === 'login' ? 'this login' : `crew's own App, ${of}`}`, ...limits.map(row)];
}

const utc = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
// A cap of 0 has no such time: no start that gets older frees a place.
const nextStart = (iso) => (iso ? `The next may start at ${utc(iso)}.` : 'None may start while the cap is 0.');
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** How long ago, in the largest unit that reads naturally. */
function ago(iso, now) {
  const minutes = Math.round((Date.parse(now) - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return 'at an unknown time';
  if (minutes < 1) return 'just now';
  if (minutes < 120) return `${plural(minutes, 'minute')} ago`;
  if (minutes < 48 * 60) return `${plural(Math.round(minutes / 60), 'hour')} ago`;
  return `${plural(Math.round(minutes / 1440), 'day')} ago`;
}

function limitsLine(limits) {
  const words = LIMITS.map(([key, word]) => {
    const l = limits[key];
    const value = `${word} ${l.value ?? 'none'}`;
    return l.tightenedHere ? `${value} (set on this machine; the project's own: ${l.project ?? 'none'})` : value;
  });
  return `Limits: ${words.join(', ')}`;
}

/**
 * A machine in three lines, for `crew host` and `crew overview`: its load, what runs there, and why the last agents went
 * there; and for another machine (`lastHeard` is there) a fourth, when it last answered. `m` is its row (`agentsOnMachine` in bin/crew.mjs) and `room` how full it is (`roomOf` in lib/plan.mjs), null
 * without a reading fresh enough to go by.
 */
export function machineLines(m, room, now) {
  const { load, lastAgents: placed = [] } = m;
  const of = (n, max) => (max == null ? `${n}` : `${n}/${max}`);
  const known = load && [
    `${load.memoryAvailableGb}${load.memoryTotalGb == null ? '' : ` of ${load.memoryTotalGb}`} GB of memory free${room ? ` (${room.reserve} is to stay free)` : ''}`,
    ...(load.cpuUsedPercent == null ? [] : [`CPU ${load.cpuUsedPercent}%`]),
    ...(load.diskFreeGb == null ? [] : [`${load.diskFreeGb} GB of disk free`]),
    `read ${ago(load.at, now)}${room ? '' : ', too long ago to go by'}`,
    ...(room?.full ? [`FULL: ${room.full}`] : []),
  ].join(' · ');
  const kinds = m.workers == null ? '' : `, workers ${of(m.workers, m.maxWorkers)}, reviewers ${of(m.reviewers, m.maxReviewers)}`;
  return [
    `Load: ${known || 'not known; the engine reads it when it has something to start'}`,
    `Runs: ${of(m.agents, m.maxAgents)} agents${kinds}`,
    `Last: ${placed.length ? placed.map((x) => `${x.repo} ${x.what}, ${ago(x.at, now)} (${x.why})`).join('; ') : 'no agent recorded here'}`,
    ...(m.lastHeard === undefined ? [] : [`Heard: ${m.lastHeard ? ago(m.lastHeard, now) : 'not yet'}${m.silentSince ? `; no answer since ${utc(m.silentSince)}` : ''}`]),
  ];
}

/** The machine's block: its limit across projects, what runs, and counts too old to be believed. */
function machineBlock(machine, now) {
  const lines = [`This machine · ${utc(now)}`];
  const running = `${plural(machine.running, 'agent')} running across its projects`;
  if (machine.maxAgents == null) lines.push(`  No limit on agents across projects. ${running}.`);
  else if (machine.running >= machine.maxAgents) {
    lines.push(`  Limit across projects: ${machine.maxAgents} agents. ${running}: at the limit, so no project starts a new agent until one finishes.`);
  } else lines.push(`  Limit across projects: ${machine.maxAgents} agents. ${running}, room for ${machine.maxAgents - machine.running} more.`);
  lines.push(...(machine.lines ?? []).map((l) => `  ${l}`));
  for (const s of machine.stale ?? []) {
    if (!s.agents) continue;
    lines.push(`  Not counted: ${s.repo} last counted ${plural(s.agents, 'agent')} ${s.at ? `at ${utc(s.at)}` : 'at an unknown time'}; its engine is not ticking.`);
  }
  // The other machines, whose agents come on top of the limit above.
  for (const h of machine.hosts ?? []) {
    const state = [!h.inDate && `past its date (${h.until}): nothing new starts there`, h.leavingSince && `told that it is leaving, at ${utc(h.leavingSince)}: nothing new starts there until \`crew host back ${h.name}\``, h.away && 'AWAY: what its agents had goes on elsewhere', h.down && `left out since ${utc(h.downSince)}: ${h.downWhy ?? 'it did not answer'}`].filter(Boolean).join('; ');
    lines.push(`  On ${h.name}: ${h.agents}/${h.maxAgents} agents${state ? ` · ${state}` : ''}`, ...(h.lines ?? []).map((l) => `    ${l}`));
  }
  return lines;
}

function projectBlock(row, now) {
  if (row.error) return [row.repo, `  Could not be read: ${row.error}`];
  const lines = [row.repo];
  if (row.paused) {
    lines.push(`  PAUSED on this machine${row.paused.at ? ` since ${utc(row.paused.at)}` : ''}${row.paused.reason ? `: ${row.paused.reason}` : ''}. No agent is started; approved work still merges.`);
  }
  if (row.configMissing) lines.push('  No .crew/config.json: the default limits apply.');
  lines.push(`  ${limitsLine(row.limits)}`);
  if (row.dailyCap.reached) {
    lines.push(`  At its daily cap: ${plural(row.dailyCap.startsLast24h, 'task')} started in the last 24 hours. ${nextStart(row.dailyCap.nextStartAt)}`);
  }
  const r = row.running;
  const of = (n, key) => (row.limits[key].value == null ? `${n}` : `${n}/${row.limits[key].value}`);
  lines.push(`  Running${r.hosts ? ' here' : ''}: workers ${of(r.workers, 'maxWorkers')}, reviewers ${of(r.reviewers, 'maxReviewers')}, after-merge ${r.afterMerge}${r.managerRound ? ', manager round 1' : ''}${r.hunter ? ', hunter 1' : ''}; ${of(r.agents, 'maxAgents')} agents in total`);
  for (const h of r.hosts ?? []) lines.push(`  Running on ${h.name ?? 'a machine this one does not know'}: workers ${h.workers}, reviewers ${h.reviewers}${h.managerRound ? ', manager round 1' : ''}; ${h.agents} agents in total`);
  lines.push(...roundLines(row.managerRound, now, '  '));
  lines.push(row.lastTick ? `  Engine last ticked ${utc(row.lastTick)}, ${ago(row.lastTick, now)}` : '  The engine has not ticked on this machine.');
  if (row.inChats?.length) lines.push(`  In a chat with the owner (${row.inChats.length})`, ...row.inChats.map((x) => `    #${x.number} ${x.title}`));
  if (row.missions?.length) lines.push(`  Missions (${row.missions.length})`, ...missionLines(row.missions).map((l) => `  ${l}`));
  if (missionsNotice(row.missions)) lines.push(`  ${missionsNotice(row.missions)}`);
  const t = row.tasks;
  lines.push(`  Tasks: ${t.ready} ready${t.readyWaiting ? ` (${t.readyWaiting} waiting for something)` : ''}, ${t.blocked} blocked, ${t.inReview} in review`);
  if (row.idle) lines.push(`  Idle work (${row.idle.tasks.length})`, ...idleLines(row.idle, now).map((l) => `    ${l}`));
  if (row.questions.length) {
    lines.push(`  Waiting on the owner (${row.questions.length})`, ...row.questions.map((q) => `    #${q.number} ${q.title}`));
  } else lines.push('  Nothing waits on the owner.');
  if (row.needsALook) lines.push(`  Needs a look: ${plural(row.needsALook, 'issue')} with notes for the manager`);
  return lines;
}

/**
 * The overview in words: `machine` is `{ maxAgents, running, lines, stale, hosts }` (see `agentsOnMachine` in bin/crew.mjs),
 * `limits` what is left of GitHub's, `projects` the rows above, `now` an ISO time.
 */
export function overviewText({ machine, limits = [], projects, now }) {
  const blocks = [machineBlock(machine, now), ...limits.map(limitsBlock), ...projects.map((row) => projectBlock(row, now))];
  if (!projects.length) blocks.push(['This machine has no record of any project yet. A project gets one the first time a crew command runs in it.']);
  return blocks.map((b) => b.join('\n')).join('\n\n');
}
