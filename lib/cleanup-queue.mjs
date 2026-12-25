// The cleanups the program asks for at the end of its ticks. Looking at every worktree of a project can take many minutes on
// a busy disk, and a tick that waited for it held up the reviews and starts that came after it. So a tick only leaves a
// sign that its project is due (`crew cleanup --due`), and a process that outlives it, `crew run-cleanup`, does the work.
//
// There is one such process at a time on a machine, by a lock the system gives up when it ends (lib/run-lock.mjs), and it
// takes one project after another: several beside each other kept the disk so busy that no agent could be started. One
// that finds another at it ends, and its sign is seen by that one. A project has one sign however often it was asked for,
// so nothing piles up behind a slow cleanup.
//
// In `cleanups/` in the machine's folder, for each project, and only for as long as it means something:
//   <owner>__<name>.due      it is to be cleaned up: `{ repo, folder, at }`
//   <owner>__<name>.now      that is under way. One found by a process that has the lock was cut off, and is done again
//   <owner>__<name>.failed   how often in a row it failed, and why the last time: `{ times, why }`
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { limitSaid } from './limits.mjs';
import { STEP_FAILS } from './plan.mjs';
import { tryLock } from './run-lock.mjs';
import { withoutSecrets } from './run-log.mjs';
import { CrewError } from './sh.mjs';
import { HOME, whenFree } from './state.mjs';

/** How long one cleanup may take before it is stopped: what the tick it used to be part of got. One that hangs would keep every other project waiting. */
export const CLEANUP_LIMIT_MS = 40 * 60_000;

const DIR = join(HOME, 'cleanups');
// GitHub's names ignore case.
const fileOf = (repo, kind) => join(DIR, `${repo.toLowerCase().replace('/', '__')}.${kind}`);

function read(file) {
  try {
    return JSON.parse(whenFree(() => readFileSync(file, 'utf8')));
  } catch {
    return null; // not there, or taken away just now
  }
}

/** Whole under another name first: the process that cleans up may read it at the same moment. */
function write(file, value) {
  mkdirSync(DIR, { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  whenFree(() => renameSync(temp, file));
}

const drop = (file) => whenFree(() => rmSync(file, { force: true }));

/** The signs of one kind, the one that waits longest first. */
const signs = (kind) =>
  (existsSync(DIR) ? readdirSync(DIR) : [])
    .filter((f) => f.endsWith(`.${kind}`))
    .map((f) => read(join(DIR, f)))
    .filter((s) => typeof s?.repo === 'string' && typeof s.folder === 'string')
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

/** Leaves the sign that `repo` is to be cleaned up from its checkout `folder`. One that waits already keeps its turn. */
export function leaveDue({ repo, folder }, at = new Date().toISOString()) {
  write(fileOf(repo, 'due'), { repo, folder, at: read(fileOf(repo, 'due'))?.at ?? at });
}

/** Starts the process that does what is due, which goes on after this one has ended. `bin` is the crew it runs. */
export function startCleanups(bin) {
  // Not in the current folder: a process that works in a worktree would keep that one from being moved.
  const child = spawn(process.execPath, [bin, 'run-cleanup'], { cwd: homedir(), env: { ...process.env, CREW_HOME: resolve(HOME) }, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {}); // its sign stays, and the next tick starts another
  child.unref();
}

/**
 * Why the cleanups of a project keep failing, or null. The tick that asks for the next one fails on it, and so the manager
 * hears of it as of any step that keeps failing (`tellFailures` in lib/run.mjs). A single failure is only in the log.
 */
export function keepsFailing(repo) {
  const failed = read(fileOf(repo, 'failed'));
  return failed?.times >= STEP_FAILS ? `The last ${failed.times} cleanups of this project failed. The next one is asked for all the same. The last time: ${failed.why}` : null;
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Does every cleanup that is due, one after another, until none is left. Does nothing when another process is at it.
 * `clean({ repo, folder })` does one and gives `{ failed }`, why it failed or null; `off(repo)` says whether crew does not
 * clean up after that project here (`machine.noCleanup`), which may have been set since it was asked for.
 */
export async function doCleanups({ clean, off, log }) {
  if (!existsSync(DIR)) return;
  /** Counts a failure, for `keepsFailing`, and leaves its line in the log. */
  const failedOn = (repo, why) => {
    log(repo, `FAILED: cleanup: ${why}`);
    // Nothing is wrong with a cleanup that only has to wait for a limit of GitHub's.
    if (!limitSaid(why)) write(fileOf(repo, 'failed'), { times: (read(fileOf(repo, 'failed'))?.times ?? 0) + 1, why: withoutSecrets(why).slice(0, 500) });
  };
  const one = async ({ repo, folder }) => {
    let failed;
    try {
      if (off(repo)) {
        for (const kind of ['due', 'failed']) drop(fileOf(repo, kind));
        return;
      }
      // One that is asked for from here on is a new sign: this one may have looked already.
      whenFree(() => renameSync(fileOf(repo, 'due'), fileOf(repo, 'now')));
      ({ failed } = existsSync(folder) ? await clean({ repo, folder }) : { failed: `its folder ${folder} is no longer there` });
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      failed = e.message;
      drop(fileOf(repo, 'due'));
    }
    if (failed) failedOn(repo, failed);
    else drop(fileOf(repo, 'failed'));
    drop(fileOf(repo, 'now'));
  };
  do {
    const { release } = await tryLock({ name: 'cleanup', what: 'the cleanups' });
    if (!release) return;
    try {
      for (const cut of signs('now')) {
        failedOn(cut.repo, 'it was cut off in the middle, and is done again');
        leaveDue(cut, cut.at);
        drop(fileOf(cut.repo, 'now'));
      }
      for (let due = signs('due')[0]; due; due = signs('due')[0]) await one(due);
    } finally {
      release();
    }
    // One left after the last look, by a process that then found the lock taken. The pause is for the lock to be free.
    await pause(100);
  } while (signs('due').length);
}
