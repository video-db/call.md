'use strict';

/** The mixed recording's plan and timeline (mix.js), on synthetic meetings. */

const test = require('node:test');
const assert = require('node:assert/strict');

const MIX = require('../lib/mix');
const R = require('../lib/review');
const T = require('../lib/transcript');

const T0 = Date.UTC(2026, 10, 3, 10, 0, 0); // Tuesday 3 November 2026, 10:00 UTC
const at = (sec) => T0 + sec * 1000;
const iso = (ms) => new Date(ms).toISOString();

const mute = (side, sec) => ({ t: 'muted', src: side, muted: true, ts: at(sec) });
const unmute = (side, sec) => ({ t: 'muted', src: side, muted: false, ts: at(sec) });
const pause = (sec) => ({ t: 'paused', ts: at(sec) });
const resume = (sec) => ({ t: 'resumed', ts: at(sec) });
const slept = (from, to) => ({ t: 'slept', ts: at(to), from: at(from), to: at(to) });
const down = (sec) => ({ t: 'notice', level: 'error', message: MIX.CAPTURE_DOWN_NOTICE, ts: at(sec) });
const up = (sec) => ({ t: 'notice', level: 'info', message: MIX.CAPTURE_UP_NOTICE, ts: at(sec) });
const line = (src, text, sec, forSec = 4) => ({ t: 'transcript', src, text, start: at(sec), end: at(sec + forSec), ts: at(sec + forSec) });

/** A meeting folder as review.loadMeeting reads it: started at T0, ended endSec later. */
function meeting(endSec, events = [], info = {}) {
  return {
    info: { meeting_id: '2026-11-03-1000-weekly-sync', title: 'Weekly sync', started_at: iso(T0), ended_at: iso(at(endSec)), capture_session_id: 'cap-1', ...info },
    events: [{ t: 'started', ts: T0, started_at: iso(T0) }, ...events, { t: 'ended', ts: at(endSec) + 40, reason: 'user', duration_sec: endSec }],
  };
}

const track = (side, id, duration, extra = {}) => ({ rtstream_id: id, side, created_at: 1, state: 'ready', asset_id: `a-${id}`, duration, fields: ['duration', 'name', 'videoId'], ...extra });
const both = (dMe, dThem = dMe, extra = {}) => [track('me', 'rts-mic', dMe, extra.me), track('them', 'rts-sys', dThem, extra.them)];
const clipsOf = (plan, side) => plan.tracks.filter((t) => t.side === side).flatMap((t) => t.clips).map((c) => ({ at: +c.at.toFixed(3), start: +c.start.toFixed(3), duration: +c.duration.toFixed(3) }));
const chosen = (plan, side) => plan.tracks.find((t) => t.side === side).hypothesis;
const logOf = (plan, side) => plan.log.find((l) => l.extra.side === side);

// ---------------------------------------------------------------- reading the meeting

test('capture runs come from the recorder notices: one run, or one per restart, ending at the meeting end', () => {
  assert.deepEqual(MIX.captureRuns([], T0, at(600)), [{ from: 0, to: 600 }]);
  assert.deepEqual(MIX.captureRuns([down(200), up(205)], T0, at(600)), [
    { from: 0, to: 200 },
    { from: 205, to: 600 },
  ]);
  // A capture that never came back ends its run where it stopped.
  assert.deepEqual(MIX.captureRuns([down(200)], T0, at(600)), [{ from: 0, to: 200 }]);
  // Notices after the end, and a second "running again", change nothing.
  assert.deepEqual(MIX.captureRuns([up(10), down(200), up(205), up(206), { t: 'ended', ts: at(600) }, down(700)], T0, at(600)), [
    { from: 0, to: 200 },
    { from: 205, to: 600 },
  ]);
});

test('the notices name each run\'s file, and each run says how long at least one side was recorded', () => {
  const named = (e, recording) => ({ ...e, recording });
  const events = [mute('me', 100), named(down(200), 'live-1'), named(up(205), 'live-2'), mute('them', 206), unmute('them', 300), pause(310), named(down(400), 'live-2'), named(up(410), 'live-3')];
  assert.deepEqual(MIX.soundByRun(events, T0, at(600)), [
    { from: 0, to: 200, recording: 'live-1', sec: 200, on: 200, screen: false },
    { from: 205, to: 400, recording: 'live-2', sec: 11, on: 105, screen: false },
    { from: 410, to: 600, recording: 'live-3', sec: 0, on: 0, screen: false },
  ]);
  // Calls from before the notices named a file.
  assert.deepEqual(MIX.soundByRun([down(200), up(205)], T0, at(600)), [{ from: 0, to: 200, sec: 200, on: 200, screen: false }, { from: 205, to: 600, sec: 395, on: 395, screen: false }]);
});

test('each run says whether a window or display was recorded in it', () => {
  const says = (...events) => MIX.soundByRun([...events, down(200), up(205)], T0, at(600)).map((r) => r.screen);
  const screen = (sec, state) => ({ ts: at(sec), t: 'window', state });
  assert.deepEqual(says(screen(0, 'recording'), screen(200, 'interrupted'), screen(206, 'reattached')), [true, true]);
  assert.deepEqual(says(screen(0, 'recording'), screen(200, 'interrupted'), screen(206, 'lost')), [true, false]);
  assert.deepEqual(says(screen(0, 'off')), [false, false], 'the gray card');
  assert.deepEqual(says(screen(0, 'off'), screen(300, 'on')), [false, true]);
  assert.deepEqual(says({ ts: at(300), t: 'window_switched', app: 'Notes' }), [false, true]);
  assert.deepEqual(says(screen(300, 'a state of a later version')), [false, true], 'not known: counted as recorded');
});

test('a side is sounding while the capture runs, unless paused, asleep or that side is muted', () => {
  const events = [mute('me', 100), unmute('me', 160), pause(200), resume(260), slept(300, 420), mute('them', 500)];
  const spans = require('../lib/coach').mutedSpansFrom(meeting(600, events).events, T0, at(600));
  assert.deepEqual(MIX.soundingStretches(spans, 'me', { from: 0, to: 600 }), [
    { from: 0, to: 100 },
    { from: 160, to: 200 },
    { from: 260, to: 300 },
    { from: 420, to: 600 },
  ]);
  assert.deepEqual(MIX.soundingStretches(spans, 'them', { from: 0, to: 600 }), [
    { from: 0, to: 200 },
    { from: 260, to: 300 },
    { from: 420, to: 500 },
  ]);
  // Inside one capture run only.
  assert.deepEqual(MIX.soundingStretches(spans, 'me', { from: 150, to: 280 }), [
    { from: 160, to: 200 },
    { from: 260, to: 280 },
  ]);
});

test('the mixed recording runs on the review page clock: paused and asleep time out, so the times match exactly', () => {
  const events = [line('me', 'Hello there.', 10), pause(100), resume(160), line('them', 'Back again.', 200), slept(300, 420), line('me', 'After the nap.', 450), mute('me', 500), mute('them', 510), line('them', 'x', 520)];
  const raw = meeting(600, events);
  const clock = MIX.clockFor(raw);
  const review = R.buildReview(raw, { now: at(700) });
  const wall = T.segmentsFrom(raw.events, T0);
  assert.equal(review.segments.length, wall.length);
  review.segments.forEach((s, i) => assert.equal(clock.rec(wall[i].start), s.start));
  // Both sides muted is not taken out: that stretch plays as silence, as the review page shows it.
  assert.equal(clock.lengthSec, 600 - 60 - 120);
  assert.equal(MIX.planMix(raw, both(600)).lengthSec, review.spanSec);
});

test('stream creation times are read as seconds, milliseconds or a date text; a date text without a zone is UTC', () => {
  assert.equal(MIX.epochMs(1762164000), 1762164000000);
  assert.equal(MIX.epochMs(1762164000123), 1762164000123);
  assert.equal(MIX.epochMs('2026-11-03T10:00:00Z'), T0);
  assert.equal(MIX.epochMs('2026-11-03T10:00:00'), T0);
  assert.equal(MIX.epochMs('2026-11-03T15:30:00+05:30'), T0);
  for (const v of [null, undefined, '', 1, 0, 'soon', true]) assert.equal(MIX.epochMs(v), null);
});

test('an export answer gives its recording start only from a start field, and its field names for the log', () => {
  assert.equal(MIX.recordingStartOf({ videoId: 'a-1', duration: 60 }), null);
  assert.equal(MIX.recordingStartOf({ startTime: T0 / 1000, createdAt: T0 / 1000 + 900 }), T0);
  assert.equal(MIX.recordingStartOf({ start: 0, recordingStart: '2026-11-03T10:00:00Z' }), T0);
  assert.equal(MIX.recordingStartOf({ createdAt: '2026-11-03T10:00:00Z' }), null, 'when the asset was made is not when the recording began');
  assert.deepEqual(MIX.exportFields({ videoId: 'a-1', name: 'x', duration: 3 }), ['duration', 'name', 'videoId']);
  assert.deepEqual(MIX.exportFields(null), []);
});

// ---------------------------------------------------------------- alignment

test('no mutes: each side plays whole from the start, in step', () => {
  const plan = MIX.planMix(meeting(600), both(600));
  assert.deepEqual(clipsOf(plan, 'me'), [{ at: 0, start: 0, duration: 600 }]);
  assert.deepEqual(clipsOf(plan, 'them'), [{ at: 0, start: 0, duration: 600 }]);
  assert.equal(plan.audible, true);
  const l = logOf(plan, 'me');
  assert.equal(l.level, 'info');
  assert.deepEqual(
    { rtstream: l.extra.rtstream, asset: l.extra.asset, duration: l.extra.duration, gaps: l.extra.expected_gaps, concat: l.extra.expected_concat, fields: l.extra.fields },
    { rtstream: 'rts-mic', asset: 'a-rts-mic', duration: 600, gaps: 600, concat: 600, fields: ['duration', 'name', 'videoId'] }
  );
});

test('an export a little longer than the meeting (the capture started a moment early) is lined up by its end', () => {
  const plan = MIX.planMix(meeting(600), both(601.5));
  assert.deepEqual(clipsOf(plan, 'me'), [{ at: 0, start: 1.5, duration: 600 }]);
  const short = MIX.planMix(meeting(600), both(598));
  assert.deepEqual(clipsOf(short, 'them'), [{ at: 2, start: 0, duration: 598 }]);
});

test('one side muted, gaps kept: the muted stretch is skipped in the asset and stays silent, the other side plays through', () => {
  const plan = MIX.planMix(meeting(600, [mute('me', 100), unmute('me', 160)]), both(600));
  assert.equal(chosen(plan, 'me'), 'gaps');
  assert.deepEqual(clipsOf(plan, 'me'), [
    { at: 0, start: 0, duration: 100 },
    { at: 160, start: 160, duration: 440 },
  ]);
  assert.deepEqual(clipsOf(plan, 'them'), [{ at: 0, start: 0, duration: 600 }]);
  assert.deepEqual([logOf(plan, 'me').extra.expected_gaps, logOf(plan, 'me').extra.expected_concat, logOf(plan, 'me').extra.chosen], [600, 540, 'gaps']);
});

test('one side muted, concatenated: the asset is read back to back and the audio after the mute still lands at its time', () => {
  const plan = MIX.planMix(meeting(600, [mute('me', 100), unmute('me', 160)]), both(540, 600));
  assert.equal(chosen(plan, 'me'), 'concat');
  assert.deepEqual(clipsOf(plan, 'me'), [
    { at: 0, start: 0, duration: 100 },
    { at: 160, start: 100, duration: 440 },
  ]);
  assert.equal(logOf(plan, 'me').extra.chosen, 'concat');
});

test('a pause leaves both sides out for its length, and the two sides stay in step after it, either reading', () => {
  const events = [pause(200), resume(260)];
  const gaps = MIX.planMix(meeting(600, events), both(600));
  assert.equal(gaps.lengthSec, 540);
  for (const side of ['me', 'them']) {
    assert.deepEqual(clipsOf(gaps, side), [
      { at: 0, start: 0, duration: 200 },
      { at: 200, start: 260, duration: 340 },
    ]);
  }
  const concat = MIX.planMix(meeting(600, events), both(540));
  for (const side of ['me', 'them']) {
    assert.deepEqual(clipsOf(concat, side), [
      { at: 0, start: 0, duration: 200 },
      { at: 200, start: 200, duration: 340 },
    ]);
  }
  // A word said at wall time 300 is at 240 in the recording, as on the review page.
  const c = clipsOf(gaps, 'me')[1];
  assert.equal(c.at + (300 - 260), 240);
});

test('a sleep is left out like a pause', () => {
  const plan = MIX.planMix(meeting(900, [slept(300, 420)]), both(900, 780));
  assert.equal(plan.lengthSec, 780);
  assert.deepEqual(clipsOf(plan, 'me'), [
    { at: 0, start: 0, duration: 300 },
    { at: 300, start: 420, duration: 480 },
  ]);
  assert.equal(chosen(plan, 'them'), 'concat');
  assert.deepEqual(clipsOf(plan, 'them'), [
    { at: 0, start: 0, duration: 300 },
    { at: 300, start: 300, duration: 480 },
  ]);
});

test('a side muted at the end: its export ends at the mute, or runs to the capture stop, and lands right either way', () => {
  const events = [mute('me', 100), unmute('me', 160), mute('me', 550)];
  const toMute = MIX.planMix(meeting(600, events), both(550, 600));
  assert.deepEqual([chosen(toMute, 'me'), toMute.tracks[0].anchor], ['gaps', 'last_sound']);
  assert.deepEqual(clipsOf(toMute, 'me'), [
    { at: 0, start: 0, duration: 100 },
    { at: 160, start: 160, duration: 390 },
  ]);
  const toStop = MIX.planMix(meeting(600, events), both(600));
  assert.deepEqual([chosen(toStop, 'me'), toStop.tracks[0].anchor], ['gaps', 'capture_stop']);
  assert.deepEqual(clipsOf(toStop, 'me'), clipsOf(toMute, 'me'));
  const concat = MIX.planMix(meeting(600, events), both(490, 600));
  assert.equal(chosen(concat, 'me'), 'concat');
  assert.deepEqual(clipsOf(concat, 'me'), [
    { at: 0, start: 0, duration: 100 },
    { at: 160, start: 100, duration: 390 },
  ]);
});

test('a capture restart: one stream per side per run, each lined up with its own run, silence while the capture was down', () => {
  const events = [down(200), up(205), mute('them', 300), unmute('them', 330)];
  const tracks = [
    track('me', 'rts-mic-1', 200),
    track('them', 'rts-sys-1', 200),
    track('me', 'rts-mic-2', 395),
    track('them', 'rts-sys-2', 395),
  ];
  const plan = MIX.planMix(meeting(600, events), tracks);
  assert.deepEqual(clipsOf(plan, 'me'), [
    { at: 0, start: 0, duration: 200 },
    { at: 205, start: 0, duration: 395 },
  ]);
  assert.deepEqual(clipsOf(plan, 'them'), [
    { at: 0, start: 0, duration: 200 },
    { at: 205, start: 0, duration: 95 },
    { at: 330, start: 125, duration: 270 },
  ]);
  // The order comes from the streams' creation times when VideoDB gives them.
  const dated = [
    track('me', 'rts-mic-2', 395, { created_at: iso(at(205)) }),
    track('me', 'rts-mic-1', 200, { created_at: iso(at(-1)) }),
  ];
  assert.deepEqual(clipsOf(MIX.planMix(meeting(600, events), dated), 'me'), clipsOf(plan, 'me'));
});

test('streams that do not match the runs one to one: creation times split them, or the newest goes with the last run', () => {
  const runs = [
    { from: 0, to: 200 },
    { from: 205, to: 600 },
  ];
  // One stream for two runs and no readable time: it is the last run's.
  const one = MIX.pairStreams([track('me', 'a', 395)], runs, T0);
  assert.deepEqual(one.map((p) => p.window), [runs[1]]);
  // Three streams for one run (VideoDB opened a new one after a reconnect): each covers up to the next one's creation.
  const three = MIX.pairStreams(
    [track('me', 'c', 10, { created_at: iso(at(400)) }), track('me', 'a', 10, { created_at: iso(at(-2)) }), track('me', 'b', 10, { created_at: iso(at(100)) })],
    [{ from: 0, to: 600 }],
    T0
  );
  assert.deepEqual(
    three.map((p) => [p.track.rtstream_id, p.window]),
    [
      ['a', { from: 0, to: 100 }],
      ['b', { from: 100, to: 400 }],
      ['c', { from: 400, to: 600 }],
    ]
  );
  // More streams than runs without times: the older ones get no window and are left out, with a warning.
  const plan = MIX.planMix(meeting(600), [track('me', 'old', 100), track('me', 'new', 600)]);
  assert.deepEqual(plan.tracks.map((t) => t.rtstream_id), ['new']);
  assert.ok(plan.log.some((l) => l.level === 'warn' && l.extra.rtstream === 'old'));
});

test('a side with no recording is left out, and the other plays alone', () => {
  const plan = MIX.planMix(meeting(600), [track('me', 'rts-mic', 600), { rtstream_id: 'rts-sys', side: 'them', state: 'none' }]);
  assert.deepEqual(plan.tracks.map((t) => t.side), ['me']);
  const body = MIX.composition(plan);
  assert.equal(body.timeline.tracks.filter((t) => t.clips[0].asset.type === 'audio').length, 1);
});

test('a side muted the whole call plays nothing; with both sides like that there is nothing to hear', () => {
  const plan = MIX.planMix(meeting(600, [mute('them', 0)]), both(600, 2));
  assert.equal(chosen(plan, 'them'), 'silent');
  assert.deepEqual(clipsOf(plan, 'them'), []);
  assert.equal(plan.audible, true);
  const none = MIX.planMix(meeting(600, [mute('me', 0), mute('them', 0)]), both(2));
  assert.equal(none.audible, false);
});

test('neither reading fits: the whole track is placed end-aligned with the capture stop, and a warning is logged', () => {
  const plan = MIX.planMix(meeting(600, [mute('me', 100), unmute('me', 160)]), both(450, 600));
  assert.equal(chosen(plan, 'me'), 'fallback');
  assert.deepEqual(clipsOf(plan, 'me'), [{ at: 150, start: 0, duration: 450 }]);
  const l = logOf(plan, 'me');
  assert.equal(l.level, 'warn');
  assert.deepEqual([l.extra.expected_gaps, l.extra.expected_concat, l.extra.chosen], [600, 540, 'fallback']);
  // Longer than the meeting: its start is cut.
  assert.deepEqual(clipsOf(MIX.planMix(meeting(600), both(700)), 'me'), [{ at: 0, start: 100, duration: 600 }]);
  // Within 3 % of a long export still fits.
  assert.equal(chosen(MIX.planMix(meeting(3600), both(3700)), 'me'), 'gaps');
});

test('a start time in the export answer is the anchor instead of the end, and one far off is ignored', () => {
  const events = [mute('me', 100), unmute('me', 160)];
  const started = { start_ms: at(2) };
  const gaps = MIX.planMix(meeting(600, events), both(598, 598, { me: started, them: started }));
  assert.deepEqual([chosen(gaps, 'me'), gaps.tracks[0].anchor], ['gaps', 'start']);
  assert.deepEqual(clipsOf(gaps, 'me'), [
    { at: 2, start: 0, duration: 98 },
    { at: 160, start: 158, duration: 440 },
  ]);
  const concat = MIX.planMix(meeting(600, events), both(538, 598, { me: started }));
  assert.equal(chosen(concat, 'me'), 'concat');
  assert.deepEqual(clipsOf(concat, 'me'), [
    { at: 2, start: 0, duration: 98 },
    { at: 160, start: 98, duration: 440 },
  ]);
  // A start time an hour before the meeting is not believed: the end anchors it.
  const off = MIX.planMix(meeting(600), both(600, 600, { me: { start_ms: at(-3600) } }));
  assert.deepEqual([chosen(off, 'me'), off.tracks[0].anchor], ['gaps', 'last_sound']);
  // Neither reading fits with a start time: placed from that start.
  const odd = MIX.planMix(meeting(600, events), both(300, 600, { me: started }));
  assert.deepEqual([chosen(odd, 'me'), clipsOf(odd, 'me')], ['fallback', [{ at: 2, start: 0, duration: 300 }]]);
});

test('a track never asks for more audio than its asset has, nor plays past the end', () => {
  const plan = MIX.planMix(meeting(600, [pause(590)]), both(600.25));
  for (const t of plan.tracks) {
    for (const c of t.clips) {
      assert.ok(c.start + c.duration <= t.duration + 1e-9);
      assert.ok(c.at + c.duration <= plan.lengthSec + 1e-9);
    }
  }
  const body = MIX.composition(plan);
  for (const clip of body.timeline.tracks.flatMap((t) => t.clips).filter((c) => c.asset.type === 'audio')) assert.ok(clip.asset.start + clip.duration <= 600.25);
});

// ---------------------------------------------------------------- the timeline

test('the timeline: a dark 1280x720 card with the Call.md label, the title and the date, and each side on its own audio track', () => {
  const plan = MIX.planMix(meeting(600, [mute('me', 100), unmute('me', 160)]), both(600), { locale: 'en-US', timeZone: 'UTC' });
  const body = MIX.composition(plan);
  assert.equal(body.timeline.background, '#0E1014');
  assert.equal(body.timeline.resolution, '1280x720');
  const tracks = body.timeline.tracks;
  assert.deepEqual(tracks.map((t) => t.z_index), [0, 1, 2, 3, 4]);
  assert.deepEqual(tracks[0].clips.map((c) => [c.start, c.duration, c.asset]), [
    [0, 100, { type: 'audio', id: 'a-rts-mic', start: 0, volume: 1 }],
    [160, 440, { type: 'audio', id: 'a-rts-mic', start: 160, volume: 1 }],
  ]);
  assert.deepEqual(tracks[1].clips.map((c) => c.asset.id), ['a-rts-sys']);
  assert.deepEqual(MIX.textsOf(body), ['Call.md', 'Weekly sync', 'Tuesday, November 3 · 10:00 AM']);
  const [label, title, date] = tracks.slice(2).map((t) => t.clips[0]);
  for (const c of [label, title, date]) {
    assert.deepEqual([c.start, c.duration, c.fit], [0, 600, 'contain'], 'text keeps its box only with fit contain, for the whole recording');
    assert.equal(c.asset.width, 1280);
    assert.equal(Math.round(c.offset.x * 1280), 72, '72 px from the left');
    assert.equal(Number.isInteger(c.asset.font.size), true, 'whole pixels');
  }
  assert.deepEqual([label.asset.font.family, label.asset.font.color], ['Roboto Medium', '#9AA3B2']);
  assert.deepEqual([title.asset.font.family, title.asset.font.size, title.asset.font.color], ['Roboto Medium', 48, '#F3F4F6']);
  assert.deepEqual([date.asset.font.family, date.asset.font.size, date.asset.font.color], ['Roboto', 21, '#9AA3B2']);
  assert.ok(label.offset.y < title.offset.y && title.offset.y < date.offset.y);
  assert.ok(!MIX.textsOf(body).some((t) => t.includes('●')), 'no dot: VideoDB has no font for it');
});

test('titles VideoDB cannot draw, long titles and text it drops', () => {
  const card = (title) => MIX.textsOf(MIX.composition(MIX.planMix(meeting(60, [], { title }), both(60), { locale: 'en-US', timeZone: 'UTC' })));
  assert.equal(card('定例会議')[1], 'Meeting');
  assert.equal(card('')[1], 'Meeting');
  assert.equal(card('Q4 "pricing" at 50% off $10')[1], 'Q4 “pricing” at 50 percent off USD 10');
  const long = card('A very long meeting title that goes on and on about the quarterly planning review with every team in the company and more');
  assert.equal(long[1].split('\n').length, 2, 'at most two lines');
  assert.ok(long[1].endsWith('…'));
  // Hindi is drawn, in VideoDB's default font.
  const hindi = MIX.composition(MIX.planMix(meeting(60, [], { title: 'साप्ताहिक बैठक' }), both(60)));
  assert.equal(hindi.timeline.tracks[3].clips[0].asset.font.family, 'Clear Sans');
});

test('a clip window takes the audio inside it, moved to start at 0, under the same card', () => {
  const plan = MIX.planMix(meeting(600, [mute('me', 100), unmute('me', 160)]), both(600));
  const body = MIX.composition(plan, { from: 90, to: 200 });
  const me = body.timeline.tracks[0].clips;
  assert.deepEqual(me.map((c) => [c.start, c.duration, c.asset.start]), [
    [0, 10, 90],
    [70, 40, 160],
  ]);
  assert.deepEqual(body.timeline.tracks[1].clips.map((c) => [c.start, c.duration, c.asset.start]), [[0, 110, 90]]);
  for (const t of body.timeline.tracks.slice(2)) assert.equal(t.clips[0].duration, 110);
});

test('an export that came back as a video id is placed as a video under the card', () => {
  const plan = MIX.planMix(meeting(60), [track('me', 'rts-mic', 60, { asset_id: 'm-123' })]);
  const clip = MIX.composition(plan).timeline.tracks[0].clips[0];
  assert.deepEqual([clip.asset.type, clip.asset.id, clip.fit], ['video', 'm-123', 'contain']);
});
