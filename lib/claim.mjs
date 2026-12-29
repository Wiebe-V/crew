// The writes of `crew claim`, in an order that cannot leave a task half claimed in the way that matters.
//
// The planner reads a task as taken from its `in-progress` label, and as having a worker from its run marker. A label
// without a marker holds one of the project's slots with nothing behind it, and before the planner knew to free such a
// reservation early it held that slot for the whole worker time limit, which a project may set to hours. A marker
// without the label is harmless: the task still reads as ready, and the next claim posts another. So the marker goes
// first and the label second, and a failure after the marker says what was already done.
import { CrewError, ghApi } from './sh.mjs';
import { comment, pullNow, setState } from './snapshot.mjs';

const MOVED_ON = 'was handed new commits after this rework was decided';

/** Whether an error of a crew command says that the commit of a rework is no longer the head (`refuseMovedOn`). */
export const saysMovedOn = (error) => error.includes(MOVED_ON);

/**
 * Refuses a rework that was decided on commit `sha` when the head of pull request `number` is another by now: the worker
 * handed in while the plan was carried out, and setting the task back then would lose that hand-in. Reads the pull
 * request on its own, which does not lag as the listings do. Returns the head, in full.
 */
export function refuseMovedOn(ctx, number, sha) {
  if (!/^[0-9a-f]{7,40}$/i.test(String(sha))) throw new CrewError('Pass --sha <the commit the rework was decided on>: the `sha` of the action.');
  const head = pullNow(ctx, number).headRefOid;
  if (head.startsWith(sha.toLowerCase())) return head;
  throw new CrewError(`Pull request #${number} ${MOVED_ON}: that was on ${sha.slice(0, 7)}, and its head is now ${head.slice(0, 7)}. Nothing was written. Do nothing more for this action; the next \`crew next\` plans from the new commit.`);
}

/**
 * Refuses a fresh claim (no --ref, no --rework) of task `m` when its `labels` include `in-progress`. `lead` is the task
 * being claimed when `m` goes with it (`--also`), else null. The refusal never suggests `crew release`: the caller may
 * be retrying its own call that failed after GitHub took it, and cannot tell that from another turn starting a worker
 * right now (roles/engine.md, "When a reserving call fails"). Releasing would put a second worker on the task.
 */
export function refuseInProgress(m, labels, { attach = false, rework = false, lead = null } = {}) {
  if (attach || rework || !labels.includes('in-progress')) return;
  const what = lead == null ? `#${m} is already in progress.` : `#${m} is already in progress, so it cannot go with #${lead}.`;
  throw new CrewError(
    `${what} Skip it, and do not release it to get it back: a reservation that gets no worker is freed by the planner after \`startTimeoutMinutes\`, and a task whose worker is gone is released by the action \`crew next\` gives for it.`,
  );
}

/**
 * Posts the run marker on task `n` (`text`, the whole comment), then sets its `in-progress` label when `label` is
 * true, then for each follower `{ m, label, text }` sets its label (when `label`) and posts its comment. `attach` is
 * the second claim, which records the worker that was started. `run` is `ghApi`, or a stand-in for tests. Returns what was
 * done, as sentences. Throws a `CrewError` when a step fails: nothing done when it was the marker, and otherwise what
 * was already done and what to do about it.
 */
export function writeClaim(ctx, { n, text, label, attach = false, followers = [] }, run = ghApi) {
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
      // Whether the lead's own label is what failed: without it the task is not reserved at all.
      const lead = label && done.length === 1;
      const then = !lead
        ? `No worker may be started until the claim is complete. A reservation without a worker is released by the planner after \`startTimeoutMinutes\`.`
        : e.connection
          ? `GitHub did not answer, so the task may have the in-progress label or not. Start no worker on it now: the next \`crew next\` goes by the label it finds. With it the task is reserved, and freed after \`startTimeoutMinutes\`; without it the task is planned again.`
          : `The task does not have the in-progress label, so it is not reserved and no worker may be started on it. The marker alone does no harm; \`crew claim ${n}\` tries again.`;
      throw new CrewError([`#${n} is only partly claimed. Already done: ${done.join('; ')}. Then ${doing} failed.`, then, e.message].join('\n'));
    }
    done.push(did);
  };
  step([`posting the run marker on #${n}`, `posted the run marker on #${n}`], () => comment(ctx, n, text, run));
  if (label) step([`setting the in-progress label on #${n}`, `set the in-progress label on #${n}`], () => setState(ctx, n, 'in-progress', run));
  for (const f of followers) {
    if (f.label) step([`setting the in-progress label on #${f.m}`, `set the in-progress label on #${f.m}`], () => setState(ctx, f.m, 'in-progress', run));
    step([`posting the note on #${f.m}`, `posted the note on #${f.m}`], () => comment(ctx, f.m, f.text, run));
  }
  return done;
}
