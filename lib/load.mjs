// How busy a machine is: the settings that say what one may carry (`machine` in crew's own folder), and a reading of its
// load as the engine passes it on. Pure; the folder is read, and this machine measured, in lib/state.mjs, and what a
// reading means for where an agent starts is decided in lib/plan.mjs.
import { hostNamed } from './hosts.mjs';
import { CrewError } from './sh.mjs';

/** What this machine is called where a host would be named: in `crew next --load`, and in a brief's `Runs on:` line. */
export const MAIN = 'main machine';

/**
 * How much memory an agent of each role takes, in GB (`machine.needGb`): what is set aside for one that started so
 * recently that the machine's free memory does not show it yet. From a measurement on 22 December 2026: 20 agents of
 * several projects with all they had started, every eight seconds or so for twenty minutes. At rest an agent held 0.64 GB
 * (median; 0.58 to 0.81), whatever its role. At its peak, with an install, a build or tests running, half held more than
 * 1.1 GB and a quarter more than 2.7 GB. So: a worker near the upper end, since it runs the most; a reviewer less; and a
 * round, which only reads and writes issues, little more than an agent at rest.
 */
export const NEED_GB = { worker: 2, reviewer: 1.5, round: 0.8 };

/** How long a host may give no answer, without a break, before its agents count as lost (`machine.awayAfterMinutes`). */
export const HOST_AWAY_MINUTES = 20;

/** The least that may be set: under it, two readings that failed with a gap between them would be enough. */
export const HOST_AWAY_LEAST = 15;

const PRESSURES = ['memory', 'cpu', 'io', 'disk'];
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isGb = (v) => Number.isFinite(v) && v >= 0;

/**
 * What `machine` (in `file`) says this machine may carry over all projects, checked: `maxWorkers` and `maxReviewers`
 * (null: no limit), `minFreeGb` (null: the default reserve), `needGb` per role, `mainFirst`, and `awayAfterMinutes`, after
 * how long without an answer from another machine what its agents had goes on elsewhere. A mistyped one is
 * refused by name, as a host's is: a limit that quietly does not hold is noticed too late.
 */
export function readCarry(machine = {}, file = 'defaults.json') {
  const need = (ok, name, must, got) => {
    if (!ok) throw new CrewError(`machine.${name} in ${file} must be ${must}; it is ${JSON.stringify(got)}.`);
  };
  const { maxWorkers = null, maxReviewers = null, minFreeGb = null, needGb = null, mainFirst = null, awayAfterMinutes = null } = machine;
  for (const [name, v] of Object.entries({ maxWorkers, maxReviewers })) need(v === null || isCount(v), name, 'a whole number of 0 or more, or left out for no limit', v);
  need(minFreeGb === null || isGb(minFreeGb), 'minFreeGb', 'a number of 0 or more, or left out', minFreeGb);
  need(needGb === null || (isObject(needGb) && Object.entries(needGb).every(([role, v]) => role in NEED_GB && isGb(v))), 'needGb', `an object with a number of GB for any of ${Object.keys(NEED_GB).join(', ')}, or left out`, needGb);
  need(mainFirst === null || typeof mainFirst === 'boolean', 'mainFirst', 'true or false, or left out', mainFirst);
  need(awayAfterMinutes === null || (isCount(awayAfterMinutes) && awayAfterMinutes >= HOST_AWAY_LEAST), 'awayAfterMinutes', `a whole number of minutes, ${HOST_AWAY_LEAST} or more, or left out for ${HOST_AWAY_MINUTES}`, awayAfterMinutes);
  return { maxWorkers, maxReviewers, minFreeGb, needGb: { ...NEED_GB, ...needGb }, mainFirst: mainFirst ?? false, awayAfterMinutes: awayAfterMinutes ?? HOST_AWAY_MINUTES };
}

/** The parts of a reading crew uses, from what T3 Code gives (`machine` of `t3_environment_read`); null when it is none. */
export function readingOf(value, at) {
  const m = isObject(value?.machine) ? value.machine : value;
  if (!isObject(m) || !isGb(m.memoryAvailableGb)) return null;
  const numbers = ['memoryAvailableGb', 'memoryTotalGb', 'cpuCount', 'cpuUsedPercent', 'diskFreeGb'].filter((k) => isGb(m[k])).map((k) => [k, m[k]]);
  const pressure = Object.fromEntries(PRESSURES.filter((k) => typeof m.pressure?.[k] === 'string').map((k) => [k, m.pressure[k]]));
  return { at, ...Object.fromEntries(numbers), ...(Object.keys(pressure).length ? { pressure } : {}) };
}

/**
 * The load the engine read (`crew next --load`): JSON with, per machine by its name, what `t3_environment_read` gave,
 * or null for one that did not answer. Whoever can tell more than that nothing usable came says so: `{ "answers": true }` for
 * a machine that is there although its load could not be read, and `{ "answers": null }` when it could not be asked at all,
 * which says nothing about it. Returns `[{ host, reading, answers }]`, `host` null for this machine, `reading` null for no
 * reading, and `answers` true, false or null for not known. Anything else is refused, naming what is wrong: a reading that is quietly dropped would send the
 * agents where the numbers alone say.
 */
export function readLoads(text, hosts, at) {
  let given;
  try {
    given = JSON.parse(text);
  } catch {
    given = null;
  }
  if (!isObject(given)) {
    throw new CrewError('--load takes JSON: {"<host of loadWanted>": <the `machine` that t3_environment_read gave, or null when it did not answer>}. A shell that drops the double quotes can pass it on standard input instead, with --load -');
  }
  return Object.entries(given).map(([name, value]) => {
    const host = name.trim().toLowerCase() === MAIN ? null : hostNamed(hosts, name);
    if (isObject(value) && Object.keys(value).join() === 'answers' && [true, null].includes(value.answers)) return { host, reading: null, answers: value.answers };
    const reading = value === null ? null : readingOf(value, at);
    if (value !== null && !reading) throw new CrewError(`--load gives no memoryAvailableGb for "${name}". Pass the \`machine\` that t3_environment_read gave, or null when it did not answer.`);
    return { host, reading, answers: reading !== null };
  });
}
