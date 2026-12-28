// Whether the run a worktree was made for has ended, as the board records it. `crew cleanup` asks before it takes a
// folder (lib/cleanup.mjs). Pure: which run a folder belongs to comes from lib/folders.mjs, the board from GitHub.
//
// A run ends by its agent's own word (a hand-in, a verdict, a job's report, the result of the after-merge steps) or
// because the crew gave it up (a release, a cancelled task, a review of the same commit started anew). The first is
// certain. The second is certain only when the engine could look at the agent first: it knew which one it was, and the
// agent ran on the engine's own machine. Otherwise the agent may still be at work, and only the longest time limit says
// it is not.
//
// Reviews are held per commit. When a pull request gets a new commit during a review, a second reviewer starts at once,
// and nobody stops the first or looks at it: its role has it go on, on the new commit. So a review reserved for another
// commit is no certain end of the first, and a verdict given while both may be at work is no certain end of either.
import { AFTER_MERGE_BLOCKED, AFTER_MERGE_BROKEN, afterMergeResult, readMarkers } from './model.mjs';

/** How long after the end of its run a folder stays: its agent may still be writing its last message. */
export const RUN_ENDED_MINUTES = 10;

/**
 * The same for the folder of a chat in which the owner built something (`crew task --here`). Its work can be merged while the
 * owner still looks at it there, or asks for the next thing, so it stays for three days.
 */
export const CHAT_ENDED_MINUTES = 3 * 24 * 60;

const ms = (iso) => Date.parse(iso ?? '');

/** The issue or pull request whose comments say how a run went, or null for after-merge steps: those are on a commit. */
export const recordOf = (run) => (run.role === 'after-merge' ? null : run.role === 'reviewer' ? (run.pr ?? run.issue) : run.issue);

/** Every number the board is read for to judge a run. */
export const numbersOf = (run) => [recordOf(run), run.pr].filter((n) => n != null);

/** Whether the board was read as far as `endOfRun` needs it for this run. */
export const isRead = (run, { items = {}, steps = {} }) => (run.role === 'after-merge' ? run.sha in steps : numbersOf(run).every((n) => n in items));

/** A run in words, for the output of `crew cleanup`. */
export function runText(run) {
  const what =
    run.role === 'after-merge' ? `after-merge steps of ${String(run.sha).slice(0, 7)}`
    : run.role === 'hunter' ? 'hunt for bugs'
    : run.role === 'reviewer' ? `reviewer of ${run.job ? `job #${run.issue}` : `pull request #${run.pr}`}`
    : run.role === 'rework' ? `rework of ${run.job ? `job #${run.issue}` : `pull request #${run.pr} (task #${run.issue})`}`
    : `worker on ${run.job ? 'job' : 'task'} #${run.issue}${run.pr ? ` (pull request #${run.pr})` : ''}`;
  return `${what}, started ${run.run ?? run.at}`;
}

// What a review was reserved for: a commit, or a job's report.
const subjectOf = (r) => r.sha ?? r.report ?? null;

/**
 * How many other reviewers may still have been at work when the review reserved as `own` began, from the reviewer
 * markers and the verdicts on the same pull request or job. Each gives one verdict; a review of the same commit takes
 * the place of the one before it. Two that agree on the same commit leave one verdict (lib/verdict.mjs), which then
 * stays in doubt: the folder waits longer than it had to, never shorter.
 */
function reviewersBefore(own, runs, verdicts) {
  const reservations = runs.filter((r) => !r.ref && ms(r.at) <= ms(own.at)).map((r) => ({ at: ms(r.at), subject: subjectOf(r) }));
  const events = [...reservations, ...verdicts.filter((v) => ms(v.at) < ms(own.at)).map((v) => ({ at: ms(v.at), verdict: true }))].sort((a, b) => a.at - b.at);
  let working = 0;
  let last = null;
  for (const e of events) {
    if (e.verdict) working = Math.max(0, working - 1);
    else {
      if (!(working && e.subject !== null && e.subject === last)) working += 1;
      last = e.subject;
    }
  }
  return Math.max(0, working - 1);
}

/**
 * Where a run stands: `{ ended: false, why }`, or `{ ended: true, at, sure, why }` with `at` in milliseconds and `sure`
 * as explained above. A run counts as ended while its folder is still needed only here: the worker of a pull request
 * or a job that is open gets its reworks in the same thread, and that thread works in this folder. So it stays.
 *
 * `run` is what lib/folders.mjs keeps: `{ role: 'worker'|'rework'|'reviewer'|'after-merge'|'hunter', issue, pr, sha, job, at, run }`.
 * `at` is when the agent read its brief here, and `run` the time in the marker that reserved it, which names the run on
 * the board. `board` is `{ items, steps }`: by number `{ state, createdAt, closedAt, labels, comments }` with the
 * comments marked (lib/writers.mjs), or null for a number that does not exist; by commit its after-merge status
 * `{ state, description, createdAt }`, or null without one. `hostTags`: what stands on the board for the other machines
 * this one starts agents on (lib/hosts.mjs).
 */
export function endOfRun(run, board, hostTags = []) {
  const going = (why) => ({ ended: false, why });
  const over = (at, sure, why) => ({ ended: true, at, sure, why });

  if (run.role === 'after-merge') {
    const s = board.steps?.[run.sha];
    // Reserving the steps sets `running` before their agent exists, so a result found now is not from before it.
    const done = s && ['success', AFTER_MERGE_BROKEN, AFTER_MERGE_BLOCKED].includes(afterMergeResult(s.state, s.description));
    return done ? over(ms(s.createdAt), true, 'their result is recorded') : going('No result of these steps is recorded.');
  }

  const n = recordOf(run);
  const item = board.items?.[n];
  if (!item) return going(`GitHub shows no #${n}.`);
  const since = ms(run.run ?? run.at);
  if (run.role === 'hunter') {
    const done = readMarkers(item.comments, 'hunt-done').find((m) => m.begun === run.run);
    if (done) return over(ms(done.at), true, done.stopped ? 'its hunt was stopped' : 'its hunt is done');
    const later = readMarkers(item.comments, 'hunt').find((m) => m.reserved && ms(m.at) > since);
    return later ? over(ms(later.at), false, 'a later hunt was started') : going('Its hunt has not ended.');
  }
  const roles = run.role === 'reviewer' ? ['reviewer'] : ['worker', 'rework'];
  const runs = readMarkers(item.comments, 'run').filter((r) => roles.includes(r.role));
  if (run.run && runs.some((r) => r.at === run.run && hostTags.includes(r.host))) return going('Its run is on another machine, and is not decided here.');

  // Closed by somebody, also when it was closed before this run began.
  const closed = (it, why) => over(Math.max(ms(it.closedAt), since), false, why);

  // What belongs to this run lies between its start and the next reservation of the same work.
  const next = runs.find((r) => r.role === roles[0] && !r.ref && ms(r.at) > since);
  const until = next ? ms(next.at) : Infinity;
  const mine = (list) => list.filter((m) => ms(m.at) > since && ms(m.at) < until);
  const marks = (kind, from = item) => mine(readMarkers(from.comments, kind));
  const own = runs.filter((r) => ms(r.at) >= since && ms(r.at) < until);
  const lookedAt = own.some((r) => r.ref) && !own.some((r) => r.host);
  const said = (list, why) => list.map((m) => ({ at: ms(m.at), sure: true, why }));
  const gaveUp = (list, why) => list.map((m) => ({ at: ms(m.at), sure: lookedAt && !m.noWorker, why }));
  const latest = (ends) => {
    const last = ends.reduce((a, b) => (b.at > a.at ? b : a));
    return over(last.at, last.sure, last.why);
  };

  if (run.role === 'reviewer') {
    const reservation = runs.filter((r) => !r.ref && ms(r.at) <= since).pop();
    const verdicts = marks('verdict');
    if (verdicts.length) {
      const others = reservation ? reviewersBefore(reservation, runs, readMarkers(item.comments, 'verdict')) : 0;
      // The verdict after which each of them has spoken; before that one, nobody can say whose they are.
      if (verdicts.length > others) return over(ms(verdicts[others].at), true, 'its verdict is given');
      return over(ms(verdicts.at(-1).at), false, 'a verdict is given, by it or by an earlier reviewer');
    }
    const cleared = gaveUp(marks('review-cleared'), 'its review was given up');
    if (cleared.length) return latest(cleared);
    if (next) {
      const same = Boolean(reservation) && subjectOf(next) !== null && subjectOf(next) === subjectOf(reservation);
      return over(ms(next.at), same && lookedAt, same ? 'the review was given to another reviewer' : `a review of a newer ${run.job ? 'report' : 'commit'} was started`);
    }
    if (item.state !== 'OPEN') return closed(item, `#${n} is closed, and this reviewer gave no verdict`);
    return going('Its reviewer has given no verdict yet.');
  }

  const pr = run.pr == null ? null : board.items?.[run.pr];
  if (run.pr != null && !pr) return going(`GitHub shows no #${run.pr}.`);
  if (pr?.state === 'OPEN') return going(`Pull request #${run.pr} is open, and a rework of it goes on in this folder.`);
  const reports = marks('report');
  const left = [...gaveUp(marks('release'), 'its task was given back'), ...gaveUp(marks('stopped'), 'its task was cancelled')];
  if (reports.length && item.state === 'OPEN' && !left.length && !next) return going(`Job #${n} is open, and a rework of it goes on in this folder.`);
  const handedIn = pr ? [...(ms(pr.createdAt) > since ? [{ at: pr.createdAt }] : []), ...readMarkers(pr.comments, 'handed-in').filter((m) => ms(m.at) > since)] : [];
  const ends = [...said(handedIn, `it handed in pull request #${run.pr}, which is ${pr?.state === 'MERGED' ? 'merged' : 'closed'}`), ...said(reports, 'its report is handed in'), ...left];
  if (ends.length) return latest(ends);
  // Without a release nobody said that this worker was looked at.
  if (next) return over(ms(next.at), false, 'its task was given to another worker');
  if (item.state !== 'OPEN') return closed(item, `#${n} is closed, and this worker handed nothing in`);
  if (pr) return closed(pr, `#${run.pr} is closed, and this worker handed nothing in`);
  // A worker that ended with a question leaves no time of it: only that its task is no longer in progress.
  if (!item.labels.some((l) => ['in-progress', 'in-review'].includes(l))) return over(since, false, `task #${n} is no longer in progress`);
  return going(`Task #${n} is ${item.labels.includes('in-review') ? 'in review' : 'in progress'}, and its run has not ended.`);
}
