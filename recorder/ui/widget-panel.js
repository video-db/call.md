'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): The live transcript, and the panel beyond it: messages and banner cards. */

// ------------------------------------------------------------ the panel

function wantedPanel() {
  return CAP.panelMode({ pill, flash });
}

// The banner's tile icons and which card shows which, with its title.
const TILE_GLYPHS = {
  toggle: 'toggleRight',
  clock: 'clock',
  user: 'user',
  card: 'creditCard',
  calendar: 'calendarBlank',
  window: 'appWindow',
  info: 'info',
  saved: 'playCircle',
  power: 'power',
  screen: 'monitor',
  mic: 'microphone',
  sparkle: 'sparkle',
};
function bannerOf(m) {
  // Its recording failed: the call page's words, never "Saved".
  if (m.kind === 'saved' && m.failed) return { tone: 'ask', icon: 'info', title: m.tag || m.text || '' };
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
  if (m.kind === 'during') return { tone: 'ask', icon: 'sparkle', title: m.tag || '' };
  if (m.kind === 'whatsnew') return { tone: 'ask', icon: 'sparkle', title: m.tag || (m.version ? `What’s new in ${m.version}` : 'What’s new') };
  if (String(m.kind || '').startsWith('window')) return { tone: 'q', icon: 'window', title: m.tag || 'Window' };
  return { tone: 'q', icon: 'info', title: m.tag || '' };
}

const READ_MS = 2000;
/** A message that stays is read out by a screen reader once, and not again when it comes back from behind another. */
function readOut(m) {
  msgBox.setAttribute('aria-live', m.stays && m.read ? 'off' : 'polite');
  if (!m.stays || m.read) return;
  setTimeout(() => {
    if (filledWith !== m) return; // covered before it was read
    m.read = true;
    msgBox.setAttribute('aria-live', 'off');
  }, READ_MS);
}

function fillMessage(m, { isPill }) {
  readOut(m); // before the words change
  panel.dataset.kind = m.kind || '';
  msgBox.querySelector('.wn-list')?.remove();
  msgBox.querySelector('.wn-foot')?.remove();
  // A question is a banner: an icon tile and a short title over its line (the coach keeps its own card); so are the
  // Saved card after Stop, a What's new card after an update, and a tip about Call.md (the grey info tile). Any other message that asks nothing is a toast.
  const takeDown = m.actions?.some(action => action.id === 'take-down');
  const isWhatsNew = !isPill && m.kind === 'whatsnew';
  const look = takeDown || (isPill && m.kind !== 'nudge') || m.kind === 'saved' || m.kind === 'tip' || isWhatsNew ? bannerOf(m) : null;
  panel.classList.toggle('toast', !isPill && !look);
  panel.classList.toggle('stays', m.stays === true); // a click does not close it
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
  const closeWord = isWhatsNew ? 'Dismiss' : takeDown ? 'Cancel' : (isPill && m.skipLabel) || (asks ? 'Skip' : 'Hide');
  msgClose.classList.toggle('skip', !isWhatsNew && asks);
  setTip(msgClose, closeWord);
  msgClose.setAttribute('aria-label', closeWord);
  const closeSpan = msgClose.querySelector('span');
  if (closeSpan) closeSpan.textContent = closeWord;
  const wasBanner = msgBox.classList.contains('banner');
  msgBox.classList.toggle('banner', Boolean(look));
  panel.classList.toggle('banner', Boolean(look));
  const title = look ? look.title : m.tag || '';
  const line = look && (look.titleIsText || m.text === title) ? '' : m.text || '';
  if (look) {
    msgTile.className = `msg-tile tone-${look.tone}`;
    if (msgTile.dataset.icon !== look.icon) {
      const svg = icon(TILE_GLYPHS[look.icon] || 'info', 'auto');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      msgTile.replaceChildren(svg);
      msgTile.dataset.icon = look.icon;
    }
    // Something new to say: the tile turns and the words rise in (not on every render of the same question).
    const said = `${title}|${line}|${m.version || ''}`;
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
  msgBox.classList.toggle('stack', !isWhatsNew && actionChars > 0 && m.kind !== 'following' && !m.inline && (look ? line.length + title.length / 2 + 2 * actionChars > 74 : Boolean(m.closable) || String(m.text || '').length + 2 * actionChars > 100));
  msgBox.querySelector('.howto')?.remove();
  if (isWhatsNew) {
    msgActions.replaceChildren();
    const list = document.createElement('div');
    list.className = 'wn-list';
    for (const item of m.items || []) {
      const row = document.createElement('div');
      row.className = 'wn-row';
      const copy = document.createElement('div');
      copy.className = 'wn-row-copy';
      const name = document.createElement('b');
      name.textContent = item.title;
      copy.append(name);
      if (item.body) {
        const body = document.createElement('span');
        body.textContent = item.body;
        copy.append(body);
      }
      const see = document.createElement('button');
      see.type = 'button';
      see.className = 'primary wn-see';
      see.dataset.target = item.target;
      see.textContent = 'See it';
      see.addEventListener('click', (e) => {
        e.stopPropagation();
        messageAction(m, 'see-it', e, item.target);
      });
      row.append(copy, see);
      list.append(row);
    }
    const foot = document.createElement('div');
    foot.className = 'wn-foot';
    const notes = document.createElement('button');
    notes.type = 'button';
    notes.className = 'wn-notes';
    notes.textContent = 'Release notes';
    notes.addEventListener('click', (e) => {
      e.stopPropagation();
      messageAction(m, 'notes', e);
    });
    const done = document.createElement('button');
    done.type = 'button';
    done.className = 'wn-done';
    done.textContent = 'Done';
    done.addEventListener('click', (e) => {
      e.stopPropagation();
      messageAction(m, 'done', e);
    });
    foot.append(notes, done);
    msgBox.append(list, foot);
    return;
  }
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
function messageAction(m, id, event, target) {
  // A What's new bar card action: main handles opening/pulsing and marking seen, and the card goes at once.
  if (m.kind === 'whatsnew') {
    send({ type: 'whatsnew-action', act: id, version: m.version || null, ...(target ? { target } : {}) });
    CAP.dismissMessage(messages);
    render();
    return;
  }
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
    send({ type: 'page-action', id, meeting: m.meeting, ...(id === 'copy-page' && m.pageOffer ? { pageOffer: m.pageOffer } : {}) });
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

/*
 * A one-time What's new card on the bar: main.js marks it shown only after a visible idle frame where the card's
 * own content (message, highlight list and footer) has finished morphing and settled at full opacity, rechecking
 * on the next frame that it is still the same uncovered card before sending.
 */
let whatsNewCard = null;
let whatsNewPending = null;
let whatsNewShowFrame = 0;
function whatsNewElementSettled(el) {
  if (!el || el.hidden) return false;
  if (typeof getComputedStyle === 'function') {
    const cs = getComputedStyle(el);
    if (cs && cs.opacity !== undefined) {
      const op = parseFloat(cs.opacity);
      if (!Number.isFinite(op) || op < 0.99) return false;
    }
  }
  if (typeof el.getAnimations === 'function') {
    const busy = el.getAnimations().some((a) => a.playState === 'running' && (a.transitionProperty === 'opacity' || a.animationName === 'words-in' || a.animationName === 'pop-in'));
    if (busy) return false;
  }
  return true;
}
function whatsNewContentVisible() {
  if (panel.hidden || !panel.classList.contains('show') || panel.classList.contains('changing-side') || panel.classList.contains('morphing') || panel.classList.contains('pop-more') || panel.classList.contains('pop-back')) {
    return false;
  }
  const list = msgBox && typeof msgBox.querySelector === 'function' ? msgBox.querySelector('.wn-list') : null;
  if (!list) return false;
  const foot = msgBox.querySelector('.wn-foot');
  return whatsNewElementSettled(panel) && whatsNewElementSettled(msgBox) && whatsNewElementSettled(list) && (!foot || whatsNewElementSettled(foot));
}
function whatsNewCardVisible(card) {
  if (!card || card.kind !== 'whatsnew' || !card.version) return false;
  if (flash !== card || panelMode !== 'flash' || pill) return false;
  if (typeof moreOpen !== 'undefined' && moreOpen) return false;
  if (state.visible === false || (state.status && state.status !== 'idle')) return false;
  if (typeof countdown === 'number' && countdown > 0) return false;
  return whatsNewContentVisible();
}
function clearPendingWhatsNewShow() {
  if (whatsNewShowFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(whatsNewShowFrame);
  whatsNewShowFrame = 0;
  whatsNewPending = null;
}
function whatsNewCardSync() {
  if (whatsNewCard && flash !== whatsNewCard) {
    send({ type: 'whatsnew-gone', version: whatsNewCard.version, ...(whatsNewCard.offerId ? { offerId: whatsNewCard.offerId } : {}) });
    whatsNewCard = null;
  }
  if (whatsNewPending && !whatsNewCardVisible(whatsNewPending)) clearPendingWhatsNewShow();
  if (!whatsNewCard && !whatsNewPending && whatsNewCardVisible(flash)) {
    const candidate = flash;
    const version = candidate.version;
    const offerId = candidate.offerId || null;
    whatsNewPending = candidate;
    whatsNewShowFrame = requestAnimationFrame(() => {
      whatsNewShowFrame = 0;
      if (whatsNewPending !== candidate) return;
      whatsNewPending = null;
      if (whatsNewCard || !whatsNewCardVisible(candidate)) return;
      if (candidate.version !== version || (candidate.offerId || null) !== offerId) return;
      whatsNewCard = candidate;
      send({ type: 'whatsnew-shown', version, ...(offerId ? { offerId } : {}) });
    });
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
      if (REDUCED.matches) {
        txBox.classList.add('show');
        if (typeof alignTxIcons === 'function') alignTxIcons();
      } else {
        requestAnimationFrame(() => { if (txOn) txBox.classList.add('show'); });
      }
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
