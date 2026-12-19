// The machine's playbook lives in the machine's folder. Each test file runs in its own process, so pointing
// CREW_HOME at a throwaway folder here, before crew's modules are loaded, keeps the real one out of the tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-machine-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { KIT, reviewerBrief, workerBrief } = await import('../lib/briefs.mjs');
const { machinePlaybookPath, readMachinePlaybook } = await import('../lib/state.mjs');

const crew = (...args) => execFileSync(process.execPath, [`${KIT}/bin/crew.mjs`, ...args], { env: { ...process.env, CREW_HOME: home }, encoding: 'utf8' });

const ctx = { slug: 'o/r', public: false };
const cfg = { baseBranch: 'main', branchPrefix: 't/', checks: [], requiredChecks: [], titlePattern: null };
const snap = { playbook: { body: '## Everyone\nProject rule for all.\n\n## Workers\nProject rule for workers.\n' } };
const task = { number: 7, title: 'Make a thing' };

test('without a machine playbook, briefs carry only the project\'s rules', () => {
  rmSync(machinePlaybookPath(), { force: true });
  const text = workerBrief(ctx, cfg, snap, task);
  assert.doesNotMatch(text, /Rules for every project on this machine/);
  assert.match(text, /Project rules, from the playbook:\nProject rule for all\.\n\nProject rule for workers\./);
});

test('`crew playbook --machine --set-file` writes the file and `crew playbook --machine` prints it', () => {
  const file = join(home, 'input.md');
  writeFileSync(file, '## Everyone\nShare the container runtime: one heavy build at a time.\n\n## Engine\nStart at most one worker on a heavy task.\n');
  const out = JSON.parse(crew('playbook', '--machine', '--set-file', file));
  assert.equal(out.updated, true);
  assert.deepEqual(out.sections, ['everyone', 'engine']);
  assert.equal(readFileSync(machinePlaybookPath(), 'utf8'), readFileSync(file, 'utf8'));
  assert.equal(crew('playbook', '--machine'), `${readFileSync(file, 'utf8').trimEnd()}\n`);
  assert.equal(JSON.parse(crew('where')).machinePlaybook, machinePlaybookPath().replace(/\\/g, '/'));
});

test('briefs show the machine\'s rules first, under their own heading, then the project\'s', () => {
  assert.ok(existsSync(machinePlaybookPath()), 'the previous test wrote the machine playbook');
  const text = workerBrief(ctx, cfg, snap, task);
  const machine = text.indexOf('Rules for every project on this machine:\nShare the container runtime');
  const project = text.indexOf('Project rules, from the playbook:\nProject rule for all.');
  assert.ok(machine > 0 && project > machine, text);
  // The engine's section is for the engine only.
  assert.doesNotMatch(text, /Start at most one worker/);
  const review = reviewerBrief(ctx, cfg, snap, { number: 9, sha: 'abc1234', verdicts: [] }, task);
  assert.match(review, /Rules for every project on this machine:\nShare the container runtime/);
});

test('`crew playbook --machine` says how to make one when there is none', () => {
  rmSync(machinePlaybookPath(), { force: true });
  assert.equal(readMachinePlaybook(), '');
  assert.throws(() => crew('playbook', '--machine'), (e) => /no playbook yet/.test(e.stderr) && /--machine --set-file/.test(e.stderr));
  assert.equal(JSON.parse(crew('where')).machinePlaybook, null);
});

test('`crew role manager` outside a project adds the machine\'s rules for the manager; other roles print as they are', () => {
  writeFileSync(machinePlaybookPath(), '## Everyone\nOne heavy build at a time.\n\n## Manager\nAsk before filing more than ten tasks.\n\n## Engine\nEngine only.\n');
  // A folder that is no git repository: no project, so no project part.
  const outside = mkdtempSync(join(home, 'outside-'));
  const run = (...args) => execFileSync(process.execPath, [`${KIT}/bin/crew.mjs`, ...args], { cwd: outside, env: { ...process.env, CREW_HOME: home }, encoding: 'utf8' });
  const role = readFileSync(join(KIT, 'roles', 'manager.md'), 'utf8').trimEnd();
  assert.equal(run('role', 'manager'), `${role}\n\n## Rules for every project on this machine\nOne heavy build at a time.\n\nAsk before filing more than ten tasks.\n`);
  assert.equal(run('role', 'worker'), `${readFileSync(join(KIT, 'roles', 'worker.md'), 'utf8').trimEnd()}\n`);
  rmSync(machinePlaybookPath(), { force: true });
  assert.equal(run('role', 'manager'), `${role}\n`);
});
