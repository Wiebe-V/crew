// crew's workflow for T3 Code: one agent, or one message to an agent that has ended its turn. `crew run` puts this file
// in the `workflows` folder of T3 Code's data folder and starts it (lib/agents.mjs); change it in crew, not there.
// `T3`, `Effect` and `Schema` are globals there, and nothing may be imported.
//
// To change it, add a second `workflow('crew-agent', ...)` with the next `version` below this one, and leave this one as
// it is. T3 Code takes no new file that lacks a version some run still goes on under, and a worker's run takes hours.
// Version 1 was the trial's (`trials/`).
const { workflow, agent, title, tags } = T3;

workflow(
  'crew-agent',
  {
    version: 2,
    payload: Schema.Struct({
      // The version crew was written for. T3 Code loads a new file a moment after it is written, and until then refuses
      // the start; crew then tries again. A later version also takes the numbers before it, `Schema.Literals([2, 3])`,
      // for a machine that went back to an older crew.
      made: Schema.Literal(2),
      title: Schema.String,
      brief: Schema.String,
      timeout: Schema.String,
      // A new thread: the project's folder, what its worktree starts from (none: it works in the folder itself), and how.
      project: Schema.optional(Schema.String),
      base: Schema.optional(Schema.String),
      permissions: Schema.optional(Schema.String),
      model: Schema.optional(
        Schema.Struct({
          instanceId: Schema.String,
          model: Schema.String,
          options: Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.String })),
        }),
      ),
      // Or a thread that is there already.
      thread: Schema.optional(Schema.Struct({ threadId: Schema.String })),
    }),
  },
  Effect.fn(function* (p) {
    yield* title(p.title);
    const where = p.thread
      ? { thread: p.thread }
      : {
          project: p.project,
          title: p.title,
          model: p.model,
          runtimeMode: p.permissions,
          ...(p.base ? { workspace: { type: 'worktree', baseRef: p.base, startFromOrigin: true } } : {}),
        };
    // `agent.try` and not `agent`: a failure ends the run and is its result, where `agent` would leave the run paused
    // until a person resumes it.
    return yield* agent.try('agent', { ...where, brief: p.brief, timeout: p.timeout });
  }),
);

workflow(
  'crew-agent',
  {
    version: 3,
    payload: Schema.Struct({
      // This version also reaches agents on a linked machine. It takes 2 as well, for one that went back to an older crew.
      made: Schema.Literals([2, 3]),
      title: Schema.String,
      brief: Schema.String,
      timeout: Schema.String,
      // A new thread: the project's folder, what its worktree starts from (none: it works in the folder itself), and how.
      // `environment` is the id of the linked machine it is on (none: this one), and `project` is then the one there.
      environment: Schema.optional(Schema.String),
      project: Schema.optional(Schema.String),
      base: Schema.optional(Schema.String),
      permissions: Schema.optional(Schema.String),
      model: Schema.optional(
        Schema.Struct({
          instanceId: Schema.String,
          model: Schema.String,
          options: Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.String })),
        }),
      ),
      // Or a thread that is there already.
      thread: Schema.optional(Schema.Struct({ threadId: Schema.String, environment: Schema.optional(Schema.String) })),
    }),
  },
  Effect.fn(function* (p) {
    yield* title(p.title);
    const where = p.thread
      ? { thread: p.thread }
      : {
          environment: p.environment,
          project: p.project,
          title: p.title,
          model: p.model,
          runtimeMode: p.permissions,
          ...(p.base ? { workspace: { type: 'worktree', baseRef: p.base, startFromOrigin: true } } : {}),
        };
    // `agent.try` and not `agent`: a failure ends the run and is its result, where `agent` would leave the run paused
    // until a person resumes it.
    return yield* agent.try('agent', { ...where, brief: p.brief, timeout: p.timeout });
  }),
);

workflow(
  'crew-agent',
  {
    version: 4,
    payload: Schema.Struct({
      // It takes the numbers before it as well, for a machine that went back to an older crew.
      made: Schema.Literals([2, 3, 4]),
      // What this version adds: the name crew started the run under, as its tag. T3 Code shows that name nowhere else, and
      // crew has to find a run by it without starting one. An older crew gives none.
      tag: Schema.optional(Schema.String),
      title: Schema.String,
      brief: Schema.String,
      timeout: Schema.String,
      // A new thread: the project's folder, what its worktree starts from (none: it works in the folder itself), and how.
      // `environment` is the id of the linked machine it is on (none: this one), and `project` is then the one there.
      environment: Schema.optional(Schema.String),
      project: Schema.optional(Schema.String),
      base: Schema.optional(Schema.String),
      permissions: Schema.optional(Schema.String),
      model: Schema.optional(
        Schema.Struct({
          instanceId: Schema.String,
          model: Schema.String,
          options: Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.String })),
        }),
      ),
      // Or a thread that is there already.
      thread: Schema.optional(Schema.Struct({ threadId: Schema.String, environment: Schema.optional(Schema.String) })),
    }),
  },
  Effect.fn(function* (p) {
    // Before anything else, and always: a run without a tag is one that has not begun.
    yield* tags([p.tag ?? 'crew']);
    yield* title(p.title);
    const where = p.thread
      ? { thread: p.thread }
      : {
          environment: p.environment,
          project: p.project,
          title: p.title,
          model: p.model,
          runtimeMode: p.permissions,
          ...(p.base ? { workspace: { type: 'worktree', baseRef: p.base, startFromOrigin: true } } : {}),
        };
    // `agent.try` and not `agent`: a failure ends the run and is its result, where `agent` would leave the run paused
    // until a person resumes it.
    return yield* agent.try('agent', { ...where, brief: p.brief, timeout: p.timeout });
  }),
);

workflow(
  'crew-agent',
  {
    version: 5,
    payload: Schema.Struct({
      // It takes the numbers before it as well, for a machine that went back to an older crew.
      made: Schema.Literals([2, 3, 4, 5]),
      // The name crew started the run under, as its tag. T3 Code shows that name nowhere else, and crew has to find a run
      // by it without starting one. An older crew gives none.
      tag: Schema.optional(Schema.String),
      // What this version adds: more tags, by which crew finds the threads it has to take out of the sidebar.
      tags: Schema.optional(Schema.Array(Schema.String)),
      title: Schema.String,
      brief: Schema.String,
      timeout: Schema.String,
      // A new thread: the project's folder, what its worktree starts from (none: it works in the folder itself), and how.
      // `environment` is the id of the linked machine it is on (none: this one), and `project` is then the one there.
      environment: Schema.optional(Schema.String),
      project: Schema.optional(Schema.String),
      base: Schema.optional(Schema.String),
      permissions: Schema.optional(Schema.String),
      model: Schema.optional(
        Schema.Struct({
          instanceId: Schema.String,
          model: Schema.String,
          options: Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.String })),
        }),
      ),
      // Or a thread that is there already.
      thread: Schema.optional(Schema.Struct({ threadId: Schema.String, environment: Schema.optional(Schema.String) })),
    }),
  },
  Effect.fn(function* (p) {
    // Before anything else, and always: a run without a tag is one that has not begun.
    yield* tags([p.tag ?? 'crew', ...(p.tags ?? [])]);
    yield* title(p.title);
    const where = p.thread
      ? { thread: p.thread }
      : {
          environment: p.environment,
          project: p.project,
          title: p.title,
          model: p.model,
          runtimeMode: p.permissions,
          ...(p.base ? { workspace: { type: 'worktree', baseRef: p.base, startFromOrigin: true } } : {}),
        };
    // `agent.try` and not `agent`: a failure ends the run and is its result, where `agent` would leave the run paused
    // until a person resumes it.
    return yield* agent.try('agent', { ...where, brief: p.brief, timeout: p.timeout });
  }),
);
