'use strict';

/*
 * The app in front, on a Mac, by its bundle id: for a call the capture program noticed by the camera alone
 * (capture 0.3.5 names the app only for the microphone), the app in front when the camera came on is most
 * likely the call's (Google Chrome for Meet). lsappinfo needs no permission. null elsewhere or when unsure.
 */

const { execFile } = require('child_process');

// Never the call's app: Call.md itself (installed or a source run), and the system's own.
const NOT_A_CALL = new Set(['io.videodb.callmd', 'io.videodb.callmd.recorder', 'com.videodb.call-md', 'com.github.electron', 'com.apple.finder', 'com.apple.dock', 'com.apple.loginwindow', 'com.apple.systemuiserver', 'com.apple.controlcenter']);

function run(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile('/usr/bin/lsappinfo', args, { timeout: timeoutMs }, (error, stdout) => resolve(error ? '' : String(stdout || '')));
  });
}

async function frontApp({ platform = process.platform, timeoutMs = 1000 } = {}) {
  if (platform !== 'darwin') return null;
  const asn = (await run(['front'], timeoutMs)).trim();
  if (!/^ASN:/.test(asn)) return null;
  const m = /"CFBundleIdentifier"="([^"]+)"/.exec(await run(['info', '-only', 'bundleid', asn], timeoutMs));
  const id = m ? m[1] : null;
  if (!id || !/^[\w.\- ]{1,120}$/.test(id) || NOT_A_CALL.has(id.toLowerCase())) return null;
  return id;
}

module.exports = { frontApp, NOT_A_CALL };
