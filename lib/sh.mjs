// Thin wrappers around git and gh. Everything crew knows about a project comes through here.
import { spawnSync } from 'node:child_process';
import { isWrite } from './guard.mjs';

/** An error whose message is meant for the agent or person running the command. */
export class CrewError extends Error {}

let outgoing = null;
let timing = null;

/** Installs a check that every `gh` call must pass before it runs. Used to keep private terms off public repositories. */
export function setOutgoingGuard(fn) {
  outgoing = fn;
}

/**
 * Installs a recorder that is told of every command run here, once it has finished: `{ cmd, args, start, end, tries }`
 * (times in milliseconds since the epoch). `crew --timing` uses it; null removes it.
 */
export function setTiming(fn) {
  timing = fn;
}

const now = () => Date.now();

// What `gh` prints when the connection to GitHub dropped or never came up, as opposed to GitHub answering with a
// refusal, a validation error or "not found". Windows words it through the socket call that failed (wsarecv, connectex); other
// systems say "connection reset", "i/o timeout" and the like, or only "EOF" when the other end hung up.
const CONNECTION_FAILURES = [
  /\bwsa(recv|send|connect)\b/i,
  /\bconnectex\b/i,
  /actively refused/i,
  /connection attempt failed/i,
  /connection (was )?(reset|refused|aborted|closed)/i,
  /forcibly closed/i,
  /i\/o timeout/i,
  /TLS handshake timeout/i,
  /context deadline exceeded/i,
  /Client\.Timeout exceeded/i,
  /broken pipe/i,
  /network is unreachable/i,
  /no such host/i,
  /error connecting to /i,
  /\bEOF\b/, // upper case only: Go's way of saying the connection ended mid-answer
];

/** True when the text of a failed `gh` call says the connection failed, not that GitHub refused. */
export const isConnectionFailure = (text = '') => CONNECTION_FAILURES.some((re) => re.test(text));

/** The pauses before trying a read again: up to three more tries, each waiting longer than the last. */
export const RETRY_PAUSES_MS = [2000, 5000, 10000];

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// windowsHide: agents run this in the background; a console window per call steals the owner's focus.
const spawn = (cmd, args, { cwd, input }) => spawnSync(cmd, args, { cwd, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });

/**
 * Runs a command once, or for a `gh` call that only reads and lost its connection, a few times. A call that writes
 * is never repeated here: GitHub may have done what it asked although the answer never arrived, and a second try
 * would do it twice. A failed call throws a `CrewError` whose `connection` says whether the connection was the cause,
 * so a caller that knows how to check can decide for itself. `run` and `sleep` are for tests.
 */
export function sh(cmd, args, { cwd, input, allowFail = false, run = spawn, sleep = pause } = {}) {
  if (cmd === 'gh' && outgoing) outgoing(args, input);
  const mayRetry = cmd === 'gh' && !isWrite(args, input);
  const start = now();
  let r;
  let tries = 0;
  try {
    for (let attempt = 0; ; attempt++) {
      tries += 1;
      r = run(cmd, args, { cwd, input });
      if (r.error) throw new CrewError(`${cmd}: ${r.error.message}`);
      if (r.status === 0 || !mayRetry || attempt >= RETRY_PAUSES_MS.length || !isConnectionFailure(r.stderr || r.stdout)) break;
      sleep(RETRY_PAUSES_MS[attempt]);
    }
  } finally {
    timing?.({ cmd, args, start, end: now(), tries });
  }
  if (r.status !== 0 && !allowFail) {
    // gh prints its whole usage text on a bad flag. The first lines carry the reason; the rest only fills an agent's context.
    const text = (r.stderr || r.stdout || '').trim();
    const reason = text.split(/\r?\n/).slice(0, 6).join('\n');
    const e = new CrewError(`${cmd} ${args.join(' ')}\n${reason}`);
    e.connection = isConnectionFailure(text);
    throw e;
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
