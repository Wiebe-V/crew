// The GitHub Project: one board, laid over the issues of every crew project on a machine, where the owner sees what is
// ready, being built, in review, blocked and waiting on them. It is a mirror for people. Labels stay the truth, and
// nothing in a tick depends on the Project being reachable. crew writes each task's state into the Project's `Status`
// field, and moves a card only when `crew project move` asks it to.
//
// One thing flows back: the order of the cards. The owner drags them to say what is built first, so each sync saves
// this repository's open tasks in the board's order in the repository's record on the machine, and the planner starts
// ready tasks in that order (`savedOrder`). Without a board, or after a sync that failed, there is no order and tasks
// start by number, as they did before.
//
// Which Project is a fact about a machine (`machine.project` in defaults.json), never about a repository: a public
// repository's files and issues do not name it.
import { asker, walk } from './conditional.mjs';
import { LimitError } from './limits.mjs';
import { stateOf } from './model.mjs';
import { openRows } from './reads.mjs';
import { CrewError, sh } from './sh.mjs';
import { waitUntil } from './setup.mjs';

export const STATUS_FIELD = 'Status';

/** The options of the Status field, by name, in the order a board shows them. */
export const STATUSES = ['Draft', 'Ready', 'In progress', 'In review', 'Blocked', 'Waiting on you', 'Done'];

// The colours `crew project create` gives them. GitHub names its colours; these are its single-select palette.
const COLOURS = { Draft: 'GRAY', Ready: 'BLUE', 'In progress': 'YELLOW', 'In review': 'PURPLE', Blocked: 'RED', 'Waiting on you': 'ORANGE', Done: 'GREEN' };

const BY_STATE_LABEL = { ready: 'Ready', 'in-progress': 'In progress', 'in-review': 'In review', blocked: 'Blocked' };

/** How long `crew next` leaves between two syncs of the same repository. */
export const SYNC_EVERY_MS = 2 * 60_000;

/** Mutations per request. One request is cheap for GitHub's limits however many it holds; fifty keeps each answer quick. */
export const BATCH = 50;

const labelsOf = (issue) => (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));

/**
 * What the board shows for an issue: anything closed is `Done`; an open question for the owner is `Waiting on you`;
 * a task shows its state label, and a task without one is a `Draft`. null for an open issue that is neither.
 */
export function statusOf(issue) {
  if (String(issue.state ?? 'OPEN').toUpperCase() !== 'OPEN') return 'Done';
  const labels = labelsOf(issue);
  if (labels.includes('needs-owner')) return 'Waiting on you';
  if (!labels.includes('task')) return null;
  return BY_STATE_LABEL[stateOf(labels)] ?? 'Draft';
}

/**
 * What must change on the board for one repository. `issues` are that repository's issues as crew knows them
 * (`{ id, number, labels, state }`, open ones at least); `items` are the board's items as `readItems` gives them.
 * Returns `{ add: [{ contentId, number, status }], set: [{ itemId, number, status }] }`, nothing else: an item already
 * right produces nothing. Items of other repositories, draft items and pull requests are never in it. A closed issue
 * is never added, but one already on the board becomes `Done`, whether or not `issues` holds it.
 *
 * `add` is oldest first. GitHub puts each card it adds at the bottom of the board, and ready tasks start in the board's
 * order, so tasks filed together must land in the order they were filed, as they started before the board had a say.
 * `gh issue list` gives them newest first.
 */
export function boardChanges(repo, issues, items) {
  const own = (item) => item.type === 'ISSUE' && typeof item.repo === 'string' && item.repo.toLowerCase() === repo.toLowerCase();
  const onBoard = new Map(items.filter(own).map((item) => [item.number, item]));
  const add = [];
  const set = [];
  const seen = new Set();
  for (const issue of issues) {
    seen.add(issue.number);
    const status = statusOf(issue);
    if (!status) continue;
    const item = onBoard.get(issue.number);
    if (item) {
      if (item.status !== status) set.push({ itemId: item.id, number: issue.number, status });
    } else if (status !== 'Done') add.push({ contentId: issue.id, number: issue.number, status });
  }
  for (const item of onBoard.values()) {
    if (seen.has(item.number) || String(item.state).toUpperCase() === 'OPEN') continue;
    if (item.status !== 'Done') set.push({ itemId: item.id, number: item.number, status: 'Done' });
  }
  add.sort((a, b) => a.number - b.number);
  return { add, set };
}

const ownItem = (repo) => (item) => item.type === 'ISSUE' && typeof item.repo === 'string' && item.repo.toLowerCase() === repo.toLowerCase();

/**
 * The numbers of this repository's open tasks (`tasks`, numbers) in the order the board shows them. `items` are the
 * board's items as `readItems` gives them, which is by position, top first: the order the owner drags cards into.
 */
export function boardOrder(repo, items, tasks) {
  const open = new Set(tasks);
  const seen = new Set();
  const order = [];
  for (const item of items.filter(ownItem(repo))) {
    if (!open.has(item.number) || seen.has(item.number) || String(item.state ?? 'OPEN').toUpperCase() !== 'OPEN') continue;
    seen.add(item.number);
    order.push(item.number);
  }
  return order;
}

/**
 * The board's order of this repository's tasks as the last sync saved it, for the planner; null when there is none to
 * trust: the machine has no project, this repository is kept off it, or the last sync failed (its record then holds no
 * order). An order from before any of those is stale, and starting by number is the safe fallback.
 */
export function savedOrder({ project, record = {} }) {
  if (!project || record.projectOff || record.projectSync?.ok !== true) return null;
  const order = record.projectSync.order;
  return Array.isArray(order) && order.every((n) => Number.isInteger(n)) ? order : null;
}

/**
 * Where to put a card: `{ itemId, afterId }` for GitHub's `updateProjectV2ItemPosition`, which places an item after
 * another, or at the top when `afterId` is null. `items` are the board's items in order; `where` is `{ top: true }`,
 * `{ before: n }` or `{ after: n }`, with n an issue of the same repository. Placing before the first card is the top.
 */
export function moveTarget(repo, items, issue, where) {
  const own = items.filter(ownItem(repo));
  const find = (n) => {
    const item = own.find((i) => i.number === n);
    if (!item) throw new CrewError(`#${n} is not on the board yet. \`crew project sync\` adds every open task and question.`);
    return item;
  };
  const item = find(issue);
  if (where.top) return { itemId: item.id, afterId: null };
  const other = find(where.before ?? where.after);
  if (other.id === item.id) throw new CrewError(`#${issue} cannot be moved next to itself.`);
  if (where.after != null) return { itemId: item.id, afterId: other.id };
  // Before a card is after the one above it, which may belong to another repository. The card itself is left out:
  // moving it just before the card under it changes nothing, and must not try to place it after itself.
  const rest = items.filter((i) => i.id !== item.id);
  const at = rest.findIndex((i) => i.id === other.id);
  return { itemId: item.id, afterId: at > 0 ? rest[at - 1].id : null };
}

/** The statuses the board's Status field lacks, by name. All of them when it has no such field. */
export const missingOptions = (project) => STATUSES.filter((name) => !project.status?.options?.[name]);

/** `owner/number`, as `--project` takes it, into `{ owner, number }`. */
export function parseProjectRef(text) {
  const m = /^([A-Za-z0-9-]+)\/(\d+)$/.exec(String(text ?? '').trim());
  if (!m) throw new CrewError(`--project takes <owner>/<number>, as in octocat/3; got "${text === true ? '' : text}".`);
  return { owner: m[1], number: Number(m[2]) };
}

/** Whether `crew next` should sync now: the machine has a project, this repository is on it, and the last try is old. */
export function syncDue({ project, record = {}, now }) {
  if (!project || record.projectOff) return false;
  const last = Date.parse(record.projectSync?.at ?? '');
  return !(now - last < SYNC_EVERY_MS);
}

/**
 * The sync `crew next` runs before it plans. `project` and `record` read the machine's project and the repository's
 * record on this machine; `sync` does the work and `save` records the try there, with the board's order of the tasks
 * when the sync gave one (`order`, see `savedOrder`). A failed try is saved without one, so no stale order is used.
 * Whatever goes wrong (no network, no
 * scope, a missing option, a broken file) comes back as one note, never as an exception: the board is for people, and
 * a tick must plan the same with or without it. Only a limit of GitHub's that is used up ends the tick (`planRefused`).
 */
export function syncBeforePlan({ project, record, now, sync, save }) {
  try {
    const ref = project();
    if (!syncDue({ project: ref, record: record(), now })) return null;
    const at = new Date(now).toISOString();
    let done;
    try {
      done = sync(ref);
    } catch (e) {
      // Not a fault of the board's: nothing can be read until the limit resets, and the order saved last still holds.
      if (e instanceof LimitError) throw e;
      const reason = oneLine(e);
      save({ at, ok: false, error: reason });
      return `The GitHub Project was not updated: ${reason}. Labels are unaffected; \`crew project sync\` tries again.`;
    }
    save({ at, ok: true, ...(Array.isArray(done?.order) ? { order: done.order } : {}) });
    return null;
  } catch (e) {
    if (e instanceof LimitError) throw e;
    return `The GitHub Project was not updated: ${oneLine(e)}.`;
  }
}

/** The plan with one more note, when there is one. Nothing else about it changes. */
export const withNote = (p, note) => (note ? { ...p, notes: [...p.notes, note] } : p);

/** What an error says, on one line, without the command a failed `gh` call puts first. */
function oneLine(e) {
  const lines = String(e?.message ?? e).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (lines.length > 1 && /^(gh|git) /.test(lines[0]) ? lines.slice(1) : lines).join(' ').replace(/\.$/, '') || 'no reason given';
}

// ---- talking to GitHub ----------------------------------------------------------------------------------------------

const saidIn = (errors) => (errors ?? []).map((e) => e.message).join(' ');

const refused = (what, why) => new CrewError(`GitHub refused ${what}: ${why.replace(/\.$/, '')}. If it names a scope, run \`gh auth refresh -s project\`.`);

/**
 * One GraphQL request, its document and variables sent as the body. Returns `{ data, errors }`: a batch of mutations
 * can partly succeed, and GitHub then answers with both. Fails only when nothing usable came back; a caller that sends
 * one mutation uses `mutateOne`. `run` is for tests, as in `sh`.
 */
export function graphql(query, variables = {}, { counter, run } = {}) {
  if (counter) counter.requests += 1;
  const r = sh('gh', ['api', 'graphql', '--input', '-'], { input: JSON.stringify({ query, variables }), allowFail: true, run });
  let body = null;
  try {
    body = JSON.parse(r.out || 'null');
  } catch {
    body = null;
  }
  if (!body?.data) {
    throw refused('a Projects request', saidIn(body?.errors) || (r.err || r.out).trim().split(/\r?\n/).slice(0, 3).join(' ') || 'no answer');
  }
  return { data: body.data, errors: body.errors ?? [] };
}

/**
 * Sends the one mutation `field` and returns its result. GitHub answers a refused mutation with its field null beside
 * the error, which `graphql` lets through. `what` says what was asked; `isDone` tells from the result whether it was
 * done, for one whose answer can hold an error although it was.
 */
function mutateOne(field, what, { query, variables, isDone = null }, opts) {
  const { data, errors } = graphql(query, variables, opts);
  const result = data[field];
  if (isDone ? !isDone(result) : !result || errors.length) throw refused(what, saidIn(errors) || 'no reason given');
  return result;
}

const PROJECT_FIELDS = `id number title url public
  field(name: "${STATUS_FIELD}") { ... on ProjectV2SingleSelectField { id options { id name } } }
  repositories(first: 100) { nodes { nameWithOwner } }`;

const shapeProject = (p, owner) => ({
  id: p.id,
  owner,
  number: p.number,
  title: p.title,
  url: p.url,
  public: p.public,
  status: p.field?.id ? { id: p.field.id, options: Object.fromEntries(p.field.options.map((o) => [o.name, o.id])) } : null,
  repos: (p.repositories?.nodes ?? []).map((r) => r.nameWithOwner),
});

/** The project: its id, address, the Status field with its options by name, and the repositories linked to it. */
export function readProject({ owner, number }, opts) {
  const query = `query($owner: String!, $number: Int!) { repositoryOwner(login: $owner) { ... on ProjectV2Owner { projectV2(number: $number) { ${PROJECT_FIELDS} } } } }`;
  const { data } = graphql(query, { owner, number }, opts);
  const p = data.repositoryOwner?.projectV2;
  if (!p) throw new CrewError(`GitHub has no project ${owner}/${number}, or this login cannot see it.`);
  return shapeProject(p, owner);
}

/**
 * The items of the project (those `filter` leaves, in the words of a project's own filter bar), a hundred per request: `{ id, type, repo, number, state, status }`, in the board's order
 * (by position, top first), which is the order the owner drags cards into.
 */
export function readItems(projectId, opts, filter = null) {
  const query = `query($id: ID!, $after: String, $filter: String) { node(id: $id) { ... on ProjectV2 { items(first: 100, after: $after, query: $filter, orderBy: { field: POSITION, direction: ASC }) {
    pageInfo { hasNextPage endCursor }
    nodes { id type
      content { ... on Issue { number state repository { nameWithOwner } } }
      fieldValueByName(name: "${STATUS_FIELD}") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } } } } }`;
  const items = [];
  let after = null;
  for (;;) {
    const page = graphql(query, { id: projectId, after, filter }, opts).data.node?.items;
    if (!page) throw new CrewError('The project could not be read; it may have been deleted.');
    for (const n of page.nodes) {
      items.push({ id: n.id, type: n.type, repo: n.content?.repository?.nameWithOwner ?? null, number: n.content?.number ?? null, state: n.content?.state ?? null, status: n.fieldValueByName?.name ?? null });
    }
    if (!page.pageInfo.hasNextPage) return items;
    after = page.pageInfo.endCursor;
  }
}

// Node ids are written into the mutations below as they are. They come from GitHub and look like `PVTI_lADO...`; one
// that does not is refused rather than put into a document.
const idLiteral = (id) => {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_=-]+$/.test(id)) throw new CrewError(`Unexpected GitHub id ${JSON.stringify(id)}.`);
  return JSON.stringify(id);
};

/**
 * Runs mutations, BATCH to a request, each under an alias of its own. Returns their results in order (null for one
 * that failed) and the errors GitHub gave.
 */
function mutateInBatches(fields, opts) {
  const results = [];
  const errors = [];
  for (let start = 0; start < fields.length; start += BATCH) {
    const chunk = fields.slice(start, start + BATCH);
    const { data, errors: errs } = graphql(`mutation { ${chunk.map((f, i) => `m${i}: ${f}`).join('\n')} }`, {}, opts);
    chunk.forEach((_, i) => results.push(data[`m${i}`] ?? null));
    errors.push(...errs.map((e) => e.message));
  }
  return { results, errors };
}

/**
 * Applies `boardChanges` to the project: adds first, then every status, since GitHub cannot add an item and set its
 * field in one mutation.
 *
 * What goes to the project is only ids: of the project, its Status field, one of its options, an issue, an item.
 * crew sends no free text to a project here, so nothing private can reach one this way, whatever the repository.
 */
export function applyChanges(project, changes, opts) {
  const P = idLiteral(project.id);
  const added = mutateInBatches(
    changes.add.map((a) => `addProjectV2ItemById(input: { projectId: ${P}, contentId: ${idLiteral(a.contentId)} }) { item { id } }`),
    opts,
  );
  const toSet = [...changes.set];
  changes.add.forEach((a, i) => {
    const itemId = added.results[i]?.item?.id;
    if (itemId) toSet.push({ itemId, number: a.number, status: a.status });
  });
  const set = mutateInBatches(
    toSet.map(
      (s) =>
        `updateProjectV2ItemFieldValue(input: { projectId: ${P}, itemId: ${idLiteral(s.itemId)}, fieldId: ${idLiteral(project.status.id)}, value: { singleSelectOptionId: ${idLiteral(project.status.options[s.status])} } }) { projectV2Item { id } }`,
    ),
    opts,
  );
  return {
    addedIds: added.results.map((r) => r?.item?.id).filter(Boolean),
    added: added.results.filter(Boolean).length,
    statusSet: set.results.filter(Boolean).length,
    errors: [...added.errors, ...set.errors],
  };
}

/**
 * Brings the board in line with one repository: every open task and question on it with its status, and `Done` for
 * its items whose issue has closed. Never removes an item, never touches another field. Returns counts.
 */
export function syncRepo(ref, slug) {
  const counter = { requests: 0 };
  const opts = { counter };
  const project = readProject(ref, opts);
  const missing = missingOptions(project);
  if (!project.status) throw new CrewError(`Project ${ref.owner}/${ref.number} has no single-select field called "${STATUS_FIELD}".`);
  if (missing.length) throw new CrewError(`The "${STATUS_FIELD}" field of project ${ref.owner}/${ref.number} has no option ${missing.map((m) => `"${m}"`).join(', ')}. Add them on the project's settings page; \`crew doctor\` checks.`);
  // Only what can need a change: this repository's cards that are not done. A board keeps every card it ever had, of
  // every project, and each hundred read costs a point of GitHub's hourly limit. A done card whose issue was opened
  // again is not among them: it is "added" again, which GitHub answers with the card it has.
  const mine = `repo:${slug} -status:Done`;
  const items = readItems(project.id, opts, mine);
  const issues = walk(openRows(asker(slug), slug)).filter((i) => !i.isPr && statusOf(i));
  const changes = boardChanges(slug, issues, items);
  const done = applyChanges(project, changes, opts);
  // GitHub lists a project's items a few seconds behind: a sync run right after this one would not see what was just
  // added, and add it again. So this returns once the list shows it.
  if (done.addedIds.length) {
    waitUntil(() => {
      const listed = new Set(readItems(project.id, opts, mine).map((i) => i.id));
      return done.addedIds.every((id) => listed.has(id));
    }, { timeoutMs: 30_000, stepMs: 2000 });
  }
  const tracked = new Set(issues.map((i) => i.number));
  // The order is read from the items as they were before this sync added any: one just added is not in it, and starts
  // after the tasks it holds until the next sync sees where it landed.
  const order = boardOrder(slug, items, issues.filter((i) => labelsOf(i).includes('task')).map((i) => i.number));
  const result = {
    project: project.url,
    repo: slug,
    tracked: issues.length,
    added: done.added,
    statusSet: done.statusSet,
    // Open tasks and questions that were on the board with the right status already.
    unchanged: issues.length - changes.add.length - changes.set.filter((s) => tracked.has(s.number)).length,
    requests: counter.requests,
    order,
  };
  if (done.errors.length) {
    throw new CrewError(`The board was partly updated (${done.added} added, ${done.statusSet} statuses set). GitHub said: ${[...new Set(done.errors)].slice(0, 3).join(' ')}`);
  }
  return result;
}

/**
 * Moves one issue's card on the board: to the top, or just before or after another issue's card of the same
 * repository (`where`, as `moveTarget` takes it). Returns the card's place in this repository's open issues on the
 * board afterwards, top first, as GitHub gives the order back.
 */
export function moveCard(ref, slug, issue, where, opts) {
  const project = readProject(ref, opts);
  const items = readItems(project.id, opts);
  const { itemId, afterId } = moveTarget(slug, items, issue, where);
  mutateOne(
    'updateProjectV2ItemPosition',
    `to move the card of #${issue}`,
    { query: `mutation { updateProjectV2ItemPosition(input: { projectId: ${idLiteral(project.id)}, itemId: ${idLiteral(itemId)}${afterId ? `, afterId: ${idLiteral(afterId)}` : ''} }) { clientMutationId } }` },
    opts,
  );
  const after = readItems(project.id, opts).filter(ownItem(slug)).filter((i) => String(i.state).toUpperCase() === 'OPEN');
  return { project: project.url, moved: issue, place: after.findIndex((i) => i.number === issue) + 1, of: after.length };
}

/** The node ids of the signed-in login and of a repository. */
export function ids(slug, opts) {
  const [owner, name] = slug.split('/');
  const { data } = graphql('query($owner: String!, $name: String!) { viewer { id login } repository(owner: $owner, name: $name) { id } }', { owner, name }, opts);
  if (!data.repository) throw new CrewError(`GitHub has no repository ${slug}, or this login cannot see it.`);
  return { viewerId: data.viewer.id, login: data.viewer.login, repoId: data.repository.id };
}

/** Links a repository to the project, so the project shows on the repository's Projects tab. Linking twice is harmless. */
export function linkRepo(project, repoId, opts) {
  const query = `mutation { linkProjectV2ToRepository(input: { projectId: ${idLiteral(project.id)}, repositoryId: ${idLiteral(repoId)} }) { repository { id } } }`;
  mutateOne('linkProjectV2ToRepository', 'to link the repository to the project', { query }, opts);
}

/**
 * A new private project for the signed-in login, linked to the repository, whose Status field has the seven options.
 * GitHub gives a new project a Status field with options of its own; they are replaced, keeping the id of any option
 * whose name is already right.
 */
export function createBoard(slug, title, opts) {
  const { viewerId, login, repoId } = ids(slug, opts);
  const made = mutateOne(
    'createProjectV2',
    'to create the project',
    {
      query: `mutation($owner: ID!, $repo: ID!, $title: String!) { createProjectV2(input: { ownerId: $owner, repositoryId: $repo, title: $title }) { projectV2 { ${PROJECT_FIELDS} } } }`,
      variables: { owner: viewerId, repo: repoId, title },
      // Once there is a project it was made, whatever else went wrong: to say otherwise would get a second one made.
      isDone: (result) => Boolean(result?.projectV2),
    },
    opts,
  );
  const project = shapeProject(made.projectV2, login);
  if (project.public) {
    const query = 'mutation($id: ID!) { updateProjectV2(input: { projectId: $id, public: false }) { projectV2 { id public } } }';
    try {
      mutateOne('updateProjectV2', 'to make it private', { query, variables: { id: project.id }, isDone: (result) => result?.projectV2?.public === false }, opts);
    } catch (e) {
      if (e instanceof CrewError) e.message = `Project ${login}/${project.number} was made, but it is still public. ${e.message} Do not create another: make it private in its settings and give its "${STATUS_FIELD}" field the options ${STATUSES.map((name) => `"${name}"`).join(', ')} by hand, at ${project.url}.`;
      throw e;
    }
  }
  if (!project.status) throw new CrewError(`Project ${login}/${project.number} was created without a "${STATUS_FIELD}" field; add one with the seven options by hand.`);
  const options = STATUSES.map((name) => ({ ...(project.status.options[name] ? { id: project.status.options[name] } : {}), name, color: COLOURS[name], description: '' }));
  const query = 'mutation($field: ID!, $options: [ProjectV2SingleSelectFieldOptionInput!]) { updateProjectV2Field(input: { fieldId: $field, singleSelectOptions: $options }) { projectV2Field { ... on ProjectV2SingleSelectField { id } } } }';
  try {
    mutateOne('updateProjectV2Field', `the options of its "${STATUS_FIELD}" field`, { query, variables: { field: project.status.id, options } }, opts);
  } catch (e) {
    // The same error, so that one for a limit stays one; whatever the reason, the project is there.
    if (e instanceof CrewError) e.message = `Project ${login}/${project.number} was made, but not finished. ${e.message} Do not create another: give its "${STATUS_FIELD}" field the options ${STATUSES.map((name) => `"${name}"`).join(', ')} by hand, at ${project.url}.`;
    throw e;
  }
  return readProject({ owner: login, number: project.number }, opts);
}

/** The scopes of the signed-in token, or null when GitHub does not say (a token that is not an OAuth one). */
export function tokenScopes() {
  const r = sh('gh', ['api', '-i', 'user'], { allowFail: true });
  const m = /^x-oauth-scopes:[ \t]*(.*)$/im.exec(r.out);
  return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : null;
}
