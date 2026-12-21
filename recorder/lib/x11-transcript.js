'use strict';

const { execFile } = require('node:child_process');

// Mutter can put an inactive window behind the caller and announce it as
// waiting for attention. Map as a utility for that first decision only, then
// restore the ordinary window and request one restack, never activation.
const reveal = String.raw`
import ctypes as c
import sys, time

class Attributes(c.Structure):
    _fields_ = [('geometry', c.c_int * 6), ('visual', c.c_void_p), ('root', c.c_ulong),
                ('gravity_and_backing', c.c_int * 4), ('planes', c.c_ulong), ('pixel', c.c_ulong),
                ('save_under', c.c_int), ('colormap', c.c_ulong), ('installed', c.c_int),
                ('map_state', c.c_int), ('masks', c.c_long * 3), ('override', c.c_int),
                ('screen', c.c_void_p)]

class Idle(c.Structure):
    _fields_ = [('window', c.c_ulong), ('state', c.c_int), ('kind', c.c_int),
                ('since', c.c_ulong), ('idle', c.c_ulong), ('mask', c.c_ulong)]

class Message(c.Structure):
    _fields_ = [('type', c.c_int), ('serial', c.c_ulong), ('send', c.c_int),
                ('display', c.c_void_p), ('window', c.c_ulong), ('atom', c.c_ulong),
                ('format', c.c_int), ('data', c.c_long * 5)]

x = c.CDLL('libX11.so.6')
x.XOpenDisplay.restype = c.c_void_p
x.XDefaultRootWindow.restype = x.XInternAtom.restype = c.c_ulong
d = c.c_void_p(x.XOpenDisplay(None))
if not d:
    sys.exit(1)
root = c.c_ulong(x.XDefaultRootWindow(d))
window = int(sys.argv[1])

def atom(name):
    return x.XInternAtom(d, name, 0)

def send(message, *args):
    event = (c.c_long * 24)()
    msg = Message.from_buffer(event)
    msg.type, msg.window, msg.atom, msg.format = 33, window, message, 32
    msg.data[:len(args)] = args
    x.XSendEvent(d, root, 0, (1 << 20) | (1 << 19), c.byref(event))

# Electron can report first paint before the WM maps the window.
attrs = Attributes()
limit = time.monotonic() + 1.0
while time.monotonic() < limit:
    if x.XGetWindowAttributes(d, window, c.byref(attrs)) and attrs.map_state == 2:  # IsViewable
        break
    time.sleep(0.005)

normal = c.c_ulong(atom(b'_NET_WM_WINDOW_TYPE_NORMAL'))
x.XChangeProperty(d, window, atom(b'_NET_WM_WINDOW_TYPE'), 4, 32, 0, c.byref(normal), 1)
send(atom(b'_NET_WM_STATE'), 0, atom(b'_NET_WM_STATE_DEMANDS_ATTENTION'), 0, 1)
x.XSync(d, 0)

# CLOCK_MONOTONIC matches process.hrtime on Linux. If another input
# arrived after the click, or the server cannot confirm, leave order alone.
if sys.argv[2] == 'cancelled':
    x.XCloseDisplay(d)
    sys.exit(0)
saver = c.CDLL('libXss.so.1')
idle = Idle()
restack = atom(b'_NET_RESTACK_WINDOW')
if (x.XGetWindowAttributes(d, window, c.byref(attrs)) and attrs.map_state == 2
        and saver.XScreenSaverQueryInfo(d, root, c.byref(idle))):
    age = time.monotonic_ns() - int(sys.argv[2])
    # The originating release itself resets idle. Both X event time and
    # X idle truncate to milliseconds. Include that same release, but never
    # add the renderer, IPC or mapping latency to the comparison.
    if idle.idle and 0 <= age < (idle.idle + 2) * 1000000:
        send(restack, 2, 0, 0)  # Above, no sibling
x.XCloseDisplay(d)
`;

/** done: after the restack ran (the window is where the desktop put it), for what must go back over it. */
function revealTranscript(win, started, onFailure, run = execFile, done = () => {}) {
  try {
    const xid = win.getNativeWindowHandle().readUInt32LE(0);
    if (!xid) return onFailure();
    run('/usr/bin/python3', ['-I', '-S', '-c', reveal, String(xid), started === null ? 'cancelled' : String(started)],
      { timeout: 1500 }, error => { if (error) onFailure(); else done(); });
  } catch {
    onFailure();
  }
}

module.exports = { revealTranscript };
