'use strict';

const path = require('node:path');
const child = require('node:child_process');

// FileStream verifies the DACL through the open handle. Open without
// truncation, reject reparse points and inherited or foreign grants.
const acl = String.raw`
$ErrorActionPreference = 'Stop'
function Check-ItemAcl($p) {
  $f = $null
  try {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $item = Get-Item -Force -LiteralPath $p
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 2 }
    if ($item.PSIsContainer) { $sec = $item.GetAccessControl() }
    else {
      $rights = [Security.AccessControl.FileSystemRights]::ReadPermissions
      if ($env:SECURE -eq 'yes') {
        $rights = $rights -bor [Security.AccessControl.FileSystemRights]::ChangePermissions -bor [Security.AccessControl.FileSystemRights]::Write
      }
      $rights = $rights -bor [Security.AccessControl.FileSystemRights]::Read
      $f = [IO.FileStream]::new($p,[IO.FileMode]::Open,$rights,[IO.FileShare]::None,4096,[IO.FileOptions]::None)
      $sec = $f.GetAccessControl()
    }
    if ($sec.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me) { exit 2 }
    if ($env:SECURE -eq 'yes') {
      if ($item.PSIsContainer) {
        if ($item.GetFileSystemInfos().Length) { exit 2 }
      } elseif ($f.Length) { exit 2 }
      $sec.SetAccessRuleProtection($true,$false)
      foreach ($a in $sec.Access) { $sec.RemoveAccessRuleAll($a) }
      $sec.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','Allow'))
      if ($item.PSIsContainer) {
        $item.SetAccessControl($sec)
        $sec = $item.GetAccessControl()
      } else {
        $f.SetAccessControl($sec)
        $sec = $f.GetAccessControl()
      }
    }
    if ($sec.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me -or !$sec.AreAccessRulesProtected) { exit 2 }
    $rules = $sec.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
    if (!$rules.Count) { exit 2 }
    foreach ($a in $rules) { if ($a.IdentityReference -ne $me -or $a.IsInherited) { exit 2 } }
    if ($env:WRITE_STAGE -eq 'yes' -and $f) {
      if ($f.Length) { exit 2 }
      [Console]::OpenStandardInput().CopyTo($f)
      $f.Flush($true)
    }
  } finally { if ($f) { $f.Dispose() } }
}
try {
  if ($env:CHECK_PARENT -eq 'yes') { Check-ItemAcl ([IO.Path]::GetDirectoryName($env:CHECKPOINT)) }
  Check-ItemAcl $env:CHECKPOINT
} catch {
  $e = $_.Exception.GetBaseException()
  if ($e -is [UnauthorizedAccessException] -or ($e.HResult -band 65535) -in 5,32,33,170) { exit 3 }
  exit 1
}
`;

const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(acl, 'utf16le').toString('base64')];

function busy() {
  return Object.assign(new Error('Deletion checkpoint busy'), { code: 'EBUSY' });
}

function options(file, end, secure, input, parent) {
  const timeout = Math.floor(end - performance.now());
  if (timeout <= 0) throw busy();
  return {
    windowsHide: true, timeout, killSignal: 'SIGKILL',
    env: { ...process.env, CHECKPOINT: file, SECURE: secure ? 'yes' : 'no',
      WRITE_STAGE: input ? 'yes' : 'no', CHECK_PARENT: parent ? 'yes' : 'no' },
  };
}

function shell() {
  return path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function validate(status, error) {
  if (status === 3 || error?.killed || ['EBUSY', 'EACCES', 'EPERM', 'ETIMEDOUT'].includes(error?.code)) throw busy();
  if (status !== 0 || error) throw new Error('Unverified deletion checkpoint');
}

// Check the directory and journal in one asynchronous invocation. A
// deadline applies to the whole admission, including subsequent retries.
function probe(file, end) {
  const opts = options(file, end, false, false, true);
  return new Promise((resolve, reject) => {
    let timer;
    const proc = child.execFile(shell(), args, opts, error => {
      clearTimeout(timer);
      try { validate(error?.code ?? 0, error); resolve(); }
      catch (failure) { reject(failure); }
    });
    // Do not wait for the child's exit event to release the probe guard.
    timer = setTimeout(() => {
      reject(busy());
      if (!proc.killed) proc.kill('SIGKILL');
    }, Math.max(0, end - performance.now()));
  });
}

// Local commits are synchronous so verification, writing and replacement
// cannot interleave with another generation.
function run(file, secure, input, end = performance.now() + 500) {
  const result = child.spawnSync(shell(), args, {
    ...options(file, end, secure, input, false), input, stdio: ['pipe', 'ignore', 'ignore'],
  });
  validate(result.status, result.error);
}

module.exports = { enabled: () => process.platform === 'win32', run, probe, busy };
