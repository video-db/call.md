#!/usr/bin/env node
// End-to-end checks of the real recorder app: floating controls and Settings (in the app window).
//
// Needs Electron, a display (xvfb-run on Linux) and Playwright, so it is not part of
// `node --test`. Run it from the repo root:
//
//   ELECTRON=/path/to/electron xvfb-run -a node test/app-check.mjs
//
// It starts the app on a throwaway data folder with a debugging port, drives its
// windows through Playwright's CDP connection and its HTTP control routes, prints
// PASS or FAIL per case, and quits the app. Exit code 1 when anything fails.
//
// Nothing here reaches VideoDB: sign-in points at a local server that never answers
// (so the sign-in question stays up), and an API key handed to the control server (testing only) is checked by a local stand-in
// for VideoDB's /user. --memory-credentials keeps that sign-in in memory only. The
// recordings in the consent checks (UI-C) use the recorder tests' stand-ins for the
// VideoDB SDK and the capture program.

import '../recorder/test/temp.cjs';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { recorderEndpoint, request, WINDOW_RECORDING } from '../scripts/lib/common.mjs';

// The default shortcuts on the computer the check runs on: Option+Shift+C and Option+Shift+Period on a Mac,
// Ctrl+Alt+Shift+C and Ctrl+Alt+Shift+Period elsewhere (recorder/lib/keys.js).
const { DEFAULT_HOTKEYS } = createRequire(import.meta.url)('../recorder/lib/keys.js');
const KEYS = process.platform === 'darwin' ? DEFAULT_HOTKEYS.darwin : DEFAULT_HOTKEYS.other;
const ON_MAC = process.platform === 'darwin';


// Settings has four tabs: before the check touches a field, the tab that holds it is shown, as a person would click it.
const SETTINGS_ACTIONS = new Set(['click', 'fill', 'selectOption', 'focus', 'check', 'uncheck', 'press']);
function tabbed(p) {
  if (!p || !p.url().endsWith('settings.html')) return p;
  return new Proxy(p, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      if (!SETTINGS_ACTIONS.has(prop)) return v.bind(target);
      return async (sel, ...rest) => {
        await target.evaluate((s) => {
          const panel = document.querySelector(s) && document.querySelector(s).closest('[role="tabpanel"]');
          if (panel && window.showTab) window.showTab(panel.id.replace(/^tab-/, ''));
        }, sel).catch(() => {});
        return v.call(target, sel, ...rest);
      };
    },
  });
}

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { SERVERS } = require('../recorder/lib/release.js');
process.env.CALL_MD_ANALYTICS = '0';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON = process.env.ELECTRON;
if (!ELECTRON) {
  console.error('Set ELECTRON to the electron binary.');
  process.exit(2);
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Quits a test app and waits until it has ended, so the next one never starts beside it.
async function closeApp(child, ep) {
  if (ep) await request(ep, 'POST', '/quit', {}).catch(() => {});
  const ended = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
  });
  if (await Promise.race([ended.then(() => true), wait(8000).then(() => false)])) return;
  child.kill();
  await Promise.race([ended, wait(4000)]);
}

async function until(fn, ms = 5000, step = 150) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await wait(step);
  }
  return last;
}

// A sign-in server that accepts connections and never answers, and a stand-in for VideoDB's /user.
const held = [];
const hang = net.createServer((socket) => held.push(socket));
await new Promise((r) => hang.listen(0, '127.0.0.1', r));
const GOOD_KEY = 'qa-test-key-0123456789';
const BAD_KEY = 'qa-wrong-key-9876543210';
// The live transcript's start (Call.md's own request, lib/videodb.js startTranscript) is answered too: the
// connection it names, per stream, is where the transcript checks (UI-TX) send their words.
const transcriptOn = {}; // rtstream id → the live connection it transcribes to
const api = http.createServer((req, res) => {
  const started = /^\/rtstream\/([^/]+)\/transcription$/.exec(req.url);
  if (started && req.method === 'POST' && req.headers['x-access-token'] === GOOD_KEY) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        const b = JSON.parse(body);
        if (b.action === 'start') transcriptOn[decodeURIComponent(started[1])] = b.ws_connection_id;
      } catch {
        // not JSON: answered all the same
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: {} }));
    });
    return;
  }
  const ok = req.url.startsWith('/user') && req.headers['x-access-token'] === GOOD_KEY;
  res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify(ok ? { success: true, data: { user_id: 'qa-user', email: 'qa@example.com', name: 'QA' } } : { message: 'unauthorized' }));
});
await new Promise((r) => api.listen(0, '127.0.0.1', r));

// A free port for the debugging connection, so two checks running at once never drive each other's app.
const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
const PORT = await freePort();
// Fixtures that exercise full controls throughout a recording opt out just as Settings does.
const fullBarSettings = { minimise_bar: false, minimise_bar_chosen: true };
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-app-'));
// Meetings go to a throwaway folder: the app check never touches the real ~/Call.md.
const MEETINGS = path.join(data, 'Call.md');
fs.writeFileSync(path.join(data, 'quit.json'), JSON.stringify({ at: new Date().toISOString() })); // quit from the menu last time
fs.writeFileSync(
  path.join(data, 'settings.json'),
  JSON.stringify({
    widget: { visible: false, anchor: { x: 40, bottom: 90 } }, // parked at the top left corner
    signin_prompted: true,
    hotkeys: { record: 'Control+Alt+Shift+Foo', stop: KEYS.stop }, // a saved shortcut that cannot work
    show_tips: false, // tips come and go in an app of their own (UI-TP*); here one would sit between the cases
    auth: { issuer: `http://127.0.0.1:${hang.address().port}`, api_base: `http://127.0.0.1:${api.address().port}` },
  })
);
const settings = () => JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'));
let failed = 0;
const check = (id, label, ok, extra = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${label}${extra ? `  (${extra})` : ''}`);
};

// Throwaway folders for the meetings and for the macOS app, so the check never touches ~/Call.md or ~/Applications.
// CALL_MD_QA_NO_BROWSER: links are logged and nothing opens in a browser on the computer the check runs on.
// The checks sign in with an API key through the control server (testing only) against a stand-in VideoDB, with the flows of a run on other
// servers than production (no assistant pages to open); the release leads with Sign in with VideoDB on production,
// tried live. The other servers are a made-up set in a servers file of the check's own: nothing is ever sent to
// them, because the settings above point sign-in and the API at the stand-ins on this computer.
const CHECK_SERVERS = { name: 'dev', api: 'https://api.callmd-check.example', console: 'https://console.callmd-check.example', connector: 'https://mcp.callmd-check.example/mcp', player: 'https://player.callmd-check.example' };
const SERVERS_FILE = path.join(data, 'servers.json');
fs.writeFileSync(SERVERS_FILE, JSON.stringify(CHECK_SERVERS));
// CALL_MD_QA_PERMISSIONS: macOS's answers from a file (none here: both granted), so setup's steps do not depend on this computer.
const env = { ...process.env, CALL_MD_QA_PERMISSIONS: path.join(data, 'qa-permissions.json'), CALL_MD_MEETINGS_DIR: MEETINGS, CALL_MD_APPS_DIR: path.join(data, 'Applications'), CALL_MD_DEV: '1', CALL_MD_QA_FULL_BAR: '0', CALL_MD_QA_NO_BROWSER: '1', CALL_MD_SIGN_IN: 'console', CALL_MD_SERVERS: 'dev', CALL_MD_SERVERS_FILE: SERVERS_FILE };
// The clipboard, as other apps see it: written and read by a small Electron program of its own on the same display.
const CLIP = path.join(data, 'clip.js');
fs.writeFileSync(
  CLIP,
  `const { app, clipboard } = require('electron');\napp.setPath('userData', ${JSON.stringify(path.join(data, 'clip'))});\napp.whenReady().then(() => { const set = process.env.QA_CLIP_SET; if (typeof set === 'string') clipboard.writeText(set); process.stdout.write(JSON.stringify({ text: clipboard.readText() })); if (process.env.QA_CLIP_HOLD !== '1') app.quit(); });\n`
);
// On Linux what is copied lives in the program that copied it, so the "other app" a key was copied in stays open until told to go.
const clipHold = (text) =>
  new Promise((resolve) => {
    const child = spawn(ELECTRON, ['--no-sandbox', CLIP], { env: { ...process.env, QA_CLIP_SET: text, QA_CLIP_HOLD: '1' }, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => resolve(child), 20_000);
    child.stdout.once('data', () => {
      clearTimeout(timer);
      resolve(child);
    });
  });
const clip = (set) =>
  new Promise((resolve) => {
    const child = spawn(ELECTRON, ['--no-sandbox', CLIP], { env: { ...process.env, ...(typeof set === 'string' ? { QA_CLIP_SET: set } : {}) }, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on('exit', () => {
      clearTimeout(timer);
      const m = /\{"text":.*\}/s.exec(out);
      resolve(m ? JSON.parse(m[0]).text : null);
    });
  });
// An empty runtime folder: the recorder starts without the VideoDB SDK, as before an install finishes.
const RUNTIME = path.join(data, 'runtime-qa');
fs.mkdirSync(RUNTIME);
const launch = (extra = []) =>
  spawn(ELECTRON, ['--no-sandbox', ...extra, path.join(ROOT, 'recorder', 'main.js'), `--data-dir=${data}`, `--runtime=${RUNTIME}`], { stdio: 'ignore', env });
const app = launch([`--remote-debugging-port=${PORT}`, '--memory-credentials']);
for (let i = 0; i < 60 && !fs.existsSync(path.join(data, 'recorder.json')); i += 1) await wait(500);
const ep = recorderEndpoint(data);
if (!ep) {
  console.error('The app did not start.');
  app.kill();
  process.exit(1);
}
const status = () => request(ep, 'GET', '/status');

try {
  // The window shows once its page has loaded, a moment after the control server is up.
  let s = await until(async () => {
    const r = await status();
    return r.widget_visible ? r : null;
  });
  check('UI-W01', 'controls show at start even though they were hidden last time', Boolean(s && s.widget_visible));
  s = await status();
  check('UI-W06', 'the controls are left out of screen shares by default', s.content_protected === true);
  check('UI-W12', 'meetings are saved in the meetings folder, never the data folder', s.meetings_dir === MEETINGS, s.meetings_dir);
  check('UI-W14', 'running again clears an earlier Quit, so new sessions open Call.md again', !fs.existsSync(path.join(data, 'quit.json')));
  const pointer = JSON.parse(fs.readFileSync(path.join(data, 'recorder.json'), 'utf8'));
  check('UI-W15', 'recorder.json names the program and the runtime it runs from', Boolean(pointer.exe) && pointer.runtime === RUNTIME && pointer.meetings_dir === MEETINGS);

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const pages = () => browser.contexts().flatMap((c) => c.pages());
  const page = (name) => until(() => pages().find((p) => !p.isClosed() && p.url().endsWith(name)), 6000).then(tabbed);
  const widget = await page('widget.html');
  const text = (p, sel) => p.textContent(sel).catch(() => '');
  // Closes a Settings page from inside (like its close button) and waits until it is gone.
  const closePage = async (p) => {
    const gone = p.waitForEvent('close', { timeout: 5000 }).catch(() => {});
    await p.evaluate(() => window.close()).catch(() => {});
    await gone;
  };

  // A shortcut problem found at launch is no toast: Settings says it, under Shortcuts (UI-W05c).
  await new Promise((r) => setTimeout(r, 1500));
  const launchToast = await text(widget, '#msg-text');
  check('UI-W05', 'a shortcut problem found at launch makes no toast', !/shortcut/i.test(launchToast), launchToast);
  check('UI-W05b', 'the saved shortcut that cannot work falls back to the default', s.hotkeys.record === KEYS.record, s.hotkeys.record);

  // Clear the messages, then open a question with the bar parked at the top left corner.
  for (let i = 0; i < 4 && !(await widget.evaluate(() => document.getElementById('panel').hidden)); i += 1) {
    await widget.click('#msg-close', { force: true }).catch(() => {});
    await wait(400);
  }
  const barOnScreen = async () => {
    const st = await status();
    const r = await widget.evaluate(() => {
      const b = document.getElementById('bar').getBoundingClientRect();
      const p = document.getElementById('panel');
      const pr = p.getBoundingClientRect();
      return { left: b.left, top: b.top, bottom: b.bottom, panelTop: p.hidden ? null : pr.top };
    });
    return { x: Math.round(st.widget_bounds.x + r.left), y: Math.round(st.widget_bounds.y + r.top), below: r.panelTop !== null && r.panelTop > r.bottom };
  };
  const before = await barOnScreen();
  await widget.click('#main', { force: true }); // signed out: the round button signs in
  // Setup's Connect card: Sign in with VideoDB only (no API key in onboarding); while that sign-in waits, it says so.
  const setupText = () => widget.evaluate(() => document.querySelector('#setup .su-text')?.textContent || '');
  const atConnectCard = (t) => t.startsWith('Connect your VideoDB account') || t.startsWith('Opening your browser…') || t.startsWith('Finish signing in in your browser');
  // The very first start: the Welcome card is the Connect step: one line and Sign in with VideoDB, no ×.
  const welcomed = await until(async () => ((await text(widget, '#setup .su-head')).startsWith('Welcome to Call.md') ? { dots: await widget.evaluate(() => document.querySelectorAll('#setup .su-dots i').length), lines: await widget.evaluate(() => document.querySelectorAll('#setup .su-feat div').length) } : null), 4000);
  const welcomeButtons = await widget.evaluate(() => [...document.querySelectorAll('#setup button')].map((b) => b.textContent.trim()).filter(Boolean));
  check('UI-W41', 'the first start shows the Welcome card first: one line, Sign in with VideoDB, no ×, a dot a step (Connect, Permissions on a Mac, AI app, Ready)', Boolean(welcomed) && welcomed.dots === (ON_MAC ? 4 : 3) && welcomed.lines === 0 && welcomeButtons.join('|') === 'Sign in with VideoDB', JSON.stringify({ welcomed, welcomeButtons }));
  await wait(400); // the card has risen in
  const atWelcome = await barOnScreen();
  const welcomeWidth = await widget.evaluate(() => document.getElementById('panel').offsetWidth);
  check('UI-W41b', 'Welcome keeps its own width over the short idle controls', welcomeWidth === 480, String(welcomeWidth));
  // The Welcome card near the top of the screen: centred under the bar, or, near a side edge, slid only as far as the
  // screen's edge needs. Parked in the top left corner it is against the edge; dragged 330 points from either side
  // (away from the six places, so it stays there) it is centred, never where a panel as wide as the window's room
  // would be. It goes back to the top left place after.
  {
    const cardVsBar = () => widget.evaluate(() => {
      const b = document.getElementById('bar').getBoundingClientRect();
      const p = document.getElementById('panel').getBoundingClientRect();
      const x = window.screenX;
      return { bar: Math.round(x + (b.left + b.right) / 2), card: Math.round(x + (p.left + p.right) / 2), left: Math.round(x + p.left), right: Math.round(x + p.right), below: p.top > b.bottom, from: screen.availLeft, to: screen.availLeft + screen.availWidth, top: screen.availTop, barW: Math.round(b.width) };
    });
    const dragBar = async (left, top) => {
      const grip = await widget.evaluate(() => { const r = document.getElementById('bar').getBoundingClientRect(); return { x: Math.round(r.left + 12), y: Math.round(r.top + 12) }; });
      const drag = (m) => widget.evaluate((msg) => window.callmd.send('widget', msg), m);
      await drag({ type: 'drag', phase: 'start' });
      await drag({ type: 'drag', phase: 'move', screenX: Math.round(left) + 12, screenY: Math.round(top) + 12, offsetX: grip.x, offsetY: grip.y });
      await wait(250);
      await drag({ type: 'drag', phase: 'end' });
      await wait(600);
    };
    const centred = (c) => c.below && Math.abs(c.card - c.bar) <= 3 && c.left >= c.from && c.right <= c.to;
    const corner = await cardVsBar();
    const cornerOk = corner.below && (Math.abs(corner.card - corner.bar) <= 3 || Math.abs(corner.left - (corner.from + 16)) <= 2) && corner.left >= corner.from && corner.right <= corner.to;
    await dragBar(corner.from + 330 - corner.barW / 2, corner.top + 100);
    const nearLeft = await until(async () => { const c = await cardVsBar(); return centred(c) ? c : null; }, 3000).then((c) => c || cardVsBar());
    await dragBar(corner.to - 330 - corner.barW / 2, corner.top + 100);
    const nearRight = await until(async () => { const c = await cardVsBar(); return centred(c) ? c : null; }, 3000).then((c) => c || cardVsBar());
    await dragBar(atWelcome.x, atWelcome.y);
    check(
      'UI-W47',
      'near the top of the screen the Welcome card opens below the bar centred on it, and near a side edge slides only as far as the screen edge needs',
      cornerOk && centred(nearLeft) && Math.abs(nearLeft.bar - (nearLeft.from + 330)) <= 3 && centred(nearRight) && Math.abs(nearRight.bar - (nearRight.to - 330)) <= 3,
      JSON.stringify({ corner, nearLeft, nearRight })
    );
  }
  const parked = await barOnScreen(); // back at the top left place
  // Sign in with VideoDB, again if the first click came while the card was still rising in.
  const atConnect = await until(async () => {
    if (atConnectCard(await setupText())) return true;
    if (welcomed) await widget.click('#setup button:has-text("Sign in with VideoDB")', { force: true }).catch(() => {});
    return null;
  }, 6000, 400);
  await wait(500);
  const after = await barOnScreen();
  check('UI-W07', 'signed out, the round button shows setup on the controls at Connect: Sign in with VideoDB, and no API key field', Boolean(atConnect) && !(await widget.$('#setup .su-field')) && !(await widget.$('#setup .su-link')) && /Sign in with VideoDB|Cancel/.test(await text(widget, '#setup .su-row')), await setupText());
  // The bar keeps still as the Welcome card opens, and again as it turns to Connect (after UI-W47 put it back).
  check('UI-W08', 'near the top of the screen the setup card opens below the bar, and the bar does not move', atWelcome.below && after.below && before.x === atWelcome.x && before.y === atWelcome.y && parked.x === after.x && parked.y === after.y, JSON.stringify({ before, atWelcome, parked, after }));
  check('UI-W09', 'the app says it is waiting for sign-in', (await status()).signing_in === true);
  const browserActions = () => widget.evaluate(() => Array.from(document.querySelectorAll('#setup .su-row button'), (b) => [b.textContent, b.classList.contains('quiet')]));
  check('UI-W49', 'only Cancel while the browser opens', (await setupText()).startsWith('Opening your browser…') && JSON.stringify(await browserActions()) === '[["Cancel",true]]', await setupText());
  const cardHeight = () => widget.locator('#panel').evaluate((el) => el.offsetHeight);
  const openingHeight = await cardHeight();
  const readyAgain = await until(async () => (await setupText()).startsWith('Finish signing in in your browser'), 6500);
  await wait(400); // Include any panel resize after the actions change.
  check('UI-W50', 'after five seconds Open again is quiet beside Cancel and the card keeps its height', readyAgain && await cardHeight() === openingHeight && JSON.stringify(await browserActions()) === '[["Cancel",true],["Open again",true]]', await setupText());
  const update = await request(ep, 'POST', '/quit', { when_idle: true });
  check('UI-W16', 'an update waits: quitting when idle is refused while a sign-in is under way', update.ok === false && update.busy === true && update.busy_with.includes('signing_in'), JSON.stringify(update));


  // Signed out, setup cannot be closed: no ×, and a close sent anyway leaves it where it is.
  const noClose = await widget.evaluate(() => !document.querySelector('#setup .su-head .close'));
  await widget.evaluate(() => send({ type: 'pill-action', id: 'dismiss', slot: 'setup' }));
  await wait(600);
  check('UI-W10', 'signed out, the setup card has no × and stays when asked to close', noClose && atConnectCard(await setupText()) && !(await widget.evaluate(() => document.getElementById('panel').hidden)), await setupText());

  // Another card closed while signed out: setup's card is back at once, so the bar is never left alone.
  await widget.evaluate(() => send({ type: 'pill-action', id: 'dismiss', slot: 'recorder' }));
  await wait(400);
  check('UI-W42', 'signed out, closing any card leaves setup\'s Connect card on the controls', atConnectCard(await setupText()), await setupText());

  await request(ep, 'POST', '/settings', { focus: 'apikey' });
  let st = await page('settings.html');
  const keysNote = await until(async () => { const t = await text(st, '#keys-note'); return /can't be used as a shortcut/.test(t) ? t : null; }, 4000);
  check('UI-W05c', 'Settings, under Shortcuts, says the saved shortcut could not be used', Boolean(keysNote), await text(st, '#keys-note'));
  // A request for the old API key field opens the Account tab; there is no key field, only Sign in with VideoDB.
  await until(() => st.evaluate(() => document.getElementById('meetings-dir').textContent.length > 0), 4000);
  const atAccount = await until(() => st.evaluate(() => !document.getElementById('tab-account').hidden), 6000);
  check('UI-W11', 'a request for the API key field opens Settings at the Account tab', Boolean(atAccount));
  // Settings is in the app window: the window shows Settings and the Settings page fills its main area, below the toolbar.
  const appPage = await page('app.html');
  const inWindow = await until(async () => {
    const slot = appPage && (await appPage.evaluate(() => {
      const r = document.getElementById('content').getBoundingClientRect();
      return { title: document.getElementById('view-title').textContent, gear: document.getElementById('settings').getAttribute('aria-current'), width: r.width, height: r.height };
    }).catch(() => null));
    const inner = await st.evaluate(() => ({ width: innerWidth, height: innerHeight })).catch(() => null);
    return slot && inner && slot.title === 'Settings' && slot.gear === 'page' && Math.abs(slot.width - inner.width) <= 2 && Math.abs(slot.height - inner.height) <= 2 ? { slot, inner } : null;
  }, 6000);
  check('UI-S32', 'Settings opens in the app window\'s main area, with the gear as the current item, not in a window of its own', Boolean(inWindow) && pages().filter((p) => !p.isClosed() && p.url().endsWith('settings.html')).length === 1, JSON.stringify(inWindow));
  const noKeyField = () =>
    st.evaluate(() => ({
      field: Boolean(document.querySelector('#api-key, #key-row, #key-signin, #key-hint, input[type=password]')),
      words: /API key/i.test(document.body.textContent),
      auth: document.getElementById('auth').textContent,
    }));
  const signedOutAccount = await noKeyField();
  check('UI-S09', 'Settings has no API key field: signed out, Account offers only Sign in with VideoDB', !signedOutAccount.field && !signedOutAccount.words && /^(Sign in|Open the page again)$/.test(signedOutAccount.auth), JSON.stringify(signedOutAccount));

  // For testing, the control server still takes a key: a bad one is refused in plain words, a good one signs in.
  const refusedKey = await request(ep, 'POST', '/signin', { api_key: BAD_KEY });
  if (ON_MAC) fs.writeFileSync(env.CALL_MD_QA_PERMISSIONS, JSON.stringify({ mic: 'denied', screen: 'denied' }));
  const goodKey = await request(ep, 'POST', '/signin', { api_key: GOOD_KEY });
  const shownIn = await until(async () => (/qa@example\.com/.test(await text(st, '#account')) ? true : null), 6000);
  s = await status();
  check('UI-S10', 'a key handed to the control server (testing only): a bad one is refused in plain words, a good one signs in and Settings shows the account', refusedKey.ok === false && /didn't work/.test(refusedKey.message || '') && goodKey.ok === true && s.signed_in === true && Boolean(shownIn), JSON.stringify({ refused: refusedKey.message, account: await text(st, '#account') }));
  const logText = fs.readFileSync(path.join(data, 'logs', 'recorder.log'), 'utf8');
  // Every file in the data folder, not only the log: the key is never kept as plain text.
  const plainIn = [];
  const scan = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) scan(f);
      else if (e.isFile() && fs.readFileSync(f).includes(Buffer.from(GOOD_KEY))) plainIn.push(path.relative(data, f));
    }
  };
  scan(data);
  check('UI-S10b', 'the key is never written to the log or the data folder', !logText.includes(GOOD_KEY) && !logText.includes(BAD_KEY) && !fs.existsSync(path.join(data, 'auth.enc')) && plainIn.length === 0, JSON.stringify(plainIn));

  // Signed in through the control server while setup showed (it cannot be closed signed out): it goes on, now with ×, closed here.
  const goneOn = await until(async () => ((await widget.evaluate(() => Boolean(document.querySelector('#setup:not([hidden]) .su-head .close')))) ? true : null), 4000);
  check('UI-W44', 'signing in while setup shows moves it past Connect, and only then can it be closed', Boolean(goneOn) && !(await setupText()).startsWith('Connect your VideoDB account'), await setupText());
  if (ON_MAC) {
    const permissions = await until(() => widget.locator('#setup .su-perms:not(.su-steps)').isVisible());
    check('UI-W53', 'permissions come before the assistant choice on a Mac', permissions && !settings().assistants.setup_offered);
    fs.unlinkSync(env.CALL_MD_QA_PERMISSIONS);
  }
  const aiStep = await until(async () => (await setupText()) === 'Which AI app is your default?' && !(await text(widget, '#bar')).includes('No screen permission'));
  const choices = await widget.locator('#setup .su-choice b').allTextContents();
  check('UI-W54', 'after sign-in and permissions setup offers both assistants, and the × skips (no second Skip button)', aiStep && choices.join('|') === 'Claude|ChatGPT' && await widget.locator('#setup .su-info').getAttribute('aria-label') === 'Claude is recommended' && JSON.stringify(await browserActions()) === '[]' && await widget.locator('#setup .close.skip').getAttribute('aria-label') === 'Skip', JSON.stringify(choices));
  await widget.click('#setup .close.skip', { timeout: 4000 });
  const skipped = await until(async () => (await setupText()).startsWith("You're ready"));
  const afterSkip = settings().assistants;
  // Ready has no button: it closes by itself after a few seconds.
  const readyButtons = await widget.evaluate(() => [...document.querySelectorAll('#setup .su-row button, #setup .su-choices button')].map((b) => b.textContent).join(''));
  await widget.mouse.move(1, 1); // the card waits while the pointer rests on it
  const readyClosed = await until(() => widget.evaluate(() => document.getElementById('panel').hidden || document.getElementById('setup').hidden), 14000);
  await wait(1500);
  // Only what is on screen counts: a hidden panel keeps the words it last showed.
  const askedAgain = await widget.evaluate(() => (!document.getElementById('panel').hidden && /Ask about|Connect|ChatGPT/.test(document.getElementById('panel').innerText) ? document.getElementById('panel').innerText : false));
  check('UI-W21', 'Skip counts once, leaves the default unset and goes to Ready, which closes by itself', skipped && afterSkip.setup_offered && afterSkip.asked.count === 1 && !afterSkip.default && readyButtons === '' && Boolean(readyClosed) && !askedAgain, JSON.stringify({ afterSkip, readyButtons, askedAgain }));

  // ----- Settings saves as you go (the original checks)
  check('UI-S01', 'Settings has no Save button', (await st.$('#save')) === null);
  await st.click('#review');
  await wait(500);
  check('UI-S02', 'a switch saves at once', settings().review === false);
  check('UI-S03', 'the footer says Saved', (await text(st, '#msg')).includes('Saved'));
  await st.click('#review');
  await st.fill('#coach-prompt', 'Coach me on discovery: budget, timeline and who decides.');
  await wait(1400);
  check('UI-S04', 'the coach prompt saves after typing stops', settings().coach_prompt === 'Coach me on discovery: budget, timeline and who decides.');
  await st.click('#coach-default');
  await wait(500);
  check('UI-S05', 'Use the default stores the default as empty', settings().coach_prompt === '');
  await st.selectOption('#reminders', '5');
  await wait(400);
  check('UI-S06', 'reminders save at once', settings().reminders.lead_minutes === 5);
  check('UI-S19', 'Longest recording shows 90 minutes until changed', (await st.inputValue('#limit')) === '90');
  await st.selectOption('#limit', '120');
  await wait(400);
  check('UI-S20', 'Longest recording saves at once', settings().max_recording_minutes === 120);
  check('UI-S21', 'Settings says where meetings are saved', (await text(st, '#meetings-dir')) === MEETINGS, await text(st, '#meetings-dir'));
  await st.click('#key-record');
  await st.keyboard.down('Alt');
  await st.keyboard.down('Shift');
  await st.keyboard.press('KeyK');
  await st.keyboard.up('Shift');
  await st.keyboard.up('Alt');
  await wait(600);
  s = await status();
  check('UI-S07', 'a new shortcut saves and works at once', settings().hotkeys.record === 'Alt+Shift+K' && s.hotkeys.record === 'Alt+Shift+K');
  await st.click('#use-defaults');
  await wait(500);
  s = await status();
  check('UI-S08', 'Restore defaults saves the default shortcuts at once', settings().hotkeys.record === s.hotkeys.record && s.hotkeys.record !== 'Alt+Shift+K' && (await text(st, '#use-defaults')) === 'Restore defaults');

  // ----- shortcuts: refused clashes, keys that cannot be used
  const same = await st.evaluate((keys) => window.callmd.invoke('settings', { type: 'save', patch: { hotkeys: { record: keys.record, stop: keys.record } } }), KEYS);
  s = await status();
  check('UI-S11', 'the same keys for record and stop are refused, and both shortcuts keep working', /different shortcuts/.test(same.warning || '') && settings().hotkeys.stop === KEYS.stop && s.hotkeys_registered.record && s.hotkeys_registered.stop, same.warning);
  await st.click('#key-stop');
  await st.keyboard.press(KEYS.record.replace(/R$/, 'KeyR'));
  const clash = /different shortcuts/.test(await text(st, '#msg'));
  await st.keyboard.press('Escape');
  check('UI-S11b', 'pressing the record keys for stop says why before anything is saved', clash && settings().hotkeys.stop === KEYS.stop);
  await st.click('#key-record');
  await st.keyboard.press('Control+Alt+Backspace');
  const unusable = /can't be used/.test(await text(st, '#msg'));
  await st.keyboard.press('Escape');
  check('UI-S12', 'a key a shortcut cannot use says so', unusable, await text(st, '#msg'));

  // ----- screen shares
  await st.click('#share');
  await wait(400);
  const shown = (await status()).content_protected === false && settings().controls_in_screen_share === true;
  await st.click('#share');
  await wait(400);
  check('UI-S13', 'the screen share switch applies at once, both ways', shown && (await status()).content_protected === true && settings().controls_in_screen_share === false);

  // ----- Recording the screen follows the release switch (recorder/lib/release.json) and the computer. Off: Settings has no row
  // for it and no screen icon. On, on a Mac: a line on what the screen icon records, and the icon. On elsewhere: why there is no
  // window here, and no icon. Never a switch.
  const windowRow = await st.evaluate(() => ({ box: Boolean(document.getElementById('record-window')), hidden: document.getElementById('window-row').hidden, hint: document.getElementById('window-hint').textContent }));
  if (WINDOW_RECORDING && ON_MAC) {
    check('UI-S22', 'on a Mac Settings has no switch, and one line says the screen button chooses a display or one window', !windowRow.box && windowRow.hidden === false && windowRow.hint === 'Choose a display or one window with the screen button.', JSON.stringify(windowRow));
  } else if (WINDOW_RECORDING) {
    check('UI-S22', 'not on a Mac: Settings has no switch, and one line says recording a window works on macOS only', !windowRow.box && windowRow.hidden === false && windowRow.hint === `Recording a window works on macOS only for now. ${process.platform === 'win32' ? 'Call.md records the main display, or audio only if you choose that under Screen.' : 'Call.md records audio only.'}`, JSON.stringify(windowRow));
  } else {
    check('UI-S22', 'this release records audio only: Settings has no switch and no row about recording a window', !windowRow.box && windowRow.hidden === true && windowRow.hint === '', JSON.stringify(windowRow));
  }
  const iconHidden = await widget.evaluate(() => document.getElementById('ch-screen').hidden);
  if (WINDOW_RECORDING && (ON_MAC || process.platform === 'win32')) check('UI-W19', 'on Mac and Windows the controls show the screen icon', !iconHidden);
  else check('UI-W19', WINDOW_RECORDING ? 'on Linux the controls have no screen icon' : 'this release records audio only: the controls have no screen icon', iconHidden);

  // ----- the shortcuts: their own segment at the bottom of General; no tips about them
  const seg = await st.evaluate(() => {
    const cards = [...document.querySelectorAll('#tab-general .card')];
    return { head: (document.getElementById('shortcuts-head') || {}).textContent, last: Boolean(cards.at(-1) && cards.at(-1).querySelector('#key-record')), tips: Boolean(document.getElementById('tips')) };
  });
  check('UI-S14', 'General ends with the Shortcuts segment, and has no Shortcut tips switch', seg.head === 'Shortcuts' && seg.last && !seg.tips, JSON.stringify(seg));

  // ----- closing Settings mid-shortcut, and right after typing
  await st.click('#key-record');
  await wait(300);
  const paused = (await status()).hotkeys_registered;
  await closePage(st);
  const back = await until(async () => {
    const r = (await status()).hotkeys_registered;
    return r.record && r.stop ? r : null;
  }, 4000);
  check('UI-S15', 'closing Settings while a shortcut is being pressed brings both shortcuts back', !paused.record && !paused.stop && Boolean(back), JSON.stringify({ paused, back }));

  await request(ep, 'POST', '/settings', {});
  st = await page('settings.html');
  await until(() => st.evaluate(() => document.getElementById('coach-prompt').value.length > 0), 4000);
  await st.fill('#coach-prompt', 'QA: I run hiring interviews. Coach me on follow-up questions.');
  await closePage(st);
  const kept = await until(() => settings().coach_prompt === 'QA: I run hiring interviews. Coach me on follow-up questions.', 4000);
  check('UI-S16', 'a coach prompt typed right before closing Settings is saved', Boolean(kept), settings().coach_prompt);

  // ----- Pause cards and reminders, until tomorrow: Settings opened again still says so (not "For 1 hour").
  await request(ep, 'POST', '/settings', {});
  st = await page('settings.html');
  await until(() => st.evaluate(() => document.getElementById('meetings-dir').textContent.length > 0), 4000);
  await st.selectOption('#dnd', 'tomorrow');
  await until(() => settings().dnd_until > Date.now(), 4000);
  await closePage(st);
  await request(ep, 'POST', '/settings', {});
  st = await page('settings.html');
  const pausedRow = await until(async () => {
    const r = await st.evaluate(() => ({ value: document.getElementById('dnd').value, note: document.getElementById('dnd-note').textContent }));
    return r.value !== 'off' ? r : null;
  }, 4000);
  await st.selectOption('#dnd', 'off');
  await until(() => !(settings().dnd_until > Date.now()), 4000);
  await closePage(st);
  check('UI-S30', 'a pause until tomorrow still reads "Until tomorrow" when Settings is opened again', Boolean(pausedRow) && pausedRow.value === 'tomorrow' && /^Paused until /.test(pausedRow.note) && !(settings().dnd_until > Date.now()), JSON.stringify(pausedRow));

  // ----- signing out: Settings offers Sign in with VideoDB, still with no API key field
  await request(ep, 'POST', '/settings', {});
  st = await page('settings.html');
  await until(async () => (await text(st, '#auth')) === 'Sign out', 4000);
  await st.click('#auth');
  await until(async () => ((await status()).signed_in === false ? true : null), 4000);
  const signedOutAgain = await until(async () => { const r = await noKeyField(); return r.auth !== 'Sign out' ? r : null; }, 4000);
  check('UI-S17', 'signing out offers Sign in with VideoDB in Settings, and no API key field', Boolean(signedOutAgain) && !signedOutAgain.field && !signedOutAgain.words && (await status()).signed_in === false, JSON.stringify(signedOutAgain));
  await st.click('#tabbtn-general'); // somewhere else first
  await request(ep, 'POST', '/settings', { focus: 'apikey' });
  const backAtAccount = await until(() => st.evaluate(() => !document.getElementById('tab-account').hidden), 4000);
  check('UI-S18', 'an older settings command asking for the API key field opens the Account tab, with no key field', Boolean(backAtAccount) && !(await noKeyField()).field);

  // ----- Sign in while setup shows on the controls (the sign-in finished with a key through the control server): setup goes on.
  await widget.click('#main', { force: true });
  await until(async () => atConnectCard(await setupText()), 5000);
  const viaCli = await request(ep, 'POST', '/signin', { api_key: GOOD_KEY });
  const pastedIn = await until(async () => ((await status()).signed_in === true ? true : null), 8000);
  // Both permissions are granted. A second sign-in must go straight to Ready.
  const readyAgainAfterSignIn = await until(async () => (await setupText()).startsWith("You're ready"), 4000);
  const logAfter = fs.readFileSync(path.join(data, 'logs', 'recorder.log'), 'utf8');
  check('UI-W23', 'signing in while setup shows goes on to the next step, and the key is never logged', Boolean(viaCli) && Boolean(pastedIn) && readyAgainAfterSignIn && (await status()).signing_in === false && !logAfter.includes(GOOD_KEY), await setupText());
  // You're ready has no button: it closes by itself after a few seconds, and setup is saved as done.
  await widget.mouse.move(1, 1);
  const setupGone = await until(() => widget.evaluate(() => document.getElementById('panel').hidden || document.getElementById('setup').hidden), 14000);
  check('UI-W24', "signing in again goes straight to Ready without another assistant offer", readyAgainAfterSignIn && Boolean(setupGone) && settings().setup.done === true && settings().assistants.asked.count === 1 && !('connect' in settings()), JSON.stringify(settings().assistants));
  await request(ep, 'POST', '/signout', {});
  await until(async () => ((await status()).signed_in === false ? true : null), 4000);
  const afterOut = await until(async () => ((await setupText()).startsWith('Connect your VideoDB account') ? await widget.evaluate(() => !document.querySelector('#setup .su-head .close')) : null), 4000);
  check('UI-W43', 'signing out shows the Connect card at once, with no ×', afterOut === true, await setupText());

  // ----- dragging the controls anywhere: the bar follows the pointer, the window stays on screen, the
  // panel opens below the bar in the top half of the screen and above it in the bottom half, the bar stops at the
  // screen's edge, and at the drop it stays where it was let go, or lines up at one of the six places (bottom or top
  // left, centre, right; 24 points from the edges) when let go near it; the place is saved.
  {
    await widget.click('#more-btn', { force: true });
    await until(() => widget.evaluate(() => !document.getElementById('more').hidden), 3000);
    const where = () => widget.evaluate(() => {
      const r = document.getElementById('bar').getBoundingClientRect();
      const p = document.getElementById('panel').getBoundingClientRect();
      const cardFits = window.screenY + p.top >= screen.availTop && window.screenY + p.bottom <= screen.availTop + screen.availHeight &&
        window.screenX + p.left >= screen.availLeft && window.screenX + p.right <= screen.availLeft + screen.availWidth;
      return { cardFits, cardW: p.width, cardH: p.height, barX: Math.round(window.screenX + r.left), barY: Math.round(window.screenY + r.top), barW: Math.round(r.width), barH: Math.round(r.height), offX: Math.round(r.left + 12), offY: Math.round(r.top + 12), winY: window.screenY, winH: window.outerHeight, left: screen.availLeft, width: screen.availWidth, top: screen.availTop, height: screen.availHeight, below: document.getElementById('panel').classList.contains('below') };
    });
    const drag = (msg) => widget.evaluate((m) => window.callmd.send('widget', m), msg);
    const dragTo = async (ys, x = null) => {
      const from = await where();
      const steps = [];
      await drag({ type: 'drag', phase: 'start' });
      for (const y of ys) {
        await drag({ type: 'drag', phase: 'move', screenX: (x === null ? from.barX : Math.round(x)) + 12, screenY: Math.round(y) + 12, offsetX: from.offX, offsetY: from.offY });
        await new Promise((r) => setTimeout(r, 250));
        const w = await where();
        steps.push({ cardFits: w.cardFits, cardW: w.cardW, cardH: w.cardH, asked: Math.round(y), bar: w.barY, below: w.below, card: await widget.evaluate(() => !document.getElementById('panel').hidden && !document.getElementById('setup').hidden && document.getElementById('more').hidden), onScreen: w.winY >= w.top - 1 && w.winY + w.winH <= w.top + w.height + 1 });
      }
      await drag({ type: 'drag', phase: 'end' });
      await new Promise((r) => setTimeout(r, 550));
      return steps;
    };
    await wait(600); // Let the signed-out bar finish folding Ask away before measuring its centre.
    const start = await where();
    const t = start.top;
    const h = start.height;
    // Aim down the centre of this display. A long overshoot at a corner can land on another display.
    const centre = start.left + (start.width - start.barW) / 2;
    const down = await dragTo([t + h - 300, t + h - 120, t + h - start.barH - 2], centre);
    const atBottom = await where();
    // Sample the transition itself. Waiting for each move to settle misses a one-frame jump.
    const edge = t + 16 + 8 + Math.ceil(atBottom.cardH);
    await widget.evaluate(() => {
      const frames = window.__flipFrames = [];
      const sample = () => {
        if (!window.__flipFrames) return;
        const b = document.getElementById('bar').getBoundingClientRect();
        const below = document.getElementById('panel').classList.contains('below');
        const clear = [...document.querySelectorAll('.fade-copy')].every((copy) => {
          const r = copy.getBoundingClientRect();
          return (r.bottom <= b.top || r.top >= b.bottom) && !copy.querySelector('.msg[hidden]')?.offsetHeight;
        });
        frames.push({ y: window.screenY + b.top, win: window.screenY, height: innerHeight, below, clear });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    const up = await dragTo([edge + 2, edge - 2, t + 60, t + 2]);
    const frames = await widget.evaluate(() => {
      const seen = window.__flipFrames;
      delete window.__flipFrames;
      return seen;
    });
    const turn = frames.findIndex((f) => f.below);
    const crossing = frames.slice(turn - 1, turn + 2);
    check('UI-W48b', 'the grip follows the pointer across the flip and the outgoing card stays clear of the bar',
      turn > 0 && crossing.length === 3 && crossing.every((f) => Math.abs(f.y - (f.below ? edge - 2 : edge + 2)) <= 1) &&
        frames.slice(turn).every((f) => f.clear && f.below && f.win === crossing[0].win && f.height === crossing[0].height),
      JSON.stringify({ crossing, overlap: frames.find((f) => !f.clear) }));
    const atTop = await where();
    const saved = (settings().widget || {}).anchor;
    const steps = [...down, ...up];
    const followed = [down[0], down[1], up[0], up[1]].every((x) => Math.abs(x.bar - x.asked) <= 2);
    const edges = down[2].bar + atBottom.barH <= t + h - 15 && down[2].bar >= t + h - atBottom.barH - 20 && up.at(-1).bar >= t + 15 && up.at(-1).bar <= t + 20;
    const sides = !atBottom.below && atTop.below;
    check('UI-W48', 'dragging closes the list and flips the setup card once before the edge without resizing it', !up[0].below && up.slice(1).every((x) => x.below) &&
      up.every((x) => x.card && x.cardFits && x.cardW === atBottom.cardW && x.cardH === atBottom.cardH) && atTop.cardFits && atTop.cardH === atBottom.cardH && sides, JSON.stringify(steps));
    // Let go, it settles 24 points from the edge it was dropped at: the bottom centre, then the top centre.
    const centred = (w) => Math.abs(w.barX + w.barW / 2 - (w.left + w.width / 2)) <= 2;
    const snapped = Math.abs(t + h - (atBottom.barY + atBottom.barH) - 24) <= 2 && centred(atBottom) && Math.abs(atTop.barY - (t + 24)) <= 2 && centred(atTop);
    const savedDock = Boolean(saved) && Boolean(saved.dock) && saved.dock.h === 'center' && saved.dock.v === 'top';
    check('UI-W30', 'the controls drag anywhere: the bar follows the pointer and stops at the screen edges, the window stays on screen, the card settles above the bar at the bottom and below it at the top, and the place it settles at is saved', followed && edges && sides && snapped && steps.every((x) => x.onScreen) && savedDock && Math.abs(saved.bottom - (atTop.barY + atTop.barH + 16)) <= 2, JSON.stringify({ screen: { top: t, height: h }, start, steps, atBottom, atTop, saved }));
    // Let go away from the six places it stays exactly where it was dropped; let go near one, it lines up there.
    await dragTo([t + h - 260], start.left + 200);
    const free = await where();
    const freeSaved = (settings().widget || {}).anchor;
    await dragTo([t + h - 24 - free.barH - 20], start.left + 40);
    const bottomLeft = await where();
    const leftSaved = (settings().widget || {}).anchor;
    check(
      'UI-W32',
      'dropped away from the corners and edges the bar stays where it was let go; dropped near the bottom left it lines up there, 24 points from both edges, and each place is saved',
      Math.abs(free.barX - (start.left + 200)) <= 2 && Math.abs(free.barY - (t + h - 260)) <= 2 && freeSaved && !freeSaved.dock &&
        bottomLeft.barX - bottomLeft.left === 24 && t + h - (bottomLeft.barY + bottomLeft.barH) === 24 && !bottomLeft.below && leftSaved && leftSaved.dock && leftSaved.dock.h === 'left' && leftSaved.dock.v === 'bottom',
      JSON.stringify({ free, freeSaved, bottomLeft, leftSaved })
    );
    await dragTo([start.barY], start.barX);
    const back = await where();
    // They start parked at the top left as an earlier version saved it (16 points in, settings.json above); dragged
    // back there, they settle at the top left place, 24 points from both edges.
    const nearStart = start.barY - start.top < start.height / 2 ? back.barY - back.top : back.top + back.height - (back.barY + back.barH);
    const sideStart = start.barX - start.left < start.width / 3 ? back.barX - back.left : start.barX + start.barW > start.left + (2 * start.width) / 3 ? back.left + back.width - (back.barX + back.barW) : 24;
    check('UI-W31', 'dragged back, the controls settle at the place nearest where they started', Math.abs(back.barY - start.barY) <= 10 && Math.abs(nearStart - 24) <= 2 && Math.abs(sideStart - 24) <= 2 && back.below === start.below, JSON.stringify({ back, start }));

    // UI-W59: the ⋮ list opens on its final side in its first painted frame and never switches. After a drag the window's
    // top stays put and it grows downwards as the list opens from nothing; a list pinned to the window's bottom then
    // showed below the bar for a few frames before jumping above it. Dropped around the middle, coming from the top
    // edge and from the bottom edge (so both sides are held there), with the Connect card open and with nothing open.
    if (await widget.evaluate(() => !document.getElementById('more').hidden)) await widget.click('#more-btn', { force: true });
    await until(() => widget.evaluate(() => document.getElementById('more').hidden), 3000);
    const openFrames = async () => {
      await widget.evaluate(() => {
        const seen = (window.__moreFrames = []);
        const sample = () => {
          if (!window.__moreFrames) return;
          const p = document.getElementById('panel');
          const b = document.getElementById('bar').getBoundingClientRect();
          const r = p.getBoundingClientRect();
          const shown = !p.hidden && !document.getElementById('more').hidden && Number(getComputedStyle(p).opacity) > 0;
          seen.push({ shown, side: !shown ? null : r.bottom <= b.top + 1 ? 'above' : r.top >= b.bottom - 1 ? 'below' : 'over', top: Math.round(r.top), barTop: Math.round(b.top), winH: innerHeight });
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await widget.click('#more-btn', { force: true });
      await wait(900); // the open (0.16 s), its size easing and the 250 ms render tick, with room to spare
      const frames = await widget.evaluate(() => {
        const seen = window.__moreFrames;
        delete window.__moreFrames;
        return seen;
      });
      await widget.click('#more-btn', { force: true });
      await until(() => widget.evaluate(() => document.getElementById('more').hidden), 3000);
      await wait(300);
      const from = frames.findIndex((f) => f.shown);
      const sides = from < 0 ? [] : frames.slice(from).map((f) => f.side);
      return { sides: [...new Set(sides)], steady: sides.length > 0 && sides.every((s) => s === sides[0]) && sides[0] !== 'over', grew: frames.some((f) => f.winH !== frames[0].winH), first: frames[from] || null };
    };
    const sweep = async (label) => {
      const runs = [];
      for (const edgeY of [t + 2, t + h - start.barH - 2]) {
        for (const k of [-0.15, -0.05, 0.05, 0.15]) {
          const y = Math.round(t + h / 2 + k * h - start.barH / 2);
          await dragTo([edgeY, y], centre);
          const run = await openFrames();
          runs.push({ label, from: edgeY === t + 2 ? 'top' : 'bottom', y, ...run });
        }
      }
      return runs;
    };
    const withCard = await sweep('card');
    await request(ep, 'POST', '/signin', { api_key: GOOD_KEY });
    await until(async () => ((await status()).signed_in === true ? true : null), 8000);
    await widget.mouse.move(1, 1);
    const noCard = await until(() => widget.evaluate(() => document.getElementById('panel').hidden), 15000);
    const without = noCard ? await sweep('none') : [];
    await request(ep, 'POST', '/signout', {});
    await until(async () => ((await status()).signed_in === false ? true : null), 4000);
    await until(async () => atConnectCard(await setupText()), 4000);
    const runs = [...withCard, ...without];
    check('UI-W59', 'the ⋮ list opens on its final side in its first frame and never switches, around the middle of the screen, with a card open and with none',
      Boolean(noCard) && runs.length === 16 && runs.every((r) => r.steady) && without.some((r) => r.grew),
      JSON.stringify({ noCard, bad: runs.filter((r) => !r.steady), grew: without.filter((r) => r.grew).length, sides: runs.map((r) => `${r.label}/${r.from}/${r.y}:${r.sides.join('>')}`) }));
    await dragTo([start.barY], start.barX);
    if (await widget.evaluate(() => !document.getElementById('more').hidden)) await widget.click('#more-btn', { force: true });
    await until(() => widget.evaluate(() => document.getElementById('more').hidden), 3000);
  }

  // Hide is in the ⋮ options list.
  const hideFromList = async () => {
    await widget.click('#more-btn', { force: true });
    await until(() => widget.evaluate(() => !document.getElementById('more').hidden), 3000);
    await widget.click('#more .mi:has-text("Hide controls")', { force: true });
  };
  await hideFromList();
  await wait(400);
  s = await status();
  check('UI-W02', 'Hide controls in the options list hides the controls', s.widget_visible === false);
  await request(ep, 'POST', '/show', {});
  s = await status();
  check('UI-W03', 'Show floating controls brings them back', s.widget_visible === true);

  await hideFromList();
  await wait(300);
  fs.unlinkSync(path.join(data, 'recorder.json')); // removed as stale by mistake: the next opening puts it back
  const second = launch();
  await new Promise((r) => second.on('exit', r));
  await wait(800);
  s = await status();
  check('UI-W04', 'opening Call.md again shows the controls', s.widget_visible === true);
  const rewritten = fs.existsSync(path.join(data, 'recorder.json')) && JSON.parse(fs.readFileSync(path.join(data, 'recorder.json'), 'utf8'));
  check('UI-W17', 'opening Call.md again writes a missing recorder.json back', Boolean(rewritten) && rewritten.pid === pointer.pid && rewritten.port === pointer.port);
  await browser.close().catch(() => {});
} catch (error) {
  failed += 1;
  console.log(`FAIL  app check stopped: ${error && error.stack ? error.stack : error}`);
} finally {
  await closeApp(app, ep);
}

// ----- Telling people you record, in an app of its own that can start a recording on Linux: the
// recorder records as if on a Mac (CALL_MD_QA_PLATFORM, development only), with the stand-ins for the
// VideoDB SDK and the capture program that the recorder tests use. The clipboard is read back by a
// second Electron process on the same display, so the check sees what other apps would paste.
const HELPERS = path.join(ROOT, 'recorder', 'test', 'helpers.js');
const dataC = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-app-consent-'));
const RUNTIMEC = path.join(dataC, 'runtime-qa');
const sdkC = path.join(RUNTIMEC, 'node_modules', 'videodb');
fs.mkdirSync(sdkC, { recursive: true });
fs.writeFileSync(path.join(sdkC, 'package.json'), JSON.stringify({ name: 'videodb', version: '0.0.0-qa', exports: { '.': './index.js', './capture': './capture.js' } }));
const keepMeetings = `const keep = process.env.CALL_MD_MEETINGS_DIR;\nconst helpers = require(${JSON.stringify(HELPERS)});\nprocess.env.CALL_MD_MEETINGS_DIR = keep;\n`;
// Words for the live transcript: each line the check writes to this file arrives as VideoDB would send it, on the
// connection that transcribes the microphone ("me") or the computer's audio ("them"), as its start named (transcriptOn).
const FEED = path.join(dataC, 'qa-captions.jsonl');
const feederOf = (file) => `const fs = require('fs');
const fake = helpers.fakeSdk();
let fed = 0;
setInterval(() => {
  let lines = [];
  try { lines = fs.readFileSync(${JSON.stringify(file)}, 'utf8').split('\\n').filter(Boolean); } catch { return; }
  for (; fed < lines.length; fed += 1) {
    const c = JSON.parse(lines[fed]);
    const ws = fake.state.sockets.find((w) => w.connectionId === c.ws);
    const now = Date.now() / 1000;
    if (ws) ws.push({ channel: 'transcript', data: { text: c.text, is_final: c.final !== false, start: now, end: now + (c.sec > 0 ? c.sec : 1), ...(c.speaker ? { speaker: c.speaker } : {}) } });
  }
}, 150).unref();
module.exports = fake.sdk;
`;
fs.writeFileSync(path.join(sdkC, 'index.js'), `// The app check's stand-in for the VideoDB SDK.\n${keepMeetings}${feederOf(FEED)}`);
// sec: how long the line took to say (1 s unless given), so a long stretch of talk can be fed at once.
const sayTo = (file) => (src, text, { final = true, speaker, sec } = {}) => fs.appendFileSync(file, `${JSON.stringify({ src, text, final, speaker, sec, ws: transcriptOn[src === 'me' ? 'rts-mic' : 'rts-sys'] })}\n`);
const say = sayTo(FEED);
fs.writeFileSync(path.join(sdkC, 'capture.js'), `// The app check's stand-in for the capture program.\n${keepMeetings}module.exports = { CaptureClient: helpers.FakeCaptureClient };\n`);
const READ_CLIPBOARD = path.join(dataC, 'read-clipboard.js');
fs.writeFileSync(
  READ_CLIPBOARD,
  `const { app, clipboard } = require('electron');\napp.setPath('userData', ${JSON.stringify(path.join(dataC, 'reader'))});\napp.whenReady().then(() => { process.stdout.write(JSON.stringify({ text: clipboard.readText() })); app.quit(); });\n`
);
/** What another app would paste now, read through Electron's clipboard in a process of its own. */
const pasted = () =>
  new Promise((resolve) => {
    const reader = spawn(ELECTRON, ['--no-sandbox', READ_CLIPBOARD], { env: process.env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    reader.stdout.on('data', (c) => (out += c));
    const timer = setTimeout(() => reader.kill(), 20_000);
    reader.on('exit', () => {
      clearTimeout(timer);
      const m = /\{"text":.*\}/s.exec(out);
      resolve(m ? JSON.parse(m[0]).text : null);
    });
  });
fs.writeFileSync(path.join(dataC, 'settings.json'), JSON.stringify({ signin_prompted: true, show_tips: false, auth: { issuer: `http://127.0.0.1:${hang.address().port}`, api_base: `http://127.0.0.1:${api.address().port}` } }));
const settingsC = () => JSON.parse(fs.readFileSync(path.join(dataC, 'settings.json'), 'utf8'));
const PORTC = await freePort();
const envC = { ...env, CALL_MD_MEETINGS_DIR: path.join(dataC, 'Call.md'), CALL_MD_APPS_DIR: path.join(dataC, 'Applications'), CALL_MD_QA_PLATFORM: 'darwin' };
// A fresh install with no assistant apps: the setup choice still opens Claude on the web.
const dataAI = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-app-setup-'));
const portAI = await freePort();
const fileAI = path.join(dataAI, 'settings.json');
fs.writeFileSync(fileAI, JSON.stringify({ auth: settingsC().auth, assistants: { chatgpt: 'setup' } }));
const envAI = { ...envC, CALL_MD_MEETINGS_DIR: path.join(dataAI, 'Call.md'), CALL_MD_ASSISTANT_APPS: '', CALL_MD_AGENT_PROGRAMS: '', CALL_MD_AGENTS_HOME: dataAI, CODEX_HOME: path.join(dataAI, '.codex') };
const appAI = spawn(ELECTRON, ['--no-sandbox', `--remote-debugging-port=${portAI}`, '--memory-credentials', path.join(ROOT, 'recorder', 'main.js'), `--data-dir=${dataAI}`, `--runtime=${RUNTIMEC}`], { stdio: 'ignore', env: envAI });
let epAI;
try {
  epAI = await until(() => recorderEndpoint(dataAI), 30000);
  const browserAI = await chromium.connectOverCDP(`http://127.0.0.1:${portAI}`);
  const widget = await until(() => browserAI.contexts().flatMap((c) => c.pages()).find((p) => p.url().endsWith('widget.html')));
  const assistants = () => JSON.parse(fs.readFileSync(fileAI, 'utf8')).assistants;
  const click = (selector) => widget.click(`#setup ${selector}`, { timeout: 6000 });
  await request(epAI, 'POST', '/signin', { api_key: GOOD_KEY });
  await widget.locator('#setup .su-choice').first().waitFor();
  check('UI-W59', 'a ready ChatGPT account still offers both apps without choosing or enabling auto-open',
    !assistants().default && !assistants().open_during && (await widget.locator('#setup .su-choice').allTextContents()).join('|') === 'Claude|ChatGPT');
  await click('.su-choice:has-text("Claude")');
  const chosen = await until(() => assistants().default === 'claude');
  await click('.su-steps button:has-text("Open")');
  const opened = await until(() => widget.locator('#setup .su-steps .ok').isVisible());
  check('UI-W55', 'choosing Claude sets the default and Open alone does not mark it set up', chosen && opened && !assistants().claude);
  await click(`.su-steps button:has-text("I've done it")`);
  const done = await widget.locator('#setup .su-row button').allTextContents();
  check('UI-W58', 'the set-up card offers Try it, and Later is on the ×', done.join('|') === 'Try it' && await widget.locator('#setup .close.skip').getAttribute('aria-label') === 'Later' && await widget.locator('#setup .su-row .primary').innerText() === 'Try it');
  await click('button:has-text("Try it")');
  const ready = await until(() => widget.locator('#setup .su-text').filter({ hasText: "You're ready" }).isVisible());
  const web = await until(() => fs.readFileSync(path.join(dataAI, 'logs', 'recorder.log'), 'utf8').split('\n').some((line) => line.includes('a chat would open here') && line.includes('"assistant":"claude"') && line.includes('"opens":"web"')));
  check('UI-W56', 'confirming Claude and trying it opens the web chat with no app installed and advances to Ready', ready && web && assistants().claude === 'setup' && assistants().asked.count === 1);
  // First recording on this profile, with no saved bar choice or full-bar override.
  await request(epAI, 'POST', '/start', { title: 'QA first recording' });
  await widget.mouse.move(1, 1);
  const small = await until(() => widget.evaluate(() => state.status === 'recording' && document.querySelector('#bar[data-size="small"]:not([data-changing])') !== null), 10_000);
  check('UI-MN13', 'a fresh profile shrinks to the small bar on its first recording', small && !JSON.parse(fs.readFileSync(fileAI, 'utf8')).minimise_bar_chosen);
  const sideOpened = browserAI.contexts().some(c => c.pages().some(p => p.url().endsWith('sidepanel.html')));
  check('UI-MN15', 'automatic shrink hides the inline transcript without opening a window',
    small && await widget.isHidden('#tx') && !sideOpened && !JSON.parse(fs.readFileSync(fileAI, 'utf8')).transcript.popped);
  await request(epAI, 'POST', '/stop', {}, 30_000);
  await browserAI.close();
} catch (error) {
  failed += 1;
  console.log(`FAIL  assistant setup stopped: ${error}`);
} finally {
  await closeApp(appAI, epAI);
}

// Hold the full bar for the consent and tooltip checks until UI-MN01 exercises manual minimising.
const appC = spawn(ELECTRON, ['--no-sandbox', `--remote-debugging-port=${PORTC}`, '--memory-credentials', path.join(ROOT, 'recorder', 'main.js'), `--data-dir=${dataC}`, `--runtime=${RUNTIMEC}`], { stdio: 'ignore', env: { ...envC, CALL_MD_QA_FULL_BAR: '1' } });
let epC = null;
try {
  for (let i = 0; i < 60 && !(epC = recorderEndpoint(dataC)); i += 1) await wait(500);
  if (!epC) throw new Error('the consent app did not start');
  const statusC = () => request(epC, 'GET', '/status');
  const signed = await request(epC, 'POST', '/signin', { api_key: GOOD_KEY });
  if (!signed || signed.ok === false) throw new Error(`the consent app could not sign in: ${JSON.stringify(signed)}`);
  const browserC = await chromium.connectOverCDP(`http://127.0.0.1:${PORTC}`);
  const pagesC = () => browserC.contexts().flatMap((c) => c.pages());
  const pageC = (name) => until(() => pagesC().find((p) => !p.isClosed() && p.url().endsWith(name)), 6000).then(tabbed);
  const w = await pageC('widget.html');
  const closePageC = async (p) => {
    const closed = p.waitForEvent('close', { timeout: 5000 }).catch(() => {});
    await p.evaluate(() => window.close()).catch(() => {});
    await closed;
  };

  // This app records as if on a Mac, as the release ships. With recording a window switched off, nothing shows about it;
  // with it on, Settings says what the screen icon does and the controls have the icon.
  await request(epC, 'POST', '/settings', {});
  const setC = await pageC('settings.html');
  await until(() => setC.evaluate(() => document.getElementById('meetings-dir').textContent.length > 0), 4000);
  check('UI-MN14', 'Minimise the bar while recording is checked by default in General', await setC.locator('#minimise-bar').isChecked());
  const macRow = await setC.evaluate(() => ({ hidden: document.getElementById('window-row').hidden, hint: document.getElementById('window-hint').textContent }));
  const iconHidden = await w.evaluate(() => document.getElementById('ch-screen').hidden);
  if (WINDOW_RECORDING) {
    check('UI-S24', 'on a Mac, as shipped: Settings says what the screen button does', macRow.hidden === false && macRow.hint === 'Choose a display or one window with the screen button.', JSON.stringify(macRow));
    check('UI-W20', 'on a Mac, as shipped: the controls have the screen icon', iconHidden === false);
  } else {
    check('UI-S24', 'on a Mac, as shipped: Settings has no row about recording a window', macRow.hidden === true && macRow.hint === '', JSON.stringify(macRow));
    check('UI-W20', 'on a Mac, as shipped: the controls have no screen icon', iconHidden);
  }
  // No test build tag anywhere, and no API key, even on servers other than production.
  const testBuild = await setC.evaluate(() => ({ card: Boolean(document.getElementById('test-build')), text: document.body.textContent }));
  check('UI-S25', 'Settings has no test build tag and no API key, on other servers too', !testBuild.card && !/test build/i.test(testBuild.text) && !/API key/i.test(testBuild.text), JSON.stringify({ card: testBuild.card }));
  await closePageC(setC);
  const card = () =>
    w.evaluate(() => {
      const panel = document.getElementById('panel');
      const msg = document.getElementById('msg');
      const shown = !panel.hidden && !msg.hidden && panel.dataset.kind === 'notice';
      const copy = document.querySelector('#msg-actions button');
      return {
        shown,
        text: shown ? document.getElementById('msg-text').textContent : null,
        actions: shown ? document.getElementById('msg-actions').textContent : null,
        copyTitle: shown && copy ? copy.dataset.tip : null, // what its tooltip says
        copySystemTitle: shown && copy ? copy.hasAttribute('title') : null,
        closable: shown && !document.getElementById('msg-close').hidden,
      };
    });
  const recording = () => until(async () => ((await statusC()).status === 'recording' ? true : null), 10_000);
  const idle = () => until(async () => ((await statusC()).status === 'idle' ? true : null), 20_000);

  // Settings: the switch and the choice are there, with their defaults, and save at once.
  await request(epC, 'POST', '/settings', {});
  let stC = await pageC('settings.html');
  await until(() => stC.evaluate(() => document.getElementById('meetings-dir').textContent.length > 0), 4000);
  const rows = await stC.evaluate(() => ({
    notice: document.querySelector('label[for="notice"]').firstChild.textContent,
    noticeOn: document.getElementById('notice').checked,
    invite: document.querySelector('label[for="invite-note"]').firstChild.textContent,
    inviteValue: document.getElementById('invite-note').value,
    choices: [...document.getElementById('invite-note').options].map((o) => o.textContent),
  }));
  check(
    'UI-C01',
    'Settings has "Remind me to tell people I\'m recording", on, and "Note in calendar invites": Ask each time or Never, set to Ask each time',
    rows.notice === "Remind me to tell people I'm recording" && rows.noticeOn && rows.invite === 'Note in calendar invites' && rows.inviteValue === 'ask' && rows.choices.join('|') === 'Ask each time|Never',
    JSON.stringify(rows)
  );
  await stC.selectOption('#invite-note', 'never');
  await wait(400);
  const neverSaved = settingsC().invite_note === 'never' && (await stC.textContent('#msg')).includes('Saved');
  await stC.selectOption('#invite-note', 'ask');
  await wait(400);
  check('UI-C02', '"Note in calendar invites" saves at once, both ways', neverSaved && settingsC().invite_note === 'ask');
  await closePageC(stC);

  // Tooltips on the controls: Call.md's own, never the system's. The pointer is moved as the page hears it: the
  // same mousemove its hover is drawn from (the window lets clicks through, so :hover is not what it goes by).
  const pointAt = (sel, afterMs = 0) =>
    w.evaluate(
      async ([s, ms]) => {
        if (s) {
          const el = document.querySelector(s);
          const r = el.getBoundingClientRect();
          el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
        } else document.dispatchEvent(new MouseEvent('mouseleave'));
        if (ms) await new Promise((done) => setTimeout(done, ms));
        const t = document.getElementById('tip');
        const k = document.getElementById('tip-keys');
        const r = t.getBoundingClientRect();
        const b = s ? document.querySelector(s).getBoundingClientRect() : null;
        const arrow = r.left + parseFloat(t.style.getPropertyValue('--ax') || '0');
        return {
          shown: t.classList.contains('show'),
          text: document.getElementById('tip-text').textContent,
          keys: k.hidden ? '' : k.textContent,
          whole: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
          onButton: Boolean(b) && arrow >= b.left && arrow <= b.right && (r.bottom <= b.top || r.top >= b.bottom),
          font: getComputedStyle(t).fontFamily.split(',')[0].replace(/"/g, ''),
        };
      },
      [sel, afterMs]
    );
  await pointAt(null, 400); // nothing showing, and no tooltip a moment ago
  const keysC = await w.evaluate(() => state.keys);
  // The key chip shows a Mac shortcut's symbols alone ("⌥⇧C (Option+Shift+C)" is "⌥⇧C"), other systems' words whole.
  const chipOf = (k) => { const m = /^(\S+) \(([^()]+)\)$/.exec(String(k || '')); return m ? m[1] : String(k || ''); };
  const early = await pointAt('#main', 380); // not yet: it waits 400 ms
  const rested = await pointAt('#main', 120); // half a second in all: past the 400 ms rest, fading in
  check(
    'UI-T01',
    'resting the pointer on Record shows its tooltip with the shortcut in the key chip, after a moment and not before',
    !early.shown && rested.shown && rested.text === 'Record' && Boolean(keysC.record) && rested.keys === chipOf(keysC.record) && rested.whole && rested.onButton && rested.font === 'Figtree',
    JSON.stringify({ early, rested, keys: keysC })
  );
  const next = await pointAt('#more-btn');
  const back = await pointAt('#main');
  check('UI-T02', 'moving to the next button shows its tooltip at once', next.shown && next.text === 'Options' && next.keys === '' && next.onButton && back.shown && back.text === 'Record', JSON.stringify({ next, back }));
  await pointAt('#more-btn');
  await w.click('#more-btn', { force: true }); // the ⋮ list opens
  const clicked = await pointAt('#more-btn');
  const underList = await pointAt('#main', 600);
  await w.click('#more-btn', { force: true }); // and closes
  const stillAway = await pointAt('#more-btn', 600);
  await pointAt(null, 400);
  const again = await pointAt('#more-btn', 500);
  await pointAt(null, 400);
  check(
    'UI-T03',
    'a click hides the tooltip at once, none shows while the ⋮ list is open, and it stays away until the pointer comes back',
    !clicked.shown && !underList.shown && !stillAway.shown && again.shown && again.text === 'Options',
    JSON.stringify({ clicked, underList, stillAway, again })
  );
  const named = await w.evaluate(() => ({
    titled: [...document.querySelectorAll('#bar [title], #msg-close[title], #pick-close[title]')].map((e) => e.id || e.className),
    unnamed: [...document.querySelectorAll('#bar button')].filter((e) => !(e.getAttribute('aria-label') || '').trim()).map((e) => e.id || e.className),
    untipped: [...document.querySelectorAll('#bar button')].filter((e) => !(e.dataset.tip || '').trim()).map((e) => e.id || e.className),
    buttons: document.querySelectorAll('#bar button').length,
  }));
  check('UI-T04', "no button on the bar has the system's tooltip, and each has a name and a tooltip of ours", named.buttons >= 5 && named.titled.length === 0 && named.unnamed.length === 0 && named.untipped.length === 0, JSON.stringify(named));
  // The tooltip fades in briefly and rises; with Reduce Motion it only fades. The shortcut is in this system's form:
  // "Record ⌥⇧C" on a Mac, "Record Ctrl+Alt+Shift+C" on Windows and Linux.
  const motion = () => w.evaluate(() => {
    const cs = getComputedStyle(document.getElementById('tip'));
    return { props: cs.transitionProperty, ms: Math.max(...cs.transitionDuration.split(',').map((d) => parseFloat(d) * (d.trim().endsWith('ms') ? 1 : 1000))), transform: cs.transform };
  });
  await pointAt(null, 400);
  const fadeIn = await motion();
  await w.emulateMedia({ reducedMotion: 'reduce' });
  const still = await motion();
  await w.emulateMedia({ reducedMotion: null });
  const recordSays = await pointAt('#main', 500);
  await pointAt(null, 400);
  check(
    'UI-T06',
    'the tooltip fades in within about a tenth of a second and rises; with Reduce Motion it only fades; Record says its shortcut in this system\'s form',
    /opacity/.test(fadeIn.props) && /transform/.test(fadeIn.props) && fadeIn.ms > 0 && fadeIn.ms <= 200 && still.props === 'opacity' && still.ms > 0 && still.ms <= 200 && still.transform === 'none' &&
      `${recordSays.text} ${recordSays.keys}` === (ON_MAC ? 'Record ⌥⇧C' : 'Record Ctrl+Alt+Shift+C'),
    JSON.stringify({ fadeIn, still, recordSays })
  );

  // A recording starts: the card, then Copy fills the clipboard.
  const offeredAI = await w.locator('#setup .su-choice').first().isVisible();
  const started = await request(epC, 'POST', '/start', { title: 'QA consent call' });
  const live = await recording();
  const setupHidden = await until(() => w.locator('#setup').isHidden());
  check('UI-W57', 'recording starts from the assistant choice and puts setup away', offeredAI && live && setupHidden && settingsC().assistants.setup_offered);
  const shownCard = await until(async () => {
    const c = await card();
    return c.shown ? c : null;
  }, 6000);
  check(
    'UI-C03',
    'a recording starts: the controls show "Let people know you\'re recording" with Copy and an x',
    started.ok === true && Boolean(live) && Boolean(shownCard) && shownCard.text === "Let people know you're recording" && shownCard.actions === 'Copy' && shownCard.closable && shownCard.copyTitle.includes("I'm recording this call with Call.md for notes.") && shownCard.copySystemTitle === false,
    JSON.stringify(shownCard)
  );
  await w.click('#msg-actions button:has-text("Copy")', { force: true });
  const copied = await until(async () => ((await card()).text === 'Copied' ? true : null), 3000);
  const onClipboard = await pasted();
  check('UI-C04', 'Copy puts exactly the line on the clipboard, and the card says Copied', Boolean(copied) && onClipboard === "I'm recording this call with Call.md for notes.", JSON.stringify(onClipboard));
  const gone = await until(async () => (!(await card()).shown ? true : null), 4000);
  check('UI-C05', '"Copied" goes after a moment', Boolean(gone));
  // During the recording: Pause and Stop each say their shortcut, and Stop's shows at once after Pause's.
  await pointAt(null, 400);
  const pauseTip = await pointAt('#main', 500);
  const stopTip = await pointAt('#stop');
  const leftTip = await pointAt(null, 200);
  check(
    'UI-T05',
    'while recording, Pause shows its shortcut, moving to Stop shows Stop with its own at once, and it goes when the pointer leaves',
    pauseTip.shown && pauseTip.text === 'Pause' && pauseTip.keys === chipOf(keysC.record) && stopTip.shown && stopTip.text === 'Stop' && Boolean(keysC.stop) && stopTip.keys === chipOf(keysC.stop).replace(/\+Period$/, '+.') && stopTip.keys === (ON_MAC ? '⌥⇧.' : 'Ctrl+Alt+Shift+.') && stopTip.whole && stopTip.onButton && !leftTip.shown,
    JSON.stringify({ pauseTip, stopTip, leftTip })
  );

  // ----- The live transcript (UI-TX): a panel above the bar, grouped by speaker; waiting for the other side; resize,
  // read back, pin, and the side panel. The words come through the stand-in's live connections (FEED).
  const tx = () =>
    w.evaluate(() => {
      const box = document.getElementById('tx');
      const body = document.getElementById('txb');
      const r = box.getBoundingClientRect();
      const b = document.getElementById('bar').getBoundingClientRect();
      return {
        shown: !box.hidden && box.classList.contains('show'),
        height: Math.round(box.offsetHeight),
        aboveBar: r.bottom <= b.top,
        groups: [...box.querySelectorAll('.grp')].map((g) => `${g.querySelector('.who').textContent}: ${[...g.querySelectorAll('.ut')].map((u) => u.textContent.trim()).join(' / ')}`),
        note: (box.querySelector('.note-row') || {}).textContent || '',
        pins: [...box.querySelectorAll('.ut .pin')].length,
        atEnd: body.scrollHeight - body.scrollTop - body.clientHeight < 8,
        behind: box.classList.contains('behind'),
        scrollTop: Math.round(body.scrollTop),
        barTop: Math.round(b.top + window.screenY),
      };
    });
  const txFirst = await until(async () => {
    const t = await tx();
    return t.shown ? t : null;
  }, 6000);
  say('me', 'Hello, can you hear me?');
  const waiting = await until(async () => {
    const t = await tx();
    return t.note === 'Waiting to hear them…' ? t : null;
  }, 5000);
  // One line at a time, each once the one before is on screen: the two sides come on connections of their own.
  const sayShown = async (src, text, speaker) => {
    say(src, text, { speaker });
    return until(async () => ((await tx()).groups.join('|').includes(text) ? true : null), 4000);
  };
  await sayShown('them', 'Yes, loud and clear.', 'A');
  await sayShown('them', 'Shall we start with the budget?', 'A');
  await sayShown('me', 'Sure.');
  const grouped = await until(async () => {
    const t = await tx();
    return t.groups.length >= 3 && !t.note ? t : null;
  }, 5000);
  check(
    'UI-TX00',
    'while recording, the live transcript shows above the bar, lines in a row from one speaker under one name (You, then the person), and "Waiting to hear them…" until their words arrive',
    Boolean(txFirst) && txFirst.aboveBar && Boolean(waiting) && Boolean(grouped) && grouped.groups.slice(-3).join('|') === 'You: Hello, can you hear me?|Speaker A: Yes, loud and clear. / Shall we start with the budget?|You: Sure.',
    JSON.stringify({ txFirst, waiting, grouped })
  );

  // Resize: the handle on the top edge, dragged up 120 points; the bar stays where it is, and the height is saved.
  const drag = (sel, dy, steps = 6) =>
    w.evaluate(
      async ([s, d, n]) => {
        const el = document.querySelector(s);
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const ev = (type, k) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, isPrimary: true, clientX: x, clientY: y + k, screenX: x + window.screenX, screenY: y + k + window.screenY }));
        ev('pointerdown', 0);
        for (let i = 1; i <= n; i += 1) {
          ev('pointermove', (d * i) / n);
          await new Promise((done) => setTimeout(done, 30));
        }
        ev('pointerup', d);
        await new Promise((done) => setTimeout(done, 300));
      },
      [sel, dy, steps]
    );
  const beforeResize = await tx();
  await drag('#tx-grip', -120);
  const saved = await until(() => (Number((settingsC().transcript || {}).height) > beforeResize.height ? settingsC().transcript.height : null), 3000);
  const afterResize = await until(async () => {
    const t = await tx();
    return t.height === saved ? t : null;
  }, 3000);
  check(
    'UI-TX01',
    "dragging the transcript's top edge makes it taller (at most 45% of the screen), the bar stays put, and the height is remembered",
    Boolean(saved) && Boolean(afterResize) && afterResize.height > beforeResize.height && afterResize.height <= Math.round((await w.evaluate(() => screen.height)) * 0.45) + 1 && Math.abs(afterResize.barTop - beforeResize.barTop) <= 2,
    JSON.stringify({ before: beforeResize.height, after: afterResize && afterResize.height, saved, bar: [beforeResize.barTop, afterResize && afterResize.barTop] })
  );

  // Read back: with the pointer on it, it holds still while new lines come; "Live ↓" shows and returns to now.
  for (let i = 1; i <= 24; i += 1) say(i % 2 ? 'them' : 'me', `Line ${i} of the agenda, said aloud for the transcript.`, { speaker: 'A' });
  await until(async () => ((await tx()).groups.join('').includes('Line 24 of') ? true : null), 6000);
  await w.evaluate(() => {
    const body = document.getElementById('txb');
    const r = body.getBoundingClientRect();
    body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.left + 40, clientY: r.top + 40 }));
    body.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -200 }));
    body.scrollTop = Math.max(0, body.scrollTop - 200);
  });
  await wait(300);
  const held = await tx();
  say('them', 'A new line while reading back.', { speaker: 'A' });
  await wait(800);
  const stillHeld = await tx();
  await w.click('#live-chip', { force: true });
  const backToNow = await until(async () => {
    const t = await tx();
    return t.atEnd && !t.behind ? t : null;
  }, 3000);
  check(
    'UI-TX02',
    'with the pointer on the transcript it holds still to read back while new lines come, "Live ↓" shows, and a click on it returns to the newest line',
    !held.atEnd && stillHeld.scrollTop === held.scrollTop && stillHeld.behind && stillHeld.groups.join('').includes('A new line while reading back.') && Boolean(backToNow),
    JSON.stringify({ held: held.scrollTop, still: stillHeld.scrollTop, behind: stillHeld.behind, back: Boolean(backToNow) })
  );
  await pointAt(null, 200);

  // Pin: a click on a line pins that moment, with a toast, a pin on the line, and an event kept with the call.
  const eventsNow = () => {
    const found = [];
    const walk = (dir) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) walk(p);
        else if (f.name === 'events.jsonl') found.push(...fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
      }
    };
    try {
      walk(path.join(dataC, 'Call.md'));
    } catch {
      // no meeting folder yet
    }
    return found;
  };
  await w.click('#txin .ut:has-text("Shall we start with the budget?")', { force: true });
  const pinToast = await until(async () => {
    const t = await w.evaluate(() => (!document.getElementById('panel').hidden && document.getElementById('panel').classList.contains('toast') ? document.getElementById('msg-text').textContent : null));
    return t && t.startsWith('Pinned ') ? t : null;
  }, 3000);
  const pinEvent = await until(() => eventsNow().find((e) => e.t === 'pin') || null, 3000);
  const pinned = await tx();
  check(
    'UI-TX03',
    'clicking a line pins its moment: the toast "Pinned m:ss", a pin on the line, and a pin event in events.jsonl with its time and words',
    /^Pinned \d+:\d\d$/.test(pinToast || '') && pinned.pins === 1 && Boolean(pinEvent) && pinEvent.text === 'Shall we start with the budget?' && pinEvent.src === 'them' && Number.isFinite(pinEvent.at_sec),
    JSON.stringify({ pinToast, pinEvent, pins: pinned.pins })
  );

  // Pin while people talk: words come every 100 ms (one line growing, a final line now and then), and a press on a line
  // is held 400 ms before it is let go, so the transcript redraws between the two. The click still pins that line.
  const LIVE_WORDS = 'so the next thing on the list is the rollout plan for the second quarter and who owns it'.split(' ');
  let fed = 0;
  const feeding = setInterval(() => {
    fed += 1;
    const n = fed % LIVE_WORDS.length || LIVE_WORDS.length;
    say('them', LIVE_WORDS.slice(0, n).join(' '), { final: n === LIVE_WORDS.length, speaker: 'A' });
    if (fed % 7 === 0) say('me', `Noted, point ${fed}.`);
  }, 100);
  await wait(600);
  const body = await w.locator('#txb').boundingBox();
  await w.mouse.move(body.x + body.width / 2, body.y + 30); // on the transcript: it holds still to read back
  await w.evaluate(() => {
    const row = [...document.querySelectorAll('#txin .ut')].find((u) => u.textContent.includes('Yes, loud and clear.'));
    const b = document.getElementById('txb');
    b.scrollTop = Math.max(0, row.offsetTop - b.clientHeight / 2);
  });
  await wait(200);
  const target = await w.locator('#txin .ut:has-text("Yes, loud and clear.")').boundingBox();
  await w.mouse.move(target.x + 30, target.y + target.height / 2);
  await w.mouse.down();
  await wait(400);
  await w.mouse.up();
  const livePin = await until(() => eventsNow().find((e) => e.t === 'pin' && e.text === 'Yes, loud and clear.') || null, 3000);
  const livePins = await until(async () => ((await tx()).pins === 2 ? 2 : null), 2000);
  clearInterval(feeding);
  say('them', LIVE_WORDS.join(' '), { final: true, speaker: 'A' });
  await w.mouse.move(2, 2);
  await pointAt(null, 200);
  check(
    'UI-TX03b',
    'a click on a line while words keep arriving (every 100 ms, the line pressed for 400 ms) still pins that line',
    Boolean(livePin) && livePins === 2,
    JSON.stringify({ livePin, pins: (await tx()).pins, fed })
  );

  // Pop out: the corner button opens the side panel with the whole transcript; it snaps to an edge; dock brings it back.
  await w.click('#tx-pop', { force: true });
  const side = await pageC('sidepanel.html');
  const sideView = await until(async () => {
    const v = await side.evaluate(() => ({
      lines: document.querySelectorAll('#txin .ut').length,
      pins: document.querySelectorAll('#txin .ut .pin').length,
      width: document.getElementById('tx').offsetWidth, // its own width, not mid-way through its scale as it opens
      x: window.screenX,
      w: window.outerWidth,
      screen: { left: screen.availLeft, width: screen.availWidth },
    }));
    return v.lines >= 25 ? v : null;
  }, 6000);
  // Popped out mid-call: its notice line never says "Listening…" (it did for about 8 s), but the first tip.
  const firstNotes = [];
  for (let i = 0; i < 8; i += 1) {
    firstNotes.push(await side.evaluate(() => (document.getElementById('band').classList.contains('gone') ? '' : document.getElementById('band-t').textContent)));
    await wait(250);
  }
  const sideLook = await side.evaluate(() => {
    const css = (el, p) => (el ? getComputedStyle(el)[p] : null);
    const grps = [...document.querySelectorAll('#txin .grp')];
    const names = grps.map((g) => g.querySelector(':scope > .who').textContent);
    const bub = document.querySelector('#txin .ut');
    const who = document.querySelector('#txin .who');
    return {
      tabs: [...document.querySelectorAll('#txh .tab')].map((t) => `${t.textContent.trim()}${t.getAttribute('aria-selected') === 'true' ? '*' : ''}`),
      names,
      repeated: names.some((n, i) => i > 0 && n === names[i - 1] && n !== '···'),
      oneName: grps.every((g) => g.querySelectorAll('.who').length === 1),
      bubble: { size: css(bub, 'fontSize'), weight: css(bub, 'fontWeight'), radius: css(bub, 'borderTopLeftRadius'), filled: css(bub, 'backgroundColor') !== 'rgba(0, 0, 0, 0)', padding: css(bub, 'padding') },
      name: { size: css(who, 'fontSize'), weight: css(who, 'fontWeight'), sticky: css(who, 'position') },
      smoothing: css(document.getElementById('tx'), 'webkitFontSmoothing'),
      pinnedEdge: [...document.querySelectorAll('#txin .ut.pinned')].every((u) => /inset/.test(css(u, 'boxShadow'))),
    };
  });
  check(
    'UI-TX12',
    'popped out mid-call, the window opens without "Listening…" and with a tip in its notice line; Transcript and Coach tabs; one name a turn, never repeated, over 14 pt bubbles',
    firstNotes.every((n) => n === 'TipClick a line to pin that moment.') && sideLook.tabs.join('|') === 'Transcript*|Coach' && !sideLook.repeated && sideLook.oneName && sideLook.names.length >= 3 && sideLook.bubble.size === '14px' && sideLook.bubble.weight === '450' && sideLook.bubble.radius === '12px' && sideLook.bubble.filled && sideLook.name.size === '14px' && sideLook.name.weight === '500' && sideLook.name.sticky === 'sticky' && sideLook.smoothing === 'auto' && sideLook.pinnedEdge,
    JSON.stringify({ firstNotes, sideLook })
  );
  const dockedHidden = await until(async () => (!(await tx()).shown ? true : null), 3000);
  check(
    'UI-TX04',
    'the corner button pops the transcript out into a side panel about 400 wide at the screen edge, with the whole transcript and its pins, and the bar no longer shows it',
    Boolean(sideView) && Math.abs(sideView.width - 400) <= 2 && sideView.pins === 2 && Boolean(dockedHidden) && settingsC().transcript.popped === true,
    JSON.stringify({ sideView, dockedHidden: Boolean(dockedHidden) })
  );
  // Dragged by its header towards the other edge, it snaps to that edge.
  const fromRight = sideView && sideView.x + sideView.w / 2 > sideView.screen.left + sideView.screen.width / 2;
  await side.evaluate(async (toLeft) => {
    const head = document.getElementById('txh');
    const r = head.querySelector('.gap').getBoundingClientRect(); // the tab row's empty part: the tabs are buttons
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    // Where the pointer is on the screen, from where the window was when the press began (it moves as it is dragged).
    const [x0, y0] = [window.screenX + x, window.screenY + y];
    const dx = toLeft ? screen.availLeft + 150 - x0 : screen.availLeft + screen.availWidth - 150 - x0;
    const ev = (type, k) => head.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, isPrimary: true, clientX: x, clientY: y, screenX: x0 + k, screenY: y0 }));
    ev('pointerdown', 0);
    for (let i = 1; i <= 8; i += 1) {
      ev('pointermove', (dx * i) / 8);
      await new Promise((done) => setTimeout(done, 30));
    }
    ev('pointerup', dx);
  }, fromRight);
  const snapped = await until(async () => {
    const e = settingsC().transcript.edge;
    return e === (fromRight ? 'left' : 'right') ? e : null;
  }, 3000);
  await wait(500);
  const at = await side.evaluate(() => ({ x: window.screenX, w: window.outerWidth, left: screen.availLeft, width: screen.availWidth }));
  const atEdge = snapped === 'left' ? Math.abs(at.x - at.left) <= 4 : Math.abs(at.x + at.w - (at.left + at.width)) <= 4;
  check('UI-TX05', 'dragged by its header to the other side, the side panel snaps to that edge of the screen, and the edge is remembered', Boolean(snapped) && atEdge, JSON.stringify({ snapped, at }));

  const closedSide = side.waitForEvent('close', { timeout: 5000 }).catch(() => null);
  await side.click('#dock', { force: true });
  await closedSide;
  const docked = await until(async () => {
    const t = await tx();
    return t.shown ? t : null;
  }, 4000);
  check(
    'UI-TX06',
    'the dock button closes the side panel and the transcript is back above the bar, with its lines',
    Boolean(docked) && docked.groups.join('').includes('A new line while reading back.') && settingsC().transcript.popped === false,
    JSON.stringify({ docked: Boolean(docked), popped: settingsC().transcript.popped })
  );

  // ----- The coach in the live transcript (UI-TX07 to UI-TX10). You talk for 50 seconds straight, so on its next look
  // (every 15 s) the coach's monologue rule has a tip: its card, a coach row in the transcript, the unseen count and
  // one pulse on the bar's top edge. Pointing at the coach button lists it; a click goes to its row. Once they speak,
  // it says Nice, in the transcript above the bar and in the side panel.
  const coachView = () =>
    w.evaluate(() => {
      const probe = (prop, v) => {
        const p = document.createElement('i');
        p.style[prop] = v;
        document.body.appendChild(p);
        const out = getComputedStyle(p)[prop];
        p.remove();
        return out;
      };
      const rows = [...document.querySelectorAll('#txin .coach-row')];
      const panel = document.getElementById('panel');
      const count = document.getElementById('ai-count');
      const more = document.getElementById('more');
      return {
        rows: rows.map((r) => ({
          label: (r.querySelector('.cl') || {}).textContent,
          text: (r.querySelector('.ct') || {}).textContent,
          bulb: Boolean(r.querySelector(':scope > svg')),
          unseen: r.classList.contains('unseen'),
          nice: (r.querySelector('.nice') || {}).textContent || '',
          niceColour: r.querySelector('.nice') ? getComputedStyle(r.querySelector('.nice')).color : null,
          lit: r.classList.contains('flash'),
          tinted: getComputedStyle(r).backgroundColor === probe('backgroundColor', 'var(--coach-bg)'),
          after: ((r.previousElementSibling && [...r.previousElementSibling.querySelectorAll('.ut')].pop()) || {}).textContent || '',
        })),
        card: !panel.hidden && panel.classList.contains('show') && panel.dataset.kind === 'nudge' && !panel.classList.contains('more-open') ? document.getElementById('msg-text').textContent : null,
        count: count.textContent,
        countShown: getComputedStyle(count).display !== 'none',
        countPrimary: getComputedStyle(count).backgroundColor === probe('backgroundColor', 'var(--m3-primary)') && getComputedStyle(count).color === probe('color', 'var(--m3-on-primary)'),
        ok: probe('color', 'var(--ok)'),
        list: !more.hidden && panel.classList.contains('more-open') ? [...more.querySelectorAll('.mh, .tli')].map((e) => e.textContent) : null,
        listUnseen: [...more.querySelectorAll('.tli.unseen')].length,
        aiList: !more.hidden && panel.classList.contains('more-open') && more.textContent.includes('Coaching tips'),
        glows: window.qaGlows || 0,
      };
    });
  // The pulse lasts 600 ms: counted as it happens, not looked for afterwards.
  await w.evaluate(() => {
    window.qaGlows = 0;
    new MutationObserver(() => {
      if (document.getElementById('bar').dataset.glow) window.qaGlows += 1;
    }).observe(document.getElementById('bar'), { attributes: true, attributeFilter: ['data-glow'] });
  });
  const MONOLOGUE = 'Let me walk you through the whole product first: the recording, the summary, the search across every call, and the coach.';
  say('me', MONOLOGUE, { sec: 50 });
  const tipped = await until(async () => {
    const v = await coachView();
    return v.rows.length && v.card ? v : null;
  }, 35_000, 300);
  const tipAt = Date.now();
  const row = tipped && tipped.rows[0];
  check(
    'UI-TX07',
    'a coach tip shows as its card and lands in the transcript after the line it is about, as a coach row: a lightbulb, "Coach" and the tip, in the coach\'s tint',
    Boolean(row) && row.label === 'Coach' && /^You've been speaking for \d+ seconds straight\. Check in with them\.$/.test(row.text) && tipped.card === row.text && row.bulb && row.tinted && row.after.trim() === MONOLOGUE,
    JSON.stringify(tipped)
  );
  check(
    'UI-TX08',
    'the coach button shows 1 on a primary badge for the tip not seen yet, its row has the unseen dot, and the bar\'s inner edge pulsed once',
    Boolean(tipped) && tipped.count === '1' && tipped.countShown && tipped.countPrimary && row.unseen && tipped.glows === 1,
    JSON.stringify(tipped && { count: tipped.count, shown: tipped.countShown, primary: tipped.countPrimary, unseen: row && row.unseen, glows: tipped.glows })
  );
  // Pointing at the coach button lists the tips; a click on one goes to its row and sees it; the button's click is as before.
  await pointAt('#ai-btn', 300);
  const listed = await until(async () => {
    const v = await coachView();
    return v.list ? v : null;
  }, 2000);
  await w.click('#more .tli', { force: true });
  const wentTo = await until(async () => {
    const v = await coachView();
    return v.rows[0] && v.rows[0].lit && !v.rows[0].unseen && v.count === '' ? v : null;
  }, 2000, 50);
  await w.click('#ai-btn', { force: true });
  const aiOpened = await until(async () => {
    const v = await coachView();
    return v.aiList ? v : null;
  }, 2000);
  await w.click('#ai-btn', { force: true });
  await pointAt(null, 600);
  const listGone = await coachView();
  check(
    'UI-TX09',
    'pointing at the coach button lists "Coach · 1 tip" with its time and words; a click on it goes to its row, lit, and it no longer counts; a click on the button still opens its switches',
    Boolean(listed) && listed.list.length === 2 && listed.list[0] === 'Coach · 1 tip' && /^\d+:\d\dYou've been speaking for/.test(listed.list[1]) && listed.listUnseen === 1 && Boolean(wentTo) && Boolean(aiOpened) && !listGone.list,
    JSON.stringify({ listed: listed && listed.list, unseen: listed && listed.listUnseen, wentTo: Boolean(wentTo), clicked: Boolean(aiOpened), closed: listGone.list })
  );
  // On the way from the coach button up to its list the pointer crosses the transcript: the list waits for it, as
  // the ⋮ and People lists do, and still goes a moment after the pointer leaves the controls.
  await pointAt('#ai-btn', 300);
  const reopened = await until(async () => ((await coachView()).list ? true : null), 2000);
  await pointAt('#txb', 700);
  const crossing = Boolean((await coachView()).list);
  await pointAt('#more .tli', 100);
  const reached = Boolean((await coachView()).list);
  await pointAt(null, 2200);
  const goneAfter = !(await coachView()).list;
  check(
    'UI-TX09b',
    "the coach button's list stays while the pointer crosses the transcript to it (700 ms on the way), and goes a moment after the pointer leaves",
    Boolean(reopened) && crossing && reached && goneAfter,
    JSON.stringify({ reopened: Boolean(reopened), crossing, reached, goneAfter })
  );
  // They speak: the tip was acted on. Nice on its row and in the list; its card, still up, goes.
  const beforeNice = await coachView();
  say('them', 'That makes sense, and our team would want to see the review first.', { speaker: 'A' });
  const niced = await until(async () => {
    const v = await coachView();
    return v.rows[0] && v.rows[0].nice ? v : null;
  }, 5000);
  const cardGone = await until(async () => ((await coachView()).card === null ? true : null), 2000);
  const niceIn = Date.now() - tipAt;
  await pointAt('#ai-btn', 300);
  const niceListed = await until(async () => {
    const v = await coachView();
    return v.list ? v : null;
  }, 2000);
  await pointAt(null, 600);
  await w.click('#tx-pop', { force: true });
  const side2 = await pageC('sidepanel.html');
  const sideRow = await until(
    () =>
      side2.evaluate(() => {
        const r = document.querySelector('#txin .coach-row');
        return r ? { text: r.querySelector('.ct').textContent, nice: (r.querySelector('.nice') || {}).textContent || '', unseen: r.classList.contains('unseen') } : null;
      }),
    5000
  );
  await side2.click('#tab-coach');
  const coachTab = await until(
    () =>
      side2.evaluate(() => {
        const rows = [...document.querySelectorAll('#pane-coach .ctip')];
        const u = document.getElementById('uline').getBoundingClientRect();
        const t = document.getElementById('tab-coach').getBoundingClientRect();
        return !document.getElementById('pane-coach').hidden && rows.length && Math.abs(u.left - t.left) <= 2
          ? { rows: rows.map((r) => ({ time: r.querySelector('.ct').textContent, nice: Boolean(r.querySelector('.nice')), unseen: r.classList.contains('unseen') })), toolsHidden: document.getElementById('pane-tx').hidden, underlined: Math.abs(u.left - t.left) <= 2, count: document.getElementById('tcount').textContent }
          : null;
      }),
    3000
  );
  await side2.click('#tab-tx');
  check(
    'UI-TX19',
    'the Coach tab lists the tips with their times, ✓ Nice on the one acted on, seen (no count on the tab); the underline moves to it and the transcript gives way',
    Boolean(coachTab) && /^Coach\d+:\d\d$/.test(coachTab.rows[0].time) && coachTab.rows.some((r) => r.nice) && coachTab.rows.every((r) => !r.unseen) && coachTab.toolsHidden && coachTab.underlined && coachTab.count === '',
    JSON.stringify(coachTab)
  );
  // CALL_MD_QA_SHOTS=<folder>: pictures of the popped-out window, dark and light, to compare with its design.
  if (process.env.CALL_MD_QA_SHOTS) {
    for (const colorScheme of ['dark', 'light']) {
      await side2.emulateMedia({ colorScheme });
      await wait(500);
      await side2.screenshot({ path: path.join(process.env.CALL_MD_QA_SHOTS, `popped-out-transcript-${colorScheme}.png`) });
    }
    await side2.emulateMedia({ colorScheme: null });
  }
  // The sticky name's fade: none at rest; while a turn scrolls under its name, a 10 px fade from the page hangs below it.
  const fadeAt = () =>
    side2.evaluate(async () => {
      const box = document.getElementById('txb');
      box.scrollTop = 0;
      await new Promise((r) => setTimeout(r, 100));
      // A turn taller than its name and first bubble that the list can scroll to 40 px past its top.
      const at = (g) => box.scrollTop + g.getBoundingClientRect().top - box.getBoundingClientRect().top + 40;
      const grp = [...document.querySelectorAll('#txin .grp')].find((g) => g.querySelector('.who') && g.offsetHeight >= 90 && at(g) <= box.scrollHeight - box.clientHeight);
      if (!grp) return null;
      const who = grp.querySelector('.who');
      const look = (w) => ({ opacity: getComputedStyle(w, '::after').opacity, height: getComputedStyle(w, '::after').height, image: getComputedStyle(w, '::after').backgroundImage });
      box.scrollTop = at(grp);
      await new Promise((r) => setTimeout(r, 400));
      const stuck = look(who);
      const rest = [...document.querySelectorAll('#txin .who')].filter((w) => w !== who && w.getBoundingClientRect().top > box.getBoundingClientRect().top + 20).map(look);
      return { stuck, rest: rest.map((r) => r.opacity), stuckAt: Math.round(who.getBoundingClientRect().top - box.getBoundingClientRect().top) };
    });
  const fade = await fadeAt();
  if (process.env.CALL_MD_QA_SHOTS) {
    for (const colorScheme of ['dark', 'light']) {
      await side2.emulateMedia({ colorScheme });
      await wait(500);
      await side2.screenshot({ path: path.join(process.env.CALL_MD_QA_SHOTS, `popped-out-transcript-fade-${colorScheme}.png`) });
    }
    await side2.emulateMedia({ colorScheme: null });
  }
  await side2.evaluate(() => { const box = document.getElementById('txb'); box.scrollTop = box.scrollHeight; });
  check(
    'UI-TX20',
    'the popped-out transcript: while a turn scrolls under its sticky name, a 10 px fade from the page hangs below the name, so its bubbles slide under softly; names at rest have none',
    Boolean(fade) && fade.stuckAt === 0 && fade.stuck.opacity === '1' && fade.stuck.height === '10px' && /linear-gradient/.test(fade.stuck.image) && fade.rest.length > 0 && fade.rest.every((o) => o === '0'),
    JSON.stringify(fade)
  );

  // ----- The popped-out window's own parts (UI-TX13 to UI-TX18): search, pins, Copy, the notice line, ↓, Ask, and a
  // click that still lands while words arrive.
  const sideTools = () =>
    side2.evaluate(() => {
      const box = document.getElementById('txb').getBoundingClientRect();
      const cur = CSS.highlights.get('tx-cur');
      const range = cur && [...cur][0];
      const r = range ? range.getBoundingClientRect() : null;
      return {
        count: document.getElementById('count').textContent,
        stepping: ['prev', 'next', 'clear'].map((id) => !document.getElementById(id).hidden),
        current: range ? range.toString() : null,
        others: (CSS.highlights.get('tx-hit') || { size: 0 }).size,
        inView: Boolean(r) && r.top >= box.top && r.bottom <= box.bottom,
        focused: document.activeElement && document.activeElement.id,
        queryLength: document.getElementById('q').value.length,
      };
    });
  await side2.click('#q');
  // Check the click takes the keyboard, then give it back before typing over CDP.
  // Otherwise the frontmost test window can also take keystrokes from the desktop.
  const clickFocused = await until(() => side2.evaluate(() => document.activeElement.id === 'q' && store.get().typing), 3000);
  const search = side2.locator('#q');
  await search.blur();
  await side2.waitForFunction(() => !store.get().typing, null, { timeout: 3000 });
  await search.pressSequentially('agenda');
  const found = await until(async () => {
    const v = await sideTools();
    return v.count === '1/24' ? v : null;
  }, 3000);
  await side2.keyboard.press('Enter');
  const nextHit = await until(async () => {
    const v = await sideTools();
    return v.count === '2/24' && v.inView ? v : null;
  }, 3000) || (await sideTools());
  await side2.keyboard.press('Shift+Enter');
  await wait(300);
  const backHit = await sideTools();
  await side2.keyboard.press('Escape');
  await wait(300);
  const cleared = await sideTools();
  check(
    'UI-TX13',
    'search in the popped-out transcript: a click lets you type, the count says 1/24, Enter goes to the next match (in view, in the accent) and Shift+Enter back, Esc clears; previous, next and × only while searching',
    clickFocused && Boolean(found) && found.current.toLowerCase() === 'agenda' && found.others === 23 && found.stepping.every(Boolean) && nextHit.count === '2/24' && nextHit.inView && backHit.count === '1/24' && cleared.count === '' && cleared.stepping.every((x) => !x) && cleared.others === 0,
    JSON.stringify({ clickFocused, found, nextHit, backHit, cleared })
  );
  await side2.evaluate(() => document.activeElement && document.activeElement.blur());

  // Pins: the button counts them and lists them with their times; one chosen lights up. A pinned line clicked unpins.
  const pinsView = () =>
    side2.evaluate(() => ({
      n: document.getElementById('pins').hidden ? '' : document.getElementById('pins-n').textContent,
      rows: document.getElementById('pinlist').hidden ? null : [...document.querySelectorAll('#pinlist button')].map((b) => b.textContent),
      flashed: [...document.querySelectorAll('#txin .ut.flash')].map((u) => u.textContent.trim()),
      pinned: [...document.querySelectorAll('#txin .ut.pinned')].map((u) => u.textContent.trim()),
    }));
  await side2.click('#pins');
  const pinList = await until(async () => {
    const v = await pinsView();
    return v.rows ? v : null;
  }, 2000);
  await side2.click('#pinlist button >> nth=0');
  const pinFlash = await until(async () => {
    const v = await pinsView();
    return v.flashed.length && v.rows === null ? v : null;
  }, 2000);
  await wait(2600); // the glow is over: the line is clicked as itself
  const unpinsBefore = eventsNow().filter((e) => e.t === 'unpin').length;
  await side2.click('#txin .ut:has-text("Shall we start with the budget?")', { force: true });
  const unpinned = await until(async () => {
    const v = await pinsView();
    return v.n === '1' && eventsNow().filter((e) => e.t === 'unpin').length === unpinsBefore + 1 ? v : null;
  }, 3000);
  check(
    'UI-TX14',
    'pins in the popped-out transcript: the pins button says 2 and lists them with their times; one chosen lights up; a click on a pinned line unpins it, with an unpin event',
    Boolean(pinList) && pinList.n === '2' && pinList.rows.length === 2 && pinList.rows.every((r) => /^\d+:\d\d\S/.test(r)) && Boolean(pinFlash) && Boolean(unpinned) && !unpinned.pinned.includes('Shall we start with the budget?'),
    JSON.stringify({ pinList, pinFlash: pinFlash && pinFlash.flashed, unpinned })
  );

  // Copy: the transcript so far, with names, as another app would paste it.
  await side2.click('#copy');
  const copiedToast = await until(async () => {
    const t = await side2.evaluate(() => (document.getElementById('toast').classList.contains('on') ? document.getElementById('toast').textContent : null));
    return t || null;
  }, 2000);
  const pastedText = (await pasted()) || '';
  check(
    'UI-TX15',
    'Copy in the popped-out transcript puts the transcript so far on the clipboard as plain text with names, and says "Transcript copied"',
    copiedToast === 'Transcript copied' && pastedText.startsWith('You: Hello, can you hear me?\n\nSpeaker A: Yes, loud and clear. Shall we start with the budget?') && pastedText.includes('A new line while reading back.'),
    JSON.stringify({ copiedToast, pasted: pastedText.slice(0, 200) })
  );

  // The notice line: a state wins over the tip; × on a state hides it until it changes; × on a tip ends tips here.
  const band = () => side2.evaluate(() => (document.getElementById('band').classList.contains('gone') ? '' : document.getElementById('band-t').textContent));
  await w.click('#ch-me', { force: true });
  const mutedBand = await until(async () => ((await band()) === "You're muted" ? true : null), 4000);
  await side2.click('#band-x');
  const stateHidden = await until(async () => ((await band()) === '' ? true : null), 2000);
  await w.click('#ch-me', { force: true });
  const tipBack = await until(async () => {
    const b = await band();
    return b.startsWith('Tip') ? b : null;
  }, 12_000);
  await side2.click('#band-x');
  const tipsOff = await until(async () => ((await band()) === '' ? true : null), 2000);
  await w.click('#ch-me', { force: true });
  const mutedAgain = await until(async () => ((await band()) === "You're muted" ? true : null), 4000);
  await w.click('#ch-me', { force: true });
  const quiet = await until(async () => ((await band()) === '' ? true : null), 12_000);
  check(
    'UI-TX16',
    'the notice line: "You\'re muted" wins over the tip; × hides it until the state changes; × on the tip ends tips in this window, and a state still shows',
    Boolean(mutedBand) && Boolean(stateHidden) && Boolean(tipBack) && Boolean(tipsOff) && Boolean(mutedAgain) && Boolean(quiet),
    JSON.stringify({ mutedBand, stateHidden, tipBack, tipsOff, mutedAgain, quiet })
  );

  // ↓: reading back, the lines that came are counted on it; a click goes back to now.
  await side2.evaluate(() => {
    const b = document.getElementById('txb');
    document.getElementById('tx').dispatchEvent(new PointerEvent('pointerenter'));
    b.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -400 }));
    b.scrollTop = 0;
  });
  await wait(400);
  say('them', 'First line while you read.', { speaker: 'A' });
  say('me', 'Second line while you read.');
  const downView = () => side2.evaluate(() => ({ behind: document.getElementById('tx').classList.contains('behind'), n: document.querySelector('#live-chip .n').textContent, shown: getComputedStyle(document.getElementById('live-chip')).opacity === '1' }));
  const counted = await until(async () => {
    const v = await downView();
    return v.behind && v.n === '2' ? v : null;
  }, 4000);
  await side2.click('#live-chip');
  const backNow = await until(async () => {
    const v = await downView();
    return !v.behind && v.n === '' ? v : null;
  }, 3000);
  await side2.evaluate(() => document.getElementById('tx').dispatchEvent(new PointerEvent('pointerleave')));
  check('UI-TX17', 'reading back in the popped-out transcript, ↓ shows with the 2 lines that came, and a click on it goes back to now', Boolean(counted) && counted.shown && Boolean(backNow), JSON.stringify({ counted, backNow }));

  // Ask: a suggestion asks the chosen assistant that question about this call; Claude isn't set up in this app, so the
  // Call.md window shows its connect card instead (the app check opens nothing).
  const logNow = () => fs.readFileSync(path.join(dataC, 'logs', 'recorder.log'), 'utf8');
  const cards = () => logNow().split('\n').filter((l) => /"msg":"connect card"/.test(l) && /"where":"window"/.test(l)).length;
  const cardsBefore = cards();
  await side2.click('#chips .chip >> nth=0');
  const askLogged = await until(() => (cards() > cardsBefore ? true : null), 3000);
  const askChips = await side2.evaluate(() => ({ chips: [...document.querySelectorAll('#chips .chip')].map((c) => c.textContent), placeholder: document.getElementById('ask').placeholder }));
  check(
    'UI-TX18',
    "Stop and Ask at the bottom: the suggestions are there, and one clicked asks the chosen assistant about this call (its connect card in the Call.md window while it isn't set up)",
    Boolean(askLogged) && askChips.chips.join('|') === 'What did I miss?|Summarise so far|What should I ask next?' && /^Ask (?:(?:Claude|ChatGPT) )?about this call$/.test(askChips.placeholder), // no default yet: no app named
    JSON.stringify({ askLogged, askChips })
  );

  // A click on a line while words keep arriving (every 100 ms, pressed for 400 ms) still pins that line here too.
  let sideFed = 0;
  const sideFeeding = setInterval(() => {
    sideFed += 1;
    const n = sideFed % LIVE_WORDS.length || LIVE_WORDS.length;
    say('them', LIVE_WORDS.slice(0, n).join(' '), { final: n === LIVE_WORDS.length, speaker: 'A' });
  }, 100);
  await wait(600);
  // The pointer is on the window (UI-TX17 told it it left): it holds still to read back, as with a person's pointer.
  await side2.evaluate(() => document.getElementById('tx').dispatchEvent(new PointerEvent('pointerenter')));
  const sideBody = await side2.locator('#txb').boundingBox();
  await side2.mouse.move(sideBody.x + sideBody.width / 2, sideBody.y + 30);
  await side2.evaluate(() => {
    const row = [...document.querySelectorAll('#txin .ut')].find((u) => u.textContent.trim() === 'Sure.');
    const b = document.getElementById('txb');
    b.scrollTop = Math.max(0, row.offsetTop - b.clientHeight / 2);
  });
  await wait(200);
  const sureBox = await side2.locator('#txin .ut:has-text("Sure.") >> nth=0').boundingBox();
  const underPointer = await side2.evaluate(([x, y]) => {
    const e = document.elementFromPoint(x, y);
    return e ? `${e.className} ${e.textContent.trim().slice(0, 20)}` : null;
  }, [sureBox.x + 20, sureBox.y + sureBox.height / 2]);
  await side2.mouse.move(sureBox.x + 20, sureBox.y + sureBox.height / 2);
  await side2.mouse.down();
  await wait(400);
  await side2.mouse.up();
  const sidePin = await until(() => eventsNow().find((e) => e.t === 'pin' && e.text === 'Sure.') || null, 3000);
  clearInterval(sideFeeding);
  say('them', LIVE_WORDS.join(' '), { final: true, speaker: 'A' });
  await side2.mouse.move(2, 2);
  await side2.evaluate(() => document.getElementById('tx').dispatchEvent(new PointerEvent('pointerleave')));
  check('UI-TX18b', 'in the popped-out transcript too, a click on a line while words keep arriving still pins that line', Boolean(sidePin), JSON.stringify({ sidePin, sideFed, underPointer, selected: await side2.evaluate(() => String(getSelection())) }));


  const sidePinsAtClose = await side2.evaluate(() => document.querySelectorAll('#txin .ut.pinned').length);
  const closedSide2 = side2.waitForEvent('close', { timeout: 5000 }).catch(() => null);
  await side2.click('#dock', { force: true });
  await closedSide2;
  check(
    'UI-TX10',
    'once they speak, the tip says ✓ Nice in green on its row and in the list, its card (still up) fades out, and the side panel has the same row with Nice',
    Boolean(niced) && niced.rows[0].nice === 'Nice' && niced.rows[0].niceColour === niced.ok && Boolean(beforeNice.card) && Boolean(cardGone) && niceIn < 12_000 && Boolean(niceListed) && niceListed.list[1].endsWith('✓ Nice') && Boolean(sideRow) && sideRow.nice === 'Nice' && !sideRow.unseen && sideRow.text === row.text,
    JSON.stringify({ niced: niced && niced.rows[0], cardBefore: beforeNice.card, cardGone: Boolean(cardGone), niceIn, list: niceListed && niceListed.list, sideRow })
  );
  const barPinsAfter = await until(async () => {
    const t = await tx();
    return t.shown && t.pins === sidePinsAtClose ? t.pins : null;
  }, 4000);
  check('UI-TX14b', 'docked again, the bar shows the pins the popped-out transcript had: one unpinned there is unpinned on the bar too', barPinsAfter === sidePinsAtClose, JSON.stringify({ barPinsAfter, sidePinsAtClose }));

  // ----- Muting while recording (UI-TX11): a slash draws across the microphone, and the transcript says a dim
  // "You're muted" at its foot, where your lines would come, until you unmute.
  const muteView = () =>
    w.evaluate(() => {
      const mic = document.getElementById('ch-me');
      const after = getComputedStyle(mic, '::after');
      const note = document.querySelector('#tx .note-row');
      return {
        muted: mic.classList.contains('muted'),
        slash: after.clipPath,
        drawn: (window.__slashRuns || []).includes('clip-path::after'),
        note: note ? { kind: note.dataset.note, text: note.textContent, last: note === note.parentNode.lastElementChild, dim: getComputedStyle(note).color !== getComputedStyle(document.querySelector('#tx .ut') || note).color } : null,
      };
    });
  await w.evaluate(() => {
    window.__slashRuns = [];
    document.getElementById('ch-me').addEventListener('transitionrun', (e) => window.__slashRuns.push(`${e.propertyName}${e.pseudoElement}`));
  });
  const beforeMute = await muteView();
  await w.click('#ch-me', { force: true });
  const mutedNow = await until(async () => {
    const v = await muteView();
    return v.muted && v.note && v.slash === 'inset(0px)' ? v : null;
  }, 5000);
  say('them', 'Can everyone see the slide?', { speaker: 'A' });
  await wait(1200);
  const theyTalk = await muteView();
  await w.click('#ch-me', { force: true });
  const unmuted = await until(async () => {
    const v = await muteView();
    return !v.muted && !(v.note && v.note.kind === 'muted') && v.slash !== 'inset(0px)' ? v : null;
  }, 5000);
  check(
    'UI-TX11',
    'muting while recording draws a slash across the microphone and the transcript says a dim "You\'re muted" at its foot, while their lines still come, until you unmute',
    !beforeMute.muted && Boolean(mutedNow) && mutedNow.drawn && mutedNow.note.kind === 'muted' && mutedNow.note.text === "You're muted" && mutedNow.note.last && mutedNow.note.dim &&
      Boolean(theyTalk.note) && theyTalk.note.kind === 'muted' && theyTalk.note.last && Boolean(unmuted),
    JSON.stringify({ beforeMute, mutedNow, theyTalk, unmuted })
  );

  await request(epC, 'POST', '/stop', {}, 30_000);
  await idle();

  // The switch off: the next recording shows no card.
  await request(epC, 'POST', '/settings', {});
  stC = await pageC('settings.html');
  await until(() => stC.evaluate(() => document.getElementById('meetings-dir').textContent.length > 0), 4000);
  await stC.click('#notice');
  await wait(400);
  const offSaved = settingsC().recording_notice === false && (await stC.textContent('#msg')).includes('Saved');
  check('UI-C06', '"Remind me to tell people I\'m recording" saves at once', offSaved);
  await closePageC(stC);
  await request(epC, 'POST', '/start', { title: 'QA second call' });
  const live2 = await recording();
  let sawCard = false;
  for (let i = 0; i < 12; i += 1) {
    if ((await card()).shown) sawCard = true;
    await wait(250);
  }
  check('UI-C07', 'with the switch off, the next recording shows no card', Boolean(live2) && !sawCard);
  await request(epC, 'POST', '/stop', {}, 30_000);
  await idle();

  // Count-in stays centred as each number pops in.
  const recordWidth = await until(() => w.evaluate(() => new Promise((done) => {
    const width = () => document.getElementById('main').getBoundingClientRect().width;
    const was = width();
    setTimeout(() => done(document.getElementById('bar').classList.contains('state-idle') && width() === was && was > 36 ? was : null), 400);
  })), 6000);
  await w.evaluate(() => {
    const main = document.getElementById('main');
    const count = main.querySelector('.rec-count');
    const label = main.querySelector('.rec-label');
    const mid = (r) => r.top + r.height / 2;
    window.__countIn = [];
    const look = () => {
      const state = (document.getElementById('bar').className.match(/state-(\w+)/) || [])[1];
      const n = count.textContent;
      window.__countIn.push({
        state,
        n,
        label: label.textContent,
        time: document.querySelector('#time')?.textContent || '',
        width: main.getBoundingClientRect().width,
        dMid: n ? mid(count.getBoundingClientRect()) - mid(main.getBoundingClientRect()) : null,
        labelVisible: Number(getComputedStyle(label).opacity) > 0,
      });
      if (state !== 'recording' && window.__countIn.length < 1500) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await w.click('#main', { force: true });
  const live3 = await recording();
  const frames = await w.evaluate(() => window.__countIn);
  const counting = frames.filter((f) => f.state === 'counting');
  const numbered = counting.filter((f) => f.n);
  const digits = numbered.map((f) => f.n).filter((n, i, all) => n !== all[i - 1]);
  const countIn = {
    digits: digits.join(','),
    starting: frames.some(f => !f.n && /^(counting|starting)$/.test(f.state) && f.label === 'Starting…'),
    widths: [...new Set(counting.map((f) => f.width))],
    maxMid: Math.max(...numbered.map((f) => Math.abs(f.dMid))),
  };
  check(
    'UI-W45',
    'Record counts in 3, 2, 1 at the centre, then shows Starting… without changing the count-in width',
    Boolean(live3) && recordWidth === 88 && countIn.digits === '3,2,1' && countIn.starting &&
      countIn.widths.join() === '88' && countIn.maxMid <= 1 && !numbered.at(-1).labelVisible,
    JSON.stringify({ recordWidth, ...countIn })
  );
  const firstLive = frames.find((f) => f.state === 'recording');
  check('UI-MN10', 'the time shows from the first frame of the recording, with no "Listening…" before it', Boolean(firstLive) && /^0?0:0\d$/.test(firstLive.time), JSON.stringify(firstLive));
  // Recording, Stop is only as wide as its square and its time: narrower than Record, the same width frame after frame
  // once it has grown, its time inside it and the bar inside its window.
  await wait(500);
  const stopView = await w.evaluate(
    () =>
      new Promise((done) => {
        const stop = document.getElementById('stop');
        const seen = [];
        const end = performance.now() + 600;
        const look = () => {
          const s = stop.getBoundingClientRect();
          const l = stop.querySelector('#time').getBoundingClientRect();
          const b = document.getElementById('bar').getBoundingClientRect();
          seen.push({ width: s.width, inside: l.left >= s.left && l.right <= s.right && stop.scrollWidth <= stop.clientWidth, barIn: b.left >= 0 && b.right <= innerWidth });
          if (performance.now() < end) requestAnimationFrame(look);
          else done({ widths: [...new Set(seen.map((v) => v.width))], inside: seen.every((v) => v.inside), barIn: seen.every((v) => v.barIn), state: document.getElementById('bar').className.match(/state-(\w+)/)[1] });
        };
        requestAnimationFrame(look);
      })
  );
  check(
    'UI-W46',
    'while recording Stop is narrower than Record and keeps one width, with the time inside it and the bar inside its window',
    stopView.state === 'recording' && stopView.widths.length === 1 && stopView.widths[0] < recordWidth && stopView.inside && stopView.barIn,
    JSON.stringify({ recordWidth, ...stopView })
  );
  // The mic and capture are stand-ins. Send the same mouse moves the transparent window forwards,
  // relative to the current bar so this also exercises docking and resizing on the host display.
  {
    const size = () => w.evaluate(() => {
      const bar = document.getElementById('bar');
      return bar.hasAttribute('data-changing') ? 'moving' : bar.dataset.size;
    });
    const barSmall = () => w.evaluate(() => state.minimised);
    const sideWindow = () => pagesC().find(p => p.url().endsWith('sidepanel.html'));
    const inlineTranscript = async () => !sideWindow() && await w.isVisible('#tx.show');
    await request(epC, 'POST', '/qa-full-bar', { on: false }); // from here, recordings shrink as they do for people
    const move = (offset) => w.evaluate((dx) => {
      const r = document.getElementById('bar-surface').getBoundingClientRect();
      const x = (r.left + r.right) / 2 + dx, y = (r.top + r.bottom) / 2;
      (document.elementFromPoint(x, y) || document.body).dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y }));
    }, offset);
    await w.click('#more-btn', { force: true });
    await w.click('#more .mi:has-text("Minimise controls")', { force: true, timeout: 4000 });
    await until(async () => (await size()) === 'small', 3000);
    await wait(350);
    await move(-45); await wait(100); await move(25); await move(110); await wait(750);
    const hiddenInline = await w.isHidden('#tx') && !sideWindow();
    const wave = await w.evaluate(() => {
      const levels = document.querySelector('#expand .levels');
      const stop = document.getElementById('stop');
      return levels.children.length === 3 && levels.getBoundingClientRect().right < stop.getBoundingClientRect().left;
    });
    check('UI-MN09', 'the three microphone bars sit before the Stop and time button, outside its click target', wave);
    // CALL_MD_QA_SHOTS=<folder>: the pill, dark and light, to compare with its design (design/call-md-2-pill-proportions).
    if (process.env.CALL_MD_QA_SHOTS) {
      const box = await w.evaluate(() => { const r = document.getElementById('bar-surface').getBoundingClientRect(); return { x: r.x - 12, y: r.y - 12, width: r.width + 24, height: r.height + 24 }; });
      for (const colorScheme of ['dark', 'light']) {
        await w.emulateMedia({ colorScheme });
        await wait(200);
        await w.screenshot({ path: path.join(process.env.CALL_MD_QA_SHOTS, `pill-${colorScheme}.png`), clip: box });
      }
      await w.emulateMedia({ colorScheme: null });
    }
    check('UI-MN01', 'passing over the pill keeps it small', (await size()) === 'small' && await barSmall() === true);
    const shotBar = async (name) => {
      if (!process.env.CALL_MD_QA_SHOTS) return;
      const box = await w.evaluate(() => { const r = document.getElementById('bar-surface').getBoundingClientRect(), p = document.getElementById('panel'); const t = p.hidden ? r.top : Math.min(r.top, p.getBoundingClientRect().top); return { x: Math.max(0, r.x - 40), y: Math.max(0, t - 12), width: r.width + 80, height: r.bottom - t + 24 }; });
      for (const colorScheme of ['dark', 'light']) { await w.emulateMedia({ colorScheme }); await wait(200); await w.screenshot({ path: path.join(process.env.CALL_MD_QA_SHOTS, `${name}-${colorScheme}.png`), clip: box }); }
      await w.emulateMedia({ colorScheme: null });
    };
    // The full bar as it is without minimise: its own Stop and time, no pill control, no space after ⋮.
    const fullBar = () => w.evaluate(() => {
      const bar = document.getElementById('bar');
      const shown = (id) => { const el = document.getElementById(id); return Boolean(el) && el.checkVisibility(); };
      const kids = [...bar.children].filter((el) => el.checkVisibility());
      const last = kids[kids.length - 1].getBoundingClientRect(), first = kids[0].getBoundingClientRect(), r = bar.getBoundingClientRect();
      return { stop: shown('stop'), time: shown('time'), expand: shown('expand'), trail: Math.round(r.right - last.right), lead: Math.round(first.left - r.left) };
    });
    await move(-12);
    await wait(150);
    const early = await size();
    const open = await until(async () => (await size()) === 'peek', 2200);
    await until(async () => (await size()) === 'peek' ? true : null, 1000);
    const peeked = await fullBar();
    check('UI-MN16', 'manual shrink hides the transcript without a side window and hover brings it back inline', hiddenInline && await inlineTranscript());
    await shotBar('peek');
    check('UI-MN02', 'resting on the pill opens the normal full bar: its own Stop and time, no pill control, no extra space at either end',
      early === 'small' && open && peeked.stop && peeked.time && !peeked.expand && Math.abs(peeked.trail - peeked.lead) <= 2, JSON.stringify(peeked));
    // A recording notice or a Saved card from the previous call deliberately holds a peek open.
    // Start measuring the leave delay only once the card has finished and the pointer is on the bar.
    await until(() => w.evaluate(() => document.getElementById('panel').hidden), 20000);
    await move(-12);
    await move(325);
    await wait(900);
    const held = await size();
    const closed = await until(async () => (await size()) === 'small', 2000);
    check('UI-MN03', 'leaving the peek waits before shrinking', held === 'peek' && closed);
    await move(-12);
    await wait(350);
    check('UI-MN04', 'a rest does not reopen the bar before the cool-down ends', (await size()) === 'small');
    // Expand opens the full bar at once, says once how to keep it full, and becomes the pill again after the pointer leaves.
    const clickedAt = Date.now();
    await w.click('#expand', { force: true });
    const opened = await until(async () => ((await size()) !== 'small' ? true : null), 1000);
    const openMs = Date.now() - clickedAt;
    const nudge = await until(() => w.evaluate(() => (/Keep the bar full\?/.test(document.getElementById('panel').innerText) ? document.getElementById('panel').innerText : null)), 3000);
    await shotBar('expand-nudge');
    await until(() => w.evaluate(() => document.getElementById('panel').hidden), 12000);
    await move(-12);
    await move(325);
    const reshrunk = await until(async () => (await size()) === 'small' ? true : null, 6000);
    check('UI-MN05', 'Expand opens the full bar at once with "Keep the bar full?" the first time, and the pill returns after the pointer leaves',
      Boolean(opened) && openMs < 500 && /Change in Settings/.test(nudge || '') && Boolean(reshrunk) && await barSmall() === true && settingsC().expand_nudges === 1, JSON.stringify({ openMs, nudge, n: settingsC().expand_nudges }));

    // Stop from the pill (the bar is the pill again after Expand).
    const doubleClickGap = () => w.evaluate(() => document.getElementById('bar').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    const small = await until(async () => (await size()) === 'small', 3000);
    await w.click('#stop', { force: true, timeout: 3000 });
    const stopped = await idle();
    const expanded = await until(async () => (await size()) === 'full', 3000);
    check('UI-MN06', 'Stop from the pill expands the bar',
      small && stopped && expanded && await w.isVisible('#main') && !await w.isVisible('#expand'));

    await w.locator('#bar.state-idle #more-btn').click({ timeout: 5000 });
    const menu = await until(() => w.evaluate(() => {
      const list = document.getElementById('more');
      return list.hidden ? null : list.textContent;
    }), 3000);
    await w.locator('#bar.state-idle #more-btn').click({ timeout: 5000 });
    await doubleClickGap();
    await wait(650);
    check('UI-MN07', 'idle has no Minimise item or global shortcut and a double-click leaves the full bar open',
      menu && !menu.includes('Minimise controls') && (await statusC()).hotkeys_registered.minimise === false &&
      (await size()) === 'full');

    // Sample the renderer clock, independent of control-server and test-runner latency.
    const sampleRestore = () => w.evaluate(() => new Promise(resolve => {
      const bar = document.getElementById('bar');
      const start = performance.now();
      let recordingAt = null, counted = false, early = false;
      const sample = now => {
        if (bar.classList.contains('state-counting')) counted = true;
        if (recordingAt === null && bar.classList.contains('state-recording')) recordingAt = now;
        const compact = bar.dataset.size === 'small';
        if (recordingAt === null && compact) early = true;
        if ((recordingAt !== null && compact) || now - start > 12000) {
          resolve({ counted, early, delay: recordingAt !== null && compact ? Math.round(now - recordingAt) : null });
        } else requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }));
    const restore = sampleRestore();
    await w.click('#main', { force: true });
    await w.mouse.move(1, 1);
    const timing = await restore;
    const restored = await until(async () => (await size()) === 'small', 2500);
    check('UI-MN08', 'count-in and Starting stay full, then the bar becomes the pill about two seconds into recording',
      timing.counted && !timing.early && timing.delay >= 1800 && timing.delay <= 3000 && restored, JSON.stringify(timing));
    // Expand never holds: the next recording becomes the pill again. The second Expand says it once more, the last time.
    await w.click('#expand', { force: true });
    await until(async () => (await size()) !== 'small' ? true : null, 2000);
    await until(() => settingsC().expand_nudges === 2 ? true : null, 3000);
    await request(epC, 'POST', '/stop', {}, 30_000);
    await idle();
    const again = sampleRestore();
    await w.click('#main', { force: true });
    await w.mouse.move(1, 1);
    const timing2 = await again;
    check('UI-MN11', 'after Expand in one recording, the next recording still becomes the pill', !timing2.early && timing2.delay >= 1800 && timing2.delay <= 3000, JSON.stringify(timing2));
    // Settings › General › Minimise the bar while recording, off during a recording: the full bar at once, and the next
    // recording stays full.
    await request(epC, 'POST', '/settings', {});
    const stMin = await pageC('settings.html');
    await stMin.locator('#minimise-bar').uncheck();
    await closePageC(stMin);
    const fullNow = await until(async () => (await size()) === 'full' ? true : null, 4000);
    check('UI-MN17', 'switching automatic minimise off brings the live transcript back inline', fullNow && await inlineTranscript());
    await request(epC, 'POST', '/stop', {}, 30_000);
    await idle();
    await w.click('#main', { force: true });
    await recording();
    await wait(3500);
    const later = await size();
    check('UI-MN12', 'Minimise the bar while recording, off: the bar goes full at once, and the next recording stays full', Boolean(fullNow) && later === 'full' && settingsC().minimise_bar === false && settingsC().minimise_bar_chosen === true, JSON.stringify({ fullNow, later, saved: settingsC().minimise_bar }));

    // A window opened by hand remains the same window across both ways of revealing the controls.
    await w.click('#tx-pop', { force: true });
    const manual = await pageC('sidepanel.html');
    const separate = async mode => await until(async () => (await size()) === mode, 4000) &&
      manual && sideWindow() === manual && settingsC().transcript.popped && await w.isHidden('#tx');
    await doubleClickGap();
    await w.mouse.move(1, 1);
    const keptSmall = await separate('small');
    await move(-12);
    const keptPeek = await separate('peek');
    // Explicit size changes work even when a notification is holding the peek open.
    await doubleClickGap();
    const keptFull = await separate('full');
    await doubleClickGap();
    const foldedAgain = await separate('small');
    await w.locator('#expand').click({ timeout: 4000 });
    check('UI-MN18', 'a manual pop-out stays separate through shrink, hover and Expand',
      keptSmall && keptPeek && keptFull && foldedAgain && await separate('peek'));
  }
  await request(epC, 'POST', '/stop', {}, 30_000);
  await idle();
  await browserC.close().catch(() => {});
} catch (error) {
  failed += 1;
  console.log(`FAIL  the consent check stopped: ${error && error.stack ? error.stack : error}`);
} finally {
  await closeApp(appC, epC);
}

// ----- Tips (lib/tips.js), in an app of their own that records as if on a Mac with the consent app's stand-ins. Its
// clock for tips is shortened (CALL_MD_QA_TIP_MINUTE_MS, development only): a call's first minute is 2 s here, and the
// checks during a call come every 6 s. Which tip is due is set by its counts in settings (tips.seen), as a person's
// own use leaves them: every other tip is done, so the one a case needs is the only one that can show. The day's idle
// tip is used up at launch, so each case starts its own idle moment (idle_at 0, then the controls shown).
const dataT = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-app-tips-'));
const TIP_MINUTE = 2000;
const TIPS = ['live-ask', 'shortcut', 'pop-out', 'pin', 'screen-pause', 'answer-here', 'open-calls', 'connect', 'meetings', 'summary-focus'];
const onlyDue = (...ids) => Object.fromEntries(TIPS.filter((id) => !ids.includes(id)).map((id) => [id, { shown: 1, done: true, closed: 0, last: 0 }]));
const settingsT = () => JSON.parse(fs.readFileSync(path.join(dataT, 'settings.json'), 'utf8'));
/** Settings changed as the person's own use would leave them (the app reads settings.json each time). */
// The connect tip is the second unasked offer, due a few days after the Saved card's (lib/connect-card.js): each patch
// makes it due again, as the cases here use it as the tip they show.
const CONNECT_DUE = () => ({ count: 1, last: Date.now() - 4 * 24 * 60 * 60 * 1000 });
const patchT = (patch) => fs.writeFileSync(path.join(dataT, 'settings.json'), JSON.stringify({ ...settingsT(), assistants: { ...(settingsT().assistants || {}), asked: CONNECT_DUE() }, ...patch }));
const seenT = (id) => (settingsT().tips.seen || {})[id] || null;
const tipEventsT = () => {
  try {
    return fs.readFileSync(path.join(dataT, 'logs', 'recorder.log'), 'utf8').split('\n').filter((l) => l.includes('"msg":"tip"')).map((l) => JSON.parse(l)).map((e) => `${e.id}:${e.what}`);
  } catch {
    return [];
  }
};
fs.writeFileSync(
  path.join(dataT, 'settings.json'),
  JSON.stringify({ ...fullBarSettings, signin_prompted: true, recording_notice: false, detect_calls: false, welcomed: true, setup: { done: true }, assistants: { asked: CONNECT_DUE() }, tips: { seen: onlyDue('connect'), idle_at: Date.now() }, auth: { issuer: `http://127.0.0.1:${hang.address().port}`, api_base: `http://127.0.0.1:${api.address().port}` } })
);
fs.writeFileSync(FEED, ''); // the consent app's words are done with: this app's transcript starts empty
// The windows on screen, as macOS would list them (CALL_MD_QA_WINDOWS, development only): none sharing, until UI-TP11.
const WINDOWS_T = path.join(dataT, 'qa-windows.json');
fs.writeFileSync(WINDOWS_T, '[]');
const PORTT = await freePort();
const envT = { ...env, CALL_MD_ASSISTANT_APPS: 'claude,chatgpt', CALL_MD_MEETINGS_DIR: path.join(dataT, 'Call.md'), CALL_MD_APPS_DIR: path.join(dataT, 'Applications'), CALL_MD_QA_PLATFORM: 'darwin', CALL_MD_QA_TIP_MINUTE_MS: String(TIP_MINUTE), CALL_MD_QA_WINDOWS: WINDOWS_T };
const appT = spawn(ELECTRON, ['--no-sandbox', `--remote-debugging-port=${PORTT}`, '--memory-credentials', path.join(ROOT, 'recorder', 'main.js'), `--data-dir=${dataT}`, `--runtime=${RUNTIMEC}`], { stdio: 'ignore', env: envT });
let epT = null;
try {
  for (let i = 0; i < 60 && !(epT = recorderEndpoint(dataT)); i += 1) await wait(500);
  if (!epT) throw new Error('the tips app did not start');
  const statusT = () => request(epT, 'GET', '/status');
  const signed = await request(epT, 'POST', '/signin', { api_key: GOOD_KEY });
  if (!signed || signed.ok === false) throw new Error(`the tips app could not sign in: ${JSON.stringify(signed)}`);
  const browserT = await chromium.connectOverCDP(`http://127.0.0.1:${PORTT}`);
  const pagesT = () => browserT.contexts().flatMap((c) => c.pages());
  const pageT = (name) => until(() => pagesT().find((p) => !p.isClosed() && p.url().endsWith(name)), 6000);
  const wT = await pageT('widget.html');
  /** The tip on the controls, as drawn: null when the panel shows none. */
  const barTip = () =>
    wT.evaluate(() => {
      const panel = document.getElementById('panel');
      if (panel.hidden || !panel.classList.contains('show') || panel.dataset.kind !== 'tip') return null;
      const tile = document.getElementById('msg-tile');
      return {
        title: document.getElementById('msg-tag').textContent,
        line: document.getElementById('msg-text').textContent,
        actions: [...document.querySelectorAll('#msg-actions button')].map((b) => b.textContent),
        banner: panel.classList.contains('banner'),
        icon: tile.dataset.icon,
        tone: [...tile.classList].filter((c) => c.startsWith('tone-')).join(),
        closable: !document.getElementById('msg-close').hidden,
        drains: getComputedStyle(panel, '::after').animationName,
      };
    });
  const panelKind = () => wT.evaluate(() => (document.getElementById('panel').hidden ? null : document.getElementById('panel').dataset.kind || null));
  const showTip = () => until(barTip, 4000);
  /** Nothing about tips on the controls for a while: the moment came, and no tip showed. */
  const noTip = async (ms = 1500) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await barTip()) return false;
      await wait(150);
    }
    return true;
  };
  const closeTipCard = () => wT.evaluate(() => document.getElementById('msg-close').click());
  // Setup's card is a question, so no tip shows over it: it goes first, as the person closes it once signed in.
  await wT.evaluate(() => window.callmd.send('widget', { type: 'pill-action', id: 'dismiss', slot: 'setup' }));
  await until(() => wT.evaluate(() => document.getElementById('panel').hidden), 3000);
  const idleMoment = async (patch = {}) => {
    patchT({ ...patch, tips: { ...settingsT().tips, idle_at: 0, ...(patch.tips || {}) } });
    await request(epT, 'POST', '/show', {});
  };

  // The idle controls: "Ask about any call" (nothing set up to ask in) as a neutral banner, the grey info tile, its
  // line, Connect, the ×, and the drain line; it counts as shown once, and the day's idle tip is used up.
  await idleMoment();
  const idleTip = await showTip();
  await wait(400);
  check(
    'UI-TP01',
    'a tip shows on the idle controls: a banner with the grey info tile, its title and line, one action, ×, and the drain line; it counts once it is on screen',
    Boolean(idleTip) && idleTip.title === 'Ask about any call' && idleTip.line === 'Connect Claude or ChatGPT to your calls.' && idleTip.actions.join() === 'Connect' && idleTip.banner && idleTip.icon === 'info' && idleTip.tone === 'tone-q' &&
      idleTip.closable && idleTip.drains === 'drain-x' && seenT('connect').shown === 1 && settingsT().tips.idle_at > 0 && tipEventsT().join() === 'connect:shown',
    JSON.stringify({ idleTip, seen: seenT('connect'), events: tipEventsT() })
  );
  // Connect opens what the controls already have: the connect card, its choice first (both apps here). The tip is done.
  await wT.evaluate(() => [...document.querySelectorAll('#msg-actions button')].find((b) => b.textContent === 'Connect').click());
  const asked = await until(() => wT.evaluate(() => (document.getElementById('panel').hidden || document.getElementById('setup').hidden ? null : document.querySelector('#setup .su-text').textContent)), 3000);
  check('UI-TP02', "a tip's action opens the feature Call.md already has (Connect: the connect card, choosing Claude or ChatGPT), and the tip is done", asked === 'Ask about your calls in Claude or ChatGPT' && seenT('connect').done === true && tipEventsT().join() === 'connect:shown,connect:used', JSON.stringify({ asked, seen: seenT('connect') }));
  await wT.evaluate(() => document.querySelector('#setup .su-head .close').click()); // the card's ×: Not now
  await until(() => wT.evaluate(() => document.getElementById('panel').hidden || document.getElementById('setup').hidden || null), 3000);

  // Six shows at most, and two ×: a tip at five shows comes a sixth time, and then is done; one closed once, a second
  // × makes it done. Neither comes back, even when the day's idle tip is free again.
  await idleMoment({ tips: { seen: { ...onlyDue('connect'), connect: { shown: 5, done: false, closed: 0, last: 0 } } } });
  const sixth = await showTip();
  const sixthSeen = seenT('connect');
  await closeTipCard();
  await idleMoment();
  check('UI-TP03', 'each tip shows at most six times: the sixth show makes it done, and it never comes back', Boolean(sixth) && sixthSeen.shown === 6 && sixthSeen.done === true && (await noTip()), JSON.stringify(sixthSeen));
  await idleMoment({ tips: { seen: { ...onlyDue('connect'), connect: { shown: 1, done: false, closed: 1, last: 0 } } } });
  const again = await showTip();
  await closeTipCard();
  const closedTwice = await until(() => (seenT('connect').closed === 2 ? seenT('connect') : null), 2000);
  await idleMoment();
  check('UI-TP04', 'a tip closed twice is done and never comes back; each × counts', Boolean(again) && Boolean(closedTwice) && closedTwice.done === true && (await noTip()) && tipEventsT().slice(-2).join() === 'connect:shown,connect:closed', JSON.stringify(closedTwice));

  // Show tips off: no tip, at a moment that would show one; on again, it shows.
  const fresh = { tips: { seen: onlyDue('connect') } };
  await idleMoment({ ...fresh, show_tips: false });
  const offQuiet = await noTip();
  await idleMoment({ show_tips: true });
  const onAgain = await showTip();
  await closeTipCard();
  check('UI-TP05', 'with Show tips off no tip shows; turned on again, the same moment shows one', offQuiet && Boolean(onAgain));

  // Pause cards and reminders holds tips too, and they come back once it ends.
  await idleMoment({ ...fresh, dnd_until: Date.now() + 3_600_000 });
  const pausedQuiet = await noTip();
  await idleMoment({ dnd_until: 0 });
  const afterPause = await showTip();
  await closeTipCard();
  check('UI-TP06', 'do not disturb holds tips; once it ends, a tip can show', pausedQuiet && Boolean(afterPause));

  // Sharing the screen holds tips: Zoom's share toolbar is on screen (lib/screen-share.js); once it goes, a tip shows.
  fs.writeFileSync(WINDOWS_T, JSON.stringify([{ app: 'zoom.us', title: 'zoom share toolbar window', layer: 3, width: 420, height: 52 }, { app: 'Finder', title: 'Documents', layer: 0, width: 900, height: 600 }]));
  await idleMoment(fresh);
  const sharingQuiet = await noTip();
  fs.writeFileSync(WINDOWS_T, '[]');
  await idleMoment();
  const afterShare = await showTip();
  await closeTipCard();
  check('UI-TP11', 'never while the screen is shared: Zoom sharing holds the tip; once sharing stops, it shows', sharingQuiet && Boolean(afterShare));

  // One tip at a time: the Call.md window opens with its tip at the foot of the sidebar, and the controls show none
  // while it is there; closed, the controls can show one again.
  patchT({ ...fresh, tips: { seen: onlyDue('connect'), idle_at: 0 } });
  await request(epT, 'POST', '/settings', {});
  const appPage = await pageT('app.html');
  const windowTip = appPage ? await until(() => appPage.evaluate(() => (document.getElementById('tip-card').hidden ? null : document.querySelector('#tip-card .tip-title').textContent)), 5000) : null;
  await idleMoment();
  const heldBack = await noTip(2000);
  if (appPage) await appPage.evaluate(() => document.querySelector('#tip-card .tip-close').click());
  const windowClosed = await until(() => appPage.evaluate(() => document.getElementById('tip-card').hidden), 3000);
  patchT({ tips: { seen: { ...onlyDue('connect'), connect: { shown: 0, done: false, closed: 0, last: 0 } }, idle_at: 0 } });
  await request(epT, 'POST', '/show', {});
  const barAfter = await showTip();
  await closeTipCard();
  check('UI-TP07', 'one tip at a time: while the window shows its tip the controls show none; once it is closed they can', windowTip === 'Ask about any call' && heldBack && Boolean(windowClosed) && Boolean(barAfter), JSON.stringify({ windowTip, heldBack, windowClosed, barAfter: Boolean(barAfter) }));
  if (appPage) await appPage.evaluate(() => window.close()).catch(() => {});

  // A call: "Mark a moment" is the only tip due. None in the call's first minute; at a minute it shows, with Show
  // transcript. A question (the quit card) takes its place, and it doesn't come back.
  patchT({ tips: { seen: onlyDue('pin'), idle_at: Date.now() } });
  await request(epT, 'POST', '/start', { title: 'QA tips call' });
  const live = await until(async () => ((await statusT()).status === 'recording' ? true : null), 10_000);
  const earlyQuiet = await noTip(TIP_MINUTE - 300);
  const callTip = await until(barTip, 12_000, 100);
  const shownAt = (await statusT()).meeting;
  check(
    'UI-TP08',
    "nothing in a call's first minute: the call's tip shows only once a minute of the call has passed",
    Boolean(live) && earlyQuiet && Boolean(callTip) && callTip.title === 'Mark a moment' && callTip.actions.join() === 'Show transcript' && shownAt && shownAt.elapsed_sec >= TIP_MINUTE / 1000,
    JSON.stringify({ elapsed: shownAt && shownAt.elapsed_sec, callTip })
  );
  await wT.evaluate(() => window.callmd.send('widget', { type: 'option-action', id: 'quit' }));
  const quitCard = await until(async () => ((await panelKind()) === 'quit' ? true : null), 3000);
  await wT.evaluate(() => window.callmd.send('widget', { type: 'pill-action', id: 'quit-cancel', slot: 'quit' }));
  await until(async () => ((await panelKind()) === 'quit' ? null : true), 3000);
  check('UI-TP09', 'a question card replaces a tip, and the tip does not come back after it', Boolean(quitCard) && (await noTip(2500)), JSON.stringify({ quitCard }));

  // One tip per call: another tip is due now ("Pop out the transcript"), and the checks every few minutes pass by.
  patchT({ tips: { ...settingsT().tips, seen: { ...settingsT().tips.seen, 'pop-out': { shown: 0, done: false, closed: 0, last: 0 }, pin: { shown: 0, done: false, closed: 0, last: 0 } } } });
  const oneQuiet = await noTip(2 * 3 * TIP_MINUTE + 1000);
  check('UI-TP10', 'at most one tip per call: no second tip at the next checks, though one is due', oneQuiet && tipEventsT().filter((e) => e.endsWith(':shown')).slice(-1).join() === 'pin:shown');
  await request(epT, 'POST', '/stop', {}, 30_000);
  await until(async () => ((await statusT()).status === 'idle' ? true : null), 20_000);

  // "Ask Claude while the call happens": Claude connected, the during-call switch off, five minutes into a call. Its
  // two actions; Every call turns "During each call · Open Claude" on, and the tip is done.
  patchT({ assistants: { ...(settingsT().assistants || {}), claude: 'added', default: 'claude' }, tips: { seen: onlyDue('live-ask'), idle_at: Date.now() } });
  await request(epT, 'POST', '/start', { title: 'QA live ask tip' });
  await until(async () => ((await statusT()).status === 'recording' ? true : null), 10_000);
  const askTip = await until(barTip, 30_000, 200);
  const askAt = (await statusT()).meeting;
  const looks = await wT.evaluate(() => [...document.querySelectorAll('#msg-actions button')].map((b) => b.className).join());
  await wT.evaluate(() => [...document.querySelectorAll('#msg-actions button')].find((b) => b.textContent === 'Every call').click());
  const switchedOn = await until(() => ((settingsT().assistants || {}).open_during === true ? true : null), 3000);
  check(
    'UI-TP12',
    'during a call, five minutes in, with Claude connected and the during-call switch off: "Ask Claude while the call happens" with Ask now and Every call; Every call turns the switch on',
    Boolean(askTip) && askTip.title === 'Ask Claude while the call happens' && askTip.actions.join() === 'Ask now,Every call' && askAt && askAt.elapsed_sec >= (5 * TIP_MINUTE) / 1000 && Boolean(switchedOn) && seenT('live-ask').done === true && looks === 'primary,quiet',
    JSON.stringify({ askTip, looks, elapsed: askAt && askAt.elapsed_sec, open_during: (settingsT().assistants || {}).open_during })
  );
  await request(epT, 'POST', '/stop', {}, 30_000);
  await until(async () => ((await statusT()).status === 'idle' ? true : null), 20_000);
  await browserT.close().catch(() => {});
} catch (error) {
  failed += 1;
  console.log(`FAIL  the tips check stopped: ${error && error.stack ? error.stack : error}`);
} finally {
  await closeApp(appT, epT);
}

// ----- A saved sign-in Call.md cannot read (INST-81), in a second app on a data folder of its own.
// A stand-in for the VideoDB SDK in its runtime gets the start past "not fully installed", and auth.enc
// holds what this version does not open: a file it did not write, as an earlier version's sign-in is
// (kept with the keychain, which Call.md no longer asks on macOS and Linux). This app runs without
// --memory-credentials, so what it saves goes to the data folder as it does for a person.
const data2 = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-app-keychain-'));
const RUNTIME2 = path.join(data2, 'runtime-qa');
const sdkDir = path.join(RUNTIME2, 'node_modules', 'videodb');
fs.mkdirSync(sdkDir, { recursive: true });
fs.writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({ name: 'videodb', version: '0.0.0-qa', exports: { '.': './index.js', './capture': './capture.js' } }));
fs.writeFileSync(path.join(sdkDir, 'index.js'), "module.exports = { connect() { throw new Error('the QA stand-in never connects'); } };\n");
fs.writeFileSync(path.join(sdkDir, 'capture.js'), 'module.exports = { CaptureClient: class CaptureClient {} };\n');
fs.writeFileSync(path.join(data2, 'auth.enc'), 'a sign-in this version cannot open');
// It also holds what an earlier build's Google Calendar connection left: its settings, its tokens and the meetings it read.
fs.writeFileSync(path.join(data2, 'settings.json'), JSON.stringify({ signin_prompted: true, show_tips: false, calendar: { offered: true, error: false }, auth: { issuer: `http://127.0.0.1:${hang.address().port}`, api_base: `http://127.0.0.1:${api.address().port}` } }));
fs.writeFileSync(path.join(data2, 'calendar.enc'), 'tokens an earlier build saved');
const inHours = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
fs.writeFileSync(
  path.join(data2, 'upcoming.json'),
  JSON.stringify({ generated_at: new Date().toISOString(), source: 'google', claude_at: new Date().toISOString(), events: [{ id: 'g1', title: 'From Google', start: inHours(3), end: inHours(4), from: 'google' }, { id: 'c1', title: 'From Claude', start: inHours(5), end: inHours(6) }] })
);
const PORT2 = await freePort();
const env2 = { ...env, CALL_MD_MEETINGS_DIR: path.join(data2, 'Call.md'), CALL_MD_APPS_DIR: path.join(data2, 'Applications') };
const app2 = spawn(ELECTRON, ['--no-sandbox', `--remote-debugging-port=${PORT2}`, path.join(ROOT, 'recorder', 'main.js'), `--data-dir=${data2}`, `--runtime=${RUNTIME2}`], { stdio: 'ignore', env: env2 });
let ep2 = null;
let savedSignIn = null; // what the sign-in below left in the data folder, for the restart after it
try {
  for (let i = 0; i < 60 && !(ep2 = recorderEndpoint(data2)); i += 1) await wait(500);
  if (!ep2) throw new Error('the second app did not start');
  const browser2 = await chromium.connectOverCDP(`http://127.0.0.1:${PORT2}`);
  const widget2 = await until(() => browser2.contexts().flatMap((c) => c.pages()).find((p) => !p.isClosed() && p.url().endsWith('widget.html')), 6000);
  const said = 'Sign in again. Call.md could not read the sign-in it saved on this computer.';
  const shown = await until(async () => (await widget2.textContent('#setup').catch(() => '')).includes(said), 8000);
  const card2 = await widget2.evaluate(() => ({ text: (document.querySelector('#setup .su-text') || {}).textContent || '', close: Boolean(document.querySelector('#setup .su-head .close')) })).catch(() => ({}));
  const st2 = await request(ep2, 'GET', '/status');
  check('UI-W18', 'a saved sign-in Call.md cannot read: at launch setup\'s card says so, with no ×', Boolean(shown) && !card2.close && st2.signed_in === false, JSON.stringify(card2));

  // ----- An earlier build's Google Calendar connection: its tokens and its meetings go at launch, Claude's meetings stay, and Settings has no Calendar row.
  await request(ep2, 'POST', '/settings', {});
  const set2 = await until(() => browser2.contexts().flatMap((c) => c.pages()).find((p) => !p.isClosed() && p.url().endsWith('settings.html')), 6000);
  const reminders2 = await until(() => set2.evaluate(() => (document.getElementById('reminders').value ? { row: document.getElementById('calendar-row') !== null, value: document.getElementById('reminders').value } : null)).catch(() => null), 6000);
  const upcoming2 = JSON.parse(fs.readFileSync(path.join(data2, 'upcoming.json'), 'utf8'));
  const calendarGone = !fs.existsSync(path.join(data2, 'calendar.enc')) && upcoming2.events.map((e) => e.id).join() === 'c1' && upcoming2.source === 'calendar';
  check('UI-S31', "an earlier build's Google Calendar connection is removed at launch, Claude's meetings stay, and Settings has no Calendar row", calendarGone && Boolean(reminders2) && !reminders2.row && reminders2.value === '2', `${JSON.stringify(reminders2)} | ${JSON.stringify(upcoming2)}`);

  // ----- Signing in again writes the sign-in afresh. On macOS and Linux: encrypted with Call.md's own key file,
  // both readable only by this account, and never through the keychain (main.js hands Electron's safeStorage
  // over on Windows only, so a use of it here would fail the sign-in: credentials.test.js). Windows keeps its own storage.
  const signed2 = await request(ep2, 'POST', '/signin', { api_key: GOOD_KEY });
  const in2 = await until(async () => { const r = await request(ep2, 'GET', '/status'); return r.signed_in ? r : null; }, 6000);
  const authFile = path.join(data2, 'auth.enc');
  const keyFile = path.join(data2, 'credentials.key');
  const authBytes = fs.existsSync(authFile) ? fs.readFileSync(authFile) : Buffer.alloc(0);
  const ownFormat = authBytes.subarray(0, 5).equals(Buffer.from([0x43, 0x4d, 0x53, 0x46, 0x01])); // "CMSF", version 1 (recorder/lib/secret-file.js)
  const modes = [authFile, keyFile].map((f) => (fs.existsSync(f) ? (fs.statSync(f).mode & 0o777).toString(8) : 'missing')).join(' ');
  const kept = process.platform === 'win32' ? authBytes.length > 0 && !ownFormat && !fs.existsSync(keyFile) : ownFormat && modes === '600 600' && fs.readFileSync(keyFile).length === 32;
  const logText2 = fs.readFileSync(path.join(data2, 'logs', 'recorder.log'), 'utf8');
  const plain = authBytes.includes(Buffer.from(GOOD_KEY)) || logText2.includes(GOOD_KEY) || (fs.existsSync(keyFile) && (logText2.includes(fs.readFileSync(keyFile).toString('hex')) || logText2.includes(fs.readFileSync(keyFile).toString('base64'))));
  check(
    'UI-W25',
    process.platform === 'win32' ? "signing in again replaces the unreadable sign-in, kept with Windows' own storage" : "signing in again replaces the unreadable sign-in, encrypted with Call.md's own key file: both files are readable only by this account, and neither the key nor the sign-in is in the log",
    Boolean(signed2) && signed2.ok !== false && Boolean(in2) && kept && !plain,
    `${JSON.stringify(signed2)} | own format: ${ownFormat} | modes: ${modes}`
  );
  savedSignIn = { auth: authBytes, key: fs.existsSync(keyFile) ? fs.readFileSync(keyFile) : null };
  await browser2.close().catch(() => {});
} catch (error) {
  failed += 1;
  console.log(`FAIL  the saved sign-in check stopped: ${error && error.stack ? error.stack : error}`);
} finally {
  await closeApp(app2, ep2);
}

// ----- The same data folder, started again: the person is still signed in, from the files alone.
if (savedSignIn) {
  fs.rmSync(path.join(data2, 'recorder.json'), { force: true });
  // This account has run out of credits since the last launch.
  fs.writeFileSync(path.join(sdkDir, 'index.js'), `${keepMeetings}module.exports = helpers.fakeSdk({ usage: { creditBalance: 0 } }).sdk;`);
  const port2b = await freePort();
  const app2b = spawn(ELECTRON, ['--no-sandbox', `--remote-debugging-port=${port2b}`, path.join(ROOT, 'recorder', 'main.js'), `--data-dir=${data2}`, `--runtime=${RUNTIME2}`], { stdio: 'ignore', env: env2 });
  let ep2b = null;
  try {
    for (let i = 0; i < 60 && !(ep2b = recorderEndpoint(data2)); i += 1) await wait(500);
    if (!ep2b) throw new Error('the second app did not start again');
    const again = await until(async () => { const r = await request(ep2b, 'GET', '/status'); return r.signed_in ? r : null; }, 6000);
    const log2 = fs.readFileSync(path.join(data2, 'logs', 'recorder.log'), 'utf8');
    const unread = log2.split('\n').filter((line) => line.includes('the saved sign-in could not be read')).length; // once, at the first start
    const sameFiles = fs.readFileSync(path.join(data2, 'auth.enc')).equals(savedSignIn.auth) && (savedSignIn.key ? fs.readFileSync(path.join(data2, 'credentials.key')).equals(savedSignIn.key) : true);
    check('UI-W26', 'after a restart the person is still signed in, read from the saved files, which are as they were', Boolean(again) && again.signed_in === true && unread === 1 && sameFiles, `signed in: ${Boolean(again)} | unreadable lines: ${unread} | same files: ${sameFiles}`);

    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port2b}`);
    const page = (name) => until(() => browser.contexts().flatMap((c) => c.pages()).find((p) => !p.isClosed() && p.url().endsWith(name)), 6000);
    const widget = await page('widget.html');
    const status = () => request(ep2b, 'GET', '/status');
    const blocked = async () => {
      return until(() => widget.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('#panel button')).filter((b) => b.offsetWidth);
        return buttons.some((b) => b.matches('.primary') && b.textContent === 'Add credit') &&
          buttons.some((b) => b.matches('.quiet') && b.textContent === 'Switch account');
      }), 10000);
    };
    const canSwitch = await blocked();
    await widget.click('#panel button:has-text("Switch account")', { force: true, timeout: 3000 });
    const switched = await until(async () => (await status()).signing_in && !(await status()).signed_in, 3000);
    check('UI-W51', 'Switch account starts a fresh sign-in from the credit card', canSwitch && switched);
    await request(ep2b, 'POST', '/signin', { api_key: GOOD_KEY });
    const blockedAgain = await blocked();
    await request(ep2b, 'POST', '/settings', { focus: 'apikey' });
    const st = await page('settings.html');
    await st.click('#auth:has-text("Sign out")', { timeout: 5000 });
    const cleared = await until(() => widget.evaluate(() => {
      const p = document.querySelector('#panel');
      return p.innerText.includes('Sign in with VideoDB') && !p.innerText.includes('Switch account');
    }), 1500);
    check('UI-W52', 'signing out in Settings immediately replaces the credit card with sign-in', blockedAgain && cleared && !(await status()).signed_in);
    await browser.close();
  } catch (error) {
    failed += 1;
    console.log(`FAIL  the restart check stopped: ${error && error.stack ? error.stack : error}`);
  } finally {
    await closeApp(app2b, ep2b);
  }
}

// ----- Quit during a recording (UI-Q*), in an app of its own: asked on a card on the controls, never with a system
// alert, which can open out of sight and stop every Call.md window taking clicks; and Send feedback… saves without
// a save panel. The app starts from a small wrapper that writes down every system dialog Call.md opens and answers
// it at once, as Cancel, so the check can tell none was asked. Its Downloads folder is a throwaway one, and a file
// it shows in Finder or Explorer is written down instead. Recordings use the recorder tests' stand-ins, with a capture program that keeps the recording
// file on this computer: after Stop it is still processing (being closed), so Stop and quit leaves Call.md waiting.
const dataQ = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-app-quit-'));
const RUNTIMEQ = path.join(dataQ, 'runtime-qa');
const sdkQ = path.join(RUNTIMEQ, 'node_modules', 'videodb');
fs.mkdirSync(sdkQ, { recursive: true });
fs.writeFileSync(path.join(sdkQ, 'package.json'), JSON.stringify({ name: 'videodb', version: '0.0.0-qa', exports: { '.': './index.js', './capture': './capture.js' } }));
fs.writeFileSync(path.join(sdkQ, 'index.js'), `// The app check's stand-in for the VideoDB SDK.\n${keepMeetings}module.exports = helpers.fakeSdk().sdk;\n`);
// The file is closed and VideoDB has it once the check writes qa-deliver: the recording is then processed.
const DELIVERQ = path.join(dataQ, 'qa-deliver');
fs.writeFileSync(
  path.join(sdkQ, 'capture.js'),
  `// The app check's stand-in for the capture program, keeping the recording file.\n${keepMeetings}const fs = require('fs');
const { FakeCaptureClient } = helpers;
FakeCaptureClient.local = true;
const poll = setInterval(() => {
  const c = FakeCaptureClient.instances.at(-1);
  if (!c || !fs.existsSync(${JSON.stringify(DELIVERQ)})) return;
  clearInterval(poll);
  c.fileReady();
  setTimeout(() => c.delivered(), 1500);
}, 300);
poll.unref();
module.exports = { CaptureClient: FakeCaptureClient };
`
);
const DIALOGS = path.join(dataQ, 'qa-dialogs.jsonl');
const MENUQ = path.join(dataQ, 'qa-app-menu.json'); // the Mac app menu as last set
const CLICKQ = path.join(dataQ, 'qa-menu-click.json'); // { n, path: [menu, item] }: the item the check picks
const WRAPQ = path.join(dataQ, 'qa-app');
fs.mkdirSync(WRAPQ);
fs.writeFileSync(path.join(WRAPQ, 'package.json'), JSON.stringify({ name: 'call-md-recorder', main: 'main.js' }));
fs.writeFileSync(
  path.join(WRAPQ, 'main.js'),
  `const fs = require('fs');
const { app, dialog, shell } = require('electron');
const note = (line) => fs.appendFileSync(${JSON.stringify(DIALOGS)}, JSON.stringify(line) + '\\n');
app.setPath('downloads', ${JSON.stringify(path.join(dataQ, 'Downloads'))});
shell.showItemInFolder = (p) => note({ shown: p });
for (const name of ['showMessageBox', 'showMessageBoxSync', 'showErrorBox', 'showSaveDialog', 'showSaveDialogSync', 'showOpenDialog', 'showOpenDialogSync', 'showCertificateTrustDialog']) {
  dialog[name] = (...args) => {
    const o = args.find((a) => a && typeof a === 'object' && typeof a.isDestroyed !== 'function') || {};
    note({ name, message: o.message || o.title || args.find((a) => typeof a === 'string') || null });
    if (name === 'showMessageBox') return Promise.resolve({ response: Number.isInteger(o.cancelId) ? o.cancelId : 0, checkboxChecked: false });
    if (name === 'showMessageBoxSync') return Number.isInteger(o.cancelId) ? o.cancelId : 0;
    if (name === 'showSaveDialog' || name === 'showOpenDialog') return Promise.resolve({ canceled: true, filePath: '', filePaths: [] });
    if (name === 'showSaveDialogSync' || name === 'showOpenDialogSync') return undefined;
    return name === 'showCertificateTrustDialog' ? Promise.resolve() : undefined;
  };
}
note({ armed: require('electron').dialog.showMessageBox.toString().includes('note(') });
// The Mac app menu as set, written to qa-app-menu.json; an item named in qa-menu-click.json is clicked, as a person picks it.
const { Menu } = require('electron');
const tree = (menu) => menu.items.map((i) => ({ label: i.label, role: i.role || null, type: i.type, enabled: i.enabled, accelerator: i.accelerator || null, submenu: i.submenu ? tree(i.submenu) : null }));
let appMenu = null;
const setMenu = Menu.setApplicationMenu.bind(Menu);
Menu.setApplicationMenu = (menu) => {
  appMenu = menu;
  fs.writeFileSync(${JSON.stringify(MENUQ)}, JSON.stringify(menu ? tree(menu) : null));
  return setMenu(menu);
};
let clicked = 0;
setInterval(() => {
  let c = null;
  try { c = JSON.parse(fs.readFileSync(${JSON.stringify(CLICKQ)}, 'utf8')); } catch { return; }
  if (!c || c.n <= clicked || !appMenu) return;
  clicked = c.n;
  let items = appMenu.items;
  let it = null;
  for (const label of c.path) {
    it = items.find((x) => x.label === label) || null;
    items = it && it.submenu ? it.submenu.items : [];
  }
  if (it && it.enabled) it.click();
  note({ menuClick: c.path, n: c.n, found: Boolean(it), enabled: Boolean(it && it.enabled) });
}, 100).unref();
require(${JSON.stringify(path.join(ROOT, 'recorder', 'main.js'))});
`
);
fs.writeFileSync(path.join(dataQ, 'settings.json'), JSON.stringify({ ...fullBarSettings, signin_prompted: true, show_tips: false, recording_notice: false, detect_calls: false, auth: { issuer: `http://127.0.0.1:${hang.address().port}`, api_base: `http://127.0.0.1:${api.address().port}` } }));
const settingsQ = () => JSON.parse(fs.readFileSync(path.join(dataQ, 'settings.json'), 'utf8'));
const dialogsQ = () => (fs.existsSync(DIALOGS) ? fs.readFileSync(DIALOGS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const logQ = () => { try { return fs.readFileSync(path.join(dataQ, 'logs', 'recorder.log'), 'utf8'); } catch { return ''; } };
const PORTQ = await freePort();
const envQ = { ...env, CALL_MD_MEETINGS_DIR: path.join(dataQ, 'Call.md'), CALL_MD_APPS_DIR: path.join(dataQ, 'Applications'), CALL_MD_QA_PLATFORM: 'darwin' };
const appQ = spawn(ELECTRON, ['--no-sandbox', `--remote-debugging-port=${PORTQ}`, '--memory-credentials', WRAPQ, `--data-dir=${dataQ}`, `--runtime=${RUNTIMEQ}`], { stdio: 'ignore', env: envQ });
const exitedQ = new Promise((resolve) => appQ.once('exit', () => resolve(true)));
let epQ = null;
try {
  for (let i = 0; i < 60 && !(epQ = recorderEndpoint(dataQ)); i += 1) await wait(500);
  if (!epQ) throw new Error('the quit app did not start');
  const statusQ = () => request(epQ, 'GET', '/status');
  const signed = await request(epQ, 'POST', '/signin', { api_key: GOOD_KEY });
  if (!signed || signed.ok === false) throw new Error(`the quit app could not sign in: ${JSON.stringify(signed)}`);
  const browserQ = await chromium.connectOverCDP(`http://127.0.0.1:${PORTQ}`);
  const wq = await until(() => browserQ.contexts().flatMap((c) => c.pages()).find((p) => !p.isClosed() && p.url().endsWith('widget.html')), 6000);
  // The card on the controls now: its kind, title, line and buttons (the main one marked *), and whether the controls show.
  const cardQ = () =>
    wq.evaluate(() => {
      const panel = document.getElementById('panel');
      const shown = !panel.hidden && !document.getElementById('msg').hidden;
      return {
        kind: shown ? panel.dataset.kind : null,
        title: shown ? document.getElementById('msg-tag').textContent : null,
        line: shown ? document.getElementById('msg-text').textContent : null,
        buttons: shown ? [...document.querySelectorAll('#msg-actions button')].map((b) => `${b.textContent}${b.classList.contains('primary') ? '*' : ''}`) : [],
        closable: shown && !document.getElementById('msg-close').hidden,
      };
    });
  const cardIs = (kind, ms = 5000) => until(async () => { const c = await cardQ(); return c.kind === kind ? c : null; }, ms);
  const cardGone = (kind) => until(async () => ((await cardQ()).kind !== kind ? true : null), 5000);
  const clickCard = (label) => wq.click(`#msg-actions button:has-text("${label}")`, { force: true });
  // Quit Call.md in the ⋮ list, as a person picks it.
  const quitFromList = async () => {
    if (await wq.evaluate(() => document.getElementById('more').hidden)) await wq.click('#more-btn', { force: true });
    await wq.click('#more .mi.quit', { force: true });
  };
  // Quit while the controls are hidden: the request the menu bar or tray menu's Quit sends (requestQuit), as the ⋮ list sends it.
  const quitHidden = () => wq.evaluate(() => send({ type: 'option-action', id: 'quit' }));

  // ----- The Mac app menu (UI-Q11 to UI-Q14): Call.md, File, Edit, View, Window and Help in a Mac app's order, each
  // item doing what the same item does elsewhere (a web page, the Call.md window, Settings, the diagnostics zip,
  // a recording), and Quit asking on the card. No message box or save panel on any of it (UI-Q09).
  const lastMenu = () => { try { return JSON.parse(fs.readFileSync(MENUQ, 'utf8')); } catch { return null; } };
  // A menu as its lines: "Label", "Label (off)" when greyed out, "---" for a separator.
  const menuLines = (items) => (items || []).map((i) => (i.type === 'separator' ? '---' : `${i.label}${i.enabled ? '' : ' (off)'}`));
  const menuNamed = (m, label) => ((m || []).find((i) => i.label === label) || {}).submenu;
  let menuClicks = 0;
  const pickMenu = async (...labels) => {
    menuClicks += 1;
    const n = menuClicks;
    fs.writeFileSync(CLICKQ, JSON.stringify({ n, path: labels }));
    return until(() => dialogsQ().find((l) => l.menuClick && l.n === n) || null, 3000);
  };
  const pagesQ = () => browserQ.contexts().flatMap((c) => c.pages()).filter((p) => !p.isClosed());
  const pageQ = (name) => until(() => pagesQ().find((p) => p.url().endsWith(name)) || null, 6000);
  const webOpened = (host) => logQ().split('\n').filter((l) => /a web page would open here/.test(l) && l.includes(`"${host}"`)).length;
  if (ON_MAC) {
    const idleMenu = await until(() => { const m = lastMenu(); const file = menuNamed(m, 'File'); return file && menuLines(file).includes('New Recording') ? m : null; }, 8000);
    const want = {
      'Call.md': ['About Call.md', '---', 'Settings…', '---', 'Services', '---', 'Hide Call.md', 'Hide Others', 'Show All', '---', 'Quit Call.md'],
      File: ['Open Call.md Window', 'New Recording', '---', 'Close Window'],
      View: ['Calls', 'Connect', 'Settings', '---', 'Reload', 'Toggle Developer Tools'], // a run from the source: Reload and the developer tools
      Window: ['Minimize', 'Zoom', '---', 'Call.md', '---', 'Bring All to Front'],
      Help: ['VideoDB Docs', 'Report an Issue', '---', 'Export Diagnostics…', '---', 'Restart Call.md'], // no updater in a source run: no Check for Updates…
    };
    const got = Object.fromEntries(Object.keys(want).map((k) => [k, menuLines(menuNamed(idleMenu, k))]));
    const tops = (idleMenu || []).map((i) => i.label);
    const keysShown = { settings: ((menuNamed(idleMenu, 'Call.md') || []).find((i) => i.label === 'Settings…') || {}).accelerator, quit: ((menuNamed(idleMenu, 'Call.md') || []).find((i) => i.label === 'Quit Call.md') || {}).accelerator, close: ((menuNamed(idleMenu, 'File') || []).find((i) => i.label === 'Close Window') || {}).accelerator };
    check(
      'UI-Q11',
      'on a Mac the app menu reads Call.md, File, Edit, View, Window, Help, each in a Mac app\'s order, with ⌘, ⌘Q and ⌘W',
      tops.join('|') === 'Call.md|File|Edit|View|Window|Help' && Object.keys(want).every((k) => got[k].join('|') === want[k].join('|')) &&
        keysShown.settings === 'CommandOrControl+,' && keysShown.quit === 'CommandOrControl+Q' && keysShown.close === 'CommandOrControl+W',
      JSON.stringify({ tops, got, keysShown })
    );

    // Each item does what the same item does in the other menus and on the controls.
    const routed = {};
    const docsBefore = webOpened('docs.videodb.io');
    const issuesBefore = webOpened('github.com');
    await pickMenu('Help', 'VideoDB Docs');
    await pickMenu('Help', 'Report an Issue');
    routed.webPages = Boolean(await until(() => (webOpened('docs.videodb.io') === docsBefore + 1 && webOpened('github.com') === issuesBefore + 1) || null, 4000));
    await pickMenu('File', 'Open Call.md Window');
    const appPage = await pageQ('app.html');
    const viewIs = (id) => appPage && until(() => appPage.evaluate((id) => document.getElementById(id).getAttribute('aria-current') === 'page', id).catch(() => false).then((v) => v || null), 4000);
    routed.window = Boolean(appPage);
    await pickMenu('View', 'Connect');
    routed.connect = Boolean(await viewIs('nav-connect'));
    await pickMenu('View', 'Calls');
    routed.calls = Boolean(await viewIs('nav-calls'));
    await pickMenu('View', 'Settings');
    routed.settings = Boolean(await pageQ('settings.html'));
    await pickMenu('View', 'Calls');
    await until(() => (!pagesQ().some((p) => p.url().endsWith('settings.html')) ? true : null), 4000);
    await pickMenu('Call.md', 'About Call.md');
    const aboutPage = await pageQ('settings.html');
    routed.about = Boolean(aboutPage) && Boolean(await until(() => aboutPage.evaluate(() => !document.getElementById('tab-about').hidden).catch(() => false).then((v) => v || null), 4000));
    await pickMenu('View', 'Calls');
    // The Call.md window away again, as the quit checks expect it.
    if (appPage) await appPage.evaluate(() => window.close()).catch(() => {});
    // New Recording starts a recording, as Record does.
    const viaMenu = await pickMenu('File', 'New Recording');
    routed.newRecording = Boolean(viaMenu && viaMenu.enabled) && Boolean(await until(async () => ((await statusQ()).status === 'recording' ? true : null), 10_000));
    check('UI-Q12', 'the app menu\'s items do what they say: Docs and Report an Issue open web pages, the window and its Calls, Connect, Settings and About, New Recording records', Object.values(routed).length === 7 && Object.values(routed).every(Boolean), JSON.stringify(routed));
  } else {
    await request(epQ, 'POST', '/start', { title: 'QA quit call' });
  }
  const recQ = await until(async () => ((await statusQ()).status === 'recording' ? true : null), 10_000);
  if (!recQ) throw new Error('the quit app did not start recording');
  await wait(800);
  await quitFromList();
  const asked = await cardIs('quit');
  await wait(1500);
  const stillRecording = (await statusQ()).status === 'recording';
  check(
    'UI-Q01',
    'Quit Call.md in the ⋮ list during a recording asks on a card above the bar, in the alert\'s words, and the recording carries on',
    Boolean(asked) && asked.title === 'Stop the recording and quit?' && asked.line === 'The recording is saved first. Call.md then stays closed, and meeting reminders stop, until you record again.' && asked.buttons.join('|') === 'Cancel|Stop and quit*' && asked.closable && stillRecording,
    JSON.stringify({ ...asked, stillRecording })
  );

  if (ON_MAC) {
    const liveMenu = await until(() => { const m = lastMenu(); const file = menuNamed(m, 'File'); return file && menuLines(file).includes('New Recording (off)') ? m : null; }, 6000);
    await clickCard('Cancel');
    await cardGone('quit');
    await wait(500);
    await pickMenu('Call.md', 'Quit Call.md');
    const askedByMenu = await cardIs('quit');
    await wait(800);
    check(
      'UI-Q13',
      'during the recording the app menu greys out New Recording and Restart, and its Quit Call.md asks on the same card while the recording goes on',
      Boolean(liveMenu) && menuLines(menuNamed(liveMenu, 'Help')).includes('Restart Call.md (off)') && Boolean(askedByMenu) && askedByMenu.title === 'Stop the recording and quit?' && (await statusQ()).status === 'recording',
      JSON.stringify({ file: liveMenu && menuLines(menuNamed(liveMenu, 'File')), help: liveMenu && menuLines(menuNamed(liveMenu, 'Help')), askedByMenu })
    );
  }
  await clickCard('Cancel');
  const cancelled = await cardGone('quit');
  await wait(1500);
  check('UI-Q02', 'Cancel closes the card and the recording goes on', Boolean(cancelled) && (await statusQ()).status === 'recording' && appQ.exitCode === null);

  // Hidden by the person: the controls come back for the card. Quit again while it is open asks no second question.
  await wq.evaluate(() => send({ type: 'option-action', id: 'hide' }));
  const hidden = await until(() => settingsQ().widget.visible === false || null, 3000);
  const asksBefore = (logQ().match(/quit asks first/g) || []).length;
  await quitHidden();
  const back = await cardIs('quit');
  const shownAgain = await until(() => settingsQ().widget.visible === true || null, 3000);
  await quitHidden();
  await wait(600);
  const asks = (logQ().match(/quit asks first/g) || []).length - asksBefore;
  check('UI-Q03', 'with the controls hidden, Quit shows them with the card; Quit again keeps the one card', Boolean(hidden) && Boolean(back) && Boolean(shownAgain) && asks === 1 && (await cardQ()).kind === 'quit', JSON.stringify({ hidden: Boolean(hidden), back: Boolean(back), shownAgain: Boolean(shownAgain), asks }));
  await wq.evaluate(() => document.getElementById('msg-close').click());
  const closedX = await cardGone('quit');
  await wait(1000);
  check('UI-Q04', 'the × on the card is Cancel: the card goes and the recording goes on', Boolean(closedX) && (await statusQ()).status === 'recording');

  // Send feedback… in the ⋮ list during the recording: no save panel; the zip is in Downloads, shown, and the controls say so.
  if (await wq.evaluate(() => document.getElementById('more').hidden)) await wq.click('#more-btn', { force: true });
  await wq.click('#more .mi:has-text("Send feedback")', { force: true });
  const zipQ = await until(() => { try { return fs.readdirSync(path.join(dataQ, 'Downloads')).find((f) => /^Call\.md Diagnostics CM-\d{6}-[A-Z0-9]{4}\.zip$/.test(f)) || null; } catch { return null; } }, 8000);
  // (After any message already showing, as the start's "Audio only" hint.)
  const noticeQ = await until(async () => { const c = await cardQ(); return c.kind === 'hint' && /Downloads/.test(c.line) ? c : null; }, 15_000);
  const shownQ = dialogsQ().filter((l) => l.shown).map((l) => path.basename(l.shown));
  check('UI-Q10', 'Send feedback… during a recording opens no save panel: the zip goes to Downloads, is shown in Finder or Explorer, and the controls say so', Boolean(zipQ) && shownQ.includes(zipQ) && Boolean(noticeQ) && noticeQ.line === `Saved in Downloads as ${zipQ}.` && (await statusQ()).status === 'recording', JSON.stringify({ zipQ, shownQ, notice: noticeQ && noticeQ.line }));
  // Help ▸ Export Diagnostics… in the app menu does the same (UI-Q14): another zip in Downloads, said on the controls.
  if (ON_MAC) {
    const zipsBefore = fs.readdirSync(path.join(dataQ, 'Downloads'));
    await pickMenu('Help', 'Export Diagnostics…');
    const menuZip = await until(() => fs.readdirSync(path.join(dataQ, 'Downloads')).find((f) => /^Call\.md Diagnostics CM-\d{6}-[A-Z0-9]{4}\.zip$/.test(f) && !zipsBefore.includes(f)) || null, 8000);
    const menuNotice = await until(async () => { const c = await cardQ(); return c.kind === 'hint' && c.line === `Saved in Downloads as ${menuZip}.` ? c : null; }, 15_000);
    check('UI-Q14', 'Help ▸ Export Diagnostics… in the app menu saves the zip to Downloads with no save panel, and the controls say so', Boolean(menuZip) && Boolean(menuNotice) && (await statusQ()).status === 'recording', JSON.stringify({ menuZip, notice: menuNotice && menuNotice.line }));
    if (menuNotice) await wq.evaluate(() => document.getElementById('msg-close').click());
  }

  // Stop and quit: the recording stops and is saved, the controls go, and Call.md waits for it to be processed.
  await quitFromList();
  await cardIs('quit');
  await clickCard('Stop and quit');
  const stopped = await until(async () => { const s = await statusQ().catch(() => null); return s && s.status === 'idle' ? s : null; }, 20_000);
  const away = await until(() => settingsQ().widget.visible === false || null, 3000);
  const waits = await until(() => /quit waits for a recording still processing/.test(logQ()) || null, 5000);
  await wait(3000);
  check('UI-Q05', 'Stop and quit stops and saves the recording, the controls go, and Call.md waits for it to process', Boolean(stopped) && Boolean(away) && Boolean(waits) && appQ.exitCode === null, JSON.stringify({ stopped: Boolean(stopped), away: Boolean(away), waits: Boolean(waits) }));

  // Quit again while it processes: the controls come back with the processing card. Keep processing: they go again,
  // and Call.md still waits.
  await quitHidden();
  const processing = await cardIs('quit-now');
  const shownForIt = await until(() => settingsQ().widget.visible === true || null, 3000);
  if (processing) await clickCard('Keep processing');
  const kept = await cardGone('quit-now');
  const awayAgain = await until(() => settingsQ().widget.visible === false || null, 3000);
  await wait(2500);
  check(
    'UI-Q06',
    'Quit again while it processes shows the controls with "Your recording is still processing." (Quit now, Keep processing as the main button); Keep processing hides them and Call.md waits on',
    Boolean(processing) && processing.line === 'Call.md closes by itself once it is ready. Quit now, and it finishes the next time Call.md opens.' && processing.buttons.join('|') === 'Quit now|Keep processing*' && Boolean(shownForIt) && Boolean(kept) && Boolean(awayAgain) && appQ.exitCode === null,
    JSON.stringify({ processing, shownForIt: Boolean(shownForIt), kept: Boolean(kept), awayAgain: Boolean(awayAgain) })
  );

  // Opened again (a second launch) while Call.md waits to close: it stays open, and the processing card goes.
  await quitHidden();
  await cardIs('quit-now');
  const second = spawn(ELECTRON, ['--no-sandbox', WRAPQ, `--data-dir=${dataQ}`, `--runtime=${RUNTIMEQ}`], { stdio: 'ignore', env: envQ });
  const secondEnded = await Promise.race([new Promise((r) => second.once('exit', () => r(true))), wait(15_000).then(() => false)]);
  if (!secondEnded) second.kill();
  const calledOff = await until(() => /quit called off: reopened/.test(logQ()) || null, 5000);
  const cardOff = await cardGone('quit-now');
  const controlsBack = await until(() => settingsQ().widget.visible === true || null, 3000);
  check('UI-Q08', 'opened again while it waits to close: the quit is called off, the card goes and the controls show', Boolean(secondEnded) && Boolean(calledOff) && Boolean(cardOff) && Boolean(controlsBack) && appQ.exitCode === null, JSON.stringify({ secondEnded, calledOff: Boolean(calledOff), cardOff: Boolean(cardOff), controlsBack: Boolean(controlsBack) }));

  // Quit once more, then the recording is processed: Call.md closes by itself.
  const waitsBefore = (logQ().match(/quit waits for a recording still processing/g) || []).length;
  await quitHidden();
  const waitsAgain = await until(() => (logQ().match(/quit waits for a recording still processing/g) || []).length === waitsBefore + 1 || null, 5000);
  const opened = dialogsQ();
  await browserQ.close().catch(() => {});
  // Processed: Call.md closes by itself.
  fs.writeFileSync(DELIVERQ, '');
  const quitQ = await Promise.race([exitedQ, wait(30_000).then(() => false)]);
  check('UI-Q07', 'once the recording is processed, Call.md quits by itself', Boolean(waitsAgain) && quitQ === true);
  const armed = opened.filter((l) => 'armed' in l);
  const dialogs = opened.filter((l) => l.name);
  check('UI-Q09', 'no system dialog (a message box or a save panel) was opened on any of these paths', armed.length >= 1 && armed.every((l) => l.armed === true) && dialogs.length === 0, JSON.stringify(dialogs));
} catch (error) {
  failed += 1;
  console.log(`FAIL  the quit check stopped: ${error && error.stack ? error.stack : error}`);
} finally {
  await closeApp(appQ, epQ);
}

// ----- Recording a window (UI-P*), in a third app that records as if on a Mac, with stand-ins for
// VideoDB and the capture program: the SDK fakes from recorder/test/helpers.js, and a window list
// like the one getWindows gives, from a binary that can also switchWindow,
// setWindowEnabled and window:none. The capture stand-in writes the channels it was started
// with to qa-capture.json, its last switchWindow to qa-switch.json, its last
// setWindowEnabled to qa-enabled.json and every track it paused or resumed to qa-tracks.jsonl, lists
// the displays in qa-displays.json, and plays a window event written to qa-window-event.json.
const data3 = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-app-window-'));
const FEED3 = path.join(data3, 'qa-captions.jsonl'); // live transcript lines, as for the consent app (say3)
const SCREEN3 = path.join(data3, 'qa-screen.json'); // the windows on screen, for the screen-sharing check (CALL_MD_QA_WINDOWS)
fs.writeFileSync(SCREEN3, '[]');
const RUNTIME3 = path.join(data3, 'runtime-qa');
const sdk3 = path.join(RUNTIME3, 'node_modules', 'videodb');
const SECRET = 'Q3 layoffs - private';
fs.mkdirSync(sdk3, { recursive: true });
fs.writeFileSync(path.join(sdk3, 'package.json'), JSON.stringify({ name: 'videodb', version: '0.0.0-qa', binaryConfig: { version: 'qa' }, exports: { '.': './index.js', './capture': './capture.js' } }));
fs.writeFileSync(
  path.join(sdk3, 'index.js'),
  `// The app check's stand-in for the VideoDB SDK. helpers.js points the meetings folder at a temporary one; the app's own is kept.
const keep = process.env.CALL_MD_MEETINGS_DIR;
const helpers = require(${JSON.stringify(HELPERS)});
process.env.CALL_MD_MEETINGS_DIR = keep;
${feederOf(FEED3)}`
);
fs.writeFileSync(
  path.join(sdk3, 'capture.js'),
  `// The app check's stand-in for the capture program, with windows to pick from.
const fs = require('fs');
const path = require('path');
const keep = process.env.CALL_MD_MEETINGS_DIR;
const helpers = require(${JSON.stringify(HELPERS)});
process.env.CALL_MD_MEETINGS_DIR = keep;
const DATA = ${JSON.stringify(data3)};
helpers.FakeCaptureClient.windows = [{ ...helpers.FAKE_WINDOWS[0], title: ${JSON.stringify(SECRET)} }, ...helpers.FAKE_WINDOWS.slice(1)];
helpers.FakeCaptureClient.caps = { placeholder: true, switchWindow: true, setWindowEnabled: true };
const lastEvent = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA, 'qa-window-event.json'), 'utf8')).n || 0;
  } catch {
    return 0;
  }
};
const lastMeeting = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA, 'qa-meeting-event.json'), 'utf8')).n || 0;
  } catch {
    return 0;
  }
};
class CaptureClient extends helpers.FakeCaptureClient {
  // macOS's answers, as the app reads them (CALL_MD_QA_PERMISSIONS): no file, both granted.
  async requestPermission(kind) {
    await super.requestPermission(kind);
    let qa = {};
    try {
      qa = JSON.parse(fs.readFileSync(path.join(DATA, 'qa-permissions.json'), 'utf8'));
    } catch {}
    return qa[kind === 'microphone' ? 'mic' : 'screen'] || 'granted';
  }
  // Re-read on each list so attaching or removing a display also works with a kept capture process.
  async listChannels() {
    try {
      helpers.FakeCaptureClient.displays = JSON.parse(fs.readFileSync(path.join(DATA, 'qa-displays.json'), 'utf8'));
    } catch {
      helpers.FakeCaptureClient.displays = [];
    }
    return super.listChannels();
  }
  constructor(options) {
    super(options);
    // Capture 0.3.5's meeting signals, written to qa-meeting-event.json by the check.
    let heard = lastMeeting();
    this.meetingPoll = setInterval(() => {
      try {
        const e = JSON.parse(fs.readFileSync(path.join(DATA, 'qa-meeting-event.json'), 'utf8'));
        if (e.n > heard && !this.ended) {
          heard = e.n;
          this.emit(e.event, { event: e.event, timestamp: new Date().toISOString(), ...(e.payload || {}) });
        }
      } catch {
        // none yet
      }
    }, 150);
    this.meetingPoll.unref();
    let seen = lastEvent(); // an event from before this process is not about its window
    this.poll = setInterval(() => {
      try {
        const e = JSON.parse(fs.readFileSync(path.join(DATA, 'qa-window-event.json'), 'utf8'));
        if (e.n > seen) {
          seen = e.n;
          this.emitWindow(e.event, e.payload || {});
        }
      } catch {
        // no event yet
      }
    }, 150);
    this.poll.unref();
  }
  async startSession(cfg) {
    await super.startSession(cfg);
    fs.writeFileSync(path.join(DATA, 'qa-capture.json'), JSON.stringify(cfg.channels));
  }
  async switchWindow(params) {
    const r = await super.switchWindow(params);
    fs.writeFileSync(path.join(DATA, 'qa-switch.json'), JSON.stringify(params));
    return r;
  }
  async setWindowEnabled(params) {
    const r = await super.setWindowEnabled(params);
    fs.writeFileSync(path.join(DATA, 'qa-enabled.json'), JSON.stringify(params));
    return r;
  }
  async pauseTracks(tracks) {
    await super.pauseTracks(tracks);
    fs.appendFileSync(path.join(DATA, 'qa-tracks.jsonl'), JSON.stringify({ pause: tracks }) + '\\n');
  }
  async resumeTracks(tracks) {
    await super.resumeTracks(tracks);
    fs.appendFileSync(path.join(DATA, 'qa-tracks.jsonl'), JSON.stringify({ resume: tracks }) + '\\n');
  }
  async shutdown() {
    clearInterval(this.poll);
    return super.shutdown();
  }
}
module.exports = { CaptureClient };
`
);
fs.writeFileSync(
  path.join(data3, 'settings.json'),
  // Detected calls off for the window checks: their tokens count the capture processes started; on for the call card's checks.
  JSON.stringify({ ...fullBarSettings, signin_prompted: true, show_tips: false, detect_calls: false, window_last_app: 'Google Chrome', auth: { issuer: `http://127.0.0.1:${hang.address().port}`, api_base: `http://127.0.0.1:${api.address().port}` } })
);
const PORT3 = await freePort();
const MEETINGS3 = path.join(data3, 'Call.md');
// Recording a window is switched off in this release; this app turns it on (development only), so the picker and the screen icon stay checked.
const QA_PERMS3 = path.join(data3, 'qa-permissions.json'); // macOS's answers for this app and its capture stand-in
// Both assistants' apps stand as installed (development only), whatever this computer has.
const env3 = { ...env, CALL_MD_ASSISTANT_APPS: 'claude,chatgpt', CALL_MD_QA_PERMISSIONS: QA_PERMS3, CALL_MD_MEETINGS_DIR: MEETINGS3, CALL_MD_APPS_DIR: path.join(data3, 'Applications'), CALL_MD_QA_PLATFORM: 'darwin', CALL_MD_WINDOW_RECORDING: '1', CALL_MD_QA_DURING_MS: '4000', CALL_MD_QA_WINDOWS: SCREEN3 };
// Observe Electron itself. A renderer that keeps drawing cannot tell us that
// macOS briefly ordered its whole panel out or stopped forwarding mouse moves.
const focusLog3 = path.join(data3, 'widget-focus.log');
const entry3 = path.join(data3, 'observe-widget.cjs');
fs.writeFileSync(entry3, `
  const { app } = require('electron');
  const note = method => require('fs').appendFileSync(${JSON.stringify(focusLog3)}, method + '\\n');
  app.on('browser-window-created', (_, win) => {
    for (const method of ['focus', 'blur', 'setFocusable', 'hide']) {
      const original = win[method].bind(win);
      win[method] = (...args) => {
        if (win.webContents.getURL().endsWith('/widget.html')) note(method);
        return original(...args);
      };
    }
  });
  require(${JSON.stringify(path.join(ROOT, 'recorder', 'main.js'))});
`);
const app3 = spawn(ELECTRON, ['--no-sandbox', `--remote-debugging-port=${PORT3}`, '--memory-credentials', entry3, `--data-dir=${data3}`, `--runtime=${RUNTIME3}`], { stdio: 'ignore', env: env3 });
let ep3 = null;
try {
  for (let i = 0; i < 60 && !(ep3 = recorderEndpoint(data3)); i += 1) await wait(500);
  if (!ep3) throw new Error('the window app did not start');
  const st3 = () => request(ep3, 'GET', '/status');
  const signed = await request(ep3, 'POST', '/signin', { api_key: GOOD_KEY });
  if (!signed || signed.ok === false) throw new Error(`the window app could not sign in: ${JSON.stringify(signed)}`);
  const browser3 = await chromium.connectOverCDP(`http://127.0.0.1:${PORT3}`);
  const pages3 = () => browser3.contexts().flatMap((c) => c.pages());
  const page3 = (name) => until(() => pages3().find((p) => !p.isClosed() && p.url().endsWith(name)), 6000).then(tabbed);
  const w3 = await page3('widget.html');
  const text3 = (sel) => w3.textContent(sel).catch(() => '');

  // Settings on a Mac: a line on what the screen icon does, and no switch.
  await request(ep3, 'POST', '/settings', {});
  const set3 = await page3('settings.html');
  await until(() => set3.evaluate(() => document.getElementById('window-hint').textContent.length > 0), 4000);
  const macRow = await set3.evaluate(() => ({ box: Boolean(document.getElementById('record-window')), hint: document.getElementById('window-hint').textContent }));
  check('UI-S23', 'on a Mac Settings has no switch and says the screen button chooses a display or one window', !macRow.box && macRow.hint === 'Choose a display or one window with the screen button.', JSON.stringify(macRow));
  await set3.evaluate(() => window.close()).catch(() => {});

  // The screen button on the bar: before a call it names what the next recording records; during a call it is the
  // compact screen icon (live): on while it records, slashed while paused or with audio only.
  const icon3 = () =>
    w3.evaluate(() => {
      const chip = document.getElementById('ch-screen');
      const name = document.getElementById('screen-name').textContent;
      if (chip.hidden) return { hidden: true, on: false, off: false, away: false, title: '', name: '' };
      if (chip.classList.contains('live')) {
        const slashed = chip.classList.contains('slashed');
        return { hidden: false, live: true, on: !slashed, off: slashed, paused: chip.classList.contains('paused'), audio: chip.classList.contains('audio'), away: false, title: chip.dataset.tip, name, display: chip.classList.contains('is-display'), width: chip.getBoundingClientRect().width };
      }
      return { hidden: false, on: chip.classList.contains('on'), off: chip.classList.contains('off'), away: chip.classList.contains('suspended'), title: chip.dataset.tip, name, display: chip.classList.contains('is-display') };
    });
  // Open: the panel is showing the picker (after one closes, #picker stays unhidden inside the hidden panel).
  const pickView = () =>
    w3.evaluate(() => ({
      open: !document.getElementById('panel').hidden && document.getElementById('panel').dataset.kind === 'picker' && !document.getElementById('picker').hidden,
      rows: [...document.querySelectorAll('#panel .pick-row')].map((e) => e.dataset.token),
      selected: (document.querySelector('#panel .pick-row[aria-selected="true"]') || {}).dataset?.token || null,
      marked: [...document.querySelectorAll('#panel .pick-row')].filter((e) => ['Recording', 'Paused'].includes(e.querySelector('#panel .pick-size').textContent)).map((e) => `${e.dataset.token}:${e.querySelector('#panel .pick-size').textContent}`),
      buttons: document.getElementById('pick-actions').hidden ? [] : [...document.querySelectorAll('#panel .pick-actions button')].filter((b) => !b.hidden && getComputedStyle(b).display !== 'none').map((b) => b.textContent),
      heading: (document.querySelector('#panel .picker.call .pick-app') || {}).textContent || null,
      disabled: [...document.querySelectorAll('#panel .pick-row')].filter((e) => e.disabled).map((e) => e.dataset.token),
    }));
  // The screen button on the bar, before a call (once it has opened its room again after Stop) and during one.
  const clickScreen = async () => {
    await until(() => w3.evaluate(() => document.getElementById('ch-screen').getBoundingClientRect().width >= 30), 3000);
    await w3.click('#ch-screen', { force: true });
  };
  // A row is clicked after the search box narrows the list to it, so it is in view whatever the list's scroll;
  // the list the screen icon opens during a call has no search box.
  const clickRow = async (token, query) => {
    if (!(await w3.evaluate(() => document.getElementById('picker').classList.contains('call')))) {
      await w3.fill('#pick-search', query);
      await wait(150);
    }
    await w3.click(`.pick-row[data-token="${token}"]`, { force: true });
  };
  // The picker is open on the recorder's side and on the controls, with rows; the one before has closed.
  const pickerUp = async () => {
    if (!(await st3()).choosing_window) return null;
    const v = await pickView();
    return v.open && v.rows.length ? v : null;
  };
  const pickerGone = () => until(async () => !(await st3()).choosing_window, 6000);
  const idleIcon = await until(async () => {
    const i = await icon3();
    return !i.hidden ? i : null;
  }, 4000);
  check('UI-P10', 'the controls show a screen button on the main display by default, named beside a display icon', Boolean(idleIcon) && idleIcon.on && !idleIcon.off && idleIcon.title === 'Records display 1 when you start' && idleIcon.display && idleIcon.name.length > 0 && !/Retina/.test(idleIcon.name), JSON.stringify(idleIcon));

  // Recording from Claude opens the picker on the controls.
  const started3 = await request(ep3, 'POST', '/start', { title: 'QA window call', window: true });
  const shownPicker = await until(() => w3.evaluate(() => !document.getElementById('picker').hidden && document.querySelectorAll('#panel .pick-row').length > 0), 8000);
  const view = await w3.evaluate(() => ({
    apps: [...document.querySelectorAll('#panel .pick-app')].map((e) => e.textContent),
    rows: [...document.querySelectorAll('#panel .pick-row')].map((e) => e.dataset.token),
    selected: (document.querySelector('#panel .pick-row[aria-selected="true"]') || {}).dataset?.token || null,
    title: document.getElementById('pick-title').textContent,
    buttons: [...document.querySelectorAll('#panel .pick-actions button')].map((b) => b.textContent),
  }));
  let s3 = await st3();
  check(
    'UI-P01',
    'start --window from Claude shows the window picker on the controls, grouped by app, without Call.md itself or a minimized window, before anything records',
    started3.ok === true && Boolean(shownPicker) && s3.status === 'starting' && s3.choosing_window === true && view.title === 'Choose a window to record' && view.rows.length === 3 && !view.rows.includes('tok-self') && !view.rows.includes('tok-notes') && view.buttons.join('|') === 'Cancel|Audio only',
    JSON.stringify(view)
  );
  check('UI-P02', 'call windows come first in their own section, the app chosen last time first, with its first window selected', view.apps.join('|') === 'Call windows|Other windows' && view.rows[0] === 'tok-meet' && view.selected === 'tok-meet', JSON.stringify({ apps: view.apps, rows: view.rows, selected: view.selected }));
  check('UI-P03', 'while choosing, the status Claude reads has no window title', !JSON.stringify(s3).includes(SECRET));

  await w3.fill('#pick-search', 'zoom');
  await wait(200);
  const searched = await w3.evaluate(() => ({ rows: [...document.querySelectorAll('#panel .pick-row')].map((e) => e.dataset.token), selected: (document.querySelector('#panel .pick-row[aria-selected="true"]') || {}).dataset?.token || null }));
  await w3.fill('#pick-search', 'no such window');
  await wait(200);
  const none = { empty: await text3('#pick-empty') };
  check('UI-P04', 'the search box narrows the list and moves the selection to what shows; nothing matching says so', searched.rows.join() === 'tok-zoom' && searched.selected === 'tok-zoom' && none.empty === 'No window matches.', JSON.stringify({ searched, none }));

  await clickRow('tok-zoom', 'zoom');
  s3 = await until(async () => {
    const r = await st3();
    return r.status === 'recording' ? r : null;
  }, 8000);
  const channels = fs.existsSync(path.join(data3, 'qa-capture.json')) ? JSON.parse(fs.readFileSync(path.join(data3, 'qa-capture.json'), 'utf8')) : [];
  const video = channels.find((c) => c.type === 'video');
  check(
    'UI-P05',
    'one click on a window starts the recording with it as the primary video, by its token only',
    Boolean(s3) && s3.meeting.screen.app === 'zoom.us' && s3.meeting.screen.state === 'recording' && Boolean(video) && video.channelId === 'window:tok-zoom' && video.isPrimary === true && !JSON.stringify(channels).includes(SECRET),
    JSON.stringify({ screen: s3 && s3.meeting.screen, channels })
  );
  const icon = await until(async () => {
    const i = await icon3();
    return i.live && i.on && !i.display && i.name === 'zoom.us' && i.title === 'Choose a window or pause it' && Math.round(i.width) === 30 ? i : null;
  }, 4000);
  check('UI-P06', 'recording a window, the bar shows the compact window icon, named by its app, and its tooltip says a click chooses or pauses', Boolean(icon), JSON.stringify(icon));

  // The recording notice: while a window is recorded, Copy gives the line with "and my screen".
  const notice3 = await until(async () => ((await text3('#msg-text')) === "Let people know you're recording" ? true : null), 6000);
  await w3.click('#msg-actions button:has-text("Copy")', { force: true });
  await until(async () => ((await text3('#msg-text')) === 'Copied' ? true : null), 3000);
  const pasted3 = await pasted();
  check('UI-P22', 'while a window is recorded, Copy on the recording notice gives the line with "and my screen"', Boolean(notice3) && pasted3 === "I'm recording this call and my screen with Call.md for notes.", JSON.stringify(pasted3));
  await until(async () => (await text3('#msg-text')) !== 'Copied', 4000);

  fs.writeFileSync(path.join(data3, 'qa-window-event.json'), JSON.stringify({ n: 1, event: 'window-suspended', payload: { reason: 'minimized' } }));
  const said = await until(async () => (await text3('#msg-text')) === "zoom.us is minimized. The video shows a gray card until it's back.", 4000);
  const kept7 = await icon3();
  check('UI-P07', 'a minimized window: the controls say the recording shows a gray card, and the icon stays as it is', Boolean(said) && kept7.on && kept7.name === 'zoom.us', await text3('#msg-text'));
  fs.writeFileSync(path.join(data3, 'qa-window-event.json'), JSON.stringify({ n: 2, event: 'window-resumed' }));
  await until(async () => (await st3()).meeting.screen.state === 'recording', 4000);

  // During the call: the window icon opens the list of open windows, the one recorded now on top, and switches the video.
  const readSwitch = () => (fs.existsSync(path.join(data3, 'qa-switch.json')) ? JSON.parse(fs.readFileSync(path.join(data3, 'qa-switch.json'), 'utf8')) : null);
  await pickerGone();
  await clickScreen();
  const callPick = await until(pickerUp, 6000);
  check(
    'UI-P11',
    'clicking the window icon during the call opens the list of open windows: "Windows", the one recorded on top marked Recording, no minimized one, and "Pause recording the window" at the foot',
    Boolean(callPick) && callPick.heading === 'Windows' && callPick.rows.join() === 'tok-zoom,tok-meet,tok-mail' && callPick.marked.join() === 'tok-zoom:Recording' && callPick.disabled.length === 0 && callPick.buttons.join('|') === 'Pause recording the window',
    JSON.stringify(callPick)
  );
  await clickRow('tok-meet', 'weekly sync');
  const switched = await until(async () => {
    const i = await icon3();
    const sw = readSwitch();
    return i.name === 'Google Chrome' && sw ? { i, sw } : null;
  }, 6000);
  check(
    'UI-P12',
    'picking another window moves the video there on the same recording (switchWindow), and the icon names the new app',
    Boolean(switched) && switched.sw.channelId === 'window:tok-meet' && switched.sw.sourceChannelId === 'window:tok-zoom' && (await st3()).status === 'recording',
    JSON.stringify(switched)
  );

  // Pause recording the window, at the list's foot: the gray card (setWindowEnabled off); Record this window again, or a
  // window picked, turns it on.
  const readEnabled = () => (fs.existsSync(path.join(data3, 'qa-enabled.json')) ? JSON.parse(fs.readFileSync(path.join(data3, 'qa-enabled.json'), 'utf8')) : null);
  await pickerGone();
  await clickScreen();
  await until(pickerUp, 6000);
  await w3.click('#pick-audio', { force: true });
  const off = await until(async () => {
    const i = await icon3();
    const e = readEnabled();
    return i.paused && i.off && e && e.enabled === false ? { i, e } : null;
  }, 6000);
  check('UI-P20', 'Pause recording the window turns the window video off (setWindowEnabled), and the icon is the window icon, slashed in amber', Boolean(off) && !off.i.display && off.i.title === 'Window paused · click to choose' && off.e.sourceChannelId === 'window:tok-meet' && (await st3()).status === 'recording', JSON.stringify(off));
  await pickerGone();
  await clickScreen();
  const pausedList = await until(pickerUp, 6000);
  check('UI-SI09', 'the paused window icon opens the same list, the window marked Paused, with "Record this window again" at the foot', Boolean(pausedList) && pausedList.marked.join() === 'tok-meet:Paused' && pausedList.rows[0] === 'tok-meet' && pausedList.buttons.join('|') === 'Record this window again', JSON.stringify(pausedList));
  await w3.click('#pick-audio', { force: true });
  const again9 = await until(async () => {
    const i = await icon3();
    const e = readEnabled();
    return i.on && !i.paused && e && e.enabled === true ? { i, e } : null;
  }, 6000);
  check('UI-SI10', '"Record this window again" records the same window again', Boolean(again9) && again9.i.name === 'Google Chrome' && (await st3()).meeting.screen.state === 'recording', JSON.stringify(again9));
  await pickerGone();
  await clickScreen();
  await until(pickerUp, 6000);
  await w3.click('#pick-audio', { force: true });
  await until(async () => (await icon3()).paused, 6000);
  await pickerGone();
  await clickScreen();
  await until(pickerUp, 6000);
  await clickRow('tok-mail', 'gmail');
  const on = await until(async () => {
    const i = await icon3();
    const e = readEnabled();
    return i.on && e && e.enabled === true && e.channelId ? { i, e } : null;
  }, 6000);
  check('UI-P21', 'picking another window while it is paused turns the video on with that window', Boolean(on) && on.e.channelId === 'window:tok-mail' && on.i.name === 'Google Chrome', JSON.stringify(on));

  // The window closes: the controls ask, with Pick another window and Keep audio only.
  fs.writeFileSync(path.join(data3, 'qa-window-event.json'), JSON.stringify({ n: 3, event: 'window-closed', payload: { reason: 'closed' } }));
  const gone = await until(async () => ((await text3('#msg-text')) === 'The Google Chrome window closed.' ? await text3('#msg-actions') : null), 4000);
  check('UI-P13', 'a closed window: "The Google Chrome window closed." with Pick another window and Keep audio only', gone === 'Pick another windowKeep audio only', String(gone));
  await w3.click('#msg-actions button:has-text("Pick another window")', { force: true });
  const again = await until(pickerUp, 6000);
  check('UI-P14', 'Pick another window opens the list, with nothing marked and no pause line', Boolean(again) && again.marked.length === 0 && again.buttons.length === 0, JSON.stringify(again));
  await clickRow('tok-zoom', 'zoom');
  await until(async () => (await icon3()).name === 'zoom.us', 6000);
  fs.writeFileSync(path.join(data3, 'qa-window-event.json'), JSON.stringify({ n: 4, event: 'window-closed', payload: { reason: 'closed' } }));
  await until(async () => (await text3('#msg-text')) === 'The zoom.us window closed.', 4000);
  await w3.click('#msg-actions button:has-text("Keep audio only")', { force: true });
  const kept = await until(async () => {
    const i = await icon3();
    const open = await w3.evaluate(() => !document.getElementById('panel').hidden && document.getElementById('msg-text').textContent === 'The zoom.us window closed.');
    return !open && !i.on ? i : null;
  }, 4000);
  check('UI-P15', 'Keep audio only closes the question, the icon says Audio only, and the audio keeps recording', Boolean(kept) && kept.audio && kept.name === 'Audio only' && (await st3()).status === 'recording', JSON.stringify(kept));

  await request(ep3, 'POST', '/stop', {});
  const info = await until(() => {
    const dir = fs.existsSync(MEETINGS3) && fs.readdirSync(MEETINGS3).find((d) => fs.existsSync(path.join(MEETINGS3, d, 'info.json')));
    if (!dir) return null;
    const i = JSON.parse(fs.readFileSync(path.join(MEETINGS3, dir, 'info.json'), 'utf8'));
    return i.status !== 'recording' ? i : null;
  }, 8000);
  check('UI-P08', 'info.json says which apps had a window recorded, by name only', Boolean(info) && JSON.stringify(info.screen) === JSON.stringify({ app: 'zoom.us', recorded: true, apps: ['zoom.us', 'Google Chrome'] }), JSON.stringify(info && info.screen));
  const after = await until(async () => {
    const i = await icon3();
    return (await st3()).status === 'idle' && i.on ? i : null;
  }, 6000);
  check('UI-P16', 'after the recording the screen icon is back on the main display', Boolean(after) && after.title === 'Records display 1 when you start', JSON.stringify(after));

  // Before a call: the icon opens the picker (nothing records), and the pick applies when the recording starts.
  await pickerGone();
  await clickScreen();
  const nextPick = await until(pickerUp, 8000);
  const zoomRow = nextPick && nextPick.rows.find((t) => t.startsWith('tok-zoom'));
  check('UI-P17', 'before a call the icon opens the picker (the main display chosen), with Cancel, audio only and a window, and nothing records', Boolean(nextPick) && nextPick.buttons.join('|') === 'Cancel|Stop recording the screen' && (await st3()).status === 'idle' && Boolean(zoomRow), JSON.stringify(nextPick));
  if (zoomRow) {
    await clickRow(zoomRow, 'zoom');
  }
  const armed = await until(async () => {
    const i = await icon3();
    return i.on && i.title === 'Records the zoom.us window when you start' && i.name === 'zoom.us' && !i.display ? i : null;
  }, 6000);
  const said3 = await st3();
  check('UI-P18', 'picking a window before the call turns the icon on, and status says the app only', Boolean(armed) && said3.screen_next && said3.screen_next.app === 'zoom.us' && !JSON.stringify(said3).includes(SECRET), JSON.stringify({ armed, next: said3.screen_next }));
  fs.rmSync(path.join(data3, 'qa-capture.json'), { force: true });
  await request(ep3, 'POST', '/start', { title: 'QA picked before' });
  const second = await until(async () => {
    const r = await st3();
    return r.status === 'recording' && fs.existsSync(path.join(data3, 'qa-capture.json')) ? JSON.parse(fs.readFileSync(path.join(data3, 'qa-capture.json'), 'utf8')) : null;
  }, 8000);
  const video2 = second && second.find((c) => c.type === 'video');
  const noPicker = await w3.evaluate(() => document.getElementById('picker').hidden);
  check('UI-P19', 'the recording starts with that window, found again in its own capture process, without asking', Boolean(video2) && /^window:tok-zoom-p\d+$/.test(video2.channelId) && video2.channelId !== `window:${zoomRow}` && noPicker, JSON.stringify(second));
  // The screen permission goes off now, so the controls drawn after the stop show the button without it.
  fs.writeFileSync(QA_PERMS3, JSON.stringify({ mic: 'granted', screen: 'denied' }));
  await request(ep3, 'POST', '/stop', {});
  await until(async () => (await st3()).status === 'idle', 8000);

  // ----- a macOS permission off (capture 0.3.8): the microphone alone records ("Mic only"); without the microphone,
  // their side and the screen; with neither, nothing.
  fs.writeFileSync(QA_PERMS3, JSON.stringify({ mic: 'granted', screen: 'denied' }));
  await pickerGone();
  const micButton = await until(async () => {
    const i = await icon3();
    return i.name === 'Mic only' && !i.on ? i : null;
  }, 6000);
  check('UI-P27', 'without Screen & System Audio Recording the screen button before a call says "Mic only" beside a struck-out display', Boolean(micButton) && (await w3.evaluate(() => getComputedStyle(document.querySelector('#ch-screen .ico-disp')).display !== 'none' && getComputedStyle(document.querySelector('#ch-screen .ico-win')).display === 'none')) && micButton.title === 'Only your microphone records. Click to allow screen permission.', JSON.stringify(micButton));
  await clickScreen();
  const fromButton = await until(async () => ((await text3('#msg-text')) === 'Only your microphone records.' ? await text3('#msg-actions') : null), 6000);
  const noChooser = await w3.evaluate(() => document.getElementById('picker').hidden || document.getElementById('panel').dataset.kind !== 'picker');
  check('UI-P23', 'without Screen & System Audio Recording the screen button says "Only your microphone records." with Allow instead of opening the chooser', fromButton === 'Allow' && noChooser, String(fromButton));
  await w3.click('#msg .close', { force: true }).catch(() => {});
  fs.rmSync(path.join(data3, 'qa-capture.json'), { force: true });
  await request(ep3, 'POST', '/start', { title: 'QA mic only' });
  const micOnly = await until(async () => ((await st3()).status === 'recording' && fs.existsSync(path.join(data3, 'qa-capture.json')) ? JSON.parse(fs.readFileSync(path.join(data3, 'qa-capture.json'), 'utf8')) : null), 8000);
  const sideAsk = await until(async () => ((await text3('#msg-text')) === 'Only your side is recording.' ? await text3('#msg-actions') : null), 6000);
  check('UI-P24', 'with the microphone only, the call records the microphone alone and says "Only your side is recording." with Allow', Boolean(micOnly) && micOnly.length === 1 && /^mic/.test(micOnly[0].channelId) && sideAsk === 'Allow', JSON.stringify({ micOnly, sideAsk }));
  await request(ep3, 'POST', '/stop', {});
  await until(async () => (await st3()).status === 'idle', 8000);
  // Neither: Record opens the Permissions card, with no Record and no "Set this up later"; one allowed, Record shows.
  fs.writeFileSync(QA_PERMS3, JSON.stringify({ mic: 'denied', screen: 'denied' }));
  await w3.click('#main', { force: true });
  const permsCard = await until(async () => ((await text3('#setup .su-perms')) ? await w3.evaluate(() => [...document.querySelectorAll('#setup button')].map((b) => b.textContent.trim()).filter(Boolean)) : null), 6000);
  check('UI-P25', 'with neither permission Record opens the Permissions card, which has no Record and no "Set this up later"', Boolean(permsCard) && !permsCard.includes('Record') && !permsCard.some((b) => /later/i.test(b)) && (await st3()).status === 'idle', JSON.stringify(permsCard));
  fs.writeFileSync(QA_PERMS3, JSON.stringify({ mic: 'granted', screen: 'denied' }));
  const oneRecord = await until(async () => {
    const card = await w3.evaluate(() => ({ mic: Boolean(document.querySelector('#setup .su-perms')), record: [...document.querySelectorAll('#setup button')].some((b) => b.textContent.trim() === 'Record'), allow: [...document.querySelectorAll('#setup button.primary')].map((b) => b.textContent.trim()) }));
    return card.mic && card.allow.join() === 'Allow' ? card : null;
  }, 6000);
  check('UI-P26', 'with the microphone allowed, the Permissions card has no Record of its own (the bar\'s Record starts) and the screen\'s Allow is its one main button', Boolean(oneRecord) && !oneRecord.record, JSON.stringify(oneRecord));
  await w3.click('#setup .su-head .close', { force: true }).catch(() => {});
  fs.writeFileSync(QA_PERMS3, JSON.stringify({ mic: 'denied', screen: 'granted' }));
  fs.rmSync(path.join(data3, 'qa-capture.json'), { force: true });
  await request(ep3, 'POST', '/start', { title: 'QA their side' });
  const theirSide = await until(async () => ((await st3()).status === 'recording' && fs.existsSync(path.join(data3, 'qa-capture.json')) ? JSON.parse(fs.readFileSync(path.join(data3, 'qa-capture.json'), 'utf8')) : null), 8000);
  const theirAsk = await until(async () => ((await text3('#msg-text')) === 'Only their side is recording.' ? await text3('#msg-actions') : null), 6000);
  check('UI-P24b', 'without the microphone the call records their side and the screen, and says "Only their side is recording." with Allow', Boolean(theirSide) && !theirSide.some((c) => /^mic/.test(c.channelId)) && theirSide.some((c) => /^system_audio/.test(c.channelId)) && theirAsk === 'Allow', JSON.stringify({ theirSide, theirAsk }));
  await request(ep3, 'POST', '/stop', {});
  await until(async () => (await st3()).status === 'idle', 8000);
  fs.rmSync(QA_PERMS3, { force: true });

  // ----- the screen icon during a call (UI-SI): the chooser's tabs and its open windows; a display paused and recorded
  // again in one click each, its track paused while both audio sides and the time go on; the icon opening to its name
  // under the pointer without a jump, compact while paused; audio only a label; the microphone without its ring.
  {
    const TRACKS = path.join(data3, 'qa-tracks.jsonl');
    const tracks = () => (fs.existsSync(TRACKS) ? fs.readFileSync(TRACKS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const lastTrack = () => tracks().pop() || null;
    const eventsOfCall = (title) => {
      const dir = fs.existsSync(MEETINGS3) && fs.readdirSync(MEETINGS3).find((d) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(MEETINGS3, d, 'info.json'), 'utf8')).title === title;
        } catch {
          return false;
        }
      });
      return dir && fs.existsSync(path.join(MEETINGS3, dir, 'events.jsonl')) ? fs.readFileSync(path.join(MEETINGS3, dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    };
    // The bar's notice: showing, or waiting behind a more important one (the recording notice, the last call's Saved card).
    const noticed = (text) => w3.evaluate((text) => [messages.current, ...messages.waiting].some((m) => m && m.text === text), text);
    const tipText = () => w3.evaluate(() => (document.getElementById('tip').classList.contains('show') ? document.getElementById('tip-text').textContent : ''));
    // The icon's width every 30 ms while something happens: an easing that never jumps back or past where it goes.
    const sampleWidths = (ms) => w3.evaluate((ms) => new Promise((done) => {
      const out = [];
      const chip = document.getElementById('ch-screen');
      const t = setInterval(() => out.push(Math.round(chip.getBoundingClientRect().width * 10) / 10), 30);
      setTimeout(() => { clearInterval(t); done(out); }, ms);
    }), ms);
    const steady = (list, up) => list.every((w, i) => i === 0 || (up ? w >= list[i - 1] - 0.5 : w <= list[i - 1] + 0.5));
    const displays = [{ id: 'display:1', name: 'Built-in Retina Display' }, { id: 'display:2', name: 'DELL U2723QE' }];
    const listDisplays = (count) => fs.writeFileSync(path.join(data3, 'qa-displays.json'), JSON.stringify(displays.slice(0, count)));
    listDisplays(2);
    await pickerGone();
    fs.writeFileSync(focusLog3, '');
    await clickScreen();
    const openedPicker = await until(async () => (await st3()).choosing_window && (await pickView()).open);
    await clickScreen();
    check('UI-SI17', 'the screen button closes the same chooser', openedPicker && await pickerGone() && await until(async () => !(await pickView()).open));
    await clickScreen();
    const tabs = await until(async () => {
      const v = await w3.evaluate(() => ({ shown: !document.getElementById('pick-tabs').hidden && !document.getElementById('picker').hidden, tabs: [...document.querySelectorAll('#pick-tabs button')].map((b) => b.textContent.trim()) }));
      return v.shown && v.tabs.every(Boolean) ? v : null;
    }, 8000);
    check('UI-SI01', "before a call the chooser's tabs read Audio only, Window, Display", Boolean(tabs) && tabs.tabs.join('|') === 'Audio only|Window|Display', JSON.stringify(tabs));
    await w3.locator('#pick-tabs button[data-tab="window"]').click();
    const winTab = await until(async () => {
      const v = await pickView();
      return v.rows.length ? { ...v, hint: await text3('#pick-hint') } : null;
    }, 6000);
    check('UI-SI02', "the chooser's Window list keeps open, visible windows only: a minimized window is left out, and the hint says so", Boolean(winTab) && winTab.rows.some((t) => t.startsWith('tok-zoom')) && !winTab.rows.some((t) => t.startsWith('tok-notes')) && winTab.hint === "Open windows only; minimized ones and those on other desktops aren't listed.", JSON.stringify(winTab));
    await w3.click('#pick-close', { force: true });
    await pickerGone();

    // Browsing displays must not turn on screen recording, even when only one display is available.
    for (const count of [2, 1]) {
      listDisplays(count);
      await clickScreen();
      await w3.click('#pick-tabs button[data-tab="audio"]', { timeout: 5000 });
      await pickerGone();
      const audioOnly = await until(async () => (await icon3()).off);
      await clickScreen();
      await w3.click('#pick-tabs button[data-tab="display"]', { timeout: 5000 });
      await wait(650); // past the chosen tile's 300 ms feedback and close
      const tiles = w3.locator('.pick-tile');
      const status = await st3();
      const browsing = audioOnly && status.choosing_window && (await pickView()).open && (await icon3()).off && !status.screen_next?.app &&
        await tiles.count() === count && await tiles.first().isVisible() && await w3.locator('.pick-tile[aria-selected="true"]').count() === 0;
      // Before a display is picked, the note speaks of the one you pick, not "this display".
      const pickHintText = await w3.locator('#pick-hint').textContent().catch(() => '');
      if (process.env.CALL_MD_QA_SHOTS && browsing) {
        fs.mkdirSync(path.join(process.env.CALL_MD_QA_SHOTS, 'picker-note'), { recursive: true });
        for (const scheme of ['light', 'dark']) {
          await w3.emulateMedia({ colorScheme: scheme });
          await wait(250);
          await w3.locator('#panel').screenshot({ path: path.join(process.env.CALL_MD_QA_SHOTS, 'picker-note', `display-${count}-${scheme}.png`) });
        }
        await w3.emulateMedia({ colorScheme: null });
      }
      check(`UI-SI14-${count}`, 'before a display is picked, the note reads "the display you pick"', browsing && /the display you pick/.test(pickHintText), pickHintText);
      check(`UI-SI12-${count}`, `from Audio only, Display keeps the picker open and screen off with ${count} unselected ${count === 1 ? 'tile' : 'tiles'}`, browsing);
      if (browsing) await tiles.nth(count - 1).click();
      else if (status.choosing_window) await w3.click('#pick-close', { force: true });
      await pickerGone();
      const closed = await until(async () => !(await pickView()).open && (await icon3()).on);
      const chosen = await st3();
      // Two choices toggle the microphone twice, leaving it as it started.
      const muted = () => w3.evaluate(() => state.nextMuted.me);
      const before = await muted();
      await w3.locator('#ch-me').click();
      check(`UI-SI16-${count}`, 'the first microphone click after a display choice works', await until(async () => (await muted()) !== before));
      check(`UI-SI13-${count}`, `clicking display ${count} chooses it and closes the picker`, browsing && closed && !chosen.choosing_window && chosen.screen_next?.app === `Display ${count}`);
    }

    if (process.platform === 'darwin') {
      const calls = fs.readFileSync(focusLog3, 'utf8');
      check('UI-SI15', 'opening and closing the chooser and choosing displays or audio leave the Mac panel and keyboard alone', !calls, calls);
      await clickScreen();
      await w3.locator('#pick-tabs button[data-tab="window"]').click();
      await w3.locator('#pick-search').click();
      const typed = await until(() => fs.readFileSync(focusLog3, 'utf8').includes('focus\n'));
      await w3.keyboard.press('Escape');
      const closed = await pickerGone();
      const afterSearch = fs.readFileSync(focusLog3, 'utf8');
      check('UI-SI18', 'search takes focus on click and Escape closes without blurring or hiding the panel', typed && closed && !/blur|hide/.test(afterSearch), afterSearch);
    }

    // The selected display. The messages earlier checks left waiting go first, so the notices read here are
    // this call's (the bar keeps at most six waiting, and drops the least important).
    await w3.evaluate(() => {
      messages.current = null;
      messages.waiting = [];
      render();
    });
    fs.rmSync(path.join(data3, 'qa-capture.json'), { force: true });
    fs.rmSync(TRACKS, { force: true });
    await request(ep3, 'POST', '/start', { title: 'QA display' });
    const displayCall = await until(async () => ((await st3()).status === 'recording' && fs.existsSync(path.join(data3, 'qa-capture.json')) ? JSON.parse(fs.readFileSync(path.join(data3, 'qa-capture.json'), 'utf8')) : null), 8000);
    const compact = await until(async () => {
      const i = await icon3();
      return i.live && i.display && !i.audio && !i.paused && Math.round(i.width) === 30 ? i : null;
    }, 6000);
    check('UI-SI03', 'while a display records, the screen button shows again as one compact 30 pt display icon, with no dot', Boolean(displayCall) && displayCall.some((c) => c.channelId === 'display:1') && Boolean(compact) && compact.on && compact.title === 'Pause recording the display', JSON.stringify(compact));
    await w3.mouse.move(5, 5);
    const opening = sampleWidths(700);
    await w3.hover('#ch-screen', { force: true });
    await wait(250);
    const tipEarly = await tipText(); // the icon still opening: no tooltip sliding along with it
    const opened = await opening;
    const open = await icon3();
    const tip = await until(async () => ((await tipText()) ? await tipText() : null), 2000, 50);
    check('UI-SI04', 'pointing at it opens it smoothly to the right with only the name (its width easing up, never back), then the tooltip says what a click does', open.width > 60 && open.name.length > 0 && !/Retina/.test(open.name) && Boolean(compact) && Math.min(...opened) >= compact.width - 0.5 && steady(opened, true) && opened[opened.length - 1] === Math.round(open.width * 10) / 10 && tipEarly === '' && tip === 'Pause recording the display', JSON.stringify({ opened, open, tipEarly, tip }));

    const pausing = sampleWidths(900);
    await w3.click('#ch-screen', { force: true });
    const folded = await pausing;
    const paused = await until(async () => {
      const r = await st3();
      const i = await icon3();
      return r.meeting.screen.state === 'paused' && i.paused && Math.round(i.width) === 30 ? { r, i, track: lastTrack() } : null;
    }, 4000);
    await wait(600);
    const stillCompact = await icon3();
    // After the click the tooltip stays away while the pointer rests there (the notice says what happened); pointed at
    // afresh, it says what a click does now.
    await wait(700);
    const tipAfterClick = await tipText();
    await w3.mouse.move(5, 5);
    await wait(300);
    await w3.hover('#ch-screen', { force: true });
    const pausedTip = await until(async () => ((await tipText()) === 'Display paused · click to record it again' ? true : null), 2000, 50);
    const notice = await until(() => noticed('Display paused. Your microphone and their audio keep recording.'), 3000);
    check('UI-SI05', 'a click pauses the display: only its track pauses, the icon folds back to 30 pt in amber with the slash, stays compact under the pointer, and the bar says so with no tooltip over it until the pointer comes back', Boolean(paused) && JSON.stringify(paused.track) === JSON.stringify({ pause: ['screen'] }) && steady(folded, false) && Math.round(stillCompact.width) === 30 && stillCompact.off && tipAfterClick === '' && Boolean(pausedTip) && notice === true, JSON.stringify({ folded, paused, stillCompact, tipAfterClick, notice, queue: await w3.evaluate(() => [messages.current, ...messages.waiting].map((m) => m && `${m.kind}: ${m.text}`)) }));
    const t1 = await st3();
    await wait(1500);
    const t2 = await st3();
    check('UI-SI06', 'while the display is paused the microphone and their audio keep recording and the time runs on', t2.status === 'recording' && !t2.meeting.paused && !t2.meeting.muted.me && !t2.meeting.muted.them && t2.meeting.elapsed_sec > t1.meeting.elapsed_sec && !tracks().some((t) => (t.pause || []).some((x) => x !== 'screen')), JSON.stringify({ t1: t1.meeting.elapsed_sec, t2: t2.meeting.elapsed_sec, tracks: tracks() }));
    const resuming = sampleWidths(700);
    await w3.click('#ch-screen', { force: true });
    const reopened = await resuming;
    const resumed = await until(async () => {
      const r = await st3();
      const i = await icon3();
      return r.meeting.screen.state === 'recording' && !i.paused && i.width > 60 ? { i, track: lastTrack() } : null;
    }, 4000);
    // The second notice takes the first one's place (one slot), whether it shows or waits.
    const said = await until(async () => ((await noticed('Recording the display again.')) && !(await noticed('Display paused. Your microphone and their audio keep recording.')) ? true : null), 3000);
    const events = eventsOfCall('QA display').filter((e) => e.t === 'window').map((e) => [e.state, e.frozen === true]);
    check('UI-SI07', 'a second click records the display again (its track resumes) and the icon opens to its name again under the pointer; events.jsonl says where the screen was off', Boolean(resumed) && JSON.stringify(resumed.track) === JSON.stringify({ resume: ['screen'] }) && steady(reopened, true) && Boolean(said) && JSON.stringify(events) === JSON.stringify([['recording', false], ['off', true], ['on', false]]), JSON.stringify({ reopened, resumed, events }));
    await w3.mouse.move(5, 5);
    await request(ep3, 'POST', '/stop', {});
    await until(async () => (await st3()).status === 'idle', 8000);

    // Audio only: the slashed display in grey, named on hover, and a click does nothing.
    fs.rmSync(TRACKS, { force: true });
    await request(ep3, 'POST', '/start', { title: 'QA audio only', window: false });
    const audio = await until(async () => {
      const i = await icon3();
      return (await st3()).status === 'recording' && i.live && i.audio && Math.round(i.width) === 30 ? i : null;
    }, 8000);
    await w3.hover('#ch-screen', { force: true });
    const audioOpen = await until(async () => {
      const i = await icon3();
      return i.width > 60 ? i : null;
    }, 2000, 50);
    await w3.click('#ch-screen', { force: true });
    await wait(800);
    const nothing = !(await st3()).choosing_window && tracks().length === 0 && (await w3.evaluate(() => document.getElementById('picker').hidden || document.getElementById('panel').hidden));
    check('UI-SI08', 'with audio only the icon is the slashed display in grey, opens to "Audio only" under the pointer, and a click does nothing', Boolean(audio) && audio.off && audio.display && Boolean(audioOpen) && audioOpen.name === 'Audio only' && audio.title === 'Nothing on screen is recorded' && nothing, JSON.stringify({ audio, audioOpen, nothing }));

    // The microphone while you speak: no accent ring, a faint wave behind it (read with its fade switched off).
    const mic = await w3.evaluate(() => {
      const me = document.getElementById('ch-me');
      const wave = me.querySelector('.wave');
      me.style.transition = 'none';
      wave.style.transition = 'none';
      me.classList.add('speaking');
      const out = { ring: getComputedStyle(me).boxShadow, wave: Number(getComputedStyle(wave).opacity), moving: getComputedStyle(wave, '::before').animationPlayState, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
      me.classList.remove('speaking');
      out.quiet = Number(getComputedStyle(wave).opacity);
      me.style.transition = '';
      wave.style.transition = '';
      return out;
    });
    check('UI-SI11', 'while you speak the microphone has no accent ring, only a faint wave behind it that goes when you stop', mic.ring === 'none' && (mic.reduced || (mic.wave > 0.5 && mic.wave < 0.6 && mic.moving === 'running')) && mic.quiet === 0, JSON.stringify(mic));
    await w3.mouse.move(5, 5);
    await request(ep3, 'POST', '/stop', {});
    await until(async () => (await st3()).status === 'idle', 8000);
    fs.rmSync(path.join(data3, 'qa-displays.json'), { force: true });
  }

  // ----- the call card: between recordings a capture process that records
  // nothing notices another app's call; a card at the top right asks; Record records it; when the call ends,
  // the card offers to stop.
  {
    const settings3 = path.join(data3, 'settings.json');
    fs.writeFileSync(settings3, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings3, 'utf8')), detect_calls: true, quiet_stop_minutes: 1 }));
    let n = 0;
    const meeting = (event, payload = {}) => fs.writeFileSync(path.join(data3, 'qa-meeting-event.json'), JSON.stringify({ n: ++n, event, payload }));
    let cardPage = null;
    const cardText = () => (cardPage ? cardPage.evaluate(() => [...document.querySelectorAll('.card:not(.out)')].map((c) => `${c.querySelector('.t1 .name').textContent}|${c.querySelector('.t2').textContent}|${c.querySelector('.act').textContent}`)).catch(() => []) : Promise.resolve([]));
    // The call watch may still be starting, and the card's window opens with its first card: the signal is said
    // again until the card shows.
    const shown = await until(async () => {
      meeting('meeting-detected', { camera: false, microphone: true, app: 'us.zoom.xos' });
      await wait(700);
      cardPage = cardPage || pages3().find((p) => !p.isClosed() && p.url().endsWith('card.html')) || null;
      const t = await cardText();
      return t.length ? t : null;
    }, 20000, 50);
    check('UI-K01', 'between recordings another app\'s call shows the call card: "Meeting detected", the app, and Record', Boolean(shown) && shown[0] === 'Meeting detected|Zoom is using your microphone|Record', JSON.stringify(shown));
    await cardPage.click('.card:not(.out) .act', { force: true });
    const rec = await until(async () => ((await st3()).status === 'recording' ? await st3() : null), 10000);
    const gone = await until(async () => ((await cardText()).length === 0 ? true : null), 3000);
    check('UI-K02', 'Record on the card records, named for the call, and the card goes', Boolean(rec) && Boolean(gone) && /Zoom call/.test(JSON.stringify(rec)), JSON.stringify(rec && { status: rec.status, title: rec.title || (rec.meeting && rec.meeting.title) }));
    // The idle watcher cannot supply the recording's microphone detection.
    meeting('meeting-detected', { camera: false, microphone: true, app: 'us.zoom.xos' });
    await wait(500);
    meeting('meeting-ended', { lastActiveAt: new Date(Date.now() - 15_000).toISOString() });
    const ended = await until(async () => (await cardText()).some((t) => t.startsWith('The Zoom call ended|') && t.endsWith('|Stop')), 6000);
    check('UI-K03', 'the call-ended card offers Stop', Boolean(ended));
    await wait(11_000);
    check('UI-K03b', 'a release alone leaves the recording running', (await st3()).status === 'recording');
    meeting('meeting-detected', { camera: false, microphone: true, app: 'us.zoom.xos' });
    const cleared = await until(async () => (await cardText()).length === 0, 4000);
    check('UI-K03c', 'a returning call clears the end card', Boolean(cleared));
    meeting('meeting-ended', { lastActiveAt: new Date(Date.now() - 15_000).toISOString() });
    await until(async () => (await cardText()).some((t) => t.endsWith('|Stop')), 6000);
    await cardPage.click('.card:not(.out) .act', { force: true });
    const stopped = await until(async () => ((await st3()).status === 'idle' ? true : null), 16000);
    check('UI-K04', 'Stop on the card ends the recording', Boolean(stopped));
    // After the stop, the Saved card: a Banner with the green tile, the call, its length and who was heard, and Open.
    const savedCard = await until(async () => {
      const c = await w3.evaluate(() => ({ banner: document.getElementById('msg').classList.contains('banner'), tile: document.getElementById('msg-tile').className, tag: document.getElementById('msg-tag').textContent, text: document.getElementById('msg-text').textContent, actions: document.getElementById('msg-actions').textContent }));
      return c.tag === 'Saved' ? c : null;
    }, 6000);
    check('UI-K05', 'after the stop the Saved card names the call, its length and who was heard, with Open (and Ask while no assistant is chosen)', Boolean(savedCard) && savedCard.banner && /tone-ok/.test(savedCard.tile) && /^Zoom call, \d+ s · (nothing heard|both sides heard|their side wasn't heard|your side wasn't heard|\d+ people heard)$/.test(savedCard.text) && savedCard.actions === 'AskOpen', JSON.stringify(savedCard));
  }

  // ----- "During each call · Open Claude" (UI-DC): the ⋮ list's switch; a few minutes into a recording (3 minutes
  // with 12 final lines, or 5 with 4; 4 s and 6.7 s here, CALL_MD_QA_DURING_MS), a card counts down, then Ask opens the
  // assistant on the live call (CALL_MD_QA_NO_BROWSER: the log says so), once. The windows on screen come from
  // qa-screen.json (CALL_MD_QA_WINDOWS): a Zoom share toolbar there is a screen share; anything but a list is a list
  // that can't be read, as on Windows and Linux, where the card asks instead.
  {
    const settings3 = path.join(data3, 'settings.json');
    // The ⋮ list, row by row: '---' for a line between rows, else each row's words (a shortcut apart), its assistant's
    // mark, and its height; the list's own height and glass.
    const listRows = async () => {
      if (await w3.evaluate(() => document.getElementById('more').hidden)) await w3.click('#more-btn', { force: true });
      await wait(500);
      return w3.evaluate(() => {
        const box = document.getElementById('more');
        const rows = [...box.children].map((x) => {
          if (x.classList.contains('ms')) return '---';
          if (x.classList.contains('su-choices')) {
            const pair = [...x.querySelectorAll('.su-choice')];
            const mark = pair.every((b) => getComputedStyle(b, '::before').maskImage !== 'none');
            return { text: pair.map((b) => b.textContent).join(' / '), mark, info: x.querySelector('.su-info').dataset.tip };
          }
          // The default's Ask is one row with the other app's logo beside it (.lead-row): its words and mark are on .lead.
          if (x.classList.contains('lead-row')) x = x.querySelector('.lead');
          return { text: x.querySelector('span').firstChild.textContent, mark: Boolean(x.querySelector(':scope > svg')), key: (x.querySelector('.k') || {}).textContent || '', h: Math.round(x.getBoundingClientRect().height) };
        });
        return { rows, words: rows.map((r) => (r === '---' ? r : r.text)), extra: box.querySelectorAll('.mh, .mfoot').length, height: Math.round(document.getElementById('panel').getBoundingClientRect().height), glass: getComputedStyle(document.getElementById('panel')).backgroundColor };
      });
    };
    const ENDS = ['---', 'Recent calls', 'Settings…', 'Send feedback…', 'Hide controls', 'Quit Call.md'];
    const say3 = sayTo(FEED3);
    const log3 = () => fs.readFileSync(path.join(data3, 'logs', 'recorder.log'), 'utf8');
    const count = (re) => (log3().match(re) || []).length;
    const opens = () => count(/a chat would open here/g);
    const decided = (reason) => count(new RegExp(`"msg":"assistant during the call".*"reason":"${reason}"`, 'g'));
    const card = () => w3.evaluate(() => {
      const panel = document.getElementById('panel');
      const shown = !panel.hidden && panel.dataset.kind === 'during';
      return {
        shown,
        tag: shown ? document.getElementById('msg-tag').textContent : '',
        text: shown ? document.getElementById('msg-text').textContent : '',
        close: shown && !document.getElementById('msg-close').hidden ? document.getElementById('msg-close').getAttribute('aria-label') : null,
        buttons: shown ? [...document.querySelectorAll('#msg-actions button')].map((b) => `${b.textContent}${b.classList.contains('primary') ? '*' : b.classList.contains('quiet') ? '~' : ''}`) : [],
        tile: document.getElementById('msg-tile').className,
        icon: document.getElementById('msg-tile').dataset.icon,
        timed: panel.classList.contains('timed') && panel.classList.contains('running'),
      };
    }).catch(() => ({ shown: false }));
    // "Claude is following this call": a one-line notice (a toast with a green dot) rather than a card.
    const notice = () => w3.evaluate(() => {
      const panel = document.getElementById('panel');
      const shown = !panel.hidden && !document.getElementById('msg').hidden && panel.dataset.kind === 'following';
      return { shown, toast: panel.classList.contains('toast'), oneLine: !document.getElementById('msg').classList.contains('stack'), tone: panel.dataset.tone, text: shown ? document.getElementById('msg-text').textContent : '', buttons: shown ? [...document.querySelectorAll('#msg-actions button')].map((b) => `${b.textContent}${b.classList.contains('primary') ? '*' : ''}`) : []};
    }).catch(() => ({ shown: false }));
    const noticeUp = (ms = 9000) => until(async () => { const n = await notice(); return n.shown ? n : null; }, ms, 100);
    const cardWith = (re, ms = 8000) => until(async () => { const c = await card(); return c.shown && re.test(c.tag) ? c : null; }, ms, 100);
    const noCard = async (ms) => { const end = Date.now() + ms; while (Date.now() < end) { if ((await card()).shown) return false; await wait(200); } return true; };
    const press = (label) => w3.click(`#msg-actions button:has-text("${label}")`, { force: true });
    const screen = (windows) => fs.writeFileSync(SCREEN3, JSON.stringify(windows));
    // CALL_MD_QA_SHOTS=<folder>: the ⋮ row and each card, dark and light, to compare with the wireframe.
    const shoot = async (name) => {
      if (!process.env.CALL_MD_QA_SHOTS) return;
      for (const colorScheme of ['dark', 'light']) {
        await w3.emulateMedia({ colorScheme });
        await wait(250);
        await w3.screenshot({ path: path.join(process.env.CALL_MD_QA_SHOTS, `${name}-${colorScheme}.png`) });
      }
      await w3.emulateMedia({ colorScheme: null });
    };
    const notConnected = await listRows();
    await shoot('list-not-connected');
    await w3.click('#more-btn', { force: true });
    const plain = (r) => r.rows.filter((x) => x !== '---' && !x.mark && x.text !== 'Show controls' && !/during each call/.test(x.text));
    check('UI-M01', 'before an assistant is connected, the ⋮ list has no headings or helper lines: Claude and ChatGPT in one row with their marks, no during-call switch, Show controls, Show in screen shares, then Recent calls, Settings…, Send feedback…, Hide controls and Quit Call.md, in 30 pt rows on solid glass', notConnected.words.join('|') === ['Claude / ChatGPT', '---', 'Show controls', 'Show in screen shares', ...ENDS].join('|') && notConnected.rows[0].mark && notConnected.rows[0].info === 'Claude is recommended' && notConnected.extra === 0 && plain(notConnected).every((r) => r.h === 30) && /^rgb\(/.test(notConnected.glass) && (notConnected.rows.find((r) => r.text === 'Quit Call.md') || {}).key === (ON_MAC ? '⌘Q' : ''), JSON.stringify(notConnected));
    // Claude set up as Ask's assistant; detected calls off again, so no call card covers the controls.
    const saved3 = JSON.parse(fs.readFileSync(settings3, 'utf8'));
    fs.writeFileSync(settings3, JSON.stringify({ ...saved3, detect_calls: false, assistants: { ...(saved3.assistants || {}), default: 'claude', claude: 'added' } }));
    // The fixture wrote the file directly, bypassing the state push from Settings.
    await w3.evaluate(() => window.callmd.send('widget', { type: 'ready' }));
    // A recording whose live transcript is on: lines can be said once its two connections are known.
    const record = async (title) => {
      const was = [transcriptOn['rts-mic'], transcriptOn['rts-sys']];
      await request(ep3, 'POST', '/start', { title });
      await until(async () => ((await st3()).status === 'recording' ? true : null), 10000);
      await until(() => (transcriptOn['rts-mic'] && transcriptOn['rts-sys'] && transcriptOn['rts-mic'] !== was[0] && transcriptOn['rts-sys'] !== was[1] ? true : null), 6000);
      await wait(300);
    };
    const talk = (n, { from = 0, sides = ['them', 'me'] } = {}) => {
      for (let i = from; i < from + n; i += 1) say3(sides[i % sides.length], `Point ${i + 1} of the plan, said aloud.`);
    };
    const stop = async () => {
      await request(ep3, 'POST', '/stop', {});
      await until(async () => ((await st3()).status === 'idle' ? true : null), 10000);
    };

    // The switch: in the ⋮ list under During each call, named for the assistant, off by default.
    const switchRow = async () => {
      if (await w3.evaluate(() => document.getElementById('more').hidden)) await w3.click('#more-btn', { force: true });
      return until(() => w3.evaluate(() => {
        const b = [...document.querySelectorAll('#more .mi')].find((x) => /^Open Claude/.test(x.textContent));
        return b ? { text: b.textContent, title: b.title, on: b.getAttribute('aria-checked') === 'true' } : null;
      }), 4000);
    };
    const before = await switchRow();
    await w3.click('#more .mi:has-text("Open Claude")', { force: true });
    await until(() => (JSON.parse(fs.readFileSync(settings3, 'utf8')).assistants || {}).open_during === true || null, 4000);
    const turnedOn = await switchRow();
    await shoot('during-call-list');
    const connectedIdle = await listRows();
    check('UI-M02', 'with Claude connected, the ⋮ list leads with one row, Ask Claude about the last call, with its mark, between calls', connectedIdle.words.join('|') === ['Ask Claude about the last call', 'Open Claude during each call', '---', 'Show controls', 'Show in screen shares', ...ENDS].join('|') && connectedIdle.rows[0].mark && connectedIdle.extra === 0, JSON.stringify(connectedIdle));
    await w3.click('#more-btn', { force: true });
    check('UI-DC01', 'the ⋮ list has Open Claude during each call, its old line as the tooltip, off by default; a click turns it on and saves it', Boolean(before) && before.text === 'Open Claude during each call' && before.title === 'A chat that follows the call, a few minutes in' && !before.on && Boolean(turnedOn) && turnedOn.on, JSON.stringify({ before, turnedOn }));

    // Only their side speaks (you present, or speak late): 12 lines are enough at the 3-minute mark (4 s here, the
    // 5 minutes 6.7 s), so the countdown comes then; then the chat opens in the background, and a notice says so.
    const opens1 = opens();
    await record('QA during the call');
    talk(12, { sides: ['them'] });
    const counting = await cardWith(/^Opening Claude in [1-4]…$/);
    const dueAt = (await st3()).meeting.elapsed_sec;
    await shoot('during-call-counting');
    const opened = await noticeUp();
    await shoot('during-call-opened');
    const openLine = log3().split('\n').filter((l) => /a chat would open here/.test(l)).pop() || '';
    const askLine = log3().split('\n').filter((l) => /"msg":"ask"/.test(l)).pop() || '';
    check('UI-DC02', 'with the switch on and only their side speaking, nothing shows before the 3-minute mark; with 12 lines then, "Opening Claude in 4…" with Don\'t open on its × and a draining line, then the chat opens on the live call in the background and a one-line notice with a green dot says "Claude is following this call", with Show', dueAt >= 4 && dueAt <= 6 && Boolean(counting) && counting.text === 'It follows this call and tells you where it stands.' && counting.buttons.join('|') === '' && /tone-ask/.test(counting.tile) && counting.icon === 'bot' && counting.timed && Boolean(opened) && opened.toast && opened.oneLine && opened.tone === 'ok' && opened.text === 'Claude is following this call' && opened.buttons.join('|') === (ON_MAC ? 'Show*' : '') && opens() === opens1 + 1 && /"background":true/.test(openLine) && /"live":true/.test(askLine) && /"topic":"call"/.test(askLine) && decided('early') >= 1, JSON.stringify({ dueAt, counting, opened, openLine, askLine }));
    // The ⋮ list opened over the notice: it waits, and comes back when the list closes. During the call, the list
    // leads with Ask Claude about this call, and the switch's row says "Following this call", with Show on a Mac.
    const during = await listRows();
    const following = await w3.evaluate(() => { const s = document.querySelector('#more small.following'); return s ? s.textContent : null; });
    await shoot('during-call-list-following');
    const hidden = !(await notice()).shown;
    await w3.click('#more-btn', { force: true });
    const back = await noticeUp(2000);
    check('UI-M04', 'during a call with Claude following it, the ⋮ list reads Ask Claude about this call, then Open Claude during each call with "Following this call" (and Show on a Mac); the notice waits behind the open list and comes back after', during.words.join('|') === ['Ask Claude about this call', 'Open Claude during each call', '---', 'Show controls', 'Show in screen shares', ...ENDS.slice(0, -2), 'Minimise controls', ...ENDS.slice(-2)].join('|') && following === (ON_MAC ? 'Following this callShow' : 'Following this call') && hidden && Boolean(back), JSON.stringify({ during, following, hidden, back }));
    await shoot('during-call-notice');
    if (ON_MAC) {
      const shows = count(/the chat would come in front here/g);
      await press('Show');
      const gone = await until(async () => (!(await notice()).shown ? true : null), 3000);
      check('UI-DC03', 'Show brings the chat in front and the notice goes', Boolean(gone) && count(/the chat would come in front here/g) === shows + 1);
    }
    // The notice goes by itself after about 6 s.
    const goneByItself = await until(async () => (!(await notice()).shown ? true : null), 8000);
    // The bar remembers: a green dot on Ask while Claude follows the call; on a Mac a click on Ask brings it forward
    // rather than starting another chat.
    const dot = await w3.evaluate(() => { const a = document.getElementById('ask'); return { on: a.classList.contains('following'), tip: a.dataset.tip, colour: getComputedStyle(a, '::after').backgroundColor }; });
    await shoot('during-call-ask-dot');
    const fronts = count(/the chat would come in front here/g);
    const chats = opens();
    await w3.click('#ask', { force: true });
    await wait(800);
    const askShows = ON_MAC ? count(/the chat would come in front here/g) === fronts + 1 && opens() === chats : opens() === chats + 1;
    check('UI-M05', 'while Claude follows the call, Ask has a green dot, says "Claude is following this call. Click to show it." on a Mac, and a click brings the app forward there (a new chat elsewhere)', Boolean(goneByItself) && dot.on && dot.colour !== 'rgba(0, 0, 0, 0)' && (ON_MAC ? dot.tip === 'Claude is following this call. Click to show it.' : true) && askShows, JSON.stringify({ dot, askShows }));
    await until(() => w3.evaluate(() => document.getElementById('panel').hidden || null), 9000);
    // Never twice: more talk, more time, nothing more.
    talk(12, { from: 12 });
    const once = await noCard(7000);
    check('UI-DC04', 'once a call: after it opened, more talk and time bring no second card and no second chat', once && opens() === opens1 + 1);
    // The open ⋮ list owns the space above the bar: a message that comes meanwhile (Ask's "Asking Claude") waits
    // behind it, its time stopped, and shows once the list closes (after a coach tip, if one came meanwhile).
    await listRows();
    await w3.evaluate(() => send({ type: 'option-action', id: 'ask-claude' }));
    await wait(5500);
    const behind = await w3.evaluate(() => ({ list: !document.getElementById('more').hidden, msg: !document.getElementById('msg').hidden }));
    await w3.click('#more-btn', { force: true });
    const cameBack = await until(() => w3.evaluate(() => { const t = document.getElementById('msg-text').textContent; return !document.getElementById('panel').hidden && !document.getElementById('msg').hidden && t === 'Asking Claude' ? t : null; }), 20000, 100);
    await wait(2500);
    const stillUp = await w3.evaluate(() => !document.getElementById('panel').hidden && !document.getElementById('msg').hidden);
    check('UI-M03', 'while the ⋮ list is open no card or message shows over it: a message that comes meanwhile waits with its time stopped, and shows in full once the list closes', behind.list && !behind.msg && Boolean(cameBack) && stillUp, JSON.stringify({ behind, cameBack, stillUp }));
    await until(() => w3.evaluate(() => document.getElementById('panel').hidden || null), 6000);
    await stop();
    const dotGone = await until(() => w3.evaluate(() => !document.getElementById('ask').classList.contains('following') || null), 3000);
    check('UI-M06', 'the dot on Ask goes when the recording stops', Boolean(dotGone));

    // A question card holds it; once the question goes, it counts down. Don't open then ends it for the call.
    await record('QA a question first');
    await w3.evaluate(() => send({ type: 'option-action', id: 'quit' }));
    const quitCard = await until(() => w3.evaluate(() => document.getElementById('panel').dataset.kind === 'quit' || null), 4000);
    talk(12);
    await wait(6500);
    const heldByQuestion = (await w3.evaluate(() => document.getElementById('panel').dataset.kind)) === 'quit' && decided('question') >= 1;
    await press('Cancel');
    const afterQuestion = await cardWith(/^Opening Claude in [1-4]…$/);
    const opens2 = opens();
    await w3.click('#msg-close', { force: true }); // the ×: Don't open
    const declined = await noCard(7000);
    talk(12, { from: 12 });
    const staysDeclined = await noCard(3000);
    check('UI-DC05', 'it waits while a question card shows, counts down once the question goes, and Don\'t open ends it for the call', Boolean(quitCard) && heldByQuestion && Boolean(afterQuestion) && declined && staysDeclined && opens() === opens2 && decided('declined') >= 1);
    await stop();

    // Sharing the screen (a Zoom share toolbar on screen) holds it; once sharing stops, it counts down. × ends it.
    screen([{ app: 'zoom.us', title: 'Zoom Meeting', layer: 0, width: 1280, height: 800 }, { app: 'zoom.us', title: 'zoom share toolbar window', layer: 3, width: 420, height: 52 }]);
    await record('QA sharing the screen');
    talk(12);
    const whileSharing = await noCard(7000);
    const heldBySharing = decided('sharing') >= 1;
    screen([{ app: 'zoom.us', title: 'Zoom Meeting', layer: 0, width: 1280, height: 800 }]);
    const afterSharing = await cardWith(/^Opening Claude in [1-4]…$/, 8000);
    const opens3 = opens();
    const declined3 = decided('declined'); // the × is Don't open now
    await w3.evaluate(() => document.getElementById('msg-close').click());
    const closed = await noCard(7000);
    check('UI-DC06', 'while a Zoom share toolbar is on screen no card shows; once it goes the countdown starts, and its × ends it for the call', whileSharing && heldBySharing && Boolean(afterSharing) && closed && opens() === opens3 && decided('declined') > declined3, JSON.stringify({ whileSharing, heldBySharing, afterSharing }));
    await stop();

    // Sharing that can't be told (Windows, Linux): no countdown; the card asks, stays, and opens on Open.
    fs.writeFileSync(SCREEN3, '"unknown"');
    await record('QA ask first');
    talk(12);
    const asks = await cardWith(/^Open Claude on this call\?$/);
    await shoot('during-call-ask');
    await wait(6000);
    const stays = await card();
    const opens4 = opens();
    await press('Open');
    // The notice comes once the pointer leaves the panel and the recording notice from the start (this call is seconds
    // old) has had its time: nothing showing is pushed away while it is under the pointer.
    await w3.mouse.move(5, 5);
    const openedFromAsk = await noticeUp(14000);
    check('UI-DC07', 'where sharing can\'t be told, the card asks "Open Claude on this call?" with Open, and Not now on its ×, no countdown, stays until answered, and Open opens it', Boolean(asks) && asks.buttons.join('|') === 'Open*' && asks.close === 'Not now' && !asks.timed && stays.shown && stays.tag === 'Open Claude on this call?' && Boolean(openedFromAsk) && opens() === opens4 + 1, JSON.stringify({ asks, stays }));
    await stop();
    screen([]);

    // A recording that stops while it counts down: nothing opens and the card goes.
    await record('QA stop during the countdown');
    talk(12);
    await cardWith(/^Opening Claude in [1-4]…$/);
    const opens5 = opens();
    await stop();
    const stoppedGone = await until(async () => (!(await card()).shown ? true : null), 3000);
    await wait(5000);
    check('UI-DC08', 'a recording that stops during the countdown cancels it: the card goes and nothing opens', Boolean(stoppedGone) && opens() === opens5 && decided('stopped') >= 1);

    // A slow call: 4 lines are enough at the 5-minute mark (6.7 s here), not before; fewer than 4 are never enough.
    const lines0 = decided('lines');
    await record('QA a slow call');
    talk(4);
    const slow = await cardWith(/^Opening Claude in [1-4]…$/, 12000);
    const slowAt = (await st3()).meeting.elapsed_sec;
    await w3.click('#msg-close', { force: true }); // the ×: Don't open
    check('UI-DC10', 'a slow call with 4 lines: the countdown comes at the 5-minute mark, not at the 3-minute one', Boolean(slow) && slowAt >= 7 && slowAt <= 9 && decided('lines') > lines0, JSON.stringify({ slowAt }));
    await stop();
    await record('QA nearly silent');
    talk(3);
    const silent = await noCard(10000);
    talk(1, { from: 3 });
    const fourth = await cardWith(/^Opening Claude in [1-4]…$/, 4000);
    await w3.click('#msg-close', { force: true }); // the ×: Don't open
    check('UI-DC11', 'with fewer than 4 lines it never opens, however long; the 4th line brings the countdown', silent && Boolean(fourth));
    await stop();

    // The open ⋮ list holds it, and a card that was there stays hidden under the list; once the list closes it counts down.
    await record('QA the list open');
    talk(12);
    await listRows();
    const heldByList = await noCard(7000);
    const listReason = decided('list');
    await w3.click('#more-btn', { force: true });
    const afterList = await cardWith(/^Opening Claude in [1-4]…$/, 4000);
    await w3.click('#more-btn', { force: true });
    await wait(150);
    const underList = await w3.evaluate(() => getComputedStyle(document.getElementById('msg')).display);
    await wait(1500);
    await w3.click('#more-btn', { force: true });
    const backAfter = await cardWith(/^Opening Claude in [1-4]…$/, 4000);
    await w3.click('#msg-close', { force: true }); // the ×: Don't open
    check('UI-DC12', 'while the ⋮ list is open nothing counts down and no card shows over it, not even one that was there; once it closes the countdown comes (again)', heldByList && listReason >= 1 && Boolean(afterList) && underList === 'none' && Boolean(backAfter), JSON.stringify({ heldByList, listReason, underList }));
    await stop();

    // ChatGPT chosen, its app installed (CALL_MD_ASSISTANT_APPS): During each call opens chatgpt.com, never the app, which
    // takes the question only by paste, so the clipboard is never touched mid-call.
    {
      const saved = JSON.parse(fs.readFileSync(settings3, 'utf8'));
      fs.writeFileSync(settings3, JSON.stringify({ ...saved, assistants: { ...(saved.assistants || {}), default: 'chatgpt', chatgpt: 'setup' } }));
      const opensG = opens();
      await record('QA during the call with ChatGPT');
      const chatRows = await listRows();
      check('UI-M05g', 'the during-call switch names the connected ChatGPT default', chatRows.words.includes('Open ChatGPT during each call'), JSON.stringify(chatRows.words));
      await shoot('list-chatgpt');
      await w3.click('#more-btn', { force: true });
      talk(12, { sides: ['them'] });
      await until(() => (opens() > opensG ? true : null), 15000);
      const line = log3().split('\n').filter((l) => /a chat would open here/.test(l)).pop() || '';
      const back = JSON.parse(fs.readFileSync(settings3, 'utf8'));
      fs.writeFileSync(settings3, JSON.stringify({ ...back, assistants: { ...(back.assistants || {}), default: 'claude' } })); // before the stop, which the controls follow
      await stop();
      check('UI-DC13', "with ChatGPT chosen and its app installed, During each call opens ChatGPT on chatgpt.com, never its app (no paste mid-call)", opens() === opensG + 1 && /"assistant":"chatgpt"/.test(line) && /"opens":"web"/.test(line), line);
    }

    // Off again: a whole call with enough talk brings no card.
    await switchRow();
    await w3.click('#more .mi:has-text("Open Claude")', { force: true });
    await until(() => (JSON.parse(fs.readFileSync(settings3, 'utf8')).assistants || {}).open_during === false || null, 4000);
    await w3.click('#more-btn', { force: true });
    const opens6 = opens();
    await record('QA switch off');
    talk(12);
    const offQuiet = await noCard(7000);
    await stop();
    check('UI-DC09', 'with the switch off, no card shows during a call and nothing opens', offQuiet && opens() === opens6);
  }

  const files = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const stat = fs.statSync(p);
      if (stat.isDirectory()) {
        if (p !== RUNTIME3 && name !== 'electron') walk(p);
      } else files.push(p);
    }
  };
  walk(data3);
  const leaks = files.filter((f) => fs.readFileSync(f, 'utf8').includes(SECRET)).map((f) => path.relative(data3, f));
  check('UI-P09', 'no window title in any file Call.md wrote: the meeting, the log, the state, the settings', files.some((f) => f.endsWith('recorder.log')) && leaks.length === 0, leaks.join(', '));
  await browser3.close().catch(() => {});
} catch (error) {
  failed += 1;
  console.log(`FAIL  the window check stopped: ${error && error.stack ? error.stack : error}`);
} finally {
  await closeApp(app3, ep3);
}

// ----- Claude and ChatGPT with nothing installed (UI-AS*), in an app of its own: no Claude or ChatGPT app
// (CALL_MD_ASSISTANT_APPS empty), no Codex or Claude Code (CALL_MD_AGENT_PROGRAMS empty) and an empty home for their
// folders, all development only. It records with the window app's stand-ins (that app has quit). Signed out, nothing
// offers them; signed in, every place still works, on the web.
const data4 = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-app-assistants-'));
const HOME4 = path.join(data4, 'home');
fs.mkdirSync(HOME4);
fs.writeFileSync(path.join(data4, 'settings.json'), JSON.stringify({ ...fullBarSettings, signin_prompted: true, show_tips: false, detect_calls: false, setup: { done: true }, auth: { issuer: `http://127.0.0.1:${hang.address().port}`, api_base: `http://127.0.0.1:${api.address().port}` } }));
const PORT4 = await freePort();
const env4 = { ...env3, CALL_MD_MEETINGS_DIR: path.join(data4, 'Call.md'), CALL_MD_APPS_DIR: path.join(data4, 'Applications'), CALL_MD_ASSISTANT_APPS: '', CALL_MD_AGENT_PROGRAMS: '', CALL_MD_AGENTS_HOME: HOME4, CODEX_HOME: path.join(HOME4, '.codex') };
const app4 = spawn(ELECTRON, ['--no-sandbox', `--remote-debugging-port=${PORT4}`, '--memory-credentials', path.join(ROOT, 'recorder', 'main.js'), `--data-dir=${data4}`, `--runtime=${RUNTIME3}`], { stdio: 'ignore', env: env4 });
let ep4 = null;
try {
  for (let i = 0; i < 60 && !(ep4 = recorderEndpoint(data4)); i += 1) await wait(500);
  if (!ep4) throw new Error('the assistants app did not start');
  const st4 = () => request(ep4, 'GET', '/status');
  const browser4 = await chromium.connectOverCDP(`http://127.0.0.1:${PORT4}`);
  const pages4 = () => browser4.contexts().flatMap((c) => c.pages());
  const page4 = (name) => until(() => pages4().find((p) => !p.isClosed() && p.url().endsWith(name)), 6000).then(tabbed);
  const w4 = await page4('widget.html');
  const errors4 = [];
  w4.on('pageerror', (e) => errors4.push(String(e)));
  const log4 = () => fs.readFileSync(path.join(data4, 'logs', 'recorder.log'), 'utf8');
  const saved4 = () => JSON.parse(fs.readFileSync(path.join(data4, 'settings.json'), 'utf8')).assistants || {};
  const shots4 = process.env.CALL_MD_QA_SHOTS ? path.join(process.env.CALL_MD_QA_SHOTS, 'nothing-installed') : null;
  if (shots4) fs.mkdirSync(shots4, { recursive: true });
  const shoot4 = async (p, name, target = null) => {
    if (!shots4) return;
    for (const colorScheme of ['light', 'dark']) {
      await p.emulateMedia({ colorScheme });
      await wait(350);
      await (target ? p.locator(target) : p).screenshot({ path: path.join(shots4, `${name}-${colorScheme}.png`) });
    }
    await p.emulateMedia({ colorScheme: null });
  };
  // What a surface shows, for "nothing broken": its visible words, any undefined, null or NaN, and buttons or rows with no words.
  const looks = (p, root) => p.evaluate((root) => {
    const box = document.querySelector(root);
    if (!box) return { missing: true };
    const seen = (n) => n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
    const text = seen(box) ? box.innerText : '';
    const blank = [...box.querySelectorAll('button, [role="menuitem"], label, .row')].filter((n) => seen(n) && !n.innerText.trim() && !n.getAttribute('aria-label') && !n.querySelector('svg, input')).map((n) => n.id || n.className);
    return { text, bad: /\bundefined\b|\bnull\b|\bNaN\b|\[object /.test(text), blank };
  }, root);
  const moreRows = async () => {
    if (await w4.evaluate(() => document.getElementById('more').hidden)) await w4.click('#more-btn', { force: true });
    await wait(450);
    const rows = await w4.evaluate(() => [...document.querySelectorAll('#more .mi')].map((b) => b.innerText.trim()));
    await w4.click('#more-btn', { force: true });
    return rows;
  };
  const canAsk = () => w4.isVisible('#ask');

  // Signed out: Settings › Assistants has one line for Claude and ChatGPT; Codex's and the summary's rows stay, and say Codex isn't here.
  await request(ep4, 'POST', '/settings', {});
  let set4 = await page4('settings.html');
  set4.on('pageerror', (e) => errors4.push(String(e)));
  await set4.evaluate(() => window.showTab('assistants'));
  // With no agent ready the calendar has no source. Read the installation state from On this computer.
  const readAssistants = () => set4.evaluate(() => {
    const seen = (n) => Boolean(n) && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
    const shown = (id) => seen(document.getElementById(id));
    const visibleText = (id) => shown(id) ? document.getElementById(id).innerText.trim() : '';
    const row = (id) => {
      const r = document.getElementById(`asst-${id}`);
      if (!seen(r)) return null;
      return {
        appDisabled: r.querySelector('.opens [data-v="app"]').disabled,
        webSelected: r.querySelector('.opens [data-v="web"]').getAttribute('aria-pressed') === 'true',
        action: r.querySelector('.logo').getAttribute('aria-label'),
        buttons: [...r.querySelectorAll('.acts button:not([hidden])')].map((b) => b.textContent),
      };
    };
    return {
      claude: row('claude'), chatgpt: row('chatgpt'), line: visibleText('ask-signed-out'),
      rows: shown('ask-default'), during: shown('open-during'), others: shown('ask-copy'),
      meetings: shown('meetings-sync'), summary: shown('summary'),
      heads: [...document.querySelectorAll('#tab-assistants h2')].map((h) => h.textContent.trim()),
      codex: document.querySelector('#summary-card') ? 'card' : '',
      need: (() => { const sw = document.getElementById('answer-here'); return sw && !sw.disabled && !sw.checked && !document.querySelector('.feat[data-feature="chat"] .engine:not([hidden])') ? 'off, nothing installed' : ''; })(),
    };
  });
  const outSettings = await until(async () => {
    const s = await readAssistants();
    return s.line && s.codex ? s : null;
  }, 6000);
  const outLook = await looks(set4, '#tab-assistants');
  await shoot4(set4, 'settings-assistants-signed-out');
  check('UI-AS01', 'signed out, the account reminder replaces the apps and the local agent and summary controls remain', Boolean(outSettings) && outSettings.line === 'Sign in to use your calls in Claude or ChatGPT' && !outSettings.rows && !outSettings.during && !outSettings.others && outSettings.meetings && outSettings.need === 'off, nothing installed' && outSettings.summary && !outLook.bad && !outLook.blank.length, JSON.stringify({ outSettings, outLook }));
  // Signed out, the controls offer no Ask or Connect: not on the bar, not in the ⋮ list.
  const outRows = await moreRows();
  check('UI-AS02', 'signed out, the bar has no Ask and the ⋮ list no Ask or Connect row', !(await canAsk()) && !outRows.some((r) => /^(Ask|Connect)\b/.test(r)) && outRows.every((r) => r && !/undefined|null/.test(r)), JSON.stringify(outRows));

  // Signed in, a call saved: the Saved card has Ask beside Open, the first of the two unasked offers.
  const signed4 = await request(ep4, 'POST', '/signin', { api_key: GOOD_KEY });
  if (!signed4 || signed4.ok === false) throw new Error(`the assistants app could not sign in: ${JSON.stringify(signed4)}`);
  const signedIdle = await until(() => w4.isVisible('#bar.state-idle'));
  check('UI-ASK01', 'signed in and idle before the first call, the bar has no Ask', signedIdle && !(await canAsk()));
  await request(ep4, 'POST', '/start', { title: 'QA nothing installed' });
  await until(async () => ((await st4()).status === 'recording' ? true : null), 10000);
  check('UI-ASK02', 'the full bar shows Ask while recording', await until(() => w4.isVisible('#bar.state-recording #ask')));
  await request(ep4, 'POST', '/stop', {});
  await until(async () => ((await st4()).status === 'idle' ? true : null), 12000);
  const savedCard = await until(() => w4.evaluate(() => (document.getElementById('msg-tag').textContent === 'Saved' && !document.getElementById('panel').hidden ? [...document.querySelectorAll('#msg-actions button')].map((b) => b.textContent) : null)), 8000);
  const folded = await until(async () => await w4.isVisible('#bar.state-idle') && !(await canAsk()));
  check('UI-ASK03', 'after Stop, Ask folds away on the idle bar even while the Saved card offers Ask', folded && savedCard?.includes('Ask'));
  await shoot4(w4, 'saved-card-ask');
  check('UI-AS11', 'with no assistant chosen, the Saved card has Ask beside Open, and it counts as the first unasked offer', JSON.stringify(savedCard) === '["Ask","Open"]' && saved4().asked.count === 1, JSON.stringify({ savedCard, asked: saved4().asked }));
  await w4.click('#msg-actions button:has-text("Ask")', { force: true });
  const cardOf = () => w4.evaluate(() => {
    const box = document.getElementById('setup');
    if (document.getElementById('panel').hidden || box.hidden) return null;
    return { title: box.querySelector('.su-text') && box.querySelector('.su-text').firstChild.textContent.trim(), sub: (box.querySelector('.su-sub') || {}).textContent || '', steps: [...box.querySelectorAll('.su-steps .su-perm')].map((r) => r.innerText.replace(/\s+/g, ' ').trim()), choices: [...box.querySelectorAll('.su-choice')].map((b) => b.innerText.trim()), row: (box.querySelector('.su-row') || {}).innerText || '', fine: [...box.querySelectorAll('.su-fine')].map((f) => f.innerText.trim()), info: (box.querySelector('.su-info') || { getAttribute: () => '' }).getAttribute('aria-label') || '', all: box.innerText, buttons: [...box.querySelectorAll('button')].map((b) => b.textContent.trim()) };
  });
  const savedChoice = await until(() => cardOf().then((c) => c?.choices.length ? c : null), 4000);
  check('UI-AS14', 'Saved offers both assistants about this call without choosing one', savedChoice?.title === 'Ask about this call in Claude or ChatGPT' && savedChoice.choices.join('|') === 'Claude|ChatGPT' && !saved4().default);
  await w4.click('#setup .close.skip', { force: true });
  const closed = await until(() => cardOf().then((c) => (c ? null : true)), 3000);
  const afterNotNow = saved4();
  // The bar's Ask, with no assistant chosen and neither app here: the choice first, Claude recommended.
  await request(ep4, 'POST', '/start', { title: 'QA assistant choice' });
  await until(() => w4.isVisible('#bar.state-recording #ask'), 10000);
  await w4.click('#main', { force: true });
  const pausedAsk = await until(() => w4.isVisible('#bar.state-paused #ask'));
  check('UI-ASK04', 'Ask stays available on the paused bar', pausedAsk);
  await w4.click('#ask', { force: true });
  const choice = await until(() => cardOf().then((c) => (c && c.choices.length ? c : null)), 4000);
  await shoot4(w4, 'connect-card-choice');
  check('UI-AS03', "Not now closes the card and changes nothing; with no assistant chosen and neither app here, the bar's Ask opens the card's choice: Claude and ChatGPT with the recommendation in the info button", Boolean(closed) && !afterNotNow.default && !afterNotNow.claude && Boolean(choice) && choice.title === 'Ask about this call in Claude or ChatGPT' && JSON.stringify(choice.choices) === '["Claude","ChatGPT"]' && choice.info === 'Claude is recommended', JSON.stringify({ choice, afterNotNow }));
  // Claude picked: it becomes the default (the first choice), and its steps show, with Get Claude. Open: its
  // page opens in the browser and step 1 is ticked; nothing is saved as set up.
  await w4.click('#setup .su-choice:has-text("Claude")', { force: true });
  const steps = await until(() => cardOf().then((c) => (c && c.steps.length ? c : null)), 4000);
  const stepsLook = await looks(w4, '#setup');
  await shoot4(w4, 'connect-card-steps');
  check('UI-AS12', "choosing Claude opens the connect card: three short steps with Open, the account and I've done it, Not now on the ×, Get Claude once, and the rest (same account, plans) in its ⓘ, with no semicolon", Boolean(steps) && steps.title === 'Ask about this call in Claude' && JSON.stringify(steps.steps) === JSON.stringify(["1 Open Claude's connector page Open", '2 Connect VideoDB as qa@example.com', "3 Come back here I've done it"]) && steps.row.trim() === '' && await w4.locator('#setup .close.skip').getAttribute('aria-label') === 'Not now' && await w4.locator('#setup .su-fine button.quiet').isVisible() && JSON.stringify(steps.fine) === '["Claude works best in its app. Get Claude"]' && /Use the same Claude account as your app\.\nFree plans/.test(steps.info) && !/;/.test(steps.all) && !stepsLook.bad && !stepsLook.blank.length, JSON.stringify({ steps, stepsLook }));
  const pagesBefore = (log4().match(/a web page would open here/g) || []).length;
  await w4.click('#setup .su-steps button:has-text("Open")', { force: true });
  await until(() => ((log4().match(/a web page would open here/g) || []).length > pagesBefore ? true : null), 3000);
  const opened = await until(() => cardOf().then((c) => (c && /^✓/.test(c.steps[0]) ? c : null)), 6000); // the tick follows the page opening, which can take a moment on a busy Mac
  await shoot4(w4, 'connect-card-opened');
  const afterOpen = saved4();
  check('UI-AS04', 'Connect works with nothing installed: picking Claude makes it the default, Open opens the page in the browser and ticks step 1, and nothing is saved as set up', Boolean(steps) && Boolean(opened) && afterOpen.default === 'claude' && !('claude' in afterOpen), JSON.stringify({ steps, opened, afterOpen, card: await cardOf() }));
  // I've done it: set up, and Try it asks this call's question at once, on the web.
  const chatsBefore = (log4().match(/a chat would open here/g) || []).length;
  await w4.click('#setup .su-steps button:has-text("I\'ve done it")', { force: true });
  const done = await until(() => cardOf().then((c) => (c && c.buttons.includes('Try it') ? c : null)), 3000);
  await shoot4(w4, 'connect-card-try-it');
  await w4.click('#setup button:has-text("Try it")', { force: true });
  await until(() => ((log4().match(/a chat would open here/g) || []).length > chatsBefore ? true : null), 3000);
  const tried = log4().split('\n').filter((l) => /a chat would open here/.test(l)).pop() || '';
  check('UI-AS13', "I've done it sets Claude up and offers Try it, which asks about the call at once (on the web here) and closes the card", Boolean(done) && done.title === 'Claude is set up' && saved4().claude === 'setup' && /"assistant":"claude"/.test(tried) && /"opens":"web"/.test(tried) && !(await cardOf()), JSON.stringify({ done, tried }));

  await request(ep4, 'POST', '/stop', {});
  await until(async () => (await st4()).status === 'idle', 12000);

  // Claude set up: Ask asks on the web, says "Asking Claude" with Change in Settings, and changes nothing.
  const appW = await (async () => { await w4.evaluate(() => window.callmd.invoke('widget', { type: 'recent-run', action: 'all-calls' })); return page4('app.html'); })();
  appW.on('pageerror', (e) => errors4.push(String(e)));
  const chats = () => log4().split('\n').filter((l) => /a chat would open here/.test(l));
  const asks = () => log4().split('\n').filter((l) => /"msg":"ask"/.test(l));
  const rowsSetUp = await moreRows();
  // The Saved card from the stop goes first, so the notice isn't queued behind it.
  await until(() => w4.evaluate(() => { const x = document.getElementById('msg-close'); if (!document.getElementById('panel').hidden && !x.hidden) x.click(); return document.getElementById('panel').hidden || null; }), 6000);
  await w4.evaluate(() => send({ type: 'option-action', id: 'ask-claude' }));
  const notice = await until(() => w4.evaluate(() => {
    const m = document.getElementById('msg');
    return !document.getElementById('panel').hidden && !m.hidden && document.getElementById('msg-text').textContent === 'Asking Claude' ? { text: document.getElementById('msg-text').textContent, actions: [...document.querySelectorAll('#msg-actions button')].map((b) => b.textContent) } : null;
  }), 8000);
  await shoot4(w4, 'ask-notice');
  check('UI-AS05', 'with Claude set up and no app, the ⋮ list leads with Ask Claude about the last call, which opens the web, and the notice says "Asking Claude" with Change in Settings', rowsSetUp[0] === 'Ask Claude about the last call' && /"opens":"web"/.test(chats().at(-1) || '') && /"assistant":"claude"/.test(chats().at(-1) || '') && Boolean(notice) && notice.text === 'Asking Claude' && JSON.stringify(notice.actions) === '["Change in Settings"]', JSON.stringify({ rowsSetUp, notice, chat: chats().at(-1) }));
  await w4.click('#msg-actions button', { force: true });
  set4 = await page4('settings.html'); // the window's Calls closed the Settings page opened earlier
  set4.on('pageerror', (e) => errors4.push(String(e)));
  const toAssistants = await until(() => set4.evaluate(() => !document.getElementById('tab-assistants').hidden || null), 4000);
  check('UI-AS06', "Change in Settings on Ask's notice opens Settings at Assistants", Boolean(toAssistants));
  // ChatGPT asked once from a menu: it isn't set up, so its connect card shows, and Claude stays the default; Not now
  // closes it. Ask and Check never change a state.
  await w4.evaluate(() => send({ type: 'option-action', id: 'ask-chatgpt' }));
  const gptCard = await until(() => cardOf().then((c) => (c && c.title === 'Ask about the last call in ChatGPT' || (c && /in ChatGPT$/.test(c.title)) ? c : null)), 3000);
  await w4.click('#setup .close.skip', { force: true });
  await set4.evaluate(() => window.callmd.invoke('settings', { type: 'ask-check' }));
  await until(() => (/"topic":"check"/.test(asks().at(-1) || '') ? true : null), 3000);
  const afterAsks = saved4();
  check('UI-AS07', 'asking ChatGPT once from a menu, not set up, shows its connect card and keeps Claude the default; Ask and Check change no state', Boolean(gptCard) && afterAsks.default === 'claude' && afterAsks.claude === 'setup' && !('chatgpt' in afterAsks), JSON.stringify(afterAsks));

  // Settings › Assistants signed in: both rows, Web pressed and App unavailable on each, Get the app on each; nothing blank.
  await set4.evaluate(() => window.showTab('assistants'));
  const inSettings = await until(async () => {
    const s = await readAssistants();
    return s.claude && s.chatgpt && s.codex ? s : null;
  }, 4000);
  const webOnly = (row) => row.appDisabled && row.webSelected && row.buttons.includes('Get the app');
  const inLook = await looks(set4, '#tab-assistants');
  await shoot4(set4, 'settings-assistants');
  check('UI-AS08', 'Settings shows both sections, Claude set up, ChatGPT available to connect, both on the web and a Codex install action',
    Boolean(inSettings) && !inSettings.line && webOnly(inSettings.claude) && webOnly(inSettings.chatgpt) &&
    inSettings.claude.action === 'Claude' && inSettings.claude.buttons.join('|') === 'Check|Connect again|Get the app' &&
    inSettings.chatgpt.action === 'Connect ChatGPT' && inSettings.heads.join('|') === 'Default AI app|Meeting integration' &&
    inSettings.need === 'off, nothing installed' && !inLook.bad && !inLook.blank.length, JSON.stringify({ inSettings, inLook }));
  // The Call.md window's Connect page, signed in and then signed out, with nothing installed.
  await appW.locator('#nav-connect').click();
  await appW.locator('.connect-row').first().waitFor();
  const connectIn = await looks(appW, '#content');
  await shoot4(appW, 'connect');
  await request(ep4, 'POST', '/signout', {});
  const connectOut = await until(() => appW.evaluate(() => (/Sign in to use your calls in Claude or ChatGPT/.test(document.getElementById('content').innerText) ? document.getElementById('content').innerText : null)), 4000);
  await shoot4(appW, 'connect-signed-out');
  check('UI-AS09', 'the Connect page with nothing installed: Claude, ChatGPT and other apps while signed in, no Claude Code or Codex rows; signed out, one line and no Connect or Copy; nothing undefined', /Claude[\s\S]*ChatGPT[\s\S]*Other apps[\s\S]*Copy MCP address/.test(connectIn.text) && !/Let Claude Code|Let Codex|Developer tools/.test(connectIn.text) && !connectIn.bad && Boolean(connectOut) && !/Connect\b|Copy address|Check\b/.test(connectOut), JSON.stringify({ connectIn, connectOut }));
  check('UI-AS10', 'no page error in the controls, Settings or the window', errors4.length === 0, errors4.join(' | '));
  await browser4.close().catch(() => {});
} catch (error) {
  failed += 1;
  console.log(`FAIL  the assistants check stopped: ${error && error.stack ? error.stack : error}`);
} finally {
  await closeApp(app4, ep4);
  held.forEach((socket) => socket.destroy());
  hang.close();
  api.close();
}
process.exitCode = failed ? 1 : 0;
