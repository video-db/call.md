'use strict';

/**
 * Whether VideoDB is set up for ChatGPT, asked of the person's own Codex without a model call: its app-server's
 * mcpServerStatus/list lists every MCP server Codex would use, including `codex_apps`, the connectors of the ChatGPT
 * account Codex is signed in with (served from chatgpt.com). So:
 *   account  VideoDB's connector is connected in that ChatGPT account (on the web and in the app alike)
 *   codex    VideoDB is added to Codex's own config (https://mcp.videodb.io)
 * Never "connected" in the sense of used: only set up. Needs Codex signed in with ChatGPT for `account`; it says
 * nothing about Claude. No prompt, no tokens, nothing written.
 */

const { spawn: spawnProcess } = require('child_process');
const readline = require('readline');
const { checkFolder } = require('./agent-programs');

const TIMEOUT_MS = 20 * 1000;
const ACCOUNT_WAIT_MS = 2000; // after the servers, for an account/read that may never come

/** What mcpServerStatus/list's servers say: { account, codex, calendar }. */
function fromServers(servers) {
  const list = Array.isArray(servers) ? servers : [];
  const host = (url) => {
    try {
      return new URL(String(url)).hostname;
    } catch {
      return '';
    }
  };
  const isVideoDB = (h) => h === 'videodb.io' || h.endsWith('.videodb.io');
  const apps = list.find((s) => s && s.name === 'codex_apps');
  const account = Boolean(apps && apps.tools && Object.keys(apps.tools).some((t) => /^videodb[._]/i.test(t)));
  const codex = list.some((s) => s && s.name !== 'codex_apps' && (isVideoDB(host(s.httpUrl)) || isVideoDB(host(s.httpOrigin))));
  // A calendar the meetings job can read: a calendar app in the ChatGPT account (codex_apps' tools named for one), or
  // a server of Codex's own named for one.
  const CAL = /calendar|outlook/i;
  const calendar = Boolean(apps && apps.tools && Object.keys(apps.tools).some((t) => CAL.test(t))) || list.some((s) => s && s.name !== 'codex_apps' && CAL.test(String(s.name)));
  return { account, codex, calendar };
}

/**
 * The ChatGPT account Codex is signed in with, from its app-server's account/read (no model call): its email, or null.
 * Only the email is kept; never logged, shown in Settings only.
 */
function emailFrom(result) {
  const a = result && result.account;
  return a && a.type === 'chatgpt' && typeof a.email === 'string' && /^[^\s@]+@[^\s@]+$/.test(a.email) ? a.email : null;
}

/**
 * Asks Codex's app-server (the person's own `codex`): { account, codex, calendar, email } or null when it couldn't tell (not signed
 * in, too old, too slow). Ends it, and what it started, either way.
 *   file:  the person's codex; kill: ends a child and what it started (lib/meetings-job.js killTree)
 */
async function check(file, { spawn = spawnProcess, kill = (c) => c.kill(), timeoutMs = TIMEOUT_MS, env = process.env, allowed = () => true } = {}) {
  const cwd = await checkFolder(env);
  if (!cwd || !allowed()) return null;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32', env });
    } catch {
      return resolve(null);
    }
    let done = false;
    let servers = null;
    let email = null;
    let gotAccount = false;
    const end = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        kill(child);
      } catch {
        // gone
      }
      resolve(result);
    };
    const timer = setTimeout(() => end(null), timeoutMs);
    child.on('error', () => end(null));
    child.on('exit', () => end(null));
    const send = (m) => {
      try {
        child.stdin.write(`${JSON.stringify(m)}\n`);
      } catch {
        end(null);
      }
    };
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.id === 1 && !m.method) {
        if (m.error) return end(null);
        send({ method: 'initialized' });
        send({ id: 3, method: 'account/read', params: {} });
        return send({ id: 2, method: 'mcpServerStatus/list', params: {} });
      }
      if (m.id === 3 && !m.method) {
        email = m.error ? null : emailFrom(m.result); // an older Codex without account/read: no email
        gotAccount = true;
        return servers ? end({ ...servers, email }) : undefined;
      }
      if (m.id === 2 && !m.method) {
        if (m.error) return end(null);
        servers = fromServers(m.result && m.result.data);
        if (gotAccount) return end({ ...servers, email });
        // A Codex that never answers account/read still says what it has, a moment later, without an email.
        setTimeout(() => end({ ...servers, email: null }), ACCOUNT_WAIT_MS).unref();
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'call-md', title: 'Call.md', version: '1' } } });
  });
}

module.exports = { TIMEOUT_MS, fromServers, emailFrom, check };
