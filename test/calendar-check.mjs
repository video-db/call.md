// Offline renderer checks. Set CALL_MD_SCREENSHOTS to save both themes.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test, before, after } from 'node:test';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { buildReview, renderSharedHtml } = require('../recorder/lib/review');
const now = new Date(2026, 11, 15, 12, 51).getTime();
const at = minutes => new Date(now + minutes * 60000).toISOString();
const meeting = { id: 'one', title: 'Design review', start: at(2), end: at(32), link: 'https://meet.google.com/abc',
  attendees: ['A One', 'B Two', 'C Three', 'd@example.org'] };
const errors = [];
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); assert.deepEqual(errors, []); });

async function page(t, surface, colorScheme, data) {
  const p = await browser.newPage({ offline: true, colorScheme, reducedMotion: 'reduce', locale: 'en-US',
    viewport: { width: 900, height: 720 }, deviceScaleFactor: 2 });
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  p.on('pageerror', e => errors.push(e.message));
  await p.clock.setFixedTime(now);
  await p.addInitScript(data => {
    const handlers = [];
    const qa = window.qa = { data, sent: [], emit: message => handlers.forEach(fn => fn(message)) };
    const interval = window.setInterval;
    window.setInterval = (fn, ms, ...args) => {
      if (ms === 30000) qa.tick = fn;
      return interval(fn, ms, ...args);
    };
    window.callmd = {
      on: (_, fn) => handlers.push(fn),
      send: (_, m) => qa.sent.push(m),
      invoke: async (_, m) => {
        if (m.type === 'state') return qa.data;
        qa.sent.push(m);
        return { ok: true, refresh: qa.refresh };
      },
    };
  }, data);
  if (surface) await p.goto(new URL('../recorder/ui/' + surface + '.html', import.meta.url).href);
  return p;
}

async function shot(p, name, theme, clip) {
  if (!process.env.CALL_MD_SCREENSHOTS) return;
  await p.screenshot({ path: path.join(process.env.CALL_MD_SCREENSHOTS, name + '-' + theme + '.png'), clip, animations: 'disabled' });
}

for (const theme of ['light', 'dark']) {
  test('Call page lists names only, ' + theme, async t => {
    const p = await page(t, null, theme);
    const info = { meeting_id: 'review', title: meeting.title, started_at: at(-6), ended_at: at(-1), duration_sec: 300 };
    const show = async attendees => {
      const model = buildReview({ info: { ...info, attendees }, events: [], summary: '' }, { now, claudeApp: false });
      await p.setContent(renderSharedHtml(model));
    };
    await show(['A One', '<b>Team</b>', 'b@example.org']);
    const line = await p.textContent('.when');
    assert.match(line, /With: .*A One.*<b>Team<\/b>/);
    assert.doesNotMatch(line, /@/);
    await show(['A One', 'B Two', 'c@example.org']);
    await shot(p, '3-page', theme);
    await show(['b@example.org']);
    assert.doesNotMatch(await p.textContent('.when'), /With:|@/);
    await shot(p, '3-page-no-names', theme);
  });
}
