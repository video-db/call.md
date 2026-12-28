'use strict';

// Inside Call.md's state contract (lib/features.js): every engine state, the choice, and what the interface sends.

const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../lib/features');

const ready = { state: 'ready' };
const on = { answers: true, meetings: true, summary: true };
const urls = { update: { codex: 'https://u/codex', 'claude-code': 'https://u/claude' }, calendar: { codex: 'https://c/codex', 'claude-code': 'https://c/claude' } };
const both = (o = {}) => ({ codex: { card: ready, consented: true, ...(o.codex || {}) }, 'claude-code': { card: ready, consented: true, account: 'alex@example.com', ...(o.claude || {}) } });
const states = (f) => Object.fromEntries(f.engines.map((e) => [e.id, e.state]));

test('the shape: three features, each with on, selected, engines and its fallback', () => {
  const f = F.build({ settings: {}, agents: both(), flags: on, urls });
  assert.deepEqual(Object.keys(f), ['chat', 'meetings', 'summary']);
  assert.deepEqual(Object.keys(f.summary), ['on', 'selected', 'engines', 'fallback'], 'VideoDB always writes it: nothing missing');
  assert.deepEqual(Object.keys(f.chat), ['on', 'selected', 'engines', 'fallback', 'missing'], 'chat adds what is missing');
  assert.deepEqual(Object.keys(f.meetings), ['on', 'selected', 'engines', 'fallback', 'configured', 'account', 'configuredEngine', 'missing', 'run'], 'meetings adds its setup, missing engines and last run');
  assert.deepEqual([f.chat.fallback, f.meetings.fallback, f.summary.fallback], ['ask', null, 'videodb']);
  for (const e of f.chat.engines) assert.deepEqual(Object.keys(e), ['id', 'name', 'fix', 'consented', 'last', 'account', 'state']);
  assert.deepEqual(f.chat.engines.map((e) => [e.id, e.name]), [['codex', 'Codex'], ['claude-code', 'Claude Code']]);
  assert.deepEqual(f.summary.engines.map((e) => e.id), F.CODEX_SUMMARY ? ['videodb', 'codex', 'claude-code'] : ['videodb', 'claude-code'], 'Codex summaries only once that engine exists');
  assert.deepEqual(f.summary.engines[0], { id: 'videodb', name: 'VideoDB', state: 'ready', fix: null, consented: true, last: null, account: null });
});

test('not installed: left out; nothing installed: no choice, except VideoDB for the summary', () => {
  const f = F.build({ agents: both({ claude: { card: { state: 'not-found' } } }), flags: on, urls });
  assert.deepEqual(f.chat.engines.map((e) => e.id), ['codex']);
  const none = F.build({ agents: { codex: { card: { state: 'not-found' } }, 'claude-code': { card: null } }, flags: on });
  assert.deepEqual([none.chat.engines, none.chat.selected, none.meetings.selected], [[], null, null]);
  assert.equal(none.summary.selected, 'videodb');
});

test('each state with its fix', () => {
  const s = (claude, feature = 'chat', extra = {}) => F.build({ agents: both({ claude }), flags: on, urls, ...extra })[feature].engines.find((e) => e.id === 'claude-code');
  assert.equal(s({}).state, 'ready');
  assert.deepEqual([s({ checking: true }).state, s({ checking: true }).fix], ['checking', null]);
  assert.deepEqual([s({ card: { state: 'signed-out' } }).state, s({ card: { state: 'signed-out' } }).fix], ['signed-out', { action: 'sign-in' }]);
  assert.deepEqual(s({ card: { state: 'needs-update' } }).fix, { action: 'update', url: 'https://u/claude' });
  const chatOnly = { chatCard: { state: 'needs-update' } };
  assert.deepEqual([s(chatOnly).state, s(chatOnly, 'meetings').state, s(chatOnly, 'summary').state], ['needs-update', 'ready', 'ready'], 'too old for chat alone');
  const cal = s({}, 'meetings', { calendar: { 'claude-code': false } });
  assert.deepEqual([cal.state, cal.fix], ['needs-calendar', { action: 'connect-calendar', url: 'https://c/claude', account: 'alex@example.com' }]);
  assert.equal(s({}, 'chat', { calendar: { 'claude-code': false } }).state, 'ready', 'a calendar matters to meetings only');
  assert.equal(s({}, 'meetings', { calendar: { 'claude-code': null } }).state, 'ready', 'not known yet');
  assert.equal(s({}, 'meetings', { calendar: { 'claude-code': true } }).state, 'ready', 'calendar there');
  const codexCal = F.build({ agents: both(), flags: on, urls, calendar: { codex: false } }).meetings.engines.find((e) => e.id === 'codex');
  assert.deepEqual(codexCal.fix, { action: 'connect-calendar', url: 'https://c/codex' }, "no account for Codex: it isn't a Claude account");
  const failed = s({}, 'meetings', { last: { meetings: { 'claude-code': { ok: false, at: 't', reason: 'offline' } } } });
  assert.deepEqual([failed.state, failed.fix, failed.last], ['failed', { action: 'check-again' }, { ok: false, at: 't', reason: 'offline' }]);
  assert.equal(s({}, 'meetings', { last: { meetings: { 'claude-code': { ok: true, at: 't' } } } }).state, 'ready');
  assert.equal(s({}, 'meetings', { last: { meetings: { codex: { ok: false, reason: 'offline' } } } }).state, 'ready', "another engine's failure");
  // Each engine names its account in every feature (Settings only).
  for (const f of ['chat', 'meetings', 'summary']) assert.equal(F.build({ agents: both(), flags: on, urls })[f].engines.find((e) => e.id === 'claude-code').account, 'alex@example.com', f);
});

test('Claude Code held by its switch: off-by-terms, never selected, even when chosen', () => {
  const f = F.build({ settings: { answer_here_agent: 'claude', local_agent: 'claude', summary_engine: 'claude' }, agents: both(), flags: { answers: false, meetings: false, summary: false }, urls });
  for (const k of ['chat', 'meetings', 'summary']) assert.equal(states(f[k])['claude-code'], 'off-by-terms', k);
  assert.deepEqual([f.chat.selected, f.meetings.selected, f.summary.selected], ['codex', 'codex', 'videodb']);
  const one = F.build({ agents: both(), flags: { meetings: true }, urls });
  assert.deepEqual([states(one.chat)['claude-code'], states(one.meetings)['claude-code'], states(one.summary)['claude-code']], ['off-by-terms', 'ready', 'off-by-terms'], 'each feature its own switch');
});

test('selected: the saved choice when offered (whatever its state), else the first ready, else null', () => {
  const f = F.build({ settings: { answer_here_agent: 'claude', summary_engine: 'claude', meetings_job: { on: true } }, meetingsAgent: 'claude', agents: both({ claude: { card: { state: 'signed-out' } } }), flags: on, urls });
  assert.deepEqual([f.chat.selected, f.meetings.selected, f.summary.selected], ['claude-code', 'claude-code', 'claude-code'], 'the person sees their choice and its state');
  assert.equal(f.meetings.on, true);
  const g = F.build({ settings: { answer_here_agent: 'codex', local_agent: 'claude' }, agents: both(), flags: on, urls });
  assert.equal(g.chat.selected, 'codex', "chat's own choice over the meetings one");
  assert.equal(F.build({ settings: { local_agent: 'claude' }, agents: both(), flags: on, urls }).chat.selected, 'claude-code', 'no chat choice: as before, the shared one');
  assert.equal(F.build({ settings: { summary: false }, agents: both(), flags: on }).summary.on, false);
  assert.equal(F.build({ settings: {}, agents: both(), flags: on }).summary.on, true, 'summaries are on by default');
  assert.equal(F.build({ agents: both({ codex: { card: { state: 'signed-out' } }, claude: { card: { state: 'signed-out' } } }), flags: on }).chat.selected, null);
});

test('consented per engine, as saved', () => {
  const f = F.build({ agents: both({ codex: { consented: false } }), flags: on, urls });
  assert.deepEqual(f.chat.engines.map((e) => [e.id, e.consented]), [['codex', false], ['claude-code', true]]);
});

test('a choice from the interface: the settings patch, or null when not offered', () => {
  assert.deepEqual(F.choose('chat', 'claude-code'), { answer_here_agent: 'claude' });
  assert.deepEqual(F.choose('meetings', 'codex'), { local_agent: 'codex' });
  assert.deepEqual(F.choose('summary', 'videodb'), { summary_engine: 'videodb' });
  assert.deepEqual(F.choose('summary', 'claude-code'), { summary_engine: 'claude' });
  assert.deepEqual(F.choose('summary', 'codex'), F.CODEX_SUMMARY ? { summary_engine: 'codex' } : null);
  assert.equal(F.choose('chat', 'videodb'), null);
  assert.equal(F.choose('other', 'codex'), null);
  assert.deepEqual([F.engineId('claude'), F.engineId('codex'), F.engineId('x'), F.agentId('claude-code')], ['claude-code', 'codex', null, 'claude']);
});

test('main: features in Settings and the app, the messages, and the calendar from both checks', () => {
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /features: featuresState\(s, \{ forSettings: true \}\), \/\/ Inside Call\.md/);
  assert.match(main, /features: featuresState\(\), \/\/ Inside Call\.md/);
  for (const t of ['engines-check', 'feature-on', 'feature-engine', 'engine-consent', 'engine-fix']) assert.ok(main.includes(`'${t}'`), t);
  assert.match(main, /needsConsent: \{ feature, engine, text: askConsent\(agent\) \}/);
  assert.match(main, /chosen: \{ feature, engine \}/);
  assert.ok(main.includes('calendar: r.calendar, email: r.email || null, checkedAt'), "Codex's calendar and account from its app-server");
  assert.doesNotMatch(main, /log\([^)]*account/i, 'no account in the log');
});

test('the messages: consent asked once per engine before a transcript goes out, then the choice and its cue', async () => {
  const vm = require('node:vm');
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  let settings = {};
  const sent = [];
  const flags = { answers: true, meetings: false, summary: true };
  const context = vm.createContext({
    features: F,
    featuresState: () => F.build({ settings, agents: { codex: { card: ready, consented: Boolean((settings.answer_here_consent || {}).codex) }, 'claude-code': { card: ready, consented: Boolean((settings.answer_here_consent || {}).claude) } }, flags, urls }),
    answerConsent: () => settings.answer_here_consent || {},
    answersAgreed: (id) => Boolean((settings.answer_here_consent || {})[id]), askConsent: (id) => `consent ${id}`,
    saveConsent: (id) => context.trySettings({ answer_here_consent: { ...settings.answer_here_consent, [id]: 'now' } }),
    summaryEngines: { chooseEngine: (id) => (id === 'claude' || id === 'codex' ? { summary_engine: id } : null) },
    getSettings: () => settings, settingsData: () => ({ data: true }), settingsSender: () => true,
    setSettings: (p) => (settings = { ...settings, ...p }),
    trySettings: (p) => ((settings = { ...settings, ...p }), true),
    tipGone: id => assert.equal(id, 'summary-language'),
    log: () => {}, openWeb: async (u) => (sent.push(u), true),
    localAgents: { fixUrl: (fix, agent) => `https://fix/${fix}/${agent}` },
    recheckInstalled: () => sent.push('recheck'), localIds: () => [], checkLocal: () => {}, checkChatGPT: () => {}, checkClaudeMcp: () => {},
    ipcMain: { handle: (_, handler) => { context.settings = handler; } },
  });
  vm.runInContext(main.match(/ipcMain\.handle\('settings:invoke'[\s\S]*?\nasync function featureMessage[\s\S]*?\n\}\n/)[0], context);
  const send = async (m) => JSON.parse(JSON.stringify(await context.settings({}, m))); // across the vm realm
  let r = await send({ type: 'feature-engine', feature: 'chat', engine: 'codex' });
  assert.deepEqual(r.needsConsent, { feature: 'chat', engine: 'codex', text: 'consent codex' });
  assert.equal(settings.answer_here_agent, undefined, 'nothing changes before the consent');
  r = await send({ type: 'engine-consent', feature: 'chat', engine: 'codex' });
  assert.deepEqual([r.chosen, settings.answer_here_agent, Boolean(settings.answer_here_consent.codex)], [{ feature: 'chat', engine: 'codex' }, 'codex', true]);
  r = await send({ type: 'feature-engine', feature: 'summary', engine: 'codex' });
  assert.equal(r.refused, F.CODEX_SUMMARY ? undefined : true, 'Codex summaries only once that engine exists');
  r = await send({ type: 'feature-engine', feature: 'summary', engine: 'claude-code' });
  assert.deepEqual([r.needsConsent, r.chosen], [undefined, { feature: 'summary', engine: 'claude-code' }], 'the summary switches at once, with no consent');
  r = await send({ type: 'feature-engine', feature: 'chat', engine: 'claude-code' });
  assert.equal(r.needsConsent.engine, 'claude-code', 'chat still asks once for Claude Code');
  await send({ type: 'engine-consent', feature: 'chat', engine: 'claude-code' });
  assert.equal(settings.answer_here_agent, 'claude', 'then chat uses it');
  r = await send({ type: 'feature-engine', feature: 'summary', engine: 'videodb' });
  assert.deepEqual([r.chosen, settings.summary_engine], [{ feature: 'summary', engine: 'videodb' }, 'videodb'], 'VideoDB asks nothing');
  r = await send({ type: 'feature-engine', feature: 'meetings', engine: 'claude-code' });
  assert.equal(r.refused, true, 'off-by-terms cannot be chosen');
  r = await send({ type: 'feature-engine', feature: 'chat', engine: 'videodb' });
  assert.equal(r.refused, true, 'not offered');
  await send({ type: 'feature-on', feature: 'summary', on: false });
  assert.equal(settings.summary, false);
  r = await send({ type: 'engine-fix', engine: 'claude-code', action: 'update' });
  assert.deepEqual([r.opened, sent.at(-1)], [true, 'https://fix/update/claude']);
  await send({ type: 'engine-fix', engine: 'codex', action: 'check-again' });
  assert.equal(sent.at(-1), 'recheck');
  assert.equal((await send({ type: 'engine-fix', engine: 'codex', action: 'rm -rf' })).refused, true);
});

test('chat: a failed answer offers Ask Claude/ChatGPT instead; a stopped one does not', () => {
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /post\(\{ phase: 'end', meta: end\.text, fix: end\.fix, state, \.\.\.\(state === 'failed' \? \{ fallback: 'ask' \} : \{\}\) \}\);/);
});

test('shipped: Claude Code on for every feature; off-by-terms only when its switch is off', () => {
  const C = require('../lib/claude-direct');
  const f = F.build({ agents: both(), flags: C.claudeFlags({}), urls });
  for (const k of ['chat', 'meetings', 'summary']) assert.equal(states(f[k])['claude-code'], 'ready', k);
  const off = F.build({ agents: both(), flags: C.claudeFlags({}, { meetings: false, mcpCheck: false, answers: false, summary: false }), urls });
  for (const k of ['chat', 'meetings', 'summary']) assert.equal(states(off[k])['claude-code'], 'off-by-terms', k);
});

test('building the features state starts no account check: app state never asks Codex or Claude Code about accounts', () => {
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  const body = main.match(/function featuresState\(s = getSettings\(\), \{ forSettings = false \} = \{\}\) \{[\s\S]*?\n\}/)[0];
  assert.doesNotMatch(body, /checkChatGPT\(|checkClaudeMcp\(/, 'only Settings, Connect or Check again start them');
});

test('meetings: what is missing, with each official install command for this system', () => {
  const none = F.build({ agents: { codex: { card: { state: 'not-found' } }, 'claude-code': { card: { state: 'not-found' } } }, flags: on, platform: 'darwin' });
  assert.deepEqual(none.meetings.engines, []);
  assert.deepEqual(none.meetings.missing, [
    { id: 'codex', name: 'Codex', install: { command: 'npm install -g @openai/codex', alt: 'brew install --cask codex', needs: 'Node.js', url: 'https://developers.openai.com/codex/cli' } },
    { id: 'claude-code', name: 'Claude Code', install: { command: 'curl -fsSL https://claude.ai/install.sh | bash', alt: 'brew install --cask claude-code', needs: null, url: 'https://code.claude.com/docs/en/setup' } },
  ]);
  const win = F.build({ agents: { codex: { card: ready }, 'claude-code': { card: { state: 'not-found' } } }, flags: on, platform: 'win32' });
  assert.deepEqual(win.meetings.missing.map((m) => [m.id, m.install.command, m.install.alt]), [['claude-code', 'irm https://claude.ai/install.ps1 | iex', null]]);
  assert.deepEqual(F.build({ agents: both(), flags: on }).meetings.missing, [], 'both installed');
  assert.deepEqual(none.chat.missing, none.meetings.missing, 'chat: the same engines, the same commands');
  assert.equal('missing' in none.summary, false);
});

test('meetings: the last run, and when the next one is due', () => {
  const every = 4 * 3600e3;
  const opts = { on: true, since: 0, everyMs: every, firstMs: 60e3 };
  assert.equal(F.lastRun(null, { ...opts, on: false }), null);
  assert.deepEqual(F.lastRun(null, { ...opts, since: Date.parse('2026-12-14T10:00:00Z') }), { engine: null, updatedAt: null, result: null, state: null, count: null, reason: null, lastSuccess: null, nextAt: '2026-12-14T10:01:00.000Z', pausedUntil: null, trigger: null }, 'on, not run yet: only when');
  const at = '2026-12-14T10:00:00.000Z';
  assert.deepEqual(F.lastRun({ at, ok: true, calendar: true, count: 3, via: 'claude' }, opts), { engine: 'claude-code', updatedAt: at, result: 'ok', count: 3, reason: null, calendar_account: null, nextAt: '2026-12-14T14:00:00.000Z', lastSuccess: { at, count: 3, calendar_account: null, updatedAt: at }, state: 'ok', pausedUntil: null, trigger: null });
  assert.deepEqual(F.lastRun({ at, ok: true, calendar: false, count: 0, via: 'codex' }, opts).result, 'no-calendar');
  assert.deepEqual([F.lastRun({ at, ok: true, calendar: true, count: 0, via: 'codex' }, opts).result, F.lastRun({ at, ok: true, calendar: true, count: 0, via: 'codex' }, opts).count], ['ok', 0], 'a calendar with no meetings ahead: ok, 0');
  assert.deepEqual(F.lastRun({ at, ok: false, reason: 'signed out', via: 'codex' }, { ...opts, on: false }), { engine: 'codex', updatedAt: at, result: 'failed', count: null, reason: 'signed out', calendar_account: null, nextAt: null, lastSuccess: null, state: 'failed', pausedUntil: null, trigger: null });
  assert.equal(F.lastRun({ at, ok: true, via: 'skill' }, opts) && F.lastRun({ at, ok: true, via: 'skill' }, opts).updatedAt, null, "the plugin's own runs are not this job's");
});

test('meetings: verifying while its engine is checked, then its own state', () => {
  const f = F.build({ agents: both(), flags: on, urls, verifying: 'claude-code', calendar: { 'claude-code': false } });
  assert.deepEqual(states(f.meetings), { codex: 'ready', 'claude-code': 'verifying' });
  assert.equal(states(f.chat)['claude-code'], 'ready', 'meetings only');
  assert.equal(states(F.build({ agents: both({ claude: { checking: true } }), flags: on, verifying: 'claude-code' }).meetings)['claude-code'], 'checking', 'a sign-in under way says checking first');
  assert.equal(states(F.build({ agents: both(), flags: on, urls, calendar: { 'claude-code': false } }).meetings)['claude-code'], 'needs-calendar', 'then it settles');
});

test('the setup reads only after consent, retries a missing calendar, and enables only on success', async () => {
  const vm = require('node:vm');
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  const at = '2026-12-14T10:00:00Z';
  const email = 'alex@example.com';
  let settings = { meetings_job: { on: false, assistant: 'codex' } };
  let fetched = 0;
  let saved = 0;
  let calendar = false;
  let recording = false;
  const context = vm.createContext({
    liftMeetingsHolds() {}, writeSync: () => true, reserveMeetingsRead: () => ({ ok: true }), noteMeetingsOutcome() {},
    PROVIDER_LIMITS: new Set(['limit', 'rate limit']), meetingsResetTime: {}, armMeetingsTimer() {},
    features: F, settingsSender: () => true, getSettings: () => settings,
    meetingsVerification: null, meetingsJobRun: null, meetingsSetup: null,
    localChecks: { claude: { signedIn: 'in' } },
    cancelMeetingsSetup: () => { context.meetingsSetup = null; },
    meetingsAccount: () => email, meetingsReady: () => true,
    verifyMeetings: async (agent, setup, fetch) => {
      if (fetch && recording) return 'recording';
      if (fetch) {
        fetched++;
        setup.status = { at, via: agent, ok: true, calendar, count: 0 };
        setup.events = [];
      }
    },
    settingsData: () => ({ features: { meetings: { on: settings.meetings_job.on } } }),
    featuresState: () => F.build({ settings, agents: both(), flags: on }),
    trySettings: (patch) => { settings = { ...settings, ...patch }; return true; },
    saveMeetings: () => { saved++; },
    tipDone() {}, log() {},
    ipcMain: { handle: (_, handler) => { context.settings = handler; } },
  });
  vm.runInContext(main.match(/async function checkMeetingsSetup\([\s\S]*?\n\}/)[0], context);
  vm.runInContext(main.match(/ipcMain\.handle\('settings:invoke'[\s\S]*?\nasync function featureMessage[\s\S]*?\n\}\n/)[0], context);
  const send = (m) => context.settings({}, { feature: 'meetings', engine: 'claude-code', ...m });
  const confirm = { type: 'feature-on', on: true, confirmed: true, setup: 'fetch' };
  const retry = { type: 'meetings-set-up-again', setup: 'retry' };
  assert.equal((await send(confirm)).refused, true, 'verify the account first');
  assert.equal((await send({ type: 'meetings-set-up-again' })).accountChecked, true);
  assert.equal((await send(retry)).refused, true, 'a retry still needs consent');
  assert.equal(fetched, 0);
  recording = true;
  const deferred = await send(confirm);
  assert.equal(deferred.meetingsFetchDeferred, 'recording');
  assert.equal(deferred.features.meetings.run, null);
  assert.equal(fetched, 0);
  recording = false;
  assert.equal((await send(retry)).features.meetings.run.result, 'no-calendar');
  assert.equal(settings.meetings_job.on, false);
  assert.equal(saved, 0);
  calendar = true;
  assert.equal((await send(retry)).features.meetings.on, true);
  assert.equal(settings.meetings_job.assistant, 'claude');
  assert.equal(settings.meetings_job.account, email);
  assert.ok(settings.meetings_consent.claude);
  assert.equal(saved, 1);
  assert.equal((await send(retry)).refused, true, 'the completed setup cannot be retried');
});

test('the messages: meetings on in one step, the dialog being the consent', async () => {
  const vm = require('node:vm');
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  let settings = { meetings_job: { on: false, assistant: 'codex' } };
  const verified = [];
  const context = vm.createContext({
    features: F,
    featuresState: () => F.build({ settings, meetingsAgent: settings.local_agent, agents: both(), flags: on, urls }),
    meetingsConsented: (id) => id !== 'claude' || Boolean((settings.meetings_consent || {}).claude),
    verifyMeetings: (a) => verified.push(a),
    getSettings: () => settings, settingsData: () => ({}), settingsSender: () => true,
    setSettings: (p) => (settings = { ...settings, ...p }), trySettings: (p) => ((settings = { ...settings, ...p }), true),
    log: () => {},
    ipcMain: { handle: (_, handler) => { context.settings = handler; } },
  });
  vm.runInContext(main.match(/ipcMain\.handle\('settings:invoke'[\s\S]*?\nasync function featureMessage[\s\S]*?\n\}\n/)[0], context);
  // The older messages, as main applies them: the choice, then the switch (refusing Claude Code without consent).
  vm.runInContext(`var __real = settingsInvoke; settingsInvoke = async (e, m) => {
    if (m.type === 'local-agent') return (setSettings({ local_agent: m.agent }), settingsData());
    if (m.type === 'meetings-job') return m.assistant === 'claude' && !meetingsConsented('claude') ? { needsConsent: { agent: 'claude' } } : (setSettings({ meetings_job: { on: m.on, assistant: m.assistant } }), settingsData());
    return __real(e, m);
  };`, context);
  const send = async (m) => JSON.parse(JSON.stringify(await context.settings({}, m)));
  const r = await send({ type: 'feature-on', feature: 'meetings', on: true, engine: 'claude-code', confirmed: true });
  assert.equal(r.needsConsent, undefined, 'no second question after Continue');
  assert.deepEqual(r.chosen, { feature: 'meetings', engine: 'claude-code' });
  assert.ok(settings.meetings_consent.claude, "Claude Code's meetings consent saved");
  assert.deepEqual([settings.local_agent, settings.meetings_job.on, settings.meetings_job.assistant, verified.at(-1)], ['claude', true, 'claude', 'claude']);
  assert.equal((await send({ type: 'feature-on', feature: 'meetings', on: true, engine: 'videodb', confirmed: true })).refused, true, 'not a meetings engine');
  const off = await send({ type: 'feature-on', feature: 'meetings', on: true, engine: 'codex' });
  assert.equal(off.chosen, undefined, 'without confirmed it is the plain switch');
});

test('the messages: install help copies and opens only Call.md\'s own command and page', async () => {
  const vm = require('node:vm');
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  const copied = [];
  const opened = [];
  const context = vm.createContext({
    features: F, process: { platform: 'darwin' },
    clipboard: { writeText: (t) => copied.push(t) }, openWeb: async (u) => opened.push(u),
    settingsData: () => ({}), settingsSender: () => true, getSettings: () => ({}),
    ipcMain: { handle: (_, handler) => { context.settings = handler; } },
  });
  vm.runInContext(main.match(/ipcMain\.handle\('settings:invoke'[\s\S]*?\nasync function featureMessage[\s\S]*?\n\}\n/)[0], context);
  const send = async (m) => JSON.parse(JSON.stringify(await context.settings({}, m)));
  assert.deepEqual((await send({ type: 'install-copy', engine: 'claude-code', command: 'rm -rf ~' })).copied, { engine: 'claude-code' });
  assert.deepEqual(copied, ['curl -fsSL https://claude.ai/install.sh | bash'], "Call.md's command, never the renderer's");
  await send({ type: 'install-open', engine: 'codex', url: 'https://evil.example' });
  assert.deepEqual(opened, ['https://developers.openai.com/codex/cli']);
  for (const engine of ['videodb', 'other', '__proto__']) assert.equal((await send({ type: 'install-copy', engine })).refused, true, engine);
  assert.equal(copied.length, 1);
});

test('meetings on with a signed-out engine: Continue chooses it and turns meetings on, so Settings shows its Sign in (Codex and Claude Code)', async () => {
  const vm = require('node:vm');
  const J = require('../lib/meetings-job');
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  const grab = (re) => main.match(re)[0];
  const run = async (target, { codex = 'signed-out', claude = 'not-found', job = { on: false, assistant: 'codex' }, message } = {}) => {
    let settings = { meetings_job: job, ...(job.configured ? { meetings_consent: { claude: 'granted' } } : {}) }; // no local_agent: the Windows report
    const cards = { codex: { state: codex }, claude: { state: claude } };
    const verified = [];
    const context = vm.createContext({
    writeSync: (sync) => { settings = { ...settings, meetings_sync: sync }; return true; },
      features: F, Date, setTimeout: () => ({ unref() {} }), clearTimeout() {},
      featuresState: () => F.build({ settings, meetingsAgent: context.meetingsAgent(settings), agents: { codex: { card: cards.codex }, 'claude-code': { card: cards.claude } }, flags: on, urls }),
      meetingsJob: { ...J, assistants: () => [{ id: 'claude', found: cards.claude.state !== 'not-found', allowed: true }, { id: 'codex', found: cards.codex.state !== 'not-found', allowed: true }] },
      localIds: () => ['claude', 'codex'], localCard: (id) => cards[id],
      meetingsConsented: (id) => id !== 'claude' || Boolean((settings.meetings_consent || {}).claude),
      meetingsSync: require('../lib/meetings-sync'), meetingsSyncState: () => settings.meetings_sync || {}, armMeetingsTimer() {},
      claudeDirect: { claudeHere: () => true }, tipDone() {}, meetingsJobTick() {}, meetingsJobSince: 0, meetingsFirstTimer: null,
      verifyMeetings: (a) => verified.push(a),
      getSettings: () => settings, settingsData: () => ({}), settingsSender: () => true,
      setSettings: (p) => (settings = { ...settings, ...p }), trySettings: (p) => ((settings = { ...settings, ...p }), true),
      log: () => {},
      ipcMain: { handle: (_, handler) => { context.settings = handler; } },
    });
    for (const re of [/function meetingsAgent\(s = getSettings\(\)\) \{[\s\S]*?\n\}/, /function meetingsChoosableIds\(\) \{[\s\S]*?\n\}/, /function meetingsAbleIds\(\) \{[\s\S]*?\n\}/, /function setMeetingsJob\(want, a\) \{[\s\S]*?\n\}/, /ipcMain\.handle\('settings:invoke'[\s\S]*?\nasync function featureMessage[\s\S]*?\n\}\n/]) vm.runInContext(grab(re), context);
    const r = JSON.parse(JSON.stringify(await context.settings({}, message || { type: 'feature-on', feature: 'meetings', on: true, engine: target, confirmed: true })));
    return { r, settings, verified, state: JSON.parse(JSON.stringify(context.featuresState().meetings)) };
  };
  // Codex signed out, nothing chosen before: the Windows report.
  let { r, settings, verified, state } = await run('codex');
  assert.equal(r.refused, undefined, 'not refused');
  assert.deepEqual(r.chosen, { feature: 'meetings', engine: 'codex' });
  assert.deepEqual([settings.local_agent, settings.meetings_job.on, settings.meetings_job.assistant, verified.at(-1)], ['codex', true, 'codex', 'codex']);
  assert.deepEqual([state.on, state.selected, state.engines.find((e) => e.id === 'codex').state], [true, 'codex', 'signed-out'], 'the row: on, Codex, Sign in');
  assert.deepEqual(state.engines.find((e) => e.id === 'codex').fix, { action: 'sign-in' });
  // Codex needing an update: the same, with Update.
  ({ state } = await run('codex', { codex: 'needs-update' }));
  assert.deepEqual([state.on, state.selected, state.engines.find((e) => e.id === 'codex').state], [true, 'codex', 'needs-update']);
  // Claude Code signed out, Codex ready: Claude Code stays chosen (never silently Codex), its consent saved by Continue.
  ({ r, settings, state } = await run('claude-code', { codex: 'ready', claude: 'signed-out' }));
  assert.equal(r.refused, undefined);
  assert.ok(settings.meetings_consent.claude, 'Continue is the consent, as before');
  assert.deepEqual([settings.local_agent, state.on, state.selected, state.engines.find((e) => e.id === 'claude-code').state], ['claude', true, 'claude-code', 'signed-out']);
  // Both legacy switch paths discard the previous engine's account, so the next read is eligible.
  const configured = { on: true, assistant: 'codex', configured: true, account: 'old@example.com', needsSetup: true };
  for (const message of [undefined, { type: 'meetings-engine-confirm', engine: 'claude-code' }]) {
    ({ settings, verified } = await run('claude-code', {
      codex: 'ready', claude: 'ready', job: configured, message,
    }));
    assert.deepEqual({ ...settings.meetings_job }, { on: true, assistant: 'claude', configured: false, account: null, needsSetup: false });
    assert.equal(verified.at(-1), 'claude');
  }
  // Not on this computer: refused, and saying why.
  ({ r } = await run('claude-code', { codex: 'ready', claude: 'not-found' }));
  assert.deepEqual([r.refused, r.refusedReason], [true, "Claude Code isn't on this computer."]);
});

test('meetings: ready is the bar for running the job, not for choosing its engine', () => {
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /const ok = meetingsChoosableIds\(\)\.includes\(msg\.agent\);/, 'choosing needs it on this computer, not ready');
  const ui = require('fs').readFileSync(require('path').join(__dirname, '..', 'ui', 'settings-ask.js'), 'utf8');
  assert.match(ui, /if \(next\.refused && typeof next\.refusedReason === 'string' && next\.refusedReason\) message\(next\.refusedReason, true\);/, 'a refusal is said, never silent');
});

test('meetings preview uses the first three upcoming events of the selected successful run', () => {
  const at = '2026-12-14T10:00:00.000Z';
  const now = Date.parse(at);
  const event = (hour, title, details = {}) => ({ start: `2026-12-14T${hour}:00:00.000Z`, title, ...details });
  const events = [
    event('14', 'Fourth'),
    event('09', 'Already started'),
    event('12', 'Third'),
    event('10', '𐐷'.repeat(140), { link: 'https://calls.example.com/room?token=private', attendees: ['Person 1', 'Person 2'] }),
    event('11', 'Second', { link: 'https://meet.google.com/example', attendees: 3 }),
  ];
  const status = { at, via: 'claude', ok: true, calendar: true, count: events.length };
  const options = { selected: 'claude-code', now, events };
  const run = F.lastRun(status, options);
  assert.equal(run.count, 4);
  assert.deepEqual(run.preview, [
    { start: at, title: '𐐷'.repeat(120), where: 'calls.example.com', people: 2 },
    { start: events[4].start, title: 'Second', where: 'Meet', people: 3 },
    { start: events[2].start, title: 'Third', where: null, people: null },
  ]);
  assert.deepEqual(F.lastRun(status, { ...options, events: [events[1]] }).preview, []);
  assert.equal(F.lastRun(status, { ...options, events: [events[1]] }).count, 0);
  assert.equal('preview' in F.lastRun(status, { ...options, selected: 'codex' }), false);
  assert.equal('preview' in F.lastRun({ ...status, ok: false }, options), false);
  assert.equal('preview' in F.lastRun({ ...status, calendar: false }, options), false);
  assert.equal('preview' in F.lastRun(status, { selected: 'claude-code', now }), false);
});


test('configured account checks pause on mismatch and back off while the account is unknown', async () => {
  const vm = require('node:vm');
  const J = require('../lib/meetings-job');
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  let settings = { meetings_job: { on: true, assistant: 'codex', configured: true, account: 'old@example.com' } };
  let account = null;
  let checks = 0;
  let reads = 0;
  const context = vm.createContext({
    writeSync: (sync) => { settings = { ...settings, meetings_sync: sync }; return true; }, liftMeetingsHolds() {}, AUTO_TRIGGERS: new Set(['launch', 'cadence', 'baseline', 'pre-meeting', 'window', 'wake', 'network', 'after-recording']), meetingsMono: { auto: [], manual: [] },
    features: F, meetingsJob: J, meetingsJobSince: 1, meetingsJobRun: null, meetingsVerifying: null,
    meetingsVerification: null, meetingsNextVerification: 0, meetingsSetup: null, recorder: null,
    meetingsAgent: () => 'codex', meetingsReady: () => true, meetingsConsented: () => true,
    localFile: () => '/fake/codex', meetingsAccount: () => account,
    checkLocal() {}, checkChatGPT: () => { checks++; }, settingsChanged() {}, appWindow: null,
    getSettings: () => settings, trySettings: (patch) => { settings = { ...settings, ...patch }; return true; },
    runMeetingsJob: () => { reads++; },
    meetingsSync: require('../lib/meetings-sync'), upcomingMeetings: () => [], net: { online: true }, log() {},
    setSettings: (patch) => { settings = { ...settings, ...patch }; },
    meetingsTimer: null, meetingsRunTrigger: null, meetingsQueuedManual: false, meetingsWasRecording: false, meetingsWasOnline: true, setTimeout, clearTimeout, Date, Math,
  });
  for (const name of ['verifyMeetings', 'meetingsJobTick', 'meetingsInputs', 'startMeetingsRun', 'armMeetingsTimer']) {
    vm.runInContext(main.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`))[0], context);
  }
  vm.runInContext(main.match(/const meetingsSyncState = [^\n]*\n/)[0].replace('const ', 'var '), context);
  vm.runInContext(main.match(/const writeSync = [^\n]*\n/)[0].replace('const ', 'var '), context);
  vm.runInContext(main.match(/const meetingsReadyOrConfigured = [^\n]*\n/)[0].replace('const ', 'var '), context);
  const tick = async () => { context.meetingsJobTick(); await context.meetingsVerification; clearTimeout(context.meetingsTimer); };
  await tick();
  await tick();
  assert.equal(checks, 1, 'unknown account: the sync waits its cooldown instead of checking every tick');
  assert.equal(reads, 0);
  assert.equal(settings.meetings_job.needsSetup, undefined);
  account = 'changed@example.com';
  settings.meetings_sync = {}; // the sync's cooldown has passed
  await tick();
  assert.equal(settings.meetings_job.needsSetup, true);
  assert.equal(F.build({ settings }).meetings.needsSetup, true);
  assert.equal(reads, 0);
  settings.meetings_sync = {}; // the sync's cooldown has passed
  await tick();
  assert.equal(checks, 2, 'a known mismatch waits for setup, even after backoff expires');
  settings.meetings_job = { ...settings.meetings_job, needsSetup: false, account };
  settings.meetings_sync = {};
  await tick();
  assert.equal(reads, 1, 'setup can resume reads from the verified account');

  context.recorder = { startPromise: Promise.resolve() };
  const setup = { account };
  context.meetingsSetup = setup;
  assert.equal(await context.verifyMeetings('codex', setup), 'recording');
  assert.equal(reads, 1);
});

test('appState does not read or receive the Settings calendar preview, and gets the meetings ahead for Coming up', async () => {
  const vm = require('node:vm');
  const J = require('../lib/meetings-job');
  const S = require('../lib/schedule');
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  const start = Date.now() + 60_000;
  const settings = { meetings_job: { on: true, assistant: 'codex' }, meetings_job_status: { at: new Date().toISOString(), via: 'codex', ok: true, calendar: true } };
  let reads = 0;
  const context = vm.createContext({
    features: F, meetingsJob: J, S, getSettings: () => settings, meetingsAgent: () => 'codex',
    meetingsSetup: null, meetingsVerifying: null, meetingsJobSince: 0, meetingsAccount: () => null,
    answerConsent: () => ({}), localFile: () => '/fake', localCard: () => ready,
    localChecks: { codex: {}, claude: {} }, chatgptCheck: {}, claudeMcpCheck: {},
    claudeDirect: { claudeFlags: () => on }, localAgents: { fixUrl: () => null },
    L: { upcoming: '/fake/upcoming.json' }, store: { readJson: () => {
      reads++;
      return { source: 'codex', events: [{ start: new Date(start).toISOString(), end: new Date(start + 60_000).toISOString(), title: 'Private fixture' }] };
    } },
    appData: { listCalls: () => [] }, DATA: '/fake', auth: null, recorder: null, SERVERS: {},
    assistantRoutes: () => [], connectedWords: () => null, connectCard: null, agentRows: () => [], localMcpState: () => ({}),
    answerHereState: () => null, assistantsState: () => null, process, windowTip: null, updateView: () => null,
    meetingsJobRun: null, meetingsRunTrigger: null, meetingsSync: require('../lib/meetings-sync'), meetingsInputs: () => ({}),
    meetingsSyncState: () => ({}), meetingsResetTime: {}, selfNames: () => [], invitees: require('../lib/invitees').invitees,
    upcomingMeetings: () => [{ id: 'e1', title: 'Coming up fixture', start: new Date(start).toISOString(), end: new Date(start + 60_000).toISOString(), link: null, attendees: ['A One', 'b@example.org', 'Self'] }],
  });
  vm.runInContext(main.match(/function featuresState\([\s\S]*?\n\}/)[0], context);
  vm.runInContext(main.match(/^const DELETE_ENABLED = .*;$/m)[0], context);
  vm.runInContext(main.match(/async function appState\([\s\S]*?\n\}/)[0], context);
  const app = await context.appState();
  assert.equal(app.deleteEnabled, false);
  assert.equal('preview' in app.features.meetings.run, false);
  assert.equal(reads, 0, 'the Settings preview is never read for the app state');
  // The Calls window's Coming up (2.1.0): the meetings ahead, invitees by name only.
  assert.deepEqual(JSON.parse(JSON.stringify(app.features.meetings.upcoming)), [{ id: 'e1', title: 'Coming up fixture', start: new Date(start).toISOString(), end: new Date(start + 60_000).toISOString(), link: null, attendees: ['A One'], attendeeCount: 2 }]);
  const forSettings = context.featuresState(settings, { forSettings: true }).meetings;
  assert.equal(forSettings.run.preview[0].title, 'Private fixture');
  assert.equal('upcoming' in forSettings, false);
  assert.equal(reads, 1);
});


test('the Permissions card only makes the first missing Allow primary', () => {
  const vm = require('node:vm');
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  const perms = { mic: 'denied', screen: 'denied' };
  const context = vm.createContext({
    setup: { step: 1 }, INSTALLED: true, IS_MAC: true, auth: { status: () => ({ signedIn: true }) },
    getSettings: () => ({ setup: { done: true } }), permissionState: () => perms,
  });
  vm.runInContext(main.match(/function setupPill\(\) \{[\s\S]*?\n\}/)[0], context);
  for (const expected of ['mic', 'screen']) {
    const card = context.setupPill();
    assert.equal(card.actions.length, 0, 'the bar owns Record');
    const primary = card.rows.filter((row) => row.action?.primary);
    assert.equal(primary.length, 1);
    assert.equal(primary[0].id, expected);
    assert.equal(primary[0].action.label, 'Allow');
    perms.mic = 'granted';
  }
});

test('the first card says that usage data is shared: only when this run shares it, only to a new install, and on no other card', () => {
  const vm = require('node:vm');
  const A = require('../lib/analytics');
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  const line = 'Call.md shares which features are used, never what you record. Change this in Settings.';
  const build = { installed: true, env: {}, callmd: { analytics_key: 'a'.repeat(32) }, release: { analytics: { server_url: 'https://usage.example.com/' } } };
  const show = ({ config = {}, launch = {}, share = true, setup = { step: 0, welcome: true }, signedIn = false } = {}) => {
    let sharing = share;
    const analytics = A.createAnalytics({ config: A.configForBuild({ ...build, ...config }), consent: () => sharing, generation: () => '00000000-0000-4000-8000-000000000001', dataDir: require('os').tmpdir(), post: async () => assert.fail('nothing is sent'), timers: { setTimeout: () => null, clearTimeout() {} } });
    const context = vm.createContext({
      analytics, setup, SETTINGS_AT_LAUNCH: launch, INSTALLED: true, IS_MAC: true, auth: { status: () => ({ signedIn }) }, SERVERS: { name: 'production' },
      getSettings: () => ({}), permissionState: () => ({ mic: 'granted', screen: 'granted' }), permissionsReady: () => true, activeKeys: {}, SETUP_LAST_MS: 1,
    });
    for (const name of ['usageNote', 'setupPill']) vm.runInContext(main.match(new RegExp(`function ${name}\\(\\) \\{[\\s\\S]*?\\n\\}`))[0], context);
    return { fine: () => context.setupPill().fine || null, off: () => { sharing = false; } };
  };
  const first = show();
  assert.equal(first.fine(), line);
  first.off();
  assert.equal(first.fine(), null, 'sharing turned off in Settings while the card shows');
  for (const [what, options] of Object.entries({
    'sharing off': { share: false },
    'CALL_MD_ANALYTICS=0': { config: { env: { CALL_MD_ANALYTICS: '0' } } },
    'a build without a key': { config: { callmd: {} } },
    'a build without an address': { config: { release: {} } },
    'a development run': { config: { installed: false } },
    'an update, welcomed before': { launch: { welcomed: true } },
    'an update, set up before': { launch: { setup: { done: true } } },
    'an update that never signed in': { launch: { last_version: '2.0.9' } },
    'the Connect card': { setup: { step: 0 } },
    'the Permissions card': { setup: { step: 1 }, signedIn: true },
    "You're ready": { setup: { step: 3 }, signedIn: true },
  })) assert.equal(show(options).fine(), null, what);
  // Settings says the same.
  assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'ui', 'settings.html'), 'utf8'), /Share usage data<\/label>.*data-tip="Which features are used, never what you record"/);
});

test("meetings run: whose calendar was read, and why there was none", () => {
  const at = '2026-12-14T10:00:00.000Z';
  const opts = { on: true, everyMs: 4 * 3600e3, firstMs: 60e3 };
  assert.equal(F.lastRun({ at, ok: true, calendar: true, count: 1, calendarAccount: 'alex@example.com', via: 'claude' }, opts).calendar_account, 'alex@example.com', 'may differ from the engine account');
  assert.equal(F.lastRun({ at, ok: true, calendar: false, calendarAccount: 'alex@example.com', via: 'claude' }, opts).calendar_account, null);
  const none = (listed) => F.lastRun({ at, ok: true, calendar: false, count: 0, via: 'claude' }, { ...opts, listed }).reason;
  assert.deepEqual([none(false), none(true), none(null)], ['no-connector', 'unreadable', null]);
  assert.equal(F.lastRun({ at, ok: true, calendar: true, count: 0, via: 'claude' }, { ...opts, listed: true }).reason, null, 'a calendar with nothing ahead is ok, 0');
});

test('meetings setup: Continue waits for an app, and looks it (the renderer check is test/calendar-check.mjs)', () => {
  const read = (f) => require('fs').readFileSync(require('path').join(__dirname, '..', 'ui', f), 'utf8');
  assert.match(read('settings-ask.js'), /next\.disabled = !flow\.engine;/, 'disabled until Claude Code or Codex is chosen');
  assert.match(read('settings.html'), /#meetings-sheet button\.primary:disabled \{ opacity: \.45; cursor: default; \}/, 'and faded like the other unavailable controls');
});
