// Acceptance criteria a worker cannot meet alone: approval or a signature by a person, a paid run, a deploy, another
// task's result. No change to the code meets one, so a task that has one is sent back whatever its worker does.
// `crew ready`, `crew task` and `crew import` name them before a worker starts.
//
// These are rules about words, in English, and most criteria describe what a product does, which may well be approving,
// paying or deploying. So they look for a statement that it has happened ("the owner has approved the text"), and leave
// alone what is quoted, what a test shows, and what is said under a condition or denied ("a refund that is approved by
// the owner", "no paid run is started"). A criterion missed costs what it costs today; a false alarm costs trust in
// every later one.
import { briefProblems, briefSection, draftWaitsFor, parseFields, refText } from './model.mjs';

/** The checklist items of a brief's acceptance criteria, each on one line, with what follows it indented. */
export function criteriaOf(body = '') {
  const out = [];
  let open = false;
  for (const line of (briefSection(body, 'Acceptance criteria') ?? '').split(/\r?\n/)) {
    const m = /^[ \t]*[-*][ \t]*\[[ xX]\][ \t]*(.*)$/.exec(line);
    if (m) out.push(m[1].trim());
    else if (open && /^[ \t]+\S/.test(line)) out[out.length - 1] += ` ${line.trim()}`;
    open = m ? true : open && /^[ \t]+\S/.test(line);
  }
  return out.filter(Boolean);
}

const PERSON = String.raw`(?:(?:product |project |code )?owner|(?:repository |project )?maintainer|(?:project |product )?manager|lawyers?|legal(?: team| department)?|accountant|designer|stakeholders?|director|person|human|(?:security|design|marketing|finance|compliance) team)`;
const THE = String.raw`(?:(?:the|a|an|our|your) )?`;
const APPROVAL = String.raw`(?:approval|sign-?off|signature|go-ahead|written consent|written permission)`;
const DONE_TO = String.raw`(?:is|are|was|were|been|gets?)`;
const LIVE = String.raw`(?:production|prod|staging|the live (?:site|server|system|environment))\b(?!\s+(?:mode|builds?|bundles?|config|configuration|settings?|dependenc))`;
const TASK = String.raw`(?:(?:[\w.-]+\/[\w.-]+)?#\d+|(?:a|the) (?:later|next|follow-up) task)`;
const RESULT = String.raw`(?:results?|outcomes?|findings|numbers|figures|output)`;

const PAID_RUN = String.raw`(?:[\w-]+ ){0,2}paid (?:[\w-]+ )?(?:runs?|calls?|evals?|evaluations?|benchmarks?|experiments?|training)\b`;

// `free`: the words before it in its clause do not matter, since "once #12 has merged" is itself the wait.
// `job`: also beyond a job's worker, whose work may well be the deploy or the paid run.
const RULES = [
  {
    what: 'approval or a signature by a person',
    job: true,
    any: [
      String.raw`\b${PERSON} (?:has |have )?(?:also )?(?:approve[sd]?|sign(?:s|ed)? off|signed(?! (?:in|out|up)\b))\b`,
      String.raw`\b${PERSON} (?:has|have) (?:confirmed|agreed|accepted)\b`,
      String.raw`(?:^|\b${DONE_TO} )(?:approved|signed(?: off)?|accepted) (?:in writing )?by ${THE}${PERSON}\b`,
      String.raw`\b${APPROVAL} (?:by|from|of) ${THE}${PERSON}\b`,
      String.raw`\b${PERSON}['’]s (?:written )?(?:approval|sign-?off|go-ahead)\b`,
    ],
  },
  {
    what: 'a paid run',
    any: [String.raw`^${THE}${PAID_RUN}`, String.raw`\b(?:in|on|with|by|from|of|through) (?:a|one|the) ${PAID_RUN}`],
  },
  {
    what: 'a deploy',
    any: [
      String.raw`\b${DONE_TO} (?:deployed|rolled out)\b`,
      String.raw`\b${DONE_TO} (?:live|released|shipped|published) (?:in|on|to) (?:${LIVE}|npm\b|the app store\b)`,
      String.raw`^(?:deploy|deployed|release|released|roll out|rolled out) (?:[\w-]+ ){0,4}(?:to|on|in) ${LIVE}`,
      String.raw`\b(?:runs?|running|works?|working|loads?|verified|checked|tested|tried) (?:[\w-]+ ){0,2}(?:in|on) ${LIVE}`,
    ],
  },
  {
    what: "another task's result",
    job: true,
    free: true,
    any: [
      String.raw`(?<task>${TASK}) (?:(?:has|have|is|are|been|was) )*(?:merged|merges|closed|done|finished|landed|lands|completed?|live)\b`,
      String.raw`\b${RESULT} (?:of|from) (?<task>${TASK}|another task)`,
      String.raw`(?<task>${TASK}|another task)['’]s ${RESULT}\b`,
    ],
  },
].map((r) => ({ ...r, any: r.any.map((x) => new RegExp(x, 'i')) }));

// Words that say when or whether something happens, or that it does not. Looked for in a clause up to the end of what a
// rule found there.
const CONDITION = /\b(?:when|whenever|once|if|until|unless|after|before|while|that|which|who|whose|whether|how|where|no|not|never|nothing|none|without|cannot|isn['’]t|aren['’]t)\b/i;
// What is denied stays denied past a comma, to the end of the sentence: "no approval, paid run or deploy is needed".
const DENIAL = /\b(?:no|not|never|nothing|none|without|neither)\b/i;
const BY_TEST = /\btests? (?:shows?|checks?|covers?|proves?|asserts?|verif(?:y|ies)|for|with|that)\b|\b(?:in|by|with) (?:a|the|an automated|a unit) test\b/i;

/** What a worker cannot do about one criterion, or null. `deps` are the task's dependencies: closed before it starts. */
export function beyondWorker(criterion, { deps = [], job = false } = {}) {
  const text = criterion
    .replace(/(`+)[\s\S]*?\1/g, ' … ')
    .replace(/"[^"]*"|“[^”]*”/g, ' … ')
    .replace(/[*_]{1,2}(?=\S)|(?<=\S)[*_]{1,2}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (BY_TEST.test(text)) return null;
  const known = new Set(deps.map((d) => refText(d).toLowerCase()));
  let denied = false;
  for (const clause of text.split(/(?<=[.;:!?,])\s+/)) {
    for (const rule of RULES.filter((r) => !job || r.job)) {
      for (const re of rule.any) {
        const m = re.exec(clause);
        if (!m || (!rule.free && (denied || CONDITION.test(clause.slice(0, m.index + m[0].length))))) continue;
        if (m.groups?.task && known.has(m.groups.task.toLowerCase())) continue;
        return rule.what;
      }
    }
    denied = clause.endsWith(',') && (denied || DENIAL.test(clause));
  }
  return null;
}

/** How a sentence about such a criterion begins. */
export const BEYOND_WORKER = 'A worker cannot meet this criterion alone';

/** The acceptance criteria of a brief that a worker cannot meet alone, as sentences; empty when there are none. */
export function criteriaProblems(body = '', { repo = null, job = false } = {}) {
  const { deps } = parseFields(body, repo);
  return criteriaOf(body)
    .map((text) => ({ text, what: beyondWorker(text, { deps, job }) }))
    .filter((c) => c.what)
    .map((c) => `${BEYOND_WORKER}, it needs ${c.what}: "${c.text}"`);
}

/**
 * Whether a new task is filed ready for a worker: `{ ready, why }`, `why` saying why it is a draft, as sentences. Ready
 * is the rule, since a task that waits for nothing should not also wait for somebody to say so. A draft is one that says
 * what it waits for, one filed as such (`draft`), or one a worker could not do (unless `force`).
 */
export function filedAs(body = '', { draft = false, force = false, repo = null, job = false } = {}) {
  if (draft) return { ready: false, why: ['It was to be filed as a draft.'] };
  if (draftWaitsFor(body)) return { ready: false, why: ['It says what it waits for, under "## Before this is ready".'] };
  const why = force ? [] : [...briefProblems(body, { job }), ...criteriaProblems(body, { repo, job })];
  return { ready: !why.length, why };
}

/** What to do about them, said once below the list. */
export const CRITERIA_ADVICE =
  'No change to the code meets such a criterion, so the reviewer would have to send the work back. Take it out of this task: ask the owner first (`crew ask --blocks <issue>`), file the run or the deploy as a job (`crew task --job`), or name the other task under `Depends on:`. If a worker can meet it after all, pass --force.';
