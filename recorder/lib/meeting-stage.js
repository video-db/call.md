'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fingerprint, stat, fail } = require('./meeting-lock');

// On Windows create the staging parent with a protected, inheritable DACL
// before making any payload. No meeting data is passed to the helper.
const ACL = String.raw`
$ErrorActionPreference = 'Stop'
$dir = $env:CALL_MD_STAGE
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
if (![IO.Directory]::Exists($dir)) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($me)
  $acl.SetAccessRuleProtection($true,$false)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl',$inherit,'None','Allow')
  $acl.AddAccessRule($rule)
  [void][IO.Directory]::CreateDirectory($dir,$acl)
}
$acl = [IO.Directory]::GetAccessControl($dir)
$rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me -or
    $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $me -or $rules[0].AccessControlType -ne 'Allow' -or
    $rules[0].InheritanceFlags -ne $inherit -or $rules[0].PropagationFlags -ne 'None') { exit 1 }
`;

const verified = new Map();
function stageRoot(root) {
  if (process.platform !== 'win32') return root;
  const dir = path.join(root, '.callmd-writes');
  const old = stat(dir) && fingerprint(dir);
  if (old && verified.get(dir) === old) return dir;
  const system = process.env.SystemRoot;
  execFileSync(path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', ACL], {
      windowsHide: true, timeout: 5000, stdio: 'ignore', env: { SystemRoot: system, CALL_MD_STAGE: dir },
    });
  const current = fingerprint(dir);
  if (old && current !== old) fail();
  verified.set(dir, current);
  return dir;
}
module.exports = { stageRoot };
