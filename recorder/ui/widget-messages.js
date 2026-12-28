'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): Messages from the main process. */

// -------------------------------------------------------------- messages

// Settings, Sounds: a short rising tone as a recording starts, a falling one as it stops. Drawn here with
// Web Audio, so no file ships and nothing plays while the setting is off.
let audio = null;
function chime(from, to) {
  const LIVE = ['recording', 'paused'];
  const started = to === 'recording' && !LIVE.includes(from);
  const stopped = LIVE.includes(from) && !LIVE.includes(to);
  if (!started && !stopped) return;
  try {
    audio = audio || new AudioContext();
    const notes = started ? [660, 880] : [880, 660];
    notes.forEach((hz, i) => {
      const t = audio.currentTime + i * 0.11;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.value = hz;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.12, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      osc.connect(gain).connect(audio.destination);
      osc.start(t);
      osc.stop(t + 0.18);
    });
  } catch {
    // no audio output: nothing to play
  }
}

// A coach tip arrives: the bar pulses inside its outline.
let glowTimer = null;
function glowBar() {
  delete bar.dataset.glow;
  void bar.offsetWidth; // a second tip pulses again
  bar.dataset.glow = '1';
  clearTimeout(glowTimer);
  glowTimer = setTimeout(() => delete bar.dataset.glow, 650);
}

window.callmd.on('widget', (msg) => {
  if (!msg) return;
  if (msg.type === 'shape') return msg.refresh ? refreshShape?.() : watchShape();
  if (msg.type === 'native-menu') {
    if (msg.open) nativeMenuGeneration = msg.generation;
    else if (!nativeMenuOpen || msg.generation !== nativeMenuGeneration) return;
    nativeMenuOpen = msg.open;
    if (!msg.open) {
      if (msg.cursor) {
        const { clientX, clientY } = msg.cursor;
        hitTest({ clientX, clientY, target: document.elementFromPoint(clientX, clientY) });
      }
      if (sizeMode === 'peek') {
        if (overRecordingControls()) trackPeek(pointer);
        else peek.leave();
      }
    }
  } else if (msg.type === 'state') {
    const before = state;
    state = { ...state, ...msg.state, sentAt: Date.now() };
    compactState(before);
    if (state.sounds) chime(before.status, state.status);
    // A recording started another way, or signed out, while Record counted in: the countdown stops.
    if (countdown && (state.status !== 'idle' || state.closing || !state.signedIn)) {
      clearTimeout(countTimer);
      if (countdown > 0) endCountIn(); // past zero, the end was sent already
      countdown = 0;
    }
    CAP.applyState(caps, before, state, Date.now());
    CAP.holdMessage(messages, state.held, Date.now());
    // Speaker names come with the state: the transcript names them as they change.
    if (before.names !== state.names || JSON.stringify(before.people) !== JSON.stringify(state.people)) caps.dirty = true;
    // "Let people know you're recording" is only about a recording that runs.
    if (state.status !== 'recording' && state.status !== 'paused') CAP.dropMessages(messages, 'notice');
    // Any recording start, pause, stop or save dismisses What's new immediately.
    if (state.status !== 'idle') CAP.dropMessages(messages, 'whatsnew');
  } else if (msg.type === 'toggle-minimise') {
    toggleCompact();
  } else if (msg.type === 'caption') {
    // A new caption replaces "Listening…" at the foot of the transcript.
    CAP.addCaption(caps, msg.caption, Date.now());
  } else if (msg.type === 'late-lines' && Array.isArray(msg.lines)) {
    for (const l of msg.lines) CAP.addLate(caps, l);
  } else if (msg.type === 'transcript') {
    // The transcript so far (main.js keeps it): this page loaded during a recording.
    CAP.restore(caps, msg.snapshot);
  } else if (msg.type === 'pinned' && Number.isInteger(msg.uid)) {
    CAP.pin(caps, msg.uid);
  } else if (msg.type === 'tip' && msg.tip) {
    // A coach tip: a row in the transcript at its moment (its card comes as a flash), and one pulse on the bar.
    if (CAP.addTip(caps, msg.tip) && !msg.tip.seen) glowBar();
  } else if (msg.type === 'tip-seen' && Number.isInteger(msg.id)) {
    CAP.seeTip(caps, msg.id); // seen in the side panel
  } else if (msg.type === 'tip-nice' && Number.isInteger(msg.id)) {
    // Acted on: "Nice" on its row, and its card, if still up or waiting, goes (the panel fades it out).
    CAP.niceTip(caps, msg.id);
    CAP.dropTip(messages, msg.id);
  } else if (msg.type === 'pill') {
    pill = msg.pill || null;
  } else if (msg.type === 'flash') {
    CAP.pushMessage(messages, msg.flash, Date.now(), { held: hovered });
  } else if (msg.type === 'flash-clear' && typeof msg.slot === 'string') {
    CAP.clearSlot(messages, msg.slot);
  } else if (msg.type === 'typing-ready') {
    // The window can take the keyboard now: the field that was clicked gets it.
    if (typingInto && document.contains(typingInto)) typingInto.focus();
  } else if (msg.type === 'count-cancel') {
    if (countdown > 0) stopCount();
  } else if (msg.type === 'previews' && msg.previews) {
    pics = { displays: msg.previews.displays || {}, windows: msg.previews.windows || {} };
    if (isPicker(pill)) resizeSmoothly(renderPickList);
  } else if (msg.type === 'drag-start') {
    if (moreOpen) closeMore();
  } else if (msg.type === 'panel-fade') {
    for (const el of [panel, txBox]) el.classList.toggle('changing-side', msg.out);
  } else if (msg.type === 'layout' && msg.layout) {
    const dropped = place.held && !msg.layout.held;
    applyLayout(msg.layout);
    if (dropped) reportSize();
    if (place.held) return; // Only placement changes during a drag.
  }
  render();
});
