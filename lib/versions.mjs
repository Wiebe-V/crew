// Which version of crew this machine runs. Each version is a tag of crew's own repository, kept in a folder of its own
// (`~/.crew/versions/<tag>`) that never changes once it is there. One small file, `~/.crew/version.json`, says which of
// them is in use. Moving to another version replaces that file and nothing else, in one rename: a command reads either
// the old version or the new one, never half of each, and one already running goes on in the folder it started from.
//
// The checkout crew was cloned into stays the address everything on the machine knows (`npm link`, the engines'
// heartbeats, other machines' settings). Its `bin/crew.mjs` hands every command to the version in use. A checkout that
// is not the one named in the file, a worker's worktree say, runs its own code: that is how a change is tried.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeTree, samePath } from './cleanup.mjs';
import { CrewError, git, pause, sh } from './sh.mjs';
import { HOME } from './state.mjs';

export const VERSIONS_DIR = `${HOME}/versions`;
const pointerPath = () => join(HOME, 'version.json');

export const versionFolder = (tag) => `${VERSIONS_DIR}/${tag}`;

// ---- tags ---------------------------------------------------------------------------------------------------------

/** `v1.2.3` as [1, 2, 3], or null for anything else: other tags are not versions. */
export function parseTag(tag) {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(String(tag ?? ''));
  return m ? m.slice(1).map(Number) : null;
}

export function compareTags(a, b) {
  const [x, y] = [parseTag(a), parseTag(b)];
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** The newest version among tag names, or null. */
export const newestTag = (tags) => tags.filter(parseTag).sort(compareTags).at(-1) ?? null;

/**
 * The tag for a new version: one patch above the newest, or the version in package.json where that is higher, which is
 * how a change to it starts a new minor or major series.
 */
export function nextTag(tags, packageVersion) {
  const own = `v${packageVersion}`;
  if (!parseTag(own)) throw new CrewError(`The version in package.json must look like 1.2.3; it is ${JSON.stringify(packageVersion)}.`);
  const newest = newestTag(tags);
  if (!newest || compareTags(own, newest) > 0) return own;
  const [major, minor, patch] = parseTag(newest);
  return `v${major}.${minor}.${patch + 1}`;
}

// ---- the version in use -------------------------------------------------------------------------------------------

/** How many earlier versions `--back` can return to, one after another. */
const KEEP_BEFORE = 10;

// Windows refuses to open or replace a file for the instant another process is replacing or scanning it.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Runs `fn`, and again for up to five seconds while the file or folder it touches is busy. Tried often: between two
 * readers the file may be free for a moment only.
 */
function whenFree(fn) {
  const until = Date.now() + 5000;
  for (;;) {
    try {
      return fn();
    } catch (e) {
      if (!BUSY.has(e.code) || Date.now() > until) throw e;
      pause(2);
    }
  }
}

/**
 * What `version.json` says: `{ checkout, current, before, at }`, or null when this machine has never moved to a
 * version. `checkout` is the folder crew was cloned into, `before` the versions used earlier, the last one first. A
 * version of null is the checkout's own code: what the machine ran before its first version.
 */
export function readPointer() {
  let text;
  try {
    text = whenFree(() => readFileSync(pointerPath(), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    const { checkout, current = null, before = [], at = null } = JSON.parse(text);
    if (typeof checkout !== 'string' || !(current === null || parseTag(current)) || !Array.isArray(before)) throw new Error('it needs "checkout", "current" and "before"');
    return { checkout, current, before, at };
  } catch (e) {
    throw new CrewError(`${pointerPath().replace(/\\/g, '/')} cannot be read: ${e.message}. It says which version of crew this machine runs. Removing it makes the machine run the checkout's own code until the next \`crew upgrade\`.`);
  }
}

/** Replaces `version.json` whole: written under another name first, then renamed over it. */
function writePointer(pointer) {
  mkdirSync(HOME, { recursive: true });
  const temp = `${pointerPath()}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(pointer, null, 2)}\n`);
  try {
    whenFree(() => renameSync(temp, pointerPath()));
  } finally {
    rmSync(temp, { force: true });
  }
  return pointer;
}

/** The pointer after moving to `tag`. Pure. */
export const movedTo = (pointer, tag, at) => ({ ...pointer, current: tag, before: [pointer.current, ...pointer.before].slice(0, KEEP_BEFORE), at });

/** The pointer after going back to the version used before this one. Pure. */
export function movedBack(pointer, at) {
  if (!pointer?.before.length) throw new CrewError('There is no version to go back to: this machine has not moved from one version to another yet.');
  const [current, ...before] = pointer.before;
  return { ...pointer, current, before, at };
}

const isInstalled = (tag) => existsSync(`${versionFolder(tag)}/bin/crew.mjs`);

export function moveTo(checkout, tag, at = new Date().toISOString()) {
  // Read again now: trying the version took a while, and someone may have moved the machine meanwhile.
  return writePointer(movedTo(readPointer() ?? { checkout, current: null, before: [] }, tag, at));
}

export function moveBack(at = new Date().toISOString()) {
  const next = movedBack(readPointer(), at);
  if (next.current && !isInstalled(next.current)) throw new CrewError(`Version ${next.current} is no longer in ${VERSIONS_DIR}, so this machine cannot go back to it. It still runs the version it ran.`);
  return writePointer(next);
}

/**
 * The `bin/crew.mjs` a command given to the crew in folder `kit` must run in, or null when that is `kit`'s own. Going
 * back (`crew upgrade --back`) is done by the checkout itself: it has to work when the version in use does not.
 */
export function versionToRun(kit, { back = false } = {}) {
  const pointer = readPointer();
  if (!pointer?.current || !samePath(pointer.checkout, kit)) return null;
  if (back) return null;
  if (!isInstalled(pointer.current)) throw new CrewError(`This machine runs version ${pointer.current} of crew, but it is not in ${VERSIONS_DIR}. \`crew upgrade --back\` returns to the version before it.`);
  return `${versionFolder(pointer.current)}/bin/crew.mjs`;
}

// Node names a running file by its real path, so a home folder reached through a link is resolved before comparing.
const real = (path) => (existsSync(path) ? realpathSync(path) : path);
const isVersion = (kit) => samePath(real(join(kit, '..')), real(VERSIONS_DIR));

/**
 * The folder whose `bin/crew.mjs` keeps working whatever version is in use, for what outlives one agent: a heartbeat's
 * prompt, the skill. For a version that is the checkout; any other crew is its own.
 */
export const stableKit = (kit) => (isVersion(kit) ? (readPointer()?.checkout ?? kit) : kit);

/** What `crew version` prints, for the crew in folder `kit`. */
export function versionReport(kit) {
  const pointer = readPointer();
  const version = isVersion(kit) ? kit.split('/').at(-1) : null;
  return { version, folder: kit, checkout: pointer?.checkout ?? kit, inUse: pointer?.current ?? null, before: pointer?.before ?? [], since: pointer?.at ?? null };
}

// ---- getting a version --------------------------------------------------------------------------------------------

/**
 * The checkout versions are fetched for. The first upgrade makes the folder it runs from that checkout, so it must be
 * one that stays: a linked worktree goes when its work is done, and the whole machine's crew would go with it.
 */
export function checkoutFor(kit) {
  const pointer = readPointer();
  if (pointer) return pointer.checkout;
  // git answers with a plain `.git` only at the top of a checkout that has its own.
  if (sh('git', ['rev-parse', '--git-common-dir'], { cwd: kit, allowFail: true }).out.trim() !== '.git') throw new CrewError(`Run this from the checkout crew was installed from: ${kit} is a worktree or no checkout of its own, and this machine's crew would depend on it from now on.`);
  return kit;
}

const originOf = (checkout) => git(['remote', 'get-url', 'origin'], { cwd: checkout });

/** The version tags on the remote crew was cloned from, as `{ tag, sha }`. */
export const remoteTags = (checkout) =>
  git(['ls-remote', '--tags', '--refs', 'origin'], { cwd: checkout })
    .split('\n')
    .map((l) => /^([0-9a-f]+)\s+refs\/tags\/(\S+)$/.exec(l.trim()))
    .filter((m) => m && parseTag(m[2]))
    .map((m) => ({ tag: m[2], sha: m[1] }));

/**
 * Puts a version in its own folder, unless it is there. It is made under another name and renamed when complete, so a
 * folder with a version's name is always a whole version. Its `.git` is left out: nothing should move the files of a
 * version to another commit.
 */
export function installVersion(checkout, tag) {
  const folder = versionFolder(tag);
  if (isInstalled(tag)) return folder;
  mkdirSync(VERSIONS_DIR, { recursive: true });
  const temp = `${VERSIONS_DIR}/.${tag}.${process.pid}.tmp`;
  try {
    git(['clone', '-q', '--depth', '1', '-c', 'advice.detachedHead=false', '--branch', tag, originOf(checkout), temp], { cwd: checkout });
    if (!existsSync(`${temp}/bin/crew.mjs`)) throw new CrewError(`${tag} has no bin/crew.mjs, so it is not a version of crew.`);
    removeTree(`${temp}/.git`);
    try {
      whenFree(() => renameSync(temp, folder));
    } catch (e) {
      // Another upgrade put the same version there first.
      if (!isInstalled(tag)) throw e;
    }
  } finally {
    if (existsSync(temp)) removeTree(temp);
  }
  return folder;
}
