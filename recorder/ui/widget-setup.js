'use strict';

/* Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): Setup cards: sign-in, permissions, the AI apps and ready. */

// ------------------------------------------------------------ setup cards
//
// Connect, Permissions and Ready (main.js setupPill): the step dots, a line
// and its explanation, a row per permission, and one row of buttons.

const isSetup = (p) => Boolean(p && p.kind === 'setup');
const setupGlyphs = {
  mic: 'microphone',
  screen: 'monitor',
  record: 'record',
  transcript: 'transcript',
  assistant: 'sparkle',
};

function setupIcon(name) {
  const svg = icon(setupGlyphs[name], 'auto');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  return svg;
}


// Use the existing marks as alpha masks so both follow the text colour, including Claude's coloured mark.
// Data URLs keep the controls' image policy restricted to embedded images.
function connectPair(list, menu = false) {
  const box = el('div', 'su-choices');
  for (const c of list) {
    const b = el('button', 'su-choice');
    b.type = 'button';
    if (menu) b.setAttribute('role', 'menuitem');
    const svg = MARKS[c.mark].replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ');
    b.style.setProperty('--mark', `url("data:image/svg+xml,${encodeURIComponent(svg)}")`);
    b.append(el('b', '', c.title));
    const action = c.tip || `Connect ${c.title}`;
    setTip(b, action);
    if (menu && c.mark === 'claude') {
      menuHelp(b, 'claude', 'Claude is recommended');
      b.dataset.tip = action + ' · ' + b.dataset.tip;
    }
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      c.onClick();
    });
    box.append(b);
  }
  if (!menu) box.append(infoMark('Claude is recommended'));
  return box;
}

/** An ⓘ that explains on hover or focus (the tooltips read data-tip), reachable by keyboard. */
function infoMark(text) {
  const b = el('button', 'su-info');
  b.type = 'button';
  const svg = icon('info', 'auto');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  b.append(svg);
  setTip(b, text);
  b.addEventListener('focus', () => { if (b.matches(':focus-visible')) tipShow(b, true); });
  b.addEventListener('blur', () => { if (tipOn === b) tipHide(true); });
  b.addEventListener('click', (e) => e.stopPropagation());
  return b;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// slot: the card's own ('setup', or 'connect' for the connect card, which is drawn the same way).
function setupButton(a, slot = 'setup') {
  const b = el('button', `btn${a.primary ? ' primary' : ''}${a.quiet ? ' quiet' : ''}`, a.label);
  b.type = 'button';
  b.disabled = Boolean(a.disabled);
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    send({ type: 'pill-action', id: a.id, slot });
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

// "Show me" on the reopen cards: a small drawn System Settings row named Call.md whose switch turns on, again and
// again, so the person sees which switch to turn (an earlier version's row may sit beside it, already on).
let howtoOpen = false;
let howtoFor = '';
function howtoPicture() {
  const box = el('div', 'howto');
  box.setAttribute('aria-hidden', 'true');
  box.innerHTML =
    '<div class="howto-pane"><div class="howto-head">Screen &amp; System Audio Recording</div>' +
    '<div class="howto-row dim"><span class="howto-app"></span><span class="howto-name">Another app</span><span class="howto-sw on"><i></i></span></div>' +
    '<div class="howto-row"><span class="howto-app me"></span><span class="howto-name">Call.md</span><span class="howto-sw turn"><i></i></span><span class="howto-tap"></span></div></div>';
  return box;
}
/** The Show me toggle for a card about `about` (its text): the picture opens and closes in place. */
function howtoButton(about, rerender, className) {
  if (howtoFor !== about) {
    howtoFor = about;
    howtoOpen = false;
  }
  const b = el('button', className, howtoOpen ? 'Hide' : 'Show me');
  b.type = 'button';
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    howtoOpen = !howtoOpen;
    resizeSmoothly(rerender);
  });
  return b;
}

function fillSetup(p) {
  if (!(Number(p.autoClose) > 0)) setupAuto = null;
  else if (!setupAuto || setupAuto.text !== p.text) setupAuto = { text: p.text, at: Date.now() + Number(p.autoClose) };
  if (!isSetup(p)) return;
  const slot = p.slot || 'setup';
  const nodes = [];
  const head = el('div', 'su-head');
  head.append(el('span', '', p.tag || 'Set up Call.md'));
  // The connect card (dots: false) has numbered steps of its own, and no dots.
  if (p.dots !== false) {
    const dots = el('span', 'su-dots');
    const at = Number.isInteger(p.dot) ? p.dot : p.step;
    for (let i = 0; i < (p.steps || 3); i += 1) dots.append(el('i', i === at ? 'on' : i < at ? 'done' : ''));
    head.append(dots);
  }
  head.append(el('span', 'su-gap'));
  if (p.closable) {
    // p.skip: the × skips this step (its word shows on hover) instead of closing setup.
    const x = el('button', p.skip ? 'close skip' : 'close');
    x.type = 'button';
    const label = p.skipLabel || 'Skip';
    x.setAttribute('aria-label', p.skip ? label : 'Close setup');
    if (!p.skip) setTip(x, 'Close setup');
    const closeIcon = icon('x', 'auto');
    closeIcon.setAttribute('aria-hidden', 'true');
    closeIcon.setAttribute('focusable', 'false');
    x.append(closeIcon);
    if (p.skip) x.prepend(el('span', '', label));
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      send({ type: 'pill-action', id: p.skip || 'dismiss', slot });
    });
    head.append(x);
  }
  nodes.push(head);
  if (p.text) {
    const t = el('div', 'su-text', p.text);
    if (p.info) t.append(' ', infoMark(p.info)); // what needs explaining, on hover or focus (the connect card)
    if (p.sub) t.append(el('span', 'su-sub', p.sub));
    nodes.push(t);
  }
  if (Array.isArray(p.features) && p.features.length) {
    const list = el('div', 'su-feat');
    for (const f of p.features) {
      const row = el('div');
      if (setupGlyphs[f.icon]) row.append(setupIcon(f.icon));
      row.append(document.createTextNode(f.text));
      list.append(row);
    }
    nodes.push(list);
  }
  if (p.note) nodes.push(el('div', 'su-note', p.note));
  const actions = (p.actions || []).slice();
  if (Array.isArray(p.choices) && p.choices.length) nodes.push(connectPair(p.choices.map((c) => ({ ...c, onClick: () => send({ type: 'pill-action', id: c.id, slot }) }))));
  if (Array.isArray(p.rows) && p.rows.length) {
    const list = el('div', 'su-perms');
    for (const r of p.rows) {
      const row = el('div', `su-perm${r.done ? ' ok' : ''}`);
      const ic = el('span', 'su-ic');
      ic.append(setupIcon(r.id === 'mic' ? 'mic' : 'screen'));
      const t = el('span', 't', r.title);
      if (r.sub) t.append(el('small', '', r.sub));
      row.append(ic, t);
      if (r.done) row.append(el('span', 'su-check', '✓'));
      else if (r.action) row.append(setupButton(r.action, slot));
      list.append(row);
    }
    nodes.push(list);
  }
  // The connect card's steps: a number each (a tick once done), the words, and the step's button.
  if (Array.isArray(p.numbered) && p.numbered.length) {
    const list = el('div', 'su-perms su-steps');
    for (const r of p.numbered) {
      const row = el('div', `su-perm${r.done ? ' ok' : ''}`);
      row.append(el('span', 'su-ic su-n', r.done ? '✓' : String(r.n)), el('span', 't', r.title));
      if (r.action) row.append(setupButton(r.action, slot));
      list.append(row);
    }
    nodes.push(list);
  }
  if (actions.length) {
    const row = el('div', 'su-row');
    for (const a of actions) {
      if (a.push || a.primary) row.append(el('span', 'su-gap'));
      row.append(setupButton(a, slot));
    }
    // One gap only, before the first pushed button.
    const gaps = row.querySelectorAll('.su-gap');
    for (let i = 1; i < gaps.length; i += 1) gaps[i].remove();
    nodes.push(row);
  }
  // Small print under the button, read with it (the first card: usage data).
  if (p.fine) {
    const line = el('div', 'su-fine', p.fine);
    line.id = 'su-fine';
    nodes[nodes.length - 1].querySelector('.btn.primary')?.setAttribute('aria-describedby', line.id);
    nodes.push(line);
  }
  // The reopen card: Show me opens the picture of the switch to turn on.
  if (p.howto) {
    nodes.push(howtoButton(String(p.sub || p.text || ''), () => fillSetup(p), 'su-link'));
    if (howtoOpen) nodes.push(howtoPicture());
  }
  if (p.link) {
    const a = el('button', 'su-link', p.link.label);
    a.type = 'button';
    a.addEventListener('click', (e) => {
      e.stopPropagation();
      send({ type: 'pill-action', id: p.link.id, slot });
    });
    nodes.push(a);
  }
  // The connect card: "Claude works best in its app. Get Claude", then the plans' small print.
  if (p.nudge) {
    const line = el('div', 'su-fine', `${p.nudge.text} `);
    const a = el('button', 'btn quiet', p.nudge.label);
    a.type = 'button';
    a.addEventListener('click', (e) => {
      e.stopPropagation();
      send({ type: 'pill-action', id: p.nudge.id, slot });
    });
    line.append(a);
    nodes.push(line);
  }

  setupBox.classList.toggle('welcome', p.step === 'welcome');
  setupBox.replaceChildren(...nodes);
  if (typeof alignSetupIcons === 'function') {
    if (panel.classList.contains('show')) alignSetupIcons();
    else requestAnimationFrame(() => alignSetupIcons());
  }
}
