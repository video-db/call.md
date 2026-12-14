// The Amplitude project API key (ingestion only) for a release build, read from the release Mac's private folder,
// beside the update key: ~/Library/Application Support/call-md-release/amplitude.json, { "api_key": "<key>" }, owner-only.
// assemble() writes it into generated callmd.json only if the packaged release has a valid server address.
//
// Reject extra fields. The format alone cannot distinguish an ingestion key from an equally shaped secret.
// No file means the build has no key and the app sends no analytics.
// CALL_MD_AMPLITUDE_FILE names another file (the Linux build machine has no release folder). The key is never printed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIGNING_HOME } from './signing.mjs';

export const AMPLITUDE_FILE = 'amplitude.json';
// The same pattern as recorder/lib/analytics.js KEY_PATTERN (test/release-build.test.mjs keeps them equal).
export const KEY_PATTERN = /^[A-Za-z0-9]{20,64}$/;

// A second copy could ride along in the plugin or SDK, even when analytics is off.
// Compare physical directories so symlinked parents and filesystem case aliases cannot hide it.
export function checkKeyLocation(file, pluginRoot = fileURLToPath(new URL('../../', import.meta.url)), runtime) {
  const stat = fs.lstatSync(file);
  const reject = () => { throw new Error('Keep the analytics key in a separate regular file outside the source and runtime trees.'); };
  if (!stat.isFile() || stat.nlink !== 1) reject();
  const roots = [pluginRoot, runtime].filter(Boolean).map((dir) => fs.statSync(dir, { bigint: true }));
  let dir = path.dirname(fs.realpathSync(file));
  while (true) {
    const here = fs.statSync(dir, { bigint: true });
    if (roots.some((root) => here.dev === root.dev && here.ino === root.ino)) reject();
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

/** { key, file, loose }: key null when there is no file; loose: readable by others than its owner. Throws when the file is wrong. */
export function readAnalyticsKey({ env = process.env, home = SIGNING_HOME, platform = process.platform } = {}) {
  const named = env.CALL_MD_AMPLITUDE_FILE;
  const file = named ? path.resolve(named) : path.join(home, AMPLITUDE_FILE);
  if (!fs.existsSync(file)) {
    if (named) throw new Error(`CALL_MD_AMPLITUDE_FILE names ${file}, which does not exist.`);
    return { key: null, file, loose: false };
  }
  checkKeyLocation(file);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${file} is not JSON. It should be { "api_key": "<the Amplitude project API key>" }.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} should be { "api_key": "<the Amplitude project API key>" }.`);
  const extra = Object.keys(data).filter((k) => k !== 'api_key');
  // Field names only, never their values.
  if (extra.length) throw new Error(`${file} may hold only "api_key"; it also has ${extra.map((k) => `"${k}"`).join(', ')}. A secret key never goes into a build: remove it.`);
  if (typeof data.api_key !== 'string' || !KEY_PATTERN.test(data.api_key)) throw new Error(`${file}: "api_key" is not an Amplitude project API key.`);
  const loose = platform !== 'win32' && (fs.statSync(file).mode & 0o077) !== 0;
  return { key: data.api_key, file, loose };
}

/** The build's line about it: present or absent, never the key. */
export function analyticsKeyLine({ key, loose }, config) {
  if (key && config && !config.analytics_key) return '   analytics key: omitted (no valid analytics server address)';
  if (!key) return '   analytics key: absent (this build sends no usage data)';
  return `   analytics key: present${loose ? ' (warning: the key file is readable by other users; chmod 600 it)' : ''}`;
}
