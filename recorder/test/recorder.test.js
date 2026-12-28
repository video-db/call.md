'use strict';

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Recorder, labelFrom, passingStartError } = require('../lib/recorder');
const store = require('../lib/store');
const Gate = require('../lib/meeting-guard');
const { CallWrites } = require('../lib/call-writes');
const { InvalidRequestError } = require('videodb');
const { BILLING_URL } = require('../lib/credits');
const { CAPTURE_UP_NOTICE } = require('../lib/mix');
const P = require('../lib/paths');
const S = require('../lib/schedule');
const { meetingStep } = require('../lib/callcard');
const { harness: meetingHandler } = require('./meeting-handler.cjs');
const { loadSettings, patchSettings } = require('../lib/settings');
const { parseIndex, updateIndex } = require('../lib/export-md');
const { beganEarlier, restedLong, recorderDied, atLaunch, onlyHeld, holdLog, fakeSdk, FakeCaptureClient, authError, httpError, mockClock, tick, until, useMeetingsDir, DRIVES, onDrive } = require('./helpers');

/** Short waits, so the tests run in seconds; the real ones are in recorder.js TIMING. */
const FAST = {
  transcriptSettleMs: 5,
  storedTriesMs: [1, 5, 5, 5],
  finalLinesMs: 150,
  finalMinMs: 20,
  socketCloseMs: 100,
  wsConnectMs: 200,
  requestMs: 150,
  captureStartMs: 200,
  reconnectMs: [10, 20, 40],
  reconnectEveryMs: 50,
  downNoticeMs: 60,
  silentSocketMs: 200,
  pingEveryMs: 20,
  pingDeadMs: 80,
  captureRestartMs: 10,
  captureCommandMs: 150,
  captureStopWaitMs: 50,
  captureStopCapMs: 300,
  sessionCheckMs: 30,
  oneSidedMs: 1000,
  recoveredFlashMs: 10,
  streamSettleMs: 40,
  streamPollMs: 10,
  streamWaitMs: 200,
  lateStreamPollMs: 10,
  lateStreamWaitMs: 400,
  exportFastMs: 10,
  exportSlowMs: 20,
  exportGiveUpMs: 60 * 60 * 1000,
  indexReadMs: [10, 20],
  eventStopMs: [10, 20],
};

/** A recorder on a throwaway data folder; its meetings folder is <data>/Call.md (a second setup on the same data folder shares it). */
function setup({ sdkOverrides, auth: account, signedIn = true, platform = 'darwin', arch = 'arm64', fetchImpl, timing, signIn, dataDir: reuse, meetingWatch = false, callWrites } = {}) {
  const dataDir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rec-'));
  const meetingsDir = useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json');
  const { sdk, state, conn } = fakeSdk(sdkOverrides);
  const ui = { states: [], pills: [], flashes: [], captions: [], nice: [] };
  const notes = [];
  const opened = [];
  const reviews = [];
  const reviewOptions = [];
  const logs = [];
  const fetches = [];
  let credential = signedIn ? 'key-123' : null;
  const auth = account || {
    pageOwner: key => credential && (!key || key === credential) ? 'owner-a' : null,
    credential: async () => credential,
    status: () => ({ signedIn: Boolean(credential), email: credential ? 'alex@example.com' : null }),
    billingUrl: () => null,
    signIn:
      signIn ||
      (async () => {
        credential = 'key-after-signin';
        return { email: 'alex@example.com' };
      }),
    setCredential: (c) => {
      credential = c;
    },
  };
  FakeCaptureClient.reset();
  const rec = new Recorder({
    dataDir,
    callWrites,
    sdk,
    CaptureClient: FakeCaptureClient,
    auth,
    getSettings: () => loadSettings(settingsFile),
    patchSettings: (p) => patchSettings(settingsFile, p),
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) }),
    ui: { state: (s) => ui.states.push(s), pill: (p) => ui.pills.push(p), flash: (t) => ui.flashes.push(t), caption: (c) => ui.captions.push(c), tipNice: (id) => ui.nice.push(id) },
    notify: (n) => notes.push(n),
    openExternal: (u) => opened.push(u),
    openReview: (f, o) => {
      reviews.push(f);
      reviewOptions.push(o);
    },
    fetch: async (url, init) => {
      fetches.push({ url, body: init && init.body ? JSON.parse(init.body) : null });
      if (fetchImpl) return fetchImpl(url, init);
      if (url.includes('/artifact')) return { ok: true, json: async () => ({ id: 'example' }) };
      // Call.md's own transcript request goes to the fake stream, as the SDK call does.
      const tr = /\/rtstream\/([^/]+)\/transcription$/.exec(String(url));
      const body = init && init.body ? JSON.parse(init.body) : {};
      if (tr && body.action === 'start') {
        try {
          await state.startTranscriptOn(decodeURIComponent(tr[1]), body);
          return { ok: true, status: 200, json: async () => ({ success: true, data: { status: 'running' } }) };
        } catch (error) {
          const status = (error.response && error.response.status) || (/^Authentication/i.test(error.message) ? 401 : 400);
          const data = (error.response && error.response.data) || { success: false, message: error.message };
          return { ok: false, status, json: async () => data };
        }
      }
      return { ok: true, json: async () => ({}) };
    },
    platform,
    macMajor: 14,
    arch,
    timing: { ...FAST, pageDebounceMs: 15, ...(timing || {}) },
    meetingWatch,
    meetingWatchTiming: { settleMs: 0, retryMs: [50, 100] },
  });
  assert.equal(rec.paths.meetings, meetingsDir, 'tests never write to the real ~/Call.md');
  clearInterval(rec.ticker); // tests drive the checks themselves, at the times they choose (rec.tick(now))
  atLaunch(rec);
  return { rec, dataDir, meetingsDir, state, conn, ui, notes, opened, reviews, reviewOptions, logs, fetches, settingsFile, auth };
}

const flashed = (ctx, re) => ctx.ui.flashes.filter((f) => f && re.test(f.text || ''));
const eventsOf = (m) => store.readJsonLines(path.join(m.dir, 'events.jsonl'));
const lastPill = (ctx) => ctx.ui.pills[ctx.ui.pills.length - 1];
const openSockets = (state) => state.sockets.filter((s) => !s.closed);

async function started(ctx, opts = {}) {
  const r = ctx.rec.start(opts);
  assert.equal(r.ok, true);
  await ctx.rec.startPromise;
  await tick(30);
  return ctx.rec.m;
}

function say(m, src, text, atSec = 1, forSec = 4) {
  const start = m.startedAt + atSec * 1000;
  m.sockets[src].push({ channel: 'transcript', data: { text, is_final: true, start, end: start + forSec * 1000 } });
}

test('a recording writes the transcript, then the Call.md files when it stops', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Design review' });
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(ctx.state.sessionConfig.metadata.title, 'Design review');
  // The recorder's token is for the session's own end user: VideoDB refuses a recording into a file otherwise (403).
  assert.equal(ctx.state.sessionConfig.endUserId, 'call-md');
  assert.ok(ctx.state.tokenUsers.length > 0 && ctx.state.tokenUsers.every((u) => u === 'call-md'), JSON.stringify(ctx.state.tokenUsers));
  const capture = FakeCaptureClient.instances[0];
  const startCall = capture.calls.find((c) => c[0] === 'start');
  assert.deepEqual(startCall[1].channels.map((c) => [c.channelId, c.type]), [['mic:default', 'audio'], ['system_audio:default', 'audio']]);
  assert.deepEqual(ctx.state.transcripts.map((t) => t.id).sort(), ['rts-mic', 'rts-sys']);

  say(m, 'me', 'Thanks for joining. Shall we start?', 1, 4);
  say(m, 'them', 'Yes. What does pricing look like?', 6, 3);
  m.sockets.me.push({ channel: 'transcript', data: { text: 'partial', is_final: false } });
  await tick(30);

  const events = store.readJsonLines(path.join(m.dir, 'events.jsonl'));
  assert.deepEqual(events.filter((e) => e.t === 'transcript').map((e) => e.src), ['me', 'them']);
  assert.ok(fs.existsSync(path.join(m.dir, 'transcript.md')));
  const current = store.readJson(path.join(ctx.dataDir, 'current.json'));
  assert.equal(current.meeting_id, m.id);
  assert.equal(current.source, 'cli');
  assert.deepEqual(ctx.ui.captions, [
    { src: 'me', text: 'Thanks for joining. Shall we start?', final: true, said: m.startedAt + 1000 },
    { src: 'them', text: 'Yes. What does pricing look like?', final: true, labelled: true, said: m.startedAt + 6000 },
    { src: 'me', text: 'partial', final: false },
  ]);

  const stopped = await ctx.rec.stop();
  assert.equal(stopped.ok, true);
  assert.equal(ctx.rec.status, 'idle');
  assert.ok(capture.calls.some((c) => c[0] === 'stop'));
  const transcript = fs.readFileSync(path.join(m.dir, 'transcript.md'), 'utf8');
  assert.match(transcript, /You:\*\* Thanks for joining\. Shall we start\?/);
  assert.match(transcript, /Them:\*\* Yes\. What does pricing look like\?/);
  assert.ok(fs.readFileSync(path.join(m.dir, 'summary.md'), 'utf8').includes('Not written yet'));
  assert.match(fs.readFileSync(path.join(m.dir, 'metrics.md'), 'utf8'), /## Talk Ratio/);
  assert.equal(path.dirname(m.dir), ctx.meetingsDir, 'the meeting is in the meetings folder, not the data folder');
  assert.match(fs.readFileSync(path.join(ctx.meetingsDir, 'index.md'), 'utf8'), /\[Design review\]\(\d{4}-\d{2}-\d{2}-\d{4}-design-review\)/);
  assert.equal(fs.existsSync(path.join(ctx.dataDir, 'index.md')), false);
  assert.deepEqual(store.readJson(path.join(ctx.dataDir, 'current.json')), {});
  const info = store.readJson(path.join(m.dir, 'info.json'));
  assert.equal(info.export.status, 'pending');

  ctx.state.exported = true;
  const exp = await ctx.rec.checkExport(m.id);
  assert.equal(exp.status, 'ready');
  assert.match(fs.readFileSync(path.join(m.dir, 'summary.md'), 'utf8'), /\*\*Recording:\*\* \[Watch the recording\]\(https:\/\/console\.videodb\.io/);
  assert.ok(store.readJsonLines(path.join(m.dir, 'events.jsonl')).some((e) => e.t === 'exported'));

  const share = await ctx.rec.share({});
  assert.equal(share.ok, true);
  assert.match(share.recording.player_url, /videodb/);
  assert.match(share.access, /Anyone with the link/);

  const clip = await ctx.rec.clip({ start: '00:01', end: '00:05', title: 'Pricing' });
  assert.equal(clip.ok, true);
  assert.deepEqual(ctx.state.timeline, [[1, 5]]);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).clips.length, 1);
  await ctx.rec.shutdown();
});

test('pause and resume reach the capture client and the events', async () => {
  const ctx = setup();
  const m = await started(ctx);
  assert.equal((await ctx.rec.pause()).status, 'paused');
  assert.equal(ctx.rec.status, 'paused');
  assert.equal((await ctx.rec.resume()).status, 'recording');
  const calls = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
  assert.ok(calls.includes('pause') && calls.includes('resume'));
  const kinds = store.readJsonLines(path.join(m.dir, 'events.jsonl')).map((e) => e.t);
  assert.ok(kinds.includes('paused') && kinds.includes('resumed'));
  await ctx.rec.shutdown();
});

test('no credits: nothing starts and the Add credits link is shown', async () => {
  const ctx = setup({ sdkOverrides: { usage: { credit_balance: 0 } } });
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.m, null);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(ctx.rec.account.status, 'insufficient_credit');
  assert.equal(FakeCaptureClient.instances.length, 0);
  const note = ctx.notes.find((n) => /^Out of VideoDB credits\./.test(n.body));
  assert.ok(note);
  assert.equal(note.title, 'Call.md');
  note.onClick();
  assert.deepEqual(ctx.opened, [BILLING_URL]);
  const state = store.readJson(path.join(ctx.dataDir, 'state.json'));
  assert.equal(state.account.action_required, 'add_credits');
  await ctx.rec.shutdown();
});

/** VideoDB's answer to a free account whose recordings are used up, as the SDK gives it. */
const recordingsUsed = (limit = 4) => new InvalidRequestError({ status: 429, statusText: 'TOO MANY REQUESTS', data: {
  success: false, error_code: 'usage_limit_reached', min_topup: 5,
  message: `Your free plan includes ${limit} recordings, and they are used up. Add credits (from $5) to keep going: https://console.example/billing`,
  data: { action: 'capture_session', window: 'total', limit, resets_at: null, billing_url: 'https://console.example/billing' },
} });

test('a free account with its recordings used up: the reason is the plan, never the credit', async () => {
  const sent = [];
  const ctx = setup({ sdkOverrides: { createError: recordingsUsed() } });
  ctx.rec.d.track = (...e) => sent.push(e);
  ctx.rec.start({});
  await ctx.rec.startPromise;
  const { status, plan, action_required, console_url } = ctx.rec.account;
  assert.deepEqual({ status, plan, action_required, console_url }, { status: 'free_limit_reached', plan: { action: 'capture_session', limit: 4 }, action_required: 'upgrade', console_url: BILLING_URL });
  assert.deepEqual(ctx.notes.map((n) => n.body), ['Free accounts include 4 recordings. Upgrade to record more.']);
  assert.doesNotMatch(JSON.stringify(ctx.rec.account.message), /out of|credit/i);
  assert.deepEqual(sent.filter(([e]) => /upgrade|start_failed/.test(e)), [['callmd_recording_start_failed', { error_code: 'free_limit' }], ['callmd_upgrade_prompt_shown', { place: 'recordings' }]]);
  let clicks = 0;
  ctx.rec.d.upgradeClicked = () => { clicks++; };
  ctx.notes[0].onClick();
  assert.deepEqual([clicks, ctx.opened], [1, [BILLING_URL]]);

  // Pressed again: still on the free plan opens billing, though there is credit; upgraded, or a plan that can't be read, records.
  const plan2 = async () => ctx.rec.recheckCredits();
  const answers = [
    [{ limited: true, actions: { captureSession: { total: { limit: 4, remaining: 0 } } } }, false],
    [{ limited: false, actions: {} }, true],
  ];
  const real = ctx.rec.client.bind(ctx.rec);
  let answer = null;
  ctx.rec.client = async () => {
    const vdb = await real();
    vdb.conn.vhttp = { get: async (parts) => { assert.deepEqual(parts, ['billing', 'usage_limits']); if (!answer) throw new Error('offline'); return { data: answer }; } };
    return vdb;
  };
  for (const [data, ok] of answers) {
    answer = data;
    const r = await plan2();
    assert.equal(r.ok, ok);
    assert.equal(Boolean(ctx.rec.account), !ok);
    if (ok) ctx.rec.account = { status: 'free_limit_reached', plan: { action: 'capture_session', limit: 4 } };
  }
  answer = null;
  assert.equal((await plan2()).ok, true, 'the start asks VideoDB itself');
  await ctx.rec.shutdown();
});

test('a 402 from VideoDB while starting is treated as out of credit', async () => {
  const ctx = setup({ sdkOverrides: { createError: Object.assign(new Error('Request failed'), { response: { status: 402, data: { message: 'Insufficient credit' } } }) } });
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.account.status, 'insufficient_credit');
  await ctx.rec.shutdown();
});

test('sign-in happens first when needed, then recording starts', async () => {
  const ctx = setup({ signedIn: false });
  ctx.rec.start({ title: 'Interview' });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'recording');
  assert.ok(ctx.ui.states.some((s) => s.status === 'signin'));
  await ctx.rec.shutdown();
});

test('a capture failure is reported plainly and leaves nothing half-started', async () => {
  const ctx = setup();
  FakeCaptureClient.failWith = new Error('The capture program could not set up its devices');
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.m, null);
  assert.match(ctx.rec.lastError, /could not set up its devices/);
  assert.equal(P.listMeetingIds(ctx.dataDir).length, 0);
  await ctx.rec.shutdown();
});

test('a start that fails after its meeting folder was made removes that folder, and never the meetings folder above it', async () => {
  const ctx = setup();
  // current.json cannot be written (a folder took its name), so the start fails inside goLive, after the folder was made.
  fs.mkdirSync(path.join(ctx.dataDir, 'current.json'));
  ctx.rec.start({ title: 'Doomed' });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.m, null);
  assert.ok(ctx.rec.lastError, 'the failure is reported');
  assert.equal(P.listMeetingIds(ctx.dataDir).length, 0, 'the half-made meeting folder is gone');
  assert.ok(fs.existsSync(ctx.meetingsDir), 'the meetings folder stays, though nothing else is in it');
  assert.deepEqual(fs.readdirSync(ctx.meetingsDir), []);
  await ctx.rec.shutdown();
});

test('a start that fails keeps the folder when another call is in it', async (t) => {
  const ctx = setup();
  const write = store.writeJson;
  let there;
  t.mock.method(store, 'writeJson', (file, ...args) => {
    if (file !== ctx.rec.paths.current || there) return write(file, ...args);
    there = path.join(ctx.meetingsDir, P.listMeetingIds(ctx.dataDir)[0]);
    write(path.join(there, 'info.json'), { ...store.readJson(path.join(there, 'info.json')), title: 'Another call', capture_session_id: 'another', status: 'complete' });
    fs.writeFileSync(path.join(there, 'summary.md'), 'Finished.');
    throw new Error('no room');
  });
  ctx.rec.start({ title: 'Doomed' });
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.m, null);
  assert.equal(fs.readFileSync(path.join(there, 'summary.md'), 'utf8'), 'Finished.');
  assert.equal(ctx.logs.filter((l) => l.msg === 'an unfinished meeting folder was kept').length, 1);
  await ctx.rec.shutdown();
});

test('unsupported platforms say so before doing anything', () => {
  const ctx = setup({ platform: 'linux', arch: 'arm64' });
  const r = ctx.rec.start({});
  assert.equal(r.ok, false);
  assert.equal(r.status, 'unsupported');
});

test('a recording start queues "Let people know you\'re recording" with Copy, once and first; with the Settings switch off it does not', async () => {
  const ctx = setup();
  const seen = [];
  const flash = ctx.rec.d.ui.flash;
  ctx.rec.d.ui.flash = (f) => {
    seen.push({ status: ctx.rec.status, f });
    flash(f);
  };
  await started(ctx, { title: 'Design review' });
  const notices = seen.filter((x) => x.f && x.f.kind === 'notice');
  assert.equal(notices.length, 1);
  assert.equal(seen[0].f.kind, 'notice', 'the first message of the recording, so coach tips come after it');
  assert.equal(notices[0].status, 'recording', 'once the recording runs, not while it starts');
  assert.equal(notices[0].f.text, "Let people know you're recording");
  assert.equal(notices[0].f.ms, 30_000);
  assert.deepEqual(
    notices[0].f.actions.map((a) => [a.id, a.label]),
    [['copy-notice', 'Copy']]
  );
  // Pausing and resuming is the same recording: no second card.
  await ctx.rec.pause();
  await ctx.rec.resume();
  assert.equal(seen.filter((x) => x.f && x.f.kind === 'notice').length, 1);
  await ctx.rec.stop();

  // Every recording: the next one queues it again.
  await started(ctx, { title: 'Second call' });
  assert.equal(seen.filter((x) => x.f?.text === notices[0].f.text).length, 2);
  await ctx.rec.stop();

  // "Recording notice" off in Settings: no card.
  patchSettings(ctx.settingsFile, { recording_notice: false });
  await started(ctx, { title: 'Third call' });
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(seen.filter((x) => x.f?.text === notices[0].f.text).length, 2);
  await ctx.rec.stop();
  await ctx.rec.shutdown();
});

test('live agents create a VideoDB event and alerts on both sides, and alerts reach the widget', async () => {
  const ctx = setup();
  const m = await started(ctx);
  const r = await ctx.rec.watch({ prompt: 'Flag every competitor mention' });
  assert.equal(r.ok, true);
  assert.equal(r.watcher.label, 'competitor mention');
  assert.deepEqual(ctx.state.events, [{ prompt: 'Flag every competitor mention', label: 'competitor mention' }]);
  assert.equal(ctx.state.alerts.length, 2);
  assert.ok(ctx.state.alerts.every((a) => a.callbackUrl === '' && a.wsId));
  m.sockets.them.push({ channel: 'alert', event_id: 'ev-1', data: { text: 'We are also looking at Gong.' } });
  await tick(30);
  const alert = store.readJsonLines(path.join(m.dir, 'events.jsonl')).find((e) => e.t === 'alert');
  assert.equal(alert.label, 'competitor mention');
  assert.equal(alert.src, 'them');
  assert.deepEqual(
    ctx.ui.flashes.filter((f) => f.kind !== 'notice'),
    [{ kind: 'alert', tag: 'competitor mention', text: 'We are also looking at Gong.' }]
  );
  assert.equal((await ctx.rec.unwatch({ id: 'w1' })).ok, true);
  await ctx.rec.shutdown();
});

test('labels come from the plain-words request', () => {
  assert.equal(labelFrom('tell me when someone asks about the timeline'), 'someone asks about the timeline');
  assert.equal(labelFrom('Flag every competitor mention'), 'competitor mention');
});

test('an interrupted meeting is finished from its events on the next launch', async () => {
  const ctx = setup();
  const id = '2026-10-30-1030-standup';
  const dir = P.meetingDir(ctx.dataDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.parse('2026-10-30T05:00:00Z');
  store.writeJson(path.join(dir, 'info.json'), { meeting_id: id, title: 'Standup', page_owner: 'owner-a', media_owner: 'owner-a', status: 'recording', started_at: new Date(t0).toISOString(), capture_session_id: 'cap-9', collection_id: 'c-1' });
  store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'started', ts: t0, started_at: new Date(t0).toISOString() });
  store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: t0 + 60_000, src: 'me', text: 'Morning all', start: t0 + 58_000, end: t0 + 59_000 });
  restedLong(dir);
  ctx.rec.resumeExportPolls();
  const info = store.readJson(path.join(dir, 'info.json'));
  assert.equal(info.status, 'processing');
  assert.equal(info.duration_sec, 60);
  assert.ok(fs.existsSync(path.join(dir, 'summary.md')));
  assert.match(fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8'), /Morning all/);
  await ctx.rec.shutdown();
});

test('sessions waiting for the next meeting are bound to it', async () => {
  const ctx = setup();
  store.writeJson(path.join(ctx.dataDir, 'follow.json'), { entries: [{ dir: '/work/repo', mode: 'meeting', meeting_id: null, at: Date.now() }, { dir: '/old', mode: 'meeting', meeting_id: null, at: Date.now() - 3_600_000 }] });
  const m = await started(ctx);
  const entries = store.readJson(path.join(ctx.dataDir, 'follow.json')).entries;
  assert.deepEqual(entries.map((e) => [e.dir, e.meeting_id]), [['/work/repo', m.id]]);
  await ctx.rec.shutdown();
});

test('nothing transcribed early in a recording: one hint, the same on every system with both permissions; a missing one is named instead', async () => {
  const hints = (ctx) => ctx.ui.flashes.filter((f) => f && f.kind === 'hint' && /^Nothing heard yet/.test(f.text || ''));
  const check = 'Nothing heard yet. Check the microphone, and that the call plays on this computer.';
  // Both allowed (the capture program said so): the same hint as on Windows and Linux, once.
  const ctx = setup();
  const m = await started(ctx);
  assert.deepEqual(m.capture.permissions, { microphone: 'granted', 'screen-capture': 'granted' });
  m.clock.elapsedMs = () => 60_000;
  await ctx.rec.tick();
  assert.equal(hints(ctx).length, 0, 'not before 75 s');
  m.clock.elapsedMs = () => 80_000;
  await ctx.rec.tick();
  await ctx.rec.tick();
  assert.deepEqual(hints(ctx).map((f) => f.text), [check]);
  await ctx.rec.shutdown();
  // The microphone not allowed: that one is named, and only once.
  const off = setup();
  const n = await started(off);
  n.capture.permissions = { microphone: 'denied', 'screen-capture': 'granted' };
  n.clock.elapsedMs = () => 80_000;
  await off.rec.tick();
  await off.rec.tick();
  assert.deepEqual(hints(off).map((f) => f.text), ['Nothing heard yet. Allow Call.md under Microphone in Privacy & Security.']);
  await off.rec.shutdown();
  // Windows and Linux: the same words.
  for (const [platform, arch] of [['win32', 'x64'], ['linux', 'x64']]) {
    const other = setup({ platform, arch });
    const o = await started(other);
    o.clock.elapsedMs = () => 80_000;
    await other.rec.tick();
    assert.deepEqual(hints(other).map((f) => f.text), [check], platform);
    await other.rec.shutdown();
  }
  // Words already transcribed: nothing to say.
  const spoke = setup();
  const q = await started(spoke);
  say(q, 'me', 'Hello there.', 1, 2);
  await tick(20);
  q.clock.elapsedMs = () => 80_000;
  await spoke.rec.tick();
  assert.equal(hints(spoke).length, 0);
  await spoke.rec.shutdown();
});

test('each side mutes on its own, and resuming after a pause keeps a muted side muted', async () => {
  const ctx = setup();
  const m = await started(ctx);
  const capture = FakeCaptureClient.instances[0];
  const last = (kind) => capture.calls.filter((c) => c[0] === kind).pop();
  assert.deepEqual((await ctx.rec.setMuted('me', true)).muted, { me: true, them: false });
  assert.deepEqual(last('pause'), ['pause', ['mic']]);
  assert.deepEqual(ctx.rec.snapshot().meeting.muted, { me: true, them: false });
  await ctx.rec.pause();
  assert.deepEqual(last('pause'), ['pause', ['system_audio']], 'the muted microphone is already off');
  assert.deepEqual(capture.capturing(), { mic: false, system_audio: false });
  await ctx.rec.resume();
  assert.deepEqual(last('resume'), ['resume', ['system_audio']], 'the muted microphone stays muted');
  await ctx.rec.toggleMute('me');
  assert.deepEqual(last('resume'), ['resume', ['mic']]);
  await ctx.rec.setMuted('them', true);
  assert.deepEqual(last('pause'), ['pause', ['system_audio']]);
  const events = store.readJsonLines(path.join(m.dir, 'events.jsonl')).filter((e) => e.t === 'muted');
  assert.deepEqual(events.map((e) => [e.src, e.muted]), [['me', true], ['me', false], ['them', true]]);
  assert.equal((await ctx.rec.setMuted('nobody', true)).ok, false);
  await ctx.rec.shutdown();
});

test('with neither permission the start stops with one line and Allow', async () => {
  const ctx = setup();
  FakeCaptureClient.permissions = { microphone: 'denied', 'screen-capture': 'denied' };
  ctx.rec.start({});
  await ctx.rec.startPromise;
  await tick(30);
  assert.equal(ctx.rec.m, null);
  assert.equal(ctx.rec.status, 'idle');
  const pill = ctx.ui.pills.filter(Boolean).pop();
  assert.equal(pill.kind, 'permission');
  assert.equal(pill.permission, 'both');
  assert.equal(pill.text, 'Call.md needs microphone or screen permission to record.');
  assert.deepEqual(pill.actions.map((a) => [a.id, a.label]), [['settings', 'Allow']], 'one button; the corner × skips');
  assert.equal(ctx.notes.pop().body, pill.text, 'the notification says the same');
  assert.ok(!FakeCaptureClient.instances.some((c) => c.calls.some((x) => x[0] === 'start')), 'capture never started');
  assert.equal(P.listMeetingIds(ctx.dataDir).length, 0);
  await ctx.rec.shutdown();
});

test('without Screen & System Audio Recording (capture 0.3.8) a call records your microphone alone, says so with Allow, and that side stays off', async () => {
  const ctx = setup();
  FakeCaptureClient.permissions = { 'screen-capture': 'denied' };
  const m = await started(ctx);
  const capture = FakeCaptureClient.instances.find((c) => c.calls.some((x) => x[0] === 'start'));
  const begun = capture.calls.find((c) => c[0] === 'start')[1];
  assert.deepEqual(begun.channels.map((c) => c.type), ['audio'], 'the microphone alone: no computer audio, no screen');
  assert.ok(begun.channels[0].channelId.startsWith('mic'));
  assert.deepEqual(m.absent, { me: false, them: true });
  assert.deepEqual(ctx.rec.snapshot().meeting.muted, { me: false, them: true }, 'their side shows as off');
  const pill = ctx.ui.pills.filter(Boolean).pop();
  assert.equal(pill.kind, 'side');
  assert.equal(pill.text, 'Only your side is recording.');
  assert.deepEqual(pill.actions.map((a) => [a.id, a.label]), [['settings', 'Allow']]);
  const before = capture.calls.length;
  const on = await ctx.rec.setMuted('them', false);
  assert.equal(on.ok, false);
  assert.equal(capture.calls.length, before, 'nothing sent to the capture');
  await ctx.rec.pause();
  assert.deepEqual(capture.calls.filter((c) => c[0] === 'pause').pop(), ['pause', ['mic']]);
  await ctx.rec.resume();
  assert.deepEqual(capture.calls.filter((c) => c[0] === 'resume').pop(), ['resume', ['mic']]);
  await ctx.rec.shutdown();
});

test('a refused screen permission counts even when an SDK answers "granted": the capture program\'s own report decides', async () => {
  const ctx = setup();
  FakeCaptureClient.permissions = { 'screen-capture': 'denied' };
  FakeCaptureClient.sdkSaysGranted = true; // SDK 0.4.3 before its fix
  const m = await started(ctx);
  const capture = FakeCaptureClient.instances.find((c) => c.calls.some((x) => x[0] === 'start'));
  assert.deepEqual(capture.calls.find((c) => c[0] === 'start')[1].channels.map((c) => c.type), ['audio'], 'the microphone alone');
  assert.equal(m.capture.permissions['screen-capture'], 'denied');
  await ctx.rec.shutdown();
});

test('without the microphone a call records their side and the screen, and says so', async () => {
  const ctx = setup();
  FakeCaptureClient.permissions = { microphone: 'denied' };
  const m = await started(ctx);
  const capture = FakeCaptureClient.instances.find((c) => c.calls.some((x) => x[0] === 'start'));
  const begun = capture.calls.find((c) => c[0] === 'start')[1];
  assert.ok(!begun.channels.some((c) => c.channelId.startsWith('mic')), 'no microphone channel');
  assert.ok(begun.channels.some((c) => c.channelId.startsWith('system_audio')), 'the computer audio records');
  assert.deepEqual(m.absent, { me: true, them: false });
  const pill = ctx.ui.pills.filter(Boolean).pop();
  assert.equal(pill.kind, 'side');
  assert.equal(pill.permission, 'microphone');
  assert.equal(pill.text, 'Only their side is recording.');
  await ctx.rec.shutdown();
});

// ------------------------------------------------------- review and AI coach

const AI_REVIEW = {
  headline: 'Good discovery, but the pricing question went unanswered.',
  summary: 'You asked sharp questions early. Their pricing question at 00:06 never got a straight answer.',
  strengths: [{ point: 'You opened with a question about their goals.', at: '00:01' }],
  improvements: [{ point: 'Their pricing question got no answer.', at: '00:06', try: 'Give the number, then ask what they compare it with.' }],
  moments: [{ at: '00:06', title: 'Pricing question', note: 'The moment the deal hinged on.' }],
  habits: ['Answer the question they asked before adding more.'],
};

async function talkedMeeting(ctx) {
  const m = await started(ctx, { title: 'Pricing call' });
  say(m, 'me', 'Thanks for joining. What are you hoping to get out of today?', 1, 20);
  say(m, 'them', 'We want to understand pricing. What does it cost for ten people?', 22, 20);
  say(m, 'me', 'Great question. Let me first show you the coaching features we have.', 43, 25);
  await tick(30);
  return m;
}

test('after a meeting the review page is written and opened, then the AI coach review lands on it', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { coach_prompt: 'Coach me on answering pricing questions.' });
  ctx.state.generateReply = JSON.stringify(AI_REVIEW);
  const m = await talkedMeeting(ctx);
  await ctx.rec.stop();
  assert.equal(fs.existsSync(path.join(m.dir, 'review.html')), false);
  await until(() => ctx.reviews.length, 1000, 'page opened at Stop');
  assert.ok(fs.existsSync(path.join(m.dir, 'coach-review.md')));
  await ctx.rec.reviewJobs.get(m.id);
  const coach = store.readJson(path.join(m.dir, 'coach.json'));
  assert.equal(coach.status, 'ready');
  assert.equal(coach.prompt_custom, true);
  const sent = ctx.state.generated.find(call => call.prompt.startsWith('You are a conversation coach.'));
  assert.equal(sent.model, 'pro');
  assert.equal(sent.responseType, 'json');
  assert.match(sent.prompt, /Coach me on answering pricing questions\./);
  assert.match(sent.prompt, /\[00:22\] Them: We want to understand pricing/);
  const first = ctx.fetches.find(f => f.url.endsWith('/artifact')).body.content;
  assert.match(first, /Processing your recording…/);
  assert.doesNotMatch(first, /<video|Good discovery/);
  assert.match(fs.readFileSync(path.join(m.dir, 'coach-review.md'), 'utf8'), /Their pricing question got no answer\. \(00:06\) Try: Give the number/);

  ctx.state.exported = true;
  await ctx.rec.checkExport(m.id);
  const patch = () => ctx.fetches.find(f => f.url.endsWith('/artifact/example'));
  await until(patch, 1000, 'ready page');
  assert.deepEqual(ctx.reviews, ['https://console.videodb.io/artifact/example']);
  const done = patch().body.content;
  assert.match(done, /Written by the AI coach, following your coach prompt/);
  assert.match(done, /<video/);
  assert.match(done, /Good discovery/);
  assert.doesNotMatch(done, /http-equiv="refresh"/);
  await ctx.rec.shutdown();
});

test('with review and summary turned off the page is published without notes or automatic opening, and Review last call still works', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { review: false, summary: false });
  ctx.state.generateReply = JSON.stringify(AI_REVIEW);
  const m = await talkedMeeting(ctx);
  await ctx.rec.stop();
  assert.deepEqual(ctx.reviews, []);
  assert.equal(fs.existsSync(path.join(m.dir, 'review.html')), false);
  assert.equal(ctx.state.generated.length, 0);
  // Refresh uses the page that Stop already requested.
  const refreshed = await ctx.rec.review(m.id, { refreshOnly: true });
  assert.equal(refreshed.refreshed, true);
  assert.equal(fs.existsSync(path.join(m.dir, 'review.html')), false);
  // On demand it builds, opens and asks the coach.
  const r = await ctx.rec.review(null);
  assert.equal(r.ok, true);
  assert.equal(r.meeting_id, m.id);
  assert.equal(r.coach, 'writing');
  await until(() => ctx.reviews.length, 1000, 'open while processing');
  await ctx.rec.reviewJobs.get(m.id);
  assert.equal(store.readJson(path.join(m.dir, 'coach.json')).status, 'ready');
  await ctx.rec.shutdown();
});

test('the app window opening a call spends nothing: no coach review and no summary, even after a failure', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { review: false, summary: false });
  const m = await talkedMeeting(ctx);
  await ctx.rec.stop();
  patchSettings(ctx.settingsFile, { review: true, summary: true });
  store.writeJson(path.join(m.dir, 'summary.json'), { status: 'failed', reason: 'error', at: Date.now() });
  const before = ctx.state.generated.length;
  const r = await ctx.rec.review(m.id, { open: false, spend: false });
  await (ctx.rec.summaryJobs.get(m.id) || Promise.resolve());
  await (ctx.rec.reviewJobs.get(m.id) || Promise.resolve());
  assert.equal(r.ok, true);
  assert.equal(ctx.state.generated.length, before, 'nothing was generated');
  assert.equal(fs.existsSync(path.join(m.dir, 'coach.json')), false, 'no coach review was started');
  assert.equal(store.readJson(path.join(m.dir, 'summary.json')).status, 'failed', 'the failed summary waits for Try again');
  await ctx.rec.shutdown();
});

test('opening an older call never starts its first summary; only a failed one is tried again', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { review: false, summary: false });
  const m = await talkedMeeting(ctx);
  await ctx.rec.stop();
  // A call from before summaries (none was ever started): opening it spends nothing.
  patchSettings(ctx.settingsFile, { summary: true });
  await ctx.rec.review(m.id, { open: false });
  await (ctx.rec.summaryJobs.get(m.id) || Promise.resolve());
  assert.equal(fs.existsSync(path.join(m.dir, 'summary.json')), false);
  assert.ok(!ctx.state.generated.some((call) => !call.prompt.startsWith('You are a conversation coach.')), 'no summary prompt was sent');
  // A summary that failed for this call is finished when the call is opened.
  store.writeJson(path.join(m.dir, 'summary.json'), { status: 'failed', reason: 'error', at: Date.now() });
  const before = ctx.state.generated.length;
  await ctx.rec.review(m.id, { open: false });
  await (ctx.rec.summaryJobs.get(m.id) || Promise.resolve());
  assert.ok(ctx.state.generated.length > before, 'the failed summary is tried again');
  await ctx.rec.shutdown();
});

test('when the AI coach fails the page keeps the quick take, says why, and Review last call tries again', async () => {
  const ctx = setup();
  ctx.state.generateError = Object.assign(new Error('Insufficient credit balance'), { response: { status: 402, data: { message: 'Insufficient credit balance' } } });
  const m = await talkedMeeting(ctx);
  await ctx.rec.stop();
  await ctx.rec.reviewJobs.get(m.id);
  const coach = store.readJson(path.join(m.dir, 'coach.json'));
  assert.equal(coach.status, 'failed');
  assert.equal(coach.reason, 'credits');
  const page = R.renderSharedHtml(R.buildReview(R.loadMeeting(m.dir)));
  assert.doesNotMatch(page, /Add credits/);
  ctx.state.generateError = null;
  ctx.state.generateReply = { output: JSON.stringify(AI_REVIEW) };
  const r = await ctx.rec.review(m.id, { open: false });
  assert.equal(r.coach, 'writing');
  await ctx.rec.reviewJobs.get(m.id);
  assert.equal(store.readJson(path.join(m.dir, 'coach.json')).status, 'ready');
  await ctx.rec.shutdown();
});

test('a coach tip found on a tick reaches the controls, is logged by kind only, and its card stays 12 seconds', async () => {
  const ctx = setup();
  const m = await started(ctx);
  // A minute into the call, and you have talked the whole time with no pause: the monologue rule.
  m.startedAt = Date.now() - 70_000;
  const line = 'so the plan for the quarter is the rollout then the review and then the budget for the next phase';
  for (let s = 0; s < 60; s += 5) m.segments.push({ src: 'me', text: line, start: s, end: s + 5 });
  m.lastCoachAt = 0;
  await ctx.rec.tick();
  const tip = ctx.ui.flashes.find((f) => f && f.kind === 'nudge');
  assert.ok(tip, 'a tip went to the controls');
  assert.equal(tip.tag, 'Coach');
  const logged = ctx.logs.find((l) => l.msg === 'coach tip');
  assert.equal(logged.source, 'rules');
  assert.ok(!JSON.stringify(ctx.logs).includes(tip.text), 'the log never has the tip\'s words');
  assert.ok(eventsOf(m).some((e) => e.t === 'nudge'));
  // It is numbered for the live transcript, where it stays.
  assert.deepEqual(tip.tip, { id: 1, kind: 'monologue' });
  // On the controls a coach tip's card stays 12 seconds (the shortcut tip 6).
  const CAP = require('../ui/captions.js');
  const msgs = CAP.createMessages();
  CAP.pushMessage(msgs, tip, Date.now());
  assert.equal(msgs.current.text, tip.text);
  assert.equal(msgs.current.ms, 12000);
  await ctx.rec.shutdown();
});

test('a tip acted on says Nice: after "Check in with them" their reply resolves it, a short "Mm-hmm" does not', async () => {
  const ctx = setup();
  const m = await started(ctx);
  m.startedAt = Date.now() - 70_000;
  const line = 'so the plan for the quarter is the rollout then the review and then the budget for the next phase';
  for (let s = 0; s < 60; s += 5) m.segments.push({ src: 'me', text: line, start: s, end: s + 5 });
  m.lastCoachAt = 0;
  await ctx.rec.tick();
  const tip = ctx.ui.flashes.find((f) => f && f.kind === 'nudge');
  assert.equal(tip.tip.kind, 'monologue');
  const at = (sec) => m.startedAt + sec * 1000;
  ctx.rec.addLine(m, { src: 'them', text: 'Mm-hmm.', start: at(71), end: at(72) });
  assert.deepEqual(ctx.ui.nice, [], 'a backchannel is not handing it over');
  ctx.rec.addLine(m, { src: 'them', text: 'That makes sense, and our team would want the review first.', start: at(73), end: at(78) });
  assert.deepEqual(ctx.ui.nice, [tip.tip.id]);
  ctx.rec.addLine(m, { src: 'them', text: 'And then we can talk about the budget for the next phase.', start: at(79), end: at(84) });
  assert.deepEqual(ctx.ui.nice, [tip.tip.id], 'once');
  assert.ok(!JSON.stringify(ctx.logs.filter((l) => l.msg === 'coach tip acted on')).includes('review'), 'logged by kind only');
  await ctx.rec.shutdown();
});

test('the AI coach adds a live tip when the rules have nothing, within the cooldown and without repeats', async () => {
  const ctx = setup();
  const m = await started(ctx);
  const t0 = m.startedAt;
  m.segments.push(
    { src: 'them', text: 'Budget approval is the hard part for us, finance has to sign off on anything new this quarter and that takes weeks.', start: 10, end: 20 },
    { src: 'me', text: 'Understood, we can help with the business case and share examples from similar teams who went through it.', start: 21, end: 30 },
    { src: 'them', text: 'That would help. Again, budget approval is what we worry about most, so anything that makes it easier is welcome.', start: 31, end: 42 },
    { src: 'me', text: 'Makes sense. I will put the numbers in writing for you.', start: 43, end: 47 }
  );
  ctx.state.generateReply = { tip: 'They mentioned budget approval twice. Ask who signs off and when.' };
  // Too early: the coach waits two and a half minutes into the call.
  assert.equal(ctx.rec.maybeAiTip(m, t0 + 60_000), false);
  assert.equal(ctx.rec.maybeAiTip(m, t0 + 160_000), true);
  await m.ai.job;
  const flash = ctx.ui.flashes.find((f) => f.kind === 'nudge');
  assert.equal(flash.text, 'They mentioned budget approval twice. Ask who signs off and when.');
  assert.equal(ctx.state.generated[0].model, 'basic');
  const ev = store.readJsonLines(path.join(m.dir, 'events.jsonl')).find((e) => e.t === 'nudge');
  assert.equal(ev.source, 'ai');
  // Within the cooldown nothing is asked; the same tip is never shown twice.
  assert.equal(ctx.rec.maybeAiTip(m, t0 + 200_000), false);
  ctx.state.generateReply = { tip: 'They mentioned budget approval twice. Ask who signs off and when.' };
  m.coach.lastAt = -Infinity;
  assert.equal(ctx.rec.maybeAiTip(m, t0 + 315_000), true);
  await m.ai.job;
  assert.equal(ctx.ui.flashes.filter((f) => f.kind === 'nudge').length, 1);
  await ctx.rec.shutdown();
});

test('the live AI tip is asked with the muted stretches left out of the talk share, as the fixed rules count it', async () => {
  const ctx = setup();
  const m = await started(ctx);
  const t0 = m.startedAt;
  const line = 'we went through the rollout plan the budget the security review and who signs off on each part of it';
  // You speak for 100 seconds, then they speak for 50. Then your microphone is muted, and they speak 130 seconds more.
  for (let s = 0; s < 100; s += 10) m.segments.push({ src: 'me', text: line, start: s, end: s + 10 });
  for (let s = 100; s < 150; s += 10) m.segments.push({ src: 'them', text: line, start: s, end: s + 10 });
  m.muted.me = true;
  ctx.rec.updateMutedSpans(m, t0 + 150_000);
  for (let s = 160; s < 290; s += 10) m.segments.push({ src: 'them', text: line, start: s, end: s + 10 });
  ctx.state.generateReply = { tip: '' };
  assert.equal(ctx.rec.maybeAiTip(m, t0 + 300_000), true);
  await m.ai.job;
  const prompt = ctx.state.generated.at(-1).prompt;
  // Counted while both sides could be heard: 100 of 150 seconds. Counting the muted stretch too would say 36%.
  assert.match(prompt, /Talk share in the last five minutes: You 67%\./);
  m.muted.me = false;
  await ctx.rec.shutdown();
});

// ----------------------------------------------- the live transcript, side by side

/** Waits for each side's queued transcript start or stop to finish. */
async function settled(m) {
  // Timeouts inside the recorder do not hold the process open, so the test does.
  const keep = setInterval(() => {}, 20);
  try {
    await Promise.all(Object.values(m.transcriptOps));
    await tick(20);
    await Promise.all(Object.values(m.transcriptOps));
  } finally {
    clearInterval(keep);
  }
}

test('muting a side pauses its live transcript, and unmuting brings it back on the same socket', async () => {
  const ctx = setup();
  const m = await started(ctx);
  assert.deepEqual(m.transcribing, { me: true, them: true });
  const startsBefore = ctx.state.transcripts.length;

  await ctx.rec.setMuted('them', true);
  await settled(m);
  assert.deepEqual(ctx.state.transcriptStops, [{ id: 'rts-sys', mode: 'graceful' }]);
  assert.equal(m.transcribing.them, false);
  assert.equal(m.transcribing.me, true, 'the other side keeps going');

  await ctx.rec.setMuted('them', false);
  await settled(m);
  const restarted = ctx.state.transcripts.slice(startsBefore);
  assert.deepEqual(restarted, [{ id: 'rts-sys', wsId: m.sockets.them.connectionId, model: 'pro', labels: true }]);
  assert.equal(m.transcribing.them, true);
  await ctx.rec.shutdown();
});

test('muting both sides says so, and unmuting both brings both transcripts back', async () => {
  const ctx = setup();
  const m = await started(ctx);
  await ctx.rec.setMuted('me', true);
  assert.equal(ctx.ui.flashes.filter((f) => f.tag === 'Muted').length, 0, 'one side muted is no news');
  await ctx.rec.setMuted('them', true);
  const hint = ctx.ui.flashes.find((f) => f.tag === 'Muted');
  assert.match(hint.text, /^Both sides muted\. Nothing is recorded\.$/);
  await settled(m);
  assert.deepEqual(m.transcribing, { me: false, them: false });
  const before = ctx.state.transcripts.length;
  await ctx.rec.setMuted('me', false);
  await ctx.rec.setMuted('them', false);
  await settled(m);
  assert.deepEqual(ctx.state.transcripts.slice(before).map((t) => t.id).sort(), ['rts-mic', 'rts-sys']);
  assert.deepEqual(m.transcribing, { me: true, them: true });
  await ctx.rec.shutdown();
});

test('pause stops both transcripts; resume starts the sides that are not muted', async () => {
  const ctx = setup();
  const m = await started(ctx);
  await ctx.rec.setMuted('me', true);
  await settled(m);
  await ctx.rec.pause();
  await settled(m);
  assert.deepEqual(m.transcribing, { me: false, them: false });
  assert.deepEqual(ctx.state.transcriptStops.map((x) => x.id).sort(), ['rts-mic', 'rts-sys']);
  const before = ctx.state.transcripts.length;
  await ctx.rec.resume();
  await settled(m);
  assert.deepEqual(ctx.state.transcripts.slice(before).map((t) => t.id), ['rts-sys'], 'the muted microphone stays off');
  assert.deepEqual(m.transcribing, { me: false, them: true });
  // Unmuting while paused only records the choice; resuming later starts it.
  await ctx.rec.pause();
  await ctx.rec.setMuted('me', false);
  await settled(m);
  assert.equal(m.transcribing.me, false);
  await ctx.rec.resume();
  await settled(m);
  assert.deepEqual(m.transcribing, { me: true, them: true });
  await ctx.rec.shutdown();
});

test('a quick mute and unmute ends with the transcript on, and a slow stream is retried', async () => {
  const ctx = setup();
  const m = await started(ctx);
  // Toggle fast: the queued work runs in order and the last choice wins.
  ctx.rec.setMuted('me', true);
  ctx.rec.setMuted('me', false);
  await tick(5);
  await settled(m);
  assert.equal(m.transcribing.me, true);
  // VideoDB refuses the first two starts while the audio comes back: call-md retries.
  await ctx.rec.setMuted('them', true);
  await settled(m);
  ctx.state.startTranscriptFailures = 2;
  await ctx.rec.setMuted('them', false);
  await settled(m);
  assert.equal(m.transcribing.them, true);
  assert.equal(ctx.ui.flashes.filter((f) => f.tag === 'Live transcript').length, 0);
  await ctx.rec.shutdown();
});

test('when the transcript does not come back, the user is told and the recording carries on', async () => {
  const ctx = setup();
  const m = await started(ctx);
  await ctx.rec.setMuted('them', true);
  await settled(m);
  ctx.state.startTranscriptFailures = 10;
  await ctx.rec.setMuted('them', false);
  await settled(m);
  assert.equal(m.transcribing.them, false);
  const hint = ctx.ui.flashes.find((f) => f.tag === 'Live transcript');
  assert.match(hint.text, /^No live transcript for them\. Still recording; mute and unmute to try again\.$/);
  assert.equal(ctx.rec.status, 'recording');
  // Muting and unmuting again tries again.
  ctx.state.startTranscriptFailures = 0;
  await ctx.rec.setMuted('them', true);
  await ctx.rec.setMuted('them', false);
  await settled(m);
  assert.equal(m.transcribing.them, true);
  await ctx.rec.shutdown();
});

// ------------------------------------------------- starting, and calling a start off

test('Stop while the connections are still opening cancels the start and leaves nothing open (REC-22, INST-105)', async () => {
  const ctx = setup();
  const real = ctx.conn.connectWebsocket;
  let release;
  const gate = new Promise((r) => (release = r));
  ctx.conn.connectWebsocket = async (...a) => {
    await gate;
    return real(...a);
  };
  assert.equal(ctx.rec.start({ title: 'Slow start' }).ok, true);
  await tick(20);
  assert.equal(ctx.rec.status, 'starting');
  const r = await ctx.rec.stop('user');
  assert.equal(r.ok, true);
  assert.equal(r.cancelled, true);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(ctx.rec.m, null);
  assert.equal(flashed(ctx, /^Recording cancelled\.$/).length, 1);
  // Connections that open after the cancel are closed at once.
  release();
  await tick(40);
  assert.equal(openSockets(ctx.state).length, 0);
  assert.equal(FakeCaptureClient.instances.length, 0, 'the capture never started');
  assert.equal(P.listMeetingIds(ctx.dataDir).length, 0);
  // And the next start works.
  ctx.conn.connectWebsocket = real;
  await started(ctx);
  assert.equal(ctx.rec.status, 'recording');
  await ctx.rec.shutdown();
});

test('Stop during the macOS permission prompt never starts the capture (REC-22)', async () => {
  const ctx = setup();
  let release;
  FakeCaptureClient.permissionGate = new Promise((r) => (release = r));
  ctx.rec.start({ title: 'Permission prompt' });
  await until(() => FakeCaptureClient.instances.length === 1, 1000, 'the capture client');
  const r = await ctx.rec.stop('user');
  assert.equal(r.cancelled, true);
  assert.equal(ctx.rec.status, 'idle');
  release();
  await tick(40);
  const calls = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
  assert.ok(!calls.includes('start'), 'the capture never started recording');
  assert.ok(calls.includes('shutdown'));
  assert.equal(ctx.rec.lastError, null);
  assert.equal(openSockets(ctx.state).length, 0);
  await ctx.rec.shutdown();
});

test('Stop during the sign-in wait cancels the start, and a later sign-in starts nothing (REC-10, INST-96)', async () => {
  let finish;
  const ctx = setup({
    signedIn: false,
    signIn: () =>
      new Promise((resolve) => {
        finish = () => {
          ctx.auth.setCredential('key-later');
          resolve({ email: 'a@b.c' });
        };
      }),
  });
  ctx.rec.start({ title: 'Interview' });
  await until(() => ctx.rec.status === 'signin', 1000, 'the sign-in wait');
  const pill = lastPill(ctx);
  assert.deepEqual(pill.actions.map((a) => a.id), ['cancel'], 'the sign-in question can be cancelled');
  const again = ctx.rec.start({});
  assert.equal(again.ok, false);
  assert.match(again.message, /Waiting for you to sign in/);
  const r = await ctx.rec.stop('user');
  assert.equal(r.cancelled, true);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(lastPill(ctx), null, 'the sign-in question goes away');
  finish();
  await tick(40);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(FakeCaptureClient.instances.length, 0);
  assert.equal(P.listMeetingIds(ctx.dataDir).length, 0);
  await ctx.rec.shutdown();
});

test('a connection that fails at start, on both tries, closes the others, and the controls say why (REC-21, start failures)', async () => {
  // The session's connection (opened first): without it nothing can record. A side's is the transcript's (below).
  // The start goes once more by itself, with new connections, before it says it did not start.
  const ctx = setup({ sdkOverrides: { connectPlan: ['fail', 'ok', 'ok', 'fail', 'ok', 'ok'] } });
  ctx.rec.start({});
  await ctx.rec.startPromise;
  await tick(20);
  assert.equal(ctx.logs.filter((l) => l.msg === 'start failed, trying once more').length, 1);
  assert.equal(ctx.state.sockets.length, 6, 'the second try opened new connections');
  assert.equal(ctx.rec.m, null);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(openSockets(ctx.state).length, 0, 'no connection is left open');
  assert.match(ctx.rec.lastError, /Could not reach VideoDB/);
  assert.equal(flashed(ctx, /^Recording did not start\. Could not reach VideoDB/).length, 1);
  const note = ctx.notes.pop();
  assert.equal(note.title, 'Call.md');
  assert.match(note.body, /^Recording did not start\. Could not reach VideoDB/);
  await ctx.rec.shutdown();
});

test('a connection that never opens gives up instead of hanging the start (REC-20)', async () => {
  // The session's connection opens first, at the click: without it nothing can record. Both tries wait for it.
  const ctx = setup({ sdkOverrides: { connectPlan: ['hang', 'ok', 'ok', 'hang', 'ok', 'ok'] } });
  const began = Date.now();
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.ok(Date.now() - began < 2 * FAST.wsConnectMs + 1000, 'about twice the connection deadline, never longer');
  assert.equal(ctx.rec.status, 'idle');
  assert.match(ctx.rec.lastError, /Could not reach VideoDB/);
  assert.equal(openSockets(ctx.state).length, 0);
  await ctx.rec.shutdown();
});

// ----------------------------------------------------- a start that hangs or meets a passing failure

/** The capture sessions created, and the capture processes that recorded (and in which session). */
const recordedSessions = () => FakeCaptureClient.instances.flatMap((c) => c.calls.filter((x) => x[0] === 'start').map((x) => x[1].sessionId));

test('which start failures pass by themselves: timeouts, network and server errors; never a refusal, the sign-in or the disk', () => {
  const passing = [
    Object.assign(new Error('The recording token took longer than 15 s.'), { code: 'timeout' }),
    new Error('VideoDB Error: Request failed: socket hang up'),
    new Error('getaddrinfo ENOTFOUND api.videodb.io'),
    new Error('Internal error: Request timeout'),
    new Error('Internal error: Server error: Status: 503 Service Unavailable'),
    httpError(502, 'Bad gateway'),
    new Error('VideoDB closed the live connection while it was opening.'),
    new Error(JSON.stringify({ code: 'NETWORK_ERROR', message: 'The deferred start could not reach the API' })), // capture 0.3.10: gone again by itself
  ];
  const lasting = [
    httpError(403, 'Forbidden'),
    httpError(400, 'Bad request'),
    httpError(402, 'Insufficient credits'),
    authError(),
    new Error('Internal error: Server error: Status: 403 Unauthorized access to session'),
    Object.assign(new Error('Allow Call.md …'), { code: 'permission_needed' }),
    new Error(JSON.stringify({ code: 'RECORDING_STATE_ERROR', message: 'Cannot open the recording state' })),
    new Error("Call.md can't save to this disk. Check the disk, then try again."),
    new Error(JSON.stringify({ code: 'NATIVE_START_FAILED', message: 'No frame was written within 3 seconds' })),
    new Error('Call.md can\'t see that window. Wake the display or choose another window.'),
    new Error('Not enough disk space to record. Free some space, then try again.'),
    new Error('The capture could not start again.'),
    // A stop that reached the start (capture 0.3.10) is a Stop: it never starts the automatic second try.
    new Error(JSON.stringify({ code: 'CAPTURE_INTERRUPTED', message: 'The recording was stopped while it was starting.' })),
    Object.assign(new Error('interrupted'), { code: 'CAPTURE_INTERRUPTED' }),
    Object.assign(new Error('The recording was cancelled before it started.'), { code: 'cancelled' }),
    null,
  ];
  for (const e of passing) assert.equal(passingStartError(e), true, String(e && e.message));
  for (const e of lasting) assert.equal(passingStartError(e), false, String(e && e.message));
});

test('a VideoDB request that hangs is given up after its deadline, and the start goes once more by itself and records', async () => {
  const ctx = setup();
  const real = ctx.conn.generateClientToken;
  let asked = 0;
  ctx.conn.generateClientToken = (...a) => (++asked === 1 ? new Promise(() => {}) : real(...a));
  const began = Date.now();
  const m = await started(ctx, { title: 'Hung token' });
  assert.equal(ctx.rec.status, 'recording');
  assert.ok(Date.now() - began < FAST.requestMs + 1000, 'the hung request held the start only until its deadline');
  assert.equal(ctx.logs.filter((l) => l.msg === 'start failed, trying once more').length, 1);
  // The first try's capture session never recorded: only the second's did, once.
  assert.equal(ctx.state.sessionCount, 2);
  assert.deepEqual(recordedSessions(), ['cap-2']);
  assert.equal(m.captureSessionId, 'cap-2');
  assert.equal(ctx.rec.lastError, null);
  assert.equal(flashed(ctx, /did not start/).length, 0, 'no failure is shown when the second try records');
  const timing = ctx.logs.find((l) => l.msg === 'start timing');
  assert.equal(timing.attempt, 2);
  // The first try's connections were closed; the recording has its three.
  assert.equal(openSockets(ctx.state).length, 3);
  await ctx.rec.shutdown();
});

test('a capture session request that hangs: no session is created twice in one try, and only one capture ever records', async () => {
  const ctx = setup();
  const realGet = ctx.conn.getCollection;
  let creates = 0;
  ctx.conn.getCollection = async (id) => {
    const coll = await realGet(id);
    return {
      ...coll,
      createCaptureSession: (cfg) => {
        creates += 1;
        // The first one may well have been made at VideoDB: it is never used, and nothing records into it.
        return creates === 1 ? new Promise(() => {}) : coll.createCaptureSession(cfg);
      },
    };
  };
  const m = await started(ctx);
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(creates, 2, 'one capture session per try');
  assert.equal(FakeCaptureClient.instances.length, 1, 'the capture starts only once a session is there');
  assert.deepEqual(recordedSessions(), [m.captureSessionId]);
  assert.equal(ctx.state.sessionConfig.wsConnectionId, m.sockets.session.connectionId, "the session is the second try's, on its own connection");
  await ctx.rec.shutdown();
});

test("the capture program's start that never answers is ended after its deadline, and the second try records in a new session", async () => {
  const ctx = setup();
  FakeCaptureClient.startHangs = 1;
  const m = await started(ctx, { title: 'Hung capture' });
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(FakeCaptureClient.instances.length, 2);
  const first = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
  assert.ok(first.includes('start-hang') && first.includes('kill'), 'the hung capture process was ended');
  assert.deepEqual(recordedSessions(), ['cap-2'], 'the second try records, in its own capture session');
  assert.equal(m.captureSessionId, 'cap-2');
  assert.equal(P.listMeetingIds(ctx.dataDir).length, 1, 'one meeting folder');
  await ctx.rec.shutdown();
});

test('both tries failing: the start says it did not start, with the reason, within about twice the deadline', async () => {
  const ctx = setup();
  FakeCaptureClient.startHangs = 2;
  const began = Date.now();
  ctx.rec.start({});
  await ctx.rec.startPromise;
  const took = Date.now() - began;
  assert.ok(took < 2 * FAST.captureStartMs + 1000, `took ${took} ms`);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(ctx.rec.m, null);
  assert.match(ctx.rec.lastError, /^Could not reach VideoDB\. Check the internet connection, then try again\.$/);
  assert.equal(flashed(ctx, /^Recording did not start\. Could not reach VideoDB/).length, 1, 'said once, after the second try');
  assert.equal(ctx.notes.length, 1);
  assert.deepEqual(recordedSessions(), [], 'nothing recorded');
  assert.equal(openSockets(ctx.state).length, 0, 'no connection is left open');
  assert.equal(P.listMeetingIds(ctx.dataDir).length, 0);
  await ctx.rec.shutdown();
});

test('the capture program saying "Request timeout" twice: one more try, then the plain VideoDB message', async () => {
  const ctx = setup();
  FakeCaptureClient.failWith = new Error('Internal error: Request timeout');
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(FakeCaptureClient.instances.length, 2, 'tried twice');
  assert.equal(ctx.rec.lastError, 'VideoDB did not accept this recording. Try again; if it keeps happening, sign out and in again.');
  assert.equal(flashed(ctx, /did not start/).length, 1);
  await ctx.rec.shutdown();
});

test('a refusal from VideoDB is not tried again: one capture session, and the message at once', async () => {
  const ctx = setup({ sdkOverrides: { createError: httpError(403, 'Forbidden') } });
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.logs.filter((l) => l.msg === 'start failed, trying once more').length, 0);
  assert.equal(FakeCaptureClient.instances.length, 0);
  assert.match(ctx.rec.lastError, /^VideoDB did not accept this recording/);
  await ctx.rec.shutdown();
});

test('capture 0.3.10: a start the capture program ends with CAPTURE_INTERRUPTED is a cancelled start, never tried again or called a failure', async () => {
  const ctx = setup();
  FakeCaptureClient.failWith = new Error(JSON.stringify({ code: 'CAPTURE_INTERRUPTED', message: 'The recording was stopped while it was starting.' }));
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.logs.filter((l) => l.msg === 'start failed, trying once more').length, 0);
  assert.equal(FakeCaptureClient.instances.length, 1, 'one capture process, no second try');
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(flashed(ctx, /Recording did not start/).length, 0);
  assert.equal(ctx.notes.filter((n) => /did not start/.test(n.body)).length, 0);
  await ctx.rec.shutdown();
});

/** Runs body with every capture of this file behaving as capture 0.3.10 does (a stop sent while the start waits). */
async function withOrderedStop(body) {
  const { AudioCapture } = require('../lib/capture');
  Object.defineProperty(AudioCapture.prototype, 'orderedStop', { get: () => true, set: () => {}, configurable: true });
  try {
    await body();
  } finally {
    delete AudioCapture.prototype.orderedStop;
  }
}

const callsOf = () => FakeCaptureClient.instances.flatMap((c) => c.calls.map((x) => x[0]));

test('capture 0.3.10: one Recorder.stop() while the start waits sends one stop and one shutdown, however slowly the capture answers', async () => {
  await withOrderedStop(async () => {
    for (const stopDelayMs of [0, 25]) {
      const ctx = setup();
      FakeCaptureClient.startUntilStop = true;
      FakeCaptureClient.stopDelayMs = stopDelayMs;
      ctx.rec.start({});
      await until(() => FakeCaptureClient.instances.some((c) => c.calls.some((x) => x[0] === 'start-wait')), 2000, 'the start waits');
      const r = await ctx.rec.stop('user');
      assert.equal(r.cancelled, true);
      await tick(80);
      assert.equal(ctx.rec.status, 'idle');
      assert.equal(callsOf().filter((c) => c === 'stop').length, 1, `one stop (reply delay ${stopDelayMs} ms)`);
      assert.equal(callsOf().filter((c) => c === 'shutdown').length, 1, `one shutdown (reply delay ${stopDelayMs} ms)`);
      assert.equal(ctx.logs.filter((l) => l.msg === 'start failed, trying once more').length, 0);
      assert.equal(flashed(ctx, /^Recording cancelled\.$/).length, 1);
      await ctx.rec.shutdown();
    }
  });
});

test('capture 0.3.10: when the start wins the race against the Stop, there is still one stop and one shutdown', async () => {
  await withOrderedStop(async () => {
    const ctx = setup();
    FakeCaptureClient.startDelayMs = 60;
    FakeCaptureClient.stopDelayMs = 25;
    ctx.rec.start({});
    await until(() => FakeCaptureClient.instances.some((c) => c.calls.some((x) => x[0] === 'start')), 2000, 'the start');
    const r = await ctx.rec.stop('user');
    assert.equal(r.cancelled, true);
    await tick(150);
    assert.equal(ctx.rec.status, 'idle');
    assert.equal(callsOf().filter((c) => c === 'stop').length, 1, 'one stop');
    assert.equal(callsOf().filter((c) => c === 'shutdown').length, 1, 'one shutdown');
    await ctx.rec.shutdown();
  });
});

test('capture 0.3.9 (the current pin): a Stop while the start waits behaves as before, with no stop sent ahead of the start', async () => {
  const ctx = setup();
  FakeCaptureClient.startDelayMs = 60;
  ctx.rec.start({});
  await until(() => FakeCaptureClient.instances.some((c) => c.calls.some((x) => x[0] === 'start')), 2000, 'the start');
  const r = await ctx.rec.stop('user');
  assert.equal(r.cancelled, true);
  await tick(150);
  const calls = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
  assert.ok(calls.indexOf('start') < calls.indexOf('stop'), 'the stop comes after the start answered');
  assert.equal(ctx.rec.status, 'idle');
  await ctx.rec.shutdown();
});

test('Stop during the second try calls the start off and leaves nothing open', async () => {
  const ctx = setup();
  FakeCaptureClient.startHangs = 2;
  ctx.rec.start({});
  await until(() => FakeCaptureClient.instances.length === 2, 2000, 'the second try');
  const r = await ctx.rec.stop('user');
  assert.equal(r.cancelled, true);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(ctx.rec.lastError, null);
  assert.equal(flashed(ctx, /^Recording cancelled\.$/).length, 1);
  await tick(40);
  assert.equal(openSockets(ctx.state).length, 0);
  assert.deepEqual(recordedSessions(), []);
  await ctx.rec.shutdown();
});

// ----------------------------------------------------- the warm-up during Record's count-in

const startTiming = (ctx) => ctx.logs.filter((l) => l.msg === 'start timing').pop();

test('the count-in warms the start up: the start takes over the connection, the token, the credit check and the collection', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { collection_id: 'c-1' });
  assert.equal(await ctx.rec.warmStart(), true);
  await until(() => openSockets(ctx.state).length === 1 && ctx.state.tokenCalls === 1, 1000, 'the warm-up');
  assert.ok(!ctx.state.sessionCount, 'no capture session before the count reaches zero');
  assert.equal(FakeCaptureClient.instances.length, 0, 'and no capture process');
  ctx.rec.coolStart({ go: true }); // zero: the start follows
  const m = await started(ctx, { title: 'Warm' });
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(ctx.rec.warm, null);
  assert.equal(ctx.state.tokenCalls, 1, 'the warm-up token is used');
  assert.equal(m.sockets.session.connectionId, 'ws-1', 'the warm connection is the session connection');
  assert.equal(ctx.state.sessionConfig.wsConnectionId, 'ws-1');
  assert.equal(ctx.state.sockets.length, 3, 'only the two sides open a connection at the start');
  assert.equal(ctx.state.sessionCount, 1);
  const timing = startTiming(ctx);
  assert.equal(timing.warm, true);
  assert.equal(timing.adopted, 'collection,socket_session,token,usage');
  assert.ok(timing.warm_ms >= 0);
  await ctx.rec.shutdown();
});

test('without a count-in (the shortcut, the call card, Claude) the start runs as before and says warm: false', async () => {
  const ctx = setup();
  await started(ctx);
  assert.equal(startTiming(ctx).warm, false);
  assert.equal(startTiming(ctx).adopted, undefined);
  await ctx.rec.shutdown();
});

test('a count-in called off closes the warm connection, and no capture session or capture process is made', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { collection_id: 'c-1' });
  await ctx.rec.warmStart();
  await until(() => openSockets(ctx.state).length === 1, 1000, 'the warm connection');
  ctx.rec.coolStart();
  await tick(30);
  assert.equal(ctx.rec.warm, null);
  assert.equal(openSockets(ctx.state).length, 0);
  assert.ok(!ctx.state.sessionCount);
  assert.equal(FakeCaptureClient.instances.length, 0);
  assert.equal(ctx.rec.status, 'idle');
  await ctx.rec.shutdown();
});

test('a count-in called off before the warm connection opened: it is closed once it opens', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { collection_id: 'c-1' });
  const real = ctx.conn.connectWebsocket;
  let release;
  const gate = new Promise((r) => (release = r));
  ctx.conn.connectWebsocket = async (...a) => {
    await gate;
    return real(...a);
  };
  await ctx.rec.warmStart();
  ctx.rec.coolStart();
  release();
  await tick(40);
  assert.equal(ctx.state.sockets.length, 1);
  assert.equal(openSockets(ctx.state).length, 0);
  await ctx.rec.shutdown();
});

test('a count-in called off while its warm-up still waits for the sign-in leaves nothing behind', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { collection_id: 'c-1' });
  const real = ctx.auth.credential;
  let release;
  ctx.auth.credential = () => new Promise((r) => (release = () => r(real())));
  const warming = ctx.rec.warmStart();
  ctx.rec.coolStart();
  release();
  assert.equal(await warming, false);
  assert.equal(ctx.rec.warm, null);
  assert.equal(ctx.state.sockets.length, 0);
  ctx.auth.credential = real;
  await ctx.rec.shutdown();
});

test('a warm-up no start takes is closed after a few seconds; quitting and signing out close it too', async () => {
  const ctx = setup({ timing: { warmKeepMs: 40, warmMaxMs: 400 } });
  patchSettings(ctx.settingsFile, { collection_id: 'c-1' });
  await ctx.rec.warmStart();
  ctx.rec.coolStart({ go: true }); // zero, but no start came (a refused one, say)
  await until(() => ctx.rec.warm === null, 1000, 'the warm-up to close');
  await until(() => openSockets(ctx.state).length === 0, 1000, 'its connection to close');
  // Never ended at all (the controls went away mid-count): closed after warmMaxMs.
  await ctx.rec.warmStart();
  await until(() => ctx.rec.warm === null, 1500, 'the longest a warm-up lives');
  await until(() => openSockets(ctx.state).length === 0, 1000, 'its connection to close');
  await ctx.rec.warmStart();
  await ctx.rec.shutdown();
  assert.equal(ctx.rec.warm, null);
  await tick(30);
  assert.equal(openSockets(ctx.state).length, 0, 'closed at quit');
  assert.equal(await ctx.rec.warmStart(), false, 'nothing warms up while quitting');
});

test('no warm-up while recording or signed out; a warm-up of another sign-in is closed, not used', async () => {
  const signedOut = setup({ signedIn: false });
  assert.equal(await signedOut.rec.warmStart(), false);
  assert.equal(signedOut.state.sockets.length, 0);
  await signedOut.rec.shutdown();

  const ctx = setup();
  patchSettings(ctx.settingsFile, { collection_id: 'c-1' });
  await ctx.rec.warmStart();
  await until(() => openSockets(ctx.state).length === 1, 1000, 'the warm connection');
  ctx.auth.setCredential('key-other');
  const m = await started(ctx);
  assert.equal(startTiming(ctx).warm, false);
  assert.notEqual(m.sockets.session.connectionId, 'ws-1');
  assert.equal(ctx.state.sockets[0].closed, true, "the other sign-in's connection is closed");
  assert.equal(ctx.state.tokenCalls, 2);
  assert.equal(await ctx.rec.warmStart(), false, 'nothing warms up while recording');
  await ctx.rec.shutdown();
});

test('a first recording: the warm-up only looks for the collection, and the start makes it', async () => {
  const ctx = setup({ sdkOverrides: { collections: [] } });
  const made = [];
  const realCreate = ctx.conn.createCollection;
  ctx.conn.createCollection = async (...a) => {
    made.push(a[0]);
    return realCreate(...a);
  };
  await ctx.rec.warmStart();
  await until(() => ctx.state.tokenCalls === 1, 1000, 'the warm-up');
  await tick(20);
  assert.deepEqual(made, [], 'the count-in makes nothing at VideoDB');
  assert.equal(ctx.state.sockets.length, 0, 'no collection yet, so no connection');
  ctx.rec.coolStart({ go: true });
  const m = await started(ctx);
  assert.deepEqual(made, ['call.md Recordings']);
  assert.equal(m.collectionId, 'c-new');
  assert.equal(startTiming(ctx).adopted, 'token,usage');
  await ctx.rec.shutdown();
});

test('a warm connection that failed: the start goes once more, fresh, and records', async () => {
  const ctx = setup({ sdkOverrides: { connectPlan: ['fail'] } });
  patchSettings(ctx.settingsFile, { collection_id: 'c-1' });
  await ctx.rec.warmStart();
  ctx.rec.coolStart({ go: true });
  const m = await started(ctx);
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(startTiming(ctx).attempt, 2);
  assert.equal(startTiming(ctx).warm, false, 'the second try warms nothing up');
  assert.deepEqual(recordedSessions(), [m.captureSessionId]);
  await ctx.rec.shutdown();
});

test('the count-in hides the slow connection: every step is on its way before zero, and the start waits only for what is still open', async () => {
  // Which requests go out, in order; each is answered only when the test says so. Counted, not timed.
  const watch = (ctx) => {
    const asked = [], open = new Set(), waiting = [];
    const wrap = (name, real) => (...a) => {
      asked.push(name);
      if (open.has(name)) return real(...a);
      return new Promise((resolve) => waiting.push({ name, go: () => resolve(real(...a)) }));
    };
    const c = ctx.conn;
    for (const name of ['checkUsage', 'generateClientToken', 'connectWebsocket']) c[name] = wrap(name, c[name].bind(c));
    const collection = c.getCollection.bind(c);
    c.getCollection = wrap('getCollection', async (id) => {
      const coll = await collection(id);
      return { ...coll, createCaptureSession: wrap('createCaptureSession', (cfg) => coll.createCaptureSession(cfg)) };
    });
    const answer = (...names) => {
      for (const name of names) open.add(name);
      for (const w of waiting.splice(0)) open.has(w.name) ? w.go() : waiting.push(w);
    };
    return { asked, answer };
  };
  const STEPS = ['checkUsage', 'connectWebsocket', 'generateClientToken', 'getCollection'];
  const begin = () => {
    const ctx = setup({ timing: { wsConnectMs: 10_000, requestMs: 10_000 } });
    patchSettings(ctx.settingsFile, { collection_id: 'c-1' });
    return { ctx, ...watch(ctx) };
  };

  const warm = begin();
  assert.equal(await warm.ctx.rec.warmStart(), true);
  await until(() => warm.asked.length >= STEPS.length, 5000, 'the steps of the count-in');
  assert.deepEqual([...warm.asked].sort(), STEPS, 'all are on their way during the count-in: none waits for another');
  // As in real logs, the session's connection is still open at zero; the others have their answers.
  warm.answer('checkUsage', 'getCollection', 'generateClientToken');
  warm.ctx.rec.coolStart({ go: true });
  const starting = started(warm.ctx);
  await until(() => warm.asked.length >= STEPS.length + 2, 5000, "the two sides' own connections");
  await tick(30);
  assert.deepEqual(warm.asked.slice(STEPS.length), ['connectWebsocket', 'connectWebsocket'], 'only the two sides connect: the start asks for no step again, and waits for the connection under way');
  warm.answer('connectWebsocket');
  await until(() => warm.asked.includes('createCaptureSession'), 5000, 'the capture session');
  assert.deepEqual(warm.asked.slice(STEPS.length + 2), ['getCollection', 'createCaptureSession'], 'only the session itself is left for the start');
  warm.answer('createCaptureSession');
  await starting;
  assert.equal(warm.ctx.rec.status, 'recording');
  assert.equal(warm.asked.length, STEPS.length + 4, 'and no request follows the session');
  await warm.ctx.rec.shutdown();

  // Without the count-in's warm-up the start has every step still to do.
  const cold = begin();
  await tick(30);
  assert.deepEqual(cold.asked, []);
  cold.answer(...STEPS, 'createCaptureSession');
  await started(cold.ctx);
  assert.deepEqual([...cold.asked].sort(), [...STEPS, 'connectWebsocket', 'connectWebsocket', 'getCollection', 'createCaptureSession'].sort());
  await cold.ctx.rec.shutdown();
});

test('a transcript connection that does not open does not hold the recording: it is tried again, and the transcript starts without a word', async () => {
  const ctx = setup({ sdkOverrides: { connectPlan: ['ok', 'hang', 'ok', 'fail'] } });
  ctx.state.rtstreams = [ctx.state.stream('rts-mic', 'mic:default'), ctx.state.stream('rts-sys', 'system_audio:default')];
  const m = await started(ctx);
  assert.equal(ctx.rec.status, 'recording');
  await until(() => m.transcribing.me && m.transcribing.them, 5000, 'both transcripts');
  assert.ok(m.sockets.me && m.sockets.them);
  assert.equal(ctx.rec.status, 'recording', 'the recording carries on');
  assert.equal(flashed(ctx, /^Live transcript/).length, 0);
  // Looking for the streams a second time (a later recording-live) leaves the connections that came back alone.
  await ctx.rec.startTranscripts(m);
  assert.deepEqual([m.socketDown.me, m.socketDown.them], [null, null]);
  await ctx.rec.shutdown();
});

test('a live connection that never opens is tried again one try at a time, also when the streams are looked for again, and no more after Stop', async () => {
  const ctx = setup({ sdkOverrides: { connectPlan: ['ok', 'ok', ...Array(500).fill('fail')] } });
  const { connectWebsocket } = ctx.conn;
  let tries = 0, open = 0, most = 0;
  ctx.conn.connectWebsocket = async (...args) => {
    tries += 1;
    open += 1;
    most = Math.max(most, open);
    await tick(3);
    open -= 1;
    return connectWebsocket(...args);
  };
  const m = await started(ctx);
  await until(() => m.reconnecting.them, 3000, 'the first try after the start');
  most = 0;
  const first = tries;
  for (let i = 0; i < 3; i += 1) ctx.rec.startTranscripts(m).catch(() => {});
  await until(() => tries >= first + 4, 5000, 'more tries');
  assert.equal(most, 1, 'never two at once');
  assert.equal(ctx.rec.status, 'recording');
  await ctx.rec.stop();
  const atStop = tries;
  await tick(200); // four times the longest wait between tries
  assert.equal(tries, atStop, 'none after Stop');
  await ctx.rec.shutdown();
});

test('a second start says what is going on: starting, saving or already recording (REC-06, REC-07, REC-08)', async () => {
  const ctx = setup();
  assert.equal(ctx.rec.start({}).ok, true);
  const twice = ctx.rec.start({});
  assert.equal(twice.ok, false);
  assert.equal(twice.message, 'A recording is already starting.');
  await ctx.rec.startPromise;
  await tick(20);
  assert.equal(ctx.rec.start({}).message, 'A recording is already running.');
  FakeCaptureClient.hang.add('stop');
  const stopping = ctx.rec.stop();
  await tick(5);
  const during = ctx.rec.start({});
  assert.equal(during.status, 'stopping');
  assert.match(during.message, /still being saved/);
  await stopping;
  await ctx.rec.shutdown();
});

test('a meeting folder that cannot be written stops the capture and leaves the recorder ready (REC-31)', async () => {
  const ctx = setup();
  // A file named like the meetings folder, the way a ~/Call.md note would be.
  fs.rmdirSync(ctx.meetingsDir);
  fs.writeFileSync(ctx.meetingsDir, 'not a folder');
  ctx.rec.start({ title: 'Cannot write' });
  await ctx.rec.startPromise;
  const calls = FakeCaptureClient.instances[0].calls.map((c) => c[0]);
  assert.ok(calls.includes('start') && calls.includes('stop') && calls.includes('shutdown'), 'the capture that started is stopped again');
  assert.equal(ctx.rec.m, null);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(ctx.rec.lastError, `Call.md saves meetings in a folder at ${ctx.meetingsDir}, and a file has that name. Rename or move the file, then record again.`);
  assert.equal(openSockets(ctx.state).length, 0);
  fs.unlinkSync(ctx.meetingsDir);
  await started(ctx);
  assert.equal(ctx.rec.status, 'recording');
  await ctx.rec.shutdown();
});

test('VideoDB failing the capture session while starting calls the start off with the reason', async () => {
  const ctx = setup();
  let release;
  FakeCaptureClient.permissionGate = new Promise((r) => (release = r));
  ctx.rec.start({});
  await until(() => FakeCaptureClient.instances.length === 1, 1000, 'the capture client');
  ctx.state.sockets[0].push({ event: 'capture_session.failed', data: { error: { message: 'Upload token expired' } } });
  await ctx.rec.startPromise;
  release();
  assert.equal(ctx.rec.status, 'idle');
  assert.match(ctx.rec.lastError, /VideoDB stopped the recording before it started\. Upload token expired\./);
  assert.equal(flashed(ctx, /Upload token expired/).length, 1);
  await tick(20);
  assert.ok(!FakeCaptureClient.instances[0].calls.some((c) => c[0] === 'start'));
  await ctx.rec.shutdown();
});

test('Quit while starting cancels quietly and stops nothing else (REC-22)', async () => {
  const ctx = setup();
  let release;
  FakeCaptureClient.permissionGate = new Promise((r) => (release = r));
  ctx.rec.start({});
  await until(() => FakeCaptureClient.instances.length === 1, 1000, 'the capture client');
  await ctx.rec.shutdown();
  release();
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(flashed(ctx, /cancelled/).length, 0, 'no message while quitting');
  assert.ok(FakeCaptureClient.instances[0].calls.some((c) => c[0] === 'shutdown'));
});

// ------------------------------------------------------------------- stopping

test('a stop that cannot write its files still ends idle, and the next launch finishes the meeting once (REC-102, REC-158)', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Disk trouble' });
  say(m, 'me', 'Hello there.', 1, 2);
  await tick(20);
  fs.mkdirSync(path.join(m.dir, 'metrics.md')); // writing it fails, the way a full disk would
  const r = await ctx.rec.stop();
  assert.equal(r.ok, true);
  assert.equal(r.saved, false);
  assert.equal(r.dir, m.dir);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(ctx.rec.m, null);
  assert.deepEqual(store.readJson(path.join(ctx.dataDir, 'current.json')), {});
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).status, 'recording', 'left for the next launch to finish');
  await until(() => flashed(ctx, /couldn't be saved/).length, 20_000, 'the message'); // Windows calls a folder in the way held, so it is tried longer
  assert.equal(flashed(ctx, /couldn't be saved/).length, 1);
  assert.equal(ctx.rec.start({}).ok, true, 'a new recording can start');
  await ctx.rec.startPromise;
  await ctx.rec.shutdown();
  // Next launch, with the disk fixed.
  fs.rmdirSync(path.join(m.dir, 'metrics.md'));
  recorderDied(m.dir);
  const next = setup({ dataDir: ctx.dataDir });
  next.rec.resumeExportPolls();
  assert.equal(eventsOf(m).filter((e) => e.t === 'ended').length, 1, 'one "ended" per meeting');
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).status, 'processing');
  await next.rec.shutdown();
});

test('a second stop waits for the first and gets the same answer, with the folder (REC-98)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  const [a, b] = await Promise.all([ctx.rec.stop(), ctx.rec.stop()]);
  assert.equal(a, b);
  assert.equal(a.dir, m.dir);
  assert.equal(eventsOf(m).filter((e) => e.t === 'ended').length, 1);
  const third = await ctx.rec.stop();
  assert.equal(third.ok, false);
  assert.equal(third.message, 'Nothing is recording.');
  await ctx.rec.shutdown();
});

test('while saving, the status says so and the meeting is not shown as live (REC-98, CL-88)', async () => {
  const ctx = setup();
  await started(ctx);
  FakeCaptureClient.hang.add('stop');
  const stopping = ctx.rec.stop();
  await tick(5);
  const snap = ctx.rec.snapshot();
  assert.equal(snap.status, 'stopping');
  assert.equal(snap.meeting.stopping, true);
  assert.equal(snap.busy, true);
  assert.ok(snap.busy_with.includes('saving'));
  assert.equal((await ctx.rec.pause()).message, 'The recording is being saved.');
  await stopping;
  await ctx.rec.shutdown();
});

test('stop on a dead network closes the connections in parallel and caps every wait (REC-99)', async () => {
  const ctx = setup({ sdkOverrides: { pingable: true } });
  const m = await started(ctx);
  for (const ws of Object.values(m.sockets)) ws.close = () => new Promise(() => {}); // the other end never answers
  ctx.state.fail.stopTranscript = [];
  for (const s of [m.streams.me, m.streams.them]) s.stopTranscript = () => new Promise(() => {});
  const began = Date.now();
  const r = await ctx.rec.stop();
  const took = Date.now() - began;
  assert.equal(r.ok, true);
  assert.ok(took < 700, `stop took ${took} ms`);
  assert.ok(Object.values(m.sockets).every((ws) => ws._connection.terminated), 'connections that do not close are cut');
  await ctx.rec.shutdown();
});

test('the last words VideoDB finishes just after the capture stops are kept (REC-100)', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Last words' });
  const cap = FakeCaptureClient.instances[0];
  const stopSession = cap.stopSession.bind(cap);
  cap.stopSession = async () => {
    await stopSession();
    m.sockets.me.push({ channel: 'transcript', data: { text: "Great, I'll send the proposal", is_final: false } });
    setTimeout(() => say(m, 'me', "Great, I'll send the proposal by Friday.", 100, 3), 60);
  };
  await ctx.rec.stop('user');
  assert.match(fs.readFileSync(path.join(m.dir, 'transcript.md'), 'utf8'), /I'll send the proposal by Friday\./);
  await ctx.rec.shutdown();
});

// ------------------------------------------------- pause, resume and mute, quickly

test('resume, then mute the mic before the resume returns: the mic is never captured (REC-40)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  await ctx.rec.pause();
  FakeCaptureClient.delayMs = 40;
  const r = ctx.rec.resume();
  await tick(10);
  const mu = ctx.rec.setMuted('me', true);
  await Promise.all([r, mu]);
  await tick(20);
  const cap = FakeCaptureClient.instances[0];
  assert.deepEqual(m.muted, { me: true, them: false });
  assert.deepEqual(cap.capturing(), { mic: false, system_audio: true });
  assert.equal(ctx.rec.status, 'recording');
  await ctx.rec.shutdown();
});

test('mic muted, pause, then unmute before the pause returns: nothing is captured while paused (REC-41)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  await ctx.rec.setMuted('me', true);
  FakeCaptureClient.delayMs = 40;
  const p = ctx.rec.pause();
  await tick(10);
  const un = ctx.rec.setMuted('me', false);
  await Promise.all([p, un]);
  const cap = FakeCaptureClient.instances[0];
  assert.equal(ctx.rec.status, 'paused');
  assert.deepEqual(cap.capturing(), { mic: false, system_audio: false });
  await ctx.rec.resume();
  assert.deepEqual(cap.capturing(), { mic: true, system_audio: true }, 'the unmuted mic comes back on resume');
  assert.deepEqual(m.muted, { me: false, them: false });
  await ctx.rec.shutdown();
});

test('two quick presses of the record shortcut pause, then resume (REC-35, UI-11)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  FakeCaptureClient.delayMs = 40;
  // What the shortcut does (main.js, recordActionNow): pause while recording, resume while paused.
  const press = () => (ctx.rec.status === 'paused' ? ctx.rec.resume() : ctx.rec.pause());
  const a = press();
  await tick(10);
  const b = press();
  await Promise.all([a, b]);
  const kinds = eventsOf(m).map((e) => e.t).filter((t) => t === 'paused' || t === 'resumed');
  assert.deepEqual(kinds, ['paused', 'resumed']);
  assert.equal(ctx.rec.status, 'recording');
  assert.deepEqual(FakeCaptureClient.instances[0].capturing(), { mic: true, system_audio: true });
  await ctx.rec.shutdown();
});

test('pause, then stop right after: idle, and nothing written after "ended"', async () => {
  const ctx = setup();
  const m = await started(ctx);
  FakeCaptureClient.delayMs = 40;
  const p = ctx.rec.pause();
  await tick(10);
  await Promise.all([p, ctx.rec.stop('user')]);
  await tick(40);
  const kinds = eventsOf(m).map((e) => e.t);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(kinds[kinds.length - 1], 'ended');
  await ctx.rec.shutdown();
});

test('pause while paused and resume while recording say so (CL-30)', async () => {
  const ctx = setup();
  await started(ctx);
  assert.equal((await ctx.rec.resume()).message, 'Already recording.');
  await ctx.rec.pause();
  const again = await ctx.rec.pause();
  assert.equal(again.ok, false);
  assert.equal(again.message, 'Already paused.');
  await ctx.rec.shutdown();
});

test('a capture mute that fails puts the icon back, says why, and the events match (REC-42, UI-18)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  FakeCaptureClient.fail.pause = [new Error('device busy')];
  const r = await ctx.rec.setMuted('me', true);
  assert.equal(r.ok, false);
  assert.equal(r.message, 'Could not mute your microphone. Try again.');
  assert.deepEqual(m.muted, { me: false, them: false });
  assert.equal(flashed(ctx, /^Could not mute your microphone\. Try again\.$/).length, 1);
  const muted = eventsOf(m).filter((e) => e.t === 'muted').map((e) => e.muted);
  assert.deepEqual(muted, [true, false]);
  // The next try goes through.
  assert.equal((await ctx.rec.setMuted('me', true)).ok, true);
  assert.deepEqual(FakeCaptureClient.instances[0].capturing(), { mic: false, system_audio: true });
  await ctx.rec.shutdown();
});

test('a capture that stops answering times out, so pause cannot hang, and a second press is not a second pause (REC-74)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  FakeCaptureClient.hang.add('pause');
  const began = Date.now();
  const first = ctx.rec.pause();
  await tick(10);
  assert.equal((await ctx.rec.pause()).message, 'Already paused.');
  const r = await first;
  assert.ok(Date.now() - began < 1000);
  assert.equal(r.ok, false);
  assert.equal(r.message, 'Could not pause the recording. Try again.');
  assert.equal(ctx.rec.status, 'recording', 'shown as recording, as it is');
  assert.equal(m.paused, false);
  assert.deepEqual(eventsOf(m).map((e) => e.t).filter((t) => t === 'paused' || t === 'resumed'), ['paused', 'resumed']);
  await ctx.rec.shutdown();
});

// Every write of an event fails with this error (all of them, or the ones that match) until the returned release() is called.
function holdEvents(t, code, match = /./) {
  const calls = process.env.CALL_MD_MEETINGS_DIR; // of this test, with its one call
  const held = holdLog(t, () => {
    const ids = fs.readdirSync(calls).filter((name) => P.isMeetingId(name));
    return ids.length === 1 ? path.join(calls, ids[0]) : null;
  }, { code, match });
  return () => held.mock.restore();
}
const marksOf = (m) => eventsOf(m).filter((e) => ['paused', 'resumed', 'muted'].includes(e.t));

for (const code of ['EBUSY', 'ENOSPC']) {
  for (const what of ['mute', 'pause']) {
    test(`${what} stops the capture while events.jsonl cannot be written (${code}), and the mark is saved later with its own time`, async (t) => {
      const ctx = setup({ timing: { eventRetryMs: 20 } });
      const m = await started(ctx);
      const release = holdEvents(t, code);
      const press = () => (what === 'mute' ? ctx.rec.setMuted('me', true) : ctx.rec.pause());
      const at = Date.now();
      assert.equal((await press()).ok, true);
      const pressed = Date.now();
      const off = what === 'mute' ? { mic: false, system_audio: true } : { mic: false, system_audio: false };
      assert.deepEqual(FakeCaptureClient.instances[0].capturing(), off);
      assert.deepEqual([m.captureOn.me, m.captureOn.them], [off.mic, off.system_audio]);
      assert.equal(ctx.rec.snapshot().status, what === 'mute' ? 'recording' : 'paused');
      assert.equal(what === 'mute' ? m.muted.me : m.paused, true);
      assert.deepEqual(marksOf(m), []);
      await tick(60);
      // The other way round is kept behind it.
      assert.equal((await (what === 'mute' ? ctx.rec.setMuted('me', false) : ctx.rec.resume())).ok, true);
      assert.deepEqual(FakeCaptureClient.instances[0].capturing(), { mic: true, system_audio: true });
      release();
      await until(() => marksOf(m).length === 2, 1000, 'both marks');
      const [first, second] = marksOf(m);
      assert.deepEqual([first.t, second.t], what === 'mute' ? ['muted', 'muted'] : ['paused', 'resumed']);
      if (what === 'mute') assert.deepEqual([first.muted, second.muted], [true, false]);
      assert.ok(first.ts >= at && first.ts <= pressed, 'the time of the press, not of the write');
      assert.ok(second.ts >= first.ts + 50);
      assert.equal(ctx.logs.filter((l) => l.msg === 'events of the recording wait to be written').length, 1, 'said once');
      await ctx.rec.shutdown();
    });
  }
}

test('mute and pause tell the capture before they write any file', async (t) => {
  for (const what of ['mute', 'pause']) {
    const ctx = setup();
    await started(ctx);
    const asked = () => FakeCaptureClient.instances[0].calls.some((c) => c[0] === 'pause');
    const early = [];
    const mocks = ['appendFileSync', 'writeFileSync', 'renameSync'].map((name) => {
      const real = fs[name];
      return t.mock.method(fs, name, (file, ...rest) => {
        if (!asked()) early.push(`${name} ${path.basename(String(file))}`);
        return real(file, ...rest);
      });
    });
    await (what === 'mute' ? ctx.rec.setMuted('me', true) : ctx.rec.pause());
    for (const mock of mocks) mock.mock.restore();
    assert.ok(asked());
    assert.deepEqual(early, [], what);
    await ctx.rec.shutdown();
  }
});

test("Mute, Pause and Stop reach the capture before any write of Call.md's own, however it writes", async (t) => {
  for (const [press, command] of [[(rec) => rec.setMuted('me', true), 'pause'], [(rec) => rec.pause(), 'pause'], [(rec) => rec.stop('user'), 'stop']]) {
    const ctx = setup();
    const m = await started(ctx);
    say(m, 'them', 'The budget plan is ready.', 1, 2);
    await tick(20);
    const asked = () => FakeCaptureClient.instances[0].calls.some((c) => c[0] === command);
    const early = [];
    let later = 0;
    const writes = { openSync: ([, flags = 'r']) => flags !== 'r', mkdirSync: () => true, renameSync: () => true, writeFileSync: () => true, writeSync: () => true, appendFileSync: () => true, unlinkSync: () => true, rmdirSync: () => true, rmSync: () => true };
    const mocks = Object.entries(writes).map(([name, counts]) => {
      const real = fs[name];
      return t.mock.method(fs, name, (...args) => {
        if (!counts(args)) return real(...args);
        if (asked()) later++;
        else early.push(`${name} ${path.basename(String(args[0]))}`);
        return real(...args);
      });
    });
    await press(ctx.rec);
    for (const mock of mocks) mock.mock.restore();
    assert.ok(asked());
    assert.deepEqual(early, [], `before ${command}`);
    assert.ok(later > 0, 'the writes were seen');
    await ctx.rec.shutdown();
  }
});

test('The live transcript goes on while the log is held or gone: it is made from the lines Call.md has', async (t) => {
  const ctx = setup();
  const m = await started(ctx);
  const log = path.join(m.dir, 'events.jsonl');
  const text = () => fs.readFileSync(path.join(m.dir, 'transcript.md'), 'utf8');
  say(m, 'me', 'The first line.', 1, 2);
  await tick(20);
  await ctx.rec.tick(Date.now());
  assert.match(text(), /The first line/);
  say(m, 'them', 'The second line.', 4, 2);
  await tick(20);
  const read = fs.readFileSync;
  const held = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (path.basename(String(file)) === 'events.jsonl') throw Object.assign(new Error('held'), { code: 'EBUSY', syscall: 'open' });
    return read(file, ...args);
  });
  await ctx.rec.tick(Date.now());
  held.mock.restore();
  assert.match(text(), /The first line[^]*The second line/, 'held');
  fs.renameSync(log, `${log}.away`);
  say(m, 'me', 'The third line.', 8, 2);
  await tick(20);
  await ctx.rec.tick(Date.now());
  assert.match(text(), /The first line[^]*The second line[^]*The third line/, 'gone');
  await ctx.rec.shutdown();
});

test('Opening the call that is being recorded answers at once, and writes nothing into it', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Live call' });
  const before = fs.readdirSync(m.dir);
  const began = performance.now();
  const r = await ctx.rec.review(m.id, { open: false, spend: false });
  assert.ok(performance.now() - began < 500);
  assert.deepEqual([r.ok, r.live, r.title], [true, true, 'Live call']);
  assert.deepEqual(fs.readdirSync(m.dir), before);
  await ctx.rec.shutdown();
});

test('Stop and Quit leave in time while a disk operation never returns, and nothing says that the call was saved', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rec-')), wake = path.join(dataDir, 'wake');
  const flags = new Int32Array(new SharedArrayBuffer(4));
  const writes = new CallWrites({ dataDir, timing: { checkMs: 20, clearMs: 20 },
    test: { file: path.join(__dirname, 'thread-fakes.cjs'), flags, wake, block: 'metrics.md' } });
  onlyHeld(writes, flags);
  const ctx = setup({ dataDir, callWrites: writes, timing: { finishWaitMs: 50 } });
  t.after(async () => { fs.writeFileSync(wake, ''); await writes.close(5000); });
  await writes.start();
  assert.equal(writes.mode, 'thread');
  const m = await started(ctx);
  const file = path.join(m.dir, 'info.json');
  const stopping = performance.now();
  const stopped = await ctx.rec.stop('user');
  assert.ok(performance.now() - stopping < 2000);
  assert.equal(stopped.saved, false);
  assert.equal(ctx.rec.status, 'idle', 'Record works again');
  await until(() => writes.stuckCalls().length, 3000, 'given up');
  assert.deepEqual(ctx.rec.stuckCalls(), [m.id], 'an update waits for it');
  assert.ok(!ctx.rec.notReady().includes(m.id), 'waiting for it would never end');
  await until(() => flashed(ctx, /couldn't be saved/).length, 1000, 'the person is told');
  const quitting = performance.now();
  await ctx.rec.shutdown({ deadline: quitting + 4000 });
  assert.ok(performance.now() - quitting < 4500);
  assert.equal(writes.ended, false, 'the app then ends its own process');
  assert.deepEqual(ctx.rec.stuckCalls(), [m.id], 'still, when the update is about to go in');
  assert.equal(store.readJson(file).status, 'recording', 'so the next launch finishes it');
  assert.equal(eventsOf(m).filter((e) => e.t === 'ended').length, 1);
});

test('a recording started with the microphone off mutes it while the mark cannot be written', async (t) => {
  const ctx = setup({ timing: { eventRetryMs: 20 } });
  await ctx.rec.setMuted('me', true);
  const release = holdEvents(t, 'EBUSY', /"muted"/);
  const m = await started(ctx);
  assert.deepEqual(FakeCaptureClient.instances[0].capturing(), { mic: false, system_audio: true });
  assert.deepEqual(m.muted, { me: true, them: false });
  release();
  await until(() => marksOf(m).length === 1, 1000, 'the mark');
  assert.equal(eventsOf(m)[0].t, 'started');
  await ctx.rec.shutdown();
});

test('marks that wait are written at Stop, in order and before "ended"', async (t) => {
  const ctx = setup({ timing: { eventRetryMs: 60_000, eventStopMs: [100, 200, 200, 200] } });
  const m = await started(ctx);
  const release = holdEvents(t, 'EBUSY');
  await ctx.rec.setMuted('me', true);
  await tick(30);
  await ctx.rec.pause();
  // Still held when Stop is done with the capture and starts on the files.
  const settle = ctx.rec.teardown.bind(ctx.rec);
  ctx.rec.teardown = async (...args) => {
    await settle(...args);
    setTimeout(release, 50);
  };
  const r = await ctx.rec.stop('user');
  assert.equal(r.saved, true);
  const kinds = eventsOf(m).map((e) => e.t).filter((k) => ['muted', 'paused', 'ended'].includes(k));
  assert.deepEqual(kinds, ['muted', 'paused', 'ended']);
  const [muted, paused] = marksOf(m);
  assert.ok(paused.ts - muted.ts >= 25);
  await ctx.rec.shutdown();
});

test('marks that cannot be written even at Stop leave a warning, and nothing is written once Call.md quits', async (t) => {
  const ctx = setup({ timing: { eventRetryMs: 10, eventStopMs: [5, 5] } });
  const m = await started(ctx);
  const release = holdEvents(t, 'EBUSY');
  await ctx.rec.setMuted('me', true);
  say(m, 'them', 'The merger is confidential.', 1, 2);
  await tick(20);
  const r = await ctx.rec.stop('user');
  assert.equal(r.saved, false);
  assert.equal(ctx.rec.status, 'idle');
  const [line] = ctx.logs.filter((l) => l.msg === 'events of the recording could not be written');
  const { kinds } = line;
  assert.deepEqual(line, { level: 'warn', msg: 'events of the recording could not be written', count: line.count, kinds });
  assert.deepEqual([kinds.muted, kinds.transcript, kinds.ended], [1, 1, 1]);
  assert.equal(Object.values(kinds).reduce((sum, n) => sum + n, 0), line.count);
  assert.doesNotMatch(JSON.stringify(ctx.logs), /merger|confidential/, 'never what was said');
  await ctx.rec.shutdown();
  release();
  const size = fs.statSync(path.join(m.dir, 'events.jsonl')).size;
  await tick(60);
  assert.equal(fs.statSync(path.join(m.dir, 'events.jsonl')).size, size);
});

test('a mark after a line that was cut short by a full disk is still read', async (t) => {
  const ctx = setup({ timing: { eventRetryMs: 20 } });
  const m = await started(ctx);
  const cut = holdLog(t, () => m.dir, { code: 'ENOSPC', cut: 12 });
  await ctx.rec.setMuted('me', true);
  cut.mock.restore();
  await until(() => marksOf(m).length === 1, 1000, 'the mark');
  await ctx.rec.shutdown();
});

test('a mark after a line that was cut short is still read when the disk stays full for more than one try', async (t) => {
  const ctx = setup({ timing: { eventRetryMs: 20 } });
  const m = await started(ctx);
  const cut = holdLog(t, () => m.dir, { code: 'ENOSPC', cut: 12 });
  await ctx.rec.setMuted('me', true);
  await until(() => cut.mock.callCount() >= 3, 1000, 'two more tries');
  cut.mock.restore();
  await until(() => marksOf(m).length === 1, 1000, 'the mark');
  await ctx.rec.shutdown();
  assert.equal(marksOf(m).length, 1, 'once');
});

test('a mark that lacks only its line break in the log counts as written, is there once, and the line break follows', async (t) => {
  const ctx = setup({ timing: { eventRetryMs: 20 } });
  const m = await started(ctx), file = path.join(m.dir, 'events.jsonl');
  const cut = holdLog(t, () => m.dir, { code: 'ENOSPC', cut: -1 });
  await ctx.rec.setMuted('me', true);
  assert.ok(!fs.readFileSync(file, 'utf8').endsWith('\n'));
  cut.mock.restore();
  await until(() => fs.readFileSync(file, 'utf8').endsWith('\n'), 1000, 'the line break');
  assert.equal(marksOf(m).length, 1);
  assert.equal((await ctx.rec.stop('user')).saved, true);
  assert.equal(marksOf(m).length, 1);
  await ctx.rec.shutdown();
});

for (const [what, prepare, press, shown] of [
  ['unmute', (rec) => rec.setMuted('me', true), (rec) => rec.setMuted('me', false), (rec) => rec.m.muted.me],
  ['resume', (rec) => rec.pause(), (rec) => rec.resume(), (rec) => rec.m.paused],
]) {
  test(`${what} that gets no answer stays off: the tracks are stopped again, since the capture may have turned them on`, async () => {
    const ctx = setup();
    const m = await started(ctx);
    await prepare(ctx.rec);
    FakeCaptureClient.hang.add('resume');
    const r = await press(ctx.rec);
    assert.equal(r.ok, false);
    assert.match(r.message, new RegExp(`^Could not ${what} `));
    assert.equal(shown(ctx.rec), true);
    assert.equal(FakeCaptureClient.instances[0].capturing().mic, false);
    assert.equal(m.captureOn.me, false);
    FakeCaptureClient.hang.delete('resume');
    assert.equal((await press(ctx.rec)).ok, true, 'the next try goes through');
    assert.equal(FakeCaptureClient.instances[0].capturing().mic, true);
    await ctx.rec.shutdown();
  });

  test(`${what} and the stop after it both unanswered: the controls show the side as recorded, and the next press stops it`, async () => {
    const ctx = setup();
    const m = await started(ctx);
    await prepare(ctx.rec);
    FakeCaptureClient.hang.add('resume');
    FakeCaptureClient.hang.add('pause');
    await press(ctx.rec);
    assert.equal(shown(ctx.rec), false);
    assert.equal(m.captureOn.me, true);
    assert.match(ctx.ui.flashes.pop().text, what === 'unmute' ? /^Could not mute your microphone/ : /^Could not pause the recording/);
    FakeCaptureClient.hang.clear();
    assert.equal((await prepare(ctx.rec)).ok, true);
    assert.equal(shown(ctx.rec), true);
    assert.equal(FakeCaptureClient.instances[0].capturing().mic, false);
    await ctx.rec.shutdown();
  });
}

test('a capture that starts again while no file can be written still leaves a muted side out', async (t) => {
  const ctx = setup({ timing: { eventRetryMs: 20 } });
  const m = await started(ctx);
  await ctx.rec.setMuted('me', true);
  const release = holdEvents(t, 'EBUSY');
  FakeCaptureClient.local = true; // the new process records into a file, so info.json changes too
  const save = Gate.replace;
  let refused = 0;
  const held = t.mock.method(Gate, 'replace', (c, file, ...rest) => {
    if (c.id !== m.id || path.basename(file) !== 'info.json') return save(c, file, ...rest);
    refused += 1;
    throw Object.assign(new Error('held'), { code: 'EBUSY' });
  });
  FakeCaptureClient.instances[0].crash();
  await until(() => flashed(ctx, /running again/).length === 1, 1000, 'the restarted capture');
  assert.deepEqual(FakeCaptureClient.instances[1].capturing(), { mic: false, system_audio: true });
  assert.equal(m.info.capture_local, true);
  assert.ok(refused > 0, 'the record was held');
  held.mock.restore();
  release();
  await until(() => eventsOf(m).some((e) => e.message === CAPTURE_UP_NOTICE), 1000, 'the notice');
  await ctx.rec.shutdown();
});

test('resuming with both sides muted says nothing is being recorded (UI-17)', async () => {
  const ctx = setup();
  await started(ctx);
  await ctx.rec.pause();
  await ctx.rec.setMuted('me', true);
  await ctx.rec.setMuted('them', true);
  assert.equal(ctx.ui.flashes.filter((f) => f.tag === 'Muted').length, 0, 'muting while paused is no news');
  await ctx.rec.resume();
  assert.equal(ctx.ui.flashes.filter((f) => f.tag === 'Muted').length, 1);
  await ctx.rec.shutdown();
});

test('mute or pause while the first transcript start is still on its way: it is stopped once it lands (REC-27)', async () => {
  for (const action of ['mute', 'pause']) {
    let release;
    const gate = new Promise((r) => (release = r));
    const ctx = setup();
    const mic = ctx.state.stream('rts-mic', 'mic:default');
    const sys = ctx.state.stream('rts-sys', 'system_audio:default');
    const startMic = mic.startTranscript;
    let slowed = false;
    mic.startTranscript = async (ws) => {
      if (!slowed) {
        slowed = true;
        await gate;
      }
      return startMic(ws);
    };
    ctx.state.rtstreams = [mic, sys];
    const m = await started(ctx);
    if (action === 'mute') await ctx.rec.setMuted('me', true);
    else await ctx.rec.pause();
    release();
    await until(() => ctx.state.transcriptStops.some((s) => s.id === 'rts-mic'), 1000, 'the mic transcript stop');
    await settled(m);
    assert.equal(m.transcribing.me, false, `${action}: off while ${action === 'mute' ? 'muted' : 'paused'}`);
    const before = ctx.state.transcripts.filter((t) => t.id === 'rts-mic').length;
    if (action === 'mute') await ctx.rec.setMuted('me', false);
    else await ctx.rec.resume();
    await settled(m);
    assert.equal(m.transcribing.me, true);
    assert.equal(ctx.state.transcripts.filter((t) => t.id === 'rts-mic').length, before + 1, 'started again after');
    await ctx.rec.shutdown();
  }
});

// -------------------------------------------- live connections and the transcript

test('a transcript connection that drops reconnects every time, and the user hears only about a long outage (REC-48, REC-49)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  const first = m.sockets.me;
  await first.close();
  await until(() => m.sockets.me !== first && !m.socketDown.me, 1000, 'the first reconnect');
  await settled(m);
  assert.equal(ctx.state.transcripts.filter((t) => t.id === 'rts-mic').pop().wsId, m.sockets.me.connectionId);
  // A second drop, much later, reconnects too; for a while VideoDB does not answer.
  ctx.state.fail.connectWebsocket = [new Error('offline'), new Error('offline'), new Error('offline')];
  const second = m.sockets.me;
  await second.close();
  await tick(80);
  await ctx.rec.tick();
  assert.equal(flashed(ctx, /^Live transcript paused, reconnecting…$/).length, 1);
  await until(() => m.sockets.me !== second && !m.socketDown.me, 2000, 'the second reconnect');
  await settled(m);
  assert.equal(flashed(ctx, /^The live transcript is back\.$/).length, 1);
  assert.equal(m.transcribing.me, true);
  assert.equal(ctx.state.transcripts.filter((t) => t.id === 'rts-mic').pop().wsId, m.sockets.me.connectionId);
  // Lines on the new connection arrive.
  say(m, 'me', 'Still here.', 30, 2);
  await tick(20);
  assert.ok(eventsOf(m).some((e) => e.text === 'Still here.'));
  // Muted, dropped, unmuted: the transcript starts on the new connection.
  await ctx.rec.setMuted('them', true);
  await settled(m);
  const them = m.sockets.them;
  await them.close();
  await until(() => m.sockets.them !== them && !m.socketDown.them, 1000, 'the reconnect while muted');
  await ctx.rec.setMuted('them', false);
  await settled(m);
  assert.equal(ctx.state.transcripts.filter((t) => t.id === 'rts-sys').pop().wsId, m.sockets.them.connectionId);
  await ctx.rec.shutdown();
});

test('the session connection is reconnected, and VideoDB is asked about the session from then on (REC-52)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  const session = m.sockets.session;
  await session.close();
  await until(() => m.sockets.session !== session, 1000, 'the session reconnect');
  ctx.state.sessionStatus = 'failed';
  await tick(40);
  await ctx.rec.tick();
  await until(() => ctx.rec.status === 'idle', 1000, 'the stop after the failed session');
  assert.equal(eventsOf(m).find((e) => e.t === 'ended').reason, 'failed');
  assert.equal(flashed(ctx, /VideoDB stopped the recording/).length, 1);
  await ctx.rec.shutdown();
});

test('lines spoken while the connection was down are filled in from VideoDB, once (REC-51)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  say(m, 'me', 'Before the drop.', 1, 2);
  await tick(20);
  const t0 = m.startedAt;
  ctx.state.fail.connectWebsocket = [new Error('offline')];
  ctx.state.storedTranscript['rts-mic'] = {
    transcription: [
      { text: 'Before the drop.', start: (t0 + 1000) / 1000, end: (t0 + 3000) / 1000 },
      { text: 'Said while the connection was down.', start: (Date.now() + 5) / 1000, end: (Date.now() + 2000) / 1000 },
    ],
  };
  await m.sockets.me.close();
  await until(() => !m.socketDown.me && m.gaps.length && m.gaps[0].filled, 2000, 'the backfill');
  const lines = eventsOf(m).filter((e) => e.t === 'transcript').map((e) => e.text);
  assert.deepEqual(lines, ['Before the drop.', 'Said while the connection was down.']);
  assert.equal(eventsOf(m).find((e) => e.text === 'Said while the connection was down.').backfill, true);
  assert.ok(ctx.state.transcriptQueries.length >= 1);
  await ctx.rec.shutdown();
});

test('a connection that stops answering pings is replaced (REC-50)', async () => {
  const ctx = setup({ sdkOverrides: { pingable: true } });
  const m = await started(ctx);
  const ws = m.sockets.me;
  await until(() => m.heartbeats.me && m.heartbeats.me.pongs > 0, 1000, 'a first pong');
  ws._connection.answerPings = false; // half-open after a wifi switch
  await until(() => m.sockets.me !== ws && !m.socketDown.me, 2000, 'the replacement connection');
  assert.equal(ws._connection.terminated, true);
  await settled(m);
  assert.equal(m.transcribing.me, true);
  await ctx.rec.shutdown();
});

test('without pings, a side that says nothing for long while it is heard gets a new connection', async () => {
  const ctx = setup();
  const m = await started(ctx);
  const ws = m.sockets.them;
  m.lastMessageAt.them = Date.now() - 1000;
  await ctx.rec.tick();
  await until(() => m.sockets.them !== ws && !m.socketDown.them, 1000, 'the new connection');
  // A muted side is quiet on purpose: no new connection.
  await ctx.rec.setMuted('me', true);
  const me = m.sockets.me;
  m.lastMessageAt.me = Date.now() - 1000;
  await ctx.rec.tick();
  await tick(40);
  assert.equal(m.sockets.me, me);
  await ctx.rec.shutdown();
});

test('waking from sleep restarts the clock and opens new connections at once (REC-71)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  const before = { ...m.sockets };
  ctx.rec.onSleep();
  const frozen = m.clock.elapsedMs();
  await tick(30);
  assert.equal(m.clock.elapsedMs(), frozen, 'the clock stops while asleep');
  m.sleptAt = Date.now() - 60_000;
  ctx.rec.onWake();
  await until(() => ['session', 'me', 'them'].every((k) => m.sockets[k] !== before[k] && !m.socketDown[k]), 1000, 'new connections');
  assert.ok(m.clock.elapsedMs() >= frozen);
  await tick(10);
  assert.ok(m.clock.elapsedMs() > frozen, 'the clock runs again');
  await ctx.rec.shutdown();
});

test('the same final line sent twice is kept once, and early stamps are never negative (REC-57, REC-60)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  m.startedAt -= 10_000; // a meeting ten seconds in
  const t0 = m.startedAt;
  const msg = (text, s, e) => ({ channel: 'transcript', data: { text, is_final: true, start: s, end: e } });
  m.sockets.me.push(msg('First thing.', t0 + 5000, t0 + 7000));
  m.sockets.me.push(msg('First thing.', t0 + 5000, t0 + 7000));
  m.sockets.me.push(msg('Early stamp.', t0 - 3000, t0 - 1000));
  m.sockets.them.push({ channel: 'transcript', data: { text: 'No stamp at all here.', is_final: true } });
  await tick(30);
  assert.equal(eventsOf(m).filter((e) => e.text === 'First thing.').length, 1);
  assert.equal(m.segments.filter((s) => s.text === 'First thing.').length, 1);
  const early = m.segments.find((s) => s.text === 'Early stamp.');
  assert.ok(early.start >= 0 && early.end >= early.start);
  const none = m.segments.find((s) => s.text === 'No stamp at all here.');
  assert.ok(none.end - none.start > 1, 'a line without times keeps an estimated length');
  await ctx.rec.shutdown();
});

test('with a language set, the start is retried in that language before falling back, and the fallback is said (REC-44, REC-45, REC-46)', async () => {
  let answers = [];
  const ctx = setup({ fetchImpl: async () => answers.shift() || { ok: true, status: 200, json: async () => ({ success: true }) } });
  patchSettings(ctx.settingsFile, { language: 'hi' });
  // VideoDB says success: false twice, then starts: no fallback.
  answers = [
    { ok: true, status: 200, json: async () => ({ success: false, message: 'not ready' }) },
    { ok: true, status: 200, json: async () => ({ success: false, message: 'not ready' }) },
  ];
  const m = await started(ctx);
  await settled(m);
  assert.deepEqual(ctx.state.transcripts, [], 'no start in the default language');
  assert.ok(ctx.fetches.every((f) => f.body.language_code === 'hi'));
  assert.deepEqual(m.transcribing, { me: true, them: true });
  // Three refusals in Hindi on unmute: the default language is used, and the controls say so.
  await ctx.rec.setMuted('them', true);
  await settled(m);
  const refuse = { ok: false, status: 400, json: async () => ({ success: false, message: 'stream not active' }) };
  answers = [refuse, refuse, refuse];
  await ctx.rec.setMuted('them', false);
  await settled(m);
  assert.equal(m.transcribing.them, true);
  const last = ctx.fetches[ctx.fetches.length - 1];
  assert.match(last.url, /rts-sys/);
  assert.equal(last.body.language_code, undefined, 'Automatic: no language');
  assert.equal(last.body.model_name, 'pro', 'pro finds the language itself');
  assert.equal(last.body.speaker_labels, true);
  assert.equal(flashed(ctx, /^Couldn't start in Hindi; using Automatic\.$/).length, 1);
  await ctx.rec.shutdown();
});

test('transcripts ask for pro on both sides and speaker labels on the other side only; names off asks for none', async () => {
  const ctx = setup();
  const m = await started(ctx);
  await settled(m);
  const byId = Object.fromEntries(ctx.state.transcripts.map((t) => [t.id, t]));
  assert.deepEqual(byId['rts-mic'], { id: 'rts-mic', wsId: m.sockets.me.connectionId, model: 'pro' });
  assert.deepEqual(byId['rts-sys'], { id: 'rts-sys', wsId: m.sockets.them.connectionId, model: 'pro', labels: true });
  assert.deepEqual(m.labelled, { me: false, them: true });
  assert.deepEqual(m.transcriptRun, { me: 1, them: 1 });
  patchSettings(ctx.settingsFile, { speaker_names: false });
  await ctx.rec.setMuted('them', true);
  await settled(m);
  await ctx.rec.setMuted('them', false);
  await settled(m);
  assert.deepEqual(ctx.state.transcripts.at(-1), { id: 'rts-sys', wsId: m.sockets.them.connectionId, model: 'pro' });
  assert.equal(m.transcriptRun.them, 2, 'each start is a new run: speaker letters start again');
  await ctx.rec.shutdown();
});

test('a language pro does not support uses the standard model, which cannot label it: no labels asked', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { language: 'pl' });
  const m = await started(ctx);
  await settled(m);
  assert.deepEqual(ctx.state.transcripts.filter((t) => t.id === 'rts-sys'), [{ id: 'rts-sys', wsId: m.sockets.them.connectionId, language: 'pl' }]);
  await ctx.rec.shutdown();
});

test('speaker labels VideoDB refuses are dropped at once for the meeting, and the language is kept', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { language: 'hi' });
  ctx.state.refuseTranscript = (body) => (body.speaker_labels ? "speaker_labels with language_code 'hi' needs model_name='pro'" : null);
  const m = await started(ctx);
  await settled(m);
  assert.deepEqual(ctx.state.transcripts.filter((t) => t.id === 'rts-sys'), [{ id: 'rts-sys', wsId: m.sockets.them.connectionId, model: 'pro', language: 'hi' }]);
  assert.ok(!m.languageFallback, 'the language was not given up');
  assert.equal(m.transcriptDrop.labels, true);
  assert.deepEqual(m.labelled, { me: false, them: false });
  assert.equal(flashed(ctx, /could not start/).length, 0, 'nothing to tell the user');
  await ctx.rec.shutdown();
});

test('a transcript VideoDB says is running but never starts is started again, at most a few times', async () => {
  const ctx = setup({ timing: { silentSocketMs: Infinity, transcriptStartWaitMs: 1000, transcriptRestarts: 2 } });
  ctx.state.silentStarts = true;
  const m = await started(ctx);
  await settled(m);
  const starts = () => ctx.state.transcripts.filter((t) => t.id === 'rts-sys').length;
  assert.equal(starts(), 1);
  for (let i = 1; i <= 4; i += 1) {
    await ctx.rec.tick(Date.now() + i * 2000);
    await settled(m);
  }
  assert.equal(starts(), 3, 'started again twice, then left alone');
  assert.ok(ctx.state.transcriptStops.some((s) => s.id === 'rts-sys'));
  assert.equal(ctx.logs.filter((l) => l.msg === 'live transcript never started, starting it again' && l.side === 'them').length, 2);
  await ctx.rec.shutdown();
});

test('speaker letters become people; the pro text model names them every 45 s; your rename wins and is saved', async () => {
  const ctx = setup({ timing: { silentSocketMs: Infinity } });
  const m = await started(ctx, { title: 'Budget sync' });
  await settled(m);
  const t0 = m.startedAt;
  const say = (speaker, text, s) => m.sockets.them.push({ channel: 'transcript', data: { text, is_final: true, start: (t0 + s * 1000) / 1000, end: (t0 + s * 1000 + 3000) / 1000, speaker } });
  m.sockets.them.push({ channel: 'transcript', data: { text: 'Hi every', is_final: false, start: t0 / 1000 } });
  say('A', 'Hi everyone, Ada here.', 1);
  say('B', 'Thanks Priya, the budget plan is almost ready.', 5);
  await tick(30);
  const caps = ctx.ui.captions.filter((c) => c.src === 'them');
  assert.equal(caps[0].who, undefined, 'a line still being spoken has no speaker yet');
  assert.equal(caps[0].labelled, true);
  assert.equal(caps.at(-1).who, '1B');
  assert.deepEqual(ctx.rec.peopleView().map((p) => p.label), ['Speaker A', 'Speaker B']);
  ctx.state.generateReply = (prompt, model) => {
    assert.equal(model, 'pro');
    assert.match(prompt, /Speaker 1A: Hi everyone, Ada here\./);
    return JSON.stringify({ names: [{ speaker: '1A', name: 'Ada', quote: 'Ada here', sure: 'high' }, { speaker: '1B', name: 'Priya', quote: 'not said', sure: 'high' }] });
  };
  await ctx.rec.tick(Date.now() + 60_000);
  await m.people.job;
  assert.deepEqual(ctx.rec.peopleView().map((p) => p.label), ['Ada', 'Speaker B'], 'a quote not in the call is not used');
  assert.equal(ctx.state.generated.length, 1);
  await ctx.rec.tick(Date.now() + 70_000);
  assert.equal(ctx.state.generated.length, 1, 'no new lines: no new look');
  assert.deepEqual(ctx.rec.renameSpeaker('1B', 'Dana'), { ok: true });
  assert.deepEqual(ctx.rec.renameSpeaker('1B', '!!!'), { ok: false });
  const named = eventsOf(m).filter((e) => e.t === 'speaker');
  assert.deepEqual(named.map((e) => [e.who, e.name, e.by]), [['1A', 'Ada', 'ai'], ['1B', 'Dana', 'you']]);
  assert.ok(!ctx.logs.some((l) => JSON.stringify(l).includes('Dana')), 'names never go into the log');
  await ctx.rec.shutdown();
});

test('a moment pinned from the live transcript is kept with the call, its time and words, and never its words in the log', async () => {
  const ctx = setup({ timing: { silentSocketMs: Infinity } });
  const m = await started(ctx, { title: 'Budget sync' });
  await settled(m);
  assert.deepEqual(ctx.rec.pin({ atMs: 192_449, src: 'them', who: '1A', text: '  Our budget is   fifty thousand. ' }), { ok: true, atSec: 192.4 });
  assert.deepEqual(ctx.rec.pin({ atMs: 5000, src: 'me', who: '1A', text: 'Noted.' }), { ok: true, atSec: 5 });
  assert.deepEqual(ctx.rec.pin({ atMs: 5000, src: 'me', text: '   ' }), { ok: false });
  assert.deepEqual(ctx.rec.pin({ atMs: NaN, src: 'me', text: 'x' }), { ok: false });
  const pins = eventsOf(m).filter((e) => e.t === 'pin');
  assert.deepEqual(pins.map(({ at_sec, src, who, text }) => ({ at_sec, src, who, text })), [
    { at_sec: 192.4, src: 'them', who: '1A', text: 'Our budget is fifty thousand.' },
    { at_sec: 5, src: 'me', who: undefined, text: 'Noted.' },
  ]);
  // Unpinned (a second click in the popped-out transcript): an unpin event with the same time and words.
  assert.deepEqual(ctx.rec.unpin({ atMs: 5000, src: 'me', text: ' Noted. ' }), { ok: true, atSec: 5 });
  assert.deepEqual(ctx.rec.unpin({ atMs: 5000, src: 'me', text: '' }), { ok: false });
  assert.deepEqual(eventsOf(m).filter((e) => e.t === 'unpin').map(({ at_sec, src, text }) => ({ at_sec, src, text })), [{ at_sec: 5, src: 'me', text: 'Noted.' }]);
  assert.ok(!ctx.logs.some((l) => JSON.stringify(l).includes('fifty')), 'the words never go into the log');
  await ctx.rec.shutdown();
  assert.deepEqual(ctx.rec.pin({ atMs: 1000, src: 'me', text: 'After.' }), { ok: false }, 'nothing to pin once the recording is over');
  assert.deepEqual(ctx.rec.unpin({ atMs: 5000, src: 'me', text: 'Noted.' }), { ok: false });
});

test('a language request that hangs times out and is tried again', async () => {
  let calls = 0;
  const ctx = setup({
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Promise(() => {});
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    },
  });
  patchSettings(ctx.settingsFile, { language: 'hi' });
  ctx.rec.t.languageStartMs = 50;
  const m = await started(ctx);
  await settled(m);
  assert.deepEqual(m.transcribing, { me: true, them: true });
  assert.equal(calls, 3, 'the hung request was given up and sent again');
  assert.deepEqual(ctx.state.transcripts, [], 'still in Hindi');
  await ctx.rec.shutdown();
});

test('a transcript start refused with 401 is not repeated, even by the options loop', async () => {
  const ctx = setup();
  const m = await started(ctx);
  await ctx.rec.setMuted('me', true);
  await settled(m);
  let attempts = 0;
  ctx.state.startTranscriptOn = async () => { attempts++; throw authError(); };
  await ctx.rec.setMuted('me', false);
  await settled(m);
  assert.equal(attempts, 1);
  assert.equal(m.transcribing.me, false);
  await ctx.rec.shutdown();
});

test('401 never repeats createEvent or createAlert', async () => {
  for (const operation of ['createEvent', 'createAlert']) {
    const ctx = setup();
    const m = await started(ctx);
    let writes = 0;
    const original = ctx.rec.newClient.bind(ctx.rec);
    const wrap = (client) => {
      client[operation] = async () => { writes++; throw authError(); };
      return client;
    };
    wrap(m.vdb);
    ctx.rec.newClient = (key) => wrap(original(key));
    ctx.auth.credential = async ({ refresh } = {}) => refresh ? 'renewed' : 'key-123';
    await assert.rejects(ctx.rec.watch({ prompt: 'Watch for questions' }), { name: 'AuthenticationError' });
    assert.equal(writes, 1);
    await ctx.rec.shutdown();
  }
});

test('staggered read failures share a renewal and a second 401 ends the read', async () => {
  const ctx = setup();
  const m = await started(ctx);
  let renewals = 0;
  ctx.auth.credential = async ({ refresh } = {}) => {
    if (refresh) renewals++;
    return renewals ? 'renewed' : 'key-123';
  };
  const late = Promise.withResolvers();
  const old = m.vdb;
  let calls = 0;
  const read = ctx.rec.vdbRead(m, async () => {
    calls++;
    if (m.vdb === old) return late.promise;
    return true;
  });
  let attempts = 0;
  await assert.rejects(ctx.rec.vdbRead(m, async () => { attempts++; throw authError(); }));
  assert.equal(attempts, 2);
  late.reject(authError());
  assert.equal(await read, true);
  assert.equal(calls, 2);
  assert.equal(renewals, 1);
  await ctx.rec.shutdown();
});

test('OAuth expiry during capture renews captions and saves the recording with a new upload credential (REC-82)', async (t) => {
  const { Auth } = require('../lib/auth');
  const ctx = setup({ sdkOverrides: { freshTokens: true } });
  FakeCaptureClient.local = true;
  const issuer = 'https://console.example';
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  let saved = { issuer, client_id: 'desktop', access_token: 'initial', refresh_token: 'first', expires_at: now + 3600000 };
  let rotations = 0;
  ctx.rec.d.auth = new Auth({
    load: () => saved, save: (v) => { saved = v; }, clear: () => { saved = null; },
    getSettings: () => ({ auth: { issuer } }), log: () => {},
    fetch: async (url) => {
      if (url === issuer + '/oauth/token') {
        rotations++;
        return Response.json({ access_token: 'renewed', refresh_token: 'second', expires_in: 3600 });
      }
      return Response.json({ issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token' });
    },
  });
  // Keep the test identity in sync with the rotating OAuth session.
  ctx.rec.pages.auth.pageOwner = (key = saved.access_token) => key === saved.access_token ? 'owner-a' : null;
  const issued = [];
  const fetch = ctx.rec.d.fetch;
  let renewedTranscript = false;
  ctx.rec.d.fetch = async (url, init) => {
    if (url.endsWith('/rts-mic/transcription') && rotations) {
      renewedTranscript = init.headers['x-access-token'] === saved.access_token;
    }
    return fetch(url, init);
  };
  const connect = ctx.rec.d.sdk.connect;
  ctx.rec.d.sdk.connect = (opts) => ({
    ...connect(opts),
    generateClientToken: async (...args) => {
      issued.push([opts.apiKey, args[0]]);
      return ctx.conn.generateClientToken(...args);
    },
  });
  const m = await started(ctx);
  const c = FakeCaptureClient.instances[0];
  assert.ok(c.options.sessionToken && c.options.sessionToken !== saved.access_token);
  say(m, 'me', 'Before expiry');
  t.mock.timers.tick(3601000);
  const first = m.sockets.me;
  await first.close();
  await until(() => m.sockets.me !== first && !m.socketDown.me, 1000, 'caption reconnect');
  await settled(m);
  assert.ok(renewedTranscript, 'the microphone transcript request used the rotated access header');
  assert.equal(m.transcribing.me, true);
  assert.equal(ctx.state.transcripts.filter((tr) => tr.id === 'rts-mic').at(-1).wsId, m.sockets.me.connectionId);
  say(m, 'me', 'After expiry', 3602);
  await tick(20);
  assert.ok(ctx.ui.captions.some((line) => line.text === 'After expiry'));
  assert.equal((await ctx.rec.stop()).ok, true);
  c.fileReady({ durationSeconds: 3610 });
  await until(() => c.calls.some((x) => x[1] === 'relayRecording'), 1000, 'upload');
  assert.deepEqual(issued[0], ['initial', 21600]);
  assert.deepEqual(issued.at(-1), ['renewed', 21600]);
  assert.notEqual(c.calls.find((x) => x[1] === 'relayRecording')[2].uploadToken, c.options.sessionToken);
  c.delivered({ videoId: 'saved', playerUrl: 'https://console.example/player' });
  await until(() => store.readJson(path.join(m.dir, 'info.json')).export.video_id === 'saved');
  assert.match(fs.readFileSync(path.join(m.dir, 'transcript.md'), 'utf8'), /Before expiry[\s\S]*After expiry/);
  assert.equal(rotations, 1);
  await ctx.rec.shutdown();
});

test('a second audio stream that opens late is picked up (REC-25), and one missing stream is said on the controls (REC-24)', async () => {
  const ctx = setup();
  const mic = ctx.state.stream('rts-mic', 'mic:default');
  const sys = ctx.state.stream('rts-sys', 'system_audio:default');
  let calls = 0;
  ctx.state.rtstreams = () => {
    calls += 1;
    return calls < 12 ? [mic] : [mic, sys];
  };
  const m = await started(ctx);
  await until(() => m.streams.me && !m.streams.them && m.transcribing.me, 1000, 'the mic alone');
  assert.equal(flashed(ctx, /^Only you are transcribed/).length, 1);
  await until(() => m.streams.them, 2000, 'the late stream');
  await settled(m);
  assert.equal(m.transcribing.them, true);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).rtstreams.them, 'rts-sys');
  assert.equal(flashed(ctx, /Both sides are transcribed now/).length, 1);
  await ctx.rec.shutdown();
});

test('when the audio streams never open, the controls say once that the live transcript is late (REC-23)', async () => {
  const ctx = setup({ sdkOverrides: { rtstreams: [] }, timing: { lateLiveMs: 300 } });
  const m = await started(ctx);
  await until(() => ctx.logs.some((l) => l.msg === 'the audio streams did not open'), 3000, 'the end of the search');
  await until(() => m.clock.elapsedMs() >= 300, 3000, 'the time');
  await ctx.rec.tick();
  await ctx.rec.tick();
  assert.equal(flashed(ctx, /^Live transcript is starting late\. Still recording\.$/).length, 1);
  assert.equal(flashed(ctx, /not available/).length, 0);
  assert.equal(ctx.rec.status, 'recording', 'the recording carries on');
  assert.ok(eventsOf(m).some((e) => e.t === 'notice' && /starting late/.test(e.message)));
  await ctx.rec.shutdown();
});

/** A call whose streams are not there, with the waits between the later looks noted. at(): lets them come. */
async function withoutStreams({ instant = false, timing = {} } = {}) {
  const waits = timing.streamAgainMs || [31, 62, 93];
  const ctx = setup({ timing: { streamWaitMs: 60, streamSettleMs: 20, lateStreamPollMs: 5, streamAgainMs: waits, ...timing } });
  FakeCaptureClient.instant = instant;
  if (instant) FakeCaptureClient.liveMode = 'unavailable';
  const all = [ctx.state.stream('rts-mic', 'mic:default'), ctx.state.stream('rts-sys', 'system_audio:default')];
  ctx.state.rtstreams = () => (ctx.there ? all : []);
  ctx.waits = [];
  const pauseFor = ctx.rec.pauseFor;
  ctx.rec.pauseFor = function noted(m, ms, hold) {
    if (waits.includes(ms)) ctx.waits.push(ms);
    return pauseFor.call(this, m, ms, hold);
  };
  ctx.begun = 0;
  const begin = ctx.rec.beginTranscripts;
  ctx.rec.beginTranscripts = function counted(...args) {
    ctx.begun += 1;
    return begin.apply(this, args);
  };
  const m = await started(ctx);
  // Only the call's own looks: what is asked after Stop to finish the recording goes another way.
  ctx.looks = 0;
  const { vdb } = m;
  const look = vdb.sessionStreams;
  vdb.sessionStreams = (...args) => {
    ctx.looks += 1;
    return look.apply(vdb, args);
  };
  await until(() => m.liveGaveUp, 2000, 'the end of the first search');
  return { ctx, m };
}

test('streams that did not come are asked for again with growing waits, and the transcript starts when they are there', async () => {
  const { ctx, m } = await withoutStreams();
  await until(() => ctx.waits.length === 5, 3000, 'five waits');
  assert.deepEqual(ctx.waits, [31, 62, 93, 93, 93], 'the last wait stays');
  assert.equal(Boolean(m.transcribing.me), false);
  ctx.there = true;
  await until(() => m.transcribing.me && m.transcribing.them, 2000, 'the transcripts');
  assert.equal(m.liveGaveUp, false);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).rtstreams.them, 'rts-sys');
  const looks = ctx.looks;
  await tick(150);
  assert.equal(ctx.looks, looks, 'found: nobody looks any more');
  assert.equal(ctx.state.transcripts.filter((tr) => tr.id === 'rts-mic').length, 1, 'started once');
  await ctx.rec.shutdown();
});

test('Stop ends the later looks for the streams', async () => {
  const { ctx, m } = await withoutStreams();
  await until(() => ctx.waits.length === 2, 3000, 'the second wait');
  assert.equal((await ctx.rec.stop()).ok, true);
  await until(() => !m.askingStreams, 500, 'the end of the series');
  const looks = ctx.looks;
  await tick(200);
  assert.equal(ctx.looks, looks);
  assert.equal(ctx.waits.length, 2);
  await ctx.rec.shutdown();
});

test('after LIVE_UNAVAILABLE the streams are asked for too, without a word from the capture', async () => {
  const { ctx, m } = await withoutStreams({ instant: true });
  ctx.there = true; // and the capture never says recording-live
  await until(() => m.transcribing.me && m.transcribing.them, 2000, 'the transcripts');
  await ctx.rec.shutdown();
});

test('recording-live during the later looks: one search finds the streams, and one that finds none does not start a second series', async () => {
  const live = () => FakeCaptureClient.instances.at(-1).emit('recording-live', { sessionId: 'cap-1', recordingId: 'rec-1', streams: [] });
  const soon = await withoutStreams({ instant: true, timing: { streamAgainMs: [31] } });
  await until(() => soon.ctx.looks > 0, 2000, 'a later look');
  soon.ctx.there = true;
  live();
  await until(() => soon.m.transcribing.me && soon.m.transcribing.them, 2000, 'the transcripts');
  await tick(150);
  assert.equal(soon.ctx.begun, 1);
  await soon.ctx.rec.shutdown();
  const { ctx, m } = await withoutStreams({ instant: true, timing: { streamAgainMs: [31, 60_000] } });
  await until(() => ctx.waits.length === 2, 2000, 'the long wait');
  live();
  assert.equal(m.liveGaveUp, false);
  await until(() => m.liveGaveUp, 2000, 'the end of the search after recording-live');
  await tick(100);
  assert.deepEqual(ctx.waits, [31, 60_000], 'the first series goes on');
  await ctx.rec.shutdown();
});

test('capture 0.3.6 starts at once: Recording at the start, and the transcript waits for recording-live before it looks for the streams', async () => {
  const ctx = setup();
  FakeCaptureClient.instant = true;
  FakeCaptureClient.liveMode = 'live';
  FakeCaptureClient.liveAfterMs = 300;
  const mic = ctx.state.stream('rts-mic', 'mic:default');
  const sys = ctx.state.stream('rts-sys', 'system_audio:default');
  let looked = 0;
  ctx.state.rtstreams = () => {
    looked += 1;
    return [mic, sys];
  };
  const m = await started(ctx);
  assert.equal(ctx.rec.status, 'recording', 'recording before the live streams');
  assert.equal(m.instant, true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(looked, 0, 'no look for the streams before recording-live');
  assert.equal(Boolean(m.transcribing.me), false);
  await until(() => m.transcribing.me && m.transcribing.them, 2000, 'the transcript after recording-live');
  assert.equal(flashed(ctx, /not available/).length, 0);
  await ctx.rec.shutdown();
});

test('capture 0.3.6, LIVE_UNAVAILABLE at the start: nothing is said at once, the recording carries on, and a later recording-live starts the transcript', async () => {
  const ctx = setup();
  FakeCaptureClient.instant = true;
  FakeCaptureClient.liveMode = 'unavailable';
  FakeCaptureClient.liveAfterMs = 30;
  const m = await started(ctx);
  await until(() => m.liveGaveUp, 2000, 'the notice');
  await ctx.rec.tick();
  assert.equal(ctx.rec.status, 'recording', 'the recording carries on');
  assert.equal(Boolean(m.transcribing.me), false);
  FakeCaptureClient.instances[0].emit('recording-live', { sessionId: 'cap-1', recordingId: 'rec-1', streams: [] });
  await until(() => m.transcribing.me, 2000, 'the transcript once live comes back');
  assert.equal(flashed(ctx, /^Live transcript|not available/).length, 0, 'it came in time');
  await ctx.rec.shutdown();
});

// --------------------------------------------------- the capture process dies

test('a capture process that dies mid-meeting starts again in the same session, with the mutes kept (REC-73)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  assert.equal(FakeCaptureClient.instances[0].options.restartOnError, false, "the SDK's own restart (without the recording) is off");
  await ctx.rec.setMuted('me', true);
  FakeCaptureClient.instances[0].crash();
  await until(() => FakeCaptureClient.instances.length === 2 && !m.captureDown, 1000, 'the restarted capture');
  const fresh = FakeCaptureClient.instances[1];
  assert.equal(fresh.calls.find((c) => c[0] === 'start')[1].sessionId, 'cap-1');
  assert.deepEqual(fresh.capturing(), { mic: false, system_audio: true }, 'the muted mic stays muted');
  assert.equal(ctx.rec.status, 'recording');
  await until(() => flashed(ctx, /running again/).length === 1, 1000, 'the message');
  await ctx.rec.shutdown();
});

test('when the capture cannot be started again, the recording stops cleanly and says why (REC-73)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  FakeCaptureClient.startFailures = 5;
  FakeCaptureClient.instances[0].crash();
  await until(() => ctx.rec.status === 'idle', 2000, 'the stop');
  assert.equal(FakeCaptureClient.instances.length, 3, 'two tries');
  assert.equal(eventsOf(m).find((e) => e.t === 'ended').reason, 'failed');
  assert.equal(flashed(ctx, /audio capture stopped and could not be restarted\. What was recorded until then is saved\./).length, 1);
  const note = ctx.notes.find((n) => /could not be restarted/.test(n.body || ''));
  assert.equal(note.title, 'Call.md');
  await ctx.rec.shutdown();
});

test('VideoDB failing the capture session mid-call stops the recording and says so (REC-96, UI-28)', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Sync' });
  m.sockets.session.push({ event: 'capture_session.failed', data: { error: { message: 'Storage error.' } } });
  await until(() => ctx.rec.status === 'idle', 1000, 'the stop');
  assert.equal(flashed(ctx, /^VideoDB stopped the recording\. Storage error\. What was recorded until then is saved\.$/).length, 1);
  assert.ok(ctx.notes.some((n) => n.title === 'Call.md' && /^VideoDB stopped the recording\. Storage error\./.test(n.body || '')));
  assert.ok(fs.existsSync(path.join(m.dir, 'transcript.md')));
  await ctx.rec.shutdown();
});

// ------------------------------------------------------------- stops nobody asked for
//
// The rules themselves are in schedule.test.js; these check what the user sees. A tick is
// given a later time (`later(m, minutes)`) to stand for that much recording.

const MIN = 60_000;
const later = (m, minutes) => m.startedAt + minutes * MIN;
const lastNote = (ctx, re) => ctx.notes.filter((n) => re.test(n.body || '')).pop();
// The fake connections answer no pings, so the check for silent connections would drop them in the quiet minutes these tests skip over.
const STILL = { timing: { silentSocketMs: Infinity } };

async function runTo(ctx, m, from, to) {
  for (let t = from; t <= to && ctx.rec.m === m; t += 1) {
    await ctx.rec.tick(later(m, t));
  }
}

test('only an accepted automatic stop notifies the UI before clearing the question, even if the observer throws', async (t) => {
  for (const auto of [true, false]) {
    const ctx = setup(STILL);
    t.after(() => ctx.rec.shutdown());
    const m = await started(ctx);
    await ctx.rec.checkLimit(m, later(m, 85));
    const events = [];
    ctx.rec.d.ui.autoStop = reason => {
      events.push([reason, lastPill(ctx)?.kind, m.stopping]);
      throw new Error('observer failed');
    };
    const stop = ctx.rec.stop(auto ? 'limit' : 'user', { auto });
    await ctx.rec.stop('idle', { auto: true }); // a racing stop does not win
    await stop;
    assert.deepEqual(events, auto ? [['limit', 'limit', true]] : []);
    assert.equal(eventsOf(m).filter(e => e.t === 'ended').length, 1);
    assert.equal(ctx.rec.status, 'idle');
  }
});

test('the length limit: 90 minutes unless Settings says otherwise; five minutes before, Keep going adds 30 minutes, any number of times (REC-63, REC-95, UI-29)', async () => {
  const ctx = setup(STILL);
  const m = await started(ctx, { title: 'Board meeting' });
  assert.equal(ctx.rec.snapshot().meeting.limit_sec, 90 * 60, 'the default is 90 minutes');
  patchSettings(ctx.settingsFile, { max_recording_minutes: 60 });
  assert.equal(ctx.rec.snapshot().meeting.limit_sec, 60 * 60, 'a Settings choice applies to the recording under way');
  await runTo(ctx, m, 1, 54);
  assert.equal(ctx.ui.pills.filter((p) => p && p.kind === 'limit').length, 0, 'not yet');
  await runTo(ctx, m, 55, 55);
  const warn = lastPill(ctx);
  assert.equal(warn.kind, 'limit');
  assert.equal(warn.text, 'This recording stops at the 1-hour limit.');
  assert.ok(Number.isFinite(warn.stopsAt), 'it counts down to the stop');
  assert.deepEqual(warn.actions.map((a) => [a.id, a.label]), [['extend', 'Keep going']]);
  const note = lastNote(ctx, /stops recording in five minutes/);
  assert.equal(note.title, 'Call.md');
  assert.equal(note.body, '"Board meeting" stops recording in five minutes, at the 1-hour limit. Choose Keep going for 30 more minutes.');
  assert.deepEqual(note.actions, ['Keep going']);
  assert.equal(ctx.rec.snapshot().meeting.stops_at_sec, 60 * 60);

  note.onAction(0); // Keep going, from the notification
  assert.equal(lastPill(ctx), null, 'the question goes');
  assert.equal(flashed(ctx, /^30 more minutes\. It stops at 90 minutes\.$/).length, 1);
  assert.equal(ctx.rec.snapshot().meeting.limit_sec, 90 * 60);
  assert.equal(ctx.rec.snapshot().meeting.stops_at_sec, null);
  await runTo(ctx, m, 56, 60);
  assert.equal(ctx.rec.status, 'recording', 'no stop at the old limit');
  await runTo(ctx, m, 61, 85);
  assert.equal(lastPill(ctx).text, 'This recording stops at the 90-minute limit.');
  assert.equal(ctx.rec.extendLimit().limit_sec, 120 * 60, 'Keep going on the controls, a second time');
  await runTo(ctx, m, 86, 115);
  assert.equal(lastPill(ctx).text, 'This recording stops at the 2-hour limit.');
  await runTo(ctx, m, 116, 120);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(eventsOf(m).find((e) => e.t === 'ended').reason, 'limit');
  assert.deepEqual(eventsOf(m).filter((e) => e.t === 'limit').map((e) => e.limit_sec), [90 * 60, 120 * 60]);
  assert.equal(flashed(ctx, /^Stopped at the 2-hour limit\. Everything up to now is saved\.$/).length, 1);
  assert.match(lastNote(ctx, /limit/).body, /^"Board meeting" reached the 2-hour limit, so Call\.md stopped recording\. Everything up to then is saved\./);
  await ctx.rec.shutdown();
});

test('the length limit counts recording time: paused time is left out, and a stop never comes sooner than five minutes after the warning', async () => {
  const ctx = setup(STILL);
  const m = await started(ctx);
  m.clock.pause(m.startedAt);
  m.clock.resume(later(m, 30)); // thirty minutes paused at the start
  await runTo(ctx, m, 30, 114);
  assert.equal(ctx.ui.pills.filter((p) => p && p.kind === 'limit').length, 0, '84 minutes of recording so far');
  await runTo(ctx, m, 115, 115);
  assert.equal(lastPill(ctx).kind, 'limit', 'at 85 minutes of recording');
  // The x on the warning: it goes, and the stop still comes.
  ctx.rec.dismissAsk();
  assert.equal(lastPill(ctx), null);
  await runTo(ctx, m, 116, 119);
  assert.equal(ctx.rec.status, 'recording');
  await runTo(ctx, m, 120, 120);
  assert.equal(ctx.rec.status, 'idle');
  await ctx.rec.shutdown();

  // A shorter choice made in Settings past the new limit: the warning first, the stop five minutes later.
  const ctx2 = setup(STILL);
  const m2 = await started(ctx2);
  await runTo(ctx2, m2, 1, 70);
  patchSettings(ctx2.settingsFile, { max_recording_minutes: 60 });
  await runTo(ctx2, m2, 71, 71);
  assert.equal(lastPill(ctx2).kind, 'limit');
  await runTo(ctx2, m2, 72, 75);
  assert.equal(ctx2.rec.status, 'recording');
  await runTo(ctx2, m2, 76, 76);
  assert.equal(ctx2.rec.status, 'idle');
  await ctx2.rec.shutdown();
});

const silence = (m, active = true) => m.capture.client.emit('recording-notice', { code: 'AUDIO_IDLE', minutesIdle: 5, active });
const detect = (m, microphone = true) => m.capture.client.emit('meeting-detected', { app: 'com.google.Chrome', microphone, camera: !microphone });
const release = (m) => m.capture.client.emit('meeting-ended', { lastActiveAt: new Date(Date.now() - 15_000).toISOString() });

test('15 Dec: a track pause and AUDIO_IDLE without a call end cannot stop a recording', async () => {
  const ctx = setup(STILL);
  patchSettings(ctx.settingsFile, { quiet_stop_minutes: 2 });
  const m = await started(ctx);
  detect(m);
  await ctx.rec.setMuted('me', true);
  await runTo(ctx, m, 1, 28);
  assert.equal(m.ask, null, 'no silence notice yet');
  silence(m);
  assert.equal(lastPill(ctx).text, 'Meeting over?');
  assert.equal(lastPill(ctx).stopsAt, undefined);
  await ctx.rec.checkEnd(m, m.ask.at + 2 * MIN);
  assert.equal(ctx.rec.status, 'recording');
  silence(m, false);
  assert.equal(m.ask, null);
  await ctx.rec.shutdown();
});

test('15 Dec: a debounced browser release with sound offers Stop but never asks about silence or stops', async () => {
  const ctx = setup(STILL);
  patchSettings(ctx.settingsFile, { quiet_stop_minutes: 1 });
  const cards = [];
  ctx.rec.d.ui.meeting = (signal) => cards.push(signal.kind);
  const m = await started(ctx);
  detect(m);
  await runTo(ctx, m, 1, 17);
  release(m);
  await ctx.rec.checkEnd(m, later(m, 18));
  assert.deepEqual(cards, ['detected', 'ended']);
  assert.equal(m.ask, null);
  assert.equal(ctx.rec.status, 'recording');
  await ctx.rec.shutdown();
});

test('active AUDIO_IDLE asks once, regardless of delayed captions, and clears only on sound', async () => {
  const ctx = setup(STILL);
  const m = await started(ctx);
  detect(m);
  release(m);
  silence(m);
  const ask = m.ask;
  silence(m);
  m.sockets.them.push({ channel: 'transcript', data: { text: 'Late', is_final: false } });
  assert.equal(m.ask, ask);
  say(m, 'them', 'Late line', 100, 3);
  await ctx.rec.checkEnd(m, ask.at + 60 * MIN);
  assert.equal(m.ask, ask);
  assert.equal(lastPill(ctx).stopsAt, undefined, 'Never is the default');
  assert.equal(ctx.notes.filter((n) => /looks over/.test(n.body)).length, 1);
  ctx.rec.keepGoing(ask.at);
  await ctx.rec.checkEnd(m, ask.at + 9 * MIN);
  assert.equal(m.ask, null);
  await ctx.rec.checkEnd(m, ask.at + 10 * MIN);
  assert.equal(m.ask.kind, 'quiet');
  silence(m, false);
  assert.equal(m.ask, null);
  await ctx.rec.shutdown();
});

test('a selected timer stops only after both signals, with no transcript required', async () => {
  for (const idleFirst of [true, false]) {
    const ctx = setup(STILL);
    patchSettings(ctx.settingsFile, { quiet_stop_minutes: 1 });
    const m = await started(ctx);
    detect(m);
    if (idleFirst) silence(m);
    release(m);
    if (!idleFirst) silence(m);
    const deadline = lastPill(ctx).stopsAt;
    assert.equal(deadline, Math.max(m.ask.at, m.ends.endedAt) + MIN);
    await ctx.rec.checkEnd(m, deadline - 1);
    assert.equal(ctx.rec.status, 'recording');
    await ctx.rec.checkEnd(m, deadline);
    assert.equal(ctx.rec.status, 'idle');
    assert.equal(eventsOf(m).find((e) => e.t === 'ended').reason, 'ended');
    assert.ok(lastNote(ctx, /went quiet/));
    await ctx.rec.shutdown();
  }
});

test('enabling a timer after a long unanswered question allows the full selected delay', async () => {
  const ctx = setup(STILL);
  const m = await started(ctx);
  detect(m);
  release(m);
  silence(m);
  const now = m.ask.at + 10 * MIN;
  patchSettings(ctx.settingsFile, { quiet_stop_minutes: 1 });
  await ctx.rec.checkEnd(m, now);
  assert.equal(lastPill(ctx).stopsAt, now + MIN);
  await ctx.rec.shutdown();
});

test('zero rechecks capture signals, pauses, Keep and the current setting', async () => {
  for (const cancel of [
    (ctx, m) => silence(m, false),
    (ctx, m) => detect(m),
    (ctx) => ctx.rec.pause(),
    (ctx) => ctx.rec.keepGoing(),
    (ctx) => patchSettings(ctx.settingsFile, { quiet_stop_minutes: 0 }),
  ]) {
    const ctx = setup(STILL);
    patchSettings(ctx.settingsFile, { quiet_stop_minutes: 1 });
    const m = await started(ctx);
    detect(m);
    release(m);
    silence(m);
    const deadline = lastPill(ctx).stopsAt;
    assert.ok(deadline);
    await cancel(ctx, m);
    await ctx.rec.checkEnd(m, deadline);
    assert.equal(ctx.rec.m, m);
    assert.ok(!lastPill(ctx)?.stopsAt);
    await ctx.rec.shutdown();
  }
});

for (const platform of ['win32', 'darwin', 'linux']) {
  for (const source of ['camera-only', 'unpaired']) {
    test(`${platform}: ${source} end cannot arm a quiet stop`, async () => {
      const ctx = setup({ ...STILL, platform, arch: 'x64' });
      patchSettings(ctx.settingsFile, { quiet_stop_minutes: 1 });
      const m = await started(ctx);
      if (source === 'camera-only') m.capture.client.emit('meeting-detected', { camera: true, microphone: false });
      release(m);
      silence(m);
      assert.equal(m.ask.kind, 'quiet');
      assert.equal(lastPill(ctx).stopsAt, undefined);
      await ctx.rec.checkEnd(m, m.ask.at + MIN);
      assert.equal(ctx.rec.status, 'recording');
      await ctx.rec.shutdown();
    });
  }
}

test('Stop when calls end cannot use a known app from before this recording as mic evidence', async () => {
  const ctx = setup(STILL);
  patchSettings(ctx.settingsFile, { stop_on_call_end: true });
  ctx.rec.onMeetingSignal(null, { kind: 'detected', app: 'us.zoom.xos', microphone: true });
  const m = await started(ctx);
  const actions = [];
  ctx.rec.d.ui.meeting = (signal, info) => {
    if (signal.kind === 'ended') actions.push(meetingStep(signal, { settings: ctx.rec.d.getSettings(), info }).act);
  };
  release(m);
  assert.equal(m.callApp, 'us.zoom.xos');
  m.capture.client.emit('meeting-detected', { camera: true, microphone: false });
  release(m);
  assert.deepEqual(actions, []);
  detect(m);
  release(m);
  release(m);
  assert.deepEqual(actions, ['stop'], 'a fresh mic detection authorizes exactly one end');
  await ctx.rec.shutdown();
});

for (const immediate of [true, false]) {
  test(`a voice note cannot end an earlier Zoom recording via the ${immediate ? 'immediate stop' : 'quiet timer'}`, async (t) => {
    const ctx = setup({ ...STILL, platform: 'win32', arch: 'x64' });
    t.after(() => ctx.rec.shutdown());
    patchSettings(ctx.settingsFile, { stop_on_call_end: immediate, quiet_stop_minutes: 1 });
    ctx.rec.onMeetingSignal(null, { kind: 'detected', app: 'Zoom.exe', microphone: true });
    const m = await started(ctx);
    let hold;
    const handler = meetingHandler(ctx.rec.d.getSettings(), {
      setTimeout(fn, ms) {
        assert.equal(ms, 30_000);
        hold = fn;
        return fn;
      },
      clearTimeout() { hold = null; },
    });
    ctx.rec.d.ui.meeting = handler.onMeeting;
    for (const app of ['Voice Notes.exe', null]) {
      m.capture.client.emit('meeting-detected', { app, microphone: true });
      assert.equal(m.callApp, 'Zoom.exe', 'the recording keeps its original label');
      hold();
      release(m);
      assert.deepEqual(handler.stopped, []);
      silence(m);
      assert.equal(m.ask.kind, 'quiet');
      assert.equal(lastPill(ctx).stopsAt, undefined);
      await ctx.rec.checkEnd(m, m.ask.at + MIN);
      assert.equal(ctx.rec.status, 'recording');
      assert.equal(handler.cards.at(-1).title, 'The call ended');
      silence(m, false);
    }
    m.capture.client.emit('meeting-detected', { app: 'Zoom.exe', microphone: true });
    release(m);
    if (immediate) {
      assert.deepEqual(handler.stopped, ['call_ended']);
    } else {
      assert.deepEqual(handler.stopped, []);
      assert.equal(handler.cards.at(-1).title, 'The Zoom call ended');
      silence(m);
      assert.equal(lastPill(ctx).stopsAt, m.ask.at + MIN);
      await ctx.rec.checkEnd(m, lastPill(ctx).stopsAt);
      assert.equal(ctx.rec.status, 'idle');
    }
  });
}

test('a mic detection expires across pause, wake or a later camera-only detection', async () => {
  const ctx = setup(STILL);
  const m = await started(ctx);
  for (const reset of [
    async () => { await ctx.rec.pause(); await ctx.rec.resume(); },
    async () => { ctx.rec.onSleep(); await ctx.rec.onWake(); },
    () => m.capture.client.emit('meeting-detected', { camera: true, microphone: false }),
  ]) {
    detect(m);
    await reset();
    release(m);
    assert.equal(m.ends.endedAt, null);
  }
  await ctx.rec.shutdown();
});

test('camera-only platforms and a missing computer audio track stay ask-only', async () => {
  for (const mode of ['mac13', 'linux-camera', 'mic-only', 'linux-mic', 'windows']) {
    const platform = mode.startsWith('linux') ? 'linux' : mode === 'windows' ? 'win32' : 'darwin';
    const ctx = setup({ ...STILL, platform, arch: 'x64' });
    if (mode === 'mac13') ctx.rec.d.macMajor = 13;
    patchSettings(ctx.settingsFile, { quiet_stop_minutes: 1 });
    const m = await started(ctx);
    if (mode === 'mic-only') ctx.rec.leaveOut(m, { them: true });
    detect(m, mode !== 'mac13' && mode !== 'linux-camera');
    release(m);
    silence(m);
    assert.equal(m.ask.kind, 'quiet', mode);
    const eligible = mode === 'linux-mic' || mode === 'windows';
    assert.equal(Boolean(lastPill(ctx).stopsAt), eligible, mode);
    if (!eligible) {
      await ctx.rec.checkEnd(m, m.ask.at + MIN);
      assert.equal(ctx.rec.status, 'recording', mode);
    }
    await ctx.rec.shutdown();
  }
});

test('pause discards both signals, including an idle notice while paused and a stale release', async () => {
  const ctx = setup(STILL);
  patchSettings(ctx.settingsFile, { quiet_stop_minutes: 1 });
  const m = await started(ctx);
  detect(m);
  release(m);
  silence(m);
  await ctx.rec.pause();
  silence(m);
  assert.equal(m.ask, null);
  await ctx.rec.resume();
  ctx.rec.onMeetingSignal(null, { kind: 'ended' });
  ctx.rec.onMeetingSignal({}, { kind: 'ended' });
  silence(m);
  assert.equal(lastPill(ctx).stopsAt, undefined);
  await ctx.rec.shutdown();
});

test('the overtime reminder still comes once while the audio question remains open', async () => {
  const ctx = setup(STILL);
  const m = await started(ctx);
  m.scheduledEnd = Date.now() - MIN;
  silence(m);
  const ask = m.ask;
  await ctx.rec.checkEnd(m, m.scheduledEnd + 30 * MIN);
  await ctx.rec.checkEnd(m, m.scheduledEnd + 31 * MIN);
  assert.equal(m.ask, ask);
  assert.equal(ctx.notes.filter((n) => /was scheduled to end/.test(n.body)).length, 1);
  await ctx.rec.shutdown();
});

test('a calendar end waits for a signal, then asks again at 30 minutes even with sound', async () => {
  const ctx = setup(STILL);
  const m = await started(ctx);
  m.scheduledEnd = Date.now() - MIN;
  await ctx.rec.checkEnd(m, Date.now());
  assert.equal(m.ask, null);
  detect(m);
  release(m);
  assert.equal(m.ask.kind, 'scheduled');
  await ctx.rec.checkEnd(m, m.ask.at + 2 * MIN);
  assert.equal(m.ask, null);
  await ctx.rec.checkEnd(m, m.scheduledEnd + 30 * MIN);
  assert.equal(m.ask.kind, 'overtime');
  assert.equal(lastPill(ctx).stopsAt, undefined);
  await ctx.rec.shutdown();
});

test('paused, or both sides muted, for 20 minutes: "Still need this recording?"; no answer ten minutes later, it stops and says why', async () => {
  const ctx = setup(STILL);
  const m = await started(ctx, { title: 'Standup' });
  await ctx.rec.pause();
  const pausedAt = m.ends.idleSince;
  const at = (minutes) => pausedAt + minutes * MIN;
  for (let t = 1; t <= 19; t += 1) await ctx.rec.tick(at(t));
  assert.equal(ctx.ui.pills.filter((p) => p && p.kind === 'end').length, 0);
  await ctx.rec.tick(at(20));
  const ask = lastPill(ctx);
  assert.equal(ask.text, 'Paused for 20 minutes. Still need this recording?');
  assert.deepEqual(ask.actions.map((a) => [a.id, a.label]), [['stop', 'Stop'], ['keep', 'Keep']]);
  assert.equal(lastNote(ctx, /Still need this recording/).body, '"Standup": Paused for 20 minutes. Still need this recording? It stops in 10 minutes unless you choose Keep.');
  for (let t = 21; t <= 29; t += 1) await ctx.rec.tick(at(t));
  assert.equal(ctx.rec.status, 'paused');
  await ctx.rec.tick(at(30));
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(eventsOf(m).find((e) => e.t === 'ended').reason, 'idle');
  assert.equal(flashed(ctx, /^Stopped after 30 minutes paused\. Everything up to then is saved\.$/).length, 1);
  assert.equal(lastNote(ctx, /was paused for/).body, '"Standup" was paused for 30 minutes, so Call.md stopped recording. Everything up to then is saved.');
  await ctx.rec.shutdown();

  // Both sides muted is the same; unmuting answers the question, and Keep asks again in 20 minutes.
  const ctx2 = setup(STILL);
  const m2 = await started(ctx2);
  await ctx2.rec.setMuted('me', true);
  await ctx2.rec.setMuted('them', true);
  const mutedAt = m2.ends.idleSince;
  const at2 = (minutes) => mutedAt + minutes * MIN;
  for (let t = 1; t <= 20; t += 1) await ctx2.rec.tick(at2(t));
  assert.equal(lastPill(ctx2).text, 'Both sides muted for 20 minutes. Still need this recording?');
  ctx2.rec.keepGoing(at2(21));
  assert.equal(lastPill(ctx2), null);
  for (let t = 21; t <= 40; t += 1) await ctx2.rec.tick(at2(t));
  assert.equal(lastPill(ctx2), null);
  await ctx2.rec.tick(at2(41));
  assert.equal(lastPill(ctx2).text, 'Both sides muted for 41 minutes. Still need this recording?');
  await ctx2.rec.setMuted('me', false);
  assert.equal(lastPill(ctx2), null, 'unmuting answers it');
  assert.equal(ctx2.rec.status, 'recording');
  await ctx2.rec.shutdown();
});

test('asleep for 15 minutes or more: the recording stops on waking and says why; a shorter sleep only pauses the clock', async () => {
  const ctx = setup(STILL);
  const m = await started(ctx, { title: 'Late call' });
  const t0 = Date.now();
  ctx.rec.onSleep(t0);
  await ctx.rec.onWake(t0 + 5 * MIN);
  assert.equal(ctx.rec.status, 'recording');
  assert.ok(m.clock.elapsedMs(t0 + 5 * MIN + 1000) < 60_000, 'the sleep is not recording time');
  ctx.rec.onSleep(t0 + 6 * MIN);
  await ctx.rec.onWake(t0 + 22 * MIN);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(eventsOf(m).find((e) => e.t === 'ended').reason, 'slept');
  assert.equal(flashed(ctx, /^Stopped because the computer was asleep for 16 minutes\. Everything before that is saved\.$/).length, 1);
  assert.equal(lastNote(ctx, /asleep/).body, 'The computer was asleep for 16 minutes, so Call.md stopped recording "Late call". Everything before that is saved.');
  await ctx.rec.shutdown();

  // No word from the system about the sleep: a check long after the last one stops it the same way.
  const ctx2 = setup(STILL);
  const m2 = await started(ctx2);
  await ctx2.rec.tick(later(m2, 1));
  await ctx2.rec.tick(later(m2, 20));
  assert.equal(ctx2.rec.status, 'idle');
  assert.equal(eventsOf(m2).find((e) => e.t === 'ended').reason, 'slept');
  assert.equal(flashed(ctx2, /asleep for 19 minutes/).length, 1);
  await ctx2.rec.shutdown();
});

test('an old "looks over" notification never stops a recording; it only asks again for the meeting it was about, while the question is open (REC-70, UI-31)', async () => {
  const ctx = setup(STILL);
  const m1 = await started(ctx, { title: 'First call' });
  silence(m1);
  await ctx.rec.tick(later(m1, 5));
  const note = lastNote(ctx, /looks over/);
  const shown = ctx.ui.pills.length;
  note.onClick();
  assert.equal(ctx.rec.status, 'recording', 'a click on the notification does not stop it');
  assert.equal(ctx.ui.pills.length, shown + 1, 'it asks again on the controls');
  assert.equal(lastPill(ctx).kind, 'end');
  ctx.rec.keepGoing(later(m1, 5));
  const answered = ctx.ui.pills.length;
  note.onClick();
  assert.equal(ctx.ui.pills.length, answered, 'nothing once it was answered');
  await ctx.rec.stop('user');
  const m2 = await started(ctx, { title: 'Second call' });
  const pills = ctx.ui.pills.length;
  note.onClick();
  assert.equal(ctx.rec.m, m2);
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(ctx.ui.pills.length, pills, 'nothing for a meeting that ended');
  await ctx.rec.shutdown();
});

test('unmuting after a long break with both sides muted does not ask "Meeting over?" at once (REC-68)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  m.startedAt -= 15 * 60_000;
  await ctx.rec.setMuted('me', true);
  await ctx.rec.setMuted('them', true);
  await ctx.rec.tick();
  assert.ok(!ctx.ui.pills.some((p) => p && p.kind === 'end'), 'never while both sides are muted');
  await ctx.rec.setMuted('me', false);
  await ctx.rec.setMuted('them', false);
  await ctx.rec.tick();
  assert.ok(!ctx.ui.pills.some((p) => p && p.kind === 'end'), 'unmuting starts the quiet timer again');
  await ctx.rec.shutdown();
});

test('muted and paused stretches are tracked and passed to the coach', async () => {
  const ctx = setup();
  const m = await started(ctx);
  m.startedAt -= 100_000;
  await ctx.rec.setMuted('them', true);
  assert.equal(m.mutedSpans.length, 1);
  assert.equal(m.mutedSpans[0].to, null);
  await ctx.rec.pause();
  await ctx.rec.setMuted('them', false);
  assert.equal(m.mutedSpans.length, 1, 'one stretch while either applies');
  await ctx.rec.resume();
  assert.ok(m.mutedSpans[0].to >= m.mutedSpans[0].from);
  let seen = null;
  m.coach.evaluate = (segments, opts) => {
    seen = opts;
    return null;
  };
  m.lastCoachAt = 0;
  await ctx.rec.tick();
  assert.equal(seen.mutedSpans, m.mutedSpans);
  await ctx.rec.stop();
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).muted_spans.length, 1);
  await ctx.rec.shutdown();
});

test('AI tips: credits running out says so once, and a tip dropped for a mute does not delay the next one (REC-146, REC-147)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  for (let s = 0; s < 200; s += 12) m.segments.push({ src: s % 24 ? 'me' : 'them', text: 'we talked about budget approval timelines and the security review again', start: s, end: s + 10 });
  // A slow reply that lands while a side is muted is dropped, and the next look is not held up.
  let release;
  ctx.state.generateReply = { tip: 'Ask who signs off on the budget.' };
  const gate = new Promise((r) => (release = r));
  const generate = m.vdb.generateText.bind(m.vdb);
  m.vdb.generateText = async (...a) => {
    await gate;
    return generate(...a);
  };
  assert.equal(ctx.rec.maybeAiTip(m, m.startedAt + 160_000), true);
  await ctx.rec.setMuted('me', true);
  release();
  await m.ai.job;
  assert.equal(ctx.ui.flashes.filter((f) => f.kind === 'nudge').length, 0);
  await ctx.rec.setMuted('me', false);
  m.vdb.generateText = generate;
  assert.equal(ctx.rec.maybeAiTip(m, m.startedAt + 175_000), true, 'asked again at once');
  await m.ai.job;
  assert.equal(ctx.ui.flashes.filter((f) => f.kind === 'nudge').length, 1);
  // Out of credits: tips stop for the meeting, with one message.
  ctx.state.generateError = Object.assign(new Error('Insufficient credit balance'), { response: { status: 402, data: { message: 'Insufficient credit balance' } } });
  m.coach.lastAt = -Infinity;
  m.ai.lastAt = m.startedAt;
  assert.equal(ctx.rec.maybeAiTip(m, m.startedAt + 300_000), true);
  await m.ai.job;
  assert.equal(m.ai.off, true);
  assert.equal(flashed(ctx, /^Coach tips are off: out of credits\.$/).length, 1);
  assert.equal(ctx.rec.maybeAiTip(m, m.startedAt + 900_000), false);
  await ctx.rec.shutdown();
});

test('nothing heard from the other side for three minutes: one hint, naming Screen & System Audio Recording when it is not allowed (REC-18, REC-86)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  say(m, 'me', 'Can you hear me?', 1, 2);
  await tick(20);
  m.clock.elapsedMs = () => 200_000;
  await ctx.rec.tick();
  await ctx.rec.tick();
  assert.equal(flashed(ctx, /^Nothing heard from them yet\. Is the call playing on this computer\?$/).length, 1, 'both allowed: the same hint as on Windows and Linux, once');
  await ctx.rec.shutdown();
  const off = setup();
  const n = await started(off);
  n.capture.permissions = { microphone: 'granted', 'screen-capture': 'denied' };
  say(n, 'me', 'Can you hear me?', 1, 2);
  await tick(20);
  n.clock.elapsedMs = () => 200_000;
  await off.rec.tick();
  await off.rec.tick();
  assert.equal(flashed(off, /^Nothing heard from them\. Allow Screen & System Audio Recording, then restart Call\.md\.$/).length, 1);
  assert.equal(flashed(off, /Is the call playing/).length, 0);
  await off.rec.shutdown();
  const win = setup({ platform: 'win32', arch: 'x64' });
  const w = await started(win);
  say(w, 'me', 'Can you hear me?', 1, 2);
  await tick(20);
  w.clock.elapsedMs = () => 200_000;
  await win.rec.tick();
  assert.equal(flashed(win, /^Nothing heard from them yet\. Is the call playing on this computer\?$/).length, 1);
  await win.rec.shutdown();
});

// ------------------------------------------------------------ the review page

test('a short recording gets its page too, opened at Stop, without a coach review (REC-118, UI-138)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  say(m, 'me', 'Testing.', 1, 2);
  await tick(20);
  await ctx.rec.stop('user');
  ctx.state.exported = true;
  await ctx.rec.checkExport(m.id);
  await until(() => ctx.reviews.length, 1000, 'short call');
  assert.deepEqual(ctx.reviews, ['https://console.videodb.io/artifact/example']);
  const patch = () => ctx.fetches.find(f => f.url.endsWith('/artifact/example'));
  await until(patch, 1000, 'ready page');
  assert.match(patch().body.content, /No coach&#39;s take/);
  assert.equal(fs.existsSync(path.join(m.dir, 'coach.json')), false, 'no AI call for a few words');
  await ctx.rec.shutdown();
});

test('a review opened while another recording runs opens in the background (SEC-31)', async () => {
  const ctx = setup();
  const first = await talkedMeeting(ctx);
  ctx.state.exported = true;
  await ctx.rec.stop('user');
  await until(() => ctx.reviews.length, 1000, 'first open');
  assert.deepEqual(ctx.reviewOptions, [{ background: false }]);
  await started(ctx, { title: 'Next call' });
  const r = await ctx.rec.review(first.id);
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.reviewOptions[1], { background: true });
  await ctx.rec.shutdown();
});

test('an export that fails on VideoDB is not reported as pending: polling stops and the page stops waiting (REC-105, REC-115)', async () => {
  const ctx = setup();
  const m = await talkedMeeting(ctx);
  // A session VideoDB marked failed still has its audio streams looked at; here neither recorded anything.
  ctx.state.sessionStatus = 'failed';
  ctx.state.streamExport = 'none';
  await ctx.rec.stop();
  await until(() => !ctx.rec.exportPolls.has(m.id), 1000, 'the poll to end');
  const info = store.readJson(path.join(m.dir, 'info.json'));
  assert.equal(info.export.status, 'failed');
  assert.equal(info.export.reason, 'no_audio');
  assert.equal(ctx.state.renders.length, 0);
  assert.equal(eventsOf(m).filter((e) => e.t === 'export_failed').length, 1);
  const share = await ctx.rec.share({ meeting: m.id });
  assert.equal(share.ok, false);
  assert.equal(share.status, 'failed');
  assert.match(share.message, /could not prepare the recording/);
  await ctx.rec.shutdown();
});

test('the export poll gives up after its limit and marks the recording failed; Review last call looks again (REC-103, REC-106)', async () => {
  const ctx = setup({ timing: { exportGiveUpMs: 40 } });
  const m = await started(ctx);
  await ctx.rec.stop();
  await until(() => !ctx.rec.exportPolls.has(m.id), 1000, 'the poll to give up');
  assert.deepEqual(store.readJson(path.join(m.dir, 'info.json')).export.status, 'failed');
  // VideoDB finishes it after all; Review last call asks again.
  ctx.state.exported = true;
  const r = await ctx.rec.review(m.id, { open: false });
  assert.equal(r.ok, true);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).export.status, 'ready');
  await ctx.rec.shutdown();
});

test('a meeting cut short by a crash gets its review page (not opened), its coach review, its recording link and one notice (REC-76, REC-120)', async () => {
  const ctx = setup();
  ctx.state.generateReply = JSON.stringify(AI_REVIEW);
  const id = '2026-10-29-0900-old-call';
  const dir = P.meetingDir(ctx.dataDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.now() - 30 * 60 * 60 * 1000;
  store.writeJson(path.join(dir, 'info.json'), { meeting_id: id, title: 'Old call', page_owner: 'owner-a', media_owner: 'owner-a', status: 'recording', started_at: new Date(t0).toISOString(), capture_session_id: 'cap-9', collection_id: 'c-1' });
  store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'started', ts: t0, started_at: new Date(t0).toISOString() });
  store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: t0 + 40_000, src: 'me', text: 'We should talk about pricing for the team.', start: t0 + 1000, end: t0 + 30_000 });
  store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: t0 + 70_000, src: 'them', text: 'Sure, what does it cost for ten people?', start: t0 + 31_000, end: t0 + 60_000 });
  restedLong(dir);
  assert.deepEqual(ctx.rec.resumeExportPolls(), [id]);
  assert.ok(fs.existsSync(path.join(dir, 'coach-review.md')));
  assert.deepEqual(ctx.reviews, [], 'written, not opened');
  assert.ok(ctx.rec.exportPolls.has(id), 'the recording link is fetched even a day later');
  await ctx.rec.reviewJobs.get(id);
  assert.equal(store.readJson(path.join(dir, 'coach.json')).status, 'ready');
  const notes = ctx.notes.filter((n) => /is saved\./.test(n.body || ''));
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /^Your recording from [A-Z][a-z]{2} \d+, \d+:\d\d (AM|PM) is saved\./);
  await until(() => flashed(ctx, /^Your recording from .* is saved\.$/).length === 1, 500, 'the message on the controls');
  ctx.state.exported = true;
  await until(() => store.readJson(path.join(dir, 'info.json')).export.status === 'ready', 1000, 'the recording link');
  // A second launch finds nothing more to recover.
  assert.deepEqual(ctx.rec.resumeExportPolls(), []);
  await ctx.rec.shutdown();
});

test('a summary and page that Stop could not start are written at the next launch, once', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Design review' });
  say(m, 'me', 'Thanks for joining. Shall we start?', 1, 4);
  await tick(30);
  // The drive is away just as the call was saved.
  const after = ctx.rec.afterMeeting;
  ctx.rec.afterMeeting = function (...args) {
    fs.renameSync(m.dir, m.dir + '-away');
    try { return after.apply(this, args); } finally { fs.renameSync(m.dir + '-away', m.dir); }
  };
  await ctx.rec.stop('user');
  assert.equal(store.readJson(path.join(m.dir, 'summary.json')), null);
  assert.equal(ctx.logs.filter((l) => l.msg === 'work on a call ended early').length, 1);
  await ctx.rec.shutdown();
  const next = setup({ dataDir: ctx.dataDir });
  next.rec.resumeExportPolls();
  assert.ok(next.rec.summaryJobs.has(m.id));
  assert.ok(fs.existsSync(path.join(m.dir, 'coach-review.md')));
  await next.rec.summaryJobs.get(m.id);
  assert.ok(store.readJson(path.join(m.dir, 'summary.json')));
  await tick(5);
  assert.equal(next.rec.owed(m.id, store.readJson(path.join(m.dir, 'info.json'))), null);
  await next.rec.shutdown();
});

/** A call whose summary, review and page are owed, because the drive was away just as it was saved. */
async function owedCall() {
  const ctx = setup();
  const m = await started(ctx, { title: 'Design review' });
  say(m, 'me', 'Thanks for joining. Shall we start with the pricing for the team?', 1, 40);
  say(m, 'them', 'Sure, what does it cost for ten people?', 42, 30);
  await tick(30);
  const after = ctx.rec.afterMeeting;
  ctx.rec.afterMeeting = function (...args) {
    fs.renameSync(m.dir, m.dir + '-away');
    try { return after.apply(this, args); } finally { fs.renameSync(m.dir + '-away', m.dir); }
  };
  await ctx.rec.stop('user');
  await ctx.rec.shutdown();
  const info = store.readJson(path.join(m.dir, 'info.json'));
  assert.equal(ctx.rec.owed(m.id, info)?.writing, true);
  return { ...ctx, m, info };
}

for (const [name, coach, asked] of [
  ['a good review', { status: 'ready', at: 1, review: AI_REVIEW }, false],
  ['a review that failed for its own reason', { status: 'failed', at: 1, reason: 'credits', message: 'Not enough VideoDB credits.' }, false],
  ['a review that was cut short', { status: 'failed', at: 1, reason: 'interrupted' }, true],
]) {
  test(name + ' written after Stop missed it is ' + (asked ? 'asked for again' : 'kept') + ' at the next launch', async () => {
    const { dataDir, m, info } = await owedCall();
    store.writeJson(path.join(m.dir, 'summary.json'), { status: 'ready', at: 1 });
    store.writeJson(path.join(m.dir, 'coach.json'), coach);
    const before = fs.readFileSync(path.join(m.dir, 'coach.json'), 'utf8');
    const next = setup({ dataDir });
    let sent = 0;
    next.state.generateReply = () => { sent++; return JSON.stringify(AI_REVIEW); };
    next.rec.resumeExportPolls();
    await next.rec.reviewJobs.get(m.id);
    await tick(30);
    assert.equal(sent, asked ? 1 : 0);
    if (asked) assert.equal(store.readJson(path.join(m.dir, 'coach.json')).status, 'ready');
    else assert.equal(fs.readFileSync(path.join(m.dir, 'coach.json'), 'utf8'), before);
    assert.equal(next.rec.owed(m.id, info), null);
    await next.rec.shutdown();
  });
}

/** The next launch of a call that is owed its summary and review. during(what): runs as a request is out, and gives its answer. */
function repairs(dataDir, m, during) {
  const next = setup({ dataDir });
  const sent = [];
  next.state.generateReply = (prompt) => {
    const what = /coach/i.test(prompt) ? 'coach' : 'summary';
    sent.push(what);
    const reply = during(what);
    if (reply instanceof Error) throw reply;
    return JSON.stringify(reply || AI_REVIEW);
  };
  next.rec.resumeExportPolls();
  const settled = async () => {
    await next.rec.summaryJobs.get(m.id)?.catch(() => {});
    await next.rec.reviewJobs.get(m.id)?.catch(() => {});
    await tick(30);
  };
  return { next, sent, settled };
}
const SUMMARY_REPLY = { overview: [{ text: 'They discussed the price.', source: 0 }] };
const FINISHED = {
  summary: { status: 'ready', at: 1, summary: { overview: [{ text: 'Finished elsewhere.', at: 1 }], keyPoints: [], decisions: [], actionItems: [] } },
  coach: { status: 'ready', at: 1, review: AI_REVIEW },
};

for (const failed of [false, true]) {
  const end = failed ? 'the request fails' : 'its own answer comes';
  test('a summary finished while the next launch asks for one is kept byte for byte when ' + end, async () => {
    const { dataDir, m } = await owedCall();
    const file = path.join(m.dir, 'summary.json');
    let kept;
    const { next, sent, settled } = repairs(dataDir, m, what => {
      if (what !== 'summary') return null;
      store.writeJson(file, FINISHED.summary);
      kept = fs.readFileSync(file, 'utf8');
      return failed ? new Error('no answer') : SUMMARY_REPLY;
    });
    const text = fs.readFileSync(path.join(m.dir, 'summary.md'), 'utf8');
    await settled();
    assert.ok(sent.includes('summary'));
    assert.equal(fs.readFileSync(file, 'utf8'), kept);
    assert.equal(fs.readFileSync(path.join(m.dir, 'summary.md'), 'utf8'), text);
    await next.rec.shutdown();
  });

  test('a coach review finished while the next launch asks for one is kept byte for byte when ' + end, async () => {
    const { dataDir, m } = await owedCall();
    const file = path.join(m.dir, 'coach.json');
    let kept;
    const { next, sent, settled } = repairs(dataDir, m, what => {
      if (what !== 'coach') return SUMMARY_REPLY;
      store.writeJson(file, FINISHED.coach);
      kept = fs.readFileSync(file, 'utf8');
      return failed ? new Error('no answer') : AI_REVIEW;
    });
    await settled();
    assert.ok(sent.includes('coach'));
    assert.equal(fs.readFileSync(file, 'utf8'), kept);
    await next.rec.shutdown();
  });
}

for (const what of ['summary', 'coach']) for (const failed of [false, true]) {
  test('a ' + what + ' that failed for its own reason while the next launch asks for one keeps its mark when ' + (failed ? 'the request fails' : 'its answer comes'), async () => {
    const { dataDir, m } = await owedCall();
    const file = path.join(m.dir, what + '.json'), mark = JSON.stringify({ status: 'failed', at: 1, reason: 'credits', message: 'Not enough VideoDB credits.' });
    const { next, sent, settled } = repairs(dataDir, m, now => {
      if (now === what) fs.writeFileSync(file, mark);
      return now === what && failed ? new Error('no answer') : now === 'summary' ? SUMMARY_REPLY : AI_REVIEW;
    });
    await settled();
    assert.ok(sent.includes(what));
    assert.equal(fs.readFileSync(file, 'utf8'), mark);
    await next.rec.shutdown();
  });
}

test('a request that fails at the next launch says so only for what was missing, and changes no other file of the call', async () => {
  const { dataDir, m } = await owedCall();
  const names = ['summary.md', 'transcript.md', 'metrics.md', 'events.jsonl'];
  const read = () => names.map(name => fs.readFileSync(path.join(m.dir, name), 'utf8'));
  const before = read();
  const { next, sent, settled } = repairs(dataDir, m, () => new Error('no answer'));
  await settled();
  assert.deepEqual(sent, ['summary', 'coach']);
  assert.deepEqual(read(), before);
  assert.deepEqual(['summary.json', 'coach.json'].map(name => store.readJson(path.join(m.dir, name)).status), ['failed', 'failed']);
  await next.rec.shutdown();
});

test('a coach review finished while the summary is written at the next launch is kept, and none is asked for', async () => {
  const { dataDir, m } = await owedCall();
  const file = path.join(m.dir, 'coach.json');
  let kept;
  const { next, sent, settled } = repairs(dataDir, m, () => {
    store.writeJson(file, FINISHED.coach);
    kept = fs.readFileSync(file, 'utf8');
    return SUMMARY_REPLY;
  });
  await settled();
  assert.deepEqual(sent, ['summary']);
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  await next.rec.shutdown();
});

test('a title changed while the next launch writes the summary stays, on the call and in summary.md', async () => {
  const { dataDir, m } = await owedCall();
  const file = path.join(m.dir, 'summary.md');
  let next;
  const run = repairs(dataDir, m, what => {
    if (what === 'summary') {
      assert.equal(next.rec.renameCall(m.id, 'My own name').ok, true);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^# .*$/m, '# My own heading'));
    }
    return what === 'summary' ? SUMMARY_REPLY : null;
  });
  next = run.next;
  await run.settled();
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).title, 'My own name');
  assert.match(fs.readFileSync(file, 'utf8'), /^# My own heading\n[^]*They discussed the price\./);
  await next.rec.shutdown();
});

test('what a person wrote in summary.md while the next launch writes the summary stays byte for byte', async () => {
  const { dataDir, m } = await owedCall();
  const file = path.join(m.dir, 'summary.md'), mine = '# Mine\r\n\r\n## Overview\r\n\r\nWhat I noted myself.\r\n';
  const { next, sent, settled } = repairs(dataDir, m, what => {
    if (what !== 'summary') return null;
    fs.writeFileSync(file, mine);
    return SUMMARY_REPLY;
  });
  await settled();
  assert.ok(sent.includes('summary'));
  assert.equal(fs.readFileSync(file, 'utf8'), mine);
  await next.rec.shutdown();
});

for (const [name, first, held] of [
  ['its summary', 'summary', false],
  ['its summary, with its review held at first', 'summary', true],
  ['its review', 'coach', false],
]) {
  test('what a call is owed is asked for once a launch, also after signing in again: ' + name, async (t) => {
    const { dataDir, m } = await owedCall();
    if (first === 'coach') store.writeJson(path.join(m.dir, 'summary.json'), FINISHED.summary);
    let full = false, busy = held;
    const { renameSync, readFileSync } = fs;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (full && /(summary|coach)\.json$/.test(to)) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      return renameSync(from, to);
    });
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (busy && file === path.join(m.dir, 'coach.json')) throw Object.assign(new Error('held'), { code: 'EBUSY' });
      return readFileSync(file, ...args);
    });
    // The answer is paid for, and then neither it nor the failure can be saved.
    const { next, sent, settled } = repairs(dataDir, m, () => { full = true; return new Error('no answer'); });
    busy = false;
    await settled();
    assert.deepEqual(sent, [first]);
    full = false;
    next.rec.resumeExportPolls();
    await tick(30);
    await settled();
    assert.deepEqual(sent, [first]);
    await next.rec.shutdown();
  });
}

test('a review stays owed while nobody can read what was said, and is asked for at the launch after', async (t) => {
  const { dataDir, m, info } = await owedCall();
  store.writeJson(path.join(m.dir, 'summary.json'), FINISHED.summary);
  const { readFileSync } = fs;
  let blocked = true;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (blocked && file === path.join(m.dir, 'events.jsonl')) throw Object.assign(new Error('not allowed'), { code: 'EACCES' });
    return readFileSync(file, ...args);
  });
  const first = repairs(dataDir, m, () => null);
  await first.settled();
  assert.deepEqual(first.sent, []);
  assert.equal(first.next.rec.owed(m.id, info)?.writing, true);
  await first.next.rec.shutdown();
  blocked = false;
  const second = repairs(dataDir, m, () => null);
  await second.settled();
  assert.deepEqual(second.sent, ['coach']);
  assert.equal(second.next.rec.owed(m.id, info), null);
  await second.next.rec.shutdown();
});

test('another recording in the folder of a call that is owed its summary gets nothing at the next launch', async () => {
  const { dataDir, m, info } = await owedCall();
  fs.renameSync(m.dir, m.dir + '-original');
  fs.cpSync(m.dir + '-original', m.dir, { recursive: true });
  // Finished, so nothing of its own is left to do at launch: whatever is written comes from the note.
  store.writeJson(path.join(m.dir, 'info.json'), {
    ...info, started_at: new Date(Date.parse(info.started_at) - 30_000).toISOString(),
    status: 'complete', page_removed: true, page_pending: undefined, export: { status: 'ready', player_url: 'https://console.videodb.io/player/test' },
  });
  fs.rmSync(m.dir + '-original', { recursive: true });
  const next = setup({ dataDir });
  let sent = 0;
  next.state.generateReply = () => { sent++; return JSON.stringify(AI_REVIEW); };
  next.rec.resumeExportPolls();
  await tick(50);
  assert.equal(next.rec.summaryJobs.size, 0);
  assert.equal(sent, 0);
  for (const file of ['summary.json', 'coach.json', 'coach-review.md']) assert.equal(fs.existsSync(path.join(m.dir, file)), false, file);
  await next.rec.shutdown();
});

test('nothing is noted as owed for a call that another one replaced', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Design review' });
  const after = ctx.rec.afterMeeting;
  ctx.rec.afterMeeting = function (...args) {
    const file = path.join(m.dir, 'info.json'), info = store.readJson(file);
    store.writeJson(file, { ...info, capture_session_id: 'another' });
    return after.apply(this, args);
  };
  await ctx.rec.stop('user');
  assert.equal(fs.existsSync(path.join(ctx.dataDir, 'owed.json')), false);
  await ctx.rec.shutdown();
});

test('recovery after a crash keeps a finished summary and coach review byte for byte, and asks for nothing', async () => {
  const ctx = setup();
  const id = '2026-10-29-0900-old-call';
  const dir = P.meetingDir(ctx.dataDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.now() - 30 * 60 * 60 * 1000;
  store.writeJson(path.join(dir, 'info.json'), { meeting_id: id, title: 'Old call', page_owner: 'owner-a', media_owner: 'owner-a', status: 'recording', started_at: new Date(t0).toISOString(), capture_session_id: 'cap-9', collection_id: 'c-1' });
  store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: t0 + 40_000, src: 'me', text: 'We should talk about pricing for the team.', start: t0 + 1000, end: t0 + 30_000 });
  store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: t0 + 70_000, src: 'them', text: 'Sure, what does it cost for ten people?', start: t0 + 31_000, end: t0 + 60_000 });
  const files = ['summary.json', 'coach.json'].map(name => path.join(dir, name));
  store.writeJson(files[0], FINISHED.summary);
  store.writeJson(files[1], FINISHED.coach);
  const before = files.map(file => fs.readFileSync(file, 'utf8'));
  let sent = 0;
  ctx.state.generateReply = () => { sent++; return JSON.stringify(AI_REVIEW); };
  restedLong(dir);
  assert.deepEqual(ctx.rec.resumeExportPolls(), [id]);
  assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), before);
  await tick(50);
  assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), before);
  assert.equal(sent, 0);
  await ctx.rec.shutdown();
});

for (const how of DRIVES) {
  test('a meeting cut short by a crash gets its summary, its coach review and its page on a drive that ' + how, async (t) => {
    const ctx = setup();
    const id = '2026-10-29-0900-old-call';
    const dir = P.meetingDir(ctx.dataDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const t0 = Date.now() - 30 * 60 * 60 * 1000;
    store.writeJson(path.join(dir, 'info.json'), { meeting_id: id, title: 'Old call', page_owner: 'owner-a', media_owner: 'owner-a', status: 'recording', started_at: new Date(t0).toISOString(), capture_session_id: 'cap-9', collection_id: 'c-1' });
    store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'started', ts: t0, started_at: new Date(t0).toISOString() });
    store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: t0 + 40_000, src: 'me', text: 'We should talk about pricing for the team.', start: t0 + 1000, end: t0 + 30_000 });
    store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: t0 + 70_000, src: 'them', text: 'Sure, what does it cost for ten people?', start: t0 + 31_000, end: t0 + 60_000 });
    restedLong(dir);
    const drive = onDrive(t, how);
    ctx.state.generateReply = () => { drive.change(); return JSON.stringify(AI_REVIEW); };
    assert.deepEqual(ctx.rec.resumeExportPolls(), [id]);
    drive.change();
    assert.ok(ctx.rec.summaryJobs.has(id), 'the summary is being written');
    assert.ok(fs.existsSync(path.join(dir, 'coach-review.md')));
    await ctx.rec.reviewJobs.get(id);
    assert.equal(store.readJson(path.join(dir, 'coach.json')).status, 'ready');
    assert.equal(store.readJsonLines(path.join(dir, 'events.jsonl')).filter((e) => e.t === 'ended').length, 1);
    await ctx.rec.shutdown();
  });
}

// -------------------------------------------------------------------- credits

test('out of credits belongs to the account: signing in as another one clears it and checks the new balance; signing out clears it', async () => {
  const ctx = setup({ sdkOverrides: { usage: { credit_balance: 0 } } });
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.account.status, 'insufficient_credit');
  // Another account with credits signs in.
  ctx.state.usage = { credit_balance: 400 };
  ctx.rec.forgetCredits(true);
  assert.equal(ctx.rec.account, null, 'cleared at once, not left from the last account');
  await until(() => !ctx.rec.creditCheck, 2000, 'the new account checked');
  assert.equal(ctx.rec.account, null);
  assert.equal(store.readJson(path.join(ctx.dataDir, 'state.json')).account, null);
  // An account that is also out of credits: the check says so again.
  ctx.state.usage = { credit_balance: 0 };
  ctx.rec.forgetCredits(true);
  await until(() => ctx.rec.account && ctx.rec.account.status === 'insufficient_credit', 2000, 'the empty account flagged');
  // Signed out: nothing about any account's credits is kept.
  ctx.rec.forgetCredits(false);
  assert.equal(ctx.rec.account, null);
  await ctx.rec.shutdown();
});

test('a late credit check cannot block the next account after sign-out', async () => {
  const ctx = setup();
  let finish;
  const usage = new Promise((resolve) => { finish = resolve; });
  ctx.rec.client = async () => ({ usage: () => usage });
  const old = ctx.rec.recheckCredits();
  ctx.rec.forgetCredits(false);
  ctx.rec.client = async () => ({ usage: async () => ({ credit_balance: 9 }) });
  await ctx.rec.recheckCredits();
  finish({ credit_balance: 0 });
  await old;
  assert.equal(ctx.rec.account, null);
  assert.equal(ctx.rec.creditBalance().balance, 9);
  await ctx.rec.shutdown();
});

test('the app window balance: never waited for, read at most once a minute, unknown when unreadable, forgotten with the account', async () => {
  const ctx = setup({ sdkOverrides: { usage: { credit_balance: 12.4 } } });
  let reads = 0;
  const real = ctx.rec.client.bind(ctx.rec);
  ctx.rec.client = async () => { reads += 1; return real(); };
  let told = 0;
  assert.equal(ctx.rec.creditBalance(() => (told += 1)), null, 'nothing known yet: the first call does not wait');
  await until(() => told === 1, 2000, 'the balance read in the background');
  assert.deepEqual(ctx.rec.creditBalance(), { balance: 12.4, currency: 'USD' });
  ctx.state.usage = { credit_balance: 3 };
  assert.deepEqual(ctx.rec.creditBalance(), { balance: 12.4, currency: 'USD' }, 'within the minute: the last one, not read again');
  assert.equal(reads, 1);
  ctx.rec.balanceTried -= 60_000; // a minute on
  ctx.rec.creditBalance(() => (told += 1));
  await until(() => told === 2, 2000, 'read again after a minute');
  assert.deepEqual(ctx.rec.creditBalance(), { balance: 3, currency: 'USD' });
  // Signed out and in again, to an answer without a balance: nothing from the last account, and nothing shown.
  ctx.rec.forgetCredits(false);
  ctx.state.usage = {};
  ctx.rec.creditBalance(() => (told += 1));
  await until(() => told === 3, 2000, 'the read without a balance');
  assert.equal(ctx.rec.creditBalance(), null, 'an answer without a balance is unknown');
  assert.equal(reads, 3);
  await ctx.rec.shutdown();
});

test('after credits are added, the round button can record again without a restart (REC-13, INST-101)', async () => {
  const ctx = setup({ sdkOverrides: { usage: { credit_balance: 0 } } });
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.account.status, 'insufficient_credit');
  const still = await ctx.rec.recheckCredits();
  assert.deepEqual(still, { ok: false, console_url: BILLING_URL });
  assert.ok(ctx.rec.account);
  ctx.state.usage = { credit_balance: 12 };
  assert.deepEqual(await ctx.rec.recheckCredits(), { ok: true });
  assert.equal(ctx.rec.account, null);
  assert.equal(store.readJson(path.join(ctx.dataDir, 'state.json')).account, null);
  await started(ctx);
  assert.equal(ctx.rec.status, 'recording');
  await ctx.rec.shutdown();
});

test('credits running out mid-call are said on the controls, and the recording continues (UI-24)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  await ctx.rec.setMuted('me', true);
  await settled(m);
  ctx.state.fail.startTranscript = [Object.assign(new Error('Request failed'), { response: { status: 402, data: { message: 'Insufficient credit' } } })];
  await ctx.rec.setMuted('me', false);
  await settled(m);
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(flashed(ctx, /^Out of credits\. Still recording; add credits for the live transcript\.$/).length, 1);
  assert.ok(ctx.notes.some((n) => n.title === 'Call.md' && /^Out of VideoDB credits\./.test(n.body)));
  await ctx.rec.shutdown();
});

// ------------------------------------------------------------- busy, lookups

test('the status says busy while a stop or a coach review runs, so updates wait (INST-53)', async () => {
  const ctx = setup();
  let release;
  const gate = new Promise((r) => (release = r));
  ctx.state.generateReply = JSON.stringify(AI_REVIEW);
  const m = await talkedMeeting(ctx);
  const generate = ctx.conn.getCollection;
  ctx.conn.getCollection = async (id) => {
    const c = await generate(id);
    const g = c.generateText;
    c.generateText = async (...a) => {
      await gate;
      return g(...a);
    };
    return c;
  };
  await ctx.rec.stop();
  const snap = ctx.rec.publish();
  assert.equal(snap.busy, true);
  assert.ok(snap.busy_with.includes('coach_review'));
  assert.ok(snap.busy_with.includes('export'));
  release();
  await ctx.rec.reviewJobs.get(m.id);
  ctx.state.exported = true;
  await until(() => !ctx.rec.exportPolls.has(m.id), 1000, 'the recording link');
  assert.equal(ctx.rec.publish().busy, false);
  await ctx.rec.shutdown();
});

test('meetings are found by their title words, and a miss says which meetings exist (CL-06 to CL-10)', async () => {
  const ctx = setup();
  ctx.state.exported = true;
  const m = await started(ctx, { title: 'Design review' });
  await ctx.rec.stop();
  await ctx.rec.checkExport(m.id);
  const share = await ctx.rec.share({ meeting: 'design review' });
  assert.equal(share.ok, true);
  assert.equal(share.meeting_id, m.id);
  const miss = await ctx.rec.share({ meeting: 'pricing call' });
  assert.equal(miss.ok, false);
  assert.equal(miss.message, 'No meeting matches "pricing call". Recent meetings: "Design review".');
  const ghost = await ctx.rec.clip({ meeting: '2026-01-01-0000-ghost', start: '00:01', end: '00:05' });
  assert.match(ghost.message, /^No meeting matches "2026-01-01-0000-ghost"/);
  await ctx.rec.shutdown();
});

// ---------------------------------------------------------------- live agents

test('live agents follow a new connection, and one added while a side is muted does not start its transcript (REC-53, REC-54)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  await ctx.rec.setMuted('them', true);
  const r = await ctx.rec.watch({ prompt: 'Flag every competitor mention' });
  assert.equal(r.ok, true);
  const configs = ctx.state.indexConfigs;
  assert.equal(configs.find((c) => c.id === 'rts-mic').autoStartTranscript, undefined);
  assert.equal(configs.find((c) => c.id === 'rts-sys').autoStartTranscript, false);
  const before = ctx.state.alerts.length;
  const oldAlert = r.watcher.alerts.find((a) => a.src === 'me').alert_id;
  const ws = m.sockets.me;
  await ws.close();
  await until(() => ctx.state.alerts.length === before + 1, 1000, 'the alert on the new connection');
  const alert = ctx.state.alerts[ctx.state.alerts.length - 1];
  assert.equal(alert.wsId, m.sockets.me.connectionId);
  assert.equal(m.watchers[0].alerts.find((a) => a.src === 'me').alert_id, `al-${ctx.state.alerts.length}`);
  await until(() => ctx.state.disabledAlerts.includes(oldAlert), 500, 'the old alert switched off');
  await ctx.rec.shutdown();
});

test('a session that asked to follow "the next meeting" still follows one that starts much later (CL-41)', async () => {
  const ctx = setup();
  const old = Date.now() - 3 * 60 * 60 * 1000;
  store.writeJson(path.join(ctx.dataDir, 'follow.json'), {
    entries: [
      { dir: '/work/next', mode: 'meeting', meeting_id: null, at: old, next: true },
      { dir: '/work/stale-start', mode: 'meeting', meeting_id: null, at: old },
    ],
  });
  const m = await started(ctx);
  const entries = store.readJson(path.join(ctx.dataDir, 'follow.json')).entries;
  assert.deepEqual(entries.map((e) => [e.dir, e.meeting_id]), [['/work/next', m.id]]);
  await ctx.rec.shutdown();
});

test('a broken index.md never keeps a meeting from being saved (REC-102)', async () => {
  const ctx = setup();
  fs.mkdirSync(path.join(ctx.dataDir, 'index.md'));
  const m = await talkedMeeting(ctx);
  const r = await ctx.rec.stop();
  assert.equal(r.saved, true);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).status, 'processing');
  assert.ok(fs.existsSync(path.join(m.dir, 'coach-review.md')));
  assert.ok(ctx.rec.exportPolls.has(m.id));
  await ctx.rec.shutdown();
});

/** Three meetings in index.md, and every read of it that `refuse(n)` names fails. */
function heldIndex(t, ctx, refuse, code = 'EBUSY') {
  const file = ctx.rec.paths.index;
  const entry = (n) => ({ date: `2026-10-0${n}`, name: `Call ${n}`, path: `2026-10-0${n}-1030-call-${n}`, duration: '5m' });
  const before = [1, 2, 3].reduce((text, n) => updateIndex(text, entry(n)), '');
  store.writeFileAtomic(file, before);
  const read = fs.readFileSync;
  const held = { file, before, earlier: [3, 2, 1].map((n) => entry(n).path), reads: 0 };
  held.mock = t.mock.method(fs, 'readFileSync', function (target, ...rest) {
    if (target === file && refuse(++held.reads)) throw Object.assign(new Error(`${code}: ${file}`), { code });
    return read.call(this, target, ...rest);
  }).mock;
  held.rows = () => parseIndex(read(file, 'utf8')).map((e) => e.path);
  held.skipped = () => ctx.logs.filter((l) => l.msg.startsWith('index row skipped'));
  return held;
}

for (const code of ['EBUSY', 'EACCES', 'EIO']) {
  test(`an index.md that cannot be read (${code}) keeps every row, and the meeting is still saved`, async (t) => {
    const ctx = setup();
    const m = await talkedMeeting(ctx);
    const index = heldIndex(t, ctx, () => true, code);
    ctx.rec.writes.timing.waitMs = 60;
    const stopped = await ctx.rec.stop();
    assert.equal(stopped.saved, true);
    assert.equal(store.readJson(path.join(m.dir, 'info.json')).status, 'processing');
    await until(() => index.skipped().length);
    await tick(60);
    assert.ok(index.reads > 1, 'it was tried again');
    index.mock.restore();
    assert.equal(fs.readFileSync(index.file, 'utf8'), index.before, 'index.md is unchanged');
    // One line, with no name and no path.
    const lines = index.skipped();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].msg, `index row skipped: ${code}`);
    assert.deepEqual(Object.keys(lines[0]).filter((key) => !['level', 'msg'].includes(key) && lines[0][key] !== undefined), []);
    // The next meeting is listed beside the earlier ones.
    const next = await talkedMeeting(ctx);
    await ctx.rec.stop();
    assert.deepEqual(index.rows(), [next.id, ...index.earlier]);
    await ctx.rec.shutdown();
  });
}

for (const refused of [1, 2]) {
  test(`an index.md that is busy for ${refused} read${refused > 1 ? 's' : ''} still gets the meeting's row`, async (t) => {
    const ctx = setup();
    const m = await talkedMeeting(ctx);
    const index = heldIndex(t, ctx, (n) => n <= refused);
    assert.equal((await ctx.rec.stop()).saved, true);
    await until(() => index.rows().length === 4);
    assert.deepEqual(index.rows(), [m.id, ...index.earlier]);
    assert.ok(index.reads > refused);
    assert.deepEqual(index.skipped(), []);
    await ctx.rec.shutdown();
  });
}

test('an index.md that cannot be read for another reason is left alone at once', async (t) => {
  const ctx = setup();
  await talkedMeeting(ctx);
  const index = heldIndex(t, ctx, () => true, 'EISDIR');
  assert.equal((await ctx.rec.stop()).saved, true);
  await tick(60);
  assert.equal(index.reads, 1);
  assert.deepEqual(index.rows(), index.earlier);
  assert.deepEqual(index.skipped().map((l) => l.msg), ['index row skipped: EISDIR']);
  await ctx.rec.shutdown();
});

test('an index.md that cannot be replaced is logged without a name or a path, and the meeting is saved', async (t) => {
  const ctx = setup();
  const m = await talkedMeeting(ctx);
  const index = heldIndex(t, ctx, () => false);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === index.file) throw Object.assign(new Error(`EPERM: ${from} -> ${to}`), { code: 'EPERM' });
    return rename(from, to);
  });
  ctx.rec.writes.timing.waitMs = 60;
  assert.equal((await ctx.rec.stop()).saved, true);
  await until(() => index.skipped().length);
  assert.equal(fs.readFileSync(index.file, 'utf8'), index.before);
  const lines = ctx.logs.filter((l) => /index/.test(l.msg));
  assert.deepEqual(lines.map((l) => l.msg), ['index row skipped: EPERM']);
  assert.ok(![m.id, m.title, ctx.dataDir].some((text) => JSON.stringify(lines).includes(text)));
  await ctx.rec.shutdown();
});

test('Stop does not wait for a busy index.md, and Quit does', async (t) => {
  const ctx = setup();
  const m = await talkedMeeting(ctx);
  let busy = true;
  const index = heldIndex(t, ctx, () => busy);
  assert.equal((await ctx.rec.stop()).saved, true);
  assert.ok(index.reads > 0);
  assert.deepEqual(index.rows(), index.earlier);
  const quitting = ctx.rec.shutdown();
  busy = false;
  await quitting;
  assert.deepEqual(index.rows(), [m.id, ...index.earlier]);
});

for (const change of ['gone', 'replaced']) {
  test(`a meeting that is ${change} while index.md is busy gets no row`, async (t) => {
    const ctx = setup();
    const m = await talkedMeeting(ctx);
    let busy = true;
    const index = heldIndex(t, ctx, () => busy);
    await ctx.rec.stop();
    assert.ok(index.reads > 0);
    const infoFile = path.join(m.dir, 'info.json');
    const info = store.readJson(infoFile);
    if (change === 'gone') fs.rmSync(m.dir, { recursive: true });
    else store.writeJson(infoFile, { ...info, started_at: '2026-10-09T10:30:00.000Z' });
    busy = false;
    await Promise.all(ctx.rec.indexWrites);
    assert.deepEqual(index.rows(), index.earlier);
    assert.deepEqual(index.skipped(), []);
    await ctx.rec.shutdown();
  });
}

test('a sleep during a recording is written down, and clip times leave it out (REC-71, REC-155)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  m.startedAt -= 20 * 60_000; // twenty minutes in
  ctx.rec.onSleep();
  m.sleptAt = Date.now() - 600_000;
  ctx.rec.onWake();
  const slept = eventsOf(m).find((e) => e.t === 'slept');
  assert.ok(slept && slept.to - slept.from >= 600_000);
  const T = require('../lib/transcript');
  const wallSec = (slept.to - m.startedAt) / 1000 + 30;
  assert.ok(Math.abs(T.recordingOffset(eventsOf(m), m.startedAt, wallSec) - (wallSec - (slept.to - slept.from) / 1000)) < 0.01);
  await ctx.rec.shutdown();
});

test('a capture that hangs at stop is ended, and the meeting is still saved promptly (UI-20)', async () => {
  const ctx = setup();
  const m = await started(ctx);
  FakeCaptureClient.hang.add('stop');
  FakeCaptureClient.hang.add('shutdown');
  const began = Date.now();
  const r = await ctx.rec.stop();
  assert.ok(Date.now() - began < 1500, `stop took ${Date.now() - began} ms`);
  assert.equal(r.saved, true);
  assert.equal(store.readJson(path.join(m.dir, 'info.json')).status, 'processing');
  await until(() => FakeCaptureClient.instances[0].calls.some((c) => c[0] === 'kill'), 1000, 'the capture process ended');
  await ctx.rec.shutdown();
});

test('out of credits is caught before recording with the usage answer as the SDK gives it (creditBalance)', async () => {
  const ctx = setup({ sdkOverrides: { usage: { creditBalance: 0, totalUsed: 40 } } });
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.m, null);
  assert.equal(ctx.rec.account.status, 'insufficient_credit');
  assert.equal(FakeCaptureClient.instances.length, 0, 'nothing started, nothing charged');
  ctx.state.usage = { creditBalance: 5 };
  assert.deepEqual(await ctx.rec.recheckCredits(), { ok: true });
  await ctx.rec.shutdown();
});

// ------------------------------------------------- after the fixes: what the gaps between them needed

const AI = require('../lib/coach-ai');
const R = require('../lib/review');

test('metrics.md leaves a muted stretch out of talk share and says how long it was', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Muted call' });
  beganEarlier(m, 5 * MIN);
  ctx.rec.append(m, { t: 'muted', src: 'them', muted: true, ts: m.startedAt + 60_000 });
  ctx.rec.append(m, { t: 'muted', src: 'them', muted: false, ts: m.startedAt + 180_000 });
  say(m, 'me', 'Let me walk you through the plan while you are muted.', 70, 60);
  say(m, 'them', 'Back now. That makes sense.', 200, 10);
  await tick(30);
  await ctx.rec.stop();
  assert.match(fs.readFileSync(path.join(m.dir, 'metrics.md'), 'utf8'), /The other side was muted for 2m, so talk share leaves that time out\./);
  await ctx.rec.shutdown();
});

test('the AI coach counts Japanese and Chinese words too, and only a live tip has a token limit', async () => {
  const ctx = setup();
  ctx.state.generateReply = JSON.stringify({ tip: '予算について聞いてみましょう。' });
  const m = await started(ctx, { title: '価格の打ち合わせ' });
  m.startedAt -= 4 * MIN;
  const jp = '価格についてもう少し詳しく教えていただけますか。チームの人数は十人です。';
  for (let i = 0; i < 5; i += 1) say(m, i % 2 ? 'them' : 'me', jp, 30 + i * 20, 15);
  await tick(30);
  assert.equal(ctx.rec.maybeAiTip(m, Date.now()), true, 'enough was said in the last five minutes, though nothing has spaces');
  await m.ai.job;
  assert.equal(ctx.state.generated[0].options.maxTokens, AI.TIP_MAX_TOKENS);
  await ctx.rec.shutdown();

  const ctx2 = setup();
  ctx2.state.generateReply = JSON.stringify(AI_REVIEW);
  const m2 = await talkedMeeting(ctx2);
  await ctx2.rec.stop();
  await ctx2.rec.reviewJobs.get(m2.id);
  await ctx2.rec.summaryJobs.get(m2.id);
  const written = ctx2.state.generated.filter((g) => g.model === 'pro');
  assert.ok(written.length >= 2, 'the summary and the coach review');
  // The larger model thinks before it writes, and a limit counts both: used up by the thinking, it leaves no answer.
  assert.deepEqual(written.map((g) => g.options.maxTokens), written.map(() => undefined));
  await ctx2.rec.shutdown();
});

test('a start that fails at the sign-in step says why in the sign-in question and a notification, not again in a message', async () => {
  const timedOut = Object.assign(new Error('Sign-in took too long, so it stopped. Click Sign in to try again.'), { code: 'signin_timeout' });
  const ctx = setup({
    signedIn: false,
    signIn: async () => {
      throw timedOut;
    },
  });
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(ctx.rec.lastError, timedOut.message, 'what the sign-in question shows (main.js)');
  assert.equal(flashed(ctx, /Recording did not start/).length, 0);
  const note = ctx.notes.pop();
  assert.equal(note.title, 'Call.md');
  assert.equal(note.body, `Recording did not start. ${timedOut.message}`);
  await ctx.rec.shutdown();

  // Cancel on the sign-in question: the start is called off without a second message.
  let release;
  const ctx2 = setup({ signedIn: false, signIn: () => new Promise((r) => (release = r)) });
  ctx2.rec.start({});
  await until(() => ctx2.rec.status === 'signin', 1000, 'the sign-in wait');
  const r = await ctx2.rec.stop('signin');
  assert.equal(r.cancelled, true);
  assert.equal(flashed(ctx2, /Recording cancelled/).length, 0);
  release({});
  await ctx2.rec.shutdown();
});

test('capture 0.3.5 meeting signals are kept, logged with the app id and saved in the meeting; a path or a bad id is never kept', async () => {
  const ctx = setup();
  const m = await started(ctx);
  const client = FakeCaptureClient.instances.at(-1);
  client.emit('meeting-detected', { event: 'meeting-detected', timestamp: '2026-11-26T10:00:00Z', camera: false, microphone: true, app: 'us.zoom.xos' });
  assert.deepEqual(ctx.rec.meeting, { kind: 'detected', at: Date.parse('2026-11-26T10:00:00Z'), camera: false, microphone: true, app: 'us.zoom.xos', active: true });
  client.emit('meeting-detected', { event: 'meeting-detected', timestamp: 'x', camera: true, microphone: false, app: '/Applications/zoom.us.app' });
  assert.equal(ctx.rec.meeting.app, null, 'a path is not an app id');
  client.emit('meeting-ended', { event: 'meeting-ended', timestamp: '2026-11-26T10:30:15Z', lastActiveAt: '2026-11-26T10:30:00Z' });
  assert.equal(ctx.rec.meeting.active, false);
  assert.equal(ctx.rec.meeting.lastActiveAt, Date.parse('2026-11-26T10:30:00Z'));
  assert.deepEqual(eventsOf(m).filter((e) => e.t === 'meeting').map((e) => [e.kind, e.app || null, e.microphone ?? null]), [['detected', 'us.zoom.xos', true], ['detected', null, false], ['ended', null, null]]);
  assert.ok(ctx.logs.some((l) => l.msg === 'meeting detected' && l.app === 'us.zoom.xos'));
  assert.equal(ctx.rec.status, 'recording', 'a signal never stops or starts anything');
  await ctx.rec.shutdown();
});

test('between recordings the call watch keeps a capture process that records nothing; it ends before a recording starts and comes back after', async () => {
  const ctx = setup({ meetingWatch: true });
  await ctx.rec.tick();
  await ctx.rec.meetingWatch.job;
  assert.equal(ctx.rec.meetingWatch.status(), 'on');
  const watcher = FakeCaptureClient.instances.at(-1);
  watcher.emit('meeting-detected', { event: 'meeting-detected', timestamp: new Date().toISOString(), camera: false, microphone: true, app: 'us.zoom.xos' });
  assert.equal(ctx.rec.meeting.app, 'us.zoom.xos');
  const m = await started(ctx);
  assert.equal(watcher.ended, true, 'the watch stepped aside: only one capture process may run');
  assert.equal(ctx.rec.meetingWatch.status(), 'off');
  assert.notEqual(m.capture.client, watcher, 'the recording has its own capture process');
  await ctx.rec.tick();
  assert.equal(ctx.rec.meetingWatch.status(), 'off', 'never during a recording');
  await ctx.rec.stop();
  await until(() => !ctx.rec.delivery.busy() && !ctx.rec.delivery.kept, 4000);
  await ctx.rec.tick();
  await ctx.rec.meetingWatch.job;
  assert.equal(ctx.rec.meetingWatch.status(), 'on', 'back once nothing else needs the capture program');
  patchSettings(ctx.settingsFile, { detect_calls: false });
  await ctx.rec.tick();
  assert.equal(ctx.rec.meetingWatch.status(), 'off', 'Detected calls off: no capture process for it');
  await ctx.rec.shutdown();
});

test('a call with only a time for a name is named from its transcript when it ends; a calendar or given name stays', async () => {
  for (const [opts, renamed] of [[{}, true], [{ title: 'Board meeting' }, false]]) {
    const ctx = setup();
    ctx.state.generateReply = (prompt) => (/Name this call/.test(prompt) ? JSON.stringify({ title: 'Q3 budget review with Priya' }) : null);
    const m = await started(ctx, opts);
    const t0 = m.startedAt;
    const lines = ['Thanks for joining, shall we go through the Q3 budget today?', 'Sure, the budget plan is almost ready but marketing is not final.', 'Can you close the marketing number by Thursday morning please?', 'Yes, I will chase it today and send the numbers by Thursday.', 'Great, then we review everything together on Friday afternoon.'];
    lines.forEach((text, i) => m.sockets[i % 2 ? 'them' : 'me'].push({ channel: 'transcript', data: { text, is_final: true, start: (t0 + i * 6000) / 1000, end: (t0 + i * 6000 + 5000) / 1000 } }));
    await tick(30);
    const id = m.id;
    await ctx.rec.stop();
    const infoFile = path.join(P.meetingDir(ctx.dataDir, id), 'info.json');
    if (renamed) await until(() => store.readJson(infoFile, {}).title_source === 'ai', 2000, 'the name');
    else await tick(300);
    const named = store.readJson(infoFile, {}).title_source === 'ai' ? store.readJson(infoFile, {}) : null;
    if (renamed) {
      assert.ok(named, 'named');
      assert.equal(named.title, 'Q3 budget review with Priya');
      assert.match(named.title_was, /^Meeting at /);
      assert.match(fs.readFileSync(path.join(P.meetingDir(ctx.dataDir, id), 'transcript.md'), 'utf8'), /^# Transcript: Q3 budget review with Priya/);
      assert.ok(!ctx.logs.some((l) => JSON.stringify(l).includes('Q3 budget review')), 'the name never goes into the log');
    } else {
      assert.equal(named, null, 'a given name stays');
      assert.equal(store.readJson(infoFile, {}).title, 'Board meeting');
    }
    await ctx.rec.shutdown();
  }
});

test("the recorder's notices (capture 0.3.4): a silent microphone, no sound, the disk filling up and full; unknown codes are left alone", async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Weekly sync' });
  const client = m.capture.client;
  const notice = (code, extra = {}) => client.emit('recording-notice', { code, severity: 'warning', active: true, recordingId: 'r1', ...extra });

  notice('MIC_SILENT', { source: 'mic:default' });
  assert.ok(m.notices.MIC_SILENT, 'the dot on the mic button');
  assert.equal(flashed(ctx, /^Silent\. Check the input in System Settings, Sound\.$/).length, 1);
  notice('MIC_SILENT', { source: 'mic:default' });
  assert.equal(flashed(ctx, /^Silent\. Check the input/).length, 1, 'said once while it lasts');
  notice('MIC_SILENT', { active: false });
  assert.equal(m.notices.MIC_SILENT, null);

  notice('AUDIO_IDLE', { minutesIdle: 5 });
  assert.equal(m.ask.kind, 'quiet');
  assert.equal(lastPill(ctx).text, 'Meeting over?');
  assert.deepEqual(lastPill(ctx).actions.map((a) => a.id), ['stop', 'keep']);
  notice('AUDIO_IDLE', { active: false });
  assert.equal(m.ask, null, 'sound again: the question goes');

  notice('LOW_STORAGE', { minutesLeft: 8 });
  assert.equal(flashed(ctx, /^Disk almost full: about 8 minutes left\./).length, 1);
  const left = ctx.rec.storageLeftMs(m);
  assert.ok(left > 7.9 * 60_000 && left <= 8 * 60_000, String(left));

  notice('SOMETHING_NEW');
  assert.equal(ctx.rec.status, 'recording', 'an unknown code changes nothing');

  notice('STORAGE_STOPPED', { severity: 'critical' });
  await ctx.rec.stopPromise;
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(flashed(ctx, /^Recording stopped: the disk is full\. What was recorded is kept\.$/).length, 1);
  assert.ok(eventsOf(m).some((e) => e.t === 'ended' && e.reason === 'storage'));
  await ctx.rec.shutdown();
});

test('capture 0.3.10 battery: a low battery says so once per low edge; at the stop the recording ends and is kept, saying so in the approved words', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Weekly sync' });
  const client = m.capture.client;
  const notice = (code, extra = {}) => client.emit('recording-notice', { code, severity: 'warning', active: true, recordingId: 'r1', ...extra });
  const said = () => flashed(ctx, /^Battery low\. Plug in to keep recording\.$/).length;

  notice('LOW_BATTERY', { batteryPercent: 18 });
  assert.equal(said(), 1);
  assert.ok(m.notices.LOW_BATTERY);
  notice('LOW_BATTERY', { batteryPercent: 17 });
  assert.equal(said(), 1, 'once per low-battery edge');
  notice('LOW_BATTERY', { active: false, batteryPercent: 40 });
  assert.equal(m.notices.LOW_BATTERY, null);
  assert.equal(ctx.rec.status, 'recording', 'nothing else changes');
  notice('LOW_BATTERY', { batteryPercent: 19 });
  assert.equal(said(), 2, 'a new edge says it again');
  notice('LOW_BATTERY', { active: false });
  // A computer without a battery reports none: nothing is said.
  notice('LOW_BATTERY', { batteryPercent: null });
  assert.equal(said(), 2);
  // An end that carries no percent still ends the edge: the next low battery is said (17, then over with no percent, then 19).
  notice('LOW_BATTERY', { batteryPercent: 17 });
  assert.equal(said(), 3);
  notice('LOW_BATTERY', { active: false, batteryPercent: null });
  assert.equal(m.notices.LOW_BATTERY, null, 'not left latched');
  notice('LOW_BATTERY', { batteryPercent: 19 });
  assert.equal(said(), 4, 'the next warning is not suppressed');
  notice('LOW_BATTERY', { active: false });

  notice('BATTERY_STOPPED', { severity: 'critical', batteryPercent: 5 });
  await ctx.rec.stopPromise;
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(flashed(ctx, /^Recording stopped: battery low\. The call so far is saved\.$/).length, 1);
  assert.ok(ctx.notes.some((n) => n.body.startsWith('\u201cWeekly sync\u201d stopped: battery low. The call so far is saved.')), JSON.stringify(ctx.notes.map((n) => n.body)));
  assert.ok(eventsOf(m).some((e) => e.t === 'ended' && e.reason === 'battery'));
  assert.equal(flashed(ctx, /did not start|could not be saved/).length, 0, 'no failure is shown');
  await ctx.rec.shutdown();
});

test('capture 0.3.10 battery: a start refused for the battery says so, once, and is not tried again', async () => {
  const ctx = setup();
  FakeCaptureClient.failWith = new Error(JSON.stringify({ code: 'INSUFFICIENT_BATTERY', message: 'Battery too low to start', batteryPercent: 4 }));
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.logs.filter((l) => l.msg === 'start failed, trying once more').length, 0);
  assert.equal(FakeCaptureClient.instances.length, 1);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(flashed(ctx, /^Recording did not start\. The battery is too low\. Plug in, then try again\.$/).length, 1);
  assert.ok(ctx.notes.some((n) => n.body === 'Recording did not start. The battery is too low. Plug in, then try again.'));
  await ctx.rec.shutdown();
});

test('capture 0.3.10 system notices: an overloaded computer is a log line at its edges, nothing on screen; losing the live streams mid-recording never says the call has no live transcript', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Weekly sync' });
  const client = m.capture.client;
  const notice = (code, extra = {}) => client.emit('recording-notice', { code, severity: 'warning', active: true, recordingId: 'r1', ...extra });
  const before = flashed(ctx, /./).length;
  const logsAbout = () => ctx.logs.filter((l) => /overload|recorder notice/.test(l.msg) && (!l.code || l.code === 'SYSTEM_OVERLOADED')).length;
  const logs0 = logsAbout();
  let published = 0;
  const publish = ctx.rec.publish.bind(ctx.rec);
  ctx.rec.publish = (...a) => {
    published += 1;
    return publish(...a);
  };

  notice('SYSTEM_OVERLOADED');
  notice('SYSTEM_OVERLOADED');
  assert.equal(logsAbout() - logs0, 1, 'two identical notices: one line in all, the generic notice entry included');
  assert.equal(ctx.logs.filter((l) => /this computer is overloaded/.test(l.msg)).length, 1, 'logged at the edge only');
  notice('SYSTEM_OVERLOADED', { active: false });
  notice('SYSTEM_OVERLOADED', { active: false });
  assert.equal(logsAbout() - logs0, 2, 'and one line when it ends, however often it is said');
  assert.equal(ctx.logs.filter((l) => /the overload is over/.test(l.msg)).length, 1);
  assert.equal(published, 0, 'nothing was published: nothing shown changed');
  ctx.rec.publish = publish;
  assert.equal(flashed(ctx, /./).length, before, 'nothing is shown');
  assert.equal(ctx.rec.status, 'recording');
  assert.equal(ctx.notes.length, 0);

  assert.ok(m.streams.me || m.streams.them, 'the live streams had come');
  notice('LIVE_UNAVAILABLE');
  notice('LIVE_UNAVAILABLE');
  assert.equal(flashed(ctx, /^Live transcript not available for this call/).length, 0, 'it had begun, so it is only away (live-gap.test.js)');
  assert.equal(ctx.rec.status, 'recording', 'the recording goes on');
  await ctx.rec.stop();
  await ctx.rec.shutdown();
});


test('capture 0.3.10 start errors: a window that cannot be seen says so in the approved words, once, and is not tried again', async () => {
  const ctx = setup();
  FakeCaptureClient.failWith = new Error(JSON.stringify({ code: 'NATIVE_START_FAILED', message: 'No frame was written within 3 seconds' }));
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.logs.filter((l) => l.msg === 'start failed, trying once more').length, 0);
  assert.equal(FakeCaptureClient.instances.length, 1);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(flashed(ctx, /^Recording did not start\. Call\.md can't see that window\. Wake the display or choose another window\.$/).length, 1);
  assert.ok(ctx.notes.some((n) => n.body === "Recording did not start. Call.md can't see that window. Wake the display or choose another window."));
  await ctx.rec.shutdown();
});


test("capture 0.3.10: a capture program that cannot use the disk at startup says so in the approved words, once, and is not tried again", async () => {
  const ctx = setup();
  FakeCaptureClient.errorBeforeStart = { code: 'RECORDING_STATE_ERROR', message: 'Cannot open the recording state' };
  FakeCaptureClient.failWith = new Error('SDK not initialized or binary process is not running.');
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.logs.filter((l) => l.msg === 'start failed, trying once more').length, 0);
  assert.equal(FakeCaptureClient.instances.length, 1);
  assert.equal(ctx.rec.status, 'idle');
  const text = "Recording did not start. Call.md can't save to this disk. Check the disk, then try again.";
  assert.equal(flashed(ctx, /^Recording did not start\. Call\.md can't save to this disk\. Check the disk, then try again\.$/).length, 1);
  assert.ok(ctx.notes.some((n) => n.body === text));
  await ctx.rec.shutdown();
});

test("capture 0.3.10: a capture program that says it cannot use the disk and then never answers the start gives the storage text, not the timeout, and no second try", async () => {
  const ctx = setup();
  FakeCaptureClient.errorBeforeStart = { code: 'RECORDING_STATE_ERROR', message: 'Cannot open the recording state' };
  FakeCaptureClient.startHangs = 1;
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(ctx.logs.filter((l) => l.msg === 'start failed, trying once more').length, 0);
  assert.equal(FakeCaptureClient.instances.length, 1, 'one capture process');
  assert.ok(FakeCaptureClient.instances[0].calls.some((c) => c[0] === 'kill'), 'the hung process was still ended');
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(flashed(ctx, /^Recording did not start\. Call\.md can't save to this disk\. Check the disk, then try again\.$/).length, 1);
  assert.equal(flashed(ctx, /time|Could not reach/i).length, 0, 'no timeout text');
  await ctx.rec.shutdown();
});

test('video quality: 1080p from Settings goes to the recorder; a recorder that refuses it records 720p, and nothing else changes', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { video_quality: '1080p' });
  const m = await started(ctx, { title: 'Design review' });
  const client = FakeCaptureClient.instances.find((c) => c.calls.some((x) => x[0] === 'start'));
  assert.equal(client.calls.find((c) => c[0] === 'start')[1].resolution, '1080p');
  await ctx.rec.stop();
  assert.ok(m.id);
  await ctx.rec.shutdown();

  const refused = setup();
  patchSettings(refused.settingsFile, { video_quality: '1080p' });
  FakeCaptureClient.failWith = null;
  const orig = FakeCaptureClient.prototype.startSession;
  let tries = 0;
  FakeCaptureClient.prototype.startSession = async function (cfg) {
    tries += 1;
    if (cfg.resolution === '1080p') throw new Error('{"code":"INVALID_RESOLUTION","message":"1080p is not supported"}');
    return orig.call(this, cfg);
  };
  try {
    await started(refused, { title: 'Design review' });
    assert.equal(refused.rec.status, 'recording');
    assert.equal(tries, 2, 'once at 1080p, once at the default');
    assert.ok(refused.logs.some((l) => l.msg === 'the recorder refused the video quality, recording in 720p'));
  } finally {
    FakeCaptureClient.prototype.startSession = orig;
  }
  await refused.rec.shutdown();
});

test('the name a recording gets in VideoDB carries its date, in the person\'s date format', () => {
  const { videoName } = require('../lib/recorder');
  const started_at = new Date(2026, 10, 24, 11, 2).toISOString();
  const gb = { locale: 'en-GB' };
  assert.equal(videoName({ title: 'Pricing call', started_at }, gb), 'Pricing call · 24 Nov 2026', 'a named call');
  assert.equal(videoName({ title: 'Meeting at 11:02', started_at }, gb), 'Meeting on 24 Nov 2026 at 11:02');
  assert.equal(videoName({ title: 'Meeting at 11:02 AM', started_at }, gb), 'Meeting on 24 Nov 2026 at 11:02 AM', 'the 12-hour titles Call.md writes');
  assert.equal(videoName({ title: 'Meeting at 7:38\u202fPM', started_at }, gb), 'Meeting on 24 Nov 2026 at 7:38 PM', 'with the narrow space hhmm writes');
  assert.equal(videoName({ title: '', started_at }, gb), 'Meeting on 24 Nov 2026');
  assert.equal(videoName({}), 'Meeting');
  assert.equal(videoName({ title: 'Pricing call' }, gb), 'Pricing call', 'no start: no date');
  assert.equal(videoName({ title: 'Pricing call · 24 Nov 2026', started_at }, gb), 'Pricing call · 24 Nov 2026', 'never twice');
  assert.equal(videoName({ title: 'Pricing call', started_at }, { locale: 'en-US' }), 'Pricing call · Nov 24, 2026');
  assert.equal(videoName({ title: 'Pricing call', started_at }, { locale: 'de-DE' }), 'Pricing call · 24. Nov. 2026');
  const long = videoName({ title: 'x'.repeat(300), started_at }, gb);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith(' · 24 Nov 2026'), 'a long title is cut, the date kept');
});

test('earlier names are recognised as Call.md\'s, so the one-time rename never touches a name the person chose', () => {
  const { earlierVideoNames } = require('../lib/recorder');
  const started_at = new Date(2026, 10, 24, 11, 2).toISOString();
  const names = earlierVideoNames({ title: 'Acme pricing', title_was: 'Meeting at 11:02', started_at, label: { name: 'Acme pricing · 24 Nov 2026' } });
  for (const n of ['Acme pricing', 'Meeting at 11:02', 'Meeting on 24 Nov 2026 at 11:02', 'Acme pricing · 24 Nov 2026', 'Meeting']) assert.ok(names.has(n), n);
  assert.equal(names.has('Board review with Sam'), false);
});

test('a start VideoDB refuses gets one plain sentence, never the server text', () => {
  const { plainStartError } = require('../lib/recorder');
  const raw = new Error('Internal error: Server error: Status: 403 Forbidden, Body: {"error_code":403,"message":"Unauthorized access to session","success":false}\n');
  assert.equal(plainStartError(raw), 'VideoDB did not accept this recording. Try again; if it keeps happening, sign out and in again.');
  assert.equal(plainStartError(new Error('Error 403: Recorder token issuance requires a console session or an unrestricted API key.')), 'VideoDB did not accept this recording. Try again; if it keeps happening, sign out and in again.');
  assert.equal(plainStartError(new Error('fetch failed')), 'Could not reach VideoDB. Check the internet connection, then try again.');
  assert.equal(plainStartError(new Error('Record.md is using the VideoDB recorder. Quit Record.md, then record.')), 'Record.md is using the VideoDB recorder. Quit Record.md, then record.');
});

test('dictation and its unnamed end stay out of idle detection and live calls', async () => {
  const ctx = setup();
  const told = [];
  ctx.rec.d.ui.meeting = (signal) => told.push(signal.kind);
  const flow = { kind: 'detected', app: 'com.electron.wispr-flow', microphone: true };
  const zoom = { ...flow, app: 'us.zoom.xos' };
  const end = { kind: 'ended' };
  ctx.rec.onMeetingSignal(null, flow);
  assert.ok(!ctx.rec.idleCall);
  ctx.rec.onMeetingSignal(null, end);
  const m = await started(ctx);
  ctx.rec.onMeetingSignal(m, flow);
  assert.ok(!m.callApp);
  ctx.rec.onMeetingSignal(m, end);
  assert.deepEqual(told, []);
  ctx.rec.onMeetingSignal(m, zoom);
  ctx.rec.onMeetingSignal(m, flow);
  ctx.rec.onMeetingSignal(m, end);
  assert.equal(m.callApp, zoom.app);
  ctx.rec.onMeetingSignal(m, end); // A duplicate end cannot reuse the earlier call's mic detection.
  assert.deepEqual(told, ['detected']);
  ctx.rec.onMeetingSignal(m, flow);
  ctx.rec.onMeetingSignal(m, zoom);
  ctx.rec.onMeetingSignal(m, end);
  assert.deepEqual(told, ['detected', 'detected', 'ended']);
  await ctx.rec.stop();
});

test('repeated screen recorder mic activity (Screen Studio 18x in one session) raises zero meeting detections', async () => {
  const ctx = setup();
  const told = [];
  ctx.rec.d.ui.meeting = (signal) => told.push(signal.kind);
  for (let i = 0; i < 18; i++) {
    const app = i % 2 === 0 ? 'com.timpler.screenstudio' : 'com.timpler.screenstudio.helper';
    ctx.rec.onMeetingSignal(null, { kind: 'detected', app, microphone: true });
    assert.ok(!ctx.rec.idleCall);
    ctx.rec.onMeetingSignal(null, { kind: 'ended' });
  }
  assert.deepEqual(told, []);
  const m = await started(ctx);
  ctx.rec.onMeetingSignal(m, { kind: 'detected', app: 'us.zoom.xos', microphone: true });
  ctx.rec.onMeetingSignal(m, { kind: 'detected', app: 'com.timpler.screenstudio', microphone: true });
  assert.equal(m.callApp, 'us.zoom.xos');
  assert.equal(m.ends.micDetection, null);
  ctx.rec.onMeetingSignal(m, { kind: 'ended' });
  assert.deepEqual(told, ['detected']);
  await ctx.rec.stop();
});

test("a recording's call app: the call app that was noticed, which an app that is not a call app (dictation, a voice note) never replaces", async () => {
  const ctx = setup();
  const told = [];
  ctx.rec.d.ui.meeting = (signal, info) => told.push({ kind: signal.kind, app: info.app, recording: info.recording });
  const m = await started(ctx, { title: 'Weekly sync' });
  const detected = (app) => ({ kind: 'detected', at: Date.now(), camera: false, microphone: true, app });
  ctx.rec.onMeetingSignal(m, detected('com.example.voicenotes'));
  assert.equal(m.callApp, 'com.example.voicenotes', 'nothing better is known yet');
  ctx.rec.onMeetingSignal(m, detected('us.zoom.xos'));
  assert.equal(m.callApp, 'us.zoom.xos');
  ctx.rec.onMeetingSignal(m, detected('com.example.voicenotes'));
  assert.equal(m.callApp, 'us.zoom.xos', 'the voice note is not this recording\'s call');
  ctx.rec.onMeetingSignal(m, { kind: 'ended', at: Date.now() });
  assert.deepEqual(told[told.length - 1], { kind: 'ended', app: 'us.zoom.xos', recording: true });
  ctx.rec.onMeetingSignal(m, detected('com.microsoft.teams2'));
  assert.equal(m.callApp, 'com.microsoft.teams2', 'another call app does take over');
  await ctx.rec.stop();
});

test('once quitting has begun nothing new starts recording (a detected call held back until then, a late request)', async () => {
  const ctx = setup();
  const quit = ctx.rec.shutdown();
  const during = ctx.rec.start({ title: 'Too late' });
  assert.deepEqual([during.ok, during.status], [false, 'quitting']);
  assert.equal(ctx.rec.startPromise, null);
  await quit;
  assert.equal(ctx.rec.start({ title: 'Too late' }).ok, false);
  assert.equal(ctx.rec.m, null);
  assert.equal(FakeCaptureClient.instances.length, 0, 'the capture program never started');
});

test('a microphone refused while the capture program\'s question timed out is left out: macOS\'s answer as Call.md reads it counts', async () => {
  const ctx = setup();
  // The capture program still says granted (its request timed out before the person answered); Call.md reads "denied".
  ctx.rec.d.permissions = () => ({ mic: 'denied', screen: 'granted' });
  const m = await started(ctx);
  const capture = FakeCaptureClient.instances.find((c) => c.calls.some((x) => x[0] === 'start'));
  const channels = capture.calls.find((c) => c[0] === 'start')[1].channels.map((c) => c.channelId);
  assert.ok(!channels.some((c) => c.startsWith('mic')), 'no microphone channel the capture program would refuse');
  assert.deepEqual(m.absent, { me: true, them: false });
  assert.equal(ctx.ui.pills.filter(Boolean).pop().text, 'Only their side is recording.');
  await ctx.rec.shutdown();
});

test('a computer whose microphone cannot start (Windows: "Failed to start microphone capture") records their side and the screen in a new capture session, and says so', async () => {
  const ctx = setup({ platform: 'win32', arch: 'x64' });
  FakeCaptureClient.micFails = true;
  const m = await started(ctx);
  const all = FakeCaptureClient.instances.flatMap((c) => c.calls);
  const failed = all.find((c) => c[0] === 'start-failed');
  const begun = all.find((c) => c[0] === 'start');
  assert.ok(failed, 'the first start asked for the microphone');
  assert.ok(begun, 'a second start recorded');
  assert.ok(!all.some((c) => c[0] === 'start-refused'), 'never the same session twice: VideoDB refuses it');
  assert.notEqual(begun[1].sessionId, failed[1].sessionId, 'a new capture session');
  assert.equal(m.captureSessionId, begun[1].sessionId);
  assert.ok(!begun[1].channels.some((c) => c.channelId.startsWith('mic')), 'the second leaves the microphone out');
  assert.deepEqual(m.absent, { me: true, them: false });
  const pill = ctx.ui.pills.filter(Boolean).pop();
  assert.equal(pill.text, 'The microphone couldn’t start. Only their side is recording.');
  assert.deepEqual(pill.actions, [], 'no Allow: it is not a permission');
  await ctx.rec.shutdown();
});

test('a start error from this computer is not called a VideoDB refusal', () => {
  const R = require('../lib/recorder');
  const say = R.plainStartError;
  assert.match(say(new Error('Internal error: Failed to start microphone capture')), /could not start the microphone/);
  assert.match(say(new Error('Internal error: Server error: Status: 403 Forbidden')), /VideoDB did not accept/);
  assert.equal(say(new Error('Internal error: Server error: 400 Bad Request {"message":"A local recording session cannot be restarted"}')), 'The recording could not start. Try again.');
});

test('Stop shows the Saved card: the title, the length and honestly who was heard, with Open for the call\'s page', async () => {
  const ctx = setup();
  const m = await started(ctx, { title: 'Weekly sync' });
  say(m, 'me', 'Can you hear me?', 1, 2);
  say(m, 'them', 'Yes, loud and clear.', 4, 2);
  await tick(20);
  m.clock.elapsedMs = () => 42 * 60_000;
  await ctx.rec.stop('user');
  const card = ctx.ui.flashes.find((f) => f && f.kind === 'saved');
  assert.deepEqual(
    [card.tag, card.text, card.actions.map((a) => [a.id, a.label, a.primary]), card.meeting],
    ['Saved', 'Weekly sync, 42 min · both sides heard', [['open-review', 'Open', true]], m.id]
  );
  assert.equal(ctx.ui.flashes.filter((f) => f && /upload|retry|recover/i.test(f.text || '')).length, 0);
  await ctx.rec.shutdown();
});

test('the Saved line: a count of people when speaker names give one, else both sides, or the side not heard', () => {
  const { savedLine } = require('../lib/recorder');
  const seg = (src, who) => ({ src, text: 'Hi.', start: 1, end: 2, ...(who ? { who } : {}) });
  const people = (named = {}) => ({ byKey: Object.fromEntries(Object.entries(named).map(([k, name]) => [k, { name }])) });
  const m = (segments, extra = {}) => ({ title: 'Weekly sync', segments, people: people(), ...extra });
  assert.equal(savedLine(m([seg('me'), seg('them', '1A'), seg('them', '1B')]), 42 * 60), 'Weekly sync, 42 min · 3 people heard');
  assert.equal(savedLine(m([seg('me'), seg('them')]), 42 * 60), 'Weekly sync, 42 min · both sides heard', 'no speaker labels: no count');
  assert.equal(savedLine(m([seg('me')]), 30), "Weekly sync, 30 s · their side wasn't heard");
  assert.equal(savedLine(m([seg('them')]), 90), "Weekly sync, 2 min · your side wasn't heard");
  assert.equal(savedLine(m([]), 0), 'Weekly sync, 1 s · nothing heard');
  // Letters start again with each run of their transcript: across runs only names give a count.
  assert.equal(savedLine(m([seg('me'), seg('them', '1A'), seg('them', '2A')]), 600), 'Weekly sync, 10 min · both sides heard');
  assert.equal(savedLine(m([seg('me'), seg('them', '1A'), seg('them', '2A')], { people: people({ '1A': 'Priya', '2A': 'priya' }) }), 600), 'Weekly sync, 10 min · 2 people heard');
  assert.equal(savedLine({ title: '', segments: [seg('me'), seg('them')] }, 300), 'Your call, 5 min · both sides heard');
});

test('with the coach turned off, opening a call (Saved card, Recent calls, a notification) never asks it; Review last call still does', async () => {
  const ctx = setup();
  patchSettings(ctx.settingsFile, { review: false, summary: false });
  ctx.state.generateReply = JSON.stringify(AI_REVIEW);
  const m = await talkedMeeting(ctx);
  await ctx.rec.stop();
  const opened = await ctx.rec.review(m.id, { open: true, onDemand: false });
  assert.equal(opened.ok, true);
  assert.equal(opened.coach, 'none');
  assert.equal(ctx.state.generated.length, 0, 'nothing paid from opening a call');
  assert.equal(fs.existsSync(path.join(m.dir, 'coach.json')), false);
  const asked = await ctx.rec.review(m.id);
  assert.equal(asked.coach, 'writing');
  await ctx.rec.reviewJobs.get(m.id);
  await ctx.rec.shutdown();
});

test('a computer whose own sound cannot start gets a plain line, not the capture program\'s words', () => {
  const R = require('../lib/recorder');
  const said = R.plainStartError(new Error('Internal error: Failed to start system audio capture: Failed to start audio recording'));
  assert.equal(said, "Call.md couldn't record the computer's sound. Check that a speaker or headset is connected, then try again.");
  assert.doesNotMatch(said, /Internal error/);
});

test('every capture client Call.md makes names it to VideoDB as call-md', async () => {
  const ctx = setup();
  const m = await started(ctx);
  assert.ok(m);
  assert.ok(FakeCaptureClient.instances.length > 0);
  for (const c of FakeCaptureClient.instances) assert.equal(c.options && c.options.clientName, 'call-md');
  await ctx.rec.shutdown();
});

// Product analytics (lib/analytics.js): the recorder's events, each from the catalogue and with nothing outside it.
const A = require('../lib/analytics');
const { startErrorCode, startSource } = require('../lib/recorder');

function tracked(ctx) {
  const events = [];
  ctx.rec.d.track = (name, props) => events.push({ name, props });
  return events;
}

/** Every property survives the catalogue unchanged: no unknown property, nothing turned into "other". */
function clean(e) {
  const out = A.cleanEvent(e.name, e.props);
  assert.ok(out, `${e.name} is in the catalogue`);
  for (const [k, v] of Object.entries(e.props)) assert.deepEqual(out[k], typeof v === 'number' ? Math.round(v) : v, `${e.name}.${k}`);
  for (const v of Object.values(out)) assert.notEqual(v, 'other', `${e.name}: ${JSON.stringify(e.props)}`);
}

test('analytics: a recording sends start requested, started and stopped, with no title or content [AN-01]', async () => {
  const ctx = setup();
  const events = tracked(ctx);
  await started(ctx, { title: 'Pricing with Acme', source: 'widget' });
  await tick(1100);
  await ctx.rec.stop();
  const names = events.map((e) => e.name);
  assert.deepEqual(names.slice(0, 2), ['callmd_recording_start_requested', 'callmd_recording_started']);
  assert.ok(names.includes('callmd_recording_stopped'));
  const startedEvent = events.find((e) => e.name === 'callmd_recording_started').props;
  assert.equal(startedEvent.source, 'widget');
  assert.equal(startedEvent.mic, true);
  assert.equal(startedEvent.system_audio, true);
  assert.ok(['none', 'display', 'window'].includes(startedEvent.screen));
  const stopped = events.find((e) => e.name === 'callmd_recording_stopped').props;
  assert.equal(stopped.reason, 'user');
  assert.equal(stopped.auto, false);
  assert.ok(stopped.seconds >= 1);
  for (const e of events) clean(e);
  assert.ok(!JSON.stringify(events).includes('Acme'), 'the title never goes');
  await ctx.rec.shutdown();
});

test('analytics: starts that fail send a code, never the message [AN-02]', async () => {
  const ctx = setup({ sdkOverrides: { usage: { credit_balance: 0 } } });
  const events = tracked(ctx);
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.deepEqual(events.find((e) => e.name === 'callmd_recording_start_failed').props, { error_code: 'insufficient_credit' });
  await ctx.rec.shutdown();

  const ctx2 = setup();
  const events2 = tracked(ctx2);
  FakeCaptureClient.failWith = new Error('Failed to start microphone capture: device busy (Jabra Evolve2)');
  ctx2.rec.start({});
  await ctx2.rec.startPromise;
  FakeCaptureClient.failWith = null;
  assert.deepEqual(events2.find((e) => e.name === 'callmd_recording_start_failed').props, { error_code: 'microphone' });
  assert.ok(!JSON.stringify(events2).includes('Jabra'));
  await ctx2.rec.shutdown();
});

test('analytics: start sources and failure codes map onto the catalogue [AN-03]', () => {
  assert.equal(startSource('call-card'), 'call_card');
  assert.equal(startSource(undefined), 'other');
  for (const s of ['widget', 'hotkey', 'app', 'call-card', 'call-detected', 'reminder', 'setup', 'cli', 'codex']) {
    assert.equal(A.cleanEvent('callmd_recording_start_requested', { source: startSource(s) }).source, startSource(s), s);
  }
  const cases = [
    [Object.assign(new Error('no space'), { code: 'ENOSPC' }), 'disk'],
    [new Error('getaddrinfo ENOTFOUND api.videodb.io'), 'network'],
    [new Error('Failed to start system audio capture'), 'system_audio'],
    [new Error('A local recording session cannot be restarted'), 'session_restart'],
    [new Error('Internal error: Server error: Status: 403'), 'videodb_refused'],
    [new Error('something nobody expected about /Users/someone/Meetings'), 'other'],
  ];
  for (const [error, code] of cases) {
    assert.equal(startErrorCode(error), code, error.message);
    assert.equal(A.cleanEvent('callmd_recording_start_failed', { error_code: startErrorCode(error) }).error_code, code);
  }
});

test('analytics: a recorder without the hook, or one whose hook throws, records as before [AN-04]', async () => {
  const ctx = setup();
  ctx.rec.d.track = () => {
    throw new Error('analytics broke');
  };
  await started(ctx, {});
  assert.equal(ctx.rec.status, 'recording');
  await ctx.rec.stop();
  await ctx.rec.shutdown();
});

test('share a page, update it in place, skip unchanged steps and take it down without storing credentials', async (t) => {
  const meeting = '2026-10-30-1030-pricing-call';
  const requests = [];
  const replies = [201, 200, 404, 201];
  const ctx = setup({ fetchImpl: async (url, init) => {
    requests.push({ url, ...init });
    const status = replies.shift();
    const id = requests.length === 1 ? 'first' : 'second';
    if (requests.length === 1) store.writeJson(file, { ...store.readJson(file), label: 'new' });
    return { status, ok: status < 300, json: async () => ({ id, reasons: ['key-123'] }) };
  } });
  t.after(() => fs.rmSync(ctx.dataDir, { recursive: true, force: true }));
  const dir = P.meetingDir(ctx.dataDir, meeting);
  const file = path.join(dir, 'info.json');
  const info = { meeting_id: meeting, collection_id: 'c-meeting', page_owner: 'owner-a', media_owner: 'owner-a', title: 'Pricing', started_at: '2026-10-30T10:30:00Z', duration_sec: 60 };
  store.writeJson(file, { ...info, export: { status: 'ready', stream_url: 'https://stream.example/a.m3u8' } });
  const share = () => ctx.rec.share({ meeting, what: 'page' });
  const [first, duplicate] = await Promise.all([share(), share()]);
  assert.deepEqual(first.page, { url: 'https://console.videodb.io/artifact/first', restored: false });
  assert.deepEqual(duplicate.page, first.page);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api2.director.videodb.io/artifact');
  assert.equal(requests[0].headers['x-access-token'], 'key-123');
  assert.equal(ctx.fetches[0].body.type, 'private');
  assert.equal(ctx.fetches[0].body.collection_id, 'c-meeting');
  assert.match(first.access, /^Open Share in VideoDB to check or change who can open this page\. New pages start private; pages made by earlier versions keep the access they had\./);
  assert.ok(ctx.fetches[0].body.content.includes('<video'));
  assert.ok(!requests[0].body.includes('key-123'));
  const saved = store.readJson(file);
  assert.equal(saved.label, 'new');
  assert.deepEqual(saved.shared_page, { id: 'first', url: first.page.url, shared_at: saved.shared_page.shared_at });
  assert.ok(Number.isFinite(Date.parse(saved.shared_page.shared_at)));
  assert.ok(!JSON.stringify(saved).includes('key-123'));
  fs.writeFileSync(path.join(dir, 'summary.md'), '## Overview\nThe latest summary.');
  assert.equal((await share()).page.url, first.page.url);
  assert.equal(requests.length, 1, 'copy does not patch');
  const update = () => ctx.rec.pages.update(meeting, { immediate: true });
  assert.equal((await update()).url, first.page.url);
  assert.equal(requests[1].url, requests[0].url + '/first');
  assert.ok(ctx.fetches[1].body.content.includes('The latest summary.'));
  assert.ok(!Object.hasOwn(ctx.fetches[1].body, 'collection_id'));
  assert.ok(!Object.hasOwn(ctx.fetches[1].body, 'type'), 'updates preserve the sharing settings');
  assert.equal((await update()).url, first.page.url);
  assert.ok((await ctx.rec.unsharePage({ meeting })).ok);
  assert.equal(requests.at(-1).url, requests[0].url + '/first');
  assert.deepEqual(requests.map((r) => r.method), ['POST', 'PATCH', 'DELETE']);
  assert.ok(!store.readJson(file).shared_page);
  assert.equal((await ctx.rec.unsharePage({ meeting })).ok, false);
  ctx.rec.rerenderReview(meeting);
  const opened = await ctx.rec.review(meeting, { spend: false });
  assert.equal(opened.status, 'removed');
  assert.equal(ctx.ui.flashes.at(-1).actions[0].label, 'Copy link');
  assert.equal(requests.length, 3);
  assert.equal((await share()).page.restored, true);
  assert.equal(requests.at(-1).method, 'POST');
  assert.equal(ctx.fetches.at(-1).body.type, 'private');
  assert.equal(ctx.ui.flashes.filter(f => f.text?.includes('call page is private')).length, 1);
  assert.ok(!/key-123|artifact\/|<video/.test(JSON.stringify(ctx.logs)));
});

test('page sharing keeps transport errors and reflected credentials out of replies, logs and the meeting folder', async (t) => {
  const meeting = '2026-10-30-1030-pricing-call';
  const ctx = setup({ fetchImpl: async (url, init) => {
    const id = init.headers['x-access-token'];
    if (ctx.fetches.length === 1) throw new Error(`${id} ${url} ${init.body}`);
    return { ok: true, json: async () => ({ id }) };
  } });
  t.after(() => fs.rmSync(ctx.dataDir, { recursive: true, force: true }));
  const info = { meeting_id: meeting, page_owner: 'owner-a', media_owner: 'owner-a', title: 'Pricing', started_at: '2026-10-30T10:30:00Z', export: { status: 'ready', stream_url: 'https://stream.example/a.m3u8' } };
  for (let i = 0; i < 2; i++) {
    // Each bad reply needs a separate create. A held page cannot be retried.
    const id = meeting + '-' + i;
    const fixture = path.join(P.meetingDir(ctx.dataDir, id), 'info.json');
    store.writeJson(fixture, { ...info, meeting_id: id });
    const reply = await ctx.rec.share({ meeting: id, what: 'page' });
    assert.equal(reply.ok, false);
    assert.equal(reply.status, 'uncertain');
    assert.ok(!/key-123|artifact|<video/.test(JSON.stringify([reply, ctx.logs])));
    const { page_pending, ...saved } = store.readJson(fixture);
    // A dispatched create permanently rules out falling back to a legacy ID.
    assert.deepEqual(saved, { ...info, meeting_id: id, page_creation: null });
    assert.deepEqual(page_pending, { status: 'uncertain', post_id: page_pending.post_id });
    assert.match(page_pending.post_id, /^[0-9a-f-]{36}$/);
    assert.equal(ctx.rec.pages.jobs.has(id), false);
  }
});

test('a post-call export read retries once with the current account credential', async () => {
  const ctx = setup({ timing: { exportFastMs: 60000 } });
  const m = await started(ctx);
  await ctx.rec.stop();
  ctx.state.exported = true;
  ctx.state.fail.getCaptureSession = [authError()];
  let renewals = 0;
  ctx.auth.credential = async ({ refresh } = {}) => {
    if (refresh) {
      renewals++;
      ctx.auth.setCredential('new');
    }
    return renewals ? 'new' : 'key-123';
  };
  assert.equal((await ctx.rec.checkExport(m.id)).status, 'ready');
  assert.equal(renewals, 1);
  assert.equal(ctx.state.connectKeys.at(-1), 'new');
  await ctx.rec.shutdown();
});

test('a temporary renewal failure does not open a new browser sign-in on record', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  let signIns = 0;
  ctx.auth.credential = async () => null;
  ctx.auth.signIn = async () => { signIns++; };
  ctx.rec.start({});
  await ctx.rec.startPromise;
  assert.equal(signIns, 0);
  assert.equal(ctx.rec.status, 'idle');
  assert.equal(ctx.auth.status().signedIn, true);
});

test('a missing credential during renewal asks the caller to wait, and only a signed-out account to sign in', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  ctx.auth.credential = async () => null;
  const call = () => ctx.rec.vdbCall({}, () => assert.fail('a request needs a credential'));
  await assert.rejects(call(), { message: 'Could not renew your VideoDB sign-in. Try again in a moment.' });
  ctx.auth.setCredential(null);
  await assert.rejects(call(), { message: 'Sign in to VideoDB again.' });
});

function addPageSummary(ctx) {
  fs.writeFileSync(path.join(path.dirname(ctx.file), 'summary.md'), '## Overview\nThe latest summary.');
  ctx.rec.rerenderReview(ctx.id);
}

function consoleCall(t, options = {}) {
  const ctx = setup(options);
  t.after(() => ctx.rec.shutdown());
  const id = '2026-10-30-1030-weekly-sync';
  const dir = P.meetingDir(ctx.dataDir, id);
  const file = path.join(dir, 'info.json');
  store.writeJson(file, { meeting_id: id, page_owner: 'owner-a', media_owner: 'owner-a', started_at: '2026-10-30T10:30:00Z', ended_at: '2026-10-30T10:31:00Z', title: 'Weekly', status: 'processing', export: { status: 'pending' } });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
  const ready = () => ctx.rec.recordingReady(id, { status: 'ready', stream_url: 'https://stream.example/a.m3u8' });
  const rename = title => {
    store.writeJson(file, { ...store.readJson(file), title });
    ctx.rec.renderReview(id);
  };
  return { ...ctx, id, file, dir, ready, rename };
}

test('ready debounces changes, serializes publication and patches the newest notes even with automatic opening off', async t => {
  const gate = Promise.withResolvers();
  const requests = [];
  const ctx = consoleCall(t, { fetchImpl: async (url, init) => {
    requests.push([init.method, url]);
    if (requests.length === 1) await gate.promise;
    return { ok: true, json: async () => ({ id: 'one' }) };
  } });
  patchSettings(ctx.settingsFile, { review: false });
  ctx.ready();
  ctx.rename('First rename');
  ctx.rename('Second rename');
  assert.equal(requests.length, 0);
  await until(() => requests.length, 1000, 'first publish');
  assert.equal(ctx.fetches[0].body.name, 'Second rename');
  assert.equal(store.readJson(ctx.file).page_pending.post_in_flight, true);
  ctx.rename('Final name');
  fs.writeFileSync(path.join(ctx.dir, 'summary.md'), '## Overview\nThe updated summary.');
  ctx.rec.rerenderReview(ctx.id);
  await tick(40);
  assert.equal(requests.length, 1);
  gate.resolve();
  await until(() => !store.readJson(ctx.file).page_pending, 1000, 'last update');
  assert.deepEqual(requests, [['POST', 'https://api2.director.videodb.io/artifact'], ['PATCH', 'https://api2.director.videodb.io/artifact/one']]);
  assert.equal(ctx.fetches[1].body.name, 'Final name');
  assert.ok(ctx.fetches[1].body.content.includes('The updated summary.'));
  assert.equal(ctx.reviews.length, 0);
  assert.ok(!fs.existsSync(path.join(ctx.dir, 'review.html')));
});

test('429 backoff retains newest content across restart and does not let Copy bypass the limit', async t => {
  const advance = mockClock(t);
  const ctx = consoleCall(t, { timing: { pageRateLimitMs: 250 }, fetchImpl: async () => ({ ok: false, status: 429 }) });
  ctx.ready();
  await advance(ctx.rec.pages.delay);
  const { status, retryAt } = store.readJson(ctx.file).page_pending;
  assert.equal(status, 'rate_limited');
  assert.equal(retryAt, Date.now() + 250);
  await advance(100);
  ctx.rename('While waiting');
  assert.equal((await ctx.rec.share({ meeting: ctx.id, what: 'page' })).status, 'rate_limited');
  assert.equal(ctx.fetches.length, 1);
  await ctx.rec.shutdown();
  const next = setup({ dataDir: ctx.dataDir });
  t.after(() => next.rec.shutdown());
  next.rec.resumeExportPolls();
  await advance(retryAt - Date.now() - 1);
  assert.equal(next.fetches.length, 0);
  await advance(1);
  assert.equal(next.fetches.length, 1);
  assert.equal(next.fetches[0].body.name, 'While waiting');
  assert.ok(store.readJson(ctx.file).shared_page);
});

test('signed out and pre-dispatch failures wait for one page, including the recording notification and subsequent native selection', async t => {
  const ctx = consoleCall(t, { signedIn: false, timing: { pageRetryMs: 120 },
    fetchImpl: async () => ({ ok: true, json: async () => ({ id: 'online' }) }) });
  ctx.ready();
  const open = () => ctx.rec.review(ctx.id, { onDemand: false });
  assert.equal((await open()).message, "Sign in to see this call's page");
  await until(() => store.readJson(ctx.file).page_pending?.status === 'signed_out', 1000, 'sign-in');
  ctx.auth.setCredential('signed-in-again');
  const credential = ctx.auth.credential;
  ctx.auth.credential = async () => null;
  ctx.rec.pages.signedIn();
  await until(() => ctx.rec.pages.state(ctx.id).message === 'Waiting for a connection', 1000, 'credential unavailable');
  assert.equal(ctx.fetches.length, 0);
  ctx.auth.credential = credential;
  await ctx.notes.find(n => n.onClick).onClick();
  assert.deepEqual(ctx.reviews, []);
  await until(() => ctx.reviews.length, 1000, 'online');
  const url = 'https://console.videodb.io/artifact/online';
  assert.deepEqual(ctx.reviews, [url]);
  assert.equal((await open()).url, url);
  assert.deepEqual(ctx.reviews, [url, url]);
  patchSettings(ctx.settingsFile, { open_calls: 'app' });
  const native = [];
  ctx.rec.d.openNativeCall = id => native.push(id);
  await open();
  assert.deepEqual(native, [ctx.id]);
  assert.equal(ctx.reviews.length, 2);
  assert.equal(ctx.ui.flashes.filter(f => f.text?.includes('call page is private')).length, 1);
});

test('take down waits for PATCH and cancels any regeneration queued behind it', async t => {
  const gate = Promise.withResolvers();
  const methods = [];
  const ctx = consoleCall(t, { fetchImpl: async (url, init) => {
    methods.push(init.method);
    if (init.method === 'PATCH') await gate.promise;
    return { ok: true, json: async () => ({ id: 'first' }) };
  } });
  ctx.ready();
  await until(() => store.readJson(ctx.file).shared_page, 1000, 'published');
  addPageSummary(ctx);
  await until(() => methods.includes('PATCH'), 1000, 'patch');
  ctx.rename('Later');
  const removing = ctx.rec.unsharePage({ meeting: ctx.id });
  gate.resolve();
  assert.equal((await removing).message, 'Page taken down');
  ctx.rename('Never restore automatically');
  ctx.rec.resumeExportPolls();
  await tick(50);
  assert.deepEqual(methods, ['POST', 'PATCH', 'DELETE']);
  assert.equal(store.readJson(ctx.file).page_removed, true);
  assert.ok(!store.readJson(ctx.file).page_pending);
});

test('failed updates retain the link and pending work without reflecting transport details', async t => {
  for (const [status, code] of [[401, 'failed'], [400, 'invalid'], [500, 'failed']]) {
    const ctx = consoleCall(t, { fetchImpl: async () => ({ ok: false, status }) });
    const file = ctx.file;
    store.writeJson(file, { ...store.readJson(file), shared_page: { id: 'known' } });
    ctx.ready();
    await until(() => store.readJson(file).page_pending?.status, 1000, 'pending retry');
    assert.equal(store.readJson(file).page_pending.status, code);
    assert.equal(store.readJson(file).shared_page.id, 'known');
    assert.doesNotMatch(JSON.stringify(ctx.logs), /key-123|artifact|<video/);
    await ctx.rec.shutdown();
  }
});

test('a clip finishing after publication keeps both the page link and the next pending update', async t => {
  const ctx = consoleCall(t, { timing: { pageDebounceMs: 60000 } });
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  ctx.rec.client = async () => ({ clip: () => { started.resolve(); return result.promise; } });
  ctx.ready();
  const clip = ctx.rec.clip({ meeting: ctx.id, start: '00:01', end: '00:05' });
  await started.promise;
  const published = await ctx.rec.share({ meeting: ctx.id, what: 'page' });
  assert.equal(published.ok, true);
  addPageSummary(ctx);
  const before = store.readJson(ctx.file);
  assert.equal(before.shared_page.url, published.page.url);
  assert.ok(before.page_pending);
  result.resolve({ playerUrl: 'https://player.example/clip', streamUrl: 'https://stream.example/clip' });
  assert.ok((await clip).ok);
  const { clips, ...after } = store.readJson(ctx.file);
  assert.deepEqual(after, before);
  assert.equal(clips.length, 1);
  await ctx.rec.pages.update(ctx.id, { immediate: true });
  assert.equal(ctx.fetches.at(-1).url, 'https://api2.director.videodb.io/artifact/example');
});

test('a 401 during token renewal keeps the open queued without requesting another sign-in', async t => {
  const ctx = consoleCall(t, { fetchImpl: async () => ({ ok: false, status: 401 }) });
  ctx.ready();
  ctx.rec.openReviewPage(ctx.id);
  await until(() => store.readJson(ctx.file).page_pending?.status, 1000, '401');
  assert.equal(ctx.ui.flashes.at(-1).text, 'Waiting for a connection');
  assert.equal(ctx.rec.pages.state(ctx.id).status, 'failed');
  ctx.auth.setCredential(null);
  assert.equal(ctx.rec.pages.state(ctx.id).status, 'signed_out');
});

test('a waiting open survives a delay of more than three minutes and opens just once', async t => {
  const ctx = consoleCall(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  ctx.rec.openReviewPage(ctx.id);
  t.mock.timers.tick(179000);
  ctx.rec.pageChanged(ctx.id, { ok: false, status: 'failed' });
  assert.ok(ctx.rec.openWhenReady.has(ctx.id));
  t.mock.timers.tick(2000);
  ctx.ready();
  await ctx.rec.pages.update(ctx.id, { immediate: true });
  assert.ok(store.readJson(ctx.file).shared_page);
  assert.deepEqual(ctx.reviews, ['https://console.videodb.io/artifact/example']);
  assert.ok(!ctx.rec.openWhenReady.has(ctx.id));
  addPageSummary(ctx);
  await ctx.rec.pages.update(ctx.id, { immediate: true });
  assert.equal(ctx.reviews.length, 1);
});

test('launch staggers queued pages and holds a POST interrupted before the id was saved', async t => {
  const starts = [];
  const ctx = consoleCall(t, { timing: { pageResumeGapMs: 60 }, fetchImpl: async () => {
    starts.push(Date.now());
    return { ok: true, json: async () => ({ id: 'page-' + starts.length }) };
  } });
  const files = [];
  for (const suffix of ['one', 'two', 'three', 'four']) {
    const id = ctx.id + '-' + suffix;
    const file = path.join(P.meetingDir(ctx.dataDir, id), 'info.json');
    files.push(file);
    const page_pending = suffix === 'one' ? { post_in_flight: true } : {};
    store.writeJson(file, { ...store.readJson(ctx.file), meeting_id: id, status: 'complete', export: { status: 'ready', stream_url: 'https://stream.example/one.m3u8' }, page_pending });
  }
  ctx.rec.resumeExportPolls();
  await until(() => starts.length === 3, 2000, 'backlog');
  assert.ok(starts[1] - starts[0] >= 50 && starts[2] - starts[1] >= 50);
  assert.equal(ctx.logs.filter(l => /publication interrupted/.test(l.msg)).length, 1);
  assert.doesNotMatch(JSON.stringify(ctx.logs), /key-123|artifact|<video/);
  const interrupted = store.readJson(files[0]);
  assert.deepEqual(interrupted.page_pending, { post_in_flight: true });
  assert.equal(ctx.rec.pages.state(interrupted.meeting_id).status, 'uncertain');
  assert.equal((await ctx.rec.unsharePage({ meeting: interrupted.meeting_id })).status, 'uncertain');
  assert.equal((await ctx.rec.share({ meeting: interrupted.meeting_id, what: 'page' })).status, 'uncertain');
  for (const file of files.slice(1)) assert.ok(!store.readJson(file).page_pending);
  assert.equal(starts.length, 3);
});

test('uncertain POST survives edits, concurrent Take Down, Copy, sign-in and restart without reopening', async t => {
  const accepted = Promise.withResolvers();
  const lost = Promise.withResolvers();
  const methods = [];
  const ctx = consoleCall(t, { timing: { pageRetryMs: 5 }, fetchImpl: async (_, init) => {
    methods.push(init.method);
    accepted.resolve();
    await lost.promise;
    throw new Error('reply lost');
  } });
  const meeting = ctx.id;
  ctx.ready();
  ctx.rec.openReviewPage(meeting);
  const posting = ctx.rec.pages.update(meeting, { immediate: true });
  await accepted.promise;
  ctx.rename('Edited while publishing');
  const removing = ctx.rec.unsharePage({ meeting });
  lost.resolve();
  const held = await posting;
  assert.equal(held.ok, false);
  assert.equal(held.status, 'uncertain');
  const unconfirmed = { ...held, message: "Call.md couldn't confirm the page was taken down. It may still be up." };
  assert.deepEqual(await removing, unconfirmed);
  assert.equal(ctx.rec.openWhenReady.has(meeting), false);
  ctx.rename('Edited again');
  ctx.rec.pages.signedIn();
  await tick(50);
  assert.deepEqual(methods, ['POST']);
  assert.deepEqual(ctx.reviews, []);
  assert.equal(ctx.rec.pages.jobs.size, 0);
  const saved = store.readJson(ctx.file);
  assert.deepEqual(saved.page_pending, { status: 'uncertain', post_id: saved.page_pending.post_id });
  assert.match(saved.page_pending.post_id, /^[0-9a-f-]{36}$/);
  assert.ok(!saved.page_removed);
  await ctx.rec.shutdown();
  const next = setup({ dataDir: ctx.dataDir, signedIn: false });
  t.after(() => next.rec.shutdown());
  next.rec.resumeExportPolls();
  assert.deepEqual(next.rec.pages.state(meeting), held);
  next.auth.setCredential('fixture');
  next.rec.pages.signedIn();
  next.rec.openReviewPage(meeting);
  assert.deepEqual(await next.rec.share({ meeting, what: 'page' }), held);
  assert.deepEqual(await next.rec.unsharePage({ meeting }), unconfirmed);
  assert.equal(next.rec.openWhenReady.has(meeting), false);
  assert.deepEqual(next.reviews, []);
  assert.deepEqual(next.fetches, []);
  assert.equal(next.rec.pages.jobs.size, 0);
  assert.deepEqual(store.readJson(ctx.file), saved);
});

test('PATCH 404 retains the original ID and cannot create a replacement on the next step', async t => {
  const methods = [];
  const ctx = consoleCall(t, { fetchImpl: async (_, init) => {
    methods.push(init.method);
    return { ok: false, status: init.method === 'PATCH' ? 404 : 502 };
  } });
  store.writeJson(ctx.file, { ...store.readJson(ctx.file), shared_page: { id: 'prior' } });
  ctx.ready();
  const meeting = ctx.id;
  const result = await ctx.rec.pages.update(meeting, { immediate: true });
  assert.equal(result.status, 'invalid');
  assert.equal(store.readJson(ctx.file).shared_page.id, 'prior');
  addPageSummary(ctx);
  await ctx.rec.pages.update(meeting, { immediate: true });
  assert.deepEqual(methods, ['PATCH', 'PATCH']);
  assert.ok(store.readJson(ctx.file).page_pending);
});

/** A finished call with speech, a pause, a summary and a coach's take. hold: file names another program has open. */
function heldPageCall(t, { hold = [], timing, ...options } = {}) {
  const sent = [];
  const settings = {
    timing: { pageRetryMs: 40, pageResumeGapMs: 0, ...timing },
    fetchImpl: async (url, init) => {
      if (url.includes('/artifact')) sent.push({ method: init.method, url, html: JSON.parse(init.body || '{}').content || '' });
      return Response.json({ id: 'one' });
    },
  };
  const ctx = consoleCall(t, { ...settings, ...options });
  const t0 = Date.parse('2026-10-30T10:30:00Z');
  const line = (src, text, from, to) => ({ t: 'transcript', ts: t0 + to * 1000, src, text, start: t0 + from * 1000, end: t0 + to * 1000 });
  const files = {
    'events.jsonl': [
      { t: 'started', ts: t0, started_at: '2026-10-30T10:30:00Z' },
      line('me', 'We agreed to ship on Friday.', 1, 8),
      { t: 'paused', ts: t0 + 20_000 },
      { t: 'resumed', ts: t0 + 40_000 },
      line('them', 'Friday works for everyone here.', 45, 55),
    ].map((e) => `${JSON.stringify(e)}\n`).join(''),
    'summary.md': '## Overview\nThe release plan is set.\n',
    'coach.json': JSON.stringify({ status: 'ready', review: { headline: 'A clear conversation.' } }),
  };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(ctx.dir, name), text);
  const read = () => store.readJson(ctx.file);
  store.writeJson(ctx.file, { ...read(), status: 'complete', export: { status: 'ready', stream_url: 'https://stream.example/a.m3u8' } });
  const held = new Set(hold);
  const realRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && path.dirname(file) === ctx.dir && held.has(path.basename(file))) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${file}'`), { code: 'EBUSY', path: file }); // as Node says it
    return realRead(file, ...args);
  });
  const heldLines = () => ctx.logs.filter((l) => /could not be read/.test(l.msg));
  const update = (rec = ctx.rec) => rec.pages.update(ctx.id, { immediate: true });
  const settled = () => until(() => !read().page_pending && !ctx.rec.pages.hasWork(ctx.id), 2000, 'the page');
  return { ...ctx, settings, files, held, sent, read, update, settled, heldLines };
}

const PAGE_PARTS = { 'events.jsonl': /We agreed to ship on Friday[^]*Paused once, for 20s|Paused once, for 20s[^]*We agreed to ship on Friday/, 'summary.md': /The release plan is set\./, 'coach.json': /A clear conversation\./ };
function assertWholePage(html) {
  for (const [name, part] of Object.entries(PAGE_PARTS)) assert.match(html, part, `the page has what ${name} says`);
  assert.doesNotMatch(html, /No speech was transcribed/);
}

test('a page updated while the transcript is held never says nobody spoke, and does not stay that way', async t => {
  const ctx = heldPageCall(t);
  const coach = path.join(ctx.dir, 'coach.json');
  fs.unlinkSync(coach);
  await ctx.update();
  assert.equal(ctx.sent.length, 1);
  // The coach's take is the last step this page goes through.
  fs.writeFileSync(coach, ctx.files['coach.json']);
  ctx.held.add('events.jsonl');
  await ctx.update();
  ctx.held.clear();
  await ctx.settled();
  await ctx.update();
  assertWholePage(ctx.sent.at(-1).html);
  assert.deepEqual(ctx.sent.map((r) => r.method), ['POST', 'PATCH']);
  assert.equal(ctx.read().page_step, 'ready:ready:ready');
});

for (const name of ['events.jsonl', 'summary.md', 'summary.json', 'coach.json']) {
  test(`a first page waits for ${name} while another program holds it, and is created once`, async t => {
    const ctx = heldPageCall(t, { hold: [name] });
    const failed = name === 'summary.json';
    if (failed) {
      // Only a summary that is not in summary.md yet takes its state from this file.
      fs.unlinkSync(path.join(ctx.dir, 'summary.md'));
      store.writeJson(path.join(ctx.dir, name), { status: 'failed', reason: 'error' });
    }
    const reply = await ctx.update();
    assert.deepEqual([reply.ok, reply.status, reply.message], [false, 'busy', 'Processing…']);
    assert.equal(ctx.sent.length, 0);
    const { page_pending: pending } = ctx.read();
    assert.equal(pending.status, 'busy');
    assert.ok(!pending.post_in_flight);
    assert.equal(ctx.read().page_step, undefined);
    await tick(100);
    assert.equal(ctx.sent.length, 0, 'still held');
    ctx.held.clear();
    await ctx.settled();
    await tick(60);
    assert.deepEqual(ctx.sent.map((r) => r.method), ['POST']);
    assert.equal(ctx.read().page_step, failed ? 'ready:failed:ready' : 'ready:ready:ready');
    if (!failed) assertWholePage(ctx.sent[0].html);
  });

  test(`a page without ${name} is published as before`, async t => {
    const ctx = heldPageCall(t);
    fs.rmSync(path.join(ctx.dir, name), { force: true });
    assert.ok((await ctx.update()).ok);
    assert.equal(ctx.sent.length, 1);
    if (PAGE_PARTS[name]) assert.doesNotMatch(ctx.sent[0].html, PAGE_PARTS[name]);
    assert.ok(!ctx.read().page_pending);
  });
}

for (const name of ['events.jsonl', 'summary.md', 'summary.json', 'coach.json']) {
  test(`a page that waits for ${name} says so in the log once, with the error's code and never the call's title or path`, async t => {
    const ctx = heldPageCall(t);
    const line = { level: 'warn', msg: "A shared page was not sent: one of the call's files could not be read", file: name, code: 'EBUSY' };
    for (const lines of [[line], [line, line]]) {
      ctx.held.add(name);
      store.writeJson(ctx.file, { ...ctx.read(), page_step: 'processing' });
      await ctx.update();
      await until(() => ctx.rec.pages.jobs.get(ctx.id)?.attempts >= 3, 2000, 'three tries');
      assert.deepEqual(ctx.heldLines(), lines, 'one line for each wait, not for each try');
      ctx.held.clear();
      await ctx.settled();
    }
    assert.doesNotMatch(JSON.stringify(ctx.heldLines()), /weekly/i);
    assert.ok(!JSON.stringify(ctx.heldLines()).includes(ctx.dataDir));
  });
}

test('a page that waits for a held file is sent at the next launch', async t => {
  const ctx = heldPageCall(t, { hold: ['events.jsonl'] });
  await ctx.update();
  await ctx.rec.shutdown();
  assert.equal(ctx.sent.length, 0);
  assert.equal(ctx.read().page_pending.status, 'busy');
  const next = setup({ dataDir: ctx.dataDir, ...ctx.settings });
  t.after(() => next.rec.shutdown());
  next.rec.resumeExportPolls();
  await tick(80);
  assert.equal(ctx.sent.length, 0, 'still held');
  ctx.held.clear();
  await until(() => !ctx.read().page_pending, 2000, 'the page');
  assert.deepEqual(ctx.sent.map((r) => r.method), ['POST']);
  assertWholePage(ctx.sent[0].html);
});

test('a page taken down while its update waits for a held file stays down, and a refused Copy link is not replayed', async t => {
  const ctx = heldPageCall(t);
  await ctx.update();
  const coach = path.join(ctx.dir, 'coach.json');
  store.writeJson(coach, { status: 'failed', reason: 'error' });
  ctx.held.add('events.jsonl');
  assert.equal((await ctx.update()).status, 'busy');
  assert.equal(ctx.read().shared_page.id, 'one', 'the page online stays');
  assert.ok((await ctx.rec.unsharePage({ meeting: ctx.id })).ok);
  const share = () => ctx.rec.share({ meeting: ctx.id, what: 'page' });
  for (const clicks of [1, 2]) {
    const refused = await share();
    assert.deepEqual([refused.ok, refused.message], [false, 'Could not copy the link. Try again later.']);
    assert.equal(ctx.heldLines().length, 1 + clicks, 'one line for the wait, and one for each click');
  }
  ctx.held.clear();
  await tick(150);
  assert.deepEqual(ctx.sent.map((r) => r.method), ['POST', 'DELETE']);
  assert.ok(ctx.read().page_removed);
  assert.ok(!ctx.read().page_pending && !ctx.rec.pages.hasWork(ctx.id));
  assert.equal((await share()).page.restored, true);
  assert.deepEqual(ctx.sent.map((r) => r.method), ['POST', 'DELETE', 'POST']);
});

test('Copy link after a lost reply sends nothing while a file is held, and one page once it is free', async t => {
  const ctx = heldPageCall(t, { hold: ['summary.md'] });
  const pending = { status: 'uncertain', post_id: 'lost' };
  store.writeJson(ctx.file, { ...ctx.read(), page_pending: pending });
  const copy = () => ctx.rec.copyCallPage(ctx.id, ctx.rec.pages.copyOffer(ctx.id));
  const refused = await copy();
  assert.deepEqual([refused.ok, refused.message], [false, 'Could not copy the link. Try again later.']);
  assert.deepEqual(ctx.read().page_pending, pending);
  ctx.held.clear();
  await tick(100);
  assert.equal(ctx.sent.length, 0);
  assert.ok((await copy()).ok);
  assert.deepEqual(ctx.sent.map((r) => r.method), ['POST']);
});

test('a page that waits for a held file is never sent from another account', async t => {
  const ctx = heldPageCall(t, { hold: ['events.jsonl'] });
  await ctx.update();
  const mine = ctx.auth.pageOwner;
  ctx.auth.pageOwner = () => 'owner-b';
  ctx.held.clear();
  await until(() => ctx.rec.pages.jobs.get(ctx.id)?.waitingForOwner, 2000, 'the other account');
  await tick(60);
  assert.equal(ctx.sent.length, 0);
  ctx.auth.pageOwner = mine;
  ctx.rec.pages.signedIn();
  await ctx.settled();
  assert.deepEqual(ctx.sent.map((r) => r.method), ['POST']);
  assertWholePage(ctx.sent[0].html);
});

test('tries for a held file space out, to one a minute at most', async t => {
  const ctx = heldPageCall(t, { hold: ['events.jsonl'], timing: { pageRetryMs: 15_000 } });
  const waits = [];
  for (let i = 0; i < 4; i++) {
    const asked = Date.now();
    await ctx.update();
    waits.push(Math.round((ctx.read().page_pending.retryAt - asked) / 1000));
    const job = ctx.rec.pages.jobs.get(ctx.id);
    clearTimeout(job.timer);
    job.retryAt = 0;
    store.writeJson(ctx.file, { ...ctx.read(), page_pending: { status: 'busy' } });
  }
  assert.deepEqual(waits, [15, 30, 60, 60]);
  assert.equal(ctx.sent.length, 0);
});

for (const coach of ['with a coach\'s take', 'without a coach\'s take']) {
  test(`Rename with the same title sends a page that is wrong again, at the same link (${coach})`, async t => {
    const ctx = heldPageCall(t);
    const events = path.join(ctx.dir, 'events.jsonl');
    const taken = coach.startsWith('with a ');
    if (!taken) fs.unlinkSync(path.join(ctx.dir, 'coach.json'));
    // A wrong page as an earlier version left it: complete by its step, with none of the speech.
    fs.unlinkSync(events);
    await ctx.update();
    assert.doesNotMatch(ctx.sent[0].html, PAGE_PARTS['events.jsonl']);
    // Only a page without the coach's take says so in words.
    assert.equal(/No speech was transcribed in this call\./.test(ctx.sent[0].html), !taken);
    fs.writeFileSync(events, ctx.files['events.jsonl']);
    const { shared_page: page, title } = ctx.read();
    await ctx.update();
    assert.equal(ctx.sent.length, 1, 'an ordinary update leaves it');
    assert.equal(ctx.rec.renameCall(ctx.id, title).ok, true);
    await until(() => ctx.sent.length === 2, 2000, 'the page again');
    await ctx.settled();
    assert.equal(ctx.sent[1].method, 'PATCH');
    assert.ok(ctx.sent[1].url.endsWith('/artifact/' + page.id));
    if (taken) assertWholePage(ctx.sent[1].html);
    else {
      assert.match(ctx.sent[1].html, PAGE_PARTS['events.jsonl']);
      assert.doesNotMatch(ctx.sent[1].html, /No speech was transcribed/);
    }
    assert.deepEqual([ctx.sent.length, ctx.read().title, ctx.read().shared_page.url], [2, title, page.url]);
  });
}

test('uncertain POST holds timeouts, malformed success and unexplained 503', async t => {
  for (const reply of [
    async () => { throw new Error('timeout'); },
    async () => ({ ok: true, json: async () => { throw new Error('invalid JSON'); } }),
    async () => ({ ok: true, json: async () => ({}) }),
    async () => ({ ok: false, status: 503, json: async () => ({ error: 'unknown' }) }),
  ]) {
    const ctx = consoleCall(t, { fetchImpl: reply });
    ctx.ready();
    const share = () => ctx.rec.share({ meeting: ctx.id, what: 'page' });
    assert.equal((await share()).status, 'uncertain');
    assert.equal((await share()).status, 'uncertain');
    assert.equal(ctx.fetches.length, 1);
    assert.equal(ctx.rec.pages.jobs.size, 0);
    await ctx.rec.shutdown();
  }
});

test('uncertain POST holds a successful create if the ID write fails', async t => {
  const ctx = consoleCall(t);
  ctx.ready();
  const write = store.writeJson;
  t.mock.method(store, 'writeJson', (file, value, ...args) => {
    if (file === ctx.file && value.shared_page) throw new Error('disk full');
    return write(file, value, ...args);
  });
  const share = () => ctx.rec.share({ meeting: ctx.id, what: 'page' });
  assert.equal((await share()).status, 'uncertain');
  assert.equal(store.readJson(ctx.file).page_pending.post_in_flight, true);
  assert.equal((await share()).status, 'uncertain');
  assert.equal(ctx.fetches.length, 1);
});

test('pre-create refusals keep backoff and can succeed on a later attempt', async t => {
  for (const [status, expected] of [[400, 'invalid'], [401, 'failed'], [429, 'rate_limited'], [503, 'failed']]) {
    const ctx = consoleCall(t, { fetchImpl: async () => ctx.fetches.length === 1
      ? { ok: false, status, json: async () => ({ error: 'account_unavailable' }) }
      : { ok: true, json: async () => ({ id: 'confirmed' }) } });
    ctx.ready();
    const send = () => ctx.rec.pages.update(ctx.id, { immediate: true });
    assert.equal((await send()).status, expected);
    const work = store.readJson(ctx.file).page_pending;
    assert.ok(work.retryAt > Date.now() && !work.post_in_flight);
    assert.equal((await send()).status, expected);
    assert.equal(ctx.fetches.length, 1);
    // Simulate expiry of both the in-memory and persisted deadline.
    const info = store.readJson(ctx.file);
    info.page_pending.retryAt = ctx.rec.pages.jobs.get(ctx.id).retryAt = 0;
    store.writeJson(ctx.file, info);
    assert.equal((await send()).id, 'confirmed');
    assert.equal(ctx.fetches.length, 2);
    await ctx.rec.shutdown();
  }
});

test('pre-create marker write failure sends nothing and remains retryable', async t => {
  const ctx = consoleCall(t);
  ctx.ready();
  const write = store.writeJson;
  const stub = t.mock.method(store, 'writeJson', (file, value, ...args) => {
    if (file === ctx.file && value.page_pending?.post_in_flight) throw new Error('write failed');
    return write(file, value, ...args);
  });
  const send = () => ctx.rec.pages.update(ctx.id, { immediate: true });
  assert.equal((await send()).status, 'failed');
  assert.equal(ctx.fetches.length, 0);
  stub.mock.restore();
  ctx.rec.pages.jobs.get(ctx.id).retryAt = 0;
  assert.equal((await send()).ok, true);
  assert.equal(ctx.fetches.length, 1);
});

// Exercise the real saved-session and renewal checks with synthetic accounts sharing an email.
function pageAccounts(t, { fetchImpl, refresh } = {}) {
  const { Auth } = require('../lib/auth');
  let saved;
  const auth = new Auth({
    load: () => saved, save: value => { saved = value; }, clear: () => { saved = null; },
    getSettings: () => ({}), log: () => {},
    fetch: async url => {
      const { issuer } = auth.config();
      if (url === issuer + '/oauth/token') return refresh();
      assert.equal(url, issuer + '/.well-known/oauth-authorization-server');
      return Response.json({ issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token' });
    },
  });
  const login = (user, key = 'token-' + user) => {
    saved = { method: 'key', user_id: user, email: 'same@example.com', api_key: key };
  };
  login('first-user');
  const requests = [];
  const open = dataDir => {
    const ctx = setup({ dataDir, auth, timing: { pageRetryMs: 45 }, fetchImpl: async (url, init) => {
      requests.push([init.method, init.headers['x-access-token']]);
      if (fetchImpl) return fetchImpl(requests.length, url, init);
      return Response.json({ id: 'original' });
    } });
    t.after(() => ctx.rec.shutdown());
    return ctx;
  };
  const ctx = open();
  const m = ctx.rec.newMeeting({ title: 'Sample', source: 'cli', vdb: ctx.rec.newClient(saved.api_key) });
  ctx.rec.goLive(m);
  const file = path.join(m.dir, 'info.json');
  const read = () => store.readJson(file);
  store.writeJson(file, { ...read(), status: 'processing', ended_at: new Date().toISOString() });
  ctx.rec.writes.letGo(m.id); // as after its Stop
  const expire = () => {
    const { issuer, clientId } = auth.config();
    saved = { issuer, client_id: clientId, user_id: 'first-user', access_token: 'old', refresh_token: 'refresh', expires_at: 1 };
  };
  const ready = () => ctx.rec.recordingReady(m.id, { status: 'ready', stream_url: 'https://stream.example/a.m3u8' });
  return { ...ctx, id: m.id, file, read, ready, requests, login, expire, restart: () => open(ctx.dataDir).rec };
}

test('page owner is bound at capture, before export and before the first POST, across an offline restart', async t => {
  const c = pageAccounts(t);
  assert.match(c.read().page_owner, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(c.read()), /first-user|same@example/);
  c.login('second-user');
  c.ready();
  const update = () => c.rec.pages.update(c.id, { immediate: true });
  assert.equal((await update()).ok, false);
  assert.deepEqual(c.requests, []);
  // Offline before dispatch is retryable. A failed POST itself may have been accepted.
  const credential = c.auth.credential;
  c.auth.credential = async () => null;
  c.login('first-user', 'replacement');
  c.rec.pages.signedIn();
  await until(() => c.read().page_pending?.status === 'failed', 1000, 'offline');
  await c.rec.shutdown();
  c.auth.credential = credential;
  c.login('second-user');
  const next = c.restart();
  next.resumeExportPolls();
  await until(() => next.pages.jobs.get(c.id)?.waitingForOwner, 1000, 'parked');
  assert.deepEqual(c.requests, []);
  assert.ok(c.read().page_pending);
  c.login('first-user', 'returned');
  next.pages.signedIn();
  await until(() => c.read().shared_page, 1000, 'published after return');
  assert.deepEqual(c.requests, [['POST', 'returned']]);
  assert.ok(!c.read().page_pending);
});

test('page owner gates PATCH, DELETE and restore, and the original link survives a switch', async t => {
  const c = pageAccounts(t);
  const meeting = c.id;
  c.ready();
  await until(() => c.read().shared_page, 1000, 'first publish');
  addPageSummary(c);
  c.login('second-user');
  const takeDown = () => c.rec.unsharePage({ meeting });
  assert.equal((await takeDown()).ok, false);
  await until(() => c.rec.pages.jobs.get(meeting)?.waitingForOwner, 1000, 'parked');
  assert.equal(c.read().shared_page.id, 'original');
  assert.ok(c.read().page_pending);
  c.login('first-user', 'back');
  c.rec.pages.signedIn();
  await until(() => !c.read().page_pending, 1000, 'patch');
  assert.ok((await takeDown()).ok);
  c.login('second-user');
  const restore = () => c.rec.share({ meeting, what: 'page' });
  assert.equal((await restore()).ok, false);
  assert.ok(c.read().page_removed && !c.read().page_pending);
  c.login('first-user', 'back');
  assert.ok((await restore()).page.restored);
  assert.deepEqual(c.requests, [['POST', 'token-first-user'], ['PATCH', 'back'], ['DELETE', 'back'], ['POST', 'back']]);
});

test('page owner is checked again on a PATCH 404 and a DELETE waiting behind it', async t => {
  const gate = Promise.withResolvers();
  const c = pageAccounts(t, { fetchImpl: async n => n === 2 ? gate.promise : Response.json({ id: 'original' }) });
  c.ready();
  await until(() => c.read().shared_page, 1000, 'first publish');
  addPageSummary(c);
  await until(() => c.requests.length === 2, 1000, 'patch started');
  const deleting = c.rec.unsharePage({ meeting: c.id });
  c.login('second-user');
  gate.resolve(new Response(null, { status: 404 }));
  assert.equal((await deleting).ok, false);
  assert.ok(c.read().page_pending);
  assert.equal(c.read().shared_page.id, 'original');
  assert.deepEqual(c.requests.map(r => r[0]), ['POST', 'PATCH']);
});

test('page owner cannot change during token rotation, and a renewed token for the same user works', async t => {
  const gate = Promise.withResolvers();
  let first = true;
  const c = pageAccounts(t, { refresh: () => {
    if (!first) return Response.json({ access_token: 'renewed', refresh_token: 'fresh', expires_in: 3600 });
    first = false;
    return gate.promise;
  } });
  c.expire();
  c.ready();
  await until(() => c.auth.refreshing?.revokeToken === null, 1000, 'refresh dispatched');
  c.login('second-user');
  c.rec.pages.signedIn();
  gate.resolve(Response.json({ access_token: 'late', refresh_token: 'next', expires_in: 3600 }));
  await until(() => c.rec.pages.jobs.get(c.id)?.waitingForOwner, 1000, 'parked');
  assert.deepEqual(c.requests, []);
  assert.ok(c.read().page_pending);
  c.expire();
  c.rec.pages.signedIn();
  await until(() => c.read().shared_page, 1000, 'same identity after renewal');
  assert.deepEqual(c.requests, [['POST', 'renewed']]);
});

test('page owner rejects a stale credential even when the account has switched back', async t => {
  const c = pageAccounts(t);
  const gate = Promise.withResolvers();
  c.auth.credential = () => gate.promise;
  c.ready();
  const result = c.rec.pages.update(c.id, { immediate: true });
  c.login('second-user');
  c.login('first-user', 'new');
  gate.resolve('token-second-user');
  assert.equal((await result).ok, false);
  assert.deepEqual(c.requests, []);
  assert.ok(c.read().page_pending);
});

test('page owner never falls back to email or adopts a legacy link or an unverifiable recording', async t => {
  const c = pageAccounts(t);
  c.ready();
  for (const user of [null, '', '   ', {}, false]) {
    c.login(user, 'same');
    assert.equal((await c.rec.pages.update(c.id, { immediate: true })).ok, false);
  }
  c.login('first-user');
  const { page_owner, ...legacy } = c.read();
  store.writeJson(c.file, { ...legacy, page_owner: null });
  assert.equal((await c.rec.share({ meeting: c.id, what: 'page' })).ok, false);
  const existing = { ...legacy, shared_page: { id: 'original' } };
  store.writeJson(c.file, existing);
  assert.equal((await c.rec.pages.update(c.id, { immediate: true })).ok, false);
  assert.equal((await c.rec.unsharePage({ meeting: c.id })).ok, false);
  assert.deepEqual(c.requests, []);
  assert.deepEqual(c.read(), existing);
});

test('page owner keeps the only known ID on an ambiguous DELETE 404 after sign-out', async t => {
  const gate = Promise.withResolvers();
  const c = pageAccounts(t, { fetchImpl: async n => n === 2 ? gate.promise : Response.json({ id: 'original' }) });
  c.ready();
  await until(() => c.read().shared_page, 1000, 'first publish');
  const deleting = c.rec.unsharePage({ meeting: c.id });
  await until(() => c.requests.length === 2, 1000, 'delete started');
  c.auth.signOut();
  gate.resolve(new Response(null, { status: 404 }));
  assert.equal((await deleting).ok, false);
  assert.equal(c.read().shared_page.id, 'original');
  assert.ok(!c.read().page_removed);
  assert.deepEqual(c.requests.at(-1), ['DELETE', 'token-first-user']);
});

test('page owner retains an accepted POST id when the login changes during the request', async t => {
  const gate = Promise.withResolvers();
  const c = pageAccounts(t, { fetchImpl: async n => n === 1 ? gate.promise : Response.json({}) });
  c.ready();
  await until(() => c.requests.length, 1000, 'post started');
  c.login('second-user');
  addPageSummary(c);
  gate.resolve(Response.json({ id: 'original' }));
  await until(() => c.rec.pages.jobs.get(c.id)?.waitingForOwner, 1000, 'parked');
  assert.ok(c.read().page_pending);
  assert.equal(c.read().shared_page.id, 'original');
  assert.equal(c.requests.length, 1);
  c.login('first-user', 'back');
  c.rec.pages.signedIn();
  await until(() => !c.read().page_pending, 1000, 'patched');
  assert.deepEqual(c.requests.at(-1), ['PATCH', 'back']);
});

// Both guards must survive a change of login, including sign-out while a create is live.
for (const kind of ['first page', 'restore', 'replacement']) {
  test('combined pages hold a lost ' + kind + ' across sign-out, takeover, Take Down and restart', async t => {
    const gate = Promise.withResolvers();
    const c = pageAccounts(t, { fetchImpl: async (n, url, init) => {
      if (kind !== 'first page' && n === 1) return Response.json({ id: 'prior' });
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      if (init.method === 'PATCH') return new Response(null, { status: 404 });
      return gate.promise;
    } });
    const meeting = c.id;
    const copy = rec => rec.share({ meeting, what: 'page' });
    const remove = rec => rec.unsharePage({ meeting });
    const login = (rec, user) => {
      c.auth.signOut();
      c.login(user);
      rec.pages.signedIn();
    };
    c.ready();
    if (kind !== 'first page') {
      await until(() => c.read().shared_page, 1000, 'published');
      if (kind === 'restore') assert.ok((await remove(c.rec)).ok);
      else store.writeJson(c.file, { ...c.read(), page_pending: { status: 'uncertain' } });
    }
    const posting = kind === 'replacement' ? c.rec.share({ meeting, what: 'page', retryUncertain: true })
      : kind === 'restore' ? copy(c.rec) : c.rec.pages.update(meeting, { immediate: true });
    await until(() => c.read().page_pending?.post_in_flight, 1000, 'create dispatched');
    c.rec.openReviewPage(meeting);
    login(c.rec, 'second-user');
    assert.equal((await copy(c.rec)).ok, false);
    assert.equal((await remove(c.rec)).ok, false);
    login(c.rec, 'first-user');
    const waiting = remove(c.rec);
    c.auth.signOut();
    gate.reject(new Error('lost response'));
    for (const result of await Promise.all([posting, waiting])) {
      assert.equal(result.ok, false);
      assert.equal(result.status, 'uncertain');
    }
    assert.equal(c.rec.openWhenReady.has(meeting), false);
    assert.deepEqual(c.reviews, []);
    const held = c.read();
    assert.deepEqual(held.page_pending, { status: 'uncertain', post_id: held.page_pending.post_id });
    assert.match(held.page_pending.post_id, /^[0-9a-f-]{36}$/);
    assert.equal(held.shared_page?.id, kind === 'replacement' ? 'prior' : undefined);
    assert.ok(!held.page_removed);
    await c.rec.shutdown();
    const next = c.restart();
    next.resumeExportPolls();
    for (const user of ['second-user', 'first-user']) {
      login(next, user);
      next.rerenderReview(meeting);
      assert.equal(next.pages.state(meeting).status, 'uncertain');
      assert.equal(next.recentCalls()[0].shared, undefined);
      assert.equal((await copy(next)).status, 'uncertain');
      assert.equal((await remove(next)).status, 'uncertain');
      assert.equal(next.pages.jobs.size, 0);
      assert.deepEqual(c.read(), held);
    }
    const expected = kind === 'first page' ? ['POST'] : kind === 'restore' ? ['POST', 'DELETE', 'POST'] : ['POST', 'POST'];
    assert.deepEqual(c.requests, expected.map(method => [method, 'token-first-user']));
  });
}

test('combined pages only retry a rejected create under the original login', async t => {
  const gate = Promise.withResolvers();
  const c = pageAccounts(t, { fetchImpl: async n => n === 1 ? gate.promise : Response.json({ id: 'known' }) });
  c.ready();
  const first = c.rec.pages.update(c.id, { immediate: true });
  await until(() => c.requests.length, 1000, 'first create');
  c.auth.signOut();
  c.login('second-user');
  c.rec.pages.signedIn();
  gate.resolve(new Response(null, { status: 401 }));
  assert.equal((await first).status, 'failed');
  await until(() => c.rec.pages.jobs.get(c.id)?.waitingForOwner, 1000, 'parked');
  assert.equal(c.requests.length, 1);
  assert.ok(!c.read().page_pending.post_in_flight);
  c.login('first-user', 'returned');
  c.rec.pages.signedIn();
  await until(() => c.read().shared_page, 1000, 'safe retry');
  assert.ok((await c.rec.unsharePage({ meeting: c.id })).ok);
  assert.deepEqual(c.requests, [['POST', 'token-first-user'], ['POST', 'returned'], ['DELETE', 'returned']]);
});

for (const method of ['PATCH', 'DELETE']) {
  test('combined pages never let a late ' + method + ' response erase a newer hold', async t => {
    const gate = Promise.withResolvers();
    const c = pageAccounts(t, { fetchImpl: async n => n === 1 ? Response.json({ id: 'prior' }) : gate.promise });
    c.ready();
    await until(() => c.read().shared_page, 1000, 'first page');
    if (method === 'PATCH') addPageSummary(c);
    const request = method === 'DELETE' ? c.rec.unsharePage({ meeting: c.id }) : c.rec.pages.update(c.id, { immediate: true });
    await until(() => c.requests.length === 2, 1000, 'request dispatched');
    const newer = { ...c.read(), page_pending: { post_in_flight: true } };
    store.writeJson(c.file, newer);
    c.auth.signOut();
    c.login('second-user');
    c.rec.pages.signedIn();
    gate.resolve(new Response(null, { status: 204 }));
    assert.equal((await request).status, 'uncertain');
    assert.deepEqual(c.read(), newer);
    assert.equal(c.rec.pages.state(c.id).url, undefined);
    assert.equal(c.requests.length, 2);
  });
}

test('combined pages refuse to delete a replacement ID that appeared during credential lookup', async t => {
  const c = pageAccounts(t);
  c.ready();
  await until(() => c.read().shared_page, 1000, 'original');
  const lookup = Promise.withResolvers();
  const entered = Promise.withResolvers();
  c.auth.credential = () => { entered.resolve(); return lookup.promise; };
  const removing = c.rec.unsharePage({ meeting: c.id });
  await entered.promise;
  const newer = { ...c.read(), shared_page: { id: 'newer' } };
  store.writeJson(c.file, newer);
  lookup.resolve('token-first-user');
  assert.equal((await removing).ok, false);
  assert.deepEqual(c.read(), newer);
  assert.deepEqual(c.requests, [['POST', 'token-first-user']]);
});

test('signing back in cannot claim an unpublished legacy call', async t => {
  const c = pageAccounts(t);
  const { page_owner, media_owner, ...legacy } = c.read();
  store.writeJson(c.file, legacy);
  c.auth.signOut();
  c.ready();
  c.login('second-user');
  c.rec.pages.signedIn();
  assert.equal((await c.rec.pages.update(c.id, { immediate: true })).ok, false);
  assert.equal(c.read().page_owner, undefined);
  assert.deepEqual(c.requests, []);
});

test('legacy pages remain readable without taking ownership, even on manual retry', async t => {
  const c = pageAccounts(t);
  const { page_owner, ...legacy } = c.read();
  const link = { ...legacy, shared_page: { id: 'prior' }, status: 'complete', export: { status: 'ready' } };
  const copy = () => c.rec.share({ meeting: c.id, what: 'page', retryUncertain: true });
  store.writeJson(c.file, link);
  c.rec.rerenderReview(c.id);
  assert.match((await copy()).page.url, /\/prior$/);
  assert.equal((await c.rec.unsharePage({ meeting: c.id })).ok, false);
  assert.deepEqual(c.read(), link);
  const held = { ...link, page_pending: { status: 'uncertain' } };
  store.writeJson(c.file, held);
  assert.equal((await copy()).ok, false);
  assert.deepEqual(c.read(), held);
  assert.deepEqual(c.requests, []);
});

test('a failed manual retry preserves the original uncertainty and rate limit, even after restart', async t => {
  const c = pageAccounts(t, { fetchImpl: async () => new Response(null, { status: 429 }) });
  const meeting = c.id;
  const copy = rec => rec.share({ meeting, what: 'page', retryUncertain: true });
  c.ready();
  store.writeJson(c.file, { ...c.read(), page_pending: { post_in_flight: true } });
  await c.rec.shutdown();
  const next = c.restart();
  next.resumeExportPolls();
  assert.equal((await copy(next)).status, 'uncertain');
  assert.ok(c.read().page_pending.retryAt > Date.now());
  assert.equal(next.pages.jobs.size, 0);
  await next.shutdown();
  const last = c.restart();
  last.resumeExportPolls();
  assert.equal((await copy(last)).status, 'uncertain');
  assert.equal((await last.unsharePage({ meeting })).ok, false);
  assert.deepEqual(c.requests, [['POST', 'token-first-user']]);
});

// Exercise the same menu and local control handlers as the app, without starting Electron.
function pageRoutes(recorder, auth, copied) {
  const vm = require('node:vm');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const noop = () => {};
  const context = vm.createContext({
    recorder, auth, P, process: { env: {} }, setup: {}, activeKeys: {}, IS_MAC: false, askGeneration: 0,
    analytics: { identify: noop, remember: () => ({}) }, clipboard: { writeText: value => copied.push(value) },
    flash: noop, askSignIn: noop, notify: noop, accelText: noop, setPill: noop, track: noop, dropHeldCall: noop, dropWaitingStart: noop,
    showControls: noop, showSetup: noop, log: noop, refreshTray: noop, settingsChanged: noop,
    connectAfterSignIn: noop, setUserProperties: noop,
  });
  const names = ['signOut', 'accountLocked', 'signInWithKey', 'signedInEventsNow', 'startSignIn', 'routes', 'copyCallPage'];
  for (const name of names) {
    const fn = main.match(new RegExp('^(?:async )?function ' + name + '\\([^]*?^}', 'm'))[0];
    vm.runInContext(fn, context);
  }
  vm.runInContext(main.match(/^const recordingNotReady = .*$/m)[0], context);
  return vm.runInContext('const signedInEvents = signedInEventsNow; ({ ...routes(), copyCallPage })', context);
}

for (const method of ['oauth', 'key']) {
  for (const operation of ['POST', 'PATCH', 'DELETE', 'first page', 'restore', 'replacement']) {
    test(method + ' page guards across an account switch during ' + operation, async t => {
      const { Auth } = require('../lib/auth');
      let disk;
      const auth = new Auth({
        load: () => disk, save: value => { disk = value; }, clear: () => { disk = null; }, log: () => {}, getSettings: () => ({}),
        fetch: async (url, init) => {
          if (url.endsWith('/oauth/revoke')) return Response.json({});
          assert.ok(url.endsWith('/user'));
          return Response.json({ success: true, data: { user_id: 'user-' + init.headers['x-access-token'].slice(-1) } });
        },
      });
      const ambiguous = ['first page', 'restore', 'replacement'].includes(operation);
      const ctx = setup({ auth, timing: { pageDebounceMs: ambiguous ? 15 : 10000 } });
      const { rec } = ctx;
      const lost = Promise.withResolvers();
      t.after(() => { lost.resolve(new Response(null, { status: 500 })); return rec.shutdown(); });
      const copied = [];
      const calls = [];
      let loseNext = operation === 'first page';
      rec.pages.fetch = async (url, init) => {
        const who = init.headers['x-access-token'].slice(-1);
        calls.push([init.method, who]);
        if (operation === 'POST') return new Response(null, { status: 429 });
        if (init.method === 'PATCH' || who === 'B') return new Response(null, { status: 404 });
        if (init.method === 'POST' && loseNext) {
          loseNext = false;
          return lost.promise;
        }
        return Response.json({ id: calls.length === 1 ? 'original' : 'fresh' });
      };
      const app = pageRoutes(rec, auth, copied);
      const login = async who => {
        const cfg = auth.config();
        auth.signIn = () => auth.store(cfg, cfg.clientId, {
          access_token: 'access-' + who, refresh_token: 'refresh-' + who, expires_in: 3600,
        }, new AbortController().signal, Date.now());
        assert.ok((await app['POST /signin'](method === 'oauth' ? {} : { api_key: 'fixture-user-key-' + who })).ok);
        await until(() => auth.status().userId === 'user-' + who, 1000, 'signed in');
      };
      await login('A');
      assert.ok(app['POST /start']({ title: 'Sample' }).ok);
      await rec.startPromise;
      assert.equal(app['POST /signout']().ok, false);
      const { id: meeting, dir } = rec.m;
      const read = () => store.readJson(path.join(dir, 'info.json'));
      assert.ok((await app['POST /stop']()).ok);
      ctx.state.exported = true;
      await rec.checkExport(meeting);
      await until(() => read().page_pending, 1000, 'queued');
      const share = () => app['POST /share']({ meeting, what: 'page', retryUncertain: true });
      const remove = () => app['POST /unshare']({ meeting });
      if (!['POST', 'first page'].includes(operation)) assert.ok((await share()).ok);
      if (operation === 'restore') assert.ok((await remove()).ok);
      if (ambiguous && operation !== 'first page') loseNext = true;
      if (operation === 'PATCH') await app['POST /review']({ meeting, refresh: true });
      if (operation === 'replacement') store.writeJson(path.join(dir, 'info.json'), { ...read(), page_pending: { status: 'uncertain' } });
      const restoring = ambiguous && operation !== 'first page' ? app.copyCallPage(meeting) : null;
      if (ambiguous) {
        await until(() => read().page_pending?.post_in_flight, 1000, 'dispatched');
      }
      assert.ok(app['POST /signout']().ok);
      await login('B');
      if (!ambiguous) {
        const result = operation === 'DELETE' ? await remove() : await rec.pages.update(meeting, { immediate: true });
        assert.equal(result.ok, false);
        if (operation !== 'POST') assert.equal(read().shared_page.id, 'original');
        if (operation !== 'DELETE') assert.ok(read().page_pending);
        assert.ok(!calls.some(([, who]) => who === 'B'));
        return;
      }
      assert.equal((await remove()).ok, false);
      await app.copyCallPage(meeting);
      lost.reject(new Error('lost reply'));
      await restoring;
      await until(() => read().page_pending?.status === 'uncertain', 1000, 'held');
      const count = calls.length;
      await app.copyCallPage(meeting);
      assert.ok(app['POST /signout']().ok);
      await login('A');
      assert.equal((await share()).status, 'uncertain', 'control requests cannot authorize another create');
      assert.equal((await remove()).status, 'uncertain');
      await app['POST /review']({ meeting, refresh: true });
      await tick(50);
      assert.equal(calls.length, count);
      assert.ok(!calls.some(([, who]) => who === 'B'));
      assert.deepEqual(copied, []);
      assert.ok(ctx.logs.some(l => l.msg.includes('page may already exist')));
      assert.doesNotMatch(JSON.stringify(ctx.logs), /artifact\/|<video|access-A|fixture-user-key-/);
      await Promise.all([app.copyCallPage(meeting), app.copyCallPage(meeting)]);
      assert.deepEqual(calls.slice(count), [['POST', 'A']]);
      assert.equal(read().shared_page.id, 'fresh');
      assert.ok(!read().page_pending);
      assert.match(copied[0], /\/fresh$/);
      assert.ok((await remove()).ok);
      assert.deepEqual(calls.at(-1), ['DELETE', 'A']);
    });
  }
}

test('the published page never names the calendar invitees: processing at Stop and ready, published and updated, Speaker names off or on, any summary', async (t) => {
  const md = require('../lib/export-md');
  const invitees = ['Invitee Sentinel One', 'Invitee Sentinel Two', 'sentinel.guest@example.org'];
  const absent = /Invitee Sentinel|sentinel\.guest/;
  const t0 = Date.parse('2026-12-10T09:00:00Z');
  const meta = { title: 'Pricing review', startedAt: t0, durationSec: 60, attendees: invitees };
  const summaries = {
    'a short generated summary': md.renderSummaryMarkdown(meta, { overview: 'OK' }),
    'a long generated summary': md.renderSummaryMarkdown(meta, { overview: 'The team agreed to ship on Friday after the release review.', keyPoints: [{ topic: 'Plan', points: ['Ship on Friday'] }], decisions: ['Ship on Friday'], actionItems: ['Check the release on Thursday'] }),
    'a hand-written summary': 'We agreed to ship on Friday.',
    'a hand-written summary that looks like a metadata line': '**Time:** Leave at noon',
  };
  // The short generated one saved again by an editor: with a byte-order mark, a blank line before Attendees, CRLF.
  const short = summaries['a short generated summary'];
  summaries['a short generated summary with a byte-order mark'] = '\uFEFF' + short;
  summaries['a short generated summary with a blank line before Attendees'] = short.replace('**Attendees:**', '\n**Attendees:**');
  summaries['a short generated summary with Windows line ends'] = short.replace(/\n/g, '\r\n');
  // Edited by hand or by another tool: the Attendees line never goes, whatever else is or isn't in the block.
  summaries['a short generated summary without its Duration line'] = short.replace(/^\*\*Duration:\*\*.*\n/m, '');
  summaries['a short generated summary with a Location line first'] = short.replace('**Date:**', '**Location:** Online\n**Date:**');
  summaries['a summary whose only metadata line is Attendees'] = `**Attendees:** ${invitees.join(', ')}\n\n## Overview\n\nOK`;
  summaries['a summary with only an Attendees line and no section'] = `**Attendees:** ${invitees.join(', ')}\nOK`;
  for (const named of [false, true]) {
    for (const [kind, summary] of Object.entries(summaries)) {
      const label = `Speaker names ${named ? 'on' : 'off'}, ${kind}`;
      const ctx = setup({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ id: 'page1' }) }) });
      t.after(() => fs.rmSync(ctx.dataDir, { recursive: true, force: true }));
      const meeting = '2026-12-10-0900-pricing-review';
      const dir = P.meetingDir(ctx.dataDir, meeting);
      const file = path.join(dir, 'info.json');
      // As Stop leaves it: the invitees saved with the call, the generated summary.md, the transcript.
      store.writeJson(file, { meeting_id: meeting, page_owner: 'owner-a', media_owner: 'owner-a', title: meta.title, title_source: 'calendar', started_at: new Date(t0).toISOString(), ended_at: new Date(t0 + 60000).toISOString(), duration_sec: 60, status: 'processing', attendees: invitees, export: { status: 'pending' } });
      const line = (who, text, s) => ({ t: 'transcript', ts: t0 + (s + 4) * 1000, src: who ? 'them' : 'me', ...(who ? { who } : {}), text, start: t0 + s * 1000, end: t0 + (s + 4) * 1000 });
      for (const e of [{ t: 'started', ts: t0, started_at: new Date(t0).toISOString() }, line(null, 'Shall we start?', 1), line('1A', 'The release is almost ready.', 6), ...(named ? [{ t: 'speaker', ts: t0, who: '1A', name: 'Sentinel Speaker', by: 'ai' }] : []), { t: 'ended', ts: t0 + 60000, duration_sec: 60 }]) store.appendJsonLine(path.join(dir, 'events.jsonl'), e);
      fs.writeFileSync(path.join(dir, 'summary.md'), md.renderSummaryMarkdown(meta));
      // The processing page at Stop, then the ready page updated in place with the summary.
      assert.equal((await ctx.rec.share({ meeting, what: 'page' })).ok, true, label);
      store.writeJson(file, { ...store.readJson(file), status: 'done', export: { status: 'ready', stream_url: 'https://stream.example/a.m3u8' } });
      fs.writeFileSync(path.join(dir, 'summary.md'), summary);
      await ctx.rec.pages.update(meeting, { immediate: true });
      const sent = ctx.fetches.filter((f) => f.body && typeof f.body.content === 'string');
      assert.equal(sent.length, 2, `${label}: published, then updated`);
      assert.equal(sent[0].body.type, 'private', `${label}: new pages start private`);
      for (const key of ['type', 'collection_id', 'viewer_emails', 'sharing_revision']) assert.ok(!Object.hasOwn(sent[1].body, key), `${label}: an update leaves access alone (${key})`);
      for (const { body } of sent) {
        assert.doesNotMatch(body.content, absent, `${label}: no invitee on the page`);
        assert.equal(body.name, 'Pricing review', `${label}: the page title is the meeting's title only`);
      }
      const ready = sent[1].body.content;
      assert.match(ready, /The release is almost ready\./, `${label}: the transcript is there`);
      assert.doesNotMatch(ready, /Attendees/, `${label}: no metadata block from summary.md`);
      if (kind === 'a hand-written summary') assert.match(ready, /We agreed to ship on Friday\./, `${label}: a summary written by hand is kept`);
      if (kind === 'a long generated summary') assert.match(ready, /Check the release on Thursday/, label);
      if (kind === 'a hand-written summary that looks like a metadata line') assert.match(ready, /Leave at noon/, `${label}: kept as written`);
      if (kind.startsWith('a short generated summary') || kind.includes('Attendees')) assert.match(ready, /<p>OK<\/p>|>OK</, `${label}: its short body is shown`);
      if (named) assert.match(ready, /<span class="lane-name" title="Sentinel Speaker">Sentinel Speaker<\/span>/, `${label}: speaker names from the transcript stay`);
      else assert.doesNotMatch(ready, /Sentinel Speaker/, label);
      await ctx.rec.shutdown();
    }
  }
});

test('a rejected pause or resume restores the limit warning for the actual capture state', async (t) => {
  const ctx = setup(STILL);
  const m = await started(ctx);
  t.after(() => ctx.rec.shutdown());
  let now = later(m, 85);
  t.mock.method(Date, 'now', () => now);
  await ctx.rec.checkLimit(m, now);
  assert.equal(lastPill(ctx).stopsAt, later(m, 90));
  now = later(m, 86);
  FakeCaptureClient.fail.pause = [new Error('device busy')];
  assert.equal((await ctx.rec.pause()).ok, false);
  assert.equal(lastPill(ctx).stopsAt, later(m, 90));
  await ctx.rec.pause();
  assert.equal(lastPill(ctx).stopsAt, undefined);
  assert.equal(lastPill(ctx).remainingMs, 4 * 60_000);
  now = later(m, 89);
  FakeCaptureClient.fail.resume = [new Error('device busy')];
  assert.equal((await ctx.rec.resume()).ok, false);
  assert.equal(lastPill(ctx).stopsAt, undefined);
  assert.equal(lastPill(ctx).remainingMs, 4 * 60_000);
  await ctx.rec.resume();
  assert.equal(lastPill(ctx).stopsAt, later(m, 93));
  assert.equal(lastPill(ctx).remainingMs, undefined);
});

test('capture sessions carry the call title at start, fall back cleanly on generic call-card starts, and defer creation on pre-flight and cancelled window picks', async (t) => {
  // (a) Named at start
  const ctxA = setup();
  t.after(() => ctxA.rec.shutdown());
  const mA = await started(ctxA, { title: 'Quarterly Planning' });
  assert.equal(ctxA.state.sessionConfig.name, 'Quarterly Planning');
  assert.equal(ctxA.state.sessionConfig.metadata.title, 'Quarterly Planning');
  assert.equal(ctxA.state.sessionConfig.metadata.name, 'Quarterly Planning');
  assert.ok(ctxA.state.sessionConfig.metadata.recording_started_at);
  await ctxA.rec.stop();

  // Generic "Meeting" from call-card without calendar falls back to time-stamped title.
  const ctxCard = setup();
  t.after(() => ctxCard.rec.shutdown());
  const mCard = await started(ctxCard, { title: 'Meeting', source: 'call-card' });
  assert.match(mCard.title, /^Meeting at \d/);
  assert.equal(mCard.titleSource, 'time');
  assert.equal(ctxCard.state.sessionConfig.name, mCard.title);
  await ctxCard.rec.stop();

  // Cancelled interactive --window picker creates zero sessions.
  const ctxWin = setup({ platform: 'darwin' });
  ctxWin.rec.d.windowRecording = true;
  t.after(() => ctxWin.rec.shutdown());
  ctxWin.rec.start({ title: 'Window Pick', window: true });
  await until(() => ctxWin.rec.picker && ctxWin.rec.picker.mode === 'start', 2000, 'picker open');
  assert.equal(ctxWin.state.sessionCount || 0, 0);
  ctxWin.rec.answerWindow({ cancel: true });
  await ctxWin.rec.startPromise;
  assert.equal(ctxWin.state.sessionCount || 0, 0);

  // Refused OS permissions pre-flight create zero sessions.
  const ctxPerm = setup({ platform: 'darwin' });
  ctxPerm.rec.d.permissions = () => ({ mic: 'denied', screen: 'denied' });
  t.after(() => ctxPerm.rec.shutdown());
  ctxPerm.rec.start({ title: 'No Permissions' });
  await ctxPerm.rec.startPromise;
  assert.equal(ctxPerm.state.sessionCount || 0, 0);
});

test('exportFailed with no_audio preserves an unplayable export record that already has video_id', async (t) => {
  const ctx = setup();
  t.after(() => ctx.rec.shutdown());
  const m = await started(ctx, { title: 'Linking Video Preserved' });
  await ctx.rec.stop();
  // Keep video_id unplayable (linking / no player_url yet) even if pollExport ticks while testing.
  ctx.state.video.streamUrl = null;
  ctx.state.video.playerUrl = null;
  const infoPath = path.join(m.dir, 'info.json');
  const existing = store.readJson(infoPath);
  const linkingExport = { status: 'pending', stage: 'linking', video_id: 'm-linking-1' };
  store.writeJson(infoPath, { ...existing, export: linkingExport });

  const out = ctx.rec.exportFailed(m.id, 'no_audio');
  await tick(50);
  assert.deepEqual(out, linkingExport);
  assert.deepEqual(store.readJson(infoPath).export, linkingExport);
});
