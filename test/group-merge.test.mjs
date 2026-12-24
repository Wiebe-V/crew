// The merge of a pull request that covers a group of tasks and names only the first: the real commands, against a
// made-up GitHub that keeps what is written on it.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-group-merge-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { marker } = await import('../lib/model.mjs');

const SHA = 'b'.repeat(40);
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const said = (minutes, kind, data) => ({ body: `x ${marker(kind, { ...data, at: ago(minutes) })}`, createdAt: ago(minutes), authorAssociation: 'OWNER' });
const issue = (number, state, comments, over = {}) => ({ number, title: `Issue ${number}`, url: `https://example.test/${number}`, createdAt: ago(100), updatedAt: ago(20), state: 'OPEN', labels: ['task', state], body: '## Goal\n\nSomething small.\n', comments, ...over });

/** Tasks #12, #13 and #14, claimed together, and their pull request, whose text names only #12. `pr` and `tasks` (by number) change them. */
const board = ({ pr = {}, tasks = {} } = {}) => ({
  config: { managerRounds: false },
  issues: [
    issue(12, 'in-review', [said(61, 'run', { role: 'worker', also: [13, 14] }), said(60, 'run', { role: 'worker', ref: 'w1', also: [13, 14] })], tasks[12]),
    issue(13, 'in-review', [said(61, 'grouped', { lead: 12 })], tasks[13]),
    issue(14, 'in-progress', [said(61, 'grouped', { lead: 12 })], tasks[14]),
  ],
  prs: [{ number: 40, title: 'Three', url: 'https://example.test/pr/40', body: 'Closes #12', headRefName: 't/12-three', baseRefName: 'main', headRefOid: SHA, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', createdAt: ago(30), updatedAt: ago(10), state: 'OPEN', closingIssuesReferences: [{ number: 12 }], comments: [said(12, 'verdict', { result: 'approve', sha: SHA })], statusCheckRollup: [{ __typename: 'StatusContext', context: 'crew/review', state: 'SUCCESS', createdAt: ago(12) }], ...pr }],
});

const folder = join(dir, 'a project');
mkdirSync(folder);
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/tools.git']]) execFileSync('git', args, { cwd: folder });

let machines = 0;
function machine(b) {
  const home = join(dir, `machine ${(machines += 1)}`);
  mkdirSync(home);
  const [file, log] = [join(home, 'board.json'), join(home, 'gh.log')];
  writeFileSync(file, JSON.stringify(b));
  const env = { ...process.env, CREW_HOME: home, FAKE_BOARD: file, FAKE_LOG: log, FAKE_LIVE: '1' };
  const crew = (...args) =>
    new Promise((resolve, reject) => {
      execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, ...args], { cwd: folder, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => (e ? reject(new Error(err)) : resolve(out)));
    });
  return {
    crew,
    json: async (...args) => JSON.parse(await crew(...args)),
    states: () => Object.fromEntries(JSON.parse(readFileSync(file, 'utf8')).issues.filter((i) => i.number < 20).map((i) => [i.number, i.state])),
    closed: () => logged(log).filter((c) => c.args[0] === 'issue' && c.args[1] === 'close').map((c) => [Number(c.args[2]), c.args.at(-1)]),
  };
}
const about = (p) => p.actions.filter((a) => [12, 13, 14].some((n) => a.issue === n || a.also?.includes(n)));

describe('a group whose pull request names only its first task', { concurrency: 4 }, () => {
  test('crew merge closes all three as completed and says so, and crew next plans nothing for them', async () => {
    const m = machine(board());
    const out = await m.json('merge', '40');
    assert.deepEqual([out.merged, out.issue, out.also], [true, 12, [13, 14]]);
    assert.deepEqual(m.states(), { 12: 'CLOSED', 13: 'CLOSED', 14: 'CLOSED' });
    // GitHub closed #12 itself.
    assert.deepEqual(m.closed(), [[13, 'completed'], [14, 'completed']]);
    assert.deepEqual(about(await m.json('next')), []);
  });

  test('crew merge leaves alone a task of the group that is closed already, or was put back since', async () => {
    const m = machine(board({ tasks: { 13: { state: 'CLOSED', closedAt: ago(5) }, 14: { labels: ['task', 'ready'] } } }));
    const out = await m.json('merge', '40');
    assert.deepEqual([out.issue, out.also], [12, undefined]);
    assert.deepEqual([m.closed(), m.states()], [[], { 12: 'CLOSED', 13: 'CLOSED', 14: 'OPEN' }]);
  });

  test('its reviewer is told of every task that the merge will close', async () => {
    assert.match(await machine(board()).crew('brief', 'reviewer', '40'), /complete 3 tasks at once: #12 "Issue 12", #13 "Issue 13" and #14 "Issue 14"/);
  });

  test('merged outside crew, the tasks left open are not put back', async () => {
    const closed = { 12: { state: 'CLOSED', closedAt: ago(5) } };
    const merged = { state: 'MERGED', mergedAt: ago(5) };
    // Linked to the first task; known by its branch alone; and naming no task, so that the first is open too.
    for (const b of [board({ pr: merged, tasks: closed }), board({ pr: { ...merged, closingIssuesReferences: [] }, tasks: closed }), board({ pr: { ...merged, closingIssuesReferences: [] } })]) {
      const p = await machine(b).json('next');
      assert.deepEqual(about(p), []);
      assert.match(p.notes.join('\n'), /Task #13 is still open, but pull request #40 of its group has merged/);
    }
  });

  test('closed without merging, the group goes back to ready', async () => {
    const p = await machine(board({ pr: { state: 'CLOSED' } })).json('next');
    assert.deepEqual(about(p), [{ do: 'release', issue: 12, title: 'Issue 12', also: [13, 14], reason: 'Its pull request was closed without merging.' }]);
  });
});
