'use strict';

/**
 * Inside Call.md: three features, each run by an engine the person picks from those on this computer.
 *
 *   features: {
 *     chat:     { on, selected, engines, fallback: 'ask' },      Chat with the meeting (settings answer_here, answer_here_agent)
 *     meetings: { on, selected, engines, fallback: null },       Upcoming meetings (settings meetings_job)
 *     summary:  { on, selected, engines, fallback: 'videodb' },  Summary after each call (settings summary, summary_engine)
 *   }
 *   engine: { id: 'videodb' | 'codex' | 'claude-code', name, state, fix: null | { action, url?, account? }, consented, last }
 *
 * An engine that isn't installed is left out. state, one per engine per feature:
 *   ready          can run (for meetings: a calendar is connected, or not yet known)
 *   checking       its detection or a sign-in is under way
 *   signed-out     fix { action: 'sign-in' }
 *   needs-update   fix { action: 'update', url }
 *   needs-calendar meetings only: fix { action: 'connect-calendar', url, account? } (Claude Code's account, only here)
 *   failed         its last run for this feature failed; last.reason; fix { action: 'check-again' }
 *   off-by-terms   Claude Code is installed but this feature's switch is off (lib/claude-direct.js claudeFlags)
 *   verifying      meetings only: its account and calendar are being checked, and its first run made, after it was turned
 *                  on, chosen, set up again or checked again
 * engine.account: the account the engine is signed in with (Claude Code's email, Codex's ChatGPT email), or null; shown
 * in Settings only, never logged.
 * Meetings setup uses engines-check for discovery; calendar reads are explicit. Set up again starts a fresh
 * preview and retains the existing calendar and consent until setup succeeds. Confirmed Continue authorizes
 * the setup read, and only a successful read updates the saved consent and selected account.
 * needsSetup marks a changed account whose scheduled sync is paused until setup succeeds.
 * Chat and meetings also have missing: the engines not installed, each with its official install command (INSTALL).
 * Meetings also has run, the last meetings run { engine, updatedAt, result: 'ok' | 'no-calendar' | 'failed', state:
 * 'running' | 'ok' | 'no-calendar' | 'failed' | 'paused', count, reason, resetTime?, calendar_account, nextAt, pausedUntil,
 * trigger, preview?, lastSuccess: { at, count, calendar_account } | null } or null, and upcoming: the meetings ahead,
 * { id, title, start, end, link, attendees, attendeeCount } (main's upcomingMeetings, app window only).
 * reason with no-calendar: 'no-connector' or 'unreadable' (or null when not known). calendar_account: whose calendar was read.
 * selected: the engine chosen for the feature when it is offered, else the first ready one, else null. Nothing here
 * runs anything or reads a file: main.js gathers the inputs (lib/local-agents.js cards, the connector checks, the
 * settings) and the interface reads the result (ui/settings-ask.js). Detection never calls a model.
 */

const NAMES = Object.freeze({ videodb: 'VideoDB', codex: 'Codex', 'claude-code': 'Claude Code' });
// The engines each feature offers, in order. Codex writes summaries from lib/summary-codex.js (CODEX_SUMMARY).
const OFFERED = Object.freeze({ chat: ['codex', 'claude-code'], meetings: ['codex', 'claude-code'], summary: ['videodb', 'codex', 'claude-code'] });
const CODEX_SUMMARY = true; // Codex writes summaries through ACP (main.js codexSummaryText)
// How each engine is installed, from its maker's documentation (code.claude.com/docs/en/setup;
// developers.openai.com/codex/cli). command for this system, alt a second way where there is one, needs what it needs.
const INSTALL = Object.freeze({
  codex: (platform) => ({ command: 'npm install -g @openai/codex', alt: platform === 'darwin' ? 'brew install --cask codex' : null, needs: 'Node.js', url: 'https://developers.openai.com/codex/cli' }),
  'claude-code': (platform) => ({
    command: platform === 'win32' ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash',
    alt: platform === 'darwin' ? 'brew install --cask claude-code' : null,
    needs: null,
    url: 'https://code.claude.com/docs/en/setup',
  }),
});
const FALLBACK = Object.freeze({ chat: 'ask', meetings: null, summary: 'videodb' });
const CLAUDE_FLAG = Object.freeze({ chat: 'answers', meetings: 'meetings', summary: 'summary' });
const FAILED = new Set(['limit', 'offline', 'timeout', 'failed', 'took too long']);

/** Settings' agent ids ('claude', 'codex') as engine ids, and back. */
const engineId = (agent) => (agent === 'claude' ? 'claude-code' : agent === 'codex' || agent === 'videodb' ? agent : null);
const agentId = (engine) => (engine === 'claude-code' ? 'claude' : engine);

/**
 * One engine for one feature.
 *   card:     its lib/local-agents.js status ({ state: 'ready' | 'not-found' | 'signed-out' | 'needs-update' })
 *   checking: its detection or sign-in is under way, and nothing is known yet
 *   calendar: meetings only: true | false | null (not known)
 *   last:     its last run for this feature: null | { ok, at, reason }
 */
function engineFor(feature, id, { card = null, checking = false, verifying = false, flags = {}, calendar = null, account = null, last = null, consented = false, urls = {} } = {}) {
  if (id === 'videodb') return { id, name: NAMES.videodb, state: 'ready', fix: null, consented: true, last: last || null, account: null };
  if (!card || card.state === 'not-found') return null;
  const base = { id, name: NAMES[id], fix: null, consented: Boolean(consented), last: last || null, account: account || null };
  if (id === 'claude-code' && !flags[CLAUDE_FLAG[feature]]) return { ...base, state: 'off-by-terms' };
  if (checking) return { ...base, state: 'checking' };
  if (feature === 'meetings' && verifying) return { ...base, state: 'verifying' };
  if (card.state === 'signed-out') return { ...base, state: 'signed-out', fix: { action: 'sign-in' } };
  if (card.state === 'needs-update') return { ...base, state: 'needs-update', fix: { action: 'update', url: (urls.update || {})[id] || null } };
  if (last?.ok === false && (feature === 'meetings' || FAILED.has(last.reason))) return { ...base, state: 'failed', fix: { action: 'check-again' } };
  if (feature === 'meetings' && calendar === false) {
    const fix = { action: 'connect-calendar', url: (urls.calendar || {})[id] || null, ...(account ? { account } : {}) };
    return { ...base, state: 'needs-calendar', fix };
  }
  return { ...base, state: 'ready' };
}

/** A feature's engines and choice. chosen: the engine id saved for it (or null). */
function featureFor(feature, { on = false, chosen = null, inputs = {} } = {}) {
  const engines = OFFERED[feature]
    .filter((id) => id !== 'codex' || feature !== 'summary' || CODEX_SUMMARY)
    .map((id) => engineFor(feature, id, { ...inputs.common, ...(inputs[id] || {}), last: ((inputs.last || {})[feature] || {})[id] || null }))
    .filter(Boolean);
  const usable = (e) => e.state !== 'off-by-terms';
  const saved = engines.find((e) => e.id === chosen && usable(e));
  const pick = saved || engines.find((e) => e.state === 'ready') || null;
  return { on: Boolean(on), selected: pick ? pick.id : null, engines, fallback: FALLBACK[feature] };
}

/**
 * All three, from what main.js knows. settings: getSettings(). agents: { codex, 'claude-code' } each
 * { card, chatCard (chat's own, which may need a newer version), checking, consented } plus 'claude-code'.account; calendar: { codex, 'claude-code' } (true | false | null);
 * last: { chat, meetings, summary } each { [engine]: { ok, at, reason } }; meetingsAgent: the agent main runs meetings
 * with; flags: claudeFlags(); urls: { update, calendar } by engine id.
 */
function build({ settings = {}, agents = {}, calendar = {}, last = {}, meetingsAgent = null, flags = {}, urls = {}, verifying = null, run = null, platform = process.platform } = {}) {
  const per = (feature) => {
    const inputs = { common: { flags, urls }, last };
    for (const id of ['codex', 'claude-code']) {
      const a = agents[id] || {};
      inputs[id] = { card: (feature === 'chat' && a.chatCard) || a.card || null, checking: Boolean(a.checking), consented: Boolean(a.consented), account: a.account || null, ...(feature === 'meetings' ? { calendar: calendar[id] ?? null, verifying: verifying === id } : {}) };
    }
    return inputs;
  };
  const job = settings.meetings_job || {};
  const missing = (feature) => OFFERED[feature].filter((id) => id !== 'videodb' && (!agents[id] || !agents[id].card || agents[id].card.state === 'not-found')).map((id) => ({ id, name: NAMES[id], install: INSTALL[id](platform) }));
  return {
    chat: { ...featureFor('chat', { on: settings.answer_here === true, chosen: engineId(settings.answer_here_agent || settings.local_agent), inputs: per('chat') }), missing: missing('chat') },
    meetings: {
      ...featureFor('meetings', { on: job.on === true, chosen: engineId(meetingsAgent || job.assistant), inputs: per('meetings') }),
      configured: job.configured === true || job.on === true || run?.result === 'ok',
      ...(job.needsSetup ? { needsSetup: true } : {}),
      account: job.account || null,
      configuredEngine: job.configured ? engineId(job.assistant) : null,
      missing: missing('meetings'),
      run: run || null,
    },
    summary: featureFor('summary', { on: settings.summary !== false, chosen: engineId(settings.summary_engine) || 'videodb', inputs: per('summary') }),
  };
}

/**
 * The last meetings run, from settings.meetings_job_status: { engine, updatedAt, result, count, reason, nextAt, preview?, lastSuccess? } or null.
 * nextAt: when the next one is due while meetings are on (every EVERY_MS after the last; FIRST_MS after turning on).
 * events and now are supplied only for the Settings preview, from the selected engine's saved calendar.
 */
function lastRun(status, { on = false, since = 0, everyMs, firstMs, events, selected, now, listed = null, running = false, sync = null, trigger = null, plannedAt } = {}) {
  const st = status && status.via !== 'skill' ? status : null;
  const at = st && Date.parse(st.at);
  const nextAt = !on ? null : Number.isFinite(at) ? new Date(at + everyMs).toISOString() : since ? new Date(since + firstMs).toISOString() : null;
  // The sync (lib/meetings-sync.js): a run under way, a pause after a limit, and the next planned check.
  // sync: the selected agent's holds (lib/meetings-sync.js hold), never another agent's.
  const paused = sync && sync.pausedUntil > (now ?? Date.now()) ? new Date(sync.pausedUntil).toISOString() : null;
  const syncFields = {
    ...(plannedAt !== undefined ? { nextAt: plannedAt } : {}),
    pausedUntil: paused,
    ...(paused && sync.resetTime ? { resetTime: sync.resetTime } : {}),
    trigger: running ? trigger : null,
  };
  if (!st || !Number.isFinite(at)) {
    if (running) return { engine: null, updatedAt: null, result: null, state: 'running', count: null, reason: null, lastSuccess: null, nextAt, ...syncFields };
    return on && nextAt ? { engine: null, updatedAt: null, result: null, state: null, count: null, reason: null, lastSuccess: null, nextAt, ...syncFields } : null;
  }
  const result = st.ok === false ? 'failed' : st.calendar === false ? 'no-calendar' : 'ok';
  const engine = engineId(st.via);
  const ahead = result === 'ok' && engine && engine === selected && Array.isArray(events)
    ? events.filter(({ start }) => Date.parse(start) >= now).sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    : null;
  return {
    engine, updatedAt: new Date(at).toISOString(), result,
    count: ahead ? ahead.length : result === 'ok' && Number.isFinite(st.count) ? st.count : null,
    // No calendar: none connected for the engine at all ('no-connector'), or one connected but nothing could be read
    // from it ('unreadable'), as its connector check says (listed: true | false | null, null when not known).
    reason: result === 'failed' ? st.reason || 'failed' : result === 'no-calendar' ? (listed === true ? 'unreadable' : listed === false ? 'no-connector' : null) : null,
    // Whose calendar was read (the primary calendar's owner), which may differ from the engine's own account.
    calendar_account: result === 'ok' && typeof st.calendarAccount === 'string' ? st.calendarAccount : null,
    nextAt,
    ...(ahead ? { preview: ahead.slice(0, 3).map(previewMeeting) } : {}),
    // The last good read (Updated {time} is its age), whatever happened since: this one, or the one kept with it.
    lastSuccess: result === 'ok' ? { at: new Date(at).toISOString(), count: Number.isFinite(st.count) ? st.count : null, calendar_account: typeof st.calendarAccount === 'string' ? st.calendarAccount : null, updatedAt: new Date(at).toISOString() }
      : st.lastSuccess ? { at: st.lastSuccess.at || st.lastSuccess.updatedAt || null, count: st.lastSuccess.count ?? null, calendar_account: st.lastSuccess.calendar_account || null, updatedAt: st.lastSuccess.at || st.lastSuccess.updatedAt || null } : null,
    // No calendar stays the state through later failures (an offline retry) until a good read (status calendarMissing).
    state: running ? 'running' : paused ? 'paused' : st.calendarMissing === true && result === 'failed' ? 'no-calendar' : result,
    ...(result === 'failed' && st.resetTime && !paused ? { resetTime: st.resetTime } : {}),
    ...syncFields,
  };
}

/** The preview carries text and a count, without attendee names or call URLs. */
function previewMeeting({ start, title, link, attendees }) {
  let host = null;
  if (link) {
    try {
      host = new URL(link).hostname || null;
    } catch {
      // No recognized call location.
    }
  }
  const where = host === 'meet.google.com' ? 'Meet'
    : /(^|\.)zoom\.us$/.test(host) ? 'Zoom'
    : /^teams\.(microsoft\.com|live\.com|cloud\.microsoft)$/.test(host) ? 'Teams'
    : /(^|\.)webex\.com$/.test(host) ? 'Webex' : host?.slice(0, 120) || null;
  const people = Array.isArray(attendees) ? attendees.length : attendees ?? null;
  return { start, title: Array.from(title).slice(0, 120).join(''), where, people };
}

/** A legacy engine choice cannot carry over the previous engine's verified account. */
function withMeetingsAssistant(job, assistant) {
  return job.assistant === assistant ? job : { ...job, assistant, configured: false, account: null, needsSetup: false };
}

/** A choice from the interface: the settings patch for it, or null when that engine isn't offered there. */
function choose(feature, engine) {
  if (!OFFERED[feature] || !OFFERED[feature].includes(engine)) return null;
  if (feature === 'summary' && engine === 'codex' && !CODEX_SUMMARY) return null;
  const agent = agentId(engine);
  if (feature === 'chat') return { answer_here_agent: agent };
  if (feature === 'meetings') return { local_agent: agent };
  return { summary_engine: agent === 'claude' ? 'claude' : agent };
}

module.exports = { withMeetingsAssistant, INSTALL, lastRun, NAMES, OFFERED, FALLBACK, CLAUDE_FLAG, CODEX_SUMMARY, engineId, agentId, engineFor, featureFor, build, choose };
