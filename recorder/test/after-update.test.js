'use strict';

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { afterUpdate } = require('../lib/after-update');

const legacyId = 'io.videodb.callmd.recorder';
const currentId = 'com.videodb.call-md';

async function run(over = {}) {
  const saved = [];
  const resets = [];
  const results = await afterUpdate({
    version: '2.0.7',
    lastVersion: '2.0.5',
    packaged: true,
    screenStatus: () => 'denied',
    saveVersion: (...args) => saved.push(args),
    reset: async (id) => {
      resets.push(id);
      return id === currentId;
    },
    ...over,
  });
  return { results, saved, resets };
}

for (const lastVersion of ['2.0.5', '2.0.6']) {
  test(`recover missing screen permission upgrading from ${lastVersion}, even if macOS cannot resolve the old bundle`, async () => {
    assert.deepEqual(await run({ lastVersion }), {
      saved: [['2.0.7', true]],
      resets: [legacyId, currentId],
      results: [{ id: legacyId, cleared: false }, { id: currentId, cleared: true }],
    });
  });
}

test('a working grant survives upgrades, including directly from 1.1.0', async () => {
  for (const lastVersion of ['1.1.0', '2.0.5', '2.0.6']) {
    assert.deepEqual(await run({ lastVersion, screenStatus: () => 'granted' }), { results: [], saved: [['2.0.7', false]], resets: [] });
  }
});

test('without a signing team, reopening, first install and development never reset grants', async () => {
  assert.deepEqual(await run({ lastVersion: '2.0.7' }), { results: [], saved: [], resets: [] });
  for (const over of [{ lastVersion: null }, { packaged: false }]) {
    assert.deepEqual(await run(over), { results: [], saved: [['2.0.7', false]], resets: [] });
  }
});

test('other upgrades retain the single current-ID reset when access is missing', async () => {
  assert.deepEqual((await run({ lastVersion: '2.0.7', version: '2.0.8' })).resets, [currentId]);
});

const { resetOldApp, OLD_BUNDLE_ID, BUNDLE_ID } = require('../lib/after-update');

async function runOld(over = {}) {
  let marked = 0;
  let resets = 0;
  const cleared = await resetOldApp({
    checked: false,
    packaged: true,
    ownId: 'io.videodb.callmd.recorder', // 2.0.0 to 2.0.5's, when this ran
    markChecked: () => {
      marked += 1;
    },
    found: async () => true,
    reset: async () => {
      resets += 1;
    },
    ...over,
  });
  return { cleared, marked, resets };
}

test("with Call.md 1.x on the Mac, its permission entries are cleared once, without asking", async () => {
  assert.deepEqual(await runOld(), { cleared: true, marked: 1, resets: 1 });
});

test('without 1.x nothing is cleared, and it is not looked for again', async () => {
  assert.deepEqual(await runOld({ found: async () => false }), { cleared: false, marked: 1, resets: 0 });
});

test('nothing happens once checked, in a development run, or when 1.x’s id is this build’s own', async () => {
  assert.deepEqual(await runOld({ checked: true }), { cleared: false, marked: 0, resets: 0 });
  assert.deepEqual(await runOld({ packaged: false }), { cleared: false, marked: 0, resets: 0 });
  assert.deepEqual(await runOld({ ownId: OLD_BUNDLE_ID }), { cleared: false, marked: 0, resets: 0 });
});

test('from 2.0.6 1.x’s id is this build’s own: its entries are never cleared, nor 1.x looked for', async () => {
  assert.equal(BUNDLE_ID, OLD_BUNDLE_ID);
  assert.deepEqual(await runOld({ ownId: undefined }), { cleared: false, marked: 0, resets: 0 }, 'the default: this build’s own id');
});

test('the id after an update clears is the one the Mac app is built with', async () => {
  const { MAC_BUNDLE_ID } = await import('../../scripts/lib/common.mjs');
  assert.equal(BUNDLE_ID, MAC_BUNDLE_ID);
});

test('a 1.x app in ~/Applications is found by its id, and 2.0 under the same name is not', { skip: process.platform !== 'darwin' }, async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { findOldApp } = require('../lib/after-update');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'old-app-'));
  const app = (name, id) => {
    const dir = path.join(home, 'Applications', name, 'Contents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>`);
  };
  const scan = () => findOldApp({ home, applications: path.join(home, 'system-apps'), locate: async () => '' });
  try {
    app('Call.md.app', 'io.videodb.callmd.recorder');
    assert.equal(await scan(), false);
    app('Call.md 2.app', OLD_BUNDLE_ID);
    assert.equal(await scan(), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('once, at a start without the screen permission, the entries of 2.0.0 to 2.0.5 are cleared whatever the data folder says', async () => {
  const A = require('../lib/after-update');
  const calls = [];
  let checked = false;
  const base = { packaged: true, markChecked: () => (checked = true), reset: async (service) => (calls.push(service), service === 'ScreenCapture' ? '' : null) };
  // Removed with its data, 2.0.4 left an entry switched on; this build is not allowed.
  assert.deepEqual(await A.resetEarlierBuild({ ...base, checked: false, screenStatus: () => 'denied' }), { ScreenCapture: true, Microphone: false });
  assert.deepEqual(calls, ['ScreenCapture', 'Microphone']);
  assert.equal(checked, true, 'once');
  assert.equal(await A.resetEarlierBuild({ ...base, checked: true, screenStatus: () => 'denied' }), null, 'not again');
  // Allowed already, or a development run: nothing is cleared.
  calls.length = 0;
  assert.equal(await A.resetEarlierBuild({ ...base, checked: false, screenStatus: () => 'granted' }), null);
  assert.equal(await A.resetEarlierBuild({ ...base, checked: false, packaged: false, screenStatus: () => 'denied' }), null);
  assert.deepEqual(calls, []);
  assert.equal(A.RECORDER_ID, 'io.videodb.callmd.recorder');
});

test('nothing is reset unless the settings save that records it succeeded, so it is not reset at every launch', async () => {
  const A = require('../lib/after-update');
  // The version could not be saved: no permission reset now; the next launch, with the version saved, does it once.
  const failed = await run({ saveVersion: () => false });
  assert.deepEqual([failed.results, failed.resets], [[], []]);
  // The same for the clean-ups that run once.
  const calls = [];
  const reset = async (service) => (calls.push(service), '');
  assert.equal(await A.resetEarlierBuild({ checked: false, packaged: true, screenStatus: () => 'denied', markChecked: () => false, reset }), null);
  assert.deepEqual(calls, []);
  let resets = 0;
  const cleared = await A.resetOldApp({ checked: false, packaged: true, ownId: 'io.videodb.callmd.recorder', markChecked: () => false, found: async () => true, reset: async () => (resets += 1) });
  assert.equal(cleared, false);
  assert.equal(resets, 0);
});

test('standalone Mac clears only its own screen entry once, even without version history', async () => {
  const current = { version: '2.0.10', team: 'new' };
  for (const lastVersion of [null, '2.0.9', '2.0.10']) {
    const first = await run({ ...current, lastVersion });
    assert.deepEqual(first.resets, [currentId]);
    assert.deepEqual(first.saved, [['2.0.10', true]]);
  }
  const same = { ...current, lastVersion: current.version, lastTeam: current.team };
  assert.deepEqual((await run(same)).resets, []);
  assert.deepEqual((await run({ ...same, team: 'next' })).resets, [currentId]);
});

test('a fresh profile preserves working access and skips development and failed saves', async () => {
  const fresh = { lastVersion: null, team: 'new' };
  for (const over of [{ screenStatus: () => 'granted' }, { packaged: false }, { saveVersion: () => false }]) {
    assert.deepEqual((await run({ ...fresh, ...over })).resets, []);
  }
});

test('a failed screen reset is not retried on the next launch', async () => {
  const profile = { lastVersion: null, team: 'new' };
  let attempts = 0;
  profile.saveVersion = (version) => {
    profile.lastVersion = version;
    profile.lastTeam = profile.team;
  };
  profile.reset = async () => {
    assert.equal(profile.lastTeam, profile.team);
    attempts++;
    return false;
  };
  assert.deepEqual((await run(profile)).results, [{ id: currentId, cleared: false }]);
  await run(profile);
  assert.equal(attempts, 1);
});
