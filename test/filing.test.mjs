// The real commands that file work and hand it to a worker: `crew task` and `crew import`, which file a task ready unless
// it says what it waits for, and `crew claim` of a group whose tasks take numbers. Only `gh` is a stand-in
// (testing/fake-github.mjs), which keeps what is written on the board. Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-filing-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { marker, readMarkers } = await import('../lib/model.mjs');

const AT = new Date(Date.now() - 5 * 60_000).toISOString();
const brief = ({ more = '', criterion = 'The page loads.', fields = '' } = {}) => `## Goal\n\nSomething.\n${more}\n## Acceptance criteria\n\n- [ ] ${criterion}\n\n---\nDepends on: none\n${fields}`;
const WAITS = '\n## Before this is ready\n\nThe layout is still to be chosen.\n';
const APPROVAL = 'The owner has approved the text.';

const folder = join(dir, 'a project');
mkdirSync(folder);
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/tools.git']]) execFileSync('git', args, { cwd: folder });

let made = 0;
/** A machine of its own, and a board of its own that keeps what is written on it. */
function machine(issues = []) {
  const home = join(dir, `machine ${(made += 1)}`);
  mkdirSync(home);
  const file = join(home, 'board.json');
  const log = join(home, 'gh.log');
  const rows = [{ number: 1, title: 'Playbook', labels: ['playbook'], body: '' }, ...issues];
  writeFileSync(file, JSON.stringify({ config: {}, issues: rows.map((i) => ({ state: 'OPEN', comments: [], createdAt: AT, updatedAt: AT, ...i })), prs: [] }));
  const run = (...args) =>
    new Promise((resolve) => {
      const env = { ...process.env, CREW_HOME: home, FAKE_BOARD: file, FAKE_LOG: log, FAKE_LIVE: '1' };
      execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, ...args], { cwd: folder, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
    });
  const put = (name, text) => {
    writeFileSync(join(home, name), text);
    return join(home, name);
  };
  const board = () => JSON.parse(readFileSync(file, 'utf8')).issues;
  return { run, put, board, issue: (n) => board().find((i) => i.number === n), calls: () => logged(log) };
}

describe('filing work and handing it out', { concurrency: 4 }, () => {
  test('crew task files a task ready, and a draft when the brief says what it waits for or --draft is given', async () => {
    const m = machine();
    const file = (text, ...flags) => m.run('task', '--title', 'T', '--body-file', m.put('body.md', text), ...flags);
    const labels = (r) => m.issue(JSON.parse(r.out).issue).labels;
    const plain = await file(brief());
    assert.equal(plain.code, 0, plain.err);
    assert.equal(JSON.parse(plain.out).state, 'ready');
    assert.deepEqual(labels(plain), ['task', 'ready']);
    for (const [text, why, ...flags] of [[brief({ more: WAITS }), /says what it waits for/], [brief(), /filed as a draft/, '--draft']]) {
      const r = await file(text, ...flags);
      const said = JSON.parse(r.out);
      assert.equal(said.state, 'draft');
      assert.match(said.why.join(' '), why);
      assert.match(said.next, new RegExp(`crew ready ${said.issue}`));
      assert.deepEqual(labels(r), ['task']);
    }
    // Asked for in as many words, it is ready whatever the section says.
    assert.deepEqual(labels(await file(brief({ more: WAITS }), '--ready')), ['task', 'ready']);
    const both = await file(brief(), '--ready', '--draft');
    assert.match(both.err, /do not go together/);
  });

  test('crew task files a brief no worker can do as a draft and says why, and refuses it with --ready', async () => {
    const m = machine();
    const file = m.put('body.md', brief({ criterion: APPROVAL }));
    const r = await m.run('task', '--title', 'T', '--body-file', file);
    assert.equal(r.code, 0, r.err);
    const said = JSON.parse(r.out);
    assert.equal(said.state, 'draft');
    assert.match(said.why.join(' '), /needs approval or a signature by a person: "The owner has approved the text\."/);
    assert.match(said.next, /ask the owner first/);
    assert.deepEqual(m.issue(said.issue).labels, ['task']);
    // `crew ready` refuses it for the same reason.
    const ready = await m.run('ready', String(said.issue));
    assert.equal(ready.code, 1);
    assert.match(ready.err, /approval or a signature by a person/);
    const count = m.board().length;
    assert.equal((await m.run('task', '--title', 'T', '--body-file', file, '--ready')).code, 1);
    assert.equal(m.board().length, count);
    assert.equal(JSON.parse((await m.run('task', '--title', 'T', '--body-file', file, '--force')).out).state, 'ready');
  });

  test('crew import files by the same rules, and says for each draft why', async () => {
    const m = machine();
    const file = m.put('plan.json', JSON.stringify({ tasks: [
      { key: 'plain', title: 'A', body: brief() },
      { key: 'waits', title: 'B', body: brief({ more: WAITS }), dependsOn: ['plain'] },
      { key: 'approval', title: 'C', body: brief({ criterion: APPROVAL }), ready: true },
    ] }));
    const all = await m.run('import', file, '--draft', '--dry-run');
    assert.deepEqual(JSON.parse(all.out).created.map((c) => c.state), ['draft', 'draft', 'draft']);
    const r = await m.run('import', file);
    assert.equal(r.code, 0, r.err);
    const { created } = JSON.parse(r.out);
    assert.deepEqual(created.map((c) => [c.key, c.state, m.issue(c.issue).labels]), [['plain', 'ready', ['task', 'ready']], ['waits', 'draft', ['task']], ['approval', 'draft', ['task']]]);
    assert.match(created[1].why.join(' '), /says what it waits for/);
    assert.match(created[2].why.join(' '), /approval or a signature by a person/);
  });

  test('a group given up as often as allowed is escalated as one, and starts as one once it is made ready again', async () => {
    const gone = Array.from({ length: 3 }, () => ({ body: `Released: x ${marker('release', { at: AT, blocked: false })}`, createdAt: AT, authorAssociation: 'OWNER' }));
    const task = (number, deps, fields = '') => ({ number, title: `task ${number}`, labels: ['task', 'ready'], comments: gone, body: brief({ fields }).replace('Depends on: none', `Depends on: ${deps}`) });
    const m = machine([task(12, 'none', 'Together with: #13, #14\n'), task(13, '#12'), task(14, '#13')]);
    const next = async (kind) => {
      const r = await m.run('next');
      assert.equal(r.code, 0, r.err);
      return JSON.parse(r.out).actions.filter((a) => a.do === kind).map((a) => [a.issue, a.also]);
    };
    assert.deepEqual(await next('start'), []);
    assert.deepEqual(await next('escalate'), [[12, [13, 14]]]);
    assert.equal((await m.run('escalate', '12', '--also', '13,14', '--reason', 'x')).code, 0);
    assert.deepEqual([12, 13, 14].map((n) => m.issue(n).labels), Array(3).fill(['task', 'blocked']));
    assert.equal((await m.run('ready', '12', '13', '14')).code, 0);
    assert.deepEqual(await next('start'), [[12, [13, 14]]]);
  });

  test('the claim of a group hands out one number of each kind, and records them on the first task', async () => {
    const task = (number, fields) => ({ number, title: `task ${number}`, labels: ['task', 'ready'], body: brief({ fields }) });
    const m = machine([task(12, 'Together with: #13, #14\n'), task(13, 'Takes: migration, schema\n'), task(14, 'Takes: migration x2\n'), { number: 5, title: 'Counters', labels: ['counters'], body: '- migration: 7\n- schema: 3\n' }]);
    const r = await m.run('claim', '12', '--also', '13,14');
    assert.equal(r.code, 0, r.err);
    // One of each kind for them all, and two where a line asks for two.
    const numbers = { migration: [7, 8], schema: [3] };
    assert.deepEqual(JSON.parse(r.out).numbers, numbers);
    const runs = (n) => readMarkers(m.issue(n).comments, 'run');
    assert.deepEqual(runs(12).map((x) => [x.numbers, x.also]), [[numbers, [13, 14]]]);
    assert.deepEqual([runs(13), runs(14)], [[], []]);
    const written = m.calls().find((c) => c.args.slice(0, 3).join(' ') === 'issue edit 5').input;
    assert.match(written, /^- migration: 9\n- schema: 4$/m);
    // Its worker reads each task: the numbers show on those that ask for them too.
    const shown = await m.run('show', '13');
    assert.match(shown.out, /#13 is done together with #12.*\n.*these numbers: migration 7, 8; schema 3\./);
    // Given back and started again, it keeps them.
    assert.equal((await m.run('release', '12', '--also', '13,14', '--reason', 'x')).code, 0);
    assert.deepEqual(JSON.parse((await m.run('claim', '12', '--also', '13,14')).out).took, {});
  });
});
