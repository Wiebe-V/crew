// Whether a branch is out of date with the base branch in a way that matters to a review: the base branch has since
// changed files the branch changes too. A branch that is only behind on other files is not: what a reviewer reads is
// what will land. Read from GitHub for the planner (`crew next`), and with git in the worker's checkout for `crew submit`.
// Any conflict in a file's content is among these, since it takes a change to that file on both sides.
import { sh } from './sh.mjs';

/** The files in both lists, sorted, each once. */
export const sharedFiles = (a, b) => {
  const other = new Set(b);
  return [...new Set(a)].filter((f) => other.has(f)).sort();
};

// Of a comparison only this is kept: a large one carries the text of every change. A renamed file counts under both names.
const COMPARED = '{ahead_by, files: [.files[]? | .filename, (.previous_filename // empty)]}';

/**
 * The files that both the pull request with head `sha` and the base branch changed since they parted, read from GitHub
 * through `q` (`askerAsync` in lib/conditional.mjs). `on` is the head of the pull request it is stacked on while that one is
 * open: the files that one changes are not this one's own. One request when the branch is not behind at all, else one or
 * two more. GitHub names at most 300 files of a comparison; what is beyond them is not seen here, only by `crew submit`.
 */
export async function readOutdated(q, slug, base, sha, on = null) {
  const compare = (from, to) => q.ask(`repos/${slug}/compare/${from}...${to}?per_page=1`, { jq: COMPARED });
  const theirs = await compare(sha, base);
  if (!theirs.ahead_by || !theirs.files.length) return [];
  const [ours, own] = await Promise.all([compare(base, sha), on ? compare(on, sha) : null]);
  const shared = sharedFiles(ours.files, theirs.files);
  return own ? sharedFiles(shared, own.files) : shared;
}

/** Whether the base branch has commits that the commit `sha` does not hold. */
export const isBehind = async (q, slug, base, sha) => (await q.ask(`repos/${slug}/compare/${sha}...${base}?per_page=1`, { jq: COMPARED })).ahead_by > 0;

/**
 * The same for the commit checked out in `cwd`, read with git: `base` is the base branch as just fetched
 * (`origin/main`), `on` the branch it is stacked on, or null.
 */
export function outdatedHere(cwd, base, on = null) {
  const changed = (from, to) => sh('git', ['diff', '--name-only', '--no-renames', '-z', `${from}...${to}`], { cwd }).out.split('\0').filter(Boolean);
  const shared = sharedFiles(changed(base, 'HEAD'), changed('HEAD', base));
  return on && shared.length ? sharedFiles(shared, changed(on, 'HEAD')) : shared;
}

/** Some file names for a message: the first few, and how many more there are. */
export const someFiles = (files, max = 5) => `${files.slice(0, max).join(', ')}${files.length > max ? ` and ${files.length - max} more` : ''}`;
