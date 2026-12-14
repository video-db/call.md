'use strict';

/*
 * The popped-out transcript's notice line (sidepanel.html #band), under the tool row: one line, cut with … when
 * long. What it says is sidepanel-rules.js's noticeView: the panel's state ("Listening…", "Waiting to hear them…",
 * "You're muted") always wins; with none, one short tip, a different one each time the window opens. × on a state hides
 * it until the state changes; × on a tip turns tips off for this window.
 */
window.CallmdSideNotice = {
  mount({ $, store, view, rules: R }) {
    let shown = null; // what the line shows now, as noticeView gave it
    const name = () => R.askWith(store.get().app).name;

    function draw() {
      const v = R.noticeView(store.get().notice, name());
      if (JSON.stringify(v) === JSON.stringify(shown)) return;
      const wasGone = !shown;
      shown = v;
      const t = $('band-t');
      if (v && v.kind === 'tip') t.replaceChildren(Object.assign(document.createElement('b'), { textContent: 'Tip' }), v.text);
      else if (v) t.textContent = v.text;
      t.classList.toggle('breathe', Boolean(v && v.breathe));
      t.title = v ? v.text : '';
      $('band-x').setAttribute('aria-label', v && v.kind === 'tip' ? 'No more tips in this window' : 'Hide this notice');
      if (wasGone !== !v) {
        $('band').classList.toggle('gone', !v);
        setTimeout(view.settle, 320); // the lines below move with it: the newest stays in view
      }
    }

    store.on((s, changed) => {
      if (changed.has('notice') || changed.has('app')) draw();
    });
    $('band-x').addEventListener('click', (e) => {
      e.stopPropagation();
      store.set({ notice: R.noticeDismiss(store.get().notice, name()) });
    });

    return {
      /** The panel's state now (captions.js txNote). */
      note(note) {
        store.set({ notice: R.noticeNote(store.get().notice, note) });
      },
    };
  },
};
