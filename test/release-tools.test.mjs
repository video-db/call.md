import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, changelogTop, versionProblems, releaseConfigProblems } from '../scripts/release-preflight.mjs';
import { decideWorktree, decideBranch } from '../scripts/release-cleanup.mjs';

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

test('a release is on production with Sign in with VideoDB and capture pinned for Windows and Linux [RT-03]', () => {
  const good = { servers: null, sign_in: 'browser', oauth_client_ids: { production: 'x' }, capture: { checksums: { 'win32-x64': 'a', 'linux-x64': 'b' } } };
  assert.deepEqual(releaseConfigProblems(good), []);
  assert.equal(releaseConfigProblems({ ...good, servers: 'dev' }).length, 1);
  assert.equal(releaseConfigProblems({ ...good, capture: { checksums: { 'win32-x64': 'a' } } }).length, 1);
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
