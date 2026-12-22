'use strict';

// A secret in a file of Call.md's own (lib/secret-file.js): what the saved sign-ins are kept with on macOS and Linux.

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const SF = require('../lib/secret-file');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-secret-'));
const POSIX = process.platform !== 'win32'; // Windows has no owner-only file mode to read back
const mode = (file) => fs.statSync(file).mode & 0o777;
const SIGN_IN = { api_key: ['fake', 'saved', 'sign-in'].join('-'), email: 'someone@example.com' };

test('a sealed secret opens with its key and with nothing else', () => {
  const key = crypto.randomBytes(32);
  const text = JSON.stringify({ ...SIGN_IN, note: 'ünïcode ✓' });
  const sealed = SF.seal(key, text);
  assert.ok(SF.isSealed(sealed));
  assert.equal(sealed.subarray(0, 4).toString('latin1'), 'CMSF', 'the file says what it is');
  assert.equal(SF.open(key, sealed), text);
  assert.ok(!sealed.includes(Buffer.from(SIGN_IN.api_key)), 'never the plain text');
  assert.notDeepEqual(SF.seal(key, text), sealed, 'a fresh nonce each time');
  assert.equal(SF.open(key, SF.seal(key, '')), '', 'an empty text is still a text');

  assert.equal(SF.open(crypto.randomBytes(32), sealed), null, 'another key');
  for (const at of [5, 17, sealed.length - 1]) {
    // the nonce, the tag, the ciphertext
    const changed = Buffer.from(sealed);
    changed[at] ^= 1;
    assert.equal(SF.open(key, changed), null, `a changed byte at ${at}`);
  }
  const otherVersion = Buffer.from(sealed);
  otherVersion[4] = 2;
  assert.equal(SF.open(key, otherVersion), null, 'a later format is not guessed at');
  assert.equal(SF.open(key, sealed.subarray(0, sealed.length - 3)), null, 'cut short');
  assert.equal(SF.open(key, sealed.subarray(0, 20)), null, 'shorter than its header');
  assert.equal(SF.open(key.subarray(0, 16), sealed), null, 'a key of the wrong length');
  assert.equal(SF.open(null, sealed), null);
  assert.throws(() => SF.seal(key.subarray(0, 16), text), /32 bytes/, 'nothing is sealed with a bad key');
});

test('a file this version did not write is refused without an error', () => {
  const key = crypto.randomBytes(32);
  // What Electron's safeStorage wrote on a Mac ("v10" and AES-CBC blocks) and on Linux ("v11"), and other files.
  const foreign = [Buffer.concat([Buffer.from('v10'), crypto.randomBytes(48)]), Buffer.concat([Buffer.from('v11'), crypto.randomBytes(64)]), Buffer.from('a sign-in this version cannot open'), Buffer.from(JSON.stringify(SIGN_IN)), Buffer.alloc(0), crypto.randomBytes(200)];
  for (const bytes of foreign) {
    assert.equal(SF.isSealed(bytes), false);
    assert.equal(SF.open(key, bytes), null);
  }
  for (const notBytes of [null, undefined, 'CMSF\u0001 as a string', 42]) assert.equal(SF.open(key, notBytes), null);
});

test('the key file is made once, readable only by this account, and used again', () => {
  const dir = tmp();
  const file = path.join(dir, 'deeper', 'credentials.key');
  assert.equal(SF.loadKey(file), null, 'no key yet, and reading makes none');
  assert.ok(!fs.existsSync(file));
  const key = SF.loadOrCreateKey(file);
  assert.equal(key.length, 32);
  assert.deepEqual(fs.readFileSync(file), key);
  if (POSIX) assert.equal(mode(file), 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['credentials.key'], 'no temp file left behind');
  assert.deepEqual(SF.loadOrCreateKey(file), key, 'the same key the next time');
  assert.deepEqual(SF.loadKey(file), key);

  // A damaged key file is no key: reading gives nothing, and the next save makes a new one.
  fs.writeFileSync(file, key.subarray(0, 10));
  assert.equal(SF.loadKey(file), null);
  const fresh = SF.loadOrCreateKey(file);
  assert.equal(fresh.length, 32);
  assert.notDeepEqual(fresh, key);
  if (POSIX) assert.equal(mode(file), 0o600);
});
