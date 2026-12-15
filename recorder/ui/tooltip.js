/*
 * The floating controls' own tooltips: what one says, when it shows and
 * where it goes. The controls load this file before widget.js, which owns
 * the one tooltip element; node tests require it.
 *
 * What people see:
 *   - Resting the pointer on a control for 400 ms shows, with a short fade, a small
 *     dark label with the control's name, its words light in both themes
 *     (theme.css --on-tip); a control with a keyboard shortcut shows it
 *     beside the name in a key chip.
 *   - Moving from one control to the next while a label shows, or just after
 *     it went, shows the next label at once; a control that opens under the
 *     pointer (the screen icon during a call) shows its label once it has opened.
 *   - The label sits centred above the control, on the side the panel opens
 *     (below the control when the bar is in the top half of the screen), with
 *     a small arrow pointing at the control. Near the window's edge the label
 *     slides sideways to stay whole and the arrow stays on the control.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CallmdTooltip = api;
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const SHOW_MS = 400; // the pointer rests this long on a control before its tooltip shows
  const NEXT_MS = 300; // this soon after a tooltip went, the next control's shows at once
  const GAP = 9; // between the control and the tooltip: the arrow's room
  const EDGE = 8; // kept clear between the tooltip and the window's edge
  const ARROW_INSET = 10; // the arrow stays this far inside the tooltip's ends, clear of its round corners

  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

  /** What the key chip shows: on a Mac the symbols alone ("⌥⇧C (Option+Shift+C)" is "⌥⇧C"); elsewhere the words as they are. */
  function chip(keys) {
    const m = /^(\S+) \(([^()]+)\)$/.exec(String(keys || ''));
    return m ? m[1] : String(keys || '');
  }

  /**
   * A control's sentence as the tooltip shows it: { text, keys }. "Record: ⌥⇧C" is the name with its shortcut in
   * the key chip; so is "Stop: Ctrl+Alt+Shift+Period" on Windows and Linux. Only a known shortcut is split off
   * (shortcuts: the ones in use now), so a sentence with a colon of its own stays whole.
   */
  function split(sentence, shortcuts = []) {
    const whole = String(sentence || '');
    for (const keys of shortcuts) {
      if (typeof keys !== 'string' || !keys) continue;
      const tail = `: ${keys}`;
      if (whole.length > tail.length && whole.endsWith(tail)) return { text: whole.slice(0, -tail.length), keys: chip(keys) };
    }
    return { text: whole, keys: '' };
  }

  /**
   * How long the pointer must rest before the tooltip shows: no time at all while one is showing or went a
   * moment ago (goneAt, when the pointer left the last one), otherwise SHOW_MS. settle: a control that opens
   * under the pointer (the screen icon during a call) waits that long whatever showed before, so its
   * tooltip comes once it has opened rather than sliding along as it widens.
   */
  function delay({ now, showing = false, goneAt = 0, settle = 0 }) {
    if (settle > 0) return Math.max(settle, SHOW_MS);
    if (showing) return 0;
    return goneAt > 0 && now - goneAt <= NEXT_MS ? 0 : SHOW_MS;
  }

  /**
   * Where the tooltip goes in the window.
   * button: { left, top, width, height } of the control; tip: { width, height } of the tooltip;
   * win: { width, height } of the window; below: the panel opens below the bar (the bar is in the top half).
   *
   * Returns { side: 'above' | 'below', left, top, arrow }: the tooltip's corner, and the arrow's centre from the
   * tooltip's left. The other side only when it does not fit on the wanted one and does there.
   */
  function place({ button, tip, win, below = false, gap = GAP, edge = EDGE }) {
    const tw = Math.max(1, Number(tip.width) || 1);
    const th = Math.max(1, Number(tip.height) || 1);
    const topAbove = button.top - gap - th;
    const topBelow = button.top + button.height + gap;
    const fitsAbove = topAbove >= edge;
    const fitsBelow = topBelow + th <= win.height - edge;
    const side = below ? (fitsBelow || !fitsAbove ? 'below' : 'above') : fitsAbove || !fitsBelow ? 'above' : 'below';
    const centre = button.left + button.width / 2;
    const left = Math.round(clamp(centre - tw / 2, edge, win.width - edge - tw));
    return {
      side,
      left,
      top: Math.round(side === 'below' ? topBelow : topAbove),
      arrow: Math.round(clamp(centre - left, ARROW_INSET, tw - ARROW_INSET)),
    };
  }

  return { SHOW_MS, NEXT_MS, GAP, EDGE, ARROW_INSET, chip, split, delay, place };
});
