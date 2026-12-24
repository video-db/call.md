'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { profileId } = require('./paths');

function fail(code = 'EBUSY') {
  throw Object.assign(new Error('Meeting unavailable'), { code });
}

function stat(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function stamp(s) {
  if (!s?.ino) fail();
  return [s.dev, s.ino, s.birthtimeNs].join('-');
}

function fingerprint(dir) {
  const s = stat(dir);
  if (!s) fail('ENOENT');
  if (!s.isDirectory()) fail();
  return stamp(s);
}

// proc_bsdinfo is 136 bytes on both supported macOS architectures. Only
// return the PID and kernel start time. A display date loses microseconds.
const MAC_BIRTH = `
ObjC.import('Foundation');
ObjC.bindFunction('proc_pidinfo', ['int', ['int', 'int', 'int', 'void *', 'int']]);
function run(args) {
  const data = $.NSMutableData.dataWithLength(136);
  if ($.proc_pidinfo(Number(args[0]), 3, 0, data.mutableBytes, 136) !== 136) throw Error();
  return ObjC.unwrap(data.base64EncodedStringWithOptions(0));
}`;
function query(file, args) {
  return execFileSync(file, args, { windowsHide: true, timeout: 3000, encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }).trim();
}
function powershell(script) {
  return query(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; " + script]);
}

function birth(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) fail();
  if (process.platform === 'linux') {
    const line = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    return line.slice(line.lastIndexOf(')') + 2).split(' ')[19];
  }
  if (process.platform === 'darwin') {
    const data = Buffer.from(query('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_BIRTH, String(pid)]), 'base64');
    if (data.length !== 136 || data.readUInt32LE(12) !== pid) fail();
    return String(data.readBigUInt64LE(120) * 1000000n + data.readBigUInt64LE(128));
  }
  if (process.platform === 'win32') {
    return powershell('$p=[Diagnostics.Process]::GetProcessById(' + pid + '); $null=$p.Handle; $p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()');
  }
  fail();
}
let own;
function identity() {
  if (!own) {
    const boot = process.platform === 'linux' ? fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() :
      process.platform === 'darwin' ? query('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']) :
      powershell('(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToFileTimeUtc().ToString()');
    const start = birth(process.pid);
    if (!boot || !/^[1-9]\d*$/.test(start)) fail();
    own = [profileId(os.hostname()).slice(0, 24), profileId(boot).slice(0, 24), process.pid, start].join('.');
  }
  return own;
}
function token() { return identity() + '.' + randomUUID(); }

// A slow birth lookup runs before acquisition. Under a gate, defer a live
// foreign PID until we can check it outside. Only cache definitive deaths.
const dead = new Set();
const checking = new Set();
function abandoned(holder, probe = birth, fast = false) {
  if (!/^[a-f0-9]{24}\.[a-f0-9]{24}\.[1-9]\d{0,9}\.[1-9]\d{0,20}\.[a-f0-9-]{36}$/.test(holder)) return false;
  const [host, boot, id, start] = holder.split('.');
  const [local, session] = identity().split('.');
  if (host !== local || Number(id) > 0x7fffffff) return false;
  if (boot !== session || dead.has(holder)) return true;
  try { process.kill(Number(id), 0); }
  catch (error) { return error.code === 'ESRCH'; }
  if (Number(id) === process.pid && probe === birth) return start !== own.split('.')[3];
  if (fast) {
    if (checking.has(holder)) return false;
    checking.add(holder);
    setImmediate(() => {
      checking.delete(holder);
      if (abandoned(holder)) dead.add(holder);
    }).unref();
    return false;
  }
  try {
    const actual = probe(Number(id));
    return /^[1-9]\d*$/.test(actual) && actual !== start;
  } catch { return false; }
}

const pending = new Set();
function clean(record) {
  const { dir, child, fingerprint: expected } = record;
  try {
    if (!stat(dir) || fingerprint(dir) !== expected) return true;
    if (child) {
      try { fs.unlinkSync(path.join(dir, child)); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    // A published successor always has a different child and is nonempty.
    if (fingerprint(dir) === expected) fs.rmdirSync(dir);
    return true;
  } catch { return false; }
}

function finish(record, delay = 20) {
  pending.add(record);
  if (clean(record)) return pending.delete(record);
  setTimeout(() => {
    if (pending.has(record)) finish(record, Math.min(5000, delay * 2));
  }, delay).unref();
}

function prepare(dir) {
  identity();
  for (const old of pending) if (old.dir === dir && clean(old)) pending.delete(old);
  if (!stat(dir)) return;
  const expected = fingerprint(dir);
  const files = fs.readdirSync(dir);
  if (files.length > 1 || (files.length && !abandoned(files[0]))) fail();
  if (!clean({ dir, child: files[0], fingerprint: expected })) fail();
}

function acquire(dir) {
  const child = token();
  const temp = dir + '.' + randomUUID();
  fs.mkdirSync(temp, { mode: 0o700 });
  const record = { dir: temp, child, fingerprint: fingerprint(temp) };
  try {
    fs.writeFileSync(path.join(temp, child), '', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, dir);
    record.dir = dir;
    return () => finish(record);
  } catch {
    finish(record);
    fail();
  }
}

module.exports = { stat, stamp, fingerprint, fail, token, abandoned, prepare, acquire };
