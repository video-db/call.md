'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): The live transcript, and the panel beyond it: messages and banner cards. */

// ------------------------------------------------------------ the panel

function wantedPanel() {
  return CAP.panelMode({ pill, flash });
}

// The banner's tile icons (24 px grid, except the shared bar icons), and which card shows which, with its title.
const TILE_ICONS = {
  toggle: '<rect x="2" y="6" width="20" height="12" rx="6"/><circle cx="16" cy="12" r="2.6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  card: '<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  window: '<rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M3 9.5h18"/>',
  bot: '<line x1="12" y1="3.6" x2="12" y2="6.6"/><rect x="4" y="7" width="16" height="12" rx="4"/><path d="M9.3 12.2v2.2M14.7 12.2v2.2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6v.1"/>',
  saved: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l5.5-3.5z"/>',
  power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
};
function bannerOf(m) {
  if (m.kind === 'saved') return { tone: 'ok', icon: 'saved', title: m.tag || 'Saved' };
  const reopen = Array.isArray(m.actions) && m.actions.some((a) => a.id === 'restart');
  if (m.kind === 'permission' || m.kind === 'side') {
    const mic = m.permission === 'microphone';
    return { tone: 'ask', icon: reopen ? 'toggle' : mic ? 'mic' : 'screen', title: mic ? 'Microphone' : m.permission === 'both' ? 'Permissions' : 'Screen & System Audio' };
  }
  if (m.kind === 'end' || m.kind === 'limit') return { tone: 'q', icon: 'clock', title: m.text || '', titleIsText: true };
  if (m.kind === 'signin') return { tone: 'q', icon: 'user', title: m.tag || 'VideoDB' };
  if (m.kind === 'credits') return { tone: 'ask', icon: 'card', title: m.tag || 'Credits' };
  if (m.kind === 'reminder') return { tone: 'q', icon: 'calendar', title: m.tag || 'Upcoming call' };
  if (m.kind === 'quit' || m.kind === 'quit-now') return { tone: m.kind === 'quit' ? 'ask' : 'q', icon: 'power', title: m.tag || '' };
  if (m.kind === 'during') return { tone: 'ask', icon: 'bot', title: m.tag || '' };
  if (String(m.kind || '').startsWith('window')) return { tone: 'q', icon: 'window', title: m.tag || 'Window' };
  return { tone: 'q', icon: 'info', title: m.tag || '' };
}

function fillMessage(m, { isPill }) {
  panel.dataset.kind = m.kind || '';
  // A question is a banner: an icon tile and a short title over its line (the coach keeps its own card); so are the
  // Saved card after Stop and a tip about Call.md (the grey info tile). Any other message that asks nothing is a toast.
  const takeDown = m.actions?.some(action => action.id === 'take-down');
  const look = takeDown || (isPill && m.kind !== 'nudge') || m.kind === 'saved' || m.kind === 'tip' ? bannerOf(m) : null;
  panel.classList.toggle('toast', !isPill && !look);
  panel.dataset.tone = !isPill && m.warn ? 'warn' : m.kind === 'following' ? 'ok' : '';
  panel.classList.remove('running');
  // A card that goes by itself drains a line along its foot: a message as its time runs, a question until endsAt.
  const left = isPill ? Number(m.endsAt) - Date.now() : m.left;
  panel.classList.toggle('timed', isPill && Number(m.endsAt) > 0);
  if (m.ms && (!isPill || Number(m.endsAt) > 0)) {
    panel.style.setProperty('--life', `${Math.max(0, left)}ms`);
    panel.style.setProperty('--from', String(Math.min(1, Math.max(0, left / m.ms))));
    void panel.offsetWidth; // restart the line for this message
    panel.classList.add('running');
  }
  msgClose.hidden = !m.closable;
  // On a card with buttons the × is its Skip (revealed on hover, as setup's), in the top-right corner.
  // m.skip: the × does that card action (Don't open, Not now, Skip), its word shown on hover: never a second button.
  const asks = isPill && (Boolean(m.skip) || Boolean(m.actions && m.actions.length));
  const closeWord = takeDown ? 'Cancel' : (isPill && m.skipLabel) || (asks ? 'Skip' : 'Hide');
  msgClose.classList.toggle('skip', asks);
  setTip(msgClose, closeWord);
  msgClose.setAttribute('aria-label', closeWord);
  const closeSpan = msgClose.querySelector('span');
  if (closeSpan) closeSpan.textContent = closeWord;
  const wasBanner = msgBox.classList.contains('banner');
  msgBox.classList.toggle('banner', Boolean(look));
  panel.classList.toggle('banner', Boolean(look));
  const title = look ? look.title : m.tag || '';
  const line = look && look.titleIsText ? '' : m.text || '';
  if (look) {
    msgTile.className = `msg-tile tone-${look.tone}`;
    if (msgTile.dataset.icon !== look.icon) {
      const glyph = { screen: 'monitor', mic: 'microphone' }[look.icon];
      if (glyph) msgTile.replaceChildren(barIcons.draw(document.createElementNS('http://www.w3.org/2000/svg', 'svg'), glyph));
      else msgTile.innerHTML = `<svg viewBox="0 0 24 24">${TILE_ICONS[look.icon] || TILE_ICONS.info}</svg>`;
      msgTile.dataset.icon = look.icon;
    }
    // Something new to say: the tile turns and the words rise in (not on every render of the same question).
    const said = `${title}|${line}`;
    if (!wasBanner || msgBox.dataset.said !== said) {
      msgBox.classList.remove('fresh');
      void msgBox.offsetWidth;
      msgBox.classList.add('fresh');
      msgBox.dataset.said = said;
    }
  } else {
    msgBox.classList.remove('fresh');
    delete msgBox.dataset.said;
  }
  msgTag.textContent = title;
  msgTag.className = `tag ${m.kind || ''}`;
  msgTag.hidden = !title;
  // "Opening Claude in 4…": the number counts down in place (opensIn), so the words don't rise in again each second.
  if (Number(m.opensAt) > 0) msgTag.append(el('span', 'countdown', opensIn(m.opensAt)));
  msgText.textContent = line;
  // Fill the warning once. Only its clock changes while the question stays on screen.
  const remainingMs = Number(m.stopsAt) > 0 ? m.stopsAt - Date.now() : m.remainingMs;
  if (Number.isFinite(remainingMs)) msgText.append(el('span', 'countdown', stopsIn(remainingMs)));
  const actionChars = (m.actions || []).reduce((n, a) => n + String(a.label || '').length, 0);
  // Buttons get a row of their own below the words whenever the × is there too, so the × stays in the corner and
  // never sits beside a button; without the ×, a short question keeps its buttons on its line.
  // A banner keeps its buttons on its row unless the words would run past two lines; elsewhere, as before.
  // "Claude is following this call" is one line, its Show beside the words; so is Ask's notice (inline).
  msgBox.classList.toggle('stack', actionChars > 0 && m.kind !== 'following' && !m.inline && (look ? line.length + title.length / 2 + 2 * actionChars > 74 : Boolean(m.closable) || String(m.text || '').length + 2 * actionChars > 100));
  msgBox.querySelector('.howto')?.remove();
  const showMe = look && Array.isArray(m.actions) && m.actions.some((a) => a.id === 'restart') && m.kind === 'permission';
  msgActions.replaceChildren(
    ...(showMe ? [howtoButton(line, () => fillMessage(m, { isPill }), 'quiet')] : []),
    ...(m.actions || []).map((a) => {
      const b = document.createElement('button');
      b.type = 'button';
      // An assistant's button (the connect question) carries its mark, as everywhere else.
      if (a.mark && MARKS[a.mark]) b.insertAdjacentHTML('beforeend', MARKS[a.mark]);
      b.append(a.label);
      if (a.primary) b.className = 'primary';
      else if (a.quiet) b.className = 'quiet';
      if (a.title) setTip(b, a.title);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isPill) send({ type: 'pill-action', id: a.id, slot: m.slot || null, intent: m.intent });
        else messageAction(m, a.id, e);
      });
      return b;
    })
  );
  if (showMe && howtoOpen) msgBox.append(howtoPicture());
}

function opensIn(at, now = Date.now()) {
  return ` ${Math.max(1, Math.ceil((at - now) / 1000))}…`;
}
function stopsIn(remainingMs) {
  const left = Math.max(0, Math.ceil(remainingMs / 1000));
  return ` Stops in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}.`;
}
setInterval(() => {
  if (!pill || filledWith !== pill || panelMode !== 'msg') return;
  if (Number(pill.opensAt) > 0) {
    const n = msgTag.querySelector('.countdown');
    if (n) n.textContent = opensIn(pill.opensAt);
  }
  if (Number(pill.stopsAt) > 0) {
    const n = msgText.querySelector('.countdown');
    const text = stopsIn(pill.stopsAt - Date.now());
    if (n && n.textContent !== text) n.textContent = text;
  }
}, 250);

/**
 * A button on a short message. Copy on the recording notice: the main
 * process puts the line on the clipboard, then the card says "Copied" for a
 * moment and goes.
 */
function messageAction(m, id, event) {
  // A tip's button: main.js runs it (useTip), and the tip has done its job.
  if (m.kind === 'tip') {
    if (m.id) send({ type: 'tip-action', id: m.id, act: id, ...popOutIntent(id, event) });
    CAP.dismissMessage(messages);
    render();
    return;
  }
  // Show on "Claude is following this call": the assistant's app comes in front (main.js showDuring).
  if (id === 'during-show') {
    send({ type: 'during-show' });
    CAP.dismissMessage(messages);
    render();
    return;
  }
  if (id === 'copy-page' || id === 'take-down') {
    send({ type: 'page-action', id, meeting: m.meeting, pageOffer: m.pageOffer });
    CAP.dismissMessage(messages);
    render();
    return;
  }
  if (id === 'ask-settings') {
    send({ type: 'option-action', id: 'assistants' });
    CAP.dismissMessage(messages);
    render();
    return;
  }
  // Change in Settings on "Keep the bar full?" after Expand: Settings › General, at its switch.
  if (id === 'minimise-settings') {
    send({ type: 'option-action', id: 'minimise-settings' });
    CAP.dismissMessage(messages);
    render();
    return;
  }
  // Ask Claude on the Saved card: the connect card, about that call (main.js openConnectCard).
  if (id === 'saved-ask') {
    if (m.meeting) window.callmd.invoke('widget', { type: 'saved-ask', meeting: m.meeting }).catch(() => {});
    CAP.dismissMessage(messages);
    render();
    return;
  }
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

/*
 * A tip about Call.md on the panel: main.js counts a show once it is on screen (not when it was sent: a tip that never
 * got past the card before it is dropped), and holds every other tip until this one goes, however it goes.
 */
let tipCard = null;
function tipCardSync() {
  if (tipCard && flash !== tipCard) {
    send({ type: 'tip-gone', id: tipCard.id });
    tipCard = null;
  }
  if (!tipCard && flash && flash.kind === 'tip' && flash.id && panelMode === 'flash') {
    tipCard = flash;
    send({ type: 'tip-shown', id: flash.id });
  }
}

// ------------------------------------------------------- the live transcript

// A click on a line pins that moment (main.js pinMoment): the line gets its pin and the toast says when.
const txView = window.CallmdTxView.create(txBox, { onPin: (uid) => send({ type: 'pin', uid }), onSeen: (id) => seeTip(id) });

/** A coach tip was pointed at or clicked, on its card or its row: it no longer counts, here or in the side panel. */
function seeTip(id) {
  if (!CAP.seeTip(caps, id)) return;
  send({ type: 'tip-seen', id });
  render();
}
let txNoteShown = null;

const txGrip = $('tx-grip');
let txResize = null; // pointer, dimensions and any manual shrink requested while dragging
let txAsked = null; // the height the handle set, until the state brings it back from settings
let txWant = 0; // the height wanted, before the room on this side of the bar limits it (widget-start.js reportSize)

/**
 * The transcript's height: as last resized (remembered in settings), else about five lines; one line to 45% of the
 * screen, and never more than the room on its side of the bar.
 */
function txHeightNow() {
  if (txAsked !== null && state.txHeight === txAsked) txAsked = null;
  const asked = txResize ? txResize.h : txAsked !== null ? txAsked : state.txHeight;
  txWant = CAP.txHeight(asked, window.screen.height);
  const room = Number(place.room) > 0 ? Number(place.room) : txWant;
  return Math.max(Math.min(txWant, room), Math.min(CAP.txHeight(1, window.screen.height), room));
}

// Drag the handle on the transcript's far edge (its top above the bar, its bottom below it): one line to 45% of the
// screen. The height is remembered for the next call (main.js 'tx-height').
txGrip.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || txResize || !txOn || txBox.hidden) return;
  e.preventDefault();
  e.stopPropagation();
  try {
    txGrip.setPointerCapture(e.pointerId);
  } catch {
    // no such pointer (a synthetic press): the drag still follows it
  }
  const h = txBox.offsetHeight;
  txResize = { id: e.pointerId, y0: e.screenY, h0: h, h, minimise: false };
  txBox.classList.add('resizing');
  tipHide(true);
});
txGrip.addEventListener('pointermove', (e) => {
  if (txResize?.id !== e.pointerId) return;
  const dy = e.screenY - txResize.y0;
  txResize.h = CAP.txHeight(txResize.h0 + (place.v === 'below' ? dy : -dy), window.screen.height);
  render();
});
function endTxResize(e) {
  if (txResize?.id !== e.pointerId) return;
  const { h0, minimise } = txResize;
  const h = txOn && !txBox.hidden ? txBox.offsetHeight : null;
  txResize = null;
  try {
    txGrip.releasePointerCapture(e.pointerId);
  } catch {
    // already released
  }
  txBox.classList.remove('resizing');
  if (h > 0 && h !== h0) {
    txAsked = h;
    send({ type: 'tx-height', height: h });
  }
  settleTxResize(e, minimise);
  render();
}
txGrip.addEventListener('pointerup', endTxResize);
txGrip.addEventListener('pointercancel', endTxResize);
txGrip.addEventListener('lostpointercapture', e => {
  if (txResize?.id !== e.pointerId) return;
  pressedPointers.delete(e.pointerId);
  endTxResize(e);
});

// Preserve the input instant across renderer work, IPC and settings reads.
function popOutIntent(action, event) {
  if (action !== 'pop-out' || !event?.isTrusted || !(event.timeStamp > 0)) return {};
  const { timeOrigin } = performance;
  const now = performance.now();
  if (event.timeStamp > now || Math.abs(timeOrigin + now - Date.now()) > 2) return {};
  return { clickAt: timeOrigin + event.timeStamp };
}

// The corner button: the transcript pops out into its own side panel (sidepanel.js); its dock button brings it back.
$('tx-pop').addEventListener('click', (e) => {
  e.stopPropagation();
  tipHide(true);
  send({ type: 'tx-pop', ...popOutIntent('pop-out', e) });
});

/** The transcript's panel: shows while a recording runs or is paused, unless it is popped out; drawn again when its words change. */
function renderTx(now) {
  // peekRect includes the inline transcript so moving up to read it keeps the peek open.
  const on = CAP.txShown(state, caps) && !state.txPopped;
  const h = `${txHeightNow()}px`;
  if (txBox.style.height !== h) {
    txBox.style.height = h;
    txView.settle(); // the newest line stays in view as it grows or shrinks
  }
  if (on !== txOn) {
    txOn = on;
    txBox.inert = !on;
    clearTimeout(txBox.hideTimer);
    if (on) {
      txBox.hidden = false;
      caps.dirty = true;
      txView.reset();
      if (REDUCED.matches) txBox.classList.add('show');
      else requestAnimationFrame(() => { if (txOn) txBox.classList.add('show'); });
    } else {
      txBox.classList.remove('show');
      if (REDUCED.matches) txBox.hidden = true;
      else txBox.hideTimer = setTimeout(() => { txBox.hidden = true; }, 170);
    }
    placeStack();
  }
  if (!on) return;
  const note = CAP.txNote(caps, state, now);
  if (!caps.dirty && note === txNoteShown) return;
  txBox.classList.toggle('names', Boolean(state.names));
  txView.draw({ groups: CAP.groups(caps, { names: Boolean(state.names), people: state.people || [] }), note });
  txNoteShown = note;
  caps.dirty = false;
}
