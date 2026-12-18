'use strict';

/*
 * The popped-out transcript's tabs (sidepanel.html #txh): Transcript and Coach, the selected one's icon in the accent
 * and a 2 pt underline that slides to it; the Coach tab's count of tips not seen yet. The Coach tab lists every tip,
 * newest first (sidepanel-rules.js coachRows), with its time, the unseen dot, Go to the question and ✓ Nice; a moment
 * on that tab sees its tips, in both windows. Go to the question goes back to Transcript and lights the line.
 * The tab row is also what drags the window (sidepanel.js).
 */
window.CallmdSideTabs = {
  mount({ $, store, view, caps, rules: R, seeTip, alignIcons }) {
    const CAP = window.CallmdCaptions;
    const SEE_MS = 1000; // on the Coach tab this long: its tips count as seen
    const tabs = [$('tab-tx'), $('tab-coach')];
    const pane = $('pane-coach');
    let shownKey = null;
    let seeTimer = null;

    function underline() {
      const on = tabs.find((t) => t.classList.contains('on'));
      if (!on) return;
      $('uline').style.width = `${on.offsetWidth}px`;
      $('uline').style.transform = `translateX(${on.offsetLeft}px)`;
    }

    /** The Coach tab's rows, made again only when a tip came or changed. */
    function coachList() {
      const rows = R.coachRows(caps);
      const key = JSON.stringify(rows);
      if (key === shownKey) return;
      shownKey = key;
      if (!rows.length) {
        pane.replaceChildren(Object.assign(document.createElement('p'), { className: 'cempty', textContent: 'No tips yet. They show here and in the transcript at the moment they apply.' }));
        return;
      }
      pane.replaceChildren(
        ...rows.map((t) => {
          const row = document.createElement('div');
          row.className = `ctip${t.seen ? '' : ' unseen'}`;
          row.dataset.tid = String(t.id);
          const head = document.createElement('div');
          head.className = 'ct';
          head.append(Object.assign(document.createElement('b'), { textContent: 'Coach' }), t.time);
          const text = Object.assign(document.createElement('div'), { textContent: t.text, dir: 'auto' });
          const acts = document.createElement('div');
          acts.className = 'acts';
          if (t.ref) {
            const go = Object.assign(document.createElement('button'), { type: 'button', className: 'go', textContent: 'Go to the question' });
            go.dataset.ref = String(t.ref);
            acts.append(go);
          }
          if (t.nice) {
            const nice = document.createElement('span');
            nice.className = 'nice';
            nice.append(window.CallmdTxView.icons.check(), 'Nice');
            acts.append(nice);
          }
          row.append(head, text, acts);
          return row;
        })
      );
    }

    /** On the Coach tab for a moment: every tip there is seen, here and on the bar's coach button. */
    function seeSoon() {
      clearTimeout(seeTimer);
      if (store.get().tab !== 'coach' || !CAP.unseenTips(caps)) return;
      seeTimer = setTimeout(() => {
        if (store.get().tab !== 'coach') return;
        for (const t of caps.tips) if (!t.seen) seeTip(t.id);
      }, SEE_MS);
    }

    function counts() {
      const n = CAP.unseenTips(caps);
      const text = n ? String(n) : '';
      if ($('tcount').textContent !== text) $('tcount').textContent = text;
      $('tab-coach').setAttribute('aria-label', n ? `Coach, ${n} new` : 'Coach');
    }

    store.on((s, changed) => {
      if (!changed.has('tab')) return;
      for (const t of tabs) {
        const on = t.dataset.tab === s.tab;
        t.classList.toggle('on', on);
        t.setAttribute('aria-selected', String(on));
      }
      $('pane-tx').hidden = s.tab !== 'tx';
      pane.hidden = s.tab !== 'coach';
      underline();
      if (s.tab === 'coach') coachList();
      else view.settle();
      alignIcons?.();
      seeSoon();
    });

    for (const t of tabs) t.addEventListener('click', () => store.set({ tab: t.dataset.tab, pinsOpen: false }));
    pane.addEventListener('click', (e) => {
      const go = e.target.closest('.go[data-ref]');
      if (!go) return;
      const row = go.closest('.ctip');
      if (row) seeTip(Number(row.dataset.tid));
      store.set({ tab: 'tx' });
      requestAnimationFrame(() => view.goToLine(Number(go.dataset.ref)));
    });
    document.fonts.ready.then(underline);
    window.addEventListener('resize', underline);
    requestAnimationFrame(underline);

    return {
      /** The transcript was drawn again: the count, and the Coach tab's list while it shows. */
      drawn() {
        counts();
        if (store.get().tab === 'coach') coachList();
        seeSoon();
      },
    };
  },
};
