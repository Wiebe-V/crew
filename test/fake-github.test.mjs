// The stand-in for GitHub itself (testing/fake-github.mjs), where a fault in it would look like one in crew.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const FAKE = fileURLToPath(new URL('../testing/fake-github.mjs', import.meta.url));

test('a write is kept when Windows refuses to read or replace the board at first, since another process has it open', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-fake-github-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = join(dir, 'board.json');
  for (const call of ['renameSync', 'readFileSync']) {
    writeFileSync(file, JSON.stringify({ issues: [{ number: 1, title: 'x', labels: ['task'], comments: [], state: 'OPEN' }], prs: [] }));
    // The first three tries at the board are refused.
    const refuses = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const real = fs.${call}; let left = 3;
      fs.${call} = (...a) => { if (a.includes(process.env.FAKE_BOARD) && left-- > 0) throw Object.assign(new Error('EPERM: made up'), { code: 'EPERM' }); return real(...a); };
      syncBuiltinESMExports();`;
    const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(refuses)}`, FAKE, 'issue', 'close', '1'], { encoding: 'utf8', env: { ...process.env, FAKE_BOARD: file, FAKE_LIVE: '1', FAKE_LOG: '' }, windowsHide: true });
    assert.equal(r.status, 0, `${call}: ${r.stderr}`);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).issues[0].state, 'CLOSED', call);
  }
});
