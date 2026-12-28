'use strict';

// The saved sign-ins: a key file of Call.md's own on macOS and Linux (never the keychain), Windows' own storage on Windows.

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
require('./helpers'); // a throwaway meetings folder
const SF = require('../lib/secret-file');
const { savedSignIns } = require('../lib/credentials');
const D = require('../lib/diagnostics');
const { holdReads } = require('./held-file');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-credentials-'));
const POSIX = process.platform !== 'win32'; // Windows has no owner-only file mode to read back
const mode = (file) => fs.statSync(file).mode & 0o777;
const SIGN_IN = { api_key: ['fake', 'saved', 'sign-in'].join('-'), email: 'someone@example.com' };

/** Electron's safeStorage, refusing every use: reading any part of it fails the test. */
const forbidden = () =>
  new Proxy(
    {},
    {
      get(_target, prop) {
        throw new Error(`safeStorage.${String(prop)} was used`);
      },
    }
  );

/** A stand-in for Windows' storage: it counts what is asked of it and can be switched off. */
function windowsStorage() {
  const calls = { available: 0, encrypt: 0, decrypt: 0 };
  const storage = {
    on: true,
    calls,
    isEncryptionAvailable() {
      calls.available += 1;
      return storage.on;
    },
    encryptString(text) {
      calls.encrypt += 1;
      return Buffer.concat([Buffer.from('DPAPI'), Buffer.from(text, 'utf8').reverse()]);
    },
    decryptString(bytes) {
      calls.decrypt += 1;
      if (bytes.subarray(0, 5).toString() !== 'DPAPI') throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
      return Buffer.from(bytes.subarray(5)).reverse().toString('utf8');
    },
  };
  return storage;
}

for (const platform of ['darwin', 'linux']) {
  test(`${platform}: sign-ins are kept with Call.md's own key and safeStorage is never used`, () => {
    const dir = tmp();
    const lines = [];
    const make = () => savedSignIns({ platform, safeStorage: forbidden(), dataDir: dir, log: (level, msg, more) => lines.push({ level, msg, ...more }) });
    const first = make();
    assert.equal(first.credentials.load(), null, 'nothing saved yet');
    assert.equal(first.credentials.unreadable(), false);
    assert.deepEqual(fs.readdirSync(dir), [], 'reading writes nothing, not even a key');

    first.credentials.save(SIGN_IN);
    assert.deepEqual(first.credentials.load(), SIGN_IN);
    const auth = path.join(dir, 'auth.enc');
    const keyFile = path.join(dir, 'credentials.key');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['auth.enc', 'credentials.key']);
    assert.ok(SF.isSealed(fs.readFileSync(auth)));
    assert.ok(!fs.readFileSync(auth).includes(Buffer.from(SIGN_IN.api_key)), 'never plain text');
    if (POSIX) assert.deepEqual([mode(auth), mode(keyFile)], [0o600, 0o600]);
    const key = fs.readFileSync(keyFile);

    // The app starts again: the sign-in is read from the files, with the same key.
    const second = make();
    assert.deepEqual(second.credentials.load(), SIGN_IN);
    second.credentials.save(SIGN_IN);
    assert.deepEqual(fs.readFileSync(keyFile), key, 'the key is kept');

    // Signing out removes the sign-in and leaves the key.
    second.credentials.clear();
    assert.equal(second.credentials.load(), null);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['credentials.key']);
    assert.equal(make().credentials.unreadable(), false, 'signed out is not unreadable');
    assert.deepEqual(lines, [], 'nothing to warn about');
    assert.ok(!JSON.stringify(lines).includes(key.toString('hex')) && !JSON.stringify(lines).includes(key.toString('base64')));
  });

  test(`${platform}: a sign-in saved by an earlier version, with the keychain, is unreadable and is replaced at the next save`, () => {
    const dir = tmp();
    const lines = [];
    const make = () => savedSignIns({ platform, safeStorage: forbidden(), dataDir: dir, log: (level, msg, more) => lines.push({ level, msg, ...more }) });
    const old = Buffer.concat([Buffer.from('v10'), crypto.randomBytes(64)]);
    fs.writeFileSync(path.join(dir, 'auth.enc'), old);
    const s = make();
    assert.equal(s.credentials.load(), null);
    assert.equal(s.credentials.unreadable(), true, 'the person is asked to sign in again');
    assert.deepEqual(lines.map((l) => [l.level, l.msg]), [['warn', 'the saved sign-in could not be read']]);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'auth.enc')), old, 'left as it was until something is saved');
    assert.ok(!fs.existsSync(path.join(dir, 'credentials.key')), 'reading makes no key');

    s.credentials.save(SIGN_IN);
    assert.equal(s.credentials.unreadable(), false);
    assert.ok(SF.isSealed(fs.readFileSync(path.join(dir, 'auth.enc'))), 'written afresh');
    assert.deepEqual(make().credentials.load(), SIGN_IN);
  });

  test(`${platform}: a missing or damaged key makes the saved sign-ins unreadable, and the next save makes a new key`, () => {
    for (const damage of [(file) => fs.unlinkSync(file), (file) => fs.writeFileSync(file, 'not a key'), (file) => fs.writeFileSync(file, crypto.randomBytes(32))]) {
      const dir = tmp();
      const make = () => savedSignIns({ platform, safeStorage: forbidden(), dataDir: dir });
      const before = make();
      before.credentials.save(SIGN_IN);
      const keyFile = path.join(dir, 'credentials.key');
      damage(keyFile);
      const after = make();
      assert.equal(after.credentials.load(), null);
      assert.equal(after.credentials.unreadable(), true);
      after.credentials.save(SIGN_IN);
      assert.equal(fs.readFileSync(keyFile).length, 32);
      if (POSIX) assert.equal(mode(keyFile), 0o600);
      assert.deepEqual(make().credentials.load(), SIGN_IN);
      assert.ok(!fs.readFileSync(path.join(dir, 'auth.enc')).includes(Buffer.from(SIGN_IN.api_key)), 'never plain text');
    }
    // A sign-in whose bytes were changed is unreadable too.
    const dir = tmp();
    const make = () => savedSignIns({ platform, safeStorage: forbidden(), dataDir: dir });
    make().credentials.save(SIGN_IN);
    const auth = path.join(dir, 'auth.enc');
    const bytes = fs.readFileSync(auth);
    bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(auth, bytes);
    assert.equal(make().credentials.load(), null);
    assert.equal(make().credentials.unreadable(), true);
  });
}

for (const [platform, name] of [['win32', 'auth.enc'], ['darwin', 'auth.enc'], ['linux', 'credentials.key']]) {
  test(`${platform}: a ${name} another program holds at launch doesn't sign the person out`, (t) => {
    const dir = tmp();
    const lines = [];
    const make = () => savedSignIns({ platform, safeStorage: platform === 'win32' ? windowsStorage() : forbidden(), dataDir: dir, log: (level, msg) => lines.push(msg) }).credentials;
    make().save(SIGN_IN);
    const file = path.join(dir, name);
    const bytes = fs.readFileSync(file);
    // Held for a moment: the first look waits for it.
    let hold = holdReads(t, file, { times: 3 });
    let c = make();
    assert.deepEqual(c.load(), SIGN_IN);
    assert.equal(c.unreadable(), false);
    assert.equal(hold.refused(), 3);
    assert.deepEqual(lines, []);
    // Held longer: nobody is signed in for now, and it isn't remembered. Later looks don't wait, and it is logged once.
    hold = holdReads(t, file, { code: { win32: 'UNKNOWN', darwin: 'EIO', linux: 'EBUSY' }[platform] });
    c = make();
    assert.equal(c.load(), null);
    assert.equal(c.unreadable(), true);
    const waited = hold.refused();
    assert.equal(c.load(), null);
    assert.equal(hold.refused(), waited + 1);
    assert.deepEqual(lines, ['the saved sign-in could not be read']);
    hold.release();
    assert.deepEqual(c.load(), SIGN_IN, 'signed in again in the same run');
    assert.equal(c.unreadable(), false);
    assert.deepEqual(fs.readFileSync(file), bytes, 'reading changes nothing');
  });
}

test('a sign-in held at launch: once the file is free, all that follows a sign-in happens by itself', (t) => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const dir = tmp();
  const make = () => savedSignIns({ platform: 'win32', safeStorage: windowsStorage(), dataDir: dir }).credentials;
  make().save(SIGN_IN);
  const watch = (credentials) => {
    const seen = { timers: [], cleared: [], did: [] };
    const did = (name) => () => { seen.did.push(name); };
    const context = vm.createContext({
      credentials, auth: { status: () => ({ signedIn: Boolean(credentials.load()) }) },
      recorder: { signedIn: did('waiting pages and recordings'), publish: did('controls') }, refreshTray: did('menu'),
      settingsChanged: did('window, Settings, setup'), connectAfterSignIn: did('library'), setUserProperties: did('properties'),
      setInterval: (fn) => { seen.timers.push(fn); return { unref() {} }; }, clearInterval: (timer) => seen.cleared.push(timer),
    });
    vm.runInContext(`${main.match(/function watchHeldSignIn\(\) \{[\s\S]*?\n\}/)[0]}\nwatchHeldSignIn();`, context);
    return seen;
  };
  const hold = holdReads(t, path.join(dir, 'auth.enc'));
  const c = make();
  assert.equal(c.unreadable(), true);
  const seen = watch(c);
  seen.timers[0]();
  assert.deepEqual([seen.did, seen.cleared.length], [[], 0], 'still held: it looks again');
  hold.release();
  seen.timers[0]();
  assert.deepEqual([seen.did, seen.cleared.length], [['waiting pages and recordings', 'controls', 'menu', 'window, Settings, setup', 'library', 'properties'], 1]);
  // Free again, but damaged: the watch ends and nothing follows, because nobody is signed in.
  const again = holdReads(t, path.join(dir, 'auth.enc'));
  const broken = watch((() => { const x = make(); x.load(); return x; })());
  fs.writeFileSync(path.join(dir, 'auth.enc'), 'damaged');
  again.release();
  broken.timers[0]();
  assert.deepEqual([broken.did, broken.cleared.length], [[], 1]);
  // Damaged for good: the person signs in again, and nothing is watched.
  fs.writeFileSync(path.join(dir, 'auth.enc'), 'damaged');
  const damaged = make();
  assert.equal(damaged.unreadable(), true);
  assert.deepEqual(watch(damaged).timers, []);
});

test('a new sign-in can be saved while the old one or its key stays unreadable', (t) => {
  for (const name of ['auth.enc', 'credentials.key']) {
    const dir = tmp();
    const make = () => savedSignIns({ platform: 'linux', safeStorage: forbidden(), dataDir: dir }).credentials;
    make().save(SIGN_IN);
    const hold = holdReads(t, path.join(dir, name), { code: 'EACCES' });
    const c = make();
    assert.equal(c.load(), null);
    const next = { ...SIGN_IN, email: 'other@example.com' };
    c.save(next);
    assert.deepEqual([c.load(), c.unreadable()], [next, false]);
    hold.release();
    assert.deepEqual(make().load(), next);
  }
});

test('Windows keeps the sign-ins with its own storage, as before: no key file', () => {
  const dir = tmp();
  const storage = windowsStorage();
  const make = () => savedSignIns({ platform: 'win32', safeStorage: storage, dataDir: dir });
  const first = make();
  assert.equal(first.credentials.load(), null);
  first.credentials.save(SIGN_IN);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['auth.enc'], 'no key file on Windows');
  assert.equal(fs.readFileSync(path.join(dir, 'auth.enc')).subarray(0, 5).toString(), 'DPAPI');
  assert.equal(storage.calls.encrypt, 1);
  assert.deepEqual(make().credentials.load(), SIGN_IN);

  // What Windows cannot decrypt is unreadable.
  fs.writeFileSync(path.join(dir, 'auth.enc'), 'something else');
  const lost = make();
  assert.equal(lost.credentials.load(), null);
  assert.equal(lost.credentials.unreadable(), true);

  // Without Windows' storage nothing is written, and signing in fails with the message it always had.
  storage.on = false;
  const off = make();
  assert.equal(off.credentials.load(), null);
  assert.equal(off.credentials.unreadable(), true);
  const other = tmp();
  const none = savedSignIns({ platform: 'win32', safeStorage: storage, dataDir: other });
  assert.throws(() => none.credentials.save(SIGN_IN), /^Error: Secure credential storage is not available on this computer\.$/);
  assert.deepEqual(fs.readdirSync(other), [], 'never plain text instead');
});

test('--memory-credentials keeps the sign-in in memory only, on every system', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'auth.enc'), 'left by another run');
    const s = savedSignIns({ platform, safeStorage: forbidden(), dataDir: dir, memory: true });
    assert.equal(s.credentials.load(), null, 'the file is not read');
    assert.equal(s.credentials.unreadable(), false);
    s.credentials.save(SIGN_IN);
    assert.deepEqual(s.credentials.load(), SIGN_IN);
    s.credentials.clear();
    assert.equal(s.credentials.load(), null);
    assert.deepEqual(fs.readdirSync(dir), ['auth.enc'], 'nothing written, nothing removed');
    assert.equal(fs.readFileSync(path.join(dir, 'auth.enc'), 'utf8'), 'left by another run');
  }
});

test('main.js gets the sign-ins from the factory and hands safeStorage over on Windows only', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /savedSignIns\(\{ platform: process\.platform, safeStorage: process\.platform === 'win32' \? safeStorage : null, dataDir: DATA, memory: MEMORY_CREDENTIALS, log \}\)/);
  // The import and that one line: nothing else in main.js touches safeStorage, in code or in a comment that is not about it.
  const uses = main.split('\n').filter((line) => /\bsafeStorage\b/.test(line) && !/^\s*(\*|\/\/)/.test(line));
  assert.deepEqual(uses.map((line) => line.trim().split(' = ')[0]), ['safeStorage,', 'const { credentials }']);
  // Export Diagnostics takes log files from the logs folder only, by name.
  assert.match(main, /collectReport\(reportId, \{ facts: diagnosticFacts\(\), callIds: P\.listMeetingIds\(DATA\), logDir: L\.logs, extraLogs: \[path\.join\(L\.logs, 'boot\.log'\), path\.join\(L\.logs, 'install\.log'\), path\.join\(L\.logs, 'install\.log\.1'\)\] \}\)/);
  assert.match(main, /Sign in again\. Call\.md could not read the sign-in it saved on this computer\./, 'the message a person sees is unchanged');
});

test('a diagnostics report never carries the key file or the encrypted sign-ins, even from the folder they are in', () => {
  const dir = tmp();
  const s = savedSignIns({ platform: 'darwin', safeStorage: forbidden(), dataDir: dir });
  s.credentials.save(SIGN_IN);
  const key = fs.readFileSync(path.join(dir, 'credentials.key'));
  fs.writeFileSync(path.join(dir, 'recorder.log'), '{"msg":"started"}\n');
  // The data folder itself given as the log folder, and the three files named as extra logs: the worst a caller could do.
  const files = D.collectReport('CM-TEST', { facts: { dataDir: dir }, logDir: dir, extraLogs: [path.join(dir, 'boot.log')], home: os.homedir() });
  assert.deepEqual(Object.keys(files).sort(), ['README.txt', 'logs/recorder.log', 'report.json']);
  const zip = D.zip(files);
  for (const secret of [key, fs.readFileSync(path.join(dir, 'auth.enc'))]) {
    for (const bytes of Object.values(files)) assert.ok(!bytes.includes(secret));
    assert.ok(!zip.includes(secret));
  }
  assert.ok(!Object.keys(files).some((name) => /\.(key|enc)$/.test(name)));
});
