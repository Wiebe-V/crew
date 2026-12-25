// GitHub's limits on how much one login may ask. There are two by the hour, counted apart: 5,000 points for GraphQL
// ("graphql") and 5,000 requests for REST ("core"). A third, the secondary limit, stops a login that asks too much at
// once, whatever it asks. Every agent on every machine that uses the login draws on the same ones. crew's own GitHub App
// (lib/identity.mjs) has a set of its own for each account it is installed on, so what is used up for one is not for the
// other: everything here is kept apart by who asked.
//
// When GitHub refuses for one of them, asking again is no use before it resets, and does harm: tries made meanwhile can
// make GitHub hold the login off for longer. So the first command that is refused finds out when the limit resets and
// writes it down in this machine's folder, and until then every crew command here says so without asking GitHub.
import { repoOf } from './identity.mjs';
import { CrewError } from './sh.mjs';
import { readLimits, saveLimits } from './state.mjs';

const MINUTE = 60_000;

/** How long to wait when GitHub refused for an hourly limit and did not say when it resets. */
export const UNKNOWN_RESET_MS = 10 * MINUTE;

/** What GitHub asks for after its secondary limit when it names no time: a minute, and longer each time it refuses again. */
export const SECONDARY_WAIT_MS = MINUTE;
const SECONDARY_WAIT_MAX_MS = 16 * MINUTE;

const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
// Up to the next whole minute: a time cut short would send an agent back just before the reset.
const wholeMinute = (ms) => Math.ceil(ms / MINUTE) * MINUTE;

const NAMES = { graphql: "GitHub's hourly limit for GraphQL is used up", core: "GitHub's hourly limit for REST requests is used up", secondary: 'GitHub is holding crew off for asking too much in a short time (its secondary limit)' };

/** The one line crew says when GitHub has refused, or would refuse, for a limit until `until` (milliseconds). */
export function limitText({ limit, until, known = true }, now = Date.now()) {
  const minutes = Math.max(1, Math.ceil((until - now) / MINUTE));
  const when = `${utc(wholeMinute(until))}, in ${minutes} minute${minutes === 1 ? '' : 's'}`;
  return `${NAMES[limit]}. ${known ? `It resets at ${when}` : `GitHub did not say when it resets; try again at ${when}`}. crew asks nothing of it before then: wait, then run the same command again.`;
}

/** A refusal for a limit. `limit` ('graphql', 'core' or 'secondary') and `until` (milliseconds) say when asking is of use again. */
export class LimitError extends CrewError {
  constructor(hold, now) {
    super(limitText(hold, now));
    this.limit = hold.limit;
    this.until = hold.until;
  }
}

/** The refusal a crew command that ran on its own ended with, from what it printed (`limitText`), or null for another failure. */
export function limitSaid(text, { read = readLimits, now = Date.now() } = {}) {
  const limit = Object.keys(NAMES).find((name) => text.includes(NAMES[name]));
  if (!limit) return null;
  return new LimitError({ limit, until: Math.max(now, ...Object.values(read()).map((held) => held?.[limit]?.until ?? 0)) }, now);
}

/**
 * Which hourly limit a `gh` call counts against. `gh`'s own commands (`gh pr list`) ask GraphQL, bar a few that are too
 * rare to matter.
 */
export const limitOf = (args) => (args[0] === 'api' && !args.includes('graphql') ? 'core' : 'graphql');

/** Whose limits a call counts against: the login's, or those of the App (`app`, its slug) on the account that owns the repository. */
export const whoOf = (args, app) => (app ? `${app.toLowerCase()} on ${repoOf(args)?.split('/')[0].toLowerCase()}` : 'login');

/** An answer printed by `gh api -i`: `{ status, headers, body }`, the names of the headers in lower case. status null: there is none. */
export function splitAnswer(text = '') {
  const first = /^HTTP\/[\d.]+ (\d{3})/.exec(text);
  if (!first) return { status: null, headers: {}, body: text };
  const end = /\r?\n\r?\n/.exec(text);
  const head = end ? text.slice(0, end.index) : text;
  const headers = {};
  for (const line of head.split(/\r?\n/).slice(1)) {
    const at = line.indexOf(':');
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return { status: Number(first[1]), headers, body: end ? text.slice(end.index + end[0].length) : '' };
}

/**
 * What the headers of an answer say of the hourly limit it counted against: `{ limit, size, left, resetAt }` (`resetAt`
 * in milliseconds), or null when they say nothing.
 */
export function limitInHeaders(headers) {
  const reset = Number(headers['x-ratelimit-reset']);
  if (!headers['x-ratelimit-resource'] || !reset) return null;
  return { limit: headers['x-ratelimit-resource'], size: Number(headers['x-ratelimit-limit']), left: Number(headers['x-ratelimit-remaining']), resetAt: reset * 1000 };
}

/**
 * The refusal in a failed `gh` call: `{ limit, retryAfter, headers }`, or null when it failed for another reason. Read
 * from what `gh` writes on standard error, which is GitHub's own message and never the text of an issue.
 */
export function refusalIn(args, r) {
  if (r.status === 0 || r.error) return null;
  const why = r.stderr ?? '';
  const secondary = /secondary rate limit|abuse detection|submitted too quickly/i.test(why);
  if (!secondary && !/API rate limit (already )?exceeded/i.test(why)) return null;
  const { headers } = splitAnswer(r.stdout ?? '');
  const retryAfter = Number(headers['retry-after']);
  return { limit: secondary ? 'secondary' : limitOf(args), retryAfter: retryAfter > 0 ? retryAfter * 1000 : null, headers };
}

// The only two answers that say truly where a limit stands. `gh api rate_limit` is not among them: it has said that
// thousands of points were left while every request was refused. GraphQL's own field `rateLimit` is right, and for REST
// the headers of an ordinary answer, a refusal included.
//
// With `repo` (`owner/name`) the question names it, which is what makes it the App's where crew acts as the App
// (`repoOf` in lib/identity.mjs).
export function limitQuestion(limit, repo = null) {
  if (limit === 'core') return ['api', '-i', repo ? `repos/${repo}` : 'user'];
  const [owner, name] = repo?.split('/') ?? [];
  return ['api', 'graphql', '-i', '-f', 'query=query RateLimit { rateLimit { limit remaining resetAt } }', ...(repo ? ['-f', `owner=${owner}`, '-f', `name=${name}`] : [])];
}

/** Where `limit` stands by the answer to `limitQuestion`: `{ limit, size, left, resetAt }`, or null when it does not say. */
export function limitAnswer(limit, r) {
  const { headers, body } = splitAnswer(r?.stdout ?? '');
  if (limit === 'graphql') {
    let field = null;
    try {
      field = JSON.parse(body)?.data?.rateLimit ?? null;
    } catch {}
    const resetAt = Date.parse(field?.resetAt);
    if (resetAt) return { limit, size: field.limit, left: field.remaining, resetAt };
  }
  const said = limitInHeaders(headers);
  return said?.limit === limit ? said : null;
}

/**
 * What lib/sh.mjs asks before and after every `gh` call (`setLimitGate`), so that nothing is asked of a limit that is
 * used up. What was refused is kept on this machine (`limits.json`), so one agent's refusal holds for all of them.
 *   check(args, app)         throws a LimitError while the limit `args` counts against, or the secondary one, is known to be used up
 *                            for whoever makes the call: crew's own App (`app`, its slug) or the login
 *   refused(args, r)         the refusal in a failed call (`refusalIn`)
 *   question(refusal)        the arguments of the one call that says when it resets, or null when no call should be made
 *   settle(refusal, answer, args, app)   writes down until when to wait, and returns the LimitError to throw
 * `read`, `save` and `now` are for tests.
 */
export function limitGate({ read = readLimits, save = saveLimits, now = Date.now } = {}) {
  const held = (who, limit) => {
    const hold = read()[who]?.[limit];
    return hold && hold.until > now() ? { limit, ...hold } : null;
  };
  return {
    check(args, app = null) {
      const who = whoOf(args, app);
      const hold = held(who, 'secondary') ?? held(who, limitOf(args));
      if (hold) throw new LimitError(hold, now());
    },
    refused: refusalIn,
    // The secondary limit is about asking too much, so nothing more is asked. A refusal that carries the reset itself
    // needs no question either.
    question: (refusal) => (refusal.limit === 'secondary' || limitInHeaders(refusal.headers)?.limit === refusal.limit ? null : limitQuestion(refusal.limit)),
    settle(refusal, answer, args, app = null) {
      const at = now();
      const who = whoOf(args, app);
      const all = read();
      const { limit } = refusal;
      let hold;
      if (limit === 'secondary') {
        const before = all[who]?.secondary;
        // Refused again soon after the last wait: that wait was too short.
        const again = before && at - before.until < SECONDARY_WAIT_MAX_MS ? (before.waits ?? 1) + 1 : 1;
        hold = { until: at + (refusal.retryAfter ?? Math.min(SECONDARY_WAIT_MS * 2 ** (again - 1), SECONDARY_WAIT_MAX_MS)), known: true, waits: again };
      } else {
        const said = limitInHeaders(refusal.headers);
        const reset = said?.limit === limit ? said : limitAnswer(limit, answer);
        hold = reset ? { until: reset.resetAt, known: true } : { until: at + UNKNOWN_RESET_MS, known: false };
      }
      save({ ...all, [who]: { ...all[who], [limit]: hold } });
      return new LimitError({ limit, ...hold }, at);
    },
  };
}

/**
 * What is left of both hourly limits, for `crew overview`: `[{ limit, size, left, resetAt }]`, or `{ limit, error }`
 * for one GitHub did not say. `ask(args)` runs one `gh` call without failing. With `repo`, those of the App
 * where crew is signed in as it for that repository. A limit known to be used up is not asked.
 */
export function limitsLeft(ask, repo = null) {
  return ['graphql', 'core'].map((limit) => {
    try {
      const { out } = ask(limitQuestion(limit, repo));
      return limitAnswer(limit, { stdout: out }) ?? { limit, error: 'GitHub did not say' };
    } catch (e) {
      if (!(e instanceof LimitError)) throw e;
      return e.limit === limit ? { limit, size: null, left: 0, resetAt: e.until } : { limit, error: e.message };
    }
  });
}
