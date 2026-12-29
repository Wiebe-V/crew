// Queueing a project's after-merge steps once `crew merge` has merged a pull request. The reads and writes are passed
// in, so the choices made here can be tested without GitHub.
import { CrewError } from './sh.mjs';
import { AFTER_MERGE_BROKEN, AFTER_MERGE_QUEUED, STATUS_DESCRIPTION_MAX, afterMergeResultStatus, fixMainKey, inertMarkers, marker, readMarkers, stripMarkers } from './model.mjs';
import { withKey } from './import.mjs';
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

// ---- the whole note of a broken branch -------------------------------------------------------------------------------
//
// The result of the steps is a commit status, which holds 140 characters: enough for the board, not for whoever has to
// mend the branch when two things failed. So a longer note goes in a comment on the playbook issue too, with a marker
// that names the commit, and the task to fix the branch is made from that.

const NOTE_HEADING = '**What the after-merge steps found broken';
const inStatus = (note) => afterMergeResultStatus(AFTER_MERGE_BROKEN, note).description;
const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
// The comment holds the note made inert and the status holds it as it was, so the two are compared without the
// zero-width spaces of `inertMarkers`.
const bare = (text) => text.replace(/\u200b/g, '');

/** The comment that holds the note of broken steps, or null when the status of the commit holds all of it. */
export function noteComment({ sha, note, at }) {
  const text = typeof note === 'string' ? note.trim() : '';
  if (inStatus(text) === `${AFTER_MERGE_BROKEN}: ${oneLine(text)}` || !text) return null;
  return `${NOTE_HEADING} at ${sha}:**\n\n${inertMarkers(text)}\n\n${marker('after-merge-note', { sha, at })}`;
}

/**
 * The whole note behind `note`, what the status of commit `sha` holds of it: `{ text, id }` from the newest comment
 * (`comments`, marked) that begins so, or null. The steps can have run more than once, with another result each time.
 * Only a status that was cut has such a comment: a shorter one can still begin like the note of an earlier run.
 */
export function wholeNote({ sha, note, comments = [] }) {
  const status = `${AFTER_MERGE_BROKEN}: ${note}`;
  if (status.length !== STATUS_DESCRIPTION_MAX || !status.endsWith('…')) return null;
  const beginning = bare(note.slice(0, -1));
  for (const c of [...comments].reverse()) {
    if (!readMarkers([c], 'after-merge-note').some((m) => m.sha === sha)) continue;
    const text = stripMarkers(c.body).replace(/^\*\*[^\n]*\*\*\s*/, '').trim();
    if (bare(oneLine(text)).startsWith(beginning)) return { text, id: c.id };
  }
  return null;
}

/** A longer note is linked to instead of copied into the brief, which then has its beginning. */
export const NOTE_IN_BRIEF_MAX = 3000;

/** How long the title of a fix task may get before the note in it is cut. */
const FIX_TITLE_MAX = 100;

/**
 * The task `crew fix-main` files when the after-merge steps found the branch broken: ready and priority, so it is the
 * one task that starts while the line is stopped. `note` is what the status of the commit holds and `whole` the whole note
 * where that was longer (`{ text, url }`, see above); `playbook` is the number of that issue. `since` is what `sinceGood` returns for the broken commit: the merges
 * from it back to the last good commit, one of which broke the branch. The body carries the commit in its hidden key,
 * which is how the planner and a second `crew fix-main` know a fix is open. The note is made inert there: an opening of
 * an HTML comment in it would hide everything up to the end of that key.
 */
export function fixMainTask({ base, sha, note, whole = null, playbook = null, since = { commits: [], good: null } }) {
  const short = sha.slice(0, 7);
  const what = String(note ?? '').trim() || 'the after-merge steps left no note';
  let title = `Fix ${base}, broken at ${short}: ${what}`;
  if (title.length > FIX_TITLE_MAX) title = `${title.slice(0, FIX_TITLE_MAX - 1)}…`;
  const indented = (text) => text.split(/\r?\n/).map((l) => `  ${l}`.trimEnd()).join('\n');
  const failed = whole
    ? `- What failed, as the after-merge agent recorded it. It may be more than one thing, and each has to pass again:\n\n${indented(whole.text.length > NOTE_IN_BRIEF_MAX ? `${whole.text.slice(0, NOTE_IN_BRIEF_MAX)}…` : whole.text)}\n${whole.text.length > NOTE_IN_BRIEF_MAX ? `\n  That is only its beginning. Read all of it first: ${whole.url}\n` : ''}`
    : `- What failed, as the after-merge agent recorded it: ${inertMarkers(what)}${what.endsWith('…') ? `\n  This is cut off, and there may be more. Look for the whole of it among the comments on the playbook${playbook ? ` (#${playbook})` : ''}.` : ''}`;
  const merges = since.commits.length
    ? since.commits.map((c) => `  - ${c.sha.slice(0, 7)} ${c.headline}`.trimEnd()).join('\n')
    : '  - (not in the history read; `git log` shows them)';
  const good = since.good ? `the last commit whose after-merge steps passed, ${since.good.slice(0, 7)}` : 'the last commit whose after-merge steps passed (further back than the history read)';
  const body = `## Goal

The \`${base}\` branch is broken: the after-merge steps of commit ${sha} found that what was merged does not pass them. Until a later commit passes its after-merge steps, the crew starts no task that is not marked priority, so this one comes first. Make \`${base}\` pass again.

## Context

${failed}
- The broken commit: ${sha}.
- The merges since ${good}, newest first. One of them, or two of them together, broke the branch:
${merges}
- The after-merge steps are in the playbook's "After a merge" section (\`crew playbook\`). Run what failed to see it for yourself.

## Scope

- Find the cause and fix it, on a branch from the newest \`${base}\`: it may have moved on since the commit above.
- Nothing else: other changes wait until the branch passes again.

## Acceptance criteria

- [ ] Every step that failed passes on this branch.
- [ ] The project's checks pass.
`;
  return { title, body: withKey(body, fixMainKey(sha)), labels: ['task', 'ready', 'priority'] };
}
