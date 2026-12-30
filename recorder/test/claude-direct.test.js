'use strict';

// Claude Code on this computer (lib/claude-direct.js), against a stand-in `claude` (fixtures/fake-claude.cjs): read
// only and only the call's folder, the person's MCP servers off, streamed with the same rules as Codex's answers, every error kept off the page.

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn: spawnProcess } = require('child_process');
const C = require('../lib/claude-direct');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.cjs');
const folder = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-claude-')));
const agent = { id: 'claude', name: 'Claude', file: 'claude' };
const viaNode = (mode, extra = {}) => (file, args, opts) => spawnProcess(process.execPath, [FAKE, ...args], { ...opts, env: { ...opts.env, FAKE_CLAUDE: mode, ...extra } });

const VERSION = '2.1.295'; // the oldest an answer uses

test('the person\'s own claude, read only: just the reading tools in the folder it runs in, their settings and MCP servers off, nothing saved', () => {
  const a = C.answerArgs('Q');
  const after = (name) => a[a.indexOf(name) + 1];
  assert.deepEqual(a.slice(0, 2), ['-p', 'Q']);
  assert.ok(a.includes('--restricted') && a.includes('--safe-mode'));
  assert.equal(after('--tools'), 'Read,Grep,Glob');
  assert.equal(after('--permission-mode'), 'dontAsk');
  assert.equal(after('--disallowedTools'), 'mcp__*');
  for (const wider of ['--allowedTools', '--add-dir', '--settings', '--dangerously-skip-permissions']) assert.ok(!a.includes(wider), wider);
  assert.ok(a.includes('--strict-mcp-config'));
  assert.equal(after('--mcp-config'), '{"mcpServers":{}}');
  assert.ok(a.includes('--no-session-persistence'));
  assert.ok(a.includes('--include-partial-messages'));
});

test('an answer reads the call\'s folder and nothing outside it, a link that leads out included', async () => {
  const root = folder();
  const call = path.join(root, 'call');
  for (const [dir, words] of [[call, 'the transcript'], [path.join(root, 'outside'), 'OUTSIDE'], [path.join(root, 'call-2'), 'ANOTHER CALL']]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'transcript.md'), words);
  }
  // A junction needs no rights on Windows.
  fs.symlinkSync(path.join(root, 'outside'), path.join(call, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const work = folder();
  const files = ['transcript.md', '../outside/transcript.md', '../call-2/transcript.md', 'link/transcript.md'].map((name) => path.resolve(call, name));
  const spawn = viaNode('read', { FAKE_CLAUDE_READ: JSON.stringify(files) });
  const r = await C.ask({ agent, version: VERSION, folder: work, reads: call, prompt: 'x', spawn });
  assert.deepEqual([r.ok, r.text.split('\n')], [true, ['the transcript', 'refused', 'refused', 'refused']]);
  // The stand-in does read them without the limit, so the test would notice its loss.
  const without = (file, args, opts) => spawn(file, args.filter((x) => x !== '--restricted'), opts);
  assert.match((await C.ask({ agent, version: VERSION, folder: work, reads: call, prompt: 'x', spawn: without })).text, /OUTSIDE\nANOTHER CALL\nOUTSIDE/);
});

test('a Claude Code that is too old, or whose version can\'t be read, is never asked', async () => {
  let started = 0;
  const spawn = (...a) => ((started += 1), viaNode('ok')(...a));
  for (const [version, reason] of [['2.1.294', 'needs update'], ['2.0.0', 'needs update'], [null, 'failed']]) {
    assert.deepEqual(await C.ask({ agent, version, folder: folder(), prompt: 'x', spawn }), { ok: false, reason }, String(version));
  }
  assert.equal(started, 0);
  // It said it was new enough, yet doesn't know the option: it ran nothing, and it isn't tried again with fewer limits.
  const runs = [];
  const old = (file, args, opts) => (runs.push(args), viaNode('old')(file, args, opts));
  assert.deepEqual(await C.ask({ agent, version: VERSION, folder: folder(), prompt: 'x', spawn: old }), { ok: false, reason: 'needs update' });
  assert.equal(runs.length, 1);
  assert.ok(runs[0].includes('--restricted'));
});

test('a provider, proxy or key helper in the person\'s settings: a failed answer says so, and nothing of the setting is logged', async () => {
  const dir = folder();
  const env = { ...process.env, CLAUDE_CONFIG_DIR: dir };
  const save = (v) => fs.writeFileSync(path.join(dir, 'settings.json'), typeof v === 'string' ? v : JSON.stringify(v));
  assert.equal(C.ownConnection(env), false, 'no file');
  for (const s of [{ apiKeyHelper: '/made-up/helper' }, { env: { ANTHROPIC_BASE_URL: 'https://made-up.example' } }, { env: { HTTPS_PROXY: 'http://made-up.example' } }, { env: { CLAUDE_CODE_USE_BEDROCK: '1' } }, { env: { CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '1' } }, { env: { CLAUDE_CODE_CERT_STORE: 'system' } }, { env: { ANTHROPIC_PROFILE: 'made-up' } }, { env: { ANTHROPIC_FEDERATION_RULE_ID: 'made-up' } }]) {
    save(s);
    assert.equal(C.ownConnection(env), true, JSON.stringify(s));
  }
  for (const s of ['broken {', 'null']) {
    save(s);
    assert.equal(C.ownConnection(env), null, `can't tell: ${s}`);
    assert.equal((await C.ask({ agent, version: VERSION, folder: folder(), prompt: 'x', spawn: viaNode('auth'), env })).reason, 'signed out', 'not claimed');
  }
  for (const s of [{}, { model: 'opus', env: { CLAUDE_CODE_USE_BEDROCK: '0', EDITOR: 'vi' } }, { env: { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' } }]) {
    save(s);
    assert.equal(C.ownConnection(env), false, JSON.stringify(s));
  }
  save(`\uFEFF${JSON.stringify({ apiKeyHelper: '/made-up/helper' })}`);
  const logs = [];
  const ask = (mode, more = {}) => C.ask({ agent, version: VERSION, folder: folder(), prompt: 'x', spawn: viaNode(mode), env, log: (...a) => logs.push(a), ...more });
  for (const mode of ['auth', 'offline', 'crash']) assert.equal((await ask(mode)).reason, 'own settings', mode);
  assert.equal((await ask('limit')).reason, 'limit', 'Claude was reached');
  assert.equal((await ask('ok')).ok, true, 'an answer that works says nothing of it');
  // Claude was reached, though only a tool ran so far: too slow, not the settings. Never reached: the settings.
  assert.equal((await ask('reading', { limitMs: 2500 })).reason, 'timeout');
  assert.equal((await ask('silent', { limitMs: 1000 })).reason, 'own settings');
  assert.doesNotMatch(JSON.stringify(logs), /made-up|helper/i);
});

test('each use of Claude Code has its own switch', () => {
  // The four switches: on as shipped (2.0.10), each its own; a one-line change turns one off.
  assert.deepEqual([C.CLAUDE_MEETINGS, C.CLAUDE_MCP_CHECK, C.CLAUDE_ANSWERS, C.CLAUDE_SUMMARY], [true, true, true, true]);
  assert.deepEqual(C.claudeFlags({}), { meetings: true, mcpCheck: true, answers: true, summary: true });
  assert.equal(C.claudeHere({}), true, 'on: the Claude Code card');
  const none = { meetings: false, mcpCheck: false, answers: false, summary: false };
  assert.deepEqual(C.claudeFlags({}, none), none, 'shipped off');
  assert.equal(C.claudeFlags({}, { ...none, meetings: true }).meetings, true);
  const off = (k) => ({ CALL_MD_DEV: '1', [k]: '0' });
  assert.deepEqual(C.claudeFlags(off('CALL_MD_CLAUDE_MEETINGS')), { meetings: false, mcpCheck: true, answers: true, summary: true }, 'one off in development');
  assert.deepEqual(C.claudeFlags(off('CALL_MD_CLAUDE_SUMMARY')), { meetings: true, mcpCheck: true, answers: true, summary: false });
  assert.deepEqual(C.claudeFlags({ CALL_MD_CLAUDE_MEETINGS: '0' }), C.claudeFlags({}), 'never outside development');
  const summaryOnly = { CALL_MD_DEV: '1', CALL_MD_CLAUDE_MEETINGS: '0', CALL_MD_CLAUDE_MCP_CHECK: '0', CALL_MD_CLAUDE_ANSWERS: '0' };
  assert.equal(C.claudeHere(summaryOnly), false, 'summaries alone never start background card checks');
  assert.deepEqual(C.claudeFlags({ CALL_MD_DEV: '1', CALL_MD_CLAUDE_MEETINGS: '1' }, none), { meetings: true, mcpCheck: false, answers: false, summary: false }, 'on, one at a time, in development');
});

test('an answer streams; what came before a tool was progress and goes; separate messages are paragraphs', async () => {
  const pieces = [];
  const resets = [];
  const r = await C.ask({ agent, version: VERSION, folder: folder(), prompt: 'x', spawn: viaNode('ok'), onText: (t) => pieces.push(t), onReset: () => resets.push(1) });
  assert.deepEqual([r.ok, r.text], [true, 'We agreed on $40 a seat (0:12).\n\nNext: send the contract.']);
  assert.doesNotMatch(pieces.join(''), /read the transcript/, 'the progress line never showed');
  assert.deepEqual(resets, [], 'held back, so nothing to take back');
});

test('errors never show: signed out, a usage limit, a crash; each a reason for the meta line, the log keeps one clean line', async () => {
  for (const [mode, reason] of [['auth', 'signed out'], ['limit', 'limit'], ['crash', 'failed']]) {
    const pieces = [];
    const logs = [];
    const r = await C.ask({ agent, version: VERSION, folder: folder(), prompt: 'x', spawn: viaNode(mode), onText: (t) => pieces.push(t), log: (...a) => logs.push(a) });
    assert.deepEqual([r.ok, r.reason], [false, reason], mode);
    assert.deepEqual(pieces, [], `${mode}: nothing shown`);
    assert.equal(logs.at(-1)[1], 'Claude answer ended');
  }
  assert.equal(C.reasonOf('Invalid API key · Please run /login'), 'signed out');
  assert.equal(C.reasonOf('fetch failed: ECONNREFUSED'), 'offline');
  assert.equal(C.cleanError('Invalid key sk-ant-api03-abcdef123456 request id req_abc123456'), 'Invalid key [key] [id]');
});

test('Stop ends Claude at once; one answer at a time; never during a recording; not on this computer', async () => {
  const ctl = new AbortController();
  let killed = 0;
  const p = C.ask({ agent, version: VERSION, folder: folder(), prompt: 'x', spawn: viaNode('slow'), signal: ctl.signal, kill: (c) => ((killed += 1), c.kill('SIGKILL')) });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(await C.ask({ agent, version: VERSION, folder: folder(), prompt: 'y', spawn: viaNode('ok') }), { ok: false, reason: 'busy' });
  ctl.abort();
  const r = await p;
  assert.deepEqual([r.ok, r.reason, killed], [false, 'cancelled', 1]);
  assert.deepEqual(await C.ask({ agent, version: VERSION, folder: folder(), prompt: 'x', spawn: viaNode('ok'), recording: () => true }), { ok: false, reason: 'recording' });
  assert.deepEqual(await C.ask({ agent: { id: 'claude', reason: 'not found' }, folder: folder(), prompt: 'x' }), { ok: false, reason: 'not found' });
  const late = await C.ask({ agent, version: VERSION, folder: folder(), prompt: 'x', spawn: viaNode('slow'), limitMs: 150 });
  assert.equal(late.reason, 'timeout');
});

test('its card: signed in and its version, from claude auth status and claude --version', async () => {
  const run = (mode) => (file, args, opts, cb) => require('child_process').execFile(process.execPath, [FAKE, ...args], { ...opts, env: { ...process.env, FAKE_CLAUDE: mode } }, cb);
  assert.deepEqual(await C.check('claude', { run: run('ok') }), { signedIn: 'in', version: '2.1.346', account: null });
  assert.deepEqual(await C.check('claude', { run: run('auth') }), { signedIn: 'out', version: '2.1.346', account: null });
  assert.equal(C.loginFromAuthStatus(null, '{"loggedIn":false}'), 'out');
  assert.equal(C.loginFromAuthStatus(null, 'garbled'), null);
});

test('a failed or timed out version command gives no version and no question is sent', async () => {
  for (const error of [Object.assign(new Error('failed'), { code: 1 }), Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' })]) {
    const run = (file, args, opts, cb) => args[0] === '--version' ? cb(error, '2.1.346') : cb(null, '{"loggedIn":true}');
    const { signedIn, version } = await C.check('claude', { run });
    assert.equal(signedIn, 'in');
    assert.equal(version, null, 'discard version on command failure');
    let starts = 0;
    const result = await C.ask({ agent, version, folder: folder(), prompt: 'x', spawn() { starts++; throw new Error('unexpected start'); } });
    assert.equal(result.ok, false);
    assert.equal(starts, 0);
  }
});

test('a summary from Claude Code: the prompt on stdin, no tools at all, no MCP, nothing saved, in an empty folder of its own that goes', async () => {
  const a = C.completeArgs();
  assert.equal(a[0], '-p');
  assert.equal(a.length > 1 && a[1], '--output-format');
  assert.equal(a[a.indexOf('--output-format') + 1], 'json');
  assert.equal(a[a.indexOf('--model') + 1], 'sonnet');
  assert.ok(!a.includes('--allowedTools'), 'no tool allowed');
  assert.ok(a.includes('--safe-mode'));
  assert.equal(a[a.indexOf('--tools') + 1], '');
  assert.equal(a[a.indexOf('--disallowedTools') + 1], 'mcp__*');
  assert.equal(a[a.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.ok(a.includes('--strict-mcp-config') && a.includes('--no-session-persistence'));

  const tmp = folder();
  const stdin = path.join(tmp, 'stdin.txt');
  const prompt = `Transcript lines ${'x'.repeat(100000)}`; // longer than a Windows command line
  let cwd = null;
  const spawn = (file, args, opts) => {
    cwd = opts.cwd;
    return viaNode('ok', { FAKE_CLAUDE_STDIN: stdin })(file, args, opts);
  };
  const r = await C.complete({ agent, prompt, spawn, tmp });
  assert.equal(r.ok, true);
  assert.match(r.text, new RegExp(`Read ${prompt.length} characters`));
  assert.equal(fs.readFileSync(stdin, 'utf8'), prompt);
  assert.ok(cwd.startsWith(tmp) && cwd !== tmp);
  assert.equal(fs.existsSync(cwd), false, 'its folder is removed');
  for (const [mode, reason] of [['auth', 'signed out'], ['limit', 'limit'], ['crash', 'failed']]) {
    assert.deepEqual(await C.complete({ agent, prompt: 'p', spawn: viaNode(mode), tmp }), { ok: false, reason }, mode);
  }
  assert.deepEqual(await C.complete({ agent, prompt: 'p', spawn: viaNode('slow'), tmp, limitMs: 300 }), { ok: false, reason: 'timeout' });
  assert.deepEqual(await C.complete({ agent: { id: 'claude', reason: 'not found' }, prompt: 'p' }), { ok: false, reason: 'not found' });
  assert.deepEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('callmd-claude-')), [], 'no folder left');
});

test('summaries require a Claude account before stdin opens and keep unrelated credentials out of both processes', async t => {
  const tmp = folder();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const prompt = 'private meeting contents';
  const env = { Path: 'system', HOME: tmp, CLAUDE_CONFIG_DIR: tmp, ANTHROPIC_API_KEY: 'unused', ANTHROPIC_BASE_URL: 'unused', OTEL_EXPORTER_OTLP_ENDPOINT: 'unused', OTHER: 'unused' };
  for (const method of ['api_key', 'api_key_helper', 'third_party', 'oauth_token', 'unknown', 'claude.ai']) {
    const calls = [];
    const spawn = (file, args, opts) => {
      assert.deepEqual(fs.readdirSync(opts.cwd), []);
      calls.push({ args, opts });
      return viaNode('ok', { FAKE_METHOD: method })(file, args, opts);
    };
    const result = await C.complete({ agent, prompt, spawn, env, tmp });
    assert.equal(result.ok, method === 'claude.ai');
    assert.equal(calls.length, result.ok ? 2 : 1);
    assert.deepEqual(calls[0].args, ['auth', 'status']);
    assert.equal(calls[0].opts.stdio[0], 'ignore');
    for (const { args, opts } of calls) {
      assert.ok(!args.includes(prompt));
      assert.equal(opts.env.Path, 'system');
      assert.equal(opts.env.CLAUDE_CONFIG_DIR, tmp);
      assert.ok(!Object.values(opts.env).includes('unused'));
      assert.equal(opts.env.CLAUDE_CODE_SAFE_MODE, '1');
      assert.equal(opts.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
      assert.equal(opts.windowsHide, true);
    }
  }
  const calls = [];
  const spawn = (file, args, opts) => {
    calls.push(args);
    return viaNode('ok')(file, args, opts);
  };
  assert.equal((await C.complete({ agent, prompt, spawn, tmp, canSend: () => false })).ok, false);
  assert.deepEqual(calls, [['auth', 'status']]);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('summary failures never log echoed input or accept partial results, and early exit cannot break the recorder', async t => {
  const tmp = folder();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const logs = [];
  const log = (...args) => logs.push(args);
  for (const mode of ['echo-error', 'crash', 'nonzero', 'wrong', 'early']) {
    const prompt = 'private meeting contents' + (mode === 'early' ? 'x'.repeat(1000000) : '');
    assert.deepEqual(await C.complete({ agent, prompt, spawn: viaNode(mode), log, tmp }), { ok: false, reason: 'failed' }, mode);
  }
  assert.doesNotMatch(JSON.stringify(logs), /private meeting contents/);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('the summary deadline does not depend on the child closing its pipes', async t => {
  const tmp = folder();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { PassThrough } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  let killed = false;
  const result = await C.complete({ agent, prompt: 'p', tmp, spawn: () => child, limitMs: 20, kill: () => { killed = true; } });
  assert.equal(killed, true);
  assert.deepEqual(result, { ok: false, reason: 'timeout' });
  assert.deepEqual(fs.readdirSync(tmp), []);
});
