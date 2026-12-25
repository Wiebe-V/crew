// Which run a worktree was made for, from the agent's first command to `crew cleanup`: the real commands, real git and
// real worktrees in a throwaway folder. Only `gh` is a stand-in (testing/fake-github.mjs), and the clock of a cleanup
// can be set forward, since the age of a folder cannot be set back.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'crew-folders-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const home = join(dir, 'home');
process.env.CREW_HOME = home;

const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { folderNote, noteFolder, notePullRequest, noteRun } = await import('../lib/folders.mjs');
const { marker } = await import('../lib/model.mjs');

const later = join(dir, 'later.mjs');
// With ASKED set, crew stops once GitHub has said how the runs of the worktrees stand: it writes the file ASKED names, and goes
// on when `<that>.go` is there.
writeFileSync(later, `import cp from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const now = Date.now;
Date.now = () => now() + Number(process.env.LATER ?? 0) * 60_000;
const { spawnSync } = cp;
const { ASKED } = process.env;
if (ASKED) cp.spawnSync = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, opts);
  if (!String(opts?.input).includes('query Worktrees')) return r;
  writeFileSync(ASKED, '');
  for (const from = now(); !existsSync(ASKED + '.go') && now() - from < 300_000; ) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  return r;
};
syncBuiltinESMExports();
`);

const START = Date.now();
/** A time so many minutes after the test began. */
const at = (minutes) => new Date(START + minutes * 60_000).toISOString();
const said = (body, minutes) => ({ body, createdAt: at(minutes), authorAssociation: 'OWNER' });
const run = (role, minutes, data = {}) => [said(marker('run', { role, at: at(minutes), ...data }), minutes), said(marker('run', { role, at: at(minutes + 0.01), ref: 'agent', ...data }), minutes)];
const issue = (number, labels, comments = [], over = {}) => ({ number, title: `Task ${number}`, createdAt: at(-60), updatedAt: at(-1), labels, body: '## Goal\n\nSomething.\n', comments, ...over });
const pull = (number, task, sha, over = {}) => ({ number, title: `Change ${task}`, url: `https://example.test/pr/${number}`, body: `Closes #${task}`, headRefName: `t/${task}-x`, headRefOid: sha, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', createdAt: at(-30), updatedAt: at(-1), closingIssuesReferences: [{ number: task }], comments: [], ...over });

/** A project with an origin and a place for its worktrees, and the commands run in it. */
function project(name) {
  const cwd = join(dir, name, 'a checkout');
  const origin = join(dir, name, 'origin.git');
  const git = (args, at = cwd) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: at, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git(['init', '-q', '-b', 'main']);
  git(['remote', 'add', 'origin', origin]);
  git(['commit', '-q', '--allow-empty', '-m', 'Start']);
  git(['push', '-q', 'origin', 'main']);
  const tree = (id, folder = join(dir, name, '.t3', 'worktrees', 'tools')) => {
    const path = join(folder, id);
    git(['worktree', 'add', '-q', '--detach', path]);
    return path;
  };
  let calls = 0;
  const crew = (args, { board, cwd: where = cwd, minutes = 0, asked }) => {
    const file = join(dir, name, `board ${(calls += 1)}.json`);
    const log = `${file}.log`;
    writeFileSync(file, JSON.stringify(board));
    return new Promise((resolve, reject) => {
      const env = { ...process.env, FAKE_BOARD: file, FAKE_LOG: log, LATER: String(minutes), ...(asked ? { ASKED: asked } : {}) };
      execFile(process.execPath, ['--import', PRELOAD, '--import', pathToFileURL(later).href, `${KIT}/bin/crew.mjs`, ...args, '--repo', `acme/${name}`], { cwd: where, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => (e ? reject(new Error(err)) : resolve({ out, asked: logged(log) })));
    });
  };
  return { slug: `acme/${name}`, git, tree, crew };
}
const nameOf = (row) => row.path.replace(/\\/g, '/').split('/').pop();
const byName = (rows) => Object.fromEntries(rows.map((r) => [nameOf(r), r]));

test('from the first command in a worktree to its end: what is known of each folder, and which go', async () => {
  const p = project('tools');
  const trees = Object.fromEntries(['working', 'merged', 'reviewed', 'looked', 'unknown'].map((id) => [id, p.tree(id)]));
  const sha = p.git(['rev-parse', 'HEAD']);
  const before = {
    issues: [issue(12, ['task', 'in-progress'], run('worker', 0)), issue(13, ['task', 'in-progress'], run('worker', 0)), issue(15, ['task', 'in-review'], run('worker', -40))],
    prs: [pull(45, 15, sha, { comments: run('reviewer', 0, { sha }) })],
  };
  // Side by side, as agents start.
  await Promise.all([
    p.crew(['brief', 'worker', '12'], { board: before, cwd: trees.working }),
    p.crew(['brief', 'worker', '13'], { board: before, cwd: trees.merged }),
    p.crew(['brief', 'reviewer', '45'], { board: before, cwd: trees.reviewed }),
    // A brief printed for an agent to be started says nothing of the folder it is printed in.
    p.crew(['brief', 'worker', '12', '--start'], { board: before }),
    // Somebody who looks at the board in a worktree is not an agent with a brief.
    p.crew(['show', '12'], { board: before, cwd: trees.looked }),
  ]);
  const { path: _path, at: _at, runs } = folderNote(p.slug, trees.working);
  assert.deepEqual(runs.map(({ at: _t, ...r }) => r), [{ role: 'worker', issue: 12, run: at(0) }]);
  assert.deepEqual(folderNote(p.slug, trees.looked).runs, []);
  assert.equal(folderNote(p.slug, trees.unknown), null);

  p.git(['switch', '-q', '-c', 't/13-x'], trees.merged);
  p.git(['commit', '-q', '--allow-empty', '-m', 'Work'], trees.merged);
  writeFileSync(join(dir, 'body.md'), 'What changed.');
  await p.crew(['submit', '13', '--title', 'Work', '--body-file', join(dir, 'body.md')], { board: before, cwd: trees.merged });
  assert.equal(folderNote(p.slug, trees.merged).runs[0].pr, 50);

  // Five hours later: #13 merged, the review of #45 was done an hour ago, and #12 is still being worked on.
  const board = {
    issues: [before.issues[0], { ...before.issues[1], state: 'CLOSED', closedAt: at(250) }, before.issues[2]],
    prs: [
      { ...before.prs[0], comments: [...before.prs[0].comments, said(`No. ${marker('verdict', { sha, result: 'reject', at: at(240) })}`, 240)] },
      pull(50, 13, p.git(['rev-parse', 'HEAD'], trees.merged), { state: 'MERGED', createdAt: at(200), closedAt: at(250) }),
    ],
  };
  const dry = await p.crew(['cleanup', '--dry-run'], { board, minutes: 300 });
  const { wouldRemove, kept } = JSON.parse(dry.out);
  const go = byName(wouldRemove);
  const stay = byName(kept);
  assert.deepEqual(Object.keys(go).sort(), ['looked', 'merged', 'reviewed', 'unknown']);
  assert.deepEqual(Object.keys(stay).sort(), ['a checkout', 'working']);
  // Each says which run it belongs to, and why it goes or stays.
  assert.match(go.merged.run, /^worker on task #13 \(pull request #50\), started /);
  assert.match(go.merged.reason, /handed in pull request #50, which is merged/);
  assert.match(go.reviewed.run, /^reviewer of pull request #45, started /);
  assert.match(go.reviewed.reason, /its verdict is given/);
  assert.match(stay.working.run, /^worker on task #12, started /);
  assert.match(stay.working.why, /#12 is in progress, and its run has not ended/);
  for (const id of ['looked', 'unknown']) {
    assert.equal(go[id].run, 'none known');
    assert.match(go[id].reason, /^Its HEAD \w+ is in origin\/main\.$/);
  }

  const done = JSON.parse((await p.crew(['cleanup'], { board, minutes: 300 })).out);
  assert.equal(done.removed.length, 4);
  assert.deepEqual(Object.keys(trees).filter((id) => existsSync(trees[id])), ['working']);
  assert.equal(readdirSync(join(home, 'worktrees', 'acme__tools')).length, 1, 'what is gone is forgotten');
});

test('a worktree in crew\'s own folder stays while its run goes on, and goes once that has ended', async () => {
  const p = project('own');
  const folder = join(home, 'worktrees', 'acme__own');
  const [working, reviewed] = ['working', 'reviewed'].map((id) => p.tree(id, folder));
  const sha = p.git(['rev-parse', 'HEAD']);
  const board = {
    issues: [issue(12, ['task', 'in-progress'], run('worker', 0)), issue(15, ['task', 'in-review'], run('worker', -40))],
    prs: [pull(45, 15, sha, { comments: run('reviewer', 0, { sha }) })],
  };
  await p.crew(['brief', 'worker', '12'], { board, cwd: working });
  await p.crew(['brief', 'reviewer', '45'], { board, cwd: reviewed });
  // Both are clean, on a commit of the base branch and old enough: only what is noted of them tells them apart.
  const later = { ...board, prs: [{ ...board.prs[0], comments: [...board.prs[0].comments, said(`No. ${marker('verdict', { sha, result: 'reject', at: at(240) })}`, 240)] }] };
  const { removed, kept } = JSON.parse((await p.crew(['cleanup'], { board: later, minutes: 300 })).out);
  assert.deepEqual(removed.map(nameOf), ['reviewed']);
  assert.match(removed[0].reason, /its verdict is given/);
  assert.match(byName(kept).working.why, /#12 is in progress, and its run has not ended/);
  assert.deepEqual([working, reviewed].map((path) => existsSync(path)), [true, false]);
  // The notes lie beside the worktrees: the one of what is gone is forgotten, the other is still there.
  assert.equal(folderNote(p.slug, working).runs[0].issue, 12);
  assert.equal(readdirSync(folder).filter((f) => f.endsWith('.json')).length, 1);
});

test('a worktree in which an agent starts after the cleanup looked at the board, and before it moves folders, is kept', async () => {
  const p = project('late');
  const [taken, left] = ['taken', 'left'].map((id) => p.tree(id));
  const sha = p.git(['rev-parse', 'HEAD']);
  const board = { issues: [issue(12, ['task', 'in-progress'], run('worker', 200)), issue(15, ['task', 'in-review'], run('worker', -40))], prs: [pull(45, 15, sha, { comments: run('reviewer', 0, { sha }) })] };
  for (const cwd of [taken, left]) await p.crew(['brief', 'reviewer', '45'], { board, cwd });
  const over = { ...board, prs: [{ ...board.prs[0], comments: [...board.prs[0].comments, said(`No. ${marker('verdict', { sha, result: 'reject', at: at(240) })}`, 240)] }] };
  const asked = join(dir, 'late asked');
  const cleanup = p.crew(['cleanup'], { board: over, minutes: 300, asked });
  for (const from = Date.now(); !existsSync(asked); await new Promise((resolve) => setTimeout(resolve, 25))) assert.ok(Date.now() - from < 300_000, 'the cleanup never asked GitHub');
  // Both are to go by what it knows. The first command of an agent is its brief.
  await p.crew(['brief', 'worker', '12'], { board: over, cwd: taken });
  writeFileSync(`${asked}.go`, '');
  const { removed, kept } = JSON.parse((await cleanup).out);
  assert.deepEqual(removed.map(nameOf), ['left']);
  assert.match(byName(kept).taken.why, /a crew command noted a run in it, so somebody may use it/);
  assert.deepEqual([taken, left].map((path) => existsSync(path)), [true, false]);
  assert.equal(folderNote(p.slug, taken).runs.at(-1).issue, 12);
});

test('thirty worktrees cost GitHub one request, whatever runs they are of', async () => {
  const p = project('many');
  const sha = p.git(['rev-parse', 'HEAD']);
  const board = { issues: [], prs: [], steps: { [sha]: { state: 'SUCCESS', description: 'done', createdAt: at(60) } } };
  for (let i = 0; i < 30; i += 1) {
    const root = p.tree(`t${i}`);
    const [n, pr] = [100 + i, 200 + i];
    if (i < 10) noteRun({ slug: p.slug, root }, { role: 'worker', issue: n, run: at(0) });
    else if (i < 20) noteRun({ slug: p.slug, root }, { role: 'reviewer', pr, run: at(0) });
    else if (i < 23) noteRun({ slug: p.slug, root }, { role: 'after-merge', sha });
    // Commits of its own, so that its pull requests are asked for: with a run, and without.
    const own = i % 5 === 0;
    if (own) p.git(['commit', '-q', '--allow-empty', '-m', `Work ${i}`], root);
    board.issues.push(issue(n, ['task', 'in-progress'], run('worker', 0)));
    board.prs.push(pull(pr, n, own ? p.git(['rev-parse', 'HEAD'], root) : sha, { comments: [...run('reviewer', 0), said(marker('verdict', { result: 'approve', at: at(30) }), 30)] }));
  }
  const many = await p.crew(['cleanup', '--dry-run'], { board, minutes: 300 });
  const { wouldRemove, kept } = JSON.parse(many.out);
  assert.equal(wouldRemove.length + kept.length, 31);
  assert.equal(wouldRemove.filter((r) => r.run.startsWith('reviewer')).length, 10);
  assert.equal(wouldRemove.filter((r) => r.run.startsWith('worker')).length, 0);
  // The rest is about the project: its settings and whether it is public.
  const asked = many.asked.map((a) => a.args.join(' '));
  assert.equal(asked.filter((a) => a.includes('graphql')).length, 1, asked.join('\n'));
  assert.ok(asked.length <= 5, asked.join('\n'));
  assert.ok(!asked.some((a) => /commits\/|issues\/|pulls/.test(a)), asked.join('\n'));
});

test('a brief read again changes nothing, and a rework is noted anew each round', () => {
  const root = join(dir, '.t3', 'worktrees', 'tools', 'notes');
  mkdirSync(root, { recursive: true });
  const where = { slug: 'acme/notes', root };
  const runs = () => folderNote(where.slug, root).runs;
  noteRun(where, { role: 'worker', issue: 7, run: at(0) }, at(1));
  noteRun(where, { role: 'worker', issue: 7, run: at(0) }, at(5));
  noteFolder(where);
  assert.deepEqual(runs(), [{ role: 'worker', issue: 7, run: at(0), at: at(1) }]);
  notePullRequest(where, 7, 40);
  notePullRequest(where, 8, 41);
  noteRun(where, { role: 'rework', issue: 7, pr: 40 }, at(20));
  noteRun(where, { role: 'rework', issue: 7, pr: 40 }, at(90));
  assert.deepEqual(runs(), [{ role: 'worker', issue: 7, run: at(0), at: at(1), pr: 40 }, { role: 'rework', issue: 7, pr: 40, at: at(90) }]);
  // Somebody whose first command was another one reads a brief: the folder is still not that run's.
  const other = join(dir, '.t3', 'worktrees', 'tools', 'other');
  mkdirSync(other, { recursive: true });
  noteFolder({ slug: where.slug, root: other });
  noteRun({ slug: where.slug, root: other }, { role: 'worker', issue: 7, run: at(0) });
  assert.deepEqual(folderNote(where.slug, other).runs, []);
  // Git, the shell and Windows each write a folder their own way.
  if (process.platform === 'win32') assert.equal(folderNote(where.slug, root.toUpperCase().replace(/\\/g, '/')).runs.length, 2);
  // Only where T3 Code or crew puts worktrees: nothing else is ever cleared.
  noteRun({ slug: where.slug, root: dir }, { role: 'worker', issue: 7 });
  assert.equal(folderNote(where.slug, dir), null);
});
