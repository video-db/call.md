'use strict';

/* The app window only renders data supplied by main. Titles, transcripts, summary replies and account
 * details are text, never markup. Refreshes update the surrounding text without replacing the player. */
(function (root) {
  const { list, text, time, sec, percent, clock, stamp, duration } = root && root.CallFormat ? root.CallFormat : require('./call-format');
  const people = (call) => list(call.people || call.attendees).map((p) => typeof p === 'string' ? p : text(p && (p.label || p.name))).filter(Boolean).join(', ');
  // Calls group as the prototype: Today, Yesterday, Earlier this week (from Monday), Earlier.
  const dayStart = (value) => { const d = new Date(value); d.setHours(0, 0, 0, 0); return d.getTime(); };
  function groupDate(value, now = Date.now()) {
    const at = time(value);
    if (!Number.isFinite(at)) return 'Earlier';
    const today = dayStart(now), day = dayStart(at), monday = new Date(today);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    if (day === today) return 'Today';
    const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
    if (day === yesterday.getTime()) return 'Yesterday';
    if (day >= monday.getTime() && day < today) return 'Earlier this week';
    return 'Earlier';
  }
  /** A row's time: the clock today and yesterday, the weekday this week, else the date ("20 Nov"). */
  function rowWhen(value, now = Date.now()) {
    const at = time(value);
    if (!Number.isFinite(at)) return '';
    const group = groupDate(at, now), d = new Date(at);
    if (group === 'Today' || group === 'Yesterday') return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (group === 'Earlier this week') return d.toLocaleDateString(undefined, { weekday: 'short' });
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
  }
  /** The call app, as its tile and name: Zoom, Google Meet, Microsoft Teams, a Slack huddle, or the app's own name. */
  function appInfo(value) {
    const name = text(value).trim(), lower = name.toLowerCase();
    if (/zoom/.test(lower)) return { kind: 'zoom', letter: 'Z', name: 'Zoom' };
    if (/meet/.test(lower)) return { kind: 'meet', letter: 'M', name: 'Google Meet' };
    if (/teams/.test(lower)) return { kind: 'teams', letter: 'T', name: 'Microsoft Teams' };
    if (/slack/.test(lower)) return { kind: 'slack', letter: 'S', name: 'Slack huddle' };
    return { kind: 'other', letter: name ? name.slice(0, 1).toUpperCase() : '', name };
  }
  function visibleCalls(calls, query = '') {
    const q = text(query).trim().toLocaleLowerCase();
    return list(calls).filter((c) => c && typeof c.id === 'string' && (!q || `${text(c.title)} ${people(c)} ${text(c.app)}`.toLocaleLowerCase().includes(q)))
      .slice().sort((a, b) => (time(b.startedAt) || 0) - (time(a.startedAt) || 0));
  }
  /** The row's status: Processing with its percentage, Ready for a moment once it finished while the window was open, or what to do when it failed. */
  function listStatus(call, { justReady = false } = {}) {
    if (call.state === 'failed') return { text: 'Couldn’t process', kind: 'failed' };
    if (call.state === 'processing') return { text: `Processing${percent(call.percent) === null ? '' : ` ${percent(call.percent)}%`}`, kind: 'processing' };
    if (call.state === 'ready' && justReady) return { text: 'Ready', kind: 'ready' };
    return { text: '', kind: 'none' };
  }
  function safeEmbed(model) {
    try {
      const u = new URL(model.embed);
      if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/embed' || u.host !== 'player.videodb.io' || !list(model.embedHosts).includes(u.host)) return null;
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(u.searchParams.get('v') || '')) return null;
      return u.href;
    } catch { return null; }
  }
  function callMenuItems({ id, unresolvedPage, pageOffer }, open, act) {
    const items = [['Open', () => open(id)]];
    if (unresolvedPage) items.push(['Copy page link', () => act({ type: 'copy-call-page', id, pageOffer })]);
    items.push(['Show files', () => act({ type: 'open-folder', id })]);
    return items;
  }
  /** The call page's header actions: Share (existing link, never publishes), Open in VideoDB, and the ⋯ menu. */
  function callHeaderActions(model, { summaryReady = false } = {}) {
    const rec = (model && model.recording) || {};
    const linkReady = rec.status === 'ready' && Boolean(rec.playerUrl);
    const unavailableTip = rec.status === 'failed' || rec.status === 'none' ? 'No recording to share' : 'Ready when the recording finishes processing';
    const hasPage = Boolean(model && model.hasPage);
    const pagePublishable = Boolean(model && model.pagePublishable && typeof model.pageOffer === 'string');
    return {
      share: {
        label: 'Share',
        disabled: !linkReady,
        tip: linkReady ? 'Copies a link to this call' : unavailableTip,
        kind: hasPage ? 'page' : 'recording',
      },
      openVdb: {
        label: 'Open in VideoDB',
        disabled: !linkReady,
        tip: linkReady ? 'Opens the recording in VideoDB in your browser' : unavailableTip,
      },
      menu: [
        { id: 'copy-summary', icon: 'copy', label: 'Copy summary', disabled: !summaryReady },
        hasPage
          ? { id: 'copy-link', icon: 'link', label: 'Copy recording link', disabled: !linkReady }
          : { id: 'copy-call-page', icon: 'link', label: 'Copy page link', disabled: !pagePublishable },
      ],
    };
  }
  const helpers = { clock, stamp, duration, groupDate, rowWhen, appInfo, visibleCalls, listStatus, safeEmbed, callMenuItems, callHeaderActions };
  if (typeof module !== 'undefined' && module.exports) module.exports = helpers;
  if (!root || !root.document || !root.callmd) return;

  const doc = root.document, page = root.CallPage;
  doc.documentElement.classList.toggle('mac', /Mac/.test(root.navigator.platform));
  doc.documentElement.classList.toggle('win', root.callmd.platform === 'win32');
  const $ = (id) => doc.getElementById(id);
  const invoke = (message) => root.callmd.invoke('app', message);
  const send = (message) => root.callmd.send('app', message);
  const paths = {
    refresh: ['M20 11a8 8 0 1 0-2.3 5.7', 'M20 4.5V11h-6.5'],
    calendar: ['M7 5h10q3.5 0 3.5 3.5V17q0 3.5-3.5 3.5H7q-3.5 0-3.5-3.5V8.5Q3.5 5 7 5Z', 'M3.5 10h17M8.5 3v4M15.5 3v4'],
    calls: ['M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01'],
    link: ['M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7', 'M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7'],
    search: ['M21 21l-4.5-4.5', 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0'],
    back: ['m15 18-6-6 6-6'],
    settings: ['M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0', 'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0-1.2-2.9H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 2.9-1.2V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.9H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z'],
    video: ['M3 6h12v12H3z', 'm15 10 6-4v12l-6-4'],
    folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
    copy: ['M8 10.5A2.5 2.5 0 0 1 10.5 8h8a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5h-8A2.5 2.5 0 0 1 8 18.5z', 'M16 8V5.5A2.5 2.5 0 0 0 13.5 3h-8A2.5 2.5 0 0 0 3 5.5v8A2.5 2.5 0 0 0 5.5 16H8'],
    more: ['M5 12h.01M12 12h.01M19 12h.01'],
    pin: ['M12 17v5', 'M9 10.8V4h6v6.8l3 3.2H6z'],
    up: ['M12 19V5', 'm6 11 6-6 6 6'],
    x: ['M18 6 6 18', 'M6 6l12 12'],
    info: ['M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0', 'M12 11v5.5M12 7.6v.1'],
    // A call's tabs: lines for Summary, sound bars for Transcript, a lightbulb for Coach.
    Summary: ['M4 6h16M4 12h10M4 18h13'],
    Transcript: ['M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2'],
    Coach: ['M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5', 'M9 18h6M10 22h4'],
  };
  function el(tag, cls, value) {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (value !== undefined) e.textContent = String(value);
    return e;
  }
  function icon(name) {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'icon'); svg.setAttribute('aria-hidden', 'true');
    for (const d of paths[name] || paths.calls) {
      const p = doc.createElementNS(svg.namespaceURI, 'path'); p.setAttribute('d', d); svg.append(p);
    }
    return svg;
  }
  const HDR_PATHS = {
    link: 'M137.54,186.36a8,8,0,0,1,0,11.31l-9.94,10A56,56,0,0,1,48.38,128.4L72.5,104.28A56,56,0,0,1,149.31,102a8,8,0,1,1-10.64,12,40,40,0,0,0-54.85,1.63L59.7,139.72a40,40,0,0,0,56.58,56.58l9.94-9.94A8,8,0,0,1,137.54,186.36Zm70.08-138a56.08,56.08,0,0,0-79.22,0l-9.94,9.95a8,8,0,0,0,11.32,11.31l9.94-9.94a40,40,0,0,1,56.58,56.58L172.18,140.4A40,40,0,0,1,117.33,142a8,8,0,1,0-10.66,12,56,56,0,0,0,76.81-2.26l24.14-24.12A56.08,56.08,0,0,0,207.62,48.38Z',
    check: 'M229.66,77.66l-128,128a8,8,0,0,1-11.32,0l-56-56a8,8,0,0,1,11.32-11.32L96,188.69,218.34,66.34a8,8,0,0,1,11.32,11.32Z',
    copy: 'M216,32H88a8,8,0,0,0-8,8V80H40a8,8,0,0,0-8,8V216a8,8,0,0,0,8,8H168a8,8,0,0,0,8-8V176h40a8,8,0,0,0,8-8V40A8,8,0,0,0,216,32ZM160,208H48V96H160Zm48-48H176V88a8,8,0,0,0-8-8H96V48H208Z',
    more: 'M112,60a16,16,0,1,1,16,16A16,16,0,0,1,112,60Zm16,52a16,16,0,1,0,16,16A16,16,0,0,0,128,112Zm0,68a16,16,0,1,0,16,16A16,16,0,0,0,128,180Z',
  };
  function headerIcon(name, size = 14) {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 256 256');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('class', 'hdr-icon');
    svg.setAttribute('aria-hidden', 'true');
    const p = doc.createElementNS(svg.namespaceURI, 'path');
    p.setAttribute('d', HDR_PATHS[name] || HDR_PATHS.link);
    svg.append(p);
    return svg;
  }
  function vdbIcon() {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 1056 1056');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('class', 'vdb');
    svg.setAttribute('aria-hidden', 'true');
    for (const points of ['12,86 628,86 320,688', '802,86 1046,86 582,942 338,942']) {
      const poly = doc.createElementNS(svg.namespaceURI, 'polygon');
      poly.setAttribute('points', points);
      svg.append(poly);
    }
    return svg;
  }
  /** An ⓘ that explains on hover or focus (app.css .info), reachable by keyboard. */
  function infoMark(text) {
    const b = el('button', 'info'); b.type = 'button'; b.dataset.tip = text; b.setAttribute('aria-label', text); b.append(icon('info'));
    return b;
  }
  /** A hover and focus tip with the same words as its accessible name (app.css [data-tip]). */
  function tipped(node, words) { node.dataset.tip = words; node.setAttribute('aria-label', words); node.classList.add('tipped'); return node; }
  function button(label, cls, action) {
    const b = el('button', cls, label); b.type = 'button'; if (action) b.addEventListener('click', action); return b;
  }
  function mark(id) {
    const span = el('span', 'assistant-mark');
    // Only these bundled brand assets are markup; no values from a call enter innerHTML.
    if (typeof MARKS !== 'undefined' && (id === 'claude' || id === 'chatgpt')) span.innerHTML = MARKS[id];
    else span.append(icon('link'));
    return span;
  }
  doc.querySelectorAll('[data-icon]').forEach((n) => n.append(icon(n.dataset.icon)));
  const S = { arrival: null, arrived: new Map(), knownIds: null, justReady: new Map(), processing: new Set(), view: 'calls', state: { calls: [], routes: [], recording: {} }, selected: null, model: null, tab: 'Summary', query: '', transcriptQuery: '', ticks: new Map(), load: 0, pending: false, detailStamp: '', listStamp: '', connectStamp: '', playerUrl: null, noticeTimer: null, shareTimer: null, vdbTimer: null };
  // A notice rises in; a thin line under it drains for the time it has left, and stops while the pointer is on it.
  function notice(message) {
    const box = $('notice'), line = el('i', 'toast-line'); line.setAttribute('aria-hidden', 'true');
    box.replaceChildren(el('span', '', message), line); box.hidden = false;
    box.classList.remove('leaving', 'show'); void box.offsetWidth; box.classList.add('show');
    clearTimeout(S.noticeTimer);
    line.addEventListener('animationend', hideNotice, { once: true });
    if (RM.matches) S.noticeTimer = setTimeout(hideNotice, 5500);
  }
  function hideNotice() {
    const box = $('notice'); clearTimeout(S.noticeTimer); box.classList.add('leaving');
    S.noticeTimer = setTimeout(() => { box.hidden = true; box.classList.remove('leaving', 'show'); }, 140);
  }
  async function action(message) {
    try {
      const reply = await invoke(message);
      if (reply?.refresh === 'queued-recording') notice('Checks after this recording');
      else if (reply?.refresh === 'cooldown') notice('Checked a moment ago');
      else if (reply && reply.message) notice(reply.message);
      else if (reply && reply.ok === false) notice('That action couldn’t be completed. Please try again.');
      await refreshState();
      if (S.view === 'call') await refreshCall();
    } catch { notice('That action couldn’t be completed. Please try again.'); }
  }
  async function seek(at, source = null) {
    if (!S.model || sec(at) === null) return;
    if (!safeEmbed(S.model)) { notice('The recording isn’t ready to play yet.'); return; }
    seen(at, source);
    try {
      const reply = await invoke({ type: 'seek', id: S.selected, at });
      if (reply && reply.ok === false) notice(reply.message || 'The player isn’t ready yet. Press play and try again.');
    } catch { notice('The player isn’t ready yet. Press play and try again.'); }
  }
  /** A time was clicked: the player glows once, the line it was on lights up, and on Transcript the line at that
   * time scrolls into view and lights up too. */
  function lightUp(node) {
    if (!node) return;
    node.classList.remove('hl'); void node.offsetWidth; node.classList.add('hl');
    clearTimeout(node.hlTimer); node.hlTimer = setTimeout(() => node.classList.remove('hl'), 1200);
  }
  function seen(at, source) {
    const slot = $('player-slot');
    if (slot && slot.querySelector('.player')) {
      const glow = slot.querySelector('.player-glow') || el('span', 'player-glow');
      glow.setAttribute('aria-hidden', 'true'); glow.remove(); slot.prepend(glow);
      glow.addEventListener('animationend', () => glow.remove(), { once: true });
      if (RM.matches) setTimeout(() => glow.remove(), 760);
    }
    if (source) lightUp(source.closest('.ctip, li, p, .pin-row, .bub'));
    if (S.tab !== 'Transcript' || (source && source.matches('.bub'))) return;
    let line = null;
    for (const node of doc.querySelectorAll('#transcript-lines .bub')) if (Number(node.dataset.at) <= at + 0.01) line = node;
    if (!line) return;
    const body = $('call-body'), b = body.getBoundingClientRect(), r = line.getBoundingClientRect();
    if (r.top < b.top + 4 || r.bottom > b.bottom - 4) body.scrollTo({ top: body.scrollTop + (r.top - b.top) - b.height / 3, behavior: RM.matches ? 'auto' : 'smooth' });
    lightUp(line);
  }
  /** The transcript line a time comes from: who said it and when, for the quote shown over a time. */
  function lineAt(at) {
    let found = null;
    for (const line of list(S.model && S.model.segments)) if (sec(line.start) !== null && line.start <= at + 0.01) found = line;
    return found;
  }
  function quoteShow(target, quote, at) {
    const box = $('quote'), line = sec(at) !== null ? lineAt(at) : null; box.replaceChildren();
    if (line) {
      const head = el('small'), who = el('b', line.src === 'me' ? 'me' : '', line.src === 'me' ? 'You' : text(line.name) || 'Them');
      head.append(who, doc.createTextNode(` · ${stamp(line.start)}`)); box.append(head);
    }
    box.append(doc.createTextNode(`“${quote}”`)); box.hidden = false;
    const r = target.getBoundingClientRect();
    const left = Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, r.left)), top = Math.max(8, r.top - box.offsetHeight - 8);
    box.style.left = `${left}px`; box.style.top = `${top}px`;
    // It grows out of the time it belongs to.
    box.style.transformOrigin = `${Math.round(r.left + r.width / 2 - left)}px ${top + box.offsetHeight <= r.top ? '100%' : '0'}`;
    target.setAttribute('aria-describedby', 'quote');
  }
  function quoteHide(target) { $('quote').hidden = true; if (target) target.removeAttribute('aria-describedby'); }
  function chip(at, quote) {
    if (sec(at) === null) return null;
    const b = button(clock(at), 'time-chip', () => seek(at, b));
    b.setAttribute('aria-label', `Play from ${clock(at)}`);
    if (quote) {
      b.addEventListener('pointerenter', () => quoteShow(b, quote, at));
      b.addEventListener('pointerleave', () => quoteHide(b));
      b.addEventListener('focus', () => quoteShow(b, quote, at));
      b.addEventListener('blur', () => quoteHide(b));
    }
    return b;
  }
  const callMenuOpen = () => Boolean($('call-more-menu')?.classList.contains('open'));
  function closeCallMenu() {
    $('call-more-menu')?.classList.remove('open');
    const btn = $('call-more');
    if (btn) { btn.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); }
  }
  /** The view changes: main is told, so Settings (its own page over the main area) closes when it is left. */
  function go(view) {
    const was = S.view; S.view = view;
    if (was !== view) {
      closeCallMenu();
      clearTimeout(S.shareTimer); clearTimeout(S.vdbTimer);
      send({ type: 'view', view });
    }
  }
  function header() {
    const current = S.view === 'connect' ? 'nav-connect' : S.view === 'settings' ? 'settings' : 'nav-calls';
    for (const id of ['nav-calls', 'nav-connect', 'settings']) {
      if (id === current) $(id).setAttribute('aria-current', 'page'); else $(id).removeAttribute('aria-current');
    }
    placeGlide(current);
    $('call-count').textContent = S.state.calls.length || '';
    $('view-title').textContent = S.view === 'connect' ? 'Connect' : S.view === 'settings' ? 'Settings' : 'Calls';
    $('view-title').hidden = S.view === 'call';
    $('back').hidden = S.view !== 'call';
    $('search-label').hidden = S.view !== 'calls';
    // Record is on the Calls list; while a call records, every view shows the recording with Stop.
    const r = S.state.recording || {}, active = Boolean(r.active);
    $('record').hidden = active || S.view !== 'calls';
    $('record').disabled = r.status === 'stopping' || r.status === 'starting';
    $('rec-pill').hidden = !active;
    $('rec-pill').classList.toggle('paused', Boolean(r.paused));
    $('rec-label').textContent = r.paused ? 'Paused' : 'Recording';
    $('rec-clock').textContent = clock(r.elapsedSec);
    $('stop').disabled = r.status === 'stopping';
    // The sidebar's foot: the signed-in email beside the gear that is Settings.
    const email = text(S.state.account && S.state.account.email);
    $('account-label').textContent = email || 'Not signed in'; $('account-label').title = email;
    $('avatar').textContent = email ? email.slice(0, 1).toUpperCase() : '';
    $('avatar').classList.toggle('none', !email);
    // Above it, the credit balance and Add credit, only while it is known; low, the amount turns amber and Add credit a button.
    const credit = email && S.state.credit && typeof S.state.credit.amount === 'string' ? S.state.credit : null;
    $('credit').hidden = !credit;
    if (credit) { $('credit-amount').textContent = credit.amount; $('credit').classList.toggle('low', credit.low === true); }
    $('search-shortcut').textContent = S.state.platform === 'darwin' ? '⌘K' : 'Ctrl K';
    renderTip();
  }
  /** The tip at the sidebar's foot (main.js windowTip): drawn again only when it changes, so it rises in once. */
  function renderTip() {
    const tip = S.state.tip && typeof S.state.tip.id === 'string' ? S.state.tip : null, box = $('tip-card');
    const key = tip ? JSON.stringify(tip) : '';
    if (box.dataset.key === key) return;
    box.dataset.key = key; box.hidden = !tip;
    if (!tip) { box.replaceChildren(); return; }
    const close = button('', 'tip-close', () => action({ type: 'tip-close', id: tip.id }));
    close.setAttribute('aria-label', 'Close tip'); close.title = 'Close'; close.append(icon('x'));
    const acts = list(tip.actions).filter((a) => a && typeof a.id === 'string').map((a) => button(text(a.label), 'button', () => action({ type: 'tip-action', id: tip.id, act: a.id })));
    box.replaceChildren(close, el('b', 'tip-title', text(tip.title)), el('span', 'tip-line', text(tip.line)), ...acts);
  }
  /** The sidebar's one highlight slides to the current item; it is placed at once the first time and on a resize. */
  let glideAt = null;
  function placeGlide(id = glideAt, animate = true) {
    const glide = $('nav-glide'), target = id && $(id), side = glide && glide.parentElement;
    if (!target || !side) return;
    const s = side.getBoundingClientRect(), r = target.getBoundingClientRect();
    if (!r.width) return;
    const still = !animate || !glideAt || !side.classList.contains('gliding');
    if (still) glide.style.transition = 'none';
    Object.assign(glide.style, { width: `${r.width}px`, height: `${r.height}px`, transform: `translate(${r.left - s.left}px, ${r.top - s.top}px)`, borderRadius: getComputedStyle(target).borderTopLeftRadius });
    if (still) { void glide.offsetWidth; glide.style.transition = ''; }
    glideAt = id; side.classList.add('gliding');
  }
  function empty(title, message, record = false) {
    const box = el('div', 'empty'), glyph = el('div', 'empty-icon'); glyph.append(icon('calls'));
    box.append(glyph, el('h2', '', title), el('p', '', message));
    if (record) box.append(button('Record a call', 'record', () => action({ type: 'record' })));
    return box;
  }
  function glyph(app, small = false) {
    const info = appInfo(app), box = el('span', `app-glyph ${info.kind}${small ? ' small' : ''}`);
    if (info.letter) box.textContent = info.letter; else box.append(icon('video'));
    box.title = info.name || 'Call'; box.setAttribute('aria-hidden', 'true'); return box;
  }
  const calendar = root.CallmdCalendar;
  const pieWindow = 15 * 60_000;
  const comingUp = el('section', 'cu');
  comingUp.setAttribute('aria-label', 'Coming up');
  const heading = el('h2', 'day cu-head');
  const checking = el('span', 'cu-checking', 'Checking your calendar…');
  checking.setAttribute('role', 'status');
  const refresh = button('', 'icon-button cu-refresh tipped', () => action({ type: 'meetings-refresh' }));
  refresh.setAttribute('aria-label', 'Check your calendar now');
  refresh.append(icon('refresh'));
  heading.append(el('span', '', 'Coming up'), checking, refresh);
  const meetings = el('div', 'cu-rows');
  comingUp.append(heading, meetings);
  const setup = el('div', 'cu-row setup');
  const setupTitle = el('span', 'row-title');
  setupTitle.append(el('strong', '', 'Connect your calendar'));
  const configure = button('Set up', 'cu-act always tipped', () => action({ type: 'settings', tab: 'assistants', focus: 'meetings-setup' }));
  configure.dataset.tip = 'Names your calls and shows your meetings here';
  const setupEnd = el('span', 'cu-end');
  setupEnd.append(configure);
  setup.append(meetingLead([]), setupTitle, setupEnd);
  const meetingSkeleton = el('div', 'skeleton');
  meetingSkeleton.setAttribute('aria-hidden', 'true');

  function checkTip(run) {
    const stamp = value => Number.isFinite(time(value)) ? calendar.clock.format(time(value)) : '';
    if (run.state === 'paused') return run.resetTime ? `Checks again after ${stamp(run.resetTime) || run.resetTime}` : 'Checks again later';
    if (run.state === 'no-calendar') return 'No calendar found. Settings › Meeting integration';
    const updated = stamp(run.lastSuccess?.at || (run.state === 'ok' && run.updatedAt));
    const next = stamp(run.nextAt);
    return [run.state === 'failed' && 'The last check didn’t finish', updated && `Updated ${updated}`, next && `Next check ${next}`]
      .filter(Boolean).join(' · ') || 'Check your calendar now';
  }

  function meetingLead(names) {
    const tint = name => ['sand', 'clay', 'sage', 'dusk', 'stone'][[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % 5];
    const lead = el('span', names.length > 1 ? 'cu-lead' : 'cu-lead one');
    lead.setAttribute('aria-hidden', 'true');
    if (names[1]) lead.append(el('span', 'av back ' + tint(names[1])));
    const front = el('span', 'av ' + (names[0] ? tint(names[0]) : 'stone'));
    if (names[0]) front.textContent = names[0].trim().split(/\s+/).slice(0, 2).map(word => [...word][0]).join('');
    else front.append(icon('calendar'));
    lead.append(front);
    return lead;
  }

  let joiningMeeting = false;
  function meetingRow(id) {
    const row = el('div', 'cu-row');
    row.setAttribute('role', 'listitem');
    const title = el('span', 'row-title'), name = el('strong'), sub = el('small');
    title.append(name, sub);
    const end = el('span', 'cu-end');
    const join = record => action({ type: 'meeting-join', id, record });
    let items;
    const more = button('', 'cu-more', () => openMenu(more, items));
    more.setAttribute('aria-haspopup', 'menu');
    more.append(icon('more'));
    const when = el('span', 'cu-when'), pie = el('span', 'cu-pie'), relative = el('span');
    when.setAttribute('role', 'time');
    pie.setAttribute('aria-hidden', 'true');
    when.append(pie, relative);
    const grow = el('span', 'cu-grow'), wrap = el('span');
    const act = button('', 'cu-act', async e => {
      if (e.detail > 1 || joiningMeeting || act.getAttribute('aria-disabled') === 'true') return;
      // Cover the gap before main reports starting or stopping.
      joiningMeeting = true;
      renderComingUp();
      try { await join(true); }
      finally {
        joiningMeeting = false;
        if (S.view === 'calls') renderComingUp();
      }
    });
    wrap.append(act);
    grow.append(wrap);
    end.append(more, when, grow);
    row.append(meetingLead([]), title, end);

    let details, lastStart, wasNext;
    function update(event, next, now, tick) {
      const { start, link, attendees } = event;
      const { recording, reminders } = S.state;
      const hidden = S.state.namesHidden ?? recording?.active;
      const guests = hidden ? [] : attendees;
      const count = hidden ? 0 : event.attendeeCount;
      const stamp = JSON.stringify([event.title, link, start, event.end, guests, count]);
      if (stamp !== details) {
        details = stamp;
        row.firstChild.replaceWith(meetingLead(root.CallmdInvitees.inviteeNames(guests)));
        name.textContent = event.title;
        const app = calendar.tile(link);
        const line = [calendar.range(start, event.end), calendar.people(guests, count)].filter(Boolean).join(' · ');
        sub.replaceChildren(...(app ? [glyph(app, true)] : []), el('span', 'cu-details', line));
        more.setAttribute('aria-label', `More for ${event.title}`);
      }
      const skipped = list(reminders?.skipped).includes(id);
      items = [];
      if (link) items.push(['Join without recording', () => join(false)]);
      if (!skipped && reminders?.enabled !== false && !reminders?.paused) items.push(['Skip reminder', () => action({ type: 'meeting-skip', id })]);
      more.hidden = !items.length;
      const joinable = calendar.joinable(event, now, reminders) && !skipped;
      const disabled = !joinable || joiningMeeting || recording?.status === 'starting' || recording?.status === 'stopping';
      const label = recording?.active ? 'Stop and record' : link ? 'Join and record' : 'Record';
      if (act.textContent !== label) act.textContent = label;
      act.setAttribute('aria-label', `${label}: ${event.title}`);
      // Disabling the focused button would send focus back to the document.
      if (doc.activeElement !== act || !disabled) act.disabled = disabled;
      act.setAttribute('aria-disabled', String(disabled));
      row.classList.toggle('joinable', joinable);
      row.classList.toggle('live', start <= now);
      row.classList.toggle('next', next);
      // Main also sends recording state every few seconds. Only the clock advances the pie.
      if (!tick && lastStart === start && wasNext === next && (start <= now) === (relative.textContent === 'Now')) return;
      lastStart = start;
      wasNext = next;
      const words = calendar.relative(start, now);
      if (relative.textContent !== words) relative.textContent = words;
      when.setAttribute('aria-label', next ? 'next, ' + words : words);
      when.title = start <= now ? 'Started ' + calendar.clock.format(start) : '';
      const remaining = start - now;
      pie.hidden = !next || remaining <= 0 || remaining > pieWindow || dayStart(start) !== dayStart(now);
      if (!pie.hidden) pie.style.setProperty('--deg', 360 * (1 - remaining / pieWindow) + 'deg');
    }
    return { row, update };
  }

  // Retain the controls across clock ticks, list refreshes and changes to calendar metadata.
  const meetingRows = new Map();
  function renderComingUp(tick = false) {
    const { account, features, recording } = S.state;
    const model = features?.meetings;
    if (!account?.signedIn || !model || (!model.on && model.configured) || S.query) {
      if (comingUp.querySelector('.cu-more.open')) closeRowMenu();
      comingUp.remove();
      meetingRows.clear();
      meetings.replaceChildren();
      return;
    }
    if (!comingUp.isConnected) $('content').prepend(comingUp);
    const run = model.run || {};
    const loading = run.state === 'running';
    const connect = !model.on || run.state === 'no-calendar';
    checking.hidden = !loading;
    refresh.hidden = !loading && connect && !run.lastSuccess;
    refresh.disabled = run.state === 'paused';
    refresh.classList.toggle('spin', loading);
    refresh.classList.toggle('lost', run.state === 'no-calendar' && !!run.lastSuccess);
    refresh.dataset.tip = checkTip(run);
    refresh.setAttribute('aria-description', refresh.dataset.tip);
    const placeholder = loading && !run.lastSuccess ? meetingSkeleton : connect ? setup : null;
    const now = Date.now();
    const recordedId = recording?.status === 'starting' ? null : recording?.calendar_event?.id;
    const events = placeholder ? [] : calendar.upcoming(model.upcoming, now, recordedId);
    if (placeholder) meetings.removeAttribute('role');
    else meetings.setAttribute('role', 'list');
    for (const [id, { row, update }] of meetingRows) {
      if (events.some(event => event.id === id)) continue;
      // Let a keyboard user finish interacting even if this meeting ends on the tick.
      const expired = list(model.upcoming).find(e => e.id === id && time(e.end) <= now);
      if (!placeholder && expired && row.matches(':focus-within, :has(.cu-more.open)')) {
        update({ ...expired, start: time(expired.start), end: time(expired.end) }, false, now, tick);
        continue;
      }
      if (row.querySelector('.cu-more.open')) closeRowMenu();
      row.remove();
      meetingRows.delete(id);
    }
    if (placeholder) {
      if (meetings.firstChild !== placeholder) meetings.replaceChildren(placeholder);
      return;
    }
    setup.remove();
    meetingSkeleton.remove();
    events.forEach((event, i) => {
      if (!meetingRows.has(event.id)) meetingRows.set(event.id, meetingRow(event.id));
      const { row, update } = meetingRows.get(event.id);
      update(event, i === 0, now, tick);
      const before = meetings.children[i] || null;
      if (!row.isConnected) meetings.insertBefore(row, before);
      else if (before !== row) meetings.moveBefore(row, before);
    });
  }
  setInterval(() => {
    if (S.view === 'calls' && comingUp.isConnected) renderComingUp(true);
  }, 30_000);

  // Calls, Coming up and Connect share one menu. Remember which button to reset on close.
  let rowMenu = null;
  function closeRowMenu() {
    if (!rowMenu) return;
    rowMenu.more.classList.remove('open');
    rowMenu.menu.remove();
    rowMenu = null;
  }
  /** A ⋯ menu under its button: [label, run] items; a second click, Esc or a click elsewhere closes it. */
  function openMenu(more, items) {
    const wasOpen = rowMenu?.more === more; closeRowMenu(); if (wasOpen) return;
    const menu = el('div', 'row-menu'); menu.setAttribute('role', 'menu');
    for (const [label, run] of items) {
      const item = button(label, '', () => { closeRowMenu(); run(); }); item.setAttribute('role', 'menuitem'); menu.append(item);
    }
    const r = more.getBoundingClientRect();
    menu.style.top = `${r.bottom + 4}px`;
    doc.body.append(menu);
    if (more.matches('.cu-more')) menu.classList.add('calendar');
    menu.style.left = `${Math.max(8, r.right - menu.offsetWidth)}px`;
    if (r.bottom + 4 + menu.offsetHeight > root.innerHeight) menu.style.top = `${Math.max(8, r.top - menu.offsetHeight - 4)}px`;
    more.classList.add('open'); rowMenu = { menu, more }; menu.firstChild.focus();
  }
  // A call that appears while the window is open slides into the list once, within a few seconds of arriving.
  const arrived = (id) => S.arrived.has(id) && Date.now() - S.arrived.get(id) < 4000;
  let focusRow = null;
  function renderList() {
    const visible = visibleCalls(S.state.calls, S.query), content = $('content');
    const fresh = (id) => S.justReady.has(id);
    const stamp = JSON.stringify([visible, S.query, [...S.justReady.keys()], groupDate(Date.now())]);
    if (!content.classList.contains('list-content')) {
      content.className = 'content list-content';
      content.replaceChildren();
      S.listStamp = '';
    }
    renderComingUp();
    if (S.listStamp === stamp && !focusRow) return;
    const scroll = content.scrollTop;
    const active = doc.activeElement && doc.activeElement.dataset.callId;
    if (!content.querySelector('.cu-more.open')) closeRowMenu();
    for (const child of [...content.children]) if (child !== comingUp) child.remove();
    S.listStamp = stamp;
    if (!S.state.calls.length) content.append(empty('Your calls will show up here', 'Record a call, or take one when Call.md asks. Each one gets a summary, the recording and the transcript.', true));
    else if (!visible.length) {
      const box = el('div', 'no-match'), q = el('b', '', `“${S.query.trim()}”`);
      box.append(doc.createTextNode('No calls match '), q); content.append(box);
    } else {
      let day = null;
      for (const call of visible) {
        const group = groupDate(call.startedAt);
        if (group !== day) { content.append(el('h2', 'day', group)); day = group; }
        // A row is a button made of parts, so its status can hold a link of its own (Open folder).
        const row = el('div', arrived(call.id) ? 'call-row enter' : 'call-row'); row.dataset.callId = call.id; row.tabIndex = 0; row.setAttribute('role', 'button');
        row.addEventListener('click', () => openCall(call.id));
        row.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === row) { e.preventDefault(); openCall(call.id); } });
        const who = people(call);
        const title = el('span', 'row-title'); title.append(el('strong', '', call.title || 'Meeting'), el('small', '', who ? `You, ${who}` : 'You'));
        const status = listStatus(call, { justReady: fresh(call.id) }), pill = el('span', status.text ? `pill ${status.kind}` : '', status.text);
        const pct = status.kind === 'processing' && /^(.*?)(\d+)%$/.exec(status.text);
        if (pct) pill.replaceChildren(doc.createTextNode(pct[1]), counting(`row-${call.id}`, Number(pct[2])));
        if (status.kind === 'failed') {
          pill.append(doc.createTextNode(' · '));
          const link = button('Open folder', 'pill-link', (e) => { e.stopPropagation(); action({ type: 'open-folder', id: call.id }); });
          pill.append(link);
        }
        const more = button('', 'row-more', (e) => { e.stopPropagation(); openMenu(more, callMenuItems(call, openCall, action)); });
        more.setAttribute('aria-label', `More for ${call.title || 'this call'}`); more.setAttribute('aria-haspopup', 'menu'); more.tabIndex = -1; more.append(icon('more'));
        row.append(glyph(call.app), title, pill, el('span', 'row-duration', duration(call.durationSec)), el('span', 'row-time', rowWhen(call.startedAt)), more);
        content.append(row); S.arrived.delete(call.id);
        if (active === call.id) row.focus({ preventScroll: true });
      }
    }
    content.scrollTop = scroll;
    if (focusRow) {
      const row = [...content.querySelectorAll('.call-row')].find((node) => node.dataset.callId === focusRow);
      if (row) {
        focusRow = null;
        row.focus();
        row.scrollIntoView({ block: 'nearest' });
      }
    }
  }
  function showCalls(focusSearch = false) {
    const from = S.view, id = S.selected;
    const run = () => {
      go('calls'); S.selected = null; S.model = null; S.load++; S.detailStamp = ''; S.playerUrl = null; quoteHide();
      header(); renderList();
      if (focusSearch) { $('call-search').focus(); $('call-search').select(); }
    };
    if (from === 'call') pageVT(run, 'back', id);
    else { run(); if (from !== 'calls') rise(); }
  }
  // Page changes. The page rises in; between the list and a call's page, a View Transition morphs the row's title
  // and app tile into the page's (and back). Without the API the page only rises; with Reduce Motion it only fades.
  const RM = root.matchMedia ? root.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  function rise() { const c = $('content'); c.classList.remove('vfin'); void c.offsetWidth; c.classList.add('vfin'); }
  let vtSeq = 0;
  const vtNamed = () => doc.querySelectorAll('.row-title strong, .app-glyph, .call-title');
  async function pageVT(update, dir, id) {
    if (RM.matches || typeof doc.startViewTransition !== 'function') { await update(); rise(); return; }
    const html = doc.documentElement, content = $('content'), bar = doc.querySelector('.toolbar'), seq = ++vtSeq;
    const name = () => {
      const row = id && [...content.querySelectorAll('.call-row')].find(r => r.dataset.callId === id);
      if (row) { row.querySelector('.row-title strong').style.viewTransitionName = 'vt-title'; row.querySelector('.app-glyph').style.viewTransitionName = 'vt-glyph'; }
      const title = content.querySelector('.call-title'), tile = content.querySelector('.call-meta .app-glyph');
      if (title) title.style.viewTransitionName = 'vt-title';
      if (tile) tile.style.viewTransitionName = 'vt-glyph';
    };
    name(); content.style.viewTransitionName = 'vt-page'; bar.style.viewTransitionName = 'vt-bar';
    html.classList.remove('vt-fwd', 'vt-back'); html.classList.add(dir === 'back' ? 'vt-back' : 'vt-fwd');
    const vt = doc.startViewTransition(async () => { await update(); name(); });
    vt.ready.catch(() => {});
    vt.finished.catch(() => {}).then(() => {
      if (seq !== vtSeq) return;
      html.classList.remove('vt-fwd', 'vt-back');
      vtNamed().forEach((node) => { node.style.viewTransitionName = ''; });
      content.style.viewTransitionName = ''; bar.style.viewTransitionName = '';
    });
    await vt.updateCallbackDone.catch(() => {});
  }
  function detailShell() {
    clearTimeout(S.shareTimer); clearTimeout(S.vdbTimer);
    $('content').className = 'content detail-content';
    const head = el('section', 'call-header'); head.id = 'call-head';
    const titleWrap = el('div', 'call-title-wrap');
    const title = el('h1', 'call-title'); title.id = 'call-title';
    const meta = el('div', 'call-meta'); meta.id = 'call-meta';
    titleWrap.append(title, meta);
    const actions = el('div', 'call-actions');
    const shareBtn = el('button', 'act-btn tonal tipped'); shareBtn.type = 'button'; shareBtn.id = 'share-call'; shareBtn.dataset.copyLink = '';
    shareBtn.append(headerIcon('link', 14), el('span', '', 'Share'));
    shareBtn.addEventListener('click', async () => {
      closeCallMenu();
      if (shareBtn.disabled || !S.selected) return;
      const id = S.selected;
      try {
        const reply = await invoke({ type: 'share-call', id });
        if (S.selected !== id || S.view !== 'call') return;
        if (!reply || reply.ok === false) {
          notice(reply?.message || 'Could not copy the link. Try again later.');
          await refreshState();
          await refreshCall();
          return;
        }
        clearTimeout(S.shareTimer);
        shareBtn.classList.add('copied');
        shareBtn.querySelector('svg')?.replaceWith(headerIcon('check', 14));
        shareBtn.querySelector('span').textContent = 'Link copied';
        S.shareTimer = setTimeout(() => {
          if (S.selected !== id) return;
          const b = $('share-call');
          if (!b) return;
          b.classList.remove('copied');
          b.querySelector('svg')?.replaceWith(headerIcon('link', 14));
          b.querySelector('span').textContent = 'Share';
        }, 1800);
        await refreshState();
        if (S.view === 'call') await refreshCall();
      } catch {
        if (S.selected === id && S.view === 'call') notice('Could not copy the link. Try again later.');
      }
    });
    const vdbBtn = el('button', 'act-btn tipped'); vdbBtn.type = 'button'; vdbBtn.id = 'open-videodb'; vdbBtn.dataset.openVdb = '';
    vdbBtn.append(vdbIcon(), el('span', '', 'Open in VideoDB'));
    vdbBtn.addEventListener('click', async () => {
      closeCallMenu();
      if (vdbBtn.disabled || !S.selected) return;
      const id = S.selected;
      clearTimeout(S.vdbTimer);
      vdbBtn.classList.add('opening');
      vdbBtn.querySelector('span').textContent = 'Opening in browser…';
      S.vdbTimer = setTimeout(() => {
        if (S.selected !== id) return;
        const b = $('open-videodb');
        if (!b) return;
        b.classList.remove('opening');
        b.querySelector('span').textContent = 'Open in VideoDB';
      }, 1600);
      try {
        const reply = await invoke({ type: 'open-videodb', id });
        if (S.selected === id && (!reply || reply.ok === false)) {
          clearTimeout(S.vdbTimer);
          vdbBtn.classList.remove('opening');
          vdbBtn.querySelector('span').textContent = 'Open in VideoDB';
          notice(reply?.message || 'Could not open VideoDB in your browser.');
        }
      } catch {
        if (S.selected === id) {
          clearTimeout(S.vdbTimer);
          vdbBtn.classList.remove('opening');
          vdbBtn.querySelector('span').textContent = 'Open in VideoDB';
          notice('Could not open VideoDB in your browser.');
        }
      }
    });
    const moreBtn = el('button', 'dots-btn'); moreBtn.type = 'button'; moreBtn.id = 'call-more'; moreBtn.dataset.moreBtn = '';
    moreBtn.setAttribute('aria-label', 'More call actions'); moreBtn.setAttribute('aria-haspopup', 'menu'); moreBtn.setAttribute('aria-expanded', 'false');
    moreBtn.append(headerIcon('more', 16));
    const moreMenu = el('div', 'pop-menu'); moreMenu.id = 'call-more-menu'; moreMenu.dataset.moreMenu = ''; moreMenu.setAttribute('role', 'menu');
    const sumItem = el('button'); sumItem.type = 'button'; sumItem.id = 'call-menu-summary'; sumItem.setAttribute('role', 'menuitem');
    sumItem.append(headerIcon('copy', 14), el('span', '', 'Copy summary'));
    sumItem.addEventListener('click', () => {
      closeCallMenu();
      if (S.selected) action({ type: 'copy-summary', id: S.selected });
    });
    const linkItem = el('button'); linkItem.type = 'button'; linkItem.id = 'call-menu-link'; linkItem.setAttribute('role', 'menuitem');
    linkItem.append(headerIcon('link', 14), el('span', '', 'Copy page link'));
    linkItem.addEventListener('click', () => {
      closeCallMenu();
      if (!S.selected || !S.model) return;
      if (S.model.hasPage) action({ type: 'copy-link', id: S.selected });
      else action({ type: 'copy-call-page', id: S.selected, pageOffer: S.model.pageOffer, create: true });
    });
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeRowMenu();
      const open = !moreMenu.classList.contains('open');
      moreMenu.classList.toggle('open', open);
      moreBtn.classList.toggle('open', open);
      moreBtn.setAttribute('aria-expanded', String(open));
      if (open) moreMenu.querySelector('button:not(:disabled)')?.focus();
    });
    moreMenu.append(sumItem, linkItem);
    actions.append(shareBtn, vdbBtn, moreBtn, moreMenu);
    head.append(titleWrap, actions);
    const strip = el('div', 'status-strip'); strip.id = 'status-strip'; strip.dataset.statusStrip = ''; strip.setAttribute('role', 'status'); strip.hidden = true;
    const spin = el('span', 'status-spin'); spin.setAttribute('aria-hidden', 'true');
    const stripText = el('span'); stripText.id = 'status-text'; stripText.dataset.statusText = '';
    strip.append(spin, stripText);
    const grid = el('div', 'call-grid'), body = el('section', 'call-body'), rail = el('aside', 'rail');
    body.id = 'call-body'; rail.id = 'call-rail'; rail.setAttribute('aria-label', 'Recording and moments');
    body.addEventListener('scroll', closeCallMenu);
    rail.addEventListener('scroll', closeCallMenu);
    const tabs = el('div', 'tabs'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Call views');
    const thumb = el('i', 'tab-thumb'); thumb.setAttribute('aria-hidden', 'true'); tabs.append(thumb);
    for (const name of ['Summary', 'Transcript', 'Coach']) {
      const tab = button('', '', () => changeTab(name)); tab.id = `tab-${name}`; tab.dataset.tab = name; tab.append(icon(name), doc.createTextNode(name));
      tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', 'tab-content'); tabs.append(tab);
    }
    const pane = el('section', 'tab-content'); pane.id = 'tab-content'; pane.setAttribute('role', 'tabpanel');
    const player = el('div'); player.id = 'player-slot';
    const track = el('div', 'pin-track'); track.id = 'pin-track'; track.setAttribute('aria-label', 'Pinned moments in the recording'); track.hidden = true;
    const ask = el('div'); ask.id = 'ask-box';
    const rest = el('div'); rest.id = 'rail-rest';
    body.append(strip, tabs, pane); rail.append(player, track, ask, rest); grid.append(body, rail); $('content').replaceChildren(head, grid);
    S.playerUrl = null; S.detailStamp = '';
  }
  async function openCall(id) {
    if (typeof id !== 'string' || !id) { showCalls(); return; }
    const fromList = S.view === 'calls' && [...$('content').querySelectorAll('.call-row')].some(r => r.dataset.callId === id);
    const run = async () => {
      go('call'); S.selected = id; S.model = null; S.talkOpen = null; S.arrival = null; counts.delete('player'); S.tab = 'Summary'; S.transcriptQuery = ''; S.ticks = new Map(); S.detailStamp = ''; quoteHide();
      header(); $('content').className = 'content'; $('content').replaceChildren(empty('Opening call…', '')); $('content').setAttribute('aria-busy', 'true');
      await refreshCall(true);
    };
    if (fromList) await pageVT(run, 'fwd', id);
    else { await run(); rise(); }
  }
  async function refreshCall(initial = false) {
    const id = S.selected; if (S.view !== 'call' || !id) return;
    const request = ++S.load;
    try {
      const model = await invoke({ type: 'call', id, open: initial });
      if (request !== S.load || S.selected !== id || S.view !== 'call') return;
      if (!model || model.error || model.ok === false) {
        S.model = null; S.detailStamp = ''; S.playerUrl = null;
        $('content').replaceChildren(empty('This call couldn’t be opened', model && model.message || 'Go back to Calls and try again.'));
        return;
      }
      const first = !S.model;
      S.model = model;
      if (first || !$('call-body')) detailShell();
      renderCall();
    } catch {
      if (request !== S.load || S.selected !== id) return;
      if (initial) $('content').replaceChildren(empty('This call couldn’t be opened', 'Go back to Calls and try again.'));
    } finally { if (request === S.load) $('content').setAttribute('aria-busy', 'false'); }
  }
  /** A percentage that counts up to each new value instead of jumping; screen readers get the value once. */
  const counts = new Map();
  function counting(key, value) {
    const box = el('span', 'counting'), shown = el('span', '', `${value}%`), said = el('span', 'sr', `${value}%`);
    shown.setAttribute('aria-hidden', 'true'); box.append(shown, said);
    const c = counts.get(key) || { at: value };
    c.node = shown; c.target = value; counts.set(key, c);
    if (RM.matches || value <= c.at) { c.at = value; return box; }
    shown.textContent = `${Math.floor(c.at)}%`;
    if (!c.frame) {
      const tick = () => {
        c.at = Math.min(c.target, c.at + Math.max(0.25, (c.target - c.at) * 0.1));
        c.node.textContent = `${Math.floor(c.at)}%`;
        c.frame = c.at < c.target ? root.requestAnimationFrame(tick) : 0;
      };
      c.frame = root.requestAnimationFrame(tick);
    }
    return box;
  }
  function keepFocus(container) {
    const focused = doc.activeElement;
    if (!container || !container.contains(focused) || focused.tagName === 'INPUT') return () => {};
    const key = node => [node.tagName, node.getAttribute('aria-label'), node.textContent].join('|');
    const wanted = key(focused);
    const matches = () => [...container.querySelectorAll('button, [tabindex]')].filter(node => key(node) === wanted);
    const index = matches().indexOf(focused);
    return () => { const replacement = matches()[index]; if (replacement) replacement.focus({ preventScroll: true }); };
  }
  function renderCallHeader(m) {
    const meta = $('call-meta'), parts = [], date = time(m.startedAt);
    if (Number.isFinite(date)) {
      const d = new Date(date);
      parts.push(el('span', '', `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) })}, ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`));
    }
    const len = duration(m.durationSec);
    if (len) parts.push(el('span', '', len));
    const app = appInfo(m.windowApp);
    if (app.name) {
      const where = el('span');
      where.append(glyph(m.windowApp, true), doc.createTextNode(app.name));
      parts.push(where);
    }
    const nodes = [];
    parts.forEach((part, i) => {
      if (i > 0) nodes.push(el('span', '', '·'));
      nodes.push(part);
    });
    $('call-title').textContent = m.title || 'Meeting';
    meta.replaceChildren(...nodes);
    const summaryReady = ['ready', 'markdown'].includes(page.summary.summaryState(m).kind);
    const actions = callHeaderActions(m, { summaryReady });
    const shareBtn = $('share-call');
    if (shareBtn) {
      shareBtn.disabled = actions.share.disabled;
      shareBtn.dataset.tip = actions.share.tip;
      shareBtn.setAttribute('aria-description', actions.share.tip);
      if (actions.share.disabled && shareBtn.classList.contains('copied')) {
        clearTimeout(S.shareTimer);
        shareBtn.classList.remove('copied');
        shareBtn.querySelector('svg')?.replaceWith(headerIcon('link', 14));
        shareBtn.querySelector('span').textContent = 'Share';
      } else if (!shareBtn.classList.contains('copied')) {
        shareBtn.querySelector('span').textContent = actions.share.label;
      }
    }
    const vdbBtn = $('open-videodb');
    if (vdbBtn) {
      vdbBtn.disabled = actions.openVdb.disabled;
      vdbBtn.dataset.tip = actions.openVdb.tip;
      vdbBtn.setAttribute('aria-description', actions.openVdb.tip);
      if (actions.openVdb.disabled && vdbBtn.classList.contains('opening')) {
        clearTimeout(S.vdbTimer);
        vdbBtn.classList.remove('opening');
        vdbBtn.querySelector('span').textContent = 'Open in VideoDB';
      } else if (!vdbBtn.classList.contains('opening')) {
        vdbBtn.querySelector('span').textContent = actions.openVdb.label;
      }
    }
    const sumItem = $('call-menu-summary');
    if (sumItem) sumItem.disabled = actions.menu[0].disabled;
    const linkItem = $('call-menu-link');
    if (linkItem) {
      linkItem.disabled = actions.menu[1].disabled;
      linkItem.dataset.action = actions.menu[1].id;
      linkItem.querySelector('span').textContent = actions.menu[1].label;
    }
  }
  function renderStatusStrip(m) {
    const strip = $('status-strip'), stripText = $('status-text');
    if (!strip || !stripText) return;
    const status = page.summary.notesStatus(m);
    strip.hidden = !status;
    stripText.textContent = status ? status.label : '';
  }
  function renderCall() {
    const m = S.model;
    const signature = JSON.stringify([m.title, m.startedAt, m.durationSec, m.windowApp, m.attendees, m.summaryData, m.summary, m.segments, m.metrics, m.mutedNote, m.people, m.coach, m.coachStatus, m.summaryTimedOut, m.pending, m.recording, m.embed, m.ticks, m.pins, m.hasPage, m.pageOffer, m.pagePublishable]);
    if (signature === S.detailStamp) return;
    S.detailStamp = signature;
    const restoreFocus = keepFocus($('content'));
    quoteHide();
    renderCallHeader(m);
    renderStatusStrip(m);
    // Do not disturb a transcript search caret when processing status changes.
    const focused = doc.activeElement, editing = focused && focused.id === 'transcript-search', cursor = editing ? focused.selectionStart : 0;
    const scroll = $('call-body').scrollTop;
    // The summary (or the coach's notes) arrives while its tab shows: its lines rise in, then each time glows once.
    const now = { summary: page.summary.summaryState(m).kind, coach: Boolean(m.pending && m.pending.coach) }, was = S.arrival;
    const arrive = Boolean(was) && ((S.tab === 'Summary' && !['ready', 'markdown'].includes(was.summary) && ['ready', 'markdown'].includes(now.summary)) || (S.tab === 'Coach' && was.coach && !now.coach));
    S.arrival = now;
    renderTab(arrive); page.rail.render(ctx);
    $('call-body').scrollTop = scroll;
    restoreFocus();
    if (editing && $('transcript-search')) { $('transcript-search').focus({ preventScroll: true }); $('transcript-search').setSelectionRange(cursor, cursor); }
  }
  const TABS = ['Summary', 'Transcript', 'Coach'];
  let tabSeq = 0;
  function changeTab(name) {
    if (!TABS.includes(name) || !S.model || name === S.tab) return;
    const dir = TABS.indexOf(name) > TABS.indexOf(S.tab) ? 1 : -1, html = doc.documentElement, pane = $('tab-content');
    S.tab = name; quoteHide(); html.style.setProperty('--dir', dir);
    if (RM.matches || typeof doc.startViewTransition !== 'function') {
      renderTab(); pane.classList.remove('tab-in'); void pane.offsetWidth; pane.classList.add('tab-in'); return;
    }
    // The content's snapshots are drawn over the page, so they are clipped to the column's visible part.
    const clip = () => {
      const body = $('call-body').getBoundingClientRect(), r = $('tab-content').getBoundingClientRect();
      html.style.setProperty('--vt-clip-top', `${Math.max(0, body.top - r.top)}px`);
      html.style.setProperty('--vt-clip-height', `${Math.max(0, body.bottom - Math.max(body.top, r.top))}px`);
    };
    const seq = ++tabSeq; clip(); pane.style.viewTransitionName = 'vt-tab';
    const vt = doc.startViewTransition(() => { renderTab(); clip(); });
    vt.ready.catch(() => {});
    vt.finished.catch(() => {}).then(() => { if (seq === tabSeq && $('tab-content')) $('tab-content').style.viewTransitionName = ''; });
  }
  /** The thumb sits under the picked tab; it slides there, except the first time. */
  function moveThumb() {
    const thumb = doc.querySelector('.tab-thumb'), on = doc.querySelector(`[data-tab="${S.tab}"]`);
    if (!thumb || !on || !on.offsetWidth) return;
    const first = !thumb.dataset.placed;
    if (first) thumb.style.transition = 'none';
    thumb.style.width = `${on.offsetWidth}px`; thumb.style.transform = `translateX(${on.offsetLeft}px)`;
    if (first) { void thumb.offsetWidth; thumb.style.transition = ''; thumb.dataset.placed = '1'; thumb.parentElement.classList.add('sliding'); }
  }
  function renderTab(arrive = false) {
    const pane = $('tab-content'); pane.replaceChildren();
    doc.querySelectorAll('[data-tab]').forEach((tab) => { const selected = tab.dataset.tab === S.tab; tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1; });
    // Coach waits with a small dot until its notes are written, then counts them.
    const coachTab = $('tab-Coach'), waiting = Boolean(S.model.pending && S.model.pending.coach), count = waiting ? 0 : page.coach.coachCount(S.model);
    if (coachTab && waiting !== Boolean(coachTab.querySelector('.tab-dot'))) {
      if (waiting) { const dot = el('i', 'tab-dot'); dot.setAttribute('aria-label', 'Not ready yet'); coachTab.append(dot); } else coachTab.querySelector('.tab-dot').remove();
    }
    if (coachTab) {
      const shown = coachTab.querySelector('.tab-count');
      if (!count) { if (shown) shown.remove(); } else if (shown) shown.textContent = String(count); else coachTab.append(el('span', 'tab-count', count));
    }
    moveThumb();
    pane.setAttribute('aria-labelledby', `tab-${S.tab}`);
    if (S.tab === 'Summary') page.summary.render(ctx, pane);
    else if (S.tab === 'Transcript') page.transcript.render(ctx, pane);
    else page.coach.render(ctx, pane);
    if (arrive) {
      const lines = [...pane.querySelectorAll('.read, p, .jump, h3, li, .score, .coach-lede > *, .ctip')].filter((n) => !n.parentElement.closest('li, .ctip'));
      lines.forEach((n, i) => { n.classList.add('rv'); n.style.animationDelay = `${i * 40}ms`; });
      pane.querySelectorAll('.rv .time-chip').forEach((c, i) => { c.style.animationDelay = `${lines.length * 40 + 160 + i * 40}ms`; });
    }
  }
  function skeleton(pane, widths) {
    const box = el('div', 'skeleton'); box.setAttribute('aria-label', 'Writing…');
    for (const w of widths) { const line = el('div', 'sk'); line.style.width = `${w}%`; box.append(line); }
    pane.append(box);
  }
  /** The call page's modules (call-*.js) get what they share with this file: its builders, the player's seek and the state. */
  const ctx = { doc, S, RM, el, button, icon, chip, seek, action, invoke, notice, quoteShow, quoteHide, changeTab, skeleton, counting, safeEmbed, page };
  // The button shimmers while its step runs, then morphs into the setup state.
  function connecting(label, id, message) {
    const b = button(label, 'button primary', async () => {
      if (b.classList.contains('busy')) return;
      b.classList.add('busy'); b.setAttribute('aria-busy', 'true');
      try { await action(message); } finally { b.classList.remove('busy'); b.removeAttribute('aria-busy'); }
    });
    return b;
  }
  /**
   * The window's connect card (lib/connect-card.js cardView, from main), in the Connect page's style: one grouped list
   * of numbered steps, each with its button; the choice of Claude or ChatGPT first when none is chosen; Try it once
   * set up. Its buttons go to main as { type: 'card', act, value }.
   */
  function connectCard(v) {
    if (!v || typeof v !== 'object') return null;
    const box = el('section', 'connect-card'), group = el('div', 'connect-group'), card = (act, value) => action({ type: 'card', act, ...(value ? { value } : {}) });
    const head = el('h3', '', text(v.title)); if (text(v.info)) head.append(' ', infoMark(text(v.info)));
    box.id = 'connect-card'; box.append(head);
    if (v.step === 'done') {
      const foot = el('div', 'connect-card-foot');
      foot.append(button('Later', 'button small', () => card('not-now')), button(v.tryIt, 'button primary small', () => card('try')));
      box.append(foot);
      return box;
    }
    if (v.step === 'choice') {
      for (const c of list(v.choices)) {
        const row = el('div', 'connect-row'), label = el('span', 'connect-label');
        label.append(el('strong', '', text(c.label)));
        row.append(mark(c.id), label, button('Make default', 'button outline small', () => card('pick', c.id))); group.append(row);
      }
    } else {
      for (const step of list(v.steps)) {
        const row = el('div', `connect-row${step.done ? ' done' : ''}`), label = el('span', 'connect-label');
        label.append(el('strong', '', text(step.title)));
        row.append(el('span', 'step-n', step.done ? '✓' : String(step.n)), label);
        if (step.action) row.append(button(text(step.action.label), step.n === 3 ? 'button primary small' : 'button outline small', () => card(step.action.id)));
        group.append(row);
      }
    }
    box.append(group);
    const foot = el('div', 'connect-card-foot');
    foot.append(button(text(v.notNow) || 'Not now', 'button small', () => card('not-now')));
    box.append(foot);
    if (v.nudge) { const p = el('p', 'fine', `${text(v.nudge.text)} `); p.append(button(text(v.nudge.label), 'button small', () => card('get-claude'))); box.append(p); }
    return box;
  }
  /** Whether Claude Code found VideoDB in the Claude account waiting for its sign-in (assistants.claudeMcp, behind its flag). */
  function claudeSignIn(assistants) {
    const m = assistants && assistants.claudeMcp;
    return Boolean(m && m.account && m.accountHealth === 'needs-auth');
  }
  function renderConnect() {
    const email = text(S.state.account && S.state.account.email), signedIn = Boolean(S.state.account && S.state.account.signedIn);
    const stamp = JSON.stringify([S.state.routes, S.state.assistants && S.state.assistants.claudeMcp, S.state.connected, S.state.agents, email, signedIn, S.state.connectCard, S.state.others]);
    if (S.connectStamp === stamp && $('content').classList.contains('connect-content')) return;
    const restoreFocus = keepFocus($('content'));
    S.connectStamp = stamp; $('content').className = 'content connect-content';
    // One grouped list: Claude, ChatGPT and other apps, each with its state and its buttons on the right; then
    // Developer tools, quietly, when Claude Code or Codex is here.
    const wrap = el('section', 'connect'), group = el('div', 'connect-group');
    // Signed out, Claude, ChatGPT and other apps need the account: one line in their place; Developer tools stay.
    const lede = el('p', 'lede', signedIn ? 'Ask about any call in Claude or ChatGPT' : 'Sign in to use your calls in Claude or ChatGPT');
    if (signedIn) lede.append(' ', infoMark('Nothing is shared until you ask. Your calls stay in your VideoDB account.'));
    wrap.append(lede);
    const card = signedIn ? connectCard(S.state.connectCard) : null;
    if (card) wrap.append(card);
    const connected = S.state.connected && typeof S.state.connected === 'object' ? S.state.connected : {};
    // One row each: the logo says the state (faded until set up; its tip says what it is), one quiet action, and ⋯ for
    // the rest. No status words on the row.
    for (const id of signedIn ? ['claude', 'chatgpt'] : []) {
      const route = list(S.state.routes).find((r) => r.id === id) || { id, name: id === 'claude' ? 'Claude' : 'ChatGPT', state: 'none' };
      const row = el('div', 'connect-row'), label = el('span', 'connect-label'), actions = el('div', 'connect-actions');
      const setUp = route.state === 'setup' || route.state === 'connected';
      const signIn = !setUp && id === 'claude' && claudeSignIn(S.state.assistants);
      const logo = mark(id);
      const line = route.state === 'connected' && text(connected[id]?.line);
      tipped(logo, setUp ? (line ? line.replace(/^✓\s*/, '') : route.found === 'account' ? `Set up · found in your ${route.name} account` : 'Set up')
        : signIn ? 'Sign in to VideoDB in Claude' : route.found === 'codex' ? 'Set up in Codex' : `Connect ${route.name}`);
      logo.tabIndex = 0;
      if (!setUp) logo.classList.add('off');
      label.append(el('strong', '', route.name));
      if (setUp) {
        actions.append(button('Check', 'button small', () => action({ type: 'ask', assistant: id, check: true })));
        const more = button('⋯', 'more', () => openMenu(more, [['Connect again', () => action({ type: 'connect', assistant: id })]]));
        more.setAttribute('aria-label', `More for ${route.name}`); actions.append(more);
      } else if (signIn) {
        // Claude Code sees VideoDB in the Claude account, not signed in there yet: VideoDB's page in Claude's directory.
        actions.append(button('Open Claude', 'button tonal small', () => action({ type: 'claude-connectors' })));
      } else {
        const go = connecting('Connect', id, { type: 'connect', assistant: id }); go.className = 'button tonal small'; actions.append(go);
      }
      row.append(logo, label, actions); group.append(row);
    }
    if (signedIn) {
      const other = el('div', 'connect-row'), label = el('span', 'connect-label'), actions = el('div', 'connect-actions');
      const name = el('strong', '', 'Other apps'); name.append(' ', infoMark('Cursor, Claude Code and any app that takes an MCP server'));
      label.append(name);
      actions.append(button('Copy MCP address', 'button small', () => action({ type: 'copy-address' })));
      other.append(mark('other'), label, actions); group.append(other);
    }
    // Developer tools: a Call.md skill in Claude Code or Codex on this computer tells it where your calls are. One
    // quiet toggle each, its name only; the tip says what a click does.
    const agents = list(S.state.agents);
    if (agents.length) {
      const dev = el('div', 'connect-row dev-tools'), label = el('span', 'connect-label'), actions = el('div', 'connect-actions');
      const name = el('strong', '', 'Developer tools'); name.append(' ', infoMark('A Call.md skill lets Claude Code or Codex find your calls on this computer.'));
      label.append(name);
      for (const agent of agents) {
        const nm = text(agent.name);
        const b = button(nm, 'button small agent-toggle', agent.plugin || agent.other ? null : () => action({ type: agent.added ? 'skill-remove' : 'skill-add', agent: agent.id }));
        b.setAttribute('aria-pressed', String(Boolean(agent.added || agent.plugin)));
        if (agent.plugin || agent.other) b.disabled = true;
        tipped(b, agent.plugin ? `${nm}: Call.md plugin` : agent.other ? `${nm}: another skill has this name` : agent.added ? `Remove from ${nm}` : `Add to ${nm}`);
        actions.append(b);
      }
      dev.append(mark('other'), label, actions); group.append(dev);
    }
    if (group.childElementCount) wrap.append(group);
    if (signedIn && email) wrap.append(el('p', 'fine', `Signed in as ${email}`));
    $('content').replaceChildren(wrap); restoreFocus();
  }
  function showConnect() {
    const from = S.view;
    go('connect'); S.selected = null; S.model = null; S.load++; S.playerUrl = null; quoteHide(); header(); renderConnect();
    if (from !== 'connect') rise();
  }
  // Parse the bundled page once, off the open path. Only static labels and SVGs are copied.
  let settingsPage;
  invoke({ type: 'settings-template' }).then(html => {
    if (typeof html !== 'string') return;
    settingsPage = new DOMParser().parseFromString(html, 'text/html');
    if (S.view === 'settings') paintSettingsShell();
  });
  let requestedTab, settingsRows;
  function paintSettingsShell() {
    const shell = el('div', 'settings-loading');
    shell.setAttribute('aria-hidden', 'true');
    if (!settingsPage) {
      shell.append(el('div', 'sk'));
      $('content').replaceChildren(shell);
      return;
    }
    const page = settingsPage;
    const panel = page.getElementById('tab-' + requestedTab) || page.getElementById('tab-general');
    const tabs = el('nav');
    const navButtons = [...page.querySelectorAll('.tabs button')];
    const navItem = (button) => {
      const label = el(button.getAttribute('aria-controls') === panel.id ? 'strong' : 'span');
      label.append(button.querySelector('svg').cloneNode(true), el('span', '', button.textContent));
      return label;
    };
    for (const button of navButtons.slice(0, -1)) tabs.append(navItem(button));
    tabs.append(el('div', 'nav-spacer'));
    const foot = el('div', 'nav-foot');
    if (navButtons.length) foot.append(navItem(navButtons.at(-1)));
    tabs.append(foot);
    const main = el('div', 'settings-main');
    const panelWrap = el('div', 'settings-panel');
    const linux = root.callmd.platform === 'linux';
    const rows = settingsRows || {};
    const visible = {
      'login-row': rows.login, 'update-quit-row': rows.updates, 'credits-row': rows.credits,
      'muted-row': rows.muted && !linux, 'calls-head': !linux, 'calls-card': !linux, 'call-row': !linux, 'stop-row': !linux,
      'screen-row': !linux, 'quality-row': !linux, 'screen-audio': linux, 'ask-signed-out': !rows.credits, 'ask-default': rows.credits, 'ai-advanced': rows.credits,
    };
    for (const group of panel.children) {
      if (!(visible[group.id] ?? !group.hidden)) continue;
      if (group.classList.contains('page-title')) {
        const heading = el('h1', '', (group.querySelector('h1') || group).textContent);
        if (group.querySelector('.info')) heading.append(page.querySelector('#quiet-stop-info svg').cloneNode(true));
        panelWrap.append(heading);
        continue;
      }
      if (group.classList.contains('adv-wrap')) {
        const adv = el('div', 'adv-wrap');
        const btn = group.querySelector('.adv-btn');
        const head = el('div', 'adv-btn');
        head.append(
          btn.querySelector('svg').cloneNode(true),
          el('span', '', group.querySelector('[id$="-advanced-head"]').textContent),
          el('span', 'adv-hint', btn.querySelector('.adv-hint').textContent)
        );
        adv.append(head);
        panelWrap.append(adv);
        continue;
      }
      if (group.matches('.seg-head, .lede')) {
        const heading = el(group.matches('.lede') ? 'p' : 'h2', '', group.textContent);
        if (group.querySelector('.info')) heading.append(page.querySelector('#quiet-stop-info svg').cloneNode(true));
        panelWrap.append(heading);
        continue;
      }
      const card = el('section', group.id);
      for (const assistant of group.querySelectorAll('.asst')) {
        const row = el('div', 'assistant', assistant.querySelector('.nm').firstChild.textContent.trim());
        row.prepend(mark(assistant.dataset.assistant));
        row.append(el('i', 'sk'));
        card.append(row);
      }
      for (const source of group.querySelectorAll('.row')) {
        if (!(visible[source.id] ?? !source.hidden)) continue;
        const label = source.querySelector('label') || source.firstElementChild;
        const row = el('div', source.classList.contains('stack') ? 'stack' : '', label.firstChild?.textContent || '');
        if (source.querySelector('.keys') && root.callmd.platform === 'darwin') row.classList.add('with-hint');
        if (source.querySelector('#auth') || (source.querySelector('#update-check') && rows.updates)) row.classList.add('with-hint');
        if (source.id === 'during-row') row.textContent = label.textContent;
        if (source.querySelector('#summary-info') && rows.summaryChoice) {
          const name = el('span', 'summary-name', row.textContent);
          const info = el('i');
          info.append(source.querySelector('#summary-info svg').cloneNode(true));
          name.append(info);
          row.replaceChildren(name);
          if (rows.summaryWidth) {
            const engines = el('i', 'sk summary-engines');
            engines.style.width = rows.summaryWidth + 'px';
            row.append(engines);
          }
        } else if (source.querySelector('.info:not(#summary-info)')) row.append(page.querySelector('#quiet-stop-info svg').cloneNode(true));
        if (source.id === 'screen-audio') row.append(el('span', '', source.lastElementChild.textContent));
        else {
          const kind = source.querySelector(':scope > input') ? 'toggle' : source.querySelector(':scope > .seg') ? 'wide' : '';
          row.append(el('i', 'sk ' + kind));
        }
        card.append(row);
      }
      if (group.id === 'summary-card' && rows.summary) {
        const prompt = el('i', 'sk prompt');
        prompt.style.height = rows.promptHeight + 'px';
        card.append(prompt);
      }
      if (group.id === 'meetings-card') {
        const status = el('div', 'meeting-status');
        status.style.minHeight = (rows.updated ? 56 : rows.configured ? 47 : 39) + 'px';
        status.append(el('i', 'sk'));
        card.append(status);
      }
      if (card.childElementCount) panelWrap.append(card);
    }
    main.append(panelWrap, el('footer', '', page.getElementById('msg').textContent));
    shell.append(tabs, main);
    $('content').replaceChildren(shell);
  }
  function settingsBounds() {
    const r = $('content').getBoundingClientRect();
    send({ type: 'settings-bounds', rect: { x: r.left, y: r.top, width: r.width, height: r.height } });
  }
  function showSettings(tab, rows) {
    requestedTab = { ask: 'ai', assistants: 'ai', coach: 'transcript', about: 'account' }[tab] || tab;
    settingsRows = rows;
    go('settings'); S.selected = null; S.model = null; S.load++; S.playerUrl = null; S.listStamp = ''; S.connectStamp = ''; quoteHide(); header();
    $('content').className = 'content settings-content'; $('content').setAttribute('aria-busy', 'false');
    paintSettingsShell();
    settingsBounds();
  }
  new ResizeObserver(() => { if (S.view === 'settings') settingsBounds(); }).observe($('content'));
  new ResizeObserver(() => placeGlide(glideAt, false)).observe(doc.querySelector('.sidebar'));
  if (doc.fonts) doc.fonts.ready.then(() => placeGlide(glideAt, false));
  function receiveState(state) {
    if (!state || typeof state !== 'object') return;
    S.state = { ...state, calls: list(state.calls), routes: list(state.routes) }; S.stateAt = Date.now();
    const ids = new Set(S.state.calls.map((c) => c && c.id));
    if (S.knownIds) for (const id of ids) if (!S.knownIds.has(id)) S.arrived.set(id, Date.now());
    S.knownIds = ids;
    // A call that finishes processing while the window is open says Ready for a moment, and once in a notice.
    for (const call of S.state.calls) {
      if (call.state === 'processing') S.processing.add(call.id);
      else if (S.processing.delete(call.id) && call.state === 'ready') {
        S.justReady.set(call.id, Date.now());
        if (S.view !== 'call' || S.selected !== call.id) notice(`${call.title || 'Your call'} is ready`);
        setTimeout(() => { S.justReady.delete(call.id); if (S.view === 'calls') renderList(); }, 3200);
      }
    }
    header();
    if (S.view === 'calls') renderList(); else if (S.view === 'connect') renderConnect(); else if (S.view === 'call') page.rail.updateAsk(ctx);
    $('content').setAttribute('aria-busy', 'false');
  }
  async function refreshState() {
    if (S.pending) return; S.pending = true;
    try { receiveState(await invoke({ type: 'state' })); }
    catch { if (!S.state.calls.length && S.view === 'calls') { S.listStamp = ''; $('content').replaceChildren(empty('Calls couldn’t be loaded', 'Try closing and reopening this window.')); } }
    finally { S.pending = false; $('content').setAttribute('aria-busy', 'false'); }
  }
  $('nav-calls').addEventListener('click', () => showCalls()); $('back').addEventListener('click', () => showCalls());
  $('nav-connect').addEventListener('click', showConnect);
  $('settings').addEventListener('click', () => send({ type: 'settings' }));
  $('add-credit').addEventListener('click', () => action({ type: 'credits' }));
  $('record').addEventListener('click', () => action({ type: 'record' }));
  $('stop').addEventListener('click', () => action({ type: 'stop' }));
  $('call-search').addEventListener('input', (e) => { S.query = e.target.value; renderList(); });
  doc.addEventListener('pointerdown', (e) => {
    if (rowMenu && !rowMenu.menu.contains(e.target) && !rowMenu.more.contains(e.target)) closeRowMenu();
    if (callMenuOpen() && !e.target.closest('#call-more, #call-more-menu')) closeCallMenu();
  });
  $('content').addEventListener('scroll', () => { closeRowMenu(); closeCallMenu(); });
  doc.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); showCalls(true); }
    // ⌘, (Ctrl+, on Windows and Linux) opens Settings here; on a Mac the menu's Settings catches it first.
    else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === ',') { e.preventDefault(); send({ type: 'settings' }); }
    else if (e.key === 'Escape') {
      quoteHide();
      if (callMenuOpen()) { $('call-more')?.focus({ preventScroll: true }); closeCallMenu(); }
      else if (rowMenu) { rowMenu.more.focus({ preventScroll: true }); closeRowMenu(); }
      else if (S.view === 'call') showCalls();
    } else if (['ArrowUp', 'ArrowDown'].includes(e.key) && e.target.closest('#call-more-menu')) {
      const items = [...$('call-more-menu').querySelectorAll('button:not(:disabled)')];
      const idx = items.indexOf(e.target);
      if (items.length) {
        e.preventDefault();
        items[(idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
      }
    } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) && e.target.matches('[role=tab]')) {
      const tabs = [...doc.querySelectorAll('[role=tab]')], index = tabs.indexOf(e.target);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (index + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      e.preventDefault(); changeTab(tabs[next].dataset.tab); tabs[next].focus();
    } else if (['ArrowUp', 'ArrowDown'].includes(e.key) && e.target.matches('.call-row')) {
      const rows = [...doc.querySelectorAll('.call-row')], next = rows.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1);
      if (rows[next]) { e.preventDefault(); rows[next].focus(); }
    }
  });
  // The call shown, for ui/ask-here.js (Answer in Call.md).
  root.callmdSelectedCall = () => (S.view === 'call' ? S.selected : null);
  root.callmdRefreshAsk = () => { if (S.view === 'call') page.rail.updateAsk(ctx); }; // ui/ask-here.js, after an answer ends
  root.callmd.on('app', (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'state') receiveState(message.state);
    else if (message.type === 'open') {
      if (message.row) {
        focusRow = message.row;
        S.query = $('call-search').value = '';
        showCalls();
      } else if (message.id) openCall(message.id);
      else if (message.view === 'connect') showConnect();
      else if (message.view === 'settings') { if (S.view !== 'settings') showSettings(message.tab, message.rows); }
      else showCalls(message.search === true);
    } else if (message.type === 'settings-closed') { if (S.view === 'settings') showCalls(); }
    else if (message.type === 'refresh') { refreshState(); if (S.view === 'call') refreshCall(); }
    else if (message.type === 'notice' || message.type === 'error') notice(message.message || 'Please try again.');
  });
  // The recording's time counts on between state updates.
  setInterval(() => {
    const r = S.state.recording || {};
    if (r.active && !r.paused && sec(r.elapsedSec) !== null) $('rec-clock').textContent = clock(r.elapsedSec + (Date.now() - (S.stateAt || Date.now())) / 1000);
  }, 1000);
  send({ type: 'ready' });
  root.requestIdleCallback(() => send({ type: 'warm-settings' }), { timeout: 1000 });
  refreshState();
  // Main refreshes the visible window every three seconds; do not run a second disk poll here.
  doc.addEventListener('visibilitychange', () => { if (!doc.hidden) { refreshState(); if (S.view === 'call') refreshCall(); } });
})(typeof window !== 'undefined' ? window : null);
