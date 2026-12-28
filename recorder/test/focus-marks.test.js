'use strict';
// Keyboard focus is shown the same way in every window: the app's 2 px accent ring, for :focus-visible only.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'ui', file), 'utf8');
/** Each rule as { selectors, body }, flat; @media blocks are opened up so their rules count too. */
function rules(css) {
  const out = [];
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media[^{]*\{/g, '');
  for (const chunk of flat.split('}')) {
    const at = chunk.indexOf('{');
    if (at < 0) continue;
    out.push({ selectors: chunk.slice(0, at).split(',').map((s) => s.trim()).filter(Boolean), body: chunk.slice(at + 1) });
  }
  return out;
}
const ring = /outline:\s*2px solid var\(--accent\)/;
const ringFor = (list, selector) => list.some((r) => r.selectors.includes(selector) && ring.test(r.body));

test('the transcript window shows the accent ring on every button reached by keyboard', () => {
  const list = rules(read('sidepanel.css'));
  assert.ok(ringFor(list, '.side button:focus-visible'), 'buttons, Stop among them, get the 2 px accent ring');
  assert.ok(!list.some((r) => r.selectors.some((s) => /:hover|:active/.test(s)) && ring.test(r.body)), 'the pointer look is unchanged');
  const field = /--focus-ring:\s*([^;]+);/.exec(read('sidepanel.css'))[1];
  assert.doesNotMatch(field, /color-mix/, 'the Search and Ask fields use the full accent');
});

test('menus and call rows in the app window add the accent ring for the keyboard', () => {
  const list = rules(read('app.css'));
  for (const selector of ['.call-row:focus-visible', '.row-menu button:focus-visible', '.pop-menu button:not(:disabled):focus-visible', '.help-menu button:focus-visible']) {
    assert.ok(ringFor(list, selector), selector);
  }
});

test('no focus mark in the app, Settings or the transcript window is a faded accent', () => {
  const settings = /<style>([\s\S]*?)<\/style>/.exec(read('settings.html'))[1];
  for (const [name, css] of [['app.css', read('app.css')], ['settings.html', settings], ['sidepanel.css', read('sidepanel.css')]]) {
    for (const r of rules(css)) {
      if (!r.selectors.some((s) => /:focus(-visible)?(?![-\w])/.test(s) && !/::after/.test(s))) continue;
      assert.doesNotMatch(r.body, /(outline|box-shadow):[^;]*color-mix\(in srgb, var\(--accent\)/, `${name}: ${r.selectors.join(', ')}`);
    }
  }
});

test('Settings uses one ring for switches, ⓘ, sections, selects and shortcut boxes on every platform', () => {
  const list = rules(/<style>([\s\S]*?)<\/style>/.exec(read('settings.html'))[1]);
  for (const selector of ['input[type=checkbox]:focus-visible', '.info:focus-visible', '.tabs button:focus-visible', 'select:focus-visible', '.keys:not(.capturing):focus-visible']) {
    assert.ok(ringFor(list, selector), selector);
  }
});
