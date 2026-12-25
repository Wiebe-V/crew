// An issue someone with write access files by hand on GitHub, without crew's labels, is sorted by a manager round and never
// passed over without a word. Every board here is made up.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-by-hand-'));
process.env.CREW_HOME = join(dir, 'home');
after(async () => {
  await cleanupsDoneIn(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
const { PRELOAD } = await import('../testing/fake-github.mjs');
const { cleanupsDoneIn } = await import('../testing/cleanups-done.mjs');
const { fakeT3 } = await import('../testing/fake-t3.mjs');
const { KIT, roundBrief } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, ROUNDS_LABEL, readMarkers } = await import('../lib/model.mjs');
const { emptyBoardNote, plan } = await import('../lib/plan.mjs');
const { stepsOf } = await import('../lib/run.mjs');
const { runCrew } = await import('../lib/stay.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, maxWorkers: 1, ...over });
const filed = (number, over = {}) => ({ number, title: `wish ${number}`, kind: 'other', state: null, labels: [], deps: [], area: [], priority: false, unsorted: true, createdAt: ago(9), updatedAt: ago(9), ...over });
const busy = { number: 4, title: 'task 4', kind: 'task', state: 'in-progress', labels: ['task', 'in-progress'], deps: [], area: [], priority: false, createdAt: ago(100), updatedAt: ago(5) };
const board = (issues, more = {}) => ({ now: NOW, repo: 'acme/tools', issues, prs: [], deps: {}, runs: { 4: [{ role: 'worker', at: ago(10), ref: 'r4', thread: 't4' }] }, releases: {}, requests: {}, asks: {}, rounds: { runs: [], done: [] }, notes: [], ...more });
const roundsOf = (p) => p.actions.filter((a) => a.do === 'round');
/** Rounds given #7: each `[begun, ended]` in minutes ago, `ended` null when it never reported done. */
const rounds = (...list) => ({
  runs: list.flatMap(([begun]) => [{ reserved: true, at: ago(begun), unsorted: [7] }, { begun: ago(begun), thread: 'T', at: ago(begun - 1) }]),
  done: list.filter(([, ended]) => ended != null).map(([, ended]) => ({ at: ago(ended), basis: { open: [], waiting: [], notes: [], others: [] } })),
});

test('one round for all that was filed by hand, at once: also while the worker is busy and soon after another round', () => {
  const p = plan(board([busy, filed(8), filed(7)], { rounds: { runs: [{ reserved: true, at: ago(30) }, { begun: ago(30), thread: 'T', at: ago(29) }], done: [{ at: ago(20) }] } }), cfg());
  assert.deepEqual(roundsOf(p).map((a) => a.unsorted), [[7, 8]]);
  assert.match(roundsOf(p)[0].why, /#7, #8 were filed by hand and are not a task yet/);
  assert.equal(stepsOf(roundsOf(p)[0], { repo: 'acme/tools' })[0].crew.join(' '), 'round start --unsorted 7,8');
  assert.match(p.notes.join('\n'), /Filed by hand and not sorted yet, so nothing starts for them: #7, #8\. A manager round makes tasks/);
  assert.deepEqual(p.actions.filter((a) => a.do === 'start'), []);
});

test('no other round comes once one was given it and reported done, but the board keeps saying so', () => {
  const p = plan(board([filed(7)], { rounds: rounds([50, 40]) }), cfg());
  assert.deepEqual(p.actions, []);
  assert.match(p.notes.join('\n'), /A manager round left #7 as it was, and no other comes/);
  // A new one beside it does make one due, which is given both.
  assert.deepEqual(roundsOf(plan(board([filed(7), filed(9)], { rounds: rounds([50, 40]) }), cfg()))[0].unsorted, [7, 9]);
});

test('a round that was cut off is followed by one more, and by no third', () => {
  const due = (r) => roundsOf(plan(board([filed(7)], { rounds: r }), cfg())).length;
  assert.equal(due(rounds([10, null])), 0, 'it still runs');
  assert.equal(due(rounds([500, null])), 1);
  assert.equal(due(rounds([500, null], [300, null])), 0);
  assert.equal(due(rounds([500, null], [300, 290])), 0);
});

test('with rounds off or the project paused nothing starts, and the board says what has to happen', () => {
  const off = plan(board([filed(7)]), cfg({ managerRounds: false }));
  assert.deepEqual(off.actions, []);
  assert.match(off.notes.join('\n'), /nothing starts for it: #7\. Manager rounds are off here/);
  const paused = plan(board([filed(7)], { machine: { paused: { at: ago(5) } } }), cfg());
  assert.deepEqual(paused.actions, []);
  assert.match(paused.notes.join('\n'), /The project is paused/);
});

test('a board with nothing but such an issue is not called empty', () => {
  assert.equal(emptyBoardNote([filed(7)]), null);
  assert.match(emptyBoardNote([filed(7, { unsorted: undefined })]), /No task is open/);
});

test('the brief names the issue and has the round make a task of that same issue', () => {
  const brief = (snap) => roundBrief({ slug: 'acme/tools' }, snap, plan(snap, cfg()).stock);
  const text = brief(board([filed(7)]));
  assert.match(text, /Filed by hand, not a task yet:\n- #7 wish 7/);
  assert.match(text, /make this same issue the task, not a new one/);
  assert.match(text, /## What was asked/);
  assert.doesNotMatch(brief(board([])), /[Ff]iled by hand|filed work by hand/);
});

describe('the program and the command', { concurrency: 3 }, () => {
  const T3 = fakeT3(dir);
  const at = new Date(Date.now() - 5 * 60_000).toISOString();
  const issue = (number, title, labels, more = {}) => ({ number, title, createdAt: at, updatedAt: at, state: 'OPEN', labels, body: 'Please.', comments: [], ...more });
  const person = (login, rights) => ({ author: { __typename: 'User', login }, authorAssociation: rights });
  let made = 0;
  function machine(b) {
    const name = join(dir, `machine ${(made += 1)}`);
    const cwd = `${name} checkout`;
    mkdirSync(cwd);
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
    const env = { ...inherited, CREW_HOME: name, FAKE_BOARD: `${name}.json`, FAKE_LOG: `${name}.log`, FAKE_LIVE: '1', NODE_OPTIONS: `--import=${PRELOAD}`, T3CODE_CLI_PATH: T3, T3CODE_HOME: `${name} t3`, FAKE_T3_LOG: `${name} t3.log` };
    return { crew: (...args) => runCrew(`${KIT}/bin/crew.mjs`, [...args, '--repo', 'acme/tools'], { cwd, env }), now: () => JSON.parse(readFileSync(`${name}.json`, 'utf8')), log: () => readFileSync(`${name}.log`, 'utf8') };
  }
  const given = (b) => readMarkers(b.issues.filter((i) => i.labels.includes(ROUNDS_LABEL)).flatMap((i) => i.comments), 'round').filter((r) => r.reserved).map((r) => r.unsorted);

  test('people with write access count, whatever other label they chose; strangers, apps, readers and records of crew do not', async () => {
    const m = machine({
      rights: { helper: 'write', reader: 'read' },
      issues: [
        issue(7, 'By the owner', []),
        issue(8, 'By a helper', ['bug'], person('helper', 'COLLABORATOR')),
        issue(9, 'By a reader', [], person('reader', 'COLLABORATOR')),
        issue(10, 'By a stranger', [], person('stranger', 'NONE')),
        issue(11, 'By an app', [], { author: { __typename: 'Bot', login: 'github-actions' } }),
        issue(12, 'Edited by a reader', [], { editor: { __typename: 'User', login: 'reader' }, lastEditedAt: at }),
        issue(13, 'The crew stands still', ['standing-still']),
      ],
    });
    for (let i = 0; i < 2; i += 1) assert.equal((await m.crew('run', '--once')).failed, null);
    assert.deepEqual(given(m.now()), [[7, 8]]);
    assert.doesNotMatch(m.log(), /collaborators\/stranger/);
  });

  test('`crew ready` makes a task of one filed by hand, and refuses what is something else', async () => {
    const body = '## Goal\n\nSomething small.\n\n## Acceptance criteria\n\n- [ ] A test shows the field.\n';
    const m = machine({ issues: [issue(7, 'Add the field', ['bug'], { body }), issue(8, 'Which one?', ['needs-owner'], { body })] });
    await m.crew('ready', '7');
    await m.crew('ready', '8');
    assert.deepEqual(m.now().issues.map((i) => i.labels.sort()), [['bug', 'ready', 'task'], ['needs-owner']]);
  });
});
