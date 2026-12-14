// The copy of this repository that goes public: every tracked file except docs/internal/, as
// files, without the history. This makes that copy in a temporary folder and checks it against the
// team's list of private names, in every file of any kind, and runs the copy's own guard test there
// to prove it passes without docs/internal. In the public copy itself there is no list to check
// against, so this skips.

import '../recorder/test/temp.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, HAS_INTERNAL, NO_INTERNAL, PUBLIC_SAFE, privateNames, publicFiles, exportPublicCopy, firstMatch } from './lib-public-copy.mjs';

const skip = !HAS_INTERNAL ? NO_INTERNAL : publicFiles() ? false : 'not a git checkout: the public copy is made from the tracked files';

test('the copy that goes public has no docs/internal, names nothing private in any file, and its own guard test passes there [REL-16]', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-public-'));
  try {
    const files = exportPublicCopy(dir);
    assert.ok(files.length > 150, 'the copy has the repository in it');
    assert.equal(fs.existsSync(path.join(dir, 'docs', 'internal')), false, 'docs/internal stays behind');
    for (const must of ['README.md', 'LICENSE', 'recorder/main.js', 'test/release.test.mjs', 'test/sim/bin/codesign']) assert.ok(files.includes(must), must);

    // Every file, whatever its kind: its name, and its text unless it is a picture, a font or an archive.
    const patterns = [...PUBLIC_SAFE, ...privateNames()];
    const found = [];
    for (const rel of files) {
      if (patterns.some((pattern) => pattern.test(rel))) found.push(`${rel} (its name)`);
      const bytes = fs.readFileSync(path.join(dir, rel));
      if (bytes.subarray(0, 8000).includes(0) || /\.(png|icns|woff2|tgz)$/.test(rel)) continue;
      const at = firstMatch(rel, bytes.toString('utf8'), patterns);
      if (at) found.push(at);
    }
    assert.deepEqual(found, [], 'these belong in docs/internal');

    // The copy's own guard test runs there, with the checks that need docs/internal skipped and said so.
    // The installed packages are not part of any copy: the checkout lends its own, as `npm ci` would bring them.
    const modules = path.join(ROOT, 'recorder', 'node_modules');
    if (fs.existsSync(modules)) fs.symlinkSync(fs.realpathSync(modules), path.join(dir, 'recorder', 'node_modules'), 'junction');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // a test runner started from a test would otherwise run nothing
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path.join('test', 'release.test.mjs')], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /^# fail 0$/m);
    assert.match(run.stdout, /^# skipped 1$/m);
    assert.ok(run.stdout.includes('# SKIP docs/internal is not in this copy'), 'the skipped check says why');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
