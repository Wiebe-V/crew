# Setting up a crew project

For the agent asked to put crew on a project. The owner does none of these steps; you do all of them.

`crew` is a command on this machine. If your shell cannot find it, do "Once per machine" first.

## Once per machine

1. **The command.** In the folder crew was cloned into, run `npm link`. From then on `crew` works in every shell. `crew where` prints where it runs from and where it keeps this machine's settings (`~/.crew` unless `CREW_HOME` says otherwise).
2. **The skill**, so that a chat outside any project knows crew exists: `crew install-skill <skills folder>`, where the folder is the agent's personal skills folder (for Claude Code, `skills` inside its config folder).
3. **This machine's defaults**, `~/.crew/defaults.json`. Write it when the owner states a preference that should hold for every project:

   ```json
   {
     "projectsDir": "<the folder the owner keeps projects in>",
     "models": {
       "engine": { "provider": "...", "model": "...", "effort": "medium" },
       "worker": { "provider": "...", "model": "...", "effort": "high" },
       "reviewer": { "provider": "...", "model": "...", "effort": "high" },
       "manager": { "provider": "...", "model": "...", "effort": "high" }
     }
   }
   ```

   `models` apply to every project that has not chosen its own (`manager` is for the manager rounds the engine starts; without it they run on the worker's); provider names differ from machine to machine, so they are kept here and not in a repository. `projectsDir` is where `crew new` creates folders. Any other key (`maxWorkers`, say) is written into the config of projects created on this machine.
4. **Private terms**, `~/.crew/private-terms.txt`, needed before crew touches any public repository. See "A public repository" below.
5. **Rules for every project on this machine**, `~/.crew/playbook.md`, when projects here share something they could step on each other over: a container runtime, a memory limit, a server several of them use. It has the same `## ` sections as a project's playbook (`Everyone`, `Workers`, `Reviewers`, `Engine`); every brief shows them first, under their own heading, and `crew next` gives the engine its section. Write it with `crew playbook --machine --set-file <file>`, read it with `crew playbook --machine`. It describes a private setup, so crew never sends it to GitHub; do not copy it into a repository or a project's playbook either.
6. **The board**, when the owner wants every task of every project on one GitHub Project. Give the `gh` login the `project` scope (`gh auth refresh -s project`; the owner approves it in the browser), then run `crew project create --title "<a name>"` in one project folder and `crew project link` in each of the others.
   The first project made on a machine becomes its board (`machine.project` in `defaults.json`, never in a repository). `crew next` keeps it true from then on; `crew project off` keeps one project out of it, and `crew doctor` reports what is missing.

## A project that does not exist yet

```
crew new <name> --description "<one line: what it is>"
```

This creates the folder (in `projectsDir`, else the current folder, or where `--dir` says), a private GitHub repository, the labels, `.crew/config.json`, the pointer in `AGENTS.md`, the playbook, and the rule that nothing merges without a passing review. It prints the folder and the repository.

Then go to "Start the engine".

## A repository that already exists

Run these from the project folder.

1. `crew init`. It creates the labels and the playbook, and lands `.crew/config.json` and the `AGENTS.md` pointer on the default branch. It works in a throwaway checkout, so the owner's folder is not touched. Where the default branch only accepts pull requests it opens one and prints its address: merge it (`gh pr merge <url> --squash`) before going on, because the crew reads its configuration from the default branch.
2. Check `.crew/config.json`. `checks` are the commands a worker runs before handing in and a reviewer runs again; `crew init` proposes them from `package.json`. If they are wrong or empty, the first task you file is one that sets them. If the project runs CI on pull requests, put the names of the checks that must pass in `requiredChecks`.
3. **`crew protect`**, when the project is ready for it. From that moment GitHub refuses every merge into the default branch that does not carry a passing `crew/review` status. If anything else merges into this repository (another agent, a bot, a person), it stops being able to. So make sure the crew is the only thing merging first.

Running `crew init` again later is safe: it changes only what is out of date. On a repository that is already protected, its change arrives on the board as a task in review, and the engine has it reviewed and merged like any other.

## Start the engine

1. **The project in T3 Code.** Find it with `t3_project_list` (match the folder). If it is not there, `t3_project_create({ title: "<name>", workspaceRoot: "<folder>" })`.
2. **The engine thread.** One per project. Run `crew engine` in the project folder and take `threadTitle` and `bootPrompt` from its output:

   ```
   t3_thread_launch({
     projectId: <the project>,
     title: <threadTitle>,
     message: <bootPrompt, word for word>,
     modelSelection: <see below>
   })
   ```

   `crew next` prints `models.engine`. If it is `{ provider, model, effort }`, pass `modelSelection: { instanceId: provider, model: model, options: { effort: effort } }`. If it is null, leave it out and the thread inherits yours.
3. Wait for its first run to end, then run `crew doctor`. It lists anything still missing. `ok: true` means the project is running.

## A public repository

Agents write nearly everything a crew project publishes: issues, comments, pull requests, commits. On a public repository anyone can read all of it, and anyone can comment and open pull requests. crew protects the owner in three ways, and one of them needs setting up.

- **Private terms (set this up).** `~/.crew/private-terms.txt` lists what must never appear in a public repository: one term per line, either plain text or a regular expression between slashes, `#` for comments. Put in it the names of the owner's private projects and products, host and server names, account names, and a pattern for local paths (for example `/[A-Za-z]:[\\/]+Users[\\/]/` and `/\/home\/[a-z]/`). crew refuses to send any text that matches to a public repository, and refuses to push commits that do. `crew doctor` complains when a public repository has no such list. Ask the owner what belongs on it if you are not sure; a term too many costs a reworded sentence, a term too few costs a leak.
- **Code from outside is never run.** A pull request from a fork is not reviewed, checked out or merged by crew. It is listed in the board's notes for a person.
- **Strangers are not believed.** Comments by people without write access are not shown to agents and cannot change what the engine does.

**Never switch a private crew project to public.** Its issues, pull requests and comments were written when nobody outside could read them, and pull requests cannot be deleted. To publish a project, create a new repository from its current files and start its board fresh.

## Hand over to the owner

Tell them, in three lines:

- From now on, opening any new chat in this project gives them the manager. They say what they want; the crew does it.
- Questions that need them arrive as a thread called "Questions for you".
- Nothing else is needed from them.

If they described what the project should do, you are now its manager: run `crew role manager`, read all of it, and turn what they said into the first tasks.

## Changing things later

- **Limits and checks** (`maxWorkers`, `checks`, `titlePattern`, ...) are in the project's `.crew/config.json`. Change them through a task, like any other change to the repository.
- **Standing rules** for a project are in its playbook: `crew playbook`. Rules for every project on this machine are in the machine's: `crew playbook --machine`.
- **Stopping the crew:** disable its heartbeat (`schedule_task({ scheduledTaskId, enabled: false })`, id from `crew engine`). Workers already running finish; nothing new starts until the engine is woken.
- **Moving to another machine:** the board is on GitHub and moves by itself. Only the engine thread and `~/.crew` are local: install crew there and do "Start the engine" again.
