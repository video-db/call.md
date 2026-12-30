'use strict';

/**
 * Whether VideoDB is set up in the person's Claude, asked of their own Claude Code without a model call:
 * `claude mcp list` lists every MCP server Claude Code would use, with a health check. Those named "claude.ai …" are
 * the connectors of the Claude account it is signed in with (the same as in the Claude app and on claude.ai); the
 * others are Claude Code's own (its config, plugins). So:
 *   account  VideoDB's connector in the Claude account ("claude.ai VideoDB: https://mcp.videodb.io/…")
 *   code     VideoDB added to Claude Code itself (its config or a plugin)
 * each with its health as Claude Code reports it: 'ready' (✔ Connected), 'needs-auth' (Needs authentication), or
 * 'failed' (anything else). Nothing is changed; no prompt, no tokens. `claude mcp list` has no JSON output (2.1), so
 * its lines are read: "<name>: <url or command> [(<type>)] - <status>".
 *
 * A calendar is any of those servers named for one (Google Calendar, Outlook, Microsoft 365): the meetings job needs
 * one to read, so Settings can ask for it before a run (calendar: its health, or null when there's none).
 */

const { checkFolder } = require('./agent-programs');
const { execFile } = require('child_process');

const TIMEOUT_MS = 30 * 1000;

function host(text) {
  try {
    return new URL(String(text)).hostname;
  } catch {
    return '';
  }
}
const isVideoDB = (h) => h === 'videodb.io' || h.endsWith('.videodb.io');
function health(status) {
  const s = String(status || '');
  if (/\bconnected\b/i.test(s) && !/not connected|disconnected/i.test(s)) return 'ready';
  if (/needs auth/i.test(s)) return 'needs-auth';
  return 'failed';
}

const CALENDAR_NAME = /calendar|outlook|microsoft 365/i;

/** What `claude mcp list` printed: { account, code, accountHealth, codeHealth, calendar } (health null when absent). */
function fromList(text) {
  let account = null;
  let code = null;
  let calendar = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^(.+?):\s+(.+?)(?:\s+\([^)]*\))?\s+-\s+(\S.*)$/);
    if (!m) continue;
    const h = health(m[3]);
    const better = (was) => (was === 'ready' || h === 'ready' ? 'ready' : was || h);
    if (CALENDAR_NAME.test(m[1])) calendar = better(calendar);
    if (!isVideoDB(host(m[2]))) continue;
    if (/^claude\.ai\s/i.test(m[1])) account = better(account);
    else code = better(code);
  }
  return { account: Boolean(account), code: Boolean(code), accountHealth: account, codeHealth: code, calendar };
}

/**
 * Asks the person's Claude Code: the result of fromList, or null when it couldn't tell (not installed, too old, too
 * slow). Run in the home folder, so no project's .mcp.json is read.
 */
async function check(file, { run = execFile, timeoutMs = TIMEOUT_MS, env = process.env, allowed = () => true } = {}) {
  const cwd = await checkFolder(env);
  if (!cwd || !allowed()) return null;
  return new Promise((resolve) => {
    try {
      run(file, ['mcp', 'list'], { timeout: timeoutMs, windowsHide: true, env, cwd, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        const out = String(stdout || '');
        if (error && !/https?:\/\//.test(out)) return resolve(null);
        resolve(fromList(out));
      });
    } catch {
      resolve(null);
    }
  });
}

module.exports = { TIMEOUT_MS, fromList, check };
