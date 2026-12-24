// A stopped line opens without waiting: its after-merge steps get the next free place on a machine that several projects
// share, and checks the playbook names open it without an agent. The last tests run the real command against a made-up
// GitHub (testing/fake-github.mjs), in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-line-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
process.env.CREW_HOME = join(dir, 'home');

const { PRELOAD, answer, logged } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { withKey } = await import('../lib/import.mjs');
const { DEFAULT_CONFIG, fixMainKey, isOpenedNote, lineOpeners, openedNote } = await import('../lib/model.mjs');
const { lineOpening, othersRunning, plan } = await import('../lib/plan.mjs');
const { afterMergeNow, lineState, sinceLastRun } = await import('../lib/snapshot.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, ...over });
const [HEAD, OLD] = ['a'.repeat(40), 'b'.repeat(40)];

const task = (number, state) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5) });
const pr = (number, issue) => ({ number, issue, title: `pr ${number}`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [] });
const board = (repo, { issues = [], prs = [], runs = {}, afterMerge = null, machine } = {}) => ({ repo, now: NOW, issues, prs, deps: Object.fromEntries(issues.map((i) => [i.number, { state: 'OPEN' }])), runs, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge, machine });
const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue ?? ''}`);

// A fix has merged on top of the broken commit, which closed its task, and its steps are due.
const broken = { state: 'broken', sha: OLD, note: 'the build fails' };
const fixed = (over = {}) => ({ sha: HEAD, state: 'queued', at: ago(5), ref: null, earlier: null, line: broken, repairs: [{ number: 9, sha: OLD, closedAt: ago(6) }], ...over });

// ---- the next free place on the machine -----------------------------------------------------------------------------

/** What a project's engine writes for the others after a tick, as `recordRunning` in lib/state.mjs does. */
const record = (repo, p) => ({ repo, running: { agents: p.running.agents + p.running.starting, at: NOW, heartbeatMinutes: 30, ...p.running.counts } });
const working = (n) => ({ issues: Array.from({ length: n }, (_, k) => task(k + 1, 'in-progress')), runs: Object.fromEntries(Array.from({ length: n }, (_, k) => [k + 1, [{ role: 'worker', at: ago(30), ref: 'R', thread: 'T' }]])) });
/** The other project: `n` workers at work, and a task and a review that wait for a place. */
const busy = (n, machine) => {
  const w = working(n);
  return board('acme/busy', { ...w, issues: [...w.issues, task(20, 'ready'), task(21, 'in-review')], prs: [pr(31, 21)], machine });
};
const stoppedLine = (machine, over) => board('acme/stopped', { issues: [task(1, 'ready')], afterMerge: fixed(over), machine });
const many = cfg({ maxWorkers: 9, maxReviewers: 9 });

test('two projects on a full machine, one with a stopped line: its steps get the next free place, before the other\'s start and review', () => {
  const machine = (...others) => ({ maxAgents: 3, others });
  // Full: the stopped project finds no place, and says so beside its count.
  const waits = plan(stoppedLine(machine({ repo: 'acme/busy', running: { agents: 3, at: NOW } })), many);
  assert.deepEqual(kinds(waits), []);
  assert.deepEqual([waits.lineWaitsFor, waits.running.counts.lineWaits, waits.heartbeat], [['place'], true, 'run']);
  assert.match(waits.notes.join(' '), /The stopped line waits for a free place for an agent: the after-merge steps for aaaaaaa run in the next one on this machine/);

  // One of the other's agents ends, and that project looks first. It leaves the place, and wakes who it is for.
  const leaves = plan(busy(2, machine(record('acme/stopped', waits))), many);
  assert.deepEqual(kinds(leaves), []);
  assert.deepEqual([leaves.wake, leaves.heartbeat], [['acme/stopped'], 'run']);
  assert.match(leaves.notes.join(' '), /Held back for 1 other project\(s\) on this machine whose line is stopped.*review of #31, task #20\./);
  assert.equal(leaves.notes.join(' ').includes('acme/stopped'), false, 'a board may be public');
  // Without the claim it would have taken it.
  assert.deepEqual(kinds(plan(busy(2, machine({ repo: 'acme/stopped', running: { agents: 0, at: NOW } })), many)), ['review:21']);

  const takes = plan(stoppedLine(machine(record('acme/busy', leaves))), many);
  assert.deepEqual(kinds(takes), ['after-merge:']);
  assert.deepEqual([takes.lineWaitsFor, takes.running.counts.lineWaits], [[], undefined]);

  // From then on the other project goes on as before.
  assert.deepEqual(kinds(plan(busy(1, machine(record('acme/stopped', takes))), many)), ['review:21']);
});

test('one place is left for each stopped line, and what is free beyond that is used', () => {
  const claim = (repo) => ({ repo, running: { agents: 0, at: NOW, lineWaits: true } });
  assert.deepEqual(kinds(plan(busy(2, { maxAgents: 4, others: [claim('acme/stopped')] }), many)), ['review:21']);
  assert.deepEqual(kinds(plan(busy(2, { maxAgents: 4, others: [claim('acme/stopped'), claim('acme/also')] }), many)), []);
  // Two stopped lines do not wait for each other.
  assert.deepEqual(kinds(plan(stoppedLine({ maxAgents: 1, others: [claim('acme/also')] }), many)), ['after-merge:']);
  // The steps of a project whose line is not stopped are a start like any other.
  assert.deepEqual(kinds(plan(board('acme/fine', { afterMerge: fixed({ line: null }), machine: { maxAgents: 1, others: [claim('acme/stopped')] } }), many)), []);
});

test('a new agent for a rework that holds its place already takes it over, whoever waits', () => {
  const machine = { maxAgents: 1, others: [{ repo: 'acme/stopped', running: { agents: 0, at: NOW, lineWaits: true } }] };
  // Sent back since its worker began, so it is reworked while its task still counts as worked on.
  const rejected = { ...pr(31, 21), review: { state: 'FAILURE', at: ago(5) }, verdicts: [{ result: 'reject', at: ago(5) }] };
  const of = (state) => plan(board('acme/busy', { issues: [task(21, state)], prs: [rejected], runs: { 21: [{ role: 'worker', at: ago(300), ref: 'R' }] }, machine }), many);
  assert.deepEqual(kinds(of('in-review')), []);
  assert.deepEqual(kinds(of('in-progress')), ['rework:21']);
});

test('a place is left too when memory is what is short, and nothing is held once there is enough for both', () => {
  const machine = (free, lineWaits) => ({ minFreeGb: 4, needGb: { worker: 3, reviewer: 1, round: 1 }, load: { at: NOW, memoryAvailableGb: free, memoryTotalGb: 32, diskFreeGb: 100 }, others: [{ repo: 'acme/stopped', running: { agents: 0, at: NOW, ...(lineWaits ? { lineWaits } : {}) } }] });
  const waits = plan(stoppedLine(machine(3)), many);
  assert.deepEqual([waits.lineWaitsFor, waits.running.counts.lineWaits], [['place'], true]);
  assert.deepEqual(kinds(plan(busy(0, machine(5, true)), many)), []);
  assert.deepEqual(kinds(plan(busy(0, machine(5)), many)), ['review:21', 'start:20']);
  assert.deepEqual(kinds(plan(busy(0, machine(30, true)), many)), ['review:21', 'start:20']);
});

test('a place is claimed only for steps that other projects hold up, and only while the engine lives', () => {
  const full = { repo: 'acme/busy', running: { agents: 3, at: NOW } };
  // Held by its own limit, which no other project can make room under.
  const own = plan(stoppedLine({ maxAgents: 9, others: [full] }), cfg({ maxAgents: 0 }));
  assert.deepEqual([own.lineWaitsFor, own.running.counts.lineWaits], [['place'], undefined]);
  // Paused, or without a stopped line.
  assert.equal(plan(stoppedLine({ maxAgents: 3, others: [full], paused: { at: NOW } }), many).running.counts.lineWaits, undefined);
  assert.equal(plan(stoppedLine({ maxAgents: 3, others: [full] }, { line: null }), many).running.counts.lineWaits, undefined);
  const claim = (minutes) => othersRunning([{ repo: 'acme/stopped', running: { agents: 0, at: minutes == null ? null : ago(minutes), heartbeatMinutes: 30, lineWaits: true } }], 'acme/busy', Date.parse(NOW)).first;
  assert.deepEqual([claim(5), claim(120), claim(null)], [['acme/stopped'], undefined, undefined]);
});

// ---- checks that open the line --------------------------------------------------------------------------------------

const run = (name, state, over = {}) => ({ name, workflow: name, event: 'push', number: 1, sha: HEAD, state, ...over });
const named = (runs, over = {}) => fixed({ opening: { names: ['CI', 'Nightly'], owed: 'the deploy', runs }, ...over });
const FULL = { maxAgents: 1, others: [{ repo: 'acme/busy', running: { agents: 1, at: NOW } }] };
const opens = (afterMerge, machine = FULL) => plan(board('acme/stopped', { issues: [task(1, 'ready')], afterMerge, machine }), many);

test('the named checks open the line when green on the newest commit; not red, running, or green on an older commit only', () => {
  const green = opens(named([run('CI', 'green'), run('Nightly', 'green')]));
  assert.deepEqual(green.actions, [{ do: 'open-line', sha: HEAD, checks: ['CI', 'Nightly'], owed: 'the deploy' }]);
  assert.deepEqual(green.lineWaitsFor, []);
  const closed = {
    red: [[run('CI', 'green'), run('Nightly', 'failed')], ['place'], /do not open the stopped line: Nightly did not pass on aaaaaaa/],
    running: [[run('CI', 'green'), run('Nightly', 'pending')], ['place', 'checks'], /waits for checks on aaaaaaa: Nightly\. It opens without an agent/],
    'not begun': [[run('CI', 'green')], ['place', 'checks'], /waits for checks on aaaaaaa: Nightly\./],
    'green on an older commit only': [[run('CI', 'green', { sha: OLD }), run('Nightly', 'green', { sha: OLD })], ['place', 'checks'], /waits for checks on aaaaaaa: CI, Nightly\./],
    'not to be read': [null, ['place'], /cannot be read/],
  };
  for (const [what, [runs, waitsFor, note]] of Object.entries(closed)) {
    const p = opens(named(runs));
    assert.deepEqual([kinds(p), p.lineWaitsFor], [[], waitsFor], what);
    assert.match(p.notes.join(' '), note, what);
  }
});

test('of one workflow the newest run for a reason counts, and a red one for another reason keeps the line closed', () => {
  const state = (...runs) => lineOpening(named([run('Nightly', 'green'), ...runs]), Date.parse(NOW)).state;
  assert.equal(state(run('CI', 'green', { number: 2 }), run('CI', 'failed')), 'green');
  assert.equal(state(run('CI', 'green'), run('CI', 'failed', { number: 2 })), 'failed');
  assert.equal(state(run('CI', 'green', { number: 2 }), run('CI', 'failed', { event: 'schedule' })), 'failed');
});

test('while a place is free the steps run as before; checks that are green then need no agent', () => {
  assert.deepEqual(kinds(opens(named([]), {})), ['after-merge:']);
  assert.deepEqual(opens(named([]), {}).lineWaitsFor, ['checks']);
  assert.deepEqual(kinds(opens(named([run('CI', 'green'), run('Nightly', 'green')]), {})), ['open-line:']);
  // It starts no agent, so a pause does not hold it.
  assert.deepEqual(kinds(opens(named([run('CI', 'green'), run('Nightly', 'green')]), { paused: { at: NOW } })), ['open-line:']);
});

test('checks have no say on the commit found broken, while an agent runs its steps, without a stopped line, or when none are named', () => {
  const green = [run('CI', 'green'), run('Nightly', 'green')];
  const none = { 'the broken commit': { state: 'broken' }, 'queued again on it': { line: { ...broken, sha: HEAD } }, 'an agent at work': { state: 'running', ref: 'A' }, 'no stopped line': { line: { state: 'ok', sha: OLD } } };
  for (const [what, over] of Object.entries(none)) assert.equal(kinds(opens(named(green, over))).includes('open-line:'), false, what);
  const unnamed = opens(fixed({ opening: { names: [], owed: 'x', runs: [] } }));
  assert.deepEqual(kinds(unnamed), []);
  assert.match(unnamed.notes.join(' '), /names no checks/);
  // Steps that were reserved and never got an agent are nobody's.
  assert.deepEqual(kinds(opens(named(green, { state: 'running', reserved: true, at: ago(60) }))), ['open-line:']);
});

test('a playbook without the section plans and notes what it did before', () => {
  const p = opens(fixed(), {});
  assert.deepEqual(p.actions, [{ do: 'after-merge', sha: HEAD }]);
  assert.deepEqual([p.lineWaitsFor, p.notes.some((n) => /checks/.test(n))], [[], false]);
  assert.equal(lineOpeners(''), null);
  assert.equal(lineOpeners(undefined), null);
});

test('the section names workflows as list items, and what they do not cover on a line of its own', () => {
  assert.deepEqual(lineOpeners('These test the branch:\n\n- CI\n* `Nightly: all`\n- CI\n\nOwed: the deploy, clearing old previews\n'), { names: ['CI', 'Nightly: all'], owed: 'the deploy, clearing old previews' });
  assert.deepEqual(lineOpeners('When CI is green.'), { names: [], owed: 'every after-merge step those checks do not cover' });
});

test('steps recorded by checks open the line, but count as not run for the next run\'s brief', () => {
  const note = openedNote({ names: ['CI'], owed: 'the deploy' });
  assert.equal(note, 'line opened by checks; steps still owed: the deploy (green: CI)');
  assert.ok(isOpenedNote(note));
  const h = (sha, result, n = null) => ({ sha, marked: true, result, note: n, headline: sha });
  const history = [h('d', 'queued'), h('c', 'success', note), h('b', 'broken'), h('a', 'success')];
  assert.deepEqual(lineState(history), { state: 'ok', sha: 'c', note });
  assert.deepEqual(sinceLastRun(history, 'd'), { commits: [{ sha: 'd', headline: 'd' }, { sha: 'c', headline: 'c' }], since: 'b' });
});

// ---- against a made-up GitHub ---------------------------------------------------------------------------------------

const SLUG = 'acme/tools';
const AT = new Date(Date.now() - 5 * 60_000).toISOString();
const ran = (name, over = {}) => ({ id: 1, name, workflow_id: name, event: 'push', run_number: 1, head_sha: HEAD, head_branch: 'main', status: 'completed', conclusion: 'success', ...over });
const status = (state, description) => ({ context: { state, description } });
/** The task `crew fix-main` filed for a commit, which closed when its pull request merged. */
const repair = (sha, over = {}) => ({ number: 9, title: 'Fix main', state: 'CLOSED', labels: ['task', 'priority'], body: withKey('## Goal\n\nFix it.\n', fixMainKey(sha)), comments: [], createdAt: AT, updatedAt: AT, closedAt: AT, ...over });
const github = (branchRuns, over = {}) => ({
  sha: HEAD,
  branchRuns,
  workflows: ['CI', 'Other'].map((name) => ({ id: name, name })),
  config: { managerRounds: false, minStock: 0 },
  statuses: [{ context: 'crew/after-merge', state: 'pending', description: 'queued', created_at: AT, url: `https://api.example.test/repos/${SLUG}/statuses/${HEAD}` }],
  history: [{ oid: HEAD, messageHeadline: 'Fix it', status: status('PENDING', 'queued') }, { oid: OLD, messageHeadline: 'Break it', status: status('FAILURE', 'broken: the build fails') }],
  issues: [
    { number: 1, title: 'Playbook', labels: ['playbook'], body: '## After a merge\n\n1. Test it.\n2. Deploy it.\n\n## Opens the line\n\n- CI\n\nOwed: the deploy\n', comments: [], createdAt: AT, updatedAt: AT },
    { number: 12, title: 'Add the field', labels: ['task', 'ready'], body: '## Goal\n\nSomething small.\n', comments: [], createdAt: AT, updatedAt: AT },
    repair(OLD),
  ],
  prs: [],
  ...over,
});

const folder = join(dir, 'a project');
mkdirSync(folder);
for (const args of [['init', '-q'], ['remote', 'add', 'origin', `https://github.com/${SLUG}.git`]]) execFileSync('git', args, { cwd: folder });

let machines = 0;
/** The real command on a machine of its own, seeing `b`. `records` are other projects' records there. */
async function crew(b, args, { defaults = {}, records = {} } = {}) {
  const home = join(dir, `machine ${(machines += 1)}`);
  mkdirSync(join(home, 'projects'), { recursive: true });
  const [log, boardFile] = [join(home, 'gh.log'), join(home, 'board.json')];
  writeFileSync(boardFile, JSON.stringify(b));
  writeFileSync(join(home, 'defaults.json'), JSON.stringify(defaults));
  for (const [slug, r] of Object.entries(records)) writeFileSync(join(home, 'projects', `${slug.replace('/', '__')}.json`), JSON.stringify(r));
  const env = { ...process.env, CREW_HOME: home, FAKE_BOARD: boardFile, FAKE_LOG: log, FAKE_FREE_GB: '32' };
  const r = await new Promise((resolve) => execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, ...args], { cwd: folder, env, encoding: 'utf8' }, (e, out, err) => resolve({ code: e?.code ?? 0, out, err })));
  assert.equal(r.code, 0, r.err);
  return { home, out: JSON.parse(r.out), set: logged(log).filter((c) => c.args.some((a) => /\/statuses\/[0-9a-f]{40}$/.test(a)) && c.args.includes('POST')).map((c) => [c.args.find((a) => a.startsWith('repos/')).split('/').pop(), JSON.parse(c.input)]) };
}

describe('the commands', { concurrency: 4 }, () => {
  test('crew next plans it, and crew after-merge open records the steps as passed with the rest owed', async () => {
    const next = await crew(github([ran('CI')]), ['next']);
    assert.deepEqual(next.out.actions, [{ do: 'open-line', sha: HEAD, checks: ['CI'], owed: 'the deploy' }]);
    // The action names an older commit: what counts is the head as it is now.
    const { out, set } = await crew(github([ran('CI')]), ['after-merge', 'open', '--sha', OLD]);
    assert.deepEqual([out.opened, out.commit, out.checks, out.owed], [true, HEAD, ['CI'], 'the deploy']);
    assert.deepEqual(set, [[HEAD, { state: 'success', context: 'crew/after-merge', description: 'line opened by checks; steps still owed: the deploy (green: CI)' }]]);
  });

  test('crew next files the repair of a broken commit under a newer one once: not when a closed task was for it, or landed on top of it', async () => {
    const minutes = (n) => new Date(Date.now() - n * 60_000).toISOString();
    const OLDER = 'c'.repeat(40);
    const next = async (...repairs) => {
      const b = github([]);
      b.issues = [...b.issues.filter((i) => i.number !== 9), ...repairs];
      Object.assign(b.history[0], { committedDate: minutes(20) });
      Object.assign(b.history[1], { committedDate: minutes(60) });
      const { out, home } = await crew(b, ['next']);
      const asked = logged(join(home, 'gh.log')).filter((c) => c.args.some((a) => /state=all&labels=task/.test(a))).length;
      return [out.actions.filter((a) => a.do === 'fix-main').map((a) => a.sha), asked];
    };
    const closed = (sha, n, over) => repair(sha, { closedAt: minutes(n), updatedAt: minutes(n), ...over });
    const results = await Promise.all([
      next(),
      next(closed(OLD, 10)),
      // For the commit that broke first: merged on top of this one, or part of it already.
      next(closed(OLDER, 19)),
      next(closed(OLDER, 59)),
      // Anyone can put a key in an issue: only one by someone who may write here counts.
      next(closed(OLD, 10, { author: { __typename: 'User', login: 'stranger' } })),
      // An open one is known from the board, so nothing more is asked.
      next(repair(OLD, { state: 'OPEN', closedAt: null, labels: ['task', 'ready', 'priority'] })),
    ]);
    assert.deepEqual(results, [[[OLD], 1], [[], 1], [[], 1], [[OLD], 1], [[OLD], 1], [[], 0]]);
  });

  test('crew after-merge open refuses checks that are not green, and sets nothing', async () => {
    const { out, set } = await crew(github([ran('CI', { conclusion: 'failure' })]), ['after-merge', 'open', '--sha', HEAD]);
    assert.deepEqual([out.opened, out.why, set], [false, 'The checks on aaaaaaa are failed, not green.', []]);
  });

  test('crew after-merge open does nothing while no line is stopped', async () => {
    const b = github([ran('CI')]);
    b.history[1].status = status('SUCCESS', 'fine');
    const { out, set } = await crew(b, ['after-merge', 'open', '--sha', HEAD]);
    assert.deepEqual([out.opened, out.why, set], [false, 'No line is stopped that checks could open now.', []]);
  });

  test('crew next tells the other projects that its steps wait, and leaves a place and a wake for one that does', async () => {
    const other = (running, more = {}) => ({ 'acme/other': { running: { at: new Date().toISOString(), ...running }, ...more } });
    const defaults = { machine: { maxAgents: 1 } };
    const waits = await crew(github([]), ['next'], { defaults, records: other({ agents: 1 }) });
    assert.deepEqual([waits.out.actions, waits.out.lineWaitsFor], [[], ['place', 'checks']]);
    const kept = JSON.parse(readFileSync(join(waits.home, 'projects', 'acme__tools.json'), 'utf8'));
    assert.equal(kept.running.lineWaits, true);
    // Once a place is free its steps take it, and it claims none any more.
    const takes = await crew(github([]), ['next'], { defaults, records: other({ agents: 0 }) });
    assert.deepEqual([takes.out.actions, takes.out.lineWaitsFor], [[{ do: 'after-merge', sha: HEAD }], ['checks']]);
    assert.equal(JSON.parse(readFileSync(join(takes.home, 'projects', 'acme__tools.json'), 'utf8')).running.lineWaits, undefined);

    const fine = () => github([], { statuses: [], history: [] });
    for (const [runBy, woken] of [['program', true], ['thread', false]]) {
      const leaves = await crew(fine(), ['next'], { defaults, records: other({ agents: 0, lineWaits: true }, { runBy }) });
      assert.deepEqual(leaves.out.actions, []);
      assert.equal(existsSync(join(leaves.home, 'wakes', 'acme__other')), woken, runBy);
      assert.equal(JSON.stringify(leaves.out).includes('acme/other'), false);
    }
  });
});

const ctx = { slug: SLUG, root: null, R: ['-R', SLUG] };
/** How the checks stand as read from a GitHub with these runs; `stderr` is what it answers instead when asked for them. */
async function standing(branchRuns, stderr = null) {
  const b = github(branchRuns);
  const ask = async (_, args, { input } = {}) => (stderr && args.some((a) => a.includes('actions/runs')) ? { status: 1, stdout: '', stderr } : answer(b, args, input));
  return lineOpening(await afterMergeNow(ctx, DEFAULT_CONFIG, { body: b.issues[0].body }, { run: ask, sleep: async () => {} }), Date.now())?.state;
}

test('of GitHub\'s runs only a success on the head counts, started for the branch itself', async () => {
  const cases = [
    ['green', ran('CI')],
    ['green', ran('CI', { event: 'schedule' })],
    // GitHub gives a run its own name where the workflow sets `run-name`.
    ['green', ran('CI', { name: 'Tests of a commit' })],
    ['pending', ran('Other', { name: 'CI' })],
    ['failed', ran('CI', { conclusion: 'failure' })],
    ['failed', ran('CI', { conclusion: 'skipped' })],
    ['failed', ran('CI', { conclusion: 'cancelled' })],
    ['pending', ran('CI', { status: 'in_progress', conclusion: null })],
    ['pending', ran('CI', { head_sha: OLD })],
    ['pending', ran('Other')],
    ['pending', ran('CI', { event: 'pull_request_target' })],
    ['pending', ran('CI', { event: 'issue_comment' })],
    ['pending', ran('CI', { head_branch: 'other' })],
  ];
  for (const [state, r] of cases) assert.equal(await standing([r]), state, JSON.stringify(r));
});

test('a run that finishes is seen at the next read, and one that did not change costs nothing', async () => {
  let b = github([ran('CI', { status: 'in_progress', conclusion: null })]);
  let free = 0;
  const ask = async (_, args, { input } = {}) => {
    const r = answer(b, args, input);
    if (args.some((a) => a.includes('actions/')) && r.stdout.startsWith('HTTP/2.0 304')) free += 1;
    return r;
  };
  const state = async () => lineOpening(await afterMergeNow(ctx, DEFAULT_CONFIG, { body: b.issues[0].body }, { run: ask, sleep: async () => {} }), Date.now()).state;
  assert.equal(await state(), 'pending');
  free = 0;
  assert.deepEqual([await state(), free], ['pending', 2]);
  b = github([ran('CI')]);
  assert.equal(await state(), 'green');
});

test('a key that may not read the runs says so, and any other failure is one', async () => {
  assert.equal(await standing([], 'gh: Resource not accessible by integration (HTTP 403)'), 'unknown');
  await assert.rejects(standing([], 'gh: Server Error (HTTP 500)'));
});
