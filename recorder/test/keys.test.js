'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const K = require('../lib/keys');

test('shortcuts read the way people see them on each platform', () => {
  assert.equal(K.keyLabel('Alt+Shift+R', 'darwin'), '⌥⇧R');
  assert.equal(K.keyLabel('Alt+Shift+.', 'darwin'), '⌥⇧.');
  assert.equal(K.keyLabel('Alt+Space', 'darwin'), '⌥ Space');
  assert.equal(K.keyLabel('Control+Alt+Shift+Command+K', 'darwin'), '⌃⌥⇧⌘K');
  assert.equal(K.keyLabel('Control+Alt+Shift+R', 'win32'), 'Ctrl+Alt+Shift+R');
  assert.equal(K.keyLabel('Control+Alt+Shift+.', 'win32'), 'Ctrl+Alt+Shift+Period');
  assert.equal(K.keyLabel('', 'darwin'), '');
});

test('the defaults record with R and stop with a full stop', () => {
  assert.deepEqual(K.defaultHotkeys('darwin'), { record: 'Alt+Shift+R', stop: 'Alt+Shift+.' });
  assert.deepEqual(K.defaultHotkeys('win32'), { record: 'Control+Alt+Shift+R', stop: 'Control+Alt+Shift+.' });
  assert.equal(K.SUGGESTED_RECORD_KEYS.darwin, 'Alt+Space');
});

test('shortcuts are spelled out next to the symbols', () => {
  assert.equal(K.keyText('Alt+Shift+R', 'darwin'), '⌥⇧R (Option+Shift+R)');
  assert.equal(K.keyText('Alt+Shift+.', 'darwin'), '⌥⇧. (Option+Shift+Period)');
  assert.equal(K.keyName('Alt+Space', 'darwin'), 'Option+Space');
  assert.equal(K.keyName('Control+Command+K', 'darwin'), 'Control+Command+K');
  assert.equal(K.keyText('Control+Alt+Shift+R', 'win32'), 'Ctrl+Alt+Shift+R');
  assert.equal(K.keyText('', 'darwin'), '');
});

test('the same keys in another spelling are the same shortcut', () => {
  assert.equal(K.sameShortcut('Alt+Shift+R', 'Shift+Option+r', 'darwin'), true);
  assert.equal(K.sameShortcut('CommandOrControl+K', 'Command+K', 'darwin'), true);
  assert.equal(K.sameShortcut('CommandOrControl+K', 'Control+K', 'win32'), true);
  assert.equal(K.sameShortcut('Alt+Shift+R', 'Alt+Shift+.', 'darwin'), false);
  assert.equal(K.sameShortcut('', '', 'darwin'), false, 'two empty shortcuts are not a clash');
});

test('a shortcut that does not work says why and what works instead', () => {
  assert.equal(
    K.shortcutNote('record', { saved: 'Alt+Space', active: 'Alt+Shift+R', problem: 'taken' }, 'darwin'),
    '⌥ Space (Option+Space) is used by another app, so ⌥⇧R (Option+Shift+R) records for now.'
  );
  assert.equal(
    K.shortcutNote('record', { saved: 'Control+Alt+Shift+Foo', active: 'Control+Alt+Shift+R', problem: 'invalid' }, 'win32'),
    "Ctrl+Alt+Shift+Foo can't be used as a shortcut, so Ctrl+Alt+Shift+R records for now."
  );
  assert.equal(
    K.shortcutNote('record', { saved: 'Alt+Shift+R', active: '', problem: 'taken' }, 'darwin'),
    '⌥⇧R (Option+Shift+R) is used by another app, so there is no record shortcut right now. Pick another one.'
  );
  assert.equal(K.shortcutNote('stop', { saved: 'Alt+Shift+.', active: 'Alt+Shift+.', problem: null }, 'darwin'), null);
});

test('a change that did not take names the shortcut still in use, never an empty one', () => {
  assert.equal(
    K.changeWarning({ record: 'taken' }, { record: 'Alt+Space', stop: 'Alt+Shift+.' }, { record: 'Alt+Shift+R', stop: 'Alt+Shift+.' }, 'darwin'),
    '⌥ Space (Option+Space) is used by another app, so ⌥⇧R (Option+Shift+R) still records.'
  );
  assert.equal(
    K.changeWarning({ stop: 'same' }, { record: 'Alt+Shift+.', stop: 'Alt+Shift+.' }, { record: 'Alt+Shift+R', stop: 'Alt+Shift+.' }, 'darwin'),
    'Record and Stop need different shortcuts, so ⌥⇧. (Option+Shift+Period) still stops.'
  );
  const none = K.changeWarning({ record: 'taken' }, { record: 'Alt+Space', stop: '' }, { record: '', stop: '' }, 'darwin');
  assert.ok(!/Kept \./.test(none) && /no record shortcut/.test(none), none);
  assert.equal(K.changeWarning({}, {}, {}, 'darwin'), null);
});

test('while a shortcut is pressed in Settings, the hints use the platform\'s key names', () => {
  assert.match(K.captureTexts('darwin').needModifier, /Option, Control or Command/);
  assert.match(K.captureTexts('win32').needModifier, /Ctrl, Alt or the Windows key/);
  assert.match(K.captureTexts('win32').unsupported, /can't be used/);
});

