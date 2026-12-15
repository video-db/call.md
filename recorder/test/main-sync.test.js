'use strict';

// Main's sync wiring (main.js), run in a VM with fake persisted settings and captured timers: reservations fail
// closed, held work is looked at again without spinning, a queued Check now goes through its own cap, and every run
// re-arms the one timer.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const Y = require('../lib/meetings-sync');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const grab = (re) => main.match(re)[0];

function harness({ saves = true, recording = false } = {}) {
  let settings = { meetings_job: { on: true, assistant: 'codex' }, meetings_sync: {} };
  const timers = [];
  const runs = [];
  const context = vm.createContext({
    Date, Math, performance, Set, Promise,
    setTimeout: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; },
    clearTimeout: () => {},
    meetingsSync: Y, meetingJobRunStub: null,
    getSettings: () => settings,
    trySettings: (patch) => { if (!saves) return false; settings = { ...settings, ...patch }; return true; },
    log() {}, settingsChanged() {},
    meetingsAgent: () => 'codex', meetingsConsented: () => true, meetingsReady: () => true,
    meetingsJob: { allowed: () => true },
    recorder: recording ? { m: {} } : null,
    meetingsJobRun: null, meetingsSetup: null, meetingsJobSince: Date.now() - 2 * 3600e3,
    upcomingMeetings: () => [],
    verifyMeetings: () => Promise.resolve(true),
    runMeetingsJob: (agent) => { runs.push(agent); return Promise.resolve(true); },
    net: { online: true },
  });
  const block = main.slice(main.indexOf('let meetingsTimer = null;'), main.indexOf('/** Network back:'));
  vm.runInContext(block.replace(/^const /gm, 'var ').replace(/^let /gm, 'var '), context);
  return { context, timers, runs, get settings() { return settings; }, set(s) { settings = s; } };
}

test('a reservation that cannot be saved sends nothing (fail closed), and one that can is counted', () => {
  const closed = harness({ saves: false });
  assert.deepEqual(JSON.parse(JSON.stringify(closed.context.reserveMeetingsRead('auto'))), { ok: false, why: 'unsaved' });
  assert.equal(closed.context.meetingsMono.auto.length, 0);
  const open = harness();
  assert.equal(open.context.reserveMeetingsRead('auto').ok, true);
  assert.equal(open.settings.meetings_sync.runs.length, 1);
  assert.equal(open.context.reserveMeetingsRead('auto').why, 'cooldown', 'a second read at once is refused');
  // In main, runMeetingsJob reserves before it starts the assistant, and re-arms the timer whenever a run settles.
  const run = grab(/function runMeetingsJob\([\s\S]*?\n\}/);
  assert.ok(run.indexOf('reserveMeetingsRead(kind)') > 0 && run.indexOf('reserveMeetingsRead(kind)') < run.indexOf('new AbortController()'));
  assert.match(run, /meetingsJobRun = null;\s*settingsChanged\(\);\s*armMeetingsTimer\(\);/);
});

test('due but held by a recording: the timer looks again in a minute, never every second', () => {
  const h = harness({ recording: true });
  h.set({ ...h.settings, meetings_sync: Y.full({ lastTry: Date.now() - 3600e3 }) });
  h.context.meetingsJobTick();
  assert.equal(h.runs.length, 0);
  assert.equal(h.timers.at(-1).ms, Y.SYNC.BLOCKED_RETRY_MS);
});

test('a Check now queued during a recording goes when it ends, through its own cap', async () => {
  const h = harness();
  h.context.meetingsQueuedManual = true;
  h.context.meetingsJobTick('after-recording');
  await new Promise((r) => setImmediate(r));
  assert.equal(h.context.meetingsQueuedManual, false);
  assert.deepEqual(h.runs, ['codex']);
  assert.equal(h.context.meetingsRunTrigger, 'manual', 'reserved as manual at dispatch: one a minute, ten an hour, and the pause');
});

test('an automatic check that ends before reading still counts for the cooldown', () => {
  const h = harness();
  h.set({ ...h.settings, meetings_job: { on: true, assistant: 'codex', configured: true } });
  h.context.startMeetingsRun('codex', 'cadence');
  assert.ok(h.settings.meetings_sync.lastAttempt > 0);
  assert.equal(Y.nextRun(h.context.meetingsInputs()).blockedBy, 'cooldown');
});

test('holds lift on a sign-in and a set-up, written whole', () => {
  const h = harness();
  h.set({ ...h.settings, meetings_sync: Y.full({ blocked: 'signed out', reason: 'signed out', runs: [Date.now() - 1000] }) });
  h.context.liftMeetingsHolds();
  assert.deepEqual([h.settings.meetings_sync.blocked, h.settings.meetings_sync.runs.length], [null, 1]);
  assert.match(main, /signedOutByRun\[agent\] = false;\s*liftMeetingsHolds\(\);/);
  assert.match(main, /meetingsSetup = null;\s*liftMeetingsHolds\(\);/);
});

test('one self resolver feeds the Calls window, the reminder card, the public page and the call itself', () => {
  assert.match(main, /upcomingEvents: \(\) => upcomingMeetings\(\),\s*selfNames: \(\) => selfNames\(\),/);
  const rec = fs.readFileSync(path.join(__dirname, '..', 'lib', 'recorder.js'), 'utf8');
  assert.match(rec, /const upcoming = this\.d\.upcomingEvents \? this\.d\.upcomingEvents\(\)/);
  assert.match(rec, /attendees: event \? inviteeNames\(event\.attendees, this\.d\.selfNames \? this\.d\.selfNames\(\) : \[\]\) : \[\],/);
  assert.match(rec, /self: \(\) => \(deps\.selfNames \? deps\.selfNames\(\) : \[\]\)/);
  const pages = fs.readFileSync(path.join(__dirname, '..', 'lib', 'pages.js'), 'utf8');
  assert.match(pages, /const self = \[\.\.\.\(this\.self \? this\.self\(\) : \[\]\), me\.email, me\.name\]/);
  assert.doesNotMatch(pages, /info\.calendar_account/);
});
