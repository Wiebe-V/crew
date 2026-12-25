// crew's own GitHub App: its settings, how it signs in, what it is believed on, and the review status that is its alone.
// GitHub's answers here are shaped as the real ones (an app is a `Bot` whose login is its slug), with made-up names.
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-app-'));
process.env.CREW_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { APP_NEEDS, appFor, appJwt, examineApp, installationReport, installationToken, readApps } = await import('../lib/app.mjs');
const { actsAsApp, repoOf } = await import('../lib/identity.mjs');
const { DEFAULT_CONFIG, marker, readMarkers, trusted, writtenOutside } = await import('../lib/model.mjs');
const { ownReview, plan, statusesToSet, verdictWithoutStatus } = await import('../lib/plan.mjs');
const { requiredStatuses, reviewAppIn } = await import('../lib/setup.mjs');
const { CrewError, setIdentity, sh, shAsync } = await import('../lib/sh.mjs');
const { normalisePr } = await import('../lib/snapshot.mjs');
const { trialDefaults } = await import('../lib/trial.mjs');
const { mergeIfApproved, giveVerdict } = await import('../lib/verdict.mjs');
const { markComments, peopleOf } = await import('../lib/writers.mjs');
const shape = await import('../lib/shapes.mjs');

const APP = 'acme-crew';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const keyFile = join(home, 'app-key.pem').replace(/\\/g, '/');
writeFileSync(keyFile, privateKey);
const settings = { slug: APP, id: 42, keyFile: 'app-key.pem', projects: { 'Acme/Tools': { installation: 7 } } };
/** Another App of the same machine, on a project the first one had before. */
const second = { slug: 'acme-second', id: 43, keyFile: 'second.pem', projects: { 'acme/shop': { installation: 8, former: [APP] } } };
const app = appFor(readApps(settings, 'defaults.json', home), 'acme/tools');

// ---- settings ------------------------------------------------------------------------------------------------------

test('the settings name the App, the installation per project and the key\'s file; other projects have no App', () => {
  assert.deepEqual(readApps(undefined, 'defaults.json', home), []);
  assert.deepEqual(app, { slug: APP, id: 42, keyFile, installation: 7, former: [] });
  assert.equal(appFor(readApps(settings, 'defaults.json', home), 'acme/other'), null);
  assert.equal(appFor([], 'acme/tools'), null);
  // A list of one says the same.
  assert.deepEqual(readApps([settings], 'defaults.json', home), readApps(settings, 'defaults.json', home));
  // A machine without the key believes the App and does not act as it.
  assert.equal(appFor(readApps({ slug: APP, projects: { 'acme/tools': {} } }, 'defaults.json', home), 'acme/tools').keyFile, null);
});

test('wrong settings are refused by name, and a key pasted into them is never repeated', () => {
  for (const [over, why] of [[{ id: 'x' }, /"id" must be/], [{ slug: 'a b' }, /"slug" must be/], [{ projects: { 'acme/tools': {} } }, /"installation" of acme\/tools/], [{ projects: { tools: {} } }, /every key of "projects"/], [{ key: 'x' }, /keys crew does not know: key/], [{ id: undefined }, /needs the App's "id"/]]) {
    assert.throws(() => readApps({ ...settings, ...over }, 'defaults.json', home), (e) => e instanceof CrewError && why.test(e.message));
  }
  const line = privateKey.split('\n')[1];
  // Whole, or without its first line; in either form of the setting.
  for (const keyFile of [privateKey, privateKey.split('\n').slice(1).join('\n'), line]) {
    for (const value of [{ ...settings, keyFile }, [settings, { ...second, keyFile }]]) {
      assert.throws(() => readApps(value, 'defaults.json', home), (e) => /holds the private key itself/.test(e.message) && !e.message.includes(line));
    }
  }
});

test('a machine can have several Apps, each with its own key and projects', () => {
  const apps = readApps([settings, second], 'defaults.json', home);
  assert.deepEqual(appFor(apps, 'Acme/Tools'), app);
  assert.deepEqual(appFor(apps, 'acme/shop'), { slug: 'acme-second', id: 43, keyFile: join(home, 'second.pem').replace(/\\/g, '/'), installation: 8, former: [APP] });
  assert.equal(appFor(apps, 'acme/other'), null);
});

test('a repository under two Apps is refused by name, and so is a wrong App of several or a wrong former one', () => {
  const refused = (value, why) => assert.throws(() => readApps(value, 'defaults.json', home), (e) => e instanceof CrewError && why.test(e.message));
  refused([settings, { ...second, projects: { 'ACME/tools': { installation: 8 } } }], /names acme\/tools under two Apps/);
  refused([settings, { ...second, id: 'x' }], /machine\.app\[1\] in defaults\.json: "id" must be/);
  refused([settings, null], /machine\.app\[1\].*must be an object/);
  for (const former of [APP, [7], ['a b']]) refused({ ...second, projects: { 'acme/shop': { installation: 8, former } } }, /"former" of acme\/shop must be a list/);
  refused({ ...second, projects: { 'acme/shop': { installation: 8, former: ['Acme-Second'] } } }, /"former" of acme\/shop names the App it has now/);
});

test('a version being tried reads the App\'s settings from another folder, with the key still where it lies', () => {
  const copied = trialDefaults({ machine: { maxAgents: 3, app: settings } }, readApps(settings, 'defaults.json', home));
  assert.equal(copied.machine.maxAgents, undefined);
  assert.deepEqual(readApps(copied.machine.app, 'defaults.json', join(home, 'elsewhere')), readApps(settings, 'defaults.json', home));
  // Of several Apps, every key, and of one without a key still none.
  const several = [settings, second, { slug: 'acme-third', projects: { 'acme/docs': {} } }];
  const all = trialDefaults({ machine: { app: several } }, readApps(several, 'defaults.json', home)).machine.app;
  assert.deepEqual(all.map((a) => a.keyFile), [keyFile, join(home, 'second.pem').replace(/\\/g, '/'), null]);
  assert.deepEqual(readApps(all, 'defaults.json', join(home, 'elsewhere')), readApps(several, 'defaults.json', home));
  assert.deepEqual(trialDefaults({ machine: { maxAgents: 3 } }, []), { machine: { minFreeGb: 0 } });
  // The trial looks for the cleanup at the end of a tick, also on a sandbox this machine does not clean up after.
  assert.deepEqual(trialDefaults({ machine: { noCleanup: ['acme/sandbox'], cleanupOnStart: true } }, []), { machine: { cleanupOnStart: true, minFreeGb: 0 } });
});

// ---- signing in ----------------------------------------------------------------------------------------------------

const NOW = '2026-01-01T12:00:00.000Z';
const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });

test('the App signs a short-lived request with its key and asks for a token for one repository', async () => {
  const [head, body, signature] = appJwt(app, Date.parse(NOW)).split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${head}.${body}`).verify(publicKey, signature, 'base64url'));
  const claims = JSON.parse(Buffer.from(body, 'base64url'));
  assert.equal(claims.iss, '42');
  assert.ok(claims.exp - Date.parse(NOW) / 1000 <= 600);

  const asked = [];
  const answers = [null, answer(502, { message: 'Bad Gateway' }), answer(201, { token: 'ghs_madeup' })];
  const fetch = async (url, opts) => {
    asked.push([opts.method, url, opts.body]);
    const a = answers.shift();
    if (!a) throw new TypeError('fetch failed');
    return a;
  };
  // A dropped connection and an answer that GitHub is down are tried again.
  assert.equal(await installationToken(app, 'acme/tools', { fetch, sleep: async () => {} }), 'ghs_madeup');
  assert.equal(asked.length, 3);
  assert.deepEqual(asked[2], ['POST', 'https://api.github.com/app/installations/7/access_tokens', '{"repositories":["tools"]}']);
});

test('a sign-in that fails says why, without the key or the signed request', async () => {
  let jwt;
  const refuse = (status) => async (_, opts) => {
    jwt = opts.headers.Authorization.slice('Bearer '.length);
    return answer(status, { message: 'No.' });
  };
  for (const [status, why] of [[401, /do not belong together/], [404, /no App with this "id", or the App has no installation/], [422, /not installed on this repository/]]) {
    await assert.rejects(installationToken(app, 'acme/tools', { fetch: refuse(status) }), (e) => e instanceof CrewError && why.test(e.message) && !e.message.includes(jwt));
  }
  await assert.rejects(installationToken({ ...app, keyFile: `${keyFile}.gone` }, 'acme/tools', {}), /could not be read: .*ENOENT/);
  const broken = join(home, 'broken.pem');
  writeFileSync(broken, privateKey.slice(0, 200));
  await assert.rejects(installationToken({ ...app, keyFile: broken }, 'acme/tools', {}), (e) => e instanceof CrewError && !e.message.includes(privateKey.split('\n')[1]));
});

test('a token reaches gh in its environment only, and is taken out of whatever gh prints', async () => {
  const token = 'ghs_madeup';
  setIdentity((args) => (repoOf(args) === 'acme/tools' ? { token, app: APP } : null));
  try {
    const seen = [];
    const run = (cmd, args, opts) => {
      seen.push({ args, env: opts.env?.GH_TOKEN });
      return { status: 1, stdout: `out ${token}`, stderr: `bad token ${token}` };
    };
    assert.throws(() => sh('gh', ['issue', 'list', '-R', 'acme/tools'], { run }), (e) => e instanceof CrewError && !e.message.includes(token));
    const soft = await shAsync('gh', ['issue', 'list', '-R', 'acme/tools'], { run: async (...a) => run(...a), allowFail: true });
    assert.doesNotMatch(soft.out + soft.err, /ghs_/);
    sh('gh', ['issue', 'list', '-R', 'acme/other'], { run, allowFail: true });
    sh('git', ['push', '-R', 'acme/tools'], { run, allowFail: true });
    assert.deepEqual(seen.map((s) => s.env), [token, token, undefined, undefined]);
    assert.doesNotMatch(JSON.stringify(seen.map((s) => s.args)), /ghs_/);
  } finally {
    setIdentity(null);
  }
});

// ---- who acts as whom ----------------------------------------------------------------------------------------------

test('the engine\'s commands act as the App; what workers, reviewers and the manager run does not', () => {
  const as = (line, flags = {}) => {
    const [command, ...pos] = line.split(' ');
    return actsAsApp(command, { pos, flags });
  };
  for (const line of ['next', 'board', 'claim 1', 'review-start 4', 'merge 4', 'after-merge start', 'after-merge open', 'round start']) assert.equal(as(line), true, line);
  for (const line of ['show 1', 'submit 1', 'verdict 4', 'report 1', 'ask', 'answer 3', 'task', 'protect', 'doctor', 'cleanup', 'after-merge done', 'round done', 'brief worker 1', 'toString']) assert.equal(as(line), false, line);
  assert.equal(as('brief worker 1', { start: true }), true);
});

test('a call is about the repository it names; one that names none is the login\'s', () => {
  const vars = ['-f', 'owner=acme', '-f', 'name=tools'];
  for (const args of [['pr', 'merge', '4', '-R', 'acme/tools'], ['repo', 'view', 'acme/tools', '--json', 'x'], ['api', '-X', 'POST', 'repos/acme/tools/statuses/abc', '--input', '-'], ['api', 'repos/acme/tools/issues?x=1'], ['api', 'graphql', '-f', 'query=query A { x }', ...vars]]) {
    assert.equal(repoOf(args), 'acme/tools', args.join(' '));
  }
  // Issues of other repositories, the owner's GitHub Project, and who is signed in.
  for (const args of [['api', 'graphql', '-f', 'query=query OutsideIssues { r0: repository(owner: "x", name: "y") { id } }'], ['api', 'graphql', '--input', '-'], ['api', '-i', 'user']]) assert.equal(repoOf(args), null);
});

// ---- who is believed -----------------------------------------------------------------------------------------------

const bot = (login) => ({ __typename: 'Bot', login });
const user = (login) => ({ __typename: 'User', login });
const people = (slug = APP, former = []) => peopleOf('acme/tools', { app: slug, former, record: () => ({}), save: () => {}, ask: () => ({ code: 1, out: '', err: '(HTTP 404)' }) });
const said = (author, text, authorAssociation = 'NONE', id = 'IC_1') => ({ id, body: text, createdAt: NOW, authorAssociation, author });
const RUN = marker('run', { role: 'worker', ref: 'r1' });

test('a marker in a comment by crew\'s own App is read, one by another app or by a person of its name is not', () => {
  const read = (author, who = people(), association) => readMarkers(markComments([said(author, `Started. ${RUN}`, association)], who), 'run');
  assert.deepEqual(read(bot(APP)), [{ at: NOW, role: 'worker', ref: 'r1', byApp: true }]);
  assert.equal(read(bot('Acme-Crew')).length, 1);
  assert.deepEqual(read(bot('other-app')), []);
  assert.deepEqual(read(bot('other-app'), people(), 'CONTRIBUTOR'), []);
  assert.deepEqual(read(user(APP)), []);
  assert.deepEqual(read({ login: APP }), [], 'not known to be an app');
  // Without an App in the settings, no app is believed.
  assert.deepEqual(read(bot(APP), people(null)), []);
  // A marker cannot claim to be the App's.
  const forged = markComments([said(user('acme'), marker('run', { role: 'reviewer', byApp: true }), 'OWNER')], people());
  assert.equal(readMarkers(forged, 'run')[0].byApp, undefined);
});

test('on a project that moved, the former App is believed as having recorded there, and not as the App', () => {
  const NEW = 'acme-second';
  const [moved, silent] = [people(NEW, [APP]), people(NEW)];
  const read = (who) => readMarkers(markComments([said(bot(APP), RUN)], who), 'run');
  assert.deepEqual(read(moved), [{ at: NOW, role: 'worker', ref: 'r1' }], 'counts, without `byApp`');
  assert.deepEqual(read(silent), []);
  assert.equal(moved.outside({ author: bot(APP) }), null);
  assert.deepEqual(silent.outside({ author: bot(APP) }), { did: 'opened', who: null });
  // A person of its name is still not it.
  assert.deepEqual(readMarkers(markComments([said(user(APP), RUN)], moved), 'run'), []);
});

test('an issue by crew\'s own App counts, unless someone without access edited it; one by another app does not', () => {
  const { outside } = people();
  assert.equal(outside({ author: bot(APP) }), null);
  assert.deepEqual(outside({ author: bot('other-app') }), { did: 'opened', who: null });
  assert.deepEqual(outside({ author: bot(APP), editor: bot('other-app'), lastEditedAt: NOW }), { did: 'edited', who: null });
  assert.equal(outside({ author: user('acme'), editor: bot(APP), lastEditedAt: NOW }), null);
  assert.deepEqual(writtenOutside({ author: bot(APP) }, () => false), { did: 'opened', who: null });
});

test('a comment read over REST is by the App only when GitHub says an app of that name wrote it', () => {
  const rest = (login, type) => ({ id: 1, body: RUN, created_at: NOW, updated_at: NOW, author_association: 'NONE', user: { login, type } });
  const list = shape.comments([rest(`${APP}[bot]`, 'Bot'), rest(APP, 'User'), rest('other-app[bot]', 'Bot'), { ...rest('x', 'User'), user: null }]);
  assert.deepEqual(list.map((c) => c.author), [bot(APP), user(APP), bot('other-app'), null]);
  assert.deepEqual(markComments(list, people()).map(trusted), [true, false, false, false]);
  // Who set a status, named the same way.
  assert.deepEqual(shape.statuses([{ context: 'crew/review', state: 'success', creator: { login: `${APP}[bot]`, type: 'Bot' } }])[0].creator, bot(APP));
});

// ---- the review status ---------------------------------------------------------------------------------------------

const SHA = 'b'.repeat(40);
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const by = (author, minutes, kind, data, canWrite = true) => ({ body: `x ${marker(kind, { ...data, sha: SHA, at: ago(minutes) })}`, createdAt: ago(minutes), author, authorAssociation: 'NONE', canWrite, ...(author.login === APP ? { byApp: true } : {}) });
const started = by(bot(APP), 30, 'run', { role: 'reviewer', ref: 'r1' });
const approved = by(user('acme'), 10, 'verdict', { result: 'approve' });
const rejected = by(user('acme'), 10, 'verdict', { result: 'reject' });

/** Pull request 40 as lib/snapshot.mjs reads it, with `state` set on its head by `creator`. */
const prWith = (state, creator, comments = [], slug = APP) =>
  normalisePr(
    { number: 40, title: 'pr 40', body: 'Closes #4', headRefName: 't/4-x', headRefOid: SHA, isDraft: false, mergeable: 'MERGEABLE', closingIssuesReferences: [{ number: 4 }], comments, statusCheckRollup: state ? [{ __typename: 'StatusContext', context: 'crew/review', state, startedAt: ago(30), creator }] : [] },
    DEFAULT_CONFIG,
    new Set([4]),
    slug,
  );
const task = { number: 4, title: 'task 4', kind: 'task', state: 'in-review', labels: ['task', 'in-review'], deps: [], area: [], priority: false, updatedAt: ago(5) };
const planFor = (pr) => plan({ now: NOW, issues: [task], prs: [pr], deps: { 4: { state: 'OPEN' } }, runs: {}, releases: {}, requests: {}, asks: {}, playbook: null, afterMerge: null }, DEFAULT_CONFIG);
const does = (pr) => planFor(pr).actions.map((a) => a.do);
const tryMerge = (pr) => {
  const calls = [];
  const out = mergeIfApproved({ pr, checks: { state: 'green', failed: [] }, setStatus: (s) => calls.push(s.state), merge: () => calls.push('merge') });
  return { merged: out.merged, calls };
};

test('a passing status set with another identity lets no merge through when the App is required', () => {
  for (const creator of [user('acme'), bot('other-app'), user(APP), null]) {
    const pr = prWith('SUCCESS', creator);
    assert.deepEqual(tryMerge(pr), { merged: false, calls: [] });
    // The commit has had no review: one is planned, and the board says why the status counts for nothing.
    assert.deepEqual(does(pr), ['review']);
    assert.match(planFor(pr).notes.join(' '), /was set by .*, not by crew's own GitHub App, so it does not count/);
    // The same while a reviewer is on it: the review goes on.
    assert.deepEqual(does(prWith('SUCCESS', creator, [started])), []);
    assert.equal(tryMerge(prWith('SUCCESS', creator, [started])).merged, false);
    // Nor does it hide that the reviewer sent the commit back.
    assert.deepEqual(does(prWith('SUCCESS', creator, [started, rejected])), ['rework']);
  }
  // The App's own does, and so does anyone's on a project without an App.
  assert.deepEqual(tryMerge(prWith('SUCCESS', bot(APP))), { merged: true, calls: ['merge'] });
  assert.deepEqual(does(prWith('SUCCESS', bot(APP))), ['merge']);
  assert.deepEqual(tryMerge(prWith('SUCCESS', user('acme'), [], null)), { merged: true, calls: ['merge'] });
});

test('the review status of a former App lets nothing merge, and a review it recorded makes no verdict count', () => {
  const NEW = 'acme-second';
  for (const former of [[APP], []]) {
    const marked = (list) => markComments(list.map(({ canWrite: _c, byApp: _b, ...c }) => c), people(NEW, former));
    assert.deepEqual(tryMerge(prWith('SUCCESS', bot(APP), [], NEW)), { merged: false, calls: [] });
    assert.deepEqual(does(prWith('SUCCESS', bot(APP), [], NEW)), ['review']);
    const reviewed = prWith('PENDING', bot(NEW), marked([started, { ...approved, authorAssociation: 'OWNER' }]), NEW);
    assert.equal(reviewed.verdicts.length, 1);
    assert.equal(reviewed.reviewRuns.length, former.length, 'the run itself is known only where the App is named');
    assert.deepEqual(statusesToSet([reviewed]), []);
    assert.deepEqual(tryMerge(reviewed), { merged: false, calls: [] });
  }
});

test('a verdict handed in becomes the App\'s status, when it answers a review the engine started', () => {
  const pending = (comments) => prWith('PENDING', bot(APP), comments);
  assert.deepEqual(statusesToSet([pending([started, approved])]), [{ pr: 40, sha: SHA, result: 'approve' }]);
  assert.deepEqual(statusesToSet([pending([started, rejected])]), [{ pr: 40, sha: SHA, result: 'reject' }]);
  assert.deepEqual(does(pending([started, approved])), ['merge']);
  assert.deepEqual(tryMerge(pending([started, approved])), { merged: true, calls: ['success', 'merge'] });
  // A status by the login on top of the App's, as crew set it before, takes nothing from the verdict.
  assert.deepEqual(tryMerge(prWith('SUCCESS', user('acme'), [started, approved])).calls, ['success', 'merge']);

  const loginRun = by(user('acme'), 30, 'run', { role: 'reviewer', ref: 'r1' });
  const noVerdict = {
    'no review was started': [approved],
    'the review was recorded by someone else': [loginRun, approved],
    'it came before the review': [by(user('acme'), 40, 'verdict', { result: 'approve' }), started],
    'its author has no write access': [started, by(user('eve'), 10, 'verdict', { result: 'approve' }, false)],
    'another app gave it': [started, by(bot('other-app'), 10, 'verdict', { result: 'approve' }, false)],
  };
  for (const [why, comments] of Object.entries(noVerdict)) {
    assert.deepEqual(statusesToSet([pending(comments)]), [], why);
    assert.deepEqual(tryMerge(pending(comments)), { merged: false, calls: [] }, why);
  }
  // Without an App nothing changes: the reviewer's own command sets the status, so nothing waits to be set.
  const without = prWith('PENDING', undefined, [loginRun, approved], null);
  assert.deepEqual(statusesToSet([without]), []);
  assert.equal(verdictWithoutStatus(without).result, 'approve');
});

test('where a review stands is read from the App\'s status, else from the reviewers recorded on the commit', () => {
  const runs = [{ role: 'reviewer', sha: SHA, at: ago(20) }];
  assert.deepEqual(ownReview({ review: null, reviewRuns: runs, sha: SHA }, APP), { byApp: true, review: null });
  assert.deepEqual(ownReview({ review: { state: 'ERROR', at: ago(1), creator: bot(APP) }, reviewRuns: runs, sha: SHA }, APP), { byApp: true, review: { state: 'ERROR', at: ago(1) } });
  assert.deepEqual(ownReview({ review: { state: 'SUCCESS', at: ago(1), creator: user('acme') }, reviewRuns: runs, sha: SHA }, APP), { byApp: true, review: { state: 'PENDING', at: ago(20) }, foreignStatus: 'acme' });
  assert.equal(ownReview({ review: { state: 'SUCCESS', at: ago(1), creator: user('acme') }, reviewRuns: runs, sha: 'c'.repeat(40) }, APP).review, null);
});

test('with an App, a reviewer\'s verdict is its comment alone', () => {
  const comments = [];
  const pr = { number: 40, sha: SHA, reviewRuns: [], verdicts: [] };
  assert.deepEqual(giveVerdict({ pr, result: 'approve', body: 'Right.', at: NOW, comment: (t) => comments.push(t), setStatus: null }), { commented: true });
  assert.equal(comments.length, 1);
});

// ---- the merge rule, and crew doctor -------------------------------------------------------------------------------

test('the merge rule can take the review status from the App only, and is read back', () => {
  const cfg = { requiredChecks: ['ci'] };
  assert.deepEqual(requiredStatuses(cfg), [{ context: 'crew/review' }, { context: 'ci' }]);
  const required = requiredStatuses(cfg, 42);
  assert.deepEqual(required, [{ context: 'crew/review', integration_id: 42 }, { context: 'ci' }]);
  const ruleset = (list) => ({ rules: [{ type: 'deletion' }, { type: 'required_status_checks', parameters: { required_status_checks: list } }] });
  assert.equal(reviewAppIn(ruleset(required)), 42);
  assert.equal(reviewAppIn(ruleset(requiredStatuses(cfg))), null);
  assert.equal(reviewAppIn(null), null);
});

test('crew doctor names what the installation may do, what it lacks and what is too wide', async () => {
  assert.deepEqual(installationReport({ permissions: { ...APP_NEEDS, workflows: 'write' }, repository_selection: 'selected' }).tooWide, []);
  const wide = { ...APP_NEEDS, checks: 'write', administration: 'write', statuses: 'read' };
  const report = installationReport({ permissions: wide, repository_selection: 'all' });
  assert.deepEqual(report.tooWide, ['it is installed on every repository of the account', 'administration: write', 'checks: write']);
  assert.deepEqual(report.missing, ['statuses: write']);
  assert.equal(report.may.administration, 'write');

  const answers = { '/app': { slug: 'renamed' }, '/app/installations/7': { permissions: wide, repository_selection: 'all' }, '/app/installations/7/access_tokens': { token: 'ghs_madeup' } };
  const fetch = async (url) => answer(200, answers[url.replace('https://api.github.com', '')]);
  const seen = await examineApp(app, 'acme/tools', { fetch });
  assert.equal(seen.app.acts, true);
  assert.equal(seen.problems.length, 3);
  assert.match(seen.problems.join(' '), /GitHub says renamed.*lacks permissions it needs: statuses: write.*may do more than crew needs: .*administration: write/);
  assert.doesNotMatch(JSON.stringify(seen), /ghs_/);
  // A key that does not work is one problem, not one per question.
  assert.equal((await examineApp(app, 'acme/tools', { fetch: async () => answer(401, { message: 'No.' }) })).problems.length, 1);
  assert.deepEqual((await examineApp({ ...app, keyFile: null }, 'acme/tools', {})).problems, []);
});
