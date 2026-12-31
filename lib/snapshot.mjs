// Reads the state of a project's board from GitHub into one plain object. The board is the truth: a snapshot is kept
// only for a few seconds, and forgotten as soon as crew changes the board (`loadSnapshot`).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CrewError, ghApi, ghJson, git, sh, shAsync } from './sh.mjs';
import { LimitError } from './limits.mjs';
import { asker, askerAsync, walk, walkAsync } from './conditional.mjs';
import { branchFile, commentsFor, commentsOn, editorLogins, holdsCommit, oneRow, openRows, ruledChecks, withEditors } from './reads.mjs';
import * as shape from './shapes.mjs';
import { AFTER_MERGE_BASELINE, AFTER_MERGE_BROKEN, AFTER_MERGE_CONTEXT, AFTER_MERGE_RUNNING, DECIDED_LABEL, DEFAULT_CONFIG, REVIEW_CONTEXT, ROUNDS_LABEL, SIGN_LABEL, STATE_LABELS, STILL_LABEL, actorLogin, claimsAccess, afterMergeNote, afterMergeOkNote, afterMergeEvery, afterMergeResult, afterMergeStatus, attemptsOf, closedInBody, groupedWith, isFixMainKey, isOpenedNote, isOutside, lineOpeners, parseFields, readEscalation, readJob, readMarkers, readMissionNotes, readRequests, readRounds, readRuns, readSigns, reviewAsked, runsAnywhere, runsOnMain, sections, splitRef, stateOf, HUNTS_LABEL, HUNT_FOUND_LABEL, HUNT_DROPPED_HEADING, readHunts, stripMarkers } from './model.mjs';
import { cleanupIsOff, machineDefaults, machineLoad, machineProject, machineRecord, projectApp, readSnapshot, readState, saveSnapshot, writeState } from './state.mjs';
import { chatsHere } from './way.mjs';
import { savedOrder } from './project.mjs';
import { CHORES_FILE, readChores } from './chores.mjs';
import { keyOf } from './import.mjs';
import { COUNTERS_LABEL, parseCounters, pickCounters } from './counters.mjs';
import { isBehind, readOutdated } from './outdated.mjs';
import { seenBy } from './handed-in.mjs';
import { claimedWith, isApproved, lateChecks, mayGetReview, ownReview, requiredChecksState, stackOf } from './plan.mjs';
import { authorsOf, commentersOf, markComments, markedLists, peopleOf } from './writers.mjs';

/** `owner/name` of the GitHub repository a remote's address points at, or null. */
export function slugOfRemote(url) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Finds the repository: `--repo owner/name`, or the origin remote of the folder the command runs in. */
export function repoContext(flags = {}) {
  const top = sh('git', ['rev-parse', '--show-toplevel'], { allowFail: true });
  const root = top.code === 0 ? top.out.trim() : null;
  let slug = typeof flags.repo === 'string' ? flags.repo : null;
  if (!slug) {
    if (!root) throw new CrewError('Not inside a git repository. Run this from the project folder, or pass --repo owner/name.');
    const url = sh('git', ['remote', 'get-url', 'origin'], { cwd: root, allowFail: true }).out.trim();
    slug = slugOfRemote(url);
    if (!slug) throw new CrewError(`This folder's origin remote ("${url || 'none'}") is not a GitHub repository.`);
  }
  // `ownFolder`: the repository is the folder's own, so the folder can be remembered as the project's.
  return { slug, root, R: ['-R', slug], ownFolder: Boolean(root) && typeof flags.repo !== 'string' };
}

/**
 * The project's main checkout: the folder whose `.git` the checkout at `root` shares. A worker's worktree goes once
 * its task is done; the main checkout stays. null when there is none, as for a bare repository.
 */
export function mainCheckout(root) {
  const r = sh('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, allowFail: true });
  if (r.code !== 0) return null;
  const dir = r.out.trim().replace(/\\/g, '/');
  return dir.endsWith('/.git') ? dir.slice(0, -'/.git'.length) : null;
}

/** The repository that the origin remote of the checkout at `root` names, or null. */
const originSlug = (root) => slugOfRemote(sh('git', ['remote', 'get-url', 'origin'], { cwd: root, allowFail: true }).out.trim());

/** Whether `folder` is there and is itself a main checkout of the project, not merely a folder inside another one. */
const isCheckoutOf = (slug, folder) => existsSync(folder) && mainCheckout(folder) === folder && originSlug(folder)?.toLowerCase() === slug.toLowerCase();

/**
 * Saves the project's main checkout in its record on this machine, so that `crew overview`, which runs from anywhere,
 * can read the project's config where its engine does, and agents can be started there. A second clone is its own main
 * checkout and may be gone tomorrow, so it does not take the place of a recorded folder that still is a checkout of the
 * project. Every command run in a checkout passes here: only one in another folder than the recorded one looks at that.
 */
export function rememberFolder(ctx) {
  if (!ctx.ownFolder) return null;
  const folder = mainCheckout(ctx.root);
  try {
    const recorded = readState(ctx.slug).folder;
    if (folder && recorded !== folder && !(recorded && isCheckoutOf(ctx.slug, recorded))) writeState(ctx.slug, { folder });
  } catch (e) {
    // A broken record is reported by the commands that need it; remembering a folder is not worth failing over.
    if (!(e instanceof CrewError)) throw e;
  }
  return folder;
}

const set = (o = {}) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v != null));

/**
 * Which model each role runs on: the project's choice where it made one, else this machine's default, else nothing
 * (inherit). Provider names differ from machine to machine, so a project normally leaves them unset.
 */
const modelsFor = (project) => ({ ...DEFAULT_CONFIG.models, ...set(machineDefaults().models), ...set(project) });

/** A file of the project's (`.crew/config.json`, say): from the checkout, else from the default branch. null if neither has it. */
function readProjectFile(ctx, path) {
  const local = ctx.root ? join(ctx.root, ...path.split('/')) : null;
  if (local && existsSync(local)) return readFileSync(local, 'utf8');
  return fetchBranchFile(ctx.slug, path).text;
}

export const CONFIG_FILE = '.crew/config.json';

/** How long settings read from the base branch are used again before they are read anew. */
export const CONFIG_REUSE_MS = 2 * 60_000;

/** The checkout's own copy of a project file, or null when it has none. */
export function localFile(root, path) {
  const file = join(root, ...path.split('/'));
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

/**
 * A file as it is on a branch on GitHub (the default branch when `branch` is null), with the commit it was read at
 * (`branchFile` in lib/reads.mjs). Throws a CrewError when GitHub cannot be read.
 */
export const fetchBranchFile = (slug, path, branch = null) => walk(branchFile(asker(slug), slug, path, branch));

/** `fetchBranchFile` without blocking, through `reader`. */
const fetchBranchFileAsync = (r, slug, path, branch = null) => walkAsync(branchFile(askerAsync(slug, r.raw), slug, path, branch));

/** The `baseBranch` a config's text names, or null when it names none or cannot be read. */
function baseBranchIn(text) {
  try {
    const b = JSON.parse(text)?.baseBranch;
    return typeof b === 'string' && b ? b : null;
  } catch {
    return null;
  }
}

/**
 * `.crew/config.json` on the base branch: read from the default branch, and read again from the branch it names when
 * that is another one (a project whose crew works on a branch other than GitHub's default).
 */
function fetchBaseConfig(slug, fetch) {
  const first = fetch(slug, CONFIG_FILE, null);
  const named = baseBranchIn(first.text);
  return named && named !== first.branch ? fetch(slug, CONFIG_FILE, named) : first;
}

/** `fetchBaseConfig` without blocking, through `reader`. */
async function fetchBaseConfigAsync(r, slug) {
  const first = await fetchBranchFileAsync(r, slug, CONFIG_FILE, null);
  const named = baseBranchIn(first.text);
  return named && named !== first.branch ? fetchBranchFileAsync(r, slug, CONFIG_FILE, named) : first;
}

/** What a failed read says about why, on one line, without the command `sh` puts first. */
const oneLine = (e) => {
  const lines = e.message.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (lines.length > 1 && /^(gh|git) /.test(lines[0]) ? lines.slice(1) : lines).join(' ') || 'no reason given';
};

const stderrLine = (line) => process.stderr.write(`crew: ${line}\n`);

/**
 * Where the project's settings come from, and their text. The base branch on GitHub decides: a merged change takes
 * effect whatever state the folder is in, and a worker's unmerged change in its own checkout steers nothing. The
 * folder's copy is used only when the base branch has none yet (a project being set up) or GitHub cannot be read, and
 * then `warn` says so in one line.
 *
 * What was read is kept in the project's record on this machine (`config`: when, from which branch and commit, the
 * text) and used again for up to CONFIG_REUSE_MS, so a run of commands does not ask GitHub every time; `fresh` reads
 * anew whatever was kept (`crew next`, `crew doctor`). The readers are parameters for tests.
 *
 * Returns `{ text, from, branch, sha, at, reused, base, local, unreachable }`: `from` is 'base', 'local' or null (no
 * settings anywhere), `base` the base branch's text (null when it has none or was not read) and `local` the folder's.
 */
export function readConfigSource(ctx, { fresh = false, now = Date.now(), fetch = fetchBranchFile, readBase = (slug) => fetchBaseConfig(slug, fetch), readLocal = localFile, record = readState, save = writeState, warn = stderrLine } = {}) {
  const local = ctx.root ? readLocal(ctx.root, CONFIG_FILE) : null;
  let kept = null;
  if (!fresh) {
    try {
      kept = record(ctx.slug).config ?? null;
    } catch (e) {
      // A broken record is reported by the commands that need it; the settings are then read anew.
      if (!(e instanceof CrewError)) throw e;
    }
  }
  const age = kept ? now - Date.parse(kept.at) : NaN;
  let read = null;
  let unreachable = null;
  if (age >= 0 && age < CONFIG_REUSE_MS) read = { branch: kept.branch ?? null, sha: kept.sha ?? null, text: kept.text ?? null, at: kept.at, reused: true };
  else {
    try {
      const got = readBase(ctx.slug);
      read = { branch: got.branch, sha: got.sha, text: got.text, at: new Date(now).toISOString(), reused: false };
      try {
        save(ctx.slug, { config: { at: read.at, branch: read.branch, sha: read.sha, text: read.text } });
      } catch (e) {
        if (!(e instanceof CrewError)) throw e;
      }
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      unreachable = oneLine(e);
    }
  }
  const out = { branch: read?.branch ?? null, sha: read?.sha ?? null, at: read?.at ?? null, reused: read?.reused ?? false, base: read?.text ?? null, local, unreachable };
  if (read?.text != null) return { ...out, text: read.text, from: 'base' };
  const fallback = local == null ? 'the defaults' : "this folder's copy, which may be behind";
  if (unreachable) warn(`${ctx.slug}: ${CONFIG_FILE} could not be read from GitHub (${unreachable}); using ${fallback}.`);
  else if (local != null) warn(`${ctx.slug}: ${CONFIG_FILE} is not on ${read.branch ?? 'the base branch'} on GitHub yet; using this folder's copy.`);
  return local == null ? { ...out, text: null, from: null } : { ...out, text: local, from: 'local' };
}

/** Text of a config made comparable: parsed and written out again when it is JSON, so line endings and spacing do not count. */
const comparable = (text) => {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text.replace(/\r\n/g, '\n').trim();
  }
};

/**
 * What `crew doctor` says when the folder's own `.crew/config.json` differs from the base branch's, which is the one
 * in force; null when they match or there is nothing to compare.
 */
export function configDrift(source) {
  if (source?.from !== 'base' || source.local == null || comparable(source.local) === comparable(source.base)) return null;
  const at = source.sha ? ` (${source.sha.slice(0, 7)})` : '';
  return `This folder's ${CONFIG_FILE} differs from the one on ${source.branch}${at}, which is the one in force. Update the folder (\`git pull\` on ${source.branch}) so what you read there is what crew uses.`;
}

/**
 * The project's `.crew/config.json` over the defaults, read as `readConfigSource` says. `source` tells where it came
 * from: `{ from, branch, sha, at }`, plus `drift` for `crew doctor`.
 */
export function loadConfig(ctx, opts = {}) {
  const src = readConfigSource(ctx, opts);
  const source = { from: src.from, branch: src.branch, sha: src.sha, at: src.at, drift: configDrift(src) };
  if (src.text == null) return { ...DEFAULT_CONFIG, models: modelsFor(), missing: true, source };
  let parsed;
  try {
    parsed = JSON.parse(src.text);
  } catch (e) {
    const where = src.from === 'base' ? `on ${src.branch}${src.sha ? ` (${src.sha.slice(0, 7)})` : ''}` : 'in this folder';
    throw new CrewError(`${CONFIG_FILE} ${where} is not valid JSON: ${e.message}`);
  }
  return { ...DEFAULT_CONFIG, ...parsed, models: modelsFor(parsed.models), source };
}

/**
 * `loadConfig` read anew from the base branch without blocking, so the board can be read at the same time
 * (`crew next`). What it reads, warns and keeps is what `loadConfig(ctx, { fresh: true })` does. `io` is for tests.
 */
export async function loadConfigFresh(ctx, io = {}) {
  let got;
  try {
    got = { value: await fetchBaseConfigAsync(reader(io), ctx.slug) };
  } catch (e) {
    // A limit that is used up ends the command: the board cannot be read either, and the folder's settings may be old.
    if (!(e instanceof CrewError) || e instanceof LimitError) throw e;
    got = { error: e };
  }
  return loadConfig(ctx, {
    fresh: true,
    readBase: () => {
      if (got.error) throw got.error;
      return got.value;
    },
  });
}

const names = (labels) => (labels ?? []).map((l) => l.name);

function normaliseIssue(raw, slug) {
  const labels = names(raw.labels);
  const kind = labels.includes('playbook')
    ? 'playbook'
    : labels.includes('task')
      ? 'task'
      : labels.includes('needs-owner')
        ? 'question'
        : labels.includes(COUNTERS_LABEL)
          ? 'counters'
          : 'other';
  const { deps, area, together, takes, badTakes, fixesCheck, mission, partOf, idle } = parseFields(raw.body, slug);
  const job = kind === 'task' && labels.includes('job');
  // A job's report is always checked by reading the state of the world, so the line means nothing on one.
  const review = kind === 'task' && !job ? reviewAsked(raw.body) : null;
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    labels,
    kind,
    state: kind === 'task' ? stateOf(labels) : null,
    // A task that ends in a reviewed report instead of a pull request (`crew task --job`).
    job,
    deps,
    area,
    together: together.filter((n) => n !== raw.number),
    takes,
    badTakes,
    // The check it mends (`Fixes check:`), when that fails everywhere.
    ...(fixesCheck ? { fixesCheck } : {}),
    // One goal a chat works towards round after round, or a part of that mission (lib/model.mjs, "missions").
    ...(mission && kind === 'task' && !job ? { mission } : {}),
    ...(partOf ? { partOf } : {}),
    // Idle work (`Idle: yes`, lib/plan.mjs). What must go before everything else, what acts on the world and what a chat
    // does is not left for a quiet hour, whatever else its text says.
    ...(idle && kind === 'task' && !job && !mission && !labels.includes('priority') ? { idle } : {}),
    // Its work needs the machine the engine runs on (`Runs on: main machine`), so no agent for it starts elsewhere.
    ...(runsOnMain(raw.body) ? { mainMachine: true } : {}),
    // A job that may run on another machine (`Runs on: any machine`), which any other task may without a word.
    ...(job && runsAnywhere(raw.body) ? { anyMachine: true } : {}),
    // The review it asks for (`Review: run` or `Review: read`), whatever the project's setting.
    ...(review ? { review } : {}),
    priority: labels.includes('priority'),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    // When its title or body was last edited (null: never). A manager round tells by it that a draft changed.
    editedAt: raw.lastEditedAt ?? null,
    body: raw.body ?? '',
  };
}

const isWork = (issue) => issue.kind === 'task' || issue.kind === 'question';
/** The same for a row as GitHub lists it: only who wrote these matters. */
const isWorkRow = (row) => ['task', 'needs-owner'].some((l) => names(row.labels).includes(l));

// The labels by which an issue has a place on the board, or is a record crew or its watch keeps there.
const PLACED = ['task', 'needs-owner', 'decision', 'playbook', COUNTERS_LABEL, ROUNDS_LABEL, HUNTS_LABEL, SIGN_LABEL, STILL_LABEL];
/** Whether an issue with these labels has no place on the board yet, as one made by hand on GitHub. Any other label says nothing. */
export const isUnplaced = (labels) => !labels.some((l) => PLACED.includes(l));
/**
 * Whether a row may be work someone filed by hand, so that it is worth asking who wrote it: opened by a person who can
 * have write access. What a stranger files without crew's labels costs no call and is not looked at, and a report by an
 * app is not a wish of anyone.
 */
const mayBeUnsorted = (row) => isUnplaced(names(row.labels)) && Boolean(actorLogin(row.author)) && claimsAccess(row);

/**
 * Open issues as the planner sees them. One that someone with write access filed by hand, without crew's labels, has
 * `unsorted: true`: a manager round makes a task or question of it (lib/plan.mjs). A task or question written by someone without write access is not among them,
 * so nothing counts it, starts it or prints it: it is listed in `strangers` instead, without its text, as
 * `{ number, question, state, did, who }` (`writtenOutside` in lib/model.mjs).
 */
function ownIssues(rows, slug, people) {
  const issues = [];
  const strangers = [];
  for (const row of rows) {
    const issue = normaliseIssue(row, slug);
    const outside = isWork(issue) ? people.outside(row) : null;
    if (outside) strangers.push({ number: issue.number, question: issue.kind === 'question', state: issue.state, ...outside });
    else issues.push(mayBeUnsorted(row) && !people.outside(row) ? { ...issue, unsorted: true } : issue);
  }
  return { issues, strangers };
}

// When a check finished, as `{ at }`, or nothing when GitHub did not say.
const finishedAt = (at) => (at ? { at } : {});

// The status `readChecks` gives a check nobody here can read. No check GitHub reports has it.
const UNREADABLE = 'UNREADABLE';

function normaliseChecks(rollup = []) {
  const checks = [];
  let review = null;
  for (const c of rollup ?? []) {
    if (c.__typename === 'StatusContext') {
      if (c.context === REVIEW_CONTEXT) review = { state: c.state, at: c.startedAt ?? null, ...(c.creator === undefined ? {} : { creator: c.creator }) };
      else checks.push({ name: c.context, state: c.state === 'SUCCESS' ? 'green' : c.state === 'PENDING' || c.state === 'EXPECTED' ? 'pending' : 'failed', ...finishedAt(c.startedAt) });
    } else if (c.status === UNREADABLE) {
      checks.push({ name: c.name, state: 'unknown' });
    } else {
      const done = c.status === 'COMPLETED';
      const ok = ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion);
      checks.push({ name: c.name, state: !done ? 'pending' : ok ? 'green' : 'failed', ...(done ? finishedAt(c.completedAt) : {}) });
    }
  }
  return { checks, review };
}

/**
 * A pull request as the planner sees it. `issues` holds every open task it closes, as GitHub links them; `issue` is
 * the first, the task its run markers and review rounds belong to. That is the task its branch is named after when it
 * is one of them (a worker's branch always is), else the first its description names. The rest follow in the order
 * the description names them. Without a closing reference, the task is the one its branch is named after.
 * `app` is the slug of crew's own App when the project has one: only a review status it set then counts (`ownReview`
 * in lib/plan.mjs).
 */
export function normalisePr(raw, cfg, taskNumbers, app = null) {
  const { checks, review } = normaliseChecks(raw.statusCheckRollup);
  const reviewRuns = readRuns(raw.comments).filter((r) => r.role === 'reviewer');
  // Which tasks it closes is GitHub's word: the description may quote the syntax, in code or in passing. The
  // description only orders them, since GitHub's list is not in the order written.
  const linked = (raw.closingIssuesReferences ?? []).map((i) => i.number).filter((n) => taskNumbers.has(n));
  const written = closedInBody(raw.body).filter((n) => linked.includes(n));
  const fromBranch = branchNumber(cfg, raw.headRefName);
  const branchTask = fromBranch != null && taskNumbers.has(fromBranch) ? fromBranch : null;
  const ordered = [...new Set([...(linked.includes(branchTask) ? [branchTask] : []), ...written, ...linked])];
  const issues = ordered.length ? ordered : branchTask != null ? [branchTask] : [];
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    branch: raw.headRefName,
    sha: raw.headRefOid,
    isDraft: raw.isDraft,
    // The head branch lives in someone else's repository: code crew must never run.
    fork: Boolean(raw.isCrossRepository),
    mergeable: raw.mergeable,
    // GitHub's rules keep it from merging. It does not say which rule.
    blocked: raw.mergeStateStatus === 'BLOCKED',
    // Read with a key that sees only some checks, so one that is not among them may still have run.
    ...(raw.someChecks ? { someChecks: true } : {}),
    updatedAt: raw.updatedAt,
    createdAt: raw.createdAt ?? null,
    issue: issues[0] ?? null,
    issues,
    // Without the task that only the name of its branch says it is for (`closesTask` in lib/plan.mjs).
    closes: ordered,
    checks,
    ...(app ? ownReview({ review, reviewRuns, sha: raw.headRefOid }, app) : { review }),
    reviewRuns,
    verdicts: readMarkers(raw.comments, 'verdict'),
    // Written by `crew submit` on each hand-in to an open pull request: lets a reject be reworked without a commit.
    handIns: readMarkers(raw.comments, 'handed-in'),
    // Written by `crew update-branch`: the commits on which GitHub was asked to merge the base branch in, with
    // `for: 'review'` when that was to bring a finished pull request up to date before its review.
    updates: readMarkers(raw.comments, 'update'),
  };
}

/**
 * The order the owner gave this repository's tasks by dragging cards on the machine's GitHub Project, as the last sync
 * saved it; null when there is none to trust (`savedOrder`). A broken machine setting is no order: the sync before the
 * plan reports it, and the plan goes on by number.
 */
function boardOrderOf(slug) {
  try {
    return savedOrder({ project: machineProject(), record: readState(slug) });
  } catch (e) {
    if (!(e instanceof CrewError)) throw e;
    return null;
  }
}

/** The project's recurring chores (`.crew/chores.json`): those that can be filed, and what is wrong with the rest. */
export const loadChores = (ctx) => readChores(readProjectFile(ctx, CHORES_FILE));

/**
 * The tasks that carry the key of one of these chores, among `rows`: `{ key, number, open, createdAt }`. Anyone can open
 * an issue on a public repository and put a key in it, and the `task` label says nothing about who wrote it, so only
 * tasks written by people with write access count: `ownIssues` sees to that for the open ones, `closedRuns` for the rest.
 */
function choreTasks(chores, rows, open) {
  const keys = new Set(chores.map((c) => c.key));
  return rows.map((i) => ({ key: keyOf(i.body), number: i.number, open, createdAt: i.createdAt })).filter((f) => keys.has(f.key));
}

/**
 * The last run of each chore among the project's closed tasks, as `choreTasks` gives them: the newest that is written by
 * people with write access. Read page by page, newest first, only as far as a chore is still looked for.
 */
async function closedRuns(r, q, ctx, people, chores) {
  const runs = [];
  let left = chores;
  for (let page = 1; left.length && page <= 10; page += 1) {
    const rows = await q.ask(`repos/${ctx.slug}/issues?state=closed&labels=task&sort=created&direction=desc&per_page=100&page=${page}`, { pick: shape.issues });
    const keys = new Set(left.map((c) => c.key));
    const own = await ownRows(r, q, ctx, people, rows.filter((i) => !i.isPr && keys.has(keyOf(i.body))));
    const newest = choreTasks(left, own, false).filter((f, i, all) => all.findIndex((g) => g.key === f.key) === i);
    runs.push(...newest);
    left = left.filter((c) => !newest.some((f) => f.key === c.key));
    if (rows.length < 100) break;
  }
  return runs;
}

/**
 * The closed tasks that were to mend a broken branch (`crew fix-main`), as `repairOf` in lib/plan.mjs takes them, written by
 * people with write access. Only those that something happened to since `since`, when the broken commit was made: one that
 * closed before that is not about it. Read whatever their state, as the board shows none that is open: GitHub's lists run
 * some seconds behind, and one that just closed could be missing from both the open and the closed ones.
 */
async function closedRepairs(r, q, ctx, people, since) {
  const repairs = [];
  for (let page = 1; page <= 10; page += 1) {
    const rows = await q.ask(`repos/${ctx.slug}/issues?state=all&labels=task&sort=updated&direction=desc${since ? `&since=${since}` : ''}&per_page=100&page=${page}`, { pick: shape.issues });
    const own = await ownRows(r, q, ctx, people, rows.filter((i) => !i.isPr && isFixMainKey(keyOf(i.body))));
    repairs.push(...own.map((i) => ({ number: i.number, sha: keyOf(i.body).split(':')[1], closedAt: i.closedAt ?? i.updatedAt })));
    if (rows.length < 100) break;
  }
  return repairs;
}

/** These rows with who edited each last, once everyone who wrote them is known (`people`). */
async function withWriters(r, q, ctx, people, rows) {
  await people.learn(r, [...rows.flatMap(authorsOf), ...editorLogins(q, rows)]);
  const known = await walkAsync(withEditors(q, ctx.slug, people.outside, rows));
  await people.learn(r, known.flatMap(authorsOf));
  return known;
}

/** Those of these rows that are written by people with write access. */
const ownRows = async (r, q, ctx, people, rows) => (rows.length ? (await withWriters(r, q, ctx, people, rows)).filter((row) => !people.outside(row)) : []);

/** Which of these issues, open or closed, are written by people with write access. Fifty to a request. */
async function ownAmong(r, ctx, people, numbers) {
  const rows = await byNumber(r, ctx, new Map(numbers.map((n) => [n, AUTHOR_FIELDS])));
  // An answer that did not come is not a no: a chore or an import would then file a second task for the same thing.
  const missing = numbers.filter((n) => !rows.has(n));
  if (missing.length) throw new CrewError(`GitHub did not say who wrote ${missing.map((n) => `#${n}`).join(', ')} of ${ctx.slug}. Run the command again.`);
  await people.learn(r, [...rows.values()].flatMap(authorsOf));
  return new Set(numbers.filter((n) => !people.outside(rows.get(n))));
}

/** `ownAmong` for a command that found issues by itself (`crew import`). */
export const ownIssueNumbers = (ctx, numbers, io = {}) => ownAmong(reader(io), ctx, peopleOf(ctx.slug), numbers);

/**
 * What `crew board` lists besides the board itself, in one request: the tasks closed (`done`) and the questions answered
 * since `since` (an ISO time), and the issues with notes for the manager (`attention`), open or not, with their newest
 * comments, marked. `decided` are the questions crew decided by itself since `decidedSince`, with theirs; they are not
 * among the answered. Each issue has `stranger` (`writtenOutside`): its title is then not the project's.
 */
export async function boardLists(ctx, since, { decidedSince = since, ...io } = {}) {
  const r = reader(io);
  const [owner, name] = ctx.slug.split('/');
  const row = `number title ${AUTHOR_FIELDS}`;
  // An issue closed since then was updated since then.
  const closed = (label, more = '') => `issues(states: CLOSED, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }, labels: ["${label}"]) { nodes { ${row} closedAt${more} } }`;
  const query = `query BoardLists($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { done: ${closed('task')} answered: ${closed('decision')} decided: ${closed(DECIDED_LABEL, ` ${NEWEST_COMMENTS}`)} attention: issues(states: [OPEN, CLOSED], first: 50, orderBy: { field: CREATED_AT, direction: DESC }, labels: ["attention"]) { nodes { ${row} ${NEWEST_COMMENTS} } } } }`;
  const repo = (await r.json(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`]))?.data?.repository;
  if (!repo) throw new CrewError(`GitHub did not return the issues of ${ctx.slug}.`);
  const recent = (list, from = since) => list.nodes.filter((i) => Date.parse(i.closedAt) >= Date.parse(from)).sort((a, b) => b.number - a.number);
  const byCrew = new Set(repo.decided.nodes.map((i) => i.number));
  const [done, decided, attention] = [recent(repo.done), recent(repo.decided, decidedSince), repo.attention.nodes];
  const answered = recent(repo.answered).filter((i) => !byCrew.has(i.number));
  const people = peopleOf(ctx.slug);
  await people.learn(r, [...[...done, ...answered, ...decided, ...attention].flatMap(authorsOf), ...[...decided, ...attention].flatMap((i) => commentersOf(i.comments?.nodes))]);
  const mark = (i) => ({ number: i.number, title: i.title, stranger: people.outside(i) });
  const talk = (i) => ({ ...mark(i), comments: markComments(i.comments?.nodes, people) });
  return { done: done.map(mark), answered: answered.map(mark), decided: decided.map(talk), attention: attention.map(talk) };
}

/**
 * What hunts filed (HUNT_FOUND_LABEL), open or closed, the newest first, for the next hunter's brief: `{ number, title, body, state,
 * turnedDown, dropped }`. `turnedDown`: closed as not wanted. `dropped`: the findings in it that turned out wrong (`crew hunt
 * drop`), in words. Only what is written by people with write access: a stranger's text never reaches an agent this way.
 */
export async function huntFindings(ctx, io = {}) {
  const r = reader(io);
  const [owner, name] = ctx.slug.split('/');
  const query = `query HuntFindings($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) { issues(states: [OPEN, CLOSED], first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }, labels: ["${HUNT_FOUND_LABEL}"]) { pageInfo { hasNextPage endCursor } nodes { number title body state stateReason ${AUTHOR_FIELDS} ${NEWEST_COMMENTS} } } } }`;
  // Every page: what was turned down long ago is still not wanted.
  const nodes = [];
  for (let after = null, more = true; more; ) {
    const page = (await r.json(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, ...(after ? ['-f', `after=${after}`] : [])]))?.data?.repository?.issues;
    if (!page?.nodes) throw new CrewError(`GitHub did not return what earlier hunts filed on ${ctx.slug}.`);
    nodes.push(...page.nodes);
    ({ hasNextPage: more, endCursor: after } = page.pageInfo);
  }
  const people = peopleOf(ctx.slug);
  await people.learn(r, [...nodes.flatMap(authorsOf), ...nodes.flatMap((i) => commentersOf(i.comments?.nodes))]);
  return nodes.filter((i) => !people.outside(i)).map((i) => ({
    number: i.number,
    title: i.title,
    body: i.body ?? '',
    state: i.state,
    turnedDown: i.state === 'CLOSED' && i.stateReason != null && i.stateReason !== 'COMPLETED',
    dropped: markComments(i.comments?.nodes, people).filter((c) => readMarkers([c], 'hunt-dropped').length).map((c) => stripMarkers(c.body).replace(HUNT_DROPPED_HEADING, '').trim()),
  }));
}

/**
 * What a lookup found: a merged or closed pull request counts as closed, like an issue. `merged` tells a pull request
 * that merged from one closed without merging, for a task stacked on it (lib/plan.mjs, "stacking"), and `mergeCommit` is
 * the commit it was merged as.
 */
const found = (hit) => ({ state: hit.state === 'OPEN' ? 'OPEN' : 'CLOSED', title: hit.title, kind: hit.__typename === 'Issue' ? 'issue' : 'pr', merged: hit.__typename === 'PullRequest' && hit.state === 'MERGED', ...(hit.mergeCommit?.oid ? { mergeCommit: hit.mergeCommit.oid } : {}) });

/**
 * The state of the pull requests that tasks in flight were stacked on and that are no longer open, looked up in one
 * request: `MERGED`, or `CLOSED` for closed without merging (or not found). An open one is among the open pull requests.
 * Adds to each open pull request stacked on one that merged whether its head contains that merge (`holdsStack`: true,
 * false, or null when GitHub does not say): a request for each head, once.
 */
export async function lookupStackPrs(q, ctx, runs, openPrs) {
  const open = new Set(openPrs.map((p) => p.number));
  const numbers = [...new Set(Object.values(runs).map((list) => stackOf(list)?.pr).filter((n) => n != null && !open.has(n)))];
  const out = {};
  // Right after a merge GitHub may not name its commit yet: then it is asked again.
  const hits = await lookupClosed(q, ctx, numbers, (hit) => !hit.merged || Boolean(hit.mergeCommit));
  for (const [n, hit] of Object.entries(hits)) out[n] = hit.state === 'OPEN' ? 'OPEN' : hit.merged ? 'MERGED' : 'CLOSED';
  const onMerged = openPrs.map((p) => ({ p, hit: hits[stackOf(runs[p.issue])?.pr] })).filter(({ p, hit }) => hit?.merged && !p.fork);
  await Promise.all(
    onMerged.map(async ({ p, hit }) => {
      p.holdsStack = await walkAsync(holdsCommit(q, ctx.slug, hit.mergeCommit, p.sha));
    }),
  );
  return out;
}

/**
 * The pull requests that merged for groups of tasks still in flight with none open, by the group's first task: `{ 12:
 * [{ number, mergedAt }] }`, for whether the group's work is done (lib/plan.mjs). Those that GitHub links to that task,
 * and, for one whose text names no task, those of the newest fifty whose branch is named after it. Asked in one request,
 * and only where the answer matters: while the first task is still being worked on, nothing of the group has merged.
 */
export async function lookupGroupPrs(q, ctx, cfg, groups, issues, prs) {
  const covered = new Set(prs.filter((p) => !p.fork).flatMap((p) => p.issues));
  const stateNow = (n) => issues.find((i) => i.number === n)?.state ?? 'closed';
  const leads = [...new Set(Object.entries(groups).filter(([n, g]) => !covered.has(Number(n)) && !covered.has(g.lead)).map(([, g]) => g.lead))].filter((n) => ['closed', 'in-review'].includes(stateNow(n)));
  if (!leads.length) return {};
  const [owner, name] = ctx.slug.split('/');
  const facts = 'nodes { number mergedAt headRefName isCrossRepository }';
  const linked = leads.map((n) => `i${n}: issueOrPullRequest(number: ${Number(n)}) { ... on Issue { closedByPullRequestsReferences(first: 50, includeClosedPrs: true) { ${facts} } } }`).join(' ');
  const query = `query GroupPullRequests($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { pullRequests(states: MERGED, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) { ${facts} } ${linked} } }`;
  const data = (await q.graphql(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`]))?.repository;
  // No answer is not "nothing merged": the group would be built a second time for it.
  if (!data) throw new CrewError(`GitHub did not say which pull requests of ${ctx.slug} have merged for ${leads.map((n) => `#${n}`).join(', ')}. Run the command again.`);
  const recent = data.pullRequests?.nodes ?? [];
  return Object.fromEntries(
    leads.map((n) => {
      const all = [...(data[`i${n}`]?.closedByPullRequestsReferences?.nodes ?? []), ...recent.filter((p) => branchNumber(cfg, p.headRefName) === n)];
      const merged = new Map(all.filter((p) => p.mergedAt && !p.isCrossRepository).map((p) => [p.number, { number: p.number, mergedAt: p.mergedAt }]));
      return [n, [...merged.values()]];
    }),
  );
}

/**
 * Adds to each pull request that may get a review next the files both it and the base branch changed (`outdated`,
 * lib/outdated.mjs). Only those: it takes a request or more each. One that conflicts goes back without it.
 */
async function addOutdated(q, ctx, base, prs, runs, issues) {
  const jobs = new Set(issues.filter((i) => i.job).map((i) => i.number));
  const wanted = prs.filter((p) => p.mergeable !== 'CONFLICTING' && !jobs.has(p.issue) && mayGetReview(p));
  await Promise.all(
    wanted.map(async (p) => {
      const on = prs.find((d) => d.number === stackOf(runs[p.issue])?.pr);
      p.outdated = await readOutdated(q, ctx.slug, base, p.sha, on?.sha ?? null);
    }),
  );
}

/**
 * Adds to each approved pull request what only matters when a required check never started on it (`lateChecks` in
 * lib/plan.mjs): the checks the base branch's rules ask for (`ruleChecks`), where GitHub blocks it, and whether it is
 * `behind` the base branch, where a check has no run. One whose checks have all run is not blocked, and costs nothing.
 */
async function addLate(q, ctx, cfg, prs) {
  const approved = prs.filter((p) => p.issue != null && !p.isDraft && !p.fork && isApproved(p));
  const blocked = approved.filter((p) => p.blocked && !p.someChecks);
  const names = blocked.length ? await walkAsync(ruledChecks(q, ctx.slug, cfg.baseBranch)) : [];
  for (const p of blocked) p.ruleChecks = names.filter((n) => n !== REVIEW_CONTEXT);
  const late = approved.filter((p) => p.mergeable !== 'CONFLICTING' && lateChecks(p, cfg, Date.now()).length);
  await Promise.all(late.map(async (p) => (p.behind = await isBehind(q, ctx.slug, cfg.baseBranch, p.sha))));
}

/**
 * State of issues that are not open (closed, or never existed), looked up in one request. Only for numbers that are not
 * among the open issues and pull requests just read: that is what lets an answer be kept (`settled`) for an issue that
 * was closed and a pull request that merged, since either is among the open ones when it is opened again. A pull request
 * closed without merging is asked about each time: it can be opened and merged between two reads. `enough` says whether
 * a kept answer has what the caller needs.
 */
async function lookupClosed(q, ctx, numbers, enough = () => true) {
  const settled = q.book('settled') ?? {};
  const known = (n) => settled[n] && enough(settled[n]);
  const out = Object.fromEntries(numbers.filter(known).map((n) => [n, settled[n]]));
  const ask = numbers.filter((n) => !known(n));
  if (!ask.length) return out;
  const [owner, name] = ctx.slug.split('/');
  const fields = ask
    .map((n) => `i${n}: issueOrPullRequest(number: ${n}) { __typename ... on Issue { state title } ... on PullRequest { state title mergeCommit { oid } } }`)
    .join(' ');
  const query = `query ClosedIssues($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
  const data = (await q.graphql(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`]))?.repository;
  // No answer is not "there is no such issue": work stacked on a pull request would be given up for it.
  if (!data) throw new CrewError(`GitHub did not say where ${ask.map((n) => `#${n}`).join(', ')} of ${ctx.slug} stand. Run the command again.`);
  for (const n of ask) {
    const hit = data[`i${n}`];
    out[n] = hit ? found(hit) : { state: 'MISSING', title: null, kind: null };
  }
  const now = Object.entries(out).filter(([, d]) => d.state === 'CLOSED' && (d.kind === 'issue' || d.merged));
  if (now.length) q.keep('settled', { ...(q.book('settled') ?? {}), ...Object.fromEntries(now) });
  return out;
}

/**
 * State of issues in other repositories (`owner/name#34`). One that cannot be read, because the repository or the issue
 * does not exist or this machine has no access to it, is `MISSING`: GitHub does not say which, and either way nobody
 * here can see it close.
 */
export async function lookupOutside(refs, r = reader()) {
  const look = async (d) => {
    const { repo, number } = splitRef(d);
    let row = null;
    try {
      row = await walkAsync(oneRow(askerAsync(repo, r.raw), repo, number));
    } catch (e) {
      if (!(e instanceof CrewError) || e instanceof LimitError) throw e;
    }
    return [d, row ? { state: row.state === 'OPEN' ? 'OPEN' : 'CLOSED', title: row.title, kind: row.isPr ? 'pr' : 'issue', merged: row.state === 'MERGED', closedAt: row.closedAt } : { state: 'MISSING', title: null, kind: null }];
  };
  return Object.fromEntries(await Promise.all([...new Set(refs)].map(look)));
}

/** The playbook's "After a merge" section, or '' when it has none. */
export const afterMergeSteps = (playbook) => sections(playbook?.body ?? '')['after a merge'] ?? '';

/** What the playbook says may open a stopped line without an agent, or null (`lineOpeners` in lib/model.mjs). */
const openersOf = (playbook) => lineOpeners(sections(playbook?.body ?? '')['opens the line']);

// What starts a run that judges the branch itself. Runs for a pull request, a comment or another workflow can carry the
// same commit and have tried something else, on a public repository a stranger's code.
const JUDGES_BRANCH = ['push', 'schedule', 'workflow_dispatch'];

/**
 * The runs of CI workflows on commit `sha` of the base branch, as `{ name, workflow, event, number, sha, state }`, `state`
 * being `green`, `pending` or `failed`; null when this machine's key may not read them. Only success is green: a run that
 * was skipped or cancelled has checked nothing. `name` is the workflow's, by its id: the name GitHub gives a run is that
 * run's own where the workflow sets `run-name`.
 */
export async function readBranchRuns(q, ctx, cfg, sha) {
  try {
    const [runs, workflows] = await Promise.all([
      q.ask(`repos/${ctx.slug}/actions/runs?head_sha=${sha}&per_page=100`, { pick: shape.workflowRuns }),
      q.ask(`repos/${ctx.slug}/actions/workflows?per_page=100`, { pick: shape.workflows }),
    ]);
    const nameOf = new Map(workflows.map((w) => [w.id, w.name]));
    return runs
      .filter((run) => JUDGES_BRANCH.includes(run.event) && run.branch === cfg.baseBranch)
      .map((run) => ({ name: nameOf.get(run.workflow) ?? null, workflow: run.workflow, event: run.event, number: run.number, sha: run.sha, state: run.status !== 'completed' ? 'pending' : run.conclusion === 'success' ? 'green' : 'failed' }));
  } catch (e) {
    if (refused(e)) return null;
    throw e;
  }
}

/** Every status of a commit, or of the head of a branch, newest first. */
const statusesOf = (q, ctx, ref) => q.ask(`repos/${ctx.slug}/commits/${ref}/statuses?per_page=100`, { pick: shape.statuses });
export const commitStatuses = (ctx, ref) => statusesOf(asker(ctx.slug), ctx, ref);

/** How many of the newest commits of the default branch are looked at for an earlier after-merge status. */
export const AFTER_MERGE_HISTORY = 30;

/**
 * The newest commits of a branch, newest first, each with whether it carries a `crew/after-merge` status at all
 * (whatever its state), what the newest such status says (`result`, see `afterMergeResult`, and `note`), and the first
 * line of its message. One request.
 */
export const afterMergeHistory = (ctx, branch, count = AFTER_MERGE_HISTORY) => parseHistory(ghJson(historyArgs(ctx, branch, count)));

function historyArgs(ctx, branch, count = AFTER_MERGE_HISTORY) {
  const [owner, name] = ctx.slug.split('/');
  const query = `query AfterMergeHistory($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) {
    target { ... on Commit { history(first: ${count}) { nodes { oid messageHeadline committedDate status { context(name: "${AFTER_MERGE_CONTEXT}") { state description } } } } } } } } }`;
  return ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `ref=refs/heads/${branch}`];
}

function parseHistory(data) {
  const nodes = data?.data?.repository?.ref?.target?.history?.nodes ?? [];
  return nodes.map((n) => {
    const st = n.status?.context ?? null;
    return {
      sha: n.oid,
      marked: Boolean(st),
      result: st ? afterMergeResult(st.state, st.description) : null,
      note: st ? afterMergeNote(st.description) : null,
      headline: n.messageHeadline ?? '',
      at: n.committedDate ?? null,
    };
  });
}

/**
 * Whether the branch is broken: the newest commit whose after-merge steps finished with a verdict on the code itself.
 * `ok` (they succeeded) or `broken` (what was merged is at fault), with that commit and its note; null when no commit
 * in `history` (newest first) has either. Commits whose steps are queued, running or blocked say nothing about the
 * code, so they are passed over: a branch that broke stays broken until a later commit passes its steps, even while a
 * fix's own steps are still running. A broken one also has when it was made (`at`) and when the commit after it was
 * (`nextAt`), where that is known, for whether a repair came after it (`repairOf` in lib/plan.mjs).
 */
export function lineState(history) {
  for (const [i, c] of (history ?? []).entries()) {
    if (c.result === 'success') return { state: 'ok', sha: c.sha, note: afterMergeOkNote(c.note) };
    if (c.result === AFTER_MERGE_BROKEN) return { state: AFTER_MERGE_BROKEN, sha: c.sha, note: c.note ?? null, ...(c.at ? { at: c.at } : {}), ...(history[i - 1]?.at ? { nextAt: history[i - 1].at } : {}) };
  }
  return null;
}

/**
 * The commits from `sha` back to the last one whose after-merge steps succeeded, newest first: the merges that came
 * since the last good one, one of which broke the branch. `good` is that last good commit, or null when `history`
 * does not reach back to one (or does not hold `sha`).
 */
export function sinceGood(history, sha) {
  const list = history ?? [];
  const from = list.findIndex((c) => c.sha === sha);
  if (from < 0) return { commits: [], good: null };
  const commits = [];
  for (const c of list.slice(from)) {
    if (c.result === 'success') return { commits, good: c.sha };
    commits.push({ sha: c.sha, headline: c.headline ?? '' });
  }
  return { commits, good: null };
}

/**
 * Whether the head of the default branch missed its after-merge steps: it carries no `crew/after-merge` status while
 * an earlier commit does. A merge that did not queue them (made without `crew merge`, or one whose queueing failed)
 * leaves exactly that. A project whose steps never ran has no such commit, and nothing is due.
 */
export function missedOnHead(history) {
  const [head, ...earlier] = history;
  // The head may have moved on and been marked since the first read; the next tick sees it as it is.
  if (!head || head.marked) return { sha: head?.sha ?? null, missed: false };
  return { sha: head.sha, missed: earlier.some((c) => c.marked) };
}

/**
 * When the after-merge steps last started on any commit of the branch: `{ sha, at }`, or null when that is not known.
 * `history` is the branch's newest commits, newest first (`afterMergeHistory`); `statusesOf(sha)` reads every status of
 * a commit, newest first. A start is marked `running` on its commit (`crew after-merge start`), and a finished run sets
 * a newer status on top, so the time is read from that commit's own list. Only the newest commit whose steps ran is
 * looked at: steps always run for the head, so an older one ran earlier. Commits never marked, or still queued, are
 * passed over, except the head: steps queued on it again by hand may have run on it before. A baseline, which never
 * ran, ends the search.
 */
export function lastAfterMergeStart(history, statusesOf) {
  for (const [i, c] of (history ?? []).entries()) {
    const queued = c.result === 'queued';
    if (!c.marked || (queued && i > 0)) continue;
    if (c.result === 'success' && c.note === AFTER_MERGE_BASELINE) return null;
    const run = (statusesOf(c.sha) ?? []).find((x) => x.context === AFTER_MERGE_CONTEXT && String(x.state).toLowerCase() === 'pending' && x.description === AFTER_MERGE_RUNNING);
    if (run) return { sha: c.sha, at: run.created_at ?? null };
    if (!queued) return null;
  }
  return null;
}

/**
 * The merges the after-merge steps of `sha` cover: the commits from `sha` back to the last one whose steps ran (any
 * status but queued; checks that opened the line ran none), newest first. With batching (`afterMergeEveryMinutes`) that can be several. `since` is that last
 * commit, or null when `history` does not reach back to one (or does not hold `sha`).
 */
export function sinceLastRun(history, sha) {
  const list = history ?? [];
  const from = list.findIndex((c) => c.sha === sha);
  if (from < 0) return { commits: [], since: null };
  const commits = [{ sha, headline: list[from].headline ?? '' }];
  for (const c of list.slice(from + 1)) {
    if (c.marked && c.result !== 'queued' && !isOpenedNote(c.note)) return { commits, since: c.sha };
    commits.push({ sha: c.sha, headline: c.headline ?? '' });
  }
  return { commits, since: null };
}

/**
 * Where the after-merge steps stand: the state on the default branch's head, and, when this machine started steps on
 * an earlier commit that are still marked running, that commit. null when the playbook has no steps to run.
 * `missed` is true when the head has no status while an earlier commit has one: its steps were never queued.
 * `reserved` (on the head, and on `earlier`) is true when this machine reserved the steps and recorded no agent yet.
 * `line` is whether the branch is broken (`lineState`). `headStatuses` is the head's statuses, read already (a promise).
 * `fetchSnapshot` adds `repairs` while the branch is broken and no open task mends it (`closedRepairs`).
 * `opening` is there while the line is stopped, a later commit is the head, and the playbook names checks that may open it:
 * `{ names, owed, runs }`, with the CI runs on the head (`readBranchRuns`).
 */
async function fetchAfterMerge(r, q, ctx, cfg, playbook, headStatuses) {
  if (!afterMergeSteps(playbook)) return null;
  const statuses = await headStatuses;
  let head = { ...afterMergeStatus(statuses), missed: false };
  // Only the agent's id lives on this machine; whether its steps finished is read from the commit itself. Read while
  // the history is, if it is needed.
  const record = readState(ctx.slug).afterMerge ?? null;
  const thenP = record?.sha && record.sha !== head.sha ? started(statusesOf(q, ctx, record.sha)) : null;
  let historyP = null;
  const history = () => (historyP ??= r.json(historyArgs(ctx, cfg.baseBranch)).then(parseHistory));
  // A head whose steps ever judged the code (it passed, or broke, also under a later run that was blocked or is queued
  // again) says itself whether the branch is broken. Any other head needs the history: to find the newest verdict on
  // the code further back, and, for a head without a status, whether it missed its steps. One request.
  let line = null;
  if (head.verdict?.state === AFTER_MERGE_BROKEN) {
    // When its steps were first marked stands for when it was made: no task to mend it can be older.
    const at = statuses.findLast((s) => s.context === AFTER_MERGE_CONTEXT)?.created_at;
    line = { state: AFTER_MERGE_BROKEN, sha: head.sha, note: head.verdict.note, ...(at ? { at } : {}) };
  } else if (head.verdict) line = { state: head.verdict.state, sha: head.sha, note: afterMergeOkNote(head.verdict.note) };
  if (!line) {
    const h = await history();
    line = lineState(h);
    if (head.state === null) head = { ...head, ...missedOnHead(h) };
  }
  // When the steps last started, for a project that runs them once for a batch of merges (`afterMergeEveryMinutes`),
  // and only while the head's steps may be due: queued, or never queued. `lastAfterMergeStart` reads the statuses of
  // two commits at most, the head and the newest whose steps ran; both are read side by side first.
  let lastStart = null;
  if (afterMergeEvery(cfg) > 0 && (head.state === 'queued' || head.state === null)) {
    const h = await history();
    const read = new Map([[head.sha, statuses]]);
    const wanted = [];
    for (const [i, c] of h.entries()) {
      if (!c.marked || (c.result === 'queued' && i > 0)) continue;
      wanted.push(c.sha);
      if (c.result !== 'queued') break;
    }
    const missing = wanted.filter((sha) => !read.has(sha));
    const lists = await Promise.all(missing.map((sha) => statusesOf(q, ctx, sha)));
    missing.forEach((sha, i) => read.set(sha, lists[i] ?? []));
    lastStart = lastAfterMergeStart(h, (sha) => read.get(sha) ?? []);
  }
  let earlier = null;
  if (thenP) {
    const then = afterMergeStatus((await thenP) ?? []);
    if (then.state === 'running') earlier = { sha: record.sha, at: then.at, ref: record.ref ?? null, thread: record.thread ?? null, reserved: !record.ref, reservedAt: record.at };
  }
  const { ref = null, thread = null } = record?.sha && record.sha === head.sha ? record : {};
  // Reserved by this machine with no agent recorded: the planner frees such steps after `startTimeoutMinutes`. Steps
  // with no record here may be another machine's, and keep the after-merge time limit.
  const reserved = Boolean(record?.sha && record.sha === head.sha && !record.ref);
  const openers = line?.state === AFTER_MERGE_BROKEN && head.sha && line.sha !== head.sha ? openersOf(playbook) : null;
  const opening = openers && { ...openers, runs: openers.names.length ? await readBranchRuns(q, ctx, cfg, head.sha) : [] };
  return { ...head, ref, thread, reserved, ...(reserved ? { reservedAt: record.at } : {}), earlier, line, lastStart, ...(opening ? { opening } : {}) };
}

/** The same, read anew and by itself, for the command that opens the line. */
export function afterMergeNow(ctx, cfg, playbook, io = {}) {
  const r = reader(io);
  const q = askerAsync(ctx.slug, r.raw);
  return fetchAfterMerge(r, q, ctx, cfg, playbook, started(statusesOf(q, ctx, cfg.baseBranch)));
}

// ---- reading the board ------------------------------------------------------------------------------------------
//
// A snapshot is read from GitHub every time, side by side where the reads do not depend on each other (`shAsync` in
// lib/sh.mjs, at most MAX_AT_ONCE at a time). The issues, their comments and the commits' statuses come over REST with
// conditional requests, which cost nothing while they are as they were (lib/conditional.mjs, lib/reads.mjs). GraphQL is
// asked only for what REST does not have, or has only in a request for each: the open pull requests with their checks,
// the tasks they close and whether they still merge (one point), who edited a text last (once for each text), and what
// became of an issue that closed (once).

/** Marks a promise as handled now, so one that fails before it is awaited does not end the process. Returns it. */
const started = (p) => {
  p.catch(() => {});
  return p;
};

/** The reads of one command, made through `shAsync`. `io` (`run`, `sleep`, `limit`) is for tests. */
export function reader(io = {}) {
  const call = (args, opts = {}) => shAsync('gh', args, { ...io, ...opts });
  return {
    raw: call,
    json: async (args) => JSON.parse((await call(args)).out || 'null'),
    // A GraphQL query naming something that does not exist makes gh exit non-zero but still print the rest.
    partial: async (args) => {
      const res = await call(args, { allowFail: true });
      try {
        return JSON.parse(res.out)?.data ?? null;
      } catch {
        return null;
      }
    },
  };
}

/** Who wrote an issue, as `writtenOutside` in lib/model.mjs takes it. */
export const AUTHOR_FIELDS = 'lastEditedAt author { __typename login } editor { __typename login }';
// The newest comments, where only the newest markers matter and the list only grows: the record of manager rounds, and
// the notes for the manager. The fields markers are read from (lib/model.mjs).
export const NEWEST_COMMENTS = 'comments(last: 100) { nodes { body createdAt authorAssociation author { __typename login } } }';
// Issues whose newest comments the planner reads for manager rounds and hunts (lib/plan.mjs).
const FOR_ROUNDS = [ROUNDS_LABEL, HUNTS_LABEL, 'attention'];
// Fifty to a page: with the lists of each, that is a query of one point.
const PRS_PER_PAGE = 50;
const PR_FACTS = 'number title body url state headRefName headRefOid isDraft isCrossRepository mergeable mergeStateStatus createdAt updatedAt closingIssuesReferences(first: 100) { nodes { number } } comments { totalCount }';
const PR_FIELDS = `${PR_FACTS} statusCheckRollup { contexts(first: 100) { nodes { __typename ... on StatusContext { context state createdAt creator { __typename login } } ... on CheckRun { name status conclusion completedAt } } } }`;

// ---- a limited key -----------------------------------------------------------------------------------------------
//
// On a machine that holds only a fine-grained token for the project's repositories, GitHub refuses every read of
// `statusCheckRollup` once the commit has a check run, since such a token cannot be given the "Checks" permission. The
// same facts are then read another way: the commit's statuses, and the jobs of the Actions runs on it. A check by
// anything else (another app) cannot be read at all; it counts as unknown, never as passed.

/** Whether an error in a GraphQL answer says that this machine's key may not read a pull request's checks. */
const rollupRefused = (e) => /Resource not accessible by (personal access token|integration)/i.test(e?.message ?? '') && (e.path ?? []).includes('statusCheckRollup');

/** Whether GitHub said the key lacks a permission, as opposed to an answer that never came or a limit on requests. */
const refused = (e) => e instanceof CrewError && /Resource not accessible by (personal access token|integration)|HTTP 404\b/i.test(e.message);

/**
 * The checks of commit `sha`, shaped as `statusCheckRollup` gives them, from its statuses and its Actions jobs. The
 * worst comes first for a name that appears twice (the same job run for a push and for the pull request), since the
 * first by a name is the one that counts. A name in `required` that neither shows is marked unreadable. The statuses
 * must be readable: without them nobody can tell whether the commit was reviewed.
 */
async function readChecks(r, ctx, sha, required) {
  const runsOf = async () => {
    const runs = (await r.json(['api', `repos/${ctx.slug}/actions/runs?head_sha=${sha}&per_page=100`]))?.workflow_runs ?? [];
    // A workflow started again for the same reason leaves its older run on the commit; only the newest counts.
    const newest = new Map();
    for (const run of runs) {
      const key = `${run.workflow_id} ${run.event}`;
      if (!newest.has(key) || run.run_number > newest.get(key).run_number) newest.set(key, run);
    }
    const jobs = await Promise.all([...newest.values()].map((run) => r.json(['api', `repos/${ctx.slug}/actions/runs/${run.id}/jobs?per_page=100`])));
    return jobs.flatMap((j) => j?.jobs ?? []);
  };
  const [status, jobs] = await Promise.all([
    r.json(['api', `repos/${ctx.slug}/commits/${sha}/status?per_page=100`]),
    runsOf().catch((e) => {
      if (refused(e)) return [];
      throw e;
    }),
  ]);
  const upper = (v) => (v == null ? null : String(v).toUpperCase());
  const rollup = [
    ...(status?.statuses ?? []).map((s) => ({ __typename: 'StatusContext', context: s.context, state: upper(s.state), startedAt: s.created_at ?? null })),
    ...jobs.map((j) => ({ __typename: 'CheckRun', name: j.name, status: upper(j.status), conclusion: upper(j.conclusion), completedAt: j.completed_at ?? null })),
  ];
  const nameOf = (c) => c.context ?? c.name;
  const have = new Set(rollup.map(nameOf));
  for (const name of required ?? []) if (!have.has(name)) rollup.push({ __typename: 'CheckRun', name, status: UNREADABLE, conclusion: null });
  const passed = (c) => c.state === 'SUCCESS' || (c.status === 'COMPLETED' && ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion));
  return [...rollup.filter((c) => !passed(c)), ...rollup.filter(passed)];
}

/**
 * A pull request from GraphQL, with its lists as crew reads them. Who set a status is kept only where it matters, on a
 * project with crew's own App (`app`): there only a review status the App set counts (`ownReview` in lib/plan.mjs).
 */
const prRow = (app) => (p) => ({
  ...p,
  closingIssuesReferences: p.closingIssuesReferences?.nodes ?? [],
  commentCount: p.comments?.totalCount ?? 0,
  comments: [],
  statusCheckRollup: (p.statusCheckRollup?.contexts?.nodes ?? []).filter(Boolean).map(({ creator, ...c }) => ({ ...c, ...(c.createdAt ? { startedAt: c.createdAt } : {}), ...(app && creator !== undefined ? { creator } : {}) })),
});

/**
 * One GraphQL read of pull requests (`field` of the repository, `list` its nodes from the answer), without their
 * comments. With a key that may read the checks this is the one call it looks like; only when GitHub refuses them are
 * they read by `readChecks`. Any other error in the answer fails the read: a pull request must not look as if it had no
 * checks. `settings` may be a promise of the project's config.
 */
async function readPrs(r, ctx, op, field, list, settings, vars = []) {
  const [owner, name] = ctx.slug.split('/');
  const query = `query ${op}($owner: String!, $name: String!${vars.length ? ', $after: String' : ''}) { repository(owner: $owner, name: $name) { ${field} } }`;
  const res = await r.raw(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, ...vars], { allowFail: true });
  let body = null;
  try {
    body = JSON.parse(res.out);
  } catch {}
  const errors = body?.errors ?? [];
  const other = errors.filter((e) => !rollupRefused(e) && e.type !== 'NOT_FOUND');
  if (!body?.data?.repository || other.length) throw new CrewError(`GitHub did not return the pull requests of ${ctx.slug}: ${other.map((e) => e.message).join(' ') || (res.err || 'no answer in time').trim().split(/\r?\n/)[0]}`);
  const app = projectApp(ctx.slug);
  const rows = list(body.data.repository).filter(Boolean).map(prRow(app));
  if (!errors.some(rollupRefused)) return { rows, repository: body.data.repository };
  const cfg = await settings;
  const checksOf = async (p) => {
    const [checks, own] = await Promise.all([readChecks(r, ctx, p.headRefOid, cfg.requiredChecks), app ? statusesOf(askerAsync(ctx.slug, r.raw), ctx, p.headRefOid) : []]);
    if (!app) return checks;
    // Who set the review status, which only the commit's own list of statuses says. The status is taken whole from
    // there, so that a state is never paired with whoever set the one before it.
    const review = own.find((s) => s.context === REVIEW_CONTEXT);
    return [...checks.filter((c) => c.context !== REVIEW_CONTEXT), ...(review ? [{ __typename: 'StatusContext', context: REVIEW_CONTEXT, state: review.state.toUpperCase(), startedAt: review.created_at, creator: review.creator }] : [])];
  };
  return { rows: await Promise.all(rows.map(async (p) => ({ ...p, someChecks: true, statusCheckRollup: await checksOf(p) }))), repository: body.data.repository };
}

/** Every open pull request, newest first. */
async function readOpenPrs(r, ctx, settings) {
  const all = [];
  for (let after = null; ; ) {
    const field = `pullRequests(states: OPEN, first: ${PRS_PER_PAGE}${after ? ', after: $after' : ''}, orderBy: { field: CREATED_AT, direction: DESC }) { pageInfo { hasNextPage endCursor } nodes { ${PR_FIELDS} } }`;
    const { rows, repository } = await readPrs(r, ctx, 'OpenPullRequests', field, (repo) => repo.pullRequests.nodes, settings, after ? ['-f', `after=${after}`] : []);
    all.push(...rows);
    const page = repository.pullRequests.pageInfo;
    if (!page?.hasNextPage) return all;
    after = page.endCursor;
  }
}

/** One pull request, open or not, or null. */
const readPr = async (r, ctx, n, settings, checks) => (await readPrs(r, ctx, 'PullRequest', `pullRequest(number: ${Number(n)}) { ${checks ? PR_FIELDS : PR_FACTS} }`, (repo) => [repo.pullRequest], settings)).rows[0] ?? null;

/**
 * The newest commit of the base branch with its checks, `{ sha, at, checks }`, for whether a check that a pull request
 * fails is broken for everyone (`brokenChecks` in lib/plan.mjs). null when the branch has no commit.
 */
export async function readBaseChecks(r, ctx, cfg) {
  const [owner, name] = ctx.slug.split('/');
  const rollup = 'statusCheckRollup { contexts(first: 100) { nodes { __typename ... on CheckRun { name status conclusion completedAt } ... on StatusContext { context state createdAt } } } }';
  const query = `query BaseChecks($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { ... on Commit { oid committedDate ${rollup} } } } } }`;
  try {
    const commit = (await r.json(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `ref=refs/heads/${cfg.baseBranch}`]))?.data?.repository?.ref?.target;
    if (!commit) return null;
    const nodes = (commit.statusCheckRollup?.contexts?.nodes ?? []).map((c) => ({ ...c, startedAt: c.createdAt ?? null }));
    return { sha: commit.oid, at: commit.committedDate, checks: normaliseChecks(nodes).checks };
  } catch (e) {
    if (!refused(e)) throw e;
  }
  // A limited key (above): the same facts from the commit's statuses and its Actions jobs.
  const commit = await r.json(['api', `repos/${ctx.slug}/commits/${cfg.baseBranch}`]);
  return { sha: commit.sha, at: commit.commit?.committer?.date ?? null, checks: normaliseChecks(await readChecks(r, ctx, commit.sha, cfg.requiredChecks)).checks };
}


/** An issue from GraphQL, shaped as `gh issue list --json` gives it. */
const issueRow = (node) => ({
  ...node,
  labels: node.labels?.nodes ?? [],
  comments: node.comments?.nodes,
  commentCount: node.comments?.totalCount ?? node.comments?.nodes?.length,
});

/**
 * Issues read by number, `want` mapping each number to the fields to read, fifty to a request, side by side. One that
 * does not exist, or is a pull request, is left out. Returns a Map by number.
 */
async function byNumber(r, ctx, want) {
  const numbers = [...want.keys()];
  if (!numbers.length) return new Map();
  const [owner, name] = ctx.slug.split('/');
  const chunks = [];
  for (let i = 0; i < numbers.length; i += 50) chunks.push(numbers.slice(i, i + 50));
  const found = await Promise.all(
    chunks.map(async (chunk) => {
      const fields = chunk.map((n) => `i${n}: issue(number: ${n}) { number ${want.get(n)} }`).join(' ');
      const query = `query IssuesByNumber($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
      const data = (await r.partial(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`]))?.repository ?? {};
      return chunk.map((n) => data[`i${n}`]).filter(Boolean).map(issueRow);
    }),
  );
  return new Map(found.flat().map((row) => [row.number, row]));
}

// The questions the owner answered most recently (`crew answer` labels one `decision` and closes it): an answer after the
// last manager round started lets the next start at once (lib/plan.mjs). Only the newest matter; closing an issue and
// labelling it both need write access.
const readAnswers = async (q, ctx) =>
  (await q.ask(`repos/${ctx.slug}/issues?state=closed&labels=decision&sort=updated&direction=desc&per_page=20`, { pick: shape.issues }))
    // One crew decided by itself is no answer of the owner's. The manager that decided it moved what waited for it.
    .filter((i) => !i.isPr && i.closedAt && !names(i.labels).includes(DECIDED_LABEL))
    .map((i) => ({ number: i.number, at: i.closedAt }));

/** A project file as `readProjectFile` reads it: from the checkout, else from the default branch, without blocking. */
async function projectFile(r, ctx, path) {
  const local = ctx.root ? join(ctx.root, ...path.split('/')) : null;
  return local && existsSync(local) ? readFileSync(local, 'utf8') : (await fetchBranchFileAsync(r, ctx.slug, path)).text;
}

/** The dependencies of `issues` (tasks only, for another repository's) not in `known`, looked up side by side. */
async function lookupDeps(r, q, ctx, issues, known) {
  const here = [...new Set(issues.flatMap((i) => i.deps))].filter((d) => !isOutside(d) && !(d in known));
  // Issues of other repositories, for tasks only: anyone can open an issue on a public repository, and only the
  // project's own people can label one a task. A stranger's issue must not make crew look things up.
  const outside = [...new Set(issues.filter((i) => i.kind === 'task').flatMap((i) => i.deps))].filter((d) => isOutside(d) && !(d in known));
  const [a, b] = await Promise.all([lookupClosed(q, ctx, here), lookupOutside(outside, r)]);
  return { ...a, ...b };
}

/** The board as the planner sees it. `io` is for tests (see `reader`). */
export async function fetchSnapshot(ctx, settings, io = {}) {
  const r = reader(io);
  const q = askerAsync(ctx.slug, r.raw);
  // The settings may still be on their way (`crew next` reads them at the same time): what does not need them starts
  // at once.
  const cfgP = started(Promise.resolve(settings));
  const openP = started(walkAsync(openRows(q, ctx.slug)));
  const prsP = started(readOpenPrs(r, ctx, cfgP));
  const answersP = started(readAnswers(q, ctx));
  // Read before it is known to be needed (the playbook says whether there are steps): one small request, side by side
  // with the rest, instead of one more after them.
  const headStatusesP = started(cfgP.then((cfg) => statusesOf(q, ctx, cfg.baseBranch)));
  const choresP = started(projectFile(r, ctx, CHORES_FILE).then(readChores));

  // Who may write here (lib/writers.mjs): asked of GitHub only for someone not known yet, and only about the people who
  // wrote a task or a question, or may have filed work by hand. Nobody else's issue is worth a call.
  const people = peopleOf(ctx.slug);
  const listed = await openP;
  const open = listed.filter((i) => !i.isPr);
  const work = await withWriters(r, q, ctx, people, open.filter((row) => isWorkRow(row) || mayBeUnsorted(row)));
  const byN = new Map(work.map((row) => [row.number, row]));
  const { issues, strangers } = ownIssues(open.map((row) => byN.get(row.number) ?? row), ctx.slug, people);

  // The engine's sign of life, only from an issue written by someone who may write here. One by an app this machine does
  // not know as crew's own is not believed, but `crew watch` must not take it for no sign at all.
  const signRows = open.filter((i) => names(i.labels).includes(SIGN_LABEL));
  await people.learn(r, signRows.flatMap(authorsOf));
  const signs = readSigns(signRows.filter((row) => !people.outside(row)));
  const signsByApps = signRows.filter((row) => people.outside(row) && row.author?.__typename === 'Bot').map((row) => row.author.login);

  const cfg = await cfgP;
  const afterMergeP = started(fetchAfterMerge(r, q, ctx, cfg, pickPlaybook(issues), headStatusesP));
  const closedRunsP = started(choresP.then(({ chores }) => closedRuns(r, q, ctx, people, chores)));
  // Dependencies: what is open is known already; the rest need a lookup.
  const deps = {};
  for (const i of listed) deps[i.number] = { state: 'OPEN', title: i.title, ...(i.isPr ? { kind: 'pr', merged: false } : { kind: 'issue' }) };
  const depsP = started(lookupDeps(r, q, ctx, issues, deps));

  // Comments, only where a rule reads them: a task in flight, a ready task (its releases, and the manager's requests), a
  // blocked task (whether the crew gave it up, and why), a question marked as shown (whether the mark is a reservation
  // that was never completed), a mission in any state (the notes of its rounds), the record of manager rounds and the notes
  // for the manager, and every open pull request.
  const prsRaw = await prsP;
  const forRounds = open.filter((i) => names(i.labels).some((l) => FOR_ROUNDS.includes(l)));
  // Where no chat can be opened, also a question that is not marked as shown: whether it was left on the board already.
  const noChats = !chatsHere(ctx.slug);
  const maybeLeft = (i) => noChats && i.labels.includes('needs-owner') && !i.labels.includes('asked');
  const marked = issues.filter((i) => (i.kind === 'task' && (i.mission || ['in-progress', 'in-review', 'ready', 'blocked'].includes(i.state))) || i.labels.includes('asked') || maybeLeft(i)).map((i) => i.number);
  const countOf = new Map(open.map((i) => [i.number, i]));
  const wants = [
    ...marked.map((n) => ({ number: n, updatedAt: countOf.get(n).updatedAt, count: countOf.get(n).commentCount })),
    ...forRounds.filter((i) => !marked.includes(i.number)).map((i) => ({ number: i.number, updatedAt: i.updatedAt, count: i.commentCount, newest: true })),
    ...prsRaw.map((p) => ({ number: p.number, updatedAt: p.updatedAt, count: p.commentCount })),
  ];
  let changes = [];
  const read = await walkAsync(commentsFor(q, ctx.slug, wants, { onChanges: (list) => (changes = list) }));
  await people.learn(r, [...read.values()].flatMap(commentersOf));
  const comments = new Map([...read].map(([n, list]) => [n, markComments(list, people)]));

  const choresRead = await choresP;
  const taskNumbers = new Set(issues.filter((i) => i.kind === 'task').map((i) => i.number));
  const prs = prsRaw.map((p) => normalisePr({ ...p, comments: comments.get(p.number) ?? [] }, cfg, taskNumbers, projectApp(ctx.slug)?.slug));
  // By which a hand-in that this look does not show, or not whole, is known (lib/handed-in.mjs).
  const seen = seenBy({ rows: listed, changes, comments, issues, prs });
  // Only a check that one of the crew's pull requests fails raises the question whether the base branch fails it too.
  const failsOne = prs.some((p) => p.issue != null && !p.fork && !p.isDraft && requiredChecksState(p, cfg.requiredChecks).failed.length);
  const baseP = failsOne ? started(readBaseChecks(r, ctx, cfg)) : null;
  const afterMerge = await afterMergeP;
  // Asked only while the branch is broken and no open task mends it: whether one that closed was to.
  if (afterMerge?.line?.state === AFTER_MERGE_BROKEN && !issues.some((i) => i.kind === 'task' && isFixMainKey(keyOf(i.body)))) afterMerge.repairs = await closedRepairs(r, q, ctx, people, afterMerge.line.at);
  Object.assign(deps, await depsP);

  // Who is working on what is recorded in comments on the issue. Only tasks in flight, and ready tasks with comments,
  // need reading; a ready task without any has no markers.
  const runs = {};
  const releases = {};
  // The runs whose agent was given up with its machine (`crew release --lost`), by the time in their markers.
  const lost = {};
  // When a worker gave its place back because it can only wait (`crew wait`), and for what.
  const waits = {};
  const jobs = {};
  // The manager's requests to stop a task or redirect its worker (`crew cancel`, `crew steer`), and whether the engine
  // carried them out. Only tasks in flight or about to start can have anything to stop or redirect.
  const requests = {};
  // The group each task in flight was claimed in: `{ lead, at }`, the lead's own from its claim.
  const groups = {};
  for (const i of issues.filter((t) => t.kind === 'task' && ['in-progress', 'in-review', 'ready'].includes(t.state))) {
    const list = comments.get(i.number) ?? [];
    runs[i.number] = readRuns(list);
    const group = i.state === 'ready' ? null : claimedWith(runs[i.number]).length ? { lead: i.number, at: runs[i.number].findLast((r) => r.role === 'worker').at } : groupedWith(list);
    if (group) groups[i.number] = group;
    // `ready` is included for the release count: a task released three times must stop being restarted.
    releases[i.number] = attemptsOf(list);
    const gone = readMarkers(list, 'release').filter((m) => m.lost).map((m) => m.lost);
    if (gone.length) lost[i.number] = gone;
    waits[i.number] = readMarkers(list, 'wait');
    requests[i.number] = readRequests(list);
    // A job's reports, the verdicts on them and its reviewers live on its issue, not on a pull request.
    if (i.job) jobs[i.number] = readJob(list);
  }
  // Tasks the crew gave up for a manager or the owner to look at (`crew escalate`), also when they were taken up again.
  const escalations = {};
  for (const i of issues.filter((t) => t.kind === 'task' && comments.has(t.number))) {
    const e = readEscalation(comments.get(i.number));
    if (e) escalations[i.number] = e;
  }
  // How many rounds each mission has notes of, and the last one: `{ rounds, last: { round, at, text } }`.
  const missions = {};
  for (const i of issues.filter((t) => t.mission)) {
    const notes = readMissionNotes(comments.get(i.number));
    missions[i.number] = { rounds: notes.length, last: notes.at(-1) ?? null };
  }
  // The pull requests tasks in flight were stacked on, where they are no longer open: merged, or closed without it.
  const stackPrsP = started(lookupStackPrs(q, ctx, runs, prs));
  const groupPrsP = started(lookupGroupPrs(q, ctx, cfg, groups, issues, prs));
  const outdatedP = started(addOutdated(q, ctx, cfg.baseBranch, prs, runs, issues));
  const lateP = started(addLate(q, ctx, cfg, prs));
  // Questions marked as shown: their `asked` markers say whether the mark is a reservation that was never completed.
  const asks = {};
  // The other markers say whether crew is deciding it by itself, or left it to the owner (`decisionOf` in lib/plan.mjs).
  const decides = {};
  for (const i of issues.filter((q) => q.labels.includes('asked'))) {
    const { asks: shown, ...rest } = decisionRecord(comments.get(i.number));
    asks[i.number] = shown;
    if (rest.starts.length || rest.left.length) decides[i.number] = rest;
  }

  // Left on the board for the owner (`crew asked --on-board`), and not shown or handed back since.
  const onBoard = issues.filter((i) => maybeLeft(i) && readMarkers(comments.get(i.number) ?? [], 'asked').at(-1)?.board).map((i) => i.number);

  // Manager rounds (lib/plan.mjs): their record, and the open issues with notes for the manager, each with when its
  // newest note was left, and the newest that a round is to come for at once (`due`).
  const roundRows = forRounds.filter((i) => names(i.labels).includes(ROUNDS_LABEL));
  const rounds = readRounds(roundRows.flatMap((i) => comments.get(i.number) ?? []));
  const hunts = readHunts(forRounds.filter((i) => names(i.labels).includes(HUNTS_LABEL)).flatMap((i) => comments.get(i.number) ?? []));
  const managerNotes = forRounds
    .filter((i) => names(i.labels).includes('attention'))
    .map((i) => {
      const flags = readMarkers(comments.get(i.number) ?? [], 'flag');
      const due = flags.findLast((f) => f.round)?.at;
      return { number: i.number, at: flags.at(-1)?.at ?? null, ...(due ? { due } : {}) };
    });

  // The owner's newest answers, for when a manager round may start.
  const answers = await answersP;

  const playbook = pickPlaybook(issues);
  // The numbers the crew hands out (lib/counters.mjs). null: the project has no counters issue.
  const countersIssue = pickCounters(issues);
  const counters = countersIssue ? parseCounters(countersIssue.body) : null;
  const { chores, problems } = choresRead;
  const choresState = { chores, problems, filed: [...choreTasks(chores, issues.filter((i) => i.kind === 'task'), true), ...(await closedRunsP)] };
  const stackPrs = await stackPrsP;
  const groupPrs = await groupPrsP;
  await outdatedP;
  await lateP;
  return { repo: ctx.slug, now: new Date().toISOString(), issues, strangers, prs, deps, runs, releases, ...(Object.keys(lost).length ? { lost } : {}), ...(Object.keys(missions).length ? { missions } : {}), escalations, waits, requests, asks, ...(onBoard.length ? { onBoard } : {}), decides, jobs, base: await baseP, playbook, counters, afterMerge, rounds, ...(hunts.runs.length ? { hunts } : {}), notes: managerNotes, answers, stackPrs, groups, groupPrs, signs, signsByApps, seen, ...localPart(ctx.slug), chores: choresState };
}

/**
 * What the snapshot holds from this machine, not from GitHub: read anew every time, also for a kept snapshot. Limits
 * set on the spot, a pause and the starts counted for the daily cap belong to this machine; so do its limit on agents
 * across all projects, what the other projects' engines last counted, and the order of the cards on the board as the
 * last sync saved it (ready tasks start in it, lib/plan.mjs; null without one). `noCleanup` is there where
 * crew does not clean up after the project here, and `noChats` where whoever runs the
 * project here cannot open a chat with the owner (`opensChats` in lib/plan.mjs).
 */
const localPart = (slug) => ({ machine: { ...machineRecord(slug), ...machineLoad(), ...(cleanupIsOff(slug) ? { noCleanup: true } : {}), ...(chatsHere(slug) ? {} : { noChats: true }) }, order: boardOrderOf(slug) });

/** How long a snapshot is used again by the commands that follow it, unless one of them changes the board. */
export const SNAPSHOT_REUSE_MS = 20_000;

/** What a kept snapshot depends on besides the board: a change to these settings makes it a different snapshot. */
const snapshotKey = (cfg) => JSON.stringify([cfg.baseBranch, cfg.branchPrefix, afterMergeEvery(cfg), cfg.requiredChecks]);

/**
 * The board, read anew or as a command a few seconds ago read it. A snapshot is kept on this machine for
 * SNAPSHOT_REUSE_MS (lib/state.mjs), and forgotten whenever a crew command writes to GitHub (`setAfterWrite` in
 * lib/sh.mjs), so the commands an engine runs one after another do not each read the whole board. `fresh` reads anew
 * whatever is kept (`crew next`, which plans from it). A read that began before the board last changed is not kept:
 * it may not show the change. `settings` may be a promise of them. `keep` and `io` are for tests.
 */
export async function loadSnapshot(ctx, settings, { fresh = false, now = Date.now, keep = { read: readSnapshot, save: saveSnapshot }, ...io } = {}) {
  const cfgP = started(Promise.resolve(settings));
  if (!fresh) {
    const key = snapshotKey(await cfgP);
    const kept = keep.read(ctx.slug);
    const age = kept?.snap ? now() - Date.parse(kept.readAt) : NaN;
    const changed = kept?.changedAt ? Date.parse(kept.changedAt) : -Infinity;
    if (kept?.key === key && age >= 0 && age < SNAPSHOT_REUSE_MS && Date.parse(kept.readAt) > changed) return { ...kept.snap, ...localPart(ctx.slug), reused: true };
  }
  const readAt = new Date(now()).toISOString();
  const snap = await fetchSnapshot(ctx, cfgP, io);
  const { machine, order, ...board } = snap;
  keep.save(ctx.slug, { key: snapshotKey(await cfgP), readAt, snap: board });
  return snap;
}

/** The number of the task a branch is named after (`t/12-...`), or null. */
function branchNumber(cfg, branch) {
  const prefix = cfg.branchPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^${prefix}(\\d+)(?:-|$)`).exec(branch ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * The part of the board a command about one task or one pull request needs (a brief): those issues, the pull request
 * with the open tasks it closes and those its first task was claimed with, the playbook and the counters. Shaped as a
 * snapshot, with only those in it, and `partial: true`. `runs` holds the run markers of that first task. Issues that are not open, and a pull request that is not, are left out, as the whole board would.
 * `checks` false leaves out the pull request's checks and review status, which the workers' own key may not read.
 */
export async function fetchAround(ctx, cfg, { issues: numbers = [], pr = null, checks = true, ...io } = {}) {
  const r = reader(io);
  const q = askerAsync(ctx.slug, r.raw);
  const read = async (list) => (await Promise.all(list.map((n) => walkAsync(oneRow(q, ctx.slug, n))))).filter((row) => row && !row.isPr);
  const prP = pr == null ? null : started(readPr(r, ctx, pr, cfg, checks));
  const commentsP = pr == null ? null : started(walkAsync(commentsOn(q, ctx.slug, pr)));
  const bookP = started(Promise.all(['playbook', COUNTERS_LABEL].map((label) => q.ask(labelledPath(ctx, label), { pick: shape.issues }))));
  const rowsP = started(read([...new Set(numbers)]));
  const raw = prP ? await prP : null;
  const openPr = raw?.state === 'OPEN' ? { ...raw, comments: await commentsP } : null;
  const rows = await rowsP;
  if (openPr) {
    const linked = [...new Set([...openPr.closingIssuesReferences.map((i) => i.number), branchNumber(cfg, openPr.headRefName)])];
    rows.push(...(await read(linked.filter((n) => n != null && !rows.some((row) => row.number === n)))));
  }
  const people = peopleOf(ctx.slug);
  const ownOpen = async (list) => {
    const open = list.filter((i) => i.state === 'OPEN');
    const work = await withWriters(r, q, ctx, people, open.filter(isWorkRow));
    return ownIssues([...work, ...open.filter((row) => !isWorkRow(row))], ctx.slug, people);
  };
  const { issues, strangers } = await ownOpen(rows);
  await people.learn(r, commentersOf(openPr?.comments));
  const book = (await bookP).flat().filter((i) => !i.isPr).map((i) => normaliseIssue(i, ctx.slug));
  const taskNumbers = new Set(issues.filter((i) => i.kind === 'task').map((i) => i.number));
  const prs = openPr ? [normalisePr({ ...openPr, comments: markComments(openPr.comments, people) }, cfg, taskNumbers, projectApp(ctx.slug)?.slug)] : [];
  // The tasks its worker was given with the first, which its description may not name.
  const runs = {};
  const lead = prs[0]?.issue ?? null;
  if (lead != null) {
    const said = await walkAsync(commentsOn(q, ctx.slug, lead));
    await people.learn(r, commentersOf(said));
    runs[lead] = readRuns(markComments(said, people));
    const more = await ownOpen(await read(claimedWith(runs[lead]).filter((n) => !rows.some((row) => row.number === n))));
    issues.push(...more.issues);
    strangers.push(...more.strangers);
  }
  const countersIssue = pickCounters(book);
  return {
    repo: ctx.slug,
    now: new Date().toISOString(),
    partial: true,
    issues,
    strangers,
    prs,
    deps: {},
    runs,
    releases: {},
    requests: {},
    asks: {},
    jobs: {},
    playbook: pickPlaybook(book),
    counters: countersIssue ? parseCounters(countersIssue.body) : null,
    afterMerge: null,
    chores: null,
    ...localPart(ctx.slug),
  };
}

/** The project's open tasks, newest first; one written by someone without write access is none. */
export async function openTasks(ctx, io = {}) {
  const r = reader(io);
  const q = askerAsync(ctx.slug, r.raw);
  const people = peopleOf(ctx.slug);
  const rows = (await walkAsync(openRows(q, ctx.slug))).filter((i) => !i.isPr && names(i.labels).includes('task'));
  return ownIssues(await withWriters(r, q, ctx, people, rows), ctx.slug, people).issues;
}

/** The markers on a question that say whether crew may decide it by itself, or is doing so (`decisionOf` in lib/plan.mjs). */
export const decisionRecord = (comments = []) => ({ asks: readMarkers(comments, 'asked'), starts: readMarkers(comments, 'deciding'), left: readMarkers(comments, 'decide-left') });

/**
 * The tasks that depend on question `n`, as `{ number, state }`: the open ones with their state on the board, and those
 * closed since `since` (an ISO time) as `closed`. One closed since then was updated since then.
 */
export async function tasksOn(ctx, n, since, io = {}) {
  const r = reader(io);
  const q = askerAsync(ctx.slug, r.raw);
  const people = peopleOf(ctx.slug);
  const rows = [];
  for (let page = 1; ; page += 1) {
    const got = await q.ask(`repos/${ctx.slug}/issues?state=closed&labels=task&since=${encodeURIComponent(since)}&sort=updated&direction=desc&per_page=100&page=${page}`, { pick: shape.issues });
    rows.push(...got.filter((i) => !i.isPr && Date.parse(i.closedAt) >= Date.parse(since) && parseFields(i.body, ctx.slug).deps.includes(n)));
    if (got.length < 100) break;
  }
  const closed = (await ownRows(r, q, ctx, people, rows)).map((i) => ({ number: i.number, state: 'closed' }));
  const open = (await openTasks(ctx, io)).filter((t) => t.deps.includes(n)).map((t) => ({ number: t.number, state: t.state }));
  return [...open, ...closed].sort((a, b) => a.number - b.number);
}

/** Every open issue as GitHub lists it now, pull requests left out, for a command that waits until the list shows its change. */
export const listedNow = (ctx) => walk(openRows(asker(ctx.slug), ctx.slug)).filter((i) => !i.isPr);

/** The open issues with a label, newest first. */
const labelledPath = (ctx, label) => `repos/${ctx.slug}/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=desc&per_page=100`;
export const labelledNow = (ctx, label) => asker(ctx.slug).ask(labelledPath(ctx, label), { pick: shape.issues }).filter((i) => !i.isPr);

/**
 * The playbook among the open issues: the oldest, as `ensurePlaybook` picks it. With two open, the rules agents
 * read must be the ones `crew playbook --set-file` edits; the listing's own order (newest first) is not that.
 */
export const pickPlaybook = (issues) =>
  issues.filter((i) => i.kind === 'playbook').reduce((oldest, i) => (oldest && oldest.number < i.number ? oldest : i), null);

export const currentBranch = (cwd) => git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });

/** The comments on an issue or pull request, with whether each author may write. */
export const issueComments = (ctx, number) => markedLists(ctx.slug, [walk(commentsOn(asker(ctx.slug), ctx.slug, number))])[0];

/** Where a pull request stands, read on its own: `{ number, url, state, headRefOid, mergeCommit }` (`OPEN`, `MERGED`, or `CLOSED` without merging). */
export const pullNow = (ctx, number) => asker(ctx.slug).ask(`repos/${ctx.slug}/pulls/${number}`, { pick: shape.pull });

/** Whether the commit `head` contains `commit`; null when GitHub does not say (`holdsCommit` in lib/reads.mjs). */
export const headHolds = (ctx, commit, head) => walk(holdsCommit(asker(ctx.slug), ctx.slug, commit, head));

// Writes go over REST: one request each, where `gh issue edit` asks GraphQL four times. `run` is `ghApi`, or a stand-in
// for tests.

export function comment(ctx, number, body, run = ghApi) {
  run('POST', `repos/${ctx.slug}/issues/${number}/comments`, { body });
}

/** Puts labels on an issue and takes others off. Added first: in between, a task has a state too many, never none. */
export function editLabels(ctx, number, { add = [], remove = [] }, run = ghApi) {
  const path = `repos/${ctx.slug}/issues/${number}/labels`;
  // Either answer lists the labels the issue has now, so only those that are there are taken off.
  const has = (add.length ? run('POST', path, { labels: add }) : run('GET', `${path}?per_page=100`)) ?? [];
  for (const label of remove.filter((l) => has.some((h) => h.name === l))) {
    try {
      run('DELETE', `${path}/${encodeURIComponent(label)}`);
    } catch (e) {
      // Taken off by someone else meanwhile: that is what was asked for.
      if (!(e instanceof CrewError) || !/HTTP 404/.test(e.message)) throw e;
    }
  }
}

const labelsNow = (ctx, number, run) => names(run('GET', `repos/${ctx.slug}/issues/${number}/labels?per_page=100`));

/**
 * Gives a task exactly one state label (or none, for `draft`). In one request, which GitHub does whole or not at all, so
 * a task never has two of them, or none, halfway. That request replaces every label of the issue, so the others are read
 * right before it. When its answer never came, GitHub may have done it or not: the labels are read again, and it is sent
 * once more if they are not right yet. Sending it twice does no harm.
 */
export function setState(ctx, number, state, run = ghApi) {
  const set = () => {
    const has = labelsNow(ctx, number, run);
    const wanted = [...has.filter((l) => !STATE_LABELS.includes(l)), ...(state === 'draft' ? [] : [state])];
    if (has.length === wanted.length && wanted.every((l) => has.includes(l))) return null;
    try {
      run('PUT', `repos/${ctx.slug}/issues/${number}/labels`, { labels: wanted });
    } catch (e) {
      if (!(e instanceof CrewError) || !e.connection) throw e;
      return e;
    }
    return null;
  };
  if (!set()) return;
  const again = set();
  if (again) throw again;
}

/**
 * Takes the state labels `leftover` off a task that is in `state`, as `plan` found it (`repair`), and returns those it
 * took off. The board may have moved on since it was read: a task that is no longer in that state is left alone, since
 * what was a leftover may be its state now. Only ever takes labels off, for the same reason, but for one that was
 * handed in while it was set back (`handedIn`): that goes back to `state`, if `leftover` still is what it is in.
 */
export function dropLeftover(ctx, { issue, state, leftover, handedIn }, run = ghApi) {
  const has = labelsNow(ctx, issue, run);
  if (handedIn) {
    if (!STATE_LABELS.filter((s) => has.includes(s)).every((s) => leftover.includes(s)) || !leftover.some((l) => has.includes(l))) return [];
    setState(ctx, issue, state, run);
    return leftover;
  }
  const remove = has.includes(state) ? leftover.filter((l) => has.includes(l)) : [];
  if (remove.length) editLabels(ctx, issue, { remove }, run);
  return remove;
}
