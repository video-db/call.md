'use strict';
// Preloaded by acp.test.js: says on stdout how a program would be started, and starts one that does nothing instead.
const childProcess = require('child_process');
const { spawn } = childProcess;
childProcess.spawn = (file, args) => {
  process.stdout.write(`${JSON.stringify({ file, args, leftover: process.env.CALL_MD_CODEX_ARGS ?? null })}\n`);
  return spawn(process.execPath, ['-e', ''], { stdio: 'pipe' });
};
