// A tick of `crew run` that ends in the middle of an action, at every point where it can: the next one never puts a second
// agent on the same work, and when the task was cancelled meanwhile it leaves none. The planner, the steps and the calls on agents are the real ones; the board and T3 Code are
// stand-ins that keep what was done to them, as the real ones do when the program dies.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { t3Agents } from '../lib/agents.mjs';
import { DEFAULT_CONFIG } from '../lib/model.mjs';
import { forProgram, hostsForProgram, plan } from '../lib/plan.mjs';
import { carryOut, stepsOf } from '../lib/run.mjs';

const MINUTE = 60_000;
const SHA = 'a'.repeat(40);
const TAG = 'b'.repeat(12);
const cfg = { ...DEFAULT_CONFIG, minStock: 0, models: { worker: null, reviewer: null } };

/** The end of the program: no step catches it. */
class Cut extends Error {}

/**
 * A machine with one piece of work on its board. `board.snap()` is what the planner reads, `command(args)` a crew command
 * on it, `t3` T3 Code. The clock moves a second with every call. With `far` there is another machine, which has the most
 * room at first; `full()` takes that away, so that the plan would send the work here from then on. With `sidebar` the
 * agents stand in T3 Code's sidebar; `deaf` helpers there open a thread and do not say so, that many of them.
 */
function world(kind, { far = false, sidebar = false, deaf = 0 } = {}) {
  let clock = Date.parse('2026-01-01T12:00:00.000Z');
  const iso = () => new Date(clock).toISOString();
  const task = (state) => ({ number: 12, title: 'Add it', kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, createdAt: iso(), updatedAt: iso() });
  const question = { number: 30, title: 'Which?', kind: 'question', state: null, labels: ['needs-owner'], deps: [], area: [] };
  const issues = { start: [task('ready')], review: [task('in-review')], 'after-merge': [], 'ask-owner': [question], round: [task('draft')], rework: [task('in-review')] }[kind];
  const pr = { number: 40, issue: 12, title: 'x', sha: SHA, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [] };
  if (kind === 'rework') Object.assign(pr, { review: { state: 'FAILURE', at: iso() }, verdicts: [{ result: 'reject', sha: SHA, at: iso() }] });
  const host = { name: 'attic-box', environmentId: 'env-1', tag: TAG, maxAgents: 5, models: { worker: { provider: 'p', model: 'm' }, reviewer: { provider: 'p', model: 'm' } }, projects: { 'acme/tools': { projectId: 'proj-9', roles: ['worker', 'reviewer', 'round'] } } };
  const machine = far ? { hosts: hostsForProgram([host]) } : {};
  const requests = { cancel: [], stopped: [], steer: [], steered: [] };
  const state = { runs: [], asks: [], rounds: { runs: [], done: [] }, afterMerge: kind === 'after-merge' ? { sha: SHA, state: 'queued', at: iso(), ref: null, earlier: null } : null };
  const snap = () => structuredClone({ now: iso(), repo: 'acme/tools', machine, issues, prs: ['review', 'rework'].includes(kind) && !requests.stopped.length ? [pr] : [], deps: {}, runs: { 12: state.runs }, releases: {}, requests: { 12: requests }, asks: { 30: state.asks }, rounds: state.rounds, playbook: null, afterMerge: state.afterMerge });

  // What each command writes on the board, and what of its answer the steps read.
  const command = (args) => {
    clock += 1000;
    const at = iso();
    const given = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
    const [ref, thread] = [given('--ref'), given('--thread')];
    const on = args.includes('--host') ? { host: TAG } : {};
    if (args.includes('--start')) return 'Read your brief.';
    const line = args.join(' ');
    if (line.startsWith('claim 12')) {
      state.runs.push({ ...(args.includes('--rework') ? { role: 'rework', sha: SHA, reason: given('--reason') } : { role: 'worker' }), at, ...on, ...(ref ? { ref, thread } : {}) });
      Object.assign(issues[0], { state: 'in-progress', labels: ['task', 'in-progress'] });
    } else if (line.startsWith('stopped 12')) {
      requests.stopped.push({ at });
      Object.assign(issues[0], { state: 'ready', labels: ['task', 'ready'] });
    } else if (line.startsWith('release 12')) Object.assign(issues[0], { state: 'ready', labels: ['task', 'ready'] });
    else if (line.startsWith('review-start 40')) {
      pr.review = { state: 'PENDING', at };
      pr.reviewRuns.push({ role: 'reviewer', ref, thread, sha: SHA, at, ...on });
    } else if (line.startsWith('after-merge start')) state.afterMerge = { ...state.afterMerge, state: 'running', at, ref, thread, reserved: !ref, reservedAt: at };
    else if (line.startsWith('asked 30')) {
      if (!question.labels.includes('asked')) question.labels.push('asked');
      state.asks.push(thread ? { thread, at } : { reserved: true, at });
    } else if (line.startsWith('round start')) {
      const begun = state.rounds.runs.filter((r) => r.reserved).at(-1)?.at;
      state.rounds.runs.push(thread ? { begun, thread, at } : { reserved: true, at });
    } else throw new Error(`Not a command of this test: ${line}`);
    return JSON.stringify({ at });
  };

  const runs = new Map();
  const threads = [];
  // The threads that helpers opened for agents: `{ threadId, branch, environment }`.
  const opened = [];
  const agentRuns = () => [...runs.values()].filter((r) => !r.title.startsWith('helper: '));
  const statusOf = (threadId) => agentRuns().filter((r) => r.threadId === threadId).at(-1)?.status ?? 'idle';
  /** What a helper does and says. T3 Code opens no second thread on a branch that is there. */
  const helped = (brief) => {
    const branch = /"branch":"([^"]+)"/.exec(brief)?.[1];
    if (branch) {
      const environment = /"environmentId":"([^"]+)"/.exec(brief)?.[1] ?? null;
      if (!opened.some((o) => o.branch === branch)) opened.push({ threadId: `o-${opened.length + 1}`, branch, environment });
      return (deaf -= 1) >= 0 ? 'Done.' : JSON.stringify({ threadId: opened.find((o) => o.branch === branch).threadId });
    }
    const read = opened.find((o) => brief.includes('`t3_thread_read`') && brief.includes(`threadId "${o.threadId}"`));
    return read ? JSON.stringify({ thread: { ...read, status: statusOf(read.threadId) } }) : '{}';
  };
  let off = false;
  const t3 = async (args) => {
    clock += 1000;
    if (off) return { code: null, out: '', err: '' };
    const ok = (value) => ({ code: 0, out: JSON.stringify(value), err: '' });
    const [what, verb, id] = args;
    if (what === 'workflow' && verb === 'start') {
      const key = args[args.indexOf('--key') + 1];
      const { environment = null, title, tag, tags = [], thread, brief } = JSON.parse(args[args.indexOf('--input') + 1]);
      if (!runs.has(key)) {
        const runId = String(runs.size + 1).padStart(32, '0');
        const over = title.startsWith('helper: ') ? { status: 'completed', result: { outcome: 'done', value: helped(brief) }, endedAt: iso() } : { status: 'running', result: null, endedAt: null };
        runs.set(key, { environment: thread?.environment ?? environment, threadId: thread?.threadId ?? `t-${runId}`, workflow: 'crew-agent', version: 5, title, tags: [tag, ...tags], runId, detail: null, ...over });
      }
      return ok({ run: runs.get(key), steps: [] });
    }
    if (what === 'workflow' && verb === 'show') {
      const run = [...runs.values()].find((r) => r.runId === id);
      return ok({ run, steps: [{ threadId: run.threadId, environmentId: run.environment }] });
    }
    if (what === 'workflow' && verb === 'list') return ok([...runs.values()].filter((r) => !args.includes('--tag') || r.tags.includes(args[args.indexOf('--tag') + 1])));
    if (what === 'workflow' && verb === 'cancel') return ok(Object.assign([...runs.values()].find((r) => r.runId === id), { status: 'cancelled', endedAt: iso() }));
    if (what === 'thread' && verb === 'show' && id.startsWith('t-')) return ok({ thread: { status: [...runs.values()].find((r) => `t-${r.runId}` === id).status, pendingRequestCount: 0 }, messages: [] });
    if (what === 'thread' && verb === 'show' && id.startsWith('o-')) return ok({ thread: { ...opened.find((o) => o.threadId === id), status: statusOf(id), pendingRequestCount: 0 }, messages: [] });
    if (what === 'thread' && verb === 'start') {
      threads.push({ threadId: `opened-${threads.length + 1}`, title: args[args.indexOf('--title') + 1], createdAt: iso() });
      return ok({ threadId: threads.at(-1).threadId });
    }
    if (what === 'thread' && verb === 'show') return ok({ thread: { status: 'running', pendingRequestCount: 0 }, messages: [] });
    if (what === 'thread' && verb === 'list') return ok(threads);
    if (what === 'thread' && verb === 'send') return ok({});
    if (what === 'environment' && verb === 'list') return ok([{ environmentId: 'env-1', status: 'reachable' }]);
    throw new Error(`Not a call of this test: ${args.join(' ')}`);
  };

  /** One tick. It is cut off at its call number `at`, counted over crew commands and calls of `t3`: before that has done anything, or `after` it has. */
  const tick = async (at = Infinity, after = false) => {
    let calls = 0;
    let gone = false;
    const cut = (fn) => async (...given) => {
      calls += 1;
      // Once it is gone it does nothing more, whatever the code would have done about an error.
      gone ||= calls === at;
      if (gone && !(calls === at && after)) throw new Cut();
      const answer = await fn(...given);
      if (gone) throw new Cut();
      return answer;
    };
    const agents = t3Agents({ repo: 'acme/tools', project: 'C:/work/tools', base: 'main', hosts: machine.hosts, sidebar, t3: cut(t3), sleep: async () => {}, now: () => clock });
    const board = snap();
    const actions = forProgram(plan(board, cfg).actions, board).map((a) => (a.host ? { message: 'Read your brief there.', ...a } : a));
    try {
      for (const a of actions) await carryOut(stepsOf(a, { repo: 'acme/tools', models: cfg.models }), { crew: cut(async (args) => command(args)), agents, wait: () => {} });
    } catch (e) {
      if (!(e instanceof Cut)) throw e;
      return { cut: true, actions };
    }
    return { cut: false, calls, actions };
  };
  const recorded = () => records().length;
  const records = () =>
    ({ start: () => state.runs.filter((r) => r.ref), rework: () => state.runs.filter((r) => r.ref), review: () => pr.reviewRuns.filter((r) => r.ref), 'after-merge': () => [state.afterMerge].filter((x) => x.ref), 'ask-owner': () => state.asks.filter((x) => x.thread), round: () => state.rounds.runs.filter((x) => x.thread) })[kind]();
  /** Where the agents are, and where the board says they are: a tag, or null for this machine. */
  const where = () => [agentRuns().map((r) => (r.environment ? TAG : null)), records().map((r) => r.host ?? null)];
  const full = () => void (machine.hosts = machine.hosts.map((h) => ({ ...h, maxAgents: 0 })));
  const cancel = () => void ((clock += 1000), requests.cancel.push({ at: iso(), reason: 'not now', draft: false }));
  /** The agent that another project of this machine has at work under the same title, reserved at the same moment. */
  const another = () => {
    const at = [...state.runs, ...pr.reviewRuns].at(-1)?.at;
    const run = { environment: null, workflow: 'crew-agent', version: 4, title: '#12 Add it', tags: [`acme/tools-two start #12 ${at}`], runId: 'f'.repeat(32), status: 'running', detail: null, result: null, endedAt: null };
    runs.set(run.tags[0], run);
    return run;
  };
  const working = () => agentRuns().filter((r) => r.status === 'running').length;
  /** The threads that were opened, and those of them that an agent works in. */
  const inSidebar = () => [opened.length, new Set(agentRuns().map((r) => r.threadId).filter((id) => id.startsWith('o-'))).size];
  return { inSidebar, cancel, another, working, off: (is) => void (off = is), state: () => issues[0].state, putBack: () => requests.stopped.length, where, full, tick, agents: () => agentRuns().length + threads.length, recorded, later: (minutes) => void (clock += minutes * MINUTE), snap };
}

const SEEN = { sidebar: true };
const inWords = ({ sidebar, deaf }) => (sidebar ? `, in the sidebar${deaf ? ', by a helper that does not say what it opened' : ''}` : '');
for (const [kind, how] of [...['start', 'review', 'after-merge', 'ask-owner', 'round'].map((k) => [k, {}]), ...['start', 'review', 'after-merge'].map((k) => [k, SEEN]), ['start', { ...SEEN, deaf: 1 }]]) {
  test(`${kind}${inWords(how)}: cut off at any point, the next rounds give the work one agent and never a second`, async () => {
    const whole = world(kind, how);
    const { calls, actions } = await whole.tick();
    assert.deepEqual([actions.map((a) => a.do), whole.agents(), whole.recorded(), whole.inSidebar()], [[kind], 1, 1, how.sidebar ? [1, 1] : [0, 0]]);
    assert.ok(calls >= 4, `${calls} calls`);
    for (let at = 1; at <= calls; at += 1) {
      for (const after of [false, true]) {
        const where = `${after ? 'after' : 'before'} call ${at} of ${calls}`;
        const w = world(kind, how);
        assert.equal((await w.tick(at, after)).cut, true, where);
        // At once, as when the program is started again right away, and then round after round.
        for (const minutes of [0, 31, 31]) {
          w.later(minutes);
          await w.tick();
          assert.ok(w.agents() <= 1, `${where}: ${w.agents()} agents after ${minutes} minutes`);
        }
        assert.deepEqual([w.agents(), w.recorded()], [1, 1], where);
        // A thread that was opened and got no brief is the one that the next try uses.
        assert.deepEqual(w.inSidebar(), how.sidebar ? [1, 1] : [0, 0], where);
      }
    }
  });

  test(`${kind}${inWords(how)}: cut off twice, one agent all the same`, async () => {
    const { calls } = await world(kind, how).tick();
    for (let first = 1; first <= calls; first += 1) {
      for (let second = 1; second <= calls; second += 1) {
        const w = world(kind, how);
        await w.tick(first, true);
        w.later(31);
        await w.tick(second, true);
        w.later(31);
        await w.tick();
        w.later(31);
        await w.tick();
        assert.deepEqual([w.agents(), w.recorded()], [1, 1], `after call ${first}, then after call ${second}`);
      }
    }
  });
}

for (const [kind, how] of [['start', {}], ['review', {}], ['rework', {}], ['start', SEEN], ['review', SEEN]]) {
  test(`${kind} on another machine${inWords(how)}: cut off at any point, there is one agent, recorded where it is, also when the plan has another place by then`, async () => {
    const whole = world(kind, { far: true, ...how });
    const { calls } = await whole.tick();
    assert.deepEqual(whole.where(), [[TAG], [TAG]]);
    for (const filled of [false, true]) {
      for (let at = 1; at <= calls; at += 1) {
        for (const after of [false, true]) {
          const where = `${after ? 'after' : 'before'} call ${at} of ${calls}${filled ? ', full after that' : ''}`;
          const w = world(kind, { far: true, ...how });
          assert.equal((await w.tick(at, after)).cut, true, where);
          if (filled) w.full();
          // Nothing is reserved for a rework, so nothing has to lapse; one that stays silent for long is rightly begun again.
          for (const minutes of kind === 'rework' ? [0, 1, 1] : [0, 31, 31]) {
            w.later(minutes);
            await w.tick();
            assert.ok(w.agents() <= 1, `${where}: ${w.agents()} agents`);
          }
          const [agents, board] = w.where();
          assert.equal(agents.length, 1, where);
          assert.deepEqual(board, agents, where);
        }
      }
    }
  });
}

test('a manager round stays on this machine, though the other one serves rounds too', async () => {
  const w = world('round', { far: true });
  const { actions } = await w.tick();
  assert.deepEqual([actions.map((a) => [a.do, a.host]), w.recorded()], [[['round', undefined]], 1]);
});

// ---- cancelled meanwhile ------------------------------------------------------------------------------------------------

for (const [kind, how] of [['start', {}], ['review', {}], ['start', SEEN], ['review', SEEN]]) {
  test(`${kind}${inWords(how)}: cut off at any point and then cancelled, its agent is stopped, the task is put back once, and made ready again it has one agent`, async () => {
    const { calls } = await world(kind, how).tick();
    let unseen = 0;
    for (let at = 1; at <= calls; at += 1) {
      for (const after of [false, true]) {
        const where = `${after ? 'after' : 'before'} call ${at} of ${calls}`;
        const w = world(kind, how);
        await w.tick(at, after);
        const begun = w.agents();
        assert.equal(w.working(), begun, where);
        if (begun && !w.recorded()) unseen += 1;
        w.cancel();
        const { actions } = await w.tick();
        assert.deepEqual(actions.map((a) => a.do), ['stop'], where);
        // Looking for an agent started none, also where there was none to find.
        assert.deepEqual([w.agents(), w.working(), w.state(), w.putBack()], [begun, 0, 'ready', 1], where);
        for (const minutes of [0, 31]) {
          w.later(minutes);
          await w.tick();
          assert.deepEqual([w.agents(), w.working(), w.state(), w.putBack()], [begun + 1, 1, 'in-progress', 1], where);
        }
      }
    }
    assert.ok(unseen >= 2, `${unseen} cuts left an agent that the board does not name`);
  });

  if (how.sidebar) continue;

  test(`${kind}: the agent of another project, for a task with the same number and title, is not touched`, async () => {
    const { calls } = await world(kind).tick();
    for (let at = 1; at <= calls; at += 1) {
      const w = world(kind);
      await w.tick(at, true);
      const theirs = w.another();
      w.cancel();
      await w.tick();
      assert.deepEqual([theirs.status, w.working(), w.state()], ['running', 1, 'ready'], `after call ${at}`);
    }
  });

  test(`${kind}: while T3 Code does not answer, a cancelled task is not put back, and the next round tries again`, async () => {
    const { calls } = await world(kind).tick();
    for (let at = 1; at <= calls; at += 1) {
      const w = world(kind);
      await w.tick(at, true);
      const before = w.state();
      w.cancel();
      w.off(true);
      for (let round = 1; round <= 2; round += 1) {
        const { actions } = await w.tick();
        assert.deepEqual([actions.map((a) => a.do), w.state(), w.putBack()], [['stop'], before, 0], `after call ${at}`);
      }
      w.off(false);
      await w.tick();
      assert.deepEqual([w.working(), w.state(), w.putBack()], [0, 'ready', 1], `after call ${at}`);
    }
  });
}
