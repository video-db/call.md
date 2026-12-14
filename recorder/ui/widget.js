'use strict';

/*
 * Floating controls: who is being captured, play or pause, stop, the timer,
 * the live transcript above (or below) them, and a panel beyond it for short
 * messages and questions. Click the round button to record, pause or resume; the
 * square button stops; right-click for the menu; drag the bar to move it.
 * Talks to the main process only through window.callmd.
 *
 * This file holds the shared state and the bar; the rest is split by area into widget-*.js (panel, picker,
 * setup, options, motion, screen, placement, messages, input, tooltips, start). widget.html loads them in that order
 * as plain scripts sharing their top-level names, so a part may use any name from an earlier one at load,
 * and any name at all once widget-start.js has run.
 */

const $ = (id) => document.getElementById(id);
const bar = $('bar');
const mainBtn = $('main');
const aiBtn = $('ai-btn');
const aiCount = $('ai-count'); // the coach's tips not seen yet
const hideBtn = $('hide-btn');
const recLabel = mainBtn.querySelector('.rec-label');
const recCount = mainBtn.querySelector('.rec-count');
const stopBtn = $('stop');
const moreBtn = $('more-btn');
const moreBox = $('more');
const leftEl = $('left');
let lastView = null; // for the start: the record dot turns into Pause once
let morphTimer = null;
let startingSince = 0; // when the bar began to say Starting…
const askBtn = $('ask');
const askMark = askBtn.querySelector('.ask-mark');
const askBot = askBtn.querySelector('.bot');
let askMarkOf = undefined; // the assistant whose mark Ask shows (null: the bot)
const statusEl = $('status');
const keepBtn = $('keep'); // Keep recording, beside the countdown after the call ended
let keepTimer = null; // the countdown's zero, when Keep recording goes
// The time chip holds the time and, while recording, what is off (bar B): icons drawn as elements, since the
// page's content policy loads no images.
const timeEl = Object.assign(document.createElement('span'), { className: 'tv' });
const flagsEl = Object.assign(document.createElement('span'), { className: 'tflags' });
let flagsKey = '';
const panel = $('panel');
const txBox = $('tx'); // the live transcript's panel, between the bar and the panel above it
let txOn = false; // the transcript's panel shows
const msgBox = $('msg');
const msgTag = $('msg-tag');
const msgTile = $('msg-tile');
const msgText = $('msg-text');
const msgActions = $('msg-actions');
const msgClose = $('msg-close');
const chScreen = $('ch-screen');
const chMe = $('ch-me');
const peopleBtn = $('people-btn');
const peopleCount = $('people-count');
let moreView = 'menu'; // what the list above the bar shows: the ⋮ options, 'people' (the People button), 'ai' (the AI button) or 'tips' (pointing at it)
const screenName = $('screen-name');
// A text field (the window search, a name in People): the controls take the keyboard only once it is clicked.
let typingInto = null;
document.addEventListener('mousedown', (e) => {
  const field = e.target && e.target.closest ? e.target.closest('#pick-search, .pp-input') : null;
  if (!field || field.disabled) return;
  typingInto = field;
  send({ type: 'typing', ...(field.classList.contains('pp-input') ? { for: 'people' } : {}) });
}, true);
const picker = $('picker');
const setupBox = $('setup');
const pickTitle = $('pick-title');
const pickNote = $('pick-note');
const pickSearch = $('pick-search');
const pickTabs = $('pick-tabs');
const pickTiles = $('pick-tiles');
const pickList = $('pick-list');
const pickEmpty = $('pick-empty');
const pickHint = $('pick-hint');
const pickRefresh = $('pick-refresh');
const pickClose = $('pick-close');
const pickCancel = $('pick-cancel');
const pickAudio = $('pick-audio');
const pickActions = $('pick-actions');

const CAP = window.CallmdCaptions; // the live transcript's and the messages' rules, in captions.js
const ON_MAC = /Mac/.test(navigator.platform); // ⌘, and ⌘Q are macOS's; Windows has no such shortcuts for Call.md
// Windows-only styling (widget.html, html.win): its own font, scrollbars and smallest text size.
document.documentElement.classList.toggle('win', /Win/.test(navigator.platform));
const PICK = window.CallmdPicker; // the window picker's rules, in picker.js
const MARGIN = window.CallmdLayout ? window.CallmdLayout.MARGIN : 16;
const GAP = window.CallmdLayout ? window.CallmdLayout.GAP : 8;

let state = { status: 'idle', elapsedMs: 0, running: false, sentAt: Date.now(), signedIn: true, blocked: false, captions: true, keys: {}, muted: { me: false, them: false }, visible: true };
let pill = null; // a question with buttons: a reminder, "Meeting over?", sign-in
const messages = CAP.createMessages(); // short messages: coach tips, live-agent alerts, hints, tips about Call.md
let flash = null; // the message showing now
let hovered = false; // the pointer is over the panel: its message waits
const caps = CAP.create(); // the transcript's lines, unfinished words, "Listening…"
let panelMode = null;
let filledWith = null;
let panelHideTimer = null;
let place = { h: 'center', v: 'above', barSide: 0, panelSide: 0 };
// The window picker: the windows listed, the search, the window selected, and whether an answer went.
let pick = { windows: [], lastApp: null, query: '', selected: null, sent: false };
let pics = { displays: {}, windows: {} }; // the chooser's pictures, from the main process while it is open
let picsFor = null; // the chooser those pictures belong to

const send = (msg) => window.callmd.send('widget', msg);

function clock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function view() {
  const s = state.status;
  if (s === 'idle' && state.blocked) return 'blocked';
  if (s === 'idle' && !state.signedIn) return 'signedout';
  if (s === 'idle' && countdown) return 'counting';
  return ['idle', 'signin', 'starting', 'recording', 'paused', 'stopping'].includes(s) ? s : 'idle';
}

// The time, in a monospace face as Record.md's control: 0:00 until a recording runs; words only where nothing is timed.
const STATUS_TEXT = {
  idle: '', // no 0:00 before a call
  signedout: '',
  counting: '',
  signin: 'Signing in',
  starting: 'Starting',
  stopping: 'Saving',
  blocked: 'Add credits',
};

function mainTitle(v) {
  const k = state.keys || {};
  switch (v) {
    case 'recording':
      return `Pause${k.record ? `: ${k.record}` : ''}`;
    case 'paused':
      return `Resume${k.record ? `: ${k.record}` : ''}`;
    case 'signedout':
      return 'Sign in with VideoDB';
    case 'counting':
      return countdown > 0 ? 'Cancel' : 'Starting'; // at zero the start is sent and a click does nothing
    case 'signin':
      return 'Open the sign-in page again';
    case 'starting':
      return 'Starting';
    case 'stopping':
      return 'Saving the recording';
    case 'blocked':
      return 'Out of VideoDB credits: check again, or add credits';
    default:
      return `Record${k.record ? `: ${k.record}` : ''}`;
  }
}

/** A row inside the ⋮ list or the People list, where no tooltip of ours shows: the system's own, and its name. */
function setTitle(el, title) {
  if (el.title === title) return;
  el.title = title;
  el.setAttribute('aria-label', title);
}

/** What a control's tooltip says (the tooltips section below shows it), which is also its accessible name. */
function setTip(el, text) {
  if (el.dataset.tip === text) return;
  el.dataset.tip = text;
  el.setAttribute('aria-label', text);
}

function renderBar(now) {
  const v = view();
  const muted = state.muted || {};
  const isLive = v === 'recording' || v === 'paused';
  const canAsk = isLive && (Number(state.askUntil) || 0) > now;
  const cls = `bar glass state-${v}${canAsk ? ' can-ask' : ''}`;
  if (bar.className !== cls) bar.className = cls;
  // The words on Record: the count, then "Starting…", while it counts in, and still as it folds once the start begins.
  const label = v === 'counting' || v === 'starting' || v === 'recording' ? 'Starting…' : 'Record';
  if (recLabel.textContent !== label) recLabel.textContent = label;
  const n = v === 'counting' && countdown > 0 ? String(countdown) : '';
  if (recCount.textContent !== n) recCount.textContent = n;
  const time = clock(state.elapsedMs + (state.running ? now - state.sentAt : 0));
  // Starting: "Starting…", "Still starting…" after 10 s, in place of the time.
  if (v === 'starting' && lastView !== 'starting') startingSince = now;
  const waiting = false;
  if (waiting !== statusEl.classList.contains('waiting')) {
    statusEl.classList.toggle('waiting', waiting);
    statusEl.textContent = '';
    if (waiting) for (let i = 0; i < 3; i += 1) statusEl.appendChild(document.createElement('i'));
  }
  if (!waiting && timeEl.parentNode !== statusEl) {
    statusEl.replaceChildren(flagsEl, timeEl);
  }
  // The call ended: the slot counts down to the stop, with Keep recording beside it (main.js startCallEnding).
  const endingMs = isLive && Number.isFinite(state.endingLeftMs) ? Math.max(0, state.endingLeftMs - (now - state.sentAt)) : null;
  const ending = endingMs !== null;
  statusEl.classList.toggle('ending', ending);
  // Keep recording goes at zero, right then rather than at the next redraw: the stop follows (main.js END_GRACE_MS).
  keepBtn.hidden = !ending || endingMs <= 0;
  clearTimeout(keepTimer);
  if (ending && endingMs > 0) keepTimer = setTimeout(render, endingMs + 1);
  // The time counts from the recording's first moment: the transcript's own "Listening…" and the pulsing sides say
  // whether anyone is heard yet, so the bar never holds the clock back.
  const text = ending ? `Stopping in ${Math.max(1, Math.ceil(endingMs / 1000))}…` : v === 'recording' || v === 'paused' ? time : v === 'starting' ? (now - startingSince > 10_000 ? 'Still starting…' : 'Starting…') : STATUS_TEXT[v] || '';
  if (!waiting && timeEl.textContent !== text) timeEl.textContent = text;
  statusEl.hidden = !text && !waiting;
  if (v === 'starting') setTip(statusEl, 'Starting the recording. It records once this says the time.');
  else if (statusEl.dataset.tip && !(isLive && (state.muted || {}).them)) {
    delete statusEl.dataset.tip;
    statusEl.removeAttribute('aria-label');
  }
  // The last five minutes before the recording stops by itself.
  const elapsed = state.elapsedMs + (state.running ? now - state.sentAt : 0);
  const remaining = isLive && Number(state.limitMs) > 0 ? Number(state.limitMs) - elapsed : null;
  // The disk nearly full counts the same way, whichever ends first (capture 0.3.4's LOW_STORAGE estimate).
  const disk = isLive && Number.isFinite(state.storageLeftMs) && state.storageLeftMs !== null ? Number(state.storageLeftMs) - (state.running ? now - state.sentAt : 0) : null;
  const soonest = [remaining, disk].filter((x) => x !== null && x > 0).sort((a, b) => a - b)[0];
  const left = soonest !== undefined && (soonest <= 5 * 60_000 || soonest === disk) ? `${Math.max(1, Math.ceil(soonest / 60_000))} min left` : '';
  if (leftEl.textContent !== left) leftEl.textContent = left;
  leftEl.hidden = !left;
  // The record dot turns into the pause bars once it records (after Starting).
  if (v === 'recording' && (lastView === 'idle' || lastView === 'counting' || lastView === 'starting')) {
    mainBtn.classList.add('morphing');
    clearTimeout(morphTimer);
    morphTimer = setTimeout(() => mainBtn.classList.remove('morphing'), 600);
  }
  lastView = v;
  setTip(mainBtn, mainTitle(v));
  const k = state.keys || {};
  stopBtn.dataset.tip = v === 'starting' ? `Cancel${k.stop ? `: ${k.stop}` : ''}` : `Stop${k.stop ? `: ${k.stop}` : ''}`;
  // The assistant Ask opens: its mark in place of the bot once one is chosen, and its name in the tooltip.
  const askWith = state.askDefault === 'chatgpt' || state.askDefault === 'claude' ? state.askDefault : null;
  if (askMarkOf !== askWith) {
    askMarkOf = askWith;
    askMark.innerHTML = askWith ? MARKS[askWith] : '';
    askMark.hidden = !askWith;
    askBot.style.display = askWith ? 'none' : '';
  }
  const askRoute = askWith && (state.assistants || []).find((r) => r.id === askWith);
  const askAbout = state.askLive ? 'this call' : 'the last call';
  // The assistant opened on this call by itself: a green dot on Ask, and on a Mac a click brings it forward.
  const following = state.following;
  askBtn.classList.toggle('following', Boolean(following));
  if (following && ON_MAC) setTip(askBtn, `${following.name} is following this call. Click to show it.`);
  else setTip(askBtn, !askRoute ? `Ask about ${askAbout}` : `Ask ${askRoute.name} about ${askAbout}`);
  moreBtn.classList.toggle('open', moreOpen && moreView === 'menu');
  aiBtn.classList.toggle('open', moreOpen && moreView === 'ai');
  aiBtn.setAttribute('aria-expanded', String(moreOpen && moreView === 'ai'));
  // The coach's tips not seen yet, during a call: a new one pops the number in.
  const unseen = isLive ? CAP.unseenTips(caps) : 0;
  const unseenText = unseen ? String(unseen) : '';
  if (aiCount.textContent !== unseenText) {
    const more = unseen > (Number(aiCount.textContent) || 0);
    aiCount.textContent = unseenText;
    aiCount.classList.remove('fresh');
    if (more) {
      void aiCount.offsetWidth;
      aiCount.classList.add('fresh');
    }
  }
  moreBtn.setAttribute('aria-expanded', String(moreOpen && moreView === 'menu'));
  // The microphone, on the bar: off is slashed (before a call or while it starts: the recording mutes it right after the start),
  // a faint wave behind it while your voice is heard, the amber dot when it hears nothing.
  const micOff = isLive ? Boolean(muted.me) : Boolean((state.nextMuted || {}).me) && v !== 'stopping';
  chMe.classList.toggle('muted', micOff);
  chMe.classList.toggle('speaking', CAP.speaking(caps, state, 'me', now));
  chMe.classList.toggle('silent', isLive && Boolean(state.micSilent) && !micOff);
  setTip(
    chMe,
    !isLive
      ? micOff
        ? 'Microphone off. Click to turn it on.'
        : 'Microphone on. Click to turn it off.'
      : muted.me
        ? 'Microphone muted. Click to unmute.'
        : state.micSilent
          ? 'Microphone is silent: check your sound input. Click to mute.'
          : 'Microphone on. Click to mute.'
  );
  chMe.setAttribute('aria-pressed', String(micOff));
  // The computer's audio has no control; only when it was turned off another way (Claude can),
  // the time chip says so, and a click turns it back on.
  const spkOff = isLive && Boolean(muted.them);
  const fk = `${spkOff}`;
  if (fk !== flagsKey) {
    flagsKey = fk;
    flagsEl.innerHTML = spkOff ? svg(SVG_SPK, 'slashed') : '';
  }
  statusEl.classList.toggle('flagged', spkOff);
  if (spkOff) setTip(statusEl, "Your computer's audio is off. Click to turn it on.");
  // The People button: during a call with speaker names, how many there are; it opens their list.
  const people = isLive && state.names ? state.people || [] : [];
  peopleBtn.hidden = people.length === 0;
  const count = people.length ? String(people.length) : '';
  if (peopleCount.textContent !== count) peopleCount.textContent = count;
  setTip(peopleBtn, people.length === 1 ? '1 person on this call' : `${people.length} people on this call`);
  peopleBtn.classList.toggle('open', moreOpen && moreView === 'people');
  peopleBtn.setAttribute('aria-expanded', String(moreOpen && moreView === 'people'));
  if (moreOpen && moreView === 'people' && !people.length) {
    moreOpen = false;
    moreKey = null;
  }
  // The coach's list of tips is about this call: it goes when the call ends.
  if (moreOpen && moreView === 'tips' && !(isLive && caps.tips.length)) {
    moreOpen = false;
    moreKey = null;
  }
  renderScreen(v); // the screen button before a call, the screen icon during one (widget-screen.js)
}
