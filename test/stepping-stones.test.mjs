// Stepping stones (scripts/lib/stepping-stones.mjs): what each feed names, per platform.
import test from 'node:test';
import assert from 'node:assert/strict';
import { STEPPING_STONES, stepsFor } from '../scripts/lib/stepping-stones.mjs';

const f = (name) => ({ url: `https://artifacts.videodb.io/call.md/v2.0.8/${name}`, sha256: 'a'.repeat(64), size: 10 });

test('each platform\'s feed names only its own files of each stepping stone', () => {
  const stones = [
    { below: '2.0.8', version: '2.0.8', files: { darwin: { arm64: f('m.zip'), x64: f('i.zip') }, win32: { x64: f('w.zip') } } },
    { below: '2.1.0', version: '2.1.0', files: { darwin: { arm64: f('m2.zip') } } },
  ];
  assert.deepEqual(stepsFor('darwin', stones).map((s) => [s.version, Object.keys(s.files)]), [['2.0.8', ['arm64', 'x64']], ['2.1.0', ['arm64']]]);
  assert.deepEqual(stepsFor('win32', stones), [{ below: '2.0.8', version: '2.0.8', files: { x64: f('w.zip') } }]);
  assert.deepEqual(stepsFor('linux', stones), []);
});

test('the list is valid: versions, files with a link, a SHA-256 and a size', () => {
  for (const s of STEPPING_STONES) {
    assert.match(s.version, /^\d+\.\d+\.\d+$/);
    assert.match(s.below, /^\d+\.\d+\.\d+$/);
    for (const files of Object.values(s.files)) for (const x of Object.values(files)) {
      assert.match(x.url, /^https:\/\/artifacts\.videodb\.io\//);
      assert.match(x.sha256, /^[a-f0-9]{64}$/);
      assert.ok(Number.isInteger(x.size) && x.size > 0);
    }
  }
});
