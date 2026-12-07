'use strict';

// The menu bar menu and the right-click menu in every state the user can be in.

const test = require('node:test');
const assert = require('node:assert/strict');
const { trayMenu, controlsMenu, mcpItems, header, shortTitle, whenWord, timeLeft, sendingLine, flatItems, menuSymbolImage, fitInBox, ICONS } = require('../lib/menus');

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
  keys: { record: 'Alt+Shift+R', stop: 'Alt+Shift+.' },
  mcp: { url: 'https://mcp.videodb.io/mcp', docs: 'https://videodb.io/agents' },
};
const labels = (items) => items.filter((i) => i.type !== 'separator').map((i) => i.label);
const item = (items, label) => flatItems(items).find((i) => i.label === label);
const sub = (items, prefix) => items.find((i) => i.submenu && i.label.startsWith(prefix)).submenu;

test('not recording: the whole menu, Title Case, with submenus', () => {
  const m = trayMenu(base);
  assert.deepEqual(labels(m), [
    'Call.md · Ready to record',
    'Use Your Calls In',
    'Connect Claude…',
    'Connect ChatGPT…',
    'Start Recording',
    'Microphone',
    'Recent Calls',
    'Other AI Apps',
    'Show Floating Controls',
    'Show Live Transcript',
    'Settings…',
    'Help',
    'alex@example.com',
    'Quit Call.md',
  ]);
  assert.equal(m[0].enabled, false, 'the first line is a status, not a button');
  assert.equal(item(m, 'Start Recording').accelerator, 'Alt+Shift+R');
  assert.equal(item(m, 'Settings…').accelerator, 'CommandOrControl+,');
  assert.equal(item(m, 'Quit Call.md').accelerator, 'CommandOrControl+Q');
  assert.deepEqual(labels(sub(m, 'Help')), ['Set Up Call.md…', 'Export Diagnostics…', 'Restart Call.md']);
  assert.deepEqual(labels(sub(trayMenu({ ...base, updates: true }), 'Help')), ['Set Up Call.md…', 'Check for Updates…', 'Export Diagnostics…', 'Restart Call.md']);
  assert.deepEqual(labels(sub(m, 'alex@')), ['Add Credits…', 'Sign Out']);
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

test('Recent Calls: the last calls with when and how long, each to its page, one still processing says so, then All Calls…', () => {
  const calls = sub(trayMenu(base), 'Recent Calls');
  assert.deepEqual(labels(calls), ['Weekly sync · Today 11:02 · 32 min', 'Design review · Yesterday · 47 min', 'All Calls…']);
  assert.equal(calls[calls.length - 1].action, 'all-calls');
  const busy = sub(trayMenu({ ...base, recentCalls: [{ ...base.recentCalls[0], processing: true }] }), 'Recent Calls');
  assert.deepEqual([busy[0].label, busy[0].action, busy[0].id], ['Weekly sync · Processing', 'review-meeting', 'm1']);
  assert.deepEqual(calls.slice(0, 2).map((c) => [c.action, c.id]), [['review-meeting', 'm1'], ['review-meeting', 'm2']]);
  assert.deepEqual(labels(sub(trayMenu({ ...base, recentCalls: [] }), 'Recent Calls')), ['No Calls Yet', 'All Calls…']);
  assert.equal(whenWord(at(3, 10, 0), NOW), 'Sat');
  assert.equal(whenWord(at(20, 10, 0), NOW), '4 Nov');
  // The right-click menu has the calls, not All Calls….
  assert.deepEqual(labels(sub(controlsMenu(base), 'Recent Calls')), ['Weekly sync · Today 11:02 · 32 min', 'Design review · Yesterday · 47 min']);
});

test('Claude and ChatGPT first: Connect each until one is connected, then Ask it; the MCP server in the menu bar menu only [CONN-01, CONN-10]', () => {
  const m = trayMenu(base);
  assert.equal(m[2].label, 'Use Your Calls In');
  assert.equal(m[2].enabled, false, 'a heading, not a button');
  assert.deepEqual([m[3], m[4]].map((i) => [i.label, i.icon, i.action]), [['Connect Claude…', 'logo:claude', 'connect-claude'], ['Connect ChatGPT…', 'logo:chatgpt', 'connect-chatgpt']]);
  assert.deepEqual(labels(sub(m, 'Other AI Apps')), ['Copy MCP Server Address', 'How to Connect Other Apps…']);
  assert.equal(item(m, 'How to Connect Other Apps…').action, 'mcp-steps');
  // Connected (through Call.md): Ask it at the top; AI Apps ▸ has it, Connect for the other, and the MCP server.
  const claude = trayMenu({ ...base, ai: { use: 'claude', state: 'setup', other: 'chatgpt' } });
  assert.deepEqual([claude[2].label, claude[2].icon, claude[2].action], ['Ask Claude About the Last Call', 'logo:claude', 'ask-claude']);
  assert.ok(!flatItems(claude).some((i) => i.label === 'Use Your Calls In'));
  assert.deepEqual(labels(sub(claude, 'AI Apps')), ['Ask Claude · Connected', 'Connect ChatGPT…', 'Copy MCP Server Address', 'How to Connect Other Apps…']);
  // The other one, once connected too, is asked from here rather than connected again.
  const both = trayMenu({ ...base, ai: { use: 'claude', state: 'setup', other: 'chatgpt', otherState: 'setup' } });
  assert.deepEqual(sub(both, 'AI Apps').slice(0, 2).map((i) => [i.label, i.action]), [['Ask Claude · Connected', 'ask-claude'], ['Ask ChatGPT · Connected', 'ask-chatgpt']]);
  // Signed out there is no account to connect: neither menu offers it.
  for (const menu of [trayMenu({ ...base, signedIn: false }), controlsMenu({ ...base, signedIn: false })]) assert.ok(!flatItems(menu).some((i) => /^(connect|ask)-/.test(i.action || '')));
  const opened = trayMenu({ ...base, ai: { use: 'chatgpt', state: 'opened', other: 'claude' } });
  assert.equal(opened[2].label, 'Ask ChatGPT About the Last Call');
  assert.deepEqual(labels(sub(opened, 'AI Apps')).slice(0, 2), ['Ask ChatGPT', 'Connect Claude…'], 'only confirmed or used says Connected');
  // The right-click menu: the same first lines, never the MCP server.
  assert.deepEqual(labels(controlsMenu(base)).slice(2, 5), ['Use Your Calls In', 'Connect Claude…', 'Connect ChatGPT…']);
  for (const s of [base, { ...base, status: 'recording', title: 'x' }, { ...base, ai: { use: 'claude', state: 'setup' } }]) {
    assert.equal(flatItems(controlsMenu(s)).some((i) => /MCP/.test(i.label || '') || /^mcp-/.test(i.action || '')), false);
  }
  // A build on the test servers has no link to the page that names the real address.
  assert.deepEqual(labels(mcpItems({ ...base, mcp: { url: 'x', docs: null } })), ['Copy MCP Server Address']);
});

test('recording: Pause and Stop, the switches, Ask; nothing that would cut the call', () => {
  const m = trayMenu({ ...base, status: 'recording', title: 'Design review', ai: { use: 'claude', state: 'setup' } });
  assert.deepEqual(labels(m), ['Recording · Design review', 'Ask Claude About This Call', 'Pause', 'Stop Recording', 'Microphone', 'Show Floating Controls', 'Show Live Transcript', 'Settings…', 'Quit Call.md']);
  assert.equal(item(m, 'Pause').icon, ICONS.pause);
  assert.equal(item(m, 'Stop Recording').accelerator, 'Alt+Shift+.');
  const paused = trayMenu({ ...base, status: 'paused', title: 'Design review' });
  assert.equal(paused[0].label, 'Paused · Design review');
  assert.equal(item(paused, 'Resume').icon, ICONS.resume);
});

test('starting, saving and waiting for sign-in', () => {
  const starting = trayMenu({ ...base, status: 'starting' });
  assert.equal(starting[0].label, 'Starting');
  assert.equal(item(starting, 'Cancel Recording').action, 'stop');
  assert.equal(item(starting, 'Cancel Recording').accelerator, 'Alt+Shift+.');
  assert.ok(labels(controlsMenu({ ...base, status: 'starting' })).includes('Cancel Recording'));
  const saving = trayMenu({ ...base, status: 'stopping', title: 'x' });
  assert.equal(header({ ...base, status: 'stopping' }), 'Saving the recording');
  assert.equal(item(saving, 'Start Recording').enabled, false);
  for (const s of [
    { ...base, status: 'signin', signedIn: false, email: null, signingIn: true },
    { ...base, status: 'idle', signedIn: false, email: null, signingIn: true },
  ]) {
    const m = trayMenu(s);
    assert.equal(m[0].label, 'Waiting for sign-in', s.status);
    assert.equal(item(m, 'Open the Sign-In Page Again').action, 'signin-reopen');
    assert.equal(labels(flatItems(m)).filter((l) => l === 'Cancel Sign-In').length, 1, 'once');
    assert.equal(item(m, 'Sign In with VideoDB…'), undefined);
  }
});

test('restart, setup and sign out only while nothing is starting, recording or saving', () => {
  assert.equal(item(trayMenu(base), 'Restart Call.md').enabled, true);
  for (const status of ['signin', 'starting', 'stopping']) {
    const m = trayMenu({ ...base, status, title: 'x' });
    assert.equal(item(m, 'Restart Call.md').enabled, false, status);
    assert.equal(item(m, 'Set Up Call.md…').enabled, false, status);
    const out = flatItems(m).find((i) => i.action === 'signout');
    if (out) assert.equal(out.enabled, false, status);
  }
  for (const status of ['recording', 'paused']) assert.equal(flatItems(trayMenu({ ...base, status, title: 'x' })).some((i) => ['restart', 'signout', 'setup'].includes(i.action)), false, status);
});

test('Ask names the call it is about: this one while recording or saving, the last one otherwise', () => {
  const ai = { use: 'claude', state: 'setup' };
  assert.ok(item(trayMenu({ ...base, ai, status: 'recording', title: 'x' }), 'Ask Claude About This Call'));
  assert.ok(item(trayMenu({ ...base, ai, status: 'stopping' }), 'Ask Claude About This Call'));
  assert.ok(item(trayMenu({ ...base, ai }), 'Ask Claude About the Last Call'));
  assert.ok(item(controlsMenu({ ...base, ai }), 'Ask Claude About the Last Call'));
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
  assert.equal(out[0].label, 'Call.md · Not signed in');
  assert.equal(item(out, 'Sign In with VideoDB…').action, 'signin');
  const broke = trayMenu({ ...base, outOfCredits: true });
  assert.equal(broke.find((i) => i.action === 'credits').label, 'Add VideoDB Credits…', 'on the first screen');
  assert.equal(item(broke, 'Start Recording').enabled, true, 'Start Recording checks the balance again');
});

test('every clickable item has an action, and one with no checkmark an icon; the app has one name', () => {
  const states = [
    base,
    { ...base, status: 'recording', title: 'x', askable: true, outOfCredits: true },
    { ...base, status: 'paused', title: 'x' },
    { ...base, signedIn: false, widgetVisible: false },
    { ...base, status: 'signin', signedIn: false, signingIn: true },
    { ...base, status: 'starting' },
    { ...base, status: 'stopping', askable: true },
  ];
  for (const s of states) {
    for (const menu of [trayMenu(s), controlsMenu(s)]) {
      for (const it of flatItems(menu)) {
        if (it.type === 'separator' || (it.enabled === false && !it.action)) continue;
        assert.ok(it.action || it.submenu, `${it.label} has an action`);
        if (it.type !== 'checkbox' && it.action !== 'review-meeting') assert.ok(it.icon, `${it.label} has an icon`);
        assert.ok(!/call-md/.test(it.label), `${it.label} says Call.md`);
        assert.ok(!/\u2014/.test(it.label), 'no em dashes');
      }
    }
  }
});

test('the right-click menu: recording actions first, then the switches, Claude and ChatGPT, then Hide', () => {
  const m = controlsMenu({ ...base, status: 'recording', title: 'x', ai: { use: 'claude', state: 'setup' } });
  assert.deepEqual(labels(m), ['Pause', 'Stop Recording', 'Microphone', 'Ask Claude About This Call', 'Recent Calls', 'Show Live Transcript', 'Settings…', 'Hide Floating Controls']);
  assert.deepEqual(labels(controlsMenu(base)), ['Start Recording', 'Microphone', 'Use Your Calls In', 'Connect Claude…', 'Connect ChatGPT…', 'Recent Calls', 'Show Live Transcript', 'Settings…', 'Hide Floating Controls']);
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
