# Setting up a crew project

For the agent asked to put crew on a project. The owner does none of these steps unless one says so; you do the rest.

**First see what this machine has.** `crew where` prints `agentsWith`: what agents are started with here, and why. Two parts below differ by it:

- **Without T3 Code** (it says T3 Code is not on this machine) a program, `crew run`, does the engine's work. Follow "Start crew run" and skip "Start the engine" and "Add a second machine". Tools whose name begins with `t3_` are not there, and nothing here needs them.
- **With T3 Code** an engine thread does it. Follow "Start the engine" and skip "Start crew run".

`crew` is a command on this machine. If your shell cannot find it, do "Once per machine" first.

## Once per machine

1. **The command.** In the folder crew was cloned into, run `npm link`. From then on `crew` works in every shell. `crew where` prints where it runs from and where it keeps this machine's settings (`~/.crew` unless `CREW_HOME` says otherwise). Keep that folder where it is: everything on the machine calls crew through it, whatever version is in use.
2. **The skill**, so that a chat outside any project knows crew exists: `crew install-skill <skills folder>`, where the folder is the agent's personal skills folder (for Claude Code, `skills` inside its config folder).
3. **This machine's defaults**, `~/.crew/defaults.json`. Write it when the owner states a preference that should hold for every project:

   ```json
   {
     "projectsDir": "<the folder the owner keeps projects in>",
     "models": {
       "engine": { "provider": "...", "model": "...", "effort": "medium" },
       "worker": { "provider": "...", "model": "...", "effort": "high" },
       "reviewer": { "provider": "...", "model": "...", "effort": "high" },
       "manager": { "provider": "...", "model": "...", "effort": "high" },
       "questions": { "provider": "...", "model": "...", "effort": "low" }
     }
   }
   ```

   `models` apply to every project that has not chosen its own (`manager` is for the manager rounds the engine starts; without it they run on the worker's; `questions` is for the chats that put questions to the owner, and without it they run on what is usual in T3 Code); provider names differ from machine to machine, so they are kept here and not in a repository. `projectsDir` is where `crew new` creates folders. Any other key (`maxWorkers`, say) is written into the config of projects created on this machine.
4. **Private terms**, `~/.crew/private-terms.txt`, needed before crew touches any public repository. See "A public repository" below.
5. **Rules for every project on this machine**, `~/.crew/playbook.md`, when projects here share something they could step on each other over: a container runtime, a memory limit, a server several of them use. It has the same `## ` sections as a project's playbook (`Everyone`, `Workers`, `Reviewers`, `Engine`); every brief shows them first, under their own heading, and `crew next` gives the engine its section (only an engine thread follows that one, see "Having the program run a project" below). Write it with `crew playbook --machine --set-file <file>`, read it with `crew playbook --machine`. It describes a private setup, so crew never sends it to GitHub; do not copy it into a repository or a project's playbook either.
6. **The board**, when the owner wants every task of every project on one GitHub Project. Give the `gh` login the `project` scope (`gh auth refresh -s project`; the owner approves it in the browser), then run `crew project create --title "<a name>"` in one project folder and `crew project link` in each of the others.
   The first project made on a machine becomes its board (`machine.project` in `defaults.json`, never in a repository). `crew next` keeps it true from then on; `crew project off` keeps one project out of it, and `crew doctor` reports what is missing.
7. **A sandbox, for new versions of crew.** All projects here run the same version of crew, and a new one is tried on a sandbox project before they get it. Without a sandbox, `crew upgrade` refuses and the machine stays on what it has. See "Versions of crew" below.

## A project that does not exist yet

```
crew new <name> --description "<one line: what it is>"
```

This creates the folder (in `projectsDir`, else the current folder, or where `--dir` says), a private GitHub repository, the labels, `.crew/config.json`, the pointer in `AGENTS.md`, the playbook, and the rule that nothing merges without a passing review. It prints the folder and the repository.

Its `next` says what follows: "Start crew run" without T3 Code, "Start the engine" with it.

## A repository that already exists

Run these from the project folder.

1. `crew init`. It creates the labels and the playbook, and lands `.crew/config.json` and the `AGENTS.md` pointer on the default branch. It works in a throwaway checkout, so the owner's folder is not touched. Where the default branch only accepts pull requests it opens one and prints its address: merge it (`gh pr merge <url> --squash`) before going on, because the crew reads its configuration from the default branch.
2. Check `.crew/config.json`. `checks` are the commands that check the work. One step runs them, and nobody repeats it: GitHub when `requiredChecks` is filled in, else the worker; `crew init` proposes them from `package.json`. If they are wrong or empty, the first task you file is one that sets them. If the project runs CI on pull requests, put the names of the checks that must pass in `requiredChecks`. Between them they have to run what `checks` names, because workers and reviewers then run none of it.
3. **`crew protect`**, when the project is ready for it. From that moment GitHub refuses every merge into the default branch that does not carry a passing `crew/review` status. If anything else merges into this repository (another agent, a bot, a person), it stops being able to. So make sure the crew is the only thing merging first.

Running `crew init` again later is safe: it changes only what is out of date. On a repository that is already protected, its change arrives on the board as a task in review, and the engine has it reviewed and merged like any other.

## Start crew run

Only without T3 Code. There is nothing to register: `crew new` and `crew init` made this machine's record of the project, and `crew run` serves every project that has one, except the sandbox for new versions of crew (`machine.sandbox`).

1. Run `crew doctor` in the project folder. `problems` names what is missing, such as Claude Code that is not installed or not signed in (`claude auth login`, which the owner does in the browser). `ok: true` means the project is ready. That it has no checks yet is a note: the first tasks of a new project can add them.
2. **`crew run` has to stay up**, and one that you start ends with your chat. So this step is the owner's: ask them to run `crew run` in a terminal and leave it open. If it is up already, a second one says so and ends, and the first finds the new project by itself.
3. Ask whether it should start by itself when they sign in to the machine. If so, run `crew autostart on`. On a Linux machine nobody signs in to, `crew autostart on --at-boot` starts it with the machine.

When something is missing, `crew run` says so in one line and looks again a few minutes later.

## Start the engine

Only with T3 Code.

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
- **Strangers are not believed.** Comments by people without write access are not shown to agents and cannot change what the engine does, and an issue such a person opened or edited last is never a task, also with the `task` label.

**Never switch a private crew project to public.** Its issues, pull requests and comments were written when nobody outside could read them, and pull requests cannot be deleted. To publish a project, create a new repository from its current files and start its board fresh.

## Hand over to the owner

Tell them, in three lines:

- From now on, opening any new chat in this project gives them the manager. They say what they want; the crew does it.
- Questions that need them are all in one thread called "Questions for you", whose last message lists every one still open. "Yes to all" there takes the recommendations that need no more than a yes. Without T3 Code they wait on the board, and any chat they open in the project asks them.
- Nothing else is needed from them. Without T3 Code: only that `crew run` stays up.

If they described what the project should do, you are now its manager: run `crew role manager`, read all of it, and turn what they said into the first tasks. Each is one whole feature that one agent builds, with its tests and docs, not a small step. It is ready as soon as it is filed, unless its brief says what it waits for (`## Before this is ready`), and linked tasks go to one worker as a group (`Together with`), also when they depend on each other or take numbers. When too little can start, the crew looks for dependencies that are not real and groups linked tasks; it does not cut them finer.

## Add a second machine

Only with T3 Code. Workers, reviewers and manager rounds can also run on another machine of the owner's, which takes the load off this one. The engine, the board, merges and after-merge steps stay here, and so do jobs whose brief does not say `Runs on: any machine`.

**Tell the owner first, plainly: that machine will hold the project's code and a key that can write to its repository.** Whoever controls the machine controls both. Go on only when they agree.

On the other machine (through a thread there once it is linked, or by the owner's hand):

1. **Link it.** `t3_environment_links` lists the machines T3 Code here is linked to. If it is not there, `t3_environment_link` asks the owner to link it. Take its `environmentId`.
2. **git, Node 20 or later, and the `gh` command**, and an agent T3 Code can start there.
3. **A limited key.** The owner makes a fine-grained personal access token on GitHub for the project's repositories only, with *Contents*, *Issues*, *Pull requests* and *Commit statuses* to read and write and *Actions* to read. (*Commit statuses* is for reviewers, who set the review status; leave it off where only workers run.) Sign in with it (`gh auth login --with-token`, then `gh auth setup-git`). Never pass the token through a chat, a task or a file in a repository. GitHub has no "Checks" permission for such a token, so crew reads the checks from commit statuses and Actions jobs there. A check by another app cannot be read and counts as unknown, never as passed.
4. **crew**: clone it and do "Once per machine" steps 1 and 2. In that machine's `~/.crew/defaults.json` set `{ "machine": { "cleanupOnStart": true } }`: no engine clears the worktrees there, so each agent is asked to run `crew cleanup` before it begins. For a public repository, copy `private-terms.txt` too, and add the machine's name to it on both machines.
5. **The project**: clone its repository and register the folder in that machine's T3 Code (`t3_project_clone` and `t3_project_create`, both with its `environmentId`). Take the `projectId`. Do not start an engine there: one project has one engine.

On this machine, add it to `machine.hosts` in `~/.crew/defaults.json`:

```json
{
  "machine": {
    "hosts": [
      {
        "name": "<a name for the owner to read>",
        "environmentId": "<from step 1>",
        "crew": "<the path of crew's bin/crew.mjs on that machine>",
        "maxAgents": 4,
        "minFreeGb": 4,
        "until": "2027-06-30",
        "models": { "worker": { "provider": "...", "model": "...", "effort": "high" } },
        "projects": {
          "<owner>/<repository>": { "projectId": "<from step 5>", "roles": ["reviewer"], "maxReviewers": 1 }
        }
      }
    ]
  }
}
```

- `maxAgents` holds there over all projects together; a project's entry may set its own `maxAgents`, `maxWorkers` and `maxReviewers` for that machine. They come on top of the project's own limits, which count only the agents here.
- `minFreeGb`, `until` and `models` may be left out. `minFreeGb` is the memory that must stay free there, in GB (see "How much a machine may carry"). From `until` (midnight UTC) nothing new starts there and what runs finishes. `models` are for the roles whose provider has another name there; a role without one uses the model it has here. A project's entry may have `models` of its own, which go before those of the machine: for a project that needs more or less effort than the others.
- `roles` is any of `worker`, `reviewer` and `round`. A job that may run there (`Runs on: any machine`) is a worker's, and the review of its report a reviewer's.

These settings never go into a repository. A wrong one is refused by name on the next `crew next`. `~/.crew/host-tags.key` appears beside them: it makes the tags that stand for a host on the board, so keep it when you move `~/.crew`.

**Try it with one reviewer**, as in the example, before adding other roles. `crew host` shows the machine, its load once the engine has read it, and why the last agents went there; at the next review `crew next` gives it that `host`. Watch it end in a verdict on the pull request. Then set the roles and limits the owner wants.

**A machine that comes and goes**, such as a laptop, needs nothing more. When it gives no answer for 20 minutes without a break, what its agents had starts again elsewhere, from what they pushed; `"awayAfterMinutes": 30` beside `hosts` sets another time (15 or more). It is used again by itself once it answers. Before the owner closes it or takes it along, `crew host leave <name>` keeps new work off it and says what still runs there, and `crew host back <name>` undoes that. Its crew must be of a version that knows this (`crew version` there), or an agent that wakes up after its work was given away is not refused when it hands in.

To stop using a machine, set `until` to today, wait until `crew host` shows no agents on it, and then take it out of the list. Taken out sooner, its agents can no longer be reached.

## A stand-in machine

For an owner whose usual machine is not always on: a second one, which is, takes the engine over by itself while the first is off, and gives it back when that returns (README, "A stand-in for when the machine is off"). This section is for one with Linux and systemd and without a screen, on which nobody signs in and T3 Code is not installed. The usual machine may have an engine thread or the program.

**Tell the owner first, plainly.** That machine will hold the project's code, a key that can write to its repository and a sign-in of their Claude Code account, and it runs agents that nobody watches and that may do everything its user may. Whoever controls the machine controls all of that. Go on only when they agree, and do nothing on it that they have not agreed to. Steps marked *administrator* and *owner* are theirs, unless they told you to do them.

**On the stand-in machine:**

1. **A user of its own** (*administrator*), with no other work, no `sudo` and no access to what else is there: `sudo adduser --disabled-password crew`. Then `sudo loginctl enable-linger crew`, which has systemd run that user's services with nobody signed in. Everything below is done as that user, never as root: `sudo -iu crew`, and then `export XDG_RUNTIME_DIR=/run/user/$(id -u)`, without which `systemctl --user` finds nothing.
2. **git, Node 20 or later and the `gh` command**, installed for the whole machine (*administrator*), and Claude Code, installed as the user.
3. **Claude Code's sign-in** (*owner*): `claude auth login`. It prints an address to open in a browser on any machine. `claude auth status` says whether it worked.
4. **A GitHub key limited to the projects it serves** (*owner*): a fine-grained personal access token, as in "Add a second machine", for *Only select repositories*, with *Contents*, *Issues* and *Pull requests* to read and write, and *Actions* to read. *Commit statuses* to read and write as well, since this machine runs the engine, which marks reviews and after-merge steps. Sign in with it: `gh auth login --with-token`, then `gh auth setup-git`. The token never goes through a chat, a task or a file in a repository.
   - **Where crew has its own GitHub App for the project**, the stand-in must be able to act as it, or no review status it sets counts. The owner makes a **second private key** on the App's page for this machine alone, so that it can be taken away by itself, and puts it in `~/.crew/app-key.pem` there (`chmod 600`). Tell them what that means: the key reaches every repository the App is installed on, not only the ones served here. Give `defaults.json` the same `machine.app` as on the usual machine, with only the projects this machine serves. *Commit statuses* can then be left off the token.
   - **Or give the stand-in an App of its own**, which keeps its key from reaching any other project. The owner makes a second App ("A GitHub identity of its own") and installs it on only the repositories this machine serves. GitHub takes the review status of a project from one App, so the usual machine must act as that App for these projects too: the owner makes two private keys on its page, one for each machine, and no key of the first App ever comes here. Here `machine.app` names only the second App; on the usual machine it is a list of both ("More than one App"). A project that already has the first App is moved as "Move a project to another App" says.
   - **A key for the workers** (see "A limited key for the workers") goes in this machine's own `defaults.json`, and is worth more here than anywhere: nobody watches these agents.
5. **crew:** clone it and do "Once per machine" step 1. Run `npm config set prefix ~/.local` before it, since this user may not write where npm links commands for everyone. For a public repository copy `private-terms.txt` too, and add this machine's name, its address and its user to it, on both machines. Leave `machine.project` and `machine.hosts` out. Have it run the same version of crew as the usual machine (`crew version`; "Versions of crew" says how).
6. **What it may take**, in `~/.crew/defaults.json`. The machine does other work, so ask the owner for the numbers and start low:

   ```json
   { "machine": { "agentsWith": "claude-code", "maxAgents": 2 }, "models": { "worker": { "provider": "claude", "model": "...", "effort": "high" }, "reviewer": { "provider": "claude", "model": "...", "effort": "high" } } }
   ```

7. **Each project:** clone its repository in a folder of the user's.

**Say which machine is which, the usual one first.** Until that has held the engine once, the stand-in starts nothing, since the usual machine might be running the project without a lock.

1. On the usual machine, in the project's folder: `crew engine --place usual`, then do what `nextForPlace` in its output says. A `crew run` that was up since before crew knew of a second machine has to be started again.
2. On the stand-in, in the project's folder: `crew engine --place stand-in`. Add `--after-merge yes` only when the playbook's after-merge steps can really run there, with the programs and keys they need; otherwise they wait for the usual machine.
3. On the stand-in, last: `crew autostart on --at-boot --memory-gb <n> --cpus <n>`, the most crew and all its agents together may use. It prints `needsAdministrator` while step 1's `enable-linger` has not been done. Then `systemctl --user start crew-run`, or start the machine again.

**Check it:**

1. `crew doctor` in the project's folder on the stand-in: no problems. `crew engine` says on both that the usual machine holds the engine, since when and until when.
2. On the stand-in, `systemctl --user status crew-run` says that it is up, and `~/.crew/run.log` has its start and no failure.
3. End `crew run` on the usual machine, with the owner's leave and while little is under way (with an engine thread: disable its heartbeat, and wait for three of them). At most 18 minutes later the log on the stand-in says `this machine, the stand-in, holds the engine from now on`, and `crew board` says the same. Start `crew run` on the usual machine again: within a few minutes that holds it.

**Later:**

- **Holding a project back** needs `crew pause` on both machines: a pause on one is not seen by the other. So do limits.
- **Stopping `crew run` on the usual machine does not stop the project:** the stand-in goes on. `systemctl --user stop crew-run` stops the stand-in's; its agents go on to their end.
- **Upgrade both.** A stand-in with an older crew may not read what a newer one writes about who holds the engine; it then does nothing and says so in its log.

**To undo all of it:**

1. On the stand-in: `crew engine --place none` in each project's folder, which gives the engine back if it has it. Wait until `crew overview` there shows no agents, or stop them. Then `crew autostart off` and `systemctl --user stop crew-run`.
2. On the usual machine: `crew engine --place only` in each project's folder. Only after step 1: it is refused while the stand-in holds the engine.
3. The owner deletes the token on GitHub, and the App's key that was on this machine if there is one, and ends that sign-in of Claude Code (`claude auth logout` on the machine).
4. *Administrator:* `sudo loginctl disable-linger crew`, then remove the user with its home folder (`sudo deluser --remove-home crew`), once the owner has seen that nothing in it is wanted.

What stays on GitHub is one ref per project, `refs/crew/engine`, that says the project is run by one machine. `gh api -X DELETE repos/<owner>/<repository>/git/refs/crew/engine` removes it, once `crew engine --place only` was run.

## How much a machine may carry

Useful with one machine too. The owner says what each may carry at most, and crew spreads the work by what the machines have left at that moment. For this machine that is under `machine` in `~/.crew/defaults.json`, every key optional; for another one it is in its entry under `machine.hosts`:

```json
{ "machine": { "maxAgents": 8, "maxWorkers": 4, "maxReviewers": 4, "minFreeGb": 6 } }
```

- `maxAgents`, `maxWorkers` and `maxReviewers` hold here over all projects together. With fewer workers than agents, reviews still start while the workers' places are taken. A rework counts as a worker.
- `minFreeGb` is the memory that must stay free, in GB: below it nothing starts. Left out, it is 15% of the machine's memory here (6 GB at most), since the owner works on it, and 8% on another machine (4 GB at most). Little free disk (under 10 GB) or work that stalls (`severe` pressure in T3 Code) counts as full too. `0` turns all of that off for the machine.
- `needGb` is what an agent is expected to take, in GB, while it has just started and does not show in the free memory yet: `{ "worker": 2, "reviewer": 1.5, "round": 0.8 }` unless you set it. Raise it for a project whose checks are heavy.
- `mainFirst: true` prefers this machine when others have as much room. Without it this machine comes last.

An agent goes to the machine with the most memory to spare above its reserve. crew measures this machine itself; the engine reads the others with `t3_environment_read` when there is something to start or agents of the project are at work there, at most once each per tick. A reading holds for five minutes, for every project here. Without one, the numbers alone decide: the hosts in the order they are listed, then this machine.

`crew host` shows each machine in a few lines: its load, what runs there, why the last agents went there, and when another one was last heard. Ask the owner which numbers they want; when unsure, start low and look at `crew host` when it is busy.

## A GitHub identity of its own

Without this, everything crew does on GitHub is done with the owner's `gh` login. All projects then share that login's limits (5,000 requests and 5,000 GraphQL points an hour), and the review status that lets a pull request merge is one that anyone who can write may set, a worker included. A **GitHub App** of the owner's gives crew its own limits per account it is installed on, and makes the review status the App's alone. It is optional; projects without it work as before.

Tell the owner first what they are asked for: about five minutes in the browser, once. **Whoever has the App's private key can do everything the App may do**, so it gets only the permissions below, only on the crew's repositories, and its key stays in one file on this machine. It never goes through a chat, a task or a repository.

**The owner, in the browser:**

1. **Make the App:** GitHub, Settings, Developer settings, GitHub Apps, New GitHub App. Any free name (it shows as the author of the engine's comments) and any homepage address. Turn *Webhook, Active* off. Under *Repository permissions* set exactly these, and nothing under *Organization* or *Account*:

   | Permission | Access | For |
   |---|---|---|
   | Contents | Read and write | merging, and deleting a merged branch |
   | Issues | Read and write | labels, comments, closing tasks |
   | Pull requests | Read and write | comments and merging |
   | Commit statuses | Read and write | `crew/review` and `crew/after-merge` |
   | Checks | Read | the CI checks that must be green |
   | Actions | Read | only when the playbook has an "Opens the line" section: reading the CI workflows it names |
   | Metadata | Read | GitHub sets this one itself |
   | Workflows | Read and write | only when pull requests here change files in `.github/workflows`; GitHub refuses to merge those without it |

   Choose *Only on this account*, unless projects of another account will use it too. The page it then shows has the **App ID**; the App's address ends in its **slug** (`github.com/apps/<slug>`).
2. **Make a private key** on that same page (*Generate a private key*). The browser downloads a `.pem` file. Have the owner move it to `~/.crew/app-key.pem`, so that no copy stays in the downloads folder.
3. **Install it** (*Install App*) on the account, with *Only select repositories* and the crew's repositories picked. The address of the page after that ends in the **installation's number** (`.../installations/<number>`). An App on several accounts has a number for each.

**You, on this machine:** add it to `~/.crew/defaults.json`. A `keyFile` without a folder is looked for in `~/.crew`.

```json
{
  "machine": {
    "app": {
      "slug": "<slug>",
      "id": 123456,
      "keyFile": "app-key.pem",
      "projects": { "<owner>/<repository>": { "installation": 7890123 } }
    }
  }
}
```

A project not listed goes on as before, so projects can move over one at a time. **Move one while nothing of it is in review:** a review started before the change was not recorded by the App, so its verdict does not count and the commit is reviewed again.

1. Add the project to `projects` and run `crew doctor` in it. `app` in its output says what the installation may do; `problems` names what is missing, what is too wide, and a key that does not work. Do not go on before the App's problems are gone, except the one that names `crew protect --app`.
2. Run `crew next`. When it prints a plan, the App can read the board.
3. `crew protect --app`. From now on GitHub merges only what carries a `crew/review` status set by the App. `crew protect --no-app` takes that back; `crew protect` alone leaves it as it is.
4. Any other machine whose agents work on this project (see "Add a second machine") must believe what the App writes, or its workers miss what the engine recorded. Give it the same `app` entry **without `id` and `keyFile`**, and with `{}` for each project. Never copy the key there.

What changes then: the engine's commands and the reading of the board (`crew next`, `claim`, `review-start`, `merge`, `board` and the like) act as the App. What the manager writes for the owner, set-up, and everything a worker or reviewer runs stay with the login. `crew verdict` posts its comment only, and the engine sets the status on its next tick, after checking that the verdict answers a review it started itself and was given by someone with write access.

If the key may have leaked, the owner deletes it on the App's page and makes a new one. Everything signed with the old one stops working within the hour.

### More than one App

One machine can act as a different App for different projects. `machine.app` is then a list, each App with its own `slug`, `id`, `keyFile` and `projects`:

```json
{
  "machine": {
    "app": [
      { "slug": "<first>", "id": 123456, "keyFile": "app-key.pem", "projects": { "<owner>/<repository>": { "installation": 7890123 } } },
      { "slug": "<second>", "id": 234567, "keyFile": "second-key.pem", "projects": { "<owner>/<another>": { "installation": 8901234, "former": ["<first>"] } } }
    ]
  }
}
```

- **A project has one App.** A repository named under two is refused by every command, until it is under one.
- **`former`** lists the slugs of the Apps that recorded on the project before. crew goes on believing what they wrote there, on that project only. It never acts as them there, and a review status they set does not count. Without it, everything a former App recorded stops counting: which agents are at work, how often a task failed, its questions to the owner.
- **Each App has limits of its own**; `crew overview` shows them apart.
- **A crew from before this form refuses the list, for every project on the machine**, not only the one you move. Agents run the version they were started with. So change to a list only once the machine is on a version that knows it and every agent started before that has ended (`crew overview`). The same holds for `crew upgrade --back` to such a version: put the single form back first.

### Move a project to another App

With nothing in review: a review the former App recorded makes no verdict count, so that commit would be reviewed again, and only after `reviewTimeoutMinutes`. A worker may go on: its start is still believed.

1. **The new App:** the owner makes it with the same permissions, installs it on this repository, and puts a key of it on each machine that runs the project's engine, in a file of its own.
2. **Hold the project:** `crew pause` in its folder, on every machine that can run its engine. Wait until `crew board` shows no reviewer at work and no approved pull request still to merge. Pull requests that wait for a reviewer may stay.
3. **Change `defaults.json`, in one save:** take the project out of the first App's `projects`, and put it in the second's with its `installation` there and `"former": ["<first>"]`. Do the same on every machine that names the project, before you go on; one that holds no key leaves out `id`, `keyFile` and `installation`, but not `former`.
4. **`crew doctor` in the project**, on each machine with a key. `app` names the new App. The one problem about it that may be left says that GitHub takes the review status only from the other App.
5. **`crew board`:** it shows the same work as before, read as the new App.
6. **`crew protect --app`**, once, on one of them. GitHub now takes the review status from the new App only. Run `crew doctor` again: that problem is gone.
7. **`crew resume`** on every machine you paused. If the project has the workflow of "Hear it when the crew stands still", print it anew with `crew template watch` and land it: it names the Apps it believes.
8. When something has been reviewed and merged, the owner takes this repository out of the first App's installation. Leave `former` where it is: old records stay on the board.

**To go back**, do the same the other way round: the first App installed on the repository again, the project paused with nothing in review, then the project under the first App with `"former": ["<second>"]`, and `crew protect --app`. Before that last step GitHub merges nothing here, since it still wants the second App's status.

## A limited key for the workers

Without this, workers act on GitHub with the owner's `gh` login, which can do far more than they need: change settings and workflows, and set the review status that lets a pull request merge. With it, a project's workers use a key that can do none of that. It is optional and set up per project; projects without it work as before. The engine, the reviewers and the manager keep the login.

Tell the owner what it does and does not do: a worker that follows its brief no longer uses the login. The login stays on the machine, so this does not stop a program that goes looking for it.

**The owner, in the browser, once per project:** GitHub, Settings, Developer settings, Personal access tokens, Fine-grained tokens, Generate new token.

1. *Resource owner*: the account the repository belongs to. *Repository access*: *Only select repositories*, and pick this one. *Expiration*: a date they will remember; workers stop on it.
2. *Repository permissions*, exactly these, and nothing under *Account permissions*:

   | Permission | Access | For |
   |---|---|---|
   | Contents | Read and write | fetching, and pushing the task's branch |
   | Issues | Read and write | labels, comments, questions for the owner |
   | Pull requests | Read and write | opening and updating the pull request |
   | Metadata | Read | GitHub sets this one itself |

   Leave *Commit statuses*, *Administration* and *Workflows* off: they are what this key is for keeping away. One may be added, *Actions*, **Read**, when the project's checks run in GitHub Actions: without it a worker sent back for a failed check cannot read its log.
3. Save the token, alone on one line, as a plain text file in `~/.crew`, for example `~/.crew/worker-key.txt`. The owner does this themselves, in an editor: the token never goes through a chat, a task or a repository.

**You, on this machine:** name the file in `~/.crew/defaults.json`, beside what is already under `machine`. A path without a folder is looked for in `~/.crew`.

```json
{ "machine": { "workerKeys": { "<owner>/<repository>": "worker-key.txt" } } }
```

**Check it:** run `crew doctor` in the project. `keys.workers.may` lists what the key may do, `problems` names what it lacks and what is too wide, and `notes` what GitHub does not tell. For a key like this one that is always *Workflows*, other repositories and the permissions crew does not ask about: have the owner compare those with the token's page. To find out, crew sends GitHub a few requests that cannot succeed (an issue without a title, say); nothing is made. Then run `crew as-worker git ls-remote origin` in the project folder: it lists the branches when `git` works with the key.

From then on the brief of every new worker tells it to run `crew`, `gh` and `git` as `crew as-worker ...`. A worker already at work goes on with the login.

- **A task that changes a file in `.github/workflows` cannot be handed in with this key:** GitHub refuses the push, and the worker ends as blocked. The manager then has it done another way, or the owner takes the project out of `workerKeys` for that task.
- **On another machine** the key is set in that machine's own `defaults.json`. Where only workers run, the key it is signed in with (see "Add a second machine") can simply be this narrow one.
- **When the key expires or may have leaked,** the owner makes a new one on the same page, puts it in the same file and deletes the old one.

## Hear it when the crew stands still

When the engine's machine is off, or its schedule has died, nothing on that machine can say so. A scheduled workflow on GitHub can: it runs `crew watch` every half hour, and when tasks could start while nothing has moved for an hour, it opens an issue that names the owner, so GitHub notifies them. Once; the issue closes by itself when something moves again. It restarts nothing.

**Add it only when the owner wants it. Tell them first what it uses:**

- On a **public** repository it is free. But GitHub switches a schedule off after sixty days without activity in the repository; it is switched on again on the repository's *Actions* page.
- On a **private** repository each run is billed as one whole minute, so about 1,460 minutes a month. It runs on GitHub's smallest runner: at $0.002 a minute (December 2026) that is about 3 dollars a month, taken first from what the account's plan includes. Once an hour (`cron: '17 * * * *'`) halves that, and the owner hears it up to half an hour later.

**To add it:**

1. In the project folder on the engine's machine, run `crew template watch`. It prints the workflow, filled in for this project: the exact commit of crew it runs, and crew's own GitHub App if the project has one. It uses GitHub's own token for the workflow and no other secret. That token may read the repository and write issues, nothing else.
2. Land it as `.github/workflows/crew-watch.yml` on the default branch, through a task like any other change. With an App of crew's own, that needs the App's *Workflows* permission.
3. Start it once by hand (`gh workflow run crew-watch.yml`) and read its log: it says whether the crew stands still and why, and lists the requests it made.

If the repository belongs to an organisation, there is no one person to notify: write who must hear it in the workflow, `watch --tell <login>` (several with commas). GitHub notifies nobody who has set the repository to *Ignore* under *Watch*, whoever names them, so check that the owner has not (`gh api repos/<owner>/<repository>/subscription` with their login: `ignored` must not be true; "Not Found" is fine). A run that fails is mailed by GitHub to whoever last changed the schedule. The workflow keeps running the commit of crew it names: after an upgrade that changes `crew watch`, print it again. A task that depends on an issue in another private repository is not seen as able to start, since the workflow's token cannot read that repository.

To stop it, delete the file, or run `gh workflow disable crew-watch.yml`.

## Versions of crew

A machine runs one version of crew for all its projects. `crew version` prints it: `inUse` is the version, or null while the machine still runs the folder crew was cloned into as it is.

**Set it up once per machine:**

1. Make the sandbox: `crew new crew-sandbox --description "Where new versions of crew are tried"`. Do not do "Start the engine" for it. An engine there would start agents on the trial's tasks. Do not use a real project: a trial files tasks, opens a pull request and approves it there, and closes them again.
2. Name it in `~/.crew/defaults.json`, beside what is already under `machine`:

   ```json
   { "machine": { "sandbox": "<owner>/crew-sandbox" } }
   ```

3. Run `crew upgrade`.

**When a project here is run by the program** (`crew engine --run-by program`), each trial also starts and stops one real agent on the sandbox. For that T3 Code must be running and have the sandbox's checkout as a project, and a `crew` command must have been run in that checkout once (`crew board`), so that crew knows the folder. Try it before the first project is switched: `crew upgrade --try --agent`, when there is a newer version.

**Moving to a newer version:** `crew upgrade`. It fetches the newest version, tries it on the sandbox and, if everything there worked, moves all projects on this machine to it. It takes a few minutes, so give the command ten. If it fails, nothing has moved, and its message says at which step and why. When the reason is GitHub not answering, run it again; when it is the version, leave the machine where it is and tell the owner.

**Going back:** `crew upgrade --back`, when a version turns out bad after all. It returns to the version before it at once, without a trial, and works also when the version in use does not start. Nothing has to be stopped first: agents at work and an engine in the middle of a tick finish with the version they started with, and the next tick runs the other. The next `crew upgrade` tries the newest version again, so wait with it until a fixed one is out.

**Do not run `git pull` in the folder crew was cloned into.** Upgrading does not need it, and that folder is what hands every command to the version in use: a mistake pulled into it would reach every project untried.

**Only for whoever maintains the repository crew was cloned from:** `crew make-version --sha <commit>` makes a merged commit the next version, and `crew upgrade --try` tries the newest version and does not move to it. Both belong in that repository's after-merge steps. Setting `"autoUpgrade": true` beside `"sandbox"` makes `--try` move this machine too when the trial passes; set it only when the owner asks for that.

**A second machine** (above) has a version of its own. To use `crew upgrade` there, its key must also reach the sandbox's repository. When it does not, move it by hand to the version this machine runs: `git fetch --tags`, then `git switch --detach <version>`, in the folder crew was cloned into there.

## Changing things later

- **Limits and checks** (`maxWorkers`, `checks`, `titlePattern`, ...) are in the project's `.crew/config.json`. Change them through a task, like any other change to the repository.
- **Standing rules** for a project are in its playbook: `crew playbook`. Rules for every project on this machine are in the machine's: `crew playbook --machine`.
- **Having the program run a project** instead of the engine thread: `crew engine --run-by program` in the project folder, then do what `next` in its output says. A program follows no rule written in words, so the rules in the `Engine` sections of the project's playbook and the machine's hold for nothing there. The command prints them and refuses while there are any. For each, find out whether crew or a setting does it already (README, "Configuration"); when neither does, tell the owner, because the switch then loses it. Take what is dealt with out of the section. Only when one has to stay, for another project's engine thread, run the command again with `--rules-dealt-with`. Later, `crew doctor` reports any rule that stands there. Do not write new ones: say what the program must do as a task for crew itself.
- **Waking whoever runs the project**, the engine thread or the program, after a change that should hold at once: `crew wake` in the project folder, then do what `next` in its output says. It is the same for both.
- **Stopping the crew:** without T3 Code, `crew pause` for one project, or end `crew run` for all of them; agents at work go on to their end. With an engine thread, disable its heartbeat (`schedule_task({ scheduledTaskId, enabled: false })`, id from `crew engine`). Workers already running finish; nothing new starts until the engine is woken.
- **Moving to another machine:** the board is on GitHub and moves by itself. Only the engine thread and `~/.crew` are local: install crew there and do "Start the engine", or "Start crew run", again. To have two machines take turns, see "A stand-in machine".
