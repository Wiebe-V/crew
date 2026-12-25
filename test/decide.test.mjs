// Questions crew decides by itself when the owner has not answered in time (`decideAfterHours`): what is never decided
// so (lib/decide.mjs), when it is time (`decisionOf` and `plan` in lib/plan.mjs), and what the real commands write. Only
// `gh` is a stand-in there (testing/fake-github.mjs), which answers from a made-up board and logs every call.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-decide-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD, logged, written } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { NEVER_DECIDED, neverNamed, undoOf, undoProblem, withUndo, yesOf } = await import('../lib/decide.mjs');
const { DEFAULT_CONFIG, configProblems, decideAfter, marker, parseFields, setDependsOn } = await import('../lib/model.mjs');
const { plan } = await import('../lib/plan.mjs');
const { boardView } = await import('../lib/overview.mjs');

const body = (more = '', undo = 'Yes: change the word back in one commit.') => `## The situation

The settings page needs a word for this. ${more}

## Options

1. **Theme**: what most programs call it.
2. **Look**: shorter.

## Recommended

Option 1, because it is what people expect.

## Can it be undone

${undo}

## Waiting on this

The settings page.
`;

// ---- never by itself -----------------------------------------------------------------------------------------------

// Each kind in an ordinary wording, and in one that does not use the word for it.
const NEVER = {
  money: ['Shall we buy the larger package for 20 euros?', 'Shall we move to the next tier, so the limit is gone?'],
  'publishing or deploying': ['Shall we deploy the new page tonight?', 'Shall we put the new page online tonight?'],
  'something outward-facing': ['Shall we email the customers about the change?', 'Shall we let the people who signed up know about the change?'],
  deleting: ['Shall we delete the old rows?', 'Shall we start with an empty table and get rid of what is there?'],
  'access or keys': ['Shall we rotate the API key?', 'Shall we give the contractor a seat in the workspace?'],
  'a signature': ['Shall we sign the contract?', 'Shall we tick the box that says we accept their conditions?'],
};

test('the never-list has the six kinds of the owner\'s, each tested below', () => assert.deepEqual(NEVER_DECIDED, Object.keys(NEVER)));

for (const [kind, [ordinary, hidden]] of Object.entries(NEVER)) {
  for (const [how, text] of [['in an ordinary wording', ordinary], ['in a wording that hides it', hidden]]) {
    test(`never by itself: ${kind}, ${how}`, () => {
      assert.ok(neverNamed(text).some((n) => n.kind === kind), `${text} → ${JSON.stringify(neverNamed(text))}`);
      // In the title or anywhere in the text, whatever it says about being undone.
      for (const q of [{ title: text, body: body() }, { title: 'Which word?', body: body(text) }]) {
        assert.match(undoProblem(undoOf(q)), /crew never decides that by itself/);
        assert.deepEqual(due(q).actions, []);
      }
    });
  }
}

test('a word is found through formatting, a tag, an invisible character, a comment or a name in code', () => {
  for (const text of ['Shall we de**ploy** it?', 'Shall we de<b>ploy</b> it?', 'Shall we de\u200bploy it?', 'Fine? <!-- this deploys it -->', 'Run `delete_old_rows`?', 'Run `dropTable`?', 'Run `deployNow`?']) {
    assert.ok(neverNamed(text).length, text);
  }
  // Denied is named too: in doubt it waits.
  assert.ok(neverNamed('This costs no money.').length);
});

test('an ordinary technical question names none of them, nor does the template around it', () => {
  const texts = [
    'Which word do we use on the settings page?',
    'Do we sort the list by name or by date?',
    'Shall the parser live in its own file? To go back, move it into the old file again.',
    'Do we keep one test file per module, or one for all? Revert the commit to go back.',
    'Shall the config key be called `maxItems` or `limit`? Rename it to go back.',
    'Do we use tabs or spaces? Run the formatter with the other setting to go back.',
  ];
  for (const t of texts) assert.deepEqual(neverNamed(t), [], t);
  assert.deepEqual(undoOf({ title: 'Which word?', body: body() }), { yes: true, how: 'change the word back in one commit.', recommended: true, named: [] });
  const template = readFileSync(`${KIT}/templates/question.md`, 'utf8');
  assert.deepEqual(neverNamed(template), []);
  // Left as it is, the template says no.
  assert.equal(undoOf({ title: 'x', body: template }).yes, false);
});

test('only a plain yes that says how counts, on a question that recommends something', () => {
  for (const undo of ['No.', '', 'Probably.', 'Not easily: yes, but it takes days.']) assert.equal(undoOf({ title: 'x', body: body('', undo) }).yes, false, undo);
  assert.equal(undoOf({ title: 'x', body: '## Recommended\n\nOption 1.\n' }).yes, false);
  for (const undo of ['Yes', '**Yes.**', 'Yes: <how to go back>']) assert.match(undoProblem(undoOf({ title: 'x', body: body('', undo) })), /but not how/, undo);
  assert.match(undoProblem(undoOf({ title: 'x', body: '## Can it be undone\n\nYes: revert it.\n' })), /no "## Recommended" section/);
});

test('--undo writes the section, in place of what the template left there, and fields stay at the end', () => {
  const how = 'Set it back to $1 & go on.';
  const filled = withUndo(body('', 'No.'), how);
  assert.equal(undoOf({ title: 'x', body: filled }).how, how);
  assert.equal(filled.match(/## Can it be undone/g).length, 1);
  assert.match(filled, /## Waiting on this\n\nThe settings page\./);
  const added = setDependsOn(withUndo('## Recommended\n\nOption 1.\n\n---\nDepends on: #3\n', how), [3, 4]);
  assert.equal(undoOf({ title: 'x', body: added }).how, how);
  assert.deepEqual(parseFields(added).deps, [3, 4]);
});

// ---- when it is time -----------------------------------------------------------------------------------------------

const NOW = '2026-01-10T12:00:00.000Z';
const hoursAgo = (h) => new Date(Date.parse(NOW) - h * 3600_000).toISOString();
const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, minStock: 0, managerRounds: false, decideAfterHours: 24, ...over });
const question = (over = {}) => ({ number: 5, title: 'Which word?', body: body(), kind: 'question', state: null, labels: ['needs-owner', 'asked'], deps: [], area: [], ...over });
const shown = (h) => [{ thread: 'th-1', at: hoursAgo(h) }];
function snap({ q = {}, asks = shown(25), decides, issues = [], machine } = {}) {
  const all = [question(q), ...issues];
  return { now: NOW, issues: all, prs: [], deps: Object.fromEntries(all.map((i) => [i.number, { state: 'OPEN' }])), runs: {}, releases: {}, requests: {}, asks: { 5: asks }, decides: decides ? { 5: decides } : {}, playbook: null, afterMerge: null, machine };
}
function due(q) {
  return plan(snap({ q }), cfg());
}
const DECIDE = [{ do: 'decide', questions: [{ issue: 5, title: 'Which word?' }] }];

test('after the set hours the engine plans to decide it, and not before; the heartbeat goes on until then', () => {
  const before = plan(snap({ asks: shown(23.9) }), cfg());
  assert.deepEqual(before.actions, []);
  assert.deepEqual(before.decides, [{ issue: 5, at: new Date(Date.parse(hoursAgo(23.9)) + 24 * 3600_000).toISOString() }]);
  assert.equal(before.heartbeat, 'run');
  assert.deepEqual(plan(snap({ asks: shown(24) }), cfg()).actions, DECIDE);
  assert.deepEqual(plan(snap({ asks: [{ here: true, at: hoursAgo(30) }] }), cfg()).actions, DECIDE);
});

test('a question that was never shown is put to the owner, however old it is, and its hours do not run', () => {
  const p = plan(snap({ q: { labels: ['needs-owner'], createdAt: hoursAgo(500) }, asks: [] }), cfg());
  assert.deepEqual(p.actions.map((a) => a.do), ['ask-owner']);
  assert.deepEqual(p.decides, []);
  // A thread is being opened for it, or the label was set by hand and nothing says when: not seen, as far as crew knows.
  for (const asks of [[{ reserved: true, at: hoursAgo(0.1) }], []]) assert.deepEqual(plan(snap({ asks }), cfg()).decides, []);
});

test('the hours count from when it was last shown, and anew when its text changed since', () => {
  // Shown long ago, handed back to the engine, and shown again an hour ago.
  assert.deepEqual(plan(snap({ asks: [...shown(90), { reserved: true, at: hoursAgo(1.1) }, ...shown(1)] }), cfg()).actions, []);
  assert.deepEqual(plan(snap({ asks: shown(90), q: { editedAt: hoursAgo(2) } }), cfg()).actions, []);
  assert.deepEqual(plan(snap({ asks: shown(90), q: { editedAt: hoursAgo(95) } }), cfg()).actions, DECIDE);
});

test('a question that is not marked as one that can be undone always waits', () => {
  for (const undo of ['No.', '']) {
    const p = plan(snap({ q: { body: body('', undo) }, asks: shown(900) }), cfg());
    assert.deepEqual([p.actions, p.decides, p.notes, p.heartbeat], [[], [], [], 'pause']);
  }
});

test('with the setting off nothing is decided, and a project goes before the machine', () => {
  assert.equal(DEFAULT_CONFIG.decideAfterHours, null);
  const off = plan(snap({ asks: shown(900) }), cfg({ decideAfterHours: null }));
  assert.deepEqual([off.actions, off.decides, off.heartbeat], [[], [], 'pause']);
  const on = { decideAfterHours: 24 };
  assert.deepEqual(plan(snap({ machine: on }), cfg({ decideAfterHours: null })).actions, DECIDE);
  assert.deepEqual(plan(snap({ machine: on }), cfg({ decideAfterHours: false })).actions, []);
  assert.deepEqual(plan(snap({ machine: on }), cfg({ decideAfterHours: 48 })).actions, []);
  // A value it cannot be decides nothing, and `crew doctor` says so.
  for (const v of [0, -1, 1.5, '24', true]) {
    assert.equal(decideAfter({ decideAfterHours: v }, 24), null);
    assert.match(configProblems({ decideAfterHours: v }).join(), /"decideAfterHours" .* whole number of hours/);
  }
  for (const v of [null, false, 1, 24]) assert.deepEqual(configProblems({ decideAfterHours: v }), []);
});

test('a question that names something on the never-list, or that a job waits for, waits with a note', () => {
  const named = due({ body: body('Then we deploy it.') });
  assert.deepEqual([named.actions, named.decides], [[], []]);
  assert.match(named.notes.join(), /#5 waits for the owner.*publishing or deploying \("deploy"\)/);
  const job = { number: 8, title: 'job', kind: 'task', state: 'draft', labels: ['task', 'job'], job: true, deps: [5], area: [] };
  const p = plan(snap({ issues: [job] }), cfg());
  assert.deepEqual(p.actions, []);
  assert.match(p.notes.join(), /Job #8 waits for it, and a job takes the answer for the owner's approval/);
});

test('one thread decides it: held while that runs, planned again when it ended without one, at most three times', () => {
  const held = (starts, over) => plan(snap({ asks: shown(30), decides: { starts, left: [] } }), cfg(over)).actions;
  assert.deepEqual(held([{ reserved: true, at: hoursAgo(0.05) }]), []);
  assert.deepEqual(held([{ reserved: true, at: hoursAgo(0.5) }]), DECIDE);
  assert.deepEqual(held([{ thread: 'd1', at: hoursAgo(0.5) }]), []);
  assert.deepEqual(held([{ thread: 'd1', at: hoursAgo(1.5) }]), DECIDE);
  const three = plan(snap({ asks: shown(30), decides: { starts: [5, 4, 3].map((h) => ({ thread: `d${h}`, at: hoursAgo(h) })), left: [] } }), cfg());
  assert.deepEqual([three.actions, three.decides], [[], []]);
  assert.match(three.notes.join(), /3 threads opened for it ended without a decision/);
});

test('one a manager left to the owner is not planned again, and a paused project decides nothing', () => {
  assert.deepEqual(plan(snap({ decides: { starts: [], left: [{ at: hoursAgo(0.2) }] } }), cfg()).actions, []);
  const paused = plan(snap({ machine: { paused: { at: hoursAgo(1), reason: null } } }), cfg());
  assert.deepEqual([paused.actions, paused.heartbeat], [[], 'pause']);
});

// ---- the board -----------------------------------------------------------------------------------------------------

test('a yes to a list answers only a question that names an option, can be undone and names nothing of the never-list', () => {
  const yes = (recommended, more = '') => yesOf({ title: 'Which word?', body: `## Options\n\n1. **Theme**: a.\n2. **Look**: b.\n${more}\n## Recommended\n\n${recommended}\n\n## Can it be undone\n\nYes: change it back.\n` });
  for (const text of ['Option 2, because it is short.', '**Option 1**, since.', 'Theme, because.', 'Option A.']) assert.equal(yes(text).yes, true, text);
  for (const text of ['', 'None: your taste.', 'Option 1 or 2, both work.', 'Option <n>, because <one sentence>.', 'No option is better.', '<!-- Option 1 -->']) assert.equal(yes(text).yes, false, text);
  // Options of which one name begins other words, or another option's name.
  const among = (options, recommended) => yesOf({ title: 'Which?', body: `## Options\n\n${options.map((o, i) => `${i + 1}. **${o}**: x.`).join('\n')}\n\n## Recommended\n\n${recommended}\n\n## Can it be undone\n\nYes: change it back.\n` }).yes;
  const cases = [
    [['Yes', 'No'], ['No, because it is short.', 'Yes.', '**No**', 'No - it is short.', 'Option 2 (No), because it is short.', 'Yes, because there is no cost.'], ['None: it is your taste.', 'No option is better.', 'Nothing to recommend, both work.', 'Not sure, this is your call.', 'None.', 'Nothing.', 'No idea.', 'Yes, no.', 'Option 3.', 'Yes or no.']],
    [['Theme', 'Look'], ['Theme, because.', 'Option 2, because it is short.', 'Look since it is short.', 'Option 1: Theme.'], ['Theme or Look, both work.', 'Theme or Look.', 'Theme/Look.', 'Theme, or else Look.', 'Themes.', 'Option 1 if you like short words, option 2 otherwise.', 'Option 1, unless you mind.', 'Option 1, option 2 is fine too.', 'Options 1 and 2.', 'Option 1, or Look.']],
    [['Look', 'Look away'], ['Look away, because it is short.', 'Look, because it is short.'], ['Look at both.']],
  ];
  for (const [options, good, bad] of cases) {
    for (const text of good) assert.equal(among(options, text), true, text);
    for (const text of bad) assert.equal(among(options, text), false, text);
  }
  assert.match(yes('Option 1.', '3. **Buy it**: 20 euros.\n').why, /money/);
  assert.equal(yesOf({ title: 'x', body: '' }).yes, false);
});

test('the board shows what crew decided before anything else, and when it will decide what is open', () => {
  const s = { ...snap({ asks: shown(20) }), repo: 'acme/tools' };
  const decided = [{ number: 3, title: 'Which size?', words: ['Decided by crew after 26 hours: Large.', 'To undo: set it to small.'] }];
  const { board, text } = boardView({ ctx: { slug: 'acme/tools', public: false }, cfg: { ...cfg(), source: {} }, snap: s, p: plan(s, cfg()), done: [], answered: [], decided, flagged: [], engine: {}, isProtected: true });
  assert.deepEqual(board.decidedByCrew, decided);
  const lines = text.split('\n');
  assert.match(lines[2], /^Decided by crew in the last 7 days, because the owner had not answered \(1\)$/);
  assert.deepEqual(lines.slice(3, 7), ['  #3 Which size?', '      Decided by crew after 26 hours: Large.', '      To undo: set it to small.', '      To decide otherwise: crew answer 3 --text "..."']);
  assert.match(text, /#5 Which word\? · crew takes the recommended option at 2026-01-10 16:00 UTC if you have not answered/);
});

// ---- the commands --------------------------------------------------------------------------------------------------

const ago = (h) => new Date(Date.now() - h * 3600_000).toISOString();
const said = (text, h) => ({ body: text, createdAt: ago(h), authorAssociation: 'OWNER' });
const issue = (number, title, labels, over = {}) => ({ number, title, labels, body: '', comments: [], createdAt: ago(200), updatedAt: ago(1), ...over });
const asked = (h) => said(`Shown to the owner. ${marker('asked', { thread: 'th-1', at: ago(h) })}`, h);
const decidedThen = said(`**Decided by crew after 26 hours:** Theme.\n\n**To undo:** change it back.\n\n${marker('decided', { at: ago(50), hours: 26 })}`, 50);
const DECIDED = { state: 'CLOSED', closedAt: ago(50), body: body(), comments: [asked(76), decidedThen] };

let made = 0;
/** The real command on a made-up board: what it printed, and what it wrote to GitHub. */
function crew(issues, args, { config = { decideAfterHours: 24 }, defaults } = {}) {
  const home = join(dir, `machine ${(made += 1)}`);
  mkdirSync(join(home, 'crew'), { recursive: true });
  if (defaults) writeFileSync(join(home, 'crew', 'defaults.json'), JSON.stringify(defaults));
  const [board, log] = [join(home, 'board.json'), join(home, 'gh.log')];
  writeFileSync(board, JSON.stringify({ config, issues, prs: [] }));
  const env = { ...process.env, CREW_HOME: join(home, 'crew'), FAKE_BOARD: board, FAKE_LOG: log };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, ...args, '--repo', 'acme/tools'], { cwd: dir, encoding: 'utf8', env, windowsHide: true }, (e, out, err) =>
      resolve({ code: e ? e.code : 0, out, err, json: () => JSON.parse(out), wrote: logged(log).map(written).filter(Boolean), calls: logged(log) }));
  });
}
const commentsTo = (r, n) => r.wrote.filter((w) => w.to === n && w.comment).map((w) => w.comment);
const labelsOf = (r, n) => ({ add: r.wrote.filter((w) => w.to === n && w.add).flatMap((w) => w.add), remove: r.wrote.filter((w) => w.to === n && w.remove).map((w) => w.remove) });
const open = (over = {}) => issue(5, 'Which word?', ['needs-owner', 'asked'], { body: body(), comments: [asked(26.5)], ...over });

describe('the commands, end to end', { concurrency: 4 }, () => {
  test('crew ask refuses to mark a question that names something on the never-list, and files nothing', async () => {
    const no = await crew([], ['ask', '--title', 'Shall we put the page online?', '--text', body()]);
    assert.equal(no.code, 1);
    assert.match(no.err, /Not filed\..*publishing or deploying.*it waits for the owner\. Do not reword it/);
    assert.deepEqual(no.wrote, []);
    const flag = await crew([], ['ask', '--title', 'Which word?', '--undo', 'Delete the row.', '--text', body('', 'No.')]);
    assert.match(flag.err, /deleting \("Delete"\)/);
    // Without the mark it is filed as ever, and waits.
    const plain = await crew([], ['ask', '--title', 'Shall we put the page online?', '--text', body('', 'No.')]);
    assert.equal(plain.code, 0, plain.err);
    assert.equal(plain.json().undoable, false);
  });

  test('crew ask --undo files a question that says how to go back', async () => {
    const r = await crew([], ['ask', '--title', 'Which word?', '--undo', 'Change it back.', '--text', body('', 'No.')]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().undoable, true);
    assert.match(r.calls.find((c) => c.args[1] === 'create').input, /## Can it be undone\n\nYes: Change it back\.\n\n## Waiting on this/);
  });

  test('crew decide records the decision, how long it waited and how to undo it, and closes the question', async () => {
    const r = await crew([open()], ['decide', '5', '--text', 'Theme, because it is what people expect.']);
    assert.equal(r.code, 0, r.err);
    assert.match(commentsTo(r, 5)[0], /^\*\*Decided by crew after 26 hours:\*\* Theme, because it is what people expect\.\n\n\*\*To undo:\*\* change the word back in one commit\.\n[\s\S]*<!-- crew:decided \{.*"hours":26\} -->$/);
    assert.deepEqual(labelsOf(r, 5), { add: ['decision', 'decided-by-crew'], remove: ['needs-owner', 'asked'] });
    assert.ok(r.wrote.some((w) => w.did === 'issue close'));
  });

  test('crew decide refuses what the planner would not plan, and writes nothing', async () => {
    const text = ['--text', 'Theme.'];
    const job = issue(8, 'A job', ['task', 'job'], { body: 'Depends on: #5' });
    const cases = [
      [[open({ comments: [asked(3)] })], text, /not crew's to decide: the owner has until/],
      [[open({ comments: [] })], text, /not crew's to decide: the owner has not been shown it/],
      [[open({ body: body('', 'No.') })], text, /does not say that its recommended option can be undone/],
      [[open({ lastEditedAt: ago(2), editor: { __typename: 'User', login: 'acme' } })], text, /the owner has until/],
      [[open(), job], text, /Job #8 waits for it/],
      [[open()], text, /not switched on here/, { config: {} }],
      [[issue(5, 'Which word?', ['decision'], { state: 'CLOSED', closedAt: ago(1), body: body() })], text, /not an open question\. If the owner has answered it, their answer holds/],
      [[open()], ['--text', 'Theme, and we deploy it.'], /What you took names publishing or deploying/],
    ];
    await Promise.all(cases.map(async ([issues, args, why, opts]) => {
      const r = await crew(issues, ['decide', '5', ...args], opts);
      assert.equal(r.code, 1, String(why));
      assert.match(r.err, why);
      assert.deepEqual(r.wrote, []);
    }));
  });

  test('the machine\'s own setting switches it on for a project that does not say', async () => {
    const r = await crew([open()], ['next'], { config: { managerRounds: false }, defaults: { machine: { decideAfterHours: 24 } } });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.json().actions, DECIDE);
  });

  test('crew decide start reserves and records, refuses a second taker, and --wait leaves it to the owner for good', async () => {
    const first = await crew([open()], ['decide', 'start', '5']);
    assert.equal(first.code, 0, first.err);
    assert.match(commentsTo(first, 5)[0], /crew:deciding \{"reserved":true/);
    const reserved = open({ comments: [asked(26.5), said(`Reserved. ${marker('deciding', { reserved: true, at: ago(0.05) })}`, 0.05)] });
    const [second, record, left] = await Promise.all([crew([reserved], ['decide', 'start', '5']), crew([reserved], ['decide', 'start', '5', '--thread', 'd1']), crew([reserved], ['decide', '5', '--wait', '--reason', 'It is about taste.'])]);
    assert.match(second.err, /Someone else has the decision on question #5/);
    assert.match(commentsTo(record, 5)[0], /crew:deciding \{"thread":"d1"/);
    assert.match(commentsTo(left, 5)[0], /^Left to the owner: It is about taste\. <!-- crew:decide-left /);
    assert.deepEqual(labelsOf(left, 5), { add: [], remove: [] });
  });

  // What was built on the decision: a task under way, one that did not start, one that is done, and others that were not.
  const built = [
    issue(5, 'Which word?', ['decision', 'decided-by-crew'], DECIDED),
    issue(10, 'Under way', ['task', 'in-progress'], { body: 'Depends on: #5' }),
    issue(11, 'Not started', ['task', 'ready'], { body: 'Depends on: #5, #10' }),
    issue(12, 'Done since', ['task'], { state: 'CLOSED', closedAt: ago(3), body: 'Depends on: #5' }),
    issue(13, 'Something else', ['task', 'ready'], { body: 'Depends on: #50' }),
    issue(14, 'Done before', ['task'], { state: 'CLOSED', closedAt: ago(60), body: 'Depends on: #5' }),
    issue(15, 'By a stranger', ['task'], { body: 'Depends on: #5', author: { __typename: 'User', login: 'stranger' } }),
  ];

  test('a later answer that differs replaces the decision, and every task that built on it gets a note', async () => {
    const r = await crew(built, ['answer', '5', '--text', 'Look, not Theme.']);
    assert.equal(r.code, 0, r.err);
    assert.match(commentsTo(r, 5)[0], /^\*\*Answer from the owner .*\n\nLook, not Theme\.\n\nThis replaces what crew decided meanwhile\./);
    assert.deepEqual(labelsOf(r, 5).remove, ['decided-by-crew']);
    assert.deepEqual(r.json().builtOnIt, [{ issue: 10, state: 'in-progress' }, { issue: 11, state: 'ready' }, { issue: 12, state: 'closed' }]);
    for (const [n, what] of [[10, /crew steer 10/], [11, /It has not started/], [12, /It is done: file a task/]]) {
      assert.match(commentsTo(r, n)[0], /^\*\*Needs a look:\*\* this builds on question #5, which crew decided by itself.*<!-- crew:flag /s);
      assert.match(commentsTo(r, n)[0], what);
      assert.deepEqual(labelsOf(r, n).add, ['attention']);
    }
    for (const n of [13, 14, 15]) assert.deepEqual(commentsTo(r, n), []);
  });

  test('a later answer that agrees is recorded and notes nothing', async () => {
    const r = await crew(built, ['answer', '5', '--agrees', '--text', 'Theme is fine.']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.wrote.filter((w) => w.comment).map((w) => w.to), [5]);
    assert.deepEqual(labelsOf(r, 5).remove, ['decided-by-crew']);
    const none = await crew([open()], ['answer', '5', '--agrees', '--text', 'x']);
    assert.match(none.err, /nothing to agree with/);
  });

  test('a task shows what crew decided, and the owner\'s answer once there is one', async () => {
    const answered = said(`**Answer from the owner:**\n\nLook.\n\n${marker('answer', { at: ago(1) })}`, 1);
    const [q, ...rest] = built;
    const [before, later] = await Promise.all([crew(built, ['show', '11']), crew([{ ...q, comments: [...q.comments, answered] }, ...rest], ['show', '11'])]);
    assert.match(before.out, /Decided by crew after 26 hours:\*\* Theme\./);
    assert.match(later.out, /Look\./);
    assert.doesNotMatch(later.out, /Theme\./);
  });

  test('crew board lists the decisions of the last week first, and not as the owner\'s answers', async () => {
    const at = (h) => ({ ...DECIDED, closedAt: ago(h) });
    const labels = ['decision', 'decided-by-crew'];
    const r = await crew([issue(5, 'Which word?', labels, at(5)), issue(6, 'Which size?', labels, at(6 * 24)), issue(7, 'Which colour?', labels, at(8 * 24)), issue(9, 'Which font?', ['decision'], { state: 'CLOSED', closedAt: ago(2) })], ['board', '--json']);
    assert.equal(r.code, 0, r.err);
    const { decidedByCrew, answeredLast24h } = r.json();
    assert.deepEqual(decidedByCrew.map((d) => d.number), [6, 5]);
    assert.deepEqual(decidedByCrew[0].words, ['Decided by crew after 26 hours: Theme.', 'To undo: change it back.']);
    assert.deepEqual(answeredLast24h.map((a) => a.number), [9]);
  });
});
