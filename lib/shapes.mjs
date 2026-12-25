// What crew keeps of GitHub's REST answers: the few fields it uses, named as the rest of crew names them. A kept answer
// is used again when GitHub says it still holds (lib/conditional.mjs), also by a later version of crew, which may want
// other fields. So the text of this file is part of the name every answer is kept under: any change here makes all of
// them be read anew. Keep whatever decides the form of a kept answer in this file.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Stands for the form of the answers kept: changes whenever this file does. */
export const FORM = createHash('sha256').update(readFileSync(new URL(import.meta.url), 'utf8').replace(/\r\n/g, '\n')).digest('hex').slice(0, 12);

// As GraphQL names people and apps, which is how lib/model.mjs knows them: the kind as `__typename`, and an app by its
// slug. REST gives the kind as `type`, and calls an app `slug[bot]`, a name no person can have.
const actor = (user) => (user?.login ? { __typename: user.type ?? 'User', login: user.type === 'Bot' ? user.login.replace(/\[bot\]$/, '') : user.login } : null);

/** An issue, or a pull request as the issue it also is. `state` as GraphQL words it. */
export const issue = (i) => ({
  number: i.number,
  id: i.node_id ?? null,
  title: i.title,
  url: i.html_url,
  state: i.pull_request?.merged_at ? 'MERGED' : String(i.state).toUpperCase(),
  isPr: Boolean(i.pull_request),
  labels: (i.labels ?? []).map((l) => ({ name: typeof l === 'string' ? l : l.name })),
  body: i.body ?? '',
  author: actor(i.user),
  authorAssociation: i.author_association ?? null,
  createdAt: i.created_at,
  updatedAt: i.updated_at,
  closedAt: i.closed_at ?? null,
  commentCount: i.comments ?? 0,
});
export const issues = (list) => (list ?? []).map(issue);

/** The open issues and pull requests that changed last, as far as it takes to see that one did (lib/handed-in.mjs). */
export const changedLast = (list) => (list ?? []).map(issue).map(({ number, isPr, labels, author, updatedAt, commentCount }) => ({ number, isPr, labels, author, updatedAt, commentCount }));

/** When issues were done: closed as completed, and not given up. */
export const doneAt = (list) => (list ?? []).filter((i) => !i.pull_request && i.state_reason !== 'not_planned').map((i) => i.closed_at);

export const comments = (list) => (list ?? []).map((c) => ({ id: c.id, body: c.body ?? '', createdAt: c.created_at, updatedAt: c.updated_at, authorAssociation: c.author_association, author: actor(c.user) }));

/** Comments of the whole repository, each with the number of the issue it is on. */
export const feed = (list) => comments(list).map((c, k) => ({ ...c, issue: Number(String(list[k].issue_url).split('/').pop()) }));

export const repository = (r) => ({ defaultBranch: r.default_branch, visibility: String(r.visibility ?? (r.private ? 'private' : 'public')).toUpperCase() });

/** What GraphQL calls a repository or anything else by. */
export const nodeId = (x) => ({ id: x.node_id });

export const commitSha = (c) => c.sha ?? c.object?.sha ?? null;

/** Git refs, and a commit as git has it: what the lock on a project's engine is made of (lib/engine-lock.mjs). */
export const refs = (list) => (list ?? []).map((r) => ({ ref: r.ref, sha: r.object?.sha ?? null }));
export const commit = (c) => ({ sha: c.sha, date: c.committer?.date ?? null, message: c.message ?? '', tree: c.tree?.sha ?? null });

export const fileText = (f) => (typeof f?.content === 'string' ? Buffer.from(f.content, 'base64').toString('utf8') : null);

export const statuses = (list) => (list ?? []).map((s) => ({ context: s.context, state: s.state, description: s.description, created_at: s.created_at, url: s.url, creator: actor(s.creator) }));

/**
 * A pull request read on its own: where its head is, whether it is open, merged or closed without merging, and the commit
 * it was merged as. Before a merge GitHub gives a commit of its own there, made to try the merge.
 */
export const pull = (p) => ({ number: p.number, url: p.html_url, state: p.merged_at ? 'MERGED' : String(p.state).toUpperCase(), headRefOid: p.head?.sha ?? null, mergeCommit: p.merged_at ? (p.merge_commit_sha ?? null) : null });
export const pulls = (list) => (list ?? []).map(pull);

/** The runs of CI workflows, and the workflows themselves: GitHub names a run by its own name where it has one. */
export const workflowRuns = (r) => (r?.workflow_runs ?? []).map((x) => ({ workflow: x.workflow_id, event: x.event, number: x.run_number, sha: x.head_sha, branch: x.head_branch, status: x.status, conclusion: x.conclusion }));
export const workflows = (r) => (r?.workflows ?? []).map((w) => ({ id: w.id, name: w.name }));
