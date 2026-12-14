// One name everywhere: what people read says "Call.md". "call-md" stays only where it is an
// identifier: the plugin id and marketplace (call-md@call-md), skill ids (`call-md:recap`),
// commands, folder names, the monitor's name, and it is always written as code (in backticks) or
// as part of a path or id. This checks the prose of the skills, the README and the docs, and the
// text in the CLI, the hook, the monitor, the installer, the macOS app's starter and the tools.
// Run with: node --test test/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HAS_INTERNAL } from './lib-public-copy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/**
 * Where "call-md" is used as a word in text: every place it is not part of a path or id
 * (call-md@call-md, call-md:live, call-md-live, cache/call-md/, call-md*). Backtick code is
 * removed before this is called.
 */
export function wordUses(text) {
  const found = [];
  const re = /call-md/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const before = text[m.index - 1] || '';
    const after = text[m.index + m[0].length] || '';
    if (/[@:/\\*\-]/.test(after) || /[/\\@.\-]/.test(before)) continue;
    if (text.startsWith('.app', m.index + m[0].length)) continue; // the folder name of the 0.4.x app
    found.push(text.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\s+/g, ' '));
  }
  return found;
}

/** Markdown prose: fenced code blocks and inline code removed. */
function prose(markdown) {
  return markdown.replace(/^```[\s\S]*?^```/gm, '').replace(/`[^`\n]*`/g, '');
}

/**
 * The string literals of a JavaScript file, comments skipped: '...', "..." and the text parts of
 * `...`, whose ${...} parts are read as code (so strings inside them are literals of their own).
 * Regular expression literals are skipped.
 */
export function stringLiterals(src) {
  const out = [];
  let i = 0;
  let prev = ''; // the last significant character of code, to tell a regex from a division
  const braces = []; // for each open {: true when it is the ${ of a template literal
  const regexCanStart = () => prev === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || /\b(return|typeof|case|in|of|delete|void|throw|new)$/.test(src.slice(Math.max(0, i - 8), i).trimEnd());
  /** Reads template text from i (just after ` or }) to the closing ` or the next ${. */
  const templatePart = () => {
    let text = '';
    while (i < src.length) {
      if (src[i] === '\\') {
        text += src[i + 1] === '`' ? '`' : src.slice(i, i + 2);
        i += 2;
      } else if (src[i] === '`') {
        i += 1;
        break;
      } else if (src[i] === '$' && src[i + 1] === '{') {
        braces.push(true);
        i += 2;
        break;
      } else {
        text += src[i];
        i += 1;
      }
    }
    out.push(text);
    prev = '`';
  };
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '{') {
      braces.push(false);
      prev = c;
      i += 1;
      continue;
    }
    if (c === '}') {
      i += 1;
      if (braces.pop()) templatePart();
      else prev = c;
      continue;
    }
    if (c === '`') {
      i += 1;
      templatePart();
      continue;
    }
    if (c === '/' && n === '/') {
      i = src.indexOf('\n', i);
      if (i < 0) break;
      continue;
    }
    if (c === '/' && n === '*') {
      i = src.indexOf('*/', i + 2);
      if (i < 0) break;
      i += 2;
      continue;
    }
    if (c === '/' && regexCanStart()) {
      let inClass = false;
      i += 1;
      while (i < src.length) {
        const r = src[i];
        if (r === '\\') i += 2;
        else if (r === '[') (inClass = true), (i += 1);
        else if (r === ']') (inClass = false), (i += 1);
        else if (r === '/' && !inClass) break;
        else if (r === '\n') break;
        else i += 1;
      }
      i += 1;
      prev = '/';
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      let text = '';
      while (j < src.length && src[j] !== c && src[j] !== '\n') {
        if (src[j] === '\\') {
          text += src[j + 1] === '`' ? '`' : src.slice(j, j + 2);
          j += 2;
          continue;
        }
        text += src[j];
        j += 1;
      }
      out.push(text);
      i = j + 1;
      prev = c;
      continue;
    }
    if (!/\s/.test(c)) prev = c;
    i += 1;
  }
  return out;
}

const withoutCode = (s) => s.replace(/`[^`\n]*`/g, '');

test('the checks themselves: a word is caught, an identifier is not', () => {
  assert.equal(wordUses('Ask Claude to run the call-md doctor.').length, 1);
  assert.equal(wordUses('Allow call-md in Screen & System Audio Recording').length, 1);
  assert.deepEqual(wordUses('/plugin install call-md@call-md, the call-md:recap skill, the call-md-live monitor, ~/.claude/plugins/data/call-md* and cache/call-md/'), []);
  assert.deepEqual(stringLiterals("const a = 'x'; // 'call-md doctor'\nconst b = /ab'c/; const c = `t ${f({ k: 'u' })} \\` v`; /* \"no\" */"), ['x', 't ', 'u', ' ` v']);
});

test('skills say Call.md to the user, never call-md as a word', () => {
  for (const name of fs.readdirSync(path.join(ROOT, 'skills'))) {
    const file = path.join('skills', name, 'SKILL.md');
    if (!fs.existsSync(path.join(ROOT, file))) continue;
    // name: and allowed-tools: are identifiers; the description and the body are what Claude says and does.
    const text = read(file).replace(/^(name|allowed-tools):.*$/gm, '');
    assert.deepEqual(wordUses(prose(text)), [], file);
  }
});

test('the README and the docs say Call.md, never call-md as a word', () => {
  // The team's sign-in notes are read where they are: docs/internal is not part of the public copy.
  const docs = ['README.md', 'docs/guide.md', 'docs/scenarios.md', ...(HAS_INTERNAL ? ['docs/internal/sign-in.md'] : []), 'docs/qa/README.md', 'docs/qa/mac-checklist.md'];
  // A link's ?ref=call-md is VideoDB's referral id, not prose.
  for (const file of docs) assert.deepEqual(wordUses(prose(read(file).replace(/\?ref=call-md/g, ''))), [], file);
});

test('what the CLI, the session hook, the monitor, the installer, the app starter and the tools print says Call.md', () => {
  const files = ['scripts/callmd.mjs', 'scripts/session-start.mjs', 'scripts/monitor.mjs', 'scripts/install-runtime.mjs', 'scripts/lib/common.mjs', 'recorder/boot/boot.js', 'scripts/mcp-server.mjs', 'recorder/boot/standalone.js', 'scripts/build-standalone.mjs'];
  for (const file of files) {
    const literals = stringLiterals(read(file));
    assert.ok(literals.length > 10, `${file}: ${literals.length} strings found`);
    // The plugin's own name as a value ('call-md') is an identifier: plugin.json's name, a package name.
    const words = literals.filter((s) => s !== 'call-md').flatMap((s) => wordUses(withoutCode(s)));
    assert.deepEqual(words, [], file);
  }
  for (const file of ['hooks/hooks.json', 'monitors/monitors.json']) {
    const data = JSON.parse(read(file));
    const descriptions = (Array.isArray(data) ? data : [data]).map((x) => x.description || '');
    for (const d of descriptions) {
      assert.match(d, /Call\.md/, file);
      assert.deepEqual(wordUses(d), [], file);
    }
  }
});

test('the macOS app is named Call.md, with 1.1.0\'s bundle identifier, and opened by its full path', () => {
  const common = read('scripts/lib/common.mjs');
  assert.match(common, /export const MAC_APP_NAME = 'Call\.md';/);
  assert.match(common, /export const MAC_BUNDLE_ID = 'com\.videodb\.call-md';/, 'Call.md 1.1.0\'s, so 2.0 arrives on 1.1.0 Macs as their update');
  assert.match(common, /'open', \['-g', '-n', '-a', app, '--args'/, 'open -a with the app path from appPaths, never a bare name');
  assert.doesNotMatch(common, /'-b', /, 'not by bundle identifier either: an old copy with the same identifier could be picked');
});
