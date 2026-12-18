'use strict';

const { execFile } = require('node:child_process');

// Use the same system Python as Linux updates and the desktop's X11 libraries.
// A delayed request from a pager would override a newer choice even between two
// external apps. Compare X idle time with the age of the original open action
// (Node hrtime and Python monotonic both use CLOCK_MONOTONIC on Linux).
const activate = String.raw`
import ctypes as c
import sys, time

class Idle(c.Structure):
    _fields_ = [('window', c.c_ulong), ('state', c.c_int), ('kind', c.c_int),
                ('since', c.c_ulong), ('idle', c.c_ulong), ('mask', c.c_ulong)]

class Message(c.Structure):
    _fields_ = [('type', c.c_int), ('serial', c.c_ulong), ('send', c.c_int),
                ('display', c.c_void_p), ('window', c.c_ulong), ('atom', c.c_ulong),
                ('format', c.c_int), ('data', c.c_long * 5)]

class Property(c.Structure):
    _fields_ = Message._fields_[:6] + [('time', c.c_ulong), ('state', c.c_int)]

class Event(c.Union):
    _fields_ = [('client', Message), ('property', Property), ('pad', c.c_long * 24)]

x = c.CDLL('libX11.so.6')
saver = c.CDLL('libXss.so.1')
x.XOpenDisplay.restype = c.c_void_p
x.XDefaultRootWindow.restype = x.XInternAtom.restype = x.XCreateSimpleWindow.restype = c.c_ulong
d = c.c_void_p(x.XOpenDisplay(None))
if not d:
    sys.exit(1)
root = c.c_ulong(x.XDefaultRootWindow(d))
# Read server time from a PropertyNotify on a private, never mapped window.
# Closing this connection also destroys the window.
probe = c.c_ulong(x.XCreateSimpleWindow(d, root, 0, 0, 1, 1, 0, 0, 0))
x.XSelectInput(d, probe, 1 << 22)  # PropertyChangeMask
x.XChangeProperty(d, probe, 39, 31, 8, 0, b'', 0)  # WM_NAME, STRING
stamp = Event()
x.XWindowEvent(d, probe, 1 << 22, c.byref(stamp))
event = Event()
event.client.type = 33  # ClientMessage
event.client.window = int(sys.argv[1])
event.client.atom = x.XInternAtom(d, b'_NET_ACTIVE_WINDOW', 0)
event.client.format = 32
event.client.data[0] = 2  # pager, for an explicit foreground open
event.client.data[1] = stamp.property.time
idle = Idle()
if saver.XScreenSaverQueryInfo(d, root, c.byref(idle)):
    age = time.monotonic_ns() - int(sys.argv[2])
    # Leave a millisecond for the server clock's rounding.
    if 0 <= age < (idle.idle - 1) * 1000000:
        x.XSendEvent(d, root, 0, (1 << 20) | (1 << 19), c.byref(event))
x.XCloseDisplay(d)
`;

// Only the main process supplies the target. If the check is unavailable,
// a newly painted window stays inactive. Explicit reveals can focus directly.
function requestActivation(win, started, run = execFile) {
  const xid = win.getNativeWindowHandle().readUInt32LE(0);
  if (!xid) return;
  return run('/usr/bin/python3', ['-I', '-S', '-c', activate, String(xid), String(started)],
    { timeout: 500 }, () => {});
}

module.exports = { requestActivation };
