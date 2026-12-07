'use strict';

// settings.json: defaults, and what the Settings window may change.

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../lib/settings');

const opts = { languages: [{ code: 'auto' }, { code: 'hi' }], maxPrompt: 2000, defaultPrompt: 'Default prompt.' };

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
