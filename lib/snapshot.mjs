// Reads the state of a project's board from GitHub into one plain object. Nothing is cached: the board is the truth.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CrewError, gh, ghJson, git, sh } from './sh.mjs';
import { AFTER_MERGE_BASELINE, AFTER_MERGE_BROKEN, AFTER_MERGE_CONTEXT, AFTER_MERGE_RUNNING, DEFAULT_CONFIG, REVIEW_CONTEXT, STATE_LABELS, afterMergeNote, afterMergeEvery, afterMergeResult, afterMergeStatus, attemptsOf, closedInBody, isOutside, parseFields, readJob, readMarkers, readRequests, sections, splitRef } from './model.mjs';
import { machineDefaults, machineLoad, machineProject, machineRecord, readState, writeState } from './state.mjs';
import { savedOrder } from './project.mjs';
import { CHORES_FILE, readChores } from './chores.mjs';
import { keyOf } from './import.mjs';
import { COUNTERS_LABEL, parseCounters, pickCounters } from './counters.mjs';

/** Finds the repository: `--repo owner/name`, or the origin remote of the folder the command runs in. */
export function repoContext(flags = {}) {
  const top = sh('git', ['rev-parse', '--show-toplevel'], { allowFail: true });
  const root = top.code === 0 ? top.out.trim() : null;
  let slug = typeof flags.repo === 'string' ? flags.repo : null;
  if (!slug) {
    if (!root) throw new CrewError('Not inside a git repository. Run this from the project folder, or pass --repo owner/name.');
    const url = sh('git', ['remote', 'get-url', 'origin'], { cwd: root, allowFail: true }).out.trim();
    const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url);
    if (!m) throw new CrewError(`This folder's origin remote ("${url || 'none'}") is not a GitHub repository.`);
    slug = `${m[1]}/${m[2]}`;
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
export function fetchBranchFile(slug, path, branch = null) {
  const [owner, name] = slug.split('/');
  const target = 'name target { ... on Commit { oid file(path: $path) { object { ... on Blob { text } } } } }';
  const vars = ['-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `path=${path}`];
  const query = branch
    ? `query($owner: String!, $name: String!, $path: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { ${target} } } }`
    : `query($owner: String!, $name: String!, $path: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { ${target} } } }`;
  const data = ghJson(['api', 'graphql', '-f', `query=${query}`, ...vars, ...(branch ? ['-f', `ref=refs/heads/${branch}`] : [])]);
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
export function readConfigSource(ctx, { fresh = false, now = Date.now(), fetch = fetchBranchFile, readLocal = localFile, record = readState, save = writeState, warn = stderrLine } = {}) {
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
      const got = fetchBaseConfig(ctx.slug, fetch);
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
  const { deps, area, together, takes, badTakes } = parseFields(raw.body, slug);
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    labels,
    kind,
    state: kind === 'task' ? (STATE_LABELS.find((s) => labels.includes(s)) ?? 'draft') : null,
    // A task that ends in a reviewed report instead of a pull request (`crew task --job`).
    job: kind === 'task' && labels.includes('job'),
    deps,
    area,
    together: together.filter((n) => n !== raw.number),
    takes,
    badTakes,
    priority: labels.includes('priority'),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    body: raw.body ?? '',
  };
}

function normaliseChecks(rollup = []) {
  const checks = [];
  let review = null;
  for (const c of rollup ?? []) {
    if (c.__typename === 'StatusContext') {
      if (c.context === REVIEW_CONTEXT) review = { state: c.state, at: c.startedAt ?? null };
      else checks.push({ name: c.context, state: c.state === 'SUCCESS' ? 'green' : c.state === 'PENDING' || c.state === 'EXPECTED' ? 'pending' : 'failed' });
    } else {
      const done = c.status === 'COMPLETED';
      const ok = ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion);
      checks.push({ name: c.name, state: !done ? 'pending' : ok ? 'green' : 'failed' });
    }
  }
  return { checks, review };
}

/**
 * A pull request as the planner sees it. `issues` holds every open task it closes, as GitHub links them; `issue` is
 * the first, the task its run markers and review rounds belong to. That is the task its branch is named after when it
 * is one of them (a worker's branch always is), else the first its description names. The rest follow in the order
 * the description names them. Without a closing reference, the task is the one its branch is named after.
 */
export function normalisePr(raw, cfg, taskNumbers) {
  const { checks, review } = normaliseChecks(raw.statusCheckRollup);
  // Which tasks it closes is GitHub's word: the description may quote the syntax, in code or in passing. The
  // description only orders them, since GitHub's list is not in the order written.
  const linked = (raw.closingIssuesReferences ?? []).map((i) => i.number).filter((n) => taskNumbers.has(n));
  const written = closedInBody(raw.body).filter((n) => linked.includes(n));
  const prefix = cfg.branchPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fromBranch = new RegExp(`^${prefix}(\\d+)(?:-|$)`).exec(raw.headRefName ?? '');
  const branchTask = fromBranch && taskNumbers.has(Number(fromBranch[1])) ? Number(fromBranch[1]) : null;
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
    review,
    reviewRuns: readMarkers(raw.comments, 'run').filter((r) => r.role === 'reviewer'),
    verdicts: readMarkers(raw.comments, 'verdict'),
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
 * The tasks that carry the key of one of these chores, open or closed: `{ key, number, open, createdAt }`. Read only
 * for a project that has chores. Only labelled tasks count: anyone can open an issue on a public repository and put a
 * key in it, but only the project's own people can label one a task.
 */
function choreTasks(ctx, chores, openIssues) {
  if (!chores.length) return [];
  const keys = new Set(chores.map((c) => c.key));
  const closed = ghJson(['issue', 'list', ...ctx.R, '--state', 'closed', '--label', 'task', '--limit', '1000', '--json', 'number,body,createdAt']);
  const rows = [...openIssues.filter((i) => i.kind === 'task').map((i) => ({ ...i, open: true })), ...closed.map((i) => ({ ...i, open: false }))];
  return rows.map((i) => ({ key: keyOf(i.body), number: i.number, open: i.open, createdAt: i.createdAt })).filter((f) => keys.has(f.key));
}

/** What a lookup found: a merged or closed pull request counts as closed, like an issue. */
const found = (hit) => ({ state: hit.state === 'OPEN' ? 'OPEN' : 'CLOSED', title: hit.title, kind: hit.__typename === 'Issue' ? 'issue' : 'pr' });

/** State of issues that are not open (closed, or never existed), looked up in one request. */
function lookupClosed(ctx, numbers) {
  const out = {};
  if (!numbers.length) return out;
  const [owner, name] = ctx.slug.split('/');
  const fields = numbers
    .map((n) => `i${n}: issueOrPullRequest(number: ${n}) { __typename ... on Issue { state title } ... on PullRequest { state title } }`)
    .join(' ');
  const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
  // A number that does not exist makes gh exit non-zero but still return the rest, so read the output either way.
  const r = sh('gh', ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`], { allowFail: true });
  let data = null;
  try {
    data = JSON.parse(r.out)?.data?.repository ?? null;
  } catch {
    data = null;
  }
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
export function lookupOutside(refs) {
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
  const r = sh('gh', ['api', 'graphql', '-f', `query=query { ${fields} }`], { allowFail: true });
  let data = null;
  try {
    data = JSON.parse(r.out)?.data ?? null;
  } catch {
    data = null;
  }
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
export const commitStatuses = (ctx, ref) => ghJson(['api', `repos/${ctx.slug}/commits/${ref}/statuses?per_page=100`]) ?? [];

/** How many of the newest commits of the default branch are looked at for an earlier after-merge status. */
export const AFTER_MERGE_HISTORY = 30;

/**
 * The newest commits of a branch, newest first, each with whether it carries a `crew/after-merge` status at all
 * (whatever its state), what the newest such status says (`result`, see `afterMergeResult`, and `note`), and the first
 * line of its message. One request.
 */
export function afterMergeHistory(ctx, branch, count = AFTER_MERGE_HISTORY) {
  const [owner, name] = ctx.slug.split('/');
  const query = `query($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) {
    target { ... on Commit { history(first: ${count}) { nodes { oid messageHeadline status { context(name: "${AFTER_MERGE_CONTEXT}") { state description } } } } } } } } }`;
  const data = ghJson(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `ref=refs/heads/${branch}`]);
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
    if (c.result === 'success') return { state: 'ok', sha: c.sha, note: null };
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
 * `line` is whether the branch is broken (`lineState`).
 */
function fetchAfterMerge(ctx, cfg, playbook) {
  if (!afterMergeSteps(playbook)) return null;
  const headStatuses = commitStatuses(ctx, cfg.baseBranch);
  let head = { ...afterMergeStatus(headStatuses), missed: false };
  let history = null;
  // A head whose steps ever judged the code (it passed, or broke, also under a later run that was blocked or is queued
  // again) says itself whether the branch is broken. Any other head needs the history: to find the newest verdict on
  // the code further back, and, for a head without a status, whether it missed its steps. One request.
  let line = head.verdict ? { state: head.verdict.state, sha: head.sha, note: head.verdict.state === AFTER_MERGE_BROKEN ? head.verdict.note : null } : null;
  if (!line) {
    history = afterMergeHistory(ctx, cfg.baseBranch);
    line = lineState(history);
    if (head.state === null) head = { ...head, ...missedOnHead(history) };
  }
  // When the steps last started, for a project that runs them once for a batch of merges (`afterMergeEveryMinutes`),
  // and only while the head's steps may be due: queued, or never queued. One more request at most.
  let lastStart = null;
  if (afterMergeEvery(cfg) > 0 && (head.state === 'queued' || head.state === null)) {
    history ??= afterMergeHistory(ctx, cfg.baseBranch);
    lastStart = lastAfterMergeStart(history, (sha) => (sha === head.sha ? headStatuses : commitStatuses(ctx, sha)));
  }
  // Only the agent's id lives on this machine; whether its steps finished is read from the commit itself.
  const record = readState(ctx.slug).afterMerge ?? null;
  let earlier = null;
  if (record?.sha && record.sha !== head.sha) {
    const then = afterMergeStatus(commitStatuses(ctx, record.sha));
    if (then.state === 'running') earlier = { sha: record.sha, at: then.at, ref: record.ref ?? null };
  }
  const ref = record?.sha && record.sha === head.sha ? (record.ref ?? null) : null;
  return { ...head, ref, earlier, line, lastStart };
}

export function fetchSnapshot(ctx, cfg) {
  const { R } = ctx;
  const issues = ghJson(['issue', 'list', ...R, '--state', 'open', '--limit', '1000', '--json', 'number,title,labels,body,createdAt,updatedAt,url']).map((i) => normaliseIssue(i, ctx.slug));
  const taskNumbers = new Set(issues.filter((i) => i.kind === 'task').map((i) => i.number));
  const prs = ghJson([
    'pr', 'list', ...R, '--state', 'open', '--limit', '200', '--json',
    'number,title,body,url,headRefName,headRefOid,isDraft,isCrossRepository,mergeable,updatedAt,closingIssuesReferences,statusCheckRollup,comments',
  ]).map((p) => normalisePr(p, cfg, taskNumbers));

  // Dependencies: open issues are known already; the rest need a lookup.
  const deps = {};
  for (const i of issues) deps[i.number] = { state: 'OPEN', title: i.title, kind: 'issue' };
  const unknown = [...new Set(issues.flatMap((i) => i.deps))].filter((d) => !isOutside(d) && !deps[d]);
  Object.assign(deps, lookupClosed(ctx, unknown));
  // Issues of other repositories, for tasks only: anyone can open an issue on a public repository, and only the
  // project's own people can label one a task. A stranger's issue must not make crew look things up.
  const outside = [...new Set(issues.filter((i) => i.kind === 'task').flatMap((i) => i.deps))].filter(isOutside);
  Object.assign(deps, lookupOutside(outside));

  // Who is working on what is recorded in comments on the issue. Only tasks in flight need reading.
  const runs = {};
  const releases = {};
  const jobNumbers = new Set(issues.filter((i) => i.job).map((i) => i.number));
  // The manager's requests to stop a task or redirect its worker (`crew cancel`, `crew steer`), and whether the engine
  // carried them out. Only tasks in flight or about to start can have anything to stop or redirect.
  const requests = {};
  // A job's reports, the verdicts on them and its reviewers live on its issue, not on a pull request.
  const jobs = {};
  for (const label of ['in-progress', 'in-review', 'ready']) {
    // `ready` is included for the release count: a task released three times must stop being restarted.
    const rows = ghJson(['issue', 'list', ...R, '--state', 'open', '--label', label, '--limit', '300', '--json', 'number,comments']);
    for (const row of rows) {
      runs[row.number] = readMarkers(row.comments, 'run');
      releases[row.number] = attemptsOf(row.comments);
      requests[row.number] = readRequests(row.comments);
      if (jobNumbers.has(row.number)) jobs[row.number] = readJob(row.comments);
    }
  }

  // Questions marked as shown: their `asked` markers say whether the mark is a reservation that was never completed.
  const asks = {};
  if (issues.some((i) => i.kind === 'question' && i.labels.includes('asked'))) {
    for (const row of ghJson(['issue', 'list', ...R, '--state', 'open', '--label', 'asked', '--limit', '300', '--json', 'number,comments'])) {
      asks[row.number] = readMarkers(row.comments, 'asked');
    }
  }

  const playbook = pickPlaybook(issues);
  // The numbers the crew hands out (lib/counters.mjs). null: the project has no counters issue.
  const countersIssue = pickCounters(issues);
  const counters = countersIssue ? parseCounters(countersIssue.body) : null;
  const afterMerge = fetchAfterMerge(ctx, cfg, playbook);
  // Limits set on the spot, a pause and the starts counted for the daily cap belong to this machine, not to GitHub;
  // so do its limit on agents across all projects and what the other projects' engines last counted.
  const machine = { ...machineRecord(ctx.slug), ...machineLoad() };
  const { chores, problems } = loadChores(ctx);
  const choresState = { chores, problems, filed: choreTasks(ctx, chores, issues) };
  // The order of the cards on the board: ready tasks start in it (lib/plan.mjs). null without one.
  const order = boardOrderOf(ctx.slug);
  return { repo: ctx.slug, now: new Date().toISOString(), issues, prs, deps, runs, releases, requests, asks, jobs, playbook, counters, afterMerge, machine, chores: choresState, order };
}

/**
 * The playbook among the open issues: the oldest, as `ensurePlaybook` picks it. With two open, the rules agents
 * read must be the ones `crew playbook --set-file` edits; the listing's own order (newest first) is not that.
 */
export const pickPlaybook = (issues) =>
  issues.filter((i) => i.kind === 'playbook').reduce((oldest, i) => (oldest && oldest.number < i.number ? oldest : i), null);

export const currentBranch = (cwd) => git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });

export const issueComments = (ctx, number) => ghJson(['issue', 'view', String(number), ...ctx.R, '--json', 'comments']).comments ?? [];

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
