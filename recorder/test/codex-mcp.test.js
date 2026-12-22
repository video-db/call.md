'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const C = require('../lib/codex-mcp');

// Every temporary folder these tests make goes when they end.
const made = [];
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
test.after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function home(text) {
  const dir = tmp('callmd-codex-mcp-');
  if (text !== undefined) fs.writeFileSync(path.join(dir, 'config.toml'), text);
  return { dir, env: { CODEX_HOME: dir }, read: () => fs.readFileSync(path.join(dir, 'config.toml'), 'utf8'), note: C.memoryNote() };
}
const NODE = { file: '/opt/homebrew/bin/node', version: '22.22.2' };
const SCRIPT = '/Applications/Call.md.app/Contents/Resources/app/plugin/scripts/mcp-desktop.mjs';
const TOKEN = 'a'.repeat(48);
const add = (h, extra = {}) => C.addEntry({ script: SCRIPT, node: NODE, token: TOKEN, env: h.env, note: h.note, ...extra });
const remove = (h) => C.removeEntry({ env: h.env, note: h.note });

test('Node.js 22.12 or newer only', () => {
  for (const v of ['v22.12.0', '22.22.2', 'v23.0.0', 'v24.1.0']) assert.equal(C.nodeOk(v), true, v);
  for (const v of ['v22.11.9', 'v20.18.0', '', 'node', null]) assert.equal(C.nodeOk(v), false, String(v));
});

test('findNode asks each node found for its version and takes the first new enough one', () => {
  const asked = [];
  const r = C.findNode({ platform: 'linux', env: { PATH: '/a:/b:/c' }, exists: (f) => /^\/[abc]\//.test(f), version: (f) => (asked.push(f), f.startsWith('/a/') ? 'v20.1.0' : f.startsWith('/b/') ? 'v22.12.1' : 'v24.0.0') });
  assert.deepEqual(r, { file: '/b/node', version: '22.12.1' });
  assert.deepEqual(asked, ['/a/node', '/b/node']);
  assert.equal(C.findNode({ platform: 'linux', env: { PATH: '/a' }, exists: () => false }), null);
});

test('the entry carries Codex\'s own token, and adding keeps every other byte of the file', () => {
  const before = 'model = "gpt-5"\r\n\r\n# my servers\r\n[mcp_servers.videodb]\r\nurl = "https://mcp.videodb.io"\r\n';
  const h = home(before);
  assert.deepEqual(add(h), { ok: true });
  const after = h.read();
  assert.ok(after.startsWith(before));
  assert.equal(after.slice(before.length), C.entryText(NODE.file, SCRIPT, TOKEN, '\r\n'), 'in the file\'s own line endings');
  assert.match(after, /env = \{ CALL_MD_ASSISTANT_TOKEN = "a{48}" \}/);
  assert.equal(C.entryState({ env: h.env }), 'added');
  add(h);
  assert.equal(h.read(), after, 'again: nothing changes');
  assert.deepEqual(remove(h), { ok: true });
  assert.equal(h.read(), before, 'removed: the file is byte for byte as before');
});

test('a file without a final newline gets one only for the entry, and gets it back without', () => {
  for (const before of ['model = "gpt-5"', 'a = 1\n\n\n', '', '# only a comment']) {
    const h = home(before);
    add(h);
    remove(h);
    assert.equal(h.read(), before, JSON.stringify(before));
  }
});

test('bringing the entry up to date replaces only Call.md\'s bytes, with tables and comments after it', () => {
  const tail = '\n# theirs\n[mcp_servers.other]\ncommand = "x"\n';
  const h = home(`a = 1\n${C.entryText('/old/node', '/old/script.mjs', TOKEN)}${tail}`);
  add(h);
  assert.equal(h.read(), `a = 1\n${C.entryText(NODE.file, SCRIPT, TOKEN)}${tail}`);
});

test('a call-md server Call.md didn\'t write is never touched, however it is spelled', () => {
  for (const before of [
    '[mcp_servers.call-md]\ncommand = "mine"\n',
    '[mcp_servers."call-md"]\ncommand = "mine"\n',
    '[ "mcp_servers" . \'call-md\' ]\ncommand = "mine"\n',
    'mcp_servers.call-md.command = "mine"\n',
    '[mcp_servers]\ncall-md = { command = "mine" }\n',
    '[mcp_servers]\n"call-md".command = "mine"\n',
    `${C.MARK}\n[mcp_servers.call-md]\ncommand = "x"\n\n[mcp_servers.call-md.env]\nX = "1"\n`,
  ]) {
    const h = home(before);
    assert.equal(C.entryState({ env: h.env }), 'other', before);
    assert.deepEqual(add(h), { ok: false, reason: 'other' }, before);
    assert.deepEqual(remove(h), { ok: false, reason: 'other' }, before);
    assert.equal(h.read(), before);
  }
});

test('anything uncertain is refused, never guessed: a file that doesn\'t read, mcp_servers inline, or Call.md\'s table holding more', () => {
  for (const before of [
    'a = "unterminated\n',
    'x = """never closed\n',
    'mcp_servers = { other = { command = "x" } }\n',
    '[[mcp_servers]]\nname = "x"\n',
    `${C.MARK}\n[mcp_servers.call-md]\ncommand = "x"\nmine = "keep me"\n`,
    `${C.MARK}\n[mcp_servers.call-md]\ncommand = "x"\n# my note\nargs = ["y"]\n`,
  ]) {
    const h = home(before);
    assert.deepEqual(add(h), { ok: false, reason: 'uncertain' }, before);
    assert.equal(h.read(), before);
  }
  // A comment after Call.md's keys belongs to what follows, and stays when the entry goes.
  const noted = home(`a = 1\n${C.entryText('/n', '/s', TOKEN)}# my note\n`);
  assert.deepEqual(remove(noted), { ok: true });
  assert.equal(noted.read(), 'a = 1\n# my note\n');
  // A marker inside a multi-line string is text, not Call.md's: Turn off leaves it alone.
  const quoted = `notes = """\n${C.MARK}\n[mcp_servers.call-md]\ncommand = "x"\n"""\n`;
  const h = home(quoted);
  assert.equal(C.entryState({ env: h.env }), 'none');
  assert.deepEqual(remove(h), { ok: true });
  assert.equal(h.read(), quoted);
  add(h);
  remove(h);
  assert.equal(h.read(), quoted, 'and adding then removing beside it leaves it as it was');
});

test('the whole file is checked before an edit: a table or key defined twice is refused', () => {
  for (const before of [
    'a = 1\na = 2\n',
    '[x]\nb = 1\n[x]\nc = 2\n',
    'x.y = 1\n[x.y]\nz = 2\n',
    't = { a = 1, a = 2 }\n',
    'model = invalid\n',
    'model = "gpt-5"\nmodel = "gpt-4"\n',
    'n = 1__0\n',
    'when = 2026-13\n',
    'when = 2026-02-29\n',
    'when = 2026-13-01\n',
    't = 24:75:99\n',
    't = 2026-12-21T15:00:00+33:00\n',
    '[mcp_servers.other]\ncommand = "x"\ncommand = "y"\n',
  ]) {
    const h = home(before);
    assert.deepEqual(add(h), { ok: false, reason: 'uncertain' }, before);
    assert.equal(h.read(), before);
  }
  // Arrays of tables may repeat keys, one per table.
  const h = home('[[p]]\nn = 1\n[[p]]\nn = 2\n');
  assert.deepEqual(add(h), { ok: true });
  // Every kind of value TOML allows still reads.
  const ok = home('a = true\nb = -17\nc = 0xDEAD_beef\nd = 0o755\ne = 0b1010\nf = 6.02e23\ng = -inf\nh = 1979-05-27T07:32:00Z\ni = 07:32:00\nj = 1_000\nk = 2026-12-21 15:00:00Z\nl = 2024-02-29\nm = [2026-12-21 15:00:00Z, 2]\n');
  assert.deepEqual(add(ok), { ok: true });
});

test('a key someone added to Call.md\'s env makes the entry not Call.md\'s: refused, never deleted', () => {
  const ours = C.entryText(NODE.file, SCRIPT, TOKEN).replace(' }\n', ', MINE = "keep" }\n');
  const h = home(`a = 1\n${ours}`);
  assert.equal(C.entryState({ env: h.env }), 'other');
  assert.deepEqual(add(h), { ok: false, reason: 'other' });
  assert.deepEqual(remove(h), { ok: false, reason: 'other' });
  assert.equal(h.read(), `a = 1\n${ours}`);
});

test('the parsed tree also decides: a key in Call.md\'s env however it was written (a subtable, a dotted key) makes the entry not Call.md\'s', () => {
  const ours = C.entryText(NODE.file, SCRIPT, TOKEN);
  assert.deepEqual(C.serverInTree(C.parseToml(ours)), { envOnlyToken: true });
  for (const extra of [`mcp_servers.call-md.env.MY_PREF = "keep"\n`]) {
    const before = `${extra}${ours}`;
    const h = home(before);
    assert.notDeepEqual(add(h), { ok: true }, extra);
    assert.equal(h.read(), before, 'never deleted');
  }
  assert.deepEqual(C.serverInTree(C.parseToml('[mcp_servers.call-md]\ncommand = "x"\nenv = { CALL_MD_ASSISTANT_TOKEN = "t", MY_PREF = "1" }\n')), { envOnlyToken: false });
  assert.equal(C.serverInTree(C.parseToml('[mcp_servers.other]\ncommand = "x"\n')), null);
});

test('a Windows path is written exactly', () => {
  const h = home('a = 1\n');
  const node = { file: 'C:\\Program Files\\nodejs\\node.exe', version: '22.22.0' };
  add(h, { node, script: 'C:\\Users\\me\\AppData\\Local\\Programs\\call-md\\resources\\app\\plugin\\scripts\\mcp-desktop.mjs' });
  assert.match(h.read(), /command = "C:\\\\Program Files\\\\nodejs\\\\node\.exe"\n/);
  const back = C.lex(h.read());
  assert.ok(back.some((s) => s.kind === 'header' && s.path.join('.') === 'mcp_servers.call-md'));
});

test('without Node.js 22.12 nothing is written', () => {
  const h = home();
  assert.deepEqual(add(h, { node: null }), { ok: false, reason: 'node' });
  assert.equal(fs.existsSync(path.join(h.dir, 'config.toml')), false);
});

test('a linked config.toml or Codex folder is never written, for Add or Turn off', { skip: process.platform === 'win32' && 'links need privileges on Windows' }, () => {
  const h = home();
  const real = path.join(h.dir, 'real.toml');
  fs.writeFileSync(real, 'a = 1\n');
  fs.symlinkSync(real, path.join(h.dir, 'config.toml'));
  assert.deepEqual(add(h), { ok: false, reason: 'link' });
  assert.deepEqual(remove(h), { ok: false, reason: 'link' });
  assert.equal(fs.readFileSync(real, 'utf8'), 'a = 1\n');
  const elsewhere = home(`a = 1\n`);
  const linked = path.join(tmp('callmd-codex-link-'), 'codex');
  fs.symlinkSync(elsewhere.dir, linked);
  for (const run of [() => C.addEntry({ script: SCRIPT, node: NODE, token: TOKEN, env: { CODEX_HOME: linked } }), () => C.removeEntry({ env: { CODEX_HOME: linked } })]) assert.deepEqual(run(), { ok: false, reason: 'link' });
  assert.equal(elsewhere.read(), 'a = 1\n');
});

test('a change made while Call.md writes is kept: the write is dropped, not the other writer\'s', () => {
  const h = home('a = 1\n');
  const realRename = fs.renameSync;
  const realWrite = fs.writeFileSync;
  let raced = false;
  fs.writeFileSync = function (file, ...rest) {
    const r = realWrite.call(this, file, ...rest);
    if (!raced && String(file).includes('.config.toml.')) {
      raced = true;
      realWrite.call(this, path.join(h.dir, 'config.toml'), 'a = 2\n');
    }
    return r;
  };
  try {
    assert.deepEqual(add(h), { ok: false, reason: 'changed' });
  } finally {
    fs.writeFileSync = realWrite;
    fs.renameSync = realRename;
  }
  assert.equal(h.read(), 'a = 2\n');
  assert.deepEqual(fs.readdirSync(h.dir).filter((f) => f.endsWith('.tmp')), [], 'no temporary file left');
});
