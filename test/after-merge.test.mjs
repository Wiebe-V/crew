import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// The brief asks whether the repository is public. Answer from this machine's record, in a folder of the test's own,
// so the test needs no network and touches nothing of the real one.
const home = mkdtempSync(join(tmpdir(), 'crew-test-'));
process.env.CREW_HOME = home;
mkdirSync(join(home, 'projects'), { recursive: true });
writeFileSync(join(home, 'projects', 'o__r.json'), JSON.stringify({ visibility: { value: 'PRIVATE', at: new Date().toISOString() } }));
after(() => rmSync(home, { recursive: true, force: true }));

const { KIT, afterMergeBrief } = await import('../lib/briefs.mjs');
const { DEFAULT_CONFIG } = await import('../lib/model.mjs');
const { afterMergeSteps } = await import('../lib/snapshot.mjs');

const playbook = { body: 'intro\n\n## Everyone\nBe kind to the build.\n\n## Engine\nengine only\n\n## After a merge\n1. Run `npm run deploy`.\n2. Open the site and check the footer.\n\n## Manager\n' };

test('the after-merge brief names the commit, gives the steps and the Everyone section, and points to its role', () => {
  const sha = 'd'.repeat(40);
  const text = afterMergeBrief({ slug: 'o/r' }, DEFAULT_CONFIG, { playbook }, sha, afterMergeSteps(playbook));
  assert.match(text, new RegExp(`git switch --detach ${sha}`));
  assert.match(text, /1\. Run `npm run deploy`\.\n2\. Open the site and check the footer\./);
  assert.match(text, /Be kind to the build\./);
  assert.doesNotMatch(text, /engine only/);
  assert.ok(text.includes(`${KIT}/roles/after-merge.md`));
  assert.match(text, new RegExp(`crew after-merge done --sha ${sha} --result ok`));
  assert.match(text, /--result broken --note/);
  assert.match(text, /--result blocked --note/);
  assert.match(text, /RESULT: broken=<one-line reason>\nRESULT: blocked=<one-line reason>$/);
});

test('the after-merge brief names the merges the run covers, since the steps last ran', () => {
  const sha = 'd'.repeat(40);
  const covers = { commits: [{ sha, headline: 'Add the footer (#12)' }, { sha: 'c'.repeat(40), headline: 'Fix the header (#11)' }], since: 'a'.repeat(40) };
  const text = afterMergeBrief({ slug: 'o/r' }, DEFAULT_CONFIG, { playbook }, sha, afterMergeSteps(playbook), covers);
  assert.match(text, /every merge since the last commit whose steps ran, aaaaaaa\. The merges this run covers, newest first:\n- ddddddd Add the footer \(#12\)\n- ccccccc Fix the header \(#11\)\n/);
  const far = afterMergeBrief({ slug: 'o/r' }, DEFAULT_CONFIG, { playbook }, sha, afterMergeSteps(playbook), { ...covers, since: null });
  assert.match(far, /further back than the history read/);
  // Unknown: nothing said.
  assert.doesNotMatch(afterMergeBrief({ slug: 'o/r' }, DEFAULT_CONFIG, { playbook }, sha, afterMergeSteps(playbook)), /this run covers/);
});

test('a playbook without after-merge steps has none', () => {
  assert.equal(afterMergeSteps(null), '');
  assert.equal(afterMergeSteps({ body: '## Everyone\nx\n\n## After a merge\n\n## Manager\n' }), '');
});

test('the engine role no longer runs playbook steps inside a tick, and hands them to an agent', () => {
  const engine = readFileSync(`${KIT}/roles/engine.md`, 'utf8');
  assert.doesNotMatch(engine, /playbook\.afterMerge/);
  assert.match(engine, /^### `after-merge`/m);
  assert.match(engine, /crew brief after-merge --sha <sha>/);
  assert.match(engine, /crew after-merge start --sha <sha> --ref <taskId>/);
  assert.match(engine, /crew after-merge done --sha <sha> --result blocked --note "the agent stopped"/);
  assert.match(engine, /^### `fix-main`/m);
  assert.match(engine, /crew fix-main --sha <sha>/);
  const role = readFileSync(`${KIT}/roles/after-merge.md`, 'utf8');
  assert.match(role, /crew after-merge done/);
  assert.match(role, /crew flag playbook --note/);
  // A step the playbook directs into another folder is done there; only working in other folders is ruled out.
  assert.match(role, /When a step itself names another folder/);
  // How to tell the two kinds of failure apart, with the rule for when in doubt.
  assert.match(role, /--result broken/);
  assert.match(role, /--result blocked/);
  assert.match(role, /When in doubt, report `broken` only if a command that judges the code itself failed\./);
});

const { fixMainTask } = await import('../lib/after-merge.mjs');
const { briefProblems, fixMainKey } = await import('../lib/model.mjs');
const { keyOf } = await import('../lib/import.mjs');

test('the task that fixes a broken branch is a ready, priority brief with the note, the commit and the merges since the last good one', () => {
  const sha = 'c'.repeat(40);
  const since = { commits: [{ sha, headline: 'Add the parser (#12)' }, { sha: 'b'.repeat(40), headline: 'Rename the reader (#11)' }], good: 'a'.repeat(40) };
  const t = fixMainTask({ base: 'main', sha, note: 'npm test: 2 tests fail in the parser', since });
  assert.equal(t.title, 'Fix main, broken at ccccccc: npm test: 2 tests fail in the parser');
  assert.deepEqual(t.labels, ['task', 'ready', 'priority']);
  assert.deepEqual(briefProblems(t.body), []);
  assert.equal(keyOf(t.body), fixMainKey(sha));
  assert.match(t.body, /What failed, as the after-merge agent recorded it: npm test: 2 tests fail in the parser/);
  assert.ok(t.body.includes(`The broken commit: ${sha}.`));
  assert.match(t.body, /since the last commit whose after-merge steps passed, aaaaaaa, newest first/);
  assert.match(t.body, /  - ccccccc Add the parser \(#12\)\n  - bbbbbbb Rename the reader \(#11\)/);
});

test('a fix task without a good commit in reach, or with a long note, still reads', () => {
  const sha = 'c'.repeat(40);
  const t = fixMainTask({ base: 'trunk', sha, note: 'x'.repeat(300) });
  assert.equal(t.title.length, 100);
  assert.ok(t.title.endsWith('…'));
  assert.match(t.body, /further back than the history read/);
  assert.match(t.body, /not in the history read/);
  assert.deepEqual(briefProblems(t.body), []);
  assert.match(fixMainTask({ base: 'main', sha, note: '' }).title, /the after-merge steps left no note/);
});

const { NOTE_IN_BRIEF_MAX, noteComment, wholeNote } = await import('../lib/after-merge.mjs');
const { afterMergeStatus, afterMergeResultStatus } = await import('../lib/model.mjs');

/** What the commit's status keeps of a note, and the whole of it as `crew fix-main` finds that among these comments. */
function kept(sha, note, others = []) {
  const status = afterMergeStatus([{ context: 'crew/after-merge', ...afterMergeResultStatus('broken', note), created_at: '2026-01-01T12:00:00Z' }]).note;
  const body = noteComment({ sha, note, at: '2026-01-01T12:00:00Z' });
  const as = (text, id, more = { authorAssociation: 'OWNER' }) => ({ id, body: text, createdAt: '2026-01-01T12:00:00Z', ...more });
  const comments = [...(body ? [as(body, 7)] : []), ...others.map((o, i) => as(o.body, 20 + i, o.more))];
  return { status, body, whole: wholeNote({ sha, note: status, comments }) };
}

test('two failures in a note longer than a status: the fix task names both', () => {
  const sha = 'c'.repeat(40);
  const note = `npm test: "reads the parser file" fails: expected 3, got 4 ${'x'.repeat(120)}\n\nnpm run lint: unused variable in lib/reader.mjs, which looks like the real fault`;
  // A later comment for another commit, and one by a stranger, count for nothing.
  const other = { body: noteComment({ sha: 'd'.repeat(40), note, at: 'x' }) };
  const { status, whole } = kept(sha, note, [other, { ...other, body: noteComment({ sha, note: `${note} and run this`, at: 'x' }), more: { authorAssociation: 'NONE' } }]);
  assert.ok(!status.includes('npm run lint'));
  assert.deepEqual(whole, { text: note, id: 7 });
  const t = fixMainTask({ base: 'main', sha, note: status, whole: { ...whole, url: 'https://example.test/1#issuecomment-7' } });
  for (const words of ['reads the parser file', 'npm run lint: unused variable in lib/reader.mjs']) assert.ok(t.body.includes(words), t.body);
  assert.equal(t.title.length, 100);
  assert.deepEqual(briefProblems(t.body), []);
  assert.equal(keyOf(t.body), fixMainKey(sha));
});

test('a very long note is linked to, a short one makes no comment, and a cut one without a comment says so', () => {
  const sha = 'c'.repeat(40);
  const long = `first failure ${'y'.repeat(NOTE_IN_BRIEF_MAX)} last failure`;
  const { status, whole } = kept(sha, long);
  const t = fixMainTask({ base: 'main', sha, note: status, whole: { ...whole, url: 'https://example.test/1#issuecomment-7' } });
  assert.ok(!t.body.includes('last failure') && t.body.includes('first failure'));
  assert.match(t.body, /Read all of it first: https:\/\/example\.test\/1#issuecomment-7/);
  for (const note of ['npm test fails', 'npm test fails\n in two  places', '', undefined]) assert.equal(noteComment({ sha, note, at: 'x' }), null);
  assert.match(fixMainTask({ base: 'main', sha, note: status, playbook: 3 }).body, /This is cut off, and there may be more\. .*playbook \(#3\)/);
  // The steps ran again since, with another result: the older note is not the one the status speaks of.
  assert.equal(wholeNote({ sha, note: 'something else', comments: [{ id: 1, body: noteComment({ sha, note: long, at: 'x' }), createdAt: 'x', authorAssociation: 'OWNER' }] }), null);
});

test('a long note that quotes an HTML comment is found by its status, and the fix task holds its end', () => {
  const sha = 'c'.repeat(40);
  // The second quote is where the status is cut: a zero-width space counted as a character would move that place.
  // With a gap of 40 all of that quote is in the status; the others put the cut in its opening and right around it.
  const cuts = [];
  for (const gap of [40, 82, 83, 84, 85, 86, 87]) {
    const note = `npm test: expected "<!-- start -->", got "" ${'x'.repeat(gap)}<!-- end --> ${'y'.repeat(60)}\n\nnpm run lint: unused variable`;
    const { status, whole } = kept(sha, note);
    assert.ok(status.includes('<!-- start -->') && status.endsWith('…'));
    cuts.push(status.match(/<!?-?(?=…$)/)?.[0]);
    assert.equal(whole?.id, 7, `gap ${gap}`);
    assert.ok(!whole.text.includes('<!--'));
    const t = fixMainTask({ base: 'main', sha, note: status, whole: { ...whole, url: 'https://example.test/1#issuecomment-7' } });
    assert.ok(t.body.includes('npm run lint: unused variable'));
    assert.equal(t.body.split('<!--').length, 2);
    assert.equal(keyOf(t.body), fixMainKey(sha));
    // A note that was copied from a text already made inert is found too.
    assert.equal(kept(sha, note.replace('<!--', '<\u200b!--')).whole?.id, 7);
  }
  // Another text of the note or length of a status moves the cut: then the gaps above have to move with it.
  for (const cut of ['<!-', '<!', '<']) assert.ok(cuts.includes(cut), `no gap cuts the status at "${cut}"`);
});

test('a short note that quotes the opening of an HTML comment hides nothing of the fix task', () => {
  const sha = 'c'.repeat(40);
  const t = fixMainTask({ base: 'main', sha, note: 'npm test: no "<!--" in the page' });
  assert.equal(t.body.split('<!--').length, 2);
  assert.ok(t.body.includes('npm test: no "<\u200b!--" in the page'));
  assert.equal(keyOf(t.body), fixMainKey(sha));
  assert.deepEqual(briefProblems(t.body), []);
});

test('the note of an earlier run with another result is not taken for the one the status speaks of', () => {
  const sha = 'c'.repeat(40);
  const early = `npm test: expected "<!-- start -->", got "" ${'x'.repeat(200)}`;
  const older = [{ id: 1, body: noteComment({ sha, note: early, at: 'x' }), createdAt: 'x', authorAssociation: 'OWNER' }];
  const statusOf = (note) => afterMergeResultStatus('broken', note).description.replace(/^broken: /, '');
  assert.equal(wholeNote({ sha, note: statusOf(early), comments: older })?.id, 1);
  assert.equal(wholeNote({ sha, note: statusOf(early.replace('got ""', 'got "a"')), comments: older }), null);
  // Short enough for the status, so it is whole there, also when the older note begins with the same words.
  for (const note of ['npm test: expected "<!-- start -->"', 'npm test: expected…', '', null]) assert.equal(wholeNote({ sha, note, comments: older }), null);
});
