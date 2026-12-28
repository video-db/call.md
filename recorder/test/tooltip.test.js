'use strict';

// The floating controls' tooltips: what one says, when it shows and where it goes.

const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../ui/tooltip');
const { keyText, DEFAULT_HOTKEYS } = require('../lib/keys'); // the shortcuts as main.js sends them to the controls

const win = { width: 592, height: 782 }; // the controls' window: the bar with room for the largest panel
const tip = { width: 120, height: 27 };
// A 36 px button on a bar at the bottom of the window (the panel opens above), and on one at the top.
const low = (left) => ({ left, top: 716, width: 36, height: 36 });
const high = (left) => ({ left, top: 23, width: 36, height: 36 });

test('a name with its shortcut: the name is the text, the shortcut goes in the key chip', () => {
  const mac = { record: keyText(DEFAULT_HOTKEYS.darwin.record, 'darwin'), stop: keyText(DEFAULT_HOTKEYS.darwin.stop, 'darwin') };
  assert.match(mac.record, /^⌥⇧C/);
  // On a Mac the chip shows the symbols alone: "⌥⇧C (Option+Shift+C)" is "⌥⇧C".
  const sym = (k) => k.split(' ')[0];
  assert.equal(sym(mac.record), '⌥⇧C');
  assert.deepEqual(T.split(`Record: ${mac.record}`, Object.values(mac)), { text: 'Record', keys: sym(mac.record) });
  assert.deepEqual(T.split(`Pause: ${mac.record}`, Object.values(mac)), { text: 'Pause', keys: sym(mac.record) });
  assert.deepEqual(T.split(`Resume: ${mac.record}`, Object.values(mac)), { text: 'Resume', keys: sym(mac.record) });
  assert.deepEqual(T.split(`Stop: ${mac.stop}`, Object.values(mac)), { text: 'Stop', keys: sym(mac.stop) });
  assert.deepEqual(T.split(`Cancel: ${mac.stop}`, Object.values(mac)), { text: 'Cancel', keys: sym(mac.stop) });
});

test('Windows and Linux shortcuts are words, split the same way', () => {
  const modifiers = 'Ctrl+Alt+Shift';
  for (const platform of ['win32', 'linux']) {
    const keys = { record: keyText(DEFAULT_HOTKEYS.other.record, platform), stop: keyText(DEFAULT_HOTKEYS.other.stop, platform) };
    assert.deepEqual(T.split(`Record: ${keys.record}`, Object.values(keys)), { text: 'Record', keys: `${modifiers}+C` });
    assert.deepEqual(T.split(`Stop: ${keys.stop}`, Object.values(keys)), { text: 'Stop', keys: `${modifiers}+Period` });
  }
});

test('a sentence with no shortcut is shown as it is, colons and all', () => {
  const keys = ['⌥⇧C (Option+Shift+C)', '⌥⇧. (Option+Shift+Period)'];
  for (const whole of [
    'Record',
    'Options',
    'Microphone on. Click to mute.',
    'Microphone is silent: check your sound input. Click to mute.',
    'Out of VideoDB credits: check again, or add credits',
    'Free recordings used: upgrade to record more',
    '3 people on this call',
    'Records display 1 when you start',
  ]) {
    assert.deepEqual(T.split(whole, keys), { text: whole, keys: '' }, whole);
  }
  // No shortcut set: nothing to split on; a missing sentence is empty, not an error.
  assert.deepEqual(T.split('Stop', ['', undefined]), { text: 'Stop', keys: '' });
  assert.deepEqual(T.split('Stop: ⌥⇧.', []), { text: 'Stop: ⌥⇧.', keys: '' });
  assert.deepEqual(T.split(undefined), { text: '', keys: '' });
  // A shortcut alone is not a name with a shortcut.
  assert.deepEqual(T.split(': ⌥⇧C', ['⌥⇧C']), { text: ': ⌥⇧C', keys: '' });
});

test('the pointer rests 400 ms before a tooltip shows', () => {
  assert.equal(T.SHOW_MS, 400);
  assert.equal(T.delay({ now: 10_000 }), 400);
  assert.equal(T.delay({ now: 10_000, showing: false, goneAt: 0 }), 400);
});

test('from one control to the next the tooltip shows at once, also just after the last one went', () => {
  assert.equal(T.delay({ now: 10_000, showing: true }), 0);
  assert.equal(T.delay({ now: 10_000, goneAt: 9_950 }), 0);
  assert.equal(T.delay({ now: 10_000, goneAt: 9_700 }), 0);
  assert.equal(T.delay({ now: 10_000, goneAt: 9_699 }), 400, 'longer ago than that, the pointer rests again');
  assert.equal(T.delay({ now: 10_000, goneAt: 2_000 }), 400);
});

test('a control that opens under the pointer (the screen icon during a call) shows its tooltip once it has opened, even right after another', () => {
  assert.equal(T.delay({ now: 10_000, settle: 600 }), 600);
  assert.equal(T.delay({ now: 10_000, showing: true, settle: 600 }), 600, 'no tooltip sliding along as it widens');
  assert.equal(T.delay({ now: 10_000, goneAt: 9_950, settle: 600 }), 600);
  assert.equal(T.delay({ now: 10_000, settle: 100 }), 400, 'never sooner than any other control');
});

test('the tooltip sits centred above the control, the arrow in its middle', () => {
  const at = T.place({ button: low(278), tip, win });
  assert.equal(at.side, 'above');
  assert.equal(at.left, 278 + 18 - 60);
  assert.equal(at.top, 716 - T.GAP - tip.height);
  assert.equal(at.arrow, 60);
});

test('with the bar in the top half it goes below the control', () => {
  const at = T.place({ button: high(278), tip, win, below: true });
  assert.equal(at.side, 'below');
  assert.equal(at.top, 23 + 36 + T.GAP);
  assert.equal(at.left, 236);
  assert.equal(at.arrow, 60);
});

test('it never leaves the window: the side with room wins when the wanted one has none', () => {
  // Above is wanted, but the control is at the window's top: below.
  assert.equal(T.place({ button: high(278), tip, win }).side, 'below');
  // Below is wanted, but the control is at the window's bottom: above.
  assert.equal(T.place({ button: low(278), tip, win, below: true }).side, 'above');
  // Room on neither side (a window barely taller than the bar): the wanted side stays.
  const tight = { width: 592, height: 68 };
  assert.equal(T.place({ button: { left: 278, top: 16, width: 36, height: 36 }, tip, win: tight }).side, 'above');
  assert.equal(T.place({ button: { left: 278, top: 16, width: 36, height: 36 }, tip, win: tight, below: true }).side, 'below');
});

test('near the window edge it slides sideways to stay whole, and the arrow stays on the control', () => {
  const wide = { width: 300, height: 27 };
  const left = T.place({ button: low(23), tip: wide, win });
  assert.equal(left.left, T.EDGE);
  assert.equal(left.left + left.arrow, 23 + 18, 'the arrow is at the middle of the control');
  const right = T.place({ button: low(win.width - 23 - 36), tip: wide, win });
  assert.equal(right.left + wide.width, win.width - T.EDGE);
  assert.equal(right.left + right.arrow, win.width - 23 - 18);
  for (const at of [left, right]) assert.ok(at.left >= T.EDGE && at.left + wide.width <= win.width - T.EDGE);
});

test('the arrow keeps clear of the round corners when the control is at the very edge', () => {
  const at = T.place({ button: { left: 0, top: 716, width: 12, height: 36 }, tip: { width: 200, height: 27 }, win });
  assert.equal(at.left, T.EDGE);
  assert.equal(at.arrow, T.ARROW_INSET);
  const far = T.place({ button: { left: win.width - 12, top: 716, width: 12, height: 36 }, tip: { width: 200, height: 27 }, win });
  assert.equal(far.arrow, 200 - T.ARROW_INSET);
});

test('a tooltip as wide as the window still starts inside it', () => {
  const at = T.place({ button: low(278), tip: { width: 640, height: 44 }, win });
  assert.equal(at.left, T.EDGE);
});

test('places are whole points, so the text stays sharp', () => {
  const at = T.place({ button: { left: 100.5, top: 716.25, width: 36, height: 36 }, tip: { width: 121, height: 27 }, win });
  for (const k of ['left', 'top', 'arrow']) assert.ok(Number.isInteger(at[k]), k);
});
