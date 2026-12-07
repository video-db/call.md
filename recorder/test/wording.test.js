'use strict';

// Words that change with the platform (ui/wording.js and keys.js), rendered for macOS and Windows.

const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../ui/wording');
const K = require('../lib/keys');

test('the Call.md icon lives in the menu bar on macOS and in the system tray on Windows (UI-49)', () => {
  assert.equal(W.trayName('darwin'), 'menu bar');
  assert.equal(W.trayName('win32'), 'system tray');
});

test('a Settings save error says where to restart Call.md, in the platform\'s words (UI-124)', () => {
  assert.equal(W.saveError('darwin'), 'Could not save that change. Try again, or restart Call.md from the menu bar.');
  assert.equal(W.saveError('win32'), 'Could not save that change. Try again, or restart Call.md from the system tray.');
  assert.doesNotMatch(W.saveError('win32'), /menu bar/);
});

test('the line under a shortcut box spells the keys out on macOS, and does not repeat the box on Windows (UI-123)', () => {
  assert.equal(W.keyLabel('Alt+Shift+R', 'darwin'), '⌥⇧R', 'the macOS box shows symbols');
  assert.equal(W.shortcutHint('Alt+Shift+R', 'darwin'), 'Option+Shift+R');
  const box = W.keyLabel('Control+Alt+Shift+R', 'win32');
  assert.equal(box, 'Ctrl+Alt+Shift+R', 'the Windows box reads in words');
  assert.equal(W.shortcutHint('Control+Alt+Shift+R', 'win32'), '', 'the box already reads in words');
  assert.ok(!W.shortcutHint('Control+Alt+Shift+R', 'win32').includes(box), 'no repeat of the box');
  assert.equal(W.shortcutHint('', 'win32'), 'Click the box to set one.');
  assert.equal(W.shortcutHint('', 'darwin'), 'Click the box to set one.');
});

test('shortcuts read ⌥ on macOS and Alt on Windows, wherever they show (UI-103, UI-123)', () => {
  assert.equal(W.keyText('Alt+Shift+.', 'darwin'), '⌥⇧. (Option+Shift+Period)');
  assert.equal(W.keyText('Control+Alt+Shift+.', 'win32'), 'Ctrl+Alt+Shift+Period');
  assert.doesNotMatch(W.keyText('Control+Alt+Shift+R', 'win32'), /[⌥⇧⌃⌘]|Option|Command/);
  assert.doesNotMatch(K.captureTexts('win32').needModifier, /Option|Command|⌥/);
  assert.match(K.captureTexts('win32').needModifier, /Ctrl, Alt or the Windows key/);
  assert.match(K.captureTexts('darwin').needModifier, /Option, Control or Command/);
  // The floating controls and the menus (keys.js) and Settings (wording.js) agree on the shortcuts people see most.
  for (const platform of ['darwin', 'win32']) {
    for (const accel of [...Object.values(K.defaultHotkeys(platform)), platform === 'darwin' ? K.SUGGESTED_RECORD_KEYS.darwin : K.SUGGESTED_RECORD_KEYS.other]) {
      assert.equal(W.keyLabel(accel, platform), K.keyLabel(accel, platform), `${platform} ${accel}`);
      assert.equal(W.keyText(accel, platform), K.keyText(accel, platform), `${platform} ${accel}`);
    }
  }
});

test('the meetings folder reads ~/Call.md on macOS and the full path on Windows', () => {
  assert.equal(W.shownPath('/Users/ana/Call.md', { home: '/Users/ana', platform: 'darwin' }), '~/Call.md');
  assert.equal(W.shownPath('/Users/anabel/Call.md', { home: '/Users/ana', platform: 'darwin' }), '/Users/anabel/Call.md', 'only the home folder itself');
  assert.equal(W.shownPath('C:\\Users\\Ana\\Call.md', { home: 'C:\\Users\\Ana', platform: 'win32' }), 'C:\\Users\\Ana\\Call.md');
});
