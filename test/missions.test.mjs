// A mission: one goal a chat works towards round after round (lib/model.mjs, "missions"). First its text and its notes, then
// the planner, what the board says, and the real commands, with a stand-in for `gh` (testing/fake-github.mjs) and real git in
// throwaway folders.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-mission-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD } = await import('../testing/fake-github.mjs');
const { KIT, reviewerBrief } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG, briefSection, keepMission, marker, missionNote, missionProblems, missionText, parseFields, partText, readMissionNotes } = await import('../lib/model.mjs');
const { CHAT_QUIET_DAYS, inOtherChat, missionsNotice, plan } = await import('../lib/plan.mjs');
const { boardView, overviewText, projectRow } = await import('../lib/overview.mjs');

const NOW = '2026-01-10T12:00:00.000Z';
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const DAY = 24 * 60;
const GOAL = '## Goal\n\nThe page looks like the design.\n\n## Acceptance criteria\n\n- [ ] Beside the design, the page shows no difference.\n\n---\nArea: pages\n';

// ---- its text and its notes -------------------------------------------------------------------------------------------

test('a mission needs a goal, and something to look at that shows it is met', () => {
  assert.deepEqual(missionProblems(GOAL), []);
  assert.match(missionProblems('Make it nice.').join('\n'), /"## Goal"[^]*"## Acceptance criteria"/);
  assert.match(missionProblems(GOAL.replace(/- \[ \].*/, 'It is nice.')).join('\n'), /no checklist item/);
  assert.match(missionProblems(GOAL.replace(/- \[ \].*/, '- [ ]')).join('\n'), /only empty items/);
  assert.match(missionProblems(GOAL.replace('The page looks like the design.', '<!-- what? -->')).join('\n'), /"## Goal" section, or it is empty/);
});

test('its text is marked among the fields, says its limits, and stays as it is when it does both', () => {
  const text = missionText(GOAL);
  assert.deepEqual([parseFields(text).mission, parseFields(text).area], [true, ['pages']]);
  assert.match(briefSection(text, 'Limits'), /Spending: nothing\.[^]*2 rounds/);
  assert.match(text, /visible gain\.\n\n---\nArea: pages\nMission: yes\n$/);
  assert.equal(missionText(text), text);
  const own = GOAL.replace('---', '## Limits\n\n- At most 5 euro, approved in #3.\n\n---');
  assert.equal(briefSection(missionText(own), 'Limits'), '- At most 5 euro, approved in #3.');
  assert.equal(parseFields(missionText('## Goal\n\nX.')).mission, true);
  // Only a plain yes: a text may talk of a mission.
  for (const other of ['Mission: improve the page', 'Mission: no', 'A mission: yes']) assert.equal(parseFields(other).mission, undefined, other);
});

test('a new text for the task leaves it a mission, or a part of one', () => {
  assert.equal(parseFields(keepMission(missionText(GOAL), GOAL)).mission, true);
  assert.equal(parseFields(keepMission(partText(GOAL, 7), GOAL)).partOf, 7);
  assert.equal(keepMission(GOAL, GOAL), GOAL);
  assert.equal(parseFields('Part of: other/repo#7', 'acme/tools').partOf, undefined);
});

const noteOf = (round, minutes, over = {}) => ({ body: missionNote({ round, tried: 'a wider margin', showed: 'closer', next: 'the colours', at: ago(minutes) }), createdAt: ago(minutes), authorAssociation: 'OWNER', ...over });

test('the notes of its rounds are read in order, and never from someone without write access', () => {
  const notes = readMissionNotes([noteOf(2, 10), noteOf(1, 90), noteOf(3, 1, { authorAssociation: 'NONE' }), noteOf(4, 1, { authorAssociation: 'COLLABORATOR' }), { body: 'Round 5 went well.', createdAt: ago(1), authorAssociation: 'OWNER' }]);
  assert.deepEqual(notes.map((n) => n.round), [1, 2]);
  assert.equal(notes[0].text, '- Tried: a wider margin\n- Showed: closer\n- Next: the colours');
});

test('whether another chat has it is only said when both are known', () => {
  assert.equal(inOtherChat({ here: true, thread: 'a' }, 'b'), true);
  for (const [run, thread] of [[{ here: true, thread: 'a' }, 'a'], [{ here: true, thread: 'a' }, null], [{ here: true }, 'b'], [{ thread: 'a' }, 'b'], [null, 'b']]) assert.equal(inOtherChat(run, thread), false);
});

// ---- the planner ----------------------------------------------------------------------------------------------------

const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, maxWorkers: 1, maxReviewers: 1, ...over });
const task = (number, state, over = {}) => ({ number, title: `task ${number}`, kind: 'task', state, labels: ['task', ...(state === 'draft' ? [] : [state])], deps: [], area: [], priority: false, updatedAt: ago(5), ...over });
const mission = (number, state, over = {}) => task(number, state, { mission: true, ...over });
const pr = (number, issue, over = {}) => ({ number, issue, issues: [issue], title: `pr ${number}`, branch: `t/${issue}-x`, sha: `sha${number}`, isDraft: false, mergeable: 'MERGEABLE', checks: [], review: null, reviewRuns: [], verdicts: [], ...over });
const chat = (minutes, over = {}) => ({ role: 'worker', here: true, thread: 'chat-1', at: ago(minutes), ...over });
const board = ({ issues, prs = [], ...rest }) => ({ now: NOW, issues, prs, deps: {}, runs: {}, releases: {}, requests: {}, ...rest });
const kinds = (p) => p.actions.map((a) => `${a.do}:${a.issue ?? ''}`);
const rejected = (n, times = 1) => ({ review: { state: 'FAILURE' }, verdicts: Array.from({ length: times }, (_, k) => ({ sha: `sha${n}`, result: 'reject', at: ago(30 + k) })) });

test('nothing is done for a mission in a chat, however long it runs, and it takes no worker\'s place', () => {
  for (const minutes of [1, 300, 5 * DAY, 60 * DAY]) {
    const p = plan(board({ issues: [mission(1, 'in-progress'), task(2, 'ready')], runs: { 1: [chat(minutes)] }, releases: { 1: 9 } }), cfg());
    assert.deepEqual(kinds(p), ['start:2'], `${minutes} minutes`);
    assert.equal(p.running.workers, 0);
    assert.deepEqual(p.missions.map((m) => m.number), [1]);
  }
});

test('one that no chat has waits for another: no worker, no stock, no manager round and no group', () => {
  for (const state of ['ready', 'draft', 'blocked']) {
    const p = plan(board({ issues: [mission(1, state)], runs: { 1: [chat(60)] }, releases: { 1: 9 } }), cfg({ minStock: 1, managerRoundEveryMinutes: 0 }));
    assert.deepEqual(kinds(p).filter((k) => k !== 'round:'), [], state);
    assert.equal(p.stock.now, 0);
    assert.deepEqual(p.couldStart, []);
    assert.deepEqual(kinds(plan(board({ issues: [mission(1, state)] }), cfg())), [], `${state}: no round for it`);
  }
  // The same tasks, not missions.
  assert.deepEqual(kinds(plan(board({ issues: [task(1, 'ready')] }), cfg())), ['start:1']);
  assert.deepEqual(kinds(plan(board({ issues: [task(1, 'draft')] }), cfg())), ['round:']);
  const named = plan(board({ issues: [task(2, 'ready', { together: [1] }), mission(1, 'ready')] }), cfg());
  assert.deepEqual(named.actions.map((a) => [a.do, a.issue, a.also]), [['start', 2, undefined]]);
  assert.match(named.notes.join('\n'), /names #1 in "Together with", but it is a mission/);
});

test('a part in review, sent back or merged leaves the mission as it was, in its chat', () => {
  const runs = { 1: [chat(900)], 2: [chat(60)] };
  const on = (issues, prs) => plan(board({ issues, prs, runs }), cfg());
  const both = [mission(1, 'in-progress'), task(2, 'in-review', { partOf: 1 })];
  const review = on(both, [pr(10, 2)]);
  assert.deepEqual([kinds(review), review.inChats], [['review:2'], [1]]);
  for (const times of [1, DEFAULT_CONFIG.maxReviewRounds + 2]) {
    const { actions } = on(both, [pr(10, 2, rejected(10, times))]);
    assert.deepEqual(actions.map((a) => [a.do, a.issue, a.thread, a.here]), [['rework', 2, 'chat-1', true]]);
  }
  const merge = on(both, [pr(10, 2, { review: { state: 'SUCCESS' }, verdicts: [{ sha: 'sha10', result: 'approve', at: ago(5) }] })]);
  assert.deepEqual(merge.actions.map((a) => [a.do, a.issue, a.also]), [['merge', 2, undefined]]);
  const merged = on([mission(1, 'in-progress')], []);
  assert.deepEqual([kinds(merged), merged.inChats, merged.ownersThreads], [[], [1], ['chat-1']]);
});

test('the end sent back goes to the chat that has the mission now, and to no worker', () => {
  const runs = { 1: [chat(900), chat(20, { thread: 'chat-2' })] };
  const { actions } = plan(board({ issues: [mission(1, 'in-review')], prs: [pr(10, 1, rejected(10, 9))], runs }), cfg());
  assert.deepEqual(actions.map((a) => [a.do, a.issue, a.thread, a.here]), [['rework', 1, 'chat-2', true]]);
});

test('the board asks after a mission by its last note, not by when it began', () => {
  const quiet = (last) => plan(board({ issues: [mission(1, 'in-progress')], runs: { 1: [chat(30 * DAY)] }, missions: { 1: { rounds: 4, last } } }), cfg()).notes.filter((n) => /has had no note of a round/.test(n)).length;
  assert.equal(quiet({ round: 4, at: ago(DAY), text: 'x' }), 0);
  assert.equal(quiet({ round: 4, at: ago((CHAT_QUIET_DAYS + 1) * DAY), text: 'x' }), 1);
  assert.equal(quiet(null), 1);
});

test('more than two open missions are named, and hold nothing back', () => {
  const of = (count) => plan(board({ issues: [...Array.from({ length: count }, (_, k) => mission(k + 1, k ? 'in-progress' : 'draft')), task(9, 'ready')], runs: Object.fromEntries([2, 3, 4].map((n) => [n, [chat(5)]])) }), cfg());
  assert.equal(missionsNotice(of(2).missions), null);
  assert.doesNotMatch(of(2).notes.join('\n'), /missions are open/);
  assert.match(of(3).notes.join('\n'), /3 missions are open \(#1, #2, #3\)/);
  assert.deepEqual(kinds(of(3)), ['start:9']);
});

// ---- the board, the overview and the reviewer -------------------------------------------------------------------------

test('the board and the overview show missions apart, with the last note', () => {
  const last = { round: 3, at: ago(120), text: '- Tried: a wider margin\n- Showed: closer\n- Next: the colours' };
  const snap = { ...board({ issues: [mission(1, 'in-progress'), mission(2, 'ready'), mission(3, 'draft'), task(4, 'in-progress', { partOf: 1 })], runs: { 1: [chat(60)], 4: [chat(5)] }, missions: { 1: { rounds: 3, last } } }), flags: {}, asks: {} };
  const p = plan(snap, cfg());
  const { board: data, text } = boardView({ ctx: { slug: 'o/r' }, cfg: { ...cfg(), source: {} }, snap, p, done: [], answered: [], flagged: [], engine: {}, isProtected: true });
  assert.match(text, /Missions \(3\)\n {2}#1 task 1 · in a chat with the owner\n {6}Round 3, 2 hours ago\. Tried: a wider margin Showed: closer Next: the colours\n {2}#2 task 2 · no chat has it: `crew claim 2 --here`/);
  assert.match(text, /In a chat with the owner \(1\)\n {2}#4 task 4 · part of mission #1/);
  assert.match(text, /3 missions are open/);
  assert.deepEqual([data.ready, data.drafts, data.inChats.map((t) => t.number)], [[], [], [4]]);
  const row = projectRow({ record: { repo: 'o/r' }, cfg: cfg(), snap, p, needsALook: 0 });
  const all = overviewText({ machine: { maxAgents: null, running: 0 }, projects: [row], now: NOW });
  assert.match(all, /Missions \(3\)\n {4}#1 task 1[^]*Round 3, 2 hours ago[^]*3 missions are open/);
});

test('a reviewer is told what a part is, and what a mission is', () => {
  const change = { number: 10, title: 'x', sha: 'abc1234', branch: 't/2-x', verdicts: [] };
  const of = (t) => reviewerBrief({ slug: 'o/r' }, cfg(), { runs: {}, playbook: null }, change, t);
  assert.match(of(task(2, 'in-review', { partOf: 1 })), /part of mission #1, which stays open/);
  assert.match(of(mission(2, 'in-review')), /This task is a mission/);
  assert.doesNotMatch(of(task(2, 'in-review')), /mission/);
});

test('the role covers how a mission is done and when it stops', () => {
  const role = readFileSync(`${KIT}/roles/mission.md`, 'utf8');
  for (const said of [/Use sub-agents/, /Do not hand the mission on/, /Try on your own branch/, /## The rounds/, /without visible gain/, /amount the owner approved/, /The goal is met/, /crew note/]) assert.match(role, said);
  for (const other of ['builder', 'manager']) assert.match(readFileSync(`${KIT}/roles/${other}.md`, 'utf8'), /crew role mission/, other);
});

// ---- the commands ---------------------------------------------------------------------------------------------------

const AT = new Date(Date.now() - 5 * 60_000).toISOString();
let made = 0;
/** A checkout with an origin, a board that keeps what is written on it, and the commands as a chat runs them. */
function project(issues = [], more = {}) {
  const home = join(dir, `machine ${(made += 1)}`);
  const cwd = join(home, 'a checkout');
  mkdirSync(cwd, { recursive: true });
  const git = (args, at = cwd) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: at, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const origin = join(home, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git(['init', '-q', '-b', 'main']);
  git(['remote', 'add', 'origin', origin]);
  git(['commit', '-q', '--allow-empty', '-m', 'Start']);
  git(['push', '-q', 'origin', 'main']);
  const file = join(home, 'board.json');
  writeFileSync(file, JSON.stringify({ config: {}, origin, issues: issues.map((i) => ({ state: 'OPEN', comments: [], createdAt: AT, updatedAt: AT, ...i })), prs: [], ...more }));
  const crew = (args, { thread = 'chat-1', at = cwd } = {}) =>
    new Promise((resolve) => {
      const env = { ...process.env, CREW_HOME: join(home, 'crew'), FAKE_BOARD: file, FAKE_LIVE: '1', T3CODE_THREAD_ID: thread ?? '' };
      execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, ...args, '--repo', 'acme/tools'], { cwd: at, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
    });
  const ok = async (args, opts) => {
    const r = await crew(args, opts);
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
    return r.out.startsWith('{') ? JSON.parse(r.out) : r.out;
  };
  const no = async (args, why, opts) => {
    const r = await crew(args, opts);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, why);
  };
  const put = (name, text) => {
    writeFileSync(join(home, name), text);
    return join(home, name);
  };
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  return { crew, ok, no, git, put, issues: () => read().issues, issue: (n) => read().issues.find((i) => i.number === n) };
}
const comments = (...list) => list.map((body) => ({ body, createdAt: AT, authorAssociation: 'OWNER' }));
const heldBy = (thread) => marker('run', { role: 'worker', here: true, thread, at: AT });
const NOTE = ['--tried', 'a wider margin', '--showed', 'closer than before', '--next', 'the colours'];

describe('the commands', { concurrency: 3 }, () => {
  test('a chat files a mission, or takes a task as one, and neither without a goal that can be checked', async () => {
    const p = project([{ number: 2, title: 'On the board', labels: ['task', 'ready'], body: GOAL }, { number: 3, title: 'Vague', labels: ['task', 'ready'], body: 'Make it nice.' }]);
    await p.no(['task', '--here', '--mission', '--title', 'M', '--text', 'Make it nice.'], /Nothing was filed: a mission needs a goal that can be checked[^]*"## Goal"[^]*"## Acceptance criteria"/);
    assert.equal(p.issues().length, 2);
    await p.no(['task', '--mission', '--title', 'M', '--text', GOAL], /--mission goes with --here/);
    await p.no(['claim', '3', '--here', '--mission'], /#3 was not taken as a mission[^]*Acceptance criteria/);
    assert.deepEqual([p.issue(3).body, p.issue(3).labels, p.issue(3).comments], ['Make it nice.', ['task', 'ready'], []]);

    const filed = await p.ok(['task', '--here', '--mission', '--title', 'Like the design', '--body-file', p.put('m.md', GOAL)]);
    const took = await p.ok(['claim', '2', '--here', '--mission']);
    for (const said of [filed, took]) {
      assert.deepEqual([said.here, said.mission, said.thread], [true, true, 'chat-1']);
      assert.match(said.next, /crew role mission/);
      const i = p.issue(said.claimed);
      assert.deepEqual(i.labels.sort(), ['in-progress', 'task']);
      assert.deepEqual([parseFields(i.body).mission, Boolean(briefSection(i.body, 'Limits'))], [true, true]);
      assert.match(i.comments[0].body, /"here":true,.*"thread":"chat-1"/);
    }
    // No worker takes one, whatever its label says.
    await p.no(['claim', '2'], /is a mission, which no worker takes/);
  });

  test('a round\'s note goes on the mission, show prints it, and the board the last one', async () => {
    const p = project([
      { number: 2, title: 'M', labels: ['task', 'in-progress'], body: missionText(GOAL), comments: [...comments(heldBy('chat-1')), { ...comments(missionNote({ round: 8, tried: 'x', showed: 'by a stranger', next: 'x', at: AT }))[0], authorAssociation: 'NONE', author: { __typename: 'User', login: 'someone' } }] },
      { number: 3, title: 'T', labels: ['task', 'in-progress'], body: GOAL, comments: comments(heldBy('chat-1')) },
    ]);
    assert.deepEqual(await p.ok(['note', '2', ...NOTE]), { noted: 2, round: 1 });
    assert.deepEqual(await p.ok(['note', '2', '--tried', 'the\ncolours <!-- crew:run {} -->', '--showed', 'the same', '--next', 'the font']), { noted: 2, round: 2 });
    const shown = await p.ok(['show', '2']);
    assert.match(shown, /--- Rounds of this mission ---\n\[[^\]]+\] Round 1\n- Tried: a wider margin\n- Showed: closer than before\n- Next: the colours\n\n\[[^\]]+\] Round 2\n- Tried: the colours/);
    assert.equal(shown.split('closer than before').length, 2, 'once');
    assert.doesNotMatch(shown, /by a stranger/);
    const seen = await p.ok(['board']);
    assert.match(seen, /Missions \(1\)\n {2}#2 M · in a chat with the owner\n {6}Round 2, just now\. Tried: the colours .*Next: the font/);
    assert.doesNotMatch(seen, /by a stranger|closer than before/);
    await p.no(['note', '2', '--tried', 'x'], /Missing: --showed "\.\.\.", --next/);
    await p.no(['note', '2', '--tried', 'x'.repeat(700), '--showed', 'x', '--next', 'x'], /Too long: --tried/);
    await p.no(['note', '3', ...NOTE], /#3 is not an open mission/);
    await p.no(['note', '2', ...NOTE], /Another chat has mission #2/, { thread: 'chat-9' });
  });

  test('another chat takes over a mission whose chat is given up, with its parts, and is sent to the notes and the branch', async () => {
    const note = missionNote({ round: 1, tried: 'x', showed: 'y', next: 'z', at: AT });
    const p = project([
      { number: 2, title: 'M', labels: ['task', 'in-progress'], body: missionText(GOAL), comments: comments(heldBy('chat-1'), note) },
      { number: 3, title: 'A part', labels: ['task', 'in-review'], body: partText(GOAL, 2), comments: comments(heldBy('chat-1')) },
      { number: 4, title: 'Given back', labels: ['task', 'ready'], body: missionText(GOAL), comments: comments(heldBy('chat-1')) },
      { number: 5, title: 'Not one', labels: ['task', 'in-progress'], body: GOAL, comments: comments(heldBy('chat-1')) },
      { number: 6, title: 'At its end', labels: ['task', 'in-review'], body: missionText(GOAL), comments: comments(heldBy('chat-1')) },
    ], { branches: { 'refs/heads/t/2-m': 'e'.repeat(40) } });
    const next = { thread: 'chat-2' };
    await p.no(['claim', '2', '--here'], /worked on in another chat[^]*--take-over/, next);
    await p.no(['claim', '5', '--here', '--take-over'], /--take-over is for a mission/, next);
    const said = await p.ok(['claim', '2', '--here', '--take-over'], next);
    assert.deepEqual([said.thread, said.branch, said.rounds, said.parts], ['chat-2', 't/2-m', 1, [3]]);
    assert.match(said.next, /crew show 2`: the notes of its one round say[^]*git switch -c t\/2-m origin\/t\/2-m/);
    for (const n of [2, 3]) assert.match(p.issue(n).comments.at(-1).body, /"thread":"chat-2"/);
    assert.deepEqual(p.issue(3).labels, ['task', 'in-review']);
    // The chat before no longer speaks for it.
    await p.no(['note', '2', ...NOTE], /Another chat has mission #2/);
    p.git(['switch', '-q', '-c', 't/3-a-part']);
    await p.no(['submit', '3', '--comment-file', p.put('c.md', 'Done.')], /another chat has #3, a part of mission #2, now/);
    // One that no chat has needs no word of the owner. One in review stays in review.
    const back = await p.ok(['claim', '4', '--here'], next);
    assert.deepEqual([back.mission, back.rounds], [true, 0]);
    assert.match(back.next, /crew show 4[^]*is not on GitHub/);
    await p.ok(['claim', '6', '--here', '--take-over'], next);
    assert.deepEqual(p.issue(6).labels, ['task', 'in-review']);
  });

  test('a part merges and leaves the mission open in its chat; the end closes it', async () => {
    const p = project();
    const m = (await p.ok(['task', '--here', '--mission', '--title', 'M', '--body-file', p.put('m.md', GOAL)])).claimed;
    await p.no(['task', '--here', '--part-of', String(m), '--title', 'P', '--text', GOAL], /Another chat has mission/, { thread: 'chat-9' });
    const part = await p.ok(['task', '--here', '--part-of', String(m), '--title', 'P', '--body-file', p.put('p.md', GOAL)]);
    assert.equal(parseFields(p.issue(part.claimed).body).partOf, m);

    const work = (branch, name) => {
      p.git(['switch', '-q', '-c', branch, 'origin/main']);
      p.git(['commit', '-q', '--allow-empty', '-m', name]);
    };
    const merge = async (n, ...more) => {
      const { pr: url } = await p.ok(['submit', String(n), '--title', 'T', '--text', `Part of #${m}.`, ...more]);
      const number = url.split('/').pop();
      const { sha } = await p.ok(['review-start', number]);
      await p.ok(['verdict', number, '--sha', sha, '--approve', '--text', 'Good.']);
      assert.equal((await p.ok(['merge', number])).merged, true);
    };
    work(part.branch, 'Make the part');
    await p.no(['submit', String(part.claimed), '--title', 'T', '--text', `Closes #${m}.`], new RegExp(`part of mission #${m}, which stays open`));
    await merge(part.claimed, '--task-file', p.put('p2.md', GOAL));
    assert.equal(p.issue(part.claimed).state, 'CLOSED');
    assert.equal(parseFields(p.issue(part.claimed).body).partOf, m, 'its new text still says whose part it is');
    assert.deepEqual([p.issue(m).state, p.issue(m).labels.sort()], ['OPEN', ['in-progress', 'task']]);
    assert.deepEqual((await p.ok(['claim', String(m), '--here'])).already, true, 'its chat has it still');

    work(`t/${m}-m`, 'Reach the goal');
    await merge(m, '--task-file', p.put('m2.md', GOAL));
    assert.equal(p.issue(m).state, 'CLOSED');
    assert.equal(parseFields(p.issue(m).body).mission, true);
  });

  test('its form can be printed, and filled in as it is it can be filed', async () => {
    const p = project();
    const form = await p.ok(['template', 'mission']);
    assert.deepEqual(missionProblems(form), []);
    assert.equal(briefSection(missionText(form), 'Limits'), briefSection(form, 'Limits'));
  });
});
