'use strict';

// Every case of the live caption strip on the floating controls, as the user sees it.

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../ui/captions');

const T0 = 1_000_000;
const recording = (extra = {}) => ({ status: 'recording', running: true, captions: true, transcript: true, muted: { me: false, them: false }, ...extra });

/** A tiny model of the floating controls: state changes, captions and what the panel shows. */
function controls(initial = { status: 'idle', captions: true, muted: { me: false, them: false } }) {
  const caps = C.create();
  let state = initial;
  let now = T0;
  return {
    caps,
    set(next) {
      const prev = state;
      state = { ...state, ...next };
      C.applyState(caps, prev, state, now);
    },
    say(src, text, final = true) {
      C.addCaption(caps, { src, text, final }, now);
    },
    wait(ms) {
      now += ms;
    },
    panel(extra = {}) {
      return C.panelMode({ pill: null, flash: null, state, captions: caps, now, ...extra });
    },
    words() {
      return C.turns(caps).map((t) => `${t.src}: ${t.parts.map((p) => (p.interim ? `(${p.text})` : p.text)).join(' ')}`);
    },
    speaking(side) {
      return C.speaking(caps, state, side, now);
    },
  };
}

test('starting a recording: Listening… once the transcript is on, then the first words', () => {
  const w = controls();
  w.set({ status: 'starting' });
  assert.equal(w.panel(), null);
  w.set({ status: 'recording', running: true, transcript: false });
  assert.equal(w.panel(), null, 'nothing to promise until the transcript is on');
  w.set({ transcript: true });
  assert.equal(w.panel(), 'listening');
  w.say('them', 'Hi, can you hear me', false);
  assert.equal(w.panel(), 'caps');
  assert.deepEqual(w.words(), ['them: (Hi, can you hear me)']);
  w.say('them', 'Hi, can you hear me?');
  assert.deepEqual(w.words(), ['them: Hi, can you hear me?']);
});

test('Listening… gives up after a few seconds of silence instead of staying forever', () => {
  const w = controls();
  w.set({ status: 'recording', running: true, transcript: true });
  assert.equal(w.panel(), 'listening');
  w.wait(C.LISTEN_MS + 1);
  assert.equal(w.panel(), null);
});

test('the strip fades after fifteen seconds of silence and comes back with the next words', () => {
  const w = controls(recording());
  w.say('me', 'Shall we start?');
  assert.equal(w.panel(), 'caps');
  w.wait(C.HOLD_MS - 1);
  assert.equal(w.panel(), 'caps');
  w.wait(2);
  assert.equal(w.panel(), null);
  w.say('them', 'Yes.');
  assert.equal(w.panel(), 'caps');
});

test('muting one side keeps the other side, and drops the muted side’s unfinished words', () => {
  const w = controls(recording());
  w.say('me', 'Let me share my scr', false);
  w.say('them', 'Sure, go ahead', false);
  w.set({ muted: { me: true, them: false } });
  assert.deepEqual(w.words(), ['them: (Sure, go ahead)']);
  assert.equal(w.speaking('me'), false, 'a muted side never pulses');
  w.say('them', 'Sure, go ahead.');
  assert.equal(w.panel(), 'caps');
});

test('muting both sides hides the strip; unmuting shows Listening… until words arrive', () => {
  const w = controls(recording());
  w.say('them', 'One more thing.');
  w.set({ muted: { me: true, them: false } });
  w.set({ muted: { me: true, them: true } });
  assert.equal(w.panel(), null, 'nothing can be heard');
  w.wait(30_000);
  w.set({ muted: { me: true, them: false } });
  assert.equal(w.panel(), 'listening', 'unmuting says the transcript is back on');
  w.wait(2000);
  w.say('them', 'Can you hear us again?');
  assert.equal(w.panel(), 'caps');
  assert.equal(w.caps.listeningUntil, 0);
});

test('a short mute and unmute keeps the recent lines on screen', () => {
  const w = controls(recording());
  w.say('them', 'The budget is approved.');
  w.set({ muted: { me: true, them: false } });
  w.wait(3000);
  w.set({ muted: { me: false, them: false } });
  assert.equal(w.panel(), 'caps', 'recent words win over Listening…');
});

test('pause hides the strip and drops unfinished words; resume shows Listening…', () => {
  const w = controls(recording());
  w.say('me', 'And the next', false);
  w.set({ status: 'paused', running: false });
  assert.equal(w.panel(), null);
  assert.deepEqual(w.words(), []);
  w.wait(60_000);
  w.set({ status: 'recording', running: true });
  assert.equal(w.panel(), 'listening');
  w.say('me', 'We are back.');
  assert.deepEqual(w.words(), ['me: We are back.']);
});

test('resuming with both sides still muted promises nothing', () => {
  const w = controls(recording({ muted: { me: true, them: true } }));
  w.set({ status: 'paused', running: false });
  w.set({ status: 'recording', running: true });
  assert.equal(w.panel(), null);
});

test('the live transcript switch in the menu hides and shows the strip', () => {
  const w = controls(recording());
  w.say('them', 'What does it cost?');
  w.set({ captions: false });
  assert.equal(w.panel(), null);
  w.wait(2000);
  w.set({ captions: true });
  assert.equal(w.panel(), 'caps', 'recent words show again');
  w.set({ captions: false });
  w.set({ muted: { me: true, them: false } });
  w.set({ muted: { me: false, them: false } });
  assert.equal(w.panel(), null, 'no Listening… either while it is off');
});

test('questions with buttons come first, then short messages, then the strip', () => {
  const w = controls(recording());
  w.say('them', 'Hello?');
  assert.equal(w.panel({ pill: { text: 'Meeting over?' }, flash: { text: 'tip' } }), 'msg');
  assert.equal(w.panel({ flash: { text: 'Coach tip' } }), 'flash');
  assert.equal(w.panel(), 'caps', 'the strip returns when the message goes');
});

test('stopping clears everything; the next meeting starts clean', () => {
  const w = controls(recording());
  w.say('them', 'Thanks, bye.');
  w.set({ status: 'stopping', running: false });
  assert.equal(w.panel(), null);
  w.set({ status: 'idle', transcript: false });
  assert.deepEqual(w.words(), []);
  w.set({ status: 'starting' });
  w.set({ status: 'recording', running: true });
  w.set({ transcript: true });
  assert.equal(w.panel(), 'listening');
  assert.deepEqual(w.words(), []);
});

test('a long meeting keeps only the latest lines', () => {
  const w = controls(recording());
  for (let i = 0; i < 20; i += 1) w.say(i % 2 ? 'them' : 'me', `Line ${i}.`);
  assert.equal(w.caps.lines.length, C.MAX_LINES);
  assert.equal(w.caps.lines[w.caps.lines.length - 1].text, 'Line 19.');
});

test('empty or broken captions are ignored', () => {
  const w = controls(recording());
  w.say('me', '   ');
  C.addCaption(w.caps, null, T0);
  C.addCaption(w.caps, { src: 'me' }, T0);
  assert.equal(w.panel(), null);
});

// ------------------------------------------------------- short messages

/** The panel's short messages over time, as the user sees them. */
function messages() {
  const q = C.createMessages();
  let now = T0;
  C.tickMessages(q, now);
  return {
    q,
    push(kind, text, ms, opts) {
      C.pushMessage(q, { kind, text, ms }, now, opts);
    },
    wait(ms, opts) {
      // The widget ticks four times a second.
      for (let t = 0; t < ms; t += 250) {
        now += Math.min(250, ms - t);
        C.tickMessages(q, now, opts);
      }
    },
    shown(opts) {
      const m = C.tickMessages(q, now, opts);
      return m ? m.text : null;
    },
  };
}

test('two live-agent alerts a second apart are both seen, one after the other', () => {
  const m = messages();
  m.push('alert', 'Competitor mentioned: Gong', 7000);
  m.wait(1000);
  m.push('alert', 'Pricing question', 7000);
  assert.equal(m.shown(), 'Competitor mentioned: Gong', 'the first keeps its time');
  m.wait(7000);
  assert.equal(m.shown(), 'Pricing question', 'an alert is something to look at: 8 s each');
  m.wait(8000);
  assert.equal(m.shown(), null);
});

test('a more important message goes first; the rest wait their turn (alert, coach, hint, tip)', () => {
  const m = messages();
  m.push('tip', 'Press the shortcut to record', 6000);
  m.push('hint', 'Opened Ask in Terminal', 7000);
  assert.equal(m.shown(), 'Opened Ask in Terminal', 'a hint pushes a shortcut tip away');
  m.push('nudge', 'You have talked most of the time', 9000);
  assert.equal(m.shown(), 'You have talked most of the time');
  m.push('alert', 'Budget mentioned', 7000);
  assert.equal(m.shown(), 'Budget mentioned');
  m.wait(8000);
  assert.equal(m.shown(), 'You have talked most of the time', 'then the coach tip, with its full time');
  m.wait(9000);
  assert.equal(m.shown(), 'Opened Ask in Terminal');
  m.wait(4000);
  assert.equal(m.shown(), null, 'the shortcut tip was dropped, not saved for later');
});

test('a message holds while the pointer is over it', () => {
  const m = messages();
  m.push('nudge', 'Ask about their timeline', 4000);
  m.wait(3000);
  m.wait(30_000, { held: true });
  assert.equal(m.shown({ held: true }), 'Ask about their timeline');
  m.push('alert', 'Competitor mentioned', 7000, { held: true });
  assert.equal(m.shown({ held: true }), 'Ask about their timeline', 'nothing yanks it away while it is being read');
  m.wait(6000);
  assert.equal(m.shown(), 'Competitor mentioned');
});

test('a message that arrives behind a question shows when the question closes, unless it went stale', () => {
  const m = messages();
  m.push('alert', 'Budget mentioned', 7000);
  m.wait(10_000, { covered: true });
  assert.equal(m.shown(), 'Budget mentioned', 'it waited behind the reminder');
  m.wait(8000);
  m.push('nudge', 'They asked a question', 9000);
  m.wait(C.STALE_MS.nudge + 1000, { covered: true });
  assert.equal(m.shown(), null, 'a coach tip from a minute ago no longer fits the moment');
});

test('the x on a message shows the next one; the same message twice shows once', () => {
  const m = messages();
  m.push('hint', 'Both sides are muted', 8000);
  m.push('hint', 'Both sides are muted', 8000);
  m.push('hint', 'Live transcript is back', 8000);
  C.dismissMessage(m.q);
  assert.equal(m.shown(), 'Live transcript is back');
  C.dismissMessage(m.q);
  assert.equal(m.shown(), null);
  assert.equal(C.pushMessage(m.q, { kind: 'hint', text: '  ' }, T0), false);
});

// ------------------------------------------------------- the recording notice

const { noticeMessage, NOTICE_PROMPT } = require('../lib/consent');

test('the recording notice waits for the message on screen, then shows before coach tips and hints, with Copy, for 10 seconds', () => {
  const m = messages();
  m.push('tip', 'Press the shortcut to record', 6000);
  C.pushMessage(m.q, noticeMessage(), T0);
  assert.equal(m.shown(), 'Press the shortcut to record', 'it waits its turn instead of pushing the tip away');
  m.wait(6000);
  assert.equal(m.shown(), NOTICE_PROMPT, 'right after the start');
  m.push('nudge', 'You have talked most of the time', 9000);
  m.push('hint', 'Nothing transcribed so far', 15000);
  assert.equal(m.shown(), NOTICE_PROMPT, 'a coach tip and a hint wait behind it');
  assert.deepEqual(
    m.q.current.actions.map((a) => a.label),
    ['Copy']
  );
  assert.equal(m.q.current.closable, true, 'it has an x like the other cards');
  m.wait(9_000);
  assert.equal(m.shown(), NOTICE_PROMPT, 'still there after 9 seconds');
  m.wait(1000);
  assert.equal(m.shown(), 'You have talked most of the time', 'gone after 10 seconds; the coach tip is next');

  // A coach tip that pushes a shortcut tip away does not jump ahead of the notice waiting behind it.
  const n = messages();
  n.push('tip', 'Press the shortcut to record', 6000);
  C.pushMessage(n.q, noticeMessage(), T0);
  n.push('nudge', 'Ask about their timeline', 9000);
  assert.equal(n.shown(), NOTICE_PROMPT);
  n.wait(10_000);
  assert.equal(n.shown(), 'Ask about their timeline');
});

test('the recording notice: Copy says "Copied" for a moment, even under the pointer; the x closes it; an alert goes first and it comes back', () => {
  const m = messages();
  C.pushMessage(m.q, noticeMessage(), T0);
  assert.equal(m.shown(), NOTICE_PROMPT);
  m.wait(2000, { held: true });
  const done = C.doneMessage(m.q, 'Copied');
  assert.equal(done.text, 'Copied');
  assert.deepEqual(done.actions, [], 'no second Copy');
  assert.equal(m.shown({ held: true }), 'Copied');
  m.wait(C.COPIED_MS, { held: true });
  assert.equal(m.shown({ held: true }), null, '"Copied" goes after a moment, pointer or not');

  const x = messages();
  C.pushMessage(x.q, noticeMessage(), T0);
  x.push('hint', 'Live transcript is back', 6000);
  assert.equal(C.dismissMessage(x.q).kind, 'notice');
  assert.equal(x.shown(), 'Live transcript is back', 'the x closes it and the next message shows');

  const a = messages();
  C.pushMessage(a.q, noticeMessage(), T0);
  a.wait(5000);
  a.push('alert', 'Competitor mentioned', 7000);
  assert.equal(a.shown(), 'Competitor mentioned', 'a live-agent alert still goes first');
  a.wait(8000);
  assert.equal(a.shown(), NOTICE_PROMPT, 'then the notice comes back with the time it had left');
  a.wait(5_000);
  assert.equal(a.shown(), null);
});

test('the recording notice goes when the recording ends, waiting or showing', () => {
  const m = messages();
  C.pushMessage(m.q, noticeMessage(), T0);
  m.push('alert', 'Budget mentioned', 7000);
  assert.equal(C.dropMessages(m.q, 'notice'), true);
  assert.equal(m.shown(), 'Budget mentioned', 'other messages stay');
  m.wait(8000);
  assert.equal(m.shown(), null, 'the waiting notice went too');
  assert.equal(C.dropMessages(m.q, 'notice'), false);
});

test('a message in a slot says the state of one thing: a newer one takes its place, showing or waiting, and clearing the slot removes it', () => {
  const q = C.createMessages();
  const now = 1_000_000;
  // Quick clicks on the mic and speaker before a call: three notes, one after another.
  C.pushMessage(q, { kind: 'hint', tag: 'Next recording', text: 'Your voice will not be recorded.', slot: 'next-recording' }, now);
  C.pushMessage(q, { kind: 'hint', tag: 'Next recording', text: 'Turn on the microphone or the computer audio to record.', slot: 'next-recording' }, now + 100);
  C.pushMessage(q, { kind: 'hint', tag: 'Next recording', text: 'Sound from the meeting will not be recorded.', slot: 'next-recording' }, now + 200);
  assert.equal(q.current.text, 'Sound from the meeting will not be recorded.', 'the newest, at once');
  assert.equal(q.waiting.length, 0, 'nothing stale waits behind it');
  // Behind another message, it waits once, as the newest.
  const r = C.createMessages();
  C.pushMessage(r, { kind: 'hint', text: 'Something else.' }, now);
  C.pushMessage(r, { kind: 'hint', text: 'Old note.', slot: 'next-recording' }, now);
  C.pushMessage(r, { kind: 'hint', text: 'New note.', slot: 'next-recording' }, now);
  assert.deepEqual(r.waiting.map((m) => m.text), ['New note.']);
  // Both back on: the note goes.
  assert.equal(C.clearSlot(q, 'next-recording'), true);
  assert.equal(C.tickMessages(q, now + 300), null);
  assert.equal(C.clearSlot(r, 'next-recording'), true);
  assert.deepEqual(r.waiting, []);
  assert.equal(r.current.text, 'Something else.', 'other messages stay');
});

test('how long a message stays: a confirmation 4 s, a tip 6 s, a coach tip 9 s, the recording notice 10 s, something to fix 8 s (10 s when asked), and at least 8 s with buttons', () => {
  const life = (f) => {
    const q = C.createMessages();
    C.pushMessage(q, f, T0);
    return [q.current.ms, q.current.warn];
  };
  assert.deepEqual(life({ kind: 'hint', text: 'Copied' }), [4000, false]);
  assert.deepEqual(life({ kind: 'hint', text: 'Copied', ms: 6000 }), [4000, false]);
  assert.deepEqual(life({ kind: 'tip', text: 'Press the shortcut', ms: 6000 }), [6000, false]);
  assert.deepEqual(life({ kind: 'nudge', text: 'Ask a question', ms: 9000 }), [9000, false]);
  assert.deepEqual(life(noticeMessage()), [10000, false]);
  assert.deepEqual(life({ kind: 'hint', text: 'Recording did not start.', ms: 12000 }), [10000, true]);
  assert.deepEqual(life({ kind: 'hint', text: 'Both sides are muted', ms: 8000 }), [8000, true]);
  assert.deepEqual(life({ kind: 'hint', text: 'Check this', warn: true }), [8000, true]);
  assert.deepEqual(life({ kind: 'alert', text: 'Budget mentioned', ms: 7000 }), [8000, true]);
  assert.deepEqual(life({ kind: 'hint', text: 'Sign-in was cancelled.', ms: 5000, actions: [{ id: 'signin', label: 'Sign in' }] }), [8000, false]);
});

test('with speaker labels, each line from the other side is its own turn, and words still being said settle in place under a name', () => {
  const c = C.create();
  C.addCaption(c, { src: 'them', text: 'So the budget is almost ready.', final: true, labelled: true, who: '1A' }, 1);
  C.addCaption(c, { src: 'them', text: 'Friday works.', final: true, labelled: true, who: '1B' }, 2);
  C.addCaption(c, { src: 'them', text: 'and I can', final: false, labelled: true }, 3);
  const during = C.turns(c);
  assert.deepEqual(during.map((t) => [t.who || null, t.parts.length]), [['1A', 1], ['1B', 1], [null, 1]]);
  C.addCaption(c, { src: 'them', text: 'and I can send it.', final: true, labelled: true, who: '1B' }, 4);
  const after = C.turns(c);
  assert.deepEqual(after.map((t) => [t.who, t.parts.length]), [['1A', 1], ['1B', 1], ['1B', 1]], 'not joined to the line before');
  assert.equal(after[2].uid, during[2].uid, 'the settled line is the same utterance as the words still being said');
  // Without labels, the other side is one turn, as before.
  const d = C.create();
  C.addCaption(d, { src: 'them', text: 'One.', final: true }, 1);
  C.addCaption(d, { src: 'them', text: 'Two.', final: true, who: '1A' }, 2);
  assert.deepEqual(C.turns(d).map((t) => [t.src, t.who || null, t.parts.length]), [['them', null, 2]]);
});

test('a short message floats above the transcript while it shows; a question, or the transcript off, takes the card as before', () => {
  const c = C.create();
  const state = { status: 'recording', captions: true, muted: { me: false, them: false } };
  C.addCaption(c, { src: 'me', text: 'Hello there.', final: true }, 1000);
  const flash = { kind: 'nudge', text: 'Ask a question.' };
  assert.equal(C.panelMode({ pill: null, flash, state, captions: c, now: 2000 }), 'flash');
  assert.equal(C.stackedStrip({ pill: null, flash, state, captions: c, now: 2000 }), 'caps');
  assert.equal(C.stackedStrip({ pill: { kind: 'end' }, flash, state, captions: c, now: 2000 }), null, 'a question takes the card');
  assert.equal(C.stackedStrip({ pill: null, flash, state: { ...state, captions: false }, captions: c, now: 2000 }), null, 'transcript off: the message alone');
  assert.equal(C.stackedStrip({ pill: null, flash, state, captions: c, now: 1000 + 16000 }), null, 'the strip faded after 15 quiet seconds');
  assert.equal(C.stackedStrip({ pill: null, flash: null, state, captions: c, now: 2000 }), null);
  assert.equal(C.stripMode({ state, captions: c, now: 2000 }), 'caps');
});

test('Recent calls pane: a card splits off only when and how long, so a title with " · " stays whole', () => {
  const { recentCallsMenuItems } = require('../lib/menus');
  const now = new Date(2026, 10, 24, 15, 0).getTime(); // a Tuesday afternoon
  const at = (daysAgo, h, m) => new Date(2026, 10, 24 - daysAgo, h, m).toISOString();
  const calls = [
    { id: 'm1', title: 'Weekly sync · Team A', started_at: at(0, 11, 2), ended_at: at(0, 11, 34) },
    { id: 'm2', title: 'Design review', started_at: at(1, 9, 0), ended_at: at(1, 9, 47) },
    { id: 'm3', title: 'Plan · Mon', started_at: at(3, 9, 0), ended_at: at(3, 9, 20) },
    { id: 'm4', title: 'Intro · Q4', started_at: at(10, 9, 0), ended_at: at(10, 9, 5) },
    { id: 'm5', title: 'Retro · 5 min', processing: true },
  ];
  const cards = recentCallsMenuItems({ recentCalls: calls, now })
    .filter((i) => i.action === 'review-meeting')
    .map((i) => C.recentCard(i.label));
  assert.deepEqual(cards, [
    { title: 'Weekly sync · Team A', meta: 'Today 11:02 · 32 min' },
    { title: 'Design review', meta: 'Yesterday · 47 min' },
    { title: 'Plan · Mon', meta: 'Sat · 20 min' },
    { title: 'Intro · Q4', meta: '14 Nov · 5 min' },
    { title: 'Retro · 5 min', meta: 'Processing' },
  ]);
  assert.deepEqual(C.recentCard('Standup'), { title: 'Standup', meta: '' });
});

test('Recent calls pane: its other rows read in sentence case; the native menus keep Title Case', () => {
  const { recentCallsMenuItems } = require('../lib/menus');
  const rows = recentCallsMenuItems({ recentCalls: [] }).filter((i) => i.type !== 'separator');
  assert.deepEqual(rows.map((i) => i.label), ['No Calls Yet', 'All Calls…']);
  assert.deepEqual(rows.map((i) => C.recentRow(i.label)), ['No calls yet', 'All calls…']);
  assert.equal(C.recentRow('Weekly sync'), 'Weekly sync');
});
