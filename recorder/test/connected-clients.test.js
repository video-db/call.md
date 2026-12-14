'use strict';

// "Connected", from VideoDB's connected clients (lib/connected-clients.js), shown only with its flag on.

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../lib/connected-clients');

const NOW = Date.parse('2026-12-12T10:00:00Z');
const at = (min) => new Date(NOW - min * 60000).toISOString();

test('grouped by family, the latest use kept; Call.md\'s own connection, low confidence, revoked and odd items left out', () => {
  const answer = {
    clients: [
      { connection_id: 'c1', client: { family: 'claude', confidence: 0.9 }, connected_at: at(9000), last_api_used_at: at(60), last_tool_call_at: at(30), authorization_state: 'active', access_token: 'secret', redirect_uri: 'https://x', tool: 'search' },
      { connection_id: 'c2', client: { family: 'claude', confidence: 'high' }, connected_at: at(100), last_api_used_at: at(2), last_tool_call_at: null, authorization_state: 'active' },
      { connection_id: 'self', client: { family: 'chatgpt', confidence: 1 }, connected_at: at(5), authorization_state: 'active' },
      { connection_id: 'c3', client: { family: 'chatgpt', confidence: 0.2 }, connected_at: at(5) },
      { connection_id: 'c4', client: { family: 'codex', confidence: 'low' }, connected_at: at(5) },
      { connection_id: 'c5', client: { family: 'claude_code', confidence: 0.8 }, connected_at: at(5), authorization_state: 'revoked' },
      { connection_id: 'c6', client: { family: 'cursor', confidence: 1 }, connected_at: at(5) },
      null, 'x', { client: null },
    ],
  };
  const got = C.readClients(answer, { self: 'self' });
  assert.deepEqual(Object.keys(got), ['claude']);
  assert.deepEqual(got.claude, { connectedAt: Date.parse(at(9000)), lastToolAt: Date.parse(at(30)), lastApiAt: Date.parse(at(2)) });
  assert.doesNotMatch(JSON.stringify(got), /secret|redirect|search/, 'no token, address or tool kept');
  for (const junk of [null, undefined, 'x', 7, {}, { clients: 'x' }]) assert.deepEqual(C.readClients(junk), {});
  assert.deepEqual(Object.keys(C.readClients([{ client: { family: 'chatgpt', confidence: 0.7 }, connected_at: at(1) }])), ['chatgpt'], 'a bare list too');
});

test('the words: used, else last activity, else Connected; never "disconnected" for no activity', () => {
  assert.equal(C.connectedLine({ lastToolAt: NOW - 2 * 60000, lastApiAt: NOW - 60000 }, NOW), '✓ Connected · used 2 min ago');
  assert.equal(C.connectedLine({ lastToolAt: null, lastApiAt: NOW - 3 * 3600000 }, NOW), '✓ Connected · last activity 3 h ago');
  assert.equal(C.connectedLine({ lastToolAt: null, lastApiAt: null, connectedAt: NOW - 1 }, NOW), 'Connected');
  assert.equal(C.connectedLine({ lastToolAt: NOW - 20 * 86400000 }, NOW), '✓ Connected · used 20 days ago');
  assert.equal(C.connectedLine(null, NOW), null);
});

test('a quiet hint after two weeks without use; none with no activity at all', () => {
  assert.equal(C.staleHint('claude', { lastToolAt: Date.parse('2026-12-03T09:00:00Z') }, Date.parse('2026-12-18T10:00:00Z')), "Claude hasn't used VideoDB since 3 Dec. Check?");
  assert.equal(C.staleHint('claude', { lastToolAt: NOW - 13 * 86400000 }, NOW), null);
  assert.equal(C.staleHint('chatgpt', { lastToolAt: null, lastApiAt: null }, NOW), null);
  assert.equal(C.staleHint('cursor', { lastToolAt: 1 }, NOW), null);
});
