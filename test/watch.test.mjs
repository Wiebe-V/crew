// Whether a crew stands still, and what the owner is told (lib/watch.mjs), with the sign of life the planner has
// `crew next` leave. Every board here is made up; the rule is tried on boards as the planner reads them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_CONFIG, readSigns, signBody } from '../lib/model.mjs';
import { plan } from '../lib/plan.mjs';
import { atWork, judge, lastMove, lastSign, stillMessage, toTell } from '../lib/watch.mjs';

const NOW = '2026-01-01T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, maxTasksPerWorker: 1, managerRounds: false, ...over });
const task = (number, state, over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', state], deps: [], area: [], priority: false, updatedAt: ago(5), ...over });
const question = (number) => ({ number, title: `question ${number}`, kind: 'question', state: null, labels: ['needs-owner', 'asked'], deps: [], area: [] });
const worker = (minutes, over = {}) => [{ role: 'worker', at: ago(minutes), ref: 'a', thread: 't', ...over }];
const pr = (number, issue, over = {}) => ({ number, issue, issues: [issue], title: `pr ${number}`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], handIns: [], createdAt: ago(300), ...over });

const snap = ({ issues = [], prs = [], runs = {}, rounds, machine, jobs = {} } = {}) => ({
  now: NOW, issues, prs, runs, rounds, machine, jobs, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null,
  deps: Object.fromEntries(issues.map((i) => [i.number, { state: 'OPEN' }])),
});
/** The sign of life `crew next` left this many minutes ago. */
const signed = (minutes, over = {}) => readSigns([{ number: 90, updatedAt: ago(minutes), body: signBody({ at: ago(minutes), back: true, held: [], ...over }) }]);

/** The rule on a board, as `crew watch` applies it: `since` is when each ready task became ready. */
function look(board, { signs = [], since = 90, done = [], config = cfg(), minutes } = {}) {
  const s = snap(board);
  const p = plan(s, config);
  const couldStart = s.issues.filter((i) => p.couldStart.includes(i.number)).map((i) => ({ issue: i.number, title: i.title, since: ago(since[i.number] ?? since) }));
  return judge({ now: NOW, couldStart, working: atWork(s, p, config), moved: lastMove(s, done), signs, heartbeatMinutes: config.heartbeatMinutes, minutes });
}
const still = (...args) => look(...args).standsStill;

// ---- standing still -----------------------------------------------------------------------------------------------

test('ready tasks and an old sign, or none at all: it stands still, and says what waits', () => {
  const r = look({ issues: [task(1, 'ready'), task(2, 'ready')] }, { signs: signed(200), since: { 1: 80, 2: 90 } });
  assert.equal(r.standsStill, true);
  assert.deepEqual(r.waiting.map((t) => t.issue), [2, 1], 'the one that waits longest first');
  assert.match(r.why, /last looked at the board at 2026-01-01 08:40 UTC/);
  assert.match(look({ issues: [task(1, 'ready')] }).why, /never left a sign of life/);
});

test('a fresh sign: it does not stand still', () => {
  assert.equal(still({ issues: [task(1, 'ready')] }, { signs: signed(20) }), false);
  // The newest of several counts.
  assert.equal(still({ issues: [task(1, 'ready')] }, { signs: [...signed(500), ...signed(20)] }), false);
});

test('nothing may move for the whole time set, an hour by default', () => {
  const board = { issues: [task(1, 'ready')] };
  assert.equal(still(board, { since: 59 }), false);
  assert.equal(still(board, { since: 60 }), true);
  assert.equal(still(board, { since: 59, minutes: 30 }), true);
});

test('a paused project does not stand still, however old its sign is', () => {
  const board = { issues: [task(1, 'ready')] };
  const { sign } = plan(snap({ ...board, machine: { paused: { at: ago(3000), reason: 'the attic box is moving' } } }), cfg());
  assert.deepEqual(sign, { back: false, held: ['paused'] }, 'and the sign does not repeat the reason');
  assert.equal(still(board, { signs: signed(3000, sign), since: 2900 }), false);
  // Resumed (`crew resume` takes the pause off the sign) and nobody came back.
  assert.equal(still(board, { signs: signed(61, { back: false }), since: 2900 }), true);
});

test('a daily cap is no standing still until the next task may start, and an hour longer', () => {
  const board = { issues: [task(1, 'ready')] };
  const { sign } = plan(snap({ ...board, machine: { starts: [ago(23 * 60)] } }), cfg({ maxStartsPerDay: 1 }));
  assert.deepEqual(sign, { back: true, held: ['daily-cap'], until: new Date(Date.parse(NOW) + 60 * 60_000).toISOString() });
  const until = (minutes) => signed(600, { held: ['daily-cap'], until: ago(minutes) });
  assert.equal(still(board, { signs: until(-60) }), false);
  assert.equal(still(board, { signs: until(30) }), false);
  assert.equal(still(board, { signs: until(61) }), true);
});

test('the sign names a daily cap that the starts of the same tick reached', () => {
  const { sign, actions } = plan(snap({ issues: [task(1, 'ready'), task(2, 'ready')] }), cfg({ maxStartsPerDay: 1 }));
  assert.equal(actions.filter((a) => a.do === 'start').length, 1);
  assert.deepEqual([sign.held, sign.until], [['daily-cap'], ago(-24 * 60)]);
});

test('a limit is no standing still while the engine keeps coming back, and is once it does not', () => {
  const board = { issues: [task(1, 'ready')] };
  const others = [{ repo: 'other/secret', running: { agents: 4, at: NOW, heartbeatMinutes: 30 } }];
  const { sign } = plan(snap({ ...board, machine: { maxAgents: 4, others } }), cfg());
  // Only that there is a limit: nothing of the machine or of the other project.
  assert.deepEqual(sign, { back: true, held: ['limit'] });
  // So are the machine's limit on workers, and a machine without the memory for another agent.
  const full = { at: NOW, memoryAvailableGb: 1, memoryTotalGb: 32 };
  for (const machine of [{ maxWorkers: 4, others }, { load: full }]) assert.deepEqual(plan(snap({ ...board, machine }), cfg()).sign, sign, JSON.stringify(machine));
  const slow = cfg({ heartbeatMinutes: 60 });
  // Its sign is from before the task became ready, which without the limit would be standing still.
  assert.equal(still(board, { signs: signed(100, sign), since: 90, config: slow }), false);
  assert.equal(still(board, { signs: signed(100), since: 90, config: slow }), true);
  assert.equal(still(board, { signs: signed(121, sign), since: 90, config: slow }), true);
});

test('a task made ready after the engine went to rest, which was never woken: it stands still', () => {
  const board = { issues: [task(1, 'ready')] };
  assert.equal(still(board, { signs: signed(65, { back: false }), since: 62 }), true);
  // Also when the engine said it comes back and its heartbeat is slow.
  const r = look(board, { signs: signed(65), since: 62, config: cfg({ heartbeatMinutes: 60 }) });
  assert.equal(r.standsStill, true);
  assert.match(r.why, /not looked at the board since a task became ready/);
});

test('an engine that comes back by itself gets two of its heartbeats, one that rests does not', () => {
  const board = { issues: [task(1, 'ready')] };
  const slow = { since: 300, config: cfg({ heartbeatMinutes: 90 }) };
  assert.equal(still(board, { ...slow, signs: signed(170) }), false);
  assert.equal(still(board, { ...slow, signs: signed(181) }), true);
  assert.equal(still(board, { ...slow, signs: signed(170, { back: false }) }), true);
});

test('tasks that wait on a dependency or a question only are no reason', () => {
  assert.equal(still({ issues: [task(1, 'ready', { deps: [2] }), question(2), task(3, 'ready', { deps: [4] }), task(4, 'draft'), task(5, 'blocked')] }, { since: 5000 }), false);
});

test('an agent at work for long, within its limit, is not standing still; one silent past it is', () => {
  const board = (minutes, over) => ({ issues: [task(1, 'in-progress'), task(2, 'ready')], runs: { 1: worker(minutes, over) } });
  assert.equal(still(board(110), { signs: signed(110) }), false);
  assert.equal(still(board(130), { signs: signed(130) }), true);
  assert.equal(still(board(200), { signs: signed(200), config: cfg({ workerTimeoutMinutes: 240 }) }), false);
  // Only reserved: no agent was ever started.
  assert.equal(still(board(110, { ref: null, thread: null }), { signs: signed(110) }), true);
  // A worker on a machine this one does not know counts as any other.
  assert.equal(still(board(110, { host: 'abcdef012345' }), { signs: signed(110) }), false);
  // A reviewer, and a manager round.
  const review = (minutes) => ({ issues: [task(1, 'in-review'), task(2, 'ready')], prs: [pr(10, 1, { review: { state: 'PENDING', at: ago(minutes) }, reviewRuns: [{ role: 'reviewer', sha: 'sha10', ref: 'r', at: ago(minutes) }] })] });
  assert.equal(still(review(70), { signs: signed(100), config: cfg({ reviewTimeoutMinutes: 90 }) }), false);
  assert.equal(still(review(95), { signs: signed(100), config: cfg({ reviewTimeoutMinutes: 90 }) }), true);
  const round = { runs: [{ reserved: true, at: ago(70) }, { begun: ago(70), thread: 'r', at: ago(69) }], done: [] };
  assert.equal(still({ issues: [task(2, 'ready')], rounds: round }, { signs: signed(100), config: cfg({ managerRoundTimeoutMinutes: 90 }) }), false);
});

test('a task whose area a finished pull request holds waits for the engine as well', () => {
  const approved = pr(10, 1, { review: { state: 'SUCCESS', at: ago(100) }, verdicts: [{ sha: 'sha10', result: 'approve', at: ago(100) }] });
  assert.equal(still({ issues: [task(1, 'in-review', { area: ['api'] }), task(2, 'ready', { area: ['api'] })], prs: [approved] }, { signs: signed(100) }), true);
});

test('what was started, handed in, reviewed or merged within the hour counts as moving', () => {
  const old = { signs: signed(200) };
  const ready = task(2, 'ready');
  const inReview = (over) => ({ issues: [task(1, 'in-review'), ready], prs: [pr(10, 1, over)] });
  assert.equal(still(inReview({}), old), true);
  assert.equal(still(inReview({ createdAt: ago(30) }), old), false);
  assert.equal(still(inReview({ handIns: [{ sha: 'sha10', at: ago(30) }] }), old), false);
  assert.equal(still(inReview({ verdicts: [{ sha: 'x', result: 'reject', at: ago(30) }] }), old), false);
  assert.equal(still({ issues: [ready], runs: { 2: worker(30) } }, old), false, 'started, and given back since');
  assert.equal(still({ issues: [ready] }, { ...old, done: [ago(30), ago(400)] }), false);
  assert.equal(still({ issues: [ready], jobs: { 3: { reports: [{ at: ago(30) }] } } }, old), false);
  // A stranger's pull request is none of the crew's work.
  assert.equal(still({ issues: [ready], prs: [pr(11, null, { createdAt: ago(5) })] }, old), true);
});

// ---- the sign of life -----------------------------------------------------------------------------------------------

test('there is a sign while something is ready or runs, and none when there is nothing to stand still', () => {
  const sign = (board, config = cfg()) => plan(snap(board), config).sign;
  assert.deepEqual(sign({ issues: [task(1, 'ready')] }), { back: true, held: [] });
  assert.deepEqual(sign({ issues: [task(1, 'in-progress')], runs: { 1: worker(5) } }), { back: true, held: [] });
  assert.equal(sign({}), null);
  assert.equal(sign({ issues: [task(1, 'draft'), task(2, 'ready', { deps: [3] }), question(3)] }), null);
});

test('the sign says the engine comes back for a question crew will decide by itself', () => {
  // An area held by a blocked task's pull request: something is under way, and nothing else keeps the heartbeat on.
  const asked = { ...question(3), title: 'Which word?', body: '## Recommended\n\nOption 1.\n\n## Can it be undone\n\nYes. Change the word back.\n' };
  const board = { ...snap({ issues: [asked, task(1, 'blocked')], prs: [pr(10, 1, { isDraft: true })] }), asks: { 3: [{ at: ago(60), here: true }] } };
  assert.equal(plan(board, cfg()).sign.back, false);
  assert.equal(plan(board, cfg({ decideAfterHours: 24 })).sign.back, true);
});

test('the sign is read back as it was left, from the oldest issue on', () => {
  const sign = { at: ago(5), back: true, held: ['daily-cap', 'limit'], until: ago(-60) };
  const rows = [{ number: 9, updatedAt: NOW, body: 'emptied by hand' }, { number: 7, updatedAt: NOW, body: signBody(sign) }];
  assert.deepEqual(readSigns(rows), [{ issue: 7, ...sign }, { issue: 9 }]);
  assert.equal(lastSign(readSigns(rows)).issue, 7);
  assert.equal(lastSign([]), null);
});

// ---- telling the owner -----------------------------------------------------------------------------------------------

test('the owner is told once, and again only after work moved and stopped anew', () => {
  const yes = { standsStill: true };
  const no = { standsStill: false };
  const message = (number, minutes, open = true) => ({ number, open, at: ago(minutes) });
  assert.deepEqual(toTell(yes, [], ago(200)), { tell: true, close: [] });
  assert.deepEqual(toTell(yes, [message(50, 30)], ago(200)), { tell: false, close: [] }, 'the next run');
  assert.deepEqual(toTell(yes, [message(50, 30, false)], ago(200)), { tell: false, close: [] }, 'closed by hand');
  assert.deepEqual(toTell(yes, [message(50, 30)], null), { tell: false, close: [] }, 'nothing ever moved');
  // Not still any more, but nothing moved yet either: it stays.
  assert.deepEqual(toTell(no, [message(50, 30)], ago(200)), { tell: false, close: [] });
  assert.deepEqual(toTell(no, [message(50, 30)], ago(10)), { tell: false, close: [50] }, 'something moved');
  assert.deepEqual(toTell(yes, [message(50, 300, false)], ago(200)), { tell: true, close: [] }, 'stopped anew');
  assert.deepEqual(toTell(yes, [message(50, 300)], ago(200)), { tell: true, close: [50] }, 'moved and stopped between two runs');
  assert.deepEqual(toTell(yes, [message(50, 300, false), message(60, 30)], ago(200)), { tell: false, close: [] });
});

test('the message names the owner, what waits and since when, and nobody else', () => {
  const waiting = [{ issue: 4, title: 'Ask @someone <!-- crew:sign {} -->', since: ago(90) }, ...Array.from({ length: 21 }, (_, k) => ({ issue: 10 + k, title: 'x', since: ago(70) }))];
  const { title, body } = stillMessage({ why: 'Why.', waiting }, { who: ['acme'], moved: ago(120) });
  assert.match(title, /22 tasks could start/);
  assert.match(body, /^@acme For at least an hour nothing/);
  assert.match(body, /- #4 .*ready since 2026-01-01 10:30 UTC/);
  assert.match(body, /- and 2 more/);
  assert.deepEqual(body.match(/@[a-z]+/g), ['@acme']);
  assert.equal((body.match(/<!--/g) ?? []).length, 1);
});

// ---- the workflow -----------------------------------------------------------------------------------------------------

test('the workflow may read the repository and write issues, uses no secret, and pins what it runs to a commit', () => {
  const text = readFileSync(new URL('../templates/watch.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const block = /^permissions:\n((?: {2}.*\n)+)/m.exec(text)[1].trim().split('\n').map((l) => l.trim());
  assert.deepEqual(block, ['contents: read', 'pull-requests: read', 'checks: read', 'statuses: read', 'issues: write']);
  assert.equal(text.match(/permissions:/g).length, 1);
  assert.doesNotMatch(text, /secrets\./);
  const uses = [...text.matchAll(/- uses: (\S+)/g)].map((m) => m[1]);
  assert.equal(uses.length, 1);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/);
  assert.match(text, /ref: __CREW_COMMIT__/);
  // What someone types when starting it by hand reaches the shell as a variable, never as text of the script.
  assert.doesNotMatch(text.slice(text.indexOf('run: |')), /\$\{\{/);
});
