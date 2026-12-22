'use strict';

// One name everywhere: everything a user reads says "Call.md". "call-md" stays only where it is an
// identifier (the plugin id, skill ids, the app's internal name, file names, what VideoDB is told).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

/**
 * The string literals of a JavaScript file (template literal text with its
 * ${…} parts read as code), comments and regular expressions left out.
 */
function stringsIn(source) {
  const out = [];
  const REGEX_AFTER = /^(?:[(,=:[!&|?{};+\-*%<>~^]|return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await|)$/;
  /** Reads code from i; with inTemplate, stops at the } that closes a ${…}. Returns where it stopped. */
  function code(i, inTemplate) {
    let depth = 0;
    let prev = '';
    while (i < source.length) {
      const c = source[i];
      const d = source[i + 1];
      if (c === '/' && d === '/') {
        while (i < source.length && source[i] !== '\n') i += 1;
      } else if (c === '/' && d === '*') {
        const end = source.indexOf('*/', i + 2);
        i = end < 0 ? source.length : end + 2;
      } else if (c === '"' || c === "'") {
        let j = i + 1;
        let s = '';
        while (j < source.length && source[j] !== c) {
          if (source[j] === '\\') {
            s += source[j + 1];
            j += 2;
          } else s += source[j++];
        }
        out.push(s);
        i = j + 1;
        prev = 'string';
      } else if (c === '`') {
        let j = i + 1;
        let s = '';
        while (j < source.length && source[j] !== '`') {
          if (source[j] === '\\') {
            s += source[j + 1];
            j += 2;
          } else if (source[j] === '$' && source[j + 1] === '{') {
            j = code(j + 2, true) + 1;
            s += '${…}';
          } else s += source[j++];
        }
        out.push(s);
        i = j + 1;
        prev = 'string';
      } else if (c === '/' && REGEX_AFTER.test(prev)) {
        let j = i + 1;
        let inClass = false;
        while (j < source.length && source[j] !== '\n') {
          if (source[j] === '\\') j += 1;
          else if (source[j] === '[') inClass = true;
          else if (source[j] === ']') inClass = false;
          else if (source[j] === '/' && !inClass) break;
          j += 1;
        }
        i = j + 1;
        while (i < source.length && /[a-z]/i.test(source[i])) i += 1;
        prev = 'regex';
      } else if (/\s/.test(c)) {
        i += 1;
      } else if (/[A-Za-z_$]/.test(c)) {
        let j = i;
        while (j < source.length && /[\w$]/.test(source[j])) j += 1;
        prev = source.slice(i, j);
        i = j;
      } else {
        if (c === '{') depth += 1;
        if (c === '}') {
          if (depth === 0 && inTemplate) return i;
          depth -= 1;
        }
        prev = c;
        i += 1;
      }
    }
    return i;
  }
  code(0, false);
  return out;
}

/** The app's files: the recorder's main process, its libraries and its pages. */
function appFiles() {
  const files = [path.join(ROOT, 'main.js')];
  for (const dir of ['lib', 'ui']) for (const name of fs.readdirSync(path.join(ROOT, dir)).sort()) files.push(path.join(ROOT, dir, name));
  return files.filter((f) => /\.(js|html)$/.test(f));
}

/** "call-md" as an identifier, not a name people read. */
const IDENTIFIER = [
  /^call-md$/, // the plugin id; also the app's internal name, VideoDB's client header and the capture session's app
  /call-md:[a-z-]+/g, // a skill id, such as call-md:live
  /^call-md\.ico$/, // a file name
  /^call-md\.mcpb$/, // Claude Desktop's extension file inside the app (scripts/build-mcpb.mjs)
  /^com\.videodb\.call-md$/, // the Mac app's bundle identifier since 2.0.6, Call.md 1.1.0's
  /^call-md-calls$/, // the skill Call.md adds to Claude Code and Codex (lib/agent-skills.js)
  /^call-md-release$/, // the release Mac's private folder, whose key a development run must never use (lib/analytics.js)
  /^call-md@$/, // the plugin's id in Claude Code's list of installed plugins
];

function nameProblems(file) {
  const source = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.html')) return /call-md/i.test(source.replace(/<!--[\s\S]*?-->/g, '')) ? [`${path.basename(file)} says "call-md"`] : [];
  const problems = [];
  for (const s of stringsIn(source)) {
    if (!/call-md/i.test(s)) continue;
    if (IDENTIFIER.some((r, i) => i !== 1 && r.test(s))) continue;
    const rest = s.replace(IDENTIFIER[1], '');
    if (/call-md/i.test(rest)) problems.push(`${path.relative(ROOT, file)}: ${JSON.stringify(s.slice(0, 120))}`);
  }
  return problems;
}

test('the string reader finds strings in code, templates and their ${…} parts, and skips comments and regular expressions', () => {
  const sample = [
    "// a comment with 'call-md'",
    "/* and 'call-md' here */",
    "const a = 'one', b = \"two\";",
    "const c = `three ${x ? `four ${y}` : '}five'} six`;",
    "const re = /'call-md'/g; const half = n / 2; const q = 'seven';",
  ].join('\n');
  assert.deepEqual(stringsIn(sample), ['one', 'two', 'four ${…}', '}five', 'three ${…} six', 'seven']);
});

test('everything a user reads in the app says Call.md; "call-md" is left only where it is an identifier (one name)', () => {
  const files = appFiles();
  assert.ok(files.length > 20, 'the app files were found');
  const problems = files.flatMap(nameProblems);
  assert.deepEqual(problems, []);
});

test('every notification the app sends is titled Call.md', () => {
  for (const file of [path.join(ROOT, 'main.js'), path.join(ROOT, 'lib', 'recorder.js'), path.join(ROOT, 'lib', 'prompts.js')]) {
    const source = fs.readFileSync(file, 'utf8');
    for (const m of source.matchAll(/notify\(\{\s*title:\s*(['"`])(.*?)\1/g)) assert.equal(m[2], 'Call.md', `${path.basename(file)}: ${m[2]}`);
  }
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(main, /new Notification\(\{\s*title: NAME,/, 'main.js titles every notification with the one name');
  assert.match(main, /const NAME = 'Call\.md';/);
});

test("the keychain name stays call-md whatever the app is called, for Windows' storage and existing installs", () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  // Electron names what protects safeStorage's key after app.setName, read when the app starts. Only Windows
  // keeps the sign-in with safeStorage now; the Mac's old keychain item ("call-md Safe Storage") is never asked for.
  assert.match(main, /const KEYCHAIN_NAME = 'call-md';\napp\.setName\(KEYCHAIN_NAME\);/);
  assert.ok(main.indexOf('app.setName(KEYCHAIN_NAME)') < main.indexOf('app.whenReady()'), 'set before the app is ready');
  assert.equal((main.match(/app\.setName\(/g) || []).length, 1, 'nothing renames it later');
  // A saved sign-in that cannot be read is said plainly, with the ways to sign in again.
  assert.match(main, /!auth\.status\(\)\.signedIn && credentials\.unreadable\(\)/);
  assert.match(main, /Sign in again\. Call\.md could not read the sign-in it saved on this computer\./);
});
