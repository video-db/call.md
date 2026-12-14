// Stepping stones: published releases that changed what older updaters accept (the feed address, the app
// identifier, the signing certificate or the update key). Each feed this release writes names them, signed,
// so a copy older than `below` installs `version` first, even after newer versions are out (recorder/lib/updates.js).
// Only copies whose updater reads `steps` (2.0.5 and later) use them; older copies need the stone to stay newest
// in the feed they read, as the release runbook's update paths say.
//
// One entry per stone, files exactly as its own feed listed them (url, sha256, size), per platform:
//   { below: '2.0.8', version: '2.0.8', files: { darwin: { arm64, x64 }, win32: { x64 }, linux: { x64 } } }
export const STEPPING_STONES = [
  // 2.0.9 trusts both the old self-signed certificate and VideoDB's Developer ID (2.0.10 on); 2.0.8 and older only the
  // old one, so a Mac below 2.0.9 installs 2.0.9 first, then the newest. Windows and Linux were not re-signed.
  {
    below: '2.0.9',
    version: '2.0.9',
    files: {
      darwin: {
        arm64: { url: 'https://artifacts.videodb.io/call.md/v2.0.9/call.md-2.0.9-mac-arm64.zip', sha256: 'a8398208e1ff8d97d7fe4a3d46653ca1d8ac5f5f2a0cade97ecc6e1b3035eb73', size: 141145333 },
        x64: { url: 'https://artifacts.videodb.io/call.md/v2.0.9/call.md-2.0.9-mac-x64.zip', sha256: '6f384363edfcd67151973c773cd966616e871fcf1fe18d01c747d6d4444270a8', size: 148142586 },
      },
    },
  },
];

/** The stones for one platform ('darwin', 'win32', 'linux'), as a feed's `steps`. */
export function stepsFor(platform, stones = STEPPING_STONES) {
  return stones.filter((s) => s.files && s.files[platform]).map((s) => ({ below: s.below, version: s.version, files: s.files[platform] }));
}
