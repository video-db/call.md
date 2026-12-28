'use strict';
// Test harness only: Windows' tar.exe for the stand-in zip of npm-cli.js. SIM_TAR=fail|no-program|other-version|stop.
const fs = require('fs');
const path = require('path');

const how = process.env.SIM_TAR;
const [flag, zip] = process.argv.slice(2);
if (process.env.SIM_LOG) fs.appendFileSync(process.env.SIM_LOG, `tar ${process.argv.slice(2).join(' ')} in=${path.basename(process.cwd())} found=${fs.readdirSync('.').length}\n`);
if (flag !== '-xf' || how === 'fail') {
  console.error('tar.exe: Error opening archive: Unrecognized archive format');
  process.exit(1);
}
const files = JSON.parse(fs.readFileSync(zip, 'utf8'));
if (how === 'no-program') delete files['electron.exe'];
if (how === 'other-version') files.version = '1.0.0';
for (const [name, text] of Object.entries(files)) {
  fs.writeFileSync(name, text, { mode: 0o755 });
  if (how === 'stop') {
    process.kill(process.ppid, 'SIGKILL'); // the installer dies in the middle, and this with it
    process.exit(1);
  }
}
