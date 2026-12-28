'use strict';

/**
 * A secret kept in a file of Call.md's own, for the saved sign-ins on macOS and Linux
 * (lib/credentials.js): AES-256-GCM with a random 32-byte key that lives in a file beside
 * them, readable only by the person's account. Nothing here asks the system's keychain or
 * keyring, so nothing here can make the system ask the person anything.
 *
 * A sealed file says what it is:
 *
 *   "CMSF" 0x01 | nonce (12 bytes) | tag (16 bytes) | ciphertext
 *
 * so a file from another version or another program is told apart by its first bytes and is
 * simply not read. The first five bytes are authenticated with the text.
 *
 * No Electron here: this file runs in tests.
 */

const fs = require('fs');
const { userPath } = require('./paths');
const crypto = require('crypto');
const store = require('./store');

const MAGIC = Buffer.from([0x43, 0x4d, 0x53, 0x46, 0x01]); // "CMSF", then the format's version
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + NONCE_BYTES + TAG_BYTES;

const isKey = (key) => Buffer.isBuffer(key) && key.length === KEY_BYTES;

/** Whether these bytes are a file this module wrote (by their first bytes; says nothing about the key). */
function isSealed(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= HEADER_BYTES && buffer.subarray(0, MAGIC.length).equals(MAGIC);
}

/** The text, encrypted with the key: the bytes to write to the file. */
function seal(key, text) {
  if (!isKey(key)) throw new Error('the key must be 32 bytes');
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), body]);
}

/**
 * The text a sealed file holds, or null when it cannot be had: another key, bytes that were
 * changed, a file cut short, or a file this module did not write. Never throws.
 */
function open(key, buffer) {
  if (!isKey(key) || !isSealed(buffer)) return null;
  try {
    const nonce = buffer.subarray(MAGIC.length, MAGIC.length + NONCE_BYTES);
    const tag = buffer.subarray(MAGIC.length + NONCE_BYTES, HEADER_BYTES);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(buffer.subarray(HEADER_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * The key in the file, or null when the file is missing or is not a key (not exactly 32 bytes). A file another program
 * holds just now is neither: that error is thrown, so the caller can read again.
 */
function loadKey(file) {
  try {
    const key = fs.readFileSync(userPath(file));
    return isKey(key) ? key : null;
  } catch (error) {
    if (store.TRANSIENT_IO.has(error.code)) throw error;
    return null;
  }
}

/**
 * The key in the file, made first when there is none, the file is damaged or it can't be read: 32 random bytes,
 * written whole (a temp file, then a rename) and readable only by the person's account.
 */
function loadOrCreateKey(file) {
  try {
    const saved = store.retrying(() => loadKey(file));
    if (saved) return saved;
  } catch {
    // Still not readable: what is about to be saved is sealed whole, so a new key serves it.
  }
  const key = crypto.randomBytes(KEY_BYTES);
  store.writeFileAtomic(file, key, store.FILE_MODE);
  return key;
}

module.exports = { seal, open, isSealed, loadKey, loadOrCreateKey, MAGIC, KEY_BYTES };
