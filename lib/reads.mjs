// What crew reads of a repository's issues, and from where, so that it costs GitHub's hourly limits little: over REST
// with conditional requests (lib/conditional.mjs), which cost nothing while nothing changed, and over GraphQL only what
// REST does not have: who edited a text last. Each function is a generator over an `asker`, for `walk` or `walkAsync`.
import { createHash } from 'node:crypto';
import { CrewError } from './sh.mjs';
import { ReadError, isMissing } from './conditional.mjs';
import { actorLogin } from './model.mjs';
import * as shape from './shapes.mjs';

const PAGE = 100;

/**
 * Every open issue and pull request, newest first. A list longer than a page is read page by page, and an issue closed
 * or opened between two of them shifts the rest, so that one could be missing from both. So a list of several pages
 * counts only when two reads in a row name the same issues in the same places; the last read of an earlier command is
 * one of the two, which makes a quiet board one read.
 */
export function* openRows(io, slug) {
  const page = (k) => `repos/${slug}/issues?state=open&sort=created&direction=desc&per_page=${PAGE}&page=${k}`;
  let last = io.book('open-list') ?? { places: null, pages: 1 };
  let pages = [];
  for (let tries = 0; tries < 4; tries += 1) {
    pages = yield io.all([...Array(last.pages).keys()], function* (k) {
      return yield io.ask(page(k + 1), { pick: shape.issues });
    });
    const short = pages.findIndex((p) => p.length < PAGE);
    if (short >= 0) pages = pages.slice(0, short + 1);
    while (pages.at(-1).length === PAGE) pages.push(yield io.ask(page(pages.length + 1), { pick: shape.issues }));
    const places = createHash('sha256').update(JSON.stringify(pages.map((p) => p.map((r) => r.number)))).digest('hex');
    const settled = pages.length === 1 || places === last.places;
    last = { places, pages: pages.length };
    if (settled) break;
  }
  io.keep('open-list', last);
  return [...new Map(pages.flat().map((r) => [r.number, r])).values()];
}

/** An issue or pull request by number, or null when there is none this login may see. */
export function* oneRow(io, slug, n) {
  try {
    return yield io.ask(`repos/${slug}/issues/${n}`, { pick: shape.issue });
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

const commentsPage = (slug, n, k) => `repos/${slug}/issues/${n}/comments?per_page=${PAGE}&page=${k}`;

/** Every comment on an issue or pull request, oldest first. */
export function* commentsOn(io, slug, n) {
  const all = [];
  for (let k = 1; ; k += 1) {
    const page = yield io.ask(commentsPage(slug, n, k), { pick: shape.comments });
    all.push(...page);
    if (page.length < PAGE) return all;
  }
}

/** The comments of the whole repository that changed last. */
export const commentChanges = (slug) => `repos/${slug}/issues/comments?sort=updated&direction=desc&per_page=${PAGE}`;

/**
 * The comments of many issues and pull requests, for the board: a Map by number. `wants` are `{ number, updatedAt,
 * count }` as GitHub has just listed them, with `newest: true` where only the newest hundred or so matter.
 *
 * Asking after each issue's comments every time would be a request for each. Two answers just read say which of them
 * can have changed. A comment added or deleted changes its issue's `updatedAt` and count, which are in the list. A
 * comment edited changes neither (tried on GitHub), but it moves to the front of the repository's own list of comments
 * by when they last changed. So kept comments stand when both agree with them; that list holds a hundred, so it must
 * also reach back to before they were read (`mark`: the newest change in it at that time). Any other issue is asked about.
 *
 * `onChanges` is given that list: a comment that came after it may be missing from what this returns, and none in it is.
 */
export function* commentsFor(io, slug, wants, { onChanges = () => {} } = {}) {
  const out = new Map(wants.filter((w) => !w.count).map((w) => [w.number, []]));
  const left = wants.filter((w) => w.count);
  if (!left.length) return out;
  const changes = yield io.ask(commentChanges(slug), { pick: shape.feed });
  onChanges(changes);
  const mark = changes[0]?.updatedAt ?? '';
  const oldest = changes.length < PAGE ? '' : changes.at(-1).updatedAt;
  const before = io.book('comments') ?? {};
  const book = {};
  const stands = (w, was) => {
    if (was?.updatedAt !== w.updatedAt || was.count !== w.count || (oldest && !(oldest < was.mark))) return null;
    const pages = was.pages.map((k) => io.kept(commentsPage(slug, w.number, k), { pick: shape.comments }));
    if (pages.some((p) => !p)) return null;
    const list = pages.flat();
    const byId = new Map(list.map((c) => [c.id, c]));
    const seen = (c) => byId.get(c.id)?.updatedAt === c.updatedAt && byId.get(c.id).body === c.body;
    return complete(w, was.pages, list) && changes.filter((c) => c.issue === w.number).every((c) => seen(c) || (was.pages[0] > 1 && !byId.has(c.id))) ? list : null;
  };
  const complete = (w, pages, list) => list.length === w.count - PAGE * (pages[0] - 1);
  yield io.all(left, function* (w) {
    const kept = stands(w, before[w.number]);
    if (kept) {
      out.set(w.number, kept);
      book[w.number] = before[w.number];
      return;
    }
    const lastPage = Math.ceil(w.count / PAGE);
    const pages = [];
    const list = [];
    for (let k = w.newest ? Math.max(1, lastPage - 1) : 1; ; k += 1) {
      const page = yield io.ask(commentsPage(slug, w.number, k), { pick: shape.comments });
      pages.push(k);
      list.push(...page);
      if (k >= lastPage && page.length < PAGE) break;
    }
    out.set(w.number, list);
    // Not as many as the list just said: one of the two answers is behind. Used now, and asked for again the next time.
    if (complete(w, pages, list)) book[w.number] = { updatedAt: w.updatedAt, count: w.count, mark, pages };
  });
  io.keep('comments', book);
  return out;
}

/**
 * Whether the commit `head` contains `commit`, or null when GitHub does not say. Asked once for each two commits: a
 * commit names all that came before it, so the answer about these two never changes, and a new head is a new question.
 */
export function* holdsCommit(io, slug, commit, head) {
  if (!commit || !head) return null;
  const name = `holds ${commit}...${head}`;
  const known = io.book(name);
  if (known !== null) return known;
  let behind;
  try {
    behind = (yield io.ask(`repos/${slug}/compare/${commit}...${head}?per_page=1`, { jq: '{behind_by}' }))?.behind_by;
  } catch (e) {
    if (e instanceof ReadError) return null;
    throw e;
  }
  if (!Number.isInteger(behind)) return null;
  io.keep(name, behind === 0);
  return behind === 0;
}

/**
 * The names of the checks GitHub wants before a merge into `branch`: from its rulesets, and from its branch protection.
 * What this login may not see counts as none.
 */
export function* ruledChecks(io, slug, branch) {
  const read = function* ([path, jq]) {
    try {
      return (yield io.ask(`repos/${slug}/${path}`, { jq })) ?? [];
    } catch (e) {
      if (isMissing(e)) return [];
      throw e;
    }
  };
  const lists = yield io.all(
    [
      [`rules/branches/${branch}?per_page=100`, '[.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context]'],
      [`branches/${branch}`, '[.protection.required_status_checks.contexts[]?]'],
    ],
    read,
  );
  return [...new Set(lists.flat())];
}

const hash = (text) => createHash('sha256').update(text ?? '').digest('hex').slice(0, 32);
const EDITOR = 'body lastEditedAt editor { __typename login }';

/** Who edited these rows last as far as that is kept: people whose write access `withEditors` needs to know. */
export const editorLogins = (io, rows) => {
  const book = io.book('editors') ?? {};
  return rows.map((row) => actorLogin(book[row.number]?.editor)).filter(Boolean);
};

/**
 * The rows with who edited each text last (`editor`, `lastEditedAt`), which decides with its author whether it counts
 * (`writtenOutside` in lib/model.mjs, given as `outside`: `peopleOf` in lib/writers.mjs, which must already know every
 * author). Not asked for an issue whose
 * author may not write: it never counts, whoever edited it.
 *
 * Only GraphQL knows, so it is asked once for each text and kept with a hash of it. An answer that the text is the
 * project's own holds while the text is the same. An answer that a stranger edited it last holds only until anything
 * about the issue changes, since someone may have written it anew. The text is taken from the same answer as its editor:
 * one read a moment earlier may be another's.
 */
export function* withEditors(io, slug, outside, rows) {
  const book = io.book('editors') ?? {};
  const known = (row) => {
    const e = book[row.number];
    if (e?.hash !== hash(row.body)) return null;
    return e.updatedAt === row.updatedAt || !outside({ ...row, ...e }) ? e : null;
  };
  const todo = rows.filter((row) => !outside({ author: row.author }) && !known(row));
  const fresh = new Map();
  if (todo.length) {
    const [owner, name] = slug.split('/');
    const chunks = [];
    for (let i = 0; i < todo.length; i += PAGE) chunks.push(todo.slice(i, i + PAGE));
    yield io.all(chunks, function* (chunk) {
      const fields = chunk.map((r) => `i${r.number}: issueOrPullRequest(number: ${r.number}) { ... on Issue { ${EDITOR} } ... on PullRequest { ${EDITOR} } }`).join(' ');
      const data = yield io.graphql(['api', 'graphql', '-f', `query=query TextEditors($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`, '-f', `owner=${owner}`, '-f', `name=${name}`]);
      for (const r of chunk) {
        const e = data?.repository?.[`i${r.number}`];
        // Not taken for "nobody": a stranger's words would then pass for the project's.
        if (!e) throw new CrewError(`GitHub did not say who edited #${r.number} of ${slug} last, so crew cannot tell whether to believe it. Run the command again.`);
        fresh.set(r.number, { hash: hash(e.body), updatedAt: r.updatedAt, editor: e.editor ?? null, lastEditedAt: e.lastEditedAt ?? null, body: e.body ?? '' });
      }
    });
    // Over what another command may have learned meanwhile.
    io.keep('editors', { ...(io.book('editors') ?? {}), ...Object.fromEntries([...fresh].map(([n, { body, ...e }]) => [n, e])) });
  }
  return rows.map((row) => {
    const e = fresh.get(row.number) ?? known(row);
    return e ? { ...row, editor: e.editor, lastEditedAt: e.lastEditedAt, ...(fresh.has(row.number) ? { body: e.body } : {}) } : row;
  });
}

/** The repository itself: its default branch and whether it is public. */
export function* repositoryFacts(io, slug) {
  return yield io.ask(`repos/${slug}`, { pick: shape.repository });
}

/**
 * A file as it is on a branch (the default branch when `branch` is null), with the commit it was read at: `{ branch, sha,
 * text }`. The file is read at that commit, so the two belong together. `text` is null when the branch does not have the
 * file; everything but `branch` is null when the branch does not exist (an empty repository has none yet).
 */
export function* branchFile(io, slug, path, branch = null) {
  const name = branch ?? (yield* repositoryFacts(io, slug)).defaultBranch ?? null;
  // Not a refusal (403): that says nothing about the branch, and the project would run on the defaults.
  const none = (e) => [404, 409, 422].includes(e.status);
  let sha;
  try {
    sha = yield io.ask(`repos/${slug}/git/ref/heads/${name}`, { pick: shape.commitSha });
  } catch (e) {
    if (none(e)) return { branch, sha: null, text: null };
    throw e;
  }
  try {
    return { branch: name, sha, text: yield io.ask(`repos/${slug}/contents/${path}?ref=${sha}`, { pick: shape.fileText }) };
  } catch (e) {
    if (e.status === 404) return { branch: name, sha, text: null };
    throw e;
  }
}
