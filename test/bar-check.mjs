// Offline renderer checks. Set BAR_SHOTS to a directory to keep the state gallery.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');
const shots = process.env.BAR_SHOTS;
let browser;
const errors = [];
before(async () => {
  if (shots) await mkdir(shots, { recursive: true });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  assert.deepEqual(errors, []);
});

async function fixture(t, colorScheme = 'light', deviceScaleFactor = 1) {
  const page = await browser.newPage({ colorScheme, deviceScaleFactor, reducedMotion: 'reduce', offline: true, viewport: { width: 560, height: 120 } });
  t.after(() => page.close());
  page.setDefaultTimeout(3000);
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    const handlers = [];
    window.sent = [];
    window.emit = msg => handlers.forEach(fn => fn(msg));
    window.callmd = { on: (_, fn) => handlers.push(fn), send: (_, msg) => sent.push(msg) };
  });
  await page.goto(new URL('../recorder/ui/widget.html', import.meta.url).href);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  return page;
}

async function show(page, status, extra = {}) {
  await page.evaluate(state => emit({ type: 'state', state }), {
    status, signedIn: true, visible: true, captions: false, elapsedMs: 724000, limitMs: null,
    keys: { stop: '⌥⇧.', record: '⌥⇧C' }, muted: {}, blocked: false, askUntil: Date.now() + 60000,
    screen: { available: true, display: 1, state: 'recording', label: 'Display 1' }, ...extra,
  });
}

async function shot(page, name) {
  if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), omitBackground: true });
}

for (const theme of ['light', 'dark']) for (const scale of [1, 1.5]) {
  const prefix = theme + '-' + scale * 100 + '-';
  test(prefix + 'bar states and geometry', async t => {
    const page = await fixture(t, theme, scale);
    const snap = name => shot(page, prefix + name);
    for (const [name, status, extra] of [
      ['signedout', 'idle', { signedIn: false }], ['ready', 'idle'], ['counting', 'idle'],
      ['starting', 'starting'], ['recording', 'recording'], ['muted', 'recording', { muted: { me: true, them: true } }],
      ['limit', 'recording', { elapsedMs: 5160000, limitMs: 5400000 }], ['paused', 'paused'],
      ['saving', 'stopping'], ['blocked', 'idle', { blocked: true }],
    ]) {
      await page.evaluate(n => { countdown = n; }, name === 'counting' ? 3 : 0);
      await show(page, status, extra);
      assert.equal(await page.locator('#bar').evaluate(b => getComputedStyle(b).borderRadius), '20px');
      for (const [id, height] of [['bar', 40], ['main', 32], ['ai-btn', 30], ['ch-me', 30], ['more-btn', 30], ['hide-btn', 30]]) {
        assert.equal((await page.locator('#' + id).boundingBox()).height, height, id);
      }
      await snap(name);
      if (name === 'ready' || name === 'recording') {
        const btn = page.locator(name === 'ready' ? '#main' : '#stop');
        await btn.hover();
        await snap(name + '-hover');
        if (name === 'ready') {
          await page.mouse.down();
          await snap('press');
          await page.mouse.move(0, 0);
          await page.mouse.up();
        }
        await page.mouse.move(0, 0);
        await page.keyboard.press('Tab');
        await btn.focus();
        await snap(name + '-focus');
        await btn.blur();
      }
    }
    await show(page, 'recording');
    await page.evaluate(() => chooseCompact(true));
    await page.waitForFunction(() => !changing);
    await snap('small');
    await show(page, 'paused', { minimised: true });
    await snap('small-paused');
  });
}

test('Stop, Cancel and the speaker restore action each send a single command', async t => {
  const page = await fixture(t);
  for (const status of ['starting', 'recording', 'paused']) {
    await show(page, status, { muted: { them: true } });
    for (const action of ['click', 'Enter', 'Space']) {
      const stop = page.locator('#stop');
      await page.evaluate(() => { sent.length = 0; });
      if (action === 'click') await stop.click();
      else await stop.press(action);
      assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'stop')), [{ type: 'stop' }]);
    }
  }
  await page.locator('#status').click();
  assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'mute')), [{ type: 'mute', side: 'them' }]);
});

test('the X11 report follows the actual surface', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  const part = await page.evaluate(() => {
    emit({ type: 'shape' });
    return sent.find(m => m.type === 'shape').parts[0];
  });
  assert.deepEqual(part, { ...await page.locator('#bar').boundingBox(), radius: 20 });
});
