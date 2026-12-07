'use strict';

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
  test(`recover missing screen access upgrading from ${lastVersion}, even if macOS cannot resolve the old bundle`, async () => {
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

test('reopening, first install and development never reset grants', async () => {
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
