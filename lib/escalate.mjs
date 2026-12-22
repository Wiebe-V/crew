// The question crew files itself about a task it could not get done, on a project that has manager rounds switched off
// (`"managerRounds": false`). Elsewhere a manager round writes it, having read the task (`roundBrief` in lib/briefs.mjs).
// Here nobody has, so the text is fixed: the reason the planner gave, and what can be done about any task.
import { withKey } from './import.mjs';

/** The hidden key of the question about task `n`: filing it twice for the same trouble would ask the owner twice. */
export const escalationKey = (n) => `escalated:${n}`;

const andList = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0]);

/** `{ title, body }` of that question. `tasks` are `{ number, title }`, the lead first; `reason` is one line. */
export function escalationQuestion(tasks, reason) {
  const names = andList(tasks.map((t) => `#${t.number}`));
  const [it, what, stays] = tasks.length > 1 ? ['them', 'tasks', 'They stay'] : ['it', 'task', 'It stays'];
  return {
    title: `What should happen with ${what} ${names}, which the crew cannot get done?`,
    body: withKey(
      `## The situation

The crew tried to do the following and cannot get it done by itself:

${tasks.map((t) => `- #${t.number} ${t.title}`).join('\n')}

What went wrong: ${reason}

## Options

1. **Try again**: a worker starts on ${it} once more, with nothing changed. It costs another round of work, and may end the same way.
2. **Change the ${what}**: say what should be different (smaller, another approach, a requirement dropped), and the crew starts from that.
3. **Drop ${it}**: the work is not done, and what waits for ${it} goes on without.

## Recommended

Option 2, because the same ${what} tried the same way will most likely end the same way.

## Can it be undone

No.

## Waiting on this

${names}, and everything that depends on ${it}. ${stays} blocked until somebody acts on the answer.`,
      escalationKey(tasks[0].number),
    ),
  };
}
