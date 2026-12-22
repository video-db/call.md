'use strict';
// Windows-only styling in card.html (html.win).
const isWindows = /Win/.test(navigator.platform);
document.documentElement.classList.toggle('win', isWindows);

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

function cardElement(c) {
  const el = document.createElement('div');
  el.className = 'card';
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
  if (c.sub) {
    const t2 = document.createElement('div');
    t2.className = 't2';
    t2.textContent = c.sub;
    t2.title = c.sub;
    text.append(t2);
  }
  // A card with no second line keeps what it would have said for a screen reader.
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
  x.setAttribute('aria-label', 'Close');
  x.innerHTML = CROSS;
  x.addEventListener('click', (e) => {
    e.stopPropagation();
    send({ type: 'close', card: c.id });
  });
  el.append(x, iconOf(c.action.logo === 'stop' ? 'stop' : 'callmd'), text, act);
  // The rest (Ignore this app, Keep going, Notification settings), on a right-click as on macOS.
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    send({ type: 'menu', card: c.id, x: Math.round(e.clientX), y: Math.round(e.clientY) });
  });
  return el;
}

function render() {
  const keep = new Set(cards.map((c) => c.id));
  for (const el of [...stack.children]) {
    if (!keep.has(el.dataset.id) && !el.classList.contains('out')) {
      el.classList.add('out');
      setTimeout(() => {
        el.remove();
        reportStack(); // The fading card occupied space until now.
      }, 200);
    }
  }
  for (const c of cards) {
    const key = JSON.stringify([c.title, c.sub, c.label, whenOf(c), c.action, c.menu && c.menu.length]);
    const was = stack.querySelector(`.card[data-id="${CSS.escape(c.id)}"]:not(.out)`);
    if (was && was.dataset.key === key) continue;
    const el = cardElement(c);
    el.dataset.key = key;
    if (was) {
      el.style.animation = 'none';
      was.replaceWith(el);
    } else {
      stack.appendChild(el);
      // A hidden window may get no frames until Show. Measure the first nonzero
      // instant of the slide synchronously and let it continue when visible.
      if (isWindows && document.hidden) {
        const slide = el.getAnimations().find(a => a.animationName === 'card-in');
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
  for (const el of stack.querySelectorAll('.card, .x')) {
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
