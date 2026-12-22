// Loaded before crew in a test that plans from a snapshot: this machine has plenty of memory and disk, or FAKE_FREE_GB of
// memory, whatever the one running the tests has. crew measures its machine, and starts nothing on a full one.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';

os.freemem = () => Number(process.env.FAKE_FREE_GB ?? 32) * 1e9;
os.totalmem = () => 64e9;
fs.statfsSync = () => ({ bavail: 200e9 / 4096, bsize: 4096 });
syncBuiltinESMExports();
