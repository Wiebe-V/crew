// Loaded before crew in a test that plans from a snapshot: this machine has plenty of memory and disk, or FAKE_FREE_GB of
// memory, whatever the one running the tests has. crew measures its machine, and starts nothing on a full one.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';

os.freemem = () => Number(process.env.FAKE_FREE_GB ?? 32) * 1e9;
os.totalmem = () => 64e9;
fs.statfsSync = () => ({ bavail: 200e9 / 4096, bsize: 4096 });
// On Linux crew also goes by the limit on the group of processes it is in (`shareLeft` in lib/state.mjs), which whatever
// runs the tests may have. Here it is in none.
const read = fs.readFileSync;
fs.readFileSync = (path, ...how) => {
  if (path === '/proc/self/cgroup') throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ENOENT' });
  return read(path, ...how);
};
syncBuiltinESMExports();
