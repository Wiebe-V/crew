# Can a program handle agents without a key to T3 Code?

**No key is needed for anything we tried: `t3 workflow` starts, follows and messages agents, here and on a linked machine, and a short-lived helper agent does the two things it cannot always do, stopping and steering.**

`t3 workflow cancel` alone is not enough to stop an agent. In two cases it says `cancelled` while the agent works on: when the agent had ended its turn to wait for a background command, and when the linked machine it runs on has restarted. The first is how a worker often waits for its tests. A helper stopped the agent in both.

Tried on 22 December 2026 with T3 Code 0.1.18 (a nightly version) on Windows, on two throwaway servers with data folders of their own, linked to each other. The T3 Code in daily use was not touched. No token was asked for, made or used by hand; linking the two servers took a one-time pairing code, as when a person links two machines.

The scripts:

- `trials/without-a-key.mjs` starts the two servers, runs `t3` on them, restarts them, and removes them.
- `trials/crew-agent.workflow.ts` is the workflow.
- `trials/without-a-key-try.mjs` runs the experiments below, by name.

In the tables, `ticks 1 -> 1` counts the steps the agent had done when we looked, and again 7 seconds later. A step takes less than that, so an equal number means the agent is really still. `<run>`, `<thread>` and `<machine>` stand for ids.

## Way 1: `t3 workflow`

Every start is `t3 workflow start crew-agent --key <key> --input '<JSON>' --json`.

| Point | Works? | What was run, and what it printed |
|---|---|---|
| Start, with a key against a double start | Yes | The same command twice (`start`): `the same key twice gives run d49c9d d49c9d`, and one agent. |
| Model, effort, permissions | Yes | `"model":{…"options":[{"id":"effort","value":"low"}]}`, `"permissions":"auto"`. `t3 thread configure <thread>`: `signed-in/claude-sonnet-5-6  effort=low`; `t3 thread show`: `"runtimeMode":"auto"`. With `approval-required` it stopped at its first command, and `t3 thread list` said `needs input` (that list was read by hand). |
| Worktree of its own | Yes | `"base":"main"`. `t3 thread show`: `"branch":"t3/start-mxyw5qb2"`, `"worktreePath":"<trial>\\server-1\\worktrees\\project-1\\t3-ec982948-…"`. |
| Read its last message | Yes, once it is done | `t3 workflow show <run> --json`: `"result":{"outcome":"done","value":"ready","thread":{…}}`. Before that, `t3 thread show <thread>`, for an agent on this machine. |
| Stop an agent within its first turn | Yes | `t3 workflow cancel <run>` (0.6 to 2.0 s): `cancelled … failed agent agent cancelled`. Then `thread interrupted, ticks 1 -> 1`. |
| Stop an agent that waits for a background command | **No** | `cancel` says `cancelled`, but the thread stays `waiting`. The command wakes it: `thread running, ticks 1 -> 2`. |
| The same, when the workflow does not know that it waits | **No** | Without `quiet` (see below) the run is over at the end of the first turn. `cancel`: `Run <run> is completed; nothing to cancel.` |
| Stop by a time limit | Yes, within the first turn | `"timeout":"20 seconds"`: `"outcome":"failed","reason":"the agent's turn was stopped: it was not done after 20s"`, `thread interrupted`. By its code it has the same gap as `cancel`. |
| Steer within the turn | **No** | A workflow can only queue a message. So does `t3 thread send <thread> -`: `"delivery":"queued"`, `thread running, ticks 1 -> 2`. |
| Steer by breaking off the turn | Yes | `t3 thread send`, then `t3 workflow cancel`: the waiting message starts at once, in the same thread. `followed 13911 ms after the cancel: turns 2, last message: STEERED`. |
| Start on a linked machine | Yes | `"environment":"<machine>"`. Server 2 shows `"runtimeMode":"auto","branch":"t3/workflow-far-…"`. |
| Look at it there | In part | `t3 workflow show <run>`: `"status":"running","environmentId":"<machine>"`, and the last message once it is done. `t3 thread show <thread>` is refused: `Thread ids belong to one environment`. |
| Message it there | Yes, as a next turn | A new run with `"thread":{"threadId":"<thread>","environment":"<machine>"}`: it still knew the word from its first turn (`heron`). |
| Stop it there | Yes, within the first turn | `cancel`: `failed agent agent in <machine> cancelled`, `thread interrupted, ticks 1 -> 1`. |
| This server restarts | Yes | Killed with everything under it. The agent here went on in a second turn, the one on the other machine never noticed, and both runs ended with `"outcome":"done"`. `cancel` afterwards worked: `ticks 4 -> 4`. |
| The linked server restarts | Yes, but **`cancel` no longer works** | The agent went on and its run ended with `"outcome":"done"`. A second one was cancelled after the restart: the run says `cancelled`, the agent goes on: `thread running, ticks 4 -> 5`. Seen in both tries. |

Why `cancel` misses: it stops the one turn the workflow started. An agent that is woken works in a new turn, and T3 Code leaves that alone because it could be someone else's. After a restart an agent also goes on in a new turn. On its own machine T3 Code follows that; across a link it does not.

### What the workflow looks like, and where it goes

`trials/crew-agent.workflow.ts` is complete: about 60 lines, one agent per run. It takes the title, brief, model, permissions, base, machine and time limit as input, so crew needs only this one file.

- **Where:** `~/.t3/workflows/crew-agent.ts`, on the machine where crew runs. A linked machine needs nothing. T3 Code watches the folder and loads the file without a restart. After an edit, `version` must go up while runs of the old version are unfinished.
- **A setting:** workflows are a Labs feature, off by default. The owner turns them on once (Settings, Labs). T3 Code asks agents not to do that for them.
- **`agent.try`, not `agent`:** with `agent`, a failed run stays paused until a person resumes it. With `agent.try` the failure is the run's result.
- **`quiet`:** with it, the agent hands in its result with a tool call, and the run lasts until then: `completed {"result":"PASS"} | turns 2`. Without it, a worker that waits for its tests counts as done, with `WAITING` as its last message.
- **Passing the input:** `--input` is JSON on the command line and cannot come from stdin. On Windows that goes through `cmd.exe`, which takes 8191 characters. `t3Command` in `trials/without-a-key.mjs` escapes it; a brief with quotes, `%PATH%`, `&`, `é` and a line break arrived unchanged. It also names `t3.cmd` by its whole path, which avoids the fault found in the review of #118.
- **In the sidebar:** the documentation says these threads are hidden from its lists, and they are found through the Workflows page. We did not look at the app.

## Way 2: a helper agent

`t3 thread start <project> - --provider P --model M --wait --json`, with a message on stdin such as:

> You carry out one call for a program and end. Call `t3_thread_interrupt` with threadId "…", stop true and reason "It ran past its time limit". Do nothing else. Then answer with only the JSON the tool gave, or its error.

| Point | Works? | What the helper was told to call, and what came back |
|---|---|---|
| Stop a working agent | Yes | `t3_thread_interrupt` with `stop: true`: `"status":"interrupt_requested"`, then `thread interrupted, ticks 2 -> 2`. The run ended by itself: `the agent's turn was stopped: interrupted`. |
| Stop an agent that waits for a background command | Yes, **only with `stop: true`** | With it: `20 s later: thread completed, turns 1, background commands 0, ticks 0`. The command was ended too. Without it (tried by hand, not in the script): `"status":"no_active_run"`, and the agent woke up and worked on. The run stays `waiting` and has to be cancelled as well. |
| Stop an agent that was woken | Yes | `interrupt_requested`, then `thread interrupted, ticks 3 -> 3`. |
| Steer within the turn | Yes | `t3_thread_send` with `mode: "steer"`: `"delivery":"steered"`, then `turns 1, last message: STEERED`. |
| Start an agent: model, effort, permissions, worktree | Yes | `t3_thread_launch`: `"options":[{"id":"effort","value":"low"}]`; the thread has `"runtimeMode":"auto"` and a worktree of its own. |
| Not starting it twice | **No** | Two helpers with the same `clientRequestId`: `threads with that title: 2`. The key counts only within one caller, and every helper is a new one. |
| Start on a linked machine | Yes | The same with `environmentId`: `"projectId":"<project there>"`, `"status":"preparing"`. |
| Read, steer and stop there | Yes | `t3_thread_read`: `STEERED.`; `t3_thread_send`: `"delivery":"steered"`; `t3_thread_interrupt`: `thread interrupted, ticks 2 -> 2`. Stopping also worked after the linked server had restarted: `ticks 7 -> 7`. |
| The server restarts while the helper works | Yes | Killed 2.5 s after the start. The waiting `t3` gave up (`fetch failed`, code 1). The helper went on by itself and its target was `interrupted`. |

### What a helper costs

Measured over 24 helpers on a small model:

| | Least | Median | Most |
|---|---|---|---|
| Requests to the model | 3 | 3 | 5 |
| Tokens written to its cache | 13,017 | 13,573 | 44,057 |
| Tokens read from its cache | 82,456 | 111,499 | 199,412 |
| Tokens it wrote | 312 | 591 | 2,476 |

A stop or steer took 6 to 15 seconds, a start 12 to 32. The long ones were while about ten other agents were starting. Nearly all of the tokens are the instructions and tools every agent starts with, so a small model is the place to save. A larger one was not tried. Each helper also leaves a thread in the project's list.

A helper is asked, not commanded. None of the 24 failed to do what it was told, but the program has to look at the target afterwards instead of believing the helper's answer.

## Recommendation

| For | Use | Why |
|---|---|---|
| Start | `t3 workflow start` | The only way with a key against a double start, and it takes permissions. The key can be the task and the attempt, such as `task-41/2`. |
| Look | `t3 thread show` for an agent here, `t3 workflow show` for one elsewhere | Free and about a second. |
| Message a finished agent | A new run with `thread` | One way for both machines, and the turn has a run that can be cancelled. |
| Steer | A helper with `mode: "steer"` | The only way within the turn. If breaking off the turn is fine: `t3 thread send`, then `t3 workflow cancel`, at no cost. |
| Stop | `t3 workflow cancel`, then look; still `running` or `waiting`: a helper with `stop: true` | The cancel is free and also ends the run. For an agent on another machine, always send the helper too: the program cannot see there that the cancel missed. |
| Second machine | `t3 workflow start` with `environment` | Everything but steering and a sure stop goes without a helper. |

For #127 this means one file for T3 Code, one setting for the owner, and no token to keep anywhere.

## What to watch

- **`cancelled` is not proof.** Only the thread's own state says whether an agent stopped.
- **An agent elsewhere that asks a question** cannot be told from one that works: its run says `waiting` in both cases. Start agents there with permissions that never ask, and with a time limit.
- **Workflows are a Labs feature,** so they may change or go. `crew upgrade` should try one start and one stop, as #94 already proposed.
- **A link between machines lasts 30 days.** By T3 Code's code, using it renews it. A machine that is not used for a month has to be linked again by a person.

Not tried: a real network between the two machines (both servers ran on one PC), and Linux or macOS. Each experiment was run once or twice, not many times.
