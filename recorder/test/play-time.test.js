'use strict';

/**
 * Where a moment of a call is in the file the capture program wrote. The first call is a real one, played on Windows with
 * spoken markers and measured in the finished video: 17.5, 60.5 and 97.5 s.
 */

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MIX = require('../lib/mix');
const { fileClock, clipOf, playShown } = require('../lib/play-time');
const { recordingStart } = require('../lib/recording-file');
const { buildReview } = require('../lib/review');

const [OUTSIDE, UNKNOWN] = ['outside', 'unknown'];
const t0 = Date.parse('2026-12-28T10:00:00Z');
const ms = (sec) => Math.round(t0 + sec * 1000);
const iso = (sec) => new Date(ms(sec)).toISOString();
const says = (at, text = 'hello there') => ({ t: 'transcript', ts: ms(at + 2), src: 'them', start: ms(at), end: ms(at + 2), text });
const mute = (at, muted) => ['me', 'them'].map((src) => ({ t: 'muted', ts: ms(at), src, muted }));
const crash = (down, up) => [
  { t: 'notice', ts: ms(down), message: MIX.CAPTURE_DOWN_NOTICE, recording: 'live-1' },
  { t: 'notice', ts: ms(up), message: MIX.CAPTURE_UP_NOTICE, recording: 'live-2' },
];
const call = (end, events, exp) => ({
  info: { started_at: iso(0), ended_at: iso(end), export: { status: 'ready', source: 'file', player_url: 'https://player.videodb.io/watch?v=example', ...exp } },
  events: [{ t: 'started', ts: t0 }, ...events, { t: 'ended', ts: ms(end) }].sort((a, b) => a.ts - b.ts),
});
/** Where a click on each line plays, and where a clip of it is cut: seconds of the file, or why there is none. */
const places = (raw) => {
  const model = buildReview(raw, { claudeApp: false, platform: 'win32' });
  const clock = fileClock(raw);
  const round = (v) => Math.round(v * 10) / 10;
  return {
    play: model.lines.map((l) => { const p = playShown(model.recording, l.start); return p.none || round(p.at); }),
    clip: clock && raw.events.filter((e) => e.t === 'transcript').map((e) => { const c = clipOf(clock, (e.start - t0) / 1000, (e.end - t0) / 1000); return c.none || round(c.from); }),
    model,
  };
};
const both = (raw, expected) => { const p = places(raw); assert.deepEqual(p.play, expected, 'play'); assert.deepEqual(p.clip, expected, 'clip'); };

const measured = [{ t: 'paused', ts: ms(25.195) }, { t: 'resumed', ts: ms(45.209) }, ...mute(68.2, true), ...mute(83.2, false), says(13.089), says(55.955), says(93.056)];

test('a pause and a mute stay in the file: a line plays, and a clip is cut, where it was said', () => {
  const real = [17.9, 60.8, 97.9];
  both(call(105.277, measured, { length_sec: 110.08, began_at: iso(-4.803) }), real);
  both(call(105.277, measured, { length_sec: 110.08 }), real); // an earlier version didn't save the start: the length proves it
  const { model } = places(call(105.277, measured, { length_sec: 110.08 }));
  assert.deepEqual(model.lines.map((l) => Math.round(l.start)), [13, 36, 73], 'the shown times still leave the pause out');
});

test('a length that does not show the pauses, and a recording that is no file: as before', () => {
  for (const exp of [{ length_sec: 85 }, { length_sec: 60 }, { length_sec: null }, { length_sec: 85, source: undefined }, { length_sec: 85, source: 'mix' }]) {
    const p = places(call(105.277, measured, exp));
    assert.equal(p.clip, null, JSON.stringify(exp));
    assert.deepEqual(p.play, [13.1, 35.9, 73]);
  }
});

// The capture ended at 91.2 s and ran again: the app noticed at 103.2 s, but the file began at 93 s.
const restarted = [...crash(91.2, 103.2), says(20), says(106.3), says(146)];

test('a later file is the recording: its lines play from its own start, and the others say that they are not in it', () => {
  both(call(148.5, restarted, { length_sec: 55.5, recording_id: 'live-2', began_at: iso(93) }), [OUTSIDE, 13.3, 53]);
});

test('a later file whose start is not known: no jump and no clip rather than a wrong one', () => {
  both(call(148.5, restarted, { length_sec: 55.5, recording_id: 'live-2' }), [UNKNOWN, UNKNOWN, UNKNOWN]);
  both(call(148.5, restarted, { length_sec: 55.5, recording_id: 'live-2', began_at: iso(-4000) }), [UNKNOWN, UNKNOWN, UNKNOWN]); // not this call's
});

test('the first file is the recording: what was said after it says so', () => {
  both(call(148.5, restarted, { length_sec: 93, recording_id: 'live-1', partial: 'interrupted', began_at: iso(-1.8) }), [21.8, OUTSIDE, OUTSIDE]);
  both(call(148.5, restarted, { length_sec: 93, recording_id: 'live-1', partial: 'interrupted' }), [21.8, OUTSIDE, OUTSIDE]);
});

test('an earlier call that does not say which file was sent: as before', () => {
  const p = places(call(148.5, restarted, { length_sec: 55.5 }));
  assert.equal(p.clip, null);
  assert.deepEqual(p.play, [20, 106.3, 146]);
});

test('after a sleep the length says whether the file has it; when it says neither, nothing after the sleep is played', () => {
  const slept = [{ t: 'slept', ts: ms(100), from: ms(40), to: ms(100) }, says(20), says(120)];
  for (const began of [{}, { began_at: iso(-2) }]) {
    both(call(200, slept, { length_sec: 202, ...began }), [22, 122]);
    both(call(200, slept, { length_sec: 142, ...began }), [22, 62]);
  }
  both(call(200, slept, { length_sec: 170, began_at: iso(-2) }), [22, UNKNOWN]);
  assert.equal(places(call(200, slept, { length_sec: 170 })).clip, null, 'nothing is proven: as before');
});

test('a clip keeps the part that is in the file, and the first and last moments play', () => {
  const clock = fileClock(call(148.5, restarted, { length_sec: 55.5, recording_id: 'live-2', began_at: iso(93) }));
  assert.deepEqual(clipOf(clock, 80, 100), { from: 0, to: 7 });
  assert.deepEqual(clipOf(clock, 140, 200), { from: 47, to: 55.5 });
  assert.deepEqual(clipOf(clock, 50, 93.5), { none: OUTSIDE });
  const shown = { clock: { ...clock, skips: [] } };
  assert.deepEqual(playShown(shown, 92), { at: 0 });
  assert.deepEqual(playShown(shown, 149), { at: 54.5 });
  assert.deepEqual(playShown(shown, 151), { none: OUTSIDE });
});

test('the line about pauses is true for the recording there is', () => {
  const pause = [{ t: 'paused', ts: ms(20) }, { t: 'resumed', ts: ms(50) }];
  const note = (events, exp, info) => { const raw = call(105, [...events, says(10)], exp); Object.assign(raw.info, info); return buildReview(raw, { claudeApp: false }).pausedNote; };
  assert.equal(note(pause, { length_sec: 105 }), 'Paused once, for 30s. Times skip the pause, and the recording keeps it as silence.');
  assert.equal(note([...pause, { t: 'paused', ts: ms(60) }, { t: 'resumed', ts: ms(70) }], { length_sec: 105 }), 'Paused 2 times, 40s in all. Times skip the pauses, and the recording keeps them as silence.');
  assert.equal(note(pause, { status: 'pending', source: undefined }, { capture_local: true }), 'Paused once, for 30s. Times skip the pause, and the recording keeps it as silence.', 'while it processes too');
  for (const source of ['mix', undefined]) assert.equal(note(pause, { source, length_sec: 75 }), 'Paused once, for 30s. Times match the recording, so paused time is left out.');
});

test("the recorder's own folder says when a file began; anything unclear says nothing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rooms-'));
  const write = (room, id, text) => { fs.mkdirSync(path.join(root, room, id), { recursive: true }); fs.writeFileSync(path.join(root, room, id, 'relay.json'), text); };
  write('a', 'live-0', '{}');
  write('b', 'live-1', JSON.stringify({ stage: 'complete', media: { media_start_time_unix_ms: 1798476355068.4 } }));
  write('b', 'live-2', JSON.stringify({ media: null }));
  write('b', 'live-3', '{ "media": ');
  write('b', 'live-4', JSON.stringify({ media: { media_start_time_unix_ms: '1798476355068' } }));
  write('b', 'live-6', JSON.stringify({ media: { media_start_time_unix_ms: 1e300 } })); // no such date
  assert.equal(recordingStart(root, 'live-1'), new Date(1798476355068).toISOString());
  for (const id of ['live-0', 'live-2', 'live-3', 'live-4', 'live-5', 'live-6', '../b/live-1', '', null]) assert.equal(recordingStart(root, id), null, String(id));
  assert.equal(recordingStart(path.join(root, 'none'), 'live-1'), null);
  assert.equal(recordingStart(null, 'live-1'), null);
});
