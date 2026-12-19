import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { KIT, inboxBrief } from '../lib/briefs.mjs';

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
