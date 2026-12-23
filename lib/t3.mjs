// The `t3` command of T3 Code: how it is started, and what its refusals mean. Which calls crew makes is in lib/agents.mjs.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { CrewError, spawnAsync } from './sh.mjs';

const windows = process.platform === 'win32';

/** How long one call may take. A healthy one answers in a second or two. */
export const T3_TIME_LIMIT_MS = 60_000;

/** cmd.exe takes 8191 characters. */
const LINE_MAX = 8000;

/** A text that does not fit on the command line. It is never cut off: the caller finds another way, or says so. */
export class TooLongError extends CrewError {}

/** T3 Code's data folder, as `t3` itself finds it. */
export const t3Home = () => process.env.T3CODE_HOME || join(homedir(), '.t3');

const t3File = () => process.env.T3CODE_CLI_PATH || (windows ? join(homedir(), '.t3', 'bin', 't3.cmd') : 't3');

/**
 * Whether T3 Code is on this machine: its data folder, which it makes when it is first opened, or its command. Either will
 * do: a shell may not have the command on its PATH, and an engine thread must not be passed over for that.
 */
export function t3Installed() {
  const file = t3File();
  const files = /[\\/]/.test(file) ? [file] : (process.env.PATH ?? '').split(delimiter).filter(Boolean).map((f) => join(f, file));
  return [t3Home(), ...files].some((f) => existsSync(f));
}

// What crew was started with may be the settings of a T3 Code thread, or of the agent in it. Those are not for `t3`.
const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'T3CODE_HOME' || !/^(T3CODE_|CLAUDE|ELECTRON_)/.test(k)));

/**
 * The program and arguments that run `t3` with `args`. On Windows it is a `.cmd` file, which Node starts only through
 * `cmd.exe`. That reads the line twice (once itself, once for `%*` in the file), so every character that means something
 * to it is escaped twice; JSON then arrives as it was. The file is named by its whole path, so that no other `t3` runs.
 */
export function t3Command(args, { onWindows = windows, file = t3File() } = {}) {
  if (!onWindows) return [file, args, {}];
  const special = /[()\][%!^"`<>&|;, *?]/g;
  const quoted = args.map((a) => {
    if (/[\r\n]/.test(a)) throw new Error('A line break cannot be passed to cmd.exe: use stdin or JSON.');
    const arg = `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
    return arg.replace(special, '^$&').replace(special, '^$&');
  });
  const line = [file.replace(special, '^$&'), ...quoted].join(' ');
  if (line.length > LINE_MAX) throw new TooLongError(`Not sent to T3 Code: the text is too long for a command line on Windows, which takes ${LINE_MAX} characters with everything escaped, and this is ${line.length}. Nothing was cut off or started.`);
  return ['cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true }];
}

const notFound = () => new CrewError(`T3 Code's command \`t3\` was not found${windows ? ` at ${t3File()}` : ''}. crew starts its agents with it: install T3 Code on this machine, or open it once so that it writes the command. To start them with Claude Code instead, set "machine": { "agentsWith": "claude-code" } in this machine's defaults.json (\`crew where\` prints the folder, as \`home\`).`);

/** Runs `t3` once: `{ code, out, err }`, where `code` is null when no answer came in time. `run` is for tests. */
export async function t3(args, { input, timeoutMs = T3_TIME_LIMIT_MS, run = spawnAsync } = {}) {
  if (windows && run === spawnAsync && !existsSync(t3File())) throw notFound();
  const [cmd, list, options] = t3Command(args);
  const r = await run(cmd, list, { input, timeoutMs, env: env(), options });
  if (r.error?.code === 'ENOENT') throw notFound();
  if (r.error) throw new CrewError(`t3: ${r.error.message}`);
  // The desktop app's own program complains about itself now and then, on a line that starts like a log.
  const err = (r.stderr ?? '').split(/\r?\n/).filter((l) => !/^\[\d+\/[\d.]+:\w+:/.test(l)).join('\n').trim();
  return { code: r.timedOut ? null : r.status, out: r.stdout ?? '', err };
}
