// For the stand-ins, which read and replace one made-up board from many processes. `whenFree` of lib/state.mjs does the
// same, but would load most of crew for every made-up `gh`.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Runs `fn`, and again for a while when Windows refuses it because another process has the file open at that instant. */
export function whenFree(fn) {
  for (const from = Date.now(); ; ) {
    try {
      return fn();
    } catch (e) {
      if (!BUSY.has(e.code) || Date.now() - from > 30_000) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }
}
