// Loaded before crew in a test (`node --import`): every `gh` it starts becomes testing/fake-github.mjs. `git` stays the
// real one. This machine has plenty of memory and disk, or FAKE_FREE_GB of memory, whatever the one running the tests has.
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const FAKE = fileURLToPath(new URL('./fake-github.mjs', import.meta.url));
for (const name of ['spawn', 'spawnSync']) {
  const real = cp[name];
  cp[name] = (cmd, args, opts) => (cmd === 'gh' ? real(process.execPath, [FAKE, ...args], opts) : real(cmd, args, opts));
}
os.freemem = () => Number(process.env.FAKE_FREE_GB ?? 32) * 1e9;
os.totalmem = () => 64e9;
fs.statfsSync = () => ({ bavail: 200e9 / 4096, bsize: 4096 });
syncBuiltinESMExports();
