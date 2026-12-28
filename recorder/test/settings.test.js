'use strict';

// settings.json: defaults, and what the Settings window may change.

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../lib/settings');

const opts = { languages: [{ code: 'auto' }, { code: 'hi' }], maxPrompt: 2000, defaultPrompt: 'Default prompt.' };

test('summary language is separate, validated, and saves its tip history across restarts', t => {
  const T = require('../lib/tips');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ language: 'hi' }));
  assert.equal(S.loadSettings(file).summary_language, 'auto');
  for (const value of ['English', 'en\nignore', null, ['hi']]) {
    assert.deepEqual(S.sanitizePatch({ summary_language: value }), {});
    fs.writeFileSync(file, JSON.stringify({ language: 'hi', summary_language: value }));
    assert.equal(S.loadSettings(file).summary_language, 'auto');
  }
  const id = 'summary-language';
  const seen = () => S.loadSettings(file).tips.seen;
  for (const call of ['a', 'a', 'b', 'c']) {
    S.patchSettings(file, { tips: { seen: T.markTip(seen(), id, 'shown', Date.now(), call.repeat(64)) } });
    assert.equal(seen()[id].shown, call === 'a' ? 1 : 2);
  }
  assert.equal(seen()[id].done, true);
  fs.writeFileSync(file, JSON.stringify({ language: 'hi' }));
  for (const summary_language of ['en', 'auto']) {
    S.patchSettings(file, S.sanitizePatch({ summary_language }));
    const s = S.loadSettings(file);
    assert.equal(s.summary_language, summary_language);
    assert.equal(s.language, 'hi');
    assert.equal(seen()[id].done, true);
  }
});

test('the bar shrinks on a fresh profile and after an unmarked full-bar setting', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  assert.equal(S.loadSettings(file).minimise_bar, true);
  assert.equal(S.loadSettings(file).minimise_bar_chosen, false);
  for (const saved of [{ minimise_bar: false }, { minimise_bar: false, minimise_bar_chosen: false }]) {
    fs.writeFileSync(file, JSON.stringify(saved));
    assert.equal(S.loadSettings(file).minimise_bar, true);
    S.patchSettings(file, { coaching: false });
    assert.equal(S.loadSettings(file).minimise_bar_chosen, false);
  }
});

test('only the Settings switch marks the bar size preference and both choices survive later saves', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  assert.deepEqual(S.sanitizePatch({ minimise_bar: 'false', minimise_bar_chosen: true }, opts), {});
  for (const on of [false, true]) {
    const patch = S.sanitizePatch({ minimise_bar: on }, opts);
    assert.deepEqual(patch, { minimise_bar: on, minimise_bar_chosen: true });
    S.patchSettings(file, patch);
    S.patchSettings(file, { coaching: false });
    const settings = S.loadSettings(file);
    assert.equal(settings.minimise_bar, on);
    assert.equal(settings.minimise_bar_chosen, true);
  }
});

test('quiet stop defaults to Never and migrates an unmarked two once, preserving later choices', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  assert.equal(S.loadSettings(file).quiet_stop_minutes, 0);
  for (const minutes of [0, 1, 5, 10, 2]) {
    fs.writeFileSync(file, JSON.stringify({ quiet_stop_minutes: minutes, max_recording_minutes: 120 }));
    assert.equal(S.loadSettings(file).quiet_stop_minutes, minutes === 2 ? 0 : minutes);
  }
  S.patchSettings(file, { coaching: false });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.quiet_stop_minutes, 0);
  assert.equal(saved.max_recording_minutes, 120);
  S.patchSettings(file, S.sanitizePatch({ quiet_stop_minutes: 2 }, opts));
  S.patchSettings(file, { coaching: true });
  assert.equal(S.loadSettings(file).quiet_stop_minutes, 2);
});

test('Settings explains both quiet stop conditions on hover and keyboard focus', () => {
  const html = fs.readFileSync(path.join(__dirname, '../ui/settings.html'), 'utf8');
  const tip = "Starts once the call has ended and it's been quiet for 5 minutes. Any sound cancels it. With Never, Call.md only asks.";
  assert.ok(html.includes('<label for="quiet-stop">Stop after silence</label>'));
  const info = html.match(/<button [^>]*id="quiet-stop-info"[^>]*>/)[0];
  assert.ok(info.includes('class="info"'));
  assert.ok(info.includes(`data-tip="${tip}"`));
  assert.ok(info.includes(`aria-label="${tip}"`));
  assert.match(html, /<select id="quiet-stop" aria-describedby="quiet-stop-info">.*<option value="0" selected>Never<\/option>/);
});

test('the controls stay out of screen shares unless the user turns them on', () => {
  assert.equal(S.CONTROLS_IN_SCREEN_SHARE, false);
  assert.equal(S.DEFAULT_SETTINGS.controls_in_screen_share, false);
  assert.deepEqual(S.sanitizePatch({ controls_in_screen_share: true }, opts), { controls_in_screen_share: true });
  assert.deepEqual(S.sanitizePatch({ controls_in_screen_share: 'yes' }, opts), {}, 'only a real switch value');
});

test('Settings changes are cleaned: known fields, in range', () => {
  assert.deepEqual(S.sanitizePatch({ language: 'hi', reminders: { enabled: true, lead_minutes: 7 }, coaching: false, nonsense: 1 }, opts), {
    language: 'hi',
    reminders: { enabled: true, lead_minutes: 2 },
    coaching: false,
  });
  assert.deepEqual(S.sanitizePatch({ language: 'xx' }, opts), {});
  assert.equal(S.sanitizePatch({ coach_prompt: '  Default prompt.  ' }, opts).coach_prompt, '', 'the default is stored as empty');
  assert.equal(S.sanitizePatch({ coach_prompt: 'x'.repeat(3000) }, opts).coach_prompt.length, 2000);
  assert.deepEqual(S.sanitizePatch({ shortcut_tips: true }, opts), {}, 'shortcut tips are gone');
  assert.deepEqual(S.sanitizePatch({ hotkeys: { record: ' Alt+K ', stop: 5 } }, opts).hotkeys, { record: 'Alt+K', stop: '' });
  assert.deepEqual(S.sanitizePatch(null, opts), {});
});

test('telling people: the notice card is on and the invite note asks each time, by default; Settings saves both', () => {
  assert.equal(S.DEFAULT_SETTINGS.recording_notice, true);
  assert.equal(S.DEFAULT_SETTINGS.invite_note, 'ask');
  assert.deepEqual(S.sanitizePatch({ recording_notice: false }, opts), { recording_notice: false });
  assert.deepEqual(S.sanitizePatch({ recording_notice: 'no' }, opts), {}, 'only a real switch value');
  assert.deepEqual(S.sanitizePatch({ invite_note: 'never' }, opts), { invite_note: 'never' });
  assert.deepEqual(S.sanitizePatch({ invite_note: 'ask' }, opts), { invite_note: 'ask' });
  assert.deepEqual(S.sanitizePatch({ invite_note: 'always' }, opts), {}, 'no choice adds the note without asking');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-settings-')), 'settings.json');
  assert.equal(S.loadSettings(file).recording_notice, true, 'a new install');
  S.patchSettings(file, { recording_notice: false, invite_note: 'never' });
  assert.equal(S.loadSettings(file).recording_notice, false);
  assert.equal(S.loadSettings(file).invite_note, 'never');
});

test('Settings, Recording tab: the screen by default and the video quality take only their choices', () => {
  const { sanitizePatch, DEFAULT_SETTINGS } = require('../lib/settings');
  assert.equal(DEFAULT_SETTINGS.video_quality, '720p', "the recorder's own default");
  assert.deepEqual(sanitizePatch({ video_quality: '1080p', screen_default: 'off' }), { video_quality: '1080p', screen_default: 'off' });
  assert.deepEqual(sanitizePatch({ video_quality: '4k', screen_default: 'window' }), {});
});

test('sounds are on by default; a value saved before 2.0.5 is the old default, not a choice; a choice made in Settings is kept', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const S = require('../lib/settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-sounds-'));
  const file = path.join(dir, 'settings.json');
  assert.equal(S.loadSettings(file).sounds, true, 'a new install');
  fs.writeFileSync(file, JSON.stringify({ sounds: false, coaching: true }));
  assert.equal(S.loadSettings(file).sounds, true, 'written by an earlier version as its default');
  S.patchSettings(file, S.sanitizePatch({ sounds: false }));
  assert.equal(S.loadSettings(file).sounds, false, 'turned off in Settings');
  S.patchSettings(file, S.sanitizePatch({ coaching: false }));
  assert.equal(S.loadSettings(file).sounds, false, 'saving another setting keeps it');
  S.patchSettings(file, S.sanitizePatch({ sounds: true }));
  assert.equal(S.loadSettings(file).sounds, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an earlier build's Google Calendar settings are ignored and leave at the next save", () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-calendar-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ calendar: { offered: true, error: true }, reminders: { enabled: true, lead_minutes: 5 } }));
  assert.equal('calendar' in S.DEFAULT_SETTINGS, false);
  assert.equal('calendar' in S.loadSettings(file), false);
  assert.equal(S.loadSettings(file).reminders.lead_minutes, 5, 'meeting reminders keep their choice');
  S.patchSettings(file, S.sanitizePatch({ coaching: false }));
  assert.equal('calendar' in JSON.parse(fs.readFileSync(file, 'utf8')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('shortcuts saved but never chosen are the old default: 2.0.8 records with Option+Shift+C; one chosen in Settings stays', () => {
  const S = require('../lib/settings');
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-keys-'));
  const file = path.join(dir, 'settings.json');
  const old = process.platform === 'darwin' ? 'Alt+Shift+R' : 'Control+Alt+Shift+R';
  fs.writeFileSync(file, JSON.stringify({ hotkeys: { record: old, stop: 'Alt+Shift+.' } }));
  assert.equal(S.loadSettings(file).hotkeys.record, process.platform === 'darwin' ? 'Alt+Shift+C' : 'Control+Alt+Shift+C');
  const patch = S.sanitizePatch({ hotkeys: { record: 'Alt+Shift+R', stop: 'Alt+Shift+.' } });
  assert.equal(patch.hotkeys_chosen, true);
  S.patchSettings(file, patch);
  assert.equal(S.loadSettings(file).hotkeys.record, 'Alt+Shift+R', 'chosen in Settings: kept');
  // A shortcut someone set before 2.0.8 (no hotkeys_chosen then) is not the old default: it stays.
  fs.writeFileSync(file, JSON.stringify({ hotkeys: { record: 'Alt+Space', stop: 'Alt+Shift+.' } }));
  assert.equal(S.loadSettings(file).hotkeys.record, 'Alt+Space');
});

test('the live transcript height, as resized on the controls: whole px in range, null for about five lines, anything else ignored', () => {
  assert.deepEqual(S.DEFAULT_SETTINGS.transcript, { height: null, popped: false, frame: null });
  assert.deepEqual(S.sanitizeTranscript({ height: 212.6 }), { height: 213 });
  assert.deepEqual(S.sanitizeTranscript({ height: null }), { height: null });
  assert.deepEqual(S.sanitizeTranscript({ height: 5 }), { height: S.TRANSCRIPT_HEIGHT_PX.min });
  assert.deepEqual(S.sanitizeTranscript({ height: 1e9 }), { height: S.TRANSCRIPT_HEIGHT_PX.max });
  for (const bad of [{ height: '300' }, { height: NaN }, { height: Infinity }, { other: 1 }, null, 'tall']) assert.deepEqual(S.sanitizeTranscript(bad), {}, JSON.stringify(bad));
  assert.deepEqual(S.sanitizePatch({ transcript: { height: 300, extra: true } }, opts), { transcript: { height: 300 } });
  assert.deepEqual(S.sanitizePatch({ transcript: { height: 'x' } }, opts), {});
  // A broken value saved in settings.json reads as the default.
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-settings-')), 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ transcript: { height: 'tall' } }));
  assert.deepEqual(S.loadSettings(file).transcript, { height: null, popped: false, frame: null });
  S.patchSettings(file, S.sanitizePatch({ transcript: { height: 260 } }));
  assert.deepEqual(S.loadSettings(file).transcript, { height: 260, popped: false, frame: null });
});

test('the transcript remembers one normal frame and ignores legacy edge and per-display data', () => {
  const frame = { id: 3, x: -980, y: 51, width: 460, height: 740 };
  assert.deepEqual(S.sanitizeTranscript({ frame: { ...frame, extra: true }, popped: true }), { frame, popped: true });
  const size = { width: 540, height: 420 };
  assert.deepEqual(S.sanitizeTranscript({ frame: size }), { frame: size });
  for (const invalid of [null, {}, { ...frame, width: 359 }, { ...frame, height: 319 }, { ...frame, x: Infinity }]) {
    assert.deepEqual(S.sanitizeTranscript({ frame: invalid }), {});
  }
  assert.deepEqual(S.sanitizeTranscript({ edge: 'left', placements: [frame], popped: true }), { popped: true });
  assert.deepEqual(S.sanitizePatch({ transcript: { popped: false } }, opts), { transcript: { popped: false } });
});

test('"Open Claude during calls" is off by default; Settings and the ⋮ list save only the switch', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  assert.equal(S.DEFAULT_SETTINGS.assistants.open_during, false);
  assert.deepEqual(S.sanitizePatch({ assistants: { open_during: true } }, opts), { assistants: { open_during: true } });
  assert.deepEqual(S.sanitizePatch({ assistants: { open_during: false } }, opts), { assistants: { open_during: false } });
  assert.deepEqual(S.sanitizePatch({ assistants: { open_during: 'yes' } }, opts), {}, 'only a real switch value');
  assert.deepEqual(S.sanitizePatch({ assistants: { open_after: true } }, opts), {}, 'the old switch is no longer saved');
  assert.deepEqual(S.sanitizePatch({ assistants: { open_during: true, default: 'chatgpt', claude: 'added' } }, opts), { assistants: { open_during: true } }, 'never the assistant or its state');
  // Turned on, it stays beside the assistant already chosen.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-set-')), 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ assistants: { default: 'claude', claude: 'setup' } }));
  assert.equal(S.loadSettings(file).assistants.open_during, false, 'an older settings file reads as off');
  assert.deepEqual(S.patchSettings(file, S.sanitizePatch({ assistants: { open_during: true } }, opts)).assistants, { open_during: true, default: 'claude', claude: 'setup', asked: { count: 0, last: 0 } });
});

test('"Open Claude after each call" turned on before 2.0.9 carries over as on; off, or never set, reads as off; open_after goes', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-set-'));
  const load = (assistants) => {
    const file = path.join(dir, `s-${Math.random()}.json`);
    fs.writeFileSync(file, JSON.stringify({ assistants }));
    return { file, s: S.loadSettings(file) };
  };
  const on = load({ open_after: true, default: 'claude', claude: 'setup' });
  assert.deepEqual(on.s.assistants, { open_during: true, default: 'claude', claude: 'setup', asked: { count: 0, last: 0 } });
  assert.equal('open_after' in S.patchSettings(on.file, {}).assistants, false, 'dropped at the next save');
  assert.deepEqual(JSON.parse(fs.readFileSync(on.file, 'utf8')).assistants, { open_during: true, default: 'claude', claude: 'setup', asked: { count: 0, last: 0 } });
  const none = { count: 0, last: 0 };
  assert.deepEqual(load({ open_after: false }).s.assistants, { open_during: false, asked: none });
  assert.deepEqual(load({ open_after: false, open_during: true }).s.assistants, { open_during: true, asked: none }, 'turned on since: stays on');
  assert.deepEqual(load({ open_after: true, open_during: false }).s.assistants, { open_during: true, asked: none });
  assert.deepEqual(load({ default: 'chatgpt' }).s.assistants, { open_during: false, default: 'chatgpt', asked: none });
});

test('an assistant saved as added (2.0.8 to 2.0.9) or setup (2.0.7) is set up; one only opened is not; it is saved that way', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-set-')), 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ assistants: { claude: 'added', chatgpt: 'opened', default: 'claude', offered: true } }));
  const s = S.loadSettings(file);
  assert.deepEqual(s.assistants, { open_during: false, claude: 'setup', default: 'claude', asked: { count: 1, last: 0 } });
  assert.deepEqual(S.patchSettings(file, {}).assistants, { open_during: false, claude: 'setup', default: 'claude', asked: { count: 1, last: 0 } }, 'and it is saved that way');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).assistants.chatgpt, undefined);
  fs.writeFileSync(file, JSON.stringify({ assistants: { claude: 'setup', chatgpt: 'bogus' } }));
  assert.deepEqual(S.loadSettings(file).assistants, { open_during: false, claude: 'setup', asked: { count: 0, last: 0 } });
});

test('Open finished calls in: the browser by default, people updating included; only browser or app is saved', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-open-')), 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ review: true, appearance: 'dark' })); // as 2.0.9 left it
  assert.equal(S.loadSettings(file).open_calls, 'browser');
  assert.equal(S.callsOpenIn(S.loadSettings(file)), 'browser');
  assert.deepEqual(S.sanitizePatch({ open_calls: 'app' }), { open_calls: 'app' });
  assert.deepEqual(S.sanitizePatch({ open_calls: 'html' }), {});
  assert.equal(S.callsOpenIn({ open_calls: 'app' }), 'app');
  assert.equal(S.callsOpenIn({ open_calls: 'nonsense' }), 'browser');
  assert.equal(S.callsOpenIn(null), 'browser');
});

test('Show tips is on by default and Settings saves only the switch; the tips counts are cleaned as they load', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-tips-')), 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ tips: { hidden_told: true } })); // as 2.0.8 left it
  const s = S.loadSettings(file);
  assert.equal(s.show_tips, true);
  assert.deepEqual(s.tips, { hidden_told: true, seen: {}, idle_at: 0 }, 'the one-time note stays');
  assert.deepEqual(S.sanitizePatch({ show_tips: false }), { show_tips: false });
  assert.deepEqual(S.sanitizePatch({ show_tips: 'no' }), {});
  assert.deepEqual(S.sanitizePatch({ tips: { seen: { pin: { done: true } } } }), {}, 'the counts are main.js\'s, never a Settings change');
  fs.writeFileSync(file, JSON.stringify({ show_tips: false, tips: { seen: { pin: { shown: 2, done: false, closed: 1, last: 5 }, 'Bad id': {} }, idle_at: 'soon' } }));
  assert.deepEqual(S.loadSettings(file).tips, { seen: { pin: { shown: 2, done: false, closed: 1, last: 5 } }, idle_at: 0 });
  assert.equal(S.loadSettings(file).show_tips, false, 'off stays off');
  fs.writeFileSync(file, JSON.stringify({ tips: 'broken' }));
  assert.deepEqual(S.loadSettings(file).tips, { seen: {}, idle_at: 0 });
  S.patchSettings(file, { tips: { seen: { connect: { shown: 1, done: false, closed: 0, last: 9 } } } });
  S.patchSettings(file, { tips: { seen: { pin: { shown: 1, done: true, closed: 0, last: 10 } } } });
  assert.deepEqual(Object.keys(S.loadSettings(file).tips.seen).sort(), ['connect', 'pin'], 'each tip\'s count is kept beside the others');
});

test('the unasked offers: settings.connect and the setup step\'s offered become assistants.asked, and go', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-set-'));
  const load = (saved) => {
    const file = path.join(dir, `s-${Math.random()}.json`);
    fs.writeFileSync(file, JSON.stringify(saved));
    const s = S.patchSettings(file, {});
    return { s, file: JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  const asked = (saved) => load(saved).s.assistants.asked;
  assert.deepEqual(asked({}), { count: 0, last: 0 }, 'a new person: none yet');
  assert.deepEqual(asked({ connect: { asked: 1, signin: true } }), { count: 1, last: 0 });
  assert.deepEqual(asked({ connect: { asked: 1 }, assistants: { offered: true } }), { count: 2, last: 0 });
  assert.deepEqual(asked({ connect: { asked: 0, opened: true } }), { count: 2, last: 0 }, 'a page opened: no more offers');
  assert.deepEqual(asked({ assistants: { asked: { count: 1, last: 5 } }, connect: { asked: 2 } }), { count: 1, last: 5 }, 'the new form wins');
  const gone = load({ connect: { asked: 1 }, assistants: { offered: true } }).file;
  assert.equal('connect' in gone, false);
  assert.equal('offered' in gone.assistants, false);
});

// A change is never saved over a settings.json that could not be read: that would put the defaults over every choice.
const fsx = require('fs');
const osx = require('os');
const pathx = require('path');
const store = require('../lib/store');

function settingsFile(content) {
  const file = pathx.join(fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'callmd-settings-')), 'settings.json');
  if (content !== undefined) fsx.writeFileSync(file, content);
  return file;
}

test('a settings.json that cannot be read is never overwritten by a change; a short refusal is tried again', () => {
  const file = settingsFile(JSON.stringify({ share_usage: false, coaching: false, language: 'hi' }));
  const before = fsx.readFileSync(file, 'utf8');
  const fail = (code) => () => {
    throw Object.assign(new Error(code), { code });
  };
  assert.throws(() => S.patchSettings(file, { appearance: 'dark' }, { read: fail('EIO') }), (e) => e.code === 'ESETTINGSREAD');
  assert.throws(() => S.patchSettings(file, { appearance: 'dark' }, { read: fail('EBUSY') }), (e) => e.code === 'ESETTINGSREAD', 'still refused after its retries');
  assert.equal(fsx.readFileSync(file, 'utf8'), before, 'nothing written');
  let calls = 0;
  const flaky = (f) => (++calls === 1 ? fail('EBUSY')() : fsx.readFileSync(f, 'utf8'));
  const next = S.patchSettings(file, { appearance: 'dark' }, { read: flaky });
  assert.equal(calls, 2);
  assert.deepEqual([next.share_usage, next.coaching, next.language, next.appearance], [false, false, 'hi', 'dark'], 'every choice kept');
  // No file yet: a first launch, saved from the defaults.
  const fresh = settingsFile();
  assert.equal(S.patchSettings(fresh, { welcomed: true }).welcomed, true);
});

test('a damaged settings.json is kept beside it, and settings start again with Share usage data off', () => {
  const file = settingsFile('{"share_usage": tru');
  const next = S.patchSettings(file, { appearance: 'dark' });
  assert.equal(next.share_usage, false, 'consent that cannot be read is not consent');
  assert.equal(next.appearance, 'dark');
  const kept = fsx.readdirSync(pathx.dirname(file)).filter((f) => f.startsWith('settings.json.damaged-'));
  assert.equal(kept.length, 1);
  assert.equal(fsx.readFileSync(pathx.join(pathx.dirname(file), kept[0]), 'utf8'), '{"share_usage": tru');
  assert.deepEqual(S.readSaved(settingsFile('[]')).ok, false);
});

test('a rename the system refuses for a moment is tried again; a lasting refusal still fails', () => {
  const from = path.join(os.tmpdir(), 'a');
  const to = path.join(os.tmpdir(), 'b');
  let calls = 0;
  store.renameRetrying(from, to, { rename: () => (++calls < 3 ? (() => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); })() : undefined) });
  assert.equal(calls, 3);
  assert.throws(() => store.renameRetrying(from, to, { tries: 2, rename: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } }), /busy/);
  assert.throws(() => store.renameRetrying(from, to, { rename: () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); } }), /gone/, 'only a passing refusal is retried');
});

test('a save says whether it was saved: a failed read or write is ok: false with nothing written, and a recovered file says so', () => {
  const file = settingsFile(JSON.stringify({ share_usage: true, coaching: false }));
  const before = fsx.readFileSync(file, 'utf8');
  const unreadable = S.saveSettingsFile(file, { share_usage: false }, { read: () => { throw Object.assign(new Error('io'), { code: 'EIO' }); } });
  assert.deepEqual([unreadable.ok, unreadable.error.code], [false, 'ESETTINGSREAD']);
  const unwritable = S.saveSettingsFile(file, { share_usage: false }, { write: () => { throw Object.assign(new Error('rename refused'), { code: 'EPERM' }); } });
  assert.deepEqual([unwritable.ok, unwritable.error.code], [false, 'EPERM'], 'a rename that keeps failing is reported, not swallowed');
  assert.equal(fsx.readFileSync(file, 'utf8'), before, 'Share usage data still as it was on disk');
  const ok = S.saveSettingsFile(file, { share_usage: false });
  assert.deepEqual([ok.ok, ok.recovered, ok.settings.share_usage, ok.settings.coaching], [true, false, false, false]);
  const damaged = S.saveSettingsFile(settingsFile('{oops'), { appearance: 'dark' });
  assert.deepEqual([damaged.ok, damaged.recovered, damaged.settings.share_usage], [true, true, false]);
});

test('setup is marked done, and counted as finished, only through a save that must succeed (main.js trySettings)', () => {
  const main = fsx.readFileSync(pathx.join(__dirname, '..', 'main.js'), 'utf8');
  const writes = [...main.matchAll(/(\w+)\(\{ setup: \{ done: true \}/g)].map((m) => m[1]);
  assert.ok(writes.length >= 3, String(writes));
  assert.deepEqual([...new Set(writes)], ['trySettings'], 'never best-effort');
  for (const m of main.matchAll(/(?:saveVersion|markChecked): \([^)]*\) => (\w+)\(/g)) assert.equal(m[1], 'trySettings', m[0]);
});

test('a failed consent save neither confirms an answer nor enables a calendar job', async () => {
  const vm = require('node:vm');
  const main = fsx.readFileSync(pathx.join(__dirname, '..', 'main.js'), 'utf8');
  const calls = [];
  const context = vm.createContext({
    answerHereState: () => ({ agents: [{ id: 'codex' }] }), answerConsent: () => ({}),
    getSettings: () => ({}), settingsData: () => ({}), settingsSender: () => true,
    setSettings: () => ({}),
    trySettings: (patch) => { calls.push(Object.keys(patch)[0]); return false; },
    ipcMain: { handle: (_, handler) => { context.settings = handler; } },
    features: require('../lib/features'),
    meetingsJob: { allowed: () => true, assistants: () => [{ id: 'claude', found: true, allowed: true }] },
    claudeDirect: { claudeHere: () => true },
  });
  const extract = (pattern) => main.match(pattern)[0];
  vm.runInContext(`const consentShown = {};\n${extract(/function saveConsent\(agent\) \{[\s\S]*?\n\}/)}`, context);
  vm.runInContext(extract(/async function appAction\(msg\) \{[\s\S]*?\n\}/), context);
  vm.runInContext(extract(/function setMeetingsJob\(want, a\) \{[\s\S]*?\n\}/), context);
  vm.runInContext(extract(/ipcMain\.handle\('settings:invoke'[\s\S]*?\nasync function featureMessage[\s\S]*?\n\}\n/), context);
  assert.equal((await context.appAction({ type: 'answer-here-consent', agent: 'codex' })).ok, false);
  await context.settings({}, { type: 'meetings-consent', agent: 'claude' });
  assert.deepEqual(calls, ['answer_here_consent', 'meetings_consent']);
  context.setMeetingsJob(true, { id: 'codex', found: true, allowed: true });
  assert.deepEqual(calls, ['answer_here_consent', 'meetings_consent', 'meetings_job']);
});

test('the Screen Recording reset marker is kept across a save and a reload, so the reset never repeats', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-settings-team-'));
  try {
    const file = path.join(dir, 'settings.json');
    assert.equal(S.loadSettings(file).screen_reset_team, null);
    assert.equal(S.saveSettingsFile(file, { last_version: '2.0.10', screen_reset_team: '24AGXWZ3H4' }).ok, true);
    assert.equal(S.saveSettingsFile(file, { sounds: false }).ok, true);
    assert.equal(S.loadSettings(file).screen_reset_team, '24AGXWZ3H4');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Settings shares program lookups, refreshes misses and leaves independent checks alone', () => {
  const { programCache, findProgram } = require('../lib/agent-programs');
  let installed = null, calls = 0, changes = 0;
  const jobs = [];
  const cache = programCache({
    probe: id => { calls++; return id === 'codex' ? installed : null; },
    defer: fn => jobs.push(fn),
  });
  const read = () => cache.use(() => [findProgram('codex'), findProgram('codex'), findProgram('claude')]);
  assert.deepEqual(read(), [null, null, null]);
  installed = '/example/codex';
  cache.refresh(() => changes++);
  cache.refresh(() => changes++);
  assert.equal(jobs.length, 1);
  assert.deepEqual(read(), [null, null, null]);
  assert.equal(calls, 2);
  jobs.shift()();
  assert.equal(changes, 1);
  assert.deepEqual(read(), [installed, installed, null]);
  cache.refresh(() => changes++);
  jobs.shift()();
  assert.equal(changes, 1, 'no refresh loop when paths have not changed');
  assert.throws(() => cache.use(() => { throw Error('interrupted'); }), /interrupted/);
  assert.equal(findProgram('codex', { exists: () => false, readdir: () => [] }), null);
});

test('Settings organises all existing controls across eight sidebar sections with Account & about pinned at the foot', () => {
  const html = fs.readFileSync(path.join(__dirname, '../ui/settings.html'), 'utf8');
  const nav = html.match(/<nav class="tabs"[\s\S]*?<\/nav>/)[0];
  const buttons = [...nav.matchAll(/<button id="tabbtn-([^"]+)"[^>]*aria-controls="tab-([^"]+)"[^>]*>[\s\S]*?<span>([\s\S]*?)<\/span><\/button>/g)]
    .map(([, id, controls, label]) => [id, controls, label.replace(/&amp;/g, '&').trim()]);
  assert.deepEqual(buttons, [
    ['general', 'general', 'General'],
    ['appearance', 'appearance', 'Appearance'],
    ['recording', 'recording', 'Recording'],
    ['transcript', 'transcript', 'Transcript & coaching'],
    ['ai', 'ai', 'AI & summaries'],
    ['calendar', 'calendar', 'Calendar & reminders'],
    ['shortcuts', 'shortcuts', 'Shortcuts'],
    ['account', 'account', 'Account & about'],
  ]);
  assert.match(nav, /<div class="nav-spacer"[^>]*><\/div>\s*<div class="nav-foot">\s*<button id="tabbtn-account"/);

  const sectionIds = [...html.matchAll(/<section id="(tab-[^"]+)" role="tabpanel"/g)].map(([, id]) => id);
  assert.deepEqual(sectionIds, buttons.map(([, id]) => `tab-${id}`));

  const panels = new Map();
  for (const [, id, body] of html.matchAll(/<section id="tab-([^"]+)" role="tabpanel"[^>]*>([\s\S]*?)<\/section>/g)) {
    panels.set(id, body);
  }
  const expectedHome = {
    general: ['login', 'open-calls', 'sounds', 'show-tips'],
    appearance: ['appearance', 'show', 'minimise-bar', 'share'],
    recording: ['call-action', 'muted-apps', 'stop-on-end', 'screen-default', 'screen-audio', 'quality', 'notice', 'quiet-stop', 'limit'],
    transcript: ['language', 'captions', 'names', 'coaching', 'review', 'coach-prompt', 'coach-default'],
    ai: ['asst-claude', 'asst-chatgpt', 'open-during', 'ask-copy', 'answer-here', 'summary', 'summary-prompt', 'summary-language'],
    calendar: ['meetings-sync', 'meetings-info', 'meetings-more', 'meetings-setup', 'invite-note', 'reminders', 'dnd'],
    shortcuts: ['key-record', 'key-stop', 'key-minimise', 'use-suggested', 'use-defaults'],
    account: ['auth', 'credits', 'update-check', 'update-quit', 'diagnostics', 'share-usage', 'version'],
  };
  for (const [section, ids] of Object.entries(expectedHome)) {
    const body = panels.get(section);
    assert.ok(body, section);
    for (const id of ids) {
      assert.match(body, new RegExp(`id="${id}"`), `${section} holds ${id}`);
      const matches = [...panels.values()].filter((text) => new RegExp(`id="${id}"`).test(text));
      assert.equal(matches.length, 1, `${id} appears once across all sections`);
    }
  }

  for (const [id, , label] of buttons) {
    const tag = nav.match(new RegExp(`<button id="tabbtn-${id}"[\\s\\S]*?<\\/button>`))[0];
    assert.match(tag, new RegExp(`aria-label="${label.replace('&', '&amp;')}"`), `${id} keeps explicit narrow tooltip label`);
    assert.match(tag, /viewBox="0 0 256 256"/, `${id} uses 256-grid Bold SVG artwork`);
  }
  assert.match(nav, /<button id="tabbtn-transcript"[\s\S]*?<path d="M61,103a15,15,0,0,1,30,0v50a15,15,0,0,1,-30,0ZM113,63a15,15,0,0,1,30,0v130a15,15,0,0,1,-30,0ZM165,103a15,15,0,0,1,30,0v50a15,15,0,0,1,-30,0Z"\/>/, 'Transcript uses the three-wave Bold glyph');
  assert.match(html, /<button class="info" id="quiet-stop-info"[\s\S]*?<svg viewBox="0 0 256 256"/);
  assert.match(html, /<button class="info" id="summary-info"[\s\S]*?<svg viewBox="0 0 256 256"/);
  for (const [id, hint] of [['recording', 'Stop after silence · Recording limit'], ['ai', 'Address for other apps']]) {
    assert.match(html, new RegExp(`<div class="adv-wrap" id="${id}-advanced"[\\s\\S]*?<button class="adv-btn" id="${id}-advanced-btn" type="button" aria-expanded="false" aria-controls="${id}-advanced-drawer">[\\s\\S]*?<span class="adv-hint">${hint}<\\/span>`));
  }
  assert.match(html, /<div class="row stack"[^>]*><div class="row-top">[\s\S]*?<button id="coach-default" class="chip" type="button">Use the default<\/button><\/div>/);
  assert.match(panels.get('calendar'), /id="meetings-actions" hidden>[\s\S]*?id="meetings-more"[\s\S]*?id="actions-meetings" hidden>[\s\S]*?id="meetings-setup"/, 'Set up again sits under the Calendar options menu');
  assert.match(panels.get('shortcuts'), /id="suggested-row"[^>]*>[\s\S]*?id="use-suggested"[\s\S]*?<div class="row quick"[^>]*>[\s\S]*?id="use-defaults"/, 'Suggested shortcut and Restore defaults sit on separate rows');
  assert.match(panels.get('account'), /id="update-row"[^>]*hidden>[\s\S]*?id="update-status"[\s\S]*?id="update-check"[\s\S]*?id="version-row"[^>]*><span>Version<\/span><span class="value"><span class="hint" id="version"><\/span><\/span>/, 'Updates and Version sit on separate rows');
  assert.match(html, /<aside class="settings-rail">[\s\S]*?id="settings-search"[\s\S]*?id="settings-search-clear"[\s\S]*?<nav class="tabs"/, 'Search box sits above nav.tabs inside settings-rail');
  for (const id of ['settings-search', 'settings-search-clear']) {
    assert.doesNotMatch(nav, new RegExp(`id="${id}"`), `${id} lives outside nav.tabs`);
  }
  assert.match(html, /id="search-heading" hidden/, 'Search heading starts hidden');
  assert.match(html, /id="search-empty" hidden[\s\S]*?id="search-empty-clear"/, 'Search empty state starts hidden with clear button');
  for (const body of panels.values()) {
    for (const [match] of body.matchAll(/<div class="(?:row|asst)(?:\s+[^"]*)?"[^>]*>/g)) {
      assert.match(match, /\bdata-search="[^"]+"/, `searchable item has data-search: ${match}`);
    }
    for (const [, row] of body.matchAll(/<div class="row(?:\s+[^"]*)?"[^>]*>([\s\S]*?)<\/div>\s*(?=<div class="row|<\/div>)/g)) {
      const cleaned = row
        .replace(/<span class="seg"[^>]*>[\s\S]*?<\/span>/g, '<control/>')
        .replace(/<span class="engines"[^>]*>[\s\S]*?<\/span>/g, '')
        .replace(/<div class="acts"[^>]*>[\s\S]*?<\/div>/g, '')
        .replace(/<button class="more"[^>]*>[\s\S]*?<\/button>/g, '')
        .replace(/<button class="info"[^>]*>[\s\S]*?<\/button>/g, '');
      const actions = cleaned.match(/<control\/>|<button\b[^>]*>|<input\b[^>]*>|<select\b[^>]*>/g) || [];
      assert.ok(actions.length <= 1, `at most one primary action per row: ${row}`);
    }
  }
});

test('the search count region is in the page from the start, empty, assertive and the only thing that announces it', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings.html'), 'utf8');
  assert.match(html, /<div id="search-status" class="sr-only" aria-live="assertive" aria-atomic="true"><\/div>/);
  assert.doesNotMatch(html, /aria-(describedby|labelledby|details|owns)="[^"]*search-status/);
  assert.equal((html.match(/id="search-status"/g) || []).length, 1);
});

test('the search count region is written only by the announce function: no refresh, render or results update touches it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings.js'), 'utf8');
  const fn = src.slice(src.indexOf('function announceSearch('), src.indexOf('function runSearch('));
  assert.equal((src.match(/searchStatus\.(replaceChildren|textContent|innerHTML|append|prepend)/g) || []).length, (fn.match(/searchStatus\.(replaceChildren|textContent|innerHTML|append|prepend)/g) || []).length, 'every write to the region is inside announceSearch');
  assert.match(src, /const SEARCH_ANNOUNCE_MS = 900;/);
  assert.match(src, /total === 0 \? 'No results'/);
  assert.match(src, /announceSearch\(total, typed === true\)/, 'only an input event (typed) may start the wait');
});

test('About reports update progress without resetting a busy check and offers a deferred restart', () => {
  const src = fs.readFileSync(path.join(__dirname, '../ui/settings.js'), 'utf8');
  const attrs = new Map(), actions = [], hint = {};
  let click, timer, now = 1000;
  const button = {
    dataset: {}, classList: { toggle() {} }, style: { setProperty() {} },
    setAttribute: (key, value) => attrs.set(key, value), getAttribute: key => attrs.get(key),
    removeAttribute: key => attrs.delete(key), addEventListener: (_, fn) => { click = fn; },
  };
  const show = require('node:vm').runInNewContext(src.slice(src.indexOf('function updateLine('), src.indexOf("$('update-quit').addEventListener")) + '\nshowUpdate', {
    $: id => id === 'update-check' ? button : hint, platform: 'linux', Date: { now: () => now },
    window: { callmd: { invoke: async (_, m) => actions.push(m.type) } },
    clearTimeout() {}, setTimeout(fn, ms) { timer = fn; assert.equal(ms, 3000); },
  });
  const paint = (state, extra) => show({ state, version: '2.2.1', ...extra });
  paint('idle');
  assert.equal(button.textContent, 'Check for updates');
  click();
  paint('checking');
  assert.equal(button.textContent, 'Checking…');
  click();
  paint('downloading', { progress: 42 });
  click();
  assert.equal(button.textContent, 'Downloading 2.2.1');
  assert.equal(hint.textContent, 'Downloading 2.2.1 · 42%');
  assert.equal(attrs.get('role'), 'progressbar');
  assert.equal(attrs.get('aria-valuenow'), '42');
  assert.equal(attrs.get('aria-label'), 'Downloading 2.2.1, 42 percent');
  paint('preparing');
  assert.equal(button.textContent, 'Preparing…');
  click();
  assert.deepEqual(actions, ['update-check']);
  paint('ready');
  assert.equal(attrs.has('role'), false);
  assert.equal(button.textContent, 'Restart to update');
  paint('ready', { busy: true });
  assert.equal(button.textContent, 'Restart when done');
  click();
  paint('ready', { busy: true, queued: true });
  assert.equal(hint.textContent, 'Restarts after processing');
  click();
  assert.deepEqual(actions, ['update-check', 'update-restart']);
  paint('current', { checkedAt: now });
  assert.equal(button.textContent, 'Up to date');
  now += 3000;
  timer();
  assert.equal(button.textContent, 'Check for updates');
  paint('failed');
  assert.equal(button.textContent, 'Try again');
  paint('unavailable');
  assert.match(hint.textContent, /package/);
  assert.equal(button.hidden, true);
  click();
  assert.deepEqual(actions, ['update-check', 'update-restart']);
  paint('idle');
  assert.equal(button.hidden, false);
  click();
  assert.deepEqual(actions, ['update-check', 'update-restart', 'update-check']);
});
