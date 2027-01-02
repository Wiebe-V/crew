// `crew run`, the real command against a made-up GitHub (testing/fake-github.mjs). With `--dry-run` it plans what `crew next`
// plans, asks GitHub to change nothing and leaves the machine's folder exactly as it was. With `--once` it does a tick, for
// a project that is set to the program, with a made-up T3 Code (testing/fake-t3.mjs). Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'crew-run-cli-'));
after(async () => {
  await cleanupsDoneIn(dir);
  await removeWhenFree(dir);
});
process.env.CREW_HOME = join(dir, 'home');

const { PRELOAD, logged } = await import('../testing/fake-github.mjs');
const { cleanupsDone, cleanupsDoneIn, removeWhenFree } = await import('../testing/cleanups-done.mjs');
const { fakeT3 } = await import('../testing/fake-t3.mjs');
const { KIT } = await import('../lib/briefs.mjs');
const { marker } = await import('../lib/model.mjs');
const { isWrite } = await import('../lib/writes.mjs');

const HEAD = 'f'.repeat(40);
const DONE = 'e'.repeat(40);
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const said = (body, minutes = 5, author = undefined) => ({ body, createdAt: ago(minutes), authorAssociation: 'OWNER', ...(author ? { author } : {}) });
const issue = (number, title, labels, comments = []) => ({ number, title, url: `https://example.test/${number}`, createdAt: ago(100), updatedAt: ago(5), author: { __typename: 'User', login: 'acme' }, state: 'OPEN', labels, body: '## Goal\n\nSomething small.\n', comments });
const pr = (number, closes, sha, over = {}) => ({ number, title: `pr ${number}`, url: `https://example.test/pr/${number}`, body: `Closes #${closes}`, headRefName: `t/${closes}-x`, headRefOid: sha, isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', updatedAt: ago(5), closingIssuesReferences: [{ number: closes }], comments: [], state: 'OPEN', statusCheckRollup: [], ...over });

// One task to start, one pull request to review, and one whose verdict waits for crew's own App to set its status.
const reviewed = [said(`x ${marker('run', { role: 'reviewer', ref: 'r1', sha: DONE, at: ago(30) })}`, 30, { __typename: 'Bot', login: 'acme-crew' }), said(`x ${marker('verdict', { result: 'approve', sha: DONE, at: ago(10) })}`, 10)];
const board = {
  config: { managerRounds: false },
  issues: [issue(12, 'Add the field', ['task', 'ready']), issue(15, 'Add the footer', ['task', 'in-review']), issue(16, 'Add the header', ['task', 'in-review']), issue(30, 'Which colour?', ['needs-owner'])],
  prs: [pr(40, 15, HEAD), pr(41, 16, DONE, { comments: reviewed, statusCheckRollup: [{ __typename: 'StatusContext', context: 'crew/review', state: 'PENDING', createdAt: ago(30), creator: { __typename: 'Bot', login: 'acme-crew' } }] })],
};

// Where T3 Code makes worktrees: crew notes the folder of any command run in one, which a dry run must not either.
const folder = join(dir, '.t3', 'worktrees', 'tools', 'one');
mkdirSync(folder, { recursive: true });
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/tools.git']]) execFileSync('git', args, { cwd: folder });
const keyFile = join(dir, 'app-key.pem');
writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey);

const HOST = { name: 'attic-box', environmentId: 'env-1', crew: '/srv/kit/bin/crew.mjs', maxAgents: 0, projects: { 'acme/tools': { projectId: 'p', roles: ['worker'] } } };
const APP = { slug: 'acme-crew', id: 42, keyFile, projects: { 'acme/tools': { installation: 7 } } };

const T3 = fakeT3(dir);

let machines = 0;
function machine(b, settings = {}, more = {}) {
  const name = `machine ${(machines += 1)}`;
  const home = join(dir, name);
  mkdirSync(home);
  writeFileSync(join(home, 'defaults.json'), JSON.stringify({ machine: settings }));
  const boardFile = join(dir, `${name}.json`);
  writeFileSync(boardFile, JSON.stringify(b));
  const log = join(dir, `${name}.log`);
  const t3Log = join(dir, `${name}.t3.log`);
  const t3Home = join(dir, `${name} t3`);
  // The commands `crew run` starts get the made-up GitHub from NODE_OPTIONS. No git command reaches the network.
  const { GH_TOKEN: _own, GITHUB_TOKEN: _too, ...clean } = process.env;
  const env = { ...clean, CREW_HOME: home, FAKE_BOARD: boardFile, FAKE_LOG: log, NODE_OPTIONS: `--import=${PRELOAD}`, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.proxy', GIT_CONFIG_VALUE_0: 'http://127.0.0.1:9', T3CODE_CLI_PATH: T3, T3CODE_HOME: t3Home, FAKE_T3_LOG: t3Log, ...more };
  const command = (args) => [`${KIT}/bin/crew.mjs`, ...args];
  const run = (...args) => new Promise((resolve) => execFile(process.execPath, command(args), { cwd: folder, encoding: 'utf8', env, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })));
  return { home, t3Home, run, calls: () => logged(log), t3: () => logged(t3Log), start: (...args) => spawn(process.execPath, command(args), { cwd: folder, env, windowsHide: true }) };
}

/** Every file under a folder with its content and when it was written. */
const contents = (root) => (existsSync(root) ? readdirSync(root, { recursive: true, withFileTypes: true }).map((e) => [join(e.parentPath ?? e.path, e.name), e]).sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, e]) => (e.isFile() ? [p, statSync(p).mtimeMs, readFileSync(p, 'utf8')] : [p])) : []);
const writes = (m) => m.calls().filter((c) => isWrite(c.args, c.input));
/** The headings of the actions a dry run printed: `1. start #12 ...` as `start #12`. */
const headings = (out) => [...out.matchAll(/^\d+\. ([\w-]+ #\d+)/gm)].map((x) => x[1]);

describe('crew run --dry-run', { concurrency: 3 }, () => {
  test('it writes nothing, on GitHub or in the machine\'s folder, where crew next writes both', async () => {
    const m = machine(board, { hosts: [HOST], app: APP, project: { owner: 'acme', number: 1 } });
    const before = contents(m.home);
    const r = await m.run('run', '--dry-run', '--once');
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(contents(m.home), before);
    assert.ok(m.calls().length > 0);
    assert.deepEqual(writes(m), []);
    // It never asked for a token of the App's either.
    assert.ok(m.calls().every((c) => c.as === 'login'));
    assert.match(r.out, /it sets the review status of #41, which was approved/);

    // The same board does have things to write: `crew next`, here with the login, writes its count, its cache and more.
    const other = machine(board, { hosts: [HOST], project: { owner: 'acme', number: 1 } });
    assert.equal((await other.run('next')).code, 0);
    assert.ok(contents(other.home).length > 1);
  });

  test('a folder crew has used already stays as it is too, down to when its files were read', async () => {
    const m = machine(board);
    assert.equal((await m.run('next')).code, 0);
    const before = contents(m.home);
    assert.equal((await m.run('run', '--dry-run', '--once')).code, 0);
    assert.deepEqual(contents(m.home), before);
  });

  test('its actions are those of crew next on the same board, each with its steps', async () => {
    const [a, b] = [machine(board), machine(board)];
    const [dry, next] = await Promise.all([a.run('run', '--dry-run', '--once'), b.run('next')]);
    const planned = JSON.parse(next.out).actions.map((x) => (x.do === 'ask-owner' ? `ask-owner #${x.questions[0].issue}` : `${x.do} #${x.pr ?? x.issue}`));
    assert.deepEqual(headings(dry.out), planned);
    assert.deepEqual(planned, ['merge #41', 'review #40', 'start #12', 'ask-owner #30']);
    for (const line of ['- crew claim 12', '- crew review-start 40', '- crew merge 41', '- crew cleanup --due']) assert.ok(dry.out.split('\n').includes(line), line);
  });

  test('with machine.noCleanup neither the program nor crew next cleans up after that project, crew doctor says so, and a mistyped one is refused', async () => {
    const [off, on] = [machine(board, { noCleanup: ['Acme/Tools'] }), machine(board, { noCleanup: ['acme/other'] })];
    const [dry, next, doctor, dryOn, nextOn, doctorOn] = await Promise.all([off, on].flatMap((m) => [m.run('run', '--dry-run', '--once'), m.run('next'), m.run('doctor')]));
    for (const r of [dry, next, doctor, dryOn, nextOn, doctorOn]) assert.equal(r.code, 0, r.err);
    assert.deepEqual([dry, dryOn].map((r) => r.out.includes('crew cleanup')), [false, true]);
    assert.deepEqual([next, nextOn].map((r) => JSON.parse(r.out).cleanup), [false, undefined]);
    assert.deepEqual([doctor, doctorOn].map((r) => JSON.parse(r.out).notes.some((n) => /^Cleaning up is off for this project on this machine/.test(n))), [true, false]);
    for (const noCleanup of ['acme/tools', ['tools'], [3], true]) assert.match((await machine(board, { noCleanup }).run('next')).err, /machine\.noCleanup in .* must be a list of projects/);
  });

  test('a plan that wants to know how busy a host is says so, and leaves no trace of having asked', async () => {
    const m = machine(board, { hosts: [{ ...HOST, maxAgents: 5 }] });
    assert.equal((await m.run('host')).code, 0);
    const before = contents(m.home);
    const r = await m.run('run', '--dry-run', '--once');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /- read how busy these are: machines .*"host":"attic-box"/);
    assert.match(r.out, /- crew next --as program --load <what it gave>/);
    assert.match(r.out, /start #12 Add the field on attic-box/);
    assert.deepEqual(contents(m.home), before);
    assert.deepEqual(JSON.parse((await m.run('next')).out).loadWanted, [{ host: 'attic-box', environmentId: 'env-1' }]);
  });

  test('a limit that is used up is a plan to wait, and is not written down', async () => {
    const refusal = { match: 'issues?', stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' };
    const m = machine({ ...board, refusals: [refusal] });
    const before = contents(m.home);
    const r = await m.run('run', '--dry-run', '--once');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /1\. come-back/);
    assert.match(r.out, /- wait until \d{4}-/);
    assert.equal(r.out.includes('crew cleanup'), false);
    assert.deepEqual(contents(m.home), before);
  });

  test('without --once it says when it looks again, and goes on', async () => {
    const m = machine({ ...board, config: { ...board.config, heartbeatMinutes: 0.02 } });
    // It goes round the projects this machine has a record of.
    mkdirSync(join(m.home, 'projects'));
    writeFileSync(join(m.home, 'projects', 'acme__tools.json'), '{}');
    const child = m.start('run', '--dry-run');
    let out = '';
    const ended = new Promise((resolve) => child.on('exit', resolve));
    const twice = new Promise((resolve, reject) => {
      const fail = () => reject(new Error(`It did not look twice: ${out}`));
      // Only there to end the test when the program hangs: on a busy machine each of its processes takes many times as long.
      const timer = setTimeout(fail, 5 * 60_000);
      ended.then(() => (clearTimeout(timer), fail()));
      child.stdout.setEncoding('utf8').on('data', (d) => {
        out += d;
        if (out.split('a dry run: nothing below is done').length > 2) resolve(clearTimeout(timer));
      });
    });
    try {
      await twice;
    } finally {
      child.kill();
      await ended;
    }
    assert.match(out, /next look at .* UTC/);
    assert.deepEqual(writes(m), []);
  });

  test('help and the README say that it only prints', async () => {
    assert.match((await machine(board).run('help')).out, /run --dry-run \[--once\] +only prints/);
    assert.match(readFileSync(`${KIT}/README.md`, 'utf8'), /`crew run --dry-run`[^\n]*only prints/);
  });
});

describe('crew agent', { concurrency: 3 }, () => {
  const which = ['--project', folder, '--ref', 'a'.repeat(32), '--thread', 'workflow:made'];
  const helperModel = { provider: 'p', model: 'small', effort: 'low' };

  test('on the sandbox it starts one with the calls of crew run, on the small model, and looks at it', async () => {
    const m = machine(board, { sandbox: 'Acme/tools', helperModel, agentsInSidebar: false });
    const started = await m.run('agent', 'start', '--project', folder, '--title', 'Trial', '--text', 'Say "hello".');
    assert.deepEqual(JSON.parse(started.out || started.err), { ref: 'a'.repeat(32), thread: 'workflow:made' });
    const start = m.t3().find((c) => c.args[0] === 'workflow' && c.args[1] === 'start').args;
    const { brief, base, project, model } = JSON.parse(start[start.indexOf('--input') + 1]);
    assert.deepEqual([brief, base, project, model.model], ['Say "hello".', 'main', folder, 'small']);
    const looked = await m.run('agent', 'look', ...which);
    assert.deepEqual(JSON.parse(looked.out || looked.err), { state: 'working', said: [] });
    assert.deepEqual(writes(m), []);
  });

  test('stop cancels its run and says so when that did not work', async () => {
    const m = machine(board, { sandbox: 'acme/tools', helperModel }, { FAKE_T3_REFUSES: 'No running T3 Code server uses it.' });
    const r = await m.run('agent', 'stop', ...which);
    assert.equal(r.code, 1);
    assert.match(r.err, /No running T3 Code server/);
    assert.deepEqual(m.t3().map((c) => c.args.slice(0, 3)), [['workflow', 'cancel', 'a'.repeat(32)], ['thread', 'show', 'workflow:made']]);
  });

  test('it refuses any project but the sandbox, and a call that does not say which agent', async () => {
    for (const settings of [{}, { sandbox: 'acme/other' }]) {
      const m = machine(board, settings);
      assert.match((await m.run('agent', 'start', '--project', folder, '--title', 'T', '--text', 'x')).err, /sandbox project only; acme\/tools is not that/);
      assert.deepEqual([m.t3(), m.calls()], [[], []]);
    }
    const m = machine(board, { sandbox: 'acme/tools' });
    assert.match((await m.run('agent', 'stop', '--project', folder)).err, /needs --ref/);
    assert.match((await m.run('agent', 'list')).err, /Usage: crew agent/);
    assert.deepEqual(m.t3(), []);
  });
});

describe('crew run --once', { concurrency: 3 }, () => {
  const small = { config: { managerRounds: false }, issues: [issue(12, 'Add the field', ['task', 'ready']), issue(30, 'Which colour?', ['needs-owner'])], prs: [] };
  /** A machine on which the program runs the project. */
  const byProgram = (b, settings, more) => {
    const m = machine(b, settings, more);
    mkdirSync(join(m.home, 'projects'));
    writeFileSync(join(m.home, 'projects', 'acme__tools.json'), JSON.stringify({ runBy: 'program' }));
    return m;
  };
  const comments = (m) => writes(m).filter((c) => c.args.some((a) => a.endsWith('/comments'))).map((c) => JSON.parse(c.input).body);

  test('it refuses a project that is not set to the program, before it reads or starts anything', async () => {
    // Also the sandbox: the setting alone says who runs a project.
    for (const settings of [{}, { sandbox: 'acme/tools' }]) {
      const m = machine(board, settings);
      const r = await m.run('run', '--once');
      assert.equal(r.code, 1);
      assert.match(r.err, /did nothing for acme\/tools\. The engine thread runs this project/);
      assert.match(r.err, /crew engine --run-by program/);
      assert.deepEqual([m.calls(), m.t3(), contents(m.t3Home)], [[], [], []]);
    }
  });

  test('it reserves, starts and records a worker, opens the thread with questions, and says what it did', async () => {
    const m = byProgram(small, { agentsInSidebar: false });
    const r = await m.run('run', '--once');
    assert.equal(r.code, 0, r.err);
    const { done } = JSON.parse(r.out);
    assert.deepEqual(done.slice(0, 2), [{ action: 'start #12 Add the field' }, { action: 'ask-owner #30' }]);
    // It asks for a cleanup, which cannot fetch from a repository that is not there: that is in the log, with the project.
    assert.deepEqual(done.slice(2), []);
    await cleanupsDone([m.home]);
    assert.match(readFileSync(join(m.home, 'run.log'), 'utf8'), /^\S+ acme\/tools: FAILED: cleanup: git fetch -q origin .*\n$/);

    const [reserved, started] = comments(m).filter((b) => b.includes('"role":"worker"'));
    assert.doesNotMatch(reserved, /"ref"/);
    assert.match(started, /"ref":"a{32}","thread":"workflow:made"/);

    // The message went through the shell of the system as it was.
    const start = m.t3().find((c) => c.args[1] === 'start' && c.args[0] === 'workflow').args;
    const input = JSON.parse(start[start.indexOf('--input') + 1]);
    assert.match(input.brief, /Run this command first[^]*bin\/crew\.mjs" brief worker 12\n/);
    assert.equal(input.title, '#12 Add the field');
    assert.equal(input.base, 'main');
    const asked = m.t3().find((c) => c.args[1] === 'start' && c.args[0] === 'thread');
    assert.ok(asked.args.includes('Questions for you · tools'));
    assert.match(asked.input, /brief inbox/);
    assert.ok(existsSync(join(m.t3Home, 'workflows', 'crew-agent.ts')));
  });

  test('when T3 Code cannot start agents it says why, and nothing is reserved', async () => {
    for (const why of ['Workflows are off on this server. Turn them on in its Settings > Labs > Workflows', 'No running T3 Code server uses C:/x. Start T3 Code, then retry.']) {
      const m = byProgram(small, {}, { FAKE_T3_REFUSES: why });
      const r = await m.run('run', '--once');
      assert.equal(r.code, 1);
      assert.ok(r.err.includes(why), r.err);
      assert.deepEqual(writes(m), []);
    }
    const m = byProgram(small, { agentsWith: 't3-code' }, { T3CODE_CLI_PATH: join(dir, 'nowhere', 't3.cmd') });
    const r = await m.run('run', '--once');
    assert.match(r.err, /`t3` was not found/);
    assert.deepEqual(writes(m), []);
  });

  test('a helper model that is mistyped is refused by name, before anything starts', async () => {
    for (const helperModel of ['small', { provider: 'p' }, { provider: 'p', model: 'm', effort: 3 }]) {
      const m = byProgram(small, { helperModel });
      assert.match((await m.run('run', '--once')).err, /machine\.helperModel in .* must be/);
      assert.deepEqual([writes(m), m.t3()], [[], []]);
    }
  });

  test('no work goes to a machine whose load cannot be read, and an agent on one the settings do not name is left alone', async () => {
    const away = { ...HOST, maxAgents: 5 };
    const m = byProgram(small, { hosts: [away] });
    const r = await m.run('run', '--once');
    assert.deepEqual(JSON.parse(r.out).done[0], { action: 'start #12 Add the field' }, r.err);

    // One its settings do not name, silent for a day.
    const run = { role: 'worker', ref: 'r', thread: 't', host: 'unknown', at: ago(1440) };
    const other = byProgram({ ...small, issues: [issue(12, 'Add the field', ['task', 'in-progress'], [said(`x ${marker('run', run)}`, 1440)])] }, {});
    const left = await other.run('run', '--once');
    assert.match(JSON.parse(left.out).done[0]?.left ?? left.out + left.err, /do not name/);
    assert.deepEqual(other.t3().filter((c) => c.args[1] === 'start'), []);
    assert.deepEqual(writes(other).filter((c) => c.args.some((a) => a.includes('/issues/12'))), []);
  });
});
