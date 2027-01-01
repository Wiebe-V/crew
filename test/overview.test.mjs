// `crew overview`: the text is built from collected data by pure functions, so every case here is made up. Project
// records live on the machine; CREW_HOME points at a throwaway folder before crew's modules are loaded, so the real
// one stays out of the tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-overview-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { DEFAULT_CONFIG } = await import('../lib/model.mjs');
const { plan } = await import('../lib/plan.mjs');
const { boardView, jobReviewWord, overviewText, prReviewWord, projectRow, unreadableRow } = await import('../lib/overview.mjs');
const { readRecords, readState, writeState } = await import('../lib/state.mjs');
const { mainCheckout, rememberFolder } = await import('../lib/snapshot.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, ...over });

const task = (number, state) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5) });
const question = (number, title) => ({ number, title, kind: 'question', state: null, labels: ['needs-owner'], deps: [], area: [] });

/** A board as lib/snapshot.mjs reads it, run through the real planner, made into a row. */
function row({ repo = 'someone/app', issues = [], closed = [], runs = {}, config = {}, machine = {}, record = {}, needsALook = 0 } = {}) {
  const deps = Object.fromEntries([...issues.map((i) => [i.number, { state: 'OPEN' }]), ...closed.map((n) => [n, { state: 'CLOSED' }])]);
  const snap = { repo, now: NOW, issues, prs: [], deps, runs, releases: {}, playbook: null, afterMerge: null, machine: { limits: null, paused: null, starts: [], maxAgents: null, others: [], ...machine } };
  const c = cfg(config);
  return projectRow({ record: { repo, running: { agents: 0, at: ago(10) }, ...record }, cfg: c, snap, p: plan(snap, c), needsALook });
}

const text = (projects, machine = { maxAgents: null, running: 0, stale: [] }) => overviewText({ machine, projects, now: NOW });

test('a machine with no limit says so, with the agents running across its projects', () => {
  const out = text([row()], { maxAgents: null, running: 3, stale: [] });
  assert.match(out, /^This machine · 2026-01-01 12:00 UTC\n {2}No limit on agents across projects\. 3 agents running across its projects\./);
});

test('a machine at its limit says no project starts a new agent', () => {
  const out = text([row()], { maxAgents: 4, running: 4, stale: [] });
  assert.match(out, /Limit across projects: 4 agents\. 4 agents running across its projects: at the limit, so no project starts a new agent until one finishes\./);
  assert.match(text([row()], { maxAgents: 4, running: 1, stale: [] }), /1 agent running across its projects, room for 3 more\./);
});

test('a count too old to be believed is listed as not counted', () => {
  const out = text([row()], { maxAgents: 4, running: 0, stale: [{ repo: 'someone/dead', agents: 2, at: '2026-01-01T06:00:00.000Z' }] });
  assert.match(out, /Not counted: someone\/dead last counted 2 agents at 2026-01-01 06:00 UTC; its engine is not ticking\./);
});

test('a project shows its limits in force, what runs by kind, its last tick and its tasks', () => {
  const r = row({
    issues: [task(1, 'in-progress'), task(2, 'ready'), task(3, 'ready'), task(4, 'blocked'), task(5, 'in-review')],
    runs: { 1: [{ role: 'worker', at: ago(5) }] },
  });
  assert.deepEqual(r.running, { workers: 1, reviewers: 0, afterMerge: 0, managerRound: 0, agents: 1 });
  assert.deepEqual(r.tasks, { ready: 2, readyWaiting: 0, blocked: 1, inReview: 1 });
  const out = text([r]);
  assert.match(out, /\n\nsomeone\/app\n {2}Limits: workers 3, reviewers 2, agents in total none, tasks started per 24 hours none\n/);
  assert.match(out, / {2}Running: workers 1\/3, reviewers 0\/2, after-merge 0; 1 agents in total\n/);
  assert.match(out, / {2}Engine last ticked 2026-01-01 11:50 UTC, 10 minutes ago\n/);
  assert.match(out, / {2}Tasks: 2 ready, 1 blocked, 1 in review\n/);
  assert.match(out, / {2}Nothing waits on the owner\./);
  assert.doesNotMatch(out, /PAUSED|set on this machine|Needs a look/);
});

test('a project shows a running manager round, and the last one\'s line', () => {
  const runs = [{ reserved: true, at: ago(300) }, { begun: ago(300), thread: 't1', at: ago(299) }, { reserved: true, at: ago(15) }, { begun: ago(15), thread: 't2', at: ago(14) }];
  const done = [{ at: ago(240), note: 'made #12 ready', basis: null }];
  const deps = {};
  const snap = { repo: 'someone/app', now: NOW, issues: [task(1, 'blocked')], prs: [], deps, runs: {}, releases: {}, playbook: null, afterMerge: null, rounds: { runs, done }, machine: { limits: null, paused: null, starts: [], maxAgents: null, others: [] } };
  const r = projectRow({ record: { repo: 'someone/app', running: { agents: 1, at: ago(10) } }, cfg: cfg(), snap, p: plan(snap, cfg()), needsALook: 0 });
  assert.equal(r.running.managerRound, 1);
  const out = text([r]);
  assert.match(out, / {2}Running: workers 0\/3, reviewers 0\/2, after-merge 0, manager round 1; 1 agents in total\n/);
  assert.match(out, / {2}Manager round running, started 15 minutes ago/);
  assert.match(out, / {2}Last manager round ended 4 hours ago: made #12 ready\n/);
});

test('a ready task that waits for an open issue is counted as waiting', () => {
  const waiting = { ...task(2, 'ready'), deps: [9] };
  const r = row({ issues: [task(9, 'draft'), waiting] });
  assert.equal(r.tasks.readyWaiting, 1);
  assert.match(text([r]), /Tasks: 1 ready \(1 waiting for something\)/);
});

test('a paused project says since when and why', () => {
  const r = row({ machine: { paused: { at: '2026-01-01T09:30:00.000Z', reason: 'machine is busy' } } });
  assert.match(text([r]), /\n {2}PAUSED on this machine since 2026-01-01 09:30 UTC: machine is busy\. No agent is started; approved work still merges\.\n/);
});

test('a limit tightened on this machine shows the project\'s own beside it; one from the project does not', () => {
  const r = row({ config: { maxAgents: 4 }, machine: { limits: { workers: 1, agents: 2 } } });
  assert.deepEqual(r.limits.maxWorkers, { value: 1, project: 3, tightenedHere: true });
  assert.deepEqual(r.limits.maxReviewers, { value: 2, project: 2, tightenedHere: false });
  assert.match(
    text([r]),
    /Limits: workers 1 \(set on this machine; the project's own: 3\), reviewers 2, agents in total 2 \(set on this machine; the project's own: 4\), tasks started per 24 hours none/,
  );
  // A machine limit on what the project leaves unlimited.
  const open = row({ machine: { limits: { startsPerDay: 5 } } });
  assert.match(text([open]), /tasks started per 24 hours 5 \(set on this machine; the project's own: none\)/);
});

test('a project at its daily cap says when the next task may start', () => {
  const r = row({ config: { maxStartsPerDay: 1 }, machine: { starts: [ago(60)] } });
  assert.match(text([r]), /At its daily cap: 1 task started in the last 24 hours\. The next may start at 2026-01-02 11:00 UTC\./);
});

test('a project with a daily cap of 0 says that none may start, on the overview and on its board', () => {
  const config = { maxStartsPerDay: 0 };
  const words = /At its daily cap: 0 task(s|\(s\)) started in the last 24 hours\. None may start while the cap is 0\./;
  assert.match(text([row({ issues: [task(1, 'ready')], config })]), words);
  assert.match(renderBoard({ issues: [task(1, 'ready')], config }).text, words);
});

test('a project with two questions lists both by title, and the notes for the manager', () => {
  const r = row({ issues: [question(7, 'Which sender address should mails come from?'), question(8, 'May the old export go?')], needsALook: 2 });
  const out = text([r]);
  assert.match(out, / {2}Waiting on the owner \(2\)\n {4}#7 Which sender address should mails come from\?\n {4}#8 May the old export go\?\n/);
  assert.match(out, / {2}Needs a look: 2 issues with notes for the manager/);
});

test('a question that still waits for work is not listed as waiting on the owner until that work is done', () => {
  const waiting = { ...question(7, 'Which of the compared options?'), deps: [5] };
  const open = row({ issues: [task(5, 'in-progress'), waiting] });
  assert.deepEqual(open.questions, []);
  assert.match(text([open]), / {2}Nothing waits on the owner\./);
  assert.doesNotMatch(text([open]), /#7/);
  const done = row({ issues: [waiting], closed: [5] });
  assert.match(text([done]), / {2}Waiting on the owner \(1\)\n {4}#7 Which of the compared options\?/);
});

test('a project whose engine never ticked here says so', () => {
  const r = row({ record: { running: undefined } });
  assert.equal(r.lastTick, null);
  assert.match(text([r]), /The engine has not ticked on this machine\./);
});

test('a project that could not be read is listed with the reason, and the others still are', () => {
  const out = text([unreadableRow({ repo: 'someone/gone' }, 'Could not resolve to a Repository with the name \'someone/gone\'.'), row({ repo: 'someone/fine' })]);
  assert.match(out, /\n\nsomeone\/gone\n {2}Could not be read: Could not resolve to a Repository with the name 'someone\/gone'\.\n\nsomeone\/fine\n {2}Limits:/);
});

test('a machine without any project record says how one comes to be', () => {
  assert.match(text([]), /This machine has no record of any project yet\./);
});

// ---- the records behind it ---------------------------------------------------------------------------------------

test('a broken record is listed as broken instead of stopping the listing', () => {
  writeState('someone/whole', { thread: 'T1' });
  mkdirSync(join(home, 'projects'), { recursive: true });
  writeFileSync(join(home, 'projects', 'someone__torn.json'), '{"running": {"agen');
  const records = readRecords();
  assert.equal(records.find((r) => r.repo === 'someone/whole').thread, 'T1');
  assert.match(records.find((r) => r.repo === 'someone/torn').broken, /not valid JSON/);
  rmSync(join(home, 'projects', 'someone__torn.json'));
});

test('a command run in a worktree saves the project\'s main checkout, and leaves the rest of the record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-overview-repo-'));
  try {
    const main = join(dir, 'main project');
    const git = (args, cwd = main) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    mkdirSync(main);
    git(['init', '-q']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'start']);
    const tree = join(dir, 'a worktree');
    git(['worktree', 'add', '-q', '--detach', tree]);
    const expected = git(['rev-parse', '--show-toplevel']).trim();
    assert.equal(mainCheckout(tree), expected);

    writeState('someone/remembered', { thread: 'T9' });
    assert.equal(rememberFolder({ slug: 'someone/remembered', root: tree, ownFolder: true }), expected);
    assert.deepEqual(readState('someone/remembered'), { thread: 'T9', folder: expected });

    // --repo names another repository than the folder's: the folder is not that project's.
    rememberFolder({ slug: 'someone/elsewhere', root: tree, ownFolder: false });
    assert.equal(readState('someone/elsewhere').folder, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a second clone leaves the recorded folder as it is, until that is gone or no longer the project\'s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-overview-clones-'));
  try {
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const checkout = (name) => {
      const path = join(dir, name);
      mkdirSync(path);
      git(path, 'init', '-q');
      git(path, 'remote', 'add', 'origin', 'https://github.com/Someone/Cloned.git');
      return git(path, 'rev-parse', '--show-toplevel');
    };
    const slug = 'someone/cloned';
    const run = (root) => (rememberFolder({ slug, root, ownFolder: true }), readState(slug).folder);
    const [usual, second, third] = ['usual', 'second', 'third'].map(checkout);
    assert.equal(run(usual), usual);
    assert.equal(run(second), usual);
    rmSync(usual, { recursive: true, force: true });
    assert.equal(run(second), second);
    git(second, 'remote', 'set-url', 'origin', 'https://github.com/someone/else.git');
    assert.equal(run(third), third);
    // Still there, but no checkout any more.
    rmSync(join(third, '.git'), { recursive: true, force: true });
    assert.match(run(checkout('fourth')), /fourth$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- `crew board`: a review reserved with no reviewer is shown apart ---------------------------------------------

const pr = (number, issue, over = {}) => ({ number, issue, title: `pr ${number}`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over });
const pending = (number, issue, run) => pr(number, issue, { review: { state: 'PENDING', at: run.at }, reviewRuns: [{ role: 'reviewer', sha: `sha${number}`, ...run }] });
const boardPlan = ({ issues = [], prs = [], jobs = {} }) => {
  const deps = Object.fromEntries(issues.map((i) => [i.number, { state: 'OPEN' }]));
  return plan({ now: NOW, issues, prs, deps, runs: {}, releases: {}, jobs, playbook: null, afterMerge: null }, cfg());
};

test('the board shows a review reserved with no reviewer apart from one being reviewed, and one whose reservation lapsed as waiting', () => {
  const prs = [pending(10, 1, { ref: null, at: ago(3) }), pending(11, 2, { ref: 'R1', thread: 'T1', at: ago(3) }), pending(12, 3, { ref: null, at: ago(30) }), pr(13, 4)];
  const p = boardPlan({ issues: [task(1, 'in-review'), task(2, 'in-review'), task(3, 'in-review'), task(4, 'in-review')], prs });
  assert.deepEqual(
    prs.map((x) => prReviewWord(x, p)),
    ['reserved, no reviewer yet · freed if none starts', 'being reviewed', 'waiting for a reviewer (a reservation got none)', 'waiting for a reviewer'],
  );
  assert.equal(prReviewWord(pr(14, 5, { review: { state: 'SUCCESS', at: ago(1) } }), p), 'approved');
  // Reserved only halfway: the status alone, without a run marker.
  const alone = [pr(10, 1, { review: { state: 'PENDING', at: ago(3) } }), pr(11, 2, { review: { state: 'PENDING', at: ago(30) } })];
  const half = boardPlan({ issues: [task(1, 'in-review'), task(2, 'in-review')], prs: alone });
  assert.deepEqual(alone.map((x) => prReviewWord(x, half)), ['reserved, no reviewer yet · freed if none starts', 'waiting for a reviewer (a reservation got none)']);
});

test('the board shows a pull request handed in again on its rejected commit as waiting for a reviewer', () => {
  const rejected = { review: { state: 'FAILURE', at: ago(30) }, verdicts: [{ result: 'reject', sha: 'sha10', at: ago(30) }] };
  const p = boardPlan({});
  assert.equal(prReviewWord(pr(10, 1, rejected), p), 'sent back (round 1)');
  assert.equal(prReviewWord(pr(10, 1, { ...rejected, handIns: [{ sha: 'sha10', at: ago(5) }] }), p), 'handed in again, waiting for a reviewer');
});

test('the board shows a job review reserved with no reviewer apart from one being reviewed', () => {
  const report = { result: 'done', at: ago(40) };
  const record = (run) => ({ reports: [report], verdicts: [], reviewRuns: [{ role: 'reviewer', report: report.at, ...run }], reviewCleared: [] });
  const job = (n) => ({ ...task(n, 'in-review'), job: true, labels: ['task', 'job', 'in-review'] });
  const jobs = { 1: record({ ref: null, at: ago(3) }), 2: record({ ref: 'R1', at: ago(3) }), 3: record({ ref: null, at: ago(30) }) };
  const p = boardPlan({ issues: [job(1), job(2), job(3)], jobs });
  assert.deepEqual(
    [1, 2, 3].map((n) => jobReviewWord(n, jobs[n], p)),
    ['reserved, no reviewer yet · freed if none starts', 'being reviewed', 'waiting for a reviewer (a reservation got none)'],
  );
  assert.equal(jobReviewWord(4, { reports: [] }, p), 'no report');
});

// ---- `crew board`: the whole board, rendered ------------------------------------------------------------------------

/** `crew board` for a made-up board, as the command renders it once it has read GitHub. */
function renderBoard({ issues = [], prs = [], afterMerge = null, config = {} }) {
  const deps = Object.fromEntries(issues.map((i) => [i.number, { state: 'OPEN' }]));
  const snap = { repo: 'someone/app', now: NOW, issues, prs, deps, runs: {}, releases: {}, jobs: {}, playbook: null, afterMerge, machine: { limits: null, paused: null, starts: [], maxAgents: null, others: [] } };
  const c = { ...cfg(config), source: { from: 'branch', branch: 'main', sha: 'abc1234', at: NOW } };
  return boardView({ ctx: { slug: 'someone/app', public: false }, cfg: c, snap, p: plan(snap, c), done: [], answered: [], flagged: [], engine: { thread: null }, isProtected: true });
}

test('the board shows a task labelled in review with no open pull request, says what is wrong, and does not throw', () => {
  const { board, text } = renderBoard({ issues: [task(7, 'in-review'), task(8, 'in-review')], prs: [pr(20, 8)] });
  assert.deepEqual(board.inReview, [
    { number: 7, title: 'task 7', pullRequest: null, review: 'in review, but no open pull request · the engine releases it to ready' },
    { number: 8, title: 'task 8', pullRequest: 20, review: 'waiting for a reviewer' },
  ]);
  assert.match(text, /^In review \(2\)\n {2}#7 task 7 · in review, but no open pull request · the engine releases it to ready\n {2}#8 task 8 · PR #20 waiting for a reviewer$/m);
  assert.doesNotMatch(text, /PR #\?/);
});

test('the board shows a task\'s and a mission\'s own pull request, not a newer one from a fork that names it', () => {
  const approved = { review: { state: 'SUCCESS', at: ago(1) } };
  const mission = { ...task(2, 'in-review'), mission: true, labels: ['task', 'mission', 'in-review'] };
  const prs = [pr(21, 2, { fork: true }), pr(11, 1, { fork: true }), pr(20, 2, approved), pr(10, 1, approved)];
  const { board, text } = renderBoard({ issues: [task(1, 'in-review'), mission], prs });
  assert.match(text, /^ {2}#1 task 1 · PR #10 approved$/m);
  assert.equal(board.missions[0].pullRequest, 20);
  assert.doesNotMatch(text.split('\nNotes\n')[0], /PR #[12]1/);
});

test('the board takes no pull request from a fork for the work of a task that has none of its own', () => {
  const prs = [pr(11, 1, { fork: true }), pr(12, 2, { fork: true }), pr(13, 3, { fork: true })];
  const { board, text } = renderBoard({ issues: [task(1, 'in-progress'), task(2, 'in-review'), task(3, 'ready')], prs });
  assert.equal([...board.working, ...board.reserved].find((t) => t.number === 1).pullRequest ?? null, null);
  assert.doesNotMatch(text, /reworking/);
  assert.match(text, /^ {2}#2 task 2 · in review, but no open pull request/m);
  assert.deepEqual(board.ready.map((t) => t.number), [3]);
});

test('a draft pull request left behind that does not close its task leaves the task under ready or drafts', () => {
  const left = (number, issue) => pr(number, issue, { isDraft: true, issues: [issue], closes: [] });
  const issues = [task(1, 'ready'), task(2, 'draft')];
  const { board } = renderBoard({ issues, prs: [left(10, 1), left(11, 2)] });
  assert.deepEqual([board.ready, board.drafts, board.inReview].map((l) => l.map((t) => t.number)), [[1], [2], []]);
  // One that does close it is its work, also behind a draft left earlier.
  const closing = renderBoard({ issues, prs: [left(10, 1), pr(12, 1, { issues: [1], closes: [1] }), pr(13, 2, { isDraft: true, issues: [2], closes: [2] })] }).board;
  assert.deepEqual(closing.inReview.map((t) => [t.number, t.pullRequest]), [[1, 12], [2, 13]]);
  assert.deepEqual([closing.ready, closing.drafts], [[], []]);
});

test('the board shows the review a task asks for, on every task whose body it reads', () => {
  const asks = (number, state, review) => ({ ...task(number, state), review });
  const { board, text } = renderBoard({ issues: [asks(1, 'ready', 'run'), asks(2, 'blocked', 'read'), asks(3, 'in-review', 'run'), asks(4, 'in-progress', 'run'), task(5, 'ready')], prs: [pr(20, 3)] });
  assert.match(text, /^ {2}#1 task 1 · starts on the next tick · asks for a review that runs the checks$/m);
  assert.match(text, /^ {2}#2 task 2 · asks for a review by reading$/m);
  assert.match(text, /^ {2}#3 task 3 · PR #20 waiting for a reviewer · asks for a review that runs the checks$/m);
  assert.match(text, /^ {2}#4 task 4.* · asks for a review that runs the checks$/m);
  assert.match(text, /^ {2}#5 task 5 · starts on the next tick$/m);
  assert.equal(board.ready.find((t) => t.number === 1).asksReview, 'run');
  assert.equal('asksReview' in board.ready.find((t) => t.number === 5), false);
});

test('the board shows the note on after-merge steps that succeeded, and nothing for steps without one', () => {
  const sha = 'c'.repeat(40);
  const shown = (line) => renderBoard({ afterMerge: { sha, state: 'success', at: ago(5), line } });
  const { board, text } = shown({ state: 'ok', sha, note: 'old images not removed: the disk was busy' });
  assert.deepEqual(board.afterMergeNote, { sha, note: 'old images not removed: the disk was busy' });
  assert.match(text, /^After-merge steps for ccccccc succeeded, with a note: old images not removed: the disk was busy$/m);
  for (const line of [{ state: 'ok', sha, note: null }, null]) {
    const none = shown(line);
    assert.equal(none.board.afterMergeNote, null);
    assert.doesNotMatch(none.text, /with a note/);
  }
  assert.equal(renderBoard({}).board.afterMergeNote, null);
});
