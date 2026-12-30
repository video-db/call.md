'use strict';

/**
 * Agent Client Protocol: Call.md talks to the person's own installed agent, read only, about one call.
 * JSON-RPC 2.0, one object per line, over the adapter's stdin and stdout.
 *
 *   Codex   the vendored adapter vendor/codex-acp/codex-acp.mjs (@agentclientprotocol/codex-acp, Apache-2.0), run in
 *           Electron's utility process (lib/acp-host.js), with CODEX_PATH set to the person's `codex`: nothing is
 *           downloaded, and the RunAsNode fuse stays off in the built app.
 *   Claude  the same client, but only when CLAUDE_ALLOWED (Anthropic's confirmation that an app may run the person's
 *           own Claude Code on their plan) or in development with CALL_MD_CLAUDE_ACP naming an adapter.
 *
 * One session: Call.md offers no file or shell access of its own, Codex starts limited to reading the call's folder where
 * that was checked (folderOnlyArgs, local-agents.js folderOnlyOn) and works in read-only mode elsewhere and for the
 * meetings job, its connectors and MCP servers are off for an answer, every permission it asks for is refused, the answer
 * streams to onText, and a signal or a time limit cancels. Prompts and answers are never logged.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const os = require('os');
const P = require('./paths');
const { EventEmitter } = require('events');
const { spawn: spawnProcess, execFile } = require('child_process');
const { findProgram, searchFolders } = require('./agent-programs');
const localAgents = require('./local-agents');
const { parseToml } = require('./codex-mcp');

const CLAUDE_ALLOWED = false;
const CODEX_ADAPTER = path.join(__dirname, '..', 'vendor', 'codex-acp', 'codex-acp.mjs');
const HOST = path.join(__dirname, 'acp-host.js');
const PROTOCOL_VERSION = 1;
const ANSWER_LIMIT_MS = 3 * 60 * 1000;
const CANCEL_GRACE_MS = 5000;
const EXIT_WAIT_MS = 3000; // how long ask waits, after ending the adapter, for it to have exited
const AUTH_REQUIRED = -32000;
const HOLD_CHARS = 200; // a message's start is held back until it is longer than a progress line, or has a line break

// namesMessages: the agent gives each message an id (Codex does), so text without one is the adapter's own notice or a
// provider's error, never the answer (ask).
const AGENTS = Object.freeze([Object.freeze({ id: 'codex', name: 'Codex', namesMessages: true }), Object.freeze({ id: 'claude', name: 'Claude Code' })]);

/**
 * Windows: a path's short 8.3 form (cmd's %~s), or null when it has none; undefined while it is still being looked up
 * (once per path, never blocking: onPathChecked hears when it is known).
 */
const shortPaths = new Map();
let pathChecked = () => {};
function onPathChecked(fn) {
  pathChecked = typeof fn === 'function' ? fn : () => {};
}
function windowsShortPath(file) {
  if (shortPaths.has(file)) {
    const known = shortPaths.get(file);
    return known instanceof Promise ? undefined : known;
  }
  shortPaths.set(
    file,
    lookUpShortPath(file).then((found) => {
      shortPaths.set(file, found);
      pathChecked();
    }),
  );
  return undefined;
}
function lookUpShortPath(file, run = execFile) {
  return new Promise((resolve) => {
    // Verbatim: Node would otherwise escape the quotes as \", which cmd doesn't read. /s takes the outer quotes off.
    const command = `"for %I in ("${file.replace(/"/g, '')}") do @echo %~sI"`;
    try {
      run('cmd.exe', ['/d', '/s', '/c', command], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 5000 }, (error, out) => {
        const line = error ? '' : String(out || '').trim().split(/\r?\n/).pop();
        resolve(line && fs.existsSync(line) ? line : null);
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * Codex's own tools, off for an answer: its app connectors, its plugins and every MCP server in the person's
 * config.toml (mail, chat, calendars), so a crafted transcript can't steer it into one. Each server is named: Codex
 * keeps a table it is given to replace, and fails on a name it doesn't define.
 */
const quietCodexConfig = (servers = []) => ({ features: { apps: false, plugins: false }, mcp_servers: Object.fromEntries(servers.map((n) => [n, { enabled: false }])) });

/**
 * The MCP servers the person's config.toml defines: { names, clear }. clear: false when the file can't be read or
 * understood, so a server may be missing: with the folder limit on, ask() then sends nothing (a server left on works
 * outside the limit).
 */
function codexServers({ env = process.env, home = P.userHome(env), read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  let text;
  try {
    text = read(P.userPath(path.join((env && env.CODEX_HOME) || path.join(home, '.codex'), 'config.toml'), env));
  } catch (error) {
    return { names: [], clear: !(error && error.code && error.code !== 'ENOENT') }; // no config: nothing to turn off
  }
  return mcpServerNames(text);
}
let lastConfig = null; // { text, names }: Settings asks often, and the file seldom changes
function mcpServerNames(text) {
  const toml = String(text || '').replace(/^\ufeff/, '');
  if (!/mcp_servers|\\/.test(toml)) return { names: [], clear: true }; // (a backslash: the key may be written with escapes)
  if (lastConfig && lastConfig.text === toml) return { names: lastConfig.names, clear: true };
  try {
    const servers = parseToml(toml).mcp_servers;
    if (servers !== undefined && (!servers || typeof servers !== 'object' || Array.isArray(servers))) return { names: [], clear: false };
    lastConfig = { text: toml, names: Object.keys(servers || {}) };
    return { names: lastConfig.names, clear: true };
  } catch {
    return { names: serverHeaders(toml), clear: false };
  }
}
/** The same from the lines alone, for a file the parser refuses: [mcp_servers.<name>] tables, and keys of [mcp_servers]. */
function serverHeaders(text) {
  const names = new Set();
  const key = String.raw`(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))`;
  let inTable = false;
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^\s*\[\s*([^\]]*?)\s*\]\s*(#.*)?$/);
    if (header) inTable = /^mcp_servers$/.test(header[1]);
    const m = header ? header[1].match(new RegExp(`^mcp_servers\\s*\\.\\s*${key}`)) : inTable && line.match(new RegExp(`^\\s*${key}\\s*=`));
    if (m) names.add(m[1] ?? m[2] ?? m[3]);
  }
  return [...names];
}

/**
 * What Codex is started with so that it can read only its empty working folder and the call's (reads): a
 * permissions profile of Call.md's own as the mode it starts in. Only start arguments give one: Codex ignores a profile
 * that comes with the session (CODEX_CONFIG). lib/acp-host.js adds them; ask() sends nothing unless the mode is on.
 *   deny          the folders for temporary files, open to Codex otherwise. With a refused path in the profile, Codex also
 *                 keeps a command inside the limit that the person's own rules (~/.codex/rules) allow anywhere.
 *   never         no way out by asking: otherwise a reviewer set in the person's config could approve one.
 *   its own file  Codex starts itself again inside the limit on Linux.
 *   profile       a new name at each start (adapterFor): Codex would add what the person's config has under the same one.
 *   the rest      what else of the person's would run beside the limit (servers, hooks, the notify program) or go along with
 *                 the question (memories, instructions, skill names, AGENTS.md on the way to the folder, the environment).
 *                 ~/.codex/AGENTS.md still goes along: Codex has no setting for it.
 * Hooks, memories and skills have to be off in the session too (FOLDER_SESSION).
 */
const folderMode = (profile) => `permission-profile:${profile}`;
const FOLDER_SESSION = Object.freeze({ features: Object.freeze({ hooks: false, memories: false }), skills: Object.freeze({ include_instructions: false }) });
// Codex looks for a project in the folder it starts in only, never in the ones above.
const THIS_FOLDER_ARG = 'project_root_markers=[]';
// Read only from the start.
const READ_ONLY_ARGS = Object.freeze(['sandbox_mode="read-only"', 'approval_policy="never"', 'approvals_reviewer="user"', THIS_FOLDER_ARG]);
// Windows: cmd takes a program from the PATH only, as the other systems' shells do. Set for Codex's commands themselves, so
// it's there too when the person's config has them inherit only the basic variables, or none.
const PATH_ONLY_ARG = 'shell_environment_policy.set.NoDefaultCurrentDirectoryInExePath="1"';
// Codex's commands use no git repository: a call's folder isn't one, and an answer needs none. Set like the one above. A path
// below a file, so there can't be one; on Windows below the running program.
const noGitArg = (platform) => `shell_environment_policy.set.GIT_DIR=${JSON.stringify(platform === 'win32' ? `${process.execPath}\\none` : '/dev/null/none')}`;
// For a summary, whose prompt brings the transcript, and the meetings job, which reads a calendar: no command or image
// tool, hooks or memories. In the session too (CODEX_CONFIG): its features replace the ones Codex starts with.
const NO_COMMANDS = Object.freeze({ shell_tool: false, view_image: false, hooks: false, memories: false });
const startArgs = (features, platform = process.platform) => JSON.stringify([...READ_ONLY_ARGS, noGitArg(platform), ...(platform === 'win32' ? [PATH_ONLY_ARG] : []), ...Object.entries(features).map(([name, on]) => `features.${name}=${on}`)].flatMap((setting) => ['-c', setting]));

// What Codex's commands see of the environment. inherit="core" alone lets through what the person's config sets itself.
const BASIC_ENV = Object.freeze(['PATH', 'HOME', 'SHELL', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_*', 'GIT_DIR']);
const VAR_TMP = Object.freeze({ darwin: '/private/var/tmp', linux: '/var/tmp' });
function folderOnlyArgs(file, profile, { servers = [], reads = null, noCommands = false, platform = process.platform, realpath = fs.realpathSync } = {}) {
  let own = file;
  try {
    own = realpath(file);
  } catch {
    // as found
  }
  const rules = [[':minimal', 'read'], [own, 'read'], ...(reads ? [[reads, 'read']] : []), [':tmpdir', 'deny'], [':slash_tmp', 'deny'], ...(VAR_TMP[platform] ? [[VAR_TMP[platform], 'deny']] : [])].map(([where, access]) => `${JSON.stringify(where)}="${access}"`);
  return [
    `default_permissions="${profile}"`,
    `permissions.${profile}.filesystem={${rules.join(',')},":workspace_roots"={"."="read"}}`,
    `permissions.${profile}.network.enabled=false`,
    'approval_policy="never"',
    'approvals_reviewer="user"',
    THIS_FOLDER_ARG,
    noGitArg(platform),
    'web_search="disabled"',
    ...(servers.length ? [`mcp_servers={${servers.map((n) => `${JSON.stringify(n)}={enabled=false}`).join(',')}}`] : []),
    ...Object.keys(noCommands ? NO_COMMANDS : FOLDER_SESSION.features).map((name) => `features.${name}=false`),
    'notify=[]',
    'skills.include_instructions=false',
    'developer_instructions=""',
    'project_doc_max_bytes=0',
    'shell_environment_policy.inherit="core"',
    `shell_environment_policy.include_only=${JSON.stringify(BASIC_ENV)}`,
  ].flatMap((setting) => ['-c', setting]);
}

/**
 * How to start an agent's adapter: { id, name, module, env, mode, unclear } (a Node module, run by lib/acp-host.js; mode:
 * the one the agent has to start in; unclear: the person's config.toml can't be read or understood) or { id, reason }
 * when it can't be used here.
 */
function adapterFor(id, { ownTools = false, reads = null, noCommands = ownTools, env = process.env, home = P.userHome(env), adapter = CODEX_ADAPTER, find = findProgram, exists = fs.existsSync, claudeAllowed = CLAUDE_ALLOWED, platform = process.platform, shortPath = windowsShortPath, readConfig, realpath, folderOnly = localAgents.AGENTS.codex.folderOnlyOn.includes(platform) } = {}) {
  const a = AGENTS.find((x) => x.id === id);
  if (!a) return { id, reason: 'unknown' };
  if (id === 'claude') {
    const dev = env && env.CALL_MD_DEV === '1' && typeof env.CALL_MD_CLAUDE_ACP === 'string' && env.CALL_MD_CLAUDE_ACP.trim();
    if (!claudeAllowed && !dev) return { id, reason: 'not allowed' };
    if (!dev) return { id, reason: 'no adapter' };
    const file = find('claude', { env });
    if (!file) return { id, reason: 'not found' };
    return { id, name: a.name, module: path.resolve(dev), env: { CLAUDE_CODE_EXECUTABLE: file } };
  }
  let file = find('codex', { env });
  if (!file) return { id, reason: 'not found' };
  if (!exists(adapter)) return { id, reason: 'no adapter' };
  // Windows: the adapter can't start a CODEX_PATH with a space in it (codex-acp #602), common in a home folder. Its
  // short 8.3 form has none; without one it isn't offered here.
  if (platform === 'win32' && /\s/.test(file)) {
    file = shortPath(file);
    if (file === undefined) return { id, reason: 'checking' };
    if (!file || /\s/.test(file)) return { id, reason: 'path has a space' };
  }
  // ownTools: the person's own connectors stay on (the meetings job reads their calendar through one); an answer
  // about a call has them off.
  if (ownTools) return { id, name: a.name, namesMessages: true, module: adapter, env: { CODEX_PATH: file, CODEX_CONFIG: JSON.stringify({ features: NO_COMMANDS }), CALL_MD_CODEX_ARGS: startArgs(NO_COMMANDS, platform), INITIAL_AGENT_MODE: '' } };
  const { names, clear } = codexServers({ env, home, ...(readConfig ? { read: readConfig } : {}) });
  const agent = { id, name: a.name, namesMessages: true, module: adapter };
  const config = quietCodexConfig(names);
  const features = noCommands ? NO_COMMANDS : { memories: false };
  if (noCommands || !folderOnly) Object.assign(config.features, features);
  if (!folderOnly) return { ...agent, env: { CODEX_PATH: file, CODEX_CONFIG: JSON.stringify(config), CALL_MD_CODEX_ARGS: startArgs(features, platform), INITIAL_AGENT_MODE: '' } };
  const profile = `callmd-${crypto.randomBytes(6).toString('hex')}`;
  const start = JSON.stringify(folderOnlyArgs(file, profile, { servers: names, reads, noCommands, platform, realpath }));
  const session = JSON.stringify({ ...config, ...FOLDER_SESSION, features: { ...config.features, ...FOLDER_SESSION.features } });
  // INITIAL_AGENT_MODE empty: one in the person's environment would start the adapter in another mode.
  return { ...agent, ...(clear ? {} : { unclear: true }), mode: folderMode(profile), env: { CODEX_PATH: file, CODEX_CONFIG: session, CALL_MD_CODEX_ARGS: start, INITIAL_AGENT_MODE: '' } };
}

/**
 * Every process under pid (its children, theirs, …), found with pgrep -P on a Mac or Linux. Synchronous and quick, so
 * it works while Call.md quits.
 */
function descendants(pid, { run = require('child_process').execFileSync } = {}) {
  const found = [];
  const queue = [pid];
  while (queue.length && found.length < 200) {
    const parent = queue.shift();
    let out = '';
    try {
      out = run('/usr/bin/pgrep', ['-P', String(parent)], { encoding: 'utf8', timeout: 2000 });
    } catch {
      out = ''; // none (pgrep exits 1)
    }
    for (const line of String(out).split(/\s+/)) {
      const child = Number(line);
      if (Number.isInteger(child) && child > 0 && !found.includes(child)) {
        found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
}

/**
 * Ends a utility process with everything it started (Codex's app-server and its MCP servers), at once: left to
 * themselves they wind down over seconds, and at a quit they would outlive Call.md. Resolves once taskkill has
 * finished on Windows (at once elsewhere, where SIGKILL is immediate).
 */
function endTree(proc, { platform = process.platform, find = descendants, kill = process.kill, run = execFile } = {}) {
  const pid = proc && proc.pid;
  let ended = Promise.resolve();
  if (pid && platform === 'win32') {
    ended = new Promise((resolve) => {
      try {
        run('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
      } catch {
        resolve(); // no taskkill: the process itself, below
      }
    });
  } else if (pid) {
    for (const child of find(pid).reverse()) {
      try {
        kill(child, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  try {
    proc.kill();
  } catch {
    // already gone
  }
  return ended;
}

/**
 * Starts a module in Electron's utility process, as a child process lib/acp.js can talk to: stdin is sent as
 * messages (lib/acp-host.js), stdout and stderr are piped. utilityProcess: Electron's, from the main process.
 */
function utilityFork(utilityProcess, host = HOST) {
  return (modulePath, { cwd, env }) => {
    // The adapter's path as an argument (and in the environment, as the host's fallback); stdout and stderr piped.
    const proc = utilityProcess.fork(host, [modulePath], { cwd, env: { ...env, CALL_MD_ACP_ADAPTER: modulePath }, stdio: ['ignore', 'pipe', 'pipe'], serviceName: 'Call.md answer' });
    const events = new EventEmitter();
    let started = false;
    const waiting = [];
    proc.once('spawn', () => {
      started = true;
      for (const m of waiting.splice(0)) proc.postMessage(m);
    });
    proc.once('exit', (code) => events.emit('exit', code));
    proc.on('error', (type) => events.emit('error', new Error(`the utility process failed: ${type}`)));
    const send = (m) => (started ? proc.postMessage(m) : waiting.push(m));
    return {
      stdout: proc.stdout,
      stderr: proc.stderr,
      stdin: { write: (text) => send(String(text)), end: () => send(null) },
      on: (name, fn) => events.on(name, fn),
      kill: () => endTree(proc),
    };
  };
}

/**
 * Why an adapter stopped before answering, for the log: the host's own "acp-host: <stage>: …" line, else the first
 * error line it printed, with the home folder taken out and cut to 200 characters. Never the prompt or the answer:
 * only lines that report an error are kept.
 */
function hostError(stderr, home = os.homedir()) {
  const lines = String(stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => l.startsWith('acp-host:')) || lines.find((l) => /\b(error|exception|cannot|failed|not found|ENOENT|EACCES|EPERM)\b/i.test(l));
  if (!line) return null;
  const hidden = home ? line.split(home).join('~') : line;
  return Array.from(hidden).slice(0, 200).join('');
}

/**
 * An agent's or provider's own error words, as the log may keep them: the first line, with keys (masked or not),
 * bearer tokens, request and trace ids, and the home folder taken out, at most 200 characters. Never shown to the
 * person: the answer area says it in Call.md's words (lib/answer-here.js metaLine).
 */
function cleanAgentError(text, home = os.homedir()) {
  let line = String(text || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  if (!line) return null;
  line = line
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_*.-]{6,}/g, '[key]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [token]')
    .replace(/\b(cf-ray|request[ _-]?id|trace[ _-]?id|x-request-id)\s*[:=]?\s*[\w-]+/gi, '$1 [id]')
    .replace(/\breq_[A-Za-z0-9]+/g, '[id]');
  if (home) line = line.split(home).join('~');
  return Array.from(line).slice(0, 200).join('');
}

/** What an agent's own error words mean: 'offline', 'limit' or 'failed'. */
function failureFromWords(text) {
  const t = String(text || '');
  if (/usage limit|quota|rate.?limit|too many requests|limit reached/i.test(t)) return 'limit';
  if (/stream disconnected|error sending request|network|offline|ENOTFOUND|ECONN|EAI_AGAIN|timed? ?out|dns/i.test(t)) return 'offline';
  return 'failed';
}

/** The permission answer: always a refusal (reject_once, else cancelled). */
function refusal(options) {
  const list = Array.isArray(options) ? options : [];
  const reject = list.find((o) => o && o.kind === 'reject_once') || list.find((o) => o && /reject/.test(String(o.kind)));
  return { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } };
}

/**
 * Asks the agent one question about a folder, read only.
 *   agent:  adapterFor(...)
 *   folder: the agent's empty working folder (absolute)
 *   onText: each piece of the answer as it streams
 *   onReset: what streamed so far wasn't the answer (the agent said what it would do, then used a tool): start again
 *   signal: an AbortSignal that cancels
 *   recording: whether a call is being recorded (never during one)
 *   fork:   how a module adapter starts (utilityFork in the app)
 * Resolves { ok: true, stopReason, text } or { ok: false, reason: 'signed out' | 'not found' | 'not allowed' | 'no adapter' |
 * 'busy' | 'recording' | 'no limit' | 'settings unread' | 'failed' | 'timeout' | 'cancelled' }. A time limit cancels, then the process is killed.
 * Only the answer streams. An agent such as Codex first says what it will do ("I'll read the transcript…"), uses a tool,
 * then answers: a message's first line is held back until it is clearly more than that, and text before the agent's
 * last tool is dropped (onReset, should it have shown). Separate messages are paragraphs.
 */
let running = false; // one session at a time, in the whole app
function ask({ agent, folder, prompt, onText = () => {}, onReset = () => {}, signal = null, spawn = spawnProcess, fork = null, log = () => {}, limitMs = ANSWER_LIMIT_MS, env = process.env, recording = () => false }) {
  if (!agent || agent.reason) return Promise.resolve({ ok: false, reason: (agent && agent.reason) || 'not found' });
  if (running) return Promise.resolve({ ok: false, reason: 'busy' });
  if (recording()) return Promise.resolve({ ok: false, reason: 'recording' }); // never during a call
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) return Promise.resolve({ ok: false, reason: 'failed' });
  if (agent.unclear) {
    log('warn', "Codex's config.toml could not be read or understood: nothing was sent");
    return Promise.resolve({ ok: false, reason: 'settings unread' });
  }
  if (agent.mode) {
    // Use the real workspace path so the folder profile also works through a link.
    try {
      folder = fs.realpathSync(P.userPath(folder, env));
    } catch {
      return Promise.resolve({ ok: false, reason: 'failed' });
    }
  }
  running = true;
  return new Promise((resolve) => {
    let child;
    try {
      if (agent.module && !fork) throw new Error('no way to start a module here');
      child = agent.module ? fork(agent.module, { cwd: folder, env: { ...env, ...agent.env } }) : spawn(agent.command, agent.args, { cwd: folder, env: { ...env, ...agent.env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      running = false;
      return resolve({ ok: false, reason: 'failed' });
    }
    let nextId = 1;
    let sessionId = null;
    let promptId = null;
    let text = '';
    let messageId = null; // the agent message being read
    let held = ''; // its start, held back while it may be a progress line
    let holding = true;
    let fresh = true; // nothing of it shown yet: a paragraph break goes first
    let toolSince = false; // a tool ran after the last text
    // The agent names its messages (Codex, from the start; any other once it sends an id): then text without an id is
    // the adapter's own notice or a provider's error ("unexpected status 401 …"), never shown, whatever the turn
    // returns. From an agent that never names its messages, that text is its answer, shown when the turn ends: such an
    // agent (Claude's adapter, off for now) doesn't stream.
    let usesIds = Boolean(agent.namesMessages);
    let loose = '';
    let stage = 'starting'; // how far it got: starting, started (the adapter spoke), session, answering
    let stderr = ''; // the adapter's own last words, read only to say why it stopped
    let exitCode = null;
    let done = false;
    let refused = 0; // permissions the agent asked for, all refused (counted for the log)
    let exited = false; // the adapter's process has exited
    const exitWaiters = [];
    let killTimer = null;
    const pending = new Map();
    const finish = (given) => {
      if (done) return;
      done = true;
      // A failure the adapter's own words explain: offline, or a usage limit (the meta line names the next step).
      const result = given.reason === 'failed' && loose ? { ...given, reason: failureFromWords(loose) } : given;
      clearTimeout(limit);
      clearTimeout(killTimer);
      for (const p of pending.values()) p.reject(new Error('closed'));
      pending.clear();
      let killed = null;
      try {
        killed = child.kill();
      } catch {
        // already gone
      }
      running = false;
      // Only what happened: never the prompt, the answer or a file name. A failure says how far it got, and why.
      const why = result.reason === 'failed' ? { stage, exitCode, error: hostError(stderr) } : {};
      if (!result.ok && loose) why.agentError = cleanAgentError(loose);
      // A run that failed or found Codex signed out leaves no half answer behind: the meta line says what happened.
      if (!result.ok && (result.reason === 'failed' || result.reason === 'signed out') && text) call(onReset);
      log(result.reason === 'failed' ? 'warn' : 'info', 'ACP session ended', { agent: agent.id, ok: result.ok, reason: result.reason || null, stopReason: result.stopReason || null, refused, ...why });
      // Resolved once the adapter and what it started have exited (at most EXIT_WAIT_MS): on Windows a folder they
      // still work in can't be removed, so the meetings job tidies its folder only after this.
      const gone = Promise.all([Promise.resolve(killed).catch(() => {}), new Promise((r) => (exited ? r() : exitWaiters.push(r)))]);
      Promise.race([gone, new Promise((r) => setTimeout(r, EXIT_WAIT_MS))]).then(() => resolve(result));
    };
    const startMessage = () => {
      holding = true;
      fresh = true;
    };
    const show = (piece) => {
      if (!piece) return;
      const gap = fresh && text && !/\n\s*\n\s*$/.test(text) ? (/\n$/.test(text) ? '\n' : '\n\n') : '';
      fresh = false;
      text += gap + piece;
      call(onText, gap + piece);
    };
    const release = () => {
      holding = false;
      const h = held;
      held = '';
      show(h);
    };
    const call = (fn, ...args) => {
      try {
        fn(...args);
      } catch {
        // the caller's problem, not the session's
      }
    };
    const write = (msg) => {
      if (done) return;
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
      } catch {
        finish({ ok: false, reason: 'failed' });
      }
    };
    const request = (method, params) =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        write({ id, method, params });
        if (method === 'session/prompt') promptId = id;
      });
    let cancelledFor = null;
    const cancel = (reason) => {
      if (done || cancelledFor) return;
      cancelledFor = reason;
      if (!sessionId) return finish({ ok: false, reason }); // nothing asked yet: stop at once
      write({ method: 'session/cancel', params: { sessionId } });
      killTimer = setTimeout(() => finish({ ok: false, reason, text }), CANCEL_GRACE_MS); // an agent that doesn't answer the cancel
    };
    const limit = setTimeout(() => cancel('timeout'), limitMs);
    if (signal) {
      if (signal.aborted) return finish({ ok: false, reason: 'cancelled' });
      // Quitting can't wait for the agent to wind down: the process ends now.
      signal.addEventListener('abort', () => (signal.reason === 'quit' ? finish({ ok: false, reason: 'cancelled', text }) : cancel('cancelled')), { once: true });
    }
    child.on('error', () => finish({ ok: false, reason: 'failed' }));
    child.on('exit', (code) => {
      exited = true;
      for (const w of exitWaiters.splice(0)) w();
      exitCode = typeof code === 'number' ? code : null;
      // Its last stderr may still be on its way: a moment for it, then the end.
      setTimeout(() => finish({ ok: false, reason: cancelledFor || 'failed' }), 50);
    });
    // The adapter's own log: only its last 4 KB are held, and only an error line from them is ever logged.
    if (child.stderr) {
      child.stderr.on('data', (d) => {
        stderr = (stderr + String(d)).slice(-4096);
      });
    }
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (stage === 'starting') stage = 'started';
      if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(msg.error);
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'session/update') {
        // Only the outstanding turn can contribute text, including fragments held for later.
        if (cancelledFor || !pending.has(promptId) || msg.params?.sessionId !== sessionId) return;
        const u = msg.params && msg.params.update;
        if (u && (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'plan')) {
          if (text || held) toolSince = true;
          return;
        }
        if (u && u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.type === 'text' && typeof u.content.text === 'string') {
          const id = typeof u.messageId === 'string' ? u.messageId : null;
          if (id) usesIds = true;
          // Text without a message id from an agent that names its messages is the adapter speaking (a provider's
          // error, a warning), not the answer: kept aside, never shown, its first line logged cleaned.
          if (!id && (usesIds || loose)) {
            loose += u.content.text;
            return;
          }
          if (!id && !text && !held && !messageId) {
            loose += u.content.text; // can't tell yet: an agent without ids, or a notice before the answer
            return;
          }
          if (toolSince) {
            // What came before the tool was the agent's progress, not the answer.
            toolSince = false;
            startMessage();
            held = '';
            if (text) {
              text = '';
              call(onReset);
            }
          } else if (id && messageId && id !== messageId) {
            release(); // the message before was part of the answer
            startMessage();
          }
          if (id) messageId = id;
          if (!holding) return void show(u.content.text);
          held += u.content.text;
          if (held.length > HOLD_CHARS || /\n/.test(held)) release();
        }
        return;
      }
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        refused += 1;
        return write({ id: msg.id, result: refusal(msg.params && msg.params.options) });
      }
      // Anything else the agent asks of Call.md (files, a terminal): Call.md offers none.
      if (msg.method && msg.id !== undefined) write({ id: msg.id, error: { code: -32601, message: 'Not offered by Call.md' } });
    });
    (async () => {
      await request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      let session;
      try {
        session = await request('session/new', { cwd: folder, mcpServers: [] });
      } catch (error) {
        return finish({ ok: false, reason: error && error.code === AUTH_REQUIRED ? 'signed out' : 'failed' });
      }
      sessionId = session && session.sessionId;
      stage = 'session';
      if (!sessionId) return finish({ ok: false, reason: 'failed' });
      // Limited to the folder or nothing: the mode it must start in isn't on (an older Codex, a company's rules), so the
      // question isn't sent. No other mode is set after it: that would replace the limit.
      if (agent.mode && (!session.modes || session.modes.currentModeId !== agent.mode)) return finish({ ok: false, reason: 'no limit' });
      const modes = (session.modes && Array.isArray(session.modes.availableModes) ? session.modes.availableModes : []).map((m) => m && m.id);
      if (agent.id === 'codex' && !agent.mode && !modes.includes('read-only')) return finish({ ok: false, reason: 'failed' });
      if (!agent.mode && modes.includes('read-only')) await request('session/set_mode', { sessionId, modeId: 'read-only' });
      if (agent.namesMessages) await request('session/set_title', { sessionId, title: 'Call.md' }).catch(() => log('warn', 'the session could not be named', { agent: agent.id }));
      if (cancelledFor) return finish({ ok: false, reason: cancelledFor });
      stage = 'answering';
      const r = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: String(prompt) }] });
      const stopReason = (r && r.stopReason) || 'end_turn';
      if (cancelledFor) return finish({ ok: false, reason: cancelledFor, text });
      if (!usesIds && loose) {
        // An agent that never named its messages: what came was its answer.
        held = loose + held;
        loose = '';
      }
      release(); // the turn ended: what was held is the answer
      // Ended without an answer, but the adapter spoke (a usage limit, a server error, a refused model): a failure, its
      // words in the log only.
      if (!text && loose) return finish({ ok: false, reason: 'failed', stopReason });
      finish({ ok: true, stopReason, text });
    })().catch((error) => finish({ ok: false, reason: cancelledFor || (error && error.code === AUTH_REQUIRED ? 'signed out' : 'failed') }));
  });
}

/** Which agents can answer here: [{ id, name, ready, reason }], Codex first; Claude only when allowed. */
function agents(opts = {}) {
  return AGENTS.map((a) => {
    const how = adapterFor(a.id, opts);
    return { id: a.id, name: a.name, ready: !how.reason, reason: how.reason || null };
  });
}

module.exports = { failureFromWords, cleanAgentError, descendants, endTree, AGENTS, CLAUDE_ALLOWED, CODEX_ADAPTER, HOST, AUTH_REQUIRED, searchFolders, findProgram, adapterFor, refusal, ask, agents, utilityFork, quietCodexConfig, READ_ONLY_ARGS, NO_COMMANDS, startArgs, codexServers, folderOnlyArgs, folderMode, mcpServerNames, lookUpShortPath, onPathChecked, hostError };
