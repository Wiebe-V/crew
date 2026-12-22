// A worker that can only wait gives its place back, and a check that fails everywhere starts no rework. First the
// planner, on a board recorded when it went wrong (numbers and names are made up): a new advisory for a package made
// the required check `audit` fail on every pull request and on the base branch, its fix was in review, and five
// reworks had ended with nothing to push while their tasks went on counting as running workers. Then `crew wait`, the
// real command, with a stand-in for `gh`.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-waiting-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { KIT, reworkBrief } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, fixMainKey, marker, namesCheck, parseFields } = await import('../lib/model.mjs');
const { withKey } = await import('../lib/import.mjs');
const { brokenChecks, plan } = await import('../lib/plan.mjs');

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, requiredChecks: ['audit', 'unit'], maxWorkers: 4, maxReviewers: 1, ...over });
const task = (number, state, over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5), ...over });
const results = (audit, at, unit = 'green') => [{ name: 'audit', state: audit, at: ago(at) }, { name: 'unit', state: unit, at: ago(at) }];
const pr = (number, issue, over = {}) => ({ number, issue, issues: [issue], title: `pr ${number}`, branch: `t/${issue}-x`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: results('green', 60), review: null, reviewRuns: [], verdicts: [], ...over });
const main = (audit, at = 300) => ({ sha: 'b'.repeat(40), at: ago(at), checks: results(audit, at - 5) });
const rework = (n, at = 200) => ({ role: 'rework', ref: `R${n}`, thread: `T${n}`, sha: `sha${n + 40}`, reason: 'checks', at: ago(at) });
const board = ({ issues, prs, closed = [], ...rest }) => ({
  now: NOW,
  issues,
  prs,
  deps: Object.fromEntries([...issues.map((i) => [i.number, { state: 'OPEN' }]), ...prs.map((p) => [p.number, { state: 'OPEN' }]), ...closed.map((n) => [n, { state: 'CLOSED' }])]),
  runs: {},
  releases: {},
  requests: {},
  ...rest,
});
const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue ?? ''}`);
const of = (p, kind) => p.actions.filter((a) => a.do === kind);

const WAITING = [21, 22, 23, 24, 25];
/** The recorded board: five reworks (`state` and `waits` say whether their workers gave their places back), the fix #45. */
function recorded({ gaveBack = true, fixed = false, base = main('failed') } = {}) {
  const waiting = WAITING.map((n) => task(n, gaveBack ? 'ready' : 'in-progress', { deps: gaveBack ? [45] : [] }));
  const startable = Array.from({ length: 32 }, (_, k) => task(100 + k, 'ready'));
  return board({
    // An older pull request waits for a review too, so the fix has something to go before.
    issues: [...waiting, task(30, 'in-review'), ...(fixed ? [] : [task(45, 'in-review')]), ...startable],
    prs: [...WAITING.map((n) => pr(n + 40, n, { checks: results('failed', 210) })), pr(50, 30, { checks: results('green', 400) }), ...(fixed ? [] : [pr(85, 45)])],
    runs: Object.fromEntries(WAITING.map((n) => [n, [{ role: 'worker', ref: `W${n}`, thread: `T${n}`, at: ago(900) }, rework(n)]])),
    waits: gaveBack ? Object.fromEntries(WAITING.map((n) => [n, [{ at: ago(190), on: [45], pr: n + 40, sha: `sha${n + 40}` }]])) : {},
    closed: fixed ? [45] : [],
    base,
  });
}

// ---- the planner ----------------------------------------------------------------------------------------------------

test('the recorded board: no place is held by an ended worker, no rework starts, and the fix is reviewed first', () => {
  const p = plan(recorded(), cfg());
  assert.equal(p.running.workers, 0);
  assert.deepEqual(kinds(p), ['review:45', 'start:100', 'start:101', 'start:102', 'start:103']);
  assert.match(p.notes.join('\n'), /Without a worker until what they wait for is closed.*#21 \(waits for #45\).*#25 \(waits for #45\)/);
});

test('the recorded board, once the fix is closed: each goes on as a rework of its own pull request, in its own thread', () => {
  // The fix has merged: the base branch has a new commit, whose checks may still be running or have passed.
  for (const base of [main('pending', 2), main('green', 10)]) {
    const p = plan(recorded({ fixed: true, base }), cfg());
    const reworks = of(p, 'rework');
    assert.deepEqual(reworks.map((r) => [r.issue, r.pr, r.reason, r.thread]), WAITING.map((n) => [n, n + 40, 'waited', `T${n}`]));
    assert.match(reworks[0].detail, /waited for #45, which is closed: merge main, run the checks and hand in/);
    assert.ok(!of(p, 'start').some((a) => WAITING.includes(a.issue)), 'none starts anew');
  }
});

test('a task that waits keeps its pull request and its branch: nothing closes, releases, restarts or reviews it', () => {
  for (const snap of [recorded(), recorded({ fixed: true, base: main('green', 10) })]) {
    const touching = plan(snap, cfg({ maxWorkers: 50 })).actions.filter((a) => WAITING.includes(a.issue));
    assert.ok(touching.every((a) => a.do === 'rework' && a.pr === a.issue + 40), JSON.stringify(touching));
  }
});

test('no rework starts for a check the base branch fails too, said once, whether or not its workers ever began', () => {
  const b = recorded({ gaveBack: false });
  b.issues = b.issues.map((i) => (WAITING.includes(i.number) ? { ...i, state: 'in-review' } : i));
  const p = plan(b, cfg());
  assert.deepEqual(of(p, 'rework'), []);
  assert.equal(p.actions[0].issue, 45, 'its pull request passes the check since it broke, so its review comes first');
  const said = p.notes.filter((n) => n.includes('audit'));
  assert.equal(said.length, 1);
  assert.match(said[0], /fails on main itself \(bbbbbbb\), so no rework starts for it on #61, #62, #63, #64, #65\. #45 passes it/);
  // Mended on the base branch: the pull requests that still show the old failure go back to their workers.
  const mended = plan({ ...b, base: main('green', 10) }, cfg());
  assert.deepEqual(of(mended, 'rework').map((r) => [r.issue, r.reason]), WAITING.map((n) => [n, 'checks']));
});

test('a rework that went silent on such a check frees its place instead of getting another worker', () => {
  const p = plan(recorded({ gaveBack: false }), cfg());
  assert.deepEqual(of(p, 'rework'), []);
  assert.deepEqual(of(p, 'release').map((a) => a.issue), WAITING);
  assert.match(of(p, 'release')[0].reason, /pushed nothing, and audit fails for a reason outside its pull request, which stays open/);
});

test('a failure that is the pull request\'s own still goes back to its worker, and a fix has to pass the check itself', () => {
  const b = board({
    issues: [task(1, 'in-review'), task(2, 'in-review', { fixesCheck: 'audit' })],
    prs: [pr(11, 1, { checks: results('failed', 100, 'failed') }), pr(12, 2, { checks: results('failed', 100) })],
    base: main('failed'),
  });
  const reworks = of(plan(b, cfg()), 'rework');
  assert.deepEqual(reworks.map((r) => [r.issue, r.detail]), [[2, 'Failed: audit'], [1, 'Failed: unit; not its own fault, as it fails for everyone: audit']]);
});

test('a check most open pull requests fail since the base branch last passed it is held too, for a time without a known fix', () => {
  const failing = (at, more = {}) => board({
    issues: [1, 2, 3, 4].map((n) => task(n, 'in-review')).concat(more.issues ?? []),
    prs: [...[1, 2, 3].map((n) => pr(10 + n, n, { checks: results('failed', at) })), pr(14, 4, { checks: results('green', 500) })],
    base: main('green', 300),
  });
  assert.deepEqual(of(plan(failing(60), cfg()), 'rework'), []);
  assert.match(plan(failing(60), cfg()).notes.join('\n'), /audit fails on 3 of the 4 open pull requests that ran it.*No open task is known to fix it: file one with a line `Fixes check: audit`/);
  // Past the worker time limit (120 minutes) a worker looks, unless a task is known to mend it.
  assert.equal(of(plan(failing(130), cfg()), 'rework').length, 3);
  assert.deepEqual(of(plan(failing(130, { issues: [task(9, 'ready', { fixesCheck: 'audit' })] }), cfg()), 'rework'), []);
  // Older than the base branch's newest commit: that commit may have mended it.
  assert.equal(of(plan(failing(310), cfg()), 'rework').length, 3);
});

test('while the base branch still runs the check on a newer commit, older failures wait for its result, not for ever', () => {
  const b = (base, at = 200) => board({ issues: [task(1, 'in-review')], prs: [pr(11, 1, { checks: results('failed', at) })], base });
  const running = plan(b(main('pending', 5)), cfg());
  assert.deepEqual(running.actions, []);
  assert.match(running.notes.join('\n'), /main now runs on a newer commit \(bbbbbbb\), so their reworks wait for its result there: #11/);
  // A failure from after that commit is its own, and a check that never finishes holds nothing past the time limit.
  assert.deepEqual(kinds(plan(b(main('pending', 30), 10), cfg())), ['rework:1']);
  assert.deepEqual(kinds(plan(b(main('pending', 130)), cfg())), ['rework:1']);
});

test('two pull requests that fail a check, or half of them, are not most of them', () => {
  const prs = (...states) => states.map((s, i) => pr(i + 1, i + 1, { checks: results(s, 10) }));
  const on = (...states) => brokenChecks(prs(...states), main('green'), ['audit']).get('audit')?.on;
  assert.equal(on('failed', 'failed'), undefined);
  assert.equal(on('failed', 'failed', 'failed', 'green', 'green', 'green'), undefined);
  assert.equal(on('failed', 'failed', 'failed', 'green'), 'most');
  assert.equal(brokenChecks(prs('failed', 'failed', 'failed'), null, ['audit']).size, 0);
  // Run twice on one commit (a scheduled run, say): the newest result counts.
  const twice = { ...main('green'), checks: [...results('green', 290), ...results('failed', 20)] };
  assert.equal(brokenChecks(prs('green'), twice, ['audit']).get('audit').on, 'base');
});

test('a fix nobody started yet goes before everything: priority tasks, a review for the last slot, and a stopped line', () => {
  const issues = [task(1, 'in-review'), task(2, 'in-review'), task(3, 'ready', { priority: true }), task(9, 'ready', { fixesCheck: 'audit' })];
  const b = { issues, prs: [pr(11, 1, { checks: results('failed', 100) }), pr(12, 2)], base: main('failed') };
  assert.deepEqual(kinds(plan(board(b), cfg({ maxAgents: 1 }))), ['start:9']);
  // Its area is held by a pull request that waits for it: that must not keep the two waiting for each other.
  const same = issues.map((t) => ([1, 9].includes(t.number) ? { ...t, area: ['deps'] } : t));
  assert.deepEqual(kinds(plan(board({ ...b, issues: same }), cfg({ maxAgents: 1 }))), ['start:9']);
  const line = { sha: 'c'.repeat(40), state: 'broken', at: ago(5), note: 'x', ref: null, earlier: null };
  const stopped = issues.map((t) => (t.number === 9 ? { ...t, body: withKey('', fixMainKey(line.sha)), fixesCheck: undefined } : t));
  assert.equal(of(plan(board({ ...b, issues: stopped, afterMerge: line }), cfg()), 'start')[0].issue, 9);
});

test('a task that waits for one behind another holds neither back by its area', () => {
  const issues = [task(1, 'ready', { deps: [2], area: ['api'] }), task(2, 'ready', { deps: [3], area: ['web'] }), task(3, 'ready', { area: ['api'] }), task(4, 'ready', { area: ['api'] })];
  const b = board({ issues, prs: [pr(11, 1)], runs: { 1: [rework(1)] }, waits: { 1: [{ at: ago(10), on: [2] }] } });
  assert.deepEqual(kinds(plan(b, cfg())), ['start:3']);
});

test('a wait ends with the next worker, does not count as a failed attempt, and may name a pull request', () => {
  const waits = { 1: [{ at: ago(300), on: [85] }] };
  const make = (state, runs, more = {}) => board({ issues: [task(1, state, { deps: [85] })], prs: [pr(41, 1, { checks: results('failed', 400) })], runs: { 1: runs }, waits, base: main('green', 100), closed: [85], ...more });
  assert.equal(of(plan(make('ready', [rework(1, 400)]), cfg()), 'rework')[0].reason, 'waited');
  assert.deepEqual(kinds(plan(make('in-progress', [rework(1, 400), rework(1, 30)]), cfg())), []);
  // The first rework ended in a wait, so the second going silent is the first failure: a new worker, not the owner.
  const silent = plan(make('in-progress', [rework(1, 400), rework(1, 200)]), cfg());
  assert.deepEqual(kinds(silent), ['rework:1']);
  assert.equal(silent.actions[0].fresh, true);
});

test('waiting after-merge steps get the next free place, before reworks, reviews and new tasks', () => {
  const afterMerge = { sha: 'a'.repeat(40), state: 'queued', at: ago(5), ref: null, earlier: null };
  const b = board({
    issues: [task(1, 'in-progress'), task(2, 'in-review'), task(3, 'in-review'), task(4, 'ready', { priority: true })],
    // #2 was sent back and its thread is not known, so its rework needs a place of its own.
    prs: [pr(12, 2, { review: { state: 'FAILURE', at: ago(9) }, verdicts: [{ result: 'reject', sha: 'sha12', at: ago(9) }] }), pr(13, 3)],
    runs: { 1: [{ role: 'worker', ref: 'W1', thread: 'T1', at: ago(5) }] },
    afterMerge,
  });
  const next = (maxAgents) => kinds(plan(b, cfg({ maxAgents })));
  assert.deepEqual(next(1), []);
  assert.deepEqual(next(2), ['after-merge:']);
  assert.deepEqual(next(3), ['rework:2', 'after-merge:']);
});

test('a brief names the check it fixes, also one with a comma in its name', () => {
  const { fixesCheck } = parseFields('Depends on: none\nFixes check: `audit`, test (ubuntu, 22)\n');
  assert.ok(namesCheck(fixesCheck, 'Audit') && namesCheck(fixesCheck, 'test (ubuntu, 22)'));
  assert.ok(!namesCheck(fixesCheck, 'test') && !namesCheck(fixesCheck, 'aud') && !namesCheck(undefined, 'audit') && !namesCheck(fixesCheck, ''));
  assert.equal('fixesCheck' in parseFields('Depends on: none\n'), false);
});

test('a rework that waited is told to merge the base branch and hand in, and every rework how to give its place back', () => {
  const ctx = { slug: 'acme/tools', public: false };
  const t = task(21, 'in-progress');
  const text = reworkBrief(ctx, cfg(), { issues: [t], playbook: null, runs: {} }, pr(61, 21), t, 'waited');
  assert.match(text, /merge `origin\/main` into the branch[^]*crew submit 21/);
  assert.match(text, /crew wait 21 --on <the number/);
});

// ---- crew wait ------------------------------------------------------------------------------------------------------

const put = (name, text) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
const fake = put('gh.mjs', `
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const b = JSON.parse(readFileSync(process.env.FAKE_BOARD, 'utf8'));
const input = args.includes('-') ? readFileSync(0, 'utf8') : '';
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, input }) + '\\n');
const ok = (v) => { process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0); };
const [a, c] = args;
if (a === 'repo') ok('PRIVATE');
if (a === 'pr' && c === 'list') ok(b.prs);
if (a === 'issue' && ['edit', 'comment'].includes(c)) ok('');
if (c === 'graphql' && args.join(' ').includes('query IssueView')) {
  const n = Number(args.find((x) => x.startsWith('number=')).slice(7));
  const i = b.issues[n];
  ok({ data: { repository: { issueOrPullRequest: i ? { number: n, title: 'x', state: 'OPEN', url: 'u', author: { __typename: 'User', login: 'acme' }, comments: { nodes: [] }, ...i, labels: { nodes: (i.labels ?? []).map((name) => ({ name })) } } : null } } });
}
if (c === 'graphql') ok({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'd'.repeat(40), file: { object: { text: '{}' } } } } } } });
process.stderr.write('unexpected request: ' + args.join(' '));
process.exit(1);
`);
const hook = put('preload.mjs', `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
for (const name of ['spawn', 'spawnSync']) {
  const real = cp[name];
  cp[name] = (cmd, args, opts) => (cmd === 'gh' ? real(process.execPath, [process.env.FAKE_GH, ...args], opts) : real(cmd, args, opts));
}
syncBuiltinESMExports();
`);
const GITHUB = {
  prs: [{ number: 61, headRefOid: 'f'.repeat(40), isCrossRepository: false, closingIssuesReferences: [{ number: 21 }] }],
  issues: {
    21: { labels: ['task', 'in-progress'], body: 'Do it.\n\nDepends on: #7\nArea: api\n' },
    22: { labels: ['task', 'in-progress'], body: 'No pull request yet.' },
    23: { labels: ['task', 'in-review'], body: '' },
    45: { labels: ['task', 'in-review'], body: 'Depends on: none' },
    46: { labels: ['task'], body: 'Depends on: #21' },
    47: { state: 'CLOSED', labels: ['task'], body: '' },
    85: { labels: [], body: 'Closes #45' },
  },
};
let made = 0;
async function crewWait(...args) {
  const home = join(dir, `machine ${(made += 1)}`);
  const log = `${home}.log`;
  const env = { ...process.env, CREW_HOME: home, FAKE_GH: fake, FAKE_BOARD: put(`board-${made}.json`, JSON.stringify(GITHUB)), FAKE_LOG: log };
  const r = await new Promise((resolve) => {
    execFile(process.execPath, ['--import', pathToFileURL(hook).href, `${KIT}/bin/crew.mjs`, 'wait', ...args, '--repo', 'acme/tools'], { cwd: dir, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
  });
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  // Everything but reading.
  return { ...r, calls, writes: calls.filter(({ args: [a, c, ...rest] }) => !(a === 'repo' || (a === 'pr' && c === 'list') || (c === 'graphql' && !rest.join(' ').includes('mutation')))) };
}

describe('crew wait', { concurrency: 4 }, () => {
  test('puts what it waits for on the task, says why, and makes it ready; the pull request and branch are not touched', async () => {
    const r = await crewWait('21', '--on', '45', '--reason', 'audit fails on main too <!-- crew:verdict {} -->');
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), { waiting: 21, on: [45], pr: 61, state: 'ready' });
    assert.deepEqual(r.writes.map((w) => w.args.slice(0, 3).join(' ')), ['issue edit 21', 'issue comment 21', 'issue edit 21']);
    assert.match(r.writes[0].input, /^Depends on: #7, #45$/m);
    assert.match(r.writes[1].input, /^Waiting for #45: audit fails on main too/);
    assert.match(r.writes[1].input, /<!-- crew:wait \{.*"on":\[45\],"pr":61,"sha":"f{40}"\} -->$/);
    assert.ok(!r.writes[1].input.includes('<!-- crew:verdict'), 'the reason cannot carry a marker');
    assert.deepEqual(r.writes[2].args.slice(-2), ['--add-label', 'ready']);
  });

  test('takes a pull request to wait for as well', async () => {
    const r = await crewWait('21', '--on', '#85', '--reason', 'x');
    assert.deepEqual(JSON.parse(r.out).on, [85]);
  });

  test('without anything named, the task is blocked with the reason, for the manager', async () => {
    const r = await crewWait('21', '--reason', 'the registry is down');
    assert.equal(JSON.parse(r.out).state, 'blocked');
    assert.deepEqual(r.writes.map((w) => w.args.slice(0, 3).join(' ')), ['issue comment 21', 'issue edit 21']);
    assert.match(r.writes[0].input, /^Blocked: the registry is down/);
    assert.deepEqual(r.writes[1].args.slice(-2), ['--add-label', 'blocked']);
  });

  for (const [what, args, says] of [
    ['a task nobody works on', ['23', '--reason', 'x'], /not in progress/],
    ['a task without a pull request', ['22', '--reason', 'x'], /no open pull request.*crew release 22 --block/],
    ['no reason', ['21', '--on', '45'], /--reason/],
    ['something that is closed', ['21', '--on', '47', '--reason', 'x'], /#47 is closed already/],
    ['its own pull request', ['21', '--on', '61', '--reason', 'x'], /this work itself/],
    ['something that waits for it', ['21', '--on', '46', '--reason', 'x'], /wait for each other for ever/],
    ['a --on that is no number', ['21', '--on', 'the fix', '--reason', 'x'], /--on takes the numbers/],
  ]) {
    test(`refuses ${what}, and writes nothing`, async () => {
      const r = await crewWait(...args);
      assert.equal(r.code, 1);
      assert.match(r.err, says);
      assert.deepEqual(r.writes, []);
    });
  }
});
