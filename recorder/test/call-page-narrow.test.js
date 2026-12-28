'use strict';
// The call page at narrow widths: stacked columns grow with their text, and the tabs fit beside the side column.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const css = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.css'), 'utf8');
const media = (query) => {
  const at = css.indexOf(`@media ${query} {`);
  assert.ok(at >= 0, query);
  return css.slice(at, css.indexOf('\n', at));
};

test('at 720 px and narrower, the stacked rows grow with their text, so the recording column never covers it', () => {
  assert.match(media('(max-width: 720px)'), /\.call-grid \{[^}]*grid-template-columns: minmax\(0, 1fr\);[^}]*grid-auto-rows: max-content;/);
});

test('from 721 to 800 px, the tabs drop their icons and narrow their gap, so Coach is never cut off', () => {
  const band = media('(min-width: 721px) and (max-width: 800px)');
  assert.match(band, /\.tabs \{ gap: 16px; \}/);
  assert.match(band, /\.tabs svg\.icon \{ display: none; \}/);
});
