// Stepping stones: published releases that changed what older updaters accept (the feed address, the app
// identifier, the signing certificate or the update key). Each feed this release writes names them, signed,
// so a copy older than `below` installs `version` first, even after newer versions are out (recorder/lib/updates.js).
// Only copies whose updater reads `steps` (2.0.5 and later) use them; older copies need the stone to stay newest
// in the feed they read, as the release runbook's update paths say.
//
// One entry per stone, files exactly as its own feed listed them (url, sha256, size), per platform:
//   { below: '2.0.8', version: '2.0.8', files: { darwin: { arm64, x64 }, win32: { x64 }, linux: { x64 } } }
export const STEPPING_STONES = [];

/** The stones for one platform ('darwin', 'win32', 'linux'), as a feed's `steps`. */
export function stepsFor(platform, stones = STEPPING_STONES) {
  return stones.filter((s) => s.files && s.files[platform]).map((s) => ({ below: s.below, version: s.version, files: s.files[platform] }));
}
