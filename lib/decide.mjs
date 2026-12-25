// Questions crew may decide by itself when the owner has not answered in time (`decideAfterHours`): what a question says
// about being undone, and what is never decided that way, whatever it says. When it is time is lib/plan.mjs's to say.
//
// The never-list is rules about words, in English, like lib/criteria.mjs, but it leans the other way. There a false
// alarm sends good work back; here it costs what a question costs today: it waits for the owner. One missed could spend
// money or publish something nobody agreed to. So these rules are broad, a word counts also where it is denied or
// quoted, and no flag overrules them.
import { DECIDED_HEADING, briefSection, inertMarkers, marker } from './model.mjs';

/** The heading in a question (`templates/question.md`) under which it says whether its recommended option can be undone. */
export const UNDO_HEADING = 'Can it be undone';

// Up to `n` words in between.
const upTo = (n) => String.raw`(?:\S+\s+){0,${n}}`;
const PEOPLE = String.raw`(?:customers?|clients?|users?|visitors?|suppliers?|partners?|subscribers?|members?|people|everyone|everybody|the (?:public|press|community|team)|them|authors?|vendors?|maintainers?)`;
const SOMEONE = String.raw`(?:contractors?|developers?|colleagues?|freelancers?|agency|agencies|persons?|people|members?|users?|someone|somebody|them|him|her|bots?)`;
const DATA = String.raw`(?:data|files?|folders?|rows?|records?|users?|accounts?|back-?ups?|history|branch(?:es)?|tables?|columns?|databases?|images?|photos?|uploads?|logs?|messages?|issues?|comments?|repositor(?:y|ies)|projects?|entries|content|copies|versions?|tags?|everything|all)`;

const RULES = [
  {
    kind: 'money',
    any: [
      String.raw`[$€£¥]\s?\d`,
      String.raw`\d\s?(?:[$€£¥]|(?:usd|eur|gbp|euros?|dollars?|pounds?|cents?|credits?)\b)`,
      String.raw`\b(?:pay|pays|paid|paying|payments?|payouts?|prices?|priced|pricing|buy|buys|buying|bought|purchas\w*|spend|spends|spending|spent|budgets?|invoic\w*|bill|bills|billed|billing|subscriptions?|refund\w*|money|fees?|financ\w*|expenses?|charges|charged|charging|credit card|top[- ]?up)\b`,
      String.raw`\b(?:higher|bigger|larger|next|pro|premium|business|enterprise|team|free) (?:plan|tier)\b`,
      String.raw`\bupgrad\w+ ${upTo(4)}(?:plan|tier|account)\b`,
      String.raw`\d[\d.,]*\s*(?:a|per|each|every|/)\s*(?:month|mo|year|yr|seat|user|call|request)\b`,
      String.raw`\b(?:costs?|costing) ${upTo(4)}(?:each|every|per|a) (?:month|year|call|request|run)\b`,
      String.raw`\b(?:bigger|larger|extra|second|more|another) (?:servers?|instances?|machines?|vms?|gpus?)\b`,
    ],
  },
  {
    kind: 'publishing or deploying',
    any: [
      String.raw`\b(?:re|un)?deploy\w*`,
      String.raw`\b(?:re|un)?publish\w*`,
      String.raw`\b(?:pre-?)?releas(?:e|es|ed|ing)\b`,
      String.raw`\broll\w*[- ]?(?:it |this |them )?out\b`,
      String.raw`\bship(?:s|ped|ping)?\b`,
      String.raw`\blaunch\w*`,
      String.raw`\b(?:go|goes|going|gone|went)[- ]live\b`,
      String.raw`\b(?:make|makes|making|put|puts|putting|turn|turns|switch|switches|set|sets|push|pushes|bring|brings|take|takes) ${upTo(6)}(?:live|online|offline|public)\b`,
      String.raw`\blive (?:site|server|system|environment|database|version)\b`,
      String.raw`\b(?:production|prod|staging|dns|app store|play store)\b`,
      String.raw`\b(?:let|lets|letting|show|shows|open|opens|enable|enables|turn|turns|switch|switches) ${upTo(6)}(?:for|to) (?:everyone|everybody|(?:all|our|the|real) (?:users|customers|visitors|people))\b`,
      String.raw`\b(?:users|customers|visitors|people|everyone|everybody) (?:can |will |could )?(?:see|sees|get|gets) (?:it|this|the)\b`,
    ],
  },
  {
    kind: 'something outward-facing',
    any: [
      String.raw`\be-?mail\w*`,
      String.raw`\b(?:mail|mails|mailed|mailing|sms|newsletters?|press|tweets?|linkedin|social media|blog ?posts?|push notifications?|outward|upstream|open[- ]source|waiting list)\b`,
      String.raw`\bannounc\w*`,
      String.raw`\bpublic(?:ly)?\b`,
      String.raw`\b(?:customers?|visitors?|suppliers?|partners?|vendors?|third[- ]part(?:y|ies)|outsiders?|outside world)\b`,
      String.raw`\b(?:post|posts|reply|replies|respond|responds|write|writes|send|sends|sending|message|messages|notify|notifies|contact|contacts|call|calls|tell|tells|inform|informs|invite|invites|ask|asks|reach out|answer|answers) ${upTo(6)}${PEOPLE}\b`,
      String.raw`\blet ${upTo(7)}know\b`,
      String.raw`\b(?:post|posts|posting|comment|comments|commenting) ${upTo(4)}(?:on|to|in) (?:the |their |a |an )?(?:forum|thread|channel|group|page|issue|tracker|site|website)\b`,
    ],
  },
  {
    kind: 'deleting',
    any: [
      String.raw`\b(?:un)?delet\w*`,
      String.raw`\beras\w*`,
      String.raw`\b(?:wip(?:e|es|ed|ing)|purg\w*|prun(?:e|es|ed|ing)|truncat\w*|destroy\w*|destruct\w*|discard\w*|overwrit\w*|reset\w*|rm|retention|irreversibl\w*)\b`,
      String.raw`\bdrop(?:s|ped|ping)?\b`,
      String.raw`\b(?:remov\w*|clear\w*|empt(?:y|ies|ied|ying)|cut\w*|lose|loses|losing) ${upTo(6)}${DATA}\b`,
      String.raw`\bclean\w*[- ]?(?:${upTo(5)})?(?:up|out)\b`,
      String.raw`\bcleanup\b`,
      String.raw`\bthrow\w* ${upTo(5)}(?:away|out)\b`,
      String.raw`\bget\w* rid of\b`,
      String.raw`\bstart\w* (?:over|afresh|(?:${upTo(4)})?(?:from scratch|with an empty|with a clean))\b`,
      String.raw`\b(?:keep|keeps|keeping) only\b|\bonly keep\w*|\b(?:no longer|stop|stops) (?:keep|keeping|store|storing)\b`,
      String.raw`\bforce[- ]?push\w*`,
    ],
  },
  {
    kind: 'access or keys',
    any: [
      String.raw`\baccess\b`,
      String.raw`\b(?:api|private|public|secret|ssh|signing|encryption|service|master|licen[cs]e|account|admin) ?-?keys?\b`,
      String.raw`\b(?:rotat\w*|shar(?:e|es|ing)|hand\w*|giv\w*|stor(?:e|es|ing)|cop(?:y|ies|ying)|new|renew\w*|replac\w*) ${upTo(4)}keys?\b`,
      String.raw`\bkeys? (?:to|of) (?:the|our|a|an|their)\b`,
      String.raw`\b(?:secrets?|passwords?|passphrases?|passkeys?|credentials?|tokens?|permissions?|privileges?|certificates?|vaults?|log-?ins?|2fa|mfa|two-factor|oauth|sso|ssh|vpn|firewalls?|allow-?lists?|white-?lists?|collaborators?|admins?|administrators?|rights)\b`,
      String.raw`\b(?:log|sign)(?:s|ged|ed|ging|ing)?[- ]in\b`,
      String.raw`\b(?:grant|revok|invit|authori[sz]|authentic)\w*`,
      String.raw`\baccounts?\b`,
      String.raw`\b(?:add|adds|adding|give|gives|giving|let|lets|letting|bring|brings) ${upTo(3)}${SOMEONE} ${upTo(3)}(?:to|into|in|on|a|the) ${upTo(3)}(?:seat|role|team|org|organi[sz]ation|repo|repository|workspace|group|project|server|in)\b`,
    ],
  },
  {
    kind: 'a signature',
    any: [
      String.raw`\b(?:co-?)?sign(?:s|ed|ing)?\b(?![- ]?(?:up|in|out)\b)`,
      String.raw`\bsign-?off\b|\bsign(?:s|ed|ing)? off\b`,
      String.raw`\bsignatur\w*|\bsignator\w*`,
      String.raw`\b(?:contracts?|agreements?|nda|dpa|eula|cla|consent\w*|legal\w*|licen[cs](?:e|es|ed|ing))\b`,
      String.raw`\bterms (?:of|and|&)\b`,
      String.raw`\b(?:accept|agree|tick|check|confirm)\w* ${upTo(9)}(?:terms|conditions|polic(?:y|ies)|rules|declaration|statement)\b`,
      String.raw`\bagree\w* to\b`,
      String.raw`\bon (?:your|(?:the )?owner['’]s|(?:the )?company['’]s|(?:someone|somebody)['’]s|our) behalf\b|\bon behalf of\b|\bin (?:your|the owner['’]s|the company['’]s) name\b`,
    ],
  },
].map((r) => ({ kind: r.kind, any: r.any.map((x) => new RegExp(x, 'i')) }));

/** The kinds of question crew never decides by itself, in the words a refusal uses. */
export const NEVER_DECIDED = RULES.map((r) => r.kind);

/**
 * A text as the rules read it, twice. Marks inside a word (formatting, a tag, an invisible character) can take it apart
 * or be what holds two words together, so once they are taken out and once they become spaces. What an HTML comment
 * says is read too: the owner never saw it.
 */
function readings(text) {
  const plain = String(text ?? '').normalize('NFKC').replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '');
  const joined = plain.replace(/<!--[\s\S]*?-->|<\/?[a-z][^>]*>|[`*_~]/gi, '');
  const apart = plain.replace(/[<>`*_~!]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  return [joined, apart].map((t) => t.replace(/\s+/g, ' '));
}

/** What a text names that crew never decides by itself: `[{ kind, words }]`, each kind once, `words` as it says it. */
export function neverNamed(text) {
  const read = readings(text);
  return RULES.flatMap(({ kind, any }) => {
    for (const re of any) for (const t of read) {
      const m = re.exec(t);
      if (m) return [{ kind, words: m[0].trim() }];
    }
    return [];
  });
}

/** What `neverNamed` found, in words: `money ("20 euros") and deleting ("wipe")`. */
export const namedText = (named) => named.map((n) => `${n.kind} ("${n.words}")`).join(' and ');

/**
 * What a question says about undoing its recommended option: `{ yes, how, recommended, named }`. `yes` only when the
 * section UNDO_HEADING starts with that word; anything else, or no section, means that it always waits for the owner.
 * `how` is the first paragraph after it ('' when it does not say), `recommended` whether it recommends an option at all,
 * and `named` what it names that is never decided by itself, in its title or anywhere in its text.
 */
export function undoOf({ title = '', body = '' }) {
  const m = /^[*_]*yes\b[\s:;,.*_–—-]*([\s\S]*)$/i.exec(briefSection(body, UNDO_HEADING) ?? '');
  if (!m) return { yes: false, how: '', recommended: false, named: [] };
  const how = m[1].split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
  return {
    yes: true,
    // The template's own placeholder says nothing.
    how: /^<[^>]*>\.?$/.test(how) ? '' : how,
    recommended: Boolean(briefSection(body, 'Recommended')),
    named: neverNamed(`${title}\n${body}`),
  };
}

/** Why a question that says it can be undone may not say so, as one sentence, or null when it may. */
export function undoProblem(undo) {
  if (!undo.yes) return null;
  if (!undo.how) return `It says the recommended option can be undone, but not how. Write "Yes: <how to go back>" under "## ${UNDO_HEADING}".`;
  if (!undo.recommended) return 'It says the recommended option can be undone, but has no "## Recommended" section that names one.';
  if (undo.named.length) return `It is marked as one that can be undone, but it names ${namedText(undo.named)}. crew never decides that by itself, whatever can be undone about it.`;
  return null;
}

const plainly = (text) => text.replace(/[*_`"“”]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Words of a recommendation that has a condition, or leaves the choice open. */
const IN_DOUBT = /\b(?:or|else|alternatively|if|unless|otherwise|either|whichever|depend(?:s|ing)?|provided|assuming|maybe|perhaps|both|not sure|unsure|no preference|up to you|your (?:call|choice|taste|preference))\b/;

/**
 * Whether a recommendation (`said`) names one of the options (`names`) and nothing else: by its number or letter, or by its
 * whole name, with the end, punctuation or a reason after it. Any sign of a second option or a condition makes it no: then the
 * owner answers that question by itself, which costs little, where a yes read into it would be an answer they never gave.
 */
function namesOneOption(said, names) {
  if (IN_DOUBT.test(said)) return false;
  const numbered = /^option #?(\d+|[a-z])\b/.exec(said);
  let [rest, chosen] = [null, -1];
  if (numbered) {
    chosen = /\d/.test(numbered[1]) ? Number(numbered[1]) - 1 : numbered[1].charCodeAt(0) - 97;
    if (chosen < 0 || (names.length && chosen >= names.length)) return false;
    rest = said.slice(numbered[0].length);
  } else {
    // The longest, since the name of one option can begin that of another.
    const name = names.filter((n) => n && said.startsWith(n)).sort((a, b) => b.length - a.length)[0];
    if (!name) return false;
    chosen = names.indexOf(name);
    rest = said.slice(name.length);
  }
  if (!/^(?:$|\s*[.,;:!()–—-](?:\s|$|\S*\))|\s+(?:\(|because\b|since\b|as\b))/.test(rest)) return false;
  // Another option by its number anywhere, or by its name right after this one or after "and".
  if ([...rest.matchAll(/\boptions? #?(\d+|[a-z])\b/g)].some((m) => m[1] !== numbered?.[1])) return false;
  const begins = (text, n) => text.startsWith(n) && !/^[\p{L}\p{N}]/u.test(text.slice(n.length));
  const after = [rest.replace(/^[\s.,;:!()–—-]+/, ''), ...[...rest.matchAll(/(?:\band\b|\/)\s*/g)].map((m) => rest.slice(m.index + m[0].length))];
  return !names.some((n, k) => k !== chosen && n && after.some((t) => begins(t, n)));
}

/**
 * Whether the owner's "yes to all" may answer a question: `{ yes: true, option }`, `option` being what it recommends, in its
 * own words, or `{ yes: false, why }`. Only one that names an option and says how that can be undone, and that names nothing
 * of the never-list. Anything else the owner answers by itself: a yes to a list must not approve what they did not weigh.
 */
export function yesOf({ title = '', body = '' }) {
  const option = (briefSection(body, 'Recommended') ?? '').replace(/<!--[\s\S]*?-->/g, '').trim();
  const names = [...(briefSection(body, 'Options') ?? '').matchAll(/^\s*(?:\d+[.)]|[-*])\s+\*\*(.+?)\*\*/gm)].map((m) => plainly(m[1]).replace(/[:.\s]+$/, ''));
  if (!namesOneOption(plainly(option), names)) return { yes: false, why: 'it does not recommend one of its options, and only that' };
  const undo = undoOf({ title, body });
  if (!undo.yes) return { yes: false, why: 'it does not say that its recommended option can be undone' };
  const problem = undoProblem(undo);
  return problem ? { yes: false, why: `${problem.charAt(0).toLowerCase()}${problem.slice(1).replace(/\.$/, '')}` } : { yes: true, option };
}

/** A question's text with the section UNDO_HEADING saying that it can be undone, and how (`crew ask --undo`). */
export function withUndo(body, how) {
  const said = `## ${UNDO_HEADING}\n\nYes: ${String(how).replace(/\s+/g, ' ').trim()}\n\n`;
  const re = new RegExp(`^##+[ \\t]*${UNDO_HEADING}[ \\t]*$[\\s\\S]*?(?=^##+[ \\t]|^---[ \\t]*$|(?![\\s\\S]))`, 'im');
  // Functions, so that a `$` in the text is only a `$`.
  if (re.test(body)) return body.replace(re, () => said);
  // Before what follows the recommendation: fields such as `Depends on:` stand at the end and must stay there.
  const after = /^##+[ \t]*Recommended[ \t]*$[\s\S]*?(?=^##+[ \t]|^---[ \t]*$|(?![\s\S]))/im;
  return after.test(body) ? body.replace(after, (section) => `${section.trimEnd()}\n\n${said}`) : `${body.trimEnd()}\n\n${said}`;
}

/** The comment that records a decision crew took: what was decided, after how long, and how to undo it. */
export const decidedComment = ({ hours, text, how, at }) =>
  `${DECIDED_HEADING} after ${hours} ${hours === 1 ? 'hour' : 'hours'}:** ${inertMarkers(text).trim()}\n\n**To undo:** ${inertMarkers(how)}\n\nThe owner had not answered. An answer they give later replaces this.\n\n${marker('decided', { at, hours })}`;

/**
 * The note on a task that built on a decision of crew's own, once the owner answered otherwise. `task` is `{ number,
 * state }`, its state on the board or `closed`; what is left to do depends on how far the work is. Written as `crew
 * flag` writes a note, so the board shows it to the manager until it is handled.
 */
export function replacedNote(question, task, at) {
  const next = {
    'in-progress': `A worker is on it: bring the brief in line, then \`crew steer ${task.number}\`, or \`crew cancel ${task.number}\` when the work is not wanted as it is.`,
    'in-review': `Its work is handed in: bring the brief in line, then \`crew cancel ${task.number}\` when the work is not wanted as it is.`,
    closed: 'It is done: file a task that brings what it made in line with the answer, if it is not.',
  }[task.state] ?? 'It has not started: bring its brief in line with the answer.';
  return `**Needs a look:** this builds on question #${question}, which crew decided by itself, and the owner has now answered it otherwise (\`crew show ${question}\`). ${next} ${marker('flag', { at, question })}`;
}
