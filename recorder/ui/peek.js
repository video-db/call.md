'use strict';

// A hover is temporary. Only the explicit minimise and expand actions change the saved choice.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CallmdPeek = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  // REST: a still pointer on the pill peeks after a quarter second, quick enough to feel immediate. A pass-over never
  // peeks: any move of 4 px or more (SLOP) restarts the wait, so only a pointer that stops on the pill opens it.
  const REST = 250, SLOP = 4, MARGIN = 16, LEAVE = 1200, MORPH = 420, COOL = 600;
  function create(change, clock = window) {
    let mode = 'full', busy = false, point = null, origin = null, timer = null, cooling = null, rested = false;
    function cancel() {
      clock.clearTimeout(timer);
      timer = origin = null;
      rested = false;
    }
    function reset(next) {
      cancel();
      mode = next;
      clock.clearTimeout(cooling);
      cooling = null;
      point = null;
    }
    // Rest and cooling are independent. Either can finish first without needing another mousemove.
    function open() {
      if (cooling !== null || !rested || busy || mode !== 'small') return;
      reset('peek');
      change(mode);
    }
    function coolDown() {
      clock.clearTimeout(cooling);
      cooling = clock.setTimeout(() => {
        cooling = null;
        open();
      }, MORPH + COOL);
    }
    function consider() {
      if (busy || mode === 'full' || !point) return;
      const { x, y, distance } = point;
      if (mode === 'peek') {
        if (distance <= MARGIN) cancel();
        else if (!timer) timer = clock.setTimeout(() => {
          reset('small');
          coolDown();
          change(mode);
        }, LEAVE);
      } else if (distance > 0) cancel();
      else if (!origin || Math.hypot(x - origin.x, y - origin.y) >= SLOP) {
        cancel();
        origin = point;
        timer = clock.setTimeout(() => {
          rested = true;
          open();
        }, REST);
      }
    }
    return {
      reset, coolDown,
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
        if (on) cancel();
        else consider();
      },
    };
  }
  return { create, MORPH, LEAVE };
});
