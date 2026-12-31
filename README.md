<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.svg">
    <img alt="crew: you say what you want, a manager writes the tasks, a worker builds one, a reviewer checks it, and it merges" src="docs/banner-light.svg" width="720">
  </picture>
</p>

<p align="center">
  <strong>Run a software project with AI agents.<br>Hand work over, or build it with one of them in a chat.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-2563eb"></a>
  <img alt="Node 20 or later" src="https://img.shields.io/badge/node-20%2B-339933">
  <img alt="No dependencies" src="https://img.shields.io/badge/dependencies-none-059669">
  <a href="https://www.xeek.be"><img alt="A Xeek project" src="https://img.shields.io/badge/a-Xeek_project-111827"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#with-t3-code">With T3 Code</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#public-repositories">Public repositories</a> ·
  <a href="#what-it-does-not-do">Limits</a>
</p>

---

You say what you want. A **manager** turns it into tasks. An **engine** hands the tasks to **workers**. A **reviewer** checks every pull request against its task, and GitHub refuses to merge anything the reviewer has not passed. Questions only you can answer come to you, and your answers become the project's decision record.

You need not talk to the agents doing the work, and you never click merge. When you do want to build something yourself, back and forth with one agent, [open a chat and say so](#build-it-with-one-agent): what comes out of it goes through the same review.

## Why

One coordinator agent in one long conversation works until the conversation gets long. Then it forgets decisions, loses track of who is doing what, and has to be restarted from a handoff file that grows into a problem of its own.

crew removes the conversation as a place where anything is kept. Every agent starts fresh, reads what it needs from GitHub, and writes its result back. Any of them can be thrown away at any moment, including the one you are talking to.

| What | Where it lives |
|---|---|
| A task and its acceptance criteria | A GitHub issue |
| Whether it is ready, being worked on, in review, blocked | A label on that issue |
| The work | A pull request that closes the issue |
| Whether the work passed review | A commit status, `crew/review`, on the exact commit that was reviewed, set beside the reviewer's verdict comment. If setting the status fails, the comment counts: `crew merge` sets the status from it. With [a GitHub identity of its own](#a-github-identity-of-its-own), only crew's App sets it |
| When a manager round ran, and what it did | Comments on one issue labelled `manager-rounds` |
| When the engine last looked, and whether it holds work back on purpose | The text of one issue labelled `sign-of-life`, overwritten each time |
| Which part of the code was read for bugs, at which commit, and what came of it | Comments on one issue labelled `bug-hunts`; what a hunt filed is labelled `found-by-hunt` |
| A question for you | An issue labelled `needs-owner` |
| A decision | That issue, closed, with your answer |
| Standing rules for the project | One issue, the playbook |

## How it works

```mermaid
flowchart LR
    you(["You"])
    manager["Manager<br/>lives for one chat"]
    board[("GitHub<br/>issues, pull requests,<br/>statuses")]
    engine["Engine<br/>lives for one tick"]
    worker["Worker<br/>lives for one task"]
    reviewer["Reviewer<br/>lives for one pull request"]

    you -- "what you want, answers" --> manager
    manager -- "tasks, questions" --> board
    board -- "what to do now" --> engine
    engine -- "starts" --> worker
    engine -- "starts" --> reviewer
    worker -- "pull request" --> board
    reviewer -- "pass or send back" --> board
    engine -- "merges what passed" --> board
    board -. "questions for you" .-> you
```

| Role | Started by | Does |
|---|---|---|
| **Manager** | You, by opening a chat in the project | Reports status, writes tasks, asks you questions, records your answers |
| **Builder** | You, by saying in such a chat what you want made there and then | [Builds it with you](#build-it-with-one-agent), and hands it in for the same review |
| **Engine** | A heartbeat, and whenever something finishes | Starts workers and reviewers, merges what passed, and [clears the worktrees](#settings-of-the-machine) of finished work. Nothing else |
| **Worker** | The engine | Builds one task, or a group of linked ones, and opens one pull request |
| **Reviewer** | The engine | Verifies the change against the task, approves it or sends it back |
| **Hunter** | The engine, when nothing else needs its place and the project wants it | [Reads one part of the code](#idle-work-and-looking-for-bugs-in-quiet-time) for bugs and needless code, and files what it can show |
| **Manager round** | The engine, when work runs out or gets stuck | A manager with no one to talk to: makes ready what can move, takes out dependencies that are not real, groups linked tasks, asks you what only you can decide, handles the engine's notes, and reports done in one line |

A project should not stand still because nobody opened a chat, so the engine starts a **manager round** by itself. It counts as an agent until it reports done, and `crew board` and `crew overview` show one running and the last one's line. One starts:

- **When a worker's place would stay empty** while drafts or blocked tasks wait. For each draft it reads what that waits for (its `## Before this is ready` section); if that has happened, it finishes the brief and makes it ready, and if only you can decide, it asks you. It comes only when something changed since the last one, and at most once in `managerRoundEveryMinutes`; but on the next tick when you answered a question since then, as an answer is often all a task waits for.
- **When the stock is low**, while the workers are still busy, since a round that starts when a place is already empty is late. The stock is how many tasks workers could do side by side once the work under way has merged. Ten that wait for each other count as one, and so do two in one area or a group done together. Below `minStock` a round is due, at most once in `stockRoundEveryMinutes` and only when something changed. It checks whether each dependency is real and groups linked tasks that nobody has started. It does not cut work finer to raise the stock, splits only a task that a worker reported as too big, and files nothing you did not ask for.
- **When the crew could not get a task done**, at once: too many workers gave it up, too many reviews sent it back, or a job failed. The task is blocked with the reason. The round reads what was tried, and mends the brief, splits the task, or asks you, with what went wrong and two or three options. A job that failed it mends and starts again by itself, inside what you approved. Once the task is made ready again, its tries are counted anew.
- **When you file an issue yourself, on GitHub**, in your own words and without labels. A round comes for it at the next look (within `heartbeatMinutes`, or at once after `crew wake`) and makes a proper task of that same issue with your words in it, or asks you when only you can say what you mean. Until then `crew board` lists it as not sorted yet. This holds for anyone with write access; what a stranger or an app files without crew's labels starts nothing. With an engine thread in place of the program, a quiet project has no next look until something wakes it.
- **When nobody would hear of it otherwise.** A step of the program that fails the same way three times in a row gives the manager a note with the error, and a round comes for it at once. An issue labelled as a task that is none because of who opened it (a nightly workflow that files its own red run, say) gets a round once, within `managerRoundEveryMinutes`: nothing starts for the issue itself, and the round files a task in its own words or asks you.

`"managerRounds": false` turns all of them off. crew then asks you itself about a task it could not get done, in a fixed text (try again, change the task, or drop it), and an issue you filed by hand waits until you tell a chat to sort it.

Three things keep it honest:

- **The engine decides nothing.** Each tick it runs `crew next`, which reads the board and returns a list of actions. The rules live in one pure function with a test for each, not in a model's judgement.
- **One dispatcher.** Only the engine starts agents and merges, so no task is ever started twice.
- **The reviewer is a real gate.** GitHub is set to refuse any merge whose head commit lacks a passing `crew/review` status. A push after approval is a new commit without that status, so it is reviewed again. The reviewer is always a fresh agent that has not seen the worker's reasoning.

A finished pull request that has fallen behind on files it changes itself is brought up to date before its review. crew has GitHub merge the base branch in, without an agent or a new hand-in; only a conflict, or an update GitHub refuses, goes back to a worker.

### Idle work, and looking for bugs in quiet time

Some work can wait until nothing else needs its place. A task with a line `Idle: yes` in its brief (`crew task --idle`, `crew ready <issue> --idle`) is **idle work**, and it never holds up anything else:

- **It starts last.** Work that can start goes first. Nor does it start while other work waits for something it would take: a place on the machine or memory, in any project there; or, in its own project, a place within a limit it counts towards, or a part of the code. A wait for anything else does not hold it back: a hunter is no worker, so one can start while tasks wait for a worker's place, in its own project or another.
- **It leaves room.** One agent at a time does idle work in a project, its review included; several projects may each have one. None starts in the last free place, or without memory left for one more agent after it, all agents on the machine counted. It runs only on the machine that runs the project.
- **It gives way.** When other work could start but for the place, the part of the code or the memory it holds, the engine stops it at that same look. When several projects have idle work, only as many are stopped as the other work needs places; when it needs memory, all may be, since what one gives back shows only later. What it had is on its branch, the task is ready again, and it does not count as a failed try. For a project beside it on the machine this takes one look of each. On a public repository a new file the worker had not committed stays in its folder instead of being published.
- **It is shown apart** in `crew board` and `crew overview`, and is no part of the stock.

With `"huntBugs": true` a project also looks for work of this kind by itself. The engine starts a **hunter**, an agent that reads one part of the repository for bugs, needless code and obvious mistakes: of what changed since it was last looked at, the part looked at longest ago. It only reads, and runs no installs, builds or tests. Each finding needs its file and line and a case in which it goes wrong, or how it is known that nothing uses the code.

- **Small and shown:** all in one idle task, mended and reviewed like any other, without asking you first.
- **Not small** (a design choice, a migration, changes in many places): a draft for the manager.
- **Money, access, data that could be lost, or what the product should do:** a note for the manager, who asks you.
- **Nothing found:** nothing is filed.

It starts at most `maxHuntsPerDay` hunts a day, and none while an idle task is open. `crew board` says why none starts now. Close what you do not want as "not planned", and it is not filed again. `crew pause` and `crew limit` hold for all of this. The daily cap on started tasks counts idle tasks too, but one never uses up a start that another task could have. The hunter follows [`roles/hunter.md`](roles/hunter.md). Since idle work leaves the last place free, it needs room for two workers and two reviewers.

## Build it with one agent

Some work you want to be there for: a page that has to feel right, a change you find out while you look at it. Open a chat in the project and say what you want. That agent builds it itself, in this chat, shows you, and changes it until you say it is good.

- **On the board from the start.** The chat files the task as its own (`crew task --here`), so no worker starts on the same thing, or on the same part of the code for a day. `crew board` and `crew overview` list it under "In a chat with the owner".
- **It waits for you, and for nothing else.** Nobody times it out or takes it over while you are away, and it takes no worker's place. After three days without a hand-in, the board asks whether you still want it.
- **The same review.** When you say it is good, the chat writes down what you agreed and hands in one pull request. A reviewer who has not seen the chat checks it against that, and crew merges it. What the reviewer sends back comes into your chat, not to another agent. crew can send it there only with T3 Code, on the machine that runs the project; anywhere else the chat has to look itself, so ask it.

"Put it on the list" hands the work over instead: a task for a worker, and you hear when it is done. The agent follows [`roles/builder.md`](roles/builder.md). A chat knows about this from the "Crew" section in the project's `AGENTS.md`, which `crew init`, run again, brings up to date.

### A mission: one goal, tried until it is met

"Make this page match that design." Whether that is right only shows when you look, and it takes a few tries. Cut into tasks, every try would wait for a start, a review and a merge. So give one chat a **mission**: it finds the cause, changes something, tries it, looks, and goes round again until the goal is met. Say in a chat what you want to see in the end, and that it should keep at it.

- **One goal that can be checked by looking.** Filing a mission (`crew task --here --mission`) without one is refused.
- **One agent, one branch.** It does the work itself, with sub-agents where they help. It tries things on its own branch, and a reviewer sees the result once, at the end. A part that is useful by itself can go in earlier, with a review of its own; the mission stays open.
- **It stops** when the goal is met, when it needs you, or at a limit: two rounds without visible gain unless the mission says otherwise. It spends nothing without an amount you approved.
- **A note for each round** (`crew note`) says what was tried, what it showed and what comes next. `crew board` and `crew overview` show the last one, and another chat can go on from the notes and the branch.

A mission is for what only trying shows to be right. Clear, separate features go on the list: workers do those side by side. More than two missions at once in a project drift apart, and the board says so. The agent follows [`roles/mission.md`](roles/mission.md).

## What you see

Open a chat in the project and ask how things stand. The manager reads the board and answers in plain language. Underneath, this is the main part of what it sees (`crew board`):

```
you/project · 2026-12-19 10:30 UTC

Working 2/3 (2)
  #41 Password reset by email
  #44 Export invoices as PDF · reworking PR #52

In review (1)
  #40 Rate-limit the login form · PR #51 being reviewed

Waiting on the owner (1)
  #45 Which sender address should mails come from?

Ready (2)
  #47 Footer links · starts on the next tick
  #46 Invoice numbering per year · waits for #45
```

**You can change your mind about work under way.** Tell the manager. For a detail, the worker gets the new directions while it works (`crew steer`). When the goal changed, the work is stopped and the task starts again from its new brief, or waits as a draft (`crew cancel`). To hold a whole project back, see [Limits](#limits).

With several projects on one machine, `crew overview`, run from anywhere, shows them all at once: the limits in force, what runs, and what waits on you. It also shows what is left of GitHub's hourly limits, and when they reset.

crew remembers one folder for each project on a machine, and starts its agents from there: the first checkout a crew command was run in. A second clone does not replace it while that folder is still a checkout of the project. **To move a project,** move the folder, or delete or rename the old one, and run any crew command, `crew board` say, in the new one.

### When you do not answer

A question waits for you, and what depends on it waits too. If you would rather not have a small one hold work up for days, give crew a number of hours: `"decideAfterHours": 24` in a project's `.crew/config.json`, or `{ "machine": { "decideAfterHours": 24 } }` in the machine's `defaults.json` for all its projects. It is off until you do.

- **Only what can be undone.** A question says whether its recommended option can be undone, and how. One that does not say so always waits.
- **Never by itself:** money, publishing or deploying, anything outward-facing, deleting, access and keys, a signature. `crew ask` refuses to mark such a question as one that can be undone when its text names one of these, the planner checks again, and the manager that decides leaves it to you in doubt. These are rules about words, in English, and broad on purpose: one too many only waits for you, as before. Nor is a question decided that a job waits for, since a job takes your answer as your approval.
- **The hours count only while you could have seen it:** from when the question was last shown to you.
- **You see it first.** The decision is recorded on the question as "Decided by crew after 26 hours: ..., to undo: ...", and stands at the top of the board and of the manager's next status for a week.
- **Your answer still counts.** Give it later and it replaces the decision; every task that built on it gets a note for the manager, also one that is done.

### One board for every project

To see it without a chat, give the machine a GitHub Project: `crew project create --title "My crew"` in one project folder, `crew project link` in the others. Every task and question of every project then sits on that one board, in a `Status` column: `Draft`, `Ready`, `In progress`, `In review`, `Blocked`, `Waiting on you`, `Done`.

The board is a mirror. Labels stay the truth, and each engine tick (at most every two minutes) writes its project's states into the board: it adds what is missing and sets `Status` where it differs, and never removes an item or touches another field.

It is also where you say what comes first: drag a card up and that task starts sooner. Each sync saves the order of the project's open tasks on the machine, and ready tasks start by `priority`, then by their place on the board, then by number; a task the board does not show yet comes after those it does. `crew project move <issue> --top` (or `--before <issue>`, `--after <issue>`) moves a card from the command line. Without a board, or when the last sync failed, tasks start by number. If the board cannot be reached, the tick goes on as before and its notes say so. Which project is the board belongs to the machine (`machine.project` in `defaults.json`), so a public repository never names it. `crew project` prints its address; `crew project off` keeps one project out of it. The `gh` login needs the `project` scope.

## Quick start

**You need**

- Node 20 or later, and git.
- The [GitHub CLI](https://cli.github.com), signed in: `gh auth login`. Say yes when it asks to sign git in as well.
- [Claude Code](https://claude.com/claude-code), signed in: `claude auth login`. crew was built and is tested with it.
- For private repositories, a GitHub plan that includes rulesets. They are what makes the review gate binding, and `crew new` makes a private repository.

**Install**

```sh
git clone https://github.com/Wiebe-V/crew.git
cd crew
npm link          # puts the `crew` command on your path
```

**Start a project**, in the folder you keep projects in:

```sh
crew new demo     # a folder, a private repository, the labels, the settings and the merge rule
crew run          # starts the agents and merges what passed review; leave it open
```

For a repository you already have, run `crew init` in its folder in place of `crew new`; what it prints says what is next.

**Say what you want.** Open Claude Code in the project's folder and tell it. One change that you want to be there for, that chat [builds with you](#build-it-with-one-agent). Work you hand over ("put it on the list"), it writes down as tasks for `crew run`, as the project's manager, and it asks you what only you can decide.

`crew run` works for every project on the machine, so one is enough. Its agents have full access to your machine, since nobody is there to approve what they do. When something is missing it says in one line what to do, and `crew doctor`, run in the project's folder, checks everything. `crew autostart on` has it start when you sign in, and [The program](#the-program-crew-run) says more about it.

To let a chat outside any project know that crew exists, run `crew install-skill "$HOME/.claude/skills"` once. Then "start a new crew project called demo, it should …" is enough: the agent follows [`roles/setup.md`](roles/setup.md).

## With T3 Code

[T3 Code](https://t3.codes) is not needed. With it you also get:

- **Threads to look at.** The engine can be a thread of its own, and each worker and reviewer is one, also those that `crew run` starts: they [stand in the sidebar](#the-program-crew-run) while they work.
- **One chat for all questions.** All open questions of a project are in one thread, "Questions for you", and its last message lists every one that is still open. "Yes to all" takes the recommended option of those that need no more than that; money, going live and what cannot be undone you always answer one by one.
- **[A second machine](#a-second-machine)** for workers and reviewers. (A [stand-in](#a-stand-in-for-when-the-machine-is-off) that takes over while your machine is off does not need T3 Code.)

Install crew as above, with the skill, and say to your agent in any chat: "start a new crew project called demo, it should …". It runs `crew new` or `crew init`, which then say what is left, and sets up the engine thread as [`roles/setup.md`](roles/setup.md) describes. `crew run` can do the engine's work there too: see [Who runs a project](#who-runs-a-project).

## A task

One task is one whole feature that one agent builds, with its tests and docs, up to about 4,000 changed lines. It is cut only when a part needs a review of its own, is a job, or is useful by itself and touches other code: each separate task costs a start, a review, a merge, after-merge steps and a wait at each of them.

The manager writes each task as a brief a capable stranger could act on, because the worker is one:

```markdown
## Goal
Invoices can be downloaded as PDF, so customers stop asking support for them.

## Acceptance criteria
- [ ] `GET /invoices/:id.pdf` returns the invoice for its owner and 404 for anyone else.
- [ ] The PDF shows the invoice number, the lines and the total. A test compares it with a stored example.

---
Depends on: #12, #45
Area: billing
Together with: #47
Review: run
```

A task is ready as soon as it is filed (`crew task`, or `crew import` for many at once), unless its brief has a `## Before this is ready` section that says what it waits for, or `--draft` is given: then it is a draft until `crew ready`. A brief that no worker can do as it is, because a criterion needs your approval, say, is filed as a draft too, with the reason. `crew board` names a draft that does not say what it waits for.

A task starts only when everything it depends on is closed, questions for you included. It may depend on an issue of another repository too (`Depends on: owner/name#34`); one that cannot be read counts as open. Urgent work is filed with `--priority`: it goes before other tasks, its review included. Two tasks with the same area never run at the same time, which is how you keep agents out of each other's way. A project where that costs more than the odd merge conflict can allow more with `maxTasksPerArea`, and name the areas that must stay one at a time, such as migrations, in `singleTaskAreas`. `Together with` names linked tasks that one worker does in the same pull request: the reviewer checks the change against every one of them, and all of them close when it merges, also those its description does not name. They may depend on each other, as a chain does, since one worker does them all, in that order. The group starts when everything outside it that any of them depends on is closed; until then none of them starts by itself, also when that one could. A named task that is a draft, blocked or already under way is left out, and the board says so.

crew also bundles ready tasks by itself, since every pull request costs a review, a merge and a wait at each, however small it is. When it starts a worker, it adds others until that worker has `maxTasksPerWorker` tasks: first those in the same area and those that wait only for tasks in the bundle, then any other while more are ready than there are free places for workers. It stops when the briefs together get long, since a long brief is much work by itself. Never bundled this way: a job, a task with `Review: run`, one that starts on the branch of a pull request in review, one a worker gave up before, the repair of a check that fails for everyone, and a priority task with one that is not. Nothing is bundled while the line is stopped.

A task that adds something numbered in sequence, such as a database migration, says so with a line `Takes: migration`, and crew hands it the number when it starts, so that no two tasks take the same one. A group is given one of each kind for its whole pull request, or as many as the line that asks for most (`Takes: migration x2`).

`Review` is only for a task whose review should differ from what the project does (`review` under [Configuration](#configuration)). `Review: run` gives a risky change a reviewer who runs the checks; in a project whose reviewers run them, `Review: read` gives a change one who only reads. With several tasks in one pull request, running wins: one task that is to be reviewed by running has the whole pull request reviewed so. Any value but `read` counts as `run`, so a typing error never makes a review lighter. The board shows the line on every task that has it, except drafts. It does nothing on a job.

A required check can also fail for a reason no pull request brought in, a new security advisory for a package say. When one fails on the base branch's newest commit too, or on most open pull requests, crew sends no worker back for it, and `crew board` says so once. The task that mends it goes before everything else, its review included: crew knows it by a line `Fixes check: <name>` in its brief, because a worker said it waits for it, or because its pull request passes the check. A worker that finds it can only wait gives its place back (`crew wait`), and its pull request goes on once what it waits for is closed.

A check that becomes required later never starts by itself on a branch pushed before it. When an approved pull request has no run of a required check (`requiredChecks`, or a rule of the base branch) ten minutes on, crew has GitHub merge the base branch into it, which starts the check, and the result is reviewed again. When the two conflict, its worker does it. `crew board` names the check.

A project whose reviews wait long (a slow CI pipeline, say) can set `"stackOnReview": true`. A ready task whose only open dependency has its pull request in review then starts at once, on that pull request's branch, instead of waiting for the merge; its own pull request still goes into the base branch, and `crew merge` refuses it until that pull request has merged (its task's issue being closed is not enough). Once it has merged, the stacked branch merges the base branch and is reviewed again on the result. If the dependency goes back to work, the board says so, and the stacked branch merges the dependency's branch again once it is handed in. If the dependency is cancelled, or its pull request closes without merging, the stacked task waits and never merges, since its branch carries those unmerged commits: the board says so, and the way on is to cancel it and start it again. Stacks go one level deep: a task never starts on a branch that is itself stacked. Jobs and groups (`Together with`) are never stacked.

### Jobs

Some work ends in a result, not in a change to the code: running something long and paid for, changing a setting on a server, moving data. The manager files it as a **job** (`crew task --job`), a task labelled `job` whose brief also has a required `## What must not happen` section. Its worker follows [`roles/job.md`](roles/job.md): it does exactly the steps the brief gives, records every command and what it printed, mends its own mistakes, stops when the world is not as the brief expects, and does anything irreversible, outward-facing or costing money only when the brief names your answer that approved it. It hands in with `crew report <issue> --result done|failed`, which posts the record on the issue. When it stops to ask you something, the same command leaves a record of the steps it did, for the worker that goes on after your answer; nothing is reviewed or closed on that. A new agent then checks that report against the world, reading only, and records its verdict on the issue (`crew verdict --job`). An approved job is closed (`crew close`); a rejected one goes back to its worker, with the same limit on rounds as a pull request; a failure the reviewer confirmed goes to a manager round, which mends the cause and starts the job again. Your approval is for the result, not for one attempt: it holds until the job is done, as long as all runs together stay inside it. You are asked when something falls outside it, and each time the job has failed `maxAttempts` times. As everywhere, a report or verdict by someone without write access is ignored.

## Configuration

`.crew/config.json` in the project. crew reads it as it is on the base branch on GitHub, so a merged change holds within two minutes (at once for the engine) however far behind a folder is; a folder's own copy is used only while the base branch has none or GitHub cannot be reached, and `crew doctor` reports a copy that differs:

| Key | Default | Meaning |
|---|---|---|
| `checks` | from `package.json` | Commands that check the work. One step runs them and nobody repeats it: GitHub where there are `requiredChecks`, else the worker, or the reviewer where `review` says so |
| `requiredChecks` | `[]` | Names of CI checks on GitHub that must be green before review and merge. With any, GitHub is the step that tests, and workers and reviewers run no checks, so between them they have to run what `checks` names. Without any, the worker is, or the reviewer where `review` is `run`; `crew doctor` says so |
| `baseBranch` | `main` | The branch tasks start from and merge into. `crew init` fills in the repository's default branch |
| `maxWorkers` / `maxReviewers` | 3 / 2 | How many run at once |
| `maxAgents` | none | How many agents run at once in total: workers, reviewers, the after-merge agent, a manager round and a hunter together. When it is reached, a free slot goes to after-merge steps first, then the work of priority tasks, then a rework, a review, a manager round for a task the crew could not get done, a new task and any other manager round, in that order; only work that mends a check failing everywhere goes before all of these. A rework counts as a worker, also when it goes back to the thread that wrote the change. Merges never wait for it |
| `maxStartsPerDay` | none | How many tasks may start in any 24 hours. When it is reached no new task starts until the oldest of those starts is a day old; reviews and reworks of work already started go on |
| `maxAttempts` / `maxReviewRounds` | 3 / 3 | After this many failed tries the crew gives the task up: it is blocked, and a manager round mends its brief or asks you. A job that failed is started again by a round, and you are asked at every `maxAttempts`th failure. With `managerRounds` off, crew asks you itself. Work you build in a chat is never given up |
| `startTimeoutMinutes` | 10 | How long a task may be reserved (`in-progress`) with no worker started on it. After this it is released, and that does not count as one of its `maxAttempts`. It holds a slot meanwhile, so it is minutes, not the hours a worker may take |
| `workerTimeoutMinutes` / `reviewTimeoutMinutes` | 120 / 60 | Silence after which the engine checks on an agent and replaces a dead one |
| `afterMergeTimeoutMinutes` | 90 | The same for the agent running the after-merge steps |
| `afterMergeRetryMinutes` | 30 | How long after-merge steps that could not run (`blocked`) wait before they are tried again; at most three times for one commit |
| `afterMergeEveryMinutes` | 0 | Run the after-merge steps at most once in this many minutes, for the head of the base branch, covering every merge since they last started; 0 runs them after every merge. Use it when the steps are slow (a deploy, a long test run) and merges come often. Steps still start at once when nothing is being worked on, reviewed or waiting to merge, and retries and the run after a fix for a broken branch never wait |
| `heartbeatMinutes` | 30 | The safety net. The engine is woken at once when a worker or reviewer finishes or the manager changes the board; the heartbeat only catches what went silent, and an engine thread pauses it when the board is quiet. The program (`crew run`) keeps it, and looks at least every 15 minutes while work waits for a place or for memory |
| `titlePattern` | none | Regular expression pull request titles must match |
| `mergeMethod` | `squash` | How `crew merge` merges. `squash` makes the pull request one commit, its title the subject. `merge` keeps every commit of the branch, unchanged, under a merge commit, for a project that keeps one commit per task or checks every commit; workers and reviewers are then told that each commit must stand on its own. `crew doctor` reports any other value and `crew merge` refuses it |
| `review` | `read` | How a review is done. `read`: the reviewer judges the change by reading it against the task, and installs and runs nothing; GitHub's required checks, or the worker's pasted results, are the evidence. `run`: where there are no `requiredChecks`, the reviewer runs the checks instead of the worker. A task can ask for the other with a `Review:` line (see [A task](#a-task)). `crew doctor` reports any other value, which counts as `run` |
| `stackOnReview` | `false` | `true` lets a task whose only open dependency is a pull request in review start on that pull request's branch; it merges only after that pull request has merged (see [A task](#a-task)) |
| `branchPrefix` | `t/` | Branches are `t/<issue>-<slug>` |
| `managerRounds` | `true` | Whether the engine starts manager rounds (see [How it works](#how-it-works)). `false` turns all of them off |
| `managerRoundEveryMinutes` | 120 | At most one manager round in this many minutes, counted from when the last one started; an answer from you since then, a task the crew could not get done, or an issue filed by hand, starts one on the next tick |
| `minStock` | twice `maxWorkers` | The stock below which a manager round is due while workers are still busy: how many tasks could run side by side once the work under way has merged. `0` turns that round off, and leaves the one for idle workers. Twice `maxWorkers` follows a limit set with `crew limit` |
| `stockRoundEveryMinutes` | 120 | At most one round for a low stock in this many minutes, counted from when the last round of either kind started |
| `maxTasksPerArea` | 1 | How many tasks may be under way in one area at once, from their start until they merge. Tasks done together count as one |
| `singleTaskAreas` | `[]` | Names of areas that stay at one task at a time whatever `maxTasksPerArea` says, such as `["migrations"]` |
| `maxTasksPerWorker` | 6 | How many ready tasks crew gives one worker at once, for one pull request with one review and one merge (see [A task](#a-task)). `1`: only the tasks a brief names under `Together with` |
| `managerRoundTimeoutMinutes` | 60 | A manager round counts as an agent until it reports done, or until this long after it started |
| `decideAfterHours` | the machine's, else never | After how many hours without an answer crew takes the recommended option of a question, if that can be undone (see [When you do not answer](#when-you-do-not-answer)). A whole number, 1 or more; `false` is never, also when the machine says otherwise |
| `huntBugs` | `false` | `true` has crew look for bugs and needless code while nothing else needs the place (see [Idle work](#idle-work-and-looking-for-bugs-in-quiet-time)). `crew doctor` says when the project's limits leave it no room |
| `maxHuntsPerDay` | 2 | How many such hunts may start in any 24 hours, those that had to give way included |
| `models` | this machine's defaults | `{ provider, model, effort }` for `engine`, `worker`, `reviewer` (a hunter too), `manager` for a manager round (without it, the worker's), and `questions` for the chats that put questions to you (without it, what is usual in T3 Code) |

### Limits

The config is what the project intends, and changing it is a task with a review. What a machine can take today changes faster, so you can also hold a project back on the spot, on this machine only, from the engine's next tick:

- `crew limit [--workers N] [--reviewers N] [--agents N] [--starts-per-day N]` tightens the limits above. It can only tighten: the limit in force is the smaller of the project's and the machine's. `crew limit --clear` removes them.
- `crew pause [--reason "..."]` starts no more agents for the project: no task, review, rework or after-merge steps. Agents already running finish, and a pull request that is already approved still merges. `crew resume` lifts it.

`crew board` shows such limits, a pause, and when the daily cap is reached. crew cannot see how many tokens an agent uses; what it can count is how much work it starts.

Several projects on one machine each plan alone, so their limits add up: three projects allowing three agents each can run nine. To cap the machine as a whole, set `machine.maxAgents` in the machine's `defaults.json`, and beside it `maxWorkers` and `maxReviewers` for each role (left out, there is no such limit):

```json
{ "machine": { "maxAgents": 8, "maxWorkers": 4, "minFreeGb": 6 } }
```

A number of agents says little about what they take, so crew also looks at the machine itself. While less memory is free than `machine.minFreeGb` (left out: 15% of what it has, 6 GB at most), or hardly any disk, nothing new starts there. What an agent that just started will need is counted already (`machine.needGb`), as it does not show yet. `crew board` says when this holds something back, and `minFreeGb: 0` turns it off.

Every `crew next` writes how many agents its project runs, with the agents that tick starts, into the project's record on the machine. A project starts a new agent only while the machine has room: the limit, less what the other projects run, less what it runs itself. Its own limits still apply, merges never wait, and whoever ticks first takes the room. A count older than three of that project's heartbeats (and at least 30 minutes old) is ignored, because its engine is not ticking or it was written by a one-off run; the notes say so. `crew where` shows the limit and each project's count.

GitHub has limits of its own: a login may spend 5,000 points an hour on GraphQL and make 5,000 REST requests, and every agent on every machine that uses it shares them ([crew's own GitHub App](#a-github-identity-of-its-own) has limits of its own). crew reads the board over REST and sends along the tag of the answer it had before; GitHub then says "not modified" for whatever is as it was, which costs nothing. GitHub is still asked every time, so what someone else changed is seen at once. When a limit is used up all the same, no crew command on the machine asks anything of it until it resets. Each says so in one line with the time, the engine sets itself a wake for just after it, and workers and reviewers go on with what needs no GitHub and then wait. `crew overview` shows what is left. (If you sign `gh` in with another login meanwhile, delete `~/.crew/limits.json`: it holds for the login that was refused.)

### Settings of the machine

What `crew run` starts agents with is a setting of the machine too, `machine.agentsWith` in `defaults.json`:

```json
{ "machine": { "agentsWith": "claude-code" } }
```

- `"t3-code"`: through T3 Code. `"claude-code"`: with only Claude Code's own command, `claude`. Left out, it is T3 Code where that is on the machine (its data folder or its command is there), else Claude Code. `crew where` and `crew doctor` say which it is and why.
- It is about the agents crew starts itself: those of `crew run`, and the one of `crew upgrade`'s trial. An engine thread goes on starting its own with T3 Code's tools, so on a machine that has T3 Code nothing about who runs a project changes with it.
- With Claude Code, `models` name Claude Code's models, and `provider` does nothing. Agents run on this machine only.
- **Change it only while no agent is at work** (`crew overview`). crew takes an agent that was started the other way for one that has ended: its task could get a second worker, and a cancel would not stop the first.

crew removes the worktrees of finished work by itself: every look at a project ends by asking for it (`crew cleanup --due`), by the program and by the engine thread alike. It clears those T3 Code made, under `.t3/worktrees/`, and those crew made itself, under `~/.crew/worktrees/`. One goes ten minutes after the run it was made for ended, as the board records it: a reviewer's after its verdict, a worker's once its pull request is merged or closed. The folder of a chat you built something in stays three days after that. Changes left in one are saved first, as a patch and a list of untracked files under `~/.crew/leftovers/`; while its pull request or task is open, such a one is kept.

A process of its own does it, so no look waits for it, and one project at a time on a machine, so that it leaves the disk to the agents. A project that is due while another is cleaned up waits its turn. One that fails leaves a line in `~/.crew/run.log`, with the project and the reason, and is tried again after the next look; one that takes longer than 40 minutes is stopped.

Where a script of your own clears them, both would work in the same folders. Name such a project in `machine.noCleanup` in `defaults.json`, and crew leaves its worktrees alone on this machine:

```json
{ "machine": { "noCleanup": ["you/my-project"] } }
```

`crew cleanup` by hand still works there, and `crew doctor` says that it is off.

What belongs to your machine and not to a repository lives in `~/.crew` (or the folder `CREW_HOME` names): your usual models, the folder `crew new` makes projects in (`projectsDir`), what each machine may carry, what agents are started with, other machines and where the keys of crew's own GitHub Apps and of your workers lie (`defaults.json`), which of those machines did not answer or were told to leave, and when each was last heard (`hosts.json`), the last reading of their load (`load.json`) and the secret behind the tags that stand for them on the board (`host-tags.key`), the versions of crew and which one is in use (`versions/`, `version.json`), where each project's engine thread is and who runs the project (see [Who runs a project](#who-runs-a-project)), the wakes the program has not seen yet (`wakes/`), your private terms, the limits and pauses above, a copy of each project's board that crew commands use for at most 20 seconds (forgotten as soon as a crew command writes to GitHub; `crew next` always reads the board anew), GitHub's earlier answers (`answers/`), until when its limits are used up (`limits.json`), and rules for every project on this machine (`playbook.md`, for things they share, like a container runtime or a memory limit; `crew playbook --machine`). The log of `crew run` and the worktrees above are there too. `crew where` shows where it is and what is set.

`crew help` lists every command. Agents use them; you rarely will.

### The playbook

Each project has a **playbook**, an issue holding its standing rules in sections per role. Agents get the sections that concern them in their brief. It is short on purpose and it is not a log.

Its **After a merge** section holds what must happen once a change has landed: a deploy, a check that the default branch still builds, a cleanup. When it has steps, `crew merge` marks the merge commit with a `crew/after-merge` status, `queued`. The engine then starts an agent of its own for the steps, one at a time, and that agent records the result on the same commit, so GitHub shows next to each commit whether its steps ran. There are three results:

- **ok**: every step that checks or ships the merge succeeded. When only a housekeeping step failed (clearing folders, a cache), the result is still ok; the agent names that step in a note, which `crew board` shows, and flags it for the manager.
- **broken**: what was merged is at fault. It does not build, or a test or check fails. Two pull requests that each passed review can do this together. A broken branch **stops the line**: until a later commit passes its after-merge steps, the engine starts no task that is not marked `priority`, since every worker would build on a base that does not build. It files a ready, priority task to fix the branch (`crew fix-main`), from the agent's whole note, naming the merges since the last good commit. It does so once: not while such a task is open, nor after one for that break was closed. Reviews, reworks and merges go on, so the fix gets through, and once a later commit passes its steps the line starts again by itself. `crew board` says when the line is stopped and why. The steps that can open it get the next free place on the machine, before anything other projects there want to start. A playbook can also name the CI workflows that open the line (`## Opens the line`, one list item each, and a line `Owed:` with the steps they do not cover): once all are green on the newest commit, crew records the steps as passed, with the rest noted as owed, and needs no agent for it.
- **blocked**: the steps could not run for a reason outside the code: a locked secret store, a server that cannot be reached. The line goes on. The agent flags it for the manager, and the engine tries the steps again after `afterMergeRetryMinutes`, at most three times for one commit; after that `crew after-merge queue` runs them again for the newest commit.

Steps are never skipped without a trace. If GitHub has not reported the merge commit yet, `crew merge` asks again for a few seconds and then queues the steps on the head of the default branch; if it cannot queue them at all, its output says `afterMerge: "not queued: <why>"` (`null` means the playbook has no steps). And when the head of the default branch has no `crew/after-merge` status while an earlier commit has one, as after a merge made without `crew merge`, the engine runs the head's steps as if they had been queued. So that this does not deploy what was already there when crew was set up, `crew protect` marks the head with a passing `baseline` status when the playbook has steps; `crew after-merge baseline` does the same when they are added later.

### The program, `crew run`

The engine is a model that carries out what `crew next` decided. A program can do the same without one: `crew run`. It stays up and does the engine's work, with real agents, for every project of the machine that is set to the program (see [Who runs a project](#who-runs-a-project)). Any other has an engine thread that would do the same work a second time, so it is passed over, and nothing is asked about it.

What it would do can be looked at first: `crew run --dry-run` only prints. It plans as `crew next` does and lists each step the engine would take, with what follows when one fails, for every project, whoever runs it. It starts no agent and changes nothing on GitHub, and on the machine it writes only its own log and takes away the wakes it saw (with `--once` not even that), so it can run beside the engine. It does not read how busy other machines are either, so where that decides it goes by the engine's last readings and says that a new one would come first.

Both stay up in the same way:

- **Start it** with `crew run` or `crew run --dry-run`, from any folder. It looks at every project at the same time, and again at each when that is due, so a project whose round is slow or hangs holds up no other. `--repo owner/name` keeps it to one project. Only one copy runs at a time, of either kind; a second one says which process has the place and which kind that is, and ends. With `--once` it is one look at the project of the folder you are in: a dry one works while a copy runs, a real one waits up to a minute for a tick of that project that is under way.
- **It looks again by itself** when an agent on this machine hands in: a pull request, a verdict, a report, a manager round that is done, the result of the after-merge steps. Nobody has to tell it, and the next step starts within seconds. An agent that ends without any of these is found at the next look, since each ends with a look at every agent the board shows at work. A worker that ended with `RESULT: blocked=<reason>` has its task blocked with that reason, or its open pull request wait for what the reason names (when that pull request closes the task; any other stays as it is), unless it did so itself; the work of any other agent that ended is put back, and another starts.
- **A hand-in on [another machine](#a-second-machine) is noticed within about two minutes.** An agent there cannot wake it, so while any is at work there, `crew run` asks GitHub every two minutes what was handed in since its last look: one request, which costs nothing of the hourly limit while nothing changed. It looks at the project only when something was. The log then has a line such as `handed in: verdict on #41`.
- **It comes back sooner while work waits** for a place, or for memory on the machine: after 15 minutes at most, whatever `heartbeatMinutes` says. Such work can start when an agent of another project ends, and nothing wakes it for that.
- **Wake it** for one project with `crew wake` in that project's folder, as a manager does after changing the board. It looks at that project within seconds, or right after the round it is in, and the other projects keep their time.
- **Stop it** with Ctrl+C. Where it has no window, end the process whose number its log, or a second `crew run`, names: `Stop-Process -Id <number>` in PowerShell, `kill <number>` elsewhere. It can be ended at any moment, also by a crash: it keeps nothing, and the next start begins again from the board. Agents that are at work go on. One that was being started at that moment is found again and recorded, or stopped when its task was cancelled meanwhile, so no work gets a second agent; that takes until the reservation has lapsed (`startTimeoutMinutes`, or half an hour for questions).
- **Its agents have full access** to the machine, since nobody is there to approve anything.
- **Read its log** in `~/.crew/run.log`: a line for each action, each failure, each wake, and each start and change of version, with the time in UTC. `Get-Content ~/.crew/run.log -Tail 20 -Wait` follows it in PowerShell, `tail -F ~/.crew/run.log` elsewhere. At 1 MB it becomes `run.log.old` and a new one begins, so the two together stay under 2 MB. What looks like a key or a password is left out.

A project that fails is logged and tried again in its next round; when no agents can be started, as just after you signed in and T3 Code is not up yet, in five minutes. A dry look is stopped after ten minutes. A tick with real agents begins no new action after ten minutes and leaves the rest to the next, which follows at once; only one that hangs is stopped, after forty. When the machine moves to another version of crew, the rounds under way end with the version they began with and the next ones run the other. Only the small part that waits between rounds stays as it was until you start it again.

**The limits of the machine hold over all projects**, also when two start agents at the same moment. A plan is made with the counts as they are then, and takes its places before the next plan is made. A place whose agent did not start is given back at once, and so are those a round had not begun to fill when it was broken off. Within a round, the next agent starts while another is still being started, stopped or looked at; what is written on the board, the numbers of `Takes:` included, stays one after another.

**Without T3 Code** it does the same with Claude Code alone (`machine.agentsWith`, see [Settings of the machine](#settings-of-the-machine)). Install Claude Code and sign in with `claude auth login`; when that is missing, `crew run` says so before it reserves anything. What differs:

- **It leaves the [sandbox project](#versions-of-crew-itself) alone**, where every other project with nothing set is run: it would take up the tasks of a trial that is under way. Only `crew engine --run-by program` in the sandbox's folder has it run that too.
- **Questions wait on the board.** An agent there has nobody to answer it, so none is started to put a question to you. `crew run` logs a new one once, and `crew board` lists it as not shown yet. Open a chat with your agent in the project: the manager asks you there, and marks the questions as shown (`crew asked <question> --here`). Only then do the hours of `decideAfterHours` begin.
- **A manager round and a decision** (`decideAfterHours`) run as agents of their own. What a round has to ask waits on the board in the same way.
- **Each agent works in a folder of its own** under `~/.crew/worktrees`. They go on when `crew run` is stopped, and it finds them again.

**With T3 Code** it reserves, starts, follows, messages and stops real agents through T3 Code's own command, `t3`: on this machine, and workers and reviewers also on the others you listed (see [A second machine](#a-second-machine)).

- **It holds no key to T3 Code**, and asks for none. Agents are started with a T3 Code workflow. Turn those on once, under Settings, Labs; crew does not do that for you. It puts one file of its own, `crew-agent.ts`, in the `workflows` folder of T3 Code's data folder, and replaces it when crew has a newer one. If workflows are off, or T3 Code is not running, it says so before it reserves anything.
- **An agent counts as stopped only when its thread says so**, twice in a row. Where `t3` cannot stop an agent (it waits for a command in the background), has to speak to one at work, or has to open a thread in the sidebar, crew starts a **helper**: an agent that makes that one call and ends. A small model will do. Name it in `defaults.json`; without it, helpers use the project's reviewer model:

```json
{ "machine": { "helperModel": { "provider": "<provider instance>", "model": "<model>", "effort": "low" } } }
```

- **On another machine** it does the same as an engine thread: work goes where there is most room, and a machine that does not answer is left out for a while. It needs nothing there but the link between the two T3 Codes. `t3` cannot read a thread or the load of another machine, so helpers do; each is started here, costs a short run of the small model, and takes 10 to 30 seconds. An agent there is always stopped by a helper, and counts as stopped once its thread was read as such. Two things differ:
  - **Manager rounds start on this machine only**, also when `roles` of the other one names `round`. The program could start one there only out of your sight, or risk starting two.
  - **New directions for a worker there must be short**, about 4,000 characters on Windows, since they go through a command line. Longer ones are refused, never cut off, and the log says so; cancel the task or put them in its brief instead.
- **An agent on a machine that is not in `machine.hosts`** (any more) is left alone, and the log says so.

**Where you find the agents.** Those of a project stand together in T3 Code's sidebar, in a group with the project's name, on this machine and on the others. A thread is called after its work, such as "#12 Add the field · tools". It leaves the sidebar by itself (T3 Code calls that settled) at a look of `crew run` after its agent has ended and the board has its work, and comes back when the worker is sent back. One that you pin stays. Helpers never stand there: they are on T3 Code's Workflows page. Now and then an agent is only there too, when no thread could be opened for it in the sidebar; `run.log` then says why. The threads meant for you, with questions or a manager round, stand outside the group.

Each start takes 15 to 30 seconds longer for this, and a short run of the helper model. For a quiet sidebar, switch it off in `defaults.json`; agents that start after that are on the Workflows page only:

```json
{ "machine": { "agentsInSidebar": false } }
```

### Who runs a project

The engine is a thread in T3 Code, or a program that does the same without a model, `crew run`. Without T3 Code there can be no such thread, so there the program does it when nothing is set, and `--run-by thread` is refused. For each project on a machine it is set which of the two runs it, so that a project can be switched over, and back, without two engines acting on one board:

```sh
crew engine                      # shows who runs it: runBy
crew engine --run-by program     # the program does, from now on
crew engine --run-by thread      # the engine thread does again; also when nothing was ever set, where T3 Code is
```

`crew next` gives actions only to the one that runs the project. The other gets none, with a note that says why, and it changes nothing: not on GitHub, and not in the machine's folder. That matters because agents an engine thread started keep waking it after a switch. Their work is not lost: every run is on the board, so the one that took over follows them and counts them. crew cannot change a schedule in T3 Code, so the command that switches prints what to do with the engine's: pause it, or start it again. `crew board`, `crew where` and `crew doctor` say who runs the project.

**A project's rules for the engine** stand in words, in the `Engine` section of its playbook and of the machine's. An engine thread reads and follows them. A program does what is in its code and nothing else, so for a project it runs they become nothing at all. `crew engine --run-by program` therefore prints them and refuses while there are any. Look at each: crew may do it by itself by now, or a setting may ([Configuration](#configuration)); if not, it is work on crew, to be done before the switch. Then take it out of the section. One that has to stay, in the machine's playbook for another project that has an engine thread, say, can be passed over with `--rules-dealt-with`: you then say that each was seen to. For a project the program runs, `crew doctor` lists the rules that stand there, and `crew playbook --set-file` says so when it adds one.

Whoever changes the board wakes the one that runs it, in one way for both: `crew wake`, and then what `next` in its output says. For the program that is nothing: the command leaves a sign in `~/.crew/wakes`, which the program looks for every second, without asking GitHub anything, and takes away before it looks at the board. So a wake given while it is busy leads to one more look, and several at once to one. For the engine thread it prints the message to send and the thread to send it to, since crew cannot send one itself. It wakes only on the machine it is run on.

The program works only while `crew run` is up on the machine: `crew wake` says so when it is not, or when only a dry run is. After setting a project to the program, run `crew wake` in it, or it is looked at from the next round on, half an hour later at most.

### Starting when you sign in

`crew run` can start by itself when you sign in to the machine, so that the crew goes on after a restart. No crew command sets this up on its own; you do, once per machine:

- **Set it up** with `crew autostart on`, or `crew autostart on --dry-run` for one that only prints. What stands after `on` is what `crew run` is started with, so `--repo owner/name` keeps it to one project. Running it again replaces what was set, so there is never a second entry.
- **See it** with `crew autostart`: whether it is set, and the exact command. The system shows it too: on Windows the task `crew run` in Task Scheduler, on Linux `systemctl --user status crew-run`.
- **Undo it** with `crew autostart off`. It removes that entry and nothing else. A `crew run` that is up stays up until you sign out or end its `node` process; on Windows, "End" in Task Scheduler does not end it.

**On a Linux machine without a screen**, where nobody signs in, `crew autostart on --at-boot` has it start with the machine, as the user you run it as, never as root. systemd runs a user's services with nobody signed in only once that is switched on for the user (`sudo loginctl enable-linger <user>`). That needs an administrator, so crew prints the command (`needsAdministrator`) and does not run it. When `crew run` crashes there, systemd starts it again a minute later. `crew autostart off` removes the entry; `sudo loginctl disable-linger <user>` takes back the other step, if nothing else of that user needs it.

**To keep the rest of the machine going**, hold crew and all its agents together to a share of it: `--memory-gb 8 --cpus 4` with `crew autostart on`, on Linux. Agents stay within it after `crew run` was stopped or started again. The system ends a program that asks for memory beyond it, a test run say, and nothing else. crew counts the free memory within that share when it decides whether another agent fits, and `machine.maxAgents` in `defaults.json` caps how many there are.

It needs no administrator rights otherwise, and opens no window. On Windows it starts half a minute after you sign in, so that the network is there; T3 Code, where agents are started with that, has to be started as well, by you or by its own setting, and until it is `crew run` tries again every five minutes. On Linux it needs systemd; stopping the service ends `crew run` and leaves the agents at work (set up before that was so? run `crew autostart on` again). In both it ends when you sign out. The entry names the folder you cloned crew into and the Node it was set up with, so it goes on working after `crew upgrade`; run `crew autostart on` again after moving that folder or replacing Node.

### A second machine

One desk machine runs out of memory long before it runs out of work. Workers, reviewers and manager rounds (those only with an engine thread) can also run on another machine of yours that T3 Code is linked to, while the engine, the board, merges and after-merge steps stay where they are, and so does a job unless its brief says otherwise. You list such machines under `machine.hosts` in `defaults.json`; [`roles/setup.md`](roles/setup.md), "Add a second machine", has every setting and the steps.

- **Where an agent goes is a rule**, like everything `crew next` plans: of the machines that are in date, answer, serve this project and role and are within their limits, the one with the most memory to spare at that moment. What this tick and the last minutes already sent there is taken off, so a burst of starts is spread. A machine under its reserve gets nothing. Among equals this machine comes last (`machine.mainFirst` turns that round).
- **Reading the load costs one call per machine**, made by the engine (a helper's, where the program runs the project) when there is something to start or agents of the project are at work there, and no project here read it in the last five minutes. Without a reading, or when none came, the fixed numbers decide: the hosts in their order, then this machine.
- **A task with the line `Runs on: main machine` stays here**, and so does its review, unless that is by reading.
- **A job stays here unless its brief has the line `Runs on: any machine`.** A job acts on the world, often with a program, a login or data that only this machine has. Use the line for one that needs nothing of the kind, such as a job that only reads the code and writes a report. The review of its report may then run on another machine too.
- **`crew next` says why ready work is not offered there.** For each machine with a free place for a worker, a note names the ready tasks that do not go there and why: a job without that line, tied to the main machine by its brief, its area is taken, it waits for another task, or the project has no `worker` role there.
- **It comes on top.** The limits above and `machine.maxAgents` count only the agents here; a host has a `maxAgents` of its own over all projects, and each project may have limits there. `maxStartsPerDay`, `crew pause` and `crew limit` are about what the project spends, so they hold for all machines together. `crew board` and `crew overview` show them apart: `Working 4/4 here, 5 on <host>`.
- **When it does not answer**, the engine marks it down (`crew host down <name>`) and the work goes to another machine with room. A later tick asks for its load again, and once that comes it is in use again; when nothing is heard, it is tried again after 30 minutes. `crew board` says that it is left out and why. `crew host` shows for each machine its load, what runs there and why the last agents went there; `crew host up <name>` clears the mark.
- **When it stays away**, for a laptop that is closed or taken along: after 20 minutes without an answer and without a break (`machine.awayAfterMinutes`, 15 or more) its agents count as lost. Their work starts again on a machine with room, from what was pushed, and that is no failed attempt. The program looks every ten minutes while agents are at work there and every six once it is silent, so this takes about half an hour; an engine thread first has to come to its heartbeat, so with that it can take longer. Time in which nobody asked, since this machine slept, does not count. When it is back it is used again by itself, the agents that were given up are stopped, and what they hand in is refused.
- **When you know that it is leaving**, `crew host leave <name>`: nothing new starts there, also while it answers, what runs may finish, and it says what still does. `crew host back <name>` undoes it. `crew host`, `crew board` and `crew overview` show it.
- **The board never names it.** A run's record holds a tag only this machine can read, since a repository may be public.

Know what it means: that machine holds the project's code and a key that can write to its repository. Give it a token for that repository only. Such a token may not read GitHub's checks, so crew reads commit statuses and Actions jobs instead, and a check it cannot read counts as unknown, never as passed.

### A stand-in for when the machine is off

Each project's engine is on one machine, and while that is off nothing new starts and nothing merges. A second machine of yours that is always on can take over by itself, and hand the project back when the usual one returns. Both run `crew run` for the project, and each is told which it is:

```sh
crew engine --place usual        # on the machine that runs it normally; first, and with crew run up
crew engine --place stand-in     # on the other, before crew run starts there
crew engine                      # on either: which of the two holds the engine, since when and until when
```

[`roles/setup.md`](roles/setup.md), "A stand-in machine", has every step for a Linux machine without a screen. There can be one stand-in, and it starts agents on itself only. It may be a machine the usual one sends agents to already.

**Never two at once.** One machine at a time holds the engine of a project, by a lock on GitHub: a git ref, `refs/crew/engine`, which GitHub moves only for one that knows where it is now, so of two that try only the first gets it. It holds for 15 minutes and is renewed every five. A machine that does not hold it starts, merges and frees nothing, and looks again right before each start and each merge; every command that acts for the engine refuses there too, also one run by hand.

- **A holder that cannot renew stops 3 minutes before its time is over**, also when GitHub does not answer. The other takes over 2 minutes after the end. It looks once a minute, so that is at most 18 minutes after the last renewal.
- **The clocks of the two machines may differ by any amount.** Every time in the lock is GitHub's own. Only while GitHub does not answer does a holder go by its clock, to count from its last renewal: that clock may be put back by up to 2 minutes meanwhile.
- **An engine thread renews only when it ticks**, so it holds the engine for three of its heartbeats, 90 minutes unless you set another. A thread that rests, because there is nothing to do, lets go of it in the end; when you wake it again it asks for the engine and has it a minute or two later.
- **It costs 12 requests and 12 points of GraphQL an hour to renew**, and up to 24 requests more for each machine to read what was renewed, of the 5,000 of each that a login has. A look that finds nothing new is free. A project without a second machine has no lock: each tick only looks whether there is one, which is free too. ([crew's own App](#a-github-identity-of-its-own) signs in anew for each command, so there each look is one request, of the App's own 5,000.)
- **It names nobody.** What stands on GitHub is an id made for that project alone, whether it is the usual machine or the stand-in, and times.

**When the usual machine goes off**, the stand-in takes over at most 18 minutes later and goes on from the board. It cannot see the agents that ran there, and they may still be at work, when only the connection was lost say. So:

- **A task whose worker was started there is left to it for `workerTimeoutMinutes`** (two hours unless you set another), counted from when the stand-in took over. Then it starts anew, in the branch the first worker pushed if it did. That is no failed attempt. In the same way a review waits for `reviewTimeoutMinutes`, and after-merge steps for `afterMergeTimeoutMinutes`. A manager round counts until `managerRoundTimeoutMinutes` after it started, as always.
- **A worker that hands in before that is taken** as if nothing had happened.
- **One that hands in later is refused**, before anything is pushed: another worker has its task. Its commits stay in its folder on that machine.

**Work that needs the usual machine waits for it:** tasks and jobs that are tied to the main machine (`Runs on: main machine`, or a job that does not say `Runs on: any machine`), and the after-merge steps, unless you say that the stand-in can run those too (`crew engine --place stand-in --after-merge yes`). `crew board` names what waits, and why. Merges go on, so with after-merge steps that deploy or check, know that these come later.

**When the usual machine is back**, it asks for the engine. The stand-in begins nothing new from then on, ends what it is in the middle of and gives it back, within a minute or two when it is idle. Its agents go on and hand in as usual.

What is set on one machine holds on that one alone: `crew pause`, `crew limit` and the daily cap (`maxStartsPerDay`) count for each machine by itself. To hold a project back whichever machine runs it, pause it on both.

To end it, run `crew engine --place none` on the stand-in, then `crew engine --place only` on the usual machine.

### A GitHub identity of its own

By default crew does everything with your `gh` login. That has two costs: all your projects share one hourly limit, and the `crew/review` status can be set by anyone who can write, so also by a worker. A **GitHub App** of your own solves both. It is optional, and set up per project: name it under `machine.app` in `defaults.json`, with where its private key lies. [`roles/setup.md`](roles/setup.md), "A GitHub identity of its own", has the steps and the exact permissions.

- **Who acts as whom is one table** (`lib/identity.mjs`). The engine's commands and the readings of the board act as the App; your manager's writing and everything workers and reviewers run stay with the login.
- **Only the App's review status counts.** A reviewer hands its verdict in as a comment. The engine checks that it answers a review the engine itself started, on that commit, by someone with write access, and then sets the status. One set by anyone else counts for nothing in crew, and after `crew protect --app` not for GitHub either.
- **crew believes its own App, and no other.** What it writes counts as the project's; GitHub must say the author is that App, since a person could carry its name.
- **A machine can have several Apps**, each for projects of its own: `machine.app` is then a list. Each project is read, written and gated as its own App, with that App's key and limits. This is how a stand-in gets a key that reaches only the projects it serves.
- **A project can move to another App and back.** Named as `former` on the project, the App it had before is still believed for what it recorded there. crew no longer acts as it there, and its review status no longer counts. [`roles/setup.md`](roles/setup.md), "Move a project to another App", has the order.
- **The key stays where you put it.** crew asks for a token of an hour, for one repository, each time a command needs one, and keeps it in memory. `crew doctor` says what the installation may do and what is more than crew needs.

### A limited key for the workers

Your `gh` login can do far more than a worker needs: administration, workflows, and the `crew/review` status that lets a pull request merge. You can give a project's workers a key of their own that writes code, issues and pull requests and nothing else. Name the file it lies in under `machine.workerKeys` in `defaults.json`; [`roles/setup.md`](roles/setup.md), "A limited key for the workers", has the permissions and the steps. It is optional, and set up per project.

- **A worker's brief then has it run everything through `crew as-worker`**: crew's own commands, `gh` and `git`. The engine, the reviewers and the manager keep the login.
- **It limits a worker that follows its brief.** Your login is still on the machine, so it is no wall against one that does not.
- **`crew doctor` says what each key may do** and what is more than its role needs, for the login too. GitHub does not tell everything about a key; what it leaves out is reported as unknown.

### Versions of crew itself

Every project on a machine runs the same crew, so a mistake in it would reach all of them at once. A machine therefore runs a version, and a new one is tried first. A version is a tag (`v0.1.4`) of the repository crew was cloned from, kept in a folder of its own, `~/.crew/versions/<tag>`, whose files never change. The folder you cloned stays the address everything uses (`npm link`, the engines' heartbeats) and hands each command to the version in use. Until the first `crew upgrade`, it runs its own code.

- `crew version` shows the version this machine runs and the ones before it.
- `crew upgrade` moves every project on the machine to the newest version, after trying that version on a **sandbox project**: a private repository that exists for this and has no engine of its own. The trial runs the version as an engine, a worker and a reviewer would, with no agent at work on it: it plans, prints a brief of each kind, starts a task, hands in a pull request and reviews it, and closes all of it again. It takes a few minutes. If anything in it fails, the machine stays on the version it runs, and the command says what failed.
- **Where the program runs a project** (see [Who runs a project](#who-runs-a-project)), the trial also starts one real agent on the sandbox, waits until it says that it is at work, stops it and sees that it stopped. With T3 Code the program depends on its workflows, a Labs feature that may change, and this finds out before the machine moves. It then needs T3 Code running, with the sandbox's checkout as a project in it; with Claude Code alone, only that checkout. It costs a little: one short agent, on `helperModel` or else your usual reviewer model. On any other machine the step is skipped, and what the command prints says so under `skipped`; `crew upgrade --agent` (also with `--try`) tries it there too. Whatever happens, the trial stops the agent it started, and the agent would end by itself within minutes.
- `crew upgrade --back` returns to the version before, at once. It also works when the version in use does not start.

Moving replaces one small file, so it can be done at any moment, also while engines tick: an engine's tick, and an agent at work, go on to their end with the version they started with. The next tick runs the other.

Name the sandbox in the machine's `defaults.json`:

```json
{ "machine": { "sandbox": "you/crew-sandbox" } }
```

New versions are made by whoever maintains the repository crew was cloned from. `crew make-version --sha <commit>` tags a merged commit with the next number, and `crew upgrade --try` tries the newest version without moving to it. With `"autoUpgrade": true` beside `"sandbox"`, `--try` also moves the machine when the trial passes.

### Recurring chores

Work that comes back on a schedule, such as looking at last night's build or bringing the documentation in line with what was decided, goes in `.crew/chores.json`:

```json
[
  {
    "key": "docs-in-line",
    "every": "7d",
    "title": "The documentation matches what was decided this week",
    "body": "## Goal\n...\n\n## Acceptance criteria\n- [ ] ...\n",
    "area": "docs"
  }
]
```

`every` is a whole number with `m`, `h` or `d`. `body` is a task brief and must be complete, as for any ready task. A chore is due when no open task carries its key and the last one was filed at least `every` ago, or never. `crew next` then says so, and the engine runs `crew chore <key>`, which files it as a ready task with the key hidden in it. From there it is an ordinary task. Nothing records when a chore last ran except those tasks, so the board stays the only state. A project with chores keeps its heartbeat running, because nothing else wakes the engine when one falls due. A key must not also be used in a `crew import` file: both mark their tasks the same way. A broken entry is reported in the engine's notes and by `crew doctor`; the others still run.

### When it stands still

An engine that has stopped cannot say so. So something outside its machine can look: a scheduled workflow on GitHub that runs `crew watch`. It is **off unless you ask for it**, since on a private repository every run costs a minute of Actions. [`roles/setup.md`](roles/setup.md), "Hear it when the crew stands still", has how to add it and what it costs.

- **Every `crew next` leaves a sign of life** on the board while something is ready or running: when it looked, whether the engine comes back by itself, and whether a pause, a limit or the daily cap holds work back. Nothing about the machine or other projects. It is one issue, labelled `sign-of-life`, that is overwritten.
- **The crew stands still** when a task that could start has waited an hour, nothing was started, handed in, reviewed or merged in that hour, no agent is at work within its time limit, and the engine's last sign is too old or from before the task became ready. An engine whose heartbeat is slower than every half hour gets two heartbeats. A pause is never standing still, nor is a reached daily cap until the next task may start. Another limit excuses the engine only while it keeps coming back to look.
- **You are told once**, in an issue that names you, labelled `standing-still`: what waits, and since when. There is no second one until something has moved, and then it closes by itself.

## Public repositories

Agents write nearly everything a crew project publishes, and on a public repository anyone can read it, comment on it and open pull requests against it. crew is built with that in mind:

- **Private terms.** You keep a list of what must never appear in public: names of your other projects, hosts, accounts, patterns for local paths. crew refuses to send text that matches it to a public repository, and refuses to push commits that do. Agents are also told, in every brief, that the repository is public.
- **Code from outside is never run.** A reviewer checks the code out on your machine, where agents have full access, and runs it where the task or the project asks for that. So a pull request from a fork is not reviewed, run or merged by crew; it waits for a person.
- **Strangers are not believed.** Comments by people without write access are not shown to agents and cannot change what the engine does. An issue opened, or edited last, by someone without write access is never a task, whoever labelled it: its author could change the text at any time. The board's notes name it with the way out, which is that the manager files a task of its own that refers to it, and `crew show` prints such an issue as a quotation that is not an instruction. Write access is what GitHub answers when crew asks about a person, not what it calls them: a member of an organisation who may only read is a stranger here. An answer is used for half an hour, so access you give or take away can take that long to count.

Do not switch a private crew project to public. Start a new repository from its files instead: old issues and pull requests were written when nobody could read them. [`roles/setup.md`](roles/setup.md) has the details.

## What it does not do

- **It does not replace CI.** One step tests a pull request: GitHub, or without checks there the worker, once. The reviewer reads. Two pull requests that each pass can still break each other once both are merged. [After-merge steps](#the-playbook) that test the default branch catch that, and crew then files the task that mends it. Without such steps, a CI run there can catch it, but nothing starts from that by itself: tell a chat to file a task.
- **It is not a security boundary between agents.** They run as you on your machine. Without an App of its own they also all act as you on GitHub, so any of them could set the review status. With one, a status set with your login no longer merges anything, but an agent that set out to could still post a verdict in a reviewer's place, run the engine's commands, or read the key file. It guards against mistakes, not against a hostile agent on the same machine.
- **It runs on your machine.** The board is on GitHub, but each project's engine is on one machine. While that machine is off, nothing new starts and nothing merges, also with a second machine for its agents, unless you set up [a stand-in](#a-stand-in-for-when-the-machine-is-off).
- **It is not cheap per task.** Every task costs at least a worker and a reviewer. What you save is the coordinator: no conversation that grows for days, and no work redone because something was forgotten.

## Status

Early. crew was built in December 2026 to run Xeek's own projects, and it runs its own development: every change to this repository is a task on its board, built by an agent and passed by a reviewer. Expect rough edges.

## Contributing

Issues are welcome, and so are pull requests to read. Because a reviewer checks the code out on the maintainer's machine, where agents have full access, and runs it where the task or the project asks for that, crew does not review, run or merge code from forks by itself. [`CONTRIBUTING.md`](CONTRIBUTING.md) explains how outside changes land.

To work on crew: plain Node, no dependencies, `npm test`, which GitHub also runs on Windows and Linux for every pull request. [`AGENTS.md`](AGENTS.md) has the rules. `lib/plan.mjs` is the part that decides what happens.

## A Xeek project

crew is made and provided by **[Xeek](https://www.xeek.be)**, which builds it to run its own projects and shares it as it is.

Released under the [MIT licence](LICENSE). © 2026 Xeek.
