// GitHub's limits: what crew does when it is refused for one. The refusals are recorded in GitHub's own words, as `gh`
// prints them.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-limits-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');

const { CLOCK } = await import('../testing/clock.mjs');
const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { LimitError, limitGate, limitSaid, limitsLeft, limitText } = await import('../lib/limits.mjs');
const { CrewError, MAX_AT_ONCE, limiter, setLimitGate, sh, shAsync } = await import('../lib/sh.mjs');
const { planRefused } = await import('../lib/plan.mjs');
const briefs = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG } = await import('../lib/model.mjs');

const NOW = Date.parse('2026-06-01T12:00:00Z');
const RESET = '2026-06-01T12:23:00Z';
const epoch = (iso) => Math.floor(Date.parse(iso) / 1000);
const headers = (resource, left, reset) => `HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Remaining: ${left}\r\nX-Ratelimit-Reset: ${epoch(reset)}\r\nX-Ratelimit-Resource: ${resource}\r\n\r\n`;

const HOURLY_GRAPHQL = { status: 1, stdout: '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit already exceeded for user ID 1."}]}', stderr: 'gh: API rate limit already exceeded for user ID 1.\n' };
const HOURLY_REST = { status: 1, stdout: headers('core', 0, RESET).replace('200 OK', '403 Forbidden'), stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)\n' };
const SECONDARY = { status: 1, stdout: '', stderr: 'gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)\n' };
const GRAPHQL_SAYS = { status: 0, stdout: headers('graphql', 0, RESET) + JSON.stringify({ data: { rateLimit: { limit: 5000, remaining: 0, resetAt: RESET } } }), stderr: '' };
// What `gh api rate_limit` said in that same minute.
const RATE_LIMIT_SAYS = { status: 0, stdout: JSON.stringify({ resources: { graphql: { limit: 5000, remaining: 2321, reset: epoch('2026-06-01T12:55:00Z') } } }), stderr: '' };

/** A gate with its record in memory, a clock, and a stand-in for `gh` that gives `reply(args)`. */
function machine(reply) {
  const m = { at: NOW, kept: {}, calls: [] };
  m.gate = limitGate({ read: () => m.kept, save: (x) => (m.kept = x), now: () => m.at });
  m.run = (cmd, args) => {
    m.calls.push(args.join(' '));
    return args.includes('rate_limit') ? RATE_LIMIT_SAYS : args.join(' ').includes('query RateLimit') ? GRAPHQL_SAYS : reply(args);
  };
  m.sync = (args, more = {}) => sh('gh', args, { run: m.run, sleep: () => {}, ...more });
  m.async = (args, more = {}) => shAsync('gh', args, { run: async (...a) => m.run(...a), sleep: async () => {}, limit: limiter(MAX_AT_ONCE), ...more });
  return m;
}
/** Runs `fn` with the gate installed, as bin/crew.mjs installs it. */
async function gated(m, fn) {
  setLimitGate(m.gate);
  try {
    return await fn();
  } finally {
    setLimitGate(null);
  }
}
const caught = async (fn) => {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  return assert.fail('it was not refused');
};
const QUERY = ['api', 'graphql', '-f', 'query=query X { viewer { login } }'];
const REST = ['api', '-i', 'repos/acme/tools/issues'];

test('two Apps on one account have limits of their own, apart from each other and from the login', () => {
  const { gate, kept } = machine(() => HOURLY_REST);
  gate.settle({ limit: 'core', headers: {} }, null, REST, 'acme-crew');
  assert.equal(Object.keys(kept).length, 0, 'saved anew, not changed in place');
  assert.throws(() => gate.check(REST, 'acme-crew'), LimitError);
  gate.check(REST, 'acme-second');
  gate.check(REST);
});

test('the hourly limit: the reset is taken from GraphQL\'s own field, never from rate_limit, and nothing is asked before it', async () => {
  for (const how of ['sync', 'async']) {
    const m = machine(() => HOURLY_GRAPHQL);
    await gated(m, async () => {
      // Also a call whose caller reads failures by itself.
      const e = await caught(() => m[how](QUERY, { allowFail: true }));
      assert.ok(e instanceof LimitError && e instanceof CrewError);
      assert.deepEqual([e.limit, new Date(e.until).toISOString()], ['graphql', '2026-06-01T12:23:00.000Z']);
      assert.equal(e.message, "GitHub's hourly limit for GraphQL is used up. It resets at 2026-06-01 12:23 UTC, in 23 minutes. crew asks nothing of it before then: wait, then run the same command again.");
      assert.equal(m.calls.length, 2, 'the call, and the one question when it resets');
      assert.equal(m.calls.some((c) => c.includes('rate_limit')), false);
      // Any command after it, gh's own ones too, until the reset.
      for (const args of [QUERY, ['pr', 'list'], ['issue', 'create', '--title', 'x']]) assert.ok((await caught(() => m[how](args))) instanceof LimitError);
      m.at = Date.parse(RESET) - 1000;
      assert.match((await caught(() => m[how](QUERY))).message, /in 1 minute\./);
      assert.equal(m.calls.length, 2, 'no retry before the reset');
      m.at = Date.parse(RESET);
      await caught(() => m[how](QUERY));
      assert.equal(m.calls.length, 4, 'asked again after it');
    });
  }
});

test('REST has a limit of its own: its reset is in the refusal\'s own headers, and GraphQL goes on', async () => {
  const m = machine((args) => (args.includes('graphql') ? { status: 0, stdout: '{"data":{}}', stderr: '' } : HOURLY_REST));
  await gated(m, async () => {
    const e = await caught(() => m.sync(REST));
    assert.deepEqual([e.limit, e.until], ['core', Date.parse(RESET)]);
    assert.equal(m.calls.length, 1, 'no question needed');
    assert.equal(m.sync(QUERY).code, 0);
    assert.match((await caught(() => m.async(REST))).message, /^GitHub's hourly limit for REST requests is used up\. It resets at 2026-06-01 12:23 UTC/);
    assert.equal(m.calls.length, 2);
  });
});

test('the secondary limit holds every call back, asks nothing, and waits longer each time it comes back', async () => {
  const m = machine(() => SECONDARY);
  await gated(m, async () => {
    const waits = [];
    for (let i = 0; i < 3; i += 1) {
      const e = await caught(() => m.sync(QUERY));
      assert.equal(e.limit, 'secondary');
      waits.push((e.until - m.at) / 60_000);
      const asked = m.calls.length;
      for (const args of [QUERY, REST]) assert.match((await caught(() => m.sync(args))).message, /secondary limit/);
      assert.equal(m.calls.length, asked, 'nothing asked meanwhile');
      m.at = e.until;
    }
    assert.deepEqual(waits, [1, 2, 4]);
    assert.equal(m.calls.length, 3);
  });
  // When GitHub names the time, that is the time.
  const said = machine(() => ({ ...SECONDARY, stdout: 'HTTP/2.0 403 Forbidden\r\nRetry-After: 300\r\n\r\n{}' }));
  await gated(said, async () => assert.equal((await caught(() => said.sync(REST))).until, NOW + 300_000));
});

test('of reads made side by side, those still in the queue are not sent once one is refused, and never more than four run', async () => {
  let active = 0;
  let most = 0;
  const m = machine(() => HOURLY_GRAPHQL);
  const run = async (...a) => {
    active += 1;
    most = Math.max(most, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return m.run(...a);
  };
  const limit = limiter(MAX_AT_ONCE);
  await gated(m, async () => {
    const all = await Promise.allSettled(Array.from({ length: 20 }, () => shAsync('gh', QUERY, { run, sleep: async () => {}, limit })));
    assert.ok(all.every((r) => r.reason instanceof LimitError));
  });
  assert.equal(MAX_AT_ONCE, 4);
  assert.ok(most <= 4, `${most} at once`);
  assert.equal(m.calls.filter((c) => !c.includes('RateLimit')).length, 4);
  assert.equal(m.calls.length, 5, 'and one question, for all four, when it resets');
});

test('when GitHub does not say when it resets, the message says so and names when to try again', async () => {
  const m = machine(() => HOURLY_GRAPHQL);
  m.run = (cmd, args) => (m.calls.push(args.join(' ')), HOURLY_GRAPHQL);
  await gated(m, async () => assert.match((await caught(() => m.sync(QUERY))).message, /GitHub did not say when it resets; try again at 2026-06-01 12:10 UTC, in 10 minutes/));
});

test('another failure is not taken for a limit, whatever an issue says', async () => {
  const m = machine(() => ({ status: 1, stdout: '{"message":"API rate limit exceeded"}', stderr: 'gh: Not Found (HTTP 404)' }));
  await gated(m, async () => {
    assert.equal((await caught(() => m.sync(REST))) instanceof LimitError, false);
    assert.deepEqual(m.kept, {});
  });
});

test('a time cut short would send an agent back too early, so it is rounded up', () => {
  assert.match(limitText({ limit: 'core', until: NOW + 61_000 }, NOW), /12:02 UTC, in 2 minutes/);
});

test('a crew command that ended on a limit is known as such to the program that ran it, with the time it resets', () => {
  const read = () => ({ login: { core: { until: NOW + 5 * 60_000 }, graphql: { until: NOW + 60_000 } } });
  const e = limitSaid(`crew: ${limitText({ limit: 'core', until: NOW + 5 * 60_000 }, NOW)}`, { read, now: NOW });
  assert.ok(e instanceof LimitError);
  assert.deepEqual([e.limit, e.until], ['core', NOW + 5 * 60_000]);
  assert.equal(limitSaid('#12 is already in progress.', { read, now: NOW }), null);
});

test('what is left of both limits comes from the answers that can be trusted', () => {
  const m = machine(() => ({ status: 0, stdout: `${headers('core', 4360, RESET)}{"login":"acme"}`, stderr: '' }));
  const ask = (args) => ({ out: m.run('gh', args).stdout });
  // rate_limit says 2321 points are left; the field says none, and is right.
  assert.deepEqual(limitsLeft(ask), [
    { limit: 'graphql', size: 5000, left: 0, resetAt: Date.parse(RESET) },
    { limit: 'core', size: 5000, left: 4360, resetAt: Date.parse(RESET) },
  ]);
  assert.equal(m.calls.some((c) => c.includes('rate_limit')), false);
});

test('a refused tick is a plan with one action: come back right after the reset', () => {
  const p = planRefused({ repo: 'acme/tools', limit: 'graphql', until: Date.parse(RESET), why: 'Used up.' });
  assert.deepEqual(p.actions, [{ do: 'come-back', at: '2026-06-01T12:23:30.000Z', limit: 'graphql', key: 'crew-back:acme/tools:2026-06-01T12:23:30.000Z', why: 'Used up.' }]);
  assert.equal(p.heartbeat, 'run');
  const engine = readFileSync(`${briefs.KIT}/roles/engine.md`, 'utf8');
  assert.match(engine, /### `come-back`/);
  assert.match(engine, /schedule: \{ type: "once", runAt: <at> \}/);
});

test('every brief says to go on without GitHub, then wait, and never to end as blocked for a limit', () => {
  const ctx = { slug: 'acme/tools', public: false };
  const snap = { playbook: null, runs: {}, counters: null };
  const task = { number: 7, title: 'x' };
  const pr = { number: 40, sha: 'f'.repeat(40), verdicts: [] };
  const report = { result: 'done', at: RESET };
  for (const text of [
    briefs.workerBrief(ctx, DEFAULT_CONFIG, snap, task),
    briefs.reviewerBrief(ctx, DEFAULT_CONFIG, snap, pr, task),
    briefs.reworkBrief(ctx, DEFAULT_CONFIG, snap, pr, task, 'review'),
    briefs.jobBrief(ctx, DEFAULT_CONFIG, snap, task),
    briefs.jobReviewerBrief(ctx, DEFAULT_CONFIG, snap, task, report, 1),
  ]) {
    assert.match(text, /First go on with everything that needs no GitHub/);
    assert.match(text, /wait until the time the message names/);
    assert.match(text, /Never end as blocked, failed or unfinished because of a limit\./);
  }
});

// ---- the commands, end to end --------------------------------------------------------------------------------------

const folder = join(dir, 'a project');
mkdirSync(folder);
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/tools.git']]) execFileSync('git', args, { cwd: folder });
const AT = new Date(NOW - 5 * 60_000).toISOString();
const soon = new Date(NOW + 12 * 60_000).toISOString();
const task = { number: 12, title: 'Add the field', labels: ['task', 'ready'], body: '## Goal\n\nSomething.\n', comments: [], createdAt: AT, updatedAt: AT };

let machines = 0;
/** The real command on a machine of its own, on a board whose `refusals` make calls fail. Each is run a second after the one before it, however long they take. */
function crewOn(refusals) {
  const home = join(dir, `machine ${(machines += 1)}`);
  mkdirSync(home);
  const board = join(home, 'board.json');
  const log = join(home, 'gh.log');
  writeFileSync(board, JSON.stringify({ config: {}, issues: [task], prs: [], rateLimit: { limit: 5000, remaining: 0, resetAt: soon }, refusals }));
  let clock = NOW;
  const crew = (...args) =>
    new Promise((resolve) => {
      execFile(process.execPath, ['--import', PRELOAD, '--import', CLOCK, `${briefs.KIT}/bin/crew.mjs`, ...args], { cwd: folder, encoding: 'utf8', env: { ...process.env, CREW_HOME: home, FAKE_BOARD: board, FAKE_LOG: log, FAKE_NOW: String((clock += 1000)) }, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out: out.trimEnd(), err: err.trim() }));
    });
  return { crew, calls: () => logged(log).length };
}
const GRAPHQL_UP = [{ match: 'graphql', except: 'query RateLimit', stderr: HOURLY_GRAPHQL.stderr }];

describe('the commands, end to end', { concurrency: 3 }, () => {
  test('crew next gives the engine one action, a second one asks GitHub nothing of it, and one task can still be read', async () => {
    const { crew, calls } = crewOn(GRAPHQL_UP);
    const first = await crew('next');
    assert.equal(first.code, 0, first.err);
    const p = JSON.parse(first.out);
    assert.deepEqual(p.actions.map((a) => [a.do, a.at]), [['come-back', new Date(Date.parse(soon) + 30_000).toISOString()]]);
    assert.ok(p.tickPrompt && p.command && p.engine);
    const asked = calls();
    const again = JSON.parse((await crew('next')).out);
    assert.deepEqual(again.actions[0].key, p.actions[0].key);
    assert.ok(calls() - asked < asked);
    // Another agent's command that needs GraphQL: one line, with the time.
    const merge = await crew('brief', 'reviewer', '40');
    assert.equal(merge.code, 1);
    assert.match(merge.err, /^crew: GitHub's hourly limit for GraphQL is used up\. It resets at [\d-]+ [\d:]+ UTC, in 12 minutes\. [^\n]*$/);
  });

  test('the secondary limit ends a tick the same way', async () => {
    const { crew, calls } = crewOn([{ match: 'issues?', stderr: SECONDARY.stderr }]);
    const p = JSON.parse((await crew('next')).out);
    assert.deepEqual(p.actions.map((a) => [a.do, a.limit]), [['come-back', 'secondary']]);
    const asked = calls();
    assert.equal(JSON.parse((await crew('next')).out).actions[0].do, 'come-back');
    assert.equal(calls(), asked, 'nothing is asked at all');
  });

  test('crew overview shows what is left of both limits and when they reset', async () => {
    const { crew } = crewOn([]);
    const text = (await crew('overview')).out;
    assert.match(text, /GitHub's hourly limits for this login\n {2}GraphQL: used up, resets at [\d-]+ [\d:]+ UTC\n {2}REST: 4500 of 5000 left, resets at 2030-01-01 00:00 UTC/);
    const data = JSON.parse((await crew('overview', '--json')).out);
    assert.deepEqual(data.limits.map((l) => l.of), ['login']);
    assert.deepEqual(data.limits[0].limits.map((l) => [l.limit, l.left, l.resetAt]), [['graphql', 0, soon], ['core', 4500, '2030-01-01T00:00:00.000Z']]);
  });
});
