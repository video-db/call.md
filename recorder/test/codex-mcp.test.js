'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const C = require('../lib/codex-mcp');

function home(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-codex-mcp-'));
  if (text !== undefined) fs.writeFileSync(path.join(dir, 'config.toml'), text);
  return { dir, env: { CODEX_HOME: dir }, read: () => fs.readFileSync(path.join(dir, 'config.toml'), 'utf8') };
}
const NODE = { file: '/opt/homebrew/bin/node', version: '22.22.2' };
const SCRIPT = '/Applications/Call.md.app/Contents/Resources/app/plugin/scripts/mcp-desktop.mjs';

test('Node.js 22.12 or newer only', () => {
  for (const v of ['v22.12.0', '22.22.2', 'v23.0.0', 'v24.1.0']) assert.equal(C.nodeOk(v), true, v);
  for (const v of ['v22.11.9', 'v20.18.0', '', 'node', null]) assert.equal(C.nodeOk(v), false, String(v));
});

test('findNode asks each node found for its version and takes the first new enough one', () => {
  const asked = [];
  const r = C.findNode({ platform: 'linux', env: { PATH: '/a:/b:/c' }, exists: (f) => f.startsWith('/a/') || f.startsWith('/b/') || f.startsWith('/c/'), version: (f) => (asked.push(f), f.startsWith('/a/') ? 'v20.1.0' : f.startsWith('/b/') ? 'v22.12.1' : 'v24.0.0') });
  assert.deepEqual(r, { file: '/b/node', version: '22.12.1' });
  assert.deepEqual(asked, ['/a/node', '/b/node']);
  assert.equal(C.findNode({ platform: 'linux', env: { PATH: '/a' }, exists: () => false }), null);
  assert.equal(C.findNode({ platform: 'win32', env: { PATH: 'C:\\n' }, exists: (f) => f.endsWith('node.exe'), version: () => 'v22.22.0' }).file.endsWith('node.exe'), true);
});

test('adding writes one marked table at the end and keeps the rest of the file byte for byte', () => {
  const before = 'model = "gpt-5"\n\n# my servers\n[mcp_servers.videodb]\nurl = "https://mcp.videodb.io"\n';
  const h = home(before);
  assert.deepEqual(C.addEntry({ script: SCRIPT, node: NODE, env: h.env }), { ok: true });
  const after = h.read();
  assert.ok(after.startsWith(before));
  assert.equal(after.slice(before.length), `\n${C.entryText(NODE.file, SCRIPT)}`);
  assert.equal(C.entryState({ env: h.env }), 'added');
  // Again: nothing changes.
  C.addEntry({ script: SCRIPT, node: NODE, env: h.env });
  assert.equal(h.read(), after);
});

test('adding again with a new path replaces only Call.md\'s table, even with tables after it', () => {
  const h = home(`a = 1\n\n${C.entryText('/old/node', '/old/script.mjs')}\n# theirs\n[mcp_servers.other]\ncommand = "x"\n`);
  C.addEntry({ script: SCRIPT, node: NODE, env: h.env });
  assert.equal(h.read(), `a = 1\n\n${C.entryText(NODE.file, SCRIPT)}\n# theirs\n[mcp_servers.other]\ncommand = "x"\n`);
});

test('a Windows path is written exactly, and CRLF files stay CRLF', () => {
  const h = home('a = 1\r\n');
  const node = { file: 'C:\\Program Files\\nodejs\\node.exe', version: '22.22.0' };
  C.addEntry({ script: 'C:\\Users\\me\\AppData\\Local\\Programs\\call-md\\resources\\app\\plugin\\scripts\\mcp-desktop.mjs', node, env: h.env });
  const text = h.read();
  assert.match(text, /command = "C:\\\\Program Files\\\\nodejs\\\\node\.exe"\r\n/);
  assert.equal(text.split('\r\n').length, text.split('\n').length);
});

test('a call-md table that is not Call.md\'s is never touched', () => {
  const before = '[mcp_servers.call-md]\ncommand = "mine"\n';
  const h = home(before);
  assert.equal(C.entryState({ env: h.env }), 'other');
  assert.deepEqual(C.addEntry({ script: SCRIPT, node: NODE, env: h.env }), { ok: false, reason: 'other' });
  assert.deepEqual(C.removeEntry({ env: h.env }), { ok: false, reason: 'other' });
  assert.equal(h.read(), before);
});

test('without Node.js 22.12 nothing is written', () => {
  const h = home();
  assert.deepEqual(C.addEntry({ script: SCRIPT, node: null, env: h.env }), { ok: false, reason: 'node' });
  assert.equal(fs.existsSync(path.join(h.dir, 'config.toml')), false);
});

test('removing takes out Call.md\'s table and leaves the file as it was before', () => {
  const before = 'model = "gpt-5"\n\n[mcp_servers.videodb]\nurl = "https://mcp.videodb.io"\n';
  const h = home(before);
  C.addEntry({ script: SCRIPT, node: NODE, env: h.env });
  assert.deepEqual(C.removeEntry({ env: h.env }), { ok: true });
  assert.equal(h.read(), before);
  assert.equal(C.entryState({ env: h.env }), 'none');
});

test('a config.toml that is a link is never written', { skip: process.platform === 'win32' && 'links need privileges on Windows' }, () => {
  const h = home();
  const real = path.join(h.dir, 'real.toml');
  fs.writeFileSync(real, 'a = 1\n');
  fs.symlinkSync(real, path.join(h.dir, 'config.toml'));
  assert.deepEqual(C.addEntry({ script: SCRIPT, node: NODE, env: h.env }), { ok: false, reason: 'write' });
  assert.equal(fs.readFileSync(real, 'utf8'), 'a = 1\n');
});
