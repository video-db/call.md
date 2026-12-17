'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { requestActivation } = require('../lib/x11-activation');

const win = { getNativeWindowHandle: () => Buffer.from([0x34, 0x12, 0, 0]) };

test('X11 activation passes only a native handle and the open time to a bounded helper', () => {
  requestActivation({ getNativeWindowHandle: () => Buffer.alloc(4) }, 0n, () => assert.fail());
  const child = {};
  const result = requestActivation(win, 123n, (file, args, options) => {
    assert.equal(file, '/usr/bin/python3');
    assert.deepEqual(args.slice(0, 3), ['-I', '-S', '-c']);
    assert.deepEqual(args.slice(-2), ['4660', '123']);
    assert.equal(options.timeout, 500);
    return child;
  });
  assert.equal(result, child);
});

test('only an uninterrupted user request can activate the native X11 target', {
  skip: !fs.existsSync('/usr/bin/python3'),
}, () => {
  // Exercise the actual message and time comparison without opening a display.
  const fake = String.raw`
import ctypes, time, sys
from unittest.mock import Mock
x = Mock()
ctypes.CDLL = lambda name: x
x.XOpenDisplay.return_value = 1
x.XDefaultRootWindow.return_value = 2
x.XCreateSimpleWindow.return_value = 3
def stamp(d, probe, mask, out):
    out._obj.property.time = 98765
def idle(d, root, out):
    ms = int(sys.argv[3])
    if ms < 0: return False
    out._obj.idle = ms
    return True
def send(d, root, propagate, mask, event):
    msg = event._obj.client
    print(root.value, mask, msg.type, msg.window, msg.atom, msg.format, *msg.data)
x.XWindowEvent.side_effect = stamp
x.XScreenSaverQueryInfo.side_effect = idle
x.XSendEvent.side_effect = send
x.XInternAtom.side_effect = lambda d, name, only: {b'_NET_ACTIVE_WINDOW': 17}[name]
time.monotonic_ns = lambda: 1200000000
`;
  requestActivation(win, 1000000000n, (file, args) => {
    const check = idle => execFileSync(file, [...args.slice(0, 3), fake + args[3], ...args.slice(-2), String(idle)],
      { encoding: 'utf8', timeout: 3000 }).trim();
    assert.equal(check(220), '2 1572864 33 4660 17 32 2 98765 0 0 0');
    assert.equal(check(200), '', 'the timestamp is too close to distinguish the inputs');
    assert.equal(check(40), '', 'the user clicked in a different app');
    assert.equal(check(-1), '', 'the server cannot confirm the last input');
    return { exitCode: 0 };
  });
});
