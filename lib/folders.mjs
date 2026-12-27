// Which run each worktree on this machine was made for. The board records every run, but not where its agent works: a
// path means nothing on another machine, and a repository may be public. So the agent's first crew command in its
// folder writes it down here, in the machine's own folder, one file per worktree: two agents that start at the same
// time never write the same one. `crew cleanup` reads it (lib/run-ends.mjs says when such a run has ended).
//
// Only a folder whose first crew command printed a brief belongs to a run. In any other somebody else works, a manager
// say, and a brief read there later says nothing about who uses the folder. It is noted without a run, and stays so.
//
// The notes lie in `worktrees/<owner>__<name>/` in crew's folder. The worktrees crew makes itself lie there too: a note
// is a `.json` file, a worktree a folder.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isCrewWorktree, isT3Worktree } from './cleanup.mjs';
import { HOME, mayKeep, whenFree } from './state.mjs';

const dirOf = (slug) => join(HOME, 'worktrees', slug.toLowerCase().replace('/', '__'));

/** One spelling for a folder: git, the shell and Windows' short names each write it their own way. */
function oneName(path) {
  let real = resolve(path);
  try {
    real = realpathSync.native(real);
  } catch {} // gone, or not readable: its name as given
  const name = real.replace(/\\/g, '/');
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

/**
 * Whether crew made this worktree: it really lies in the `worktrees` of the crew folder in use, whatever way either is
 * written. A path that only passes through there by a link does not.
 */
export const inCrewFolder = (path) => isCrewWorktree(oneName(path), oneName(HOME));

/** Whether a folder is where worktrees are made for agents, by T3 Code or by crew. No other is ever cleared, or noted. */
const isAgentWorktree = (path) => isT3Worktree(path) || inCrewFolder(path);

const fileOf = (slug, path) => join(dirOf(slug), `${createHash('sha256').update(oneName(path)).digest('hex').slice(0, 32)}.json`);

function read(file) {
  try {
    const note = JSON.parse(whenFree(() => readFileSync(file, 'utf8')));
    return typeof note?.path === 'string' && Array.isArray(note.runs) ? note : null;
  } catch {
    return null;
  }
}

/** Whole under another name first: a cleanup may read it at the same moment. */
function write(slug, path, note) {
  if (!mayKeep()) return;
  const file = fileOf(slug, path);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirOf(slug), { recursive: true });
    writeFileSync(temp, JSON.stringify(note));
    whenFree(() => renameSync(temp, file));
  } catch {
    // No command fails over this. A folder without a note is cleared by its age, as all of them once were.
    rmSync(temp, { force: true });
  }
}

/** What is noted of a worktree: `{ path, at, runs }`, or null. */
export const folderNote = (slug, path) => read(fileOf(slug, path));

/** Notes a worktree in which the first crew command is not a brief. Costs one look at the disk in one that is noted. */
export function noteFolder({ slug, root }, at = new Date().toISOString()) {
  if (!root || !isAgentWorktree(root) || existsSync(fileOf(slug, root))) return;
  write(slug, root, { path: root, at, runs: [] });
}

/**
 * Notes that the agent which has just read its brief in the worktree `root` works there: `run` as `endOfRun` in
 * lib/run-ends.mjs takes it. The same thread can get several briefs in one folder, a worker's and then its reworks'.
 * `run.by` is the machine that started it, where two share the engine (`takenOver` in lib/plan.mjs).
 * A brief read again changes nothing, except for a rework, which has no reservation to tell one round from the next.
 */
export function noteRun({ slug, root }, run, at = new Date().toISOString()) {
  if (!root || !isAgentWorktree(root)) return;
  const note = folderNote(slug, root) ?? { path: root, at, runs: null };
  if (note.runs && !note.runs.length) return;
  const same = (r) => ['role', 'issue', 'job', 'sha', 'run'].every((k) => r[k] === run[k]) && (run.role !== 'reviewer' || r.pr === run.pr);
  const known = (note.runs ?? []).find(same);
  if (known && run.role !== 'rework') return;
  write(slug, root, { ...note, runs: [...(note.runs ?? []).filter((r) => r !== known), { ...run, at }] });
}

/**
 * Notes that the owner's own chat builds task `issue` in the worktree `root` (`crew claim --here`), since `run`, the time in its
 * marker. Such a chat reads no brief and may have run other commands here before, so unlike an agent's it is noted in a
 * folder that was nobody's run too.
 */
export function noteOwnersChat({ slug, root }, issue, run, at = new Date().toISOString()) {
  if (!root || !isAgentWorktree(root)) return;
  const note = folderNote(slug, root) ?? { path: root, at, runs: [] };
  const known = (note.runs ?? []).filter((r) => !(r.here && r.issue === issue && r.run === run));
  if (known.length === (note.runs ?? []).length) write(slug, root, { ...note, runs: [...known, { role: 'worker', issue, here: true, run, at }] });
}

/** Notes which pull request the worker in this folder handed in for task `issue`. */
export function notePullRequest({ slug, root }, issue, pr) {
  if (!root || !isAgentWorktree(root) || !Number.isInteger(pr)) return;
  const note = folderNote(slug, root);
  const its = (r) => ['worker', 'rework'].includes(r.role) && r.issue === issue;
  if (note?.runs.some((r) => its(r) && r.pr !== pr)) write(slug, root, { ...note, runs: note.runs.map((r) => (its(r) ? { ...r, pr } : r)) });
}

/** The worktree here in which the agent of a run on task `issue` works, by when it was reserved (`run`), or null. */
export function folderOfRun(slug, issue, run) {
  const dir = dirOf(slug);
  if (!existsSync(dir)) return null;
  const notes = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => read(join(dir, f)));
  return notes.find((n) => n && existsSync(n.path) && n.runs.some((r) => ['worker', 'rework'].includes(r.role) && r.issue === issue && r.run === run))?.path ?? null;
}

/** Forgets the worktrees that are no longer there. */
export function forgetGone(slug) {
  const dir = dirOf(slug);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const note = read(join(dir, name));
    if (note && !existsSync(note.path)) rmSync(join(dir, name), { force: true });
  }
}
