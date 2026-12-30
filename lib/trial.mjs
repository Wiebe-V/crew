// Trying a version of crew before a machine runs it. The version's own command is run against a sandbox project, the
// way an engine, a worker and a reviewer would run it, with no agent behind any of it: it plans, prints every kind of
// brief, starts a task, hands in a pull request and reviews it. On a machine where the program runs a project
// (`triesAgent`) it also starts and stops one real agent, which works on none of that. The crew that runs the trial is the
// one in use; the version being tried only ever runs as a command of its own, with a throwaway folder in place of
// `~/.crew`, so what it does wrong stays there and on the sandbox.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keepWorkflow } from './agents.mjs';
import { KIT } from './briefs.mjs';
import { isT3Worktree, parseWorktrees, removeTree } from './cleanup.mjs';
import { runnerOf } from './plan.mjs';
import { MARK } from './processes.mjs';
import { CrewError, gh, ghJson, git, sh, spawnAsync } from './sh.mjs';
import { HOME, TRIAL_FOLDER, machineApps, machineDefaults, machineWorkerKeys, readRecords, readState, workerKeyFile } from './state.mjs';
import { gitKnows, moveToTrash, startEmptying } from './trash.mjs';
import { agentsHere, wayHere } from './way.mjs';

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

/** One command on an agent may take longer: a stop looks twice, and may need a helper. */
const AGENT_LIMIT_MS = 300_000;
/** How often to look whether the agent is at work, and how long to go on: a new one can take a minute to say something. */
const LOOKS = 40;
const BETWEEN_LOOKS_MS = 2000;

// It ends by itself soon, so that one nobody can stop, or whose trial was cut off, does not stay. Its command is not
// longer than an agent waits for one: after that it would go on in the background.
const AT_WORK = 'AT WORK';
const AGENT_BRIEF = `You are started only to see whether an agent can be started and stopped. Change nothing: no file, no commit, nothing on GitHub. Start no other agent.

1. First say only this: ${AT_WORK}
2. Then run this one command, not in the background, and wait until it ends: node -e "setTimeout(() => {}, 90000)"
3. Then answer with only this: DONE
`;

/** Once this has passed, the tried version did everything right with its agent. */
const LAST_AGENT_STEP = 'stop it';

/**
 * Whether a trial on this machine starts and stops a real agent. Only the program (`crew run`) starts agents by crew's own
 * calls; an engine thread uses T3 Code's tools, which this would say nothing about. `asked`: with `crew upgrade --agent`.
 * `t3`: whether T3 Code is here; without it the program runs a project when nothing is set.
 */
export const triesAgent = (records, asked = false, t3 = true) => asked || records.some((r) => runnerOf(r, { t3 }) === 'program');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs the trial. What touches the world is passed in, so its judgement can be tested without GitHub:
 *   crew(args, { input, cwd })   the tried version's command: `{ code, out, err }`
 *   makeWork(issue)              commits something on the task's branch in a checkout of the sandbox; returns its folder
 *   tidy(numbers)                closes what the trial made: these issues, and anything open that carries TRIAL_TITLE
 *   folder                       where the tried version is: its briefs must name its own command
 *   workerKey                    whether the sandbox's workers have a GitHub key of their own: what they run is then tried with it
 *   runBy                        who runs a project here when nothing is set, and so the sandbox: it is asked what to do as that one
 *   agent                        null, and no agent is started; or `{ project, stopLeft, inT3 }`: the sandbox's folder,
 *                                `stopLeftAgents` with the calls of the crew in use, and whether T3 Code must know that folder
 *
 * Returns `{ ok, steps, skipped, failed, tidied }`: `steps` are those that passed, each with its seconds; `skipped` is a
 * line per step that this machine does not need; `failed` is `{ step, why }` for the first that did not pass, or null.
 */
export async function runTrial({ tag, folder, crew, makeWork, tidy, workerKey = false, runBy = 'thread', agent = null, sleep = wait, now = Date.now }) {
  const steps = [];
  const skipped = agent ? [] : [`start and stop an agent: skipped, since the program (\`crew run\`) runs no project on this machine. \`crew upgrade --agent\` tries it all the same.`];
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
      ({ actions } = await json(['next', ...(runBy === 'program' ? ['--as', 'program'] : [])]));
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
    const n = await step('file a job', () => file(['task', '--job', '--draft', '--title', title('a job')], JOB));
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
    await step('leave it on the board', async () => {
      const { onBoard } = await json(['asked', String(n), '--on-board']);
      if (!onBoard?.includes(n)) throw new Error(`\`crew asked ${n} --on-board\` did not leave the question on the board.`);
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
    await step('take a yes to the recommended option', async () => {
      const { recorded } = await json(['answer', String(n), '--recommended']);
      if (recorded?.[0]?.question !== n) throw new Error(`\`crew answer ${n} --recommended\` did not record the recommended option.`);
    });
  };

  // What a chat with the owner builds itself. The planner leaves it alone, and the trial ends with closing it.
  const chat = async () => {
    await step('role of a chat that builds', async () => {
      if (!(await run(['role', 'builder'])).includes('crew task --here')) throw new Error('`crew role builder` does not tell the chat to run `crew task --here`.');
    });
    await step('file a task built in a chat', async () => {
      const { claimed, here } = await json(['task', '--here', '--thread', 'trial', '--title', title('a task built in a chat'), '--body-file', '-'], { input: TASK });
      if (!Number.isInteger(claimed) || here !== true) throw new Error('`crew task --here` did not file the task as this chat\'s.');
      made.push(claimed);
    });
    await step('role of a chat on a mission', async () => {
      if (!(await run(['role', 'mission'])).includes('crew note')) throw new Error('`crew role mission` does not tell the chat to run `crew note`.');
    });
    const n = await step('file a mission', async () => {
      const { claimed, mission } = await json(['task', '--here', '--mission', '--thread', 'trial', '--title', title('a mission'), '--body-file', '-'], { input: TASK });
      if (Number.isInteger(claimed)) made.push(claimed);
      if (!Number.isInteger(claimed) || mission !== true) throw new Error('`crew task --here --mission` did not file the task as a mission.');
      return claimed;
    });
    await step('add the note of a round', async () => {
      const { round } = await json(['note', String(n), '--thread', 'trial', '--tried', 'Nothing: a trial.', '--showed', 'That a note can be added.', '--next', 'The trial closes this.']);
      if (round !== 1) throw new Error(`\`crew note ${n}\` did not add the note of the first round.`);
      if (!(await run(['show', String(n)])).includes('That a note can be added.')) throw new Error(`\`crew show ${n}\` does not print the note of the round.`);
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
    // Between two rounds it asks this, where agents are at work on another machine.
    await step('ask what was handed in elsewhere', async () => {
      const { handIns, seen } = await json(['run-ask']);
      if (!Array.isArray(handIns) || !seen) throw new Error('`crew run-ask` did not say what was handed in and what it saw.');
    });
    await step('wake whoever runs the project', async () => {
      const said = await json(['wake']);
      if (said.runBy !== runBy) throw new Error(`\`crew wake\` does not say that the ${runBy} runs the project.`);
      if (runBy === 'thread' && !said.tickPrompt) throw new Error('`crew wake` does not say what to send to the engine thread.');
    });
    await step('look whether it stands still', async () => {
      const { standsStill } = await json(['watch']);
      if (typeof standsStill !== 'boolean') throw new Error('`crew watch` did not say whether the crew stands still.');
    });
    // On the sandbox's own line, which is hardly ever stopped: it says so, and changes nothing.
    await step('ask whether checks open the line', async () => {
      const { opened } = await json(['after-merge', 'open', '--sha', '0'.repeat(40)]);
      if (typeof opened !== 'boolean') throw new Error('`crew after-merge open` did not say whether it opened the line.');
    });
    await step('brief of a manager round', () => brief(['round'], ['crew round done']));
    // The sandbox has hunts off, so this one is only what the next would read.
    await step('role and brief of a hunter', async () => {
      if (!(await run(['role', 'hunter'])).includes('crew hunt done')) throw new Error('`crew role hunter` does not tell the hunter to run `crew hunt done`.');
      await brief(['hunter'], ['crew role hunter', 'RESULT: nothing']);
    });
    await step('brief of the after-merge steps', async () => {
      const r = await crew(['brief', 'after-merge'], {});
      // The sandbox's playbook decides whether there are any; none is no fault of the version.
      if (r.code !== 0 && /has no "After a merge" section/.test(r.err)) return;
      await brief(['after-merge'], ['RESULT: ok']);
    });
    // A tick starts this for the cleanup it asks for and hears nothing of it. Nothing is due in the trial's own folder.
    await step('do the cleanups that are due', async () => void (await run(['run-cleanup'])));
    // Beside its rounds `crew run` starts this every minute where two machines share an engine. Nothing is shared in the
    // trial's own folder, so who holds the sandbox's is asked and not changed: the other steps run at the same time.
    await step('see to who holds the engine', async () => {
      await run(['run-hold']);
      const said = await json(['engine']);
      if (said.runBy !== runBy) throw new Error(`\`crew engine\` does not say that the ${runBy} runs the project.`);
    });
  };

  // One real agent, by the tried version's own calls. The crew in use looks as well, since what this version says is what is
  // tried. When only the crew in use cannot (T3 Code changed, and this version is the one that knows how), the version passes.
  let atLarge = null;
  const realAgent = async () => {
    const on = (verb, { ref, thread }) => json(['agent', verb, '--project', agent.project, '--ref', ref, '--thread', thread], { timeoutMs: AGENT_LIMIT_MS });
    let known = null;
    let stopped = false;
    try {
      known = await step('start an agent', async () => {
        if (!agent.project) throw new Error('The folder of the sandbox project on this machine is not known, or gone. Run `crew board` in its checkout' + (agent.inT3 === false ? '.' : ', and add that folder to T3 Code as a project.'));
        const { ref, thread } = await json(['agent', 'start', '--project', agent.project, '--title', title('an agent'), '--body-file', '-'], { input: AGENT_BRIEF, timeoutMs: AGENT_LIMIT_MS });
        if (typeof ref !== 'string' || typeof thread !== 'string') throw new Error('`crew agent start` did not say which agent it started.');
        return { ref, thread };
      });
      // T3 Code calls an agent running for some seconds whose model refuses it. One that said its line has really begun.
      await step('see it at work', async () => {
        for (let i = 0; i < LOOKS; i += 1) {
          if (i) await sleep(BETWEEN_LOOKS_MS);
          const { state, said } = await on('look', known);
          if (state !== 'working') throw new Error(`The agent is not at work: it is ${JSON.stringify(state)}. ${said?.length ? `It said: ${String(said.at(-1)).slice(0, 300)}` : 'It said nothing.'}`);
          if (said?.some((text) => text.includes(AT_WORK))) return;
        }
        throw new Error('The agent was started, but it never said that it is at work.');
      });
      await step(LAST_AGENT_STEP, async () => {
        await on('stop', known);
        const { state } = await on('look', known);
        if (state !== 'ended') throw new Error(`After \`crew agent stop\` the agent is still ${JSON.stringify(state)}.`);
        const { wentOn } = await agent.stopLeft(known);
        if (wentOn.includes(known.ref)) throw new Error('This version says that it stopped the agent, but the agent went on.');
        stopped = true;
      });
    } finally {
      const { failed } = stopped ? { failed: [] } : await agent.stopLeft(known);
      if (failed.length) atLarge = `an agent of the trial may still be at work, and ends by itself within minutes: ${failed.join(' ')}`;
    }
  };

  let tidied;
  try {
    // What an earlier trial left when it was cut off would take the sandbox's worker slots.
    await step('tidy the sandbox', () => tidy([]));
    await Promise.allSettled([task(), job(), question(), undoable(), rest(), chat(), agent && realAgent()]);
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
  if (atLarge) tidied = [tidied === true ? null : tidied, atLarge].filter(Boolean).join('; ');
  return { ok: !failures.length, steps, skipped, failed: failures[0] ?? null, tidied };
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
 * which a trial has no business on, and the limits on agents and the reserve of memory, since it plans for none it starts:
 * a busy machine would otherwise fail every version. The keys of crew's own GitHub Apps (`apps`, as `machineApps` gives them) and
 * those of the workers (`workerKeys`, as `machineWorkerKeys` does) stay where they are, so their files are named in full.
 * Left out too are the projects crew does not clean up after (`noCleanup`): the trial knows a whole tick by the `crew
 * cleanup` at its end, so on a sandbox named there every version would fail.
 */
export function trialDefaults(defaults, apps, workerKeys = {}) {
  const { project: _project, maxAgents: _maxAgents, maxWorkers: _maxWorkers, maxReviewers: _maxReviewers, noCleanup: _noCleanup, ...rest } = defaults.machine ?? {};
  const machine = { ...rest, minFreeGb: 0, ...(Object.keys(workerKeys).length ? { workerKeys } : {}) };
  const named = [machine.app ?? []].flat().map((app, i) => ({ ...app, keyFile: apps[i].keyFile }));
  return { ...defaults, machine: named.length ? { ...machine, app: Array.isArray(machine.app) ? named : named[0] } : machine };
}

/** This machine's settings, copied for the tried version. */
function copySettings(home) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'defaults.json'), JSON.stringify(trialDefaults(machineDefaults(), machineApps(), machineWorkerKeys())));
  for (const f of ['playbook.md', 'private-terms.txt', 'hosts.json', 'host-tags.key']) if (existsSync(join(HOME, f))) copyFileSync(join(HOME, f), join(home, f));
}

/**
 * Stops the agents of a trial that still go on: `known`, and any run of crew's with a trial's title, for a start that was
 * cut off before it said what it started. `agents` are the calls of the crew in use. Gives `{ wentOn, failed }`: the refs of
 * those that were still going, and why one could not be looked at or stopped. It never throws: whatever goes wrong with
 * one, a T3 Code this crew cannot read included, the others are still to be stopped, and the trial has its own result.
 */
export async function stopLeftAgents(agents, known) {
  const wentOn = [];
  const failed = [];
  const trying = async (fn) => {
    try {
      await fn();
    } catch (e) {
      failed.push(e.message);
    }
  };
  const end = (a) =>
    trying(async () => {
      if ((await agents.look(a)).state === 'ended') return;
      wentOn.push(a.ref);
      await agents.stop(a);
    });
  if (known) await end(known);
  await trying(async () => {
    for (const a of await agents.going(TRIAL_TITLE)) await end(a);
  });
  return { wentOn, failed };
}

/** How T3 Code begins the branch of an agent with a trial's title. */
const TRIAL_BRANCH = `t3/${TRIAL_TITLE.toLowerCase().replaceAll(' ', '-')}`;

/**
 * Removes the worktrees that T3 Code made for a trial's agents, and their branches: the sandbox has no engine whose
 * `crew cleanup` would. Only an untouched one goes. One still in use stays for the next trial.
 */
export function clearWorktrees(folder) {
  const trees = () => parseWorktrees(git(['worktree', 'list', '--porcelain'], { cwd: folder }));
  let moved = 0;
  for (const t of trees()) {
    if (t.main || t.locked || t.prunable || !t.branch?.startsWith(TRIAL_BRANCH) || !isT3Worktree(t.path)) continue;
    const status = sh('git', ['status', '--porcelain'], { cwd: t.path, allowFail: true });
    const own = sh('git', ['rev-list', '--count', 'HEAD', '--not', '--remotes'], { cwd: t.path, allowFail: true });
    if (status.code !== 0 || status.out.trim() || own.out.trim() !== '0') continue;
    let move;
    try {
      move = moveToTrash(t.path);
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      continue;
    }
    moved += 1;
    git(['worktree', 'prune'], { cwd: folder });
    sh('git', ['branch', '-D', t.branch], { cwd: folder, allowFail: true });
    gitKnows(move);
  }
  if (moved) startEmptying();
  return moved;
}

/** The sandbox's checkout on this machine, from its record, or null when that is not known or no longer there. */
function sandboxFolder(repo) {
  const { folder } = readState(repo);
  return folder && existsSync(join(folder, '.git')) ? folder : null;
}

/**
 * Tries the version in `folder` on the sandbox project `repo` (`owner/name`). `agent`: start and stop a real agent also
 * where this machine does not need it. Returns what `runTrial` does.
 */
export async function tryVersion({ tag, folder, repo, agent: asked = false }) {
  const { way, t3 } = wayHere();
  const dir = mkdtempSync(join(tmpdir(), TRIAL_FOLDER));
  try {
    const home = join(dir, 'home');
    copySettings(home);
    const work = join(dir, 'sandbox');
    // The agent that runs this trial, if one does, is not the one that asks a question in it (`crew ask --here`).
    const { [MARK]: _agent, ...inherited } = process.env;
    const crew = async (args, { input, cwd = dir, timeoutMs = COMMAND_LIMIT_MS } = {}) => {
      const r = await spawnAsync(process.execPath, [`${folder}/bin/crew.mjs`, ...args, '--repo', repo], { cwd, input, timeoutMs, env: { ...inherited, CREW_HOME: home } });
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
    const trial = (agent) => runTrial({ tag, folder, crew, makeWork, runBy: runnerOf(null, { t3 }), agent, workerKey: Boolean(workerKeyFile(repo)), tidy: (numbers) => tidySandbox(repo, numbers) });
    if (!triesAgent(readRecords(), asked, t3)) return await trial(null);
    const project = sandboxFolder(repo);
    if (way === 'claude-code') {
      // The tried version keeps its agent in the throwaway folder, so the crew in use looks for it there: in a process of
      // its own, since a process has one such folder.
      const stopLeft = async (known) => {
        if (!project) return { wentOn: [], failed: [] };
        const which = known ? ['--ref', known.ref, '--thread', known.thread] : [];
        const r = await spawnAsync(process.execPath, [`${KIT}/bin/crew.mjs`, 'agent', 'stop-left', '--project', project, ...which, '--repo', repo], { cwd: dir, timeoutMs: AGENT_LIMIT_MS, env: { ...inherited, CREW_HOME: home, CREW_PINNED: KIT } });
        try {
          return JSON.parse(r.stdout);
        } catch {
          return { wentOn: [], failed: [r.error?.message ?? (r.timedOut ? 'it could not be looked at in time.' : r.stderr.trim())] };
        }
      };
      const result = await trial({ project, stopLeft, inT3: false });
      // Its worktree is in the throwaway folder too, and goes with that; the checkout must not go on listing it.
      if (project && existsSync(join(home, 'worktrees'))) {
        try {
          removeTree(join(home, 'worktrees'));
          git(['worktree', 'prune'], { cwd: project });
        } catch (e) {
          result.tidied = [result.tidied === true ? null : result.tidied, e.message].filter(Boolean).join('; ');
        }
      }
      return result;
    }
    const putBack = keepWorkflow();
    const agents = agentsHere({ repo, project, reviewer: machineDefaults().models?.reviewer ?? null });
    const result = await trial({ project, stopLeft: (known) => stopLeftAgents(agents, known) });
    // One that works stays, also when something else failed: a newer file serves an older crew too (its first lines say how).
    const works = result.steps.some((s) => s.step === LAST_AGENT_STEP);
    // The sandbox has no engine that would take the thread of its agent out of T3 Code's sidebar either.
    for (const tidy of [() => project && agents.settle({ atWork: [], quietMinutes: 0 }), () => works || putBack(), () => project && clearWorktrees(project)]) {
      try {
        await tidy();
      } catch (e) {
        result.tidied = [result.tidied === true ? null : result.tidied, e.message].filter(Boolean).join('; ');
      }
    }
    return result;
  } finally {
    try {
      removeTree(dir);
    } catch (e) {
      // A leftover folder in the system's temp folder is not worth losing the trial's result over.
      if (!(e instanceof CrewError) && !e.code) throw e;
    }
  }
}
