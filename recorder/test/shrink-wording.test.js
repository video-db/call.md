'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const K = require('../lib/keys');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('the shrink feature is called Shrink in the ⋮ menu, Settings and shortcut messages, matching "Shrink while recording"', () => {
  assert.match(read('ui/widget-options.js'), /moreItem\('Shrink controls'/);
  const html = read('ui/settings.html');
  assert.match(html, /<label for="minimise-bar">Shrink while recording<\/label>/);
  assert.match(html, /<label for="key-minimise">Shrink or expand controls<\/label>/);
  assert.match(html, /data-search="shrink or expand controls minimise /, 'the old word still finds the row in Settings search');
  assert.match(K.changeWarning({ minimise: 'same' }, {}, {}, 'darwin'), /Shrink controls needs its own shortcut/);
  const settings = read('ui/settings.js');
  assert.match(settings, /minimise: 'Shrink shortcut'/);
  assert.match(settings, /Shrink controls already uses this shortcut/);
  assert.match(read('ui/widget-minimise.js'), /'shrunk, '/);
});

test('no label, message or tooltip of the feature says Minimise', () => {
  for (const file of ['ui/widget-options.js', 'ui/widget-minimise.js', 'ui/settings.js', 'lib/keys.js']) {
    assert.doesNotMatch(read(file), /['"`][^'"`\n]*\bMinimi[sz]e\b[^'"`\n]*['"`]/, file);
  }
  assert.doesNotMatch(read('ui/settings.html'), /<label[^>]*>[^<]*Minimi[sz]e/);
});

test('the Windows Start Menu shortcut describes Call.md as a meeting workflow, and an older description is rewritten', () => {
  const main = read('main.js');
  assert.match(main, /description: 'Call\.md by VideoDB: meeting workflow for Claude'/);
  assert.doesNotMatch(main, /meeting recorder/);
  assert.match(read('lib/start-menu-link.js'), /have\.description === want\.description/);
});
