// GitHub as the tests see it: answers the calls of `gh` crew makes from a made-up board, the way GitHub answered them
// when they were tried. Not a test itself, so it is not in test/. Used in two ways: `answer(board, args, input)` within
// a test, and as a program in place of `gh` for tests that run the real command (`standIn`).
//
// A board: `{ issues, prs, ... }`. An issue: `{ number, title, labels: ['task'], body, comments, state?, author?, editor?,
// lastEditedAt?, createdAt, updatedAt, closedAt?, readyAt? }` (`readyAt`: when it was labelled ready); a comment: `{ body, createdAt, updatedAt?, id?, authorAssociation,
// author? }`. A pull request as GraphQL gives it, with `comments` and `statusCheckRollup` as plain lists. What was left
// out is by the owner. Also: `config` (the settings on the default branch), `files` (other files there, by path), `sha`
// (its head), `base` (that commit with its checks, as GraphQL gives it), `statuses` (of a commit of it), `rights` (login to permission), `rules` (the names of the checks the default branch's ruleset requires) and `protection` (those of its branch protection), `compared`, `visibility`, `limited` (a key
// that may not read checks) with `prStatuses`, `jobs` and `actions` of the pull requests' commits and `baseJobs` of the
// default branch's, `steps` (the after-merge status by commit), `branchRuns` (the CI runs on commits of the default branch) with `workflows` (`{ id, name }`), `tree` (its files, as REST gives a tree), `history` (its newest commits), `cards` (of the GitHub Project),
// `keys` (what GitHub tells of each key, by who calls: `{ login, worker }`, see `rightsOf`), and
// `signedOut` (nobody is signed in to `gh`), `labels` and `rulesets` (as `gh` and REST list them), and
// `git` (the refs outside branches, and the commits crew makes itself: `{ refs, commits }`, see `gitWrite`), and
// `refuse(args)`, which makes a call fail with what it returns, and `elsewhere`, the boards of other repositories by
// `owner/name`. With FAKE_LIVE the program keeps what is written on the board (`apply`); without it, writes change nothing.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { whenFree } from './when-free.mjs';
import { hang } from './hang.mjs';

const hash = (text) => createHash('sha256').update(text).digest('hex');
const OWNER = { __typename: 'User', login: 'acme' };
const actor = (a) => (a === undefined ? OWNER : a);
// REST calls an app `slug[bot]`, where GraphQL gives its slug.
const user = (a) => (a ? { login: a.__typename === 'Bot' ? `${a.login}[bot]` : a.login, type: a.__typename ?? 'User' } : null);
const idOf = (n, c, k) => c.id ?? n * 1000 + k;

const asIssue = (i, pr = false) => ({
  number: i.number,
  node_id: i.id ?? `I_${i.number}`,
  title: i.title,
  html_url: i.url ?? `https://example.test/${i.number}`,
  state: (i.state ?? 'OPEN') === 'OPEN' ? 'open' : 'closed',
  labels: (i.labels ?? []).map((name) => ({ name })),
  body: i.body ?? null,
  user: user(actor(i.author)),
  author_association: i.authorAssociation ?? (actor(i.author)?.login === OWNER.login ? 'OWNER' : 'NONE'),
  created_at: i.createdAt ?? i.updatedAt,
  updated_at: i.updatedAt,
  closed_at: i.closedAt ?? null,
  comments: (i.comments ?? []).length,
  ...(pr ? { pull_request: { merged_at: i.state === 'MERGED' ? i.updatedAt : null } } : {}),
});
const asComment = (n) => (c, k) => ({
  id: idOf(n, c, k),
  issue_url: `https://api.example.test/repos/acme/tools/issues/${n}`,
  body: c.body,
  created_at: c.createdAt,
  updated_at: c.updatedAt ?? c.createdAt,
  author_association: c.authorAssociation,
  user: user(actor(c.author)),
});

/** What the REST API gives for `path`: `{ status, value }`. */
function rest(b, path) {
  const url = new URL(path, 'https://api.example.test/');
  const get = (name, or = null) => url.searchParams.get(name) ?? or;
  const [, owner, name, ...rest] = url.pathname.slice(1).split('/');
  b = b.elsewhere?.[`${owner}/${name}`] ?? b;
  const p = rest.join('/');
  const ok = (value) => ({ status: 200, value });
  const none = { status: 404, value: { message: 'Not Found' } };
  const paged = (list) => {
    const per = Number(get('per_page', 30));
    const from = (Number(get('page', 1)) - 1) * per;
    return ok(list.slice(from, from + per));
  };
  const sha = b.sha ?? 'd'.repeat(40);
  const rows = [...b.issues.map((i) => asIssue(i)), ...(b.prs ?? []).map((i) => asIssue(i, true))].sort((x, y) => y.number - x.number);
  if (url.pathname === '/user') return ok({ id: 1, login: 'acme' });
  if (p === '') return ok({ node_id: 'R_1', default_branch: b.base ?? 'main', visibility: b.visibility ?? 'private', owner: { login: owner, type: b.ownerType ?? 'User' } });
  if (p === 'issues') {
    const labels = get('labels')?.split(',') ?? [];
    const list = rows.filter((r) => ['all', r.state].includes(get('state', 'open')) && labels.every((l) => r.labels.some((x) => x.name === l)) && !(Date.parse(r.updated_at) < Date.parse(get('since', ''))));
    if (get('sort') === 'updated') list.sort((x, y) => Date.parse(y.updated_at) - Date.parse(x.updated_at));
    return paged(list);
  }
  if (p === 'issues/comments') {
    const all = [...b.issues, ...(b.prs ?? [])].flatMap((i) => (i.comments ?? []).map(asComment(i.number)));
    return paged(all.sort((x, y) => Date.parse(y.updated_at) - Date.parse(x.updated_at)));
  }
  let m = /^issues\/(\d+)(\/comments|\/labels)?$/.exec(p);
  if (m) {
    const row = rows.find((r) => r.number === Number(m[1]));
    if (!row) return none;
    if (!m[2]) return ok(row);
    if (m[2] === '/labels') return ok(row.labels);
    const item = [...b.issues, ...(b.prs ?? [])].find((i) => i.number === row.number);
    return paged((item.comments ?? []).map(asComment(row.number)));
  }
  const asPull = (x) => ({ number: x.number, html_url: x.url, state: (x.state ?? 'OPEN') === 'OPEN' ? 'open' : 'closed', merged_at: x.state === 'MERGED' ? x.updatedAt : null, merge_commit_sha: x.mergeCommit?.oid ?? null, head: { sha: x.headRefOid, ref: x.headRefName } });
  if (p === 'pulls') return ok((b.prs ?? []).filter((x) => (x.state ?? 'OPEN') === 'OPEN' && (!get('head') || get('head').endsWith(`:${x.headRefName}`))).map(asPull));
  if ((m = /^pulls\/(\d+)$/.exec(p))) {
    const pr = (b.prs ?? []).find((x) => x.number === Number(m[1]));
    return pr ? ok(asPull(pr)) : none;
  }
  if (p.startsWith('git/ref/heads/')) return ok({ object: { sha } });
  if (p.startsWith('git/matching-refs/')) {
    const from = `refs/${p.slice('git/matching-refs/'.length)}`;
    return ok(Object.entries({ ...b.branches, ...b.git?.refs }).filter(([ref]) => ref.startsWith(from)).map(([ref, at]) => ({ ref, object: { sha: at, type: 'commit' } })));
  }
  if (p.startsWith('git/trees/')) return ok({ sha, tree: b.tree ?? [{ path: 'lib/a.mjs', type: 'blob', size: 100, sha: 'a1'.repeat(20) }] });
  if ((m = /^git\/commits\/(\w+)$/.exec(p))) return b.git?.commits[m[1]] ? ok(b.git.commits[m[1]]) : none;
  if (p.startsWith('contents/')) {
    const file = p.slice('contents/'.length);
    const text = file === '.crew/config.json' && b.config !== undefined ? (typeof b.config === 'string' ? b.config : JSON.stringify(b.config)) : b.files?.[file];
    return text == null ? none : ok({ content: Buffer.from(text).toString('base64') });
  }
  if ((m = /^commits\/([^/]+)\/statuses$/.exec(p))) return ok(((b.prs ?? []).some((x) => x.headRefOid === m[1]) ? b.prStatuses : b.statuses)?.map((s) => ({ ...s, creator: user(actor(s.creator)) })) ?? []);
  const isHead = (ref) => (b.prs ?? []).some((x) => x.headRefOid === ref);
  if ((m = /^commits\/([^/]+)\/status$/.exec(p))) return ok({ state: 'pending', statuses: (isHead(m[1]) && b.prStatuses) || [] });
  if (/^commits\/[^/]+$/.test(p)) return ok({ sha, commit: { committer: { date: b.base?.committedDate ?? null } } });
  // What `--jq` leaves of a comparison (lib/outdated.mjs, `holdsCommit` in lib/reads.mjs): not behind, unless the board
  // says otherwise. `null` there: GitHub does not know one of the two.
  if ((m = /^compare\/(.+)$/.exec(p))) return b.compared?.[m[1]] === null ? none : ok(b.compared?.[m[1]] ?? { ahead_by: 0, behind_by: 0, files: [] });
  if (p === 'rulesets') return ok(b.rulesets ?? []);
  if ((m = /^rulesets\/(\d+)$/.exec(p))) return ok(b.rulesets?.find((r) => r.id === Number(m[1])) ?? null);
  // What `--jq` leaves of these two (`ruledChecks` in lib/reads.mjs).
  if (/^rules\/branches\/[^/]+$/.test(p)) return ok(b.rules ?? []);
  if (/^branches\/[^/]+$/.test(p)) return ok(b.protection ?? []);
  if (p === 'actions/runs') {
    if (b.branchRuns) return ok({ workflow_runs: b.branchRuns.filter((r) => r.head_sha === get('head_sha')) });
    if (!isHead(get('head_sha'))) return ok({ workflow_runs: b.baseJobs ? [{ id: 9, workflow_id: 1, event: 'push', run_number: 9 }] : [] });
    // The older run of the same workflow failed, and does not count.
    return b.actions === false ? { status: 403, value: { message: 'Resource not accessible by personal access token' } } : ok({ workflow_runs: [8, 7].map((id) => ({ id, workflow_id: 1, event: 'pull_request', run_number: id })) });
  }
  if (p === 'actions/workflows') return ok({ workflows: b.workflows ?? [] });
  if (p === 'actions/runs/7/jobs') return ok({ jobs: [{ name: 'ci / test', status: 'completed', conclusion: 'failure' }] });
  if (p === 'actions/runs/9/jobs') return ok({ jobs: b.baseJobs });
  if (p === 'actions/runs/8/jobs') return ok({ jobs: b.jobs ?? [] });
  if ((m = /^collaborators\/(.+)\/permission$/.exec(p))) return b.rights?.[m[1]] ? ok({ permission: b.rights[m[1]] }) : none;
  return null;
}

/** What GraphQL gives: `{ data, errors }`. Queries are known by their name, and fields by what crew asks for. */
function graphql(b, args, input) {
  const sent = args.includes('--input') ? JSON.parse(input) : { query: args.find((a) => a.startsWith('query=')).slice(6), variables: {} };
  const { query } = sent;
  const op = /^\s*(?:query|mutation) (\w+)/.exec(query)?.[1];
  const errors = [];
  const sha = b.sha ?? 'd'.repeat(40);
  const all = [...b.issues, ...(b.prs ?? [])];
  const typename = (i) => ((b.prs ?? []).includes(i) ? 'PullRequest' : 'Issue');
  const node = (i) => ({ ...i, __typename: typename(i), state: i.state ?? 'OPEN', author: actor(i.author), editor: i.editor ?? null, lastEditedAt: i.lastEditedAt ?? null, body: i.body ?? '', labels: { nodes: (i.labels ?? []).map((name) => ({ name })) }, comments: { totalCount: (i.comments ?? []).length, nodes: (i.comments ?? []).map((c) => ({ author: OWNER, ...c })).slice(-100) } });
  const pull = (p) => {
    const rollup = p.statusCheckRollup ?? [
      ...(b.prStatuses ?? []).map((s) => ({ __typename: 'StatusContext', context: s.context, state: s.state.toUpperCase(), createdAt: s.created_at, creator: actor(s.creator) })),
      ...(b.jobs ?? []).map((j) => ({ __typename: 'CheckRun', name: j.name, status: j.status.toUpperCase(), conclusion: (j.conclusion ?? '').toUpperCase(), completedAt: j.completed_at ?? null })),
    ];
    // GitHub gives the rest of the answer, and null for each check it refuses.
    if (b.limited) errors.push({ type: 'FORBIDDEN', path: ['repository', 'pullRequests', 'nodes', 0, 'statusCheckRollup', 'contexts', 'nodes', 0], message: 'Resource not accessible by personal access token' });
    return { ...p, state: p.state ?? 'OPEN', closingIssuesReferences: { nodes: p.closingIssuesReferences ?? [] }, comments: { totalCount: (p.comments ?? []).length }, statusCheckRollup: { contexts: { nodes: b.limited ? [null] : rollup } } };
  };
  const page = (list, after, size = 100) => {
    const from = Number(after ?? 0);
    const more = from + size < list.length;
    return { totalCount: list.length, pageInfo: { hasNextPage: more, endCursor: more ? String(from + size) : null }, nodes: list.slice(from, from + size) };
  };
  const after = args.find((a) => a.startsWith('after='))?.slice(6) ?? null;
  const repository = {};
  if (op === 'RateLimit') return { data: { rateLimit: b.rateLimit ?? { limit: 5000, remaining: 4000, resetAt: '2030-01-01T00:00:00Z' } } };
  if (op === 'OpenPullRequests') repository.pullRequests = page((b.prs ?? []).filter((p) => (p.state ?? 'OPEN') === 'OPEN').map(pull), after, 50);
  else if (op === 'PullRequest') {
    const p = (b.prs ?? []).find((x) => x.number === Number(/pullRequest\(number: (\d+)\)/.exec(query)[1]));
    repository.pullRequest = p ? pull(p) : null;
    if (!p) errors.push({ type: 'NOT_FOUND', path: ['repository', 'pullRequest'], message: 'Could not resolve to a PullRequest.' });
  } else if (['TextEditors', 'ClosedIssues', 'IssuesByNumber'].includes(op)) {
    for (const [, n] of query.matchAll(/\bi(\d+): issue/g)) {
      const i = all.find((x) => x.number === Number(n));
      repository[`i${n}`] = i ? node(i) : null;
      if (!i) errors.push({ type: 'NOT_FOUND', path: ['repository', `i${n}`], message: 'Could not resolve to an issue.' });
    }
  } else if (op === 'GroupPullRequests') {
    // Which pull requests merged, and which GitHub links to each issue asked about, open or not.
    const fact = (p) => ({ number: p.number, mergedAt: p.state === 'MERGED' ? (p.mergedAt ?? p.updatedAt) : null, headRefName: p.headRefName, isCrossRepository: Boolean(p.isCrossRepository) });
    repository.pullRequests = { nodes: (b.prs ?? []).filter((p) => p.state === 'MERGED').map(fact) };
    for (const [, n] of query.matchAll(/\bi(\d+): issue/g)) repository[`i${n}`] = { closedByPullRequestsReferences: { nodes: (b.prs ?? []).filter((p) => (p.closingIssuesReferences ?? []).some((i) => i.number === Number(n))).map(fact) } };
  } else if (op === 'Worktrees') {
    // The parts lib/cleanup-reads.mjs asks for, each under its own name.
    const missing = (key) => errors.push({ type: 'NOT_FOUND', path: ['repository', key], message: 'Could not resolve to an issue.' });
    for (const [, key, n] of query.matchAll(/\b([it]\d+): issue(?:OrPullRequest)?\(number: (\d+)\)/g)) {
      const i = all.find((x) => x.number === Number(n));
      repository[key] = i ? node(i) : null;
      if (!i) missing(key);
    }
    for (const [, key, oid] of query.matchAll(/\b(s\d+): object\(oid: "(\w+)"\)/g)) repository[key] = { status: b.steps?.[oid] ? { context: b.steps[oid] } : null };
    for (const [, key, oid] of query.matchAll(/\b(c\d+): object\(oid: "(\w+)"\)/g)) {
      const prs = (b.prs ?? []).filter((p) => p.headRefOid === oid);
      repository[key] = prs.length ? { associatedPullRequests: { nodes: prs.map((p) => ({ number: p.number, state: p.state ?? 'OPEN', isCrossRepository: Boolean(p.isCrossRepository) })) } } : null;
    }
    for (const [, key, ref] of query.matchAll(/\b(b\d+): pullRequests\(headRefName: "([^"]+)"/g)) {
      const closing = (p) => (p.closingIssuesReferences ?? []).map((i) => ({ number: i.number, state: all.find((x) => x.number === i.number)?.state ?? 'OPEN', repository: { nameWithOwner: 'acme/tools' } }));
      repository[key] = { nodes: (b.prs ?? []).filter((p) => p.headRefName === ref).map((p) => ({ number: p.number, state: p.state ?? 'OPEN', isCrossRepository: false, closingIssuesReferences: { nodes: closing(p) } })) };
    }
  } else if (op === 'BaseChecks') {
    repository.ref = b.base && !b.limited ? { target: b.base } : null;
    if (b.limited) errors.push({ type: 'FORBIDDEN', path: ['repository', 'ref', 'target', 'statusCheckRollup', 'contexts', 'nodes', 0], message: 'Resource not accessible by personal access token' });
  } else if (op === 'AfterMergeHistory') repository.ref = { target: { history: { nodes: b.history ?? [{ oid: sha, messageHeadline: 'x', status: null }] } } };
  else if (op === 'RoundIssues') repository.issues = { nodes: b.issues.filter((i) => (i.state ?? 'OPEN') === 'OPEN' && i.labels.includes('manager-rounds')).map(node) };
  else if (op === 'HuntIssues') repository.issues = { nodes: b.issues.filter((i) => (i.state ?? 'OPEN') === 'OPEN' && i.labels.includes('bug-hunts')).map(node) };
  else if (op === 'HuntFindings') repository.issues = page(b.issues.filter((i) => i.labels.includes('found-by-hunt')).map(node).map((i) => ({ stateReason: null, ...i })).sort((x, y) => y.number - x.number), after);
  else if (op === 'OpenQuestions') repository.issues = { nodes: b.issues.filter((i) => (i.state ?? 'OPEN') === 'OPEN' && i.labels.includes('needs-owner')).map(node).map((i) => ({ ...i, comments: { nodes: i.comments.nodes.map((c, k) => ({ ...c, databaseId: idOf(i.number, c, k) })) } })) };
  else if (op === 'SignIssues') repository.issues = { nodes: b.issues.filter((i) => (i.state ?? 'OPEN') === 'OPEN' && i.labels.includes('sign-of-life')).map(node) };
  else if (op === 'ReadySince') {
    for (const [, k, n] of query.matchAll(/\b([td])(\d+): issue/g)) {
      const i = all.find((x) => x.number === Number(n));
      const labelled = [{ createdAt: i.createdAt, label: { name: 'task' } }, ...(i.readyAt ? [{ createdAt: i.readyAt, label: { name: 'ready' } }] : [])];
      repository[`${k}${n}`] = k === 't' ? { createdAt: i.createdAt, timelineItems: { nodes: labelled } } : { closedAt: i.closedAt ?? null };
    }
  } else if (op === 'BoardLists') {
    const closed = (label) => ({ nodes: b.issues.filter((i) => i.state === 'CLOSED' && i.labels.includes(label)).map(node) });
    Object.assign(repository, { done: closed('task'), answered: closed('decision'), decided: closed('decided-by-crew'), attention: { nodes: b.issues.filter((i) => i.labels.includes('attention')).map(node) } });
  } else if (/projectV2\(number/.test(query)) {
    return { data: { repositoryOwner: { projectV2: { id: 'PVT_1', number: 1, title: 'Board', url: 'https://example.test/project', public: false, field: { id: 'F_1', options: ['Draft', 'Ready', 'In progress', 'In review', 'Blocked', 'Waiting on you', 'Done'].map((name, k) => ({ id: `o${k}`, name })) }, repositories: { nodes: [] } } } } };
  } else if (/ProjectV2 \{ items\(/.test(query)) {
    const open = String(sent.variables.filter ?? '').includes('-status:Done');
    const repo = /repo:(\S+)/.exec(sent.variables.filter ?? '')?.[1];
    const cards = (b.cards ?? []).filter((c) => (!open || c.status !== 'Done') && (!repo || c.repo === repo));
    return { data: { node: { items: page(cards.map((c) => ({ id: c.id, type: 'ISSUE', content: { number: c.number, state: c.state, repository: { nameWithOwner: c.repo } }, fieldValueByName: { name: c.status } })), sent.variables.after) } } };
  } else return null;
  return { data: { repository }, ...(errors.length ? { errors } : {}) };
}

/**
 * GitHub's answers to a question about what a key may do (lib/key-rights.mjs), as they were when tried with a classic
 * login; the refusal is the one its documentation gives for a fine-grained key. `key`: `{ scopes, role }` for a classic one, `{ can }` with the
 * permissions of a fine-grained one, `{ bad: true }` for one GitHub does not take. null when it is no such question.
 */
function rightsOf(b, key, args, input) {
  const path = args.find((x) => x.startsWith('repos/'));
  if (args[1] !== '-i' || !path) return null;
  const reply = (status, value) => ({ status: status < 300 ? 0 : 1, stdout: `HTTP/2.0 ${status} X\r\nContent-Type: application/json\r\n${key.scopes === undefined ? '' : `X-Oauth-Scopes: ${key.scopes}\r\n`}\r\n${JSON.stringify(value)}`, stderr: status < 300 ? '' : `gh: ${value.message} (HTTP ${status})` });
  if (key.bad) return reply(401, { message: 'Bad credentials' });
  const what = path.split('/').slice(3).join('/');
  if (what === '') return reply(200, { default_branch: 'main', visibility: b.visibility ?? 'private', private: (b.visibility ?? 'private') !== 'public', ...(key.role ? { permissions: key.role } : {}) });
  const can = (name) => key.scopes !== undefined || key.can?.includes(name);
  const refused = reply(403, { message: 'Resource not accessible by personal access token' });
  if (what === 'actions/permissions') return can('administration') ? reply(200, { enabled: true }) : refused;
  if (!args.includes('POST')) return null;
  if (what === 'git/refs') return can('contents') ? reply(422, { message: 'Object does not exist' }) : refused;
  if (what === 'issues' && JSON.parse(input).title === '') return can('issues') ? reply(422, { message: 'Validation Failed', errors: [{ message: "title can't be blank", field: 'title' }] }) : refused;
  if (what === 'pulls') return can('pull_requests') ? reply(422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }] }) : refused;
  if (/^statuses\/0+$/.test(what)) return can('statuses') ? reply(422, { message: 'No commit found for SHA: 0' }) : refused;
  return null;
}

/** What `gh <args>` gives on this board: `{ status, stdout, stderr }`. Writes are taken and change nothing. */
export function answer(b, args, input = '', who = 'login') {
  const out = (value, stderr = '', status = 0) => ({ status, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr });
  const refused = b.refuse?.(args);
  if (refused) return refused;
  const rights = b.keys?.[who] && rightsOf(b, b.keys[who], args, input);
  if (rights) return rights;
  const [a, c, n] = args;
  if (a === 'auth' && c === 'token') return b.signedOut ? out('', 'no oauth token found for github.com', 1) : out('a made-up token');
  if (b.signedOut) return out('', 'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.', 4);
  if (a === 'api' && args.includes('graphql')) {
    const value = graphql(b, args, input);
    if (!value) return out('', `unexpected query: ${args.join(' ')} ${input}`, 1);
    const head = args.includes('-i') ? 'HTTP/2.0 200 OK\r\nX-Ratelimit-Resource: graphql\r\n\r\n' : '';
    return out(head + JSON.stringify(value), value.errors ? `gh: ${value.errors[0].message}` : '', value.errors ? 1 : 0);
  }
  if (a === 'api') {
    const method = args.includes('-X') ? args[args.indexOf('-X') + 1] : 'GET';
    const path = args.find((x) => /^(repos\/|user$)/.test(x));
    if (method !== 'GET') {
      if (method === 'POST' && /\/labels$/.test(path)) return out([...(rest(b, path)?.value ?? []), ...JSON.parse(input).labels.map((name) => ({ name }))]);
      if (method === 'POST' && /\/pulls$/.test(path)) return out({ number: 50, html_url: 'https://example.test/pr/50' });
      if (method === 'POST' && /\/issues$/.test(path)) return out({ number: b.nextIssue ?? 99 });
      return out({});
    }
    const found = path && rest(b, path);
    if (!found) return out('', `unexpected request: ${args.join(' ')}`, 1);
    const jq = args.includes('--jq') ? args[args.indexOf('--jq') + 1] : null;
    const raw = args.includes('Accept: application/vnd.github.raw') && found.status === 200 && found.value.content;
    const text = raw ? Buffer.from(raw, 'base64').toString() : jq === '.sha' ? found.value.sha : JSON.stringify(found.value);
    const tag = `W/"${hash(text)}"`;
    const asked = args.find((x) => x.startsWith('If-None-Match: '))?.slice('If-None-Match: '.length);
    const status = found.status === 200 && asked === tag ? 304 : found.status;
    const head = args.includes('-i') ? `HTTP/2.0 ${status} X\r\nDate: ${new Date(b.now ?? Date.now()).toUTCString()}\r\nEtag: ${tag}\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Remaining: 4500\r\nX-Ratelimit-Reset: 1893456000\r\nX-Ratelimit-Resource: core\r\n\r\n` : '';
    if (status === 304) return out(head, 'gh: HTTP 304', 1);
    return out(head + text, status === 200 ? '' : `gh: ${found.value.message} (HTTP ${status})`, status === 200 ? 0 : 1);
  }
  // gh's own commands, as far as crew still uses them.
  const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  if (a === 'pr' && c === 'list') return out((b.prs ?? []).filter((p) => (p.state ?? 'OPEN') === 'OPEN' && (!flag('--base') || p.baseRefName === flag('--base'))));
  if (a === 'pr' && c === 'view') return out((b.prs ?? []).find((p) => String(p.number) === n) ?? null);
  if (a === 'issue' && c === 'list') return out(b.issues.filter((i) => ['all', (i.state ?? 'OPEN').toLowerCase()].includes(flag('--state')) && (!flag('--label') || i.labels.includes(flag('--label')))).map((i) => ({ ...i, state: i.state ?? 'OPEN', labels: i.labels.map((name) => ({ name })) })));
  if (a === 'issue' && c === 'create') return out(`https://example.test/${b.nextIssue ?? 99}`);
  if (a === 'label' && c === 'list') return out((b.labels ?? []).map((name) => ({ name })));
  if (a === 'repo' && c === 'view') return out({ nameWithOwner: 'acme/tools', defaultBranchRef: { name: 'main' } });
  if (['issue', 'pr', 'label'].includes(a)) return out('');
  return out('', `unexpected request: ${args.join(' ')}`, 1);
}

/**
 * What GitHub does with git's own objects, as it did when tried: it dates a commit itself, and moves a ref by GraphQL
 * (`updateRefs`) only from where the caller says it is, zeros for one that does not exist, and words a refusal like any
 * trouble of its own. (Over REST it moves a ref outside `refs/heads` from anywhere, also without `force`, so crew does not.)
 * Returns what it answers, or `{ refused }` with what `gh` then says; undefined for any other call.
 */
export function gitWrite(b, args, input) {
  const sent = input && args.includes('--input') ? JSON.parse(input) : {};
  const git = () => (b.git ??= { refs: {}, commits: {} });
  if (args.includes('graphql') && /updateRefs\(/.test(sent.query ?? '')) {
    const { ref, from, to } = sent.variables;
    if ((git().refs[ref] ?? '0'.repeat(40)) !== from || !git().commits[to]) return { refused: 'gh: Something went wrong while executing your query. Please include `1:2:3` when reporting this issue.' };
    git().refs[ref] = to;
    return { data: { updateRefs: { clientMutationId: null } } };
  }
  const what = args[args.indexOf('-X') + 1] === 'POST' ? /^repos\/[^/]+\/[^/]+\/git\/(trees|commits)$/.exec(args.find((x) => x.startsWith('repos/')) ?? '')?.[1] : null;
  if (!what) return undefined;
  if (what === 'trees') return { sha: hash(input).slice(0, 40) };
  const { commits } = git();
  const date = `${new Date(b.now ?? Date.now()).toISOString().slice(0, 19)}Z`;
  const who = { ...sent.author, date };
  const sha = hash(`${input} ${date} ${Object.keys(commits).length}`).slice(0, 40);
  return (commits[sha] = { sha, author: who, committer: who, message: sent.message, tree: { sha: sent.tree }, parents: sent.parents.map((p) => ({ sha: p })) });
}

/**
 * Does on the board what a writing call asks, for a test in which the board goes on by itself (FAKE_LIVE). Returns what
 * GitHub answers to one that makes something, or null. `origin` on the board is the repository pull requests come from.
 */
export function apply(b, args, input) {
  const at = new Date().toISOString();
  const all = [...b.issues, ...(b.prs ?? [])];
  const item = (n) => all.find((i) => i.number === Number(n));
  const next = () => Math.max(0, ...all.map((i) => i.number)) + 1;
  const after = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  const close = (i) => Object.assign(i, { state: 'CLOSED', closedAt: at, updatedAt: at });
  const [a, c, n] = args;
  if (b.signedOut) return null;
  const git = a === 'api' ? gitWrite(b, args, input) : undefined;
  if (git) return git;
  if (a === 'label' && c === 'create') return void (b.labels = [...new Set([...(b.labels ?? []), n])]);
  if (a === 'repo' && c === 'create') {
    // A repository of its own beside the folder it is made from, whose files are then those of the default branch.
    const git = (...words) => execFileSync('git', words, { cwd: after('--source'), encoding: 'utf8' });
    git('init', '-q', '--bare', '-b', 'main', b.origin);
    git('remote', 'add', after('--remote'), b.origin);
    git('push', '-q', '-u', after('--remote'), 'main');
    b.files = Object.fromEntries(git('ls-files').trim().split('\n').map((f) => [f, git('show', `HEAD:${f}`)]));
    return `https://example.test/${n}`;
  }
  if (a === 'issue' && c === 'close') return void close(item(n));
  if (a === 'issue' && c === 'edit' && args.includes('--body-file')) return void Object.assign(item(n), { body: input, updatedAt: at });
  if (a === 'issue' && c === 'create') {
    const number = next();
    b.issues.push({ number, title: after('--title'), labels: after('--label').split(','), body: input, comments: [], state: 'OPEN', createdAt: at, updatedAt: at });
    return `https://example.test/${number}`;
  }
  if (a === 'pr' && c === 'merge') {
    const pr = item(n);
    if (pr.headRefOid !== after('--match-head-commit')) throw new Error('merged another commit than its head');
    Object.assign(pr, { state: 'MERGED', updatedAt: at, mergeCommit: { oid: 'c'.repeat(40) } });
    return void pr.closingIssuesReferences.forEach((i) => close(item(i.number)));
  }
  const method = after('-X');
  if (a !== 'api' || !method || method === 'GET') return null;
  const path = args.find((x) => x.startsWith('repos/')).split('?')[0].split('/').slice(3);
  const sent = input ? JSON.parse(input) : {};
  if (path[0] === 'pulls' && method === 'POST') {
    const number = next();
    const headRefOid = execFileSync('git', ['rev-parse', sent.head], { cwd: b.origin, encoding: 'utf8' }).trim();
    b.prs.push({ number, title: sent.title, url: `https://example.test/pr/${number}`, body: sent.body, headRefName: sent.head, baseRefName: sent.base, headRefOid, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', state: 'OPEN', createdAt: at, updatedAt: at, comments: [], closingIssuesReferences: [...sent.body.matchAll(/Closes #(\d+)/g)].map((m) => ({ number: Number(m[1]) })) });
    return { number, html_url: `https://example.test/pr/${number}` };
  }
  if (path[0] === 'rulesets') {
    const saved = { id: Number(path[1] ?? 1), ...sent };
    b.rulesets = [...(b.rulesets ?? []).filter((r) => r.id !== saved.id), saved];
    return saved;
  }
  if (path[0] === 'statuses') {
    const key = (b.prs ?? []).some((p) => p.headRefOid === path[1]) ? 'prStatuses' : 'statuses';
    b[key] = [{ ...sent, created_at: at }, ...(b[key] ?? []).filter((s) => s.context !== sent.context)];
  }
  if (path[0] !== 'issues' || !path[2]) return null;
  const i = item(path[1]);
  i.updatedAt = at;
  if (path[2] === 'comments') i.comments.push({ body: sent.body, createdAt: at, authorAssociation: 'OWNER' });
  else if (method === 'DELETE') i.labels = i.labels.filter((l) => l !== decodeURIComponent(path[3]));
  else i.labels = method === 'PUT' ? sent.labels : [...new Set([...(i.labels ?? []), ...sent.labels])];
  return null;
}

/** Runs `fn` while no other call to this GitHub does: a live board is read and written by one at a time. */
async function alone(file, fn) {
  const lock = `${file}.lock`;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if (!['EEXIST', 'EPERM'].includes(e.code)) throw e;
      await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 20));
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** What a call wrote, or null: `{ to, comment }`, `{ to, add }`, `{ to, remove }`, `{ to, set }` (all its labels), else its method and path or its words. */
export function written({ args, input }) {
  const at = args.indexOf('-X');
  if (at < 0) return /^(issue|pr|label|repo) (create|edit|comment|close|merge)/.test(args.join(' ')) ? { did: args.slice(0, 2).join(' ') } : null;
  const [method, path] = args.slice(at + 1, at + 3);
  if (method === 'GET') return null;
  const to = Number(/\/issues\/(\d+)\//.exec(path)?.[1]);
  if (method === 'POST' && path.endsWith('/comments')) return { to, comment: JSON.parse(input).body };
  if (method === 'POST' && path.endsWith('/labels')) return { to, add: JSON.parse(input).labels };
  if (method === 'PUT' && path.endsWith('/labels')) return { to, set: JSON.parse(input).labels };
  const gone = /\/labels\/(.+)$/.exec(path);
  if (method === 'DELETE' && gone) return { to, remove: decodeURIComponent(gone[1]) };
  return { did: `${method} ${path}` };
}

/** The file to load before crew (`--import`), after which every `gh` it starts is this program. FAKE_BOARD names the board's file, FAKE_LOG where to log each call. */
export const PRELOAD = new URL('./preload.mjs', import.meta.url).href;

/** The environment of a machine without T3 Code, whose home folder is `home`: agents, which get no T3CODE_CLI_PATH, find none there either. */
export const noT3 = (home) => ({ FAKE_NO_T3: '1', HOME: home, USERPROFILE: home, T3CODE_HOME: `${home}/.t3`, T3CODE_CLI_PATH: `${home}/.t3/bin/t3.cmd` });

/** The calls logged in a file: `[{ args, input, as }]`, `as` being 'worker' for one made with a fine-grained key, as the workers' is, and 'app' for one with another token. `app` is its id where the token names it (`ghs_<id>_...`). */
export const logged = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const input = args.includes('-') ? readFileSync(0, 'utf8') : '';
  const token = process.env.GH_TOKEN;
  const who = !token ? 'login' : token.startsWith('github_pat_') ? 'worker' : 'app';
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ args, input, as: who, app: /^ghs_(\d+)_/.exec(token ?? '')?.[1] })}\n`);
  // A write that is taken and not answered for a while.
  if (process.env.FAKE_GH_HANGS && input && args.join(' ').includes(process.env.FAKE_GH_HANGS)) await hang();
  const file = process.env.FAKE_BOARD;
  const live = Boolean(process.env.FAKE_LIVE);
  let made = null;
  const board = live
    ? await alone(file, () => {
        const b = JSON.parse(whenFree(() => readFileSync(file, 'utf8')));
        made = apply(b, args, input);
        if (written({ args, input }) || (made?.data && !made.refused)) {
          writeFileSync(`${file}.new`, JSON.stringify(b));
          // An agent's stand-in reads the board without the lock.
          whenFree(() => renameSync(`${file}.new`, file));
        }
        return b;
      })
    : JSON.parse(readFileSync(file, 'utf8'));
  // A refusal in a file: the first of `refusals` whose `match` is in the call, until a call names its limit.
  const hit = (board.refusals ?? []).find((r) => (!r.as || r.as === who) && args.join(' ').includes(r.match) && !(r.except && args.join(' ').includes(r.except)));
  // gh does not do this; if it, or anything it calls, ever repeats its token, crew must not pass it on (FAKE_LEAK).
  const leak = process.env.FAKE_LEAK && args[0] === 'pr' ? { stderr: `bad credentials: ${token} ${token}` } : null;
  const bad = leak ?? hit ?? (made?.refused ? { stdout: JSON.stringify({ errors: [{ message: made.refused }] }), stderr: made.refused } : null);
  const r = bad ? { status: 1, stdout: bad.stdout ?? '', stderr: bad.stderr } : made ? { status: 0, stdout: typeof made === 'string' ? made : JSON.stringify(made), stderr: '' } : answer(board, args, input, who);
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.status;
}
