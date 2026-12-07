'use strict';

/**
 * Starting after an update, following Record.md's src/main/after-update.js and
 * Call.md 1.1.0's. macOS ties Screen & System Audio Recording to a build's
 * signature. When a new build is signed differently (a new certificate, as
 * the build-signing work brings), the entry made for the earlier build no
 * longer applies, while System Settings still shows Call.md switched on, and
 * turning it off and on does not help. Call.md then clears its own entry so
 * setup asks afresh. Only this app's entry, only Screen Recording, and no
 * administrator rights; nothing happens when the permission still works.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RECORDER_ID = 'io.videodb.callmd.recorder'; // 2.0.0 through 2.0.5
const BUNDLE_ID = 'com.videodb.call-md'; // 1.x and 2.0.6 onward

/** A missing grant after an upgrade may belong to the previous bundle ID even when Settings shows Call.md enabled. */
async function afterUpdate({ version, lastVersion, packaged, screenStatus, saveVersion, reset = resetScreen }) {
  if (lastVersion === version) return [];
  const askAgain = Boolean(lastVersion && packaged && screenStatus() !== 'granted');
  saveVersion(version, askAgain);
  if (!askAgain) return [];

  // 2.0.6 changed identity but left 2.0.5's row behind. A direct upgrade and an upgrade through 2.0.6 both need this.
  const ids = /^2\.0\.[0-6]$/.test(lastVersion) ? [RECORDER_ID, BUNDLE_ID] : [BUNDLE_ID];
  const results = [];
  for (const id of ids) {
    const cleared = await reset(id);
    results.push({ id, cleared });
  }
  return results;
}

async function resetScreen(id) {
  // macOS may reject a scoped reset once the old bundle is gone. Never fall back to resetting other apps.
  return (await run('/usr/bin/tccutil', ['reset', 'ScreenCapture', id])) !== null;
}

/** Call.md 1.x's id. Installing 2.0 by hand leaves its entries switched on in System Settings, under the same name. */
const OLD_BUNDLE_ID = 'com.videodb.call-md';
const OLD_SERVICES = ['ScreenCapture', 'Microphone', 'Accessibility']; // what 1.x asked for

/**
 * Once: when Call.md 1.x is on this Mac, its permission entries are cleared,
 * so System Settings no longer shows an old "Call.md" switched on while this
 * one asks. The old app and its data stay. Nothing when the old id is this
 * build's own (from 2.0.6). Resolves to true when it cleared them.
 *   checked: it ran before; packaged; markChecked(); found(), reset(): for the tests
 */
async function resetOldApp({ checked, packaged, markChecked, ownId = BUNDLE_ID, found = findOldApp, reset = resetOldEntries }) {
  if (checked || !packaged || ownId === OLD_BUNDLE_ID) return false;
  const present = await found();
  markChecked();
  if (!present) return false;
  await reset();
  return true;
}

const run = (file, args) => new Promise((resolve) => execFile(file, args, { timeout: 5000 }, (error, stdout) => resolve(error ? null : String(stdout))));

/** Whether a 1.x app is on this Mac: Spotlight, else a look in the two Applications folders. */
async function findOldApp({ home = os.homedir(), applications = '/Applications', locate = run } = {}) {
  const hits = await locate('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == "${OLD_BUNDLE_ID}"`]);
  if (hits && hits.trim()) return true;
  for (const dir of [applications, path.join(home, 'Applications')]) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.app') && /call/i.test(n));
    } catch {
      continue;
    }
    for (const n of names) {
      const id = await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(dir, n, 'Contents', 'Info.plist')]);
      if (id && id.trim() === OLD_BUNDLE_ID) return true;
    }
  }
  return false;
}

async function resetOldEntries() {
  for (const service of OLD_SERVICES) await run('/usr/bin/tccutil', ['reset', service, OLD_BUNDLE_ID]);
}

module.exports = { afterUpdate, resetOldApp, findOldApp, BUNDLE_ID, OLD_BUNDLE_ID };
