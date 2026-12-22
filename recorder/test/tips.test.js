'use strict';

// Tips (lib/tips.js): which tip shows, where and when, and when a tip is done.

const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../lib/tips');

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const first = () => 0;
const last = () => 0.999;

// A context where every tip's condition holds; each test narrows it to the case.
const everything = {
  on: true,
  dnd: false,
  signedIn: true,
  showing: false,
  question: false,
  sharing: null,
  platform: 'darwin',
  recordKey: '⌥⇧C',
  lastStart: 'bar',
  txShown: true,
  txPopped: false,
  transcript: true,
  screenOn: true,
  answerReady: true,
  answerHere: false,
  openCalls: 'browser',
  calls: 3,
  assistant: null,
  connectDue: true, // the connect tip's offer is due (lib/connect-card.js connectTipDue)
  codex: true,
  meetingsSync: false,
  summary: true,
  summaryPrompt: '',
};
const idle = { ...everything, surface: 'idle', recording: false, idleAt: 0 };
const call = { ...everything, surface: 'call', recording: true, elapsedMs: 2 * MIN, callTipped: false };
const window = { ...everything, surface: 'window', recording: false, afterCall: false };

/** Every tip that can show for a context: each pick, from the first due to the last. */
function dueIds(ctx, seen = {}, now = NOW) {
  const ids = new Set();
  for (let i = 0; i < 40; i += 1) {
    const tip = T.nextTip(ctx, seen, now, () => i / 40);
    if (tip) ids.add(tip.id);
  }
  return [...ids].sort();
}

test('the tips and their words, as the approved design has them', () => {
  const words = T.TIPS.map((t) => [t.id, typeof t.title === 'function' ? t.title({ recordKey: '⌥⇧C', assistantName: 'Claude' }) : t.title, t.line, t.actions.map((a) => a.label).join(' · '), t.where.join(' ')]);
  assert.deepEqual(words, [
    ['live-ask', 'Ask Claude while the call happens', 'It follows the conversation and suggests what to ask next.', 'Ask now · Every call', 'call'],
    ['shortcut', 'Record from any app with ⌥⇧C', 'Press it again to pause or resume.', 'Change shortcut', 'idle'],
    ['pop-out', 'Pop out the transcript', 'Keep it beside your call in its own window.', 'Pop out', 'call'],
    ['pin', 'Mark a moment', 'Click any line in the transcript to pin it to the call.', 'Show transcript', 'call'],
    ['screen-pause', 'Showing something private?', 'Pause just the screen from its icon. Your audio keeps recording.', '', 'call'],
    ['answer-here', 'Chat with the meeting in Call.md', 'Ask about a call and read the answer on its page.', 'Try it', 'window'],
    ['open-calls', 'Calls open in your browser', 'Prefer the Call.md app? You can switch.', 'Change', 'after'],
    ['connect', 'Ask about any call', 'Connect Claude or ChatGPT to your calls.', 'Connect', 'idle window'],
    ['meetings', 'Keep your meetings up to date', 'Codex can fill in your meeting list for you.', 'Turn on', 'window'],
    ['summary-language', 'Summaries in one language', 'Choose the language for new summaries.', 'Choose', 'window'],
    ['summary-focus', "Pick the summary's focus", 'Decisions, risks, next steps: tell Call.md what matters.', 'Set focus', 'window'],
  ]);
  for (const t of T.TIPS) {
    assert.ok(t.where.every((w) => T.WHERE.includes(w)), `${t.id}: a known place`);
    assert.ok(t.actions.length <= (t.id === 'live-ask' ? 2 : 1), `${t.id}: one action, two only for Ask now · Every call`);
    assert.equal(T.tipById(t.id), t);
  }
  assert.equal(T.tipById('nope'), null);
  assert.equal(T.MAX_SHOWS, 6);
  assert.equal(T.CLOSES_DONE, 2);
  assert.equal(T.COOLDOWN_MS, 2 * DAY);
  assert.equal(T.IDLE_GAP_MS, DAY);
  assert.equal(T.CALL_QUIET_MS, MIN);
});

test('a tip comes as it shows: its id, title, line and actions, the shortcut as it is set', () => {
  const tip = T.nextTip({ ...idle, assistant: 'claude', connectDue: false, recordKey: 'Ctrl+Alt+Shift+C', platform: 'win32' }, {}, NOW, first);
  assert.deepEqual(tip, { id: 'shortcut', title: 'Record from any app with Ctrl+Alt+Shift+C', line: 'Press it again to pause or resume.', actions: [{ id: 'shortcut', label: 'Change shortcut' }] });
  tip.actions[0].label = 'changed';
  assert.equal(T.tipById('shortcut').actions[0].label, 'Change shortcut', 'a copy: the registry stays as it is');
});

test('each place offers only its own tips', () => {
  assert.deepEqual(dueIds(idle), ['connect', 'shortcut']);
  assert.deepEqual(dueIds(call), ['pin', 'pop-out', 'screen-pause']);
  assert.deepEqual(dueIds(window), ['answer-here', 'connect', 'meetings', 'summary-focus']);
  assert.deepEqual(dueIds({ ...window, afterCall: true }), ['answer-here', 'connect', 'meetings', 'open-calls', 'summary-focus'], 'the window soon after a call is "after" too');
  assert.equal(T.nextTip({ ...idle, surface: 'menu' }, {}, NOW), null, 'an unknown place offers none');
});

test('Show tips off, cards paused, or signed out: no tips anywhere', () => {
  for (const ctx of [idle, call, window]) {
    assert.ok(T.nextTip(ctx, {}, NOW), `${ctx.surface}: one shows`);
    assert.equal(T.nextTip({ ...ctx, on: false }, {}, NOW), null, `${ctx.surface}: off`);
    assert.equal(T.nextTip({ ...ctx, dnd: true }, {}, NOW), null, `${ctx.surface}: do not disturb`);
    assert.equal(T.nextTip({ ...ctx, signedIn: false }, {}, NOW), null, `${ctx.surface}: signed out`);
  }
});

test('one tip at a time, across the controls and the window', () => {
  for (const ctx of [idle, call, window]) assert.equal(T.nextTip({ ...ctx, showing: true }, {}, NOW), null, ctx.surface);
});

test('never while a question shows on the controls; the window is not covered by one', () => {
  assert.equal(T.nextTip({ ...idle, question: true }, {}, NOW), null);
  assert.equal(T.nextTip({ ...call, question: true }, {}, NOW), null);
  assert.ok(T.nextTip({ ...window, question: true }, {}, NOW));
});

test('never while the screen is shared; unknown sharing does not hold tips', () => {
  for (const ctx of [idle, call, window]) {
    assert.equal(T.nextTip({ ...ctx, sharing: true }, {}, NOW), null, ctx.surface);
    assert.ok(T.nextTip({ ...ctx, sharing: false }, {}, NOW), ctx.surface);
  }
});

test("never in a call's first minute, on the controls or in the window", () => {
  assert.equal(T.nextTip({ ...call, elapsedMs: 0 }, {}, NOW), null);
  assert.equal(T.nextTip({ ...call, elapsedMs: MIN - 1 }, {}, NOW), null);
  assert.equal(T.nextTip({ ...call, elapsedMs: undefined }, {}, NOW), null, 'no time yet');
  assert.ok(T.nextTip({ ...call, elapsedMs: MIN }, {}, NOW));
  assert.equal(T.nextTip({ ...window, recording: true, elapsedMs: 30_000 }, {}, NOW), null);
  assert.ok(T.nextTip({ ...window, recording: true, elapsedMs: 2 * MIN }, {}, NOW));
});

test('at most one tip per call', () => {
  assert.equal(T.nextTip({ ...call, callTipped: true }, {}, NOW), null);
  assert.equal(T.nextTip({ ...window, recording: true, elapsedMs: 2 * MIN, callTipped: true }, {}, NOW), null, 'the window during that call too');
  assert.equal(T.nextTip({ ...call, recording: false }, {}, NOW), null, 'the call place needs a recording');
});

test('at most one tip a day on the idle controls', () => {
  assert.equal(T.nextTip({ ...idle, idleAt: NOW - 3 * 3_600_000 }, {}, NOW), null);
  assert.equal(T.nextTip({ ...idle, idleAt: NOW - DAY + 1 }, {}, NOW), null);
  assert.ok(T.nextTip({ ...idle, idleAt: NOW - DAY }, {}, NOW));
  assert.equal(T.nextTip({ ...idle, recording: true, elapsedMs: 5 * MIN }, {}, NOW), null, 'not idle while recording');
  assert.ok(T.nextTip({ ...window, idleAt: NOW - MIN }, {}, NOW), 'the window has no daily cap of its own');
});

test('two days before the same tip comes back', () => {
  const ctx = { ...idle, assistant: 'claude', connectDue: false }; // the shortcut tip only
  const shown = (ago) => ({ shortcut: { shown: 1, done: false, closed: 0, last: NOW - ago } });
  assert.equal(T.nextTip(ctx, shown(DAY), NOW), null);
  assert.equal(T.nextTip(ctx, shown(2 * DAY - 1), NOW), null);
  assert.equal(T.nextTip(ctx, shown(2 * DAY), NOW).id, 'shortcut');
  assert.equal(T.nextTip(ctx, { shortcut: { shown: 1, last: 0 } }, NOW).id, 'shortcut', 'no time: never shown');
});

test('a tip that is done, shown six times or closed twice never shows again', () => {
  const ctx = { ...idle, assistant: 'claude', connectDue: false };
  const old = NOW - 30 * DAY;
  assert.equal(T.nextTip(ctx, { shortcut: { shown: 1, done: true, closed: 0, last: old } }, NOW), null, 'done');
  assert.equal(T.nextTip(ctx, { shortcut: { shown: 5, done: false, closed: 0, last: old } }, NOW).id, 'shortcut', 'five shows');
  assert.equal(T.nextTip(ctx, { shortcut: { shown: 6, done: false, closed: 0, last: old } }, NOW), null, 'six shows');
  assert.equal(T.nextTip(ctx, { shortcut: { shown: 2, done: false, closed: 1, last: old } }, NOW).id, 'shortcut', 'closed once');
  assert.equal(T.nextTip(ctx, { shortcut: { shown: 2, done: false, closed: 2, last: old } }, NOW), null, 'closed twice');
});

test('the tips that are due take turns at random', () => {
  assert.equal(T.nextTip(idle, {}, NOW, first).id, 'shortcut');
  assert.equal(T.nextTip(idle, {}, NOW, last).id, 'connect');
  assert.equal(T.nextTip(idle, {}, NOW, () => 1).id, 'connect', 'a value at the top end stays in range');
  assert.equal(T.nextTip(idle, {}, NOW, () => NaN).id, 'shortcut', 'a broken random number picks the first');
  const picked = new Set();
  for (let i = 0; i < 200; i += 1) picked.add(T.nextTip(window, {}, NOW).id);
  assert.deepEqual([...picked].sort(), ['answer-here', 'connect', 'meetings', 'summary-focus'], 'Math.random by default');
});

test('nothing is due: null', () => {
  const seen = Object.fromEntries(T.TIPS.map((t) => [t.id, { shown: 6, done: true, closed: 0, last: NOW }]));
  for (const ctx of [idle, call, window]) assert.equal(T.nextTip(ctx, seen, NOW), null);
  assert.equal(T.nextTip(null, {}, NOW), null);
});

test('platforms: no screen tip on Linux; Chat with the meeting on every platform where Codex is ready', () => {
  assert.deepEqual(dueIds({ ...call, platform: 'linux' }), ['pin', 'pop-out']);
  assert.deepEqual(dueIds({ ...call, platform: 'win32' }), ['pin', 'pop-out', 'screen-pause']);
  assert.deepEqual(dueIds({ ...window, platform: 'win32' }), ['answer-here', 'connect', 'meetings', 'summary-focus'], 'Windows too, since Answers run there');
  assert.deepEqual(dueIds({ ...window, platform: 'win32', answerReady: false }), ['connect', 'meetings', 'summary-focus'], 'not where Codex can\'t run');
  assert.deepEqual(dueIds({ ...window, platform: 'linux' }), ['answer-here', 'connect', 'meetings', 'summary-focus']);
});

test('the shortcut tip: a shortcut that is set, the last recording started from the bar, not GNOME on Wayland', () => {
  const ctx = { ...idle, assistant: 'claude', connectDue: false };
  assert.equal(T.nextTip(ctx, {}, NOW).id, 'shortcut');
  assert.equal(T.nextTip({ ...ctx, recordKey: '' }, {}, NOW), null, 'no shortcut registered');
  assert.equal(T.nextTip({ ...ctx, lastStart: 'hotkey' }, {}, NOW), null, 'started with the shortcut already');
  assert.equal(T.nextTip({ ...ctx, lastStart: null }, {}, NOW), null, 'no recording yet');
  assert.equal(T.nextTip({ ...ctx, platform: 'linux', gnomeWayland: true }, {}, NOW), null);
  assert.equal(T.nextTip({ ...ctx, platform: 'linux', gnomeWayland: false }, {}, NOW).id, 'shortcut');
  assert.equal(T.gnomeWayland({ XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }), true);
  assert.equal(T.gnomeWayland({ XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'GNOME' }), false);
  assert.equal(T.gnomeWayland({ XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' }), false);
  assert.equal(T.gnomeWayland({ WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }), true, 'no session type, but a Wayland display');
  assert.equal(T.gnomeWayland({ XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'GNOME' }), false, 'the session type wins');
  assert.equal(T.gnomeWayland({ WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'KDE' }), false);
  assert.equal(T.gnomeWayland(), false);
});

test('the call tips: the transcript showing and never popped out; a transcript to pin from; a screen recorded', () => {
  assert.deepEqual(dueIds({ ...call, txPopped: true }), ['pin', 'screen-pause']);
  assert.deepEqual(dueIds({ ...call, txShown: false }), ['pin', 'screen-pause']);
  assert.deepEqual(dueIds({ ...call, transcript: false }), ['pop-out', 'screen-pause']);
  assert.deepEqual(dueIds({ ...call, screenOn: false }), ['pin', 'pop-out']);
});

test('the window tips: Codex and its switches, Open finished calls in, the summary prompt, and three calls', () => {
  assert.deepEqual(dueIds({ ...window, answerReady: false }), ['connect', 'meetings', 'summary-focus']);
  assert.deepEqual(dueIds({ ...window, answerHere: true }), ['connect', 'meetings', 'summary-focus']);
  assert.deepEqual(dueIds({ ...window, codex: false }), ['answer-here', 'connect', 'summary-focus']);
  assert.deepEqual(dueIds({ ...window, meetingsSync: true }), ['answer-here', 'connect', 'summary-focus']);
  assert.deepEqual(dueIds({ ...window, assistant: 'chatgpt', connectDue: false }), ['answer-here', 'meetings', 'summary-focus']);
  assert.deepEqual(dueIds({ ...window, summaryPrompt: 'Risks first' }), ['answer-here', 'connect', 'meetings']);
  assert.deepEqual(dueIds({ ...window, summary: false }), ['answer-here', 'connect', 'meetings']);
  assert.deepEqual(dueIds({ ...window, calls: 2, afterCall: true }), ['answer-here', 'connect', 'meetings']);
  assert.deepEqual(dueIds({ ...window, openCalls: 'app', afterCall: true }), ['answer-here', 'connect', 'meetings', 'summary-focus']);
});

test('summary language uses two distinct ready calls, only in the window and only on Automatic', () => {
  const id = 'summary-language';
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const ctx = { ...window, summaryOnly: true, summaryLanguage: 'auto', summaryCall: a };
  for (const change of [{ summaryCall: null }, { summaryLanguage: 'hi' }, { summary: false }, { on: false }, { dnd: true }, { showing: true }, { sharing: true }, { recording: true }, { surface: 'idle' }]) {
    assert.equal(T.nextTip({ ...ctx, ...change }, {}, NOW), null);
  }
  assert.deepEqual(T.nextTip(ctx, {}, NOW).actions, [{ id, label: 'Choose' }]);
  let seen = T.markTip({}, id, 'shown', NOW, a);
  seen = T.markTip(seen, id, 'closed', NOW);
  assert.deepEqual(T.markTip(seen, id, 'shown', NOW + DAY, a), seen);
  assert.equal(T.nextTip(ctx, seen, NOW + 4 * DAY), null);
  const other = { ...ctx, summaryCall: b };
  assert.equal(T.nextTip(other, seen, NOW + MIN).id, id);
  assert.equal(T.nextTip(other, T.markTip(seen, id, 'used', NOW), NOW + DAY), null);
  seen = T.markTip(seen, id, 'shown', NOW + MIN, b);
  assert.equal(seen[id].shown, 2);
  assert.equal(seen[id].done, true);
  assert.equal(T.nextTip(ctx, seen, NOW + 4 * DAY), null);
});

test('the window counts only a saved, visible offer and Choose opens the language select', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const main = fs.readFileSync(require.resolve('../main'), 'utf8');
  let call = 'first', seen = {}, focus, writable = false;
  const context = vm.createContext({
    process, crypto: require('node:crypto'), Tips: T, recorder: {}, auth: {}, quitting: false, exiting: false,
    appWindow: {
      readySummary: () => call, refresh() {},
      window: () => ({ isVisible: () => true, isMinimized: () => false }),
    },
    SS: { sharingFrom: () => false }, screenWindows: async () => [], RECORD_PLATFORM: 'darwin',
    log() {}, track() {}, openSettings: opts => { focus = opts.focus; },
    getSettings: () => ({ tips: { seen } }),
    trySettings: patch => { if (writable) seen = patch.tips.seen; return writable; },
    setSettings: patch => { seen = patch.tips.seen; },
  });
  vm.runInContext(main.slice(main.indexOf('const TIP_MINUTE_MS'), main.indexOf('// ---', main.indexOf('function tipDone('))), context);
  context.tipContext = () => ({ ...window, summaryLanguage: 'auto' });
  const offer = () => context.considerTip('window', true);
  const id = 'summary-language';
  assert.equal(await offer(), null, 'no count could be saved');
  writable = true;
  assert.equal((await offer()).id, id);
  assert.equal(seen[id].shown, 1);
  assert.ok(!JSON.stringify(seen).includes(call));
  context.closeTip(id);
  assert.equal(await offer(), null);
  call = 'second';
  const tip = await offer();
  assert.equal(seen[id].shown, 2);
  assert.ok(context.useTip(tip.id, tip.actions[0].id, 'window'));
  assert.equal(focus, 'summary-language');
  call = 'third';
  assert.equal(await offer(), null);
});

test('markTip: a show counts and says when; the sixth makes it done', () => {
  let seen = T.markTip({}, 'pin', 'shown', NOW);
  assert.deepEqual(seen, { pin: { shown: 1, done: false, closed: 0, last: NOW } });
  for (let i = 2; i <= 5; i += 1) seen = T.markTip(seen, 'pin', 'shown', NOW + i);
  assert.deepEqual(seen.pin, { shown: 5, done: false, closed: 0, last: NOW + 5 });
  seen = T.markTip(seen, 'pin', 'shown', NOW + 6);
  assert.deepEqual(seen.pin, { shown: 6, done: true, closed: 0, last: NOW + 6 });
});

test('markTip: its action used, or its feature used another way, makes it done', () => {
  assert.equal(T.markTip({}, 'pop-out', 'used', NOW)['pop-out'].done, true);
  assert.deepEqual(T.markTip({}, 'pin', 'done', NOW), { pin: { shown: 0, done: true, closed: 0, last: 0 } }, 'done before it ever showed');
});

test('markTip: closed once counts; closed twice is done', () => {
  const once = T.markTip({ connect: { shown: 1, done: false, closed: 0, last: NOW } }, 'connect', 'closed', NOW);
  assert.deepEqual(once.connect, { shown: 1, done: false, closed: 1, last: NOW });
  assert.deepEqual(T.markTip(once, 'connect', 'closed', NOW).connect, { shown: 1, done: true, closed: 2, last: NOW });
});

test('markTip: an unknown tip or event changes nothing, and the saved counts are never changed in place', () => {
  const saved = { pin: { shown: 1, done: false, closed: 0, last: NOW } };
  assert.deepEqual(T.markTip(saved, 'nope', 'shown', NOW), saved);
  assert.deepEqual(T.markTip(saved, 'pin', 'seen', NOW), saved);
  const next = T.markTip(saved, 'pin', 'shown', NOW + 1);
  assert.equal(saved.pin.shown, 1);
  assert.equal(next.pin.shown, 2);
});

test('cleanSeen: whole counts, a switch and a time; broken entries go; other ids stay', () => {
  assert.deepEqual(T.cleanSeen(null), {});
  assert.deepEqual(T.cleanSeen([1]), {});
  assert.deepEqual(
    T.cleanSeen({ pin: { shown: 2.7, done: 'yes', closed: -1, last: 'x' }, 'later-tip': { shown: 1, done: true, closed: 0, last: NOW }, 'Bad Id': { shown: 1 }, broken: 3 }),
    { pin: { shown: 2, done: false, closed: 0, last: 0 }, 'later-tip': { shown: 1, done: true, closed: 0, last: NOW } }
  );
  assert.equal(T.cleanSeen({ pin: { shown: 1e9 } }).pin.shown, 999);
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`t${i}`, { shown: 1 }]));
  assert.equal(Object.keys(T.cleanSeen(many)).length, 40);
});

test('isDone: done, six shows or two closes', () => {
  assert.equal(T.isDone(null), false);
  assert.equal(T.isDone({ shown: 5, closed: 1 }), false);
  assert.equal(T.isDone({ done: true }), true);
  assert.equal(T.isDone({ shown: 6 }), true);
  assert.equal(T.isDone({ closed: 2 }), true);
});

test('Ask Claude while the call happens: an assistant connected, the during-call switch off, five minutes in, not sharing', () => {
  const ready = { ...call, assistant: 'claude', assistantName: 'Claude', openDuring: false, elapsedMs: 5 * MIN };
  const others = { 'pop-out': { done: true }, pin: { done: true }, 'screen-pause': { done: true } };
  const tip = T.nextTip(ready, others, NOW);
  assert.deepEqual(tip, { id: 'live-ask', title: 'Ask Claude while the call happens', line: 'It follows the conversation and suggests what to ask next.', actions: [{ id: 'ask', label: 'Ask now', primary: true }, { id: 'every', label: 'Every call', quiet: true }] });
  assert.equal(T.nextTip({ ...ready, assistantName: 'ChatGPT', assistant: 'chatgpt' }, others, NOW).title, 'Ask ChatGPT while the call happens');
  assert.equal(T.nextTip({ ...ready, assistantName: null }, others, NOW), null, 'never guess an assistant name');
  assert.equal(T.nextTip({ ...ready, assistant: null }, others, NOW), null, 'no assistant connected');
  assert.equal(T.nextTip({ ...ready, openDuring: true }, others, NOW), null, 'the switch is on already');
  assert.equal(T.nextTip({ ...ready, elapsedMs: 5 * MIN - 1 }, others, NOW), null, 'before five minutes');
  assert.equal(T.nextTip({ ...ready, sharing: true }, others, NOW), null, 'sharing');
  assert.equal(T.nextTip({ ...ready, platform: 'linux' }, others, NOW).id, 'live-ask', 'every platform');
  assert.equal(T.LIVE_ASK_MS, 5 * MIN);
});
