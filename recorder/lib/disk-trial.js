'use strict';

/**
 * Loads the disk module and uses each of its operations once, in a process of its own, so a crash inside it can't
 * end the app. Runs before the app itself uses the module for the first time in a launch (delete-module.js).
 *   disk-trial.js <runtime folder> <data folder> <version>
 * Answers { native, reason, digest } once. No answer means that it didn't pass.
 */

const fs = require('node:fs');
const path = require('node:path');
const { load } = require('./disk-native');
const { DeleteDisk } = require('./delete-disk');
const { DiskNote } = require('./disk-note');
const { stat, identify } = require('./file-id');

const PLACE = '.disk-trial-'; // folders with two empty files, removed below or by the next trial

function attempt(disk, dataDir) {
  const work = fs.mkdtempSync(path.join(dataDir, PLACE));
  disk.volume(dataDir);
  const at = name => path.join(work, 'private', name);
  disk.privateDir(path.join(work, 'private'));
  const one = identify(disk.write(at('one'), Buffer.from('one')));
  disk.move(at('one'), at('moved'), one);
  const two = identify(disk.write(at('two'), Buffer.from('two')));
  let refused = false;
  try { disk.move(at('two'), at('moved'), two); } catch (error) { refused = error.code === 'EEXIST'; }
  return refused && identify(stat(at('moved'))) === one && identify(stat(at('two'))) === two && fs.readFileSync(at('moved'), 'utf8') === 'one';
}

function sweep(dataDir) {
  for (const name of fs.readdirSync(dataDir)) {
    if (!name.startsWith(PLACE)) continue;
    try { fs.rmSync(path.join(dataDir, name), { recursive: true, force: true }); } catch { /* the next trial */ }
  }
}

function trial(runtimeDir, dataDir, version, open = load) {
  const note = new DiskNote(dataDir, version);
  let answer;
  try {
    sweep(dataDir);
    const { native, reason, digest, disk } = open({ runtimeDir, entering: found => note.enter(found) });
    answer = { native, reason, digest };
    if (disk && !attempt(new DeleteDisk(disk), dataDir)) answer = { native: 'unavailable', reason: 'trial', digest };
  } catch (error) {
    // The drive may be one that Delete can't work on. That is said for each call, so here it only isn't the module's fault.
    answer = error.code === 'ENOTSUP' && answer?.native === 'available' ? answer : { native: 'unavailable', reason: 'trial', digest: answer?.digest ?? null };
  }
  note.leave();
  try { sweep(dataDir); } catch { /* the next trial */ }
  return answer;
}

if (require.main === module || process.parentPort) {
  const answer = trial(...process.argv.slice(-3));
  if (process.parentPort) process.parentPort.postMessage(answer);
  else process.send?.(answer, () => process.disconnect?.());
}

module.exports = { trial };
