'use strict';

// One private tree per test process. This also catches temporary folders made
// indirectly by the recorder and its children, including test-only fallbacks.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-'));
process.once('exit', () => {
  // Run after test hooks have stopped any apps using these files. An explicit
  // process.exit on a failed walkthrough still runs synchronous exit handlers.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
process.env.TMPDIR = process.env.TEMP = process.env.TMP = root;
