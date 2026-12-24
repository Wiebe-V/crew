// Whether an agent on another machine handed in. One on this machine leaves a wake when it does (`handedIn` in
// bin/crew.mjs); one elsewhere cannot, so between two looks `crew run` asks GitHub (`crew run-ask`, started by
// lib/stay.mjs), while the last plan had agents elsewhere (`agentsAway` in lib/plan.mjs). Only a hand-in leads to a look.
//
// The question is one request: the open issues and pull requests that changed last. Only when those are not as they were
// does a second say which comments are new. Both are conditional (lib/conditional.mjs), so an answer that is as it was
// costs nothing of the hourly limit.
//
// What is new is told from what the last plan saw, not from times, since two things can happen in one second:
//   prs       the numbers of the open pull requests
//   comment   up to which id it had read the comments: GitHub counts them up
//   late      the tasks it still saw in progress with a hand-in already there: an agent writes that first and sets the label
//             after it, and a look between the two can do nothing yet. Such a task is handed in once the label is gone
//   board     a hash of what changed last, by which a quiet board is known; null when it must not pass for one
// What a plan cannot have seen for sure is left out, so a doubt costs one look too many and never a hand-in missed. Each is
// reported once: the look it leads to sees it whole. A label that never comes leads to no look at all.
import { createHash } from 'node:crypto';
import { SIGN_LABEL, actorLogin, readMarkers } from './model.mjs';
import { commentChanges } from './reads.mjs';
import * as shape from './shapes.mjs';
import { commentersOf, markComments } from './writers.mjs';

/** The markers an agent hands in with. A new pull request has none: it is a hand-in itself. */
export const HAND_INS = ['handed-in', 'verdict', 'report', 'round-done'];

/** How many of the rows that changed last are compared: fewer than a page, so that both lists they come from hold them. */
const COMPARED = 50;

const isHandIn = (c) => HAND_INS.some((kind) => c.body.includes(`crew:${kind}`));
const inProgress = (row) => row.labels.some((l) => (l.name ?? l) === 'in-progress');

/**
 * A hash of the open rows that changed last, from any list that holds those. Their labels are in it, since one can be set
 * in the second in which the row changed before. The engine's sign of life is left out: a look
 * overwrites it, and would make every board look changed.
 */
export function boardMark(rows) {
  const last = rows
    .filter((r) => !r.labels.some((l) => l.name === SIGN_LABEL))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.number - a.number)
    .slice(0, COMPARED);
  return createHash('sha256').update(JSON.stringify(last.map((r) => [r.number, r.updatedAt, r.commentCount, r.labels.map((l) => l.name).sort()]))).digest('hex').slice(0, 16);
}

/** The highest id among comments, at least `least`. */
const lastComment = (comments, least = 0) => comments.reduce((max, c) => Math.max(max, c.id), least);

/**
 * What a look saw, from what it read, in this order: `rows`, every open issue and pull request; `changes`, the newest comments
 * of the repository; `comments`, by number those of each issue and pull request it reads, marked (`markComments`). `issues` and
 * `prs` are the same as the plan takes them.
 */
export function seenBy({ rows, changes, comments, issues, prs }) {
  // Written after the rows were read, on one that had no comments then: the plan does not have it.
  const unread = changes.filter((c) => isHandIn(c) && comments.has(c.issue) && !comments.get(c.issue).some((x) => x.id === c.id));
  const newest = (n, kinds, counts = () => true) => lastComment((comments.get(n) ?? []).filter((c) => kinds.some((kind) => readMarkers([c], kind).some(counts))));
  const late = issues.filter((i) => {
    if (i.kind !== 'task' || !inProgress(i)) return false;
    const handedIn = Math.max(newest(i.number, ['report']), ...prs.filter((p) => p.issue === i.number).map((p) => newest(p.number, ['handed-in'])));
    // One from before its agent was asked for more is not about this work.
    return handedIn > newest(i.number, ['run'], (r) => r.role !== 'reviewer');
  });
  return {
    prs: prs.map((p) => p.number),
    comment: unread.length ? Math.min(...unread.map((c) => c.id)) - 1 : lastComment(changes),
    late: late.map((i) => i.number),
    board: unread.length ? null : boardMark(rows),
  };
}

/** What was seen, as it was passed on. Whatever is missing or not understood counts as not seen. */
function seenOf(given) {
  const { prs, comment, late, board } = given ?? {};
  const numbers = (list) => (Array.isArray(list) ? list.filter(Number.isInteger) : []);
  return { prs: numbers(prs), late: numbers(late), comment: Number.isInteger(comment) ? comment : 0, board: typeof board === 'string' ? board : null };
}

/**
 * What was handed in since `given` was seen: `{ seen, handIns }`, with what is seen by now and `[{ number, what }]`. By
 * `people` (`peopleOf` in lib/writers.mjs) it is told who may write here: what anyone else wrote is no hand-in, or a
 * stranger could keep the program busy. A generator over an `asker`, for `walk`.
 */
export function* handInsSince(io, slug, given, people) {
  const seen = seenOf(given);
  const rows = yield io.ask(`repos/${slug}/issues?state=open&sort=updated&direction=desc&per_page=100`, { pick: shape.changedLast });
  const board = boardMark(rows);
  if (board === seen.board) return { seen, handIns: [] };

  const comments = yield io.ask(commentChanges(slug), { pick: shape.feed });
  const pulls = rows.filter((r) => r.isPr && !seen.prs.includes(r.number));
  const said = comments.filter((c) => c.id > seen.comment && isHandIn(c));
  const complete = rows.filter((r) => seen.late.includes(r.number) && !inProgress(r)).map((r) => r.number);
  people.learnSync([...pulls.map((p) => actorLogin(p.author)).filter(Boolean), ...commentersOf(said)]);
  return {
    seen: { prs: [...seen.prs, ...pulls.map((p) => p.number)], comment: lastComment(comments, seen.comment), late: seen.late.filter((n) => !complete.includes(n)), board },
    handIns: [
      ...pulls.filter((p) => !people.outside(p)).map((p) => ({ number: p.number, what: 'pull request' })),
      ...complete.map((number) => ({ number, what: 'work' })),
      ...markComments(said, people).flatMap((c) => HAND_INS.filter((kind) => readMarkers([c], kind).length).map((what) => ({ number: c.issue, what }))),
    ],
  };
}
