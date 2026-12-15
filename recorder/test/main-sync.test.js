'use strict';

// Main's sync wiring (main.js), run for real in a VM: the sync block, verifyMeetings and runMeetingsJob as written,
// against a fake Claude Code (its answer sent when the test says), fake persisted settings and timers the test fires.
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

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const between = (from, to) => main.slice(main.indexOf(from), main.indexOf(to));
const asVars = (code) => code.replace(/^const /gm, 'var ').replace(/^let /gm, 'var ');
const answer = (fields) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, ...fields });
const calendar = { calendar: true, calendar_account: 'calendar.owner@example.com', events: [] };
const limited = "You've hit your 5-hour limit · resets 3:30pm (Asia/Calcutta)";
const tick = () => new Promise((r) => setImmediate(r));

function harness({ saves = true, configured = false } = {}) {
  let settings = { meetings_job: { on: true, assistant: 'claude', configured, account: configured ? 'acct' : null }, meetings_sync: {} };
  const timers = [];
  const provider = []; // the fake Claude Code runs under way: each waits for the test's answer
  const logs = [];
  const saved = [];
  let verifying = null; // a verification's checks, held until the test lets them finish
  const fake = {
    saves,
    saveFails: false,
    recording: false,
  };
  const context = vm.createContext({
    Date, Math, performance, Set, Promise, AbortController, JSON, Number, String, Boolean, Array, Object,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    meetingsSync: Y,
    getSettings: () => settings,
    trySettings: (patch) => { if (!fake.saves) return false; settings = { ...settings, ...patch }; return true; },
    setSettings: (patch) => { settings = { ...settings, ...patch }; },
    log: (level, message, fields) => logs.push({ level, message, ...fields }),
    settingsChanged() {},
    meetingsAgent: () => 'claude', meetingsConsented: () => true, meetingsReady: () => true,
    meetingsJob: {
      ...J,
      allowed: () => true,
      findProgram: () => '/fake/claude',
      runProgram: (cmd, args, opts, done) => { provider.push(done); return { stdin: { end() {} } }; },
      killTree() {},
    },
    claudeMcpCheck: { calendar: 'ready' },
    saveMeetings: (events) => { if (fake.saveFails) throw new Error('disk full'); saved.push(events.length); },
    fs: { mkdtempSync: () => '/fake/run', writeFileSync() {}, readFileSync: () => '', promises: { rm: async () => {} } },
    os: { tmpdir: () => '/fake' }, path, MEETINGS_FOLDER_PREFIX: 'callmd-meetings-', meetingsJobFolder: null,
    get recorder() { return fake.recording ? { m: {} } : { m: null }; },
    meetingsJobRun: null, meetingsSetup: null, meetingsJobSince: Date.now() - 2 * 3600e3,
    upcomingMeetings: () => [],
    // verifyMeetings' own checks: the sign-in and the connector, held by the test.
    localFile: () => '/fake/claude',
    checkLocal: () => (verifying = verifying || deferred()).promise,
    checkClaudeMcp: () => Promise.resolve(),
    checkChatGPT: () => Promise.resolve(),
    appWindow: null,
    net: { online: true },
  });
  vm.runInContext(asVars(between('let meetingsTimer = null;', '/** Network back:')), context);
  vm.runInContext(asVars(between('let meetingsVerifying = null;', 'async function checkMeetingsSetup')), context);
  vm.runInContext('var meetingsJobStop = null;\n' + main.match(/function runMeetingsJob\([\s\S]*?\n\}/)[0], context);
  context.meetingsAccount = () => 'acct';
  const live = () => timers.filter((t) => !t.cleared);
  return {
    context, timers, provider, logs, saved, fake, live,
    get settings() { return settings; },
    set(s) { settings = s; },
    sync: () => Y.full(settings.meetings_sync),
    // The fake Claude Code answers its oldest run under way.
    async reply(stdout, error = null) {
      provider.shift()(error, stdout, '');
      await tick();
      await tick();
    },
    async verified() {
      verifying.resolve();
      verifying = null;
      for (let i = 0; i < 4; i++) await tick();
    },
  };
}
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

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
  assert.deepEqual(h.saved, [0]);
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
  h.context.startMeetingsRun('claude', 'cadence');
  assert.equal(h.context.meetingsVerifying, 'claude');
  const i = h.context.meetingsInputs();
  assert.equal(i.running, true, 'verifying counts as running');
  assert.equal(Y.manual(i, Date.now()), 'cooldown', 'Check now waits for it');
  h.set({ ...h.settings, meetings_sync: Y.full({ ...h.sync(), lastAttempt: 0, lastTry: 0 }) });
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
  assert.ok(h.sync().backoffUntil > Date.now());
  assert.doesNotMatch(JSON.stringify(h.logs), /disk full/);
});

test('a Check now queued at its cap goes through the cap when the recording ends, and reads nothing', async () => {
  const h = harness();
  const now = Date.now();
  h.set({ ...h.settings, meetings_sync: Y.full({ manual: Array.from({ length: 10 }, (_, k) => now - (k + 2) * 60_000), lastManual: now - 2 * 60_000 }) });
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

test("a usage limit outlives a sign-in, a setup and turning it off and on, and holds only that agent", async () => {
  const h = harness();
  h.context.startMeetingsRun('claude', 'cadence');
  await h.reply(answer({ is_error: true, result: limited }), new Error('limit'));
  const paused = h.sync();
  assert.ok(paused.pausedUntil > Date.now());
  assert.equal(paused.pausedVia, 'claude');
  h.context.liftMeetingsHolds();
  assert.equal(h.sync().pausedUntil, paused.pausedUntil, 'lifting stops leaves the limit');
  assert.equal(h.context.reserveMeetingsRead('manual', 'claude').why, 'paused');
  assert.equal(h.context.reserveMeetingsRead('manual', 'codex').ok, true, "Codex isn't held by Claude's limit");
  // Every place that lifts stops goes through unblock, which keeps the limit.
  assert.match(main, /signedOutByRun\[agent\] = false;\s*liftMeetingsHolds\(\);/);
  assert.match(main, /meetingsSetup = null;\s*liftMeetingsHolds\(\);/);
  assert.match(main, /writeSync\(meetingsSync\.unblock\(meetingsSyncState\(\)\)\); \/\/ turning it on/);
});

test('the person themselves, by their calendar account too: left out of the call, the reminder card and the public page', () => {
  const SP = require('../lib/speakers');
  const context = vm.createContext({
    SP,
    auth: { status: () => ({ email: 'vdb.person@example.com', name: 'VDB Person' }) },
    getSettings: () => ({ meetings_job_status: { lastSuccess: { calendar_account: 'calendar.owner@example.org' } } }),
  });
  vm.runInContext(main.match(/function selfNames\([\s\S]*?\n\}/)[0], context);
  const self = context.selfNames();
  const { inviteeNames } = require('../lib/invitees');
  const list = ['Calendar Owner', 'Vdb Person', 'Alex Kim', 'calendar.owner@example.org'];
  assert.deepEqual(inviteeNames(list, self), ['Alex Kim'], 'the capture and the reminder card');
  const R = require('../lib/review');
  const page = require('../lib/review-page/index.js');
  const real = page.renderSharedHtml;
  let seen = null;
  page.renderSharedHtml = (m) => { seen = m; return ''; };
  try {
    R.renderSharedHtml({ title: 'x', attendees: list, pending: {}, generatedAt: Date.now() }, { streamUrl: null, self });
  } finally {
    page.renderSharedHtml = real;
  }
  assert.deepEqual(seen.attendees, ['Alex Kim'], 'the published page');
  // One resolver feeds all of them.
  assert.match(main, /upcomingEvents: \(\) => upcomingMeetings\(\),\s*selfNames: \(\) => selfNames\(\),/);
  const rec = fs.readFileSync(path.join(__dirname, '..', 'lib', 'recorder.js'), 'utf8');
  assert.match(rec, /self: \(\) => \(deps\.selfNames \? deps\.selfNames\(\) : \[\]\)/);
});

test("no calendar now: the list kept is stale, so nothing automatic uses it (cards, naming); the Calls window still shows it", () => {
  const doc = { source: 'claude', events: [{ id: 'e1', title: 'x', start: new Date(Date.now() + 3600e3).toISOString(), end: new Date(Date.now() + 7200e3).toISOString(), attendees: [] }] };
  const context = vm.createContext({ store: { readJson: () => doc }, L: { upcoming: 'upcoming.json' }, S: require('../lib/schedule'), meetingsAgent: () => 'claude', getSettings: () => ({}) });
  vm.runInContext(main.match(/function upcomingMeetings\([\s\S]*?\n\}/)[0], context);
  const on = { meetings_job: { on: true, assistant: 'claude' } };
  assert.equal(context.upcomingMeetings({ ...on, meetings_job_status: { ok: true, calendar: true, via: 'claude' } }).length, 1);
  const none = { ...on, meetings_job_status: { ok: true, calendar: false, via: 'claude' } };
  assert.equal(context.upcomingMeetings(none).length, 0, 'reminder cards and call naming get nothing');
  assert.equal(context.upcomingMeetings(none, { keepStale: true }).length, 1, 'the Calls window shows it, as stale');
  assert.match(main, /const events = upcomingMeetings\(settings\);/, 'reminder cards use the shared rule');
  assert.match(main, /upcomingEvents: \(\) => upcomingMeetings\(\),/, 'the recorder, which names calls, too');
  assert.match(main, /events: signal\.kind === 'detected' \? upcomingMeetings\(\) : \[\]/, 'and a detected call');
});
