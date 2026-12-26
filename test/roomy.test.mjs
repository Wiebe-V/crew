// The machine the other tests run on is a made-up one (testing/roomy.mjs): what the real one has left decides nothing in them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

const url = (path) => new URL(path, import.meta.url).href;

/** What crew measures on Linux in a group of processes that has 1 GB left of 2, with the made-up machine loaded or not. */
function measured(roomy) {
  const code = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const files = { '/proc/self/cgroup': '0::/tests', '/sys/fs/cgroup/tests/memory.max': '2000000000', '/sys/fs/cgroup/tests/memory.current': '1000000000', '/sys/fs/cgroup/tests/memory.stat': '' };
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...how) => files[path] ?? read(path, ...how);
    syncBuiltinESMExports();
    ${roomy ? `await import(${JSON.stringify(url('../testing/roomy.mjs'))});` : ''}
    const { measureHere } = await import(${JSON.stringify(url('../lib/state.mjs'))});
    const { memoryAvailableGb, memoryTotalGb } = measureHere();
    console.log(JSON.stringify([memoryAvailableGb, memoryTotalGb]));`;
  const { FAKE_FREE_GB: _, ...env } = process.env;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env, windowsHide: true }));
}

test('a limit on the memory of whatever runs the tests does not reach the made-up machine', () => {
  assert.equal(measured(false)[1], 2, 'crew goes by such a limit');
  assert.deepEqual(measured(true), [32, 64]);
});
