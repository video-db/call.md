'use strict';

/*
 * Floating controls: who is being captured, play or pause, stop, the timer,
 * and a panel above (or below) them for the live transcript, short messages
 * and questions. Click the round button to record, pause or resume; the
 * square button stops; right-click for the menu; drag the bar to move it.
 * Talks to the main process only through window.callmd.
 */

const $ = (id) => document.getElementById(id);
const bar = $('bar');
const mainBtn = $('main');
const aiBtn = $('ai-btn');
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
// The time chip holds the time and, while recording, what is off (bar B): icons drawn as elements, since the
// page's content policy loads no images.
const timeEl = Object.assign(document.createElement('span'), { className: 'tv' });
const flagsEl = Object.assign(document.createElement('span'), { className: 'tflags' });
let flagsKey = '';
const panel = $('panel');
const capsBox = $('caps');
const capCard = $('capcard');
let stacked = null; // 'caps' or 'listening' while a short message floats above the transcript's own card
const flow = $('flow');
const msgBox = $('msg');
const msgTag = $('msg-tag');
const msgText = $('msg-text');
const msgActions = $('msg-actions');
const msgClose = $('msg-close');
const chScreen = $('ch-screen');
const chMe = $('ch-me');
const peopleBtn = $('people-btn');
const peopleCount = $('people-count');
let moreView = 'menu'; // what the list above the bar shows: the ⋮ options, 'people' (the People button) or 'ai' (the AI button)
const screenName = $('screen-name');
// A text field (the window search, a name in People): the controls take the keyboard only once it is clicked.
let typingInto = null;
document.addEventListener('mousedown', (e) => {
  const field = e.target && e.target.closest ? e.target.closest('#pick-search, .pp-input') : null;
  if (!field || field.disabled) return;
  typingInto = field;
  send({ type: 'typing', ...(field.classList.contains('pp-input') ? { for: 'people' } : {}) });
}, true);
// Pointing at the screen button: the lists are fetched before the click (recorder.js warmScreen).
chScreen.addEventListener('mouseenter', () => send({ type: 'screen-warm' }));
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

const CAP = window.CallmdCaptions; // the caption strip's and the messages' rules, in captions.js
const ON_MAC = /Mac/.test(navigator.platform); // ⌘, and ⌘Q are macOS's; Windows has no such shortcuts for Call.md
// Windows-only styling (widget.html, html.win): its own font, scrollbars and smallest text size.
document.documentElement.classList.toggle('win', /Win/.test(navigator.platform));
const PICK = window.CallmdPicker; // the window picker's rules, in picker.js
const MARGIN = window.CallmdLayout ? window.CallmdLayout.MARGIN : 16;
const GAP = window.CallmdLayout ? window.CallmdLayout.GAP : 8;

let state = { status: 'idle', elapsedMs: 0, running: false, sentAt: Date.now(), signedIn: true, blocked: false, captions: true, keys: {}, muted: { me: false, them: false }, visible: true };
let pill = null; // a question with buttons: a reminder, "Meeting over?", sign-in
const messages = CAP.createMessages(); // short messages: coach tips, live-agent alerts, hints, shortcut tips
let flash = null; // the message showing now
let hovered = false; // the pointer is over the panel: its message waits
const caps = CAP.create(); // recent lines, unfinished words, "Listening…"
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
  const canAsk = (Number(state.askUntil) || 0) > now;
  const muted = state.muted || {};
  const isLive = v === 'recording' || v === 'paused';
  const cls = `bar glass state-${v}${canAsk ? ' can-ask' : ''}`;
  if (bar.className !== cls) bar.className = cls;
  // The words on Record: the count, then "Starting…", while it counts in.
  const label = v === 'counting' ? 'Starting…' : 'Record';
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
  const text = v === 'recording' || v === 'paused' ? time : v === 'starting' ? (now - startingSince > 10_000 ? 'Still starting…' : 'Starting…') : STATUS_TEXT[v] || '';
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
  setTip(askBtn, !askRoute ? `Ask about ${askAbout}` : askRoute.state === 'none' ? `Connect ${askRoute.name}` : `Ask ${askRoute.name} about ${askAbout}`);
  moreBtn.classList.toggle('open', moreOpen && moreView === 'menu');
  aiBtn.classList.toggle('open', moreOpen && moreView === 'ai');
  askBtn.classList.toggle('open', moreOpen && moreView === 'ask');
  aiBtn.setAttribute('aria-expanded', String(moreOpen && moreView === 'ai'));
  moreBtn.setAttribute('aria-expanded', String(moreOpen && moreView === 'menu'));
  // The microphone, on the bar: off is slashed (before a call or while it starts: the recording mutes it right after the start),
  // the ring while you speak, the amber dot when it hears nothing.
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
  // The screen button, before a call only (bar B), with what the next recording records as a badge. During a call the
  // ⋮ list has the screen (switching the window recorded).
  const screen = state.screen && state.screen.available && (v === 'idle' || v === 'counting' || v === 'signin') ? state.screen : null;
  chScreen.hidden = !screen;
  if (screen) {
    const said = PICK.iconText(screen);
    chScreen.classList.toggle('on', said.on);
    chScreen.classList.toggle('off', !said.on);
    chScreen.classList.toggle('suspended', said.on && said.away);
    chScreen.setAttribute('aria-pressed', String(said.on));
    setTip(chScreen, said.title);
    // What is recorded, by name beside its icon (a display or a window); nothing with audio only.
    const label = said.on && screen.label ? String(screen.label) : '';
    if (screenName.textContent !== label) widenSmoothly(chScreen, () => (screenName.textContent = label));
    chScreen.classList.toggle('is-display', Boolean(screen.display));
  }
}

// ------------------------------------------------------------ the panel

function wantedPanel(now) {
  return CAP.panelMode({ pill, flash, state, captions: caps, now });
}

function fillMessage(m, { isPill }) {
  panel.dataset.kind = m.kind || '';
  // A message that asks nothing is a toast; a question keeps the card.
  panel.classList.toggle('toast', !isPill);
  panel.dataset.tone = !isPill && m.warn ? 'warn' : '';
  panel.classList.remove('running');
  if (!isPill && m.ms) {
    panel.style.setProperty('--life', `${Math.max(0, m.left)}ms`);
    panel.style.setProperty('--from', String(Math.min(1, Math.max(0, m.left / m.ms))));
    void panel.offsetWidth; // restart the line for this message
    panel.classList.add('running');
  }
  msgClose.hidden = !m.closable;
  setTip(msgClose, 'Hide');
  msgTag.textContent = m.tag || '';
  msgTag.className = `tag ${m.kind || ''}`;
  msgTag.hidden = !m.tag;
  msgText.textContent = m.text || '';
  // A question that stops the recording if nobody answers counts down to it (fillMessage runs on every render).
  if (Number(m.stopsAt) > 0) {
    const left = Math.max(0, Math.ceil((m.stopsAt - Date.now()) / 1000));
    msgText.append(el('span', 'countdown', ` Stops in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}.`));
  }
  const actionChars = (m.actions || []).reduce((n, a) => n + String(a.label || '').length, 0);
  msgBox.classList.toggle('stack', actionChars > 0 && String(m.text || '').length + 2 * actionChars > 100);
  msgActions.replaceChildren(
    ...(m.actions || []).map((a) => {
      const b = document.createElement('button');
      b.type = 'button';
      // An assistant's button (the connect question) carries its mark, as everywhere else.
      if (a.mark && MARKS[a.mark]) b.insertAdjacentHTML('beforeend', MARKS[a.mark]);
      b.append(a.label);
      if (a.primary) b.className = 'primary';
      if (a.title) setTip(b, a.title);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isPill) send({ type: 'pill-action', id: a.id, slot: m.slot || null });
        else messageAction(m, a.id);
      });
      return b;
    })
  );
}

/**
 * A button on a short message. Copy on the recording notice: the main
 * process puts the line on the clipboard, then the card says "Copied" for a
 * moment and goes.
 */
function messageAction(m, id) {
  // Watch on "… is ready": the call's page, where the recording plays.
  if (id === 'open-review') {
    if (m.meeting) window.callmd.invoke('widget', { type: 'open-review', meeting: m.meeting }).catch(() => {});
    CAP.dismissMessage(messages);
    render();
    return;
  }
  if (id !== 'copy-notice') return;
  window.callmd
    .invoke('widget', { type: 'copy-notice' })
    .then((r) => {
      if (!r || !r.ok || flash !== m) return;
      CAP.doneMessage(messages, 'Copied');
      render();
    })
    .catch(() => {});
}

/**
 * The caption strip: the speaker's name stays, and the newest words of the
 * last two turns stay in view (older words scroll off the top). Words still
 * being spoken are grey. Each turn reads in its own direction (Arabic and
 * Hebrew right to left).
 */
// The words of the turn being spoken, as last drawn: only words after them are new (they rise and glow in).
let drawnTurn = { key: null, words: [], times: [] };
const CAPTION_LINES = 4; // lines in the transcript card (widget.html .caps height)
const CAPTION_LINE_PX = 22;
const WORD_STEP_MS = 150; // new words in a burst come in this far apart at most,
const WORD_MIN_MS = 60; // at least this far apart,
const WORD_BURST_MS = 1000; // and a burst is in within about a second, before the next one comes
const WORD_RISE_MS = 1100; // how long a word's rise and glow lasts (widget.html word-glow)

// Speaker names: when a person's label changes ("Speaker B" to "Ana"), the name
// rises in for a moment; the strip is redrawn often, so the animation carries on from where it was.
const NAME_RISE_MS = 1600;
const shownLabels = new Map();
const risingSince = new Map();

/** What the speaker column says for a turn, and its classes. */
function whoOf(turn) {
  if (turn.src === 'me') return { text: 'You', cls: 'me' };
  if (!turn.labelled || !state.names) return { text: 'Them', cls: 'them' };
  if (!turn.who) return { text: '···', cls: 'them wait', title: 'Still being said' };
  const p = (state.people || []).find((x) => x.key === turn.who);
  return { text: p ? p.label : 'Speaker', cls: `them s${p ? p.shade : 0}`, title: p ? p.label : '' };
}

function turnElement(turn, cls, { animate = false } = {}) {
  const el = document.createElement('div');
  el.className = `turn ${cls}`;
  const who = document.createElement('span');
  const said = whoOf(turn);
  who.className = `who ${said.cls}`;
  who.textContent = said.text;
  if (said.title) who.title = said.title;
  if (turn.who) {
    const before = shownLabels.get(turn.who);
    if (before !== undefined && before !== said.text) risingSince.set(turn.who, Date.now());
    shownLabels.set(turn.who, said.text);
    const since = risingSince.get(turn.who);
    if (since && Date.now() - since < NAME_RISE_MS) {
      who.classList.add('named');
      who.style.animationDelay = `-${Date.now() - since}ms`;
    }
  }
  const say = document.createElement('div');
  say.className = 'say';
  const body = document.createElement('div');
  body.dir = 'auto';
  if (!animate) {
    for (const part of turn.parts) {
      const span = document.createElement('span');
      if (part.interim) span.className = 'interim';
      span.textContent = `${part.text} `;
      body.append(span);
    }
  } else {
    // Rise and glow: each word its own span; those past what was drawn before are new. A word
    // the transcript corrected counts as new from there on. VideoDB's pro model sends unfinished words in bursts
    // (about every 1.2 s, three or more at once), so new words each get their own moment, a reading pace apart,
    // and a redraw carries on the rise of words still rising.
    const key = turn.labelled ? `${turn.src}|u${turn.uid}` : turn.src;
    const words = [];
    for (const part of turn.parts) for (const w of String(part.text || '').split(/\s+/).filter(Boolean)) words.push({ w, interim: Boolean(part.interim) });
    const before = drawnTurn.key === key ? drawnTurn.words : [];
    const times = drawnTurn.key === key ? drawnTurn.times : [];
    // A correction: the words the transcript changed,
    // or a final line worded a little differently, change in place; the words around them keep their time, and
    // only words past the end of what was shown rise in. Before, every word after a change rose in again.
    const n = before.length;
    const m = words.length;
    let same = 0;
    while (same < n && same < m && before[same] === words[same].w) same += 1;
    let tail = 0;
    while (tail < n - same && tail < m - same && before[n - 1 - tail] === words[m - 1 - tail].w) tail += 1;
    const replaced = tail > 0 ? m - same - tail : Math.min(m - same, n - same);
    const now = Date.now();
    const fresh = m - same - tail - replaced;
    const step = fresh > 1 ? Math.max(WORD_MIN_MS, Math.min(WORD_STEP_MS, WORD_BURST_MS / fresh)) : 0;
    let next = Math.max(now, (times[same - 1] || 0) + step);
    const out = [];
    words.forEach(({ w, interim }, i) => {
      let at;
      if (i < same) at = times[i] || 0;
      else if (i >= m - tail) at = times[n - (m - i)] || 0;
      else if (i < same + replaced) at = 0; // changed in place: shown at once, still
      else {
        at = next;
        next += step;
      }
      out.push(at);
      const span = document.createElement('span');
      const rising = now - at < WORD_RISE_MS;
      span.className = `w${interim ? ' interim' : ''}${rising ? ' new' : ''}`;
      if (rising && at !== now) span.style.animationDelay = `${at - now}ms, ${at - now}ms`;
      span.textContent = w;
      body.append(span, ' ');
    });
    drawnTurn = { key, words: words.map((x) => x.w), times: out };
  }
  say.append(body);
  el.append(who, say);
  return { el, body };
}

/** "Listening…" after a start, resume or unmute, until the first words arrive. */
function fillListening() {
  if (!stacked) panel.dataset.kind = 'captions';
  const el = document.createElement('div');
  el.className = 'turn cur listening';
  const who = document.createElement('span');
  who.className = 'who';
  who.setAttribute('aria-hidden', 'true');
  const say = document.createElement('div');
  say.className = 'say';
  say.textContent = 'Listening…';
  el.append(who, say);
  flow.replaceChildren(el);
}

function fillCaptions() {
  if (!stacked) panel.dataset.kind = 'captions';
  panel.classList.toggle('names', Boolean(state.names));
  capCard.classList.toggle('names', Boolean(state.names));
  const turns = CAP.turns(caps);
  const cur = turns[turns.length - 1];
  if (!cur) {
    flow.replaceChildren();
    return;
  }
  // Four lines: the current speaker's newest words take up to three, earlier speakers one each,
  // newest first, older ones dimmer. Heights are layout heights, not scrollHeight: words rising in are moved by
  // a transform, which scrollHeight counts.
  const earlierTurns = turns.slice(-CAPTION_LINES, -1);
  const earlier = earlierTurns.map((t) => turnElement(t, 'prev'));
  const now = turnElement(cur, 'cur', { animate: true });
  flow.replaceChildren(...earlier.map((e) => e.el), now.el);
  const linesOf = (body) => Math.max(1, Math.round(body.offsetHeight / CAPTION_LINE_PX));
  const curLines = Math.min(earlier.length ? CAPTION_LINES - 1 : CAPTION_LINES, linesOf(now.body));
  now.el.style.setProperty('--lines', String(Math.max(1, curLines)));
  let left = CAPTION_LINES - curLines;
  for (let i = earlier.length - 1, age = 1; i >= 0; i -= 1, age += 1) {
    const e = earlier[i];
    if (left <= 0) {
      e.el.remove();
      continue;
    }
    e.el.style.setProperty('--lines', '1');
    e.el.style.opacity = String(Math.max(0.35, 0.7 - 0.12 * (age - 1)));
    left -= 1;
  }
  // A name once per run: a line from the person named on the line above leaves its name column empty.
  const shown = [...earlierTurns.map((t, i) => ({ t, e: earlier[i] })), { t: cur, e: now }].filter((x) => x.e.el.isConnected);
  let above = null;
  for (const { t, e } of shown) {
    const who = speakerOf(t);
    if (who && who === above) e.el.querySelector('.who').classList.add('again');
    above = who;
  }
}

/** Who a turn is from, for showing a name once per run: 'me', a person's key, 'them' unlabelled, or null while still being said. */
function speakerOf(turn) {
  if (turn.src === 'me') return 'me';
  if (!turn.labelled || !state.names) return 'them';
  return turn.who || null;
}

// ----------------------------------------------------------- the picker

const isPicker = (p) => Boolean(p && p.kind === 'window');

/**
 * A new list (the picker opened, or Refresh): the search and the selection
 * stay where they still fit. The window on now is marked and selected first.
 */
function fillPicker(p) {
  const windows = PICK.cleanWindows(p.windows);
  // The same chooser again (its lists arrived, or Refresh): the tab, search and selection stay,
  // also when it opened with no windows yet, so a tab chosen while the lists load does not snap back.
  const same = Boolean(filledWith && isPicker(filledWith) && filledWith.mode === p.mode);
  const kept = same && windows.some((w) => w.token === pick.selected) ? pick.selected : null;
  const current = typeof p.current === 'string' && windows.some((w) => w.token === p.current) ? p.current : null;
  pick = {
    windows,
    mode: p.mode || 'start',
    current,
    currentLabel: typeof p.currentLabel === 'string' ? p.currentLabel : null,
    lastApp: typeof p.lastApp === 'string' ? p.lastApp : null,
    query: same ? pick.query : '',
    selected: kept || current || PICK.preselectCall(windows, p.lastApp),
    sent: false,
    // Before a recording: Audio only, Display (when the recorder lists displays) and Window.
    displays: Array.isArray(p.displays) ? p.displays.filter((d) => d && typeof d.id === 'string') : [],
    currentDisplay: typeof p.currentDisplay === 'string' ? p.currentDisplay : null,
    defaultDisplay: typeof p.defaultDisplay === 'string' ? p.defaultDisplay : null,
    on: Boolean(p.offLabel),
    offLabel: typeof p.offLabel === 'string' && p.offLabel ? p.offLabel : null,
  };
  // The tabs show from the first moment (the lists may still be coming), so the chooser does not jump when they arrive.
  pick.tabs = pick.mode === 'next' && (pick.displays.length > 0 || Boolean(p.loading));
  pick.loading = Boolean(p.loading);
  // The tab of what is chosen now: a display, a window, or audio only when nothing is.
  pick.tab = same && filledWith && pick.tabs && pickTab ? pickTab : pick.currentDisplay || p.tab === 'display' ? 'display' : pick.on ? 'window' : 'audio';
  const listed = (id) => (id && pick.displays.some((d) => d.id === id) ? id : null);
  pick.display = pick.currentDisplay || listed(pick.defaultDisplay) || (pick.displays[0] && pick.displays[0].id) || null;
  const T = PICK.TEXT;
  panel.dataset.kind = 'picker';
  pickTitle.textContent = p.text || T.heading;
  pickNote.textContent = p.note || '';
  pickNote.hidden = !p.note;
  pickSearch.placeholder = T.search;
  pickSearch.setAttribute('aria-label', T.search);
  if (!same) {
    // A chooser opening again waits for its own pictures; the same one back from a list over it (⋮, AI) keeps them,
    // since the main process sends pictures only with a new chooser.
    if (p !== picsFor) pics = { displays: {}, windows: {} };
    pickSearch.value = '';
    pickList.scrollTop = 0;
  }
  picsFor = p;
  pickHint.textContent = T.note;
  pickRefresh.textContent = T.refresh;
  pickCancel.textContent = T.cancel;
  // Audio only while a recording starts; Stop recording the screen while a window is on; nothing otherwise.
  pickAudio.textContent = p.offLabel || '';
  pickAudio.hidden = !p.offLabel;
  renderPickList({ reveal: true });
  // A chooser opening again starts with its chip under the tab, without sliding there.
  if (!same) {
    pickTabs.classList.add('still');
    void pickTabs.offsetWidth;
    pickTabs.classList.remove('still');
  }
}

function renderPickList({ reveal = false } = {}) {
  const groups = PICK.sections(pick.windows, { query: pick.query, lastApp: pick.lastApp });
  const rows = [];
  // Call windows first, then the others (ui/picker.js sections); each row names its app.
  for (const g of groups) {
    if (g.app) {
      const head = document.createElement('div');
      head.className = 'pick-app';
      head.textContent = g.app;
      head.setAttribute('role', 'presentation');
      rows.push(head);
    }
    for (const w of g.windows) {
      const { title, detail } = PICK.rowText(w, { current: w.token === pick.current ? pick.currentLabel : null });
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pick-row';
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', String(w.token === pick.selected));
      b.classList.toggle('current', w.token === pick.current);
      b.dataset.token = w.token;
      b.title = `${w.app}: ${title}`;
      const name = document.createElement('span');
      name.className = 'pick-win';
      name.dir = 'auto';
      name.textContent = title;
      const app = document.createElement('small');
      app.className = 'pick-of';
      app.dir = 'auto';
      app.textContent = w.app;
      name.append(app);
      const size = document.createElement('span');
      size.className = 'pick-size';
      size.textContent = g.call && !detail ? PICK.TEXT.call : detail;
      if (g.call && !detail) size.classList.add('pick-call');
      // A small picture of the window, once any window has one (rows keep one line-up).
      if (Object.keys(pics.windows).length) {
        const thumb = document.createElement('span');
        thumb.className = 'pick-thumb';
        if (pics.windows[w.token]) thumb.append(Object.assign(document.createElement('img'), { src: pics.windows[w.token], alt: '' }));
        b.append(thumb);
      }
      b.append(name, size);
      // One click chooses the window; the arrow keys and Enter do the same from the search box.
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        pick.selected = w.token;
        recordPicked();
      });
      rows.push(b);
    }
  }
  pickList.replaceChildren(...rows);
  const shown = PICK.visible(groups);
  pickEmpty.hidden = shown.length > 0;
  pickEmpty.textContent = pick.windows.length ? PICK.TEXT.noMatch : pick.loading ? PICK.TEXT.looking : PICK.TEXT.empty;
  pickList.hidden = shown.length === 0;
  pickAudio.disabled = pick.sent;
  renderTabs();
  if (reveal || shown.some((w) => w.token === pick.selected)) {
    const row = pickList.querySelector('.pick-row[aria-selected="true"]');
    // The first window of an app brings its app's name into view with it.
    const head = row && row.previousElementSibling && row.previousElementSibling.classList.contains('pick-app') ? row.previousElementSibling : null;
    if (head) head.scrollIntoView({ block: 'nearest' });
    if (row) row.scrollIntoView({ block: 'nearest' });
  }
}

let pickTab = null; // the chooser's tab, kept while its list is refreshed

/** The chooser's three tabs, and what each shows: nothing to pick (audio), display tiles, or the window list. */
function renderTabs() {
  const T = PICK.TEXT;
  pickTabs.hidden = !pick.tabs;
  const tab = pick.tabs ? pick.tab : 'window';
  pickTab = tab;
  if (pick.tabs) {
    pickTabs.dataset.tab = tab; // places the sliding chip (widget.html)
    for (const b of pickTabs.querySelectorAll('button')) {
      b.querySelector('span').textContent = { audio: T.tabAudio, display: T.tabDisplay, window: T.tabWindow }[b.dataset.tab];
      b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    }
  }
  const windows = tab === 'window';
  pickSearch.hidden = !windows;
  pickList.hidden = !windows || pickList.hidden;
  if (!windows) pickEmpty.hidden = true;
  pickTiles.hidden = tab !== 'display';
  pickRefresh.hidden = !windows;
  // × closes the chooser before or during a call; while a recording starts, Cancel says it calls the start off.
  pickClose.hidden = pick.mode === 'start';
  if (pick.tabs) pickTitle.textContent = T.withAudio;
  pickHint.textContent = tab === 'display' ? T.displayNote : tab === 'audio' ? T.audioNote : T.note;
  // No confirm button: a click on a tab, a tile or a row chooses. With the tabs, × closes, so the buttons row goes.
  pickActions.hidden = pick.tabs;
  pickAudio.hidden = pick.tabs || !pick.offLabel;
  if (tab === 'display' && !pick.displays.length) {
    const wait = document.createElement('p');
    wait.className = 'pick-empty';
    wait.textContent = pick.loading ? PICK.TEXT.lookingDisplays : PICK.TEXT.noDisplays;
    pickTiles.replaceChildren(wait);
  } else if (tab === 'display') {
    pickTiles.replaceChildren(
      ...pick.displays.map((d) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pick-tile';
        b.setAttribute('role', 'option');
        b.setAttribute('aria-selected', String(d.id === pick.display));
        const desk = document.createElement('span');
        desk.className = 'desk';
        // Its picture when there is one (main's lib/previews.js), with the number in a corner; else the number.
        const pic = pics.displays[d.id];
        if (pic && pic.image) {
          const img = document.createElement('img');
          img.src = pic.image;
          img.alt = '';
          desk.classList.add('shot');
          desk.append(img, Object.assign(document.createElement('i'), { textContent: String(d.index) }));
        } else desk.textContent = String(d.index);
        const name = document.createElement('b');
        name.textContent = d.name;
        const note = document.createElement('small');
        note.textContent = (pic && pic.size) || '\u00a0'; // the ✓ says which is chosen
        b.append(desk, name, note);
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          pick.display = d.id;
          recordPicked();
        });
        return b;
      })
    );
  }
}

const PICK_ENTER_MS = 320; // a little over the .enter animation in widget.html
pickTabs.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  e.stopPropagation();
  const changed = b.dataset.tab !== pick.tab;
  if (changed) {
    pick.tab = b.dataset.tab;
    resizeSmoothly(renderPickList);
    // The new tab's content fades in as the chip slides (widget.html .enter), once: the class goes after it.
    // A timer, not animationend, which never comes with reduced motion or a hidden element.
    for (const el of [pickTiles, pickSearch, pickList, pickHint]) {
      el.classList.remove('enter');
      void el.offsetWidth;
      el.classList.add('enter');
      clearTimeout(el.enterTimer);
      el.enterTimer = setTimeout(() => el.classList.remove('enter'), PICK_ENTER_MS);
    }
  }
  // Audio only has nothing more to pick: the tab chooses it. Display, from another tab, chooses the display a
  // recording would use (the remembered one, else the main one); another display is a click on its tile.
  if (pick.tab === 'audio') recordPicked();
  else if (changed && pick.tab === 'display' && pick.display && pick.display !== pick.currentDisplay) recordPicked();
});

/** Sends what was chosen. Choosing what is on already just closes the chooser (a start from Claude keeps waiting). */
function recordPicked() {
  if (pick.sent) return;
  const unchanged = () => {
    if (pick.mode === 'start') return;
    pick.sent = true;
    send({ type: 'window-pick', cancel: true });
  };
  if (pick.tabs && pick.tab === 'display') {
    if (!pick.display) return;
    if (pick.display === pick.currentDisplay) return unchanged();
    pick.sent = true;
    renderTabs();
    chosenThen({ type: 'window-pick', display: pick.display });
    return;
  }
  if (pick.tabs && pick.tab === 'audio') {
    pick.sent = true;
    // Something was chosen: it goes. Nothing was: the chooser just closes.
    send(pick.on ? { type: 'window-pick', audioOnly: true } : { type: 'window-pick', cancel: true });
    return;
  }
  const groups = PICK.sections(pick.windows, { query: pick.query, lastApp: pick.lastApp });
  if (!PICK.visible(groups).some((w) => w.token === pick.selected)) return;
  if (pick.selected === pick.current) return unchanged();
  pick.sent = true;
  pick.current = pick.selected; // it lights in orange, as chosen
  renderPickList();
  chosenThen({ type: 'window-pick', token: pick.selected });
}

/** The choice lights for a moment (its tile or row in orange) before it goes and the chooser closes. */
function chosenThen(msg) {
  if (REDUCED.matches) return send(msg);
  setTimeout(() => send(msg), 300);
  return undefined;
}

pickSearch.addEventListener('input', () => {
  pick.query = pickSearch.value;
  pick.selected = PICK.keepSelection(PICK.sections(pick.windows, { query: pick.query, lastApp: pick.lastApp }), pick.selected);
  renderPickList();
});
pickSearch.addEventListener('keydown', (e) => {
  const groups = PICK.sections(pick.windows, { query: pick.query, lastApp: pick.lastApp });
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    pick.selected = PICK.move(groups, pick.selected, e.key === 'ArrowDown' ? 1 : -1);
    renderPickList({ reveal: true });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    recordPicked();
  } else if (e.key === 'Escape' && !pickSearch.value && pick.mode !== 'start') {
    e.preventDefault();
    send({ type: 'window-pick', cancel: true });
  } else if (e.key === 'Escape' && pickSearch.value) {
    e.preventDefault();
    pickSearch.value = '';
    pick.query = '';
    renderPickList({ reveal: true });
  }
});
pickAudio.addEventListener('click', (e) => {
  e.stopPropagation();
  if (pick.sent) return;
  pick.sent = true;
  renderPickList();
  send({ type: 'window-pick', audioOnly: true });
});
pickCancel.addEventListener('click', (e) => {
  e.stopPropagation();
  // While a recording starts, Cancel calls it off; before or during a call, it leaves everything as it was.
  if (pick.mode === 'start') send({ type: 'pill-action', id: 'cancel', slot: pill ? pill.slot || null : null });
  else send({ type: 'window-pick', cancel: true });
});
pickClose.addEventListener('click', (e) => {
  e.stopPropagation();
  send({ type: 'window-pick', cancel: true });
});
pickRefresh.addEventListener('click', (e) => {
  e.stopPropagation();
  send({ type: 'window-refresh' });
});


// ------------------------------------------------------------ setup cards
//
// Connect, Permissions and Ready (main.js setupPill): the step dots, a line
// and its explanation, a row per permission, and one row of buttons.

const isSetup = (p) => Boolean(p && p.kind === 'setup');
const ICONS = {
  mic: '<rect x="8.5" y="2.5" width="7" height="12" rx="3.5"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3.5"/>',
  screen: '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20h7M12 16.5V20"/>',
  // The Welcome card's lines (Lucide: circle-dot, text, sparkles).
  record: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.5"/>',
  transcript: '<path d="M4 6h16M4 12h10M4 18h13"/>',
  assistant: '<path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0L14.06 8.5a2 2 0 0 0 1.44 1.44l6.14 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z"/>',
};


/** Two buttons side by side, one per assistant: its mark and its name; its state in the tooltip. */
function choiceButtons(list) {
  const box = el('div', 'su-choices');
  for (const c of list) {
    const b = el('button', `su-choice${c.done ? ' done' : ''}`);
    b.type = 'button';
    if (c.sub) b.title = c.sub;
    b.insertAdjacentHTML('beforeend', MARKS[c.mark] || '');
    b.append(el('b', '', c.title));
    if (c.done) b.append(el('span', 'su-tick', '✓'));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      c.onClick();
    });
    box.append(b);
  }
  return box;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function setupButton(a) {
  const b = el('button', `btn${a.primary ? ' primary' : ''}${a.quiet ? ' quiet' : ''}`, a.label);
  b.type = 'button';
  b.disabled = Boolean(a.disabled);
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    send({ type: 'pill-action', id: a.id, slot: 'setup' });
    return null;
  });
  return b;
}

// The last setup card closes by itself (autoClose ms), as Done did; never while the pointer rests on the panel.
let setupAuto = null; // { text, at }
setInterval(() => {
  if (!setupAuto) return;
  if (!isSetup(pill) || pill.text !== setupAuto.text) {
    setupAuto = null;
    return;
  }
  const now = Date.now();
  // Only while the card itself shows: the chooser, the ⋮ list or a message over it, or the pointer on it, hold it.
  const showing = !panel.hidden && !setupBox.hidden && !moreOpen;
  if (hovered || !showing) setupAuto.at = Math.max(setupAuto.at, now + 2000);
  else if (now >= setupAuto.at) {
    setupAuto = null;
    send({ type: 'pill-action', id: 'setup-done', slot: 'setup' });
  }
}, 250);

function fillSetup(p) {
  if (!(Number(p.autoClose) > 0)) setupAuto = null;
  else if (!setupAuto || setupAuto.text !== p.text) setupAuto = { text: p.text, at: Date.now() + Number(p.autoClose) };
  if (!isSetup(p)) return;
  const nodes = [];
  const head = el('div', 'su-head');
  head.append(el('span', '', p.tag || 'Set up Call.md'));
  const dots = el('span', 'su-dots');
  const at = Number.isInteger(p.dot) ? p.dot : p.step;
  for (let i = 0; i < (p.steps || 3); i += 1) dots.append(el('i', i === at ? 'on' : i < at ? 'done' : ''));
  head.append(dots, el('span', 'su-gap'));
  if (p.closable) {
    // p.skip: the × skips this step (its word shows on hover) instead of closing setup.
    const x = el('button', p.skip ? 'close skip' : 'close');
    x.type = 'button';
    x.setAttribute('aria-label', p.skip ? 'Skip' : 'Close setup');
    if (!p.skip) setTip(x, 'Close setup');
    x.innerHTML = `${p.skip ? '<span>Skip</span>' : ''}<svg aria-hidden="true" focusable="false" viewBox="0 0 10 10"><path d="M2.5 2.5l5 5M7.5 2.5l-5 5"/></svg>`;
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      send({ type: 'pill-action', id: p.skip || 'dismiss', slot: 'setup' });
    });
    head.append(x);
  }
  nodes.push(head);
  if (p.text) {
    const t = el('div', 'su-text', p.text);
    if (p.sub) t.append(el('span', 'su-sub', p.sub));
    nodes.push(t);
  }
  if (Array.isArray(p.features) && p.features.length) {
    const list = el('div', 'su-feat');
    for (const f of p.features) {
      const row = el('div');
      row.innerHTML = `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24">${ICONS[f.icon] || ''}</svg>`;
      row.append(document.createTextNode(f.text));
      list.append(row);
    }
    nodes.push(list);
  }
  if (p.note) nodes.push(el('div', 'su-note', p.note));
  const actions = (p.actions || []).slice();
  // Two big buttons, one per assistant (Claude, ChatGPT): its name and where it opens.
  const inline = Boolean(p.actionsInline && Array.isArray(p.choices) && p.choices.length);
  if (Array.isArray(p.choices) && p.choices.length) {
    const box = choiceButtons(p.choices.map((c) => ({ ...c, onClick: () => send({ type: 'pill-action', id: c.id, slot: 'setup' }) })));
    if (inline) for (const a of p.actions || []) box.append(setupButton(a));
    nodes.push(box);
  }
  if (Array.isArray(p.rows) && p.rows.length) {
    const list = el('div', 'su-perms');
    for (const r of p.rows) {
      const row = el('div', `su-perm${r.done ? ' ok' : ''}`);
      const ic = el('span', 'su-ic');
      ic.innerHTML = `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24">${ICONS[r.id] || ICONS.screen}</svg>`;
      const t = el('span', 't', r.title);
      if (r.sub) t.append(el('small', '', r.sub));
      row.append(ic, t);
      if (r.done) row.append(el('span', 'su-check', '✓'));
      else if (r.action) row.append(setupButton(r.action));
      list.append(row);
    }
    nodes.push(list);
  }
  if (!inline && actions.length) {
    const row = el('div', 'su-row');
    for (const a of actions) {
      if (a.push || a.primary) row.append(el('span', 'su-gap'));
      row.append(setupButton(a));
    }
    // One gap only, before the first pushed button.
    const gaps = row.querySelectorAll('.su-gap');
    for (let i = 1; i < gaps.length; i += 1) gaps[i].remove();
    nodes.push(row);
  }
  if (p.link) {
    const a = el('button', 'su-link', p.link.label);
    a.type = 'button';
    a.addEventListener('click', (e) => {
      e.stopPropagation();
      send({ type: 'pill-action', id: p.link.id, slot: 'setup' });
    });
    nodes.push(a);
  }
  setupBox.replaceChildren(...nodes);
}

// ------------------------------------------------------- the options list

/*
 * The ⋯ list: how the controls behave, a few switches, and the
 * things people reach for without the menu bar icon. It closes with the ⋯ again, after any
 * action, when a question needs the panel, or a moment after the pointer leaves it.
 */
let moreOpen = false;
let moreKey = null;
let moreLeaveTimer = null;
let moreOver = null; // the question showing when the list opened
const MORE_LEAVE_MS = 1500;

function closeMore() {
  recentOpen = false;
  if (!moreOpen) return;
  // The list keeps its width while it fades (renderPanel drops it): narrowed here, it showed tall and thin as it went.
  if (renaming) {
    renaming = null;
    send({ type: 'typing-done' });
  }
  moreOpen = false;
  moreKey = null;
  render();
}

function moreItem(label, { cls = '', key = '', disabled = false, title = '', onClick } = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `mi${cls ? ` ${cls}` : ''}`;
  b.setAttribute('role', 'menuitem');
  const span = document.createElement('span');
  span.textContent = label;
  b.appendChild(span);
  if (key) {
    const k = document.createElement('span');
    k.className = 'k';
    k.textContent = key;
    b.appendChild(k);
  }
  if (title) setTitle(b, title);
  if (disabled) b.setAttribute('aria-disabled', 'true');
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!disabled && onClick) onClick();
  });
  return b;
}

function moreSwitch(label, on, key, { disabled = false, title = '' } = {}) {
  const b = moreItem(label, { disabled, title, onClick: () => send({ type: 'option', key, value: !on }) });
  b.setAttribute('role', 'menuitemcheckbox');
  b.setAttribute('aria-checked', String(Boolean(on)));
  const sw = document.createElement('span');
  sw.className = `sw${on ? ' on' : ''}`;
  b.appendChild(sw);
  return b;
}

function moreChoice(label, value, choices, key) {
  const row = document.createElement('div');
  row.className = 'mi row-label';
  const span = document.createElement('span');
  span.textContent = label;
  row.appendChild(span);
  const seg = document.createElement('span');
  seg.className = 'seg';
  for (const [v, text] of choices) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    if (v === value) b.className = 'sel';
    b.setAttribute('aria-pressed', String(v === value));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (v !== value) send({ type: 'option', key, value: v });
    });
    seg.appendChild(b);
  }
  row.appendChild(seg);
  return row;
}

/** The list opens at the right end of the bar, under the ⋮; other panels keep their place. */
function placeMore(open) {
  if (!open) {
    panel.style.removeProperty('--tx');
    applyLayout(place);
    return;
  }
  alignMoreRight();
}

/** Its right edge on the bar's: measured from the window's right, so the list's own width never matters. */
function alignMoreRight() {
  const b = bar.getBoundingClientRect();
  panel.style.setProperty('--tx', '0px');
  panel.style.left = 'auto';
  // Against a screen edge the window cannot grow to the bar's left: the list moves right as far as it must.
  // While its width eases, the width it is going to (measured mid-way, the list would slide as it widens).
  const eased = panel.classList.contains('morphing') && parseFloat(panel.style.width);
  const room = Math.max(0, window.innerWidth - (eased || panel.offsetWidth));
  panel.style.right = `${Math.min(room, Math.max(0, Math.round(window.innerWidth - b.right)))}px`;
}

const SVG_SPK = '<path d="M3.5 9h4l5-4.5v15l-5-4.5h-4z"/><path d="M16.5 8a5.5 5.5 0 0 1 0 8"/>';
const SVG_SCREEN = '<rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M3 9.5h18"/>';
const SVG_CHEV = '<path d="M6 9.5l6 6 6-6"/>';
const svg = (paths, cls = '') => `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"${cls ? ` class="${cls}"` : ''}>${paths}</svg>`;

/** The ⋮ list's first line: the screen as a pill. */
function moreSources() {
  const v = view();
  const isLive = v === 'recording' || v === 'paused';
  // The microphone is on the bar again and the computer's audio has no control: the line keeps
  // only the screen pill.
  const row = document.createElement('div');
  row.className = 'msrc';
  // The screen: what the next recording records (before a call), or during a call what is recorded, when a
  // window can be picked now (switch it, stop it, or pick one again after it closed). Dimmed while the
  // window shows the gray card, slashed while the screen is off.
  // Not before a call: the bar's own screen button chooses it then.
  const scr = state.screen && state.screen.available ? state.screen : null;
  // Windows (settings): shown whenever a display is recorded, a click opening Settings, Recording.
  if (scr && isLive && (scr.canPick || scr.settings)) {
    const said = PICK.iconText(scr);
    const p = document.createElement('button');
    p.type = 'button';
    p.className = `mscr${said.on ? ' on' : ' off'}${said.on && said.away ? ' away' : ''}`;
    p.setAttribute('aria-pressed', String(said.on));
    const label = document.createElement('span');
    label.textContent = !said.on ? 'Screen off' : scr.display ? `Display ${scr.display}` : `${scr.app || 'The'} window`;
    p.innerHTML = svg(SVG_SCREEN);
    p.appendChild(label);
    p.insertAdjacentHTML('beforeend', svg(SVG_CHEV, 'chev'));
    setTitle(p, said.title);
    p.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMore();
      send({ type: 'screen' });
    });
    row.appendChild(p);
  }
  return row.childElementCount ? row : null;
}

function moreHeading(text) {
  const h = document.createElement('div');
  h.className = 'mh';
  h.textContent = text;
  return h;
}

// The People panel: what the People button opens during a call. You first, then the others by
// how much they spoke (sorted when it opens, so rows do not jump); an initial in each person's shade, a pulse on
// whoever speaks now, each one's share of the talking, where the name came from, and a pencil to rename in place.
// A typed name is never changed by the AI.
const PEOPLE_SHOWN = 6;
const SPEAKING_MS = 2500; // a final line this recent from someone: they are speaking now
let renaming = null; // { key, draft }
let peopleOrder = []; // keys, in the order the panel showed them when it opened

function endRenaming(save) {
  const r = renaming;
  renaming = null;
  moreKey = null;
  send({ type: 'typing-done' });
  if (save && r) send({ type: 'speaker-name', key: r.key, name: r.draft });
  render();
}

/** Who speaks now: 'me', a person's key, or null. Lines still being said have no speaker, so it trails a line. */
function speakingNow(now = Date.now()) {
  if (CAP.speaking(caps, state, 'me', now) && caps.interim.me) return 'me';
  const last = caps.lines[caps.lines.length - 1];
  if (last && last.src === 'them' && last.who && now - caps.lastCaptionAt < SPEAKING_MS) return last.who;
  if (last && last.src === 'me' && now - caps.lastCaptionAt < SPEAKING_MS) return 'me';
  return null;
}

/** The order the panel shows: kept from when it opened, newcomers at the end. */
function orderedPeople(people) {
  const known = new Set(peopleOrder);
  for (const p of people) if (!known.has(p.key)) peopleOrder.push(p.key);
  const by = new Map(people.map((p) => [p.key, p]));
  return peopleOrder.map((k) => by.get(k)).filter(Boolean);
}

function sortPeopleNow() {
  peopleOrder = [...(state.people || [])].sort((a, b) => (b.sec || 0) - (a.sec || 0)).map((p) => p.key);
}

const PEN = '<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M14 6l4 4"/></svg>';

function personRow({ key, initial, cls, name, sub, share, speaking, editable, person }) {
  const row = document.createElement('div');
  row.className = `pp${speaking ? ' speaking' : ''}`;
  const av = document.createElement('span');
  av.className = `pp-av ${cls}`;
  av.textContent = initial;
  if (renaming && person && renaming.key === key) {
    const input = document.createElement('input');
    input.className = 'pp-input';
    input.type = 'text';
    input.maxLength = 40;
    input.placeholder = name;
    input.value = renaming.draft;
    input.setAttribute('aria-label', `Name for ${name}`);
    // The name there is selected, so typing replaces it.
    input.addEventListener('focus', () => input.select());
    input.addEventListener('input', () => {
      if (renaming) renaming.draft = input.value;
    });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') endRenaming(true);
      else if (e.key === 'Escape') endRenaming(false);
    });
    input.addEventListener('blur', () => setTimeout(() => renaming && renaming.key === key && document.activeElement !== input && endRenaming(false), 150));
    const hint = document.createElement('span');
    hint.className = 'pp-hint';
    hint.textContent = ON_MAC ? '↩' : 'Enter';
    row.append(av, input, hint);
    typingInto = input;
    return row;
  }
  const who = document.createElement('span');
  who.className = 'pp-who';
  const n = document.createElement('span');
  n.className = 'pp-name';
  const label = document.createElement('span');
  label.className = 'pp-label';
  label.textContent = name;
  n.appendChild(label);
  if (speaking) {
    const live = document.createElement('span');
    live.className = 'pp-live';
    live.textContent = 'Speaking';
    n.appendChild(live);
  }
  const s2 = document.createElement('span');
  s2.className = 'pp-sub';
  s2.textContent = sub;
  who.append(n, s2);
  const sh = document.createElement('span');
  sh.className = 'pp-share';
  sh.textContent = `${share}%`;
  const bar = document.createElement('span');
  bar.className = `pp-bar ${cls}`;
  const fill = document.createElement('i');
  fill.style.width = `${Math.max(share > 0 ? 3 : 0, share)}%`;
  bar.appendChild(fill);
  sh.appendChild(bar);
  row.append(av, who, sh);
  const pen = document.createElement('button');
  pen.type = 'button';
  pen.className = 'pp-pen';
  if (editable) {
    pen.innerHTML = PEN;
    pen.setAttribute('aria-label', person && person.name ? `Rename ${name}` : `Name ${name}`);
    setTitle(pen, person && person.name ? `Type another name for ${name}` : `Type a name for ${name}`);
    pen.addEventListener('click', (e) => {
      e.stopPropagation();
      renaming = { key, draft: (person && person.name) || '' };
      moreKey = null;
      render();
      send({ type: 'typing', for: 'people' });
    });
  } else pen.disabled = true;
  row.appendChild(pen);
  return row;
}

function morePeople(now = Date.now()) {
  const people = orderedPeople(state.people || []);
  const me = Math.max(0, Number(state.talkMe) || 0);
  const total = me + people.reduce((n, p) => n + (p.sec || 0), 0);
  const pct = (sec) => (total > 0 ? Math.round((100 * sec) / total) : 0);
  const speaking = speakingNow(now);
  const box = document.createElement('div');
  box.className = 'ppl-panel';
  const head = document.createElement('div');
  head.className = 'pp-head';
  const title = document.createElement('span');
  title.textContent = 'People on this call';
  const meta = document.createElement('small');
  const mins = Math.max(1, Math.round((Number(state.elapsedMs) || 0) / 60_000));
  meta.textContent = `${people.length + 1} · ${mins} min`;
  head.append(title, meta);
  box.appendChild(head);
  box.appendChild(personRow({ key: 'me', initial: 'Y', cls: 'you', name: 'You', sub: 'Your microphone', share: pct(me), speaking: speaking === 'me', editable: false }));
  const shown = people.slice(0, PEOPLE_SHOWN);
  for (const p of shown) {
    const sub = p.by === 'you' ? 'Named by you' : p.quote ? `From \u201c${p.quote}\u201d` : 'Listening for a name';
    box.appendChild(personRow({ key: p.key, initial: String(p.label || '?').replace(/^Speaker\s+/, '').charAt(0).toUpperCase(), cls: `s${p.shade}`, name: p.label, sub, share: pct(p.sec || 0), speaking: speaking === p.key, editable: true, person: p }));
  }
  const rest = people.length - shown.length;
  const foot = document.createElement('div');
  foot.className = 'pp-foot';
  foot.textContent = rest > 0 ? `and ${rest} more, who spoke less` : 'Names come from what was said. Click the pencil to fix one.';
  box.append(Object.assign(document.createElement('div'), { className: 'ms' }), foot);
  return box;
}

function fillMore() {
  const o = state.options || {};
  const isLive = view() === 'recording' || view() === 'paused';
  // The People panel draws again as people speak, but not while a name is being typed (the field would go).
  const peopleKey = moreView !== 'people' ? null : renaming ? ['renaming', renaming.key] : [state.people, Math.round(Number(state.talkMe) || 0), speakingNow(), Math.round((Number(state.elapsedMs) || 0) / 60_000)];
  const key = JSON.stringify([moreView, recentOpen ? recentList : null, o, view(), state.assistants, state.askDefault, state.signedIn, state.muted, state.nextMuted, Boolean(state.micSilent), state.screen, peopleKey]);
  if (key === moreKey) return;
  moreKey = key;
  panel.classList.toggle('people-view', moreView === 'people');
  // Only the ⋮ list widens for Recent calls; the AI and Ask lists keep their own width.
  panel.classList.toggle('with-recent', recentOpen && moreView === 'menu');
  const sep = () => Object.assign(document.createElement('div'), { className: 'ms' });
  // The People button's list: the speaker list on its own, out of the ⋮ options.
  if (moreView === 'people') {
    moreBox.replaceChildren(morePeople());
    return;
  }
  const act = (id) => () => {
    send({ type: 'option-action', id });
    closeMore();
  };
  // Ask's list: the same two big buttons. Set up (or opened before): a new chat about this call; else Connect.
  if (moreView === 'ask') {
    const buttons = choiceButtons(
      (state.assistants || []).map((r) => ({
        title: r.name,
        mark: r.id,
        sub: r.state === 'none' ? `Connect ${r.name} first` : r.state === 'setup' ? `Connected. ${r.where}` : r.where,
        done: r.state === 'setup',
        onClick: act(r.state === 'none' ? `connect-${r.id}` : `ask-${r.id}`),
      }))
    );
    const live = Boolean(state.askLive);
    const foot = Object.assign(document.createElement('div'), { className: 'mfoot', textContent: live ? 'Each opens a new chat that follows this call live.' : 'Each opens a new chat about the last call.' });
    moreBox.replaceChildren(moreHeading(live ? 'Ask about this call' : 'Ask about the last call'), buttons, foot);
    return;
  }
  // The AI button's list: what helps during a call, and the coach's style in Settings.
  if (moreView === 'ai') {
    moreBox.replaceChildren(
      moreHeading('During calls'),
      moreSwitch('Coaching tips', o.coaching !== false, 'coaching'),
      moreSwitch('Live transcript', o.captions !== false, 'captions'),
      sep(),
      moreItem('Coaching style…', { onClick: act('coach') })
    );
    return;
  }
  const sources = moreSources();
  const main = [
    ...aiRow(act, sep),
    ...(sources ? [sources, sep()] : []),
    moreHeading('Controls'),
    moreChoice('Show controls', o.show === 'recording' ? 'recording' : 'always', [['always', 'Always'], ['recording', 'Recording']], 'show'),
    moreSwitch('Show in screen shares', o.share === true, 'share'),
    moreSwitch('Open at login', o.openAtLogin === true, 'login', { disabled: o.loginAvailable === false, title: o.loginAvailable === false ? 'Works in the installed Call.md app' : '' }),
    sep(),
    moreItem('Recent calls', { cls: `recent-item${recentOpen ? ' on' : ''}`, key: '‹', onClick: () => (recentOpen ? closeRecent() : openRecent()) }),
    moreItem('Settings…', { key: ON_MAC ? '⌘,' : '', onClick: act('settings') }),
    sep(),
    moreItem('Send feedback…', { onClick: act('feedback') }),
    moreItem('About Call.md', { onClick: act('about') }),
    moreItem('Hide controls', { onClick: act('hide') }),
    moreItem('Quit Call.md', { cls: 'quit', key: ON_MAC ? '⌘Q' : '', onClick: act('quit') }),
  ];
  // Recent calls: a pane beside the list, which stays open; each call to its page, then All calls….
  if (!recentOpen) return moreBox.replaceChildren(...main);
  const run = (r) => () => {
    window.callmd.invoke('widget', { type: 'recent-run', action: r.action, id: r.id }).catch(() => {});
    panel.classList.add('chosen'); // a call's page opens: the list goes at once, without shrinking towards ⋮
    closeMore();
  };
  // Each call a small card: its name, and under it when and how long (or Processing). All calls… stays a row.
  const items = recentList.map((r) => {
    if (r.action !== 'review-meeting') return moreItem(CAP.recentRow(r.label), { disabled: !r.enabled || !r.action, onClick: run(r) });
    const { title, meta } = CAP.recentCard(r.label);
    const card = Object.assign(document.createElement('button'), { type: 'button', className: 'recent-card', title: r.label });
    card.append(Object.assign(document.createElement('b'), { textContent: title }), Object.assign(document.createElement('small'), { textContent: meta }));
    card.addEventListener('click', (e) => {
      e.stopPropagation();
      run(r)();
    });
    return card;
  });
  if (items.length > 1 && recentList[recentList.length - 1].action === 'all-calls') items.splice(items.length - 1, 0, sep());
  const pane = Object.assign(document.createElement('div'), { className: 'more-recent' });
  pane.append(moreHeading('Recent calls'), ...(items.length ? items : [moreItem('Looking for calls…', { disabled: true })]));
  const list = Object.assign(document.createElement('div'), { className: 'more-main' });
  list.append(...main);
  const cols = Object.assign(document.createElement('div'), { className: 'more-cols' });
  cols.append(pane, list);
  return moreBox.replaceChildren(cols);
}

/**
 * The ⋮ list's first row: Claude and ChatGPT. Until one is connected through Call.md, a button each to
 * connect it (the one clicked becomes Ask's default); once one is, one wide button that asks it.
 * The other assistant and other AI apps are in Settings, Ask.
 */
function aiRow(act, sep) {
  const routes = state.assistants || [];
  if (!state.signedIn || !routes.length) return [];
  const foot = (text) => Object.assign(document.createElement('div'), { className: 'mfoot', textContent: text });
  const using = state.askDefault && routes.find((r) => r.id === state.askDefault && r.state !== 'none');
  if (using) {
    const other = routes.find((r) => r.id !== using.id);
    const button = { title: `Ask ${using.name}`, mark: using.id, sub: using.where, onClick: act(`ask-${using.id}`) };
    return [moreHeading('Ask about your calls'), choiceButtons([button]), foot(`${other ? `${other.name} and other` : 'Other'} apps: Settings, Ask.`), sep()];
  }
  const buttons = routes.map((r) => ({ title: r.name, mark: r.id, sub: `Connect ${r.name}`, onClick: act(`connect-${r.id}`) }));
  return [moreHeading('Use your calls in'), choiceButtons(buttons), foot('Connect once; then Ask opens your call there.'), sep()];
}

// -------------------------------------------------------- the panel's motion

/*
 * When what the panel shows changes while it is on screen (a toast, a second toast, a question, setup, the
 * chooser), the panel changes size smoothly and the words cross-fade: a copy of what was there fades out over
 * it while the new content fades in. The ⋮ list grows from the ⋮ button instead (it sits at the bar's right
 * end, not the centre). The window already has room for all of it (main.js PANEL_ROOM), so nothing resizes
 * it. Reduce Motion: plain cuts.
 */
const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)');
const MORPH_MS = 260;
let contentKey = null;
let morphTimer2 = null;

function keyFor(mode) {
  // A question is the same question while its words count down; a toast is a new one when its words change.
  if (mode === 'msg') return `msg|${pill.kind || ''}|${pill.slot || ''}|${pill.tag || ''}`;
  if (mode === 'flash') return `flash|${flash.kind || ''}|${flash.tag || ''}|${flash.text || ''}`;
  if (mode === 'setup') return `setup|${pill && pill.step}`;
  return mode;
}

/** Before the panel changes: what to animate from, or null. */
function startMorph(mode) {
  const key = mode ? keyFor(mode) : null;
  const was = contentKey;
  contentKey = key;
  if (!mode || !was || key === was || REDUCED.matches || panel.hidden || !panel.classList.contains('show')) return null;
  if (mode === 'more' || was === 'more') {
    // A list over another card (or back): the old one fades where it was while the new one rises at its place,
    // rather than the panel jumping across.
    fadeCopy(panel);
    return { pop: mode === 'more' ? 'pop-more' : 'pop-back' };
  }
  const from = panel.getBoundingClientRect();
  const cs = getComputedStyle(panel);
  const ghost = document.createElement('div');
  ghost.className = 'ghost';
  ghost.setAttribute('aria-hidden', 'true');
  ghost.style.width = `${from.width}px`;
  ghost.style.height = `${from.height}px`;
  ghost.style.padding = cs.padding;
  for (const c of panel.children) if (!c.hidden && !c.classList.contains('ghost')) ghost.appendChild(c.cloneNode(true));
  for (const el of ghost.querySelectorAll('[id]')) el.removeAttribute('id');
  return { from, ghost };
}

/** A change to what the panel shows within one mode (a tab, a page, pictures): its size eases instead of jumping. */
function resizeSmoothly(change) {
  if (REDUCED.matches || panel.hidden || !panel.classList.contains('show') || panel.classList.contains('morphing')) return change();
  const from = panel.getBoundingClientRect();
  change();
  const to = panel.getBoundingClientRect();
  if (Math.abs(to.width - from.width) < 1 && Math.abs(to.height - from.height) < 1) return undefined;
  clearTimeout(morphTimer2);
  // The ⋮ list hangs from its right edge: its rows keep their final width there while the panel grows or shrinks.
  if (panel.classList.contains('more-open')) {
    const cs = getComputedStyle(panel);
    panel.style.setProperty('--more-w', `${panel.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)}px`);
  }
  // The old size goes back before .morphing adds the width transition: set in the same style change, the browser
  // eases towards the old size, the new one then cancels that, and the panel jumps instead of easing.
  panel.style.width = `${from.width}px`;
  panel.style.height = `${from.height}px`;
  void panel.offsetWidth;
  panel.classList.add('morphing');
  panel.style.width = `${to.width}px`;
  panel.style.height = `${to.height}px`;
  morphTimer2 = setTimeout(() => {
    panel.style.width = '';
    panel.style.height = '';
    panel.style.removeProperty('--more-w');
    panel.classList.remove('morphing');
  }, MORPH_MS);
  return undefined;
}

/** An element's width eases from what it was to what a change makes it (the screen button's name). */
function widenSmoothly(el, change) {
  const from = el.offsetWidth;
  change();
  if (REDUCED.matches || !from) return;
  el.style.width = '';
  const to = el.offsetWidth;
  if (Math.abs(to - from) < 1) return;
  el.style.width = `${from}px`;
  void el.offsetWidth;
  el.style.width = `${to}px`;
  clearTimeout(el.widenTimer);
  el.widenTimer = setTimeout(() => (el.style.width = ''), MORPH_MS);
}

/** After the panel changed: from the old size to the new one. */
function finishMorph(m) {
  if (!m) return;
  clearTimeout(morphTimer2);
  panel.classList.remove('pop-more', 'pop-back');
  if (m.pop) {
    // A size easing in the list (resizeSmoothly) stops here, so it must not leave its size behind.
    panel.classList.remove('morphing');
    panel.style.width = '';
    panel.style.height = '';
    void panel.offsetWidth; // restart the animation
    panel.classList.add(m.pop);
    morphTimer2 = setTimeout(() => panel.classList.remove(m.pop), MORPH_MS);
    return;
  }
  for (const g of panel.querySelectorAll(':scope > .ghost')) g.remove();
  panel.classList.remove('morphing');
  panel.style.width = '';
  panel.style.height = '';
  const to = panel.getBoundingClientRect();
  panel.appendChild(m.ghost);
  panel.style.width = `${m.from.width}px`;
  panel.style.height = `${m.from.height}px`;
  panel.classList.add('morphing', 'fresh');
  void panel.offsetWidth;
  panel.style.width = `${to.width}px`;
  panel.style.height = `${to.height}px`;
  panel.classList.remove('fresh');
  m.ghost.classList.add('gone');
  morphTimer2 = setTimeout(() => {
    m.ghost.remove();
    panel.style.width = '';
    panel.style.height = '';
    panel.classList.remove('morphing');
  }, MORPH_MS);
}

function renderPanel(now) {
  // The list shows over whatever the panel had (a question, setup, a toast) when it was opened; a new
  // question arriving closes it, and what was there comes back when it closes.
  if (moreOpen && pill && pill !== moreOver) moreOpen = false;
  const mode = moreOpen ? 'more' : isPicker(pill) ? 'picker' : isSetup(pill) ? 'setup' : wantedPanel(now);
  const stack = mode === 'flash' ? CAP.stackedStrip({ pill, flash, state, captions: caps, now }) : null;
  const restacking = Boolean(stack) !== Boolean(stacked);
  // The message that floated above the transcript fades where it was, before the panel changes.
  if (restacking && stacked && !panel.hidden) fadeCopy(panel);
  const morph = startMorph(mode);
  if (mode !== panelMode) {
    panelMode = mode;
    clearTimeout(panelHideTimer);
    filledWith = null;
    // Only a short message is a toast; the transcript, questions, setup and the chooser keep the card.
    if (mode !== 'flash') {
      panel.classList.remove('toast', 'running');
      panel.dataset.tone = '';
    }
    if (!mode) {
      panel.classList.remove('show');
      panelHideTimer = setTimeout(() => {
        panel.hidden = true;
        hovered = false;
      }, 170);
      return;
    }
    // Show first, then fill: the caption strip measures its lines.
    const strip = mode === 'caps' || mode === 'listening';
    capsBox.hidden = !strip;
    msgBox.hidden = strip || mode === 'picker' || mode === 'setup' || mode === 'more';
    moreBox.hidden = mode !== 'more';
    panel.classList.toggle('more-open', mode === 'more');
    panel.classList.remove('chosen');
    if (mode === 'more') moreKey = null;
    else panel.classList.remove('people-view', 'with-recent');
    picker.hidden = mode !== 'picker';
    setupBox.hidden = mode !== 'setup';
    panel.hidden = false;
    placeMore(mode === 'more'); // once it is on screen, so its width is known
    caps.dirty = true;
    requestAnimationFrame(() => panel.classList.add('show'));
  }
  if (mode === 'setup' && filledWith !== pill) {
    fillSetup(pill);
    filledWith = pill;
  } else if (mode === 'picker' && filledWith !== pill) {
    fillPicker(pill);
    filledWith = pill;
  } else if (mode === 'msg' && filledWith !== pill) {
    fillMessage(pill, { isPill: true });
    filledWith = pill;
  } else if (mode === 'more') {
    fillMore();
    alignMoreRight(); // the window may have changed size since it opened
  } else if (mode === 'flash' && filledWith !== flash) {
    fillMessage(flash, { isPill: false });
    filledWith = flash;
  } else if (mode === 'caps' && caps.dirty) {
    fillCaptions();
    caps.dirty = false;
  } else if (mode === 'listening' && caps.dirty) {
    fillListening();
    caps.dirty = false;
  }
  if (stack !== stacked) restack(stack);
  if (stacked && caps.dirty) {
    if (stacked === 'caps') fillCaptions();
    else fillListening();
    caps.dirty = false;
  }
  if (stacked) placeStack();
  // The message's entrance above the card is its own; the card does not morph into it.
  finishMorph(restacking || stacked ? null : morph);
}

/**
 * With the transcript showing, a short message floats just above it. The strip
 * moves into its own card in the panel's place, and the panel (the message) sits on top of that card.
 */
function restack(next) {
  const was = stacked;
  stacked = next;
  if (next && !was) {
    // The card takes the strip where the panel had it, so the words do not move; the message comes in above.
    capCard.appendChild(capsBox);
    capsBox.hidden = false;
    capCard.hidden = false;
    capCard.classList.add('show');
    applyLayout(place);
    caps.dirty = true;
    panel.classList.remove('show');
    requestAnimationFrame(() => panel.classList.add('show'));
  } else if (!next && was) {
    // The panel takes the transcript back in the card's place.
    panel.insertBefore(capsBox, panel.firstChild);
    capsBox.hidden = !(panelMode === 'caps' || panelMode === 'listening');
    capCard.classList.remove('show');
    capCard.hidden = true;
    applyLayout(place);
    caps.dirty = true;
  }
}

/** The message's place: the card's height and a gap further from the bar. */
function placeStack() {
  const barH = Math.ceil(bar.getBoundingClientRect().height) || 46;
  const cardH = Math.ceil(capCard.getBoundingClientRect().height);
  const offset = `${MARGIN + barH + GAP + cardH + GAP}px`;
  if (place.v === 'below') panel.style.top = offset;
  else panel.style.bottom = offset;
}

/** A copy of an element that fades out where it stands, while the original moves on. */
function fadeCopy(el) {
  if (REDUCED.matches) return;
  const r = el.getBoundingClientRect();
  const copy = el.cloneNode(true);
  for (const x of [copy, ...copy.querySelectorAll('[id]')]) x.removeAttribute('id');
  copy.classList.add('fade-copy');
  Object.assign(copy.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, bottom: 'auto', right: 'auto', transform: 'none' });
  document.body.appendChild(copy);
  requestAnimationFrame(() => {
    copy.style.opacity = '0';
    copy.style.transform = 'translateY(-4px)';
  });
  setTimeout(() => copy.remove(), 220);
}

function render() {
  const now = Date.now();
  // A message waits while a question covers it or the controls are hidden, and holds while the pointer is on it.
  flash = CAP.tickMessages(messages, now, { held: hovered && panelMode === 'flash', covered: Boolean(pill) || state.visible === false });
  renderBar(now);
  renderPanel(now);
  tipSync();
}

setInterval(render, 250);

// ------------------------------------------------------------- placement

/** Where the bar and the panel sit in the window (main.js works it out with layout.js). */
function applyLayout(l) {
  place = { ...place, ...l };
  const barH = Math.ceil(bar.getBoundingClientRect().height) || 46;
  const below = place.v === 'below';
  for (const [el, side, offset] of [
    [bar, place.barSide, MARGIN],
    [panel, panelSideFor(panel), MARGIN + barH + GAP],
    [capCard, panelSideFor(capCard), MARGIN + barH + GAP],
  ]) {
    el.dataset.h = place.h;
    el.style.left = place.h === 'center' ? '50%' : place.h === 'left' ? `${side}px` : 'auto';
    el.style.right = place.h === 'right' ? `${side}px` : 'auto';
    el.style.top = below ? `${offset}px` : 'auto';
    el.style.bottom = below ? 'auto' : `${offset}px`;
  }
  panel.classList.toggle('below', below);
  capCard.classList.toggle('below', below);
  // The room on this side of the bar (layout.js): a taller panel, such as the ⋮ list near the middle of a small
  // screen, scrolls inside it.
  if (Number(place.room) > 0) panel.style.setProperty('--room', `${place.room}px`);
  if (stacked) placeStack();
  // The ⋮ list keeps its place at the bar's right end through any new layout.
  if (panel.classList.contains('more-open')) alignMoreRight();
}

/**
 * Near a screen edge the window is pinned to that edge and the room kept for the panel is the transcript card's
 * width. A narrower panel (setup, a message) centres on the bar instead, sliding only as far as the window's edge needs.
 */
function panelSideFor(el) {
  if (place.h === 'center' || !(Number(place.panelCenter) > 0)) return place.panelSide;
  const w = el.offsetWidth || 0;
  return Math.round(Math.min(Math.max(place.panelCenter - w / 2, MARGIN), Math.max(MARGIN, window.innerWidth - MARGIN - w)));
}
applyLayout(place);
// Its width changes with what it shows: keep it centred on the bar near an edge (the ⋮ list keeps its own place).
const sideways = new ResizeObserver(() => {
  if (place.h === 'center') return;
  for (const el of [panel, capCard]) {
    if (el === panel && panel.classList.contains('more-open')) continue;
    const side = `${panelSideFor(el)}px`;
    if (place.h === 'left') el.style.left = side;
    else el.style.right = side;
  }
});
sideways.observe(panel);
sideways.observe(capCard);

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

window.callmd.on('widget', (msg) => {
  if (!msg) return;
  if (msg.type === 'state') {
    const before = state;
    state = { ...state, ...msg.state, sentAt: Date.now() };
    if (state.sounds) chime(before.status, state.status);
    // A recording started another way, or signed out, while Record counted in: the countdown stops.
    if (countdown && (state.status !== 'idle' || !state.signedIn)) {
      clearTimeout(countTimer);
      if (countdown > 0) endCountIn(); // past zero, the end was sent already
      countdown = 0;
    }
    CAP.applyState(caps, before, state, Date.now());
    // "Let people know you're recording" is only about a recording that runs.
    if (state.status !== 'recording' && state.status !== 'paused') CAP.dropMessages(messages, 'notice');
  } else if (msg.type === 'caption') {
    // A new caption replaces "Listening…"; the panel switches to the strip.
    if (CAP.addCaption(caps, msg.caption, Date.now()) && panelMode === 'listening') caps.dirty = true;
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
  } else if (msg.type === 'layout' && msg.layout) {
    applyLayout(msg.layout);
  }
  render();
});

// --------------------------------------------------------------- input

// Record counts in on its own button, as Record.md's: 3, 2, 1, then the recording starts, with the start tone
// when Settings, Sounds is on. A second click stops the countdown. The shortcut, Claude and the call card start at once.
const COUNT_MS = 800;
let countdown = 0;
let countTimer = null;
/** Main knows a count-in runs (Stop calls it off), so every way one ends tells it, also one that never counted. go: it reached zero. */
function endCountIn(go = false) {
  window.callmd.invoke('widget', { type: 'count-in', phase: 'end', ...(go ? { go: true } : {}) }).catch(() => {});
}
function stopCount() {
  clearTimeout(countTimer);
  countdown = 0;
  endCountIn();
  render();
}
function countIn() {
  countdown = 3;
  const tick = () => {
    countdown -= 1;
    if (countdown > 0) countTimer = setTimeout(tick, COUNT_MS);
    else {
      // Sent: "Starting…" stays (no flash back to Record) until the recorder's state moves on.
      countdown = -1;
      endCountIn(true);
      send({ type: 'main' });
      countTimer = setTimeout(stopCount, 4000);
    }
    render();
  };
  countTimer = setTimeout(tick, COUNT_MS);
  render();
}
mainBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (countdown > 0) return stopCount();
  if (countdown < 0) return; // already sent
  // The main process says first whether it can start (a missing permission opens the Permissions card instead).
  if (view() === 'idle') {
    window.callmd
      .invoke('widget', { type: 'count-in' })
      .then((r) => {
        if (!r || !r.ok) return;
        if (view() === 'idle' && !countdown) return countIn();
        // A recording started meanwhile: no countdown runs. One that runs already (a second click) keeps going.
        if (countdown <= 0) endCountIn();
      })
      .catch(() => {});
    return;
  }
  send({ type: 'main' });
});
stopBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  send({ type: 'stop' });
});
statusEl.addEventListener('click', (e) => {
  if (!statusEl.classList.contains('flagged')) return;
  e.stopPropagation();
  send({ type: 'mute', side: 'them' }); // the computer's audio, turned off another way, back on
});

chMe.addEventListener('click', (e) => {
  e.stopPropagation();
  // During a recording: mute or unmute. Before one, the count-in or the start: off or on for it (never refused, so never stuck).
  if (state.status !== 'stopping') send({ type: 'mute', side: 'me' });
});

peopleBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  recentOpen = false; // the Recent calls pane belongs to the ⋮ list
  const switching = moreOpen; // from one list to another: its size eases
  const showing = moreOpen && moreView === 'people';
  moreOpen = !showing;
  moreView = 'people';
  if (moreOpen) sortPeopleNow();
  moreOver = pill;
  moreKey = null;
  if (switching && moreOpen) resizeSmoothly(render);
  else render();
});

aiBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  recentOpen = false; // the Recent calls pane belongs to the ⋮ list
  const switching = moreOpen; // from one list to another: its size eases
  moreOpen = !(moreOpen && moreView === 'ai');
  moreView = 'ai';
  moreOver = pill;
  moreKey = null;
  if (switching && moreOpen) resizeSmoothly(render);
  else render();
});
hideBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  send({ type: 'option-action', id: 'hide' });
});

// Recent calls opens in a pane beside the ⋮ list on a click, and closes on a second click or with the list;
// the list itself stays open.
let recentList = [];
let recentOpen = false;
// The calls are asked for when the ⋮ list opens, so the pane opens with them: opening it on "Looking for calls…" and
// swapping the cards in while it widened made the first open flicker.
let recentFetch = null;
function loadRecent() {
  recentFetch = window.callmd
    .invoke('widget', { type: 'recent-calls' })
    .then((list) => {
      const next = Array.isArray(list) ? list : [];
      const changed = JSON.stringify(next) !== JSON.stringify(recentList);
      recentList = next;
      return changed;
    })
    .catch(() => false);
  return recentFetch;
}
function openRecent() {
  if (recentOpen) return;
  recentOpen = true;
  const ready = recentFetch || loadRecent();
  let shown = false;
  const show = () => {
    if (shown || !recentOpen) return;
    shown = true;
    moreKey = null;
    resizeSmoothly(render);
  };
  // At most a short wait: a slow answer opens the pane with what is known, and the cards follow.
  const timer = setTimeout(show, 400);
  ready.then((changed) => {
    clearTimeout(timer);
    if (!shown) return show();
    if (changed && recentOpen) {
      moreKey = null;
      resizeSmoothly(render);
    }
  });
}
function closeRecent() {
  if (!recentOpen) return;
  recentOpen = false;
  moreKey = null;
  resizeSmoothly(render);
}


moreBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  recentOpen = false; // the list opens without the Recent calls pane
  const switching = moreOpen; // from one list to another: its size eases
  moreOpen = !(moreOpen && moreView === 'menu');
  moreView = 'menu';
  if (moreOpen) loadRecent(); // ready before Recent calls is clicked
  moreOver = pill; // the card showing now stays behind the list
  moreKey = null;
  if (switching && moreOpen) resizeSmoothly(render);
  else render();
});
askBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  // One assistant chosen: Ask opens it at once (or its Connect, until set up). Settings, Ask changes which.
  const chosen = state.askDefault && (state.assistants || []).find((r) => r.id === state.askDefault);
  if (chosen) {
    send({ type: 'option-action', id: `${chosen.state === 'none' ? 'connect' : 'ask'}-${chosen.id}` });
    return;
  }
  recentOpen = false; // the Recent calls pane belongs to the ⋮ list
  const switching = moreOpen; // from one list to another: its size eases
  moreOpen = !(moreOpen && moreView === 'ask');
  moreView = 'ask';
  moreOver = pill;
  moreKey = null;
  if (switching && moreOpen) resizeSmoothly(render);
  else render();
});
// The x: on a question it hides it; on a message it goes (and on a shortcut tip, tips stop for good).
msgClose.addEventListener('click', (e) => {
  e.stopPropagation();
  if (panelMode === 'msg' && pill) {
    send({ type: 'pill-action', id: 'dismiss', slot: pill.slot || null });
    return;
  }
  CAP.dismissMessage(messages);
  render();
});
panel.addEventListener('pointerenter', () => {
  hovered = true;
  panel.classList.add('held');
});
panel.addEventListener('pointerleave', () => {
  hovered = false;
  panel.classList.remove('held');
  // The list goes a moment after the pointer leaves it (the window cannot see a click outside).
  if (moreOpen) {
    clearTimeout(moreLeaveTimer);
    moreLeaveTimer = setTimeout(() => {
      if (!hovered) closeMore();
    }, MORE_LEAVE_MS);
  }
});
panel.addEventListener('pointerenter', () => clearTimeout(moreLeaveTimer));
// Opened from the bar and never entered: the same moment after the pointer leaves the bar.
bar.addEventListener('pointerleave', () => {
  if (!moreOpen) return;
  clearTimeout(moreLeaveTimer);
  moreLeaveTimer = setTimeout(() => {
    if (!hovered) closeMore();
  }, MORE_LEAVE_MS);
});
bar.addEventListener('pointerenter', () => clearTimeout(moreLeaveTimer));
// A click on a toast closes it (its buttons, such as Copy, do their own thing).
panel.addEventListener('click', (e) => {
  if (panelMode !== 'flash' || !panel.classList.contains('toast')) return;
  if (e.target.closest('button')) return;
  CAP.dismissMessage(messages);
  render();
});

// The screen icon: the window picker, before or during a call (or why a window can't be added now).
chScreen.addEventListener('click', (e) => {
  e.stopPropagation();
  send({ type: 'screen' });
});

// Drag the bar or the panel with pointer capture; a press that barely moves is a click.
let press = null;
function onDown(e) {
  if (e.button !== 0 || e.target.closest('button, input, .pick-list')) return;
  e.currentTarget.setPointerCapture(e.pointerId);
  // Where the pointer is in the window, so the window follows it exactly.
  press = { el: e.currentTarget, x: e.screenX, y: e.screenY, offsetX: e.clientX, offsetY: e.clientY, moved: false };
}
function onMove(e) {
  if (!press) return;
  const dx = e.screenX - press.x;
  const dy = e.screenY - press.y;
  if (!press.moved && Math.hypot(dx, dy) < 4) return;
  if (!press.moved) send({ type: 'drag', phase: 'start' });
  press.moved = true;
  tipHide(true);
  send({ type: 'drag', phase: 'move', screenX: e.screenX, screenY: e.screenY, offsetX: press.offsetX, offsetY: press.offsetY });
}
function onUp(e) {
  if (!press) return;
  const { el, moved } = press;
  press = null;
  try {
    el.releasePointerCapture(e.pointerId);
  } catch {
    // already released
  }
  if (moved) send({ type: 'drag', phase: 'end' });
}
for (const el of [bar, panel]) {
  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    send({ type: 'menu' });
  });
}

// The window keeps room for its largest panel; where nothing shows, clicks pass through to the app behind.
// The main process makes the window take clicks only while the pointer is over the bar or an open panel.
let overControls = null;
let lastHitSent = 0;
let hoverEl = null;
// Hover, drawn from the pointer itself: while the window lets clicks through, :hover does not follow reliably.
function hoverTo(el) {
  if (el === hoverEl) return;
  if (hoverEl) hoverEl.classList.remove('is-hover');
  hoverEl = el;
  if (hoverEl) hoverEl.classList.add('is-hover');
}
function hitTest(e) {
  const t = e && e.target;
  hoverTo(t && t.closest ? t.closest('#bar button, #panel button, #panel .pick-row, #panel .pick-tile') : null);
  tipTo(t && t.closest ? t.closest('#bar [data-tip], #panel [data-tip]') : null);
  const over = Boolean(t && t.closest && (t.closest('#bar') || (!panel.hidden && t.closest('#panel'))));
  // Said again every half second while the pointer stays on the controls: the window can be put back to letting
  // clicks through behind our back (a Remote Desktop reconnect on Windows), and this puts it right.
  const now = Date.now();
  if (over === overControls && !(over && now - lastHitSent > 500)) return;
  overControls = over;
  lastHitSent = now;
  send({ type: 'hit', over });
}
document.addEventListener('mousemove', hitTest, { passive: true });
document.addEventListener('mouseleave', () => {
  hoverTo(null);
  tipTo(null);
  if (overControls === false) return;
  overControls = false;
  send({ type: 'hit', over: false });
});

// ------------------------------------------------------------- tooltips

/*
 * Call.md's own tooltips, in place of the system's `title` ones, which came late, in the
 * system's grey, and not always over a window that does not take the keyboard. One label for the whole window:
 * it shows what the control under the pointer carries in data-tip (setTip), the shortcut in a key chip, and
 * follows the pointer the way the hover highlight above does, so it works while clicks pass through and on
 * Windows, where the pointer's moves are forwarded. When it shows and where it goes are ui/tooltip.js's rules.
 * The rows inside the ⋮ list and the People list keep the system's tooltip: ours stays away while a list is open.
 */
const TIP = window.CallmdTooltip;
const tipEl = $('tip');
const tipTextEl = $('tip-text');
const tipKeysEl = $('tip-keys');
let tipOver = null; // the control with a tooltip that the pointer is on
let tipOn = null; // the control the tooltip shows for
let tipSaid = ''; // what it says, to draw it again only when that changes
let tipTimer = null;
let tipGoneAt = 0; // when the pointer left a showing tooltip: the next control's shows at once for a moment

/** What a control's tooltip says now: its name, and its shortcut when it has one. */
function tipFor(el) {
  return TIP.split(el.dataset.tip || '', Object.values(state.keys || {}));
}

/** No tooltip while the ⋮ list or the People list is open, while the bar is dragged, or once the controls hide. */
const tipBlocked = () => moreOpen || Boolean(press && press.moved) || state.visible === false;

/** The control is there to point at: on the page, and not folded away or in a panel that closed. */
const tipCanShow = (el) => Boolean(el && el.isConnected && el.dataset.tip && el.checkVisibility({ visibilityProperty: true }));

function tipPlace() {
  const { text, keys } = tipFor(tipOn);
  const said = `${text}|${keys}`;
  if (said !== tipSaid) {
    tipSaid = said;
    tipTextEl.textContent = text;
    tipKeysEl.textContent = keys;
    tipKeysEl.hidden = !keys;
  }
  // One line, as long as the window holds it; a longer sentence breaks into lines inside the window.
  const room = window.innerWidth - 2 * TIP.EDGE;
  tipEl.classList.remove('wrap');
  tipEl.style.width = '';
  if (tipEl.offsetWidth > room) {
    tipEl.classList.add('wrap');
    tipEl.style.width = `${room}px`;
  }
  const b = tipOn.getBoundingClientRect();
  const at = TIP.place({
    button: { left: b.left, top: b.top, width: b.width, height: b.height },
    tip: { width: tipEl.offsetWidth, height: tipEl.offsetHeight },
    win: { width: window.innerWidth, height: window.innerHeight },
    below: place.v === 'below',
  });
  tipEl.classList.toggle('below', at.side === 'below');
  tipEl.style.left = `${at.left}px`;
  tipEl.style.top = `${at.top}px`;
  tipEl.style.setProperty('--ax', `${at.arrow}px`);
}

/** atOnce: from one control to the next, it is simply there, with no second fade and rise. */
function tipShow(el, atOnce = false) {
  clearTimeout(tipTimer);
  if (tipBlocked() || !tipCanShow(el) || !tipFor(el).text) {
    tipHide(true);
    return;
  }
  tipOn = el;
  tipEl.classList.add('cut');
  tipPlace();
  if (!atOnce) {
    tipEl.classList.remove('show');
    void tipEl.offsetWidth; // it rises from its new place
    tipEl.classList.remove('cut');
  }
  tipEl.classList.add('show');
}

/** The tooltip goes: fading as the pointer leaves, or at once (a click, a drag, a list opening, the controls hiding). */
function tipHide(atOnce = false) {
  clearTimeout(tipTimer);
  if (atOnce) tipGoneAt = 0;
  else if (tipOn) tipGoneAt = Date.now();
  tipOn = null;
  tipEl.classList.toggle('cut', atOnce);
  tipEl.classList.remove('show');
}

/** The pointer is on another control, or on none. */
function tipTo(el) {
  if (el === tipOver) return;
  tipOver = el;
  clearTimeout(tipTimer);
  if (!el) {
    tipHide();
    return;
  }
  const wait = TIP.delay({ now: Date.now(), showing: Boolean(tipOn), goneAt: tipGoneAt });
  if (wait === 0) tipShow(el, true);
  else {
    tipHide();
    tipTimer = setTimeout(() => tipOver === el && tipShow(el), wait);
  }
}

/** After every redraw: the tooltip follows its control (new words, a new place), and goes when it may not show. */
function tipSync() {
  if (state.visible === false) tipOver = null; // hidden with the pointer on them: no leave is heard
  if (!tipOn) return;
  if (tipBlocked() || !tipCanShow(tipOn) || !tipFor(tipOn).text) tipHide(true);
  else tipPlace();
}

// A press on the controls: the tooltip goes at once, and stays away until the pointer comes back to the control.
for (const type of ['pointerdown', 'click']) document.addEventListener(type, () => tipHide(true), true);

// The main process sizes the window to the bar and the panel and keeps the bar in place.
let lastSize = '';
function reportSize() {
  const b = bar.getBoundingClientRect();
  const p = panel.hidden ? null : panel.getBoundingClientRect();
  // The ⋯ list hangs from the bar's right end, not its centre: a window centred on the bar needs
  // 2 × list − bar of width for a list wider than the bar to fit, or its left is cut off.
  const pw = p ? (panel.classList.contains('more-open') && p.width > b.width ? 2 * p.width - b.width : p.width) : 0;
  // With a message above the transcript's card, the panel's room holds both.
  const c = stacked && !capCard.hidden ? capCard.getBoundingClientRect() : null;
  const ph = p ? Math.ceil(p.height) + (c ? Math.ceil(c.height) + GAP : 0) : 0;
  const size = { type: 'size', bar: { width: Math.ceil(b.width), height: Math.ceil(b.height) }, panel: p ? { width: Math.ceil(Math.max(pw, c ? c.width : 0)), height: ph } : null };
  const key = JSON.stringify(size);
  if (key === lastSize) return;
  lastSize = key;
  send(size);
}
const sizes = new ResizeObserver(() => {
  reportSize();
  if (tipOn) tipSync(); // the bar's buttons slide as others fold in and out: the tooltip stays on its own
});
sizes.observe(bar);
sizes.observe(panel);
sizes.observe(capCard);

render();
reportSize();
send({ type: 'ready' });
