'use strict';

// The journal can hold the last readable copy of a transcript. Never pass
// content in arguments, use the general JSON writer or log a storage error.
const fs = require('node:fs');
const path = require('node:path');
const { hash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const P = require('./paths');

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const stage = new RegExp('^\\.delete-([0-9a-f]{64})-(' + uuid + ')-' + uuid + '\\.tmp$');
const validGeneration = new RegExp('^' + uuid + '$');

function check(ok) {
  if (!ok) throw new Error('Unverified deletion checkpoint');
}

function stat(file) {
  return fs.lstatSync(P.userPath(file), { bigint: true, throwIfNoEntry: false });
}

function fingerprint(s) {
  return [s.dev, s.ino, s.birthtimeNs].join(':');
}

// FileStream verifies the DACL through the open handle. Open without
// truncation, reject reparse points and inherited or foreign grants.
const acl = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $p = $env:CHECKPOINT
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $sec = Get-Acl -LiteralPath $p
  if ($env:SECURE -eq 'yes') {
    $sec.SetAccessRuleProtection($true,$false)
    foreach ($a in $sec.Access) { $sec.RemoveAccessRuleAll($a) }
    $sec.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','Allow'))
    Set-Acl -LiteralPath $p -AclObject $sec
  }
  $item = Get-Item -Force -LiteralPath $p
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 2 }
  if ($item.PSIsContainer) { $sec = $item.GetAccessControl() }
  else {
    $f = [IO.File]::Open($p,'Open','ReadWrite','Read')
    $sec = $f.GetAccessControl()
  }
  if ($sec.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me -or !$sec.AreAccessRulesProtected) { exit 2 }
  $rules = $sec.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
  if (!$rules.Count) { exit 2 }
  foreach ($a in $rules) { if ($a.IdentityReference -ne $me -or $a.IsInherited) { exit 2 } }
  if ($env:SECURE -eq 'yes' -and $f) {
    if ($f.Length) { exit 2 }
    [Console]::OpenStandardInput().CopyTo($f)
    $f.Flush($true)
  }
} catch { exit 1 } finally { if ($f) { $f.Dispose() } }
`;

function windows(file, secure, input) {
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(acl, 'utf16le').toString('base64')], {
    windowsHide: true, env: { ...process.env, CHECKPOINT: file, SECURE: secure ? 'yes' : 'no' },
    input, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000,
  });
  check(result.status === 0);
}

function privateStat(s, dir = false) {
  check(dir ? s?.isDirectory() : s?.isFile() && s.nlink === 1n);
  if (process.platform !== 'win32') {
    check(s.uid === BigInt(process.getuid()) && (s.mode & 0o7777n) === (dir ? 0o700n : 0o600n));
  }
}

// Cache only a verified Windows file version. ACL updates change ctime.
const checked = new Map();
function verify(file, dir = false, create = false) {
  const s = stat(file);
  privateStat(s, dir);
  if (process.platform === 'win32') {
    const key = fingerprint(s) + ':' + s.ctimeNs;
    if (create || checked.get(file) !== key) {
      windows(file, create);
      const installed = stat(file);
      check(fingerprint(installed) === fingerprint(s));
      if (checked.size > 128) checked.clear();
      checked.set(file, fingerprint(installed) + ':' + installed.ctimeNs);
    }
  }
  return s;
}

function read(file) {
  if (!stat(file)) return null;
  verify(path.dirname(file), true);
  const before = verify(file);
  const entry = JSON.parse(fs.readFileSync(P.userPath(file), 'utf8'));
  check(fingerprint(verify(file)) === fingerprint(before));
  check(P.isMeetingId(entry.id) && path.basename(file) === hash('sha256', entry.id) + '.json' &&
    validGeneration.test(entry.generation) && ['prepared', 'restoring', 'page', 'media', 'local', 'cleanup'].includes(entry.phase));
  return entry;
}

function current(file, entry) {
  const saved = read(file);
  check(saved && saved.generation === entry.generation && saved.serial === entry.serial);
  return saved;
}

// Keep the verifier and the writer together so a failed check cannot
// fall through to a different platform's write path.
function writeStage(tmp, data, platform = process.platform, secure = windows) {
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let original;
  try {
    original = fs.fstatSync(fd, { bigint: true });
    privateStat(original);
    if (platform !== 'win32') {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    }
  } finally {
    fs.closeSync(fd);
  }
  check(fingerprint(stat(tmp)) === fingerprint(original));
  if (platform === 'win32') secure(tmp, true, data);
  return original;
}

function save(file, entry, patch) {
  const dir = path.dirname(file);
  const created = fs.mkdirSync(P.userPath(dir), { recursive: true, mode: 0o700 });
  verify(dir, true, !!created);
  const next = { ...entry, ...patch, serial: (entry.serial || 0) + 1 };
  const tmp = path.join(dir, '.delete-' + path.basename(file, '.json') + '-' + entry.generation + '-' + randomUUID() + '.tmp');
  const data = Buffer.from(JSON.stringify(next));
  const original = module.exports.writeStage(tmp, data);
  if (entry.serial) current(file, entry);
  else check(!stat(file));
  check(fingerprint(verify(tmp)) === fingerprint(original));
  fs.renameSync(tmp, file);
  // Publication commits the intent. A failed readback must stop work,
  // but cannot turn an installed confirmation into a rejection.
  Object.assign(entry, next);
  check(fingerprint(verify(file)) === fingerprint(original));
}

// A first-write orphan has no authority. Only the private stage itself
// may be reclaimed. Never promote its contents or consume a newer intent.
function sweep(file, entry) {
  const dir = path.dirname(file);
  if (!stat(dir)) return;
  verify(dir, true);
  const list = () => fs.readdirSync(dir).filter(name => {
    const match = stage.exec(name);
    return match && match[1] + '.json' === path.basename(file) && (!entry || match[2] === entry.generation);
  });
  for (const name of list()) {
    const tmp = path.join(dir, name);
    if (entry) current(file, entry);
    else check(!stat(file));
    verify(tmp);
    fs.unlinkSync(tmp);
  }
  check(!list().length);
}

module.exports = { check, stat, fingerprint, read, current, save, sweep, stage, writeStage };
