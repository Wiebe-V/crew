// What `crew update-branch` does: asks GitHub to merge the base branch into a pull request, once for each head commit. That
// is for a finished one that is behind on its own files and waits for a review (`isFinished` in lib/plan.mjs), and for an
// approved one whose commit has no run of a required check (`lateChecks` there). GitHub is passed in, so that each case can
// be tested without a repository.
import { randomUUID } from 'node:crypto';
import { DEFAULT_CONFIG, marker, readMarkers } from './model.mjs';
import { currentReviewRun, isApproved, isFinished, reservationLapsed } from './plan.mjs';

const short = (sha) => String(sha).slice(0, 7);

/** The updates asked for on one head commit, from the comments on its pull request, in the order GitHub took them. */
const askedOn = (sha, comments) => readMarkers(comments, 'update').filter((m) => m.sha === sha);

/**
 * Asks for the update of pull request `pr` (as lib/snapshot.mjs reads it) at the commit `sha` the plan saw. The marker
 * goes first: a call that fails, or a turn that dies after it, is then not tried again and again, and the planner hands
 * the commit to a worker instead. Two turns can both find no marker and post one, so the comments are read again after
 * that, and only the turn whose marker came first asks. The marker holds no time of its own: GitHub's time for the
 * comment orders them, not the clocks of two machines. The last guard is GitHub's own: it updates nothing when the head
 * is no longer `sha`, or when the two conflict.
 *
 * `task` is the pull request's lead task. What the plan saw is looked at again, since a worker or a reviewer may have
 * been started on it since; a review reserved less than `startLimit` minutes ago is one.
 *
 * `comments()` reads the comments of the pull request, `comment(text)` and `update(sha)` write to GitHub. Returns
 * `{ updated, why }`; what GitHub refuses is thrown by `update`.
 */
export function updateOnce({ pr, task = null, sha, base, comments, comment, update, id = randomUUID(), now = Date.now(), startLimit = DEFAULT_CONFIG.startTimeoutMinutes }) {
  const no = (why) => ({ updated: false, why });
  if (pr.isDraft) return no('It is a draft.');
  if (pr.sha !== sha) return no(`Its head is ${short(pr.sha)} now, not ${short(sha)}.`);
  const approved = isApproved(pr);
  if (!approved && !isFinished(pr, task)) return no(`Its head commit ${short(sha)} is not approved, nor handed in and waiting for a review.`);
  if (!approved && pr.review?.state === 'PENDING' && !reservationLapsed(currentReviewRun(pr).at, now, startLimit)) return no(`A review of ${short(sha)} is about to start.`);
  const taken = `GitHub was already asked to update it at ${short(sha)}, and is asked once for each commit.`;
  if (askedOn(sha, comments()).length) return no(taken);
  comment(
    approved
      ? `A required check has no run on ${short(sha)}, so GitHub is asked to merge ${base} into this branch, which starts it. The result is reviewed again. ${marker('update', { sha, id })}`
      : `${base} has changed files that this pull request changes too, so GitHub is asked to merge ${base} into this branch at ${short(sha)}. It stays handed in, and the result is reviewed. ${marker('update', { sha, id, for: 'review' })}`,
  );
  const first = askedOn(sha, comments())[0];
  if (first && first.id !== id) return no(taken);
  update(sha);
  return { updated: true };
}
