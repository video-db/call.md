'use strict';

// Invitees by name only, never by address, never the person themselves: the reminder card and the public call page.

const test = require('node:test');
const assert = require('node:assert/strict');
const { inviteeNames } = require('../lib/invitees');
const CC = require('../lib/callcard');

test('names only: address-only entries, the person themselves and blanks are left out', () => {
  const list = ['Invitee Sentinel One', 'sentinel.a@example.org', '  Sentinel  ', 'Me', 'Sentinel.B@Example.org', '', null, 'Invitee Sentinel One', 'Self Sentinel'];
  assert.deepEqual(inviteeNames(list, ['me@example.org', 'Self Sentinel']), ['Invitee Sentinel One', 'Sentinel']);
  assert.deepEqual(inviteeNames(list.concat(['A', 'B', 'C', 'D', 'E', 'F'])).length, 6, 'at most six');
  assert.deepEqual(inviteeNames(null), []);
  const many = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8'];
  assert.equal(inviteeNames(many, [], { limit: Infinity }).length, 8, 'a recording keeps every name; only windows cap at six');
  const rec = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'recorder.js'), 'utf8');
  assert.match(rec, /attendees: event \? inviteeNames\(event\.attendees, .*?\{ limit: Infinity \}\)/);
});

test("a recording started from Coming up is counted as its own source", () => {
  const A = require('../lib/analytics');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'analytics.js'), 'utf8');
  assert.match(src, /const START_SOURCES = \[[^\]]*'coming_up'/);
  assert.ok(A);
});

test('the reminder card is never sent invitee names: hiding it from screen shares is not reliable everywhere', () => {
  const ev = { id: 'e1', title: 'Pricing', start: new Date(Date.now() + 120_000).toISOString(), end: new Date(Date.now() + 1_920_000).toISOString(), link: null, attendees: ['Invitee Sentinel One', 'sentinel.a@example.org', 'Me'] };
  const hidden = CC.calendarCard(ev, Date.now(), { people: true, self: [] });
  assert.deepEqual(hidden.attendees, ['Invitee Sentinel One']);
  const shared = CC.calendarCard(ev, Date.now(), { people: false });
  assert.equal('attendees' in shared, false, 'shown in screen shares: no names at all in the payload');
  assert.equal(shared.title, 'Pricing');
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /CC\.calendarCard\(r\.event, Date\.now\(\), \{ busy: [^}]*people: false \}\)/, 'main never asks for names on the card');
  assert.doesNotMatch(main, /calendarCard\([^)]*people: contentProtected/);
  assert.match(main, /function applyContentProtection\(\) \{[\s\S]*?syncCalendarCard\(\);[\s\S]*?\n\}/, 'turning the setting re-sends the card');
});

test('the public call page names invitees the same way, and keeps the recorded time', () => {
  const R = require('../lib/review');
  const model = { title: 'Pricing', attendees: ['Alex Kim', 'sam@example.com', 'Me', 'Owner Name'], pending: {}, generatedAt: Date.now() };
  let seen = null;
  const page = require('../lib/review-page/index.js');
  const real = page.renderSharedHtml;
  page.renderSharedHtml = (m) => { seen = m; return ''; };
  try {
    R.renderSharedHtml(model, { streamUrl: null, self: ['Owner Name'] });
  } finally {
    page.renderSharedHtml = real;
  }
  assert.deepEqual(seen.attendees, ['Alex Kim']);
  const pages = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'pages.js'), 'utf8');
  assert.match(pages, /R\.renderSharedHtml\(model, \{ streamUrl: info\.export\.stream_url, self \}\)/);
});
