// How a release build is signed and notarised. From 2.0.10 Call.md is signed with VideoDB's Apple
// Developer ID and notarised by Apple, so a copy downloaded in a browser opens without the
// "Open Anyway" step. Builds signed with it share one designated requirement (the team, not a
// build's bytes or one certificate), so macOS keeps the microphone and Screen & System Audio
// Recording across updates and across a renewed certificate. 2.0.9 is the release whose updater
// first accepts it (recorder/lib/updates.js).
//
// The identity is in the login keychain of the Mac that builds releases; notarisation uses a
// notarytool keychain profile there. The signing folder keeps the update key. Never commit either.
import paths from '../../recorder/lib/paths.js';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

// One definition of the team and its requirement: the updater's, which installed copies hold builds to.
const { DEVELOPER_ID_TEAM, developerIdRequirement } = createRequire(import.meta.url)('../../recorder/lib/updates.js');
export const TEAM_ID = DEVELOPER_ID_TEAM;
export { developerIdRequirement };
export const SIGNING_NAME = `Developer ID Application: SPEXT LABS INDIA PRIVATE LIMITED (${TEAM_ID})`;
/** The notarytool keychain profile (`xcrun notarytool store-credentials`): a name, never the credentials. */
export const NOTARY_PROFILE = process.env.CALL_MD_NOTARY_PROFILE || 'record-md-notary';
/** The update key (scripts/publish-update.mjs) and, until every copy is past 2.0.9, the old certificate. */
export const SIGNING_HOME = path.join(paths.userHome(), 'Library', 'Application Support', 'call-md-release');

const security = (...args) => execFileSync('/usr/bin/security', args, { stdio: 'pipe' }).toString();

/** { hash, team } to sign with, or null when this Mac has no Developer ID identity for the team. */
export function signingIdentity({ find = security } = {}) {
  if (process.platform !== 'darwin' && find === security) return null;
  // -v: valid identities only (an expired or revoked certificate is left out). The SHA-1, so the
  // name can never pick another certificate.
  const listing = find('find-identity', '-v', '-p', 'codesigning');
  const escaped = SIGNING_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = listing.match(new RegExp(`([0-9A-F]{40}) "${escaped}"`));
  return match ? { hash: match[1], team: TEAM_ID } : null;
}

/** Whether codesign's requirement text names Apple's Developer ID and this team. */
export function isDeveloperIdRequirement(text) {
  return /anchor apple generic/.test(text) && /1\.2\.840\.113635\.100\.6\.2\.6/.test(text) && new RegExp(`subject\\.OU\\]\\s*=\\s*"?${TEAM_ID}"?`).test(text);
}
