'use strict';

/**
 * Small pieces every part of the browser call page uses: escaping, positions on a track, the Lucide icons, a
 * section's title row, the font and wordmark written into the page, and the times beside the coach's points.
 */

const fs = require('fs');
const path = require('path');
const { clockOf } = require('../review');

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

const pos = (sec, span) => Math.max(0, Math.min(100, (sec / span) * 100));
const fixed = (n) => Number(n.toFixed(3));

// Lucide icons (ISC, ui/Lucide-LICENSE.txt), as in the app: 24 px grid, drawn in the text's colour.
const icon = (body, cls = 'ic') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${body}</svg>`;
const ICONS = {
  play: icon('<polygon points="6 3 20 12 6 21 6 3"/>', 'ic ic-fill'),
  check: icon('<path d="M20 6 9 17l-5-5"/>'),
  sun: icon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>'),
  moon: icon('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'),
  monitor: icon('<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8M12 17v4"/>'),
  calendar: icon('<rect x="3" y="4.5" width="18" height="16.5" rx="2"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/>'),
  clock: icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  users: icon('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>'),
  link: icon('<path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/>', 'ic ic-link'),
  copy: icon('<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>', 'ic ic-copy'),
  copied: icon('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 'ic ic-done'),
  plug: icon('<path d="M12 22v-5"/><path d="M9 8V2M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>'),
  down: icon('<path d="m6 9 6 6 6-6"/>'),
  arrowDown: icon('<path d="M12 5v14M19 12l-7 7-7-7"/>'),
  external: icon('<path d="M7 7h10v10"/><path d="M7 17 17 7"/>'),
  // The sections' icons: summary, coach, moments, numbers, who spoke when, transcript.
  file: icon('<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M16 13H8M16 17H8M10 9H8"/>'),
  bulb: icon('<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.1v.1h5v-.1c0-.8.4-1.6 1.1-2.1A6 6 0 0 0 12 3z"/>'),
  flag: icon('<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>'),
  chart: icon('<path d="M3 3v18h18"/><path d="M18 17V9M13 17V5M8 17v-3"/>'),
  wave: icon('<path d="M2 10v3M6 6v11M10 3v18M14 8v7M18 5v13M22 10v3"/>'),
  message: icon('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z"/><path d="M13 8H7M17 12H7"/>'),
};

/** A section's title row: its one icon and its heading. */
const boxHead = (glyph, id, title) => `<div class="box-head"><span class="box-icon" aria-hidden="true">${glyph}</span><h2 id="${id}">${esc(title)}</h2></div>`;
// The summary's to-do boxes (Lucide square and square-check-big), drawn as CSS masks so the markdown keeps plain list items.
const svgUrl = (body) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`)}")`;
const BOX = svgUrl('<rect width="18" height="18" x="3" y="3" rx="2"/>');
const BOX_DONE = svgUrl('<path d="M21 10.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12.5"/><path d="m9 11 3 3L22 4"/>');

/**
 * The app's font and the Call.md wordmark, written into every page: a page opened from its folder (file://) may not
 * load a file beside it, and it has to look the same when it is opened on its own, later or elsewhere.
 */
let embedded = null;
function embeddedAssets() {
  if (embedded) return embedded;
  const read = (file, encoding) => {
    try {
      return fs.readFileSync(path.join(__dirname, '..', '..', 'ui', file), encoding);
    } catch {
      return null; // without the file the page falls back to the system font, and the wordmark to its name
    }
  };
  const font = read(path.join('fonts', 'FigtreeVariable.woff2'), 'base64');
  const wordmark = read('callmd-wordmark.svg', 'utf8');
  embedded = {
    // Figtree, SIL Open Font License (ui/fonts/Figtree-LICENSE.txt).
    fontFace: (read(path.join('fonts', 'indic-local.css'), 'utf8') || '') + (font ? `@font-face { font-family: "Figtree"; src: url(data:font/woff2;base64,${font}) format("woff2"); font-weight: 360 900; font-display: block; }` : ''),
    // Drawn in the text's colour, with its orange mark: one wordmark for the light and the dark page.
    wordmark: wordmark ? wordmark.trim().replace('<svg ', '<svg class="wordmark" aria-hidden="true" focusable="false" ') : '<span class="wordmark-text">Call.md</span>',
  };
  return embedded;
}

function tipSide(p) {
  if (p < 18) return 'tip-l';
  if (p > 82) return 'tip-r';
  return 'tip-c';
}

/** Axis labels: at most six, the ends kept inside the track. Long calls hide every other one on a phone. */
function axisLabels(items, span) {
  return items
    .map(({ at, label, left }) => {
      const p = left === undefined ? pos(at, span) : left;
      const edge = p > 92 ? ' class="end"' : p < 4 ? ' class="start"' : '';
      return `<span${edge} style="left:${fixed(p)}%">${esc(label)}</span>`;
    })
    .join('');
}

/** A turn's person as the page names them ("Priya", "Speaker A (2)"), or null for You and unlabelled lines. */
function personLabel(model, t) {
  if (t.src === 'me' || !t.person) return null;
  const p = (model.people || []).find((x) => x.person === t.person);
  return p ? p.label : t.name || null;
}

/**
 * A time beside a coach's point: quiet grey text. A page in the browser cannot move VideoDB's player to a time (the
 * player takes no message for that), so the time reads as a place to look for, not a control.
 */
function chip(at) {
  return at === null || at === undefined ? '' : ` <span class="at">${esc(clockOf(at))}</span>`;
}

/** A link from the summary: a new tab, nothing handed to it. */
const LINK = (href, text) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

/** Who was there: "Ana, Ben and Cy", or the first three "and 2 others". */
function listNames(names) {
  const shown = names.slice(0, 3);
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} and ${rest} other${rest === 1 ? '' : 's'}`;
  if (shown.length <= 1) return shown.join('');
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

module.exports = { esc, pos, fixed, ICONS, boxHead, BOX, BOX_DONE, embeddedAssets, tipSide, axisLabels, personLabel, chip, LINK, listNames };
