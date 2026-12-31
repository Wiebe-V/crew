// The vocabulary of a crew board: labels, the fields in an issue body, and the markers crew leaves in comments.
import { CrewError } from './sh.mjs';

export const REVIEW_CONTEXT = 'crew/review';

/**
 * The after-merge steps of one commit on the default branch: `pending` with description `queued` (due) or
 * `running` (an agent is on it), then `success` or `failure`. A status per commit needs no list kept anywhere.
 * `success` with description `baseline` marks where a project's steps start from: what was there when crew was set
 * up, or when the playbook got its steps, counts as done.
 */
export const AFTER_MERGE_CONTEXT = 'crew/after-merge';
export const AFTER_MERGE_QUEUED = 'queued';
export const AFTER_MERGE_RUNNING = 'running';
export const AFTER_MERGE_BASELINE = 'baseline';

/**
 * How after-merge steps that did not succeed ended. `broken`: what was merged is at fault (it does not build, a check
 * fails); the branch must be fixed before anything else is built on it. `blocked`: the steps could not run for a reason
 * outside the code (a locked secret store, an unreachable server); the code may be fine, and the steps are tried again.
 * On the commit, broken is a `failure` status and blocked an `error`, each with its word in front of the agent's note.
 * `failed`, the one word there was before, is read as blocked, and so is a `failure` set before broken existed.
 */
export const AFTER_MERGE_BROKEN = 'broken';
export const AFTER_MERGE_BLOCKED = 'blocked';

/** What `crew after-merge done --result` takes, and what each is recorded as. `failed` is the older word for blocked. */
export const AFTER_MERGE_RESULTS = { ok: 'success', broken: AFTER_MERGE_BROKEN, blocked: AFTER_MERGE_BLOCKED, failed: AFTER_MERGE_BLOCKED };

/** How often blocked steps of one commit are planned again by themselves, after the first run. */
export const AFTER_MERGE_RETRIES = 3;

/** What a run that succeeded is recorded with when its agent left no note. */
const AFTER_MERGE_OK = 'The after-merge steps succeeded';

/** The status a result is recorded as on the commit: `{ state, description }`. `result` is a value of AFTER_MERGE_RESULTS. */
export function afterMergeResultStatus(result, note) {
  const text = String(note ?? '').trim();
  if (result === 'success') return { state: 'success', description: statusDescription(text || AFTER_MERGE_OK) };
  const state = result === AFTER_MERGE_BROKEN ? 'failure' : 'error';
  return { state, description: statusDescription(`${result}: ${text || (result === AFTER_MERGE_BROKEN ? 'what was merged does not pass its checks' : 'the steps could not run')}`) };
}

const RESULT_PREFIX = /^(broken|blocked):\s*/i;

/**
 * What one `crew/after-merge` status says: `queued`, `running`, `success`, `broken`, `blocked`, or `other` for anything
 * set by hand. `state` as GitHub gives it, in either case (the REST API writes `failure`, GraphQL `FAILURE`).
 */
export function afterMergeResult(state, description) {
  const s = String(state ?? '').toLowerCase();
  const d = String(description ?? '');
  if (s === 'pending') return { [AFTER_MERGE_QUEUED]: 'queued', [AFTER_MERGE_RUNNING]: 'running' }[d] ?? 'other';
  if (s === 'success') return 'success';
  if (s === 'failure') return /^broken:/i.test(d) ? AFTER_MERGE_BROKEN : AFTER_MERGE_BLOCKED;
  if (s === 'error') return AFTER_MERGE_BLOCKED;
  return 'other';
}

/** The agent's note in a status description, without the result word in front. */
export const afterMergeNote = (description) => String(description ?? '').replace(RESULT_PREFIX, '');

/** The note of a run that succeeded (a housekeeping step that failed, say), or null when its agent left none. */
export const afterMergeOkNote = (note) => (note && ![AFTER_MERGE_OK, AFTER_MERGE_BASELINE].includes(note) ? note : null);

/** The hidden key of the task `crew fix-main` files for a broken commit. Any task with such a key is fixing the branch. */
export const FIX_MAIN_KEY = 'fix-main';
export const fixMainKey = (sha) => `${FIX_MAIN_KEY}:${sha}`;
export const isFixMainKey = (key) => typeof key === 'string' && key.startsWith(`${FIX_MAIN_KEY}:`);

/** GitHub refuses a status description longer than this. */
export const STATUS_DESCRIPTION_MAX = 140;

/** name, colour, description. `crew init` creates these; nothing else in a repository is renamed or removed. */
export const LABELS = [
  ['task', '1d76db', 'A unit of work for one crew worker'],
  ['job', '0052cc', 'A task that ends in a reviewed report, not in a pull request'],
  ['ready', '0e8a16', 'Brief is complete; starts when its dependencies are closed'],
  ['in-progress', 'fbca04', 'A crew worker is on it'],
  ['in-review', '5319e7', 'Its pull request is open'],
  ['blocked', 'b60205', 'Stuck; the last comment says why'],
  ['needs-owner', 'd93f0b', 'A question only the owner can answer'],
  ['asked', 'f9d0c4', 'The owner has been shown this question'],
  ['decision', 'c5def5', 'An answered question; the answer is the decision'],
  ['priority', 'e11d21', 'Do before other ready tasks'],
  ['playbook', 'bfdadc', "The crew's standing rules for this repository"],
  ['attention', 'fef2c0', 'The crew wants the manager to look at this'],
];

/** The label of the issue that says the crew stands still (lib/watch.mjs). */
export const STILL_LABEL = 'standing-still';

/** A task carries at most one of these. None means it is a draft the manager is still writing. */
export const STATE_LABELS = ['ready', 'in-progress', 'in-review', 'blocked'];

/** The states of a task that is taken: an agent is on it, or what it handed in is being judged. */
export const TAKEN_LABELS = ['in-progress', 'in-review'];

/**
 * The state of a task by its labels. One left with a label too many, by a change that was cut off or by hand, is taken
 * when any of them says so: starting a task twice costs far more than starting it late. `plan` has the rest taken off.
 */
export const stateOf = (labels = []) => [...TAKEN_LABELS, ...STATE_LABELS].find((s) => labels.includes(s)) ?? 'draft';

export const DEFAULT_CONFIG = {
  baseBranch: 'main',
  branchPrefix: 't/',
  maxWorkers: 3,
  maxReviewers: 2,
  // Workers, reviewers and after-merge agents together. null: no limit beyond maxWorkers and maxReviewers.
  maxAgents: null,
  // Tasks started for a new worker in any 24 hours. Reviews and reworks are not counted. null: no cap.
  maxStartsPerDay: null,
  maxAttempts: 3,
  maxReviewRounds: 3,
  // A task reserved by `crew claim` with no worker started on it is released after this, and it is not an attempt.
  startTimeoutMinutes: 10,
  workerTimeoutMinutes: 120,
  reviewTimeoutMinutes: 60,
  afterMergeTimeoutMinutes: 90,
  // After-merge steps that ended blocked (they could not run) are planned again after this, AFTER_MERGE_RETRIES times.
  afterMergeRetryMinutes: 30,
  // After-merge steps due after a merge wait until this long after they last started, so one run covers every merge
  // in between; 0 runs them after every merge. They start at once when nothing else is in flight. See plan.mjs.
  afterMergeEveryMinutes: 0,
  heartbeatMinutes: 30,
  // Commands that check the work. One step runs them, and nobody repeats it: see `testerOf`.
  checks: [],
  // Names of GitHub checks (CI) that must be green before a merge. Empty when the project has no per-PR CI. With any,
  // GitHub is the step that tests, so between them they have to cover what `checks` names.
  requiredChecks: [],
  // Optional regular expression every pull request title must match (with a squash it becomes the commit subject).
  titlePattern: null,
  // How `crew merge` merges: 'squash' makes the pull request one commit; 'merge' keeps every commit of the branch
  // under a merge commit, for projects that keep one commit per task or check every commit. See MERGE_METHODS.
  mergeMethod: 'squash',
  // How a review is done: 'read' has the reviewer judge the change by reading; 'run' has it run the checks, instead of
  // the worker, where GitHub does not. A task can ask for the other with a `Review:` line (`reviewAsked`). See `testerOf`.
  review: 'read',
  // true: a task whose only open dependency has its pull request in review starts on that pull request's branch, and
  // merges only after it. See "stacking" in plan.mjs.
  stackOnReview: false,
  // Manager rounds (see plan.mjs): when workers stand idle while drafts or blocked tasks wait, the engine starts an
  // agent with the manager's role that moves what it can and asks the owner the rest. So it does, at once, for a task
  // the crew could not get done. false turns them off; crew then files the question about such a task itself.
  managerRounds: true,
  // At most one round in this many minutes, counted from when the last one started.
  managerRoundEveryMinutes: 120,
  // A round counts as an agent until it reports done, or until this long after it started.
  managerRoundTimeoutMinutes: 60,
  // The stock (see plan.mjs): how many tasks could run side by side once the work under way has merged. Below this a
  // manager round is due, also while every worker is busy. null: twice maxWorkers. 0: never for this reason.
  minStock: null,
  // At most one round for a low stock in this many minutes, counted from when the last round of any kind started.
  stockRoundEveryMinutes: 120,
  // How many tasks may be under way in one area at once, a group (`Together with`) counting as one; and the areas, by
  // name, where it stays one at a time whatever that says (migrations, say).
  maxTasksPerArea: 1,
  singleTaskAreas: [],
  // How many ready tasks one worker is given at once, in one pull request. crew bundles them by itself (see "bundles"
  // in plan.mjs). 1: only what a task names under `Together with`.
  maxTasksPerWorker: 6,
  // A question whose recommended option can be undone is decided by crew when the owner has not answered it this many
  // hours after it was shown to them (lib/decide.mjs, plan.mjs). null: as the machine says (`machine.decideAfterHours`),
  // which is never unless its owner set it. false: never in this project, whatever the machine says.
  decideAfterHours: null,
  // true: while the project has nothing left to start, the engine starts a hunter now and then, which reads one part of the
  // repository for bugs and needless code (see "idle work" in plan.mjs). Off until a project turns it on.
  huntBugs: false,
  // How many hunters start in any 24 hours.
  maxHuntsPerDay: 2,
  // Optional { provider, model, effort } per role. null inherits: the engine from whoever sets the project up,
  // workers and reviewers from the engine, a manager round from the worker's. `questions` is for the chats that put
  // questions to the owner; null leaves those to what is usual on the machine.
  models: { engine: null, worker: null, reviewer: null, manager: null, questions: null },
};

/**
 * Manager rounds are recorded as markers on an issue of their own, labelled this: `round` when one is reserved and
 * when its thread is recorded, `round-done` when it reports done. The issue is made by the first `crew round start`.
 */
export const ROUNDS_LABEL = 'manager-rounds';
export const ROUNDS_COLOR = 'c2e0c6';
export const ROUNDS_DESCRIPTION = "The crew's record of manager rounds";
export const ROUNDS_TITLE = 'Manager rounds';
export const ROUNDS_BODY =
  'The crew keeps its record of manager rounds here: when the engine started one, and what it did. A manager round starts when workers stand idle while drafts or blocked tasks wait, when little is left that can start side by side, or when the crew could not get a task done. Leave this issue open.';

/** The words before a round's own line of what it did, in its `round-done` comment. */
export const ROUND_DONE_HEADING = '**Manager round done:**';

/**
 * The manager rounds recorded in comments (of every issue labelled ROUNDS_LABEL): `runs`, the `round` markers (a
 * reservation has `reserved: true`; the call that records the thread names the reservation it completes in `begun`),
 * and `done`, the `round-done` markers with the round's line (`note`) and what the board held then (`basis`). Each
 * oldest first. Like every marker, only comments by people with write access count.
 */
export function readRounds(comments = []) {
  const done = [];
  for (const c of (comments ?? []).filter(trusted)) {
    for (const m of readMarkers([c], 'round-done')) done.push({ ...m, note: stripMarkers(c.body ?? '').replace(ROUND_DONE_HEADING, '').trim() });
  }
  // One lost with its machine never was: whatever it was due for is due still, and at once.
  const lost = readMarkers(comments, 'round-lost').map((m) => m.begun);
  return { runs: readMarkers(comments, 'round').filter((r) => !lost.includes(r.reserved ? r.at : r.begun)), done: done.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)) };
}

/**
 * Hunts for bugs and needless code ("idle work" in lib/plan.mjs) are recorded as markers on an issue of their own, labelled
 * HUNTS_LABEL: `hunt` when one is reserved, with the part it reads, the commit, and which files of it were seen as what; `hunt`
 * again with `begun` when its agent is recorded; and `hunt-done` when it ends, with `stopped` when it did not finish. What a
 * hunt files carries HUNT_FOUND_LABEL, by which a later one finds what was turned down.
 */
export const HUNTS_LABEL = 'bug-hunts';
export const HUNTS_COLOR = 'c2e0c6';
export const HUNTS_DESCRIPTION = "The crew's record of hunts for bugs and needless code";
export const HUNTS_TITLE = 'Hunts for bugs and needless code';
export const HUNTS_BODY =
  'The crew keeps its record of hunts here: which part of the repository an agent read for bugs and needless code while there was nothing else to do, at which commit, and what came of it. Leave this issue open.';
export const HUNT_FOUND_LABEL = 'found-by-hunt';
export const HUNT_FOUND_DESCRIPTION = 'Filed by a hunt for bugs and needless code; close it as not planned and it is not filed again';

/** The words before a finding that turned out wrong, in the comment `crew hunt drop` leaves on the task it was in. */
export const HUNT_DROPPED_HEADING = '**Not a finding after all:**';

/** The hunts recorded in comments (of every issue labelled HUNTS_LABEL): `{ runs, done }`, each oldest first. */
export const readHunts = (comments = []) => ({ runs: readMarkers(comments, 'hunt'), done: readMarkers(comments, 'hunt-done') });

/**
 * The engine's sign of life, for whoever watches from outside its machine (lib/watch.mjs): one marker in the text of an
 * issue labelled SIGN_LABEL, overwritten by every `crew next` that finds something ready or running. In the issue's own
 * text and not in a comment, because only people with write access can change that, and it comes with the list of open
 * issues. It holds `at`; `back`, whether the engine comes back by itself; `held`, what holds work back on purpose
 * (SIGN_HELD); and for a daily cap `until`, when the next task may start. Anyone may read it on a public repository, so
 * it never says more: no reason someone gave, no machine, no other project.
 */
export const SIGN_LABEL = 'sign-of-life';
export const SIGN_TITLE = "The engine's sign of life";
export const SIGN_HELD = { paused: 'the project is paused', limit: 'a limit on agents is reached', 'daily-cap': 'the daily cap on started tasks is reached' };

/** The text of the issue that holds the sign of life. `sign` is `{ at, back, held, until? }`. */
export const signBody = ({ at, back, held = [], until }) =>
  [
    'The crew keeps one thing here: when its engine last looked at the board. It is overwritten each time, and `crew watch` reads it to tell whether the crew stands still. Leave this issue open.',
    `Last looked: ${at}. ${back ? 'It comes back by itself.' : 'It rests until something wakes it.'}${held.length ? ` Held back on purpose: ${held.map((h) => SIGN_HELD[h]).join('; ')}${until ? ` (until ${until})` : ''}.` : ''}`,
    marker('sign', { at, back, held, ...(until ? { until } : {}) }),
  ].join('\n\n');

/**
 * The signs of life in issues labelled SIGN_LABEL, oldest issue first: `{ issue, at, back, held, until? }`, with only
 * `issue` when its text holds none. `rows` must be written by people with write access: the caller leaves out the rest.
 */
export const readSigns = (rows = []) =>
  [...rows].sort((a, b) => a.number - b.number).map((r) => ({ issue: r.number, ...readMarkers([{ body: r.body, createdAt: r.updatedAt, canWrite: true }], 'sign').at(-1) }));

/**
 * On a question crew decided by itself because the owner had not answered in time, until the owner does. Made by the
 * first `crew decide`: it is how the board finds these decisions.
 */
export const DECIDED_LABEL = 'decided-by-crew';
export const DECIDED_COLOR = 'd4c5f9';
export const DECIDED_DESCRIPTION = 'Decided by crew while the owner did not answer; their answer replaces it';

/** How the comment that records such a decision starts (`decidedComment` in lib/decide.mjs). */
export const DECIDED_HEADING = '**Decided by crew';

/** The values `mergeMethod` may take. Rebase merges are left out on purpose: they rewrite the reviewed commits. */
export const MERGE_METHODS = ['squash', 'merge'];

// Only a config without the key gets the default; anything written in it, null included, must be one of the methods.
const methodOf = (cfg) => (cfg?.mergeMethod === undefined ? DEFAULT_CONFIG.mergeMethod : cfg.mergeMethod);

/** What is wrong with a config's `mergeMethod`, or null when nothing is. `crew doctor` reports it; `crew merge` refuses on it. */
export function mergeMethodProblem(cfg) {
  const m = methodOf(cfg);
  if (MERGE_METHODS.includes(m)) return null;
  return `"mergeMethod" in .crew/config.json is ${JSON.stringify(m)}; it must be ${MERGE_METHODS.map((x) => `"${x}"`).join(' or ')}.`;
}

/** The values `review` may take. */
export const REVIEW_MODES = ['run', 'read'];

/** What is wrong with a config's `review`, or null when nothing is. `crew doctor` reports it. */
export function reviewModeProblem(cfg) {
  const v = cfg?.review;
  if (v === undefined || REVIEW_MODES.includes(v)) return null;
  return `"review" in .crew/config.json is ${JSON.stringify(v)}; it must be ${REVIEW_MODES.map((x) => `"${x}"`).join(' or ')}. Until it is, it counts as "run".`;
}

/**
 * Who tests a pull request: 'github', 'worker' or 'reviewer'. Always one of them, since the same checks run by two or
 * three in turn cost far more time than they find. `tasks` are all those of the pull request.
 *   - A task with `Review: run` asks for a reviewer who runs the checks, and one such task decides for all of it.
 *   - Else GitHub, where the project has required checks: nothing merges before they are green.
 *   - Else the reviewer, where the project's `review` is "run" and not every task asks for reading. A mistyped value
 *     counts as "run", so that it never makes a review lighter; `crew doctor` reports it.
 *   - Else the worker, once, before handing in.
 */
export function testerOf(cfg, tasks = []) {
  if (tasks.some((t) => t.review === 'run')) return 'reviewer';
  if (cfg?.requiredChecks?.length) return 'github';
  const project = cfg?.review === undefined ? DEFAULT_CONFIG.review : cfg.review;
  if (project !== 'read' && !(tasks.length && tasks.every((t) => t.review === 'read'))) return 'reviewer';
  return 'worker';
}

/** Whether the reviewer judges by reading, because another step tests. */
export const reviewsByReading = (cfg, tasks = []) => testerOf(cfg, tasks) !== 'reviewer';

/** The problems `crew doctor` finds in a config's values, as messages. Empty when there are none. */
export const configProblems = (cfg) => [mergeMethodProblem(cfg), afterMergeEveryProblem(cfg), reviewModeProblem(cfg), stackOnReviewProblem(cfg), decideAfterProblem(cfg), ...stockProblems(cfg), ...huntProblems(cfg)].filter(Boolean);

/**
 * What `crew doctor` says about a project that names no checks at all, or null. Not a problem either: one that was just
 * made has nothing to check yet.
 */
export const checksNote = (cfg) =>
  cfg?.checks?.length || cfg?.requiredChecks?.length ? null : 'No checks configured, so workers and reviewers have nothing fixed to run. Once there is something to check, have a task put the commands in "checks" in .crew/config.json.';

/**
 * What `crew doctor` says about a project without required checks, or null when it has them. Not a problem to fix: a
 * project may have no CI on its pull requests. But it should be a choice, made knowing the cost.
 */
export const requiredChecksNote = (cfg) =>
  cfg?.requiredChecks?.length
    ? null
    : 'No required checks (`requiredChecks` in .crew/config.json is empty), so nothing on GitHub stops a change that fails its build or its tests before a reviewer is started on it. Each one costs a review, a rework and a second review. If the project runs CI on pull requests, name the checks that must pass there.';

/** What is wrong with a config's `stackOnReview`, or null when nothing is. Only an exact `true` turns stacking on. */
export function stackOnReviewProblem(cfg) {
  const v = cfg?.stackOnReview;
  if (v === undefined || typeof v === 'boolean') return null;
  return `"stackOnReview" in .crew/config.json is ${JSON.stringify(v)}; it must be true or false. Until it is, no task starts on the branch of a pull request in review.`;
}

const wholeFrom = (min) => (v) => Number.isInteger(v) && v >= min;

/** Whether a value is a number of hours `decideAfterHours` may be, in a project or on a machine. */
export const isDecideAfter = wholeFrom(1);

/** What is wrong with a config's `decideAfterHours`, or null when nothing is. A value it cannot be never decides anything. */
export function decideAfterProblem(cfg) {
  const v = cfg?.decideAfterHours;
  if (v === undefined || v === null || v === false || isDecideAfter(v)) return null;
  return `"decideAfterHours" in .crew/config.json is ${JSON.stringify(v)}; it must be a whole number of hours, 1 or more, null for what the machine says, or false for never. Until it is, every question waits for the owner.`;
}

/** After how many hours crew decides a question that can be undone, or null for never. The project's word goes before the machine's. */
export function decideAfter(cfg, machine = null) {
  const v = cfg?.decideAfterHours ?? null;
  if (v === null) return machine;
  return isDecideAfter(v) ? v : null;
}

/** Whether a project has hunts on. Only an exact `true` does. */
export const huntsOn = (cfg) => cfg?.huntBugs === true;

/** How many hunts may start in 24 hours: the config's, or the default when it is not a valid value. */
export const huntsPerDay = (cfg) => (wholeFrom(1)(cfg?.maxHuntsPerDay) ? cfg.maxHuntsPerDay : DEFAULT_CONFIG.maxHuntsPerDay);

/**
 * What is wrong with a config's settings for hunts. `crew doctor` reports each. Idle work never takes the last place, so where
 * there is only one of a kind it would never start, or never be reviewed.
 */
export function huntProblems(cfg) {
  const problems = [];
  const { huntBugs, maxHuntsPerDay } = cfg ?? {};
  if (huntBugs !== undefined && typeof huntBugs !== 'boolean') problems.push(`"huntBugs" in .crew/config.json is ${JSON.stringify(huntBugs)}; it must be true or false. Until it is, no hunt starts.`);
  if (maxHuntsPerDay !== undefined && !wholeFrom(1)(maxHuntsPerDay)) problems.push(`"maxHuntsPerDay" in .crew/config.json is ${JSON.stringify(maxHuntsPerDay)}; it must be a whole number of hunts, 1 or more ("huntBugs": false for none). Until it is, the default holds.`);
  const single = huntsOn(cfg) ? ['maxWorkers', 'maxReviewers', 'maxAgents'].filter((k) => cfg[k] != null && cfg[k] < 2) : [];
  if (single.length) problems.push(`"huntBugs" is on in .crew/config.json, but ${single.map((k) => `"${k}" is ${cfg[k]}`).join(' and ')}. Idle work never takes the last free place, so with fewer than 2 what a hunt finds is never mended.`);
  return problems;
}

const isNames = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim());

// The settings for the stock and for areas: what each may be, in words and as a check. Left out, a key has its default.
const STOCK_SETTINGS = {
  minStock: [(v) => v === null || wholeFrom(0)(v), 'a whole number of tasks, 0 or more (0: no manager round for a low stock), or null for twice maxWorkers'],
  stockRoundEveryMinutes: [wholeFrom(0), 'a whole number of minutes, 0 or more'],
  maxTasksPerArea: [wholeFrom(1), 'a whole number of tasks, 1 or more'],
  singleTaskAreas: [isNames, 'a list of area names'],
  maxTasksPerWorker: [wholeFrom(1), 'a whole number of tasks, 1 or more (1: crew bundles nothing by itself)'],
};
const stockSetting = (cfg, key) => (cfg?.[key] !== undefined && STOCK_SETTINGS[key][0](cfg[key]) ? cfg[key] : DEFAULT_CONFIG[key]);

/** What is wrong with a config's settings for the stock and for areas. `crew doctor` reports each; its default holds until it is fixed. */
export const stockProblems = (cfg) =>
  Object.entries(STOCK_SETTINGS)
    .filter(([key, [ok]]) => cfg?.[key] !== undefined && !ok(cfg[key]))
    .map(([key, [, words]]) => `"${key}" in .crew/config.json is ${JSON.stringify(cfg[key])}; it must be ${words}. Until it is, the default holds.`);

/** The stock below which a manager round is due: the config's, or twice `maxWorkers`, the limit on workers in force. */
export const minStockOf = (cfg, maxWorkers) => stockSetting(cfg, 'minStock') ?? 2 * maxWorkers;

/** How many tasks crew gives one worker at once. */
export const tasksPerWorker = (cfg) => stockSetting(cfg, 'maxTasksPerWorker');

/** The least time between a round for a low stock and the round before it, in minutes. */
export const stockRoundEvery = (cfg) => stockSetting(cfg, 'stockRoundEveryMinutes');

/** How many tasks may be under way at once in an area, by its name. Names ignore case, as `Area:` lines do. */
export function areaLimits(cfg) {
  const single = new Set(stockSetting(cfg, 'singleTaskAreas').map((a) => a.trim().toLowerCase()));
  const max = stockSetting(cfg, 'maxTasksPerArea');
  return (area) => (single.has(area) ? 1 : max);
}

/** What is wrong with a config's `afterMergeEveryMinutes`, or null when nothing is. `crew doctor` reports it. */
export function afterMergeEveryProblem(cfg) {
  const v = cfg?.afterMergeEveryMinutes;
  if (v === undefined || (Number.isInteger(v) && v >= 0)) return null;
  return `"afterMergeEveryMinutes" in .crew/config.json is ${JSON.stringify(v)}; it must be a whole number of minutes, 0 or more (0: after every merge).`;
}

/** The wait between after-merge runs in force: the config's, or 0 (after every merge) when it is not a valid value. */
export const afterMergeEvery = (cfg) => (afterMergeEveryProblem(cfg) ? 0 : (cfg?.afterMergeEveryMinutes ?? 0));

/**
 * The arguments for `gh` that merge pull request `number`, with the project's method. Always pinned to the reviewed
 * commit: if anything was pushed since the verdict, GitHub refuses instead of merging unreviewed work.
 */
export function mergeArgs(cfg, number, repoArgs, sha) {
  const problem = mergeMethodProblem(cfg);
  if (problem) throw new CrewError(`Not merged: ${problem}`);
  return ['pr', 'merge', String(number), ...repoArgs, `--${methodOf(cfg)}`, '--match-head-commit', sha];
}

/**
 * The after-merge state of a commit, from GitHub's list of its statuses (newest first, as
 * `GET /repos/{repo}/commits/{ref}/statuses` returns them). `state` is `queued`, `running`, `success`, `broken`,
 * `blocked`, `other` for anything set by hand, or null when the commit has no such status. `note` is the agent's note
 * on a finished run. `blockedRuns` counts the runs on this commit that ended blocked: GitHub keeps every status ever
 * set, so the commit itself says how often its steps were tried. `verdict` is the newest run on it that judged the
 * code, `{ state: 'ok' | 'broken', note }`, or null: a run that ended blocked, or one queued again on top, does not
 * undo a verdict on the same commit.
 */
export function afterMergeStatus(statuses = []) {
  const mine = (statuses ?? []).filter((x) => x.context === AFTER_MERGE_CONTEXT);
  const s = mine[0];
  if (!s) return { sha: null, state: null, at: null, note: null, blockedRuns: 0, verdict: null };
  // The list does not name its commit; each status's url ends in it.
  const sha = /\/statuses\/([0-9a-f]{40})\b/i.exec(s.url ?? '')?.[1] ?? null;
  const state = afterMergeResult(s.state, s.description);
  const note = ['success', AFTER_MERGE_BROKEN, AFTER_MERGE_BLOCKED].includes(state) ? afterMergeNote(s.description) : null;
  const blockedRuns = mine.filter((x) => afterMergeResult(x.state, x.description) === AFTER_MERGE_BLOCKED).length;
  const judged = mine.find((x) => ['success', AFTER_MERGE_BROKEN].includes(afterMergeResult(x.state, x.description)));
  const verdict = judged ? { state: afterMergeResult(judged.state, judged.description) === 'success' ? 'ok' : AFTER_MERGE_BROKEN, note: afterMergeNote(judged.description) } : null;
  return { sha, state, at: s.created_at ?? null, note, blockedRuns, verdict };
}

/** A status description shortened to what GitHub accepts. */
export const statusDescription = (text) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > STATUS_DESCRIPTION_MAX ? `${t.slice(0, STATUS_DESCRIPTION_MAX - 1)}…` : t;
};

/**
 * A reference in a `Depends on:` line: `#12` for an issue of the same repository, `owner/name#34` for one of another.
 * GitHub's own short form, so the line reads the same on the issue page, where GitHub links both.
 */
const REF_RE = /(?<![\w.\/-])(?:([A-Za-z0-9-]+\/[A-Za-z0-9._-]+))?#(\d+)/g;

/** Whether a dependency is in another repository: those are kept as `owner/name#34`, local ones as a number. */
export const isOutside = (dep) => typeof dep === 'string';

/** A dependency as it is written: `#12` or `owner/name#34`. */
export const refText = (dep) => (isOutside(dep) ? dep : `#${dep}`);

/** `owner/name#34` split into the repository and the number. */
export function splitRef(dep) {
  const i = dep.lastIndexOf('#');
  return { repo: dep.slice(0, i), number: Number(dep.slice(i + 1)) };
}

/**
 * Reads `Depends on:`, `Area:`, `Together with:` and `Fixes check:` lines from an issue body. Tolerates list bullets and bold. `deps`
 * holds numbers for issues of the same repository and `owner/name#34` strings for issues of others, in the order
 * written. Given `repo`, the issue's own repository, a reference to it written out in full counts as local.
 */
export function parseFields(body = '', repo = null) {
  const line = (name) => {
    const re = new RegExp(`^[ \\t]*(?:[-*][ \\t]*)?\\**${name}\\**[ \\t]*:\\**[ \\t]*(.*)$`, 'im');
    const m = re.exec(body ?? '');
    return m ? m[1].trim() : '';
  };
  const own = repo ? repo.toLowerCase() : null;
  const refs = [...line('Depends on').matchAll(REF_RE)].map(([, slug, n]) => (slug && slug.toLowerCase() !== own ? `${slug}#${Number(n)}` : Number(n)));
  const deps = [...new Set(refs)];
  const area = line('Area')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && !/^(none|n\/a|—|-)$/.test(s));
  // Tasks to be done in the same pull request. Only tasks of this repository: one pull request cannot close another's.
  const together = [...new Set([...line('Together with').matchAll(REF_RE)].filter(([, slug]) => !slug || slug.toLowerCase() === own).map(([, , n]) => Number(n)))];
  // The required check this task mends, for one that fails everywhere (`brokenChecks` in lib/plan.mjs).
  const fixesCheck = line('Fixes check');
  // A mission, and a part of one that goes in earlier (see "missions" below).
  const mission = /^`?yes\b/i.test(line('Mission'));
  const [, , part] = [...line('Part of').matchAll(REF_RE)].find(([, slug]) => !slug || slug.toLowerCase() === own) ?? [];
  // Idle work: it starts only while nothing else can (see "idle work" in lib/plan.mjs).
  const idle = /^`?yes\b/i.test(line('Idle'));
  return { deps, area, together, ...(idle ? { idle } : {}), ...(fixesCheck ? { fixesCheck } : {}), ...(mission ? { mission } : {}), ...(part ? { partOf: Number(part) } : {}), ...parseTakes(line('Takes')) };
}

/**
 * Whether a brief says its work needs the machine the engine runs on: a line `Runs on: main machine`. Such a task's
 * worker is never started on another machine (`machine.hosts`, lib/plan.mjs), and its reviewer only when it judges by
 * reading.
 */
export const runsOnMain = (body = '') => /^[ \t]*(?:[-*][ \t]*)?\**Runs on\**[ \t]*:\**[ \t]*`?(?:the )?main machine\b/im.test(body ?? '');

/**
 * Whether a brief says its work needs nothing of the machine the engine runs on: a line `Runs on: any machine`. Only a
 * job needs it to run elsewhere, and its report to be reviewed there: a job acts on the world, often with what only this
 * machine has, so without the line it stays here. A brief with both lines stays here too.
 */
export const runsAnywhere = (body = '') => !runsOnMain(body) && /^[ \t]*(?:[-*][ \t]*)?\**Runs on\**[ \t]*:\**[ \t]*`?any machine\b/im.test(body ?? '');

/**
 * The review a brief asks for with a line of its own: `Review: run` or `Review: read` (REVIEW_MODES). null without
 * one: the project's setting holds. As with that setting, only "read" gives up the second run of the checks; any other
 * value ("run, it touches sign-in", or a mistyped one) asks for the deeper review.
 */
export function reviewAsked(body = '') {
  const m = /^[ \t]*(?:[-*][ \t]*)?\**Review\**[ \t]*:\**[ \t]*(.*)$/im.exec(body ?? '');
  const value = (m?.[1] ?? '').replace(/[`*]/g, '').trim().replace(/\.$/, '').toLowerCase();
  if (!value || /^(none|n\/a|—|-)$/.test(value)) return null;
  return value === 'read' ? 'read' : 'run';
}

/**
 * The issues a pull request description closes, in the order written. Reads `Closes #12, #13, #14` as all three, and
 * `Fixes #4 and #5` as both: the form crew writes for a pull request that covers several tasks. Like GitHub, it skips
 * code (fenced blocks and inline) and HTML comments, where a description quotes the syntax without meaning it.
 * It orders and checks; which issues a pull request really closes is GitHub's to say (`closingIssuesReferences`).
 */
export function closedInBody(body = '') {
  const out = [];
  const prose = (body ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*\r?$|(?![\s\S]))/gm, ' ')
    .replace(/(`+)[\s\S]*?\1/g, ' ');
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]+#\d+(?:[ \t]*(?:,|\band\b|,[ \t]*and\b)[ \t]*#\d+)*/gi;
  for (const m of prose.matchAll(re)) {
    for (const [, n] of m[0].matchAll(/#(\d+)/g)) if (!out.includes(Number(n))) out.push(Number(n));
  }
  return out;
}

/**
 * Whether a brief's `Fixes check:` line (`line`, names of checks separated by commas) names this one. Compared as a whole
 * and not split first, since GitHub's own names for a matrix of jobs hold commas: `test (ubuntu, 22)`.
 */
export function namesCheck(line, name) {
  const plain = (text) => `,${String(text ?? '').replace(/[`*]/g, '').split(',').map((s) => s.trim().toLowerCase()).join(',')},`;
  return Boolean(String(name ?? '').trim()) && plain(line).includes(plain(name));
}

/**
 * Tasks in an order in which each comes after those of them it depends on, and otherwise as given: how one worker does
 * a group (`Together with`). Where they depend on each other in a circle there is no such order, and one is as good as
 * another.
 */
export function inDependencyOrder(tasks) {
  const left = new Map(tasks.map((t) => [t.number, t]));
  const out = [];
  const visit = (t) => {
    if (!left.delete(t.number)) return;
    for (const d of t.deps ?? []) if (left.has(d)) visit(left.get(d));
    out.push(t);
  };
  tasks.forEach(visit);
  return out;
}

/** Numbers given as `13,14` or `#13, #14`, as `--also` takes them. */
export function numberList(text) {
  const parts = String(text ?? '').split(/[\s,]+/).filter(Boolean);
  const out = parts.map((p) => Number(p.replace(/^#/, '')));
  return out.every((n) => Number.isInteger(n) && n > 0) ? [...new Set(out)] : null;
}

/** What a counter may be called: what `crew counter set` accepts and a `Takes:` line can name. */
export const COUNTER_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * The value of a `Takes:` line: names of counters, one number of each, `migration x2` for two. `takes` lists each name
 * once, in the order written, with the counts of repeats added up. `badTakes` holds the entries that could not be read,
 * as written, so they can be reported instead of quietly taking nothing.
 */
export function parseTakes(value = '') {
  const counts = new Map();
  const badTakes = [];
  for (const raw of String(value ?? '').replace(/[`*]/g, '').split(',')) {
    const entry = raw.trim();
    if (!entry || /^(none|n\/a|—|-)$/i.test(entry)) continue;
    // The count needs a space before it, so a name such as `box2` is not read as `bo` twice.
    const m = /^(\S+?)(?:\s+[x×]\s*(\d+))?$/i.exec(entry);
    const name = m?.[1].toLowerCase();
    const count = m?.[2] === undefined ? 1 : Number(m[2]);
    if (!m || !COUNTER_NAME.test(name) || count < 1) badTakes.push(entry);
    else counts.set(name, (counts.get(name) ?? 0) + count);
  }
  return { takes: [...counts].map(([name, count]) => ({ name, count })), badTakes };
}

/** Returns the body with its field `name` (a line `Name: value`) set, at the end when it has none. */
function setField(body, name, value) {
  const re = new RegExp(`^([ \\t]*(?:[-*][ \\t]*)?\\**${name}\\**[ \\t]*:\\**)[ \\t]*.*$`, 'im');
  if (re.test(body)) return body.replace(re, `$1 ${value}`);
  return `${body.trimEnd()}\n\n${name}: ${value}\n`;
}

/** The text of a task as idle work: with a line `Idle: yes` among its fields. */
export const idleText = (body) => (parseFields(body).idle ? body : setField(body, 'Idle', 'yes'));

/** Returns the body with its `Depends on:` line set to the given dependencies (numbers, or `owner/name#34`). */
export const setDependsOn = (body, deps) => setField(body, 'Depends on', deps.length ? [...new Set(deps)].map(refText).join(', ') : 'none');

/** The text under a `## Name` heading of a brief, up to the next heading or the `---` before its fields. null when absent. */
export const briefSection = (body, name) => {
  const m = new RegExp(`^##+[ \\t]*${name}[ \\t]*$([\\s\\S]*?)(?=^##+[ \\t]|^---[ \\t]*$|(?![\\s\\S]))`, 'im').exec(body ?? '');
  return m ? m[1].trim() : null;
};

/** What a draft says it waits for, under `## Before this is ready`; '' when it does not say. A comment in it is no text. */
export const draftWaitsFor = (body) => (briefSection(body, 'Before this is ready') ?? '').replace(/<!--[\s\S]*?-->/g, '').trim();

/**
 * What a job's brief must say besides what every brief says: what must not happen. A job acts on real servers,
 * accounts and budgets, often beyond undoing, so the limits it works within are written down before anyone starts
 * it, draft or not, and the reviewer checks the world against them afterwards.
 */
export function jobBriefProblems(body = '') {
  return briefSection(body, 'What must not happen') ? [] : ['No "## What must not happen" section, or it is empty. A job needs it: the worker stays inside it, and the reviewer checks the world against it.'];
}

/** What a task brief must contain before a worker can do it without asking. Returns a list of problems. */
export function briefProblems(body = '', { job = false } = {}) {
  const problems = [];
  const section = (name) => briefSection(body, name);
  const goal = section('Goal');
  if (!goal) problems.push('No "## Goal" section, or it is empty.');
  const criteria = section('Acceptance criteria');
  if (criteria == null) problems.push('No "## Acceptance criteria" section.');
  else if (!/^[ \t]*[-*][ \t]*\[[ xX]\]/m.test(criteria)) {
    problems.push('"## Acceptance criteria" has no checklist item ("- [ ] ..."). A reviewer checks the work against these.');
  }
  if (job) problems.push(...jobBriefProblems(body));
  return problems;
}

// ---- missions ------------------------------------------------------------------------------------------------------------
//
// A task one chat works towards round after round until its goal is met (`crew task --here --mission`, roles/mission.md).
// It is a task built in a chat (`isOwnersChat` in lib/plan.mjs) with a line `Mission: yes` among its fields: the board says
// it, so a new chat, the planner and the reviewer can all read it. What each round tried stands in comments on the task
// (`crew note`). A part that goes in earlier is a task of its own in the same chat, with a line `Part of: #<mission>`. So its
// pull request closes that task and never the mission, and its reviewer has a text to hold it against.

/** After how many rounds without visible gain a mission stops when its text does not say. */
export const MISSION_ROUNDS = 2;

/** What keeps a text from being a mission: a goal, and what can be looked at to see that it is met. Comments are no text. */
export function missionProblems(body = '') {
  const text = String(body ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const problems = briefProblems(text);
  const criteria = briefSection(text, 'Acceptance criteria');
  if (criteria && /^[ \t]*[-*][ \t]*\[[ xX]\]/m.test(criteria) && !/^[ \t]*[-*][ \t]*\[[ xX]\][ \t]*\S/m.test(criteria)) problems.push('"## Acceptance criteria" has only empty items. Say in each what one looks at to see that the goal is met.');
  return problems;
}

/**
 * The text of a task as a mission's: marked as one, and with its limits written out when it says none, so that whoever
 * takes it over reads them there. One that is a mission already stays as it is.
 */
export function missionText(body) {
  let text = String(body ?? '');
  if (briefSection(text, 'Limits') == null) {
    const limits = `## Limits\n\n- Spending: nothing.\n- Stops after ${MISSION_ROUNDS} rounds in a row without visible gain.`;
    // Before the fields at the end, which stand under the last `---`.
    const fields = /^---[ \t]*\r?\n(?![\s\S]*^(?:#|---[ \t]*$))/m.exec(text);
    text = fields ? `${text.slice(0, fields.index).trimEnd()}\n\n${limits}\n\n${text.slice(fields.index)}` : `${text.trimEnd()}\n\n${limits}\n\n---\n`;
  }
  return parseFields(text).mission ? text : setField(text, 'Mission', 'yes').replace(/\n\nMission: yes\n$/, '\nMission: yes\n');
}

/** The text of a task as a part of mission `n`. */
export const partText = (body, n) => setField(body, 'Part of', `#${n}`);

/** A task's new text (`text`) with what its old one (`before`) says it is: a mission, or a part of one. */
export function keepMission(before, text) {
  const { mission, partOf } = parseFields(before);
  return mission ? missionText(text) : partOf ? partText(text, partOf) : text;
}

/** How long each of the three lines of a round's note may be: the next chat reads them all. */
export const MISSION_NOTE_MAX = 600;

const MISSION_NOTE_HEADING = /^\*\*Round \d+ of the mission\*\*\s*/;

/** The comment `crew note` leaves for a round: what was tried, what it showed and what comes next, each on a line. */
export const missionNote = ({ round, tried, showed, next, at }) => `**Round ${round} of the mission**\n\n- Tried: ${tried}\n- Showed: ${showed}\n- Next: ${next}\n\n${marker('mission-note', { round, at })}`;

/** The notes of a mission's rounds in its comments, oldest first: `{ round, at, text }`. Like every marker, only comments by people with write access count. */
export const readMissionNotes = (comments = []) =>
  (comments ?? [])
    .filter(trusted)
    .flatMap((c) => readMarkers([c], 'mission-note').map(({ round, at }) => ({ round, at, text: stripMarkers(c.body ?? '').replace(MISSION_NOTE_HEADING, '').trim() })))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

/**
 * The playbook's "Opens the line" section: which CI workflows, green on the newest commit, open a stopped line without an
 * agent. Each list item is a workflow's name; a line `Owed: ...` says which after-merge steps they do not cover. Returns
 * `{ names, owed }`, or null when there is no such section. Other text in it is for people. A section that names nothing
 * gives no names, which never counts as "all of them are green" (`lineOpening` in lib/plan.mjs).
 */
export function lineOpeners(text) {
  if (!String(text ?? '').trim()) return null;
  const lines = String(text).split(/\r?\n/);
  const names = lines.map((l) => /^[ \t]*[-*][ \t]+(.+?)[ \t]*$/.exec(l)?.[1].replace(/^(["`'])(.+)\1$/, '$2').trim()).filter((n) => n && !/^Owed:/i.test(n));
  const owed = lines.map((l) => /^[ \t]*(?:[-*][ \t]+)?Owed:[ \t]*(.+?)[ \t]*$/i.exec(l)?.[1]).filter(Boolean).join('; ');
  return { names: [...new Set(names)], owed: owed || 'every after-merge step those checks do not cover' };
}

const OPENED = 'line opened by checks';

/** The note on after-merge steps recorded as passed because checks opened the line. What is owed comes early: a status is cut short. */
export const openedNote = ({ names, owed }) => `${OPENED}; steps still owed: ${owed} (green: ${names.join(', ')})`;
/** Whether the steps with this note were recorded as passed that way, and so never ran. */
export const isOpenedNote = (note) => String(note ?? '').startsWith(OPENED);

/** Splits a markdown document into its `## ` sections, keyed by lower-cased heading. */
export function sections(markdown = '') {
  const out = {};
  let key = null;
  for (const raw of markdown.split(/\r?\n/)) {
    const m = /^##[ \t]+(.+?)[ \t]*$/.exec(raw);
    if (m) {
      key = m[1].toLowerCase();
      out[key] = '';
    } else if (key) out[key] += `${raw}\n`;
  }
  for (const k of Object.keys(out)) out[k] = out[k].trim();
  return out;
}

export const MACHINE_RULES_HEADING = 'Rules for every project on this machine:';
export const PROJECT_RULES_HEADING = 'Project rules, from the playbook:';

/**
 * The named sections of the machine's playbook and the project's, as one text: the machine's first, under their own
 * heading, then the project's. Both are split with `sections()`. The headings keep the two apart, so an agent that
 * edits the project's playbook does not copy the machine's rules into it, and can tell where a rule came from.
 * '' when neither has anything in those sections.
 */
export function mergeRules(machine = {}, project = {}, names = [], headings = [MACHINE_RULES_HEADING, PROJECT_RULES_HEADING]) {
  const pick = (book) => names.map((n) => book[n]).filter(Boolean).join('\n\n');
  return [
    [headings[0], pick(machine)],
    [headings[1], pick(project)],
  ]
    .filter(([, text]) => text)
    .map(([heading, text]) => `${heading}\n${text}`)
    .join('\n\n');
}

/**
 * What `crew role manager` prints: the role, then the "Everyone" and "Manager" rules of the machine's playbook and of
 * the project's. A manager's chat starts from this command and the board, and no brief carries the playbooks to it,
 * so rules written for the manager reach it only here. `project` is null outside a project.
 */
export const managerRoleText = (role, machine = {}, project = null) =>
  [role.trimEnd(), mergeRules(machine, project ?? {}, ['everyone', 'manager'], ['## Rules for every project on this machine', '## Rules for this project'])]
    .filter(Boolean)
    .join('\n\n');

/**
 * What `crew role builder` prints, for a chat in which the owner has something built (`crew task --here`): the role, what it
 * has to know of the project (`about`, from lib/briefs.mjs), and the "Everyone" and "Workers" rules of both playbooks. A chat
 * has no brief that would carry them. `about` and `project` are null outside a project.
 */
export const builderRoleText = (role, about, machine = {}, project = null) =>
  [role.trimEnd(), about, mergeRules(machine, project ?? {}, ['everyone', 'workers'], ['## Rules for every project on this machine', '## Rules for this project'])]
    .filter(Boolean)
    .join('\n\n');

/**
 * Who may speak for the project. On a public repository anyone can comment on an issue, so a comment is believed,
 * shown to an agent, or read for markers only when its author has write access: the owner of the repository, or someone
 * GitHub was asked about, or crew's own App (`canWrite`, set by `markComments` in lib/writers.mjs). That GitHub calls the author a member
 * or a collaborator is not enough: both can be people who may only read. A comment nobody asked about is not believed.
 */
export const trusted = (comment) => comment?.authorAssociation === 'OWNER' || comment?.canWrite === true;

/** Whether a comment's author can have write access at all, so that it is worth asking. Anyone else is a stranger. */
export const claimsAccess = (comment) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(comment?.authorAssociation);

/** The login of whoever did something, or null for a deleted account and for an app, which is nobody with access. */
export const actorLogin = (actor) => (actor?.login && (actor.__typename ?? 'User') === 'User' ? actor.login : null);

/**
 * Whether `actor` is crew's own GitHub App (`app`: its slug, null without one). GitHub must say it is an app: a person
 * could carry the same name. GraphQL gives an app's slug as its login; no two apps share one.
 */
export const isOwnApp = (actor, app) => Boolean(app) && actor?.__typename === 'Bot' && String(actor.login).toLowerCase() === app.toLowerCase();

/** Whether `actor` is one of the Apps whose records are believed on a project (`apps`: their slugs): its own and its former ones. */
export const isBelievedApp = (actor, apps) => apps.some((app) => isOwnApp(actor, app));

/**
 * Why an issue's text is not the project's own, or null when it is: `{ did, who }`. Its author can change it at any
 * time, whoever labelled it a task, so an issue opened by someone without write access never counts, whatever was done
 * to it since; nor does one that such a person edited last. `did` is 'opened' or 'edited', `who` a login or null. What
 * crew's own App wrote, or a former one of the project (`apps`), is the project's; any other app is nobody with access.
 */
export function writtenOutside(issue, writes, apps = []) {
  const mayWrite = (actor) => isBelievedApp(actor, apps) || writes(actorLogin(actor));
  if (!mayWrite(issue.author)) return { did: 'opened', who: actorLogin(issue.author) };
  if (!issue.editor && !issue.lastEditedAt) return null;
  return mayWrite(issue.editor) ? null : { did: 'edited', who: actorLogin(issue.editor) };
}

/** Who wrote an issue that does not count, in words: "it was opened by someone, who has no write access here". */
export const outsideText = ({ did, who }) => `it was ${did === 'edited' ? 'edited last' : 'opened'} by ${who ?? 'an app or a deleted account'}, who has no write access here`;

/** What to do about an issue someone without write access wrote, when its content is wanted. */
export const outsideWayOut = (n, question = false) =>
  question
    ? `If the owner should decide it, the manager files a question in its own words that refers to #${n} (\`crew ask\`), and takes the label off #${n}.`
    : `If the work is wanted, the manager files a task in its own words that refers to #${n} (\`crew task\`), and takes the label off #${n}.`;

/** Text by someone without write access, made to read as a quotation: every line starts with "> ", however it is broken. */
export const quoted = (text) => String(text ?? '').trim().split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).map((l) => `> ${l}`.trimEnd()).join('\n');

// Markers are HTML comments, so GitHub hides them and people reading the issue see only the sentence beside them.
export const marker = (kind, data) => `<!-- crew:${kind} ${JSON.stringify(data)} -->`;

/**
 * The markers of one kind in the comments that are believed, oldest first. `byApp` is set on one that crew's own App
 * wrote; it comes from who wrote the comment, so a marker that claims it for itself loses it.
 */
export function readMarkers(comments = [], kind) {
  const re = new RegExp(`<!--\\s*crew:${kind}\\s+(\\{.*?\\})\\s*-->`, 'g');
  const out = [];
  for (const c of comments.filter(trusted)) {
    for (const m of (c.body ?? '').matchAll(re)) {
      try {
        const { byApp: _claimed, ...data } = JSON.parse(m[1]);
        out.push({ at: c.createdAt, ...data, ...(c.byApp ? { byApp: true } : {}) });
      } catch {
        // A hand-edited marker is not worth failing a tick over.
      }
    }
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/**
 * The records of agents at work in these comments (`run` markers), oldest first. One without its thread takes it over from
 * an earlier one of the same agent, by its `ref`: older versions of crew dropped it when they wrote a record anew, and
 * without it nobody can look at that agent.
 */
export function readRuns(comments = []) {
  const threads = new Map();
  return readMarkers(comments, 'run').map((r) => {
    if (!r.ref) return r;
    if (r.thread) threads.set(r.ref, r.thread);
    return r.thread || !threads.has(r.ref) ? r : { ...r, thread: threads.get(r.ref) };
  });
}

/**
 * What the record of an agent says when it is written anew (`crew claim <issue> --ref <ref>`, which restarts its clock):
 * all that its last one said, but for the time. `runs` are the records on the task (`readRuns`). `again` says that
 * nothing new was asked of it, so that a rework does not count as another try. null: nothing is recorded of this agent.
 */
export function recordAgain(runs, ref) {
  const before = runs.findLast((r) => r.ref === ref);
  if (!before) return null;
  const { at: _, byApp: __, ...rest } = before;
  return { ...rest, again: true };
}

/**
 * The task this one is done together with, by whose worker, from its comments: `{ lead, at }`, as `crew claim <lead>
 * --also` noted it here, or null. Null too once this one was started or given back on its own after that.
 */
export function groupedWith(comments = []) {
  const at = (kind) => Date.parse(readMarkers(comments, kind).at(-1)?.at ?? 0);
  if (!(at('grouped') > Math.max(at('run'), at('release')))) return null;
  const { lead, at: since } = readMarkers(comments, 'grouped').at(-1);
  return { lead, at: since };
}

/**
 * How many workers were started on a task and gave it up, from its `release` markers: what `maxAttempts` is counted
 * against. A release marked `noWorker` freed a reservation that never got a worker, so it was no attempt. Nor are those
 * up to the newest escalation: whoever made the task ready after it wants it tried again.
 */
export const attemptsOf = (comments = []) => {
  const all = readMarkers(comments, 'release');
  return all.slice(all.findLastIndex((m) => m.escalated) + 1).filter((m) => !m.noWorker).length;
};

export const stripMarkers = (text = '') => text.replace(/<!--\s*crew:[\s\S]*?-->\s*/g, '').trim();

/**
 * Why an agent ended as blocked, from what it said of late (oldest first): the reason on the line `RESULT: blocked=<reason>`
 * its last message ends with, or null. Only the last such line of the last message counts, since an agent may quote its
 * brief before it, and an earlier message was the end of an earlier turn.
 */
export function blockedReason(said = []) {
  const message = said.findLast((text) => String(text ?? '').trim()) ?? '';
  const [, around = '', result = ''] = [...message.matchAll(/^[ \t>]*([*`_]*)RESULT:[ \t]*(.*)$/gm)].at(-1) ?? [];
  const reason = /^blocked\s*=\s*(.*)$/i.exec(result.trim())?.[1] ?? '';
  // The line as a whole may be bold or code; what stands around the reason alone is part of it.
  return (around && reason.endsWith(around) ? reason.slice(0, -around.length) : reason).trim() || null;
}

/**
 * The rules in the "Engine" sections of the machine's playbook and the project's (texts), one by one: `[{ from, rule }]`,
 * `from` being `machine` or `project`. An engine thread reads and follows them. A program does what is in its code and can
 * follow none of them. A rule is an item of a list with what belongs to it, or a paragraph.
 */
export function engineRules({ machine = '', project = '' } = {}) {
  const rulesIn = (book) => {
    const rules = [];
    let open = false;
    for (const line of (sections(book ?? '').engine ?? '').replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
      const words = line.trim();
      if (!words) open = false;
      else if (/^([-*+]|\d+[.)])\s/.test(line) || (!open && !/^\s/.test(line)) || !rules.length) {
        rules.push(words.replace(/^([-*+]|\d+[.)])\s+/, ''));
        open = true;
      } else {
        rules[rules.length - 1] += ` ${words}`;
        open = true;
      }
    }
    return rules.filter((r) => !/^(none|nothing)\.?$/i.test(r));
  };
  return [['machine', machine], ['project', project]].flatMap(([from, book]) => rulesIn(book).map((rule) => ({ from, rule })));
}

/** The words before the reason in the comment `crew escalate` leaves on a task. */
export const ESCALATED_HEADING = '**The crew cannot get this done by itself:**';

/**
 * The newest time the crew gave a task up for a manager or the owner to look at (`crew escalate`), from its comments:
 * `{ at, reason, stands }`, with `question` when crew filed a question for the owner with it, or null. Its marker is a
 * `release` with `escalated: true`. `stands` is false once anything happened to the task after it: a worker was started,
 * or it was released, blocked or made to wait for another reason.
 */
export function readEscalation(comments = []) {
  const words = (c) => stripMarkers(c.body ?? '').replace(ESCALATED_HEADING, '').trim().split(/\n\s*\n/)[0];
  const all = (comments ?? []).filter(trusted).flatMap((c) => readMarkers([c], 'release').filter((m) => m.escalated).map((m) => ({ ...m, reason: words(c) })));
  const newest = all.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
  if (!newest) return null;
  const later = ['run', 'release', 'wait'].flatMap((kind) => readMarkers(comments, kind)).some((m) => Date.parse(m.at) > Date.parse(newest.at));
  return { at: newest.at, reason: newest.reason, stands: !later, ...(newest.question ? { question: newest.question } : {}) };
}

/**
 * The words crew puts before what the manager wrote in a request (`crew cancel`, `crew steer`). The request's text
 * lives in the comment itself, not in its marker: free text inside an HTML comment could end it early.
 */
export const CANCEL_HEADING = '**Cancelled by the manager:**';
export const STEER_HEADING = '**New directions from the manager:**';

/**
 * The manager's requests about a task in flight, from its comments, each kind oldest first: `cancel` (with `reason`
 * and `draft`), `stopped`, `steer` (with `message`) and `steered`. A request is honoured once: the planner compares
 * the newest request with the newest marker that says it was done.
 */
export function readRequests(comments = []) {
  const words = (kind, heading, key) => {
    const out = [];
    for (const c of (comments ?? []).filter(trusted)) {
      for (const m of readMarkers([c], kind)) out.push({ ...m, [key]: stripMarkers(c.body ?? '').replace(heading, '').trim() });
    }
    return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  };
  return {
    cancel: words('cancel', CANCEL_HEADING, 'reason'),
    stopped: readMarkers(comments, 'stopped'),
    steer: words('steer', STEER_HEADING, 'message'),
    steered: readMarkers(comments, 'steered'),
  };
}

/** What a job's report says it came to (`crew report --result`). */
export const JOB_RESULTS = ['done', 'failed'];

/**
 * Where a job stands, from the comments on its issue: its reports (`crew report`), the verdicts on them (`crew verdict
 * --job`), the reviewers started on them (`crew review-start --job`) and the reviews given up (`crew review-clear
 * --job`), each oldest first. A verdict names the report it was given on, so one given on an earlier report never
 * counts for a later one. Like every marker, only comments by people with write access are read.
 */
export function readJob(comments = []) {
  return {
    reports: readMarkers(comments, 'report'),
    verdicts: readMarkers(comments, 'verdict'),
    reviewRuns: readRuns(comments).filter((r) => r.role === 'reviewer'),
    reviewCleared: readMarkers(comments, 'review-cleared'),
  };
}

/**
 * Text an agent wrote into a comment, made unable to carry a marker. A job's report is a record of what commands
 * printed, and that output comes from outside: a server, a log, a web page. Posted as it is, by an account with write
 * access, a marker inside it would be believed, and a forged verdict would close the job unreviewed. Every `<!--`
 * gets an invisible zero-width space after its `<`: the text still shows what was printed, in code blocks too, but
 * neither GitHub nor `readMarkers` reads it as a comment.
 */
export const inertMarkers = (text = '') => String(text ?? '').replace(/<!--/g, '<\u200b!--');

/** The comment `crew report` posts: the worker's record, made inert, then the one marker that counts. */
export const jobReportComment = (result, body, at) => `## Job report: ${result}\n\n${inertMarkers(body)}\n\n${marker('report', { result, at })}`;

/**
 * The comment `crew report` posts for a worker that stopped to ask the owner: what it did, for whoever goes on. Its marker is
 * not a report's, so nothing reviews the job, closes it or counts it as handed in by it (`readJob`, lib/handed-in.mjs).
 */
export const jobRecordComment = (body, at) => `## Job record: its worker stopped to ask the owner\n\nNot a report to review: the job goes on once the question is answered. A step that is done by this record is not done again.\n\n${inertMarkers(body)}\n\n${marker('job-record', { at })}`;

/** The comment `crew verdict --job` posts on the report of `report` (`{ result, at }`). */
export function jobVerdictComment(result, report, body, at) {
  const heading = result === 'approve' ? '## Job review: approved' : '## Job review: changes needed';
  return `${heading}\n\nOn the report of ${report.at} (${report.result}).\n\n${inertMarkers(body)}\n\n${marker('verdict', { result, report: report.at, at })}`;
}

export function slugify(title, max = 40) {
  const s = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // accents off, so "één" becomes "een" and not "e-e-n"
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s.slice(0, max).replace(/-+$/, '') || 'task';
}
