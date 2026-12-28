'use strict';

/*
 * The live transcript as it is drawn: the panel above the floating controls and the side panel use the same
 * view, so both read alike. It draws what captions.js works out (CallmdCaptions.groups and txNote) into a box
 * holding .txb (the scrolling body) and .txin (the lines), the newest at the bottom.
 *
 * New words fade in from a soft blur, a reading pace apart; words already shown stay still through a redraw. A redraw
 * changes what is already drawn rather than drawing it again (draw), so a click that starts on a line ends on it.
 *
 * Read back: while the pointer is on the transcript it stops following the newest line, so it can be scrolled back
 * through everything it keeps. What comes above or goes there leaves the line being read where it is (place). "Live ↓" (.live-chip) shows whenever the newest line is out of view, with the lines
 * that came meanwhile where it has room for a count (.n); a click on it goes back to now and follows again, and so does
 * the pointer leaving (unless told to keep the place).
 *
 * A click on a line pins its moment (onPin with the line's number; selecting words never does); a pinned line ends with
 * a small pin and has the class pinned. How each window looks is its own stylesheet's (txview.css above the bar,
 * sidepanel.css for the popped-out window).
 *
 * A coach tip is a row of its own at its moment (.coach-row): a lightbulb, "Coach" and the tip, in the coach's tint,
 * or a row inside a turn when the groups carry it there ({ tip } among a group's lines).
 * A "They asked: …" tip has "Go to the question", which scrolls to their line and lights it briefly. A tip not seen
 * yet has a small dot; pointing at its row or clicking it sees it (onSeen with the tip's number). A tip that was acted
 * on ends with a small "✓ Nice".
 */
(function (root) {
  const NOTES = root.CallmdCaptions.NOTE_TEXT; // captions.js, loaded first: the dim line at the transcript's foot
  const WORD_STEP_MS = 60; // new words in a burst come in this far apart,
  const WORD_BURST_MS = 900; // and a burst is in within about this long
  const WORD_IN_MS = 300; // a word's fade in (widget.html word-in)
  const NAME_RISE_MS = 1600; // a name that changed ("Speaker" to "Ana") rises in this long

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  const SVG = 'http://www.w3.org/2000/svg';
  /**
   * The small pin at the end of a pinned line, drawn at 12 px: Lucide's map pin above the bar, its push pin in the
   * popped-out transcript (kind 'push'), the same pin as on its pins button.
   */
  function pinMark(fresh, kind = 'map') {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', `pin${fresh ? ' fresh' : ''}`);
    svg.setAttribute('aria-label', 'Pinned');
    svg.setAttribute('role', 'img');
    const path = document.createElementNS(SVG, 'path');
    if (kind === 'push') {
      svg.setAttribute('viewBox', '0 0 24 24');
      path.setAttribute('d', 'M12 17v5M9 10.8V4h6v6.8l3 3.2H6z');
      svg.append(path);
      return svg;
    }
    svg.setAttribute('viewBox', '0 0 12 12');
    path.setAttribute('d', 'M6 11s3.6-3.4 3.6-6.1A3.6 3.6 0 0 0 2.4 4.9C2.4 7.6 6 11 6 11z');
    const dot = document.createElementNS(SVG, 'circle');
    dot.setAttribute('cx', '6');
    dot.setAttribute('cy', '4.9');
    dot.setAttribute('r', '1.2');
    svg.append(path, dot);
    return svg;
  }

  function bulb() {
    const svg = icon('lightbulb');
    svg.setAttribute('aria-hidden', 'true');
    return svg;
  }

  /** The check before "Nice" on a tip that was acted on. */
  function checkMark() {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', 'M5 12.5l4.5 4.5L19 7.5');
    svg.append(path);
    return svg;
  }

  const FLASH_MS = 1400; // a row gone to lights up this long (txview.css row-flash)

  /*
   * pin: the pin mark ('map', or 'push' in the popped-out transcript); flashMs: how long a row gone to lights up (its
   * stylesheet's row-flash lasts as long).
   */
  function create(box, { onPin = () => {}, onSeen = () => {}, pin: pinKind = 'map', flashMs = FLASH_MS } = {}) {
    const body = box.querySelector('.txb');
    const list = box.querySelector('.txin');
    const chip = box.querySelector('.live-chip');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let follow = true; // the newest line stays in view
    let hovering = false; // the pointer is on the transcript: it holds still
    let locked = false; // "Live ↓" was clicked with the pointer still on it: it follows anyway
    let chipTimer = null;
    let unread = 0; // lines that came while reading back: a count on the chip, where it has room for one (.n)
    const count = chip && chip.querySelector('.n');
    const showUnread = () => {
      const text = unread ? String(unread) : '';
      if (count && count.textContent !== text) count.textContent = text;
    };
    const atEnd = () => body.scrollHeight - body.scrollTop - body.clientHeight < 8;
    const chipNow = () => {
      const behind = !atEnd();
      box.classList.toggle('behind', behind);
      if (!behind && unread) {
        unread = 0;
        showUnread();
      }
    };
    const toEnd = (smooth) => {
      body.scrollTo({ top: body.scrollHeight, behavior: smooth && !reduced.matches ? 'smooth' : 'auto' });
      clearTimeout(chipTimer);
      chipTimer = setTimeout(chipNow, smooth ? 450 : 0);
      if (!smooth) chipNow();
    };
    /** Keeps up with the newest line unless the transcript is being read back. */
    const keepUp = () => {
      if (follow && (!hovering || locked)) body.scrollTop = body.scrollHeight;
      chipNow();
    };
    // Scrolling up stops following; scrolling back to the end follows again.
    body.addEventListener('wheel', (e) => {
      if (e.deltaY < 0) follow = false;
    }, { passive: true });
    body.addEventListener('scroll', () => {
      if (atEnd()) follow = true;
      chipNow();
    }, { passive: true });
    if (chip) {
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        toNow();
      });
    }
    let times = new Map(); // uid → when each of its words came in
    let lit = null; // { sel, until }: the row gone to, lit for a moment, kept through redraws
    let litTimer = null;

    /** Scrolls to a row (a line or a coach tip) and lights it briefly; reading back, so it no longer follows. */
    function goTo(sel) {
      const row = list.querySelector(sel);
      if (!row) return false;
      follow = false;
      body.scrollTo({ top: Math.max(0, row.offsetTop - body.clientHeight / 2 + row.offsetHeight / 2), behavior: reduced.matches ? 'auto' : 'smooth' });
      lit = { sel, until: Date.now() + flashMs };
      row.classList.remove('flash');
      row.style.animationDelay = '';
      void row.offsetWidth; // light it again when gone to twice
      row.classList.add('flash');
      clearTimeout(litTimer);
      litTimer = setTimeout(() => {
        lit = null;
        for (const r of list.querySelectorAll('.flash')) r.classList.remove('flash');
      }, flashMs);
      clearTimeout(chipTimer);
      chipTimer = setTimeout(chipNow, 450);
      return true;
    }

    list.addEventListener('click', (e) => {
      const t = e.target && e.target.closest ? e.target : null;
      if (!t) return;
      const row = t.closest('.coach-row');
      if (row) onSeen(Number(row.dataset.tid));
      const ref = t.closest('.coach-row .ref');
      if (ref) {
        e.stopPropagation();
        goTo(`.ut[data-uid="${Number(ref.dataset.ref)}"]`);
        return;
      }
      const ut = t.closest('.ut[data-uid]');
      // Selecting words (the popped-out transcript lets them be selected) never pins.
      if (ut && !String(window.getSelection ? window.getSelection() : '')) onPin(Number(ut.dataset.uid));
    });

    // An entrance played once is done with: a row moved later (lines grouped again) does not play it again.
    list.addEventListener('animationend', (e) => {
      const t = e.target;
      if (!t || !t.classList || !['grp-in', 'word-in', 'name-rise', 'pin-in'].includes(e.animationName)) return;
      t.classList.remove('fresh', 'new', 'named');
      t.style.animationDelay = '';
    });

    // Pointing at a tip's row sees it. The pointer's moves, not mouseenter: the controls' window lets clicks through.
    list.addEventListener('mousemove', (e) => {
      const row = e.target && e.target.closest ? e.target.closest('.coach-row.unseen') : null;
      if (row) onSeen(Number(row.dataset.tid));
    }, { passive: true });

    /** A coach tip's row: made once, then changed in place (its dot, "✓ Nice", "Go to the question"). */
    function coachRow(row, tip, now) {
      if (!row) {
        row = el('div', 'coach-row fresh');
        row.dataset.tid = String(tip.id);
        const words = el('div', 'cw');
        words.append(el('span', 'cl', 'Coach'), el('span', 'ct'));
        words.lastChild.dir = 'auto';
        row.append(bulb(), words);
        litNow(row, `.coach-row[data-tid="${tip.id}"]`, now);
      }
      row.classList.toggle('unseen', !tip.seen);
      const words = row.querySelector('.cw');
      const text = words.querySelector('.ct');
      if (text.textContent !== tip.text) text.textContent = tip.text;
      let nice = words.querySelector('.nice');
      if (tip.nice && !nice) {
        nice = el('span', 'nice fresh');
        nice.append(checkMark(), 'Nice');
        text.after(nice);
      } else if (!tip.nice && nice) nice.remove();
      let ref = words.querySelector('.ref');
      if (tip.ref && !ref) {
        ref = el('button', 'ref', 'Go to the question');
        ref.type = 'button';
        words.append(ref);
      } else if (!tip.ref && ref) ref.remove();
      if (ref && ref.dataset.ref !== String(tip.ref)) ref.dataset.ref = String(tip.ref);
      return row;
    }

    /** A row drawn while it is lit carries on lighting from where it was. */
    function litNow(row, sel, now) {
      if (!lit || lit.sel !== sel || now >= lit.until) return;
      row.classList.add('flash');
      row.style.animationDelay = `-${flashMs - (lit.until - now)}ms`;
    }
    const names = new Map(); // group key → the name shown, and since when a new one rises

    /** A line's words, changed in place: words already shown stay as they are, new ones fade in, a reading pace apart. */
    function lineWords(ut, line, now) {
      const words = String(line.text || '').split(/\s+/).filter(Boolean);
      const was = times.get(line.uid) || [];
      const added = Math.max(0, words.length - was.length);
      const step = added > 1 ? Math.min(WORD_STEP_MS, WORD_BURST_MS / added) : 0;
      let at = Math.max(now, (was[was.length - 1] || 0) + step);
      const spans = ut.querySelectorAll(':scope > .w');
      const pin = ut.querySelector(':scope > .pin');
      const out = [];
      words.forEach((w, i) => {
        let t = was[i];
        if (t === undefined) {
          t = at;
          at += step;
        }
        out.push(t);
        let span = spans[i];
        if (!span) {
          span = el('span', 'w');
          ut.insertBefore(span, pin);
          ut.insertBefore(document.createTextNode(' '), pin);
          if (now - t < WORD_IN_MS) {
            span.classList.add('new');
            span.style.animationDelay = `${t - now}ms`;
          }
        }
        if (span.textContent !== w) span.textContent = w;
      });
      // Fewer words than shown (words still being said can change): the extra ones go, with the space after each.
      for (let i = words.length; i < spans.length; i += 1) {
        if (spans[i].nextSibling && spans[i].nextSibling.nodeType === 3) spans[i].nextSibling.remove();
        spans[i].remove();
      }
      return out;
    }

    /** Puts the nodes in a parent in this order, moving only those out of place and removing the rest. */
    function order(parent, nodes) {
      const keep = new Set(nodes);
      for (const n of [...parent.children]) if (!keep.has(n)) n.remove();
      let cur = parent.firstElementChild;
      for (const n of nodes) {
        if (n === cur) cur = cur.nextElementSibling;
        else parent.insertBefore(n, cur);
      }
    }

    /*
     * The place being read: the row under the pointer, or else the first ones in view, and where they stand. Afterwards
     * put() scrolls so that the first of them still there stands where it stood, whatever came or went above it.
     */
    function place() {
      if (follow && (!hovering || locked)) return () => {}; // it goes to the end (keepUp)
      const top = body.getBoundingClientRect().top;
      const all = list.querySelectorAll('.ut, .coach-row');
      let lo = 0;
      for (let hi = all.length; lo < hi;) {
        const mid = (lo + hi) >> 1;
        if (all[mid].getBoundingClientRect().bottom > top + 1) hi = mid;
        else lo = mid + 1;
      }
      const under = list.querySelector('.ut:hover, .coach-row:hover');
      const seen = [...(under ? [under] : []), ...[...all].slice(lo, lo + 8)].map((row) => ({ row, at: row.getBoundingClientRect().top }));
      const scroll = body.scrollTop;
      return () => {
        const still = seen.find(({ row }) => list.contains(row));
        const moved = still ? still.row.getBoundingClientRect().top - still.at : 0;
        if (still ? Math.abs(moved) >= 0.5 : body.scrollTop !== scroll) body.scrollTop = still ? body.scrollTop + moved : scroll;
      };
    }

    let rows = { lines: new Map(), tips: new Map(), note: null }; // what is drawn, by line uid and tip id

    /*
     * Draws the transcript by changing what is already there: a line keeps its element while its words come in, new
     * lines and rows are added, and only what went is removed. A click that starts on a line therefore ends on it,
     * however often the words change in between (a redraw that replaced the lines lost it).
     */
    function draw({ groups = [], note = null } = {}) {
      const now = Date.now();
      const put = place();
      const next = new Map();
      const nextRows = { lines: new Map(), tips: new Map(), note: null };
      const claimed = new Set(); // the groups taken in this draw: one element each
      const top = [];
      for (const g of groups) {
        if (g.tip) {
          const row = coachRow(rows.tips.get(g.tip.id), g.tip, now);
          nextRows.tips.set(g.tip.id, row);
          top.push(row);
          continue;
        }
        // The group drawn before for these lines (the one holding the first of them that was drawn), or a new one.
        let grp = null;
        for (const line of g.lines) {
          const ut = rows.lines.get(line.uid);
          const parent = ut && ut.parentElement && ut.parentElement.parentElement;
          if (parent && parent.dataset.key === g.key && !claimed.has(parent)) {
            grp = parent;
            break;
          }
        }
        const made = !grp;
        if (made) {
          grp = el('div', 'grp');
          grp.dataset.key = g.key;
          grp.append(el('span', 'who'), el('div', 'uts'));
          // It rises in when its lines are new, not when lines already shown are grouped again.
          if (!g.lines.some((line) => rows.lines.has(line.uid))) grp.classList.add('fresh');
        }
        claimed.add(grp);
        grp.classList.toggle('you', g.src === 'me');
        const who = grp.querySelector('.who');
        who.classList.toggle('wait', Boolean(g.wait));
        const title = g.wait ? 'Still being said' : g.name;
        if (who.title !== title) who.title = title;
        if (who.textContent !== g.name) who.textContent = g.name;
        const shown = names.get(g.key);
        if (shown && shown.name !== g.name && !g.wait) {
          names.set(g.key, { name: g.name, since: now });
          // A name that changed ("Speaker" to "Ana") rises again.
          who.classList.remove('named');
          void who.offsetWidth;
          who.classList.add('named');
          who.style.animationDelay = '';
        } else if (!shown) names.set(g.key, { name: g.name, since: 0 });
        else if (made && shown.since && now - shown.since < NAME_RISE_MS) {
          who.classList.add('named');
          who.style.animationDelay = `-${now - shown.since}ms`;
        }
        const uts = grp.querySelector('.uts');
        const lines = [];
        for (const line of g.lines) {
          // A coach tip inside the turn (the popped-out transcript keeps the turn whole, ui/sidepanel-rules.js nest).
          if (line.tip) {
            const row = coachRow(rows.tips.get(line.tip.id), line.tip, now);
            nextRows.tips.set(line.tip.id, row);
            lines.push(row);
            continue;
          }
          let ut = rows.lines.get(line.uid);
          if (!ut) {
            ut = el('div', 'ut');
            ut.dataset.uid = String(line.uid);
            ut.dir = 'auto';
            litNow(ut, `.ut[data-uid="${line.uid}"]`, now);
          }
          ut.classList.toggle('interim', Boolean(line.interim));
          next.set(line.uid, lineWords(ut, line, now));
          const pin = ut.querySelector(':scope > .pin');
          if (line.pinned && !pin) ut.append(pinMark(true, pinKind));
          else if (!line.pinned && pin) pin.remove();
          ut.classList.toggle('pinned', Boolean(line.pinned)); // the side panel's bubble takes an amber edge
          if (!rows.lines.has(line.uid) && !line.late && box.classList.contains('behind')) unread += 1;
          nextRows.lines.set(line.uid, ut);
          lines.push(ut);
        }
        order(uts, lines);
        top.push(grp);
      }
      if (note && NOTES[note]) {
        const row = rows.note && rows.note.dataset.note === note ? rows.note : el('div', 'note-row', NOTES[note]);
        row.dataset.note = note;
        nextRows.note = row;
        top.push(row);
      }
      times = next;
      rows = nextRows;
      showUnread();
      order(list, top);
      put();
      keepUp();
    }

    /** Back to now and following, as a click on "Live ↓" (or the side panel's ↓) does. */
    function toNow() {
      follow = true;
      locked = true;
      toEnd(true);
    }

    /** Scrolls a row into the middle of the view without lighting it (the side panel's search); it stops following. */
    function reveal(row) {
      if (!row || !list.contains(row)) return false;
      follow = false;
      body.scrollTo({ top: Math.max(0, row.offsetTop - body.clientHeight / 2 + row.offsetHeight / 2), behavior: reduced.matches ? 'auto' : 'smooth' });
      clearTimeout(chipTimer);
      chipTimer = setTimeout(chipNow, 450);
      return true;
    }

    return {
      draw,
      toNow,
      reveal,
      /** Scrolls to a coach tip's row and lights it briefly (a tip picked in the coach button's list). */
      goToTip: (id) => goTo(`.coach-row[data-tid="${Number(id)}"]`),
      /** Scrolls to a line and lights it briefly (a pin chosen in the popped-out transcript's list, Go to the question). */
      goToLine: (uid) => goTo(`.ut[data-uid="${Number(uid)}"]`),
      /** After a change of height: the newest line stays in view, unless it is being read back. */
      settle: keepUp,
      /** The pointer came onto the transcript, or left it: leaving goes back to now. */
      /** keep: leaving keeps the place being read (while searching or typing in the popped-out transcript). */
      hover(on, { keep = false } = {}) {
        if (on === hovering) return;
        hovering = on;
        if (on) return chipNow();
        locked = false;
        if (keep) return keepUp();
        follow = true;
        toEnd(true);
      },
      /** Back to now at once (a new recording, the transcript shown again). */
      reset() {
        hovering = false;
        locked = false;
        follow = true;
        toEnd(false);
      },
    };
  }

  root.CallmdTxView = { create, icons: { check: checkMark } }; // the check before "Nice", for the Coach tab too
})(typeof self !== 'undefined' ? self : this);
