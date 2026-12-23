// How agents are started on this machine, with T3 Code or with Claude Code alone, and what follows from it. The rules are
// in lib/plan.mjs (`wayOf`, `runnerOf`, `opensChats`); here they are given what is set and what is there.
import { t3Agents } from './agents.mjs';
import { claudeAgents, findClaude } from './claude.mjs';
import { WAYS, opensChats, runnerOf, wayOf } from './plan.mjs';
import { CrewError } from './sh.mjs';
import { machineAgentsWith, machineHelperModel, machineHosts, measureHere, readState } from './state.mjs';
import { t3Installed } from './t3.mjs';

/** The way of this machine: `{ way, why, t3 }`, as `wayOf` gives it. */
export const wayHere = () => wayOf({ set: machineAgentsWith(), installed: t3Installed() });

/** Who runs the project whose record on this machine this is. */
export const runnerHere = (record) => runnerOf(record, wayHere());

/** Whether whoever runs the project on this machine can open a chat with the owner. */
export const chatsHere = (slug) => opensChats({ runBy: runnerHere(readState(slug)), way: wayHere().way });

/**
 * The calls on real agents for the project whose folder is `project`. `base` is the branch they start from, and `reviewer`
 * the project's reviewer model, for the helpers T3 Code needs where the machine names none.
 */
export const agentsHere = ({ repo, project, base, reviewer = null }) =>
  wayHere().way === 'claude-code'
    ? claudeAgents({ repo, project, base, measure: measureHere })
    : t3Agents({ repo, project, base, helper: machineHelperModel() ?? reviewer, hosts: machineHosts(), measure: measureHere });

/** For `crew where` and `crew doctor`: what agents are started with, and why. */
export function wayReport() {
  const { way, why } = wayHere();
  return { with: WAYS[way], why };
}

/** What is wrong with how agents are started here, for the project whose record this is. */
export function wayProblems(record) {
  const { way, t3 } = wayHere();
  const problems = [];
  if (way === 't3-code' && !t3Installed()) problems.push('`machine.agentsWith` in this machine\'s defaults.json says that agents are started with T3 Code, which was not found here. Install it, or set "claude-code".');
  if (way === 'claude-code') {
    try {
      findClaude();
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      problems.push(e.message);
    }
  }
  if (!t3 && runnerOf(record, { t3 }) === 'thread') problems.push('This project is set to the engine thread, which cannot exist without T3 Code, so nobody runs it here. Run `crew engine --run-by program`.');
  return problems;
}
