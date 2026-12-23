// The local MCP pilot's server for desktop assistants (scripts/mcp-desktop.mjs), its extension manifest and build
// (build/mcpb/manifest.json, scripts/build-mcpb.mjs): the four tools, whole sessions over standard input and output
// against a control server with the app's pilot routes, and an extension that runs from its own files.
// Run with: node --test test/*.test.mjs

import '../recorder/test/temp.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DESKTOP_TOOLS, DESKTOP_SERVER_INFO, OFF, RECONNECT, NOT_OPEN, findApp, callDesktopTool } from '../scripts/mcp-desktop.mjs';
import { createServer, TOOLS } from '../scripts/mcp-server.mjs';
import { mcpbFiles, SERVER_FILES, MANIFEST, writeMcpb, signingFiles, extensionLine } from '../scripts/build-mcpb.mjs';

const require = createRequire(import.meta.url);
const { startControlServer, unknownEndpoint } = require('../recorder/lib/control.js');
const LM = require('../recorder/lib/local-mcp.js');
const { unzip } = require('../recorder/lib/diagnostics.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'scripts', 'mcp-desktop.mjs');
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-mcpd-')));
const ID = '2026-12-01-1030-pricing-review';

process.env.CALL_MD_MEETINGS_DIR = tmp();
const meeting = path.join(process.env.CALL_MD_MEETINGS_DIR, ID);
fs.mkdirSync(meeting);
fs.writeFileSync(path.join(meeting, 'info.json'), JSON.stringify({ title: 'Pricing review', started_at: '2026-12-01T10:30:00Z', collection_id: 'coll-SECRET', player_url: 'https://player.example/x' }));
fs.writeFileSync(path.join(meeting, 'events.jsonl'), `${JSON.stringify({ t: 'transcript', src: 'me', text: 'hello', start: Date.parse('2026-12-01T10:30:01Z'), end: Date.parse('2026-12-01T10:30:02Z') })}\n`);

/** The app's side: a real control server with the pilot's routes, and recorder.json in a standalone data folder. */
async function app({ on = true } = {}) {
  const state = { on };
  const pin = LM.createPin();
  const tokens = LM.createTokens({ file: path.join(tmp(), 'local-mcp.json') });
  const token = tokens.issue('claude');
  const routes = LM.routes({ identify: (t) => (state.on ? tokens.who(t) : null), notFound: (key) => { throw unknownEndpoint(key); }, pin, checks: LM.createChecks(), readUpcoming: () => ({}), writeUpcoming: () => {} });
  const s = await startControlServer(routes);
  const data = tmp();
  fs.writeFileSync(path.join(data, 'recorder.json'), JSON.stringify({ pid: process.pid, port: s.port, token: s.token }));
  return { ...s, state, pin, data, tokens, env: { ...process.env, CALL_MD_DEV: '1', CALL_MD_STANDALONE_DATA: data, CALL_MD_ASSISTANT_TOKEN: token } };
}

/** The server as a host starts it, spoken to over standard input and output. */
function session(env, server = SERVER, route = []) {
  const child = spawn(process.execPath, [server, ...route], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const m = JSON.parse(line);
    if (waiting.has(m.id)) waiting.get(m.id)(m);
  });
  let next = 1;
  const ask = (method, params = {}) =>
    new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const close = () => new Promise((resolve) => (child.exitCode !== null ? resolve() : (child.once('exit', resolve), child.stdin.end())));
  return { ask, close };
}

const textOf = (reply) => reply.result.content[0].text;

test('the desktop server lists exactly its four tools, none of the plugin\'s', () => {
  const sent = [];
  const server = createServer({ send: (m) => sent.push(m), tools: DESKTOP_TOOLS, serverInfo: DESKTOP_SERVER_INFO, instructions: 'x', call: async () => null });
  server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = sent[0].result.tools.map((t) => t.name);
  assert.deepEqual(names, ['begin_check', 'finish_check', 'call_context', 'save_upcoming_meetings']);
  for (const t of sent[0].result.tools) assert.equal('route' in t || 'body' in t, false);
  assert.ok(!names.some((n) => TOOLS.some((p) => p.name === n && n !== 'save_upcoming_meetings')), 'no recording, sharing or file tools');
});

test('it finds the app in the standalone data folder (every system), and reads nothing that is not a plain recorder.json', async (t) => {
  const a = await app();
  t.after(() => a.server.close());
  assert.deepEqual(findApp(a.env), { port: a.port, token: a.token });
  const bad = tmp();
  fs.writeFileSync(path.join(bad, 'recorder.json'), JSON.stringify({ port: 'x', token: 'nope' }));
  assert.equal(findApp({ ...a.env, CALL_MD_STANDALONE_DATA: bad }), null);
  assert.equal(findApp({ ...a.env, CALL_MD_STANDALONE_DATA: tmp() }), null);
  const source = fs.readFileSync(SERVER, 'utf8');
  assert.match(source, /paths\.standaloneDataDir\(env\)/);
  assert.doesNotMatch(source, /standaloneApp\(|process\.platform|\.listen\(|child_process/, 'no macOS-only lookup, no listener, no commands');
});

test('a whole session: no call chosen, then the chosen call as text only', async (t) => {
  const a = await app();
  const s = session(a.env);
  t.after(async () => {
    await s.close();
    a.server.close();
  });
  const init = await s.ask('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'call-md-desktop');
  const none = await s.ask('tools/call', { name: 'call_context', arguments: {} });
  assert.equal(none.result.isError, true);
  assert.equal(textOf(none), LM.CHOOSE_A_CALL);
  a.pin.set(ID, 'claude');
  const r = await s.ask('tools/call', { name: 'call_context', arguments: { fields: ['title', 'transcript'] } });
  assert.equal(r.result.isError, false);
  const body = JSON.parse(textOf(r));
  assert.equal(body.title, 'Pricing review');
  assert.deepEqual(body.transcript.lines, ['[00:01] You: hello']);
  assert.ok(!/coll-SECRET|https?:|pricing-review|recorder\.json/.test(textOf(r)));
  assert.ok(!textOf(r).includes(a.token));
  const wrong = await s.ask('tools/call', { name: 'call_context', arguments: { meeting: ID } });
  assert.equal(wrong.result.isError, true, 'no argument names a call');
});

test('Codex speaks only to the bound profile, and malformed routes never try standalone', async (t) => {
  const standalone = await app(), plugin = await app();
  t.after(() => { standalone.server.close(); plugin.server.close(); });
  const id = require('../recorder/lib/paths').profileId(plugin.data);
  const route = [plugin.data, id];
  assert.equal(findApp(standalone.env, route)?.port, plugin.port);
  for (const bad of [[plugin.data], [id], ['relative', id], [plugin.data, ''], [standalone.data, id], [...route, id], [...route, ...route]]) {
    assert.equal(findApp(standalone.env, bad), null);
  }
  fs.unlinkSync(path.join(plugin.data, 'recorder.json'));
  assert.equal(findApp(standalone.env, route), null);
});

test('a recorder 404 on the bound Codex route gives the ChatGPT reconnect instructions', async (t) => {
  const a = await app({ on: false });
  const route = [a.data, require('../recorder/lib/paths').profileId(a.data)];
  const s = session({ ...a.env, CALL_MD_STANDALONE_DATA: tmp() }, SERVER, route);
  t.after(async () => { await s.close(); a.server.close(); });
  const reply = await s.ask('tools/call', { name: 'call_context', arguments: {} });
  assert.equal(reply.result.isError, true);
  assert.equal(textOf(reply), RECONNECT);
  assert.equal(RECONNECT, 'Reconnect in Call.md › Connect, then restart ChatGPT.');
});

test('a recorder 404 without a route keeps the Claude Desktop and legacy off message', async (t) => {
  const a = await app({ on: false });
  const s = session(a.env);
  t.after(async () => { await s.close(); a.server.close(); });
  const reply = await s.ask('tools/call', { name: 'call_context', arguments: {} });
  assert.equal(reply.result.isError, true);
  assert.equal(textOf(reply), OFF);
  assert.equal(OFF, 'Call.md has this turned off.');
});

test('with the pilot off, or the app closed, every tool says so and nothing else', async (t) => {
  const a = await app({ on: false });
  t.after(() => a.server.close());
  for (const tool of DESKTOP_TOOLS) {
    const args = tool.name === 'finish_check' ? { challenge: 'x', calendar_result: 'read' } : tool.name === 'save_upcoming_meetings' ? { events: [] } : {};
    assert.equal((await callDesktopTool(tool, args, { env: a.env })).content[0].text, OFF, tool.name);
    assert.equal((await callDesktopTool(tool, args, { env: { ...a.env, CALL_MD_STANDALONE_DATA: tmp() } })).content[0].text, NOT_OPEN, tool.name);
    assert.equal((await callDesktopTool(tool, args, { env: { ...a.env, CALL_MD_ASSISTANT_TOKEN: '' } })).content[0].text, OFF, `${tool.name}: no token of its own`);
  }
});

test('the extension manifest names the four tools, runs the server it ships, and leaves out every other file', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  assert.deepEqual(manifest.tools.map((t) => t.name), DESKTOP_TOOLS.map((t) => t.name));
  assert.equal(manifest.server.entry_point, 'server/scripts/mcp-desktop.mjs');
  assert.deepEqual(manifest.server.mcp_config.args, ['${__dirname}/server/scripts/mcp-desktop.mjs']);
  assert.deepEqual(manifest.compatibility.platforms, ['darwin', 'win32', 'linux']);
  const { version, files } = mcpbFiles();
  assert.equal(JSON.parse(files['manifest.json']).version, version);
  assert.deepEqual(Object.keys(files).sort(), ['LICENSE', 'icon.png', 'manifest.json', ...SERVER_FILES.map((f) => `server/${f}`)].sort());
});

test('the built extension runs from its own files', async (t) => {
  const a = await app();
  const dir = tmp();
  const { files } = mcpbFiles();
  const { zip } = require('../recorder/lib/diagnostics.js');
  for (const [name, data] of Object.entries(unzip(zip(files)))) {
    fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), data);
  }
  const s = session(a.env, path.join(dir, 'server', 'scripts', 'mcp-desktop.mjs'));
  t.after(async () => {
    await s.close();
    a.server.close();
  });
  const begun = await s.ask('tools/call', { name: 'begin_check', arguments: {} });
  assert.equal(begun.result.isError, false);
  const { challenge } = JSON.parse(textOf(begun));
  const done = await s.ask('tools/call', { name: 'finish_check', arguments: { challenge, calendar_result: 'read' } });
  assert.equal(done.result.isError, false);
});

test('the extension build is a release tool, and every release build puts the extension in the app', async () => {
  const { RELEASE_ONLY } = await import('../scripts/build-standalone.mjs');
  assert.ok(RELEASE_ONLY.has('scripts/build-mcpb.mjs'));
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts', 'build-standalone.mjs'), 'utf8'), /writeMcpb\(path\.join\(plugin, MCPB_IN_APP\), \{ root: pluginRoot, version \}\)/);
  for (const f of ['scripts/build-windows.mjs', 'scripts/build-linux.mjs']) assert.match(fs.readFileSync(path.join(ROOT, f), 'utf8'), /assemble\(\{ appDir, runtime/, `${f} goes through assemble()`);
  for (const f of ['scripts/build-standalone.mjs', 'scripts/build-windows.mjs', 'scripts/build-linux.mjs']) assert.match(fs.readFileSync(path.join(ROOT, f), 'utf8'), /say\(extensionLine\(extension\)\);/, `${f} says whether the extension is signed`);
  assert.equal(extensionLine({ signed: false }), 'Claude Desktop extension: unsigned.');
  assert.equal(extensionLine({ signed: true }), 'Claude Desktop extension: signed with CALL_MD_MCPB_CERT.');
  assert.match(fs.readFileSync(path.join(ROOT, 'RELEASING.md'), 'utf8'), /2\.2\.0 ships it unsigned.*never export the Apple Developer ID key/);
});

test('the extension is signed and verified only with both PEM files set, kept outside the repository', () => {
  const dir = tmp();
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  fs.writeFileSync(cert, 'c');
  fs.writeFileSync(key, 'k');
  const ran = [];
  const run = (cmd, args) => (ran.push(args.slice(2, 3)[0]), { status: 0 });
  assert.equal(writeMcpb(path.join(dir, 'a.mcpb'), { env: {}, run }).signed, false);
  assert.deepEqual(ran, []);
  assert.equal(writeMcpb(path.join(dir, 'b.mcpb'), { env: { CALL_MD_MCPB_CERT: cert, CALL_MD_MCPB_KEY: key }, run }).signed, true);
  assert.deepEqual(ran, ['sign', 'verify']);
  assert.throws(() => signingFiles({ CALL_MD_MCPB_CERT: cert }), /both/);
  assert.throws(() => signingFiles({ CALL_MD_MCPB_CERT: MANIFEST, CALL_MD_MCPB_KEY: MANIFEST }), /^Error: CALL_MD_MCPB_CERT names a file inside the repository/);
  // A key pasted in place of its path: the problem names the variable, never the value.
  // Built at run time from plainly fake parts, so no file holds anything shaped like a key.
  const marker = (word) => `${'-'.repeat(5)}${word} ${['PRIVATE', 'KEY'].join(' ')}${'-'.repeat(5)}`;
  const body = `NOT-A-KEY-${'x'.repeat(8)}`;
  const pem = [marker('BEGIN'), body, marker('END')].join('\n');
  for (const env of [{ CALL_MD_MCPB_CERT: cert, CALL_MD_MCPB_KEY: pem }, { CALL_MD_MCPB_CERT: pem, CALL_MD_MCPB_KEY: key }, { CALL_MD_MCPB_CERT: cert, CALL_MD_MCPB_KEY: body }]) {
    let message = '';
    try {
      signingFiles(env);
    } catch (error) {
      message = error.message;
    }
    assert.match(message, /^CALL_MD_MCPB_(CERT|KEY) must be the path of a PEM file\.$/);
    assert.ok(!message.includes(body) && !message.includes(marker('BEGIN')), 'the value is never echoed');
  }
  assert.throws(() => signingFiles({ CALL_MD_MCPB_CERT: cert, CALL_MD_MCPB_KEY: dir }), /^Error: CALL_MD_MCPB_KEY must be the path of a PEM file\.$/, 'a folder is not a file');
  // The signer's output never comes through: only the operation and how it ended.
  const failing = (status, signal = null) => () => ({ status, signal, stdout: `using ${key}`, stderr: `${body} bad cert` });
  assert.throws(() => writeMcpb(path.join(dir, 'c.mcpb'), { env: { CALL_MD_MCPB_CERT: cert, CALL_MD_MCPB_KEY: key }, run: failing(1) }), (error) => error.message === 'mcpb sign failed (exit status 1).');
  assert.throws(() => writeMcpb(path.join(dir, 'd.mcpb'), { env: { CALL_MD_MCPB_CERT: cert, CALL_MD_MCPB_KEY: key }, run: failing(null, 'SIGTERM') }), (error) => error.message === 'mcpb sign failed (stopped by SIGTERM).');
});

test('the app carries the TOML parser Codex\'s config is checked with, pinned, with its licence', async () => {
  // The builds pack what the lock lists as the recorder's own runtime dependencies (runtimePackages in build-standalone.mjs).
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'recorder', 'package-lock.json'), 'utf8')).packages;
  assert.ok(lock[''].dependencies['smol-toml'], 'a runtime dependency of the recorder');
  assert.ok(lock['node_modules/smol-toml'] && !lock['node_modules/smol-toml'].dev, 'in the lock, not a development one');
  assert.deepEqual(Object.keys(lock['node_modules/smol-toml'].dependencies || {}), [], 'with nothing of its own to pull in');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'recorder', 'package.json'), 'utf8'));
  assert.match(pkg.dependencies['smol-toml'], /^\d+\.\d+\.\d+$/, 'an exact version');
  assert.ok(fs.existsSync(path.join(ROOT, 'recorder', 'node_modules', 'smol-toml', 'LICENSE')));
});

test('in a built app the plugin loads codex-mcp without its parser, then parses through the runtime folder; missing, a change is refused', async (t) => {
  const { assemble } = await import('../scripts/build-standalone.mjs');
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // A runtime as the builds make it: the VideoDB SDK and the recorder's other packages, smol-toml among them.
  const runtime = path.join(root, 'runtime-src');
  fs.mkdirSync(path.join(runtime, 'node_modules', 'videodb'), { recursive: true });
  fs.writeFileSync(path.join(runtime, 'node_modules', 'videodb', 'package.json'), '{}');
  fs.cpSync(path.join(ROOT, 'recorder', 'node_modules', 'smol-toml'), path.join(runtime, 'node_modules', 'smol-toml'), { recursive: true });
  const { appDir } = assemble({ appDir: path.join(root, 'app'), runtime });
  assert.ok(fs.existsSync(path.join(appDir, 'runtime', 'node_modules', 'smol-toml', 'package.json')), 'packed into the runtime, beside the plugin');
  assert.equal(fs.existsSync(path.join(appDir, 'plugin', 'recorder', 'node_modules', 'smol-toml')), false, 'not inside the plugin');
  const fromPlugin = createRequire(path.join(appDir, 'plugin', 'recorder', 'main.js'));
  const C = fromPlugin('./lib/codex-mcp'); // loading never needs the parser: startup can't break on it
  assert.throws(() => C.parseToml('a = 1\n'), /TOML parser is not available/, 'from the plugin alone the parser is not found, and that is a refusal');
  C.useRuntime(path.join(appDir, 'runtime')); // as main.js does with its --runtime folder
  assert.deepEqual(C.parseToml('a = 1\nwhen = 2026-12-21 15:00:00Z\n').a, 1);
  assert.throws(() => C.parseToml('model = invalid\n'), /config\.toml/);
});
