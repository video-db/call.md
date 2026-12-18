import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { decision, nextVersion, mergedPulls } from '../scripts/next-version.mjs';
import { assembleChangelog, bump, downloads, readRelease, releaseNotes } from '../scripts/lib/release-version.mjs';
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

test('assembleChangelog validates fragments, ignores README.md, and handles Unreleased present or absent', t => {
  const { root, put } = fixture(t);
  mkdirSync(join(root, 'changelog.d'));
  put('changelog.d/README.md', '# Ignore me\n');
  put('changelog.d/a-first.md', '- First entry.\n');
  put('changelog.d/b-second.md', '- Second entry.\n');

  const checkResult = assembleChangelog(root, { check: true });
  assert.equal(checkResult.updated, false);
  assert.equal(checkResult.fragments.length, 2);
  assert.equal(existsSync(join(root, 'changelog.d/a-first.md')), true);
  assert.doesNotMatch(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), /First entry/);

  const applied = assembleChangelog(root);
  assert.equal(applied.updated, true);
  assert.equal(existsSync(join(root, 'changelog.d/a-first.md')), false);
  assert.equal(existsSync(join(root, 'changelog.d/b-second.md')), false);
  assert.equal(existsSync(join(root, 'changelog.d/README.md')), true);
  const updated = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(updated, /## Unreleased\n\n- \[See notes\]\(docs\/guide\.md\)\n- First entry\.\n- Second entry\.\n\n## 2\.0\.10/);

  put('CHANGELOG.md', '# Changelog\n\n## 2.0.10\n\n- Earlier\n');
  put('changelog.d/fresh.md', '- Added above base.\n');
  assembleChangelog(root);
  assert.match(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), /^# Changelog\n\n## Unreleased\n\n- Added above base\.\n\n## 2\.0\.10/);

  for (const [content, expected] of [
    ['## Heading not allowed\n- Item\n', /Remove headings/],
    ['Missing bullet prefix.\n', /"- " bullet/],
    ['* Star bullet.\n', /"- " bullet/],
    ['- Valid first.\n* Star bullet on second line.\n', /"- " bullet/],
    ['- Valid first.\nBare prose second line.\n', /"- " bullet/],
    ['- Valid first.\n  Indented continuation.\n', /"- " bullet/],
    ['    - Indented bullet on first line.\n', /"- " bullet/],
    ['\t- Tab-indented bullet.\n', /"- " bullet/],
    ['\n  - Indented after blank line.\n', /"- " bullet/],
    ['   \n', /Empty changelog fragment/],
  ]) {
    put('changelog.d/bad.md', content);
    assert.throws(() => assembleChangelog(root, { check: true }), expected);
  }
  rmSync(join(root, 'changelog.d/bad.md'));

  put('changelog.d/crlf.md', '- Trailing spaces and CR.   \r\n');
  assert.equal(assembleChangelog(root, { check: true }).fragments[0].text, '- Trailing spaces and CR.');
  assembleChangelog(root);
  assert.match(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), /- Added above base\.\n- Trailing spaces and CR\.\n/);

  for (const badFile of ['changelog.d/notes.txt', 'changelog.d/.gitkeep']) {
    put(badFile, '- Something\n');
    assert.throws(() => assembleChangelog(root, { check: true }), /Unexpected file in changelog\.d/);
    rmSync(join(root, badFile));
  }

  mkdirSync(join(root, 'changelog.d/nested'));
  assert.throws(() => assembleChangelog(root, { check: true }), /Unexpected non-file entry/);
  rmSync(join(root, 'changelog.d/nested'), { recursive: true, force: true });
});

test('rejects a symlinked changelog.d directory without deleting target files', t => {
  const { root, put } = fixture(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  put('outside/keep.md', '- Outside entry.\n');
  put('README.md', Object.values(downloads('2.0.10')).map(link => '[Get](' + link + ')').join('\n') +
    '\nsudo apt install ./call.md-2.0.10-linux-x64.deb');

  symlinkSync(outside, join(root, 'changelog.d'), 'dir');
  assert.throws(() => assembleChangelog(root, { check: true }), /symlinked changelog\.d/);
  assert.throws(() => assembleChangelog(root), /symlinked changelog\.d/);
  assert.throws(() => bump(root, plan('fix')), /symlinked changelog\.d/);
  assert.equal(existsSync(join(outside, 'keep.md')), true);

  rmSync(join(root, 'changelog.d'));
  symlinkSync(join(root, 'missing-target'), join(root, 'changelog.d'), 'dir');
  assert.throws(() => assembleChangelog(root, { check: true }), /symlinked changelog\.d/);
});

test('mergeFragments preserves repeated bullets from separate fragments and checks section order first', t => {
  const { root, put } = fixture(t);
  mkdirSync(join(root, 'changelog.d'));
  put('CHANGELOG.md', '# Changelog\n\n## 2.0.10\n\n- Earlier\n\n## Unreleased\n\n- Pending\n');
  put('changelog.d/dup-a.md', '- Fix crash on launch.\n');
  assert.throws(() => assembleChangelog(root), /Expected Unreleased before the first released version/);
  assert.equal(existsSync(join(root, 'changelog.d/dup-a.md')), true);
  assert.match(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), /^# Changelog\n\n## 2\.0\.10/);

  put('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- Earlier pending\n\n## 2.0.10\n\n- Earlier\n');
  put('changelog.d/dup-b.md', '- Fix crash on launch.\n');
  assembleChangelog(root);
  assert.equal(existsSync(join(root, 'changelog.d/dup-a.md')), false);
  assert.equal(existsSync(join(root, 'changelog.d/dup-b.md')), false);
  const updated = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.equal(updated.match(/- Fix crash on launch\./g)?.length, 2);
});

test('failed fragment deletion after writing CHANGELOG.md names leftover files for manual deletion', t => {
  const { root, put } = fixture(t);
  const dir = join(root, 'changelog.d');
  mkdirSync(dir);
  put('CHANGELOG.md', '# Changelog\n\n## 2.0.10\n\n- Earlier\n');
  put('changelog.d/a-first.md', '- First entry.\n');
  put('changelog.d/b-second.md', '- Second entry.\n');

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(dir, 0o555);
    try {
      assert.throws(
        () => assembleChangelog(root),
        (err) => {
          assert.match(err.message, /changelog\.d\/a-first\.md/);
          assert.match(err.message, /changelog\.d\/b-second\.md/);
          assert.match(err.message, /already in CHANGELOG\.md/);
          assert.match(err.message, /must be deleted by hand/);
          return true;
        }
      );
      assert.match(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), /- First entry\.\n- Second entry\./);
      assert.equal(existsSync(join(dir, 'a-first.md')), true);
      assert.equal(existsSync(join(dir, 'b-second.md')), true);
    } finally {
      chmodSync(dir, 0o755);
    }
  }
});

test('bump consumes changelog.d fragments atomically and versionProblems flags unmerged ones', t => {
  const { root, put } = fixture(t);
  mkdirSync(join(root, 'changelog.d'));
  put('CHANGELOG.md', '# Changelog\n\n## 2.0.10\n\n- Earlier\n');
  put('changelog.d/fix-reminder.md', '- Reminders stay open after transient errors.\n');
  assert.ok(versionProblems(readRelease(root)).some(p => p.includes('Unmerged changelog fragments') && p.includes('fix-reminder.md')));

  put('README.md', 'missing');
  const beforePlugin = readFileSync(join(root, '.claude-plugin/plugin.json'), 'utf8');
  assert.throws(() => bump(root, plan('fix')), /README/);
  assert.equal(existsSync(join(root, 'changelog.d/fix-reminder.md')), true);
  assert.equal(readFileSync(join(root, '.claude-plugin/plugin.json'), 'utf8'), beforePlugin);

  const goodReadme = Object.values(downloads('2.0.10')).map(link => '[Get](' + link + ')').join('\n') +
    '\nsudo apt install ./call.md-2.0.10-linux-x64.deb';
  put('README.md', goodReadme);
  bump(root, plan('fix'));
  const files = readRelease(root);
  assert.equal(files.plugin.version, '2.0.11');
  assert.equal(files.fragments.length, 0);
  assert.equal(existsSync(join(root, 'changelog.d/fix-reminder.md')), false);
  assert.match(files.changelog, /^# Changelog\n\n## 2\.0\.11\n\n- Reminders stay open after transient errors\.\n\n## 2\.0\.10/);
  assert.deepEqual(versionProblems(files), []);

  const out = execFileSync(process.execPath, ['scripts/assemble-changelog.mjs', '--check'], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
  });
  assert.match(out, /No pending changelog fragments|Checked/);
});
