# Can a plain script start and follow agents?

Yes. `trials/start-reviewer.mjs` started a reviewer for a pull request of a sandbox project, followed it to its end and read its result, with no agent in between. The documented `t3 thread` commands are enough for that. They are not enough for a whole engine: they cannot stop an agent, reach another machine, or give a working agent new directions. T3 Code's MCP address can do all three, but a program needs a token for it that a person approves.

Tried on 22 December 2026 with T3 Code 0.1.18 (a nightly version) on Windows. The review ran on the T3 Code in daily use. Everything that stops, restarts or links a server ran on two throwaway servers, each with a data folder of its own (`t3 serve --base-dir`), so no other project's agents were touched.

## What is missing or different

"CLI" is `t3 thread`; "MCP" is a call to the address `t3 mcp url` prints, with a token.

| Point | The engine today | From a script, as tried |
|---|---|---|
| Worktrees | `delegate_task` with `isolation: "worktree"` | **CLI does it:** `--worktree origin/main`. It starts from what is on GitHub: with the local `origin/main` set two commits back, the worktree still had the newest commit. The thread stands on its own in the project's list and is not a child of the engine. |
| Permissions | The child inherits the engine's | **No choice in the CLI.** Every thread it started had full access. MCP takes `runtimeMode`; a thread started with `approval-required` stopped at its first command, and the CLI showed it as `needs input`. |
| Being woken | T3 Code wakes the engine's thread when an agent ends | **Nothing wakes a script; it has to look.** One `t3 thread show` took 1.3 seconds. `notifyOnCompletion` is accepted from outside, but there is no thread to wake. `--wait` also works, until T3 Code restarts (see below). Ending the waiting program does not end its agent. |
| A message to a finished thread | `t3_thread_send` | **CLI does it:** a stopped thread answered 5.6 seconds later and still knew its first message. |
| A message to a working thread | `t3_thread_send` with `mode: "auto"` | **Different in the CLI:** the message waited until the turn was over, so the agent first finished the old work. By MCP it arrived within the turn, and the agent followed it. `steer` needs MCP. |
| Stopping an agent | `task_cancel` | **Not in the CLI.** By MCP (`t3_thread_interrupt`) the agent had stopped 7 seconds after it was asked. |
| A second machine | `environmentId` on the same tools | **Not in the CLI,** which answers that thread ids belong to one environment. By MCP, a thread was started on a linked second server and read back. Both servers were on one PC, so a real network between them was not tried. |
| T3 Code restarts meanwhile | The engine is cut off too, and resumed | **The agents come back by themselves.** The server was killed during two runs and started again 8 seconds later. Both agents went on and finished; in the one looked at closely, the first run was marked `cancelled` and a second run did the work. The script, which looks again after no answer, followed its agent to the end. A program in `--wait` gave up with exit code 1 while its agent was fine. |
| Starting twice by accident | The reservation on the board | **The reservation still holds.** The CLI has no key for a repeated start. MCP has one (`clientRequestId`): the same start sent twice gave one thread. |
| Is it still working? (`check`) | `task_status` with a task id | A thread started from outside has no task id. `t3 thread show` gives the same answer, so a script records the thread id as the `ref`. |

Two smaller things:

- On Windows `t3` is a `.cmd` file, which Node refuses to start directly (`EINVAL`). The script has `cmd.exe` start it, lets through only arguments that mean nothing to a shell, and sends all text through stdin.
- An ordinary token (`t3 auth session issue`) is not meant for the MCP address; its code accepts only sessions made for it. Such a session comes from a sign-in that a person approves, lasts 30 days, and may also change settings.

Not tried: `t3 workflow`. Its documentation says a run survives a restart, can use a linked machine, and stops its agents on `t3 workflow cancel`, a command that asks for no token.

## Proposal: `crew run`

One program for all projects of a machine. It does what `roles/engine.md` describes, with `lib/plan.mjs` still taking every decision.

**The loop**

1. Every 10 seconds, ask T3 Code how the agents are doing: one `t3 thread list --json` per project. This costs no GitHub requests.
2. Read a project's board and plan (`crew next`) only when one of its agents ended, a manager asked for it, or its heartbeat is due.
3. Do the actions in order: reserve, start, record, as now. After a merge, plan again, at most three rounds.
4. Stop agents that ran past their limit. Take an agent as ended only when two looks in a row say so, because a restart marks a run `cancelled` before a new one goes on. (The trial's script acts on the first look. That went well in the one restart tried, but it could be unlucky.)
5. Remember nothing. After a crash the program starts again from the board and the thread ids on it.

**Taking over, project by project**

1. `crew run --dry-run` runs beside the engine and only prints what it would do. Compare that with what the engine did.
2. A setting of the machine says who runs a project: the thread or the program. `crew next` gives no actions to the one that does not. This is needed because the old engine is still woken by agents it started before the switch.
3. Switching pauses the engine's schedule; switching back starts it again. First this repository, then the others one at a time.

**What still needs a model:** writing the question when the crew cannot get something done (`escalate`), which can go to a manager round. Manager rounds and the thread with the owner's questions are agents already; the program only starts them. An engine also flags odd things it happens to notice, and that is lost unless a rule catches them.

**What it would cost: seven tasks**

1. One file with start, look, message and stop, through MCP, and the sign-in for its token. Try `t3 workflow` first: if it can stop an agent without a token, that is simpler.
2. The actions as code, with `--dry-run`. What the engine's role still judges (free memory, a failed start, `check`) becomes rules with tests.
3. `escalate` through a manager round.
4. Who runs a project: the setting, the switch, and a way for a manager to wake the program.
5. Agents on a second machine, tried over a real network.
6. Staying up: starting with the machine, one copy at a time, a log, a sign of life (#97 builds on it).
7. A job: this repository first, then the other projects.

Tasks 1 to 4 and 7 are enough for projects that use one machine.

**What could go wrong**

- **The token.** It gives full access to T3 Code on that machine, runs out after 30 days, and then nothing can be stopped or steered. `AGENTS.md` allows no token in crew's own folder. Where it lies, and who renews it, is for the owner to decide before task 1.
- **T3 Code changes its commands.** An engine that is a model works around that; a program stops. `crew upgrade` should try one start and one stop, and a failure must reach the owner.
- **Two engines at once** during the switch. Reservations prevent a second agent on the same work, and the setting in task 4 prevents the rest.
- **One program for all projects** means one mistake stops all of them. A project that fails must be skipped, not end the loop.
- **An agent that waits for an answer** looks alive for ever. The program has to treat `needs input` as something for the owner.
- **The sidebar fills up.** Each agent is a thread of its own there, so the program has to settle those that are done.
