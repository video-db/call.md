/*
 * The popped-out transcript's one state, which every part of its page reads and changes here (never a flag of its
 * own): the controls' state from main.js (app, and when it came), the tab shown, the search and its current match,
 * whether the pins list is open, the notice line's state (sidepanel-rules.js noticeStart) and whether a field has
 * the keyboard. Following the newest line or reading back is txview.js's, which scrolls the lines.
 * set() merges a change and tells each listener the keys that changed. Node tests require it.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CallmdSideState = api;
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  function create(initial = {}) {
    let state = { app: {}, sentAt: 0, tab: 'tx', query: '', match: { at: -1, key: null }, pinsOpen: false, notice: null, typing: false, ...initial };
    const listeners = [];
    return {
      get: () => state,
      /** Merges a change; listeners hear the keys whose value changed (none: they are not told). */
      set(patch) {
        const changed = Object.keys(patch).filter((k) => patch[k] !== state[k]);
        if (!changed.length) return;
        state = { ...state, ...patch };
        for (const fn of listeners) fn(state, new Set(changed));
      },
      on(fn) {
        listeners.push(fn);
      },
    };
  }

  return { create };
});
