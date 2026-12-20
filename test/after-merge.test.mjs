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
