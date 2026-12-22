// Reads the state of a project's board from GitHub into one plain object. The board is the truth: a snapshot is kept
// only for a few seconds, and forgotten as soon as crew changes the board (`loadSnapshot`).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CrewError, gh, ghJson, git, sh, shAsync } from './sh.mjs';
import { AFTER_MERGE_BASELINE, AFTER_MERGE_BROKEN, AFTER_MERGE_CONTEXT, AFTER_MERGE_RUNNING, DEFAULT_CONFIG, REVIEW_CONTEXT, ROUNDS_LABEL, STATE_LABELS, afterMergeNote, afterMergeOkNote, afterMergeEvery, afterMergeResult, afterMergeStatus, attemptsOf, closedInBody, isOutside, parseFields, readJob, readMarkers, readRequests, readRounds, reviewAsked, runsOnMain, sections, splitRef } from './model.mjs';
import { machineDefaults, machineLoad, machineProject, machineRecord, projectApp, readSnapshot, readState, saveSnapshot, writeState } from './state.mjs';
import { savedOrder } from './project.mjs';
import { CHORES_FILE, readChores } from './chores.mjs';
import { keyOf } from './import.mjs';
import { COUNTERS_LABEL, parseCounters, pickCounters } from './counters.mjs';
import { readOutdated } from './outdated.mjs';
import { mayGetReview, ownReview, requiredChecksState, stackOf } from './plan.mjs';
import { authorFields, authorsById, authorsOf, commentersOf, markComments, markedLists, peopleOf, unknownAuthors, withAuthors } from './writers.mjs';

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

/**
 * Saves the project's main checkout in its record on this machine, so that `crew overview`, which runs from anywhere,
 * can read the project's config where its engine does. Every command run in a checkout passes here, so the record is
 * written only when the folder changed.
 */
export function rememberFolder(ctx) {
  if (!ctx.ownFolder) return null;
  const folder = mainCheckout(ctx.root);
  try {
    if (folder && readState(ctx.slug).folder !== folder) writeState(ctx.slug, { folder });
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
  const r = sh('gh', ['api', `repos/${ctx.slug}/contents/${path}`, '-H', 'Accept: application/vnd.github.raw'], { allowFail: true });
  return r.code === 0 ? r.out : null;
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
 * A file as it is on a branch on GitHub (the default branch when `branch` is null), with the commit it was read at:
 * `{ branch, sha, text }`. `text` is null when the branch does not have the file, and everything is null when the
 * branch does not exist (an empty repository has no default branch yet). One request, so the file and the commit
 * belong together. Throws a CrewError when GitHub cannot be read.
 */
export const fetchBranchFile = (slug, path, branch = null) => branchFile(slug, branch, ghJson(branchFileArgs(slug, path, branch)));

/** `fetchBranchFile` without blocking, through `reader`. */
const fetchBranchFileAsync = async (r, slug, path, branch = null) => branchFile(slug, branch, await r.json(branchFileArgs(slug, path, branch)));

function branchFileArgs(slug, path, branch) {
  const [owner, name] = slug.split('/');
  const target = 'name target { ... on Commit { oid file(path: $path) { object { ... on Blob { text } } } } }';
  const vars = ['-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `path=${path}`];
  const query = branch
    ? `query BranchFile($owner: String!, $name: String!, $path: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { ${target} } } }`
    : `query DefaultBranchFile($owner: String!, $name: String!, $path: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { ${target} } } }`;
  return ['api', 'graphql', '-f', `query=${query}`, ...vars, ...(branch ? ['-f', `ref=refs/heads/${branch}`] : [])];
}

function branchFile(slug, branch, data) {
  const repo = data?.data?.repository;
  if (!repo) throw new CrewError(`GitHub did not return the repository ${slug}.`);
  const ref = branch ? repo.ref : repo.defaultBranchRef;
  if (!ref) return { branch, sha: null, text: null };
  return { branch: ref.name, sha: ref.target?.oid ?? null, text: ref.target?.file?.object?.text ?? null };
}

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
    if (!(e instanceof CrewError)) throw e;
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
  const { deps, area, together, takes, badTakes, fixesCheck } = parseFields(raw.body, slug);
  const job = kind === 'task' && labels.includes('job');
  // A job's report is always checked by reading the state of the world, so the line means nothing on one.
  const review = kind === 'task' && !job ? reviewAsked(raw.body) : null;
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    labels,
    kind,
    state: kind === 'task' ? (STATE_LABELS.find((s) => labels.includes(s)) ?? 'draft') : null,
    // A task that ends in a reviewed report instead of a pull request (`crew task --job`).
    job,
    deps,
    area,
    together: together.filter((n) => n !== raw.number),
    takes,
    badTakes,
    // The check it mends (`Fixes check:`), when that fails everywhere.
    ...(fixesCheck ? { fixesCheck } : {}),
    // Its work needs the machine the engine runs on (`Runs on: main machine`), so no agent for it starts elsewhere.
    ...(runsOnMain(raw.body) ? { mainMachine: true } : {}),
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

/** The people to ask about before `ownIssues`: who wrote each task and question. Nobody else's issue is worth a call. */
const workAuthors = (rows) => rows.filter((row) => ['task', 'needs-owner'].some((l) => names(row.labels).includes(l))).flatMap(authorsOf);

/**
 * Open issues as the planner sees them. A task or question written by someone without write access is not among them,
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
    else issues.push(issue);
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
  const reviewRuns = readMarkers(raw.comments, 'run').filter((r) => r.role === 'reviewer');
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
    updatedAt: raw.updatedAt,
    issue: issues[0] ?? null,
    issues,
    checks,
    ...(app ? ownReview({ review, reviewRuns, sha: raw.headRefOid }, app) : { review }),
    reviewRuns,
    verdicts: readMarkers(raw.comments, 'verdict'),
    // Written by `crew submit` on each hand-in to an open pull request: lets a reject be reworked without a commit.
    handIns: readMarkers(raw.comments, 'handed-in'),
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
 * The last run of each chore among the project's closed tasks (`closed`), as `choreTasks` gives them. Only the newest
 * decides whether a chore is due, so only that one's author and last editor are read, all chores in one request; when it
 * is by someone without write access, the one before it is looked at.
 */
async function closedRuns(r, ctx, people, chores, closed) {
  let left = choreTasks(chores, closed, false).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const runs = [];
  while (left.length) {
    const newest = left.filter((f, i) => left.findIndex((g) => g.key === f.key) === i);
    const own = await ownAmong(r, ctx, people, newest.map((f) => f.number));
    const found = newest.filter((f) => own.has(f.number));
    runs.push(...found);
    left = left.filter((f) => !newest.includes(f) && !found.some((g) => g.key === f.key));
  }
  return runs;
}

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
 * comments, marked. Each issue has `stranger` (`writtenOutside`): its title is then not the project's.
 */
export async function boardLists(ctx, since, io = {}) {
  const r = reader(io);
  const [owner, name] = ctx.slug.split('/');
  const row = `number title ${AUTHOR_FIELDS}`;
  // An issue closed since then was updated since then.
  const closed = (label) => `issues(states: CLOSED, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }, labels: ["${label}"]) { nodes { ${row} closedAt } }`;
  const query = `query BoardLists($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { done: ${closed('task')} answered: ${closed('decision')} attention: issues(states: [OPEN, CLOSED], first: 50, orderBy: { field: CREATED_AT, direction: DESC }, labels: ["attention"]) { nodes { ${row} ${NEWEST_COMMENTS} } } } }`;
  const repo = (await r.json(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`]))?.data?.repository;
  if (!repo) throw new CrewError(`GitHub did not return the issues of ${ctx.slug}.`);
  const recent = (list) => list.nodes.filter((i) => Date.parse(i.closedAt) >= Date.parse(since)).sort((a, b) => b.number - a.number);
  const [done, answered, attention] = [recent(repo.done), recent(repo.answered), repo.attention.nodes];
  const people = peopleOf(ctx.slug);
  await people.learn(r, [...[...done, ...answered, ...attention].flatMap(authorsOf), ...attention.flatMap((i) => commentersOf(i.comments?.nodes))]);
  const mark = (i) => ({ number: i.number, title: i.title, stranger: people.outside(i) });
  return { done: done.map(mark), answered: answered.map(mark), attention: attention.map((i) => ({ ...mark(i), comments: markComments(i.comments?.nodes, people) })) };
}

/**
 * What a lookup found: a merged or closed pull request counts as closed, like an issue. `merged` tells a pull request
 * that merged from one closed without merging, for a task stacked on it (lib/plan.mjs, "stacking").
 */
const found = (hit) => ({ state: hit.state === 'OPEN' ? 'OPEN' : 'CLOSED', title: hit.title, kind: hit.__typename === 'Issue' ? 'issue' : 'pr', merged: hit.__typename === 'PullRequest' && hit.state === 'MERGED' });

/**
 * The state of the pull requests that tasks in flight were stacked on and that are no longer open, looked up in one
 * request: `MERGED`, or `CLOSED` for closed without merging (or not found). An open one is among the open pull requests.
 */
export async function lookupStackPrs(r, ctx, runs, openPrs) {
  const open = new Set(openPrs.map((p) => p.number));
  const numbers = [...new Set(Object.values(runs).map((list) => stackOf(list)?.pr).filter((n) => n != null && !open.has(n)))];
  const out = {};
  for (const [n, hit] of Object.entries(await lookupClosed(r, ctx, numbers))) out[n] = hit.state === 'OPEN' ? 'OPEN' : hit.merged ? 'MERGED' : 'CLOSED';
  return out;
}

/**
 * Adds to each pull request that may get a review next the files both it and the base branch changed (`outdated`,
 * lib/outdated.mjs). Only those: it takes a request or more each. One that conflicts goes back without it.
 */
async function addOutdated(r, ctx, base, prs, runs, issues) {
  const jobs = new Set(issues.filter((i) => i.job).map((i) => i.number));
  const wanted = prs.filter((p) => p.mergeable !== 'CONFLICTING' && !jobs.has(p.issue) && mayGetReview(p));
  await Promise.all(
    wanted.map(async (p) => {
      const on = prs.find((d) => d.number === stackOf(runs[p.issue])?.pr);
      p.outdated = await readOutdated(r, ctx.slug, base, p.sha, on?.sha ?? null);
    }),
  );
}

/** State of issues that are not open (closed, or never existed), looked up in one request. `r` reads GitHub. */
async function lookupClosed(r, ctx, numbers) {
  const out = {};
  if (!numbers.length) return out;
  const [owner, name] = ctx.slug.split('/');
  const fields = numbers
    .map((n) => `i${n}: issueOrPullRequest(number: ${n}) { __typename ... on Issue { state title } ... on PullRequest { state title } }`)
    .join(' ');
  const query = `query ClosedIssues($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
  // A number that does not exist makes gh exit non-zero but still return the rest, so read the output either way.
  const data = (await r.partial(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`]))?.repository ?? null;
  for (const n of numbers) {
    const hit = data?.[`i${n}`];
    out[n] = hit ? found(hit) : { state: 'MISSING', title: null, kind: null };
  }
  return out;
}

/**
 * State of issues in other repositories (`owner/name#34`), looked up in one request. One that cannot be read, because
 * the repository or the issue does not exist or this machine has no access to it, is `MISSING`: GitHub does not say
 * which, and either way nobody here can see it close.
 */
export async function lookupOutside(refs, r = reader()) {
  const out = {};
  if (!refs.length) return out;
  const repos = [...new Set(refs.map((d) => splitRef(d).repo))];
  // Names are inlined: GraphQL has no variable for a list of repositories. parseFields only lets letters, digits and
  // `-._` through, so nothing in them can break out of the quotes.
  const fields = repos
    .map((repo, i) => {
      const [owner, name] = repo.split('/');
      const numbers = [...new Set(refs.filter((d) => splitRef(d).repo === repo).map((d) => splitRef(d).number))];
      const items = numbers.map((n) => `i${n}: issueOrPullRequest(number: ${n}) { __typename ... on Issue { state title } ... on PullRequest { state title } }`);
      return `r${i}: repository(owner: "${owner}", name: "${name}") { ${items.join(' ')} }`;
    })
    .join(' ');
  // A repository or number that cannot be read makes gh exit non-zero but still return the rest.
  const data = await r.partial(['api', 'graphql', '-f', `query=query OutsideIssues { ${fields} }`]);
  for (const d of refs) {
    const { repo, number } = splitRef(d);
    const hit = data?.[`r${repos.indexOf(repo)}`]?.[`i${number}`];
    out[d] = hit ? found(hit) : { state: 'MISSING', title: null, kind: null };
  }
  return out;
}

/** The playbook's "After a merge" section, or '' when it has none. */
export const afterMergeSteps = (playbook) => sections(playbook?.body ?? '')['after a merge'] ?? '';

/** Every status of a commit, or of the head of a branch, newest first. */
const statusesArgs = (ctx, ref) => ['api', `repos/${ctx.slug}/commits/${ref}/statuses?per_page=100`];
export const commitStatuses = (ctx, ref) => ghJson(statusesArgs(ctx, ref)) ?? [];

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
    target { ... on Commit { history(first: ${count}) { nodes { oid messageHeadline status { context(name: "${AFTER_MERGE_CONTEXT}") { state description } } } } } } } } }`;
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
    };
  });
}

/**
 * Whether the branch is broken: the newest commit whose after-merge steps finished with a verdict on the code itself.
 * `ok` (they succeeded) or `broken` (what was merged is at fault), with that commit and its note; null when no commit
 * in `history` (newest first) has either. Commits whose steps are queued, running or blocked say nothing about the
 * code, so they are passed over: a branch that broke stays broken until a later commit passes its steps, even while a
 * fix's own steps are still running.
 */
export function lineState(history) {
  for (const c of history ?? []) {
    if (c.result === 'success') return { state: 'ok', sha: c.sha, note: afterMergeOkNote(c.note) };
    if (c.result === AFTER_MERGE_BROKEN) return { state: AFTER_MERGE_BROKEN, sha: c.sha, note: c.note ?? null };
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
 * status but queued), newest first. With batching (`afterMergeEveryMinutes`) that can be several. `since` is that last
 * commit, or null when `history` does not reach back to one (or does not hold `sha`).
 */
export function sinceLastRun(history, sha) {
  const list = history ?? [];
  const from = list.findIndex((c) => c.sha === sha);
  if (from < 0) return { commits: [], since: null };
  const commits = [{ sha, headline: list[from].headline ?? '' }];
  for (const c of list.slice(from + 1)) {
    if (c.marked && c.result !== 'queued') return { commits, since: c.sha };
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
 */
async function fetchAfterMerge(r, ctx, cfg, playbook, headStatuses) {
  if (!afterMergeSteps(playbook)) return null;
  const statuses = await headStatuses;
  let head = { ...afterMergeStatus(statuses), missed: false };
  // Only the agent's id lives on this machine; whether its steps finished is read from the commit itself. Read while
  // the history is, if it is needed.
  const record = readState(ctx.slug).afterMerge ?? null;
  const thenP = record?.sha && record.sha !== head.sha ? started(r.json(statusesArgs(ctx, record.sha))) : null;
  let historyP = null;
  const history = () => (historyP ??= r.json(historyArgs(ctx, cfg.baseBranch)).then(parseHistory));
  // A head whose steps ever judged the code (it passed, or broke, also under a later run that was blocked or is queued
  // again) says itself whether the branch is broken. Any other head needs the history: to find the newest verdict on
  // the code further back, and, for a head without a status, whether it missed its steps. One request.
  let line = head.verdict ? { state: head.verdict.state, sha: head.sha, note: head.verdict.state === AFTER_MERGE_BROKEN ? head.verdict.note : afterMergeOkNote(head.verdict.note) } : null;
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
    const lists = await Promise.all(missing.map((sha) => r.json(statusesArgs(ctx, sha))));
    missing.forEach((sha, i) => read.set(sha, lists[i] ?? []));
    lastStart = lastAfterMergeStart(h, (sha) => read.get(sha) ?? []);
  }
  let earlier = null;
  if (thenP) {
    const then = afterMergeStatus((await thenP) ?? []);
    if (then.state === 'running') earlier = { sha: record.sha, at: then.at, ref: record.ref ?? null, reserved: !record.ref };
  }
  const ref = record?.sha && record.sha === head.sha ? (record.ref ?? null) : null;
  // Reserved by this machine with no agent recorded: the planner frees such steps after `startTimeoutMinutes`. Steps
  // with no record here may be another machine's, and keep the after-merge time limit.
  const reserved = Boolean(record?.sha && record.sha === head.sha && !record.ref);
  return { ...head, ref, reserved, earlier, line, lastStart };
}

// ---- reading the board ------------------------------------------------------------------------------------------
//
// A snapshot is a handful of requests, made side by side where they do not depend on each other (`shAsync` in
// lib/sh.mjs, at most MAX_AT_ONCE at a time), so it takes about as long as its slowest chain. Each reads only what the
// planner needs: the body of a draft and the comments of a ready task are read only when a rule can use them.
// `fetchSnapshot(..., { full: true })` reads everything, as crew did before; the tests hold the two to the same plan.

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
const ISSUE_FIELDS = `number title url createdAt updatedAt ${AUTHOR_FIELDS} labels(first: 100) { nodes { name } }`;
// As many as `gh issue list --json comments` reads, and the fields markers are read from (lib/model.mjs).
const COMMENT_FIELDS = 'comments(first: 100) { nodes { body createdAt authorAssociation author { __typename login } } }';
// The newest comments instead, where only the newest markers matter and the list only grows: the record of manager
// rounds, and the notes for the manager.
export const NEWEST_COMMENTS = 'comments(last: 100) { nodes { body createdAt authorAssociation author { __typename login } } }';
// Issues whose newest comments the planner reads for manager rounds (lib/plan.mjs).
const FOR_ROUNDS = [ROUNDS_LABEL, 'attention'];
const PR_FIELDS = 'number,title,body,url,headRefName,headRefOid,isDraft,isCrossRepository,mergeable,updatedAt,closingIssuesReferences,statusCheckRollup,comments';

// ---- a limited key -----------------------------------------------------------------------------------------------
//
// On a machine that holds only a fine-grained token for the project's repositories, GitHub refuses every read of
// `statusCheckRollup` once the commit has a check run, since such a token cannot be given the "Checks" permission. The
// same facts are then read another way: the commit's statuses, and the jobs of the Actions runs on it. A check by
// anything else (another app) cannot be read at all; it counts as unknown, never as passed.

/** Whether a failed read says that this machine's key may not read a pull request's checks. */
export const rollupRefused = (e) => e instanceof CrewError && /Resource not accessible by (personal access token|integration) \([^)]*statusCheckRollup/i.test(e.message);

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
 * Pull requests read with `gh` (`args` up to the fields, `fields` those to read, one or a list as `gh` returns them).
 * With a key that may read the checks this is the one call it looks like; only when GitHub refuses them is it made
 * again without, and the checks read by `readChecks`. `settings` may be a promise of the project's config. On a
 * project with crew's own App, `withOrigins` then says who set the review status and wrote the App's comments.
 */
async function readPrs(r, ctx, args, fields, settings) {
  const got = await readPrsPlain(r, ctx, args, fields, settings);
  const app = projectApp(ctx.slug);
  if (!app || !got) return got;
  const prs = await withOrigins(r, ctx, app.slug, Array.isArray(got) ? got : [got]);
  return Array.isArray(got) ? prs : prs[0];
}

/**
 * Pull requests with what `gh` leaves out and the App's say depends on: who set `crew/review` on the head commit
 * (`creator` on that status, null when GitHub names nobody), and whether a comment under the App's name is by the App.
 * One request for all of them, and none when there is nothing to ask. The status is taken as this answer gives it, its
 * state too, so that a state is never paired with whoever set the one before it.
 */
async function withOrigins(r, ctx, app, prs) {
  const isReview = (c) => c.__typename === 'StatusContext' && c.context === REVIEW_CONTEXT;
  const shas = [...new Set(prs.filter((p) => (p.statusCheckRollup ?? []).some(isReview)).map((p) => p.headRefOid))];
  const ids = unknownAuthors(prs.flatMap((p) => p.comments ?? []), app);
  if (!shas.length && !ids.length) return prs;
  const [owner, name] = ctx.slug.split('/');
  const statuses = shas.map((sha, i) => `s${i}: object(oid: ${JSON.stringify(sha)}) { ... on Commit { status { context(name: "${REVIEW_CONTEXT}") { state createdAt creator { __typename login } } } } }`);
  const query = `query Origins($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id ${statuses.join(' ')} } ${authorFields(ids)} }`;
  // A comment deleted meanwhile makes gh exit non-zero but still print the rest.
  const data = await r.partial(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`]);
  if (!data?.repository) throw new CrewError(`GitHub did not say who set the review statuses and wrote the comments on the pull requests of ${ctx.slug}, so crew cannot tell which to believe. Run the command again.`);
  const authors = authorsById(data);
  const statusOf = new Map(shas.map((sha, i) => [sha, data.repository[`s${i}`]?.status?.context ?? null]));
  const named = (p) => (c) => {
    if (!isReview(c)) return c;
    const s = statusOf.get(p.headRefOid);
    return s ? { ...c, state: s.state, startedAt: s.createdAt, creator: s.creator ?? null } : { ...c, creator: null };
  };
  return prs.map((p) => ({ ...p, comments: withAuthors(p.comments, authors), statusCheckRollup: (p.statusCheckRollup ?? []).map(named(p)) }));
}

async function readPrsPlain(r, ctx, args, fields, settings) {
  try {
    return await r.json([...args, '--json', fields]);
  } catch (e) {
    if (!rollupRefused(e)) throw e;
  }
  const [got, cfg] = await Promise.all([r.json([...args, '--json', fields.replace(',statusCheckRollup', '')]), settings]);
  const withChecks = async (p) => ({ ...p, statusCheckRollup: await readChecks(r, ctx, p.headRefOid, cfg.requiredChecks) });
  return Array.isArray(got) ? Promise.all(got.map(withChecks)) : got && withChecks(got);
}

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

// Where markers decide the state: a task in flight, and a question marked as shown (whether the mark is a reservation
// that was never completed).
const IN_FLIGHT = ['in-progress', 'in-review', 'asked'];
// What the planner reads by its body: a task that is not a draft, a question, the playbook and the counters.
const WITH_BODY = ['ready', 'blocked', 'needs-owner', 'playbook', COUNTERS_LABEL];

/** An issue from GraphQL, shaped as `gh issue list --json` gives it. */
const issueRow = (node) => ({
  ...node,
  labels: node.labels?.nodes ?? [],
  comments: node.comments?.nodes,
  commentCount: node.comments?.totalCount ?? node.comments?.nodes?.length,
});

/** One list of open issues, newest first as `gh issue list` lists them; with `labels`, only those with any of them. */
function connection({ labels = null, fields }, paged = false) {
  // Label names are crew's own; nothing in them can break out of the quotes.
  const filter = labels ? `, labels: ${JSON.stringify(labels)}` : '';
  return `issues(states: OPEN, first: 100${paged ? ', after: $after' : ''}, orderBy: { field: CREATED_AT, direction: DESC }${filter}) { pageInfo { hasNextPage endCursor } nodes { ${fields} } }`;
}

/**
 * Several lists of open issues (`lists`: name to `{ labels, fields }`), read in one request, and `extra` from the
 * repository with them (kept as `extra` in the result). A list longer than a page reads the rest by itself, page by
 * page. Read by GraphQL, not `gh issue list --label`, which goes through GitHub's search and lags behind a label just
 * set; and in one request, because each `gh` started costs more than half a second before it asks anything. `op`
 * names the query, for `--timing`.
 */
async function listIssues(r, ctx, op, lists, extra = '', max = 1000) {
  const [owner, name] = ctx.slug.split('/');
  const vars = ['-f', `owner=${owner}`, '-f', `name=${name}`];
  const all = Object.entries(lists)
    .map(([key, spec]) => `${key}: ${connection(spec)}`)
    .join(' ');
  const data = await r.json(['api', 'graphql', '-f', `query=query ${op}($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${extra} ${all} } }`, ...vars]);
  const repo = data?.data?.repository;
  if (!repo) throw new CrewError(`GitHub did not return the issues of ${ctx.slug}.`);
  const out = { extra: repo };
  await Promise.all(
    Object.entries(lists).map(async ([key, spec]) => {
      let page = repo[key];
      const rows = [];
      for (;;) {
        if (!page) throw new CrewError(`GitHub did not return the issues of ${ctx.slug}.`);
        rows.push(...page.nodes.map(issueRow));
        const after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
        if (!after || rows.length >= max) break;
        const more = await r.json(['api', 'graphql', '-f', `query=query ${op}More($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) { ${key}: ${connection(spec, true)} } }`, ...vars, '-f', `after=${after}`]);
        page = more?.data?.repository?.[key];
      }
      out[key] = rows;
    }),
  );
  return out;
}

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

/** Reads a project file on the default branch along with the issues (`extra` of `listIssues`), as `name`. */
const fileField = (name, path) => `${name}: object(expression: ${JSON.stringify(`HEAD:${path}`)}) { ... on Blob { text } }`;

// The questions the owner answered most recently (`crew answer` labels one `decision` and closes it), read along with
// the issues (`extra` of `listIssues`): an answer after the last manager round started lets the next start at once
// (lib/plan.mjs). Only the newest matter; closing an issue and labelling it both need write access.
const ANSWERED_FIELD = 'answered: issues(states: CLOSED, first: 20, labels: ["decision"], orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number closedAt } }';

/** The answers in `extra.answered`, as `{ number, at }`, `at` being when the question was closed. */
const readAnswers = (extra) => (extra?.answered?.nodes ?? []).filter((n) => n?.closedAt).map((n) => ({ number: n.number, at: n.closedAt }));

/** A project file as `readProjectFile` reads it: from the checkout, else as read from the default branch (`fromBranch`). */
function projectFile(ctx, path, fromBranch) {
  const local = ctx.root ? join(ctx.root, ...path.split('/')) : null;
  return local && existsSync(local) ? readFileSync(local, 'utf8') : (fromBranch?.text ?? null);
}

/** The dependencies of `issues` (tasks only, for another repository's) not in `known`, looked up side by side. */
async function lookupDeps(r, ctx, issues, known) {
  const here = [...new Set(issues.flatMap((i) => i.deps))].filter((d) => !isOutside(d) && !(d in known));
  // Issues of other repositories, for tasks only: anyone can open an issue on a public repository, and only the
  // project's own people can label one a task. A stranger's issue must not make crew look things up.
  const outside = [...new Set(issues.filter((i) => i.kind === 'task').flatMap((i) => i.deps))].filter((d) => isOutside(d) && !(d in known));
  const [a, b] = await Promise.all([lookupClosed(r, ctx, here), lookupOutside(outside, r)]);
  return { ...a, ...b };
}

/** Whether the after-merge steps found the branch broken, on the head or further back. */
const lineBroken = (am) => am?.state === AFTER_MERGE_BROKEN || am?.line?.state === AFTER_MERGE_BROKEN;

/**
 * The board as the planner sees it. `full` reads every body and every ready task's comments; without it, only what a
 * rule can use. `io` is for tests (see `reader`).
 */
export async function fetchSnapshot(ctx, settings, { full = false, ...io } = {}) {
  const r = reader(io);
  const { R } = ctx;
  // The settings may still be on their way (`crew next` reads them at the same time): what does not need them starts
  // at once.
  const cfgP = started(Promise.resolve(settings));
  // Side by side from the start: the issues, the pull requests, and the head's statuses for the after-merge steps. The
  // issues are three lists in one request, with the chores file: every open issue (labels, no bodies), the bodies the
  // planner reads with how many comments each has, and the tasks in flight with their comments.
  const listsP = started(
    listIssues(
      r,
      ctx,
      'Board',
      {
        open: { fields: full ? `${ISSUE_FIELDS} body` : ISSUE_FIELDS },
        ...(full ? {} : { bodies: { labels: WITH_BODY, fields: `${ISSUE_FIELDS} body comments { totalCount }` } }),
        flight: { labels: full ? [...IN_FLIGHT, 'ready'] : IN_FLIGHT, fields: `${ISSUE_FIELDS} body ${COMMENT_FIELDS}` },
        rounds: { labels: FOR_ROUNDS, fields: `${ISSUE_FIELDS} ${NEWEST_COMMENTS}` },
      },
      `${fileField('chores', CHORES_FILE)} ${ANSWERED_FIELD}`,
    ),
  );
  const prsP = started(readPrs(r, ctx, ['pr', 'list', ...R, '--state', 'open', '--limit', '200'], PR_FIELDS, cfgP));
  // Read before it is known to be needed (the playbook says whether there are steps): one small request, side by side
  // with the rest, instead of one more after them.
  const headStatusesP = started(cfgP.then((cfg) => r.json(statusesArgs(ctx, cfg.baseBranch))).then((x) => x ?? []));
  const afterMergeP = started(Promise.all([listsP, cfgP]).then(([l, cfg]) => fetchAfterMerge(r, ctx, cfg, pickPlaybook((l.bodies ?? l.open).map((i) => normaliseIssue(i, ctx.slug))), headStatusesP)));
  const choresP = started(listsP.then((l) => readChores(projectFile(ctx, CHORES_FILE, l.extra.chores))));
  const closedP = started(choresP.then(({ chores }) => (chores.length ? r.json(['issue', 'list', ...R, '--state', 'closed', '--label', 'task', '--limit', '1000', '--json', 'number,body,createdAt']) : [])));

  const bodies = new Map();
  const comments = new Map();
  const counts = new Map();
  // Who may write here (lib/writers.mjs): asked of GitHub only for someone not known yet.
  const people = peopleOf(ctx.slug);
  const fill = async (rows) => {
    await people.learn(r, [...rows.values()].flatMap((row) => commentersOf(row.comments)));
    for (const row of rows.values()) {
      if (row.body != null) bodies.set(row.number, row.body);
      if (row.comments) comments.set(row.number, markComments(row.comments, people));
      if (row.commentCount != null && !counts.has(row.number)) counts.set(row.number, row.commentCount);
    }
  };
  const { open, bodies: withBodies = [], flight, rounds: forRounds = [], extra } = await listsP;
  // Everyone who wrote something in the lists, side by side; what is read later may name more.
  await people.learn(r, [...workAuthors(open), ...[...flight, ...forRounds].flatMap((row) => commentersOf(row.comments))]);
  const closedRunsP = started(Promise.all([choresP, closedP]).then(([{ chores }, closed]) => closedRuns(r, ctx, people, chores, closed)));
  await fill(open);
  await fill(withBodies);
  await fill(flight);
  // Labels come from the one list of every open issue, so each issue is in exactly one state; bodies from wherever
  // they were read.
  const build = () => ownIssues(open.map((row) => ({ ...row, body: bodies.get(row.number) })), ctx.slug, people);
  // Whose issue it is does not change between the reads below, only which bodies are known.
  let { issues, strangers } = build();

  // Dependencies: open issues are known already; the rest need a lookup.
  const deps = {};
  for (const i of open) deps[i.number] = { state: 'OPEN', title: i.title, kind: 'issue' };
  const depsP = started(lookupDeps(r, ctx, issues, deps));

  // What the lists left out that a rule needs, read by number. Comments: a ready task that has any (its releases, and
  // the manager's requests), and a task in flight labelled after the lists were read. Bodies: an issue labelled after
  // the lists were read, and a draft that a task depends on or names, that a pull request covers (its areas are busy),
  // or every draft, for a project with chores (a chore is known by the key in its task's body) and while a pull request
  // fails a required check. Read in two goes: what the issue lists say at once, side by side with the rest; what the
  // pull requests and the chores add, after them.
  const wanted = ({ covered = new Set(), allDrafts = false } = {}) => {
    const named = new Set(issues.flatMap((i) => [...i.deps, ...i.together]).filter((d) => !isOutside(d)));
    const want = new Map();
    const ask = (n, fields) => want.set(n, `${want.get(n) ?? ''} ${fields}`);
    for (const i of issues) {
      const draft = i.kind === 'task' && i.state === 'draft';
      if (!bodies.has(i.number) && (draft ? allDrafts || named.has(i.number) || covered.has(i.number) : i.kind !== 'other')) ask(i.number, 'body');
      const markers = (i.kind === 'task' && ['in-progress', 'in-review'].includes(i.state)) || i.labels.includes('asked') || (i.state === 'ready' && (counts.get(i.number) ?? 1) > 0);
      if (markers && !comments.has(i.number)) ask(i.number, COMMENT_FIELDS);
    }
    return want;
  };
  const first = wanted();
  const firstP = started(byNumber(r, ctx, first));
  const [prsRaw, choresRead, cfg] = await Promise.all([prsP, choresP, cfgP]);
  await fill(await firstP);
  await people.learn(r, prsRaw.flatMap((p) => commentersOf(p.comments)));
  const taskNumbers = new Set(issues.filter((i) => i.kind === 'task').map((i) => i.number));
  const prs = prsRaw.map((p) => normalisePr({ ...p, comments: markComments(p.comments, people) }, cfg, taskNumbers, projectApp(ctx.slug)?.slug));
  // Only a check that one of the crew's pull requests fails raises the question whether the base branch fails it too, and
  // which task mends it: every draft is read then, as one may name the check (`Fixes check:`).
  const failsOne = prs.some((p) => p.issue != null && !p.fork && !p.isDraft && requiredChecksState(p, cfg.requiredChecks).failed.length);
  const baseP = failsOne ? started(readBaseChecks(r, ctx, cfg)) : null;
  if (first.size) ({ issues, strangers } = build());
  const second = wanted({ covered: new Set(prs.flatMap((p) => p.issues)), allDrafts: choresRead.chores.length > 0 || failsOne });
  await fill(await byNumber(r, ctx, second));
  // A broken branch: the planner looks for the task that fixes it among every task, drafts too.
  const afterMerge = await afterMergeP;
  const third = lineBroken(afterMerge) ? wanted({ allDrafts: true }) : new Map();
  await fill(await byNumber(r, ctx, third));
  if (second.size || third.size) ({ issues, strangers } = build());
  Object.assign(deps, await depsP);
  // Bodies read since may name more.
  Object.assign(deps, await lookupDeps(r, ctx, issues, deps));

  // Who is working on what is recorded in comments on the issue. Only tasks in flight, and ready tasks with comments,
  // need reading; a ready task without any has no markers.
  const runs = {};
  const releases = {};
  // When a worker gave its place back because it can only wait (`crew wait`), and for what.
  const waits = {};
  const jobs = {};
  // The manager's requests to stop a task or redirect its worker (`crew cancel`, `crew steer`), and whether the engine
  // carried them out. Only tasks in flight or about to start can have anything to stop or redirect.
  const requests = {};
  for (const i of issues.filter((t) => t.kind === 'task' && ['in-progress', 'in-review', 'ready'].includes(t.state))) {
    const list = comments.get(i.number) ?? [];
    runs[i.number] = readMarkers(list, 'run');
    // `ready` is included for the release count: a task released three times must stop being restarted.
    releases[i.number] = attemptsOf(list);
    waits[i.number] = readMarkers(list, 'wait');
    requests[i.number] = readRequests(list);
    // A job's reports, the verdicts on them and its reviewers live on its issue, not on a pull request.
    if (i.job) jobs[i.number] = readJob(list);
  }
  // The pull requests tasks in flight were stacked on, where they are no longer open: merged, or closed without it.
  const stackPrsP = started(lookupStackPrs(r, ctx, runs, prs));
  const outdatedP = started(addOutdated(r, ctx, cfg.baseBranch, prs, runs, issues));
  // Questions marked as shown: their `asked` markers say whether the mark is a reservation that was never completed.
  const asks = {};
  for (const i of issues.filter((q) => q.labels.includes('asked'))) asks[i.number] = readMarkers(comments.get(i.number) ?? [], 'asked');

  // Manager rounds (lib/plan.mjs): their record, and the open issues with notes for the manager, each with when its
  // newest note was left.
  const roundRows = forRounds.filter((i) => names(i.labels).includes(ROUNDS_LABEL));
  const rounds = readRounds(markComments(roundRows.flatMap((i) => i.comments ?? []), people));
  const managerNotes = forRounds
    .filter((i) => names(i.labels).includes('attention'))
    .map((i) => ({ number: i.number, at: readMarkers(markComments(i.comments, people), 'flag').at(-1)?.at ?? null }));

  // The owner's newest answers, for when a manager round may start.
  const answers = readAnswers(extra);

  const playbook = pickPlaybook(issues);
  // The numbers the crew hands out (lib/counters.mjs). null: the project has no counters issue.
  const countersIssue = pickCounters(issues);
  const counters = countersIssue ? parseCounters(countersIssue.body) : null;
  const { chores, problems } = choresRead;
  const choresState = { chores, problems, filed: [...choreTasks(chores, issues.filter((i) => i.kind === 'task'), true), ...(await closedRunsP)] };
  const stackPrs = await stackPrsP;
  await outdatedP;
  return { repo: ctx.slug, now: new Date().toISOString(), issues, strangers, prs, deps, runs, releases, waits, requests, asks, jobs, base: await baseP, playbook, counters, afterMerge, rounds, notes: managerNotes, answers, stackPrs, ...localPart(ctx.slug), chores: choresState };
}

/**
 * What the snapshot holds from this machine, not from GitHub: read anew every time, also for a kept snapshot. Limits
 * set on the spot, a pause and the starts counted for the daily cap belong to this machine; so do its limit on agents
 * across all projects, what the other projects' engines last counted, and the order of the cards on the board as the
 * last sync saved it (ready tasks start in it, lib/plan.mjs; null without one).
 */
const localPart = (slug) => ({ machine: { ...machineRecord(slug), ...machineLoad() }, order: boardOrderOf(slug) });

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
 * with the open tasks it closes, the playbook and the counters. Shaped as a snapshot, with only those in it, and
 * `partial: true`. Issues that are not open, and a pull request that is not, are left out, as the whole board would.
 */
export async function fetchAround(ctx, cfg, { issues: numbers = [], pr = null, ...io } = {}) {
  const r = reader(io);
  const issueFields = `${ISSUE_FIELDS} body state`;
  const prP = pr == null ? null : started(readPrs(r, ctx, ['pr', 'view', String(pr), ...ctx.R], `${PR_FIELDS},state`, cfg));
  const bookP = started(listIssues(r, ctx, 'PlaybookAndCounters', { book: { labels: ['playbook', COUNTERS_LABEL], fields: `${ISSUE_FIELDS} body` } }).then((l) => l.book));
  const tasksP = started(byNumber(r, ctx, new Map(numbers.map((n) => [n, issueFields]))));
  const raw = prP ? await prP : null;
  const openPr = raw?.state === 'OPEN' ? raw : null;
  const rows = await tasksP;
  if (openPr) {
    const linked = [...(openPr.closingIssuesReferences ?? []).map((i) => i.number), branchNumber(cfg, openPr.headRefName)].filter((n) => n != null && !rows.has(n));
    for (const [n, row] of await byNumber(r, ctx, new Map(linked.map((m) => [m, issueFields])))) rows.set(n, row);
  }
  const people = peopleOf(ctx.slug);
  await people.learn(r, [...workAuthors([...rows.values()]), ...commentersOf(openPr?.comments)]);
  const { issues, strangers } = ownIssues([...rows.values()].filter((i) => i.state === 'OPEN'), ctx.slug, people);
  const book = (await bookP).map((i) => normaliseIssue(i, ctx.slug));
  const taskNumbers = new Set(issues.filter((i) => i.kind === 'task').map((i) => i.number));
  const countersIssue = pickCounters(book);
  return {
    repo: ctx.slug,
    now: new Date().toISOString(),
    partial: true,
    issues,
    strangers,
    prs: openPr ? [normalisePr({ ...openPr, comments: markComments(openPr.comments, people) }, cfg, taskNumbers, projectApp(ctx.slug)?.slug)] : [],
    deps: {},
    runs: {},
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

/** The project's open tasks with their bodies, newest first; one written by someone without write access is none. */
export async function openTasks(ctx, io = {}) {
  const r = reader(io);
  const { tasks } = await listIssues(r, ctx, 'OpenTasks', { tasks: { labels: ['task'], fields: `${ISSUE_FIELDS} body` } });
  const people = peopleOf(ctx.slug);
  await people.learn(r, workAuthors(tasks));
  return ownIssues(tasks, ctx.slug, people).issues;
}

/**
 * The playbook among the open issues: the oldest, as `ensurePlaybook` picks it. With two open, the rules agents
 * read must be the ones `crew playbook --set-file` edits; the listing's own order (newest first) is not that.
 */
export const pickPlaybook = (issues) =>
  issues.filter((i) => i.kind === 'playbook').reduce((oldest, i) => (oldest && oldest.number < i.number ? oldest : i), null);

export const currentBranch = (cwd) => git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });

/** An issue's comments, with whether each author may write. */
export const issueComments = (ctx, number) => markedLists(ctx.slug, [ghJson(['issue', 'view', String(number), ...ctx.R, '--json', 'comments']).comments ?? []])[0];

export function comment(ctx, kind, number, body, run = gh) {
  run([kind, 'comment', String(number), ...ctx.R, '--body-file', '-'], { input: body });
}

/** Gives a task exactly one state label (or none, for `draft`). `run` is `gh`, or a stand-in for tests. */
export function setState(ctx, number, state, run = gh) {
  const remove = STATE_LABELS.filter((s) => s !== state);
  const args = ['issue', 'edit', String(number), ...ctx.R, '--remove-label', remove.join(',')];
  if (state !== 'draft') args.push('--add-label', state);
  run(args);
}
