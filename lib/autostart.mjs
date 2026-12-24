// Starting `crew run` when the owner signs in, with what the system itself offers a user without administrator rights:
// a task in Task Scheduler on Windows, a user service of systemd on Linux. Only `crew autostart` comes here. The entry in
// the system is the only record: what is set is read back from there, never remembered by crew.
//
// On Linux it can also start with the machine, with nobody signed in (`atBoot`), for one without a screen. It is the same
// user service: systemd runs the services of a user from the start of the machine once that user "lingers". Switching that
// on is an administrator's to do, so crew says how and does not try. There crew and all its agents can also be held to a
// share of the machine: agents stay in the service's group of processes, also after `crew run` was stopped or started again.
//
// The entry names the folder crew was cloned into, whose `bin/crew.mjs` hands the command to the version in use
// (lib/versions.mjs), so it outlives a change of version.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { CrewError, sh } from './sh.mjs';

export const TASK = 'crew run';
export const UNIT = 'crew-run.service';
/** Stands in every entry crew makes. One without it, under the same name, is somebody else's and is left alone. */
const MADE = 'Made by crew autostart';
const about = (atBoot) => `${MADE}: starts crew run when ${atBoot ? 'the machine starts' : 'you sign in'}. "crew autostart off" removes it.`;
const ABOUT = about(false);

// ---- Windows: Task Scheduler --------------------------------------------------------------------------------------

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const escapeXml = (text) => text.replace(/[&<>"']/g, (c) => ENTITIES[c]);
const unescapeXml = (text) => text.replace(/&(?:amp|lt|gt|quot|apos);/g, (e) => Object.keys(ENTITIES).find((c) => ENTITIES[c] === e));
const element = (xml, name) => unescapeXml(new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? '');

/**
 * The task as Task Scheduler takes it. As XML, since the plain options of `schtasks` can only make a task for the sign-in
 * of any user, which needs an administrator, and one that is stopped after three days or on battery.
 *  - `conhost.exe --headless` gives node a console without a window. Started by itself it would open one that stays.
 *  - The half minute is for the network, which is often not there yet right after signing in.
 */
const taskXml = ({ program, args, user, home }) => `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${escapeXml(ABOUT)}</Description></RegistrationInfo>
  <Triggers><LogonTrigger><UserId>${escapeXml(user)}</UserId><Delay>PT30S</Delay></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${escapeXml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>conhost.exe</Command>
    <Arguments>${escapeXml(['--headless', ...program.map((p) => `"${p.replace(/\//g, '\\')}"`), ...args].join(' '))}</Arguments>
    <WorkingDirectory>${escapeXml(home)}</WorkingDirectory>
  </Exec></Actions>
</Task>
`;

// What `schtasks /hresult` ends with when there is no such task. Its messages are in the language of the system.
const NO_SUCH_TASK = new Set([0x80070002, 0x80070003]);

const windows = ({ run, user, home }) => ({
  where: `Task Scheduler, as "${TASK}"`,
  read() {
    const args = ['/query', '/tn', TASK, '/xml', '/hresult'];
    const r = sh('schtasks', args, { run, allowFail: true });
    if (NO_SUCH_TASK.has(r.code >>> 0)) return null;
    if (r.code !== 0) throw new CrewError(`schtasks ${args.join(' ')}\n${(r.err || r.out).trim()}`);
    const settings = /<Settings>.*?<\/Settings>/s.exec(r.out)?.[0] ?? '';
    return { ours: element(r.out, 'Description').startsWith(MADE), enabled: element(settings, 'Enabled') !== 'false', command: element(r.out, 'Arguments').replace(/^--headless /, '') };
  },
  write(program, args, options) {
    if (Object.values(options).some((v) => v)) throw new CrewError('--at-boot, --memory-gb and --cpus are for Linux with systemd; on Windows `crew run` starts when you sign in.');
    const folder = mkdtempSync(join(tmpdir(), 'crew-autostart-'));
    try {
      const file = join(folder, 'task.xml');
      writeFileSync(file, `\ufeff${taskXml({ program, args, user, home })}`, 'utf16le');
      // /f replaces the task of this name, so there is never a second one.
      sh('schtasks', ['/create', '/tn', TASK, '/xml', file, '/f'], { run });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
  remove() {
    sh('schtasks', ['/delete', '/tn', TASK, '/f'], { run });
  },
});

// ---- Linux: a user service of systemd -----------------------------------------------------------------------------

// Within a unit file `%` begins a specifier, and in what a program is given `$` a variable (not in the program's own path).
const quoted = (text) => `"${text.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
const word = (text) => quoted(text).replace(/\$/g, '$$$$');
const unquoted = (line) => line.replace(/\\(.)/g, '$1').replace(/%%/g, '%').replace(/\$\$/g, '$');

/**
 * The service. systemd knows nothing of the PATH a shell sets up, and `gh` or `git` may be only there. Stopping it ends
 * `crew run` alone: by itself systemd ends all that a service ever started, and so the agents that are at work.
 */
const unitText = ({ program: [node, script], args, path, atBoot = false, memoryGb = null, cpus = null }) => `# ${about(atBoot)}
[Unit]
Description=crew run

[Service]
Environment=${quoted(`PATH=${path}`)}
ExecStart=${[quoted(node), word(script), ...args].join(' ')}
KillMode=process
${[
  // Nobody is there to start it again. One that ends because another copy is up only tries again later.
  ...(atBoot ? ['Restart=on-failure', 'RestartSec=60'] : []),
  // Beyond it the system ends the program that asks for more, a test run say, and by itself systemd would then stop it all.
  ...(memoryGb == null ? [] : [`MemoryMax=${Math.round(memoryGb * 1024)}M`, 'MemorySwapMax=0', 'OOMPolicy=continue']),
  ...(cpus == null ? [] : [`CPUQuota=${Math.round(cpus * 100)}%`]),
].map((l) => `${l}\n`).join('')}
[Install]
WantedBy=default.target
`;

const linux = ({ run, units, path, user, uid }) => {
  const file = join(units, UNIT);
  // Without a session of its own (`su`, `sudo -u`) a user's systemd is there all the same, and only its address is not.
  if (!process.env.XDG_RUNTIME_DIR && existsSync(`/run/user/${uid}`)) process.env.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  const lingers = () => sh('loginctl', ['show-user', user, '--property=Linger'], { run, allowFail: true }).out.trim() === 'Linger=yes';
  const administrator = `sudo loginctl enable-linger ${user}`;
  const systemctl = (args, opts) => sh('systemctl', ['--user', ...args], { run, ...opts });
  return {
    where: `systemd, as the user service ${UNIT}`,
    read() {
      if (!existsSync(file)) return null;
      const text = readFileSync(file, 'utf8');
      const enabled = systemctl(['is-enabled', UNIT], { allowFail: true }).out.trim() === 'enabled';
      return { ours: text.startsWith(`# ${MADE}`), enabled, command: unquoted(/^ExecStart=(.*)$/m.exec(text)?.[1] ?? ''), ...this.boot(text) };
    },
    /** What the service says of a start with the machine and of a share of it. */
    boot(text) {
      const has = (key) => new RegExp(`^${key}=(\\d+)`, 'm').exec(text)?.[1];
      const share = { ...(has('MemoryMax') ? { memoryGb: has('MemoryMax') / 1024 } : {}), ...(has('CPUQuota') ? { cpus: has('CPUQuota') / 100 } : {}) };
      if (!text.startsWith(`# ${about(true)}`)) return share;
      return { atBoot: true, ...share, ...(lingers() ? {} : { needsAdministrator: administrator }) };
    },
    write(program, args, options) {
      if (options.atBoot && uid === 0) throw new CrewError('Run this as the ordinary user crew is to run as, not as root: its agents may do everything that user may.');
      const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
      mkdirSync(units, { recursive: true });
      writeFileSync(file, unitText({ program, args, path, ...options }));
      try {
        systemctl(['daemon-reload']);
        systemctl(['enable', UNIT]);
      } catch (e) {
        // Without systemd, or a session of the user's own with it, nothing would ever start: leave no trace of trying.
        if (before === null) rmSync(file, { force: true });
        else writeFileSync(file, before);
        if (options.atBoot && !lingers()) throw new CrewError(`Nothing was set: the systemd of ${user} is not up, since nobody is signed in as that user. An administrator switches that on once, which crew does not do itself:\n  ${administrator}\nThen run this again.\n${e.message}`);
        throw e;
      }
    },
    remove() {
      systemctl(['disable', UNIT]);
      rmSync(file, { force: true });
      systemctl(['daemon-reload']);
    },
  };
};

// ---- the command --------------------------------------------------------------------------------------------------

/** What this machine's system is asked with; `io` replaces parts of it in tests. */
function systemOf({ platform = process.platform, ...io } = {}) {
  const home = homedir();
  const all = { run: undefined, home, path: process.env.PATH ?? '', units: join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user'), ...io };
  if (platform === 'win32') return windows({ user: [process.env.USERDOMAIN, userInfo().username].filter(Boolean).join('\\'), ...all });
  if (platform === 'linux') return linux({ user: userInfo().username, uid: process.getuid?.(), ...all });
  throw new CrewError(`crew can start by itself on Windows and on Linux, not on this system (${platform}).`);
}

/** The flags of `crew autostart on` that are about the entry itself, checked: `{ atBoot, memoryGb, cpus }`, null for no limit. */
export function entryOptions(flags) {
  const amount = (name) => {
    if (flags[name] === undefined) return null;
    const n = typeof flags[name] === 'string' ? Number(flags[name]) : NaN;
    if (!(n >= 0.1)) throw new CrewError(`--${name} takes a number, 0.1 or more; got "${flags[name] === true ? '' : flags[name]}".`);
    return n;
  };
  return { atBoot: Boolean(flags['at-boot']), memoryGb: amount('memory-gb'), cpus: amount('cpus') };
}

/** What `crew run` is started with, from the flags of `crew autostart on`: each other one is handed on as it was given. */
export function runArgs({ 'at-boot': _, 'memory-gb': __, cpus: ___, ...flags }) {
  const args = ['run', ...Object.entries(flags).flatMap(([k, v]) => (v === true ? [`--${k}`] : [`--${k}`, v]))];
  const odd = args.find((a) => !/^[\w./-]+$/.test(a));
  if (odd !== undefined) throw new CrewError(`"${odd}" cannot be handed on to \`crew run\`: only letters, digits and . / _ - can.`);
  return args;
}

/** What is set now, as the system tells it. */
export function autostartState(io) {
  const system = systemOf(io);
  const entry = system.read();
  if (!entry) return { set: false };
  if (!entry.ours) return { set: false, why: `There is an entry of this name that crew did not make: ${system.where}.` };
  const { ours: _, enabled: __, command, ...more } = entry;
  const about = { where: system.where, starts: command.replace(/^.*?crew\.mjs" /, 'crew '), command, ...more };
  return entry.enabled ? { set: true, ...about } : { set: false, why: 'The entry is there, but it was disabled in the system itself.', ...about };
}

function refuseOthers(system) {
  const entry = system.read();
  if (entry && !entry.ours) throw new CrewError(`There is already an entry crew did not make: ${system.where}. crew leaves it as it is. Rename or remove it yourself first.`);
  return entry;
}

/**
 * Makes the crew in folder `checkout` start with `args` at every sign-in, or with `options.atBoot` at every start of the
 * machine, in place of what was set before. `options` as `entryOptions` gives them.
 */
export function autostartOn(checkout, args, { node = process.execPath, options = {}, ...io } = {}) {
  const system = systemOf(io);
  refuseOthers(system);
  system.write([node, `${checkout}/bin/crew.mjs`], args, options);
  return autostartState(io);
}

/** Undoes that. A `crew run` that is up is not stopped. */
export function autostartOff(io) {
  const system = systemOf(io);
  const entry = refuseOthers(system);
  if (entry) system.remove();
  return { set: false, removed: Boolean(entry) };
}
