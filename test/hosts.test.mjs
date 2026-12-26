// Other machines the crew's agents may run on (`machine.hosts`): the settings, where the planner sends each agent, the
// limits, and what an action for a host carries. Every host, project and board here is made up. CREW_HOME points at a
// throwaway folder before crew's modules are loaded.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-hosts-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { DEFAULT_CONFIG, runsAnywhere, runsOnMain } = await import('../lib/model.mjs');
const { HOST_DOWN_MINUTES, othersRunning, plan, requiredChecksState, roundState } = await import('../lib/plan.mjs');
const { hostNamed, hostTag, inheritedTag, readHosts } = await import('../lib/hosts.mjs');
const { KIT, reviewerBrief, roundBrief, withHostMessages, workerBrief } = await import('../lib/briefs.mjs');
const { machineHosts, machineLoad, markHost, recordRunning } = await import('../lib/state.mjs');
const { boardView, overviewText, projectRow } = await import('../lib/overview.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const REPO = 'acme/tools';
const ctx = { slug: REPO, public: false };
// Without bundles (test/plan.test.mjs), which would put together what is counted here one by one.
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, maxTasksPerWorker: 1, ...over });

const TAG = 'aaaaaaaaaaaa';
const MODEL = { provider: 'agent-there', model: 'big', effort: 'high' };
const ALL = ['worker', 'reviewer', 'round'];
/** A host as lib/state.mjs gives it: `project` is what it says about this project. */
const host = (over = {}, project = {}) => ({
  name: 'box', environmentId: 'env-box', crew: '/opt/crew tools/bin/crew.mjs', maxAgents: 10, tag: TAG, down: null,
  models: { worker: MODEL, reviewer: { ...MODEL, model: 'small' }, manager: { ...MODEL, model: 'wise' } },
  projects: { [REPO]: { projectId: 'proj-there', roles: ALL, ...project } }, ...over,
});

const task = (number, state, over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5), createdAt: ago(900), ...over });
const pr = (number, issue, over = {}) => ({ number, issue, issues: [issue], title: `pr ${number}`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over });
const worker = (n, tag = null, over = {}) => ({ role: 'worker', at: ago(5), ref: `agent-${n}`, thread: `thread-${n}`, ...(tag ? { host: tag } : {}), ...over });
const snap = ({ issues = [], hosts = [host()], machine = {}, ...over } = {}) => ({
  repo: REPO, now: NOW, issues, prs: [], deps: Object.fromEntries(issues.map((i) => [i.number, { state: 'OPEN' }])), runs: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null,
  ...over, machine: { ...(hosts ? { hosts } : {}), ...machine },
});
/** Where each action goes: `start:1@box`, or `start:1` for here. */
const where = (p) => p.actions.map((a) => `${a.do}:${a.pr ?? a.issue ?? ''}${a.host ? `@${a.host}` : ''}`);
const started = (over, config) => where(plan(snap(over), cfg(config)));
const ready = (...numbers) => numbers.map((n) => task(n, 'ready'));

// ---- the settings ---------------------------------------------------------------------------------------------------

const setting = ({ tag, down, ...h } = host()) => h;

test('good settings are taken as they are, and none at all are no hosts', () => {
  assert.deepEqual(readHosts(undefined), []);
  const full = { ...setting(), minFreeGb: 3.5, until: '2027-01-31' };
  assert.deepEqual(readHosts([full]), [full]);
  assert.equal(readHosts([{ ...full, until: '2027-01-31T18:00:00Z', models: undefined }]).length, 1);
});

test('a wrong setting is refused with a message that names it', () => {
  const inProject = (over) => ({ projects: { [REPO]: { projectId: 'p', roles: ['worker'], ...over } } });
  const cases = [
    [{ name: '' }, 'machine.hosts[0].name'],
    [{ environmentId: 7 }, 'machine.hosts[0].environmentId'],
    [{ crew: undefined }, 'machine.hosts[0].crew'],
    [{ crew: 'a"b' }, 'machine.hosts[0].crew'],
    [{ maxAgents: undefined }, 'machine.hosts[0].maxAgents'],
    [{ maxAgents: 'four' }, 'machine.hosts[0].maxAgents'],
    [{ minFreeGb: -1 }, 'machine.hosts[0].minFreeGb'],
    [{ until: 'next week' }, 'machine.hosts[0].until'],
    [{ until: '2027-02-31' }, 'machine.hosts[0].until'],
    [{ models: { worker: { provider: 'x' } } }, 'machine.hosts[0].models.worker'],
    [{ projects: { [REPO]: { projectId: 'p', roles: ALL, models: { worker: { provider: 'x' } } } } }, `machine.hosts[0].projects["${REPO}"].models.worker`],
    [{ maxAgent: 3 }, 'machine.hosts[0].maxAgent '],
    [{ projects: undefined }, 'machine.hosts[0].projects'],
    [{ projects: { tools: {} } }, 'machine.hosts[0].projects["tools"]'],
    [inProject({ projectId: null }), `machine.hosts[0].projects["${REPO}"].projectId`],
    [inProject({ roles: ['job'] }), `machine.hosts[0].projects["${REPO}"].roles`],
    [inProject({ maxWorkers: 1.5 }), `machine.hosts[0].projects["${REPO}"].maxWorkers`],
  ];
  for (const [over, name] of cases) {
    assert.throws(() => readHosts([{ ...setting(), ...over }], 'the file'), (e) => e.message.includes(name) && e.message.includes('the file'), name);
  }
  assert.throws(() => readHosts({}), /machine\.hosts in defaults\.json must be a list/);
  assert.throws(() => readHosts([setting(), setting()]), /machine\.hosts\[1\]\.name .* of one host only/);
});

test('`Runs on: main machine` is read from its own line', () => {
  for (const body of ['Runs on: main machine', '- **Runs on:** main machine\n', 'x\nruns on: the main machine.']) assert.equal(runsOnMain(body), true, body);
  for (const body of ['', undefined, 'It runs on: main machine', 'Runs on: any machine']) assert.equal(runsOnMain(body), false, String(body));
});

test('`Runs on: any machine` is read from its own line, and the main machine wins when a brief names both', () => {
  for (const body of ['Runs on: any machine', '- **Runs on:** any machine\n', 'x\nruns on: `any machine`.']) assert.equal(runsAnywhere(body), true, body);
  for (const body of ['', undefined, 'It runs on: any machine', 'Runs on: main machine', 'Runs on: any machine\nRuns on: main machine']) assert.equal(runsAnywhere(body), false, String(body));
});

// ---- where an agent goes ----------------------------------------------------------------------------------------------

test('without hosts nothing about other machines shows in the plan', () => {
  const board = { issues: [...ready(1, 2), task(3, 'draft')], hosts: null };
  const p = plan(snap(board), cfg());
  assert.deepEqual(where(p), ['start:1', 'start:2', 'round:']);
  assert.deepEqual(p.actions[0], { do: 'start', issue: 1, title: 'task 1' });
  assert.equal('hosts' in p.running, false);
  assert.deepEqual(plan({ ...snap(board), machine: { hosts: [] } }, cfg()), p);
});

test('a host with room takes a start, a review and a round before this machine', () => {
  const p = plan(snap({ issues: [task(1, 'ready'), task(2, 'in-review'), task(3, 'draft')], prs: [pr(20, 2)] }), cfg());
  assert.deepEqual(where(p), ['review:20@box', 'start:1@box', 'round:@box']);
  assert.equal(p.running.starting, 0);
  assert.equal(p.running.hosts[0].starting, 3);
});

test('the first host in the list with room is taken', () => {
  const second = host({ name: 'other', environmentId: 'env-other', tag: 'b'.repeat(12) });
  assert.deepEqual(started({ issues: ready(1, 2, 3), hosts: [host({ maxAgents: 1 }), { ...second, maxAgents: 1 }] }), ['start:1@box', 'start:2@other', 'start:3']);
});

test('a full, expired or down host, and a role or project it does not serve, leave the work here', () => {
  const issues = [task(1, 'ready'), task(2, 'in-review'), task(3, 'draft')];
  const board = (h) => started({ issues, prs: [pr(20, 2)], hosts: [h] });
  const here = ['review:20', 'start:1', 'round:'];
  assert.deepEqual(board(host({ maxAgents: 0 })), here);
  assert.deepEqual(board(host({ until: '2026-01-01' })), here);
  assert.deepEqual(board(host({ down: ago(HOST_DOWN_MINUTES - 1) })), here);
  assert.deepEqual(board(host({ projects: { 'acme/else': { projectId: 'p', roles: ALL } } })), here);
  assert.deepEqual(board(host({}, { roles: [] })), here);
  assert.deepEqual(board(host({}, { roles: ['reviewer'] })), ['review:20@box', 'start:1', 'round:']);
  assert.deepEqual(board(host({}, { roles: ['round'] })), ['review:20', 'start:1', 'round:@box']);
  // Not yet expired, and no longer down; the repository's case does not matter.
  const there = ['review:20@box', 'start:1@box', 'round:@box'];
  assert.deepEqual(board(host({ until: '2026-01-02' })), there);
  assert.deepEqual(board(host({ down: ago(HOST_DOWN_MINUTES) })), there);
  assert.deepEqual(board(host({ projects: { 'Acme/Tools': { projectId: 'p', roles: ALL } } })), there);
});

test('a job, its review, after-merge steps, a task marked for the main machine and a review of it that runs things stay here', () => {
  const report = { reports: [{ result: 'done', at: ago(5) }], verdicts: [], reviewRuns: [], reviewCleared: [] };
  const issues = [task(1, 'ready', { job: true }), task(2, 'in-review', { job: true }), task(3, 'ready', { mainMachine: true }), task(4, 'in-review', { mainMachine: true }), task(5, 'ready')];
  const p = plan(snap({ issues, jobs: { 2: report }, prs: [pr(40, 4)], afterMerge: { sha: 'a'.repeat(40), state: 'queued', at: ago(5) } }), cfg({ review: 'run' }));
  assert.deepEqual(where(p), ['review:2', 'review:40', 'after-merge:', 'start:1', 'start:3', 'start:5@box']);
  // One marked task keeps its whole group here.
  assert.deepEqual(started({ issues: [task(1, 'ready', { together: [2] }), task(2, 'ready', { mainMachine: true })] }), ['start:1']);
});

const REPORT = ago(30);
const jobs = (over = {}) => ({ reports: [{ result: 'done', at: REPORT }], verdicts: [], reviewRuns: [], reviewCleared: [], ...over });
const anyJob = (n, state) => task(n, state, { job: true, anyMachine: true });

test('a job goes to a host only when its brief says it may run on any machine, and so does the review of its report', () => {
  assert.deepEqual(started({ issues: [anyJob(1, 'ready'), task(2, 'ready', { job: true })] }), ['start:1@box', 'start:2']);
  assert.deepEqual(started({ issues: [anyJob(1, 'in-review'), task(2, 'in-review', { job: true })], jobs: { 1: jobs(), 2: jobs() } }), ['review:1@box', 'review:2']);
  // A review by reading changes nothing for a job: its report is checked against the world.
  assert.deepEqual(started({ issues: [task(2, 'in-review', { job: true })], jobs: { 2: jobs() } }, { review: 'read' }), ['review:2']);
  assert.deepEqual(started({ issues: [task(1, 'ready', { job: true, anyMachine: true, mainMachine: true })] }), ['start:1']);
});

test('a job on a host is followed up there: its worker, its reviewer, and its rework', () => {
  const runs = { 1: [worker(1, TAG)] };
  const reviewRun = (minutes) => ({ role: 'reviewer', ref: 'r', thread: 'tr', report: REPORT, at: ago(minutes), host: TAG });
  const at = (record, state = 'in-review', more = {}) => plan(snap({ issues: [anyJob(1, state)], runs, jobs: { 1: jobs(record) }, ...more }), cfg());
  const busy = at({ reviewRuns: [reviewRun(5)] });
  assert.deepEqual([busy.actions, busy.running.reviewers, busy.running.hosts[0].reviewers], [[], 0, 1]);
  const [check] = at({ reviewRuns: [reviewRun(500)] }).actions;
  assert.deepEqual([check.do, check.role, check.host, check.environmentId], ['check', 'reviewer', 'box', 'env-box']);
  const rejected = { verdicts: [{ result: 'reject', report: REPORT, at: ago(5) }] };
  const [rework] = at(rejected).actions;
  assert.deepEqual([rework.do, rework.job, rework.thread, rework.environmentId], ['rework', true, 'thread-1', 'env-box']);
});

test('a job on a host gets start messages of its own, that name crew there', () => {
  const reworked = jobs({ verdicts: [{ result: 'reject', report: REPORT, at: ago(5) }] });
  const s = snap({ issues: [anyJob(1, 'ready'), anyJob(2, 'in-review'), anyJob(3, 'in-review')], jobs: { 2: jobs(), 3: reworked } });
  const messages = Object.fromEntries(withHostMessages(plan(s, cfg()).actions, ctx, s, s.machine.hosts).map((a) => [a.do, a.message]));
  const crew = 'node "/opt/crew tools/bin/crew.mjs"';
  assert.match(messages.start, /^You are a crew worker on acme\/tools, for job #1 [\s\S]*RESULT: report=done/);
  assert.ok(messages.start.includes(`\n${crew} brief worker 1\n`), messages.start);
  assert.match(messages.review, /^You are a crew reviewer on acme\/tools, for the report on job #2 /);
  assert.ok(messages.review.includes(`\n${crew} brief reviewer --job 2\n`), messages.review);
  assert.match(messages.rework, /^You are a crew worker on acme\/tools, for job #3 /);
  assert.ok(messages.rework.includes(`\n${crew} brief rework --job 3\n`), messages.rework);
});

// ---- why a ready task is not offered to a host --------------------------------------------------------------------------

/** The note on what a host with a free place is not offered, one per host, without its first words. */
const notOffered = (over, config) => plan(snap(over), cfg(config)).notes.filter((n) => n.includes('is not offered these ready tasks')).map((n) => n.replace(' has a free place for a worker, but is not offered these ready tasks', ''));
// Nothing starts here, so what must stay here is left over.
const none = { maxWorkers: 0 };

test('crew next says for each reason why a ready task is not offered to a host with a free place', () => {
  const job = task(1, 'ready', { job: true });
  assert.deepEqual(notOffered({ issues: [job] }, none), ['box: #1 (a job, whose brief does not say `Runs on: any machine`).']);
  assert.deepEqual(notOffered({ issues: [task(1, 'ready', { mainMachine: true })] }, none), ['box: #1 (tied to the main machine by its brief (`Runs on: main machine`)).']);
  const area = [task(9, 'in-progress', { area: ['billing'] }), task(1, 'ready', { area: ['billing'] })];
  assert.deepEqual(notOffered({ issues: area, runs: { 9: [worker(9)] } }), ['box: #1 (its area is taken).']);
  assert.deepEqual(notOffered({ issues: [task(9, 'draft'), task(1, 'ready', { deps: [9] })] }), ['box: #1 (waits for another task or an answer).']);
  const noRole = 'box: #1 (this project has no `worker` role there).';
  assert.deepEqual(notOffered({ issues: ready(1), hosts: [host({}, { roles: ['reviewer'] })] }, none), [noRole]);
  assert.deepEqual(notOffered({ issues: ready(1), hosts: [host({ projects: { 'acme/else': { projectId: 'p', roles: ALL } } })] }, none), [noRole]);
});

test('the note groups tasks by reason, names each once, and has a line per host', () => {
  const issues = [
    task(9, 'in-progress', { area: ['billing'] }), task(1, 'ready', { job: true }), task(2, 'ready', { job: true, deps: [9] }), task(3, 'ready', { mainMachine: true }),
    task(4, 'ready', { area: ['billing'] }), task(5, 'ready', { deps: [9] }), task(6, 'ready', { together: [7] }), task(7, 'ready', { mainMachine: true }), task(8, 'ready'),
  ];
  const other = host({ name: 'other', environmentId: 'env-other', tag: 'b'.repeat(12) }, { roles: ['reviewer'] });
  assert.deepEqual(notOffered({ issues, runs: { 9: [worker(9)] }, hosts: [host(), other] }, none), [
    'box: #1, #2 (a job, whose brief does not say `Runs on: any machine`); #3, #6, #7 (tied to the main machine by its brief (`Runs on: main machine`)); #4 (its area is taken); #5 (waits for another task or an answer).',
    'other: #1, #2, #3, #4, #5, #6, #7 (this project has no `worker` role there).',
  ]);
});

test('there is no such note when the host is full, down or past its date, when no place is left anywhere, or when all ready work starts', () => {
  const issues = [task(1, 'ready', { job: true })];
  const on = (h, more = {}) => notOffered({ issues, hosts: [h], ...more }, none);
  assert.equal(on(host()).length, 1);
  const fresh = (memoryAvailableGb) => ({ at: NOW, memoryAvailableGb, memoryTotalGb: 48, diskFreeGb: 100 });
  for (const h of [host({ maxAgents: 0 }), host({}, { maxAgents: 0 }), host({}, { maxWorkers: 0 }), host({ load: fresh(1) }), host({ until: '2026-01-01' }), host({ down: ago(1) })]) assert.deepEqual(on(h), []);
  // Filled by what starts there in this same tick.
  assert.deepEqual(notOffered({ issues: [...issues, task(2, 'ready')], hosts: [host({ maxAgents: 1 })] }, none), []);
  assert.deepEqual(on(host(), { machine: { limits: { workers: 0 } } }), []);
  assert.deepEqual(on(host(), { machine: { paused: { at: ago(5) } } }), []);
  assert.deepEqual(notOffered({ issues: [task(1, 'ready', { job: true }), task(2, 'ready')] }), []);
});

test('with every slot here taken, a host still takes work and a task that must stay here waits', () => {
  const issues = [task(9, 'in-progress'), task(1, 'ready', { mainMachine: true }), task(2, 'ready')];
  assert.deepEqual(started({ issues, runs: { 9: [worker(9)] } }, { maxWorkers: 1 }), ['start:2@box']);
});

// ---- limits -----------------------------------------------------------------------------------------------------------

test('each limit of a host holds on its own: over all projects, and this project\'s agents, workers and reviewers', () => {
  const starts = (h, over = {}) => started({ issues: ready(1, 2, 3), hosts: [h], ...over });
  assert.deepEqual(starts(host({ maxAgents: 2 })), ['start:1@box', 'start:2@box', 'start:3']);
  assert.deepEqual(starts(host({}, { maxAgents: 1 })), ['start:1@box', 'start:2', 'start:3']);
  assert.deepEqual(starts(host({}, { maxWorkers: 1 })), ['start:1@box', 'start:2', 'start:3']);
  assert.deepEqual(starts(host({}, { maxReviewers: 0 })), ['start:1@box', 'start:2@box', 'start:3@box']);
  const reviews = (project) => started({ issues: [task(1, 'in-review'), task(2, 'in-review')], prs: [pr(10, 1), pr(20, 2)], hosts: [host({}, project)] });
  assert.deepEqual(reviews({ maxReviewers: 1 }), ['review:10@box', 'review:20']);
  assert.deepEqual(reviews({ maxWorkers: 0 }), ['review:10@box', 'review:20@box']);
  // What the other projects run there counts for its own limit, not for this project's.
  const others = [{ repo: 'acme/else', running: { agents: 0, at: ago(5), hosts: { 'env-box': 2 } } }];
  assert.deepEqual(starts(host({ maxAgents: 3 }), { machine: { others } }), ['start:1@box', 'start:2', 'start:3']);
  assert.deepEqual(starts(host({}, { maxAgents: 3 }), { machine: { others } }), ['start:1@box', 'start:2@box', 'start:3@box']);
});

test('what runs on a host counts there, and not against the limits here', () => {
  const issues = [task(1, 'in-progress'), task(2, 'in-progress'), task(3, 'in-review'), ...ready(4, 5, 6)];
  const prs = [pr(30, 3, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [{ role: 'reviewer', ref: 'r', sha: 'sha30', at: ago(5), host: TAG }] })];
  const runs = { 1: [worker(1, TAG)], 2: [worker(2)] };
  const p = plan(snap({ issues, prs, runs, hosts: [host({ maxAgents: 3 })], machine: { maxAgents: 3, others: [] } }), cfg({ maxWorkers: 2, maxAgents: 2 }));
  assert.deepEqual([p.running.workers, p.running.reviewers, p.running.agents], [1, 0, 1]);
  const { workers, reviewers, agents, maxAgents } = p.running.hosts[0];
  assert.deepEqual({ workers, reviewers, agents, maxAgents }, { workers: 1, reviewers: 1, agents: 2, maxAgents: 3 });
  assert.deepEqual(where(p), ['start:4@box', 'start:5']);
});

test('unrelated tasks are bundled only once the free places on hosts are filled too', () => {
  const bundles = (project, config = {}) => plan(snap({ issues: ready(1, 2, 3, 4), hosts: [host({}, project)] }), cfg({ maxWorkers: 1, maxTasksPerWorker: 6, ...config })).actions.filter((a) => a.do === 'start').map((a) => [a.issue, ...(a.also ?? [])]);
  // One place here and three there: a task for each.
  assert.deepEqual(bundles({ maxWorkers: 3 }), [[1], [2], [3], [4]]);
  // One here and one there: the first worker leaves one for the second.
  assert.deepEqual(bundles({ maxWorkers: 1 }), [[1, 2, 3], [4]]);
  // A host that takes no workers has no place to fill.
  assert.deepEqual(bundles({ roles: ['reviewer'] }), [[1, 2, 3, 4]]);
});

test('work tied to the main machine is not counted as filling a place on a host when tasks are bundled', () => {
  const starts = (issues, { max = 2, main = {} } = {}) => plan(snap({ issues, hosts: [host({}, { maxWorkers: max })], machine: main }), cfg({ maxWorkers: 1, maxTasksPerWorker: 6 })).actions.filter((a) => a.do === 'start').map((a) => [a.host ?? 'here', a.issue, ...(a.also ?? [])]);
  // The two tied ones go together, as there is one place for them, unless they are jobs.
  for (const [tied, along] of [[{ mainMachine: true }, [4]], [{ job: true }, []]]) {
    const two = [...ready(1, 2), task(3, 'ready', tied), task(4, 'ready', tied)];
    assert.deepEqual(starts(two), [['box', 1], ['box', 2], ['here', 3, ...along]], JSON.stringify(tied));
    assert.deepEqual(starts(two.slice(0, 3), { max: 1, main: { mainFirst: true } }), [['here', 1], ['box', 2]], JSON.stringify(tied));
  }
  // A stand-in cannot start tied work at all, so there it fills no place here either.
  const main = { engine: { place: 'stand-in' } };
  assert.deepEqual(starts([...ready(1, 2), task(3, 'ready', { mainMachine: true })], { max: 1, main }), [['box', 1], ['here', 2]]);
});

test('the daily cap, a pause and a limit set with crew limit hold for all machines together', () => {
  const issues = [task(9, 'in-progress'), ...ready(1, 2, 3)];
  const runs = { 9: [worker(9, TAG)] };
  assert.deepEqual(started({ issues, runs, machine: { starts: [ago(60)] } }, { maxStartsPerDay: 2 }), ['start:1@box']);
  assert.deepEqual(started({ issues, runs, machine: { paused: { at: ago(5) } } }), []);
  assert.deepEqual(started({ issues, runs, machine: { limits: { workers: 2 } } }), ['start:1@box']);
  const p = plan(snap({ issues, runs, machine: { limits: { agents: 2 } } }), cfg());
  assert.deepEqual(where(p), ['start:1@box']);
  assert.match(p.notes.join(' '), /limit of 2 agents at once set with `crew limit`, which holds for all machines together \(0 running here, 1 on others\): task #2, task #3\./);
  const reviews = { issues: [task(1, 'in-review'), task(2, 'in-review')], prs: [pr(10, 1), pr(20, 2)], machine: { limits: { reviewers: 1 } } };
  assert.deepEqual(started(reviews), ['review:10@box']);
});

test('counts of agents on a host are added up over projects, and a dead engine\'s are left out', () => {
  const row = (repo, hosts, minutes = 5) => ({ repo, running: { agents: 0, at: ago(minutes), hosts } });
  const load = othersRunning([row('a/a', { e: 1 }), row('b/b', { e: 2, f: 1 }), row('c/c', { e: 9 }, 600)], null, Date.parse(NOW));
  assert.deepEqual(load.hosts, { e: 3, f: 1 });
  assert.deepEqual(load.stale.map((r) => r.repo), ['c/c']);
});

// ---- what an action carries -------------------------------------------------------------------------------------------

const messaged = (s, c) => withHostMessages(plan(s, c).actions, ctx, s, s.machine.hosts);
const THERE = 'node "/opt/crew tools/bin/crew.mjs"';
const at = { environmentId: 'env-box', projectId: 'proj-there' };
const target = { ...at, providerInstanceId: 'agent-there', model: 'big', options: { effort: 'high' } };

test('a start, a review, a rework by a new agent and a round on a host carry a complete target and start message', () => {
  const rejected = (n, issue) => pr(n, issue, { review: { state: 'FAILURE', at: ago(5) }, verdicts: [{ result: 'reject', sha: `sha${n}`, at: ago(5) }] });
  const s = snap({ issues: [task(1, 'ready', { together: [2] }), task(2, 'ready'), task(3, 'in-review'), task(4, 'in-review'), task(5, 'draft')], prs: [pr(30, 3), rejected(40, 4)], hosts: [host({ minFreeGb: 4 })] });
  const [rework, review, start, round] = messaged(s, cfg());
  // How full the host is was weighed by the planner: the engine reads nothing more before it starts one.
  assert.deepEqual([start.host, start.minFreeGb, start.target], ['box', undefined, target]);
  assert.match(start.message, /^You are a crew worker on acme\/tools, for task #1 "task 1", together with #2\./);
  assert.ok(start.message.includes(`\n${THERE} brief worker 1 --also 2\n`), start.message);
  assert.deepEqual(review.target, { ...target, model: 'small' });
  assert.ok(review.message.includes(`\n${THERE} brief reviewer 30\n`));
  assert.deepEqual([rework.do, rework.thread, rework.target], ['rework', null, target]);
  assert.ok(rework.message.includes(`\n${THERE} brief rework 40 --reason review\n`));
  assert.deepEqual(round.launch, { ...at, modelSelection: { instanceId: 'agent-there', model: 'wise', options: { effort: 'high' } } });
  assert.ok(round.message.includes(`\n${THERE} brief round\n`));
  // Nothing of this machine's own folder goes along.
  for (const a of [rework, review, start, round]) assert.equal(a.message.includes(KIT), false);
});

test('a host without a model for the role uses the project\'s, and none at all inherits', () => {
  const bare = host({ models: undefined });
  const of = (models) => plan(snap({ issues: [task(1, 'ready'), task(2, 'draft')], hosts: [bare] }), cfg({ models })).actions;
  assert.deepEqual(of({ worker: MODEL }).map((a) => a.target?.model ?? a.launch.modelSelection.model), ['big', 'big']);
  assert.deepEqual([of({})[0].target, of({})[1].launch], [at, at]);
});

test('a project may have models of its own on a host; the host keeps its own for the other roles and projects', () => {
  const own = { worker: { ...MODEL, effort: 'medium' } };
  const of = (project, projects = {}) => plan(snap({ issues: [task(1, 'ready'), task(2, 'draft')], hosts: [host({}, project)], ...projects }), cfg()).actions;
  const [start, round] = of({ models: own });
  assert.deepEqual(start.target, { ...at, providerInstanceId: 'agent-there', model: 'big', options: { effort: 'medium' } });
  // The host names a model for a manager round, but the project's own worker model does not stand in for it.
  assert.equal(round.launch.modelSelection.model, 'wise');
  assert.equal(of({})[0].target.options.effort, 'high');
  const elsewhere = host();
  elsewhere.projects['acme/other'] = { projectId: 'p', roles: ALL, models: own };
  assert.equal(plan(snap({ issues: [task(1, 'ready')], hosts: [elsewhere] }), cfg()).actions[0].target.options.effort, 'high');
});

test('following up on an agent on a host carries its environment id: steer, stop, check and a rework to its thread', () => {
  const requests = (over) => ({ cancel: [], stopped: [], steer: [], steered: [], ...over });
  const old = (n) => [worker(n, TAG, { at: ago(500) })];
  const lateReview = pr(50, 5, { review: { state: 'PENDING', at: ago(500) }, reviewRuns: [{ role: 'reviewer', ref: 'r', sha: 'sha50', at: ago(500), host: TAG }] });
  const rejected = pr(40, 4, { review: { state: 'FAILURE', at: ago(5) }, verdicts: [{ result: 'reject', sha: 'sha40', at: ago(5) }] });
  const s = snap({
    issues: [task(1, 'in-progress'), task(2, 'in-progress'), task(3, 'in-progress'), task(4, 'in-review'), task(5, 'in-review'), task(6, 'in-progress')],
    prs: [rejected, lateReview],
    runs: { 1: [worker(1, TAG)], 2: [worker(2, TAG)], 3: old(3), 4: [worker(4, TAG)], 6: [worker(6, null, { at: ago(500) })] },
    requests: { 1: requests({ steer: [{ at: ago(1), message: 'Blue.' }] }), 2: requests({ cancel: [{ at: ago(1), reason: 'no' }] }) },
  });
  const actions = messaged(s, cfg());
  const get = (what, issue) => actions.find((a) => a.do === what && a.issue === issue);
  for (const a of [get('steer', 1), get('stop', 2), get('check', 3), get('rework', 4), get('check', 5)]) assert.equal(a.environmentId, 'env-box', a.do);
  assert.deepEqual([get('rework', 4).thread, get('rework', 4).target], ['thread-4', undefined]);
  assert.ok(get('rework', 4).message.includes(`${THERE} brief rework 40 --reason review`));
  // An agent here carries nothing about machines.
  assert.equal('environmentId' in get('check', 6), false);
});

test('a stop says for each agent which machine it is on, and names none when one of them is on a machine nobody knows here', () => {
  const cancel = { cancel: [{ at: ago(1), reason: 'no' }], stopped: [], steer: [], steered: [] };
  const reviewing = (over) => pr(20, 2, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [{ role: 'reviewer', ref: 'r', thread: 'tr', sha: 'sha20', at: ago(5), ...over }] });
  const stop = (tag, over) => plan(snap({ issues: [task(2, 'in-progress')], prs: [reviewing(over)], runs: { 2: [worker(2, tag)] }, requests: { 2: cancel } }), cfg()).actions[0];
  const one = stop(null, { host: TAG });
  assert.deepEqual([one.do, one.refs, one.environmentIds, one.host], ['stop', ['agent-2', 'r'], [null, 'env-box'], 'box']);
  assert.equal('environmentIds' in stop(null, {}), false);
  assert.equal(stop(TAG, { host: 'cccccccccccc' }).host, null);
});

test('the reviewer of a cancelled task keeps its place on the host it is on until it is stopped', () => {
  const cancel = { cancel: [{ at: ago(1), reason: 'no' }], stopped: [], steer: [], steered: [] };
  const board = (maxAgents) => plan(snap({ issues: [task(2, 'in-review'), task(3, 'ready')], prs: [pr(20, 2, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [{ role: 'reviewer', ref: 'r', thread: 'tr', sha: 'sha20', at: ago(5), host: TAG }] })], requests: { 2: cancel }, hosts: [host({ maxAgents })], machine: { maxAgents: 0 } }), cfg());
  const full = board(1);
  assert.deepEqual([where(full), full.running.hosts[0].agents, full.running.hosts[0].reviewers], [['stop:20@box'], 1, 1]);
  assert.deepEqual(where(board(2)), ['stop:20@box', 'start:3@box']);
});

test('a rework whose thread is on a host that is down, or gone from the settings, is placed again', () => {
  const rejected = pr(40, 4, { review: { state: 'FAILURE', at: ago(5) }, verdicts: [{ result: 'reject', sha: 'sha40', at: ago(5) }] });
  const board = { issues: [task(4, 'in-review')], prs: [rejected], runs: { 4: [worker(4, TAG)] } };
  const [down] = plan(snap({ ...board, hosts: [host({ down: ago(1) })] }), cfg()).actions;
  assert.deepEqual([down.fresh, down.thread, down.host], [true, null, undefined]);
  const other = host({ name: 'other', environmentId: 'env-other', tag: 'b'.repeat(12) });
  const [gone] = plan(snap({ ...board, hosts: [other] }), cfg()).actions;
  assert.deepEqual([gone.fresh, gone.thread, gone.host], [true, null, 'other']);
  // Past its date nothing new starts there, but its own worker goes on with its work.
  const [late] = plan(snap({ ...board, hosts: [host({ until: '2025-12-31' })] }), cfg()).actions;
  assert.deepEqual([late.thread, late.environmentId], ['thread-4', 'env-box']);
});

test('a run whose machine cannot be told is not counted here, gets no directions, and is noted', () => {
  const s = snap({ issues: [task(1, 'in-progress')], runs: { 1: [worker(1, 'c'.repeat(12))] }, hosts: null, requests: { 1: { cancel: [], stopped: [], steer: [{ at: ago(1), message: 'Blue.' }], steered: [] } } });
  const p = plan(s, cfg());
  assert.deepEqual([p.running.workers, p.running.hosts[0].name, p.running.hosts[0].workers, p.actions], [0, null, 1, []]);
  assert.match(p.notes.join(' '), /directions .* cannot be sent.* 1 agent\(s\) of this project run on a machine/s);
});

test('the program is told whether agents are at work on another machine, those of this tick and those nobody can reach included', () => {
  const away = (over, config) => plan(snap(over), cfg(config)).agentsAway;
  assert.equal(away({ issues: [task(1, 'in-progress')], runs: { 1: [worker(1, TAG)] } }), true);
  assert.equal(away({ issues: [task(1, 'in-progress')], runs: { 1: [worker(1, 'c'.repeat(12))] }, hosts: null }), true);
  assert.equal(away({ issues: [task(1, 'in-review')], prs: [pr(20, 1, { review: { state: 'PENDING', at: ago(5) }, reviewRuns: [{ role: 'reviewer', ref: 'r', thread: 't', sha: 'sha20', at: ago(5), host: TAG }] })] }), true);
  assert.equal(away({ issues: ready(1) }), true, 'one that this tick starts there');
  assert.equal(away({ issues: ready(1), machine: { paused: { at: ago(5) } } }), false);
  assert.equal(away({ issues: [task(1, 'in-progress')], runs: { 1: [worker(1)] } }), false);
  assert.equal(away({}), false);
});

// ---- rounds, and the heartbeat ----------------------------------------------------------------------------------------

test('a round on a host counts there, and the heartbeat goes on while the owner answers it there', () => {
  const runs = [{ reserved: true, at: ago(20), host: TAG }, { begun: ago(20), thread: 't', at: ago(19), host: TAG }];
  const running = plan(snap({ issues: [task(1, 'draft')], rounds: { runs, done: [] } }), cfg());
  assert.deepEqual([running.running.managerRound, running.running.agents, running.running.hosts[0].managerRound], [0, 0, 1]);
  assert.equal(running.heartbeat, 'run');
  assert.equal(roundState({ runs, done: [] }, Date.parse(NOW)).holder.host, TAG);

  const question = { number: 7, title: 'which?', kind: 'question', state: null, labels: ['needs-owner', 'asked'], deps: [], area: [] };
  const beat = (markers) => plan(snap({ issues: [question], rounds: { runs: markers, done: [{ at: ago(10), basis: null }] } }), cfg()).heartbeat;
  assert.equal(beat(runs), 'run');
  assert.equal(beat(runs.map(({ host: _, ...r }) => r)), 'pause');
});

test('work that neither a host nor this machine has room for keeps the heartbeat on', () => {
  const p = plan(snap({ issues: ready(1), hosts: [host({ down: ago(1) })] }), cfg({ maxWorkers: 0 }));
  assert.deepEqual([where(p), p.heartbeat], [[], 'run']);
});

// ---- the board and the overview ---------------------------------------------------------------------------------------

test('crew board and crew overview show what runs here and on each host apart', () => {
  const issues = [task(1, 'in-progress'), task(2, 'in-progress'), task(3, 'in-progress')];
  const s = snap({ issues, runs: { 1: [worker(1)], 2: [worker(2, TAG)], 3: [worker(3, TAG)] } });
  const c = cfg({ source: { from: 'base' } });
  const p = plan(s, c);
  const { text } = boardView({ ctx, cfg: c, snap: s, p, done: [], answered: [], flagged: [], engine: {}, isProtected: true });
  assert.match(text, /^Working 1\/3 here, 2 on box \(3\)$/m);
  const row = projectRow({ record: { repo: REPO }, cfg: c, snap: s, p, needsALook: 0 });
  const machine = { maxAgents: null, running: 1, stale: [], hosts: [{ name: 'box', inDate: true, until: null, down: true, downSince: ago(5), agents: 5, maxAgents: 10 }, { name: 'old', inDate: false, until: '2025-12-31', down: false, agents: 0, maxAgents: 2 }] };
  const out = overviewText({ machine, projects: [row], now: NOW });
  assert.match(out, /^ {2}On box: 5\/10 agents · left out since 2026-01-01 11:55 UTC: it did not answer$/m);
  assert.match(out, /^ {2}On old: 0\/2 agents · past its date \(2025-12-31\): nothing new starts there$/m);
  assert.match(out, /^ {2}Running here: workers 1\/3,.*\n {2}Running on box: workers 2, reviewers 0; 2 agents in total$/m);
});

// ---- this machine's folder --------------------------------------------------------------------------------------------

const defaults = (machine) => writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine }));
const crewHost = (...args) => JSON.parse(execFileSync(process.execPath, [`${KIT}/bin/crew.mjs`, 'host', ...args], { env: { ...process.env, CREW_HOME: home }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).hosts;

test('a host\'s tag is opaque, always the same here, and another on another machine', () => {
  defaults({ hosts: [setting()] });
  const [{ tag }] = machineHosts();
  assert.match(tag, /^[0-9a-f]{12}$/);
  assert.equal(machineHosts()[0].tag, tag);
  assert.equal(tag, hostTag(readFileSync(join(home, 'host-tags.key'), 'utf8'), 'env-box'));
  assert.notEqual(tag, hostTag('another secret', 'env-box'));
  assert.equal(machineLoad().hosts[0].tag, tag);
  defaults({});
  assert.equal('hosts' in machineLoad(), false);
});

test('a run keeps its machine when a later call about it names none', () => {
  const runs = [{ host: 'x', ref: 'a', thread: 't' }, { host: 'y' }];
  assert.equal(inheritedTag(runs, { ref: 'a' }), 'x');
  assert.equal(inheritedTag(runs, { ref: 'new', thread: 't' }), 'x');
  assert.equal(inheritedTag(runs, { ref: 'new', thread: 'new' }), 'y');
  assert.equal(inheritedTag(runs, {}), null);
  assert.equal(inheritedTag([runs[0]], { ref: 'new' }), null);
  assert.throws(() => hostNamed([host()], 'bx'), /No host is called "bx"\. Hosts: box\./);
});

test('crew host lists the hosts, and marks one down and up again', () => {
  defaults({ hosts: [setting(host({ until: '2020-01-01' })), setting(host({ name: 'my other', environmentId: 'env-2', maxAgents: 3 }))] });
  recordRunning('acme/tools', 1, new Date().toISOString(), 30, { 'env-2': 2 });
  const [box, other] = crewHost('down', 'My', 'Other', '--reason', 'no answer');
  assert.equal(other.downWhy, 'no answer');
  assert.deepEqual([box.name, box.inDate, box.down, box.agents], ['box', false, false, 0]);
  assert.deepEqual([other.name, other.inDate, other.down, other.agents, other.maxAgents, other.projects], ['my other', true, true, 2, 3, [REPO]]);
  assert.equal(crewHost()[1].down, true);
  assert.equal(crewHost('up', 'my other')[1].down, false);
  markHost({ environmentId: 'env-2' }, ago(0));
  assert.equal(crewHost()[1].down, false, 'an old mark no longer counts');
  assert.throws(() => crewHost('down', 'nobody'), /No host is called "nobody"/);
  defaults({});
});

test('machine.cleanupOnStart makes every brief printed here ask for crew cleanup first', () => {
  const s = snap({ issues: [task(1, 'ready'), task(3, 'in-review')], prs: [pr(30, 3)], hosts: null });
  const briefs = () => [workerBrief(ctx, cfg(), s, s.issues[0]), reviewerBrief(ctx, cfg(), s, s.prs[0], s.issues[1]), roundBrief(ctx, s, plan(s, cfg()).stock)];
  const before = briefs();
  for (const b of before) assert.doesNotMatch(b, /crew cleanup/);
  defaults({ cleanupOnStart: true });
  for (const b of briefs()) assert.match(b, /Before you begin, run `crew cleanup` once/);
  // Not on a project whose worktrees something else clears.
  defaults({ cleanupOnStart: true, noCleanup: [REPO.toUpperCase()] });
  assert.deepEqual(briefs(), before);
  defaults({ cleanupOnStart: true, noCleanup: ['acme/other'] });
  for (const b of briefs()) assert.match(b, /Before you begin, run `crew cleanup` once/);
  defaults({ cleanupOnStart: 'yes' });
  assert.throws(briefs, /machine\.cleanupOnStart .* must be true or false; it is "yes"/);
  defaults({});
  assert.deepEqual(briefs(), before);
});

test('a required check that cannot be read is unknown: noted, and neither reviewed nor merged', () => {
  const checks = [{ name: 'ci', state: 'unknown' }];
  assert.deepEqual(requiredChecksState({ checks }, ['ci']), { state: 'unknown', failed: [], unknown: ['ci'] });
  const s = snap({ issues: [task(1, 'in-review'), task(2, 'in-review')], prs: [pr(10, 1, { checks, review: { state: 'SUCCESS', at: ago(5) } }), pr(20, 2, { checks })], hosts: null });
  const p = plan(s, cfg({ requiredChecks: ['ci'] }));
  assert.deepEqual(p.actions, []);
  assert.match(p.notes.join(' '), /Pull request #10: ci unknown\./);
});

test('the roles and the README describe it', () => {
  const read = (f) => readFileSync(`${KIT}/${f}`, 'utf8');
  assert.match(read('roles/engine.md'), /### An action with `host`/);
  assert.match(read('roles/engine.md'), /crew host down "<host>"/);
  assert.match(read('roles/setup.md'), /## Add a second machine/);
  assert.match(read('README.md'), /### A second machine/);
  assert.match(read('roles/manager.md'), /`Runs on: main machine`/);
  for (const f of ['README.md', 'roles/manager.md']) assert.match(read(f), /`Runs on: any machine`/, f);
});
