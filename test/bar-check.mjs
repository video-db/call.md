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

async function drag(page, selector, dx) {
  const r = await page.locator(selector).boundingBox();
  await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
  await page.mouse.down();
  await page.mouse.move(r.x + r.width / 2 + dx, r.y + r.height / 2);
  await page.mouse.up();
}

test('losing capture ends the drag once and leaves the next click available', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  await page.evaluate(() => chooseCompact(true));
  await page.waitForFunction(() => !changing);
  const r = await page.locator('#quick-stop').boundingBox();
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 8, y);
  await page.evaluate(() => press.el.releasePointerCapture(press.id));
  await page.mouse.move(x, 10);
  await page.mouse.up();
  assert.deepEqual(await actions(page), ['start', 'move', 'end']);
  assert.ok(await page.evaluate(() => !press && !pressing));
  await page.mouse.click(x, y);
  assert.deepEqual(await actions(page), ['stop']);
});

async function actions(page) {
  return page.evaluate(() => sent.splice(0).filter(m => ['stop', 'mute', 'drag'].includes(m.type)).map(m => m.phase || m.type));
}

test('a moved press never activates audio or Stop, and never blocks keyboard input', async t => {
  const page = await fixture(t);
  await show(page, 'recording', { muted: { them: true } });
  await drag(page, '#status', 10);
  assert.deepEqual(await actions(page), ['start', 'move', 'end']);
  await page.locator('#status').click();
  assert.deepEqual(await actions(page), ['mute']);
  for (const distance of [4, 22]) {
    await drag(page, '#stop', distance);
    assert.deepEqual(await actions(page), []);
  }
  await page.locator('#stop').click();
  assert.deepEqual(await actions(page), ['stop']);
  await page.evaluate(() => chooseCompact(true));
  await page.waitForFunction(() => !changing);
  const small = page.locator('#quick-stop');
  await drag(page, '#quick-stop', 10);
  await small.press('Space');
  assert.deepEqual(await actions(page), ['start', 'move', 'end', 'stop']);
  await small.click();
  assert.deepEqual(await actions(page), ['stop']);
  await small.press('Enter');
  await page.waitForFunction(() => !changing && document.activeElement === stopBtn);
  assert.deepEqual(await actions(page), []);
});

for (const scale of [1, 1.5]) test('Windows margins stay transparent during a coach tip at ' + scale, async t => {
  const page = await fixture(t, 'light', scale);
  await page.evaluate(() => document.documentElement.classList.add('win'));
  await show(page, 'recording');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    // A paused alpha probe and colour transitions must not leak into the next gallery image.
    await page.evaluate(() => { delete bar.dataset.glow; });
    await page.waitForTimeout(700);
    const fills = await page.evaluate(() => [bar, mainBtn, chMe].map(el => getComputedStyle(el).backgroundColor));
    assert.deepEqual(fills, colorScheme === 'dark'
      ? ['rgb(42, 33, 30)', 'rgb(131, 45, 12)', 'rgb(87, 58, 48)']
      : ['rgb(248, 239, 235)', 'rgb(255, 219, 207)', 'rgb(244, 224, 216)']);
    const box = await page.locator('#bar').boundingBox();
    await shot(page, 'win-renderer-' + colorScheme + '-' + scale * 100);
    await page.evaluate(() => {
      glowBar();
      const pulse = document.getAnimations().find(a => a.animationName === 'edge-glow');
      pulse.pause();
      pulse.currentTime = 140;
    });
    const png = await page.screenshot({ omitBackground: true });
    const samples = await page.evaluate(async ({ data, box, scale }) => {
      const image = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)], { type: 'image/png' }));
      const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
      ctx.drawImage(image, 0, 0);
      const alpha = (x, y) => ctx.getImageData(Math.floor(x * scale), Math.floor(y * scale), 1, 1).data[3];
      const x = box.x + box.width / 2, y = box.y + 20;
      return [2, 10, 14].flatMap(d => [alpha(x, box.y - d), alpha(x, box.y + 40 + d), alpha(box.x - d, y), alpha(box.x + box.width + d, y)]);
    }, { data: png.toString('base64'), box, scale });
    assert.deepEqual(samples, Array(12).fill(0));
  }
});

test('full Stop during expansion replays once per activation', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  for (const key of ['click', 'Enter', 'Space']) {
    await page.evaluate(() => chooseCompact(true));
    await page.waitForFunction(() => !changing);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => chooseCompact(false));
    await page.waitForFunction(() => bar.hasAttribute('data-changing'));
    if (key === 'click') await page.evaluate(() => stopBtn.click());
    else await page.locator('#stop').press(key);
    await page.waitForFunction(() => !changing);
    assert.deepEqual(await actions(page), ['stop']);
    await page.emulateMedia({ reducedMotion: 'reduce' });
  }
});

test('a second touch cannot clear a cancelled mouse press on Stop', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  const stop = page.locator('#stop');
  const r = await stop.boundingBox();
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 5, y);
  const primary = await page.evaluate(() => {
    const id = press.id;
    press.el.releasePointerCapture(id);
    return id;
  });
  await page.mouse.move(x + 7, y);
  await page.waitForFunction(() => !press);
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(() => document.addEventListener('pointerdown', e => {
    if (e.isTrusted && e.pointerType === 'touch') window.touchId = e.pointerId;
  }, { capture: true, once: true }));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 6, y: 6, id: 7 }] });
  await page.mouse.up();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.ok(await page.evaluate(id => window.touchId && window.touchId !== id, primary));
  assert.deepEqual(await actions(page), []);
  await stop.press('Space');
  assert.deepEqual(await actions(page), ['stop']);
});

test('a delayed physical release after lost capture cannot activate the pressed control', async t => {
  const page = await fixture(t);
  await show(page, 'recording', { muted: { them: true } });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const id of ['stop', 'status']) for (const [dx, delay] of [[1, 50], [8, 550]]) {
    const button = page.locator('#' + id);
    const r = await button.boundingBox();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y);
    await page.evaluate(() => press.el.releasePointerCapture(press.id));
    await page.mouse.move(x + 9, y);
    await page.waitForFunction(() => !press && !pressing);
    await page.waitForTimeout(delay);
    await page.mouse.up();
    assert.deepEqual(await actions(page), id === 'stop' || dx < 4 ? [] : ['start', 'move', 'end']);
    await page.locator('#stop').press('Space');
    assert.deepEqual(await actions(page), ['stop']);
    await button.click();
    assert.deepEqual(await actions(page), [id === 'stop' ? 'stop' : 'mute']);
  }
});
