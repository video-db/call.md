import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkGuide, checkUiStates } from '../scripts/check-ui-states.mjs';

const sha = 'a'.repeat(40);
const link = pin => `[Release](https://github.com/video-db/call.md/tree/${pin})`;

test('the checker keeps its npm package outside the plugin root', () => {
  for (const file of ['package.json', 'package-lock.json']) {
    assert.equal(existsSync(new URL('../' + file, import.meta.url)), false, file);
    assert.ok(existsSync(new URL('../tools/ui-states/' + file, import.meta.url)), file);
  }
});

test('requires one full pin equal to the release head before reading source', () => {
  for (const pin of ['', link('abcd'), link(sha) + link(sha), link('b'.repeat(40))]) {
    assert.throws(() => checkGuide(pin, sha, () => assert.fail('unexpected read')), /full commit|expected release head/);
  }
});

test('counts every tree destination before validating the full release SHA', () => {
  const other = 'https://github.com/video-db/call.md/tree/' + 'b'.repeat(40);
  for (const extra of [
    '[Other](//github.com/video-db/call.md/tree/abc)', '[Other](/video-db/call.md/tree/main)',
    link('bbbbbbb'), `[Older](${other} 'release candidate')`, `[Other](<${other}> "title")`,
    `<${other}>`, `[Old][old]\n\n[old]: ${other}`, `<a href="${other}">Old</a>`,
  ]) {
    assert.throws(() => checkGuide(link(sha) + '\n“Open”\n' + extra, sha,
      () => assert.fail('ambiguous pin read source')), /one Call.md tree link/);
  }
  for (const suffix of ['/recorder', '?q=test', '#ref', 'a']) {
    assert.throws(() => checkGuide(link(sha + suffix) + ' “Open”', sha, () => 'Open'), /full commit/);
  }
});

test('Mermaid fences accept indentation and tildes, checking only quoted UI text inside nodes', () => {
  for (const fence of ['~~~', '  ```', '````']) {
    const guide = [link(sha), fence + 'mermaid', 'A["Click “Next”"]', fence, '"Save"'].join('\n');
    assert.match(checkGuide(guide, sha, () => ['Next', 'Save']), /2 interface strings/);
    assert.throws(() => checkGuide(guide, sha, () => ['Save']), /missing “Next”/);
  }
});

test('a Mermaid opener inside an example cannot hide later prose', () => {
  const guide = [link(sha), '“Open”', '~~~text', '```mermaid', '~~~', '"Removed label"'].join('\n');
  assert.throws(() => checkGuide(guide, sha, () => 'Open'), /:6 missing “Removed label”/);
});

test('unfinished Mermaid fences fail at the opening line, including a short closing marker', () => {
  for (const block of [['```mermaid'], ['~~~mermaid', 'A["Control “Open”"]'], ['````mermaid', 'A["Node"]', '```']]) {
    const guide = [link(sha), '“Open”', ...block].join('\n');
    assert.throws(() => checkGuide(guide, sha, () => 'Open'), /:3 unclosed Mermaid fence/);
  }
});

test('chart diagnostics retain source lines after references and inside containers', () => {
  const guide = ['[Release][pin]', '', '[pin]: https://github.com/video-db/call.md/tree/' + sha, '',
    '> ~~~mermaid', '> A["Control “Open”"]', '> ~~~', '', '- ```mermaid', '  A["Control “Next”"]',
    '  ```', '', '"Save"'].join('\r\n');
  assert.match(checkGuide(guide, sha, () => ['Open', 'Next', 'Save']), /3 interface strings/);
  assert.throws(() => checkGuide(guide, sha, () => 'Open'), /:10 missing “Next”\nui-states.md:13 missing “Save”/);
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
  mkdirSync(join(cwd, 'scripts'));
  write('scripts/build-standalone.mjs', 'throw new Error("the disk image has no Applications link");');
  write('scripts/release-preflight.mjs', 'const status = "Preflight only";');
  write('scripts/callmd.mjs', 'export const prompt = "CLI copy";');
  write('recorder/ui.js', [
    '// Old words',
    'const label = "Pinned label"; // past zero, the end was sent already',
    'const url = "https://host/path"; // label from a comment only',
    'const fragment = `Template ${label} /* still literal */`; /* "block only" */',
    'const HiddenIdentifier = /regexOnly/;',
  ].join('\n'));
  write('recorder/page.html', '<!-- HTML comment --><style>.cssOnly {}</style><button title="Button hint">A &amp; B</button>');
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
  const visible = ['https://host/path', '/* still literal */', 'Template', 'CLI copy', 'Button hint', 'A & B'];
  write('ui-states.md', link(pin) + visible.map(text => ' “' + text + '”').join(''));
  assert.match(checkUiStates({ cwd, file, fetch: false }), /6 interface strings/);
  for (const text of [
    'Old words', 'Test words', 'Local edit', 'past zero, the end was sent already',
    'the disk image has no Applications link', 'Preflight only', 'label from a comment only',
    'block only', 'HTML comment', 'HiddenIdentifier', 'regexOnly', 'cssOnly',
  ]) {
    write('ui-states.md', link(pin) + ' “' + text + '”');
    assert.throws(() => checkUiStates({ cwd, file, fetch: false }), /:1 missing/);
  }
  assert.throws(() => checkUiStates({ cwd, file: '' }), /CALL_MD_UI_STATES/);
});
