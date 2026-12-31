// The calls on agents of Claude Code (lib/claude.mjs) with real processes and a stand-in for `claude`
// (testing/fake-claude.mjs), whose first word says what an agent does. Everything lives in a throwaway folder.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'crew-claude-')));
const LOG = join(dir, 'claude.log');
Object.assign(process.env, { CREW_HOME: join(dir, 'crew home'), FAKE_CLAUDE_LOG: LOG, FAKE_CLAUDE_SESSIONS: join(dir, 'sessions') });
// crew run by an agent: its own settings, and the owner's.
Object.assign(process.env, { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'outer', CLAUDE_EFFORT: 'max', T3CODE_THREAD_ID: 'outer', CREW_PINNED: 'somewhere', CREW_AGENT: 'outer', CLAUDE_CONFIG_DIR: join(dir, 'config'), ANTHROPIC_BASE_URL: 'https://example.test' });
// Where T3 Code is goes along (below), and so does how the owner signs in to Claude Code and where its shell is. Whoever
// runs the tests may have any of these set.
for (const name of Object.keys(process.env)) if (/^(T3CODE_(HOME|CLI_PATH)|CLAUDE_CODE_(OAUTH_TOKEN|GIT_BASH_PATH|USE_\w+|SKIP_\w+_AUTH))$/.test(name)) delete process.env[name];
mkdirSync(process.env.FAKE_CLAUDE_SESSIONS);

const { claudeAgents, envFor, findClaude } = await import('../lib/claude.mjs');
const { AGENTS, isAgentId, readAgent, saidFile, writeAgent } = await import('../lib/claude-keeper.mjs');
const { t3Agents } = await import('../lib/agents.mjs');
const { identityOf, isRunning, processTime, processes } = await import('../lib/processes.mjs');
const { lockAddress, tryLock } = await import('../lib/run-lock.mjs');
const { CrewError } = await import('../lib/sh.mjs');

const CALL = fileURLToPath(new URL('../testing/claude-call.mjs', import.meta.url));
const KEEPER = fileURLToPath(new URL('../lib/claude-keeper.mjs', import.meta.url));
const FAKE = fileURLToPath(new URL('../testing/fake-claude.mjs', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const origin = join(dir, 'origin.git');
const project = join(dir, 'a project');
git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
git(dir, 'clone', '-q', origin, project);
git(project, 'switch', '-q', '-c', 'main');
git(project, 'commit', '-q', '--allow-empty', '-m', 'Begin');
git(project, 'push', '-q', 'origin', 'main');
// A commit on GitHub that the project's own folder has not seen.
const other = join(dir, 'other');
git(dir, 'clone', '-q', origin, other);
git(other, 'commit', '-q', '--allow-empty', '-m', 'Newer');
git(other, 'push', '-q', 'origin', 'main');
const NEWEST = git(other, 'rev-parse', 'HEAD');

const options = { repo: 'acme/tools', project, base: 'main', command: [process.execPath, FAKE] };
const agents = claudeAgents(options);
const started = [];
let works = 0;
/** What a start is given, for work of its own; `message` begins with what the agent does. */
const work = (message, more = {}) => ({ work: `start #${(works += 1)}`, title: `#${works} Add the field`, role: 'implementation', message, attempt: '2026-01-01T12:00:00Z', ...more });
const start = async (given) => {
  const agent = await agents.start(given);
  started.push(agent);
  return agent;
};
/** The same call in a process of its own, which ends right after. */
const elsewhere = (call, given, { env = {}, ...more } = {}) =>
  new Promise((resolve, reject) => execFile(process.execPath, [CALL, JSON.stringify({ options: { ...options, ...more }, call, given })], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } }, (e, out, err) => (e ? reject(new Error(err)) : resolve(JSON.parse(out)))));

const launches = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const flag = (l, name) => l.args[l.args.indexOf(name) + 1];
/** How often `claude` was run for an agent, by its session. */
const launchesOf = ({ thread }) => launches().filter((l) => l.args.includes(readAgent(thread).session));
const runs = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Waits until `ready()` gives something. The limit only ends a test that hangs: a busy machine takes many times as long. */
async function until(ready, what) {
  for (const from = Date.now(); Date.now() - from < 120_000; await new Promise((resolve) => setTimeout(resolve, 100))) {
    const found = await ready();
    if (found) return found;
  }
  throw new Error(`It took too long: ${what}`);
}
/** The id crew gives the agent of a start, and the `n`th one for it. */
const idOf = ({ work: w, title, attempt }, n = 1) => createHash('sha256').update(`acme/tools ${w ?? `start ${title}`} ${attempt}${n === 1 ? '' : ` /${n}`}`).digest('hex').slice(0, 32);
const ended = (agent) => until(async () => (await agents.look(agent)).state === 'ended', 'the agent to end');
/**
 * What an agent started, each as `identityOf` gives it, without those that have ended already. By more than their numbers:
 * Windows gives the number of one that ended to another program within seconds, and the agents of other tests stay up until
 * all are done. One of those with that number looks like a program that never ends.
 */
const childrenOf = async ({ thread }) => {
  const file = join(readAgent(thread).folder, 'children.json');
  const pids = await until(() => existsSync(file) && readFileSync(file, 'utf8') && JSON.parse(readFileSync(file, 'utf8')), 'its programs to start');
  // They ran when they were written down, so what began later is another. A second, since the two clocks are not quite one.
  const written = processTime(statSync(file).mtimeMs + 1000);
  return (await processes()).filter((p) => pids.includes(p.pid) && p.at <= written);
};
/** Which of these very processes still run. */
const stillThere = async (them) => {
  const list = await processes();
  return them.filter((t) => list.some((p) => p.pid === t.pid && p.at === t.at && p.boot === t.boot));
};
const allEnd = (them, what) => until(async () => !(await stillThere(them)).length, what);
const keeperOf = async ({ thread }) => (await tryLock({ name: `agent-${thread}`, what: 'a test' })).holder.pid;
/** Something that listens where the keeper of an agent does, and never says a word. Gives the function that ends it. */
async function silentKeeper(id) {
  const sockets = [];
  const silent = createServer((s) => sockets.push(s.on('error', () => {})));
  await new Promise((resolve) => silent.listen(lockAddress(process.env.CREW_HOME, process.platform, `talk-${id}`), resolve));
  return () => {
    sockets.forEach((s) => s.destroy());
    return new Promise((resolve) => silent.close(resolve));
  };
}
const isCrewError = (pattern) => (e) => e instanceof CrewError && pattern.test(e.message);

after(async () => {
  await Promise.all(started.map((a) => agents.stop(a)));
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

test('it has every call the engine makes on agents of T3 Code', () => {
  assert.deepEqual(Object.keys(agents).sort(), Object.keys(t3Agents({ repo: 'acme/tools', project, base: 'main' })).sort());
});

describe('agents', { concurrency: 6 }, () => {
  test('start: `claude` without a person, in a worktree of its own from the newest base branch, with the brief as it is', async () => {
    const brief = 'say "yes" & 100%\nand a second line, é';
    const agent = await start(work(brief, { target: { providerInstanceId: 'p', model: 'small', options: { effort: 'low' } } }));
    const [run, ...more] = launchesOf(agent);
    assert.equal(more.length, 0);
    const { session, folder } = readAgent(agent.thread);
    assert.deepEqual(run.args, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--session-id', session, '--permission-mode', 'bypassPermissions', '--permission-prompts', 'none', '--model', 'small', '--effort', 'low']);
    assert.equal(realpathSync.native(run.cwd), realpathSync.native(folder));
    assert.ok(folder.replace(/\\/g, '/').startsWith(`${join(dir, 'crew home').replace(/\\/g, '/')}/worktrees/`));
    assert.equal(git(folder, 'rev-parse', 'HEAD'), NEWEST);
    assert.deepEqual(await agents.said(agent), [brief.slice('say '.length)]);
    // What told the agent that runs crew about itself stays behind; what the owner set for Claude Code does not.
    assert.deepEqual(run.env.filter((k) => !k.startsWith('ANTHROPIC_')), ['CLAUDE_CONFIG_DIR', 'CREW_AGENT', 'CREW_HOME']);
    assert.ok(run.env.includes('ANTHROPIC_BASE_URL'));
    assert.equal(run.agent, agent.thread);
    assert.equal(realpathSync.native(run.home), realpathSync.native(process.env.CREW_HOME));
    // Its input is closed once nothing is left to wait for, and then it ends.
    await ended(agent);
    assert.equal(readAgent(agent.thread).state, 'ended');
  });

  test('without a model of its own an agent takes what Claude Code is set to', async () => {
    const [run] = launchesOf(await start(work('say hello')));
    assert.equal(run.args.includes('--model') || run.args.includes('--effort'), false);
  });

  test('the same start asked for again gives the same agent, also when it has ended, and the next attempt another', async () => {
    const given = work('say hello');
    const one = await start(given);
    assert.deepEqual(await agents.start(given), one);
    await ended(one);
    assert.deepEqual(await agents.start({ ...given, title: 'Another title' }), one);
    assert.equal(launchesOf(one).length, 1);
    const next = await start({ ...given, attempt: '2026-01-01T13:00:00Z' });
    assert.notEqual(next.thread, one.thread);
    assert.notEqual(readAgent(next.thread).folder, readAgent(one.thread).folder);
  });

  test('two processes that ask for the same start at the same moment get one agent', async () => {
    const given = work('work');
    const [a, b, c] = await Promise.all([elsewhere('start', given), elsewhere('start', given), start(given)]);
    assert.deepEqual([a, b], [c, c]);
    assert.equal(launchesOf(c).length, 1);
    assert.equal(launches().filter((l) => l.agent === c.thread).length, 1);
  });

  test('an agent goes on when the process that started it ends; another finds it, reads it and stops it, with all it started', async () => {
    const agent = await elsewhere('start', work('children'));
    started.push(agent);
    const children = await childrenOf(agent);
    assert.equal(children.length, 2);
    assert.deepEqual(await elsewhere('look', agent), { state: 'working' });
    assert.deepEqual(await elsewhere('said', agent), ['working']);
    const { claude } = readAgent(agent.thread);
    assert.equal((await stillThere([claude, ...children])).length, 3);
    await elsewhere('stop', agent);
    await allEnd([claude, ...children], 'all of it to end');
    assert.deepEqual(await elsewhere('look', agent), { state: 'ended' });
    // Stopped again, it is fine.
    assert.deepEqual(await agents.stop(agent), {});
  });

  test('one that crashed has ended, and what it had started goes with it', async () => {
    const agent = await start(work('crash'));
    const children = await childrenOf(agent);
    await ended(agent);
    assert.match(readAgent(agent.thread).why, /ended with 3/);
    await allEnd(children, 'its program to end');
  });

  test('one whose keeper was killed as well is still found by its process, or counts as ended', async () => {
    const agent = await start(work('children'));
    const children = await childrenOf(agent);
    assert.equal(children.length, 2);
    const { claude } = readAgent(agent.thread);
    process.kill(await keeperOf(agent), 'SIGKILL');
    // Windows ends `claude` with its keeper. Elsewhere it goes on without one.
    if (process.platform === 'win32') await ended(agent);
    else assert.deepEqual(await agents.look(agent), { state: 'working' });
    await agents.stop(agent);
    await allEnd([claude, ...children], 'all of it to end');
    assert.deepEqual(await agents.look(agent), { state: 'ended' });
  });

  test('one with a command still running in the background has not ended, and takes the turn that follows', async () => {
    const agent = await start(work('background'));
    await until(async () => (await agents.said(agent)).includes('WAITING'), 'its first turn to end');
    // Longer than the input of one that waits for nothing stays open.
    await new Promise((resolve) => setTimeout(resolve, 4500));
    assert.deepEqual(await agents.look(agent), { state: 'working' });
    writeFileSync(join(readAgent(agent.thread).folder, 'end'), '');
    await ended(agent);
    assert.deepEqual(await agents.said(agent), ['WAITING', 'FINISHED']);
    assert.equal(launchesOf(agent).length, 1);
  });

  test('a message to one at work reaches the turn it is in, once for each attempt', async () => {
    const agent = await start(work('work'));
    const given = { threadId: agent.thread, message: 'New directions\nfor you', attempt: 'a' };
    assert.deepEqual(await agents.message(given), { ref: agent.ref });
    assert.deepEqual(await agents.message(given), { ref: agent.ref });
    await ended(agent);
    assert.deepEqual(await agents.said(agent), ['working', 'heard: New directions\nfor you']);
    assert.equal(launchesOf(agent).length, 1);
  });

  test('a message to one that ended takes up its session again, in the same folder and with the same settings', async () => {
    const agent = await start(work('say one', { target: { providerInstanceId: 'p', model: 'small', options: { effort: 'low' } } }));
    await ended(agent);
    const given = { threadId: agent.thread, message: 'recall', attempt: 'a' };
    // Asked for by two at once, it is taken up once.
    assert.deepEqual(await Promise.all([agents.message(given), elsewhere('message', given)]), [{ ref: agent.ref }, { ref: agent.ref }]);
    await ended(agent);
    assert.deepEqual(await agents.said(agent), ['one', 'before: say one']);
    const [first, again, ...more] = launchesOf(agent);
    assert.equal(more.length, 0);
    assert.deepEqual(again.args, first.args.map((a) => (a === '--session-id' ? '--resume' : a)));
    assert.equal(again.cwd, first.cwd);
  });

  test('a keeper that comes when the message was taken and the agent is done with it does not give it again', async () => {
    const agent = await start(work('say one'));
    await ended(agent);
    await agents.message({ threadId: agent.thread, message: 'say two', attempt: 'a' });
    await ended(agent);
    // As a slower process starts it, which looked before the first one had sent the message.
    const late = spawn(process.execPath, [KEEPER], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    late.stdin.end(JSON.stringify({ id: agent.thread, by: 'late', command: options.command, message: 'say two', attempt: 'a' }));
    assert.equal(await new Promise((resolve) => late.on('exit', resolve)), 0);
    assert.deepEqual(await agents.said(agent), ['one', 'two']);
    assert.equal(launchesOf(agent).length, 2);
  });

  test('a message that cannot arrive is a CrewError', async () => {
    const agent = await start(work('say one'));
    await ended(agent);
    const given = { threadId: agent.thread, message: 'say two' };
    const { folder, session } = readAgent(agent.thread);
    rmSync(join(process.env.FAKE_CLAUDE_SESSIONS, `${session}.json`));
    await assert.rejects(agents.message(given), isCrewError(/did not take up its work again: No conversation found/));
    renameSync(folder, `${folder} moved`);
    await assert.rejects(agents.message(given), isCrewError(/folder it worked in is no longer there/));
    await assert.rejects(agents.message({ threadId: 'f'.repeat(32), message: 'x' }), isCrewError(/not known on this machine/));
    assert.deepEqual(await agents.look(agent), { state: 'ended' });
  });

  test('an agent that does not begin is a CrewError with the reason, leaves no worktree, and does not hold up the next try', async () => {
    const given = work('refuse');
    await assert.rejects(agents.start(given), isCrewError(/started no agent: API Error: 400 unknown model/));
    await assert.rejects(agents.start({ ...given, message: 'silent' }), isCrewError(/started no agent: error: unknown option/));
    const agent = await start({ ...given, message: 'say hello' });
    assert.equal(launchesOf(agent).length, 1);
    // Only its own: a test beside this one moves the folder of its agent away.
    for (const id of [idOf(given), idOf(given, 2)]) {
      const [failed] = launches().filter((l) => l.agent === id);
      assert.ok(failed, 'a failed start ran `claude`');
      assert.ok(!existsSync(failed.cwd), 'the folder of a failed start is gone');
    }
    const nowhere = claudeAgents({ ...options, base: 'no-such-branch' });
    await assert.rejects(nowhere.start(work('say hello')), isCrewError(/no-such-branch/));
    const missing = claudeAgents({ ...options, command: [join(dir, 'no such program')] });
    await assert.rejects(missing.start(work('say hello')), isCrewError(/started no agent/));
  });

  test('an agent begins also when git gives up on the worktree another one is just getting', async () => {
    const busy = join(dir, 'busy');
    git(dir, 'clone', '-q', origin, busy);
    // Behind, so that the fetch has something to write.
    git(busy, 'update-ref', 'refs/remotes/origin/main', 'HEAD~1');
    // What git has written of a worktree at one moment while it makes it: `commondir` is there, and still empty. It is put
    // there as the fetch ends, so that making the worktree is what meets it.
    const half = join(busy, '.git', 'worktrees', 'half');
    const hook = join(busy, '.git', 'hooks', 'reference-transaction');
    mkdirSync(join(busy, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\n[ "$1" = committed ] || exit 0\nd="$(git rev-parse --git-common-dir)/worktrees/half"\n[ -e "$d" ] && exit 0\nmkdir -p "$d" && echo making > "$d/locked" && echo nowhere/.git > "$d/gitdir" && : > "$d/commondir"\n');
    chmodSync(hook, 0o755);
    const trace = join(dir, 'busy.log');
    const starting = elsewhere('start', work('work'), { project: busy, env: { GIT_TRACE2: trace } });
    starting.catch(() => {});
    await until(() => existsSync(trace) && /failed to read .*commondir/.test(readFileSync(trace, 'utf8')), 'git to give up');
    writeFileSync(join(half, 'commondir'), '../..\n');
    const agent = await starting;
    started.push(agent);
    assert.equal(git(readAgent(agent.thread).folder, 'rev-parse', 'HEAD'), NEWEST);
  });

  test('an agent that has not begun in time is a CrewError, and does not begin later', async () => {
    const given = work('mute');
    await assert.rejects(claudeAgents({ ...options, startLimitMs: 4000 }).start(given), isCrewError(/had not begun in time/));
    const agent = readdirSync(AGENTS).filter(isAgentId).map(readAgent).find((a) => a?.title === given.title);
    assert.equal(agent.state, 'stopped');
    assert.deepEqual(await agents.look({ thread: agent.id }), { state: 'ended' });
  });

  test('a keeper that does not answer is a CrewError, and nobody takes its agent for ended', async () => {
    const id = 'd'.repeat(32);
    writeAgent({ id, repo: 'acme/other', title: 'x', project, folder: project, worktree: false, session: 's', state: 'going', claude: null, attempts: [] });
    const release = await silentKeeper(id);
    try {
      const hasty = claudeAgents({ ...options, answerLimitMs: 300 });
      await assert.rejects(hasty.look({ thread: id }), isCrewError(/did not answer in time/));
      await assert.rejects(hasty.message({ threadId: id, message: 'x' }), isCrewError(/did not say whether the message arrived/));
    } finally {
      await release();
    }
  });

  test('a stopped agent makes way for another at the same work', async () => {
    const given = work('work');
    const one = await start(given);
    await agents.stop(one);
    const two = await start(given);
    assert.notEqual(two.thread, one.thread);
    assert.deepEqual(await agents.look(two), { state: 'working' });
  });

  test('stopStarted: the agent of a start is found by its work, or by its title without any, and another attempt is left alone', async () => {
    const worker = work('work');
    const { work: _, ...reviewer } = work('work', { title: 'review #40' });
    for (const given of [worker, reviewer]) {
      const [one, next] = await Promise.all([start(given), start({ ...given, attempt: '2026-01-01T13:00:00Z' })]);
      assert.equal(one.thread, idOf(given));
      const { claude } = readAgent(one.thread);
      // As the engine asks it: in a later process, and without what a start says besides.
      assert.deepEqual(await elsewhere('stopStarted', { work: given.work, ...(given.work ? {} : { title: given.title }), attempt: given.attempt }), {});
      assert.equal(await isRunning(claude), false);
      assert.deepEqual(await Promise.all([agents.look(one), agents.look(next)]), [{ state: 'ended' }, { state: 'working' }]);
    }
  });

  test('stopStarted: also one that began only after an earlier try failed', async () => {
    const given = work('refuse');
    await assert.rejects(agents.start(given), CrewError);
    const agent = await start({ ...given, message: 'work' });
    assert.equal(agent.thread, idOf(given, 2));
    assert.deepEqual(await agents.stopStarted(given), {});
    assert.deepEqual(await agents.look(agent), { state: 'ended' });
  });

  test('stopStarted: one that is still starting does not begin after all, wherever its start was cut off', async () => {
    const given = work('mute');
    const refused = assert.rejects(agents.start(given), isCrewError(/stopped before it began|started no agent/));
    const [run] = await until(() => {
      const its = launches().filter((l) => l.agent === idOf(given));
      return its.length && its;
    }, '`claude` to be run');
    // By more than its number, which Windows may give to another program as soon as this one has ended.
    const claude = await identityOf(run.pid);
    assert.equal(readAgent(idOf(given)).state, 'starting');
    assert.deepEqual(await agents.stopStarted(given), {});
    await refused;
    assert.deepEqual([readAgent(idOf(given)).state, await isRunning(claude)], ['stopped', false]);

    // Its keeper was started, and comes up only after the stop.
    const late = work('say hello');
    const id = idOf(late);
    mkdirSync(join(AGENTS, id), { recursive: true });
    assert.deepEqual(await agents.stopStarted(late), {});
    const keeper = spawn(process.execPath, [KEEPER], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    keeper.stdin.end(JSON.stringify({ id, by: 'late', command: options.command, message: late.message, start: { repo: 'acme/tools', title: late.title, project, base: 'main', model: null, effort: null } }));
    assert.equal(await new Promise((resolve) => keeper.on('exit', resolve)), 0);
    assert.equal(readAgent(id).state, 'stopped');
    assert.equal(launches().some((l) => l.agent === id), false);
    // The work itself can still be started.
    assert.equal((await start(late)).thread, idOf(late, 2));
  });

  test('stopStarted: without such an agent nothing is run or written, and a keeper that does not answer is a CrewError', async () => {
    const none = work('say hello');
    assert.deepEqual(await agents.stopStarted(none), {});
    assert.equal(existsSync(join(AGENTS, idOf(none))), false);
    assert.equal(launches().some((l) => l.agent === idOf(none)), false);
    const given = work('work');
    const id = idOf(given);
    writeAgent({ id, repo: 'acme/tools', title: given.title, project, folder: project, worktree: false, session: 's', state: 'going', claude: null, attempts: [] });
    const release = await silentKeeper(id);
    try {
      await assert.rejects(claudeAgents({ ...options, answerLimitMs: 300, stopLimitMs: 300 }).stopStarted(given), isCrewError(/did not answer in time/));
      assert.equal(readAgent(id).state, 'going');
    } finally {
      await release();
    }
  });

  test('a stop does nothing to another process that got the number of the agent', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const it = await until(() => identityOf(child.pid), 'the other process to come up');
      const id = 'e'.repeat(32);
      // As it is written down when the machine went down with the agent at work.
      writeAgent({ id, repo: 'acme/other', title: 'x', project, folder: project, worktree: false, session: 's', state: 'going', claude: { ...it, at: it.at - 5000 }, attempts: [] });
      assert.deepEqual(await agents.look({ ref: id, thread: id }), { state: 'ended' });
      assert.deepEqual(await agents.stop({ ref: id, thread: id }), {});
      assert.equal(await isRunning(it), true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  test('neither a stop nor a message ends what another process left behind that had the number of the agent and ended too', async () => {
    // A launcher that starts a program and ends once it is told to.
    const code = `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: true }); console.log(c.pid); process.stdin.once('data', () => process.exit(0));`;
    const launcher = spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const program = Number(await new Promise((resolve) => launcher.stdout.setEncoding('utf8').once('data', resolve)));
    try {
      const [it, theProgram] = [await identityOf(launcher.pid), await identityOf(program)];
      launcher.stdin.write('end\n');
      await until(() => !runs(launcher.pid), 'the launcher to end');
      const HOUR = 3600_000;
      const hour = processTime() - processTime(Date.now() - HOUR);
      for (const [id, act] of [['b', (thread) => agents.stop({ ref: thread, thread })], ['c', (thread) => agents.message({ threadId: thread, message: 'say two' })]]) {
        const thread = id.repeat(32);
        // As when the machine went down with the agent at work, and `claude` had the launcher's number an hour before it.
        writeAgent({ id: thread, repo: 'acme/other', title: 'x', project, folder: project, worktree: false, session: `s-${id}`, state: 'going', claude: { ...it, at: it.at - hour }, attempts: [] });
        writeFileSync(saidFile(thread), '');
        utimesSync(saidFile(thread), new Date(Date.now() - HOUR), new Date(Date.now() - HOUR));
        writeFileSync(join(process.env.FAKE_CLAUDE_SESSIONS, `s-${id}.json`), '["say one"]');
        assert.deepEqual(await agents.look({ thread }), { state: 'ended' });
        await act(thread);
        assert.equal(await isRunning(theProgram), true);
      }
      const resumed = { ref: 'c'.repeat(32), thread: 'c'.repeat(32) };
      started.push(resumed);
      assert.deepEqual(await agents.said(resumed), ['two']);
    } finally {
      process.kill(program, 'SIGKILL');
    }
  });

  test('openThread: an agent in the project itself, found again after a reservation that lapsed', async () => {
    const given = { title: 'Manager round · tools', message: 'work', modelSelection: { instanceId: 'p', model: 'small', options: { effort: 'low' } } };
    const from = new Date().toISOString();
    const { thread } = await agents.openThread(given);
    started.push({ ref: thread, thread });
    const [run] = launchesOf({ thread });
    assert.equal(realpathSync.native(run.cwd), project);
    assert.deepEqual([flag(run, '--model'), flag(run, '--effort')], ['small', 'low']);
    assert.deepEqual(await agents.openThread({ ...given, lapsed: [from] }), { thread });
    assert.deepEqual(await agents.going('Manager round'), [{ ref: thread }]);
    const another = await agents.openThread({ ...given, lapsed: [from], known: [thread] });
    started.push({ ref: another.thread, thread: another.thread });
    assert.notEqual(another.thread, thread);
  });
});

test('an agent nobody knows has ended, and there is nothing to stop', async () => {
  for (const it of [{ ref: 'a'.repeat(32), thread: 'a'.repeat(32) }, { ref: '../../x', thread: undefined }]) {
    assert.deepEqual([await agents.look(it), await agents.stop(it), await agents.said(it)], [{ state: 'ended' }, {}, []]);
  }
});

test('nothing is done about an agent on another machine', async () => {
  const environmentId = 'elsewhere';
  const calls = { start: { ...work('say x'), target: { environmentId } }, look: { environmentId }, said: { environmentId }, message: { environmentId, threadId: 'x', message: 'x' }, stop: { environmentId }, openThread: { environmentId, title: 'x', message: 'x' }, load: { machines: [{ host: 'main machine' }, { host: 'other', environmentId }] } };
  for (const [call, given] of Object.entries(calls)) await assert.rejects(async () => agents[call](given), isCrewError(/another machine/), call);
});

test('questions are never put in a chat here, since nobody could answer them', async () => {
  await assert.rejects(agents.questionChat({ title: 'Questions for you · tools', message: 'x' }), isCrewError(/wait on the board/));
});

test('load gives this machine only, and ungroup does nothing', async () => {
  const load = { at: 'now', memoryAvailableGb: 4 };
  assert.deepEqual(JSON.parse(await claudeAgents({ ...options, measure: () => load }).load({ machines: [{ host: 'main machine' }] })), { 'main machine': load });
  assert.deepEqual(await agents.ungroup({ threadId: 'x' }), {});
  assert.deepEqual(await agents.settle({ atWork: [] }), {});
});

test('ready says when `claude` is not signed in, does not answer or is not there', async () => {
  await agents.ready();
  const status = async (text, pattern) => {
    process.env.FAKE_CLAUDE_STATUS = text;
    await assert.rejects(agents.ready(), isCrewError(pattern));
  };
  try {
    await status('{"loggedIn":false}', /not signed in/);
    await status('something else', /did not say whether it is signed in: something else/);
  } finally {
    delete process.env.FAKE_CLAUDE_STATUS;
  }
  await assert.rejects(claudeAgents({ ...options, command: [join(dir, 'nothing')] }).ready(), isCrewError(/did not say whether it is signed in/));
  assert.throws(() => findClaude({ path: dir, home: dir }), isCrewError(/`claude` was not found/));
});

test('`claude` is found on the PATH, else where its installer puts it, and runs when it is a .cmd file', async () => {
  const windows = process.platform === 'win32';
  const [onPath, home] = [join(dir, 'on path'), join(dir, 'a home')];
  const local = join(home, '.local', 'bin');
  for (const f of [onPath, local]) mkdirSync(f, { recursive: true });
  writeFileSync(join(local, windows ? 'claude.exe' : 'claude'), '');
  assert.deepEqual(findClaude({ path: onPath, home }), [join(local, windows ? 'claude.exe' : 'claude')]);
  const file = join(onPath, windows ? 'claude.cmd' : 'claude');
  writeFileSync(file, windows ? `@echo off\r\n"${process.execPath}" "${FAKE}" %*\r\n` : '');
  assert.deepEqual(findClaude({ path: onPath, home }), [file]);
  if (!windows) return;
  const npm = claudeAgents({ ...options, command: [file] });
  await npm.ready();
  const agent = await npm.start(work('work', { target: { model: 'a model (large) & "more"' } }));
  started.push(agent);
  const [run] = launchesOf(agent);
  assert.equal(flag(run, '--model'), 'a model (large) & "more"');
  const claude = await identityOf(run.pid);
  await npm.stop(agent);
  await allEnd([claude], 'it to end');
});

test('the settings of the owner go along, those of the agent that runs crew do not', () => {
  const owner = { PATH: 'x', CLAUDE_CONFIG_DIR: 'c', CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1', CLAUDE_CODE_GIT_BASH_PATH: 'b', ANTHROPIC_API_KEY: 'k', T3CODE_HOME: 'h', T3CODE_CLI_PATH: 'f' };
  const agent = { CLAUDECODE: '1', CLAUDE_PID: '1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_MESSAGING_TOKEN: 't', CLAUDE_CODE_EFFORT_LEVEL: 'max', CLAUDE_CODE_ENTRYPOINT: 'e', AI_AGENT: 'a', T3CODE_THREAD_ID: 't', ELECTRON_RUN_AS_NODE: '1', CREW_AGENT: 'a', CREW_PINNED: 'p' };
  assert.deepEqual(envFor({ ...owner, ...agent }), owner);
});

test('ready forgets an agent that is over and whose folder is gone, after a day', async () => {
  const kept = (id, more) => {
    writeAgent({ id: id.repeat(32), repo: 'acme/old', title: 'x', project, folder: join(dir, 'gone'), worktree: true, session: 's', state: 'ended', attempts: [], ...more });
    const old = new Date(Date.now() - 25 * 3600_000);
    utimesSync(join(AGENTS, id.repeat(32)), old, old);
  };
  kept('1', {});
  kept('2', { folder: project });
  kept('3', { worktree: false, folder: project });
  kept('4', {});
  utimesSync(join(AGENTS, '4'.repeat(32)), new Date(), new Date());
  await agents.ready();
  assert.deepEqual(['1', '2', '3', '4'].map((id) => readAgent(id.repeat(32)) !== null), [false, true, false, true]);
});

test('ticks of several projects that get ready at the same moment all succeed, and the agents that are over are forgotten', async () => {
  const old = new Date(Date.now() - 25 * 3600_000);
  for (let round = 0; round < 3; round += 1) {
    const ids = Array.from({ length: 40 }, (_, i) => createHash('sha256').update(`old ${round} ${i}`).digest('hex').slice(0, 32));
    for (const id of ids) {
      writeAgent({ id, repo: 'acme/old', title: 'x', project, folder: join(dir, 'gone'), worktree: true, session: 's', state: 'ended', attempts: [] });
      utimesSync(join(AGENTS, id), old, old);
    }
    await Promise.all(['acme/a', 'acme/b', 'acme/c', 'acme/d'].map((repo) => elsewhere('ready', {}, { repo })));
    assert.deepEqual(ids.filter((id) => existsSync(join(AGENTS, id))), []);
  }
});
