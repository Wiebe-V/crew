import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { test } from 'node:test';
import { decide, isT3Worktree, parseWorktrees, removeTree } from '../lib/cleanup.mjs';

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
