'use strict';
// A stand-in ACP agent for acp.test.js: JSON-RPC over stdio, driven by FAKE_ACP (signed-out, slow, write, crash, no-readonly, preamble, long-preamble, provider-error, auth-at-prompt, error-only).
const readline = require('readline');
const fs = require('fs');
const mode = process.env.FAKE_ACP || 'ok';
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const seen = [];
let cancelled = false;
let promptId = null;
let nextOwn = 1000;
const ownWaits = new Map();
const record = () => process.env.FAKE_ACP_LOG && fs.writeFileSync(process.env.FAKE_ACP_LOG, JSON.stringify({ seen, env: { CODEX_PATH: process.env.CODEX_PATH || null, ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE || null }, cwd: process.cwd() }));
const askClient = (method, params) => new Promise((res) => { const id = nextOwn++; ownWaits.set(id, res); send({ id, method, params }); });
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && !m.method && ownWaits.has(m.id)) { const r = ownWaits.get(m.id); ownWaits.delete(m.id); seen.push({ answer: m.result || m.error }); record(); return r(m); }
  seen.push({ method: m.method, params: m.params });
  record();
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'chat-gpt', name: 'ChatGPT' }] } });
  if (m.method === 'session/new') {
    if (mode === 'signed-out') return send({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
    // FAKE_MODES: the modes offered, the last one on.
    const modes = process.env.FAKE_MODES ? process.env.FAKE_MODES.split(',') : mode === 'no-readonly' ? ['default'] : ['read-only', 'agent'];
    return send({ id: m.id, result: { sessionId: 's-1', modes: { currentModeId: modes.at(-1), availableModes: modes.map((id) => ({ id, name: id })) } } });
  }
  if (m.method === 'session/set_mode' || m.method === 'session/set_title') return send({ id: m.id, result: {} });
  if (m.method === 'session/cancel') { cancelled = true; if (promptId !== null && mode !== 'ignore-cancel') send({ id: promptId, result: { stopReason: 'cancelled' } }); return; }
  if (m.method === 'session/prompt') {
    promptId = m.id;
    if (mode === 'crash') process.exit(3);
    const chunk = (text, messageId) => send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', ...(messageId ? { messageId } : {}), content: { type: 'text', text } } } });
    if (mode === 'preamble' || mode === 'long-preamble') {
      // As Codex does: what it will do, a tool, then the answer in two messages.
      chunk("I'll read the transcript ", 'm1');
      chunk(mode === 'long-preamble' ? `to check the price.\n${'More of what I will do. '.repeat(10)}` : 'to check the price.', 'm1');
      send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'tool_call', kind: 'read', title: 'Read transcript.md' } } });
      send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'tool_call_update', status: 'completed' } } });
      chunk('We agreed on ', 'm2');
      chunk('$40 a seat.', 'm2');
      chunk('Next: send the contract.', 'm3');
      return send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
    send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'tool_call', kind: 'read', title: 'Read transcript.md' } } });
    if (mode === 'write') {
      const r = await askClient('session/request_permission', { sessionId: 's-1', toolCall: { kind: 'execute', title: 'printf x > notes.txt' }, options: [{ optionId: 'a1', kind: 'allow_once', name: 'Allow' }, { optionId: 'r1', kind: 'reject_once', name: 'Reject' }] });
      const f = await askClient('fs/write_text_file', { sessionId: 's-1', path: '/tmp/x', content: 'x' });
      chunk(r.result.outcome.optionId === 'r1' && f.error ? 'Not written.' : 'WROTE');
      return send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
    if (mode === 'slow' || mode === 'ignore-cancel') { const t = setInterval(() => { if (!cancelled) chunk('.\n', 'm-slow'); }, 20); return void t; }
    if (mode === 'error-only') {
      // Only the adapter's own words (no message id), then the turn ends as if all went well.
      chunk('You exceeded your current quota, please check your plan and billing details. request id: req_q1\n\n');
      return send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
    if (mode === 'provider-error' || mode === 'auth-at-prompt') {
      // As codex-acp does for a client without typed failures: the provider's error as text without a message id.
      chunk('We agreed', 'm1');
      chunk('unexpected status 401 Unauthorized: Incorrect API key provided: sk-proj-****0000, cf-ray: a6f0-DEL, request id: req_abc123\n\n');
      if (mode === 'auth-at-prompt') return send({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
      return send({ id: m.id, error: { code: -32603, message: 'Internal error' } });
    }
    chunk('We agreed on ');
    chunk('$40 a seat.');
    return send({ id: m.id, result: { stopReason: 'end_turn' } });
  }
});
