'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { sharedSettings, loadSettings, saveSettingsFile } = require('../lib/settings');
const { Recorder } = require('../lib/recorder');
const { fakeSdk, FakeCaptureClient, tick, useMeetingsDir } = require('./helpers');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function shared(saved = { language: 'en' }) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-settings-')), 'settings.json');
  if (saved) saveSettingsFile(file, saved);
  return { file, settings: sharedSettings(file) };
}
/** Reads of this file on the main thread. */
function reads(t, file) {
  const mock = t.mock.method(fs, 'readFileSync');
  return () => mock.mock.calls.filter(call => path.basename(String(call.arguments[0])) === path.basename(file)).length;
}
/** A real other program that changes one setting in the file. */
function otherProgram(file, patch) {
  const run = spawnSync(process.execPath, ['-e', `const fs = require('fs'), f = process.argv[1]; fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...JSON.parse(process.argv[2]) }));`, file, JSON.stringify(patch)]);
  assert.equal(run.status, 0, String(run.stderr));
}

test('Everything that asks in one step shares one read, and the next step reads again', async t => {
  const { file, settings } = shared();
  const count = reads(t, file);
  for (let n = 0; n < 17; n++) assert.equal(settings.get().language, 'en');
  assert.equal(count(), 1);
  await null;
  settings.get();
  assert.equal(count(), 2);
});

test('What another program saves is seen at the next click, and after a wait in the same click', async () => {
  const { file, settings } = shared();
  assert.equal(settings.get().language, 'en');
  await null;
  otherProgram(file, { language: 'de' }); // between two clicks
  assert.equal(settings.get().language, 'de');
  const click = (async () => {
    const before = settings.get().language;
    await wait(5);
    return [before, settings.get().language];
  })();
  otherProgram(file, { language: 'fr' }); // while the click waits
  assert.deepEqual(await click, ['de', 'fr']);
});

test("A save of the app's own counts at once, in the same step", () => {
  const { settings } = shared();
  assert.equal(settings.get().language, 'en');
  assert.equal(settings.save({ language: 'de' }).ok, true);
  assert.equal(settings.get().language, 'de');
});

test('Settings, the plugin and every other change in main.js save through the shared reader', () => {
  // Settings' window, the plugin's requests and the bar all end in saveSettings; nothing reads or writes the file beside it.
  const body = main.slice(main.indexOf('function saveSettings(patch) {'), main.indexOf('/** A change saved, with what follows from it'));
  const { file, settings } = shared();
  const saveSettings = vm.runInNewContext(`(${body.trim()})`, { savedSettings: settings, getSettings: settings.get, log() {} });
  settings.get();
  assert.equal(saveSettings({ language: 'fr' }).ok, true);
  assert.equal(settings.get().language, 'fr');
  assert.equal(loadSettings(file).language, 'fr');
  assert.match(main, /const savedSettings = sharedSettings\(L\.settings\);\nconst getSettings = savedSettings\.get;/);
  assert.doesNotMatch(main, /\b(loadSettings|saveSettingsFile|patchSettings)\(/);
  assert.equal(main.match(/L\.settings\b/g).length, 2, 'the shared reader, and the settings as they were at launch');
});

test('A caller that edits what it got changes nothing for the next one', () => {
  const { settings } = shared({ muted_apps: ['zoom'], reminders: { enabled: true, lead_minutes: 5 } });
  const mine = settings.get();
  mine.muted_apps.push('teams');
  mine.reminders.lead_minutes = 99;
  mine.language = 'xx';
  delete mine.hotkeys;
  const next = settings.get();
  assert.deepEqual([next.muted_apps, next.reminders.lead_minutes, next.language], [['zoom'], 5, 'auto']);
  assert.ok(next.hotkeys.record);
});

test('A save starts from the file as it is, so a change of another program in the same step is kept', () => {
  const { file, settings } = shared();
  settings.get(); // the shared read is from before
  otherProgram(file, { open_calls: 'app' });
  settings.save({ language: 'de' });
  assert.deepEqual([loadSettings(file).open_calls, loadSettings(file).language], ['app', 'de']);
  assert.equal(settings.get().open_calls, 'app');
});

test('A missing, damaged or held file answers as before, and only for that one question', t => {
  const { file, settings } = shared(null);
  assert.deepEqual(settings.get(), loadSettings(file));
  fs.writeFileSync(file, '{"language":');
  assert.deepEqual(settings.get(), loadSettings(file));
  for (const odd of ['null', '[]']) {
    fs.writeFileSync(file, odd);
    assert.deepEqual(sharedSettings(file).get(), loadSettings(file), odd);
  }
  fs.writeFileSync(file, JSON.stringify({ language: 'de' }));
  const held = sharedSettings(file), real = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (at, ...rest) => {
    if (path.basename(String(at)) === 'settings.json') throw Object.assign(new Error('held'), { code: 'EBUSY', syscall: 'open' });
    return real(at, ...rest);
  });
  assert.equal(held.get().language, 'auto');
  const refused = held.save({ open_calls: 'app' });
  assert.deepEqual([refused.ok, refused.error.code], [false, 'ESETTINGSREAD']);
  mock.mock.restore();
  assert.equal(held.get().language, 'de', 'read again in the same step');
  assert.equal(loadSettings(file).open_calls !== 'app', true, 'nothing written over it');
  fs.writeFileSync(file, 'broken');
  const saved = settings.save({ language: 'fr' });
  assert.deepEqual([saved.ok, saved.recovered, settings.get().language], [true, true, 'fr']);
  assert.ok(fs.readdirSync(path.dirname(file)).some(name => name.startsWith('settings.json.damaged-')));
});

test('Mute and Pause read the settings at most twice each, however many places ask', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-settings-'));
  useMeetingsDir(path.join(dataDir, 'Call.md'));
  const file = path.join(dataDir, 'settings.json');
  saveSettingsFile(file, { language: 'en' });
  const settings = sharedSettings(file);
  let asked = 0;
  const get = () => { asked++; return settings.get(); };
  FakeCaptureClient.reset();
  const rec = new Recorder({
    dataDir, sdk: fakeSdk().sdk, CaptureClient: FakeCaptureClient, getSettings: get, patchSettings: patch => settings.save(patch).settings,
    auth: { pageOwner: () => 'owner-a', credential: async () => 'key-123', status: () => ({ signedIn: true, email: 'alex@example.com' }), billingUrl: () => null },
    log() {}, notify() {}, openExternal() {}, openReview() {},
    ui: { state() { for (let n = 0; n < 15; n++) get(); }, pill() {}, flash() {}, caption() {}, tipNice() {} }, // the bar, the menus and the window ask this often
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: { status: 'running' } }) }),
    platform: 'darwin', macMajor: 14, arch: 'arm64', meetingWatch: false,
    timing: { finalLinesMs: 100, finalMinMs: 20, socketCloseMs: 50, captureStopWaitMs: 50, captureStopCapMs: 300, lateStreamWaitMs: 100, streamWaitMs: 100 },
  });
  clearInterval(rec.ticker);
  t.after(() => rec.shutdown());
  rec.start({ title: 'Design review' });
  await rec.startPromise;
  await tick(30);
  const count = reads(t, file);
  for (const [name, click] of [['mute', () => rec.setMuted('me', true)], ['pause', () => rec.pause()]]) {
    const before = count();
    asked = 0;
    assert.equal((await click()).ok, true);
    assert.ok(asked >= 15, `${name}: ${asked} places asked`);
    assert.ok(count() - before <= 2, `${name}: ${count() - before} reads`);
  }
});
