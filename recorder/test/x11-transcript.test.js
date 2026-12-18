'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { revealTranscript } = require('../lib/x11-transcript');

test('X11 requests a normal window above the editor only while the click is current', t => {
  const win = { getNativeWindowHandle: () => Buffer.from([42, 0, 0, 0]) };
  let script;
  revealTranscript(win, 100n, () => assert.fail(), (command, args, options) => {
    assert.equal(command, '/usr/bin/python3');
    assert.deepEqual(args.slice(0, 3), ['-I', '-S', '-c']);
    assert.deepEqual(args.slice(4), ['42', '100']);
    assert.ok(options.timeout > 0);
    script = args[3];
  });
  assert.doesNotMatch(script, /_NET_ACTIVE_WINDOW|XSetInputFocus|_NET_WM_STATE_ABOVE/);
  // Exercise the actual helper without a desktop, including a first paint
  // that precedes mapping and input arriving while the window is opening.
  const probe = String.raw`
import ctypes as c, sys, time
class Server:
    def XOpenDisplay(_): return 1
    def XDefaultRootWindow(d): return 2
    def XInternAtom(d, name, only):
        if name not in atoms: atoms.append(name)
        return atoms.index(name) + 1
    def XGetWindowAttributes(d, window, out):
        global polls
        polls += 1
        out._obj.map_state = 2 if polls >= 2 and visible else 0
        return 1
    def XChangeProperty(d, window, prop, kind, bits, mode, value, count):
        assert window == 42 and polls >= 2
        assert atoms[prop-1] == b'_NET_WM_WINDOW_TYPE'
        assert atoms[value._obj.value-1] == b'_NET_WM_WINDOW_TYPE_NORMAL'
        sent.append('normal')
    def XSendEvent(d, root, propagate, mask, event):
        msg = Message.from_buffer(event._obj)
        assert msg.window == 42 and msg.type == 33 and msg.format == 32
        if atoms[msg.atom-1] == b'_NET_WM_STATE':
            assert msg.data[0] == 0 and atoms[msg.data[1]-1] == b'_NET_WM_STATE_DEMANDS_ATTENTION'
            sent.append('clear')
        else:
            assert atoms[msg.atom-1] == b'_NET_RESTACK_WINDOW' and msg.data[:3] == [2, 0, 0]
            sent.append('raise')
    def XSync(*args): pass
    def XCloseDisplay(d): pass
    def XScreenSaverQueryInfo(d, root, out):
        out._obj.idle = idle_ms
        return available
c.CDLL = lambda lib: Server
time.monotonic_ns = lambda: 1200000000
time.monotonic = lambda: polls * 0.2
def wait_for_map(seconds):
    global idle_ms
    if click_during_map:
        assert polls == 1
        idle_ms = 20  # another window was clicked before the transcript became viewable
time.sleep = wait_for_map
for idle_ms, available, visible, cancelled, raises, click_during_map in [
    (205, True, True, False, True, False), (20, True, True, False, False, False),
    # The original release truncates into the preceding X11 millisecond.
    (199, True, True, False, True, False), (198, True, True, False, False, False),
    (180, True, True, False, False, False), (0, True, True, False, False, False),
    (205, True, True, False, False, True),
    (205, False, True, False, False, False), (205, True, False, False, False, False),
    (205, True, True, True, False, False)]:
    atoms, sent, polls = [], [], 0
    sys.argv = ['probe', '42', 'cancelled' if cancelled else '1000000000']
    try:
        exec(${JSON.stringify(script)})
    except SystemExit as e:
        assert e.code == 0 and cancelled
    assert sent == ['normal', 'clear'] + (['raise'] if raises else []), sent
`;
  const result = spawnSync('python3', ['-I', '-S', '-c', probe], { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('Python 3 unavailable');
  assert.equal(result.status, 0, result.stderr);
});
