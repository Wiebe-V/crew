// Thin wrappers around git and gh. Everything crew knows about a project comes through here.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isWrite } from './writes.mjs';

/** An error whose message is meant for the agent or person running the command. */
export class CrewError extends Error {}

let outgoing = null;
let timing = null;
let afterWrite = null;
let limitGate = null;
let identity = null;
let workerKey = null;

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

/**
 * Installs a function called after every `gh` call that writes, whether it worked or not (GitHub may have done it
 * although the answer never arrived). crew uses it to forget its short-lived copy of the board; null removes it.
 */
export function setAfterWrite(fn) {
  afterWrite = fn;
}

/**
 * Installs what keeps crew from asking GitHub anything while one of its limits is used up (`limitGate` in
 * lib/limits.mjs); null removes it. A call GitHub refuses for a limit always throws, also with `allowFail`: whoever
 * reads a failure as "there is no such thing" must not read this one so.
 */
export function setLimitGate(gate) {
  limitGate = gate;
}

/**
 * Installs a function that says with which token a `gh` call is made, given its arguments: `{ token, app }`, `app` being
 * the slug of the App it is of, or null for the login `gh` has itself. crew uses it to act as its own GitHub App
 * (lib/identity.mjs); null removes it.
 */
export function setIdentity(fn) {
  identity = fn;
}

/**
 * Installs the workers' own key, for a command a worker runs (lib/worker-key.mjs): `{ token, env }`, `env` being what
 * makes `gh` and `git` use it. Every call of either is then made with it, whatever `setIdentity` says; null removes it.
 */
export function setWorkerKey(key) {
  workerKey = key;
}

/**
 * With what a call is made: `{ token, env, app }`, all empty for the login. `app`: the slug of crew's own App, which has limits of
 * its own. The workers' key has not: GitHub counts it with the login of the owner who made it.
 */
function signedAs(cmd, args) {
  if (workerKey && (cmd === 'gh' || cmd === 'git')) return { ...workerKey, app: null };
  const { token, app } = (cmd === 'gh' && identity?.(args)) || { token: null, app: null };
  return { token, env: token ? { GH_TOKEN: token } : null, app };
}

// A token goes to a command in its environment, where neither its arguments nor an error that repeats them can show it.
const withEnv = (env) => (env ? { env: { ...process.env, ...env } } : {});

/** What a command printed, without the token it was run with, should it ever repeat it. */
const hideToken = (r, token) => {
  const hide = (text) => (typeof text === 'string' ? text.replaceAll(token, '(token)') : text);
  return token ? { ...r, stdout: hide(r.stdout), stderr: hide(r.stderr) } : r;
};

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

/** Waits, blocking: crew has nothing else to do meanwhile. */
export const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * How long one `gh` call may run before it is stopped. A healthy call answers in about a second, and the slowest crew
 * makes (a list of a thousand issues with their bodies, paged by `gh` itself) in about ten; a call that has not
 * answered in a minute is hung, and was seen to stay so for minutes, stalling the engine tick it was part of.
 */
export const GH_TIME_LIMIT_MS = 60_000;

/**
 * How long a `git` call that talks to the remote (fetch, push and the like) may run. Longer than for `gh`: what it
 * carries depends on the project's size, not on crew. Other `git` calls only touch the disk and have no limit.
 */
export const GIT_NETWORK_TIME_LIMIT_MS = 180_000;

const GIT_NETWORK = new Set(['fetch', 'push', 'pull', 'clone', 'ls-remote']);

/** The time limit for a command, in milliseconds, or null for none. */
export function timeLimitFor(cmd, args) {
  if (cmd === 'gh') return GH_TIME_LIMIT_MS;
  if (cmd === 'git' && GIT_NETWORK.has(args.find((a) => !a.startsWith('-')))) return GIT_NETWORK_TIME_LIMIT_MS;
  return null;
}

/**
 * Runs a command and waits for it. A command still running after `timeoutMs` is killed (only it: the one process
 * started here) and its result says `timedOut`. Exported for tests.
 */
export function spawn1(cmd, args, { cwd, input, env, timeoutMs = null }) {
  // windowsHide: agents run this in the background; a console window per call steals the owner's focus.
  const r = spawnSync(cmd, args, { cwd, input, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true, timeout: timeoutMs ?? undefined, killSignal: 'SIGKILL' });
  if (r.error?.code === 'ETIMEDOUT') return { pid: r.pid, status: null, stdout: r.stdout ?? '', stderr: r.stderr ?? '', timedOut: true };
  return r;
}

export const GH_NOT_FOUND = 'The GitHub CLI `gh` was not found on this machine, and crew does everything on GitHub with it. Install it (https://cli.github.com), then run `gh auth login`.';
export const GH_SIGNED_OUT = 'The GitHub CLI `gh` is not signed in on this machine, and crew does everything on GitHub with it. Run `gh auth login`.';

/** What `gh` ends with when it asked GitHub nothing, because nobody is signed in (`gh help exit-codes`). */
const GH_NEEDS_LOGIN = 4;

/** Whether a command could not start because it is not on this machine. A folder to run it in that is gone gives the same error. */
const isMissing = (error, cwd) => error?.code === 'ENOENT' && (!cwd || existsSync(cwd));

/**
 * Throws when a command never ran, or `gh` has no login. Also with `allowFail`: whoever reads a failure as "there is no
 * such thing" must not read these so.
 */
function refuseUnusable(cmd, r, cwd) {
  if (r.error) throw new CrewError(cmd === 'gh' && isMissing(r.error, cwd) ? GH_NOT_FOUND : `${cmd}: ${r.error.message}`);
  if (cmd === 'gh' && r.status === GH_NEEDS_LOGIN && /gh auth login/.test(r.stderr ?? '')) throw new CrewError(GH_SIGNED_OUT);
}

/**
 * What keeps `gh` from being used here, in one line that says what to do, or null. It asks GitHub nothing, so it works
 * without a network and costs nothing of the hourly limits. An answer it does not know is no reason to stop.
 */
export async function ghMissing({ run = spawnAsync } = {}) {
  const r = await run('gh', ['auth', 'token'], { timeoutMs: GH_TIME_LIMIT_MS });
  if (r.error) return isMissing(r.error) ? GH_NOT_FOUND : null;
  return r.status !== 0 && /no oauth token|gh auth login/i.test(r.stderr ?? '') ? GH_SIGNED_OUT : null;
}

/** What to say when a call got no answer in time: whether running the command again is safe depends on what it did. */
function timedOutReason(cmd, { writes, tries, limitMs }) {
  const waited = `No answer within ${limitMs / 1000} seconds${tries > 1 ? `, on each of ${tries} tries` : ''}; the call was stopped.`;
  if (writes) {
    return `${waited} It asked GitHub to change something, and GitHub may have done it although no answer came. Look whether it happened (crew show, crew board) before running the command again, or it may be done twice.`;
  }
  if (cmd === 'gh') return `${waited} It only reads, so running the command again is safe.`;
  if (cmd === 'git') return `${waited} Running the command again is safe: fetching or pushing the same commits again changes nothing.`;
  return waited;
}

/** The result of a finished command, or the CrewError it ends in. */
function outcome(cmd, args, r, allowFail, how) {
  if (r.status !== 0 && !allowFail) {
    // gh prints its whole usage text on a bad flag. The first lines carry the reason; the rest only fills an agent's context.
    const text = (r.stderr || r.stdout || '').trim();
    const reason = r.timedOut ? timedOutReason(cmd, how) : text.split(/\r?\n/).slice(0, 6).join('\n');
    const e = new CrewError(`${cmd} ${args.join(' ')}\n${reason}`);
    // A call that never answered is treated as one whose connection dropped: a read may be tried again, a write may
    // have landed, and callers that check for a dropped write (`crew import`) check for this one the same way.
    e.connection = Boolean(r.timedOut) || isConnectionFailure(text);
    if (r.timedOut) e.timedOut = true;
    throw e;
  }
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

/** Whether a failed try is worth another: a `gh` read whose connection failed or that got no answer in time, with tries left. */
const tryAgain = (mayRetry, r, attempt) =>
  r.status !== 0 && mayRetry && attempt < RETRY_PAUSES_MS.length && (Boolean(r.timedOut) || isConnectionFailure(r.stderr || r.stdout));

/**
 * Runs a command once, or for a `gh` call that only reads and lost its connection, a few times. A call that writes
 * is never repeated here: GitHub may have done what it asked although the answer never arrived, and a second try
 * would do it twice. A failed call throws a `CrewError` whose `connection` says whether the connection was the cause,
 * so a caller that knows how to check can decide for itself. A call that runs past its time limit (`timeLimitFor`,
 * or `timeoutMs` for one that needs another) is stopped and counts as a connection failure.
 * `run` and `sleep` are for tests.
 */
export function sh(cmd, args, { cwd, input, allowFail = false, timeoutMs = timeLimitFor(cmd, args), run = spawn1, sleep = pause } = {}) {
  if (cmd === 'gh' && outgoing) outgoing(args, input);
  const writes = cmd === 'gh' && isWrite(args, input);
  const { token, env, app } = signedAs(cmd, args);
  const start = now();
  let r;
  let tries = 0;
  try {
    for (let attempt = 0; ; attempt++) {
      if (cmd === 'gh') limitGate?.check(args, app);
      tries += 1;
      r = hideToken(run(cmd, args, { cwd, input, timeoutMs, ...withEnv(env) }), token);
      refuseUnusable(cmd, r, cwd);
      const refusal = cmd === 'gh' ? limitGate?.refused(args, r) : null;
      if (refusal) {
        const question = limitGate.question(refusal);
        // Asked as whoever was refused: each identity has limits of its own.
        throw limitGate.settle(refusal, question && run('gh', question, { cwd, timeoutMs, ...withEnv(env) }), args, app);
      }
      if (!tryAgain(cmd === 'gh' && !writes, r, attempt)) break;
      sleep(RETRY_PAUSES_MS[attempt]);
    }
  } finally {
    timing?.({ cmd, args, start, end: now(), tries, ...(app ? { app: true } : {}) });
    if (writes) afterWrite?.();
  }
  return outcome(cmd, args, r, allowFail, { writes, tries, limitMs: timeoutMs });
}

/**
 * How many commands `shAsync` runs at once. GitHub asks clients not to open many connections at the same time, and
 * its secondary rate limits punish those that do; four keeps a snapshot to about the time of its slowest request.
 */
export const MAX_AT_ONCE = 4;

/** A queue that runs at most `max` functions (returning promises) at once, the rest in the order they came. */
export function limiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

const shared = limiter(MAX_AT_ONCE);

/** The same as `spawn1`, without blocking: the output is collected as it comes. Exported for tests and for trying a version (lib/trial.mjs). */
export function spawnAsync(cmd, args, { cwd, input, timeoutMs = null, env = process.env, options = {} }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { ...options, cwd, env, windowsHide: true });
    } catch (error) {
      resolve({ error });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const done = (r) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ pid: child.pid, ...r });
      }
    };
    let timedOut = false;
    if (timeoutMs != null) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
    }
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', (error) => done({ error }));
    // A killed process is waited for by its exit, not by its output closing: anything it started could hold that open.
    child.on('exit', () => {
      if (!timedOut) return;
      child.stdout.destroy();
      child.stderr.destroy();
      done({ status: null, stdout, stderr, timedOut: true });
    });
    child.on('close', (status) => done({ status, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? undefined);
  });
}

// Calls refused side by side all want to know when the limit resets: the first one asks, the others take its answer.
const underWay = new Map();
function askOnce(key, ask) {
  if (!underWay.has(key)) underWay.set(key, ask().finally(() => underWay.delete(key)));
  return underWay.get(key);
}

const pauseAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `sh` without blocking, for reads made side by side: at most MAX_AT_ONCE run at once, across every caller (`limit`).
 * A read whose connection failed is tried again as `sh` does, and gives up its place in the queue while it waits, so
 * the others go on. A call past its time limit is stopped and handled as `sh` does. `run`, `sleep` and `limit` are for tests.
 */
export async function shAsync(cmd, args, { cwd, input, allowFail = false, timeoutMs = timeLimitFor(cmd, args), run = spawnAsync, sleep = pauseAsync, limit = shared } = {}) {
  if (cmd === 'gh' && outgoing) outgoing(args, input);
  const writes = cmd === 'gh' && isWrite(args, input);
  const { token, env, app } = signedAs(cmd, args);
  // From when it first runs, not from when it joined the queue: `--timing` shows how long GitHub took.
  let start = null;
  let r;
  let tries = 0;
  try {
    for (let attempt = 0; ; attempt++) {
      tries += 1;
      r = await limit(async () => {
        // Checked when its turn comes: a call before it in the queue may have been refused since.
        if (cmd === 'gh') limitGate?.check(args, app);
        start ??= now();
        const answer = hideToken(await run(cmd, args, { cwd, input, timeoutMs, ...withEnv(env) }), token);
        const refusal = cmd === 'gh' && !answer.error ? limitGate?.refused(args, answer) : null;
        if (refusal) {
          // One of the calls beside it may have been refused first, and have written down until when.
          limitGate.check(args, app);
          const question = limitGate.question(refusal);
          throw limitGate.settle(refusal, question && (await askOnce(`${token} ${question.join(' ')}`, () => run('gh', question, { cwd, timeoutMs, ...withEnv(env) }))), args, app);
        }
        return answer;
      });
      refuseUnusable(cmd, r, cwd);
      if (!tryAgain(cmd === 'gh' && !writes, r, attempt)) break;
      await sleep(RETRY_PAUSES_MS[attempt]);
    }
  } finally {
    timing?.({ cmd, args, start: start ?? now(), end: now(), tries, ...(app ? { app: true } : {}) });
    if (writes) afterWrite?.();
  }
  return outcome(cmd, args, r, allowFail, { writes, tries, limitMs: timeoutMs });
}

export const git = (args, opts) => sh('git', args, opts).out.trim();
export const gh = (args, opts) => sh('gh', args, opts).out;
export const ghJson = (args, opts) => JSON.parse(gh(args, opts) || 'null');
export const ghJsonAsync = async (args, opts) => JSON.parse((await shAsync('gh', args, opts)).out || 'null');

/** POST/PATCH/PUT a JSON body to the GitHub REST API. */
export function ghApi(method, path, body, opts) {
  const args = ['api', '-X', method, path];
  if (body === undefined) return JSON.parse(gh(args, opts) || 'null');
  return JSON.parse(gh([...args, '--input', '-'], { ...opts, input: JSON.stringify(body) }) || 'null');
}
