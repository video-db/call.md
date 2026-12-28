'use strict';

/**
 * Recording a window with the screen icon (macOS, a capture binary with
 * getWindows, and one that can also switchWindow): the picker's rules, the
 * channels, the capture, the recorder from the picker to the review,
 * switching during a call, the window coming back after a capture restart,
 * and that a window title never leaves the controls.
 *
 * This release keeps recording a window switched off (lib/release.json), so
 * the tests here turn it on (windowRecording, shipped). What a release with
 * the switch off does is tested at the end of this file.
 */

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const Picker = require('../ui/picker');
const { APPS } = require('../lib/callcard');
const { AudioCapture, buildChannels, binaryErrorCode, windowSupport, capsOf, PermissionNeeded, PLACEHOLDER } = require('../lib/capture');
const { Recorder } = require('../lib/recorder');
const R = require('../lib/review');
const renderFixture = require('./review-fixture');
const store = require('../lib/store');
const { loadSettings, patchSettings, sanitizePatch, DEFAULT_SETTINGS } = require('../lib/settings');
const { fakeSdk, FakeCaptureClient, FAKE_WINDOWS, tick, until, useMeetingsDir } = require('./helpers');
const { trayMenu, controlsMenu, flatItems } = require('../lib/menus');

const CLI = path.join(__dirname, '..', '..', 'scripts', 'callmd.mjs');

// ------------------------------------------------------------ the picker

const clean = () => Picker.cleanWindows(FAKE_WINDOWS);
/** What capsOf says for a binary without getWindows (or Windows), and for a capture program that cannot switch. */
const NO_CAPS = Object.freeze({ windows: false, placeholder: false, switchWindow: false, setWindowEnabled: false, addWindowMidRecording: false });
const BASIC_CAPS = Object.freeze({ ...NO_CAPS, windows: true });

test("the picker lists what the recorder can record, without Call.md's own windows, broken entries or repeats", () => {
  const list = Picker.cleanWindows([
    ...FAKE_WINDOWS,
    { channelId: 'window:tok-zoom', token: 'tok-zoom', title: 'Zoom again', appName: 'zoom.us' }, // the same token twice
    { channelId: 'window:', token: '', title: 'No token', appName: 'X' },
    { channelId: 'display:1', token: 'tok-x', title: 'Not a window channel', appName: 'X' },
    { token: 'bad token!', title: 'Bad token', appName: 'X' },
    { channelId: 'window:tok-ctl', title: 'Line\nbreak\u0007 title', appName: '  Tabs\tApp ', bundleId: 'com.example.tabs' },
    { channelId: 'window:tok-electron', token: 'tok-electron', title: 'Call.md', appName: 'Electron', bundleId: 'com.github.Electron' },
    null,
    'nonsense',
  ]);
  assert.deepEqual(
    list.map((w) => w.token),
    ['tok-zoom', 'tok-meet', 'tok-mail', 'tok-notes', 'tok-ctl']
  );
  const ctl = list.find((w) => w.token === 'tok-ctl');
  assert.equal(ctl.title, 'Line break title', 'one line, no control characters');
  assert.equal(ctl.app, 'Tabs App');
  assert.equal(list.find((w) => w.token === 'tok-notes').onScreen, false);
  assert.deepEqual(Picker.cleanWindows(undefined), []);
  assert.deepEqual(Picker.cleanWindows(list), list, 'the controls clean the list the recorder cleaned, and it stays the same');
});

test('the picker groups windows by app, keeps the recorder order, and puts the app chosen last time first', () => {
  const windows = clean();
  assert.deepEqual(
    Picker.groups(windows).map((g) => [g.app, g.windows.map((w) => w.token)]),
    [
      ['zoom.us', ['tok-zoom']],
      ['Google Chrome', ['tok-meet', 'tok-mail']],
      ['Notes', ['tok-notes']],
    ]
  );
  assert.deepEqual(
    Picker.groups(windows, { lastApp: 'Notes' }).map((g) => g.app),
    ['Notes', 'zoom.us', 'Google Chrome']
  );
  assert.deepEqual(Picker.groups(windows, { lastApp: 'Not open now' }).map((g) => g.app), ['zoom.us', 'Google Chrome', 'Notes']);
});

test('the search box finds windows by app or title, any case, with or without accents, every word', () => {
  const windows = clean();
  const found = (query) => Picker.visible(Picker.groups(windows, { query })).map((w) => w.token);
  assert.deepEqual(found('gmail'), ['tok-mail']);
  assert.deepEqual(found('CHROME'), ['tok-meet', 'tok-mail']);
  assert.deepEqual(found('reunion'), ['tok-notes'], 'accents do not matter');
  assert.deepEqual(found('chrome sync'), ['tok-meet'], 'every word must match');
  assert.deepEqual(found('   '), ['tok-zoom', 'tok-meet', 'tok-mail', 'tok-notes']);
  assert.deepEqual(found('teams'), []);
});

test('the app chosen last time is preselected, on screen if it can be; with no app remembered, nothing is', () => {
  const windows = clean();
  assert.equal(Picker.preselect(windows, 'Google Chrome'), 'tok-meet');
  assert.equal(Picker.preselect(windows, 'Notes'), 'tok-notes', 'a window not on screen is still the one');
  assert.equal(Picker.preselect([{ ...windows[3], onScreen: false }, { ...windows[3], token: 'tok-n2', onScreen: true }], 'Notes'), 'tok-n2');
  assert.equal(Picker.preselect(windows, null), null);
  assert.equal(Picker.preselect(windows, 'Not open now'), null);
});

test('searching keeps the selection while it shows, the arrow keys move it, and rows say the size or that the window is on', () => {
  const windows = clean();
  const all = Picker.groups(windows);
  const chrome = Picker.groups(windows, { query: 'chrome' });
  assert.equal(Picker.keepSelection(chrome, 'tok-mail'), 'tok-mail');
  assert.equal(Picker.keepSelection(chrome, 'tok-zoom'), 'tok-meet', 'hidden by the search: the first row shown');
  assert.equal(Picker.keepSelection(Picker.groups(windows, { query: 'teams' }), 'tok-zoom'), null);
  assert.equal(Picker.move(all, 'tok-zoom', 1), 'tok-meet');
  assert.equal(Picker.move(all, 'tok-zoom', -1), 'tok-zoom', 'stops at the top');
  assert.equal(Picker.move(all, null, 1), 'tok-zoom');
  assert.equal(Picker.move(all, null, -1), 'tok-notes');
  assert.deepEqual(Picker.rowText(windows[0]), { title: 'Zoom Meeting', detail: '1280 × 800' });
  assert.deepEqual(Picker.rowText({ ...windows[0], title: '' }), { title: 'Untitled window', detail: '1280 × 800' });
  assert.equal(Picker.rowText(windows[0], { current: 'Recording' }).detail, 'Recording', 'the window on now is marked');
});

test('the chooser lists open, visible windows only: a minimized one or one on another desktop is left out, unless it is the one on now', () => {
  const windows = clean();
  assert.equal(windows.find((w) => w.token === 'tok-notes').onScreen, false);
  assert.deepEqual(Picker.listed(windows).map((w) => w.token), ['tok-zoom', 'tok-meet', 'tok-mail']);
  assert.deepEqual(Picker.listed(windows, 'tok-notes').map((w) => w.token), ['tok-zoom', 'tok-meet', 'tok-mail', 'tok-notes'], 'the window recorded now stays, even minimized');
  assert.deepEqual(Picker.listed(undefined), []);
  assert.equal(Picker.TEXT.note, "Open windows only; minimized ones and those on other desktops aren't listed.");
});

test('during a call the screen icon opens a list: the window recorded on top, marked Recording or Paused, the other open windows, and the pause line at its foot', () => {
  const windows = clean();
  const rows = (list) => list.rows.map((r) => [r.window.token, r.status, r.disabled]);
  const meet = Picker.callList(windows, { current: 'tok-meet' });
  assert.equal(meet.heading, 'Windows');
  assert.deepEqual(rows(meet), [
    ['tok-meet', 'Recording', false],
    ['tok-zoom', '', false],
    ['tok-mail', '', false],
  ]);
  assert.equal(meet.foot, 'Pause recording the window');
  const paused = Picker.callList(windows, { current: 'tok-meet', paused: true });
  assert.deepEqual(rows(paused)[0], ['tok-meet', 'Paused', false]);
  assert.equal(paused.foot, 'Record this window again');
  // A capture program that cannot switch: only the window recorded now, not clickable.
  const fixed = Picker.callList(windows, { current: 'tok-notes', canSwitch: false });
  assert.equal(fixed.heading, 'Recording');
  assert.deepEqual(rows(fixed), [['tok-notes', 'Recording', true]], 'minimized, it is still the one recorded');
  // No window recorded (it closed): every open window to pick, and no pause line.
  const none = Picker.callList(windows, {});
  assert.deepEqual(rows(none).map((r) => r[0]), ['tok-zoom', 'tok-meet', 'tok-mail']);
  assert.equal(none.foot, null);
});

test('the screen icon during a call: a display pauses and resumes, a window opens its list, audio only is a label; it names the app, never a title', () => {
  const icon = (screen) => Picker.screenIcon(screen);
  assert.deepEqual(icon({ available: true, live: true, state: 'recording', app: 'Display 1', display: 1, label: 'Built-in Display' }), { kind: 'display', paused: false, label: 'Built-in Display', tip: 'Pause recording the display', opens: true, click: 'pause' });
  assert.deepEqual(icon({ available: true, live: true, state: 'paused', app: 'Display 1', display: 1, label: 'Built-in Display', paused: true }), { kind: 'display', paused: true, label: 'Built-in Display', tip: 'Display paused · click to record it again', opens: false, click: 'resume' });
  assert.equal(icon({ state: 'recording', display: 2 }).label, 'Display 2', 'a display without a name');
  assert.deepEqual(icon({ available: true, live: true, state: 'recording', app: 'zoom.us', canPick: true }), { kind: 'window', paused: false, label: 'zoom.us', tip: 'Choose a window or pause it', opens: true, click: 'list' });
  assert.deepEqual(icon({ state: 'off', app: 'zoom.us', paused: true, canPick: true }), { kind: 'window', paused: true, label: 'zoom.us', tip: 'Window paused · click to choose', opens: false, click: 'list' });
  // A capture program that cannot switch: the list only pauses the window, or records it again.
  assert.equal(icon({ state: 'recording', app: 'zoom.us', canPick: false }).tip, 'Pause recording the window');
  assert.equal(icon({ state: 'off', app: 'zoom.us', paused: true, canPick: false }).tip, 'Window paused · click to record it again');
  for (const state of ['minimized', 'hidden', 'away', 'reattaching']) assert.equal(icon({ state, app: 'zoom.us' }).kind, 'window', state);
  const audio = { kind: 'audio', paused: false, label: 'Audio only', tip: 'Nothing on screen is recorded', opens: true, click: null };
  for (const screen of [{ state: 'off', app: null }, { state: 'audio_only', note: 'permission' }, { state: 'closed', app: 'zoom.us', canPick: true }, { state: 'lost', app: 'zoom.us' }, {}, null]) assert.deepEqual(icon(screen), audio, JSON.stringify(screen));
  assert.equal(icon({ state: 'recording', app: 'Line\nbreak' }).label, 'Line break', 'one line');
});

test('a window picked earlier is found again in a new process by bundle id and title, or as its app only window; otherwise the picker asks', () => {
  const zoom = { bundleId: 'us.zoom.xos', app: 'zoom.us', title: 'Zoom Meeting' };
  const later = (list) => Picker.cleanWindows(list.map((w) => ({ ...w, token: `${w.token}-p2`, channelId: `window:${w.token}-p2` })));
  // Same app, same title, new token.
  assert.deepEqual(Picker.matchWindow(later(FAKE_WINDOWS), zoom).window.token, 'tok-zoom-p2');
  assert.equal(Picker.matchWindow(later(FAKE_WINDOWS), zoom).reason, 'title');
  // The title changed, and it is the app's only window.
  const renamed = later([{ ...FAKE_WINDOWS[0], title: 'Zoom Meeting 40-Minutes' }, ...FAKE_WINDOWS.slice(1)]);
  assert.deepEqual([Picker.matchWindow(renamed, zoom).window.token, Picker.matchWindow(renamed, zoom).reason], ['tok-zoom-p2', 'only']);
  // Chrome has two windows: the one with the same title, never the other.
  const meet = { bundleId: 'com.google.Chrome', app: 'Google Chrome', title: 'Weekly sync - Google Meet' };
  assert.equal(Picker.matchWindow(later(FAKE_WINDOWS), meet).window.token, 'tok-meet-p2');
  assert.deepEqual(Picker.matchWindow(later(FAKE_WINDOWS), { ...meet, title: 'A tab that is gone' }), { window: null, reason: 'ambiguous' }, 'several windows and none with that title: no guess');
  // Two windows with the same title: no guess either.
  const twins = later([FAKE_WINDOWS[1], { ...FAKE_WINDOWS[1], token: 'tok-meet2' }]);
  assert.deepEqual(Picker.matchWindow(twins, meet), { window: null, reason: 'ambiguous' });
  // The app is gone; another app with the same title does not count.
  assert.deepEqual(Picker.matchWindow(later(FAKE_WINDOWS.slice(1)), zoom), { window: null, reason: 'none' });
  assert.deepEqual(Picker.matchWindow(later([{ ...FAKE_WINDOWS[2], title: 'Zoom Meeting' }]), zoom), { window: null, reason: 'none' });
  // No bundle id from the binary: the app's name decides.
  const plain = Picker.cleanWindows([{ token: 'tok-a', title: 'Notes', appName: 'Scratch' }]);
  assert.equal(Picker.matchWindow(plain, { bundleId: '', app: 'Scratch', title: 'Old notes' }).window.token, 'tok-a');
  assert.deepEqual(Picker.matchWindow(plain, null), { window: null, reason: 'none' });
});

test('the screen hint follows the available capture sources', () => {
  const display = { state: 'next', display: 1 };
  assert.equal(Picker.iconText({ ...display, displaysOnly: true }).title, 'Records display 1 when you start');
  assert.equal(Picker.iconText({ state: 'off', displaysOnly: true }).title, 'Screen off');
  assert.equal(Picker.iconText(display).title, 'Records display 1 when you start');
  assert.equal(Picker.iconText({ state: 'off', displaysOnly: true, live: true }).title, 'Screen off');
  assert.equal(Picker.screenIcon({ state: 'recording', display: 1, displaysOnly: true }).click, 'pause');
});

test('the screen icon is off unless a window is picked, names the app only, and says what a click does', () => {
  assert.deepEqual(Picker.iconText({ state: 'off', canPick: true }), { title: 'Screen off. Click to record a window.', on: false, away: false });
  assert.equal(Picker.iconText({ state: 'off', live: true, canPick: false }).title, 'Screen off', 'a call with no video: the click gives the note');
  assert.deepEqual(Picker.iconText({ state: 'next', app: 'zoom.us' }), { title: 'Records the zoom.us window when you start', on: true, away: false });
  assert.deepEqual(Picker.iconText({ state: 'recording', app: 'zoom.us' }), { title: 'Recording the zoom.us window', on: true, away: false });
  assert.deepEqual(Picker.iconText({ state: 'minimized', app: 'zoom.us' }), { title: "zoom.us is minimized. The video shows a gray card until it's back.", on: true, away: true });
  assert.equal(Picker.iconText({ state: 'closed', app: 'zoom.us', canPick: true }).title, 'The zoom.us window closed. Click to pick another window.');
  assert.equal(Picker.iconText({ state: 'closed', app: 'zoom.us', canPick: false }).on, false);
  for (const state of ['off', 'next', 'recording', 'minimized', 'hidden', 'reattaching', 'closed', 'lost', 'failed', 'choosing', 'audio_only']) {
    for (const canPick of [true, false]) assert.doesNotMatch(Picker.iconText({ state, app: 'zoom.us', canPick, live: true }).title, /[\u2014\u2013]/);
  }
});

test('the picker words are plain and short, with no em dashes', () => {
  for (const text of Object.values(Picker.TEXT)) {
    assert.doesNotMatch(text, /[\u2014\u2013]/);
    assert.ok(text.length < 100, text);
  }
});

// ----------------------------------------------------------- the channels

test('channels: the microphone and the computer audio, and a chosen window (or the gray card) as the primary video with only its token', () => {
  const audio = buildChannels({ mic: { id: 'mic:default' }, system: { id: 'system_audio:default' } });
  assert.deepEqual(audio, [
    { channelId: 'mic:default', type: 'audio', record: true, store: true },
    { channelId: 'system_audio:default', type: 'audio', record: true, store: true },
  ]);
  const withWindow = buildChannels({ mic: { id: 'mic:default' }, system: null, window: { token: 'tok-zoom', app: 'zoom.us', title: 'Zoom Meeting' } });
  assert.deepEqual(withWindow[2], { channelId: 'window:tok-zoom', type: 'video', record: true, store: true, isPrimary: true });
  assert.equal(withWindow[1].channelId, 'system_audio');
  assert.doesNotMatch(JSON.stringify(withWindow), /Zoom Meeting|zoom\.us/, 'no title or app name in a channel');
  assert.equal(buildChannels({ window: { token: '' } }).length, 2);
  assert.deepEqual(buildChannels({ placeholder: true })[2], { channelId: PLACEHOLDER, type: 'video', record: true, store: true, isPrimary: true });
  assert.equal(PLACEHOLDER, 'window:none');
  assert.equal(buildChannels({ window: { token: 'tok-zoom' }, placeholder: true })[2].channelId, 'window:tok-zoom', 'a window wins over the gray card');
  assert.deepEqual(capsOf({ supported: true, supportsSwitchWindow: true, supportsPlaceholder: true, supportsSetWindowEnabled: true, supportsAddWindowMidRecording: false }), {
    windows: true,
    placeholder: true,
    switchWindow: true,
    setWindowEnabled: true,
    addWindowMidRecording: false,
  });
  assert.deepEqual(capsOf({ supported: true }), BASIC_CAPS, 'a capture program that cannot switch');
  assert.deepEqual(capsOf({ supported: false, supportsSwitchWindow: true }), NO_CAPS, 'Windows: all false');
  assert.equal(capsOf({ supported: true, supportsSwitch: true }).switchWindow, false, 'only the names the capture program sends');
});

test("the binary's error codes are read from the SDK's JSON error messages", () => {
  assert.equal(binaryErrorCode(new Error('{"code":"TARGET_NOT_FOUND","message":"gone"}')), 'TARGET_NOT_FOUND');
  assert.equal(binaryErrorCode(new Error('{"code":"UNKNOWN_COMMAND","message":"Unknown command \'getWindows\'"}')), 'UNKNOWN_COMMAND');
  assert.equal(binaryErrorCode(new Error('Recorder said WINDOW_CAPTURE_UNSUPPORTED')), 'WINDOW_CAPTURE_UNSUPPORTED');
  assert.equal(binaryErrorCode(new Error("Unknown command 'getWindows'")), 'UNKNOWN_COMMAND');
  assert.equal(binaryErrorCode(new Error('{"code":"NOT_RECORDING","message":"No video source"}')), 'NOT_RECORDING');
  assert.equal(binaryErrorCode(new Error('socket hang up')), null);
  assert.equal(binaryErrorCode(null), null);
});

test('Settings: no switch for recording a window, the screen icon decides; macOS only, and says why where it cannot work', () => {
  assert.equal('record_window' in DEFAULT_SETTINGS, false);
  assert.deepEqual(sanitizePatch({ record_window: true }), {}, 'the old switch is gone');
  assert.deepEqual(sanitizePatch({ window_last_app: 'x', window_support: null }), {}, 'nothing about windows comes from Settings');
  assert.deepEqual(windowSupport({ platform: 'win32', shipped: true }), { available: false, reason: 'platform', text: 'Recording a window works on macOS only for now.' });
  assert.equal(windowSupport({ platform: 'darwin', shipped: true }).available, true);
  const old = { supported: false, key: 'videodb 0.3.2, capture 0.3.1' };
  assert.deepEqual(windowSupport({ platform: 'darwin', support: old, runtimeKey: 'videodb 0.3.2, capture 0.3.1', shipped: true }), {
    available: false,
    reason: 'old_binary',
    text: "This version of Call.md's recorder can't record a window yet.",
  });
  assert.equal(windowSupport({ platform: 'darwin', support: old, runtimeKey: 'videodb 0.3.3, capture 0.3.2', shipped: true }).available, true, 'an update tries again');
  for (const t of [windowSupport({ platform: 'win32', shipped: true }).text, windowSupport({ platform: 'darwin', support: old, runtimeKey: old.key, shipped: true }).text]) assert.doesNotMatch(t, /[\u2014\u2013]/);
});

// ------------------------------------------------------------ the capture

function capture(extra = {}) {
  FakeCaptureClient.reset();
  const events = [];
  const logs = [];
  const cap = new AudioCapture({
    CaptureClient: FakeCaptureClient,
    apiUrl: 'https://api.videodb.io',
    platform: 'darwin',
    log: (level, msg, x) => logs.push({ level, msg, ...(x || {}) }),
    onWindow: (event, info) => events.push([event, info]),
    commandTimeoutMs: 50,
    ...extra,
  });
  return { cap, events, logs };
}

/** A capture program that can switch: the gray card, switchWindow and setWindowEnabled. */
const FULL = { placeholder: true, switchWindow: true, setWindowEnabled: true };

test('the capture lists the windows once its process runs, asks for the window with that list, and records it with the audio', async () => {
  const { cap, events } = capture();
  const asked = [];
  const r = await cap.start('st', 'cap-1', {
    chooseWindow: async ({ found, stale }) => {
      asked.push({ stale, supported: found.supported, count: found.windows.length });
      return { token: 'tok-zoom', app: 'zoom.us' };
    },
  });
  const client = FakeCaptureClient.instances[0];
  assert.deepEqual(asked, [{ stale: false, supported: true, count: FAKE_WINDOWS.length }]);
  const calls = client.calls.map((c) => c[0]);
  assert.ok(calls.indexOf('command') > calls.lastIndexOf('permission'), 'listed after the permission checks');
  assert.deepEqual(client.calls.filter((c) => c[0] === 'command').map((c) => c.slice(1)), [['getWindows', {}]], 'listed once');
  const start = client.calls.find((c) => c[0] === 'start')[1];
  assert.deepEqual(start.channels.map((c) => [c.channelId, c.type, Boolean(c.isPrimary)]), [
    ['mic:default', 'audio', false],
    ['system_audio:default', 'audio', false],
    ['window:tok-zoom', 'video', true],
  ]);
  assert.deepEqual(r, { window: { token: 'tok-zoom', app: 'zoom.us' }, windowError: null, placeholder: false, caps: BASIC_CAPS, local: false, instant: false, missing: { me: false, them: false } });

  // The binary's window events reach the recorder; one about another window, or after a stop, does not.
  client.emitWindow('window-suspended', { reason: 'minimized' });
  client.binaryManager.emit('window-resumed', { channelId: 'window:someone-else' });
  client.emitWindow('window-closed', { reason: 'closed' });
  assert.deepEqual(events, [
    ['window-suspended', { reason: 'minimized', pending: false }],
    ['window-closed', { reason: 'closed', pending: false }],
  ]);
  // Pause and resume take the window's track ("screen") with the audio.
  await cap.pauseSides(['me', 'them', 'screen']);
  await cap.resumeSides(['screen']);
  assert.deepEqual(client.calls.slice(-2), [
    ['pause', ['mic', 'system_audio', 'screen']],
    ['resume', ['screen']],
  ]);
  await cap.stop();
  client.emitWindow('window-resumed');
  assert.equal(events.length, 2);
});

test('with no window chosen, a binary that can switch starts with the gray card; one that cannot switch records audio only', async () => {
  let { cap } = capture();
  FakeCaptureClient.caps = FULL;
  let r = await cap.start('st', 'cap-1', { windows: true, chooseWindow: async () => null });
  assert.equal(r.placeholder, true);
  assert.deepEqual(r.caps, { windows: true, placeholder: true, switchWindow: true, setWindowEnabled: true, addWindowMidRecording: false });
  assert.deepEqual(FakeCaptureClient.instances[0].calls.find((c) => c[0] === 'start')[1].channels[2], { channelId: 'window:none', type: 'video', record: true, store: true, isPrimary: true });
  await cap.stop();

  ({ cap } = capture());
  r = await cap.start('st', 'cap-1', { windows: true, chooseWindow: async () => null });
  assert.equal(r.placeholder, false);
  assert.equal(FakeCaptureClient.instances[0].calls.find((c) => c[0] === 'start')[1].channels.length, 2);
  await cap.stop();

  // A binary that says it has the gray card and then refuses it: audio only, not a failed start.
  ({ cap } = capture());
  FakeCaptureClient.caps = FULL;
  FakeCaptureClient.windowStartErrors = ['INVALID_CHANNELS'];
  r = await cap.start('st', 'cap-1', { windows: true });
  assert.equal(r.placeholder, false);
  assert.equal(FakeCaptureClient.instances[0].calls.find((c) => c[0] === 'start')[1].channels.length, 2);
  await cap.stop();
});

/** A Stop that comes while the replacement picker is open, after the start already failed with TARGET_NOT_FOUND. */
async function stopDuringReplacementPicker(orderedStop) {
  const { cap } = capture({ orderedStop });
  FakeCaptureClient.windowStartErrors = ['TARGET_NOT_FOUND'];
  let cancelled = false;
  let release;
  const pickerOpen = new Promise((r) => (release = r));
  let heard = 0;
  let stopHook = null;
  let asks = 0;
  const starting = cap.start('st', 'cap-1', {
    isCancelled: () => cancelled,
    onCancel: (f) => {
      heard += 1;
      stopHook = f;
      return () => {
        stopHook = null;
      };
    },
    chooseWindow: async ({ stale }) => {
      asks += 1;
      if (!stale) return { token: 'tok-zoom', app: 'zoom.us' };
      await pickerOpen; // the replacement picker is open
      return { token: 'tok-meet', app: 'Google Chrome' };
    },
  });
  await until(() => asks === 2, 500, 'the replacement picker');
  // The person presses Stop now: what the recorder does is call the start off, and the hook if one is still there.
  cancelled = true;
  if (stopHook) stopHook();
  release();
  await assert.rejects(starting, /cancelled/);
  await tick(10);
  const calls = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
  return { calls, heard };
}

test('capture 0.3.10: a Stop in the replacement picker, after the start failed with TARGET_NOT_FOUND, sends no stop for a start that is over', async () => {
  const { calls } = await stopDuringReplacementPicker(true);
  assert.equal(calls.filter((c) => c === 'stop').length, 0, 'the start had already failed: nothing to stop');
  assert.equal(calls.filter((c) => c === 'shutdown').length, 1, 'one shutdown');
});

test('capture 0.3.9 (the current pin): a Stop in the replacement picker behaves as before: no stop hook is ever wired, one shutdown', async () => {
  const { calls, heard } = await stopDuringReplacementPicker(false);
  assert.equal(heard, 0, 'the start offers no cancel hook to a program before 0.3.10');
  assert.equal(calls.filter((c) => c === 'stop').length, 0);
  assert.equal(calls.filter((c) => c === 'shutdown').length, 1);
});

test('a window gone between the pick and the start (TARGET_NOT_FOUND) is asked for again; other window errors record without it', async () => {
  let { cap } = capture();
  FakeCaptureClient.windowStartErrors = ['TARGET_NOT_FOUND'];
  const asked = [];
  let r = await cap.start('st', 'cap-1', {
    chooseWindow: async ({ stale, found }) => {
      asked.push([stale, Boolean(found)]);
      return stale ? { token: 'tok-meet', app: 'Google Chrome' } : { token: 'tok-zoom', app: 'zoom.us' };
    },
  });
  assert.deepEqual(asked, [
    [false, true],
    [true, false],
  ], 'asked again without the old list');
  let client = FakeCaptureClient.instances[0];
  assert.equal(client.calls.find((c) => c[0] === 'start')[1].channels[2].channelId, 'window:tok-meet');
  assert.equal(r.window.token, 'tok-meet');
  await cap.stop();

  // Still gone after three more tries: the audio records without it, and says why.
  ({ cap } = capture());
  FakeCaptureClient.windowStartErrors = ['TARGET_NOT_FOUND', 'TARGET_NOT_FOUND', 'TARGET_NOT_FOUND', 'TARGET_NOT_FOUND'];
  let asks = 0;
  r = await cap.start('st', 'cap-1', { chooseWindow: async () => ((asks += 1), { token: 'tok-zoom', app: 'zoom.us' }) });
  assert.equal(asks, 4);
  assert.equal(r.window, null);
  assert.equal(r.windowError, 'TARGET_NOT_FOUND');
  client = FakeCaptureClient.instances[0];
  assert.equal(client.calls.find((c) => c[0] === 'start')[1].channels.length, 2);
  await cap.stop();

  for (const code of ['WINDOW_CAPTURE_UNSUPPORTED', 'INVALID_CHANNELS']) {
    ({ cap } = capture());
    FakeCaptureClient.windowStartErrors = [code];
    r = await cap.start('st', 'cap-1', { chooseWindow: async () => ({ token: 'tok-zoom', app: 'zoom.us' }) });
    assert.equal(r.window, null);
    assert.equal(r.windowError, code);
    assert.deepEqual(FakeCaptureClient.instances[0].calls.find((c) => c[0] === 'start')[1].channels.map((c) => c.type), ['audio', 'audio']);
    await cap.stop();
  }
  // A token from another process is refused like the real binary does.
  ({ cap } = capture());
  FakeCaptureClient.instances.push({}); // the next process is the second one: its tokens end in -p2
  r = await cap.start('st', 'cap-1', { chooseWindow: async ({ stale }) => (stale ? null : { token: 'tok-zoom', app: 'zoom.us' }) });
  assert.equal(r.window, null, 'tok-zoom belonged to the first process');
  await cap.stop();
});

test('an older binary answers getWindows with an unknown command, Windows says unsupported, and neither is an error', async () => {
  const { cap, logs } = capture();
  await cap.start('st', 'cap-1');
  FakeCaptureClient.windowsMode = 'old';
  assert.deepEqual(await cap.listWindows(), { supported: false, windows: [], reason: 'old_binary', caps: NO_CAPS });
  FakeCaptureClient.windowsMode = 'unsupported';
  assert.deepEqual(await cap.listWindows(), { supported: false, windows: [], reason: 'platform', caps: NO_CAPS });
  assert.equal(logs.filter((l) => l.msg === 'listing windows failed').length, 0);
  await cap.stop();
  assert.deepEqual(await cap.listWindows(), { supported: false, windows: [], reason: 'error' });
});

test('a later SDK with listWindows() is used instead of the raw command', async () => {
  class WithList extends FakeCaptureClient {
    async listWindows() {
      this.calls.push(['listWindows']);
      return { supported: true, windows: [FAKE_WINDOWS[0]] };
    }
  }
  FakeCaptureClient.reset();
  const cap = new AudioCapture({ CaptureClient: WithList, platform: 'darwin', commandTimeoutMs: 50 });
  await cap.start('st', 'cap-1');
  assert.equal((await cap.listWindows()).windows.length, 1);
  assert.ok(FakeCaptureClient.instances[0].calls.some((c) => c[0] === 'listWindows'));
  assert.ok(!FakeCaptureClient.instances[0].calls.some((c) => c[0] === 'command'));
  await cap.stop();
});

test('switchWindow moves the video with the window token and the channel it replaces; window-switched (sent first) or the answer, whichever comes first', async () => {
  const { cap, events } = capture();
  FakeCaptureClient.caps = FULL;
  await cap.start('st', 'cap-1', { windows: true, chooseWindow: async () => null });
  const client = FakeCaptureClient.instances[0];
  assert.deepEqual(await cap.switchWindow('tok-zoom'), { ok: true, channelId: 'window:tok-zoom' });
  assert.deepEqual(client.calls.filter((c) => c[0] === 'command' && c[1] === 'switchWindow').map((c) => c[2]), [{ channelId: 'window:tok-zoom', sourceChannelId: 'window:none' }]);
  // Events about the new window now count; the gray card's channel no longer does.
  client.emitWindow('window-suspended', { reason: 'minimized' });
  client.binaryManager.emit('window-suspended', { channelId: 'window:none', reason: 'minimized' });
  assert.equal(events.filter(([e]) => e === 'window-suspended').length, 1);

  // Switching to the window shown is a quiet success: no event, nothing pending.
  const before = events.length;
  assert.deepEqual(await cap.switchWindow('tok-zoom'), { ok: true, channelId: 'window:tok-zoom' });
  assert.equal(events.length, before);
  // Events about the new window before the switch is done are marked pending.
  const realSwitch = client.switchWindow.bind(client);
  client.switchWindow = async (params) => {
    client.binaryManager.emit('window-suspended', { channelId: params.channelId, reason: 'app_hidden' });
    return realSwitch(params);
  };
  assert.deepEqual(await cap.switchWindow('tok-meet'), { ok: true, channelId: 'window:tok-meet' });
  assert.deepEqual(events.pop(), ['window-suspended', { reason: 'app_hidden', pending: true }]);
  client.switchWindow = realSwitch;
  assert.equal(client.calls.filter((c) => c[0] === 'command' && c[1] === 'switchWindow').pop()[2].sourceChannelId, 'window:tok-zoom');

  // The binary's errors come back as codes; the video stays where it was.
  FakeCaptureClient.switchErrors = ['TARGET_NOT_FOUND', 'WINDOW_CAPTURE_UNSUPPORTED', 'SWITCH_FAILED', 'INVALID_REQUEST', 'NOT_RECORDING'];
  for (const code of ['TARGET_NOT_FOUND', 'WINDOW_CAPTURE_UNSUPPORTED', 'SWITCH_FAILED', 'INVALID_REQUEST', 'NOT_RECORDING']) assert.deepEqual(await cap.switchWindow('tok-notes'), { ok: false, code });
  assert.equal(cap.windowChannel, 'window:tok-meet');
  assert.deepEqual(await cap.switchWindow(null), { ok: false, code: 'INVALID_REQUEST' }, 'the gray card is not a switch: setWindowEnabled turns the video off');
  await cap.stop();
  assert.deepEqual(await cap.switchWindow('tok-zoom'), { ok: false, code: 'no_capture' });
});

test('setWindowEnabled turns the window video off (the gray card) and on again, or on with another window, named by the channel shown now', async () => {
  const { cap, events } = capture();
  FakeCaptureClient.caps = FULL;
  await cap.start('st', 'cap-1', { chooseWindow: async () => ({ token: 'tok-zoom', app: 'zoom.us' }) });
  const client = FakeCaptureClient.instances[0];
  const sent = () => client.calls.filter((c) => c[0] === 'command' && c[1] === 'setWindowEnabled').map((c) => c[2]);
  assert.deepEqual(await cap.setWindowEnabled(false), { ok: true, channelId: 'window:tok-zoom', enabled: false, suspended: false });
  // While it is off the binary says nothing about the window.
  client.emitWindow('window-suspended', { reason: 'minimized' });
  assert.equal(events.length, 0);
  assert.deepEqual(await cap.setWindowEnabled(true), { ok: true, channelId: 'window:tok-zoom', enabled: true, suspended: false });
  // On with another window: it switches first (window-switched before the answer), and says whether that one is minimized.
  FakeCaptureClient.suspendedWindows.add('tok-notes');
  await cap.setWindowEnabled(false);
  assert.deepEqual(await cap.setWindowEnabled(true, 'tok-notes'), { ok: true, channelId: 'window:tok-notes', enabled: true, suspended: true });
  assert.deepEqual(sent(), [
    { enabled: false, sourceChannelId: 'window:tok-zoom' },
    { enabled: true, sourceChannelId: 'window:tok-zoom' },
    { enabled: false, sourceChannelId: 'window:tok-zoom' },
    { enabled: true, channelId: 'window:tok-notes', sourceChannelId: 'window:tok-zoom' },
  ]);
  assert.equal(cap.windowChannel, 'window:tok-notes');
  FakeCaptureClient.switchErrors = ['SWITCH_FAILED'];
  assert.deepEqual(await cap.setWindowEnabled(false), { ok: false, code: 'SWITCH_FAILED' });
  // A binary without it: unknown command, and the capture stops offering it.
  FakeCaptureClient.caps = { ...FULL, setWindowEnabled: false };
  assert.deepEqual(await cap.setWindowEnabled(false), { ok: false, code: 'UNKNOWN_COMMAND' });
  assert.equal(cap.caps.setWindowEnabled, false);
  await cap.stop();
});

test('switchWindow: an older binary (unknown command) stops the offer; a switch that times out still counts if window-switched comes later', async () => {
  let { cap, events } = capture();
  FakeCaptureClient.caps = { placeholder: false, switchWindow: true };
  await cap.start('st', 'cap-1', { chooseWindow: async () => ({ token: 'tok-zoom', app: 'zoom.us' }) });
  FakeCaptureClient.caps = { placeholder: false, switchWindow: false }; // it said it could, then does not know the command
  assert.deepEqual(await cap.switchWindow('tok-meet'), { ok: false, code: 'UNKNOWN_COMMAND' });
  assert.equal(cap.caps.switchWindow, false);
  await cap.stop();

  ({ cap, events } = capture());
  FakeCaptureClient.caps = FULL;
  await cap.start('st', 'cap-1', { windows: true });
  FakeCaptureClient.switchMode = 'hang';
  assert.deepEqual(await cap.switchWindow('tok-meet'), { ok: false, code: 'timeout' });
  const client = FakeCaptureClient.instances[0];
  client.binaryManager.emit('window-switched', { sourceId: 0, channel: 'screen', channelId: 'window:tok-meet' });
  assert.deepEqual(events.pop(), ['window-switched', { late: true, token: 'tok-meet' }]);
  assert.equal(cap.windowChannel, 'window:tok-meet');
  await cap.stop();
});

test('a restart brings a new process with new tokens: the window is found again there, by what the recorder remembers', async () => {
  const { cap } = capture();
  FakeCaptureClient.caps = FULL;
  await cap.start('st', 'cap-1', { chooseWindow: async () => ({ token: 'tok-zoom', app: 'zoom.us' }) });
  const seen = [];
  const r = await cap.restart({
    chooseWindow: async ({ found }) => {
      const w = Picker.cleanWindows(found.windows).find((x) => x.title === 'Zoom Meeting');
      seen.push(w.token);
      return { token: w.token, app: w.app };
    },
  });
  assert.deepEqual(seen, ['tok-zoom-p2']);
  assert.equal(r.window.token, 'tok-zoom-p2');
  assert.equal(FakeCaptureClient.instances[1].calls.find((c) => c[0] === 'start')[1].channels[2].channelId, 'window:tok-zoom-p2');
  // Without a window to bring back, the new process starts with the gray card.
  const again = await cap.restart();
  assert.equal(again.placeholder, true);
  await cap.stop();
});

test('without Screen & System Audio Recording (capture 0.3.8) the capture records the microphone alone and asks for no window', async () => {
  const { cap } = capture();
  FakeCaptureClient.permissions = { 'screen-capture': 'denied' };
  let asked = false;
  const r = await cap.start('st', 'cap-1', { chooseWindow: async () => ((asked = true), { token: 'tok-zoom', app: 'zoom.us' }), windowWanted: true });
  assert.equal(asked, false, 'no window is asked for: none could be recorded');
  const client = FakeCaptureClient.instances[0];
  assert.ok(!client.calls.some((c) => c[0] === 'command' && c[1] === 'getWindows'), 'no windows listed');
  assert.deepEqual(client.calls.find((c) => c[0] === 'start')[1].channels.map((c) => c.channelId), ['mic:default']);
  assert.deepEqual(r.missing, { me: false, them: true });
  await cap.stop();
  // Neither permission: nothing to record.
  const none = capture().cap;
  FakeCaptureClient.permissions = { microphone: 'denied', 'screen-capture': 'denied' };
  await assert.rejects(none.start('st', 'cap-2', {}), (e) => e instanceof PermissionNeeded && e.permission === 'both');
});

// ----------------------------------------------------------- the recorder

const FAST = {
  transcriptSettleMs: 5,
  finalLinesMs: 150,
  finalMinMs: 20,
  socketCloseMs: 100,
  wsConnectMs: 200,
  reconnectMs: [10, 20, 40],
  reconnectEveryMs: 50,
  downNoticeMs: 60,
  silentSocketMs: 200,
  pingEveryMs: 20,
  pingDeadMs: 80,
  captureRestartMs: 10,
  captureCommandMs: 150,
  captureStopWaitMs: 50,
  captureStopCapMs: 300,
  sessionCheckMs: 30,
  oneSidedMs: 1000,
  recoveredFlashMs: 10,
  streamSettleMs: 40,
  streamPollMs: 10,
  streamWaitMs: 200,
  lateStreamPollMs: 10,
  lateStreamWaitMs: 400,
  exportFastMs: 10,
  exportSlowMs: 20,
  exportGiveUpMs: 60 * 60 * 1000,
  windowPickMs: 5000,
};

/** A recorder on a throwaway data folder, its meetings in <data>/Call.md. caps: what the fake binary's getWindows says it can do. */
function setup({ platform = 'darwin', timing, runtimeKey = 'videodb 0.3.2, capture 0.3.1', caps = null, signedIn = true, windowRecording = true, screenDefault } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-window-'));
  const meetingsDir = useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json');
  const { sdk, state } = fakeSdk();
  const ui = { states: [], pills: [], flashes: [] };
  const logs = [];
  const notes = [];
  FakeCaptureClient.reset();
  if (caps) FakeCaptureClient.caps = caps;
  const rec = new Recorder({
    dataDir,
    sdk,
    CaptureClient: FakeCaptureClient,
    auth: { pageOwner: () => 'owner-a', credential: async () => (signedIn ? 'key-123' : null), status: () => ({ signedIn, email: 'alex@example.com' }), billingUrl: () => null, signIn: async () => ({}) },
    screenDefault,
    getSettings: () => loadSettings(settingsFile),
    patchSettings: (p) => patchSettings(settingsFile, p),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: { state: (s) => ui.states.push(s), pill: (p) => ui.pills.push(p), flash: (f) => ui.flashes.push(f), caption: () => {} },
    notify: (n) => notes.push(n),
    openExternal: () => {},
    openReview: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    platform,
    arch: platform === 'win32' ? 'x64' : 'arm64',
    runtimeKey,
    ...(windowRecording === 'release' ? {} : { windowRecording }), // 'release': what lib/release.json says, as the app runs
    timing: { ...FAST, ...(timing || {}) },
  });
  assert.equal(rec.paths.meetings, meetingsDir, 'tests never write to the real ~/Call.md');
  clearInterval(rec.ticker);
  return { rec, dataDir, meetingsDir, settingsFile, state, ui, logs, notes };
}

const lastPill = (ctx) => ctx.ui.pills[ctx.ui.pills.length - 1];
const flashed = (ctx) => ctx.ui.flashes.map((f) => f && f.text);
const eventsOf = (m) => store.readJsonLines(path.join(m.dir, 'events.jsonl'));
const capClient = () => FakeCaptureClient.instances[FakeCaptureClient.instances.length - 1];
const startCall = (client = capClient()) => client.calls.find((c) => c[0] === 'start');
const switches = (client = capClient()) => client.calls.filter((c) => c[0] === 'command' && c[1] === 'switchWindow').map((c) => c[2]);
const tokenOf = (pill, title) => pill.windows.find((w) => w.title === title).token;

/** Starts a recording from Claude with --window and waits for the picker on the controls. */
async function picking(ctx, opts = {}) {
  const r = ctx.rec.start({ title: 'Design review', window: true, ...opts });
  assert.equal(r.ok, true, JSON.stringify(r));
  await until(() => ctx.rec.picker && ctx.rec.picker.mode === 'start', 2000, 'the window picker');
  return lastPill(ctx);
}

/** Answers the picker, then waits until the recording runs. */
async function answer(ctx, choice) {
  assert.equal(ctx.rec.answerWindow(choice).ok, true);
  await ctx.rec.startPromise;
  await tick(20);
  return ctx.rec.m;
}

/** A recording with no window (the screen icon off). */
async function recording(ctx, opts = {}) {
  ctx.rec.start({ title: 'Design review', ...opts });
  await ctx.rec.startPromise;
  await tick(20);
  assert.equal(ctx.rec.status, 'recording');
  return ctx.rec.m;
}

/** The screen icon clicked during a call: waits for the picker and returns it. */
async function clickDuringCall(ctx) {
  const done = ctx.rec.screenClick();
  await until(() => ctx.rec.picker && ctx.rec.picker.mode === 'call', 2000, 'the picker during the call');
  return { pill: lastPill(ctx), done };
}

test('start --window: the picker shows on the controls before anything records, then the chosen window records with the audio', async () => {
  const ctx = setup();
  const pill = await picking(ctx);
  assert.equal(pill.kind, 'window');
  assert.equal(pill.mode, 'start');
  assert.equal(pill.text, 'Choose a window to record');
  assert.equal(pill.closable, false);
  assert.equal(pill.note, null);
  assert.equal(pill.offLabel, 'Audio only');
  assert.deepEqual(
    pill.windows.map((w) => w.token),
    ['tok-zoom', 'tok-meet', 'tok-mail', 'tok-notes'],
    "the list comes from the capture process, Call.md's own window left out"
  );
  assert.equal(pill.lastApp, null);
  assert.ok(!capClient().calls.some((c) => c[0] === 'start'), 'nothing records while the user chooses');
  const snap = ctx.rec.snapshot();
  assert.equal(snap.status, 'starting');
  assert.equal(snap.choosing_window, true);
  assert.deepEqual(snap.meeting.screen, { app: null, state: 'choosing', note: null });

  const m = await answer(ctx, { token: 'tok-zoom' });
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(lastPill(ctx), null, 'the picker closes');
  const channels = startCall()[1].channels;
  assert.deepEqual(channels[2], { channelId: 'window:tok-zoom', type: 'video', record: true, store: true, isPrimary: true });
  assert.deepEqual(m.info.screen, { app: 'zoom.us', recorded: true, apps: ['zoom.us'] });
  assert.deepEqual(store.readJson(path.join(m.dir, 'info.json')).screen, { app: 'zoom.us', recorded: true, apps: ['zoom.us'] });
  assert.ok(eventsOf(m).some((e) => e.t === 'window' && e.state === 'recording'));
  assert.equal(loadSettings(ctx.settingsFile).window_last_app, 'zoom.us', 'the app is remembered, by name only');
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: 'zoom.us', state: 'recording', note: null });
  assert.equal(ctx.rec.snapshot().choosing_window, false);
  assert.deepEqual(ctx.rec.screenView(), { available: true, live: true, state: 'recording', app: 'zoom.us', on: true, canOff: true, canPick: false });
  assert.equal(flashed(ctx).filter((t) => /audio only/.test(t)).length, 0);

  // The next recording preselects the app chosen last time.
  await ctx.rec.stop('user');
  assert.deepEqual(ctx.rec.screenView(), { available: true, live: false, state: 'off', app: null, on: false, canOff: false, canPick: true }, 'off again after the recording');
  const next = await picking(ctx);
  assert.equal(next.lastApp, 'zoom.us');
  await answer(ctx, { audioOnly: true });
  await ctx.rec.shutdown();
});

test('without --window, a recording starts with the screen icon off: audio only, or the gray card where the binary can switch later', async () => {
  const plain = setup();
  let m = await recording(plain);
  assert.ok(!plain.ui.pills.some((p) => p && p.kind === 'window'), 'no picker');
  // Then, once it records, the capture is asked whether it writes the recording into a file (lib/delivery.js).
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'command').map((c) => c[1]), ['getWindows', 'listLocalRecordings'], 'the list says what the binary can do; nothing is shown');
  assert.equal(startCall()[1].channels.length, 2);
  assert.deepEqual(plain.rec.snapshot().meeting.screen, { app: null, state: 'off', note: null });
  assert.equal(m.info.screen, undefined);
  assert.equal(plain.rec.screenView().on, false);
  await plain.rec.shutdown();

  const full = setup({ caps: FULL });
  m = await recording(full);
  assert.equal(startCall()[1].channels[2].channelId, 'window:none', 'the gray card, until a window is chosen');
  assert.equal(m.info.screen, undefined, 'no window recorded: the review stays Listen');
  assert.deepEqual(eventsOf(m).filter((e) => e.t === 'window').map((e) => e.state), ['off']);
  assert.equal(full.rec.screenView().canPick, true);
  // Pause and resume take the gray card with the audio.
  await full.rec.pause();
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'pause').pop(), ['pause', ['mic', 'system_audio', 'screen']]);
  await full.rec.resume();
  await full.rec.shutdown();
});

test('pause and resume take the window with the audio; muting a side never touches it', async () => {
  const ctx = setup();
  await picking(ctx);
  await answer(ctx, { token: 'tok-zoom' });
  const client = capClient();
  const since = client.calls.length;
  await ctx.rec.setMuted('me', true);
  await ctx.rec.pause();
  await ctx.rec.resume();
  await ctx.rec.setMuted('me', false);
  assert.deepEqual(client.calls.slice(since).filter((c) => c[0] === 'pause' || c[0] === 'resume'), [
    ['pause', ['mic']],
    ['pause', ['system_audio', 'screen']],
    ['resume', ['system_audio', 'screen']],
    ['resume', ['mic']],
  ]);
  assert.deepEqual(client.capturing(), { mic: true, system_audio: true, screen: true });
  await ctx.rec.shutdown();
});

test('minimized, hidden, back and closed: the controls say so with the app name, the state and events.jsonl follow, and a closed window leaves pause to the audio', async () => {
  const ctx = setup();
  await picking(ctx);
  const m = await answer(ctx, { token: 'tok-zoom' });
  const client = capClient();
  client.emitWindow('window-suspended', { reason: 'minimized' });
  assert.equal(flashed(ctx).pop(), "zoom.us is minimized. The video shows a gray card until it's back.");
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'minimized');
  client.emitWindow('window-suspended', { reason: 'minimized' });
  client.emitWindow('window-suspended', { reason: 'app_hidden' });
  assert.equal(flashed(ctx).pop(), "zoom.us is hidden. The video shows a gray card until it's back.");
  client.emitWindow('window-resumed');
  assert.equal(flashed(ctx).pop(), 'zoom.us is back.');
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'recording');
  client.emitWindow('window-closed', { reason: 'closed' });
  // This capture program can't put another window there: a message, not a question.
  assert.equal(flashed(ctx).pop(), 'The zoom.us window closed. Audio keeps recording.');
  assert.equal(m.windowPrompt, null);
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'closed');
  client.emitWindow('window-resumed');
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'closed', 'nothing after a close');
  assert.deepEqual(
    eventsOf(m)
      .filter((e) => e.t === 'window')
      .map((e) => [e.state, e.reason || null]),
    [
      ['recording', null],
      ['suspended', 'minimized'],
      ['suspended', 'app_hidden'],
      ['resumed', null],
      ['closed', 'closed'],
    ]
  );
  const since = client.calls.length;
  await ctx.rec.pause();
  await ctx.rec.resume();
  assert.deepEqual(client.calls.slice(since).filter((c) => c[0] === 'pause' || c[0] === 'resume'), [
    ['pause', ['mic', 'system_audio']],
    ['resume', ['mic', 'system_audio']],
  ]);
  assert.equal(ctx.rec.status, 'recording', 'the audio keeps recording');
  assert.deepEqual(m.info.screen, { app: 'zoom.us', recorded: true, apps: ['zoom.us'] }, 'what was recorded stays');
  for (const text of flashed(ctx)) assert.doesNotMatch(text, /[\u2014\u2013]|Zoom Meeting/);
  await ctx.rec.shutdown();
});

test('a window the binary could not capture at the start (start_failed) reads as not recorded, and the review offers to listen', async () => {
  const ctx = setup();
  await picking(ctx);
  const m = await answer(ctx, { token: 'tok-zoom' });
  capClient().emitWindow('window-closed', { reason: 'start_failed' });
  assert.equal(flashed(ctx).pop(), 'Call.md could not record the zoom.us window. Audio keeps recording.');
  assert.deepEqual(store.readJson(path.join(m.dir, 'info.json')).screen, { app: 'zoom.us', recorded: false, apps: [] });
  await ctx.rec.shutdown();

  // Such a window has no video track, so the recording is like an audio-only one: no question, and the icon gives the note.
  const full = setup({ caps: FULL });
  await picking(full);
  const m2 = await answer(full, { token: 'tok-zoom' });
  capClient().emitWindow('window-closed', { reason: 'start_failed' });
  assert.equal(flashed(full).pop(), 'Call.md could not record the zoom.us window. Audio keeps recording.');
  assert.equal(m2.video, null);
  assert.ok(!full.ui.pills.some((p) => p && p.kind === 'window-gone'));
  assert.equal(full.rec.screenView().canPick, false);
  assert.deepEqual(await full.rec.screenClick(), { ok: false, note: 'Turn on the screen before you start recording. Adding it during a call is coming.' });
  await full.rec.pause();
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'pause').pop(), ['pause', ['mic', 'system_audio']], 'no track to pause');
  await full.rec.shutdown();
});

test('the binary speaking before it answers the start (a minimized pick, a failed capture) is kept for the meeting', async () => {
  const ctx = setup();
  // The fake answers the start after the events: they arrive while the start is still being answered.
  const realStart = FakeCaptureClient.prototype.startSession;
  FakeCaptureClient.prototype.startSession = async function (cfg) {
    await realStart.call(this, cfg);
    this.emitWindow('window-suspended', { reason: 'minimized' });
  };
  try {
    await picking(ctx);
    const m = await answer(ctx, { token: 'tok-notes' });
    assert.equal(ctx.rec.snapshot().meeting.screen.state, 'minimized');
    assert.deepEqual(
      eventsOf(m)
        .filter((e) => e.t === 'window')
        .map((e) => e.state),
      ['recording', 'suspended']
    );
    assert.ok(flashed(ctx).includes("Notes is minimized. The video shows a gray card until it's back."));
    await ctx.rec.shutdown();
  } finally {
    FakeCaptureClient.prototype.startSession = realStart;
  }
});

test('a window gone at the start (TARGET_NOT_FOUND) asks again on the controls, with a fresh list and a note', async () => {
  const ctx = setup();
  FakeCaptureClient.windowStartErrors = ['TARGET_NOT_FOUND'];
  await picking(ctx);
  ctx.rec.answerWindow({ token: 'tok-zoom' });
  await until(() => ctx.rec.picker && ctx.rec.picker.stale, 2000, 'the picker again');
  const again = lastPill(ctx);
  assert.equal(again.note, 'That window is gone. Choose it again, or record audio only.');
  assert.equal(capClient().calls.filter((c) => c[0] === 'command').length, 2, 'listed again');
  const m = await answer(ctx, { token: 'tok-meet' });
  assert.equal(startCall()[1].channels[2].channelId, 'window:tok-meet');
  assert.deepEqual(m.info.screen, { app: 'Google Chrome', recorded: true, apps: ['Google Chrome'] });
  await ctx.rec.shutdown();
});

test('Audio only on the picker records without a window, quietly; Refresh lists the windows again', async () => {
  const ctx = setup();
  await picking(ctx);
  FakeCaptureClient.windows = [FAKE_WINDOWS[1]];
  const r = await ctx.rec.refreshWindows();
  assert.deepEqual(r, { ok: true, count: 1 });
  assert.deepEqual(lastPill(ctx).windows.map((w) => w.token), ['tok-meet']);
  assert.equal(ctx.rec.answerWindow({ token: 'tok-zoom' }).ok, false, 'a window no longer listed is refused');
  const m = await answer(ctx, { audioOnly: true });
  assert.equal(startCall()[1].channels.length, 2);
  assert.equal(m.info.screen, undefined);
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: null, state: 'off', note: null }, 'the screen icon is off');
  assert.equal(flashed(ctx).filter((t) => /audio only/.test(t)).length, 0, 'the user chose it: nothing to explain');
  assert.equal(ctx.rec.answerWindow({ audioOnly: true }).ok, false, 'nothing is being chosen any more');
  await ctx.rec.shutdown();
});

test('Cancel on the picker while a recording starts calls it off: nothing records and nothing is left', async () => {
  const ctx = setup();
  await picking(ctx);
  const r = await ctx.rec.stop('user');
  assert.equal(r.cancelled, true);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(ctx.rec.m, null);
  assert.equal(lastPill(ctx), null);
  assert.ok(!capClient().calls.some((c) => c[0] === 'start'));
  assert.ok(capClient().calls.some((c) => c[0] === 'shutdown'));
  assert.deepEqual(fs.existsSync(ctx.meetingsDir) ? fs.readdirSync(ctx.meetingsDir).filter((f) => f !== 'index.md') : [], [], 'no meeting folder');
  assert.ok(flashed(ctx).includes('Recording cancelled.'));
  // The Cancel button's own message (window-pick, cancel) does the same while starting.
  await picking(ctx);
  assert.equal(ctx.rec.answerWindow({ cancel: true }).ok, true);
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.m, null);
  await ctx.rec.shutdown();
});

test('nobody answers the picker: the recording goes ahead with audio only, and says why', async () => {
  const ctx = setup({ timing: { windowPickMs: 60 } });
  ctx.rec.start({ title: 'Forgotten picker', window: true });
  // The picker's own time limit does not keep the test process alive; until does.
  await until(() => ctx.rec.status === 'recording', 2000, 'the recording');
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(startCall()[1].channels.length, 2);
  assert.ok(flashed(ctx).includes('No window chosen. Audio only.'));
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: null, state: 'audio_only', note: 'timeout' });
  await ctx.rec.shutdown();
});

test('an older capture binary: audio only, said once on the controls, and the screen icon goes for this runtime only', async () => {
  const ctx = setup();
  FakeCaptureClient.windowsMode = 'old';
  ctx.rec.start({ title: 'Old binary', window: true });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  assert.ok(!ctx.ui.pills.some((p) => p && p.kind === 'window'), 'no picker');
  assert.ok(flashed(ctx).includes("This recorder can't record a window yet. Audio only."));
  const saved = loadSettings(ctx.settingsFile);
  assert.deepEqual(saved.window_support, { supported: false, key: 'videodb 0.3.2, capture 0.3.1' });
  await ctx.rec.stop('user');
  assert.deepEqual(ctx.rec.screenView(), { available: false }, 'no screen icon with this capture program');
  // Without --window, an older binary just records audio, and the screen icon stays away.
  await recording(ctx);
  assert.equal(ctx.rec.snapshot().meeting.screen, null);
  assert.deepEqual(ctx.rec.screenView(), { available: false });
  await ctx.rec.stop('user');
  // After an update with getWindows, it works again and forgets the old answer.
  FakeCaptureClient.windowsMode = 'ok';
  await picking(ctx);
  assert.equal(loadSettings(ctx.settingsFile).window_support, null);
  await answer(ctx, { audioOnly: true });
  await ctx.rec.shutdown();
});

test('on Windows the screen button offers displays, but --window records audio only and says why, without asking the binary', async () => {
  const ctx = setup({ platform: 'win32' });
  // Screen by default off: the icon shows Off and the chooser starts on Audio only.
  assert.deepEqual(ctx.rec.screenView(), { available: true, live: false, state: 'off', app: null, on: false, canOff: false, canPick: true, displaysOnly: true });
  const pending = ctx.rec.screenClick();
  await until(() => ctx.rec.picker && !ctx.rec.picker.loading, 2000, 'the audio-only chooser');
  assert.equal(lastPill(ctx).tab, 'audio');
  ctx.rec.answerWindow({ cancel: true });
  await pending;
  ctx.rec.start({ title: 'Windows call', window: true });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  assert.ok(!capClient().calls.some((c) => c[0] === 'command' && /window/i.test(c[1])), 'nothing about windows is asked');
  assert.ok(flashed(ctx).includes('Recording a window is macOS only. Audio only.'));
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: null, state: 'audio_only', note: 'platform' });
  await ctx.rec.stop('user');
  await recording(ctx);
  assert.equal(ctx.rec.snapshot().meeting.screen, null);
  await ctx.rec.shutdown();
});

test('the Windows chooser uses display channels, remembers one and falls back when disconnected', async t => {
  const ctx = setup({ platform: 'win32', screenDefault: 'display' });
  t.after(() => ctx.rec.shutdown());
  FakeCaptureClient.displays = [{ id: 'display:7', name: 'Main' }, { id: 'display:42', name: 'Studio' }];
  async function choose(expected, choice, count) {
    const pending = ctx.rec.screenClick();
    await until(() => ctx.rec.picker && !ctx.rec.picker.loading, 2000, 'the display chooser');
    const p = lastPill(ctx);
    assert.equal(p.displaysOnly, true);
    assert.equal(p.displays.length, count);
    assert.equal(p.currentDisplay, expected);
    assert.equal(p.tab, expected ? 'display' : 'audio');
    assert.deepEqual(p.windows, []);
    assert.ok(!capClient().calls.some(c => c[0] === 'command' && /window/i.test(c[1])));
    assert.ok(ctx.rec.answerWindow(choice).ok);
    return pending;
  }
  assert.deepEqual(await choose('display:7', { display: 'display:42' }, 2), { ok: true, on: true, display: 2 });
  assert.deepEqual(loadSettings(ctx.settingsFile).display_last, { id: 'display:42', name: 'Studio', index: 2 });
  assert.equal(ctx.rec.next.display.id, 'display:42');
  await recording(ctx);
  assert.equal(startCall()[1].channels.find(c => c.type === 'video').channelId, 'display:42');
  await ctx.rec.screenClick();
  assert.equal(ctx.rec.picker, null);
  assert.equal(ctx.rec.canPickDuringCall(), false);
  await ctx.rec.stop('user');
  FakeCaptureClient.displays.pop();
  await choose('display:7', { audioOnly: true }, 1);
  assert.equal(ctx.rec.nextScreen(), null);
  await choose(null, { display: 'display:7' }, 1);
  assert.equal(loadSettings(ctx.settingsFile).display_last, null);
});

test('on Windows a recording records the main display by default, without asking about windows; Audio only by default records none', async () => {
  const ctx = setup({ platform: 'win32', screenDefault: 'display' });
  FakeCaptureClient.displays = [
    { id: 'display:1', name: 'Generic PnP Monitor' },
    { id: 'display:2', name: 'DELL U2723QE' },
  ];
  // The screen icon shows the display the recording will record.
  assert.deepEqual(ctx.rec.screenView(), { available: true, live: false, state: 'next', app: 'Display 1', display: 1, label: 'Display 1', on: true, canOff: true, canPick: true, displaysOnly: true });
  await recording(ctx);
  const video = startCall()[1].channels.find((c) => c.type === 'video');
  assert.equal(video && video.channelId, 'display:1', 'the first display the capture program lists');
  assert.ok(!capClient().calls.some((c) => c[0] === 'command' && /window/i.test(c[1])), 'nothing about windows is asked');
  assert.equal(ctx.rec.screenRecorded(), true);
  assert.equal(ctx.rec.screenView().display, 1);
  assert.equal(ctx.rec.screenView().displaysOnly, true, 'during the call too: the screen icon shows the display');
  // As on a Mac, the screen icon pauses the display and records it again.
  assert.deepEqual(await ctx.rec.pauseDisplay(true), { ok: true, paused: true });
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'pause').pop(), ['pause', ['screen']]);
  assert.deepEqual(await ctx.rec.pauseDisplay(false), { ok: true, paused: false });
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'resume').pop(), ['resume', ['screen']]);
  await ctx.rec.stop('user');
  await ctx.rec.shutdown();

  const off = setup({ platform: 'win32', screenDefault: 'off' });
  await recording(off);
  assert.equal(startCall()[1].channels.length, 2, 'audio only');
  assert.equal(off.rec.snapshot().meeting.screen, null);
  // The screen icon still shows during the call, as Audio only.
  assert.deepEqual(off.rec.screenView(), { available: true, live: true, state: 'off', app: null, on: false, canOff: false, canPick: false, displaysOnly: true });
  assert.equal(Picker.screenIcon(off.rec.screenView()).kind, 'audio');
  await off.rec.stop('user');
  await off.rec.shutdown();
});

// --------------------------------------------------- the screen icon, before a call

test('before a call: the screen icon opens the picker from a capture process that records nothing; the pick applies when the recording starts', async () => {
  const ctx = setup();
  assert.deepEqual(ctx.rec.screenView(), { available: true, live: false, state: 'off', app: null, on: false, canOff: false, canPick: true });
  const pending = ctx.rec.screenClick();
  await until(() => ctx.rec.picker && ctx.rec.picker.mode === 'next', 2000, 'the picker before the call');
  let pill = lastPill(ctx);
  const lister = FakeCaptureClient.instances[0];
  assert.deepEqual(lister.calls.map((c) => c[0]), ['permission', 'command'], 'Screen & System Audio Recording, then the list; nothing records');
  assert.equal(pill.mode, 'next');
  assert.equal(pill.offLabel, null, 'nothing is on, so no Stop recording the screen');
  // Cancel leaves the icon off; the capture process stays a while for the next click, as Record.md keeps one.
  assert.equal(ctx.rec.answerWindow({ cancel: true }).ok, true);
  assert.deepEqual(await pending, { ok: true, on: false });
  assert.ok(!lister.calls.some((c) => c[0] === 'shutdown'), 'kept for the next click');
  assert.equal(ctx.rec.screenView().on, false);
  const instances = FakeCaptureClient.instances.length;

  // Picking a window turns it on, by app name; the title stays in memory.
  const again = ctx.rec.screenClick();
  await until(() => ctx.rec.picker, 2000, 'the picker again');
  pill = lastPill(ctx);
  assert.equal(ctx.rec.answerWindow({ token: tokenOf(pill, 'Zoom Meeting') }).ok, true);
  assert.deepEqual(await again, { ok: true, on: true, app: 'zoom.us' });
  assert.deepEqual(ctx.rec.screenView(), { available: true, live: false, state: 'next', app: 'zoom.us', label: 'zoom.us', on: true, canOff: true, canPick: true });
  assert.deepEqual(ctx.rec.snapshot().screen_next, { app: 'zoom.us' });
  assert.ok(!JSON.stringify(ctx.rec.snapshot()).includes('Zoom Meeting'));
  // Clicking it again marks the window chosen, and offers to turn it off.
  const third = ctx.rec.screenClick();
  await until(() => ctx.rec.picker, 2000, 'the picker a third time');
  pill = lastPill(ctx);
  assert.equal(pill.offLabel, 'Stop recording the screen');
  assert.equal(pill.current, tokenOf(pill, 'Zoom Meeting'));
  assert.equal(pill.currentLabel, 'Chosen');
  ctx.rec.answerWindow({ cancel: true });
  await third;
  assert.equal(ctx.rec.screenView().state, 'next', 'Cancel keeps the pick');

  assert.equal(FakeCaptureClient.instances.length, instances, 'the second and third clicks listed from the kept process: no new one');
  // The recording finds that window again in its own capture process (new tokens), without asking.
  const m = await recording(ctx);
  assert.ok(lister.calls.some((c) => c[0] === 'shutdown'), 'the kept process ended before the recording started');
  assert.ok(!ctx.ui.pills.some((p) => p && p.kind === 'window' && p.mode === 'start'), 'no picker at the start');
  const token = startCall()[1].channels[2].channelId;
  assert.match(token, /^window:tok-zoom-p\d+$/);
  assert.deepEqual(m.info.screen, { app: 'zoom.us', recorded: true, apps: ['zoom.us'] });
  assert.equal(ctx.rec.snapshot().screen_next, null);
  await ctx.rec.stop('user');
  // The icon is off again after the recording.
  assert.deepEqual(ctx.rec.screenView(), { available: true, live: false, state: 'off', app: null, on: false, canOff: false, canPick: true });
  const next = await recording(ctx);
  assert.equal(startCall()[1].channels.length, 2, 'the next recording is audio only');
  assert.equal(next.info.screen, undefined);
  await ctx.rec.shutdown();
});

test('before a call: Stop recording the screen turns the icon off; a window gone by the start opens the picker with a note; --no-window ignores the pick', async () => {
  const ctx = setup();
  const pick = async (title) => {
    const p = ctx.rec.screenClick();
    await until(() => ctx.rec.picker, 2000, 'the picker');
    if (title) ctx.rec.answerWindow({ token: tokenOf(lastPill(ctx), title) });
    else ctx.rec.answerWindow({ audioOnly: true });
    return p;
  };
  await pick('Zoom Meeting');
  assert.deepEqual(await pick(null), { ok: true, on: false });
  assert.equal(ctx.rec.screenView().on, false);

  // Picked, then closed before the start: the picker asks, with the note.
  await pick('Zoom Meeting');
  FakeCaptureClient.windows = FAKE_WINDOWS.slice(1);
  ctx.rec.start({ title: 'Gone window' });
  await until(() => ctx.rec.picker && ctx.rec.picker.mode === 'start', 2000, 'the picker at the start');
  assert.equal(lastPill(ctx).note, 'That window is gone. Choose it again, or record audio only.');
  const m = await answer(ctx, { token: tokenOf(lastPill(ctx), 'Weekly sync - Google Meet') });
  assert.deepEqual(m.info.screen.apps, ['Google Chrome']);
  await ctx.rec.stop('user');

  FakeCaptureClient.windows = FAKE_WINDOWS;
  await pick('Zoom Meeting');
  await recording(ctx, { window: false });
  assert.equal(startCall()[1].channels.length, 2, '--no-window records audio only');
  await ctx.rec.stop('user');
  assert.equal(ctx.rec.screenView().on, false, 'and the pick is used up');
  await ctx.rec.shutdown();
});

test('before a call: signed out, an older binary, or a start meanwhile', async () => {
  const out = setup({ signedIn: false });
  assert.deepEqual(await out.rec.screenClick(), { ok: false, note: 'Sign in with VideoDB first, then choose a window.' });
  assert.equal(FakeCaptureClient.instances.length, 0, 'no capture process');
  await out.rec.shutdown();

  const old = setup();
  FakeCaptureClient.windowsMode = 'old';
  assert.deepEqual(await old.rec.screenClick(), { ok: false, note: "This version of Call.md's recorder can't record a window yet." });
  assert.deepEqual(old.rec.screenView(), { available: false });
  await old.rec.shutdown();

  // A recording starts while the picker is open: the picker closes and its capture process ends before the recording's starts.
  const busy = setup();
  const p = busy.rec.screenClick();
  await until(() => busy.rec.picker, 2000, 'the picker');
  const lister = FakeCaptureClient.instances[0];
  busy.rec.start({ title: 'Hotkey' });
  await busy.rec.startPromise;
  assert.deepEqual(await p, { ok: true, on: false });
  assert.ok(lister.calls.some((c) => c[0] === 'shutdown'));
  assert.equal(FakeCaptureClient.instances.length, 2);
  assert.equal(busy.rec.status, 'recording');
  await busy.rec.shutdown();
});

// --------------------------------------------------- the screen icon, during a call

test('during a call: the screen icon opens the picker; picking a window moves the video there on the same recording', async () => {
  const ctx = setup({ caps: FULL });
  const m = await recording(ctx);
  assert.equal(ctx.rec.screenView().canPick, true);
  let { pill, done } = await clickDuringCall(ctx);
  assert.equal(pill.mode, 'call');
  assert.equal(pill.offLabel, null, 'the screen is off: nothing to stop');
  assert.equal(pill.current, null);
  assert.equal(ctx.rec.answerWindow({ token: 'tok-zoom' }).ok, true);
  assert.deepEqual(await done, { ok: true, app: 'zoom.us' });
  assert.deepEqual(switches(), [{ channelId: 'window:tok-zoom', sourceChannelId: 'window:none' }]);
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: 'zoom.us', state: 'recording', note: null });
  assert.ok(flashed(ctx).includes('Recording the zoom.us window.'));
  assert.deepEqual(m.info.screen, { app: 'zoom.us', recorded: true, apps: ['zoom.us'] });
  assert.deepEqual(store.readJson(path.join(m.dir, 'info.json')).screen, { app: 'zoom.us', recorded: true, apps: ['zoom.us'] });

  // Clicking it while on: the window is marked, and Stop recording the screen shows.
  ({ pill, done } = await clickDuringCall(ctx));
  assert.equal(pill.current, 'tok-zoom');
  assert.equal(pill.currentLabel, 'Recording');
  assert.equal(pill.offLabel, null, 'the list has its own pause line (ui/picker.js callList)');
  assert.equal(pill.paused, false);
  assert.equal(pill.canSwitch, true);
  assert.equal(ctx.rec.answerWindow({ token: 'tok-meet' }).ok, true);
  await done;
  assert.deepEqual(switches().pop(), { channelId: 'window:tok-meet', sourceChannelId: 'window:tok-zoom' });
  assert.deepEqual(m.info.screen, { app: 'zoom.us', recorded: true, apps: ['zoom.us', 'Google Chrome'] });
  assert.deepEqual(
    eventsOf(m).filter((e) => e.t === 'window_switched'),
    eventsOf(m)
      .filter((e) => e.t === 'window_switched')
      .map((e) => ({ ts: e.ts, t: 'window_switched', app: e.app }))
  );
  assert.deepEqual(eventsOf(m).filter((e) => e.t === 'window_switched').map((e) => e.app), ['zoom.us', 'Google Chrome'], 'the app name only');
  assert.equal(loadSettings(ctx.settingsFile).window_last_app, 'Google Chrome');

  // The same window again, or Cancel: nothing changes.
  ({ done } = await clickDuringCall(ctx));
  ctx.rec.answerWindow({ cancel: true });
  assert.deepEqual(await done, { ok: true, changed: false });
  assert.equal(switches().length, 2);
  assert.equal(ctx.rec.status, 'recording', 'Cancel never stops the recording');
  await ctx.rec.shutdown();
});

test('during a call: Stop recording the screen turns the window video off (setWindowEnabled, the gray card); picking a window turns it on with that window', async () => {
  const ctx = setup({ caps: FULL });
  const m = await recording(ctx);
  const enables = () => capClient().calls.filter((c) => c[0] === 'command' && c[1] === 'setWindowEnabled').map((c) => c[2]);
  let { done } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ token: 'tok-zoom' });
  await done;
  ({ done } = await clickDuringCall(ctx));
  ctx.rec.answerWindow({ audioOnly: true });
  assert.deepEqual(await done, { ok: true });
  assert.deepEqual(enables(), [{ enabled: false, sourceChannelId: 'window:tok-zoom' }]);
  assert.equal(switches().length, 1, 'off is not a switch to window:none');
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: null, state: 'off', note: null });
  assert.equal(m.windowOff, true);
  assert.ok(flashed(ctx).includes('The screen is off. Audio keeps recording.'));
  assert.deepEqual(eventsOf(m).filter((e) => e.t === 'window').pop(), { ts: eventsOf(m).filter((e) => e.t === 'window').pop().ts, t: 'window', state: 'off' });
  assert.equal(m.info.screen.recorded, true, 'what was recorded stays: the review offers to watch');
  // The track still runs (the gray card): pause and resume take it.
  await ctx.rec.pause();
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'pause').pop(), ['pause', ['mic', 'system_audio', 'screen']]);

  // Paused: the window turned off is marked Paused; a window picked now turns the video on with it (a switch alone
  // would keep it off), and the recording stays paused until Resume.
  ({ done } = await clickDuringCall(ctx));
  assert.equal(lastPill(ctx).current, 'tok-zoom');
  assert.equal(lastPill(ctx).currentLabel, 'Paused');
  assert.equal(lastPill(ctx).paused, true);
  assert.deepEqual(ctx.rec.screenView(), { ...ctx.rec.screenView(), state: 'off', app: 'zoom.us', paused: true }, 'the icon keeps the app: the window icon, slashed in amber');
  ctx.rec.answerWindow({ token: 'tok-meet' });
  await done;
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'recording');
  assert.deepEqual(enables().pop(), { enabled: true, channelId: 'window:tok-meet', sourceChannelId: 'window:tok-zoom' });
  assert.equal(m.windowOff, false);
  await until(() => capClient().calls.filter((c) => c[0] === 'pause').pop()[1].join() === 'screen', 2000, 'the new window paused');
  await ctx.rec.resume();
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'resume').pop(), ['resume', ['mic', 'system_audio', 'screen']]);
  // Stop recording the screen, on the picker again.
  ({ done } = await clickDuringCall(ctx));
  ctx.rec.answerWindow({ audioOnly: true });
  assert.deepEqual(await done, { ok: true });
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'off');
  // A window that is minimized when it is turned on: the gray card stays until it is back.
  FakeCaptureClient.suspendedWindows.add('tok-notes');
  ({ done } = await clickDuringCall(ctx));
  ctx.rec.answerWindow({ token: 'tok-notes' });
  await done;
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: 'Notes', state: 'away', note: null });
  assert.ok(flashed(ctx).includes("Notes is minimized or hidden. The video shows a gray card until it's back."));
  capClient().emitWindow('window-resumed');
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'recording');
  await ctx.rec.shutdown();
});

test('during a call, a binary without setWindowEnabled: Stop recording the screen pauses the window (the last picture freezes), and Resume leaves it off', async () => {
  const ctx = setup({ caps: { placeholder: false, switchWindow: true } });
  await picking(ctx);
  const m = await answer(ctx, { token: 'tok-zoom' });
  const { done } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ audioOnly: true });
  await done;
  assert.equal(m.screenPaused, true);
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'pause').pop(), ['pause', ['screen']]);
  assert.equal(eventsOf(m).filter((e) => e.t === 'window').pop().frozen, true, 'the review says it shows the last picture');
  await ctx.rec.pause();
  await ctx.rec.resume();
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'resume').pop(), ['resume', ['mic', 'system_audio']], 'the screen stays off');
  // Picking a window again switches, and the track runs again.
  const again = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ token: 'tok-meet' });
  await again.done;
  await until(() => capClient().calls.filter((c) => c[0] === 'resume').pop()[1].includes('screen'), 2000, 'the screen on again');
  assert.equal(m.screenPaused, false);
  await ctx.rec.shutdown();
});

test('during a call with no video to put a window in: a short note instead of a list; a capture program that cannot switch lists only the window, to pause it and record it again', async () => {
  const ctx = setup();
  await recording(ctx);
  assert.equal(ctx.rec.screenView().canPick, false);
  assert.deepEqual(await ctx.rec.screenClick(), { ok: false, note: 'Turn on the screen before you start recording. Adding it during a call is coming.' });
  assert.ok(flashed(ctx).includes('Turn on the screen before you start recording. Adding it during a call is coming.'));
  assert.equal(ctx.rec.picker, null);
  await ctx.rec.stop('user');

  // Started with a window, on a capture program that can't switch: the list has that window alone, not to be switched from.
  const pill0 = await picking(ctx);
  const m = await answer(ctx, { token: tokenOf(pill0, 'Zoom Meeting') });
  const zoom = m.window.token; // a new capture process for this recording: its own tokens
  let { pill, done } = await clickDuringCall(ctx);
  assert.deepEqual([pill.windows.map((w) => w.token), pill.current, pill.currentLabel, pill.canSwitch, pill.paused], [[zoom], zoom, 'Recording', false, false]);
  assert.equal(ctx.rec.answerWindow({ token: 'tok-meet' }).ok, false, 'no other window: this capture program cannot switch');
  ctx.rec.answerWindow({ audioOnly: true }); // Pause recording the window
  assert.deepEqual(await done, { ok: true });
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'pause').pop(), ['pause', ['screen']]);
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'off');
  ({ pill, done } = await clickDuringCall(ctx));
  assert.deepEqual([pill.current, pill.currentLabel, pill.paused], [zoom, 'Paused', true]);
  ctx.rec.answerWindow({ on: true }); // Record this window again
  assert.deepEqual(await done, { ok: true });
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'resume').pop(), ['resume', ['screen']]);
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'recording');
  // The window itself, picked while paused, records again too.
  ({ done } = await clickDuringCall(ctx));
  assert.equal(ctx.rec.answerWindow({ on: true }).ok, false, 'not paused: nothing to record again');
  ctx.rec.answerWindow({ audioOnly: true });
  await done;
  ({ done } = await clickDuringCall(ctx));
  ctx.rec.answerWindow({ token: zoom });
  assert.deepEqual(await done, { ok: true });
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'recording');
  assert.deepEqual(eventsOf(m).filter((e) => e.t === 'window').map((e) => e.state), ['recording', 'off', 'on', 'off', 'on']);
  await ctx.rec.shutdown();
});

test('during a call: an older binary that does not know switchWindow stops the offer, and says so once', async () => {
  const ctx = setup({ caps: { placeholder: false, switchWindow: true } });
  await picking(ctx);
  await answer(ctx, { token: 'tok-zoom' });
  const { done } = await clickDuringCall(ctx);
  FakeCaptureClient.caps = { placeholder: false, switchWindow: false };
  ctx.rec.answerWindow({ token: 'tok-meet' });
  assert.deepEqual(await done, { ok: false, code: 'UNKNOWN_COMMAND' });
  assert.equal(flashed(ctx).pop(), "This version of Call.md's recorder can't switch windows during a call yet. It keeps recording the zoom.us window.");
  assert.equal(ctx.rec.screenView().canPick, false);
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'recording');
  // The icon then offers what this capture program can do: the window alone, to pause it.
  const { pill, done: listed } = await clickDuringCall(ctx);
  assert.deepEqual([pill.kind, pill.canSwitch, pill.windows.map((w) => w.token)], ['window', false, ['tok-zoom']]);
  ctx.rec.answerWindow({ cancel: true });
  assert.deepEqual(await listed, { ok: true, changed: false });
  await ctx.rec.shutdown();
});

test('during a call: a window gone before the switch opens the picker again; other errors keep the window recorded now', async () => {
  const ctx = setup({ caps: FULL });
  await recording(ctx);
  let { done } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ token: 'tok-zoom' });
  await done;
  FakeCaptureClient.switchErrors = ['TARGET_NOT_FOUND'];
  ({ done } = await clickDuringCall(ctx));
  ctx.rec.answerWindow({ token: 'tok-meet' });
  await until(() => ctx.rec.picker && ctx.rec.picker.stale, 2000, 'the picker again');
  assert.equal(lastPill(ctx).note, 'That window is gone. Choose another one.');
  ctx.rec.answerWindow({ token: 'tok-mail' });
  await done;
  assert.equal(switches().pop().channelId, 'window:tok-mail');

  for (const [code, text] of [
    ['SWITCH_FAILED', 'Could not switch to Notes. Try again.'],
    ['NOT_RECORDING', 'Call.md could not change the window right now. It keeps recording the Google Chrome window.'],
    ['WINDOW_CAPTURE_UNSUPPORTED', 'Call.md could not record that window. It keeps recording the Google Chrome window.'],
    ['INVALID_REQUEST', 'Call.md could not change the window. It keeps recording the Google Chrome window.'],
  ]) {
    FakeCaptureClient.switchErrors = [code];
    ({ done } = await clickDuringCall(ctx));
    ctx.rec.answerWindow({ token: 'tok-notes' });
    assert.equal((await done).code, code);
    assert.equal(flashed(ctx).pop(), text);
    assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: 'Google Chrome', state: 'recording', note: null });
  }
  await ctx.rec.shutdown();
});

test('during a call: a switch that times out is taken up if the binary says window-switched later; events about the new window wait for the switch', async () => {
  const ctx = setup({ caps: FULL });
  const m = await recording(ctx);
  FakeCaptureClient.switchMode = 'hang';
  let { done } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ token: 'tok-zoom' });
  assert.equal((await done).code, 'timeout');
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'off');
  capClient().binaryManager.emit('window-switched', { sourceId: 0, channel: 'screen', channelId: 'window:tok-zoom' });
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: 'zoom.us', state: 'recording', note: null }, 'taken up after all');
  assert.deepEqual(m.info.screen.apps, ['zoom.us']);

  // Switching to a minimized window: the binary says so before it answers; it counts once the switch is done, with the new app's name.
  FakeCaptureClient.switchMode = 'ok';
  const client = capClient();
  const real = client.switchWindow.bind(client);
  client.switchWindow = async (params) => {
    client.binaryManager.emit('window-suspended', { channelId: params.channelId, reason: 'minimized' });
    return real(params);
  };
  ({ done } = await clickDuringCall(ctx));
  ctx.rec.answerWindow({ token: 'tok-notes' });
  await done;
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: 'Notes', state: 'minimized', note: null });
  assert.ok(flashed(ctx).includes("Notes is minimized. The video shows a gray card until it's back."));
  const states = eventsOf(m).filter((e) => e.t === 'window_switched' || e.t === 'window').map((e) => e.t === 'window' ? e.state : `to ${e.app}`);
  assert.deepEqual(states.slice(-2), ['to Notes', 'suspended'], 'the switch first, then the gray card');
  await ctx.rec.shutdown();
});

test('the window closed during a call: "The zoom.us window closed." with Pick another window and Keep audio only', async () => {
  const ctx = setup({ caps: FULL });
  const m = await recording(ctx);
  let { done } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ token: 'tok-zoom' });
  await done;
  capClient().emitWindow('window-closed', { reason: 'closed' });
  let pill = lastPill(ctx);
  assert.equal(pill.kind, 'window-gone');
  assert.equal(pill.text, 'The zoom.us window closed.');
  assert.deepEqual(pill.actions.map((a) => [a.id, a.label]), [
    ['pick-window', 'Pick another window'],
    ['keep-audio', 'Keep audio only'],
  ]);
  assert.equal(pill.closable, true);
  assert.equal(ctx.rec.screenView().on, false);
  // A capture program that can switch keeps the closed window's track on the gray card: pause and resume still take it.
  assert.equal(m.video, 'window');
  await ctx.rec.pause();
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'pause').pop(), ['pause', ['mic', 'system_audio', 'screen']]);
  await ctx.rec.resume();
  // Keep audio only: the question goes, the icon stays off.
  await ctx.rec.screenAction('keep');
  assert.equal(lastPill(ctx), null);
  assert.equal(m.windowPrompt, null);

  // The icon still offers a window later.
  ({ done } = await clickDuringCall(ctx));
  ctx.rec.answerWindow({ token: 'tok-meet' });
  await done;
  capClient().emitWindow('window-closed', { reason: 'closed' });
  assert.equal(lastPill(ctx).text, 'The Google Chrome window closed.');
  // Pick another window: the picker, then the switch, from the closed window's channel.
  const picked = ctx.rec.screenAction('pick');
  await until(() => ctx.rec.picker, 2000, 'the picker');
  pill = lastPill(ctx);
  assert.equal(pill.offLabel, null);
  assert.equal(pill.current, null, 'nothing is recorded now');
  ctx.rec.answerWindow({ token: 'tok-zoom' });
  await picked;
  assert.deepEqual(switches().pop(), { channelId: 'window:tok-zoom', sourceChannelId: 'window:tok-meet' });
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: 'zoom.us', state: 'recording', note: null });
  assert.equal(lastPill(ctx), null, 'the question went with the switch');
  // The x on the question keeps audio only too.
  capClient().emitWindow('window-closed', { reason: 'closed' });
  ctx.rec.dismissAsk();
  assert.equal(m.windowPrompt, null);
  assert.equal(lastPill(ctx), null);
  await ctx.rec.shutdown();
});

test('the window question waits behind the length warning, and the picker comes first while the user chooses', async () => {
  const ctx = setup({ caps: FULL });
  const m = await recording(ctx);
  let { done } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ token: 'tok-zoom' });
  await done;
  m.limit.asking = true;
  ctx.rec.renderAsk(m);
  capClient().emitWindow('window-closed', { reason: 'closed' });
  assert.equal(lastPill(ctx).kind, 'limit', 'the length warning stays');
  ctx.rec.dismissAsk();
  assert.equal(lastPill(ctx).kind, 'window-gone', 'then the window question');
  // The picker covers a question while open, and the question comes back after.
  m.limit.asking = true;
  ctx.rec.renderAsk(m);
  assert.equal(lastPill(ctx).kind, 'limit');
  ({ done } = await clickDuringCall(ctx));
  assert.equal(lastPill(ctx).kind, 'window');
  ctx.rec.answerWindow({ cancel: true });
  await done;
  assert.equal(lastPill(ctx).kind, 'limit');
  await ctx.rec.shutdown();
});

// ------------------------------------------------------ after a capture restart

/** A recording with a window, then a capture crash, waiting for the restart to settle. */
async function crashWith(ctx, setupWindows = null) {
  capClient().crash(3);
  if (setupWindows) setupWindows();
  const before = FakeCaptureClient.instances.length;
  await until(() => FakeCaptureClient.instances.length === before + 1 && ctx.rec.m && !ctx.rec.m.captureDown, 3000, 'the restart');
  await tick(30);
  return capClient();
}

test('after a capture restart the window comes back by itself: found again by app and title in the new process, with its new token', async () => {
  const ctx = setup();
  await picking(ctx);
  const m = await answer(ctx, { token: 'tok-zoom' });
  const fresh = await crashWith(ctx);
  assert.equal(startCall(fresh)[1].channels[2].channelId, 'window:tok-zoom-p2', 'the same window, with the new process token');
  assert.ok(!ctx.ui.pills.some((p) => p && p.kind === 'window' && p.mode !== 'start'), 'nobody is asked');
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: 'zoom.us', state: 'recording', note: null });
  assert.ok(flashed(ctx).includes('Back on the zoom.us window. A few seconds may be missing.'));
  assert.deepEqual(eventsOf(m).filter((e) => e.t === 'window').map((e) => e.state), ['recording', 'interrupted', 'reattached']);
  assert.equal(m.window.token, 'tok-zoom-p2');
  const since = fresh.calls.length;
  await ctx.rec.pause();
  assert.deepEqual(fresh.calls.slice(since).find((c) => c[0] === 'pause'), ['pause', ['mic', 'system_audio', 'screen']]);
  assert.deepEqual(m.info.screen, { app: 'zoom.us', recorded: true, apps: ['zoom.us'] });
  for (const t of flashed(ctx)) assert.doesNotMatch(t, /next recording|choose it again/i);
  await ctx.rec.shutdown();
});

test('after a restart: a renamed window that is its app only one is found; a minimized one keeps its gray card', async () => {
  const ctx = setup();
  await picking(ctx);
  await answer(ctx, { token: 'tok-zoom' });
  capClient().emitWindow('window-suspended', { reason: 'minimized' });
  const realStart = FakeCaptureClient.prototype.startSession;
  FakeCaptureClient.prototype.startSession = async function (cfg) {
    await realStart.call(this, cfg);
    if (this.n > 1) this.emitWindow('window-suspended', { reason: 'minimized' });
  };
  try {
    const fresh = await crashWith(ctx, () => {
      FakeCaptureClient.windows = [{ ...FAKE_WINDOWS[0], title: 'Zoom Meeting 40-Minutes' }, ...FAKE_WINDOWS.slice(1)];
    });
    assert.equal(startCall(fresh)[1].channels[2].channelId, 'window:tok-zoom-p2');
    assert.equal(ctx.rec.snapshot().meeting.screen.state, 'minimized');
    assert.equal(ctx.rec.m.window.title, 'Zoom Meeting 40-Minutes', 'remembered as it is now, in memory');
  } finally {
    FakeCaptureClient.prototype.startSession = realStart;
  }
  await ctx.rec.shutdown();
});

test('after a restart nothing matches: "The zoom.us window closed. Pick another window, or keep audio only." where a window can go in; otherwise it says so', async () => {
  // A binary with the gray card: the new process starts with it, and the controls ask.
  const ctx = setup({ caps: FULL });
  const m = await recording(ctx);
  const { done } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ token: 'tok-zoom' });
  await done;
  const fresh = await crashWith(ctx, () => {
    FakeCaptureClient.windows = FAKE_WINDOWS.slice(1);
  });
  assert.equal(startCall(fresh)[1].channels[2].channelId, 'window:none');
  const pill = lastPill(ctx);
  assert.equal(pill.text, 'The zoom.us window closed. Pick another window, or keep audio only.');
  assert.deepEqual(pill.actions.map((a) => a.label), ['Pick another window', 'Keep audio only']);
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: 'zoom.us', state: 'lost', note: null });
  assert.deepEqual(eventsOf(m).filter((e) => e.t === 'window').map((e) => e.state).slice(-2), ['interrupted', 'lost']);
  const picked = ctx.rec.screenAction('pick');
  await until(() => ctx.rec.picker, 2000, 'the picker');
  ctx.rec.answerWindow({ token: tokenOf(lastPill(ctx), 'Weekly sync - Google Meet') });
  await picked;
  assert.deepEqual(switches(fresh).pop(), { channelId: 'window:tok-meet-p2', sourceChannelId: 'window:none' });
  assert.deepEqual(m.info.screen.apps, ['zoom.us', 'Google Chrome']);
  await ctx.rec.shutdown();

  // A capture program that cannot switch: no gray card to put a window in, so the controls just say what happened.
  const old = setup();
  await picking(old);
  await answer(old, { token: 'tok-zoom' });
  await crashWith(old, () => {
    FakeCaptureClient.windows = FAKE_WINDOWS.slice(1);
  });
  assert.equal(startCall()[1].channels.length, 2);
  assert.ok(flashed(old).includes('The capture stopped for a moment and is running again. The zoom.us window closed, so the recording goes on with audio only.'));
  assert.ok(!old.ui.pills.some((p) => p && p.kind === 'window-gone'));
  assert.equal(old.rec.screenView().on, false);
  await old.rec.shutdown();
});

test('after a restart with two windows of that app and that title: no guess, the controls ask', async () => {
  const ctx = setup({ caps: FULL });
  await picking(ctx);
  await answer(ctx, { token: 'tok-meet' });
  await crashWith(ctx, () => {
    FakeCaptureClient.windows = [FAKE_WINDOWS[1], { ...FAKE_WINDOWS[1], token: 'tok-meet-twin' }];
  });
  assert.equal(startCall()[1].channels[2].channelId, 'window:none');
  assert.equal(lastPill(ctx).text, 'Call.md could not tell which Google Chrome window to record. Pick one, or keep audio only.');
  assert.equal(lastPill(ctx).actions[0].label, 'Pick a window');
  await ctx.rec.shutdown();
});

test('after a restart, a screen turned off stays off: no window is brought back', async () => {
  const full = setup({ caps: FULL });
  const m1 = await recording(full);
  let pick = await clickDuringCall(full);
  full.rec.answerWindow({ token: 'tok-zoom' });
  await pick.done;
  pick = await clickDuringCall(full);
  full.rec.answerWindow({ audioOnly: true });
  await pick.done;
  assert.equal(m1.windowOff, true);
  const next = await crashWith(full);
  assert.equal(startCall(next)[1].channels[2].channelId, 'window:none', 'the gray card again, no window');
  assert.equal(m1.windowOff, false);
  assert.equal(m1.window, null);
  assert.equal(full.rec.snapshot().meeting.screen.state, 'off');
  await full.rec.shutdown();

  const ctx = setup({ caps: { placeholder: false, switchWindow: true } });
  await picking(ctx);
  const m = await answer(ctx, { token: 'tok-zoom' });
  const { done } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ audioOnly: true });
  await done;
  assert.equal(m.screenPaused, true);
  const fresh = await crashWith(ctx);
  assert.equal(startCall(fresh)[1].channels.length, 2, 'the new process records audio only');
  assert.equal(m.window, null);
  assert.equal(m.screenPaused, false);
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'off');
  await ctx.rec.shutdown();
});

// ------------------------------------------------------------- privacy

test('a window title never leaves the controls: not in info.json, events.jsonl, any saved file, the log, the state or the CLI output, even the remembered window', async () => {
  const SECRET = 'Q3 layoffs - private (Zoom)';
  const SECRET2 = 'Offer letter - Dana (draft)';
  const ctx = setup({ caps: FULL });
  FakeCaptureClient.windows = [{ ...FAKE_WINDOWS[0], title: SECRET }, { ...FAKE_WINDOWS[1], title: SECRET2 }, ...FAKE_WINDOWS.slice(2)];
  // Picked with the screen icon before the call: remembered in memory, by its title too.
  const before = ctx.rec.screenClick();
  await until(() => ctx.rec.picker, 2000, 'the picker before the call');
  assert.ok(JSON.stringify(lastPill(ctx)).includes(SECRET), 'the picker on the controls shows it');
  ctx.rec.answerWindow({ token: tokenOf(lastPill(ctx), SECRET) });
  await before;
  assert.equal(ctx.rec.next.title, SECRET, 'in memory only');
  ctx.rec.start({ title: 'Board sync' });
  await ctx.rec.startPromise;
  const m = ctx.rec.m;
  assert.equal(m.window.title, SECRET, 'the window being recorded, in memory only');
  await ctx.rec.refreshWindows();
  const client = capClient();
  client.emitWindow('window-suspended', { reason: 'minimized' });
  client.emitWindow('window-resumed');
  await ctx.rec.pause();
  await ctx.rec.resume();
  // Switched during the call, then the capture restarts and the window comes back by its title.
  const { done } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ token: tokenOf(lastPill(ctx), SECRET2) });
  await done;
  assert.equal(m.window.title, SECRET2);
  await crashWith(ctx);
  assert.equal(ctx.rec.m.window.title, SECRET2, 'found again by its title after the restart');
  assert.equal(startCall()[1].channels[2].channelId, 'window:tok-meet-p3');
  capClient().emitWindow('window-closed', { reason: 'closed' });
  await ctx.rec.screenAction('keep');
  const dir = m.dir;
  await ctx.rec.stop('user');
  await tick(50);

  const everything = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else everything.push([p, fs.readFileSync(p, 'utf8')]);
    }
  };
  walk(ctx.dataDir);
  assert.ok(everything.some(([p]) => p === path.join(dir, 'info.json')));
  assert.ok(everything.some(([p]) => p === path.join(dir, 'events.jsonl')));
  assert.ok(everything.some(([p]) => p.endsWith('state.json')));
  assert.ok(everything.some(([p]) => p.endsWith('settings.json')));
  for (const secret of [SECRET, SECRET2]) {
    for (const [p, text] of everything) assert.ok(!text.includes(secret), `${path.relative(ctx.dataDir, p)} holds a window title`);
  }
  for (const t of ['Inbox (3) - Gmail', 'Réunion salaires 2027']) assert.ok(!everything.some(([, text]) => text.includes(t)), 'no title from the list either');
  assert.deepEqual(store.readJson(path.join(dir, 'info.json')).screen, { app: 'zoom.us', recorded: true, apps: ['zoom.us', 'Google Chrome'] });
  assert.deepEqual(
    eventsOf({ dir })
      .filter((e) => e.t === 'window_switched')
      .map((e) => Object.keys(e).sort().join()),
    ['app,t,ts'],
    'a switch says the app name only'
  );
  const shared = { logs: ctx.logs, states: ctx.ui.states, flashes: ctx.ui.flashes, notes: ctx.notes };
  for (const secret of [SECRET, SECRET2]) {
    for (const [what, list] of Object.entries(shared)) assert.ok(!JSON.stringify(list).includes(secret), `${what} hold a window title`);
    for (const c of FakeCaptureClient.instances.flatMap((x) => x.calls)) assert.ok(!JSON.stringify(c).includes(secret), 'the channels and commands sent to the capture program');
    assert.ok(!JSON.stringify(ctx.state.sessionConfig).includes(secret), 'the capture session VideoDB makes');
    assert.ok(!JSON.stringify(ctx.rec.screenView()).includes(secret), 'the screen icon and the menus');
  }
  assert.equal(ctx.rec.m, null);

  // The CLI reads the same files: status (from state.json), the meetings, one meeting, its transcript and the live feed.
  const run = (args) => {
    const r = spawnSync(process.execPath, [CLI, ...args, '--data', ctx.dataDir], {
      encoding: 'utf8',
      env: { ...process.env, CALL_MD_DATA: '', CLAUDE_PLUGIN_DATA: '', CALL_MD_MEETINGS_DIR: ctx.meetingsDir },
      timeout: 20_000,
    });
    return `${r.stdout}${r.stderr}`;
  };
  const outputs = {};
  for (const args of [['status'], ['status', '--json'], ['meetings', '--json'], ['show', 'latest', '--json'], ['live', '--meeting', 'latest', '--json'], ['coach', '--meeting', 'latest']]) {
    const out = run(args);
    outputs[args.join(' ')] = out;
    for (const secret of [SECRET, SECRET2]) assert.ok(!out.includes(secret), `${args.join(' ')} prints a window title`);
  }
  // They did read this meeting: its title and its windows' apps are there.
  assert.match(outputs['meetings --json'], /Board sync/);
  assert.match(outputs['show latest --json'], /"apps": ?\[\s*"zoom\.us",\s*"Google Chrome"\s*\]/);
  assert.match(outputs['status --json'], /"last_meeting"/);
  await ctx.rec.shutdown();
});

// ------------------------------------------------------------- the review

test('a window recorded and no export from VideoDB: the mixed recording is made from the two audio streams, the window stream left out, and the review says Listen with the window lane', async () => {
  const ctx = setup();
  // The session lists the window's video stream with the two audio streams; VideoDB makes no export of its own.
  ctx.state.rtstreams = [ctx.state.stream('rts-mic', 'mic:default'), ctx.state.stream('rts-sys', 'system_audio:default'), ctx.state.stream('rts-win', 'window:tok-zoom')];
  await picking(ctx);
  const m = await answer(ctx, { token: 'tok-zoom' });
  assert.deepEqual(m.info.screen, { app: 'zoom.us', recorded: true, apps: ['zoom.us'] });
  await tick(100);
  await ctx.rec.stop('user');
  // VideoDB finishes the audio a moment after the stop; each export is as long as the meeting.
  await until(() => ctx.state.exportCalls.length >= 2, 1000, 'a look at each audio stream');
  const info = store.readJson(path.join(m.dir, 'info.json'));
  const lengthSec = (Date.parse(info.ended_at) - Date.parse(info.started_at)) / 1000;
  ctx.state.exportDurations = { 'rts-mic': lengthSec, 'rts-sys': lengthSec, 'rts-win': lengthSec };
  ctx.state.streamExport = 'ready';
  await until(() => (store.readJson(path.join(m.dir, 'info.json')).export || {}).status === 'ready', 3000, 'the mixed recording');
  const exp = store.readJson(path.join(m.dir, 'info.json')).export;
  assert.equal(exp.source, 'mix');
  assert.deepEqual(exp.tracks.map((t) => [t.rtstream_id, t.side]), [
    ['rts-mic', 'me'],
    ['rts-sys', 'them'],
  ]);
  assert.ok(!ctx.state.exportCalls.some((c) => c.id === 'rts-win'), 'the window stream is never exported for the mix');
  assert.equal(ctx.state.renders.length, 1);
  const model = R.buildReview(R.loadMeeting(m.dir));
  assert.equal(model.windowRecorded, true);
  assert.equal(model.video, false, 'the mix is the audio over a card');
  const page = renderFixture(R.buildReview(R.loadMeeting(m.dir)));
  assert.match(page, /Listen to the recording/);
  assert.doesNotMatch(page, /Watch the recording/);
  assert.ok(!JSON.stringify(ctx.logs).includes('Zoom Meeting'), 'no window title in the log');
  await ctx.rec.shutdown();
});

test('the review offers to watch a recording with a window, marks where it showed a gray card, and where it moved to another window', () => {
  const t0 = Date.parse('2026-10-31T10:00:00Z');
  const at = (sec) => t0 + sec * 1000;
  const raw = (screen, extra = []) => ({
    info: {
      meeting_id: 'm1',
      title: 'Design review',
      status: 'complete',
      started_at: new Date(t0).toISOString(),
      ended_at: new Date(at(600)).toISOString(),
      duration_sec: 540,
      capture_session_id: 'cap-1',
      export: { status: 'ready', player_url: 'https://console.videodb.io/player?url=x' },
      ...(screen ? { screen } : {}),
    },
    events: [
      { t: 'started', ts: t0 },
      { t: 'window', ts: t0, state: 'recording' },
      { t: 'transcript', ts: at(10), src: 'me', text: 'Hello there.', start: at(5), end: at(10) },
      { t: 'window', ts: at(100), state: 'suspended', reason: 'minimized' },
      { t: 'window', ts: at(160), state: 'resumed' },
      { t: 'paused', ts: at(200) },
      { t: 'resumed', ts: at(260) },
      { t: 'window', ts: at(300), state: 'suspended', reason: 'app_hidden' },
      ...extra,
      { t: 'ended', ts: at(600), duration_sec: 540 },
    ],
    summary: '',
    coach: null,
  });
  const watch = R.buildReview(raw({ app: 'zoom.us', recorded: true }));
  assert.equal(watch.video, true);
  assert.deepEqual(watch.windowAway, [
    { from: 100, to: 160, reason: 'minimized', app: 'zoom.us' },
    { from: 240, to: 540, reason: 'app_hidden', app: 'zoom.us' },
  ], 'in recording time: the pause is left out, and a stretch open at the end runs to the end');
  assert.deepEqual(watch.windowChanges, []);
  const html = renderFixture(watch);
  assert.match(html, /Watch the recording/);
  assert.doesNotMatch(html, /Listen to the recording/);
  assert.match(html, /class="lane-name">Window</);
  assert.equal((html.match(/class="away"/g) || []).length, 2);
  assert.match(html, /zoom\.us was minimized for 1m, from 1:40\. The recording shows a gray card here\./);
  assert.match(html, /Window hidden/);
  assert.match(html, /zoom\.us was minimized or hidden 2 times, 6m in all\. The recording shows a gray card there\./);
  assert.match(R.renderCoachMarkdown(watch), /\[Watch in the VideoDB player\]/);

  // No window recorded: Listen, even when the export holds the gray card (no info.screen), or when the window failed.
  for (const listen of [R.buildReview(raw(null)), R.buildReview(raw({ app: 'zoom.us', recorded: false, apps: [] }))]) {
    assert.equal(listen.video, false);
    assert.deepEqual(listen.windowAway, []);
    assert.deepEqual(listen.windowChanges, []);
    const page = renderFixture(listen);
    assert.match(page, /Listen to the recording/);
    assert.doesNotMatch(page, /class="away"|class="moved"|lane-name">Window</);
    assert.match(R.renderCoachMarkdown(listen), /\[Listen in the VideoDB player\]/);
  }
  // A window closed or lost ends its gray-card stretch.
  const closed = R.buildReview(raw({ app: 'zoom.us', recorded: true }, [{ t: 'window', ts: at(400), state: 'closed', reason: 'closed' }]));
  assert.deepEqual(closed.windowAway[1], { from: 240, to: 340, reason: 'app_hidden', app: 'zoom.us' });

  // Switched windows and the screen off: marks on the lane, app names only, and a line under the tape.
  const moved = R.buildReview(
    raw({ app: 'zoom.us', recorded: true, apps: ['zoom.us', 'Google Chrome'] }, [
      { t: 'window_switched', ts: at(420), app: 'Google Chrome' },
      { t: 'window', ts: at(450), state: 'suspended', reason: 'minimized' },
      { t: 'window', ts: at(480), state: 'resumed' },
      { t: 'window', ts: at(500), state: 'off' },
    ])
  );
  assert.deepEqual(moved.windowChanges, [{ at: 360, app: 'Google Chrome' }]);
  assert.deepEqual(
    moved.windowAway.map((s) => [s.from, s.to, s.reason, s.app]),
    [
      [100, 160, 'minimized', 'zoom.us'],
      [240, 360, 'app_hidden', 'zoom.us'],
      [390, 420, 'minimized', 'Google Chrome'],
      [440, 540, 'off', null],
    ],
    'a switch ends the old window stretch; each stretch names its own app'
  );
  const page = renderFixture(moved);
  assert.equal((page.match(/class="moved"/g) || []).length, 1);
  assert.match(page, /At 6:00 the recording moved to the Google Chrome window\./);
  assert.match(page, /The recording moved to the Google Chrome window at 6:00\./);
  assert.match(page, /Window changed/);
  assert.match(page, /The screen was off for 1m 40s, from 7:20\. The recording shows a gray card here\./);
  assert.match(page, /The window was minimized or hidden 3 times, 3m 30s in all\. The recording shows a gray card there\. The screen was off once, 1m 40s in all\./);
  // The screen turned off by pausing its track (no setWindowEnabled) shows the last picture; a window turned on minimized or hidden is "minimized or hidden".
  const frozen = R.buildReview(
    raw({ app: 'zoom.us', recorded: true }, [
      { t: 'window', ts: at(420), state: 'off', frozen: true },
      { t: 'window', ts: at(450), state: 'on' },
      { t: 'window', ts: at(450), state: 'suspended', reason: 'away' },
      { t: 'window', ts: at(480), state: 'resumed' },
    ])
  );
  const frozenPage = renderFixture(frozen);
  assert.match(frozenPage, /The screen was off for 30s, from 6:00\. The recording shows the last picture here\./);
  assert.match(frozenPage, /zoom\.us was minimized or hidden for 30s, from 6:30\. The recording shows a gray card here\./);
  assert.doesNotMatch(page, /[\u2014]/);
  // Started with the gray card, then a window picked mid-call: the gray stretch before it is marked as the screen off.
  const late = R.buildReview({
    ...raw({ app: 'Notes', recorded: true, apps: ['Notes'] }),
    events: [
      { t: 'started', ts: t0 },
      { t: 'window', ts: t0, state: 'off' },
      { t: 'window_switched', ts: at(60), app: 'Notes' },
      { t: 'ended', ts: at(600), duration_sec: 600 },
    ],
  });
  assert.deepEqual(late.windowAway.map((s) => [s.from, s.to, s.reason]), [[0, 60, 'off']]);
  assert.deepEqual(late.windowChanges, [{ at: 60, app: 'Notes' }]);
  // VideoDB made no export of its own and Call.md mixed the audio: the link is Listen, the window lane stays.
  const mixed = raw({ app: 'zoom.us', recorded: true });
  mixed.info.export = { status: 'ready', source: 'mix', player_url: 'https://console.videodb.io/player?url=mix', stream_url: 'https://s.example/mix.m3u8', length_sec: 540, tracks: [] };
  const mix = R.buildReview(mixed);
  assert.equal(mix.video, false);
  assert.equal(mix.windowRecorded, true);
  assert.equal(mix.windowAway.length, 2);
  const mixPage = renderFixture(mix);
  assert.match(mixPage, /Listen to the recording/);
  assert.doesNotMatch(mixPage, /Watch the recording/);
  assert.match(mixPage, /class="lane-name">Window</);
  assert.match(R.renderCoachMarkdown(mix), /\[Listen in the VideoDB player\]/);
});

// -------------------------------------------------------------- the menus

test('no Screen ▸ in the menus: the screen is chosen on the controls', () => {
  const base = { status: 'idle', signedIn: true, widgetVisible: true, captions: true, keys: {}, muted: { me: false, them: false } };
  const items = (menu, s) => flatItems(menu(s)).filter((i) => /^screen-/.test(i.action || '') || /^Screen: /.test(i.label || '')).map((i) => i.label);
  for (const menu of [trayMenu, controlsMenu]) {
    for (const s of [base, { ...base, screen: { available: true, on: false } }, { ...base, status: 'recording', screen: { available: true, live: true, on: true, canOff: true } }]) {
      assert.deepEqual(items(menu, s), [], `${s.status}: no screen items`);
    }
  }
});

test('the display chosen last is remembered: the next recordings and a restart record it, and the main display when it is gone', async () => {
  const ctx = setup({ caps: FULL, screenDefault: 'display' });
  FakeCaptureClient.displays = [
    { id: 'display:1', name: 'Built-in' },
    { id: 'display:2', name: 'Studio' },
  ];
  // The chooser before a call, answered as its buttons do: a display, or Audio only.
  const choose = async (choice) => {
    const pending = ctx.rec.screenClick();
    await until(() => ctx.rec.picker && !ctx.rec.picker.loading, 2000, 'the chooser');
    assert.equal(ctx.rec.answerWindow(choice).ok, true);
    return pending;
  };
  assert.deepEqual(await choose({ display: 'display:2' }), { ok: true, on: true, display: 2 });
  assert.deepEqual(loadSettings(ctx.settingsFile).display_last, { id: 'display:2', name: 'Studio', index: 2 }, 'kept in settings, so it outlives the recording and a restart');
  // After the recording the one-off choice is gone, and the remembered display is what comes next.
  ctx.rec.next = null;
  assert.equal(ctx.rec.screenView().display, 2);
  const d = ctx.rec.defaultDisplay().display;
  assert.equal(d.id, 'display:2');
  assert.equal(d.remembered, true, 'capture.js falls back to its name, then the main display, when it is not connected');
  // Unplugged: with one display connected, the main one shows and is what a recording uses; plugged back, it returns.
  ctx.rec.d.displayCount = () => 1;
  assert.equal(ctx.rec.screenView().display, 1);
  assert.equal(ctx.rec.defaultDisplay().display.main, true);
  ctx.rec.d.displayCount = () => 2;
  assert.equal(ctx.rec.screenView().display, 2);
  delete ctx.rec.d.displayCount;
  // Audio only is for one recording: the remembered display stays.
  assert.deepEqual(await choose({ audioOnly: true }), { ok: true, on: false });
  assert.deepEqual(loadSettings(ctx.settingsFile).display_last, { id: 'display:2', name: 'Studio', index: 2 });
  // Choosing the main display forgets the other one.
  assert.deepEqual(await choose({ display: 'display:1' }), { ok: true, on: true, display: 1 });
  assert.equal(loadSettings(ctx.settingsFile).display_last, null);
  ctx.rec.next = null;
  assert.equal(ctx.rec.screenView().display, 1);
  await ctx.rec.shutdown();
});

// ---------------------------------------------------------- telling people

test('the recording notice says "and my screen" while a window is recorded, and turning the screen on later does not show the card again', async () => {
  const consent = require('../lib/consent');
  const notices = (c) => c.ui.flashes.filter((f) => f && f.kind === 'notice');
  const copyTitle = (line) => `Copy "${line}" for the meeting chat`;
  // A window from the start: the card's line names the screen, and so does Copy (main.js asks screenRecorded).
  const ctx = setup({ caps: FULL });
  await picking(ctx);
  await answer(ctx, { token: 'tok-zoom' });
  assert.equal(notices(ctx).length, 1);
  assert.equal(notices(ctx)[0].actions[0].title, copyTitle(consent.recordingNotice({ screen: true })));
  assert.equal(consent.recordingNotice({ screen: true }), "I'm recording this call and my screen with Call.md for notes.");
  assert.equal(ctx.rec.screenRecorded(), true);
  const { done: off } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ audioOnly: true });
  await off;
  assert.equal(ctx.rec.screenRecorded(), false, 'turned off: the plain line again');
  await ctx.rec.shutdown();

  // Started with the gray card: the plain line. A window turned on during the call changes nothing else: no second card.
  const late = setup({ caps: FULL });
  await recording(late);
  assert.equal(notices(late).length, 1);
  assert.equal(notices(late)[0].actions[0].title, copyTitle(consent.RECORDING_NOTICE));
  assert.equal(late.rec.screenRecorded(), false, 'the gray card is not the screen');
  const { done } = await clickDuringCall(late);
  late.rec.answerWindow({ token: 'tok-zoom' });
  await done;
  assert.equal(notices(late).length, 1, 'no second card');
  assert.equal(late.rec.screenRecorded(), true, 'Copy from here on names the screen');
  await late.rec.shutdown();
});

// ------------------------------------------- a release that records no window

test('recording a window is switched on or off in one place, and a release with it off says nothing about windows [REL-11]', () => {
  const release = require('../lib/release.json');
  const { WINDOW_RECORDING } = require('../lib/capture');
  assert.equal(typeof release.window_recording, 'boolean');
  assert.equal(WINDOW_RECORDING, release.window_recording, 'the recorder follows the file');
  for (const platform of ['darwin', 'win32']) {
    assert.deepEqual(windowSupport({ platform, shipped: false }), { available: false, reason: 'not_shipped', text: null }, 'nothing is said about windows');
    // Without a word from the caller, the file decides.
    assert.equal(windowSupport({ platform }).reason === 'not_shipped', !release.window_recording);
  }
  assert.equal(windowSupport({ platform: 'darwin', shipped: true }).available, true, 'the switch alone decides');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'recorder.js'), 'utf8');
  assert.doesNotMatch(src.match(/not_shipped: '([^']+)'/)[1], /window|screen|yet|soon/i, 'the line promises nothing');
});

test('with the switch off on a Mac: no screen icon, no menu entries, and the capture is never asked about windows, even one that could record them [REL-08]', async () => {
  const ctx = setup({ windowRecording: false, caps: { placeholder: true, switchWindow: true, setWindowEnabled: true } });
  assert.equal(ctx.rec.windowShipped(), false);
  assert.equal(ctx.rec.windowAvailable(), false);
  assert.deepEqual(ctx.rec.screenView(), { available: false });
  const base = { status: 'idle', signedIn: true, widgetVisible: true, captions: true, keys: {}, muted: { me: false, them: false }, screen: ctx.rec.screenView() };
  for (const menu of [trayMenu, controlsMenu]) assert.deepEqual(flatItems(menu(base)).filter((i) => /^screen-/.test(i.action || '')), []);
  assert.deepEqual(await ctx.rec.screenClick(), { ok: false, message: 'Audio only in this version.' });
  assert.equal(FakeCaptureClient.instances.length, 0, 'no capture process is started for a list');

  ctx.rec.start({ title: 'Audio only' });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  const client = capClient();
  assert.ok(!client.calls.some((c) => c[0] === 'command' && /window/i.test(c[1])), 'getWindows is never sent');
  const started = client.calls.find((c) => c[0] === 'start')[1];
  assert.deepEqual(started.channels.map((c) => c.type), ['audio', 'audio'], 'the microphone and the computer sound: no gray card, no window');
  assert.equal(ctx.rec.snapshot().meeting.screen, null);
  assert.deepEqual(ctx.rec.screenView(), { available: false }, 'no icon during the call either');
  assert.equal(loadSettings(ctx.settingsFile).window_support, DEFAULT_SETTINGS.window_support, 'nothing is noted about this capture program');
  await ctx.rec.stop('user');
  await recording(ctx);
  await ctx.rec.shutdown();
});

test('with the switch off, start --window records audio only and says so in one plain line, on any computer [REL-09]', async () => {
  for (const platform of ['darwin', 'win32']) {
    const ctx = setup({ windowRecording: false, platform });
    ctx.rec.start({ title: 'Asked for a window', window: true });
    await ctx.rec.startPromise;
    assert.equal(ctx.rec.status, 'recording');
    assert.ok(!capClient().calls.some((c) => c[0] === 'command' && /window/i.test(c[1])));
    assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: null, state: 'audio_only', note: 'not_shipped' });
    assert.ok(flashed(ctx).includes('Audio only in this version.'));
    assert.equal(ctx.rec.snapshot().choosing_window, false, 'no picker waits for anyone');
    await ctx.rec.stop('user');
    await recording(ctx);
    await ctx.rec.shutdown();
  }
});


test('call windows come first in their own section, then every other window; the app chosen last time leads each', () => {
  const windows = Picker.cleanWindows([
    { channelId: 'window:a', appName: 'Notes', title: 'Agenda', bundleId: 'com.apple.Notes' },
    { channelId: 'window:b', appName: 'Google Chrome', title: 'Meet – Design review', bundleId: 'com.google.Chrome' },
    { channelId: 'window:c', appName: 'zoom.us', title: 'Zoom Meeting', bundleId: 'us.zoom.xos' },
    { channelId: 'window:d', appName: 'Google Chrome', title: 'Inbox', bundleId: 'com.google.Chrome' },
    { channelId: 'window:e', appName: 'Slack', title: 'Huddle in #design', bundleId: 'com.tinyspeck.slackmacgap' },
  ]);
  const s = Picker.sections(windows);
  assert.deepEqual(s.map((g) => [g.app, g.call, g.windows.map((w) => w.token)]), [
    ['Call windows', true, ['b', 'c', 'e']],
    ['Other windows', false, ['a', 'd']],
  ]);
  assert.deepEqual(Picker.sections(windows, { lastApp: 'zoom.us' })[0].windows.map((w) => w.token), ['c', 'b', 'e']);
  // No call window: one section, without a heading.
  const plain = Picker.sections(windows.filter((w) => !Picker.isCall(w)));
  assert.deepEqual(plain.map((g) => g.app), [null]);
  // The search narrows both sections; arrow keys and the selection work on them as on groups.
  assert.deepEqual(Picker.visible(Picker.sections(windows, { query: 'chrome' })).map((w) => w.token), ['b', 'd']);
  assert.equal(Picker.preselectCall(windows, null), 'b');
  assert.equal(Picker.preselectCall(windows, 'Notes'), 'a');
});

test('Slack, Discord and WhatsApp windows are call windows: listed first and marked Call, as Zoom and Teams windows are', () => {
  const windows = Picker.cleanWindows([
    { channelId: 'window:a', appName: 'Notes', title: 'Agenda', bundleId: 'com.apple.Notes' },
    { channelId: 'window:b', appName: 'Slack', title: 'design (Channel) - Acme', bundleId: 'com.tinyspeck.slackmacgap' },
    { channelId: 'window:c', appName: 'Google Chrome', title: 'Inbox', bundleId: 'com.google.Chrome' },
    { channelId: 'window:d', appName: 'Discord', title: 'Friends', bundleId: 'com.hnc.Discord' },
    { channelId: 'window:e', appName: 'WhatsApp', title: 'WhatsApp', bundleId: 'net.whatsapp.WhatsApp' },
    { channelId: 'window:f', appName: 'zoom.us', title: 'Zoom Workplace', bundleId: 'us.zoom.xos' },
    { channelId: 'window:g', appName: 'Microsoft Teams', title: 'Chat', bundleId: 'com.microsoft.teams2' },
  ]);
  assert.deepEqual(Picker.sections(windows).map((g) => [g.app, g.call, g.windows.map((w) => w.token)]), [
    ['Call windows', true, ['b', 'd', 'e', 'f', 'g']],
    ['Other windows', false, ['a', 'c']],
  ]);
  assert.equal(Picker.preselectCall(windows, null), 'b');
  // By the app's name alone (a list without bundle ids), and by the bundle id alone, in any case.
  for (const app of ['Slack', 'Discord', 'WhatsApp', 'Skype', 'FaceTime', 'Webex']) assert.equal(Picker.isCall({ app, title: '' }), true, app);
  for (const bundleId of ['com.tinyspeck.slackmacgap', 'com.hnc.Discord', 'net.whatsapp.WhatsApp', 'desktop.WhatsApp', 'com.apple.FaceTime', 'com.skype.skype', 'Cisco-Systems.Spark']) assert.equal(Picker.isCall({ app: 'App', title: '', bundleId }), true, bundleId);
  // Not by a name or a title that only contains one.
  assert.equal(Picker.isCall({ app: 'Slackline', title: 'Notes on Discord', bundleId: 'com.example.slackline' }), false);
});

test('the chooser knows every call app the call card knows, other than the browsers, by name and by bundle id', () => {
  // picker.js loads in the controls' page too, so it keeps its own list (CALL_BUNDLES, CALL_APPS) apart from
  // lib/callcard.js APPS. A call app added there and not here fails this test.
  const callApps = APPS.filter(([, info]) => !info.browser);
  assert.ok(callApps.length >= 8, 'the call card lists its call apps');
  // A bundle id as macOS writes one: not a Windows file name (zoom.exe) or package family (name_publisher), nor a bare name.
  const bundleIds = (ids) => ids.filter((id) => id.includes('.') && !id.endsWith('.exe') && !id.includes('_'));
  for (const [ids, info] of callApps) {
    assert.equal(Picker.isCall({ app: info.name, title: '' }), true, `${info.name} by name`);
    for (const bundleId of bundleIds(ids)) assert.equal(Picker.isCall({ app: 'App', title: '', bundleId }), true, `${info.name} by ${bundleId}`);
  }
  // A browser is a call window by its tab's title only.
  for (const [ids, info] of APPS.filter(([, i]) => i.browser)) assert.equal(Picker.isCall({ app: info.name, title: 'Inbox', bundleId: ids[0] }), false, info.name);
});


test('before a call: the chooser offers a whole display too; the pick records that display, which stays until the call ends', async () => {
  const ctx = setup();
  FakeCaptureClient.displays = [
    { id: 'display:1', name: 'Built-in Retina Display' },
    { id: 'display:2', name: 'DELL U2723QE' },
  ];
  const pending = ctx.rec.screenClick();
  await until(() => ctx.rec.picker && ctx.rec.picker.mode === 'next', 2000, 'the chooser before the call');
  const pill = lastPill(ctx);
  assert.deepEqual(pill.displays, [
    { id: 'display:1', name: 'Built-in Retina Display', index: 1 },
    { id: 'display:2', name: 'DELL U2723QE', index: 2 },
  ]);
  assert.equal(ctx.rec.answerWindow({ display: 'display:9' }).ok, false, 'a display not listed is refused');
  assert.equal(ctx.rec.answerWindow({ display: 'display:2' }).ok, true);
  assert.deepEqual(await pending, { ok: true, on: true, display: 2 });
  assert.deepEqual(ctx.rec.screenView(), { available: true, live: false, state: 'next', app: 'Display 2', display: 2, label: 'DELL U2723QE', on: true, canOff: true, canPick: true });

  // The recording records the whole display as its video, found by its id in its own capture process.
  const m = await recording(ctx);
  const video = startCall()[1].channels.find((c) => c.type === 'video');
  assert.equal(video.channelId, 'display:2');
  assert.equal(video.isPrimary, true);
  assert.equal(ctx.rec.screenView().display, 2);
  assert.equal(ctx.rec.screenView().state, 'recording');
  assert.equal(ctx.rec.screenRecorded(), true, 'the recording notice says the screen is recorded');
  // During the call the display stays: the screen icon says so instead of opening the window list.
  assert.deepEqual(await ctx.rec.screenClick(), { ok: false, note: 'The display stays until the call ends. Change it before the next one.' });
  assert.equal(ctx.rec.screenView().canOff, false);
  assert.deepEqual(m.info.screen, { app: 'Display 2', recorded: true, apps: ['Display 2'] });
  await ctx.rec.stop('user');
  assert.equal(ctx.rec.screenView().on, false, 'off again after the recording');
  await ctx.rec.shutdown();
});

test('during a call the screen icon pauses a display: its track pauses while both audio sides and the time keep going, and a second click records it again', async () => {
  const ctx = setup({ screenDefault: 'display' });
  FakeCaptureClient.displays = [
    { id: 'display:1', name: 'Built-in Retina Display' },
    { id: 'display:2', name: 'DELL U2723QE' },
  ];
  const m = await recording(ctx);
  assert.equal(m.video, 'display');
  const view = ctx.rec.screenView();
  assert.deepEqual([view.state, view.display, view.label, view.paused], ['recording', 1, 'Built-in Display', undefined]);
  assert.deepEqual(Picker.screenIcon(view), { kind: 'display', paused: false, label: 'Built-in Display', tip: 'Pause recording the display', opens: true, click: 'pause' });
  const before = m.clock.elapsedMs(Date.now());

  assert.deepEqual(await ctx.rec.pauseDisplay(true), { ok: true, paused: true });
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'pause'), [['pause', ['screen']]], 'only the picture: the microphone and their audio keep recording');
  assert.equal(m.captureOn.screen, false);
  assert.deepEqual([m.captureOn.me, m.captureOn.them, m.paused, ctx.rec.status], [true, true, false, 'recording']);
  assert.ok(m.clock.elapsedMs(Date.now()) >= before, 'the time runs on');
  assert.deepEqual(ctx.rec.snapshot().meeting.screen, { app: 'Display 1', state: 'paused', note: null });
  assert.deepEqual(Picker.screenIcon(ctx.rec.screenView()), { kind: 'display', paused: true, label: 'Built-in Display', tip: 'Display paused · click to record it again', opens: false, click: 'resume' });
  assert.equal(flashed(ctx).pop(), 'Display paused. Your microphone and their audio keep recording.');
  assert.deepEqual(await ctx.rec.pauseDisplay(true), { ok: true, paused: true }, 'twice is once');
  assert.equal(capClient().calls.filter((c) => c[0] === 'pause').length, 1);

  // Pausing and resuming the whole recording leaves the display paused.
  await ctx.rec.pause();
  await ctx.rec.resume();
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'resume').pop(), ['resume', ['mic', 'system_audio']]);
  assert.equal(m.captureOn.screen, false);

  assert.deepEqual(await ctx.rec.pauseDisplay(false), { ok: true, paused: false });
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'resume').pop(), ['resume', ['screen']]);
  assert.equal(m.captureOn.screen, true);
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'recording');
  assert.equal(flashed(ctx).pop(), 'Recording the display again.');
  // events.jsonl, as for a window: the screen off (the last picture) and on, so the review says where it was off.
  const shown = eventsOf(m).filter((e) => e.t === 'window').map(({ ts, ...e }) => e);
  assert.deepEqual(shown, [{ t: 'window', state: 'recording' }, { t: 'window', state: 'off', frozen: true }, { t: 'window', state: 'on' }]);
  const away = R.windowAway(eventsOf(m), m.startedAt, Date.now());
  assert.deepEqual(away.map((a) => [a.reason, a.frozen]), [['off', true]]);
  await ctx.rec.stop('user');
  assert.equal(capClient().calls.some((c) => c[0] === 'start' && c[1].channels.length !== 3), false, 'one recording: nothing restarted');
  await ctx.rec.shutdown();
});

test('only a recorded display pauses from the screen icon: a window, audio only, or no recording says so', async () => {
  const ctx = setup({ caps: FULL });
  assert.equal((await ctx.rec.pauseDisplay(true)).ok, false, 'nothing is recording');
  await picking(ctx);
  await answer(ctx, { token: 'tok-zoom' });
  assert.deepEqual(await ctx.rec.pauseDisplay(true), { ok: false, message: 'No display is being recorded.' });
  assert.equal(capClient().calls.some((c) => c[0] === 'pause'), false);
  await ctx.rec.shutdown();
});

test('a display that is gone by the start: the call records audio only and says why', async () => {
  const ctx = setup();
  FakeCaptureClient.displays = [{ id: 'display:2', name: 'DELL U2723QE' }];
  const pending = ctx.rec.screenClick();
  await until(() => ctx.rec.picker, 2000, 'the chooser');
  ctx.rec.answerWindow({ display: 'display:2' });
  await pending;
  FakeCaptureClient.displays = []; // unplugged before the start
  await recording(ctx);
  assert.equal(startCall()[1].channels.length, 2, 'audio only');
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'audio_only');
  await ctx.rec.shutdown();
});

test('the screen button again closes the chooser, as Cancel does; while a recording starts it shows the chooser again instead', async () => {
  const ctx = setup();
  const first = ctx.rec.screenClick();
  await until(() => ctx.rec.picker && ctx.rec.picker.mode === 'next', 2000, 'the chooser before the call');
  assert.deepEqual(await ctx.rec.screenClick(), { ok: true, closed: true });
  assert.deepEqual(await first, { ok: true, on: false });
  assert.equal(ctx.rec.picker, null);
  assert.equal(ctx.rec.screenView().on, false, 'nothing was chosen');
  await ctx.rec.shutdown();
});


test('the chooser opens at once with the last lists, marked as loading, and follows the fresh list', async () => {
  const ctx = setup();
  const first = ctx.rec.screenClick();
  await until(() => ctx.rec.picker && !ctx.rec.picker.loading, 2000, 'the first lists');
  ctx.rec.answerWindow({ cancel: true });
  await first;
  await ctx.rec.dropLister(); // as after 90 s: the next click starts a new process
  const second = ctx.rec.screenClick();
  await until(() => ctx.rec.picker, 2000, 'the chooser again');
  const shown = lastPill(ctx);
  assert.ok(shown.windows.length > 0, 'the last lists, before the new process has listed');
  await until(() => ctx.rec.picker && !ctx.rec.picker.loading, 2000, 'the fresh lists');
  assert.equal(lastPill(ctx).loading, false);
  ctx.rec.answerWindow({ cancel: true });
  await second;
  await ctx.rec.shutdown();
});


test('by default a recording records the main display; Audio only chosen for one recording, then the default again', async () => {
  const ctx = setup({ screenDefault: 'display' });
  FakeCaptureClient.displays = [
    { id: 'display:1', name: 'Built-in Retina Display' },
    { id: 'display:2', name: 'DELL U2723QE' },
  ];
  assert.deepEqual(ctx.rec.screenView(), { available: true, live: false, state: 'next', app: 'Display 1', display: 1, label: 'Display 1', on: true, canOff: true, canPick: true });
  await recording(ctx);
  const video = startCall()[1].channels.find((c) => c.type === 'video');
  assert.equal(video && video.channelId, 'display:1', 'the first display the capture program lists');
  assert.equal(ctx.rec.screenRecorded(), true);
  await ctx.rec.stop('user');

  // The chooser shows the default display as the one on; Audio only applies to the next recording.
  const pick = ctx.rec.screenClick();
  await until(() => ctx.rec.picker && !ctx.rec.picker.loading, 2000, 'the chooser');
  assert.equal(lastPill(ctx).currentDisplay, 'display:1');
  ctx.rec.answerWindow({ audioOnly: true });
  assert.deepEqual(await pick, { ok: true, on: false });
  assert.equal(ctx.rec.screenView().on, false);
  await recording(ctx);
  assert.equal(startCall()[1].channels.length, 2, 'audio only');
  await ctx.rec.stop('user');
  assert.equal(ctx.rec.screenView().display, 1, 'the default display again after that recording');
  await ctx.rec.shutdown();
});


test('before a recording the mic and speaker switch a side off for it, without a toast: both off cannot start; the side is captured, then muted right after the start', async () => {
  const ctx = setup();
  const before = ctx.ui.flashes.length;
  assert.deepEqual(await ctx.rec.toggleMute('me'), { ok: true, next: true, muted: { me: true, them: false } });
  await ctx.rec.toggleMute('them');
  assert.equal(ctx.ui.flashes.length, before, 'the slashed button says it; no toast');
  assert.equal(ctx.rec.start({}).status, 'nothing', 'both off: nothing to record');
  await ctx.rec.toggleMute('them'); // on again
  const m = await recording(ctx);
  assert.ok(startCall()[1].channels.some((c) => c.channelId.startsWith('mic')), 'the microphone is in the recording, so it can be turned back on');
  await until(() => m.muted.me === true, 2000, 'the microphone muted from the start');
  assert.ok(capClient().calls.some((c) => c[0] === 'pause' && c[1].length === 1), 'its track paused');
  assert.equal(m.muted.them, false);
  assert.deepEqual(ctx.rec.nextMuted, { me: false, them: false }, 'the choice is used once');
  assert.deepEqual(await ctx.rec.toggleMute('me'), { ok: true, muted: { me: false, them: false } }, 'and turned back on');
  await ctx.rec.shutdown();
});

test('the microphone clicked while the recording starts is not refused: the recording starts with it off', async () => {
  const ctx = setup();
  ctx.rec.start({ title: 'Design review' });
  assert.deepEqual(await ctx.rec.toggleMute('me'), { ok: true, next: true, muted: { me: true, them: false } });
  await ctx.rec.startPromise;
  await tick(20);
  const m = ctx.rec.m;
  await until(() => m.muted.me === true, 2000, 'muted right after the start');
  assert.equal(ctx.ui.flashes.some((f) => f && /still starting/.test(f.text || '')), false);
  await ctx.rec.shutdown();
});

test('"The window closed" left unanswered goes after 30 seconds, as Keep audio only; the audio keeps recording', async () => {
  const ctx = setup({ caps: FULL });
  const m = await recording(ctx);
  const { done } = await clickDuringCall(ctx);
  ctx.rec.answerWindow({ token: 'tok-zoom' });
  await done;
  capClient().emitWindow('window-closed', { reason: 'closed' });
  assert.equal(lastPill(ctx).text, 'The zoom.us window closed.');
  const at = m.windowPrompt.at;
  ctx.rec.expireWindowPrompt(m, at + 29_000);
  assert.ok(m.windowPrompt, 'still asked at 29 s');
  ctx.rec.expireWindowPrompt(m, at + 30_000);
  assert.equal(m.windowPrompt, null);
  assert.equal(lastPill(ctx), null, 'the question went');
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(ctx.rec.screenView().on, false, 'the screen button stays off');
  await ctx.rec.shutdown();
});

test('the screen button names the display (short, or "Display N" without a name) or the window\'s app', () => {
  const { Recorder } = require('../lib/recorder');
  const P = require('../ui/picker');
  assert.equal(P.displayLabel('Built-in Retina Display', 1), 'Built-in Display');
  assert.equal(P.displayLabel('DELL U2723QE', 2), 'DELL U2723QE');
  assert.equal(P.displayLabel('Main display', 1), 'Display 1');
  assert.equal(P.displayLabel(null, 3), 'Display 3');
  const label = (next, mainDisplayName) => Recorder.prototype.screenLabel.call({ d: { mainDisplayName } }, next);
  assert.deepEqual(label(null), {});
  assert.deepEqual(label({ app: 'zoom.us' }), { label: 'zoom.us' });
  assert.deepEqual(label({ app: 'Display 1', display: { name: 'Main display', index: 1, main: true } }, () => 'Built-in Retina Display'), { label: 'Built-in Display' });
  assert.deepEqual(label({ app: 'Display 1', display: { name: 'Main display', index: 1, main: true } }, () => null), { label: 'Display 1' });
  assert.deepEqual(label({ app: 'Display 2', display: { name: 'DELL U2723QE', index: 2, remembered: true } }), { label: 'DELL U2723QE' });
});

test('Audio only leaves all display tiles unselected, including a remembered display', async () => {
  const ctx = setup({ screenDefault: 'display' });
  FakeCaptureClient.displays = [
    { id: 'display:1', name: 'Built-in Retina Display' },
    { id: 'display:2', name: 'DELL U2723QE' },
  ];
  const choose = async (choice) => {
    const answer = ctx.rec.screenClick();
    await until(() => ctx.rec.picker && !ctx.rec.picker.loading, 2000, 'the chooser');
    const pill = lastPill(ctx);
    ctx.rec.answerWindow(choice);
    await answer;
    return pill;
  };
  await choose({ display: 'display:2' });
  assert.equal((await choose({ audioOnly: true })).currentDisplay, 'display:2');
  const audio = await choose({ cancel: true });
  assert.equal(audio.currentDisplay, null);
  assert.deepEqual(audio.displays.map((d) => d.id), ['display:1', 'display:2']);
  assert.equal(ctx.rec.nextScreen(), null, 'closing the chooser keeps Audio only');
  assert.equal(ctx.rec.defaultDisplay().display.id, 'display:2', 'the remembered display is unchanged');
  await ctx.rec.shutdown();
});

test('the screen button before a call: Mic only without the screen permission (a click asks for it); No screen permission with neither; without the microphone the chooser says their side', async () => {
  const ctx = setup();
  ctx.rec.d.permissions = () => ({ mic: 'granted', screen: 'denied' });
  const button = ctx.rec.screenView();
  assert.deepEqual([button.state, button.label, button.on, button.micOnly], ['no_screen', 'Mic only', false, true]);
  const before = FakeCaptureClient.instances.length;
  const r = await ctx.rec.screenClick();
  assert.equal(r.ok, false);
  const pill = ctx.ui.pills.filter(Boolean).pop();
  assert.deepEqual([pill.kind, pill.permission, pill.text], ['permission', 'screen-capture', 'Only your microphone records.']);
  assert.equal(ctx.rec.picker, null, 'no chooser: nothing on screen could be recorded');
  assert.equal(FakeCaptureClient.instances.length, before, 'no capture process, so no permission question');
  await ctx.rec.warmScreen();
  assert.equal(FakeCaptureClient.instances.length, before);
  ctx.rec.d.permissions = () => ({ mic: 'denied', screen: 'denied' });
  assert.deepEqual([ctx.rec.screenView().label, ctx.rec.screenView().micOnly], ['No screen permission', false]);
  await ctx.rec.shutdown();

  const mic = setup();
  mic.rec.d.permissions = () => ({ mic: 'denied', screen: 'granted' });
  const listed = mic.rec.screenClick();
  await until(() => mic.rec.picker && !mic.rec.picker.loading, 2000, 'the chooser with its lists');
  const again = lastPill(mic);
  assert.equal(again.missing, 'microphone');
  assert.ok(again.windows.length > 0, 'windows and displays still listed');
  mic.rec.answerWindow({ cancel: true });
  await listed;
  await mic.rec.shutdown();
});

test('a permission request that times out still counts the capture program\'s report that comes just after', async () => {
  const C = require('../lib/capture');
  const { EventEmitter } = require('events');
  const manager = new EventEmitter();
  const client = {
    binaryManager: manager,
    requestPermission: async () => {
      setTimeout(() => manager.emit('permission-status', { permission: 'microphone', status: 'denied' }), 40);
      throw new Error("Recorder command 'requestPermission' timed out");
    },
  };
  assert.equal(await C.askPermission(client, 'microphone', { lateMs: 500 }), 'denied');
  const silent = { binaryManager: new EventEmitter(), requestPermission: async () => { throw new Error('timed out'); } };
  await assert.rejects(C.askPermission(silent, 'microphone', { lateMs: 50 }), /timed out/);
});

test('a display pause the capture does not take is rolled back: the icon records, the answer says no, and the card names the display', async () => {
  const ctx = setup({ screenDefault: 'display' });
  FakeCaptureClient.displays = [{ id: 'display:1', name: 'Built-in Retina Display' }];
  const m = await recording(ctx);
  assert.equal(m.video, 'display');
  const real = m.capture.pauseSides.bind(m.capture);
  m.capture.pauseSides = async () => { throw new Error('the command timed out'); };
  const r = await ctx.rec.pauseDisplay(true);
  assert.deepEqual(r, { ok: false, paused: false });
  assert.equal(m.screenPaused, false);
  assert.equal(m.captureOn.screen, true, 'the screen is still recorded');
  assert.equal(ctx.rec.snapshot().meeting.screen.state, 'recording');
  assert.deepEqual(Picker.screenIcon(ctx.rec.screenView()).paused, false);
  assert.equal(flashed(ctx).pop(), 'Could not pause the display. Try again.');
  const shown = eventsOf(m).filter((e) => e.t === 'window').map(({ ts, ...e }) => e);
  assert.deepEqual(shown.slice(-2), [{ t: 'window', state: 'off', frozen: true }, { t: 'window', state: 'on', reason: 'capture' }], 'the review is not told the screen was off');
  m.capture.pauseSides = real;
  assert.deepEqual(await ctx.rec.pauseDisplay(true), { ok: true, paused: true }, 'it works again once the capture answers');
  await ctx.rec.stop('user');
  await ctx.rec.shutdown();
});

test('a display pause stops the picture while events.jsonl cannot be written', async (t) => {
  const ctx = setup({ screenDefault: 'display', timing: { eventRetryMs: 20 } });
  FakeCaptureClient.displays = [{ id: 'display:1', name: 'Built-in Retina Display' }];
  const m = await recording(ctx);
  const real = fs.appendFileSync;
  const held = t.mock.method(fs, 'appendFileSync', (file, ...rest) => {
    if (String(file).endsWith('events.jsonl')) throw Object.assign(new Error('held'), { code: 'EBUSY' });
    return real(file, ...rest);
  });
  assert.deepEqual(await ctx.rec.pauseDisplay(true), { ok: true, paused: true });
  assert.deepEqual(capClient().calls.filter((c) => c[0] === 'pause'), [['pause', ['screen']]]);
  assert.equal(m.captureOn.screen, false);
  held.mock.restore();
  await until(() => eventsOf(m).some((e) => e.t === 'window' && e.state === 'off'), 1000, 'the mark');
  await ctx.rec.stop('user');
});

test('after a capture restart a recorded display is not shown as recorded or paused: the icon says Audio only', async () => {
  const ctx = setup({ screenDefault: 'display' });
  FakeCaptureClient.displays = [{ id: 'display:1', name: 'Built-in Retina Display' }];
  const m = await recording(ctx);
  assert.deepEqual(await ctx.rec.pauseDisplay(true), { ok: true, paused: true });
  await crashWith(ctx);
  assert.notEqual(m.video, 'display');
  assert.equal(m.screenPaused, false);
  assert.equal(Picker.screenIcon(ctx.rec.screenView()).kind, 'audio');
  assert.ok(flashed(ctx).some((t) => /running again, without the display/.test(t)));
  await ctx.rec.stop('user');
  await ctx.rec.shutdown();
});

for (const platform of ['darwin', 'win32']) {
  test('picker replies belong to a single opening on ' + platform, async t => {
    const ctx = setup({ platform, screenDefault: 'display' });
    t.after(() => ctx.rec.shutdown());
    FakeCaptureClient.displays = [{ id: 'display:7', name: 'Main' }, { id: 'display:42', name: 'Studio' }];
    const open = async () => {
      const result = ctx.rec.screenClick();
      await until(() => ctx.rec.picker && !ctx.rec.picker.loading, 2000, 'both display tiles');
      const { pickerId, displays } = lastPill(ctx);
      assert.deepEqual(displays.map(d => d.id), ['display:7', 'display:42']);
      return { pickerId, result };
    };
    const first = await open();
    assert.ok(first.pickerId);
    assert.ok(ctx.rec.answerWindow({ pickerId: first.pickerId, cancel: true }).ok);
    await first.result;
    const second = await open();
    assert.notEqual(second.pickerId, first.pickerId);
    for (const reply of [{ display: 'display:42' }, { cancel: true }, { audioOnly: true }]) {
      assert.equal(ctx.rec.answerWindow({ pickerId: first.pickerId, ...reply }).ok, false);
    }
    assert.equal(ctx.rec.next, null);
    assert.equal(loadSettings(ctx.settingsFile).display_last, null);
    assert.ok(ctx.rec.answerWindow({ pickerId: second.pickerId, display: 'display:42' }).ok);
    assert.equal((await second.result).display, 2);
    assert.equal(loadSettings(ctx.settingsFile).display_last.id, 'display:42');
  });

  for (const code of ['TARGET_NOT_FOUND', 'INVALID_CHANNELS', 'WINDOW_CAPTURE_UNSUPPORTED', 'EAGAIN']) {
    test('an explicit display failure gives a Screen notice on ' + platform + ' for ' + code, async t => {
      const ctx = setup({ platform, screenDefault: code === 'INVALID_CHANNELS' ? 'off' : 'display' });
      t.after(() => ctx.rec.shutdown());
      const name = code === 'WINDOW_CAPTURE_UNSUPPORTED' ? '' : 'Studio';
      FakeCaptureClient.displays = [{ id: 'display:7', name: 'Main' }, { id: 'display:42', name }];
      const result = ctx.rec.screenClick();
      await until(() => ctx.rec.picker && !ctx.rec.picker.loading, 2000, 'the display chooser');
      ctx.rec.answerWindow({ display: 'display:42' });
      await result;
      if (code === 'TARGET_NOT_FOUND') FakeCaptureClient.displays.pop();
      else if (code === 'EAGAIN') {
        // Both displays are still connected when the start-time query fails.
        t.mock.method(FakeCaptureClient.prototype, 'listChannels', async () => {
          throw Object.assign(new Error('Busy'), { code });
        });
      } else FakeCaptureClient.windowStartErrors = [code];
      await recording(ctx);
      assert.equal(startCall()[1].channels.some(c => c.type === 'video'), false);
      const text = code === 'TARGET_NOT_FOUND' ? "Studio isn't connected. Recording audio only." : "Couldn't record " + (name || 'Display 2') + '. Recording audio only.';
      assert.deepEqual(ctx.ui.flashes.filter(f => f && (f.tag === 'Screen' || f.tag === 'Window')).map(f => [f.tag, f.text]), [['Screen', text]]);
    });
  }
}
