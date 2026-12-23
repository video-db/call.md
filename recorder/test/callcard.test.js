'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../lib/callcard');

const NOW = Date.parse('2026-11-26T10:02:00');
const ctx = (extra = {}) => ({ recording: false, detectCalls: true, muted: [], dismissed: new Map(), events: [], now: NOW, ...extra });
const detected = (app) => ({ kind: 'detected', at: NOW, camera: false, microphone: true, app });

test('titles follow the app, as Granola does: Huddle for Slack, Call for FaceTime and WhatsApp, else Meeting', () => {
  assert.equal(C.detectedTitle('com.tinyspeck.slackmacgap'), 'Huddle detected');
  assert.equal(C.detectedTitle('com.apple.FaceTime'), 'Call detected');
  assert.equal(C.detectedTitle('5319275A.WhatsAppDesktop_cv1g1gvanyjgm'), 'Call detected');
  assert.equal(C.detectedTitle('us.zoom.xos'), 'Meeting detected');
  assert.equal(C.appInfo('us.zoom.xos').name, 'Zoom');
  assert.equal(C.appInfo('Zoom.exe').name, 'Zoom');
  assert.equal(C.appInfo('com.example.voicenotes').name, 'Voicenotes', 'an unknown app reads from its id');
  assert.equal(C.appInfo(null).name, 'An app');
});

test('a detected call gets a card unless something records, calls are off, the app is muted or "Not now" holds', () => {
  const card = C.detectedCard(detected('us.zoom.xos'), ctx());
  assert.deepEqual([card.kind, card.title, card.sub, card.action.id, card.ttlMs, card.close], ['detected', 'Meeting detected', '', 'record', 30_000, 'not-now']);
  assert.equal(card.label, 'Meeting detected. Zoom is using your microphone', 'the app stays in the accessible name only');
  assert.deepEqual(card.menu.map((m) => m.id), ['not-now', 'mute', 'settings']);
  assert.equal(card.menu[1].label, 'Ignore this app');
  assert.equal(C.detectedCard(detected('us.zoom.xos'), ctx({ recording: true })), null);
  assert.equal(C.detectedCard(detected('us.zoom.xos'), ctx({ detectCalls: false })), null);
  assert.equal(C.detectedCard(detected('us.zoom.xos'), ctx({ muted: ['us.zoom.xos'] })), null);
  assert.equal(C.detectedCard(detected('us.zoom.xos'), ctx({ dismissed: new Map([['us.zoom.xos', NOW + 1000]]) })), null);
  assert.ok(C.detectedCard(detected('us.zoom.xos'), ctx({ dismissed: new Map([['us.zoom.xos', NOW - 1]]) })), '"Not now" ran out');
  assert.equal(C.detectedCard({ kind: 'ended' }, ctx()), null);
});

test('detected call menus name the app in the tooltip and keep actions short', () => {
  for (const [app, name] of [['com.microsoft.teams2', 'Microsoft Teams'], ['chrome.exe', 'Google Chrome'], ['Cisco Webex Meetings', 'Cisco Webex Meetings']]) {
    const { menu } = C.detectedCard(detected(app), ctx());
    for (const { label } of menu) assert.ok(label.split(/\s+/).length <= 4 && !label.endsWith('…'), label);
    const mute = menu.find(m => m.id === 'mute');
    assert.equal(mute.label, 'Ignore this app');
    assert.equal(mute.toolTip, 'Never ask about calls in ' + name);
  }
});

test('a call within 15 minutes of an event takes its name, with a solid line', () => {
  const events = [
    { id: 'e1', title: 'Weekly sync', start: new Date(NOW - 2 * 60_000).toISOString(), end: new Date(NOW + 28 * 60_000).toISOString() },
    { id: 'e2', title: 'Later', start: new Date(NOW + 40 * 60_000).toISOString(), end: new Date(NOW + 70 * 60_000).toISOString() },
  ];
  const card = C.detectedCard(detected('us.zoom.xos'), ctx({ events }));
  assert.deepEqual([card.line, card.title, card.eventId, card.recordTitle], ['solid', 'Weekly sync', 'e1', 'Weekly sync']);
  assert.equal(card.sub, 'Zoom · ' + new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(Date.parse(events[0].start)));
  assert.equal(C.matchEvent(events, NOW + 60 * 60_000), null, 'past the first one, 20 min after the next one started: no match');
  assert.equal(C.matchEvent(events, NOW + 30 * 60_000).id, 'e2', '10 min before the next one: that one');
});

test('the calendar card: Join Zoom & record with a link, Record without, Stop and record while recording another', () => {
  const ev = { id: 'e1', title: 'Weekly sync', start: '2026-11-26T10:00:00', end: '2026-11-26T10:30:00', link: 'https://us02web.zoom.us/j/123' };
  const join = C.calendarCard(ev, NOW);
  const times = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).formatRange(Date.parse(ev.start), Date.parse(ev.end));
  assert.deepEqual([join.kind, join.title, join.sub, join.action.id, join.action.label, join.when, join.close], ['calendar', 'Weekly sync', times + ' · Zoom', 'join', 'Join and record', '', 'skip']);
  assert.equal(C.calendarCard({ ...ev, link: 'https://meet.google.com/abc-defg-hij' }, NOW).sub, times + ' · Meet');
  assert.equal(C.calendarCard(ev, Date.parse('2026-11-26T09:58:00')).when, '', 'no countdown beside the title: the time range says when');
  assert.equal(C.calendarCard({ ...ev, link: undefined }, NOW).action.id, 'record');
  assert.equal(C.calendarCard(ev, NOW, { busy: true }).action.id, 'switch');
  assert.equal(C.calendarCard(ev, Date.parse('2026-11-26T09:58:00')).menu[0].label, 'Not this one');
});

test('calendar reminders use the system clock in both 12-hour and 24-hour locales', () => {
  const { execFileSync } = require('node:child_process');
  const event = { id: 'e', start: '2026-11-26T13:00:00', end: '2026-11-26T13:30:00' };
  const script = `const C = require(${JSON.stringify(require.resolve('../lib/callcard'))});
    process.stdout.write(C.calendarCard(${JSON.stringify(event)}, Date.now()).sub);`;
  for (const locale of ['en-US', 'en-GB']) {
    const lang = locale.replace('-', '_') + '.UTF-8';
    const sub = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, LANG: lang, LC_ALL: lang } });
    const clock = new Intl.DateTimeFormat(locale, { timeStyle: 'short' });
    assert.equal(sub, clock.formatRange(Date.parse(event.start), Date.parse(event.end)));
  }
});

test('a call that ends while recording offers to stop, naming the app and the length', () => {
  const card = C.endedCard({ kind: 'ended', at: NOW }, { recording: true, title: 'Weekly sync', startedAt: NOW - 45 * 60_000, app: 'us.zoom.xos', now: NOW });
  assert.deepEqual([card.title, card.sub, card.action.id, card.menu[0].id], ['The Zoom call ended', 'Weekly sync · 45 min', 'stop', 'keep']);
  assert.equal(C.endedCard({ kind: 'ended' }, { recording: true, title: 'x', startedAt: NOW, app: null, now: NOW }).title, 'The call ended');
  assert.equal(C.endedCard({ kind: 'ended' }, { recording: false, now: NOW }), null);
});

test('a call noticed by the camera alone: the app in front names it; else "Camera on" or "Microphone in use", never "An app"', () => {
  const cam = { kind: 'detected', at: NOW, camera: true, microphone: false, app: null };
  const guessed = C.detectedCard({ ...cam, guess: 'com.google.Chrome' }, ctx());
  assert.deepEqual([guessed.title, guessed.sub, guessed.label, guessed.recordTitle], ['Meeting detected', '', 'Meeting detected. Google Chrome is using your camera', 'Meeting']);
  assert.deepEqual(guessed.menu.map((m) => m.id), ['not-now', 'settings'], 'a guess is never muted by');
  assert.deepEqual([C.detectedCard(cam, ctx()).sub, C.detectedCard(cam, ctx()).label, C.detectedCard(cam, ctx()).recordTitle], ['', 'Meeting detected. Your camera is on', 'Meeting']);
  assert.equal(C.detectedCard({ ...cam, camera: false, microphone: true }, ctx()).label, 'Meeting detected. Your microphone is in use');
  assert.equal(C.detectedCard(detected('us.zoom.xos'), ctx()).recordTitle, 'Zoom call');
});

test('knownCallApp: only the call apps and browsers of the card\'s table, with macOS helpers and Windows names in any case, record without asking', () => {
  for (const id of ['us.zoom.xos', 'Zoom.exe', 'com.microsoft.teams2', 'com.tinyspeck.slackmacgap', 'com.apple.FaceTime', 'com.google.Chrome', 'com.google.Chrome.helper', 'msedge.exe', 'company.thebrowser.Browser']) assert.equal(C.knownCallApp(id), true, id);
  for (const id of ['com.electron.wispr-flow', 'Wispr Flow.exe', 'com.example.voicenotes', 'com.google', 'com', '', null, undefined]) assert.equal(C.knownCallApp(id), false, String(id));
});

test('holdMs and quietsApp: a call app, a browser or the camera asks at once; another app on the microphone waits 30 s, and its unanswered card keeps it quiet', () => {
  const sig = (app, camera = false) => ({ kind: 'detected', app, camera, microphone: !camera });
  for (const s of [sig('us.zoom.xos'), sig('Zoom.exe'), sig('com.google.Chrome.helper'), sig(null, true), sig('com.electron.wispr-flow', true), { kind: 'ended' }]) assert.equal(C.holdMs(s), 0, JSON.stringify(s));
  for (const s of [sig('com.example.voicenotes'), sig('Voice Notes.exe'), sig('com.example.podcast'), sig(null)]) assert.equal(C.holdMs(s), C.HOLD_MS, JSON.stringify(s));
  assert.equal(C.HOLD_MS, 30_000);
  assert.equal(C.quietsApp({ kind: 'detected', app: 'com.example.voicenotes' }), true);
  assert.equal(C.quietsApp({ kind: 'detected', app: null }), false, 'a card that names no app (the camera alone; always so on Windows) silences nothing');
  assert.equal(C.quietsApp({ kind: 'detected', app: 'us.zoom.xos' }), false);
  assert.equal(C.quietsApp({ kind: 'calendar', app: 'com.example.voicenotes' }), false);
});

const step = (signal, extra = {}) => C.meetingStep(signal, { settings: {}, cards: [], dismissed: new Map(), dnd: false, status: 'idle', info: { busy: false, recording: false }, events: [], now: NOW, ...extra });
const soon = [{ id: 'e1', title: 'Weekly sync', start: new Date(NOW + 2 * 60_000).toISOString(), end: new Date(NOW + 32 * 60_000).toISOString(), link: 'https://zoom.us/j/1' }];

test('recognized non-call microphone apps (screen recorders, dictation, voice assistants) never offer or automatically start a recording', () => {
  const nonCallIds = [
    // Screen recorders
    'com.timpler.screenstudio', 'com.timpler.screenstudio.helper', 'com.timpler.screenstudio.helper.renderer', 'Screen Studio', 'screenstudio.exe',
    'com.loom.desktop', 'loom.exe', 'com.obsproject.obs-studio', 'obs64.exe',
    'pl.maketheweb.cleanshotx', 'com.wulkano.kap', 'com.apple.QuickTimePlayerX', 'com.apple.screencaptureui',
    'com.techsmith.camtasia2024', 'com.techsmith.camtasia2024.helper', 'com.techsmith.snagit2024', 'com.techsmith.snagit.helper', 'net.telestream.screenflow10',
    'com.descript.beachcube', 'tv.tella.desktop', 'so.cap.desktop', 'sharex.exe', 'gamebar.exe', 'simplescreenrecorder',
    'com.videodb.record-md', 'com.videodb.bloom',
    // Dictation tools
    'com.Conductor.App', 'com.conductor.app.Helper', 'com.conductor.app.helper.GPU',
    'com.conductor.app.helper.Plugin', 'com.conductor.app.helper.Renderer',
    'com.electron.wispr-flow', 'Wispr Flow.EXE', 'com.superduper.superwhisper', 'com.goodsnooze.MacWhisper',
    'com.Offrun.dev', 'Offrun.EXE', 'com.prakashjoshipax.VoiceInk', 'com.seewillow.WillowMac',
    'com.zeitalabs.JottleAI', 'com.pais.Handy', 'now.Typeless.desktop', 'com.gizmolabs.OpenWhispr',
    'com.FluidApp.app', 'com.electron.Aqua-Voice', 'aquavoice.macOSBridge', 'app.Spokenly',
    'com.apple.inputmethod.ironwood', 'com.talonvoice.talon', 'com.aquavoice.aquavoice', 'com.spokenly.app', 'voiceaccess.exe',
    // Voice assistants
    'com.apple.siri', 'com.apple.assistantd', 'com.microsoft.copilot', 'com.openai.chat', 'com.openai.chat.helper', 'com.anthropic.claudefordesktop',
  ];
  for (const app of nonCallIds) {
    const signal = detected(app);
    assert.equal(C.nonCallApp(app), true, app);
    assert.equal(C.dictationApp(app), true, app);
    assert.equal(C.holdMs(signal), 0, app);
    assert.equal(C.detectedCard(signal, ctx({ events: soon })), null, app);
    assert.equal(step(signal, { settings: { call_action: 'record' }, events: soon }).act, 'none', app);
  }
  assert.equal(step({ kind: 'detected', camera: true, guess: 'com.electron.wispr-flow' }).act, 'none');
  const guessedScreenRec = { kind: 'detected', camera: false, microphone: true, app: null, guess: 'com.timpler.screenstudio' };
  assert.equal(C.holdMs(guessedScreenRec), 0);
  assert.equal(C.detectedCard(guessedScreenRec, ctx()), null);
  assert.equal(step(guessedScreenRec, { settings: { call_action: 'record' } }).act, 'none');
  for (const unknown of [
    'com.electron.wispr-flow-other',
    'com.conductor.appx',
    'com.offrun.dev-other',
    'com.techsmith.camtasia-other',
    'com.techsmith.camtasia2meet',
    'com.techsmith.snagit2024-meet',
    'com.openai.chat.conference',
    'com.example.voicenotes',
  ]) {
    assert.equal(C.nonCallApp(unknown), false, unknown);
    assert.equal(C.holdMs(detected(unknown)), C.HOLD_MS, unknown);
    assert.notEqual(C.detectedCard(detected(unknown), ctx()), null, unknown);
  }
});

test('a detected call: a card, or a recording at once with Record automatically; nothing while paused', () => {
  const asked = step(detected('us.zoom.xos'));
  assert.deepEqual([asked.act, asked.card.id, asked.drop], ['card', 'detected:us.zoom.xos', 'ended']);
  const auto = step(detected('us.zoom.xos'), { settings: { call_action: 'record' } });
  assert.deepEqual([auto.act, auto.card.recordTitle], ['record', 'Zoom call']);
  assert.equal(step(detected('us.zoom.xos'), { settings: { call_action: 'record' }, status: 'recording', info: { busy: true, recording: true } }).act, 'none');
  assert.deepEqual(step(detected('us.zoom.xos'), { settings: { call_action: 'record' }, dnd: true }), { act: 'none', drop: 'ended' }, 'paused: nothing asked or recorded, but the call being back still ends a countdown');
  assert.equal(step(detected('us.zoom.xos'), { settings: { call_action: 'record', muted_apps: ['us.zoom.xos'] } }).act, 'none');
  assert.equal(step(detected('us.zoom.xos'), { settings: { detect_calls: false } }).act, 'none');
});

test("a calendar reminder's card for the same meeting: no second card, and Record automatically still records", () => {
  const cards = [C.calendarCard(soon[0], NOW)];
  assert.equal(step(detected('us.zoom.xos'), { cards, events: soon }).act, 'none', 'one card for the meeting');
  const auto = step(detected('us.zoom.xos'), { cards, events: soon, settings: { call_action: 'record' } });
  assert.deepEqual([auto.act, auto.card.eventId, auto.card.recordTitle], ['record', 'e1', 'Weekly sync']);
});

test('a call that ends: its card goes, "Not now" for a call app ends, and a call app\'s recording offers Stop or stops by request', () => {
  const dismissed = new Map([['us.zoom.xos', NOW + 1000], ['com.electron.wispr-flow', NOW + 1000], ['com.example.old', NOW - 1]]);
  const idle = step({ kind: 'ended' }, { dismissed });
  assert.deepEqual([idle.act, idle.drop, idle.forget], ['none', 'detected', ['us.zoom.xos', 'com.example.old']]);
  const info = { busy: true, recording: true, title: 'Weekly sync', startedAt: NOW - 5 * 60_000, micApp: 'us.zoom.xos' };
  const settings = { quiet_stop_minutes: 2 };
  const ended = step({ kind: 'ended' }, { status: 'recording', info, settings });
  assert.deepEqual([ended.act, ended.card.kind, ended.drop], ['card', 'ended', 'detected']);
  for (const app of ['com.google.Chrome.helper', 'Zoom.exe', 'msteams_8wekyb3d8bbwe']) {
    assert.equal(step({ kind: 'ended' }, { status: 'recording', settings, info: { ...info, micApp: app } }).act, 'card', app);
  }
  assert.equal(step({ kind: 'ended' }, { status: 'recording', info, settings: { stop_on_call_end: true } }).act, 'stop', 'Stop when calls end: at once');
  assert.equal(step({ kind: 'ended' }, { status: 'recording', info, settings: { detect_calls: false } }).act, 'none');
  // The call is back: the end card is dropped.
  assert.equal(step(detected('us.zoom.xos'), { status: 'recording', info }).drop, 'ended');
  // Not a call app's recording: the signal names no app, so it may not be this recording's call; the card asks.
  const other = step({ kind: 'ended' }, { status: 'recording', info: { ...info, micApp: null } });
  assert.deepEqual([other.act, other.card.title], ['card', 'The call ended']);
});

test("a call app's helper is named, muted and put off as its app", () => {
  assert.equal(C.baseApp('com.google.Chrome.helper'), 'com.google.chrome');
  assert.equal(C.baseApp('com.google.Chrome.helper.renderer'), 'com.google.chrome');
  assert.equal(C.baseApp('com.google.Chrome'), 'com.google.chrome');
  assert.equal(C.baseApp('Zoom.exe'), 'zoom.exe');
  assert.equal(C.baseApp('com.example.VoiceNotes'), 'com.example.VoiceNotes', 'any other id as it is');
  assert.equal(C.baseApp('com.google'), 'com.google');
  assert.equal(C.baseApp(null), null);
  assert.equal(C.appInfo('com.google.Chrome.helper').name, 'Google Chrome');
  assert.equal(C.appInfo('com.tinyspeck.slackmacgap.helper').name, 'Slack');

  const card = C.detectedCard(detected('com.google.Chrome.helper'), ctx());
  assert.deepEqual([card.title, card.sub, card.label, card.app], ['Meeting detected', '', 'Meeting detected. Google Chrome is using your microphone', 'com.google.chrome']);
  assert.equal(card.menu.find((m) => m.id === 'mute').label, 'Ignore this app');
  assert.equal(C.detectedCard(detected('com.tinyspeck.slackmacgap.helper'), ctx()).title, 'Huddle detected');
  assert.equal(C.endedCard({ kind: 'ended' }, { recording: true, title: 'x', startedAt: NOW, app: 'com.google.Chrome.helper', now: NOW }).title, 'The Google Chrome call ended');

  // 'Ignore this app' holds for the app and every helper of it, whichever of them was muted.
  for (const muted of [['com.google.Chrome'], ['com.google.chrome'], ['com.google.Chrome.helper']]) {
    for (const app of ['com.google.Chrome', 'com.google.Chrome.helper', 'com.google.Chrome.helper.renderer']) assert.equal(C.detectedCard(detected(app), ctx({ muted })), null, `${muted} mutes ${app}`);
    assert.ok(C.detectedCard(detected('org.mozilla.firefox'), ctx({ muted })));
  }
  // So does "Not now": said on the helper's card, it holds for the app, and ends with the call.
  const dismissed = new Map([[card.app, NOW + C.DISMISS_MS]]);
  assert.equal(C.detectedCard(detected('com.google.Chrome'), ctx({ dismissed })), null);
  assert.equal(C.detectedCard(detected('com.google.Chrome.helper'), ctx({ dismissed })), null);
  assert.deepEqual(step({ kind: 'ended' }, { dismissed }).forget, ['com.google.chrome']);
  // An app that is not a call app is muted by its own id, as before.
  assert.equal(C.detectedCard(detected('com.example.VoiceNotes'), ctx({ muted: ['com.example.VoiceNotes'] })), null);
  assert.equal(C.detectedCard(detected('com.example.VoiceNotes'), ctx()).app, 'com.example.VoiceNotes');
});

test('"Not now" on a card that names no app ends with that call, as for a call app', () => {
  const dismissed = new Map([['unknown', NOW + C.DISMISS_MS], ['com.electron.wispr-flow', NOW + C.DISMISS_MS]]);
  const cam = { kind: 'detected', at: NOW, camera: true, microphone: false, app: null };
  assert.equal(step(cam, { dismissed }).act, 'none', 'while that call lasts');
  const ended = step({ kind: 'ended' }, { dismissed });
  assert.deepEqual(ended.forget, ['unknown'], 'an app that is not a call app keeps its full time');
  for (const key of ended.forget) dismissed.delete(key);
  assert.equal(step(cam, { dismissed }).act, 'card', 'the next call by the camera alone is asked about');
});

test('Stop when calls end stops only a recording of a call app: another app letting go of the microphone asks instead', () => {
  const settings = { stop_on_call_end: true };
  const info = (micApp) => ({ busy: true, recording: true, title: 'Notes', startedAt: NOW - 5 * 60_000, app: 'Zoom.exe', micApp });
  assert.equal(step({ kind: 'ended' }, { status: 'recording', settings, info: info('us.zoom.xos') }).act, 'stop');
  assert.equal(step({ kind: 'ended' }, { status: 'recording', settings, info: info('com.google.Chrome.helper') }).act, 'stop', "a call app's helper");
  // The known recording label cannot stand in for the microphone app.
  for (const app of [null, 'com.example.voicenotes', 'com.electron.wispr-flow']) {
    const s = step({ kind: 'ended' }, { status: 'recording', settings, info: info(app) });
    assert.deepEqual([s.act, s.card.kind], ['card', 'ended'], String(app));
  }
});

test('with cards paused, a call that comes back still clears the end card', () => {
  const step = C.meetingStep({ kind: 'detected', app: 'us.zoom.xos', microphone: true }, { settings: {}, dnd: true, info: { recording: true, busy: true, app: 'us.zoom.xos' }, now: 1_000 });
  assert.equal(step.act, 'none');
  assert.equal(step.drop, 'ended');
});

test('"Meeting over?" set to Never: a call app ending never counts down; the card asks instead', () => {
  const info = { busy: true, recording: true, title: 'Standup', startedAt: NOW - 5 * 60_000, micApp: 'us.zoom.xos' };
  assert.equal(step({ kind: 'ended' }, { status: 'recording', settings: {}, info }).act, 'card');
  assert.equal(step({ kind: 'ended' }, { status: 'recording', settings: { quiet_stop_minutes: 2 }, info }).act, 'card');
  const never = step({ kind: 'ended' }, { status: 'recording', settings: { quiet_stop_minutes: 0 }, info });
  assert.deepEqual([never.act, never.card.kind], ['card', 'ended']);
});
