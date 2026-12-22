// Keeping private things out of public repositories.
//
// Agents write most of what a crew project publishes: issues, comments, pull requests, commits. On a public
// repository all of it can be read by anyone, and an agent that knows the owner's other work can mention it without
// thinking. So for a public repository crew checks everything it sends to GitHub against a list the owner keeps on
// this machine, and refuses to send what matches. The list cannot know everything: reviewers remain the real check.
import { asker, walk } from './conditional.mjs';
import { repositoryFacts } from './reads.mjs';
import { CrewError } from './sh.mjs';
import { readPrivateTerms, readState, writeState } from './state.mjs';
import { isWrite } from './writes.mjs';

export { hasMutation, isWrite } from './writes.mjs';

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

/**
 * What a call sends, as text to look for terms in: its arguments and its input. Input that is JSON is taken as the
 * words in it as well: written as JSON, a quote or a backslash in a term reads differently.
 */
function sentText(args, input) {
  const words = [...args, input ?? ''];
  try {
    JSON.parse(input, (_, v) => {
      if (typeof v === 'string') words.push(v);
      return v;
    });
  } catch {}
  return words.join('\n');
}

/** A check for every outgoing `gh` call. Throws instead of letting a private term reach a public repository. */
export function makeOutgoingGuard(terms) {
  return (args, input) => {
    if (!isWrite(args, input)) return;
    const hits = findPrivate(sentText(args, input), terms);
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
  let value;
  try {
    value = walk(repositoryFacts(asker(ctx.slug), ctx.slug)).visibility;
  } catch (e) {
    if (!(e instanceof CrewError)) throw e;
    // If GitHub cannot be asked, assume public: the cautious answer costs a reworded sentence, the other one a leak.
    return true;
  }
  writeState(ctx.slug, { visibility: { value, at: new Date().toISOString() } });
  return value === 'PUBLIC';
}

export const privateTerms = () => parseTerms(readPrivateTerms());
