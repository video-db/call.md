'use strict';

// Run with the recorder's Electron on an interactive Windows desktop. Check the
// actual target of a click, without moving the pointer or sending a mouse press.
const { app, BrowserWindow } = require('electron');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: wait } = require('node:timers/promises');
const windows = require('../recorder/windows');

app.disableHardwareAcceleration();

async function check(win) {
  // Keep the Electron message loop running while Windows queries the window.
  const hwnd = win.getNativeWindowHandle().readUInt32LE();
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Hit {
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(long point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, int flags);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
  struct Rect { public int left, top, right, bottom; }
  public static void Check(IntPtr root) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    int style = GetWindowLong(root, -20);
    if ((style & 0x80020) != 0x80000)
      throw new Exception("Expected WS_EX_LAYERED without WS_EX_TRANSPARENT, got " + style.ToString("X"));
    Rect r;
    if (!GetWindowRect(root, out r)) throw new Exception("Window missing");
    long y = (long)((r.top + r.bottom) / 2) << 32;
    int dx = (r.right - r.left) / 4;
    IntPtr control = WindowFromPoint(y | (uint)(r.left + dx));
    IntPtr gap = WindowFromPoint(y | (uint)(r.right - dx));
    if (GetAncestor(control, 2) != root || GetAncestor(gap, 2) == root)
      throw new Exception("Expected only the painted half to take clicks");
    // WM_MOUSEACTIVATE for HTCLIENT + WM_LBUTTONDOWN must deliver without activation.
    if (SendMessage(control, 0x21, root, new IntPtr(0x02010001)).ToInt32() != 3)
      throw new Exception("Expected MA_NOACTIVATE at the painted point");
  }
}
'@
    [Hit]::Check([IntPtr]${hwnd})
  `;
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 10000 });
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 200, height: 100, show: false, focusable: false, frame: false, transparent: true,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, resizable: false,
    webPreferences: windows.floatingPreferences(),
  });
  win.setContentProtection(true);
  windows.widgetHit(win, false);
  await win.loadURL('data:text/html,<style>body{margin:0;background:linear-gradient(to right,orange 50%,transparent 50%)}</style>');
  for (let i = 0; i < 2; i++) {
    win.showInactive();
    await wait(400);
    await check(win);
    win.hide();
    await wait(300);
  }
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
