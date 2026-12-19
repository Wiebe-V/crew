import assert from 'node:assert/strict';
import { test } from 'node:test';
import { briefProblems, marker, parseFields, readMarkers, sections, setDependsOn, slugify, stripMarkers } from '../lib/model.mjs';
import { withPointer } from '../lib/setup.mjs';

test('reads dependencies and areas in the forms people write them', () => {
  assert.deepEqual(parseFields('## Goal\nx\n\n---\nDepends on: #12, #15\nArea: API, web\n'), { deps: [12, 15], area: ['api', 'web'] });
  assert.deepEqual(parseFields('- **Depends on:** #3 and #3 again\n- **Area:** render'), { deps: [3], area: ['render'] });
  assert.deepEqual(parseFields('**Depends on**: none\nArea: —'), { deps: [], area: [] });
  assert.deepEqual(parseFields('nothing here, though it mentions #9'), { deps: [], area: [] });
  assert.deepEqual(parseFields(undefined), { deps: [], area: [] });
});

test('sets the dependency line, replacing or appending', () => {
  assert.equal(setDependsOn('a\nDepends on: #1\nb', [1, 4]), 'a\nDepends on: #1, #4\nb');
  assert.equal(setDependsOn('- **Depends on:** none', [7]), '- **Depends on:** #7');
  assert.equal(setDependsOn('just text', [2]), 'just text\n\nDepends on: #2\n');
  assert.deepEqual(parseFields(setDependsOn('x', [])).deps, []);
});

test('a brief needs a goal and checkable acceptance criteria', () => {
  const good = '## Goal\nShip it.\n\n## Acceptance criteria\n- [ ] it works\n\n---\nDepends on: none';
  assert.deepEqual(briefProblems(good), []);
  assert.equal(briefProblems('## Goal\n\n## Acceptance criteria\n- [ ] x').length, 1);
  assert.match(briefProblems('## Goal\nx\n## Acceptance criteria\nit should work')[0], /no checklist item/);
  assert.equal(briefProblems('do the thing').length, 2);
});

test('markers round-trip through comments and are hidden from readers', () => {
  const body = `A worker has started. ${marker('run', { role: 'worker', ref: 'abc' })}`;
  const comments = [
    { body: `later ${marker('run', { role: 'rework', sha: 'f00' })}`, createdAt: '2026-01-02T00:00:00Z', authorAssociation: 'OWNER' },
    { body, createdAt: '2026-01-01T00:00:00Z', authorAssociation: 'COLLABORATOR' },
    { body: 'a person wrote this', createdAt: '2026-01-03T00:00:00Z', authorAssociation: 'MEMBER' },
    { body: '<!-- crew:run {broken -->', createdAt: '2026-01-04T00:00:00Z', authorAssociation: 'OWNER' },
    // Anyone can comment on a public issue. A marker from outside the project is not believed.
    { body: marker('run', { role: 'worker', ref: 'forged' }), createdAt: '2026-01-05T00:00:00Z', authorAssociation: 'NONE' },
    { body: marker('run', { role: 'worker', ref: 'forged' }), createdAt: '2026-01-06T00:00:00Z', authorAssociation: 'CONTRIBUTOR' },
    { body: marker('run', { role: 'worker', ref: 'forged' }), createdAt: '2026-01-07T00:00:00Z' },
  ];
  const runs = readMarkers(comments, 'run');
  assert.deepEqual(runs.map((r) => r.role), ['worker', 'rework']);
  assert.equal(runs[0].at, '2026-01-01T00:00:00Z');
  assert.deepEqual(readMarkers(comments, 'verdict'), []);
  assert.equal(stripMarkers(body), 'A worker has started.');
});

test('a marker that records its own time keeps it', () => {
  const [run] = readMarkers([{ body: marker('run', { role: 'worker', at: '2026-05-05T00:00:00Z' }), createdAt: '2026-01-01T00:00:00Z', authorAssociation: 'OWNER' }], 'run');
  assert.equal(run.at, '2026-05-05T00:00:00Z');
});

test('splits a playbook into its sections', () => {
  const s = sections('intro\n\n## Everyone\nrule a\n\n## After a merge\nrun deploy\n\n## Engine\n');
  assert.deepEqual(s, { everyone: 'rule a', 'after a merge': 'run deploy', engine: '' });
});

test('branch slugs are short and plain', () => {
  assert.equal(slugify('Add `crew doctor`: check the setup!'), 'add-crew-doctor-check-the-setup');
  assert.equal(slugify('Één déjà vu'), 'een-deja-vu');
  assert.ok(slugify('x'.repeat(100)).length <= 40);
  assert.equal(slugify('!!!'), 'task');
});

test('the AGENTS.md pointer is added once and refreshed in place', () => {
  const fresh = withPointer(null);
  assert.match(fresh, /^# AGENTS\.md/);
  const added = withPointer('# My project\n\nRules.\n');
  assert.match(added, /^# My project\n\nRules\.\n\n<!-- crew:start -->/);
  assert.equal(withPointer(added), added);
  const stale = added.replace('GitHub issues are the tasks', 'old words');
  assert.equal(withPointer(stale), added);
  assert.equal(added.match(/crew:start/g).length, 1);
});

test('the AGENTS.md pointer keeps CRLF line endings', () => {
  const crlf = (s) => s.replace(/\n/g, '\r\n');
  const onlyCrlf = (s) => assert.ok(!/(^|[^\r])\n/.test(s), 'every line ending is CRLF');
  const current = crlf(withPointer('# My project\n\nRules.\n'));
  assert.equal(withPointer(current), current);
  const added = withPointer(crlf('# My project\n\nRules.\n'));
  onlyCrlf(added);
  assert.equal(added, current);
  const stale = current.replace('GitHub issues are the tasks', 'old words');
  const refreshed = withPointer(stale);
  onlyCrlf(refreshed);
  assert.equal(refreshed, current);
});
