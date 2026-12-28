'use strict';

/**
 * What only the system can say: this computer's boot, when a process started, and whether the
 * Windows staging folder is private. Each answer is asked for in another process and never waited
 * for on the main thread. The same question asked twice is asked once.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const LOOKUP_MS = 3000;
const FOLDER_MS = 5000;

const sharedAsks = new Map();
function once(key, run) {
  if (!sharedAsks.has(key)) sharedAsks.set(key, run().catch(() => null).finally(() => sharedAsks.delete(key)));
  return sharedAsks.get(key);
}

function ask(file, args, { timeout = LOOKUP_MS, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout, killSignal: 'SIGKILL', encoding: 'utf8', ...(env && { env }) },
      (error, out) => error ? reject(error) : resolve(String(out).trim()));
  });
}

function powershell(script, options) {
  return ask(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; " + script], options);
}

/** Linux keeps this in memory, so it is read directly. Elsewhere null: it has to be asked for. */
function bootNow() {
  if (process.platform !== 'linux') return null;
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { return null; }
}

/** Windows has no value for one boot: its boot time moves with the clock. */
async function boot() {
  if (process.platform === 'darwin') return once('boot', () => ask('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']));
  return bootNow();
}

const usable = value => /^[1-9]\d{0,20}$/.test(value) ? value : null;

function birthNow(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const line = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    return usable(line.slice(line.lastIndexOf(')') + 2).split(' ')[19]);
  } catch { return null; }
}

/**
 * The Mac's ps prints a start time as "Thu Dec 24 13:57:48 2026". In seconds since 1970, or null when it says
 * anything else. A process number used again within that second looks like the same process: then a lock only waits.
 */
function startOf(text) {
  const [, day, month, date, time, year] = /^(\w{3}) (\w{3}) +(\d{1,2}) ([\d:]{8}) (\d{4})$/.exec(text) || [];
  const said = `${day}, ${date?.padStart(2, '0')} ${month} ${year} ${time} GMT`, at = Date.parse(said);
  return Number.isFinite(at) && new Date(at).toUTCString() === said ? usable(String(at / 1000)) : null;
}

/** When a process started, in the system's own units, or null. */
async function birth(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
  if (process.platform === 'darwin') {
    return once('birth ' + pid, async () => startOf(await ask('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C', TZ: 'UTC' } })));
  }
  if (process.platform === 'win32') {
    return once('birth ' + pid, async () => usable(await powershell('$p=[Diagnostics.Process]::GetProcessById(' + pid +
      '); $null=$p.Handle; $p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()')));
  }
  return birthNow(pid);
}

module.exports = { ask, boot, bootNow, birth, birthNow, once, powershell, FOLDER_MS };
