'use strict';
// The named colours for small words and off switches stay readable: 4.5:1 for text, 3:1 for a control's edge,
// calculated from the source values on the surface each one sits on, in light and dark.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'ui', file), 'utf8');
const theme = read('theme.css');
const [darkBlock, lightBlock] = [theme.slice(0, theme.indexOf('@media (prefers-color-scheme: light)')), theme.slice(theme.indexOf('@media (prefers-color-scheme: light)'))];
const value = (block, name) => {
  const m = new RegExp(`--${name}:\\s*([^;]+);`).exec(block);
  assert.ok(m, `--${name} is named`);
  return m[1].trim();
};
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (rgb) => {
  const [r, g, b] = rgb.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const over = (fg, alpha, bg) => fg.map((f, i) => Math.round(f * alpha + bg[i] * (1 - alpha)));
const alphaOf = (v) => Number(/\/\s*([\d.]+)\)/.exec(v)[1]);

test('the quiet ink, Quit and the live label read at 4.5:1 or more on the bar, in both themes', () => {
  const surfaces = { dark: { block: darkBlock, fg: [255, 255, 255], paper: over([31, 30, 28], 0.94, [0, 0, 0]) }, light: { block: lightBlock, fg: [26, 26, 25], paper: over([252, 252, 251], 0.94, [255, 255, 255]) } };
  for (const [name, s] of Object.entries(surfaces)) {
    const quiet = over(s.fg, alphaOf(value(s.block, 'ink-quiet')), s.paper);
    assert.ok(ratio(quiet, s.paper) >= 4.5, `${name} --ink-quiet ${ratio(quiet, s.paper).toFixed(2)}`);
    for (const token of ['quit-ink', 'speaking-ink']) {
      const r = ratio(hex(value(s.block, token)), s.paper);
      assert.ok(r >= 4.5, `${name} --${token} ${r.toFixed(2)}`);
    }
  }
  const widget = read('widget.html');
  assert.doesNotMatch(widget, /#ff8a6a|#7fd48a/, 'the bar uses the named colours, not fixed ones');
});

test('the What\'s new card\'s × takes the ink in light, on its pale button', () => {
  const widget = read('widget.html');
  assert.match(widget, /@media \(prefers-color-scheme: light\) \{ \.panel\[data-kind="whatsnew"\] \.msg\.banner \.close svg \{ color: rgb\(var\(--fg\) \/ 0\.85\); \} \}/);
  // It must come after the rule that makes other cards' × white in light, or that rule would win.
  assert.ok(widget.indexOf('.panel[data-kind="whatsnew"] .msg.banner .close svg { color: rgb(var(--fg) / 0.85)') > widget.indexOf('.msg.banner .close svg { color: #fff; }'));
  const paper = over([252, 252, 251], 0.94, [255, 255, 255]);
  for (const [state, alpha] of [['at rest', 0.1], ['under the pointer', 0.22]]) {
    const button = over([26, 26, 25], alpha, paper);
    const ink = over([26, 26, 25], 0.85, button);
    assert.ok(ratio(ink, button) >= 3, `× ${state} ${ratio(ink, button).toFixed(2)}`);
  }
  // Under the pointer it keeps its pale button: the grey hover rule for other cards has the id, so this one must too, after it.
  const hover = '#panel[data-kind="whatsnew"] .msg.banner .close.is-hover';
  assert.match(widget, /#panel\[data-kind="whatsnew"\] \.msg\.banner \.close:hover, #panel\[data-kind="whatsnew"\] \.msg\.banner \.close\.is-hover \{ background: rgb\(var\(--fg\) \/ 0\.22\); \}/);
  assert.ok(widget.indexOf(hover) > widget.indexOf('#panel .msg.banner .close.is-hover { background: rgba(78, 78, 86, 1); }'));
});

test('the transcript window and Settings use the readable faint ink, and an off switch has a visible edge in light', () => {
  assert.match(read('sidepanel.css'), /--faint:\s*var\(--ink-quiet\)/);
  const settings = read('settings.html');
  assert.match(settings, /--faint:\s*var\(--win-faint\)/);
  assert.equal((settings.match(/--faint:/g) || []).length, 1, 'one faint value for Settings, from theme.css');
  const page = { dark: hex('#161412'), light: hex('#fcfbf9') };
  for (const [name, block] of [['dark', darkBlock], ['light', lightBlock]]) {
    const r = ratio(hex(value(block, 'win-faint')), page[name]);
    assert.ok(r >= 4.5, `${name} Settings faint ${r.toFixed(2)}`);
  }
  const edge = ratio(hex(value(lightBlock, 'sw-off-edge')), page.light);
  assert.ok(edge >= 3, `light switch edge ${edge.toFixed(2)}`);
  assert.match(settings, /input\[type=checkbox\]:not\(:checked\) \{ box-shadow: inset 0 0 0 1px var\(--sw-off-edge\); \}/);
});
