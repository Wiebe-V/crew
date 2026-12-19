// Limits, a pause and the starts counted for the daily cap live in the project's record on this machine. Each test
// file runs in its own process, so pointing CREW_HOME at a throwaway folder here, before crew's modules are loaded,
// keeps the real one out of the tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-limits-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { listStates, machineRecord, recordStart, writeState } = await import('../lib/state.mjs');
const { KIT } = await import('../lib/briefs.mjs');

test('a project without a record has no limits, no pause and no starts', () => {
  assert.deepEqual(machineRecord('someone/nothing-here'), { limits: null, paused: null, starts: [] });
});

test('a recorded start is kept for 24 hours and then dropped', () => {
  const slug = 'someone/starts';
  recordStart(slug, '2026-01-01T00:00:00.000Z');
  recordStart(slug, '2026-01-01T20:00:00.000Z');
  assert.deepEqual(machineRecord(slug).starts, ['2026-01-01T00:00:00.000Z', '2026-01-01T20:00:00.000Z']);
  recordStart(slug, '2026-01-02T06:00:00.000Z');
  assert.deepEqual(machineRecord(slug).starts, ['2026-01-01T20:00:00.000Z', '2026-01-02T06:00:00.000Z']);
});

test('recording a start keeps the rest of the record', () => {
  const slug = 'someone/keeps';
  writeState(slug, { thread: 'T1', limits: { workers: 1 }, paused: { at: '2026-01-01T00:00:00.000Z', reason: null } });
  recordStart(slug, '2026-01-01T01:00:00.000Z');
  const r = machineRecord(slug);
  assert.deepEqual(r.limits, { workers: 1 });
  assert.equal(r.paused.at, '2026-01-01T00:00:00.000Z');
});

test('every project with a record is listed under its own name', () => {
  writeState('someone/listed', { limits: { agents: 2 } });
  const row = listStates().find((r) => r.repo === 'someone/listed');
  assert.deepEqual(row.limits, { agents: 2 });
});

test('crew where lists the limits and pauses set on this machine, per project', () => {
  writeState('someone/paused', { paused: { at: '2026-01-01T00:00:00.000Z', reason: 'busy machine' } });
  writeState('someone/plain', { thread: 'T2' });
  const out = JSON.parse(execFileSync(process.execPath, [`${KIT}/bin/crew.mjs`, 'where'], { env: { ...process.env, CREW_HOME: home }, encoding: 'utf8' }));
  const paused = out.projects.find((p) => p.repo === 'someone/paused');
  assert.equal(paused.paused.reason, 'busy machine');
  assert.equal(out.projects.some((p) => p.repo === 'someone/plain'), false);
});

test('a repository name with a double underscore is listed under its own name', () => {
  writeState('someone/odd__name', { paused: { at: '2026-01-01T00:00:00.000Z', reason: null } });
  assert.ok(listStates().some((r) => r.repo === 'someone/odd__name'));
});
