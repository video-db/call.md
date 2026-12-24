import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { decision, nextVersion, mergedPulls, releasePlan } from '../scripts/next-version.mjs';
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

const sources = (...names) => new Map([
  ['guide.md', { number: 1, type: 'feature' }],
  ...names.map((name, i) => [name, { number: i + 2, type: 'fix' }]),
]);
const assemble = (root, ...names) => assembleChangelog(root, { getSources: () => sources(...names) });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'version-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, data) => writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  mkdirSync(join(root, 'docs/release-notes'), { recursive: true });
  put('docs/guide.md', '[Ubuntu](' + downloads('2.0.10').Ubuntu + ')\nsudo apt install ./call.md-2.0.10-linux-x64.deb\nIntroduced in 2.0.10');
  put('docs/release-notes/Unreleased.json', { version: 'Unreleased', entries: [
    { fragment: 'guide.md', text: '- [See notes](docs/guide.md)', type: 'feature', number: 1 },
  ] });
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

test('a patch bump updates the real guide download and command without rewriting version history', t => {
  const { root, put } = fixture(t);
  for (const file of ['.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', 'recorder/package.json',
    'recorder/package-lock.json', 'README.md', 'docs/guide.md']) {
    cpSync(new URL('../' + file, import.meta.url), join(root, file));
  }
  const { plugin, guide, changelog } = readRelease(root);
  const { base, next } = decision(plugin.version, [{ number: 1, labels: ['fix'] }]);
  put('CHANGELOG.md', changelog.replace('## 2.0.10', '## ' + base));
  bump(root, { base, next, sources: sources() });
  assert.equal(readRelease(root).guide, guide.replace(downloads(base).Ubuntu, downloads(next).Ubuntu)
    .replace(`sudo apt install ./call.md-${base}-linux-x64.deb`, `sudo apt install ./call.md-${next}-linux-x64.deb`));
});

test('freeze updates all product versions and preflight accepts the result', t => {
  const { root } = fixture(t);
  assert.match(versionProblems(readRelease(root))[0], /CHANGELOG/);
  bump(root, { ...plan('feature'), sources: sources() });
  const files = readRelease(root);
  assert.equal(files.plugin.version, '2.1.0');
  assert.deepEqual(versionProblems(files), []);
  assert.equal(files.lock.packages.dependency.version, '2.0.10');
  assert.match(files.readme, /Introduced in 2.0.10/);
  assert.ok(files.guide.includes(downloads('2.1.0').Ubuntu));
  assert.match(files.guide, /sudo apt install \.\/call\.md-2\.1\.0-linux-x64\.deb/);
  assert.match(files.guide, /Introduced in 2.0.10/);
  assert.equal(existsSync(join(root, 'docs/release-notes/Unreleased.json')), false);
  const notes = releaseNotes(root);
  assert.match(notes, /blob\/v2.1.0\/docs\/guide.md/);
  assert.equal(notes.match(/artifacts\.videodb\.io/g).length, 4);
  assert.doesNotMatch(notes, /Earlier|## Improved|## Fixed/);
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

  const applied = assemble(root, 'a-first.md', 'b-second.md');
  assert.equal(applied.updated, true);
  assert.equal(existsSync(join(root, 'changelog.d/a-first.md')), false);
  assert.equal(existsSync(join(root, 'changelog.d/b-second.md')), false);
  assert.equal(existsSync(join(root, 'changelog.d/README.md')), true);
  const updated = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(updated, /## Unreleased\n\n- \[See notes\]\(docs\/guide\.md\)\n- First entry\.\n- Second entry\.\n\n## 2\.0\.10/);

  rmSync(join(root, 'docs/release-notes/Unreleased.json'));
  put('CHANGELOG.md', '# Changelog\n\n## 2.0.10\n\n- Earlier\n');
  put('changelog.d/fresh.md', '- Added above base.\n');
  assemble(root, 'fresh.md');
  assert.match(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), /^# Changelog\n\n## Unreleased\n\n- Added above base\.\n\n## 2\.0\.10/);

  for (const [content, expected] of [
    ['## Heading not allowed\n- Item\n', /Remove headings/],
    ['- First.\n- Second.\n', /one outcome/],
    ['- Fix something (#123)\n', /Remove PR references/],
    ['Missing bullet prefix.\n', /"- " bullet/],
    ['* Star bullet.\n', /"- " bullet/],
    ['- Valid first.\n* Star bullet on second line.\n', /single line/],
    ['- Valid first.\nBare prose second line.\n', /single line/],
    ['- Valid first.\n  Indented continuation.\n', /single line/],
    ['    - Indented bullet on first line.\n', /"- " bullet/],
    ['\t- Tab-indented bullet.\n', /"- " bullet/],
    ['\n  - Indented after blank line.\n', /single line/],
    ['   \n', /Empty changelog fragment/],
  ]) {
    put('changelog.d/bad.md', content);
    assert.throws(() => assembleChangelog(root, { check: true }), expected);
  }
  rmSync(join(root, 'changelog.d/bad.md'));

  put('changelog.d/crlf.md', '- Trailing spaces and CR.   \r\n');
  assert.equal(assembleChangelog(root, { check: true }).fragments[0].text, '- Trailing spaces and CR.');
  assemble(root, 'fresh.md', 'crlf.md');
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
  rmSync(join(root, 'docs/release-notes/Unreleased.json'));
  put('CHANGELOG.md', '# Changelog\n\n## 2.0.10\n\n- Earlier\n\n## Unreleased\n\n- Pending\n');
  put('changelog.d/dup-a.md', '- Fix crash on launch.\n');
  assert.throws(() => assembleChangelog(root), /Expected Unreleased before the first released version/);
  assert.equal(existsSync(join(root, 'changelog.d/dup-a.md')), true);
  assert.match(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), /^# Changelog\n\n## 2\.0\.10/);

  put('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- Earlier pending\n\n## 2.0.10\n\n- Earlier\n');
  put('docs/release-notes/Unreleased.json', { version: 'Unreleased', entries: [
    { fragment: 'earlier.md', text: '- Earlier pending', type: 'fix', number: 2 },
  ] });
  put('changelog.d/dup-b.md', '- Fix crash on launch.\n');
  assemble(root, 'earlier.md', 'dup-a.md', 'dup-b.md');
  assert.equal(existsSync(join(root, 'changelog.d/dup-a.md')), false);
  assert.equal(existsSync(join(root, 'changelog.d/dup-b.md')), false);
  const updated = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.equal(updated.match(/- Fix crash on launch\./g)?.length, 2);
});

test('failed fragment deletion after writing CHANGELOG.md names leftover files for manual deletion', t => {
  const { root, put } = fixture(t);
  const dir = join(root, 'changelog.d');
  mkdirSync(dir);
  rmSync(join(root, 'docs/release-notes/Unreleased.json'));
  put('CHANGELOG.md', '# Changelog\n\n## 2.0.10\n\n- Earlier\n');
  put('changelog.d/a-first.md', '- First entry.\n');
  put('changelog.d/b-second.md', '- Second entry.\n');

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(dir, 0o555);
    try {
      assert.throws(
        () => assemble(root, 'a-first.md', 'b-second.md'),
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
  rmSync(join(root, 'docs/release-notes/Unreleased.json'));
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
  bump(root, { ...plan('fix'), sources: sources('fix-reminder.md') });
  const files = readRelease(root);
  assert.equal(files.plugin.version, '2.0.11');
  assert.equal(files.fragments.length, 0);
  assert.equal(existsSync(join(root, 'changelog.d/fix-reminder.md')), false);
  assert.match(files.changelog, /^# Changelog\n\n## 2\.0\.11\n\n- Reminders stay open after transient errors\.\n\n## 2\.0\.10/);
  assert.deepEqual(versionProblems(files), []);
});

test('assemble-changelog --check requires one line and counts up to 15 words after a bold label', t => {
  const { root, put } = fixture(t);
  mkdirSync(join(root, 'changelog.d'));
  for (const file of ['scripts/assemble-changelog.mjs', 'scripts/next-version.mjs', 'scripts/lib/release-version.mjs', 'recorder/lib/paths.js']) {
    cpSync(new URL('../' + file, import.meta.url), join(root, file));
  }
  const check = text => {
    put('changelog.d/example.md', text);
    const result = spawnSync(process.execPath, ['scripts/assemble-changelog.mjs', '--check'], { cwd: root, encoding: 'utf8' });
    assert.equal(readFileSync(join(root, 'changelog.d/example.md'), 'utf8'), text);
    return result;
  };
  const fifteen = 'Your recording stays available after you close the window and reopen it from recent calls.';
  for (const prefix of ['', '**Ubuntu:** ', '**Mac and Windows**: ']) {
    const valid = check('- ' + prefix + fifteen + '\r\n');
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /Checked 1 changelog fragment/);
    const invalid = check('- ' + prefix + 'Now ' + fifteen + '\n');
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /example\.md.*16 words.*15/);
  }
  for (const text of ['- First.\n- Second.\n', '- Wrapped\n  continuation.\n', '- Extra line.\n\n', '- **Ubuntu:**\n']) {
    const invalid = check(text);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /example\.md/);
  }
});

const pullReferences = [
  'https://github.com/another-org/other.repo/pull/1',
  '[Details](/owner/repo/pull/42/files)',
  '[Details](https://github.com/owner/repo/pull/123?diff=split)',
  '#42',
];

test('rejects pull links from any repository before assembling a fragment', t => {
  const { root, put } = fixture(t);
  mkdirSync(join(root, 'changelog.d'));
  for (const link of pullReferences) {
    put('changelog.d/example.md', '- See ' + link + '\n');
    assert.throws(() => assembleChangelog(root, { check: true }), /Remove PR references.*example\.md/);
  }
  put('changelog.d/example.md', '- [Read the guide](/owner/repo/blob/main/guide.md)\n');
  assert.equal(assembleChangelog(root, { check: true }).fragments.length, 1);
});

test('matching pending metadata and changelog text cannot introduce a pull link', t => {
  const { root, put } = fixture(t);
  for (const link of pullReferences) {
    const text = '- See ' + link;
    put('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n' + text + '\n\n## 2.0.10\n\n- Earlier\n');
    put('docs/release-notes/Unreleased.json', { version: 'Unreleased', entries: [
      { fragment: 'guide.md', text, type: 'feature', number: 1 },
    ] });
    const before = readRelease(root);
    assert.throws(() => bump(root, { ...plan('feature'), sources: sources() }), /Remove PR references.*guide\.md/);
    assert.throws(() => assembleChangelog(root, { check: true }), /Remove PR references.*guide\.md/);
    assert.deepEqual(readRelease(root), before);
    assert.equal(existsSync(join(root, 'docs/release-notes/2.1.0.json')), false);
  }
});

test('bumps order fragment names by UTF-8 bytes in both English and Swedish locales', t => {
  const results = ['en_US.UTF-8', 'sv_SE.UTF-8'].map(locale => {
    const { root, put } = fixture(t);
    mkdirSync(join(root, 'changelog.d'));
    put('changelog.d/äudio.md', '- Audio.\n');
    put('changelog.d/zoom.md', '- Zoom.\n');
    const script = `
      import { bump } from '${new URL('../scripts/lib/release-version.mjs', import.meta.url).href}';
      const sources = new Map(${JSON.stringify([...sources('äudio.md', 'zoom.md')])});
      bump(process.cwd(), { base: '2.0.10', next: '2.1.0', sources });
    `;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root, env: { ...process.env, LANG: locale, LC_ALL: locale }, encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    return { changelog: readRelease(root).changelog, metadata: readFileSync(join(root, 'docs/release-notes/2.1.0.json'), 'utf8') };
  });
  assert.deepEqual(results[0], results[1]);
  assert.match(results[0].changelog, /- Zoom\.\n- Audio\./);
});

test('release plan attributes an addition to its nested PR, ignoring edits and unrelated merges', () => {
  const pulls = [
    [7, 'outer', 'chore'], [8, 'inner', 'fix'], [9, 'edit', 'improvement'], [10, 'elsewhere', 'feature'],
  ];
  const run = (cmd, args) => {
    if (cmd === 'gh') return pulls.map(([number, merge_commit_sha, ...labels]) =>
      JSON.stringify({ number, merge_commit_sha, labels: labels.map(name => ({ name })) })).join('\n');
    switch (args[0]) {
      case 'rev-parse': return 'false';
      case 'tag': return 'v2.0.10';
      case 'rev-list': return args.includes('--first-parent') ? 'edit\nouter' : 'edit\nouter\ninner';
      case 'diff':
        assert.ok(args.includes('--diff-filter=A'));
        assert.ok(!args.includes('elsewhere'));
        return args.includes('edit') ? '' : 'changelog.d/reminder.md\0';
      case 'merge-base': return args.at(-1).endsWith('^1') ? 'base' : 'inner';
      default: assert.fail(args.join(' '));
    }
  };
  assert.deepEqual(releasePlan(run).sources.get('reminder.md'), { number: 8, type: 'fix', sha: 'inner' });
  pulls[1].push('improvement');
  assert.throws(() => releasePlan(run), /#8 needs exactly one type label/);
  pulls[1].pop();
  pulls.push([11, 'inner', 'fix']);
  assert.throws(() => releasePlan(run), /Ambiguous PRs.*reminder.md/);
});

test('standalone assembly and bump preserve each PR, group outcomes and link the four versioned installers', t => {
  const { root, put } = fixture(t);
  mkdirSync(join(root, 'changelog.d'));
  put('changelog.d/first.md', '- The bar stays visible.\n');
  const mapping = new Map([
    ...sources(),
    ['first.md', { number: 22, type: 'fix' }],
    ['next.md', { number: 23, type: 'improvement' }],
    ['other.md', { number: 24, type: 'fix' }],
    ['internal.md', { number: 25, type: 'chore' }],
    ['docs.md', { number: 26, type: 'docs' }],
  ]);
  assembleChangelog(root, { getSources: () => mapping });
  put('changelog.d/next.md', '- Search works across settings.\n');
  put('changelog.d/other.md', '- The bar stays visible.\n');
  put('changelog.d/internal.md', '- Maintenance.\n');
  put('changelog.d/docs.md', '- Documentation.\n');
  bump(root, { ...plan('feature', 'improvement', 'fix'), sources: mapping });
  assert.doesNotMatch(readRelease(root).changelog, /#\d+|\/pull\//);
  const notes = releaseNotes(root);
  const pr = n => '([#' + n + '](https://github.com/video-db/call.md/pull/' + n + '))';
  assert.deepEqual(notes.split('\n\n'), [
    '## New\n- [See notes](https://github.com/video-db/call.md/blob/v2.1.0/docs/guide.md) ' + pr(1),
    '## Improved\n- Search works across settings. ' + pr(23),
    '## Fixed\n- The bar stays visible. ' + pr(22) + '\n- The bar stays visible. ' + pr(24),
    ['## Download', '| Platform | Installer |', '|---|---|',
      ...Object.entries(downloads('2.1.0')).map(([name, url]) => '| ' + name + ' | [' + url.split('/').at(-1) + '](' + url + ') |')].join('\n'),
  ]);
  for (const suffix of ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64.exe', 'linux-x64.deb']) {
    const filename = 'call.md-2.1.0-' + suffix;
    assert.ok(notes.includes('[' + filename + '](https://artifacts.videodb.io/call.md/v2.1.0/' + filename + ')'));
  }
  put('.claude-plugin/plugin.json', { version: '2.1.1' });
  assert.equal(releaseNotes(root, '2.1.0'), notes);
  assert.throws(() => releaseNotes(root), /Missing release notes metadata/);
  assert.throws(() => releaseNotes(root, '../guide'), /stable/);
  put('docs/release-notes/2.1.0.json', { version: '2.1.0', entries: [] });
  assert.throws(() => releaseNotes(root, '2.1.0'), /stale PR metadata/);
});

test('related pull requests share the original outcome and section in the release notes', t => {
  const { root, put } = fixture(t);
  bump(root, { ...plan('feature'), sources: sources() });
  const file = 'docs/release-notes/2.1.0.json';
  const notes = JSON.parse(readFileSync(join(root, file), 'utf8'));
  const original = releaseNotes(root);
  const link = n => '[#' + n + '](https://github.com/video-db/call.md/pull/' + n + ')';
  notes.entries[0].related = [2, 3];
  put(file, notes);
  assert.equal(releaseNotes(root), original.replace(link(1), [1, 2, 3].map(link).join(', ')));
  for (const invalid of [null, '2', [0], [1], [2, 2], ['3'], [1.5]]) {
    notes.entries[0].related = invalid;
    put(file, notes);
    assert.throws(() => releaseNotes(root), /Invalid related/);
  }
});

test('freeze rejects a relabelled or already assembled fragment before changing files', t => {
  const { root, put } = fixture(t);
  const mapping = sources();
  mapping.get('guide.md').type = 'fix';
  const before = readRelease(root);
  assert.throws(() => bump(root, { ...plan('fix'), sources: mapping }), /Stale PR or release type/);
  assert.deepEqual(readRelease(root), before);
  mkdirSync(join(root, 'changelog.d'));
  put('changelog.d/guide.md', '- A leftover.\n');
  assert.throws(() => assemble(root), /Already assembled/);
  assert.equal(readRelease(root).changelog, before.changelog);
});

test('unknown fragment origin or stale guide leaves the release files and fragments intact', t => {
  const { root, put } = fixture(t);
  mkdirSync(join(root, 'changelog.d'));
  put('changelog.d/missing.md', '- Controls stay visible.\n');
  const before = readRelease(root);
  assert.throws(() => assemble(root), /No merged PR added changelog.d\/missing.md/);
  assert.throws(() => bump(root, { ...plan('fix'), sources: sources() }), /No merged PR added changelog.d\/missing.md/);
  assert.deepEqual(readRelease(root), before);
  assert.equal(existsSync(join(root, 'docs/release-notes/2.0.11.json')), false);
  for (const guide of [before.guide.replace(downloads('2.0.10').Ubuntu, 'old'), before.guide.replace('./call.md-', './old-')]) {
    put('docs/guide.md', guide);
    assert.throws(() => bump(root, { ...plan('fix'), sources: sources('missing.md') }), /guide/);
    assert.deepEqual(readRelease(root), { ...before, guide });
  }
});
