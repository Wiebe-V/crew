// The writes of `crew claim`, in an order that cannot leave a task half claimed in the way that matters.
//
// The planner reads a task as taken from its `in-progress` label, and as having a worker from its run marker. A label
// without a marker holds one of the project's slots with nothing behind it, and before the planner knew to free such a
// reservation early it held that slot for the whole worker time limit, which a project may set to hours. A marker
// without the label is harmless: the task still reads as ready, and the next claim posts another. So the marker goes
// first and the label second, and a failure after the marker says what was already done.
import { CrewError, gh } from './sh.mjs';
import { comment, setState } from './snapshot.mjs';

/**
 * Posts the run marker on task `n` (`text`, the whole comment), then sets its `in-progress` label when `label` is
 * true, then for each follower `{ m, label, text }` sets its label (when `label`) and posts its comment. `attach` is
 * the second claim, which records the worker that was started. `run` is `gh`, or a stand-in for tests. Returns what was
 * done, as sentences. Throws a `CrewError` when a step fails: nothing done when it was the marker, and otherwise what
 * was already done and what to do about it.
 */
export function writeClaim(ctx, { n, text, label, attach = false, followers = [] }, run = gh) {
  const done = [];
  const step = ([doing, did], fn) => {
    try {
      fn();
    } catch (e) {
      if (!(e instanceof CrewError)) throw e;
      if (!done.length) {
        // The second claim, with --ref, records the worker that was started. Without it the planner takes the task for
        // a reservation that never got a worker, and frees it after `startTimeoutMinutes`.
        const then = attach ? ` The worker's id is not recorded: run the same \`crew claim ${n} --ref ...\` again, or the task is released after \`startTimeoutMinutes\` as if no worker had started.` : '';
        throw new CrewError(`#${n} was not claimed: posting its run marker failed, and nothing else was changed.${then}\n${e.message}`);
      }
      throw new CrewError(
        [
          `#${n} is only partly claimed. Already done: ${done.join('; ')}. Then ${doing} failed.`,
          label && done.length === 1
            ? `The task does not have the in-progress label, so it is not reserved and no worker may be started on it. The marker alone does no harm; \`crew claim ${n}\` tries again.`
            : `No worker may be started until the claim is complete. A reservation without a worker is released by the planner after \`startTimeoutMinutes\`.`,
          e.message,
        ].join('\n'),
      );
    }
    done.push(did);
  };
  step([`posting the run marker on #${n}`, `posted the run marker on #${n}`], () => comment(ctx, 'issue', n, text, run));
  if (label) step([`setting the in-progress label on #${n}`, `set the in-progress label on #${n}`], () => setState(ctx, n, 'in-progress', run));
  for (const f of followers) {
    if (f.label) step([`setting the in-progress label on #${f.m}`, `set the in-progress label on #${f.m}`], () => setState(ctx, f.m, 'in-progress', run));
    step([`posting the note on #${f.m}`, `posted the note on #${f.m}`], () => comment(ctx, 'issue', f.m, f.text, run));
  }
  return done;
}
