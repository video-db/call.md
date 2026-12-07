/*
 * Words that change with the platform, in one place: where the Call.md icon
 * lives (the menu bar on macOS, the system tray on Windows), how shortcuts
 * read (⌥⇧R on macOS, Ctrl+Alt+Shift+R on Windows) and the lines built from
 * them. main.js requires this file; Settings loads it before its own
 * script; node tests require it.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CallmdWording = api;
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const isMac = (platform) => platform === 'darwin';

  /** Where the Call.md icon lives: "menu bar" on macOS, "system tray" on Windows. */
  function trayName(platform) {
    return isMac(platform) ? 'menu bar' : 'system tray';
  }

  /** Settings could not save a change. */
  function saveError(platform) {
    return `Could not save that change. Try again, or restart Call.md from the ${trayName(platform)}.`;
  }

  function parts(accel) {
    const all = String(accel || '')
      .split('+')
      .filter(Boolean);
    const key = all.pop() || '';
    const mods = new Set(all.map((p) => p.toLowerCase()));
    return { key, has: (...names) => names.some((n) => mods.has(n)) };
  }

  /** A shortcut as the Settings box shows it: "⌥⇧R" on macOS, "Ctrl+Alt+Shift+R" on Windows. */
  function keyLabel(accel, platform) {
    if (!accel) return '';
    const { key, has } = parts(accel);
    const mac = isMac(platform);
    const named = { space: 'Space', return: mac ? '↩' : 'Enter', tab: mac ? '⇥' : 'Tab' }[key.toLowerCase()] || (key.length === 1 ? key.toUpperCase() : key);
    if (mac) {
      let out = '';
      if (has('control', 'ctrl')) out += '⌃';
      if (has('alt', 'option')) out += '⌥';
      if (has('shift')) out += '⇧';
      if (has('command', 'cmd', 'commandorcontrol', 'cmdorctrl', 'super', 'meta')) out += '⌘';
      return named.length > 1 ? `${out} ${named}` : out + named;
    }
    const out = [];
    if (has('control', 'ctrl', 'commandorcontrol', 'cmdorctrl')) out.push('Ctrl');
    if (has('alt', 'option')) out.push('Alt');
    if (has('shift')) out.push('Shift');
    if (has('super', 'meta', 'command', 'cmd')) out.push('Win');
    return [...out, named === '.' ? 'Period' : named].join('+');
  }

  /** The keys spelled out: "Option+Shift+R" on macOS; on Windows the label already reads in words. */
  function keyName(accel, platform) {
    if (!accel) return '';
    if (!isMac(platform)) return keyLabel(accel, platform);
    const { key, has } = parts(accel);
    const out = [];
    if (has('control', 'ctrl')) out.push('Control');
    if (has('alt', 'option')) out.push('Option');
    if (has('shift')) out.push('Shift');
    if (has('command', 'cmd', 'commandorcontrol', 'cmdorctrl', 'super', 'meta')) out.push('Command');
    const k = { '.': 'Period', ',': 'Comma', space: 'Space', return: 'Return', tab: 'Tab' }[key.toLowerCase()] || (key.length === 1 ? key.toUpperCase() : key);
    return [...out, k].join('+');
  }

  /** Symbols and words together on macOS, for people who do not read the symbols: "⌥⇧R (Option+Shift+R)". */
  function keyText(accel, platform) {
    if (!accel) return '';
    return isMac(platform) ? `${keyLabel(accel, platform)} (${keyName(accel, platform)})` : keyLabel(accel, platform);
  }

  /**
   * The line under a shortcut box in Settings. The macOS box shows symbols,
   * so the line spells the keys out; the Windows box reads in words already,
   * so the line does not repeat it.
   */
  function shortcutHint(accel, platform) {
    if (!accel) return 'Click the box to set one.';
    return isMac(platform) ? keyName(accel, platform) : '';
  }

  /** A folder the way people know it: "~/Call.md" on macOS, "C:\Users\Ana\Call.md" on Windows. */
  function shownPath(dir, { home = '', platform } = {}) {
    const d = String(dir || '');
    if (isMac(platform) || platform === 'linux') {
      const h = String(home || '').replace(/\/+$/, '');
      if (h && (d === h || d.startsWith(`${h}/`))) return `~${d.slice(h.length)}`;
    }
    return d;
  }

  return { trayName, saveError, keyLabel, keyName, keyText, shortcutHint, shownPath };
});
