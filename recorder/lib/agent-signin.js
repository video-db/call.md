'use strict';

/**
 * Signing in to Codex or Claude Code without a terminal: Call.md runs the agent's own sign-in in the background, which
 * opens the person's browser, and checks again when it ends. Nothing is typed into it, nothing it prints is kept, and
 * no credential passes through Call.md: the agent stores its own sign-in, as when the person runs it themselves.
 *
 *   codex:  `codex login` (ChatGPT sign-in in the browser; it waits for the browser to come back to it)
 *   claude: `claude auth login --claudeai` (the Claude subscription sign-in in the browser)
 */

const { spawn: spawnProcess } = require('child_process');

const LIMIT_MS = 5 * 60 * 1000; // a sign-in left open in the browser
const ARGS = Object.freeze({ codex: Object.freeze(['login']), claude: Object.freeze(['auth', 'login', '--claudeai']) });

const running = new Map(); // agent → child

/**
 * Whether a sign-in for this agent is under way. Settings doesn't show it as checking: the agent's own sign-in waits
 * for the browser for up to LIMIT_MS, and a closed browser would leave a spinner that long. The engine keeps its Sign in
 * (signed-out), so the person can sign in again, and it turns ready when the sign-in ends.
 */
const busy = (agent) => running.has(agent);

/**
 * Starts the agent's sign-in. Resolves { ok: true } when it exits 0, else { ok: false, reason: 'busy' | 'failed' |
 * 'timeout' | 'replaced' (a newer sign-in for the same agent took its place) }; never throws. kill: ends it and what it started (lib/meetings-job.js killTree in the app).
 */
function start(agent, file, { spawn = spawnProcess, kill = (c) => c.kill('SIGKILL'), limitMs = LIMIT_MS, env = process.env } = {}) {
  const args = ARGS[agent];
  if (!args || !file) return Promise.resolve({ ok: false, reason: 'failed' });
  // Sign in again while one waits (its browser closed, say): the waiting one ends and a new one opens the browser.
  if (running.has(agent)) {
    const old = running.get(agent);
    running.delete(agent);
    try {
      kill(old);
    } catch {
      // gone
    }
  }
  return new Promise((resolve) => {
    let child;
    let timedOut = false;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const replaced = running.get(agent) !== child;
      if (!replaced) running.delete(agent);
      resolve(replaced ? { ok: false, reason: 'replaced' } : r);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        kill(child);
      } catch {
        // gone
      }
    }, limitMs);
    try {
      child = spawn(file, [...args], { env, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true, detached: process.platform !== 'win32' });
    } catch {
      return finish({ ok: false, reason: 'failed' });
    }
    running.set(agent, child);
    child.on('error', () => finish({ ok: false, reason: timedOut ? 'timeout' : 'failed' }));
    child.on('close', (code) => finish(timedOut ? { ok: false, reason: 'timeout' } : code === 0 ? { ok: true } : { ok: false, reason: 'failed' }));
  });
}

module.exports = { ARGS, LIMIT_MS, busy, start };
