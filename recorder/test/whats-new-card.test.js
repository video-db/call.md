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

test('main.js wires What’s new bar card rules, interruption and single-show receipt', () => {
  const main = fs.readFileSync(path.join(ROOT, 'recorder', 'main.js'), 'utf8');
  assert.match(main, /function educationInterrupt\(\) \{\s*whatsNewGone\(\);/);
  assert.match(main, /case 'whatsnew-shown':[\s\S]*educationMark\('card', barWhatsNew\.version\)/);
  assert.match(main, /case 'whatsnew-gone':/);
  assert.match(main, /case 'whatsnew-action':/);
  assert.match(main, /function tipsOff\(\) \{[\s\S]*whatsNewGone\(\);/);
  assert.match(main, /showing: barTipOn\(\) \|\| barWhatsNewOn\(\)/);
  assert.match(main, /counting = true;\s*educationInterrupt\(\);/);
  assert.match(main, /if \(prev === 'idle' && status !== 'idle'\) \{\s*stopAgentRuns\('recording'\);\s*educationInterrupt\(\);/);
  assert.match(main, /if \(msg\.kind === 'saved'\) lastSavedCardUntil = Date\.now\(\) \+ 9000;/);
  assert.ok(main.indexOf("case 'whatsnew-shown':") < main.indexOf("case 'tip-action':"), 'keep sidepanel.test.js slice untouched');
});

test('app.js handles open messages carrying See it pulse and missing-target note', async () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'recorder', 'ui', 'app.js'), 'utf8');
  assert.match(appSrc, /pendingPulse: ''/);
  assert.match(appSrc, /if \(S\.pendingPulse && !\(S\.state\.recording && S\.state\.recording\.active\)\)/);
  assert.match(appSrc, /const note = typeof message\.note === 'string' \? text\(message\.note\) : ''/);
  assert.match(appSrc, /showCalls\(message\.search === true, \{ keepNote: Boolean\(note\) \}\)/);
});
