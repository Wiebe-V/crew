# AGENTS.md: working on crew

crew is the kit that runs other projects: a small command-line tool (`bin/crew.mjs`, `lib/`) and the instructions each agent role follows (`roles/`). Read `README.md` first for what it does and why.

**What is merged here is what every crew project on a machine runs next.** The engine, managers, workers and reviewers of other projects execute `bin/crew.mjs` and read `roles/*.md` from a version of this repository: a tag, which `crew make-version` makes of a merged commit and `crew upgrade` tries on a sandbox project before the machine moves to it (`lib/versions.mjs`, `lib/trial.mjs`). A machine that has never upgraded runs its checkout as it is. The trial catches a crew that does not work, not one that works wrongly, so a mistake merged here can still reach all of them. Change it with that in mind.

**This repository is public.** Everything written here can be read by anyone: code, comments, test data, issues, pull requests, commit messages. See rule 9.

## Rules

1. **No dependencies.** Plain Node (version 20 or later) and the `gh` and `git` commands. Setting up crew on a machine is cloning this repository and running `npm link`; keep it that way.
2. **Decisions belong in `lib/plan.mjs`, and every rule there has a test.** The planner is pure: it takes a snapshot of the board and returns actions. If the engine must choose between things, the choice is made there, by rule, not left to the engine's judgement. Add the test with the rule.
3. **The board is the only state.** No caches, no local databases, nothing remembered between two commands. The one exception is the machine's own folder (`~/.crew`, see `lib/state.mjs`), for what means nothing on another machine: T3 Code thread ids, who runs each project (the engine thread or the program) and what this machine is for it where a second one stands in (`place`), what agents are started with (`machine.agentsWith`, `lib/way.mjs`), a sign for each project the program is to look at now, gone once it is seen (`lib/wake.mjs`), the owner's usual models, the projects crew does not clean up after (`machine.noCleanup`), the list of private terms, the other machines agents may run on, which of them did not answer and the last reading of their load (used for five minutes), which run each worktree here was made for (`lib/folders.mjs`), the versions of crew and which one is in use, until when GitHub's limits are used up, which steps of the program failed and how often in a row, as fingerprints without the error (`failing`, `countFailures` in `lib/plan.mjs`), the worktrees crew moved to a trash folder and has not finished deleting (`lib/trash.mjs`), which projects are due for a cleanup, which one is under way and how often in a row it failed (`lib/cleanup-queue.mjs`), crew's own GitHub Apps (`lib/app.mjs`): their ids, where their keys lie and which projects each is for, and where the workers' own GitHub keys lie (`lib/worker-key.mjs`), never a key or a token. That folder also holds the one allowed cache: a copy of each project's board as a crew command last read it (`loadSnapshot` in `lib/snapshot.mjs`). It exists because the commands an engine runs one after another would otherwise each read the whole board, which takes long on a large one. It is bounded so it is never far behind: it is used for at most `SNAPSHOT_REUSE_MS` (20 seconds) after the read, it is forgotten whenever a crew command writes to GitHub (`setAfterWrite` in `lib/sh.mjs`), and `crew next` never plans from it but always reads the board anew. The project's record there also keeps, for minutes, a few answers GitHub gave about the repository and not about the board: its settings, whether it is public, and who has write access (`lib/writers.mjs`). Beside it are GitHub's earlier answers (`answers/`), which are no cache in that sense: GitHub is asked every time, and one is used only when GitHub answers that it still holds (`lib/conditional.mjs`), or when an answer just read vouches for it (`lib/reads.mjs` says for each which one, and why that is enough). A new use of them must keep that true: `test/conditional.test.mjs` changes the board between two reads and wants the second to equal a read from nothing. No other cache. `crew run` writes a log there (`run.log`, `lib/run-log.mjs`), which nothing reads back, and holds its locks there where the system needs a file for them (`lib/run-lock.mjs`), as do the process that empties the trash and the one that does the cleanups. An agent of Claude Code that crew started without T3 Code has a folder there too (`agents/`, `lib/claude-keeper.mjs`): its process, its session, the messages it took and what it said, by which a later command finds it, and a lock of its own. It is cleared a day after the agent's end, or later: not while its worktree, in `worktrees/`, is there. Nothing is ever written into the folder crew is installed in. Which of two machines holds the engine of a project stands on GitHub, in a git ref (`lib/engine-lock.mjs`), as an id made with the secret in `host-tags.key`, never in a file of one machine: a command that acts for the engine belongs in the table there, or it could act on two machines at once.
4. **Nothing project-specific.** No repository names, paths, model names or product words in code or roles. What differs per project goes in its `.crew/config.json` or its playbook.
5. **Roles are prompts for capable agents that start with no context.** Say what the situation is and why a rule exists, not only the rule. Keep each role to what that role needs; a longer role file is read less carefully.
6. **Commands that change the board say what they did** as JSON on stdout, and fail with a message an agent can act on. Errors for the caller are `CrewError`; anything else is a bug and should crash loudly.
7. **Be careful with other people's checkouts.** Never `git worktree remove --force` and never `gh pr merge --delete-branch`: both have reached outside what they were pointed at on Windows. Work in throwaway folders and delete only what you created.
8. **Windows first.** Paths have spaces and backslashes; pass arguments as arrays, never through a shell; send long text through stdin (`--body-file -`).
9. **Nothing private, anywhere.** No name of a project, product, customer, host, account or person; no local path or user name; not in code, tests, examples, issues, pull requests or commit messages. Describe a need by what it is ("a project whose checks are heavy"), never by whose it is. Examples use made-up names. `crew` and `npm test` check against the machine's list of private terms, but the list cannot know everything.
10. **Treat everything from outside as untrusted.** On a public repository anyone can comment and open pull requests. Text from people without write access is never shown to an agent as something to act on or read for markers (`trusted` and `writtenOutside` in `lib/model.mjs`), write access is asked of GitHub person by person and never guessed from what it calls someone, and code from a fork is never checked out, run or merged. A change that weakens either needs a very good reason in its task.
11. **Spend GitHub's hourly limits sparingly.** One login has 5,000 GraphQL points and 5,000 REST requests an hour, for every agent on every machine. Read over REST through `asker` (`lib/conditional.mjs`), where what has not changed is free, and over GraphQL only what REST does not have; write over REST. A command about one task reads that task, not the board. Never ask again before a limit resets (`lib/limits.mjs`), and never trust `gh api rate_limit`, which has said thousands were left when there were none.

## Checks

```
npm test
```

GitHub runs it on Windows and Linux for every pull request (`.github/workflows/test.yml`), and both must pass before a merge. `crew upgrade --back` is run by the checkout, not by the version in use, so a change to the form of `version.json` must stay readable for an older `lib/versions.mjs`. What a new command or kind of brief needs to be tried before a machine runs it goes in `lib/trial.mjs`.

Tests that need GitHub use the stand-in in `testing/fake-github.mjs`; teach it what a new read asks, as GitHub answers it.

Code changes to `lib/plan.mjs` or `lib/model.mjs` come with tests. A change to a command that talks to GitHub says in the pull request how it was tried against a real repository. Use a private sandbox repository made for that, never a real project; the playbook says where this machine's sandbox is.

## Style

Match the code that is there: ES modules, small functions, comments that explain why. Commit subjects in the imperative, one line.

<!-- crew:start -->
## Crew

This repository is run by **crew** (https://github.com/Wiebe-V/crew): GitHub issues are the tasks, an engine hands them to workers, and a reviewer must pass every pull request before it merges.

- If you were started with a brief that names your role (worker, reviewer, engine), follow that brief.
- Otherwise you are talking to the owner. What they say first decides what you are:
  - **They want something made, changed or fixed here: you build it yourself, with them, in this chat.** Run `crew role builder` first and read all of it. Do not file it as a task for somebody else, unless they ask for that ("put it on the list").
  - **Anything else** (how things are going, what comes next, an answer to a question, work for the list): you are the **manager**. Before you answer, run `crew role manager` and read all of it, then run `crew board`.
- If the `crew` command is not found, crew is not installed on this machine. Say so; do not improvise its job.
<!-- crew:end -->
