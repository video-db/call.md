'use strict';

// Run with hidden Electron and a destination directory. These are layout checks on
// one host. They exercise its installed icons and never open a visible window.
const { app, BrowserWindow, nativeTheme } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CC = require('../../recorder/lib/callcard');
const { createAppIcons } = require('../../recorder/lib/app-icon');
const { range } = require('../../recorder/ui/coming-up-rules');
const ui = path.resolve(__dirname, '../../recorder/ui');
const out = process.argv.at(-1);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
app.dock?.hide();

async function check() {
  fs.mkdirSync(out, { recursive: true });
  const icons = createAppIcons({ getFileIcon: (f, o) => app.getFileIcon(f, o) });
  const icon = 'data:image/png;base64,' + fs.readFileSync(path.join(ui, 'callmd-icon.png')).toString('base64');
  const win = new BrowserWindow({
    show: false, focusable: false, skipTaskbar: true, transparent: true, frame: false, width: 380, height: 220,
    webPreferences: { preload: path.join(ui, 'preload.js'), backgroundThrottling: false },
  });
  const page = win.webContents;
  const run = code => page.executeJavaScript(code);
  const now = +new Date(2026, 1, 1, 15);
  const ids = process.platform === 'darwin' ? ['us.zoom.xos', 'com.google.chrome', 'com.tinyspeck.slackmacgap']
    : process.platform === 'win32' ? ['zoom.exe', 'chrome.exe', 'slack.exe'] : ['zoom', 'google-chrome', 'com.slack.slack'];
  const cases = { zoom: ids[0], chrome: ids[1], slack: ids[2], calendar: ids[0], unknown: null };
  for (const [name, id] of Object.entries(cases)) {
    const camera = name === 'chrome' || !id;
    const signal = { kind: 'detected', camera, microphone: !camera, app: camera ? null : id, guess: camera ? id : null };
    const card = CC.detectedCard(signal, { now });
    const appIcon = await icons.iconFor(id);
    card.appName = CC.appInfo(id).name;
    card.title = 'Meeting detected';
    if (name === 'calendar') {
      card.title = 'Q1 Onboarding & Trial Flow';
      card.sub = 'Zoom · ' + range(now, now + 1800000).replace(/\s*–\s*/, '–');
    }
    console.log(name, appIcon ? 'local icon' : 'fallback');
    for (const theme of ['light', 'dark']) for (const platform of ['macos', 'win', 'linux']) {
      nativeTheme.themeSource = theme;
      await win.loadFile(path.join(ui, 'card.html'));
      await run(`document.documentElement.className = '${platform}'`);
      page.send('card', { type: 'cards', cards: [card], icon });
      if (appIcon) page.send('card', { type: 'icon', card: card.id, url: appIcon });
      await wait(700);
      const [width, radius, opacity, side, live, image, badge, height] = await run(`(() => {
        const el = document.querySelector('.detected'), x = el.querySelector('.x');
        return [el.offsetWidth, getComputedStyle(el).borderRadius, getComputedStyle(x).opacity,
          x.offsetLeft < 0, !!el.querySelector('.live'), !!el.querySelector('img.app'),
          el.querySelector('.badge').offsetWidth, Math.ceil(document.querySelector('#stack').getBoundingClientRect().height)];
      })()`);
      assert.deepEqual([width, radius, opacity, side, live, image, badge],
        [344, { macos: '18px', win: '8px', linux: '12px' }[platform], '0.75', platform === 'macos', name !== 'calendar', !!appIcon, 14]);
      const file = [platform, theme, name].join('-');
      const capture = async (suffix, h) => {
        const png = await page.capturePage({ x: 0, y: 0, width: 380, height: h }, { stayHidden: true });
        assert.ok(!png.isEmpty());
        fs.writeFileSync(path.join(out, file + suffix + '.png'), png.toPNG());
      };
      await capture('', height);
      await run("document.querySelector('.more').click()");
      await wait(250);
      const [count, inside, expanded] = await run(`(() => {
        const menu = document.querySelector('.menu'), r = menu.getBoundingClientRect();
        const h = document.querySelector('#stack').offsetHeight;
        return [menu.querySelectorAll('button').length, r.top >= 0 && r.bottom <= h, h];
      })()`);
      assert.deepEqual([count, inside], [camera ? 2 : 3, true]);
      if (name === 'zoom' || name === 'chrome') await capture('-menu', expanded);
    }
  }
  page.debugger.attach();
  await page.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await run("document.querySelector('.more').click(); document.querySelector('.more').click()");
  assert.equal(await run('document.getAnimations().length'), 0);
  await run("document.querySelector('.card').classList.add('out')");
  assert.equal(await run('document.getAnimations().length'), 0);
  page.debugger.detach();
  win.destroy();
}

app.whenReady().then(check).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
