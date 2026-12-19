// Limits, a pause and the starts counted for the daily cap live in the project's record on this machine. Each test
// file runs in its own process, so pointing CREW_HOME at a throwaway folder here, before crew's modules are loaded,
// keeps the real one out of the tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-limits-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { listStates, machineLoad, machineMaxAgents, machineRecord, recordRunning, recordStart, runningCounts, writeState } = await import('../lib/state.mjs');
const { othersRunning } = await import('../lib/plan.mjs');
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

// ---- one limit on agents across all projects ----------------------------------------------------------------------

const where = () => JSON.parse(execFileSync(process.execPath, [`${KIT}/bin/crew.mjs`, 'where'], { env: { ...process.env, CREW_HOME: home }, encoding: 'utf8' }));
const setMachineLimit = (machine) => writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine }));

test('without machine.maxAgents in defaults.json there is no machine-wide limit', () => {
  assert.equal(machineMaxAgents(), null);
  setMachineLimit({});
  assert.equal(machineMaxAgents(), null);
});

test('recording a count keeps the rest of the record', () => {
  writeState('someone/counting', { thread: 'T3', limits: { workers: 1 } });
  recordRunning('someone/counting', 2, '2026-01-01T10:00:00.000Z');
  const row = listStates().find((r) => r.repo === 'someone/counting');
  assert.deepEqual(row.running, { agents: 2, at: '2026-01-01T10:00:00.000Z' });
  assert.equal(row.thread, 'T3');
  assert.deepEqual(row.limits, { workers: 1 });
});

test('a count is recorded with the project\'s heartbeat, which decides how soon it goes stale', () => {
  recordRunning('someone/beating', 1, '2026-01-01T10:00:00.000Z', 60);
  const row = runningCounts().find((r) => r.repo === 'someone/beating');
  assert.deepEqual(row.running, { agents: 1, at: '2026-01-01T10:00:00.000Z', heartbeatMinutes: 60 });
  // Two hours old: within three heartbeats of an hour, past three of the default half hour.
  const now = Date.parse('2026-01-01T12:00:00.000Z');
  assert.equal(othersRunning([row], null, now).agents, 1);
  assert.equal(othersRunning([{ ...row, running: { agents: 1, at: row.running.at } }], null, now).stale.length, 1);
});

test('the other projects\' records are read, a stale count is left out, and a broken record does not stop the reading', () => {
  const now = Date.parse('2026-01-01T12:00:00.000Z');
  recordRunning('someone/here', 1, '2026-01-01T11:55:00.000Z');
  recordRunning('someone/busy', 2, '2026-01-01T11:50:00.000Z');
  recordRunning('someone/dead', 3, '2026-01-01T08:00:00.000Z');
  // Caught half-written by another engine.
  mkdirSync(join(home, 'projects'), { recursive: true });
  const torn = join(home, 'projects', 'someone__torn.json');
  writeFileSync(torn, '{"running": {"agen');
  try {
    const records = runningCounts();
    assert.equal(records.find((r) => r.repo === 'someone/torn').running, null);
    // Other tests in this file leave records too; only those written here are checked.
    const mine = records.filter((r) => ['someone/here', 'someone/busy', 'someone/dead', 'someone/torn'].includes(r.repo));
    const load = othersRunning(mine, 'someone/here', now);
    assert.equal(load.agents, 2);
    assert.deepEqual(load.counted.map((r) => r.repo), ['someone/busy']);
    assert.deepEqual(load.stale.map((r) => r.repo), ['someone/dead']);
  } finally {
    rmSync(torn);
  }
});

test('machine.maxAgents is read from defaults.json; a value that is not a whole number is refused', () => {
  setMachineLimit({ maxAgents: 4 });
  assert.equal(machineLoad().maxAgents, 4);
  setMachineLimit({ maxAgents: 'four' });
  assert.throws(() => machineMaxAgents(), /machine\.maxAgents .* must be a whole number/);
  setMachineLimit({ maxAgents: 4 });
});

test('crew where shows the machine limit and each project\'s count, marking a stale one', () => {
  setMachineLimit({ maxAgents: 4 });
  const fresh = new Date(Date.now() - 5 * 60_000).toISOString();
  recordRunning('someone/live', 2, fresh);
  recordRunning('someone/dead', 3, '2026-01-01T08:00:00.000Z');
  recordRunning('someone/quiet', 0, '2026-01-01T08:00:00.000Z');
  const out = where();
  // A project that runs nothing is listed too, and an old zero is not stale: it holds no room.
  assert.equal(out.agents.projects.find((p) => p.repo === 'someone/quiet').stale, false);
  assert.equal(out.agents.maxAgents, 4);
  assert.deepEqual(out.agents.projects.find((p) => p.repo === 'someone/live'), { repo: 'someone/live', agents: 2, at: fresh, stale: false });
  assert.equal(out.agents.projects.find((p) => p.repo === 'someone/dead').stale, true);
  assert.equal(out.agents.running, out.agents.projects.filter((p) => !p.stale).reduce((n, p) => n + p.agents, 0));
});
