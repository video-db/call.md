'use strict';

/**
 * Claude on this computer: the person's own installed, unmodified Claude Code (`claude`), signed in with their own
 * account, run by Call.md as a program, the way Anthropic's Claude Code terms allow (the end user signs in to the
 * unmodified binary themselves; Call.md never touches a credential, offers no Claude login, and doesn't pay for or
 * relay the usage). No ACP adapter and no Agent SDK.
 *
 * An answer about a call: `claude -p` in an empty folder with only the reading tools (Read, Grep, Glob), which Claude
 * Code itself keeps inside it and the call's folder, links included (--restricted, Claude Code 2.1.295 or newer; an older one is
 * never asked). Nothing else is allowed (--permission-mode dontAsk), MCP servers and the person's customizations are off,
 * no session is saved, and the answer streams (stream-json with partial messages). --restricted also leaves out the
 * person's settings file, so a provider, proxy or key helper set there isn't used: the person is told before the
 * first question (lib/answer-here.js agreed), and when an answer fails, the reason is 'own settings'. The same rules as Codex's answers (lib/acp.js): what
 * Claude says before it uses a tool is progress, not the answer; separate messages are paragraphs; an error is never
 * shown as the answer. Resolves the same results as acp.ask.
 */

const fs = require('fs');
const { userPath, claudeConfigDir } = require('./paths');
const path = require('path');
const readline = require('readline');
const { spawn: spawnProcess, execFile } = require('child_process');
const { checkFolder, findProgram } = require('./agent-programs');
const { answersNeedUpdate } = require('./local-agents');

// What Claude Code on this computer is used for, each its own switch, shipped on in 2.0.10 (the person's own
// unmodified Claude Code, signed in by them, as Anthropic's terms allow). Turning one off is a one-line change here:
//   CLAUDE_MEETINGS   the meetings job (meeting detection from the calendar through the person's own connectors)
//   CLAUDE_MCP_CHECK  whether VideoDB's connector, and a calendar, are set up in their Claude (lib/claude-connectors.js)
//   CLAUDE_ANSWERS    Chat with the meeting, on a call's page (lib/claude-direct.js ask)
//   CLAUDE_SUMMARY    the summary after each call, written by Claude Code when chosen (lib/summary-engines.js)
// In development, CALL_MD_DEV=1 with CALL_MD_CLAUDE_MEETINGS (or _MCP_CHECK, _ANSWERS, _SUMMARY) =1 turns one on and =0
// turns it off. The ACP route (lib/acp.js CLAUDE_ALLOWED) stays off: it is built on Anthropic's Agent SDK.
const CLAUDE_MEETINGS = true;
const CLAUDE_MCP_CHECK = true;
const CLAUDE_ANSWERS = true;
const CLAUDE_SUMMARY = true;
const SHIPPED = Object.freeze({ meetings: CLAUDE_MEETINGS, mcpCheck: CLAUDE_MCP_CHECK, answers: CLAUDE_ANSWERS, summary: CLAUDE_SUMMARY });
const DEV_NAMES = Object.freeze({ meetings: 'CALL_MD_CLAUDE_MEETINGS', mcpCheck: 'CALL_MD_CLAUDE_MCP_CHECK', answers: 'CALL_MD_CLAUDE_ANSWERS', summary: 'CALL_MD_CLAUDE_SUMMARY' });
/** Which Claude Code uses are on: as shipped, or as set in development. shipped: for tests of either state. */
function claudeFlags(env = process.env, shipped = SHIPPED) {
  const dev = env && env.CALL_MD_DEV === '1';
  const out = {};
  for (const [k, name] of Object.entries(DEV_NAMES)) out[k] = dev && env[name] === '1' ? true : dev && env[name] === '0' ? false : Boolean(shipped[k]);
  return out;
}
// Only uses shown on the local agent card warrant background status checks.
// A summary checks its own login on demand and must not affect the meetings preference.
const claudeHere = (env = process.env) => {
  const f = claudeFlags(env);
  return f.meetings || f.mcpCheck || f.answers;
};
const ANSWER_LIMIT_MS = 3 * 60 * 1000;
const HOLD_CHARS = 200;
const READ_TOOLS = Object.freeze(['Read', 'Grep', 'Glob']);
// Tools that could change or send anything, turned off by name for the meetings job (lib/meetings-job.js).
const NO_TOOLS = Object.freeze(['Bash', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'TodoWrite', 'KillShell', 'BashOutput', 'SlashCommand']);

/** The arguments for one answer: only the reading tools, and only in its empty working folder and the call's. */
function answerArgs(prompt, reads = null) {
  return [
    '-p', String(prompt),
    ...(reads ? ['--add-dir', reads] : []),
    '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    '--restricted', '--safe-mode',
    '--tools', READ_TOOLS.join(','),
    '--permission-mode', 'dontAsk',
    '--disallowedTools', 'mcp__*',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--no-session-persistence',
  ];
}

// How a person's Claude Code settings reach Anthropic another way than its own sign-in: a key helper, or these in env.
const OWN_KEYS = Object.freeze(['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh']);
const OWN_ENV = /^(ANTHROPIC_(BASE_URL|API_KEY|AUTH_TOKEN|CUSTOM_HEADERS|UNIX_SOCKET|PROFILE|FEDERATION_RULE_ID)|CLAUDE_CODE_(OAUTH_TOKEN|CLIENT_CERT|CLIENT_KEY|CERT_STORE|USE_(BEDROCK|VERTEX|FOUNDRY|MANTLE|ANTHROPIC_AWS|ANTHROPIC_GOOGLE_CLOUD))|HTTPS?_PROXY|ALL_PROXY|NODE_EXTRA_CA_CERTS)$/i;
/** Whether the person's Claude Code settings hold such a setting: true, false or null (can't tell), never which one or its value. */
function ownConnection(env = process.env) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(claudeConfigDir(env), 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (!s || typeof s !== 'object') return null;
    const set = (v) => typeof v === 'string' && !['', '0', 'false'].includes(v.trim().toLowerCase());
    return OWN_KEYS.some((k) => set(s[k])) || Object.entries(s.env || {}).some(([k, v]) => OWN_ENV.test(k) && set(String(v)));
  } catch (error) {
    return error && error.code === 'ENOENT' ? false : null;
  }
}

/** How Claude Code says it's signed in (`claude auth status`, JSON): 'in', 'out', or null when it can't be told. */
/** The Claude account Claude Code is signed in with (`claude auth status`), shown only in Settings; never logged. */
function accountFromAuthStatus(stdout) {
  try {
    const j = JSON.parse(String(stdout || '').trim());
    return j && j.loggedIn === true && typeof j.email === 'string' && /^[^\s@]+@[^\s@]+$/.test(j.email) ? j.email : null;
  } catch {
    return null;
  }
}

function loginFromAuthStatus(error, stdout) {
  try {
    const j = JSON.parse(String(stdout || '').trim());
    if (j && typeof j.loggedIn === 'boolean') return j.loggedIn ? 'in' : 'out';
  } catch {
    // not JSON: an older Claude Code, or an error
  }
  if (/not logged in|please run \/login|log in/i.test(String(stdout || ''))) return 'out';
  return null;
}

/** What a failed run's own words mean, for the meta line (never shown themselves). */
function reasonOf(text) {
  const t = String(text || '');
  if (/unknown option/i.test(t)) return 'needs update'; // older than its version said: it ran nothing
  if (/please run \/login|not logged in|invalid api key|authentication|oauth token/i.test(t)) return 'signed out';
  if (/usage limit|limit reached|rate.?limit|too many requests/i.test(t)) return 'limit';
  if (/overloaded|ECONN|ENOTFOUND|EAI_AGAIN|network|fetch failed|timed? ?out|socket hang up/i.test(t)) return 'offline';
  return 'failed';
}

/** A run's error words for the log: one line, keys and ids taken out, at most 200 characters. */
function cleanError(text) {
  const line = String(text || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  if (!line) return null;
  const clean = line
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_*.-]{6,}/g, '[key]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [token]')
    .replace(/\b(request[ _-]?id|req_)[\w:= -]*[A-Za-z0-9]{6,}/gi, '[id]');
  return Array.from(clean).slice(0, 200).join('');
}

let running = false; // one answer at a time
/**
 * Asks the person's Claude one question from an empty folder with read access to the call (reads). agent: { id: 'claude', name,
 * file } (the `claude` program); version: what it says it is (check), without which nothing is asked. Resolves
 * { ok: true, stopReason, text } or { ok: false, reason: 'not found' | 'busy' | 'recording' | 'needs update' |
 * 'own settings' (see ownConnection) | 'signed out' | 'limit' | 'offline' | 'timeout' | 'cancelled' | 'failed' }. A stop or the time limit ends Claude and
 * what it started at once (kill: lib/meetings-job.js killTree in the app).
 */
function ask({ agent, version = null, folder, reads = null, prompt, onText = () => {}, onReset = () => {}, signal = null, spawn = spawnProcess, kill = (c) => c.kill('SIGKILL'), log = () => {}, limitMs = ANSWER_LIMIT_MS, env = process.env, recording = () => false }) {
  if (!agent || !agent.file) return Promise.resolve({ ok: false, reason: 'not found' });
  if (running) return Promise.resolve({ ok: false, reason: 'busy' });
  if (recording()) return Promise.resolve({ ok: false, reason: 'recording' });
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) return Promise.resolve({ ok: false, reason: 'failed' });
  if (!version || answersNeedUpdate('claude', version)) {
    const reason = version ? 'needs update' : 'failed';
    log('warn', 'Claude answer ended', { ok: false, reason, error: version ? `Claude Code ${version}` : 'no version' });
    return Promise.resolve({ ok: false, reason });
  }
  running = true;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(agent.file, answerArgs(prompt, reads), { cwd: folder, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    } catch {
      running = false;
      return resolve({ ok: false, reason: 'failed' });
    }
    try {
      child.stdin.end(); // -p takes the prompt from its arguments
    } catch {
      // gone
    }
    let text = '';
    let held = '';
    let holding = true;
    let fresh = true;
    let toolSince = false;
    let errorWords = '';
    let result = null; // the run's own last word: { is_error, subtype, result }
    let stopped = null;
    let reached = false; // Claude began to answer, if only with a tool
    let done = false;
    const call = (fn, ...a) => {
      try {
        fn(...a);
      } catch {
        // the caller's
      }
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
    const newMessage = () => {
      // The message before was part of the answer, unless a tool came after it: then it was progress, and goes.
      if (toolSince) held = '';
      else if (held) release();
      holding = true;
      fresh = true;
    };
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      running = false;
      if (!r.ok && (r.reason === 'failed' || r.reason === 'signed out' || r.reason === 'limit' || r.reason === 'offline') && text) call(onReset);
      log(r.ok ? 'info' : 'warn', 'Claude answer ended', { ok: r.ok, reason: r.reason || null, ...(r.ok ? {} : { error: cleanError(errorWords) }) });
      resolve(r);
    };
    const stop = (why) => {
      if (stopped || done) return;
      stopped = why;
      try {
        kill(child);
      } catch {
        // gone
      }
    };
    const limit = setTimeout(() => stop('timeout'), limitMs);
    if (signal) {
      if (signal.aborted) stop('cancelled');
      else signal.addEventListener('abort', () => stop('cancelled'), { once: true });
    }
    child.on('error', () => finish({ ok: false, reason: stopped || 'failed' }));
    if (child.stderr) child.stderr.on('data', (d) => (errorWords = (errorWords + String(d)).slice(-4096)));
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.type === 'result') {
        result = m;
        return;
      }
      if (m.type !== 'stream_event' || !m.event) return;
      reached = true;
      const e = m.event;
      if (e.type === 'message_start') return newMessage();
      if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'tool_use') {
        if (text || held) toolSince = true;
        return;
      }
      if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta' && typeof e.delta.text === 'string') {
        if (toolSince) {
          // What came before the tool was Claude's progress, not the answer.
          toolSince = false;
          held = '';
          holding = true;
          fresh = true;
          if (text) {
            text = '';
            call(onReset);
          }
        }
        if (!holding) return void show(e.delta.text);
        held += e.delta.text;
        if (held.length > HOLD_CHARS || /\n/.test(held)) release();
      }
    });
    // Never reached Claude, and the person's own way there is in the settings an answer doesn't use: said as such.
    const why = (reason) => (['signed out', 'offline', 'failed', 'timeout'].includes(reason) && !reached && ownConnection(env) === true ? 'own settings' : reason);
    child.on('close', (code) => {
      if (stopped) return finish({ ok: false, reason: why(stopped), text });
      if (result && result.is_error) {
        errorWords = String(result.result || result.subtype || errorWords);
        return finish({ ok: false, reason: why(reasonOf(errorWords)) });
      }
      if (code !== 0 && !text && !held) return finish({ ok: false, reason: why(reasonOf(errorWords)) });
      release();
      if (!text) return finish({ ok: false, reason: why('failed') });
      finish({ ok: true, stopReason: (result && result.subtype) || 'end_turn', text });
    });
  });
}

const COMPLETE_LIMIT_MS = 5 * 60 * 1000;
/** No tools, including new built-ins. Older clients that reject these options fall back to VideoDB. */
function completeArgs({ model = 'sonnet' } = {}) {
  return [
    '-p',
    '--output-format', 'json',
    ...(model ? ['--model', model] : []),
    '--safe-mode', '--tools', '', '--disallowedTools', 'mcp__*',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--no-session-persistence',
  ];
}

// Both calls must see the same installed login, without inheriting API credentials, provider overrides or tracing.
function summaryEnv(env) {
  const keep = new Set(['PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR',
    'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']);
  const child = Object.fromEntries(Object.entries(env).filter(([key]) => keep.has(key.toUpperCase())));
  return { ...child, CLAUDE_CODE_SAFE_MODE: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}

/** One short-lived process. Only a successful exit can supply data. Never log a child's output. */
function runJson({ file, spawn, kill, cwd, env }, args, input, limitMs) {
  return new Promise((resolve) => {
    let child;
    let out = '';
    let errorWords = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      resolve(result);
    };
    const stop = (reason) => {
      if (done) return;
      finish({ ok: false, reason });
      // Inherited pipes can outlive the process. Don't wait for close before allowing fallback.
      try {
        kill(child);
      } catch {
        // already gone
      }
    };
    const limit = setTimeout(() => stop('timeout'), limitMs);
    try {
      child = spawn(file, args, { cwd, env, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    } catch {
      return finish({ ok: false, reason: 'failed' });
    }
    child.on('error', () => finish({ ok: false, reason: 'failed' }));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (done) return;
      out += d;
      if (out.length > 4 * 1024 * 1024) stop('failed');
    });
    child.stdout.on('error', () => stop('failed'));
    if (child.stderr) {
      child.stderr.on('data', (d) => (errorWords = (errorWords + String(d)).slice(-4096)));
      child.stderr.on('error', () => stop('failed'));
    }
    child.on('close', (code) => {
      if (done) return;
      let value;
      try {
        value = JSON.parse(out);
      } catch {
        return finish({ ok: false, reason: reasonOf(errorWords) });
      }
      if (code !== 0 || value?.is_error) {
        const reason = value?.loggedIn === false ? 'signed out' : reasonOf(typeof value?.result === 'string' ? value.result : errorWords);
        return finish({ ok: false, reason });
      }
      finish({ ok: true, value });
    });
    if (input !== null) {
      // An early exit can break the pipe asynchronously while writing a long transcript.
      child.stdin.on('error', () => stop('failed'));
      try {
        child.stdin.end(input);
      } catch {
        stop('failed');
      }
    }
  });
}

/** Check the login before sending a transcript, even when a configured API key would otherwise work. */
async function complete({ agent, prompt, model = 'sonnet', spawn = spawnProcess, kill = (c) => c.kill('SIGKILL'), log = () => {}, limitMs = COMPLETE_LIMIT_MS, env = process.env, tmp = require('os').tmpdir(), canSend = () => true }) {
  if (!agent || !agent.file) return { ok: false, reason: 'not found' };
  let cwd;
  try {
    cwd = fs.mkdtempSync(userPath(path.join(tmp, 'callmd-claude-')));
    const context = { file: agent.file, spawn, kill, cwd, env: summaryEnv(env) };
    const auth = await runJson(context, ['auth', 'status'], null, Math.min(limitMs, 15000));
    if (!auth.ok) return auth;
    if (auth.value?.loggedIn !== true || auth.value.authMethod !== 'claude.ai') return { ok: false, reason: 'signed out' };
    if (!canSend()) return { ok: false, reason: 'failed' };
    const r = await runJson(context, completeArgs({ model }), String(prompt), limitMs);
    const v = r.value;
    const ok = v?.type === 'result' && v.subtype === 'success' && v.is_error === false && typeof v.result === 'string' && v.result.trim();
    const reason = r.reason || 'failed';
    log(ok ? 'info' : 'warn', 'Claude text ended', { ok: Boolean(ok), reason: ok ? null : reason });
    return ok ? { ok: true, text: v.result } : { ok: false, reason };
  } catch {
    return { ok: false, reason: 'failed' };
  } finally {
    if (cwd) {
      try {
        fs.rmSync(userPath(cwd), { recursive: true, force: true });
      } catch {
        // a leftover temporary folder
      }
    }
  }
}

/** `claude auth status` and `claude --version`, for Settings' card: { signedIn, version }. Never throws. */
async function check(file, { run = execFile, env = process.env, allowed = () => true } = {}) {
  const cwd = await checkFolder(env);
  if (!cwd || !allowed()) return { signedIn: null, account: null, version: null };
  const once = (args) => new Promise((resolve) => {
    try {
      run(file, args, { cwd, timeout: 15000, windowsHide: true, env }, (error, stdout) => resolve({ error, stdout: String(stdout || '') }));
    } catch (error) {
      resolve({ error, stdout: '' });
    }
  });
  return Promise.all([once(['auth', 'status']), once(['--version'])]).then(([auth, ver]) => ({
    signedIn: loginFromAuthStatus(auth.error, auth.stdout),
    account: accountFromAuthStatus(auth.stdout),
    version: ver.error ? null : (String(ver.stdout).match(/(\d+)\.(\d+)\.(\d+)/) || [null])[0],
  }));
}

/** Claude Code on this computer: { id, name, file } or { id, reason: 'not found' }. */
function agentFor({ find = findProgram, env = process.env } = {}) {
  const file = find('claude', { env });
  return file ? { id: 'claude', name: 'Claude', file } : { id: 'claude', reason: 'not found' };
}

module.exports = { CLAUDE_MEETINGS, CLAUDE_MCP_CHECK, CLAUDE_ANSWERS, CLAUDE_SUMMARY, SHIPPED, claudeFlags, claudeHere, READ_TOOLS, NO_TOOLS, answerArgs, ownConnection, completeArgs, complete, loginFromAuthStatus, accountFromAuthStatus, reasonOf, cleanError, ask, check, agentFor, exists: (f) => fs.existsSync(f) };
