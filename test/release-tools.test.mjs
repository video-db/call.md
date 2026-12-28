import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkReleaseSource, compareVersions, changelogTop, versionProblems, releaseConfigProblems } from '../scripts/release-preflight.mjs';
import { decideWorktree, decideBranch } from '../scripts/release-cleanup.mjs';
import { putAddons } from './sim/disk-addons.mjs';

const RELEASE = JSON.parse(readFileSync(new URL('../recorder/lib/release.json', import.meta.url), 'utf8'));

const plugin = { version: '2.0.4' };
const marketplace = { plugins: [{ version: '2.0.4' }] };

test('versions compare by number, not text [RT-01]', () => {
  assert.equal(compareVersions('2.0.10', '2.0.9'), 1);
  assert.equal(compareVersions('2.0.3', '2.0.3'), 0);
  assert.equal(compareVersions('2.0.3', '2.1.0'), -1);
});

test('a release needs the same version in plugin.json, marketplace.json and the CHANGELOG\'s first section [RT-02]', () => {
  assert.equal(changelogTop('# Changelog\n\n## 2.0.4\n\n- x\n## 2.0.3\n'), '2.0.4');
  assert.deepEqual(versionProblems({ plugin, marketplace, changelog: '## 2.0.4\n' }), []);
  assert.equal(versionProblems({ plugin, marketplace: { plugins: [{ version: '2.0.3' }] }, changelog: '## 2.0.4\n' }).length, 1);
  assert.equal(versionProblems({ plugin, marketplace, changelog: '## Unreleased (2.0.4)\n' }).length, 1);
});

test('a release is on production with Sign in with VideoDB and capture pinned for Windows and Linux [RT-03]', (t) => {
  const diskSource = mkdtempSync(join(tmpdir(), 'callmd-disk-'));
  t.after(() => rmSync(diskSource, { recursive: true, force: true }));
  const good = { servers: null, sign_in: 'browser', oauth_client_ids: { production: 'x' }, capture: { checksums: { 'win32-x64': 'a', 'linux-x64': 'b' } }, disk: putAddons(diskSource, RELEASE).disk };
  assert.deepEqual(releaseConfigProblems(good), []);
  assert.equal(releaseConfigProblems({ ...good, servers: 'dev' }).length, 1);
  assert.equal(releaseConfigProblems({ ...good, capture: { checksums: { 'win32-x64': 'a' } } }).length, 1);
  assert.deepEqual(releaseConfigProblems({ ...good, disk: undefined }), ['release.json has no usable "disk" entry']);
  const open = structuredClone(good.disk);
  open.targets['win32-x64'].sha256 = null;
  assert.deepEqual(releaseConfigProblems({ ...good, disk: open }), ['release.json pins no disk addon for win32-x64']);
});

const tree = { isSelf: false, isMain: false, underConductor: false, dirty: false, inUse: false, extraIgnored: [], unpublished: [], releases: [], notInMain: 0, pushed: true, openPr: false, branch: 'next-feature', behind: 0 };

test('clean-up removes a worktree only when nothing is lost [RT-04]', () => {
  assert.equal(decideWorktree(tree).action, 'remove');
  assert.equal(decideWorktree({ ...tree, dirty: true }).action, 'keep');
  assert.equal(decideWorktree({ ...tree, inUse: true }).action, 'keep');
  assert.equal(decideWorktree({ ...tree, notInMain: 1, pushed: false }).reason, '1 commit(s) not in main, NOT pushed');
  assert.equal(decideWorktree({ ...tree, openPr: true }).action, 'keep');
  assert.equal(decideWorktree({ ...tree, underConductor: true }).action, 'keep');
  assert.equal(decideWorktree({ ...tree, extraIgnored: ['recorder/.dev-data/'] }).action, 'keep');
  assert.equal(decideWorktree({ ...tree, branch: null, unpublished: ['release/v2.0.4'] }).action, 'keep');
  assert.equal(decideWorktree({ ...tree, branch: null, releases: ['2.0.3'] }).action, 'remove');
});

test('clean-up fast-forwards the main checkout and keeps the default branch [RT-05]', () => {
  assert.equal(decideWorktree({ ...tree, isMain: true, branch: 'main', behind: 9 }).action, 'update');
  assert.equal(decideWorktree({ ...tree, isMain: true, branch: 'main', behind: 0 }).action, 'keep');
  assert.equal(decideBranch({ name: 'main', notInMain: 0 }).action, 'keep');
  assert.equal(decideBranch({ name: 'release-build', notInMain: 0, openPr: false }).action, 'remove');
  assert.equal(decideBranch({ name: 'x', notInMain: 2, pushed: true }).action, 'keep');
});

test('preflight requires the exact version branch tip, including on a detached checkout', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-source-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'fixture');
  git('init', '-q', '-b', 'release/1.2.3');
  git('remote', 'add', 'origin', cwd);
  commit();
  const old = git('rev-parse', 'HEAD');
  assert.equal(checkReleaseSource('1.2.3', { cwd }), 'at origin/release/1.2.3 ' + old);
  commit();
  const tip = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach', old);
  git('update-ref', 'refs/remotes/origin/main', old);
  assert.throws(() => checkReleaseSource('1.2.3', { cwd }), /must match origin\/release\/1\.2\.3/);
  git('checkout', '-q', '--detach', tip);
  assert.equal(checkReleaseSource('1.2.3', { cwd }), 'at origin/release/1.2.3 ' + tip);
  assert.throws(() => checkReleaseSource('1.2.4', { cwd }), /fetch/);
});

test('release preflight rejects trial and offline arguments before running checks', () => {
  for (const flag of ['--trial', '--no-fetch']) {
    assert.throws(() => execFileSync(process.execPath, ['scripts/release-preflight.mjs', flag],
      { cwd: new URL('../', import.meta.url), stdio: 'pipe' }), /Usage: node scripts\/release-preflight/);
  }
});
