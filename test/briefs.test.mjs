import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { KIT, engineThreadTitle, inboxBrief } from '../lib/briefs.mjs';

test('the inbox brief has the manager sort questions before putting them to the owner', () => {
  const text = inboxBrief({ slug: 'o/r' }, [{ number: 7, title: 'Which colour?' }]);
  assert.match(text, /#7 Which colour\?/);
  assert.match(text, /3\. Sort the questions first/);
  assert.match(text, /put only the owner's questions to them/);
  assert.match(text, /If none are the owner's, say so in one line and settle the thread/);
});

test('the step the inbox brief points to exists in the manager role', () => {
  const role = readFileSync(`${KIT}/roles/manager.md`, 'utf8');
  assert.match(role, /^## Sorting questions$/m);
  assert.match(role, /crew answer <question> --text "Decided by the manager: <choice>, because <reason>\. Reversible: <how>\."/);
});

test("an engine thread is titled with its repository's name", () => {
  assert.equal(engineThreadTitle('owner/shop'), 'shop · engine');
});

test('the roles use the engine thread title, and the manager knows how to rerun after-merge steps', () => {
  const setup = readFileSync(`${KIT}/roles/setup.md`, 'utf8');
  assert.match(setup, /title: <threadTitle>/);
  assert.doesNotMatch(setup, /Crew engine/);
  const engine = readFileSync(`${KIT}/roles/engine.md`, 'utf8');
  const firstRun = engine.slice(engine.indexOf('## First run'), engine.indexOf('## Rules'));
  assert.match(firstRun, /t3_thread_update\(\{ action: "rename", title: <threadTitle> \}\)/);
  assert.match(readFileSync(`${KIT}/roles/manager.md`, 'utf8'), /`crew after-merge queue`/);
});

test('the engine takes a questions thread out of its group, between the launch and crew asked', () => {
  const engine = readFileSync(`${KIT}/roles/engine.md`, 'utf8');
  const askOwner = engine.slice(engine.indexOf('### `ask-owner`'), engine.indexOf('## First run'));
  const launch = askOwner.indexOf('t3_thread_launch(');
  const ungroup = askOwner.indexOf('t3_thread_group({ action: "ungroup", threadId: <new thread id> })');
  const asked = askOwner.indexOf('crew asked');
  assert.ok(launch >= 0 && ungroup > launch && asked > ungroup);
  assert.match(askOwner, /If the call fails, go on/);
});
