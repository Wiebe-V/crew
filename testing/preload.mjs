// Loaded before crew in a test (`node --import`): every `gh` it starts becomes testing/fake-github.mjs. `git` stays the
// real one. The machine is a roomy one (testing/roomy.mjs).
import './roomy.mjs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const FAKE = fileURLToPath(new URL('./fake-github.mjs', import.meta.url));
for (const name of ['spawn', 'spawnSync']) {
  const real = cp[name];
  cp[name] = (cmd, args, opts) => (cmd === 'gh' ? real(process.execPath, [FAKE, ...args], opts) : real(cmd, args, opts));
}
syncBuiltinESMExports();
