'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');

// The macOS app may share its bundle identifier with Codex. Check the
// actual product and canonical bundle as well, using AppKit only.
const MAC = String.raw`
ObjC.import('AppKit');
function run() {
  const get = name => ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey(name));
  const request = JSON.parse(get('CALL_MD_OPERATION'));
  const want = request.target;
  function product(file) {
    const bundle = $.NSBundle.bundleWithPath(file);
    if (bundle.isNil()) return false;
    const id = ObjC.unwrap(bundle.bundleIdentifier);
    const name = key => ObjC.unwrap(bundle.objectForInfoDictionaryKey(key));
    return (id === 'com.openai.chat' || id === 'com.openai.codex') &&
      (name('CFBundleDisplayName') || name('CFBundleName')) === 'ChatGPT' &&
      ObjC.unwrap(bundle.bundleURL.URLByResolvingSymlinksInPath.path) === file &&
      file.endsWith('/ChatGPT.app');
  }
  function inspect() {
    const list = $.NSWorkspace.sharedWorkspace.runningApplications;
    let found = null;
    for (let i = 0; i < list.count; i++) {
      const app = list.objectAtIndex(i);
      const id = ObjC.unwrap(app.bundleIdentifier);
      if (id !== 'com.openai.chat' && id !== 'com.openai.codex') continue;
      if (ObjC.unwrap(app.localizedName) === 'Codex') continue;
      const file = ObjC.unwrap(app.bundleURL.URLByResolvingSymlinksInPath.path);
      if (found || !product(file) || ObjC.unwrap(app.localizedName) !== 'ChatGPT') throw Error('ambiguous');
      found = { app, identity: { product: 'ChatGPT', file, pid: app.processIdentifier, started: app.launchDate.timeIntervalSince1970 } };
    }
    return found;
  }
  const found = inspect();
  if (request.action === 'inspect') return JSON.stringify(found && found.identity);
  if (request.action === 'verify') {
    const old = $.NSRunningApplication.runningApplicationWithProcessIdentifier(want.pid);
    return JSON.stringify(!found && old.isNil() && product(want.file));
  }
  if (request.action !== 'close' || !found || ['product', 'file', 'pid', 'started'].some(k => found.identity[k] !== want[k]) ||
      Date.now() >= request.deadline || !found.app.terminate) return 'false';
  while (Date.now() < request.deadline) {
    if (found.app.isTerminated) return 'true';
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
  }
  return 'false';
}
`;

// Neither Windows package has a verified ChatGPT identity. Only a complete
// scan with no candidate in this session can establish that the app is absent.
const WINDOWS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
if ($null -eq $session) { throw 'unverified' }
foreach ($name in @('ChatGPT','Codex')) {
  foreach ($proc in [Diagnostics.Process]::GetProcessesByName($name)) {
    $candidate = $proc.SessionId
    if ($null -eq $candidate -or $candidate -eq $session) { throw 'unverified' }
  }
}
'null'
`;

function processControl({ platform = process.platform, execute = execFile, systemRoot = process.env.SystemRoot } = {}) {
  function run(action, target, deadline, signal) {
    return new Promise((resolve, reject) => {
      const mac = platform === 'darwin';
      if (!mac && platform !== 'win32') return reject(new Error('unsupported'));
      if (!mac && action !== 'inspect') return resolve(false);
      const program = mac ? '/usr/bin/osascript' : path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const args = mac ? ['-l', 'JavaScript', '-e', MAC] : ['-NoProfile', '-NonInteractive', '-Command', WINDOWS];
      const env = { CALL_MD_OPERATION: JSON.stringify({ action, target, deadline }) };
      if (!mac) Object.assign(env, { SystemRoot: systemRoot, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA });
      execute(program, args, { windowsHide: true, env, signal, timeout: deadline ? Math.max(1, deadline - Date.now()) : 5000 }, (error, out) => {
        try {
          if (!error && !signal?.aborted) {
            if (mac) return resolve(JSON.parse(out));
            if (typeof out === 'string' && out.trim() === 'null') return resolve(null);
          }
        } catch {
          // An unavailable process list is not an empty one.
        }
        reject(new Error('unverified'));
      });
    });
  }
  return {
    inspect: (signal) => run('inspect', undefined, undefined, signal),
    closeAndWait: async (target, deadline, signal) => (await run('close', target, deadline, signal)) === true,
    canReopen: async (target, signal) => (await run('verify', target, undefined, signal)) === true,
  };
}

module.exports = { processControl };
