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
  assert.match(engine, /crew after-merge done --sha <sha> --result failed --note "the agent stopped"/);
  const role = readFileSync(`${KIT}/roles/after-merge.md`, 'utf8');
  assert.match(role, /crew after-merge done/);
  assert.match(role, /crew flag playbook --note/);
  // A step the playbook directs into another folder is done there; only working in other folders is ruled out.
  assert.match(role, /When a step itself names another folder/);
});
