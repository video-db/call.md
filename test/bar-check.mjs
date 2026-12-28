// Offline renderer checks. Set BAR_SHOTS to a directory to keep the state gallery.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { widgetRects } = require('../recorder/windows');
const { defaultHotkeys, keyText } = require('../recorder/lib/keys');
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

async function fixture(t, colorScheme = 'light', deviceScaleFactor = 1, platform, hasTouch = false) {
  const page = await browser.newPage({ colorScheme, deviceScaleFactor, hasTouch, reducedMotion: 'reduce', offline: true, viewport: { width: 560, height: 120 } });
  t.after(() => page.close());
  page.setDefaultTimeout(3000);
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(os => {
    if (os) Object.defineProperty(navigator, 'platform', { value: os });
    const handlers = [];
    window.sent = [];
    window.emit = msg => handlers.forEach(fn => fn(msg));
    window.callmd = {
      on: (_, fn) => handlers.push(fn), send: (_, msg) => sent.push(msg),
      invoke: async (_, msg) => {
        if (msg.type === 'recent-calls') return [];
        throw new Error('Unexpected request ' + msg.type);
      },
    };
  }, platform);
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

// Use the same DOM geometry as the renderer. At fractional scales Playwright
// can reconstruct a slightly different width by subtracting the two edges.
function clientBox(page, selector) {
  return page.locator(selector).evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  });
}

async function shot(page, name) {
  if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), omitBackground: true });
}

test('the bar keeps its saving look until a recording can start', async t => {
  const page = await fixture(t);
  // Without the spinning ring's own sub-pixel place, which is measured while it turns.
  const look = () => page.evaluate(() => document.querySelector('#bar').outerHTML.replace(/--snap-[xy]: [^;]*;/g, ''));
  await show(page, 'stopping', { elapsedMs: 0 });
  const saving = await look();
  // Saved, and its file is still being closed.
  for (const extra of [{}, { blocked: true }]) {
    await show(page, 'idle', { elapsedMs: 0, closing: true, ...extra });
    assert.equal(await page.evaluate(() => view()), 'stopping');
    if (!Object.keys(extra).length) assert.equal(await look(), saving);
  }
  await page.evaluate(() => { sent.length = 0; });
  await page.locator('#main').click({ force: true });
  await page.waitForTimeout(400);
  assert.deepEqual(await page.evaluate(() => sent.filter(m => ['main', 'stop'].includes(m.type))), [], 'nothing to start or stop');
  await show(page, 'idle', { closing: false });
  assert.equal(await page.evaluate(() => view()), 'idle');
  // A count-in that was running stops.
  await page.evaluate(() => { countdown = 3; });
  await show(page, 'idle', { closing: true });
  assert.equal(await page.evaluate(() => countdown), 0);
  assert.equal(await page.evaluate(() => view()), 'stopping');
});

for (const theme of ['light', 'dark']) for (const scale of [1, 1.5]) {
  const prefix = theme + '-' + scale * 100 + '-';
  test(prefix + 'bar states and geometry', async t => {
    const page = await fixture(t, theme, scale);
    const snap = name => shot(page, prefix + name);
    for (const [name, status, extra] of [
      ['signedout', 'idle', { signedIn: false }], ['ready', 'idle'], ['counting', 'idle'],
      ['starting', 'starting'], ['recording', 'recording'], ['muted', 'recording', { muted: { me: true, them: true } }],
      ['limit', 'recording', { elapsedMs: 5160000, limitMs: 5400000 }], ['paused', 'paused'],
      ['saving', 'stopping'], ['closing', 'idle', { closing: true }], ['blocked', 'idle', { blocked: true }],
    ]) {
      await page.evaluate(n => { countdown = n; }, name === 'counting' ? 3 : 0);
      await show(page, status, extra);
      assert.equal(await page.locator('#bar').evaluate(b => getComputedStyle(b).borderRadius), '20px');
      for (const [id, height] of [['bar', 40], ['main', 32], ['ai-btn', 30], ['ch-me', 30], ['more-btn', 30], ['hide-btn', 30]]) {
        assert.equal((await page.locator('#' + id).boundingBox()).height, height, id);
      }
      assert.equal(await page.locator('#ch-me').evaluate(el => getComputedStyle(el).borderTopRightRadius), '6px');
      assert.equal(await page.locator('#ai-btn').evaluate(el => getComputedStyle(el).borderTopLeftRadius), '6px');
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
    await show(page, 'recording', { minimised: true, muted: { them: true } });
    await snap('small-audio-off');
    assert.ok(await page.locator('#expand').evaluate(el => el.classList.contains('warning')));
    await show(page, 'paused', { minimised: true });
    await snap('small-paused');
    for (const [label, extra] of [
      ['hour', { elapsedMs: 3600000 }], ['storage', { elapsedMs: 3600000, storageLeftMs: 120000 }],
      ['limit', { elapsedMs: 5100000, limitMs: 5400000, storageLeftMs: null }],
    ]) {
      await show(page, 'recording', { minimised: true, ...extra });
      await snap('small-' + label);
    }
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
  const speaker = page.locator('#speaker');
  const name = await speaker.getAttribute('aria-label');
  assert.equal(name, 'Computer audio off. Click to turn it on.');
  assert.equal(await speaker.getAttribute('data-tip'), name);
  assert.equal(await speaker.getAttribute('aria-pressed'), null);
  await speaker.click();
  assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'mute')), [{ type: 'mute', side: 'them', muted: false }]);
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
  const r = await page.locator('#stop').boundingBox();
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 8, y);
  await page.evaluate(() => press.el.releasePointerCapture(press.id));
  await page.mouse.move(x, 10);
  await page.mouse.up();
  assert.deepEqual(await actions(page), ['start', 'move', 'end']);
  assert.ok(await page.evaluate(() => !press && !pressedPointers.size));
  await page.mouse.click(x, y);
  assert.deepEqual(await actions(page), ['stop']);
});

async function actions(page) {
  return page.evaluate(() => sent.splice(0).filter(m => ['main', 'stop', 'mute', 'drag'].includes(m.type)).map(m => m.phase || m.type));
}

test('a moved press never activates audio or Stop, and never blocks keyboard input', async t => {
  const page = await fixture(t);
  await show(page, 'recording', { muted: { them: true } });
  await drag(page, '#speaker', 10);
  assert.deepEqual(await actions(page), []);
  await page.locator('#speaker').click();
  assert.deepEqual(await actions(page), ['mute']);
  for (const distance of [4, 22]) {
    await drag(page, '#stop', distance);
    assert.deepEqual(await actions(page), []);
  }
  await page.locator('#stop').click();
  assert.deepEqual(await actions(page), ['stop']);
  await page.evaluate(() => chooseCompact(true));
  await page.waitForFunction(() => !changing);
  const small = page.locator('#stop');
  await drag(page, '#stop', 10);
  await small.press('Space');
  assert.deepEqual(await actions(page), ['start', 'move', 'end', 'stop']);
  await small.click();
  assert.deepEqual(await actions(page), ['stop']);
  await small.press('Enter');
  assert.deepEqual(await actions(page), ['stop']);
  assert.ok(await page.evaluate(() => compactActive() && !changing));
  await page.locator('#expand').press('Enter');
  await page.waitForFunction(() => !changing && document.activeElement === mainBtn);
  assert.deepEqual(await actions(page), []);
});

for (const scale of [1, 1.5]) test('Windows margins stay transparent during a coach tip at ' + scale, async t => {
  const page = await fixture(t, 'light', scale, 'Win32');
  await show(page, 'recording');
  const part = await page.evaluate(() => {
    emit({ type: 'shape' });
    return sent.find(m => m.type === 'shape').parts[0];
  });
  assert.deepEqual(part, { ...await clientBox(page, '#bar-surface'), radius: 20, surface: true });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    // A paused alpha probe and colour transitions must not leak into the next gallery image.
    await page.evaluate(() => { delete bar.dataset.glow; });
    await page.waitForTimeout(700);
    const edges = await page.evaluate(() =>
      [tipEl, msgClose, panel, txBox].map(el => getComputedStyle(el).boxShadow));
    assert.equal(edges[2], edges[3]);
    assert.match(edges[2], /0\.16\)/);
    const darkEdge = colorScheme === 'light' ? 'rgba(255, 255, 255, 0.14) 0px 0px 0px 1px inset' : edges[2];
    assert.deepEqual(edges.slice(0, 2), [darkEdge, darkEdge]);
    const fills = await page.evaluate(() => [surface, mainBtn, chMe].map(el => getComputedStyle(el).backgroundColor));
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

test('the time is the accessible Stop name, including remaining minutes', async t => {
  const page = await fixture(t);
  await show(page, 'starting');
  const stop = page.locator('#stop');
  assert.equal(await stop.getAttribute('aria-label'), 'Cancel starting');
  assert.equal(await stop.getAttribute('data-tip'), 'Cancel');
  await page.evaluate(() => { startingSince -= 10000; render(); });
  assert.equal(await stop.innerText(), 'Still starting…');
  await show(page, 'recording');
  assert.equal(await stop.getAttribute('aria-label'), 'Stop recording, 12 minutes 4 seconds');
  assert.equal(await stop.getAttribute('data-tip'), 'Stop: ⌥⇧.');
  await show(page, 'paused', { elapsedMs: 5160000, limitMs: 5400000 });
  assert.equal(await stop.getAttribute('aria-label'), 'Stop recording, 1 hour 26 minutes, 4 minutes left');
  assert.equal(await stop.locator('#left').innerText(), '4 min');
  await show(page, 'stopping');
  assert.equal(await stop.isVisible(), false);
  assert.equal(await page.locator('#status').innerText(), 'Saving');
});

test('the same Stop handles both sizes, mid-motion input and drag release', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  await page.evaluate(() => { window.original = stopBtn; });
  const stop = page.locator('#stop');
  const stops = () => page.evaluate(() => sent.filter(m => m.type === 'stop').length);
  for (const small of [false, true]) {
    if (small) await page.evaluate(() => chooseCompact(true));
    await page.waitForFunction(() => !changing);
    const { x, y } = await stop.boundingBox();
    await page.mouse.move(x + 10, y + 10);
    await page.mouse.down();
    await page.mouse.move(x + 24, y + 10);
    await page.mouse.up();
    assert.equal(await stops(), 0);
    for (const action of ['Enter', 'Space', 'click']) {
      if (action === 'click') await stop.click();
      else await stop.press(action);
      assert.equal(await stops(), 1);
      await page.evaluate(() => { sent.length = 0; });
    }
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.mouse.move(0, 0);
  for (const small of [false, true]) {
    await page.evaluate(on => chooseCompact(on), small);
    await page.waitForFunction(() => bar.hasAttribute('data-changing'));
    // Hold the actual animation at its midpoint, leaving pointer hit testing enabled.
    await page.evaluate(() => {
      window.motion = barFrame.getAnimations().find(a => a.effect.getTiming().duration === 420);
      motion.pause();
      motion.currentTime = 210;
    });
    const box = await stop.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    assert.equal(await stops(), 1);
    await stop.press('Enter');
    assert.equal(await stops(), 2);
    await stop.press('Space');
    assert.equal(await stops(), 3);
    assert.ok(await page.evaluate(() => changing && stopBtn === original));
    await page.evaluate(() => motion.play());
    await page.waitForFunction(() => !changing);
    assert.equal(await stops(), 3);
    await page.evaluate(() => { sent.length = 0; });
  }
  await page.locator('#expand').press('Enter');
  await page.waitForFunction(() => !changing && document.activeElement === mainBtn);
  assert.equal(await stops(), 0);
});

for (const queued of [false, true]) test((queued ? 'Queued' : 'Direct') + ' Expand respects Tab to Stop before the reveal ends', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const pauseAt = async (mode, ms) => {
    await page.waitForFunction(mode => changing && sizeMode === mode && bar.hasAttribute('data-changing'), mode);
    await page.evaluate(ms => {
      window.motion = barFrame.getAnimations().find(a => a.effect.getTiming().duration === 420);
      motion.pause();
      motion.currentTime = ms;
    }, ms);
  };
  await page.evaluate(() => chooseCompact(true));
  if (queued) await pauseAt('small', 160);
  else await page.waitForFunction(() => !changing && sizeMode === 'small');
  await page.locator('#expand').press('Enter');
  if (queued) await page.evaluate(() => motion.play());
  await pauseAt('peek', 120);
  for (let i = 0; i < 12 && !await page.evaluate(() => document.activeElement === stopBtn); i++) await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'stop');
  await page.evaluate(() => motion.play());
  await page.waitForFunction(() => !changing);
  const selected = await page.evaluate(() => document.activeElement.id);
  await page.keyboard.press('Space');
  assert.equal(selected, 'stop');
  assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'stop' || m.type === 'main').map(m => m.type)), ['stop']);
});

for (const folded of [false, true]) test('Quit reports its height during a ' + (folded ? 'frozen' : 'moving') + ' screen name', async t => {
  const page = await fixture(t, 'light', 1.5, 'Win32');
  await page.setViewportSize({ width: 752, height: 96 });
  await show(page, 'recording', { screen: { available: true, display: 1, state: 'recording', label: 'A Display With A Long Name' } });
  await page.evaluate(() => emit({ type: 'shape' }));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.mouse.move(...await center(page, '#ch-screen'));
  await page.waitForFunction(() => widthTransitions().some(a => a.playState === 'running'));
  if (folded) {
    await page.evaluate(() => chooseCompact(true));
    await page.mouse.move(1, 1);
    await page.waitForFunction(() => !changing && compactActive() && widthTransitions().some(a => a.playState === 'paused'));
  }
  const result = await page.evaluate(async () => {
    sent.length = 0;
    emit({ type: 'pill', pill: {
      kind: 'quit', tag: 'Stop the recording and quit?',
      text: 'The recording is saved first. Call.md then stays closed, and meeting reminders stop, until you record again.',
      actions: [{ id: 'quit-cancel', label: 'Cancel' }, { id: 'quit-stop', label: 'Stop and quit', primary: true }], closable: true,
    } });
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    return { height: panel.getBoundingClientRect().height, announced: sent.filter(m => m.type === 'size' && m.panel).map(m => m.panel.height) };
  });
  assert.ok(result.height > 96);
  assert.deepEqual(result.announced, [Math.ceil(result.height)]);
});

test('a newer Settings choice cancels the pending fold but saves the grip height', async t => {
  const page = await fixture(t, 'light', 1.5, 'Win32');
  await page.setViewportSize({ width: 752, height: 640 });
  await show(page, 'recording', { captions: true, transcript: true, txHeight: 175, running: true, minimised: true });
  const [x, y] = await center(page, '#tx-grip');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 25);
  await page.evaluate(() => emit({ type: 'toggle-minimise' }));
  await page.waitForFunction(() => txResize?.minimise);
  await page.evaluate(() => emit({ type: 'state', state: { minimised: false } }));
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => sent.filter(m => ['tx-height', 'minimise'].includes(m.type))), [{ type: 'tx-height', height: 200 }]);
  assert.ok(await page.evaluate(() => !state.minimised && sizeMode === 'full'));
});

test('a mouse release cannot end a touch resize during peek', async t => {
  const page = await fixture(t, 'light', 1, undefined, true);
  await page.setViewportSize({ width: 752, height: 640 });
  await show(page, 'recording', { captions: true, transcript: true, txHeight: 175, running: true });
  await page.evaluate(() => chooseCompact(true));
  await page.waitForFunction(() => !changing && txOn && !txBox.hidden);
  await page.locator('#stop').hover();
  await page.waitForFunction(() => !changing && sizeMode === 'peek' && txOn);
  const [x, y] = await center(page, '#tx-grip');
  const session = await page.context().newCDPSession(page);
  const touch = (type, touchPoints) => session.send('Input.dispatchTouchEvent', { type, touchPoints });
  await touch('touchStart', [{ x, y }]);
  await touch('touchMove', [{ x, y: y - 10 }]);
  await page.waitForFunction(() => txBox.offsetHeight === 185);
  await page.locator('#tx').click();
  await page.mouse.move(3, 206, { steps: 4 });
  await page.waitForTimeout(1500);
  assert.ok(await page.evaluate(() => sizeMode === 'peek' && !txBox.hidden && txGrip.hasPointerCapture(txResize.id)));
  await touch('touchEnd', []);
  assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'tx-height')), [{ type: 'tx-height', height: 185 }]);
  await page.waitForFunction(() => compactActive());
});

for (const motion of ['reduce', 'no-preference']) test('a display move caps Quit even while the speaker is frozen, ' + motion, async t => {
  const page = await fixture(t, 'light', 1.5, 'Win32');
  await page.setViewportSize({ width: 752, height: 640 });
  await show(page, 'recording');
  await page.evaluate(() => emit({ type: 'shape' }));
  await page.emulateMedia({ reducedMotion: motion });
  await page.evaluate(() => {
    emit({ type: 'state', state: { muted: { them: true } } });
    void speakerBtn.offsetWidth;
    chooseCompact(true);
  });
  await page.waitForFunction(() => !changing && compactActive());
  assert.equal(await page.evaluate(() => widthTransitions().some(a => a.effect.target === speakerBtn && a.playState === 'paused')), motion !== 'reduce');
  await page.evaluate(() => {
    emit({ type: 'layout', layout: { h: 'right', dock: 'right', v: 'above', room: 450, barSide: 24, panelSide: 16, panelCenter: 200, workLeft: 422, workRight: 752 } });
    emit({ type: 'pill', pill: { kind: 'quit', tag: 'Stop the recording and quit?', text: 'The recording is saved first.',
      actions: [{ id: 'quit-cancel', label: 'Cancel' }, { id: 'quit-stop', label: 'Stop and quit', primary: true }], closable: true } });
  });
  await page.waitForFunction(() => panel.classList.contains('show') && sent.filter(m => m.type === 'shape').at(-1)?.parts.length > 1);
  const rect = await clientBox(page, '#panel');
  assert.equal(rect.width, 330);
  assert.ok(Math.abs(rect.x - 422) * 1.5 <= .5);
  await page.waitForFunction(() => sent.filter(m => m.type === 'shape').at(-1).parts.some(p => p.width === 330 && Math.abs(p.x - 422) * 1.5 <= .5));
});

test('Windows tags the visible bar and reports movement and settlement for the same document', async t => {
  const page = await fixture(t, 'light', 1.5, 'Win32');
  await page.setViewportSize({ width: 752, height: 640 });
  await show(page, 'recording');
  const id = await page.evaluate(() => {
    emit({ type: 'shape' });
    return sent.find(m => m.type === 'ready').shapeId;
  });
  assert.ok(id);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const small of [true, false]) {
    await page.evaluate(on => { sent.length = 0; chooseCompact(on); }, small);
    await page.waitForFunction(() => !changing && sent.some(m => m.type === 'shape' && m.moving === false));
    const { frames, width } = await page.evaluate(() => ({
      frames: sent.filter(m => m.type === 'shape'), width: visibleBarRect().width,
    }));
    assert.ok(frames.some(m => m.moving));
    assert.equal(frames.at(-1).moving, false);
    for (const m of frames) {
      assert.equal(m.shapeId, id);
      assert.equal(m.parts.filter(p => p.surface).length, 1);
      assert.equal(m.parts[0].height, 40);
    }
    assert.equal(frames.at(-1).parts[0].width, width);
  }
  // A retry must answer even when no pixel changed since the last report.
  await page.evaluate(() => { sent.length = 0; emit({ type: 'shape', refresh: true }); });
  await page.waitForFunction(id => sent.some(m => m.type === 'shape' && m.shapeId === id && !m.moving), id);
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
  for (const id of ['stop', 'speaker', 'small']) for (const [dx, delay] of [[1, 50], [8, 550]]) {
    if (id === 'small' && dx === 1) {
      await page.evaluate(() => chooseCompact(true));
      await page.waitForFunction(() => !changing);
    }
    const button = page.locator(id === 'speaker' ? '#speaker' : '#stop');
    const r = await button.boundingBox();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y);
    await page.evaluate(() => press.el.releasePointerCapture(press.id));
    await page.mouse.move(x + 9, y);
    await page.waitForFunction(() => !press && !pressedPointers.size);
    await page.waitForTimeout(delay);
    await page.mouse.up();
    assert.deepEqual(await actions(page), id !== 'small' || dx < 4 ? [] : ['start', 'move', 'end']);
    await page.locator('#stop').press('Space');
    assert.deepEqual(await actions(page), ['stop']);
    await button.click();
    assert.deepEqual(await actions(page), [id === 'speaker' ? 'mute' : 'stop']);
  }
});

test('Stop shows its shortcut separately from the label and remaining minutes', async t => {
  const page = await fixture(t);
  for (const platform of ['darwin', 'win32', 'linux']) {
    const stop = keyText(defaultHotkeys(platform).stop, platform);
    const chip = platform === 'darwin' ? '⌥⇧.' : 'Ctrl+Alt+Shift+.';
    for (const near of [false, true]) {
      await page.mouse.move(0, 0);
      await show(page, 'recording', { keys: { stop }, limitMs: near ? 964000 : null });
      await page.locator('#stop').hover();
      await page.waitForFunction(() => tipOn === stopBtn);
      await shot(page, 'stop-tip-' + platform + (near ? '-limit' : ''));
      assert.equal(await page.locator('#tip-text').innerText(), near ? 'Stop · 4 min left' : 'Stop');
      assert.equal(await page.locator('#tip-keys').innerText(), chip);
      assert.ok(await page.locator('#tip-keys').isVisible());
    }
  }
});

test('Expand during shrink always restores Pause focus without stopping', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const key of ['click', 'Enter', 'Space']) {
    await page.mouse.move(0, 0);
    await holdReveal(page, true, 315);
    const pad = page.locator('#expand');
    if (key === 'click') {
      const r = await pad.boundingBox();
      await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
    } else await pad.press(key);
    await page.evaluate(() => motion.play());
    await page.waitForFunction(() => !changing && sizeMode === 'peek' && document.activeElement === mainBtn);
    assert.deepEqual(await actions(page), []);
    await page.evaluate(() => chooseCompact(false));
    await page.waitForFunction(() => !changing);
  }
});

for (const theme of ['light', 'dark']) for (const scale of [1, 1.5]) {
  test(theme + ' ' + scale + ' reveal keeps Stop fixed, tracks X11 shape and clips input', async t => {
    const page = await fixture(t, theme, scale);
    await show(page, 'recording');
    await page.waitForFunction(() => !mainBtn.classList.contains('morphing'));
    await page.evaluate(() => emit({ type: 'shape' }));
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const stop = await page.locator('#stop').boundingBox();
    const full = await clientBox(page, '#bar');
    for (const small of [true, false]) {
      await page.evaluate(on => {
        chooseCompact(on);
        window.motion = barFrame.getAnimations().find(a => a.effect.getTiming().duration === 420);
        motion.pause();
      }, small);
      for (const percent of [0, 50, 100]) {
        const frame = await page.evaluate(async pct => {
          motion.currentTime = 420 * pct / 100;
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const b = visibleBarRect();
          return {
            shape: sent.filter(m => m.type === 'shape').at(-1).parts[0],
            x: b.x, width: b.width, height: b.height, clip: getComputedStyle(bar).clipPath,
            leftHit: document.elementFromPoint(b.left - 2, b.y + 20)?.closest('#bar') != null,
            rightHit: document.elementFromPoint(b.right + 2, b.y + 20)?.closest('#bar') != null,
          };
        }, percent);
        assert.deepEqual(await page.locator('#stop').boundingBox(), stop);
        assert.equal(frame.height, 40);
        assert.equal(frame.shape.radius, 20);
        assert.equal(frame.shape.x, frame.x);
        assert.equal(frame.shape.width, frame.width);
        assert.equal(frame.leftHit || frame.rightHit, false);
        assert.match(frame.clip, /inset/);
        if (percent === 50) assert.ok(frame.width > stop.width + 35 && frame.width < full.width);
        else if ((percent === 100) === small) {
          assert.ok(Math.abs(frame.x - (stop.x - 31)) <= 1);
          assert.ok(Math.abs(frame.width - (stop.width + 35)) <= 1);
        } else assert.equal(frame.width, full.width);
        await shot(page, [theme, scale * 100, small ? 'shrink' : 'expand', percent].join('-'));
      }
      await page.evaluate(() => motion.finish());
      await page.waitForFunction(() => !changing);
    }
  });
}

test('a stationary pointer peeks after cooling and clipped controls pass through', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  const mic = await page.locator('#ch-me').boundingBox();
  await page.mouse.move(mic.x + 15, mic.y + 15);
  await page.evaluate(() => chooseCompact(true));
  await page.waitForFunction(() => sent.filter(m => m.type === 'hit').at(-1)?.over === false);
  await page.mouse.move(mic.x + 16, mic.y + 15);
  assert.equal(await page.evaluate(() => sent.filter(m => m.type === 'hit').at(-1).over), false);
  await page.locator('#stop').hover();
  await page.waitForFunction(() => sizeMode === 'peek');
  await page.mouse.move(0, 0);
  await page.waitForFunction(() => compactActive());
  await page.locator('#stop').hover();
  await page.waitForFunction(() => sizeMode === 'peek');
});

for (const motion of ['reduce', 'no-preference']) {
  test('a transcript resize across automatic shrink waits for pointer exit, motion ' + motion, async t => {
    const page = await fixture(t);
    await page.setViewportSize({ width: 752, height: 640 });
    await page.emulateMedia({ reducedMotion: motion });
    await show(page, 'recording', { captions: true, transcript: true, txHeight: 175, running: true, minimised: true });
    await page.waitForTimeout(1100);
    const grip = page.locator('#tx-grip');
    const box = await grip.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 35);
    await page.waitForTimeout(1400);
    const visible = () => page.evaluate(() => [txBox.offsetHeight, getComputedStyle(txBox).opacity, changing, compactActive()]);
    assert.deepEqual(await visible(), [210, '1', false, false]);
    await page.mouse.up();
    assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'tx-height').map(m => m.height)), [210]);
    await page.waitForTimeout(1350);
    assert.deepEqual(await visible(), [210, '1', false, false]);
    await page.mouse.move(1, 1);
    await page.waitForTimeout(1050);
    assert.deepEqual(await visible(), [210, '1', false, false]);
    await page.waitForFunction(() => compactActive(), null, { timeout: 700 });
    await page.waitForFunction(() => !changing);
    assert.deepEqual(await visible(), [210, '1', false, true]);
    await page.locator('#expand').click();
    await page.waitForFunction(() => !changing && txOn && getComputedStyle(txBox).opacity === '1');
    assert.deepEqual(await visible(), [210, '1', false, false]);
  });
}

test('a manual shrink during resize waits for cancellation, saves first and uses the peek delay outside', async t => {
  const page = await fixture(t);
  await page.setViewportSize({ width: 752, height: 640 });
  await show(page, 'recording', { captions: true, transcript: true, txHeight: 175 });
  const events = await page.evaluate(() => {
    const grip = (type, screenY) => txGrip.dispatchEvent(new PointerEvent(type, {
      pointerId: 42, bubbles: true, screenY, clientX: 1, clientY: 1,
    }));
    const actions = () => sent.filter(m => ['minimise', 'tx-height'].includes(m.type));
    grip('pointerdown', 200);
    grip('pointermove', 165);
    emit({ type: 'toggle-minimise' });
    const held = [txBox.offsetHeight, sizeMode, actions()];
    grip('pointercancel', 165);
    return { held, actions: actions() };
  });
  assert.deepEqual(events.held, [210, 'full', []]);
  assert.deepEqual(events.actions, [{ type: 'tx-height', height: 210 }, { type: 'minimise', on: true }]);
  await page.waitForTimeout(1000);
  assert.equal(await page.locator('#tx').isVisible(), true);
  await page.waitForFunction(() => compactActive(), null, { timeout: 700 });
});

test('a resize interrupted by hiding the transcript never saves a hidden height', async t => {
  const page = await fixture(t);
  await page.setViewportSize({ width: 752, height: 640 });
  await show(page, 'recording', { captions: true, transcript: true, txHeight: 175 });
  await page.locator('#tx-grip').hover();
  await page.mouse.down();
  await page.mouse.move(350, 300);
  await show(page, 'stopping');
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'tx-height')), []);
});

for (const motion of ['reduce', 'no-preference']) {
  test('the inline transcript keeps its input shape through Minimise and peek, motion ' + motion, async t => {
    const page = await fixture(t);
    await page.setViewportSize({ width: 752, height: 400 });
    await page.evaluate(() => emit({ type: 'shape' }));
    const live = { captions: true, transcript: true, running: true };
    await show(page, 'recording', live);
    const hasTranscript = () => page.evaluate(() => sent.filter(m => m.type === 'shape').at(-1).parts.some(p => p.height > 40));
    await page.waitForFunction(() => sent.filter(m => m.type === 'shape').at(-1).parts.length === 2);
    assert.equal(await hasTranscript(), true);
    await page.emulateMedia({ reducedMotion: motion });
    const before = await clientBox(page, '#tx');
    await page.evaluate(() => chooseCompact(true));
    await page.waitForFunction(() => !changing && compactActive());
    assert.deepEqual(await clientBox(page, '#tx'), before);
    assert.ok(await page.evaluate(() => txOn && !txBox.inert && getComputedStyle(txBox).opacity === '1'));
    assert.ok(await hasTranscript());
    for (const off of [{ captions: false }, { txPopped: true }]) {
      await page.evaluate(state => emit({ type: 'state', state }), off);
      await page.waitForFunction(() => txBox.hidden && sent.filter(m => m.type === 'shape').at(-1).parts.length === 1);
      assert.ok(await page.evaluate(() => compactActive()));
      await page.evaluate(() => emit({ type: 'state', state: { captions: true, txPopped: false } }));
      await page.waitForFunction(() => txOn && getComputedStyle(txBox).opacity === '1' && sent.filter(m => m.type === 'shape').at(-1).parts.length === 2);
      assert.ok(await page.evaluate(() => compactActive()));
    }
    await page.locator('#stop').hover();
    await page.waitForFunction(() => !changing && sizeMode === 'peek' && txOn);
    assert.equal(await hasTranscript(), true);
    await show(page, 'recording', { ...live, minimised: false });
    await page.waitForFunction(() => sizeMode === 'full' && !changing);
    assert.equal(await hasTranscript(), true);
  });
}

test('Saving cannot send another Stop from the keyboard', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  await page.locator('#stop').press('Enter');
  await show(page, 'stopping');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  assert.deepEqual(await actions(page), ['stop']);
});

async function holdReveal(page, small, ms) {
  await page.evaluate(({ small, ms }) => {
    if (small) emit({ type: 'toggle-minimise' });
    else changeSize('peek');
    window.motion = barFrame.getAnimations()[0];
    motion.pause();
    motion.currentTime = ms;
  }, { small, ms });
}

async function center(page, selector) {
  const r = await page.locator(selector).boundingBox();
  return [r.x + r.width / 2, r.y + r.height / 2];
}

test('Stop interrupts either reveal immediately and every Saving frame has a shaped surface', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    emit({ type: 'shape' });
    const sendAction = window.callmd.send;
    window.callmd.send = (channel, msg) => {
      sendAction(channel, msg);
      if (msg.type === 'stop') emit({ type: 'state', state: { status: 'stopping' } });
    };
  });
  for (const small of [true, false]) for (const ms of [90, 210, 390]) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await show(page, 'recording', { minimised: false });
    if (!small) await page.evaluate(() => chooseCompact(true));
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await holdReveal(page, small, ms);
    await page.mouse.click(...await center(page, '#stop'));
    const result = await page.evaluate(async () => {
      const frames = [];
      const start = performance.now();
      do {
        const b = visibleBarRect(), s = statusEl.getBoundingClientRect();
        frames.push(!changing && sizeMode === 'full' && statusEl.textContent === 'Saving' &&
          s.width > 0 && s.left >= b.left && s.right <= b.right && b.width === bar.getBoundingClientRect().width);
        await new Promise(requestAnimationFrame);
      } while (performance.now() - start < 500);
      const messages = sent.splice(0);
      const parts = messages.filter(m => m.type === 'shape').map(m => m.parts[0]);
      return {
        stops: messages.filter(m => m.type === 'stop').length,
        visible: frames.every(Boolean),
        shaped: parts.every(p => p?.height === 40 && p.width > 0 && p.radius === 20),
        final: parts.at(-1)?.width === visibleBarRect().width,
      };
    });
    assert.deepEqual(result, { stops: 1, visible: true, shaped: true, final: true }, JSON.stringify({ small, ms, result }));
  }
});

test('peek shields the original Expand pad until full and waves use elapsed time', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await holdReveal(page, true, 0);
  const wave = async (ms, expected) => {
    const values = await page.evaluate(time => {
      motion.currentTime = time;
      const level = expandBtn.querySelector('.levels');
      return [Number(getComputedStyle(expandBtn).opacity), new DOMMatrix(getComputedStyle(level).transform).a];
    }, ms);
    assert.ok(Math.abs(values[0] - expected) < .001 && Math.abs(values[1] - (.2 + .8 * expected)) < .001, JSON.stringify({ ms, expected, values }));
  };
  await wave(210, 0);
  await wave(315, .5);
  await wave(420, 1);
  await page.evaluate(() => motion.finish());
  await page.waitForFunction(() => !changing);
  const point = await center(page, '#expand');
  await holdReveal(page, false, 0);
  await wave(0, 1);
  for (const ms of [10, 100, 147, 200, 400]) {
    await wave(ms, Math.max(0, 1 - ms / 147));
    await page.mouse.click(...point);
    assert.equal(await page.evaluate(() => pendingClick), null);
  }
  await wave(420, 0);
  await page.evaluate(() => motion.finish());
  await page.waitForFunction(() => !changing);
  assert.deepEqual(await actions(page), []);
  await page.mouse.click(...point);
  assert.deepEqual(await actions(page), ['main']);
});

async function measureWaveBars(page) {
  return page.evaluate(() => {
    const s = devicePixelRatio;
    const svg = expandBtn.querySelector('.levels');
    const lr = svg.getBoundingClientRect();
    const bars = [...svg.querySelectorAll('rect')].map(el => {
      const r = el.getBoundingClientRect();
      return {
        leftPx: r.left * s,
        rightPx: r.right * s,
        topPx: r.top * s,
        bottomPx: r.bottom * s,
        widthPx: r.width * s,
        heightPx: r.height * s,
      };
    });
    const minBar = bars.reduce((a, b) => (a.heightPx < b.heightPx ? a : b));
    return {
      dpr: s,
      barPx: Math.max(1, Math.round(2.5 * s)),
      gapPx: Math.max(1, Math.round(2 * s)),
      svgLeftPx: lr.left * s,
      svgTopPx: lr.top * s,
      midY: Math.floor((Math.round(minBar.topPx) + Math.round(minBar.bottomPx)) / 2),
      bars,
    };
  });
}

// The scan reads the bars at rest: a compositor-animated bar is rasterised once and scaled, so its mid-motion edge
// pixels are not the snapped geometry. The animated frames are covered by the geometry assertions instead.
async function scanWaveMidline(page, animatedMeta) {
  // Rest means no animation and no promoted layer: the same pixels as reduced motion, a paused or a still wave. The
  // rules below switch the moving-state rendering off without touching the page's own state or media settings.
  const style = await page.addStyleTag({ content: '.levels svg { animation: none !important; transform: none !important; will-change: auto !important; } .levels rect { x: var(--x, 1.5px) !important; y: var(--y0, 4px) !important; }' });
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const meta = await measureWaveBars(page);
  const png = await page.screenshot();
  await style.evaluate(el => el.remove());
  return scanWaveImage(page, png, meta);
}

async function scanWaveImage(page, png, meta) {
  return page.evaluate(async ({ b64, meta }) => {
    const bmp = await createImageBitmap(new Blob([Uint8Array.fromBase64(b64)], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const x0 = Math.round(meta.bars[0].leftPx) - 2;
    const x1 = Math.round(meta.bars[2].rightPx) + 2;
    const row = Array.from(new Uint32Array(ctx.getImageData(x0, meta.midY, x1 - x0, 1).data.buffer));
    const bg = row[0];
    const runs = [];
    for (const px of row) {
      const fg = px !== bg;
      if (!runs.length || runs.at(-1).fg !== fg) runs.push({ fg, len: 1 });
      else runs.at(-1).len += 1;
    }
    return { uniqueColors: new Set(row).size, runs, meta };
  }, { b64: png.toString('base64'), meta });
}

function assertWaveGeometry(meta, label, strict = false) {
  const { barPx, gapPx, bars } = meta;
  // Layout stores CSS lengths in 1/64 px; allow that much in device pixels.
  const tol = meta.dpr / 32 + 0.005;
  assert.equal(bars.length, 3, `${label}: 3 bars`);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    // Moving bars sit on compositor layers, offset from the CSS box, so absolute edges are asserted only at rest;
    // the running scan checks their painted gaps.
    if (strict) {
      assert.ok(Math.abs(b.leftPx - Math.round(b.leftPx)) < tol, `${label} bar ${i} left=${b.leftPx}`);
      assert.ok(Math.abs(b.rightPx - Math.round(b.rightPx)) < tol, `${label} bar ${i} right=${b.rightPx}`);
    }
    assert.ok(Math.abs(b.widthPx - barPx) < tol, `${label} bar ${i} width=${b.widthPx} vs ${barPx}`);
  }
  const gap1 = bars[1].leftPx - bars[0].rightPx;
  const gap2 = bars[2].leftPx - bars[1].rightPx;
  assert.ok(Math.abs(gap1 - gapPx) < tol, `${label} gap1=${gap1} vs ${gapPx}`);
  assert.ok(Math.abs(gap2 - gapPx) < tol, `${label} gap2=${gap2} vs ${gapPx}`);
  assert.ok(Math.abs(gap1 - gap2) < tol, `${label} equal gaps: ${gap1} vs ${gap2}`);
}

function assertWavePixels(scan, animatedMeta, label) {
  const meta = scan.meta;
  assert.equal(scan.uniqueColors, 2, `${label}: sharp 2-color scanline`);
  const fgRuns = scan.runs.filter(r => r.fg).map(r => r.len);
  const gapRuns = scan.runs.slice(1, -1).filter(r => !r.fg).map(r => r.len);
  assert.deepEqual(fgRuns, [meta.barPx, meta.barPx, meta.barPx], `${label}: painted bar widths`);
  assert.deepEqual(gapRuns, [meta.gapPx, meta.gapPx], `${label}: painted gaps`);
}

test('the running and idle wave animations cause no layout per frame', async t => {
  for (const [dpr, mode] of [1, 1.5, 2].flatMap(d => [[d, 'voice'], [d, 'idle']])) {
    const page = await fixture(t, 'light', dpr, Number.isInteger(dpr) ? 'MacIntel' : 'Win32');
    await page.setViewportSize({ width: 752, height: 180 });
    await show(page, 'recording', { running: true });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
      emit({ type: 'state', state: { status: 'recording', micSilent: false } });
      caps.speakingUntil.me = 0;
      chooseCompact(true);
    });
    await page.waitForSelector('#bar[data-size="small"]:not([data-changing])');
    await page.evaluate(voice => {
      if (voice) caps.speakingUntil.me = Date.now() + 60000;
      render();
      if (expandBtn.querySelector('.levels').getAnimations({ subtree: true }).length !== 3) throw new Error('wave not animating');
    }, mode === 'voice');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const layouts = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'LayoutCount').value;
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const before = await layouts();
    await page.evaluate(() => new Promise(r => { let n = 0; const f = () => (++n < 40 ? requestAnimationFrame(f) : r()); requestAnimationFrame(f); }));
    const used = (await layouts()) - before;
    assert.ok(used <= 1, `${dpr}x ${mode}: ${used} layouts in 40 frames of the running wave (at most 1)`);
    await cdp.detach();
  }
});

const WAVE_STATES = {
  silence: { state: { status: 'recording', running: true, muted: {}, micSilent: false }, me: 0, them: 0, anims: 'idle-breath' },
  you: { state: { status: 'recording', running: true, muted: {}, micSilent: false }, me: 60000, them: 0, anims: 'mic-activity' },
  them: { state: { status: 'recording', running: true, muted: {}, micSilent: false }, me: 0, them: 60000, anims: 'mic-activity' },
  paused: { state: { status: 'paused', running: false, muted: {}, micSilent: false }, me: 60000, them: 60000, anims: null },
};
for (const [name, ws] of Object.entries(WAVE_STATES)) test(`the wave (${name}) keeps clear background columns in both gaps at every scale`, async t => {
  for (const [theme, dpr] of [['light', 1], ['light', 1.2], ['light', 1.25], ['light', 1.5], ['light', 2], ['dark', 1.2], ['dark', 1.25]]) {
    const page = await fixture(t, theme, dpr, Number.isInteger(dpr) ? 'MacIntel' : 'Win32');
    await page.setViewportSize({ width: 752, height: 180 });
    await show(page, 'recording', { running: true });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(({ ws }) => {
      emit({ type: 'state', state: ws.state });
      caps.speakingUntil.me = ws.me ? Date.now() + ws.me : 0;
      caps.speakingUntil.them = ws.them ? Date.now() + ws.them : 0;
      chooseCompact(true);
    }, { ws });
    await page.waitForSelector('#bar[data-size="small"]:not([data-changing])');
    await page.evaluate(() => {
      render();
      emit({ type: 'layout', layout: { h: 'center', barSide: 24, workLeft: 0, workRight: 752 } });
      return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const gapPx = Math.max(1, Math.round(2 * dpr));
    // The parent allows one fewer clear column than the nominal gap, because the compositor may spread an edge.
    const need = Math.max(1, gapPx - 1);
    const names = await page.evaluate(() => [...new Set(expandBtn.querySelector('.levels').getAnimations({ subtree: true }).map(a => a.animationName))]);
    assert.deepEqual(names, ws.anims ? [ws.anims] : [], `${name}: wave animation names`);
    for (const ms of ws.anims ? [0, 200, 400, 600, 800, 950] : [0]) {
      await page.evaluate(time => {
        for (const a of expandBtn.querySelector('.levels').getAnimations({ subtree: true })) { a.pause(); a.currentTime = time; }
        return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, ms);
      const box = await page.evaluate(() => { const r = expandBtn.querySelector('.levels').getBoundingClientRect(); return { x: r.x - 4, y: r.y + r.height / 2, w: r.width + 8 }; });
      const png = await page.screenshot();
      const gaps = await page.evaluate(async ({ b64, box, dpr }) => {
        const bmp = await createImageBitmap(new Blob([Uint8Array.fromBase64(b64)], { type: 'image/png' }));
        const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
        ctx.drawImage(bmp, 0, 0);
        const row = Array.from(new Uint32Array(ctx.getImageData(Math.round(box.x * dpr), Math.floor(box.y * dpr), Math.round(box.w * dpr), 1).data.buffer));
        const fg = row.map(v => v !== row[0]);
        const out = []; let run = 0;
        for (let i = fg.indexOf(true); i <= fg.lastIndexOf(true); i++) { if (!fg[i]) run++; else { if (run) out.push(run); run = 0; } }
        return out;
      }, { b64: png.toString('base64'), box, dpr });
      if (ws.anims && dpr === 1.25 && ms === 0) {
        const origins = await page.evaluate(() => [...expandBtn.querySelectorAll('.levels svg')].map(e => [getComputedStyle(e).transformOrigin.split(' ')[1], getComputedStyle(e).getPropertyValue('--mcy')]));
        for (const [origin, mcy] of origins) assert.equal(parseFloat(origin).toFixed(2), parseFloat(mcy).toFixed(2), `${name} ${theme}: moving transform-origin is --mcy (${origin} vs ${mcy})`);
      }
      assert.equal(gaps.length, 2, `${name} ${theme} ${dpr}x t=${ms}: both gaps keep a clear column (got ${JSON.stringify(gaps)})`);
      for (const g of gaps) assert.ok(g >= need, `${name} ${theme} ${dpr}x t=${ms}: gap has ${g} clear columns, needs ${need}`);
    }
  }
});

test('a hidden minimised bar runs no wave animation, and restarts in the right state when shown', async t => {
  const page = await fixture(t, 'light', 1, 'MacIntel');
  await page.setViewportSize({ width: 752, height: 180 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const full = { status: 'recording', running: true, muted: {}, micSilent: false, signedIn: true, visible: true, captions: false, elapsedMs: 724000, limitMs: null, keys: { stop: 'a', record: 'b' }, screen: { available: true, display: 1, state: 'recording', label: 'Display 1' } };
  await page.evaluate(s => { emit({ type: 'state', state: s }); caps.speakingUntil.me = 0; caps.speakingUntil.them = 0; chooseCompact(true); }, full);
  await page.waitForSelector('#bar[data-size="small"]:not([data-changing])');
  const wave = () => page.evaluate(() => {
    render();
    const lv = expandBtn.querySelector('.levels');
    return { live: lv.classList.contains('live'), idle: lv.classList.contains('idle'), names: [...new Set(lv.getAnimations({ subtree: true }).map(a => a.animationName))], promoted: [...lv.querySelectorAll('svg')].some(e => getComputedStyle(e).willChange === 'transform') };
  });
  assert.deepEqual(await wave(), { live: false, idle: true, names: ['idle-breath'], promoted: true }, 'silent and shown: breathes');
  // Hidden by the app.
  await page.evaluate(s => emit({ type: 'state', state: { ...s, visible: false } }), full);
  assert.deepEqual(await wave(), { live: false, idle: false, names: [], promoted: false }, 'hidden: no animation, no layer');
  // Speech arrives while hidden: still nothing.
  await page.evaluate(() => { caps.speakingUntil.them = Date.now() + 60000; });
  assert.deepEqual(await wave(), { live: false, idle: false, names: [], promoted: false }, 'speech while hidden: no animation');
  // Shown again: the voice wave, because someone is speaking.
  await page.evaluate(s => emit({ type: 'state', state: s }), full);
  assert.deepEqual(await wave(), { live: true, idle: false, names: ['mic-activity'], promoted: true }, 'shown again with speech: voice wave');
  await page.evaluate(() => { caps.speakingUntil.them = 0; });
  assert.deepEqual(await wave(), { live: false, idle: true, names: ['idle-breath'], promoted: true }, 'shown again, quiet: breath');
  // Hidden in the middle of Expand (full is already the size mode and the change is still running).
  await page.evaluate(() => { caps.speakingUntil.them = 0; });
  assert.equal((await wave()).idle, true, 'quiet and shown before the expand');
  await page.evaluate(() => chooseCompact(false));
  await page.waitForFunction(() => changing && sizeMode === 'full');
  await page.evaluate(s => emit({ type: 'state', state: { ...s, visible: false } }), full);
  assert.deepEqual(await wave(), { live: false, idle: false, names: [], promoted: false }, 'app-hidden mid-Expand: no animation, no layer');
  await page.waitForFunction(() => !changing);
  await page.evaluate(s => { emit({ type: 'state', state: s }); chooseCompact(true); }, full);
  await page.waitForSelector('#bar[data-size="small"]:not([data-changing])');
  await page.evaluate(() => chooseCompact(false));
  await page.waitForFunction(() => changing && sizeMode === 'full');
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  assert.deepEqual(await wave(), { live: false, idle: false, names: [], promoted: false }, 'document-hidden mid-Expand: no animation, no layer');
  await page.waitForFunction(() => !changing);
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.evaluate(() => chooseCompact(true));
  await page.waitForSelector('#bar[data-size="small"]:not([data-changing])');
  await page.evaluate(() => { render(); });
  // Hidden by the window (document visibility).
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  assert.deepEqual(await wave(), { live: false, idle: false, names: [], promoted: false }, 'document hidden: no animation, no layer');
  await page.evaluate(() => { caps.speakingUntil.me = Date.now() + 60000; });
  assert.deepEqual(await wave(), { live: false, idle: false, names: [], promoted: false }, 'speech while the document is hidden: no animation');
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  assert.deepEqual(await wave(), { live: true, idle: false, names: ['mic-activity'], promoted: true }, 'document visible again: voice wave');
});

test('the wave state (idle, voice, still) changes no box on the shrunk bar', async t => {
  for (const dpr of [1, 1.5, 2]) {
    const page = await fixture(t, 'light', dpr, Number.isInteger(dpr) ? 'MacIntel' : 'Win32');
    await page.setViewportSize({ width: 752, height: 180 });
    await show(page, 'recording', { running: true });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => { caps.speakingUntil.me = 0; chooseCompact(true); });
    await page.waitForSelector('#bar[data-size="small"]:not([data-changing])');
    const boxes = async () => {
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      return page.evaluate(() => ['#bar', '#expand', '#stop'].map(q => { const r = document.querySelector(q).getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));
    };
    await page.evaluate(() => render());
    const idle = await boxes();
    await page.evaluate(() => { caps.speakingUntil.me = Date.now() + 60000; render(); });
    const voice = await boxes();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const still = await boxes();
    assert.deepEqual(voice, idle, `${dpr}x voice vs idle boxes`);
    assert.deepEqual(still, idle, `${dpr}x reduced motion vs idle boxes`);
  }
});

test('wave bars have whole-pixel widths, equal whole-pixel gaps and sharp vertical edges across scales and animation frames', async t => {
  const cases = [
    ['light', [1, 1.2, 1.25, 1.5, 1.75, 2]],
    ['dark', [1, 1.5, 2]],
  ];
  for (const [theme, dprs] of cases) for (const dpr of dprs) {
    const docks = theme === 'light' && [1, 1.5, 2].includes(dpr) ? ['center', 'left', 'right'] : ['center'];
    const page = await fixture(t, theme, dpr, Number.isInteger(dpr) ? 'MacIntel' : 'Win32');
    await page.setViewportSize({ width: 752, height: 180 });
    await show(page, 'recording', { running: true });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
      emit({ type: 'state', state: { status: 'recording', micSilent: false } });
      caps.speakingUntil.me = Date.now() + 60000;
      chooseCompact(true);
    });
    await page.waitForSelector('#bar[data-size="small"]:not([data-changing])');
    await page.evaluate(() => {
      render();
      const lvl = expandBtn.querySelector('.levels');
      const anims = lvl.getAnimations({ subtree: true });
      if (anims.length !== 3) throw new Error('Expected 3 wave animations, got ' + anims.length);
      for (const a of anims) a.pause();
    });

    for (const dock of docks) {
      await page.evaluate(h => emit({ type: 'layout', layout: { h, barSide: 24, workLeft: 0, workRight: 752 } }), dock);
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

      let baseLefts = null;
      const heightsByTime = new Map();
      for (const ms of [0, 125, 250, 375, 500, 750]) {
        await page.evaluate(time => {
          for (const a of expandBtn.querySelector('.levels').getAnimations({ subtree: true })) a.currentTime = time;
        }, ms);
        const meta = await measureWaveBars(page);
        assertWaveGeometry(meta, `${theme} ${dpr}x ${dock} t=${ms}`);
        const lefts = meta.bars.map(b => b.leftPx);
        if (!baseLefts) baseLefts = lefts;
        else {
          for (let i = 0; i < 3; i++) {
            assert.ok(Math.abs(lefts[i] - baseLefts[i]) < 0.01, `${theme} ${dpr}x ${dock} t=${ms} x drift`);
          }
        }
        heightsByTime.set(ms, meta.bars.map(b => b.heightPx));
        if (dock === 'center' && [0, 250, 500].includes(ms)) {
          const scan = await scanWaveMidline(page, meta);
          assertWavePixels(scan, meta, `${theme} ${dpr}x t=${ms}`);
        }
      }
      assert.ok(heightsByTime.get(0)[0] > heightsByTime.get(250)[0], `${theme} ${dpr}x ${dock}: height decreases smoothly at 250ms`);
      assert.ok(heightsByTime.get(250)[0] > heightsByTime.get(500)[0], `${theme} ${dpr}x ${dock}: height decreases smoothly to 500ms`);
    }
  }
});

test('wave bars respect reduced motion and re-snap across reveal transitions', async t => {
  for (const dpr of [1, 1.5, 2]) {
    const page = await fixture(t, 'light', dpr, 'Win32');
    await page.setViewportSize({ width: 752, height: 180 });
    await show(page, 'recording', { running: true });
    await page.evaluate(() => {
      emit({ type: 'state', state: { status: 'recording', micSilent: false } });
      caps.speakingUntil.me = Date.now() + 60000;
      chooseCompact(true);
    });
    await page.waitForSelector('#bar[data-size="small"]:not([data-changing])');
    await page.evaluate(() => render());
    const reducedAnims = await page.evaluate(() =>
      [...expandBtn.querySelectorAll('.levels svg')].flatMap(el => el.getAnimations()).length
    );
    assert.equal(reducedAnims, 0, `${dpr}x: reduced motion has no running wave animations (live)`);
    await page.evaluate(() => {
      caps.speakingUntil.me = 0;
      caps.speakingUntil.them = 0;
      render();
    });
    const reducedIdle = await page.evaluate(() => ({
      live: expandBtn.querySelector('.levels').classList.contains('live'),
      idle: expandBtn.querySelector('.levels').classList.contains('idle'),
      anims: [...expandBtn.querySelectorAll('.levels svg')].flatMap(el => el.getAnimations()).length,
    }));
    assert.deepEqual(reducedIdle, { live: false, idle: true, anims: 0 }, `${dpr}x: reduced motion has no running wave animations (idle)`);
    const reducedMeta = await measureWaveBars(page);
    assertWaveGeometry(reducedMeta, `reduced ${dpr}x`, true);
    assertWavePixels(await scanWaveMidline(page, reducedMeta), reducedMeta, `reduced ${dpr}x`);

    // Drive full -> small -> peek -> small with motion enabled and verify settling.
    await page.evaluate(() => chooseCompact(false));
    await page.waitForFunction(() => sizeMode === 'full' && !changing && !bar.hasAttribute('data-changing'));
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => chooseCompact(true));
    await page.waitForFunction(() => sizeMode === 'small' && !changing && !bar.hasAttribute('data-changing'));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

    const pt = await center(page, '#stop');
    await page.mouse.move(...pt);
    await page.waitForFunction(() => sizeMode === 'peek' && !changing, null, { timeout: 4000 });
    await page.mouse.move(1, 1);
    await page.waitForFunction(() => sizeMode === 'small' && !changing && !bar.hasAttribute('data-changing'), null, { timeout: 4000 });
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

    const afterMeta = await measureWaveBars(page);
    assertWaveGeometry(afterMeta, `post-peek ${dpr}x`);
    assertWavePixels(await scanWaveMidline(page, afterMeta), afterMeta, `post-peek ${dpr}x`);
  }
});

test('shrunk wave breathes in silence, moves for either unmuted speaker, and stays still when paused or reduced', async t => {
  for (const theme of ['light', 'dark']) for (const dpr of [1, 1.5, 2]) {
    const page = await fixture(t, theme, dpr, Number.isInteger(dpr) ? 'MacIntel' : 'Win32');
    await page.setViewportSize({ width: 752, height: 180 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await show(page, 'recording', { running: true, muted: {}, micSilent: false });

    // Full bar stays unchanged with no wave classes or running animations.
    await page.evaluate(() => {
      caps.speakingUntil.me = Date.now() + 60000;
      caps.speakingUntil.them = 0;
      render();
    });
    const fullCheck = await page.evaluate(() => {
      const lv = expandBtn.querySelector('.levels');
      return {
        size: sizeMode,
        expandDisplay: getComputedStyle(expandBtn).display,
        live: lv.classList.contains('live'),
        idle: lv.classList.contains('idle'),
        anims: lv.getAnimations({ subtree: true }).length,
      };
    });
    assert.deepEqual(fullCheck, { size: 'full', expandDisplay: 'none', live: false, idle: false, anims: 0 }, `${theme} ${dpr}x full bar`);

    await page.evaluate(() => chooseCompact(true));
    await page.waitForSelector('#bar[data-size="small"]:not([data-changing])');
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

    const checkAnimatedWave = async (label, expectedClass, expectedAnim, expectedDuration, sampleTimes) => {
      const info = await page.evaluate(() => {
        const lv = expandBtn.querySelector('.levels');
        const anims = [...lv.querySelectorAll('svg')].map(el => {
          const list = el.getAnimations();
          return list.length === 1 ? {
            name: list[0].animationName,
            duration: list[0].effect.getTiming().duration,
            delay: list[0].effect.getTiming().delay,
          } : null;
        });
        for (const a of lv.getAnimations({ subtree: true })) a.pause();
        return {
          live: lv.classList.contains('live'),
          idle: lv.classList.contains('idle'),
          anims,
        };
      });
      assert.equal(info.live, expectedClass === 'live', `${label}: live class`);
      assert.equal(info.idle, expectedClass === 'idle', `${label}: idle class`);
      assert.deepEqual(info.anims, [
        { name: expectedAnim, duration: expectedDuration, delay: 0 },
        { name: expectedAnim, duration: expectedDuration, delay: -300 },
        { name: expectedAnim, duration: expectedDuration, delay: -600 },
      ], `${label}: animations`);

      let baseLefts = null;
      const samples = [];
      for (let idx = 0; idx < sampleTimes.length; idx++) {
        const ms = sampleTimes[idx];
        await page.evaluate(time => {
          for (const a of expandBtn.querySelector('.levels').getAnimations({ subtree: true })) a.currentTime = time;
        }, ms);
        const meta = await measureWaveBars(page);
        assertWaveGeometry(meta, `${label} t=${ms}`);
        const lefts = meta.bars.map(b => b.leftPx);
        if (!baseLefts) baseLefts = lefts;
        else {
          for (let i = 0; i < 3; i++) {
            assert.ok(Math.abs(lefts[i] - baseLefts[i]) < 0.01, `${label} t=${ms} bar ${i} x drift ${lefts[i]} vs ${baseLefts[i]}`);
          }
        }
        samples.push({ ms, heights: meta.bars.map(b => b.heightPx) });
        if (idx === 0 || idx === Math.floor(sampleTimes.length / 2)) {
          assertWavePixels(await scanWaveMidline(page, meta), meta, `${label} t=${ms}`);
        }
      }
      for (let i = 0; i < 3; i++) {
        const hs = samples.map(s => s.heights[i]);
        assert.ok(Math.max(...hs) - Math.min(...hs) > 0.8 * dpr, `${label} bar ${i} moves: ${hs.join(',')}`);
      }
      return samples;
    };

    // Silent: idle breath.
    await page.evaluate(() => {
      emit({ type: 'state', state: { status: 'recording', running: true, muted: {}, micSilent: false } });
      caps.speakingUntil.me = 0;
      caps.speakingUntil.them = 0;
      render();
    });
    const silentSamples = await checkAnimatedWave(`${theme} ${dpr}x silent`, 'idle', 'idle-breath', 1600, [0, 265, 530, 800, 1065, 1330]);
    const liveColor = await page.evaluate(() => getComputedStyle(expandBtn.querySelector('.levels')).color);

    // You speak: voice wave.
    await page.evaluate(() => {
      emit({ type: 'state', state: { status: 'recording', running: true, muted: {}, micSilent: false } });
      caps.speakingUntil.me = Date.now() + 60000;
      caps.speakingUntil.them = 0;
      render();
    });
    const youSamples = await checkAnimatedWave(`${theme} ${dpr}x you`, 'live', 'mic-activity', 1000, [0, 165, 330, 500, 665, 830]);
    const idleMin1 = Math.min(...silentSamples.map(s => s.heights[1]));
    const liveMin1 = Math.min(...youSamples.map(s => s.heights[1]));
    assert.ok(idleMin1 > liveMin1, `${theme} ${dpr}x: bar 1 idle breath min (${idleMin1}) gentler than voice wave (${liveMin1})`);

    // You muted / micSilent: falls back to idle breath.
    for (const [sub, patch] of [['you muted', { muted: { me: true }, micSilent: false }], ['micSilent', { muted: {}, micSilent: true }]]) {
      await page.evaluate(p => {
        emit({ type: 'state', state: { status: 'recording', running: true, ...p } });
        caps.speakingUntil.me = Date.now() + 60000;
        caps.speakingUntil.them = 0;
        render();
      }, patch);
      await checkAnimatedWave(`${theme} ${dpr}x ${sub}`, 'idle', 'idle-breath', 1600, [0, 265, 530, 800, 1065, 1330]);
    }

    // They speak (unmuted).
    await page.evaluate(() => {
      emit({ type: 'state', state: { status: 'recording', running: true, muted: {}, micSilent: false } });
      caps.speakingUntil.me = 0;
      caps.speakingUntil.them = Date.now() + 60000;
      render();
    });
    await checkAnimatedWave(`${theme} ${dpr}x them`, 'live', 'mic-activity', 1000, [0, 165, 330, 500, 665, 830]);

    // They speak while you are muted.
    await page.evaluate(() => {
      emit({ type: 'state', state: { status: 'recording', running: true, muted: { me: true }, micSilent: false } });
      caps.speakingUntil.me = 0;
      caps.speakingUntil.them = Date.now() + 60000;
      render();
    });
    await checkAnimatedWave(`${theme} ${dpr}x them (you muted)`, 'live', 'mic-activity', 1000, [0, 165, 330, 500, 665, 830]);

    // They speak while they are muted: idle breath.
    await page.evaluate(() => {
      emit({ type: 'state', state: { status: 'recording', running: true, muted: { them: true }, micSilent: false } });
      caps.speakingUntil.me = 0;
      caps.speakingUntil.them = Date.now() + 60000;
      render();
    });
    await checkAnimatedWave(`${theme} ${dpr}x them muted`, 'idle', 'idle-breath', 1600, [0, 265, 530, 800, 1065, 1330]);

    // Paused: still and amber, even with speaking timestamps active.
    await page.evaluate(() => {
      emit({ type: 'state', state: { status: 'paused', running: false, muted: {}, micSilent: false } });
      caps.speakingUntil.me = Date.now() + 60000;
      caps.speakingUntil.them = Date.now() + 60000;
      render();
      for (const a of document.getAnimations({ subtree: true })) {
        if (a.effect?.getTiming().iterations !== Infinity) {
          try { a.finish(); } catch {}
        }
      }
    });
    await page.waitForTimeout(350);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const pausedInfo = await page.evaluate(() => {
      const lv = expandBtn.querySelector('.levels');
      const probe = document.createElement('span');
      probe.style.color = 'var(--m3-amber)';
      bar.appendChild(probe);
      const amber = getComputedStyle(probe).color;
      probe.remove();
      return {
        live: lv.classList.contains('live'),
        idle: lv.classList.contains('idle'),
        anims: lv.getAnimations({ subtree: true }).length,
        color: getComputedStyle(lv).color,
        amber,
      };
    });
    assert.deepEqual({ live: pausedInfo.live, idle: pausedInfo.idle, anims: pausedInfo.anims }, { live: false, idle: false, anims: 0 }, `${theme} ${dpr}x paused`);
    assert.equal(pausedInfo.color, pausedInfo.amber, `${theme} ${dpr}x paused uses amber`);
    assert.notEqual(pausedInfo.color, liveColor, `${theme} ${dpr}x paused differs from recording color`);
    const pausedMeta = await measureWaveBars(page);
    assertWaveGeometry(pausedMeta, `${theme} ${dpr}x paused`);
    assertWavePixels(await scanWaveMidline(page, pausedMeta), pausedMeta, `${theme} ${dpr}x paused`);

    // Reduce Motion: still in every state.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (const [label, patch, me, them, expected] of [
      ['reduced silent', { status: 'recording', running: true, muted: {}, micSilent: false }, 0, 0, { live: false, idle: true }],
      ['reduced you', { status: 'recording', running: true, muted: {}, micSilent: false }, 60000, 0, { live: true, idle: false }],
      ['reduced them', { status: 'recording', running: true, muted: {}, micSilent: false }, 0, 60000, { live: true, idle: false }],
      ['reduced them (you muted)', { status: 'recording', running: true, muted: { me: true }, micSilent: false }, 0, 60000, { live: true, idle: false }],
      ['reduced paused', { status: 'paused', running: false, muted: {}, micSilent: false }, 60000, 60000, { live: false, idle: false }],
    ]) {
      await page.evaluate(({ p, meOffset, themOffset }) => {
        emit({ type: 'state', state: p });
        const now = Date.now();
        caps.speakingUntil.me = meOffset ? now + meOffset : 0;
        caps.speakingUntil.them = themOffset ? now + themOffset : 0;
        render();
      }, { p: patch, meOffset: me, themOffset: them });
      const rm = await page.evaluate(() => {
        const lv = expandBtn.querySelector('.levels');
        return {
          live: lv.classList.contains('live'),
          idle: lv.classList.contains('idle'),
          anims: lv.getAnimations({ subtree: true }).length,
        };
      });
      assert.deepEqual(rm, { ...expected, anims: 0 }, `${theme} ${dpr}x ${label}`);
      const rmMeta = await measureWaveBars(page);
      assertWaveGeometry(rmMeta, `${theme} ${dpr}x ${label}`);
      assertWavePixels(await scanWaveMidline(page, rmMeta), rmMeta, `${theme} ${dpr}x ${label}`);
    }

    // Expand back to full: wave classes cleared and zero animations running.
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
      emit({ type: 'state', state: { status: 'recording', running: true, muted: {}, micSilent: false } });
      caps.speakingUntil.me = Date.now() + 60000;
      chooseCompact(false);
    });
    await page.waitForFunction(() => sizeMode === 'full' && !changing && !bar.hasAttribute('data-changing'));
    await page.evaluate(() => render());
    const expandedInfo = await page.evaluate(() => {
      const lv = expandBtn.querySelector('.levels');
      return {
        live: lv.classList.contains('live'),
        idle: lv.classList.contains('idle'),
        anims: lv.getAnimations({ subtree: true }).length,
      };
    });
    assert.deepEqual(expandedInfo, { live: false, idle: false, anims: 0 }, `${theme} ${dpr}x back to full`);
  }
});

for (const scale of [1, 1.5, 2]) test('Starting and Saving share the button centre at ' + scale + '×', async t => {
  const page = await fixture(t, 'light', scale, scale === 1.5 ? 'Win32' : 'MacIntel');
  await page.setViewportSize({ width: 752, height: 180 });
  await show(page, 'idle');
  await page.waitForTimeout(100);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const status of ['starting', 'stopping']) {
    await show(page, status);
    const samples = await page.locator('#main').evaluate(async b => {
      const rows = [];
      const start = performance.now();
      do {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const ring = getComputedStyle(b, '::before');
        const box = b.getBoundingClientRect();
        const dot = b.querySelector('.dot').getBoundingClientRect();
        const x = parseFloat(ring.left) + parseFloat(ring.marginLeft) + parseFloat(ring.width) / 2 + parseFloat(ring.borderLeftWidth);
        const y = parseFloat(ring.top) + parseFloat(ring.marginTop) + parseFloat(ring.height) / 2 + parseFloat(ring.borderTopWidth);
        rows.push([x - box.width / 2, y - box.height / 2,
          dot.left + dot.width / 2 - box.left - x, dot.top + dot.height / 2 - box.top - y]);
      } while (performance.now() - start < 450);
      return rows;
    });
    for (const row of samples) assert.ok(row.every(n => Math.abs(n * scale) <= .25), status + ' ' + row);
  }
});

for (const scale of [1, 1.5, 2]) test('Starting and Saving paint the arc on the track at ' + scale + '×', async t => {
  const page = await fixture(t, 'light', scale, scale === 1.5 ? 'Win32' : 'MacIntel');
  await page.setViewportSize({ width: 752, height: 180 });
  for (const [status, radius] of [['starting', 10], ['stopping', 6]]) for (const colorScheme of ['light', 'dark']) {
    await show(page, status);
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    const capture = async css => {
      const style = await page.addStyleTag({ content: css });
      const png = await page.locator('#main').screenshot();
      await style.evaluate(el => el.remove());
      return png.toString('base64');
    };
    const images = [
      (await page.locator('#main').screenshot()).toString('base64'),
      await capture('#main::before { visibility: hidden !important }'),
      await capture('#main::before, #main > * { visibility: hidden !important }'),
    ];
    const axes = await page.evaluate(async ([images, radius]) => {
      const contexts = await Promise.all(images.map(async data => {
        const image = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)], { type: 'image/png' }));
        const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
        ctx.drawImage(image, 0, 0);
        return ctx;
      }));
      const { width, height } = contexts[0].canvas;
      const mid = Math.round(16 * devicePixelRatio);
      const axes = [
        contexts.map(ctx => ctx.getImageData(0, mid, width, 1)),
        contexts.map(ctx => ctx.getImageData(mid, 0, 1, height)),
      ];
      return axes.map(([normal, noRing, empty]) => {
        // Weight each pixel by its contrast so a half-covered edge contributes half a pixel.
        let diameter;
        function centre(side) {
          let sum = 0, mass = 0;
          for (let i = 0; i < normal.data.length; i += 4) {
            const pos = i / 4 + .5;
            const distance = (pos - mid) / devicePixelRatio;
            if (side ? Math.abs(distance * side - radius) > 3 : Math.abs(distance) > 7) continue;
            const weight = side ? Math.abs(normal.data[i] - noRing.data[i]) : Math.abs(noRing.data[i] - empty.data[i]);
            mass += weight;
            sum += pos * weight;
          }
          if (!side) diameter = mass / Math.abs(noRing.data[mid * 4] - empty.data[mid * 4]);
          return sum / mass;
        }
        const a = centre(-1), b = centre(1);
        return { dot: centre(0), diameter, ring: (a + b) / 2, radius: (b - a) / 2 };
      });
    }, [images, radius]);
    for (const axis of axes) {
      if (status === 'starting') {
        assert.ok(Math.abs(axis.dot - axis.ring) <= .25, JSON.stringify(axis));
        assert.ok(Math.abs(axis.diameter - 11 * scale) <= .25, JSON.stringify(axis));
      } else assert.ok(Number.isNaN(axis.dot));
      assert.ok(Math.abs(axis.radius - radius * scale) <= .12, JSON.stringify(axis));
    }
  }
});

for (const platform of ['MacIntel', 'Win32', 'Linux x86_64']) {
  test('bar icon weight follows the display without resizing or redrawing other surfaces on ' + platform, async t => {
    const page = await fixture(t, 'light', 1, platform);
    await show(page, 'recording');
    const session = await page.context().newCDPSession(page);
    const read = () => page.evaluate(() => {
      const glyphs = root => Object.fromEntries([...root.querySelectorAll('svg[data-bar-icon]')].map(svg =>
        [svg.dataset.barIcon, svg.firstElementChild.getAttribute('d')]));
      return {
        bar: glyphs(bar), tabs: glyphs(document.querySelector('#pick-tabs')),
        stroke: document.querySelector('#main .ico-pause path').getAttribute('stroke-width'),
        widths: [...bar.querySelectorAll('button')].map(el => el.getBoundingClientRect().width),
      };
    });
    const bold = await read();
    assert.equal(bold.stroke, '24');
    assert.match(bold.bar.microphone, /^M128,180/);
    assert.notEqual(bold.bar.appWindow, bold.tabs.appWindow);
    assert.equal(await page.evaluate(() => menuGlyph(chScreen.querySelector('.ico-win')).firstChild.getAttribute('d')),
      bold.tabs.appWindow);
    const move = async deviceScaleFactor => {
      await session.send('Emulation.setDeviceMetricsOverride', { ...page.viewportSize(), deviceScaleFactor, mobile: false });
      await page.waitForFunction(dpr => Math.abs(devicePixelRatio - dpr) < 1e-6 &&
        parseFloat(barFrame.style.getPropertyValue('--pixel')) === 1 / devicePixelRatio, deviceScaleFactor);
      return read();
    };
    const regular = await move(1.5);
    assert.equal(regular.stroke, '16');
    assert.match(regular.bar.microphone, /^M128,176/);
    assert.equal(regular.bar.appWindow, regular.tabs.appWindow);
    assert.deepEqual(regular.tabs, bold.tabs);
    assert.deepEqual(regular.widths, bold.widths);
    for (const name of ['x', 'microphone', 'lightbulb', 'monitor', 'appWindow', 'play', 'speakerSimpleHigh', 'users']) {
      assert.notEqual(regular.bar[name], bold.bar[name], name);
    }
    for (const name of ['stop', 'more', 'pause']) assert.equal(regular.bar[name], bold.bar[name], name);
    for (const dpr of [2, 1.25, 1.49, 1.5, 1]) {
      const actual = await move(dpr);
      const expected = dpr < 1.5 ? bold : regular;
      assert.deepEqual(actual.bar, expected.bar);
      assert.equal(actual.stroke, expected.stroke);
      assert.deepEqual(actual.tabs, regular.tabs);
    }
  });
}

for (const scale of [1, 1.2, 1.25, 1.5, 1.75, 2]) test('Pause and Stop have solid device-pixel edges at ' + scale + '×', async t => {
  const page = await fixture(t, 'light', scale, Number.isInteger(scale) ? 'MacIntel' : 'Win32');
  await page.setViewportSize({ width: 752, height: 180 });
  await show(page, 'recording');
  await page.waitForTimeout(500);
  for (const h of ['center', 'left', 'right']) {
    await page.evaluate(h => emit({ type: 'layout', layout: { h, barSide: 24, workLeft: 0, workRight: 752 } }), h);
    await page.waitForTimeout(100);
    const png = await page.screenshot();
    const samples = await page.evaluate(async data => {
      const image = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)], { type: 'image/png' }));
      const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
      ctx.drawImage(image, 0, 0);
      const pause = document.querySelector('#main .ico-pause path');
      const { left, right, top, bottom } = pause.getBoundingClientRect();
      const half = parseFloat(getComputedStyle(pause).strokeWidth) * pause.getScreenCTM().a / 2;
      const stop = document.querySelector('#stop .ico-sq path').getBoundingClientRect();
      const shapes = [[left - half, left + half, top, bottom], [right - half, right + half, top, bottom],
        [stop.left, stop.right, stop.top, stop.bottom]];
      return shapes.map((bounds, i) => {
        const edges = bounds.map(v => v * devicePixelRatio);
        const [l, r, a, b] = edges.map(Math.round);
        const row = ctx.getImageData(l - 1, Math.floor((a + b) / 2), r - l + 2, 1);
        const column = ctx.getImageData(Math.floor((l + r) / 2), a - 1, 1, b - a + 2);
        const lines = [row, column].map(image => Array.from(new Uint32Array(image.data.buffer)));
        // The round caps are antialiased. The two straight sides must be sharp.
        return i === 2 ? { edges, lines } : { edges: edges.slice(0, 2), lines: lines.slice(0, 1) };
      });
    }, png.toString('base64'));
    assert.equal(samples.length, 3);
    for (const [i, { edges, lines }] of samples.entries()) {
      assert.ok(edges.every(n => Math.abs(n - Math.round(n)) < .03), JSON.stringify(edges));
      const dimensions = i === 2 ? [11, 11] : [18 * (scale < 1.5 ? 24 : 16) / 256];
      for (const [axis, pixels] of lines.entries()) {
        assert.equal(pixels.length - 2, Math.round(dimensions[axis] * scale));
        // A partially covered edge would add a third colour to this scanline.
        assert.equal(new Set(pixels.slice(1, -1)).size, 1, JSON.stringify(pixels));
        assert.notEqual(pixels[0], pixels[1]);
        assert.equal(pixels[0], pixels.at(-1));
      }
    }
  }
});

for (const scale of [1, 1.5, 2]) test('bar, reveal and icon boxes rest on device pixels at ' + scale + '×', async t => {
  const page = await fixture(t, 'light', scale);
  await page.setViewportSize({ width: 753, height: 121 });
  async function check(h, stage) {
    const result = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const icons = [...bar.querySelectorAll('svg, .dot, .levels')].filter(el =>
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && el.getBoundingClientRect().width);
      const off = [];
      for (const el of [barFrame, bar, surface, ...icons]) {
        const r = el.getBoundingClientRect();
        for (const key of ['left', 'top', 'right', 'bottom', 'width', 'height']) {
          const px = r[key] * devicePixelRatio;
          // Chromium stores layout in 1/64 DIP units, including thirds of a DIP at 150%.
          if (Math.abs(px - Math.round(px)) > .025) off.push([el.id || el.parentElement.id, key, px]);
        }
      }
      return { off, icons: icons.map(i => i.parentElement.id) };
    });
    assert.deepEqual(result.off, [], [h, stage, JSON.stringify(result.off)].join(' '));
    if (stage === 'small') assert.ok(result.icons.includes('expand'));
    if (stage === 'recording') {
      const drawings = await page.locator('#bar svg[data-bar-icon]').evaluateAll(els => els.map(el => {
        const style = getComputedStyle(el);
        const path = el.querySelector('path');
        return [el.dataset.barIcon, el.getAttribute('viewBox'), style.width, style.height, path.getAttribute('d')];
      }));
      assert.deepEqual(drawings.map(([name]) => name), ['x', 'microphone', 'lightbulb', 'appWindow', 'monitor', 'play', 'pause', 'speakerSimpleHigh', 'stop', 'users', 'sparkle', 'more']);
      for (const [name, box, width, height, path] of drawings) {
        const size = name === 'stop' ? '16px' : '18px';
        assert.deepEqual([box, width, height], ['0 0 256 256', size, size]);
        assert.ok(path?.startsWith('M'), name);
        if (name === 'pause') assert.equal(path, 'M96 56V200M160 56V200');
      }
      for (const id of ['ch-screen', 'speaker', 'ask', 'stop', 'people-btn']) assert.ok(result.icons.includes(id), id);
    }
  }
  for (const h of ['left', 'center', 'right']) {
    await page.evaluate(h => applyLayout({ h, barSide: 24 }), h);
    await show(page, 'idle');
    await check(h, 'idle');
    await show(page, 'recording', { muted: { them: true }, names: true, people: [{ key: 'a', label: 'Speaker 1' }] });
    await check(h, 'recording');
    await page.mouse.move(...await center(page, '#ch-screen'));
    await page.waitForFunction(() => chScreen.offsetWidth > 50);
    await check(h, 'hover');
    await page.mouse.move(0, 0);
    await page.waitForFunction(() => chScreen.offsetWidth === 30);
    await check(h, 'leave');
    await page.evaluate(() => chooseCompact(true));
    await check(h, 'small');
    await page.evaluate(() => emit({ type: 'state', state: { elapsedMs: 3600000, storageLeftMs: 120000 } }));
    await check(h, 'warning');
    await page.evaluate(() => chooseCompact(false));
    await check(h, 'full');
    await show(page, 'paused');
    await check(h, 'paused');
  }
  if (scale === 1) {
    await show(page, 'recording');
    const session = await page.context().newCDPSession(page);
    for (const deviceScaleFactor of [1.25, 1.5, 1.75, 2, 1]) {
      await session.send('Emulation.setDeviceMetricsOverride', { ...page.viewportSize(), deviceScaleFactor, mobile: false });
      await page.waitForFunction(dpr => devicePixelRatio === dpr &&
        parseFloat(barFrame.style.getPropertyValue('--pixel')) === 1 / dpr, deviceScaleFactor);
      // An 18 DIP viewport can itself span a half pixel at quarter scales.
      if (Number.isInteger(18 * deviceScaleFactor)) await check('right', 'display change to ' + deviceScaleFactor);
      const widths = await page.evaluate(() => {
        const pause = document.querySelector('#main .ico-pause path');
        const stop = document.querySelector('#stop .ico-sq path');
        return [parseFloat(getComputedStyle(pause).strokeWidth) * pause.getScreenCTM().a,
          stop.getBoundingClientRect().width].map(n => Math.round(n * devicePixelRatio * 100) / 100);
      });
      assert.deepEqual(widths, [18 * (deviceScaleFactor < 1.5 ? 24 : 16) / 256, 11].map(n => Math.round(n * deviceScaleFactor)));
    }
  }
});

for (const scale of [1, 1.5, 2]) {
  test(`inline transcript and cards use snapped full edges above and below, ${scale}×`, async t => {
    const page = await fixture(t, 'light', scale, 'Win32');
    await page.setViewportSize({ width: 752, height: 640 });
    const live = { captions: true, transcript: true, running: true };
    await show(page, 'recording', live);
    await page.evaluate(() => {
      emit({ type: 'shape' });
      emit({ type: 'pill', pill: { kind: 'reminder', text: 'Review starts at 3 PM. Record it?' } });
    });
    await page.waitForFunction(() => sent.filter(m => m.type === 'shape').at(-1)?.parts.length === 3);
    for (const h of ['center', 'left', 'right']) for (const v of ['above', 'below']) {
      // At 150% the muted compact row lands on a half-pixel tie.
      for (const work of [752, 404, 419, 330, 752]) {
        const left = work === 330 ? 752 - work : Math.floor((752 - work) / 2);
        await page.evaluate(({ muted, layout }) => {
          emit({ type: 'state', state: { muted: { them: muted } } });
          emit({ type: 'layout', layout });
        }, {
          muted: work === 404 || work === 419,
          layout: { h, v, dock: h, barSide: 24, workLeft: left, workRight: left + work },
        });
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        const b = await clientBox(page, '#bar-surface');
        const parts = await page.evaluate(() => sent.filter(m => m.type === 'shape').at(-1).parts);
        const within = (a, b) => Math.abs(a - b) * scale <= .5;
        const aligned = (r, x, end) => within(r.x, x) && within(r.x + r.width, end);
        assert.equal(parts.length, 3);
        assert.ok(aligned(parts[0], b.x, b.x + b.width));
        for (const id of ['#tx', '#panel']) {
          const r = await clientBox(page, id);
          const info = JSON.stringify({ h, v, work, id, b, r, parts });
          const x = work === 330 ? left : b.x;
          const end = work === 330 ? left + work : b.x + b.width;
          assert.ok(aligned(r, x, end), info);
          assert.ok(v === 'above' ? r.y + r.height < b.y : r.y > b.y + b.height, info);
          assert.ok(parts.some(p => within(p.y, r.y) && aligned(p, x, end)), info);
        }
      }
    }
    await show(page, 'recording', { ...live, askUntil: 0, screen: null });
    assert.equal((await clientBox(page, '#tx')).width, 360);
    await show(page, 'recording', live);
    const full = await clientBox(page, '#bar-frame');
    assert.ok(full.width > 360 && Math.abs((await clientBox(page, '#tx')).width - full.width) * scale <= .5);
    await page.locator('#more-btn').click();
    const list = await clientBox(page, '#panel');
    assert.equal(list.width, 300);
    assert.ok(Math.abs(list.x + list.width - 728) * scale <= .5);
  });
}

test('at 360 DIP the reminder and transcript keep the last two words together', async t => {
  const page = await fixture(t);
  await page.setViewportSize({ width: 752, height: 640 });
  await show(page, 'idle', { screen: null });
  await page.evaluate(() => emit({ type: 'pill', pill: {
    kind: 'reminder', text: 'Quarterly project planning starts at 3:30 PM. Record it?',
    actions: [{ id: 'record', label: 'Record', primary: true }], closable: true,
  } }));
  await page.locator('#panel.show').waitFor();
  assert.equal((await clientBox(page, '#panel')).width, 360);
  // Compare the rendered words, including the separate spans used by captions.
  const checkWrap = async selector => {
    const tops = await page.locator(selector).evaluate(el => {
      const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const range = new Range();
      const lines = [];
      while (nodes.nextNode()) {
        const node = nodes.currentNode;
        for (const word of node.data.matchAll(/\S+/g)) {
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          lines.push(range.getBoundingClientRect().top);
        }
      }
      return lines;
    });
    assert.ok(tops.at(-1) > tops[0], selector);
    assert.equal(tops.at(-1), tops.at(-2), selector);
  };
  await checkWrap('#msg-text');
  await show(page, 'recording', { captions: true, transcript: true, running: true, askUntil: 0 });
  await page.evaluate(() => emit({ type: 'caption', caption: {
    src: 'them', final: true, text: 'Yes. I’ll send the final figures on Thursday so you can review them before we share the draft.',
  } }));
  assert.equal((await clientBox(page, '#tx')).width, 360);
  await checkWrap('#tx .ut');
});

for (const theme of ['light', 'dark']) for (const os of ['MacIntel', 'Win32']) test(`Welcome: the usage line stands under the button, whole and read with it (${theme}, ${os})`, async t => {
  const page = await fixture(t, theme, os === 'Win32' ? 1.5 : 2, os);
  const line = 'Call.md shares which features are used, never what you record. Change this in Settings.';
  const pill = {
    kind: 'setup', step: 'welcome', dot: 0, steps: os === 'Win32' ? 3 : 4, tag: 'Welcome to Call.md', text: 'Notes for every call, without taking them',
    actions: [{ id: 'setup-welcome', label: 'Sign in with VideoDB', primary: true, push: true }],
  };
  for (const width of [752, 330]) {
    await page.setViewportSize({ width, height: 320 });
    await show(page, 'idle', { signedIn: false, screen: null });
    await page.evaluate(width => applyLayout({ h: 'center', dock: null, v: 'above', workLeft: 0, workRight: width }), width);
    await page.evaluate(pill => emit({ type: 'pill', pill }), { ...pill, fine: line });
    await page.locator('#panel.show .su-fine').waitFor();
    await page.waitForTimeout(400);
    const seen = await page.evaluate(() => {
      const box = e => e.getBoundingClientRect();
      const [p, l, b] = ['#panel', '.su-fine', '#setup .btn.primary'].map(x => document.querySelector(x));
      return {
        text: l.textContent, described: b.getAttribute('aria-describedby') === l.id, group: l.closest('[role="group"]')?.id,
        under: box(l).top >= box(b).bottom, inside: box(l).left >= box(p).left && box(l).right <= box(p).right && box(l).bottom <= box(p).bottom,
        screen: box(p).left >= 0 && box(p).right <= innerWidth && box(p).top >= 0, cut: l.scrollWidth > l.clientWidth || p.scrollHeight > p.clientHeight,
        lines: Math.round(box(l).height / parseFloat(getComputedStyle(l).lineHeight)), card: box(p).width,
      };
    });
    const { lines, card, ...rest } = seen;
    assert.deepEqual(rest, { text: line, described: true, group: 'setup', under: true, inside: true, screen: true, cut: false }, String(width));
    t.diagnostic(`${width}: card ${card}, ${lines} lines`);
    await shot(page, `welcome-usage-${os === 'Win32' ? 'windows' : 'mac'}-${theme}-${width}`);
    // Without the line the card is as it was.
    await page.evaluate(pill => emit({ type: 'pill', pill }), { ...pill, fine: null });
    assert.equal(await page.locator('.su-fine').count(), 0);
    assert.equal(await page.locator('#setup .btn.primary').getAttribute('aria-describedby'), null);
  }
});

test('short idle bar uses the 360 floor for Welcome while feature cards, toasts and the in-call picker keep their widths', async t => {
  const page = await fixture(t);
  await page.setViewportSize({ width: 752, height: 640 });
  await show(page, 'idle', { screen: null });
  const question = pill => page.evaluate(pill => emit({ type: 'pill', pill }), pill);
  await question({ kind: 'setup', step: 0, text: 'Connect your VideoDB account' });
  await page.locator('#panel.show').waitFor();
  for (const h of ['center', 'left', 'right']) {
    await page.evaluate(h => applyLayout({ h, dock: h, barSide: 24 }), h);
    const r = await clientBox(page, '#panel');
    const b = await clientBox(page, '#bar-frame');
    assert.equal(r.width, 360);
    const fraction = h === 'center' ? .5 : h === 'right' ? 1 : 0;
    assert.ok(Math.abs(r.x + fraction * r.width - b.x - fraction * b.width) <= .5);
  }
  await question({ kind: 'setup', step: 'welcome', text: 'Notes for every call, without taking them' });
  assert.equal((await clientBox(page, '#panel')).width, 360);
  for (const h of ['left', 'right']) {
    for (const v of ['above', 'below']) {
      for (const dock of [null, h]) {
        const inset = dock ? 24 : 16;
        await page.evaluate(layout => applyLayout(layout), { h, v, dock, barSide: inset });
        const card = await clientBox(page, '#panel');
        assert.equal(h === 'left' ? card.x : 752 - card.x - card.width, inset);
      }
    }
  }
  // The docked edge follows the bar even when the opposite margin no longer fits.
  for (const h of ['left', 'right']) {
    for (const [work, expectedWidth] of [[392, 360], [384, 360], [376, 352]]) {
      const workLeft = h === 'left' ? 0 : 752 - work;
      await page.evaluate(layout => applyLayout(layout), { h, dock: h, workLeft, workRight: workLeft + work });
      const card = await clientBox(page, '#panel');
      const bar = await clientBox(page, '#bar');
      const edge = box => h === 'left' ? box.x : box.x + box.width;
      assert.equal(edge(card), edge(bar), h + ' dock at ' + work);
      assert.equal(card.width, expectedWidth);
      assert.ok(card.x >= workLeft && card.x + card.width <= workLeft + work);
    }
  }
  await page.evaluate(() => applyLayout({ h: 'center', dock: null, workLeft: 0, workRight: 752 }));
  await question({ kind: 'setup', features: [{ icon: 'mic', text: 'Record calls' }] });
  assert.equal((await clientBox(page, '#panel')).width, 480);
  await question(null);
  await page.evaluate(() => emit({ type: 'flash', flash: { text: 'Copied', ms: 5000 } }));
  await page.locator('#panel.toast.show').waitFor();
  assert.ok((await clientBox(page, '#panel')).width < 360);
  await show(page, 'recording');
  await question({ kind: 'window', mode: 'call', windows: [] });
  assert.equal((await clientBox(page, '#panel')).width, 320);
});

for (const theme of ['light', 'dark']) for (const scale of [1, 1.5, 2]) {
  test(`screen name holds its edge without moving the window, ${theme} ${scale}×`, async t => {
    const page = await fixture(t, theme, scale, scale === 1.5 ? 'Win32' : undefined);
    await page.setViewportSize({ width: 752, height: 640 });
    await show(page, 'recording', { captions: true, transcript: true, running: true });
    await page.evaluate(() => emit({ type: 'pill', pill: { kind: 'reminder', text: 'Review starts at 3 PM. Record it?' } }));
    await page.waitForFunction(() => txOn && panel.classList.contains('show') && JSON.parse(lastSize).panel);
    await page.waitForFunction(() => sent.some(m => m.bar?.height === 40 && m.bar.width > 300));
    await shot(page, theme + '-' + scale * 100 + '-inline');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    for (const [h, width] of [['center', 1440], ['left', 1440], ['right', 1440], ['center', 500], ['center', 780]]) {
      // Feed the actual size reports through the same geometry as placeWidget.
      await page.evaluate(({ h, width }) => {
        const L = window.CallmdLayout;
        const area = { x: 100, y: 0, width, height: 900 };
        const dock = { h, v: 'bottom' };
        window.trace = { edges: [], stack: [], reports: [], shapeEdges: [], shapes: [] };
        function placeBar(b) {
          const anchor = L.screenAnchor({ dock }, area, b);
          const next = L.place({ anchor, area, bar: b, panel: { width: 720, height: 700 } });
          const x = next.bounds.x;
          if (trace.bounds) {
            const moved = Object.keys(next.bounds).some(k => next.bounds[k] !== trace.bounds[k]);
            trace.reports.push({ moving: widthTransitions().length > 0, moved });
          }
          trace.bounds = next.bounds;
          trace.x = x;
          const workLeft = Math.max(0, area.x - x);
          const workRight = Math.min(innerWidth, area.x + width - x);
          emit({ type: 'layout', layout: { ...L.forPage(next), dock: h, workLeft, workRight } });
        }
        window.callmd.send = (_, msg) => {
          sent.push(msg);
          if (msg.type === 'size') placeBar(msg.bar);
          if (msg.type === 'shape' && h === 'right') {
            const part = msg.parts[0];
            trace.shapeEdges.push(part.x + part.width);
            trace.shapes.push(msg);
          }
        };
        placeBar(JSON.parse(lastSize).bar);
        if (h === 'right') emit({ type: 'shape' });
        window.sample = function frame() {
          const rect = bar.getBoundingClientRect();
          trace.edges.push(trace.x + (h === 'right' ? rect.right : rect.left));
          for (const el of [panel, txBox]) {
            if (!el.hidden) {
              const { left, right } = el.getBoundingClientRect();
              trace.stack.push([left, right]);
            }
          }
          trace.frame = requestAnimationFrame(frame);
        };
        sample();
      }, { h, width });
      await page.mouse.move(...await center(page, '#ch-screen'));
      await page.waitForFunction(() => getComputedStyle(chScreen).willChange === 'width');
      await page.waitForFunction(() => chScreen.offsetWidth > 50 && !chScreen.style.width && getComputedStyle(chScreen).willChange === 'auto');
      await page.mouse.move(0, 0);
      await page.waitForFunction(() => chScreen.offsetWidth === 30 && !chScreen.style.width && getComputedStyle(chScreen).willChange === 'auto');
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      // Only the name hover has a stationary right shape edge. The
      // subsequent reveal moves the clip, but never the cards or the host.
      const { reports: hoverReports, shapeEdges, shapes } = await page.evaluate(() => ({ reports: trace.reports, shapeEdges: trace.shapeEdges, shapes: trace.shapes }));
      if (width === 1440 && theme === 'light') {
        await page.evaluate(() => chooseCompact(true));
        await page.waitForFunction(() => sizeMode === 'small' && !changing && txOn && !txBox.hidden);
        await page.locator('#stop').hover();
        await page.waitForFunction(() => sizeMode === 'peek' && !changing && txOn);
        await page.evaluate(() => chooseCompact(false));
        await page.mouse.move(0, 0);
      }
      const { edges, stack, reports } = await page.evaluate(() => {
        cancelAnimationFrame(trace.frame);
        return trace;
      });
      const span = Math.max(...edges) - Math.min(...edges);
      const info = JSON.stringify({ h, width, span, reports });
      assert.ok(edges.length > 10 && span <= .5, info);
      assert.ok(stack.length >= edges.length && stack.every(pair =>
        pair.every((edge, i) => Math.abs(edge - stack[0][i]) * scale <= .5)), info + JSON.stringify([...new Set(stack.map(String))]));
      assert.ok(reports.every(r => !r.moved), info);
      if (h === 'right') {
        // Even a subpixel change across a whole DIP would grow the rounded native region.
        assert.ok(shapeEdges.length > 2, info);
        assert.deepEqual([...new Set(shapeEdges)], [752 - 24], info);
        if (scale === 1.5) {
          assert.ok(shapes.some(m => m.moving));
          assert.equal(shapes.at(-1).moving, false);
          for (const m of shapes) {
            const rows = widgetRects(m.parts.filter(p => p.surface), { width: 752, height: 640 }, 'win32');
            assert.equal(Math.round(Math.max(...rows.map(r => r.x + r.width)) * scale), 1094);
          }
        }
      }
      assert.deepEqual(hoverReports, [{ moving: false, moved: false }, { moving: false, moved: false }], info);
    }
  });
}

test('speaker, warning release and interrupted name changes keep intermediate sizes local', async t => {
  const page = await fixture(t);
  await page.setViewportSize({ width: 752, height: 160 });
  await show(page, 'recording', { storageLeftMs: 120000 });
  await page.waitForFunction(() => leftEl.textContent === '2 min' && JSON.parse(lastSize).bar.width > 400);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    window.reports = [];
    window.callmd.send = (_, m) => {
      sent.push(m);
      if (m.type === 'size') reports.push(Boolean(releasingStop || settleBar || widthTransitions().length));
    };
  });
  for (const them of [true, false]) {
    await page.evaluate(them => emit({ type: 'state', state: { muted: { them } } }), them);
    await page.waitForFunction(() => reports.length > 0);
    assert.deepEqual(await page.evaluate(() => reports.splice(0)), [false]);
  }
  await page.mouse.move(...await center(page, '#stop'));
  await page.evaluate(() => emit({ type: 'state', state: { storageLeftMs: null } }));
  await page.mouse.move(0, 0);
  await page.waitForFunction(() => reports.length > 0);
  assert.deepEqual(await page.evaluate(() => reports.splice(0)), [false]);
  await page.mouse.move(...await center(page, '#ch-screen'));
  await page.waitForFunction(() => chScreen.offsetWidth > 40);
  await page.mouse.move(0, 0);
  await page.waitForFunction(() => !chScreen.style.width && chScreen.offsetWidth === 30);
  assert.deepEqual(await page.evaluate(() => reports), []);
});

test('shrinking from an open or opening screen name holds Stop until the reveal finishes', async t => {
  const page = await fixture(t);
  for (const h of ['left', 'center']) for (const label of ['Display 1', 'Built-in Retina Display']) for (const midway of [false, true]) {
    await page.mouse.move(0, 0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await show(page, 'recording', { minimised: false, screen: { available: true, display: 1, state: 'recording', label } });
    await page.evaluate(h => applyLayout({ h, barSide: 24 }), h);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.mouse.move(...await center(page, '#ch-screen'));
    await page.waitForFunction(() => chScreen.getBoundingClientRect().width > 30);
    if (!midway) await page.waitForFunction(() => !chScreen.style.width);
    const initial = await page.evaluate(() => {
      const name = chScreen.getBoundingClientRect().width;
      const x = stopBtn.getBoundingClientRect().x;
      emit({ type: 'toggle-minimise' });
      window.drift = [];
      const check = () => {
        if (!changing && !compactActive()) return;
        if (stopBtn.getBoundingClientRect().x !== x || chScreen.getBoundingClientRect().width !== name) drift.push([stopBtn.getBoundingClientRect().x, chScreen.getBoundingClientRect().width]);
        requestAnimationFrame(check);
      };
      check();
      return { name, x, hover: chScreen.classList.contains('is-hover') };
    });
    assert.equal(initial.hover, false);
    await page.waitForFunction(() => !changing && compactActive());
    const point = await center(page, '#stop');
    await page.mouse.move(...point);
    await page.waitForTimeout(120);
    await page.mouse.click(...point);
    assert.deepEqual(await actions(page), ['stop']);
    await page.mouse.move(0, 0);
    await page.evaluate(() => chooseCompact(false));
    await page.waitForFunction(() => !changing);
    assert.deepEqual(await page.evaluate(() => drift.slice(0, 3)), [], JSON.stringify({ h, label, midway, initial }));
    await page.waitForFunction(() => chScreen.getBoundingClientRect().width === 30);
  }
});

test('Ask, the speaker and people cannot shift a folded Stop', async t => {
  const page = await fixture(t);
  await show(page, 'recording', { askUntil: 0 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const start = await page.locator('#stop').boundingBox();
  await page.evaluate(() => {
    chooseCompact(true);
    emit({ type: 'state', state: { muted: { them: true }, askUntil: Date.now() + 60000, names: true, people: [{}] } });
  });
  await page.waitForFunction(() => !changing);
  assert.deepEqual(await page.locator('#stop').boundingBox(), start);
  assert.ok(await page.evaluate(() => expandBtn.classList.contains('warning')));
  await holdReveal(page, false, 390);
  assert.deepEqual(await page.locator('#stop').boundingBox(), start);
  await page.evaluate(() => motion.finish());
  await page.waitForFunction(() => !changing && !speakerBtn.hidden && !peopleBtn.hidden && bar.classList.contains('can-ask'));
});

test('revealing under a stationary pointer restores the open screen name', async t => {
  const page = await fixture(t);
  await show(page, 'recording');
  await page.mouse.move(...await center(page, '#ch-screen'));
  await page.waitForFunction(() => chScreen.classList.contains('shows-name'));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => emit({ type: 'toggle-minimise' }));
  await page.waitForFunction(() => compactActive() && !changing);
  await page.evaluate(() => emit({ type: 'toggle-minimise' }));
  await page.waitForFunction(() => !changing);
  assert.ok(await page.evaluate(() => screenPointed && chScreen.matches('.is-hover.shows-name')));
});

for (const mode of ['small', 'shrink', 'open', 'full']) test('Stop grows from the same edge for hours, limits and storage during ' + mode, async t => {
  const page = await fixture(t);
  for (const h of ['center', 'left', 'right']) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.mouse.move(0, 0);
    await show(page, 'idle', { minimised: false });
    await page.evaluate(h => applyLayout({ h, barSide: 24 }), h);
    await show(page, 'recording', { elapsedMs: 3599000, limitMs: 5400000, storageLeftMs: null });
    if (mode === 'small' || mode === 'open') await page.evaluate(() => chooseCompact(true));
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    if (mode === 'shrink' || mode === 'open') await holdReveal(page, mode === 'shrink', 210);
    const point = await center(page, '#stop');
    const original = await page.locator('#stop').boundingBox();
    const pad = await page.locator('#expand').boundingBox();
    const surface = await page.locator('#bar-surface').boundingBox();
    await page.evaluate(() => emit({ type: 'shape' }));
    for (const [seconds, storageLeftMs, text, badge] of [
      [3599, null, '59:59', ''], [3600, null, '1:00:00', ''],
      [3600, 120000, '1:00:00', '2 min'], [3600, null, '1:00:00', ''],
      [5099, null, '1:24:59', ''], [5100, null, '1:25:00', '5 min'], [5399, null, '1:29:59', '1 min'],
    ]) {
      const sample = await page.evaluate(async state => {
        if (sizeMode === 'full' && !changing) {
          // A clock event between paints must reach the very next shape report.
          await new Promise(requestAnimationFrame);
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        emit({ type: 'state', state });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const b = visibleBarRect(), r = stopBtn.getBoundingClientRect();
        const part = sent.filter(m => m.type === 'shape').at(-1)?.parts[0];
        return {
          shape: part?.width === b.width && part.x === b.x, x: r.left, right: r.right, icon: stopBtn.querySelector('.ico-sq').getBoundingClientRect().width,
          time: timeEl.textContent, badge: leftEl.hidden ? '' : leftEl.textContent, name: stopBtn.ariaLabel,
          pad: expandBtn.getBoundingClientRect().x, left: b.left, rightGap: b.right - r.right,
        };
      }, { elapsedMs: seconds * 1000, storageLeftMs });
      const note = JSON.stringify({ mode, h, sample });
      assert.equal(sample.time, text, note);
      assert.equal(sample.badge, badge, note);
      assert.equal(sample.name.endsWith(' left'), Boolean(badge), note);
      if (badge) assert.ok(sample.name.endsWith(badge[0] + (badge === '1 min' ? ' minute left' : ' minutes left')), note);
      assert.equal(sample.icon, 16, note);
      assert.ok(sample.shape, note);
      if (h === 'right') assert.equal(sample.right, original.x + original.width, note);
      else assert.equal(sample.x, original.x, note);
      assert.ok(sample.x <= original.x && sample.right >= original.x + original.width, note);
      if (pad) assert.equal(sample.pad - sample.x, pad.x - original.x, note);
      if (h !== 'right') assert.equal(sample.left, surface.x, note);
      assert.ok(Math.abs(sample.rightGap - (surface.x + surface.width - original.x - original.width)) < 1, note);
      if (mode === 'small') assert.ok(Math.abs(sample.rightGap - 4) < 1, note);
      const count = await page.evaluate(() => sent.filter(m => m.type === 'stop').length);
      await page.mouse.click(...point);
      assert.equal(await page.evaluate(() => sent.filter(m => m.type === 'stop').length), count + 1, note);
    }
  }
});

test('restoring audio elsewhere retires the frozen speaker and cancels queued activation', async t => {
  const page = await fixture(t);
  for (const action of ['keyboard', 'click', 'queued', 'live']) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await show(page, 'idle', { minimised: false });
    await show(page, 'recording', { muted: { them: true }, names: true, people: [{}] });
    await page.evaluate(() => chooseCompact(true));
    const restore = () => page.evaluate(() => emit({ type: 'state', state: {
      muted: { them: false }, people: [], askUntil: 0, screen: null,
    } }));
    if (action === 'keyboard' || action === 'click') await restore();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.locator('#expand').press('Enter');
    await page.evaluate(ms => {
      window.motion = barFrame.getAnimations()[0];
      motion.pause();
      motion.currentTime = ms;
    }, action === 'keyboard' ? 184 : 200);
    if (action === 'keyboard') {
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.evaluate(() => document.activeElement === speakerBtn), false);
      await page.keyboard.press('Enter');
    } else {
      const r = await page.locator('#speaker').boundingBox();
      await page.mouse.click(r.x + 2, r.y + r.height / 2);
      if (action === 'queued') {
        assert.ok(await page.evaluate(() => pendingClick?.button === speakerBtn));
        await restore();
      }
    }
    if (action !== 'live') {
      assert.equal(await page.locator('#speaker').getAttribute('aria-label'), null);
      assert.ok(await page.evaluate(() => [speakerBtn, askBtn, peopleBtn, chScreen].every(b =>
        b.inert && b.ariaHidden === 'true' && !b.dataset.tip && getComputedStyle(b).pointerEvents === 'none')));
    }
    await page.evaluate(() => motion.finish());
    await page.waitForFunction(() => !changing);
    const commands = await page.evaluate(() => sent.splice(0).filter(m => m.type === 'mute'));
    assert.deepEqual(commands, action === 'live' ? [{ type: 'mute', side: 'them', muted: false }] : [], action);
    if (action !== 'live') assert.ok(await page.evaluate(() => !state.muted.them && speakerBtn.hidden));
  }
});

test('a hover reveal keeps the original Stop under the pointer through the final frame', async t => {
  const page = await fixture(t, 'light', 1.5);
  for (const [h, width] of [['right', 752], ['left', 752], ['center', 752], ['right', 440], ['left', 440], ['center', 440], ['right', 403], ['left', 414], ['center', 330]]) {
    await page.mouse.move(0, 0);
    await page.setViewportSize({ width, height: 150 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await show(page, 'idle', { minimised: false });
    await page.evaluate(h => applyLayout({ h, barSide: 24 }), h);
    await show(page, 'recording', {
      elapsedMs: 3599000, limitMs: 5400000, names: width < 440,
      people: [{ key: 'a', label: 'Speaker 1' }], muted: { them: width < 440 },
    });
    await page.evaluate(() => chooseCompact(true));
    const original = await page.locator('#stop').boundingBox();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    for (const elapsedMs of [3600000, 5100000]) await page.evaluate(elapsedMs => emit({ type: 'state', state: { elapsedMs } }), elapsedMs);
    await page.waitForFunction(() => !settleBar);
    const point = await center(page, '#left');
    if (h === 'right' && width === 752) await shot(page, 'right-dock-small');
    await page.evaluate(() => {
      window.samples = [];
      const observe = () => {
        const r = stopBtn.getBoundingClientRect();
        const b = visibleBarRect();
        const buttons = [...bar.querySelectorAll('button:not([hidden])')].map(button => button.getBoundingClientRect()).filter(x => x.width);
        samples.push({ x: r.x, right: r.right, surface: b.width, visible: b.left >= -.01 && b.right <= innerWidth + .01, leftmost: Math.min(...buttons.map(x => x.left)), rightmost: Math.max(...buttons.map(x => x.right)) });
        if (sizeMode === 'peek' && !changing) return;
        requestAnimationFrame(observe);
      };
      observe();
    });
    await page.mouse.move(...point);
    await page.waitForFunction(() => !changing && sizeMode === 'peek');
    const frames = await page.evaluate(() => samples);
    const last = frames.at(-1);
    assert.ok(frames.some(f => f.surface > frames[0].surface && f.surface < last.surface));
    for (const f of frames) {
      const note = JSON.stringify({ h, width, f, original });
      assert.ok(f.x <= original.x + .01 && f.right >= original.x + original.width - .01, note);
      assert.ok(f.x <= point[0] && f.right >= point[0], note);
      assert.ok(f.visible, note);
      assert.ok(f.leftmost >= 0 && f.rightmost <= width, note);
      assert.equal(f.x, frames[0].x, note);
    }
    assert.ok(last.leftmost >= 0 && last.rightmost <= width, JSON.stringify(last));
    assert.ok(Math.abs(last.x - frames.at(-2).x) < .5);
    if (h === 'right' && width === 752) await shot(page, 'right-dock-peek');
    if (width < 440) await shot(page, 'narrow-' + width + '-peek');
    await page.mouse.click(...point);
    assert.deepEqual(await page.evaluate(() => sent.splice(0).filter(m => ['stop', 'option-action'].includes(m.type)).map(m => m.type)), ['stop']);
  }
});

test('narrow displays use spare margins, then compact the screen, Ask and People in order', async t => {
  const page = await fixture(t, 'light', 1.5);
  await page.setViewportSize({ width: 752, height: 590 });
  await page.evaluate(() => applyLayout({ h: 'right', barSide: 24 }));
  await show(page, 'recording', { names: true, people: [{ key: 'a', label: 'Speaker 1', sec: 10 }] });
  const full = await page.locator('#bar').boundingBox();
  const ask = await page.locator('#ask').boundingBox();
  const screen = await page.locator('#ch-screen').boundingBox();
  const name = await page.locator('#screen-name').evaluate(el => el.offsetWidth + 8);
  const tips = await page.evaluate(() => [askBtn.dataset.tip, askBtn.ariaLabel, chScreen.dataset.tip, chScreen.ariaLabel]);
  for (const [step, width] of [full.width + name + 6, full.width + 4, full.width - 5, full.width - (ask.width - 30) - 5].entries()) {
    await page.setViewportSize({ width: Math.ceil(width) + 16, height: 590 });
    await page.waitForFunction(step => [bar.hasAttribute('data-icon-screen'), bar.hasAttribute('data-icon-ask'), bar.hasAttribute('data-menu-people')].filter(Boolean).length === step, step);
    await page.mouse.move(...await center(page, '#ch-screen'));
    await page.waitForFunction(open => chScreen.classList.contains('shows-name') === open, step === 0);
    const b = await page.locator('#bar').boundingBox();
    assert.ok(b.x >= 7.99 && b.x + b.width <= Math.ceil(width) + 8.01, JSON.stringify({ b, width }));
    assert.equal(Math.abs((await page.locator('#ch-screen').boundingBox()).width - screen.width) < .01, step > 0);
    assert.equal((await page.locator('#ask').boundingBox()).width === 30, step >= 2);
    assert.equal((await page.locator('#ask .bot').boundingBox()).width, 18);
    assert.equal(await page.locator('#people-btn').isVisible(), step < 3);
    assert.deepEqual(await page.evaluate(() => [askBtn.dataset.tip, askBtn.ariaLabel, chScreen.dataset.tip, chScreen.ariaLabel]), tips);
    await page.mouse.move(0, 0);
    await shot(page, 'narrow-' + step);
  }
  await page.locator('#more-btn').click();
  const row = page.getByRole('menuitem', { name: /People on this call/ });
  assert.equal(await row.locator('.k').innerText(), '1');
  await shot(page, 'narrow-people-menu');
  await row.click();
  await page.locator('.ppl-panel').waitFor();
  await page.evaluate(() => { closeMore(); chooseCompact(true); });
  await page.locator('#expand').press('Enter');
  await page.setViewportSize({ width: 752, height: 590 });
  assert.equal(await page.locator('#people-btn').isVisible(), false);
  await page.evaluate(() => chooseCompact(false));
  await page.waitForFunction(() => !bar.hasAttribute('data-icon-ask') && peopleBtn.checkVisibility());
  await page.locator('#more-btn').click();
  assert.equal(await row.count(), 0);
});

async function narrowPill(page, dock, width, workLeft, names, muted = !names) {
  await page.mouse.move(0, 0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await show(page, 'idle', { minimised: false });
  await page.setViewportSize({ width: width + workLeft, height: 590 });
  await page.evaluate(({ dock, workLeft }) => {
    emit({ type: 'shape' });
    applyLayout({ h: dock, dock, barSide: 24, workLeft, workRight: innerWidth });
  }, { dock, workLeft });
  await show(page, 'recording', {
    elapsedMs: 3599000, limitMs: 5400000, running: false, names, storageLeftMs: null,
    people: names ? [{ key: 'a', label: 'Speaker 1', sec: 10 }] : [], muted: { them: muted },
  });
  await page.evaluate(() => chooseCompact(true));
}

async function growPill(page) {
  for (const elapsedMs of [3600000, 5100000]) {
    await page.evaluate(elapsedMs => emit({ type: 'state', state: { elapsedMs } }), elapsedMs);
  }
}

async function barActions(page) {
  return page.evaluate(() => sent.splice(0).filter(m => ['stop', 'main', 'mute', 'option-action', 'screen-pause'].includes(m.type)));
}

for (const scale of [1, 1.5]) test('a stationary square click 620 ms after a narrow peek still stops at ' + scale, async t => {
  const page = await fixture(t, 'light', scale, 'Win32');
  for (const names of [true, false]) for (const offset of [0, 312]) {
    await narrowPill(page, 'right', 440, offset, names);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await growPill(page);
    const point = await center(page, '#stop .ico-sq');
    const hit = () => page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('button')?.id, point);
    const note = JSON.stringify({ scale, names, offset, point });
    assert.equal(await hit(), 'stop', note);
    await page.mouse.move(...point);
    await page.waitForFunction(() => sizeMode === 'peek' && !changing);
    await page.waitForTimeout(620);
    assert.equal(await hit(), 'stop', note);
    await page.mouse.down();
    await page.mouse.up();
    assert.deepEqual(await barActions(page), [{ type: 'stop' }], note);
  }
});

test('the square, digits and badge keep the same hit through a real narrow hover reveal', async t => {
  const page = await fixture(t, 'dark', 1.5, 'Win32');
  for (const h of ['right', 'center', 'left']) for (const names of [true, false]) for (const width of [330, 403, 440]) {
    await narrowPill(page, h, width, 752 - width, names);
    await page.evaluate(() => peek.reset('small')); // skip only the post-shrink cooldown
    const origin = await clientBox(page, '#stop');
    const held = width !== 403;
    if (held) await page.mouse.move(...await center(page, '#stop .ico-sq'));
    await growPill(page);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const small = await clientBox(page, '#stop');
    const note = JSON.stringify({ h, names, width, origin, small });
    if (held) {
      const edge = r => h === 'right' ? r.x + r.width : r.x;
      assert.ok(Math.abs(edge(small) - edge(origin)) < .02, note);
    }
    const points = await Promise.all(['#stop .ico-sq', '#time', '#left'].map(id => center(page, id)));
    await page.mouse.move(...points[0]);
    await page.waitForFunction(() => sizeMode === 'peek' && changing);
    await page.evaluate(() => reveal.pause());
    for (const ms of [100, 200, 320, 420]) {
      if (ms === 420) {
        await page.evaluate(() => reveal.finish());
        await page.waitForFunction(() => !changing);
      } else await page.evaluate(t => { reveal.currentTime = t; }, ms);
      const r = await clientBox(page, '#stop');
      assert.ok(Math.abs(r.x - small.x) < .02 && r.width === small.width, note);
      for (const point of points) {
        await page.mouse.click(...point);
        assert.deepEqual(await barActions(page), [{ type: 'stop' }], JSON.stringify({ note, ms, point }));
      }
    }
  }
});

test('work areas from 330 to 800 DIP fit the full controls around the small Stop', async t => {
  const page = await fixture(t);
  await page.setViewportSize({ width: 840, height: 590 });
  await show(page, 'idle');
  const failures = await page.evaluate(() => {
    const failures = [];
    const set = state => emit({ type: 'state', state });
    const widths = [403, 414, ...Array.from({ length: 48 }, (_, i) => 330 + i * 10)];
    for (const dock of ['left', 'center', 'right']) for (const names of [false, true]) for (const them of [true, false]) {
      for (const width of widths) {
        const workLeft = dock === 'left' ? 0 : innerWidth - width;
        const workRight = workLeft + width;
        set({ status: 'idle', minimised: false });
        applyLayout({ h: 'left', barSide: 24, dock, workLeft, workRight });
        set({ status: 'recording', names, people: [{ key: 'a', label: 'Speaker 1' }], muted: { them },
          elapsedMs: 3599000, limitMs: 5400000, storageLeftMs: null });
        chooseCompact(true);
        const original = stopBtn.getBoundingClientRect();
        const check = step => {
          const b = bar.getBoundingClientRect(), r = stopBtn.getBoundingClientRect();
          const core = [chMe, aiBtn, mainBtn, stopBtn, moreBtn];
          if (them) core.push(speakerBtn);
          if (b.left < workLeft - .02 || b.right > workRight + .02 ||
              r.left > original.left + .02 || r.right < original.right - .02 ||
              core.some(btn => btn.getBoundingClientRect().width < 30)) {
            failures.push({ step, dock, width, names, them, x: b.x, end: b.right, from: original.x, to: r.x });
          }
          return r;
        };
        for (const [elapsedMs, storageLeftMs] of [[3600000, null], [3600000, 120000], [3600000, null], [5100000, null]]) {
          set({ elapsedMs, storageLeftMs });
          check([elapsedMs, storageLeftMs]);
        }
        const small = stopBtn.getBoundingClientRect();
        changeSize('peek');
        const full = check('peek');
        if (Math.abs(small.x - full.x) > .02 || small.width !== full.width) failures.push({ dock, width, names, them, small: small.x, full: full.x });
        if (failures.length > 6) return failures;
      }
    }
    return failures;
  });
  assert.deepEqual(failures, []);
});

test('the smallest bar keeps audio and Stop live and moves every optional action into Options', async t => {
  const page = await fixture(t, 'light', 1.5);
  for (const h of ['left', 'center', 'right']) {
    await narrowPill(page, h, 330, 422, true, true);
    await growPill(page);
    await page.locator('#expand').press('Enter');
    assert.equal((await page.locator('#left').boundingBox()).width, 6);
    const stop = page.locator('#stop');
    assert.match(await stop.getAttribute('data-tip'), /Stop · 5 min left/);
    assert.match(await stop.getAttribute('aria-label'), /5 minutes left/);
    if (h === 'right') await shot(page, 'narrow-dot');
    await page.mouse.click(...await center(page, '#speaker'));
    await page.mouse.click(...await center(page, '#stop'));
    assert.deepEqual(await barActions(page), [{ type: 'mute', side: 'them', muted: false }, { type: 'stop' }]);
    const menu = async () => {
      if (await page.evaluate(() => compactActive())) await page.locator('#expand').press('Enter');
      await page.locator('#more-btn').click();
    };
    const item = name => page.getByRole('menuitem', { name });
    await menu();
    await page.waitForFunction(() => panel.classList.contains('show'));
    const icons = await page.locator('#more .mi > .bar-icon').evaluateAll(icons => icons.map(icon => {
      const { x, width, height } = icon.getBoundingClientRect();
      return [x, width, height, getComputedStyle(icon.querySelector('.head') || icon).strokeWidth];
    }));
    assert.equal(icons.length, 3);
    for (const icon of icons) assert.deepEqual(icon, [icons[0][0], 17, 17, '2.2px']);
    if (h === 'right') await shot(page, 'narrow-actions');
    await item(/People on this call/).click();
    await page.locator('.ppl-panel').waitFor();
    await page.evaluate(() => closeMore());
    await menu();
    const ask = item(/^Ask$/);
    assert.equal(await ask.innerText(), 'Ask');
    assert.ok(await ask.locator('.bot').isVisible());
    await ask.click();
    assert.deepEqual(await barActions(page), [{ type: 'option-action', id: 'ask' }]);
    for (const paused of [true, false]) {
      await menu();
      const screen = item(paused ? 'Pause display' : 'Resume display');
      assert.ok(await screen.locator('.ico-disp').isVisible());
      assert.equal(await screen.getAttribute('data-tip'), await page.locator('#ch-screen').getAttribute('data-tip'));
      await screen.click();
      assert.deepEqual(await barActions(page), [{ type: 'screen-pause', paused }]);
      await page.evaluate(() => emit({ type: 'state', state: { screen: { ...state.screen, state: 'paused' } } }));
    }
    await menu();
    await item('Hide controls').click();
    assert.deepEqual(await barActions(page), [{ type: 'option-action', id: 'hide' }]);
  }
});

test('narrow Options uses the window glyph and keeps only the available audio-only picker', async t => {
  const page = await fixture(t, 'dark', 1.5);
  await narrowPill(page, 'right', 330, 422, true, true);
  await growPill(page);
  await page.evaluate(() => chooseCompact(false));
  const source = screen => page.evaluate(screen => emit({ type: 'state', state: { screen } }), screen);
  const commands = () => page.evaluate(() => sent.splice(0).filter(m => m.type === 'screen' || m.type === 'screen-pause'));
  await page.locator('#more-btn').click();
  await source({ available: true, app: 'Notes', state: 'recording', canPick: true });
  const row = page.getByRole('menuitem', { name: 'Choose window', exact: true });
  const windowPath = await page.locator('#ch-screen .ico-win path').getAttribute('d');
  assert.ok(await row.locator('.ico-win[data-bar-icon="appWindow"]').isVisible());
  assert.equal(await row.locator('.ico-win path').getAttribute('d'), windowPath);
  assert.equal((await row.locator('.ico-win').boundingBox()).width, 18);
  assert.equal(await row.getAttribute('data-tip'), 'Choose a window or pause it');
  await shot(page, 'narrow-window');
  await row.click();
  assert.deepEqual(await commands(), [{ type: 'screen' }]);

  await page.locator('#more-btn').click();
  for (const canPick of [false, true]) {
    await source({ available: true, state: 'no_screen', canPick });
    assert.doesNotMatch(await page.locator('#more').innerText(), /Nothing on screen is recorded/);
    assert.equal(await page.locator('#more .mi .ico-disp, #more .mi .ico-win').count(), 0);
    assert.equal(await page.locator('#more .mscr').isVisible(), canPick);
  }
  assert.equal(await page.locator('#more .mscr [data-bar-icon="appWindow"] path').getAttribute('d'), windowPath);
  await shot(page, 'narrow-audio-picker');
  await page.locator('#more .mscr').click();
  assert.deepEqual(await commands(), [{ type: 'screen' }]);
});

test('Ask uses Phosphor sparkle with 150% weight switch, pixel snapping, assistant marks and narrow menu fallback', async t => {
  for (const theme of ['light', 'dark']) for (const dpr of [1, 1.25, 1.5, 2]) {
    const page = await fixture(t, theme, dpr, Number.isInteger(dpr) ? 'MacIntel' : 'Win32');
    await page.setViewportSize({ width: 752, height: 180 });
    await show(page, 'recording', { askDefault: null });
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

    const expectedWeight = dpr < 1.5 ? 'bold' : 'regular';
    const askInfo = await page.evaluate(() => {
      const svg = document.querySelector('#ask .bot');
      const r = svg.getBoundingClientRect();
      const st = getComputedStyle(svg);
      const s = devicePixelRatio;
      return {
        name: svg.dataset.barIcon,
        viewBox: svg.getAttribute('viewBox'),
        w: st.width,
        h: st.height,
        d: svg.querySelector('path')?.getAttribute('d'),
        reg: icon('sparkle', 'regular').querySelector('path').getAttribute('d'),
        bold: icon('sparkle', 'bold').querySelector('path').getAttribute('d'),
        anims: svg.getAnimations({ subtree: true }).length,
        errX: Math.abs(r.left * s - Math.round(r.left * s)),
        errY: Math.abs(r.top * s - Math.round(r.top * s)),
      };
    });
    assert.equal(askInfo.name, 'sparkle', `${theme} ${dpr}x`);
    assert.equal(askInfo.viewBox, '0 0 256 256', `${theme} ${dpr}x`);
    assert.deepEqual([askInfo.w, askInfo.h], ['18px', '18px'], `${theme} ${dpr}x`);
    assert.notEqual(askInfo.reg, askInfo.bold, `${theme} ${dpr}x`);
    assert.equal(askInfo.d, expectedWeight === 'bold' ? askInfo.bold : askInfo.reg, `${theme} ${dpr}x weight=${expectedWeight}`);
    assert.equal(askInfo.anims, 0, `${theme} ${dpr}x: sparkle stays still`);
    assert.ok(askInfo.errX < 0.03 && askInfo.errY < 0.03, `${theme} ${dpr}x snap err (${askInfo.errX}, ${askInfo.errY})`);

    for (const assistant of ['claude', 'chatgpt']) {
      await show(page, 'recording', { askDefault: assistant });
      const mark = await page.evaluate(() => {
        const bot = document.querySelector('#ask .bot');
        const m = document.querySelector('#ask .ask-mark');
        const svg = m.querySelector('svg');
        const st = svg ? getComputedStyle(svg) : null;
        return { botDisplay: getComputedStyle(bot).display, markHidden: m.hidden, w: st?.width, h: st?.height };
      });
      assert.deepEqual(mark, { botDisplay: 'none', markHidden: false, w: '16px', h: '16px' }, `${theme} ${dpr}x ${assistant}`);
    }

    await show(page, 'recording', { askDefault: 'claude' });
    await page.evaluate(() => emit({ type: 'layout', layout: { h: 'right', barSide: 24, workLeft: 0, workRight: Math.ceil(bar.getBoundingClientRect().width) + 11 } }));
    await page.waitForFunction(() => bar.hasAttribute('data-icon-ask') && !bar.hasAttribute('data-menu-ask'));
    const compact = await page.evaluate(() => {
      const btn = document.querySelector('#ask').getBoundingClientRect();
      const svg = document.querySelector('#ask .bot').getBoundingClientRect();
      return { bw: btn.width, bh: btn.height, sw: svg.width, sh: svg.height, visible: getComputedStyle(document.querySelector('#ask .bot')).display !== 'none' };
    });
    assert.deepEqual(compact, { bw: 30, bh: 30, sw: 18, sh: 18, visible: true }, `${theme} ${dpr}x icon-ask`);

    await show(page, 'recording', { askDefault: null, muted: { them: true }, names: true, people: [{ key: 'a', label: 'Speaker 1', sec: 10 }] });
    await page.evaluate(() => emit({ type: 'layout', layout: { h: 'right', barSide: 24, workLeft: 0, workRight: 280 } }));
    await page.waitForFunction(() => bar.hasAttribute('data-menu-ask'));
    await page.locator('#more-btn').click();
    await page.waitForFunction(() => panel.classList.contains('show'));
    const menuAsk = await page.evaluate(() => {
      const row = [...document.querySelectorAll('#more .mi')].find(el => el.getAttribute('aria-label') === 'Ask');
      const svg = row?.querySelector('svg.bar-icon');
      const st = svg ? getComputedStyle(svg) : null;
      return {
        name: svg?.dataset.barIcon,
        w: st?.width,
        h: st?.height,
        d: svg?.querySelector('path')?.getAttribute('d'),
        reg: icon('sparkle', 'regular').querySelector('path').getAttribute('d'),
      };
    });
    assert.equal(menuAsk.name, 'sparkle', `${theme} ${dpr}x menu-ask`);
    assert.deepEqual([menuAsk.w, menuAsk.h], ['17px', '17px'], `${theme} ${dpr}x menu-ask size`);
    assert.equal(menuAsk.d, menuAsk.reg, `${theme} ${dpr}x menu-ask stays Regular`);
  }
});

test('a moving small bar stops its 240 ms slide on pointer arrival', async t => {
  const page = await fixture(t, 'light', 1.5, 'Win32');
  await narrowPill(page, 'right', 440, 312, false);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const duration = await page.evaluate(() => {
    emit({ type: 'state', state: { elapsedMs: 5100000 } });
    settleBar.pause();
    settleBar.currentTime = 120;
    return settleBar.effect.getTiming().duration;
  });
  assert.equal(duration, 240);
  const small = await page.locator('#stop').boundingBox();
  await page.mouse.move(...await center(page, '#stop .ico-sq'));
  assert.ok(await page.evaluate(() => !settleBar));
  await page.waitForFunction(() => sizeMode === 'peek' && !changing);
  const full = await page.locator('#stop').boundingBox();
  assert.ok(Math.abs(full.x - small.x) < .02 && Math.abs(full.width - small.width) < .02, JSON.stringify({ full, small }));
  await page.mouse.down();
  await page.mouse.up();
  assert.deepEqual(await barActions(page), [{ type: 'stop' }]);
});

for (const [reason, before, clear] of [
  ['storage', { elapsedMs: 3600000, storageLeftMs: 120000 }, { storageLeftMs: null }],
  ['Keep going', { elapsedMs: 5100000 }, { limitMs: null }],
  ['last minute', { elapsedMs: 5399000 }, { elapsedMs: 5400000 }],
]) test('a mid-peek ' + reason + ' warning clears without giving away any of Stop', async t => {
  for (const scale of [1, 1.5]) await Promise.all([
    ['right', 440, false], ['right', 403, true], ['left', 414, true], ['center', 440, false],
  ].map(async ([dock, room, names]) => {
    const theme = names ? 'dark' : 'light';
    const page = await fixture(t, theme, scale, 'Win32');
    await page.setViewportSize({ width: 752, height: 170 });
    await page.evaluate(({ dock, room }) => {
      emit({ type: 'shape' });
      applyLayout({ h: dock, dock, barSide: 24, workLeft: 752 - room, workRight: 752 });
    }, { dock, room });
    await show(page, 'recording', {
      ...before, limitMs: 5400000, names, people: names ? [{ key: 'a', label: 'Speaker 1', sec: 10 }] : [],
      muted: { them: !names }, running: reason === 'storage',
    });
    await page.evaluate(() => chooseCompact(true));
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const stop = page.locator('#stop');
    const rect = await stop.boundingBox();
    const points = await Promise.all(['#stop .ico-sq', '#time', '#left'].map(id => center(page, id)));
    const stationary = dock === 'right' ? 0 : 2;
    const note = JSON.stringify({ scale, dock, room, reason });
    await page.mouse.move(...points[stationary]);
    await page.waitForFunction(() => sizeMode === 'peek' && changing && reveal);
    const cleared = await page.evaluate(state => {
      reveal.pause();
      reveal.currentTime = 100;
      emit({ type: 'state', state });
      reveal.play();
      return leftEl.hidden && !leftEl.textContent && !stopBtn.ariaLabel.includes('left') && tipFor(stopBtn).text === 'Stop';
    }, clear);
    assert.ok(cleared, note);
    await page.waitForFunction(() => !changing && sizeMode === 'peek');
    await page.waitForTimeout(620);
    assert.deepEqual(await stop.boundingBox(), rect, note);
    assert.deepEqual(await center(page, '#stop .ico-sq'), points[0], note);
    if (reason === 'storage' && dock === 'right') await shot(page, theme + '-' + scale * 100 + '-held-stop');
    await page.mouse.down();
    await page.mouse.up();
    assert.deepEqual(await barActions(page), [{ type: 'stop' }], note);
    for (const [i, point] of points.entries()) if (i !== stationary) {
      await page.mouse.click(...point);
      assert.deepEqual(await barActions(page), [{ type: 'stop' }], note);
    }
    await page.mouse.move(0, 0);
    const widths = await page.evaluate(async () => {
      const frames = [];
      const motion = releasingStop.motion;
      const duration = motion.effect.getTiming().duration;
      while (releasingStop) {
        frames.push(stopBtn.getBoundingClientRect().width);
        await new Promise(requestAnimationFrame);
      }
      frames.push(stopBtn.getBoundingClientRect().width);
      return { frames, duration };
    });
    assert.equal(widths.duration, 240, note);
    const last = widths.frames.at(-1);
    assert.ok(last < rect.width - 40, note);
    assert.ok(widths.frames.some(w => w > last && w < rect.width), note);
    assert.ok(widths.frames.every((w, i, a) => !i || w <= a[i - 1]), note);
    await page.close();
  }));
});

test('dropping hour digits holds Stop in both sizes, including re-entry during release', async t => {
  const page = await fixture(t);
  for (const small of [false, true]) for (const reduced of [false, true]) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await show(page, 'idle', { minimised: false });
    await show(page, 'recording', { elapsedMs: 3600000 });
    if (small) await page.evaluate(() => chooseCompact(true));
    if (!reduced) await page.emulateMedia({ reducedMotion: 'no-preference' });
    const stop = page.locator('#stop');
    const original = await stop.boundingBox();
    await page.mouse.move(...await center(page, '#time'));
    await page.evaluate(() => emit({ type: 'state', state: { elapsedMs: 3599000 } }));
    assert.equal(await page.locator('#time').innerText(), '59:59');
    assert.deepEqual(await stop.boundingBox(), original);
    await page.mouse.move(0, 0);
    if (!reduced) {
      await page.evaluate(() => {
        releasingStop.motion.pause();
        releasingStop.motion.currentTime = 60;
      });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const partial = await stop.boundingBox();
      assert.ok(partial.width < original.width && Math.abs(partial.x - original.x) < .02);
      await page.mouse.move(...await center(page, '#time'));
      assert.ok(await page.evaluate(() => !releasingStop));
      const held = await stop.boundingBox();
      assert.equal(held.width, partial.width);
      assert.ok(Math.abs(held.x - partial.x) < .02);
      await page.mouse.move(0, 0);
      await page.waitForFunction(() => !releasingStop);
    }
    assert.ok(await page.evaluate(() => !releasingStop && !stopBtn.style.width));
    assert.ok((await stop.boundingBox()).width < original.width - 10);
  }
});

test('the full bar holds a cleared warning even at the minimum work area', async t => {
  const page = await fixture(t, 'dark', 1.5, 'Win32');
  for (const dock of ['right', 'center', 'left']) {
    await page.setViewportSize({ width: 752, height: 170 });
    await page.evaluate(dock => applyLayout({ h: dock, dock, barSide: 24, workLeft: 422, workRight: 752 }), dock);
    await show(page, 'recording', { elapsedMs: 3600000, storageLeftMs: 120000, muted: { them: true } });
    const stop = page.locator('#stop');
    const original = await stop.boundingBox();
    await page.mouse.move(...await center(page, '#left'));
    await page.evaluate(() => emit({ type: 'state', state: { storageLeftMs: null } }));
    assert.deepEqual(await stop.boundingBox(), original);
    await page.mouse.down();
    await page.mouse.up();
    assert.deepEqual(await barActions(page), [{ type: 'stop' }]);
    await page.mouse.move(0, 0);
    assert.ok((await stop.boundingBox()).width < original.width);
  }
});
for (const platform of ['MacIntel', 'Win32']) {
  test('Audio only keeps the slashed monitor before and during a call on ' + platform, async t => {
    const displaysOnly = platform === 'Win32';
    const page = await fixture(t, 'dark', displaysOnly ? 1.5 : 2, platform);
    const source = (status, screen) => show(page, status, { screen: { available: true, displaysOnly, ...screen } });
    const visible = page.locator('#ch-screen svg:visible');
    for (const [status, screen] of [
      ['idle', { state: 'off' }], ['idle', {}],
      ['idle', { state: 'no_screen', label: 'Mic only' }],
      ['recording', { state: 'off' }],
    ]) {
      await source(status, screen);
      assert.equal(await visible.getAttribute('data-bar-icon'), 'monitor');
      assert.notEqual(await visible.evaluate(el => getComputedStyle(el).maskImage), 'none');
      const slash = await page.locator('#ch-screen').evaluate(el => {
        const s = getComputedStyle(el, '::after');
        return [s.content, s.clipPath, s.height];
      });
      assert.notEqual(slash[0], 'none');
      assert.ok(['none', 'inset(0px)'].includes(slash[1]));
      assert.ok(parseFloat(slash[2]) > 0);
    }
    await source('idle', { state: 'next', display: 1, label: 'Display 1' });
    assert.equal(await visible.getAttribute('data-bar-icon'), 'monitor');
    assert.equal(await visible.evaluate(el => getComputedStyle(el).maskImage), 'none');
    if (!displaysOnly) {
      await source('idle', { state: 'next', app: 'Notes', label: 'Notes' });
      assert.equal(await visible.getAttribute('data-bar-icon'), 'appWindow');
      await source('recording', { state: 'recording', app: 'Notes', paused: true });
      assert.equal(await visible.getAttribute('data-bar-icon'), 'appWindow');
      assert.notEqual(await visible.evaluate(el => getComputedStyle(el).maskImage), 'none');
    }
  });

  test('the screen chooser uses the bar window and speaker artwork on ' + platform, async t => {
    const displaysOnly = platform === 'Win32';
    const page = await fixture(t, 'light', displaysOnly ? 1.5 : 2, platform);
    await page.setViewportSize({ width: 752, height: 640 });
    const screen = displaysOnly ? { display: 1, label: 'Display 1' } : { app: 'Notes', label: 'Notes' };
    await show(page, 'idle', { screen: { available: true, state: 'next', displaysOnly, ...screen } });
    const icon = page.locator('#ch-screen svg:visible');
    assert.equal(await icon.getAttribute('data-bar-icon'), displaysOnly ? 'monitor' : 'appWindow');
    const { width, height } = await icon.boundingBox();
    assert.deepEqual([width, height], [18, 18]);
    const path = await icon.locator('path').getAttribute('d');
    await page.locator('#ch-screen').click();
    await page.evaluate(displaysOnly => emit({ type: 'pill', pill: {
      kind: 'window', mode: 'next', displaysOnly, pickerId: 1, windows: [],
      displays: [{ id: 'display:1', name: 'Main', index: 1 }],
    } }), displaysOnly);
    // The tabs mount a frame before the panel drops its 0.98 opening scale.
    const tabs = page.locator('#panel.show #pick-tabs button:visible svg');
    await tabs.first().waitFor();
    assert.deepEqual(await tabs.evaluateAll(icons => icons.map(i => i.dataset.barIcon)),
      displaysOnly ? ['speaker', 'monitor'] : ['speaker', 'appWindow', 'monitor']);
    assert.match(await tabs.first().locator('path').getAttribute('d'), /^M/);
    assert.equal(await tabs.nth(1).locator('path').getAttribute('d'), path);
    for (const tab of await tabs.all()) {
      const { width, height } = await tab.boundingBox();
      assert.deepEqual([width, height], [14, 14]);
    }
  });
}

for (const scale of [1, 1.5]) test('Windows display chooser is shaped and keeps the host fixed at ' + scale, async t => {
  const page = await fixture(t, 'light', scale, 'Win32');
  await page.setViewportSize({ width: 752, height: 780 });
  await show(page, 'idle', { screen: { available: true, displaysOnly: true, state: 'next', display: 1, label: 'Display 1' } });
  await page.evaluate(() => emit({ type: 'shape' }));
  const displays = ['Display 1', 'Studio', 'Desk'].map((name, i) => ({ name, index: i + 1, id: 'display:' + (i + 1) }));
  const open = async (items, currentDisplay) => {
    await page.locator('#ch-screen').click();
    assert.equal(await page.evaluate(() => sent.filter(m => m.type === 'screen').length), 1);
    await page.evaluate(({ items, currentDisplay }) => {
      emit({ type: 'pill', pill: { kind: 'window', mode: 'next', displaysOnly: true, windows: [], displays: items,
        currentDisplay, offLabel: currentDisplay ? 'Stop recording the screen' : null } });
    }, { items, currentDisplay });
    await page.waitForFunction(() => panelMode === 'picker' && sent.filter(m => m.type === 'shape').at(-1)?.parts.length === 2);
    assert.deepEqual(await page.getByRole('tab').allTextContents(), ['Audio only', 'Display']);
    assert.equal(await page.locator('#pick-title').innerText(), 'Record with the audio');
    const panel = await clientBox(page, '#panel');
    const parts = await page.evaluate(() => sent.filter(m => m.type === 'shape').at(-1).parts);
    const regions = widgetRects(parts, page.viewportSize(), 'win32');
    for (const button of await page.locator('#pick-tabs button:visible, #pick-tiles button:visible, #pick-close').all()) {
      const r = await button.boundingBox();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      assert.ok(regions.some(b => x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height));
    }
    assert.ok(parts.some(p => !p.surface && p.x === panel.x && p.width === panel.width));
  };
  const close = async expected => {
    await page.waitForFunction(() => sent.some(m => m.type === 'window-pick'));
    assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'window-pick')), [{ type: 'window-pick', ...expected }]);
    await page.evaluate(() => emit({ type: 'pill', pill: null }));
    await page.waitForFunction(() => panel.hidden && sent.filter(m => m.type === 'shape').at(-1)?.parts.length === 1);
    const bounds = await page.evaluate(() => {
      const L = window.CallmdLayout;
      const area = { x: 0, y: 0, width: 1440, height: 900 };
      const dock = { h: 'center', v: place.v === 'below' ? 'top' : 'bottom' };
      const reports = sent.filter(m => m.type === 'size');
      sent.length = 0;
      return reports.map(({ bar, panel: content }) => {
        const anchor = L.screenAnchor({ dock }, area, bar);
        return L.place({ anchor, area, bar, content, panel: { width: 720, height: 700 } }).bounds;
      });
    });
    assert.ok(bounds.length >= 2);
    assert.ok(bounds.every(b => JSON.stringify(b) === JSON.stringify(bounds[0])));
  };
  for (const v of ['above', 'below']) {
    await page.evaluate(v => { applyLayout({ v }); sent.length = 0; }, v);
    await open(displays.slice(0, 1), 'display:1');
    assert.equal(await page.locator('#pick-hint').textContent(), 'Everything on this display is recorded, including notifications.');
    await page.locator('.pick-tile[aria-selected=true]').click();
    await close({ cancel: true });
    await open(displays, 'display:1');
    assert.deepEqual(await page.locator('.pick-tile .desk').allTextContents(), ['1', '2', '3']);
    assert.deepEqual(await page.locator('.pick-tile b').allTextContents(), displays.map(d => d.name));
    assert.equal(await page.locator('.pick-tile img').count(), 0);
    await page.locator('.pick-tile').nth(1).click();
    await close({ display: 'display:2' });
    await open(displays, 'display:2');
    await page.getByRole('tab', { name: 'Audio only' }).click();
    await close({ audioOnly: true });
    await open(displays, null);
    assert.equal(await page.locator('#pick-hint').textContent(), 'Only your microphone and the computer audio are recorded.');
    await page.getByRole('tab', { name: 'Display' }).click();
    assert.equal(await page.locator('.pick-tile[aria-selected=true]').count(), 0);
    await page.locator('#pick-close').click();
    await close({ cancel: true });
  }
});

test('Windows in-call display clicks pause and resume, and audio only stays a label', async t => {
  const page = await fixture(t, 'dark', 1.5, 'Win32');
  for (const [state, tip, paused] of [['recording', 'Pause recording the display', true], ['paused', 'Display paused · click to record it again', false], ['off', 'Screen off', null]]) {
    await show(page, 'recording', { screen: { available: true, live: true, displaysOnly: true, state, display: state === 'off' ? null : 2 } });
    const icon = page.locator('#ch-screen');
    assert.equal(await icon.getAttribute('data-tip'), tip);
    assert.equal(await icon.evaluate(el => el.classList.contains('paused') && el.classList.contains('slashed')), state === 'paused');
    await page.evaluate(() => { sent.length = 0; });
    await icon.click();
    assert.deepEqual(await page.evaluate(() => sent.filter(m => ['settings', 'screen', 'screen-pause'].includes(m.type))),
      paused === null ? [] : [{ type: 'screen-pause', paused }]);
  }
});

for (const platform of ['MacIntel', 'Win32']) {
  test('a cancelled highlight cannot answer a replacement picker on ' + platform, async t => {
    const page = await fixture(t, 'light', 1.5, platform);
    await page.setViewportSize({ width: 752, height: 780 });
    await show(page, 'idle');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const open = async pickerId => {
      await page.evaluate(({ pickerId, displaysOnly }) => {
        const p = { kind: 'window', mode: 'next', displaysOnly, pickerId, windows: [], tab: 'display', offLabel: 'Audio only' };
        emit({ type: 'pill', pill: { ...p, loading: true, displays: [] } });
        emit({ type: 'pill', pill: { ...p, currentDisplay: 'display:7', displays: [
          { id: 'display:7', name: 'Main', index: 1 }, { id: 'display:42', name: 'Studio', index: 2 },
        ] } });
      }, { pickerId, displaysOnly: platform === 'Win32' });
      await page.locator('.pick-tile').nth(1).waitFor();
    };
    const close = () => page.evaluate(() => emit({ type: 'pill', pill: null }));
    const replies = () => page.evaluate(() => sent.filter(m => m.type === 'window-pick'));
    const expected = [];
    await page.evaluate(() => document.addEventListener('keydown', e => { if (e.key === 'Escape') sent.push({ type: 'escaped' }); }));
    let id = 0;
    for (const selector of platform === 'MacIntel' ? ['#pick-tabs [data-tab="display"]', '.pick-tile', '#pick-close'] : []) {
      await open(++id);
      await page.locator(selector).first().press('Escape');
      expected.push({ type: 'window-pick', pickerId: id, cancel: true });
      assert.deepEqual(await replies(), expected);
      await close();
    }
    assert.equal(await page.evaluate(() => sent.some(m => m.type === 'escaped')), false);
    for (const cancel of ['close', platform === 'Win32' ? 'screen' : 'escape', null]) {
      await open(++id);
      await page.locator('.pick-tile').nth(1).click();
      if (cancel) {
        if (cancel === 'close') await page.locator('#pick-close').click();
        else if (cancel === 'screen') await page.locator('#ch-screen').click();
        else await page.keyboard.press('Escape');
        expected.push({ type: 'window-pick', pickerId: id, cancel: true });
        await close();
      }
      await open(++id);
      await page.waitForTimeout(380);
      assert.deepEqual(await replies(), expected);
    }
    await page.locator('.pick-tile').nth(1).click();
    await page.waitForTimeout(380);
    assert.deepEqual(await replies(), [...expected, { type: 'window-pick', pickerId: id, display: 'display:42' }]);
  });
}

test('Mac picker keeps the focused source and pending choice through previews and loading updates', async t => {
  const page = await fixture(t, 'light', 1.5, 'MacIntel');
  await page.setViewportSize({ width: 752, height: 780 });
  await show(page, 'idle');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const source of ['display', 'window']) for (const update of ['previews', 'refresh']) {
    const pickerId = source + update;
    const displays = [{ id: 'display:7', name: 'Main', index: 1 }, { id: 'display:42', name: 'Studio', index: 2 }];
    const windows = [{ token: 'win-a', app: 'Notes', title: 'Draft' }, { token: 'win-b', app: 'Notes', title: 'Agenda' }];
    const pill = { kind: 'window', mode: 'next', pickerId, tab: 'window', offLabel: 'Audio only', displays, windows };
    await page.evaluate(pill => emit({ type: 'pill', pill: { ...pill, loading: true } }), pill);
    await page.locator('#pick-search').click();
    if (source === 'display') await page.getByRole('tab', { name: 'Display' }).click();
    const target = page.locator(source === 'display' ? '.pick-tile' : '.pick-row').filter({ hasText: source === 'display' ? 'Studio' : 'Agenda' });
    await target.click();
    const focus = await page.evaluate(({ update, pill }) => {
      if (update === 'previews') emit({ type: 'previews', previews: { displays: { 'display:42': { size: '1920 × 1080' } } } });
      else emit({ type: 'pill', pill: { ...pill, loading: false } });
      const el = document.activeElement;
      return [el.dataset.display || el.dataset.token, el.getAttribute('aria-selected'), pick.sent];
    }, { update, pill });
    assert.deepEqual(focus, [source === 'display' ? 'display:42' : 'win-b', 'true', true]);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(380);
    assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'window-pick')),
      [{ type: 'window-pick', pickerId, cancel: true }]);
    await page.evaluate(() => { emit({ type: 'pill', pill: null }); sent.length = 0; });
  }
});

test('Mac Escape still cancels when a refresh removes the focused tile', async t => {
  const page = await fixture(t, 'light', 1, 'MacIntel');
  await page.setViewportSize({ width: 752, height: 780 });
  await show(page, 'idle');
  const pill = { kind: 'window', mode: 'next', pickerId: 'refresh', tab: 'display', loading: true };
  await page.evaluate(pill => emit({ type: 'pill', pill: { ...pill, displays: [{ id: 'display:7', name: 'Main', index: 1 }] } }), pill);
  await page.locator('.pick-tile').focus();
  await page.evaluate(pill => emit({ type: 'pill', pill: { ...pill, displays: [] } }), pill);
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'window-pick')),
    [{ type: 'window-pick', pickerId: 'refresh', cancel: true }]);
});

test('Windows chooser leaves keyboard focus alone, cancels on bar click or leave, and honours a pending choice', async t => {
  const page = await fixture(t, 'light', 1.5, 'Win32');
  await page.setViewportSize({ width: 752, height: 780 });
  await show(page, 'idle', { screen: { available: true, displaysOnly: true, state: 'next', display: 1 } });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const open = async pickerId => {
    await page.evaluate(() => { emit({ type: 'pill', pill: null }); sent.length = 0; });
    await page.locator('#ch-screen').click();
    await page.evaluate(pickerId => emit({ type: 'pill', pill: {
      kind: 'window', mode: 'next', displaysOnly: true, pickerId, currentDisplay: 'display:7',
      displays: [{ id: 'display:7', name: 'Main', index: 1 }, { id: 'display:42', name: 'Studio', index: 2 }],
    } }), pickerId);
    await page.locator('.pick-tile').first().hover();
  };
  const commands = () => page.evaluate(() => sent.filter(m => ['typing', 'window-pick', 'mute'].includes(m.type)));
  await open(1);
  await page.keyboard.press('Escape');
  await page.mouse.move(2, 2);
  await page.waitForTimeout(800);
  await page.locator('#ch-screen').hover();
  await page.waitForTimeout(900);
  assert.deepEqual(await commands(), []);
  await page.mouse.move(2, 2);
  await page.waitForTimeout(1300);
  assert.deepEqual(await commands(), []);
  await page.waitForFunction(() => sent.some(m => m.type === 'window-pick'), null, { timeout: 650 });
  assert.deepEqual(await commands(), [{ type: 'window-pick', pickerId: 1, cancel: true }]);
  await open(2);
  await page.locator('#ch-me').click();
  assert.deepEqual(await commands(), [{ type: 'window-pick', pickerId: 2, cancel: true }, { type: 'mute', side: 'me' }]);
  await open(3);
  await page.locator('.pick-tile').nth(1).click();
  await page.mouse.move(2, 2);
  await page.waitForTimeout(1600);
  assert.deepEqual(await commands(), [{ type: 'window-pick', pickerId: 3, display: 'display:42' }]);
});

for (const scale of [1, 1.5]) {
  test('Windows picker counts an early pointer exit before loading at ' + scale, async t => {
    const page = await fixture(t, 'light', scale, 'Win32');
    await page.setViewportSize({ width: 752, height: 780 });
    await show(page, 'idle', { screen: { available: true, displaysOnly: true, state: 'next', display: 1 } });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.locator('#ch-screen').click();
    await page.mouse.move(2, 2);
    const pill = { kind: 'window', mode: 'next', pickerId: 'opening', displaysOnly: true, tab: 'display' };
    await page.waitForTimeout(120);
    await page.evaluate(pill => emit({ type: 'pill', pill: { ...pill, loading: true } }), pill);
    await page.waitForTimeout(80);
    await page.evaluate(pill => emit({ type: 'pill', pill: { ...pill, loading: false, currentDisplay: 'display:7',
      displays: [{ id: 'display:7', name: 'Main', index: 1 }, { id: 'display:42', name: 'Studio', index: 2 }],
    } }), pill);
    await page.waitForTimeout(1950);
    assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'window-pick')),
      [{ type: 'window-pick', pickerId: 'opening', cancel: true }]);
  });
}

for (const [dock, width, side] of [['left', 752, 'right'], ['center', 752, 'left'], ['right', 752, 'left'], ['left', 410, 'overlay']]) {
  test(`Recent calls keeps the menu in place and scrolls only calls (${dock}, ${width})`, async t => {
    const page = await fixture(t, 'light', 1.5, 'Win32');
    await page.setViewportSize({ width: 752, height: 640 });
    await page.evaluate(({ dock, width }) => {
      window.callmd.invoke = async (_, msg) => {
        if (msg.type === 'recent-run') return sent.push(msg);
        return [
          ...Array.from({ length: 5 }, (_, i) => ({ label: 'Planning ' + i + ' · Today · 2 min', id: i, action: 'review-meeting' })),
          { label: "Copy Last Call Link", action: 'copy-page' },
          { label: 'All Calls', action: 'all-calls' },
        ].map(item => ({ ...item, enabled: true }));
      };
      emit({ type: 'shape' });
      applyLayout({ h: dock, dock, barSide: 24, workLeft: innerWidth - width, workRight: innerWidth });
    }, { dock, width });
    await show(page, 'idle', { screen: { available: true, display: 1, state: 'next', label: 'Built-in Display' } });
    await page.locator('#more-btn').click();
    const recent = page.locator('.recent-item');
    await page.waitForFunction(() => panel.classList.contains('show') && panel.getBoundingClientRect().width === 300);
    const menu = await clientBox(page, '#panel');
    const row = await clientBox(page, '.recent-item');
    assert.equal(await recent.locator('.k').textContent(), side === 'right' ? '›' : '‹');
    await recent.click();
    await page.locator('.recent-card').last().waitFor();
    const open = await clientBox(page, '#panel');
    assert.equal(open.height, menu.height);
    assert.equal(open.y, menu.y);
    assert.equal(open.width, side === 'overlay' ? menu.width : 560);
    assert.ok(open.x >= 752 - width && open.x + open.width <= 752);
    assert.deepEqual(await clientBox(page, '.recent-item'), row);
    const footer = () => page.locator('.more-recent > .mi:not(.recent-back)').evaluateAll(els => els.map(el => {
      const r = el.getBoundingClientRect();
      return [el.textContent, r.top, r.bottom];
    }));
    const fixed = await footer();
    assert.equal(fixed.length, 2);
    assert.ok(fixed[1][2] <= open.y + open.height);
    await page.waitForFunction(({ x, width }) => sent.filter(m => m.type === 'shape').at(-1)?.parts.some(p => p.x === x && p.width === width), open);
    const scroll = page.locator('.recent-scroll');
    assert.equal(await scroll.evaluate(el => getComputedStyle(el).scrollbarWidth), 'thin');
    await scroll.hover();
    await page.mouse.wheel(0, 500);
    await page.waitForFunction(() => document.querySelector('.recent-scroll').scrollTop > 0);
    assert.deepEqual(await footer(), fixed);
    await page.keyboard.press('Escape');
    assert.deepEqual(await clientBox(page, '#panel'), menu);
    await recent.click();
    if (side === 'overlay') await page.locator('.recent-back').click();
    else await recent.click();
    assert.deepEqual(await clientBox(page, '#panel'), menu);
  });
}

async function recentMenu(page, layout, shared, live = false) {
  const { recentCallsMenuItems } = require('../recorder/lib/menus');
  const recentCalls = Array.from({ length: 5 }, (_, i) => ({
    id: String(i), title: 'Planning call ' + (i + 1), shared: shared && !i,
    started_at: '2026-12-15T09:00:00Z', ended_at: '2026-12-15T09:20:00Z',
  }));
  const items = recentCallsMenuItems({ recentCalls }).filter(i => i.type !== 'separator')
    .map(({ label, action, id, enabled }) => ({ label, action, id, enabled: enabled !== false }));
  await page.setViewportSize({ width: layout.bounds?.width || 752, height: layout.bounds?.height || 390 });
  await page.evaluate(({ layout, items }) => {
    window.callmd.invoke = async (_, msg) => msg.type === 'recent-calls' ? items : sent.push(msg);
    emit({ type: 'layout', layout: { workLeft: 0, workRight: innerWidth, ...layout } });
  }, { layout, items });
  await show(page, live ? 'recording' : 'idle', {
    captions: live, transcript: live, running: live,
    assistants: [{ id: 'claude', name: 'Claude' }, { id: 'chatgpt', name: 'ChatGPT' }],
  });
  await page.locator('#more-btn').click();
  await page.locator('.recent-item').scrollIntoViewIfNeeded();
}

function recentLayout(width, h = 'center') {
  const L = require('../recorder/ui/layout');
  const area = { x: -width, y: 30, width, height: 900 };
  const bar = { width: 337, height: 40 };
  const anchor = L.screenAnchor({ dock: { h, v: 'bottom' } }, area, bar);
  const layout = L.place({ area, anchor, bar, panel: { width: 720, height: 700 } });
  const { bounds } = layout;
  const areaLeft = area.x - bounds.x, areaRight = areaLeft + width;
  return { ...L.forPage(layout), bounds, dock: h, areaLeft, areaRight,
    workLeft: Math.max(0, areaLeft), workRight: Math.min(bounds.width, areaRight) };
}

for (const [os, scale] of [['MacIntel', 1], ['Win32', 1.5]]) {
  test(`Recent calls retargets a split in flight when the work area shrinks on ${os}`, async t => {
    const page = await fixture(t, 'light', scale, os);
    if (os === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await recentMenu(page, recentLayout(580), true);
    await page.waitForTimeout(300);
    await page.locator('.recent-item').click();
    await page.waitForFunction(() => panel.classList.contains('morphing') && panel.getBoundingClientRect().width > 550);
    const layout = recentLayout(410, 'right');
    const frames = await page.evaluate(async layout => {
      emit({ type: 'layout', layout });
      const boxes = [];
      do {
        const { x, right, width } = panel.getBoundingClientRect();
        boxes.push({ x, right, width });
        await new Promise(requestAnimationFrame);
      } while (panel.classList.contains('morphing') && boxes.length < 90);
      return boxes;
    }, layout);
    assert.ok(frames.every(f => f.x >= layout.workLeft - .05 && f.right <= layout.workRight + .05), JSON.stringify(frames));
    assert.ok(frames.some(f => f.width > 300 && f.width < 410), JSON.stringify(frames));
    assert.equal((await clientBox(page, '#panel')).width, 300);
    assert.ok(await page.locator('.recent-back').isVisible());
    // A motion-free change back across the threshold settles synchronously.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const wide = recentLayout(580, 'left');
    const settled = await page.evaluate(layout => {
      emit({ type: 'layout', layout });
      const { x, width } = panel.getBoundingClientRect();
      return { x, width, morphing: panel.classList.contains('morphing') };
    }, wide);
    assert.deepEqual(settled, { x: wide.workRight - 560, width: 560, morphing: false });
  });
}

for (const [os, scale, platform] of [['Win32', 1.5, 'win32'], ['Linux x86_64', 1, 'linux']]) {
  test(`Recent calls reports the painted panel origin throughout expansion on ${os}`, async t => {
    const page = await fixture(t, 'dark', scale, os);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => emit({ type: 'shape' }));
    for (const width of [560, 1440]) {
      const layout = recentLayout(width);
      await recentMenu(page, layout, true);
      await page.waitForTimeout(300);
      const frames = await page.evaluate(async () => {
        const samples = [];
        // Observe after placement, so a stale origin in the earlier shape report is visible.
        const observer = new ResizeObserver(() => {
          const { x, y, width, height } = panel.getBoundingClientRect();
          const { parts } = sent.filter(m => m.type === 'shape').at(-1);
          samples.push({ x, y, width, height, parts });
        });
        observer.observe(panel);
        panel.querySelector('.recent-item').click();
        await new Promise(resolve => setTimeout(resolve, 400));
        observer.disconnect();
        return samples;
      });
      assert.ok(frames.some(f => f.width > 300 && f.width < 560));
      for (const f of frames) {
        const region = widgetRects(f.parts, layout.bounds, platform);
        const y = f.y + f.height / 2;
        for (const x of [f.x + 8, f.x + f.width - 8]) {
          assert.ok(region.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height), JSON.stringify(f));
        }
      }
      await page.locator('#more-btn').click();
      await page.waitForTimeout(280);
    }
  });
}

for (const [os, scale] of [['MacIntel', 1], ['Win32', 1.5]]) {
  test(`Recent calls chooses a side on the display and fits the fixed window on ${os}`, async t => {
    const Layout = require('../recorder/ui/layout');
    const main = await readFile(new URL('../recorder/main.js', import.meta.url), 'utf8');
    const send = main.slice(main.indexOf('function sendLayout()'), main.indexOf('function placeWidget()'));
    const page = await fixture(t, 'light', scale, os);
    if (os === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    for (const [width, h, side] of [
      [1440, 'center', 'left'], [1440, 'left', 'right'], [1440, 'right', 'left'],
      [580, 'left', 'right'], [580, 'right', 'left'], [560, 'center', 'left'], [559, 'left', 'overlay'],
    ]) {
      // A display to the left of the primary tests both translation and clipping.
      const area = { x: -width, y: 0, width, height: 900 };
      const bar = { width: 337, height: 40 };
      const anchor = Layout.screenAnchor({ dock: { h, v: 'bottom' } }, area, bar);
      const layout = Layout.place({ area, anchor, bar, panel: { width: 720, height: 700 } });
      const { bounds } = layout;
      let place;
      runInNewContext(send + 'sendLayout();', {
        Layout, layout, anchor, widgetGate: null, workAreaFor: () => area, sendWidget: msg => { place = msg.layout; },
      });
      assert.equal(place.areaLeft, area.x - bounds.x);
      assert.equal(place.areaRight, area.x + width - bounds.x);
      await recentMenu(page, { ...place, bounds }, true);
      const menu = await clientBox(page, '#panel');
      const trigger = page.locator('.recent-item');
      await page.waitForFunction(() => sent.filter(m => m.type === 'size').at(-1)?.panel?.width === 300);
      const mark = await page.evaluate(() => sent.length);
      assert.equal(await trigger.locator('.k').innerText(), side === 'right' ? '›' : '‹');
      await trigger.click();
      await page.locator('.recent-card').last().waitFor();
      const open = await clientBox(page, '#panel');
      const target = side === 'left' ? menu.x - 260 : menu.x;
      assert.equal(open.width, side === 'overlay' ? 300 : 560);
      assert.equal(open.x, Math.max(place.workLeft, Math.min(target, place.workRight - open.width)));
      assert.equal(open.height, menu.height);
      assert.equal(await page.locator('.recent-back').isVisible(), side === 'overlay');
      if (width === 580) assert.notEqual(open.x, target);
      if (os === 'Win32') {
        await page.waitForFunction(box => sent.filter(m => m.type === 'shape').at(-1)?.parts.some(
          p => p.x === box.x && p.width === box.width), open);
        const parts = await page.evaluate(() => sent.filter(m => m.type === 'shape').at(-1).parts);
        const region = widgetRects(parts, bounds, 'win32');
        for (const x of [open.x + 8, open.x + open.width - 8]) {
          const y = open.y + open.height / 2;
          assert.ok(region.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height));
        }
      }
      if (shots) {
        for (const colorScheme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme });
          await shot(page, `recent-${os}-${width}-${h}-${colorScheme}`);
        }
      }
      await page.waitForFunction(w => sent.filter(m => m.type === 'size').at(-1)?.panel?.width === w, open.width);
      if (side === 'overlay') await page.locator('.recent-back').click();
      else await page.keyboard.press('Escape');
      assert.deepEqual(await clientBox(page, '#panel'), menu);
      await page.waitForFunction(() => sent.filter(m => m.type === 'size').at(-1)?.panel?.width === 300);
      const reports = await page.evaluate(i => sent.slice(i).filter(m => m.type === 'size'), mark);
      if (side !== 'overlay') assert.ok(reports.some(m => m.panel?.width === open.width));
      for (const { bar, panel: content } of reports) {
        const next = Layout.screenAnchor({ dock: anchor.dock }, area, bar);
        assert.deepEqual(Layout.place({ area, anchor: next, bar, content, panel: { width: 720, height: 700 } }).bounds, bounds);
      }
      await page.locator('#more-btn').click();
    }
  });
}

async function scrollRecent(page) {
  const list = page.locator('.recent-scroll');
  await list.hover();
  await page.mouse.wheel(0, 600);
  await page.waitForFunction(() => {
    const el = document.querySelector('.recent-scroll');
    return el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 1;
  });
}

for (const shared of [false, true]) {
  test(`Recent calls fits above a live transcript at mid-screen (shared: ${shared})`, async t => {
    const page = await fixture(t, 'light', 1.5, 'Win32');
    const layout = require('../recorder/ui/layout').place({
      area: { x: 0, y: 0, width: 1280, height: 672 }, anchor: { x: 640, bottom: 372 },
      bar: { width: 390, height: 40 }, panel: { width: 720, height: 700 },
    });
    await recentMenu(page, layout, shared, true);
    assert.equal((await clientBox(page, '#tx')).height, 156);
    const menu = await clientBox(page, '#panel');
    assert.equal(menu.height, 128);
    const row = await clientBox(page, '.recent-item');
    await page.locator('.recent-item').click();
    const list = await clientBox(page, '.recent-scroll');
    const first = await page.locator('.recent-card').first().boundingBox();
    assert.ok(first.y >= list.y && first.y + first.height <= list.y + list.height);
    const all = await clientBox(page, '.more-recent > .mi:last-child');
    assert.match(await page.locator('.more-recent > .mi:last-child').textContent(), /All calls/);
    assert.ok(all.y + all.height <= menu.y + menu.height);
    assert.deepEqual(await clientBox(page, '.recent-item'), row);
    await scrollRecent(page);
    const actions = page.locator('.recent-scroll .mi');
    assert.deepEqual(await actions.allTextContents(), ['Copy last call link']);
    assert.ok((await actions.first().boundingBox()).y >= list.y);
    assert.deepEqual(await clientBox(page, '.more-recent > .mi:last-child'), all);
    await page.locator('.recent-item').click();
    assert.deepEqual(await clientBox(page, '.recent-item'), row);
  });
}

for (const theme of ['light', 'dark']) {
  for (const [room, shared] of [[150, true], [150, false], [178, true], [282, true], [282, false]]) {
    const name = theme + '-' + room + (shared ? '-page' : '-no-page');
    test(`Recent calls keeps the main scroll and reachable actions at ${room} DIP (${theme}, shared: ${shared})`, async t => {
      const page = await fixture(t, theme, 1.5, 'Win32');
      const overlay = room === 150;
      await recentMenu(page, { room, h: 'right', barSide: 24, workLeft: overlay ? 342 : 0 }, shared);
      const offset = room === 282 ? 0 : 36;
      await page.evaluate(y => { panel.scrollTop = y; }, offset);
      const row = await clientBox(page, '.recent-item');
      await page.locator('.recent-item').click();
      await page.locator('.recent-card').last().waitFor();
      assert.equal((await clientBox(page, '#panel')).height, room);
      assert.equal(await page.locator('#panel').evaluate(el => el.scrollTop), offset);
      assert.deepEqual(await clientBox(page, '.recent-item'), row);
      const list = await clientBox(page, '.recent-scroll');
      const cards = page.locator('.recent-card');
      const last = await cards.nth(room === 282 ? 1 : 0).boundingBox();
      assert.ok(last.y + last.height <= list.y + list.height);
      const back = await page.locator('.recent-back').boundingBox();
      assert.equal(Boolean(back), overlay);
      const mask = () => page.locator('.recent-scroll').evaluate(el => getComputedStyle(el).maskImage);
      const scroller = page.locator('.recent-scroll');
      await page.waitForSelector('.more-below:not(.more-above)');
      const startMask = await mask();
      assert.match(startMask, /linear-gradient/);
      if (overlay) {
        assert.ok(await page.locator('.recent-back').evaluate(el => getComputedStyle(el, '::before').content.includes('‹')));
        assert.equal(await page.locator('.recent-scroll + .mi').evaluate(el => getComputedStyle(el, '::before').height), '1px');
      }
      const fixed = page.locator('.more-recent > .mi:not(.recent-back)');
      const positions = () => fixed.evaluateAll(els => els.map(el => el.getBoundingClientRect().y));
      const before = await positions();
      assert.deepEqual(await fixed.allTextContents(), overlay ? ['All calls'] : ['Copy last call link', 'All calls']);
      await shot(page, name);
      await scroller.evaluate(el => { el.scrollTop = (el.scrollHeight - el.clientHeight) / 2; });
      await page.waitForSelector('.more-above.more-below');
      const middleMask = await mask();
      assert.notEqual(middleMask, startMask);
      await scrollRecent(page);
      await page.waitForSelector('.more-above:not(.more-below)');
      assert.match(await mask(), /linear-gradient/);
      assert.notEqual(await mask(), middleMask);
      assert.notEqual(await mask(), startMask);
      assert.deepEqual(await positions(), before);
      assert.deepEqual(await page.locator('.recent-back').boundingBox(), back);
      if (overlay) {
        assert.deepEqual(await page.locator('.recent-scroll .mi').allTextContents(), ['Copy last call link']);
        await shot(page, name + '-end');
      }
      await page.locator(overlay ? '.recent-back' : '.recent-item').click();
      assert.equal(await page.locator('#panel').evaluate(el => el.scrollTop), offset);
      assert.deepEqual(await clientBox(page, '.recent-item'), row);
    });
  }
}

test('Recent calls refits the open overlay down to the minimum room and back', async t => {
  const page = await fixture(t, 'dark', 1.5, 'Win32');
  await recentMenu(page, { room: 282, h: 'right', barSide: 24, workLeft: 342 }, true);
  await page.locator('.recent-item').click();
  for (const [room, count] of [[150, 1], [60, 2], [178, 0], [282, 0]]) {
    await page.evaluate(room => applyLayout({ room }), room);
    await page.waitForFunction(n => document.querySelectorAll('.recent-scroll .mi').length === n, count);
    const back = await clientBox(page, '.recent-back');
    const list = await clientBox(page, '.recent-scroll');
    assert.ok(list.height > 0 && list.y >= back.y + back.height);
    if (count === 2) {
      await scrollRecent(page);
      assert.match(await page.locator('.recent-scroll > :last-child').textContent(), /All calls/);
      const label = await clientBox(page, '.recent-scroll > :last-child span');
      assert.ok(Math.abs(label.y + label.height / 2 - (list.y + list.height / 2)) < 1);
      assert.deepEqual(await clientBox(page, '.recent-back'), back);
    }
  }
  await page.locator('.recent-back').click();
  assert.equal(await page.locator('.more-recent').count(), 0);
});

test('Recent calls keeps a 36 DIP scroll through Back in the 178 DIP overlay', async t => {
  const page = await fixture(t, 'light', 1.5, 'Win32');
  await recentMenu(page, { room: 178, h: 'left', barSide: 24, workRight: 410 }, true);
  await page.evaluate(() => { panel.scrollTop = 36; });
  const row = await clientBox(page, '.recent-item');
  await page.locator('.recent-item').click();
  await scrollRecent(page);
  await page.locator('.recent-back').click();
  assert.equal(await page.locator('#panel').evaluate(el => el.scrollTop), 36);
  assert.deepEqual(await clientBox(page, '.recent-item'), row);
});

for (const platform of ['MacIntel', 'Win32']) {
  test('auto-shrink waits for a real leave and resets on re-entry on ' + platform, async t => {
    const page = await fixture(t, 'light', platform === 'Win32' ? 1.5 : 1, platform);
    await page.setViewportSize({ width: 752, height: 600 });
    if (platform === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await show(page, 'recording', { minimised: true, captions: true, transcript: true });
    const screen = page.locator('#ch-screen');
    await screen.click();
    await page.evaluate(() => emit({ type: 'state', state: { screen: { ...state.screen, state: 'paused' } } }));
    await page.waitForTimeout(2150);
    const full = () => page.evaluate(() => sizeMode === 'full' && !changing);
    assert.ok(await full());
    assert.equal(await page.evaluate(() => sent.filter(m => m.type === 'screen-pause').length), 1);
    if (platform === 'Win32') assert.ok(await page.evaluate(() => nativeHit && !sent.some(m => m.type === 'hit')));
    await page.mouse.move(1, 1);
    await page.waitForTimeout(700);
    await page.locator('#tx').hover();
    await page.waitForTimeout(800);
    assert.ok(await full());
    await page.mouse.move(1, 1);
    await page.waitForTimeout(1030);
    assert.ok(await full());
    await page.waitForFunction(() => compactActive(), null, { timeout: 600 });
  });

  test('a reminder holds a peek but allows hover and Expand after manual Minimise on ' + platform, async t => {
    const page = await fixture(t, 'light', 1.5, platform);
    await page.setViewportSize({ width: 752, height: 600 });
    if (platform === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await show(page, 'recording', { minimised: true });
    await page.evaluate(() => emit({ type: 'pill', pill: { kind: 'reminder', text: 'Review starts at 3 PM. Record it?' } }));
    for (const action of ['hover', 'expand']) {
      await page.evaluate(() => chooseCompact(true));
      await page.waitForFunction(() => compactActive() && !changing);
      if (action === 'hover') await page.locator('#stop').hover();
      else await page.locator('#expand').click();
      await page.waitForFunction(() => sizeMode === 'peek' && !changing, null, { timeout: 2500 });
      await page.mouse.move(0, 0);
      await page.waitForTimeout(1350);
      assert.ok(await page.evaluate(() => !panel.hidden && sizeMode === 'peek' && !changing));
    }
  });

  test('auto-shrink waits for menus, cards and the picker on ' + platform, async t => {
    const page = await fixture(t, 'dark', 1.5, platform);
    await page.setViewportSize({ width: 752, height: 600 });
    if (platform === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await page.clock.install();
    await show(page, 'recording', { minimised: true });
    await page.locator('#more-btn').click();
    await page.locator('#panel .recent-item').hover();
    await page.clock.runFor(2300);
    assert.ok(await page.evaluate(() => moreOpen && sizeMode === 'full'));
    await page.locator('#more-btn').click();
    await page.mouse.move(0, 0);
    const holds = [
      [{ type: 'native-menu', open: true }, { type: 'native-menu', open: false }],
      [{ type: 'pill', pill: { kind: 'question', text: 'Quit?', actions: [] } }, { type: 'pill', pill: null }],
    ];
    if (platform === 'MacIntel') holds.push([
      { type: 'pill', pill: { kind: 'window', mode: 'call', windows: [], pickerId: 'hold' } },
      { type: 'pill', pill: null },
    ]);
    for (const [open, close] of holds) {
      await page.clock.runFor(800);
      await page.evaluate(msg => emit(msg), open);
      await page.clock.runFor(2400);
      assert.ok(await page.evaluate(() => sizeMode === 'full'));
      await page.evaluate(msg => emit(msg), close);
    }
    await page.clock.runFor(1100);
    assert.ok(await page.evaluate(() => sizeMode === 'full'));
    await page.clock.runFor(200);
    assert.ok(await page.evaluate(() => compactActive()));
  });
}

for (const platform of ['MacIntel', 'Win32']) {
  test('auto-shrink reverses during the fold on re-entry on ' + platform, async t => {
    const page = await fixture(t, 'light', 1.5, platform);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    if (platform === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await show(page, 'recording', { minimised: true });
    await page.waitForFunction(() => changing && compactActive() && reveal.currentTime > 70);
    await page.locator('#stop').hover({ force: true });
    await page.waitForTimeout(550);
    assert.ok(await page.evaluate(() => sizeMode === 'full' && !changing));
    await page.mouse.move(1, 1);
    await page.waitForTimeout(1040);
    assert.ok(await page.evaluate(() => sizeMode === 'full'));
    await page.waitForFunction(() => compactActive(), null, { timeout: 700 });
    await page.waitForFunction(() => !changing);
    await page.evaluate(() => chooseCompact(false));
    await page.waitForFunction(() => !changing);
    await page.evaluate(() => chooseCompact(true));
    await page.locator('#stop').hover({ force: true });
    await page.waitForFunction(() => !changing);
    assert.ok(await page.evaluate(() => compactActive()), 'manual Minimise stays deliberate');
  });

  test('auto-shrink respects the start deadline when enabled mid-start on ' + platform, async t => {
    const page = await fixture(t, 'light', 1, platform);
    if (platform === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await page.clock.install();
    await show(page, 'recording', { minimised: false });
    await page.clock.runFor(500);
    await page.evaluate(() => emit({ type: 'state', state: { minimised: true } }));
    await page.clock.runFor(1300);
    assert.ok(await page.evaluate(() => sizeMode === 'full'));
    await page.clock.runFor(400);
    assert.ok(await page.evaluate(() => compactActive()));
  });
}

for (const platform of ['MacIntel', 'Win32']) {
  test('auto-shrink reverses on entry into the painted transcript on ' + platform, async t => {
    const page = await fixture(t, 'light', 1.5, platform);
    await page.setViewportSize({ width: 752, height: 640 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    if (platform === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await page.mouse.move(1, 1);
    await show(page, 'recording', { minimised: true, captions: true, transcript: true, running: true });
    await page.waitForFunction(() => txOn && getComputedStyle(txBox).opacity === '1');
    const { x, y, width, height } = await clientBox(page, '#tx');
    await page.waitForFunction(() => autoFolding && reveal.currentTime > 0);
    await page.mouse.move(x + width / 2, y + height / 2);
    assert.ok(await page.evaluate(() => Number(getComputedStyle(txBox).opacity) > 0 && overRecordingControls()));
    await page.waitForFunction(() => !changing);
    assert.ok(await page.evaluate(() => sizeMode === 'full' && txOn));
  });
}

test('floating actions keep short names and separate help from the switch', async t => {
  const { recentCallsMenuItems } = require('../recorder/lib/menus');
  const page = await fixture(t);
  await page.setViewportSize({ width: 752, height: 640 });
  for (const status of ['idle', 'recording', 'paused']) {
    for (const signedIn of [true, false]) for (const shared of [true, false]) {
      const items = recentCallsMenuItems({ recentCalls: [{ id: '1', title: 'A long title for a call', shared }] })
        .filter(i => i.type !== 'separator').map(i => ({ ...i, enabled: true }));
      await page.evaluate(items => { window.callmd.invoke = async () => items; }, items);
      await show(page, status, { signedIn, askDefault: 'claude', assistants: [{ id: 'claude', name: 'Claude', state: 'setup' }] });
      await page.locator('#more-btn').click();
      assert.equal(await page.locator('#more .su-info').count(), 0);
      if (signedIn) {
        const row = page.getByRole('menuitemcheckbox', { name: 'Open Claude during calls', exact: true });
        const text = 'A chat follows the call, a few minutes in';
        assert.equal(await page.locator('#' + await row.getAttribute('aria-describedby')).textContent(), text);
        if (status === 'idle' && !shared) {
          await row.hover();
          await page.waitForFunction(text => tipEl.classList.contains('show') && tipTextEl.textContent === text, text);
          assert.equal(await row.getAttribute('title'), null);
        }
      }
      await page.locator('.recent-item').click();
      await page.locator('.recent-card').waitFor();
      const labels = await page.locator('#more .mi > span:first-of-type, #more .seg button').evaluateAll(nodes => nodes.map(n => n.firstChild?.textContent || ''));
      assert.ok(labels.includes('All calls'));
      assert.deepEqual(labels.filter(s => s.endsWith('…') || s.split(/\s+/).length > 4), []);
      await page.locator('#more-btn').click();
    }
  }
});

for (const platform of ['MacIntel', 'Win32']) {
  test('narrow floating actions keep short accessible names and descriptive tips on ' + platform, async t => {
    const page = await fixture(t, 'light', 1.5, platform);
    const item = name => page.getByRole('menuitem', { name, exact: true });
    for (const width of [376, 360]) {
      await narrowPill(page, 'right', width, 752 - width, true, true);
      await growPill(page);
      await page.evaluate(() => chooseCompact(false));
      await page.locator('#more-btn').click();
      const states = [
        [{ display: 1, state: 'recording' }, 'Pause display'],
        [{ display: 1, state: 'paused' }, 'Resume display'],
      ];
      if (platform === 'MacIntel') {
        for (const paused of [false, true]) for (const canPick of [true, false]) {
          states.push([{ app: 'Notes', state: 'recording', paused, canPick },
            canPick ? 'Choose window' : 'Window controls']);
        }
      }
      for (const [screen, name] of states) {
        await page.evaluate(screen => emit({ type: 'state', state: { screen: { ...screen, available: true } } }), screen);
        for (const label of ['People on this call', 'Ask', name, 'Hide controls']) {
          assert.equal(await item(label).count(), 1, width + ' ' + label);
        }
        for (const [label, selector] of [[name, '#ch-screen'], ['Ask', '#ask']]) {
          const row = item(label);
          const tip = await page.locator(selector).getAttribute('data-tip');
          assert.equal(await row.getAttribute('title'), null);
          assert.equal(await page.locator('#' + await row.getAttribute('aria-describedby')).textContent(), tip);
          if (width === 360) {
            await row.hover();
            await page.waitForFunction(tip => tipEl.classList.contains('show') && tipTextEl.textContent === tip, tip);
            assert.ok(await page.locator('#tip').isVisible());
            assert.equal(await row.getAttribute('aria-label'), label);
          }
          assert.ok(label.split(/\s+/).length <= 4 && !label.endsWith('…'));
        }
        assert.equal(await item(name).locator('.slashed').count(), Number(Boolean(screen.paused || screen.state === 'paused')));
        if (name === 'Window controls') {
          await item(name).click();
          assert.deepEqual(await page.evaluate(() => sent.splice(0).filter(m => ['screen', 'screen-pause'].includes(m.type))), [{ type: 'screen' }]);
          await page.locator('#more-btn').click();
        }
      }
      await page.evaluate(() => emit({ type: 'state', state: { screen: { available: true, state: 'no_screen' } } }));
      assert.equal(await page.locator('#more .ico-win, #more .ico-disp').count(), 0);
      await page.locator('#more-btn').click();
    }
  });
}

for (const [theme, platform] of [['light', 'MacIntel'], ['dark', 'Win32']]) {
  test('the small transcript stays readable, resizable and detachable on ' + platform, async t => {
    const page = await fixture(t, theme, 1.5, platform);
    await page.setViewportSize({ width: 752, height: 500 });
    if (platform === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await show(page, 'recording', { captions: true, transcript: true, txHeight: 175, running: true, askUntil: 0 });
    await page.evaluate(() => {
      emit({ type: 'caption', caption: { uid: 1, src: 'me', text: 'When can we share the notes?', final: true, at: 4000 } });
      emit({ type: 'caption', caption: { uid: 2, src: 'them', text: 'I can send them this afternoon.', final: true, at: 6000 } });
      chooseCompact(true);
    });
    await page.waitForFunction(() => compactActive() && !changing && txOn && txBox.textContent.includes('this afternoon'));
    for (const h of ['center', 'left', 'right']) {
      await page.evaluate(h => applyLayout({ h, dock: h, v: 'above', barSide: 24, workLeft: 0, workRight: innerWidth }), h);
      await page.waitForFunction(() => txBox.offsetWidth === 360);
      const tx = await clientBox(page, '#tx');
      const bar = await clientBox(page, '#bar');
      const align = h === 'center' ? .5 : h === 'left' ? 0 : 1;
      assert.ok(Math.abs(tx.x + tx.width * align - bar.x - bar.width * align) * 1.5 <= .5);
      await shot(page, theme + '-small-transcript-' + h);
    }
    assert.equal(await page.evaluate(() => txBox.offsetHeight), 175);
    const [x, y] = await center(page, '#tx-grip');
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 35);
    await page.mouse.up();
    assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'tx-height').map(m => m.height)), [210]);
    await page.locator('#tx-pop').click();
    assert.equal(await page.evaluate(() => sent.filter(m => m.type === 'tx-pop').length), 1);
    assert.ok(await page.evaluate(() => compactActive()));
  });
}

for (const platform of ['MacIntel', 'Win32']) {
  test('right-clicking the small transcript holds a peek without changing Minimise on ' + platform, async t => {
    const page = await fixture(t, 'light', platform === 'Win32' ? 1.5 : 1, platform);
    await page.setViewportSize({ width: 752, height: 600 });
    if (platform === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await show(page, 'recording', { minimised: true, captions: true, transcript: true, txHeight: 175 });
    await page.evaluate(() => { chooseCompact(true); sent.length = 0; });
    await page.clock.install();
    const actions = () => page.evaluate(() => sent.filter(m => ['menu', 'minimise', 'expanded'].includes(m.type)));
    for (const leaveFirst of [false, true]) {
      await page.locator('#tx').click({ button: 'right' });
      assert.deepEqual(await actions(), [{ type: 'menu' }]);
      await page.evaluate(() => emit({ type: 'native-menu', open: true }));
      if (leaveFirst) await page.mouse.move(1, 1);
      await page.clock.runFor(1500);
      assert.ok(await page.evaluate(() => sizeMode === 'peek' && state.minimised && txOn));
      await page.evaluate(() => emit({ type: 'native-menu', open: false }));
      if (!leaveFirst) {
        await page.clock.runFor(1500);
        assert.equal(await page.evaluate(() => sizeMode), 'peek');
        await page.mouse.move(1, 1);
      }
      await page.clock.runFor(1100);
      assert.equal(await page.evaluate(() => sizeMode), 'peek');
      await page.clock.runFor(200);
      assert.ok(await page.evaluate(() => compactActive() && state.minimised && txOn));
      assert.deepEqual(await actions(), [{ type: 'menu' }]);
      await page.evaluate(() => { sent.length = 0; });
    }
    // The pill itself still requests the full controls before opening its menu.
    await page.locator('#stop').click({ button: 'right' });
    assert.deepEqual(await actions(), [{ type: 'minimise', on: false }, { type: 'menu' }]);
    assert.equal(await page.evaluate(() => sizeMode), 'full');
  });
}

for (const platform of ['MacIntel', 'Win32']) {
  test('native dismissal samples the cursor without a renderer move on ' + platform, async t => {
    const page = await fixture(t, 'light', platform === 'Win32' ? 1.5 : 1, platform);
    await page.setViewportSize({ width: 752, height: 600 });
    if (platform === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await show(page, 'recording', { minimised: true, captions: true, transcript: true, txHeight: 175 });
    await page.evaluate(() => chooseCompact(true));
    await page.clock.install();
    const source = await readFile(new URL('../recorder/main.js', import.meta.url), 'utf8');
    const messages = [];
    let close, cursor;
    const widget = { isDestroyed: () => false, getContentBounds: () => ({ x: -840, y: 120 }) };
    const popup = runInNewContext(source.match(/^function popupWidgetMenu\([^]*?^}/m)[0] + '\npopupWidgetMenu', {
      widget, screen: { getCursorScreenPoint: () => cursor }, sendWidget: msg => messages.push(msg),
    });
    for (const target of ['outside', 'tx', 'stop']) {
      await page.locator('#tx').click({ button: 'right' });
      popup({ popup(opts) { close = opts.callback; } });
      await page.evaluate(msg => emit(msg), messages.shift());
      if (target !== 'outside') await page.evaluate(() => document.dispatchEvent(new MouseEvent('mouseleave')));
      await page.clock.runFor(1500);
      assert.equal(await page.evaluate(() => sizeMode), 'peek');
      const [x, y] = target === 'outside' ? [2, 2] : await center(page, '#' + target);
      cursor = { x: x - 840, y: y + 120 };
      close();
      await page.evaluate(msg => emit(msg), messages.shift());
      if (target !== 'outside') {
        await page.clock.runFor(1500);
        assert.equal(await page.evaluate(() => sizeMode), 'peek');
        await page.mouse.move(2, 2);
      }
      await page.clock.runFor(1150);
      assert.equal(await page.evaluate(() => sizeMode), 'peek');
      await page.clock.runFor(100);
      assert.ok(await page.evaluate(() => compactActive() && state.minimised));
    }
  });
}

for (const platform of ['MacIntel', 'Win32']) {
  test('a quick native dismissal counts leave time during the opening reveal on ' + platform, async t => {
    const page = await fixture(t, 'light', 1.5, platform);
    await page.setViewportSize({ width: 752, height: 600 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    if (platform === 'Win32') await page.evaluate(() => emit({ type: 'shape' }));
    await show(page, 'recording', { minimised: true, captions: true, transcript: true, txHeight: 175 });
    await page.evaluate(() => chooseCompact(true));
    await page.waitForFunction(() => compactActive() && !changing);
    for (const outside of [true, false]) {
      await page.locator('#tx').click({ button: 'right' });
      await page.evaluate(() => emit({ type: 'native-menu', open: true }));
      await page.waitForTimeout(100);
      const [clientX, clientY] = outside ? [1, 1] : await center(page, '#tx');
      const opening = await page.evaluate(cursor => {
        window.times = { start: performance.now() };
        const observer = new MutationObserver(() => {
          if (compactActive()) {
            times.fold = performance.now();
            observer.disconnect();
          }
        });
        observer.observe(bar, { attributes: true, attributeFilter: ['data-size'] });
        emit({ type: 'native-menu', open: false, cursor });
        return changing && sizeMode === 'peek';
      }, { clientX, clientY });
      assert.ok(opening);
      if (!outside) {
        await page.waitForTimeout(100);
        await page.evaluate(() => document.addEventListener('mousemove', () => { times.start = performance.now(); }, { once: true }));
        await page.mouse.move(1, 1);
      }
      await page.waitForFunction(() => compactActive() && !changing);
      const delay = await page.evaluate(() => times.fold - times.start);
      assert.ok(delay >= 1190 && delay < 1350, 'leave delay ' + delay);
    }
  });
}

for (const platform of ['MacIntel', 'Win32', 'Linux x86_64']) for (const from of ['small', 'existing hover peek']) {
  test(`a transcript menu peek ends 7 DIP outside the transcript on ${platform} from ${from}`, async t => {
    const page = await fixture(t, 'light', platform === 'Win32' ? 1.5 : 1, platform);
    await page.setViewportSize({ width: 752, height: 600 });
    if (platform !== 'MacIntel') await page.evaluate(() => emit({ type: 'shape' }));
    await show(page, 'recording', { minimised: true, captions: true, transcript: true, txHeight: 175 });
    await page.clock.install();
    await page.evaluate(() => chooseCompact(true));
    if (from === 'existing hover peek') {
      await page.mouse.move(...await center(page, '#stop'));
      await page.clock.runFor(1500);
      assert.equal(await page.evaluate(() => sizeMode), 'peek');
    }
    await page.locator('#tx').click({ button: 'right' });
    const tx = await clientBox(page, '#tx');
    const y = tx.y + tx.height / 2;
    await page.evaluate(cursor => {
      emit({ type: 'native-menu', generation: 1, open: true });
      emit({ type: 'native-menu', generation: 1, open: false, cursor });
    }, { clientX: tx.x + tx.width / 2, clientY: y });
    await page.clock.runFor(1300);
    assert.equal(await page.evaluate(() => sizeMode), 'peek');
    await page.mouse.move(tx.x - 7, y);
    assert.equal(await page.evaluate(() => overRecordingControls()), false);
    await page.clock.runFor(1100);
    assert.equal(await page.evaluate(() => sizeMode), 'peek');
    await page.clock.runFor(200);
    assert.ok(await page.evaluate(() => compactActive() && state.minimised));

    // A later ordinary pill hover still gets the usual margin.
    await page.mouse.move(...await center(page, '#stop'));
    await page.clock.runFor(1500);
    assert.equal(await page.evaluate(() => sizeMode), 'peek');
    await page.mouse.move(tx.x - 7, y);
    await page.clock.runFor(1300);
    assert.equal(await page.evaluate(() => sizeMode), 'peek');
  });
}

test('only the current native popup releases the transcript peek', async t => {
  const page = await fixture(t, 'light', 1, 'MacIntel');
  await page.setViewportSize({ width: 752, height: 600 });
  await show(page, 'recording', { minimised: true, captions: true, transcript: true });
  await page.evaluate(() => chooseCompact(true));
  await page.clock.install();
  await page.locator('#tx').click({ button: 'right' });
  const source = await readFile(new URL('../recorder/main.js', import.meta.url), 'utf8');
  const messages = [], events = [], callbacks = [];
  const widget = { isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0 }) };
  const popup = runInNewContext(source.match(/^function popupWidgetMenu\([^]*?^}/m)[0] + '\npopupWidgetMenu', {
    widget, screen: { getCursorScreenPoint: () => ({ x: 1, y: 1 }) }, sendWidget: msg => messages.push(msg),
  });
  for (const id of [1, 2]) {
    popup({
      popup(opts) { events.push('open ' + id); callbacks.push(opts.callback); },
      closePopup(win) { assert.equal(win, widget); events.push('close ' + id); },
    });
  }
  assert.deepEqual(events, ['open 1', 'close 1', 'open 2']);
  const [first, second] = messages.splice(0);
  assert.notEqual(first.generation, second.generation);
  await page.evaluate(([a, b]) => {
    emit(a);
    emit(b);
    emit({ ...a, open: false, cursor: { clientX: 1, clientY: 1 } });
  }, [first, second]);
  callbacks[0]();
  assert.equal(messages.length, 0);
  await page.clock.runFor(1400);
  assert.ok(await page.evaluate(() => nativeMenuOpen && sizeMode === 'peek'));
  callbacks[1]();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].generation, second.generation);
  await page.evaluate(msg => emit(msg), messages[0]);
  await page.clock.runFor(1300);
  assert.ok(await page.evaluate(() => !nativeMenuOpen && compactActive()));
});

test('icon catalogue includes all setup, app-window, pop-out, settings-tab, bar, banner and menu glyphs in Regular and Bold', async t => {
  const page = await fixture(t, 'light', 1, 'MacIntel');
  const names = [
    'x', 'microphone', 'lightbulb', 'monitor', 'appWindow', 'speaker', 'play',
    'arrowClockwise', 'arrowDown', 'arrowSquareIn', 'arrowSquareOut', 'arrowUp', 'bell',
    'calendarBlank', 'caretDown', 'caretLeft', 'caretUp', 'chatCircle', 'clock', 'copy',
    'creditCard', 'dotsThree', 'folderSimple', 'gearSix', 'info', 'link', 'listBullets',
    'magnifyingGlass', 'pencilSimple', 'playCircle', 'power', 'pushPin', 'record',
    'sparkle', 'speakerSimpleHigh', 'textAlignLeft', 'toggleRight', 'transcript',
    'user', 'userCircle', 'users', 'videoCamera', 'waveform',
  ];
  const session = await page.context().newCDPSession(page);
  for (const dpr of [1, 1.25, 1.49, 1.5, 2]) {
    await session.send('Emulation.setDeviceMetricsOverride', { ...page.viewportSize(), deviceScaleFactor: dpr, mobile: false });
    await page.waitForFunction(expected => Math.abs(devicePixelRatio - expected) < 1e-6, dpr);
    const result = await page.evaluate(list => list.map(name => {
      const def = icon(name);
      const reg = icon(name, 'regular');
      const bold = icon(name, 'bold');
      const auto = icon(name, 'auto');
      const read = svg => ({
        box: svg.getAttribute('viewBox'),
        count: svg.children.length,
        d: svg.firstElementChild.getAttribute('d'),
        fill: svg.firstElementChild.getAttribute('fill'),
        stroke: svg.firstElementChild.getAttribute('stroke'),
      });
      return {
        name,
        def: read(def),
        reg: read(reg),
        bold: read(bold),
        auto: { ...read(auto), displayIcon: auto.dataset.displayIcon, displayWeight: auto.dataset.displayWeight },
      };
    }), names);
    const expectedWeight = dpr < 1.5 ? 'bold' : 'regular';
    for (const entry of result) {
      assert.equal(entry.reg.box, '0 0 256 256', entry.name);
      assert.equal(entry.reg.count, 1, entry.name);
      assert.equal(entry.reg.fill, 'currentColor', entry.name);
      assert.equal(entry.reg.stroke, 'none', entry.name);
      assert.match(entry.reg.d, /^M/, entry.name);
      assert.equal(entry.def.d, entry.reg.d, entry.name);
      assert.notEqual(entry.bold.d, entry.reg.d, entry.name);
      assert.equal(entry.auto.displayIcon, entry.name);
      assert.equal(entry.auto.displayWeight, expectedWeight);
      assert.equal(entry.auto.d, entry[expectedWeight === 'bold' ? 'bold' : 'reg'].d, entry.name);
    }
  }
  await session.detach();
  const transcriptBoxes = await page.evaluate(() => ['regular', 'bold'].map(weight => {
    const svg = icon('transcript', weight);
    document.body.append(svg);
    const b = svg.firstElementChild.getBBox();
    svg.remove();
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  }));
  assert.deepEqual(transcriptBoxes, [
    { x: 64, y: 48, width: 128, height: 160 },
    { x: 61, y: 48, width: 134, height: 160 },
  ]);
});

test('setup and welcome icons follow display scale in place and stay snapped to device pixels', async t => {
  const page = await fixture(t, 'light', 1, 'MacIntel');
  await page.setViewportSize({ width: 752, height: 430 });
  const session = await page.context().newCDPSession(page);
  const cards = [
    {
      pill: {
        kind: 'setup', step: 'welcome', tag: 'Welcome to Call.md',
        text: 'Notes for every call, without taking them',
        features: [
          { icon: 'record', text: 'Record calls' },
          { icon: 'transcript', text: 'Read the transcript' },
          { icon: 'assistant', text: 'Ask about a call' },
        ],
      },
      selector: '.su-feat svg',
      names: ['record', 'transcript', 'sparkle'],
      size: [16, 16],
    },
    {
      pill: {
        kind: 'setup', step: 1, tag: 'Permissions', text: 'Allow recording',
        rows: [
          { id: 'mic', title: 'Microphone', done: true },
          { id: 'screen', title: 'Screen & System Audio Recording' },
        ],
      },
      selector: '.su-ic svg',
      names: ['microphone', 'monitor'],
      size: [14, 14],
    },
  ];

  for (const card of cards) {
    await session.send('Emulation.setDeviceMetricsOverride', { ...page.viewportSize(), deviceScaleFactor: 1, mobile: false });
    await page.waitForFunction(() => Math.abs(devicePixelRatio - 1) < 1e-6);
    await show(page, 'idle', { blocked: false });
    await page.evaluate(pill => emit({ type: 'pill', pill }), card.pill);
    await page.locator('#panel.show ' + card.selector).first().waitFor();

    const read = () => page.evaluate(sel => {
      const cardRect = setupBox.getBoundingClientRect();
      return {
        card: [cardRect.width, cardRect.height],
        icons: [...document.querySelectorAll(sel)].map(svg => {
          const r = svg.getBoundingClientRect();
          const p = svg.parentElement.getBoundingClientRect();
          return {
            name: svg.dataset.displayIcon,
            weight: svg.dataset.displayWeight,
            d: svg.firstElementChild.getAttribute('d'),
            box: svg.getAttribute('viewBox'),
            hidden: svg.getAttribute('aria-hidden'),
            focusable: svg.getAttribute('focusable'),
            size: [svg.clientWidth, svg.clientHeight],
            parentSize: [Math.round(p.width), Math.round(p.height)],
            edges: [r.left, r.top, r.right, r.bottom].map(n => n * devicePixelRatio),
          };
        }),
      };
    }, card.selector);

    const baseline = await read();
    assert.deepEqual(baseline.icons.map(i => i.name), card.names);
    for (const dpr of [1.5, 2, 1.25, 1.49, 1]) {
      await session.send('Emulation.setDeviceMetricsOverride', { ...page.viewportSize(), deviceScaleFactor: dpr, mobile: false });
      const expected = dpr < 1.5 ? 'bold' : 'regular';
      await page.waitForFunction(({ sel, dpr, expected }) => {
        const svgs = [...document.querySelectorAll(sel)];
        return Math.abs(devicePixelRatio - dpr) < 1e-6 && svgs.length > 0 && svgs.every(svg =>
          svg.firstElementChild.getAttribute('d') === icon(svg.dataset.displayIcon, expected).firstElementChild.getAttribute('d'));
      }, { sel: card.selector, dpr, expected });
      await page.waitForFunction(sel => [...document.querySelectorAll(sel)].every(svg => {
        const r = svg.getBoundingClientRect();
        return [r.left, r.top].every(n => Math.abs(n * devicePixelRatio - Math.round(n * devicePixelRatio)) < .03);
      }), card.selector);
      const current = await read();
      assert.deepEqual(current.card, baseline.card, `card size changed at ${dpr}x`);
      for (const [i, glyph] of current.icons.entries()) {
        assert.equal(glyph.name, card.names[i]);
        assert.equal(glyph.weight, expected);
        assert.equal(glyph.box, '0 0 256 256');
        assert.equal(glyph.hidden, 'true');
        assert.equal(glyph.focusable, 'false');
        assert.deepEqual(glyph.size, card.size);
        assert.deepEqual(glyph.parentSize, baseline.icons[i].parentSize);
        if (dpr === 1 || dpr === 1.5 || dpr === 2) {
          assert.ok(glyph.edges.every(n => Math.abs(n - Math.round(n)) < .03), JSON.stringify({ dpr, glyph }));
        }
      }
    }
  }
  await session.detach();
  const transcriptBoxes = await page.evaluate(() => ['regular', 'bold'].map(weight => {
    const svg = icon('transcript', weight);
    document.body.append(svg);
    const b = svg.firstElementChild.getBBox();
    svg.remove();
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  }));
  assert.deepEqual(transcriptBoxes, [
    { x: 64, y: 48, width: 128, height: 160 },
    { x: 61, y: 48, width: 134, height: 160 },
  ]);
});

test('setup icons settle to stationary device-pixel offsets after card morphs and menu pop-back with motion enabled', async t => {
  const welcome = {
    kind: 'setup', step: 'welcome', tag: 'Welcome to Call.md',
    text: 'Notes for every call, without taking them',
    features: [
      { icon: 'record', text: 'Record calls' },
      { icon: 'transcript', text: 'Read the transcript' },
      { icon: 'assistant', text: 'Ask about a call' },
    ],
  };
  const permissions = {
    kind: 'setup', step: 1, tag: 'Permissions', text: 'Allow recording',
    rows: [
      { id: 'mic', title: 'Microphone', done: true },
      { id: 'screen', title: 'Screen & System Audio Recording' },
    ],
  };

  for (const dpr of [1, 1.5]) {
    const page = await fixture(t, 'light', dpr, 'MacIntel');
    await page.setViewportSize({ width: 752, height: 430 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), false);
    await show(page, 'idle', { blocked: false });

    const waitSettled = async (sel) => {
      await page.waitForFunction(s => {
        if (panel.hidden || !panel.classList.contains('show')) return false;
        if (['morphing', 'fresh', 'pop-back', 'pop-more'].some(c => panel.classList.contains(c))) return false;
        const busy = panel.getAnimations({ subtree: true }).some(a =>
          a.playState === 'running' &&
          !a.effect?.pseudoElement &&
          a.effect?.getTiming().iterations !== Infinity &&
          !a.effect?.target?.closest?.('.howto')
        );
        if (busy) return false;
        if (!s) return true;
        const svgs = [...document.querySelectorAll(s)];
        return svgs.length > 0 && svgs.every(svg => {
          const r = svg.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
      }, sel);
      if (!sel) return null;
      return page.evaluate(s => [...document.querySelectorAll(s)].map(svg => {
        const r = svg.getBoundingClientRect();
        return {
          snapX: svg.style.getPropertyValue('--snap-x'),
          snapY: svg.style.getPropertyValue('--snap-y'),
          edges: [r.left, r.top, r.right, r.bottom].map(n => n * devicePixelRatio),
        };
      }), sel);
    };
    const assertSnapped = (icons, label) => {
      for (const icon of icons) {
        const check = dpr === 1 ? icon.edges : icon.edges.slice(0, 2);
        assert.ok(check.every(n => Math.abs(n - Math.round(n)) < .03), `${label}: ${JSON.stringify({ dpr, icon })}`);
      }
    };
    const assertSameOffsets = (actual, baseline, label) => {
      assert.equal(actual.length, baseline.length, label);
      assert.deepEqual(
        actual.map(i => [i.snapX, i.snapY]),
        baseline.map(i => [i.snapX, i.snapY]),
        label,
      );
      assertSnapped(actual, label);
    };
    const closePanel = async () => {
      await page.evaluate(() => {
        emit({ type: 'pill', pill: null });
        emit({ type: 'flash-clear', slot: 'test' });
      });
      await page.waitForFunction(() => panel.hidden);
    };

    // Stationary baselines opened directly from closed.
    await page.evaluate(pill => emit({ type: 'pill', pill }), welcome);
    const welcomeBase = await waitSettled('.su-feat svg');
    assertSnapped(welcomeBase, 'welcome baseline');
    await closePanel();

    await page.evaluate(pill => emit({ type: 'pill', pill }), permissions);
    const permissionsBase = await waitSettled('.su-ic svg');
    assertSnapped(permissionsBase, 'permissions baseline');
    await closePanel();

    // Flow 1a: morph Welcome -> Permissions.
    await page.evaluate(pill => emit({ type: 'pill', pill }), welcome);
    await waitSettled('.su-feat svg');
    await page.evaluate(pill => emit({ type: 'pill', pill }), permissions);
    await page.waitForFunction(() => panel.classList.contains('morphing'));
    assertSameOffsets(await waitSettled('.su-ic svg'), permissionsBase, `welcome -> permissions (${dpr}x)`);

    // Flow 1b: morph toast -> Welcome.
    await closePanel();
    await page.evaluate(() => emit({ type: 'flash', flash: { kind: 'confirm', slot: 'test', text: 'Saved', duration: 4000 } }));
    await waitSettled(null);
    await page.evaluate(pill => emit({ type: 'pill', pill }), welcome);
    await page.waitForFunction(() => panel.classList.contains('morphing'));
    assertSameOffsets(await waitSettled('.su-feat svg'), welcomeBase, `toast -> welcome (${dpr}x)`);

    // Flow 2: .more-open -> setup card via pop-back (Welcome and Permissions).
    await page.locator('#more-btn').click();
    await waitSettled(null);
    await page.locator('#more-btn').click();
    await page.waitForFunction(() => panel.classList.contains('pop-back'));
    assertSameOffsets(await waitSettled('.su-feat svg'), welcomeBase, `more pop-back -> welcome (${dpr}x)`);
    await closePanel();

    await page.evaluate(pill => emit({ type: 'pill', pill }), permissions);
    await waitSettled('.su-ic svg');
    await page.locator('#more-btn').click();
    await waitSettled(null);
    await page.locator('#more-btn').click();
    await page.waitForFunction(() => panel.classList.contains('pop-back'));
    assertSameOffsets(await waitSettled('.su-ic svg'), permissionsBase, `more pop-back -> permissions (${dpr}x)`);
    await closePanel();

    // Flow 3: Permissions reopen card with "Show me" infinite .howto animations still allows icon snapping.
    await page.evaluate(pill => emit({ type: 'pill', pill }), { ...permissions, howto: true, text: 'Allow Screen Recording' });
    await waitSettled('.su-ic svg');
    await page.locator('.su-link').click();
    await page.waitForFunction(() =>
      !panel.classList.contains('morphing') &&
      document.querySelector('.howto-sw.turn')?.getAnimations().some(a => a.playState === 'running' && a.effect?.getTiming().iterations === Infinity)
    );
    const howtoIcons = await waitSettled('.su-ic svg');
    assertSnapped(howtoIcons, `permissions show-me (${dpr}x)`);
  }
});

test('bar extras, banners, alerts and menu icons use Phosphor with 150% weight switch and pixel snapping', async t => {
  const cases = [
    ['light', [1, 1.25, 1.49, 1.5, 1.75, 2]],
    ['dark', [1, 1.5, 2]],
  ];
  const waitPanelSettled = async (page, selector) => {
    await page.waitForFunction(sel => {
      if (panel.hidden || !panel.classList.contains('show')) return false;
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches &&
          (panel.classList.contains('morphing') || panel.classList.contains('fresh') ||
           panel.classList.contains('pop-more') || panel.classList.contains('pop-back'))) return false;
      const busy = panel.getAnimations({ subtree: true }).some(a =>
        a.playState === 'running' && !a.effect?.pseudoElement &&
        a.effect?.getTiming().iterations !== Infinity && !a.effect?.target?.closest?.('.howto')
      );
      if (busy) return false;
      const els = [...document.querySelectorAll(sel)];
      return els.length > 0 && els.every(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
      });
    }, selector);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  };
  const readDisplayIcons = (page, selector) => page.locator(selector).evaluateAll(els => els.map(el => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    const dpr = window.devicePixelRatio;
    const errX = Math.abs(r.left * dpr - Math.round(r.left * dpr));
    const errY = Math.abs(r.top * dpr - Math.round(r.top * dpr));
    const name = el.dataset.displayIcon;
    const reg = name ? icon(name, 'regular').querySelector('path')?.getAttribute('d') : null;
    const bold = name ? icon(name, 'bold').querySelector('path')?.getAttribute('d') : null;
    return {
      name,
      displayWeight: el.dataset.displayWeight,
      viewBox: el.getAttribute('viewBox'),
      width: st.width,
      height: st.height,
      color: st.color,
      d: el.querySelector('path')?.getAttribute('d'),
      reg,
      bold,
      errX,
      errY,
      snapX: st.getPropertyValue('--snap-x').trim(),
      snapY: st.getPropertyValue('--snap-y').trim(),
    };
  }));
  const assertIcons = (rows, expectedName, expectedSize, expectedWeight, label) => {
    assert.ok(rows.length > 0, `${label}: expected icons`);
    for (const row of rows) {
      assert.equal(row.name, expectedName, `${label}: name`);
      assert.equal(row.displayWeight, expectedWeight, `${label}: weight`);
      assert.equal(row.viewBox, '0 0 256 256', `${label}: viewBox`);
      assert.deepEqual([row.width, row.height], [expectedSize, expectedSize], `${label}: size`);
      assert.notEqual(row.reg, row.bold, `${label}: regular/bold distinct`);
      assert.equal(row.d, expectedWeight === 'bold' ? row.bold : row.reg, `${label}: path matches ${expectedWeight}`);
      assert.ok(row.errX < 0.03 && row.errY < 0.03, `${label}: dev-px snap err (${row.errX}, ${row.errY})`);
    }
  };

  for (const [theme, dprs] of cases) for (const dpr of dprs) {
    const page = await fixture(t, theme, dpr, 'Win32');
    await page.setViewportSize({ width: 752, height: 640 });
    const expectedWeight = dpr < 1.5 ? 'bold' : 'regular';

    // 1. Recording bar extras (#speaker, #people-btn) + inline transcript (#tx-pop).
    await show(page, 'recording', {
      muted: { them: true },
      names: true,
      people: [{ key: 'a', label: 'Speaker 1', sec: 12 }],
      captions: true,
      transcript: true,
      running: true,
      screen: { available: true, canPick: true, display: null, app: null, state: 'off' },
    });
    await page.waitForFunction(() => txBox.classList.contains('show') && !txBox.hidden && !speakerBtn.hidden && !peopleBtn.hidden);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

    const barExtras = await page.evaluate(() => {
      const spSvg = document.querySelector('#speaker svg');
      const spAfter = getComputedStyle(document.querySelector('#speaker'), '::after');
      const ppSvg = document.querySelector('#people-btn svg');
      const txPopSvg = document.querySelector('#tx-pop svg');
      const txR = txPopSvg.getBoundingClientRect();
      const dpr = window.devicePixelRatio;
      const read = el => ({
        name: el.dataset.barIcon || el.dataset.displayIcon,
        weight: el.dataset.displayWeight || null,
        viewBox: el.getAttribute('viewBox'),
        w: getComputedStyle(el).width,
        h: getComputedStyle(el).height,
        d: el.querySelector('path')?.getAttribute('d'),
      });
      return {
        speaker: read(spSvg),
        speakerMask: getComputedStyle(spSvg).maskImage || getComputedStyle(spSvg).webkitMaskImage,
        speakerSlashW: spAfter.width,
        people: read(ppSvg),
        txPop: {
          ...read(txPopSvg),
          errX: Math.abs(txR.left * dpr - Math.round(txR.left * dpr)),
          errY: Math.abs(txR.top * dpr - Math.round(txR.top * dpr)),
        },
        ref: {
          spkExpected: icon('speakerSimpleHigh', dpr < 1.5 ? 'bold' : 'regular').querySelector('path').getAttribute('d'),
          pplExpected: icon('users', dpr < 1.5 ? 'bold' : 'regular').querySelector('path').getAttribute('d'),
          txReg: icon('arrowSquareOut', 'regular').querySelector('path').getAttribute('d'),
          txBold: icon('arrowSquareOut', 'bold').querySelector('path').getAttribute('d'),
        },
      };
    });
    assert.equal(barExtras.speaker.name, 'speakerSimpleHigh');
    assert.deepEqual([barExtras.speaker.viewBox, barExtras.speaker.w, barExtras.speaker.h], ['0 0 256 256', '18px', '18px']);
    assert.equal(barExtras.speaker.d, barExtras.ref.spkExpected);
    assert.equal(barExtras.speakerSlashW, '22px');
    assert.notEqual(barExtras.speakerMask, 'none');
    assert.equal(barExtras.people.name, 'users');
    assert.deepEqual([barExtras.people.viewBox, barExtras.people.w, barExtras.people.h], ['0 0 256 256', '18px', '18px']);
    assert.equal(barExtras.people.d, barExtras.ref.pplExpected);
    assert.equal(barExtras.txPop.name, 'arrowSquareOut');
    assert.equal(barExtras.txPop.weight, expectedWeight);
    assert.deepEqual([barExtras.txPop.viewBox, barExtras.txPop.w, barExtras.txPop.h], ['0 0 256 256', '13px', '13px']);
    assert.notEqual(barExtras.ref.txReg, barExtras.ref.txBold);
    assert.equal(barExtras.txPop.d, expectedWeight === 'bold' ? barExtras.ref.txBold : barExtras.ref.txReg);
    assert.ok(barExtras.txPop.errX < 0.03 && barExtras.txPop.errY < 0.03, `txPop err (${barExtras.txPop.errX}, ${barExtras.txPop.errY})`);

    // 2. Narrow-bar Options menu: People item stays Regular users + .mscr .chev uses caretDown with 150% switch + snap.
    await page.evaluate(() => emit({ type: 'layout', layout: { h: 'center', v: 'above', dock: 'center', barSide: 24, workLeft: 0, workRight: 330 } }));
    await page.waitForFunction(() => bar.hasAttribute('data-menu-people'));
    await page.locator('#more-btn').click();
    await waitPanelSettled(page, '#more .mscr .chev');
    const menuInfo = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#more .mi')];
      const peopleRow = rows.find(r => r.textContent.includes('People'));
      const peopleSvg = peopleRow?.querySelector('svg');
      return {
        peopleD: peopleSvg?.querySelector('path')?.getAttribute('d') || null,
        peopleReg: icon('users', 'regular').querySelector('path').getAttribute('d'),
      };
    });
    assert.equal(menuInfo.peopleD, menuInfo.peopleReg, `${theme} ${dpr}x: narrow People menu icon stays Regular`);
    assertIcons(await readDisplayIcons(page, '#more .mscr .chev'), 'caretDown', '10px', expectedWeight, `mscr chev (${theme} ${dpr}x)`);
    await page.evaluate(() => closeMore());
    await page.evaluate(() => emit({ type: 'layout', layout: { h: 'center', v: 'above', dock: 'center', barSide: 24, workLeft: 0, workRight: 752 } }));
    await page.waitForFunction(() => !bar.hasAttribute('data-menu-people'));

    // 3. People panel (.pp-pen pencilSimple).
    await page.locator('#people-btn').click();
    await waitPanelSettled(page, '#more .pp-pen svg');
    assertIcons(await readDisplayIcons(page, '#more .pp-pen svg'), 'pencilSimple', '13px', expectedWeight, `people pen (${theme} ${dpr}x)`);
    await page.evaluate(() => closeMore());

    // 4. Coach tip card (.coach-icon lightbulb + #msg-close x).
    await page.evaluate(() => emit({ type: 'pill', pill: { kind: 'nudge', tag: 'Coach', text: 'Ask about Q4 targets', closable: true } }));
    await waitPanelSettled(page, '.coach-icon');
    assertIcons(await readDisplayIcons(page, '.coach-icon'), 'lightbulb', '18px', expectedWeight, `coach icon (${theme} ${dpr}x)`);
    assertIcons(await readDisplayIcons(page, '#msg-close svg'), 'x', '9px', expectedWeight, `coach close (${theme} ${dpr}x)`);

    // 5. Alert toast (.alert-icon bell in amber).
    await page.evaluate(() => emit({ type: 'pill', pill: null }));
    await page.evaluate(() => emit({ type: 'flash', flash: { kind: 'alert', slot: 'alert-test', tag: 'Alert', text: 'Low disk space', closable: true, ms: 5000 } }));
    await waitPanelSettled(page, '.alert-icon');
    const alertBell = await readDisplayIcons(page, '.alert-icon');
    assertIcons(alertBell, 'bell', '18px', expectedWeight, `alert toast (${theme} ${dpr}x)`);
    const { expectedAmber, neutralRgb } = await page.evaluate(() => {
      const a = document.createElement('span');
      a.style.color = 'var(--amber)';
      const n = document.createElement('span');
      n.style.color = 'rgb(var(--fg) / 0.7)';
      document.body.append(a, n);
      const res = { expectedAmber: getComputedStyle(a).color, neutralRgb: getComputedStyle(n).color };
      a.remove();
      n.remove();
      return res;
    });
    assert.equal(alertBell[0].color, expectedAmber, `${theme} ${dpr}x: alert bell uses --amber`);
    assert.notEqual(alertBell[0].color, neutralRgb, `${theme} ${dpr}x: alert bell differs from neutral rgb(var(--fg) / 0.7)`);
    await page.evaluate(() => emit({ type: 'flash-clear', slot: 'alert-test' }));

    // 6. All 12 Phosphor banner tiles, including the during tile's sparkle + hovered banner #msg-close.
    const bannerCases = [
      [{ kind: 'tip', tag: 'Tip', text: 'Review anytime', closable: true }, 'info'],
      [{ kind: 'saved', tag: 'Saved', text: 'Saved to Call.md', closable: true }, 'playCircle'],
      [{ kind: 'permission', permission: 'screen', actions: [{ id: 'restart', label: 'Reopen', primary: true }], closable: true }, 'toggleRight'],
      [{ kind: 'permission', permission: 'microphone', text: 'Allow mic access' }, 'microphone'],
      [{ kind: 'permission', permission: 'screen', text: 'Allow screen access' }, 'monitor'],
      [{ kind: 'limit', text: 'Limit reached' }, 'clock'],
      [{ kind: 'signin', text: 'Sign in with VideoDB' }, 'user'],
      [{ kind: 'credits', text: 'Add credits to continue' }, 'creditCard'],
      [{ kind: 'reminder', text: 'Planning sync in 5 minutes' }, 'calendarBlank'],
      [{ kind: 'quit', tag: 'Stop recording and quit?' }, 'power'],
      [{ kind: 'window-hint', text: 'Choose a window' }, 'appWindow'],
      [{ kind: 'during', tag: 'Claude is following this call' }, 'sparkle'],
    ];
    for (const [pill, expectedIcon] of bannerCases) {
      await page.evaluate(p => emit({ type: 'pill', pill: p }), pill);
      await waitPanelSettled(page, '#msg-tile svg');
      assertIcons(await readDisplayIcons(page, '#msg-tile svg'), expectedIcon, '16px', expectedWeight, `banner ${expectedIcon} (${theme} ${dpr}x)`);
      if (pill.closable) {
        const box = await clientBox(page, '#panel');
        await page.mouse.move(box.x + 12, box.y + 12);
        await waitPanelSettled(page, '#msg-close svg');
        assertIcons(await readDisplayIcons(page, '#msg-close svg'), 'x', '8px', expectedWeight, `banner close ${expectedIcon} (${theme} ${dpr}x)`);
        await page.mouse.move(1, 1);
      }
    }

    // 7. Setup .su-info + .su-head .close and Picker #pick-close.
    await page.evaluate(() => emit({ type: 'pill', pill: { kind: 'setup', step: 0, text: 'Connect your account', info: 'Requires VideoDB', closable: true } }));
    await waitPanelSettled(page, '.su-info svg');
    assertIcons(await readDisplayIcons(page, '.su-info svg'), 'info', '15px', expectedWeight, `setup info (${theme} ${dpr}x)`);
    assertIcons(await readDisplayIcons(page, '.su-head .close svg'), 'x', '9px', expectedWeight, `setup close (${theme} ${dpr}x)`);

    await page.evaluate(() => emit({ type: 'pill', pill: { kind: 'window', mode: 'next', pickerId: 'c1', displaysOnly: true, windows: [], tab: 'display', offLabel: 'Audio only' } }));
    await waitPanelSettled(page, '#pick-close svg');
    assertIcons(await readDisplayIcons(page, '#pick-close svg'), 'x', '9px', expectedWeight, `picker close (${theme} ${dpr}x)`);
  }
});

test('bar panel and transcript icons settle to stationary device-pixel offsets with motion enabled', async t => {
  const waitIconsSettled = async (page, selector) => {
    await page.waitForFunction(sel => {
      const barBusy = bar.hasAttribute('data-changing') || widthTransitions().some(a => a.playState === 'running');
      if (barBusy) return false;
      const txBusy = (!txBox.hidden && !txBox.classList.contains('show')) ||
        txBox.classList.contains('resizing') || txBox.getAnimations().some(a =>
          a.playState === 'running' && a instanceof CSSTransition && a.transitionProperty === 'transform'
        );
      if (txBusy) return false;
      if (!panel.hidden && (!panel.classList.contains('show') || panel.classList.contains('morphing') ||
          panel.classList.contains('fresh') || panel.classList.contains('pop-more') ||
          panel.classList.contains('pop-back'))) return false;
      const pBusy = panel.getAnimations({ subtree: true }).some(a =>
        a.playState === 'running' && !a.effect?.pseudoElement &&
        a.effect?.getTiming().iterations !== Infinity && !a.effect?.target?.closest?.('.howto')
      );
      if (pBusy) return false;
      const els = [...document.querySelectorAll(sel)];
      return els.length > 0 && els.every(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
      });
    }, selector);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    return page.locator(selector).evaluateAll(els => els.map(el => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      const dpr = window.devicePixelRatio;
      return {
        snapX: st.getPropertyValue('--snap-x').trim(),
        snapY: st.getPropertyValue('--snap-y').trim(),
        errX: Math.abs(r.left * dpr - Math.round(r.left * dpr)),
        errY: Math.abs(r.top * dpr - Math.round(r.top * dpr)),
      };
    }));
  };
  const assertSame = (actual, expected, label) => {
    assert.equal(actual.length, expected.length, `${label}: count`);
    for (let i = 0; i < actual.length; i++) {
      assert.ok(actual[i].errX < 0.03 && actual[i].errY < 0.03, `${label}[${i}]: dev-px err (${actual[i].errX}, ${actual[i].errY})`);
      assert.deepEqual([actual[i].snapX, actual[i].snapY], [expected[i].snapX, expected[i].snapY], `${label}[${i}]: snap offset`);
    }
  };

  for (const dpr of [1, 1.25, 1.5, 2]) {
    // Capture stationary baseline offsets with reduced motion in clean idle and recording pages.
    const refIdle = await fixture(t, 'light', dpr, 'Win32');
    await refIdle.setViewportSize({ width: 752, height: 640 });
    await show(refIdle, 'idle', { screen: null });
    await refIdle.evaluate(() => emit({ type: 'pill', pill: { kind: 'saved', tag: 'Saved', text: 'Saved to Call.md', closable: true } }));
    const savedTileRef = await waitIconsSettled(refIdle, '#msg-tile svg');
    const savedBoxRef = await clientBox(refIdle, '#panel');
    await refIdle.mouse.move(savedBoxRef.x + 12, savedBoxRef.y + 12);
    const savedCloseRef = await waitIconsSettled(refIdle, '#msg-close svg');
    await refIdle.mouse.move(1, 1);
    await refIdle.evaluate(() => emit({ type: 'pill', pill: { kind: 'signin', text: 'Sign in with VideoDB' } }));
    const signinTileRef = await waitIconsSettled(refIdle, '#msg-tile svg');

    const refRec = await fixture(t, 'light', dpr, 'Win32');
    await refRec.setViewportSize({ width: 752, height: 640 });
    await show(refRec, 'recording', { names: true, people: [{ key: 'a', label: 'Speaker 1', sec: 12 }], captions: true, transcript: true, running: true });
    const txRef = await waitIconsSettled(refRec, '#tx-pop svg');
    await refRec.locator('#people-btn').click();
    const peopleRef = await waitIconsSettled(refRec, '#more .pp-pen svg');
    await refRec.evaluate(() => closeMore());
    await refRec.evaluate(() => emit({ type: 'pill', pill: { kind: 'saved', tag: 'Saved', text: 'Saved to Call.md', closable: true } }));
    await waitIconsSettled(refRec, '#msg-tile svg');
    await refRec.locator('#people-btn').click();
    await show(refRec, 'recording', {
      names: true,
      people: [
        { key: 'a', label: 'Speaker 1', sec: 12 },
        { key: 'b', label: 'Speaker 2', sec: 8 },
        { key: 'c', label: 'Speaker 3', sec: 4 },
      ],
      captions: true,
      transcript: true,
      running: true,
    });
    const people3Ref = await waitIconsSettled(refRec, '#more .pp-pen svg');

    // Run live motion-enabled flows and verify offsets settle identically.
    const page = await fixture(t, 'light', dpr, 'Win32');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize({ width: 752, height: 640 });

    // Flow 1: Banner tile-in + hover #msg-close.
    await show(page, 'idle', { screen: null });
    await page.evaluate(() => emit({ type: 'pill', pill: { kind: 'saved', tag: 'Saved', text: 'Saved to Call.md', closable: true } }));
    assertSame(await waitIconsSettled(page, '#msg-tile svg'), savedTileRef, `banner tile-in (${dpr}x)`);
    const savedBox = await clientBox(page, '#panel');
    await page.mouse.move(savedBox.x + 12, savedBox.y + 12);
    assertSame(await waitIconsSettled(page, '#msg-close svg'), savedCloseRef, `banner close hover (${dpr}x)`);
    await page.mouse.move(1, 1);

    // Flow 2: Toast -> Banner morph.
    await page.evaluate(() => emit({ type: 'pill', pill: null }));
    await page.evaluate(() => emit({ type: 'flash', flash: { kind: 'confirm', slot: 'test', text: 'Saved', ms: 4000 } }));
    await page.locator('#panel.toast.show').waitFor();
    await page.evaluate(() => emit({ type: 'pill', pill: { kind: 'signin', text: 'Sign in with VideoDB' } }));
    assertSame(await waitIconsSettled(page, '#msg-tile svg'), signinTileRef, `toast -> banner (${dpr}x)`);
    await page.evaluate(() => {
      emit({ type: 'pill', pill: null });
      emit({ type: 'flash-clear', slot: 'test' });
    });
    await page.waitForFunction(() => panel.hidden);

    // Flow 3 + Flow 4: inline #tx reveal + People panel (.more-open / .pop-more).
    await show(page, 'recording', { names: true, people: [{ key: 'a', label: 'Speaker 1', sec: 12 }], captions: true, transcript: true, running: true });
    assertSame(await waitIconsSettled(page, '#tx-pop svg'), txRef, `inline tx reveal (${dpr}x)`);
    await page.locator('#people-btn').click();
    assertSame(await waitIconsSettled(page, '#more .pp-pen svg'), peopleRef, `people panel (${dpr}x)`);

    // Flow 5: resizeSmoothly inside pop-more keeps the pop class, finishes pop-in without jumping, skips snapping during pop, and resumes snapping afterwards.
    await page.evaluate(() => closeMore());
    await page.evaluate(() => emit({ type: 'pill', pill: { kind: 'saved', tag: 'Saved', text: 'Saved to Call.md', closable: true } }));
    await waitIconsSettled(page, '#msg-tile svg');
    const popMoreTrace = await page.evaluate(() => new Promise((resolve, reject) => {
      const deadline = performance.now() + 2000;
      const scaleOf = () => {
        const tf = getComputedStyle(panel).transform;
        return !tf || tf === 'none' ? 1 : new DOMMatrixReadOnly(tf).a;
      };
      const snapOf = sel => [...panel.querySelectorAll(sel)].map(el => {
        const st = getComputedStyle(el);
        return [st.getPropertyValue('--snap-x').trim(), st.getPropertyValue('--snap-y').trim()];
      });
      const sameSnap = (a, b) => a.length === b.length && a.every((v, i) => v[0] === b[i][0] && v[1] === b[i][1]);
      const runningPop = () => panel.getAnimations().find(a => a.animationName === 'pop-in' && a.playState === 'running') || null;
      peopleBtn.click();
      const waitMid = () => {
        if (performance.now() > deadline) return reject(new Error('timed out waiting for pop-more mid-pop'));
        const s = scaleOf();
        if (!panel.classList.contains('pop-more') || !runningPop() || !(s >= 0.949 && s < 0.995)) {
          return requestAnimationFrame(waitMid);
        }
        const preSnap = snapOf('#more svg[data-display-icon]');
        alignPanelIcons();
        const snapChangedDuringPop = !sameSnap(snapOf('#more svg[data-display-icon]'), preSnap);
        const scaleBefore = s;
        const rectBefore = panel.getBoundingClientRect();
        resizeSmoothly(() => {
          emit({
            type: 'state',
            state: {
              names: true,
              people: [
                { key: 'a', label: 'Speaker 1', sec: 12 },
                { key: 'b', label: 'Speaker 2', sec: 8 },
                { key: 'c', label: 'Speaker 3', sec: 4 },
              ],
            },
          });
        });
        const popKept = panel.classList.contains('pop-more');
        const popRunning = Boolean(runningPop());
        const scaleAfter = scaleOf();
        const rectAfter = panel.getBoundingClientRect();
        const postResizeSnapBase = snapOf('#more svg[data-display-icon]');
        alignPanelIcons();
        let snapUnchangedAfterResize = sameSnap(snapOf('#more svg[data-display-icon]'), postResizeSnapBase);
        let prevScale = scaleAfter;
        let monotonic = true;
        const watch = () => {
          if (performance.now() > deadline) return reject(new Error('timed out waiting for pop-more end'));
          const cur = scaleOf();
          if (cur < prevScale - 0.002) monotonic = false;
          prevScale = cur;
          if (panel.classList.contains('pop-more')) {
            if (!sameSnap(snapOf('#more svg[data-display-icon]'), postResizeSnapBase)) snapUnchangedAfterResize = false;
          }
          if (runningPop()) return requestAnimationFrame(watch);
          resolve({
            popKept,
            popRunning,
            snapChangedDuringPop,
            snapUnchangedAfterResize,
            scaleBefore,
            scaleAfter,
            rectBeforeWidth: rectBefore.width,
            rectAfterWidth: rectAfter.width,
            monotonic,
            endScale: cur,
          });
        };
        requestAnimationFrame(watch);
      };
      requestAnimationFrame(waitMid);
    }));
    assert.equal(popMoreTrace.popKept, true, `pop-more kept on resize (${dpr}x)`);
    assert.equal(popMoreTrace.popRunning, true, `pop-more animation running on resize (${dpr}x)`);
    assert.equal(popMoreTrace.snapChangedDuringPop, false, `pop-more skips snapping (${dpr}x)`);
    assert.equal(popMoreTrace.snapUnchangedAfterResize, true, `pop-more skips snapping after resize (${dpr}x)`);
    assert.ok(Math.abs(popMoreTrace.scaleAfter - popMoreTrace.scaleBefore) < 0.012, `pop-more no scale jump (${dpr}x): ${popMoreTrace.scaleBefore} -> ${popMoreTrace.scaleAfter}`);
    assert.ok(Math.abs(popMoreTrace.rectAfterWidth - popMoreTrace.rectBeforeWidth) < 1.5, `pop-more no width jump (${dpr}x): ${popMoreTrace.rectBeforeWidth} -> ${popMoreTrace.rectAfterWidth}`);
    assert.equal(popMoreTrace.monotonic, true, `pop-more scale monotonic (${dpr}x)`);
    assert.ok(Math.abs(popMoreTrace.endScale - 1) < 0.003, `pop-more ended at scale 1 (${dpr}x): ${popMoreTrace.endScale}`);

    const people3After = await waitIconsSettled(page, '#more .pp-pen svg');
    const stateAfterPopMore = await page.evaluate(() => ({
      popMore: panel.classList.contains('pop-more'),
      popBack: panel.classList.contains('pop-back'),
      morphing: panel.classList.contains('morphing'),
      animating: panelAnimating(),
    }));
    assert.deepEqual(stateAfterPopMore, { popMore: false, popBack: false, morphing: false, animating: false }, `resize during pop-more (${dpr}x)`);
    assertSame(people3After, people3Ref, `resize during pop-more (${dpr}x)`);

    // Flow 6: resizeSmoothly inside pop-back keeps the pop class, finishes pop-in without jumping, skips snapping during pop, and resumes snapping afterwards.
    const popBackTrace = await page.evaluate(() => new Promise((resolve, reject) => {
      const deadline = performance.now() + 2000;
      const scaleOf = () => {
        const tf = getComputedStyle(panel).transform;
        return !tf || tf === 'none' ? 1 : new DOMMatrixReadOnly(tf).a;
      };
      const snapOf = sel => [...panel.querySelectorAll(sel)].map(el => {
        const st = getComputedStyle(el);
        return [st.getPropertyValue('--snap-x').trim(), st.getPropertyValue('--snap-y').trim()];
      });
      const sameSnap = (a, b) => a.length === b.length && a.every((v, i) => v[0] === b[i][0] && v[1] === b[i][1]);
      const runningPop = () => panel.getAnimations().find(a => a.animationName === 'pop-in' && a.playState === 'running') || null;
      closeMore();
      const waitMid = () => {
        if (performance.now() > deadline) return reject(new Error('timed out waiting for pop-back mid-pop'));
        const s = scaleOf();
        if (!panel.classList.contains('pop-back') || !runningPop() || !(s >= 0.949 && s < 0.995)) {
          return requestAnimationFrame(waitMid);
        }
        const preSnap = snapOf('#msg-tile svg');
        alignPanelIcons();
        const snapChangedDuringPop = !sameSnap(snapOf('#msg-tile svg'), preSnap);
        const scaleBefore = s;
        resizeSmoothly(() => {
          emit({
            type: 'pill',
            pill: {
              kind: 'saved',
              tag: 'Saved',
              text: 'Saved to Call.md with summary, transcript, and action items ready to open in your browser.',
              closable: true,
            },
          });
        });
        const popKept = panel.classList.contains('pop-back');
        const popRunning = Boolean(runningPop());
        const scaleAfter = scaleOf();
        const postResizeSnapBase = snapOf('#msg-tile svg');
        alignPanelIcons();
        let snapUnchangedAfterResize = sameSnap(snapOf('#msg-tile svg'), postResizeSnapBase);
        let prevScale = scaleAfter;
        let monotonic = true;
        const watch = () => {
          if (performance.now() > deadline) return reject(new Error('timed out waiting for pop-back end'));
          const cur = scaleOf();
          if (cur < prevScale - 0.002) monotonic = false;
          prevScale = cur;
          if (panel.classList.contains('pop-back')) {
            if (!sameSnap(snapOf('#msg-tile svg'), postResizeSnapBase)) snapUnchangedAfterResize = false;
          }
          if (runningPop()) return requestAnimationFrame(watch);
          resolve({
            popKept,
            popRunning,
            snapChangedDuringPop,
            snapUnchangedAfterResize,
            scaleBefore,
            scaleAfter,
            monotonic,
            endScale: cur,
          });
        };
        requestAnimationFrame(watch);
      };
      requestAnimationFrame(waitMid);
    }));
    assert.equal(popBackTrace.popKept, true, `pop-back kept on resize (${dpr}x)`);
    assert.equal(popBackTrace.popRunning, true, `pop-back animation running on resize (${dpr}x)`);
    assert.equal(popBackTrace.snapChangedDuringPop, false, `pop-back skips snapping (${dpr}x)`);
    assert.equal(popBackTrace.snapUnchangedAfterResize, true, `pop-back skips snapping after resize (${dpr}x)`);
    assert.ok(Math.abs(popBackTrace.scaleAfter - popBackTrace.scaleBefore) < 0.012, `pop-back no scale jump (${dpr}x): ${popBackTrace.scaleBefore} -> ${popBackTrace.scaleAfter}`);
    assert.equal(popBackTrace.monotonic, true, `pop-back scale monotonic (${dpr}x)`);
    assert.ok(Math.abs(popBackTrace.endScale - 1) < 0.003, `pop-back ended at scale 1 (${dpr}x): ${popBackTrace.endScale}`);

    const bannerAfterPopBack = await waitIconsSettled(page, '#msg-tile svg');
    const stateAfterPopBack = await page.evaluate(() => ({
      popMore: panel.classList.contains('pop-more'),
      popBack: panel.classList.contains('pop-back'),
      morphing: panel.classList.contains('morphing'),
      animating: panelAnimating(),
    }));
    assert.deepEqual(stateAfterPopBack, { popMore: false, popBack: false, morphing: false, animating: false }, `resize during pop-back (${dpr}x)`);
    for (const [i, icon] of bannerAfterPopBack.entries()) {
      assert.ok(icon.errX < 0.03 && icon.errY < 0.03, `resize during pop-back (${dpr}x)[${i}]: dev-px err (${icon.errX}, ${icon.errY})`);
    }

    // Flow 7: clearPanelSize() directly inside pop-more keeps pop-more running to completion and resumes snapping afterwards.
    await page.evaluate(() => emit({ type: 'state', state: { screen: { available: true, canPick: true } } }));
    const clearTrace = await page.evaluate(() => new Promise((resolve, reject) => {
      const deadline = performance.now() + 2000;
      const scaleOf = () => {
        const tf = getComputedStyle(panel).transform;
        return !tf || tf === 'none' ? 1 : new DOMMatrixReadOnly(tf).a;
      };
      const runningPop = () => panel.getAnimations().find(a => a.animationName === 'pop-in' && a.playState === 'running') || null;
      moreBtn.click();
      const waitMid = () => {
        if (performance.now() > deadline) return reject(new Error('timed out waiting for clearPanelSize mid-pop'));
        const s = scaleOf();
        if (!panel.classList.contains('pop-more') || !runningPop() || !(s >= 0.949 && s < 0.995)) {
          return requestAnimationFrame(waitMid);
        }
        const scaleBefore = s;
        clearPanelSize();
        const popKept = panel.classList.contains('pop-more');
        const popRunning = Boolean(runningPop());
        const scaleAfter = scaleOf();
        let prevScale = scaleAfter;
        let monotonic = true;
        const watch = () => {
          if (performance.now() > deadline) return reject(new Error('timed out waiting for clearPanelSize pop end'));
          const cur = scaleOf();
          if (cur < prevScale - 0.002) monotonic = false;
          prevScale = cur;
          if (runningPop()) return requestAnimationFrame(watch);
          resolve({ popKept, popRunning, scaleBefore, scaleAfter, monotonic, endScale: cur });
        };
        requestAnimationFrame(watch);
      };
      requestAnimationFrame(waitMid);
    }));
    assert.equal(clearTrace.popKept, true, `clearPanelSize keeps pop-more (${dpr}x)`);
    assert.equal(clearTrace.popRunning, true, `clearPanelSize keeps pop-in running (${dpr}x)`);
    assert.ok(Math.abs(clearTrace.scaleAfter - clearTrace.scaleBefore) < 0.012, `clearPanelSize no scale jump (${dpr}x): ${clearTrace.scaleBefore} -> ${clearTrace.scaleAfter}`);
    assert.equal(clearTrace.monotonic, true, `clearPanelSize scale monotonic (${dpr}x)`);
    assert.ok(Math.abs(clearTrace.endScale - 1) < 0.003, `clearPanelSize ended at scale 1 (${dpr}x): ${clearTrace.endScale}`);

    const moreAfterClear = await waitIconsSettled(page, '#more .mscr svg[data-display-icon]');
    const stateAfterClear = await page.evaluate(() => ({
      popMore: panel.classList.contains('pop-more'),
      popBack: panel.classList.contains('pop-back'),
      morphing: panel.classList.contains('morphing'),
      animating: panelAnimating(),
    }));
    assert.deepEqual(stateAfterClear, { popMore: false, popBack: false, morphing: false, animating: false }, `clearPanelSize during pop-more (${dpr}x)`);
    for (const [i, icon] of moreAfterClear.entries()) {
      assert.ok(icon.errX < 0.03 && icon.errY < 0.03, `clearPanelSize during pop-more (${dpr}x)[${i}]: dev-px err (${icon.errX}, ${icon.errY})`);
    }
  }
});

test("What's new bar card: shown once, hidden while recording, See it closes and opens, Reduce Motion", async t => {
  const items = [
    { id: 'chat', title: 'Chat with the meeting', body: 'Ask Codex or Claude Code on any call page.', target: 'settings.ai.chat' },
    { id: 'capture', title: 'Pause just your screen', body: 'Audio keeps recording.', target: 'settings.recording.capture' },
    { id: 'search', title: 'Search across Settings', body: 'Filter all eight sections.', target: 'settings.search' },
  ];
  const card = { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', offerId: 'wn-1', tag: 'What’s new in 2.3.0', items };

  // Reduce Motion: static card, matching bar card width, sparkle tile, single shown receipt, actions and recording dismissal.
  const page = await fixture(t, 'light', 1);
  await page.setViewportSize({ width: 560, height: 360 });
  await show(page, 'idle', { screen: { available: true, display: 1, state: 'idle', label: 'Display 1' } });
  await page.evaluate(() => { sent.length = 0; });

  // Covered by a question pill: never reports whatsnew-shown.
  await page.evaluate(c => {
    emit({ type: 'pill', pill: { kind: 'signin', text: 'Sign in with VideoDB' } });
    emit({ type: 'flash', flash: c });
  }, card);
  await page.waitForTimeout(100);
  assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'whatsnew-shown')), []);
  await page.evaluate(() => emit({ type: 'pill', pill: null }));
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#panel[data-kind="whatsnew"]').count(), 0, 'dropped after being covered');

  // Visible while idle: renders at standard 360 px width with no animations under Reduce Motion.
  await page.evaluate(c => { sent.length = 0; emit({ type: 'flash', flash: c }); }, card);
  await page.locator('#panel.banner.show[data-kind="whatsnew"]').waitFor();
  await page.waitForFunction(() => sent.some(m => m.type === 'whatsnew-shown'));
  const box = await clientBox(page, '#panel');
  assert.equal(Math.round(box.width), 360);
  const details = await page.evaluate(() => ({
    title: document.getElementById('msg-tag').textContent,
    tileIcon: document.getElementById('msg-tile').dataset.icon,
    tileTone: document.getElementById('msg-tile').className,
    rows: document.querySelectorAll('#panel .wn-row').length,
    notes: document.querySelector('#panel .wn-notes')?.textContent,
    done: document.querySelector('#panel .wn-done')?.textContent,
    shown: sent.filter(m => m.type === 'whatsnew-shown'),
    runningAnims: document.getElementById('panel').getAnimations({ subtree: true }).filter(a => a.playState === 'running').length,
  }));
  assert.deepEqual(details, {
    title: 'What’s new in 2.3.0',
    tileIcon: 'sparkle',
    tileTone: 'msg-tile tone-ask',
    rows: 3,
    notes: 'Release notes',
    done: 'Done',
    shown: [{ type: 'whatsnew-shown', version: '2.3.0', offerId: 'wn-1' }],
    runningAnims: 0,
  });

  // See it closes the card and reports the target.
  await page.evaluate(() => { sent.length = 0; });
  await page.locator('#panel .wn-see').first().click();
  await page.waitForFunction(() => panel.hidden || panel.dataset.kind !== 'whatsnew');
  assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'whatsnew-action')), [
    { type: 'whatsnew-action', act: 'see-it', version: '2.3.0', target: 'settings.ai.chat' },
  ]);

  // Done, Release notes and × each close the card with their action.
  for (const [sel, act] of [['#panel .wn-done', 'done'], ['#panel .wn-notes', 'notes'], ['#msg-close', 'close']]) {
    await page.evaluate(c => { sent.length = 0; emit({ type: 'flash', flash: c }); }, card);
    await page.locator('#panel.banner.show[data-kind="whatsnew"]').waitFor();
    await page.locator(sel).click();
    await page.waitForFunction(() => panel.hidden || panel.dataset.kind !== 'whatsnew');
    assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'whatsnew-action')), [
      { type: 'whatsnew-action', act, version: '2.3.0' },
    ]);
  }

  // Every non-idle recording state removes the card at once and reports whatsnew-gone.
  for (const status of ['starting', 'recording', 'paused', 'stopping']) {
    await show(page, 'idle');
    await page.evaluate(c => { sent.length = 0; emit({ type: 'flash', flash: c }); }, card);
    await page.locator('#panel.banner.show[data-kind="whatsnew"]').waitFor();
    await page.waitForFunction(() => sent.some(m => m.type === 'whatsnew-shown'));
    await show(page, status);
    await page.waitForFunction(() => panel.hidden || panel.dataset.kind !== 'whatsnew');
    assert.deepEqual(await page.evaluate(() => sent.filter(m => m.type === 'whatsnew-gone')), [
      { type: 'whatsnew-gone', version: '2.3.0', offerId: 'wn-1' },
    ], `gone on ${status}`);
  }

  // Held frames + recording start before first visible frame: sends neither shown nor gone.
  const heldPage = await browser.newPage({ colorScheme: 'light', deviceScaleFactor: 1, reducedMotion: 'no-preference', offline: true, viewport: { width: 560, height: 360 } });
  t.after(() => heldPage.close());
  heldPage.on('pageerror', e => errors.push(e.message));
  await heldPage.addInitScript(() => {
    const handlers = [];
    window.sent = [];
    window.emit = msg => handlers.forEach(fn => fn(msg));
    window.callmd = { on: (_, fn) => handlers.push(fn), send: (_, msg) => sent.push(msg), invoke: async () => [] };
  });
  await heldPage.goto(new URL('../recorder/ui/widget.html', import.meta.url).href);
  await heldPage.evaluate(() => document.fonts.ready.then(() => true));
  await show(heldPage, 'idle');
  const heldResult = await heldPage.evaluate(async (c) => {
    sent.length = 0;
    const origRaf = window.requestAnimationFrame.bind(window);
    const origCaf = window.cancelAnimationFrame.bind(window);
    const queue = new Map();
    let seq = 1;
    window.requestAnimationFrame = (fn) => { const id = seq++; queue.set(id, fn); return id; };
    window.cancelAnimationFrame = (id) => { queue.delete(id); };
    emit({ type: 'flash', flash: { ...c, offerId: 'wn-held' } });
    const queued = queue.size;
    const showBeforeStart = panel.classList.contains('show');
    emit({ type: 'state', state: { status: 'starting', visible: true } });
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCaf;
    for (const fn of [...queue.values()]) fn(performance.now());
    await new Promise(r => origRaf(() => origRaf(r)));
    await new Promise(r => setTimeout(r, 40));
    return {
      queued,
      showBeforeStart,
      shown: sent.filter(m => m.type === 'whatsnew-shown'),
      gone: sent.filter(m => m.type === 'whatsnew-gone'),
    };
  }, card);
  assert.ok(heldResult.queued > 0, 'frame was held');
  assert.equal(heldResult.showBeforeStart, false, '.show not applied before first frame');
  assert.deepEqual(heldResult.shown, [], 'no shown sent for unseen card');
  assert.deepEqual(heldResult.gone, [], 'no gone sent for unseen card');

  // Normal motion at 1.5x: card rises in, sends shown only once opacity settles, and icons snap inside 0.03 device pixels.
  const animPage = await browser.newPage({ colorScheme: 'light', deviceScaleFactor: 1.5, reducedMotion: 'no-preference', offline: true, viewport: { width: 560, height: 360 } });
  t.after(() => animPage.close());
  animPage.on('pageerror', e => errors.push(e.message));
  await animPage.addInitScript(() => {
    const handlers = [];
    window.sent = [];
    window.emit = msg => handlers.forEach(fn => fn(msg));
    window.callmd = { on: (_, fn) => handlers.push(fn), send: (_, msg) => sent.push(msg), invoke: async () => [] };
  });
  await animPage.goto(new URL('../recorder/ui/widget.html', import.meta.url).href);
  await animPage.evaluate(() => document.fonts.ready.then(() => true));
  await show(animPage, 'idle');
  await animPage.evaluate(c => emit({ type: 'flash', flash: { ...c, offerId: 'wn-anim' } }), card);
  await animPage.locator('#panel.banner.show[data-kind="whatsnew"]').waitFor();
  const fadeCheck = await animPage.evaluate(() => ({
    op: parseFloat(getComputedStyle(panel).opacity),
    shown: sent.filter(m => m.type === 'whatsnew-shown'),
  }));
  if (fadeCheck.op < 0.99) assert.deepEqual(fadeCheck.shown, [], 'never sends shown mid-fade');
  await animPage.waitForFunction(() => {
    const busy = panel.getAnimations({ subtree: true }).some(a => a.playState === 'running');
    return panel.classList.contains('show') && !busy && sent.some(m => m.type === 'whatsnew-shown');
  });
  assert.deepEqual(await animPage.evaluate(() => sent.filter(m => m.type === 'whatsnew-shown')), [
    { type: 'whatsnew-shown', version: '2.3.0', offerId: 'wn-anim' },
  ]);

  // Alert -> queued What's new -> alert dismissed -> recording starts at +2 frames during morph: no shown/gone sent.
  await show(animPage, 'starting');
  await animPage.waitForFunction(() => panel.hidden || panel.dataset.kind !== 'whatsnew');
  await show(animPage, 'idle');
  await animPage.waitForFunction(() => panel.hidden);
  await animPage.evaluate(() => {
    sent.length = 0;
    emit({ type: 'flash', flash: { kind: 'alert', tag: 'Live agent', text: 'Connection lost' } });
  });
  await animPage.locator('#panel.toast.show').waitFor();
  await animPage.waitForFunction(() => parseFloat(getComputedStyle(panel).opacity) >= 0.99 && !panel.classList.contains('morphing'));
  await animPage.evaluate(c => emit({ type: 'flash', flash: { ...c, offerId: 'wn-morph-abort' } }), card);
  await animPage.evaluate(() => { document.querySelector('#panel.toast')?.click(); });
  await animPage.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const morphShown = await animPage.evaluate(() => sent.filter(m => m.type === 'whatsnew-shown'));
  assert.deepEqual(morphShown, [], 'no shown while morphing behind dismissed alert');
  await show(animPage, 'starting');
  await animPage.waitForFunction(() => panel.hidden || panel.dataset.kind !== 'whatsnew');
  await animPage.waitForTimeout(460);
  assert.deepEqual(await animPage.evaluate(() => sent.filter(m => m.type === 'whatsnew-shown' || m.type === 'whatsnew-gone')), [], 'no shown or gone after +2 frame abort');

  // Normal alert -> queued What's new -> alert dismissed: waits for morph + words-in to settle before sending shown once.
  await show(animPage, 'idle');
  await animPage.waitForFunction(() => panel.hidden);
  await animPage.evaluate(() => {
    sent.length = 0;
    emit({ type: 'flash', flash: { kind: 'alert', tag: 'Live agent', text: 'Connection lost' } });
  });
  await animPage.locator('#panel.toast.show').waitFor();
  await animPage.waitForFunction(() => parseFloat(getComputedStyle(panel).opacity) >= 0.99 && !panel.classList.contains('morphing'));
  await animPage.evaluate(c => emit({ type: 'flash', flash: { ...c, offerId: 'wn-morph-ok' } }), card);
  await animPage.evaluate(() => { document.querySelector('#panel.toast')?.click(); });
  await animPage.waitForFunction(() => {
    const busy = panel.getAnimations({ subtree: true }).some(a => a.playState === 'running');
    return !panel.classList.contains('morphing') && !busy && sent.some(m => m.type === 'whatsnew-shown');
  });
  const morphOk = await animPage.evaluate(() => ({
    shown: sent.filter(m => m.type === 'whatsnew-shown'),
    msgOp: getComputedStyle(document.getElementById('msg')).opacity,
    listOp: getComputedStyle(document.querySelector('#panel .wn-list')).opacity,
  }));
  assert.deepEqual(morphOk, {
    shown: [{ type: 'whatsnew-shown', version: '2.3.0', offerId: 'wn-morph-ok' }],
    msgOp: '1',
    listOp: '1',
  });

  const iconErrs = await animPage.evaluate(() => [...document.querySelectorAll('#panel svg[data-display-icon]')].map(svg => {
    const r = svg.getBoundingClientRect();
    const dpr = devicePixelRatio;
    return {
      icon: svg.dataset.displayIcon,
      errX: Math.abs(r.left * dpr - Math.round(r.left * dpr)),
      errY: Math.abs(r.top * dpr - Math.round(r.top * dpr)),
    };
  }));
  assert.ok(iconErrs.length >= 2);
  for (const e of iconErrs) assert.ok(e.errX < 0.03 && e.errY < 0.03, `${e.icon}: (${e.errX}, ${e.errY})`);
});

// WCAG contrast of the hovered Saved card's × against its badge: the badge is dark in both themes.
function contrast(fg, bg) {
  const lum = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}
const channels = css => css.match(/[\d.]+/g).map(Number);
// Blend a translucent colour over a backdrop.
const over = (c, back) => { const al = c[3] ?? 1; return [0, 1, 2].map(i => c[i] * al + back[i] * (1 - al)); };

for (const theme of ['light', 'dark']) for (const dpr of [1, 2]) {
  test(`the × on a hovered Saved card meets WCAG AA on its badge in ${theme} at ${dpr}x`, async t => {
    const page = await fixture(t, theme, dpr);
    await page.setViewportSize({ width: 752, height: 300 });
    await show(page, 'idle', { screen: null });
    await page.evaluate(() => emit({ type: 'pill', pill: { kind: 'saved', tag: 'Saved', text: 'Saved to Call.md', closable: true } }));
    await page.locator('#msg-tile svg').waitFor();
    const panel = await clientBox(page, '#panel');
    await page.mouse.move(panel.x + 12, panel.y + 12);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#msg-close')).opacity === '1');
    const read = () => page.locator('#msg-close').evaluate(el => ({ ink: getComputedStyle(el.querySelector('svg')).color, badge: getComputedStyle(el).backgroundColor }));
    for (const hovered of [false, true]) {
      if (hovered) {
        const box = await clientBox(page, '#msg-close');
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForFunction(() => document.querySelector('#msg-close').classList.contains('is-hover'));
        await page.waitForTimeout(250); // the badge's background fades
      }
      const { ink, badge } = await read();
      const bg = over(channels(badge), [255, 255, 255]);
      const fg = over(channels(ink), bg);
      const ratio = contrast(fg, bg);
      assert.ok(ratio >= 4.5, `${theme} ${hovered ? 'hovered ' : ''}× ${ratio.toFixed(2)}:1 (${ink} on ${badge})`);
      if (theme === 'dark') assert.equal(ink, 'rgba(255, 255, 255, 0.85)', 'dark is unchanged');
    }
    await shot(page, `saved-close-${theme}-${dpr}x`);
  });
}

test('the live transcript: a line that comes late moves nothing that is being read', async t => {
  const page = await fixture(t);
  await page.setViewportSize({ width: 560, height: 420 });
  const state = extra => show(page, 'recording', { captions: true, transcript: true, ...extra });
  await state();
  await page.evaluate(() => {
    const words = 'words enough for a line that takes two rows in the panel above the bar, or nearly so';
    window.line = n => emit({ type: 'caption', caption: { src: Math.floor(n / 3) % 2 ? 'me' : 'them', text: `Line ${n}: ${words}`, final: true, uid: n, at: n * 1000, said: n * 1000 } });
    window.late = (uid, second) => emit({ type: 'late-lines', lines: [{ src: 'me', text: `Late ${uid}: ${words}`, uid, said: second * 1000, at: second * 1000, until: second * 1000 + 900 }] });
    for (let n = 1; n <= 40; n += 1) line(n);
  });
  await page.waitForFunction(() => document.querySelectorAll('.ut').length === 40);
  const look = uid => page.evaluate(id => {
    const body = document.getElementById('txb');
    const row = document.querySelector(`.ut[data-uid="${id}"]`);
    return { top: row && row.getBoundingClientRect().top, end: body.scrollHeight - body.scrollTop - body.clientHeight, n: document.querySelector('.live-chip .n')?.textContent || '' };
  }, uid);
  const order = () => page.evaluate(() => [...document.querySelectorAll('.ut')].map(e => Number(e.dataset.uid)));
  const drawn = uid => page.waitForFunction(id => document.querySelector(`.ut[data-uid="${id}"]`), uid);

  // Following: it stays at the newest line.
  await page.evaluate(() => late(41, 38.5));
  await drawn(41);
  assert.ok((await look(40)).end < 1);
  assert.deepEqual((await order()).slice(-4), [38, 41, 39, 40]);

  // Scrolled back: the first line in view stays where it is, for a line above it and for one further down.
  const first = await page.evaluate(() => {
    const body = document.getElementById('txb');
    body.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
    body.scrollTop = body.scrollHeight / 2;
    const top = body.getBoundingClientRect().top;
    return Number([...document.querySelectorAll('.ut')].find(e => e.getBoundingClientRect().bottom > top + 1).dataset.uid);
  });
  await page.waitForFunction(() => document.querySelector('.behind'));
  const was = await look(first);
  for (const [uid, second] of [[42, 2.5], [43, first - 0.5], [44, first + 0.5]]) {
    await page.evaluate(([a, b]) => late(a, b), [uid, second]);
    await drawn(uid);
    const now = await look(first);
    assert.ok(Math.abs(now.top - was.top) < 1, `line ${first} moved by ${now.top - was.top} for ${uid}`);
    assert.ok(now.end > 8, 'still reading back');
    assert.equal(now.n, was.n, 'not counted as a line that came meanwhile');
  }
  const seen = await order();
  assert.deepEqual([seen.indexOf(43) + 1, seen.indexOf(44) - 1], [seen.indexOf(first), seen.indexOf(first)]);

  // Live lines still count, and move nothing either.
  await page.evaluate(() => line(45));
  await drawn(45);
  assert.ok(Math.abs((await look(first)).top - was.top) < 1);
});
