// For a stand-in that takes a call and does not answer: some seconds, or until the file FAKE_HANGS_UNTIL is there, so that a
// test decides when it ends and leaves no process behind.
import { existsSync } from 'node:fs';

export async function hang() {
  const file = process.env.FAKE_HANGS_UNTIL;
  for (const from = Date.now(); Date.now() - from < (file ? 600_000 : 5000) && !(file && existsSync(file)); ) await new Promise((resolve) => setTimeout(resolve, 100));
}
