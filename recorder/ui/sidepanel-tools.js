'use strict';

/*
 * The popped-out transcript's tool row (sidepanel.html #tools): the recording's time; search, with the count and,
 * while searching, previous, next and ×; the pins button with its count and its list; and Copy. Search finds with
 * sidepanel-rules.js and marks the matches without drawing the lines again (::highlight in sidepanel.css): every match
 * neutral, the current one in the accent's tint. Enter and Shift+Enter step, Esc clears.
 */
window.CallmdSideTools = {
  mount({ $, store, send, view, caps, rules: R, groups, alignIcons }) {
    const CAP = window.CallmdCaptions;
    const q = $('q');
    let hits = [];
    const row = $('tools');
    const pinsBtn = $('pins');
    // Measure the space left for the query, including when a digit is added to the counter.
    function fitSearch() {
      if (!row.clientWidth) return;
      row.classList.remove('tight', 'inline-count', 'icon-pins');
      $('tm').hidden = false;
      const short = () => q.getBoundingClientRect().width < 96;
      if (short()) row.classList.add('tight');
      if (short() && (q.value || q === document.activeElement)) $('tm').hidden = true;
      if (short()) row.classList.add('inline-count');
      if (short()) row.classList.add('icon-pins');
      const n = $('pins-n').textContent;
      const label = n && row.classList.contains('icon-pins') ? 'Pinned moments (' + n + ')' : 'Pinned moments';
      pinsBtn.title = label;
      pinsBtn.setAttribute('aria-label', label);
      alignIcons?.();
    }
    new ResizeObserver(fitSearch).observe(row);
    q.addEventListener('focus', fitSearch);
    q.addEventListener('blur', fitSearch);

    // ----- The time, still and in amber while paused.
    function tick(now) {
      const { app, sentAt } = store.get();
      const text = CAP.atText((Number(app.elapsedMs) || 0) + (app.running ? now - sentAt : 0));
      if ($('clock').textContent !== text) {
        $('clock').textContent = text;
        fitSearch();
      }
      $('tm').classList.toggle('paused', app.status === 'paused');
    }

    // ----- Search
    const lineOf = (uid) => $('txin').querySelector(`.ut[data-uid="${Number(uid)}"]`);

    /** A match's place in its line's drawn words: a Range over the words' text (txview.js draws a span a word). */
    function rangeOf(hit) {
      const ut = lineOf(hit.uid);
      if (!ut) return null;
      let pos = 0;
      let start = null;
      for (const n of ut.childNodes) {
        const text = n.nodeType === 3 ? n : n.classList && n.classList.contains('w') ? n.firstChild : null;
        if (!text) continue;
        const len = text.nodeValue.length;
        if (!start && hit.start < pos + len) start = [text, hit.start - pos];
        if (start && hit.end <= pos + len) {
          const r = new Range();
          r.setStart(start[0], start[1]);
          r.setEnd(text, hit.end - pos);
          return r;
        }
        pos += len;
      }
      return null;
    }

    function paint(at) {
      if (!window.CSS || !CSS.highlights || typeof Highlight !== 'function') return;
      const others = [];
      const current = [];
      hits.forEach((h, i) => {
        const r = rangeOf(h);
        if (r) (i === at ? current : others).push(r);
      });
      CSS.highlights.set('tx-hit', new Highlight(...others));
      CSS.highlights.set('tx-cur', new Highlight(...current));
    }

    /** Finds again (a new search, or new words), keeping the current match; scroll: goes to it. */
    function find(scroll) {
      const { query, match } = store.get();
      hits = R.findMatches(groups(), query);
      const next = R.keepMatch(hits, match);
      store.set({ match: next });
      const count = R.countText(next.at, hits.length, query);
      if ($('count').textContent !== count) $('count').textContent = count;
      for (const id of ['prev', 'next', 'clear']) $(id).hidden = !query;
      $('prev').disabled = $('next').disabled = hits.length < 2;
      fitSearch();
      paint(next.at);
      if (scroll && next.at >= 0) view.reveal(lineOf(hits[next.at].uid));
    }

    function step(by) {
      if (!hits.length) return;
      store.set({ match: R.stepMatch(hits, store.get().match.at, by) });
      find(true);
    }

    function clear() {
      const had = Boolean(store.get().query);
      q.value = '';
      store.set({ query: '', match: { at: -1, key: null } });
      find(false);
      if (had) view.toNow();
    }

    $('tools').addEventListener('click', e => {
      if (!e.target.closest('button, input, .tm')) q.focus();
    });
    q.addEventListener('input', () => {
      store.set({ query: R.words(q.value), match: { at: 0, key: null } });
      find(true);
    });
    q.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        step(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (q.value) clear();
        else q.blur();
      }
    });
    // Previous, next and × keep the keyboard in the field.
    for (const id of ['prev', 'next', 'clear']) $(id).addEventListener('pointerdown', (e) => e.preventDefault());
    $('prev').addEventListener('click', () => step(-1));
    $('next').addEventListener('click', () => step(1));
    $('clear').addEventListener('click', clear);

    // ----- Pins: the button counts them; its list goes to one, which lights up.
    function pins() {
      const rows = R.pinRows(caps);
      $('pins').hidden = !rows.length;
      const n = rows.length ? String(rows.length) : '';
      if ($('pins-n').textContent !== n) {
        $('pins-n').textContent = n;
        fitSearch();
      }
      if (!rows.length && store.get().pinsOpen) store.set({ pinsOpen: false });
      return rows;
    }
    function pinList(open) {
      const list = $('pinlist');
      $('pins').setAttribute('aria-expanded', String(open));
      list.hidden = !open;
      if (!open) return;
      list.replaceChildren(
        ...pins().map((p) => {
          const b = Object.assign(document.createElement('button'), { type: 'button', role: 'menuitem' });
          b.dataset.uid = String(p.uid);
          b.append(Object.assign(document.createElement('span'), { textContent: p.time }), p.text);
          return b;
        })
      );
    }
    store.on((s, changed) => {
      if (changed.has('pinsOpen')) pinList(s.pinsOpen);
    });
    $('pins').addEventListener('click', (e) => {
      e.stopPropagation();
      store.set({ pinsOpen: !store.get().pinsOpen });
    });
    $('pinlist').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-uid]');
      if (!b) return;
      store.set({ pinsOpen: false, tab: 'tx' });
      view.goToLine(Number(b.dataset.uid));
    });
    document.addEventListener('pointerdown', (e) => {
      if (store.get().pinsOpen && !e.target.closest('#pinlist, #pins')) store.set({ pinsOpen: false });
    });

    // ----- Copy: main.js puts the transcript so far on the clipboard (sidepanel.js says so when it answers).
    $('copy').addEventListener('click', (e) => {
      e.stopPropagation();
      send({ type: 'copy' });
    });

    return {
      tick,
      /** The transcript was drawn again: the matches and the pins follow it. */
      drawn() {
        if (store.get().query) find(false);
        pins();
      },
    };
  },
};
