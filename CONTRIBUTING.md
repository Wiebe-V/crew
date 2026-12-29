# Contributing to crew

Thank you for looking. crew is a [Xeek](https://www.xeek.be) project, and this repository is run by crew itself: every change is a task on its board, written by a worker agent and passed by a reviewer agent before it merges. That shapes how outside contributions work.

## Found a bug, or want something?

Open an issue and describe it: what you did, what happened, what you expected. A maintainer reads it and, if it is taken on, turns it into a task for the crew. Issues are the best way to contribute.

## Pull requests

You are welcome to open one, and a maintainer will read it. Two things to know first:

- **crew does not run code from forks.** Its reviewer checks out what it reviews on the maintainer's machine, where agents have full access, and runs it where the task or the project asks for that. So a pull request from outside the repository is never reviewed or merged automatically. A maintainer looks at it by hand, and may ask the crew to redo the change from your description instead of merging your branch.
- **Small and explained beats large.** Say what problem the change solves and how you tried it.

## Working on the code

Plain Node (20 or later), no dependencies, `npm test`. [`AGENTS.md`](AGENTS.md) has the rules the crew's own workers follow; they apply to people too. The part that decides what happens is `lib/plan.mjs`: it is pure, and every rule in it has a test.

## Security

If you find a way to make crew run code it should not, merge something unreviewed, or publish something private, please do not open a public issue. Write to the maintainers through [xeek.be](https://www.xeek.be) instead.
