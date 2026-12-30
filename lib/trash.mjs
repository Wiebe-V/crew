// Getting a finished worktree out of the way in a moment. Deleting one of tens of thousands of files takes minutes,
// and the next project's cleanup waits for this one, as does an agent that runs it. So the folder is renamed
// into a trash folder next to it, which is instant, and a process that outlives the command deletes it from there.
//
// The rename also shows whether somebody uses the folder. Windows refuses to rename a folder in which a program works
// or holds a file open, at any depth, and then every file is still in its place. It does not refuse for a program that
// was only started from a file in the folder and works somewhere else.
//
// Linux does not refuse: there a rename succeeds under a program that uses the folder, and the program loses its
// files when the trash is emptied. What protects a folder in use there is only what `decide` in lib/cleanup.mjs asks
// before a folder may go at all: its work is finished, the run it was made for has ended or it is older than an agent
// may run, and it is not locked.
//
// What crew moved is noted in the machine's own folder, one file per tree, written before the move. Only what is
// noted there is ever deleted, so anything somebody else puts in a trash folder stays. It is also how a later
// `crew cleanup` finds what an interrupted process left, when git no longer knows the worktree.
//
// Git is told only after the move: the worktree's entry goes, and its branch. A second note says so until that is done, so
// that the next `crew cleanup` of the project does it when this one was broken off in between.
//
// The emptying does not wait while a cleanup looks at worktrees. It is one process that deletes one file after another, and
// it gives back the room that clearing is for; made to wait, a cleanup that hangs would hold it up as well.
//
// Several `crew cleanup` may run at once: agents that start at the same time can each be asked to run it.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { leftoversFolder, removeTree, saveLeftovers } from './cleanup.mjs';
import { tryLock } from './run-lock.mjs';
import { CrewError } from './sh.mjs';
import { HOME } from './state.mjs';

/** The trash folder's name. It lies next to the worktree it takes: the same folder is always the same disk. */
export const TRASH = '.crew-trash';

const NOTES = join(HOME, 'trash');
const noteOf = (id) => join(NOTES, `${id}.json`);
const gitNoteOf = (id) => join(NOTES, `${id}.git`);

// After this long, a note of a move that never happened is no longer believed.
const STALE_MS = 60 * 60_000;

const GONE = 'Its folder is no longer there: another `crew cleanup` running at the same time probably took it.';

/**
 * Moves a worktree to the trash folder next to it, in one rename. Throws a CrewError when it cannot; this has then
 * touched nothing in the folder. `tree` is what git is still to be told of it: `{ slug, branch, head }`; without it, no
 * later cleanup can tell git (`untoldMoves`). Returns an id for `gitKnows`, to be called once git was told.
 */
export function moveToTrash(path, tree) {
  const from = resolve(path);
  const st = lstatSync(from, { throwIfNoEntry: false });
  if (!st) throw new CrewError(GONE);
  if (!st.isDirectory()) throw new CrewError(`Refusing to move "${from}": it is a link or a file, not a folder.`);
  const id = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const to = join(dirname(from), TRASH, id);
  mkdirSync(dirname(to), { recursive: true });
  mkdirSync(NOTES, { recursive: true });
  writeFileSync(noteOf(id), JSON.stringify({ from, to, at: new Date().toISOString() }));
  writeFileSync(gitNoteOf(id), JSON.stringify({ ...tree, from, at: new Date().toISOString() }));
  try {
    renameSync(from, to);
  } catch (e) {
    for (const note of [noteOf(id), gitNoteOf(id)]) rmSync(note, { force: true });
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
      throw new CrewError(`It is in use: a program works in it or holds a file in it open, so Windows does not let it be moved (${e.code}). Nothing in it was touched.`);
    }
    if (e.code === 'ENOENT' && !existsSync(from)) throw new CrewError(GONE);
    throw new CrewError(`Moving it to the trash failed, and nothing in it was touched: ${e.message}`);
  }
  return id;
}

/** Forgets that git is still to be told of a move. */
export const gitKnows = (id) => rmSync(gitNoteOf(id), { force: true });

/** The trees of project `slug` that were moved by a cleanup which was broken off before git knew: `{ id, branch, head }`. */
export function untoldMoves(slug) {
  if (!existsSync(NOTES)) return [];
  return readdirSync(NOTES).filter((f) => f.endsWith('.git')).flatMap((f) => {
    const id = f.slice(0, -'.git'.length);
    let note;
    try {
      note = JSON.parse(readFileSync(gitNoteOf(id), 'utf8'));
    } catch {
      return []; // half-written, or gone since the folder was listed
    }
    // Of no project, so no cleanup would ever act on it: a trial's, broken off or by a version that left them.
    if (!note?.slug) {
      gitKnows(id);
      return [];
    }
    if (note.slug.toLowerCase() !== slug.toLowerCase()) return [];
    if (!existsSync(note.from)) return [{ id, branch: note.branch, head: note.head }];
    // Not moved: another cleanup is about to, or was broken off right before it.
    if (!(Date.now() - Date.parse(note.at) < STALE_MS)) gitKnows(id);
    return [];
  });
}

/**
 * Saves a tree's leftover changes (`saveLeftovers`) in a folder this run made itself, and returns where. Another run
 * can have chosen the same free name a moment ago, so making the folder is what decides whose it is: `mkdir` fails
 * when the folder exists, and then the next name is tried.
 */
export function saveInOwnFolder(treePath, { home, slug, branch }) {
  let where;
  for (;;) {
    where = leftoversFolder({ home, slug, branch });
    mkdirSync(dirname(where.dir), { recursive: true });
    try {
      mkdirSync(where.dir);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  try {
    return saveLeftovers(treePath, where);
  } catch (e) {
    dropSaved(where);
    throw e;
  }
}

/**
 * Takes back what `saveInOwnFolder` just saved of a tree that this run then could not move: without this, a folder in
 * use would gain a copy at every run. Only for a tree that is still there and so holds all of it. If another run moves
 * it a moment later, that run has saved a copy of its own first.
 */
export function dropSaved({ dir, patch, untracked }) {
  for (const f of [patch, untracked]) rmSync(f, { force: true });
  rmdirSync(dir);
}

/** The trees crew moved to a trash folder that are not known to be gone: `{ id, from, to, at }`. */
export function trashed() {
  if (!existsSync(NOTES)) return [];
  return readdirSync(NOTES).filter((f) => f.endsWith('.json')).flatMap((f) => {
    const id = f.slice(0, -'.json'.length);
    try {
      const { from, to, at } = JSON.parse(readFileSync(noteOf(id), 'utf8'));
      // A note that does not name a place this file makes is not one to delete by.
      return basename(to) === id && basename(dirname(to)) === TRASH ? [{ id, from, to, at }] : [];
    } catch {
      return []; // half-written, or gone since the folder was listed
    }
  });
}

/**
 * Starts a process that empties the trash and goes on after this one has ended. Nothing waits for it: if it does not
 * start or is stopped half-way, the next `crew cleanup` starts another. Returns how many trees there are to delete.
 */
export function startEmptying() {
  const trees = trashed();
  if (!trees.length) return 0;
  // Counted before it starts: a small tree is gone in an instant.
  const count = trees.filter((t) => existsSync(t.to)).length;
  // Not in the current folder: a process that works in a worktree would keep that one from being moved.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { cwd: homedir(), env: { ...process.env, CREW_HOME: resolve(HOME) }, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
  return count;
}

/**
 * Deletes every tree crew moved to a trash folder, and looks again until no new one was added meanwhile. `removeTree`
 * does the deleting because it never follows a link. `rd /s /q` is a little faster, but here nobody waits for it.
 *
 * One process empties at a time: two would trip over each other's deletions. Whether another one is at it is not asked
 * by a process id in a file: the number of one that was stopped can be another program's a moment later, and the trash
 * would then stay as it is.
 */
export async function emptyTrash() {
  if (!existsSync(NOTES)) return;
  const { release } = await tryLock({ name: 'trash', what: 'the emptying of the trash' });
  if (!release) return;
  const tried = new Set();
  try {
    for (;;) {
      const next = trashed().find((t) => !tried.has(t.id));
      if (!next) return;
      tried.add(next.id);
      try {
        // Asked before looking in the trash: a folder still in its place, noted just now, may be about to be moved,
        // and its note must then stay.
        const waiting = existsSync(next.from) && Date.now() - Date.parse(next.at) < STALE_MS;
        if (existsSync(next.to)) removeTree(next.to);
        else if (waiting) continue;
        rmSync(noteOf(next.id), { force: true });
      } catch {
        // A file in it is held open, say. Its note stays, so a later run tries again; the others go on.
      }
    }
  } finally {
    release();
  }
}

// Run as a program, by `startEmptying`.
if (process.argv[1] === fileURLToPath(import.meta.url)) emptyTrash();
