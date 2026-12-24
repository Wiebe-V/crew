// The loop of `crew run` (`stayUp` in lib/stay.mjs) on a clock of its own, for tests. Not a test itself.
import { stayUp } from '../lib/stay.mjs';

const MINUTE = 60_000;

/**
 * Runs it for `minutes` from `from`. `round(repo, i)` is done in the i-th round there is, and gives what that says besides the
 * version: `takes`, how many minutes it takes (Infinity: it hangs), `every`, after how many the next is due, and `failed`,
 * why it failed. `events` are `[minutes, what]`, done when it is that late. Returns what each round looked at and when it began, in minutes, and the lines of the log.
 */
export async function rounds({ from, minutes, projects, round, wake, ask, events = [] }) {
  let clock = from;
  const passed = () => (clock - from) / MINUTE;
  const left = [...events];
  const underWay = [];
  const looks = [];
  const lines = [];
  await stayUp({
    projects,
    wake,
    ...(ask ? { ask } : {}),
    round: async (repo) => {
      const began = clock;
      looks.push([repo, passed()]);
      const { takes = 0, every = 30, failed = null, ...said } = (await round(repo, looks.length - 1, passed())) ?? {};
      if (takes) await new Promise((end) => underWay.push({ at: clock + takes * MINUTE, end }));
      return { said: failed ? null : { again: began + (Number.isFinite(takes) ? takes : 0) * MINUTE + every * MINUTE, version: 'v0.0.1', ...said }, failed };
    },
    log: (who, text) => lines.push(`${who}: ${text}`),
    print: () => {},
    now: () => clock,
    pause: async (ms) => {
      clock += ms;
      while (left.length && passed() >= left[0][0]) left[0][1](left.shift()[0]);
      // Once it is over, also those that hang end, or the loop would wait for them.
      for (const r of underWay) if (r.at <= clock || passed() >= minutes) r.end();
      await new Promise((resolve) => setImmediate(resolve));
    },
    ended: () => passed() >= minutes,
  });
  return { looks, lines };
}
