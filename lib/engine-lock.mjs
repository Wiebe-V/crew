// Which machine holds the engine of a project, where two share it (`crew engine --place`): a lock on GitHub, since the board
// is the only state both can see (AGENTS.md rule 3). What a machine does about it is decided in lib/plan.mjs (`lockMove`);
// here it is read and written.
//
// The lock is a git ref, `refs/crew/engine`, that points at a commit whose message says who holds it. A change is a new
// commit, and moving the ref to it on the condition that it is still where it was read (`MOVE` below): GitHub refuses that
// when the ref has moved since, so of two machines that try exactly one gets it. No branch or tag is touched, `git clone`
// and `git fetch` leave the ref alone, and no workflow starts by it.
//
// GitHub dates the commit, and the answer to a read, so no time in here is a machine's own (`lockMove` says why).
//
// Anyone who can read the repository can read this. So a machine is an id made with its secret (`engineId` in lib/state.mjs),
// another one for each project, and the commit is by "crew", not by whoever is signed in.
//
// A read costs nothing of GitHub's limit while nothing changed (lib/conditional.mjs), a renewal one request and one point of
// GraphQL.
import { askerAsync, walkAsync } from './conditional.mjs';
import { LOCK_MINUTES, LOCK_STOP_MINUTES, heldElsewhere, lockEnds, lockMove, sharesEngine } from './plan.mjs';
import * as shape from './shapes.mjs';
import { CrewError, shAsync } from './sh.mjs';
import { engineId, readState } from './state.mjs';

const MINUTE = 60_000;
const REF = 'crew/engine';
const TITLE = "crew: which machine holds this project's engine";
const AUTHOR = { name: 'crew', email: 'crew@example.invalid' };
const ABOUT = 'crew keeps here which machine runs this project (refs/crew/engine). See lib/engine-lock.mjs in crew.\n';
/** How often a change is tried when another machine, or another process of this one, moved the ref first. */
const TRIES = 3;

/**
 * The commands that act for the engine, each with when. With a second machine they are refused on the one that does not hold
 * the engine. What a chat with the owner runs on the board as well (`block`, `steered`, `asked --here`, `claim --here`, `after-merge queue`) is not
 * among them: it starts nothing, and an owner's chat may be on either machine.
 */
const FOR_ENGINE = {
  claim: ({ flags }) => !flags.here,
  release: () => true,
  escalate: () => true,
  stopped: () => true,
  asked: ({ flags }) => !flags.here && !flags.clear,
  decide: ({ pos }) => pos[0] === 'start',
  'review-start': () => true,
  'review-clear': () => true,
  merge: () => true,
  'update-branch': () => true,
  close: () => true,
  chore: () => true,
  'fix-main': () => true,
  'after-merge': ({ pos }) => ['start', 'open'].includes(pos[0]),
  round: ({ pos }) => ['start', 'lost'].includes(pos[0]),
  hunt: ({ pos }) => ['start', 'stopped'].includes(pos[0]),
};
export const actsForEngine = (command, args) => Object.hasOwn(FOR_ENGINE, command) && FOR_ENGINE[command](args);

/**
 * Ends a tick whose machine does not hold the engine any more (`whileHeld` in lib/run.mjs). It is no failure of the action
 * it was in: nothing is undone or written about that, since the other machine may be at the same work. What was reserved
 * stays so, and whoever holds the engine then deals with it.
 */
export class LostEngine extends CrewError {}

const NOT_HELD = "Not done: this is the engine's to do, and this machine does not hold the engine of";
/** The refusal a crew command that ran on its own ended with (`mustHold`), from what it printed, or null for another failure. */
export const lostSaid = (text) => (text.includes(NOT_HELD) ? new LostEngine(text) : null);

/** What this machine is in the lock of a project: `{ id, place, afterMerge }`. */
export const meIn = (slug, record = readState(slug)) => ({ id: engineId(slug), place: record.place, afterMerge: Boolean(record.afterMergeHere) });

/** What a run marker says of the machine it was started under: nothing where one machine runs the project alone. */
export const startedUnder = (slug) => (sharesEngine(readState(slug)) ? { by: engineId(slug) } : {});

/** The lock as `lockMove` takes it, from the commit the ref points at, with that commit (`sha`) and its tree. */
export function lockOf(sha, { date, message, tree }) {
  let said = null;
  try {
    said = JSON.parse(message.slice(message.indexOf('{')));
  } catch {}
  if (!['held', 'free', 'off'].includes(said?.state) || Number.isNaN(Date.parse(date))) {
    throw new CrewError('What stands on GitHub about which machine holds the engine (refs/crew/engine) cannot be read, so nobody acts on it. A newer crew may have written it: `crew upgrade`.');
  }
  return { sha, tree, state: said.state, id: said.id ?? null, kind: said.kind ?? null, minutes: said.minutes ?? LOCK_MINUTES, since: said.since ?? date, renewed: said.renewed ?? date, wanted: said.wanted ? date : null, afterMerge: Boolean(said.afterMerge) };
}

/** What the lock says after a move, for the commit's message. What is left out is the date of that commit. */
export function lockAfter(what, { lock, me, minutes } = {}) {
  if (what === 'off') return { state: 'off' };
  if (what === 'give-back') return { state: 'free' };
  const mine = { state: 'held', id: me.id, kind: me.place, minutes, ...(me.place === 'stand-in' && me.afterMerge ? { afterMerge: true } : {}) };
  if (what === 'take') return mine;
  if (what === 'renew') return { ...mine, since: lock.since, ...(lock.wanted ? { wanted: true } : {}) };
  // The holder's own words: only that it is wanted is new, so its time goes on from its last renewal.
  if (what === 'ask') return { state: 'held', id: lock.id, kind: lock.kind, minutes: lock.minutes, ...(lock.afterMerge ? { afterMerge: true } : {}), since: lock.since, renewed: lock.renewed, wanted: true };
  throw new Error(`There is no such move of the lock: ${what}.`);
}

/** The lock and GitHub's time now: `{ lock, now }`, `lock` null when none was ever made. `run` is for tests. */
export async function readLock(slug, { run = (args, opts) => shAsync('gh', args, opts) } = {}) {
  const q = askerAsync(slug, run);
  let now = NaN;
  const lock = await walkAsync((function* read() {
    const refs = yield q.ask(`repos/${slug}/git/matching-refs/${REF}`, { pick: shape.refs, seen: (headers) => (now = Date.parse(headers.date)) });
    const sha = refs.find((r) => r.ref === `refs/${REF}`)?.sha;
    if (!sha) return null;
    // A commit never changes, so the one read for this very name before still holds. One is kept, not one per renewal.
    const book = q.book('engine lock');
    const made = book?.sha === sha ? book.made : yield q.ask(`repos/${slug}/git/commits/${sha}`, { pick: shape.commit, once: true });
    if (book?.sha !== sha) q.keep('engine lock', { sha, made });
    return lockOf(sha, made);
  })());
  if (Number.isNaN(now)) throw new CrewError('GitHub did not say what time it is, and by that crew tells which machine holds the engine.');
  return { lock, now };
}

// Moves the ref only while it is still where it was read. This is what makes the lock one, and only GraphQL has it: over REST,
// moving a ref without `force` is no such thing. GitHub refuses that for a branch, but for a ref outside `refs/heads` it was
// seen to move it all the same, half a second after somebody else had. `force` is about commits that are not built on each
// other, as these are not, and leaves `beforeOid` in force.
const MOVE = 'mutation MoveLock($repo: ID!, $ref: GitRefname!, $from: GitObjectID!, $to: GitObjectID!) { updateRefs(input: { repositoryId: $repo, refUpdates: [{ name: $ref, beforeOid: $from, afterOid: $to, force: true }] }) { clientMutationId } }';
/** Where a ref that does not exist is. */
const NOWHERE = '0'.repeat(40);

/**
 * Writes `said` in place of `lock`. Returns the new lock, or null when GitHub did not move the ref: somebody else did
 * meanwhile, or something went wrong there, which it words alike. Whoever gets null reads again, and so sees which.
 */
async function write(slug, lock, said, run) {
  const send = (args, body) => run([...args, '--input', '-'], { input: JSON.stringify(body), allowFail: true });
  const make = async (what, body) => {
    const args = ['api', '-X', 'POST', `repos/${slug}/git/${what}`];
    const { code, out, err } = await send(args, body);
    if (code !== 0) throw new CrewError(`gh ${args.join(' ')}\n${err.trim() || 'no answer in time'}`);
    return JSON.parse(out);
  };
  const { id } = await askerAsync(slug, run).ask(`repos/${slug}`, { pick: shape.nodeId });
  const tree = lock?.tree ?? (await make('trees', { tree: [{ path: 'README', mode: '100644', type: 'blob', content: ABOUT }] })).sha;
  const made = shape.commit(await make('commits', { message: `${TITLE}\n\n${JSON.stringify(said)}`, tree, parents: [], author: AUTHOR }));
  const { code, out, err } = await send(['api', 'graphql'], { query: MOVE, variables: { repo: id, ref: `refs/${REF}`, from: lock?.sha ?? NOWHERE, to: made.sha } });
  if (code === 0 && !JSON.parse(out).errors) return lockOf(made.sha, made);
  // An answer of GitHub's, as opposed to none: then nobody knows whether it was done, and the caller must not go on.
  if (/"errors"/.test(out)) return null;
  throw new CrewError(`gh api graphql (MoveLock)\n${err.trim() || 'no answer in time'}`);
}

/**
 * Does what `lockMove` says about the lock of a project, once: `{ do, holds, why, lock, until, again }`. `until` is when this
 * machine must have stopped acting unless it renews, and `again` when to look next, both by this machine's own clock and
 * counted from before GitHub was asked. `only`: the moves that may be made now; any other is said and not done.
 * `clock` and `run` are for tests.
 */
export async function holdEngine(slug, me, { minutes = LOCK_MINUTES, busy = false, only = null, clock = Date.now, run = (args, opts) => shAsync('gh', args, opts) } = {}) {
  for (let tries = 1; ; tries += 1) {
    let asked = clock();
    let { lock, now } = await readLock(slug, { run });
    const move = lockMove({ lock, me, now, minutes, busy });
    const does = ['take', 'renew', 'ask', 'give-back'].includes(move.do) && (!only || only.includes(move.do));
    if (does) {
      const since = clock();
      const next = await write(slug, lock, lockAfter(move.do, { lock, me, minutes }), run);
      if (!next) {
        if (tries < TRIES) continue;
        return { do: 'wait', holds: false, why: 'GitHub did not move the lock on the engine: another machine is changing it at this moment, or GitHub had trouble of its own.', lock, until: 0, again: clock() + MINUTE };
      }
      // Its time counts from the date GitHub gave it, which is later than this.
      if (move.holds) [lock, asked, now] = [next, since, Date.parse(next.renewed)];
      else lock = next;
    }
    const mine = lock?.state === 'held' && lock.id === me.id;
    return { ...move, holds: move.holds && mine, lock, now, until: mine ? asked + lockEnds(lock) - now - LOCK_STOP_MINUTES * MINUTE : 0, again: asked + move.again - now };
  }
}

/**
 * Who holds the engine, as the planner takes it (`startedElsewhere` in lib/plan.mjs): `{ id, place, since, afterMerge }`, or
 * null when nobody does. `since` is by this machine's clock, as all it is compared with.
 */
export const holderOf = ({ lock, now }, clock = Date.now) =>
  lock?.state === 'held' ? { id: lock.id, place: lock.kind, since: new Date(clock() - (now - Date.parse(lock.since))).toISOString(), afterMerge: lock.afterMerge } : null;

/**
 * For a tick that acts on a project while this machine holds its engine (`held`, what `holdEngine` gave): a function that
 * says why no action may begin any more, or null. With `begun` it is asked for a step of an action under way, which goes on
 * to its end while the engine is still this machine's, also when the usual one has asked for it. It asks GitHub each time, and renews when that is due. While GitHub does not
 * answer it goes by the clock here, until the time of the last renewal is nearly over.
 */
export function keepHeld(slug, me, held, { clock = Date.now, ...io } = {}) {
  let { until } = held;
  const look = async ({ begun = false } = {}) => {
    let now;
    try {
      now = await holdEngine(slug, me, { ...io, clock, busy: begun, only: ['renew'] });
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      return clock() < until ? null : `GitHub does not answer, so this machine cannot renew that it holds the engine, and another may take over soon. (${e.message.split('\n').at(-1)})`;
    }
    if (now.do === 'give-back') return 'The usual machine is back and asked for the engine, so the rest is left to it.';
    if (now.holds) until = now.until;
    return now.holds && clock() < until ? null : `This machine does not hold the engine any more. ${now.why ?? ''}`.trim();
  };
  // Actions of one tick go on side by side: two that renewed it at once would each find that the other had moved it.
  let last = Promise.resolve();
  return (how) => (last = last.then(() => look(how), () => look(how)));
}

/** Refuses a command that acts for the engine on a machine that does not hold it. Where one machine runs the project alone it asks nothing. */
export async function mustHold(slug, io = {}) {
  const record = readState(slug);
  if (record.place === 'none') throw new CrewError(`Not done: this machine is set not to run ${slug} (\`crew engine --place none\`), and this is the engine's to do.`);
  if (!sharesEngine(record)) return;
  const { lock, now } = await readLock(slug, io);
  if (lock?.state === 'held' && lock.id === engineId(slug) && now < lockEnds(lock) - LOCK_STOP_MINUTES * MINUTE) return;
  throw new CrewError(`${NOT_HELD} ${slug} now. ${lockText({ lock, now }, slug)} Do nothing else for this action; \`crew next\` says what this machine may do.`);
}

/**
 * For a project that this machine runs alone: why it must not, all the same, or null. Another machine was set up to share
 * the engine and this one was not told. A look that fails says nothing: without a second machine all works as it did.
 */
export async function runsElsewhere(slug, io = {}) {
  try {
    const seen = await readLock(slug, io);
    if (!heldElsewhere({ ...seen, id: engineId(slug) })) return null;
    return `Another machine holds the engine of this project, and this one is not set up to share it, so it does nothing: two would start work twice. ${lockText(seen, slug)} \`crew engine --place usual\` on the machine that runs it normally, and \`--place stand-in\` on the other, have them take turns.`;
  } catch (e) {
    if (!(e instanceof CrewError)) throw e;
    return null;
  }
}

/** Says on GitHub that one machine runs the project alone again, so that no stand-in takes over. Refused while another holds it. */
export async function endSharing(slug, io = {}) {
  const run = io.run ?? ((args, opts) => shAsync('gh', args, opts));
  for (let tries = 1; tries <= TRIES; tries += 1) {
    const seen = await readLock(slug, { run });
    if (!seen.lock || seen.lock.state === 'off') return;
    if (heldElsewhere({ ...seen, id: engineId(slug) })) throw new CrewError(`Not set: ${lockText(seen, slug)} First run \`crew engine --place none\` on that machine.`);
    if (await write(slug, seen.lock, lockAfter('off'), run)) return;
  }
  throw new CrewError('Not set: who holds the engine changed again and again. Try once more.');
}

/** Gives up this machine's hold, so that the other may take over: for a machine that will not run the project any more. */
export async function leaveEngine(slug, io = {}) {
  const run = io.run ?? ((args, opts) => shAsync('gh', args, opts));
  const { lock } = await readLock(slug, { run });
  if (lock?.state === 'held' && lock.id === engineId(slug)) await write(slug, lock, lockAfter('give-back'), run);
}

/** What a move did, for the log of `crew run`, or null when nothing changed hands. */
export const moveLine = ({ do: what, lock }) =>
  ({
    take: `this machine, the ${lock?.kind === 'usual' ? 'usual one' : 'stand-in'}, holds the engine from now on`,
    'give-back': 'the usual machine is back and asked for the engine: given back',
    ask: 'the stand-in holds the engine: asked it to give it back',
  })[what] ?? null;

const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** Who holds the engine, for `crew engine --json` and the board: `{ state, by, here, since, until, wanted }`, or null without a lock. */
export function lockReport({ lock, now }, slug) {
  if (!lock) return null;
  const over = lock.state === 'held' && now >= lockEnds(lock);
  if (lock.state !== 'held') return { state: lock.state, since: lock.renewed };
  return { state: over ? 'run out' : 'held', by: lock.kind, here: lock.id === engineId(slug), since: lock.since, until: new Date(lockEnds(lock)).toISOString(), wanted: Boolean(lock.wanted) };
}

/** The same in a sentence. */
export function lockText(seen, slug) {
  const r = lockReport(seen, slug);
  if (!r) return 'No machine has held the engine yet.';
  if (r.state === 'off') return 'One machine runs this project alone.';
  if (r.state === 'free') return `Nobody holds the engine: the stand-in gave it back at ${utc(Date.parse(r.since))}, for the usual machine to take.`;
  const who = `the ${r.by === 'usual' ? 'usual' : 'stand-in'} machine${r.here ? ' (this one)' : r.by === 'usual' ? '' : ' (another than this one)'}`;
  if (r.state === 'run out') return `Nobody holds the engine: ${who} held it since ${utc(Date.parse(r.since))}, and its time ran out at ${utc(Date.parse(r.until))}.`;
  return `The engine is held by ${who} since ${utc(Date.parse(r.since))}, until ${utc(Date.parse(r.until))} unless it renews.${r.wanted ? ' The usual machine is back and has asked for it.' : ''}`;
}
