import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockedReason, engineRules, AFTER_MERGE_RESULTS, CANCEL_HEADING, DEFAULT_CONFIG, afterMergeEvery, afterMergeEveryProblem, MACHINE_RULES_HEADING, PROJECT_RULES_HEADING, STEER_HEADING, afterMergeResult, afterMergeResultStatus, afterMergeStatus, fixMainKey, isFixMainKey, briefProblems, closedInBody, managerRoleText, marker, mergeRules, numberList, parseFields, readMarkers, readRuns, readRequests, sections, setDependsOn, slugify, statusDescription, stripMarkers } from '../lib/model.mjs';
import { withPointer } from '../lib/setup.mjs';

// A body without a `Takes:` line asks for no numbers (test/counters.test.mjs has the rest), and names no task to go with.
const NO_TAKES = { together: [], takes: [], badTakes: [] };

test('reads dependencies and areas in the forms people write them', () => {
  assert.deepEqual(parseFields('## Goal\nx\n\n---\nDepends on: #12, #15\nArea: API, web\n'), { deps: [12, 15], area: ['api', 'web'], ...NO_TAKES });
  assert.deepEqual(parseFields('- **Depends on:** #3 and #3 again\n- **Area:** render'), { deps: [3], area: ['render'], ...NO_TAKES });
  assert.deepEqual(parseFields('**Depends on**: none\nArea: —'), { deps: [], area: [], ...NO_TAKES });
  assert.deepEqual(parseFields('nothing here, though it mentions #9'), { deps: [], area: [], ...NO_TAKES });
  assert.deepEqual(parseFields(undefined), { deps: [], area: [], ...NO_TAKES });
});

test('reads the tasks a task is to be done together with, only of its own repository', () => {
  assert.deepEqual(parseFields('Depends on: none\nTogether with: #13, #14\nArea: api').together, [13, 14]);
  assert.deepEqual(parseFields('- **Together with:** #13 and #13, acme/tools#4, acme/board#5', 'acme/board').together, [13, 5]);
  assert.deepEqual(parseFields('Together with: none').together, []);
});

test('reads every task a pull request description closes, in the order written', () => {
  assert.deepEqual(closedInBody('Notes.\n\nCloses #12, #13, #14\n'), [12, 13, 14]);
  assert.deepEqual(closedInBody('fixes #4 and #5. Resolves: #6, and #7. Mentions #8. closes #4'), [4, 5, 6, 7]);
  assert.deepEqual(closedInBody('Closes acme/tools#3, see #2'), []);
  assert.deepEqual(closedInBody(undefined), []);
  // Code and comments are quoted syntax, not intent: GitHub skips them, and so does crew.
  assert.deepEqual(closedInBody('Quotes `Closes #1` and `` fixes #2 ``.\n```md\nCloses #3\n```\n~~~\nresolves #4\n~~~\n<!-- closes #5 -->\nCloses #6'), [6]);
  assert.deepEqual(closedInBody('```\r\nCloses #3\r\n```\r\nCloses #7'), [7]);
});

test('reads a list of task numbers as --also takes it', () => {
  assert.deepEqual(numberList('13,14'), [13, 14]);
  assert.deepEqual(numberList('#13, #14 13'), [13, 14]);
  assert.equal(numberList('13,x'), null);
});

test('reads dependencies in other repositories, mixed with local ones', () => {
  assert.deepEqual(parseFields('Depends on: #12, acme/tools#34, other-org/web.site#5').deps, [12, 'acme/tools#34', 'other-org/web.site#5']);
  assert.deepEqual(parseFields('- **Depends on:** acme/tools#34 and acme/tools#034, #3').deps, ['acme/tools#34', 3]);
  // The issue's own repository written out in full is a local reference.
  assert.deepEqual(parseFields('Depends on: acme/board#7, acme/tools#7', 'Acme/Board').deps, [7, 'acme/tools#7']);
  // A link or anything glued to the reference is not one.
  assert.deepEqual(parseFields('Depends on: https://example.com/a/b#1, x#2').deps, []);
});

test('rewriting the dependency line keeps references to other repositories', () => {
  const body = 'a\nDepends on: #1, acme/tools#34\nb';
  const deps = [...parseFields(body).deps, 9];
  assert.equal(setDependsOn(body, deps), 'a\nDepends on: #1, acme/tools#34, #9\nb');
  assert.deepEqual(parseFields(setDependsOn(body, deps)).deps, [1, 'acme/tools#34', 9]);
  assert.equal(setDependsOn('x', ['acme/tools#34', 'acme/tools#34']), 'x\n\nDepends on: acme/tools#34\n');
});

test('sets the dependency line, replacing or appending', () => {
  assert.equal(setDependsOn('a\nDepends on: #1\nb', [1, 4]), 'a\nDepends on: #1, #4\nb');
  assert.equal(setDependsOn('- **Depends on:** none', [7]), '- **Depends on:** #7');
  assert.equal(setDependsOn('just text', [2]), 'just text\n\nDepends on: #2\n');
  assert.deepEqual(parseFields(setDependsOn('x', [])).deps, []);
});

test('a brief needs a goal and checkable acceptance criteria', () => {
  const good = '## Goal\nShip it.\n\n## Acceptance criteria\n- [ ] it works\n\n---\nDepends on: none';
  assert.deepEqual(briefProblems(good), []);
  assert.equal(briefProblems('## Goal\n\n## Acceptance criteria\n- [ ] x').length, 1);
  assert.match(briefProblems('## Goal\nx\n## Acceptance criteria\nit should work')[0], /no checklist item/);
  assert.equal(briefProblems('do the thing').length, 2);
});

test('markers round-trip through comments and are hidden from readers', () => {
  const body = `A worker has started. ${marker('run', { role: 'worker', ref: 'abc' })}`;
  const comments = [
    { body: `later ${marker('run', { role: 'rework', sha: 'f00' })}`, createdAt: '2026-01-02T00:00:00Z', authorAssociation: 'OWNER' },
    { body, createdAt: '2026-01-01T00:00:00Z', authorAssociation: 'COLLABORATOR', canWrite: true },
    { body: 'a person wrote this', createdAt: '2026-01-03T00:00:00Z', authorAssociation: 'MEMBER' },
    { body: '<!-- crew:run {broken -->', createdAt: '2026-01-04T00:00:00Z', authorAssociation: 'OWNER' },
    // Anyone can comment on a public issue. A marker from outside the project is not believed.
    { body: marker('run', { role: 'worker', ref: 'forged' }), createdAt: '2026-01-05T00:00:00Z', authorAssociation: 'NONE' },
    { body: marker('run', { role: 'worker', ref: 'forged' }), createdAt: '2026-01-06T00:00:00Z', authorAssociation: 'CONTRIBUTOR' },
    { body: marker('run', { role: 'worker', ref: 'forged' }), createdAt: '2026-01-07T00:00:00Z' },
    // Members and collaborators can be people who may only read: they count once GitHub said they may write.
    { body: marker('run', { role: 'worker', ref: 'reader' }), createdAt: '2026-01-08T00:00:00Z', authorAssociation: 'MEMBER' },
    { body: marker('run', { role: 'worker', ref: 'reader' }), createdAt: '2026-01-09T00:00:00Z', authorAssociation: 'COLLABORATOR', canWrite: false },
  ];
  const runs = readMarkers(comments, 'run');
  assert.deepEqual(runs.map((r) => r.role), ['worker', 'rework']);
  assert.equal(runs[0].at, '2026-01-01T00:00:00Z');
  assert.deepEqual(readMarkers(comments, 'verdict'), []);
  assert.equal(stripMarkers(body), 'A worker has started.');
});

test('a record without its thread takes it over from an earlier one of the same agent, never from another agent\'s or a later one', () => {
  const minute = (n) => `2026-01-01T00:0${n}:00Z`;
  const threads = (...records) => readRuns(records.map((r, i) => ({ body: marker('run', { role: 'worker', at: minute(i), ...r }), createdAt: minute(i), authorAssociation: 'OWNER' }))).map((r) => r.thread ?? null);
  assert.deepEqual(threads({}, { ref: 'a', thread: 'ta' }, { ref: 'a' }, { ref: 'a', thread: null }), [null, 'ta', 'ta', 'ta']);
  assert.deepEqual(threads({ ref: 'a', thread: 'ta' }, { ref: 'b' }, { ref: 'a' }), ['ta', null, 'ta']);
  assert.deepEqual(threads({ ref: 'a' }, { ref: 'a', thread: 'ta' }), [null, 'ta']);
  // A reservation names no agent, and one that moved to another thread stays there.
  assert.deepEqual(threads({ thread: 'tx' }, {}), ['tx', null]);
  assert.deepEqual(threads({ ref: 'a', thread: 'ta' }, { ref: 'a', thread: 'tb' }, { ref: 'a' }), ['ta', 'tb', 'tb']);
  // Someone who may not write here cannot send crew to a thread of theirs.
  const forged = { body: marker('run', { role: 'worker', ref: 'a', thread: 'forged' }), createdAt: minute(0), authorAssociation: 'NONE' };
  assert.equal(readRuns([forged, { body: marker('run', { role: 'worker', ref: 'a' }), createdAt: minute(1), authorAssociation: 'OWNER' }])[0].thread, undefined);
});

test('a marker that records its own time keeps it', () => {
  const [run] = readMarkers([{ body: marker('run', { role: 'worker', at: '2026-05-05T00:00:00Z' }), createdAt: '2026-01-01T00:00:00Z', authorAssociation: 'OWNER' }], 'run');
  assert.equal(run.at, '2026-05-05T00:00:00Z');
});

test('splits a playbook into its sections', () => {
  const s = sections('intro\n\n## Everyone\nrule a\n\n## After a merge\nrun deploy\n\n## Engine\n');
  assert.deepEqual(s, { everyone: 'rule a', 'after a merge': 'run deploy', engine: '' });
});

test('merges the machine\'s rules and the project\'s, the machine\'s first under their own heading', () => {
  const machine = { everyone: 'machine rule', engine: 'machine engine rule' };
  const project = { everyone: 'project rule', workers: 'project worker rule', engine: '' };
  // A section present in both: the machine's text first, then the project's, each under its heading.
  assert.equal(mergeRules(machine, project, ['everyone']), `${MACHINE_RULES_HEADING}\nmachine rule\n\n${PROJECT_RULES_HEADING}\nproject rule`);
  // Several sections from each, in the order asked for.
  assert.equal(
    mergeRules(machine, project, ['everyone', 'workers']),
    `${MACHINE_RULES_HEADING}\nmachine rule\n\n${PROJECT_RULES_HEADING}\nproject rule\n\nproject worker rule`,
  );
  // Present only in the project's, or only in the machine's (an empty section counts as absent).
  assert.equal(mergeRules(machine, project, ['workers']), `${PROJECT_RULES_HEADING}\nproject worker rule`);
  assert.equal(mergeRules(machine, project, ['engine']), `${MACHINE_RULES_HEADING}\nmachine engine rule`);
  // In neither.
  assert.equal(mergeRules(machine, project, ['reviewers']), '');
  assert.equal(mergeRules({}, {}, ['everyone']), '');
  assert.equal(mergeRules(undefined, undefined, ['everyone']), '');
});

test('`crew role manager` prints the role, then each playbook\'s "Everyone" and "Manager" rules under its heading', () => {
  const role = '# Crew manager\n\nThe role.\n';
  const machine = sections('## Everyone\nmachine rule\n\n## Manager\nmachine manager rule\n\n## Engine\nmachine engine rule\n');
  const project = sections('## Everyone\nproject rule\n\n## Workers\nproject worker rule\n\n## Manager\nproject manager rule\n');
  assert.equal(
    managerRoleText(role, machine, project),
    '# Crew manager\n\nThe role.\n\n## Rules for every project on this machine\nmachine rule\n\nmachine manager rule\n\n## Rules for this project\nproject rule\n\nproject manager rule',
  );
  // An empty section adds no heading: here the machine has nothing for the manager, the project only a manager rule.
  assert.equal(managerRoleText(role, sections('## Everyone\n\n## Engine\nx\n'), sections('## Manager\nproject manager rule\n')), '# Crew manager\n\nThe role.\n\n## Rules for this project\nproject manager rule');
  // No project: no project part. Neither playbook with anything for the manager: the role alone.
  assert.equal(managerRoleText(role, machine, null), '# Crew manager\n\nThe role.\n\n## Rules for every project on this machine\nmachine rule\n\nmachine manager rule');
  assert.equal(managerRoleText(role, {}, {}), '# Crew manager\n\nThe role.');
});

test('branch slugs are short and plain', () => {
  assert.equal(slugify('Add `crew doctor`: check the setup!'), 'add-crew-doctor-check-the-setup');
  assert.equal(slugify('Één déjà vu'), 'een-deja-vu');
  assert.ok(slugify('x'.repeat(100)).length <= 40);
  assert.equal(slugify('!!!'), 'task');
});

test('the AGENTS.md pointer is added once and refreshed in place', () => {
  const fresh = withPointer(null);
  assert.match(fresh, /^# AGENTS\.md/);
  const added = withPointer('# My project\n\nRules.\n');
  assert.match(added, /^# My project\n\nRules\.\n\n<!-- crew:start -->/);
  assert.equal(withPointer(added), added);
  const stale = added.replace('GitHub issues are the tasks', 'old words');
  assert.equal(withPointer(stale), added);
  assert.equal(added.match(/crew:start/g).length, 1);
});

test('the AGENTS.md pointer keeps CRLF line endings', () => {
  const crlf = (s) => s.replace(/\n/g, '\r\n');
  const onlyCrlf = (s) => assert.ok(!/(^|[^\r])\n/.test(s), 'every line ending is CRLF');
  const current = crlf(withPointer('# My project\n\nRules.\n'));
  assert.equal(withPointer(current), current);
  const added = withPointer(crlf('# My project\n\nRules.\n'));
  onlyCrlf(added);
  assert.equal(added, current);
  const stale = current.replace('GitHub issues are the tasks', 'old words');
  const refreshed = withPointer(stale);
  onlyCrlf(refreshed);
  assert.equal(refreshed, current);
});

test('reads the newest after-merge status of a commit', () => {
  const sha = 'c'.repeat(40);
  const st = (state, description, context = 'crew/after-merge', at = '2026-01-01T00:00:00Z') => ({ url: `https://api.github.com/repos/o/r/statuses/${sha}`, state, description, context, created_at: at });
  // Newest first, as GitHub returns them.
  assert.deepEqual(afterMergeStatus([st('success', 'x', 'ci'), st('pending', 'running', undefined, '2026-01-02T00:00:00Z'), st('pending', 'queued')]), { sha, state: 'running', at: '2026-01-02T00:00:00Z', note: null, blockedRuns: 0, verdict: null });
  assert.equal(afterMergeStatus([st('pending', 'queued')]).state, 'queued');
  assert.equal(afterMergeStatus([st('success', 'deployed')]).state, 'success');
  assert.equal(afterMergeStatus([st('pending', 'set by hand')]).state, 'other');
  const none = { sha: null, state: null, at: null, note: null, blockedRuns: 0, verdict: null };
  assert.deepEqual(afterMergeStatus([st('success', 'x', 'crew/review')]), none);
  assert.deepEqual(afterMergeStatus([]), none);
});

test('after-merge steps end ok, broken or blocked, and the older failed is blocked', () => {
  const sha = 'c'.repeat(40);
  const st = ({ state, description }) => ({ url: `https://api.github.com/repos/o/r/statuses/${sha}`, state, description, context: 'crew/after-merge', created_at: '2026-01-01T00:00:00Z' });
  const read = (result, note) => afterMergeStatus([st(afterMergeResultStatus(AFTER_MERGE_RESULTS[result], note))]);
  assert.deepEqual(afterMergeResultStatus('success', ''), { state: 'success', description: 'The after-merge steps succeeded' });
  assert.deepEqual(afterMergeResultStatus('broken', 'npm test fails in the parser'), { state: 'failure', description: 'broken: npm test fails in the parser' });
  assert.deepEqual(afterMergeResultStatus('blocked', 'the secret store is locked'), { state: 'error', description: 'blocked: the secret store is locked' });
  assert.deepEqual([read('ok').state, read('ok', 'deployed').note], ['success', 'deployed']);
  assert.deepEqual([read('broken', 'the build fails').state, read('broken', 'the build fails').note], ['broken', 'the build fails']);
  assert.deepEqual([read('blocked', 'server down').state, read('blocked', 'server down').note], ['blocked', 'server down']);
  // `--result failed` is still accepted, and is recorded and read as blocked.
  assert.equal(AFTER_MERGE_RESULTS.failed, 'blocked');
  assert.deepEqual([read('failed', 'deploy failed').state, read('failed', 'deploy failed').note], ['blocked', 'deploy failed']);
  // A failure recorded before broken existed, by `--result failed`, did not say the code was at fault.
  assert.equal(afterMergeStatus([st({ state: 'failure', description: 'An after-merge step failed' })]).state, 'blocked');
  // GraphQL writes the state in capitals.
  assert.equal(afterMergeResult('FAILURE', 'broken: x'), 'broken');
  assert.equal(afterMergeResult('ERROR', 'blocked: x'), 'blocked');
  assert.equal(afterMergeResult('PENDING', 'queued'), 'queued');
});

test('a commit counts how many of its after-merge runs ended blocked', () => {
  const sha = 'c'.repeat(40);
  const st = (state, description) => ({ url: `https://api.github.com/repos/o/r/statuses/${sha}`, state, description, context: 'crew/after-merge', created_at: '2026-01-01T00:00:00Z' });
  const runs = [st('error', 'blocked: b'), st('pending', 'running'), st('error', 'blocked: a'), st('pending', 'running'), st('pending', 'queued')];
  assert.equal(afterMergeStatus(runs).blockedRuns, 2);
  assert.equal(afterMergeStatus([st('success', 'ok'), ...runs]).blockedRuns, 2);
});

test('a verdict on the code stays with a commit when a later run on it is blocked or queued', () => {
  const sha = 'c'.repeat(40);
  const st = (state, description) => ({ url: `https://api.github.com/repos/o/r/statuses/${sha}`, state, description, context: 'crew/after-merge', created_at: '2026-01-01T00:00:00Z' });
  const brokenRun = [st('failure', 'broken: tests fail'), st('pending', 'running'), st('pending', 'queued')];
  assert.deepEqual(afterMergeStatus(brokenRun).verdict, { state: 'broken', note: 'tests fail' });
  // Run again (`crew after-merge queue`) and blocked this time: the code was judged broken, and nothing judged it since.
  const again = [st('error', 'blocked: server down'), st('pending', 'running'), st('pending', 'queued'), ...brokenRun];
  assert.equal(afterMergeStatus(again).state, 'blocked');
  assert.deepEqual(afterMergeStatus(again).verdict, { state: 'broken', note: 'tests fail' });
  assert.deepEqual(afterMergeStatus([st('pending', 'queued'), ...brokenRun]).verdict.state, 'broken');
  // Passing later is a newer verdict.
  assert.deepEqual(afterMergeStatus([st('success', 'fine now'), ...again]).verdict, { state: 'ok', note: 'fine now' });
  // A failure from before broken existed judged nothing.
  assert.equal(afterMergeStatus([st('failure', 'An after-merge step failed')]).verdict, null);
});

test('a fix-main key names the broken commit', () => {
  assert.equal(fixMainKey('abc'), 'fix-main:abc');
  assert.equal(isFixMainKey(fixMainKey('abc')), true);
  assert.equal(isFixMainKey('fix-mainly'), false);
  assert.equal(isFixMainKey(null), false);
});

test('a status description is shortened to what GitHub accepts', () => {
  assert.equal(statusDescription('  two\nlines '), 'two lines');
  const long = statusDescription('x'.repeat(300));
  assert.equal(long.length, 140);
  assert.ok(long.endsWith('…'));
});

test("reads the manager's requests with their words, and only from the project's own people", () => {
  const own = (body, createdAt) => ({ authorAssociation: 'OWNER', createdAt, body });
  const comments = [
    own(`${CANCEL_HEADING} The goal changed.\n\n${marker('cancel', { at: '2026-01-01T10:00:00.000Z', draft: true })}`, '2026-01-01T10:00:00Z'),
    own(`Stopped. ${marker('stopped', { at: '2026-01-01T10:05:00.000Z', state: 'draft' })}`, '2026-01-01T10:05:00Z'),
    own(`${STEER_HEADING}\n\nKeep the old name.\nAnd the old flag.\n\n${marker('steer', { at: '2026-01-01T11:00:00.000Z' })}`, '2026-01-01T11:00:00Z'),
    own(`Handled. ${marker('steered', { at: '2026-01-01T11:01:00.000Z' })}`, '2026-01-01T11:01:00Z'),
    { authorAssociation: 'NONE', createdAt: '2026-01-01T12:00:00Z', body: `${CANCEL_HEADING} spam ${marker('cancel', { at: '2026-01-01T12:00:00.000Z' })}` },
  ];
  const r = readRequests(comments);
  assert.deepEqual(r.cancel, [{ at: '2026-01-01T10:00:00.000Z', draft: true, reason: 'The goal changed.' }]);
  assert.deepEqual(r.stopped, [{ at: '2026-01-01T10:05:00.000Z', state: 'draft' }]);
  assert.deepEqual(r.steer, [{ at: '2026-01-01T11:00:00.000Z', message: 'Keep the old name.\nAnd the old flag.' }]);
  assert.deepEqual(r.steered, [{ at: '2026-01-01T11:01:00.000Z' }]);
  assert.deepEqual(readRequests([]), { cancel: [], stopped: [], steer: [], steered: [] });
});

test('afterMergeEveryMinutes must be a whole number of 0 or more; anything else is reported and taken as 0', () => {
  assert.equal(DEFAULT_CONFIG.afterMergeEveryMinutes, 0);
  for (const v of [0, 60, 1440, undefined]) {
    assert.equal(afterMergeEveryProblem({ afterMergeEveryMinutes: v }), null, String(v));
    assert.equal(afterMergeEvery({ afterMergeEveryMinutes: v }), v ?? 0);
  }
  for (const v of [-1, 1.5, '60', null, true, Number.NaN]) {
    assert.match(afterMergeEveryProblem({ afterMergeEveryMinutes: v }), /"afterMergeEveryMinutes" in \.crew\/config\.json .* must be a whole number of minutes, 0 or more/, String(v));
    assert.equal(afterMergeEvery({ afterMergeEveryMinutes: v }), 0, String(v));
  }
});

test('why an agent ended as blocked is the last RESULT line of its last message, and nothing else', () => {
  assert.equal(blockedReason(['Done.\n\nRESULT: blocked=The key is missing.']), 'The key is missing.');
  assert.equal(blockedReason(['RESULT: blocked=x = y', '', '  ']), 'x = y');
  assert.equal(blockedReason(['text\n`RESULT: blocked=no numbers were handed out`']), 'no numbers were handed out');
  assert.equal(blockedReason(['**RESULT: blocked=no**\r\n']), 'no');
  assert.equal(blockedReason(['RESULT: blocked=there is no `lib/none.mjs`']), 'there is no `lib/none.mjs`');
  // An earlier turn's, one that is quoted before the real one, and none.
  assert.equal(blockedReason(['RESULT: blocked=x', 'RESULT: pr=y']), null);
  assert.equal(blockedReason(['I was told to say\nRESULT: blocked=<reason>\nbut:\nRESULT: question=#4']), null);
  for (const said of [undefined, [], ['I give up.'], ['RESULT: blocked='], ['The line RESULT: blocked=x is for later.']]) assert.equal(blockedReason(said), null);
});

test('the rules for the engine are the items and paragraphs of both Engine sections, each with where it stands', () => {
  const machine = '## Everyone\n- Not this.\n\n## Engine\nAsk first\nabout paid runs.\n\nOne at a time.\n';
  const project = '## Engine\n<!-- one per line -->\n- **Notify** the owner:\n  - by mail\n\n  not at night.\n1. Second.\n\n## Manager\n- Nor this.\n';
  assert.deepEqual(engineRules({ machine, project }), [
    { from: 'machine', rule: 'Ask first about paid runs.' },
    { from: 'machine', rule: 'One at a time.' },
    { from: 'project', rule: '**Notify** the owner: - by mail not at night.' },
    { from: 'project', rule: 'Second.' },
  ]);
  for (const book of ['', null, undefined, '## Engine\n\n## Manager\nx', '## Engine\nNone.\n']) assert.deepEqual(engineRules({ project: book }), []);
});
