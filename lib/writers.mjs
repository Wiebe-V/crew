// Who may write to a project's repository. Whatever crew believes or hands to an agent as a task depends on it, so it is
// asked of GitHub person by person: what GitHub calls someone (a member of the organisation, a collaborator) does not
// say it, since both can be people who may only read. The answer is kept in the project's record on this machine for
// WRITERS_REUSE_MS, so a tick asks nothing when it knows everyone who wrote what it reads.
//
// Apps are nobody with access, except one: crew's own GitHub App, on the projects this machine's settings give it
// (`machine.app`). The engine's markers are written by it, so what it writes is believed without asking.
import { CrewError, ghJson, sh } from './sh.mjs';
import { actorLogin, claimsAccess, isOwnApp, writtenOutside } from './model.mjs';
import { projectApp, readState, writeState } from './state.mjs';

/** How long an answer is used, a yes and a no alike: so long can access given or taken away go unnoticed. */
export const WRITERS_REUSE_MS = 30 * 60_000;

const keyFor = (login) => login.toLowerCase();

const permissionArgs = (slug, login) => ['api', `repos/${slug}/collaborators/${encodeURIComponent(login)}/permission`];

/**
 * Whether GitHub's answer to `permissionArgs` says this person may write. GitHub gives `maintain` as `write` and
 * `triage` as `read` here. An account it does not know (404) may not. Any other failure says nothing about the person,
 * and taking it for a no would drop every task on the board without a word, so it is an error.
 */
function mayWrite(slug, login, res) {
  if (res.code === 0) return ['admin', 'write'].includes(JSON.parse(res.out || 'null')?.permission);
  const why = (res.err || res.out || '').trim();
  if (/\(HTTP 404\)/.test(why)) return false;
  throw new CrewError(`GitHub did not say whether ${login} has write access to ${slug}, so crew cannot tell which tasks and comments to believe: ${why.split(/\r?\n/).pop() || 'no answer in time'}`);
}

/**
 * What is known of who may write to `slug`. `learn` (through a `reader` of lib/snapshot.mjs) or `learnSync` first, with
 * everyone who matters; then `writes(login)` answers without asking. The owner of the repository always may, which
 * costs nothing: on a project of one person GitHub is never asked. `foreign`: a repository this machine keeps no record
 * for and may not be allowed to ask about; nothing is kept, and whoever cannot be asked about may not write.
 * `mine(actor)` says whether that is crew's own App, and `outside(issue)` is `writtenOutside` with both. `app` (the
 * App's slug), `now`, `record`, `save` and `ask` are for tests.
 */
export function peopleOf(slug, { foreign = false, app = projectApp(slug)?.slug ?? null, now = Date.now(), record = readState, save = writeState, ask = (args) => sh('gh', args, { allowFail: true }) } = {}) {
  const owner = keyFor(slug.split('/')[0]);
  const fresh = (e) => {
    const age = now - Date.parse(e?.at);
    return age >= 0 && age < WRITERS_REUSE_MS;
  };
  const kept = () => {
    if (foreign) return [];
    try {
      return Object.entries(record(slug).writers ?? {}).filter(([, e]) => fresh(e));
    } catch (e) {
      // A broken record is reported by the commands that need it; people are then asked about anew.
      if (!(e instanceof CrewError)) throw e;
      return [];
    }
  };
  const known = new Map(kept());
  const writes = (login) => Boolean(login) && (keyFor(login) === owner || known.get(keyFor(login))?.write === true);
  const unknown = (logins) => [...new Map(logins.filter((l) => l && keyFor(l) !== owner && !known.has(keyFor(l))).map((l) => [keyFor(l), l])).values()];
  const answer = (login, res) => {
    let write = false;
    try {
      write = mayWrite(slug, login, res);
    } catch (e) {
      if (!foreign || !(e instanceof CrewError)) throw e;
    }
    known.set(keyFor(login), { write, at: new Date(now).toISOString() });
  };
  const keep = () => {
    if (foreign) return;
    try {
      // Over what another command may have learned meanwhile; what is too old to use goes.
      save(slug, { writers: Object.fromEntries([...kept(), ...known]) });
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
    }
  };
  // Questions under way, so that reads made side by side do not ask about the same person twice.
  const asking = new Map();
  return {
    writes,
    mine: (actor) => isOwnApp(actor, app),
    outside: (issue) => writtenOutside(issue, writes, app),
    async learn(r, logins) {
      const todo = unknown(logins);
      if (!todo.length) return;
      const askOne = async (login) => answer(login, await r.raw(permissionArgs(slug, login), { allowFail: true }));
      await Promise.all(
        todo.map((login) => {
          const key = keyFor(login);
          if (!asking.has(key)) asking.set(key, askOne(login).finally(() => asking.delete(key)));
          return asking.get(key);
        }),
      );
      keep();
    },
    learnSync(logins) {
      const todo = unknown(logins);
      if (!todo.length) return;
      for (const login of todo) answer(login, ask(permissionArgs(slug, login)));
      keep();
    },
  };
}

/** The people whose write access decides whether an issue's text counts: who opened it, and who edited it last. */
export const authorsOf = (issue) => [actorLogin(issue.author), actorLogin(issue.editor)].filter(Boolean);

/** The people whose write access decides whether comments count. A stranger's comment never does, so nobody is asked about. */
export const commentersOf = (comments) => (comments ?? []).filter(claimsAccess).map((c) => actorLogin(c.author)).filter(Boolean);

/**
 * Comments with whether their author may write (`canWrite`), which is what `trusted` in lib/model.mjs goes by, and
 * `byApp` on those crew's own App wrote.
 */
export const markComments = (comments, people) =>
  (comments ?? []).map((c) => (people.mine(c.author) ? { ...c, canWrite: true, byApp: true } : { ...c, canWrite: claimsAccess(c) && people.writes(actorLogin(c.author)) }));

// ---- comments read by `gh` --------------------------------------------------------------------------------------
//
// `gh ... --json comments` gives a comment's author by name only, not whether it is a person or an app. A person could
// register the name of crew's App, so for a comment under that name GitHub is asked, by the comment's id, what its
// author is. Until it said so, the comment is not the App's.

/** The ids of the comments under the App's name of which it is not known whether an app wrote them. */
export const unknownAuthors = (comments, app) =>
  app ? (comments ?? []).filter((c) => !c.author?.__typename && c.author?.login?.toLowerCase() === app.toLowerCase() && /^[A-Za-z0-9_=-]+$/.test(c.id ?? '')).map((c) => c.id) : [];

/** The GraphQL fields that ask who wrote these comments, a hundred ids at a time, for `authorsById`. */
export function authorFields(ids) {
  const fields = [];
  for (let i = 0; i < ids.length; i += 100) fields.push(`by${i}: nodes(ids: ${JSON.stringify(ids.slice(i, i + 100))}) { ... on IssueComment { id author { __typename login } } }`);
  return fields.join(' ');
}

/** What `authorFields` was answered: a Map from a comment's id to its author. A comment deleted meanwhile is not in it. */
export const authorsById = (data) =>
  new Map(Object.entries(data ?? {}).filter(([k]) => /^by\d+$/.test(k)).flatMap(([, nodes]) => nodes ?? []).filter((n) => n?.id).map((n) => [n.id, n.author]));

/** The comments with the authors GitHub named (`authorsById`). */
export const withAuthors = (comments, authors) => (comments ?? []).map((c) => (authors.has(c.id) ? { ...c, author: authors.get(c.id) } : c));

/** Several lists of comments of one repository, marked, for a command that read them by itself. */
export function markedLists(slug, lists) {
  const ids = unknownAuthors(lists.flat(), projectApp(slug)?.slug);
  if (ids.length) {
    const [owner, name] = slug.split('/');
    const query = `query CommentAuthors($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } ${authorFields(ids)} }`;
    const authors = authorsById(ghJson(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`])?.data);
    lists = lists.map((l) => withAuthors(l, authors));
  }
  const people = peopleOf(slug);
  people.learnSync(lists.flatMap(commentersOf));
  return lists.map((l) => markComments(l, people));
}

/** An issue read with its author, last editor and comments: the comments marked, and `stranger` as `writtenOutside`. */
export function markedIssue(slug, issue, opts = {}) {
  const people = peopleOf(slug, opts);
  people.learnSync([...authorsOf(issue), ...commentersOf(issue.comments)]);
  return { ...issue, comments: markComments(issue.comments, people), stranger: people.outside(issue) };
}
