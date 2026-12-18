'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): The ⋯ options list, Recent Calls and the People view. */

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

// Keep the explanation available before the shared hover tooltip opens.
function menuHelp(row, id, text) {
  const help = el('span', '', text);
  help.id = 'more-help-' + id;
  help.hidden = true;
  row.append(help);
  row.classList.add('bar-help');
  row.setAttribute('aria-describedby', help.id);
  row.dataset.tip = text;
}

// The menu keeps its own weight even when a control moves off a low-density bar.
function menuGlyph(source) {
  const name = source.dataset.barIcon;
  return name ? icon(name, 'regular', source.cloneNode(false)) : source.cloneNode(true);
}

// Reuse the bar artwork when an action moves into the during-call group.
function barMenuItem(label, icon, { control, ...options }) {
  const row = moreItem(label, options);
  const glyph = menuGlyph(icon);
  glyph.style.removeProperty('display'); // Ask may show the selected assistant on the bar.
  glyph.classList.add('bar-icon');
  row.ariaLabel = label;
  row.prepend(glyph);
  if (control) {
    menuHelp(row, control.id, control.dataset.tip);
    if (control.dataset.tipSettle) row.dataset.tipSettle = control.dataset.tipSettle;
  }
  return row;
}

function moreItem(label, { cls = '', key = '', disabled = false, title = '', mark = '', onClick } = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `mi${cls ? ` ${cls}` : ''}`;
  b.setAttribute('role', 'menuitem');
  if (mark) b.insertAdjacentHTML('beforeend', MARKS[mark] || '');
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
    panel.style.left = panel.style.right = '';
    applyLayout(place);
    return;
  }
  alignMoreRight();
}

// Choose a side on the display, then slide only as far as the current
// animated width needs to fit inside the fixed transparent window.
function alignMoreRight() {
  const left = place.workLeft || 0;
  const right = Math.min(innerWidth, place.workRight || innerWidth);
  const width = panel.classList.contains('people-view') ? 346 : 300;
  const end = Math.min(right, Math.max(left + width, pixel(bar.getBoundingClientRect().right)));
  const start = end - width;
  const before = start - (place.areaLeft ?? left);
  const after = (place.areaRight ?? right) - end;
  const overlay = right - left < width + 260;
  const attachRight = !overlay && before < 260 && after > before;
  const chevron = moreBox.querySelector('.recent-item .k');
  const arrow = attachRight ? '›' : '‹';
  if (chevron && chevron.textContent !== arrow) chevron.textContent = arrow;
  // Clamp the painted frame first. A split and an overlay have different
  // natural widths, so discard the old inline target before measuring again.
  setLength(panel, '--more-limit', right - left);
  const retarget = panel.classList.contains('with-recent') && panel.classList.contains('morphing')
    && panel.classList.contains('recent-overlay') !== overlay;
  const from = retarget && panel.getBoundingClientRect();
  if (retarget) clearPanelSize();
  panel.classList.toggle('recent-right', attachRight);
  panel.classList.toggle('recent-overlay', overlay);
  if (retarget) easePanelSize(from);
  const span = parseFloat(getComputedStyle(panel).width);
  panel.style.left = attachRight ? Math.min(start, right - span) + 'px' : 'auto';
  panel.style.right = attachRight ? 'auto' : innerWidth - Math.max(end, left + span) + 'px';
}

const SVG_CHEV = '<path d="M6 9.5l6 6 6-6"/>';
const svg = (paths, cls = '') => `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"${cls ? ` class="${cls}"` : ''}>${paths}</svg>`;

/**
 * The ⋮ list's first line during a call, only where the bar's screen icon cannot help: nothing on screen is
 * recorded (the icon says Audio only and a click does nothing), yet a window can be put in now (a capture program
 * that switches, with the gray card running, or after the window closed). The pill opens the list of windows.
 */
function moreSources() {
  const v = view();
  const isLive = v === 'recording' || v === 'paused';
  const row = document.createElement('div');
  row.className = 'msrc';
  const scr = state.screen && state.screen.available ? state.screen : null;
  if (scr && isLive && scr.canPick && PICK.screenIcon(scr).kind === 'audio') {
    const p = document.createElement('button');
    p.type = 'button';
    p.className = 'mscr off';
    p.setAttribute('aria-pressed', 'false');
    const label = document.createElement('span');
    label.textContent = 'Screen off';
    p.append(menuGlyph(chScreen.querySelector('.ico-win')), label);
    p.insertAdjacentHTML('beforeend', svg(SVG_CHEV, 'chev'));
    setTitle(p, PICK.iconText(scr).title);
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

// Keep Back outside the scroll at every height. Spend spare space on a heading and
// extra fade padding only after two calls fit. Give the last complete row priority over actions.
let recentSizer;
function fitRecent(pane, back, heading, scroll, actions, all) {
  const fade = () => {
    scroll.classList.toggle('more-above', scroll.scrollTop > 1);
    scroll.classList.toggle('more-below', scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 1);
  };
  scroll.addEventListener('scroll', fade);
  const fit = () => {
    heading.hidden = false;
    const room = pane.clientHeight - back.offsetHeight;
    const row = Math.ceil(parseFloat(getComputedStyle(scroll.firstElementChild).height));
    const withAll = room - (all?.offsetHeight || 0);
    const list = withAll - actions.reduce((sum, el) => sum + el.offsetHeight, 0);
    const spare = list - 2 * row - heading.offsetHeight;
    heading.hidden = spare < 0;
    scroll.classList.toggle('faded', spare >= 32);
    const parent = list < row ? scroll : pane;
    for (const action of actions) {
      if (action.parentNode !== parent) parent.insertBefore(action, all?.parentNode === parent ? all : null);
    }
    if (all) {
      // In the smallest overlay even a button is taller than the viewport.
      // Centre the last label in the visible part of the button at scroll end.
      all.style.paddingTop = withAll < 0 ? -withAll + 'px' : '';
      const end = withAll < row ? scroll : pane;
      if (all.parentNode !== end) end.append(all);
    }
    fade();
  };
  recentSizer = new ResizeObserver(fit);
  recentSizer.observe(pane);
  recentSizer.observe(back);
  fit();
}

function fillMore() {
  const o = state.options || {};
  const isLive = view() === 'recording' || view() === 'paused';
  // The People panel draws again as people speak, but not while a name is being typed (the field would go).
  const peopleKey = moreView !== 'people' ? null : renaming ? ['renaming', renaming.key] : [state.people, Math.round(Number(state.talkMe) || 0), speakingNow(), Math.round((Number(state.elapsedMs) || 0) / 60_000)];
  const tipsKey = moreView === 'tips' ? caps.tips : null;
  const peopleInMenu = bar.hasAttribute('data-menu-people') && !peopleBtn.hidden ? peopleCount.textContent : '';
  const askInMenu = bar.hasAttribute('data-menu-ask') && bar.classList.contains('can-ask') && askBtn.dataset.tip;
  const screenInMenu = bar.hasAttribute('data-menu-screen') && screenSaid?.click && chScreen.dataset.tip;
  const key = JSON.stringify([askInMenu, screenInMenu, peopleInMenu, canMinimise(), state.keys?.minimise, moreView, recentOpen ? recentList : null, o, view(), state.assistants, state.askDefault, state.following, state.signedIn, state.muted, state.nextMuted, Boolean(state.micSilent), state.screen, peopleKey, tipsKey]);
  if (key === moreKey) return;
  moreKey = key;
  recentSizer?.disconnect();
  recentSizer = null;
  panel.classList.toggle('people-view', moreView === 'people');
  // Only the ⋮ list widens for Recent calls; the AI list keeps its own width.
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
  // Pointing at the coach button: its tips so far, newest first, each with its time; a click goes to its row.
  if (moreView === 'tips') {
    const tips = CAP.tipsNewestFirst(caps);
    moreBox.replaceChildren(
      moreHeading(`Coach · ${tips.length} ${tips.length === 1 ? 'tip' : 'tips'}`),
      ...tips.map((t) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `mi tli${t.seen ? '' : ' unseen'}`;
        b.setAttribute('role', 'menuitem');
        b.dataset.tid = String(t.id);
        const words = Object.assign(document.createElement('span'), { className: 'tlw', textContent: t.text });
        words.dir = 'auto';
        if (t.nice) words.append(' ', Object.assign(document.createElement('span'), { className: 'ok', textContent: '✓ Nice' }));
        b.append(Object.assign(document.createElement('span'), { className: 'tlt', textContent: CAP.atText(t.at) }), words);
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          goToTip(t.id);
        });
        return b;
      })
    );
    return;
  }
  // The AI button's list: what helps during a call, and the coach's style in Settings.
  if (moreView === 'ai') {
    moreBox.replaceChildren(
      moreHeading('During calls'),
      moreSwitch('Coaching tips', o.coaching !== false, 'coaching'),
      moreSwitch('Live transcript', o.captions !== false, 'captions'),
      sep(),
      moreItem('Coaching style', { onClick: act('coach') })
    );
    return;
  }
  const sources = moreSources();
  const top = [...aiRow(act), ...(sources ? [sources] : []), ...duringCallRow(o)];
  if (peopleInMenu) top.push(barMenuItem('People on this call', peopleBtn.querySelector('svg'), { key: peopleInMenu, onClick: togglePeople }));
  if (askInMenu) {
    const row = barMenuItem('Ask', askBot, { control: askBtn, cls: 'ask', onClick: () => { closeMore(); askNow(); } });
    top.push(row);
  }
  if (screenInMenu) {
    const { kind, paused } = screenSaid;
    const icon = chScreen.querySelector(kind === 'window' ? '.ico-win' : '.ico-disp');
    const label = kind === 'window'
      ? (state.screen.canPick ? 'Choose window' : 'Window controls')
      : (paused ? 'Resume display' : 'Pause display');
    const row = barMenuItem(label, icon, { control: chScreen, onClick: () => { closeMore(); screenAction(); } });
    if (paused) row.querySelector('.bar-icon').classList.add('slashed');
    top.push(row);
  }
  const main = [
    ...(top.length ? [...top, sep()] : []),
    moreChoice('Show controls', o.show === 'recording' ? 'recording' : 'always', [['always', 'Always'], ['recording', 'Recording']], 'show'),
    moreSwitch('Show in screen shares', o.share === true, 'share'),
    sep(),
    moreItem('Recent calls', { cls: `recent-item${recentOpen ? ' on' : ''}`, key: '‹', onClick: () => (recentOpen ? closeRecent() : openRecent()) }),
    moreItem('Settings', { key: ON_MAC ? '⌘,' : '', onClick: act('settings') }),
    moreItem('Send feedback', { onClick: act('feedback') }),
    ...(canMinimise() ? [moreItem('Minimise controls', { key: state.keys?.minimise || '', onClick: () => { closeMore(); chooseCompact(true); } })] : []),
    moreItem('Hide controls', { onClick: act('hide') }),
    moreItem('Quit Call.md', { cls: 'quit', key: ON_MAC ? '⌘Q' : '', onClick: act('quit') }),
  ];
  // Recent calls: a pane beside the list, which stays open; each call to its page, then All calls.
  if (!recentOpen) return moreBox.replaceChildren(...main);
  const run = (r) => () => {
    window.callmd.invoke('widget', { type: 'recent-run', action: r.action, id: r.id, pageOffer: r.pageOffer }).catch(() => {});
    panel.classList.add('chosen'); // a call's page opens: the list goes at once, without shrinking towards ⋮
    closeMore();
  };
  const footer = [];
  let all;
  const calls = [];
  for (const r of recentList) {
    if (r.action !== 'review-meeting') {
      const row = moreItem(CAP.recentRow(r.label), { disabled: !r.enabled || !r.action, onClick: run(r) });
      if (r.action === 'all-calls') all = row;
      else (r.action ? footer : calls).push(row);
      continue;
    }
    const { title, meta } = CAP.recentCard(r.label);
    const card = Object.assign(document.createElement('button'), { type: 'button', className: 'recent-card', title: r.label });
    card.append(Object.assign(document.createElement('b'), { textContent: title }), Object.assign(document.createElement('small'), { textContent: meta }));
    card.addEventListener('click', (e) => {
      e.stopPropagation();
      run(r)();
    });
    calls.push(card);
  }
  const pane = Object.assign(document.createElement('div'), { className: 'more-recent' });
  const scroll = Object.assign(document.createElement('div'), { className: 'recent-scroll' });
  scroll.append(...(calls.length ? calls : [moreItem('Looking for calls…', { disabled: true })]));
  const back = moreItem('Back', { cls: 'recent-back back', onClick: closeRecent });
  const heading = moreHeading('Recent calls');
  if (footer.length || all) footer.unshift(sep());
  pane.append(back, heading, scroll, ...footer);
  if (all) pane.append(all);
  const list = Object.assign(document.createElement('div'), { className: 'more-main' });
  list.append(...main);
  const cols = Object.assign(document.createElement('div'), { className: 'more-cols' });
  cols.append(pane, list);
  moreBox.replaceChildren(cols);
  fitRecent(pane, back, heading, scroll, footer, all);
}

// ---------------------------------------------------------- the coach's list

/*
 * Pointing at the coach button during a call lists the tips so far (fillMore, 'tips'). It opens as the pointer comes
 * onto the button, stays while the pointer is on the button or the list, and goes a moment after it leaves both:
 * the same moment as the ⋮ and People lists (MORE_LEAVE_MS), long enough to cross the transcript between the button
 * and the list. A click on the button still opens its own list (the switches), as before.
 */
let aiOver = false;
let tipsLeaveTimer = null;
const TIPS_LEAVE_MS = MORE_LEAVE_MS;

function coachHover(onButton, onPanel) {
  const entered = onButton && !aiOver;
  aiOver = onButton;
  const live = view() === 'recording' || view() === 'paused';
  if (entered && !moreOpen && live && caps.tips.length) {
    recentOpen = false;
    moreOpen = true;
    moreView = 'tips';
    moreOver = pill;
    moreKey = null;
    render();
  }
  if (!moreOpen || moreView !== 'tips' || onButton || onPanel) {
    clearTimeout(tipsLeaveTimer);
    tipsLeaveTimer = null;
    return;
  }
  if (!tipsLeaveTimer) {
    tipsLeaveTimer = setTimeout(() => {
      tipsLeaveTimer = null;
      if (moreOpen && moreView === 'tips' && !aiOver && !hovered) closeMore();
    }, TIPS_LEAVE_MS);
  }
}

/** A tip picked in the list: seen, and its row in the transcript (above the bar or in the side panel) gone to. */
function goToTip(id) {
  seeTip(id);
  if (state.txPopped) send({ type: 'tip-go', id });
  else if (txOn) txView.goToTip(id);
}

/**
 * The ⋮ list's top: Claude and ChatGPT side by side until one is picked (the first click picks it, and asks or
 * connects), then "Ask Claude". Nothing is picked for the person.
 */
function aiRow(act) {
  const routes = state.assistants || [];
  if (!state.signedIn || !routes.length) return [];
  const using = routes.find((r) => r.id === state.askDefault);
  if (using) {
    // The default leads; the other app stays one click away, as its logo (Ask, or Connect until it is set up).
    const row = el('div', 'lead-row');
    row.append(moreItem(`Ask ${using.name}`, { cls: 'lead', mark: using.id, onClick: act(`ask-${using.id}`) }));
    const other = routes.find((r) => r.id !== using.id);
    if (other) {
      const ready = ['setup', 'connected'].includes(other.state);
      const b = moreItem('', { cls: 'lead-other', mark: other.id, onClick: act(`${ready ? 'ask' : 'connect'}-${other.id}`) });
      b.setAttribute('aria-label', ready ? `Ask ${other.name}` : `Connect ${other.name}`);
      setTip(b, b.getAttribute('aria-label'));
      row.append(b);
    }
    return [row];
  }
  return [connectPair(routes.map((r) => {
    const ready = ['setup', 'connected'].includes(r.state);
    return { mark: r.id, title: r.name, tip: ready ? `Ask ${r.name}` : `Connect ${r.name}`, onClick: act(`${ready ? 'ask' : 'connect'}-${r.id}`) };
  }), true)];
}

/**
 * Open Claude during calls (the assistant Ask opens, Settings, Assistants), off by default. On, a few minutes
 * into each call the assistant opens on it (main.js duringStep). Signed out there is no call to ask about.
 */
function duringCallRow(o) {
  if (!state.signedIn) return [];
  const using = (state.assistants || []).find((r) => r.id === state.askDefault);
  if (!using || !['setup', 'connected'].includes(using.state)) return [];
  const label = `Open ${using.name} during calls`;
  const b = moreSwitch(label, o.duringCall === true, 'during');
  b.setAttribute('aria-label', label);
  menuHelp(b, 'during', 'A chat follows the call, a few minutes in');
  // While it follows this call: a second line says so, with Show on a Mac (elsewhere the chat came in front).
  if (state.following) {
    b.classList.add('two');
    const line = el('small', 'following', 'Following this call');
    if (ON_MAC) {
      const show = el('span', 'show', 'Show');
      show.setAttribute('role', 'link');
      show.addEventListener('click', (e) => {
        e.stopPropagation();
        send({ type: 'during-show' });
        closeMore();
      });
      line.append(show);
    }
    b.firstChild.append(line);
  }
  return [b];
}
