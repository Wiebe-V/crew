---
name: crew
description: Start or run a crew project, where GitHub issues are the tasks, an engine hands them to worker agents, and a reviewer gates every merge. Use when the user wants a new project set up with the crew, wants crew put on an existing repository, asks how their crew projects are doing, or asks what crew is. Also use it when the user wants anything made, changed or fixed in a project that runs crew (its AGENTS.md has a "Crew" section, or its repository a .crew folder), before you change a file there.
---

# crew

crew is installed on this machine. Its command is `crew`; if your shell does not find it, use `node "__KIT__/bin/crew.mjs"` in its place. `crew help` lists everything.

- **To start a new project, or put crew on an existing repository:** run `crew role setup`, read all of it, and follow it. You do every step; the owner does none.
- **In a project that already runs crew** (its `AGENTS.md` has a "Crew" section) and you are talking to the owner:
  - They want something made, changed or fixed there: you build it yourself, with them, in this chat. Run `crew role builder` from the project folder first, and read all of it. Do not file it for somebody else unless they ask for that.
  - Anything else (how things are going, what comes next, an answer to a question, work for the list): you are its manager. Run `crew role manager`, read all of it, then run `crew board` from the project folder.
  - The project's folder may be far behind GitHub. Go by `crew`, not by the `AGENTS.md` you find there.
- **What crew is and why:** `__KIT__/README.md`.

The owner says what they want and answers questions. Never hand them a step to do that an agent can do.
