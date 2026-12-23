// One copy of `crew run` at a time on a machine. The lock is an address the program listens on, which the system itself
// gives up when the program ends, however it ends. A file with a process id would not do: after a crash or a restart of
// the machine that number may be another program's, and the crew would then stay down.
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

/** Where the copy for the machine's folder `home` listens. */
export function lockAddress(home = HOME, platform = process.platform) {
  const real = realpathSync(home);
  const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 24);
  if (platform === 'win32') return `\\\\.\\pipe\\crew-run-${hash(real.toLowerCase())}`;
  const socket = `${real}/run.sock`;
  return Buffer.byteLength(socket) <= SOCKET_PATH_LIMIT ? socket : `/tmp/crew-run-${hash(real)}.sock`;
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

/** What the program listening at `address` says of itself, `{}` when it says nothing of use, or null when there is none. */
const askHolder = (address) =>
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
    socket.on('error', (e) => done(e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? null : {}));
  });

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
 * Takes the lock and returns a function that gives it back, or throws a CrewError that says who has it. `wakes` is what this
 * copy says of the wakes it looks for (lib/wake.mjs): those of one project, or of `EVERY` one.
 */
export async function takeLock({ home = HOME, wakes } = {}) {
  mkdirSync(home, { recursive: true });
  const address = lockAddress(home);
  const me = JSON.stringify({ pid: process.pid, since: new Date().toISOString(), wakes });
  for (let tries = 3; tries > 0; tries -= 1) {
    try {
      const server = await listen(address, me);
      return () => server.close();
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw new CrewError(`The lock that keeps \`crew run\` to one copy cannot be taken: ${e.message}`);
    }
    const holder = await askHolder(address);
    if (holder) throw new CrewError(`\`crew run\` is already up on this machine${holder.pid ? ` (process ${holder.pid}, since ${holder.since})` : ''}, and it goes round every project. This one ends.`);
    if (process.platform !== 'win32') await clearLeftOver(address);
  }
  throw new CrewError('The lock that keeps `crew run` to one copy changed hands again and again. Try once more.');
}
