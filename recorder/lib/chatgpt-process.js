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

// A package name or protocol handler alone can identify a Codex installation.
// Keep the process handle from identity verification through confirmed exit.
const WINDOWS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = ConvertFrom-Json $env:CALL_MD_OPERATION
$want = $request.target
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$roots = @(Get-AppxPackage | Where-Object { $_.Name -in @('OpenAI.Codex','OpenAI.ChatGPT-Desktop') } |
  ForEach-Object { if ($_.InstallLocation) { [IO.Path]::GetFullPath($_.InstallLocation).TrimEnd('\') + '\' } })
function IsChatGPT($file) {
  $full = [IO.Path]::GetFullPath($file)
  if ($full -ne $file -or !(Test-Path -LiteralPath $full -PathType Leaf)) { return $false }
  $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($full)
  if ($info.ProductName -ne 'ChatGPT') { return $false }
  foreach ($root in $roots) {
    if ($full.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}
$found = $null
$running = $false
foreach ($name in @('ChatGPT','Codex')) {
  foreach ($proc in [Diagnostics.Process]::GetProcessesByName($name)) {
    if ($proc.SessionId -ne $session) { continue }
    $file = $proc.MainModule.FileName
    if (!(IsChatGPT $file)) {
      if ($name -eq 'ChatGPT') { throw 'unverified' }
      continue
    }
    $running = $true
    if ($proc.MainWindowHandle -eq [IntPtr]::Zero) { continue }
    if ($found) { throw 'ambiguous' }
    $found = $proc
    $item = @{ product='ChatGPT'; file=$file; pid=$proc.Id; started=$proc.StartTime.ToUniversalTime().Ticks.ToString() }
  }
}
if ($request.action -eq 'inspect') {
  if ($found) { ConvertTo-Json -Compress $item }
  elseif ($running) { throw 'no window' } else { 'null' }
} elseif ($request.action -eq 'verify') {
  $old = [Diagnostics.Process]::GetProcesses() | Where-Object { $_.Id -eq $want.pid }
  ConvertTo-Json (!$running -and !$old -and (IsChatGPT $want.file))
} elseif ($request.action -eq 'close' -and $found -and $want.product -eq $item.product -and
    $want.file -eq $item.file -and $want.pid -eq $item.pid -and $want.started -eq $item.started) {
  $remaining = $request.deadline - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if ($remaining -le 0 -or !$found.CloseMainWindow()) { 'false' }
  else { ConvertTo-Json ($found.WaitForExit([int]$remaining) -and $found.HasExited) }
} else { 'false' }
`;

function processControl({ platform = process.platform, execute = execFile, systemRoot = process.env.SystemRoot } = {}) {
  function run(action, target, deadline, signal) {
    return new Promise((resolve, reject) => {
      const mac = platform === 'darwin';
      if (!mac && platform !== 'win32') return reject(new Error('unsupported'));
      const program = mac ? '/usr/bin/osascript' : path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const args = mac ? ['-l', 'JavaScript', '-e', MAC] : ['-NoProfile', '-NonInteractive', '-Command', WINDOWS];
      const env = { CALL_MD_OPERATION: JSON.stringify({ action, target, deadline }) };
      if (!mac) Object.assign(env, { SystemRoot: systemRoot, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA });
      execute(program, args, { windowsHide: true, env, signal, timeout: deadline ? Math.max(1, deadline - Date.now()) : 5000 }, (error, out) => {
        try {
          if (!error && !signal?.aborted) return resolve(JSON.parse(out));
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
