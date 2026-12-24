'use strict';

/**
 * Windows only: whether a capture program from this install still runs, one an earlier Call.md left behind included.
 * Its file cannot be replaced while it runs, and setup would refuse the update (build/windows/close.ps1 looks for the
 * same process). Only the program at this exact path and of this person counts: never Record.md's, the plugin's or
 * another person's. An owner Windows does not name counts as this person, as in setup.
 */

const path = require('node:path');
const { execFile } = require('node:child_process');

const LOOK_MS = 10_000;
// The path arrives in the environment, never inside the script.
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '$left = @(Get-Process -Name capture -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:CALL_MD_CAPTURE })',
  "foreach ($p in $left) { $c = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $p.Id); if ($c) { $sid = (Invoke-CimMethod -InputObject $c -MethodName GetOwnerSid).Sid; if (!$sid -or $sid -eq $me) { 'left'; exit 0 } } }",
  "'none'",
].join('; ');

/** False when none runs, true when one does. Throws when that cannot be told within ms. */
function captureLeft(program, { ms = LOOK_MS, systemRoot = process.env.SystemRoot || 'C:\\Windows', exec = execFile } = {}) {
  return new Promise((resolve, reject) => {
    exec(
      path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', SCRIPT],
      { timeout: ms, windowsHide: true, env: { ...process.env, CALL_MD_CAPTURE: program } },
      (error, stdout) => {
        const said = String(stdout || '').trim();
        if (error || !['left', 'none'].includes(said)) reject(error || new Error('no answer about the capture program'));
        else resolve(said === 'left');
      },
    );
  });
}

module.exports = { captureLeft, SCRIPT };
