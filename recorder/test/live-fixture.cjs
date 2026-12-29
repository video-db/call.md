'use strict';

/** A real recorder with its real live thread, on a calls folder whose disk can be slow or stand still (live-fakes.cjs). */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CallWrites } = require('../lib/call-writes');
const { Recorder } = require('../lib/recorder');
const store = require('../lib/store');
const { loadSettings, patchSettings } = require('../lib/settings');
const { fakeSdk, FakeCaptureClient, until, useMeetingsDir } = require('./helpers');

const FAST = { wsConnectMs: 500, permissionsMs: 500, listChannelsMs: 500, startMs: 500, startSilenceMs: 300, startSlowMs: 0, captureCommandMs: 200, captureStopMs: 200, captureExitMs: 50, socketCloseMs: 50,
  rtstreamWaitMs: 200, rtstreamPollMs: 10, transcriptSettleMs: 5, transcriptEndMs: 5, exportPollMs: 60_000, indexReadMs: [10], eventStopMs: [10, 20] };

async function setup(t, { timing, hold, fetch, counts, thread = true, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-live-')) } = {}) {
  dataDir = fs.realpathSync.native(dataDir);
  const root = useMeetingsDir(path.join(dataDir, 'Call.md'));
  fs.mkdirSync(root, { recursive: true });
  const flags = new Int32Array(new SharedArrayBuffer(24)), held = new Int32Array(new SharedArrayBuffer(16)), logs = [], flashes = [], notes = [];
  const log = (level, msg, extra) => logs.push({ level, msg, ...(extra || {}) });
  const writes = new CallWrites({ dataDir, log, test: { file: path.join(__dirname, 'thread-fakes.cjs'), hold, counts, flags: held,
    live: { file: thread ? path.join(__dirname, 'live-fakes.cjs') : path.join(dataDir, 'none.cjs'), root, flags, counts } } });
  await writes.start();
  const settings = path.join(dataDir, 'settings.json');
  FakeCaptureClient.reset();
  const { sdk, state } = fakeSdk();
  const rec = new Recorder({ dataDir, callWrites: writes, sdk, CaptureClient: FakeCaptureClient,
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: true, email: null }), billingUrl: () => null },
    getSettings: () => loadSettings(settings), patchSettings: (p) => patchSettings(settings, p), log,
    ui: { state() {}, pill() {}, flash: (f) => flashes.push(f), caption() {}, tipNice() {} },
    notify: (note) => { notes.push(note); return () => { note.closed = true; }; }, openExternal() {}, openReview() {}, fetch: fetch || (async () => ({ ok: true, json: async () => ({ id: 'example' }) })),
    platform: 'darwin', arch: 'arm64', macMajor: 14, meetingWatch: false, timing: { ...FAST, ...timing } });
  const ctx = { rec, writes, dataDir, root, flags, held, logs, flashes, notes, state };
  t.after(async () => {
    flags.fill(0);
    held.fill(0);
    Atomics.notify(flags, 1);
    if (!rec.closed) await rec.shutdown(); // as at Quit: what still waits for a file ends with it, so nothing keeps the test open
    assert.equal(await writes.close(5000), true, 'every thread has ended');
  });
  await rec.start({ title: 'Price talk' });
  await rec.startPromise;
  ctx.m = rec.m;
  assert.ok(ctx.m, JSON.stringify(logs));
  if (thread) await until(() => ctx.m.saves.ready, 5000, 'the live thread');
  await until(() => !ctx.m.saving && !ctx.m.unwritten.length, 5000, 'the first lines');
  return ctx;
}
const events = (m) => store.readJsonLines(path.join(m.dir, 'events.jsonl'));
const said = (rec, m, side, text, start = Date.now() - 1000, end = Date.now() - 500) => rec.addLine(m, { t: 'transcript', ts: Date.now(), src: side, text, start, end });
const settled = (m) => until(() => !m.saving && !m.unwritten.length, 20_000, 'everything written');
/** The live thread's disk stands still in its next operation, or goes on. */
const stick = (flags, on) => { Atomics.store(flags, 1, on ? 1 : 0); Atomics.notify(flags, 1); };

module.exports = { setup, events, said, settled, stick };
