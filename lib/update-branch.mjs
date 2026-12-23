// What `crew update-branch` does: asks GitHub to merge the base branch into an approved pull request whose commit has no
// run of a required check (`lateChecks` in lib/plan.mjs), once for each head commit. GitHub is passed in, so that each
// case can be tested without a repository.
import { randomUUID } from 'node:crypto';
import { marker, readMarkers } from './model.mjs';
import { isApproved } from './plan.mjs';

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
 * `comments()` reads the comments of the pull request, `comment(text)` and `update(sha)` write to GitHub. Returns
 * `{ updated, why }`; what GitHub refuses is thrown by `update`.
 */
export function updateOnce({ pr, sha, base, comments, comment, update, id = randomUUID() }) {
  const no = (why) => ({ updated: false, why });
  if (pr.isDraft) return no('It is a draft.');
  if (pr.sha !== sha) return no(`Its head is ${short(pr.sha)} now, not ${short(sha)}.`);
  if (!isApproved(pr)) return no(`Its head commit ${short(sha)} is not approved.`);
  const taken = `GitHub was already asked to update it at ${short(sha)}, and is asked once for each commit.`;
  if (askedOn(sha, comments()).length) return no(taken);
  comment(`A required check has no run on ${short(sha)}, so GitHub is asked to merge ${base} into this branch, which starts it. The result is reviewed again. ${marker('update', { sha, id })}`);
  const first = askedOn(sha, comments())[0];
  if (first && first.id !== id) return no(taken);
  update(sha);
  return { updated: true };
}
