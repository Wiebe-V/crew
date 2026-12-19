// `crew overview`: every project this machine has a record for, at once, for an owner who runs several. Collecting
// the facts talks to GitHub and happens in bin/crew.mjs; what they mean and how they read is decided here, by pure
// functions, so each case can be tested without a repository.

// The limits a project can have, in the order they are shown, with the key `crew limit` keeps each under on this
// machine and the words for it.
const LIMITS = [
  ['maxWorkers', 'workers'],
  ['maxReviewers', 'reviewers'],
  ['maxAgents', 'agents in total'],
  ['maxStartsPerDay', 'tasks started per 24 hours'],
];

/**
 * One project's row, from what was collected for it: its record on this machine, its config, its board (`snap`, see
 * lib/snapshot.mjs), the plan for that board (lib/plan.mjs) and how many issues carry notes for the manager.
 */
export function projectRow({ record, cfg, snap, p, needsALook }) {
  const tasks = snap.issues.filter((i) => i.kind === 'task');
  const count = (state) => tasks.filter((t) => t.state === state).length;
  return {
    repo: record.repo,
    folder: record.folder ?? null,
    error: null,
    configMissing: Boolean(cfg.missing),
    paused: p.paused ?? null,
    // Each limit in force, the project's own value, and whether this machine tightened it below that.
    limits: Object.fromEntries(
      LIMITS.map(([key]) => [key, { value: p.limits.inForce[key] ?? null, project: cfg[key] ?? null, tightenedHere: p.limits.tightenedHere.includes(key) }]),
    ),
    dailyCap: { startsLast24h: p.running.startsLast24h, reached: p.limits.atDailyCap, nextStartAt: p.limits.nextStartAt ?? null },
    running: { workers: p.running.workers, reviewers: p.running.reviewers, afterMerge: p.running.afterMerge, agents: p.running.agents },
    // Every `crew next` writes the project's count into its record, so the time of that count is the engine's last tick.
    lastTick: record.running?.at ?? null,
    tasks: { ready: count('ready'), readyWaiting: p.queue.waitingOnDependencies, blocked: count('blocked'), inReview: count('in-review') },
    questions: snap.issues.filter((i) => i.labels.includes('needs-owner')).map((q) => ({ number: q.number, title: q.title })),
    needsALook,
  };
}

/** The row of a project that could not be read, with why. */
export const unreadableRow = (record, reason) => ({ repo: record.repo, folder: record.folder ?? null, error: reason });

const utc = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** How long ago, in the largest unit that reads naturally. */
function ago(iso, now) {
  const minutes = Math.round((Date.parse(now) - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return 'at an unknown time';
  if (minutes < 1) return 'just now';
  if (minutes < 120) return `${plural(minutes, 'minute')} ago`;
  if (minutes < 48 * 60) return `${plural(Math.round(minutes / 60), 'hour')} ago`;
  return `${plural(Math.round(minutes / 1440), 'day')} ago`;
}

function limitsLine(limits) {
  const words = LIMITS.map(([key, word]) => {
    const l = limits[key];
    const value = `${word} ${l.value ?? 'none'}`;
    return l.tightenedHere ? `${value} (set on this machine; the project's own: ${l.project ?? 'none'})` : value;
  });
  return `Limits: ${words.join(', ')}`;
}

/** The machine's block: its limit across projects, what runs, and counts too old to be believed. */
function machineBlock(machine, now) {
  const lines = [`This machine · ${utc(now)}`];
  const running = `${plural(machine.running, 'agent')} running across its projects`;
  if (machine.maxAgents == null) lines.push(`  No limit on agents across projects. ${running}.`);
  else if (machine.running >= machine.maxAgents) {
    lines.push(`  Limit across projects: ${machine.maxAgents} agents. ${running}: at the limit, so no project starts a new agent until one finishes.`);
  } else lines.push(`  Limit across projects: ${machine.maxAgents} agents. ${running}, room for ${machine.maxAgents - machine.running} more.`);
  for (const s of machine.stale ?? []) {
    lines.push(`  Not counted: ${s.repo} last counted ${plural(s.agents, 'agent')} ${s.at ? `at ${utc(s.at)}` : 'at an unknown time'}; its engine is not ticking.`);
  }
  return lines;
}

function projectBlock(row, now) {
  if (row.error) return [row.repo, `  Could not be read: ${row.error}`];
  const lines = [row.repo];
  if (row.paused) {
    lines.push(`  PAUSED on this machine${row.paused.at ? ` since ${utc(row.paused.at)}` : ''}${row.paused.reason ? `: ${row.paused.reason}` : ''}. No agent is started; approved work still merges.`);
  }
  if (row.configMissing) lines.push('  No .crew/config.json: the default limits apply.');
  lines.push(`  ${limitsLine(row.limits)}`);
  if (row.dailyCap.reached) {
    lines.push(`  At its daily cap: ${plural(row.dailyCap.startsLast24h, 'task')} started in the last 24 hours. The next may start at ${utc(row.dailyCap.nextStartAt)}.`);
  }
  const r = row.running;
  const of = (n, key) => (row.limits[key].value == null ? `${n}` : `${n}/${row.limits[key].value}`);
  lines.push(`  Running: workers ${of(r.workers, 'maxWorkers')}, reviewers ${of(r.reviewers, 'maxReviewers')}, after-merge ${r.afterMerge}; ${of(r.agents, 'maxAgents')} agents in total`);
  lines.push(row.lastTick ? `  Engine last ticked ${utc(row.lastTick)}, ${ago(row.lastTick, now)}` : '  The engine has not ticked on this machine.');
  const t = row.tasks;
  lines.push(`  Tasks: ${t.ready} ready${t.readyWaiting ? ` (${t.readyWaiting} waiting for something)` : ''}, ${t.blocked} blocked, ${t.inReview} in review`);
  if (row.questions.length) {
    lines.push(`  Waiting on the owner (${row.questions.length})`, ...row.questions.map((q) => `    #${q.number} ${q.title}`));
  } else lines.push('  Nothing waits on the owner.');
  if (row.needsALook) lines.push(`  Needs a look: ${plural(row.needsALook, 'issue')} with notes for the manager`);
  return lines;
}

/**
 * The overview in words: `machine` is `{ maxAgents, running, stale }` (see `agentsOnMachine` in bin/crew.mjs),
 * `projects` the rows above, `now` an ISO time.
 */
export function overviewText({ machine, projects, now }) {
  const blocks = [machineBlock(machine, now), ...projects.map((row) => projectBlock(row, now))];
  if (!projects.length) blocks.push(['This machine has no record of any project yet. A project gets one the first time a crew command runs in it.']);
  return blocks.map((b) => b.join('\n')).join('\n\n');
}
