'use strict';

/**
 * The saved sign-in: the VideoDB sign-in (auth.enc), a small JSON value kept encrypted in the
 * data folder.
 *
 *   macOS and Linux   encrypted with a key of Call.md's own, kept beside them in credentials.key
 *                     and readable only by the person's account (lib/secret-file.js). The system's
 *                     keychain or keyring is never asked: Electron's safeStorage is not called at
 *                     all, since any call to it can reach the keychain and make macOS ask the
 *                     person for it.
 *   Windows           encrypted by Windows for the person's account (Electron's safeStorage),
 *                     which never asks.
 *
 * A file that cannot be read (written by a version that used the keychain, its key missing or
 * damaged, its bytes changed) is unreadable, never guessed at: the person is asked to sign in
 * again, and the next save writes the file afresh, with a new key when one is needed.
 * A file another program only holds just now (on Windows, an antivirus scan) is read again for a moment, and at the
 * next look after that: the person is still signed in.
 * Nothing is ever kept as plain text.
 *
 * Dependencies are injected so this file runs in Electron and in tests.
 */

const fs = require('fs');
const store = require('./store');
const SecretFile = require('./secret-file');
const { layout, userPath } = require('./paths');

const HELD_TRIES = 10; // about a second in all
const UNAVAILABLE = 'Secure credential storage is not available on this computer.';

/** Windows: what the system encrypts for this account. */
function systemBox(safeStorage) {
  const available = () => {
    try {
      return Boolean(safeStorage && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  };
  return {
    seal(text) {
      if (!available()) throw new Error(UNAVAILABLE);
      return safeStorage.encryptString(text);
    },
    open(bytes) {
      if (!available()) throw new Error('secure credential storage is not available');
      return safeStorage.decryptString(bytes);
    },
  };
}

/** macOS and Linux: Call.md's own key file. The key is made at the first save, never at a read. */
function fileBox(keyFile) {
  return {
    seal: (text) => SecretFile.seal(SecretFile.loadOrCreateKey(keyFile), text),
    open(bytes) {
      if (!SecretFile.isSealed(bytes)) throw new Error('it was not saved by this version of Call.md');
      const key = SecretFile.loadKey(keyFile);
      if (!key) throw new Error('its key is missing or damaged');
      const text = SecretFile.open(key, bytes);
      if (text === null) throw new Error('its key does not open it');
      return text;
    },
  };
}

/** One saved value: { load, save, clear, unreadable, held }. `what` names it in the log; the value never goes there. */
function savedValue({ file, box, memory, log, what }) {
  let cache;
  let unreadable = false; // the file is there but could not be read
  let held = false; // another program held it at the last look: only the first look waits for it
  return {
    load() {
      if (memory) return cache || null;
      if (cache !== undefined) return cache;
      try {
        cache = store.retrying(() => JSON.parse(box.open(fs.readFileSync(userPath(file)))), { tries: held ? 1 : HELD_TRIES });
        unreadable = !cache;
      } catch (error) {
        const missing = error?.code === 'ENOENT';
        const again = store.TRANSIENT_IO.has(error?.code);
        unreadable = !missing;
        if (!missing && !held) log('warn', `the saved ${what} could not be read`, { error: String((error && error.message) || error).slice(0, 200) });
        held = again;
        if (again) return null; // not remembered: the next look reads it again
        cache = null;
      }
      held = false;
      if (cache?.signedOut) cache = null;
      return cache;
    },
    unreadable() {
      this.load();
      return unreadable;
    },
    /** Another program held the file at the last look: the saved value may be fine. */
    held: () => held,
    save(value) {
      if (memory) {
        cache = value;
        return;
      }
      store.writeFileAtomic(file, box.seal(JSON.stringify(value)));
      cache = value;
      unreadable = held = false;
    },
    clear() {
      if (!memory) {
        try {
          fs.unlinkSync(userPath(file));
        } catch (error) {
          if (error.code !== 'ENOENT') {
            // Some filesystems allow replacing a file even when unlink fails.
            try {
              store.writeFileAtomic(file, box.seal(JSON.stringify({ signedOut: true })));
            } catch {
              cache = null;
              unreadable = held = false;
              return false;
            }
          }
        }
      }
      cache = null;
      unreadable = held = false;
    },
  };
}

/**
 * { credentials } for a data folder.
 *   platform     process.platform
 *   safeStorage  Electron's; used on Windows only
 *   dataDir      where auth.enc and credentials.key live
 *   memory       --memory-credentials: kept in memory only, nothing is read or written
 */
function savedSignIns({ platform = process.platform, safeStorage = null, dataDir, memory = false, log = () => {} }) {
  const L = layout(dataDir);
  const box = platform === 'win32' ? systemBox(safeStorage) : fileBox(L.credentialsKey);
  return {
    credentials: savedValue({ file: L.auth, box, memory, log, what: 'sign-in' }),
  };
}

module.exports = { savedSignIns };
