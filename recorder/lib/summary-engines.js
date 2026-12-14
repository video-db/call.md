'use strict';

/**
 * Which engine writes the summary after each call, and whose credits it uses. Settings shows every engine;
 * only an available one can be chosen. VideoDB always is. Claude is written by the person's own Claude Code on this
 * computer (lib/claude-direct.js complete), on their Claude plan; it can be chosen only while CLAUDE_SUMMARY is on,
 * which waits for VideoDB's Commercial Terms point with Anthropic, and until then shows as coming soon. Whenever
 * Claude Code can't write it, VideoDB does (lib/recorder.js summarizeMeeting). lib/summary-ai.js has the prompt.
 */

const { claudeFlags } = require('./claude-direct');

const VIDEODB = Object.freeze({ id: 'videodb', name: 'VideoDB', available: true, note: 'Uses your VideoDB credits.' });
const CODEX = Object.freeze({ id: 'codex', name: 'Codex', available: true, note: 'Uses your Codex on this computer.' });
const CLAUDE_SOON = Object.freeze({ id: 'claude', name: 'Claude', available: false, note: 'Coming soon. It will use your Claude plan, through Claude Code on this computer.' });
const CLAUDE_ON = Object.freeze({ id: 'claude', name: 'Claude', available: true, note: 'Uses your Claude plan, through Claude Code on this computer.' });
const DEFAULT_ENGINE = 'videodb';

/** The engines, as they are now (Claude follows CLAUDE_SUMMARY). */
function engines(env = process.env) {
  return [VIDEODB, CODEX, claudeFlags(env).summary ? CLAUDE_ON : CLAUDE_SOON];
}
const ENGINES = Object.freeze([VIDEODB, CODEX, CLAUDE_SOON]); // as shipped, with the switch off

/** The engine in use: the saved one when it is available, else VideoDB. */
function engineOf(settings, env = process.env) {
  const id = settings && typeof settings.summary_engine === 'string' ? settings.summary_engine : DEFAULT_ENGINE;
  const e = engines(env).find((x) => x.id === id && x.available);
  return e ? e.id : DEFAULT_ENGINE;
}

/** For Settings: { engine, engines: [{ id, name, available, note }] }. */
function engineChoice(settings, env = process.env) {
  return { engine: engineOf(settings, env), engines: engines(env).map((e) => ({ ...e })) };
}

/** A choice from Settings: the patch to save, or null when that engine can't be chosen. */
function chooseEngine(id, env = process.env) {
  const e = engines(env).find((x) => x.id === id);
  return e && e.available ? { summary_engine: e.id } : null;
}

module.exports = { ENGINES, DEFAULT_ENGINE, engines, engineOf, engineChoice, chooseEngine };
