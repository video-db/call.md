'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const CAP = require('../ui/captions');

const ROOT = path.resolve(__dirname, '..', '..');
const ITEMS = [
  { id: 'chat', title: 'Chat with the meeting', body: 'Ask Codex or Claude Code on any call page.', target: 'settings.ai.chat' },
  { id: 'capture', title: 'Pause just your screen', body: 'Audio keeps recording.', target: 'settings.recording.capture' },
  { id: 'search', title: 'Search across Settings', body: 'Filter all eight sections.', target: 'settings.search' },
];

function makeWidgetDom() {
  class El {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this._className = '';
      this.dataset = {};
      this.attrs = {};
      this.style = { setProperty() {}, removeProperty() {} };
      this.hidden = false;
      this.offsetWidth = 100;
      this.children = [];
      this.listeners = new Map();
      this._text = '';
      const set = new Set();
      this._classes = set;
      this.classList = {
        add: (...cs) => { cs.forEach((c) => { if (c) set.add(c); }); this._className = [...set].join(' '); },
        remove: (...cs) => { cs.forEach((c) => set.delete(c)); this._className = [...set].join(' '); },
        toggle: (c, force) => {
          const on = force === undefined ? !set.has(c) : Boolean(force);
          if (on) set.add(c); else set.delete(c);
          this._className = [...set].join(' ');
          return on;
        },
        contains: (c) => set.has(c),
      };
    }
    get className() { return this._className; }
    set className(v) {
      this._className = String(v || '');
      this._classes.clear();
      for (const c of this._className.split(/\s+/).filter(Boolean)) this._classes.add(c);
    }
    get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
    set textContent(v) { this._text = String(v); this.children = []; }
    append(...nodes) {
      for (const n of nodes) this.children.push(typeof n === 'string' ? Object.assign(new El('#text'), { _text: n }) : n);
    }
    replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      for (const fn of this.listeners.get('click') || []) fn({ stopPropagation() {}, preventDefault() {} });
    }
    remove() { this.removed = true; }
    querySelector(sel) {
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        for (const c of this.children) {
          if (c.classList && c.classList.contains(cls)) return c;
          const nested = c.querySelector && c.querySelector(sel);
          if (nested) return nested;
        }
      }
      if (sel === 'span') return this.children.find((c) => c.tagName === 'SPAN') || null;
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      const walk = (node) => {
        for (const c of node.children || []) {
          if (cls ? (c.classList && c.classList.contains(cls)) : c.tagName === sel.toUpperCase()) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  const panel = new El('div', 'panel');
  const msgBox = new El('div', 'msg');
  const msgTile = new El('span', 'msg-tile');
  const msgTag = new El('span', 'msg-tag');
  const msgText = new El('span', 'msg-text');
  const msgActions = new El('span', 'msg-actions');
  const msgClose = new El('button', 'msg-close');
  msgClose.append(new El('span'));
  const sent = [];
  const messages = CAP.createMessages();
  const src = fs.readFileSync(path.join(ROOT, 'recorder', 'ui', 'widget-panel.js'), 'utf8');
  const ctx = {
    CAP,
    document: { createElement: (t) => new El(t) },
    window: { callmd: { invoke: async () => ({ ok: true }) } },
    panel, msgBox, msgTile, msgTag, msgText, msgActions, msgClose,
    messages,
    pill: null,
    flash: null,
    panelMode: null,
    state: { visible: true },
    filledWith: null,
    txBox: new El('div', 'tx'),
    txGrip: new El('div', 'tx-grip'),
    $: (id) => (id === 'tx-pop' ? new El('button', 'tx-pop') : id === 'tx-grip' ? new El('div', 'tx-grip') : null),
    CallmdTxView: { create: () => ({}) },
    icon: (name) => Object.assign(new El('svg'), { dataset: { displayIcon: name } }),
    setTip: (el, text) => { el.dataset.tip = text; el.setAttribute('aria-label', text); },
    send: (msg) => sent.push(msg),
    render: () => {
      ctx.flash = CAP.tickMessages(messages, Date.now(), { covered: Boolean(ctx.pill) || ctx.state.visible === false });
      ctx.panelMode = CAP.panelMode({ pill: ctx.pill, flash: ctx.flash });
    },
    setInterval: () => 1,
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => fn(),
    Date,
    Number,
    String,
    Boolean,
    Array,
    Math,
  };
  ctx.window.CallmdTxView = ctx.CallmdTxView;
  vm.runInNewContext(src, ctx);
  return { ctx, panel, msgBox, msgTile, msgTag, msgText, msgActions, msgClose, sent, messages };
}

test('widget-panel bannerOf and fillMessage render the What’s new bar card with sparkle tile, items and footer', () => {
  const h = makeWidgetDom();
  assert.deepEqual(JSON.parse(JSON.stringify(h.ctx.bannerOf({ kind: 'whatsnew', version: '2.3.0' }))), {
    tone: 'ask',
    icon: 'sparkle',
    title: 'What’s new in 2.3.0',
  });

  CAP.pushMessage(h.messages, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', tag: 'What’s new in 2.3.0', items: ITEMS }, Date.now());
  h.ctx.render();
  h.ctx.fillMessage(h.ctx.flash, { isPill: false });

  assert.equal(h.panel.dataset.kind, 'whatsnew');
  assert.equal(h.panel.classList.contains('banner'), true);
  assert.equal(h.panel.classList.contains('toast'), false);
  assert.equal(h.msgTile.className, 'msg-tile tone-ask');
  assert.equal(h.msgTile.dataset.icon, 'sparkle');
  assert.equal(h.msgTag.textContent, 'What’s new in 2.3.0');
  assert.equal(h.msgClose.hidden, false);
  assert.equal(h.msgClose.getAttribute('aria-label'), 'Dismiss');
  assert.equal(h.msgActions.children.length, 0);

  const rows = h.msgBox.querySelectorAll('.wn-row');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].querySelectorAll('b')[0].textContent, 'Chat with the meeting');
  assert.equal(rows[0].querySelectorAll('button')[0].textContent, 'See it');
  assert.equal(h.msgBox.querySelectorAll('.wn-notes')[0].textContent, 'Release notes');
  assert.equal(h.msgBox.querySelectorAll('.wn-done')[0].textContent, 'Done');

  // Clicking See it sends whatsnew-action with the target and closes the card.
  rows[0].querySelectorAll('.wn-see')[0].click();
  assert.deepEqual(JSON.parse(JSON.stringify(h.sent)), [{ type: 'whatsnew-action', act: 'see-it', version: '2.3.0', target: 'settings.ai.chat' }]);
  assert.equal(h.ctx.flash, null);
});

test('whatsNewCardSync reports shown once only while visibly shown and gone when removed', () => {
  const h = makeWidgetDom();
  CAP.pushMessage(h.messages, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', tag: 'What’s new in 2.3.0', items: ITEMS }, Date.now());
  // Covered by a pill: dropped, never marked shown.
  h.ctx.pill = { kind: 'signin' };
  h.ctx.render();
  h.ctx.whatsNewCardSync();
  assert.deepEqual(h.sent, []);

  // Shown visibly while idle: fires whatsnew-shown once.
  h.ctx.pill = null;
  CAP.pushMessage(h.messages, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', tag: 'What’s new in 2.3.0', items: ITEMS }, Date.now());
  h.ctx.render();
  h.ctx.whatsNewCardSync();
  h.ctx.whatsNewCardSync();
  assert.deepEqual(JSON.parse(JSON.stringify(h.sent)), [{ type: 'whatsnew-shown', version: '2.3.0' }]);

  // Dismissed or dropped: fires whatsnew-gone once.
  CAP.dropMessages(h.messages, 'whatsnew');
  h.ctx.render();
  h.ctx.whatsNewCardSync();
  h.ctx.whatsNewCardSync();
  assert.deepEqual(JSON.parse(JSON.stringify(h.sent)), [
    { type: 'whatsnew-shown', version: '2.3.0' },
    { type: 'whatsnew-gone', version: '2.3.0' },
  ]);
});

test('main.js wires What’s new bar card rules, single accepted-start hook and single-show receipt', () => {
  const main = fs.readFileSync(path.join(ROOT, 'recorder', 'main.js'), 'utf8');
  assert.match(main, /function educationInterrupt\(\) \{\s*const hadCard = typeof whatsNewGone === 'function' \? whatsNewGone\(\{ notify: false \}\) : false;/);
  assert.match(main, /case 'whatsnew-shown':[\s\S]*markWhatsNewCard\(msg\.version\)/);
  assert.match(main, /case 'whatsnew-gone':/);
  assert.match(main, /case 'whatsnew-action':/);
  assert.match(main, /function tipsOff\(\) \{[\s\S]*whatsNewGone\(\);/);
  assert.match(main, /showing: barTipOn\(\) \|\| barWhatsNewOn\(\)/);
  assert.equal((main.match(/educationInterrupt\(\)/g) || []).length, 2, 'only recordingStarted calls educationInterrupt');
  assert.match(main, /counting = true;\s*whatsNewGone\(\);/);
  assert.match(main, /if \(prev === 'idle' && status !== 'idle'\) \{\s*stopAgentRuns\('recording'\);\s*if \(typeof whatsNewGone === 'function'\) whatsNewGone\(\);/);
  assert.match(main, /if \(msg\.kind === 'saved'\) lastSavedCardUntil = Date\.now\(\) \+ 9000;/);
  assert.ok(main.indexOf("case 'whatsnew-shown':") < main.indexOf("case 'tip-action':"), 'keep sidepanel.test.js slice untouched');
});

test('app.js handles open messages carrying See it pulse and missing-target note', async () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'recorder', 'ui', 'app.js'), 'utf8');
  assert.match(appSrc, /pendingPulse: ''/);
  assert.match(appSrc, /if \(S\.pendingPulse && !recordingBusy\(\)\)/);
  assert.match(appSrc, /const note = typeof message\.note === 'string' && !recordingBusy\(\) \? text\(message\.note\) : ''/);
  assert.match(appSrc, /showCalls\(message\.search === true, \{ keepNote: Boolean\(note\) \}\)/);
});

function mainCardHarness({ failSaves = 0, callsList = null } = {}) {
  const main = fs.readFileSync(path.join(ROOT, 'recorder', 'main.js'), 'utf8');
  const extract = (name) => {
    const m = main.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
    assert.ok(m, `missing ${name}`);
    return m[0];
  };
  const Education = require('../lib/education');
  const WhatsNewPage = require('../lib/whats-new-page');
  let saveAttempts = 0;
  let remainingFails = failSaves;
  let settings = {
    show_tips: true,
    setup: { done: true },
    education: { firstRun: 'done', steps: {}, lastVersion: '2.3.0', highlights: { '2.3.0': 'pending' }, seenPage: null, dismissed: false, interrupted: false },
  };
  const flashes = [];
  const widgetSent = [];
  const openedSettings = [];
  const openedWindow = [];
  let focuses = 0;
  let status = 'idle';
  const ctx = vm.createContext({
    Education,
    WhatsNewPage,
    DATA: '/synthetic',
    PLUGIN: { version: '2.3.0' },
    pkg: { version: '2.3.0' },
    IS_MAC: true,
    RECORD_PLATFORM: 'darwin',
    process: { platform: 'darwin' },
    recorder: { get status() { return status; }, m: null, pages: null, startPromise: null },
    auth: { status: () => ({ signedIn: true }) },
    quitting: false,
    exiting: false,
    counting: false,
    listOpen: false,
    callCards: [],
    widgetQueue: [],
    educationPointer: null,
    educationSeeItEpoch: 0,
    educationSeeItActive: false,
    barWhatsNew: null,
    whatsNewOffered: null,
    whatsNewSeen: new Set(),
    whatsNewPageSeen: new Set(),
    whatsNewUnsaved: new Map(),
    whatsNewSaveTimer: null,
    whatsNewTimer: null,
    whatsNewLooking: false,
    lastSavedCardUntil: 0,
    widgetShown: () => true,
    dndActive: () => false,
    setupShowing: () => false,
    barTipOn: () => false,
    questions: { current: () => null },
    SS: { sharingFrom: () => false },
    screenWindows: async () => [],
    whatsNewBundle: () => ({ content: { version: '2.3.0', items: ITEMS, notes: [] }, changelog: [] }),
    getSettings: () => settings,
    trySettings: (patch) => {
      saveAttempts++;
      if (remainingFails > 0) { remainingFails--; return false; }
      settings = { ...settings, ...patch };
      return true;
    },
    flash: (f) => flashes.push(f),
    sendWidget: (m) => widgetSent.push(m),
    appData: { listCalls: () => (callsList ? callsList() : Promise.resolve([])) },
    openSettings: (a) => openedSettings.push(a),
    appWindow: { open: (...args) => openedWindow.push(args), settingsPost: () => {}, refresh: () => {} },
    app: { focus: () => { focuses++; } },
    log: () => {},
    report: () => {},
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {},
    setImmediate,
    Date,
    Map,
    Set,
    Boolean,
    Array,
    String,
  });
  const block = [
    extract('educationContext'),
    extract('whatsNewView'),
    extract('barWhatsNewOn'),
    extract('queueWhatsNewReceipt'),
    extract('flushWhatsNewReceipts'),
    extract('markWhatsNewCard'),
    extract('whatsNewCardContext'),
    extract('whatsNewGone'),
    extract('considerWhatsNew'),
    extract('useWhatsNewCard'),
    extract('educationMark'),
    extract('educationInterrupt'),
    extract('educationSeeIt'),
  ].join('\n');
  vm.runInContext(block, ctx);
  const shownCase = main.match(/case 'whatsnew-shown':[\s\S]*?break;/)[0];
  const emitShown = (version) => vm.runInContext(`((msg) => { switch ('whatsnew-shown') { ${shownCase} } })(${JSON.stringify({ version })})`, ctx);
  return {
    ctx,
    flashes,
    widgetSent,
    openedSettings,
    openedWindow,
    emitShown,
    setRecording: (v) => { status = v ? 'recording' : 'idle'; },
    getSettings: () => settings,
    getSaveAttempts: () => saveAttempts,
    getFocuses: () => focuses,
  };
}

test('late whatsnew-shown receipt still lands after recordingStart clears barWhatsNew', async () => {
  const h = mainCardHarness();
  assert.equal(await h.ctx.considerWhatsNew(), '2.3.0');
  assert.equal(h.flashes.length, 1);

  // Recording starts before the renderer's whatsnew-shown IPC arrives.
  h.setRecording(true);
  h.ctx.educationInterrupt();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.ctx.barWhatsNew, null);
  assert.ok(h.widgetSent.some((m) => m.type === 'flash-clear' && m.slot === 'whatsnew'));

  // Late receipt arrives after barWhatsNew was cleared: must still mark shown.
  h.emitShown('2.3.0');
  assert.equal(h.getSettings().education.highlights['2.3.0'], 'shown');

  // Next idle never re-shows the same version.
  h.setRecording(false);
  assert.equal(await h.ctx.considerWhatsNew(), null);
  assert.equal(h.flashes.length, 1);
});

test('failed settings writes on shown and Done dedupe in memory and retry persistence on next idle', async () => {
  // Case A: save fails on whatsnew-shown, succeeds on next idle retry.
  const a = mainCardHarness({ failSaves: 1 });
  assert.equal(await a.ctx.considerWhatsNew(), '2.3.0');
  a.emitShown('2.3.0');
  assert.equal(a.getSettings().education.highlights['2.3.0'], 'pending', 'first write failed');
  assert.equal(await a.ctx.considerWhatsNew(), null, 'deduped in memory, never re-shown');
  assert.equal(a.flashes.length, 1);
  assert.equal(a.getSettings().education.highlights['2.3.0'], 'shown', 'retried write persisted');
  assert.equal(a.getSaveAttempts(), 2);

  // Case B: save fails on Done, succeeds on retry.
  const b = mainCardHarness({ failSaves: 1 });
  assert.equal(await b.ctx.considerWhatsNew(), '2.3.0');
  b.ctx.useWhatsNewCard('done', '2.3.0', '');
  assert.equal(b.getSettings().education.highlights['2.3.0'], 'pending');
  assert.equal(await b.ctx.considerWhatsNew(), null, 'dismissed card never re-shown even before write succeeds');
  assert.equal(b.getSettings().education.highlights['2.3.0'], 'shown');
  assert.equal(b.getSaveAttempts(), 2);
});

test('recording start during See it listCalls await cancels window open, Settings open and Mac focus', async () => {
  let resolveCalls = null;
  const h = mainCardHarness({ callsList: () => new Promise((r) => { resolveCalls = r; }) });
  assert.equal(await h.ctx.considerWhatsNew(), '2.3.0');
  h.ctx.useWhatsNewCard('see-it', '2.3.0', 'call.transcript');
  assert.equal(typeof resolveCalls, 'function');

  // Recording starts while See it awaits listCalls.
  h.setRecording(true);
  h.ctx.educationInterrupt();
  resolveCalls([{ id: 'call-1' }]);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(h.openedWindow.length, 0, 'window must not open');
  assert.equal(h.openedSettings.length, 0, 'Settings must not open');
  assert.equal(h.getFocuses(), 0, 'must not steal Mac focus');
  assert.equal(h.getSettings().education.highlights['2.3.0'], 'shown', 'card itself stays retired');
});

test('failed settings write on opening What’s new retries PAGE receipt so the dot stays cleared after reload', async () => {
  const Education = require('../lib/education');
  const h = mainCardHarness({ failSaves: 1 });
  assert.equal(h.ctx.whatsNewView(true).dot, true, 'dot starts on');

  // Opening What's new fails the first write: dot clears in memory and page receipt stays queued.
  h.ctx.educationMark('page', '2.3.0');
  assert.equal(h.getSaveAttempts(), 1);
  assert.equal(h.ctx.whatsNewView(true).dot, false, 'dot cleared immediately in memory');
  assert.equal(h.getSettings().education.seenPage, null, 'first write failed');
  assert.equal(h.ctx.whatsNewUnsaved.get('2.3.0'), 'page', 'queued receipt keeps page kind');

  // A late card receipt must not downgrade the queued page receipt.
  h.ctx.markWhatsNewCard('2.3.0');
  assert.equal(h.getSaveAttempts(), 2, 'retry ran');
  assert.equal(h.ctx.whatsNewUnsaved.size, 0, 'retry queue cleared');
  assert.equal(h.getSettings().education.seenPage, '2.3.0', 'page receipt persisted');
  assert.equal(h.getSettings().education.highlights['2.3.0'], 'shown', 'card also marked shown');

  // Simulated reload reads only persisted settings: dot stays cleared.
  assert.equal(
    Education.pageDot(h.getSettings().education, '2.3.0', { version: '2.3.0', items: ITEMS, notes: [] }, { platform: 'darwin', signedIn: true }),
    false,
    'dot stays cleared after reload',
  );
});
