// Whether a crew stands still, told by something that does not run on the machine it watches: `crew watch`, which a
// scheduled workflow on GitHub runs (templates/watch.yml). Only the board can be read there. What the board does not say,
// that work is held back on purpose or that the engine rests, `crew next` leaves on it as a sign of life (SIGN_LABEL in
// lib/model.mjs). The first half of this file decides and is pure; the second half reads and writes GitHub.
import { askerAsync } from './conditional.mjs';
import { CrewError, ghApi, ghJson } from './sh.mjs';
import { SIGN_HELD, SIGN_LABEL, SIGN_TITLE, isOutside, isOwnApp, marker, readSigns, signBody } from './model.mjs';
import { isOwnersChat, plan } from './plan.mjs';
import * as shape from './shapes.mjs';
import { fetchSnapshot, reader } from './snapshot.mjs';
import { authorsOf, peopleOf } from './writers.mjs';

const MINUTE = 60_000;
const timeOf = (iso) => Date.parse(iso ?? '');
const utc = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
const newest = (times) => times.filter((t) => !Number.isNaN(timeOf(t))).reduce((a, b) => (a && timeOf(a) >= timeOf(b) ? a : b), null);

/** How long nothing may move while a task could start, before the crew stands still. */
export const STILL_MINUTES = 60;

/** The label of the issue that tells the owner. */
export const STILL_LABEL = 'standing-still';

// ---- deciding -----------------------------------------------------------------------------------------------------

/**
 * When work last moved, as far as the board shows: an agent was started, work was handed in or reviewed, or a task was
 * done (`done`: when tasks were closed as completed, which is what a merge does). An ISO time, or null.
 */
export function lastMove(snap, done = []) {
  const prs = snap.prs.filter((p) => p.issue != null && !p.fork);
  const jobs = Object.values(snap.jobs ?? {});
  const marks = [
    ...Object.values(snap.runs ?? {}).flat(),
    ...(snap.rounds?.runs ?? []),
    ...prs.flatMap((p) => [...p.reviewRuns, ...(p.handIns ?? []), ...p.verdicts]),
    ...jobs.flatMap((j) => [...(j.reports ?? []), ...(j.verdicts ?? []), ...(j.reviewRuns ?? [])]),
  ];
  return newest([...marks.map((m) => m.at), ...prs.map((p) => p.createdAt), ...done]);
}

/**
 * Whether an agent is at work within its time limit. `p` is the plan of `snap`. Its count of workers holds every task in
 * progress, also one whose worker has been silent for too long, so those are looked at here.
 */
export function atWork(snap, p, cfg) {
  const now = timeOf(snap.now);
  const worker = snap.issues.some((t) => {
    if (t.kind !== 'task' || t.state !== 'in-progress') return false;
    const run = (snap.runs[t.number] ?? []).filter((r) => r.role === 'worker' || r.role === 'rework').at(-1);
    // The owner's own chat says nothing of whether crew works.
    return !isOwnersChat(run) && Boolean(run?.ref || run?.thread) && now - timeOf(run.at) <= cfg.workerTimeoutMinutes * MINUTE;
  });
  const { reviewers, afterMerge, managerRound, hosts = [] } = p.running;
  return worker || reviewers + afterMerge + managerRound + hosts.reduce((sum, h) => sum + h.reviewers + h.managerRound, 0) > 0;
}

/**
 * Whether the sign of life says that work is held back on purpose, in a way that still counts. A pause counts however
 * old the sign is: the engine rests until `crew resume`, which takes the pause off the sign. A daily cap counts until the
 * next task may start, and `grace` longer. Any other limit ends when some agent does, which can be any moment, and the
 * engine keeps looking for it. So it counts as long as the engine can be believed to: not for one that never came back.
 */
function heldOnPurpose(sign, now, grace, tooOld) {
  const held = sign?.held ?? [];
  if (held.includes('paused')) return 'paused';
  if (held.includes('daily-cap') && now <= timeOf(sign.until) + grace) return 'daily-cap';
  return held.length > 0 && !tooOld ? held[0] : null;
}

/**
 * Whether the crew stands still. It does when a task that could start has waited `minutes`, nothing moved in that time
 * (`moved`, from `lastMove`) and no agent is at work (`working`), and its engine is not there to start it: its last sign
 * of life is too old, or none came after the task became ready. An engine that said it comes back is given two of its
 * heartbeats when those are longer than `minutes`. Work held back on purpose is not standing still.
 *
 * `couldStart` lists the tasks that could start, `{ issue, title, since }`, `since` when each became ready; `signs` is
 * `readSigns`. Returns `{ standsStill, why, waiting }`, `waiting` the tasks that waited too long, the longest first.
 */
export function judge({ now, couldStart, working, moved, signs = [], heartbeatMinutes, minutes = STILL_MINUTES }) {
  const at = timeOf(now);
  const limit = minutes * MINUTE;
  const sign = lastSign(signs);
  const waiting = couldStart.filter((t) => at - timeOf(t.since) >= limit).sort((a, b) => timeOf(a.since) - timeOf(b.since));
  const no = (why) => ({ standsStill: false, why, waiting });
  if (!waiting.length) return no(`No task that could start has waited ${minutes} minutes.`);
  if (working) return no('An agent is at work.');
  if (moved && at - timeOf(moved) < limit) return no(`Work moved at ${utc(moved)}.`);
  const patience = sign?.back ? Math.max(limit, 2 * heartbeatMinutes * MINUTE) : limit;
  const tooOld = !sign || at - timeOf(sign.at) >= patience;
  const held = heldOnPurpose(sign, at, limit, tooOld);
  if (held) return no(`Work is held back on purpose: ${SIGN_HELD[held] ?? held}.`);
  if (tooOld) return { standsStill: true, why: sign ? `The engine last looked at the board at ${utc(sign.at)}.` : 'The engine never left a sign of life on this board.', waiting };
  if (waiting.some((t) => timeOf(sign.at) < timeOf(t.since))) return { standsStill: true, why: `The engine has not looked at the board since a task became ready: it last did at ${utc(sign.at)}.`, waiting };
  return no(`The engine looked at the board at ${utc(sign.at)}.`);
}

/** The newest sign of life among `readSigns`, or null: two engines may each have made an issue for theirs. */
export const lastSign = (signs = []) => signs.filter((s) => !Number.isNaN(timeOf(s.at))).reduce((a, b) => (a && timeOf(a.at) >= timeOf(b.at) ? a : b), null);

/**
 * What to do about the messages to the owner: `{ tell, close }`. `messages` are those there were, `{ number, open, at }`.
 * The owner is told once: not again before something has moved since the last message, also when they closed that one
 * themselves. An open message is closed once something moved after it.
 */
export function toTell({ standsStill }, messages, moved) {
  const movedSince = (m) => Boolean(moved) && timeOf(moved) > timeOf(m.at);
  const last = [...messages].sort((a, b) => timeOf(b.at) - timeOf(a.at))[0];
  return { tell: standsStill && (!last || movedSince(last)), close: messages.filter((m) => m.open && movedSince(m)).map((m) => m.number) };
}

// A title is text by an agent: a name with an @ in it would send mail to whoever has that name, and a marker be believed.
const plain = (text) => String(text ?? '').replace(/@/g, '@\u200b').replace(/<!--/g, '<\u200b!--');
const SHOWN = 20;

/** The message to the owner, `{ title, body }`. `who`: the logins to name, which is what makes GitHub notify them. */
export function stillMessage({ why, waiting }, { who, moved, minutes = STILL_MINUTES }) {
  const time = minutes === 60 ? 'an hour' : `${minutes} minutes`;
  const more = waiting.length - SHOWN;
  return {
    title: `The crew stands still: ${waiting.length} task${waiting.length === 1 ? '' : 's'} could start and nothing moves`,
    body: [
      `${who.map((w) => `@${w}`).join(' ')} For at least ${time} nothing was started, handed in, reviewed or merged here, while these tasks could start:`,
      [...waiting.slice(0, SHOWN).map((t) => `- #${t.issue} ${plain(t.title)} (ready since ${utc(t.since)})`), ...(more > 0 ? [`- and ${more} more`] : [])].join('\n'),
      `${why} ${moved ? `Work last moved at ${utc(moved)}.` : 'The board does not show that work ever moved.'}`,
      'Look whether the machine the crew runs on is on. Then open a chat in the project there and ask how things stand: the manager can wake the engine.',
      'This closes by itself once something moves, and there is no second message before that.',
      marker('standing-still', { since: waiting[0].since, moved }),
    ].join('\n\n'),
  };
}

// ---- reading and telling --------------------------------------------------------------------------------------------

/** Since when each of these tasks could start: it was last labelled `ready`, and the last thing it depends on closed. */
async function sinceReady(r, ctx, tasks, deps) {
  const [owner, name] = ctx.slug.split('/');
  const here = [...new Set(tasks.flatMap((t) => t.deps).filter((d) => !isOutside(d)))];
  const fields = [
    ...tasks.map((t) => `t${t.number}: issue(number: ${t.number}) { createdAt timelineItems(last: 100, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } } }`),
    ...here.map((n) => `d${n}: issueOrPullRequest(number: ${n}) { ... on Issue { closedAt } ... on PullRequest { closedAt } }`),
  ];
  const chunks = [];
  for (let i = 0; i < fields.length; i += 50) chunks.push(fields.slice(i, i + 50));
  const answers = await Promise.all(chunks.map((c) => r.json(['api', 'graphql', '-f', `query=query ReadySince($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${c.join(' ')} } }`, '-f', `owner=${owner}`, '-f', `name=${name}`])));
  const got = Object.assign({}, ...answers.map((a) => a?.data?.repository));
  return tasks.map((t) => {
    const issue = got[`t${t.number}`];
    if (!issue) throw new CrewError(`GitHub did not say since when #${t.number} of ${ctx.slug} is ready. Run the command again.`);
    const labelled = issue.timelineItems.nodes.filter((e) => e?.label?.name === 'ready').map((e) => e.createdAt);
    return { issue: t.number, title: t.title, since: newest([issue.createdAt, ...labelled, ...t.deps.map((d) => (isOutside(d) ? deps[d]?.closedAt : got[`d${d}`]?.closedAt))]) };
  });
}

/** When tasks were done, the newest hundred: closed as completed, as a merge and `crew close` do. */
const doneAt = (q, ctx) => q.ask(`repos/${ctx.slug}/issues?state=closed&labels=task&sort=updated&direction=desc&per_page=100`, { pick: shape.doneAt });

/** The messages there were, newest first. The workflow writes them as GitHub's own app for workflows. */
async function messagesOf(r, q, ctx) {
  const rows = await q.ask(`repos/${ctx.slug}/issues?state=all&labels=${STILL_LABEL}&sort=created&direction=desc&per_page=20`, { pick: shape.issues });
  const people = peopleOf(ctx.slug);
  await people.learn(r, rows.flatMap(authorsOf));
  return rows.filter((i) => !i.isPr && (isOwnApp(i.author, 'github-actions') || !people.outside(i))).map((i) => ({ number: i.number, open: i.state === 'OPEN', at: i.createdAt }));
}

/** Whom to name in a message: the owner of the repository, when that is a person. Nobody is notified for an organisation. */
function ownerOf(ctx) {
  const { owner } = ghJson(['api', `repos/${ctx.slug}`]);
  if (owner.type !== 'User') throw new CrewError(`The crew stands still, but ${ctx.slug} belongs to an organisation, which GitHub does not notify. Say who must hear it: --tell <login>[,<login>].`);
  return [owner.login];
}

/**
 * `crew watch`: reads the board and says whether the crew stands still. With `tell` it also tells the owner and closes
 * what is over; `tell` lists the logins to name, empty for the owner of the repository. `io` is for tests.
 */
export async function watch(ctx, cfg, { minutes = STILL_MINUTES, tell = null } = {}, io = {}) {
  const r = reader(io);
  const q = askerAsync(ctx.slug, r.raw);
  const [snap, done, messages] = await Promise.all([fetchSnapshot(ctx, cfg, io), doneAt(q, ctx), messagesOf(r, q, ctx)]);
  if (!snap.signs.length && snap.signsByApps.length) {
    throw new CrewError(`The sign of life here is written by the GitHub App "${snap.signsByApps[0]}", which this machine does not know as crew's own, so nothing the engine recorded would count. Name it under machine.app in defaults.json, or as "former" of this project there when the project has another App now; \`crew template watch\`, run on the engine's machine, prints a workflow that does.`);
  }
  // The same rules as the engine's say which tasks could start.
  const p = plan(snap, cfg);
  const ready = snap.issues.filter((i) => p.couldStart.includes(i.number));
  const couldStart = ready.length ? await sinceReady(r, ctx, ready, snap.deps) : [];
  const moved = lastMove(snap, done);
  const verdict = judge({ now: snap.now, couldStart, working: atWork(snap, p, cfg), moved, signs: snap.signs, heartbeatMinutes: cfg.heartbeatMinutes, minutes });
  const todo = toTell(verdict, messages, moved);
  const out = { repo: ctx.slug, at: snap.now, ...verdict, lastMoved: moved, signOfLife: lastSign(snap.signs) };
  if (!tell) return { ...out, wouldTell: todo.tell, wouldClose: todo.close };
  for (const n of todo.close) ghApi('PATCH', `repos/${ctx.slug}/issues/${n}`, { state: 'closed', state_reason: 'completed' });
  let told = null;
  if (todo.tell) told = ghApi('POST', `repos/${ctx.slug}/issues`, { ...stillMessage(verdict, { who: tell.length ? tell : ownerOf(ctx), moved, minutes }), labels: [STILL_LABEL] }).number;
  return { ...out, told, closed: todo.close };
}

/**
 * The signs of life on the board now, as `readSigns` gives them. By GraphQL, which shows an issue made seconds ago where
 * the list of issues does not yet: an engine that merged something runs `crew next` again at once.
 */
export function signsNow(ctx) {
  const [owner, name] = ctx.slug.split('/');
  const query = `query SignIssues($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { issues(states: OPEN, first: 20, labels: ["${SIGN_LABEL}"]) { nodes { number body updatedAt author { __typename login } } } } }`;
  const rows = ghJson(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`])?.data?.repository?.issues?.nodes;
  if (!rows) throw new CrewError(`GitHub did not return the issues of ${ctx.slug}.`);
  const people = peopleOf(ctx.slug);
  people.learnSync(rows.flatMap(authorsOf));
  return readSigns(rows.filter((row) => !people.outside(row)));
}

/**
 * Leaves the engine's sign of life: overwrites the one there is (`signs`, as the board was just read), or makes the
 * issue for it. One write. Returns what it says, with the issue it is on.
 */
export function leaveSign(ctx, signs, sign) {
  const n = signs[0]?.issue ?? signsNow(ctx)[0]?.issue;
  const body = signBody(sign);
  // GitHub makes the label with the issue when the repository does not have it yet.
  const issue = n ? (ghApi('PATCH', `repos/${ctx.slug}/issues/${n}`, { body }), n) : ghApi('POST', `repos/${ctx.slug}/issues`, { title: SIGN_TITLE, body, labels: [SIGN_LABEL] }).number;
  return { issue, ...sign };
}
