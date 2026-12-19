// Recurring chores: work that comes back on a schedule, kept in a project's `.crew/chores.json` and filed as an
// ordinary task when it is due. Nothing records when a chore last ran: the board does. Each task filed for a chore
// carries its key (the same hidden marker `crew import` uses), and the newest of those says when it was last filed.
import { CrewError } from './sh.mjs';
import { briefProblems, parseFields } from './model.mjs';
import { withKey } from './import.mjs';

export const CHORES_FILE = '.crew/chores.json';

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `every` in milliseconds: a whole number above zero followed by `m`, `h` or `d` ("30m", "12h", "7d"). null if not. */
export function parseEvery(every) {
  const m = /^\s*(\d+)\s*([mhd])\s*$/.exec(typeof every === 'string' ? every : '');
  if (!m || Number(m[1]) === 0) return null;
  return Number(m[1]) * UNIT_MS[m[2]];
}

const text = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * Reads the text of a chores file. Returns the chores that can be filed, each with `everyMs`, and a problem for every
 * one that cannot. A broken entry is left out and the rest still count: one typo must not stop every other chore.
 * A file that is not a list of entries gives no chores at all. `raw` null means the project has no chores file.
 */
export function readChores(raw) {
  if (raw == null) return { chores: [], problems: [] };
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { chores: [], problems: [`${CHORES_FILE} is not valid JSON: ${e.message}`] };
  }
  if (!Array.isArray(data)) return { chores: [], problems: [`${CHORES_FILE} must hold a list of chores: [{ "key", "every", "title", "body", "area" }].`] };

  const chores = [];
  const problems = [];
  const seen = new Set();
  data.forEach((entry, i) => {
    const name = entry && text(entry.key) ? `"${entry.key}"` : `number ${i + 1}`;
    const wrong = [];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) wrong.push('it is not an object.');
    else {
      if (!text(entry.key)) wrong.push('it has no "key".');
      else if (seen.has(entry.key)) wrong.push('its key appears twice.');
      if (parseEvery(entry.every) == null) wrong.push(`"every" must be a whole number with m, h or d, such as "12h" or "7d"; it is ${JSON.stringify(entry.every ?? null)}.`);
      if (!text(entry.title)) wrong.push('it has no "title".');
      if (typeof entry.body !== 'string') wrong.push('it has no "body".');
      // Filed ready, so it must be a brief a worker can act on, like any task made ready.
      else wrong.push(...briefProblems(entry.body));
      if (entry.area != null && typeof entry.area !== 'string') wrong.push('"area" must be text, such as "docs" or "docs, ci".');
    }
    if (entry && text(entry.key)) seen.add(entry.key);
    if (wrong.length) problems.push(`Chore ${name} in ${CHORES_FILE} is not filed: ${wrong.join(' ')}`);
    else chores.push({ key: entry.key, every: entry.every, everyMs: parseEvery(entry.every), title: entry.title, body: entry.body, area: entry.area ?? null });
  });
  return { chores, problems };
}

/** The chore with this key, or an error that says why it cannot be filed. */
export function choreToFile({ chores, problems }, key) {
  const chore = chores.find((c) => c.key === key);
  if (chore) return chore;
  const problem = problems.find((p) => p.startsWith(`Chore "${key}" `));
  if (problem) throw new CrewError(problem);
  throw new CrewError(`${CHORES_FILE} has no chore "${key}".${chores.length ? ` It has: ${chores.map((c) => c.key).join(', ')}.` : ''}`);
}

/** The body a chore's task is filed with: the brief, its area unless the brief names one, and the hidden key. */
export function choreBody(chore) {
  let body = chore.body;
  if (chore.area && !parseFields(body).area.length) body = `${body.trimEnd()}\n\nArea: ${chore.area}\n`;
  return withKey(body, chore.key);
}
