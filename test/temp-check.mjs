// Run a suite in its own temporary directory. Unlike comparing snapshots of
// the system folder this cannot count or remove another concurrent run's files.
// From recorder: npm test
// From the root: node test/temp-check.mjs --test test/*.test.mjs
//               node test/temp-check.mjs test/app-check.mjs
//               node test/temp-check.mjs test/app-window-check.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-suite-'));
try {
  const run = spawnSync(process.execPath, process.argv.slice(2), {
    env: { ...process.env, CALL_MD_ANALYTICS: '0', TMPDIR: root, TEMP: root, TMP: root },
    stdio: 'inherit',
  });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
  const left = fs.readdirSync(root).filter((name) => /^call-?md-/.test(name));
  assert.deepEqual(left, [], 'temporary folders left by the suite');
  console.log('PASS  no temporary Call.md folders left by the suite');
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
