// Numbers that tasks running side by side would otherwise both take: database migrations, schema versions, versions
// of generated files. A worker that picks "the next one" from the base branch picks the same as a worker beside it,
// and the second to merge breaks the branch. So the crew hands them out instead. The counters live in one issue of
// the project, labelled `counters`, as a list of `name: next free number`; `crew claim` takes what a task's `Takes:`
// line asks for and records what it gave in its comment on the task. Only the engine claims, one task at a time, so
// nothing else races it. Everything here is pure; bin/crew.mjs reads and writes GitHub.
import { COUNTER_NAME } from './model.mjs';

export const COUNTERS_LABEL = 'counters';
export const COUNTERS_TITLE = 'Counters';
export const COUNTERS_COLOR = 'c2e0c6';
export const COUNTERS_DESCRIPTION = 'The next free number of each kind the crew hands out';

/** The counters in the body of the counters issue: `{ name: next free number }`. Lines that are not `name: n` are text. */
export function parseCounters(body = '') {
  const out = {};
  const re = /^[ \t]*(?:[-*][ \t]*)?`?([A-Za-z0-9][A-Za-z0-9._-]*)`?[ \t]*:[ \t]*(\d+)[ \t]*$/gm;
  for (const [, name, n] of String(body ?? '').matchAll(re)) out[name.toLowerCase()] = Number(n);
  return out;
}

/** The body of the counters issue for these counters, with a line on what it is for people who open it. */
export function formatCounters(counters) {
  const lines = Object.keys(counters)
    .sort()
    .map((name) => `- ${name}: ${counters[name]}`);
  return `The next free number of each kind the crew hands out. A task asks for numbers with a \`Takes:\` line, and \`crew claim\` hands them out when a worker starts it, so two tasks running side by side never take the same one.

Edit with \`crew counter set <name> <number>\`, not by hand: a number that was handed out must never be handed out again.

${lines.join('\n')}
`;
}

/** The oldest open counters issue among the open issues, as `pickPlaybook` picks the playbook. */
export const pickCounters = (issues) =>
  issues.filter((i) => i.kind === 'counters').reduce((oldest, i) => (oldest && oldest.number < i.number ? oldest : i), null);

/**
 * The numbers a task was given, from its `run` markers: `{ name: [numbers] }`. Each claim that hands out numbers
 * records everything the task holds by then, so the newest such marker is the whole of it.
 */
export function givenNumbers(runs = []) {
  const withNumbers = (runs ?? []).filter((r) => r.numbers && typeof r.numbers === 'object');
  return withNumbers.length ? withNumbers[withNumbers.length - 1].numbers : {};
}

/** What a task asks for and has not been given yet: `[{ name, count }]`. A released task keeps what it was given. */
export const owedNumbers = (takes = [], given = {}) =>
  (takes ?? []).map(({ name, count }) => ({ name, count: count - (given[name]?.length ?? 0) })).filter((t) => t.count > 0);

/**
 * What the tasks of a group ask for together, as one task's `{ takes, badTakes }`: they are one pull request, so one
 * number of each kind does for all of them, or as many as the line that asks for most.
 */
export function groupTakes(tasks) {
  const counts = new Map();
  for (const { name, count } of tasks.flatMap((t) => t.takes ?? [])) counts.set(name, Math.max(counts.get(name) ?? 0, count));
  return { takes: [...counts].map(([name, count]) => ({ name, count })), badTakes: [...new Set(tasks.flatMap((t) => t.badTakes ?? []))] };
}

/**
 * Why a task cannot be given its numbers now, as sentences; empty when it can. A `Takes:` entry that cannot be read,
 * and a name the counters issue has no counter for, are both the manager's to fix.
 */
export function takesProblems(task, counters = {}, given = {}) {
  const problems = [];
  if (task.badTakes?.length) {
    problems.push(`Its "Takes:" line has ${task.badTakes.map((b) => `"${b}"`).join(', ')}, which is not a counter name or "name xN".`);
  }
  const missing = owedNumbers(task.takes, given)
    .map((t) => t.name)
    .filter((name) => !Number.isInteger((counters ?? {})[name]));
  if (missing.length) {
    problems.push(`It takes ${missing.map((m) => `"${m}"`).join(', ')}, which has no counter. Set one from what the base branch holds: \`crew counter set <name> <next free number>\`.`);
  }
  return problems;
}

/**
 * Hands out what a task is owed. Returns the counters moved on, what this claim took, and everything the task holds
 * now. Counters only ever move forward here: a number once handed out is not handed out again.
 */
export function handOut(counters, takes, given = {}) {
  const next = { ...counters };
  const took = {};
  const numbers = Object.fromEntries(Object.entries(given ?? {}).map(([k, v]) => [k, [...v]]));
  for (const { name, count } of owedNumbers(takes, given)) {
    const start = next[name];
    took[name] = Array.from({ length: count }, (_, i) => start + i);
    next[name] = start + count;
    numbers[name] = [...(numbers[name] ?? []), ...took[name]];
  }
  return { counters: next, took, numbers };
}

/** `demo 5; migration 12, 13`, or '' when there are none. */
export const numbersText = (numbers = {}) =>
  Object.entries(numbers ?? {})
    .filter(([, list]) => list?.length)
    .map(([name, list]) => `${name} ${list.join(', ')}`)
    .join('; ');

/** Whether a name can be a counter's. */
export const counterNameOk = (name) => COUNTER_NAME.test(String(name ?? ''));

/**
 * What a worker or reviewer is told about numbers, or '' for a task that takes none. `kinds` are the names the
 * project counts, so "a number of a counted kind" means something concrete.
 */
export function numbersRule({ takes = [], numbers = {}, kinds = [] }, who) {
  const given = numbersText(numbers);
  if (!(takes ?? []).length && !given) return '';
  const counted = [...new Set([...kinds, ...Object.keys(numbers ?? {}), ...(takes ?? []).map((t) => t.name)])].sort();
  const kindsText = counted.map((k) => `\`${k}\``).join(', ');
  if (!given) {
    return who === 'reviewer'
      ? `\nThis task asks for numbers (${kindsText}) but none were handed out to it. Any number of those kinds in the change was chosen by the worker: reject it.\n`
      : `\nThis task asks for numbers (${kindsText}) but none were handed out to it. Do not choose any yourself: end with \`RESULT: blocked=no numbers were handed out\`.\n`;
  }
  if (who === 'reviewer') {
    return `\nThe crew handed this task these numbers: ${given}. It counts numbers of these kinds for the project: ${kindsText}. The change must use exactly the numbers given. A number of a counted kind that was not given to this task (one picked as "the next" from the base branch, say) is a required change: reject it.\n`;
  }
  return `\nThe crew handed this task these numbers: ${given}. Use exactly these. Never take a number of a counted kind (${kindsText}) that was not given to you, even if it looks free on the base branch: another task may hold it. If you need one more, do not help yourself; end with \`RESULT: blocked=<which number you need and why>\`.\n`;
}
