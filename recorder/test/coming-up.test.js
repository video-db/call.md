'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const Calendar = require('../ui/coming-up-rules');
const now = new Date(2026, 11, 15, 12).getTime();
const at = minutes => now + minutes * 60000;
const event = (id, minutes) => ({ id, start: new Date(at(minutes)).toISOString(), end: new Date(at(minutes + 30)).toISOString() });

test('relative times use local calendar days and never show zero minutes', () => {
  assert.equal(Calendar.relative(now, now), 'Now');
  assert.equal(Calendar.relative(now + 1, now), 'in 1 min');
  assert.equal(Calendar.relative(at(59), now), 'in 59 min');
  assert.equal(Calendar.relative(at(60), now), 'in 1 h');
  assert.equal(Calendar.relative(at(180), now), 'in 3 h');
  assert.equal(Calendar.relative(at(720), now), 'Tomorrow');
  assert.equal(Calendar.relative(at(2880), now), new Date(at(2880)).toLocaleDateString(undefined, { weekday: 'long' }));
});

test('Join follows the reminder lead, with two minutes when reminders are off', () => {
  for (const lead_minutes of [1, 2, 5]) {
    const reminders = { enabled: true, lead_minutes };
    const e = event('a', lead_minutes);
    assert.equal(Calendar.joinable(e, now - 1, reminders), false);
    assert.equal(Calendar.joinable(e, now, reminders), true);
    assert.equal(Calendar.joinable(e, at(lead_minutes + 30), reminders), false);
    const off = { ...reminders, enabled: false };
    assert.equal(Calendar.joinable(event('a', 2), now - 1, off), false);
    assert.equal(Calendar.joinable(event('a', 2), now, off), true);
  }
});

test('the default window includes the start and excludes the end', () => {
  const e = event('a', 2);
  assert.equal(Calendar.joinable(e, now - 1), false);
  for (const time of [now, at(2), at(32) - 1]) assert.equal(Calendar.joinable(e, time), true);
  assert.equal(Calendar.joinable(e, at(32)), false);
});

test('show up to three today, including overlaps, or one on a later day', () => {
  const events = [40, -30, -5, 10, 2, 1, 1440, 2880].map(m => event(String(m), m));
  assert.deepEqual(Calendar.upcoming(events, now, '1').map(e => e.id), ['-5', '2', '10']);
  assert.deepEqual(Calendar.upcoming(events, at(90)).map(e => e.id), ['1440']);
  assert.deepEqual(Calendar.upcoming(undefined, now), []);
});

test('short names disambiguate duplicates and count addresses without displaying them', () => {
  assert.equal(Calendar.people(['A One', 'B Two', 'C Three']), 'A, B +1');
  assert.equal(Calendar.people(['A One', 'A Two', 'a@example.org']), 'A One, A Two +1');
  assert.equal(Calendar.people(['a@example.org', 'B Two']), 'B +1');
  assert.equal(Calendar.people(['a@example.org']), '+1');
  assert.equal(Calendar.people(undefined), '');
  assert.equal(Calendar.tile('https://teams.microsoft.com/l/meetup-join'), 'teams');
  assert.equal(Calendar.tile('https://zoom.us.example.org'), null);
});

test('meeting actions resolve links in main and share the reminder recording path', async () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const calls = [];
  const sources = [];
  const e = { ...event('one', 2), link: 'https://meet.google.com/abc' };
  const context = vm.createContext({
    Calendar, Date: { now: () => now, parse: Date.parse }, Q: require('../lib/prompts'), appWindow: null,
    getSettings: () => ({ reminders: { enabled: true, lead_minutes: 2 } }),
    questions: new Map(), setPill: key => context.questions.delete(key),
    upcomingMeetings: () => [e], openWeb: async link => { calls.push(link); return true; },
    markHandled: (id, skip) => calls.push(skip ? 'skip' : 'handled'),
    recorder: { stop: () => calls.push('stop') }, act: async () => {},
    startWhenIdle: opts => { calls.push(opts.eventId); sources.push(opts.source); }, auth: { status: () => ({ signedIn: true }) },
    startSignIn: () => calls.push('sign-in'),
  });
  for (const fn of ['meetingAction', 'recordMeeting', 'answerReminder']) {
    vm.runInContext(main.match(new RegExp('function ' + fn + '\\([\\s\\S]*?\\n\\}'))[0], context);
  }
  const join = { type: 'meeting-join', id: e.id, record: true, link: 'https://example.org' };
  const reminder = () => context.questions.set('reminder', { eventId: e.id, expiresAt: at(7) });
  reminder();
  await context.meetingAction({ ...join, record: false });
  assert.deepEqual(calls.splice(0), [e.link]);
  assert.ok(context.questions.has('reminder'));
  context.meetingAction(join);
  assert.deepEqual(calls.splice(0), [e.link, e.id]);
  assert.equal(context.questions.size, 0);
  assert.deepEqual(sources.splice(0), ['coming_up'], 'counted as the surface clicked, even with its reminder showing');
  context.recorder.m = { event: { id: 'other' } };
  await context.meetingAction(join);
  assert.deepEqual(calls.splice(0), ['handled', 'stop', e.id], 'Stop and record records only, as the reminder switch does: no link');
  reminder();
  context.meetingAction({ type: 'meeting-skip', id: e.id });
  assert.equal(context.questions.size, 0);
  assert.deepEqual(calls.splice(0), ['skip']);
  context.auth.status = () => ({ signedIn: false });
  context.recorder.m = null; // nothing recording: Join and record opens the link, then asks to sign in
  context.meetingAction(join);
  assert.deepEqual(calls.splice(0), [e.link, 'handled', 'sign-in']);
  // A start under way: a second click neither cancels it nor opens the link again.
  context.auth.status = () => ({ signedIn: true });
  context.recorder.status = 'starting';
  assert.deepEqual(JSON.parse(JSON.stringify(context.meetingAction(join))), { ok: false, busy: true });
  assert.deepEqual(calls.splice(0), []);
  context.recorder.status = 'idle';
  assert.equal(context.meetingAction({ ...join, id: 'missing' }).ok, false);
  assert.deepEqual(calls, []);
});

test('Calls can refresh via the app channel and receives only the sync outcome', async () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const started = [];
  const context = vm.createContext({
    writeSync: (sync) => { context.lastSync = sync; return true; }, liftMeetingsHolds() {},
    meetingsSync: require('../lib/meetings-sync'), meetingsSetup: null,
    meetingsJob: { allowed: () => true }, meetingsAgent: () => 'codex', meetingsConsented: () => true,
    getSettings: () => ({ meetings_job: { on: true, configured: true } }),
    armMeetingsTimer() {}, setSettings() {}, startMeetingsRun: (...args) => started.push(args),
  });
  vm.runInContext(main.match(/function refreshMeetings\([\s\S]*?\n\}/)[0], context);
  vm.runInContext(main.match(/async function appAction\([\s\S]*?\n\}/)[0], context);
  for (const [input, refresh] of [
    [{ recording: true }, 'queued-recording'], [{ running: true }, 'cooldown'],
    [{ agent: 'codex', sync: { holds: { codex: { pausedUntil: Date.now() + 60000 } } } }, 'paused'], [{ sync: {} }, 'started'],
  ]) {
    context.meetingsInputs = () => input;
    const reply = await context.appAction({ type: 'meetings-refresh' });
    assert.deepEqual({ ...reply }, { refresh });
  }
  assert.equal(context.meetingsQueuedManual, true);
  assert.deepEqual(started, [['codex', 'manual']]);
});
