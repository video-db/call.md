'use strict';

// Who writes the summary, and whose credits it uses. In 2.0.8 VideoDB is the only engine that can be chosen.

const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../lib/summary-engines');

// Claude Code ships on (lib/claude-direct.js SHIPPED); these cases check it switched off, as development can set.
const CLAUDE_ENV = ['CALL_MD_DEV', 'CALL_MD_CLAUDE_MEETINGS', 'CALL_MD_CLAUDE_MCP_CHECK', 'CALL_MD_CLAUDE_ANSWERS', 'CALL_MD_CLAUDE_SUMMARY'];
function claudeOff(t) {
  const was = Object.fromEntries(CLAUDE_ENV.map((k) => [k, process.env[k]]));
  process.env.CALL_MD_DEV = '1';
  for (const k of CLAUDE_ENV.slice(1)) process.env[k] = '0';
  t.after(() => { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}

test('VideoDB by default, saying it uses your VideoDB credits; Claude shown as coming soon, saying whose credits it will use (Claude Code switched off)', (t) => {
  claudeOff(t);
  const c = E.engineChoice({});
  assert.equal(c.engine, 'videodb');
  assert.deepEqual(c.engines.map((e) => [e.id, e.available]), [['videodb', true], ['codex', true], ['claude', false]]);
  assert.equal(c.engines[0].note, 'Uses your VideoDB credits.');
  assert.equal(c.engines[1].note, 'Uses your Codex on this computer.');
  assert.equal(c.engines[2].note, 'Coming soon. It will use your Claude plan, through Claude Code on this computer.');
});

test('Claude can\'t be chosen yet, and a saved choice that isn\'t available reads as VideoDB (Claude Code switched off)', (t) => {
  claudeOff(t);
  assert.equal(E.chooseEngine('claude'), null);
  assert.equal(E.chooseEngine('chatgpt'), null);
  assert.deepEqual(E.chooseEngine('videodb'), { summary_engine: 'videodb' });
  assert.equal(E.engineOf({ summary_engine: 'claude' }), 'videodb');
  assert.equal(E.engineOf({ summary_engine: 42 }), 'videodb');
  assert.equal(E.engineOf(null), 'videodb');
});

test('with CLAUDE_SUMMARY on, Claude can be chosen, written by Claude Code on the person\'s Claude plan', () => {
  const on = { CALL_MD_DEV: '1', CALL_MD_CLAUDE_SUMMARY: '1' };
  assert.equal(require('../lib/claude-direct').CLAUDE_SUMMARY, true, 'on as shipped (2.0.10)');
  const c = E.engineChoice({ summary_engine: 'claude' }, on);
  assert.equal(c.engine, 'claude');
  assert.deepEqual(c.engines.map((e) => [e.id, e.available]), [['videodb', true], ['codex', true], ['claude', true]]);
  assert.equal(c.engines[2].note, 'Uses your Claude plan, through Claude Code on this computer.');
  assert.deepEqual(E.chooseEngine('claude', on), { summary_engine: 'claude' });
  assert.deepEqual(E.chooseEngine('claude', {}), { summary_engine: 'claude' }, 'as shipped');
  assert.equal(E.chooseEngine('claude', { CALL_MD_DEV: '1', CALL_MD_CLAUDE_SUMMARY: '0' }), null, 'switched off in development');
  assert.deepEqual(E.chooseEngine('claude', { CALL_MD_CLAUDE_SUMMARY: '0' }), E.chooseEngine('claude', {}), 'never outside development');
  for (const e of E.engines(on)) assert.doesNotMatch(e.note, /API key|API credits/i, 'never an API key');
});
