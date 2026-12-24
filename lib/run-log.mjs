// The log of `crew run`: `run.log` in the machine's folder, a line per action and per failure, for whoever wants to know
// what the program did while nobody watched. Nothing reads it back: the board stays the only state (AGENTS.md rule 3).
// It stays on this machine, so it may name projects and folders, but never a secret.
import { appendFileSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HOME, whenFree } from './state.mjs';

/** How large the log may grow, in bytes. Then it becomes `run.log.old`, in place of the one before it: twice this at most. */
export const LOG_LIMIT = 1_000_000;
/** The longest a line's text may be: an error can carry a page of output. */
const TEXT_LIMIT = 500;

export const logPath = () => join(HOME, 'run.log').replace(/\\/g, '/');

const HIDDEN = '(secret)';
const SECRETS = [
  [/-----BEGIN [A-Z ]*KEY-----[\s\S]*?(-----END [A-Z ]*KEY-----|$)/g, HIDDEN],
  [/\b(gh[a-z]_|github_pat_)\w+/g, HIDDEN],
  [/\beyJ[\w-]+\.[\w-]+(\.[\w-]+)?/g, HIDDEN],
  [/(:\/\/)[^\s/@]+@/g, `$1${HIDDEN}@`],
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  [/(token|secret|password|api[-_]?key)(["']?\s*[:=]\s*["']?)[^\s"',&]+/gi, `$1$2${HIDDEN}`],
];

/** `text` without what looks like a secret, and without the secrets this process was given in its environment. */
export function withoutSecrets(text, env = process.env) {
  const given = Object.entries(env).filter(([k, v]) => /TOKEN|SECRET|PASSWORD|_KEY$/i.test(k) && v?.length >= 8);
  const plain = given.reduce((t, [, v]) => t.replaceAll(v, HIDDEN), String(text));
  return SECRETS.reduce((t, [re, by]) => t.replace(re, by), plain);
}

/** One line of the log: when, whom it is about (a project, or `crew` for the program itself), and what. */
export function logLine(who, text, at = new Date().toISOString()) {
  // Hidden before it is cut: half a secret would no longer look like one.
  const one = withoutSecrets(text).replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
  return `${at} ${who}: ${one.length > TEXT_LIMIT ? `${one.slice(0, TEXT_LIMIT)}...` : one}\n`;
}

const sizeOf = (file) => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

/**
 * What writes to the log: `log(who, text)`. A log that cannot be written (a full disk, a file someone holds open) never
 * stops the program; it is said on standard error.
 */
export function openLog({ file = logPath(), limit = LOG_LIMIT } = {}) {
  return (who, text) => {
    const line = logLine(who, text);
    try {
      mkdirSync(dirname(file), { recursive: true });
      const size = sizeOf(file);
      if (size && size + Buffer.byteLength(line) > limit) {
        try {
          // Looked at again each time: the round of another project may have put it aside just now, and what is there then is new.
          whenFree(() => sizeOf(file) + Buffer.byteLength(line) > limit && renameSync(file, `${file}.old`));
        } catch {
          // Held open by another program. The limit holds all the same.
          if (sizeOf(file) + Buffer.byteLength(line) > limit) writeFileSync(file, '');
        }
      }
      appendFileSync(file, line);
    } catch (e) {
      process.stderr.write(`crew: the log could not be written: ${e.message}\n`);
    }
  };
}
