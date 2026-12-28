// Who crew is on GitHub, command by command. This is the one place that decides it.
//
// Without an App in the machine's settings (`machine.app`, lib/app.mjs) every call is made with the `gh` login, as
// always. With one, the commands below act as the App on the projects it is set up for: what the engine does, and the
// readings of the whole board, which are most of what crew asks GitHub. Everything else stays with the login: what the
// manager says on the owner's behalf, setting a project up (an App gets no admin rights), and every command a worker,
// a reviewer or an after-merge agent runs. Those never ask for the App's token, so a reviewer's verdict is a comment by
// the login, and the engine sets the review status after checking it (`verdictWithoutStatus` in lib/plan.mjs).
import { installationToken } from './app.mjs';
import { setIdentity } from './sh.mjs';
import { projectApp } from './state.mjs';

const always = () => true;

/** The commands that act as the App, each with when: `({ pos, flags })`, the command's own arguments. */
const AS_APP = {
  // Signs in by itself, once it knows that whoever asks runs the project: a token is asked for with a writing request.
  next: always,
  board: always,
  overview: always,
  // The start message is the engine's; the brief itself is read by the agent that was started.
  brief: ({ flags }) => Boolean(flags.start),
  claim: always,
  release: always,
  block: always,
  escalate: always,
  stopped: always,
  steered: always,
  asked: always,
  // The manager that decides does so with the login, as it records an answer.
  decide: ({ pos }) => pos[0] === 'start',
  'review-start': always,
  'review-clear': always,
  merge: always,
  'update-branch': always,
  close: always,
  chore: always,
  'fix-main': always,
  // Its agents report the end themselves.
  'after-merge': ({ pos }) => pos[0] !== 'done',
  round: ({ pos }) => ['start', 'lost'].includes(pos[0]),
  // The hunter itself reports what it found.
  hunt: ({ pos }) => ['start', 'stopped'].includes(pos[0]),
};

/** Whether a command acts as crew's App, where a project has one. */
export const actsAsApp = (command, args) => Object.hasOwn(AS_APP, command) && AS_APP[command](args);

/**
 * The repository a `gh` call is about, as crew writes its calls, or null when it names none or several. The App's token
 * is for one repository, so a call about anything else (a dependency in another repository, the owner's GitHub Project,
 * who is signed in) is made with the login, whatever the command.
 */
export function repoOf(args) {
  const flag = args.indexOf('-R');
  if (flag >= 0) return args[flag + 1] ?? null;
  if (args[0] === 'repo' && args[1] === 'view') return args[2]?.includes('/') ? args[2] : null;
  if (args[0] !== 'api') return null;
  if (args[1] !== 'graphql') return /^repos\/([^/]+\/[^/?]+)/.exec(args.find((a) => a.startsWith('repos/')) ?? '')?.[1] ?? null;
  const variable = (name) => args.find((a, i) => args[i - 1] === '-f' && a.startsWith(`${name}=`))?.slice(name.length + 1);
  const [owner, name] = [variable('owner'), variable('name')];
  return owner && name ? `${owner}/${name}` : null;
}

// The tokens of this one command, by repository in lower case, each with the App it is of. In memory only: they end with the process.
const tokens = new Map();

/**
 * Signs in as the App for `repo`, when `command` acts as it and the project has one whose key is on this machine. From
 * then on every `gh` call about that repository is made with its token. A sign-in that fails is an error, and never
 * falls back to the login: a review status set by the login would not count. `io` is for tests.
 */
export async function signIn(command, args, repo, { app = projectApp(repo), ...io } = {}) {
  if (!actsAsApp(command, args) || !app?.keyFile || tokens.has(repo.toLowerCase())) return false;
  tokens.set(repo.toLowerCase(), { token: await installationToken(app, repo, io), app: app.slug });
  setIdentity((ghArgs) => tokens.get(repoOf(ghArgs)?.toLowerCase()) ?? null);
  return true;
}
