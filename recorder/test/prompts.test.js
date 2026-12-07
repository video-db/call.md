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
  assert.deepEqual(pill.actions.map((a) => a.id), ['record', 'skip']);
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
  assert.deepEqual(pill.actions.map((a) => a.id), ['signin-reopen', 'signin-cancel']);
  assert.equal(pill.text, 'Sign in with VideoDB in your browser.');
  assert.equal(P.signInPill({ recording: true }).text, 'Sign in with VideoDB in your browser. Recording starts after that.');
  assert.equal(pill.closable, true);
  assert.equal(P.isSignInPill({ kind: 'info', text: 'Sign in with VideoDB in your browser' }, 'signin'), true, 'the recorder\'s plain sign-in pill');
  assert.equal(P.isSignInPill({ kind: 'info', text: 'x' }, 'idle'), false);
});

test('the recorder\'s questions: an x on all but "Meeting over?", and the permission button names System Settings', () => {
  const perm = P.decoratePill({ kind: 'permission', permission: 'microphone', text: 'Allow Call.md…', actions: [{ id: 'settings', label: 'Settings' }, { id: 'restart', label: 'Restart', primary: true }] }, { platform: 'darwin' });
  assert.equal(perm.closable, true);
  assert.deepEqual(perm.actions.map((a) => a.label), ['Open System Settings', 'Restart']);
  assert.equal(P.decoratePill({ kind: 'end', text: 'Meeting over?' }).closable, false);
  assert.equal(P.decoratePill(null), null);
});

test('out of credits: a question with the way to add them', () => {
  assert.match(P.creditsPill().text, /No subscription needed/);
  assert.match(P.creditsPill({ recording: true }).text, /keep recording/);
  assert.equal(P.creditsPill().actions[0].id, 'billing');
});

test('controls hidden: alerts become notifications, hints and the recording notice wait, coach and shortcut tips are skipped', () => {
  assert.equal(P.routeFlash('nudge', true), 'show');
  assert.equal(P.routeFlash('alert', false), 'notify');
  assert.equal(P.routeFlash('hint', false), 'show');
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

// --------------------------------------------- VideoDB in Claude and ChatGPT

const { connectPill, connectAsk, CONNECT_ASKS, Questions } = require('../lib/prompts');

test('the question about Claude and ChatGPT: two buttons, it can be closed, and it names VideoDB, which is what gets connected [CONN-05]', () => {
  const pill = connectPill();
  assert.equal(pill.kind, 'connect');
  assert.equal(pill.text, 'Work with your recordings in Claude or ChatGPT. Connect VideoDB there, with the account you signed in with.');
  assert.deepEqual(pill.actions, [
    { id: 'connect-claude', label: 'Claude', mark: 'claude' },
    { id: 'connect-chatgpt', label: 'ChatGPT', mark: 'chatgpt' },
  ]);
  assert.equal(pill.closable, true);
  const first = connectPill({ first: true });
  assert.equal(first.text, 'Your recording is in your VideoDB account. Connect VideoDB to Claude or ChatGPT to work with it there.');
  assert.deepEqual(first.actions, pill.actions);
  for (const p of [pill, first]) {
    assert.ok(!/plugin/i.test(p.text), 'Call.md has no plugin of its own to offer');
    assert.ok(!p.text.includes(String.fromCharCode(0x2014)));
  }
  // It goes through the same queue as every other question.
  const q = new Questions();
  q.set('connect', pill);
  assert.equal(q.current().slot, 'connect');
  q.set('reminder', { kind: 'reminder', text: 'x' });
  assert.equal(q.current().slot, 'reminder', 'a reminder that arrives shows first');
  q.set('reminder', null);
  assert.equal(q.current().slot, 'connect', 'and the question comes back after it');
});

test('it is asked once after signing in and once when the first recording is there, never again, and never after one of the pages was opened [CONN-06]', () => {
  assert.equal(CONNECT_ASKS, 2);
  let r = connectAsk(undefined, 'signin');
  assert.deepEqual(r, { ask: true, next: { asked: 1, opened: false, signin: true, recording: false } });
  assert.equal(connectAsk(r.next, 'signin').ask, false, 'signing out and in again does not ask again');
  r = connectAsk(r.next, 'recording');
  assert.deepEqual(r, { ask: true, next: { asked: 2, opened: false, signin: true, recording: true } });
  for (const moment of ['signin', 'recording']) assert.equal(connectAsk(r.next, moment).ask, false);

  // Signed in during a recording start: the first ask is the recording's.
  r = connectAsk({}, 'recording');
  assert.deepEqual(r.next, { asked: 1, opened: false, signin: false, recording: true });
  assert.equal(connectAsk(r.next, 'recording').ask, false, 'the second recording does not ask');

  // One of the two pages was opened (from the question or the menu): done.
  for (const moment of ['signin', 'recording']) assert.equal(connectAsk({ asked: 0, opened: true }, moment).ask, false);
  // Whatever the settings file holds, it never asks more than twice, and an unknown moment never asks.
  assert.equal(connectAsk({ asked: 99 }, 'recording').ask, false);
  assert.deepEqual(connectAsk({ asked: -3, opened: 'yes', signin: 1 }, 'signin'), { ask: true, next: { asked: 1, opened: false, signin: true, recording: false } });
  for (const junk of [null, 'x', 7, []]) assert.equal(connectAsk(junk, 'signin').ask, true);
  for (const moment of [undefined, '', 'launch', 'menu']) assert.deepEqual(connectAsk({}, moment), { ask: false, next: { asked: 0, opened: false, signin: false, recording: false } });
});

test('the page at the end of a browser sign-in is the question after signing in: the controls do not ask it again, and ask once more only when the first recording is there [CONN-12]', () => {
  const claude = { id: 'claude', name: 'Claude', label: 'Connect VideoDB to Claude', url: 'https://claude.ai/directory/videodb' };
  const chatgpt = { id: 'chatgpt', name: 'ChatGPT', label: 'Connect VideoDB to ChatGPT', url: 'https://chatgpt.com/plugins/videodb' };
  // Both buttons, nothing opened by itself: it counts as asked once.
  const both = P.connectPageOffered(undefined, { links: [claude, chatgpt], auto: null });
  assert.deepEqual(both, { asked: 1, opened: false, signin: true, recording: false });
  assert.equal(P.connectAsk(both, 'signin').ask, false, 'not again on the controls');
  assert.equal(P.connectAsk(both, 'recording').ask, true, 'once more when the first recording is there');
  // The page went on to Claude by itself: that page was opened, so Call.md does not ask again.
  const auto = P.connectPageOffered(undefined, { links: [claude, chatgpt], auto: 'claude' });
  assert.deepEqual(auto, { asked: 1, opened: true, signin: true, recording: false });
  assert.equal(P.connectAsk(auto, 'recording').ask, false);
  // Signing in a second time never counts twice.
  assert.deepEqual(P.connectPageOffered(both, { links: [claude], auto: null }), both);
  // A page that offered nothing (a test build, an API key in Settings) changes nothing: the controls ask as before.
  for (const next of [null, undefined, {}, { links: [] }, { links: [], auto: 'claude' }]) assert.equal(P.connectPageOffered(undefined, next), null);
  assert.equal(P.connectAsk(undefined, 'signin').ask, true);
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
  assert.equal(P.signInPill().text, 'Sign in with VideoDB in your browser.');
  assert.deepEqual(P.signInPill().actions.map((a) => a.id), ['signin-reopen', 'signin-cancel']);
});
