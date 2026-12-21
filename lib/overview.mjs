// `crew overview`: every project this machine has a record for, at once, for an owner who runs several. Collecting
// the facts talks to GitHub and happens in bin/crew.mjs; what they mean and how they read is decided here, by pure
// functions, so each case can be tested without a repository. The words `crew board` uses for a review live here too,
// for the same reason.
import { handedInAgain } from './plan.mjs';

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
  const count = (state) => tasks.filter((t) => t.state === state).length;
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
    running: { workers: p.running.workers, reviewers: p.running.reviewers, afterMerge: p.running.afterMerge, managerRound: p.running.managerRound ?? 0, agents: p.running.agents },
    // A manager round running, one due and waiting, and the last one's line (lib/plan.mjs).
    managerRound: p.managerRound ?? null,
    // Every `crew next` writes the project's count into its record, so the time of that count is the engine's last tick.
    lastTick: record.running?.at ?? null,
    tasks: { ready: count('ready'), readyWaiting: p.queue.waitingOnDependencies, blocked: count('blocked'), inReview: count('in-review') },
    questions: snap.issues.filter((i) => i.labels.includes('needs-owner')).map((q) => ({ number: q.number, title: q.title })),
    needsALook,
  };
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
 * or reserved, one due and waiting for `managerRoundEveryMinutes`, and when the last one ended, with its line. `now` is
 * an ISO time. [] when there is nothing to say.
 */
export function roundLines(round, now, indent = '') {
  if (!round) return [];
  const lines = [];
  if (round.running) {
    const since = round.running.at ? `, started ${ago(round.running.at, now)}` : '';
    lines.push(round.running.reserved ? `Manager round reserved${since}: its thread is being opened · freed if none starts` : `Manager round running${since}: moving drafts and blocked tasks, asking the owner the rest`);
  } else if (round.waitsUntil) lines.push(`Manager round due: workers stand idle while drafts or blocked tasks wait; it starts at ${utc(round.waitsUntil)}`);
  if (round.last) lines.push(`Last manager round ended ${ago(round.last.at, now)}: ${round.last.note || 'no line given'}`);
  return lines.map((l) => `${indent}${l}`);
}

/** The row of a project that could not be read, with why. */
export const unreadableRow = (record, reason) => ({ repo: record.repo, folder: record.folder ?? null, error: reason });

const utc = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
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

/** The machine's block: its limit across projects, what runs, and counts too old to be believed. */
function machineBlock(machine, now) {
  const lines = [`This machine · ${utc(now)}`];
  const running = `${plural(machine.running, 'agent')} running across its projects`;
  if (machine.maxAgents == null) lines.push(`  No limit on agents across projects. ${running}.`);
  else if (machine.running >= machine.maxAgents) {
    lines.push(`  Limit across projects: ${machine.maxAgents} agents. ${running}: at the limit, so no project starts a new agent until one finishes.`);
  } else lines.push(`  Limit across projects: ${machine.maxAgents} agents. ${running}, room for ${machine.maxAgents - machine.running} more.`);
  for (const s of machine.stale ?? []) {
    lines.push(`  Not counted: ${s.repo} last counted ${plural(s.agents, 'agent')} ${s.at ? `at ${utc(s.at)}` : 'at an unknown time'}; its engine is not ticking.`);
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
    lines.push(`  At its daily cap: ${plural(row.dailyCap.startsLast24h, 'task')} started in the last 24 hours. The next may start at ${utc(row.dailyCap.nextStartAt)}.`);
  }
  const r = row.running;
  const of = (n, key) => (row.limits[key].value == null ? `${n}` : `${n}/${row.limits[key].value}`);
  lines.push(`  Running: workers ${of(r.workers, 'maxWorkers')}, reviewers ${of(r.reviewers, 'maxReviewers')}, after-merge ${r.afterMerge}${r.managerRound ? ', manager round 1' : ''}; ${of(r.agents, 'maxAgents')} agents in total`);
  lines.push(...roundLines(row.managerRound, now, '  '));
  lines.push(row.lastTick ? `  Engine last ticked ${utc(row.lastTick)}, ${ago(row.lastTick, now)}` : '  The engine has not ticked on this machine.');
  const t = row.tasks;
  lines.push(`  Tasks: ${t.ready} ready${t.readyWaiting ? ` (${t.readyWaiting} waiting for something)` : ''}, ${t.blocked} blocked, ${t.inReview} in review`);
  if (row.questions.length) {
    lines.push(`  Waiting on the owner (${row.questions.length})`, ...row.questions.map((q) => `    #${q.number} ${q.title}`));
  } else lines.push('  Nothing waits on the owner.');
  if (row.needsALook) lines.push(`  Needs a look: ${plural(row.needsALook, 'issue')} with notes for the manager`);
  return lines;
}

/**
 * The overview in words: `machine` is `{ maxAgents, running, stale }` (see `agentsOnMachine` in bin/crew.mjs),
 * `projects` the rows above, `now` an ISO time.
 */
export function overviewText({ machine, projects, now }) {
  const blocks = [machineBlock(machine, now), ...projects.map((row) => projectBlock(row, now))];
  if (!projects.length) blocks.push(['This machine has no record of any project yet. A project gets one the first time a crew command runs in it.']);
  return blocks.map((b) => b.join('\n')).join('\n\n');
}
