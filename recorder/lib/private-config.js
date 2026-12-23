'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');

// Create with a protected DACL before any bytes are written. The helper
// receives only a filename and operation, never the contents of the config.
const ACL = String.raw`
$ErrorActionPreference = 'Stop'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$file = $env:CALL_MD_PRIVATE_FILE
if ($env:CALL_MD_PRIVATE_CREATE -eq '1') {
  $acl = [Security.AccessControl.FileSecurity]::new()
  $acl.SetOwner($me)
  $acl.SetAccessRuleProtection($true, $false)
  $rights = [Security.AccessControl.FileSystemRights]::FullControl
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me, $rights, 'Allow'))
  $stream = [IO.FileStream]::new($file, [IO.FileMode]::CreateNew, $rights, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $acl)
  $stream.Dispose()
}
$actual = [IO.File]::GetAccessControl($file)
$rules = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
if (!$actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me -or
    $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $me -or $rules[0].AccessControlType -ne 'Allow') { exit 1 }
`;

function windowsPrivate(file, create) {
  const root = process.env.SystemRoot;
  execFileSync(path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', ACL], {
      env: { SystemRoot: root, CALL_MD_PRIVATE_FILE: file, CALL_MD_PRIVATE_CREATE: create ? '1' : '0' },
      windowsHide: true, timeout: 5000, stdio: 'ignore',
    });
}

function privateReplace(file, text, check, { platform = process.platform, acl = windowsPrivate, onPublish } = {}) {
  const tmp = path.join(path.dirname(file), '.config.toml.' + randomUUID() + '.tmp');
  const windows = platform === 'win32';
  function verify(st) {
    if (!st.isFile() || st.nlink !== 1 || (!windows && (st.uid !== process.getuid() || (st.mode & 0o777) !== 0o600))) {
      throw new Error('unsafe permissions');
    }
  }
  let fd, created = false;
  try {
    if (windows) acl(tmp, true);
    fd = fs.openSync(tmp, windows ? 'r+' : 'wx', 0o600);
    created = true;
    const initial = fs.fstatSync(fd);
    verify(initial);
    fs.writeFileSync(fd, text);
    fs.closeSync(fd);
    fd = undefined;
    const sameFile = (name) => {
      const st = fs.lstatSync(name);
      verify(st);
      if (initial.dev !== st.dev || initial.ino !== st.ino) throw new Error('file changed');
    };
    sameFile(tmp);
    check();
    fs.renameSync(tmp, file);
    created = false;
    // A final identity or ACL check can still fail after publication.
    onPublish?.(initial);
    sameFile(file);
    if (windows) acl(file, false);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created) fs.unlinkSync(tmp);
  }
}

module.exports = { privateReplace };
