// How agents are started on this machine, with T3 Code or with Claude Code alone, and what follows from it. The rules are
// in lib/plan.mjs (`wayOf`, `runnerOf`, `opensChats`); here they are given what is set and what is there.
import { t3Agents } from './agents.mjs';
import { claudeAgents, claudeProblem, findClaude } from './claude.mjs';
import { WAYS, opensChats, runnerOf, wayOf } from './plan.mjs';
import { CrewError, ghMissing } from './sh.mjs';
import { isSandbox, machineAgentsInSidebar, machineAgentsWith, machineHelperModel, machineHosts, measureHere, readState } from './state.mjs';
import { t3Installed } from './t3.mjs';

/** The way of this machine: `{ way, why, t3 }`, as `wayOf` gives it. */
export const wayHere = () => wayOf({ set: machineAgentsWith(), installed: t3Installed() });

/** Who runs the project on this machine. `record` is what the machine holds of it, for whoever has read that already. */
export const runnerHere = (slug, record = readState(slug)) => runnerOf(record, { t3: wayHere().t3, sandbox: isSandbox(slug) });

/** Whether whoever runs the project on this machine can open a chat with the owner. */
export const chatsHere = (slug) => opensChats({ runBy: runnerHere(slug), way: wayHere().way });

/**
 * The calls on real agents for the project whose folder is `project`. `base` is the branch they start from, and `reviewer`
 * the project's reviewer model, for the helpers T3 Code needs where the machine names none.
 */
export const agentsHere = ({ repo, project, base, reviewer = null }) =>
  wayHere().way === 'claude-code'
    ? claudeAgents({ repo, project, base, measure: measureHere })
    : t3Agents({ repo, project, base, helper: machineHelperModel() ?? reviewer, hosts: machineHosts(), measure: measureHere, sidebar: machineAgentsInSidebar() });

/** For `crew where` and `crew doctor`: what agents are started with, and why. */
export function wayReport() {
  const { way, why } = wayHere();
  return { with: WAYS[way], why };
}

/** Where `claude` is, as `{ command }`, or `{ missing }`: what to do about it. */
function claudeHere() {
  try {
    return { command: findClaude() };
  } catch (e) {
    if (!(e instanceof CrewError)) throw e;
    return { missing: e.message };
  }
}

/**
 * What this machine lacks before `crew run` can do anything for any project, in one line that says what to do, or null.
 * Only what is seen without starting an agent or asking GitHub: `ready` of the calls on agents looks at the rest. `dry`:
 * for a run that starts none.
 */
export const missingHere = async ({ dry = false } = {}) => (await ghMissing()) ?? (!dry && wayHere().way === 'claude-code' ? (claudeHere().missing ?? null) : null);

/** What is wrong with how agents are started here, for the project whose record this is. */
export async function wayProblems(record) {
  const { way, t3 } = wayHere();
  const problems = [];
  if (way === 't3-code' && !t3Installed()) problems.push('`machine.agentsWith` in this machine\'s defaults.json says that agents are started with T3 Code, which was not found here. Install it, or set "claude-code".');
  if (way === 'claude-code') {
    const { command, missing } = claudeHere();
    const problem = missing ?? (await claudeProblem(command));
    if (problem) problems.push(problem);
  }
  if (!t3 && runnerOf(record, { t3 }) === 'thread') problems.push('This project is set to the engine thread, which cannot exist without T3 Code, so nobody runs it here. Run `crew engine --run-by program`.');
  return problems;
}
