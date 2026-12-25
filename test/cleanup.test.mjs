import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { test } from 'node:test';
import { DIRTY, decide, fetchBesideOthers, isCrewWorktree, isT3Worktree, leftoversFolder, parseWorktrees, readBranchWork, removeTree, saveLeftovers, takenUp, taskOfBranch } from '../lib/cleanup.mjs';
import { CrewError, git } from '../lib/sh.mjs';

// ---- deciding --------------------------------------------------------------------------------------------------

const NOW = Date.parse('2026-12-19T12:00:00Z');
const hoursAgo = (h) => NOW - h * 3600_000;
const opts = { minAgeMinutes: 120, now: NOW, base: 'main' };

/** A worktree that passes every rule; each test changes one thing. */
const finished = (over = {}) => ({
  path: 'C:/Users/me/.t3/worktrees/proj/t3-abc',
  branch: 't/4-something',
  head: 'abcdef1234567890',
  main: false,
  dirty: false,
  createdMs: hoursAgo(5),
  inBase: true,
  ...over,
});
const one = (tree) => decide([tree], opts)[0];

test('the main checkout is kept', () => {
  const d = one(finished({ main: true }));
  assert.equal(d.remove, false);
  assert.match(d.reason, /main checkout/);
});

test('the checkout the command runs in is kept', () => {
  assert.equal(one(finished({ current: true })).remove, false);
});

test('a path outside .t3/worktrees/ is kept', () => {
  const d = one(finished({ path: 'C:/Users/me/Projects/proj-feature' }));
  assert.equal(d.remove, false);
  assert.match(d.reason, /not under \.t3\/worktrees/);
  assert.equal(isT3Worktree('C:\\Users\\me\\.T3\\Worktrees\\p\\x'), true, 'backslashes and case do not matter');
  assert.equal(isT3Worktree('C:/Users/me/.t3/worktrees-old/p'), false);
  assert.equal(isT3Worktree('C:/Users/me/my.t3/worktrees/p'), false);
});

test('a worktree in crew\'s own folder is decided on like one of T3 Code, and the reason for any other names both places', () => {
  const path = 'C:/Users/me/.crew/worktrees/acme__proj/abc';
  const own = (over = {}) => finished({ path, inCrewFolder: true, ...over });
  assert.equal(one(own()).remove, true);
  assert.equal(one(own({ createdMs: hoursAgo(1) })).remove, false);
  assert.equal(one(own({ locked: true })).remove, false);
  assert.equal(one(own({ dirty: true, branchPrs: [] })).remove, false);
  const d = one(finished({ path }));
  assert.equal(d.remove, false, 'the path alone does not say whose folder it is');
  assert.match(d.reason, /\.t3\/worktrees\/.*worktrees\/ in crew's own folder/);
});

test('crew\'s own worktrees are told by the folder they lie in, compared as the system compares paths', () => {
  const windows = (path, home = 'C:/Users/me/.crew') => isCrewWorktree(path, home, true);
  assert.equal(windows('C:/Users/me/.crew/worktrees/acme__proj/abc'), true);
  assert.equal(windows('c:\\users\\ME\\.Crew\\Worktrees\\acme__proj\\abc'), true, 'capitals and backslashes do not matter');
  assert.equal(windows('C:/Users/me\\.crew/worktrees\\abc', 'c:\\USERS\\me\\.crew\\'), true, 'nor does how the folder itself is written');
  assert.equal(windows('C:/Users/me/.crew/worktrees-old/abc'), false, 'a name that only begins the same');
  assert.equal(windows('C:/Users/me/.crew-old/worktrees/abc'), false);
  assert.equal(windows('C:/Users/me/.crew/worktrees'), false, 'the folder itself is no worktree');
  assert.equal(windows('C:/Users/me/.crew/worktrees/../leftovers/abc'), false);
  assert.equal(windows('C:/Users/me/.crew/versions/abc'), false);
  assert.equal(windows('C:/Users/me/worktrees/abc'), false);
  assert.equal(windows('D:/Users/me/.crew/worktrees/abc'), false, 'another drive');
  const linux = (path) => isCrewWorktree(path, '/home/me/.crew', false);
  assert.equal(linux('/home/me/.crew/worktrees/acme__proj/abc'), true);
  assert.equal(linux('/home/me/.crew/Worktrees/abc'), false, 'there capitals make another folder');
  assert.equal(linux('/home/me/.crew/worktrees-old/abc'), false);
});

test('a dirty worktree is kept, and so is one whose status is unknown', () => {
  const d = one(finished({ dirty: true }));
  assert.equal(d.remove, false);
  assert.match(d.reason, /modified or untracked/);
  assert.equal(one(finished({ dirty: undefined })).remove, false);
  assert.equal(one(finished({ error: 'git status failed in it' })).remove, false);
});

test('locked worktrees and ones whose folder is gone are kept', () => {
  assert.equal(one(finished({ locked: true })).remove, false);
  assert.equal(one(finished({ prunable: true })).remove, false);
});

test('HEAD contained in the base branch is removable', () => {
  const d = one(finished());
  assert.equal(d.remove, true);
  assert.match(d.reason, /abcdef1 is in origin\/main/);
  assert.equal(d.branch, 't/4-something');
});

test('HEAD not in the base branch with one merged pull request is removable', () => {
  const d = one(finished({ inBase: false, prs: [{ number: 6, state: 'closed', merged: true }] }));
  assert.equal(d.remove, true);
  assert.match(d.reason, /#6 merged/);
  assert.equal(one(finished({ inBase: false, prs: [{ number: 6, state: 'closed', merged: false }, { number: 7, state: 'closed', merged: true }] })).remove, true);
});

test('with an open pull request it is kept', () => {
  const d = one(finished({ inBase: false, prs: [{ number: 6, state: 'closed', merged: false }, { number: 8, state: 'open', merged: false }] }));
  assert.equal(d.remove, false);
  assert.match(d.reason, /#8 is still open/);
});

test('with no pull request it is kept', () => {
  const d = one(finished({ inBase: false, prs: [] }));
  assert.equal(d.remove, false);
  assert.match(d.reason, /no pull request/);
});

test('pull requests are asked for only when the answer depends on them', () => {
  const d = one(finished({ inBase: false }));
  assert.equal(d.remove, false);
  assert.equal(d.needsPullRequests, true);
  assert.equal(one(finished()).needsPullRequests, undefined);
  assert.equal(one(finished({ inBase: false, dirty: true })).needsPullRequests, undefined);
});

test('a worktree younger than the minimum age is kept even when every other rule holds', () => {
  const d = one(finished({ createdMs: hoursAgo(1) }));
  assert.equal(d.remove, false);
  assert.match(d.reason, /60 minutes ago/);
  assert.equal(one(finished({ createdMs: hoursAgo(1), inBase: false, prs: [{ number: 1, state: 'closed', merged: true }] })).remove, false);
  assert.equal(one(finished({ createdMs: undefined })).remove, false, 'an unknown age is never old enough');
  assert.equal(decide([finished({ createdMs: hoursAgo(1) })], { ...opts, minAgeMinutes: 0 })[0].remove, true);
});

// ---- a tree with changes left in it ----------------------------------------------------------------------------

/** A tree with changes left in it whose work is finished: its pull request merged, its task closed. */
const leftover = (over = {}) => finished({
  branch: 't/4-something',
  dirty: true,
  inBase: false,
  branchPrs: [{ number: 9, state: 'closed', merged: true, closes: [4] }],
  tasks: [{ number: 4, state: 'closed' }],
  ...over,
});

test('a tree with changes left in it is cleared, its changes saved first, once its pull request is merged and its task closed', () => {
  const d = one(leftover());
  assert.equal(d.remove, true);
  assert.equal(d.save, true, 'its changes are saved before it goes');
  assert.match(d.reason, /#9 merged, task #4 closed/);
  // A closed pull request counts as done too, and so does a task named only by the branch or only by "Closes".
  assert.equal(one(leftover({ branchPrs: [{ number: 9, state: 'closed', merged: false, closes: [] }] })).remove, true);
  assert.equal(one(leftover({ branch: 'feature', branchPrs: [{ number: 9, state: 'closed', merged: true, closes: [4] }] })).remove, true);
  // A clean tree is never marked for saving.
  assert.equal(one(finished()).save, undefined);
});

test('a tree with changes and an open pull request is kept, with the reason it has always given', () => {
  const d = one(leftover({ branchPrs: [{ number: 9, state: 'closed', merged: false, closes: [4] }, { number: 10, state: 'open', merged: false, closes: [4] }] }));
  assert.equal(d.remove, false);
  assert.ok(d.reason.startsWith(DIRTY), d.reason);
  assert.equal(DIRTY, "It has modified or untracked files: someone's work.");
  assert.match(d.reason, /#10 is still open/);
});

test('a tree with changes and no pull request is kept, with the reason it has always given', () => {
  const d = one(leftover({ branchPrs: [] }));
  assert.equal(d.remove, false);
  assert.ok(d.reason.startsWith(DIRTY), d.reason);
  assert.match(d.reason, /No pull request has its branch/);
  // HEAD in the base branch proves nothing for such a tree: an agent that died before its first commit looks like that.
  assert.equal(one(leftover({ branchPrs: [], inBase: true })).remove, false);
  assert.equal(one(leftover({ branch: null })).remove, false, 'without a branch nothing can show its work is done');
});

test('a tree with changes and an open task is kept, with the reason it has always given', () => {
  const d = one(leftover({ tasks: [{ number: 4, state: 'open' }] }));
  assert.equal(d.remove, false);
  assert.ok(d.reason.startsWith(DIRTY), d.reason);
  assert.match(d.reason, /#4 is still open/);
  // Every task counts: the one the branch is named after and the ones its pull requests close.
  assert.equal(one(leftover({ branchPrs: [{ number: 9, state: 'closed', merged: true, closes: [4, 5] }], tasks: [{ number: 4, state: 'closed' }, { number: 5, state: 'open' }] })).remove, false);
  assert.equal(one(leftover({ tasks: [] })).remove, false, 'a task whose state is unknown counts as open');
  assert.equal(one(leftover({ branch: 'feature', branchPrs: [{ number: 9, state: 'closed', merged: true, closes: [] }] })).remove, false, 'no task known: kept');
});

test('a locked tree with changes is kept, finished or not', () => {
  const d = one(leftover({ locked: true }));
  assert.equal(d.remove, false);
  assert.match(d.reason, /locked/);
});

test('a tree with changes is still kept while younger than the minimum age', () => {
  const d = one(leftover({ createdMs: hoursAgo(1) }));
  assert.equal(d.remove, false);
  assert.ok(d.reason.startsWith(DIRTY), d.reason);
});

test('a tree with changes asks GitHub about its branch, not its HEAD, and only when it must', () => {
  const d = one(leftover({ branchPrs: undefined, tasks: undefined }));
  assert.equal(d.remove, false);
  assert.equal(d.needsBranch, true);
  assert.equal(d.needsPullRequests, undefined);
  assert.equal(one(leftover({ branchPrs: undefined, locked: true })).needsBranch, undefined);
  assert.equal(one(leftover({ branchPrs: undefined, createdMs: hoursAgo(1) })).needsBranch, undefined);
  assert.equal(one(finished({ inBase: false })).needsBranch, undefined, 'a clean tree asks by HEAD, as before');
});

test('a tree that was to go stays when anything about it changed since it was looked at', () => {
  const note = { path: 'p', at: '2026-01-01T12:00:00.000Z', runs: [{ role: 'worker', issue: 7 }] };
  const before = { head: 'a', branch: 't/7-x', locked: false, createdMs: 5, status: ' M a.txt\n', note };
  assert.equal(takenUp(before, structuredClone(before)), null);
  assert.equal(takenUp({ ...before, note: null }, { ...before, note: null }), null);
  for (const [change, why] of [
    [{ head: 'b' }, /another commit or branch/],
    [{ branch: null }, /another commit or branch/],
    [{ locked: true }, /it was locked/],
    [{ createdMs: 6 }, /another folder was made/],
    [{ status: '' }, /files in it changed/],
    [{ note: { ...note, runs: [...note.runs, { role: 'rework', issue: 7 }] } }, /noted a run/],
    [{ note: null }, /noted a run/],
  ]) assert.match(takenUp(before, { ...before, ...change }), why);
  assert.match(takenUp(before, null), /could not be read again/);
});

test('the task of a branch is read from its name', () => {
  assert.equal(taskOfBranch('t/62-clear-a-tree', 't/'), 62);
  assert.equal(taskOfBranch('t/62', 't/'), 62);
  assert.equal(taskOfBranch('task/7-x', 'task/'), 7);
  assert.equal(taskOfBranch('t/62x-y', 't/'), null);
  assert.equal(taskOfBranch('feature/62-x', 't/'), null);
  assert.equal(taskOfBranch(null, 't/'), null);
});

test("GitHub's answer about a branch is read without forks or other repositories", () => {
  const repository = {
    pullRequests: { nodes: [
      { number: 9, state: 'MERGED', isCrossRepository: false, closingIssuesReferences: { nodes: [
        { number: 4, state: 'CLOSED', repository: { nameWithOwner: 'Someone/Demo' } },
        { number: 5, state: 'OPEN', repository: { nameWithOwner: 'someone/other' } },
      ] } },
      { number: 11, state: 'OPEN', isCrossRepository: true, closingIssuesReferences: { nodes: [] } },
      { number: 12, state: 'CLOSED', isCrossRepository: false, closingIssuesReferences: { nodes: [] } },
    ] },
    task: { number: 4, state: 'CLOSED' },
  };
  assert.deepEqual(readBranchWork({ data: { repository } }, 'someone/demo'), {
    branchPrs: [
      { number: 9, state: 'closed', merged: true, closes: [4] },
      { number: 12, state: 'closed', merged: false, closes: [] },
    ],
    tasks: [{ number: 4, state: 'closed' }],
  });
});

test("GitHub's answer about a branch is used when only the branch's task is missing, and not otherwise", () => {
  const missingTask = {
    data: { repository: { pullRequests: { nodes: [] }, task: null } },
    errors: [{ type: 'NOT_FOUND', path: ['repository', 'task'], message: 'Could not resolve to an Issue with the number of 900.' }],
  };
  const work = readBranchWork(missingTask, 'someone/demo');
  assert.deepEqual(work, { branchPrs: [], tasks: [] });
  // Such a tree is then kept for the reason it gives without any pull request.
  assert.match(one(leftover({ branch: 't/900-x', ...work })).reason, /No pull request has its branch/);
  assert.equal(readBranchWork({ data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'] }] }, 'someone/demo'), null);
  assert.equal(readBranchWork({ data: { repository: { pullRequests: { nodes: [] } } }, errors: [{ message: 'rate limited' }] }, 'someone/demo'), null);
  assert.equal(readBranchWork(null, 'someone/demo'), null);
});

test('reads git worktree list --porcelain', () => {
  const text = [
    'worktree C:/p/main', 'HEAD 111', 'branch refs/heads/main', '',
    'worktree C:/Users/me/.t3/worktrees/p/a', 'HEAD 222', 'branch refs/heads/t/3-x', 'locked', '',
    'worktree C:/Users/me/.t3/worktrees/p/b', 'HEAD 333', 'detached', 'prunable gitdir file points to non-existent location', '',
  ].join('\r\n');
  assert.deepEqual(parseWorktrees(text), [
    { path: 'C:/p/main', head: '111', branch: 'main', bare: false, locked: false, prunable: false, main: true },
    { path: 'C:/Users/me/.t3/worktrees/p/a', head: '222', branch: 't/3-x', bare: false, locked: true, prunable: false, main: false },
    { path: 'C:/Users/me/.t3/worktrees/p/b', head: '333', branch: null, bare: false, locked: false, prunable: true, main: false },
  ]);
});

// ---- removing --------------------------------------------------------------------------------------------------

/** Two throwaway folders: `tree` to remove, and `outside` holding a file that must survive. */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-cleanup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, 'tree');
  const outside = join(root, 'outside');
  mkdirSync(join(tree, 'a', 'b'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(tree, 'own.txt'), 'mine');
  writeFileSync(join(outside, 'keep.txt'), 'precious');
  return { tree, outside, keep: join(outside, 'keep.txt') };
}

/**
 * A real link to a file. A file symlink needs Developer Mode or admin rights on Windows; without them, a junction
 * pointing at the file is still a link to a file as far as the filesystem goes.
 */
function fileLink(target, link) {
  try {
    symlinkSync(target, link, 'file');
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
    symlinkSync(target, link, 'junction');
  }
}

test('removeTree removes a link to a directory without touching what it points to', (t) => {
  const { tree, outside, keep } = fixture(t);
  symlinkSync(outside, join(tree, 'node_modules'), 'junction');
  removeTree(tree);
  assert.equal(existsSync(tree), false);
  assert.equal(readFileSync(keep, 'utf8'), 'precious');
});

test('removeTree does the same for a link nested two folders deep', (t) => {
  const { tree, outside, keep } = fixture(t);
  symlinkSync(outside, join(tree, 'a', 'b', 'link'), 'junction');
  removeTree(tree);
  assert.equal(existsSync(tree), false);
  assert.equal(readFileSync(keep, 'utf8'), 'precious');
});

test('removeTree does the same for a link to a file', (t) => {
  const { tree, keep } = fixture(t);
  fileLink(keep, join(tree, 'a', 'keep-link.txt'));
  removeTree(tree);
  assert.equal(existsSync(tree), false);
  assert.equal(readFileSync(keep, 'utf8'), 'precious');
});

test('removeTree refuses a path that is itself a link, and deletes nothing', (t) => {
  const { tree, outside, keep } = fixture(t);
  const link = join(tree, 'a', 'to-outside');
  symlinkSync(outside, link, 'junction');
  assert.throws(() => removeTree(link), /is a link/);
  assert.equal(existsSync(link), true);
  assert.equal(readFileSync(keep, 'utf8'), 'precious');
  assert.equal(existsSync(join(tree, 'own.txt')), true);
});

test('removeTree refuses a path that does not exist', (t) => {
  const { tree } = fixture(t);
  assert.throws(() => removeTree(join(tree, 'nope')), /does not exist/);
  assert.equal(existsSync(join(tree, 'own.txt')), true);
});

test('removeTree refuses a path with fewer than three segments below its root', () => {
  // Paths that do not exist, so a broken guard could not delete anything: the message shows which check refused.
  const root = parse(tmpdir()).root;
  for (const p of [root, join(root, 'crew-no-such-folder'), join(root, 'crew-no-such-folder', 'me')]) {
    assert.throws(() => removeTree(p), /fewer than three segments/, p);
  }
  assert.throws(() => removeTree(''), /fewer than three segments/);
  assert.throws(() => removeTree(join(root, 'crew-no-such-folder', 'me', 'x')), /does not exist/);
});

test('removeTree refuses a file', (t) => {
  const { tree } = fixture(t);
  assert.throws(() => removeTree(join(tree, 'own.txt')), /not a directory/);
  assert.equal(existsSync(join(tree, 'own.txt')), true);
});

test('removeTree goes on when a file is in use for a moment, and any other refusal is thrown at once', (t) => {
  const { tree } = fixture(t);
  const real = fs.unlinkSync;
  t.after(() => {
    fs.unlinkSync = real;
    syncBuiltinESMExports();
  });
  /** From now on a delete is refused with `code`, as many times as this says. */
  const refuse = (code, times) => {
    let left = times;
    fs.unlinkSync = (p) => {
      if (left-- > 0) throw Object.assign(new Error(`${code}: made up`), { code });
      real(p);
    };
    syncBuiltinESMExports();
  };
  refuse('EIO', 1);
  assert.throws(() => removeTree(tree), { code: 'EIO' });
  assert.equal(existsSync(join(tree, 'own.txt')), true);
  for (const code of ['EPERM', 'EBUSY']) {
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, 'own.txt'), 'mine');
    refuse(code, 4);
    removeTree(tree);
    assert.equal(existsSync(tree), false, code);
  }
});

// ---- saving leftover changes -----------------------------------------------------------------------------------

test('leftover changes go to a folder named after the branch, never over one saved before', () => {
  const home = join('H:', 'me', '.crew');
  const taken = new Set();
  const first = leftoversFolder({ home, slug: 'someone/demo', branch: 't/4-something', exists: (p) => taken.has(p) });
  assert.equal(first.dir, join(home, 'leftovers', 'someone__demo', 't__4-something'));
  assert.equal(first.patch, join(first.dir, 'changes.patch'));
  assert.equal(first.untracked, join(first.dir, 'untracked.txt'));
  taken.add(first.dir);
  assert.equal(leftoversFolder({ home, slug: 'someone/demo', branch: 't/4-something', exists: (p) => taken.has(p) }).dir, `${first.dir}-2`);
  assert.equal(leftoversFolder({ home, slug: 'someone/demo', branch: 'a:b*c.', exists: () => false }).dir, join(home, 'leftovers', 'someone__demo', 'a_b_c_'));
});

test('saveLeftovers saves staged and unstaged changes as a patch that applies, and lists the untracked files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'crew-leftovers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const g = (...args) => git(args, { cwd: repo });
  g('init', '-q');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  g('config', 'core.autocrlf', 'false');
  g('config', 'commit.gpgsign', 'false'); // a throwaway repository: the machine's signing setup is not needed here
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  writeFileSync(join(repo, 'b.txt'), 'two\n');
  writeFileSync(join(repo, '.gitignore'), 'build/\n');
  g('add', '.');
  g('commit', '-q', '-m', 'start');
  writeFileSync(join(repo, 'a.txt'), 'one changed\n');
  g('add', 'a.txt'); // staged
  writeFileSync(join(repo, 'b.txt'), 'two changed\n'); // unstaged
  writeFileSync(join(repo, 'new file.txt'), 'new\n'); // untracked
  mkdirSync(join(repo, 'build'));
  writeFileSync(join(repo, 'build', 'out.js'), 'ignored');

  const where = leftoversFolder({ home: join(root, 'home'), slug: 'someone/demo', branch: 't/4-something' });
  const saved = saveLeftovers(repo, where);
  assert.equal(saved.untrackedFiles, 1);
  assert.equal(readFileSync(where.untracked, 'utf8'), 'new file.txt\n', 'ignored files are not listed, and the files themselves are not copied');
  const patch = readFileSync(where.patch, 'utf8');
  assert.match(patch, /one changed/);
  assert.match(patch, /two changed/);

  // The machine's settings do not change the patch.
  g('config', 'diff.noprefix', 'true');
  g('config', 'color.ui', 'always');
  const again = saveLeftovers(repo, leftoversFolder({ home: join(root, 'home'), slug: 'someone/demo', branch: 't/4-something' }));
  assert.equal(again.dir, `${where.dir}-2`, 'a second save does not overwrite the first');
  assert.equal(readFileSync(again.patch, 'utf8'), patch);

  // The patch brings a clean copy back to what the tree held.
  g('reset', '-q', '--hard', 'HEAD');
  g('apply', where.patch);
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one changed\n');
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8'), 'two changed\n');

  // A tree with only untracked files gets an empty patch and its list.
  g('reset', '-q', '--hard', 'HEAD');
  const only = saveLeftovers(repo, leftoversFolder({ home: join(root, 'home'), slug: 'someone/demo', branch: 't/5-other' }));
  assert.equal(readFileSync(only.patch, 'utf8'), '');
  assert.equal(readFileSync(only.untracked, 'utf8'), 'new file.txt\n');
});

test('saveLeftovers fails, and saves nothing that could pass for a patch, outside a git repository', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'crew-leftovers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const where = leftoversFolder({ home: join(root, 'home'), slug: 'someone/demo', branch: 't/4-x' });
  // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temporary folder.
  const before = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = root;
  t.after(() => (before === undefined ? delete process.env.GIT_CEILING_DIRECTORIES : (process.env.GIT_CEILING_DIRECTORIES = before)));
  assert.throws(() => saveLeftovers(root, where), /Could not save its changes/);
  assert.equal(existsSync(where.dir), false, 'the folder it made is gone again');
});

// ---- the fetch -------------------------------------------------------------------------------------------------

test('a fetch refused because of a ref\'s lock is tried again, a few times; any other refusal is reported at once', () => {
  const trying = (errors) => {
    const slept = [];
    let tries = 0;
    const run = () => fetchBesideOthers(() => {
      const e = errors[tries++];
      if (e) throw e;
      return 'fetched';
    }, { sleep: (ms) => slept.push(ms) });
    return { run, slept, tries: () => tries };
  };
  const locked = new CrewError("git fetch -q origin\nerror: cannot lock ref 'refs/remotes/origin/main': is at 1111111 but expected 2222222");
  const once = trying([locked]);
  assert.equal(once.run(), 'fetched');
  assert.deepEqual([once.tries(), once.slept.length], [2, 1]);
  const always = trying([locked, locked, locked, locked]);
  assert.throws(always.run, (e) => e === locked);
  assert.equal(always.tries(), 3);
  for (const other of [new CrewError('git fetch -q origin\nfatal: could not read from remote repository'), new TypeError('cannot lock ref')]) {
    const t = trying([other]);
    assert.throws(t.run, (e) => e === other);
    assert.deepEqual([t.tries(), t.slept], [1, []]);
  }
});
