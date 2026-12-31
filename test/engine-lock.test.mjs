// Which of two machines holds the engine of a project: the rules (`lockMove` in lib/plan.mjs), and the lock on a GitHub that
// refuses what the real one refused when it was tried (`gitWrite` in testing/fake-github.mjs). The machines are two ids in
// one process, each with a clock of its own; nothing leaves the test.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-lock-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
process.env.CREW_HOME = join(dir, 'home');

const { answer, gitWrite } = await import('../testing/fake-github.mjs');
const { actsForEngine, endSharing, holdEngine, holderOf, keepHeld, lockReport, lockText, mustHold, readLock, runsElsewhere, startedUnder } = await import('../lib/engine-lock.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { LOCK_LOOK_MINUTES, LOCK_MINUTES, LOCK_SPARE_MINUTES, LOCK_STOP_MINUTES, heldElsewhere, lockMinutes, lockMove, placeOf, planNotHeld, sharesEngine, takenOver } = await import('../lib/plan.mjs');
const { carryOutTick, whileHeld } = await import('../lib/run.mjs');
const { CrewError } = await import('../lib/sh.mjs');
const { engineId, writeState } = await import('../lib/state.mjs');
const { keepHolding } = await import('../lib/stay.mjs');

const MINUTE = 60_000;
const T0 = Date.parse('2027-01-10T08:00:00Z');
const USUAL = { id: 'aaaa', place: 'usual', afterMerge: false };
const STAND_IN = { id: 'bbbb', place: 'stand-in', afterMerge: false };

let boards = 0;
/** A GitHub with a clock (`b.now`). `machine()` is a way to it that can be cut off, with the calls that went over it. */
function github() {
  const b = { issues: [], prs: [], now: T0 };
  // A repository of its own for each, so that nothing kept of one is taken for another's.
  const slug = `acme/tools-${(boards += 1)}`;
  const machine = () => {
    const m = { off: false, calls: [], before: async () => {} };
    m.run = async (args, { input = '', allowFail = false } = {}) => {
      m.calls.push({ args, input });
      if (m.off) {
        if (allowFail) return { code: 1, out: '', err: 'error connecting to api.example.test' };
        throw new CrewError('error connecting to api.example.test');
      }
      await m.before(args);
      const made = gitWrite(b, args, input);
      if (made?.refused) return { code: 1, out: JSON.stringify({ errors: [{ message: made.refused }] }), err: made.refused };
      if (made) return { code: 0, out: JSON.stringify(made), err: '' };
      const r = answer(b, args, input);
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    return m;
  };
  return { b, slug, machine, pass: (minutes) => (b.now += minutes * MINUTE) };
}
const clockOf = (b, offset = 0) => () => b.now + offset;
const hold = (g, m, me, more = {}) => holdEngine(g.slug, me, { run: m.run, clock: clockOf(g.b), ...more });

// ---- the rules -----------------------------------------------------------------------------------------------------

describe('what a machine does about the lock', () => {
  const at = (minutes) => new Date(T0 + minutes * MINUTE).toISOString();
  const held = (by, over = {}) => ({ state: 'held', id: by.id, kind: by.place, since: at(-60), renewed: at(0), minutes: LOCK_MINUTES, wanted: null, afterMerge: false, ...over });
  const move = (lock, me, minutes = 0, more = {}) => lockMove({ lock, me, now: T0 + minutes * MINUTE, minutes: LOCK_MINUTES, ...more });

  test('the usual machine takes one nobody holds, and renews its own after a third of the time', () => {
    for (const lock of [null, { state: 'off', renewed: at(0) }, { state: 'free', renewed: at(0) }]) assert.deepEqual([move(lock, USUAL).do, move(lock, USUAL).holds], ['take', true]);
    assert.deepEqual([0, 4, 5, 14, 40].map((m) => move(held(USUAL), USUAL, m).do), ['keep', 'keep', 'renew', 'renew', 'renew']);
  });

  test('the stand-in takes over only once the time of the other is over and the spare after it, and never from nobody', () => {
    const end = LOCK_MINUTES + LOCK_SPARE_MINUTES;
    assert.deepEqual([0, LOCK_MINUTES, end - 0.1, end].map((m) => move(held(USUAL), STAND_IN, m).do), ['wait', 'wait', 'wait', 'take']);
    // The usual machine may be running it without a lock: it was never set to share it.
    assert.deepEqual([move(null, STAND_IN, 9999).do, move({ state: 'off', renewed: at(0) }, STAND_IN, 9999).do], ['wait', 'wait']);
    assert.match(move(null, STAND_IN).why, /crew engine --place usual/);
    // One that was given back is the usual machine's to take, for as long as a lock lasts.
    assert.deepEqual([0, end - 0.1, end].map((m) => move({ state: 'free', renewed: at(0) }, STAND_IN, m).do), ['wait', 'wait', 'take']);
  });

  test('the usual machine asks once, and the stand-in gives it back between two looks', () => {
    assert.deepEqual([move(held(STAND_IN), USUAL).do, move(held(STAND_IN, { wanted: at(0) }), USUAL).do], ['ask', 'wait']);
    const wanted = held(STAND_IN, { wanted: at(1) });
    assert.deepEqual([move(wanted, STAND_IN, 1).do, move(wanted, STAND_IN, 1).holds], ['give-back', false]);
    // In the middle of a tick it keeps it, and renews when that is due.
    assert.deepEqual([move(wanted, STAND_IN, 1, { busy: true }).do, move(wanted, STAND_IN, 6, { busy: true }).do], ['keep', 'renew']);
    // Two machines set as the usual one do not take it from each other.
    assert.equal(move(held({ ...USUAL, id: 'cccc' }), USUAL).do, 'wait');
  });

  test('an engine thread holds it for three heartbeats, and comes back by a wake of its own while another holds it', () => {
    assert.deepEqual([lockMinutes({ runBy: 'program' }), lockMinutes({ runBy: 'thread' }), lockMinutes({ runBy: 'thread', heartbeatMinutes: 60 })], [15, 90, 180]);
    const now = T0 + 90_000;
    const back = (lock, doing, place = 'usual') => planNotHeld({ repo: 'acme/tools', held: { do: doing, why: 'W', lock, now: T0 }, place, now });
    const [asked] = back(held(STAND_IN), 'ask').actions;
    assert.deepEqual([asked.do, Date.parse(asked.at) - now], ['come-back', 2 * MINUTE]);
    // By the clock here, which is not GitHub's.
    assert.equal(Date.parse(back(held(STAND_IN), 'wait').actions[0].at) - now, (LOCK_MINUTES + LOCK_SPARE_MINUTES) * MINUTE);
    assert.deepEqual(back(held(USUAL), 'wait', 'stand-in').actions, []);
  });

  test('without a word on this machine nothing is shared, and a lock that another holds is seen', () => {
    assert.deepEqual([undefined, {}, { place: 'x' }, { place: 'usual' }, { place: 'none' }].map((r) => [placeOf(r), sharesEngine(r)]), [['only', false], ['only', false], ['only', false], ['usual', true], ['none', false]]);
    const seen = (lock, minutes) => heldElsewhere({ lock, id: 'me', now: T0 + minutes * MINUTE });
    assert.deepEqual([seen(null, 0), seen(held(USUAL), 1), seen(held(USUAL), 30), seen(held({ ...USUAL, id: 'me' }), 1), seen({ state: 'off' }, 0)], [false, true, false, false, false]);
  });
});

test('a hand-in is refused once the work was started anew on another machine, or cancelled, and never where no engine is shared', () => {
  const at = (m) => new Date(T0 + m * MINUTE).toISOString();
  const run = (m, more) => ({ role: 'worker', at: at(m), ...more });
  const mine = { run: at(0), at: at(1) };
  const first = [run(0, { by: 'aaaa' }), run(1, { by: 'aaaa', ref: 'r1' })];
  const anew = [...first, run(200, { by: 'bbbb' })];
  assert.equal(takenOver({ runs: first, mine, me: 'aaaa' }), null);
  assert.match(takenOver({ runs: anew, mine, me: 'aaaa' }), /another worker has it now/);
  // By its folder alone, on a machine that is not one of the two; by the machine alone, in a folder nothing is known of.
  assert.match(takenOver({ runs: anew, mine }), /another worker/);
  assert.match(takenOver({ runs: [...first, { role: 'rework', ref: 'r2', by: 'bbbb', at: at(300) }], me: 'aaaa' }), /another worker/);
  // The one that was started anew hands in.
  assert.equal(takenOver({ runs: anew, mine: { run: at(200), at: at(201) }, me: 'bbbb' }), null);
  assert.match(takenOver({ runs: first, stopped: [{ at: at(50) }], mine, me: 'aaaa' }), /cancelled/);
  // A machine the usual one sends workers to may be the stand-in too: who started the run counts, not where the hand-in runs.
  const away = first.map((r) => ({ ...r, host: 'tag' }));
  const rework = (by) => ({ role: 'rework', ref: 'r2', by, at: at(300) });
  for (const its of [mine, { ...mine, by: 'aaaa' }, null]) assert.equal(takenOver({ runs: away, mine: its, me: 'bbbb' }), null);
  assert.match(takenOver({ runs: [...away, run(200, { by: 'bbbb' })], mine, me: 'bbbb' }), /another worker/);
  for (const its of [mine, { at: at(150), by: 'aaaa' }]) assert.match(takenOver({ runs: [...away, rework('bbbb')], mine: its, me: 'bbbb' }), /another worker/);
  // The one that was started for the rework, whose folder knows no reservation.
  for (const me of ['aaaa', 'bbbb', null]) assert.equal(takenOver({ runs: [...first, rework('bbbb')], mine: { at: at(301), by: 'bbbb' }, me }), null);
  const alone = anew.map(({ by: _, ...r }) => r);
  assert.equal(takenOver({ runs: alone, stopped: [{ at: at(50) }], mine, me: null }), null);
});

// ---- the lock on GitHub ----------------------------------------------------------------------------------------------

describe('two machines and one lock', () => {
  /** Both read before either writes, and both have made their commit before either moves the ref. */
  const together = async (g, [a, b], each) => {
    const gate = (at) => {
      let come = 0;
      let open;
      const all = new Promise((resolve) => (open = resolve));
      return async (args) => {
        if (!at(args) || come >= 2) return;
        come += 1;
        if (come === 2) open();
        await all;
      };
    };
    const moves = gate((args) => args.includes('graphql'));
    a.before = b.before = moves;
    const got = await Promise.all(each);
    a.before = b.before = async () => {};
    return got;
  };

  test('that try to take a free one, or one that has run out, at the same moment: exactly one gets it, each time', async () => {
    const wins = { aaaa: 0, bbbb: 0 };
    for (let round = 0; round < 20; round += 1) {
      const g = github();
      const [a, b] = [g.machine(), g.machine()];
      const other = { ...USUAL, id: 'bbbb' };
      // Free: never made, then one that both find run out, twice over.
      for (const what of ['free', 'run out', 'run out again']) {
        // Each is under way as soon as it is called, so the calls themselves change places.
        const tries = [() => hold(g, a, USUAL), () => hold(g, b, other)];
        if (round % 2) tries.reverse();
        const got = await together(g, [a, b], tries.map((begin) => begin()));
        assert.equal(got.filter((r) => r.holds).length, 1, what);
        const { lock } = await readLock(g.slug, { run: a.run });
        const winner = got.find((r) => r.holds).lock;
        assert.deepEqual([lock.id, lock.sha], [winner.id, winner.sha], what);
        // The other was told so by GitHub, read again, and waits.
        assert.equal(got.find((r) => !r.holds).do, 'wait');
        wins[lock.id] += 1;
        g.pass(LOCK_MINUTES + LOCK_SPARE_MINUTES + 1);
      }
    }
    // The one that begins gets it here, so this fails when the same one begins in every round.
    assert.ok(wins.aaaa > 0 && wins.bbbb > 0, JSON.stringify(wins));
  });

  test('one that read the lock long ago does not get it, although nobody moves it at that moment', async () => {
    // Over REST GitHub was seen to let such a one through: its refusal there is only for two calls that meet.
    const g = github();
    const [a, b] = [g.machine(), g.machine()];
    await hold(g, a, USUAL);
    g.pass(LOCK_MINUTES + LOCK_SPARE_MINUTES);
    let slow = true;
    let first;
    a.before = async (args) => {
      if (!slow || !args.includes('graphql')) return;
      slow = false;
      first = await hold(g, b, STAND_IN);
      g.pass(1);
    };
    // Its own time is over too, and it would renew.
    const late = await hold(g, a, USUAL);
    assert.deepEqual([first.do, first.holds, late.do, late.holds], ['take', true, 'ask', false]);
    const { lock } = await readLock(g.slug, { run: a.run });
    assert.deepEqual([lock.id, lock.since, Boolean(lock.wanted)], [STAND_IN.id, first.lock.since, true]);
  });

  test('GitHub that has trouble of its own changes nothing, and one that did it all the same is believed by what it shows', async () => {
    const g = github();
    const a = g.machine();
    const { run } = a;
    const trouble = (does) => async (args, opts) => {
      if (!args.includes('graphql')) return run(args, opts);
      if (does) await run(args, opts);
      return { code: 1, out: '{"errors":[{"message":"Something went wrong"}]}', err: 'gh: Something went wrong' };
    };
    a.run = trouble(false);
    assert.deepEqual([(await hold(g, a, USUAL)).holds, g.b.git.refs], [false, {}]);
    a.run = trouble(true);
    assert.deepEqual([(await hold(g, a, USUAL)).do, (await hold(g, a, USUAL)).holds], ['keep', true]);
    // Without any answer nobody knows, so it does not go on.
    g.pass(6);
    a.run = async (args, opts) => (args.includes('graphql') ? { code: 1, out: '', err: 'error connecting' } : run(args, opts));
    await assert.rejects(hold(g, a, USUAL), /MoveLock.*error connecting/s);
  });

  test('a holder that cannot reach GitHub stops before the other takes over, whatever their clocks say and with one put back by the spare', async () => {
    const readme = readFileSync(`${KIT}/README.md`, 'utf8');
    const named = Number(/may be put back by up to (\d+) minutes/.exec(readme)?.[1]);
    assert.equal(named, LOCK_SPARE_MINUTES, 'the README names the difference that is allowed for');
    // The clock of either is hours off all the time, which does not matter. The holder's is put back while it holds.
    for (const [offA, offB] of [[0, 0], [-3 * 3600_000, 5 * 3600_000], [7 * 3600_000, -90_000]]) {
      for (const putBack of [0, named * MINUTE]) {
        const g = github();
        const [a, b] = [g.machine(), g.machine()];
        let back = 0;
        const clockA = () => g.b.now + offA - back;
        const held = await hold(g, a, USUAL, { clock: clockA });
        assert.equal(held.holds, true);
        const stillMine = keepHeld(g.slug, USUAL, held, { run: a.run, clock: clockA });
        assert.equal(await stillMine(), null);
        a.off = true;
        back = putBack;
        let lastAct = null;
        let taken = null;
        for (let s = 0; s < 40 * 60 && taken === null; s += 10) {
          if ((await stillMine()) === null) lastAct = g.b.now;
          if ((await hold(g, b, STAND_IN, { clock: clockOf(g.b, offB) })).holds) taken = g.b.now;
          g.b.now += 10_000;
        }
        assert.ok(lastAct > T0 && taken !== null);
        // A call that began at its last moment has ended by then too: a minute at most.
        assert.ok(taken - lastAct > MINUTE, `it acted ${(taken - lastAct) / 1000} s before the other took over`);
        assert.ok(taken - T0 <= (LOCK_MINUTES + LOCK_SPARE_MINUTES + 1) * MINUTE);
        // Back again, it is told that it holds nothing any more.
        a.off = false;
        assert.match(await stillMine(), /does not hold the engine any more|holds the engine since/);
      }
    }
  });

  test('a holder that reaches GitHub goes on for ever, and nobody takes it from it', async () => {
    const g = github();
    const [a, b] = [g.machine(), g.machine()];
    const first = await hold(g, a, USUAL);
    for (let i = 0; i < 120; i += 1) {
      g.pass(1);
      assert.equal((await hold(g, a, USUAL)).holds, true);
      assert.equal((await hold(g, b, STAND_IN)).holds, false);
    }
    assert.equal((await readLock(g.slug, { run: a.run })).lock.since, first.lock.since);
  });

  test('the usual machine comes back: it asks, the stand-in gives back once its tick is done, and the usual one takes it', async () => {
    const g = github();
    const [a, b] = [g.machine(), g.machine()];
    await hold(g, a, USUAL);
    g.pass(LOCK_MINUTES + LOCK_SPARE_MINUTES);
    const over = await hold(g, b, STAND_IN);
    assert.deepEqual([over.do, over.holds], ['take', true]);
    const inTick = keepHeld(g.slug, STAND_IN, over, { run: b.run, clock: clockOf(g.b) });
    assert.equal(await inTick(), null);

    g.pass(3);
    assert.deepEqual([(await hold(g, a, USUAL)).do, (await hold(g, a, USUAL)).do], ['ask', 'wait']);
    // Being asked does not lengthen its time.
    assert.equal((await readLock(g.slug, { run: a.run })).lock.renewed, over.lock.renewed);
    assert.match(await inTick(), /asked for the engine/);
    // The tick goes on to its end; its hold is renewed meanwhile, and what was asked still stands.
    g.pass(6);
    assert.deepEqual([(await hold(g, b, STAND_IN, { busy: true })).do, (await readLock(g.slug, { run: a.run })).lock.wanted !== null], ['renew', true]);
    assert.equal((await hold(g, b, STAND_IN)).do, 'give-back');
    assert.equal((await hold(g, b, STAND_IN)).holds, false);
    assert.deepEqual([(await hold(g, a, USUAL)).do, (await hold(g, b, STAND_IN)).holds], ['take', false]);

    // It asked and went off again: the stand-in takes it once more after the time of a lock.
    const h = github();
    const [c, d] = [h.machine(), h.machine()];
    await hold(h, c, USUAL);
    h.pass(20);
    await hold(h, d, STAND_IN);
    await hold(h, c, USUAL);
    assert.equal((await hold(h, d, STAND_IN)).do, 'give-back');
    h.pass(LOCK_MINUTES);
    assert.equal((await hold(h, d, STAND_IN)).do, 'wait');
    h.pass(LOCK_SPARE_MINUTES);
    assert.deepEqual([(await hold(h, d, STAND_IN)).do, (await hold(h, d, STAND_IN)).do], ['take', 'keep']);
  });

  test('what it costs: a request and a point of GraphQL a renewal, and a look that finds nothing new is free', async () => {
    const g = github();
    const [a, b] = [g.machine(), g.machine()];
    await hold(g, a, USUAL);
    await hold(g, b, STAND_IN);
    a.calls.length = b.calls.length = 0;
    // An hour as `crew run` spends it: the holder at each renewal, the stand-in every minute.
    const paid = (m) => m.calls.filter((c) => !c.free).length;
    for (const m of [a, b]) {
      const { run } = m;
      m.run = async (args, opts) => {
        const r = await run(args, opts);
        if (/^HTTP\/2\.0 304/.test(r.out)) m.calls.at(-1).free = true;
        return r;
      };
    }
    for (let i = 1; i <= 60; i += 1) {
      g.pass(1);
      if (i % 5 === 0) assert.equal((await hold(g, a, USUAL)).do, 'renew');
      await hold(g, b, STAND_IN);
    }
    // Both keep their answers in one folder here, so what one read is free for the other: the most either can cost is told below.
    assert.deepEqual([a.calls.filter((c) => c.args.includes('-X')).length, a.calls.filter((c) => c.args.includes('graphql')).length], [12, 12]);
    assert.ok(paid(a) + paid(b) <= 24 + 12 * 4, `${paid(a)} and ${paid(b)}`);
  });

  // What crew sends whatever the machine: a user may well be called `crew`, or a machine `lock`, and these are no leak of that.
  const FIXED = [
    ...['api', '-X', 'POST', 'graphql', '--input', '-'],
    ...['tree', 'path', 'mode', 'type', 'content', 'README', '100644', 'blob'],
    'crew keeps here which machine runs this project (refs/crew/engine). See lib/engine-lock.mjs in crew.\n',
    ...['message', 'parents', 'author', 'name', 'email', 'crew', 'crew@example.invalid'],
    "crew: which machine holds this project's engine",
    ...['state', 'id', 'kind', 'minutes', 'since', 'renewed', 'wanted', 'afterMerge', 'held', 'free', 'off', 'usual', 'stand-in', 'true', String(LOCK_MINUTES)],
    ...['query', 'variables', 'repo', 'ref', 'from', 'to', 'refs/crew/engine'],
    'mutation MoveLock($repo: ID!, $ref: GitRefname!, $from: GitObjectID!, $to: GitObjectID!) { updateRefs(input: { repositoryId: $repo, refUpdates: [{ name: $ref, beforeOid: $from, afterOid: $to, force: true }] }) { clientMutationId } }',
  ];
  /** The keys and values in what was sent that have one of `names` in them. One that is, as a whole, `FIXED`, `known`, a commit or a time is not looked in. */
  const leaks = (calls, names, known) => {
    const told = [];
    const tell = (x) => {
      if (x === null || typeof x !== 'object') return void told.push(String(x));
      if (!Array.isArray(x)) told.push(...Object.keys(x));
      Object.values(x).forEach(tell);
    };
    for (const { args, input } of calls) {
      const { message, ...body } = JSON.parse(input);
      tell([args, body]);
      if (message === undefined) continue;
      const [title, ...said] = message.split('\n\n');
      tell([title, JSON.parse(said.join('\n\n'))]);
    }
    const fixed = new Set([...FIXED, ...known]);
    const varies = told.filter((t) => !fixed.has(t) && !/^([0-9a-f]{40}|\d{4}-\d\d-\d\dT[\d:.]+Z)$/.test(t));
    return varies.filter((t) => names.some((n) => t.toLowerCase().includes(n.toLowerCase())));
  };

  test('what is written holds no name of the machine, its user or a path, and another id for each project', async () => {
    const g = github();
    const a = g.machine();
    const me = { id: engineId(g.slug), place: 'stand-in', afterMerge: true };
    await hold(g, a, USUAL);
    g.pass(20);
    await hold(g, a, me);
    g.pass(6);
    await hold(g, a, me);
    await hold(g, a, USUAL);
    await hold(g, a, me);
    const sent = a.calls.filter((c) => c.args.includes('--input'));
    assert.ok(sent.length > 8);
    const known = [USUAL.id, me.id, 'R_1', ...['trees', 'commits'].map((what) => `repos/${g.slug}/git/${what}`)];
    const { username, homedir } = userInfo();
    const names = [hostname(), username, homedir, homedir.replace(/\\/g, '/'), process.env.CREW_HOME, tmpdir()];
    assert.deepEqual(leaks(sent, names, known), []);
    assert.equal(names.includes(me.id), false);
    // Every text has the empty name in it: a word of crew's own that `FIXED` lacks shows here, whatever this machine is called.
    assert.deepEqual(leaks(sent, [''], known), []);
    // Made-up names that are in crew's own words are no leak, and one that did get in is found, wherever it is.
    for (const name of ['crew', 'lock', 'main', 'engine', 'free']) assert.deepEqual(leaks(sent, [name], known), [], name);
    for (const [name, put] of [['box-7', 'box-7'], ['crew', '/srv/crew']]) {
      for (const [where, from, to] of [
        ['title', "this project's engine", `this project's engine on ${put}`],
        ['message', '\\"state\\":', `\\"host\\":\\"${put}\\",\\"state\\":`],
        ['author', '"name":"crew"', `"name":"${put}"`],
        ['tree', 'See lib/', `${put} See lib/`],
      ]) {
        const leaky = sent.map((c) => ({ ...c, input: c.input.replace(from, to) }));
        assert.ok(leaks(leaky, [name], known).length > 0, `${name} in the ${where}`);
      }
    }
    const messages = Object.values(g.b.git.commits).map((c) => JSON.parse(c.message.slice(c.message.indexOf('{'))));
    for (const m of messages) assert.deepEqual(Object.keys(m).filter((k) => !['state', 'id', 'kind', 'minutes', 'since', 'renewed', 'wanted', 'afterMerge'].includes(k)), []);
    for (const c of Object.values(g.b.git.commits)) assert.deepEqual([c.author.name, c.author.email], ['crew', 'crew@example.invalid']);
    assert.match(me.id, /^[0-9a-f]{12}$/);
    assert.notEqual(engineId('acme/one'), engineId('acme/two'));
  });

  test('one that cannot be read holds everyone back', async () => {
    const g = github();
    const a = g.machine();
    await hold(g, a, USUAL);
    Object.values(g.b.git.commits)[0].message = 'something else';
    g.slug = `${g.slug}-again`;
    await assert.rejects(hold(g, a, USUAL), /cannot be read, so nobody acts on it/);
  });
});

describe('an action that is under way when the engine goes to the other machine', () => {
  const start = { do: 'start', issue: 12, title: 'Add the field' };
  const steps = { do: 'after-merge', sha: 'f'.repeat(40) };
  const at = '2027-01-10T08:20:00Z';
  /**
   * A tick of the stand-in with two actions, `action` first. Right before the crew command or call on agents `when`, `then` happens.
   * Gives the commands and calls that were made, and what the tick told.
   */
  const tick = async (g, m, me, held, action, when, then, { fails = false } = {}) => {
    const made = [];
    let come = false;
    const before = async (what) => {
      if (come || !what.startsWith(when)) return;
      come = true;
      await then();
    };
    const crew = async (args) => {
      made.push(args.join(' '));
      // As the real one does, which looks by itself.
      if (actsForEngine(args[0], { pos: args.slice(1), flags: {} })) {
        const { lock } = await readLock(g.slug, { run: m.run });
        if (lock.id !== me.id) throw new CrewError("Not done: this is the engine's to do, and this machine does not hold the engine of x now.");
      }
      return JSON.stringify({ at });
    };
    const agents = {
      async start() {
        made.push('AGENT');
        if (!fails) return { ref: 'r', thread: 't' };
        await then();
        throw new CrewError('no agent');
      },
    };
    const stillMine = keepHeld(g.slug, me, held, { run: m.run, clock: clockOf(g.b) });
    const doing = whileHeld({ crew: async (args) => (await before(args.join(' ')), crew(args)), agents }, async (how) => (await before(how?.begun ? 'look' : 'next'), stillMine(how)));
    const p = { actions: [action, { ...start, issue: 13, title: 'Another' }], notes: [], models: {}, cleanup: false };
    const told = await carryOutTick({ plan: async () => p, repo: 'acme/tools', doing, stop: () => stillMine() });
    return { made, ...told };
  };
  const taken = async () => {
    const g = github();
    const [a, b] = [g.machine(), g.machine()];
    await hold(g, a, USUAL);
    g.pass(20);
    return { g, a, b, held: await hold(g, b, STAND_IN) };
  };
  const FAILURES = /release|--result blocked|flag|host down/;

  for (const [name, action, brief] of [['a start', start, 'brief worker'], ['after-merge steps', steps, 'brief after-merge']]) {
    test(`${name}: asked for the engine in the middle, it is finished, and the next one does not begin`, async () => {
      const { g, a, b, held } = await taken();
      const r = await tick(g, b, STAND_IN, held, action, brief, () => hold(g, a, USUAL));
      const [reserve, , , record] = r.made;
      assert.equal(r.made.length, 4, r.made.join('\n'));
      assert.equal(r.made[2], 'AGENT');
      assert.match(record, new RegExp(`^${reserve} --ref r --thread t$`));
      assert.deepEqual([r.done.length, r.done[0].failed], [1, undefined]);
      assert.match(r.stopped, /asked for the engine/);
      // It is given back after that.
      assert.equal((await hold(g, b, STAND_IN)).do, 'give-back');
    });

    test(`${name}: the engine is lost in the middle, and nothing is started, undone or written about it`, async () => {
      for (const when of [brief, 'look']) {
        const { g, a, b, held } = await taken();
        const r = await tick(g, b, STAND_IN, held, action, when, async () => (g.pass(30), hold(g, a, USUAL)));
        assert.equal(r.made.includes('AGENT'), false);
        assert.deepEqual(r.made.filter((c) => FAILURES.test(c)), []);
        assert.match(r.done[0].left, /not finished: This machine does not hold the engine any more/);
        assert.match(r.stopped, /does not hold the engine/);
        assert.equal(r.done.length, 1);
      }
      // Also when the agent could not be started, and the engine went meanwhile: the other machine may be at the same work.
      const { g, a, b, held } = await taken();
      const r = await tick(g, b, STAND_IN, held, action, 'never', async () => (g.pass(30), hold(g, a, USUAL)), { fails: true });
      assert.ok(r.made.includes('AGENT'));
      assert.deepEqual(r.made.filter((c) => /--result blocked|flag/.test(c)), []);
      assert.match(r.done[0].left, /not finished/);
      assert.match(r.stopped, /does not hold the engine/);
    });
  }

  test('a start on another machine is no failure of that machine when this one cannot renew, and one that did fail still is', async () => {
    const away = { ...start, host: 'attic', target: {}, message: 'M' };
    const cut = await taken();
    const r = await tick(cut.g, cut.b, STAND_IN, cut.held, away, 'look', async () => ((cut.b.off = true), cut.g.pass(LOCK_MINUTES)));
    assert.deepEqual(r.made, ['claim 12 --host attic']);
    assert.match(r.stopped, /GitHub does not answer/);
    const fine = await taken();
    const failed = await tick(fine.g, fine.b, STAND_IN, fine.held, away, 'never', async () => {}, { fails: true });
    // The next task begins while this one waits for its agent, so its commands may stand in between.
    assert.deepEqual(failed.made.map((c) => c.split(' --reason')[0]).filter((c) => /^(release 12|host down)/.test(c)).slice(0, 2), ['release 12', 'host down attic']);
  });
});

describe('who may act', () => {
  test('a command of the engine is refused without the lock, asks nothing where one machine runs the project, and what a manager runs goes through', async () => {
    const args = (pos = [], flags = {}) => ({ pos, flags });
    for (const [name, a] of [['claim'], ['release'], ['merge'], ['review-start'], ['round', args(['start'])], ['after-merge', args(['start'])], ['decide', args(['start'])], ['asked', args(['5'])]]) assert.equal(actsForEngine(name, a ?? args()), true, name);
    for (const [name, a] of [['block'], ['steered'], ['task'], ['submit'], ['verdict'], ['board'], ['round', args(['done'])], ['after-merge', args(['queue'])], ['after-merge', args(['done'])], ['asked', args(['5'], { here: true })]]) assert.equal(actsForEngine(name, a ?? args()), false, name);

    const g = github();
    const a = g.machine();
    await mustHold(g.slug, a);
    assert.deepEqual([a.calls.length, startedUnder(g.slug)], [0, {}]);
    writeState(g.slug, { place: 'usual' });
    assert.deepEqual(startedUnder(g.slug), { by: engineId(g.slug) });
    await assert.rejects(mustHold(g.slug, a), /does not hold the engine of .* now\. No machine has held the engine yet/);
    const me = { ...USUAL, id: engineId(g.slug) };
    await hold(g, a, me);
    await mustHold(g.slug, a);
    g.pass(LOCK_MINUTES - LOCK_STOP_MINUTES);
    await assert.rejects(mustHold(g.slug, a), /does not hold the engine/);
    writeState(g.slug, { place: 'none' });
    await assert.rejects(mustHold(g.slug, a), /set not to run/);
  });

  test('a machine that was not told of the other does nothing while that holds the engine, and works as ever when GitHub does not say', async () => {
    const g = github();
    const a = g.machine();
    assert.equal(await runsElsewhere(g.slug, a), null);
    await hold(g, a, USUAL);
    assert.match(await runsElsewhere(g.slug, a), /Another machine holds the engine.*--place usual/);
    a.off = true;
    assert.equal(await runsElsewhere(g.slug, a), null);
    a.off = false;
    await assert.rejects(endSharing(g.slug, a), /Not set: .*--place none/);
    g.pass(30);
    assert.equal(await runsElsewhere(g.slug, a), null);
    await endSharing(g.slug, a);
    assert.equal((await hold(g, a, STAND_IN)).do, 'wait');
    assert.match((await hold(g, a, STAND_IN)).why, /nothing to stand in for/);
  });

  test('it is said which kind of machine holds it, since when and until when', async () => {
    const g = github();
    const a = g.machine();
    const look = async () => readLock(g.slug, { run: a.run });
    assert.equal(lockReport(await look(), g.slug), null);
    await hold(g, a, USUAL);
    g.pass(20);
    await hold(g, a, STAND_IN);
    g.pass(1);
    const seen = await look();
    assert.deepEqual(lockReport(seen, g.slug), { state: 'held', by: 'stand-in', here: false, since: '2027-01-10T08:20:00Z', until: '2027-01-10T08:35:00.000Z', wanted: false });
    assert.equal(lockText(seen, g.slug), 'The engine is held by the stand-in machine (another than this one) since 2027-01-10 08:20 UTC, until 2027-01-10 08:35 UTC unless it renews.');
    // For the planner by the clock here, which may be hours off.
    assert.equal(Date.parse(holderOf(seen, () => 5_000_000_000).since), 5_000_000_000 - MINUTE);
    g.pass(15);
    assert.match(lockText(await look(), g.slug), /^Nobody holds the engine: the stand-in machine .* its time ran out at 2027-01-10 08:35 UTC\.$/);
  });
});

test('the program sees to it beside its rounds: as often as it is told, not at all where nothing is shared, and a failure is logged once', async () => {
  let now = 0;
  const [waits, lines] = [[], []];
  const io = { now: () => now, pause: async (ms) => void (waits.push(ms), (now += ms)), log: (who, text) => lines.push(`${who}: ${text}`) };
  await keepHolding({ ...io, rounds: 2, shared: () => false, hold: () => assert.fail('nothing is shared') });
  assert.deepEqual(waits.splice(0), [MINUTE, MINUTE]);
  const said = [{ said: { again: 0 } }, { said: { again: 9e12 } }, { said: { again: null }, failed: 'no answer' }, { said: null, failed: 'no answer' }, { said: { again: 0 }, failed: null }];
  await keepHolding({ ...io, rounds: 5, shared: () => true, hold: async () => said.shift() });
  assert.deepEqual(waits, [1000, 5 * MINUTE, MINUTE, MINUTE, 1000]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /crew: who holds the engine could not be seen to.*no answer/);
});

test('the README, crew help, the roles and AGENTS.md describe it, with the numbers of the code', () => {
  const read = (file) => readFileSync(`${KIT}/${file}`, 'utf8').replace(/\r\n/g, '\n');
  const readme = read('README.md');
  assert.match(readme, new RegExp(`It holds for ${LOCK_MINUTES} minutes and is renewed every five`));
  assert.match(readme, new RegExp(`stops ${LOCK_STOP_MINUTES} minutes before its time is over`));
  assert.match(readme, new RegExp(`at most ${LOCK_MINUTES + LOCK_SPARE_MINUTES + LOCK_LOOK_MINUTES} minutes after the last renewal`));
  for (const line of ['crew engine --place usual', 'crew engine --place stand-in', '`crew autostart on --at-boot`', '--after-merge yes']) assert.ok(readme.includes(line), line);
  const help = read('bin/crew.mjs');
  for (const line of ['  engine --place usual|stand-in|only|none [--after-merge yes|no]', '  autostart on --at-boot [--memory-gb N] [--cpus N]', '  run-hold  ']) assert.ok(help.includes(line), line);
  const setup = /\n## A stand-in machine\n([^]*?)\n## /.exec(read('roles/setup.md'))[1];
  for (const line of ['claude auth login', 'A GitHub key limited to the projects it serves', 'crew engine --place usual', 'crew autostart on --at-boot', '**Check it:**', '**To undo all of it:**']) assert.ok(setup.includes(line), line);
  assert.ok(setup.indexOf('--place usual') < setup.indexOf('--place stand-in'), 'the usual one first');
  assert.match(read('roles/engine.md'), /This machine does not hold the engine/);
  assert.match(read('AGENTS.md'), /lib\/engine-lock\.mjs/);
});
