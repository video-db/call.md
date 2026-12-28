'use strict';

/**
 * The agents on this computer, as Settings › Assistants › On this computer shows them (#codex-status, #codex-fix,
 * #claude-status, #claude-fix): one state each and, when there is one, the fix. Ready, not on this computer, signed
 * out (the agent's own status command, or a run that found it so), or too old for Call.md (its version below the
 * oldest Call.md was tested with). No Electron here: main.js runs the commands and passes what they said.
 *   codex   the person's Codex, over ACP (lib/acp.js)
 *   claude  the person's own Claude Code, run as it is (lib/claude-direct.js)
 */

const AGENTS = Object.freeze({
  codex: Object.freeze({
    name: 'Codex',
    minVersion: '0.175.0', // the oldest the ACP adapter was tested with
    // Where an answer or a summary runs with Codex limited to its folder (lib/acp.js folderOnlyArgs), and the permission
    // says so (lib/answer-here.js). Codex's own sandbox does it, another one on each system, so a system is added here
    // once the real Codex has been checked on it. Elsewhere Codex works in read-only mode.
    folderOnlyOn: Object.freeze(['darwin']),
    // OpenAI's Codex documentation; updating is its install step again
    urls: Object.freeze({ install: 'https://developers.openai.com/codex/cli', signin: 'https://developers.openai.com/codex/auth', update: 'https://developers.openai.com/codex/cli' }),
  }),
  claude: Object.freeze({
    name: 'Claude Code',
    minVersion: '2.0.0', // stream-json with partial messages, --strict-mcp-config, auth status
    // --restricted, which keeps an answer's reading inside the call's folder (lib/claude-direct.js): from 2.1.248, and
    // from 2.1.295 it and --tools also hold for tools that Claude Code adds after its start
    answersVersion: '2.1.295',
    // Anthropic's Claude Code documentation
    urls: Object.freeze({ install: 'https://code.claude.com/docs/en/setup#install-claude-code', signin: 'https://code.claude.com/docs/en/authentication', update: 'https://code.claude.com/docs/en/setup#update-claude-code' }),
  }),
});
const FIX_TEXT = Object.freeze({ install: 'How to install', signin: 'How to sign in', update: 'How to update' });

/** "codex-cli 0.177.3", "2.1.346 (Claude Code)" (any text holding a version) → 'x.y.z', else null. */
function parseVersion(text) {
  const m = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

/** Whether version a is older than b (both 'x.y.z'). */
function older(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i];
  return false;
}

/** Whether an agent is too old to answer about a call, though it may do for the rest (false when its version is unknown). */
function answersNeedUpdate(agent, version) {
  const least = AGENTS[agent] && AGENTS[agent].answersVersion;
  return Boolean(least && version && older(version, least));
}

function statesFor(name) {
  return {
    ready: { text: `${name} is ready`, fix: null },
    'not-found': { text: `${name} isn't on this computer`, fix: 'install' },
    'signed-out': { text: `Sign in to ${name}`, fix: 'signin' },
    'needs-update': { text: `${name} needs an update`, fix: 'update' },
  };
}

/**
 * An agent's card: { state, text, fix, fixText }.
 *   agent:    'codex' or 'claude'
 *   found:    whether it is on this computer
 *   signedIn: 'in' | 'out' | null (null: couldn't tell, so not said)
 *   version:  'x.y.z' or null (unknown: not said)
 *   answers:  for Chat with the meeting, which may need a newer one
 */
function status({ agent = 'codex', found, signedIn = null, version = null, answers = false }) {
  const a = AGENTS[agent] || AGENTS.codex;
  let state = 'ready';
  if (!found) state = 'not-found';
  else if (signedIn === 'out') state = 'signed-out';
  else if (version && (older(version, a.minVersion) || (answers && answersNeedUpdate(agent, version)))) state = 'needs-update';
  const s = statesFor(a.name)[state];
  return { state, text: s.text, fix: s.fix, fixText: s.fix ? FIX_TEXT[s.fix] : null };
}

/**
 * Claude Code's ready line names what it is used for (lib/claude-direct.js claudeFlags): "Ready · meetings, and checks
 * VideoDB in Claude", or one of them. uses: ['meetings', 'mcp-check', 'answers'].
 */
function readyLine(uses) {
  const parts = [];
  if (uses.includes('meetings')) parts.push('meetings');
  if (uses.includes('mcp-check')) parts.push('checks VideoDB in Claude');
  if (uses.includes('answers')) parts.push('answers');
  if (!parts.length) return 'Ready';
  return `Ready · ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}` : parts[0]}`;
}

/** The page a fix opens for an agent, or null for anything else. */
function fixUrl(fix, agent = 'codex') {
  const a = AGENTS[agent];
  return a && Object.prototype.hasOwnProperty.call(a.urls, fix) ? a.urls[fix] : null;
}

module.exports = { AGENTS, FIX_TEXT, parseVersion, older, answersNeedUpdate, status, readyLine, fixUrl };
