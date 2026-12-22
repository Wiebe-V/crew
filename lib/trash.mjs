// Getting a finished worktree out of the way in a moment. Deleting one of tens of thousands of files takes minutes,
// and `crew cleanup` runs inside the engine's tick, where nothing is handed out meanwhile. So the folder is renamed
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
// Several `crew cleanup` may run at once: agents that start at the same time can each be asked to run it.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { leftoversFolder, removeTree, saveLeftovers } from './cleanup.mjs';
import { CrewError } from './sh.mjs';
import { HOME } from './state.mjs';

/** The trash folder's name. It lies next to the worktree it takes: the same folder is always the same disk. */
export const TRASH = '.crew-trash';

const NOTES = join(HOME, 'trash');
const LOCK = join(NOTES, 'emptying.pid');
const noteOf = (id) => join(NOTES, `${id}.json`);

// After this long, a lock or a note of a move that never happened is no longer believed.
const STALE_MS = 60 * 60_000;

const GONE = 'Its folder is no longer there: another `crew cleanup` running at the same time probably took it.';

/**
 * Moves a worktree to the trash folder next to it, in one rename. Throws a CrewError when it cannot; this has then
 * touched nothing in the folder.
 */
export function moveToTrash(path) {
  const from = resolve(path);
  const st = lstatSync(from, { throwIfNoEntry: false });
  if (!st) throw new CrewError(GONE);
  if (!st.isDirectory()) throw new CrewError(`Refusing to move "${from}": it is a link or a file, not a folder.`);
  const id = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const to = join(dirname(from), TRASH, id);
  mkdirSync(dirname(to), { recursive: true });
  mkdirSync(NOTES, { recursive: true });
  writeFileSync(noteOf(id), JSON.stringify({ from, to, at: new Date().toISOString() }));
  try {
    renameSync(from, to);
  } catch (e) {
    rmSync(noteOf(id), { force: true });
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
      throw new CrewError(`It is in use: a program works in it or holds a file in it open, so Windows does not let it be moved (${e.code}). Nothing in it was touched.`);
    }
    if (e.code === 'ENOENT' && !existsSync(from)) throw new CrewError(GONE);
    throw new CrewError(`Moving it to the trash failed, and nothing in it was touched: ${e.message}`);
  }
  return to;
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

const isRunning = (pid) => {
  try {
    process.kill(pid, 0); // signal 0 only asks
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/** One process empties at a time: two would trip over each other's deletions. False when another one is at it. */
function lock() {
  for (let i = 0; i < 2; i += 1) {
    try {
      writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    try {
      // The age counts too: the number of a process that died can since have gone to another program.
      const pid = Number(readFileSync(LOCK, 'utf8'));
      const young = Date.now() - statSync(LOCK).mtimeMs < STALE_MS;
      if (young && (!pid || isRunning(pid))) return false;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    rmSync(LOCK, { force: true });
  }
  return false;
}

/**
 * Deletes every tree crew moved to a trash folder, and looks again until no new one was added meanwhile. `removeTree`
 * does the deleting because it never follows a link. `rd /s /q` is a little faster, but here nobody waits for it.
 */
export function emptyTrash() {
  if (!existsSync(NOTES) || !lock()) return;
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
    rmSync(LOCK, { force: true });
  }
}

// Run as a program, by `startEmptying`.
if (process.argv[1] === fileURLToPath(import.meta.url)) emptyTrash();
