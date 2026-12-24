// Loaded before crew in a test (`node --import`): every `gh` it starts becomes testing/fake-github.mjs. `git` stays the
// real one. The machine is a roomy one (testing/roomy.mjs), and it has T3 Code, whatever the one running the tests has:
// `noT3` (testing/fake-github.mjs) gives the environment of one without. crew only looks whether the file is there; a test that calls `t3` names its own.
import './roomy.mjs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

if (!process.env.FAKE_NO_T3) process.env.T3CODE_CLI_PATH ??= fileURLToPath(new URL('./fake-t3.mjs', import.meta.url));

const FAKE = fileURLToPath(new URL('./fake-github.mjs', import.meta.url));
for (const name of ['spawn', 'spawnSync']) {
  const real = cp[name];
  cp[name] = (cmd, args, opts) => {
    // No test may start an agent of the Claude Code of whoever runs it: one with a stand-in says where its sessions are.
    if ((/claude(\.exe)?$/.test(cmd) || (cmd === 'cmd.exe' && /claude\.cmd/.test(args.at(-1)))) && !process.env.FAKE_CLAUDE_SESSIONS) throw new Error('A test was about to run the real `claude`.');
    // FAKE_NO_GH: a machine where `gh` was never installed.
    if (cmd === 'gh' && process.env.FAKE_NO_GH) return real('gh-that-is-not-there', args, opts);
    return cmd === 'gh' ? real(process.execPath, [FAKE, ...args], opts) : real(cmd, args, opts);
  };
}
syncBuiltinESMExports();
