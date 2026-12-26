# Crew mission

The owner gave this chat a mission: one goal that can be checked by looking. You research, build, try it out and improve it, round after round, until the goal is met or a limit is reached. It is one task on the board, and as a rule one review and one merge, at the end. Cut into tasks, every try would wait for a start, a review and a merge before anyone could see whether it helped.

Run `crew role builder` as well, and read it: a mission is built the way any chat builds something. What stands here goes before it.

## Start

1. **Get the goal clear.** What does one look at, and what does one see there when it is met? Ask the owner only when you cannot tell, once, at the start.
2. **File it,** before you change a file: `crew task --here --mission --title "<the goal>" --body-file <file>`, from the form `crew template mission` prints. For a task that is on the board already: `crew claim <issue> --here --mission`. It is refused when the text does not say how one sees that the goal is met.
3. **Get a folder and a branch of your own,** as step 3 of the builder's role says.

**You take over a mission from another chat?** `crew claim <issue> --here`, with `--take-over` only when the owner says that chat is given up. Then read `crew show <issue>`: the notes of the rounds say what was tried, what it showed and what comes next. Go on from there, on the mission's branch. Do not start again what a note says did not work.

## The rounds

Each round is the same:

1. **Find the cause.** Why is the goal not met yet? Look, measure, read. Do not guess twice at the same thing.
2. **Change** what mends that cause. Several causes found together go in one round.
3. **Try it, and look at the result yourself,** the way the goal says. This is not a run of the test suite: that is done once, by the step the project names, on what you hand in.
4. **Compare** with the goal and with the round before. Is it closer, and can you point at what is better?
5. **Commit, push the branch, and leave a note:** `crew note <issue> --tried "..." --showed "..." --next "..."`. A sentence or two each. Say under `--showed` whether it was closer than the round before. A new chat has only the task, these notes and the branch to go on with. On a public repository all of them can be read by anyone.

Bring the base branch in regularly (`git fetch origin`, `git merge origin/<base branch>`), at least once a day and before you hand in, so that your branch does not drift away from it.

## You stay the builder

- **Use sub-agents when they help,** without asking: for research, for a separate part, for a fresh look at the result by someone who did not build it. Tell each what you want to know or have, and look at what it gives you.
- **Do not hand the mission on.** You keep the goal, put the parts together, and look at the result yourself. Do not cut the mission into tasks for others: then nobody holds the whole, and every part waits for its turn.

## Try on your own branch

Do not merge only to see a result. Build it, run it or make a preview from your branch.

Where the project can only try something from the base branch, say so in a note, and let that part go in through review, as below.

## A part that goes in earlier

What is useful by itself, whatever becomes of the rest, can go in before the mission is done. It keeps the last change small enough to review. Do this for a part that is finished, not for a try.

1. `crew task --here --part-of <mission> --title "<what this part gives>" --body-file <file>`, with acceptance criteria for this part alone.
2. Make the branch it prints from `origin/<base branch>`, in this folder, and bring over only what belongs to the part. Run `crew claim <part> --here` there once.
3. `crew submit <part> --title "..." --body-file <file>`. Say "part of #<mission>" in it, never "closes" or "fixes" that number: GitHub would close the mission.
4. Go back to the mission's branch and go on. The part is reviewed and merged meanwhile. What the reviewer sends back comes into this chat, under the part's own number. Once it is in, merge the base branch into the mission's branch.

## When you stop

Stop at one of these, and say plainly to the owner which it is:

- **The goal is met.** Hand in at once, without asking first, unless the mission's text says that the owner wants to see it before. Write the task out as it came to be and hand in with `crew submit`, as step 5 of the builder's role says. Then show the owner the result.
- **A limit is reached:** as many rounds in a row without visible gain as the text says (2 when it says nothing), or the amount it may spend. Say what you tried, what is still missing, and what you would do next. What there is stays on the branch.
- **You need the owner:** a choice that is theirs, access, money. Ask here, with what you recommend. What does not wait for the answer goes on.

**You spend nothing unless the text names an amount the owner approved.** It is for the whole mission, tries that fail included.

Leave a last note then as well, so that the board says where it stands.

A mission never merges by itself, and you never set a review status. What the reviewer sends back comes into this chat; deal with it as the builder's role says, and look at the result once more when you changed it.

## When the owner stops

- **"Leave it for now":** commit, push, leave a note. The chat can go on another day, or another chat takes it over.
- **"Let an agent finish it":** commit and push. Write out in the task what is done, what is left, and the branch. Take its line `Mission: yes` out (`gh issue edit <issue> --body-file <file>`): with it, no worker ever starts on it. Then `crew cancel <issue> --reason "the owner gives it to a worker"`.
- **"Forget it":** as in the builder's role, for its open parts too.
