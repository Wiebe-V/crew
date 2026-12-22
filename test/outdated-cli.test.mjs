// The real commands, where refusing is the point: `crew submit` on a branch that is out of date, `crew ready` and
// `crew task --ready` on criteria a worker cannot meet. Real git, in throwaway folders; only `gh` is a stand-in that
// answers just what these commands ask and logs every call. Pushes go to a bare repository next to the checkout.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-outdated-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { KIT, reworkBrief } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, marker } = await import('../lib/model.mjs');

const put = (name, text) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
const fake = put('gh.mjs', `
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const b = JSON.parse(readFileSync(process.env.FAKE_BOARD, 'utf8'));
const input = args.includes('-') ? readFileSync(0, 'utf8') : '';
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, input }) + '\\n');
const ok = (v) => { process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0); };
const [a, c] = args;
if (a === 'repo') ok('PRIVATE');
if (a === 'pr' && c === 'list') ok([]);
if (a === 'pr' && c === 'view') ok({ state: 'OPEN' });
if (a === 'pr' && c === 'create') ok('https://example.test/pr/50');
if (a === 'issue' && c === 'view') ok({ comments: b.comments ?? [] });
if (a === 'issue' && c === 'create') ok('https://example.test/issues/8');
if (a === 'issue') ok('');
if (c === 'graphql' && args.join(' ').includes('query IssueView')) ok({ data: { repository: { issueOrPullRequest: { number: 7, title: 'x', state: 'OPEN', url: 'u', author: { __typename: 'User', login: 'acme' }, labels: { nodes: [{ name: 'task' }] }, body: b.body ?? '', comments: { nodes: b.comments ?? [] } } } } });
if (c === 'graphql') ok({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'd'.repeat(40), file: { object: { text: '{}' } } } } } } });
process.stderr.write('unexpected request: ' + args.join(' '));
process.exit(1);
`);
const hook = put('preload.mjs', `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
for (const name of ['spawn', 'spawnSync']) {
  const real = cp[name];
  cp[name] = (cmd, args, opts) => (cmd === 'gh' ? real(process.execPath, [process.env.FAKE_GH, ...args], opts) : real(cmd, args, opts));
}
syncBuiltinESMExports();
`);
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
  writeFileSync(boardFile, JSON.stringify(board));
  // The origin is a folder, so the repository's name is given.
  const crew = (...args) =>
    new Promise((resolve) => {
      const env = { ...process.env, CREW_HOME: join(home, 'crew'), FAKE_GH: fake, FAKE_BOARD: boardFile, FAKE_LOG: log };
      execFile(process.execPath, ['--import', pathToFileURL(hook).href, `${KIT}/bin/crew.mjs`, ...args, '--repo', 'acme/tools'], { cwd, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
    });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).args.slice(0, 2).join(' ')) : []);
  return { git, commit, land, crew, calls, pushed: (b) => git('ls-remote', 'origin', `refs/heads/${b}`) !== '' };
}
const submit = (c) => c.crew('submit', '7', '--title', 'Change a', '--body-file', bodyFile);

describe('the commands, end to end', { concurrency: 4 }, () => {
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
    assert.ok(!c.calls().includes('pr create'));
    // Exactly what it said.
    c.git('merge', '-q', '--no-edit', 'origin/main');
    const yes = await submit(c);
    assert.equal(yes.code, 0, yes.err);
    assert.equal(c.pushed('t/7-change-a'), true);
    assert.ok(c.calls().includes('pr create'));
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
    for (const [args, change] of [[['ready', '7'], 'issue edit'], [['task', '--title', 'T', '--body-file', file, '--ready'], 'issue create']]) {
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
