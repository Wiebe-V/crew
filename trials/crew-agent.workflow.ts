// A T3 Code workflow (#121), not a part of crew: one agent, started by a program that holds no key. T3 Code loads it
// from the `workflows` folder of its data folder, once workflows are on (Settings, Labs). `T3`, `Effect` and `Schema`
// are globals there; nothing may be imported from T3 Code or Effect. What it taught is in `trials/without-a-key.md`.
//
//   t3 workflow start crew-agent --key <what this agent is for> --input '<payload as JSON>'
const { workflow, agent, title } = T3;

const Thread = Schema.Struct({ threadId: Schema.String, environment: Schema.optional(Schema.String) });

workflow(
  'crew-agent',
  {
    version: 1,
    payload: Schema.Struct({
      title: Schema.String,
      brief: Schema.String,
      timeout: Schema.String,
      // A new thread: all of these but `environment`, which is the id of a linked machine.
      project: Schema.optional(Schema.String),
      environment: Schema.optional(Schema.String),
      base: Schema.optional(Schema.String),
      permissions: Schema.optional(Schema.String),
      model: Schema.optional(
        Schema.Struct({
          instanceId: Schema.String,
          model: Schema.String,
          options: Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.String })),
        }),
      ),
      // How long its thread may be idle while the agent waits to be woken. It then has to hand in its result.
      quiet: Schema.optional(Schema.String),
      // Or a message to a thread that is already there.
      thread: Schema.optional(Thread),
    }),
  },
  Effect.fn(function* (p) {
    yield* title(p.title);
    const where = p.thread
      ? { thread: p.thread }
      : {
          project: p.project,
          environment: p.environment,
          title: p.title,
          model: p.model,
          runtimeMode: p.permissions,
          workspace: { type: 'worktree', baseRef: p.base, startFromOrigin: true },
        };
    // Without `returns` the step is over when the first turn is, also when the agent only waits for a command it left
    // running; what it does once woken can then no longer be stopped.
    const waits = p.quiet ? { quiet: p.quiet, returns: Schema.Struct({ result: Schema.String }) } : {};
    // `agent.try` and not `agent`: a failure ends the run and is its result, where `agent` would leave the run paused
    // until a person resumes it. What to do about a failed agent is for the program.
    return yield* agent.try('agent', { ...where, ...waits, brief: p.brief, timeout: p.timeout });
  }),
);
