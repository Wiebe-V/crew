// Reading GitHub's REST API without paying for what has not changed. Every read asks GitHub. It sends along the tag of
// the answer it got the last time (`If-None-Match`), and GitHub then either gives the new answer or says "304, not
// modified", which does not count against the hourly limit. Only that word of GitHub's lets the earlier answer stand;
// nothing here is used because it is recent. The answers are kept in this machine's folder (lib/state.mjs).
//
// A tag is good only for the token it was given to. The login's stays the same; crew's own GitHub App signs in anew for each
// command (lib/identity.mjs), so its reads may come back in full each time, out of the App's own limit. What is read is the
// same either way.
import { CrewError, isConnectionFailure, sh } from './sh.mjs';
import { splitAnswer } from './limits.mjs';
import { FORM } from './shapes.mjs';
import { readAnswer, saveAnswer, touchAnswer } from './state.mjs';

/** A read GitHub answered with an error, or not at all: `status` is GitHub's, null without an answer. */
export class ReadError extends CrewError {
  constructor(path, status, why) {
    super(`gh api ${path}\n${why || 'no answer in time'}`);
    this.status = status;
    this.connection = status === null;
  }
}

/** Whether GitHub answered that there is no such thing, or that this login may not see it. */
export const isMissing = (e) => e instanceof ReadError && [403, 404, 410, 451].includes(e.status);

const asIs = (x) => x;

/** The name an answer is kept under: its form (lib/shapes.mjs), what is made of it, and what was asked. */
const keyOf = (path, pick, jq) => [FORM, pick.name, path, ...(jq ? [jq] : [])].join(' ');

/**
 * What to run for a read of `path`, with the tag of the answer kept from before. `jq`: a filter `gh` applies to the answer.
 * `once`: it will not be asked again, so nothing is kept of it.
 */
function question(slug, path, pick, jq, once) {
  const key = keyOf(path, pick, jq);
  const kept = once ? null : readAnswer(slug, key);
  return { key, kept, once, args: ['api', '-i', path, ...(kept ? ['-H', `If-None-Match: ${kept.tag}`] : []), ...(jq ? ['--jq', jq] : [])] };
}

/** The value of an answer: GitHub's new one, made smaller by `pick` before it is kept, or the kept one on a 304. */
function valueOf(slug, path, { key, kept, once }, pick, { out, err }, seen) {
  const { status, headers, body } = splitAnswer(out);
  if (status !== null) seen?.(headers);
  if (status === 304 && kept) {
    touchAnswer(slug, key);
    return kept.value;
  }
  if (status !== 200) throw new ReadError(path, status, isConnectionFailure(err) || !err ? err.trim() : err.trim().split(/\r?\n/).slice(0, 3).join('\n'));
  const value = pick(JSON.parse(body || 'null'));
  if (headers.etag && !once) saveAnswer(slug, key, { tag: headers.etag, value });
  return value;
}

/**
 * The reads of one repository, blocking or not, behind the same three functions, so that what is read in what order is
 * written once (`walk`, `walkAsync`):
 *   ask(path, { pick, jq })   a REST read, as above; throws a ReadError when GitHub gives no such thing. `seen(headers)` is
 *                             told what came with the answer, `once: true` keeps nothing of it
 *   graphql(args)             the `data` of a GraphQL read, also when a part of it does not exist; null without any
 *   all(list, fn)             `fn`, a generator, for each of the list; at the same time where that can be
 *   kept(path, { pick })      the answer kept from before, without asking: only for what another answer vouches for
 *   book(name), keep(name, value)   what crew worked out from answers and uses again (lib/reads.mjs says when)
 */
const onDisk = (slug) => ({
  kept: (path, { pick = asIs } = {}) => readAnswer(slug, keyOf(path, pick))?.value ?? null,
  book: (name) => readAnswer(slug, `${FORM} book ${name}`)?.value ?? null,
  keep: (name, value) => saveAnswer(slug, `${FORM} book ${name}`, { value }),
});
export const asker = (slug, run = (args) => sh('gh', args, { allowFail: true })) => ({
  ...onDisk(slug),
  ask(path, { pick = asIs, jq = null, seen, once = false } = {}) {
    const q = question(slug, path, pick, jq, once);
    return valueOf(slug, path, q, pick, run(q.args), seen);
  },
  graphql: (args) => dataOf(run(args)),
  all: (list, fn) => list.map((x) => walk(fn(x))),
});

/** `asker` without blocking, through `raw(args, { allowFail })` (`reader` in lib/snapshot.mjs). */
export const askerAsync = (slug, raw) => ({
  ...onDisk(slug),
  async ask(path, { pick = asIs, jq = null, seen, once = false } = {}) {
    const q = question(slug, path, pick, jq, once);
    return valueOf(slug, path, q, pick, await raw(q.args, { allowFail: true }), seen);
  },
  graphql: async (args) => dataOf(await raw(args, { allowFail: true })),
  all: (list, fn) => Promise.all(list.map((x) => walkAsync(fn(x)))),
});

// Something that does not exist makes gh exit non-zero but still print the rest.
function dataOf({ out }) {
  try {
    return JSON.parse(out)?.data ?? null;
  } catch {
    return null;
  }
}

/** Runs a generator that yields what the functions of `asker` return, and gives its result. */
export function walk(steps) {
  let s = steps.next();
  while (!s.done) s = steps.next(s.value);
  return s.value;
}

/** The same for the functions of `askerAsync`: waits for each promise yielded. */
export async function walkAsync(steps) {
  let s = steps.next();
  while (!s.done) {
    let value;
    try {
      value = await s.value;
    } catch (e) {
      s = steps.throw(e);
      continue;
    }
    s = steps.next(value);
  }
  return s.value;
}
