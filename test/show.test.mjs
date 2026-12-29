// `crew show`, run for real against a made-up board (testing/fake-github.mjs).
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-show-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD } = await import('../testing/fake-github.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { marker } = await import('../lib/model.mjs');

const AT = '2026-01-01T12:00:00Z';
const folder = join(dir, 'a project');
mkdirSync(folder);
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/tools.git']]) execFileSync('git', args, { cwd: folder });

const said = (body) => ({ body, createdAt: AT, authorAssociation: 'OWNER' });
const issues = [
  { number: 10, title: 'Which word?', labels: ['decision'], state: 'CLOSED', body: '', comments: [said(`Theme. ${marker('answer', { at: AT })}`)] },
  { number: 11, title: 'Add the field', labels: ['task', 'ready'], body: '' },
  { number: 12, title: 'Show the field', labels: ['task', 'ready'], body: '## Goal\n\nThe field is shown.\n\nDepends on: #999, #11, #10\n', comments: [said('Mind the margin.')] },
].map((i) => ({ state: 'OPEN', comments: [], createdAt: AT, updatedAt: AT, ...i }));

let made = 0;
function show(n, refusals = []) {
  const home = join(dir, `machine ${(made += 1)}`);
  mkdirSync(home);
  const board = join(home, 'board.json');
  writeFileSync(board, JSON.stringify({ config: {}, issues, prs: [], refusals }));
  const env = { ...process.env, CREW_HOME: home, FAKE_BOARD: board };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, 'show', String(n)], { cwd: folder, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
  });
}

describe('crew show', { concurrency: 4 }, () => {
  test('a dependency that does not exist is said to be so, and everything else is printed', async () => {
    const r = await show(12);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /The field is shown\./);
    assert.match(r.out, /--- Depends on ---\n#999 · does not exist\n#11 Add the field · open\n#10 Which word\? · closed\n    Theme\./);
    assert.match(r.out, /Mind the margin\./);
  });

  test('an issue that does not exist itself is refused by its number', async () => {
    const r = await show(999);
    assert.equal(r.code, 1);
    assert.match(r.err, /GitHub did not return #999 of acme\/tools/);
    assert.equal(r.out, '');
  });

  test('a dependency that could not be read for a used-up limit ends the command', async () => {
    const r = await show(12, [{ match: 'issues/999', stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' }]);
    assert.equal(r.code, 1);
    assert.match(r.err, /hourly limit for REST requests is used up/);
    assert.doesNotMatch(r.out, /does not exist/);
  });
});
