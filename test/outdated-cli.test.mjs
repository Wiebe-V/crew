// The real commands, where refusing is the point: `crew submit` on a branch that is out of date, `crew ready` and
// `crew task --ready` on criteria a worker cannot meet. Real git, in throwaway folders; only `gh` is a stand-in that
// answers just what these commands ask and logs every call. Pushes go to a bare repository next to the checkout.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-outdated-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { KIT, reworkBrief } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, marker } = await import('../lib/model.mjs');

const put = (name, text) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
const bodyFile = put('body.md', '## What changed\n\nSomething.\n');

let made = 0;
/** A checkout with an origin that has `a.txt`, `b.txt` and `c.txt` on main, and what the commands need to run in it. */
function checkout(board = {}) {
  const home = join(dir, `machine ${(made += 1)}`);
  const origin = join(home, 'origin.git');
  const cwd = join(home, 'a checkout');
  mkdirSync(cwd, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', origin);
  const commit = (file, text) => {
    writeFileSync(join(cwd, file), text);
    git('add', '-A');
    git('commit', '-q', '-m', `Change ${file}`);
  };
  for (const f of ['a.txt', 'b.txt', 'c.txt']) commit(f, `${f}\n1\n2\n3\n4\n5\n`);
  git('push', '-q', 'origin', 'main');
  /** Another change lands on main at GitHub; the checkout does not know yet. */
  const land = (file, text) => {
    const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
    git('checkout', '-q', '--detach', 'origin/main');
    commit(file, text);
    git('push', '-q', 'origin', 'HEAD:main');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD~1');
    git('checkout', '-q', branch);
  };
  const log = join(home, 'gh.log');
  const boardFile = join(home, 'board.json');
  const task = { number: 7, title: 'x', labels: ['task'], body: board.body ?? '', comments: board.comments ?? [], updatedAt: '2026-06-01T12:00:00Z' };
  const below = { number: 40, title: 'Below', url: 'https://example.test/pr/40', headRefName: 't/6-below', headRefOid: 'e'.repeat(40), updatedAt: '2026-06-01T12:00:00Z' };
  writeFileSync(boardFile, JSON.stringify({ config: {}, issues: [task, ...(board.others ?? [])], prs: [below] }));
  // The origin is a folder, so the repository's name is given.
  const crew = (...args) =>
    new Promise((resolve) => {
      const env = { ...process.env, CREW_HOME: join(home, 'crew'), FAKE_BOARD: boardFile, FAKE_LOG: log };
      execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, ...args, '--repo', 'acme/tools'], { cwd, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
    });
  const words = ({ args }) => (args[1] === '-X' ? args.slice(2, 4).join(' ') : args.slice(0, 2).join(' '));
  const calls = () => logged(log).map(words);
  const opened = () => logged(log).filter((c) => words(c) === 'POST repos/acme/tools/pulls').map((c) => JSON.parse(c.input).body);
  return { git, commit, land, crew, calls, opened, pushed: (b) => git('ls-remote', 'origin', `refs/heads/${b}`) !== '' };
}
const submit = (c) => c.crew('submit', '7', '--title', 'Change a', '--body-file', bodyFile);

describe('the commands, end to end', { concurrency: 4 }, () => {
  test('crew submit refuses to leave out a task of the group it was claimed with, and closes each once it is named', async () => {
    const at = '2026-06-01T12:00:00Z';
    const other = (number, state) => ({ number, title: 'x', labels: ['task', state], body: '', comments: [], updatedAt: at });
    // #10 was put back to ready since: it is no longer part of the group.
    const claim = { body: `x ${marker('run', { role: 'worker', ref: 'w', also: [8, 9, 10], at })}`, createdAt: at, authorAssociation: 'OWNER' };
    const group = () => {
      const c = checkout({ comments: [claim], others: [other(8, 'in-progress'), other(9, 'in-progress'), other(10, 'ready')] });
      c.git('switch', '-q', '-c', 't/7-change-a');
      c.commit('a.txt', 'mine\n');
      return c;
    };
    const c = group();
    const no = await submit(c);
    assert.equal(no.code, 1);
    assert.match(no.err, /nothing was pushed: task #7 was given to you together with #8, #9, .*`--also 8,9`/);
    assert.equal(c.pushed('t/7-change-a'), false);
    const yes = await c.crew('submit', '7', '--also', '8,9', '--title', 'Change a', '--body-file', bodyFile);
    assert.equal(yes.code, 0, yes.err);
    assert.match(c.opened()[0], /Closes #7, #8, #9\n$/);
    // A description that closes them itself will do.
    const own = group();
    const named = await own.crew('submit', '7', '--title', 'Change a', '--text', 'Closes #7, closes #8 and #9.');
    assert.equal(named.code, 0, named.err);
    assert.deepEqual(JSON.parse(named.out).also, [8, 9]);
    assert.deepEqual(own.opened(), ['Closes #7, closes #8 and #9.']);
  });

  test('crew submit refuses a branch behind on a file it changed, says what to run, and takes it after that', async () => {
    const c = checkout();
    c.git('switch', '-q', '-c', 't/7-change-a');
    c.commit('a.txt', 'a.txt\n1\n2\n3\n4\nmine\n');
    // The same file, another line: it would merge cleanly, and is refused all the same.
    c.land('a.txt', 'theirs\n1\n2\n3\n4\n5\n');
    const no = await submit(c);
    assert.equal(no.code, 1);
    assert.match(no.err, /Not handed in.*out of date.*: a\.txt\.\nRun `git merge origin\/main`/);
    assert.equal(c.pushed('t/7-change-a'), false);
    assert.ok(!c.calls().includes('POST repos/acme/tools/pulls'));
    // Exactly what it said.
    c.git('merge', '-q', '--no-edit', 'origin/main');
    const yes = await submit(c);
    assert.equal(yes.code, 0, yes.err);
    assert.equal(c.pushed('t/7-change-a'), true);
    assert.ok(c.calls().includes('POST repos/acme/tools/pulls'));
  });

  test('crew submit takes a branch that is behind on other files only', async () => {
    const c = checkout();
    c.git('switch', '-q', '-c', 't/7-change-a');
    c.commit('a.txt', 'mine\n');
    c.land('b.txt', 'theirs\n');
    const r = await submit(c);
    assert.equal(r.code, 0, r.err);
  });

  test('crew submit leaves the files of the pull request a branch is stacked on out of it', async () => {
    const at = new Date().toISOString();
    const stackOn = { issue: 6, pr: 40, branch: 't/6-below', sha: 'e'.repeat(40) };
    const c = checkout({ comments: [{ body: marker('run', { role: 'worker', at, stackOn }), createdAt: at, authorAssociation: 'OWNER', author: { __typename: 'User', login: 'acme' } }] });
    c.git('switch', '-q', '-c', 't/6-below');
    c.commit('b.txt', 'below\n');
    c.git('push', '-q', 'origin', 'HEAD');
    c.git('switch', '-q', '-c', 't/7-above');
    c.commit('a.txt', 'above\n');
    c.land('b.txt', 'theirs\n');
    const yes = await submit(c);
    assert.equal(yes.code, 0, yes.err);
    c.land('a.txt', 'theirs too\n');
    const no = await submit(c);
    assert.equal(no.code, 1);
    assert.match(no.err, /changed there too: a\.txt\./);
  });

  const brief = (criterion) => `## Goal\n\nSomething.\n\n## Acceptance criteria\n\n- [ ] The page loads.\n- [ ] ${criterion}\n\n---\nDepends on: none\n`;

  test('crew ready and crew task --ready name a criterion a worker cannot meet alone, and go on with --force', async () => {
    const body = brief('The owner has approved the text.');
    const c = checkout({ body });
    const file = put('task.md', body);
    for (const [args, change] of [[['ready', '7'], 'PUT repos/acme/tools/issues/7/labels'], [['task', '--title', 'T', '--body-file', file, '--ready'], 'issue create']]) {
      const no = await c.crew(...args);
      assert.equal(no.code, 1, args[0]);
      assert.match(no.err, /needs approval or a signature by a person: "The owner has approved the text\."/);
      assert.match(no.err, /--force/);
      assert.ok(!c.calls().includes(change));
      const yes = await c.crew(...args, '--force');
      assert.equal(yes.code, 0, yes.err);
      assert.ok(c.calls().includes(change));
    }
    // A draft may still hold one, and a brief without any needs no --force.
    assert.equal((await c.crew('task', '--title', 'T', '--body-file', file)).code, 0);
    assert.equal((await checkout({ body: brief('It is fast.') }).crew('ready', '7')).code, 0);
  });
});

test('the worker of an outdated pull request is told to merge the base branch', async () => {
  const text = reworkBrief({ slug: 'o/r', public: false }, DEFAULT_CONFIG, { playbook: null, runs: {} }, { number: 31, sha: 'b'.repeat(40), verdicts: [] }, { number: 7, title: 'Change a' }, 'outdated');
  assert.match(text, /out of date.*merge `origin\/main` into the branch/);
  assert.match(text, /Do not rebase/);
});

test('a worker whose branch GitHub updated since its hand-in is told to pull first, whatever the rework is for', async () => {
  const [head, old] = ['b'.repeat(40), 'c'.repeat(40)];
  const at = (minute) => `2026-01-01T12:${minute}:00.000Z`;
  const text = (reason, over) => reworkBrief({ slug: 'o/r', public: false }, DEFAULT_CONFIG, { playbook: null, runs: {} }, { number: 31, sha: head, branch: 't/7-change-a', verdicts: [], ...over }, { number: 7, title: 'Change a' }, reason);
  const updates = [{ sha: old, for: 'review', at: at(20) }];
  const moved = /The branch moved on GitHub.*`git pull --no-rebase origin t\/7-change-a`.*before anything else/;
  for (const reason of ['review', 'conflict', 'outdated', 'checks']) {
    assert.match(text(reason, { updates }), moved, reason);
    assert.match(text(reason, { updates, handIns: [{ sha: 'older', at: at(10) }] }), moved, reason);
  }
  // Never updated, asked for on this very commit and not done, or handed in since, so the worker has it.
  for (const over of [{}, { updates: [{ sha: head, at: at(20) }] }, { updates, handIns: [{ sha: head, at: at(30) }] }]) assert.doesNotMatch(text('review', over), /moved on GitHub/);
});
