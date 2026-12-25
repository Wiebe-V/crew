// `crew next`, `crew resume` and `crew watch` against a made-up GitHub (testing/fake-github.mjs): what the sign of life
// writes, whose is believed, and that the owner hears it once. Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-watch-cli-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');

const { CLOCK } = await import('../testing/clock.mjs');
const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { readSigns, signBody } = await import('../lib/model.mjs');

// Every command runs at this time, however long the ones before it took.
const NOW = Date.now();
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const user = (login) => ({ __typename: 'User', login });
const bot = (login) => ({ __typename: 'Bot', login });
const issue = (number, labels, over = {}) => ({ number, title: `Issue ${number}`, createdAt: ago(3000), updatedAt: ago(50), labels, body: '## Goal\n\nSmall.\n', comments: [], ...over });
const ready = (over = {}) => issue(12, ['task', 'ready'], { readyAt: ago(90), ...over });
const signIssue = (minutes, over = {}, sign = {}) => issue(90, ['sign-of-life'], { updatedAt: ago(minutes), body: signBody({ at: ago(minutes), back: true, held: [], ...sign }), ...over });
const told = (number, minutes, over = {}) => issue(number, ['standing-still'], { createdAt: ago(minutes), author: bot('github-actions'), ...over });
const board = (...issues) => ({ config: { managerRounds: false }, issues, prs: [] });

const folder = join(dir, 'a project');
mkdirSync(folder);
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/tools.git']]) execFileSync('git', args, { cwd: folder });

let machines = 0;
/** Runs one command on board `b`, on a machine of its own unless `on` names one. Returns what it printed and wrote. */
async function run(b, args, { defaults = null, on = null } = {}) {
  const home = on ?? join(dir, `machine ${(machines += 1)}`);
  mkdirSync(home, { recursive: true });
  if (defaults) writeFileSync(join(home, 'defaults.json'), JSON.stringify(defaults));
  writeFileSync(join(home, 'board.json'), JSON.stringify(b));
  const log = join(home, `gh ${Math.random()}.log`);
  const env = { ...process.env, CREW_HOME: home, FAKE_BOARD: join(home, 'board.json'), FAKE_LOG: log, FAKE_NOW: String(NOW) };
  const r = await new Promise((resolve) => {
    execFile(process.execPath, ['--import', PRELOAD, '--import', CLOCK, `${KIT}/bin/crew.mjs`, ...args], { cwd: folder, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
  });
  const writes = logged(log).filter((c) => c.args.includes('-X')).map(({ args: a, input }) => ({ to: a.slice(2, 4).join(' ').replace('repos/acme/tools/', ''), ...(input ? { body: JSON.parse(input) } : {}) }));
  return { ...r, home, writes, json: () => (assert.equal(r.code, 0, r.err), JSON.parse(r.out)) };
}
const signIn = (text) => readSigns([{ number: 1, body: text, updatedAt: ago(0) }])[0];

describe('the sign of life and the watcher, end to end', { concurrency: 4 }, () => {
  test('crew next overwrites its one sign of life, and makes the issue for it the first time', async () => {
    const [first, later] = await Promise.all([run(board(ready()), ['next']), run(board(ready(), signIssue(200)), ['next'])]);
    assert.equal(first.json().signOfLife.issue, 99);
    assert.deepEqual(first.writes.map((w) => w.to), ['POST issues']);
    assert.deepEqual(first.writes[0].body.labels, ['sign-of-life']);
    assert.equal(later.json().signOfLife.issue, 90);
    assert.deepEqual(later.writes.map((w) => w.to), ['PATCH issues/90']);
    const sign = signIn(later.writes[0].body.body);
    assert.deepEqual([sign.back, sign.held], [true, []]);
    assert.ok(Math.abs(Date.parse(sign.at) - NOW) < 60_000);
  });

  test('crew next writes nothing when nothing is ready and nothing runs', async () => {
    const r = await run(board(issue(13, ['task']), signIssue(200)), ['next']);
    assert.equal(r.json().signOfLife, undefined);
    assert.deepEqual(r.writes, []);
  });

  test('a sign of life that cannot be left is a note, and the plan is printed all the same', async () => {
    const r = await run({ ...board(ready(), signIssue(200)), refusals: [{ match: '-X PATCH', stderr: 'gh: Server Error (HTTP 502)' }] }, ['next']);
    assert.deepEqual(r.json().actions.map((a) => a.do), ['start']);
    assert.match(r.json().notes.join('\n'), /sign of life could not be left on the board: gh: Server Error/);
  });

  test('a pause is on the sign without its reason, and crew resume takes it off', async () => {
    const paused = await run(board(ready(), signIssue(200)), ['pause', '--reason', 'the attic box moves']);
    assert.equal(paused.code, 0, paused.err);
    const tick = await run(board(ready(), signIssue(200)), ['next'], { on: paused.home });
    const text = tick.writes[0].body.body;
    assert.deepEqual([signIn(text).back, signIn(text).held], [false, ['paused']]);
    assert.doesNotMatch(text, /attic/);
    const resumed = await run(board(ready(), signIssue(3, { body: text })), ['resume'], { on: paused.home });
    assert.equal(resumed.json().paused, null);
    assert.deepEqual(resumed.writes.map((w) => w.to), ['PATCH issues/90']);
    assert.deepEqual(signIn(resumed.writes[0].body.body).held, []);
    // Nothing to take off the second time.
    assert.deepEqual((await run(board(ready(), signIssue(3)), ['resume'], { on: paused.home })).writes, []);
  });

  test('a comment or an issue by someone without write access that looks like a sign of life is ignored', async () => {
    const fake = signBody({ at: ago(1), back: true, held: ['paused'] });
    const comment = { body: fake, createdAt: ago(1), authorAssociation: 'NONE', author: user('stranger') };
    const theirs = issue(91, ['sign-of-life'], { author: user('stranger'), updatedAt: ago(1), body: fake });
    const r = (await run(board(ready({ comments: [comment] }), signIssue(200, { comments: [comment] }), theirs), ['watch'])).json();
    assert.equal(r.standsStill, true);
    assert.equal(r.signOfLife.issue, 90);
    // Nor is theirs the one crew next writes over.
    assert.deepEqual((await run(board(ready(), theirs), ['next'])).writes.map((w) => w.to), ['POST issues']);
    // The same text by the project itself is believed.
    assert.equal((await run(board(ready(), signIssue(1, { body: fake })), ['watch'])).json().standsStill, false);
  });

  test("a sign by crew's own App counts where the machine knows the App, and is an error where it does not", async () => {
    const b = board(ready(), signIssue(5, { author: bot('acme-crew') }));
    const defaults = { machine: { app: { slug: 'acme-crew', projects: { 'acme/tools': {} } } } };
    // Also where the project has another App by now, and names this one as a former one.
    const moved = { machine: { app: { slug: 'acme-second', projects: { 'acme/tools': { former: ['acme-crew'] } } } } };
    const [knows, knew, not] = await Promise.all([run(b, ['watch'], { defaults }), run(b, ['watch'], { defaults: moved }), run(b, ['watch', '--tell'])]);
    assert.equal(knows.json().standsStill, false);
    assert.equal(knew.json().standsStill, false);
    assert.equal(not.code, 1);
    assert.match(not.err, /written by the GitHub App "acme-crew"/);
    assert.deepEqual(not.writes, []);
  });

  test('the owner is told once, not at the next run, and again after work moved and stopped anew', async () => {
    const watch = (...more) => run(board(ready({ readyAt: ago(1000) }), signIssue(1000), ...more), ['watch', '--tell']);
    const done = (minutes) => issue(5, ['task'], { state: 'CLOSED', closedAt: ago(minutes), updatedAt: ago(minutes) });
    const [first, next, moved, anew] = await Promise.all([watch(done(900)), watch(done(900), told(70, 30)), watch(done(20), told(70, 30)), watch(done(80), told(70, 800, { state: 'CLOSED' }))]);
    assert.equal(first.json().told, 99);
    assert.deepEqual(first.writes.map((w) => w.to), ['POST issues']);
    assert.match(first.writes[0].body.body, /^@acme .*\n\n- #12 Issue 12 \(ready since /);
    assert.deepEqual(first.writes[0].body.labels, ['standing-still']);
    assert.equal(next.json().standsStill, true);
    assert.deepEqual(next.writes, []);
    assert.deepEqual(moved.json().closed, [70]);
    assert.deepEqual(moved.writes, [{ to: 'PATCH issues/70', body: { state: 'closed', state_reason: 'completed' } }]);
    assert.equal(anew.json().told, 99);
  });

  test('without --tell it says what it would do and writes nothing', async () => {
    const r = await run(board(ready()), ['watch']);
    assert.equal(r.json().wouldTell, true);
    assert.deepEqual(r.writes, []);
    assert.equal((await run(board(ready()), ['watch', '--minutes', '120'])).json().standsStill, false);
  });

  test('a task is ready since its label, or since the last thing it waited for closed', async () => {
    const closed = (minutes) => issue(8, ['decision'], { state: 'CLOSED', closedAt: ago(minutes), updatedAt: ago(minutes) });
    const waits = ready({ readyAt: ago(1000), body: 'Depends on: #8\n' });
    const [lately, long] = await Promise.all([run(board(waits, closed(20)), ['watch']), run(board(waits, closed(100)), ['watch'])]);
    assert.equal(lately.json().standsStill, false);
    assert.equal(long.json().standsStill, true);
    assert.ok(Math.abs(Date.parse(long.json().waiting[0].since) - Date.parse(ago(100))) < 60_000);
  });

  test('an organisation is not notified by GitHub, so someone must be named', async () => {
    const b = { ...board(ready()), ownerType: 'Organization' };
    const [nobody, named] = await Promise.all([run(b, ['watch', '--tell']), run(b, ['watch', '--tell', 'ann,@bob'])]);
    assert.equal(nobody.code, 1);
    assert.match(nobody.err, /belongs to an organisation/);
    assert.match(named.writes[0].body.body, /^@ann @bob /);
    assert.equal((await run(b, ['watch', '--tell', 'a b'])).code, 1);
  });

  test('crew template watch fills the workflow in, with the App of the project', async () => {
    const defaults = { machine: { app: { slug: 'acme-crew', projects: { 'acme/tools': {} } } } };
    // Of several, only this project's, with the ones it had before.
    const mine = { slug: 'acme-second', projects: { 'acme/tools': { former: ['acme-crew'] } } };
    const several = { machine: { app: [{ slug: 'acme-crew', projects: { 'acme/shop': {} } }, mine] } };
    const [plain, app, moved] = await Promise.all([run(board(), ['template', 'watch']), run(board(), ['template', 'watch'], { defaults }), run(board(), ['template', 'watch'], { defaults: several })]);
    assert.equal(plain.code, 0, plain.err);
    assert.match(plain.out, /^ +ref: [0-9a-f]{40} #/m);
    assert.match(plain.out, /CREW_DEFAULTS: '\{\}'/);
    assert.ok(app.out.includes(`CREW_DEFAULTS: '${JSON.stringify(defaults)}'`));
    assert.ok(moved.out.includes(`CREW_DEFAULTS: '${JSON.stringify({ machine: { app: mine } })}'`));
    for (const r of [plain, app, moved]) assert.doesNotMatch(r.out, /__[A-Z_]+__/);
  });
});
