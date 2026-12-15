'use strict';

// Run with the recorder's Electron on an interactive Windows desktop. Check the
// actual native targets. Only inject clicks on a dedicated QA desktop.
const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: wait } = require('node:timers/promises');
const windows = require('../recorder/windows');

app.disableHardwareAcceleration();

const click = process.env.CALL_MD_TEST_NATIVE_CLICKS === '1';

async function check(win, editor) {
  // Keep the Electron message loop running while Windows queries the window.
  const hwnd = win.getNativeWindowHandle().readUInt32LE();
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Hit {
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(int flags, int x, int y, int data, int extra);
  struct Point { public int x, y; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(long point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, int flags);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
  struct Rect { public int left, top, right, bottom; }
  static void Click(long point, IntPtr expected) {
    if (!SetCursorPos((int)point, (int)(point >> 32))) throw new Exception("Cursor unavailable");
    System.Threading.Thread.Sleep(60);
    if (GetAncestor(WindowFromPoint(point), 2) != expected) throw new Exception("Target changed");
    mouse_event(2, 0, 0, 0, 0);
    mouse_event(4, 0, 0, 0, 0);
    System.Threading.Thread.Sleep(100);
  }
  public static void Check(IntPtr root, IntPtr editor, bool click) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    Rect r;
    if (!GetWindowRect(root, out r)) throw new Exception("Window missing");
    long y = (long)((r.top + r.bottom) / 2) << 32;
    int dx = (r.right - r.left) / 4;
    long painted = y | (uint)(r.left + dx), margin = y | (uint)(r.right - dx);
    IntPtr control = WindowFromPoint(painted);
    IntPtr gap = WindowFromPoint(margin);
    if (GetAncestor(control, 2) != root || GetAncestor(gap, 2) != editor)
      throw new Exception("Expected only the painted half to take clicks");
    // WM_MOUSEACTIVATE for HTCLIENT + WM_LBUTTONDOWN must deliver without activation.
    if (SendMessage(control, 0x21, root, new IntPtr(0x02010001)).ToInt32() != 3)
      throw new Exception("Expected MA_NOACTIVATE at the painted point");
    Point saved;
    if (click && GetCursorPos(out saved)) {
      try { Click(painted, root); Click(margin, editor); }
      finally { SetCursorPos(saved.x, saved.y); }
    }
  }
}
'@
    [Hit]::Check([IntPtr]${hwnd}, [IntPtr]${editor.getNativeWindowHandle().readUInt32LE()}, $${click})
  `;
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 10000 });
}

app.whenReady().then(async () => {
  assert.ok(windows.shapeWidget(), 'The bar must report its shape on Windows');
  const editor = new BrowserWindow({ width: 320, height: 200, frame: false, show: false });
  await editor.loadURL('data:text/html,<textarea autofocus></textarea>');
  editor.show();
  const win = new BrowserWindow({
    width: 200, height: 100, show: false, focusable: false, frame: false, transparent: true,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, resizable: false,
    webPreferences: windows.floatingPreferences(),
  });
  win.setContentProtection(true);
  windows.widgetHit(win, false);
  await win.loadURL('data:text/html,<style>body{margin:0;background:linear-gradient(to right,orange 50%,transparent 50%)}</style>');
  const presses = [0, 0];
  for (const [index, target] of [win, editor].entries()) {
    target.webContents.on('before-mouse-event', (_, event) => {
      if (event.type === 'mouseDown') presses[index]++;
    });
  }
  win.setShape(windows.widgetRects([{ x: 0, y: 0, width: 100, height: 100 }], win.getContentBounds()));
  for (let i = 0; i < 2; i++) {
    win.showInactive();
    await wait(400);
    await check(win, editor);
    if (click) assert.deepEqual(presses, [i + 1, i + 1]);
    win.hide();
    await wait(300);
  }
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
