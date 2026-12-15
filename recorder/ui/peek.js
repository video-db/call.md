'use strict';

// A hover is temporary. Only the explicit minimise and expand actions change the saved choice.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CallmdPeek = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  // REST: a still pointer on the pill peeks after a quarter second, quick enough to feel immediate. A pass-over never
  // peeks: any move of 4 px or more (SLOP) restarts the wait, so only a pointer that stops on the pill opens it.
  const REST = 250, SLOP = 4, MARGIN = 16, LEAVE = 2500, COOL = 1000, MORPH = 420, FADE_MS = 120;
  function create(change, clock = window) {
    let mode = 'full', busy = false, point = null, origin = null, timer = null, cooling = false;
    function cancel() {
      clock.clearTimeout(timer);
      timer = origin = null;
    }
    function reset(next) {
      cancel();
      mode = next;
      cooling = false;
      point = null;
    }
    function consider() {
      if (busy || cooling || mode === 'full' || !point) return;
      const { x, y, distance } = point;
      if (mode === 'peek') {
        if (distance <= MARGIN) cancel();
        else if (!timer) timer = clock.setTimeout(() => {
          reset('small');
          cooling = true;
          change(mode);
          timer = clock.setTimeout(() => reset('small'), FADE_MS + MORPH + COOL);
        }, LEAVE);
      } else if (distance > 0) cancel();
      else if (!origin || Math.hypot(x - origin.x, y - origin.y) >= SLOP) {
        cancel();
        origin = point;
        timer = clock.setTimeout(() => {
          reset('peek');
          change(mode);
        }, REST);
      }
    }
    return {
      reset,
      leave() {
        point = { distance: Infinity };
        consider();
      },
      move(x, y, rect) {
        const distance = Math.max(rect.left - x, x - rect.right, rect.top - y, y - rect.bottom);
        point = { x, y, distance };
        consider();
      },
      hold(on) {
        if (busy === on) return;
        busy = on;
        if (cooling) return;
        if (on) cancel();
        else consider();
      },
    };
  }
  return { create, MORPH, FADE_MS };
});
