// crew's own GitHub App: an identity with its own room under GitHub's limits, and the only one that sets the review
// status. The machine's settings name it (`machine.app` in defaults.json) and say where its private key lies, never the
// key itself. With the key crew signs a request (a JWT) that asks GitHub for a token of an hour, for one repository.
// Neither the key nor a token is ever written, printed or passed as an argument: a token lives in the memory of the
// one command that asked for it, and reaches `gh` through its environment (lib/sh.mjs). Who acts as whom is decided in
// lib/identity.mjs. A machine can have several Apps, each for projects of its own: a project has one App at a time.
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { CrewError } from './sh.mjs';

const isId = (v) => Number.isInteger(v) && v > 0;

const isSlug = (v) => typeof v === 'string' && /^[A-Za-z0-9-]+$/.test(v);

/** A private key in the settings, also one pasted without its first line: the text of an RSA key begins with MII. */
const KEY_TEXT = /PRIVATE KEY|MII[A-Za-z0-9+/]{40}/;

/**
 * `machine.app`, checked: a list of `{ slug, id, keyFile, projects }`, empty when there is none. The setting is one App
 * or a list of them. `projects` maps each repository (lower case) to `{ installation, former }`: the installation of
 * the App that covers it, and the slugs of the Apps that recorded on it before. A repository belongs to one App only.
 * Without `keyFile` this machine believes what the App writes but cannot act as it: a second machine, which should not
 * hold the key. `where` names the file in errors, `home` is what a relative `keyFile` is relative to. An error never
 * repeats a value: a key pasted where its path belongs must not end up on a screen.
 */
export function readApps(value, where, home) {
  if (value === undefined || value === null) return [];
  if (KEY_TEXT.test(JSON.stringify(value))) throw badApp('machine.app', where, 'holds the private key itself. Move the key to a file of its own and give that file\'s path as "keyFile"');
  const apps = Array.isArray(value) ? value.map((v, i) => readApp(v, `machine.app[${i}]`, where, home)) : [readApp(value, 'machine.app', where, home)];
  const seen = new Set();
  for (const repo of apps.flatMap((app) => Object.keys(app.projects))) {
    if (seen.has(repo)) throw badApp('machine.app', where, `names ${repo} under two Apps. A project has one App: keep it under the one crew acts as there, and name the other as "former" beside its "installation" if it recorded on it before`);
    seen.add(repo);
  }
  return apps;
}

const badApp = (at, where, what) => new CrewError(`${at} in ${where}: ${what}. See roles/setup.md, "A GitHub identity of its own".`);

/** One App of `machine.app`; `at` says which in errors. */
function readApp(value, at, where, home) {
  const bad = (what) => badApp(at, where, what);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw bad('must be an object');
  const { slug, id, keyFile = null, projects } = value;
  const unknown = Object.keys(value).filter((k) => !['slug', 'id', 'keyFile', 'projects'].includes(k));
  if (unknown.length) throw bad(`has keys crew does not know: ${unknown.join(', ')}`);
  if (!isSlug(slug)) throw bad('"slug" must be the App\'s name as in its address, github.com/apps/<slug>');
  if (id !== undefined && !isId(id)) throw bad('"id" must be the App\'s id, a number');
  if (keyFile !== null && (typeof keyFile !== 'string' || !keyFile)) throw bad('"keyFile" must be the path of the file that holds the App\'s private key');
  if (keyFile !== null && !isId(id)) throw bad('"keyFile" needs the App\'s "id" beside it');
  if (typeof projects !== 'object' || projects === null || Array.isArray(projects)) throw bad('"projects" must map each "<owner>/<repository>" to { "installation": <number> }');
  const out = {};
  for (const [repo, p] of Object.entries(projects)) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw bad('every key of "projects" must be "<owner>/<repository>"');
    if (keyFile !== null && !isId(p?.installation)) throw bad(`"installation" of ${repo} must be the number of the App's installation on that account`);
    const former = p?.former ?? [];
    if (!Array.isArray(former) || !former.every(isSlug)) throw bad(`"former" of ${repo} must be a list of the slugs of the Apps that recorded on it before`);
    if (former.some((f) => f.toLowerCase() === slug.toLowerCase())) throw bad(`"former" of ${repo} names the App it has now`);
    out[repo.toLowerCase()] = { installation: p?.installation ?? null, former };
  }
  return { slug, id: id ?? null, keyFile: keyFile === null ? null : (isAbsolute(keyFile) ? keyFile : join(home, keyFile)).replace(/\\/g, '/'), projects: out };
}

/**
 * The App for one project, of those `readApps` gave: `{ slug, id, keyFile, installation, former }`, or null when it is
 * no project of any. `former` are only believed as having recorded there (lib/writers.mjs): crew never acts as them.
 */
export function appFor(apps, repo) {
  const key = repo.toLowerCase();
  const app = apps.find((a) => Object.hasOwn(a.projects, key));
  return app ? { slug: app.slug, id: app.id, keyFile: app.keyFile, ...app.projects[key] } : null;
}

const base64url = (value) => Buffer.from(value).toString('base64url');

/** The App's private key. An error says what is wrong with the file, never what is in it. */
function privateKey(app) {
  let text;
  try {
    text = readFileSync(app.keyFile, 'utf8');
  } catch (e) {
    throw new CrewError(`The private key of crew's GitHub App could not be read: ${app.keyFile} (${e.code ?? 'unreadable'}).`);
  }
  try {
    return createPrivateKey(text);
  } catch {
    throw new CrewError(`${app.keyFile} does not hold a private key crew can use. It must be the .pem file GitHub made for the App.`);
  }
}

/**
 * What the App shows GitHub to ask for a token: signed with its key, good for a few minutes. It is dated a minute back,
 * as GitHub advises, for a clock that runs ahead.
 */
export function appJwt(app, now = Date.now()) {
  const at = Math.floor(now / 1000);
  const body = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify({ iat: at - 60, exp: at + 8 * 60, iss: String(app.id) }))}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), privateKey(app)).toString('base64url')}`;
}

/** How long one request as the App may take, and the pauses before another try when no answer came. */
const TIME_LIMIT_MS = 20_000;
const PAUSES_MS = [1000, 4000];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One request signed by the App itself. Not through `gh`: it cannot send this kind of signature except as an argument,
 * which other programs on the machine can see. Asking for a token twice is harmless, so any request is tried again
 * when the connection failed. `io` (`fetch`, `now`, `sleep`) is for tests.
 */
async function askAsApp(app, method, path, body, { fetch = globalThis.fetch, now = Date.now, sleep = pause } = {}) {
  const jwt = appJwt(app, now());
  const failed = (why) => new CrewError(`crew's GitHub App (${app.slug}) could not sign in: ${why}.`);
  for (let attempt = 0; ; attempt += 1) {
    let res = null;
    let answer = null;
    let why;
    try {
      res = await fetch(`https://api.github.com${path}`, {
        method,
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${jwt}`, 'User-Agent': 'crew', 'X-GitHub-Api-Version': '2022-11-28' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIME_LIMIT_MS),
      });
      answer = await res.json();
      why = `GitHub answered ${res.status}${typeof answer?.message === 'string' ? ` (${answer.message})` : ''}`;
    } catch (e) {
      why = res ? `GitHub answered ${res.status} without anything readable` : `no answer from GitHub (${e.cause?.code ?? e.name})`;
    }
    if (res?.ok && answer) return answer;
    const again = !res || res.status >= 500;
    if (again && attempt < PAUSES_MS.length) {
      await sleep(PAUSES_MS[attempt]);
      continue;
    }
    if (res?.status === 401) why += '. The "id" and the key do not belong together, or this machine\'s clock is wrong';
    if (res?.status === 404) why += '. GitHub knows no App with this "id", or the App has no installation with this number';
    if (res?.status === 422) why += '. The App is not installed on this repository';
    throw failed(why);
  }
}

/** A token of an hour for the App, for this one repository, so that work on one project cannot reach another. */
export async function installationToken(app, repo, io) {
  const answer = await askAsApp(app, 'POST', `/app/installations/${app.installation}/access_tokens`, { repositories: [repo.split('/')[1]] }, io);
  if (typeof answer.token !== 'string' || !answer.token) throw new CrewError(`crew's GitHub App (${app.slug}) could not sign in: GitHub gave no token.`);
  return answer.token;
}

/** What crew needs the App's installation to be allowed to do. */
export const APP_NEEDS = { metadata: 'read', contents: 'write', issues: 'write', pull_requests: 'write', statuses: 'write', checks: 'read' };
/**
 * What a project may give it besides: GitHub refuses a merge that changes a workflow file without `workflows`, and
 * `actions` is for reading the CI workflows that open a stopped line (`readBranchRuns` in lib/snapshot.mjs).
 */
export const APP_MAY = { workflows: 'write', actions: 'read' };

const LEVELS = ['read', 'write', 'admin'];
const level = (v) => LEVELS.indexOf(v);

/**
 * What an installation may do, from GitHub's answer about it: `may` (each permission with its level, and which
 * repositories), `missing` (what crew needs and does not have) and `tooWide` (what it has and crew never uses).
 */
export function installationReport({ permissions = {}, repository_selection: selection }) {
  const allowed = { ...APP_NEEDS, ...APP_MAY };
  const given = Object.entries(permissions).sort(([a], [b]) => a.localeCompare(b));
  return {
    may: { repositories: selection ?? null, ...Object.fromEntries(given) },
    missing: Object.entries(APP_NEEDS).filter(([name, need]) => level(permissions[name]) < level(need)).map(([name, need]) => `${name}: ${need}`),
    tooWide: [
      ...(selection === 'all' ? ['it is installed on every repository of the account'] : []),
      ...given.filter(([name, has]) => !Object.hasOwn(allowed, name) || level(has) > level(allowed[name])).map(([name, has]) => `${name}: ${has}`),
    ],
  };
}

/**
 * What `crew doctor` says about the App for a project: `{ app, problems }`. Everything that is wrong is a sentence in
 * `problems`; nothing here stops the rest of the doctor's checks.
 */
export async function examineApp(app, repo, io) {
  if (!app.keyFile) return { app: { slug: app.slug, acts: false, note: 'This machine has no key for the App: it believes what the App writes, and acts as the gh login.' }, problems: [] };
  const problems = [];
  const caught = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      if (!problems.includes(e.message)) problems.push(e.message);
      return null;
    }
  };
  const self = await caught(() => askAsApp(app, 'GET', '/app', null, io));
  // With an id and a key that do not work, everything below fails for the same reason.
  if (!self) return { app: { slug: app.slug, acts: false }, problems };
  if (String(self.slug).toLowerCase() !== app.slug.toLowerCase()) problems.push(`machine.app says the App's slug is ${app.slug}, but GitHub says ${self.slug}. Until that is right, crew does not believe what its own App writes.`);
  const installation = await caught(() => askAsApp(app, 'GET', `/app/installations/${app.installation}`, null, io));
  const signedIn = await caught(() => installationToken(app, repo, io));
  if (!installation) return { app: { slug: app.slug, acts: Boolean(signedIn) }, problems };
  const report = installationReport(installation);
  if (report.missing.length) problems.push(`crew's GitHub App lacks permissions it needs: ${report.missing.join(', ')}. Change them on the App's settings page; the owner then approves them for the installation.`);
  if (report.tooWide.length) problems.push(`crew's GitHub App may do more than crew needs: ${report.tooWide.join(', ')}. Whoever gets its key can do all of that. Take it away on the App's settings page, or on the installation's.`);
  return { app: { slug: app.slug, acts: Boolean(signedIn), ...report }, problems };
}
