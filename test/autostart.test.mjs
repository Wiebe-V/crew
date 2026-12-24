// `crew autostart`: what is set up in the system, on Windows and on Linux, and that undoing it takes away that and no
// more. The system's own commands are stand-ins (testing/fake-system.mjs); nothing here touches the machine's.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew autostart-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
process.env.CREW_HOME = join(dir, 'home');

const { TASK, UNIT, autostartOff, autostartOn, autostartState, entryOptions, runArgs } = await import('../lib/autostart.mjs');
const { fakeSystem } = await import('../testing/fake-system.mjs');
const { KIT } = await import('../lib/briefs.mjs');

const ARGS = ['run', '--dry-run', '--repo', 'acme/tools'];
let machines = 0;

/** A made-up machine; `text()` is the one entry crew makes, `all()` every entry there is. */
function machine(platform) {
  const root = join(dir, `${platform} ${(machines += 1)}`);
  const system = fakeSystem(join(root, 'system'));
  const units = join(root, 'units');
  mkdirSync(units);
  const io = { platform, run: system.run, user: 'DESK\\Ann & Bo', home: 'C:\\Users\\Ann & Bo', units, path: '/opt/my tools:/usr/bin' };
  const file = platform === 'win32' ? join(root, 'system', `${TASK}.xml`) : join(units, UNIT);
  return { io, file, text: () => readFileSync(file, 'utf8'), all: () => [...system.entries(), ...readdirSync(units)].sort() };
}

const KITS = {
  win32: { node: 'C:\\Program Files\\nodejs\\node.exe', checkout: 'C:/My Tools/crew & co', script: 'C:\\My Tools\\crew & co\\bin\\crew.mjs', other: 'Backup.xml', mine: [`${TASK}.xml`] },
  linux: { node: '/opt/my node/bin/node', checkout: '/home/ann/my tools/crew', script: '/home/ann/my tools/crew/bin/crew.mjs', other: 'backup.service.enabled', mine: [UNIT, `${UNIT}.enabled`] },
};

for (const [platform, kit] of Object.entries(KITS)) {
  describe(platform, () => {
    const on = (m, args = ARGS) => autostartOn(kit.checkout, args, { node: kit.node, ...m.io });
    const command = `"${kit.node}" "${kit.script}" run --dry-run --repo acme/tools`;

    test('it is set with a space in the paths, and can be seen with what it starts', () => {
      const m = machine(platform);
      assert.deepEqual(autostartState(m.io), { set: false });
      const state = on(m);
      assert.equal(state.set, true);
      assert.equal(state.command, command);
      assert.equal(state.starts, 'crew run --dry-run --repo acme/tools');
      assert.deepEqual(autostartState(m.io), state);
      assert.deepEqual(m.all(), kit.mine);
    });

    test('a second time leaves one entry, with what was asked last', () => {
      const m = machine(platform);
      on(m);
      on(m, ['run', '--dry-run', '--once']);
      assert.deepEqual(m.all(), kit.mine);
      assert.equal(autostartState(m.io).starts, 'crew run --dry-run --once');
    });

    test('undoing removes that entry and no other, and does nothing where there is none', () => {
      const m = machine(platform);
      const other = join(m.file, '..', '..', 'system', kit.other);
      writeFileSync(other, 'not ours');
      assert.deepEqual(autostartOff(m.io), { set: false, removed: false });
      on(m);
      assert.deepEqual(autostartOff(m.io), { set: false, removed: true });
      assert.deepEqual(m.all(), [kit.other]);
      assert.equal(readFileSync(other, 'utf8'), 'not ours');
      assert.deepEqual(autostartState(m.io), { set: false });
    });

    test('an entry of the same name that crew did not make is neither replaced nor removed', () => {
      const m = machine(platform);
      writeFileSync(m.file, '<Description>my own</Description>');
      assert.equal(autostartState(m.io).set, false);
      assert.match(autostartState(m.io).why, /crew did not make/);
      assert.throws(() => on(m), /crew did not make/);
      assert.throws(() => autostartOff(m.io), /crew did not make/);
      assert.equal(m.text(), '<Description>my own</Description>');
    });
  });
}

test('Windows: for this user only, without more rights, a window or an end', () => {
  const m = machine('win32');
  autostartOn(KITS.win32.checkout, ARGS, { node: KITS.win32.node, ...m.io });
  const xml = m.text();
  assert.match(xml, /<LogonTrigger><UserId>DESK\\Ann &amp; Bo<\/UserId>/);
  assert.match(xml, /<RunLevel>LeastPrivilege</);
  assert.match(xml, /<Command>conhost\.exe<\/Command>\s*<Arguments>--headless "C:\\Program Files\\nodejs\\node\.exe" "C:\\My Tools\\crew &amp; co\\bin\\crew\.mjs" run /);
  assert.match(xml, /<ExecutionTimeLimit>PT0S</);
  assert.match(xml, /<StopIfGoingOnBatteries>false</);
  // Switched off in Task Scheduler, it is still there but starts nothing.
  writeFileSync(m.file, xml.replace('<Settings>', '<Settings><Enabled>false</Enabled>'));
  assert.equal(autostartState(m.io).set, false);
  assert.match(autostartState(m.io).why, /disabled/);
});

test('Windows: an answer other than "no such task" is an error, not "not set"', () => {
  const run = () => ({ status: 0x80070005, stdout: '', stderr: 'Access is denied.' });
  assert.throws(() => autostartState({ platform: 'win32', run }), /Access is denied/);
});

test('Linux: the service has the PATH it was set up with, and special characters stay what they are', () => {
  const m = machine('linux');
  const state = autostartOn('/home/ann/50% $HOME', ARGS, { node: '/usr/bin/node', ...m.io });
  assert.match(m.text(), /^Environment="PATH=\/opt\/my tools:\/usr\/bin"$/m);
  assert.match(m.text(), /^ExecStart="\/usr\/bin\/node" "\/home\/ann\/50%% \$\$HOME\/bin\/crew\.mjs" run /m);
  assert.match(m.text(), /^WantedBy=default\.target$/m);
  // Else systemd would end the agents crew run started when it is stopped.
  assert.match(m.text(), /^\[Service\]\n(?:.+\n)*KillMode=process$/m);
  assert.equal(state.command, '"/usr/bin/node" "/home/ann/50% $HOME/bin/crew.mjs" run --dry-run --repo acme/tools');
});

test('Linux: where systemd cannot be reached, nothing is left behind', () => {
  const m = machine('linux');
  const run = () => ({ status: 1, stdout: '', stderr: 'Failed to connect to bus' });
  assert.throws(() => autostartOn('/crew', ARGS, { ...m.io, run }), /Failed to connect to bus/);
  assert.deepEqual(m.all(), []);
});

describe('Linux: with the machine, and nobody signed in', () => {
  const boot = (m, more = {}, io = {}) => autostartOn('/home/ann/my tools/crew', ['run'], { node: '/usr/bin/node', options: { atBoot: true, ...more }, ...m.io, uid: 1000, user: 'ann', ...io });
  const lingers = (m) => writeFileSync(join(m.file, '..', '..', 'system', 'linger'), '');

  test('it is set as a service of the user, twice leaves one entry, and undoing removes that one and no other', () => {
    const m = machine('linux');
    lingers(m);
    const other = join(m.file, '..', 'backup.service');
    writeFileSync(other, 'not ours');
    const state = boot(m);
    assert.deepEqual([state.set, state.atBoot, state.needsAdministrator], [true, true, undefined]);
    assert.equal(state.command, '"/usr/bin/node" "/home/ann/my tools/crew/bin/crew.mjs" run');
    assert.match(m.text(), /^# Made by crew autostart: starts crew run when the machine starts\./);
    assert.match(m.text(), /^\[Service\]\n(?:.+\n)*KillMode=process\nRestart=on-failure\nRestartSec=60\n\n\[Install\]\nWantedBy=default\.target$/m);
    const all = m.all();
    boot(m, { memoryGb: 2 });
    assert.deepEqual(m.all(), all);
    assert.equal(autostartState(m.io).memoryGb, 2);
    assert.deepEqual(autostartOff(m.io), { set: false, removed: true });
    assert.deepEqual([m.all(), readFileSync(other, 'utf8')], [['backup.service', 'linger'], 'not ours']);
  });

  test('the step that needs an administrator is printed, never done, and root itself is refused', () => {
    const m = machine('linux');
    const ran = [];
    const run = (cmd, args) => (ran.push([cmd, ...args].join(' ')), m.io.run(cmd, args));
    assert.equal(boot(m, {}, { run }).needsAdministrator, 'sudo loginctl enable-linger ann');
    assert.deepEqual(ran.filter((c) => /sudo|enable-linger/.test(c)), []);
    const away = machine('linux');
    const noBus = (cmd, args) => (cmd === 'systemctl' ? { status: 1, stdout: '', stderr: 'Failed to connect to bus' } : away.io.run(cmd, args));
    assert.throws(() => boot(away, {}, { run: noBus }), /Nothing was set.*nobody is signed in.*\n {2}sudo loginctl enable-linger ann\n/s);
    assert.throws(() => boot(away, {}, { uid: 0 }), /not as root/);
    assert.deepEqual(away.all(), []);
  });

  test('crew and its agents can be held to a share of the machine, also when it starts at sign-in', () => {
    const m = machine('linux');
    const state = autostartOn('/crew', ['run'], { options: entryOptions({ 'memory-gb': '1.5', cpus: '2.5' }), ...m.io });
    assert.deepEqual([state.atBoot, state.memoryGb, state.cpus], [undefined, 1.5, 2.5]);
    // Beyond it the system ends one program, and does not swap; by itself systemd would stop the whole service.
    assert.match(m.text(), /^MemoryMax=1536M\nMemorySwapMax=0\nOOMPolicy=continue\nCPUQuota=250%\n/m);
    for (const flags of [{ cpus: true }, { 'memory-gb': 'much' }, { cpus: '0' }]) assert.throws(() => entryOptions(flags), /takes a number, 0\.1 or more/);
    // They are about the entry, and not handed on.
    assert.deepEqual(runArgs({ 'at-boot': true, 'memory-gb': '2', cpus: '1', repo: 'acme/tools' }), ['run', '--repo', 'acme/tools']);
    assert.throws(() => autostartOn('C:/crew', ['run'], { options: entryOptions({ 'at-boot': true }), ...machine('win32').io }), /for Linux with systemd/);
  });

  test('the memory that is free is what is left of that share', async () => {
    const { shareLeft } = await import('../lib/state.mjs');
    const read = (files) => (path) => {
      if (files[path] === undefined) throw new Error('ENOENT');
      return files[path];
    };
    const at = '/sys/fs/cgroup/user.slice/crew-run.service';
    const files = { '/proc/self/cgroup': '0::/user.slice/crew-run.service\n', [`${at}/memory.max`]: '8000\n', [`${at}/memory.current`]: '5000\n', [`${at}/memory.stat`]: 'anon 1\ninactive_file 1000\n' };
    assert.deepEqual(shareLeft(read(files)), { most: 8000, left: 4000 });
    assert.equal(shareLeft(read({ ...files, [`${at}/memory.max`]: 'max\n' })), null);
    // The tightest of the groups it is in.
    const above = { '/sys/fs/cgroup/user.slice/memory.max': '6000', '/sys/fs/cgroup/user.slice/memory.current': '5500', '/sys/fs/cgroup/user.slice/memory.stat': '' };
    assert.deepEqual(shareLeft(read({ ...files, ...above })), { most: 6000, left: 500 });
    assert.equal(shareLeft(read({})), null);
  });
});

test('another system is refused, and so is an option that would need quoting', () => {
  assert.throws(() => autostartState({ platform: 'darwin' }), /not on this system/);
  assert.deepEqual(runArgs({ 'dry-run': true, repo: 'acme/tools' }), ARGS);
  assert.throws(() => runArgs({ 'dry-run': true, repo: 'a" & b' }), /cannot be handed on/);
});

// ---- the command itself -------------------------------------------------------------------------------------------

test('crew autostart names the folder crew was cloned into, not the folder of the version in use', { skip: !['win32', 'linux'].includes(process.platform) }, async () => {
  const home = join(dir, 'crew home');
  const checkout = join(dir, 'a checkout');
  const version = join(home, 'versions', 'v1.0.0');
  for (const to of [checkout, version]) for (const f of ['bin', 'lib', 'roles', 'package.json']) cpSync(join(KIT, f), join(to, f), { recursive: true });
  writeFileSync(join(home, 'version.json'), JSON.stringify({ checkout: checkout.replace(/\\/g, '/'), current: 'v1.0.0', before: [], at: null }));
  const env = { ...process.env, CREW_HOME: home, FAKE_SYSTEM: join(dir, 'cli system'), XDG_CONFIG_HOME: join(dir, 'config') };
  const preload = new URL('../testing/fake-system.mjs', import.meta.url).href;
  const crew = (kit, ...args) => new Promise((resolve) => execFile(process.execPath, ['--import', preload, join(kit, 'bin', 'crew.mjs'), 'autostart', ...args], { cwd: dir, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, err, json: () => JSON.parse(out) })));

  // Given to the checkout, which hands it to the version, and to the version itself, as an agent does.
  for (const kit of [checkout, version]) {
    const r = await crew(kit, 'on', '--dry-run', '--repo', 'acme/tools');
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().command, `"${process.execPath}" "${join(checkout, 'bin', 'crew.mjs')}" run --dry-run --repo acme/tools`);
  }
  assert.match((await crew(checkout, 'on', '--dry-run')).json().note, /only prints.*every project/);
  assert.equal((await crew(checkout)).json().starts, 'crew run --dry-run');

  // With real agents: the same, and it says what that needs.
  const real = (await crew(checkout, 'on', '--repo', 'acme/tools')).json();
  assert.equal(real.command, `"${process.execPath}" "${join(checkout, 'bin', 'crew.mjs')}" run --repo acme/tools`);
  assert.match(real.note, /With real agents it runs acme\/tools, .*crew engine --run-by program/);
  assert.equal((await crew(checkout, 'on')).json().starts, 'crew run');
  assert.match((await crew(checkout)).json().starts, /^crew run$/);
  assert.match((await crew(checkout, 'of')).err, /Usage: crew autostart/);
  assert.deepEqual((await crew(checkout, 'off')).json(), { set: false, removed: true });
  assert.deepEqual((await crew(checkout)).json(), { set: false });
  assert.equal(existsSync(join(dir, 'config', 'systemd', 'user', UNIT)), false);
});

test('the README and crew help say how to set it up, see it and undo it', () => {
  const readme = readFileSync(`${KIT}/README.md`, 'utf8');
  const help = readFileSync(`${KIT}/bin/crew.mjs`, 'utf8');
  for (const line of ['`crew autostart on`', '`crew autostart on --dry-run`', '`crew autostart`', '`crew autostart off`']) assert.ok(readme.includes(line), line);
  for (const line of ['  autostart  ', '  autostart on [--dry-run]', '  autostart off  ']) assert.ok(help.includes(line), line);
});
