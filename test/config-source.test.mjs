// Where a project's settings come from: the base branch on GitHub, kept on the machine for a short while, and the
// folder's own copy only when the base branch has none or GitHub cannot be read. Every reader is injected; the models
// come from the machine's defaults, so CREW_HOME points at a throwaway folder before crew's modules are loaded.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-config-source-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { CONFIG_REUSE_MS, configDrift, loadConfig, readConfigSource } = await import('../lib/snapshot.mjs');
const { CrewError } = await import('../lib/sh.mjs');

const SHA = 'a'.repeat(40);
const NOW = Date.parse('2026-12-20T12:00:00Z');
const ctx = { slug: 'someone/example', root: '/projects/example' };
const json = (o) => `${JSON.stringify(o, null, 2)}\n`;

/**
 * Injected readers: `base` is the file on the base branch (null: it has none), `local` the folder's copy, `kept` the
 * record on this machine. `unreachable` makes every GitHub read fail. Records what was fetched, saved and warned.
 */
function readers({ base = null, local = null, kept = null, unreachable = false, branch = 'main' } = {}) {
  const calls = { fetched: [], saved: [], warned: [] };
  const opts = {
    now: NOW,
    fetch: (slug, path, ref) => {
      calls.fetched.push(ref);
      if (unreachable) throw new CrewError('gh api graphql\nerror connecting to api.github.com');
      return { branch: ref ?? branch, sha: SHA, text: base };
    },
    readLocal: () => local,
    record: () => (kept ? { config: kept } : {}),
    save: (slug, patch) => calls.saved.push(patch),
    warn: (line) => calls.warned.push(line),
  };
  return { opts, calls };
}

test("the base branch's settings win over a different copy in the folder", () => {
  const { opts, calls } = readers({ base: json({ maxWorkers: 5 }), local: json({ maxWorkers: 1 }) });
  const cfg = loadConfig(ctx, opts);
  assert.equal(cfg.maxWorkers, 5);
  assert.deepEqual({ from: cfg.source.from, branch: cfg.source.branch, sha: cfg.source.sha }, { from: 'base', branch: 'main', sha: SHA });
  assert.equal(cfg.missing, undefined);
  assert.deepEqual(calls.warned, []);
});

test('what was read is kept in the record with the time, the branch and the commit', () => {
  const { opts, calls } = readers({ base: json({ maxWorkers: 5 }) });
  loadConfig(ctx, opts);
  assert.deepEqual(calls.saved, [{ config: { at: new Date(NOW).toISOString(), branch: 'main', sha: SHA, text: json({ maxWorkers: 5 }) } }]);
});

test('with no settings on the base branch the folder\'s copy is used, and a line says so', () => {
  const { opts, calls } = readers({ base: null, local: json({ maxWorkers: 1 }) });
  const cfg = loadConfig(ctx, opts);
  assert.equal(cfg.maxWorkers, 1);
  assert.equal(cfg.source.from, 'local');
  assert.equal(calls.warned.length, 1);
  assert.match(calls.warned[0], /not on main on GitHub yet; using this folder's copy/);
  assert.doesNotMatch(calls.warned[0], /\n/);
});

test('with GitHub unreachable the folder\'s copy is used, and one line says so', () => {
  const { opts, calls } = readers({ unreachable: true, local: json({ maxWorkers: 1 }) });
  const cfg = loadConfig(ctx, opts);
  assert.equal(cfg.maxWorkers, 1);
  assert.equal(cfg.source.from, 'local');
  assert.equal(calls.warned.length, 1);
  assert.match(calls.warned[0], /could not be read from GitHub \(error connecting to api\.github\.com\); using this folder's copy/);
  assert.doesNotMatch(calls.warned[0], /\n/);
  // Nothing read, so nothing kept.
  assert.deepEqual(calls.saved, []);
});

test('with neither, the defaults hold and the config is missing', () => {
  const { opts, calls } = readers({ base: null, local: null });
  const cfg = loadConfig(ctx, opts);
  assert.equal(cfg.missing, true);
  assert.equal(cfg.source.from, null);
  assert.deepEqual(calls.warned, []);
  const down = readers({ unreachable: true, local: null });
  assert.equal(loadConfig(ctx, down.opts).missing, true);
  assert.match(down.calls.warned[0], /using the defaults/);
});

test('a read younger than two minutes is used again without asking GitHub', () => {
  const kept = { at: new Date(NOW - CONFIG_REUSE_MS + 1000).toISOString(), branch: 'main', sha: SHA, text: json({ maxWorkers: 4 }) };
  const { opts, calls } = readers({ base: json({ maxWorkers: 5 }), kept });
  const src = readConfigSource(ctx, opts);
  assert.deepEqual(calls.fetched, []);
  assert.equal(src.reused, true);
  assert.equal(loadConfig(ctx, opts).maxWorkers, 4);
});

test('a read two minutes old or more is read again', () => {
  const kept = { at: new Date(NOW - CONFIG_REUSE_MS).toISOString(), branch: 'main', sha: SHA, text: json({ maxWorkers: 4 }) };
  const { opts, calls } = readers({ base: json({ maxWorkers: 5 }), kept });
  assert.equal(loadConfig(ctx, opts).maxWorkers, 5);
  assert.deepEqual(calls.fetched, [null]);
  // A time in the future (a clock that moved back) is not trusted either.
  const ahead = readers({ base: json({ maxWorkers: 5 }), kept: { ...kept, at: new Date(NOW + 60_000).toISOString() } });
  assert.equal(loadConfig(ctx, ahead.opts).maxWorkers, 5);
});

test('crew next reads fresh: a young read is not used again', () => {
  const kept = { at: new Date(NOW - 1000).toISOString(), branch: 'main', sha: SHA, text: json({ maxWorkers: 4 }) };
  const { opts, calls } = readers({ base: json({ maxWorkers: 5 }), kept });
  assert.equal(loadConfig(ctx, { ...opts, fresh: true }).maxWorkers, 5);
  assert.deepEqual(calls.fetched, [null]);
});

test('a base branch other than the default is read from that branch', () => {
  const { opts, calls } = readers({ base: json({ baseBranch: 'develop', maxWorkers: 2 }) });
  const cfg = loadConfig(ctx, opts);
  assert.deepEqual(calls.fetched, [null, 'develop']);
  assert.equal(cfg.source.branch, 'develop');
});

test('settings on the base branch that are not JSON fail, saying where they are', () => {
  const { opts } = readers({ base: '{ not json' });
  assert.throws(() => loadConfig(ctx, opts), (e) => e instanceof CrewError && /on main \(aaaaaaa\) is not valid JSON/.test(e.message));
});

test('crew doctor reports a folder copy that differs from the base branch', () => {
  const { opts } = readers({ base: json({ maxWorkers: 5 }), local: json({ maxWorkers: 1 }) });
  const drift = loadConfig(ctx, opts).source.drift;
  assert.match(drift, /differs from the one on main \(aaaaaaa\), which is the one in force/);
  assert.match(drift, /Update the folder/);
});

test('crew doctor says nothing when the copies match, line endings and spacing aside, or there is nothing to compare', () => {
  const same = readers({ base: json({ maxWorkers: 5 }), local: json({ maxWorkers: 5 }).replace(/\n/g, '\r\n') });
  assert.equal(loadConfig(ctx, same.opts).source.drift, null);
  // No copy in the folder, or the folder's copy is the one in force.
  assert.equal(loadConfig(ctx, readers({ base: json({ maxWorkers: 5 }) }).opts).source.drift, null);
  assert.equal(configDrift({ from: 'local', base: null, local: json({ maxWorkers: 1 }) }), null);
});
