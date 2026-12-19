// Removing the worktrees of finished work. Every worker and reviewer gets its own worktree, nothing else removes
// them, and on a project with a real install each one is hundreds of megabytes.
//
// Deleting is the dangerous part. On Windows `node_modules` holds junctions that point outside the worktree, and
// `git worktree remove --force` has followed one and deleted what it pointed to. So removal here is done by hand,
// one entry at a time, and a link of any kind is removed as a link and never descended into.
import { chmodSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { join, parse, resolve, sep } from 'node:path';
import { CrewError } from './sh.mjs';

/** True when the path lies under a `.t3/worktrees/` folder, which is where T3 Code puts the worktrees it makes. */
export const isT3Worktree = (path) => `${String(path).replace(/\\/g, '/').toLowerCase()}/`.includes('/.t3/worktrees/');

/** Parses `git worktree list --porcelain`. The first entry is always the main checkout. */
export function parseWorktrees(text) {
  const trees = [];
  for (const block of text.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n').filter(Boolean);
    if (!lines.length || !lines[0].startsWith('worktree ')) continue;
    const t = { path: lines[0].slice('worktree '.length), head: null, branch: null, bare: false, locked: false, prunable: false };
    for (const l of lines.slice(1)) {
      if (l.startsWith('HEAD ')) t.head = l.slice(5);
      else if (l.startsWith('branch ')) t.branch = l.slice(7).replace(/^refs\/heads\//, '');
      else if (l === 'bare') t.bare = true;
      else if (l === 'locked' || l.startsWith('locked ')) t.locked = true;
      else if (l === 'prunable' || l.startsWith('prunable ')) t.prunable = true;
    }
    t.main = trees.length === 0;
    trees.push(t);
  }
  return trees;
}

/**
 * Decides, for each worktree, whether it may be removed, and why either way. Pure: every fact comes in the
 * description. A tree is removed only when all of these hold: it is not the main checkout (nor the one this runs
 * in), it lies under `.t3/worktrees/`, it has nothing modified or untracked, it is older than the minimum age, and
 * its work is finished: its HEAD is in the base branch, or every pull request GitHub ties to its HEAD is closed.
 *
 * A description: { path, branch, head, main, current, locked, prunable, error, dirty, createdMs, inBase, prs }.
 * `prs` is a list of { number, state: 'open'|'closed', merged }, or undefined when not looked up yet. Asking GitHub
 * is the slow part, so a tree whose answer depends on it comes back with `needsPullRequests: true`; the caller looks
 * them up and decides again.
 */
export function decide(trees, { minAgeMinutes, now, base = 'main' }) {
  return trees.map((t) => ({ path: t.path, branch: t.branch ?? null, ...decideOne(t, { minAgeMinutes, now, base }) }));
}

function decideOne(t, { minAgeMinutes, now, base }) {
  const keep = (reason, extra = {}) => ({ remove: false, reason, ...extra });
  if (t.main) return keep('It is the main checkout.');
  if (t.current) return keep('This command is running in it.');
  if (!isT3Worktree(t.path)) return keep('It is not under .t3/worktrees/.');
  if (t.locked) return keep('It is locked (git worktree lock).');
  if (t.prunable) return keep('Its folder is gone; git worktree prune clears the entry.');
  if (t.error) return keep(t.error);
  if (t.dirty !== false) return keep('It has modified or untracked files: someone\'s work.');
  // An agent that has just started has changed nothing yet and its HEAD is still in the base branch: only its age
  // tells it apart from finished work.
  const ageMinutes = (now - t.createdMs) / 60_000;
  if (!Number.isFinite(ageMinutes) || ageMinutes <= minAgeMinutes) {
    return keep(`It was created ${Number.isFinite(ageMinutes) ? Math.floor(ageMinutes) : '?'} minutes ago, not more than the minimum of ${minAgeMinutes}.`);
  }
  const sha = String(t.head ?? '').slice(0, 7);
  if (t.inBase) return { remove: true, reason: `Its HEAD ${sha} is in origin/${base}.` };
  if (t.prs === undefined) return keep('Its pull requests have not been looked up.', { needsPullRequests: true });
  if (!t.prs.length) return keep(`Its HEAD ${sha} is not in origin/${base} and no pull request has it.`);
  const open = t.prs.filter((p) => p.state !== 'closed');
  if (open.length) return keep(`Pull request ${open.map((p) => `#${p.number}`).join(', ')} is still open.`);
  const words = t.prs.map((p) => `#${p.number} ${p.merged ? 'merged' : 'closed'}`).join(', ');
  return { remove: true, reason: `Its HEAD ${sha} is not in origin/${base}, and every pull request with it is done: ${words}.` };
}

/** Path segments below the root: `C:\Users\me` has two, `/home/me` has two. */
const depth = (abs) => abs.slice(parse(abs).root.length).split(/[\\/]+/).filter(Boolean).length;

/**
 * Deletes a directory tree without following any symbolic link or junction: a link is removed as a link, and what
 * it points to is left alone. Throws, having deleted nothing, when the path is itself a link, does not exist, is not
 * a directory, or has fewer than three segments below its root (so a drive root or a home folder is never a target).
 */
export function removeTree(dir) {
  const abs = resolve(String(dir ?? ''));
  if (!dir || depth(abs) < 3) throw new CrewError(`Refusing to remove "${abs}": a path with fewer than three segments below its root is too close to a drive root or a home folder.`);
  let st;
  try {
    st = lstatSync(abs);
  } catch (e) {
    throw new CrewError(`Cannot remove "${abs}": ${e.code === 'ENOENT' ? 'it does not exist' : e.message}.`);
  }
  if (st.isSymbolicLink()) throw new CrewError(`Refusing to remove "${abs}": it is a link, and removing a tree through a link could reach outside it.`);
  if (!st.isDirectory()) throw new CrewError(`Refusing to remove "${abs}": it is not a directory.`);
  removeEntries(abs);
  rmdirSync(abs);
}

function removeEntries(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    // lstat, never stat: a junction or symlink reports itself here instead of what it points to.
    const st = lstatSync(p);
    if (st.isSymbolicLink()) removeLink(p);
    else if (st.isDirectory()) {
      removeEntries(p);
      rmdirSync(p);
    } else removeFile(p);
  }
}

/** Removes the link itself. On Windows a link to a directory may need rmdir; neither call follows the link. */
function removeLink(p) {
  try {
    unlinkSync(p);
  } catch (e) {
    if (!['EPERM', 'EISDIR', 'EACCES'].includes(e.code)) throw e;
    rmdirSync(p);
  }
}

/** Read-only files (git objects, some packages) refuse deletion on Windows until made writable. */
function removeFile(p) {
  try {
    unlinkSync(p);
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    chmodSync(p, 0o666);
    unlinkSync(p);
  }
}

export const samePath = (a, b) => resolve(a).toLowerCase().split(sep).join('/') === resolve(b).toLowerCase().split(sep).join('/');
