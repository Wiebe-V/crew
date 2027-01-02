// The workers' own GitHub key: that a worker's `gh` and `git` use it and nobody else's do, that it shows up nowhere, and
// what `crew doctor` says a key may do. Real commands and real git; only `gh` and GitHub's answers are made up.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-worker-key-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
process.env.CREW_HOME = join(dir, 'home');
const { PRELOAD, answer, logged } = await import('../testing/fake-github.mjs');
const { CREW, KIT } = await import('../lib/briefs.mjs');
const { CrewError, setIdentity, setWorkerKey, sh, shAsync } = await import('../lib/sh.mjs');
const { keyEnv, readWorkerKey, readWorkerKeys, runWithKey, useWorkerKey, withWorkerKey } = await import('../lib/worker-key.mjs');
const { LOGIN, WORKERS, examineKey, loginNotes, workerFindings } = await import('../lib/key-rights.mjs');
const { trialDefaults } = await import('../lib/trial.mjs');

const KEY = 'github_pat_madeup0123456789ABCDEF';
const OWNERS = 'owners-own-password';
const forward = (path) => path.replace(/\\/g, '/');

// ---- the setting ---------------------------------------------------------------------------------------------------

test('the setting names a file for each project, and an error never repeats a key pasted into it', () => {
  assert.deepEqual(readWorkerKeys(undefined, 'defaults.json', dir), {});
  assert.deepEqual(readWorkerKeys({ 'Acme/Tools': 'k.txt', 'acme/b': join(dir, 'b.txt') }, 'defaults.json', dir), { 'acme/tools': forward(join(dir, 'k.txt')), 'acme/b': forward(join(dir, 'b.txt')) });
  for (const bad of [KEY, [KEY], { 'acme/tools': KEY }, { 'acme/tools': { key: KEY } }, { [KEY]: 'k.txt' }, { 'acme/tools': '' }]) {
    assert.throws(() => readWorkerKeys(bad, 'defaults.json', dir), (e) => e instanceof CrewError && /machine\.workerKeys/.test(e.message) && !e.message.includes(KEY));
  }
});

test('a key file is read whatever ends its line, and a file that holds something else is refused without saying what', () => {
  const file = join(dir, 'some-key.txt');
  writeFileSync(file, `\uFEFF${KEY}\r\n`);
  assert.equal(readWorkerKey(file), KEY);
  for (const text of ['', `${KEY} ${KEY}`, `token: ${KEY}`]) {
    writeFileSync(file, text);
    assert.throws(() => readWorkerKey(file), (e) => e instanceof CrewError && !e.message.includes(KEY));
  }
  assert.throws(() => readWorkerKey(join(dir, 'none.txt')), /could not be read/);
});

test('a trial of a new version finds the keys where they are', () => {
  const settings = { machine: { maxAgents: 3, workerKeys: { 'acme/tools': 'k.txt' } } };
  assert.deepEqual(trialDefaults(settings, [], readWorkerKeys(settings.machine.workerKeys, 'x', dir)), { machine: { minFreeGb: 0, workerKeys: { 'acme/tools': forward(join(dir, 'k.txt')) } } });
});

// ---- every call through lib/sh.mjs -----------------------------------------------------------------------------------

test('with the key in use gh and git both get it, in their environment only; without it nothing is added', async () => {
  const seen = [];
  const run = (cmd, args, opts) => {
    seen.push({ cmd, args, env: opts.env });
    return { status: 1, stdout: `out ${KEY}`, stderr: `bad token ${KEY}` };
  };
  const both = async () => {
    for (const [cmd, args] of [['gh', ['issue', 'list', '-R', 'acme/tools']], ['git', ['push', 'origin', 'HEAD']]]) {
      assert.throws(() => sh(cmd, args, { run }), (e) => e instanceof CrewError && (!e.message.includes(KEY) || !seen.at(-1).env));
      await shAsync(cmd, args, { run: async (...a) => run(...a), allowFail: true });
    }
  };
  await both();
  assert.deepEqual(seen.map((s) => s.env), [undefined, undefined, undefined, undefined]);
  seen.length = 0;
  // Also where crew's own App would make the call.
  setIdentity(() => ({ token: 'ghs_apps', app: 'acme-crew' }));
  useWorkerKey(KEY);
  try {
    await both();
    assert.deepEqual(seen.map((s) => s.env.GH_TOKEN), [KEY, KEY, KEY, KEY]);
    assert.ok(seen.every((s) => Number(s.env.GIT_CONFIG_COUNT) >= 4 && !JSON.stringify(s.args).includes(KEY)));
    const soft = sh('gh', ['issue', 'list'], { run, allowFail: true });
    assert.equal((soft.out + soft.err).includes(KEY), false);
  } finally {
    setWorkerKey(null);
    setIdentity(null);
  }
  assert.throws(() => withWorkerKey(KEY, () => { throw new CrewError('x'); }));
  seen.length = 0;
  sh('git', ['push'], { run, allowFail: true });
  assert.equal(seen[0].env, undefined, 'the login again, also after a failure');
});

// ---- real git ------------------------------------------------------------------------------------------------------

// The owner's sign-in, as a machine's own settings hold it.
const gitconfig = join(dir, 'owner.gitconfig');
writeFileSync(gitconfig, `[credential]\n\thelper = "!f() { echo username=owner; echo password=${OWNERS}; }; f"\n[user]\n\tname = t\n\temail = t@example.invalid\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n`);
const { GH_TOKEN: _own, GITHUB_TOKEN: _too, ...clean } = process.env;
const ownersEnv = { ...clean, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
const fill = (env) => spawnSync('git', ['credential', 'fill'], { cwd: dir, env, input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8' }).stdout;

test('git signs in to GitHub with the key and not with what the machine has, and never over SSH', () => {
  assert.match(fill(ownersEnv), new RegExp(`password=${OWNERS}`));
  const env = { ...ownersEnv, ...keyEnv(KEY, ownersEnv) };
  assert.match(fill(env), new RegExp(`password=${KEY}`));
  assert.doesNotMatch(fill(env), new RegExp(OWNERS));
  const url = (address) => execFileSync('git', ['ls-remote', '--get-url', address], { cwd: dir, env, encoding: 'utf8' }).trim();
  for (const ssh of ['git@github.com:acme/tools.git', 'ssh://git@github.com/acme/tools.git']) assert.equal(url(ssh), 'https://github.com/acme/tools.git');
  const other = spawnSync('git', ['ls-remote', 'git@github.example.invalid:acme/tools.git'], { cwd: dir, env, encoding: 'utf8' });
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /over https, never over SSH/);
  // The key is not among git's settings, which `git config --list` prints, and settings given this way before are kept.
  const given = { ...ownersEnv, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'crew.test', GIT_CONFIG_VALUE_0: 'kept' };
  const list = execFileSync('git', ['config', '--list'], { cwd: dir, env: { ...given, ...keyEnv(KEY, given) }, encoding: 'utf8' });
  assert.match(list, /crew\.test=kept/);
  assert.equal(list.includes(KEY), false);
});

test('what gh or git prints of the key is taken out, other bytes stay as they are, and the exit code is theirs', () => {
  const [out, err] = [[], []];
  const bytes = Buffer.from([0, 255, 10, 195, 40]);
  const run = () => ({ status: 3, stdout: Buffer.concat([bytes, Buffer.from(KEY), bytes]), stderr: Buffer.from(`no: ${KEY}\n`) });
  assert.equal(runWithKey('gh', ['auth', 'token'], KEY, { run, out: { write: (b) => out.push(b) }, err: { write: (b) => err.push(b) } }), 3);
  assert.deepEqual(Buffer.concat(out), Buffer.concat([bytes, Buffer.from('(key)'), bytes]));
  assert.equal(Buffer.concat(err).toString(), 'no: (key)\n');
});

// ---- the commands, end to end ----------------------------------------------------------------------------------------

const AT = '2026-06-01T12:00:00Z';
const BRIEF = '## Goal\n\nSomething.\n\n## Acceptance criteria\n\n- [ ] It works.\n';
const SHA = 'b'.repeat(40);
const every = [];
let made = 0;

/** A machine with a checkout of acme/tools on a task's branch; `key`: its workers have a key. Pushes are recorded with who git signed in as. */
function machine({ key = true, board = {}, env: more = {} } = {}) {
  const home = join(dir, `machine ${(made += 1)}`);
  const cwd = join(home, 'a checkout');
  const origin = join(home, 'origin.git');
  mkdirSync(join(home, 'crew'), { recursive: true });
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, env: ownersEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(cwd, 'a.txt'), '1\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'One');
  git('push', '-q', 'origin', 'main');
  git('switch', '-q', '-c', 't/7-change-a');
  writeFileSync(join(cwd, 'a.txt'), '2\n');
  git('commit', '-q', '-am', 'Two');
  const pushes = join(home, 'pushes.txt');
  const hook = join(cwd, '.git', 'hooks', 'pre-push');
  mkdirSync(join(cwd, '.git', 'hooks'), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\nprintf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill | grep password >> "${forward(pushes)}"\n`, { mode: 0o755 });
  const keyFile = join(home, 'crew', 'worker-key.txt');
  if (key) {
    writeFileSync(keyFile, `${KEY}\n`);
    writeFileSync(join(home, 'crew', 'defaults.json'), JSON.stringify({ machine: { workerKeys: { 'Acme/tools': 'worker-key.txt' } } }));
  }
  const log = join(home, 'gh.log');
  const boardFile = join(home, 'board.json');
  const issue = (number, labels) => ({ number, title: `Issue ${number}`, labels, body: BRIEF, comments: [], createdAt: AT, updatedAt: AT });
  const pr = { number: 40, title: 'pr 40', url: 'https://example.test/40', body: 'Closes #8', headRefName: 't/8-x', headRefOid: SHA, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: AT, closingIssuesReferences: [{ number: 8 }], comments: [] };
  writeFileSync(boardFile, JSON.stringify({ config: {}, issues: [issue(7, ['task', 'in-progress']), issue(8, ['task', 'in-progress'])], prs: [pr], ...board }));
  const env = { ...ownersEnv, CREW_HOME: join(home, 'crew'), FAKE_BOARD: boardFile, FAKE_LOG: log, ...more };
  const run = (...args) =>
    new Promise((resolve) => {
      execFile(process.execPath, ['--import', PRELOAD, `${KIT}/bin/crew.mjs`, ...args], { cwd, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => {
        every.push({ args, out, err, home, keyFile });
        resolve({ code: e ? e.code : 0, out, err });
      });
    });
  return {
    run,
    home,
    onGitHub: () => git('remote', 'set-url', 'origin', 'https://github.com/acme/tools.git'),
    who: () => [...new Set(logged(log).map((c) => c.as))],
    calls: () => logged(log),
    pushes: () => (existsSync(pushes) ? readFileSync(pushes, 'utf8').trim().split(/\r?\n/) : []),
  };
}
const REPO = ['--repo', 'acme/tools'];
const bodyFile = join(dir, 'body.md');
writeFileSync(bodyFile, 'Something.\n');
const okay = (r) => {
  assert.equal(r.code, 0, r.err);
  return r.out;
};

describe('the workers\' key, end to end', { concurrency: 3 }, () => {
  test('what a worker runs with as-worker uses the key for gh and for git; the same without it uses the login', async () => {
    const work = async (m, prefix) => {
      // None of them needs what another did, so they run two at a time.
      const both = async (...commands) => (await Promise.all(commands.map((c) => m.run(...prefix, ...c, ...REPO)))).forEach(okay);
      await both(['show', '7'], ['submit', '7', '--title', 'Change a', '--body-file', bodyFile]);
      await both(['ask', '--title', 'Red?', '--body-file', bodyFile, '--blocks', '7'], ['wait', '8', '--on', '7', '--reason', 'It waits.']);
      return { who: m.who(), pushes: m.pushes() };
    };
    const [worker, login, without] = await Promise.all([work(machine(), ['as-worker']), work(machine(), []), work(machine({ key: false }), [])]);
    assert.deepEqual(worker, { who: ['worker'], pushes: [`password=${KEY}`] });
    // The engine, a reviewer and the manager on the same machine, and any machine without the setting.
    assert.deepEqual(login, { who: ['login'], pushes: [`password=${OWNERS}`] });
    assert.deepEqual(without, login);
  });

  test('gh and git of the worker\'s own run with the key of the folder\'s project', async () => {
    const m = machine();
    m.onGitHub();
    okay(await m.run('as-worker', 'gh', 'issue', 'list', '--state', 'open', '--label', 'task'));
    assert.deepEqual(m.calls().map((c) => [c.as, c.args.join(' ')]), [['worker', 'issue list --state open --label task']]);
    // `git` with its own flags, one of them a flag of crew's too.
    assert.match(okay(await m.run('as-worker', 'git', 'log', '--oneline', '-1')), /Two/);
    assert.equal((await m.run('as-worker', 'git', 'rev-parse', '--verify', 'nowhere')).code, 128);
  });

  test('as-worker without a key for the project, or not as the first word, is refused and asks GitHub nothing', async () => {
    const m = machine({ key: false });
    const no = await m.run('as-worker', 'show', '7', ...REPO);
    assert.equal(no.code, 1);
    assert.match(no.err, /no GitHub key for the workers of acme\/tools/);
    assert.match((await m.run('show', 'as-worker', ...REPO)).err, /issue number/);
    assert.match((await m.run(...REPO, 'as-worker', 'show', '7')).err, /as-worker is the first word/);
    assert.deepEqual(m.calls().filter((c) => c.args.join(' ').includes('issues/7')), []);
  });

  test('a worker\'s brief is read with the key and tells it to use the key; others\' briefs are as they were', async () => {
    const [m, plain] = [machine({ board: { keys: {} } }), machine({ key: false })];
    const briefs = [['worker', '7'], ['rework', '40'], ['reviewer', '40']];
    const [mine, theirs] = await Promise.all([m, plain].map((x) => Promise.all(briefs.map(async (b) => okay(await x.run('brief', ...b, ...REPO))))));
    for (const text of mine.slice(0, 2)) {
      assert.ok(text.includes(`run:  ${CREW} as-worker\n`));
      assert.ok(text.includes(`\`${CREW} as-worker gh ...\` and \`${CREW} as-worker git ...\``));
    }
    assert.equal(mine[2], theirs[2]);
    for (const text of theirs) assert.equal(text.includes('as-worker'), false);
    assert.deepEqual(m.who().sort(), ['login', 'worker']);
    assert.deepEqual(plain.who(), ['login']);
    // The key may not read checks or statuses, so a worker's brief does not ask for them.
    const asked = m.calls().filter((c) => c.as === 'worker').map((c) => c.args.join(' '));
    assert.ok(asked.length > 3);
    assert.deepEqual(asked.filter((a) => /statusCheckRollup|\/status|check-runs|actions\//.test(a)), []);
    // The message the engine passes on is the engine's to ask for.
    const engine = machine();
    const start = okay(await engine.run('brief', 'worker', '7', '--start', ...REPO));
    assert.ok(start.includes(`${CREW} brief worker 7`));
    assert.deepEqual(engine.who(), ['login']);
  });

  test('crew doctor reports a wide login, a narrow workers\' key and what GitHub leaves unknown', async () => {
    const role = { admin: true, maintain: true, push: true, triage: true, pull: true };
    const m = machine({ board: { keys: { login: { scopes: 'repo, workflow, gist, read:org', role }, worker: { can: ['contents', 'issues', 'pull_requests'] } } } });
    const [said, without] = (await Promise.all([m, machine({ key: false })].map((x) => x.run('doctor', ...REPO)))).map((r) => JSON.parse(okay(r)));
    assert.deepEqual(said.keys.login.tooWide, ['administration', 'workflows', 'the scope gist']);
    assert.ok(said.notes.some((n) => /gh login may do more .*Administration, Workflows, the scope gist/.test(n)));
    assert.deepEqual([said.keys.workers.missing, said.keys.workers.tooWide], [[], []]);
    assert.deepEqual(said.keys.workers.unknown, ['workflows', 'other_repositories', 'others']);
    assert.ok(said.notes.some((n) => /does not say whether the workers' key may use: Workflows/.test(n)));
    assert.deepEqual(said.problems.filter((p) => /key/.test(p)), []);
    // Without the setting there is nothing to say of a workers' key.
    assert.deepEqual(Object.keys(without.keys), ['login']);
  });
});

// ---- what a key may do -------------------------------------------------------------------------------------------------

describe('what crew doctor says of a key, from recorded answers', () => {
  const examine = (key, role) => {
    const b = { issues: [], keys: { login: key } };
    const calls = [];
    const ask = (args, input) => {
      calls.push(args);
      const r = answer(b, args, input);
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    return { ...examineKey(ask, { slug: 'acme/tools', base: 'main', role }), calls };
  };
  const role = { admin: true, push: true, pull: true };

  test('a login with administration and workflow rights is too wide, and one without them is not', () => {
    const wide = examine({ scopes: 'repo, workflow, project', role }, LOGIN);
    assert.deepEqual(wide.tooWide, ['administration', 'workflows']);
    assert.equal(wide.calls.length, 1, 'its scopes say it all');
    const narrow = examine({ scopes: 'repo, read:org', role: { ...role, admin: false } }, LOGIN);
    assert.deepEqual([narrow.missing, narrow.tooWide, narrow.unknown, loginNotes(narrow)], [[], [], [], []]);
  });

  test('a key with only what a worker needs is not too wide; one with statuses or administration is, by name', () => {
    const can = ['contents', 'issues', 'pull_requests'];
    const good = examine({ can }, WORKERS);
    assert.deepEqual([good.works, good.missing, good.tooWide], [true, [], []]);
    assert.deepEqual(workerFindings(good).problems, []);
    const wide = examine({ can: [...can, 'statuses', 'administration'] }, WORKERS);
    assert.deepEqual(wide.tooWide, ['statuses', 'administration']);
    assert.match(workerFindings(wide).problems.join(), /more than a worker needs: Commit statuses, Administration/);
    const poor = examine({ can: ['contents'] }, WORKERS);
    assert.deepEqual(poor.missing, ['issues', 'pull_requests']);
    // The owner's login, or a classic key like it, is no key for a worker.
    assert.deepEqual(examine({ scopes: 'repo, workflow', role }, WORKERS).tooWide, ['statuses', 'administration', 'workflows', 'other_repositories']);
  });

  test('a key GitHub says nothing about is unknown, never fine', () => {
    const silent = examineKey(() => ({ code: 1, out: '', err: 'EOF' }), { slug: 'acme/tools', base: 'main', role: WORKERS });
    assert.equal(silent.works, null);
    assert.ok(Object.values(silent.may).every((v) => v === 'unknown'));
    assert.match(workerFindings(silent).notes.join(), /does not say whether the workers' key may use: Contents, Issues, Pull requests, Commit statuses/);
    assert.match(loginNotes(silent).join(), /unknown/);
    // It sees the repository, and nothing it is asked after that gets an answer crew knows.
    const vague = examineKey((args) => ({ code: 1, out: args.at(-1) === 'repos/acme/tools' ? 'HTTP/2.0 200 OK\r\n\r\n{}' : 'HTTP/2.0 500 X\r\n\r\n{}', err: '' }), { slug: 'acme/tools', base: 'main', role: WORKERS });
    assert.deepEqual([vague.works, vague.missing, vague.tooWide], [true, [], []]);
    assert.ok(Object.values(vague.may).every((v) => v === 'unknown'));
    // A classic key whose account's rights here are left out of the answer.
    assert.ok(examine({ scopes: 'repo' }, LOGIN).unknown.includes('administration'));
  });

  test('a key GitHub does not take is a problem', () => {
    const bad = examine({ bad: true }, WORKERS);
    assert.equal(bad.works, false);
    assert.match(workerFindings(bad).problems.join(), /does not work: GitHub does not accept it/);
  });
});

// ---- the key shows up nowhere ----------------------------------------------------------------------------------------

test('the key is in no output, error, argument, comment or file but its own, also when a call fails and repeats it', async () => {
  const leaky = machine({ env: { FAKE_LEAK: '1' } });
  // `ask --blocks` lists the pull requests, which fails with the key in its message.
  const failed = await leaky.run('as-worker', 'ask', '--title', 'Red?', '--body-file', bodyFile, '--blocks', '7', '--timing', ...REPO);
  assert.equal(failed.code, 1);
  assert.match(failed.err, /bad credentials: \(token\) \(token\)/);
  leaky.onGitHub();
  const own = await leaky.run('as-worker', 'gh', 'pr', 'list');
  assert.equal(own.code, 1);
  assert.match(own.err, /bad credentials: \(key\) \(key\)/);
  okay(await leaky.run('where'));

  const pasted = machine();
  const settings = join(dir, `machine ${made}`, 'crew', 'defaults.json');
  writeFileSync(settings, JSON.stringify({ machine: { workerKeys: { 'acme/tools': KEY } } }));
  for (const command of [['where'], ['as-worker', 'show', '7', ...REPO], ['brief', 'worker', '7', ...REPO]]) {
    const r = await pasted.run(...command);
    assert.equal(r.code, 1);
    assert.match(r.err, /holds a key itself/);
  }

  const filesIn = (path) => (statSync(path).isDirectory() ? readdirSync(path).flatMap((f) => filesIn(join(path, f))) : [path]);
  // What this test ran itself is in the list, so the loops below never look at nothing, also when it runs alone.
  assert.deepEqual([leaky, pasted].map((m) => every.filter((e) => e.home === m.home).length), [3, 3]);
  for (const { args, out, err } of every) assert.equal((out + err).includes(KEY), false, `crew ${args.join(' ')}`);
  for (const { home, keyFile } of new Map(every.map((e) => [e.home, e])).values()) {
    // The key's own file, the settings it was pasted into above, and this test's record of what git signed in with.
    for (const f of filesIn(home)) if (![keyFile, settings].includes(f) && !f.endsWith('pushes.txt')) assert.equal(readFileSync(f, 'latin1').includes(KEY), false, f);
  }
});
