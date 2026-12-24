// The system's own commands for starting a program at sign-in (`schtasks`, `systemctl --user`, `loginctl`), as lib/autostart.mjs calls
// them, answering the way they did when they were tried. What is set lives in a folder, so no test ever touches the
// machine's own. Used in two ways: `fakeSystem(folder)` within a test, and loaded before crew (`node --import`) with
// FAKE_SYSTEM naming the folder.
import cp from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const fail = (status, stderr) => ({ status, stdout: '', stderr });
const after = (args, flag) => args[args.indexOf(flag) + 1];

/** Task Scheduler keeps each task as XML, and gives it back with quotes as they are. */
function schtasks(folder, args) {
  const file = join(folder, `${after(args, '/tn')}.xml`);
  if (args[0] === '/create') {
    if (existsSync(file) && !args.includes('/f')) return fail(1, 'ERROR: the task exists.');
    writeFileSync(file, readFileSync(after(args, '/xml'), 'utf16le').replace(/^\ufeff/, '').replace(/&quot;/g, '"'));
    return ok();
  }
  if (!existsSync(file)) return fail(args.includes('/hresult') ? 0x80070002 : 1, 'FOUT: Het systeem kan het opgegeven bestand niet vinden.');
  if (args[0] === '/query') return ok(readFileSync(file, 'utf8'));
  if (args[0] === '/delete' && args.includes('/f')) return rmSync(file), ok();
  return fail(1, `unexpected: schtasks ${args.join(' ')}`);
}

/** systemd keeps which services are enabled apart from their files. */
function systemctl(folder, [user, verb, unit]) {
  if (user !== '--user') return fail(1, 'Access denied');
  const file = join(folder, `${unit}.enabled`);
  if (verb === 'daemon-reload') return ok();
  if (verb === 'enable') return writeFileSync(file, ''), ok();
  if (verb === 'disable') return rmSync(file, { force: true }), ok();
  if (verb === 'is-enabled') return existsSync(file) ? ok('enabled\n') : { ...fail(1, ''), stdout: 'disabled\n' };
  return fail(1, `unexpected: systemctl ${verb}`);
}

/** Whether a user's services run with nobody signed in: a file `linger` in the folder says so. */
const loginctl = (folder, args) => (args[0] === 'show-user' ? ok(`Linger=${existsSync(join(folder, 'linger')) ? 'yes' : 'no'}\n`) : fail(1, `unexpected: loginctl ${args.join(' ')}`));

export function fakeSystem(folder) {
  mkdirSync(folder, { recursive: true });
  const run = (cmd, args) => {
    if (cmd === 'schtasks') return schtasks(folder, args);
    if (cmd === 'systemctl') return systemctl(folder, args);
    if (cmd === 'loginctl') return loginctl(folder, args);
    throw new Error(`not a command of the system: ${cmd}`);
  };
  return { run, entries: () => readdirSync(folder).sort() };
}

if (process.env.FAKE_SYSTEM) {
  const { run } = fakeSystem(process.env.FAKE_SYSTEM);
  const real = cp.spawnSync;
  cp.spawnSync = (cmd, args, opts) => (['schtasks', 'systemctl', 'loginctl'].includes(cmd) ? run(cmd, args) : real(cmd, args, opts));
  syncBuiltinESMExports();
}
