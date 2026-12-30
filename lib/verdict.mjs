// A reviewer's verdict on a pull request is two writes to GitHub: a comment with its `verdict` marker, then the
// `crew/review` status on the commit. The second can fail after the first landed. What `crew verdict` and `crew merge`
// do about that is decided here, with GitHub passed in, so each case can be tested without a repository.
import { REVIEW_CONTEXT, marker } from './model.mjs';
import { isApproved } from './plan.mjs';
import { CrewError } from './sh.mjs';

const last = (list) => (list.length ? list[list.length - 1] : null);

/** The status a verdict sets on its commit: `{ state, context, description }`. */
export const verdictStatus = (result) => ({
  state: result === 'approve' ? 'success' : 'failure',
  context: REVIEW_CONTEXT,
  description: result === 'approve' ? 'Approved by a crew reviewer' : 'A crew reviewer asked for changes',
});

/** How often `crew verdict` tries the status call, and how long it waits between tries. */
export const STATUS_TRIES = 3;
export const STATUS_PAUSE_MS = 3000;

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Gives a verdict on pull request `pr` (`{ number, sha, reviewRuns, verdicts }`, read just now): the comment, then the
 * status, tried STATUS_TRIES times. When the newest verdict on the same commit, given since the newest reviewer started on
 * it, has the same result, it is the comment of an earlier run of this command whose status call failed: it is not posted
 * again. Only the newest: a reviewer who changes their verdict back must have that recorded, since the newest one counts.
 * When the status cannot be set, throws a CrewError that says the verdict is not complete and to run the same command
 * again. `comment(text)` and `setStatus(status)` write to GitHub. `setStatus` is null on a project with crew's own
 * App: the comment is then the whole verdict, and the engine sets the status from it. Returns `{ commented }`.
 */
export function giveVerdict({ pr, result, body, at, comment, setStatus, tries = STATUS_TRIES, sleep = pause, pauseMs = STATUS_PAUSE_MS }) {
  const run = last((pr.reviewRuns ?? []).filter((r) => r.sha === pr.sha));
  const since = run ? Date.parse(run.at) : -Infinity;
  const already = last((pr.verdicts ?? []).filter((v) => v.sha === pr.sha && Date.parse(v.at) >= since))?.result === result;
  if (!already) {
    const heading = result === 'approve' ? '## Review: approved' : '## Review: changes needed';
    comment(`${heading}\n\nCommit ${pr.sha.slice(0, 7)}.\n\n${body}\n\n${marker('verdict', { result, sha: pr.sha, at })}`);
  }
  if (!setStatus) return { commented: !already };
  let failure = null;
  for (let i = 0; i < tries; i += 1) {
    if (i > 0) sleep(pauseMs);
    try {
      setStatus(verdictStatus(result));
      return { commented: !already };
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      failure = e;
    }
  }
  const why = failure.message.split(/\r?\n/).slice(1).join(' ').trim() || failure.message;
  throw new CrewError(
    `The verdict is not complete: its comment is on pull request #${pr.number}, but the ${REVIEW_CONTEXT} status could not be set on ${pr.sha.slice(0, 7)} after ${tries} tries (${why}). Run the same command again: it adds no second comment and sets the status.`,
  );
}

/**
 * Merges pull request `pr` (as lib/snapshot.mjs reads it) once it may: `crew merge`'s checks, in order. An approving
 * verdict whose status call failed (`verdictWithoutStatus`) counts as the verdict, and its status is set first, since
 * the ruleset will not merge without it. `checks` is `requiredChecksState` for the pull request; `titlePattern` the
 * pattern its title must match, or null. `stacked()` says why a stacked pull request may not merge yet (`stackHold` in
 * lib/plan.mjs), or null; it is asked last, since it reads GitHub. `setStatus(status)` and `merge()` write to GitHub.
 * Returns `{ merged, why }`.
 */
export function mergeIfApproved({ pr, checks, titlePattern = null, stacked = () => null, setStatus, merge }) {
  if (pr.isDraft) return { merged: false, why: 'It is a draft.' };
  if (!isApproved(pr)) return { merged: false, why: `The head commit ${pr.sha.slice(0, 7)} has no passing ${REVIEW_CONTEXT} verdict.` };
  if (checks.state !== 'green') return { merged: false, why: `Required checks are ${checks.state}${checks.failed.length ? `: ${checks.failed.join(', ')}` : checks.unknown ? ` (this machine's GitHub key cannot read them): ${checks.unknown.join(', ')}` : ''}.` };
  if (pr.mergeable !== 'MERGEABLE') return { merged: false, why: `GitHub says it is ${String(pr.mergeable).toLowerCase()}.` };
  if (titlePattern && !new RegExp(titlePattern).test(pr.title)) return { merged: false, why: `Its title does not match ${titlePattern}.` };
  // A pull request started on the branch of another in review never merges before it.
  const held = stacked();
  if (held) return { merged: false, why: held };
  // The reviewer's own verdict, not the engine's: the marker it wrote on this very commit says what the status says.
  if (pr.review?.state !== 'SUCCESS') setStatus(verdictStatus('approve'));
  merge();
  return { merged: true, statusSet: pr.review?.state !== 'SUCCESS' };
}
