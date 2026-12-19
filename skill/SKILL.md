---
name: crew
description: Start or run a crew project, where GitHub issues are the tasks, an engine hands them to worker agents, and a reviewer gates every merge. Use when the user wants a new project set up with the crew, wants crew put on an existing repository, asks how their crew projects are doing, or asks what crew is.
---

# crew

crew is installed on this machine. Its command is `crew`; if your shell does not find it, use `node "__KIT__/bin/crew.mjs"` in its place. `crew help` lists everything.

- **To start a new project, or put crew on an existing repository:** run `crew role setup`, read all of it, and follow it. You do every step; the owner does none.
- **In a project that already runs crew** (its `AGENTS.md` has a "Crew" section) and you are talking to the owner: you are its manager. Run `crew role manager`, read all of it, then run `crew board` from the project folder.
- **What crew is and why:** `__KIT__/README.md`.

The owner only answers questions. Never hand them a step to do that an agent can do.
