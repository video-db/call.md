'use strict';

/**
 * Keyboard shortcuts: what they do, their defaults, and how they are shown.
 *
 * Global shortcuts for the floating controls:
 *   record: start recording, or pause and resume it (the round button)
 *   stop:   stop recording (the square button)
 *   minimise: switch between the bar and the pill
 *
 * macOS defaults: Option+Shift+C records ("C" for Call), Option+Shift+Period
 * stops (a full stop). Not R: Cmd+Shift+R is Record.md's, Zoom's recording
 * shortcut and the browsers' hard reload, and an R one modifier away is easy
 * to mix up with it. The cost, chosen knowingly: while Call.md runs, the key
 * types no Ç on a US Mac layout, nor Ć (AltGr+Shift+C) on a Polish Windows one;
 * Settings changes it. A plain Shift+key would swallow a capital letter. Option+Space is easy to press but is ChatGPT's, Alfred's and
 * Raycast's launcher key on many Macs, so it is offered in Settings, not set
 * by default. Windows: Ctrl+Alt+Shift+C and Ctrl+Alt+Shift+Period (Win+Alt+R
 * and Win+Shift+R are the Game Bar's and Snipping Tool's recording keys).
 */

const DEFAULT_HOTKEYS = Object.freeze({
  darwin: Object.freeze({ record: 'Alt+Shift+C', stop: 'Alt+Shift+.', minimise: 'Alt+Shift+M' }),
  other: Object.freeze({ record: 'Control+Alt+Shift+C', stop: 'Control+Alt+Shift+.', minimise: 'Control+Alt+Shift+M' }),
});

/** Offered as a one-click choice in Settings. */
const SUGGESTED_RECORD_KEYS = Object.freeze({ darwin: 'Alt+Space', other: 'Control+Alt+Space' });

function defaultHotkeys(platform = process.platform) {
  return { ...(platform === 'darwin' ? DEFAULT_HOTKEYS.darwin : DEFAULT_HOTKEYS.other) };
}

const NAMED_KEYS = { space: 'Space', '.': '.', period: '.', ',': ',', comma: ',', return: 'Return', enter: 'Return', escape: 'Esc', esc: 'Esc', tab: 'Tab' };
const MAC_KEY_SYMBOLS = { Space: 'Space', Return: '↩', Esc: '⎋', Tab: '⇥', '.': '.', ',': ',' };

function displayKey(k, platform) {
  const named = NAMED_KEYS[k.toLowerCase()] || (k.length === 1 ? k.toUpperCase() : k);
  return platform === 'darwin' ? MAC_KEY_SYMBOLS[named] || named : named === '.' ? 'Period' : named;
}

/** "Alt+Shift+C" as people read it: "⌥⇧C" on macOS, "Ctrl+Alt+Shift+C" on Windows. */
function keyLabel(accel, platform = process.platform) {
  if (!accel) return '';
  // "+" separates parts, but a "+" key itself is written "Plus" in accelerators.
  const parts = String(accel)
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  const key = parts.pop() || '';
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const has = (...names) => names.some((n) => mods.has(n));
  if (platform === 'darwin') {
    let out = '';
    if (has('control', 'ctrl')) out += '⌃';
    if (has('alt', 'option', 'altgr')) out += '⌥';
    if (has('shift')) out += '⇧';
    if (has('command', 'cmd', 'commandorcontrol', 'cmdorctrl', 'super', 'meta')) out += '⌘';
    const k = displayKey(key, platform);
    return k.length > 1 ? `${out} ${k}` : out + k;
  }
  const out = [];
  if (has('control', 'ctrl', 'commandorcontrol', 'cmdorctrl')) out.push('Ctrl');
  if (has('alt', 'option', 'altgr')) out.push('Alt');
  if (has('shift')) out.push('Shift');
  if (has('super', 'meta', 'command', 'cmd')) out.push('Win');
  return [...out, displayKey(key, platform)].join('+');
}

/** The keys spelled out: "Option+Shift+C" on macOS, "Ctrl+Alt+Shift+C" on Windows. */
function keyName(accel, platform = process.platform) {
  if (!accel) return '';
  if (platform !== 'darwin') return keyLabel(accel, platform);
  const parts = String(accel)
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  const key = parts.pop() || '';
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const has = (...names) => names.some((n) => mods.has(n));
  const out = [];
  if (has('control', 'ctrl')) out.push('Control');
  if (has('alt', 'option', 'altgr')) out.push('Option');
  if (has('shift')) out.push('Shift');
  if (has('command', 'cmd', 'commandorcontrol', 'cmdorctrl', 'super', 'meta')) out.push('Command');
  const named = NAMED_KEYS[key.toLowerCase()] || (key.length === 1 ? key.toUpperCase() : key);
  return [...out, named === '.' ? 'Period' : named === ',' ? 'Comma' : named === 'Esc' ? 'Escape' : named].join('+');
}

/** What people read: "⌥⇧C (Option+Shift+C)" on macOS, "Ctrl+Alt+Shift+C" on Windows. */
function keyText(accel, platform = process.platform) {
  if (!accel) return '';
  return platform === 'darwin' ? `${keyLabel(accel, platform)} (${keyName(accel, platform)})` : keyLabel(accel, platform);
}

const MODIFIERS = { control: 'ctrl', ctrl: 'ctrl', alt: 'alt', option: 'alt', altgr: 'altgr', shift: 'shift', command: 'cmd', cmd: 'cmd', super: 'super', meta: 'super' };

/** An accelerator in one spelling, so "Shift+Option+r" and "Alt+Shift+C" compare equal. */
function canonical(accel, platform = process.platform) {
  const parts = String(accel || '')
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return '';
  const key = parts.pop();
  const mods = parts.map((p) => {
    const lower = p.toLowerCase();
    if (lower === 'commandorcontrol' || lower === 'cmdorctrl') return platform === 'darwin' ? 'cmd' : 'ctrl';
    return MODIFIERS[lower] || lower;
  });
  const named = NAMED_KEYS[key.toLowerCase()] || key;
  return [...new Set(mods)].sort().concat(named.toLowerCase()).join('+');
}

function sameShortcut(a, b, platform = process.platform) {
  return Boolean(a) && Boolean(b) && canonical(a, platform) === canonical(b, platform);
}

const WHAT = { record: { verb: 'records', noun: 'record' }, stop: { verb: 'stops', noun: 'stop' }, minimise: { verb: 'toggles the pill', noun: 'minimise' } };

/** Why a shortcut does not work, in a few words. */
function problemText(accel, problem, platform = process.platform) {
  const keys = keyText(accel, platform);
  if (problem === 'invalid') return `${keys} can't be used as a shortcut`;
  if (problem === 'same') return `${keys} is already the other shortcut`;
  return `${keys} is used by another app`;
}

/**
 * The line Settings and the controls show when a saved shortcut does not
 * work: which one, why, and what works instead. Null when it works.
 *   name: 'record' | 'stop'; saved: the saved accelerator; active: the one
 *   registered now ('' for none); problem: 'taken' | 'invalid' | 'same' | null
 */
function shortcutNote(name, { saved, active, problem }, platform = process.platform) {
  if (!problem || !saved) return null;
  const what = WHAT[name] || WHAT.record;
  if (active && !sameShortcut(active, saved, platform)) return `${problemText(saved, problem, platform)}, so ${keyText(active, platform)} ${what.verb} for now.`;
  return `${problemText(saved, problem, platform)}, so there is no ${what.noun} shortcut right now. Pick another one.`;
}

/**
 * After a shortcut change in Settings that did not take: why, and which
 * shortcut is still in use. kept: the shortcuts registered after the change.
 */
function changeWarning(problems, wanted, kept, platform = process.platform) {
  const lines = [];
  for (const name of ['record', 'stop', 'minimise']) {
    const problem = problems[name];
    if (!problem) continue;
    const what = WHAT[name];
    if (problem === 'same') {
      if (name === 'minimise') {
        lines.push('Minimise controls needs its own shortcut. Pick another one.');
        continue;
      }
      lines.push(`Record and Stop need different shortcuts${kept[name] ? `, so ${keyText(kept[name], platform)} still ${what.verb}` : ''}.`);
      continue;
    }
    lines.push(`${problemText(wanted[name], problem, platform)}${kept[name] ? `, so ${keyText(kept[name], platform)} still ${what.verb}` : `, so there is no ${what.noun} shortcut`}.`);
  }
  return lines.join(' ') || null;
}

/** What Settings says while a new shortcut is being pressed, in the platform's words. */
function captureTexts(platform = process.platform) {
  const mods = platform === 'darwin' ? 'Option, Control or Command' : 'Ctrl, Alt or the Windows key';
  return {
    needModifier: `Hold ${mods} too, so normal typing keeps working.`,
    unsupported: "That key can't be used for a shortcut. Try a letter, a number, Space or a function key.",
    sameAsOther: 'Record and Stop need different shortcuts. Pick another one.',
  };
}

module.exports = {
  DEFAULT_HOTKEYS,
  SUGGESTED_RECORD_KEYS,
  defaultHotkeys,
  keyLabel,
  keyName,
  keyText,
  canonical,
  sameShortcut,
  problemText,
  shortcutNote,
  changeWarning,
  captureTexts,
};
