#!/usr/bin/env node
// End-to-end checks of the real recorder app: floating controls and Settings.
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

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { recorderEndpoint, request, WINDOW_RECORDING } from '../scripts/lib/common.mjs';

// The default shortcuts on the computer the check runs on: Option+Shift+R and Option+Shift+Period on a Mac,
// Ctrl+Alt+Shift+R and Ctrl+Alt+Shift+Period elsewhere (recorder/lib/keys.js).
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
const api = http.createServer((req, res) => {
  const ok = req.url.startsWith('/user') && req.headers['x-access-token'] === GOOD_KEY;
  res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify(ok ? { data: { email: 'qa@example.com', name: 'QA' } } : { message: 'unauthorized' }));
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
const env = { ...process.env, CALL_MD_MEETINGS_DIR: MEETINGS, CALL_MD_APPS_DIR: path.join(data, 'Applications'), CALL_MD_DEV: '1', CALL_MD_QA_NO_BROWSER: '1', CALL_MD_SIGN_IN: 'console', CALL_MD_SERVERS: 'dev', CALL_MD_SERVERS_FILE: SERVERS_FILE };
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
  const setupText = () => text(widget, '#setup .su-text');
  const atConnectCard = (t) => t.startsWith('Connect your VideoDB account') || t.startsWith('Finish signing in in your browser');
  // The very first start: the Welcome card comes first, with four dots; Get started goes on to Connect.
  const welcomed = await until(async () => ((await text(widget, '#setup .su-head')).startsWith('Welcome to Call.md') ? { dots: await widget.evaluate(() => document.querySelectorAll('#setup .su-dots i').length), lines: await widget.evaluate(() => document.querySelectorAll('#setup .su-feat div').length) } : null), 4000);
  check('UI-W41', 'the first start shows the Welcome card first: three lines on what Call.md does, Get started, five dots', Boolean(welcomed) && welcomed.dots === 5 && welcomed.lines === 3, JSON.stringify(welcomed));
  // Get started, again if the first click came while the card was still rising in.
  const atConnect = await until(async () => {
    if (atConnectCard(await setupText())) return true;
    if (welcomed) await widget.click('#setup button:has-text("Get started")', { force: true }).catch(() => {});
    return null;
  }, 6000, 400);
  await wait(500);
  const after = await barOnScreen();
  check('UI-W07', 'signed out, the round button shows setup on the controls at Connect: Sign in with VideoDB, and no API key field', Boolean(atConnect) && !(await widget.$('#setup .su-field')) && !(await widget.$('#setup .su-link')) && /Sign in with VideoDB|Open again/.test(await text(widget, '#setup .su-row')), await setupText());
  check('UI-W08', 'near the top of the screen the setup card opens below the bar, and the bar does not move', after.below && before.x === after.x && before.y === after.y, JSON.stringify({ before, after }));
  check('UI-W09', 'the app says it is waiting for sign-in', (await status()).signing_in === true);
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
  // ----- Signed in during setup: its Ready card offers VideoDB in Claude or ChatGPT (Call.md has no plugin of its own),
  // so the controls do not ask a second time; the card can be closed.
  // The Claude/ChatGPT step: two big buttons, one per assistant, and Skip for now; then Ready.
  const aiStep = await until(async () => ((await setupText()).startsWith('Ask about your calls in Claude or ChatGPT') ? await widget.evaluate(() => [...document.querySelectorAll('#setup .su-choice b')].map((b) => b.textContent)) : null), 4000);
  // Skip is the × at the top, which reads "Skip" under the pointer.
  const skipX = await widget.evaluate(() => { const x = document.querySelector('#setup .su-head .close.skip'); return x ? x.getAttribute('aria-label') : null; });
  if (aiStep) await widget.click('#setup .su-head .close.skip', { force: true });
  await until(async () => ((await setupText()).startsWith("You're ready") ? true : null), 4000);
  // Ready has no button: it closes by itself after a few seconds.
  const readyButtons = `${(aiStep || []).join('')}|${await widget.evaluate(() => [...document.querySelectorAll('#setup .su-row button, #setup .su-choices button')].map((b) => b.textContent).join(''))}`;
  await widget.mouse.move(1, 1); // the card waits while the pointer rests on it
  const readyClosed = await until(() => widget.evaluate(() => document.getElementById('panel').hidden || document.getElementById('setup').hidden), 14000);
  await wait(1500);
  const askedAgain = (await text(widget, '#msg-text')).startsWith('Work with your recordings in Claude or ChatGPT.');
  check('UI-W21', "after signing in during setup, a step offers Claude and ChatGPT as two buttons, Ready closes by itself, and the controls don't ask again", readyButtons === 'ClaudeChatGPT|' && skipX === 'Skip' && Boolean(readyClosed) && !askedAgain, `${readyButtons} | asked again: ${askedAgain}`);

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
  if (WINDOW_RECORDING && ON_MAC) check('UI-W19', 'on a Mac the controls show the screen icon', !iconHidden);
  else check('UI-W19', WINDOW_RECORDING ? 'not on a Mac: the controls have no screen icon' : 'this release records audio only: the controls have no screen icon', iconHidden);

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
  // Nothing waited to record: the card goes on to Permissions (a Mac without them), Your AI, or Ready.
  const nextStep = await until(async () => ((await text(widget, '#setup .su-perms')) ? 'Permissions' : (await setupText()).startsWith('Ask about your calls') ? 'AI' : (await setupText()).startsWith("You're ready") ? 'Ready' : null), 4000);
  const logAfter = fs.readFileSync(path.join(data, 'logs', 'recorder.log'), 'utf8');
  check('UI-W23', 'signing in while setup shows goes on to the next step, and the key is never logged', Boolean(viaCli) && Boolean(pastedIn) && Boolean(nextStep) && (await status()).signing_in === false && !logAfter.includes(GOOD_KEY), JSON.stringify({ nextStep }));
  if (nextStep === 'Permissions') await widget.click('#setup button:has-text("Set this up later")', { force: true });
  if (await until(async () => ((await setupText()).startsWith('Ask about your calls') ? true : null), 3000)) await widget.click('#setup .su-head .close.skip', { force: true });
  await until(async () => (await setupText()).startsWith("You're ready"), 4000);
  // You're ready has no button: it closes by itself after a few seconds, and setup is saved as done.
  await widget.mouse.move(1, 1);
  const setupGone = await until(() => widget.evaluate(() => document.getElementById('panel').hidden || document.getElementById('setup').hidden), 14000);
  check('UI-W24', "You're ready closes by itself, saves setup as done, and the controls do not ask about Claude and ChatGPT a second time", Boolean(setupGone) && settings().setup.done === true && settings().connect.signin === true, JSON.stringify(settings().connect));
  await request(ep, 'POST', '/signout', {});
  await until(async () => ((await status()).signed_in === false ? true : null), 4000);
  const afterOut = await until(async () => ((await setupText()).startsWith('Connect your VideoDB account') ? await widget.evaluate(() => !document.querySelector('#setup .su-head .close')) : null), 4000);
  check('UI-W43', 'signing out shows the Connect card at once, with no ×', afterOut === true, await setupText());

  // ----- dragging the controls anywhere: the bar follows the pointer, the window stays on screen, the
  // panel opens below the bar in the top half of the screen and above it in the bottom half, the bar stops at the
  // screen's edge, and the place is saved at the drop.
  {
    await widget.click('#more-btn', { force: true });
    await until(() => widget.evaluate(() => !document.getElementById('more').hidden), 3000);
    const where = () => widget.evaluate(() => {
      const r = document.getElementById('bar').getBoundingClientRect();
      return { barX: Math.round(window.screenX + r.left), barY: Math.round(window.screenY + r.top), barH: Math.round(r.height), offX: Math.round(r.left + 12), offY: Math.round(r.top + 12), winY: window.screenY, winH: window.outerHeight, top: screen.availTop, height: screen.availHeight, below: document.getElementById('panel').classList.contains('below') };
    });
    const drag = (msg) => widget.evaluate((m) => window.callmd.send('widget', m), msg);
    const dragTo = async (ys) => {
      const from = await where();
      const steps = [];
      await drag({ type: 'drag', phase: 'start' });
      for (const y of ys) {
        await drag({ type: 'drag', phase: 'move', screenX: from.barX + 12, screenY: Math.round(y) + 12, offsetX: from.offX, offsetY: from.offY });
        await new Promise((r) => setTimeout(r, 250));
        const w = await where();
        steps.push({ asked: Math.round(y), bar: w.barY, below: w.below, onScreen: w.winY >= w.top - 1 && w.winY + w.winH <= w.top + w.height + 1 });
      }
      await drag({ type: 'drag', phase: 'end' });
      await new Promise((r) => setTimeout(r, 400));
      return steps;
    };
    const start = await where();
    const t = start.top;
    const h = start.height;
    const down = await dragTo([t + h - 300, t + h - 120, t + h + 300]);
    const atBottom = await where();
    const up = await dragTo([t + h / 2 - 60, t + 60, t - 200]);
    const atTop = await where();
    const saved = (settings().widget || {}).anchor;
    const steps = [...down, ...up];
    const followed = [down[0], down[1], up[0], up[1]].every((x) => Math.abs(x.bar - x.asked) <= 2);
    const edges = down[2].bar + atBottom.barH <= t + h - 15 && down[2].bar >= t + h - atBottom.barH - 20 && up[2].bar >= t + 15 && up[2].bar <= t + 20;
    const sides = !down[1].below && !atBottom.below && up[1].below && atTop.below;
    check('UI-W30', 'the controls drag anywhere: the bar follows the pointer and stops at the screen edges, the window stays on screen, the list opens above the bar in the bottom half and below it in the top half, and the place is saved', followed && edges && sides && steps.every((x) => x.onScreen) && Boolean(saved) && Math.abs(saved.bottom - (atTop.barY + atTop.barH + 16)) <= 2, JSON.stringify({ screen: { top: t, height: h }, steps, saved }));
    await dragTo([start.barY]);
    const back = await where();
    check('UI-W31', 'dragged back, the controls are where they started', Math.abs(back.barY - start.barY) <= 2 && back.below === start.below, JSON.stringify({ back: back.barY, start: start.barY }));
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
fs.writeFileSync(path.join(sdkC, 'index.js'), `// The app check's stand-in for the VideoDB SDK.\n${keepMeetings}module.exports = helpers.fakeSdk().sdk;\n`);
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
fs.writeFileSync(path.join(dataC, 'settings.json'), JSON.stringify({ signin_prompted: true, auth: { issuer: `http://127.0.0.1:${hang.address().port}`, api_base: `http://127.0.0.1:${api.address().port}` } }));
const settingsC = () => JSON.parse(fs.readFileSync(path.join(dataC, 'settings.json'), 'utf8'));
const PORTC = await freePort();
const envC = { ...env, CALL_MD_MEETINGS_DIR: path.join(dataC, 'Call.md'), CALL_MD_APPS_DIR: path.join(dataC, 'Applications'), CALL_MD_QA_PLATFORM: 'darwin' };
const appC = spawn(ELECTRON, ['--no-sandbox', `--remote-debugging-port=${PORTC}`, '--memory-credentials', path.join(ROOT, 'recorder', 'main.js'), `--data-dir=${dataC}`, `--runtime=${RUNTIMEC}`], { stdio: 'ignore', env: envC });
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
  // The key chip shows a Mac shortcut's symbols alone ("⌥⇧R (Option+Shift+R)" is "⌥⇧R"), other systems' words whole.
  const chipOf = (k) => { const m = /^(\S+) \(([^()]+)\)$/.exec(String(k || '')); return m ? m[1] : String(k || ''); };
  const early = await pointAt('#main', 200);
  const rested = await pointAt('#main', 300); // half a second in all: past the 350 ms rest and the 120 ms fade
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

  // A recording starts: the card, then Copy fills the clipboard.
  const started = await request(epC, 'POST', '/start', { title: 'QA consent call' });
  const live = await recording();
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
    pauseTip.shown && pauseTip.text === 'Pause' && pauseTip.keys === chipOf(keysC.record) && stopTip.shown && stopTip.text === 'Stop' && Boolean(keysC.stop) && stopTip.keys === chipOf(keysC.stop) && stopTip.whole && stopTip.onButton && !leftTip.shown,
    JSON.stringify({ pauseTip, stopTip, leftTip })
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
  await browserC.close().catch(() => {});
} catch (error) {
  failed += 1;
  console.log(`FAIL  the consent check stopped: ${error && error.stack ? error.stack : error}`);
} finally {
  await closeApp(appC, epC);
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
fs.writeFileSync(path.join(data2, 'settings.json'), JSON.stringify({ signin_prompted: true, calendar: { offered: true, error: false }, auth: { issuer: `http://127.0.0.1:${hang.address().port}`, api_base: `http://127.0.0.1:${api.address().port}` } }));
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
  const app2b = spawn(ELECTRON, ['--no-sandbox', path.join(ROOT, 'recorder', 'main.js'), `--data-dir=${data2}`, `--runtime=${RUNTIME2}`], { stdio: 'ignore', env: env2 });
  let ep2b = null;
  try {
    for (let i = 0; i < 60 && !(ep2b = recorderEndpoint(data2)); i += 1) await wait(500);
    if (!ep2b) throw new Error('the second app did not start again');
    const again = await until(async () => { const r = await request(ep2b, 'GET', '/status'); return r.signed_in ? r : null; }, 6000);
    const log2 = fs.readFileSync(path.join(data2, 'logs', 'recorder.log'), 'utf8');
    const unread = log2.split('\n').filter((line) => line.includes('the saved sign-in could not be read')).length; // once, at the first start
    const sameFiles = fs.readFileSync(path.join(data2, 'auth.enc')).equals(savedSignIn.auth) && (savedSignIn.key ? fs.readFileSync(path.join(data2, 'credentials.key')).equals(savedSignIn.key) : true);
    check('UI-W26', 'after a restart the person is still signed in, read from the saved files, which are as they were', Boolean(again) && again.signed_in === true && unread === 1 && sameFiles, `signed in: ${Boolean(again)} | unreadable lines: ${unread} | same files: ${sameFiles}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  the restart check stopped: ${error && error.stack ? error.stack : error}`);
  } finally {
    await closeApp(app2b, ep2b);
  }
}

// ----- Recording a window (UI-P*), in a third app that records as if on a Mac, with stand-ins for
// VideoDB and the capture program: the SDK fakes from recorder/test/helpers.js, and a window list
// like the one getWindows gives, from a binary that can also switchWindow,
// setWindowEnabled and window:none. The capture stand-in writes the channels it was started
// with to qa-capture.json, its last switchWindow to qa-switch.json and its last
// setWindowEnabled to qa-enabled.json, and plays a window event written to qa-window-event.json.
const data3 = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-app-window-'));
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
module.exports = helpers.fakeSdk().sdk;
`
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
  JSON.stringify({ signin_prompted: true, detect_calls: false, window_last_app: 'Google Chrome', auth: { issuer: `http://127.0.0.1:${hang.address().port}`, api_base: `http://127.0.0.1:${api.address().port}` } })
);
const PORT3 = await freePort();
const MEETINGS3 = path.join(data3, 'Call.md');
// Recording a window is switched off in this release; this app turns it on (development only), so the picker and the screen icon stay checked.
const env3 = { ...env, CALL_MD_MEETINGS_DIR: MEETINGS3, CALL_MD_APPS_DIR: path.join(data3, 'Applications'), CALL_MD_QA_PLATFORM: 'darwin', CALL_MD_WINDOW_RECORDING: '1' };
const app3 = spawn(ELECTRON, ['--no-sandbox', `--remote-debugging-port=${PORT3}`, '--memory-credentials', path.join(ROOT, 'recorder', 'main.js'), `--data-dir=${data3}`, `--runtime=${RUNTIME3}`], { stdio: 'ignore', env: env3 });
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

  // The screen: before a call the chip on the bar; during a call (bar B) the pill at the top of the ⋮ list, read
  // with the list opened and closed again, as a person would look.
  const icon3 = () =>
    w3.evaluate(async () => {
      const chip = document.getElementById('ch-screen');
      if (!chip.hidden) return { hidden: false, on: chip.classList.contains('on'), off: chip.classList.contains('off'), away: chip.classList.contains('suspended'), title: chip.dataset.tip, name: document.getElementById('screen-name').textContent, display: chip.classList.contains('is-display') };
      const live = ['recording', 'paused'].includes(state.status);
      if (!live) return { hidden: true, on: false, off: false, away: false, title: '' };
      const opened = !moreOpen;
      if (opened) { moreOpen = true; moreOver = pill; moreKey = null; render(); }
      const p = document.querySelector('#panel .mscr');
      const out = p ? { hidden: false, on: p.classList.contains('on'), off: p.classList.contains('off'), away: p.classList.contains('away'), title: p.title } : { hidden: true, on: false, off: false, away: false, title: '' };
      if (opened) { moreOpen = false; moreKey = null; render(); }
      return out;
    });
  // Open: the panel is showing the picker (after one closes, #picker stays unhidden inside the hidden panel).
  const pickView = () =>
    w3.evaluate(() => ({
      open: !document.getElementById('panel').hidden && document.getElementById('panel').dataset.kind === 'picker' && !document.getElementById('picker').hidden,
      rows: [...document.querySelectorAll('#panel .pick-row')].map((e) => e.dataset.token),
      selected: (document.querySelector('#panel .pick-row[aria-selected="true"]') || {}).dataset?.token || null,
      marked: [...document.querySelectorAll('#panel .pick-row')].filter((e) => e.querySelector('#panel .pick-size').textContent === 'Recording now').map((e) => e.dataset.token),
      buttons: document.getElementById('pick-actions').hidden ? [] : [...document.querySelectorAll('#panel .pick-actions button')].filter((b) => !b.hidden).map((b) => b.textContent),
    }));
  // The screen: the chip before a call (once it has opened its room again after Stop), the ⋮ list's pill during one.
  const clickScreen = async () => {
    const live = await w3.evaluate(() => ['recording', 'paused'].includes(state.status));
    if (!live) {
      await until(() => w3.evaluate(() => document.getElementById('ch-screen').getBoundingClientRect().width >= 30), 3000);
      await w3.click('#ch-screen', { force: true });
      return;
    }
    await w3.click('#more-btn', { force: true });
    await until(() => w3.evaluate(() => Boolean(document.querySelector('#panel .mscr'))), 3000);
    await w3.click('#panel .mscr', { force: true });
  };
  // A row is clicked after the search box narrows the list to it, so it is in view whatever the list's scroll.
  const clickRow = async (token, query) => {
    await w3.fill('#pick-search', query);
    await wait(150);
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
    'start --window from Claude shows the window picker on the controls, grouped by app, without Call.md itself, before anything records',
    started3.ok === true && Boolean(shownPicker) && s3.status === 'starting' && s3.choosing_window === true && view.title === 'Choose a window to record' && view.rows.length === 4 && !view.rows.includes('tok-self') && view.buttons.join('|') === 'Cancel|Audio only',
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
    return i.on && i.title === 'Recording the zoom.us window' ? i : null;
  }, 4000);
  check('UI-P06', 'picking a window turns the screen icon on, with the app name in its tooltip', Boolean(icon), JSON.stringify(icon));

  // The recording notice: while a window is recorded, Copy gives the line with "and my screen".
  const notice3 = await until(async () => ((await text3('#msg-text')) === "Let people know you're recording" ? true : null), 6000);
  await w3.click('#msg-actions button:has-text("Copy")', { force: true });
  await until(async () => ((await text3('#msg-text')) === 'Copied' ? true : null), 3000);
  const pasted3 = await pasted();
  check('UI-P22', 'while a window is recorded, Copy on the recording notice gives the line with "and my screen"', Boolean(notice3) && pasted3 === "I'm recording this call and my screen with Call.md for notes.", JSON.stringify(pasted3));
  await until(async () => (await text3('#msg-text')) !== 'Copied', 4000);

  fs.writeFileSync(path.join(data3, 'qa-window-event.json'), JSON.stringify({ n: 1, event: 'window-suspended', payload: { reason: 'minimized' } }));
  const dimmed = await until(async () => (await icon3()).away, 4000);
  const said = await until(async () => (await text3('#msg-text')) === "zoom.us is minimized. The video shows a gray card until it's back.", 4000);
  check('UI-P07', 'a minimized window dims the icon, and the controls say the recording shows a gray card', Boolean(dimmed) && Boolean(said), await text3('#msg-text'));
  fs.writeFileSync(path.join(data3, 'qa-window-event.json'), JSON.stringify({ n: 2, event: 'window-resumed' }));
  await until(async () => !(await icon3()).away, 4000);

  // During the call: the icon opens the same picker, with the window recorded now marked, and switches the video.
  const readSwitch = () => (fs.existsSync(path.join(data3, 'qa-switch.json')) ? JSON.parse(fs.readFileSync(path.join(data3, 'qa-switch.json'), 'utf8')) : null);
  await pickerGone();
  await clickScreen();
  const callPick = await until(pickerUp, 6000);
  check(
    'UI-P11',
    'clicking the icon during the call opens the picker with the window recorded now marked, and Stop recording the screen',
    Boolean(callPick) && callPick.marked.join() === 'tok-zoom' && callPick.selected === 'tok-zoom' && callPick.buttons.join('|') === 'Cancel|Stop recording the screen',
    JSON.stringify(callPick)
  );
  await clickRow('tok-meet', 'weekly sync');
  const switched = await until(async () => {
    const i = await icon3();
    const sw = readSwitch();
    return i.title === 'Recording the Google Chrome window' && sw ? { i, sw } : null;
  }, 6000);
  check(
    'UI-P12',
    'picking another window moves the video there on the same recording (switchWindow), and the icon names the new app',
    Boolean(switched) && switched.sw.channelId === 'window:tok-meet' && switched.sw.sourceChannelId === 'window:tok-zoom' && (await st3()).status === 'recording',
    JSON.stringify(switched)
  );

  // Stop recording the screen: the gray card (setWindowEnabled off), then the window picked again turns it on.
  const readEnabled = () => (fs.existsSync(path.join(data3, 'qa-enabled.json')) ? JSON.parse(fs.readFileSync(path.join(data3, 'qa-enabled.json'), 'utf8')) : null);
  await pickerGone();
  await clickScreen();
  await until(pickerUp, 6000);
  await w3.click('#pick-audio', { force: true });
  const off = await until(async () => {
    const i = await icon3();
    const e = readEnabled();
    return i.off && e && e.enabled === false ? { i, e } : null;
  }, 6000);
  check('UI-P20', 'Stop recording the screen turns the window video off (setWindowEnabled), and the icon is off', Boolean(off) && off.e.sourceChannelId === 'window:tok-meet' && (await st3()).status === 'recording', JSON.stringify(off));
  await pickerGone();
  await clickScreen();
  await until(pickerUp, 6000);
  await clickRow('tok-meet', 'weekly sync');
  const on = await until(async () => {
    const i = await icon3();
    const e = readEnabled();
    return i.on && e && e.enabled === true ? { i, e } : null;
  }, 6000);
  check('UI-P21', 'picking a window while the screen is off turns it on with that window', Boolean(on) && on.e.channelId === 'window:tok-meet' && on.i.title === 'Recording the Google Chrome window', JSON.stringify(on));

  // The window closes: the controls ask, with Pick another window and Keep audio only.
  fs.writeFileSync(path.join(data3, 'qa-window-event.json'), JSON.stringify({ n: 3, event: 'window-closed', payload: { reason: 'closed' } }));
  const gone = await until(async () => ((await text3('#msg-text')) === 'The Google Chrome window closed.' ? await text3('#msg-actions') : null), 4000);
  check('UI-P13', 'a closed window: "The Google Chrome window closed." with Pick another window and Keep audio only', gone === 'Pick another windowKeep audio only', String(gone));
  await w3.click('#msg-actions button:has-text("Pick another window")', { force: true });
  const again = await until(pickerUp, 6000);
  check('UI-P14', 'Pick another window opens the picker, with nothing marked and no Stop recording the screen', Boolean(again) && again.marked.length === 0 && again.buttons.join('|') === 'Cancel', JSON.stringify(again));
  await clickRow('tok-zoom', 'zoom');
  await until(async () => (await icon3()).title === 'Recording the zoom.us window', 6000);
  fs.writeFileSync(path.join(data3, 'qa-window-event.json'), JSON.stringify({ n: 4, event: 'window-closed', payload: { reason: 'closed' } }));
  await until(async () => (await text3('#msg-text')) === 'The zoom.us window closed.', 4000);
  await w3.click('#msg-actions button:has-text("Keep audio only")', { force: true });
  const kept = await until(async () => {
    const i = await icon3();
    const open = await w3.evaluate(() => !document.getElementById('panel').hidden && document.getElementById('msg-text').textContent === 'The zoom.us window closed.');
    return !open && !i.on ? i : null;
  }, 4000);
  check('UI-P15', 'Keep audio only closes the question, the icon is off, and the audio keeps recording', Boolean(kept) && (await st3()).status === 'recording', JSON.stringify(kept));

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
  await request(ep3, 'POST', '/stop', {});
  await until(async () => (await st3()).status === 'idle', 8000);

  // ----- the call card: between recordings a capture process that records
  // nothing notices another app's call; a card at the top right asks; Record records it; when the call ends,
  // the card offers to stop.
  {
    const settings3 = path.join(data3, 'settings.json');
    fs.writeFileSync(settings3, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings3, 'utf8')), detect_calls: true }));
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
    await wait(500);
    meeting('meeting-ended', { lastActiveAt: new Date().toISOString() });
    const ended = await until(async () => {
      const t = await cardText();
      return t.length ? t : null;
    }, 6000);
    check('UI-K03', 'when the call ends during the recording, the card says so and offers Stop', Boolean(ended) && ended[0].startsWith('The Zoom call ended|') && ended[0].endsWith('|Stop'), JSON.stringify(ended));
    await cardPage.click('.card:not(.out) .act', { force: true });
    const stopped = await until(async () => ((await st3()).status === 'idle' ? true : null), 10000);
    check('UI-K04', 'Stop on the card stops the recording', Boolean(stopped));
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
  held.forEach((socket) => socket.destroy());
  hang.close();
  api.close();
}
process.exitCode = failed ? 1 : 0;
