'use strict';

// The ACP client (lib/acp.js) against a stand-in agent (fixtures/fake-acp-agent.cjs): read only, every permission
// refused, the answer streamed, cancel, signed out, and nothing of the prompt or the answer in the log.

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const acp = require('../lib/acp');

const FAKE = path.join(__dirname, 'fixtures', 'fake-acp-agent.cjs');
const folder = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-acp-')));
const agentFor = (mode, logFile, extra = {}) => ({ id: 'codex', name: 'Codex', ...extra, command: process.execPath, args: [FAKE], env: { FAKE_ACP: mode, ...(logFile ? { FAKE_ACP_LOG: logFile } : {}), CODEX_PATH: '/u/bin/codex', ELECTRON_RUN_AS_NODE: '1' } });
// The person's Codex, as a file in dir. On Windows it has to be a codex.exe that is there, as in the app: the adapter
// starts any other path through cmd.exe, and the stand-in (fixtures/fake-codex.cjs) wouldn't run.
const codexIn = (dir) => {
  if (process.platform !== 'win32') return '/u/bin/codex';
  const file = path.join(dir, 'codex.exe');
  fs.writeFileSync(file, '');
  return file;
};
const seenBy = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('one question: no file or shell access offered, the empty folder as the workspace, read-only mode, the answer streamed', async () => {
  const dir = folder();
  const log = path.join(dir, 'agent.json');
  const pieces = [];
  const logs = [];
  const r = await acp.ask({ agent: agentFor('ok', log), folder: dir, prompt: 'SECRET QUESTION about Acme', onText: (t) => pieces.push(t), log: (...a) => logs.push(a) });
  assert.deepEqual(r, { ok: true, stopReason: 'end_turn', text: 'We agreed on $40 a seat.' });
  assert.deepEqual(pieces, ['We agreed on $40 a seat.'], 'a short answer is shown when the turn ends');
  const { seen, env, cwd } = seenBy(log);
  assert.deepEqual(seen.map((s) => s.method), ['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
  assert.deepEqual(seen[0].params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.deepEqual(seen[1].params, { cwd: dir, mcpServers: [] });
  assert.equal(cwd, dir);
  assert.equal(seen[2].params.modeId, 'read-only');
  assert.deepEqual(env, { CODEX_PATH: '/u/bin/codex', ELECTRON_RUN_AS_NODE: '1' });
  assert.doesNotMatch(JSON.stringify(logs), /SECRET|Acme|\$40/, 'neither the prompt nor the answer is logged');
});

test('only the answer: the agent\'s progress before a tool never shows, and separate messages are paragraphs', async () => {
  const events = [];
  const on = { onText: (t) => events.push(['text', t]), onReset: () => events.push(['reset']) };
  const r = await acp.ask({ agent: agentFor('preamble'), folder: folder(), prompt: 'x', ...on });
  assert.deepEqual(r, { ok: true, stopReason: 'end_turn', text: 'We agreed on $40 a seat.\n\nNext: send the contract.' });
  assert.deepEqual(events, [['text', 'We agreed on $40 a seat.'], ['text', '\n\nNext: send the contract.']], 'the progress line was held back, then dropped');
  // Progress longer than a line has shown by the time the tool runs: it is taken back.
  events.length = 0;
  const long = await acp.ask({ agent: agentFor('long-preamble'), folder: folder(), prompt: 'x', ...on });
  assert.equal(long.text, 'We agreed on $40 a seat.\n\nNext: send the contract.');
  assert.equal(events[0][0], 'text');
  assert.match(events[0][1], /^I'll read the transcript/);
  assert.deepEqual(events.slice(-3), [['reset'], ['text', 'We agreed on $40 a seat.'], ['text', '\n\nNext: send the contract.']]);
});

test('every permission is refused and Call.md offers no files of its own; nothing is written', async () => {
  const dir = folder();
  const log = path.join(dir, 'agent.json');
  const r = await acp.ask({ agent: agentFor('write', log), folder: dir, prompt: 'Write notes.txt' });
  assert.equal(r.text, 'Not written.');
  const answers = seenBy(log).seen.filter((s) => s.answer).map((s) => s.answer);
  assert.deepEqual(answers[0], { outcome: { outcome: 'selected', optionId: 'r1' } }, 'reject_once');
  assert.equal(answers[1].code, -32601, 'fs/write_text_file: not offered');
  assert.deepEqual(acp.refusal([{ optionId: 'a', kind: 'allow_always' }]), { outcome: { outcome: 'cancelled' } }, 'no reject option: cancelled, never allowed');
});

test('an agent without a read-only mode still gets every permission refused, and no mode is set', async () => {
  const dir = folder();
  const log = path.join(dir, 'agent.json');
  const r = await acp.ask({ agent: agentFor('no-readonly', log, { id: 'other' }), folder: dir, prompt: 'x' });
  assert.equal(r.ok, true);
  assert.ok(!seenBy(log).seen.some((s) => s.method === 'session/set_mode'));
});

test('Codex gets no question if the session offers no read-only mode', async () => {
  const dir = folder();
  const log = path.join(dir, 'agent.json');
  const r = await acp.ask({ agent: agentFor('no-readonly', log), folder: dir, prompt: 'x' });
  assert.equal(r.ok, false);
  assert.deepEqual(seenBy(log).seen.map((s) => s.method), ['initialize', 'session/new']);
});

test('cancel: session/cancel, the turn ends as cancelled; an agent that ignores it is stopped after a grace period', async () => {
  const dir = folder();
  const log = path.join(dir, 'agent.json');
  const ctl = new AbortController();
  const pieces = [];
  const p = acp.ask({ agent: agentFor('slow', log), folder: dir, prompt: 'x', signal: ctl.signal, onText: (t) => pieces.push(t) });
  await new Promise((r) => setTimeout(r, 300));
  ctl.abort();
  const r = await p;
  assert.deepEqual([r.ok, r.reason], [false, 'cancelled']);
  assert.ok(seenBy(log).seen.some((s) => s.method === 'session/cancel'));
  assert.ok(pieces.length > 0, 'it streamed before the cancel');
  const t0 = Date.now();
  const late = await acp.ask({ agent: agentFor('ignore-cancel'), folder: dir, prompt: 'x', limitMs: 200 });
  assert.deepEqual([late.ok, late.reason], [false, 'timeout']);
  assert.ok(Date.now() - t0 < 8000);
  const already = new AbortController();
  already.abort();
  assert.deepEqual(await acp.ask({ agent: agentFor('ok'), folder: dir, prompt: 'x', signal: already.signal }), { ok: false, reason: 'cancelled' });
});

test('signed out, crashed, missing or not allowed: a plain reason, never an answer', async () => {
  const dir = folder();
  assert.deepEqual(await acp.ask({ agent: agentFor('signed-out'), folder: dir, prompt: 'x' }), { ok: false, reason: 'signed out' });
  assert.equal((await acp.ask({ agent: agentFor('crash'), folder: dir, prompt: 'x' })).reason, 'failed');
  assert.deepEqual(await acp.ask({ agent: { ...agentFor('ok'), command: path.join(dir, 'no-such-program') }, folder: dir, prompt: 'x' }), { ok: false, reason: 'failed' });
  assert.deepEqual(await acp.ask({ agent: { id: 'codex', reason: 'not found' }, folder: dir, prompt: 'x' }), { ok: false, reason: 'not found' });
  assert.deepEqual(await acp.ask({ agent: agentFor('ok'), folder: 'relative/folder', prompt: 'x' }), { ok: false, reason: 'failed' });
});

test('which agents: Codex through the vendored adapter and the person\'s own codex; Claude only when allowed or in development', () => {
  const find = (id) => (id === 'codex' ? '/u/.local/bin/codex' : id === 'claude' ? '/u/.local/bin/claude' : null);
  const codex = acp.adapterFor('codex', { find, env: {}, readConfig: () => '', platform: 'darwin' });
  const profile = codex.mode.replace('permission-profile:', '');
  assert.match(profile, /^callmd-[0-9a-f]{12}$/);
  assert.notEqual(acp.adapterFor('codex', { find, env: {}, readConfig: () => '', platform: 'darwin' }).mode, codex.mode, 'a new name each time: one in the person\'s config can\'t widen it');
  assert.deepEqual(codex, { id: 'codex', name: 'Codex', namesMessages: true, module: acp.CODEX_ADAPTER, mode: acp.folderMode(profile), env: { CODEX_PATH: '/u/.local/bin/codex', CODEX_CONFIG: JSON.stringify({ features: { apps: false, plugins: false, hooks: false, memories: false }, mcp_servers: {}, skills: { include_instructions: false } }), CALL_MD_CODEX_ARGS: JSON.stringify(acp.folderOnlyArgs('/u/.local/bin/codex', profile, { platform: 'darwin' })), INITIAL_AGENT_MODE: '' } });
  for (const platform of ['win32', 'linux']) {
    const agent = acp.adapterFor('codex', { find, env: {}, readConfig: () => '', platform });
    assert.deepEqual(agent, { id: 'codex', name: 'Codex', namesMessages: true, module: acp.CODEX_ADAPTER, env: { CODEX_PATH: '/u/.local/bin/codex', CODEX_CONFIG: JSON.stringify({ features: { apps: false, plugins: false, memories: false }, mcp_servers: {} }), CALL_MD_CODEX_ARGS: acp.startArgs({ memories: false }, platform), INITIAL_AGENT_MODE: '' } }, `${platform}: read-only mode as before, until the limit has been checked there`);
  }
  assert.ok(!('ELECTRON_RUN_AS_NODE' in codex.env), 'never Electron as Node: the built app has that fuse off');
  assert.ok(fs.existsSync(acp.CODEX_ADAPTER), 'the adapter ships with Call.md');
  assert.match(fs.readFileSync(path.join(path.dirname(acp.CODEX_ADAPTER), 'LICENSE'), 'utf8'), /Apache License/);
  assert.deepEqual(acp.adapterFor('codex', { find: () => null, env: {} }), { id: 'codex', reason: 'not found' });
  assert.equal(acp.CLAUDE_ALLOWED, false);
  assert.deepEqual(acp.adapterFor('claude', { find, env: {} }), { id: 'claude', reason: 'not allowed' });
  assert.deepEqual(acp.adapterFor('claude', { find, env: { CALL_MD_CLAUDE_ACP: '/a/index.js' } }), { id: 'claude', reason: 'not allowed' }, 'development only');
  const dev = acp.adapterFor('claude', { find, env: { CALL_MD_DEV: '1', CALL_MD_CLAUDE_ACP: '/a/index.js' } });
  assert.deepEqual([dev.module, dev.env], [path.resolve('/a/index.js'), { CLAUDE_CODE_EXECUTABLE: '/u/.local/bin/claude' }]);
  assert.deepEqual(acp.agents({ find: () => null, env: {} }).map((a) => [a.id, a.ready, a.reason]), [['codex', false, 'not found'], ['claude', false, 'not allowed']]);
  assert.equal(acp.findProgram('codex', { platform: 'darwin', home: '/Users/a', env: { PATH: '' }, exists: (f) => /ChatGPT\.app/.test(f) }), null, 'never inside the ChatGPT app');
  assert.equal(acp.findProgram('codex', { platform: 'darwin', home: '/Users/a', env: { PATH: '' }, exists: (f) => f === '/Users/a/.local/bin/codex' }), '/Users/a/.local/bin/codex');
});

test('one session at a time, never during a recording, and nothing of a session in the log but what happened', async () => {
  const dir = folder();
  const logs = [];
  const first = acp.ask({ agent: agentFor('slow'), folder: dir, prompt: 'first', limitMs: 400, log: (...a) => logs.push(a) });
  assert.deepEqual(await acp.ask({ agent: agentFor('ok'), folder: dir, prompt: 'second' }), { ok: false, reason: 'busy' });
  assert.equal((await first).reason, 'timeout', 'the time limit cancels');
  assert.deepEqual(await acp.ask({ agent: agentFor('ok'), folder: dir, prompt: 'x', recording: () => true }), { ok: false, reason: 'recording' });
  assert.equal((await acp.ask({ agent: agentFor('ok'), folder: dir, prompt: 'x' })).ok, true, 'free again after each');
  for (const [, msg, fields] of logs) {
    assert.equal(msg, 'ACP session ended');
    assert.deepEqual(Object.keys(fields).sort(), ['agent', 'ok', 'reason', 'refused', 'stopReason']);
  }
});

test('the adapter missing from the app: not offered', () => {
  const find = () => '/u/.local/bin/codex';
  assert.deepEqual(acp.adapterFor('codex', { find, exists: () => false, env: {} }), { id: 'codex', reason: 'no adapter' });
  assert.equal(acp.adapterFor('codex', { find, env: {} }).module, acp.CODEX_ADAPTER);
});

test('Codex\'s own connectors and MCP servers are off for an answer, each of the person\'s servers by name', () => {
  const toml = [
    'model = "gpt-5"',
    '[mcp_servers.gmail]', 'command = "gmail-mcp"',
    '[mcp_servers.gmail.env]', 'TOKEN = "x"',
    '[mcp_servers."team slack"]', 'url = "https://example.com/mcp"',
    '[mcp_servers]', 'calendar = { command = "cal" }',
    '[profiles.work]', 'mcp_servers = "not a server"',
  ].join('\n');
  assert.deepEqual(acp.mcpServerNames(toml), { names: ['gmail', 'team slack', 'calendar'], clear: true });
  let read = null;
  const codexHome = folder();
  assert.deepEqual(acp.codexServers({ env: { CODEX_HOME: codexHome }, read: (f) => ((read = f), toml) }).names, ['gmail', 'team slack', 'calendar']);
  assert.equal(read, path.join(codexHome, 'config.toml'), 'CODEX_HOME when set');
  assert.deepEqual(acp.codexServers({ env: { CODEX_HOME: codexHome } }), { names: [], clear: true }, 'no config: nothing to name');
  const off = { gmail: { enabled: false }, 'team slack': { enabled: false }, calendar: { enabled: false } };
  assert.deepEqual(acp.quietCodexConfig(['gmail', 'team slack', 'calendar']), { features: { apps: false, plugins: false }, mcp_servers: off });
  for (const platform of ['darwin', 'win32', 'linux']) {
    const codex = acp.adapterFor('codex', { find: () => '/u/codex', env: {}, readConfig: () => toml, platform });
    assert.deepEqual(JSON.parse(codex.env.CODEX_CONFIG).mcp_servers, off);
    // Off as Codex starts too, where it is limited to the folder: otherwise it starts their programs before the session.
    assert.ok(codex.env.CALL_MD_CODEX_ARGS);
    if (codex.mode) assert.ok(JSON.parse(codex.env.CALL_MD_CODEX_ARGS).includes('mcp_servers={"gmail"={enabled=false},"team slack"={enabled=false},"calendar"={enabled=false}}'));
  }
});

test('an MCP server is found in every form config.toml allows', () => {
  for (const toml of ['mcp_servers.x.command = "a"', 'mcp_servers = { x = { command = "a" } }', '"mcp_servers"."x" = { command = "a" }', '"mcp\\u005fservers".x.command = "a"', '\ufeff[mcp_servers.x]\ncommand = "a"', '[ mcp_servers . x ]\r\ncommand = "a"\r\n']) {
    assert.deepEqual(acp.mcpServerNames(toml), { names: ['x'], clear: true }, toml);
  }
  assert.deepEqual(acp.mcpServerNames('model = "gpt-5"'), { names: [], clear: true });
  assert.deepEqual(acp.mcpServerNames('[mcp_servers.x]\ncommand = "a"\nbroken = ='), { names: ['x'], clear: false }, 'not understood: what its lines say, and that it may not be all');
  assert.equal(acp.mcpServerNames('mcp_servers = 1').clear, false);
});

test('a config.toml that can\'t be read or understood: nothing is sent where Codex is limited to the folder, elsewhere as before', async () => {
  const dir = folder();
  const refused = () => { throw Object.assign(new Error('held'), { code: 'EACCES' }); };
  for (const readConfig of [() => '[mcp_servers.x]\nbroken = =', refused]) {
    const agent = acp.adapterFor('codex', { find: () => '/u/codex', env: {}, readConfig, platform: 'darwin' });
    const logs = [];
    const fork = () => assert.fail('nothing starts');
    assert.deepEqual(await acp.ask({ agent, folder: dir, prompt: 'x', fork, log: (...a) => logs.push(a) }), { ok: false, reason: 'settings unread' });
    assert.deepEqual(logs, [['warn', "Codex's config.toml could not be read or understood: nothing was sent"]], 'the log says why, and nothing of the file');
    for (const platform of ['win32', 'linux']) assert.ok(!('unclear' in acp.adapterFor('codex', { find: () => '/u/codex', env: {}, readConfig, platform })));
  }
});

test('on Windows and Linux too: servers in every form are off, and a file that can\'t be understood is read by its lines, as before', () => {
  const off = (toml, platform) => {
    const agent = acp.adapterFor('codex', { find: () => '/u/codex', env: {}, readConfig: () => toml, platform });
    assert.deepEqual([agent.mode, agent.unclear, agent.env.CALL_MD_CODEX_ARGS], [undefined, undefined, acp.startArgs({ memories: false }, platform)], 'read-only mode as before: the question is sent');
    return JSON.parse(agent.env.CODEX_CONFIG);
  };
  const config = (...names) => ({ features: { apps: false, plugins: false, memories: false }, mcp_servers: Object.fromEntries(names.map((n) => [n, { enabled: false }])) });
  for (const platform of ['win32', 'linux']) {
    assert.deepEqual(off('mcp_servers.mail.command = "a"', platform), config('mail'), `${platform}: dotted`);
    assert.deepEqual(off('mcp_servers = { mail = { command = "a" }, chat = { url = "b" } }', platform), config('mail', 'chat'), `${platform}: inline`);
    assert.deepEqual(off('[mcp_servers.mail]\ncommand = "a"\n[mcp_servers]\nchat = { url = "b" }\nbroken = =', platform), config('mail', 'chat', 'broken'), `${platform}: not understood`);
  }
});

test('in the app, the adapter runs in Electron\'s utility process: stdin as messages, sent once it has started', async () => {
  const { EventEmitter } = require('events');
  const { PassThrough } = require('stream');
  const sent = [];
  let forked = null;
  const proc = Object.assign(new EventEmitter(), { pid: undefined, stdout: new PassThrough(), stderr: new PassThrough(), postMessage: (m) => sent.push(m), kill: () => proc.emit('exit', 0) });
  const fork = acp.utilityFork({ fork: (...a) => ((forked = a), proc) });
  const child = fork('/app/vendor/codex-acp/codex-acp.mjs', { cwd: '/call', env: { CODEX_PATH: '/u/codex' } });
  assert.equal(forked[0], acp.HOST);
  assert.deepEqual(forked[1], ['/app/vendor/codex-acp/codex-acp.mjs'], 'the adapter as an argument');
  assert.deepEqual(forked[2].env, { CODEX_PATH: '/u/codex', CALL_MD_ACP_ADAPTER: '/app/vendor/codex-acp/codex-acp.mjs' });
  assert.equal(forked[2].cwd, '/call');
  assert.deepEqual(forked[2].stdio, ['ignore', 'pipe', 'pipe']);
  child.stdin.write('{"a":1}\n');
  assert.deepEqual(sent, [], 'held until it has started');
  proc.emit('spawn');
  child.stdin.write('{"b":2}\n');
  child.stdin.end();
  assert.deepEqual(sent, ['{"a":1}\n', '{"b":2}\n', null]);
  let exited = false;
  child.on('exit', () => (exited = true));
  child.kill();
  assert.ok(exited);
  // ask() with a module agent goes through fork (here a stand-in that runs it with Node), and refuses without one.
  const dir = folder();
  const viaNode = (module, { cwd, env }) => require('child_process').spawn(process.execPath, [module], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const r = await acp.ask({ agent: { id: 'codex', name: 'Codex', module: FAKE, env: { FAKE_ACP: 'ok' } }, folder: dir, prompt: 'x', fork: viaNode });
  assert.equal(r.text, 'We agreed on $40 a seat.');
  assert.deepEqual(await acp.ask({ agent: { id: 'codex', module: FAKE, env: {} }, folder: dir, prompt: 'x' }), { ok: false, reason: 'failed' });
});

test('Windows short path: cmd gets the quotes as written (verbatim), and nothing waits for it', async () => {
  let call = null;
  const found = await acp.lookUpShortPath('C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\codex.exe', (file, args, opts, cb) => {
    call = { file, args, opts };
    cb(null, 'C:\\Users\\JANEDO~1\\AppData\\Roaming\\npm\\codex.exe\r\n');
  });
  assert.equal(call.file, 'cmd.exe');
  assert.deepEqual(call.args, ['/d', '/s', '/c', '"for %I in ("C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\codex.exe") do @echo %~sI"']);
  assert.equal(call.opts.windowsVerbatimArguments, true);
  assert.equal(found, null, 'a short path that isn\'t there (not on this computer) is none');
  const spaced = { platform: 'win32', find: () => 'C:\\Users\\Jane Doe\\codex.exe', exists: () => true, env: {} };
  assert.deepEqual(acp.adapterFor('codex', { ...spaced, shortPath: () => undefined }), { id: 'codex', reason: 'checking' }, 'while it is looked up');
});

test('Codex starts limited to reading its working folder: nothing else of the person\'s, no way out, no web', () => {
  const link = path.join(folder(), 'codex');
  const args = acp.folderOnlyArgs(link, 'callmd-x', { platform: 'darwin', realpath: (f) => (assert.equal(f, link), 'C:\\Program "x"\\codex.exe') });
  assert.ok(args.every((a, i) => (i % 2 ? a.includes('=') : a === '-c')));
  assert.deepEqual(args.filter((a) => a !== '-c'), [
    'default_permissions="callmd-x"',
    'permissions.callmd-x.filesystem={":minimal"="read","C:\\\\Program \\"x\\"\\\\codex.exe"="read",":tmpdir"="deny",":slash_tmp"="deny","/private/var/tmp"="deny",":workspace_roots"={"."="read"}}',
    'permissions.callmd-x.network.enabled=false',
    'approval_policy="never"',
    'approvals_reviewer="user"',
    'project_root_markers=[]',
    'shell_environment_policy.set.GIT_DIR="/dev/null/none"',
    'web_search="disabled"',
    'features.hooks=false',
    'features.memories=false',
    'notify=[]',
    'skills.include_instructions=false',
    'developer_instructions=""',
    'project_doc_max_bytes=0',
    'shell_environment_policy.inherit="core"',
    'shell_environment_policy.include_only=["PATH","HOME","SHELL","USER","LOGNAME","TMPDIR","TEMP","TMP","LANG","LC_*","GIT_DIR"]',
  ], 'only the folder and Codex\'s own file are readable, nothing is writable, and nothing else of the person\'s runs or goes along');
  assert.ok(acp.folderOnlyArgs('/no/such/codex', 'callmd-x').some((a) => a.includes('"/no/such/codex"="read"')));
});

test('"allow" rules the person saved in Codex don\'t lift the limit: the profile keeps a refused path', () => {
  // Codex runs a command such a rule allows (~/.codex/rules) without its sandbox, so also outside the folder, unless the
  // profile refuses a path. Checked with the real Codex 0.175.0 and 0.180.0; without the refused paths it read outside.
  const rules = acp.folderOnlyArgs('/u/codex', 'callmd-x').find((a) => a.startsWith('permissions.callmd-x.filesystem='));
  assert.match(rules, /":tmpdir"="deny"/);
  assert.match(rules, /":slash_tmp"="deny"/);
  assert.doesNotMatch(rules, /"write"/);
});

test('the question is sent only when Codex started in the folder-only mode, and no other mode is set after it', async () => {
  const dir = folder();
  const folderMode = acp.folderMode('callmd-x');
  const run = async (modes) => {
    const log = path.join(dir, `${modes.length}-${modes.at(-1).length}.json`);
    const agent = agentFor('ok', log, { mode: folderMode });
    const r = await acp.ask({ agent: { ...agent, env: { ...agent.env, FAKE_MODES: modes.join(',') } }, folder: dir, prompt: 'x' });
    return [r, seenBy(log).seen.map((s) => s.method)];
  };
  assert.deepEqual(await run(['read-only', 'agent', folderMode]), [{ ok: true, stopReason: 'end_turn', text: 'We agreed on $40 a seat.' }, ['initialize', 'session/new', 'session/prompt']]);
  // A session of its own for each question, so the mode is looked at before each one, also after one that was fine.
  for (const modes of [['read-only', 'agent'], [folderMode, 'read-only'], ['permission-profile:other']]) {
    assert.deepEqual(await run(modes), [{ ok: false, reason: 'no limit' }, ['initialize', 'session/new']], `${modes}: nothing is sent`);
  }
});

test('a working folder reached through a link: a limited Codex works in the real folder, another agent in the one given', async () => {
  const dir = folder();
  const real = path.join(dir, 'real');
  const link = path.join(dir, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link, 'junction');
  const mode = acp.folderMode('callmd-x');
  for (const limited of [true, false]) {
    const log = path.join(dir, `${limited}.json`);
    const agent = agentFor('ok', log, limited ? { mode } : {});
    const r = await acp.ask({ agent: { ...agent, env: { ...agent.env, ...(limited ? { FAKE_MODES: mode } : {}) } }, folder: link, prompt: 'x' });
    assert.equal(r.ok, true);
    assert.equal(seenBy(log).seen.find((m) => m.method === 'session/new').params.cwd, limited ? real : link);
  }
  assert.deepEqual(await acp.ask({ agent: agentFor('ok', null, { mode }), folder: path.join(dir, 'gone'), prompt: 'x' }), { ok: false, reason: 'failed' }, 'gone: nothing starts');
});

test('the host gives Codex its start settings, whichever way the adapter starts it, the vendored one too', async () => {
  const { spawn } = require('child_process');
  const preload = (name) => ['-r', path.join(__dirname, 'fixtures', name)];
  const start = async (adapter, count) => {
    const cwd = fs.realpathSync(folder());
    const env = { PATH: process.env.PATH, CODEX_PATH: '/u/bin/codex', CALL_MD_CODEX_ARGS: JSON.stringify(['-c', 'limit="on"']) };
    const child = spawn(process.execPath, [...preload('windows-stdin-preload.cjs'), ...preload('spawn-recorder.cjs'), acp.HOST, adapter], { cwd, stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env });
    const lines = [];
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 10000);
      require('readline').createInterface({ input: child.stdout }).on('line', (l) => {
        lines.push(JSON.parse(l));
        if (lines.length === count) resolve(clearTimeout(timer));
      });
    });
    child.kill();
    assert.ok(lines.every((l) => l.leftover === null), 'the setting itself isn\'t handed on');
    for (const l of lines) if (l.file === env.CODEX_PATH) assert.equal(l.cwd, cwd, 'Codex starts in the host working folder');
    return lines.map((l) => [l.file, l.args]);
  };
  const limited = ['-c', 'limit="on"', 'app-server'];
  assert.deepEqual(await start(path.join(__dirname, 'fixtures', 'fake-starter.mjs'), 4), [
    ['/u/bin/codex', [...limited, '-c', 'x=1']], ['/u/bin/codex', limited], ['/u/bin/codex', ['--version']], ['/u/bin/other', ['app-server']],
  ]);
  assert.deepEqual(await start(acp.CODEX_ADAPTER, 1), [['/u/bin/codex', limited]]);
});

test('Codex starts in read-only mode for everything Call.md asks it', async () => {
  const { spawn } = require('child_process');
  const preload = (name) => ['-r', path.join(__dirname, 'fixtures', name)];
  const fork = (adapter, { cwd, env }) => {
    const child = spawn(process.execPath, [...preload('windows-stdin-preload.cjs'), ...preload('fake-codex.cjs'), acp.HOST, adapter], { cwd, env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    return { stdout: child.stdout, stderr: child.stderr, stdin: { write: (t) => child.stdio[3].write(t), end: () => child.stdio[3].end() }, on: (n, f) => child.on(n, f), kill: () => child.kill() };
  };
  // The meetings job keeps the person's own tools; a summary and the meetings job have no commands.
  const USES = { chat: {}, summary: { noCommands: true }, meetings: { ownTools: true } };
  const OFF = { chat: ['apps', 'memories', 'plugins'], summary: ['apps', 'hooks', 'memories', 'plugins', 'shell_tool', 'view_image'], meetings: ['hooks', 'memories', 'shell_tool', 'view_image'] };
  const OFF_AT_START = { chat: ['memories'], summary: OFF.meetings, meetings: OFF.meetings };
  // Settings for the adapter in the person's own environment are never used.
  const CODEX_CONFIG = JSON.stringify({ sandbox_mode: 'danger-full-access', features: { shell_tool: true, hooks: true, memories: true } });
  const run = async (platform, use, names) => {
    const dir = folder();
    const log = path.join(dir, 'codex.jsonl'), logs = [];
    const agent = acp.adapterFor('codex', { find: () => codexIn(dir), env: {}, readConfig: () => '', platform, ...USES[use] });
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || '', HOME: dir, USERPROFILE: dir, CODEX_HOME: dir, CODEX_CONFIG, FAKE_CODEX_LOG: log, FAKE_CODEX_NAMES: names };
    const r = await acp.ask({ agent, folder: dir, prompt: 'THE QUESTION', fork, env, limitMs: 20000, log: (...a) => logs.push(a) });
    const what = `${platform}, ${use}, names ${names}`;
    assert.equal(r.ok, true, `${what}: ${JSON.stringify([r, logs.at(-1)])}`);
    const seen = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const limited = agent.mode ? agent.mode.replace('permission-profile:', '') : 'read-only';
    const sessions = seen.filter((x) => x.session);
    for (const s of sessions) assert.deepEqual([s.sandbox, s.approval, s.reviewer], [limited, 'never', 'user'], `${what}: session ${s.session}`);
    // cwd_relative_turn_diffs: the adapter's own, always off.
    const off = agent.mode && use === 'chat' ? [...OFF.chat, 'hooks'] : OFF[use];
    assert.deepEqual(sessions[0].off, [...off, 'cwd_relative_turn_diffs'].sort(), `${what}: chat keeps the command tool it reads the call with`);
    for (const s of sessions.slice(1)) for (const name of OFF_AT_START[use]) assert.ok(s.off.includes(name), `${what}: ${name} in session ${s.session}`);
    for (const t of seen.filter((x) => x.turn)) assert.deepEqual([t.sandbox, t.reviewer], [limited, 'user'], `${what}: question in ${t.turn}`);
    return { turns: seen.filter((x) => x.turn).map((t) => t.text), named: seen.filter((x) => x.named).map((x) => x.name) };
  };
  for (const platform of ['darwin', 'win32', 'linux']) {
    for (const use of Object.keys(USES)) {
      assert.deepEqual(await run(platform, use, 'taken'), { turns: ['THE QUESTION'], named: ['Call.md'] }, 'one session, with Call.md\'s name');
    }
  }
  // A Codex that takes no name: read-only too.
  for (const use of Object.keys(USES)) assert.equal((await run('linux', use, 'refused')).turns.length, 2);
});

test('a summary is asked for without commands; chat keeps them, since it reads the call\'s files', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const asked = (name) => main.match(new RegExp(`\nfunction ${name}\\([\\s\\S]*?\n\\}`))[0].match(/acp\.adapterFor\(.*?\)/g);
  assert.deepEqual(asked('codexSummaryText'), ["acp.adapterFor('codex', { noCommands: true })"]);
  assert.deepEqual(asked('askCodexAboutCall'), ["acp.adapterFor('codex', { reads: call })"]);
});

test('the vendored adapter is the reviewed file: SHA-256, version and licence as its README says', () => {
  const crypto = require('crypto');
  const dir = path.dirname(acp.CODEX_ADAPTER);
  const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
  // A changed file fails here: the hash of what ships has to be the one the README records.
  const named = (readme.match(/SHA-256 of `codex-acp\.mjs`: `([0-9a-f]{64})`/) || [])[1];
  assert.ok(named, 'the README records a SHA-256');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(acp.CODEX_ADAPTER)).digest('hex');
  assert.equal(sha, named, 'vendor/codex-acp/codex-acp.mjs is not the file its README describes');
  assert.match(readme, /@agentclientprotocol\/codex-acp`\]\([^)]+\) 2\.13\.0/);
  assert.match(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8'), /Apache License[\s\S]*Version 2\.0/);
});

test('finding the person\'s codex on each system, shared with the meetings job (lib/agent-programs.js)', () => {
  const P = require('../lib/agent-programs');
  assert.equal(acp.findProgram, P.findProgram);
  const win = { platform: 'win32', home: 'C:\\Users\\a', env: { PATH: 'C:\\Tools', APPDATA: 'C:\\Users\\a\\AppData\\Roaming' } };
  assert.equal(P.findProgram('codex', { ...win, exists: (f) => f === path.join('C:\\Tools', 'codex.exe') }), path.join('C:\\Tools', 'codex.exe'));
  // npm's codex.cmd: its real codex.exe, where @openai/codex's launcher finds it; a .cmd alone is passed over.
  const npm = path.join('C:\\Users\\a\\AppData\\Roaming', 'npm');
  const exe = path.join(npm, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  assert.equal(P.findProgram('codex', { ...win, arch: 'x64', exists: (f) => f === path.join(npm, 'codex.cmd') || f === exe }), exe);
  const hoisted = path.join(npm, 'node_modules', '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe');
  assert.equal(P.findProgram('codex', { ...win, arch: 'arm64', exists: (f) => f === path.join(npm, 'codex.cmd') || f === hoisted }), hoisted);
  assert.equal(P.findProgram('codex', { ...win, exists: (f) => f === path.join(npm, 'codex.cmd') }), null, 'never a .cmd: it can\'t run without a shell');
  assert.equal(P.findProgram('codex', { platform: 'linux', home: '/home/a', env: { PATH: '' }, exists: (f) => f === '/usr/local/bin/codex' }), '/usr/local/bin/codex');
  assert.equal(P.findProgram('codex', { platform: 'darwin', home: '/Users/a', env: { PATH: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin' }, exists: () => true }), path.join('/Users/a', '.local', 'bin', 'codex'), 'never the ChatGPT app\'s copy');
  assert.equal(P.findProgram('other', { exists: () => true }), null);
});

test('the host says why it stops: one "acp-host: <stage>" line on stderr and an exit code per stage', () => {
  const { spawnSync } = require('child_process');
  const run = (args, env = {}) => spawnSync(process.execPath, [acp.HOST, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env }, timeout: 10000 });
  const none = run([]);
  assert.equal(none.status, 64);
  assert.match(none.stderr, /^acp-host: argument: Error: no adapter path/m);
  // Plain Node has no parent port: as far as a host gets outside Electron's utility process.
  const port = run([FAKE.replace(/\.cjs$/, '.cjs')]);
  assert.equal(port.status, 66);
  assert.match(port.stderr, /^acp-host: port: Error: no parent port/m);
  assert.equal(run([], { CALL_MD_ACP_ADAPTER: FAKE }).status, 66, 'the environment as a fallback');
});

test('a failed session logs how far it got, its exit code and its error line, never more', async () => {
  const logs = [];
  const r = await acp.ask({ agent: agentFor('crash'), folder: folder(), prompt: 'SECRET', log: (...a) => logs.push(a) });
  assert.deepEqual([r.ok, r.reason], [false, 'failed']);
  const [level, msg, fields] = logs.at(-1);
  assert.deepEqual([level, msg], ['warn', 'ACP session ended']);
  assert.equal(fields.stage, 'answering');
  assert.equal(fields.exitCode, 3);
  assert.doesNotMatch(JSON.stringify(logs), /SECRET/);
  const home = require('os').homedir();
  assert.equal(acp.hostError('noise\nacp-host: load: Error: Cannot find module x\nmore'), 'acp-host: load: Error: Cannot find module x');
  assert.equal(acp.hostError(`Hello, here is the answer\nError: ENOENT: no such file, open '${home}/x'`), "Error: ENOENT: no such file, open '~/x'", 'an error line only, home taken out');
  assert.equal(acp.hostError('We agreed on $40 a seat.'), null, 'never an answer');
  assert.equal(acp.hostError(`acp-host: x: ${'y'.repeat(500)}`).length, 200);
});

test('the meetings job keeps the person\'s own connectors (its calendar is read through one); an answer has them off', () => {
  const find = () => '/u/codex';
  const own = acp.adapterFor('codex', { find, env: {}, ownTools: true });
  assert.deepEqual(own.env, { CODEX_PATH: '/u/codex', CODEX_CONFIG: JSON.stringify({ features: acp.NO_COMMANDS }), CALL_MD_CODEX_ARGS: acp.startArgs(acp.NO_COMMANDS), INITIAL_AGENT_MODE: '' }, 'read-only from the start, and nothing in CODEX_CONFIG turning them off');
  assert.equal(own.mode, undefined, 'and stays in read-only mode');
  assert.ok(acp.adapterFor('codex', { find, env: {}, readConfig: () => '' }).env.CODEX_CONFIG);
});

test('each permission asked for is refused and counted in the log, never named', async () => {
  const logs = [];
  await acp.ask({ agent: agentFor('write'), folder: folder(), prompt: 'x', log: (...a) => logs.push(a) });
  assert.equal(logs.at(-1)[2].refused, 1);
});

test('ending an adapter ends everything it started at once: its descendants, or taskkill /T on Windows', async () => {
  const killed = [];
  const proc = { pid: 10, kill: () => killed.push('proc') };
  const tree = { 10: '11\n12\n', 11: '13\n' };
  const find = (pid) => acp.descendants(pid, { run: (f, args) => { if (!tree[args[1]]) throw new Error('none'); return tree[args[1]]; } });
  assert.deepEqual(find(10), [11, 12, 13]);
  acp.endTree(proc, { platform: 'darwin', find, kill: (pid, sig) => killed.push([pid, sig]) });
  assert.deepEqual(killed, [[13, 'SIGKILL'], [12, 'SIGKILL'], [11, 'SIGKILL'], 'proc'], 'deepest first, then the process');
  killed.length = 0;
  const ran = [];
  acp.endTree(proc, { platform: 'win32', run: (f, a) => ran.push([f, a]) });
  assert.deepEqual(ran, [['taskkill', ['/PID', '10', '/T', '/F']]]);
  assert.deepEqual(killed, ['proc']);
  if (process.platform === 'win32') return;
  // For real: a shell and the program it started.
  const { spawn } = require('child_process');
  const sh = spawn('/bin/sh', ['-c', 'sleep 60 & wait'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 200));
  const kids = acp.descendants(sh.pid);
  assert.equal(kids.length, 1);
  acp.endTree(sh);
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(kids[0], 0), 'the program it started is gone');
});

test('Windows: with process.stdin fixed as Electron fixes it there, the host still feeds the adapter (a stand-in process)', async () => {
  const { spawn } = require('child_process');
  const readline = require('readline');
  const preload = path.join(__dirname, 'fixtures', 'windows-stdin-preload.cjs');
  const child = spawn(process.execPath, ['-r', preload, acp.HOST, FAKE], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, FAKE_ACP: 'ok' } });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  const reply = new Promise((resolve) => readline.createInterface({ input: child.stdout }).on('line', (l) => resolve(JSON.parse(l))));
  child.stdio[3].write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`);
  const r = await Promise.race([reply, new Promise((res) => setTimeout(() => res(null), 5000))]);
  child.kill();
  assert.ok(r, `the adapter answered (${err.trim()})`);
  assert.equal(r.id, 1);
  assert.equal(r.result.protocolVersion, 1);
  assert.doesNotMatch(err, /acp-host:/, 'no stage failed');
});

test('a provider\'s error never shows as the answer: the half answer goes, the log keeps one cleaned line', async () => {
  const events = [];
  const logs = [];
  const on = { onText: (t) => events.push(['text', t]), onReset: () => events.push(['reset']), log: (...a) => logs.push(a) };
  const r = await acp.ask({ agent: agentFor('provider-error'), folder: folder(), prompt: 'x', ...on });
  assert.deepEqual([r.ok, r.reason], [false, 'failed']);
  assert.doesNotMatch(JSON.stringify(events), /401|Unauthorized|sk-proj|cf-ray|req_/, 'none of it reaches the page');
  const fields = logs.at(-1)[2];
  assert.equal(fields.agentError, 'unexpected status 401 Unauthorized: Incorrect API key provided: [key], cf-ray [id], request id [id]');
  // Authentication required when the prompt is sent: signed out, as before any answer.
  const auth = await acp.ask({ agent: agentFor('auth-at-prompt'), folder: folder(), prompt: 'x', onReset: () => events.push(['reset']) });
  assert.deepEqual([auth.ok, auth.reason], [false, 'signed out']);
  assert.equal(acp.cleanAgentError('Bearer abc.def x-request-id: 9f8e'), 'Bearer [token] x-request-id [id]');
  assert.equal(acp.cleanAgentError(''), null);
});

test('Codex names its messages from the start: only an adapter\'s error and a turn that "ended well" is a failure, never an answer', async () => {
  const events = [];
  const logs = [];
  const r = await acp.ask({ agent: agentFor('error-only', null, { namesMessages: true }), folder: folder(), prompt: 'x', onText: (t) => events.push(t), onReset: () => events.push('reset'), log: (...a) => logs.push(a) });
  assert.deepEqual([r.ok, r.reason], [false, 'limit'], 'a quota in its words: the usage limit, so the meta line says to try later');
  assert.equal(acp.failureFromWords('stream disconnected before completion: error sending request'), 'offline');
  assert.equal(acp.failureFromWords('unexpected status 401 Unauthorized'), 'failed');
  assert.deepEqual(events, [], 'nothing shown');
  assert.equal(logs.at(-1)[2].agentError, 'You exceeded your current quota, please check your plan and billing details. request id [id]');
  // An agent that never names its messages: the same words are its answer, shown when the turn ends.
  const plain = await acp.ask({ agent: agentFor('error-only'), folder: folder(), prompt: 'x' });
  assert.equal(plain.ok, true);
  assert.equal(acp.AGENTS.find((a) => a.id === 'codex').namesMessages, true);
  assert.equal(acp.adapterFor('codex', { find: () => '/u/codex', env: {}, readConfig: () => '' }).namesMessages, true);
  assert.equal(acp.adapterFor('codex', { find: () => '/u/codex', env: {}, ownTools: true }).namesMessages, true);
});

test('ask resolves only once the adapter has exited (Windows can\'t remove a folder it still works in); endTree waits for taskkill', async () => {
  let child = null;
  const spawn = (...a) => (child = require('child_process').spawn(...a));
  const r = await acp.ask({ agent: agentFor('ok'), folder: folder(), prompt: 'x', spawn });
  assert.equal(r.ok, true);
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'the adapter had exited when ask resolved');
  let done = null;
  const ended = acp.endTree({ pid: 7, kill: () => {} }, { platform: 'win32', run: (f, a, o, cb) => (done = cb) });
  let resolved = false;
  ended.then(() => (resolved = true));
  await new Promise((r2) => setImmediate(r2));
  assert.equal(resolved, false, 'waits for taskkill');
  done();
  await ended;
  assert.equal(resolved, true);
});

test('nothing installed, on every system: no Codex or Claude Code is found, and a development run can stand for that', () => {
  const nothing = () => false;
  for (const platform of ['darwin', 'win32', 'linux']) {
    const env = platform === 'win32' ? { PATH: 'C:\\Windows', APPDATA: 'C:\\Users\\a\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' } : { PATH: '/usr/bin' };
    for (const id of ['codex', 'claude']) assert.equal(acp.findProgram(id, { platform, home: '/home/a', env, exists: nothing }), null, `${platform} ${id}`);
  }
  const there = (f) => f === '/Users/a/.local/bin/codex';
  assert.equal(acp.findProgram('codex', { platform: 'darwin', home: '/Users/a', env: { PATH: '', CALL_MD_DEV: '1', CALL_MD_AGENT_PROGRAMS: '' }, exists: there }), null, 'none, as the app checks ask');
  assert.equal(acp.findProgram('codex', { platform: 'darwin', home: '/Users/a', env: { PATH: '', CALL_MD_DEV: '1', CALL_MD_AGENT_PROGRAMS: 'codex' }, exists: there }), '/Users/a/.local/bin/codex');
  assert.equal(acp.findProgram('codex', { platform: 'darwin', home: '/Users/a', env: { PATH: '', CALL_MD_AGENT_PROGRAMS: '' }, exists: there }), '/Users/a/.local/bin/codex', 'only in development');
});

test('Codex looks for a project only in the folder it starts in, wherever Call.md starts it', () => {
  const options = { find: () => '/u/codex', env: {}, readConfig: () => '' };
  for (const platform of ['darwin', 'win32', 'linux']) for (const o of [{}, { noCommands: true }, { ownTools: true }]) {
    const args = JSON.parse(acp.adapterFor('codex', { ...options, ...o, platform }).env.CALL_MD_CODEX_ARGS);
    assert.equal(args.filter((a, i) => args[i - 1] === '-c' && a === 'project_root_markers=[]').length, 1, `${platform} ${JSON.stringify(o)}`);
  }
});

test('on Windows Codex\'s commands take programs from the PATH only, wherever Call.md starts it', () => {
  const options = { find: () => '/u/codex', env: {}, readConfig: () => '' };
  for (const platform of ['darwin', 'win32', 'linux']) for (const o of [{}, { noCommands: true }, { ownTools: true }]) {
    const args = JSON.parse(acp.adapterFor('codex', { ...options, ...o, platform }).env.CALL_MD_CODEX_ARGS);
    assert.equal(args.filter((a, i) => args[i - 1] === '-c' && a === 'shell_environment_policy.set.NoDefaultCurrentDirectoryInExePath="1"').length, platform === 'win32' ? 1 : 0, `${platform} ${JSON.stringify(o)}`);
  }
});

test('Codex\'s commands use no git repository, wherever Call.md starts it', () => {
  const options = { find: () => '/u/codex', env: {}, readConfig: () => '' };
  for (const [platform, none] of [['darwin', '/dev/null/none'], ['win32', `${process.execPath}\\none`], ['linux', '/dev/null/none']]) for (const o of [{}, { noCommands: true }, { ownTools: true }]) {
    const args = JSON.parse(acp.adapterFor('codex', { ...options, ...o, platform }).env.CALL_MD_CODEX_ARGS);
    assert.deepEqual(args.filter((a, i) => args[i - 1] === '-c' && a.startsWith('shell_environment_policy.set.GIT_DIR=')), [`shell_environment_policy.set.GIT_DIR=${JSON.stringify(none)}`], `${platform} ${JSON.stringify(o)}`);
  }
});

test('the call is a separate read-only path in the Codex profile', () => {
  const reads = '/calls/a "b"';
  const options = { platform: 'darwin', find: () => '/u/codex', env: {}, readConfig: () => '' };
  const rules = (extra) => JSON.parse(acp.adapterFor('codex', { ...options, ...extra }).env.CALL_MD_CODEX_ARGS)
    .find((arg) => arg.includes('.filesystem=')).split('.filesystem=')[1];
  const permission = JSON.stringify(reads) + '="read",';
  assert.ok(rules({ reads }).includes(permission), 'the call can be read');
  assert.equal(rules({ reads }).replace(permission, ''), rules({ noCommands: true }), 'a summary has no access to the call folder');
});

test('Codex streams the reply for the current question', async (t) => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const outcome of ['answer', 'declined', 'timeout', 'other profile', 'cancel']) {
    const sent = [], shown = [];
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = { write: (line) => sent.push(JSON.parse(line)) };
    child.kill = () => child.emit('exit', 0);
    const send = (msg) => child.stdout.write(JSON.stringify(msg) + '\n');
    const chunk = (text, sessionId = 'current') => send({
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text } } },
    });
    const reply = async (method, result = {}, error) => {
      assert.equal(sent.at(-1).method, method, outcome);
      send({ id: sent.at(-1).id, result, error });
      await new Promise((resolve) => setImmediate(resolve));
    };
    const ctl = new AbortController();
    const agent = { id: 'codex', module: FAKE, namesMessages: true };
    if (outcome === 'other profile') agent.mode = acp.folderMode('chosen');
    const turn = acp.ask({
      agent, fork: () => child, folder: folder(), prompt: 'Question', signal: ctl.signal, limitMs: 1000,
      onText: (piece) => shown.push(piece), onReset: () => shown.push('reset'),
    });
    await reply('initialize');
    chunk('Opening\n');
    await reply('session/new', { sessionId: 'current', modes: { currentModeId: 'default', availableModes: [{ id: 'read-only' }] } });
    chunk('Preparing\n');
    assert.deepEqual(shown, [], 'before the question');
    if (outcome === 'other profile') {
      assert.equal((await turn).reason, 'no limit');
    } else if (outcome === 'declined') {
      await reply('session/set_mode', null, { code: -1 });
      assert.equal((await turn).reason, 'failed');
    } else if (outcome === 'timeout') {
      t.mock.timers.tick(1000);
      chunk('Later\n');
      t.mock.timers.tick(5000);
      assert.equal((await turn).reason, 'timeout');
    } else {
      await reply('session/set_mode');
      chunk('Naming\n');
      chunk('Held');
      await reply('session/set_title');
      assert.deepEqual(shown, [], 'before the prompt');
      assert.equal(sent.at(-1).method, 'session/prompt');
      chunk('Other\n', 'other');
      if (outcome === 'cancel') {
        ctl.abort();
        chunk('Later\n');
        t.mock.timers.tick(5000);
        assert.equal((await turn).reason, 'cancelled');
      } else {
        chunk('Here\n');
        assert.deepEqual(shown, ['Here\n'], 'current reply streams');
        const end = reply('session/prompt', { stopReason: 'end_turn' });
        chunk('After\n');
        await end;
        assert.equal((await turn).text, 'Here\n', 'completed reply');
      }
    }
    assert.equal(sent.filter((m) => m.method === 'session/prompt').length, ['answer', 'cancel'].includes(outcome) ? 1 : 0, outcome);
    assert.deepEqual(shown, outcome === 'answer' ? ['Here\n'] : [], outcome);
    child.stdout.end();
  }
});
