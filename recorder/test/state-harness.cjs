'use strict';
/** A recorder on fakes whose state.json is written by a real thread, and main.js's own GET /status on top of it. */
const { fakeSdk, FakeCaptureClient, tick, useMeetingsDir } = require('./helpers');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Recorder } = require('../lib/recorder');
const { StateFile } = require('../lib/state-file');
const { loadSettings, patchSettings } = require('../lib/settings');

/** The route as main.js has it; what else it names answers with nothing. */
function statusRoute(recorder) {
  const text = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const found = /^    'GET \/status': ([\s\S]*?^    \}),$/m.exec(text);
  assert.ok(found, 'GET /status in main.js');
  return vm.runInNewContext(`(${found[1]})`, {
    recorder, installerHeld: () => [], widgetShown: () => false, widget: null, contentProtected: true, auth: {},
    STATUS_WAIT_MS: Number(/^const STATUS_WAIT_MS = (\d+);$/m.exec(text)[1]), PLUGIN: { version: '0' }, activeKeys: {}, hotkeysRegistered: () => ({}), accelText: () => '',
  });
}

async function harness(t, { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-state-')), fakes } = {}) {
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const settingsFile = path.join(dataDir, 'settings.json'), stateFile = path.join(dataDir, 'state.json');
  const { sdk } = fakeSdk();
  const flags = new Int32Array(new SharedArrayBuffer(16)), wake = path.join(dataDir, 'wake');
  fs.rmSync(wake, { force: true });
  const state = new StateFile({ dataDir,
    test: fakes ? { file: path.join(__dirname, 'thread-fakes.cjs'), flags, wake, ...fakes } : null });
  await state.start();
  FakeCaptureClient.reset();
  const rec = new Recorder({
    dataDir, sdk, stateFile: state, CaptureClient: FakeCaptureClient,
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null },
    getSettings: () => loadSettings(settingsFile), patchSettings: patch => patchSettings(settingsFile, patch),
    log() {}, notify() {}, openExternal() {}, openReview() {},
    ui: { state() {}, pill() {}, flash() {}, caption() {}, tipNice() {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: { status: 'running' } }) }),
    platform: 'darwin', macMajor: 14, arch: 'arm64', meetingWatch: false,
    timing: { transcriptSettleMs: 5, storedTriesMs: [1, 5], finalLinesMs: 100, finalMinMs: 20, socketCloseMs: 50, captureStopWaitMs: 50, captureStopCapMs: 300,
      streamSettleMs: 40, streamPollMs: 10, streamWaitMs: 100, lateStreamPollMs: 10, lateStreamWaitMs: 100, eventStopMs: [10], pageDebounceMs: 15 },
  });
  clearInterval(rec.ticker);
  const close = (ms = 5000) => state.close(ms);
  t.after(async () => {
    fs.writeFileSync(wake, '');
    await rec.shutdown();
    await close();
  });
  return {
    rec, dataDir, stateFile, close,
    wake: () => fs.writeFileSync(wake, ''),
    flushes: () => Atomics.load(flags, 3),
    written: () => state.written(10_000),
    status: async () => statusRoute(rec)({}),
    async record(title = 'Design review') {
      assert.equal(rec.start({ title }).ok, true);
      await rec.startPromise;
      await tick(30);
      return rec.m;
    },
    /** From now on: every synchronous disk call of the main thread on this file or its temporary one. */
    countCalls(name) {
      const calls = [];
      for (const key of Object.keys(fs)) {
        if (!key.endsWith('Sync') || typeof fs[key] !== 'function') continue;
        const run = fs[key];
        const count = Object.assign(function (...args) {
          if (typeof args[0] === 'string' && path.basename(args[0]).startsWith(name)) calls.push(key);
          return run.apply(this, args);
        }, run);
        fs[key] = count;
        t.after(() => { if (fs[key] === count) fs[key] = run; });
      }
      return () => [...calls];
    },
  };
}

module.exports = { harness };
