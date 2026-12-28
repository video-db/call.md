'use strict';

// Every case of the live transcript on the floating controls, as the user sees it.

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../ui/captions');

const T0 = 1_000_000;
const recording = (extra = {}) => ({ status: 'recording', running: true, captions: true, transcript: true, muted: { me: false, them: false }, ...extra });

/** A tiny model of the floating controls: state changes, captions and what the transcript shows. */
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
    /** The transcript's panel: null when it is not on screen, else 'listening' while that line shows at its foot, else 'caps'. */
    panel() {
      if (!C.txShown(state, caps)) return null;
      return C.txNote(caps, state, now) || 'caps';
    },
    words() {
      return C.groups(caps, { names: Boolean(state.names), people: state.people || [] }).flatMap((g) => g.lines.map((l) => `${g.src}: ${l.interim ? `(${l.text})` : l.text}`));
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

test('nothing heard yet: Listening… stays at the foot of the transcript until the first words', () => {
  const w = controls();
  w.set({ status: 'recording', running: true, transcript: true });
  assert.equal(w.panel(), 'listening');
  w.wait(C.LISTEN_MS + 60_000);
  assert.equal(w.panel(), 'listening');
  w.say('them', 'Hello?');
  assert.equal(w.panel(), 'caps');
});

test('the transcript stays through a quiet stretch, with the lines so far', () => {
  const w = controls(recording());
  w.say('them', 'Morning.');
  w.say('me', 'Shall we start?');
  assert.equal(w.panel(), 'caps');
  w.wait(10 * 60_000);
  assert.equal(w.panel(), 'caps');
  assert.deepEqual(w.words(), ['them: Morning.', 'me: Shall we start?']);
});

test('muting one side keeps the other side, and drops the muted side’s unfinished words', () => {
  const w = controls(recording());
  w.say('me', 'Let me share my scr', false);
  w.say('them', 'Sure, go ahead', false);
  w.set({ muted: { me: true, them: false } });
  assert.deepEqual(w.words(), ['them: (Sure, go ahead)']);
  assert.equal(w.speaking('me'), false, 'a muted side never pulses');
  w.say('them', 'Sure, go ahead.');
  assert.equal(w.panel(), 'muted', 'their lines come; your side says You\'re muted');
});

test('muting both sides keeps the lines so far; unmuting shows Listening… until words arrive', () => {
  const w = controls(recording());
  w.say('them', 'One more thing.');
  w.set({ muted: { me: true, them: false } });
  w.set({ muted: { me: true, them: true } });
  assert.equal(w.panel(), 'muted', 'nothing can be heard: no Listening…, only that you are muted');
  w.wait(30_000);
  w.set({ muted: { me: true, them: false } });
  assert.equal(w.panel(), 'muted', 'their side back on: you are still muted');
  w.set({ muted: { me: false, them: false } });
  assert.equal(w.panel(), 'listening', 'unmuting says the transcript is back on');
  w.wait(2000);
  w.say('them', 'Can you hear us again?');
  assert.equal(w.panel(), 'caps');
  assert.equal(w.caps.listeningUntil, 0);
});

test('your microphone muted while recording: a dim "You\'re muted" in place of your new lines, until you unmute', () => {
  const w = controls(recording());
  w.say('me', 'Here is the plan.');
  w.say('them', 'Go on.');
  assert.equal(w.panel(), 'caps');
  w.set({ muted: { me: true, them: false } });
  assert.equal(w.panel(), 'muted');
  w.say('them', 'Are you still there?');
  assert.equal(w.panel(), 'muted', 'their lines still come; the line stays at the foot');
  assert.deepEqual(w.words(), ['me: Here is the plan.', 'them: Go on.', 'them: Are you still there?'], 'the lines so far stay');
  w.set({ muted: { me: false, them: true } });
  assert.notEqual(w.panel(), 'muted', 'only your own microphone says it: their side muted does not');
  w.set({ muted: { me: true, them: false }, status: 'paused', running: false });
  assert.equal(w.panel(), 'caps', 'paused: nothing about muting');
  w.set({ status: 'recording', running: true });
  assert.equal(w.panel(), 'muted');
  w.set({ captions: false });
  assert.equal(w.panel(), null, 'live transcript off: no panel');
  w.set({ captions: true });
  w.set({ muted: { me: false, them: false } });
  assert.equal(w.panel(), 'caps', 'unmuted after recent words: the lines, no note');
});

test('a short mute and unmute keeps the recent lines on screen', () => {
  const w = controls(recording());
  w.say('them', 'The budget is approved.');
  w.set({ muted: { me: true, them: false } });
  w.wait(3000);
  w.set({ muted: { me: false, them: false } });
  assert.equal(w.panel(), 'caps', 'recent words win over Listening…');
});

test('pause keeps the transcript and drops unfinished words; resume shows Listening… for a moment', () => {
  const w = controls(recording());
  w.say('them', 'Give me a minute.');
  w.say('me', 'And the next', false);
  w.set({ status: 'paused', running: false });
  assert.equal(w.panel(), 'caps');
  assert.deepEqual(w.words(), ['them: Give me a minute.']);
  w.wait(60_000);
  w.set({ status: 'recording', running: true });
  assert.equal(w.panel(), 'listening');
  w.wait(C.LISTEN_MS + 1);
  assert.equal(w.panel(), 'caps', 'gives up after a few seconds: the words already said were heard');
  w.say('me', 'We are back.');
  assert.deepEqual(w.words(), ['them: Give me a minute.', 'me: We are back.']);
});

test('resuming with both sides still muted promises nothing', () => {
  const w = controls(recording({ muted: { me: true, them: true } }));
  w.set({ status: 'paused', running: false });
  w.set({ status: 'recording', running: true });
  assert.equal(w.panel(), 'muted', 'the panel, with no Listening…');
});

test('the live transcript switch in the menu hides and shows the transcript', () => {
  const w = controls(recording());
  w.say('them', 'What does it cost?');
  w.set({ captions: false });
  assert.equal(w.panel(), null);
  w.wait(2000);
  w.set({ captions: true });
  assert.equal(w.panel(), 'caps', 'the lines so far show again');
  w.set({ captions: false });
  w.set({ muted: { me: true, them: false } });
  w.set({ muted: { me: false, them: false } });
  assert.equal(w.panel(), null, 'no Listening… either while it is off');
});

test('questions with buttons come first, then short messages, in the panel beyond the transcript', () => {
  const w = controls(recording());
  w.say('them', 'Hello?');
  assert.equal(C.panelMode({ pill: { text: 'Meeting over?' }, flash: { text: 'tip' } }), 'msg');
  assert.equal(C.panelMode({ pill: null, flash: { text: 'Coach tip' } }), 'flash');
  assert.equal(C.panelMode({ pill: null, flash: null }), null);
  assert.equal(w.panel(), 'caps', 'the transcript stays all the while');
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

test('the transcript keeps the last lines to read back, enough for the last few minutes', () => {
  assert.ok(C.MAX_LINES >= 120, 'well past the five lines in view');
  const w = controls(recording());
  const n = C.MAX_LINES + 20;
  for (let i = 0; i < n; i += 1) w.say(i % 2 ? 'them' : 'me', `Line ${i}.`);
  assert.equal(w.caps.lines.length, C.MAX_LINES);
  assert.equal(w.caps.lines[0].text, 'Line 20.');
  assert.equal(w.caps.lines[w.caps.lines.length - 1].text, `Line ${n - 1}.`);
  assert.equal(C.groups(w.caps).length, C.MAX_LINES, 'every line kept is drawn');
});

test('empty or broken captions are ignored', () => {
  const w = controls(recording());
  w.say('me', '   ');
  C.addCaption(w.caps, null, T0);
  C.addCaption(w.caps, { src: 'me' }, T0);
  assert.deepEqual(w.words(), []);
  assert.equal(w.panel(), 'listening');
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
  m.push('tip', 'Record from any app with ⌥⇧C', 10000);
  m.push('hint', 'Opened Ask in Terminal', 7000);
  assert.equal(m.shown(), 'Opened Ask in Terminal', 'a hint pushes a tip away');
  m.push('nudge', 'You have talked most of the time', 9000);
  assert.equal(m.shown(), 'You have talked most of the time');
  m.push('alert', 'Budget mentioned', 7000);
  assert.equal(m.shown(), 'Budget mentioned');
  m.wait(8000);
  assert.equal(m.shown(), 'You have talked most of the time', 'then the coach tip, with its full time');
  m.wait(12000);
  assert.equal(m.shown(), 'Opened Ask in Terminal');
  m.wait(4000);
  assert.equal(m.shown(), null, 'the tip was dropped, not saved for later');
});

test('a message holds while the pointer is over it', () => {
  const m = messages();
  m.push('nudge', 'Ask about their timeline', 4000);
  m.wait(3000);
  m.wait(30_000, { held: true });
  assert.equal(m.shown({ held: true }), 'Ask about their timeline');
  m.push('alert', 'Competitor mentioned', 7000, { held: true });
  assert.equal(m.shown({ held: true }), 'Ask about their timeline', 'nothing yanks it away while it is being read');
  m.wait(9000);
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
  m.push('tip', 'Record from any app with ⌥⇧C', 10000);
  C.pushMessage(m.q, noticeMessage(), T0);
  assert.equal(m.shown(), 'Record from any app with ⌥⇧C', 'it waits its turn instead of pushing the tip away');
  m.wait(10000);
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

  // A coach tip that pushes a tip away does not jump ahead of the notice waiting behind it.
  const n = messages();
  n.push('tip', 'Record from any app with ⌥⇧C', 10000);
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

test('how long a message stays: a confirmation 4 s, a tip 10 s, a coach tip 12 s, the recording notice 10 s, something to fix 8 s (10 s when asked), and at least 8 s with buttons', () => {
  const life = (f) => {
    const q = C.createMessages();
    C.pushMessage(q, f, T0);
    return [q.current.ms, q.current.warn];
  };
  assert.deepEqual(life({ kind: 'hint', text: 'Copied' }), [4000, false]);
  assert.deepEqual(life({ kind: 'hint', text: 'Copied', ms: 6000 }), [4000, false]);
  assert.deepEqual(life({ kind: 'tip', text: 'Press it again to pause or resume.', ms: 6000 }), [10000, false]);
  assert.deepEqual(life({ kind: 'tip', text: 'Keep it beside your call.', actions: [{ id: 'pop-out', label: 'Pop out' }] }), [10000, false]);
  assert.deepEqual(life({ kind: 'nudge', text: 'Ask a question', ms: 9000 }), [12000, false]);
  assert.deepEqual(life(noticeMessage()), [10000, false]);
  assert.deepEqual(life({ kind: 'hint', text: 'Recording did not start.', ms: 12000 }), [10000, true]);
  assert.deepEqual(life({ kind: 'hint', text: 'Both sides are muted', ms: 8000 }), [8000, true]);
  assert.deepEqual(life({ kind: 'hint', text: 'Check this', warn: true }), [8000, true]);
  assert.deepEqual(life({ kind: 'alert', text: 'Budget mentioned', ms: 7000 }), [8000, true]);
  assert.deepEqual(life({ kind: 'hint', text: 'Sign-in was cancelled.', ms: 5000, actions: [{ id: 'signin', label: 'Sign in' }] }), [8000, false]);
});

test('lines in a row from one speaker sit under one name: You, a person by name, or Them', () => {
  const c = C.create();
  const said = (src, text, extra = {}) => C.addCaption(c, { src, text, final: true, ...extra }, 1);
  said('me', 'Morning.');
  said('me', 'Shall we start?');
  said('them', 'Sure.');
  said('them', 'Go ahead.');
  said('me', 'Great.');
  assert.deepEqual(C.groups(c).map((g) => [g.name, g.lines.map((l) => l.text)]), [['You', ['Morning.', 'Shall we start?']], ['Them', ['Sure.', 'Go ahead.']], ['You', ['Great.']]]);
  assert.deepEqual(C.groups(c).map((g) => g.src), ['me', 'them', 'me']);
});

test('with speaker names, the other side is grouped by person, and words still being said settle in place under a name', () => {
  const c = C.create();
  const people = [{ key: '1A', label: 'Ana' }, { key: '1B', label: 'Speaker B' }];
  C.addCaption(c, { src: 'them', text: 'So the budget is almost ready.', final: true, labelled: true, who: '1A' }, 1);
  C.addCaption(c, { src: 'them', text: 'Friday works.', final: true, labelled: true, who: '1B' }, 2);
  C.addCaption(c, { src: 'them', text: 'and I can', final: false, labelled: true }, 3);
  const during = C.groups(c, { names: true, people });
  assert.deepEqual(during.map((g) => [g.name, g.lines.length, Boolean(g.wait)]), [['Ana', 1, false], ['Speaker B', 1, false], ['···', 1, true]]);
  C.addCaption(c, { src: 'them', text: 'and I can send it.', final: true, labelled: true, who: '1B' }, 4);
  const after = C.groups(c, { names: true, people });
  assert.deepEqual(after.map((g) => [g.name, g.lines.map((l) => l.text)]), [['Ana', ['So the budget is almost ready.']], ['Speaker B', ['Friday works.', 'and I can send it.']]]);
  assert.equal(after[1].lines[1].uid, during[2].lines[0].uid, 'the settled line is the same utterance as the words still being said');
  assert.equal(C.groups(c, { names: true, people: [] })[0].name, 'Speaker', 'a person not listed yet');
  // Speaker names off: the other side is Them, one group.
  assert.deepEqual(C.groups(c, { names: false, people }).map((g) => [g.name, g.lines.length]), [['Them', 3]]);
});

test('the transcript shows while a recording runs or is paused, with the transcript switch on; questions and messages open beyond it', () => {
  const c = C.create();
  const state = { status: 'recording', captions: true, transcript: true, muted: { me: false, them: false } };
  assert.equal(C.txShown(state, c), true);
  assert.equal(C.txShown({ ...state, status: 'paused' }, c), true);
  assert.equal(C.txShown({ ...state, captions: false }, c), false, 'turned off in the menu');
  assert.equal(C.txShown({ ...state, status: 'stopping' }, c), false);
  assert.equal(C.txShown({ ...state, status: 'idle' }, c), false);
  assert.equal(C.txShown({ ...state, transcript: false }, c), false, 'nothing to show before the transcript is on');
  C.addCaption(c, { src: 'me', text: 'Hello there.', final: true }, 1000);
  assert.equal(C.txShown({ ...state, transcript: false }, c), true, 'the lines so far, while the transcript reconnects');
  assert.equal(C.panelMode({ pill: null, flash: { kind: 'nudge', text: 'Ask a question.' } }), 'flash');
});

test('the transcript is about five lines high until resized, at least one line, at most 45% of the screen', () => {
  const one = C.TX.HEAD_PX + C.TX.PAD_PX + C.TX.LINE_PX;
  assert.equal(C.txHeight(null, 1000), one + 4 * C.TX.LINE_PX);
  assert.equal(C.txHeight(undefined, 1000), C.txHeight(0, 1000));
  assert.equal(C.txHeight(10, 1000), one);
  assert.equal(C.txHeight(300, 1000), 300);
  assert.equal(C.txHeight(900, 1000), 450);
  assert.equal(C.txHeight(900, 100), one, 'a tiny screen still has one line');
  assert.equal(C.txHeight('abc', 1000), C.txHeight(null, 1000));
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
  assert.deepEqual(rows.map((i) => i.label), ['No Calls Yet', 'All Calls']);
  assert.deepEqual(rows.map((i) => C.recentRow(i.label)), ['No calls yet', 'All calls']);
  assert.equal(C.recentRow('Weekly sync'), 'Weekly sync');
  assert.equal(C.recentRow("Copy Last Call Link"), "Copy last call link");
});

test('the Saved card after Stop comes before hints left over from the recording, keeps Open, and a newer one replaces an older one', () => {
  const m = messages();
  m.push('hint', 'Recording the zoom.us window.', 4000);
  m.push('hint', 'No live transcript for you.', 8000);
  const saved = (text) => C.pushMessage(m.q, { kind: 'saved', slot: 'saved', tag: 'Saved', text, actions: [{ id: 'open-review', label: 'Open', primary: true }], meeting: 'm1' }, T0);
  saved('Standup, 7 s · nothing heard');
  saved('Weekly sync, 42 min · both sides heard');
  const card = C.tickMessages(m.q, T0);
  assert.deepEqual([card.kind, card.tag, card.text, card.actions, card.meeting], ['saved', 'Saved', 'Weekly sync, 42 min · both sides heard', [{ id: 'open-review', label: 'Open', primary: true }], 'm1']);
  assert.deepEqual(m.q.waiting.map((x) => x.text), ['Recording the zoom.us window.', 'No live transcript for you.'], 'the hints wait; the older Saved card is gone');
  m.wait(7900);
  assert.equal(m.shown(), 'Weekly sync, 42 min · both sides heard', 'stays 8 s, for its button');
  m.wait(200);
  assert.equal(m.shown(), 'Recording the zoom.us window.');
});

test('each utterance keeps its number and the time of its first words in the recording, from main.js or counted here', () => {
  const c = C.create();
  const first = C.addCaption(c, { src: 'me', text: 'Let me', final: false }, T0, 191_600);
  const done = C.addCaption(c, { src: 'me', text: 'Let me share my screen.', final: true }, T0 + 2000, 193_900);
  assert.equal(done.uid, first.uid, 'the words still being said and the line they become are one utterance');
  assert.equal(done.at, 191_600, 'its time is when its first words came');
  // Numbered by main.js: every window means the same line by the same number.
  const w = C.create();
  const given = C.addCaption(w, { src: 'them', text: 'Sure.', final: true, uid: 41, at: 200_000 }, T0, 999_999);
  assert.deepEqual([given.uid, given.at], [41, 200_000]);
  assert.equal(C.addCaption(w, { src: 'me', text: 'Thanks.', final: true }, T0, 201_000).uid, 42, 'and its own numbers carry on after them');
});

test('clicking a line pins its moment: the line shows a pin, the toast says its time, and a second click pins nothing new', () => {
  const c = C.create();
  C.addCaption(c, { src: 'them', text: 'Our budget is fifty thousand.', final: true, labelled: true, who: '1A', uid: 7, at: 192_400 }, T0);
  C.addCaption(c, { src: 'me', text: 'Noted', final: false, uid: 8, at: 195_000 }, T0);
  const p = C.pin(c, 7);
  assert.deepEqual(p, { uid: 7, src: 'them', who: '1A', text: 'Our budget is fifty thousand.', at: 192_400, again: false });
  assert.equal(C.pinnedText(p.at), 'Pinned 3:12');
  assert.equal(C.pin(c, 7).again, true);
  assert.deepEqual(c.pinned, [7]);
  assert.deepEqual(C.groups(c, { names: false }).map((g) => g.lines.map((l) => Boolean(l.pinned))), [[true], [false]]);
  assert.equal(C.pin(c, 8).text, 'Noted', 'words still being said can be pinned too');
  assert.equal(C.pin(c, 99), null, 'a line no longer kept');
  assert.equal(C.pinnedText(0), 'Pinned 0:00');
  assert.equal(C.pinnedText(3_725_000), 'Pinned 1:02:05');
  // A new recording starts without pins.
  C.applyState(c, { status: 'recording' }, { status: 'idle' }, T0);
  assert.deepEqual(c.pinned, []);
});

test('a pinned line unpinned: its pin goes; a line not pinned is left alone', () => {
  const c = C.create();
  C.addCaption(c, { src: 'me', text: 'One.', final: true, uid: 1, at: 1000 }, T0);
  C.addCaption(c, { src: 'me', text: 'Two.', final: true, uid: 2, at: 2000 }, T0);
  C.pin(c, 1);
  C.pin(c, 2);
  c.dirty = false;
  assert.equal(C.unpin(c, 1), true);
  assert.deepEqual(c.pinned, [2]);
  assert.equal(c.dirty, true);
  assert.equal(C.unpin(c, 1), false, 'not pinned any more');
  assert.equal(C.unpin(c, 9), false);
});

test('the whole call: a model made for it keeps CALL_LINES lines, the panel above the bar its last MAX_LINES', () => {
  const whole = C.create({ maxLines: C.CALL_LINES });
  for (let i = 1; i <= C.MAX_LINES + 50; i += 1) C.addCaption(whole, { src: 'me', text: `Line ${i}.`, final: true, uid: i }, T0);
  assert.equal(whole.lines.length, C.MAX_LINES + 50);
  assert.ok(C.CALL_LINES >= 4000);
  const bar = C.create();
  C.restore(bar, C.snapshot(whole));
  assert.equal(bar.lines.length, C.MAX_LINES, 'a window keeping fewer takes the newest');
  assert.equal(bar.lines[0].text, 'Line 51.');
  const side = C.create({ maxLines: C.CALL_LINES });
  C.restore(side, C.snapshot(whole));
  assert.equal(side.lines.length, C.MAX_LINES + 50);
  const small = C.create({ maxLines: 3 });
  for (let i = 1; i <= 5; i += 1) C.addCaption(small, { src: 'me', text: `L${i}`, final: true, uid: i }, T0);
  assert.deepEqual(small.lines.map((l) => l.text), ['L3', 'L4', 'L5']);
  assert.equal(C.create({ maxLines: -1 }).max, C.MAX_LINES);
});

test('a window that opens during a recording, or reloads, takes in the transcript so far with its pins', () => {
  const c = C.create();
  for (let i = 1; i <= 3; i += 1) C.addCaption(c, { src: i % 2 ? 'me' : 'them', text: `Line ${i}.`, final: true, uid: i, at: i * 1000 }, T0);
  C.addCaption(c, { src: 'them', text: 'and so', final: false, uid: 4, at: 4000 }, T0);
  C.pin(c, 2);
  const w = C.create();
  assert.equal(C.restore(w, JSON.parse(JSON.stringify(C.snapshot(c)))), true);
  assert.deepEqual(C.groups(w), C.groups(c));
  assert.equal(w.heard, true);
  C.addCaption(w, { src: 'them', text: 'and so on.', final: true, uid: 4 }, T0);
  assert.equal(w.lines[3].at, 4000, 'the line being said finishes with its first words time');
  // Anything malformed is left out.
  const x = C.create();
  C.restore(x, { lines: [{ src: 'me', text: 'ok', uid: 1 }, { src: 'bot', text: 'no', uid: 2 }, { src: 'me', text: '', uid: 3 }, null], interim: { me: 'x' }, pinned: [1, 'a'] });
  assert.deepEqual([x.lines.map((l) => l.text), x.interim.me, x.pinned], [['ok'], null, [1]]);
  assert.equal(C.restore(x, null), false);
});

test('you spoke and nothing came from them yet: "Waiting to hear them…" at the foot, gone when their words arrive', () => {
  const w = controls();
  w.set(recording());
  assert.equal(w.panel(), 'listening');
  w.say('me', 'Hello, can you hear', false);
  assert.equal(w.panel(), 'caps', 'not while you are still mid-sentence');
  w.say('me', 'Hello, can you hear me?');
  assert.equal(w.panel(), 'waiting');
  w.wait(60_000);
  assert.equal(w.panel(), 'waiting', 'it stays until they are heard');
  w.set({ muted: { me: false, them: true } });
  assert.equal(w.panel(), 'caps', 'their side muted: nothing to wait for');
  w.set({ muted: { me: false, them: false } });
  w.wait(C.LISTEN_MS + 1);
  assert.equal(w.panel(), 'waiting');
  w.say('them', 'Yes', false);
  assert.equal(w.panel(), 'caps', 'their first words, even unfinished, end it');
  w.say('them', 'Yes, loud and clear.');
  w.say('me', 'Great.');
  assert.equal(w.panel(), 'caps', 'once they were heard it never comes back in this recording');
  // The next recording waits again; their words first means no waiting at all.
  w.set({ status: 'stopping', running: false });
  w.set({ status: 'idle' });
  w.set({ status: 'starting' });
  w.set(recording());
  w.say('them', 'Shall we start?');
  w.say('me', 'Yes.');
  assert.equal(w.panel(), 'caps');
  // A window that opens later knows who was heard from the lines it takes in.
  const x = C.create();
  C.restore(x, { lines: [{ src: 'me', text: 'Hello?', uid: 1 }] });
  assert.equal(C.txNote(x, recording(), T0), 'waiting');
});

test('"Pinned 3:12" answers the click at once: it goes before any message showing, which then comes back', () => {
  const m = messages();
  m.push('hint', "Couldn't record that window. Audio only.", 8000);
  m.wait(1000);
  C.pushMessage(m.q, { kind: 'pin', slot: 'pin', text: 'Pinned 3:12' }, T0 + 1000);
  assert.equal(m.shown(), 'Pinned 3:12');
  assert.equal(m.q.current.ms, C.SHOW_MS.confirm);
  C.pushMessage(m.q, { kind: 'pin', slot: 'pin', text: 'Pinned 3:40' }, T0 + 1500);
  assert.equal(m.shown(), 'Pinned 3:40', 'a second pin takes its place');
  m.wait(4000);
  assert.equal(m.shown(), "Couldn't record that window. Audio only.", 'the message it covered comes back');
});

test('"Claude is following this call" is a one-line notice for 6 s, Show and all; held, as under the open ⋮ list, it waits in full', () => {
  const m = messages();
  C.pushMessage(m.q, { kind: 'following', text: 'Claude is following this call', actions: [{ id: 'during-show', label: 'Show', primary: true }] }, T0);
  assert.equal(m.q.current.ms, C.SHOW_MS.following);
  assert.equal(C.SHOW_MS.following, 6000);
  m.wait(20_000, { held: true });
  assert.equal(m.shown({ held: true }), 'Claude is following this call', 'its time stops while held');
  m.wait(5750);
  assert.equal(m.shown(), 'Claude is following this call', 'then it has its whole 6 s');
  m.wait(250);
  assert.equal(m.shown(), null);
  // The recording notice showing gives way to it, and comes back after.
  m.push('notice', "Let people know you're recording", 10000);
  C.pushMessage(m.q, { kind: 'following', text: 'Claude is following this call' }, T0 + 26_000);
  assert.equal(m.shown(), 'Claude is following this call');
  m.wait(6000);
  assert.equal(m.shown(), "Let people know you're recording");
});

// ------------------------------------------------------------ the coach in the transcript

const tipWords = (c) => C.groups(c).map((g) => (g.tip ? `Coach: ${g.tip.text}${g.tip.ref ? ` [${g.tip.ref}]` : ''}` : `${g.name}: ${g.lines.map((l) => l.text).join(' / ')}`));

test('a coach tip sits in the transcript after the line it followed, and the lines after it start a new group', () => {
  const c = C.create();
  C.addCaption(c, { src: 'me', text: 'Let me walk you through it.', final: true }, T0);
  C.addCaption(c, { src: 'me', text: 'It records every call.', final: true }, T0);
  const tip = C.addTip(c, { id: 1, kind: 'monologue', text: "You've been speaking for 50 seconds straight. Check in with them.", at: 50_000 });
  assert.equal(tip.after, 2, 'after the newest line');
  C.addCaption(c, { src: 'me', text: 'And then the summary.', final: true }, T0);
  C.addCaption(c, { src: 'them', text: 'Sounds good.', final: false }, T0);
  assert.deepEqual(tipWords(c), ['You: Let me walk you through it. / It records every call.', "Coach: You've been speaking for 50 seconds straight. Check in with them.", 'You: And then the summary.', 'Them: Sounds good.']);
  assert.equal(C.addTip(c, { id: 1, kind: 'monologue', text: 'Again' }), null, 'one row per tip');
  assert.equal(C.addTip(c, { id: 2, text: '  ' }), null);
  assert.equal(C.addTip(c, { id: 'x', text: 'No number' }), null);
});

test('"They asked: …" points back to their line, found by the question\'s words, also when the coach cut it short', () => {
  const c = C.create();
  C.addCaption(c, { src: 'them', text: 'That sounds useful. What does it cost for 20 seats?', final: true }, T0);
  C.addCaption(c, { src: 'me', text: 'Good question.', final: true }, T0);
  const tip = C.addTip(c, { id: 1, kind: 'unanswered', text: 'They asked: "What does it cost for 20 seats?" Circle back to it.', question: 'What does it cost for 20 seats?' });
  assert.equal(tip.ref, 1);
  C.addCaption(c, { src: 'them', text: 'Could you also walk us through the rollout and how long each of the steps would take for a team of our size?', final: true }, T0);
  assert.equal(C.questionLine(c, 'Could you also walk us through the rollout and how long each of the…'), 3);
  assert.equal(C.questionLine(c, 'Never said'), null);
  assert.equal(C.questionLine(c, 'Good question.'), null, 'only their lines');
  assert.deepEqual(tipWords(c).slice(0, 3), ['Them: That sounds useful. What does it cost for 20 seats?', 'You: Good question.', 'Coach: They asked: "What does it cost for 20 seats?" Circle back to it. [1]']);
});

test('a tip whose line is no longer kept moves to the top, and its question link goes with the line', () => {
  const c = C.create();
  C.addCaption(c, { src: 'them', text: 'How much is it?', final: true }, T0);
  C.addTip(c, { id: 1, kind: 'unanswered', text: 'They asked: "How much is it?" Circle back to it.', question: 'How much is it?' });
  for (let i = 0; i < C.MAX_LINES; i += 1) C.addCaption(c, { src: 'me', text: `Line ${i}`, final: true }, T0);
  const first = C.groups(c)[0];
  assert.equal(first.tip.id, 1);
  assert.equal(first.tip.ref, null, 'the question is gone, so there is nothing to go to');
});

test('coach tips come with the transcript to a window that opens or reloads, and go with a new recording', () => {
  const c = C.create();
  C.addCaption(c, { src: 'me', text: 'Hello.', final: true }, T0);
  C.addTip(c, { id: 1, kind: 'pace', text: "You're speaking quickly. Slowing down helps it land.", at: 61_000 });
  const w = C.create();
  C.restore(w, JSON.parse(JSON.stringify(C.snapshot(c))));
  assert.deepEqual(w.tips, c.tips);
  assert.deepEqual(C.groups(w), C.groups(c));
  C.restore(w, { lines: [], tips: [{ id: 'bad' }, { id: 2, text: 'Fine', at: 'soon' }] });
  assert.deepEqual(w.tips.map((t) => [t.id, t.at]), [[2, 0]]);
  C.applyState(c, { status: 'recording' }, { status: 'idle' }, T0);
  assert.deepEqual(c.tips, []);
});

test('a coach tip\'s card carries its number, and only a coach tip\'s does', () => {
  const q = C.createMessages();
  C.pushMessage(q, { kind: 'nudge', tag: 'Coach', text: 'Check in with them.', ms: 12000, tip: 3 }, T0);
  assert.equal(q.current.tip, 3);
  assert.equal(q.current.ms, 12000);
  const h = C.createMessages();
  C.pushMessage(h, { kind: 'hint', text: 'Copied', tip: 3 }, T0);
  assert.equal(h.current.tip, undefined);
});

test('times in the recording read 3:12, or 1:02:05 past an hour', () => {
  assert.equal(C.atText(192_000), '3:12');
  assert.equal(C.atText(3_725_000), '1:02:05');
  assert.equal(C.atText(-5), '0:00');
});

test('a tip counts as unseen until its card or row is pointed at or clicked, and stays seen in a window that opens later', () => {
  const c = C.create();
  C.addTip(c, { id: 1, kind: 'monologue', text: 'Check in with them.' });
  C.addTip(c, { id: 2, kind: 'questions', text: 'Few questions from you so far.' });
  assert.equal(C.unseenTips(c), 2);
  assert.equal(C.groups(c)[0].tip.seen, false);
  assert.equal(C.seeTip(c, 1), true);
  assert.equal(C.seeTip(c, 1), false, 'once');
  assert.equal(C.seeTip(c, 9), false, 'no such tip');
  assert.equal(C.unseenTips(c), 1);
  assert.equal(C.groups(c)[0].tip.seen, true);
  const w = C.create();
  C.restore(w, C.snapshot(c));
  assert.equal(C.unseenTips(w), 1);
});

test("the coach button's list has the tips so far, newest first, each with its time in the recording", () => {
  const c = C.create();
  C.addTip(c, { id: 1, kind: 'monologue', text: 'Check in with them.', at: 65_000 });
  C.addTip(c, { id: 2, kind: 'unanswered', text: 'They asked: "Price?" Circle back to it.', at: 130_000 });
  C.addTip(c, { id: 3, kind: 'ai', text: 'Ask who signs off.', at: 130_000 });
  assert.deepEqual(C.tipsNewestFirst(c).map((t) => [t.id, C.atText(t.at)]), [[3, '2:10'], [2, '2:10'], [1, '1:05']]);
  assert.deepEqual(c.tips.map((t) => t.id), [1, 2, 3], 'the order kept is untouched');
});

test('a tip acted on says Nice on its row, and its card goes whether showing or waiting', () => {
  const c = C.create();
  C.addTip(c, { id: 1, kind: 'monologue', text: 'Check in with them.' });
  assert.equal(C.groups(c)[0].tip.nice, false);
  assert.equal(C.niceTip(c, 1), true);
  assert.equal(C.niceTip(c, 1), false, 'once');
  assert.equal(C.niceTip(c, 7), false);
  assert.equal(C.groups(c)[0].tip.nice, true);
  const w = C.create();
  C.restore(w, C.snapshot(c));
  assert.equal(w.tips[0].nice, true);

  const q = C.createMessages();
  C.pushMessage(q, { kind: 'nudge', text: 'Check in with them.', tip: 1 }, T0);
  C.pushMessage(q, { kind: 'hint', text: 'Opened Ask in Terminal' }, T0);
  assert.equal(C.dropTip(q, 1), true);
  assert.equal(C.tickMessages(q, T0).text, 'Opened Ask in Terminal', 'the next message shows');
  C.pushMessage(q, { kind: 'alert', text: 'Budget mentioned' }, T0);
  C.pushMessage(q, { kind: 'nudge', text: 'Few questions from you so far.', tip: 2 }, T0);
  assert.equal(q.waiting.filter((m) => m.tip === 2).length, 1);
  C.dropTip(q, 2);
  assert.equal(q.waiting.filter((m) => m.tip === 2).length, 0, 'a waiting card goes too');
  assert.equal(C.dropTip(q, 2), false);
});

test('a tip about Call.md: it carries its id, holds under the pointer, and goes at once when a question covers it or the controls hide', () => {
  const q = C.createMessages();
  C.pushMessage(q, { kind: 'tip', id: 'pop-out', slot: 'tip', tag: 'Pop out the transcript', text: 'Keep it beside your call in its own window.', actions: [{ id: 'pop-out', label: 'Pop out' }] }, T0);
  assert.equal(q.current.id, 'pop-out');
  assert.deepEqual(q.current.actions, [{ id: 'pop-out', label: 'Pop out' }]);
  C.tickMessages(q, T0);
  C.tickMessages(q, T0 + 60_000, { held: true });
  assert.equal(q.current && q.current.id, 'pop-out', 'held while read');
  C.tickMessages(q, T0 + 60_500, { covered: true });
  assert.equal(q.current, null, 'a question took its place; it does not come back after');
  C.pushMessage(q, { kind: 'tip', id: 'pin', text: 'Click any line in the transcript to pin it to the call.' }, T0 + 61_000);
  C.tickMessages(q, T0 + 61_000, { covered: true });
  assert.equal(C.tickMessages(q, T0 + 62_000), null, 'nor one that arrived while the controls were hidden');
  const two = C.createMessages();
  C.pushMessage(two, { kind: 'tip', id: 'live-ask', text: 'It follows the conversation.', actions: [{ id: 'ask', label: 'Ask now', primary: true }, { id: 'every', label: 'Every call', quiet: true }] }, T0);
  assert.deepEqual(two.current.actions, [{ id: 'ask', label: 'Ask now', primary: true }, { id: 'every', label: 'Every call', quiet: true }], 'a quiet button stays quiet');
  const hint = C.createMessages();
  C.pushMessage(hint, { kind: 'hint', id: 'pin', text: 'Copied' }, T0);
  assert.equal(hint.current.id, undefined, 'only a tip carries an id');
});

test('a What’s new bar card waits behind Saved, stays untimed, deduplicates by version and drops when covered', () => {
  const items = [
    { id: 'chat', title: 'Chat with the meeting', body: 'Ask on any call page.', target: 'settings.ai.chat' },
    { id: 'search', title: 'Search Settings', body: 'Filter all sections.', target: 'settings.search' },
    { id: 'open-calls', title: 'Choose where calls open', body: 'VideoDB or Call.md.', target: 'settings.general.openCalls' },
    { id: 'extra', title: 'Dropped fourth item', body: 'Past the cap.', target: 'calls.comingUp' },
  ];
  const q = C.createMessages();
  assert.equal(C.pushMessage(q, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', items: [] }, T0), false, 'empty items ignored');
  assert.equal(C.pushMessage(q, { kind: 'saved', slot: 'saved', tag: 'Saved', text: 'Saved call' }, T0), true);
  assert.equal(C.pushMessage(q, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', tag: 'What’s new in 2.3.0', items }, T0), true);
  assert.equal(q.current.kind, 'saved', 'never preempts Saved');
  assert.equal(q.waiting.length, 1);
  assert.equal(C.pushMessage(q, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', tag: 'What’s new in 2.3.0', items }, T0), false, 'dedupes same version');
  assert.equal(q.waiting[0].items.length, 3, 'caps at three items');
  assert.equal(q.waiting[0].ms, 0, 'untimed card has no drain clock');

  // A newer offerId for the same version replaces the queued entry in place instead of keeping the stale id.
  assert.equal(C.pushMessage(q, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', offerId: 'wn-1', tag: 'What’s new in 2.3.0', items }, T0 + 100), true);
  assert.equal(q.waiting.length, 1);
  assert.equal(q.waiting[0].offerId, 'wn-1');
  assert.equal(C.pushMessage(q, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', offerId: 'wn-1', tag: 'What’s new in 2.3.0', items }, T0 + 200), false, 'same offerId still dedupes');
  assert.equal(C.pushMessage(q, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', offerId: 'wn-2', tag: 'What’s new in 2.3.0', items }, T0 + 300), true, 'newer offerId replaces queued entry');
  assert.equal(q.waiting.length, 1, 'still a single queued card');
  assert.equal(q.waiting[0].offerId, 'wn-2');

  // After Saved clears, What's new shows and stays open across long ticks while idle.
  C.dismissMessage(q);
  assert.equal(C.tickMessages(q, T0 + 1000).kind, 'whatsnew');
  assert.equal(C.tickMessages(q, T0 + 300_000).kind, 'whatsnew', 'stays open until dismissed');

  // A higher-priority message preempts What's new without requeuing it.
  C.pushMessage(q, { kind: 'hint', text: 'Something happened' }, T0 + 301_000);
  assert.equal(q.current.kind, 'hint');
  assert.equal(q.waiting.some((m) => m.kind === 'whatsnew'), false);

  // Covered (question pill or hidden controls) drops it immediately.
  C.pushMessage(q, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', tag: 'What’s new in 2.3.0', items }, T0 + 302_000);
  C.dismissMessage(q);
  assert.equal(C.tickMessages(q, T0 + 303_000).kind, 'whatsnew');
  assert.equal(C.tickMessages(q, T0 + 304_000, { covered: true }), null, 'drops when covered');
  assert.equal(C.tickMessages(q, T0 + 305_000), null, 'does not reappear after cover');

  // clearSlot and dropMessages remove it immediately.
  C.pushMessage(q, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', tag: 'What’s new in 2.3.0', items }, T0 + 306_000);
  assert.equal(C.clearSlot(q, 'whatsnew'), true);
  assert.equal(q.current, null);
  C.pushMessage(q, { kind: 'whatsnew', slot: 'whatsnew', version: '2.3.0', tag: 'What’s new in 2.3.0', items }, T0 + 307_000);
  assert.equal(C.dropMessages(q, 'whatsnew'), true);
  assert.equal(q.current, null);
});

test('a message that lasts stays until it is over; hints wait behind it, an alert only covers it for a moment', () => {
  const q = C.createMessages();
  const held = { slot: 'not-recorded', tag: 'Recording', text: 'Not recorded.' };
  let now = 0;
  const run = (ms, opts) => {
    for (const end = now + ms; now < end; now += 250) C.tickMessages(q, now, opts);
    return C.tickMessages(q, now, opts);
  };
  C.pushMessage(q, { kind: 'notice', text: 'Let people know' }, now);
  C.holdMessage(q, held, now);
  assert.equal(run(0).text, held.text, 'over a card that shows');
  assert.equal(q.current.warn, true);
  for (const kind of ['hint', 'nudge', 'notice', 'saved', 'tip']) {
    C.pushMessage(q, { kind, text: `a ${kind}` }, now);
    assert.equal(run(500).text, held.text, kind);
  }
  C.holdMessage(q, held, now); // every state says it again
  assert.equal(run(30 * 60_000).text, held.text, 'half an hour later');
  C.pushMessage(q, { kind: 'alert', text: 'Pricing was mentioned' }, now);
  assert.equal(run(0).kind, 'alert');
  assert.equal(run(20_000).text, held.text, 'back after the alert');
  assert.equal(run(10 * 60_000, { covered: true }).text, held.text, 'a question in front of it, or hidden controls');
  C.holdMessage(q, null, now);
  assert.equal(run(0), null, 'over');

  C.holdMessage(q, held, now);
  assert.equal(run(0).text, held.text, 'another time it is said again');
});

test('something to fix shows over a message that lasts, one after another, and then it is back', () => {
  const held = { slot: 'not-recorded', tag: 'Recording', text: 'Not recorded.' };
  const disk = { kind: 'hint', tag: 'Disk space', text: 'Disk almost full. Free some space.', ms: 15000 };
  const battery = { kind: 'hint', tag: 'Battery', text: 'Battery low. Plug in to keep recording.', ms: 15000 };
  const pause = { kind: 'hint', text: 'Could not pause the recording. Try again.', ms: 8000 };
  const seen = (q, from, ms, opts) => {
    const out = [];
    for (let now = from; now <= from + ms; now += 250) {
      const m = C.tickMessages(q, now, opts);
      if (m && m.text !== out[out.length - 1]) out.push(m.text);
    }
    return out;
  };
  let q = C.createMessages();
  C.holdMessage(q, held, 0);
  C.pushMessage(q, { kind: 'hint', text: 'Copied the link' }, 0);
  for (const w of [disk, battery, pause]) C.pushMessage(q, w, 0);
  assert.deepEqual(seen(q, 0, 40_000), [disk.text, battery.text, pause.text, held.text], 'the ordinary hint still waits');

  // On screen when it comes: the warning finishes first.
  q = C.createMessages();
  C.pushMessage(q, disk, 0);
  C.holdMessage(q, held, 1000);
  assert.deepEqual(seen(q, 1000, 12_000), [disk.text, held.text]);

  // The pointer is over the message that lasts: the warning comes when it leaves.
  q = C.createMessages();
  C.holdMessage(q, held, 0);
  C.pushMessage(q, disk, 0, { held: true });
  C.pushMessage(q, battery, 0, { held: true });
  assert.deepEqual(seen(q, 0, 5000, { held: true }), [held.text]);
  assert.deepEqual(seen(q, 5250, 30_000), [disk.text, battery.text, held.text]);

  // Without one, warnings and notices keep their order.
  q = C.createMessages();
  C.pushMessage(q, { kind: 'notice', text: 'Let people know' }, 0);
  C.pushMessage(q, disk, 0);
  assert.equal(C.tickMessages(q, 0).text, 'Let people know');
});

// --------------------------------------------------------- lines that come late

const live = (c, src, text, said, extra = {}) => C.addCaption(c, { src, text, final: true, said, ...extra }, T0);
const late = (src, text, said, extra = {}) => ({ src, text, said, at: said, until: said + 1000, ...extra });
const said = (c) => c.lines.map((l) => l.text);

test('a line that comes late goes to its place by time, with a number and a time of its own', () => {
  const c = C.create();
  live(c, 'them', 'One.', 1000);
  live(c, 'them', 'Three.', 3000);
  live(c, 'me', 'Four.', 4000);
  const line = C.addLate(c, late('me', ' Two. ', 2000));
  assert.deepEqual(said(c), ['One.', 'Two.', 'Three.', 'Four.']);
  assert.deepEqual([line.text, line.uid, line.at], ['Two.', 4, 2000]);
  C.addLate(c, late('me', 'Zero.', 0));
  C.addLate(c, late('me', 'Five.', 5000));
  assert.deepEqual(said(c), ['Zero.', 'One.', 'Two.', 'Three.', 'Four.', 'Five.']);
  assert.deepEqual(C.groups(c).map((g) => [g.name, g.lines.map((l) => l.text)]), [
    ['You', ['Zero.']], ['Them', ['One.']], ['You', ['Two.']], ['Them', ['Three.']], ['You', ['Four.', 'Five.']],
  ]);
  for (const bad of [null, {}, late('me', ' ', 1), late('me', 'No time.', undefined)]) assert.equal(C.addLate(c, bad), false);
});

test('a line that comes late is not taken for someone speaking now, and has no speaker of its own', () => {
  const c = C.create();
  const state = recording();
  live(c, 'me', 'Hello.', 1000);
  const before = { at: c.lastCaptionAt, until: { ...c.speakingUntil } };
  C.addLate(c, late('them', 'Said a while ago.', 5000));
  assert.deepEqual({ at: c.lastCaptionAt, until: c.speakingUntil }, before);
  assert.equal(C.speaking(c, state, 'them', T0), false);
  assert.equal(C.newestLive(c).text, 'Hello.');
  assert.equal(C.txNote(c, state, T0), null, 'they were heard: no "Waiting to hear them…"');
  assert.deepEqual(C.groups(c, { names: true, people: [] }).map((g) => [g.name, Boolean(g.wait)]), [['You', false], ['Them', false]]);
  assert.equal(C.newestLive(C.create()), null);
});

test('unfinished words become the late line that completes them; newer words stay', () => {
  const c = C.create();
  const words = C.addCaption(c, { src: 'me', text: 'Let me', final: false, at: 2000 }, T0);
  C.pin(c, words.uid);
  C.addLate(c, late('me', 'An earlier one.', 500, { until: 1500 }));
  assert.equal(c.interim.me.text, 'Let me');
  const line = C.addLate(c, late('me', 'Let me share.', 1900, { until: 3000 }));
  assert.equal(line.uid, words.uid, 'the same line, its pin with it');
  assert.equal(c.interim.me, null);
  assert.deepEqual(C.groups(c)[0].lines.map((l) => [l.text, Boolean(l.pinned)]), [['An earlier one.', false], ['Let me share.', true]]);
});

test('a live line that was read before it came shows once: only its unfinished words go', () => {
  const c = C.create();
  C.addLate(c, late('me', 'Let me share.', 1900));
  C.addCaption(c, { src: 'me', text: 'Let me', final: false }, T0);
  assert.equal(live(c, 'me', 'Let me share.', 1900, { known: true }), false);
  assert.deepEqual([said(c), c.interim.me], [['Let me share.'], null]);
});

test('a full transcript keeps the newest lines: a late one older than all of them is left out', () => {
  const c = C.create({ maxLines: 3 });
  for (const n of [2, 3, 4]) live(c, 'me', `L${n}`, n * 1000);
  assert.equal(C.addLate(c, late('me', 'L1', 1000)), false);
  C.addLate(c, late('me', 'L3b', 3500));
  assert.deepEqual(said(c), ['L3', 'L3b', 'L4']);
});

test('every window takes the late line at the same place, by the number it was given', () => {
  const whole = C.create();
  const window = C.create();
  for (const [text, at] of [['One.', 1000], ['Three.', 3000]]) {
    const line = live(whole, 'them', text, at);
    live(window, 'them', text, at, { uid: line.uid });
  }
  const kept = C.addLate(whole, late('me', 'Two.', 2000));
  C.addLate(window, late('me', 'Two.', 2000, { uid: kept.uid }));
  assert.deepEqual(window.lines, whole.lines);
  const again = C.create();
  C.restore(again, C.snapshot(whole));
  C.addLate(again, late('me', 'Two and a half.', 2500));
  assert.deepEqual(said(again), ['One.', 'Two.', 'Two and a half.', 'Three.']);
});
