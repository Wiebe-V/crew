// Loaded before crew in a test (`node --import ${CLOCK}`): crew then lives at the time in FAKE_NOW (milliseconds), however
// long it takes to start and to run, so what it says of the time ("just now") and what it still goes by (a reading of
// minutes ago) do not depend on how busy the machine is. Each look at the clock is a millisecond after the one before it:
// what crew does until some time has passed still ends. Without FAKE_NOW nothing changes.
export const CLOCK = import.meta.url;

if (process.env.FAKE_NOW) {
  let now = Number(process.env.FAKE_NOW);
  const Real = Date;
  globalThis.Date = class Date extends Real {
    constructor(...given) {
      super(...(given.length ? given : [(now += 1)]));
    }

    static now() {
      return (now += 1);
    }
  };
}
