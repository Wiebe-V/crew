// Putting crew on a repository: labels, the config file, the pointer in AGENTS.md, the playbook, the merge rule.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CrewError, gh, ghApi, ghJson, git, sh } from './sh.mjs';
import { DEFAULT_CONFIG, LABELS, REVIEW_CONTEXT } from './model.mjs';
import { HOMEPAGE } from './briefs.mjs';
import { machineDefaults } from './state.mjs';

export const RULESET_NAME = 'crew: reviewed merges';
const POINTER_START = '<!-- crew:start -->';
const POINTER_END = '<!-- crew:end -->';

export function pointerBlock() {
  return `${POINTER_START}
## Crew

This repository is run by **crew**${HOMEPAGE ? ` (${HOMEPAGE})` : ''}: GitHub issues are the tasks, an engine hands them to workers, and a reviewer must pass every pull request before it merges.

- If you were started with a brief that names your role (worker, reviewer, engine), follow that brief.
- Otherwise you are talking to the owner. What they say first decides what you are:
  - **They want something made, changed or fixed here: you build it yourself, with them, in this chat.** Run \`crew role builder\` first and read all of it. Do not file it as a task for somebody else, unless they ask for that ("put it on the list").
  - **Anything else** (how things are going, what comes next, an answer to a question, work for the list): you are the **manager**. Before you answer, run \`crew role manager\` and read all of it, then run \`crew board\`.
- If the \`crew\` command is not found, crew is not installed on this machine. Say so; do not improvise its job.
${POINTER_END}`;
}

/**
 * The document with the current pointer block in it. Git for Windows often checks files out with CRLF while the
 * block is written with LF, so the work is done on LF text: a document that differs only in line endings comes
 * back as it was, byte for byte, and one that must change keeps CRLF if it had it.
 */
export function withPointer(existing) {
  const block = pointerBlock();
  if (existing == null) return `# AGENTS.md\n\n${block}\n`;
  const text = existing.replace(/\r\n/g, '\n');
  const start = text.indexOf(POINTER_START);
  const end = text.indexOf(POINTER_END);
  const after = start >= 0 && end > start ? text.slice(0, start) + block + text.slice(end + POINTER_END.length) : `${text.trimEnd()}\n\n${block}\n`;
  if (after === text) return existing;
  return existing.includes('\r\n') ? after.replace(/\n/g, '\r\n') : after;
}

export function ensureLabels(ctx) {
  for (const [name, color, description] of LABELS) {
    gh(['label', 'create', name, ...ctx.R, '--color', color, '--description', description, '--force']);
  }
}

/** Commits must not carry a personal address. Give the repository its own identity if it has none. */
export function ensureIdentity(cwd, me = null) {
  if (sh('git', ['config', '--local', 'user.email'], { cwd, allowFail: true }).out.trim()) return;
  me ??= ghJson(['api', 'user']);
  git(['config', '--local', 'user.email', `${me.id}+${me.login}@users.noreply.github.com`], { cwd });
  if (!sh('git', ['config', 'user.name'], { cwd, allowFail: true }).out.trim()) git(['config', '--local', 'user.name', me.name || me.login], { cwd });
}

/** Proposes check commands from what the project already has. The manager corrects them if they are wrong. */
export function detectChecks(dir) {
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) return [];
  let scripts = {};
  try {
    scripts = JSON.parse(readFileSync(pkgPath, 'utf8')).scripts ?? {};
  } catch {
    return [];
  }
  const has = (f) => existsSync(join(dir, f));
  const runner = has('bun.lock') || has('bun.lockb') ? 'bun run' : has('pnpm-lock.yaml') ? 'pnpm run' : has('yarn.lock') ? 'yarn' : 'npm run';
  return ['lint', 'typecheck', 'test', 'build'].filter((s) => scripts[s]).map((s) => `${runner} ${s}`);
}

/** Writes the files crew needs into a checkout. Returns the paths it changed. */
export function writeProjectFiles(dir, baseBranch) {
  const changed = [];
  const cfgPath = join(dir, '.crew', 'config.json');
  if (!existsSync(cfgPath)) {
    mkdirSync(dirname(cfgPath), { recursive: true });
    // Models stay unset in the file: provider names belong to a machine, not to a repository. loadConfig fills them
    // in from this machine's defaults whenever the project has not chosen. `machine` holds settings for the whole
    // machine, such as its limit on agents across projects, and is no project's config.
    const { models: _machineModels, projectsDir: _projectsDir, machine: _machineOnly, ...mine } = machineDefaults();
    const { models, ...rest } = { ...DEFAULT_CONFIG, ...mine };
    writeFileSync(cfgPath, `${JSON.stringify({ ...rest, baseBranch, checks: detectChecks(dir), models }, null, 2)}\n`);
    changed.push('.crew/config.json');
  }
  const agentsPath = join(dir, 'AGENTS.md');
  const before = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf8') : null;
  const after = withPointer(before);
  if (after !== before) {
    writeFileSync(agentsPath, after);
    changed.push('AGENTS.md');
  }
  // Claude Code reads CLAUDE.md, not AGENTS.md. Point one at the other unless the project already has its own.
  const claudePath = join(dir, 'CLAUDE.md');
  if (!existsSync(claudePath)) {
    writeFileSync(claudePath, '@AGENTS.md\n');
    changed.push('CLAUDE.md');
  }
  return changed;
}

const PLAYBOOK = `Standing rules for the crew on this repository. \`crew playbook\` prints this; agents get the sections that concern them in their brief.

Keep it short and current. A rule that no longer holds is removed, not left beside its replacement. This is not a log: what happened is in the issues and pull requests.

## Everyone

## Workers

## Reviewers

## Engine

## After a merge

## Manager
`;

/**
 * The open playbook issues among rows from the REST issues endpoint, oldest first. That endpoint also returns pull
 * requests (they are issues to GitHub), and a pull request is never the playbook.
 */
export const playbookNumbers = (rows) =>
  (rows ?? [])
    .filter((r) => !r.pull_request && r.state === 'open' && (r.labels ?? []).some((l) => (typeof l === 'string' ? l : l.name) === 'playbook'))
    .map((r) => r.number)
    .sort((a, b) => a - b);

/** Every open playbook, oldest first. */
export const openPlaybooks = (ctx) =>
  playbookNumbers(ghJson(['api', `repos/${ctx.slug}/issues?labels=playbook&state=open&sort=created&direction=asc&per_page=100`]));

export const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Calls `check` until it returns true or `timeoutMs` has passed. Returns whether it did. */
export function waitUntil(check, { timeoutMs, stepMs = 1000, sleep = pause, now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    if (check()) return true;
    if (now() >= deadline) return false;
    sleep(stepMs);
  }
}

export function ensurePlaybook(ctx) {
  const found = openPlaybooks(ctx);
  // More than one can exist from before this read was reliable. The oldest is the one agents have been reading.
  if (found.length) return { number: found[0], created: false };
  const url = gh(['issue', 'create', ...ctx.R, '--title', 'Crew playbook', '--label', 'playbook', '--body-file', '-'], { input: PLAYBOOK }).trim();
  const number = Number(url.split('/').pop());
  // Every way of listing issues, the REST endpoint included, lags a new issue by a few seconds (up to about eight
  // when tried). A command run right after this one would find no playbook and create a second. So this one returns
  // only once the listing shows the new playbook; once it shows, it stays.
  waitUntil(() => openPlaybooks(ctx).includes(number), { timeoutMs: 30_000 });
  return { number, created: true };
}

const FILES_BRIEF = `## Goal

The files crew keeps in this repository match the version of crew installed on the machine that runs it. \`crew init\` made this change; it is reviewed like any other.

## Acceptance criteria

- [ ] The pull request changes nothing except \`.crew/config.json\`, \`CLAUDE.md\`, and the part of \`AGENTS.md\` between the \`crew:start\` and \`crew:end\` markers.
- [ ] \`.crew/config.json\`, if it changed, is valid JSON and no key other than the ones it added was touched.
`;

const branchRules = (ctx, branch) => ghJson(['api', `repos/${ctx.slug}/rules/branches/${branch}`]) ?? [];

/**
 * Lands crew's files on the base branch without touching the owner's checkout: the work happens in a throwaway
 * worktree. Pushes straight to the base branch where that is allowed, and through a pull request where it is not.
 */
export function commitProjectFiles(ctx, baseBranch) {
  git(['fetch', 'origin', baseBranch], { cwd: ctx.root });
  ensureIdentity(ctx.root);
  const dir = mkdtempSync(join(tmpdir(), 'crew-init-'));
  const branch = `crew/init-${Date.now().toString(36)}`;
  git(['worktree', 'add', '-q', '-b', branch, dir, `origin/${baseBranch}`], { cwd: ctx.root });
  try {
    const changed = writeProjectFiles(dir, baseBranch);
    if (!changed.length) return { changed, how: 'nothing to do' };
    git(['add', '--', ...changed], { cwd: dir });
    // Git may see no change where the files did (line-ending normalisation, say); committing nothing would fail.
    if (sh('git', ['diff', '--cached', '--quiet'], { cwd: dir, allowFail: true }).code === 0) return { changed: [], how: 'nothing to do' };
    git(['commit', '-q', '-m', 'chore: set up crew'], { cwd: dir });
    const rules = branchRules(ctx, baseBranch);
    if (!rules.some((r) => r.type === 'pull_request' || r.type === 'required_status_checks')) {
      git(['push', '-q', 'origin', `HEAD:${baseBranch}`], { cwd: dir });
      return { changed, how: `pushed to ${baseBranch}` };
    }
    // Where crew's own gate is on, nothing merges without a review, crew's files included. So the change goes on
    // the board as a task that is already in review, and the engine has it reviewed and merged like any other.
    const gated = rules.some((r) => r.type === 'required_status_checks' && (r.parameters?.required_status_checks ?? []).some((c) => c.context === REVIEW_CONTEXT));
    let head = branch;
    let body = 'Adds the crew configuration (`.crew/config.json`) and the pointer in `AGENTS.md` that tells agents how this repository is run.';
    if (gated) {
      const issue = gh(['issue', 'create', ...ctx.R, '--title', "Update crew's files in this repository", '--label', 'task,in-review', '--body-file', '-'], { input: FILES_BRIEF }).trim().split('/').pop();
      const prefix = JSON.parse(readFileSync(join(dir, '.crew', 'config.json'), 'utf8')).branchPrefix ?? DEFAULT_CONFIG.branchPrefix;
      head = `${prefix}${issue}-crew-files`;
      body += `\n\nCloses #${issue}\n`;
    }
    git(['push', '-q', 'origin', `HEAD:refs/heads/${head}`], { cwd: dir });
    const url = gh(['pr', 'create', ...ctx.R, '--base', baseBranch, '--head', head, '--title', 'chore: set up crew', '--body-file', '-'], { input: body }).trim();
    return { changed, how: gated ? "pull request, waiting for the crew's own review" : 'pull request', pr: url };
  } finally {
    // Never `git worktree remove --force`: on Windows it has followed junctions out of a worktree. This folder holds
    // only files git checked out and the few written above, so a plain remove, then deleting what is left, is safe.
    sh('git', ['worktree', 'remove', dir], { cwd: ctx.root, allowFail: true });
    rmSync(dir, { recursive: true, force: true });
    sh('git', ['worktree', 'prune'], { cwd: ctx.root, allowFail: true });
    sh('git', ['branch', '-D', branch], { cwd: ctx.root, allowFail: true });
  }
}

const crewRuleset = (ctx) => (ghJson(['api', `repos/${ctx.slug}/rulesets`]) ?? []).find((r) => r.name === RULESET_NAME) ?? null;

/** The id of the App a ruleset wants the review status from, or null when it takes it from anyone. */
export const reviewAppIn = (ruleset) =>
  (ruleset?.rules ?? []).flatMap((r) => (r.type === 'required_status_checks' ? (r.parameters?.required_status_checks ?? []) : [])).find((c) => c.context === REVIEW_CONTEXT)?.integration_id ?? null;

/** `reviewAppIn` for the project's own ruleset, as it is on GitHub now. The list of rulesets leaves out their rules. */
export function requiredReviewApp(ctx, ruleset = crewRuleset(ctx)) {
  return ruleset ? reviewAppIn(ghJson(['api', `repos/${ctx.slug}/rulesets/${ruleset.id}`])) : null;
}

/** The required checks of crew's ruleset. `appId`: only a review status set by that GitHub App counts; null: anyone's. */
export const requiredStatuses = (cfg, appId = null) => [{ context: REVIEW_CONTEXT, ...(appId ? { integration_id: appId } : {}) }, ...cfg.requiredChecks.map((context) => ({ context }))];

/**
 * The rule that makes the reviewer a real gate: GitHub refuses to merge into the default branch unless the head
 * commit carries a passing crew/review status. Separate from any ruleset the project already has. `appId` is the App
 * that status must come from, or null for anyone who can write; left out, the rule stays as it is on that point, so
 * that running this again for another reason never weakens it.
 */
export function protect(ctx, cfg, { appId } = {}) {
  const existing = crewRuleset(ctx);
  const from = appId === undefined ? requiredReviewApp(ctx, existing) : appId;
  const body = {
    name: RULESET_NAME,
    target: 'branch',
    enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    bypass_actors: [],
    rules: [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      {
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: false,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: false,
        },
      },
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: requiredStatuses(cfg, from),
        },
      },
    ],
  };
  const saved = existing ? ghApi('PUT', `repos/${ctx.slug}/rulesets/${existing.id}`, body) : ghApi('POST', `repos/${ctx.slug}/rulesets`, body);
  return { id: saved.id, updated: Boolean(existing), reviewStatusFrom: from ? `GitHub App ${from}` : 'anyone with write access' };
}

export const isProtected = (ctx) => (ghJson(['api', `repos/${ctx.slug}/rulesets`]) ?? []).some((r) => r.name === RULESET_NAME && r.enforcement === 'active');

/** Creates a brand-new private repository with crew already on it. */
export function createProject(name, { dir, description }) {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new CrewError(`"${name}" is not a usable repository name (letters, digits, dot, dash, underscore).`);
  // Where the owner keeps projects on this machine (`projectsDir` in the machine defaults), else the current folder.
  const target = dir ?? join(machineDefaults().projectsDir ?? process.cwd(), name);
  if (existsSync(target) && readdirSync(target).length) throw new CrewError(`${target} already exists and is not empty.`);
  // Before anything is made: where `gh` cannot be used, the same command must work once it can.
  const me = ghJson(['api', 'user']);
  mkdirSync(target, { recursive: true });
  git(['init', '-q', '-b', 'main'], { cwd: target });
  ensureIdentity(target, me);
  writeFileSync(join(target, 'README.md'), `# ${name}\n${description ? `\n${description}\n` : ''}`);
  writeFileSync(join(target, '.gitignore'), 'node_modules/\ndist/\n.env\n.env.*\n!.env.example\n');
  writeProjectFiles(target, 'main');
  git(['add', '-A'], { cwd: target });
  git(['commit', '-q', '-m', 'chore: start the project with crew'], { cwd: target });
  const args = ['repo', 'create', name, '--private', '--source', target, '--remote', 'origin', '--push'];
  if (description) args.push('--description', description);
  gh(args);
  return target.replace(/\\/g, '/');
}
