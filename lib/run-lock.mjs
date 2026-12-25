// One copy of `crew run` at a time on a machine. The lock is an address the program listens on, which the system itself
// gives up when the program ends, however it ends. A file with a process id would not do: after a crash or a restart of
// the machine that number may be another program's, and the crew would then stay down.
//
// The process that empties the trash (lib/trash.mjs) and the one that does the cleanups (lib/cleanup-queue.mjs) keep
// themselves to one copy the same way, each at an address of its own.
//
// On Windows it is a named pipe, which is gone with its process. Elsewhere it is a socket in the machine's folder, whose
// file stays after a crash; nobody answers there, and that is how it is known to be left over.
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { CrewError } from './sh.mjs';
import { HOME } from './state.mjs';

/** How long the copy that holds the lock gets to say who it is. */
const ANSWER_MS = 2000;
/** What a copy that looks for the wakes of all projects says of them. */
export const EVERY = 'every project';
/** The longest path every system takes for a socket. */
const SOCKET_PATH_LIMIT = 100;

/** Where the copy for the machine's folder `home` listens. `name` says which lock it is. */
export function lockAddress(home = HOME, platform = process.platform, name = 'run') {
  const real = realpathSync(home);
  const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 24);
  if (platform === 'win32') return `\\\\.\\pipe\\crew-${name}-${hash(real.toLowerCase())}`;
  const socket = `${real}/${name}.sock`;
  return Buffer.byteLength(socket) <= SOCKET_PATH_LIMIT ? socket : `/tmp/crew-${name}-${hash(real)}.sock`;
}

const listen = (address, text) =>
  new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.on('error', () => {});
      socket.end(text);
    });
    server.once('error', reject);
    server.listen(address, () => resolve(server));
  });

/** A socket file that a crash left behind: it is there, and nobody listens. */
const LEFT_OVER = Symbol('left over');

/** What the program listening at `address` says of itself, `{}` when it says nothing of use, null when there is none, or LEFT_OVER. */
const ask = (address) =>
  new Promise((resolve) => {
    let text = '';
    const socket = connect(address);
    const done = (answer) => {
      socket.destroy();
      resolve(answer);
    };
    const said = () => {
      try {
        done(JSON.parse(text) ?? {});
      } catch {
        done({});
      }
    };
    socket.setTimeout(ANSWER_MS, said);
    socket.setEncoding('utf8').on('data', (d) => (text += d));
    socket.on('end', said);
    socket.on('error', (e) => done(e.code === 'ECONNREFUSED' ? LEFT_OVER : e.code === 'ENOENT' ? null : {}));
  });

/** The same, with null also for what a crash left behind. */
const askHolder = async (address) => {
  const said = await ask(address);
  return said === LEFT_OVER ? null : said;
};

/** Takes away a socket nobody answers at. It is moved first and asked again: another copy may have taken its place just now. */
async function clearLeftOver(address) {
  const aside = `${address}.${process.pid}`;
  try {
    renameSync(address, aside);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  if (await askHolder(aside)) renameSync(aside, address);
  else rmSync(aside, { force: true });
}

/**
 * The copy that is up for the machine's folder `home`, as it says itself (`{ pid, since, wakes }`, see `takeLock`), or null.
 * One that says nothing of use is `{}`.
 */
export const whoIsUp = ({ home = HOME } = {}) => askHolder(lockAddress(home));

/**
 * Takes the lock `name`: `{ release }`, a function that gives it back, or `{ holder }`, what the copy that has it says of
 * itself. `what` is what the lock keeps to one copy, for the message of the CrewError when it cannot be taken at all.
 * `says` is what this copy says of itself besides its process and since when. `tries`: how often it may be given back
 * just when it is asked who has it.
 */
export async function tryLock({ home = HOME, name, what, says = {}, tries: most = 3 }) {
  mkdirSync(home, { recursive: true });
  const address = lockAddress(home, process.platform, name);
  const me = JSON.stringify({ pid: process.pid, since: new Date().toISOString(), ...says });
  for (let tries = most; tries > 0; tries -= 1) {
    try {
      const server = await listen(address, me);
      return { release: () => server.close() };
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw new CrewError(`The lock that keeps ${what} to one copy cannot be taken: ${e.message}`);
    }
    const holder = await ask(address);
    if (holder && holder !== LEFT_OVER) return { holder };
    // One that was given back just now has no file any more, and another copy may be putting its own there.
    if (holder === LEFT_OVER && process.platform !== 'win32') await clearLeftOver(address);
  }
  throw new CrewError(`The lock that keeps ${what} to one copy changed hands again and again. Try once more.`);
}

/**
 * Takes the lock of `crew run` and returns a function that gives it back, or throws a CrewError that says who has it.
 * `wakes` is what this copy says of the wakes it looks for (lib/wake.mjs): those of one project, or of `EVERY` one; `dry`
 * whether it only prints. `holds` says that it sees to who holds the engine of projects two machines share (`keepHolding` in
 * lib/stay.mjs), which one from before there was such a thing does not. The two kinds share the one place, so that a wake is never taken by the one that does nothing.
 */
export async function takeLock({ home = HOME, wakes, dry = false } = {}) {
  const { release, holder } = await tryLock({ home, name: 'run', what: '`crew run`', says: { wakes, dry, ...(dry ? {} : { holds: true }) } });
  if (holder) throw new CrewError(`\`crew run\` is already up on this machine${holder.pid ? ` (process ${holder.pid}, since ${holder.since})` : ''}, ${isDry(holder) ? 'as a dry run, which only prints' : 'with real agents'}, and there is one at a time. This one ends.`);
  return release;
}

/** Whether the copy that is up is a dry run, by what it says of itself. One that does not say is from before there was another kind. */
export const isDry = (holder) => holder.dry !== false;

/** How long a tick waits for the one before it to end. That one ends by itself once it notices that it was cut off. */
const TICK_WAIT_MS = 60_000;

// GitHub's names ignore case. A hash, since a name can be longer than the path of a socket.
const tickLock = (repo) => `tick-${createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 12)}`;

/** Takes the lock of `takeTick` when it is free: as `tryLock` gives it. */
export const tryTick = (repo, { home = HOME } = {}) => tryLock({ home, name: tickLock(repo), what: 'the ticks of a project with real agents', says: { repo } });

/**
 * Takes the lock that keeps ticks with real agents to one at a time for a project, and returns a function that gives it
 * back. Two at once would each start an agent for what the other is about to reserve: one that `crew run` started and
 * left behind when it crashed, say, beside the first of the next copy, or `crew run --once` beside either. Those of
 * different projects go on side by side.
 */
export async function takeTick(repo, { home = HOME, waitMs = TICK_WAIT_MS } = {}) {
  for (const from = Date.now(); ; ) {
    const { release, holder } = await tryTick(repo, { home });
    if (release) return release;
    if (Date.now() - from >= waitMs) throw new CrewError(`Another tick with real agents is under way for ${repo} on this machine${holder.pid ? ` (process ${holder.pid})` : ''}. Try again once it has ended.`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Whether a tick with real agents is under way for a project here. */
export const tickIsUp = async (repo, { home = HOME } = {}) => Boolean(await askHolder(lockAddress(home, process.platform, tickLock(repo))));

/** How long to wait for the counts. Whoever has them only plans and writes a file or two. */
const COUNTS_WAIT_MS = 60_000;

/**
 * Does `fn` while no other process on this machine reads or writes what its projects share: how many agents each has, how
 * busy the machines are and which did not answer. Planning is done in it together with writing down what the plan takes,
 * so that two projects never take one place. `fn` asks nobody anything and does not call this again.
 */
export async function withCounts(fn, { home = HOME, waitMs = COUNTS_WAIT_MS } = {}) {
  for (const from = Date.now(); ; ) {
    const { release } = await tryLock({ home, name: 'counts', what: 'the counts of agents', tries: 50 });
    if (release) {
      try {
        return await fn();
      } finally {
        release();
      }
    }
    if (Date.now() - from >= waitMs) throw new CrewError('Another crew command has held the counts of agents on this machine for too long. Try again.');
    await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 30));
  }
}
