'use strict';

/**
 * "Connected", from VideoDB: which assistant families VideoDB authorised for the account, and when each last used it.
 * VideoDB's answer (a proposed GET /account/mcp-clients, read with Call.md's own token) lists connections:
 *   { connection_id, client: { family, confidence }, connected_at, last_api_used_at, last_tool_call_at, authorization_state }
 * Only those words are read; tokens, hashes, redirect addresses, tool names, arguments and results are never kept.
 * Nothing calls the route until it exists, and the words show only with SHOW_CONNECTED (lib/assistants.js).
 *
 * Connected means VideoDB authorised that family, not that the connector is still installed there, so the words stay
 * that modest, and no activity is never taken as disconnected. A token refresh is not use.
 */

const FAMILIES = Object.freeze(['claude', 'chatgpt', 'codex', 'claude_code']);
const NAMES = Object.freeze({ claude: 'Claude', chatgpt: 'ChatGPT', codex: 'Codex', claude_code: 'Claude Code' });
const STALE_MS = 14 * 24 * 60 * 60 * 1000; // after this long unused, a quiet hint to check
const MIN_CONFIDENCE = 0.5;

const when = (v) => {
  const t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) && t > 0 ? t : null;
};
const sure = (c) => (typeof c === 'number' ? c >= MIN_CONFIDENCE : c !== 'low');

/**
 * The families VideoDB authorised, grouped: { [family]: { connectedAt, lastToolAt, lastApiAt } } with times in ms (or
 * null): connected since the first of that family's connections, last used at the latest. Call.md's own connection (self), low-confidence families,
 * revoked ones and anything malformed are left out.
 */
function readClients(answer, { self = null } = {}) {
  const items = Array.isArray(answer) ? answer : answer && Array.isArray(answer.clients) ? answer.clients : answer && Array.isArray(answer.data) ? answer.data : [];
  const out = {};
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (self && item.connection_id === self) continue;
    const client = item.client && typeof item.client === 'object' ? item.client : {};
    const family = client.family;
    if (!FAMILIES.includes(family) || !sure(client.confidence)) continue;
    if (item.authorization_state !== undefined && item.authorization_state !== 'active') continue;
    const was = out[family] || { connectedAt: null, lastToolAt: null, lastApiAt: null };
    const pick = (f) => (a, b) => (a === null ? b : b === null ? a : f(a, b));
    const later = pick(Math.max);
    out[family] = { connectedAt: pick(Math.min)(was.connectedAt, when(item.connected_at)), lastToolAt: later(was.lastToolAt, when(item.last_tool_call_at)), lastApiAt: later(was.lastApiAt, when(item.last_api_used_at)) };
  }
  return out;
}

/** "2 min ago", "3 h ago", "4 days ago". */
function ago(ms, now) {
  const min = Math.max(0, Math.round((now - ms) / 60000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return `${d} ${d === 1 ? 'day' : 'days'} ago`;
}

/** The words for a family VideoDB authorised: "✓ Connected · used 2 min ago", "✓ Connected · last activity …", or "Connected". */
function connectedLine(entry, now = Date.now()) {
  if (!entry) return null;
  if (entry.lastToolAt) return `✓ Connected · used ${ago(entry.lastToolAt, now)}`;
  if (entry.lastApiAt) return `✓ Connected · last activity ${ago(entry.lastApiAt, now)}`;
  return 'Connected';
}

/** A quiet hint when a family hasn't used VideoDB for over two weeks: "Claude hasn't used VideoDB since 3 Dec. Check?" */
function staleHint(family, entry, now = Date.now()) {
  const last = entry ? Math.max(entry.lastToolAt || 0, entry.lastApiAt || 0) : 0;
  if (!last || now - last <= STALE_MS || !NAMES[family]) return null;
  const date = new Date(last).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return `${NAMES[family]} hasn't used VideoDB since ${date}. Check?`;
}

module.exports = { FAMILIES, STALE_MS, readClients, connectedLine, staleHint };
