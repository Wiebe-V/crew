// Trying a version of crew before a machine runs it. The version's own command is run against a sandbox project, the
// way an engine, a worker and a reviewer would run it, with no agent behind any of it: it plans, prints every kind of
// brief, starts a task, hands in a pull request and reviews it. The crew that runs the trial is the one in use; the
// version being tried only ever runs as a command of its own, with a throwaway folder in place of `~/.crew`, so what
// it does wrong stays there and on the sandbox.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTree } from './cleanup.mjs';
import { CrewError, gh, ghJson, git, spawnAsync } from './sh.mjs';
import { HOME, machineApp, machineDefaults, machineWorkerKeys, workerKeyFile } from './state.mjs';

/** Every issue and pull request a trial makes starts with this, so one that was cut off can be tidied up later. */
export const TRIAL_TITLE = 'Trial of a crew version';

/** How long one command of the tried version may take. A healthy one takes seconds. */
const COMMAND_LIMIT_MS = 180_000;

/** GitHub's listings lag a change by some seconds, so what `crew next` should say is asked again before it counts as wrong. */
const TRIES = 8;
const BETWEEN_TRIES_MS = 4000;

const TASK = `## Goal

Nothing: this task is filed by \`crew upgrade\` to try a version of crew, and closed again by it. No agent works on it.

## Acceptance criteria

- [ ] The trial ends.
`;
const JOB = `${TASK}
## What must not happen

Anything outside this repository changes.
`;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs the trial. What touches the world is passed in, so its judgement can be tested without GitHub:
 *   crew(args, { input, cwd })   the tried version's command: `{ code, out, err }`
 *   makeWork(issue)              commits something on the task's branch in a checkout of the sandbox; returns its folder
 *   tidy(numbers)                closes what the trial made: these issues, and anything open that carries TRIAL_TITLE
 *   folder                       where the tried version is: its briefs must name its own command
 *   workerKey                    whether the sandbox's workers have a GitHub key of their own: what they run is then tried with it
 *
 * Returns `{ ok, steps, failed, tidied }`: `steps` are those that passed, each with its seconds; `failed` is
 * `{ step, why }` for the first that did not, or null.
 */
export async function runTrial({ tag, folder, crew, makeWork, tidy, workerKey = false, sleep = wait, now = Date.now }) {
  const steps = [];
  const failures = [];
  const made = [];

  const step = async (name, fn) => {
    const from = now();
    try {
      const value = await fn();
      steps.push({ step: name, seconds: Math.round((now() - from) / 100) / 10 });
      return value;
    } catch (e) {
      failures.push({ step: name, why: e.message });
      throw e;
    }
  };
  const run = async (args, opts = {}) => {
    const r = await crew(args, opts);
    if (r.code !== 0) throw new Error(`\`crew ${args.slice(0, 3).join(' ')}\` ${r.timedOut ? 'did not end in time' : `ended with ${r.code}`}: ${(r.err || r.out || 'it printed nothing').trim().split(/\r?\n/).slice(0, 12).join('\n')}`);
    return r.out;
  };
  const json = async (args, opts) => {
    const out = await run(args, opts);
    try {
      return JSON.parse(out);
    } catch {
      throw new Error(`\`crew ${args[0]}\` did not print JSON: ${out.trim().slice(0, 200)}`);
    }
  };
  /** The plan's actions, once it holds what `want` says; `never` are actions it may not hold then. */
  const planned = async (want, never = null) => {
    let actions;
    for (let i = 0; i < TRIES; i += 1) {
      if (i) await sleep(BETWEEN_TRIES_MS);
      ({ actions } = await json(['next']));
      if (!Array.isArray(actions)) throw new Error('`crew next` printed no list of actions.');
      if (actions.some(want.is) && !(never && actions.some(never.is))) return;
    }
    const has = actions.map((a) => [a.do, a.pr ?? a.issue].filter((x) => x != null).join(' ')).join(', ') || 'nothing';
    throw new Error(actions.some(want.is) ? `\`crew next\` still plans to ${never.text}.` : `\`crew next\` does not plan to ${want.text}. It plans: ${has}.`);
  };
  /** A brief must be about what was asked and say how to end; its start message must name this version's own command. */
  const brief = async (form, holds) => {
    const [text, message] = await Promise.all([run(['brief', ...form]), run(['brief', ...form, '--start'])]);
    for (const part of holds) if (!text.includes(part)) throw new Error(`The brief \`${form.join(' ')}\` does not contain "${part}".`);
    if (!message.includes(`node "${folder}/bin/crew.mjs" brief ${form[0]}`)) throw new Error(`The start message of \`${form.join(' ')}\` does not name the command that prints its brief.`);
  };
  const file = async (args, input) => {
    const { issue, question } = await json([...args, '--body-file', '-'], { input });
    const n = issue ?? question;
    if (!Number.isInteger(n)) throw new Error(`\`crew ${args[0]}\` did not say which issue it filed.`);
    made.push(n);
    return n;
  };
  const title = (what) => `${TRIAL_TITLE}, ${tag}: ${what}`;
  const asWorker = workerKey ? ['as-worker'] : [];

  // The engine's way with a task, from ready to approved.
  const task = async () => {
    const n = await step('file a task', () => file(['task', '--title', title('a task'), '--ready', '--priority'], TASK));
    const starts = { is: (a) => a.do === 'start' && a.issue === n, text: `start task #${n}, which is ready` };
    await step('plan its start', () => planned(starts));
    await step('start it', async () => {
      await json(['claim', String(n)]);
      await brief(['worker', String(n)], [`#${n}`, 'RESULT: pr=']);
      await json(['claim', String(n), '--ref', `trial-${n}`, '--thread', `trial-${n}`]);
    });
    const pr = await step('hand it in', async () => {
      const cwd = await makeWork(n);
      const { pr: url } = await json([...asWorker, 'submit', String(n), '--title', title('its pull request'), '--body-file', '-'], { input: 'Made by a trial, which closes it again.\n', cwd });
      const number = Number(String(url).split('/').pop());
      if (!Number.isInteger(number)) throw new Error('`crew submit` did not say which pull request it opened.');
      made.push(number);
      return number;
    });
    await step('plan its review', () => planned({ is: (a) => a.do === 'review' && a.pr === pr, text: `review pull request #${pr}` }, { ...starts, text: `start task #${n}, which is in review` }));
    await step('review it', async () => {
      const { sha } = await json(['review-start', String(pr)]);
      await Promise.all([
        brief(['reviewer', String(pr)], [`#${pr}`, `#${n}`, 'RESULT: approved']),
        brief(['rework', String(pr)], [`#${pr}`, 'RESULT: pr=']),
      ]);
      await json(['review-start', String(pr), '--ref', `trial-${pr}`, '--thread', `trial-${pr}`]);
      await json(['verdict', String(pr), '--sha', String(sha), '--approve', '--body-file', '-'], { input: 'Approved by a trial of a crew version, on the sandbox. Nobody read it, and it does not merge.\n' });
    });
    await step('plan its merge', () => planned({ is: (a) => a.do === 'merge' && a.pr === pr, text: `merge pull request #${pr}, which was approved` }));
    // Not its head commit, so nothing is asked of GitHub.
    await step('refuse to update another commit', async () => {
      const { updated } = await json(['update-branch', String(pr), '--sha', '0'.repeat(40)]);
      if (updated !== false) throw new Error(`\`crew update-branch ${pr}\` did not refuse a commit that is not the head.`);
    });
    await step('have it wait', async () => {
      await json(['claim', String(n), '--rework', '--reason', 'checks', '--ref', `trial-${n}`, '--thread', `trial-${n}`]);
      const { state } = await json([...asWorker, 'wait', String(n), '--reason', 'A trial: it waits for nothing.']);
      if (state !== 'blocked') throw new Error(`\`crew wait ${n}\` did not give the place of its worker back.`);
    });
    await step('give it back', async () => {
      const { released } = await json(['release', String(n), '--reason', 'The trial ends.']);
      if (released !== n) throw new Error(`\`crew release ${n}\` did not give the task back.`);
    });
    await step('give it up', async () => {
      const { state } = await json(['escalate', String(n), '--reason', 'A trial: nobody tried it.']);
      if (state !== 'blocked') throw new Error(`\`crew escalate ${n}\` did not block the task.`);
    });
  };

  // A job has briefs of its own, and its report is reviewed on its issue.
  const job = async () => {
    const n = await step('file a job', () => file(['task', '--job', '--title', title('a job')], JOB));
    await step('briefs of a job', async () => {
      await json(['claim', String(n)]);
      await brief(['worker', String(n)], [`#${n}`, 'RESULT: report=done']);
      await json([...asWorker, 'report', String(n), '--result', 'done', '--body-file', '-'], { input: 'A trial: nothing was done.\n' });
      await brief(['reviewer', '--job', String(n)], [`#${n}`, 'RESULT: approved']);
      await json(['verdict', '--job', String(n), '--reject', '--body-file', '-'], { input: '1. A trial: nothing to change.\n' });
      await brief(['rework', '--job', String(n)], [`#${n}`, 'RESULT: report=done']);
    });
  };

  const question = async () => {
    const n = await step('ask a question', () => file(['ask', '--title', title('a question')], 'A trial of a crew version asks this. Nobody has to answer.\n'));
    await step('brief of the owner\'s questions', async () => {
      for (let i = 1; ; i += 1) {
        try {
          return await brief(['inbox'], [`#${n}`]);
        } catch (e) {
          if (i >= TRIES) throw e;
          await sleep(BETWEEN_TRIES_MS);
        }
      }
    });
  };

  // A question crew may decide by itself. The sandbox need not have that switched on, so the trial leaves it to the owner.
  const undoable = async () => {
    const n = await step('ask a question that can be undone', () => file(['ask', '--here', '--undo', 'Change the word back.', '--title', title('which word')], '## Recommended\n\nOption 1. A trial of a crew version asks this. Nobody has to answer.\n'));
    await step('brief to decide it', async () => {
      for (let i = 1; ; i += 1) {
        try {
          return await brief(['decide', String(n)], [`#${n}`, 'crew decide']);
        } catch (e) {
          if (i >= TRIES) throw e;
          await sleep(BETWEEN_TRIES_MS);
        }
      }
    });
    await step('leave it to the owner', async () => {
      const { left } = await json(['decide', String(n), '--wait', '--reason', 'The trial ends.']);
      if (left !== n) throw new Error(`\`crew decide ${n} --wait\` did not leave the question to the owner.`);
    });
  };

  const rest = async () => {
    await step('role of the engine', async () => {
      if (!(await run(['role', 'engine'])).includes('crew next')) throw new Error('`crew role engine` does not tell the engine to run `crew next`.');
    });
    await step('print the steps of a tick', async () => {
      if (!(await run(['run', '--dry-run', '--once'])).includes('crew cleanup')) throw new Error('`crew run --dry-run --once` does not print the steps up to the end of a tick.');
    });
    // `crew run` starts each round in the version in use, so one that cannot do a round would leave the program with nothing.
    await step('go one round of crew run', async () => {
      if (!(await run(['run-round', '--dry-run'])).includes('crew cleanup')) throw new Error('`crew run-round --dry-run` does not look at the project.');
    });
    await step('wake whoever runs the project', async () => {
      const { runBy, tickPrompt } = await json(['wake']);
      if (runBy !== 'thread' || !tickPrompt) throw new Error('`crew wake` does not say what to send to the engine thread.');
    });
    await step('look whether it stands still', async () => {
      const { standsStill } = await json(['watch']);
      if (typeof standsStill !== 'boolean') throw new Error('`crew watch` did not say whether the crew stands still.');
    });
    await step('brief of a manager round', () => brief(['round'], ['crew round done']));
    await step('brief of the after-merge steps', async () => {
      const r = await crew(['brief', 'after-merge'], {});
      // The sandbox's playbook decides whether there are any; none is no fault of the version.
      if (r.code !== 0 && /has no "After a merge" section/.test(r.err)) return;
      await brief(['after-merge'], ['RESULT: ok']);
    });
  };

  let tidied;
  try {
    // What an earlier trial left when it was cut off would take the sandbox's worker slots.
    await step('tidy the sandbox', () => tidy([]));
    await Promise.allSettled([task(), job(), question(), undoable(), rest()]);
  } catch {
    // `failures` has it.
  } finally {
    try {
      await tidy(made);
      tidied = true;
    } catch (e) {
      tidied = `not everything was closed on the sandbox; the next trial does it: ${e.message.split(/\r?\n/).slice(-1)[0]}`;
    }
  }
  return { ok: !failures.length, steps, failed: failures[0] ?? null, tidied };
}

/** Closes issues and pull requests on the sandbox, and deletes the trial's branches there. */
function tidySandbox(repo, numbers) {
  const open = ghJson(['api', `repos/${repo}/issues?state=open&sort=created&direction=desc&per_page=100`]) ?? [];
  const left = open.filter((i) => i.title.startsWith(TRIAL_TITLE)).map((i) => i.number);
  for (const n of new Set([...numbers, ...left])) {
    const issue = ghJson(['api', `repos/${repo}/issues/${n}`]);
    // Only what a trial made, also when the tried version named another number.
    if (issue.state !== 'open' || !issue.title.startsWith(TRIAL_TITLE)) continue;
    if (!issue.pull_request) {
      gh(['issue', 'close', String(n), '-R', repo, '--reason', 'not planned']);
      continue;
    }
    const { headRefName, isCrossRepository } = ghJson(['pr', 'view', String(n), '-R', repo, '--json', 'headRefName,isCrossRepository']);
    gh(['pr', 'close', String(n), '-R', repo]);
    if (!isCrossRepository) gh(['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${headRefName}`]);
  }
}

/**
 * This machine's `defaults.json` for the tried version: it must be able to read it. Left out are the GitHub Project,
 * which a trial has no business on, and the limits on agents and the reserve of memory, since it starts none: a busy
 * machine would otherwise fail every version. The key of crew's own GitHub App (`app`, as `machineApp` gives it) and
 * those of the workers (`workerKeys`, as `machineWorkerKeys` does) stay where they are, so their files are named in full.
 */
export function trialDefaults(defaults, app, workerKeys = {}) {
  const { project: _project, maxAgents: _maxAgents, maxWorkers: _maxWorkers, maxReviewers: _maxReviewers, ...rest } = defaults.machine ?? {};
  const machine = { ...rest, minFreeGb: 0, ...(Object.keys(workerKeys).length ? { workerKeys } : {}) };
  return { ...defaults, machine: app ? { ...machine, app: { ...machine.app, keyFile: app.keyFile } } : machine };
}

/** This machine's settings, copied for the tried version. */
function copySettings(home) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'defaults.json'), JSON.stringify(trialDefaults(machineDefaults(), machineApp(), machineWorkerKeys())));
  for (const f of ['playbook.md', 'private-terms.txt', 'hosts.json', 'host-tags.key']) if (existsSync(join(HOME, f))) copyFileSync(join(HOME, f), join(home, f));
}

/** Tries the version in `folder` on the sandbox project `repo` (`owner/name`). Returns what `runTrial` does. */
export async function tryVersion({ tag, folder, repo }) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-trial-'));
  try {
    const home = join(dir, 'home');
    copySettings(home);
    const work = join(dir, 'sandbox');
    const crew = async (args, { input, cwd = dir } = {}) => {
      const r = await spawnAsync(process.execPath, [`${folder}/bin/crew.mjs`, ...args, '--repo', repo], { cwd, input, timeoutMs: COMMAND_LIMIT_MS, env: { ...process.env, CREW_HOME: home } });
      if (r.error) throw new Error(r.error.message);
      return { code: r.status, out: r.stdout, err: r.stderr, timedOut: r.timedOut };
    };
    const makeWork = (issue) => {
      gh(['repo', 'clone', repo, work, '--', '-q', '--depth', '1']);
      const config = join(work, '.crew', 'config.json');
      const prefix = (existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')).branchPrefix : null) ?? 't/';
      git(['switch', '-q', '-c', `${prefix}${issue}-trial`], { cwd: work });
      writeFileSync(join(work, 'crew-trial.txt'), `${tag}\n`);
      git(['add', '--', 'crew-trial.txt'], { cwd: work });
      git(['-c', 'user.name=crew', '-c', 'user.email=crew@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `Try crew ${tag}`], { cwd: work });
      return work;
    };
    return await runTrial({ tag, folder, crew, makeWork, workerKey: Boolean(workerKeyFile(repo)), tidy: (numbers) => tidySandbox(repo, numbers) });
  } finally {
    try {
      removeTree(dir);
    } catch (e) {
      // A leftover folder in the system's temp folder is not worth losing the trial's result over.
      if (!(e instanceof CrewError) && !e.code) throw e;
    }
  }
}
