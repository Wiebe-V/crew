// Thin wrappers around git and gh. Everything crew knows about a project comes through here.
import { spawnSync } from 'node:child_process';

/** An error whose message is meant for the agent or person running the command. */
export class CrewError extends Error {}

let outgoing = null;

/** Installs a check that every `gh` call must pass before it runs. Used to keep private terms off public repositories. */
export function setOutgoingGuard(fn) {
  outgoing = fn;
}

export function sh(cmd, args, { cwd, input, allowFail = false } = {}) {
  if (cmd === 'gh' && outgoing) outgoing(args, input);
  // windowsHide: agents run this in the background; a console window per call steals the owner's focus.
  const r = spawnSync(cmd, args, { cwd, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (r.error) throw new CrewError(`${cmd}: ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    // gh prints its whole usage text on a bad flag. The first lines carry the reason; the rest only fills an agent's context.
    const reason = (r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(0, 6).join('\n');
    throw new CrewError(`${cmd} ${args.join(' ')}\n${reason}`);
  }
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

export const git = (args, opts) => sh('git', args, opts).out.trim();
export const gh = (args, opts) => sh('gh', args, opts).out;
export const ghJson = (args, opts) => JSON.parse(gh(args, opts) || 'null');

/** POST/PATCH/PUT a JSON body to the GitHub REST API. */
export function ghApi(method, path, body, opts) {
  const args = ['api', '-X', method, path];
  if (body === undefined) return JSON.parse(gh(args, opts) || 'null');
  return JSON.parse(gh([...args, '--input', '-'], { ...opts, input: JSON.stringify(body) }) || 'null');
}
