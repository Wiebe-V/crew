// The workers' own GitHub key: a token that may do what a worker's task needs and no more, for a machine whose `gh` login
// can do far more than that. The machine's settings say where it lies, per project (`machine.workerKeys` in
// defaults.json), never the key itself. A worker's brief then has it run everything as `crew as-worker <command>`: crew's
// own commands, `gh` and `git`, all with the key instead of the login. A prefix, and not something set up once: each
// command an agent runs may start in a new shell, which remembers nothing.
//
// This keeps a worker that follows its brief away from the login. It is not a wall: the login is still on the machine.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { CrewError, setWorkerKey } from './sh.mjs';

const SEE = 'See roles/setup.md, "A limited key for the workers"';
const looksLikeKey = (text) => /github_pat_|\bgh[a-z]_|^[0-9a-f]{40}$/i.test(text);

/**
 * `machine.workerKeys`, checked: the file that holds the workers' key of each repository (lower case), in full. `where`
 * names the settings in errors, `home` is what a relative path is relative to. An error never repeats a value: a key
 * pasted where its path belongs must not end up on a screen.
 */
export function readWorkerKeys(value, where, home) {
  if (value === undefined || value === null) return {};
  const bad = (what) => new CrewError(`machine.workerKeys in ${where}: ${what}. ${SEE}.`);
  if (typeof value !== 'object' || Array.isArray(value)) throw bad('must map each "<owner>/<repository>" to the path of the file that holds its key');
  if (Object.entries(value).flat().some((v) => typeof v === 'string' && looksLikeKey(v))) throw bad('holds a key itself. Move the key to a file of its own and give that file\'s path');
  const out = {};
  for (const [repo, file] of Object.entries(value)) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw bad('every name in it must be "<owner>/<repository>"');
    if (typeof file !== 'string' || !file) throw bad(`the value for ${repo} must be the path of the file that holds its key`);
    out[repo.toLowerCase()] = (isAbsolute(file) ? file : join(home, file)).replace(/\\/g, '/');
  }
  return out;
}

/** The key in a file. An error says what is wrong with the file, never what is in it. */
export function readWorkerKey(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch (e) {
    throw new CrewError(`The workers' GitHub key could not be read: ${file} (${e.code ?? 'unreadable'}). ${SEE}.`);
  }
  if (!/^[\w.-]{20,}$/.test(text)) throw new CrewError(`${file} does not hold a GitHub key: it must hold the key alone, on one line, as plain text (UTF-8). ${SEE}.`);
  return text;
}

// An address git still wants to reach over SSH (one the machine's settings turn into that) would sign in with the owner's
// SSH key, so it fails instead.
const NO_SSH = 'echo "With the workers\' key git reaches GitHub over https, never over SSH." >&2; false';

// Run by git through its own shell. The key is in the environment only, so it shows in no argument and no setting.
const HELPER = '!f() { if test "$1" = get; then echo username=x-access-token; echo "password=$GH_TOKEN"; fi; }; f';

/**
 * What makes `gh` and `git` use the key, as environment variables. `gh` takes GH_TOKEN before its own login. `git` gets
 * settings that come after all others: the first, empty helper drops those the machine has, which hold the owner's login,
 * and an address that would sign in with the owner's SSH key is read as the https one. When GitHub refuses the key, git
 * fails at once instead of asking for a password nobody is there to type. `env` is the environment they are added to:
 * settings already given this way are kept.
 */
export function keyEnv(token, env = process.env) {
  const settings = [
    ['credential.https://github.com.helper', ''],
    ['credential.https://github.com.helper', HELPER],
    ['url.https://github.com/.insteadOf', 'git@github.com:'],
    ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
  ];
  const from = Number(env.GIT_CONFIG_COUNT) || 0;
  return {
    GH_TOKEN: token,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    GIT_SSH_COMMAND: NO_SSH,
    GIT_SSH_VARIANT: 'ssh',
    GIT_CONFIG_COUNT: String(from + settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${from + i}`, key], [`GIT_CONFIG_VALUE_${from + i}`, value]])),
  };
}

/** From now on every `gh` and `git` this command runs uses the key (lib/sh.mjs). */
export const useWorkerKey = (token) => setWorkerKey({ token, env: keyEnv(token) });

/** Runs `fn`, which must not be async, with the key in use, and the login again after it. */
export function withWorkerKey(token, fn) {
  useWorkerKey(token);
  try {
    return fn();
  } finally {
    setWorkerKey(null);
  }
}

/** Bytes with every occurrence of the key replaced. As bytes: what `git show` prints need not be text. */
const without = (bytes, token) => Buffer.from(bytes.toString('latin1').replaceAll(token, '(key)'), 'latin1');

/**
 * Runs the worker's own `gh` or `git` command with the key and returns its exit code. What it prints passes through
 * here, since both have commands that print the key (`gh auth token`, `git credential fill`). `run` is for tests.
 */
export function runWithKey(cmd, args, token, { run = spawnSync, out = process.stdout, err = process.stderr } = {}) {
  const r = run(cmd, args, { env: { ...process.env, ...keyEnv(token) }, stdio: ['inherit', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 * 1024, windowsHide: true });
  if (r.stdout) out.write(without(r.stdout, token));
  if (r.stderr) err.write(without(r.stderr, token));
  if (r.error) throw new CrewError(`${cmd}: ${r.error.message}`);
  return r.status ?? 1;
}
