import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decision, nextVersion, mergedPulls } from '../scripts/next-version.mjs';
import { bump, downloads, readRelease, releaseNotes } from '../scripts/lib/release-version.mjs';
import { versionProblems } from '../scripts/release-preflight.mjs';

const plan = (...labels) => decision('2.0.10', labels.map((type, number) => ({ number, labels: [type] })));

test('one feature per release, highest impact wins and maintenance alone does not ship', () => {
  assert.equal(plan().next, null);
  assert.equal(plan('docs', 'chore').next, null);
  assert.equal(plan('fix', 'fix').next, '2.0.11');
  assert.equal(plan('feature', 'fix', 'docs').next, '2.1.0');
  assert.equal(plan('fix', 'breaking', 'feature').next, '3.0.0');
  assert.throws(() => plan('feature', 'feature'), /Split/);
  assert.throws(() => decision('02.0.10', []), /stable/);
  for (const labels of [[], ['invalid'], ['fix', 'docs'], ['fix', 'improvement']]) {
    assert.throws(() => decision('2.0.10', [{ number: 42, labels }]), /#42/);
  }
});

test('improvements share the patch bump and leave room for one feature', () => {
  assert.equal(plan('improvement').next, '2.0.11');
  assert.equal(plan('improvement', 'fix', 'improvement').next, '2.0.11');
  assert.equal(plan('improvement', 'feature', 'fix', 'improvement').next, '2.1.0');
  assert.equal(plan('improvement', 'breaking').next, '3.0.0');
  assert.throws(() => plan('feature', 'improvement', 'feature'), /Split/);
});

test('use the tagged history, including nested PRs and excluding unrelated merges', () => {
  const pulls = ['nested', 'release', 'elsewhere'].map((sha, i) => ({
    number: i + 1, merge_commit_sha: sha,
    labels: [{ name: ['feature', 'chore', 'breaking'][i] }, { name: 'other' }]
  }));
  const run = (cmd, args) => {
    if (cmd === 'gh') {
      assert.ok(args.includes('--paginate'));
      return pulls.map(p => JSON.stringify(p)).join('\n');
    }
    if (args[0] === 'tag') return 'v3.0.0-beta\nv2.0.10\nv2.0.9';
    if (args[0] === 'rev-parse') return 'false';
    assert.equal(args.at(-1), 'v2.0.10..HEAD');
    return args.includes('--first-parent') ? 'release' : 'release\nnested';
  };
  assert.equal(nextVersion(undefined, run).next, '2.1.0');
  assert.equal(nextVersion('improvement', run).next, '2.1.0');
  assert.equal(nextVersion('breaking', run).next, '3.0.0');
  assert.throws(() => nextVersion('feature', run), /Split/);
  assert.throws(() => nextVersion(undefined, () => ''), /No reachable/);
  assert.throws(() => nextVersion(undefined, () => 'true'), /full history/);
  assert.throws(() => mergedPulls(new Set(['raw']), ['raw'], pulls), /No merged PR/);
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'version-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, data) => writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  mkdirSync(join(root, 'recorder'));
  mkdirSync(join(root, '.claude-plugin'));
  const version = '2.0.10';
  put('.claude-plugin/plugin.json', { version });
  put('.claude-plugin/marketplace.json', { plugins: [{ version }] });
  put('recorder/package.json', { version });
  put('recorder/package-lock.json', { version, packages: { '': { version }, dependency: { version } } });
  put('README.md', Object.values(downloads(version)).map(link => '[Get](' + link + ')').join('\n') +
    '\nsudo apt install ./call.md-2.0.10-linux-x64.deb\nIntroduced in 2.0.10');
  put('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- [See notes](docs/guide.md)\n\n## 2.0.10\n\n- Earlier\n');
  return { root, put };
}

test('freeze updates all product versions and preflight accepts the result', t => {
  const { root } = fixture(t);
  assert.match(versionProblems(readRelease(root))[0], /CHANGELOG/);
  bump(root, plan('feature'));
  const files = readRelease(root);
  assert.equal(files.plugin.version, '2.1.0');
  assert.deepEqual(versionProblems(files), []);
  assert.equal(files.lock.packages.dependency.version, '2.0.10');
  assert.match(files.readme, /Introduced in 2.0.10/);
  const notes = releaseNotes(files.changelog, '2.1.0');
  assert.match(notes, /blob\/v2.1.0\/docs\/guide.md/);
  assert.equal(notes.match(/artifacts\.videodb\.io/g).length, 4);
  assert.doesNotMatch(notes, /Earlier/);
  assert.match(files.changelog, /## 2\.0\.10/);
  assert.throws(() => bump(root, plan('feature')), /Unreleased/);
  files.lock.packages[''].version = '2.0.9';
  files.recorder.version = '2.0.9';
  files.readme = '';
  assert.equal(versionProblems(files).length, 7);
});

test('invalid versions, empty notes and stale downloads fail before any writes', t => {
  const { root, put } = fixture(t);
  const before = readFileSync(join(root, '.claude-plugin/plugin.json'), 'utf8');
  assert.throws(() => bump(root, plan('chore')), /No product/);
  const log = readRelease(root).changelog;
  put('CHANGELOG.md', '## Unreleased\n\n## 2.0.10\n- Old');
  assert.throws(() => bump(root, plan('fix')), /Unreleased/);
  put('CHANGELOG.md', log);
  put('README.md', 'missing');
  assert.throws(() => bump(root, plan('fix')), /README/);
  assert.equal(readFileSync(join(root, '.claude-plugin/plugin.json'), 'utf8'), before);
});
