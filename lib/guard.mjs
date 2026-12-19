// Keeping private things out of public repositories.
//
// Agents write most of what a crew project publishes: issues, comments, pull requests, commits. On a public
// repository all of it can be read by anyone, and an agent that knows the owner's other work can mention it without
// thinking. So for a public repository crew checks everything it sends to GitHub against a list the owner keeps on
// this machine, and refuses to send what matches. The list cannot know everything: reviewers remain the real check.
import { CrewError, sh } from './sh.mjs';
import { readPrivateTerms, readState, writeState } from './state.mjs';

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * One term per line. `/.../` is a regular expression; anything else is matched as plain text. Case never matters.
 * `#` starts a comment.
 */
export function parseTerms(text = '') {
  const terms = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^\/(.+)\/([a-z]*)$/.exec(line);
    try {
      terms.push({ label: line, re: new RegExp(m ? m[1] : escape(line), 'i') });
    } catch (e) {
      throw new CrewError(`The private term "${line}" is not a valid regular expression: ${e.message}`);
    }
  }
  return terms;
}

/** The terms that occur in the text, by the way the owner wrote them. */
export const findPrivate = (text, terms) => terms.filter((t) => t.re.test(text ?? '')).map((t) => t.label);

/** True for a `gh` call that changes something on GitHub, as opposed to one that only reads. */
export function isWrite(args) {
  const [group, verb] = args;
  if (group === 'api') {
    if (verb === 'graphql') return false; // crew only reads through GraphQL
    return args.includes('--input') || args.some((a, i) => a === '-X' && /^(POST|PATCH|PUT)$/i.test(args[i + 1] ?? ''));
  }
  if (group === 'issue' || group === 'pr') return ['create', 'edit', 'comment', 'close', 'merge', 'review'].includes(verb);
  if (group === 'repo') return ['create', 'edit'].includes(verb);
  return false;
}

/** A check for every outgoing `gh` call. Throws instead of letting a private term reach a public repository. */
export function makeOutgoingGuard(terms) {
  return (args, input) => {
    if (!isWrite(args)) return;
    const hits = findPrivate(`${args.join('\n')}\n${input ?? ''}`, terms);
    if (!hits.length) return;
    throw new CrewError(
      `Not sent. This repository is public, and the text contains something on this machine's list of private terms: ${hits.map((h) => `"${h}"`).join(', ')}.\n` +
        'Say it without naming any other project, path, host, account or person, then run the command again.',
    );
  };
}

const TEN_MINUTES = 10 * 60_000;

/** Whether the repository is public. Asked of GitHub at most every ten minutes. */
export function isPublic(ctx) {
  const cached = readState(ctx.slug).visibility;
  if (cached && Date.now() - Date.parse(cached.at) < TEN_MINUTES) return cached.value === 'PUBLIC';
  const r = sh('gh', ['repo', 'view', ctx.slug, '--json', 'visibility', '--jq', '.visibility'], { allowFail: true });
  // If GitHub cannot be asked, assume public: the cautious answer costs a reworded sentence, the other one a leak.
  const value = r.code === 0 ? r.out.trim() : 'PUBLIC';
  if (r.code === 0) writeState(ctx.slug, { visibility: { value, at: new Date().toISOString() } });
  return value === 'PUBLIC';
}

export const privateTerms = () => parseTerms(readPrivateTerms());
