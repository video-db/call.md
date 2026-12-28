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

function makeWidgetDom({ holdFrames = false, opacity = '1', opacityRunning = false } = {}) {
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
  panel.hidden = true;
  let currentOpacity = opacity;
  let currentOpacityRunning = opacityRunning;
  let msgOpacity = opacity;
  let msgOpacityRunning = opacityRunning;
  let listOpacity = opacity;
  let listAnimating = opacityRunning;
  panel.getAnimations = () => (currentOpacityRunning ? [{ playState: 'running', transitionProperty: 'opacity' }] : []);
  const msgBox = new El('div', 'msg');
  msgBox.getAnimations = () => (msgOpacityRunning ? [{ playState: 'running', transitionProperty: 'opacity' }] : []);
  const animList = () => (listAnimating ? [{ playState: 'running', animationName: 'words-in' }] : []);
  const msgTile = new El('span', 'msg-tile');
  const msgTag = new El('span', 'msg-tag');
  const msgText = new El('span', 'msg-text');
  const msgActions = new El('span', 'msg-actions');
  const msgClose = new El('button', 'msg-close');
  msgClose.append(new El('span'));
  const sent = [];
  const messages = CAP.createMessages();
  const frames = new Map();
  let nextFrame = 1;
  let showFrame = 0;
  const raf = (fn) => {
    if (!holdFrames) { fn(); return 0; }
    const id = nextFrame++;
    frames.set(id, fn);
    return id;
  };
  const caf = (id) => { frames.delete(id); };
  const flushFrames = () => {
    let safety = 10;
    while (frames.size && safety-- > 0) {
      const batch = [...frames.entries()];
      frames.clear();
      for (const [, fn] of batch) fn();
    }
  };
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
    moreOpen: false,
    countdown: 0,
    state: { visible: true, status: 'idle' },
    filledWith: null,
    txBox: new El('div', 'tx'),
    txGrip: new El('div', 'tx-grip'),
    $: (id) => (id === 'tx-pop' ? new El('button', 'tx-pop') : id === 'tx-grip' ? new El('div', 'tx-grip') : null),
    CallmdTxView: { create: () => ({}) },
    icon: (name) => Object.assign(new El('svg'), { dataset: { displayIcon: name } }),
    setTip: (el, text) => { el.dataset.tip = text; el.setAttribute('aria-label', text); },
    getComputedStyle: (el) => {
      if (el === msgBox) return { opacity: msgOpacity };
      if (el && el.classList && (el.classList.contains('wn-list') || el.classList.contains('wn-foot'))) return { opacity: listOpacity };
      return { opacity: currentOpacity };
    },
    send: (msg) => sent.push(msg),
    render: (now = Date.now(), opts = {}) => {
      ctx.flash = CAP.tickMessages(messages, now, { held: Boolean(opts.held), covered: Boolean(ctx.pill) || ctx.state.visible === false });
      const mode = CAP.panelMode({ pill: ctx.pill, flash: ctx.flash });
      if (mode !== ctx.panelMode) {
        ctx.panelMode = mode;
        ctx.filledWith = null;
        if (!mode) {
          if (showFrame) { caf(showFrame); showFrame = 0; }
          panel.classList.remove('show');
          panel.hidden = true;
        } else {
          panel.hidden = false;
          if (showFrame) caf(showFrame);
          showFrame = raf(() => {
            showFrame = 0;
            if (!ctx.panelMode) return;
            panel.classList.add('show');
            ctx.whatsNewCardSync();
          });
        }
      }
      if (mode === 'flash' && ctx.filledWith !== ctx.flash) {
        ctx.fillMessage(ctx.flash, { isPill: false });
        for (const cls of ['.wn-list', '.wn-foot']) {
          const node = msgBox.querySelector(cls);
          if (node) node.getAnimations = animList;
        }
        ctx.filledWith = ctx.flash;
      }
      ctx.whatsNewCardSync();
    },
    setInterval: () => 1,
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Math,
  };
  ctx.window.CallmdTxView = ctx.CallmdTxView;
  vm.runInNewContext(src, ctx);
  return {
    ctx, panel, msgBox, msgTile, msgTag, msgText, msgActions, msgClose, sent, messages,
    flushFrames,
    queuedFrames: () => frames.size,
    setOpacity: (op, running = false) => {
      currentOpacity = op; currentOpacityRunning = running;
      msgOpacity = op; msgOpacityRunning = running;
      listOpacity = op; listAnimating = running;
    },
    setContentState: (opts = {}) => {
      if ('panelOpacity' in opts) currentOpacity = opts.panelOpacity;
      if ('panelRunning' in opts) currentOpacityRunning = opts.panelRunning;
      if ('msgOpacity' in opts) msgOpacity = opts.msgOpacity;
      if ('msgRunning' in opts) msgOpacityRunning = opts.msgRunning;
      if ('listOpacity' in opts) listOpacity = opts.listOpacity;
      if ('listAnimating' in opts) listAnimating = opts.listAnimating;
      if ('morphing' in opts) panel.classList.toggle('morphing', Boolean(opts.morphing));
    },
    emitTransitionEnd: (propertyName = 'opacity') => {
      if (propertyName === 'opacity') ctx.whatsNewCardSync();
    },
  };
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
  h.sent.length = 0;
  rows[0].querySelectorAll('.wn-see')[0].click();
  assert.deepEqual(JSON.parse(JSON.stringify(h.sent)), [
    { type: 'whatsnew-action', act: 'see-it', version: '2.3.0', target: 'settings.ai.chat' },
    { type: 'whatsnew-gone', version: '2.3.0' },
  ]);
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

function mainCardHarness({ failSaves = 0, callsList = null, now = null } = {}) {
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
    whatsNewOfferSeq: 0,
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
    Date: now ? { now } : Date,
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
    extract('whatsNewOfferMatches'),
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
  const emitShown = (version, offerId) => vm.runInContext(`((msg) => { switch ('whatsnew-shown') { ${shownCase} } })(${JSON.stringify({ version, ...(offerId ? { offerId } : {}) })})`, ctx);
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

test('held frames and starting recording before visible frame send no shown and keep card pending; settled idle frame sends once with offerId', async () => {
  const h = mainCardHarness();
  assert.equal(await h.ctx.considerWhatsNew(), '2.3.0');
  const firstFlash = h.flashes[0];
  assert.equal(firstFlash.offerId, 'wn-1');

  // Hold animation frames so .show is not applied yet.
  const w = makeWidgetDom({ holdFrames: true, opacity: '0', opacityRunning: true });
  CAP.pushMessage(w.messages, firstFlash, Date.now());
  w.ctx.render();
  assert.equal(w.panel.classList.contains('show'), false);
  assert.ok(w.queuedFrames() > 0);
  assert.deepEqual(w.sent, []);

  // Recording starts before the first visible frame arrives: drops card and clears queued show frame.
  h.setRecording(true);
  h.ctx.educationInterrupt();
  w.ctx.state.status = 'starting';
  CAP.dropMessages(w.messages, 'whatsnew');
  w.ctx.render();
  w.flushFrames();
  assert.deepEqual(w.sent, [], 'no whatsnew-shown or whatsnew-gone for an unseen card');
  assert.equal(h.getSettings().education.highlights['2.3.0'], 'pending', 'card stays pending');

  // Mid-fade interruption (opacity still settling) also sends no shown.
  w.ctx.state.status = 'idle';
  CAP.pushMessage(w.messages, { ...firstFlash, offerId: 'wn-mid' }, Date.now());
  w.ctx.render();
  w.flushFrames();
  assert.equal(w.panel.classList.contains('show'), true);
  assert.deepEqual(w.sent, [], 'mid-fade card does not send shown');
  w.setOpacity('0.3', true);
  w.ctx.whatsNewCardSync();
  assert.deepEqual(w.sent, []);
  w.ctx.state.status = 'starting';
  CAP.dropMessages(w.messages, 'whatsnew');
  w.ctx.render();
  w.flushFrames();
  assert.deepEqual(w.sent, []);

  // Normal idle case: offer again, apply .show, settle opacity, then confirm on the visible frame.
  h.setRecording(false);
  assert.equal(await h.ctx.considerWhatsNew(), '2.3.0');
  const secondFlash = h.flashes[1];
  assert.equal(secondFlash.offerId, 'wn-2');

  w.ctx.state.status = 'idle';
  w.setOpacity('0', true);
  CAP.pushMessage(w.messages, secondFlash, Date.now());
  w.ctx.render();
  w.flushFrames();
  assert.deepEqual(w.sent, [], 'still fading in');
  w.setOpacity('1', false);
  w.emitTransitionEnd('opacity');
  assert.deepEqual(w.sent, [], 'waits for confirmation frame after opacity settles');
  w.flushFrames();
  assert.deepEqual(JSON.parse(JSON.stringify(w.sent)), [{ type: 'whatsnew-shown', version: '2.3.0', offerId: 'wn-2' }]);
  w.ctx.whatsNewCardSync();
  w.flushFrames();
  assert.equal(w.sent.length, 1, 'sent only once');

  // Stale offerId receipt is ignored; matching receipt (even arriving after interruption) marks shown.
  h.emitShown('2.3.0', 'wn-1');
  assert.equal(h.getSettings().education.highlights['2.3.0'], 'pending', 'stale offerId ignored');
  h.setRecording(true);
  h.ctx.educationInterrupt();
  h.emitShown('2.3.0', 'wn-2');
  assert.equal(h.getSettings().education.highlights['2.3.0'], 'shown', 'matching late receipt still lands');
});

test('cold window Card -> Release notes waits for delayed state to scroll once, and cancels on navigation or start', async () => {
  const makeColdApp = ({ statePromise }) => {
    const byId = new Map();
    const scrolls = [];
    const frames = [];
    class Node {
      constructor(tag, id = '') {
        this.tagName = tag.toUpperCase();
        this._id = '';
        this._className = '';
        this.children = [];
        this.dataset = {};
        this.attrs = {};
        this.style = { setProperty() {}, removeProperty() {} };
        this.listeners = new Map();
        this.hidden = false;
        this.disabled = false;
        this.value = '';
        this.scrollTop = 0;
        this.offsetWidth = 100;
        this.parentElement = null;
        this._text = '';
        this.classList = {
          _set: new Set(),
          add: (...cs) => { cs.forEach((c) => { if (c) this.classList._set.add(c); }); this._className = [...this.classList._set].join(' '); },
          remove: (...cs) => { cs.forEach((c) => this.classList._set.delete(c)); this._className = [...this.classList._set].join(' '); },
          toggle: (c, force) => {
            const on = force === undefined ? !this.classList._set.has(c) : Boolean(force);
            if (on) this.classList._set.add(c); else this.classList._set.delete(c);
            this._className = [...this.classList._set].join(' ');
            return on;
          },
          contains: (c) => this.classList._set.has(c),
        };
        if (id) this.id = id;
      }
      get id() { return this._id; }
      set id(v) { this._id = String(v || ''); if (this._id) byId.set(this._id, this); }
      get parentNode() { return this.parentElement; }
      get className() { return this._className; }
      set className(v) { this._className = String(v || ''); this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean)); }
      get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
      set textContent(v) { this._text = String(v); this.children = []; }
      get firstChild() { return this.children[0] || null; }
      get lastChild() { return this.children.at(-1) || null; }
      get isConnected() { return Boolean(this.parentElement || this.id === 'content' || this.id === 'body'); }
      append(...nodes) {
        for (const n of nodes) {
          const node = typeof n === 'string' ? Object.assign(new Node('#text'), { _text: n }) : n;
          node.parentElement = this;
          this.children.push(node);
        }
      }
      prepend(...nodes) {
        const items = nodes.map((n) => (typeof n === 'string' ? Object.assign(new Node('#text'), { _text: n }) : n));
        for (const node of items) node.parentElement = this;
        this.children.unshift(...items);
      }
      replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
          this.parentElement = null;
        }
      }
      setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') byId.set(String(v), this); }
      getAttribute(k) { return this.attrs[k] ?? null; }
      removeAttribute(k) { delete this.attrs[k]; }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      async click() {
        for (const fn of this.listeners.get('click') || []) await fn({ target: this, stopPropagation() {}, preventDefault() {} });
      }
      focus() {}
      select() {}
      scrollIntoView(opts) { scrolls.push({ id: this.id, opts }); }
      getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 }; }
      getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()]; }
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel === '[hidden]' && cur.hidden) return cur;
          if (sel.startsWith('#') && cur.id === sel.slice(1)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (sel.startsWith('#') ? c.id === sel.slice(1) : sel.startsWith('.') ? c.classList.contains(sel.slice(1)) : c.tagName === sel.toUpperCase()) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
      contains(node) { return node === this || this.children.some((c) => c.contains && c.contains(node)); }
    }
    const body = new Node('body', 'body');
    const sidebar = new Node('aside');
    sidebar.classList.add('sidebar');
    body.append(sidebar);
    for (const id of [
      'update-download', 'download-label', 'download-percent', 'download-fill', 'update-ready', 'update-version', 'update-restart', 'update-announcement',
      'nav-glide', 'nav-calls', 'nav-connect', 'get-started', 'tip-card', 'credit', 'credit-amount',
      'add-credit', 'nav-help', 'help-foot', 'help-menu', 'help-replay', 'help-whats-new', 'help-notes',
      'wn-dot', 'call-count', 'settings', 'avatar', 'account-label', 'back', 'view-title',
      'theme-toggle', 'search-label', 'call-search', 'search-shortcut', 'rec-pill', 'rec-label', 'rec-clock',
      'stop', 'record', 'content', 'notice', 'quote', 'edu-spot', 'edu-coach',
    ]) {
      const tag = ['nav-calls', 'nav-connect', 'nav-help', 'help-replay', 'help-whats-new', 'help-notes', 'settings', 'add-credit', 'back', 'stop', 'record', 'theme-toggle', 'update-download', 'update-restart'].includes(id) ? 'button' : 'div';
      const n = new Node(tag, id);
      if (['theme-toggle', 'update-download', 'update-ready', 'get-started', 'help-menu', 'wn-dot', 'tip-card', 'credit', 'back', 'rec-pill', 'notice', 'quote', 'edu-spot', 'edu-coach'].includes(id)) n.hidden = true;
      if (['nav-help', 'nav-glide', 'get-started'].includes(id)) sidebar.append(n);
      else if (['help-replay', 'help-whats-new', 'help-notes'].includes(id)) byId.get('help-menu').append(n);
      else body.append(n);
    }
    let appListener = null;
    const doc = {
      documentElement: new Node('html'),
      body,
      activeElement: null,
      hidden: false,
      fonts: { ready: Promise.resolve() },
      getElementById: (id) => byId.get(id) || null,
      createElement: (t) => new Node(t),
      createElementNS: (_ns, t) => new Node(t),
      createTextNode: (t) => Object.assign(new Node('#text'), { _text: String(t) }),
      querySelector: (sel) => (sel === '.sidebar' ? sidebar : body.querySelector(sel)),
      querySelectorAll: (sel) => body.querySelectorAll(sel),
      addEventListener() {},
    };
    const win = {
      document: doc,
      navigator: { platform: 'MacIntel' },
      innerWidth: 1200,
      innerHeight: 760,
      matchMedia: () => ({ matches: true }),
      requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
      requestIdleCallback: () => 1,
      addEventListener() {},
      getComputedStyle: () => ({ borderTopLeftRadius: '8px' }),
      CallFormat: require('../ui/call-format'),
      CallmdDeleteWords: require('../ui/delete-words'),
      CallmdInvitees: require('../lib/invitees'),
      CallmdCalendar: { upcoming: () => [], relative: () => '', range: () => '', people: () => '', tile: () => null, joinable: () => false, clock: { format: () => '' } },
      CallPage: { summary: require('../ui/call-summary'), transcript: require('../ui/call-transcript'), coach: require('../ui/call-coach'), rail: require('../ui/call-rail') },
      callmd: {
        platform: 'darwin',
        send() {},
        on: (ch, fn) => { if (ch === 'app') appListener = fn; },
        invoke: async (_ch, msg) => (msg.type === 'state' ? statePromise() : { ok: true }),
      },
    };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'recorder', 'ui', 'app.js'), 'utf8'), {
      window: win, innerWidth: 1200, innerHeight: 760, addEventListener() {},
      MutationObserver: class { observe() {} disconnect() {} }, getComputedStyle: win.getComputedStyle,
      setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
      ResizeObserver: class { observe() {} },
      URL, Date, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp, Error, Promise, console,
    });
    return {
      byId, scrolls,
      emit: (m) => appListener(m),
      flushFrames: () => { while (frames.length) frames.shift()(); },
    };
  };

  const fullState = {
    calls: [], routes: [], recording: { active: false, status: 'idle' },
    account: { email: 'alex@company.com', signedIn: true }, platform: 'darwin', education: null,
    whatsNew: { version: '2.3.0', dot: false, items: ITEMS, notes: ['Line one.'], changelog: [{ kind: 'bullet', sub: false, text: 'Release bullet.', runs: [{ text: 'Release bullet.', bold: false }] }] },
  };

  // Case A: delayed state arrives after the first frame -> scrolls once to #release-notes.
  let resolveA = null;
  const a = makeColdApp({ statePromise: () => new Promise((r) => { resolveA = r; }) });
  a.emit({ type: 'open', view: 'whats-new', notes: true });
  a.flushFrames();
  assert.equal(a.scrolls.length, 0, 'section does not exist before state arrives');
  resolveA(fullState);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  a.flushFrames();
  assert.equal(a.scrolls.length, 1, 'scrolls once when state renders #release-notes');
  assert.equal(a.scrolls[0].id, 'release-notes');
  a.emit({ type: 'state', state: fullState });
  a.flushFrames();
  assert.equal(a.scrolls.length, 1, 'never scrolls twice');

  // Case B: user navigates away before state arrives -> cancels pending scroll.
  let resolveB = null;
  const b = makeColdApp({ statePromise: () => new Promise((r) => { resolveB = r; }) });
  b.emit({ type: 'open', view: 'whats-new', notes: true });
  b.flushFrames();
  await b.byId.get('nav-connect').click();
  resolveB(fullState);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  b.flushFrames();
  assert.equal(b.scrolls.length, 0, 'navigation cancels pending scroll');

  // Case C: accepted recording start arrives before state resolves -> cancels pending scroll.
  let resolveC = null;
  const c = makeColdApp({ statePromise: () => new Promise((r) => { resolveC = r; }) });
  c.emit({ type: 'open', view: 'whats-new', notes: true });
  c.flushFrames();
  c.emit({ type: 'education-interrupt' });
  resolveC(fullState);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  c.flushFrames();
  assert.equal(c.scrolls.length, 0, 'accepted start cancels pending scroll');
});

test('queued card morphing behind an alert sends no shown when recording starts at +2 frames; normal settled content sends once', async () => {
  const h = mainCardHarness();
  const w = makeWidgetDom({ holdFrames: true, opacity: '1', opacityRunning: false });

  // Alert is currently visible with panel opacity at 1.
  CAP.pushMessage(w.messages, { kind: 'alert', tag: 'Live agent', text: 'Connection lost' }, Date.now());
  w.ctx.render();
  w.flushFrames();
  assert.equal(w.panel.classList.contains('show'), true);

  // Queue What's new behind the alert.
  assert.equal(await h.ctx.considerWhatsNew(), '2.3.0');
  const firstFlash = h.flashes[0];
  CAP.pushMessage(w.messages, firstFlash, Date.now());
  w.ctx.render();
  assert.equal(w.ctx.flash.kind, 'alert');
  assert.deepEqual(w.sent, []);

  // Dismiss the alert: panel stays at opacity 1 while morphing and msg/list fade in from 0.
  CAP.dismissMessage(w.messages);
  w.setContentState({ panelOpacity: '1', panelRunning: false, msgOpacity: '0', msgRunning: true, listOpacity: '0', listAnimating: true, morphing: true });
  w.ctx.render();
  w.flushFrames();
  w.flushFrames();
  assert.deepEqual(w.sent, [], 'no shown while morphing with invisible message/list');

  // Recording starts 2 frames later: card drops, zero receipts sent, offer remains pending.
  h.setRecording(true);
  h.ctx.educationInterrupt();
  w.ctx.state.status = 'starting';
  CAP.dropMessages(w.messages, 'whatsnew');
  w.setContentState({ morphing: false });
  w.ctx.render();
  w.flushFrames();
  assert.deepEqual(w.sent, [], 'no whatsnew-shown or whatsnew-gone for an unseen morphed card');
  assert.equal(h.getSettings().education.highlights['2.3.0'], 'pending');

  // Normal case: alert dismissed, card morphs, waits until morph ends AND msg/list settle at opacity 1.
  h.setRecording(false);
  w.ctx.state.status = 'idle';
  CAP.pushMessage(w.messages, { kind: 'alert', tag: 'Live agent', text: 'Connection lost' }, Date.now());
  w.ctx.render();
  w.flushFrames();
  assert.equal(await h.ctx.considerWhatsNew(), '2.3.0');
  const secondFlash = h.flashes[1];
  CAP.pushMessage(w.messages, secondFlash, Date.now());
  CAP.dismissMessage(w.messages);
  w.setContentState({ panelOpacity: '1', panelRunning: false, msgOpacity: '0', msgRunning: true, listOpacity: '0', listAnimating: true, morphing: true });
  w.ctx.render();
  w.flushFrames();
  assert.deepEqual(w.sent, [], 'still morphing');

  // Morph flag clears but list is still animating words-in: must still wait.
  w.setContentState({ morphing: false, msgOpacity: '1', msgRunning: false, listOpacity: '0.4', listAnimating: true });
  w.emitTransitionEnd('opacity');
  w.flushFrames();
  assert.deepEqual(w.sent, [], 'waits for list content opacity to settle');

  // List settles at opacity 1: schedules confirmation frame, then sends once.
  w.setContentState({ listOpacity: '1', listAnimating: false });
  w.emitTransitionEnd('opacity');
  assert.deepEqual(w.sent, [], 'waits for next-frame confirmation');
  w.flushFrames();
  assert.deepEqual(JSON.parse(JSON.stringify(w.sent)), [{ type: 'whatsnew-shown', version: '2.3.0', offerId: secondFlash.offerId }]);
  h.emitShown('2.3.0', secondFlash.offerId);
  assert.equal(h.getSettings().education.highlights['2.3.0'], 'shown');
});

test('More held open 30 s with wn-1 queued behind alert replaces with wn-2 on close, accepts receipt, and never repeats after recording', async () => {
  let now = 1_000_000;
  const h = mainCardHarness({ now: () => now });
  const w = makeWidgetDom({ holdFrames: true, opacity: '1', opacityRunning: false });

  // Alert shows, then wn-1 is offered and queued behind it.
  CAP.pushMessage(w.messages, { kind: 'alert', tag: 'Live agent', text: 'Connection lost' }, now);
  w.ctx.render(now);
  assert.equal(await h.ctx.considerWhatsNew(), '2.3.0');
  const firstFlash = h.flashes[0];
  assert.equal(firstFlash.offerId, 'wn-1');
  CAP.pushMessage(w.messages, firstFlash, now);
  w.ctx.render(now);
  assert.equal(w.messages.waiting.length, 1);
  assert.equal(w.messages.waiting[0].offerId, 'wn-1');

  // Hold More open for 30 s (past barWhatsNewOn's 25 s window).
  h.ctx.listOpen = true;
  w.ctx.moreOpen = true;
  now += 30_000;
  w.ctx.render(now, { held: true });

  // Close More and wait 800 ms: main offers wn-2; queue replaces wn-1 in place.
  h.ctx.listOpen = false;
  w.ctx.moreOpen = false;
  now += 800;
  assert.equal(await h.ctx.considerWhatsNew(), '2.3.0');
  const secondFlash = h.flashes[1];
  assert.equal(secondFlash.offerId, 'wn-2');
  CAP.pushMessage(w.messages, secondFlash, now);
  assert.equal(w.messages.waiting.length, 1, 'single queued card');
  assert.equal(w.messages.waiting[0].offerId, 'wn-2', 'stale wn-1 replaced by wn-2');

  // Dismiss the alert: wn-2 displays visibly, sends wn-2 shown once, and main accepts it.
  CAP.dismissMessage(w.messages);
  w.setContentState({ panelOpacity: '1', msgOpacity: '1', listOpacity: '1', morphing: false, panelRunning: false, msgRunning: false, listAnimating: false });
  w.ctx.render(now);
  w.flushFrames();
  assert.deepEqual(JSON.parse(JSON.stringify(w.sent)), [{ type: 'whatsnew-shown', version: '2.3.0', offerId: 'wn-2' }]);
  h.emitShown('2.3.0', 'wn-2');
  assert.equal(h.getSettings().education.highlights['2.3.0'], 'shown', 'receipt accepted');

  // Recording starts and returns to idle: card never repeats.
  h.setRecording(true);
  h.ctx.educationInterrupt();
  h.setRecording(false);
  assert.equal(await h.ctx.considerWhatsNew(), null, 'no repeat after recording');
  assert.equal(h.flashes.length, 2);
});
