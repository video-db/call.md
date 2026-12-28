'use strict';

// lib/analytics.js: the catalogue and its redaction, consent, development and tests sending nothing, the queue on
// disk, batching and retries, and identity.

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const A = require('../lib/analytics');
const { holdReads } = require('./held-file');

const KEY = 'a'.repeat(32);
const URL_ = 'https://proxy.example.test/2/httpapi';
const ON = { on: true, dev: false, why: 'test', apiKey: KEY, serverUrl: URL_ };
const noTimers = { setTimeout: () => null, clearTimeout: () => {} };
const GEN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'; // the consent generation (settings.json analytics_generation)
const gen = () => GEN;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-analytics-'));

/** An analytics instance whose sends are recorded; status() decides each answer. */
/** Amplitude's reply to an accepted batch, as the proxy passes it on. */
const accepted = (n) => ({ status: 200, text: async () => JSON.stringify({ code: 200, events_ingested: n, payload_size_bytes: 1, server_upload_time: 1 }) });

function make({ dataDir = tmp(), consent = () => true, status = () => 200, config = ON, now, post: given, timers = noTimers, requestTimeoutMs, generation = gen } = {}) {
  const sent = [];
  const post = async (url, body) => {
    const parsed = JSON.parse(body);
    sent.push({ url, ...parsed });
    const s = status(parsed);
    if (s instanceof Error) throw s;
    if (s && typeof s === 'object') return s; // a whole reply
    return s >= 200 && s < 300 ? { ...accepted(parsed.events.length), status: s } : { status: s, text: async () => JSON.stringify({ code: s, error: 'refused' }) };
  };
  const a = A.createAnalytics({ config, dataDir, consent, version: '2.0.10', platform: 'darwin', osVersion: '15.5', post: given || post, timers, ...(now ? { now } : {}), ...(requestTimeoutMs ? { requestTimeoutMs } : {}), generation });
  return { a, sent, dataDir, events: () => sent.flatMap((b) => b.events) };
}

test('every event in the catalogue is named callmd_<object>_<verb> and has only typed properties', () => {
  for (const [name, props] of Object.entries(A.EVENTS)) {
    assert.match(name, /^callmd_[a-z]+(_[a-z]+)+$/, name);
    for (const [key, rule] of Object.entries(props)) {
      assert.match(key, /^[a-z_]+$/, `${name}.${key}`);
      assert.ok(['bool', 'int', 'enum', 'version'].includes(rule.type), `${name}.${key} is ${rule.type}`);
      if (rule.type === 'enum') {
        assert.ok(rule.values.length > 0, `${name}.${key} has values`);
        for (const v of rule.values) assert.match(v, /^[a-z0-9_.+-]+$/, `${name}.${key}: ${v}`);
      }
    }
  }
});

test('every event in the catalogue is sent from the app, and the app sends no event outside it', () => {
  const root = path.join(__dirname, '..');
  const files = [path.join(root, 'main.js'), path.join(root, 'appwin.js'), path.join(root, 'sidepanel.js'), ...fs.readdirSync(path.join(root, 'lib')).filter((f) => f.endsWith('.js')).map((f) => path.join(root, 'lib', f))];
  const used = new Set();
  for (const file of files) {
    if (file.endsWith(`${path.sep}analytics.js`)) continue;
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/\btrack\(\s*'([a-z_]+)'/g)) used.add(m[1]);
  }
  for (const name of used) assert.ok(A.EVENTS[name], `${name} is sent but not in the catalogue`);
  for (const name of Object.keys(A.EVENTS)) assert.ok(used.has(name), `${name} is in the catalogue but never sent`);
});

test('free text never passes: unknown properties go, strings outside a list become other or go', () => {
  const props = A.cleanEvent('callmd_recording_stopped', {
    reason: 'Weekly sync with Priya about the Acme deal',
    seconds: 61.6,
    auto: 'yes',
    title: 'Weekly sync',
    transcript: 'hello',
  });
  assert.deepEqual(props, { app_area: 'callmd', reason: 'other', seconds: 62 });
  assert.deepEqual(A.cleanEvent('callmd_tip_used', { tip_id: 'not-a-tip' }), { app_area: 'callmd' }, 'no other in the tips list: left out');
  assert.equal(A.cleanEvent('callmd_something_else', {}), null, 'an event not in the catalogue');
  assert.deepEqual(A.cleanEvent('callmd_update_ready', { to_version: '2.0.11' }), { app_area: 'callmd', to_version: '2.0.11' });
  assert.deepEqual(A.cleanEvent('callmd_update_ready', { to_version: '/Users/someone/Call.md.app' }), { app_area: 'callmd' });
  assert.deepEqual(A.cleanEvent('callmd_recording_stopped', { seconds: -5 }), { app_area: 'callmd', seconds: 0 });
});

test('no property in the catalogue could carry meeting content, names, paths or addresses', () => {
  const banned = /title|transcript|summary_text|question|name$|email|path|url|window|file|message|prompt_text|speaker|people|calendar_event|meeting_id|session_ref|collection/;
  for (const [event, props] of Object.entries(A.EVENTS)) {
    for (const key of Object.keys(props)) {
      if (key === 'page_name' || key === 'flow_name' || props[key].type === 'bool') continue; // a fixed list, or true or false
      assert.doesNotMatch(key, banned, `${event}.${key}`);
    }
  }
});

test('only a VideoDB user ID is sent as the user ID, never an email', () => {
  assert.equal(A.cleanUserId('u-0a1b2c3d-1111-2222'), 'u-0a1b2c3d-1111-2222');
  assert.equal(A.cleanUserId('person@example.com'), null);
  assert.equal(A.cleanUserId(''), null);
  assert.equal(A.cleanUserId(null), null);
});

test('events carry the install ID, then the user ID after sign-in, and no IP or location', async () => {
  const { a, events } = make();
  a.track('callmd_app_opened', { source: 'manual', signed_in: false });
  a.identify('u-1234abcd');
  a.track('callmd_user_logged_in', { auth_method: 'oauth', first: true });
  a.identify(null);
  a.track('callmd_user_logged_out');
  await a.flush();
  const [opened, login, logout] = events();
  assert.match(opened.device_id, /^[0-9a-f-]{36}$/);
  assert.equal(opened.user_id, undefined);
  assert.equal(login.user_id, 'u-1234abcd');
  assert.equal(login.device_id, opened.device_id, 'one install, one device ID');
  assert.equal(logout.user_id, undefined);
  for (const e of events()) {
    for (const key of ['ip', 'city', 'region', 'country', 'dma', 'carrier', 'language', 'idfa', 'adid', 'location_lat', 'location_lng']) assert.equal(e[key], undefined, key);
    assert.equal(e.library, 'callmd-desktop/2.0.10');
    assert.equal(e.app_version, '2.0.10');
    assert.equal(e.os_name, 'macos');
    assert.ok(e.insert_id && e.session_id);
    assert.equal(e.event_properties.app_area, 'callmd');
  }
});

test('the batch goes to the configured server in Amplitude HTTP V2 form, with the key', async () => {
  const { a, sent } = make();
  a.track('callmd_recording_start_requested', { source: 'widget' });
  await a.flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, URL_);
  assert.equal(sent[0].api_key, KEY);
  assert.equal(sent[0].events[0].event_type, 'callmd_recording_start_requested');
  assert.deepEqual(sent[0].events[0].event_properties, { app_area: 'callmd', source: 'widget' });
});

test('Share usage data off: nothing is queued or sent, and what waited and the install ID are deleted', async () => {
  let allowed = true;
  const { a, sent, dataDir } = make({ consent: () => allowed, status: () => 503 });
  a.track('callmd_app_opened', { source: 'manual' });
  await a.flush(); // refused: it waits on disk
  assert.ok(fs.existsSync(path.join(dataDir, 'analytics', 'queue.json')));
  const before = sent[0].events[0].device_id;
  allowed = false;
  a.setConsent(false);
  assert.equal(fs.existsSync(path.join(dataDir, 'analytics')), false, 'the folder is gone');
  assert.equal(a.track('callmd_app_opened', { source: 'manual' }), false);
  assert.equal(await a.flush(), false);
  assert.equal(sent.length, 1);
  allowed = true;
  a.track('callmd_app_opened', { source: 'manual' });
  assert.equal(a.pending(), 1, 'only the new event');
  const s = a.remember();
  assert.notEqual(s.device_id, before, 'a new install ID once turned on again');
});

test('development, tests and builds without a key send nothing', () => {
  const release = { analytics: { server_url: URL_ } };
  assert.equal(A.resolveConfig({ installed: true, env: { NODE_TEST_CONTEXT: 'child' }, callmd: { analytics_key: KEY }, release }).on, false, 'under node --test');
  assert.equal(A.resolveConfig({ installed: true, env: {}, callmd: { analytics_key: KEY }, release }).on, false);
  assert.equal(A.configForBuild({ installed: false, env: {}, callmd: { analytics_key: KEY }, release }).on, false, 'a development run');
  assert.equal(A.configForBuild({ installed: true, env: { CALL_MD_DEV: '1' }, callmd: { analytics_key: KEY }, release }).on, false, 'CALL_MD_DEV=1');
  assert.equal(A.configForBuild({ installed: true, env: {}, callmd: {}, release }).on, false, 'no key in the build');
  assert.equal(A.configForBuild({ installed: true, env: {}, callmd: { analytics_key: KEY }, release: { analytics: { server_url: null } } }).on, false, 'no server address yet');
  assert.equal(A.configForBuild({ installed: true, env: { CALL_MD_ANALYTICS: '0' }, callmd: { analytics_key: KEY }, release }).on, false, 'turned off by an administrator');
  const on = A.configForBuild({ installed: true, env: {}, callmd: { analytics_key: KEY }, release });
  assert.deepEqual(on, { on: true, dev: false, why: 'release', apiKey: KEY, serverUrl: URL_ });
  // A switched-off instance does nothing at all.
  const off = A.createAnalytics({ config: { on: false }, dataDir: tmp(), post: async () => ({ status: 200 }) });
  assert.equal(off.track('callmd_app_opened', {}), false);
  assert.equal(off.pending(), 0);
});

test('development sends only to a test endpoint and a test key that are both named for it, never the release ones [HIGH-2]', () => {
  const dir = tmp();
  const file = path.join(dir, 'amplitude-test.json');
  const testUrl = 'http://127.0.0.1:9999/2/httpapi';
  fs.writeFileSync(file, JSON.stringify({ api_key: 'b'.repeat(32) }));
  const release = { analytics: { server_url: URL_ } };
  const dev = (env, extra = {}) => A.configForBuild({ installed: false, env: { CALL_MD_DEV: '1', ...env }, release, callmd: { analytics_key: KEY }, ...extra });
  assert.deepEqual(dev({ CALL_MD_AMPLITUDE_FILE: file, CALL_MD_ANALYTICS_URL: testUrl }), { on: true, dev: true, why: 'development, test project', apiKey: 'b'.repeat(32), serverUrl: testUrl });
  // No test endpoint named: off, even with release.json's proxy and a key file; never the release's address.
  assert.equal(dev({ CALL_MD_AMPLITUDE_FILE: file }).on, false);
  // No test key named: off, even with a build's key in callmd.json.
  assert.equal(dev({ CALL_MD_ANALYTICS_URL: testUrl }).on, false);
  // The release folder's amplitude.json is never a development key.
  const prod = path.join(dir, 'call-md-release', 'amplitude.json');
  fs.mkdirSync(path.dirname(prod));
  fs.writeFileSync(prod, JSON.stringify({ api_key: 'c'.repeat(32) }));
  assert.equal(dev({ CALL_MD_AMPLITUDE_FILE: prod, CALL_MD_ANALYTICS_URL: testUrl }, { productionKeyFile: prod }).on, false);
  // An installed build run with CALL_MD_DEV=1 is development too.
  assert.equal(A.configForBuild({ installed: true, env: { CALL_MD_DEV: '1' }, release, callmd: { analytics_key: KEY } }).on, false);
  fs.writeFileSync(file, JSON.stringify({ api_key: 'short' }));
  assert.equal(dev({ CALL_MD_AMPLITUDE_FILE: file, CALL_MD_ANALYTICS_URL: testUrl }).on, false);
});

test('server addresses: https only, no credentials or query; plain http only on this computer in development', () => {
  assert.equal(A.validServerUrl('https://proxy.example.test/2/httpapi'), 'https://proxy.example.test/2/httpapi');
  assert.equal(A.validServerUrl('http://proxy.example.test/2/httpapi'), null);
  assert.equal(A.validServerUrl('https://user:pw@proxy.example.test/'), null);
  assert.equal(A.validServerUrl('https://proxy.example.test/?key=1'), null);
  assert.equal(A.validServerUrl('http://127.0.0.1:9/x'), null);
  assert.equal(A.validServerUrl('http://127.0.0.1:9/x', { dev: true }), 'http://127.0.0.1:9/x');
  assert.equal(A.validServerUrl(null), null);
});

test('offline: events wait on disk and go at the next launch; a refused batch is dropped', async () => {
  const dataDir = tmp();
  const first = make({ dataDir, status: () => Object.assign(new Error('offline'), { code: 'ENOTFOUND' }) });
  first.a.track('callmd_app_opened', { source: 'manual' });
  first.a.track('callmd_recording_start_requested', { source: 'hotkey' });
  await first.a.flush();
  assert.equal(first.a.pending(), 2);
  await first.a.shutdown();
  const queued = JSON.parse(fs.readFileSync(path.join(dataDir, 'analytics', 'queue.json'), 'utf8'));
  assert.equal(queued.length, 2);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dataDir, 'analytics', 'queue.json')).mode & 0o077, 0, 'owner-only');

  const second = make({ dataDir });
  assert.equal(second.a.pending(), 2, 'read back at the next launch');
  await second.a.flush();
  assert.deepEqual(second.events().map((e) => e.event_type), ['callmd_app_opened', 'callmd_recording_start_requested']);
  assert.equal(second.a.pending(), 0);

  const third = make({ dataDir, status: () => 400 });
  third.a.track('callmd_app_opened', { source: 'manual' });
  await third.a.flush();
  assert.equal(third.a.pending(), 0, 'a malformed batch is not retried for ever');
});

test('batches of at most 500, the oldest first; the queue keeps at most 2,000 and nothing over 7 days old', async () => {
  let t = Date.parse('2026-12-11T10:00:00Z');
  const { a, sent } = make({ now: () => t, status: () => 200 });
  for (let i = 0; i < A.MAX_QUEUE + 30; i++) a.track('callmd_ui_interaction', { section: 'controls', action: 'pin' });
  assert.equal(a.pending(), A.MAX_QUEUE);
  await a.flush();
  assert.deepEqual(sent.map((b) => b.events.length), [500, 500, 500, 500]);

  const dataDir = tmp();
  const old = make({ dataDir, now: () => t, status: () => 503 });
  old.a.track('callmd_app_opened', { source: 'manual' });
  await old.a.flush();
  t += 8 * 86_400_000;
  const later = make({ dataDir, now: () => t });
  assert.equal(later.a.pending(), 0, 'too old to send');
});

test('a server error waits, longer each time, and sends nothing until then', async () => {
  let t = 1_000_000;
  let code = 503;
  const { a, sent } = make({ now: () => t, status: () => code });
  a.track('callmd_app_opened', { source: 'manual' });
  await a.flush();
  await a.flush();
  assert.equal(sent.length, 1, 'blocked during the back-off');
  t += 31_000;
  code = 200;
  await a.flush();
  assert.equal(sent.length, 2);
  assert.equal(a.pending(), 0);
});

test('user properties are sent as an $identify, cleaned', async () => {
  const { a, events } = make();
  a.setUserProperties({ signed_in: true, recordings: A.recordingsBand(7), assistant_default: 'claude', email: 'x@example.com', install_day: '2026-12-11' });
  await a.flush();
  const [e] = events();
  assert.equal(e.event_type, '$identify');
  assert.deepEqual(e.user_properties, { $set: { signed_in: true, assistant_default: 'claude', recordings: '6-20', install_day: '2026-12-11' } });
  assert.deepEqual([0, 1, 3, 20, 99].map(A.recordingsBand), ['0', '1', '2-5', '6-20', '21+']);
});

test('the install ID is kept when another program holds its file for a moment', async (t) => {
  const dataDir = tmp();
  const one = make({ dataDir });
  const { device_id } = one.a.remember();
  await one.a.shutdown();
  const file = fs.readdirSync(dataDir, { recursive: true }).map((name) => path.join(dataDir, name)).find((name) => path.basename(name) === 'state.json');
  const hold = holdReads(t, file, { times: 2 });
  assert.equal(make({ dataDir }).a.remember().device_id, device_id);
  assert.equal(hold.refused(), 2);
});

test('the install ID is random and kept between launches, with what analytics remembers', async () => {
  const dataDir = tmp();
  const one = make({ dataDir });
  const s = one.a.remember({ last_version: '2.0.10' });
  assert.equal(s.fresh, true, 'the first launch');
  await one.a.shutdown(); // saved a moment later, or at quit
  const two = make({ dataDir });
  const again = two.a.remember();
  assert.equal(again.device_id, s.device_id);
  assert.equal(again.last_version, '2.0.10');
  assert.equal(again.fresh, undefined);
});

test('every tab of Settings has a name analytics can send, and none is left from an older layout', () => {
  const tabs = fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings.js'), 'utf8').match(/^const TABS = \[(.+)\];$/m)[1].match(/[a-z]+/g);
  assert.deepEqual(A.SETTINGS_PAGES, tabs.map((tab) => `settings_${tab}`));
  for (const tab of tabs) assert.equal(A.cleanEvent('callmd_page_viewed', { section: 'settings', page_name: `settings_${tab}` }).page_name, `settings_${tab}`);
});

test('a day is new once, by UTC, through a restart and midnight, and never with sharing off', async () => {
  const dataDir = tmp();
  let at = Date.parse('2026-12-28T22:00:00Z');
  let share = true;
  const open = () => make({ dataDir, now: () => at, consent: () => share }).a;
  const one = open();
  assert.deepEqual([one.newDay(), one.newDay()], [true, false]);
  await one.shutdown();
  const two = open();
  assert.equal(two.newDay(), false, 'opened again the same day');
  at = Date.parse('2026-12-29T00:05:00Z');
  assert.deepEqual([two.newDay(), two.newDay()], [true, false], 'left open past midnight');
  at = Date.parse('2026-12-30T09:00:00Z');
  share = false;
  assert.equal(two.newDay(), false);
});

test('an event queued after the last send at quit is saved before Call.md exits, and goes at the next launch', async () => {
  const dataDir = tmp();
  const timers = { setTimeout: () => 1, clearTimeout() {} };
  const one = make({ dataDir, timers });
  one.a.track('callmd_app_quit', { via: 'menu' });
  await one.a.shutdown();
  one.a.track('callmd_update_failed', { stage: 'apply' });
  await one.a.saveWaiting();
  const two = make({ dataDir });
  await two.a.flush();
  assert.deepEqual(two.events().map((e) => [e.event_type, e.event_properties.stage]), [['callmd_update_failed', 'apply']]);
  // Sharing turned off meanwhile: nothing is written.
  const other = tmp();
  let share = true;
  const three = make({ dataDir: other, timers, consent: () => share });
  three.a.track('callmd_update_failed', { stage: 'apply' });
  share = false;
  three.a.setConsent(false);
  await three.a.saveWaiting();
  assert.equal(fs.existsSync(path.join(other, 'analytics')), false);
});

test('settings changes send switches as on or off, prompts only as custom or default, never their text', () => {
  const before = { coaching: true, summary: true, share_usage: true, coach_prompt: '', appearance: 'system', hotkeys: { record: 'A', stop: 'B' }, widget: { show: 'always' }, assistants: { default: 'claude' } };
  const after = { ...before, coaching: false, coach_prompt: 'Be blunt about Acme pricing', appearance: 'dark', hotkeys: { record: 'C', stop: 'B' }, widget: { show: 'recording' }, assistants: { default: 'chatgpt', open_during: true } };
  const changes = A.settingChanges(before, after);
  assert.deepEqual(changes, [
    { setting: 'coaching', value: 'off' },
    { setting: 'appearance', value: 'dark' },
    { setting: 'coach_prompt', value: 'custom' },
    { setting: 'hotkeys', value: 'changed' },
    { setting: 'controls_show', value: 'recording' },
    { setting: 'open_during', value: 'on' },
    { setting: 'assistant_default', value: 'chatgpt' },
  ]);
  for (const c of changes) assert.deepEqual(A.cleanEvent('callmd_settings_changed', c), { app_area: 'callmd', ...c });
  assert.ok(!JSON.stringify(changes).includes('Acme'));
  assert.deepEqual(A.settingChanges(before, before), []);
});

test('every tip in lib/tips.js has a name analytics can send, and the coach tips their kinds', () => {
  for (const tip of require('../lib/tips').TIPS) assert.equal(A.cleanEvent('callmd_tip_shown', { tip_id: tip.id, surface: 'idle' }).tip_id, tip.id, tip.id);
  for (const kind of ['unanswered', 'monologue', 'talk_ratio_hard', 'talk_ratio_soft', 'next_steps', 'questions', 'pace', 'ai']) {
    assert.equal(A.cleanEvent('callmd_coach_tip_shown', { kind }).kind, kind);
  }
});

test('turning Share usage data off during a send aborts it, sends no further batch, and leaves no queue file [HIGH-1]', async () => {
  let allowed = true;
  const sent = [];
  let release;
  const aborted = [];
  const post = (url, body, { signal } = {}) => {
    sent.push(JSON.parse(body).events.length);
    if (sent.length > 1) return Promise.resolve(accepted(1));
    return new Promise((resolve) => {
      release = () => resolve(accepted(500));
      signal.addEventListener('abort', () => {
        aborted.push(true);
        resolve(accepted(500)); // a server that answers anyway: it must not count
      });
    });
  };
  const { a, dataDir } = make({ consent: () => allowed, post });
  for (let i = 0; i < 501; i++) a.track('callmd_ui_interaction', { section: 'controls', action: 'pin' });
  const flushing = a.flush();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, [500], 'the first batch is under way');
  allowed = false;
  a.setConsent(false);
  assert.deepEqual(aborted, [true], 'the request under way is aborted');
  release();
  await flushing;
  await a.flush();
  await a.settled();
  assert.deepEqual(sent, [500], 'the last event never goes');
  assert.equal(fs.existsSync(path.join(dataDir, 'analytics')), false, 'no queue file comes back');
  assert.equal(a.pending(), 0);
});

test('analytics never throws into its caller, and saves nothing synchronously when it remembers [HIGH-3]', async () => {
  const blocked = path.join(tmp(), 'a-file');
  fs.writeFileSync(blocked, 'not a folder'); // the data folder cannot be made: every save fails
  const logged = [];
  const a = A.createAnalytics({ config: ON, generation: gen, dataDir: blocked, version: '2.0.10', post: () => { throw new Error('boom'); }, log: (level, message) => logged.push(message), timers: { setTimeout: (fn, ms) => (ms === 1000 ? (setImmediate(fn), 1) : null), clearTimeout: () => {} } }); // saves run, sends wait
  assert.doesNotThrow(() => a.remember({ permissions: { mic: 'granted', screen: 'denied' } }));
  assert.doesNotThrow(() => a.track('callmd_recording_started', { source: 'widget' }));
  assert.doesNotThrow(() => a.setUserProperties({ signed_in: true }));
  assert.equal(await a.flush(), false);
  await assert.doesNotReject(a.shutdown());
  await a.settled();
  assert.ok(logged.some((m) => /could not save|not sent/.test(m)), logged.join(' | '));
  // remember() only schedules its save: nothing is on disk until the timer runs.
  const dataDir = tmp();
  const b = A.createAnalytics({ config: ON, generation: gen, dataDir, version: '2.0.10', post: async () => ({ status: 200 }), timers: noTimers });
  b.remember({ recordings: 3 });
  assert.equal(fs.existsSync(path.join(dataDir, 'analytics', 'state.json')), false);
  // A broken consent check or clock is caught too.
  const c = A.createAnalytics({ config: ON, generation: gen, dataDir: tmp(), post: async () => ({ status: 200 }), consent: () => { throw new Error('settings unreadable'); } });
  assert.equal(c.track('callmd_app_opened', {}), false);
});

test('saved events are checked against the catalogue again before they go, and the cap and expiry hold on every add and send [HIGH-4]', async () => {
  let t = Date.parse('2026-12-12T10:00:00Z');
  const dataDir = tmp();
  const device = '11111111-2222-4333-8444-555555555555';
  const base = { g: make().a.remember().g, device_id: device, session_id: t, time: t, app_version: '2.0.10', platform: 'Desktop', os_name: 'macos', library: 'callmd-desktop/2.0.10' };
  const id = () => require('crypto').randomUUID();
  fs.mkdirSync(path.join(dataDir, 'analytics'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'analytics', 'queue.json'), JSON.stringify([
    { ...base, insert_id: id(), event_type: 'callmd_recording_stopped', event_properties: { reason: 'user', title: 'Acme pricing', transcript: 'secret' }, ip: '1.2.3.4', city: 'Pune' },
    { ...base, insert_id: id(), event_type: 'callmd_meeting_title', event_properties: { title: 'Acme pricing' } },
    { ...base, insert_id: id(), user_id: 'person@example.com', event_type: '$identify', user_properties: { $set: { email: 'person@example.com', signed_in: true } } },
    { ...base, insert_id: 'not-a-uuid', event_type: 'callmd_app_opened', event_properties: {} },
  ]));
  const { a, events } = make({ dataDir, now: () => t });
  await a.flush();
  const out = events();
  assert.deepEqual(out.map((e) => e.event_type), ['callmd_recording_stopped', '$identify']);
  assert.deepEqual(out[0].event_properties, { app_area: 'callmd', reason: 'user' });
  for (const key of ['ip', 'city']) assert.equal(out[0][key], undefined, key);
  assert.equal(out[1].user_id, undefined, 'an email is never a user ID');
  assert.deepEqual(out[1].user_properties, { $set: { signed_in: true } });
  assert.ok(!JSON.stringify(out).includes('Acme') && !JSON.stringify(out).includes('example.com'));

  // $identify keeps the cap.
  const capped = make({ status: () => 503, now: () => t });
  for (let i = 0; i < A.MAX_QUEUE + 100; i++) capped.a.setUserProperties({ signed_in: i % 2 === 0 });
  assert.equal(capped.a.pending(), A.MAX_QUEUE);
  // Expiry while running, not only at load: a week later, at the next send, the old events are gone.
  const live = make({ status: () => 503, now: () => t });
  live.a.track('callmd_app_opened', { source: 'manual' });
  await live.a.flush();
  assert.equal(live.a.pending(), 1);
  t += 8 * 86_400_000;
  await live.a.flush();
  assert.equal(live.a.pending(), 0);
  live.a.track('callmd_app_opened', { source: 'manual' });
  assert.equal(live.a.pending(), 1, 'a new event, and only it');
});

test('a request that does not answer is aborted after the deadline, and the events wait [MED-5]', async () => {
  let signalSeen = null;
  const post = (url, body, { signal }) => new Promise((resolve, reject) => {
    signalSeen = signal;
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const { a } = make({ post, timers: { setTimeout, clearTimeout }, requestTimeoutMs: 50 });
  a.track('callmd_app_opened', { source: 'manual' });
  const started = Date.now();
  await a.flush();
  assert.ok(signalSeen.aborted, 'aborted');
  assert.ok(Date.now() - started < 2000);
  assert.equal(a.pending(), 1, 'kept for later');
  await a.setConsent(false);
});

test('a batch refused as malformed is split, and only the event that is still refused on its own is dropped [MED-5]', async () => {
  const calls = [];
  const bad = 'callmd_tip_closed';
  const { a } = make({ status: (body) => (calls.push(body.events.length), body.events.some((e) => e.event_type === bad) ? 400 : 200) });
  for (let i = 0; i < 7; i++) a.track('callmd_ui_interaction', { section: 'controls', action: 'pin' });
  a.track(bad, { tip_id: 'pin' });
  for (let i = 0; i < 4; i++) a.track('callmd_ui_interaction', { section: 'controls', action: 'stop' });
  await a.flush();
  assert.equal(a.pending(), 0);
  // 12 refused; its first 6 sent, the other 6 refused; of those, 3 refused (then 2 refused, then 1 sent, 1 refused alone
  // and dropped, 1 sent) and 3 sent.
  assert.deepEqual(calls, [12, 6, 6, 3, 2, 1, 1, 1, 3]);
});

test('inherited names and non-string names cannot enter or leave the queue', () => {
  const { a } = make();
  for (const name of ['constructor', '__proto__', 'toString', ['callmd_app_opened']]) {
    assert.equal(a.track(name), false);
    assert.equal(A.sendable({ event_type: name, device_id: crypto.randomUUID(), insert_id: crypto.randomUUID(), time: 1, session_id: 1 }), null);
  }
});

test('development rejects release aliases, a bundled key, the configured release URL and extra key fields', () => {
  const dir = tmp();
  const prod = path.join(dir, 'prod.json');
  const file = path.join(dir, 'test.json');
  const alias = path.join(dir, 'alias.json');
  const testUrl = 'https://test.example.test/2/httpapi';
  const dev = (keyFile, url = testUrl) => A.configForBuild({
    env: { CALL_MD_AMPLITUDE_FILE: keyFile, CALL_MD_ANALYTICS_URL: url },
    productionKeyFile: prod, callmd: { analytics_key: KEY }, release: { analytics: { server_url: URL_ } },
  }).on;
  fs.writeFileSync(prod, JSON.stringify({ api_key: 'b'.repeat(32) }));
  if (process.platform !== 'win32') {
    fs.symlinkSync(prod, alias);
    assert.equal(dev(alias), false);
    fs.unlinkSync(alias);
  }
  fs.linkSync(prod, alias);
  assert.equal(dev(alias), false);
  fs.writeFileSync(file, JSON.stringify({ api_key: KEY }));
  assert.equal(dev(file), false);
  fs.writeFileSync(file, JSON.stringify({ api_key: 'c'.repeat(32), other: true }));
  assert.equal(dev(file), false);
  fs.writeFileSync(file, JSON.stringify({ api_key: 'c'.repeat(32) }));
  for (const url of [URL_ + '#', URL_ + '?', 'https://PROXY.example.test:443/2/httpapi/', 'https://proxy.example.test.:8443/other', 'https://%70roxy.example.test/different']) {
    assert.equal(dev(file, url), false, url);
  }
  assert.equal(dev(file), true);
});

test('analytics never follows a redirect to another endpoint and keeps the event for retry', async (t) => {
  const requests = [];
  const server = require('node:http').createServer((req, res) => {
    requests.push(req.url);
    req.resume();
    if (req.url === '/start') res.writeHead(307, { Location: '/other' }).end();
    else res.end(JSON.stringify({ code: 200, events_ingested: 1 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const config = { ...ON, serverUrl: `http://127.0.0.1:${server.address().port}/start` };
  const { a } = make({ config, post: A.analyticsPost(fetch) });
  a.track('callmd_app_opened');
  await a.flush();
  assert.deepEqual(requests, ['/start']);
  assert.equal(a.pending(), 1);
  await a.settled();
});

test('a persistent rejection backs off with a bounded request count and resumes with the remaining queue', async () => {
  for (const code of [400, 413]) {
    let t = Date.now();
    let status = code;
    const { a, sent } = make({ now: () => t, status: () => status });
    for (let i = 0; i < 500; i++) a.track('callmd_app_opened');
    await a.flush();
    assert.ok(sent.length <= 20, String(sent.length));
    const count = sent.length;
    assert.ok(a.pending() > 480);
    await a.flush();
    assert.equal(sent.length, count);
    status = 200;
    t += 31_000;
    await a.flush();
    assert.equal(a.pending(), 0);
  }
});

test('a busy folder at opt-out cannot restore the old identity or queue on immediate re-enable', async (t) => {
  const { a, dataDir } = make({ status: () => 503 });
  const old = a.remember({ recordings: 3 }).device_id;
  a.track('callmd_app_opened');
  await a.shutdown();
  const dir = path.join(dataDir, 'analytics');
  const busy = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  t.mock.method(fs, 'rmSync', busy);
  const remove = fs.promises.rm;
  let attempts = 0;
  t.mock.method(fs.promises, 'rm', async (...args) => {
    if (args[0] === dir && ++attempts === 1) busy();
    return remove(...args);
  });
  a.setConsent(false);
  a.setConsent(true);
  assert.notEqual(a.remember().device_id, old);
  assert.equal(a.pending(), 0);
  await a.settled();
  assert.equal(fs.existsSync(dir), false);
});

test('launch consent distinguishes a new profile, an explicit opt-out and unreadable settings', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  assert.deepEqual(A.launchSettings(file), {});
  assert.equal(A.launchSettings(dir), null);
  for (const value of ['{', 'null', '[]', '{"share_usage":"false"}']) {
    fs.writeFileSync(file, value);
    assert.equal(A.launchSettings(file), null);
  }
  for (const data of [{ welcomed: true }, { share_usage: false }, { share_usage: true }]) {
    fs.writeFileSync(file, JSON.stringify(data));
    assert.deepEqual(A.launchSettings(file), data);
  }
});

test('a 2xx counts as delivered only with Amplitude\'s reply; anything else keeps the events for later [OPEN-a]', async () => {
  assert.equal(A.amplitudeAccepted('{"code":200,"events_ingested":3}', 3), true);
  assert.equal(A.amplitudeAccepted('{"events_ingested":3}', 3), true);
  for (const body of ['', 'OK', '<html>Sign in to the Wi-Fi</html>', '{"code":400}', 'null', '[]']) assert.equal(A.amplitudeAccepted(body), false, body);
  let t = 1_000_000;
  let reply = { status: 200, text: async () => '<html>Sign in to the Wi-Fi</html>' };
  const { a, sent } = make({ now: () => t, status: () => reply });
  a.track('callmd_app_opened', { source: 'manual' });
  await a.flush();
  assert.equal(sent.length, 1);
  assert.equal(a.pending(), 1, 'not taken as delivered');
  await a.flush();
  assert.equal(sent.length, 1, 'and it waits before trying again');
  reply = { status: 204 }; // no body at all
  t += 31_000;
  await a.flush();
  assert.equal(a.pending(), 1);
  reply = accepted(1);
  t += 61_000;
  await a.flush();
  assert.equal(a.pending(), 0);
});

test('an opt-out makes a new consent generation: state and events from before it, or without one, never come back, whatever the clock says [BLOCKER-1]', async () => {
  const dataDir = tmp();
  let t = Date.parse('2026-12-12T10:00:00Z');
  let g = GEN;
  const first = make({ dataDir, now: () => t, status: () => 503, generation: () => g });
  const oldId = first.a.remember({ recordings: 4 }).device_id;
  first.a.track('callmd_app_opened', { source: 'manual' });
  await first.a.shutdown(); // state.json and queue.json on disk, as a folder that survived its deletion would keep them
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'analytics', 'queue.json'), 'utf8'));
  assert.ok(onDisk[0].g.startsWith(GEN + ':'), 'queued events carry their generation and destination');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'analytics', 'state.json'), 'utf8')).g, onDisk[0].g);
  // Opted out and back in (a new generation), with the clock moved back and the same timestamps: nothing comes back.
  g = '11111111-2222-4333-8444-555555555555';
  t -= 3_600_000;
  const next = make({ dataDir, now: () => t, generation: () => g });
  assert.notEqual(next.a.remember().device_id, oldId, 'a new install ID');
  assert.equal(next.a.remember().recordings, undefined);
  assert.equal(next.a.pending(), 0, 'no event from before the opt-out');
  next.a.track('callmd_app_opened', { source: 'manual' });
  await next.a.flush();
  const sent = next.events();
  assert.equal(sent.length, 1);
  assert.notEqual(sent[0].device_id, oldId);
  assert.equal(sent[0].g, undefined, 'the generation never goes on the wire');
  // Events and state with no generation at all (an older build's files) are dropped too.
  const bare = tmp();
  fs.mkdirSync(path.join(bare, 'analytics'), { recursive: true });
  fs.writeFileSync(path.join(bare, 'analytics', 'state.json'), JSON.stringify({ device_id: oldId }));
  fs.writeFileSync(path.join(bare, 'analytics', 'queue.json'), JSON.stringify(onDisk.map(({ g: _g, ...e }) => e)));
  const old = make({ dataDir: bare, now: () => t });
  assert.equal(old.a.pending(), 0);
  assert.notEqual(old.a.remember().device_id, oldId);
  // In the same run: opted out, then on again with a new generation, the old in-memory ID is not reused.
  let g2 = GEN;
  let allowed = true;
  const live = make({ consent: () => allowed, generation: () => g2 });
  const before = live.a.remember().device_id;
  allowed = false;
  live.a.setConsent(false);
  g2 = '22222222-3333-4444-8555-666666666666';
  allowed = true;
  assert.notEqual(live.a.remember().device_id, before);
  // No generation at all: analytics does not run.
  assert.equal(make({ generation: () => null }).a.track('callmd_app_opened', {}), false);
});

test('only Amplitude\'s acceptance of the whole batch counts as delivered [BLOCKER-3]', async () => {
  const ok = (body, n = 3) => A.amplitudeAccepted(JSON.stringify(body), n);
  assert.equal(ok({ code: 200, events_ingested: 3 }), true);
  assert.equal(ok({ code: 200 }), true);
  assert.equal(ok({ events_ingested: 3 }), true);
  assert.equal(ok({ code: 400, events_ingested: 0 }), false, 'a refusal with a count');
  assert.equal(ok({ code: 200, events_ingested: 2 }), false, 'fewer than sent');
  assert.equal(ok({ code: 200, events_ingested: 4 }), false);
  assert.equal(ok({ code: '200' }), false);
  assert.equal(ok({ code: 200, error: 'Invalid field values' }), false, 'a contradiction');
  assert.equal(ok({}), false, 'says nothing');
  for (const text of ['', 'OK', 'null', '[]', '<html></html>']) assert.equal(A.amplitudeAccepted(text, 3), false, text);
  // In use: a 200 carrying a refusal keeps the batch.
  let t = 1_000_000;
  let reply = { status: 200, text: async () => JSON.stringify({ code: 400, events_ingested: 0 }) };
  const { a } = make({ now: () => t, status: () => reply });
  a.track('callmd_app_opened', { source: 'manual' });
  a.track('callmd_app_opened', { source: 'manual' });
  await a.flush();
  assert.equal(a.pending(), 2, 'kept, not dropped');
  reply = { status: 200, text: async () => JSON.stringify({ code: 200, events_ingested: 1 }) };
  t += 31_000;
  await a.flush();
  assert.equal(a.pending(), 2, 'a partial count is not delivery');
  reply = { status: 200, text: async () => JSON.stringify({ code: 200, events_ingested: 2 }) };
  t += 61_000;
  await a.flush();
  assert.equal(a.pending(), 0);
});

test('the switch as main.js holds it: off at once and kept until saved; on only once saved; a recovered settings file turns it off [SAVE-1, SAVE-3]', () => {
  let n = 0;
  const uuid = () => `00000000-0000-4000-8000-00000000000${++n}`;
  const offs = [];
  const fake = { setConsent: (v) => offs.push(v) };
  const c = A.createConsent({ share: true, generation: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', analytics: fake, uuid });
  // Off, and the save fails: analytics is off in memory, with the rotated generation, and the opt-out is pending.
  const patch = c.beforeSave({ share_usage: false });
  assert.deepEqual(patch, { share_usage: false, analytics_generation: '00000000-0000-4000-8000-000000000001' });
  assert.equal(c.sharing(), false);
  assert.deepEqual(offs, [false], 'sends stop before the save');
  assert.equal(c.afterSave({ ok: false }, patch), null);
  assert.equal(c.sharing(), false, 'still off');
  assert.equal(c.generation(), '00000000-0000-4000-8000-000000000001', 'the rotated generation is kept');
  // The next save of anything carries the opt-out until one is written.
  const later = c.beforeSave({ window_last_app: 'Zoom' });
  assert.deepEqual(later, { window_last_app: 'Zoom', share_usage: false, analytics_generation: '00000000-0000-4000-8000-000000000001' });
  assert.equal(c.afterSave({ ok: true, settings: { ...later } }, later), null);
  assert.equal(c.pending(), null, 'written');
  assert.deepEqual(c.beforeSave({ coaching: false }), { coaching: false });
  // On: only once saved, and with the generation analytics now uses (never the old one).
  const on = c.beforeSave({ share_usage: true });
  assert.equal(on.analytics_generation, '00000000-0000-4000-8000-000000000001');
  assert.equal(c.afterSave({ ok: false }, on), null);
  assert.equal(c.sharing(), false, 'a switch that could not be saved leaves it off');
  c.afterSave({ ok: true, settings: { share_usage: true, analytics_generation: on.analytics_generation } }, on);
  assert.equal(c.sharing(), true);
  // A damaged settings.json started again with sharing off, found by an unrelated save: off here too, at once, with a
  // new generation to save.
  const again = c.afterSave({ ok: true, recovered: true, settings: { share_usage: false } }, { appearance: 'dark' });
  assert.equal(c.sharing(), false);
  assert.deepEqual(offs, [false, false], 'sends stop');
  assert.deepEqual(again, { share_usage: false, analytics_generation: '00000000-0000-4000-8000-000000000002' });
});

test('queue and identity are bound to development mode, project key and endpoint, even with shared consent', async () => {
  for (const change of [{ dev: true }, { apiKey: 'b'.repeat(32) }, { serverUrl: URL_ + '/other' }]) {
    const first = make({ status: () => 503 });
    const previous = first.a.remember({ recordings: 2 }).device_id;
    first.a.track('callmd_app_opened');
    first.a.setUserProperties({ signed_in: false });
    await first.a.shutdown();
    const file = path.join(first.dataDir, 'analytics', 'queue.json');
    const raw = fs.readFileSync(file, 'utf8');
    assert.equal(JSON.parse(raw).length, 2);
    assert.ok(!raw.includes(KEY) && !raw.includes(URL_));
    const second = make({ dataDir: first.dataDir, config: { ...ON, ...change } });
    assert.equal(second.a.pending(), 0);
    assert.notEqual(second.a.remember().device_id, previous);
    assert.equal(second.a.remember().recordings, undefined);
    await second.a.flush();
    assert.equal(second.sent.length, 0);
  }
});

test('legacy queues tagged only with consent have no verified destination', async () => {
  const first = make({ status: () => 503 });
  const previous = first.a.remember({ recordings: 2 }).device_id;
  first.a.track('callmd_app_opened');
  await first.a.shutdown();
  for (const name of ['queue.json', 'state.json']) {
    const file = path.join(first.dataDir, 'analytics', name);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const item of Array.isArray(data) ? data : [data]) item.g = GEN;
    fs.writeFileSync(file, JSON.stringify(data));
  }
  const second = make({ dataDir: first.dataDir });
  assert.equal(second.a.pending(), 0);
  assert.notEqual(second.a.remember().device_id, previous);
});
