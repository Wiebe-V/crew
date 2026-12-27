## Goal

What exists when this is done, and why it matters. Two or three sentences. One task is one whole feature that one agent builds, with its tests and docs, up to about 4,000 changed lines.

## Context

Where in the code this lives (paths), how it works today, and anything the owner said about it. Name the decisions that apply by issue number. The worker has not seen the conversation this came from.

## Scope

- What to build or change.

## Out of scope

- What not to touch, so a reviewer can hold the change against this task.

## Before this is ready

<!-- For a draft only. With text here, the task is filed as a draft; without, it is ready for a worker as soon as it is filed. Say what it waits for before a worker can start it (a decision still to be made, a brief still to be finished), so a later manager round can tell whether it can move. Waiting for another task or for the owner's answer needs no draft: name it under "Depends on". -->

## Acceptance criteria

- [ ] A statement a reviewer can check by running something.
- [ ] Each one maps to a test, a command, or a result that can be looked at, and the worker can meet it alone: no approval by a person, paid run, deploy or other task's result.

---
<!-- One step tests a change, and the reviewer reads. When this one needs another review, add a line of its own below: "Review: run" for a reviewer who runs the checks (a mistake is costly and the tests elsewhere do not cover it), or "Review: read" for one who only reads, in a project whose reviewers run them. -->
<!-- Linked tasks that one worker should do in one pull request: name the others in the first one, on a line of its own below, "Together with" and a colon before their numbers. They may depend on each other; the group starts once everything outside it that any of them depends on is done. What they ask for under "Takes" (a migration number, say) is handed out once for the whole pull request. -->
<!-- Work nobody waits for, a change to the code: add a line of its own below, "Idle: yes". It starts only while nothing else can, and is stopped when something else needs its place. -->
Depends on: none
Area:
