// The planner: given a snapshot of the board, decide what the engine should do now.
// Pure on purpose. The engine is a language model with no memory between ticks, so every decision that can be
// made by rule is made here, where it is the same every time and can be tested.

const MINUTE = 60_000;
const minutesSince = (now, iso) => (iso ? Math.round((now - Date.parse(iso)) / MINUTE) : null);
const last = (list) => (list.length ? list[list.length - 1] : null);
const short = (sha) => String(sha ?? '').slice(0, 7);

/** green: all required checks passed · pending: one has not finished or not appeared · failed: one failed. */
export function requiredChecksState(pr, required = []) {
  const failed = [];
  let pending = false;
  for (const name of required) {
    const c = pr.checks.find((x) => x.name === name);
    if (!c || c.state === 'pending') pending = true;
    else if (c.state === 'failed') failed.push(name);
  }
  return { state: failed.length ? 'failed' : pending ? 'pending' : 'green', failed };
}

const DAY = 24 * 60 * MINUTE;
const tighter = (project, machine) => (machine == null ? (project ?? null) : project == null ? machine : Math.min(project, machine));

/**
 * The limits in force: the project's (`.crew/config.json`), each tightened by what the owner set on this machine with
 * `crew limit`. A machine value can only tighten: a project's config says what it intends, the machine what it can
 * take today, and neither should be overruled upwards by the other. null means no limit.
 */
export function limitsInForce(cfg, machineLimits = null) {
  const m = machineLimits ?? {};
  return {
    maxWorkers: tighter(cfg.maxWorkers, m.workers),
    maxReviewers: tighter(cfg.maxReviewers, m.reviewers),
    maxAgents: tighter(cfg.maxAgents, m.agents),
    maxStartsPerDay: tighter(cfg.maxStartsPerDay, m.startsPerDay),
  };
}

const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export function plan(snap, cfg) {
  const now = Date.parse(snap.now);
  const notes = [];
  // What this machine holds for the project (lib/state.mjs): limits set on the spot, a pause, the starts it recorded.
  const machine = snap.machine ?? {};
  const lim = limitsInForce(cfg, machine.limits);
  const paused = machine.paused ?? null;
  // Notes about what is held back from starting. While paused they are beside the point: nothing starts anyway.
  const holdNotes = [];
  const out = { merge: [], rework: [], review: [], afterMerge: [], release: [], start: [], check: [], escalate: [], ask: [] };

  const tasks = snap.issues.filter((i) => i.kind === 'task');
  const taskByNumber = new Map(tasks.map((t) => [t.number, t]));
  const runsOf = (n) => snap.runs[n] ?? [];
  const workerRun = (n) => last(runsOf(n).filter((r) => r.role === 'worker' || r.role === 'rework'));

  // One open pull request per task. Anything else is not the crew's to touch.
  const prByIssue = new Map();
  for (const pr of snap.prs) {
    if (pr.fork) {
      // Reviewing means checking the code out and running it. Code from a fork is a stranger's code.
      notes.push(`Pull request #${pr.number} comes from a fork. crew never runs or merges code from outside the repository: a person has to look at it.`);
    } else if (pr.issue == null || !taskByNumber.has(pr.issue)) {
      notes.push(`Pull request #${pr.number} is not linked to an open task; the crew leaves it alone.`);
    } else if (prByIssue.has(pr.issue)) {
      notes.push(`Task #${pr.issue} has two open pull requests (#${prByIssue.get(pr.issue).number} and #${pr.number}); the crew uses the first.`);
    } else prByIssue.set(pr.issue, pr);
  }

  let reviewing = 0;
  const reviewQueue = [];

  for (const [issue, pr] of prByIssue) {
    const task = taskByNumber.get(issue);
    if (pr.isDraft || task.state === 'blocked') continue;

    const run = workerRun(issue);
    const base = { pr: pr.number, issue, title: task.title };

    // A rework was handed out for exactly this commit and nothing was pushed since: the worker is still on it.
    if (task.state === 'in-progress' && run?.role === 'rework' && run.sha === pr.sha) {
      const age = minutesSince(now, run.at);
      if (age > cfg.workerTimeoutMinutes) {
        const tries = runsOf(issue).filter((r) => r.role === 'rework' && r.sha === pr.sha).length;
        if (tries >= 2) {
          out.escalate.push({ do: 'escalate', ...base, reason: `Two attempts to rework pull request #${pr.number} produced no new commit.` });
        } else {
          out.rework.push({ do: 'rework', ...base, reason: run.reason ?? 'review', fresh: true, thread: null, why: `The rework started ${age} minutes ago and nothing was pushed.` });
        }
      }
      continue;
    }

    const checks = requiredChecksState(pr, cfg.requiredChecks);
    const thread = run?.thread ?? null;

    if (checks.state === 'failed') {
      out.rework.push({ do: 'rework', ...base, reason: 'checks', detail: `Failed: ${checks.failed.join(', ')}`, thread });
      continue;
    }

    const state = pr.review?.state ?? null;
    if (state === null || state === 'ERROR' || state === 'EXPECTED') {
      // No verdict on this commit yet. Wait for CI first: a review of a red build is wasted.
      if (checks.state === 'green') reviewQueue.push({ do: 'review', ...base, sha: pr.sha, round: pr.verdicts.length + 1 });
    } else if (state === 'PENDING') {
      const reviewRun = last(pr.reviewRuns.filter((r) => r.sha === pr.sha));
      const age = minutesSince(now, reviewRun?.at ?? pr.review.at);
      if (age != null && age > cfg.reviewTimeoutMinutes) {
        out.check.push({ do: 'check', role: 'reviewer', ...base, ref: reviewRun?.ref ?? null, ageMinutes: age });
      } else reviewing += 1;
    } else if (state === 'FAILURE') {
      const rejects = pr.verdicts.filter((v) => v.result === 'reject').length;
      if (rejects >= cfg.maxReviewRounds) {
        out.escalate.push({ do: 'escalate', ...base, reason: `Pull request #${pr.number} was sent back ${rejects} times and still does not pass review.` });
      } else out.rework.push({ do: 'rework', ...base, reason: 'review', round: rejects, thread });
    } else if (state === 'SUCCESS') {
      if (pr.mergeable === 'CONFLICTING') {
        out.rework.push({ do: 'rework', ...base, reason: 'conflict', thread });
      } else if (pr.mergeable !== 'MERGEABLE') {
        notes.push(`Pull request #${pr.number} is approved; GitHub has not yet said whether it can merge.`);
      } else if (checks.state === 'green') out.merge.push({ do: 'merge', ...base });
    }
  }

  // After-merge steps: at most one agent at a time, on the newest commit that has them due.
  const am = snap.afterMerge ?? null;
  // The steps of an earlier commit may still be running after another merge moved the head on.
  const amActive = am?.state === 'running' ? am : (am?.earlier ?? null);
  let amRunning = 0;
  if (amActive) {
    const age = minutesSince(now, amActive.at);
    if (age != null && age > cfg.afterMergeTimeoutMinutes) {
      out.check.push({ do: 'check', role: 'after-merge', sha: amActive.sha, ref: amActive.ref ?? null, ageMinutes: age });
    } else amRunning = 1;
  }
  const amDue = am?.state === 'queued' && am.sha && !amActive;
  if (am?.state === 'queued' && amActive) {
    notes.push(`After-merge steps for ${short(am.sha)} wait for those on ${short(amActive.sha)} to finish.`);
  }

  // The limit on agents in total. Each new agent takes a slot, in this order: reworks that need a new agent,
  // reviews, after-merge steps, new tasks. Merges, releases, checks and questions start no agent and are never held.
  const workers = tasks.filter((t) => t.state === 'in-progress').length;
  const agents = workers + reviewing + amRunning;
  let slots = lim.maxAgents == null ? Infinity : Math.max(0, lim.maxAgents - agents);
  const heldByLimit = [];

  // A rework sent to the thread that wrote the change starts nothing new; one without a thread, or marked fresh, does.
  const reworks = out.rework;
  out.rework = [];
  for (const r of reworks) {
    if (!(r.fresh || !r.thread)) out.rework.push(r);
    else if (slots > 0) {
      out.rework.push(r);
      slots -= 1;
    } else heldByLimit.push(`rework of #${r.pr}`);
  }

  const reviewSlots = Math.max(0, lim.maxReviewers - reviewing);
  for (const r of reviewQueue.slice(0, reviewSlots)) {
    if (slots > 0) {
      out.review.push(r);
      slots -= 1;
    } else heldByLimit.push(`review of #${r.pr}`);
  }
  if (reviewQueue.length > reviewSlots) {
    holdNotes.push(`${reviewQueue.length - reviewSlots} pull request(s) wait for a free reviewer.`);
  }

  if (amDue) {
    if (slots > 0) {
      out.afterMerge.push({ do: 'after-merge', sha: am.sha });
      slots -= 1;
    } else heldByLimit.push(`after-merge steps for ${short(am.sha)}`);
  }

  // Tasks without a pull request to judge them by.
  for (const task of tasks) {
    const pr = prByIssue.get(task.number);
    if (pr && !pr.isDraft) continue;
    if (task.state === 'in-progress') {
      const run = workerRun(task.number);
      const age = minutesSince(now, run?.at ?? task.updatedAt);
      if (age > cfg.workerTimeoutMinutes) {
        out.check.push({ do: 'check', role: 'worker', issue: task.number, title: task.title, ref: run?.ref ?? null, ageMinutes: age });
      }
    } else if (task.state === 'in-review' && !pr) {
      out.release.push({ do: 'release', issue: task.number, title: task.title, reason: 'Its pull request was closed without merging.' });
    }
  }

  // What to start. A task holds its areas until it is merged, so two workers never edit the same part at once.
  const inFlight = tasks.filter((t) => t.state === 'in-progress' || t.state === 'in-review');
  const busyAreas = new Set(inFlight.flatMap((t) => t.area));
  let free = Math.max(0, lim.maxWorkers - workers);

  // The daily cap counts the tasks this machine started for a new worker in the last 24 hours. Reviews and reworks are
  // not counted or held: they finish work already started.
  const cap = lim.maxStartsPerDay;
  const recent = (machine.starts ?? []).map((at) => Date.parse(at)).filter((t) => t > now - DAY && t <= now).sort((a, b) => a - b);
  let startsLeft = cap == null ? Infinity : Math.max(0, cap - recent.length);
  // When the count drops below the cap: once the oldest starts that keep it there are 24 hours old.
  const nextStartAt = cap != null && recent.length >= cap ? new Date(recent[recent.length - cap] + DAY).toISOString() : null;
  const heldByCap = [];

  const waiting = [];
  const startable = [];
  for (const task of tasks.filter((t) => t.state === 'ready')) {
    const unmet = task.deps.filter((d) => snap.deps[d]?.state !== 'CLOSED');
    const missing = unmet.filter((d) => !snap.deps[d] || snap.deps[d].state === 'MISSING');
    if (missing.length) notes.push(`Task #${task.number} depends on ${missing.map((d) => `#${d}`).join(', ')}, which does not exist.`);
    if (unmet.length) {
      waiting.push({ issue: task.number, on: unmet });
      continue;
    }
    if ((snap.releases[task.number] ?? 0) >= cfg.maxAttempts) {
      out.escalate.push({ do: 'escalate', issue: task.number, title: task.title, reason: `${cfg.maxAttempts} workers started task #${task.number} and none finished it.` });
      continue;
    }
    startable.push(task);
  }
  startable.sort((a, b) => Number(b.priority) - Number(a.priority) || a.number - b.number);

  const held = [];
  for (const task of startable) {
    if (free === 0) break;
    if (task.area.some((a) => busyAreas.has(a))) {
      held.push(task.number);
      continue;
    }
    if (startsLeft === 0) {
      heldByCap.push(task.number);
      continue;
    }
    if (slots === 0) {
      heldByLimit.push(`task #${task.number}`);
      continue;
    }
    out.start.push({ do: 'start', issue: task.number, title: task.title });
    task.area.forEach((a) => busyAreas.add(a));
    free -= 1;
    slots -= 1;
    startsLeft -= 1;
  }
  if (held.length) holdNotes.push(`Held back because another task is working in the same area: ${held.map((n) => `#${n}`).join(', ')}.`);
  if (heldByCap.length) {
    const when = nextStartAt ? `the next may start at ${utc(Date.parse(nextStartAt))}` : 'more may start on a later tick';
    holdNotes.push(`Held back by the daily cap of ${cap} started tasks (${recent.length} in the last 24 hours): ${heldByCap.map((n) => `#${n}`).join(', ')}; ${when}.`);
  }
  if (heldByLimit.length) {
    holdNotes.push(`Held back by the limit of ${lim.maxAgents} agents at once (${agents} running): ${heldByLimit.join(', ')}.`);
  }

  // Paused: nothing that starts an agent. Agents already running finish, and a merge of approved work still happens:
  // it costs nothing and leaves no finished work stranded.
  if (paused) {
    const stopped = out.rework.length + out.review.length + out.afterMerge.length + out.start.length;
    out.rework = [];
    out.review = [];
    out.afterMerge = [];
    out.start = [];
    const why = paused.reason ? ` (${paused.reason})` : '';
    notes.push(`The project is paused on this machine since ${utc(Date.parse(paused.at ?? snap.now))}${why}: no agent is started${stopped ? `, ${stopped} action(s) held` : ''}. \`crew resume\` lifts it.`);
  } else notes.push(...holdNotes);

  const questions = snap.issues.filter((i) => i.labels.includes('needs-owner'));
  const unasked = questions.filter((q) => !q.labels.includes('asked'));
  if (unasked.length) out.ask.push({ do: 'ask-owner', questions: unasked.map((q) => ({ issue: q.number, title: q.title })) });

  const actions = [...out.merge, ...out.rework, ...out.review, ...out.afterMerge, ...out.release, ...out.start, ...out.check, ...out.escalate, ...out.ask];
  const openTaskPrs = [...prByIssue.values()].filter((p) => !p.isDraft).length;

  return {
    actions,
    running: {
      workers,
      maxWorkers: lim.maxWorkers,
      reviewers: reviewing,
      maxReviewers: lim.maxReviewers,
      afterMerge: amRunning,
      agents,
      maxAgents: lim.maxAgents,
      startsLast24h: recent.length,
      maxStartsPerDay: cap,
    },
    limits: {
      // Each limit in force, and which of them this machine tightened below the project's own.
      inForce: lim,
      tightenedHere: Object.keys(lim).filter((k) => lim[k] !== (cfg[k] ?? null)),
      atDailyCap: nextStartAt != null,
      nextStartAt,
    },
    paused,
    queue: {
      startable: startable.length - out.start.length,
      waitingOnDependencies: waiting.length,
      blocked: tasks.filter((t) => t.state === 'blocked').length,
      drafts: tasks.filter((t) => t.state === 'draft').length,
      waitingOnOwner: questions.length,
    },
    // The heartbeat only needs to run while something is in flight; new work and answers wake the engine directly.
    // While paused it rests: resuming wakes the engine. A task held by the daily cap keeps it on, since nothing else
    // will wake the engine when the cap frees a start.
    heartbeat: !paused && (actions.length || workers || openTaskPrs || amRunning || amDue || heldByCap.length) ? 'run' : 'pause',
    notes,
  };
}
