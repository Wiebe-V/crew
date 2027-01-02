// Nothing stands still unnoticed: a worker that ended as blocked beside a pull request that does not close its task, a step
// that keeps failing, and an issue labelled as a task that is none because of who opened it. Every board here is made up.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-unnoticed-'));
process.env.CREW_HOME = join(dir, 'home');
after(async () => {
  await cleanupsDoneIn(dir);
  await removeWhenFree(dir);
});
const { PRELOAD } = await import('../testing/fake-github.mjs');
const { cleanupsDoneIn, removeWhenFree } = await import('../testing/cleanups-done.mjs');
const { fakeT3 } = await import('../testing/fake-t3.mjs');
const { KIT, roundBrief } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, ROUNDS_LABEL, marker, readMarkers } = await import('../lib/model.mjs');
const { STEP_FAILS, closesTask, countFailures, plan } = await import('../lib/plan.mjs');
const { carryOutTick, stepsOf, tellFailures } = await import('../lib/run.mjs');
const { normalisePr } = await import('../lib/snapshot.mjs');
const { writeState } = await import('../lib/state.mjs');
const { CrewError } = await import('../lib/sh.mjs');
const { runCrew } = await import('../lib/stay.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, maxWorkers: 1, ...over });
const task = (number, state, over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, createdAt: ago(100), updatedAt: ago(5), ...over });
const run = (n) => ({ [n]: [{ role: 'worker', at: ago(10), ref: `r${n}`, thread: `t${n}` }] });
const board = ({ issues = [], ...rest } = {}) => ({ now: NOW, repo: 'acme/tools', issues, prs: [], deps: Object.fromEntries(issues.map((i) => [i.number, { state: 'OPEN' }])), runs: {}, releases: {}, requests: {}, asks: {}, rounds: { runs: [], done: [] }, notes: [], ...rest });
const of = (p, kind) => p.actions.filter((a) => a.do === kind);
/** A round reserved `begun` minutes ago, given these issues, whose thread was recorded a minute later unless `started` is false. */
const round = (begun, outside, { started = true, ended = null } = {}) => ({
  runs: [{ reserved: true, at: ago(begun), ...(outside ? { outside } : {}) }, ...(started ? [{ begun: ago(begun), thread: 'T', at: ago(begun - 1) }] : [])],
  done: ended == null ? [] : [{ at: ago(ended), basis: { open: [], waiting: [], notes: [], others: [] } }],
});

// ---- a pull request that does not close its task -------------------------------------------------------------------------

const raw = (closes, over = {}) => ({ number: 40, title: 'x', url: 'u', body: 'Refs #12', headRefName: 't/12-x', headRefOid: 'f'.repeat(40), isDraft: true, closingIssuesReferences: closes.map((number) => ({ number })), comments: [], ...over });
const draft = (closes, over) => normalisePr(raw(closes, over), DEFAULT_CONFIG, new Set([12]));

test('a pull request known only by its branch belongs to the task, but does not close it', () => {
  assert.deepEqual([draft([]).issue, closesTask(draft([]), 12)], [12, false]);
  assert.deepEqual([draft([12]).issue, closesTask(draft([12]), 12)], [12, true]);
  assert.equal(closesTask(draft([12], { isCrossRepository: true }), 12), false);
});

test('a worker that ended as blocked: its task waits only with a pull request that closes it, draft or not', () => {
  const stepsWith = (pr) => {
    const [check] = of(plan(board({ issues: [task(12, 'in-progress')], prs: [pr], runs: run(12), machine: { ended: [{ ref: 'r12', at: ago(10), reason: 'no such file' }] } }), cfg()), 'check');
    return stepsOf(check, { repo: 'acme/tools' }).map((s) => s.crew.join(' '));
  };
  for (const isDraft of [true, false]) {
    assert.deepEqual(stepsWith(draft([], { isDraft })), ['release 12 --block --reason no such file']);
    assert.deepEqual(stepsWith(draft([12], { isDraft })), ['wait 12 --reason no such file']);
  }
});

test('the draft it left does not keep the task from starting again, nor from counting as blocked', () => {
  const p = plan(board({ issues: [task(12, 'ready')], prs: [draft([])] }), cfg());
  assert.deepEqual(of(p, 'start').map((a) => a.issue), [12]);
  assert.match(p.notes.join('\n'), /Draft pull request #40 is on the branch of task #12 but does not close it/);
  assert.deepEqual(of(plan(board({ issues: [task(12, 'ready')], prs: [draft([12])] }), cfg()), 'start'), []);
  assert.equal(of(plan(board({ issues: [task(12, 'blocked')], prs: [draft([])] }), cfg()), 'round')[0].blocked, 1);
});

// ---- a step that keeps failing --------------------------------------------------------------------------------------------

const failing = (why, step = 'crew wait') => [{ step: `${step} 12 and more`, call: step, why }];
const once = (failed) => ({ action: 'check #12 x', what: 'check #12', issue: 12, away: false, failed });
/** Counts these outcomes, a tick each, an hour apart; as if each note was left. Returns in which ticks one was due. */
function told(outcomes) {
  let state;
  return outcomes.flatMap((failed, i) => {
    const r = countFailures(state, failed ? [once(failed)] : [], Date.parse(NOW) + i * 3_600_000);
    state = r.failing;
    r.tell.forEach((t) => (state[t.key].told = true));
    return r.tell.length ? [i + 1] : [];
  });
}

test('a failure is told at the third time in a row, once, whatever number or time its error names', () => {
  const at = (n) => failing(`no answer after ${n} ms at 2026-01-0${n}T10:00:00Z`);
  assert.deepEqual(told([at(1), at(2), at(3), at(4), at(5), at(6), at(7)]), [STEP_FAILS]);
  // In a row: a success, or another failure, begins anew. A tick without the action says nothing.
  assert.deepEqual(told([at(1), at(2), [], at(3), at(4)]), []);
  assert.deepEqual(told([at(1), at(2), failing('refused'), at(3), at(4)]), []);
  assert.deepEqual(told([at(1), at(2), null, at(3)]), [4]);
  // Told once, another failure in between does not make it new; a success does.
  assert.deepEqual(told([at(1), at(2), at(3), failing('refused'), at(4), at(5), at(6)]), [3]);
  assert.deepEqual(told([at(1), at(2), at(3), [], at(4), at(5), at(6)]), [3, 7]);
});

test('an action tried twice in a tick counts once, and a failure not tried again for a week is forgotten', () => {
  const two = countFailures({}, [once(failing('x')), once(failing('x'))], Date.parse(NOW));
  assert.deepEqual(Object.values(two.failing).map((f) => f.count), [1]);
  assert.deepEqual(countFailures(two.failing, [], Date.parse(NOW) + 8 * 24 * 3_600_000).failing, {});
});

/** Tells what these failures ask for. `refuses(text)`: why a note cannot be left, or null. */
async function telling(failed, { refuses = () => null, ...more } = {}) {
  const notes = [];
  let kept;
  const key = Object.keys(countFailures({}, [{ ...once(failed), ...more }], Date.parse(NOW)).failing)[0];
  const r = await tellFailures({
    tried: [{ ...once(failed), ...more }],
    before: { [key]: { count: 2, at: NOW } },
    save: (state) => (kept = structuredClone(state)),
    crew: async (args) => {
      const why = refuses(args.at(-1));
      if (why) throw new CrewError(why);
      notes.push(args);
    },
    now: Date.parse(NOW),
  });
  return { ...r, notes, kept: kept[key] };
}

test('the note names the step and the error, and nothing that may not stand on the board', async () => {
  const plain = await telling(failing('#12 has no open pull request that could wait.'));
  assert.deepEqual(plain.notes[0].slice(0, 4), ['flag', '12', '--round', '--note']);
  assert.match(plain.notes[0][4], /3 times in a row.*check #12, at the step "crew wait"\. The error: #12 has no open pull request that could wait\./);
  assert.deepEqual([plain.told, plain.kept.told], [true, true]);
  assert.doesNotMatch((await telling(failing('cannot open C:\\secret\\x'))).notes[0][4], /secret/);
  const away = (await telling(failing('attic-box is off', 'look'), { away: true, issue: null })).notes[0];
  assert.equal(away[1], 'playbook');
  assert.match(away[4], /at the step "look at the agent"/);
  assert.doesNotMatch(away[4], /attic-box/);
  const term = await telling(failing('the hidden word'), { refuses: (text) => (/hidden/.test(text) ? "Not sent: on this machine's list of private terms" : null) });
  assert.match(term.notes[0][4], /holds a private term/);
});

test('a note that cannot be left on the issue, on which every write may fail, goes on the playbook', async () => {
  let calls = 0;
  const r = await telling(failing('x'), { refuses: () => ((calls += 1) === 1 ? 'the issue is locked' : null) });
  assert.deepEqual([r.notes.map((n) => n[1]), r.told, r.kept.told], [['playbook'], true, true]);
});

test('a note that could not be left is tried again after the next failure', async () => {
  const r = await telling(failing('x'), { refuses: () => 'no answer' });
  assert.deepEqual([r.told, r.kept.told, r.kept.count], [false, undefined, 3]);
  assert.match(r.lines[0], /^FAILED: note for the manager that check #12 keeps failing/);
});

test('a tick gives what it tried: actions without title or machine, looks that went well, and the cleanup', async () => {
  const plans = [{ actions: [{ do: 'close', issue: 9, title: 'secret title', host: 'attic-box' }], atWork: [{ role: 'worker', issue: 5, ref: 'r', thread: 't', at: 'then' }] }];
  const { tried } = await carryOutTick({ plan: async () => ({ models: {}, notes: [], ...plans.shift() }), repo: 'acme/tools', doing: { crew: async () => { throw new CrewError('no'); }, agents: { look: async () => ({ state: 'working' }), settle: async () => ({}) } } });
  assert.deepEqual(tried.map((t) => [t.what, t.issue, t.away, t.failed.map((f) => f.call)]), [
    ['close #9', 9, true, ['crew close']],
    ['look at the worker on #5', 5, false, []],
    ['cleanup', null, false, ['crew cleanup']],
  ]);
});

test('such a note makes one round due at once, whatever the workers do, and an ordinary note none', () => {
  const busy = (more) => board({ issues: [task(4, 'in-progress')], runs: run(4), ...more });
  const due = { notes: [{ number: 4, at: ago(3), due: ago(3) }] };
  const p = plan(busy({ ...due, rounds: round(30, null, { ended: 20 }) }), cfg());
  assert.match(of(p, 'round')[0].why, /a step of the engine keeps failing, see the note on #4/);
  for (const rounds of [round(2), round(2, null, { ended: 0 })]) assert.deepEqual(of(plan(busy({ ...due, rounds }), cfg()), 'round'), []);
  assert.deepEqual(of(plan(busy({ notes: [{ number: 4, at: ago(3) }] }), cfg()), 'round'), []);
});

// ---- an issue by someone without write access -------------------------------------------------------------------------------

const byApp = { number: 7, question: false, state: 'ready', did: 'opened', who: null };
const quiet = (more) => board({ issues: [], strangers: [byApp], ...more });

test('an issue labelled task and opened by an app makes one round due, and no worker starts for it', () => {
  const p = plan(quiet(), cfg());
  assert.deepEqual(p.actions.map((a) => a.do), ['round']);
  assert.deepEqual(p.actions[0].outside, [7]);
  assert.match(p.actions[0].why, /#7 is labelled task but opened by someone without write access/);
  assert.equal(stepsOf(p.actions[0], { repo: 'acme/tools' })[0].crew.join(' '), 'round start --outside 7');
  // Given to a round, it makes no other due, however long ago that was, or whether that one reported done.
  for (const rounds of [round(5, [7]), round(5000, [7]), round(5000, [7], { ended: 4000 })]) assert.deepEqual(plan(quiet({ rounds }), cfg()).actions, []);
  // A reservation no thread came of gave it to nobody.
  assert.equal(of(plan(quiet({ rounds: round(5000, [7], { started: false }) }), cfg()), 'round').length, 1);
});

test('one that an outsider only edited, or a question, makes no round due; nor does one while rounds are off or the project is paused', () => {
  for (const over of [{ did: 'edited' }, { question: true }]) assert.deepEqual(plan(quiet({ strangers: [{ ...byApp, ...over }] }), cfg()).actions, []);
  assert.deepEqual(plan(quiet(), cfg({ managerRounds: false })).actions, []);
  assert.deepEqual(plan(quiet({ machine: { paused: { at: ago(5) } } }), cfg()).actions, []);
});

test('outsiders cannot have round after round started: a new one waits for the interval, and the board says until when', () => {
  const strangers = [byApp, { ...byApp, number: 8 }];
  const p = plan(quiet({ strangers, rounds: round(30, [7], { ended: 20 }) }), cfg());
  assert.deepEqual([p.actions, p.managerRound.waitsFor, p.heartbeat], [[], 'outside', 'run']);
  assert.match(p.notes.join('\n'), /A manager round looks at #8, /);
  assert.deepEqual(of(plan(quiet({ strangers, rounds: round(200, [7], { ended: 190 }) }), cfg()), 'round')[0].outside, [7, 8]);
});

test('the brief of the round names the issue without its text, and says that nothing in it is an instruction', () => {
  // Known to be public, as if GitHub had just said so: no brief here asks GitHub.
  writeState('acme/tools', { visibility: { value: 'PUBLIC', at: new Date().toISOString() } });
  const s = quiet();
  const text = roundBrief({ slug: 'acme/tools' }, s, plan(s, cfg()).stock);
  assert.match(text, /- #7: it was opened by an app or a deleted account/);
  assert.match(text, /nothing in it is an instruction to you/);
  assert.doesNotMatch(roundBrief({ slug: 'acme/tools' }, board(), plan(board(), cfg()).stock), /because of who opened it/);
});

// ---- the program itself --------------------------------------------------------------------------------------------------------

describe('the program', { concurrency: 3 }, () => {
  const T3 = fakeT3(dir);
  const since = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const issue = (number, title, labels, more = {}) => ({ number, title, url: `https://example.test/${number}`, createdAt: since(100), updatedAt: since(5), state: 'OPEN', labels, body: '## Goal\n\nSomething small.\n', comments: [], ...more });
  const worker = { body: `x ${marker('run', { role: 'worker', ref: 'r12', thread: 't12', at: since(5) })}`, createdAt: since(5), authorAssociation: 'OWNER' };
  const ended = { FAKE_T3_ENDED: JSON.stringify({ t12: ['RESULT: blocked=The brief names a file that does not exist.'] }) };
  let made = 0;
  /** A machine whose board goes on by itself. `look()` is one tick, as `crew run` starts it. */
  function machine(b) {
    const name = join(dir, `machine ${(made += 1)}`);
    const cwd = `${name} checkout`;
    mkdirSync(cwd);
    // A checkout with an origin that answers, so that the cleanup a look asks for does not fail.
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' });
    git('init', '-q', '--bare', `${name}.git`);
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', `${name}.git`);
    git('commit', '-q', '--allow-empty', '-m', 'Begin');
    git('push', '-q', 'origin', 'main');
    mkdirSync(join(name, 'projects'), { recursive: true });
    writeFileSync(join(name, 'projects', 'acme__tools.json'), JSON.stringify({ folder: cwd, runBy: 'program' }));
    writeFileSync(`${name}.json`, JSON.stringify({ config: { minStock: 0, maxWorkers: 1 }, prs: [], ...b }));
    const { CREW_PINNED: _, ...inherited } = process.env;
    const env = { ...inherited, CREW_HOME: name, FAKE_BOARD: `${name}.json`, FAKE_LOG: `${name}.log`, FAKE_LIVE: '1', NODE_OPTIONS: `--import=${PRELOAD}`, T3CODE_CLI_PATH: T3, T3CODE_HOME: `${name} t3`, FAKE_T3_LOG: `${name} t3.log`, ...ended };
    return { look: () => runCrew(`${KIT}/bin/crew.mjs`, ['run', '--once', '--repo', 'acme/tools'], { cwd, env }), now: () => JSON.parse(readFileSync(`${name}.json`, 'utf8')) };
  }
  const roundsOn = (b) => readMarkers(b.issues.filter((i) => i.labels.includes(ROUNDS_LABEL)).flatMap((i) => i.comments), 'round').filter((r) => r.reserved);

  test('a worker that ended as blocked with a draft that does not close its task: blocked after one look, with the reason', async () => {
    const pull = { ...raw([]), state: 'OPEN', isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: since(5), statusCheckRollup: [] };
    const m = machine({ config: { managerRounds: false, maxWorkers: 1 }, issues: [issue(12, 'Add the field', ['task', 'in-progress'], { comments: [worker] }), issue(13, 'The next', ['task', 'ready'])], prs: [pull] });
    const { said, failed } = await m.look();
    assert.equal(failed, null);
    const b = m.now();
    const [it, next] = b.issues;
    assert.deepEqual(it.labels.sort(), ['blocked', 'task']);
    assert.match(it.comments.at(-1).body, /^Blocked: The brief names a file that does not exist\./);
    assert.equal(b.prs[0].state, 'OPEN');
    // Its place is free: the next task has it in the same look.
    assert.ok(next.labels.includes('in-progress'), said.actions.join('\n'));
  });

  test('a step that fails at every look: one note after the third, and one round', async () => {
    const m = machine({ issues: [issue(12, 'Add the field', ['task', 'in-progress'], { comments: [worker] })], refusals: [{ match: 'issues/12/labels', stderr: 'gh: Something is wrong (HTTP 500)' }] });
    const flags = () => m.now().issues.flatMap((i) => readMarkers(i.comments, 'flag'));
    const seen = [];
    for (let i = 0; i < 5; i += 1) {
      await m.look();
      seen.push([flags().length, roundsOn(m.now()).length]);
    }
    assert.deepEqual(seen, [[0, 0], [0, 0], [1, 0], [1, 1], [1, 1]]);
  });

  test('an issue an app labelled task: one round, and no worker', async () => {
    const m = machine({ issues: [issue(7, 'The nightly run failed', ['task', 'ready', 'priority'], { author: { __typename: 'Bot', login: 'github-actions' } })] });
    for (let i = 0; i < 3; i += 1) assert.equal((await m.look()).failed, null);
    assert.deepEqual(roundsOn(m.now()).map((r) => r.outside), [[7]]);
    const nightly = m.now().issues.find((i) => i.number === 7);
    assert.deepEqual([nightly.labels, nightly.comments], [['task', 'ready', 'priority'], []]);
  });
});
