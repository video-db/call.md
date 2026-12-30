'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const P = require('../lib/paths');
const { checkFolder } = require('../lib/agent-programs');
const claude = require('../lib/claude-direct');
const claudeConnectors = require('../lib/claude-connectors');
const codexConnectors = require('../lib/codex-connectors');
const signIn = require('../lib/agent-signin');
const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

function codexCard(run, recorder = null) {
  const localChecks = { codex: {} };
  const context = vm.createContext({
    localChecks, recorder, checkFolder, execFile: run, localFile: () => 'codex', performance, setTimeout, clearTimeout,
    localAgents: require('../lib/local-agents'), answerHere: require('../lib/answer-here'),
    settingsChanged() {}, signedOutByRun: {},
  });
  vm.runInContext(main.match(/const canCheckLocal = [\s\S]*?\nfunction checkLocal\([\s\S]*?\n\}/)[0], context);
  return context.checkLocal('codex', { now: true }).then(() => localChecks.codex);
}

// Record the options passed to the process APIs. No assistant is installed or started by this test.
async function checks(seen) {
  const run = (file, args, options, cb) => {
    seen.push([file, args.join(' '), options.cwd]);
    cb(null, args[0] === '--version' ? '2.1.346' : '');
  };
  const spawn = (file, args, options) => {
    seen.push([file, args.join(' '), options.cwd]);
    throw new Error('end of probe');
  };
  return [
    (await codexCard(run)).version,
    (await claude.check('claude', { run })).version,
    await claudeConnectors.check('claude', { run }),
    await codexConnectors.check('codex', { spawn }),
    await signIn.start('codex', 'codex', { spawn }),
    await signIn.start('claude', 'claude', { spawn }),
  ];
}

test('checks and browser sign-ins use the home folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-launch-'));
  const call = path.join(dir, 'call'), link = path.join(dir, 'link');
  const home = P.userHome();
  const previous = process.cwd();
  try {
    fs.mkdirSync(call);
    fs.symlinkSync(call, link, 'junction');
    for (const folder of [call, link]) {
      process.chdir(folder);
      assert.equal(fs.realpathSync(process.cwd()), fs.realpathSync(call));
      assert.notEqual(fs.realpathSync(home), fs.realpathSync(call));
      const seen = [];
      const [codex, version] = await checks(seen);
      assert.deepEqual([codex, version], ['2.1.346', '2.1.346']);
      assert.deepEqual(seen, [
        ['codex', 'login status', home], ['codex', '--version', home],
        ['claude', 'auth status', home], ['claude', '--version', home],
        ['claude', 'mcp list', home], ['codex', 'app-server', home],
        ['codex', 'login', home], ['claude', 'auth login --claudeai', home],
      ], 'every check and sign-in uses the home folder');
    }
  } finally {
    process.chdir(previous);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed Codex version check discards its output', async () => {
  const card = await codexCard((file, args, options, cb) => cb(new Error('timeout'), '2.1.346'));
  assert.equal(card.version, null, 'discard Codex version on command failure');
});

test('an unavailable home starts neither checks nor sign-ins', async (t) => {
  const seen = [];
  const failure = { ok: false, reason: 'failed' };
  const access = t.mock.method(fs.promises, 'access', async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  const result = await checks(seen);
  assert.deepEqual(seen, [], 'no start after a refused home lookup');
  assert.deepEqual(result, [null, null, null, null, failure, failure]);
  access.mock.restore();
  const home = t.mock.method(P, 'userHome', () => '.');
  assert.deepEqual(await checks(seen), result);
  assert.deepEqual(seen, [], "a relative home isn't used");
  home.mock.mockImplementation(() => { throw new Error('no home'); });
  assert.deepEqual(await checks(seen), result);
  assert.deepEqual(seen, []);
});

test('a recording or a replacement sign-in can arrive during the home lookup', async (t) => {
  const gate = Promise.withResolvers();
  t.mock.method(fs.promises, 'access', () => gate.promise);
  const recorder = { m: null };
  const starts = [];
  const spawn = (file) => {
    starts.push(file);
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 0));
    return child;
  };
  const run = (file, args, opts, cb) => { starts.push(file); cb(null, ''); };
  const options = { allowed: () => !recorder.m, spawn, run };
  const pending = [codexCard(run, recorder), claude.check('claude', options), claudeConnectors.check('claude', options), codexConnectors.check('codex', options)];
  const first = signIn.start('codex', 'first', { spawn });
  const next = signIn.start('codex', 'next', { spawn });
  recorder.m = {};
  gate.resolve();
  await Promise.all(pending);
  assert.deepEqual(await first, { ok: false, reason: 'replaced' });
  assert.deepEqual(await next, { ok: true });
  assert.deepEqual(starts, ['next'], 'only the current sign-in can still start');
});

// Each start is listed once, with its callers. Add a new one here.
const launches = {
  'main.js': [
    "const acp = require('./lib/acp')", "const claudeDirect = require('./lib/claude-direct')",
    "const codexConnectors = require('./lib/codex-connectors')", "const claudeConnectors = require('./lib/claude-connectors')",
    "const agentSignIn = require('./lib/agent-signin')", "const meetingsJob = require('./lib/meetings-job')",
    // Checks and sign-ins.
    'execFile(file, args, { cwd,', "ask(cwd, ['login', 'status'])", "ask(cwd, ['--version'])",
    'claudeDirect.check(file,', 'codexConnectors.check(file,', 'claudeConnectors.check(file,',
    'agentSignIn.start(agent, localFile(agent),',
    // Questions, summaries and calendar reads.
    'inEmptyFolder(async (folder) => { const { agent, version } = options; const c = localChecks.claude; ' +
      "if (options.signal?.aborted) return { ok: false, reason: 'cancelled' }; " +
      "if (agent.file !== localFile('claude') || c.running || c.file !== agent.file || c.version !== version) return { ok: false, reason: 'failed' }; " +
      'return claudeDirect.ask({ ...options, folder, reads: call,',
    'inEmptyFolder((folder) => acp.ask({ ...options, fork: acp.utilityFork(utilityProcess), folder,',
    "askCodexApart({ agent: acp.adapterFor('codex', { noCommands: true })",
    "askCodexApart({ ...options, agent: acp.adapterFor('codex', { reads: call })",
    'askClaudeAboutCall(dir, question, { ...common, ...checked })', 'askCodexAboutCall(dir, question, common)',
    'acp .ask({ agent, folder,', 'meetingsJob.runProgram(cmd, args, { cwd }',
  ],
  'lib/recorder.js': [
    "const claudeDirect = require('./claude-direct')",
    'claudeDirect.complete({ agent, prompt, log, canSend, tmp: P.workFolder(dataDir),',
    "require('./meetings-job').killTree",
  ],
  'lib/summary-engines.js': ["const { claudeFlags } = require('./claude-direct')"],
  'lib/meetings-job.js': [
    "require('./claude-direct').claudeFlags", "require('./claude-direct').NO_TOOLS",
    'spawn(file, args, { cwd, env, windowsHide:',
  ],
  'lib/agent-signin.js': ['checkFolder(env).then((cwd)', 'spawn(file, [...args], { cwd,'],
  'lib/claude-connectors.js': ['const cwd = await checkFolder(env)', "run(file, ['mcp', 'list'], { timeout: timeoutMs, windowsHide: true, env, cwd,"],
  'lib/codex-connectors.js': ['const cwd = await checkFolder(env)', "spawn(file, ['app-server'], { cwd,"],
  'lib/claude-direct.js': [
    "once(['auth', 'status'])", "once(['--version'])",
    'const cwd = await checkFolder(env)', 'run(file, args, { cwd, timeout:',
    'spawn(agent.file, answerArgs(prompt, reads), { cwd: folder,',
    "cwd = fs.mkdtempSync(userPath(path.join(tmp, 'callmd-claude-')))",
    "runJson(context, ['auth', 'status']", 'runJson(context, completeArgs({ model })', 'spawn(file, args, { cwd, env,',
  ],
  'lib/acp.js': ['fork(agent.module, { cwd: folder,', 'spawn(agent.command, agent.args, { cwd: folder,', 'utilityProcess.fork(host, [modulePath], { cwd,'],
  'lib/acp-host.js': [
    'const cwd = process.cwd()', 'if (file !== codex) return spawn(file, given, options)',
    'spawn(file, { ...given, cwd })', 'spawn(file, argv, { ...options, cwd })',
  ],
};

// Non-assistant uses of the same process APIs. Keep these narrow so a new call in an existing module is visible.
const other = {
  'main.js': ["execFile('powershell.exe',", "execFile('/usr/bin/osascript',", "execFile('/usr/bin/osascript',", "spawn('/usr/bin/open',"],
  'lib/after-update.js': ['execFile(file, args, { timeout: 5000'],
  'lib/app-icon.js': ['execFile(cmd, args, { timeout: EXEC_MS'],
  'lib/assistants.js': ['spawn(file, [], { detached: true'],
  'lib/codex-mcp.js': ["execFileSync(file, ['--version']"],
  'lib/frontapp.js': ["execFile('/usr/bin/lsappinfo',"],
  'lib/private-config.js': ["execFileSync(path.join(root, 'System32',"],
  'lib/startup.js': ["spawn(execPath, ['-e', script,"],
  'lib/tidy.js': ['execFile(file, args, { timeout }'],
  'lib/updates.js': ['execFile(file, args, { timeout }'],
};

// Track imports too, including renames, destructuring and inline require. The vendor file is pinned in acp.test.js.
const childModules = {
  'const { execFile } = ': ['after-update', 'app-icon', 'capture-left', 'chatgpt-process', 'claude-connectors', 'frontapp', 'tidy', 'x11-activation', 'x11-transcript'],
  'const { execFile, spawn } = ': ['chatgpt-draft', 'updates', 'main'],
  'const { execFileSync } = ': ['codex-mcp', 'private-config'],
  'const { spawn: spawnProcess } = ': ['agent-signin', 'codex-connectors'],
  'const { spawn: spawnProcess, execFile } = ': ['acp', 'claude-direct'],
  'childProcess = ': ['acp-host'],
  'run = ': ['acp', 'meetings-job'],
  'spawn = ': ['meetings-job', 'startup'],
  '': ['main'], // opens the app after an update
};

function* sources(dir = '') {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = dir + entry.name;
    if (entry.isDirectory()) {
      if (!['test', 'vendor', 'node_modules', 'dist'].includes(entry.name) && !entry.name.startsWith('.')) yield* sources(file + '/');
    } else if (/\.[cm]?js$/.test(file)) yield file;
  }
}

const launcherValue = /(?:[=,:{(]|\breturn)\s*(?:acp|claudeDirect|claudeConnectors|codexConnectors|agentSignIn|meetingsJob)\b(?!\s*[.:])/;

test('an object key is told apart from a module passed as a value', () => {
  assert.doesNotMatch('{ other: true, meetingsJob: meetingsJobState(s) }', launcherValue);
  assert.match('{ x: meetingsJob }', launcherValue);
  assert.match('{ meetingsJob }', launcherValue);
  assert.match('send(meetingsJob)', launcherValue);
});

test('the list of starts covers every recorder module', () => {
  const files = [...sources()];
  for (const file of Object.keys(launches)) assert.ok(files.includes(file), file);
  for (const file of files) {
    let code = fs.readFileSync(path.join(root, file), 'utf8').replace(/^\s*(?:\/\/|\/\*|\*).*$/gm, '').replace(/\s+/g, ' ');
    for (const part of [...(launches[file] || []), ...(other[file] || [])]) {
      assert.ok(code.includes(part), file + ' missing reviewed start or binding ' + part);
      code = code.replace(part, ' ');
    }
    code = code.replaceAll("'node:child_process'", "'child_process'");
    for (const [binding, modules] of Object.entries(childModules)) {
      if (modules.some((name) => (name === 'main' ? 'main' : 'lib/' + name) + '.js' === file)) {
        const from = binding + "require('child_process')";
        assert.ok(code.includes(from), file + ' changed a process import');
        code = code.replace(from, ' ');
      }
    }
    const unlisted = [
      /\bchild_process\b/,
      /\/(?:acp|claude-direct|claude-connectors|codex-connectors|agent-signin|meetings-job)(?:\.js)?['"]/,
      /\b(?:acp|claudeDirect|claudeConnectors|codexConnectors|agentSignIn|meetingsJob)\s*(?:\?\.)?\s*(?:\[\s*['"]|[.]\s*)?(?:ask|start|check|complete|runProgram)\b/,
      launcherValue,
      /\b(?:spawn(?:Sync|Process)?|execFile(?:Sync)?|execSync|fork)\s*(?:\?\.|\.call|\.apply|\.bind)?\s*\(/,
      /\b(?:const|let|var)\s+\w+\s*=\s*(?:spawnProcess|spawn|execFile|execFileSync|spawnSync|fork)\b/,
      /(?<!function )\b(?:askCodexApart|askCodexAboutCall|askClaudeAboutCall|runJson)\s*\(/,
    ];
    if (file === 'lib/claude-direct.js' || file === 'lib/claude-connectors.js') unlisted.push(/\b(?:run|once)\s*\(/);
    if (file === 'main.js') unlisted.push(/\bask\(cwd,/);
    for (const pattern of unlisted) {
      const found = code.match(pattern);
      assert.equal(found?.[0], undefined, file + ' has an unlisted assistant start or binding');
    }
  }
});
