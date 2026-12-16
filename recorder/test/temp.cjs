'use strict';

// One private tree per test process. This also catches temporary folders made
// indirectly by the recorder and its children, including test-only fallbacks.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const paths = require('../lib/paths');
if (process.argv[1] === '-' && !paths.isTestRun()) {
  throw new Error('Run stdin fixtures with a Node test flag such as --test-name-pattern.');
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-'));
process.once('exit', () => {
  // Run after test hooks have stopped any apps using these files. An explicit
  // process.exit on a failed walkthrough still runs synchronous exit handlers.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
// Electron walkthroughs load the SDK fakes inside an app already using the parent's temp tree.
if (process.type !== 'browser') process.env.TMPDIR = process.env.TEMP = process.env.TMP = root;

function assertFixturePaths() {
  paths.assertTempDir(paths.meetingsRoot());
  paths.assertTempDir(paths.resolveDataDir());
  if (paths.isTestRun() || process.env.CALL_MD_STANDALONE_DATA) paths.assertTempDir(paths.standaloneDataDir());
}

// This module also sets up the scratch directory for standalone UI walkthroughs.
if (paths.isTestRun()) assertFixturePaths();
module.exports = { assertFixturePaths };
