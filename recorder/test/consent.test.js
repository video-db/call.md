'use strict';

// Telling people a call is recorded: the line Copy puts on the clipboard, the card on the controls,
// and the line Claude may add to a calendar invite (lib/consent.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../lib/consent');

test('the notice copies one short line for the meeting chat, built by one function that can add the screen', () => {
  assert.equal(C.RECORDING_NOTICE, "I'm recording this call with Call.md for notes.");
  assert.equal(C.recordingNotice(), C.RECORDING_NOTICE);
  assert.equal(C.recordingNotice({ screen: false }), C.RECORDING_NOTICE);
  assert.equal(C.recordingNotice({ screen: true }), "I'm recording this call and my screen with Call.md for notes.");
  assert.ok(!C.RECORDING_NOTICE.includes(String.fromCharCode(0x2014)), 'no em dashes');
});

test('the card says "Let people know you\'re recording", has Copy, and stays about 30 seconds', () => {
  const card = C.noticeMessage();
  assert.equal(C.NOTICE_PROMPT, "Let people know you're recording");
  assert.equal(card.kind, 'notice');
  assert.equal(card.text, C.NOTICE_PROMPT);
  assert.equal(card.ms, 30_000);
  assert.deepEqual(
    card.actions.map((a) => [a.id, a.label]),
    [[C.COPY_ACTION, 'Copy']]
  );
  assert.ok(card.actions[0].title.includes(C.RECORDING_NOTICE), 'the button says what it copies');
  assert.ok(C.noticeMessage({ screen: true }).actions[0].title.includes('and my screen'));
});

test('the card shows on every recording unless the Settings switch is off', () => {
  assert.equal(C.noticeOn({}), true);
  assert.equal(C.noticeOn(null), true);
  assert.equal(C.noticeOn({ recording_notice: true }), true);
  assert.equal(C.noticeOn({ recording_notice: false }), false);
});

test('the invite note is one line, and the setting is Ask each time unless it is Never', () => {
  assert.equal(C.INVITE_NOTE, 'This call is recorded with Call.md for notes.');
  assert.deepEqual([...C.INVITE_NOTE_CHOICES], ['ask', 'never']);
  assert.equal(C.DEFAULT_INVITE_NOTE, 'ask');
  assert.deepEqual({ ...C.INVITE_NOTE_LABELS }, { ask: 'Ask each time', never: 'Never' });
  assert.equal(C.inviteNoteSetting({}), 'ask');
  assert.equal(C.inviteNoteSetting(null), 'ask');
  assert.equal(C.inviteNoteSetting({ invite_note: 'never' }), 'never');
  assert.equal(C.inviteNoteSetting({ invite_note: 'always' }), 'ask', 'there is no choice that skips asking');
});
