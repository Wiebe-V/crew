// Which calls of `gh` change something on GitHub. On its own, without imports: lib/sh.mjs needs it for every call, and
// nearly everything else needs lib/sh.mjs.

/**
 * Whether a GraphQL document holds a `mutation` operation. Only words outside every `{ ... }` name an operation, so
 * a field or argument called "mutation" does not count; strings and comments are skipped.
 */
export function hasMutation(doc = '') {
  let depth = 0;
  let word = '';
  for (let i = 0; i <= doc.length; i += 1) {
    const c = doc[i] ?? ' ';
    if (/[A-Za-z0-9_]/.test(c)) {
      word += c;
      continue;
    }
    if (depth === 0 && word === 'mutation') return true;
    word = '';
    if (c === '#') {
      while (i < doc.length && doc[i] !== '\n') i += 1;
    } else if (doc.startsWith('"""', i)) {
      const end = doc.indexOf('"""', i + 3);
      i = end < 0 ? doc.length : end + 2;
    } else if (c === '"') {
      i += 1;
      while (i < doc.length && doc[i] !== '"') i += doc[i] === '\\' ? 2 : 1;
    } else if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
  }
  return false;
}

/**
 * The GraphQL document of a `gh api graphql` call: given as `-f query=...`, or inside the JSON body sent with
 * `--input -`. null when it cannot be read, which counts as a write: the cautious answer.
 */
function graphqlDocument(args, input) {
  const inline = args.filter((a) => a.startsWith('query=')).map((a) => a.slice('query='.length));
  if (!args.includes('--input')) return inline.join('\n');
  try {
    return [...inline, JSON.parse(input).query ?? ''].join('\n');
  } catch {
    return null;
  }
}

/** True for a `gh` call that changes something on GitHub, as opposed to one that only reads. */
export function isWrite(args, input) {
  const [group, verb] = args;
  if (group === 'api') {
    if (verb === 'graphql') {
      // crew writes to GitHub Projects through GraphQL mutations; everything else it does there is a read.
      const doc = graphqlDocument(args, input);
      return doc === null || hasMutation(doc);
    }
    return args.includes('--input') || args.some((a, i) => a === '-X' && /^(POST|PATCH|PUT|DELETE)$/i.test(args[i + 1] ?? ''));
  }
  if (group === 'issue' || group === 'pr') return ['create', 'edit', 'comment', 'close', 'merge', 'review'].includes(verb);
  if (group === 'repo') return ['create', 'edit'].includes(verb);
  return false;
}
