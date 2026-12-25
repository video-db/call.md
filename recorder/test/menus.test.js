'use strict';

// The menu bar menu and the right-click menu in every state the user can be in.

const test = require('node:test');
const assert = require('node:assert/strict');
const { trayMenu, controlsMenu, appMenu, HELP_LINKS, mcpItems, header, shortTitle, whenWord, timeLeft, sendingLine, flatItems, menuSymbolImage, fitInBox, ICONS } = require('../lib/menus');

const NOW = new Date(2026, 10, 24, 15, 0).getTime(); // a Tuesday afternoon
const at = (daysAgo, h, m) => new Date(2026, 10, 24 - daysAgo, h, m).toISOString();
const base = {
  status: 'idle',
  title: null,
  muted: { me: false, them: false },
  askable: false,
  signedIn: true,
  signingIn: false,
  email: 'alex@example.com',
  outOfCredits: false,
  widgetVisible: true,
  captions: true,
  hasFinishedMeeting: true,
  recentCalls: [
    { id: 'm1', title: 'Weekly sync', started_at: at(0, 11, 2), ended_at: at(0, 11, 34) },
    { id: 'm2', title: 'Design review', started_at: at(1, 9, 0), ended_at: at(1, 9, 47) },
  ],
  now: NOW,
  keys: { record: 'Alt+Shift+C', stop: 'Alt+Shift+.' },
  mcp: { url: 'https://mcp.videodb.io/mcp', docs: 'https://videodb.io/agents' },
};
const labels = (items) => items.filter((i) => i.type !== 'separator').map((i) => i.label);
const item = (items, label) => flatItems(items).find((i) => i.label === label);
const sub = (items, prefix) => items.find((i) => i.submenu && i.label.startsWith(prefix)).submenu;

test('not recording: the whole menu, Title Case, with submenus', () => {
  const m = trayMenu(base);
  assert.deepEqual(labels(m), [
    'Open Call.md',
    'Call.md · Ready to record',
    'Connect Claude',
    'Connect ChatGPT',
    'Start Recording',
    'Microphone',
    'Recent Calls',
    'Assistants',
    'Show Floating Controls',
    'Show Live Transcript',
    'Settings',
    'Help',
    'alex@example.com',
    'Quit Call.md',
  ]);
  assert.equal(m[0].action, 'open-app');
  assert.equal(m[2].enabled, false, 'the status is not a button');
  assert.equal(item(m, 'Start Recording').accelerator, 'Alt+Shift+C');
  assert.equal(item(m, 'Settings').accelerator, 'CommandOrControl+,');
  assert.equal(item(m, 'Quit Call.md').accelerator, 'CommandOrControl+Q');
  assert.deepEqual(labels(sub(m, 'Help')), ['About Call.md', 'Set Up Call.md', 'Export Diagnostics', 'Restart Call.md']);
  assert.deepEqual(labels(sub(trayMenu({ ...base, updates: true }), 'Help')), ['About Call.md', 'Set Up Call.md', 'Check for Updates', 'Export Diagnostics', 'Restart Call.md']);
  assert.deepEqual(labels(sub(m, 'alex@')), ['Add Credits', 'Sign Out']);
  assert.ok(!m.some((i) => /^Screen/.test(i.label || '')), 'no Screen ▸: it is on the controls');
  // The MCP steps are no longer grey lines in the menu.
  assert.ok(!flatItems(m).some((i) => /^\d\. /.test(i.label || '')));
});

test('Microphone is the bar switch, checked is on; there is no Computer Audio switch, only a way back on when it was turned off', () => {
  for (const status of ['idle', 'recording']) {
    const m = trayMenu({ ...base, status, muted: { me: false, them: false } });
    assert.equal(item(m, 'Microphone').checked, true, status);
    assert.equal(item(m, 'Microphone').action, 'microphone');
    assert.equal(item(m, 'Computer Audio'), undefined, status);
  }
  const off = trayMenu({ ...base, status: 'recording', muted: { me: false, them: true } });
  assert.equal(item(off, 'Turn Computer Audio On').action, 'computer-audio');
  for (const status of ['starting', 'stopping']) assert.equal(item(trayMenu({ ...base, status }), 'Microphone').enabled, false, status);
});

test('Recent Calls: the last calls with when and how long, each to its page, then copy the latest link and All Calls', () => {
  const share = "Copy Last Call Link"; // the page's link, not the recording's
  const calls = sub(trayMenu(base), 'Recent Calls');
  assert.equal(item(calls, share).action, 'copy-page');
  assert.equal(item(calls, share).id, 'm1');
  const mixed = [{ ...base.recentCalls[0], processing: true, pageOffer: 'offered' }, base.recentCalls[1]];
  const copy = item(sub(trayMenu({ ...base, recentCalls: mixed }), 'Recent Calls'), share);
  assert.equal(copy.id, 'm1');
  assert.equal(copy.pageOffer, 'offered');
  assert.deepEqual(labels(calls), ['Weekly sync · Today 11:02 · 32 min', 'Design review · Yesterday · 47 min', share, 'All Calls']);
  assert.equal(calls[calls.length - 1].action, 'all-calls');
  const shared = sub(trayMenu({ ...base, recentCalls: [{ ...base.recentCalls[0], processing: true, shared: true }, base.recentCalls[1]] }), 'Recent Calls');
  assert.deepEqual(shared.filter(i => i.action).map(i => i.action), ['review-meeting', 'review-meeting', 'copy-page', 'all-calls']);
  assert.equal(item(shared, share).id, 'm1');
  const busy = sub(trayMenu({ ...base, recentCalls: [{ ...base.recentCalls[0], processing: true }] }), 'Recent Calls');
  assert.equal(item(busy, share).id, 'm1');
  assert.deepEqual([busy[0].label, busy[0].action, busy[0].id], ['Weekly sync · Processing', 'review-meeting', 'm1']);
  assert.deepEqual(calls.slice(0, 2).map((c) => [c.action, c.id]), [['review-meeting', 'm1'], ['review-meeting', 'm2']]);
  assert.deepEqual(labels(sub(trayMenu({ ...base, recentCalls: [] }), 'Recent Calls')), ['No Calls Yet', 'All Calls']);
  assert.equal(whenWord(at(3, 10, 0), NOW), 'Sat');
  assert.equal(whenWord(at(20, 10, 0), NOW), '4 Nov');
});

test('Recent Calls puts one separator before the final actions, even before the first call', () => {
  for (const menu of [trayMenu, controlsMenu]) {
    for (const recentCalls of [[], base.recentCalls]) {
      const recent = sub(menu({ ...base, recentCalls }), 'Recent Calls');
      assert.equal(recent.filter(i => i.type === 'separator').length, 1);
      assert.equal(recent[recentCalls.length || 1].type, 'separator');
      assert.equal(recent.at(-1).label, 'All Calls');
      assert.equal(recent.at(-1).action, 'all-calls');
      assert.deepEqual(recent.filter(i => i.action).map(i => i.action),
        recentCalls.length ? ['review-meeting', 'review-meeting', 'copy-page', 'all-calls'] : ['all-calls']);
    }
  }
});

test('Claude and ChatGPT first: Connect each until one is chosen, then Ask it (the connect card until set up); other apps in the menu bar menu only [CONN-01, CONN-10]', () => {
  const m = trayMenu(base);
  assert.deepEqual([m[4], m[5]].map((i) => [i.label, i.icon, i.action]), [['Connect Claude', 'logo:claude', 'connect-claude'], ['Connect ChatGPT', 'logo:chatgpt', 'connect-chatgpt']]);
  assert.deepEqual(labels(sub(m, 'Assistants')), ['Copy MCP Address', 'Set Up Other Apps']);
  assert.equal(item(m, 'Set Up Other Apps').action, 'mcp-steps');
  const mixed = trayMenu({ ...base, ai: { use: null, states: { claude: 'setup', chatgpt: 'none' } } });
  assert.deepEqual(mixed.slice(4, 6).map((i) => [i.label, i.action]), [['Ask Claude', 'ask-claude'], ['Connect ChatGPT', 'connect-chatgpt']]);
  // Set up: Ask it at the top; Assistants ▸ has it, Connect for the other, and other apps.
  const claude = trayMenu({ ...base, ai: { use: 'claude', state: 'setup', other: 'chatgpt' } });
  assert.deepEqual([claude[4].label, claude[4].icon, claude[4].action], ['Ask Claude', 'logo:claude', 'ask-claude']);
  // An hour after the last call ended, Ask finds your calls instead.
  assert.equal(trayMenu({ ...base, askTopic: 'calls', ai: { use: 'claude', state: 'setup', other: 'chatgpt' } })[4].label, 'Ask Claude');
  assert.equal(trayMenu({ ...base, askTopic: 'call', ai: { use: 'claude', state: 'setup', other: 'chatgpt' } })[4].label, 'Ask Claude');
  assert.deepEqual(labels(sub(claude, 'Assistants')), ['Ask Claude', 'Connect ChatGPT', 'Copy MCP Address', 'Set Up Other Apps']);
  // The other one, once set up too, is asked from here rather than connected again.
  const both = trayMenu({ ...base, ai: { use: 'claude', state: 'setup', other: 'chatgpt', otherState: 'setup' } });
  assert.deepEqual(sub(both, 'Assistants').slice(0, 2).map((i) => [i.label, i.action]), [['Ask Claude', 'ask-claude'], ['Ask ChatGPT', 'ask-chatgpt']]);
  // Chosen but not set up: Ask at the top (it opens the connect card), Connect in Assistants ▸.
  const chosen = trayMenu({ ...base, ai: { use: 'chatgpt', state: 'none', other: 'claude', otherState: 'none' } });
  assert.equal(chosen[4].label, 'Ask ChatGPT');
  assert.deepEqual(labels(sub(chosen, 'Assistants')).slice(0, 2), ['Connect ChatGPT', 'Connect Claude']);
  // Signed out there is no account to connect: neither menu offers it, nor other apps, with nothing left empty.
  for (const menu of [trayMenu({ ...base, signedIn: false }), controlsMenu({ ...base, signedIn: false })]) {
    assert.ok(!flatItems(menu).some((i) => /^(connect|ask|mcp)-/.test(i.action || '')));
    assert.ok(!flatItems(menu).some((i) => /Assistants|AI Apps/.test(i.label || '')));
    assert.ok(flatItems(menu).every((i) => i.type === 'separator' || (typeof i.label === 'string' && i.label.trim() && !/undefined|null/.test(i.label))), 'every item has words');
  }
  // One name per thing: none of the words Call.md no longer uses.
  for (const menu of [m, claude, both, chosen]) assert.ok(!flatItems(menu).some((i) => /Connected|Use Your Calls In|AI Apps|MCP Server Address|How to Connect|Added/.test(i.label || '')), JSON.stringify(labels(menu)));
  // The right-click menu: the same first lines, never other apps.
  assert.deepEqual(labels(controlsMenu(base)).slice(2, 4), ['Connect Claude', 'Connect ChatGPT']);
  for (const s of [base, { ...base, status: 'recording', title: 'x' }, { ...base, ai: { use: 'claude', state: 'setup' } }]) {
    assert.equal(flatItems(controlsMenu(s)).some((i) => /MCP/.test(i.label || '') || /^mcp-/.test(i.action || '')), false);
  }
  // A build on the test servers has no link to the page that names the real address.
  assert.deepEqual(labels(mcpItems({ ...base, mcp: { url: 'x', docs: null } })), ['Copy MCP Address']);
});

test('recording: Pause and Stop, the switches, Ask; nothing that would cut the call', () => {
  const m = trayMenu({ ...base, status: 'recording', title: 'Design review', ai: { use: 'claude', state: 'setup' } });
  assert.deepEqual(labels(m), ['Open Call.md', 'Recording · Design review', 'Ask Claude', 'Pause', 'Stop Recording', 'Microphone', 'Show Floating Controls', 'Show Live Transcript', 'Settings', 'Quit Call.md']);
  assert.equal(item(m, 'Pause').icon, ICONS.pause);
  assert.equal(item(m, 'Stop Recording').accelerator, 'Alt+Shift+.');
  const paused = trayMenu({ ...base, status: 'paused', title: 'Design review' });
  assert.equal(paused[2].label, 'Paused · Design review');
  assert.equal(item(paused, 'Resume').icon, ICONS.resume);
});

test('starting, saving and waiting for sign-in', () => {
  const starting = trayMenu({ ...base, status: 'starting' });
  assert.equal(starting[2].label, 'Starting');
  assert.equal(item(starting, 'Cancel Recording').action, 'stop');
  assert.equal(item(starting, 'Cancel Recording').accelerator, 'Alt+Shift+.');
  assert.ok(labels(controlsMenu({ ...base, status: 'starting' })).includes('Cancel Recording'));
  const saving = trayMenu({ ...base, status: 'stopping', title: 'x' });
  assert.equal(header({ ...base, status: 'stopping' }), 'Saving the recording');
  assert.equal(item(saving, 'Start Recording').enabled, false);
  // Saved, and the capture program still closes its file: a start would be refused, so it looks the same.
  const closing = trayMenu({ ...base, status: 'idle', closing: true });
  assert.equal(closing[2].label, saving[2].label);
  assert.equal(item(closing, 'Start Recording').enabled, false);
  assert.equal(item(closing, 'Microphone').enabled, false);
  assert.equal(item(trayMenu({ ...base, status: 'idle', closing: false }), 'Start Recording').enabled, true);
  // It holds up nothing else.
  for (const label of ['Restart Call.md', 'Set Up Call.md', 'Quit Call.md']) assert.equal(item(closing, label)?.enabled, item(trayMenu(base), label)?.enabled, label);
  for (const s of [
    { ...base, status: 'signin', signedIn: false, email: null, signingIn: true },
    { ...base, status: 'idle', signedIn: false, email: null, signingIn: true },
  ]) {
    const m = trayMenu(s);
    assert.equal(m[2].label, 'Waiting for sign-in', s.status);
    assert.equal(item(m, 'Reopen Sign-In Page').action, 'signin-reopen');
    assert.equal(labels(flatItems(m)).filter((l) => l === 'Cancel Sign-In').length, 1, 'once');
    assert.equal(item(m, 'Sign In with VideoDB'), undefined);
  }
});

test('restart, setup and sign out only while nothing is starting, recording or saving', () => {
  assert.equal(item(trayMenu(base), 'Restart Call.md').enabled, true);
  for (const status of ['signin', 'starting', 'stopping']) {
    const m = trayMenu({ ...base, status, title: 'x' });
    assert.equal(item(m, 'Restart Call.md').enabled, false, status);
    assert.equal(item(m, 'Set Up Call.md').enabled, false, status);
    const out = flatItems(m).find((i) => i.action === 'signout');
    if (out) assert.equal(out.enabled, false, status);
  }
  for (const status of ['recording', 'paused']) assert.equal(flatItems(trayMenu({ ...base, status, title: 'x' })).some((i) => ['restart', 'signout', 'setup'].includes(i.action)), false, status);
});

test('Ask keeps the assistant name before, during and after recording', () => {
  const ai = { use: 'claude', state: 'setup' };
  assert.ok(item(trayMenu({ ...base, ai, status: 'recording', title: 'x' }), 'Ask Claude'));
  assert.ok(item(trayMenu({ ...base, ai, status: 'stopping' }), 'Ask Claude'));
  assert.ok(item(trayMenu({ ...base, ai }), 'Ask Claude'));
  assert.ok(item(controlsMenu({ ...base, ai }), 'Ask Claude'));
});

test('a long meeting title is shortened in the header', () => {
  const title = 'Quarterly planning with the whole extended leadership team and every regional lead from all offices worldwide'.repeat(2);
  const h = header({ ...base, status: 'recording', title });
  assert.ok(h.length <= 'Recording · '.length + 40, h);
  assert.match(h, /…$/);
  assert.equal(shortTitle('Weekly sync'), 'Weekly sync');
  assert.equal(shortTitle('Investor call with Sequoia and friends', 20), 'Investor call with…');
  assert.equal(shortTitle('Averyveryveryverylongwordwithoutspaces', 12).length, 12);
});

test('Show Floating Controls and Show Live Transcript are checkmarks with their state', () => {
  assert.equal(item(trayMenu({ ...base, widgetVisible: false }), 'Show Floating Controls').checked, false);
  assert.equal(item(trayMenu(base), 'Show Floating Controls').action, 'toggle-widget');
  assert.equal(item(trayMenu({ ...base, captions: false }), 'Show Live Transcript').checked, false);
  assert.equal(item(trayMenu(base), 'Show Live Transcript').checked, true);
});

test('signed out, or out of credits: the fix is one click away', () => {
  const out = trayMenu({ ...base, signedIn: false, email: null });
  assert.equal(out[2].label, 'Call.md · Not signed in');
  assert.equal(item(out, 'Sign In with VideoDB').action, 'signin');
  const broke = trayMenu({ ...base, outOfCredits: true });
  assert.equal(broke.find((i) => i.action === 'credits').label, 'Add VideoDB Credits', 'on the first screen');
  assert.equal(item(broke, 'Start Recording').enabled, true, 'Start Recording checks the balance again');
});

test('menu actions have icons except in Help and individual call rows', () => {
  const states = [
    base,
    { ...base, updates: true },
    { ...base, status: 'recording', title: 'x', askable: true, outOfCredits: true },
    { ...base, status: 'paused', title: 'x' },
    { ...base, signedIn: false, widgetVisible: false },
    { ...base, status: 'signin', signedIn: false, signingIn: true },
    { ...base, status: 'starting' },
    { ...base, status: 'stopping', askable: true },
  ];
  for (const s of states) {
    for (const menu of [trayMenu(s), controlsMenu(s)]) {
      const help = menu.find(i => i.label === 'Help')?.submenu;
      for (const it of flatItems(menu)) {
        if (it.type === 'separator' || (it.enabled === false && !it.action)) continue;
        assert.ok(it.action || it.submenu, `${it.label} has an action`);
        if (help?.includes(it)) assert.equal(it.icon, undefined);
        else if (it.type !== 'checkbox' && it.action !== 'review-meeting') assert.ok(it.icon, `${it.label} has an icon`);
        assert.ok(!/call-md/.test(it.label), `${it.label} says Call.md`);
        assert.ok(!/\u2014/.test(it.label), 'no em dashes');
      }
    }
  }
});

test('the right-click menu: recording actions first, then the switches, Claude and ChatGPT, then Hide', () => {
  const m = controlsMenu({ ...base, status: 'recording', title: 'x', ai: { use: 'claude', state: 'setup' } });
  assert.deepEqual(labels(m), ['Pause', 'Stop Recording', 'Microphone', 'Ask Claude', 'Recent Calls', 'Show Live Transcript', 'Settings', 'Hide Floating Controls']);
  assert.deepEqual(labels(controlsMenu(base)), ['Start Recording', 'Microphone', 'Connect Claude', 'Connect ChatGPT', 'Recent Calls', 'Show Live Transcript', 'Settings', 'Hide Floating Controls']);
});

test("sending says the time left when the recorder estimates it", () => {
  const sending = (endsAt) => sendingLine({ now: NOW, sending: { state: 'sending', percent: 42, count: 1, ...(endsAt ? { endsAt } : {}) } });
  assert.equal(sending(null), 'Processing the last recording: 42%');
  assert.equal(sending(NOW + 2 * 60_000 + 10_000), 'Processing the last recording: 42% · about 2 min left');
  assert.equal(sending(NOW + 20_000), 'Processing the last recording: 42% · less than a minute left');
  assert.equal(sending(NOW - 1000), 'Processing the last recording: 42%', 'an estimate that ran out says nothing');
  assert.equal(timeLeft(null), null);
});

/**
 * A stand-in for Electron's nativeImage, enough to see what menuSymbolImage
 * does: symbols come in the sizes given (as macOS draws them, every one its
 * own size), resize keeps what it is asked, and pixels are 4 bytes, opaque.
 * bitmaps: false for an image that gives no pixels (only a PNG).
 */
function fakeNativeImage(symbols, { bitmaps = true } = {}) {
  const calls = [];
  const image = (size) => ({
    size,
    reps: [],
    template: false,
    isEmpty() {
      return !this.size;
    },
    getSize() {
      return this.size ? { ...this.size } : { width: 0, height: 0 };
    },
    resize(opts) {
      calls.push(['resize', opts]);
      if (!this.size) return image(null);
      const width = opts.width || Math.round((this.size.width * opts.height) / this.size.height);
      const height = opts.height || Math.round((this.size.height * opts.width) / this.size.width);
      return image({ width, height });
    },
    toPNG: () => Buffer.from('png'),
    ...(bitmaps ? { toBitmap() { return Buffer.alloc(this.size.width * this.size.height * 4, 0xff); } } : {}),
    addRepresentation(rep) {
      this.reps.push(rep);
      if (!this.size) this.size = { width: rep.width || 16, height: rep.height || 16 };
    },
    setTemplateImage(on) {
      this.template = on;
    },
  });
  return {
    calls,
    createEmpty: () => image(null),
    createFromNamedImage: (...args) => {
      calls.push(['named', ...args]);
      return image(symbols[args[0]] || null);
    },
  };
}

/** Where the drawn pixels are in a box representation: { left, top, width, height }. */
function drawn(rep) {
  let left = Infinity;
  let top = Infinity;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < rep.height; y += 1) {
    for (let x = 0; x < rep.width; x += 1) {
      if (rep.buffer[(y * rep.width + x) * 4 + 3]) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
  }
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

test('menu icons keep their shape and fit inside 16 by 16, wide ones wide and short, at 1x and 2x, tinted by the menu (UI-90)', () => {
  // As macOS hands them over: the two speech bubbles wider and taller than the record circle, a document taller than wide.
  const ni = fakeNativeImage({
    'bubble.left.and.bubble.right': { width: 44, height: 34 },
    'record.circle': { width: 30, height: 30 },
    'chart.bar.doc.horizontal': { width: 26, height: 34 },
    gearshape: { width: 8, height: 8 },
  });
  const expect = {
    'bubble.left.and.bubble.right': { width: 16, height: 12 },
    'record.circle': { width: 16, height: 16 },
    'chart.bar.doc.horizontal': { width: 12, height: 16 },
    gearshape: { width: 16, height: 16 },
  };
  for (const [name, fit] of Object.entries(expect)) {
    ni.calls.length = 0;
    const icon = menuSymbolImage(ni, name);
    assert.ok(icon, name);
    assert.equal(icon.template, true, `${name}: a template image, so the menu tints it`);
    assert.deepEqual(ni.calls.find((c) => c[0] === 'named'), ['named', name], 'no point size or other options');
    assert.deepEqual(ni.calls.filter((c) => c[0] === 'resize').map((c) => [c[1].width, c[1].height]), [[fit.width, fit.height], [fit.width * 2, fit.height * 2]], `${name}: scaled by its longer side`);
    assert.deepEqual(icon.reps.map((r) => [r.scaleFactor, r.width, r.height]), [[1, 16, 16], [2, 32, 32]], `${name}: every icon is the same box, so the titles line up`);
    for (const rep of icon.reps) {
      const box = drawn(rep);
      const s = rep.scaleFactor;
      assert.deepEqual([box.width, box.height], [fit.width * s, fit.height * s], `${name} @${s}x keeps its shape`);
      assert.equal(box.left, Math.floor((16 * s - fit.width * s) / 2), `${name} @${s}x is centred across`);
      assert.equal(box.top, Math.floor((16 * s - fit.height * s) / 2), `${name} @${s}x is centred down`);
    }
  }
  assert.deepEqual(fitInBox({ width: 44, height: 34 }), { width: 16, height: 12 });
  assert.deepEqual(fitInBox({ width: 1, height: 400 }), { width: 1, height: 16 }, 'never thinner than a pixel');
  // An image that gives no pixels still gets both sizes, as PNGs, in its own shape.
  const png = fakeNativeImage({ 'record.circle': { width: 44, height: 34 } }, { bitmaps: false });
  const icon = menuSymbolImage(png, 'record.circle');
  assert.deepEqual(icon.reps.map((r) => r.scaleFactor), [1, 2]);
  assert.equal(icon.template, true);
  // None when the system has no such symbol, or no name, or the call fails.
  assert.equal(menuSymbolImage(ni, 'no.such.symbol'), undefined);
  assert.equal(menuSymbolImage(ni, ''), undefined);
  assert.equal(menuSymbolImage({ createFromNamedImage: () => { throw new Error('x'); }, createEmpty: () => null }, 'gearshape'), undefined);
});

test('every line that does something has an icon, the checkmark lines too, so the words line up', () => {
  for (const status of ['idle', 'recording', 'paused']) {
    for (const m of [trayMenu({ ...base, status, muted: { me: false, them: true } }), controlsMenu({ ...base, status, muted: { me: false, them: true } })]) {
      const bare = m.filter((it) => it.type !== 'separator' && it.enabled !== false && !it.icon).map((it) => it.label);
      assert.deepEqual(bare, [], status);
    }
  }
});

// ----------------------------------------------------------------- the Mac app menu

// Each menu as "label → action" lines (a role: "(role)"; a separator: "---"), so order and routing are checked together.
const lines = (items) => items.map((i) => (i.type === 'separator' ? '---' : `${i.label || `(${i.role})`}${i.action ? ` → ${i.action}` : ''}`));
const menuOf = (m, name) => m.find((i) => (i.label || i.role) === name);

test('the Mac app menu: Call.md, File, Edit, View, Window and Help, in a Mac app\'s order, each item one of the menus\' actions', () => {
  const m = appMenu({ ...base, updates: true });
  assert.deepEqual(m.map((i) => i.label || i.role), ['Call.md', 'File', 'editMenu', 'View', 'Window', 'Help']);
  assert.deepEqual(lines(menuOf(m, 'Call.md').submenu), ['About Call.md → about', 'Check for Updates → updates', '---', 'Settings → settings', '---', '(services)', '---', 'Hide Call.md', '(hideOthers)', '(unhide)', '---', 'Quit Call.md → quit']);
  assert.deepEqual(lines(menuOf(m, 'File').submenu), ['Open Call.md Window → open-app', 'New Recording → start', '---', 'Close Window → close-window']);
  assert.deepEqual(lines(menuOf(m, 'View').submenu), ['Calls → all-calls', 'Connect → view-connect', 'Settings → settings']);
  assert.deepEqual(lines(menuOf(m, 'Window').submenu), ['(minimize)', '(zoom)', '---', 'Call.md → open-app', '---', '(front)']);
  assert.deepEqual(lines(menuOf(m, 'Help').submenu), ['VideoDB Docs → docs', 'Report an Issue → report-issue', '---', 'Export Diagnostics → diagnostics', 'Check for Updates → updates', '---', 'Restart Call.md → restart']);
  // The system's own menus and items keep the system's behaviour; Window and Help are the ones macOS treats as such.
  assert.equal(menuOf(m, 'Window').role, 'window');
  assert.equal(menuOf(m, 'Help').role, 'help');
  assert.equal(item(m, 'Hide Call.md').role, 'hide');
  // The menu's own keys (⌘, ⌘Q ⌘W) work from the menu; New Recording only shows the record shortcut, registered globally.
  assert.deepEqual(flatItems(m).filter((i) => i.menuKey).map((i) => `${i.label} ${i.accelerator}`), ['Settings CommandOrControl+,', 'Quit Call.md CommandOrControl+Q', 'Close Window CommandOrControl+W']);
  assert.equal(item(m, 'New Recording').accelerator, 'Alt+Shift+C');
  assert.equal(item(m, 'New Recording').menuKey, undefined);
  // No icons in the app menu, and no Send feedback (the ⋮ list's words): Export Diagnostics is the one.
  assert.ok(flatItems(m).every((i) => !i.icon));
  assert.equal(item(m, 'Send Feedback'), undefined);
  assert.equal(HELP_LINKS.docs, 'https://docs.videodb.io');
  assert.equal(HELP_LINKS.issues, 'https://github.com/video-db/call.md/issues');
});

test('the Mac app menu: Check for Updates only in the app that updates itself, Reload and the developer tools only from the source', () => {
  const plain = appMenu({ ...base, updates: false });
  assert.equal(item(plain, 'Check for Updates'), undefined);
  assert.deepEqual(lines(menuOf(plain, 'View').submenu), ['Calls → all-calls', 'Connect → view-connect', 'Settings → settings']);
  const dev = appMenu({ ...base, updates: false }, { dev: true });
  assert.deepEqual(lines(menuOf(dev, 'View').submenu), ['Calls → all-calls', 'Connect → view-connect', 'Settings → settings', '---', '(reload)', '(toggleDevTools)']);
});

test('the Mac app menu: New Recording only when a recording can start, Restart only when idle, as the menu bar menu', () => {
  const at = (s) => ({ record: item(appMenu({ ...base, ...s }), 'New Recording'), restart: item(appMenu({ ...base, ...s }), 'Restart Call.md') });
  assert.equal(at({}).record.enabled, true);
  assert.equal(at({}).restart.enabled, true);
  for (const status of ['starting', 'recording', 'paused', 'stopping', 'signin']) {
    assert.equal(at({ status }).record.enabled, false, status);
    assert.equal(at({ status }).restart.enabled, false, status);
    // The menu bar menu's Restart says the same.
    assert.equal(item(trayMenu({ ...base, status, updates: true }), 'Restart Call.md')?.enabled ?? false, false, status);
  }
  assert.equal(at({ closing: true }).record.enabled, false, 'the last recording is still being closed');
  assert.equal(at({ closing: true }).restart.enabled, true);
  assert.equal(at({ signedIn: false }).record.enabled, false, 'signed out: sign in first');
  assert.equal(at({ signedIn: false, signingIn: true }).record.enabled, false);
  // No record shortcut working: no key shown beside it.
  assert.equal('accelerator' in item(appMenu({ ...base, keys: {} }), 'New Recording'), false);
});

test('the Mac app menu and the menu bar menu share their Help items', () => {
  const pick = (i) => ({ label: i.label, action: i.action, enabled: i.enabled });
  for (const status of ['idle', 'recording']) {
    const s = { ...base, status, updates: true };
    const tray = sub(trayMenu({ ...s, status: 'idle' }), 'Help');
    const app = menuOf(appMenu(s), 'Help').submenu;
    for (const label of ['Export Diagnostics', 'Check for Updates']) assert.deepEqual(pick(item(app, label)), pick(item(tray, label)));
    assert.deepEqual(pick(item(app, 'Restart Call.md')), { label: 'Restart Call.md', action: 'restart', enabled: status === 'idle' });
  }
});

test('each copy says what it copies: the recording link on a call, the page link in Recent Calls and beside a page message', () => {
  const read = (f) => require('fs').readFileSync(require('path').join(__dirname, '..', f), 'utf8');
  const main = read('main.js');
  assert.match(main, /case 'copy-link': \{[\s\S]*?return \{ ok: true, message: 'Recording link copied' \};/);
  assert.match(main, /case 'share-call': \{[\s\S]*?pageUrl \|\| player/);
  assert.match(main, /case 'open-videodb': \{[\s\S]*?openWeb\(pageUrl \|\| player\)/);
  assert.match(main, /async function copyCallPage\(id, pageOffer\) \{[\s\S]*?'Page link copied\. The page is back up\.' : 'Page link copied'/);
  assert.doesNotMatch(main, /'Link copied/);
  const html = read('ui/app.html');
  assert.doesNotMatch(html, /id="copy-link"|id="copy-summary"|id="show-files"/);
  const appJs = read('ui/app.js');
  assert.match(appJs, /Copies a link to this call/);
  assert.match(appJs, /Link copied/);
  assert.match(appJs, /Copy recording link/);
  assert.match(appJs, /Copy page link/);
  // The page message's own quiet action keeps its short label: it only shows beside the page's message.
  assert.match(read('lib/recorder.js'), /actions: \[\{ id: 'copy-page', label: 'Copy link', quiet: true \}\]/);
});

test('tray, controls and app menus keep action names short in every state', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    for (const status of ['idle', 'starting', 'recording', 'paused', 'stopping', 'signin']) {
      for (const shared of [true, false]) for (const signedIn of [true, false]) {
        const state = { ...base, status, platform, signedIn, updates: true, outOfCredits: true, muted: { them: true },
          recentCalls: [{ ...base.recentCalls[0], shared }], ai: { use: 'claude', state: 'setup' } };
        for (const menu of [trayMenu, controlsMenu, appMenu]) {
          const items = flatItems(menu(state));
          assert.ok(!items.some(i => i.action === 'unshare-page'));
          assert.ok(!items.some(i => i.label?.includes('ⓘ') || i.icon === 'info.circle'));
          for (const item of items) {
            // Call titles, status text and account values are data, not command names.
            if (!item.label || item.action === 'review-meeting' || (!item.action && !item.submenu && !item.role)) continue;
            assert.ok(item.label.split(/\s+/).length <= 4 && !item.label.endsWith('…'), item.label);
          }
          assert.ok(items.some(i => i.action === 'settings' && i.label === 'Settings'));
        }
      }
    }
  }
});

test('a side that stays off for the call can\'t be turned on from the menu', () => {
  const find = (s, label) => flatItems(trayMenu(s)).find((x) => x.label === label);
  const s = { ...base, status: 'recording', muted: { me: true, them: true } };
  assert.equal(find(s, 'Microphone').enabled, true);
  assert.ok(find(s, 'Turn Computer Audio On'));
  const off = { ...s, off: { me: true, them: true } };
  assert.equal(find(off, 'Microphone').enabled, false);
  assert.equal(find(off, 'Microphone').checked, false);
  assert.equal(find(off, 'Turn Computer Audio On'), undefined);
});
