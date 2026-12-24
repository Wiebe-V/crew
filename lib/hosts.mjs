// The other machines of the owner's that this one may start agents on (`machine.hosts` in crew's own folder): what an
// entry must look like, and the opaque tag that stands for one on the board. Pure; the folder itself is read in
// lib/state.mjs, and which agent goes where is decided in lib/plan.mjs.
import { createHmac } from 'node:crypto';
import { CrewError } from './sh.mjs';

/** What may run on a host. A job is a worker's, and goes there only when its brief says so; after-merge steps never do. */
export const HOST_ROLES = ['worker', 'reviewer', 'round'];

const HOST_KEYS = ['name', 'environmentId', 'crew', 'maxAgents', 'minFreeGb', 'until', 'models', 'projects'];
const PROJECT_KEYS = ['projectId', 'roles', 'maxAgents', 'maxWorkers', 'maxReviewers', 'models'];
const MODEL_ROLES = ['engine', 'worker', 'reviewer', 'manager'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isCount = (v) => Number.isInteger(v) && v >= 0;

/** Whether `v` is a day (`2027-01-31`) or a time (`2027-01-31T18:00:00Z`) that exists. */
function isDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}(T.+)?$/.test(v) || Number.isNaN(Date.parse(v))) return false;
  // Some engines read February 31 as March 3.
  const day = new Date(`${v.slice(0, 10)}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === v.slice(0, 10);
}

/**
 * The hosts in `value` (`machine.hosts`), checked: [] when it is unset. Anything wrong is refused with a message that
 * names the setting and `file`: a host that is quietly left out, or a limit that is mistyped and so does not hold,
 * would only be noticed on the other machine.
 */
export function readHosts(value, file = 'defaults.json') {
  if (value === undefined || value === null) return [];
  const refuse = (at, must, got) => {
    throw new CrewError(`${at} in ${file} ${must}${got === undefined ? '' : `; it is ${JSON.stringify(got)}`}.`);
  };
  const need = (ok, at, must, got) => {
    if (!ok) refuse(at, must, got === undefined ? null : got);
  };
  const known = (o, keys, at) => {
    const odd = Object.keys(o).find((k) => !keys.includes(k));
    if (odd !== undefined) refuse(`${at}.${odd}`, `is not a setting crew knows (${keys.join(', ')})`);
  };
  /** The models of a host, or of one project on it. */
  const models = (v, at) => {
    need(v == null || isObject(v), at, 'must be an object with a model per role, or left out', v);
    known(v ?? {}, MODEL_ROLES, at);
    for (const [role, m] of Object.entries(v ?? {})) {
      const ok = m === null || (isObject(m) && isText(m.provider) && isText(m.model) && (m.effort == null || isText(m.effort)));
      need(ok, `${at}.${role}`, 'must be { "provider": "...", "model": "...", "effort": "..." }', m);
    }
  };
  need(Array.isArray(value), 'machine.hosts', 'must be a list of hosts', value);
  const seen = { name: new Set(), environmentId: new Set() };
  return value.map((h, i) => {
    const at = `machine.hosts[${i}]`;
    need(isObject(h), at, 'must be an object', h);
    known(h, HOST_KEYS, at);
    for (const key of ['name', 'environmentId', 'crew']) need(isText(h[key]), `${at}.${key}`, 'must be a text', h[key]);
    // The path goes between double quotes in the command an agent runs there.
    need(!/["\r\n]/.test(h.crew), `${at}.crew`, 'must be a path without quotes', h.crew);
    need(!/^--/.test(h.name), `${at}.name`, 'must not start with "--"', h.name);
    for (const key of ['name', 'environmentId']) {
      const id = h[key].toLowerCase();
      need(!seen[key].has(id), `${at}.${key}`, 'must be of one host only', h[key]);
      seen[key].add(id);
    }
    need(isCount(h.maxAgents), `${at}.maxAgents`, 'must be a whole number of 0 or more', h.maxAgents);
    need(h.minFreeGb == null || (Number.isFinite(h.minFreeGb) && h.minFreeGb >= 0), `${at}.minFreeGb`, 'must be a number of 0 or more, or left out', h.minFreeGb);
    need(h.until == null || isDate(h.until), `${at}.until`, 'must be a date like "2027-01-31", or left out', h.until);
    models(h.models, `${at}.models`);
    need(isObject(h.projects), `${at}.projects`, 'must be an object with an entry per repository', h.projects);
    for (const [repo, p] of Object.entries(h.projects)) {
      const pat = `${at}.projects["${repo}"]`;
      need(/^[^/\s]+\/[^/\s]+$/.test(repo), pat, 'must be named after a repository, owner/name', repo);
      need(isObject(p), pat, 'must be an object', p);
      known(p, PROJECT_KEYS, pat);
      need(isText(p.projectId), `${pat}.projectId`, 'must be a text', p.projectId);
      need(Array.isArray(p.roles) && p.roles.every((r) => HOST_ROLES.includes(r)), `${pat}.roles`, `must be a list with any of ${HOST_ROLES.map((r) => `"${r}"`).join(', ')}`, p.roles);
      for (const key of ['maxAgents', 'maxWorkers', 'maxReviewers']) need(p[key] == null || isCount(p[key]), `${pat}.${key}`, 'must be a whole number of 0 or more, or left out', p[key]);
      models(p.models, `${pat}.models`);
    }
    return h;
  });
}

/**
 * What stands for a host on the board. A repository may be public, so a run's record there never names the machine: it
 * holds this tag, made from the host's environment id with a secret (`secret`) that never leaves this machine. The
 * same host always gets the same tag, so any later tick finds it again, and nobody without the secret can tell which
 * machine it is, not even one who knows its id.
 */
export const hostTag = (secret, environmentId) => createHmac('sha256', secret).update(environmentId).digest('hex').slice(0, 12);

/** The host called `name`, whatever its case. Throws, naming the hosts there are. */
export function hostNamed(hosts, name) {
  const host = typeof name === 'string' ? hosts.find((h) => h.name.toLowerCase() === name.trim().toLowerCase()) : null;
  if (host) return host;
  const have = hosts.length ? `Hosts: ${hosts.map((h) => h.name).join(', ')}.` : 'This machine has no hosts (`machine.hosts` in its defaults.json).';
  throw new CrewError(`No host is called "${typeof name === 'string' ? name : ''}". ${have}`);
}

/**
 * The tag a new run marker gets when the call that writes it names no host: that of the run it is about, found in
 * `runs` (the markers so far, oldest first) by its agent (`ref`) or thread, else, for a call that records the agent of
 * a reservation (`ref` or `thread` given), that of the newest reservation. So an agent stays on its machine in the
 * record when the engine restarts its clock or forgets to name the host again. null: it runs here.
 */
export function inheritedTag(runs, { ref = null, thread = null } = {}) {
  if (!ref && !thread) return null;
  const list = [...(runs ?? [])].reverse();
  const same = list.find((r) => (ref && r.ref === ref) || (thread && r.thread === thread));
  if (same) return same.host ?? null;
  const newest = list[0];
  return newest && !newest.ref && !newest.thread ? (newest.host ?? null) : null;
}
