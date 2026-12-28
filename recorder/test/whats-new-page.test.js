'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../lib/education');
const WN = require('../lib/whats-new-page');
const SampleCall = require('../lib/sample-call');
const A = require('../lib/analytics');

const ROOT = path.resolve(__dirname, '..', '..');
const sampleContent = {
  version: '2.3.0',
  items: [
    { id: 'chat', title: 'Chat with the meeting', body: 'Ask Codex or Claude Code on any call page.', target: 'settings.ai.chat' },
    { id: 'capture', title: 'Pause just your screen', body: 'Audio keeps recording.', target: 'settings.recording.capture' },
    { id: 'search', title: 'Search across Settings', body: 'Filter all eight sections.', target: 'settings.search' },
  ],
  notes: ['Faster startup after sleep.'],
};

test('app.html places Help & what’s new below Get started, tip and credit, directly above Account', () => {
  const html = fs.readFileSync(path.join(ROOT, 'recorder', 'ui', 'app.html'), 'utf8');
  const gsIdx = html.indexOf('id="get-started"');
  const tipIdx = html.indexOf('id="tip-card"');
  const creditIdx = html.indexOf('id="credit"');
  const helpIdx = html.indexOf('id="help-foot"');
  const accountIdx = html.indexOf('class="account"');
  assert.ok(gsIdx > 0 && tipIdx > gsIdx && creditIdx > tipIdx, 'Get started sits above tip and credit');
  assert.ok(helpIdx > creditIdx && accountIdx > helpIdx, 'Help & what’s new sits directly above account');
  assert.match(html, /id="nav-help"[\s\S]*data-icon="sparkle"[\s\S]*Help &amp; what’s new[\s\S]*id="wn-dot"/);
  assert.match(html, /id="help-replay"[^>]*>Replay guide</);
  assert.match(html, /id="help-whats-new"[^>]*>What’s new</);
  assert.match(html, /id="help-notes"[^>]*>Release notes</);
  assert.ok(A.EVENTS.callmd_page_viewed.page_name.values.includes('whats-new'), 'analytics allows whats-new page');
});

test('sidebar dot follows Education.pageDot and opening What’s new marks page seen', () => {
  const pending = E.atLaunch({}, { version: '2.3.0', fresh: false, prior: '2.2.0', setUp: true });
  const mac = { platform: 'darwin', signedIn: true };
  assert.equal(E.pageDot(pending, '2.3.0', sampleContent, mac), true);
  assert.equal(E.highlightsFor(sampleContent, mac).length, 3);

  const afterPage = E.mark(pending, 'page', '2.3.0');
  assert.equal(afterPage.seenPage, '2.3.0');
  assert.equal(afterPage.highlights['2.3.0'], 'shown');
  assert.equal(E.pageDot(afterPage, '2.3.0', sampleContent, mac), false);
  assert.equal(E.showCard(afterPage, '2.3.0', sampleContent, { ...mac, on: true }), false);

  const fresh = E.atLaunch({}, { version: '2.3.0', fresh: true });
  assert.equal(E.pageDot(fresh, '2.3.0', sampleContent, mac), false);
});

test('empty release has no dot and quiet content shape', () => {
  const quiet = { version: '2.3.1', items: [], notes: ['Stability fixes.'] };
  const pending = E.atLaunch({}, { version: '2.3.1', fresh: false, prior: '2.3.0', setUp: true });
  assert.equal(E.pageDot(pending, '2.3.1', quiet, { platform: 'darwin', signedIn: true }), false);
  assert.deepEqual(E.highlightsFor(quiet, { platform: 'darwin', signedIn: true }), []);
});

test('See it resolves available targets without changing settings and reuses SampleCall.SAMPLE_ID', () => {
  assert.equal(WN.SAMPLE_CALL_ID, SampleCall.SAMPLE_ID);
  assert.deepEqual(WN.resolveSeeIt('settings.general.openCalls', { platform: 'darwin', signedIn: true }), {
    ok: true, reason: null, surface: 'window', view: 'settings', section: 'general', id: null, pulse: '#open-calls-row', note: null,
  });
  assert.deepEqual(WN.resolveSeeIt('settings.search', { platform: 'linux', signedIn: false }), {
    ok: true, reason: null, surface: 'window', view: 'settings', section: 'general', id: null, pulse: '#settings-search', note: null,
  });
  assert.deepEqual(WN.resolveSeeIt('calls.comingUp', { platform: 'win32', signedIn: true }), {
    ok: true, reason: null, surface: 'window', view: 'calls', section: null, id: null, pulse: '.cu', note: null,
  });
  assert.deepEqual(WN.resolveSeeIt('bar.record', { platform: 'linux', signedIn: true }), {
    ok: true, reason: null, surface: 'bar', view: 'calls', section: null, id: null, pulse: '#record', note: null,
  });
  assert.deepEqual(WN.resolveSeeIt('call.transcript', { platform: 'linux', signedIn: false, calls: [] }), {
    ok: true, reason: null, surface: 'window', view: 'call', section: null, id: SampleCall.SAMPLE_ID, pulse: '#tab-Transcript', note: null,
  });
  assert.deepEqual(WN.resolveSeeIt('call.transcript', { platform: 'darwin', signedIn: true, calls: [{ id: 'c-real-1' }] }), {
    ok: true, reason: null, surface: 'window', view: 'call', section: null, id: 'c-real-1', pulse: '#tab-Transcript', note: null,
  });
});

test('See it signed out opens nearest page with no pulse and explains why', () => {
  assert.deepEqual(WN.resolveSeeIt('settings.ai.chat', { platform: 'darwin', signedIn: false }), {
    ok: false, reason: 'signedIn', surface: 'window', view: 'settings', section: 'ai', id: null, pulse: null, note: 'Sign in to see this',
  });
  assert.deepEqual(WN.resolveSeeIt('calls.credit', { platform: 'win32', signedIn: false }), {
    ok: false, reason: 'signedIn', surface: 'window', view: 'calls', section: null, id: null, pulse: null, note: 'Sign in to see this',
  });
});

test('See it on another platform opens nearest page with no pulse and names the platform', () => {
  assert.deepEqual(WN.resolveSeeIt('settings.recording.capture', { platform: 'linux', signedIn: true }), {
    ok: false, reason: 'platform', surface: 'window', view: 'settings', section: 'recording', id: null, pulse: null, note: 'Not on Linux yet',
  });
  assert.equal(WN.missingTargetNote('platform', 'win32'), 'Not on Windows yet');
  assert.equal(WN.missingTargetNote('platform', 'darwin'), 'Not on macOS yet');
  assert.equal(WN.missingTargetNote('signedIn', 'linux'), 'Sign in to see this');
  assert.deepEqual(WN.resolveSeeIt('nonexistent.target', { platform: 'darwin', signedIn: true }), {
    ok: false, reason: 'unknown', surface: null, view: 'calls', section: null, id: null, pulse: null, note: null,
  });
});

test('parseChangelogSection renders plain headings and bullets with no raw markdown or links', () => {
  const md = [
    '# Changelog',
    '',
    '## 2.3.0',
    '',
    '### Highlights',
    '- **Bold lead.** See [the docs](https://example.com/docs(1) "Docs") and `call-md` for details.',
    '  Wrapped continuation line.',
    '  1. First **step** with [ref][r1].',
    '  - Nested item with *emphasis* and _other_.',
    '- Check <https://example.com/plain>.',
    '',
    '[r1]: https://example.com/ref',
    '',
    '## 2.2.0',
    '- Older release bullet.',
  ].join('\n');

  const blocks = WN.parseChangelogSection(md, '2.3.0');
  assert.equal(blocks.length, 5);
  assert.deepEqual(blocks[0], { kind: 'heading', text: 'Highlights', runs: [{ text: 'Highlights', bold: false }] });
  assert.equal(blocks[1].kind, 'bullet');
  assert.equal(blocks[1].sub, false);
  assert.equal(blocks[1].text, 'Bold lead. See the docs and call-md for details. Wrapped continuation line.');
  assert.deepEqual(blocks[1].runs, [
    { text: 'Bold lead.', bold: true },
    { text: ' See the docs and call-md for details. Wrapped continuation line.', bold: false },
  ]);
  assert.equal(blocks[2].sub, true);
  assert.equal(blocks[2].text, 'First step with ref.');
  assert.equal(blocks[3].sub, true);
  assert.equal(blocks[3].text, 'Nested item with emphasis and other.');
  assert.equal(blocks[4].text, 'Check https://example.com/plain.');
  for (const b of blocks) {
    assert.doesNotMatch(b.text, /\*\*|`|\[.*\]\(|\<https:/);
  }
  assert.deepEqual(WN.parseChangelogSection(md, '9.9.9'), []);

  // Verify the real bundled CHANGELOG.md parses cleanly with zero raw markdown markers.
  const realMd = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  for (const v of ['2.1.1', '2.1.0']) {
    const parsed = WN.parseChangelogSection(realMd, v);
    assert.ok(parsed.length > 0, `expected bullets for ${v}`);
    for (const b of parsed) {
      assert.doesNotMatch(b.text, /\*\*|\]\(http|`/, `${v}: ${b.text}`);
    }
  }
});

// Minimal DOM harness to exercise real app.js What's new rendering, menu, Replay guide, dot, empty state, and See it flows.
function makeDom() {
  const byId = new Map();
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
      this.classList = {
        _set: new Set(),
        add: (...cs) => { cs.forEach((c) => { if (c) this.classList._set.add(c); }); this._className = [...this.classList._set].join(' '); },
        remove: (...cs) => { cs.forEach((c) => { this.classList._set.delete(c); }); this._className = [...this.classList._set].join(' '); },
        toggle: (c, force) => {
          const on = force === undefined ? !this.classList._set.has(c) : Boolean(force);
          if (on) this.classList._set.add(c); else this.classList._set.delete(c);
          this._className = [...this.classList._set].join(' ');
          return on;
        },
        contains: (c) => this.classList._set.has(c),
      };
      this._text = '';
      if (id) this.id = id;
    }
    get id() { return this._id; }
    set id(v) { this._id = String(v || ''); if (this._id) byId.set(this._id, this); }
    get parentNode() { return this.parentElement; }
    get className() { return this._className; }
    set className(v) { this._className = String(v || ''); this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean)); }
    get textContent() {
      if (this.children.length) return this.children.map((c) => c.textContent).join('');
      return this._text;
    }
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
    replaceChildren(...nodes) {
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      }
    }
    replaceWith(...nodes) {
      if (!this.parentElement) return;
      const items = nodes.map((n) => (typeof n === 'string' ? Object.assign(new Node('#text'), { _text: n }) : n));
      const idx = this.parentElement.children.indexOf(this);
      if (idx === -1) return;
      for (const node of items) node.parentElement = this.parentElement;
      this.parentElement.children.splice(idx, 1, ...items);
      this.parentElement = null;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') byId.set(String(v), this); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    async dispatch(type, ev = {}) {
      const event = { target: this, stopPropagation() {}, preventDefault() {}, ...ev };
      for (const fn of this.listeners.get(type) || []) await fn(event);
    }
    async click() {
      await this.dispatch('click');
    }
    focus() {}
    select() {}
    scrollIntoView() {}
    getBoundingClientRect() { return { left: 12, top: 24, right: 112, bottom: 54, width: 100, height: 30 }; }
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
          if (matches(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains && c.contains(node));
    }
  }
  const matches = (node, sel) => {
    if (sel.startsWith('#')) return node.id === sel.slice(1);
    if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
    if (sel === 'button:not(:disabled)') return node.tagName === 'BUTTON' && !node.disabled;
    if (sel === 'a') return node.tagName === 'A';
    return node.tagName === sel.toUpperCase();
  };
  const body = new Node('body', 'body');
  const rootEl = new Node('html');
  const ids = [
    'update-download', 'download-label', 'download-percent', 'download-fill', 'update-ready', 'update-version', 'update-restart', 'update-announcement',
    'nav-glide', 'nav-calls', 'nav-connect', 'get-started', 'tip-card', 'credit', 'credit-amount',
    'add-credit', 'nav-help', 'help-foot', 'help-menu', 'help-replay', 'help-whats-new', 'help-notes',
    'wn-dot', 'call-count', 'settings', 'avatar', 'account-label', 'back', 'view-title',
    'theme-toggle', 'search-label', 'call-search', 'search-shortcut', 'rec-pill', 'rec-label', 'rec-clock',
    'stop', 'record', 'content', 'notice', 'quote', 'edu-spot', 'edu-coach',
  ];
  const sidebar = new Node('aside');
  sidebar.classList.add('sidebar');
  body.append(sidebar);
  for (const id of ids) {
    const tag = ['nav-calls', 'nav-connect', 'nav-help', 'help-replay', 'help-whats-new', 'help-notes', 'settings', 'add-credit', 'back', 'stop', 'record', 'theme-toggle', 'update-download', 'update-restart'].includes(id) ? 'button' : 'div';
    const n = new Node(tag, id);
    if (['theme-toggle', 'update-download', 'update-ready', 'get-started', 'help-menu', 'wn-dot', 'tip-card', 'credit', 'back', 'rec-pill', 'notice', 'quote', 'edu-spot', 'edu-coach'].includes(id)) n.hidden = true;
    if (['nav-help', 'nav-glide', 'get-started'].includes(id)) sidebar.append(n);
    else if (['help-replay', 'help-whats-new', 'help-notes'].includes(id)) byId.get('help-menu').append(n);
    else body.append(n);
  }
  const docListeners = new Map();
  const doc = {
    documentElement: rootEl,
    body,
    activeElement: null,
    hidden: false,
    fonts: { ready: Promise.resolve() },
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new Node(tag),
    createElementNS: (_ns, tag) => new Node(tag),
    createTextNode: (t) => Object.assign(new Node('#text'), { _text: String(t) }),
    querySelector: (sel) => (sel === '.sidebar' ? sidebar : body.querySelector(sel)),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    _emit: async (type, ev = {}) => {
      for (const fn of docListeners.get(type) || []) await fn({ stopPropagation() {}, preventDefault() {}, ...ev });
    },
  };
  return { doc, byId, Node };
}

function mountApp(initialState, seeItHandler = () => ({ ok: false })) {
  const { doc, byId } = makeDom();
  const invoked = [];
  const sent = [];
  let appListener = null;
  let currentState = structuredClone(initialState);
  const win = {
    document: doc,
    navigator: { platform: 'MacIntel' },
    innerWidth: 1200,
    innerHeight: 760,
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    requestIdleCallback: () => 1,
    addEventListener: () => {},
    getComputedStyle: () => ({ borderTopLeftRadius: '8px' }),
    CallFormat: require('../ui/call-format'),
    CallmdDeleteWords: require('../ui/delete-words'),
    CallmdInvitees: require('../lib/invitees'),
    CallmdCalendar: { upcoming: () => [], relative: () => '', range: () => '', people: () => '', tile: () => null, joinable: () => false, clock: { format: () => '' } },
    CallPage: {
      summary: require('../ui/call-summary'),
      transcript: require('../ui/call-transcript'),
      coach: require('../ui/call-coach'),
      rail: require('../ui/call-rail'),
    },
    callmd: {
      platform: 'darwin',
      send: (ch, msg) => sent.push([ch, msg]),
      on: (ch, fn) => { if (ch === 'app') appListener = fn; },
      invoke: async (ch, msg) => {
        invoked.push([ch, msg]);
        if (msg.type === 'state') return currentState;
        if (msg.type === 'education-replay') {
          currentState = {
            ...currentState,
            education: {
              steps: E.STEPS.map((st) => ({ id: st.id, title: st.title, done: false })),
              pointer: null,
              sample: SampleCall.SAMPLE_ID,
            },
          };
          return { ok: true, next: null };
        }
        if (msg.type === 'education-page') {
          currentState = { ...currentState, whatsNew: { ...currentState.whatsNew, dot: false } };
          return { ok: true, next: null };
        }
        if (msg.type === 'education-see-it') return seeItHandler(msg.target);
        if (msg.type === 'call') return SampleCall.sampleDetail();
        return { ok: true };
      },
    },
  };
  const src = fs.readFileSync(path.join(ROOT, 'recorder', 'ui', 'app.js'), 'utf8');
  vm.runInNewContext(src, {
    window: win,
    innerWidth: 1200,
    innerHeight: 760,
    addEventListener: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: win.getComputedStyle,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    ResizeObserver: class { observe() {} },
    URL,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    Error,
    Promise,
    console,
  });
  return { doc, byId, invoked, sent, emit: (m) => { if (m && m.type === 'state' && m.state) currentState = structuredClone(m.state); appListener(m); }, getState: () => currentState };
}

test('app.js Help menu, Replay guide, dot clearing, empty page, shared #edu-spot pulse and missing note work end-to-end', async () => {
  const baseState = {
    calls: [],
    routes: [],
    recording: {},
    account: { email: 'alex@company.com', signedIn: true },
    platform: 'darwin',
    education: null,
    whatsNew: {
      version: '2.3.0',
      dot: true,
      items: sampleContent.items,
      notes: sampleContent.notes,
      changelog: WN.parseChangelogSection('## 2.3.0\n- **Link stripped.** See [Call.md](https://example.com).\n', '2.3.0'),
    },
  };

  let seeItReply = { ok: false, reason: 'signedIn', view: 'calls', section: null, id: null, pulse: null, note: 'Sign in to see this' };
  const app = mountApp(baseState, () => seeItReply);
  await new Promise((r) => setImmediate(r));
  assert.equal(app.byId.get('wn-dot').hidden, false, 'dot visible while unread');
  assert.equal(app.byId.get('get-started').hidden, true, 'checklist hidden until replayed');

  // Menu opens and Replay guide dispatches education-replay and reveals #get-started.
  await app.byId.get('nav-help').click();
  assert.equal(app.byId.get('help-menu').hidden, false);
  await app.byId.get('help-replay').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.byId.get('help-menu').hidden, true);
  assert.ok(app.invoked.some(([, m]) => m.type === 'education-replay'));
  assert.equal(app.byId.get('get-started').hidden, false, 'checklist reopens after replay');

  // What's new clears dot, renders highlights, the notes, the release notes, and zero <a> elements.
  await app.byId.get('nav-help').click();
  await app.byId.get('help-whats-new').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.byId.get('wn-dot').hidden, true, 'dot cleared when page opens');
  assert.ok(app.invoked.some(([, m]) => m.type === 'education-page'));
  assert.equal(app.byId.get('back').hidden, false, 'back arrow shown on What’s new');
  assert.equal(app.byId.get('wn-heading').textContent, 'What’s new in 2.3.0');
  assert.equal(app.byId.get('content').querySelectorAll('a').length, 0, 'no underlined link tags');
  assert.match(app.byId.get('content').textContent, /Also in 2\.3\.0.*Faster startup after sleep\..*Release notes/s);
  assert.doesNotMatch(app.byId.get('content').textContent, /All changes in/, 'the notes are only a few of the changes');
  assert.match(app.byId.get('content').textContent, /Link stripped\. See Call\.md\./);

  // Missing target on Calls shows one-line note with #edu-spot hidden.
  const seeBtn = app.byId.get('wn-items').querySelectorAll('.wn-see-it')[0];
  await seeBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.byId.get('see-it-note').textContent, 'Sign in to see this');
  assert.equal(app.byId.get('edu-spot').hidden, true);
  assert.equal(app.byId.get('edu-spot').classList.contains('pulse'), false);

  // See it ok on call.transcript opens Get started's SampleCall and pulses #edu-spot.
  seeItReply = { ok: true, reason: null, surface: 'window', view: 'call', section: null, id: SampleCall.SAMPLE_ID, pulse: '#tab-Transcript', note: null };
  app.emit({ type: 'open', view: 'whats-new' });
  await new Promise((r) => setImmediate(r));
  const seeTranscriptBtn = app.byId.get('wn-items').querySelectorAll('.wn-see-it')[0];
  await seeTranscriptBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.byId.get('edu-spot').hidden, false, 'shared spotlight visible');
  assert.equal(app.byId.get('edu-spot').classList.contains('pulse'), true, 'spotlight pulses once for See it');
  assert.ok(app.byId.get('call-meta').querySelector('.sample-badge'), 'reuses Get started .sample-badge');
  assert.equal(app.invoked.some(([, m]) => m.type === 'save'), false, 'never saves a setting');

  // Empty release shows "Nothing new to show in 2.3.1" and hides dot.
  app.emit({
    type: 'state',
    state: { ...baseState, education: null, whatsNew: { version: '2.3.1', dot: false, items: [], notes: [], changelog: [{ kind: 'bullet', sub: false, text: 'Minor fixes.', runs: [{ text: 'Minor fixes.', bold: false }] }] } },
  });
  app.emit({ type: 'open', view: 'whats-new', notes: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(app.byId.get('wn-dot').hidden, true);
  assert.equal(app.byId.get('wn-heading').textContent, 'Nothing new to show in 2.3.1');
  assert.equal(app.byId.get('content').querySelector('#wn-items'), null);
  assert.match(app.byId.get('content').textContent, /All changes in 2\.3\.1/);
});

test('main.js keeps What’s new next to education in windowState without touching appState', () => {
  const main = fs.readFileSync(path.join(ROOT, 'recorder', 'main.js'), 'utf8');
  const appStateBody = main.match(/async function appState\([\s\S]*?\n\}/)[0];
  assert.doesNotMatch(appStateBody, /whatsNew|education/, 'appState must remain clean for regex-extracted tests');
  assert.match(main, /const windowState = async \(\) => \{[\s\S]*education: educationView\(\), whatsNew: whatsNewView\(/);
  assert.match(main, /case 'education-replay': return educationMark\('replay'\);/);
  assert.match(main, /case 'education-page': \{\s*if \(educationContext\(\)\.recording\) return \{ ok: false, reason: 'recording' \};\s*const out = educationMark\('page', PLUGIN\.version \|\| pkg\.version\);\s*educationSeeItActive = true;\s*return out;\s*\}/);
  assert.match(main, /case 'education-see-it': return typeof msg\.target === 'string' \? educationSeeIt\(msg\.target\) : \{ ok: false, reason: 'unknown' \};/);
});

test('main.js See it refuses during recording, aborts async lookup on recordingStarted, and rejects non-string targets', async () => {
  const main = fs.readFileSync(path.join(ROOT, 'recorder', 'main.js'), 'utf8');
  const extract = (name) => {
    const m = main.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
    assert.ok(m, `missing ${name}`);
    return m[0];
  };
  let recording = true;
  let callsRead = 0;
  let resolveCalls = null;
  const opened = [];
  const posted = [];
  const windowPosts = [];
  let refreshes = 0;
  const ctx = vm.createContext({
    Education: E,
    WhatsNewPage: WN,
    DATA: '/synthetic',
    recorder: { get status() { return recording ? 'recording' : 'idle'; }, m: null, pages: null, startPromise: null },
    counting: false,
    auth: { status: () => ({ signedIn: true }) },
    process: { platform: 'darwin' },
    getSettings: () => ({ show_tips: true, setup: { done: true }, education: { firstRun: 'offered', steps: {} } }),
    dndActive: () => false,
    setupShowing: () => false,
    trySettings: () => true,
    appData: {
      listCalls: () => {
        callsRead++;
        return new Promise((r) => { resolveCalls = r; });
      },
    },
    openSettings: (arg) => opened.push(arg),
    appWindow: { post: (m) => windowPosts.push(m), settingsPost: (m) => posted.push(m), refresh: () => { refreshes++; } },
    log: () => {},
    setImmediate,
    educationPointer: null,
    educationSeeItEpoch: 0,
    educationSeeItActive: false,
  });
  vm.runInContext([
    extract('educationContext'),
    extract('educationInterrupt'),
    extract('educationSeeIt'),
  ].join('\n'), ctx);

  const plain = (v) => JSON.parse(JSON.stringify(v));
  // Non-string target never throws.
  assert.deepEqual(plain(await ctx.educationSeeIt({ toString: null })), { ok: false, reason: 'unknown' });
  assert.equal(callsRead, 0);

  // Active recording refuses before async listCalls.
  assert.deepEqual(plain(await ctx.educationSeeIt('settings.general.openCalls')), { ok: false, reason: 'recording' });
  assert.equal(callsRead, 0);
  assert.equal(opened.length, 0);

  // Recording starts mid-await: educationInterrupt cancels pending See it and unpoints Settings.
  recording = false;
  const inflight = ctx.educationSeeIt('settings.general.openCalls');
  assert.equal(callsRead, 1);
  recording = true;
  ctx.educationInterrupt();
  resolveCalls([]);
  assert.deepEqual(plain(await inflight), { ok: false, reason: 'recording' });
  assert.equal(opened.length, 0, 'must not open Settings after recording starts mid-lookup');

  // An active What's new / See it view is also unpointed when recording starts even with no checklist pointer.
  ctx.educationSeeItActive = true;
  ctx.educationInterrupt();
  await new Promise((r) => setImmediate(r));
  assert.ok(posted.some((m) => m.type === 'unpoint'), 'unpoints Settings on recording start');
  assert.ok(refreshes >= 1, 'refreshes appWindow on recording start');

  // Even with no pointer and no active See it/page (e.g. only Help menu open), accepted start still notifies the window.
  const postsBefore = windowPosts.length;
  ctx.educationPointer = null;
  ctx.educationSeeItActive = false;
  ctx.educationInterrupt();
  await new Promise((r) => setImmediate(r));
  assert.equal(windowPosts.length, postsBefore + 1);
  assert.equal(windowPosts.at(-1).type, 'education-interrupt');

  // Newer navigation cancels an in-flight See it before openSettings runs.
  recording = false;
  const superseded = ctx.educationSeeIt('settings.general.openCalls');
  ctx.educationSeeItEpoch++; // onNavigate -> Connect
  resolveCalls([]);
  assert.deepEqual(plain(await superseded), { ok: false, reason: 'superseded' });
  assert.equal(opened.length, 0, 'superseded See it never opens Settings');
});

test('app.js closes What’s new on recording start, blocks See it while recording, and dismisses Help menu on focus-out', async () => {
  const baseState = {
    calls: [],
    routes: [],
    recording: { active: false, status: 'idle' },
    account: { email: 'alex@company.com', signedIn: true },
    platform: 'darwin',
    education: null,
    whatsNew: { version: '2.3.0', dot: true, items: sampleContent.items, notes: [], changelog: [] },
  };
  let seeItCalls = 0;
  const app = mountApp(baseState, () => { seeItCalls++; return { ok: true, view: 'settings', section: 'general', pulse: '#open-calls-row' }; });
  await new Promise((r) => setImmediate(r));

  // Focus leaving #help-menu dismisses it (e.g., tabbing past Release notes to Settings).
  await app.byId.get('nav-help').click();
  assert.equal(app.byId.get('help-menu').hidden, false);
  await app.byId.get('help-menu').dispatch('focusout', { relatedTarget: app.byId.get('help-whats-new') });
  assert.equal(app.byId.get('help-menu').hidden, false, 'stays open while focus stays inside menu');
  await app.byId.get('help-menu').dispatch('focusout', { relatedTarget: app.byId.get('settings') });
  assert.equal(app.byId.get('help-menu').hidden, true, 'closes when keyboard focus moves outside menu');
  assert.equal(app.byId.get('nav-help').getAttribute('aria-expanded'), 'false');

  // Reopen via focusin check as well.
  await app.byId.get('nav-help').click();
  assert.equal(app.byId.get('help-menu').hidden, false);
  await app.doc._emit('focusin', { target: app.byId.get('settings') });
  assert.equal(app.byId.get('help-menu').hidden, true, 'closes on document focusin outside menu');

  // Starting a recording leaves What's new and blocks reopening or running See it.
  await app.byId.get('nav-help').click();
  await app.byId.get('help-whats-new').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.byId.get('view-title').textContent, 'What’s new');
  app.emit({ type: 'state', state: { ...baseState, recording: { active: true, status: 'recording' } } });
  await new Promise((r) => setImmediate(r));
  assert.equal(app.byId.get('view-title').textContent, 'Calls', 'leaves What’s new when recording starts');
  assert.equal(app.byId.get('edu-spot').hidden, true);
  app.emit({ type: 'open', view: 'whats-new' });
  assert.equal(app.byId.get('view-title').textContent, 'Calls', 'stays out of What’s new while recording');
  await app.byId.get('nav-help').click();
  assert.equal(app.byId.get('help-menu').hidden, true, 'Help menu does not open while recording');
  assert.equal(seeItCalls, 0);

  // Accepted-start notification with only Help menu open closes Help and blocks What's new before the 3 s poll.
  const idleApp = mountApp(baseState, () => ({ ok: true, view: 'settings', section: 'general', pulse: '#open-calls-row' }));
  await new Promise((r) => setImmediate(r));
  await idleApp.byId.get('nav-help').click();
  assert.equal(idleApp.byId.get('help-menu').hidden, false);
  idleApp.emit({ type: 'education-interrupt' });
  assert.equal(idleApp.byId.get('help-menu').hidden, true, 'education-interrupt closes Help menu immediately');
  idleApp.emit({ type: 'open', view: 'whats-new' });
  assert.equal(idleApp.byId.get('view-title').textContent, 'Calls', 'stale idle state cannot open What’s new after start');

  // Delayed See it followed by navigating to Connect stays on Connect and never jumps to Settings.
  let resolveSeeIt = null;
  const navApp = mountApp(baseState, () => new Promise((r) => { resolveSeeIt = r; }));
  await new Promise((r) => setImmediate(r));
  await navApp.byId.get('nav-help').click();
  await navApp.byId.get('help-whats-new').click();
  await new Promise((r) => setImmediate(r));
  const pendingClick = navApp.byId.get('wn-items').querySelectorAll('.wn-see-it')[0].click();
  await new Promise((r) => setImmediate(r));
  await navApp.byId.get('nav-connect').click();
  resolveSeeIt({ ok: true, view: 'settings', section: 'general', pulse: '#open-calls-row' });
  await pendingClick;
  await new Promise((r) => setImmediate(r));
  assert.equal(navApp.byId.get('view-title').textContent, 'Connect', 'stays on Connect after delayed See it resolves');
});

test('settings.js cancels cold pendingSeeIt on newer navigation, user input, and unpoint', () => {
  const src = fs.readFileSync(path.join(ROOT, 'recorder', 'ui', 'settings.js'), 'utf8');
  // Exercise the exact settings.js pendingSeeIt / cancelPendingFocus / see-it / focus / apply lifecycle.
  const slice = (re) => {
    const m = src.match(re);
    assert.ok(m, `missing ${re}`);
    return m[0];
  };
  const runHarness = () => {
    let settingsListener = null;
    const docListeners = new Map();
    const pulses = [];
    const tabs = [];
    const noteEl = { hidden: true };
    const noteText = { textContent: '' };
    const openCallsRow = {
      hidden: false,
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); pulses.push(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      closest(sel) { return sel === '.row, .search-box' ? this : null; },
      scrollIntoView() {},
      offsetWidth: 10,
    };
    const ctx = vm.createContext({
      window: {
        matchMedia: () => ({ matches: false }),
        callmd: { send: () => {}, on: (ch, fn) => { if (ch === 'settings') settingsListener = fn; } },
      },
      document: {
        body: { dataset: {}, classList: { contains: () => false, remove() {} } },
        activeElement: null,
        querySelector: (sel) => (sel === '#open-calls-row' ? openCallsRow : null),
        querySelectorAll: (sel) => (sel === '.edu-pulse' && openCallsRow.classList.contains('edu-pulse') ? [openCallsRow] : []),
        addEventListener: (type, fn) => {
          if (!docListeners.has(type)) docListeners.set(type, []);
          docListeners.get(type).push(fn);
        },
      },
      $: (id) => (id === 'see-it-note' ? noteEl : id === 'see-it-note-text' ? noteText : openCallsRow),
      TAB_ALIASES: {},
      TABS: ['general', 'appearance', 'ai'],
      FIELD_TABS: {},
      ROWS: new Set(['open-calls']),
      activePane: true,
      loaded: false,
      currentTab: 'general',
      mainPane: { scrollTop: 0 },
      searchInput: { value: '' },
      clearSearch: () => {},
      setAdvanced: () => {},
      refresh: () => {},
      flushPrompts: () => {},
      endCapture: () => {},
      closeOptions: () => {},
      pendingValues: () => {},
      message: () => {},
      focusRow: () => {},
      placeThumb: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
      window_open: () => {},
    });
    const pendingBlock = slice(/let pendingFocus = null;[\s\S]*?document\.addEventListener\('input', cancelPendingFocus, true\);/);
    const guideBlock = slice(/function clearGuideRing\(\) \{[\s\S]*?if \(loaded\) \{\s*pendingFocus\?\.\(\);\s*pendingFocus = null;\s*\}\s*\}\);/);
    const showTabFn = `function showTab(name) { cancelPendingFocus(); if (name !== currentTab) { pendingSeeIt = null; clearSeeIt(); } currentTab = name; }`;
    vm.runInContext(`${showTabFn}\n${pendingBlock}\n${guideBlock}`, ctx);
    const finishLoad = () => vm.runInContext(`loaded = true; if (pendingSeeIt) { const job = pendingSeeIt; pendingSeeIt = null; applySeeIt(job); }`, ctx);
    return { ctx, emit: (m) => settingsListener(m), docEmit: (t) => (docListeners.get(t) || []).forEach((fn) => fn()), finishLoad, pulses, tabs, openCallsRow };
  };

  // Case A: cold See it -> General, then newer focus -> Appearance before load completes.
  const a = runHarness();
  a.emit({ type: 'see-it', tab: 'general', pulse: '#open-calls-row' });
  a.emit({ type: 'focus', tab: 'appearance' });
  a.finishLoad();
  assert.equal(a.ctx.currentTab, 'appearance', 'stays on newer Appearance route');
  assert.equal(a.pulses.length, 0, 'stale See it never pulses after newer focus');

  // Case B: cold See it -> General, then user input before load completes.
  const b = runHarness();
  b.emit({ type: 'see-it', tab: 'general', pulse: '#open-calls-row' });
  b.docEmit('keydown');
  b.finishLoad();
  assert.equal(b.pulses.length, 0, 'user keydown cancels pending See it');

  // Case C: cold See it -> General, then unpoint before load completes.
  const c = runHarness();
  c.emit({ type: 'see-it', tab: 'general', pulse: '#open-calls-row' });
  c.emit({ type: 'unpoint' });
  c.finishLoad();
  assert.equal(c.pulses.length, 0, 'unpoint cancels pending See it');

  // Case D: cold See it -> General with no interruption still pulses on load.
  const d = runHarness();
  d.emit({ type: 'see-it', tab: 'general', pulse: '#open-calls-row' });
  d.finishLoad();
  assert.equal(d.ctx.currentTab, 'general');
  assert.deepEqual(d.pulses, ['edu-pulse'], 'uninterrupted cold See it still pulses on load');
});

test('delayed See it to Settings never recreates, shows or restores a closed, hidden, minimised or replaced window', async () => {
  const { EventEmitter } = require('node:events');
  const windowsMod = require('../windows');
  const appDataMod = require('../lib/app-data');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'recorder', 'main.js'), 'utf8');
  const appwinSrc = fs.readFileSync(path.join(ROOT, 'recorder', 'appwin.js'), 'utf8');
  const extract = (name) => {
    const m = mainSrc.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
    assert.ok(m, `missing ${name}`);
    return m[0];
  };

  for (const mode of ['close', 'hide', 'minimize', 'taskbar-close', 'close-reopen']) {
    const created = [];
    const actions = [];
    const openedSettings = [];
    let resolveCalls = null;
    class Window extends EventEmitter {
      constructor(opts) {
        super();
        this.options = opts;
        this.visible = false;
        this.destroyed = false;
        this.minimized = false;
        this.focused = false;
        this.webContents = new EventEmitter();
        this.webContents.mainFrame = { frames: [] };
        this.webContents.send = () => {};
        this.webContents.setWindowOpenHandler = () => {};
        this.contentView = { addChildView() {}, removeChildView() {} };
        created.push(this);
      }
      setMenuBarVisibility() {}
      loadFile() {}
      isDestroyed() { return this.destroyed; }
      isVisible() { return this.visible; }
      isMinimized() { return this.minimized; }
      isFocused() { return this.focused; }
      minimize() { this.minimized = true; this.focused = false; this.emit('minimize'); }
      restore() { actions.push('restore'); this.minimized = false; }
      show() { actions.push('show'); this.visible = true; }
      showInactive() { actions.push('showInactive'); this.visible = true; }
      hide() { this.visible = false; this.focused = false; this.emit('hide'); }
      focus() { this.focused = true; }
      setBackgroundColor() {}
      close() {
        let prevented = false;
        this.emit('close', { preventDefault: () => { prevented = true; } });
        if (!prevented) { this.destroyed = true; this.emit('closed'); }
      }
    }
    class View {
      constructor() {
        this.webContents = Object.assign(new EventEmitter(), {
          destroyed: false, send() {}, setWindowOpenHandler() {}, loadFile() {},
          isDestroyed() { return this.destroyed; }, focus() {}, close() { this.destroyed = true; this.emit('destroyed'); },
        });
      }
      setBackgroundColor() {}
      setVisible() {}
      setBounds() {}
    }
    Window.getAllWindows = () => created.filter((w) => !w.isDestroyed());
    const electronApp = Object.assign(new EventEmitter(), { focus() { actions.push('app-focus'); }, dock: { show() {}, hide() {} } });
    const ctx = vm.createContext({
      module: { exports: {} },
      __dirname: path.join(ROOT, 'recorder'),
      process: Object.create(process, { platform: { value: 'darwin' } }),
      Education: E,
      WhatsNewPage: WN,
      DATA: '/synthetic',
      IS_MAC: false,
      recorder: { status: 'idle', m: null, pages: null, startPromise: null },
      counting: false,
      auth: { status: () => ({ signedIn: true }) },
      getSettings: () => ({ show_tips: true, setup: { done: true }, education: { firstRun: 'offered', steps: {} } }),
      dndActive: () => false,
      setupShowing: () => false,
      appData: { listCalls: () => new Promise((r) => { resolveCalls = r; }) },
      appWindow: null,
      app: electronApp,
      log: () => {},
      educationPointer: null,
      educationSeeItEpoch: 0,
      educationSeeItActive: false,
      require(id) {
        if (id === './lib/x11-activation') return { requestActivation: () => null };
        if (id === 'electron') {
          return {
            app: electronApp,
            BrowserWindow: Window,
            WebContentsView: View,
            ipcMain: { handle() {}, on() {} },
            screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }), getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
          };
        }
        if (id === './windows') return windowsMod;
        if (id === './lib/app-data') return appDataMod;
        return require(id);
      },
      setTimeout,
      clearTimeout,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
    });
    vm.runInContext(appwinSrc, ctx);
    ctx.appWindow = ctx.module.exports.createAppWindow({
      state: () => ({ calls: [] }),
      detail: () => ({ ok: false }),
      action: () => ({ ok: true }),
      onNavigate: () => { ctx.educationSeeItEpoch++; },
      onDismiss: () => { ctx.educationSeeItEpoch++; },
      taskbar: mode === 'taskbar-close' ? { quitting: () => false } : null,
    });
    vm.runInContext([extract('educationContext'), extract('educationSeeIt')].join('\n'), ctx);
    ctx.openSettings = (arg) => { openedSettings.push(arg); ctx.appWindow.openSettings(arg); };

    ctx.appWindow.open();
    const origin = created[0];
    origin.emit('ready-to-show');
    assert.equal(origin.isVisible(), true, mode);

    const inflight = ctx.educationSeeIt('settings.general.openCalls');
    assert.equal(typeof resolveCalls, 'function', mode);

    if (mode === 'close') origin.close();
    else if (mode === 'hide') origin.hide();
    else if (mode === 'minimize') origin.minimize();
    else if (mode === 'taskbar-close') origin.close();
    else if (mode === 'close-reopen') {
      origin.close();
      ctx.appWindow.open();
      created[1].emit('ready-to-show');
    }

    const expectedWindows = mode === 'close-reopen' ? 2 : 1;
    actions.length = 0;
    resolveCalls([]);
    const res = JSON.parse(JSON.stringify(await inflight));

    assert.deepEqual(res, { ok: false, reason: 'superseded' }, mode);
    assert.equal(openedSettings.length, 0, `${mode}: openSettings must not run`);
    assert.equal(created.length, expectedWindows, `${mode}: no new window created`);
    assert.deepEqual(actions, [], `${mode}: no show, showInactive, restore or focus called`);
  }
});
