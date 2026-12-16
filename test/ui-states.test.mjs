import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkGuide, checkUiStates } from '../scripts/check-ui-states.mjs';

const sha = 'a'.repeat(40);
const link = pin => `[Release](https://github.com/video-db/call.md/tree/${pin})`;

test('requires one full pin equal to the release head before reading source', () => {
  for (const pin of ['', link('abcd'), link(sha) + link(sha), link('b'.repeat(40))]) {
    assert.throws(() => checkGuide(pin, sha, () => assert.fail('unexpected read')), /full commit|expected release head/);
  }
});

test('checks straight and curly UI quotes, including chart copy, and reports every missing line', () => {
  const guide = [link(sha), '“Open” and "Save"', '```mermaid', 'A["Choose “Next”"]', '```'].join('\n');
  assert.match(checkGuide(guide, sha, () => 'Open Save Next'), /3 interface strings/);
  assert.throws(() => checkGuide(guide, sha, () => 'Open'), /:2 missing “Save”\nui-states.md:4 missing “Next”/);
  assert.throws(() => checkGuide(link(sha), sha, () => ''), /No quoted/);
  assert.throws(() => checkGuide(link(sha) + ' “Open', sha, () => ''), /unmatched/);
});

test('fetches the version branch and searches its committed runtime, excluding tests, comments and local edits', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ui-states-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (name, text) => writeFileSync(join(cwd, name), text);
  git('init', '-q', '-b', 'release/1.2.3');
  git('remote', 'add', 'origin', cwd);
  mkdirSync(join(cwd, '.claude-plugin'));
  mkdirSync(join(cwd, 'recorder/test'), { recursive: true });
  write('.claude-plugin/plugin.json', '{"version":"1.2.3"}');
  write('recorder/ui.js', '// Old words\nconst label = "Pinned label"');
  write('recorder/test/fixture.js', 'const label = "Test words"');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture');
  const pin = git('rev-parse', 'HEAD');
  const file = join(cwd, 'ui-states.md');
  write('recorder/ui.js', 'const label = "Local edit"');
  write('ui-states.md', link(pin) + ' “Pinned label”');
  assert.throws(() => checkUiStates({ cwd, file, fetch: false }), /rev-parse/);
  assert.match(checkUiStates({ cwd, file }), /1 interface string/);
  write('ui-states.md', link('b'.repeat(40)) + ' “Pinned label”');
  assert.throws(() => checkUiStates({ cwd, file, fetch: false }), /expected release head/);
  for (const text of ['Old words', 'Test words', 'Local edit']) {
    write('ui-states.md', link(pin) + ' “' + text + '”');
    assert.throws(() => checkUiStates({ cwd, file, fetch: false }), /:1 missing/);
  }
  assert.throws(() => checkUiStates({ cwd, file: '' }), /CALL_MD_UI_STATES/);
});
