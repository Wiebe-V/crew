// Which processes belong to an agent, and ending them (lib/processes.mjs): by rule on made-up lists, and with real ones.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { MARK, bashParents, endTree, identityOf, isRunning, processTime, processes, treeOf, windowsProcesses } from '../lib/processes.mjs';

const IDLE = 'setInterval(() => {}, 1000);';
const p = (pid, parent, at, more = {}) => ({ pid, parents: [].concat(parent), at, boot: 'b', ...more });
const pids = (list) => list.map((x) => x.pid).sort((a, b) => a - b);
const runs = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Waits until `ready()` gives something. The limit only ends a test that hangs. */
async function until(ready, what) {
  for (const from = Date.now(); Date.now() - from < 60_000; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const found = await ready();
    if (found) return found;
  }
  throw new Error(`It took too long: ${what}`);
}
/** A program that starts another and prints its number. */
async function family(env = process.env, last = IDLE) {
  const code = `const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(IDLE)}], { stdio: 'ignore', windowsHide: true, detached: true }); console.log(c.pid); ${last}`;
  const parent = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env });
  const child = Number(await new Promise((resolve) => parent.stdout.setEncoding('utf8').once('data', resolve)));
  return { parent, child };
}

test('a process has all it started, down to the last, and nothing else', () => {
  const list = [p(1, 0, 1), p(10, 1, 5), p(11, 10, 6), p(12, 11, 7), p(13, 1, 8), p(14, 99, 9, { marked: true }), p(15, 14, 10)];
  assert.deepEqual(pids(treeOf(list, [p(10, 1, 5)])), [10, 11, 12, 14, 15]);
  // Through the parent only Git Bash knows.
  assert.deepEqual(pids(treeOf([p(10, 1, 5), p(20, [777, 10], 6)], [p(10, 1, 5)])), [10, 20]);
});

test('a number that was given to another process is not the agent any more, but what the agent left behind still is its own', () => {
  // It is known to have lived until 20.
  const agent = p(10, 1, 5, { until: 20 });
  // 30 was started by the agent, 40 by the one that has its number now.
  const list = [p(10, 1, 50), p(30, 10, 6), p(40, 10, 60)];
  assert.deepEqual(pids(treeOf(list, [agent])), [30]);
  assert.deepEqual(treeOf([p(10, 1, 50), p(40, 10, 60)], [agent]), []);
  assert.deepEqual(pids(treeOf([p(30, 10, 6)], [agent])), [30]);
  // A parent that is younger than its child is another one with that number.
  assert.deepEqual(treeOf([p(30, 10, 4)], [agent]), []);
  // After a restart of the machine the counting began anew.
  assert.deepEqual(treeOf([p(10, 1, 5, { boot: 'c' }), p(30, 10, 6, { boot: 'c' })], [agent]), []);
});

test('a number that another process had for a while makes nothing of that one the agent\'s', () => {
  const agent = p(10, 1, 5, { until: 20 });
  // Whoever started 40 had the number after the agent, and has ended too: nobody holds it now, or somebody else again.
  assert.deepEqual(treeOf([p(40, 10, 60)], [agent]), []);
  assert.deepEqual(pids(treeOf([p(30, 10, 6), p(40, 10, 60)], [agent])), [30]);
  assert.deepEqual(pids(treeOf([p(10, 1, 80), p(30, 10, 6), p(40, 10, 60)], [agent])), [30]);
  // Without knowing how long the agent lived, nothing is taken for its own.
  assert.deepEqual(treeOf([p(30, 10, 6), p(40, 10, 60)], [p(10, 1, 5)]), []);
  // While it is there itself, everything under its number is.
  assert.deepEqual(pids(treeOf([p(10, 1, 5), p(40, 10, 60)], [p(10, 1, 5)])), [10, 40]);
});

test('what Windows says of its processes is told apart from what it said before a restart', () => {
  const second = 10_000_000n;
  const began = 639_000_000_000_000_000n;
  const said = (boot, rows) => windowsProcesses([`4 0 ${boot}`, ...rows.map(([pid, parent, at]) => `${pid} ${parent} ${began + at * second}`), 'something else'].join('\r\n'));
  const [, agent, child] = said(began, [[10, 1, 5n], [30, 10, 6n]]);
  assert.equal(child.at - agent.at, 1000);
  assert.equal(new Date(agent.at).toISOString(), '2025-11-29T08:00:05.000Z');
  const known = { ...agent, until: agent.at + 3600_000 };
  assert.deepEqual(pids(treeOf(said(began, [[30, 10, 6n]]), [known])), [30]);
  assert.deepEqual(treeOf(said(began + second, [[30, 10, 6n]]), [known]), []);
  assert.deepEqual(treeOf(said(began + second, [[10, 1, 5n], [30, 10, 6n]]), [known]), []);
});

test('the process that asks is never among them', () => {
  assert.deepEqual(pids(treeOf([p(10, 1, 5), p(process.pid, 10, 6)], [p(10, 1, 5)])), [10]);
});

test('the parents Git Bash knows are read from its `ps`', () => {
  const text = ['      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND', '    22549   22129   22129      27804  ?         197609 14:15:37 /usr/bin/sleep', 'I   22129       1   22129      34308  cons0     197609 14:15:32 /usr/bin/bash', ''].join('\r\n');
  assert.deepEqual([...bashParents(text)], [[27804, 34308]]);
});

describe('real processes', { concurrency: true }, () => {
  test('one is known by its number and its start', async () => {
    const me = await identityOf(process.pid);
    assert.equal(me.pid, process.pid);
    assert.equal(await isRunning(me), true);
    assert.equal(await isRunning({ ...me, at: me.at - 1000 }), false);
    assert.equal(await identityOf(2 ** 30), null);
    assert.ok(me.at < processTime() && me.at > processTime(Date.now() - 3600_000), 'the time is counted as the start of a process is');
  });

  test('it is ended with what it started, and also what it left behind when it had ended itself', async () => {
    const one = await family();
    await endTree(await identityOf(one.parent.pid));
    await until(() => !runs(one.parent.pid) && !runs(one.child), 'both to end');
    if (process.platform !== 'win32') return; // elsewhere only the mark tells, below
    const two = await family();
    const root = await identityOf(two.parent.pid);
    two.parent.kill('SIGKILL');
    // Windows may list it for a while after a signal to it fails. Until it is off that list its number is nobody else's, so
    // what it started is still ended with it, rightly.
    await until(async () => !(await isRunning(root)), 'the first to be off the list');
    assert.equal(runs(two.child), true);
    // Not known to have lived when it started the second: that one is left alone.
    await endTree(root);
    await endTree({ ...root, until: root.at });
    assert.equal(runs(two.child), true);
    await endTree({ ...root, until: processTime() });
    await until(() => !runs(two.child), 'the second to end');
  });

  test('one that carries the mark of an agent is ended with it, whoever its parent is by now', { skip: process.platform !== 'linux' && 'only Linux shows the environment of a process' }, async () => {
    const { child } = await family({ ...process.env, [MARK]: 'one' }, 'process.exit(0);');
    const other = await family({ ...process.env, [MARK]: 'one-more' }, 'process.exit(0);');
    await endTree(null, 'one');
    await until(() => !runs(child), 'it to end');
    assert.equal(runs(other.child), true);
    await endTree(null, 'one-more');
  });

  const bash = process.platform === 'win32' ? join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../usr/bin/bash.exe') : '';
  test('a program of Git Bash, whose parent Windows no longer knows, is ended too', { skip: !existsSync(bash) && 'there is no Git Bash here' }, async () => {
    // By its path: started from outside Git Bash, the shell has no `sleep` in its PATH, and would end at once.
    const shell = spawn(bash, ['-c', '/usr/bin/sleep 300 & wait'], { stdio: 'ignore', windowsHide: true });
    const root = await until(() => identityOf(shell.pid), 'the shell to come up');
    const sleeper = await until(async () => treeOf(await processes(), [root]).find((x) => x.parents.length > 1), 'its program to come up');
    await endTree(root);
    await until(() => !runs(shell.pid) && !runs(sleeper.pid), 'both to end');
  });
});
