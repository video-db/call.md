// The plugin opens the recorder through macOS (open -a), so it runs on its own and no test ends it.
// After a test file: stop the copies that run from this run's temporary folders, and nothing else.
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { after } from 'node:test';

// Test files run side by side, so each stops only the copies under its own folders (pattern: an
// extended regex for the part of the path after the temporary folder).
export function stopTestRecordersAfterAll(pattern) {
  if (process.platform !== 'darwin') return;
  after(() => {
    const tmp = fs.realpathSync(os.tmpdir()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    spawnSync('pkill', ['-f', `${tmp}/${pattern}`], { stdio: 'ignore' });
  });
}
