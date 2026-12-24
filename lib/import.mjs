// Filing many tasks at once, where they refer to each other by a key of the caller's choosing ("S4-091", "login")
// instead of issue numbers that do not exist yet.
import { criteriaProblems, filedAs } from './criteria.mjs';
import { CrewError } from './sh.mjs';
import { STATE_LABELS, marker, parseFields, setDependsOn } from './model.mjs';

const KEY_RE = /<!--\s*crew:key\s+(\{.*?\})\s*-->/;

/** The key an issue was imported under, if any. */
export function keyOf(body = '') {
  const m = KEY_RE.exec(body);
  if (!m) return null;
  try {
    return JSON.parse(m[1]).key ?? null;
  } catch {
    return null;
  }
}

const isNumber = (d) => /^#?\d+$/.test(String(d));
/** `owner/name#34`: an issue of another repository, written into the body as it is. */
const isOutsideRef = (d) => /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#\d+$/.test(String(d));

export const withKey = (body, key) => `${body.trimEnd()}\n\n${marker('key', { key })}\n`;

/**
 * Decides what an import has to do. `existing` maps keys already on the board to issue numbers, so running the same
 * import twice creates nothing the second time.
 *
 * Returns the entries to create, ordered so that everything an entry depends on is created before it. That way each
 * issue is filed complete, with real numbers in its `Depends on:` line, and is never startable ahead of its
 * dependencies.
 */
export function planImport(entries, existing = new Map()) {
  const byKey = new Map();
  for (const e of entries) {
    if (!e.key || !e.title || typeof e.body !== 'string') throw new CrewError(`Every entry needs "key", "title" and "body". Offending entry: ${JSON.stringify(e).slice(0, 120)}`);
    if (byKey.has(e.key)) throw new CrewError(`The key "${e.key}" appears twice.`);
    byKey.set(e.key, e);
  }
  for (const e of entries) {
    for (const d of e.dependsOn ?? []) {
      if (!isNumber(d) && !isOutsideRef(d) && !byKey.has(d) && !existing.has(d)) throw new CrewError(`"${e.key}" depends on "${d}", which is neither in this file nor on the board.`);
    }
  }

  const order = [];
  const state = new Map(); // key -> 'visiting' | 'done'
  const visit = (key, trail) => {
    if (existing.has(key) || state.get(key) === 'done') return;
    if (state.get(key) === 'visiting') throw new CrewError(`These tasks depend on each other in a circle: ${[...trail, key].join(' → ')}`);
    state.set(key, 'visiting');
    for (const d of byKey.get(key).dependsOn ?? []) {
      if (!isNumber(d) && !isOutsideRef(d) && byKey.has(d)) visit(d, [...trail, key]);
    }
    state.set(key, 'done');
    order.push(byKey.get(key));
  };
  for (const e of entries) visit(e.key, []);

  return { create: order, skip: entries.filter((e) => existing.has(e.key)).map((e) => e.key) };
}

/** The final body of an entry, once the numbers of everything it depends on are known. */
export function bodyFor(entry, numbers, extraDeps = []) {
  const deps = (entry.dependsOn ?? []).map((d) => (isNumber(d) ? Number(String(d).replace('#', '')) : isOutsideRef(d) ? d : numbers.get(d)));
  return withKey(setDependsOn(entry.body, [...new Set([...deps, ...extraDeps])]), entry.key);
}

/**
 * How each task among the entries is filed: a map of its key to `{ ready, why }` (`filedAs` in lib/criteria.mjs).
 * `"ready": false` in the file makes a draft, and so does `draft`, for all of them. `"ready": true` says that one is
 * ready whatever its text says, but not that a worker can meet a criterion nobody can meet alone. `numbers` maps the
 * keys already on the board: a criterion may speak of the result of a task it depends on.
 */
export function entryStates(entries, numbers = new Map(), { draft = false, force = false, repo = null } = {}) {
  const states = new Map();
  for (const e of entries.filter((x) => !x.question)) {
    const body = bodyFor({ ...e, dependsOn: (e.dependsOn ?? []).filter((d) => isNumber(d) || isOutsideRef(d) || numbers.has(d)) }, numbers);
    if (draft || e.ready !== true) states.set(e.key, filedAs(body, { draft: draft || e.ready === false, force, repo }));
    else {
      const why = force ? [] : criteriaProblems(body, { repo });
      states.set(e.key, { ready: !why.length, why });
    }
  }
  return states;
}

const same = (a, b) => (a ?? '').replace(/\r\n/g, '\n').trim() === (b ?? '').replace(/\r\n/g, '\n').trim();

/**
 * For entries already on the board: which issues should be brought in line with the file.
 * `issues` maps key -> { number, title, body, state, labels }. `numbers` maps every known key to its issue number.
 *
 * Work that has started is never rewritten under the agent doing it, and a dependency somebody added on the board
 * (a question raised with `crew ask --blocks`, say) is kept even though the file does not know about it.
 */
export function planUpdates(entries, issues, numbers) {
  const fromThisFile = new Set(numbers.values());
  const out = { update: [], inFlight: [], closed: [], unchanged: [] };
  for (const e of entries) {
    const issue = issues.get(e.key);
    if (!issue) continue;
    if (issue.state !== 'OPEN') out.closed.push(e.key);
    else if (issue.labels.some((l) => l === 'in-progress' || l === 'in-review')) out.inFlight.push(e.key);
    else {
      const addedOnBoard = parseFields(issue.body).deps.filter((n) => !fromThisFile.has(n));
      const body = bodyFor(e, numbers, addedOnBoard);
      // Only where the file says so in as many words: what somebody left a draft on the board does not start because a
      // file is silent about it.
      const makeReady = e.ready === true && !e.question && !issue.labels.some((l) => STATE_LABELS.includes(l));
      if (same(body, issue.body) && e.title === issue.title && !makeReady) out.unchanged.push(e.key);
      else out.update.push({ key: e.key, number: issue.number, title: e.title, body, makeReady });
    }
  }
  return out;
}

/**
 * Files the entries `planImport` returned, in its order. `file(entry, body)` creates one issue and returns its number;
 * `find(key)` looks for an issue with that key on the board and returns its number, or null. `numbers` maps the keys
 * already known to their issue numbers, and is filled in as entries are filed.
 *
 * A connection that drops while an issue is being created leaves it unknown whether GitHub filed it. Filing again
 * blindly could make a second one, so the board is asked first: if the key turned up, the entry counts as filed. Only
 * a connection failure is handled this way; a refusal stops the import as before, since the next entry would be
 * refused the same way. An entry that still cannot be filed is reported, along with what depends on it (filing those
 * without their dependency would let them start too early), and the rest of the import goes on.
 */
export function fileEntries(list, { file, find, numbers = new Map(), tries = 3 }) {
  const created = [];
  const failed = [];
  const notFiled = new Set();
  for (const e of list) {
    const missing = (e.dependsOn ?? []).find((d) => notFiled.has(d));
    if (missing !== undefined) {
      notFiled.add(e.key);
      failed.push({ key: e.key, reason: `Depends on "${missing}", which was not filed.` });
      continue;
    }
    let number = null;
    let reason = null;
    for (let attempt = 1; attempt <= tries && number == null && !reason; attempt++) {
      try {
        number = file(e, bodyFor(e, numbers));
      } catch (err) {
        if (!err.connection) throw err;
        try {
          number = find(e.key);
        } catch (lookErr) {
          if (!lookErr.connection) throw lookErr;
          // Without a look at the board another try might file it twice.
          reason = 'The connection to GitHub dropped while filing it, and the board could not be checked afterwards.';
        }
        if (number == null && !reason && attempt === tries) reason = `The connection to GitHub dropped on each of ${tries} tries.`;
      }
    }
    if (number == null) {
      notFiled.add(e.key);
      failed.push({ key: e.key, reason });
      continue;
    }
    numbers.set(e.key, number);
    created.push({ key: e.key, issue: number });
  }
  return { created, failed };
}
