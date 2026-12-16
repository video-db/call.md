'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): The window and display chooser in the panel. */

// ----------------------------------------------------------- the picker

const isPicker = (p) => Boolean(p && p.kind === 'window');
let choiceTimer;

function clearPickerTasks() {
  clearTimeout(choiceTimer);
  choiceTimer = null;
  clearTimeout(screenListTimer);
}

function sendPicker(message) {
  if (!isPicker(pill) || pill.pickerId !== pick.id || panelMode !== 'picker') return;
  if (message.cancel) {
    clearPickerTasks();
    pick.sent = true;
  }
  if (pick.id !== undefined) message.pickerId = pick.id;
  send(message);
}

/**
 * A new list (the picker opened, or Refresh): the search and the selection
 * stay where they still fit. The window on now is marked and selected first.
 */
function fillPicker(p) {
  // Open, visible windows only: minimized ones and those on other desktops are not listed, but the one on now is.
  const windows = PICK.listed(PICK.cleanWindows(p.windows), typeof p.current === 'string' ? p.current : null);
  // The same chooser again (its lists arrived, or Refresh): the tab, search and selection stay,
  // also when it opened with no windows yet, so a tab chosen while the lists load does not snap back.
  const same = isPicker(filledWith) && filledWith.mode === p.mode && filledWith.pickerId === p.pickerId;
  // A refresh must not reset the highlighted choice while it is waiting to be sent.
  if (same && choiceTimer) return;
  if (!same) clearPickerTasks();
  const kept = same && windows.some((w) => w.token === pick.selected) ? pick.selected : null;
  const current = typeof p.current === 'string' && windows.some((w) => w.token === p.current) ? p.current : null;
  pick = {
    id: p.pickerId,
    windows,
    mode: p.mode || 'start',
    displaysOnly: p.displaysOnly === true,
    current,
    currentLabel: typeof p.currentLabel === 'string' ? p.currentLabel : null,
    lastApp: typeof p.lastApp === 'string' ? p.lastApp : null,
    query: same ? pick.query : '',
    selected: kept || current || PICK.preselectCall(windows, p.lastApp),
    sent: false,
    // Before a recording: Audio only, Display (when the recorder lists displays) and Window.
    displays: Array.isArray(p.displays) ? p.displays.filter((d) => d && typeof d.id === 'string') : [],
    currentDisplay: typeof p.currentDisplay === 'string' ? p.currentDisplay : null,
    on: Boolean(p.offLabel),
    offLabel: typeof p.offLabel === 'string' && p.offLabel ? p.offLabel : null,
    // A macOS permission off: 'screen-capture' greys Display and Window; 'microphone' makes Audio only their side.
    missing: p.missing === 'screen-capture' || p.missing === 'microphone' ? p.missing : null,
    // During a call (the list the screen icon opens): the window is paused, and whether another can be chosen.
    paused: p.mode === 'call' && p.paused === true,
    canSwitch: p.mode !== 'call' || p.canSwitch !== false,
  };
  // During a call the chooser is the screen icon's compact list: no title, search, hint or Cancel (widget.html .picker.call).
  picker.classList.toggle('call', pick.mode === 'call');
  pickAudio.classList.toggle('quiet', pick.mode === 'call');
  const noScreen = pick.missing === 'screen-capture';
  // The tabs show from the first moment (the lists may still be coming), so the chooser does not jump when they arrive.
  pick.tabs = pick.mode === 'next' && (pick.displaysOnly || pick.displays.length > 0 || Boolean(p.loading) || noScreen);
  pick.loading = Boolean(p.loading);
  // The tab of what is chosen now: a display, a window, or audio only when nothing is.
  if (noScreen) pick.tab = 'audio';
  else if (same && pick.tabs && pickTab) pick.tab = pickTab;
  else if (pick.currentDisplay || p.tab === 'display') pick.tab = 'display';
  else pick.tab = pick.on && !pick.displaysOnly ? 'window' : 'audio';
  pick.display = pick.currentDisplay;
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
    if (displayPickerOpen()) scheduleScreenListClose();
    pickTabs.classList.add('still');
    void pickTabs.offsetWidth;
    pickTabs.classList.remove('still');
  }
}

/** One window's row: its picture once any window has one, the title with the app under it, and a detail at the right. */
function pickRow(w, title, detail, { disabled = false } = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'pick-row';
  b.setAttribute('role', 'option');
  b.setAttribute('aria-selected', String(w.token === pick.selected));
  b.classList.toggle('current', w.token === pick.current);
  b.dataset.token = w.token;
  b.title = `${w.app}: ${title}`;
  b.disabled = disabled;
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
  size.textContent = detail;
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
  return b;
}

// Preview images and refreshed lists replace buttons. Restore the same source, even if its position changed.
function replacePickerItems(list, items, key) {
  const active = document.activeElement;
  const focused = filledWith?.pickerId === pick.id && active?.parentElement === list && active.dataset[key];
  list.replaceChildren(...items);
  if (focused) items.find(item => item.dataset[key] === focused)?.focus({ preventScroll: true });
}

/**
 * During a call, the list the screen icon opens (ui/picker.js callList): "Windows", the window recorded now on top
 * marked Recording or Paused, the other open windows, and a quiet line at the foot that pauses the window or
 * records it again. A capture program that cannot switch lists only the current window, not clickable.
 */
function renderCallList() {
  const list = PICK.callList(pick.windows, { current: pick.current, paused: pick.paused, canSwitch: pick.canSwitch });
  const head = document.createElement('div');
  head.className = 'pick-app';
  head.textContent = list.heading;
  head.setAttribute('role', 'presentation');
  const rows = list.rows.map((r) => pickRow(r.window, PICK.rowText(r.window).title, r.status, { disabled: r.disabled }));
  replacePickerItems(pickList, [head, ...rows], 'token');
  pickList.hidden = false;
  pickEmpty.hidden = rows.length > 0;
  pickEmpty.textContent = pick.loading ? PICK.TEXT.looking : PICK.TEXT.empty;
  pickTabs.hidden = true;
  pickTiles.hidden = true;
  pickAudio.textContent = list.foot || '';
  pickAudio.hidden = !list.foot;
  pickAudio.disabled = pick.sent;
  pickActions.hidden = !list.foot;
}

function renderPickList({ reveal = false } = {}) {
  if (pick.mode === 'call') return renderCallList();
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
      const b = pickRow(w, title, g.call && !detail ? PICK.TEXT.call : detail);
      if (g.call && !detail) b.querySelector('.pick-size').classList.add('pick-call');
      rows.push(b);
    }
  }
  replacePickerItems(pickList, rows, 'token');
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
    pickTabs.classList.toggle('displays-only', pick.displaysOnly);
    pickTabs.dataset.tab = tab; // places the sliding chip (widget.html)
    for (const b of pickTabs.querySelectorAll('button')) {
      b.hidden = pick.displaysOnly && b.dataset.tab === 'window';
      b.querySelector('span').textContent = { audio: T.tabAudio, display: T.tabDisplay, window: T.tabWindow }[b.dataset.tab];
      b.setAttribute('aria-selected', String(b.dataset.tab === tab));
      // Without Screen & System Audio Recording, nothing on screen can be recorded: Display and Window are greyed.
      const greyed = pick.missing === 'screen-capture' && b.dataset.tab !== 'audio';
      b.disabled = greyed;
      if (greyed) b.title = T.needsScreen;
      else b.removeAttribute('title');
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
  const audioNote = pick.missing === 'screen-capture' ? T.audioMicOnly : pick.missing === 'microphone' ? T.audioTheirs : T.audioNote;
  const displayNote = pick.displays.some((d) => d.id === pick.display) ? T.displayNote : T.displayPickNote;
  pickHint.textContent = tab === 'display' ? displayNote : tab === 'audio' ? audioNote : T.note;
  // No confirm button: Audio only, a tile or a row chooses. With the tabs, × closes, so the buttons row goes.
  pickActions.hidden = pick.tabs;
  pickAudio.hidden = pick.tabs || !pick.offLabel;
  if (tab === 'display' && !pick.displays.length) {
    const wait = document.createElement('p');
    wait.className = 'pick-empty';
    wait.textContent = pick.loading ? PICK.TEXT.lookingDisplays : PICK.TEXT.noDisplays;
    pickTiles.replaceChildren(wait);
  } else if (tab === 'display') {
    replacePickerItems(
      pickTiles,
      pick.displays.map((d) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pick-tile';
        b.dataset.display = d.id;
        b.setAttribute('role', 'option');
        b.setAttribute('aria-selected', String(d.id === pick.display));
        const desk = document.createElement('span');
        desk.className = 'desk';
        // Its picture when there is one (main's lib/previews.js), with the number in a corner; else the number.
        const pic = !pick.displaysOnly && pics.displays[d.id];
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
      }),
      'display'
    );
  }
}

const PICK_ENTER_MS = 320; // a little over the .enter animation in widget.html
pickTabs.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  e.stopPropagation();
  if (b.dataset.tab !== pick.tab) {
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
  // Display and Window only show their lists. Audio only is itself a choice.
  if (pick.tab === 'audio') recordPicked();
});

/** Sends what was chosen. Choosing what is on already just closes the chooser (a start from Claude keeps waiting). */
function recordPicked() {
  if (pick.sent) return;
  const unchanged = () => {
    if (pick.mode === 'start') return;
    pick.sent = true;
    sendPicker({ type: 'window-pick', cancel: true });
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
    sendPicker(pick.on ? { type: 'window-pick', audioOnly: true } : { type: 'window-pick', cancel: true });
    return;
  }
  if (pick.mode === 'call') {
    // During a call the list keeps its order and goes at once: the icon names the window picked.
    if (!pick.windows.some((w) => w.token === pick.selected)) return;
    // The window recorded now changes nothing; the window paused, picked again, records again.
    if (pick.selected === pick.current && !pick.paused) return unchanged();
    pick.sent = true;
    sendPicker({ type: 'window-pick', token: pick.selected });
    return;
  }
  if (!PICK.visible(PICK.sections(pick.windows, { query: pick.query, lastApp: pick.lastApp })).some((w) => w.token === pick.selected)) return;
  if (pick.selected === pick.current) return unchanged();
  pick.sent = true;
  pick.current = pick.selected; // it lights in orange, as chosen
  renderPickList();
  chosenThen({ type: 'window-pick', token: pick.selected });
}

/** The choice lights for a moment (its tile or row in orange) before it goes and the chooser closes. */
function chosenThen(msg) {
  if (REDUCED.matches) return sendPicker(msg);
  const id = pick.id;
  clearTimeout(choiceTimer);
  choiceTimer = setTimeout(() => {
    choiceTimer = null;
    if (id === pick.id) sendPicker(msg);
  }, 300);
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
  }
});
// A refreshed source can disappear entirely, leaving focus on the document.
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || panelMode !== 'picker' || pick.displaysOnly) return;
  e.preventDefault();
  e.stopPropagation();
  if (!e.repeat) sendPicker({ type: 'window-pick', cancel: true });
}, true);
pickAudio.addEventListener('click', (e) => {
  e.stopPropagation();
  if (pick.sent) return;
  pick.sent = true;
  renderPickList();
  // During a call, the list's foot: Pause recording the window, or Record this window again while it is paused.
  sendPicker(pick.paused ? { type: 'window-pick', on: true } : { type: 'window-pick', audioOnly: true });
});
pickCancel.addEventListener('click', (e) => {
  e.stopPropagation();
  sendPicker({ type: 'window-pick', cancel: true });
});
pickClose.addEventListener('click', (e) => {
  e.stopPropagation();
  sendPicker({ type: 'window-pick', cancel: true });
});
pickRefresh.addEventListener('click', (e) => {
  e.stopPropagation();
  sendPicker({ type: 'window-refresh' });
});
