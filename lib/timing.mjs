// `--timing`: what a crew command asked GitHub and git, and how long each took. Printed on standard error, so the
// command's own output on standard output stays as it is.

const seconds = (ms) => `${(ms / 1000).toFixed(2)}s`;

/**
 * A command on one short line. A GraphQL query is named by its operation (or its first words), and any long value is
 * cut: a query or a body is hundreds of characters that say nothing about where the time went.
 */
export function describeRequest(cmd, args) {
  const parts = args.map((a) => {
    const query = /^query=\s*(?:(?:query|mutation)\b\s*)?(\w+)?([\s\S]*)$/.exec(a);
    if (query) return query[1] ? `query=${query[1]}` : `query=${query[2].replace(/\s+/g, ' ').trim().slice(0, 40)}…`;
    const one = a.replace(/\s+/g, ' ');
    return one.length > 60 ? `${one.slice(0, 57)}…` : one;
  });
  return [cmd, ...parts].join(' ');
}

/**
 * The report `--timing` prints: one line per request, in the order they started, with when it started (from the start
 * of the command), how long it took, how many tries it needed and `[app]` when it was made as crew's own GitHub App
 * (lib/identity.mjs); then the total. `entries` are what `setTiming` in
 * lib/sh.mjs is told.
 */
export function timingReport(entries, start, end) {
  const lines = [...entries]
    .sort((a, b) => a.start - b.start)
    .map((e) => `crew: timing +${seconds(e.start - start)} ${seconds(e.end - e.start).padStart(7)}${e.tries > 1 ? ` (${e.tries} tries)` : ''}${e.app ? ' [app]' : ''}  ${describeRequest(e.cmd, e.args)}`);
  return [...lines, `crew: timing total ${seconds(end - start)} for ${entries.length} request(s)`].join('\n');
}
