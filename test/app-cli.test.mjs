// The real commands on a project with crew's own GitHub App, end to end against a made-up GitHub: who each call is made
// as, and that the App's key, its signed request and its token show up nowhere.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-app-cli-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.CREW_HOME = join(dir, 'home');

const { KIT } = await import('../lib/briefs.mjs');
const { marker } = await import('../lib/model.mjs');

const TOKEN = 'ghs_42_madeuptokenofanhour';
const SHA = 'b'.repeat(40);
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const user = (login) => ({ __typename: 'User', login });
const bot = (login) => ({ __typename: 'Bot', login });
const BRIEF = '## Goal\n\nSomething small.\n\n## Acceptance criteria\n\n- [ ] It works.\n';

const issue = (number, labels, over = {}) => ({ number, title: `Issue ${number}`, url: `https://example.test/${number}`, createdAt: ago(100), updatedAt: ago(50), state: 'OPEN', author: user('acme'), editor: null, lastEditedAt: null, labels, body: BRIEF, comments: [], ...over });
let ids = 0;
const said = (author, authorAssociation, minutes, kind, data) => ({ id: `IC_${(ids += 1)}`, body: `x ${marker(kind, { ...data, at: ago(minutes) })}`, createdAt: ago(minutes), authorAssociation, author });
const reviewer = (author, association = 'NONE') => said(author, association, 30, 'run', { role: 'reviewer', ref: 'r1', sha: SHA });
const verdict = (author, association, result = 'approve') => said(author, association, 10, 'verdict', { result, sha: SHA });

/** A board with a task whose pull request is in review: `status` is `{ state, creator }` on its head, `comments` on it. */
const board = (status, comments, more = []) => ({
  issues: [issue(4, ['task', 'in-review'], { comments: [said(bot('acme-crew'), 'NONE', 60, 'run', { role: 'worker', ref: 'w1', thread: 't1' })] }), ...more],
  status: { ...status, createdAt: ago(30) },
  pr: { number: 40, title: 'pr 40', url: 'https://example.test/40', body: 'Closes #4', headRefName: 't/4-x', headRefOid: SHA, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: ago(20), state: 'OPEN', closingIssuesReferences: [{ number: 4 }], comments },
});

const fakeGh = `
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const input = args.includes('-') ? readFileSync(0, 'utf8') : '';
const b = JSON.parse(readFileSync(process.env.FAKE_BOARD, 'utf8'));
const token = process.env.GH_TOKEN ?? '';
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ as: token ? 'app' : 'login', args, input }) + '\\n');
const ok = (value) => { process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value)); process.exit(0); };
const no = (why) => { process.stderr.write(why); process.exit(1); };
const [a, c, n] = args;
// gh does not do this; if it, or anything it calls, ever repeats its token, crew must not pass it on.
if (process.env.FAKE_LEAK && a === 'pr') no('bad credentials: ' + token + ' ' + token);
const node = (i) => ({ ...i, labels: { nodes: i.labels.map((name) => ({ name })) }, comments: { totalCount: i.comments.length, nodes: i.comments } });
if (a === 'repo') ok('PRIVATE');
// As gh gives them: a comment's author by name only, and a status without who set it.
const pr = { ...b.pr, comments: b.pr.comments.map((x) => ({ ...x, author: { login: x.author.login } })), statusCheckRollup: [{ __typename: 'StatusContext', context: 'crew/review', state: b.status.state, startedAt: b.status.createdAt }], mergeCommit: { oid: 'e'.repeat(40) } };
if (a === 'pr' && c === 'list') ok(args.includes('--base') ? [] : [pr]);
if (a === 'pr' && c === 'view') ok(pr);
if (a === 'issue' && c === 'view') ok({ comments: b.issues.find((i) => String(i.number) === n).comments });
if (a === 'issue' && c === 'list') ok([]);
if (a !== 'api') ok('');
if (args.includes('POST') || args.includes('DELETE')) ok({});
if (c.includes('/statuses') || c.includes('/rulesets')) ok([]);
if (c.includes('/compare/')) ok({ ahead_by: 0, files: [] });
if (c !== 'graphql') no('unexpected request: ' + args.join(' '));
const query = args.find((x) => x.startsWith('query='))?.slice(6);
const op = /^query (\\w+)/.exec(query)[1];
const data = { repository: { id: 'R_1' } };
const { repository } = data;
const comments = [...b.pr.comments, ...b.issues.flatMap((i) => i.comments)];
for (const m of query.matchAll(/(by\\d+): nodes\\(ids: (\\[[^\\]]*\\])\\)/g)) data[m[1]] = JSON.parse(m[2]).map((id) => comments.find((x) => x.id === id));
if (op === 'Origins') { if (query.includes('s0: object')) repository.s0 = { status: { context: b.status } }; }
else if (op === 'OutsideIssues') { data.r0 = { i3: { __typename: 'Issue', state: 'CLOSED', title: 'Elsewhere' } }; }
else if (op === 'DefaultBranchFile') repository.defaultBranchRef = { name: 'main', target: { oid: 'd'.repeat(40), file: { object: { text: '{"managerRounds":false}' } } } };
else if (op === 'IssueView') repository.issueOrPullRequest = node(b.issues.find((i) => args.includes('number=' + i.number)));
else if (op === 'IssuesByNumber') { for (const m of query.matchAll(/i(\\d+): issue\\(/g)) { const i = b.issues.find((x) => x.number === Number(m[1])); if (i) repository['i' + m[1]] = node(i); } }
else for (const m of query.matchAll(/(\\w+): issues\\(states: (\\w+|\\[OPEN, CLOSED\\])[^{]*(?:\\{[^}]*\\}[^{)]*?(?:labels: (\\[[^\\]]*\\]))?)?\\)/g)) {
  const labels = m[3] ? JSON.parse(m[3]) : null;
  repository[m[1]] = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: b.issues.filter((i) => m[2].includes(i.state) && (!labels || i.labels.some((l) => labels.includes(l)))).map(node) };
}
ok({ data });
`;
// Stands in for gh and for GitHub's answer to the App's own requests. What the App shows GitHub is logged, so that the
// tests can look for it everywhere else.
const preload = `
import cp from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
for (const name of ['spawn', 'spawnSync']) {
  const real = cp[name];
  cp[name] = (cmd, args, opts) => (cmd === 'gh' ? real(process.execPath, [process.env.FAKE_GH, ...args], opts) : real(cmd, args, opts));
}
syncBuiltinESMExports();
globalThis.fetch = async (url, opts) => {
  appendFileSync(process.env.FAKE_SIGNED, opts.headers.Authorization.slice(7) + '\\n');
  if (process.env.FAKE_REFUSE) return { ok: false, status: 401, json: async () => ({ message: 'Bad credentials' }) };
  return { ok: true, status: 201, json: async () => ({ token: '${TOKEN}' }) };
};
`;
const file = (name, text) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
const gh = file('gh.mjs', fakeGh);
const hook = file('preload.mjs', preload);
const keyFile = file('app-key.pem', privateKey);
const verdictFile = file('verdict.md', 'Every criterion holds.');
const folder = join(dir, 'a project');
mkdirSync(folder);
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/tools.git']]) execFileSync('git', args, { cwd: folder });

const every = [];
let machines = 0;
function machine(from, { app = true, env: more = {} } = {}) {
  const name = `machine ${(machines += 1)}`;
  const home = join(dir, name);
  mkdirSync(home);
  if (app) writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: { app: { slug: 'acme-crew', id: 42, keyFile, projects: { 'acme/tools': { installation: 7 } } } } }));
  const log = join(dir, `${name}.log`);
  const signed = join(dir, `${name}.signed`);
  const { GH_TOKEN: _own, GITHUB_TOKEN: _too, ...clean } = process.env;
  const env = { ...clean, CREW_HOME: home, FAKE_GH: gh, FAKE_BOARD: file(`${name}.json`, JSON.stringify(from)), FAKE_LOG: log, FAKE_SIGNED: signed, ...more };
  const lines = (path) => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []);
  const calls = () => lines(log).map((l) => JSON.parse(l));
  const m = {
    calls,
    signed: () => lines(signed),
    // Writes, as `<who> <what>`, in order.
    writes: () => calls().filter((x) => x.args.includes('POST') || ['comment', 'merge', 'edit', 'close', 'create'].includes(x.args[1])).map((x) => `${x.as} ${x.args.includes('POST') ? `status ${JSON.parse(x.input).state}` : x.args.slice(0, 2).join(' ')}`),
    run: (...args) =>
      new Promise((resolve) => {
        execFile(process.execPath, ['--import', pathToFileURL(hook).href, `${KIT}/bin/crew.mjs`, ...args], { cwd: folder, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => {
          every.push({ args, out, err, home, log, signed });
          resolve({ code: e ? e.code : 0, out: out.trimEnd(), err: err.trim() });
        });
      }),
  };
  return m;
}
const okay = (r) => {
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
};
const OWN = bot('acme-crew');
const LOGIN = user('acme');

describe('a project with crew\'s own App, end to end', { concurrency: 3 }, () => {
  test('a tick reads and writes as the App, sets the status from the verdict handed in, and plans the merge', async () => {
    const waits = issue(5, ['task', 'ready'], { body: `${BRIEF}\nDepends on: other/place#3\n` });
    const m = machine(board({ state: 'PENDING', creator: OWN }, [reviewer(OWN), verdict(LOGIN, 'OWNER')], [waits]));
    const p = okay(await m.run('next'));
    assert.deepEqual(p.actions.map((a) => a.do), ['merge', 'start']);
    assert.deepEqual(m.writes(), ['app status success']);
    assert.equal(m.signed().length, 1, 'one sign-in per command');
    // Another repository is not the App's: that one question is the login's.
    const asLogin = m.calls().filter((x) => x.as === 'login');
    assert.equal(asLogin.length, 1);
    assert.match(asLogin[0].args.join(' '), /OutsideIssues/);
  });

  test('crew merge sets the status as the App before it merges', async () => {
    const m = machine(board({ state: 'PENDING', creator: OWN }, [reviewer(OWN), verdict(LOGIN, 'OWNER')]));
    const out = okay(await m.run('merge', '40'));
    assert.equal(out.merged, true);
    assert.equal(out.reviewStatus, "set from the reviewer's verdict");
    assert.deepEqual(m.writes().slice(0, 2), ['app status success', 'app pr merge']);
  });

  test('a passing status set by the login or another app merges nothing', async () => {
    for (const creator of [LOGIN, bot('other-app')]) {
      const m = machine(board({ state: 'SUCCESS', creator }, []));
      const [p, merge] = await Promise.all([m.run('next'), m.run('merge', '40')]);
      assert.deepEqual(okay(p).actions.map((a) => a.do), ['review']);
      assert.equal(okay(merge).merged, false);
      assert.deepEqual(m.writes(), []);
      // Whether the branch is behind, asked before a review is planned, is the App's to read too.
      assert.deepEqual(m.calls().filter((x) => x.args.join(' ').includes('/compare/')).map((x) => x.as), ['app']);
    }
  });

  test('a review recorded under the App\'s name by a person, or by another app, makes no verdict count', async () => {
    for (const other of [user('acme-crew'), bot('other-app')]) {
      const m = machine(board({ state: 'PENDING', creator: OWN }, [reviewer(other), verdict(LOGIN, 'OWNER')]));
      assert.equal(okay(await m.run('merge', '40')).merged, false);
      assert.deepEqual(m.writes(), []);
    }
  });

  test('a reviewer\'s verdict never asks for the App\'s token and sets no status', async () => {
    const m = machine(board({ state: 'PENDING', creator: OWN }, [reviewer(OWN)]));
    const out = okay(await m.run('verdict', '40', '--sha', SHA, '--approve', '--body-file', verdictFile));
    assert.match(out.status, /the engine sets it/);
    assert.deepEqual(m.writes(), ['login pr comment']);
    assert.deepEqual(m.signed(), []);
    assert.ok(m.calls().every((x) => x.as === 'login'));
  });

  test('without the setting everything is the login\'s, and the reviewer sets the status', async () => {
    const m = machine(board({ state: 'PENDING', creator: LOGIN }, [reviewer(LOGIN, 'OWNER')]), { app: false });
    okay(await m.run('verdict', '40', '--sha', SHA, '--approve', '--body-file', verdictFile));
    okay(await m.run('next'));
    assert.deepEqual(m.writes(), ['login pr comment', 'login status success']);
    assert.ok(m.calls().every((x) => x.as === 'login' && !x.args.join(' ').includes('Origins')));
    assert.deepEqual(m.signed(), []);
  });

  test('a sign-in that fails stops the command and never falls back to the login', async () => {
    const m = machine(board({ state: 'PENDING', creator: OWN }, [reviewer(OWN)]), { env: { FAKE_REFUSE: '1' } });
    const r = await m.run('next');
    assert.equal(r.code, 1);
    assert.match(r.err, /GitHub App \(acme-crew\) could not sign in: GitHub answered 401/);
    assert.deepEqual(m.calls(), []);
  });
});

test('the private key, the signed request and the token are in no output, error, argument, comment or file', async () => {
  const leaky = machine(board({ state: 'PENDING', creator: OWN }, [reviewer(OWN), verdict(LOGIN, 'OWNER')]), { env: { FAKE_LEAK: '1' } });
  const failed = await leaky.run('merge', '40', '--timing');
  assert.equal(failed.code, 1);
  assert.match(failed.err, /bad credentials: \(token\) \(token\)/);
  const pasted = machine(board({ state: 'PENDING', creator: OWN }, []));
  writeFileSync(join(dir, `machine ${machines}`, 'defaults.json'), JSON.stringify({ machine: { app: { slug: 'acme-crew', id: 42, keyFile: privateKey, projects: {} } } }));
  const settings = every.length;
  for (const command of ['where', 'next', 'doctor']) assert.match((await pasted.run(command)).err, /holds the private key itself/);

  const filesIn = (path) => (statSync(path).isDirectory() ? readdirSync(path).flatMap((f) => filesIn(join(path, f))) : [path]);
  const keyLines = privateKey.trim().split('\n').slice(1, -1);
  assert.ok(every.length > 10);
  for (const [i, { args, out, err, home, log, signed }] of every.entries()) {
    const jwts = existsSync(signed) ? readFileSync(signed, 'utf8').trim().split('\n') : [];
    const shown = [out, err, existsSync(log) ? readFileSync(log, 'utf8') : ''];
    // The pasted key is in that machine's settings by the test's own hand.
    const written = filesIn(home).filter((f) => i < settings || !f.endsWith('defaults.json')).map((f) => readFileSync(f, 'utf8'));
    for (const text of [...shown, ...written]) for (const secret of [TOKEN, ...jwts, ...keyLines]) assert.equal(text.includes(secret), false, `crew ${args.join(' ')}`);
  }
});
