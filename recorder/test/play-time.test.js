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

const COACH = require('../lib/coach');
const MIX = require('../lib/mix');
const { fileClock, clipOf, playShown } = require('../lib/play-time');
const { recordingStart } = require('../lib/recording-file');
const T = require('../lib/transcript');
const { buildReview } = require('../lib/review');

const [OUTSIDE, UNKNOWN] = ['outside', 'unknown'];
const t0 = Date.parse('2026-12-28T10:00:00Z');
const ms = (sec) => Math.round(t0 + sec * 1000);
const iso = (sec) => new Date(ms(sec)).toISOString();
const says = (at, text = 'hello there') => ({ t: 'transcript', ts: ms(at + 2), src: 'them', start: ms(at), end: ms(at + 2), text });
const mute = (at, muted) => ['me', 'them'].map((src) => ({ t: 'muted', ts: ms(at), src, muted }));
const crash = (down, up) => [
  { t: 'notice', ts: ms(down), message: MIX.CAPTURE_DOWN_NOTICE },
  { t: 'notice', ts: ms(up), message: MIX.CAPTURE_UP_NOTICE },
];
const call = (end, events, exp) => ({
  info: { started_at: iso(0), ended_at: iso(end), export: { status: 'ready', source: 'file', player_url: 'https://player.videodb.io/watch?v=example', ...exp } },
  events: [{ t: 'started', ts: t0 }, ...events, { t: 'ended', ts: ms(end) }].sort((a, b) => a.ts - b.ts),
});
/** Where a click on each line plays, and where a clip of it is cut: seconds of the file, or why there is none. */
const places = (raw, platform = 'win32') => {
  const model = buildReview(raw, { claudeApp: false, platform });
  const clock = fileClock(raw, { platform });
  const round = (v) => Math.round(v * 10) / 10;
  return {
    play: model.segments.map((l) => { const p = playShown(model.recording, l.start); return p.none || round(p.at); }),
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
  assert.deepEqual(model.segments.map((l) => Math.round(l.start)), [13, 36, 73], 'the shown times still leave the pause out');
});

test('opening lines filled in from the recording play where they are in it, and so does a clip of them', () => {
  const word = (text, at) => ({ word: text, start: at + 4.803, end: at + 5.103 }); // as VideoDB indexes the file
  const live = [...measured.slice(0, 2), says(13.089), says(55.955)];
  const filled = T.headLines([word('Good', 3), word('morning.', 4.2), word('hello', 13.1), word('there', 13.4)], live, t0);
  assert.deepEqual(filled.map((l) => l.text), ['Good morning.']);
  for (const saved of [{ began_at: iso(-4.803) }, {}]) { // an earlier call too
    const raw = call(105.277, [...live, ...filled], { length_sec: 110.08, ...saved });
    both(raw, [7.8, 17.9, 60.8]);
    const clock = fileClock(raw, { platform: 'win32' });
    assert.deepEqual(clipOf(clock, 7.803, 15).from, 7.803);
    assert.ok(Math.abs(clipOf(clock, 7.803, 15).to - 19.803) < 0.01, 'the end is a live line');
    // The first live line is said at 13.089 s. A clip and a summary name it by its whole second, and mean the same line.
    for (const sec of [13, 13.089]) {
      assert.ok(Math.abs(clipOf(clock, sec, 15).from - (sec + 4.803)) < 0.01, `clip from ${sec}`);
      assert.ok(Math.abs(playShown({ clock: { ...clock, skips: [] } }, sec).at - (sec + 4.803)) < 0.01, `click at ${sec}`);
    }
    // A tip after the last opening line has the call's time.
    assert.ok(Math.abs(playShown({ clock: { ...clock, skips: [] } }, 10).at - 14.803) < 0.01);
    const { from, to } = clipOf(clock, 13, 16); // 0:13 to 0:16
    assert.deepEqual([from, to].map((v) => Math.round(v * 10) / 10), [17.8, 20.8]);
  }
});

test('an opening line in the same second as the first live line keeps its own place', () => {
  const live = [says(13.9)];
  const filled = { ...says(13.2, 'good morning'), filled: true };
  const raw = call(60, [...live, filled], { length_sec: 64.8, began_at: iso(-4.8) });
  both(raw, [13.2, 18.7]);
});

test('opening lines that run up to the first live line leave its whole second to it', () => {
  const words = Array.from({ length: 20 }, (_, i) => ({ word: `w${i}`, start: 8 + i * 0.3, end: 8.4 + i * 0.3 }));
  const live = [says(13.4)];
  const filled = T.headLines(words, live, t0);
  assert.ok(filled.length && (filled.at(-1).end - t0) / 1000 > 13, 'the last opening line ends after 0:13');
  const clock = fileClock(call(60, [...live, ...filled], { length_sec: 64.8, began_at: iso(-4.8) }), { platform: 'win32' });
  assert.deepEqual([12, 13, 13.4].map((sec) => Math.round(playShown({ clock: { ...clock, skips: [] } }, sec).at * 10) / 10), [12, 17.8, 18.2]);
});

test('opening lines keep their place in a call without a live line, with a pause or with a restart before the first one', () => {
  // This version fills in no line in these calls. One that is there all the same, from an earlier version, has the file's time.
  const opening = { ...says(8, 'good morning'), filled: true };
  const pause = [{ t: 'paused', ts: ms(10) }, { t: 'resumed', ts: ms(20) }];
  const words = [{ word: 'good', start: 8, end: 8.4 }, { word: 'morning', start: 8.5, end: 9 }];
  assert.deepEqual([[], [...pause, says(30)]].map((events) => T.headLines(words, events, t0)), [[], []]);
  assert.equal(T.beginsWithCall([...crash(10, 12), says(30)], { duration_sec: 60, export: { source: 'file', length_sec: 64.8 } }), false);
  both(call(60, [opening], { length_sec: 64.8, began_at: iso(-4.8) }), [8]);
  both(call(60, [opening, ...pause, says(30)], { length_sec: 64.8, began_at: iso(-4.8) }), [8, 34.8]);
  both(call(60, [opening, ...crash(10, 12), says(30)], { length_sec: 53, began_at: iso(7) }), [8, 23]);
});

test("without an opening line every time is the call's, also with a line filled in later or fetched after a loss", () => {
  const later = { ...says(30), filled: true };
  const pause = [{ t: 'paused', ts: ms(6) }, { t: 'resumed', ts: ms(8) }];
  for (const events of [[], [says(13)], [says(13), later], [{ ...says(4), backfill: true }, says(13)], [...pause, says(13)], [...crash(6, 8), says(13)]]) {
    const clock = fileClock(call(60, events, { length_sec: 64.8, began_at: iso(-4.8) }), { platform: 'win32' });
    assert.equal(clock.headTo, undefined);
    assert.ok(Math.abs(playShown({ clock: { ...clock, skips: [] } }, 5).at - 9.8) < 0.01);
  }
});

test('on macOS the file leaves pauses out: a call with one is as before, and any other uses the start of its file', () => {
  for (const quiet of [measured.slice(0, 2), [...mute(68.2, true), ...mute(83.2, false)]]) {
    for (const exp of [{ length_sec: 90.08, began_at: iso(-4.803) }, { length_sec: 110.08 }]) {
      const raw = call(105.277, [...quiet, says(13.089), says(93.056)], exp);
      assert.equal(fileClock(raw, { platform: 'darwin' }), null);
      assert.equal(buildReview(raw, { claudeApp: false, platform: 'darwin' }).recording.clock, undefined);
      assert.ok(fileClock(raw, { platform: 'linux' }) || exp.length_sec === 90.08);
    }
  }
  const oneSide = [mute(20, true)[0], mute(30, false)[0], says(13.089)];
  const p = places(call(105.277, oneSide, { length_sec: 110.08, began_at: iso(-4.803) }), 'darwin');
  assert.deepEqual([p.play, p.clip], [[17.9], [17.9]]);
  assert.deepEqual(places(call(148.5, restarted, { length_sec: 55.5, began_at: iso(93) }), 'darwin').play, [OUTSIDE, 13.3, 53]);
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
  both(call(148.5, restarted, { length_sec: 55.5, began_at: iso(93) }), [OUTSIDE, 13.3, 53]);
});

test('several files and no known start: no jump and no clip rather than a wrong one', () => {
  for (const began_at of [null, iso(-4000)]) both(call(148.5, restarted, { length_sec: 55.5, began_at }), [UNKNOWN, UNKNOWN, UNKNOWN]); // the second is not this call's
});

test('the first of several files is the recording: what was said after it is outside', () => {
  both(call(148.5, restarted, { length_sec: 93, partial: 'interrupted', began_at: iso(-1.8) }), [21.8, OUTSIDE, OUTSIDE]);
});

test('one file whose start could not be read: its length tells, or it is as before', () => {
  both(call(105.277, measured, { length_sec: 110.08, began_at: null }), [17.9, 60.8, 97.9]);
  const p = places(call(105.277, measured, { length_sec: 60, began_at: null }));
  assert.equal(p.clip, null);
  assert.deepEqual(p.play, [13.1, 35.9, 73]);
});

test('a file that began late: what was said before it is outside, and the rest plays in its place', () => {
  both(call(100, [says(5), says(60)], { length_sec: 80, began_at: iso(20) }), [OUTSIDE, 40]);
});

test('a call cut off by a crash: its file goes on after the last saved line, so only a saved start tells where it began', () => {
  const crashed = (end, events, exp) => {
    const raw = call(end, events, exp);
    raw.events = raw.events.map((e) => (e.t === 'ended' ? { ...e, reason: 'interrupted' } : e));
    return raw;
  };
  // The last line is saved at 60 s, and the file ends at 70 s.
  const said = [says(13), says(55)];
  const pause = [{ t: 'paused', ts: ms(25) }, { t: 'resumed', ts: ms(45) }];
  both(crashed(60, said, { length_sec: 74.8, began_at: iso(-4.8) }), [17.8, 59.8]);
  both(crashed(60, [...said, ...pause], { length_sec: 74.8, began_at: iso(-4.8) }), [17.8, 59.8]);
  // Without a saved start its length would say -14.8 s: as before.
  for (const exp of [{}, { began_at: null }]) {
    const p = places(crashed(60, said, { length_sec: 74.8, ...exp }));
    assert.equal(p.clip, null);
    assert.deepEqual(p.play, [13, 55]);
  }
  // Asleep for 10 s, and 10 s more in the file than in the call: the length can't say whether the file has the sleep.
  both(crashed(60, [...said, { t: 'slept', ts: ms(40), from: ms(30), to: ms(40) }], { length_sec: 64.8, began_at: iso(-4.8) }), [17.8, UNKNOWN]);
});

test('a sleep during a pause: a later line plays where it is, whether the file has the time of the sleep or not', () => {
  // Paused from 20 to 340 s, asleep from 30 to 330 s of it.
  const pause = [{ t: 'paused', ts: ms(20) }, { t: 'resumed', ts: ms(340) }];
  const slept = { t: 'slept_in_pause', ts: ms(330), from: ms(30), to: ms(330) };
  const made = (length, events = [slept]) => call(400, [says(13), ...pause, ...events, says(350)], { length_sec: length, began_at: iso(-4.8) });
  both(made(104.8), [17.8, 54.8]); // without it
  both(made(404.8), [17.8, 354.8]); // with it
  both(made(250), [17.8, UNKNOWN]); // neither: nobody can say
  // The page, its times, the talk share and the notes are the same as without that line in the log.
  const shown = ({ recording: { clock, ...recording }, ...model }) => JSON.parse(JSON.stringify({ ...model, recording }, (key, value) => (key === 'index' || key === 'generatedAt' ? undefined : value))); // index: the line's place in the log
  for (const length of [104.8, 404.8]) assert.deepEqual(shown(places(made(length)).model), shown(places(made(length, [])).model));
  const { startedAt, endedAt, events } = MIX.clockFor(made(104.8));
  for (const sec of [13, 25, 200, 350]) assert.equal(T.recordingOffset(events, startedAt, sec), T.recordingOffset(made(104.8, []).events, startedAt, sec));
  assert.deepEqual(COACH.mutedSpansFrom(events, startedAt, endedAt), COACH.mutedSpansFrom(made(104.8, []).events, startedAt, endedAt));
});

test('an earlier call whose capture ran twice: as before', () => {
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
  const clock = fileClock(call(148.5, restarted, { length_sec: 55.5, began_at: iso(93) }), { platform: 'win32' });
  assert.deepEqual(clipOf(clock, 80, 100), { from: 0, to: 7 });
  assert.deepEqual(clipOf(clock, 140, 200), { from: 47, to: 55.5 });
  assert.deepEqual(clipOf(clock, 50, 93.5), { none: OUTSIDE });
  const shown = { clock: { ...clock, skips: [] } };
  assert.deepEqual(playShown(shown, 92), { at: 0 });
  assert.deepEqual(playShown(shown, 149), { at: 54.5 });
  assert.deepEqual(playShown(shown, 151), { none: OUTSIDE });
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
  assert.equal(recordingStart(root, 'live-1'), '2026-12-28T16:45:55.068Z');
  for (const id of ['live-0', 'live-2', 'live-3', 'live-4', 'live-5', 'live-6', '../b/live-1', '', null]) assert.equal(recordingStart(root, id), null, String(id));
  assert.equal(recordingStart(path.join(root, 'none'), 'live-1'), null);
  assert.equal(recordingStart(null, 'live-1'), null);
});
