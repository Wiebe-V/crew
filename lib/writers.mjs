// Who may write to a project's repository. Whatever crew believes or hands to an agent as a task depends on it, so it is
// asked of GitHub person by person: what GitHub calls someone (a member of the organisation, a collaborator) does not
// say it, since both can be people who may only read. The answer is kept in the project's record on this machine for
// WRITERS_REUSE_MS, so a tick asks nothing when it knows everyone who wrote what it reads.
//
// Apps are nobody with access, except one: crew's own GitHub App, on the projects this machine's settings give it
// (`machine.app`). The engine's markers are written by it, so what it writes is believed without asking. On a project
// that moved from one App to another, what the former one recorded still counts when the settings name it (`former`):
// as records only, never as the App's own (`byApp`), so no review status and no verdict rests on it.
import { CrewError, sh } from './sh.mjs';
import { actorLogin, claimsAccess, isBelievedApp, isOwnApp, writtenOutside } from './model.mjs';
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
 * `mine(actor)` says whether that is crew's own App, `formerly(actor)` whether it is one the project had before, and
 * `outside(issue)` is `writtenOutside` with all of them. `app` (the App's slug), `former` (slugs), `now`, `record`,
 * `save` and `ask` are for tests.
 */
export function peopleOf(slug, { foreign = false, app = projectApp(slug)?.slug ?? null, former = projectApp(slug)?.former ?? [], now = Date.now(), record = readState, save = writeState, ask = (args) => sh('gh', args, { allowFail: true }) } = {}) {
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
    formerly: (actor) => isBelievedApp(actor, former),
    outside: (issue) => writtenOutside(issue, writes, [app, ...former]),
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
 * `byApp` on those crew's own App wrote. One by a former App counts as one by a person with write access does.
 */
export const markComments = (comments, people) =>
  (comments ?? []).map((c) => (people.mine(c.author) ? { ...c, canWrite: true, byApp: true } : { ...c, canWrite: people.formerly(c.author) || (claimsAccess(c) && people.writes(actorLogin(c.author))) }));

/** Several lists of comments of one repository, marked, for a command that read them by itself. */
export function markedLists(slug, lists) {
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
