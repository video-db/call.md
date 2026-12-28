'use strict';

// The questions on the floating controls and where short messages go, in every case the user meets.

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../lib/prompts');

const start = Date.parse('2026-11-02T18:30:00Z'); // 10:30 AM in San Francisco, but the text uses the local clock
const event = { id: 'B', title: 'Investor call', start: new Date(start).toISOString(), end: new Date(start + 30 * 60_000).toISOString() };

test('questions stack: the newest shows, and the one before comes back when it is answered', () => {
  const q = new P.Questions();
  q.set('signin', { kind: 'signin', text: 'Sign in' });
  assert.equal(q.current().kind, 'signin');
  q.set('reminder', { kind: 'reminder', text: 'Weekly sync' });
  assert.equal(q.current().kind, 'reminder', 'a reminder during sign-in is not lost');
  q.set('signin', null);
  assert.equal(q.current().kind, 'reminder', 'sign-in finishing does not clear the reminder');
  q.set('reminder', null);
  assert.equal(q.current(), null);
  q.set('recorder', { kind: 'permission' });
  q.set('reminder', { kind: 'reminder' });
  q.set('reminder', null);
  assert.equal(q.current().kind, 'permission', 'a permission question is not lost either');
  assert.equal(q.current().slot, 'recorder');
  q.set('reminder', { kind: 'reminder', text: 'old' });
  q.set('credits', { kind: 'credits' });
  assert.equal(q.update('reminder', { kind: 'reminder', text: 'new' }), true);
  assert.equal(q.current().kind, 'credits', 'rewording a question does not bring it to the front');
  assert.equal(q.get('reminder').text, 'new');
  assert.equal(q.update('signin', { kind: 'signin' }), false, 'only an open question is reworded');
});

test('a reminder shows the title shortened and the time always, and asks to record', () => {
  const now = start - 2 * 60_000;
  const pill = P.reminderPill({ ...event, title: 'Quarterly planning with the whole extended leadership team and regional leads' }, now);
  assert.match(pill.text, /^Quarterly planning with the whole[^]*… starts at \d{1,2}:\d{2} [AP]M\. Record it\?$/);
  assert.ok(pill.text.length < 80);
  assert.deepEqual(pill.actions.map((a) => a.id), ['record']);
  // Skip is the card's ×, never a second button.
  assert.equal(pill.skip, 'skip');
  assert.equal(pill.skipLabel, 'Skip');
  assert.equal(pill.expiresAt, start + P.REMINDER_LATE_MS);
  assert.equal(P.reminderPill(event, start + 60_000).text.includes('started at'), true);
});

test('back to back: while another recording runs, the reminder offers to stop it and record the next one', () => {
  const pill = P.reminderPill(event, start - 60_000, { busy: true });
  assert.equal(pill.text, `Your next meeting starts at ${P.clockTime(event.start)}.`);
  assert.equal(pill.actions[0].id, 'switch');
  assert.equal(pill.actions[0].label, 'Stop and record Investor call');
  assert.equal(P.reminderLive(pill, start + 4 * 60_000), true, 'still offered when the first one stops inside the late window');
  assert.equal(P.reminderLive(pill, start + 6 * 60_000), false, 'not after it');
  assert.equal(P.reminderPill({ ...event, title: 'A very long investor update with the whole board' }, start, { busy: true }).actions[0].label.length <= 'Stop and record '.length + 24, true);
});

test('sign-in: the question can be cancelled or opened again', () => {
  const pill = P.signInPill();
  assert.equal(pill.text, 'Opening your browser…');
  assert.deepEqual(pill.actions.map((a) => a.id), ['signin-cancel']);
  for (const setup of [false, true]) {
    const ready = P.signInPill({ setup, recording: true, opening: false });
    assert.equal(ready.text, 'Finish signing in in your browser');
    assert.deepEqual(ready.actions.map((a) => a.id), setup ? ['setup-cancel', 'setup-browser'] : ['signin-cancel', 'signin-reopen']);
    assert.ok(ready.actions.every((a) => a.quiet && !a.primary));
  }
  assert.equal(pill.closable, true);
  assert.equal(P.isSignInPill({ kind: 'info', text: 'Sign in with VideoDB in your browser' }, 'signin'), true, 'the recorder\'s plain sign-in pill');
  assert.equal(P.isSignInPill({ kind: 'info', text: 'x' }, 'idle'), false);
});

test('the recorder\'s questions: an x on all but "Meeting over?", and the permission button reads Open Settings', () => {
  const perm = P.decoratePill({ kind: 'permission', permission: 'microphone', text: 'Allow Call.md…', actions: [{ id: 'settings', label: 'Settings' }, { id: 'restart', label: 'Restart', primary: true }] }, { platform: 'darwin' });
  assert.equal(perm.closable, true);
  assert.deepEqual(perm.actions.map((a) => a.label), ['Allow', 'Restart']);
  assert.equal(P.decoratePill({ kind: 'end', text: 'Meeting over?' }).closable, false);
  assert.equal(P.decoratePill(null), null);
});

test('out of credits: a question with the way to add them', () => {
  assert.match(P.creditsPill().text, /Add credit, then record again\. No subscription needed/);
  assert.match(P.creditsPill({ recording: true }).text, /keep recording/);
  assert.deepEqual(P.creditsPill().actions, [
    { id: 'billing', label: 'Add credit', primary: true },
    { id: 'switch-account', label: 'Switch account', quiet: true },
  ]);
  assert.deepEqual(P.creditsPill({ recording: true }).actions.map((a) => a.id), ['billing']);
  // The Free plan's recordings are used up: its own words, whatever the credit.
  const used = P.creditsPill({ plan: { action: 'capture_session', limit: 2 } });
  assert.equal(used.text, 'Free accounts include 2 recordings. Upgrade to record more. No subscription needed.');
  assert.deepEqual(used.actions.map((a) => [a.id, a.label]), [['billing', 'Upgrade'], ['switch-account', 'Switch account']]);
});

test('controls hidden: alerts become notifications, hints and the recording notice wait, coach and shortcut tips are skipped', () => {
  assert.equal(P.routeFlash('nudge', true), 'show');
  assert.equal(P.routeFlash('alert', false), 'notify');
  assert.equal(P.routeFlash('hint', false), 'show');
  assert.equal(P.routeFlash('saved', false), 'show', 'the Saved card waits for the controls');
  assert.equal(P.routeFlash('notice', false), 'show');
  assert.equal(P.routeFlash('notice', true), 'show');
  assert.equal(P.routeFlash('nudge', false), 'drop');
  assert.equal(P.routeFlash('tip', false), 'drop');
});

test('Quit asks first only when it would end a recording', () => {
  assert.equal(P.quitNeedsConfirm('recording'), true);
  assert.equal(P.quitNeedsConfirm('paused'), true);
  for (const s of ['idle', 'signin', 'starting', 'stopping']) assert.equal(P.quitNeedsConfirm(s), false, s);
});

test('back to back (e29): the next meeting\'s reminder is offered while the first records, and asked again after it stops', () => {
  const S = require('../lib/schedule');
  const base = Date.parse('2026-11-02T10:00:00Z');
  const events = S.normalizeUpcoming(
    {
      events: [
        { id: 'A', title: 'Design review', start: new Date(base).toISOString(), end: new Date(base + 60 * 60_000).toISOString() },
        { id: 'B', title: 'Investor call', start: new Date(base + 60 * 60_000).toISOString(), end: new Date(base + 90 * 60_000).toISOString() },
      ],
    },
    base
  );
  const handled = new Set();
  const shown = [];
  let open = null;
  let status = 'recording'; // A records from 9:59 and runs to 11:00:30
  for (let t = base + 50 * 60_000; t <= base + 66 * 60_000; t += 15_000) {
    if (t >= base + 60 * 60_000 + 30_000 && status === 'recording') {
      status = 'idle';
      if (open) open = { ...P.reminderPill(open.event, t, { busy: false }), event: open.event }; // the question rewords itself
    }
    if (open && !P.reminderLive(open, t)) open = null;
    if (open) continue;
    const due = S.dueReminders(events, t, { leadMs: 2 * 60_000, handled });
    const pick = P.pickReminder(due, { status, eventId: 'A', startedAt: base - 60_000 });
    pick.quiet.forEach((id) => handled.add(id));
    if (!pick.show) continue;
    handled.add(pick.show.id);
    open = { ...P.reminderPill(pick.show, t, { busy: pick.busy }), event: pick.show };
    shown.push({ id: pick.show.id, at: t, action: open.actions[0].id });
  }
  assert.deepEqual(shown.map((s) => [s.id, s.action]), [['B', 'switch']], 'offered once, with "Stop and record"');
  assert.equal(shown[0].at, base + 58 * 60_000, 'two minutes before it starts');
});

test('the meeting being recorded never reminds about itself; a start in progress puts due reminders away', () => {
  const at = Date.parse('2026-11-02T10:00:00Z');
  const ev = (id, mins) => ({ id, title: id, start: new Date(at + mins * 60_000).toISOString(), end: new Date(at + (mins + 30) * 60_000).toISOString() });
  assert.deepEqual(P.pickReminder([ev('A', 0)], { status: 'recording', eventId: 'A', startedAt: at }), { show: null, quiet: ['A'], busy: true });
  assert.deepEqual(P.pickReminder([ev('A', 2)], { status: 'recording', startedAt: at }).quiet, ['A'], 'started early, without the calendar event: still that meeting');
  assert.equal(P.pickReminder([ev('B', 45)], { status: 'recording', startedAt: at }).show.id, 'B');
  assert.deepEqual(P.pickReminder([ev('A', 1)], { status: 'starting' }), { show: null, quiet: ['A'], busy: false });
  assert.equal(P.pickReminder([ev('A', 1)], { status: 'stopping' }).busy, false, 'while saving it simply asks to record');
  assert.equal(P.pickReminder([], { status: 'idle' }).show, null);
});

test('while cards and reminders are paused no reminder is picked or put away, so it shows when the pause ends before the meeting', () => {
  const ev = (id, mins) => ({ id, title: id, start: new Date(Date.now() + mins * 60_000).toISOString(), end: new Date(Date.now() + (mins + 30) * 60_000).toISOString() });
  for (const status of ['idle', 'starting', 'recording']) {
    assert.deepEqual(P.pickReminder([ev('A', 1), ev('B', 2)], { status, eventId: 'A', startedAt: Date.now(), paused: true }), { show: null, quiet: [], busy: false }, status);
  }
  assert.equal(P.pickReminder([ev('A', 1)], { status: 'idle', paused: false }).show.id, 'A', 'the pause over: the reminder that is still due');
});

test('the sign-in question for the VideoDB console: copy the API key there, then Paste key [CONN-17]', () => {
  const pill = P.signInPill({ viaConsole: true });
  assert.equal(pill.text, 'Sign in to VideoDB in your browser and copy your API key. Then click Paste key.');
  assert.deepEqual(pill.actions, [
    { id: 'signin-paste', label: 'Paste key', primary: true },
    { id: 'signin-reopen', label: 'Open again' },
    { id: 'signin-cancel', label: 'Cancel' },
  ]);
  assert.equal(pill.closable, true);
  assert.equal(pill.kind, 'signin');
  // Started by a recording: it says the recording starts after that.
  assert.equal(P.signInPill({ viaConsole: true, recording: true }).text, 'Sign in to VideoDB in your browser and copy your API key. Then click Paste key. Recording starts after that.');
  // A paste that did not work: the reason takes the place of the first line, and the buttons stay.
  const again = P.signInPill({ viaConsole: true, note: 'Copy your API key at console.videodb.io first, then click Paste key.' });
  assert.equal(again.text, 'Copy your API key at console.videodb.io first, then click Paste key.');
  assert.deepEqual(again.actions, pill.actions);
  // The other way of signing in keeps its own words, with no Paste key.
  assert.equal(P.signInPill().text, 'Opening your browser…');
  assert.deepEqual(P.signInPill().actions.map((a) => a.id), ['signin-cancel']);
});

test('Quit during a recording asks on the controls, never with a system alert, with or without the Call.md window', () => {
  assert.equal(P.askWay('quit', { window: true }), 'card');
  assert.equal(P.askWay('quit', { window: false }), 'card');
  assert.equal(P.askWay('quit', { window: false, busy: true }), 'card');
  assert.equal(P.askWay('quit-now', { window: true }), 'card', 'and so does Quit again while a recording processes');
  assert.equal(P.askWay('quit-now', { window: false }), 'card');
});

test('a non-quit question uses a sheet, falling back to a notice while busy or an alert while idle', () => {
  assert.equal(P.askWay('other', { window: true }), 'sheet');
  assert.equal(P.askWay('other', { window: false }), 'box');
  assert.equal(P.askWay('other'), 'box');
  assert.equal(P.askWay('other', { window: true, busy: true }), 'sheet', 'during a recording too, the window first');
  assert.equal(P.askWay('other', { window: false, busy: true }), 'notice', 'never an alert of its own during a recording');
});

test('the quit card: the alert\'s words, Cancel then Stop and quit (the main button), a ×, and no time limit', () => {
  const pill = P.quitPill();
  assert.equal(pill.kind, 'quit');
  assert.equal(pill.tag, 'Stop the recording and quit?');
  assert.equal(pill.text, 'The recording is saved first. Call.md then stays closed, and meeting reminders stop, until you record again.');
  assert.deepEqual(pill.actions, [
    { id: 'quit-cancel', label: 'Cancel' },
    { id: 'quit-stop', label: 'Stop and quit', primary: true },
  ]);
  assert.equal(pill.closable, true);
  assert.equal(pill.expiresAt, undefined);
  assert.equal(pill.stopsAt, undefined);
});

test('the quit card in its own slot: a newer question shows over it, and it comes back once that is answered', () => {
  const q = new P.Questions();
  q.set('quit', P.quitPill());
  q.set('recorder', { kind: 'permission', text: 'Allow the microphone' });
  assert.equal(q.current().kind, 'permission');
  q.set('recorder', null);
  assert.equal(q.current().slot, 'quit');
  q.set('credits', P.creditsPill({ recording: true }));
  q.set('quit', q.get('quit')); // Quit again: the card comes to the front
  assert.equal(q.current().slot, 'quit');
  assert.equal(q.get('credits').kind, 'credits', 'and the other question is still there behind it');
});

test('the processing card on a second Quit: the alert\'s words, Quit now, and Keep processing as the main button', () => {
  const pill = P.quitNowPill();
  assert.equal(pill.kind, 'quit-now');
  assert.equal(pill.tag, 'Your recording is still processing.');
  assert.equal(pill.text, 'Call.md closes by itself once it is ready. Quit now, and it finishes the next time Call.md opens.');
  assert.deepEqual(pill.actions, [
    { id: 'quit-now', label: 'Quit now' },
    { id: 'quit-keep', label: 'Keep processing', primary: true },
  ]);
  assert.equal(pill.closable, true);
  assert.equal(pill.expiresAt, undefined);
  // Nothing waits to close: the same card, with what quitting may cost.
  assert.deepEqual(P.quitNowPill({ waits: false }), { ...pill, tag: 'Your recording is still saving.', text: 'Quitting now may cut it short.' });
});
