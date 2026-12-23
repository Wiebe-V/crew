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

const { PRELOAD, logged, written } = await import('../testing/fake-github.mjs');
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
  config: { managerRounds: false },
  issues: [issue(4, ['task', 'in-review'], { comments: [said(bot('acme-crew'), 'NONE', 60, 'run', { role: 'worker', ref: 'w1', thread: 't1' })] }), ...more],
  prs: [{ number: 40, title: 'pr 40', url: 'https://example.test/40', body: 'Closes #4', headRefName: 't/4-x', headRefOid: SHA, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: ago(20), state: 'OPEN', closingIssuesReferences: [{ number: 4 }], comments, statusCheckRollup: [{ __typename: 'StatusContext', context: 'crew/review', createdAt: ago(30), ...status }], mergeCommit: { oid: 'e'.repeat(40) } }],
  elsewhere: { 'other/place': { issues: [issue(3, [], { state: 'CLOSED' })] } },
});

// Stands in for GitHub's answer to the App's own requests, beside testing/fake-github.mjs for `gh`. What the App shows GitHub is logged, so that the
// tests can look for it everywhere else.
const preload = `
import { appendFileSync } from 'node:fs';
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
  const env = { ...clean, CREW_HOME: home, FAKE_BOARD: file(`${name}.json`, JSON.stringify(from)), FAKE_LOG: log, FAKE_SIGNED: signed, ...more };
  const lines = (path) => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []);
  const calls = () => logged(log);
  const what = (x) => {
    const w = written(x);
    return w?.comment ? 'comment' : /\/statuses\//.test(w?.did ?? '') ? `status ${JSON.parse(x.input).state}` : w?.did;
  };
  const m = {
    calls,
    signed: () => lines(signed),
    // Writes, as `<who> <what>`, in order.
    writes: () => calls().filter(written).map((x) => `${x.as} ${what(x)}`),
    run: (...args) =>
      new Promise((resolve) => {
        execFile(process.execPath, ['--import', PRELOAD, '--import', pathToFileURL(hook).href, `${KIT}/bin/crew.mjs`, ...args], { cwd: folder, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => {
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
    // The second is the engine's sign of life (test/watch-cli.test.mjs).
    assert.deepEqual(m.writes(), ['app status success', 'app POST repos/acme/tools/issues']);
    assert.equal(m.signed().length, 1, 'one sign-in per command');
    // Another repository is not the App's: that one question is the login's.
    const asLogin = m.calls().filter((x) => x.as === 'login');
    assert.equal(asLogin.length, 1);
    assert.match(asLogin[0].args.join(' '), /repos\/other\/place\/issues\/3/);
  });

  test('crew merge sets the status as the App before it merges', async () => {
    const m = machine(board({ state: 'PENDING', creator: OWN }, [reviewer(OWN), verdict(LOGIN, 'OWNER')]));
    const out = okay(await m.run('merge', '40'));
    assert.equal(out.merged, true);
    assert.equal(out.reviewStatus, "set from the reviewer's verdict");
    assert.deepEqual(m.writes().slice(0, 2), ['app status success', 'app pr merge']);
  });

  test('crew next and crew merge ask GitHub whether a stacked branch holds its base, and answer the same', async () => {
    const [mine, base] = [SHA, 'e'.repeat(40)];
    const stacked = (compared) => {
      const b = board({ state: 'SUCCESS', creator: OWN }, [reviewer(OWN), verdict(LOGIN, 'OWNER')]);
      b.issues[0].comments = [said(bot('acme-crew'), 'NONE', 60, 'run', { role: 'worker', stackOn: { issue: 3, pr: 39, branch: 't/3-y', sha: 'c'.repeat(40) } }), said(bot('acme-crew'), 'NONE', 59, 'run', { role: 'worker', ref: 'w1', thread: 't1' })];
      b.prs.push({ ...b.prs[0], number: 39, state: 'MERGED', headRefName: 't/3-y', headRefOid: 'c'.repeat(40), closingIssuesReferences: [], comments: [], mergeCommit: { oid: base } });
      return { ...b, compared: { [`${base}...${mine}`]: compared } };
    };
    const both = async (compared) => {
      const m = machine(stacked(compared));
      const p = okay(await m.run('next')).actions.map((a) => a.reason ?? a.do);
      return [p, okay(await m.run('merge', '40'))];
    };
    // In it, not in it, and no answer: no rework was ever handed out, so without an answer it does not merge.
    const [held, behind, unknown] = await Promise.all([both({ behind_by: 0 }), both({ behind_by: 3 }), both(null)]);
    assert.deepEqual([held[0], held[1].merged], [['merge'], true]);
    for (const [does, merge] of [behind, unknown]) {
      assert.deepEqual([does, merge.merged], [['stack-merged'], false]);
      assert.match(merge.why, /main was not merged into this branch since/);
    }
  });

  test('a passing status set by the login or another app merges nothing', async () => {
    for (const creator of [LOGIN, bot('other-app')]) {
      const m = machine(board({ state: 'SUCCESS', creator }, []));
      const [p, merge] = await Promise.all([m.run('next'), m.run('merge', '40')]);
      assert.deepEqual(okay(p).actions.map((a) => a.do), ['review']);
      assert.equal(okay(merge).merged, false);
      // Only the engine's sign of life.
      assert.deepEqual(m.writes(), ['app POST repos/acme/tools/issues']);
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
    assert.deepEqual(m.writes(), ['login comment']);
    assert.deepEqual(m.signed(), []);
    assert.ok(m.calls().every((x) => x.as === 'login'));
  });

  test('without the setting everything is the login\'s, and the reviewer sets the status', async () => {
    const m = machine(board({ state: 'PENDING', creator: LOGIN }, [reviewer(LOGIN, 'OWNER')]), { app: false });
    okay(await m.run('verdict', '40', '--sha', SHA, '--approve', '--body-file', verdictFile));
    okay(await m.run('next'));
    assert.deepEqual(m.writes(), ['login comment', 'login status success', 'login POST repos/acme/tools/issues']);
    assert.ok(m.calls().every((x) => x.as === 'login'));
    assert.deepEqual(m.signed(), []);
  });

  test('a pending status the App did not set reserves no review: crew next plans it and crew review-start takes it', async () => {
    const reserve = async (creator) => {
      const b = board({}, []);
      delete b.prs[0].statusCheckRollup;
      const m = machine({ ...b, prStatuses: [{ context: 'crew/review', state: 'pending', description: 'x', created_at: ago(2), creator }] });
      const planned = okay(await m.run('next')).actions.some((a) => a.do === 'review');
      return [planned, (await m.run('review-start', '40')).code];
    };
    assert.deepEqual(await Promise.all([reserve(LOGIN), reserve(OWN)]), [[true, 0], [false, 1]]);
  });

  test('a key that may not read checks still says who set the review status', async () => {
    const seen = async (creator, comments) => {
      const b = board({}, comments);
      delete b.prs[0].statusCheckRollup;
      const m = machine({ ...b, limited: true, actions: false, prStatuses: [{ context: 'crew/review', state: 'success', description: 'x', created_at: ago(5), creator }] });
      return okay(await m.run('merge', '40')).merged;
    };
    assert.deepEqual(await Promise.all([seen(OWN, [reviewer(OWN), verdict(LOGIN, 'OWNER')]), seen(LOGIN, [])]), [true, false]);
  });

  test('a limit used up for the login does not hold the App back, and the other way round', async () => {
    const stderr = 'gh: API rate limit already exceeded for user ID 1.';
    const next = async (as) => {
      const m = machine({ ...board({ state: 'PENDING', creator: OWN }, [reviewer(OWN)]), refusals: [{ as, match: 'graphql', except: 'query RateLimit', stderr }] });
      const p = okay(await m.run('next'));
      return { m, does: p.actions.map((a) => a.do) };
    };
    const [login, app] = await Promise.all([next('login'), next('app')]);
    assert.equal(login.does.includes('come-back'), false);
    assert.deepEqual(app.does, ['come-back']);
    // When it resets was asked as the App: the login's answer is about other limits.
    assert.deepEqual(app.m.calls().filter((x) => x.args.join(' ').includes('query RateLimit')).map((x) => x.as), ['app']);
    // A reviewer's own command, run as the login, goes on.
    okay(await app.m.run('verdict', '40', '--sha', SHA, '--approve', '--body-file', verdictFile));
  });

  test('crew overview shows the App\'s limits beside the login\'s', async () => {
    const m = machine(board({ state: 'PENDING', creator: OWN }, [reviewer(OWN)]));
    okay(await m.run('next'));
    const data = okay(await m.run('overview', '--json'));
    assert.deepEqual(data.limits.map((l) => [l.of, l.limits.map((x) => x.limit)]), [['login', ['graphql', 'core']], ['acme-crew on acme', ['graphql', 'core']]]);
    assert.match((await m.run('overview')).out, /GitHub's hourly limits for crew's own App, acme-crew on acme\n {2}GraphQL: 4000 of 5000 left/);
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
