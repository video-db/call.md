'use strict';

// VideoDB in Codex's config.toml (lib/codex-config.js): read only, and nothing found from anything odd.

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../lib/codex-config');

const ADDRESS = 'https://mcp.videodb.io/mcp';

test('VideoDB is found as an mcp_servers table with its url, in any of the ways TOML writes it', () => {
  assert.equal(C.listsServer('[mcp_servers.videodb]\nurl = "https://mcp.videodb.io/mcp"\n', ADDRESS), true);
  assert.equal(C.listsServer("[mcp_servers.'my videodb']\nurl = 'https://MCP.videodb.io/mcp/'\n", ADDRESS), true, 'quotes, case and a trailing slash');
  assert.equal(C.listsServer('[mcp_servers."vdb"]\ncommand = "npx"\nargs = ["-y", "mcp-remote", "https://mcp.videodb.io/mcp"]\n', ADDRESS), true, 'through mcp-remote');
  assert.equal(C.listsServer('[mcp_servers]\nvideodb = { url = "https://mcp.videodb.io/mcp" }\n', ADDRESS), true, 'an inline table');
  assert.equal(C.listsServer('model = "gpt-5"\n\n[mcp_servers.other]\nurl = "https://example.com/mcp"\n\n[mcp_servers.videodb]\nurl = "https://mcp.videodb.io/mcp" # VideoDB\n', ADDRESS), true);
});

test('nothing is found outside mcp_servers, in comments, for another address, or in text that is not a config', () => {
  assert.equal(C.listsServer('[projects."/x"]\nnote = "https://mcp.videodb.io/mcp"\n', ADDRESS), false, 'another table');
  assert.equal(C.listsServer('[mcp_servers.videodb]\n# url = "https://mcp.videodb.io/mcp"\n', ADDRESS), false, 'a comment');
  assert.equal(C.listsServer('[mcp_servers.videodb]\nurl = "http://mcp.videodb.io/mcp"\n', ADDRESS), false, 'not https');
  assert.equal(C.listsServer('[mcp_servers.videodb]\nurl = "https://mcp.videodb.io/mcp/extra"\n', ADDRESS), false);
  for (const junk of ['', '[[[', '\u0000\u0001', 'url = "https://mcp.videodb.io/mcp"', null, undefined, 42]) assert.equal(C.listsServer(junk, ADDRESS), false, String(junk));
  assert.equal(C.listsServer('[mcp_servers.videodb]\nurl = "https://mcp.videodb.io/mcp"\n', 'not a url'), false);
});

test('the file: CODEX_HOME, else ~/.codex; missing, unreadable, too big or not a file finds nothing, and nothing is ever written', () => {
  const path = require('node:path');
  const home = require('../lib/paths').userHome();
  const custom = path.join(home, 'custom');
  assert.equal(C.configFile({ env: { CODEX_HOME: custom }, home }), path.join(custom, 'config.toml'));
  assert.equal(C.configFile({ env: {}, home }), path.join(home, '.codex', 'config.toml'));
  const file = { isFile: () => true, size: 100 };
  const read = () => '[mcp_servers.videodb]\nurl = "https://mcp.videodb.io/mcp"\n';
  assert.equal(C.videodbInCodex({ address: ADDRESS, env: {}, home, stat: () => file, read }), 'codex');
  assert.equal(C.videodbInCodex({ address: ADDRESS, env: {}, home, stat: () => { throw Object.assign(new Error('no'), { code: 'ENOENT' }); }, read }), null, 'no ~/.codex');
  assert.equal(C.videodbInCodex({ address: ADDRESS, env: {}, home, stat: () => file, read: () => { throw new Error('EACCES'); } }), null, 'unreadable');
  assert.equal(C.videodbInCodex({ address: ADDRESS, env: {}, home, stat: () => ({ isFile: () => true, size: C.MAX_BYTES + 1 }), read }), null, 'too big');
  assert.equal(C.videodbInCodex({ address: ADDRESS, env: {}, home, stat: () => ({ isFile: () => false, size: 1 }), read }), null, 'a folder');
  assert.equal(C.videodbInCodex({ address: ADDRESS, env: {}, home, stat: () => file, read: () => 'model = "x"' }), null);
  // Read only: the module has no way to write.
  assert.doesNotMatch(require('fs').readFileSync(require.resolve('../lib/codex-config'), 'utf8'), /write|append|mkdir|rename|unlink|rm\(/i);
});

test('a real file in a temporary CODEX_HOME', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-codex-'));
  assert.equal(C.videodbInCodex({ address: ADDRESS, env: { CODEX_HOME: dir } }), null, 'no config.toml');
  fs.writeFileSync(path.join(dir, 'config.toml'), '[mcp_servers.videodb]\nurl = "https://mcp.videodb.io/mcp"\n');
  const before = fs.statSync(path.join(dir, 'config.toml')).mtimeMs;
  assert.equal(C.videodbInCodex({ address: ADDRESS, env: { CODEX_HOME: dir } }), 'codex');
  assert.equal(fs.statSync(path.join(dir, 'config.toml')).mtimeMs, before, 'untouched');
});
