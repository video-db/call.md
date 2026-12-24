'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

// Only the intentional replacement of a verified earlier journal may
// overwrite anything. File and directory publication both require exclusion.
const windows = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -Namespace CallMd -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)]
public static extern bool MoveFileExW(string from, string to, uint flags);
'@
if (![CallMd.Native]::MoveFileExW($env:MOVE_SOURCE, $env:MOVE_TARGET, 0)) {
  exit [Runtime.InteropServices.Marshal]::GetLastWin32Error()
}
`;
const winArgs = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windows, 'utf16le').toString('base64')];
const macArgs = ['--disable-gems', '-rfiddle', '-e',
  'f=Fiddle::Function.new(Fiddle::Handle::DEFAULT["renamex_np"],[Fiddle::TYPE_VOIDP,Fiddle::TYPE_VOIDP,Fiddle::TYPE_INT],Fiddle::TYPE_INT); exit(f.call(ARGV[0],ARGV[1],4)==0 ? 0 : Fiddle.last_error)'];
const linuxArgs = ['-I', '-S', '-c',
  'import os,sys,ctypes as c; f=c.CDLL(None,use_errno=True).renameat2; sys.exit(0 if f(-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),1)==0 else c.get_errno())'];

function exclusive(from, to, end = performance.now() + 500) {
  const win = process.platform === 'win32', mac = process.platform === 'darwin';
  const timeout = Math.floor(end - performance.now());
  if (timeout < 1) throw Object.assign(new Error('Move unavailable'), { code: 'EBUSY' });
  const result = win
    ? spawnSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), winArgs,
      { windowsHide: true, timeout, killSignal: 'SIGKILL', stdio: 'ignore', env: { ...process.env, MOVE_SOURCE: from, MOVE_TARGET: to } })
    : spawnSync(mac ? '/usr/bin/ruby' : '/usr/bin/python3', [...(mac ? macArgs : linuxArgs), from, to],
      { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout, killSignal: 'SIGKILL' });
  if (result.status !== 0 || result.error) {
    const busy = result.error?.code === 'ETIMEDOUT' || (win ? [5, 32, 33, 170] : [1, 13, 16]).includes(result.status);
    throw Object.assign(new Error('Move unavailable'), { code: busy ? 'EBUSY' : 'unknown' });
  }
}

module.exports = { exclusive };
