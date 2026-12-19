// Queueing a project's after-merge steps once `crew merge` has merged a pull request. The reads and writes are passed
// in, so the choices made here can be tested without GitHub.
import { CrewError } from './sh.mjs';
import { AFTER_MERGE_QUEUED } from './model.mjs';
import { pause } from './setup.mjs';

/** How often, and how far apart, the merge commit is asked for before the head of the base branch is used instead. */
export const MERGE_COMMIT_TRIES = 5;
export const MERGE_COMMIT_STEP_MS = 2000;

/**
 * Queues the after-merge steps of a merge that just happened.
 *   steps       whether the playbook has after-merge steps
 *   readCommit  returns the merge commit's sha, or null while GitHub has not filled it in yet
 *   readHead    returns the sha at the head of the base branch
 *   queue(sha)  marks that commit's steps as queued
 *
 * Straight after a merge GitHub sometimes reports no merge commit yet. It is asked again a few times; if it still has
 * none, the steps go on the head of the base branch, which is that merge or a later one whose steps cover it.
 *
 * Returns `{ commit, afterMerge, queuedOn }`. `afterMerge` is null when the playbook has no steps, `queued` when they
 * were queued (on `queuedOn`), and `not queued: <why>` when they should have been and could not be. A merge that
 * already happened must say that, not fail: the caller prints it, and the planner picks up the miss on a later tick.
 */
export function queueAfterMerge({ steps, readCommit, readHead, queue, tries = MERGE_COMMIT_TRIES, stepMs = MERGE_COMMIT_STEP_MS, sleep = pause }) {
  let commit = null;
  let readError = null;
  for (let i = 0; i < tries && !commit; i += 1) {
    if (i) sleep(stepMs);
    try {
      commit = readCommit() ?? null;
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      readError = e;
    }
  }
  if (!steps) return { commit, afterMerge: null, queuedOn: null };

  let target = commit;
  if (!target) {
    try {
      target = readHead() ?? null;
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      const why = readError ? ` (${reasonOf(readError)})` : '';
      return { commit, afterMerge: `not queued: GitHub reported no merge commit after ${tries} tries${why}, and the head of the base branch could not be read: ${reasonOf(e)}`, queuedOn: null };
    }
    if (!target) return { commit, afterMerge: `not queued: GitHub reported no merge commit after ${tries} tries, and no head of the base branch`, queuedOn: null };
  }
  try {
    queue(target);
  } catch (e) {
    if (!(e instanceof CrewError)) throw e;
    return { commit, afterMerge: `not queued: marking ${target.slice(0, 7)} failed: ${reasonOf(e)}`, queuedOn: null };
  }
  return { commit, afterMerge: AFTER_MERGE_QUEUED, queuedOn: target };
}

// A CrewError from gh starts with the command it ran; its last line says what went wrong.
const reasonOf = (e) => String(e?.message ?? e).split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? 'unknown error';
