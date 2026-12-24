# Can an agent stand in T3 Code's sidebar and still have a key against a double start?

**Yes. A helper opens a thread that does nothing yet, on a branch named after the start, and the agent's own run, with its key, gives that thread its brief.** It works on this machine and on a linked one. crew builds this (`open` and `settle` in `lib/agents.mjs`).

Tried on 24 December 2026 with T3 Code 0.1.18 (the nightly version of that day) on Windows, on the two linked throwaway servers of `trials/without-a-key.mjs`, and once with a real worker on the sandbox project in the T3 Code in daily use. `trials/in-the-sidebar-try.mjs` runs the experiments.

"Listed" below is what `t3 thread list` gives. By T3 Code's code, that list and the sidebar leave out the same threads: subagents, side chats, and any thread that a workflow made. The app was also looked at, see "Seen". The mark of a workflow is set when the thread is made, and nothing we found takes it off.

## What was tried

| Way | Listed? | Never started twice? | What T3 Code showed |
|---|---|---|---|
| 1. `t3 thread start --worktree main`, then a run of the workflow on that thread | Yes, with a worktree | **No** | `the same key twice gives runs 43e77d… 43e77d…`, so the run keeps its key. But the start itself has none: `the start tried again, listed: 2 threads`. It also cannot put the thread in a group, choose its permissions or reach a linked machine, and it has to send a first message, which costs a turn of the agent's model. |
| 2. A thread that the workflow makes, shown afterwards | **No** | Yes | `listed: []`. After a helper had grouped and pinned it, and after `t3 thread unsettle`, which said that it worked: `listed: []`. No setting for it was found. |
| 3. An idle thread that a helper opens on a named branch, then a run of the workflow on it | Yes, with a worktree, in a group | Yes | See below. |

## Way 3, step by step

The same on both machines, unless it says otherwise.

| Step | What was run | What came back |
|---|---|---|
| Open | A helper calls `t3_thread_launch` without a message, with `workspaceStrategy.branch`, then `t3_thread_group` | After 14 s: `listed: [{"status":"idle","settled":false,"group":"trial idle"}]`, with its worktree on that branch |
| Open again | Another helper, the same branch | `Branch "t3/idle-1-…" already exists in project "project-1". No thread was created.` Still one thread |
| Give the brief, twice | `t3 workflow start` with `thread` and one key | `the same key twice gives runs 838705… 838705…`, and `"status":"running"`, still listed in its group |
| Settle while it works | `t3 thread settle`; on the linked machine a helper with `t3_thread_organize` | Refused: `is still running. Stop it before settling.` |
| Settle after | The same | `Settled.`, and `"settled":true` in the list |
| A new message, as for a rework | A run on the thread | `"settled":false`: it is back by itself, in its group |

So T3 Code guards both ends. It makes no second thread on a branch that is there, which is what finds a thread whose helper never said that it had opened it. And it does not settle a thread that is running, has a queued message, or has a command in the background. That last part is from its code; the refusal while running was seen.

crew's own calls were then run against the two servers:

```
 20s 1 started … listed [["#1 Add the field · tools","running","open"]]
 23s 1 again gives the same: true listed 1
 36s 2 started … listed [["#2 Add the field · tools","running","open"]]        (the linked machine)
 39s 2 again gives the same: true listed 1
 43s settle while they work, listed [["#1 …","completed","settled"]] [["#2 …","running","open"]]        (#1 had just ended)
108s settle while the board has them, listed … [["#2 …","completed","open"]]
127s settle, listed [["#1 …","completed","settled"]] [["#2 …","completed","settled"]]
```

## Seen

**The sidebar itself**, in the app of the first server, opened in a browser: under the group "tools" stood "#31 Seen while it works · tools" with the sign of a running agent. "#32 Made by the workflow", started at the same moment without a thread of its own, stood nowhere. After the settling, the threads whose agents had ended were gone from the group. One whose agent worked for 17 seconds more was still there.

**A real worker on the sandbox**, on a task filed for this, by crew's own steps for a start and for the end of a tick. The times are those of two runs of the script, the second begun while the worker was busy:

```
 21s crew claim 835 ok
 24s crew brief worker ok
 50s crew claim 835 --ref <run> --thread <thread> ok

  5s listed: [{"title":"#835 Trial of 206: add a line · crew-sandbox","group":"crew-sandbox","status":"running","settled":false}]
 18s listed: [{"title":"#835 …","group":"crew-sandbox","status":"completed","settled":false}]
108s listed: [{"title":"#835 …","group":"crew-sandbox","status":"completed","settled":true}]
```

It handed in a pull request in between, so the board no longer had it at work. That it stayed for some time after its end is the rule: a thread leaves after two quiet minutes. A whole `crew run --once` was not used, since it would first have run after-merge steps on the sandbox that were not this trial's. Who was at work was read from the task's label instead of from a plan.

## What it costs, and what to watch

- **A start takes 15 to 30 seconds longer**, and one short run of the helper model. On another machine a second helper reads the thread before it gets its brief. Settling is free here, and takes one helper for each thread there.
- **A helper is a model.** A brief in someone else's thread would be bad, so crew takes the thread it names only when that is on the branch of this start. When two helpers in a row give none, the agent starts as before, out of the sidebar: work goes before being seen.
- **On a new T3 Code server a helper without a worktree did not start**: `failed during create-thread`, for want of a base branch. The T3 Code in daily use, the same version, starts them. The trial gave its helpers a base; why the two differ was not looked into.

Not tried: Linux or macOS, and a real network between the two machines. Each experiment was run once or twice.
