// One call on an agent of Claude Code (lib/claude.mjs) in a process of its own, as each round of `crew run` is one. Not a
// test itself. `node testing/claude-call.mjs '<JSON>'` with `{ options, call, given }` prints what the call gave, or
// `crew: ` and why it was refused.
import { claudeAgents } from '../lib/claude.mjs';
import { CrewError } from '../lib/sh.mjs';

const { options, call, given } = JSON.parse(process.argv[2]);
try {
  const answer = await claudeAgents(options)[call](given);
  process.stdout.write(JSON.stringify(answer ?? null), () => process.exit(0));
} catch (e) {
  if (!(e instanceof CrewError)) throw e;
  process.stderr.write(`crew: ${e.message}\n`, () => process.exit(1));
}
