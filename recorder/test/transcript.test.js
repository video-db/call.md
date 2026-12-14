'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const T = require('../lib/transcript');

const t0 = 1_800_000_000_000;
const at = (sec) => t0 + sec * 1000;

test('lines without readable times keep their length instead of none (REC-59)', () => {
  const now = at(100);
  // Times counted from the stream start: the length is kept, the line ends when it arrived.
  const relative = T.transcriptEventFromMessage({ channel: 'transcript', data: { text: 'Relative stamp.', is_final: true, start: 25.5, end: 28 } }, 'them', now);
  assert.equal(relative.end, now);
  assert.equal(relative.end - relative.start, 2500);
  // No times at all: about 150 words a minute.
  const none = T.transcriptEventFromMessage({ channel: 'transcript', data: { text: 'one two three four five six seven eight nine ten', is_final: true } }, 'me', now);
  assert.equal(none.end - none.start, 4000);
  // Only a start: it runs for the length of its words, never past arrival.
  const startOnly = T.transcriptEventFromMessage({ channel: 'transcript', data: { text: 'one two three four five', is_final: true, start: at(98) } }, 'me', now);
  assert.deepEqual([startOnly.start, startOnly.end], [at(98), at(100)]);
  // Real times are used as they are.
  const real = T.transcriptEventFromMessage({ channel: 'transcript', data: { text: 'x', is_final: true, start: at(1), end: at(3) } }, 'me', now);
  assert.deepEqual([real.start, real.end], [at(1), at(3)]);
});

test('a line stored twice counts once (REC-57)', () => {
  const events = [
    { t: 'started', ts: t0, started_at: new Date(t0).toISOString() },
    { t: 'transcript', ts: at(8), src: 'me', text: 'First thing.', start: at(5), end: at(7) },
    { t: 'transcript', ts: at(9), src: 'me', text: 'First thing.', start: at(5), end: at(7) },
    { t: 'transcript', ts: at(20), src: 'me', text: 'First thing.', start: at(18), end: at(19) },
  ];
  assert.deepEqual(T.segmentsFrom(events, t0).map((s) => [s.text, s.start]), [['First thing.', 5], ['First thing.', 18]]);
});

test('LineSet spots the same line from another source within the slack', () => {
  const lines = new T.LineSet();
  lines.add('me', 'Great, see you Friday!', 12.3);
  assert.equal(lines.has('me', 'great see you friday', 12.3), true);
  assert.equal(lines.has('me', 'Great, see you Friday!', 13.5), false);
  assert.equal(lines.has('me', 'Great, see you Friday!', 13.5, 1.5), true);
  assert.equal(lines.has('them', 'Great, see you Friday!', 12.3), false);
});

test('clip offsets leave out stretches with both sides muted, like pauses (REC-155)', () => {
  const events = [
    { t: 'started', ts: at(0) },
    { t: 'muted', src: 'me', muted: true, ts: at(200) },
    { t: 'muted', src: 'them', muted: true, ts: at(200) },
    { t: 'muted', src: 'me', muted: false, ts: at(260) },
    { t: 'muted', src: 'them', muted: false, ts: at(260) },
  ];
  assert.equal(T.recordingOffset(events, t0, 300), 240);
  assert.equal(T.recordingOffset(events, t0, 230), 200, 'inside the stretch: its start');
  // One side muted is not silent: the other side is still recorded.
  const one = [{ t: 'started', ts: at(0) }, { t: 'muted', src: 'me', muted: true, ts: at(10) }, { t: 'muted', src: 'me', muted: false, ts: at(70) }];
  assert.equal(T.recordingOffset(one, t0, 100), 100);
  // A pause overlapping a both-muted stretch counts once.
  const both = [
    { t: 'started', ts: at(0) },
    { t: 'muted', src: 'me', muted: true, ts: at(10) },
    { t: 'muted', src: 'them', muted: true, ts: at(20) },
    { t: 'paused', ts: at(30) },
    { t: 'muted', src: 'me', muted: false, ts: at(40) },
    { t: 'resumed', ts: at(50) },
    { t: 'muted', src: 'them', muted: false, ts: at(60) },
  ];
  assert.equal(T.recordingOffset(both, t0, 100), 70);
});

test('clip offsets survive a clock that stepped back, and a doubled pause (e13)', () => {
  const stepped = [{ t: 'started', ts: at(0) }, { t: 'paused', ts: at(60) }, { t: 'transcript', ts: at(400) }, { t: 'resumed', ts: at(120) }];
  assert.equal(T.recordingOffset(stepped, t0, 150), 90);
  const doubled = [{ t: 'started', ts: at(0) }, { t: 'paused', ts: at(60) }, { t: 'paused', ts: at(61) }, { t: 'resumed', ts: at(120) }];
  assert.equal(T.recordingOffset(doubled, t0, 150), 90);
  assert.deepEqual(T.silentSpans(doubled), [{ from: at(60), to: at(120) }]);
});
