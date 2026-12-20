import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTiming, sh } from '../lib/sh.mjs';
import { describeRequest, timingReport } from '../lib/timing.mjs';

test('every request is reported with its duration and tries, and a long query or value is cut', () => {
  const seen = [];
  setTiming((e) => seen.push(e));
  try {
    const dropped = { status: 1, stdout: '', stderr: 'read: connection reset by peer' };
    const answers = [dropped, { status: 0, stdout: '[]', stderr: '' }];
    sh('gh', ['issue', 'list', '--json', 'number'], { run: () => answers.shift(), sleep: () => {} });
  } finally {
    setTiming(null);
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].tries, 2);
  assert.ok(seen[0].end >= seen[0].start);

  const report = timingReport([{ ...seen[0], start: 1000, end: 2500 }, { cmd: 'git', args: ['status'], start: 1200, end: 1300, tries: 1 }], 1000, 3000).split('\n');
  assert.deepEqual(report, [
    'crew: timing +0.00s   1.50s (2 tries)  gh issue list --json number',
    'crew: timing +0.20s   0.10s  git status',
    'crew: timing total 2.00s for 2 request(s)',
  ]);
  assert.equal(describeRequest('gh', ['api', 'graphql', '-f', 'query=query OpenIssues($owner: String!) { repository { id } }']), 'gh api graphql -f query=OpenIssues');
  assert.match(describeRequest('gh', ['api', 'graphql', '-f', `query=query { ${'x'.repeat(200)} }`]), /^gh api graphql -f query=\{ x+…$/);
});
