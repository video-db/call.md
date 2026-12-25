'use strict';

/*
 * Floating controls: who is being captured, play or pause, stop, the timer,
 * the live transcript above (or below) them, and a panel beyond it for short
 * messages and questions. Click the round button to record, pause or resume; the
 * time stops the recording; right-click for the menu; drag the bar to move it.
 * Talks to the main process only through window.callmd.
 *
 * This file holds the shared state and the bar; the rest is split by area into widget-*.js (panel, picker,
 * setup, options, motion, screen, placement, messages, input, tooltips, start). widget.html loads them in that order
 * as plain scripts sharing their top-level names, so a part may use any name from an earlier one at load,
 * and any name at all once widget-start.js has run.
 */

const $ = (id) => document.getElementById(id);
const bar = $('bar');
const barFrame = $('bar-frame');
const surface = $('bar-surface');
const visibleBarRect = () => surface.getBoundingClientRect();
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
let askMarkOf = undefined; // the assistant whose mark Ask shows (null: the sparkle)
const statusEl = $('status');
const timeEl = $('time');
const speakerBtn = $('speaker');
const speakerTip = speakerBtn.getAttribute('aria-label');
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
  if (s === 'idle' && state.closing) return 'stopping'; // the last recording's file is still being closed: no start is accepted yet
  if (s === 'idle' && state.blocked) return 'blocked';
  if (s === 'idle' && !state.signedIn) return 'signedout';
  if (s === 'idle' && countdown) return 'counting';
  return ['idle', 'signin', 'starting', 'recording', 'paused', 'stopping'].includes(s) ? s : 'idle';
}

function spokenTime(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const units = [[Math.floor(seconds / 3600), 'hour'], [Math.floor(seconds / 60) % 60, 'minute'], [seconds % 60, 'second']];
  return units.filter(([n]) => n).map(([n, unit]) => n + ' ' + unit + (n === 1 ? '' : 's')).join(' ') || '0 seconds';
}

// The side docks already pin the correct edge. At the centre, compensate for
// half of Stop's growth so the left edge stays put as the contents widen.
let stopGrowth = 0;
function resetStopGrowth() {
  stopGrowth = 0;
}

function adjustStopGrowth(delta) {
  if (!delta || barFrame.dataset.h !== 'center') return;
  stopGrowth += delta;
}

function updateStopText(text, badge, live) {
  // Tabular seconds tick in place. Only a different digit count or badge changes the layout.
  const resizing = timeEl.textContent.length !== text.length || leftEl.textContent !== badge;
  const before = resizing && live ? stopBtn.getBoundingClientRect() : null;
  // The words, tooltip and accessible name change immediately. Blank space
  // after the digits still belongs to Stop until the pointer leaves.
  const hold = before && (changing || pointerOnBar() || press?.el === stopBtn);
  if (timeEl.textContent !== text) timeEl.textContent = text;
  if (leftEl.textContent !== badge) leftEl.textContent = badge;
  leftEl.hidden = !badge;
  if (!before) return;
  const after = stopBtn.getBoundingClientRect().width;
  if (hold && after < before.width) {
    heldStop = before;
    stopBtn.style.width = layoutUnit(before.width) + 'px';
  } else adjustStopGrowth(after - before.width);
}

function renderStop(v, now) {
  const starting = v === 'starting';
  if (starting && lastView !== v) startingSince = now;
  const status = { stopping: 'Saving', signin: 'Signing in', blocked: 'Add credits' }[v] || '';
  if (statusEl.textContent !== status) statusEl.textContent = status;
  statusEl.hidden = !status;
  stopBtn.hidden = !starting && !inRecording(state);
  const wasLive = lastView === 'recording' || lastView === 'paused';
  if (wasLive && !inRecording(state)) resetStopGrowth();
  if (stopBtn.hidden) return;

  const elapsed = state.elapsedMs + (state.running ? now - state.sentAt : 0);
  const text = starting ? (now - startingSince >= 10000 ? 'Still starting…' : 'Starting…') : clock(elapsed);
  const isLive = !starting;
  // The last five minutes before the recording stops by itself.
  const remaining = isLive && Number(state.limitMs) > 0 ? Number(state.limitMs) - elapsed : null;
  // The disk nearly full counts the same way, whichever ends first (capture 0.3.4's LOW_STORAGE estimate).
  const disk = isLive && Number.isFinite(state.storageLeftMs) && state.storageLeftMs !== null ? Number(state.storageLeftMs) - (state.running ? now - state.sentAt : 0) : null;
  const soonest = [remaining, disk].filter((x) => x !== null && x > 0).sort((a, b) => a - b)[0];
  const minutes = soonest !== undefined && (soonest <= 300000 || soonest === disk) ? Math.ceil(soonest / 60000) : 0;
  const badge = minutes ? minutes + ' min' : '';
  updateStopText(text, badge, isLive && wasLive);
  const key = (state.keys || {}).stop;
  const tip = starting ? 'Cancel' : 'Stop' + (badge ? ' · ' + badge + ' left' : '') + (key ? ': ' + key : '');
  const left = minutes ? ', ' + minutes + (minutes === 1 ? ' minute' : ' minutes') + ' left' : '';
  const name = starting ? 'Cancel starting' : 'Stop recording, ' + spokenTime(elapsed) + left;
  if (stopBtn.dataset.tip !== tip) stopBtn.dataset.tip = tip;
  if (stopBtn.getAttribute('aria-label') !== name) stopBtn.setAttribute('aria-label', name);
}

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
      return 'Reopen Sign-In Page';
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
  const askAvailable = isLive && (Number(state.askUntil) || 0) > now;
  const canAsk = frozenWidths ? bar.classList.contains('can-ask') : askAvailable;
  const cls = `bar state-${v}${canAsk ? ' can-ask' : ''}`;
  if (bar.className !== cls) bar.className = cls;
  // The words on Record: the count, then "Starting…", while it counts in, and still as it folds once the start begins.
  const label = v === 'counting' || v === 'starting' || v === 'recording' ? 'Starting…' : 'Record';
  if (recLabel.textContent !== label) recLabel.textContent = label;
  const n = v === 'counting' && countdown > 0 ? String(countdown) : '';
  if (recCount.textContent !== n) {
    recCount.textContent = n;
    if (n && !REDUCED.matches) recCount.animate([{ transform: 'scale(.6)' }, { transform: 'scale(1)' }], 350);
  }
  renderStop(v, now);
  // The record dot turns into the pause bars once it records (after Starting).
  if (v === 'recording' && (lastView === 'idle' || lastView === 'counting' || lastView === 'starting')) {
    mainBtn.classList.add('morphing');
    clearTimeout(morphTimer);
    morphTimer = setTimeout(() => mainBtn.classList.remove('morphing'), 600);
  }
  if (v !== 'recording') mainBtn.classList.remove('morphing');
  lastView = v;
  setTip(mainBtn, mainTitle(v));
  // The assistant Ask opens: its mark in place of the sparkle once one is chosen, and its name in the tooltip.
  const askWith = state.askDefault === 'chatgpt' || state.askDefault === 'claude' ? state.askDefault : null;
  if (!frozenWidths && askMarkOf !== askWith) {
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
        ? (state.off || {}).me
          ? 'Microphone off for this call.'
          : 'Microphone muted. Click to unmute.'
        : state.micSilent
          ? 'Microphone is silent: check your sound input. Click to mute.'
          : 'Microphone on. Click to mute.'
  );
  chMe.setAttribute('aria-pressed', String(micOff));
  const spkOff = isLive && Boolean(muted.them);
  speakerBtn.inert = !spkOff;
  if (!frozenWidths) speakerBtn.hidden = !spkOff;
  if (spkOff) setTip(speakerBtn, (state.off || {}).them ? 'Their side is off for this call.' : speakerTip);
  else {
    delete speakerBtn.dataset.tip;
    speakerBtn.removeAttribute('aria-label');
  }
  expandBtn.classList.toggle('warning', spkOff);
  // The People button: during a call with speaker names, how many there are; it opens their list.
  const people = isLive && state.names ? state.people || [] : [];
  if (!frozenWidths) peopleBtn.hidden = people.length === 0;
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
  if (!frozenWidths) renderScreen(v);
  updateSpacer(speakerBtn, spkOff);
  updateSpacer(peopleBtn, people.length > 0);
  updateSpacer(askBtn, askAvailable);
  updateSpacer(chScreen, frozenWidths ? state.screen?.available : !chScreen.hidden);
  fitBar();
}
