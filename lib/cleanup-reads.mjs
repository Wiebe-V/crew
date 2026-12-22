// What `crew cleanup` asks GitHub, for all worktrees together: `decide` in lib/cleanup.mjs says what each still needs,
// and this reads all of it in one GraphQL query of one or two points (more only for more than PARTS_PER_QUERY things).
// A request for each worktree would be thirty of them on a busy machine, at every tick of its engine.
import { readBranchWork } from './cleanup.mjs';
import { LimitError } from './limits.mjs';
import { AFTER_MERGE_CONTEXT } from './model.mjs';
import { CrewError, sh } from './sh.mjs';
import { NEWEST_COMMENTS } from './snapshot.mjs';
import { markedLists } from './writers.mjs';

export const PARTS_PER_QUERY = 50;

// A name or a commit as GraphQL text: JSON writes it the same way.
const text = JSON.stringify;

// The parts of a query, by kind: what to ask for the thing `v` under the name `k`.
const PARTS = {
  // An issue or pull request a run is recorded on.
  number: (k, v) =>
    `i${k}: issueOrPullRequest(number: ${v}) { __typename ... on Issue { state createdAt closedAt labels(first: 50) { nodes { name } } ${NEWEST_COMMENTS} } ... on PullRequest { state createdAt closedAt headRefOid ${NEWEST_COMMENTS} } }`,
  // A commit after-merge steps ran for.
  step: (k, v) => `s${k}: object(oid: ${text(v)}) { ... on Commit { status { context(name: ${text(AFTER_MERGE_CONTEXT)}) { state description createdAt } } } }`,
  // The commit a worktree is on: the pull requests that hold it.
  head: (k, v) => `c${k}: object(oid: ${text(v)}) { ... on Commit { associatedPullRequests(first: 100) { nodes { number state isCrossRepository } } } }`,
  // The branch of a worktree with changes left in it: its pull requests, what they close, and the task it is named after.
  branch: (k, { branch, own }) =>
    `b${k}: pullRequests(headRefName: ${text(branch)}, first: 100) { nodes { number state isCrossRepository closingIssuesReferences(first: 50) { nodes { number state repository { nameWithOwner } } } } }` +
    (Number.isInteger(own) ? ` t${k}: issue(number: ${own}) { number state }` : ''),
};

const queryFor = (parts) => `query Worktrees($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${parts.map((p, k) => PARTS[p.kind](k, p.of)).join(' ')} } }`;

/** One query for some parts: GitHub's answer `{ repository, errors }`, with `failed` set to why when it is no use. */
function ask(slug, parts, run) {
  const [owner, name] = slug.split('/');
  // Through stdin: with thirty branches the query is longer than Windows lets a command line be.
  const r = run(['api', 'graphql', '--input', '-'], JSON.stringify({ query: queryFor(parts), variables: { owner, name } }));
  let body = null;
  try {
    body = JSON.parse(r.out);
  } catch {}
  // gh fails when any part of the answer is an error, but still prints the answer: a number that does not exist is one.
  const errors = body?.errors ?? [];
  const other = errors.filter((e) => !(e.type === 'NOT_FOUND' && /^[it]\d+$/.test(e.path?.[1] ?? '')));
  const failed = !body?.data?.repository || other.length ? (other[0]?.message ?? (r.err || r.out || 'no answer in time')).trim().split(/\r?\n/)[0] : null;
  return { repository: body?.data?.repository ?? {}, failed };
}

/**
 * Reads what is wanted: `numbers` (issues and pull requests), `steps` and `heads` (commits, in full), and `branches`
 * (`{ branch, own }`, `own` being the task a branch is named after, or null). Returns `{ items, steps, prs, branches,
 * failed }`: `items` and `steps` as `endOfRun` takes them, `prs` by commit and `branches` by name as `decide` takes them.
 * What a failed request asked for is left out, and `failed` says why; a limit of GitHub's is thrown. A pull request
 * from a fork is left out of `prs` too: anyone can open one with somebody else's commit in it. `run` and `mark` are for tests.
 */
export function readWorktreeFacts(slug, { numbers = [], steps = [], heads = [], branches = [] }, { run = (args, input) => sh('gh', args, { input, allowFail: true }), mark = (lists) => markedLists(slug, lists) } = {}) {
  const once = (list) => [...new Set(list)];
  const parts = [
    ...once(numbers).map((of) => ({ kind: 'number', of })),
    ...once(steps).map((of) => ({ kind: 'step', of })),
    ...once(heads).map((of) => ({ kind: 'head', of })),
    ...branches.filter((b, i) => branches.findIndex((x) => x.branch === b.branch) === i).map((of) => ({ kind: 'branch', of })),
  ];
  const out = { items: {}, steps: {}, prs: {}, branches: {}, failed: null };
  const rows = [];
  for (let i = 0; i < parts.length; i += PARTS_PER_QUERY) {
    const chunk = parts.slice(i, i + PARTS_PER_QUERY);
    const { repository, failed } = ask(slug, chunk, run);
    if (failed) {
      out.failed = failed;
      continue;
    }
    chunk.forEach(({ kind, of }, k) => {
      if (kind === 'number') rows.push([of, repository[`i${k}`] ?? null]);
      else if (kind === 'step') out.steps[of] = repository[`s${k}`]?.status?.context ?? null;
      // A commit that was never pushed is unknown to GitHub, so no pull request has it.
      else if (kind === 'head') out.prs[of] = (repository[`c${k}`]?.associatedPullRequests?.nodes ?? []).filter((p) => p && !p.isCrossRepository).map((p) => ({ number: p.number, state: p.state === 'OPEN' ? 'open' : 'closed', merged: p.state === 'MERGED' }));
      else out.branches[of.branch] = readBranchWork({ data: { repository: { pullRequests: repository[`b${k}`], task: repository[`t${k}`] } } }, slug);
    });
  }
  // Whose comments count is asked for all of them at once (lib/writers.mjs).
  let marked;
  try {
    marked = rows.length ? mark(rows.map(([, row]) => row?.comments?.nodes ?? [])) : [];
  } catch (e) {
    if (!(e instanceof CrewError) || e instanceof LimitError) throw e;
    return { ...out, failed: e.message.trim().split(/\r?\n/)[0] };
  }
  rows.forEach(([n, row], k) => {
    out.items[n] = row ? { state: row.state, createdAt: row.createdAt, closedAt: row.closedAt, headRefOid: row.headRefOid ?? null, labels: (row.labels?.nodes ?? []).map((l) => l.name), comments: marked[k] } : null;
  });
  return out;
}
