// Which processes run on this machine, and ending one with everything it started. A process number says little by itself:
// the system gives it to another program once the first has ended. So a process is known here by its number and when it
// started (`{ pid, at, boot }`), and is looked up again right before it is ended.
//
// A process that ends does not take along what it started, and what is left behind may no longer say whose it was:
//
// - On Windows a child keeps the number of its parent for good. But the programs of Git Bash are started through a process
//   in between that ends at once, so that number leads nowhere. Git's own `ps` still knows the true parent.
// - Elsewhere a child whose parent ended is given to another. On Linux it is found by a mark in its environment (`MARK`),
//   which everything an agent starts takes over.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CrewError, spawnAsync } from './sh.mjs';

/** The variable that says which agent of crew's a process belongs to. */
export const MARK = 'CREW_AGENT';

/** How long the system may take to list its processes: a second or two on a busy Windows machine. */
const LIST_LIMIT_MS = 30_000;
/** How often what is left is ended again, since it may have started something meanwhile. */
const ROUNDS = 8;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listed(cmd, args, env = process.env) {
  const r = await spawnAsync(cmd, args, { timeoutMs: LIST_LIMIT_MS, env });
  if (r.error || r.status !== 0) throw new CrewError(`The processes of this machine could not be listed: ${r.error?.message ?? (r.timedOut ? 'no answer in time' : (r.stderr.trim() || `${cmd} ended with ${r.status}`))}`);
  return r.stdout;
}

/** The parents Git Bash knows, by the numbers Windows uses: from `ps -e -l` (PID PPID PGID WINPID ...). */
export function bashParents(text) {
  const rows = text.split(/\r?\n/).flatMap((l) => {
    const m = /^\D?\s*(\d+)\s+(\d+)\s+\d+\s+(\d+)\s/.exec(l);
    return m ? [{ pid: m[1], ppid: m[2], windows: Number(m[3]) }] : [];
  });
  const windows = new Map(rows.map((r) => [r.pid, r.windows]));
  return new Map(rows.filter((r) => windows.has(r.ppid)).map((r) => [r.windows, windows.get(r.ppid)]));
}

/** What Git Bash says of its own programs; nothing where Git came without it. */
async function askBash() {
  const git = await spawnAsync('git', ['--exec-path'], { timeoutMs: LIST_LIMIT_MS });
  const ps = git.status === 0 ? join(git.stdout.trim(), '..', '..', '..', 'usr', 'bin', 'ps.exe') : '';
  if (!existsSync(ps)) return new Map();
  const r = await spawnAsync(ps, ['-e', '-l'], { timeoutMs: LIST_LIMIT_MS });
  return r.status === 0 ? bashParents(r.stdout) : new Map();
}

async function onWindows() {
  const script = 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().Ticks } else { 0 })" }';
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const [text, bash] = await Promise.all([listed(powershell, ['-NoProfile', '-NonInteractive', '-Command', script]), askBash()]);
  return text.split(/\r?\n/).flatMap((l) => {
    const m = /^(\d+) (\d+) (\d+)$/.exec(l.trim());
    if (!m) return [];
    const pid = Number(m[1]);
    // Ticks are ten to the microsecond, more digits than a number holds exactly.
    return [{ pid, parents: [Number(m[2]), bash.get(pid)].filter((p) => p !== undefined), at: Number(BigInt(m[3]) / 10n), boot: '' }];
  });
}

function onLinux(mark) {
  // The start of a process is counted from the start of the machine, so it says nothing after a restart.
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const marked = (pid) => {
    try {
      return mark != null && `\0${readFileSync(`/proc/${pid}/environ`, 'utf8')}`.includes(`\0${MARK}=${mark}\0`);
    } catch {
      return false; // somebody else's
    }
  };
  return readdirSync('/proc').filter((n) => /^\d+$/.test(n)).flatMap((n) => {
    try {
      const stat = readFileSync(`/proc/${n}/stat`, 'utf8');
      // The name comes first, in brackets, and may hold anything.
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      // One that has ended, and that its parent has not asked about yet.
      if (f[0] === 'Z' || f[0] === 'X') return [];
      return [{ pid: Number(n), parents: [Number(f[1])], at: Number(f[19]), boot, ...(marked(n) ? { marked: true } : {}) }];
    } catch {
      return []; // it ended since the folder was listed
    }
  });
}

async function elsewhere() {
  const text = await listed('ps', ['-axo', 'pid=,ppid=,stat=,lstart='], { ...process.env, LC_ALL: 'C' });
  return text.split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(l);
    return m && !m[3].startsWith('Z') ? [{ pid: Number(m[1]), parents: [Number(m[2])], at: Date.parse(m[4]), boot: '' }] : [];
  });
}

/** Every process that runs now, as `{ pid, parents, at, boot }`, with `marked` for those that carry `mark`, where the system tells. */
export const processes = (mark = null) => (process.platform === 'win32' ? onWindows() : process.platform === 'linux' ? onLinux(mark) : elsewhere());

const same = (a, b) => a.pid === b.pid && a.at === b.at && a.boot === b.boot;

/** The process with this number as it can be known later, or null when there is none. */
export async function identityOf(pid) {
  const found = (await processes()).find((p) => p.pid === pid);
  return found ? { pid, at: found.at, boot: found.boot } : null;
}

/** Whether this very process still runs, and not another that got its number. */
export const isRunning = async (known) => (await processes()).some((p) => same(p, known));

/**
 * Those of `list` that belong to the processes `known`: they themselves, what they started, and what is marked. One of
 * `known` may have ended, and its number may be another's by now: what started before that other one did is still its own.
 */
export function treeOf(list, known) {
  const holder = new Map(list.map((p) => [p.pid, p]));
  const tree = new Map(known.map((p) => [p.pid, p]));
  const startedBy = (p) => (pid) => {
    const parent = tree.get(pid);
    const now = holder.get(pid);
    return parent !== undefined && p.boot === parent.boot && p.at >= parent.at && (!now || same(now, parent) || p.at < now.at);
  };
  for (let before = -1; before !== tree.size; ) {
    before = tree.size;
    for (const p of list) if (!tree.has(p.pid) && (p.marked || p.parents.some(startedBy(p)))) tree.set(p.pid, p);
  }
  return list.filter((p) => p.pid !== process.pid && tree.has(p.pid) && same(p, tree.get(p.pid)));
}

/**
 * Ends the process `root` (as `identityOf` gave it, or null when it is not known) and everything it started, and what
 * carries `mark`. When `root` has ended already, what it left behind is ended. Throws a CrewError when some of it goes on.
 */
export async function endTree(root, mark = null) {
  let known = root ? [root] : [];
  for (let round = 0; round < ROUNDS; round += 1) {
    if (round) await sleep(100);
    const left = treeOf(await processes(mark), known);
    if (!left.length) return;
    // The first one first: it could start more.
    for (const p of left.sort((a, b) => a.at - b.at)) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        // It has just ended, or it may not be ended: the next look tells.
      }
    }
    // What one of these started a moment ago is only found through it.
    const numbers = new Set(left.map((p) => p.pid));
    known = [...known.filter((p) => !numbers.has(p.pid)), ...left];
  }
  throw new CrewError(`Not everything the agent started could be ended: process ${root?.pid ?? 'unknown'} or something under it goes on.`);
}
