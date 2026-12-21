'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ensureStartMenuLink } = require('../lib/start-menu-link');

const LINK = 'C:\\Users\\x\\Start Menu\\Programs\\Call.md.lnk';
const want = { target: 'C:\\Call.md\\electron.exe', args: '.', appUserModelId: 'com.videodb.callmd', description: 'Call.md by VideoDB: meeting workflow for Claude', icon: 'C:\\data\\call-md.ico', iconIndex: 0 };

// A fake shell with one link on "disk" (or none), counting the writes.
function world(have, { readThrows = false, writeOk = true } = {}) {
  const w = { link: have, writes: [], logs: [] };
  w.shell = {
    readShortcutLink() {
      if (readThrows) throw new Error('locked');
      return w.link;
    },
    writeShortcutLink(_link, op, details) {
      w.writes.push(op);
      if (writeOk) w.link = { ...details };
      return writeOk;
    },
  };
  w.run = () => ensureStartMenuLink({ shell: w.shell, exists: () => w.link !== null, link: LINK, want, log: (...a) => w.logs.push(a) });
  return w;
}

test('no link: it is created once', () => {
  const w = world(null);
  assert.equal(w.run(), 'created');
  assert.equal(w.run(), 'current');
  assert.deepEqual(w.writes, ['create']);
});

test('our link with an older description is rewritten once, then left alone', () => {
  const w = world({ ...want, description: 'Call.md by VideoDB: meeting recorder for Claude' });
  assert.equal(w.run(), 'rewritten');
  assert.equal(w.link.description, want.description);
  assert.equal(w.run(), 'current');
  assert.deepEqual(w.writes, ['replace']);
});

test('our link that already says the current text is not written', () => {
  const w = world({ ...want });
  assert.equal(w.run(), 'current');
  assert.deepEqual(w.writes, []);
});

test('our link follows the program when the recorder moves to a new version', () => {
  const w = world({ ...want, target: 'C:\\Call.md-old\\electron.exe' });
  assert.equal(w.run(), 'rewritten');
  assert.equal(w.link.target, want.target);
});

test('a link with another program and another AppUserModelID is not touched, and the skip is logged', () => {
  const other = { ...want, target: 'C:\\Other\\app.exe', appUserModelId: 'com.other.app', icon: 'C:\\Other\\app.ico', description: 'Other' };
  const w = world({ ...other });
  assert.equal(w.run(), 'skipped-foreign');
  assert.deepEqual(w.writes, []);
  assert.deepEqual(w.link, other);
  assert.match(w.logs[0][1], /not Call\.md's own/);
});

test('a link with our program but another AppUserModelID is not touched', () => {
  const w = world({ ...want, appUserModelId: 'com.other.app' });
  assert.equal(w.run(), 'skipped-foreign');
  assert.deepEqual(w.writes, []);
});

test('the installer\'s link (our AppUserModelID, the installed app and its own icon) is not touched', () => {
  const w = world({ ...want, target: 'C:\\Program Files\\Call.md\\Call.md.exe', icon: 'C:\\Program Files\\Call.md\\Call.md.exe', description: 'Call.md' });
  assert.equal(w.run(), 'skipped-foreign');
  assert.deepEqual(w.writes, []);
});

test('a link that cannot be read is not touched, and the skip is logged', () => {
  const w = world({ ...want }, { readThrows: true });
  assert.equal(w.run(), 'skipped-unreadable');
  assert.deepEqual(w.writes, []);
  assert.match(w.logs[0][1], /cannot be read/);
  const empty = world({});
  empty.shell.readShortcutLink = () => null;
  assert.equal(empty.run(), 'skipped-unreadable');
  assert.deepEqual(empty.writes, []);
});

test('a failed write is one attempt per run, with a warning, and no retry loop', () => {
  const w = world({ ...want, description: 'old' }, { writeOk: false });
  assert.equal(w.run(), 'failed');
  assert.deepEqual(w.writes, ['replace']);
  assert.equal(w.logs.at(-1)[0], 'warn');
  const created = world(null, { writeOk: false });
  assert.equal(created.run(), 'failed');
  assert.deepEqual(created.writes, ['create']);
});

test('main.js hands the decision to the module and writes no link itself', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /ensureStartMenuLink\(\{ shell, exists: fs\.existsSync, link, want, log \}\)/);
  assert.doesNotMatch(main, /shell\.writeShortcutLink/);
});
