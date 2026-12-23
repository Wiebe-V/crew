// A task has one state label, and a task that is taken is never started a second time: what the planner makes of a task
// left with two, that `crew next` takes the leftover off, and that a request GitHub did not answer ends in the same
// state whether GitHub did it or not. First with a stand-in for GitHub that keeps labels and comments, then the real
// command. Every board here is made up.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-state-labels-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD, logged, written } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { writeClaim } = await import('../lib/claim.mjs');
const { DEFAULT_CONFIG, STATE_LABELS, marker, readMarkers, stateOf } = await import('../lib/model.mjs');
const { leftoverState, plan } = await import('../lib/plan.mjs');
const { statusOf } = await import('../lib/project.mjs');
const { CrewError } = await import('../lib/sh.mjs');
const { dropLeftover, setState } = await import('../lib/snapshot.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, managerRounds: false, ...over });
const ctx = { slug: 'acme/tools' };
/** A task as lib/snapshot.mjs gives it, its state read from its labels. */
const task = (number, labels, over = {}) => ({ number, title: `task ${number}`, kind: 'task', state: stateOf(labels), labels: ['task', ...labels], deps: [], area: [], priority: false, updatedAt: ago(5), ...over });
const pr = (number, issue, over = {}) => ({ number, issue, issues: [issue], title: `pr ${number}`, branch: `t/${issue}-x`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over });
const board = (over = {}) => ({ now: NOW, prs: [], deps: {}, runs: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null, ...over });
const worker = (minutes, over = {}) => ({ role: 'worker', ref: 'W', thread: 'T', at: ago(minutes), ...over });
const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue ?? ''}`);

// ---- what the labels say ----------------------------------------------------------------------------------------------

test('a task that is taken is in that state, whatever other state label it carries and in any order', () => {
  for (const taken of ['in-progress', 'in-review']) {
    for (const other of ['ready', 'blocked']) {
      for (const labels of [[other, taken], [taken, other]]) {
        assert.equal(stateOf(['task', ...labels]), taken);
        assert.equal(statusOf({ state: 'OPEN', labels: ['task', ...labels] }), { 'in-progress': 'In progress', 'in-review': 'In review' }[taken]);
      }
    }
  }
  for (const s of STATE_LABELS) assert.equal(stateOf(['task', s]), s);
  assert.equal(stateOf(['task']), 'draft');
  assert.equal(stateOf(['blocked', 'ready']), 'ready');
});

// ---- the planner ------------------------------------------------------------------------------------------------------

test('ready beside in-progress or in-review: no start is planned, and the leftover label is to be taken off once', () => {
  for (const taken of ['in-progress', 'in-review']) {
    const prs = taken === 'in-review' ? [pr(40, 12)] : [];
    const both = plan(board({ issues: [task(12, ['ready', taken])], runs: { 12: [worker(5)] }, prs }), cfg());
    assert.ok(!kinds(both).includes('start:12'), taken);
    assert.deepEqual(both.repair, [{ issue: 12, state: taken, leftover: ['ready'] }]);
    assert.equal(both.notes.filter((n) => n.includes(`#12 is labelled ready beside ${taken}`)).length, 1);
    // With the label off, everything else is planned the same and there is nothing left to mend.
    const mended = plan(board({ issues: [task(12, [taken])], runs: { 12: [worker(5)] }, prs }), cfg());
    assert.deepEqual(mended.repair, []);
    assert.deepEqual(kinds(mended), kinds(both));
    assert.deepEqual(mended.running, both.running);
  }
});

test('a task with one state label, or without one that says it is taken, is left as it is', () => {
  const issues = [task(1, ['ready']), task(2, []), task(3, ['blocked']), task(4, ['in-progress']), task(5, ['ready', 'blocked'])];
  assert.deepEqual(plan(board({ issues, runs: { 4: [worker(5)] } }), cfg()).repair, []);
});

test('in-progress beside in-review: in review once the work was handed in after its worker started, else in progress', () => {
  const t = task(12, ['in-progress', 'in-review']);
  const of = (over, one = t) => leftoverState(one, board({ issues: [one], ...over }));
  const progress = { issue: 12, state: 'in-progress', leftover: ['in-review'] };
  const review = { issue: 12, state: 'in-review', leftover: ['in-progress'] };
  // A worker reworks a pull request that was handed in before: another rework would be a second worker on it.
  const rework = worker(10, { role: 'rework', sha: 'sha40', reason: 'review' });
  const rejected = { review: { state: 'FAILURE', at: ago(20) }, verdicts: [{ result: 'reject', sha: 'sha40', at: ago(20) }] };
  const reworked = { runs: { 12: [worker(90), rework] }, prs: [pr(40, 12, { ...rejected, handIns: [{ sha: 'sha40', at: ago(30) }] })] };
  assert.deepEqual(of(reworked), progress);
  assert.deepEqual(kinds(plan(board({ issues: [t], ...reworked }), cfg())), []);
  assert.deepEqual(of({ runs: { 12: [rework] }, prs: [pr(40, 12, { handIns: [{ sha: 'sha40', at: ago(5) }] })] }), review);
  assert.deepEqual(of({ runs: { 12: [worker(5)] } }), progress);
  // A job that reported is reviewed, not done again.
  const job = task(12, ['job', 'in-progress', 'in-review'], { job: true });
  const reported = (minutes) => ({ runs: { 12: [worker(200)] }, jobs: { 12: { reports: [{ result: 'done', at: ago(minutes) }], verdicts: [], reviewRuns: [], reviewCleared: [] } } });
  assert.deepEqual(of(reported(5), job), review);
  assert.deepEqual(kinds(plan(board({ issues: [job], ...reported(5) }), cfg())), ['review:12']);
  assert.deepEqual(of(reported(300), job), progress);
});

// ---- a request GitHub did not answer ------------------------------------------------------------------------------------

/**
 * GitHub with one issue #12: it keeps its labels and comments. The next `drops` writes of labels get no answer, as when a
 * call runs into its time limit, after GitHub did them (`did`) or without.
 */
function github(labels, { drops = 0, did = false } = {}) {
  const state = { labels: ['task', 'priority', ...labels], comments: [], writes: [], drops };
  const run = (method, path, body) => {
    if (path.endsWith('/comments')) return void state.comments.push({ body: body.body, createdAt: NOW, authorAssociation: 'OWNER' });
    const answer = () => state.labels.map((name) => ({ name }));
    if (method === 'GET') return answer();
    state.writes.push(method);
    const lost = state.drops > 0;
    if (lost) state.drops -= 1;
    if (!lost || did) {
      if (method === 'PUT') state.labels = body.labels;
      else if (method === 'DELETE') state.labels = state.labels.filter((l) => l !== path.split('/').pop());
      else throw new Error(`unexpected ${method}`);
    }
    if (lost) throw Object.assign(new CrewError(`gh api -X ${method}\nNo answer within 60 seconds; the call was stopped.`), { connection: true });
    return answer();
  };
  return { state, run };
}
const TEXT = `Reserved for a worker. ${marker('run', { role: 'worker', at: NOW })}`;
const claim = (gh) => writeClaim(ctx, { n: 12, text: TEXT, label: true }, gh.run);
const quietly = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    if (!(e instanceof CrewError)) throw e;
    return e;
  }
};
/** The next tick: the board read anew, planned, its labels repaired and a start claimed. Returns how many starts there were. */
function tick(gh) {
  const t = { ...task(12, []), labels: gh.state.labels, state: stateOf(gh.state.labels) };
  const p = plan(board({ issues: [t], runs: { 12: readMarkers(gh.state.comments, 'run') } }), cfg());
  for (const r of p.repair) quietly(() => dropLeftover(ctx, r, gh.run));
  const starts = p.actions.filter((a) => a.do === 'start');
  for (const _ of starts) claim(gh);
  return starts.length;
}
const TAKEN = ['task', 'priority', 'in-progress'];

for (const did of [true, false]) {
  const how = did ? 'after GitHub did it' : 'before GitHub did it';

  test(`a claim whose request times out once ${how} is done all the same, and the next tick starts nothing`, () => {
    const gh = github(['ready'], { drops: 1, did });
    claim(gh);
    assert.deepEqual(gh.state.labels, TAKEN);
    assert.equal(gh.state.writes.length, did ? 1 : 2, 'sent again only when it was not done');
    assert.equal(tick(gh), 0);
    assert.deepEqual(gh.state.labels, TAKEN);
  });

  test(`a claim whose request keeps timing out, each time ${how}, says what is not known, and the next tick ends in progress`, () => {
    const gh = github(['ready'], { drops: 2, did });
    const e = quietly(() => claim(gh));
    if (did) assert.equal(e, null, 'reading the labels showed it was done');
    else assert.match(e.message, /may have the in-progress label or not\. Start no worker on it now/);
    assert.equal(tick(gh), did ? 0 : 1, 'one that was never reserved is planned again, once');
    assert.deepEqual(gh.state.labels, TAKEN);
    assert.equal(tick(gh), 0);
  });

  test(`taking the leftover off times out ${how}: the tick after it ends in the same state, and nothing starts`, () => {
    const gh = github(['ready', 'in-progress'], { drops: 1, did });
    gh.state.comments.push({ body: TEXT, createdAt: NOW, authorAssociation: 'OWNER' });
    assert.equal(tick(gh), 0);
    assert.equal(tick(gh), 0);
    assert.deepEqual(gh.state.labels, TAKEN);
    assert.equal(gh.state.writes.length, did ? 1 : 2);
    assert.equal(tick(gh), 0);
    assert.equal(gh.state.writes.length, did ? 1 : 2, 'nothing more is written once it is off');
  });

  for (const [command, from, to] of [['release', 'in-progress', 'ready'], ['submit', 'in-progress', 'in-review'], ['ready', 'blocked', 'ready']]) {
    test(`the labels of crew ${command} end the same when the request times out ${how}, and never hold two states`, () => {
      const gh = github([from], { drops: 1, did });
      setState(ctx, 12, to, gh.run);
      assert.deepEqual(gh.state.labels, ['task', 'priority', to]);
      assert.ok(gh.state.writes.every((w) => w === 'PUT'));
    });
  }
}

test('a refusal is not tried again', () => {
  let writes = 0;
  const run = (method) => {
    if (method === 'GET') return [{ name: 'task' }];
    writes += 1;
    throw new CrewError('gh api\ngh: Validation Failed (HTTP 422)');
  };
  assert.throws(() => setState(ctx, 12, 'ready', run), /422/);
  assert.equal(writes, 1);
});

test('the leftover is not taken off a task that moved on since the board was read', () => {
  // Its worker gave it back: `ready`, the leftover before, is its state now.
  const back = github(['ready']);
  assert.deepEqual(dropLeftover(ctx, { issue: 12, state: 'in-progress', leftover: ['ready'] }, back.run), []);
  assert.deepEqual([back.state.labels, back.state.writes], [['task', 'priority', 'ready'], []]);
});

// ---- the real command -----------------------------------------------------------------------------------------------------

describe('crew next', { concurrency: 2 }, () => {
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const issue = (labels) => ({ number: 12, title: 'Add the field', url: 'u', labels, body: '## Goal\n\nSmall.\n', createdAt: at(100), updatedAt: at(5), comments: [{ body: `A worker has started. ${marker('run', { role: 'worker', ref: 'W', thread: 'T', at: at(5) })}`, createdAt: at(5), authorAssociation: 'OWNER' }] });
  async function next(name, labels, more = {}) {
    const home = join(dir, name);
    writeFileSync(`${home}.json`, JSON.stringify({ config: { managerRounds: false }, issues: [issue(labels)], ...more }));
    const env = { ...process.env, CREW_HOME: home, FAKE_BOARD: `${home}.json`, FAKE_LOG: `${home}.log` };
    const r = await new Promise((resolve) => {
      execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, 'next', '--repo', 'acme/tools'], { cwd: dir, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
    });
    assert.equal(r.code, 0, r.err);
    return { p: JSON.parse(r.out), labelled: logged(`${home}.log`).map(written).filter((w) => w?.to === 12) };
  }

  test('starts nothing on a task with both labels, takes the leftover off in the same tick and says so', async () => {
    const { p, labelled } = await next('both', ['task', 'ready', 'in-progress']);
    assert.deepEqual(p.actions, []);
    assert.deepEqual(labelled, [{ to: 12, remove: 'ready' }]);
    assert.deepEqual(p.repaired, [{ issue: 12, state: 'in-progress', removed: ['ready'] }]);
    assert.equal('repair' in p, false);
  });

  test('writes no label when a task has one state, and goes on with a note when the leftover cannot be taken off', async () => {
    const [one, fails] = await Promise.all([
      next('one', ['task', 'in-progress']),
      next('fails', ['task', 'ready', 'in-progress'], { refusals: [{ match: '-X DELETE', stderr: 'gh: Server Error (HTTP 502)' }] }),
    ]);
    assert.deepEqual([one.labelled, one.p.repaired], [[], undefined]);
    assert.deepEqual([fails.p.actions, fails.p.repaired], [[], undefined]);
    assert.match(fails.p.notes.join('\n'), /leftover label of task #12 could not be taken off, so the next tick tries again/);
  });
});
