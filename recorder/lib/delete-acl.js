'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

// FileStream verifies the DACL through the open handle. Open without
// truncation, reject reparse points and inherited or foreign grants.
const acl = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $p = $env:CHECKPOINT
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
} catch { exit 1 } finally { if ($f) { $f.Dispose() } }
`;

function run(file, secure, input) {
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(acl, 'utf16le').toString('base64')], {
    windowsHide: true, env: { ...process.env, CHECKPOINT: file, SECURE: secure ? 'yes' : 'no', WRITE_STAGE: input ? 'yes' : 'no' },
    input, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000,
  });
  if (result.status !== 0) throw new Error('Unverified deletion checkpoint');
}

module.exports = { enabled: () => process.platform === 'win32', run };
