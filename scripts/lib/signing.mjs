// Call.md's own code-signing certificate for release builds, as Record.md and Call.md 1.1.0 sign
// theirs. Builds signed with it share one designated requirement (the certificate, not a build's
// bytes or its name alone), so macOS keeps the microphone and Screen & System Audio Recording
// across updates, and no other app can claim Call.md's permissions by taking its bundle
// identifier. It is self-signed: no Apple account, and no notarisation.
//
// It is the "Call.md Release Signing" certificate, kept on the Mac that builds releases in the
// signing folder (a keychain of its own and its password). The release owner's runbook says how
// that folder is made. Never commit it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const SIGNING_NAME = 'Call.md Release Signing';
export const SIGNING_HOME = path.join(os.homedir(), 'Library', 'Application Support', 'call-md-release');
const KEYCHAIN = path.join(SIGNING_HOME, 'call-md-signing.keychain-db');
const PASSWORD = path.join(SIGNING_HOME, 'call-md-signing.password');

/** { hash, keychain } to sign with, or null when this Mac has no Call.md certificate. */
export function signingIdentity({ home = SIGNING_HOME, security = (...args) => execFileSync('/usr/bin/security', args, { stdio: 'pipe' }).toString() } = {}) {
  const keychain = home === SIGNING_HOME ? KEYCHAIN : path.join(home, 'call-md-signing.keychain-db');
  const passwordFile = home === SIGNING_HOME ? PASSWORD : path.join(home, 'call-md-signing.password');
  if (process.platform !== 'darwin' || !fs.existsSync(keychain) || !fs.existsSync(passwordFile)) return null;
  security('unlock-keychain', '-p', fs.readFileSync(passwordFile, 'utf8').trim(), keychain);
  // The certificate's SHA-1, so the name can never pick another certificate.
  const listing = security('find-identity', '-p', 'codesigning', keychain);
  const match = listing.match(new RegExp(`([0-9A-F]{40}) "${SIGNING_NAME}"`));
  if (!match) throw new Error(`No "${SIGNING_NAME}" identity in ${keychain}.`);
  return { hash: match[1], keychain };
}

/**
 * codesign finds an identity only in a keychain on the user's search list: the certificate's
 * keychain is added for the signing and the list is put back as it was afterwards, whatever
 * happens.
 */
export function withSigningKeychain(identity, work, { security = (...args) => execFileSync('/usr/bin/security', args, { stdio: 'pipe' }).toString() } = {}) {
  if (!identity) return work();
  const before = security('list-keychains', '-d', 'user')
    .split('\n')
    .map((line) => line.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  security('list-keychains', '-d', 'user', '-s', ...before.filter((k) => k !== identity.keychain), identity.keychain);
  try {
    return work();
  } finally {
    security('list-keychains', '-d', 'user', '-s', ...before);
  }
}
