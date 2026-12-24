// Claude Code's `claude` as lib/claude-keeper.mjs runs it: a session that reads messages on its input and prints events, in
// the form and order the real one gave when it was tried. Not a test itself. The first word of a message says what the
// agent does:
//   say <text>       answers and ends its turn
//   work             is in a tool call that ends only when another message comes, which it then answers in the same turn
//   background       ends its turn with a command left running, and takes another turn when that ends (a file `end` appears)
//   children         has started a program that started another, in its folder's `children.json`, and works on
//   crash            answers, starts a program, and ends with 3
//   refuse           the model does not answer: a result that is an error
//   silent           ends at once, with a reason on its error output
//   mute             never says a word
//   You are a crew worker | reviewer ...   does what crew's own start message asks: reads its brief with the command it
//                    names, and hands in a pull request, or approves the one it is for. Any other role reads and ends
// FAKE_CLAUDE_LOG says where each start is logged (of its environment only the names: it may hold the key of whoever runs
// the tests), FAKE_CLAUDE_SESSIONS where sessions are kept (a folder), and
// FAKE_CLAUDE_STATUS what `claude auth status` answers.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { whenFree } from './when-free.mjs';

const args = process.argv.slice(2);
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const env = process.env;
if (env.FAKE_CLAUDE_LOG) appendFileSync(env.FAKE_CLAUDE_LOG, `${JSON.stringify({ args, cwd: process.cwd(), pid: process.pid, agent: env.CREW_AGENT, home: env.CREW_HOME, env: Object.keys(env).filter((k) => /^(CLAUDE|T3CODE|CREW|ANTHROPIC|AI_AGENT)/.test(k)).sort() })}\n`);

if (args[0] === 'auth') {
  const status = env.FAKE_CLAUDE_STATUS ?? '{"loggedIn":true}';
  process.stdout.write(status);
  process.exit(status.includes('true') ? 0 : 1);
}

const session = after('--session-id') ?? after('--resume');
const kept = join(env.FAKE_CLAUDE_SESSIONS, `${session}.json`);
const print = (e) => process.stdout.write(`${JSON.stringify({ ...e, session_id: session })}\n`);
const end = (code) => process.stdout.write('', () => process.exit(code));
const refuse = (why) => {
  print({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [why] });
  end(1);
};

const init = () => print({ type: 'system', subtype: 'init' });
const answer = (text, more = {}) => print({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, parent_tool_use_id: null, ...more });
const result = (text, more = {}) => print({ type: 'result', subtype: 'success', is_error: false, result: text, ...more });
const program = (code) => spawn(process.execPath, ['-e', code], { stdio: 'ignore', windowsHide: true });
const IDLE = 'setInterval(() => {}, 1000);';

let heard = [];
let working = false;
let tasks = 0;
let closed = false;
const endWhenDone = () => closed && !working && !tasks && end(0);

function asCrew(text) {
  const [, bin, form] = /^node "(.+?)" brief (.+)$/m.exec(text);
  const [role, n] = form.split(' ');
  const repo = form.slice(form.indexOf('--repo'));
  const crew = (...words) => execFileSync(process.execPath, [bin, ...words, ...repo.split(' ')], { encoding: 'utf8', windowsHide: true });
  const brief = crew('brief', role, n);
  if (role === 'worker') {
    const git = (...words) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...words], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    // A new branch, or the one an earlier worker left.
    const left = /Go on with the branch `([^`]+)`/.exec(brief)?.[1];
    if (left) git('fetch', '-q', 'origin');
    git('switch', '-q', '-c', ...(left ? [left, `origin/${left}`] : [/branch named `([^`]+)`/.exec(brief)[1]]));
    writeFileSync('made.txt', 'made\n');
    git('add', 'made.txt');
    git('commit', '-q', '-m', 'Do it');
    return `RESULT: pr=${JSON.parse(crew('submit', n, '--title', 'Do it', '--text', 'Done.')).pr}`;
  }
  if (role === 'reviewer') {
    crew('verdict', n, '--sha', /\b[0-9a-f]{40}\b/.exec(brief)[0], '--approve', '--text', 'Fine.');
    return 'RESULT: approved';
  }
  return 'read it';
}

function take(text) {
  heard.push(text);
  writeFileSync(kept, JSON.stringify(heard));
  if (working) {
    working = false;
    answer(`heard: ${text}`);
    result(`heard: ${text}`);
    return;
  }
  const [what, ...rest] = text.split(' ');
  if (what === 'mute') return void (working = true);
  init();
  if (what === 'refuse') {
    answer('API Error: 400 unknown model', { error: 'unknown' });
    result('API Error: 400 unknown model', { is_error: true });
    return end(1);
  }
  if (what === 'silent') {
    process.stderr.write('error: unknown option\n');
    return process.exit(1);
  }
  if (what === 'work' || what === 'children') {
    if (what === 'children') {
      const grandchild = `const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(IDLE)}], { stdio: 'ignore', windowsHide: true }); require('node:fs').writeFileSync('children.json', JSON.stringify([process.pid, c.pid])); ${IDLE}`;
      program(grandchild);
    }
    working = true;
    return answer('working');
  }
  if (what === 'crash') {
    writeFileSync('children.json', JSON.stringify([program(IDLE).pid]));
    answer('about to crash');
    return void setTimeout(() => end(3), 300);
  }
  if (what === 'background') {
    tasks = 1;
    print({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b', task_type: 'local_bash', description: 'a long command' }] });
    answer('WAITING');
    result('WAITING');
    const look = setInterval(() => {
      if (!existsSync('end')) return;
      clearInterval(look);
      tasks = 0;
      print({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
      init();
      answer('FINISHED');
      result('FINISHED');
      endWhenDone();
    }, 50);
    return;
  }
  if (text.startsWith('You are ')) {
    working = true;
    answer('I read my brief.');
    // A real one takes longer than crew needs to write down that it started it. Handing in before that would be undone by it.
    const look = setInterval(() => {
      if (!whenFree(() => readFileSync(env.FAKE_BOARD, 'utf8')).includes(env.CREW_AGENT)) return;
      clearInterval(look);
      const done = asCrew(text);
      working = false;
      answer(done);
      result(done);
      endWhenDone();
    }, 100);
    return;
  }
  const said = what === 'recall' ? `before: ${heard.slice(0, -1).join(' | ')}` : rest.join(' ');
  answer(said);
  result(said);
}

if (args.includes('--resume')) {
  if (!existsSync(kept)) refuse(`No conversation found with session ID: ${session}`);
  else heard = JSON.parse(readFileSync(kept, 'utf8'));
} else if (existsSync(kept)) {
  process.stderr.write(`Error: Session ID ${session} is already in use.\n`);
  process.exit(1);
}

let line = '';
process.stdin.setEncoding('utf8').on('data', (d) => {
  const lines = (line + d).split('\n');
  line = lines.pop();
  for (const l of lines) take(JSON.parse(l).message.content);
});
process.stdin.on('end', () => {
  closed = true;
  endWhenDone();
});
