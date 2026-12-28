'use strict';

/** A finished call, and the real disk module of this computer from this release's own files. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const F = require('../lib/call-files');
const Info = require('../lib/meeting-info');
const { ADDON, TARGETS, load } = require('../lib/disk-native');
const { DeleteDisk } = require('../lib/delete-disk');
const { DeleteJournal } = require('../lib/delete-journal');
const Checks = require('../lib/delete-checks');
const lock = require('../lib/meeting-lock');
const { folders, record, finishing } = require('./call-fixture.cjs');

const OWNER = 'user-1';

/** A runtime folder with this release's module in it. */
function runtime() {
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-')));
  fs.mkdirSync(path.join(runtimeDir, 'native'));
  fs.copyFileSync(path.join(__dirname, '../..', TARGETS[`${process.platform}-${process.arch}`]), path.join(runtimeDir, ADDON));
  return runtimeDir;
}
let native;
function disk() {
  if (!native) {
    native = load({ runtimeDir: runtime() });
    if (!native.disk) throw new Error('the disk module of this release did not load: ' + native.reason);
  }
  return new DeleteDisk(native.disk);
}

/** The calls folder, this profile's data folder, and what a Delete works with. */
function setup() {
  const at = folders();
  at.data = fs.realpathSync.native(at.data);
  F.useData(at.data);
  lock.useProfile(at.data);
  const tools = { dataDir: at.data, disk: disk(), journal: new DeleteJournal(at.data, disk()) };
  return { ...at, ...tools, tools };
}

const READY = { status: 'ready', source: 'file', video_id: 'm-video', stream_url: 'https://stream.example/1', player_url: 'https://player.example/1' };
/** Recorded by this profile, stopped, saved. info: what is different in its record. */
function finished(id, { info = {}, ago = 5 * 60 * 60 * 1000 } = {}) {
  const call = record(id);
  F.step('finish', finishing(call));
  if (!Checks.ownMark()) throw new Error('This profile has no mark'); // else a call has to rest, and nobody can set the time of a file's last change
  change(call, { status: 'ready', export: READY, media_owner: OWNER, page_owner: OWNER, made_by: Checks.ownMark(), page_pending: undefined, index_pending: undefined, ...info });
  if (ago) rested(call.dir, ago);
  return call;
}
/** The record as another version, or a crash, may have left it. */
function change(call, fields) {
  fs.writeFileSync(call.file('info.json'), JSON.stringify({ ...Info.read(call.file('info.json')), ...fields }, null, 2) + '\n');
}
/** Every file as if it hadn't been changed for this long. */
function rested(dir, ago, now = Date.now()) {
  for (const name of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, name), new Date(now - ago), new Date(now - ago));
}

/** Everything in a folder: names, kinds, bytes and times. Two that are equal are byte for byte the same. */
function picture(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map(name => {
    const s = fs.lstatSync(path.join(dir, name), { bigint: true });
    return [name, s.ino, s.mode, s.mtimeNs, s.isFile() ? fs.readFileSync(path.join(dir, name), 'hex') : ''].join('|');
  });
}

module.exports = { OWNER, READY, runtime, disk, setup, finished, change, rested, picture };
