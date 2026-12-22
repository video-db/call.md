'use strict';
const isWindows = window.callmd.platform === 'win32';
document.documentElement.classList.add(isWindows ? 'win' : window.callmd.platform === 'linux' ? 'linux' : 'macos');

/*
 * The call card window (main.js cardwin.js): draws the cards main sends, counts each one down (held while the
 * pointer is on it), and sends back Record, Join, Stop, the ▾ menu and a card that ran out.
 */

const stack = document.getElementById('stack');
let cards = [];
let revision;
let icon = '';
const left = new Map(); // Each card starts timing at insertion, even after a long gap between ticks.
let hovered = false;

function send(msg) {
  window.callmd.send('card', msg);
}

function iconOf(kind) {
  const el = document.createElement('span');
  el.className = 'icon';
  if (kind === 'stop') {
    el.classList.add('stop');
    el.appendChild(document.createElement('i'));
  } else if (icon) {
    const img = document.createElement('img');
    img.src = icon;
    img.alt = '';
    el.appendChild(img);
  }
  return el;
}

/** A card's short note beside its title, if it has one. The calendar card has none: its time range says when. */
function whenOf(c) {
  return c.when || '';
}

const CROSS = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2l-6 6"/></svg>';

// Phosphor video-camera, for apps with no usable local icon.
const VIDEO = '<svg viewBox="0 0 256 256" fill="currentColor"><path d="M251.77,73a8,8,0,0,0-8.21.39L208,97.05V72a16,16,0,0,0-16-16H32A16,16,0,0,0,16,72V184a16,16,0,0,0,16,16H192a16,16,0,0,0,16-16V159l35.56,23.71A8,8,0,0,0,248,184a8,8,0,0,0,8-8V80A8,8,0,0,0,251.77,73ZM192,184H32V72H192V184Zm48-22.95-32-21.33V116.28L240,95Z"/></svg>';
const CHEV = '<svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4l2.5 2.5L7.5 4"/></svg>';

function setAppIcon(el, url) {
  const fallback = document.createElement('span');
  fallback.className = 'ph';
  fallback.innerHTML = VIDEO;
  el.replaceChildren(fallback);
  if (url) {
    const img = document.createElement('img');
    img.className = 'app';
    img.alt = '';
    img.onload = () => fallback.replaceWith(img);
    img.src = url;
  }
  if (icon) {
    const badge = document.createElement('img');
    badge.className = 'badge';
    badge.alt = '';
    badge.src = icon;
    el.append(badge);
  }
}

function closeMenu() {
  const menu = stack.querySelector('.menu');
  if (!menu) return;
  menu.parentElement.querySelector('.more').setAttribute('aria-expanded', 'false');
  menu.remove();
  reportStack();
}

function splitButton(c, act, el) {
  const split = document.createElement('div');
  split.className = 'split';
  act.classList.add('go');
  act.prepend(document.createElement('i'));
  const more = document.createElement('button');
  more.className = 'more';
  more.innerHTML = CHEV;
  more.setAttribute('aria-label', 'More');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', () => {
    const open = el.querySelector('.menu');
    closeMenu();
    if (open) return;
    const menu = document.createElement('div');
    menu.className = 'menu';
    for (const item of c.menu) {
      if (item.id === 'settings') menu.append(document.createElement('hr'));
      const button = document.createElement('button');
      button.textContent = item.label;
      if (item.toolTip) button.title = item.toolTip;
      button.addEventListener('click', () => {
        closeMenu();
        send({ type: 'choice', card: c.id, id: item.id });
      });
      menu.append(button);
    }
    more.setAttribute('aria-expanded', 'true');
    el.append(menu);
    reportStack();
  });
  split.append(act, more);
  return split;
}

stack.addEventListener('click', e => {
  if (!e.target.closest('.menu, .more')) closeMenu();
});

function cardElement(c) {
  const el = document.createElement('div');
  const detected = c.kind === 'detected';
  el.className = detected ? 'card detected' : 'card';
  el.dataset.id = c.id;
  const text = document.createElement('div');
  text.className = 'text';
  const t1 = document.createElement('div');
  t1.className = 't1';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = c.title;
  name.title = c.title;
  const when = document.createElement('span');
  when.className = 'when';
  when.textContent = whenOf(c);
  t1.append(name, when);
  text.append(t1);
  if (c.sub || detected) {
    const t2 = document.createElement('div');
    t2.className = 't2';
    t2.textContent = c.sub || 'Now';
    if (!c.sub) {
      const dot = document.createElement('i');
      dot.className = 'live';
      t2.prepend(dot);
    }
    t2.title = c.sub;
    text.append(t2);
  }
  if (c.label) {
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', c.label);
  }
  const act = document.createElement('button');
  act.type = 'button';
  act.className = 'act';
  act.textContent = c.action.label;
  act.addEventListener('click', () => send({ type: 'action', card: c.id, id: c.action.id }));
  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'x';
  x.setAttribute('aria-label', detected ? 'Not now' : 'Close');
  if (detected) x.title = 'Not now';
  x.innerHTML = CROSS;
  x.addEventListener('click', (e) => {
    e.stopPropagation();
    send({ type: 'close', card: c.id });
  });
  if (detected) {
    const app = document.createElement('span');
    app.className = 'ico';
    app.title = c.appName;
    setAppIcon(app, c.appIcon);
    el.append(x, app, text, splitButton(c, act, el));
  } else {
    el.append(x, iconOf(c.action.logo === 'stop' ? 'stop' : 'callmd'), text, act);
  }
  // The rest (Ignore this app, Keep going, Notification settings), on a right-click as on macOS.
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    closeMenu();
    send({ type: 'menu', card: c.id, x: Math.round(e.clientX), y: Math.round(e.clientY) });
  });
  return el;
}

function render() {
  const keep = new Set(cards.map((c) => c.id));
  for (const el of [...stack.children]) {
    if (!keep.has(el.dataset.id) && !el.classList.contains('out')) {
      if (el.querySelector('.menu')) closeMenu();
      el.classList.add('out');
      setTimeout(() => {
        el.remove();
        reportStack(); // The fading card occupied space until now.
      }, 200);
    }
  }
  for (const c of cards) {
    const key = JSON.stringify([c.title, c.sub, c.label, whenOf(c), c.action, c.menu, c.appName]);
    const was = stack.querySelector(`.card[data-id="${CSS.escape(c.id)}"]:not(.out)`);
    if (was && was.dataset.key === key) continue;
    const el = cardElement(c);
    el.dataset.key = key;
    if (was) {
      el.classList.add('updated');
      was.replaceWith(el);
    } else {
      stack.appendChild(el);
      // A hidden window may get no frames until Show. Measure the first nonzero
      // instant of the slide synchronously and let it continue when visible.
      if (isWindows && document.hidden) {
        const slide = el.getAnimations().find(a => a.animationName === 'card-in' || a.animationName === 'detected-in');
        if (slide) slide.currentTime = 1;
      }
    }
    if (c.ttlMs && !left.has(c.id)) left.set(c.id, { ms: c.ttlMs, last: Date.now() });
  }
  for (const id of [...left.keys()]) if (!keep.has(id)) left.delete(id);
  reportStack();
}

// The native window clips both drawing and input. Follow the slide and the exposed close
// button while they animate, then stop until a card, hover or window size changes.
let shapeFrame = 0;
function shape() {
  if (!isWindows || shapeFrame) return;
  shapeFrame = requestAnimationFrame(reportShape);
}

function reportShape() {
  cancelAnimationFrame(shapeFrame);
  shapeFrame = 0;
  const parts = [];
  let active = false;
  for (const el of stack.querySelectorAll('.card, .x, .menu')) {
    if (el.getAnimations().some(a => a.playState === 'running')) shape();
    const style = getComputedStyle(el);
    if (style.opacity === '0' || el.offsetWidth === 0) continue;
    if (el.matches('.card:not(.out)')) active = true;
    const { x, y, width, height } = el.getBoundingClientRect();
    const radius = el.classList.contains('x') ? width / 2 : parseFloat(style.borderTopLeftRadius);
    parts.push({ x, y, width, height, radius });
  }
  // A departing card alone must never reveal a replacement stack.
  send({ type: 'shape', parts: active ? parts : [], revision });
}

function reportStack() {
  function report() {
    const r = stack.getBoundingClientRect();
    send({ type: 'size', width: Math.ceil(r.width), height: Math.ceil(r.height), revision });
  }
  if (!isWindows) return requestAnimationFrame(report);
  report();
  if (document.hidden) reportShape();
  else shape();
}

// The countdown: held while the pointer is on the cards; a card that ran out is put away by main.
setInterval(() => {
  const now = Date.now();
  for (const c of cards) {
    const timer = left.get(c.id);
    if (!c.ttlMs || !timer) continue;
    if (!hovered) timer.ms -= Math.max(0, now - timer.last);
    timer.last = now;
    if (timer.ms <= 0) {
      left.delete(c.id);
      send({ type: 'expired', card: c.id });
    }
  }
}, 100);

// The stack includes padding and gaps. Motion and placement must agree on the live card under the pointer.
function hoverAt(x, y) {
  hovered = !document.hidden && Boolean(document.elementFromPoint(x, y)?.closest('.card:not(.out)'));
}

stack.addEventListener('mouseleave', () => { hovered = false; });
if (isWindows) {
  new ResizeObserver(shape).observe(stack);
  window.addEventListener('resize', shape);
  // With reduced motion the close button appears immediately, without transition events.
  stack.addEventListener('pointerover', shape);
  stack.addEventListener('pointerout', shape);
  stack.addEventListener('transitionrun', shape);
  stack.addEventListener('transitionend', shape);
  stack.addEventListener('pointerover', e => hoverAt(e.clientX, e.clientY));
  stack.addEventListener('pointermove', e => hoverAt(e.clientX, e.clientY));
  stack.addEventListener('pointerleave', () => { hovered = false; });
  window.addEventListener('blur', () => { hovered = false; });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hovered = false;
  });
} else {
  stack.addEventListener('mouseenter', () => { hovered = true; });
}

window.callmd.on('card', (msg) => {
  if (msg?.type === 'icon') {
    const app = stack.querySelector(`.card[data-id="${CSS.escape(msg.card)}"]:not(.out) .ico`);
    if (app) setAppIcon(app, msg.url);
    return;
  }
  if (msg?.type === 'pointer') {
    hoverAt(msg.x, msg.y);
    return;
  }
  if (!msg || msg.type !== 'cards') return;
  revision = msg.revision;
  cards = Array.isArray(msg.cards) ? msg.cards : [];
  if (!cards.length) hovered = false;
  if (typeof msg.icon === 'string') icon = msg.icon;
  render();
});
send({ type: 'ready' });
