'use strict';

// Main's sync wiring (main.js), run for real in a VM: the sync block, verifyMeetings and runMeetingsJob as written,
// against a fake Claude Code or Codex (its answer sent when the test says), the real settings writer on a temporary
// settings.json (lib/settings.js saveSettingsFile and loadSettings, deep merge included) and timers the test fires.
// Reservations fail closed, the trigger goes with the run to dispatch, a verification under way is busy, a queued
// Check now goes through its own cap once what held it settles, a usage limit outlives lifted stops, and every run
// re-arms the one timer.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const Y = require('../lib/meetings-sync');
const J = require('../lib/meetings-job');
const { READ_BUSY } = require('../lib/store');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const between = (from, to) => main.slice(main.indexOf(from), main.indexOf(to));
const asVars = (code) => code.replace(/^const /gm, 'var ').replace(/^let /gm, 'var ');
const answer = (fields) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, ...fields });
const calendar = { calendar: true, calendar_account: 'calendar.owner@example.com', events: [] };
// A limit that resets three hours from now, whatever the clock says (never a minute away).
const resetClock = (ms = 3 * 3600e3) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Calcutta', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(new Date(Date.now() + ms)).map((p) => [p.type, p.value]));
  return `${parts.hour}:${parts.minute}${parts.dayPeriod.toLowerCase()} (Asia/Calcutta)`;
};
const limited = () => `You've hit your 5-hour limit · resets ${resetClock()}`;
const tick = () => new Promise((r) => setImmediate(r));
const SETTINGS = require('../lib/settings');
const folders = [];
test.after(() => folders.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function harness({ saves = true, configured = false, agent = 'claude', sync = {}, status = null } = {}) {
  // settings.json, written and read as main does: every change merged in by the real writer.
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'callmd-sync-'));
  folders.push(dir);
  const file = path.join(dir, 'settings.json');
  const write = (patch) => {
    const r = SETTINGS.saveSettingsFile(file, patch);
    if (r.ok) settings = SETTINGS.loadSettings(file);
    return r.ok;
  };
  let settings = null;
  write({
    meetings_job: { on: true, assistant: agent, configured, account: configured ? 'acct' : null, needsSetup: false },
    meetings_sync: Y.full(sync),
    reminders: { enabled: true, lead_minutes: 2 },
    ...(status ? { meetings_job_status: status } : {}),
  });
  const timers = [];
  const provider = []; // the fake assistant's runs under way: each waits for the test's answer
  const logs = [];
  const files = {}; // the data folder: upcoming.json
  const pills = [];
  let verifying = null; // a verification's checks, held until the test lets them finish
  const fake = { saves: true, saveFails: false, recording: false, holdVerify: false, codexAnswer: '' };
  fake.saves = saves;
  const context = vm.createContext({
    Date, Math, performance, Set, Map, Promise, AbortController, JSON, Number, String, Boolean, Array, Object,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    meetingsSync: Y, features: require('../lib/features'), S: require('../lib/schedule'), Q: require('../lib/prompts'),
    getSettings: () => settings,
    trySettings: (patch) => fake.saves && write(patch),
    setSettings: (patch) => { write(patch); return settings; },
    log: (level, message, fields) => logs.push({ level, message, ...fields }),
    settingsChanged() {}, tipDone() {},
    settingsData: () => ({ features: { meetings: {} } }),
    meetingsAgent: (s = settings) => s.meetings_job?.assistant || 'claude', meetingsConsented: () => true, meetingsReady: () => true,
    localChecks: { claude: { signedIn: 'in' }, codex: { signedIn: 'in' } },
    meetingsJob: {
      ...J,
      allowed: () => true,
      usesAcp: () => false, // Codex by its command line here, so the test answers it the same way
      findProgram: (id) => `/fake/${id}`,
      runProgram: (cmd, args, opts, done) => { provider.push(done); return { stdin: { end() {} } }; },
      killTree() {},
    },
    claudeMcpCheck: { calendar: 'ready' },
    store: {
      readJson: (file, fallback) => (file in files ? JSON.parse(files[file]) : fallback),
      READ_BUSY,
      readJsonHeld: (file, { tries } = {}) => ((fake.tries ||= []).push(tries), fake.held === file ? READ_BUSY : file in files ? JSON.parse(files[file]) : null),
      writeJson: (file, doc) => { if (fake.saveFails) throw new Error('disk full'); files[file] = JSON.stringify(doc); },
    },
    L: { upcoming: 'upcoming.json' },
    fs: { mkdtempSync: () => path.join(dir, 'run'), writeFileSync() {}, readFileSync: () => fake.codexAnswer, promises: { rm: async () => {} } },
    os: { tmpdir: () => dir }, path, P: require('../lib/paths'), DATA: dir, MEETINGS_FOLDER_PREFIX: 'callmd-meetings-', meetingsJobFolder: null,
    get recorder() { return fake.recording ? { m: {} } : { m: null, status: 'idle' }; },
    meetingsJobRun: null, meetingsSetup: null, meetingsJobSince: Date.now() - 2 * 3600e3,
    // verifyMeetings' own checks: the sign-in and the connector (held when the test says).
    localFile: (id) => `/fake/${id}`,
    checkLocal: () => (fake.holdVerify ? (verifying = verifying || deferred()).promise : Promise.resolve()),
    checkClaudeMcp: () => Promise.resolve(),
    checkChatGPT: () => Promise.resolve(),
    appWindow: null,
    net: { online: true },
    // Reminders: the card showing, as the questions slot.
    questions: new Map(), setPill: (slot, v) => { pills.push([slot, v]); if (v) context.questions.set(slot, v); else context.questions.delete(slot); },
    loadReminders: () => ({ handled: {} }), markHandled() {}, dndActive: () => false,
  });
  vm.runInContext(asVars(between('let meetingsTimer = null;', '/** Network back:')), context);
  vm.runInContext(asVars(between('let meetingsVerifying = null;', 'function verifyMeetings(')), context);
  for (const fn of ['verifyMeetings', 'checkMeetingsSetup', 'upcomingMeetings', 'saveMeetings', 'checkReminders']) vm.runInContext(main.match(new RegExp('(async )?function ' + fn + '\\([\\s\\S]*?\\n\\}'))[0], context);
  vm.runInContext(asVars(between('let meetingsJobStop = null;', 'function stopAgentRuns')), context);
  context.meetingsAccount = () => 'acct';
  const syncNow = () => Y.full(settings.meetings_sync);
  const h = {
    context, timers, provider, logs, fake, files, pills,
    // The sync's own timer (not a reminder look), live: never more than one.
    live: () => timers.filter((t) => !t.cleared && t.fn !== context.checkReminders),
    file, get settings() { return settings; },
    patch: (p) => assert.ok(write(p)), // through the real writer, as any change in main
    sync: syncNow,
    hold: (a) => Y.hold(syncNow(), a),
    // Spent budget and debounce set aside (holds kept), as if enough time had passed for the next read.
    fresh() {
      write({ meetings_sync: { ...syncNow(), runs: [], manual: [], lastTry: 0, lastManual: 0, lastAttempt: 0 } });
      context.meetingsMono.auto = [];
      context.meetingsMono.manual = [];
    },
    // The fake assistant answers its oldest run under way.
    async reply(doc, error = null) {
      const done = provider.shift();
      fake.codexAnswer = typeof doc === 'string' ? doc : JSON.stringify(doc.structured_output || {});
      done(error, typeof doc === 'string' ? doc : answer(doc), '');
      for (let i = 0; i < 4; i++) await tick();
    },
    async verified() {
      verifying.resolve();
      verifying = null;
      for (let i = 0; i < 4; i++) await tick();
    },
    // Settings' setup sheet: the account check, then Continue (the read), answered as the test says.
    async setup(id, doc, error = null) {
      await context.checkMeetingsSetup(id);
      const pending = context.checkMeetingsSetup(id, { fetch: true });
      for (let i = 0; i < 6 && !provider.length; i++) await tick();
      await h.reply(doc, error);
      return pending;
    },
  };
  return h;
}
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('calendar commands start in an empty folder apart from their input and output', async () => {
  for (const agent of ['claude', 'codex']) {
    const h = harness({ configured: true, agent });
    const { context } = h;
    context.fs.mkdtempSync = (prefix) => fs.mkdtempSync(path.join(context.DATA, path.basename(prefix)));
    context.fs.writeFileSync = fs.writeFileSync;
    const run = context.meetingsJob.runProgram;
    let start;
    context.meetingsJob.runProgram = (cmd, args, opts, done) => {
      start = { cwd: opts.cwd, files: fs.readdirSync(opts.cwd), args };
      return run(cmd, args, opts, done);
    };
    const job = context.runMeetingsJob(agent);
    await h.reply({ structured_output: calendar });
    await job;
    assert.deepEqual(start.files, []);
    if (agent === 'codex') {
      const after = (arg) => start.args[start.args.indexOf(arg) + 1];
      assert.equal(after('-C'), start.cwd);
      for (const arg of ['--output-schema', '-o']) assert.notEqual(path.dirname(after(arg)), start.cwd);
    }
  }
});

test('fail closed: a reservation or an attempt that cannot be saved starts no read', async () => {
  const h = harness({ saves: false });
  h.context.startMeetingsRun('claude', 'cadence');
  assert.equal(await h.context.runMeetingsJob('claude'), false);
  assert.equal(h.provider.length, 0, 'the assistant never ran');
  assert.equal(h.context.meetingsMono.auto.length + h.context.meetingsMono.manual.length, 0);
  assert.equal(h.context.meetingsRunTrigger, null, 'nothing is shown running');
  assert.ok(h.logs.some((l) => l.message === 'meetings read held' && l.why === 'unsaved'));
});

test('an automatic run reads for real: reserved as automatic, saved, logged by trigger and count, then the one timer re-armed', async () => {
  const h = harness();
  h.context.armMeetingsTimer();
  h.context.startMeetingsRun('claude', 'cadence');
  assert.equal(h.provider.length, 1);
  assert.equal(h.context.meetingsRunTrigger, 'cadence', 'shown while it runs');
  assert.deepEqual([h.sync().runs.length, h.sync().manual.length], [1, 0]);
  await h.reply(answer({ structured_output: calendar }));
  assert.equal(JSON.parse(h.files['upcoming.json']).events.length, 0, 'the list saved');
  assert.equal(h.settings.meetings_job_status.ok, true);
  const line = h.logs.find((l) => l.message === 'meetings sync');
  assert.deepEqual([line.trigger, line.outcome, line.count], ['cadence', 'ok', 0]);
  assert.doesNotMatch(JSON.stringify(h.logs), /calendar\.owner|example\.com/, 'no account in the logs');
  assert.equal(h.context.meetingsRunTrigger, null, 'cleared once it settles');
  assert.equal(h.live().length, 1, 'one timer: each re-arm cancels the one before');
  assert.ok(h.timers.length > 1);
});

test('the trigger goes with the run: a direct call is asked-for, even after a stale automatic trigger', async () => {
  const h = harness();
  h.context.meetingsRunTrigger = 'cadence'; // left from an earlier run
  h.context.runMeetingsJob('claude');
  assert.deepEqual([h.sync().runs.length, h.sync().manual.length], [0, 1], "Settings' own call spends the manual cap");
  await h.reply(answer({ structured_output: calendar }));
  assert.equal(h.logs.find((l) => l.message === 'meetings sync').trigger, 'manual');
});

test('a verification under way is busy, and its run keeps the trigger it was started with', async () => {
  const h = harness({ configured: true });
  h.fake.holdVerify = true;
  h.context.startMeetingsRun('claude', 'cadence');
  assert.equal(h.context.meetingsVerifying, 'claude');
  const i = h.context.meetingsInputs();
  assert.equal(i.running, true, 'verifying counts as running');
  assert.equal(Y.manual(i, Date.now()), 'cooldown', 'Check now waits for it');
  h.patch({ meetings_sync: Y.full({ ...h.sync(), lastAttempt: 0, lastTry: 0 }) });
  h.context.meetingsJobTick('window');
  assert.equal(h.provider.length, 0, 'no second run while it verifies');
  await h.verified();
  assert.equal(h.provider.length, 1);
  assert.deepEqual([h.sync().runs.length, h.sync().manual.length], [1, 0], 'reserved as automatic at dispatch');
  await h.reply(answer({ structured_output: calendar }));
  assert.equal(h.logs.find((l) => l.message === 'meetings sync').trigger, 'cadence');
  assert.equal(h.context.meetingsVerifying, null);
});

test('a save that fails is a failed read: backed off, and logged without its error', async () => {
  const h = harness();
  h.fake.saveFails = true;
  h.context.startMeetingsRun('claude', 'cadence');
  await h.reply(answer({ structured_output: { ...calendar, events: [] } }));
  assert.equal(h.settings.meetings_job_status.reason, 'failed');
  assert.ok(h.hold('claude').backoffUntil > Date.now());
  assert.doesNotMatch(JSON.stringify(h.logs), /disk full/);
});

test('a Check now queued at its cap goes through the cap when the recording ends, and reads nothing', async () => {
  const h = harness();
  const now = Date.now();
  h.patch({ meetings_sync: Y.full({ manual: Array.from({ length: 10 }, (_, k) => now - (k + 2) * 60_000), lastManual: now - 2 * 60_000 }) });
  h.fake.recording = true;
  h.context.meetingsQueuedManual = true;
  h.context.meetingsJobTick();
  assert.equal(h.context.meetingsQueuedManual, true, 'held while recording');
  assert.equal(h.live()[0].ms, Y.SYNC.BLOCKED_RETRY_MS, 'looked at again in a minute, never spun');
  h.fake.recording = false;
  h.context.meetingsJobTick('after-recording');
  await tick();
  assert.equal(h.context.meetingsQueuedManual, false);
  assert.equal(h.provider.length, 0, 'ten this hour: refused at dispatch');
  assert.ok(h.logs.some((l) => l.message === 'meetings read held' && l.why === 'budget' && l.trigger === 'manual'));
});

test('a Check now queued behind a run goes as soon as that run settles, not only after a recording', async () => {
  const h = harness();
  h.context.startMeetingsRun('claude', 'cadence');
  h.context.meetingsQueuedManual = true;
  await h.reply(answer({ structured_output: calendar }));
  const [timer] = h.live();
  assert.equal(timer.ms, 1000, 'the settle re-arms at once for the queued check');
  timer.fn();
  await tick();
  assert.equal(h.context.meetingsQueuedManual, false);
  assert.equal(h.provider.length, 1);
  assert.equal(h.sync().manual.length, 1, 'through the manual cap');
});

test('a run that Settings starts directly re-arms the timer when it settles', async () => {
  const h = harness();
  h.context.runMeetingsJob('claude');
  const before = h.timers.length;
  await h.reply(answer({ structured_output: calendar }));
  const armed = h.timers.slice(before).filter((t) => t.fn !== h.context.checkReminders);
  assert.ok(armed.length >= 1, 'armed by the run itself, not only by startMeetingsRun');
  assert.equal(h.live().length, 1);
});

const limitAnswer = () => ({ is_error: true, result: limited() });
const soon = () => ({ id: 'e1', title: 'Fixture', start: new Date(Date.now() + 5 * 60e3).toISOString(), end: new Date(Date.now() + 35 * 60e3).toISOString(), link: null, attendees: [] });

test('switching agent during a limit: Codex set up and working, Claude still paused until its reset', async () => {
  const h = harness({ configured: true, agent: 'claude', sync: { holds: { codex: { blocked: 'not found', reason: 'not found' } } } });
  h.context.runMeetingsJob('claude');
  await h.reply(limitAnswer(), new Error('limit'));
  const until = h.hold('claude').pausedUntil;
  assert.ok(until > Date.now());
  h.fresh();
  await h.setup('codex', { structured_output: calendar });
  assert.equal(h.settings.meetings_job.assistant, 'codex', 'set up: Codex is the working agent');
  assert.equal(h.hold('claude').pausedUntil, until, "Codex's good setup leaves Claude's limit");
  assert.deepEqual(h.hold('codex'), { blocked: null, reason: null, pausedUntil: 0, backoffUntil: 0, backoffMs: 0 }, "and counts for Codex once it succeeds: its old stop is gone");
  // The plan as it would be with no Claude hold at all: whatever the hour, cadence or gates, a fixed clock or not.
  const now = Date.now();
  const without = (i) => ({ ...i, sync: { ...i.sync, holds: { ...i.sync.holds, claude: {} } } });
  const codexIn = h.context.meetingsInputs();
  const codex = Y.nextRun(codexIn, now);
  assert.notEqual(codex.blockedBy, 'paused');
  assert.equal(codex.nextAt, Y.nextRun(without(codexIn), now).nextAt, "Codex's next check owes nothing to Claude's reset");
  assert.equal(h.context.reserveMeetingsRead('manual', 'codex').why, 'cooldown', 'only the shared one-a-minute debounce, not a pause');
  h.patch({ meetings_job: { assistant: 'claude' } });
  const claudeIn = h.context.meetingsInputs();
  const claude = Y.nextRun(claudeIn, now);
  const free = Date.parse(Y.nextRun(without(claudeIn), now).nextAt);
  assert.equal(claude.blockedBy, 'paused', 'back to Claude: paused');
  assert.equal(claude.nextAt, new Date(Math.max(until, free)).toISOString(), 'its next check: the later of its reset and the cadence and gates');
});

test('cancelling a failed second setup leaves the working agent exactly as it was', async () => {
  const h = harness({ configured: true, agent: 'claude' });
  h.context.runMeetingsJob('claude');
  await h.reply({ structured_output: { ...calendar, events: [soon()] } });
  const working = JSON.stringify([h.hold('claude'), h.settings.meetings_job]);
  assert.equal(h.context.upcomingMeetings().length, 1);
  // A Codex trial finds no calendar, then Cancel.
  h.fresh();
  await h.setup('codex', { structured_output: { calendar: false, calendar_account: null, events: [] } });
  h.context.cancelMeetingsSetup();
  assert.equal(JSON.stringify([h.hold('claude'), h.settings.meetings_job]), working, "Claude's holds and job unchanged");
  assert.equal(h.hold('codex').blocked, null, 'a failed trial counts for nothing');
  assert.equal(h.context.upcomingMeetings().length, 1, "Claude's meetings kept");
  const dayLater = Y.nextRun(h.context.meetingsInputs(), Date.now() + 24 * 3600e3);
  assert.equal(dayLater.blockedBy, null);
  assert.ok(dayLater.nextAt, 'still planned a day later');
  // Claude set up again (the working agent) hits its usage limit, then Cancel: the limit is the provider's fact, so it
  // holds Claude, and no other read goes before it resets; its calendar, job and meetings stay as they were.
  h.fresh();
  const out = await h.setup('claude', limitAnswer(), new Error('limit'));
  assert.equal(out.features.meetings.run.reason, 'limit');
  h.context.cancelMeetingsSetup();
  const until = h.hold('claude').pausedUntil;
  assert.ok(until > Date.now(), "a re-setup's limit is kept");
  assert.equal(h.hold('claude').blocked, null);
  assert.equal(h.context.upcomingMeetings().length, 1);
  assert.equal(h.settings.meetings_job.assistant, 'claude');
  assert.equal(h.context.meetingsSync.reserve(h.sync(), 'manual', Date.now() + 61_000, { agent: 'claude' }).why, 'paused', 'no read at +61 s, before the reset');
  assert.equal(h.context.reserveMeetingsRead('manual', 'claude').why, 'paused');
  // A trial agent's own limit is the provider's fact: it holds that agent, never the working one.
  const other = harness({ configured: true, agent: 'codex' });
  await other.setup('claude', limitAnswer(), new Error('limit'));
  other.context.cancelMeetingsSetup();
  assert.ok(other.hold('claude').pausedUntil > Date.now());
  assert.equal(other.hold('codex').pausedUntil, 0);
  assert.equal(other.settings.meetings_job.assistant, 'codex');
});

test('Set up again after a disconnect shows the new calendar at once, the same provider or another (real settings writer)', async () => {
  for (const [before, after] of [['codex', 'codex'], ['claude', 'codex']]) {
    const h = harness({ configured: true, agent: before });
    h.context.claudeMcpCheck.calendar = null; // a disconnected Claude calendar has no connector either
    h.context.runMeetingsJob(before);
    await h.reply({ structured_output: { calendar: false, calendar_account: null, events: [] } });
    assert.equal(h.settings.meetings_job_status.calendarMissing, true);
    assert.equal(h.context.upcomingMeetings().length, 0);
    // Set up again (or with the other provider): one meeting.
    h.fresh();
    await h.setup(after, { structured_output: { ...calendar, events: [soon()] } });
    const saved = JSON.parse(fs.readFileSync(h.file, 'utf8')).meetings_job_status;
    assert.deepEqual([saved.ok, saved.calendar, saved.count, saved.calendarMissing, saved.via], [true, true, 1, false, after], `${before} → ${after}: saved as found`);
    assert.equal(typeof saved.lastSuccess?.at, 'string', 'and the last success is this read');
    assert.equal(h.context.upcomingMeetings().length, 1, `${before} → ${after}: shown at once, not after the next read`);
    assert.ok(h.context.meetingsInputs().lastSuccessAt > Date.now() - 60e3, 'the sync sees the read');
    assert.equal(h.context.features.lastRun(h.settings.meetings_job_status).state, 'ok');
  }
});

test('disconnect, then an offline retry: the stale list stays gone, its reminder goes, and a manual recording is named by time', async () => {
  const h = harness();
  h.context.runMeetingsJob('claude');
  await h.reply({ structured_output: { ...calendar, events: [soon()] } });
  assert.equal(h.context.upcomingMeetings().length, 1);
  h.context.questions.set('reminder', { eventId: 'e1', expiresAt: Date.now() + 10 * 60e3 });
  // The calendar is disconnected (its connector gone too).
  h.context.claudeMcpCheck.calendar = null;
  h.fresh();
  h.context.runMeetingsJob('claude');
  await h.reply({ structured_output: { calendar: false, calendar_account: null, events: [] } });
  assert.equal(h.context.upcomingMeetings().length, 0);
  const saved = JSON.parse(h.files['upcoming.json']);
  assert.deepEqual([saved.calendar, saved.events.length], [false, 0], 'the list itself is emptied, until a good read');
  h.context.checkReminders();
  assert.equal(h.context.questions.has('reminder'), false, 'the reminder showing for it is taken back');
  // Check now, offline: the last attempt is a failure now, and the list must not come back.
  h.fresh();
  h.context.runMeetingsJob('claude');
  await h.reply('', Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
  assert.equal(h.settings.meetings_job_status.ok, false);
  assert.equal(h.context.upcomingMeetings().length, 0, 'still gone after a failure');
  assert.equal(h.settings.meetings_job_status.calendarMissing, true);
  assert.equal(h.context.features.lastRun(h.settings.meetings_job_status).state, 'no-calendar', 'Calls shows Connect your calendar, not stale rows');
  // A recording started by hand now (lib/recorder.js startOnce) finds no meeting: named by time.
  assert.equal(h.context.S.matchEvent(h.context.upcomingMeetings(), Date.now()), null);
  // A good read brings the list back.
  h.fresh();
  h.context.runMeetingsJob('claude');
  await h.reply({ structured_output: { ...calendar, events: [soon()] } });
  assert.equal(h.context.upcomingMeetings().length, 1);
  assert.equal(h.settings.meetings_job_status.calendarMissing, false);
  assert.doesNotMatch(main, /keepStale/, 'no surface shows or clicks a stale meeting');
});

test('a restart with the clock moved back two hours: today\'s spent reads still count, so nothing more goes', async () => {
  const ahead = Date.now() + 2 * 3600e3; // the clock before the restart
  const sync = { manual: Array.from({ length: 20 }, (_, i) => ahead - i * 61 * 60e3), runs: Array.from({ length: 24 }, (_, i) => ahead - i * 55 * 60e3), lastTry: ahead, lastManual: ahead };
  const h = harness({ sync });
  assert.equal(await h.context.runMeetingsJob('claude'), false);
  h.context.startMeetingsRun('claude', 'cadence');
  await tick();
  assert.equal(h.provider.length, 0, 'no 21st manual or 25th automatic read');
  assert.deepEqual(h.logs.filter((l) => l.message === 'meetings read held').map((l) => l.why), ['budget', 'budget']);
  assert.equal(Y.nextRun(h.context.meetingsInputs(), Date.now()).blockedBy, 'budget');
});

test('the person themselves, by their calendar account too: left out of the call, and the call page names no invitees', () => {
  const SP = require('../lib/speakers');
  const context = vm.createContext({
    SP,
    auth: { status: () => ({ email: 'vdb.person@example.com', name: 'VDB Person' }) },
    getSettings: () => ({ meetings_job_status: { lastSuccess: { calendar_account: 'calendar.owner@example.org' } } }),
  });
  vm.runInContext(main.match(/function selfNames\([\s\S]*?\n\}/)[0], context);
  const self = context.selfNames();
  const { inviteeNames } = require('../lib/invitees');
  const list = ['Calendar Owner', 'Vdb Person', 'Invitee Sentinel One', 'calendar.owner@example.org'];
  assert.deepEqual(inviteeNames(list, self), ['Invitee Sentinel One'], 'the capture and the reminder card');
  const R = require('../lib/review');
  const page = require('../lib/review-page/index.js');
  const real = page.renderSharedHtml;
  let seen = null;
  page.renderSharedHtml = (m) => { seen = m; return ''; };
  try {
    R.renderSharedHtml({ title: 'x', attendees: list, pending: {}, generatedAt: Date.now() }, { streamUrl: null });
  } finally {
    page.renderSharedHtml = real;
  }
  assert.deepEqual(seen.attendees, [], 'the published page: no invitee at all');
  // One resolver feeds all of them.
  assert.match(main, /upcomingEvents: \(\) => upcomingMeetings\(\),\s*selfNames: \(\) => selfNames\(\),/);
  const rec = fs.readFileSync(path.join(__dirname, '..', 'lib', 'recorder.js'), 'utf8');
  assert.doesNotMatch(rec, /self: \(\) => \(deps\.selfNames/, 'the page queue needs no self names: it sends no invitees');
});

test('a stale list is used by nothing: cards, call naming, a detected call, the Calls window and a click there', () => {
  const doc = { source: 'claude', events: [{ id: 'e1', title: 'x', start: new Date(Date.now() + 3600e3).toISOString(), end: new Date(Date.now() + 7200e3).toISOString(), attendees: [] }] };
  const context = vm.createContext({ store: { readJson: () => doc }, L: { upcoming: 'upcoming.json' }, S: require('../lib/schedule'), meetingsAgent: () => 'claude', getSettings: () => ({}) });
  vm.runInContext(main.match(/function upcomingMeetings\([\s\S]*?\n\}/)[0], context);
  const on = { meetings_job: { on: true, assistant: 'claude' } };
  assert.equal(context.upcomingMeetings({ ...on, meetings_job_status: { ok: true, calendar: true, via: 'claude' } }).length, 1);
  assert.equal(context.upcomingMeetings({ ...on, meetings_job_status: { ok: true, calendar: false, via: 'claude' } }).length, 0, 'no calendar now');
  assert.equal(context.upcomingMeetings({ ...on, meetings_job_status: { ok: false, reason: 'offline', calendarMissing: true, via: 'claude' } }).length, 0, 'nor after a later failure');
  doc.calendar = false;
  assert.equal(context.upcomingMeetings({ ...on }).length, 0, 'a list emptied for no calendar');
  for (const use of [/const events = upcomingMeetings\(settings\);/, /upcomingEvents: \(\) => upcomingMeetings\(\),/, /events: signal\.kind === 'detected' \? upcomingMeetings\(\) : \[\]/, /built\.meetings\.upcoming = upcomingMeetings\(s\)\./, /const event = upcomingMeetings\(\)\.find\(e => e\.id === msg\.id\);/]) assert.match(main, use);
});

test('failed calendar checks between good ones keep meetings and reminders alive until end and use backoff', async () => {
  const h = harness();
  const soon = (offsetStartMs = 90e3, offsetEndMs = 1800e3, id = 'e1', title = 'Secret Meeting Title') => ({
    id,
    title,
    start: new Date(Date.now() + offsetStartMs).toISOString(),
    end: new Date(Date.now() + offsetEndMs).toISOString(),
    link: null,
    attendees: [],
  });
  h.context.runMeetingsJob('claude');
  await h.reply({ structured_output: { calendar: true, calendar_account: 'a@example.com', events: [soon()] } });
  assert.equal(h.context.upcomingMeetings().length, 1);

  // Lead 2-minute reminder fires and is logged without exposing the meeting title or id.
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder')?.eventId, 'e1');
  const shownLog = h.logs.find((l) => l.message === 'reminder card' && l.shows === 'calendar');
  assert.deepEqual({ shows: shownLog.shows, late: shownLog.late, busy: shownLog.busy }, { shows: 'calendar', late: false, busy: false });
  assert.equal(JSON.stringify(shownLog).includes('Secret Meeting Title'), false);

  // Two consecutive "calendar unavailable" checks back off instead of permanently stopping, and keep the list + reminder.
  for (let i = 1; i <= 2; i++) {
    h.fresh();
    h.patch({ meetings_sync: { ...h.sync(), holds: {} } });
    h.context.runMeetingsJob('claude');
    await h.reply({ structured_output: { calendar: null, calendar_account: null, events: [] } });
    assert.equal(h.settings.meetings_job_status.ok, false);
    assert.equal(h.settings.meetings_job_status.reason, 'calendar unavailable');
    assert.equal(h.hold('claude').blocked, null, 'calendar unavailable must back off, not stop permanently');
    assert.ok(h.hold('claude').backoffMs >= 15 * 60e3);
    assert.equal(h.context.upcomingMeetings().length, 1, `failed check ${i} keeps last good meetings`);
    h.context.checkReminders();
    assert.equal(h.context.questions.get('reminder')?.eventId, 'e1', `failed check ${i} keeps open reminder`);
  }

  // Once a good check arrives, backoff clears.
  h.fresh();
  h.patch({ meetings_sync: { ...h.sync(), holds: {} } });
  h.context.runMeetingsJob('claude');
  await h.reply({ structured_output: { calendar: true, calendar_account: 'a@example.com', events: [soon(90e3, 1800e3), soon(3600e3, 5400e3, 'e2', 'Later')] } });
  assert.equal(h.hold('claude').backoffMs, 0);
  assert.equal(h.context.upcomingMeetings().length, 2);

  // Expired ended meetings drop out even when no newer read succeeded.
  h.context.saveMeetings([{ id: 'ended', title: 'Over', start: new Date(Date.now() - 1200e3).toISOString(), end: new Date(Date.now() - 60e3).toISOString(), attendees: [] }], 'claude');
  assert.equal(h.context.upcomingMeetings().length, 0);
});

test('a meeting that just started within 5 minutes triggers late reminder, drops when cancelled in a covered read, and deduplicates replacements', async () => {
  const h = harness();
  const m1 = {
    id: 'started-1',
    title: 'Daily Sync',
    start: new Date(Date.now() - 120e3).toISOString(),
    end: new Date(Date.now() + 1680e3).toISOString(),
    link: null,
    attendees: [],
  };
  const m2 = {
    id: 'later-2',
    title: 'Later Review',
    start: new Date(Date.now() + 3600e3).toISOString(),
    end: new Date(Date.now() + 5400e3).toISOString(),
    link: null,
    attendees: [],
  };
  // Initial list with m1 + m2 raises the late reminder for m1.
  h.context.saveMeetings([m1, m2], 'claude');
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder')?.eventId, 'started-1');
  const lateLog = h.logs.find((l) => l.message === 'reminder card' && l.shows === 'calendar');
  assert.equal(lateLog.late, true);

  // An uncovered read (readFrom = now, e.g. skill inbox) keeps m1 during the 5-min window unless replaced under another ID.
  h.context.saveMeetings([m2], 'claude', { readFrom: Date.now() });
  assert.deepEqual(h.context.upcomingMeetings().map((e) => e.id), ['started-1', 'later-2']);
  const replacement = { ...m1, id: 'started-1-replaced' };
  h.context.saveMeetings([replacement, m2], 'claude', { readFrom: Date.now() });
  assert.deepEqual(h.context.upcomingMeetings().map((e) => e.id), ['started-1-replaced', 'later-2']);

  // Restore started-1 so checkReminders shows its card, then simulate runMeetingsJob omitting it (covered readFrom = now - 5 min -> cancelled).
  h.context.saveMeetings([m1, m2], 'claude');
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder')?.eventId, 'started-1');
  h.context.runMeetingsJob('claude');
  await h.reply({ structured_output: { calendar: true, calendar_account: 'a@example.com', events: [m2] } });
  assert.equal(h.settings.meetings_job_status.ok, true);
  assert.deepEqual(h.context.upcomingMeetings().map((e) => e.id), ['later-2']);
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.ok(h.logs.some((l) => l.message === 'reminder card' && l.reason === 'gone'));
});

function reminderHarness(t) {
  const h = harness();
  h.context.DATA = path.dirname(h.file);
  h.context.CC = require('../lib/callcard');
  h.context.callCards = [];
  h.context.showCards = () => {};
  h.context.live = (s) => s === 'recording' || s === 'paused';
  let mono = 0;
  h.context.reminderMemory = require('../lib/reminder-memory').createReminderMemory({ now: () => mono, log: h.context.log });
  for (const fn of ['loadReminders', 'markHandled', 'putCard', 'dropCard', 'syncCalendarCard']) {
    vm.runInContext(main.match(new RegExp('(async )?function ' + fn + '\\([\\s\\S]*?\\n\\}'))[0], h.context);
  }
  const baseSetPill = h.context.setPill;
  h.context.setPill = (slot, v) => {
    baseSetPill(slot, v);
    h.context.syncCalendarCard();
  };
  h.context.updatePill = (slot, v) => {
    if (!h.context.questions.has(slot) || !v) return false;
    h.context.questions.set(slot, v);
    h.pills.push([slot, v]);
    h.context.syncCalendarCard();
    return true;
  };
  const realDate = Date;
  let clockOffset = 0;
  h.context.Date = class extends realDate {
    static now() { return realDate.now() + clockOffset; }
  };
  t.after(() => { h.context.Date = realDate; });

  const baseNow = realDate.now();
  const make = (id, title, offsetStartMs, offsetEndMs = offsetStartMs + 1800e3, link = null) => ({
    id,
    title,
    start: new Date(baseNow + offsetStartMs).toISOString(),
    end: new Date(baseNow + offsetEndMs).toISOString(),
    link,
    attendees: [],
  });
  const pendingCheckTimers = () => h.timers.filter((timer) => !timer.cleared && timer.fn === h.context.checkReminders);
  const runNextCheckTimer = () => {
    const timer = pendingCheckTimers()[0];
    assert.ok(timer, 'expected a queued 300 ms checkReminders timer');
    timer.cleared = true;
    timer.fn();
  };
  const drainCheckTimers = () => {
    for (const timer of pendingCheckTimers()) {
      timer.cleared = true;
      timer.fn();
    }
  };
  const shownFor = (eventId, expiresAt) =>
    h.pills.filter(([slot, pill]) => slot === 'reminder' && pill && pill.eventId === eventId && (expiresAt === undefined || pill.expiresAt === expiresAt));
  const calendarCardFor = (eventId) => h.context.callCards.find((c) => c.kind === 'calendar' && c.eventId === eventId);

  return {
    h,
    baseNow,
    make,
    setClockOffset: (ms) => { clockOffset = ms; },
    later: (ms) => { mono += ms; },
    pendingCheckTimers,
    runNextCheckTimer,
    drainCheckTimers,
    shownFor,
    calendarCardFor,
  };
}

test('reminder pill keeps its event payload so syncCalendarCard shows, updates, and drops the calendar card', (t) => {
  const { h, make, setClockOffset, drainCheckTimers, shownFor, calendarCardFor } = reminderHarness(t);

  // Opening a reminder keeps event on the pill and creates the calendar card.
  const e1 = make('e1', 'Weekly Sync', 60e3);
  h.context.saveMeetings([e1], 'claude');
  h.context.checkReminders();
  const open1 = h.context.questions.get('reminder');
  assert.equal(open1?.eventId, 'e1');
  assert.deepEqual({ ...open1.event }, { ...h.context.S.normalizeUpcoming([e1], 0)[0] });
  const card1 = calendarCardFor('e1');
  assert.equal(card1?.id, 'calendar:e1');
  assert.equal(card1.kind, 'calendar');
  assert.equal(card1.title, 'Weekly Sync');

  // Moving e1 within the lead window closes the stale id@start pill, updates the calendar card, and reminds once for the new start.
  const e1Near = make('e1', 'Weekly Sync', 90e3);
  h.context.saveMeetings([e1Near], 'claude');
  drainCheckTimers();
  const open2 = h.context.questions.get('reminder');
  const nearExpiry = Date.parse(e1Near.start) + 5 * 60_000;
  assert.equal(open2?.eventId, 'e1');
  assert.equal(open2.event?.start, e1Near.start);
  assert.equal(open2.expiresAt, nearExpiry);
  assert.ok(h.logs.some((l) => l.message === 'reminder card' && l.shows === null && l.reason === 'moved'));
  const card2 = calendarCardFor('e1');
  assert.equal(card2?.id, 'calendar:e1');
  assert.equal(card2.sub, h.context.CC.calendarCard(e1Near, Date.now(), { busy: false, people: false }).sub);
  assert.equal(Object.hasOwn(h.context.loadReminders().handled, h.context.S.reminderKey(e1)), true);
  assert.equal(Object.hasOwn(h.context.loadReminders().handled, h.context.S.reminderKey(e1Near)), true);

  h.context.setPill('reminder', null);
  assert.equal(calendarCardFor('e1'), undefined);
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.equal(shownFor('e1', nearExpiry).length, 1);

  // Moving an open meeting outside the lead window closes the pill and drops the calendar card until the new window arrives.
  const e2 = make('e2', 'Design Review', 60e3);
  h.context.saveMeetings([e2], 'claude');
  h.context.checkReminders();
  assert.equal(calendarCardFor('e2')?.id, 'calendar:e2');

  const e2Later = make('e2', 'Design Review', 30 * 60e3);
  h.context.saveMeetings([e2Later], 'claude');
  drainCheckTimers();
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.equal(calendarCardFor('e2'), undefined);

  setClockOffset(29 * 60e3);
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder')?.event?.start, e2Later.start);
  assert.equal(calendarCardFor('e2')?.id, 'calendar:e2');
});

test('a handled meeting that disappears from a read and returns at a different start reminds once; returning at the same start stays handled', (t) => {
  const { h, baseNow, make, drainCheckTimers, shownFor, calendarCardFor } = reminderHarness(t);

  // e1 reminds at start A, disappears from a covered read, then returns at start B -> reminds once at B.
  const e1A = make('e1', 'Weekly Sync', 60e3);
  h.context.saveMeetings([e1A], 'claude');
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder')?.event?.start, e1A.start);
  assert.equal(calendarCardFor('e1')?.id, 'calendar:e1');

  h.context.saveMeetings([], 'claude', { readFrom: baseNow - 5 * 60_000 });
  drainCheckTimers();
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.equal(calendarCardFor('e1'), undefined);
  assert.ok(h.logs.some((l) => l.message === 'reminder card' && l.shows === null && l.reason === 'gone'));

  const e1B = make('e1', 'Weekly Sync', 90e3);
  h.context.saveMeetings([e1B], 'claude');
  drainCheckTimers();
  const bExpiry = Date.parse(e1B.start) + 5 * 60_000;
  assert.equal(h.context.questions.get('reminder')?.event?.start, e1B.start);
  assert.equal(calendarCardFor('e1')?.id, 'calendar:e1');
  h.context.setPill('reminder', null);
  h.context.checkReminders();
  assert.equal(shownFor('e1', bExpiry).length, 1);

  // e2 reminds at start A, disappears from a read, then returns at the same start A -> stays handled.
  const e2A = make('e2', 'Retro', 60e3);
  h.context.saveMeetings([e2A], 'claude');
  h.context.checkReminders();
  const e2AExpiry = Date.parse(e2A.start) + 5 * 60_000;
  assert.equal(shownFor('e2', e2AExpiry).length, 1);

  h.context.saveMeetings([], 'claude', { readFrom: baseNow - 5 * 60_000 });
  drainCheckTimers();
  assert.equal(h.context.questions.get('reminder'), undefined);

  h.context.saveMeetings([e2A], 'claude');
  drainCheckTimers();
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.equal(shownFor('e2', e2AExpiry).length, 1);
});

test('moving A -> B -> A before queued checks run never reminds twice for the original start time', (t) => {
  const { h, make, pendingCheckTimers, runNextCheckTimer, drainCheckTimers, shownFor } = reminderHarness(t);

  // (a) Already handled at A: A -> B -> A before queued checks fire (both dismissed and left open) stays handled at A.
  const e1A = make('e1', 'Standup', 60e3);
  const e1B = make('e1', 'Standup', 30 * 60e3);
  const e1AExpiry = Date.parse(e1A.start) + 5 * 60_000;

  h.context.saveMeetings([e1A], 'claude');
  drainCheckTimers();
  assert.equal(shownFor('e1', e1AExpiry).length, 1);

  // Dismissed path: A -> B -> A with queued checks drained at the end.
  h.context.setPill('reminder', null);
  h.context.saveMeetings([e1B], 'claude');
  h.context.saveMeetings([e1A], 'claude');
  assert.equal(pendingCheckTimers().length, 2);
  drainCheckTimers();
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.equal(shownFor('e1', e1AExpiry).length, 1);

  // Check runs while at B (closes pill), then moved back to A: still handled at A.
  h.context.saveMeetings([e1B], 'claude');
  drainCheckTimers();
  h.context.saveMeetings([e1A], 'claude');
  drainCheckTimers();
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.equal(shownFor('e1', e1AExpiry).length, 1);

  // (b) Never reminded yet: A -> B -> A before queued checks run shows A once even after dismissing.
  const e2A = make('e2', 'Planning', 60e3);
  const e2B = make('e2', 'Planning', 90e3);
  const e2AExpiry = Date.parse(e2A.start) + 5 * 60_000;

  h.context.saveMeetings([e2A], 'claude');
  h.context.saveMeetings([e2B], 'claude');
  h.context.saveMeetings([e2A], 'claude');
  assert.equal(pendingCheckTimers().length, 3);

  runNextCheckTimer();
  assert.equal(h.context.questions.get('reminder')?.event?.start, e2A.start);
  h.context.setPill('reminder', null);
  drainCheckTimers();
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.equal(shownFor('e2', e2AExpiry).length, 1);
});

test('explicit skips stay keyed by id across moves and occurrence/skip entries older than 24h are pruned', (t) => {
  const { h, make, setClockOffset, drainCheckTimers } = reminderHarness(t);

  const s1A = make('s1', 'Optional Sync', 60e3);
  const s1B = make('s1', 'Optional Sync', 90e3);
  h.context.saveMeetings([s1A], 'claude');
  drainCheckTimers();
  assert.equal(h.context.questions.get('reminder')?.eventId, 's1');

  h.context.setPill('reminder', null);
  h.context.markHandled('s1', true);
  assert.deepEqual(h.context.loadReminders().skipped, ['s1']);

  // Moving s1 or dropping and re-adding it at a new start time keeps it skipped.
  h.context.saveMeetings([s1B], 'claude');
  drainCheckTimers();
  assert.equal(h.context.questions.get('reminder'), undefined);

  h.context.saveMeetings([], 'claude', { readFrom: Date.now() - 5 * 60_000 });
  drainCheckTimers();
  const s1C = make('s1', 'Optional Sync', 120e3);
  h.context.saveMeetings([s1C], 'claude');
  drainCheckTimers();
  assert.equal(h.context.questions.get('reminder'), undefined);

  // Advance past 24 hours: both occurrence handled keys and skipped ids are pruned.
  setClockOffset(24 * 60 * 60 * 1000 + 1_000);
  const pruned = h.context.loadReminders();
  assert.deepEqual(JSON.parse(JSON.stringify(pruned.handled)), {});
  assert.deepEqual(JSON.parse(JSON.stringify(pruned.skipped)), []);
  const saved = h.context.store.readJson(path.join(h.context.DATA, 'reminders.json'), {});
  assert.equal(saved.version, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(saved.handled)), {});
  assert.deepEqual(JSON.parse(JSON.stringify(saved.skipped)), []);
});

test('while another program holds reminders.json, handled reminders are kept and none shows again', (t) => {
  const { h, make, drainCheckTimers } = reminderHarness(t);
  const { fake } = h;
  const file = path.join(h.context.DATA, 'reminders.json');
  const doc = () => h.context.store.readJson(file, null);
  h.context.saveMeetings([make('r1', 'Standup', 60e3)], 'claude');
  drainCheckTimers();
  assert.equal(h.context.questions.get('reminder')?.eventId, 'r1');
  h.context.setPill('reminder', null);
  h.context.markHandled('r1', true);
  const before = doc();
  assert.deepEqual(before.skipped, ['r1']);
  fake.held = file;
  fake.tries = [];
  h.context.markHandled('other', true);
  assert.deepEqual(doc(), before, 'nothing is written over it');
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.deepEqual(fake.tries, [5, 1], 'the regular check, which also runs during a call, never waits');
  fake.held = null;
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder'), undefined, 'still handled');
  h.context.markHandled('other', true);
  assert.deepEqual([...doc().skipped].sort(), ['other', 'r1']);
});

test('reminders.json refused for good: after minutes reminders show again, each once, and the file wins when it can be read', (t) => {
  const { h, make, later, drainCheckTimers } = reminderHarness(t);
  const { fake } = h;
  const file = path.join(h.context.DATA, 'reminders.json');
  const doc = () => h.context.store.readJson(file, null);
  const shown = () => h.context.questions.get('reminder')?.eventId;
  const memoryLogs = () => h.logs.filter((l) => /reminders\.json/.test(l.message)).map((l) => l.message);
  h.context.saveMeetings([make('r1', 'Standup', 60e3)], 'claude');
  drainCheckTimers();
  h.context.setPill('reminder', null);
  h.context.markHandled('r1', true);
  const before = doc();

  fake.held = file;
  fake.saveFails = true; // not even a write goes through
  const r2 = make('r2', 'Review', 60e3);
  h.files[h.context.L.upcoming] = JSON.stringify(h.context.S.upcomingDoc([r2], { source: 'claude', now: Date.now() }));
  const look = (ms) => { later(ms); h.context.checkReminders(); };
  for (let i = 0; i < 12; i++) look(15_000);
  assert.equal(shown(), undefined, 'nothing on a guess before 3 minutes');
  look(15_000);
  assert.equal(shown(), 'r2', 'then as if the file were missing');
  h.context.setPill('reminder', null);
  for (let i = 0; i < 5; i++) look(15_000);
  assert.equal(shown(), undefined, 'handled, though it could not be saved: not shown again');
  assert.deepEqual(memoryLogs(), ['reminders.json has been refused for minutes: reminders go on without it', 'reminders.json could not be saved: what is handled is kept until the app quits'], 'each logged once');

  fake.held = null;
  fake.saveFails = false;
  look(15_000);
  assert.equal(shown(), undefined, 'readable again: still not shown again');
  assert.deepEqual(doc(), before, 'and nothing was written over it');
  h.context.markHandled('r3', true);
  const after = doc();
  assert.deepEqual([...after.skipped].sort(), ['r1', 'r3'], 'the next write keeps what the file said');
  assert.deepEqual(Object.keys(after.handled).sort(), [...Object.keys(before.handled), h.context.S.reminderKey(r2)].sort(), 'and adds what was handled meanwhile');
});

test('legacy id-only reminders.json migrates handled entries to the meeting current start only and preserves explicit skips', (t) => {
  const { h, baseNow, make, drainCheckTimers, shownFor } = reminderHarness(t);

  const e1T1 = make('e1', 'Weekly Sync', 60e3);
  const g1T1 = make('7a8b9c@google.com', 'Google Invite', 60e3);
  const f1Raw = {
    title: 'Standup',
    start: new Date(baseNow + 60e3).toISOString(),
    end: new Date(baseNow + 1860e3).toISOString(),
    link: null,
    attendees: [],
  };
  const [f1T1] = h.context.S.normalizeUpcoming([f1Raw], 0);

  h.context.store.writeJson(h.context.L.upcoming, h.context.S.upcomingDoc([e1T1, g1T1, f1Raw], { source: 'claude', now: baseNow }));
  h.context.store.writeJson(path.join(h.context.DATA, 'reminders.json'), {
    handled: {
      e1: baseNow,
      '7a8b9c@google.com': baseNow,
      [f1T1.id]: baseNow,
      missing: baseNow,
      stale: baseNow - 25 * 3600e3,
    },
    skipped: ['7a8b9c@google.com', 'stale'],
  });

  // Legacy entries suppress only each meeting's current start T1 and drop stale/missing bare IDs.
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder'), undefined);
  const migrated = h.context.loadReminders();
  assert.deepEqual(Object.keys(migrated.handled).sort(), [
    h.context.S.reminderKey(g1T1),
    h.context.S.reminderKey(f1T1),
    h.context.S.reminderKey(e1T1),
  ].sort());
  assert.deepEqual(migrated.skipped, ['7a8b9c@google.com']);

  // Moving to T2 (and bringing back missing) reminds for e1 and missing once, while g1 remains skipped.
  const e1T2 = make('e1', 'Weekly Sync', 90e3);
  const g1T2 = make('7a8b9c@google.com', 'Google Invite', 90e3);
  const missingT2 = make('missing', 'Back Again', 90e3);
  h.context.saveMeetings([e1T2, g1T2, missingT2], 'claude');
  drainCheckTimers();

  const e1T2Expiry = Date.parse(e1T2.start) + 5 * 60_000;
  assert.equal(h.context.questions.get('reminder')?.eventId, 'e1');
  assert.equal(h.context.questions.get('reminder').event?.start, e1T2.start);
  h.context.setPill('reminder', null);

  h.context.checkReminders();
  const missingExpiry = Date.parse(missingT2.start) + 5 * 60_000;
  assert.equal(h.context.questions.get('reminder')?.eventId, 'missing');
  assert.equal(h.context.questions.get('reminder').event?.start, missingT2.start);
  h.context.setPill('reminder', null);

  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.equal(shownFor('e1', e1T2Expiry).length, 1);
  assert.equal(shownFor('missing', missingExpiry).length, 1);
  assert.equal(shownFor('7a8b9c@google.com').length, 0);
});

test('calendar reminder card Join opens the meeting link and busy/idle transitions update the card', (t) => {
  const { h, baseNow, make, calendarCardFor } = reminderHarness(t);
  const openedLinks = [];
  const startedRecordings = [];
  const recState = { status: 'idle', m: null, startPromise: null, account: null, forgetCredits() {} };
  Object.defineProperty(h.context, 'recorder', { get: () => recState, configurable: true });
  Object.assign(h.context, {
    openWeb: (url) => { openedLinks.push(url); return true; },
    auth: { status: () => ({ signedIn: true }), pending: false },
    startWhenIdle: (opts) => startedRecordings.push(opts),
    showControls() {},
    startSignIn() {},
    act: (p) => p,
    lastStatus: 'idle',
    minimiseOn: () => false,
    minimiseWas: false,
    qaFullBar: false,
    barSmall: false,
    endDuring() {},
    duringTicker: null,
    setInterval: () => ({ unref() {} }),
    duringStep() {},
    DURING_TICK_MS: 1000,
    stopAgentRuns() {},
    confirmingQuit: () => false,
    quitAskEnds() {},
    widget: null,
    tipCallTimes() {},
    capturingKeys: false,
    quitting: false,
    registerHotkeys() {},
    connectCard: null,
    setupShowing: () => false,
    setup: {},
    flash() {},
    BOTH_MUTED: '',
    guideSignIn() {},
    openingTimer: null,
    setImmediate: () => {},
    hideWhenIdle() {},
    tipSoon() {},
    whatsNewSoon() {},
    educationInterrupt() {},
    lastSavedCardUntil: 0,
    lastClosing: false,
    waitingStart: null,
    waitingCall: null,
    lastSignedIn: true,
    analytics: { identify() {} },
    lastAccount: null,
  });
  for (const fn of ['cardAction', 'answerReminder', 'recordMeeting', 'onRecorderState']) {
    vm.runInContext(main.match(new RegExp('(async )?function ' + fn + '\\([\\s\\S]*?\\n\\}'))[0], h.context);
  }

  // 1. Calendar card appears and clicking Join opens the meeting link from pill.event.
  const eJoin = make('e-join', 'Customer Call', 60e3, 1860e3, 'https://meet.google.com/abc-defg-hij');
  h.context.saveMeetings([eJoin], 'claude');
  h.context.checkReminders();
  const joinCard = calendarCardFor('e-join');
  assert.equal(joinCard?.action?.id, 'join');
  assert.equal(joinCard.action.label, 'Join and record');
  assert.equal(h.context.questions.get('reminder')?.event?.link, 'https://meet.google.com/abc-defg-hij');

  h.context.cardAction(joinCard, 'join');
  assert.deepEqual(openedLinks, ['https://meet.google.com/abc-defg-hij']);
  assert.deepEqual(JSON.parse(JSON.stringify(startedRecordings)), [{ eventId: 'e-join', source: 'reminder' }]);
  assert.equal(h.context.questions.get('reminder'), undefined);
  assert.equal(calendarCardFor('e-join'), undefined);

  // 2. Busy <-> idle recorder state updates reword both the open reminder pill and its calendar card via pill.event.
  recState.status = 'recording';
  recState.m = { event: { id: 'earlier-call' }, startedAt: baseNow - 40 * 60_000 };
  h.context.lastStatus = 'recording';
  const eNext = make('e-next', 'Board Sync', 60e3, 1860e3, 'https://zoom.us/j/987654321');
  h.context.saveMeetings([eNext], 'claude');
  h.context.checkReminders();
  assert.equal(h.context.questions.get('reminder')?.actions?.[0]?.id, 'switch');
  assert.equal(calendarCardFor('e-next')?.action?.id, 'switch');
  assert.equal(calendarCardFor('e-next').action.label, 'Stop and record');

  recState.status = 'idle';
  recState.m = null;
  h.context.onRecorderState({ status: 'idle', signed_in: true });
  assert.equal(h.context.questions.get('reminder')?.actions?.[0]?.id, 'record');
  assert.equal(h.context.questions.get('reminder').event?.link, 'https://zoom.us/j/987654321');
  assert.equal(calendarCardFor('e-next')?.action?.id, 'join');
  assert.equal(calendarCardFor('e-next').action.label, 'Join and record');

  recState.status = 'recording';
  recState.m = { event: { id: 'other' }, startedAt: baseNow };
  h.context.onRecorderState({ status: 'recording', signed_in: true });
  assert.equal(h.context.questions.get('reminder')?.actions?.[0]?.id, 'switch');
  assert.equal(calendarCardFor('e-next')?.action?.id, 'switch');
});
