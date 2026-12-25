// Removing the worktrees of finished work. Every worker and reviewer gets its own worktree, nothing else removes
// them, and on a project with a real install each one is hundreds of megabytes.
//
// Deleting is the dangerous part. On Windows `node_modules` holds junctions that point outside the worktree, and
// `git worktree remove --force` has followed one and deleted what it pointed to. So removal here is done by hand,
// one entry at a time, and a link of any kind is removed as a link and never descended into.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, parse, posix, resolve, sep, win32 } from 'node:path';
import { CHAT_ENDED_MINUTES, RUN_ENDED_MINUTES, endOfRun, isRead } from './run-ends.mjs';
import { CrewError, pause, sh } from './sh.mjs';
import { whenFree } from './state.mjs';

/** True when the path lies under a `.t3/worktrees/` folder, which is where T3 Code puts the worktrees it makes. */
export const isT3Worktree = (path) => `${String(path).replace(/\\/g, '/').toLowerCase()}/`.includes('/.t3/worktrees/');

/**
 * True when the path lies under the folder `worktrees` of `home`, crew's own folder on this machine: that is where crew
 * puts the worktrees it makes itself. Only there: any other folder may be called `worktrees` too. It compares names and
 * looks at no disk, so the caller resolves links and short names first (`inCrewFolder` in lib/folders.mjs).
 */
export function isCrewWorktree(path, home, windows = process.platform === 'win32') {
  // `relative` knows each system's rules: on Windows capitals and the kind of slash do not matter.
  const system = windows ? win32 : posix;
  const below = system.relative(system.join(home, 'worktrees'), path);
  return below !== '' && !system.isAbsolute(below) && below.split(system.sep)[0] !== '..';
}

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
 * in), it lies where worktrees are made for agents (under `.t3/worktrees/`, or in crew's own folder), it is not locked,
 * nobody uses it any more, and its work is finished.
 * Whether somebody uses it the board says, for a tree whose run is known (`runs`, see `decideRun`). For any other only
 * its age does: it must be older than the minimum age, which is longer than an agent may run.
 * For a tree with nothing modified or untracked, finished means its HEAD is in the base branch, or every pull request
 * GitHub ties to its HEAD is closed. A tree with changes left in it may be the only copy of work an agent did not get
 * to hand in, so it asks more (see `decideDirty`), and it comes back with `save: true`: its changes are saved first.
 *
 * A description: { path, branch, head, main, current, inCrewFolder, locked, prunable, error, dirty, createdMs, inBase,
 * runs, notedAt, prs, branchPrs, tasks }. `inCrewFolder` is true for one in crew's own folder (lib/folders.mjs). `runs` are
 * the runs its agent had there and `notedAt` when the first was written down (there too); without any, nobody knows whose
 * it is. `prs` is a list of { number, state: 'open'|'closed', merged },
 * or undefined when not looked up yet. `branchPrs` is the same for the pull requests whose head is the tree's branch,
 * each with `closes`, the numbers of the issues it closes; `tasks` is a list of { number, state: 'open'|'closed' }.
 * `board` holds what GitHub says of the runs of all trees, and `hostTags` names other machines, as `endOfRun` takes them.
 * Asking GitHub is the slow part, so a tree whose answer depends on it comes back with `needsRuns: true` (its runs),
 * `needsPullRequests: true` (by HEAD) or `needsBranch: true` (by branch); the caller looks them up (lib/cleanup-reads.mjs)
 * and decides again.
 */
export function decide(trees, { minAgeMinutes, now, base = 'main', branchPrefix = 't/', board = {}, hostTags = [] }) {
  return trees.map((t) => ({ path: t.path, branch: t.branch ?? null, ...decideOne(t, { minAgeMinutes, now, base, branchPrefix, board, hostTags }) }));
}

/** How often a fetch is tried that another one in the same repository got in the way of, and how long after each try. */
const FETCH_TRIES = 3;
const FETCH_PAUSE_MS = 2000;

/**
 * Runs `fetch`, and again when git refused because of a ref's lock: right after a merge, agents that start in the same
 * repository fetch the same branch, and the one that comes second finds the ref locked or moved. As `besideOthers` in
 * lib/claude-keeper.mjs. Any other refusal is thrown at once.
 */
export function fetchBesideOthers(fetch, { sleep = pause } = {}) {
  for (let tries = 1; ; tries += 1) {
    try {
      return fetch();
    } catch (e) {
      if (!(e instanceof CrewError) || !/cannot lock ref/i.test(e.message) || tries === FETCH_TRIES) throw e;
    }
    sleep(FETCH_PAUSE_MS);
  }
}

/**
 * How many worktrees are looked at at the same time. `git status` reads every file's entry in a tree, and does so with many
 * threads, so a few at once are enough to keep a disk busy; nobody waits for the answer.
 */
export const LOOKS_AT_ONCE = 2;

/**
 * Why a tree that was to go stays after all, or null: something in it changed since it was looked at. Agents start beside
 * a cleanup, and the board was read before they did. `before` and `now` describe the same path, then and right before it
 * is moved: `{ head, branch, locked, createdMs, status, note }`, `status` as git prints it and `note` from lib/folders.mjs. `now` is
 * null when git no longer knows a worktree there, or it cannot be read.
 */
export function takenUp(before, now) {
  const stays = (what) => `It was looked at, and then ${what}, so somebody may use it. The next cleanup decides again.`;
  if (!now) return stays('it could not be read again');
  if (now.locked) return stays('it was locked');
  if (now.createdMs !== before.createdMs) return stays('another folder was made in its place');
  if (JSON.stringify(now.note ?? null) !== JSON.stringify(before.note ?? null)) return stays('a crew command noted a run in it');
  if (now.head !== before.head || now.branch !== before.branch) return stays('it moved to another commit or branch');
  return now.status === before.status ? null : stays('files in it changed');
}

/** What `crew cleanup` has always said of a tree with changes in it; a kept one still says it, then why. */
export const DIRTY = 'It has modified or untracked files: someone\'s work.';

/** The task a crew branch is for: `t/62-some-title` is task 62. Null for any other branch. */
export function taskOfBranch(branch, prefix = 't/') {
  if (!branch || !branch.startsWith(prefix)) return null;
  const m = /^(\d+)(-|$)/.exec(branch.slice(prefix.length));
  return m ? Number(m[1]) : null;
}

const keep = (reason, extra = {}) => ({ remove: false, reason, ...extra });

function decideOne(t, opts) {
  if (t.main) return keep('It is the main checkout.');
  if (t.current) return keep('This command is running in it.');
  if (!isT3Worktree(t.path) && !t.inCrewFolder) return keep('It is not under .t3/worktrees/ or under worktrees/ in crew\'s own folder (`home` in `crew where`).');
  if (t.locked) return keep('It is locked (git worktree lock).');
  if (t.prunable) return keep('Its folder is gone; git worktree prune clears the entry.');
  if (t.error) return keep(t.error);
  if (t.dirty !== false && t.dirty !== true) return keep(DIRTY);
  return t.runs?.length ? decideRun(t, opts) : decideByAge(t, opts);
}

/**
 * A tree whose runs are known. It stays while one of them has not ended, whatever its age: an agent that only reads
 * leaves it clean, with its HEAD in the base branch, for hours. Once they have, it goes RUN_ENDED_MINUTES later when
 * nothing is left behind in it. An end nobody is certain of (`sure` in lib/run-ends.mjs) must be as long ago as an
 * agent may run. With changes left in it, it must also meet the rule for a tree without a run, its age included.
 * The folder of a chat with the owner stays for CHAT_ENDED_MINUTES after its pull request merged or was closed.
 */
function decideRun(t, opts) {
  const { minAgeMinutes, now, base, board, hostTags } = opts;
  const soon = t.runs.find((r) => !(now - Date.parse(r.run ?? r.at) > RUN_ENDED_MINUTES * 60_000));
  if (soon) return keep(`Its run started less than ${RUN_ENDED_MINUTES} minutes ago.`);
  // Its pull requests are asked for in the same breath: one request instead of two.
  if (!t.runs.every((r) => isRead(r, board))) return keep('Its run has not been looked up.', { needsRuns: true, ...(!t.dirty && !t.inBase && t.prs === undefined ? { needsPullRequests: true } : {}) });
  const ends = t.runs.map((r) => {
    const end = endOfRun(r, board, hostTags);
    // A chat's work can wait long for its review: its days count from when the pull request was merged or closed.
    const closed = r.here && r.pr != null ? Date.parse(board.items[r.pr]?.closedAt) || 0 : 0;
    return { ...end, ...(end.ended ? { at: Math.max(end.at, closed) } : {}), here: r.here === true };
  });
  const going = ends.find((e) => !e.ended);
  if (going) return keep(going.why);
  const waitOf = (e) => (e.here ? CHAT_ENDED_MINUTES : e.sure ? RUN_ENDED_MINUTES : Math.max(RUN_ENDED_MINUTES, minAgeMinutes));
  const end = ends.reduce((a, b) => (b.at + waitOf(b) * 60_000 > a.at + waitOf(a) * 60_000 ? b : a));
  const ago = Math.floor((now - end.at) / 60_000);
  const ended = `Its run ended ${ago} minutes ago: ${end.why}.`;
  if (!(now - end.at > waitOf(end) * 60_000)) {
    return keep(`${ended} It stays until ${waitOf(end)} minutes after that${end.here ? ', since the owner may go on in that chat' : end.sure ? '' : ', since its agent may not have ended'}.`);
  }
  // A folder made after its note is another one in the same place: the note says nothing about who uses it.
  if (t.dirty || t.createdMs > Date.parse(t.notedAt)) {
    const d = decideByAge(t, opts);
    return { ...d, reason: `${ended} ${d.reason}` };
  }
  const sha = String(t.head ?? '').slice(0, 7);
  if (t.inBase) return { remove: true, reason: `${ended} Its HEAD ${sha} is in origin/${base}.` };
  // A reviewer made nothing: what it checked out is in the pull request, open or not. A worker's pull request closed
  // without merging is known only by its number once its branch is gone.
  const has = t.runs.map((r) => r.pr).find((n) => n != null && t.head && board.items[n]?.headRefOid === t.head);
  if (has != null) return { remove: true, reason: `${ended} Its HEAD ${sha} is the head of pull request #${has}.` };
  if (t.prs?.length && t.runs.every((r) => r.role === 'reviewer')) return { remove: true, reason: `${ended} Its HEAD ${sha} is in pull request ${t.prs.map((p) => `#${p.number}`).join(', ')}.` };
  const d = decideByPullRequests(t, base);
  return { ...d, reason: `${ended} ${d.reason}` };
}

/** A tree nobody knows the run of. */
function decideByAge(t, { minAgeMinutes, now, base, branchPrefix }) {
  // An agent that has just started has changed nothing yet and its HEAD is still in the base branch: only its age
  // tells it apart from finished work.
  const ageMinutes = (now - t.createdMs) / 60_000;
  if (!Number.isFinite(ageMinutes) || ageMinutes <= minAgeMinutes) {
    const young = `It was created ${Number.isFinite(ageMinutes) ? Math.floor(ageMinutes) : '?'} minutes ago, not more than the minimum of ${minAgeMinutes}.`;
    return keep(t.dirty ? `${DIRTY} ${young}` : young);
  }
  if (t.dirty) return decideDirty(t, branchPrefix);
  return decideByPullRequests(t, base);
}

function decideByPullRequests(t, base) {
  const sha = String(t.head ?? '').slice(0, 7);
  if (t.inBase) return { remove: true, reason: `Its HEAD ${sha} is in origin/${base}.` };
  if (t.prs === undefined) return keep('Its pull requests have not been looked up.', { needsPullRequests: true });
  if (!t.prs.length) return keep(`Its HEAD ${sha} is not in origin/${base} and no pull request has it.`);
  const open = t.prs.filter((p) => p.state !== 'closed');
  if (open.length) return keep(`Pull request ${open.map((p) => `#${p.number}`).join(', ')} is still open.`);
  const words = t.prs.map((p) => `#${p.number} ${p.merged ? 'merged' : 'closed'}`).join(', ');
  return { remove: true, reason: `Its HEAD ${sha} is not in origin/${base}, and every pull request with it is done: ${words}.` };
}

/**
 * A tree with changes left in it. An agent that died half-way leaves exactly this, and then it is the only copy of
 * the work, so its HEAD being in the base branch proves nothing. It goes only when its work is known to be finished:
 * its branch has at least one pull request, every one of them is merged or closed, and every task they close (and
 * the task its branch is named after) is closed. Then nobody is coming back for it, and `save: true` says its changes
 * are saved before it goes.
 */
function decideDirty(t, branchPrefix) {
  if (!t.branch) return keep(`${DIRTY} It has no branch, so no pull request shows its work is finished.`);
  if (t.branchPrs === undefined) return keep(`${DIRTY} Its pull requests have not been looked up.`, { needsBranch: true });
  if (!t.branchPrs.length) return keep(`${DIRTY} No pull request has its branch ${t.branch}.`);
  const open = t.branchPrs.filter((p) => p.state !== 'closed');
  if (open.length) return keep(`${DIRTY} Pull request ${open.map((p) => `#${p.number}`).join(', ')} is still open.`);
  const own = taskOfBranch(t.branch, branchPrefix);
  const numbers = [...new Set([...(own ? [own] : []), ...t.branchPrs.flatMap((p) => p.closes ?? [])])].sort((a, b) => a - b);
  if (!numbers.length) return keep(`${DIRTY} No task is known for it, so nothing shows its work is finished.`);
  // A task whose state did not come back counts as open: keeping is what is safe.
  const closed = new Set((t.tasks ?? []).filter((x) => x.state === 'closed').map((x) => x.number));
  const notClosed = numbers.filter((n) => !closed.has(n));
  if (notClosed.length) return keep(`${DIRTY} Task ${notClosed.map((n) => `#${n}`).join(', ')} is still open.`);
  const prs = t.branchPrs.map((p) => `#${p.number} ${p.merged ? 'merged' : 'closed'}`).join(', ');
  const tasks = numbers.map((n) => `#${n}`).join(', ');
  return { remove: true, save: true, reason: `It has changes left in it, but its work is finished: pull request ${prs}, task ${tasks} closed. Its changes are saved first.` };
}

/**
 * Reads what GitHub knows of a branch's work (`{ data, errors }`, as lib/cleanup-reads.mjs asks for it) as
 * `{ branchPrs, tasks }` for `decide`, or null when it cannot be used. The one error it accepts is that the task the
 * branch is named after does not exist as an issue: that task's state is then unknown, which keeps the tree. A pull
 * request from a fork is left out: anyone can open one with the same branch name, and closing it must not make someone's
 * work look finished. Issues of another repository are left out too: tasks live in this one.
 */
export function readBranchWork(response, slug) {
  const errors = (response?.errors ?? []).filter((e) => !(e?.path?.[0] === 'repository' && e?.path?.[1] === 'task'));
  const repository = response?.data?.repository;
  if (errors.length || !repository) return null;
  const here = (r) => String(r?.nameWithOwner ?? '').toLowerCase() === slug.toLowerCase();
  const tasks = new Map();
  const branchPrs = (repository?.pullRequests?.nodes ?? []).filter((p) => p && !p.isCrossRepository).map((p) => {
    const closes = (p.closingIssuesReferences?.nodes ?? []).filter((i) => i && here(i.repository));
    for (const i of closes) tasks.set(i.number, i.state === 'CLOSED' ? 'closed' : 'open');
    return { number: p.number, state: p.state === 'OPEN' ? 'open' : 'closed', merged: p.state === 'MERGED', closes: closes.map((i) => i.number) };
  });
  const own = repository?.task;
  if (own) tasks.set(own.number, own.state === 'CLOSED' ? 'closed' : 'open');
  return { branchPrs, tasks: [...tasks].map(([number, state]) => ({ number, state })) };
}

// ---- saving what a tree leaves behind ----------------------------------------------------------------------------

/** A branch name as one folder name: `t/62-title` becomes `t__62-title`, and nothing Windows refuses is left in it. */
const folderName = (branch) => branch.replace(/[\\/]/g, '__').replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '_');

/**
 * The folder a tree's leftover changes go to: `<home>/leftovers/<owner>__<name>/<branch>`, on this machine and
 * outside every repository. When that folder is taken (the same branch was cleared before), `-2`, `-3` and so on are
 * added, so nothing saved earlier is overwritten. Creates nothing: a dry run asks the same question.
 */
export function leftoversFolder({ home, slug, branch, exists = existsSync }) {
  const first = join(home, 'leftovers', slug.replace('/', '__'), folderName(branch));
  let dir = first;
  for (let i = 2; exists(dir); i += 1) dir = `${first}-${i}`;
  return { dir, patch: join(dir, 'changes.patch'), untracked: join(dir, 'untracked.txt') };
}

/**
 * Saves what removing a worktree would lose: the diff of everything staged and unstaged against HEAD, and the list of
 * untracked files (not the files themselves: a build output can be huge). git writes the patch itself, so its bytes
 * are exactly what git made; with no tracked file changed it is empty. Throws a CrewError if either cannot be saved; then the tree must not be removed.
 */
export function saveLeftovers(treePath, { dir, patch, untracked }) {
  const made = !existsSync(dir);
  mkdirSync(dir, { recursive: true });
  // On failure, what this made is taken away again (only that: the two files, and the folder if it made it), so a
  // half-written patch never looks like a saved one.
  const fail = (message) => {
    for (const f of [patch, untracked]) if (existsSync(f)) unlinkSync(f);
    if (made) rmdirSync(dir);
    throw new CrewError(message);
  };
  // The machine's diff settings (an external diff tool, textconv, colour, other prefixes) must not shape a patch
  // meant for `git apply`.
  const args = ['diff', 'HEAD', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', `--output=${patch}`];
  const diff = sh('git', args, { cwd: treePath, allowFail: true });
  if (diff.code !== 0 || !existsSync(patch)) fail(`Could not save its changes to ${patch}: ${(diff.err || diff.out).trim().split(/\r?\n/)[0]}`);
  const list = sh('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: treePath, allowFail: true });
  if (list.code !== 0) fail(`Could not list its untracked files: ${list.err.trim().split(/\r?\n/)[0]}`);
  const names = list.out.split('\0').filter(Boolean);
  writeFileSync(untracked, names.length ? `${names.join('\n')}\n` : '');
  return { dir, patch, untracked, untrackedFiles: names.length };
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

/**
 * Read-only files (git objects, some packages) refuse deletion on Windows until made writable. One that is refused after
 * that too is in use for a moment, by a virus scanner say.
 */
function removeFile(p) {
  try {
    unlinkSync(p);
  } catch (e) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
    chmodSync(p, 0o666);
    whenFree(() => unlinkSync(p));
  }
}

export const samePath = (a, b) => resolve(a).toLowerCase().split(sep).join('/') === resolve(b).toLowerCase().split(sep).join('/');
