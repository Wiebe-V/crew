#!/usr/bin/env node
// A trial (#121), not a part of crew: nothing in `bin/`, `lib/` or `roles/` uses it. It runs two throwaway T3 Code
// servers and tries on them what a program can do with an agent when it holds no key to T3 Code. What it taught is in
// `trials/without-a-key.md`.
//
//   node trials/without-a-key.mjs up <new folder> --settings <file>   two servers, each with a data folder and a project
//   node trials/without-a-key.mjs t3 <folder> <1|2> <arguments of t3>  one command on one of them; stdin is passed on
//   node trials/without-a-key.mjs restart <folder> <1|2>               kill it with everything under it, start it again
//   node trials/without-a-key.mjs down <folder>                        kill both and delete the folder
//
// The settings file is a T3 Code `settings.json` with `"workflowsEnabled": true` and one signed-in provider. The
// servers never see the data folder of the T3 Code in daily use.
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORTS = { 1: 47121, 2: 47122 };
const windows = process.platform === 'win32';
export const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// A program started from inside a thread would hand on that thread's settings.
const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(T3CODE_|CLAUDE|ELECTRON_)/.test(k)));

/**
 * How to start `t3`. On Windows it is a `.cmd` file, which Node starts only through `cmd.exe`. It is named by its whole
 * path: found by its name alone, another `t3` could run when `NoDefaultCurrentDirectoryInExePath` is set. `cmd.exe`
 * reads the line twice (once itself, once for `%*` in the file), so every character that means something to it is
 * escaped twice. That lets JSON through, which `t3 workflow start --input` needs and does not read from stdin.
 */
export function t3Command(args) {
  if (!windows) return ['t3', args, {}];
  const file = process.env.T3CODE_CLI_PATH ?? join(homedir(), '.t3', 'bin', 't3.cmd');
  const special = /[()\][%!^"`<>&|;, *?]/g;
  const quoted = args.map((a) => {
    if (/[\r\n]/.test(a)) throw new Error('A line break cannot be passed to cmd.exe: use stdin or JSON.');
    const arg = `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
    return arg.replace(special, '^$&').replace(special, '^$&');
  });
  const line = [file.replace(special, '^$&'), ...quoted].join(' ');
  if (line.length > 8000) throw new Error('Too long for cmd.exe, which takes 8191 characters.');
  return ['cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true }];
}

export function t3(folder, server, args, input) {
  const [command, list, options] = t3Command([...args, '--base-dir', join(folder, `server-${server}`)]);
  return new Promise((done) => {
    const child = spawn(command, list, { ...options, env: env(), windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.on('error', (e) => done({ code: -1, out, err: e.message }));
    child.on('close', (code) => done({ code, out, err }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

const pidFile = (folder, server) => join(folder, `server-${server}.pid`);

export async function start(folder, server) {
  const home = join(folder, `server-${server}`);
  const log = openSync(join(folder, `server-${server}.log`), 'a');
  const [command, list, options] = t3Command(['serve', '--host', '127.0.0.1', '--port', String(PORTS[server]), '--base-dir', home]);
  const child = spawn(command, list, { ...options, cwd: folder, env: env(), detached: true, windowsHide: true, stdio: ['ignore', log, log] });
  child.unref();
  writeFileSync(pidFile(folder, server), String(child.pid));
  for (let i = 0; i < 120; i++) {
    // It answers on its port before it answers `t3`.
    if ((await t3(folder, server, ['workflow', 'list'])).code === 0) return;
    await wait(500);
  }
  throw new Error(`Server ${server} did not start: see its log in ${folder}`);
}

export function kill(folder, server) {
  if (!existsSync(pidFile(folder, server))) return;
  const pid = readFileSync(pidFile(folder, server), 'utf8');
  try {
    if (windows) execFileSync('taskkill', ['/pid', pid, '/t', '/f'], { stdio: 'ignore' });
    else process.kill(-Number(pid), 'SIGKILL');
  } catch {
    // Already gone.
  }
  rmSync(pidFile(folder, server));
}

// The work of the trial's agents: slow, in many small commands, and visible from outside while it goes on.
const TICK = `import { appendFileSync } from 'node:fs';
setTimeout(() => appendFileSync('ticks.txt', process.argv[2] + ' ' + new Date().toISOString() + '\\n'), 4000);
`;

const git = (...args) => execFileSync('git', args, { stdio: 'pipe', encoding: 'utf8' });

async function up(folder, settings) {
  if (!settings) throw new Error('up needs --settings <file>');
  mkdirSync(folder);
  const origin = join(folder, 'origin.git');
  git('init', '-q', '--bare', '-b', 'main', origin);
  for (const server of [1, 2]) {
    const project = join(folder, `project-${server}`);
    git('clone', '-q', origin, project);
    if (server === 1) {
      writeFileSync(join(project, 'tick.mjs'), TICK);
      git('-C', project, 'add', '.');
      git('-C', project, '-c', 'user.name=trial', '-c', 'user.email=trial@example.invalid', 'commit', '-qm', 'Start');
      git('-C', project, 'push', '-q', 'origin', 'HEAD:main');
    }
    const home = join(folder, `server-${server}`);
    mkdirSync(join(home, 'userdata'), { recursive: true });
    mkdirSync(join(home, 'workflows'));
    copyFileSync(settings, join(home, 'userdata', 'settings.json'));
    copyFileSync(join(HERE, 'crew-agent.workflow.ts'), join(home, 'workflows', 'crew-agent.ts'));
    await start(folder, server);
    const added = await t3(folder, server, ['project', 'add', project]);
    console.log(`server ${server}: ${(added.out + added.err).trim()}`);
  }
  // As a person links two machines: a code from the one, typed on the other. Agents of server 1 may then work on 2.
  const { credential } = JSON.parse((await t3(folder, 2, ['auth', 'pairing', 'create', '--json'])).out);
  const linked = await t3(folder, 1, ['environment', 'link', `http://127.0.0.1:${PORTS[2]}`, '--pairing-code', credential, '--access', 'full-access']);
  console.log((linked.out + linked.err).trim());
}

async function down(folder) {
  for (const server of [1, 2]) kill(folder, server);
  await wait(2000);
  rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, folderArg, server, ...rest] = process.argv.slice(2);
  const folder = folderArg && resolve(folderArg);
  if (command === 'up') await up(folder, parseArgs({ args: process.argv.slice(4), options: { settings: { type: 'string' } } }).values.settings);
  else if (command === 'down') await down(folder);
  else if (command === 'restart') {
    kill(folder, server);
    await start(folder, server);
  } else if (command === 't3') {
    const r = await t3(folder, server, rest, process.stdin.isTTY ? '' : readFileSync(0, 'utf8'));
    process.stdout.write(r.out);
    process.stderr.write(r.err);
    process.exitCode = r.code;
  } else {
    console.error('usage: without-a-key.mjs up|down|restart|t3 <folder> ...');
    process.exitCode = 1;
  }
}
