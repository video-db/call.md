'use strict';

// On this computer: Codex's and Claude Code's cards (lib/local-agents.js), the ChatGPT check (lib/codex-connectors.js)
// and where the agents are found (lib/agent-programs.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawn: spawnProcess } = require('child_process');
const L = require('../lib/local-agents');
const K = require('../lib/codex-connectors');
const P = require('../lib/agent-programs');

test('each agent\'s card: ready, not on this computer, sign in, needs an update; each with its fix', () => {
  assert.deepEqual(L.status({ agent: 'codex', found: true, signedIn: 'in', version: '0.177.3' }), { state: 'ready', text: 'Codex is ready', fix: null, fixText: null });
  assert.deepEqual(L.status({ agent: 'codex', found: false }), { state: 'not-found', text: "Codex isn't on this computer", fix: 'install', fixText: 'How to install' });
  assert.deepEqual(L.status({ agent: 'claude', found: true, signedIn: 'out' }), { state: 'signed-out', text: 'Sign in to Claude Code', fix: 'signin', fixText: 'How to sign in' });
  assert.equal(L.status({ agent: 'codex', found: true, version: '0.170.1' }).state, 'needs-update');
  assert.equal(L.status({ agent: 'claude', found: true, version: '1.0.3' }).text, 'Claude Code needs an update');
  assert.equal(L.status({ agent: 'codex', found: true, signedIn: null, version: null }).state, 'ready', 'what can\'t be told isn\'t said');
  // An answer about a call needs a newer Claude Code than the rest; Codex's is the same for both.
  assert.equal(L.status({ agent: 'claude', found: true, version: '2.1.294' }).state, 'ready');
  assert.equal(L.status({ agent: 'claude', found: true, version: '2.1.294', answers: true }).state, 'needs-update');
  assert.equal(L.status({ agent: 'claude', found: true, version: '2.1.295', answers: true }).state, 'ready');
  assert.equal(L.status({ agent: 'codex', found: true, version: '0.175.0', answers: true }).state, 'ready');
  assert.equal(L.fixUrl('signin', 'codex'), 'https://developers.openai.com/codex/auth');
  assert.equal(L.fixUrl('update', 'claude'), 'https://code.claude.com/docs/en/setup#update-claude-code');
  assert.equal(L.fixUrl('javascript:alert(1)', 'codex'), null);
  assert.equal(L.fixUrl('install', 'other'), null);
  assert.equal(L.parseVersion('codex-cli 0.177.3'), '0.177.3');
  assert.equal(L.parseVersion('2.1.346 (Claude Code)'), '2.1.346');
  assert.equal(L.older('0.99.9', '0.175.0'), true);
  assert.equal(L.older('0.175.0', '0.175.0'), false);
});

test('VideoDB set up for ChatGPT, from Codex\'s app-server: in the ChatGPT account (codex_apps) or in Codex\'s own config', async () => {
  const servers = [
    { name: 'codex_apps', httpOrigin: 'https://chatgpt.com', tools: { 'videodb.search_collection': {}, 'canva.create': {} } },
    { name: 'videodb', httpUrl: 'https://mcp.videodb.io/mcp', tools: {} },
    { name: 'linear', httpUrl: 'https://mcp.linear.app/mcp', tools: {} },
  ];
  assert.deepEqual(K.fromServers(servers), { account: true, codex: true, calendar: false });
  assert.deepEqual(K.fromServers([{ name: 'codex_apps', tools: { 'canva.create': {} } }, { name: 'evil', httpUrl: 'https://videodb.io.example.com/' }]), { account: false, codex: false, calendar: false });
  assert.deepEqual(K.fromServers(null), { account: false, codex: false, calendar: false });
  assert.equal(K.fromServers([{ name: 'codex_apps', tools: { 'google_calendar.search_events': {} } }]).calendar, true, 'a calendar app in the ChatGPT account');
  assert.equal(K.fromServers([{ name: 'outlook-mcp', command: 'x' }]).calendar, true, "Codex's own calendar server");
  // Against a stand-in app-server: initialize, then mcpServerStatus/list; ended either way.
  const fake = `const rl=require('readline').createInterface({input:process.stdin});rl.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')process.stdout.write(JSON.stringify({id:m.id,result:{}})+'\\n');if(m.method==='mcpServerStatus/list')process.stdout.write(JSON.stringify({id:m.id,result:{data:${JSON.stringify(servers)}}})+'\\n');});`;
  let killed = 0;
  const r = await K.check('codex', { spawn: (f, a, o) => spawnProcess(process.execPath, ['-e', fake], { ...o, detached: false }), kill: (c) => ((killed += 1), c.kill()) });
  assert.deepEqual(r, { account: true, codex: true, calendar: false, email: null }, 'a Codex without account/read: no email');
  assert.equal(killed, 1);
  assert.equal(await K.check('codex', { spawn: (f, a, o) => spawnProcess(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { ...o, detached: false }), timeoutMs: 200 }), null, 'too slow: can\'t tell');
});

test('where the agents are found: nvm (newest first), bun and pnpm too', () => {
  const home = require('../lib/paths').userHome();
  const readdir = () => ['v20.1.0', 'v22.22.2', 'v22.8.0', 'system'];
  assert.deepEqual(P.nvmBins(home, { readdir, env: {} }), ['v22.22.2', 'v22.8.0', 'v20.1.0'].map((v) => path.join(home, '.nvm', 'versions', 'node', v, 'bin')));
  const mac = P.searchFolders({ platform: 'darwin', home, env: { PATH: '' }, readdir });
  assert.ok(mac.includes(path.join(home, '.bun', 'bin')));
  assert.ok(mac.includes(path.join(home, 'Library', 'pnpm')));
  assert.ok(mac.indexOf(path.join(home, '.nvm', 'versions', 'node', 'v22.22.2', 'bin')) < mac.indexOf(path.join(home, '.nvm', 'versions', 'node', 'v20.1.0', 'bin')));
  assert.ok(P.searchFolders({ platform: 'linux', home: '/home/a', env: { PATH: '' }, readdir: () => [] }).includes(path.join('/home/a', '.local', 'share', 'pnpm')));
  assert.ok(P.searchFolders({ platform: 'darwin', home, env: { PATH: '', PNPM_HOME: '/p' }, readdir: () => [] }).includes('/p'));
  assert.equal(P.findProgram('claude', { platform: 'darwin', home, env: { PATH: '' }, readdir, exists: (f) => f === path.join(home, '.bun', 'bin', 'claude') }), path.join(home, '.bun', 'bin', 'claude'));
});

test('VideoDB set up in the person\'s Claude, from `claude mcp list` (no model call): their Claude account or Claude Code itself', async () => {
  const C = require('../lib/claude-connectors');
  const out = [
    'Checking MCP server health…',
    '',
    'claude.ai Claude Docs: https://api.anthropic.com/v1/pages/mcp - ✔ Connected',
    'claude.ai VideoDB: https://mcp.videodb.io/mcp - ✔ Connected',
    'plugin:videodb:videodb: https://mcp.videodb.io/mcp (HTTP) - ! Needs authentication',
    'linear: https://mcp.linear.app/mcp (HTTP) - ✔ Connected',
    'engram: /opt/homebrew/bin/engram mcp --tools=agent - - Not checked (folder not trusted; run `claude` here)',
  ].join('\n');
  assert.deepEqual(C.fromList(out), { account: true, code: true, accountHealth: 'ready', codeHealth: 'needs-auth', calendar: null });
  assert.deepEqual(C.fromList('claude.ai VideoDB: https://mcp.videodb.io/mcp - ✗ Failed to connect'), { account: true, code: false, accountHealth: 'failed', codeHealth: null, calendar: null });
  assert.deepEqual(C.fromList('evil: https://mcp.videodb.io.example.com/mcp - ✔ Connected\nNo MCP servers configured.'), { account: false, code: false, accountHealth: null, codeHealth: null, calendar: null });
  // Through `claude mcp list`, in the home folder (no project's .mcp.json), never a model call.
  let asked = null;
  const r = await C.check('claude', { run: (file, args, opts, cb) => ((asked = { args, cwd: opts.cwd }), cb(null, out)) });
  assert.deepEqual(asked, { args: ['mcp', 'list'], cwd: require('../lib/paths').userHome() });
  assert.equal(r.account, true);
  assert.equal(await C.check('claude', { run: (f, a, o, cb) => cb(new Error('not found'), '') }), null);
});

test('Claude Code\'s ready line names what it is used for', () => {
  assert.equal(L.readyLine(['meetings', 'mcp-check']), 'Ready · meetings, and checks VideoDB in Claude');
  assert.equal(L.readyLine(['meetings']), 'Ready · meetings');
  assert.equal(L.readyLine(['mcp-check']), 'Ready · checks VideoDB in Claude');
  assert.equal(L.readyLine([]), 'Ready');
});

test('a calendar in Claude Code: any of its servers named for one, from the account or its own; none is null', () => {
  const C = require('../lib/claude-connectors');
  const list = (...lines) => ['Checking MCP server health…', '', ...lines].join('\n');
  const vdb = 'claude.ai VideoDB: https://mcp.videodb.io/mcp - ✔ Connected';
  assert.equal(C.fromList(list(vdb, 'claude.ai Virlo: https://example.com/mcp - ✔ Connected')).calendar, null, 'none');
  assert.equal(C.fromList(list(vdb, 'claude.ai Google Calendar: https://gcal.example.com/mcp - ✔ Connected')).calendar, 'ready');
  assert.equal(C.fromList(list('claude.ai Google Calendar: https://gcal.example.com/mcp - ! Needs authentication')).calendar, 'needs-auth');
  assert.equal(C.fromList(list('claude.ai Microsoft 365: https://m365.example.com/mcp - ✔ Connected')).calendar, 'ready');
  assert.equal(C.fromList(list('outlook-mcp: node /x/outlook.js - ✗ Failed to connect')).calendar, 'failed', "Claude Code's own server counts");
  assert.equal(C.fromList(list(vdb)).account, true, 'VideoDB unchanged');
});

test("Claude Code's account, from claude auth status: only a signed-in email, else null", () => {
  const D = require('../lib/claude-direct');
  assert.equal(D.accountFromAuthStatus(JSON.stringify({ loggedIn: true, email: 'alex@example.com', authMethod: 'claude.ai' })), 'alex@example.com');
  assert.equal(D.accountFromAuthStatus(JSON.stringify({ loggedIn: false, email: 'alex@example.com' })), null);
  assert.equal(D.accountFromAuthStatus(JSON.stringify({ loggedIn: true })), null);
  assert.equal(D.accountFromAuthStatus(JSON.stringify({ loggedIn: true, email: 'not an email' })), null);
  assert.equal(D.accountFromAuthStatus('Not logged in'), null);
});

test('main: a calendar listed in Claude Code decides before a run; the account goes only with none, for the ⓘ', () => {
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /const listed = job\.assistant === 'claude' && claudeMcpCheck\.checkedAt \? Boolean\(claudeMcpCheck\.calendar\) : null;/);
  assert.match(main, /const connected = listed === false \? false : ran !== null \? ran : listed;/);
  assert.match(main, /const account = job\.assistant === 'claude' && connected === false \? localChecks\.claude\.account \|\| null : null;/);
  assert.match(main, /if \(!flags\.mcpCheck && !flags\.meetings\) return;/, 'the calendar check runs for meetings too');
  assert.doesNotMatch(main, /log\([^)]*account/i, 'the account is never logged');
});

test("Codex's ChatGPT account, from its app-server's account/read (no model call): the email only", async () => {
  const K = require('../lib/codex-connectors');
  assert.equal(K.emailFrom({ account: { type: 'chatgpt', email: 'alex@example.com', planType: 'pro' }, userId: 'user-1' }), 'alex@example.com');
  assert.equal(K.emailFrom({ account: { type: 'apiKey' } }), null, 'an API key has no account to name');
  assert.equal(K.emailFrom({ account: { type: 'chatgpt', email: 'nope' } }), null);
  assert.equal(K.emailFrom(null), null);
  const { spawn } = require('node:child_process');
  const fake = `const rl=require('readline').createInterface({input:process.stdin});rl.on('line',l=>{const m=JSON.parse(l);const out=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');if(m.method==='initialize')out({id:m.id,result:{}});if(m.method==='account/read')out({id:m.id,result:{account:{type:'chatgpt',email:'alex@example.com'},userId:'user-1'}});if(m.method==='mcpServerStatus/list')out({id:m.id,result:{data:[]}});});`;
  const r = await K.check('codex', { spawn: (f, a, o) => spawn(process.execPath, ['-e', fake], o), kill: (c) => c.kill() });
  assert.deepEqual(r, { account: false, codex: false, calendar: false, email: 'alex@example.com' });
});
