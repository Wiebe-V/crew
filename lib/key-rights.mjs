// What a GitHub key may do on a project, for `crew doctor`: the login in use, and the workers' own key when there is one
// (lib/worker-key.mjs). GitHub tells it in two ways, neither complete.
//
// A classic key, and the login `gh auth login` makes, has scopes, which GitHub names in every answer. With what the
// account may do on the repository they say everything. A fine-grained key has permissions, and GitHub has no answer that
// lists them. So it is asked for one thing after another that cannot succeed: a branch at a commit that does not exist, an
// issue without a title. A key without the permission is refused for that; one that has it is told what is wrong with the
// request. Any other answer, and whatever cannot be asked this way, is unknown, and is reported as that.
import { splitAnswer } from './limits.mjs';

const NAMES = {
  contents: 'Contents',
  issues: 'Issues',
  pull_requests: 'Pull requests',
  statuses: 'Commit statuses',
  administration: 'Administration',
  workflows: 'Workflows',
  other_repositories: 'other repositories',
  others: 'any other permission (Actions, Secrets, Environments and the like)',
};
const named = (list) => list.map((k) => NAMES[k] ?? k).join(', ');

/**
 * What each kind of key is for. `needs`: what its work asks of GitHub. `scopes`: those of a classic key that are of use to
 * it besides the ones for repositories (`gh` itself wants `read:org`, the GitHub Project `project`).
 */
export const LOGIN = { needs: ['contents', 'issues', 'pull_requests', 'statuses', 'other_repositories'], scopes: ['read:org', 'project', 'read:project'] };
export const WORKERS = { needs: ['contents', 'issues', 'pull_requests'], scopes: ['read:org'] };

const NO_COMMIT = '0'.repeat(40);
const NO_BRANCH = 'crew-doctor-asks';

/** What is asked for each permission, and what GitHub says to a key that has it. None of it can change anything. */
const QUESTIONS = {
  contents: { path: 'git/refs', body: () => ({ ref: `refs/heads/${NO_BRANCH}`, sha: NO_COMMIT }), has: (status, text) => status === 422 && /Object does not exist/i.test(text) },
  issues: { path: 'issues', body: () => ({ title: '' }), has: (status, text) => status === 422 && /title can't be blank/i.test(text) },
  pull_requests: { path: 'pulls', body: (base) => ({ title: 'crew doctor', head: NO_BRANCH, base }), has: (status, text) => status === 422 && /"field":\s*"head"/.test(text) },
  statuses: { path: `statuses/${NO_COMMIT}`, body: () => ({ state: 'pending', context: 'crew/doctor' }), has: (status, text) => status === 422 && /No commit found/i.test(text) },
  // Reading this setting takes the permission, so nothing has to be written.
  administration: { path: 'actions/permissions', has: (status) => status === 200 },
};

const LACKS = /Resource not accessible by (personal access token|integration)|Must have admin rights/i;

/** 'yes', 'no' or 'unknown' for one permission of a key without scopes. */
function askFor(ask, slug, base, { path, body, has }) {
  const at = `repos/${slug}/${path}`;
  const r = body ? ask(['api', '-i', '-X', 'POST', at, '--input', '-'], JSON.stringify(body(base))) : ask(['api', '-i', at]);
  const { status, body: text } = splitAnswer(r.out);
  if (has(status, text)) return 'yes';
  return status === 403 && LACKS.test(text) ? 'no' : 'unknown';
}

/** What the scopes of a classic key allow on this repository, given the account's own rights there (`role`, or null when GitHub left them out). */
function fromScopes(scopes, { isPrivate, role }) {
  const has = (s) => scopes.includes(s);
  const code = has('repo') || (has('public_repo') && !isPrivate);
  const answer = (scope, right) => (!scope ? 'no' : typeof right !== 'boolean' ? 'unknown' : right ? 'yes' : 'no');
  const push = answer(code, role?.push);
  return {
    contents: push,
    issues: push,
    pull_requests: push,
    statuses: answer(code || has('repo:status'), role?.push),
    administration: answer(code, role?.admin),
    workflows: answer(code && has('workflow'), role?.push),
    other_repositories: has('repo') || has('public_repo') ? 'yes' : 'no',
  };
}

// The scopes `fromScopes` has already said everything about.
const REPOSITORY_SCOPES = ['repo', 'public_repo', 'repo:status', 'workflow'];

/**
 * What the key behind `ask` may do on `slug`, measured against `role` (LOGIN or WORKERS): `{ works, why, scopes, may,
 * missing, tooWide, unknown }`. `may` has 'yes', 'no' or 'unknown' for each permission; `works` is false when GitHub does
 * not take the key or does not show it the repository, with `why`, and null when it gave no clear answer.
 * `ask(args, input)` runs one `gh` call without failing. `base`: the project's base branch.
 */
export function examineKey(ask, { slug, base, role }) {
  const { status, headers, body } = splitAnswer(ask(['api', '-i', `repos/${slug}`]).out);
  const done = (more) => {
    const may = more.may ?? Object.fromEntries(Object.keys(NAMES).map((k) => [k, 'unknown']));
    const those = (value, needed) => Object.keys(may).filter((k) => may[k] === value && (needed == null || role.needs.includes(k) === needed));
    const extra = (more.scopes ?? []).filter((s) => !REPOSITORY_SCOPES.includes(s) && !role.scopes.includes(s)).map((s) => `the scope ${s}`);
    return { works: true, why: null, scopes: null, ...more, may, missing: those('no', true), tooWide: [...those('yes', false), ...extra], unknown: those('unknown') };
  };
  if (status === 401) return done({ works: false, why: 'GitHub does not accept it: it is wrong, has expired or was withdrawn' });
  if (status === 403 || status === 404) return done({ works: false, why: `GitHub does not let it see ${slug}` });
  if (status !== 200) return done({ works: null, why: 'GitHub gave no clear answer' });
  let repo = {};
  try {
    repo = JSON.parse(body) ?? {};
  } catch {}
  // Named also when there are none; left out only for a key that has permissions instead.
  const scopes = headers['x-oauth-scopes']?.split(',').map((s) => s.trim()).filter(Boolean) ?? null;
  if (scopes) return done({ scopes, may: fromScopes(scopes, { isPrivate: repo.private !== false, role: repo.permissions }) });
  const asked = Object.fromEntries(Object.entries(QUESTIONS).map(([k, q]) => [k, askFor(ask, slug, base, q)]));
  return done({ may: { ...asked, workflows: 'unknown', other_repositories: 'unknown', others: 'unknown' } });
}

const PAGE = 'its own page on GitHub says (Settings, Developer settings, Personal access tokens)';

/**
 * What `crew doctor` says about the login, as notes: it is the owner's, everything worked with it before, and too much
 * is no reason to call the project's setup broken.
 */
export function loginNotes(report) {
  const { works, why, missing, tooWide } = report;
  // Which other repositories the login reaches is not the project's business; it serves them all.
  const unknown = report.unknown.filter((k) => k !== 'other_repositories');
  if (!works) return [`What the gh login may do here is unknown: ${why}.`];
  return [
    ...(missing.length ? [`The gh login may not do something the crew's work on this machine can need: ${named(missing)}, to read and write.`] : []),
    ...(tooWide.length ? [`The gh login may do more than the crew's daily work needs: ${named(tooWide)}. Every agent on this machine that uses it can do all of that. A key of their own keeps the workers from it: \`crew role setup\`, "A limited key for the workers".`] : []),
    ...(unknown.length ? [`GitHub does not say whether the gh login may use: ${named(unknown)}. If it is a personal access token, ${PAGE}.`] : []),
  ];
}

/** What `crew doctor` says about the workers' key: `{ problems, notes }`. */
export function workerFindings(report) {
  const { works, why, missing, tooWide, unknown } = report;
  if (works === false) return { problems: [`The workers' key does not work: ${why}. Workers cannot do anything on GitHub until it does.`], notes: [] };
  return {
    problems: [
      ...(missing.length ? [`The workers' key lacks what a worker needs: ${named(missing)}, to read and write.`] : []),
      ...(tooWide.length ? [`The workers' key may do more than a worker needs: ${named(tooWide)}. Take it away, or make a narrower key.`] : []),
    ],
    notes: unknown.length ? [`GitHub does not say whether the workers' key may use: ${named(unknown)}. ${works === null ? `${why}. ` : ''}Whether it may, ${PAGE}.`] : [],
  };
}
