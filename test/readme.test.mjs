// The links in README.md. A heading that is renamed, or a file that is moved, breaks a link without a word: GitHub shows
// it as before, and only whoever follows it finds that it leads nowhere.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../', import.meta.url);

/** The text without its code blocks: a `## Goal` in an example is no heading, and what looks like a link there is none. */
const withoutBlocks = (text) => text.replace(/\r\n/g, '\n').replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '');

/** The names GitHub gives the headings: lower case, without punctuation, a dash for each space, and a number for a name used before. */
function anchorsOf(text) {
  const used = new Map();
  return new Set([...withoutBlocks(text).matchAll(/^#{1,6} +(.+?) *#*$/gm)].map(([, heading]) => {
    const words = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    const name = words.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_ -]/gu, '').replace(/ /g, '-');
    const times = used.get(name) ?? 0;
    used.set(name, times + 1);
    return times ? `${name}-${times}` : name;
  }));
}

/** Where every link and image leads, in Markdown and in HTML. */
function linksOf(text) {
  const plain = withoutBlocks(text).replace(/(`+)(?!`)[^\n]*?[^`]\1(?!`)/g, (code, _, at, all) => (all[at - 1] === '[' ? 'code' : ''));
  return [...plain.matchAll(/\]\(<?([^)\s>]+)>?(?: +"[^"]*")?\)|\b(?:href|src|srcset)="([^"\s]+)[^"]*"/g)].map((m) => m[1] ?? m[2]);
}

/** The links that lead nowhere: to a heading that is not in the text, or to a file that is not in the repository. */
function deadLinks(text, exists) {
  const anchors = anchorsOf(text);
  return linksOf(text).filter((link) => {
    if (link.startsWith('#')) return !anchors.has(link.slice(1));
    if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(link)) return false;
    return !exists(decodeURIComponent(link.split(/[?#]/)[0]));
  });
}

test('every link in the README leads to a heading or a file that is there', () => {
  const readme = readFileSync(new URL('README.md', ROOT), 'utf8');
  assert.ok(linksOf(readme).filter((l) => l.startsWith('#')).length > 20, 'the links within the README are found');
  assert.ok(linksOf(readme).includes('docs/banner-light.svg'), 'and those to files');
  assert.deepEqual(deadLinks(readme, (path) => existsSync(fileURLToPath(new URL(path, ROOT)))), []);
});

test('a link to a heading or a file that is not there is found, and one in code is none', () => {
  const text = [
    '# One, `two` & three',
    '## Again', '## Again',
    '```', '## In code', '[x](#nowhere-in-a-block)', '```',
    '[a](#one-two--three) [b](#again-1) [`c`](there.md) [d](https://example.com/x#y) `[e](#nowhere-in-code)`',
    '[f](#in-code) [g](gone.md#part) <a href="#again-2">h</a> <img src="gone.svg">',
  ].join('\r\n');
  assert.deepEqual(deadLinks(text, (path) => path === 'there.md'), ['#in-code', 'gone.md#part', '#again-2', 'gone.svg']);
});
