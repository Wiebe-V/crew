// The way in: someone with only Node, git, `gh` and Claude Code runs `crew new` and `crew run`. The real commands, from an
// empty home folder, with stand-ins for GitHub (testing/fake-github.mjs, FAKE_LIVE) and `claude` (testing/fake-claude.mjs).
// And what is said when something is missing, or there is nothing to do. Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'crew-first-run-')));
process.env.CREW_HOME = join(dir, 'home');

const { PRELOAD, logged, noT3 } = await import('../testing/fake-github.mjs');
const { KIT, nextStep } = await import('../lib/briefs.mjs');
const { checksNote } = await import('../lib/model.mjs');
const { emptyBoardNote } = await import('../lib/plan.mjs');
const { CrewError, GH_NOT_FOUND, GH_SIGNED_OUT, ghMissing, sh, shAsync } = await import('../lib/sh.mjs');

const windows = process.platform === 'win32';
const slashed = (path) => path.replace(/\\/g, '/');
const AS_BEFORE = 'Run `crew role setup` and follow it from "Start the engine".';

// ---- the rules and the words -------------------------------------------------------------------------------------------

test('what is next is the engine thread where T3 Code is, and `crew run` where it is not', () => {
  assert.equal(nextStep({ t3: true, folder: '/work/demo', merge: 'a pull request', gated: false }), AS_BEFORE);
  const plain = nextStep({ t3: false, folder: '/work/demo' });
  assert.match(plain, /^Run `crew run` in a terminal and leave it open.*open a chat with your agent in \/work\/demo and say what you want\.$/);
  const first = nextStep({ t3: false, folder: '/work/demo', merge: 'https://example.test/pr/3', gated: false });
  assert.match(first, /^Merge https:\/\/example\.test\/pr\/3 first.*`crew protect`.*`crew run`/);
  for (const text of [plain, first]) assert.doesNotMatch(text, /T3 Code|engine|\n/);
});

test('a board without an open task or question says what to do, and one with either does not', () => {
  assert.match(emptyBoardNote([{ kind: 'playbook' }], '/work/demo'), /nothing to do\. Open a chat with your agent in \/work\/demo and say what you want\.$/);
  for (const kind of ['task', 'question']) assert.equal(emptyBoardNote([{ kind }], '/work/demo'), null);
});

test('a project without checks is told so, once it names none of either kind', () => {
  assert.match(checksNote({ checks: [], requiredChecks: [] }), /No checks configured/);
  assert.equal(checksNote({ checks: ['npm test'], requiredChecks: [] }), null);
  assert.equal(checksNote({ checks: [], requiredChecks: ['ci'] }), null);
});

test('a `gh` that is not there or not signed in is said in words, also where a failure is allowed', async () => {
  const gone = { error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) };
  const out = { status: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login\n' };
  for (const [r, words] of [[gone, GH_NOT_FOUND], [out, GH_SIGNED_OUT]]) {
    const says = (e) => e instanceof CrewError && e.message === words && !/\n/.test(words);
    for (const allowFail of [false, true]) {
      assert.throws(() => sh('gh', ['api', 'user'], { allowFail, run: () => r }), says);
      await assert.rejects(shAsync('gh', ['api', 'user'], { allowFail, run: async () => r }), says);
    }
  }
  // A folder that is gone gives the same error, and another program is not `gh`.
  assert.throws(() => sh('gh', ['api', 'user'], { cwd: join(dir, 'not there'), run: () => gone }), /^Error: gh: spawn gh ENOENT/);
  assert.throws(() => sh('git', ['status'], { run: () => gone }), /^Error: git: spawn gh ENOENT/);
  // Another failure is still the caller's to read.
  assert.equal(sh('gh', ['api', 'user'], { allowFail: true, run: () => ({ status: 1, stdout: '', stderr: 'HTTP 404' }) }).code, 1);

  const missing = (r) => ghMissing({ run: async () => r });
  assert.equal(await missing(gone), GH_NOT_FOUND);
  assert.equal(await missing({ status: 1, stderr: 'no oauth token found for github.com' }), GH_SIGNED_OUT);
  // Signed in, a version that does not know the question, and no answer in time.
  for (const r of [{ status: 0, stdout: 'x', stderr: '' }, { status: 1, stderr: 'unknown command "token"' }, { status: null, timedOut: true, stderr: '' }]) assert.equal(await missing(r), null);
});

test('the quick start names the two commands and nothing of T3 Code, which comes after it', () => {
  const readme = readFileSync(`${KIT}/README.md`, 'utf8').replace(/\r\n/g, '\n');
  const [, quick, rest] = /\n## Quick start\n([\s\S]*?)(\n## [\s\S]*)/.exec(readme);
  assert.doesNotMatch(quick, /T3|t3_|engine thread|crew role setup/);
  const order = ['gh auth login', 'npm link', 'crew new ', 'crew run'].map((c) => quick.indexOf(c));
  assert.ok(order.every((at, i) => at > (order[i - 1] ?? 0)), order.join());
  assert.match(quick, /Claude Code/);
  assert.match(rest, /^\n## With T3 Code\n/);
});

// ---- the real commands -------------------------------------------------------------------------------------------------

const FAKE = fileURLToPath(new URL('../testing/fake-claude.mjs', import.meta.url));
const bin = join(dir, 'programs');
mkdirSync(bin);
const claude = join(bin, windows ? 'claude.cmd' : 'claude');
writeFileSync(claude, windows ? `@echo off\r\n"${process.execPath}" "${FAKE}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
chmodSync(claude, 0o755);

/** Waits until `ready()` gives something. The limit only ends a test that hangs: a busy machine takes many times as long. */
async function until(ready, what) {
  for (const from = Date.now(); Date.now() - from < 5 * 60_000; await new Promise((resolve) => setTimeout(resolve, 100))) {
    const found = ready();
    if (found) return found;
  }
  throw new Error(`It took too long: ${what()}`);
}

const made = [];
/** A machine nobody used crew on: an empty home folder, a folder to work in, and a GitHub with nothing on it. */
function machine({ t3 = false, hasClaude = true, board = {} } = {}) {
  const root = join(dir, `machine ${made.length + 1}`);
  const [user, work, sessions, origin] = ['user', 'work', 'sessions', 'origin.git'].map((n) => join(root, n));
  for (const d of [user, work, sessions]) mkdirSync(d, { recursive: true });
  const [file, log, launches] = ['board.json', 'gh.log', 'claude.log'].map((n) => join(root, n));
  writeFileSync(file, JSON.stringify({ issues: [], prs: [], origin, ...board }));
  const { CREW_HOME: _, CREW_PINNED: __, CREW_AGENT: ___, T3CODE_CLI_PATH: ____, T3CODE_HOME: _____, ...inherited } = process.env;
  // Windows has one PATH, whatever its letters are. Whoever runs the tests may have a `claude` of their own on it.
  const pathName = Object.keys(inherited).find((k) => k.toLowerCase() === 'path');
  const others = inherited[pathName].split(delimiter).filter((f) => f && !['claude', 'claude.exe', 'claude.cmd'].some((n) => existsSync(join(f, n))));
  const env = { ...inherited, [pathName]: [...(hasClaude ? [bin] : []), ...others].join(delimiter), ...noT3(user), ...(t3 ? { FAKE_NO_T3: '', T3CODE_CLI_PATH: claude } : {}), FAKE_BOARD: file, FAKE_LIVE: '1', FAKE_LOG: log, FAKE_CLAUDE_LOG: launches, FAKE_CLAUDE_SESSIONS: sessions, NODE_OPTIONS: `--import=${PRELOAD}` };
  const words = (args) => [`${KIT}/bin/crew.mjs`, ...args];
  const home = join(user, '.crew');
  const m = {
    home,
    work,
    crew: (args, more = {}) => new Promise((resolve) => execFile(process.execPath, words(args), { cwd: work, encoding: 'utf8', env: { ...env, ...more }, windowsHide: true }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }))),
    json: async (...args) => {
      const r = await m.crew(args);
      assert.equal(r.code, 0, r.err);
      return JSON.parse(r.out);
    },
    /** `crew run` until what it printed or logged matches, and then stopped. Returns what it printed. */
    run: async (wanted, more = {}) => {
      const child = spawn(process.execPath, words(['run']), { cwd: work, env: { ...env, ...more }, windowsHide: true });
      let out = '';
      for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => (out += d));
      const ended = new Promise((resolve) => child.on('close', resolve));
      try {
        await until(() => wanted.test(`${out}\n${m.log()}`) || child.exitCode !== null, () => `${out}\n${m.log()}`);
      } finally {
        child.kill('SIGKILL');
        await ended;
      }
      assert.match(`${out}\n${m.log()}`, wanted);
      return out;
    },
    board: () => JSON.parse(readFileSync(file, 'utf8')),
    agents: () => logged(launches).filter((l) => l.args[0] === '-p'),
    calls: () => logged(log),
    log: () => (existsSync(join(home, 'run.log')) ? readFileSync(join(home, 'run.log'), 'utf8') : ''),
    ended: () => {
      const at = join(home, 'agents');
      const states = existsSync(at) ? readdirSync(at).map((id) => JSON.parse(readFileSync(join(at, id, 'agent.json'), 'utf8')).state) : [];
      return states.every((s) => ['ended', 'stopped', 'failed'].includes(s));
    },
  };
  made.push(m);
  return m;
}
after(async () => {
  for (const m of made) await until(() => m.ended(), () => 'the agents to end');
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

const linesWith = (text, part) => text.split('\n').filter((l) => l.includes(part));

describe('the first run', { concurrency: 3 }, () => {
  test('crew new and crew run take a first ready task to its merge, and crew doctor is content', async () => {
    const m = machine();
    assert.deepEqual(readdirSync(join(m.home, '..')), []);
    const project = slashed(join(m.work, 'tools'));
    const began = await m.json('new', 'tools');
    assert.deepEqual([began.repo, began.dir, began.next], ['acme/tools', project, nextStep({ t3: false, folder: project })]);

    const doctor = await m.json('doctor', '--repo', 'acme/tools');
    assert.deepEqual([doctor.ok, doctor.problems], [true, []]);
    assert.match(doctor.notes.join('\n'), /No checks configured/);

    // What the manager does in the owner's chat.
    const task = await m.json('task', '--ready', '--repo', 'acme/tools', '--title', 'Add the field', '--text', '## Goal\n\nSomething small.\n\n## Acceptance criteria\n\n- [ ] A test shows it.\n');
    const out = await m.run(/done: merge /);
    assert.match(out, /with real agents, started with Claude Code/);
    assert.doesNotMatch(m.log(), /FAILED/);
    const { issues, prs } = m.board();
    assert.deepEqual([issues.find((i) => i.number === task.issue).state, prs.map((p) => p.state)], ['CLOSED', ['MERGED']]);
    assert.equal(m.agents().length, 2);
  });

  test('with nothing to do yet, crew run says to open a chat, or how to make a project', async () => {
    const m = machine();
    const none = await m.run(/Next look at/);
    assert.equal(linesWith(none, 'There is no crew project on this machine yet. Make one with `crew new <name>`').length, 1, none);
    await m.json('new', 'tools');
    const empty = await m.run(/Next look at/);
    assert.equal(linesWith(empty, `nothing to do. Open a chat with your agent in ${slashed(join(m.work, 'tools'))} and say what you want.`).length, 1, empty);
    assert.equal(m.agents().length, 0);
  });

  test('gh that is not signed in, or not there, is one line that says what to do, and nothing is half made', async () => {
    const m = machine({ board: { signedOut: true } });
    for (const [more, words] of [[{}, GH_SIGNED_OUT], [{ FAKE_NO_GH: '1' }, GH_NOT_FOUND]]) {
      const refused = await m.crew(['new', 'tools'], more);
      assert.deepEqual([refused.code, refused.err], [1, `crew: ${words}\n`]);
      const out = await m.run(/Next look at/, more);
      assert.equal(linesWith(out, words).length, 1, out);
      assert.match(out, /`crew run` can stay open: it looks again in 5 minutes\./);
      const doctor = await m.crew(['doctor', '--repo', 'acme/tools'], more);
      assert.equal(doctor.code, 1);
      assert.ok(doctor.err.includes(words), doctor.err);
    }
    // The same command has to work once `gh` does.
    assert.equal(existsSync(join(m.work, 'tools')), false);
  });

  test('claude that is not there, or not signed in, is said by crew run before anything is reserved, and by crew doctor', async () => {
    const m = machine({ hasClaude: false });
    await m.json('new', 'tools');
    await m.json('task', '--ready', '--repo', 'acme/tools', '--title', 'Add the field', '--text', '## Goal\n\nSomething small.\n\n## Acceptance criteria\n\n- [ ] A test shows it.\n');
    const missing = /Claude Code's command `claude` was not found.*Install Claude Code/;
    const out = await m.run(/Next look at/);
    assert.equal(out.split('\n').filter((l) => missing.test(l)).length, 1, out);
    assert.match((await m.json('doctor', '--repo', 'acme/tools')).problems.join('\n'), missing);
    assert.deepEqual(m.board().issues.find((i) => i.title === 'Add the field').labels, ['task', 'ready']);

    const other = machine();
    await other.json('new', 'tools');
    const signedOut = { FAKE_CLAUDE_STATUS: '{"loggedIn":false}' };
    assert.equal(linesWith(await other.run(/Next look at/, signedOut), 'Run `claude auth login`').length, 1);
    const doctor = JSON.parse((await other.crew(['doctor', '--repo', 'acme/tools'], signedOut)).out);
    assert.deepEqual([doctor.ok, doctor.problems.length], [false, 1]);
    assert.match(doctor.problems[0], /Claude Code is not signed in/);
  });

  test('with T3 Code, crew new says what it said before', async () => {
    const m = machine({ t3: true });
    assert.equal((await m.json('new', 'tools')).next, AS_BEFORE);
  });
});
