'use strict';

// The pane becomes visible at DOM readiness, before the first Settings reply.
const platform = window.callmd.platform || 'darwin';
document.documentElement.classList.add({ win32: 'win', darwin: 'mac', linux: 'linux' }[platform]);

const $ = (id) => document.getElementById(id);
let signedIn = false;
let keys = { record: '', stop: '' };
let defaults = { record: '', stop: '' };
let suggested = '';
let active = { record: '', stop: '' };
let notes = { record: null, stop: null };
let texts = {
  needModifier: 'Hold Option, Control or Command too, so normal typing keeps working.',
  unsupported: "That key can't be used for a shortcut. Try a letter, a number, Space or a function key.",
  sameAsOther: 'Record and Stop need different shortcuts. Pick another one.',
};
let capturing = null; // the action whose shortcut is being set
let coachDefault = '';
let promptMax = 2000;
let loaded = false;
let activePane = !window.callmd.settingsPane;
let visit = 0;
// A newer route or user action supersedes a field or setup request waiting for the first model.
let pendingFocus = null;
let pendingSeeIt = null;
let seeItTimer = null;
let pendingGuide = false; // the pending focus was a guide pointer's, so unpoint cancels it too
function cancelPendingFocus() {
  pendingFocus = null;
  pendingGuide = false;
  pendingSeeIt = null;
}
function clearSeeIt({ keepNote = false } = {}) {
  for (const node of document.querySelectorAll('.edu-pulse')) node.classList.remove('edu-pulse');
  clearTimeout(seeItTimer);
  seeItTimer = null;
  if (!keepNote) $('see-it-note').hidden = true;
}
function applySeeIt({ tab = null, pulse = null, note = null } = {}) {
  clearSearch({ restoreTab: false });
  if (tab) showTab(tab);
  clearSeeIt();
  document.querySelectorAll('.edu-point').forEach((r) => r.classList.remove('edu-point'));
  if (note) {
    $('see-it-note-text').textContent = note;
    $('see-it-note').hidden = false;
    if (mainPane) mainPane.scrollTop = 0;
    return;
  }
  if (!pulse) return;
  let target = null;
  try { target = document.querySelector(pulse); } catch { return; }
  if (!target) return;
  const adv = target.closest('.adv-wrap');
  if (adv) setAdvanced(adv, true);
  // With summaries off, point to the switch that reveals the language choice.
  if (target.id === 'summary-language-row' && target.hidden) target = $('summary');
  if (target.hidden || target.closest('[hidden]')) return;
  const frame = target.closest('.row, .search-box') || target;
  frame.scrollIntoView({ block: 'center' });
  void frame.offsetWidth;
  frame.classList.add('edu-pulse');
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  seeItTimer = setTimeout(() => clearSeeIt({ keepNote: true }), reduced ? 2400 : 1000);
}
document.addEventListener('pointerdown', cancelPendingFocus, true);
document.addEventListener('keydown', cancelPendingFocus, true);
document.addEventListener('focusin', cancelPendingFocus, true);
document.addEventListener('input', cancelPendingFocus, true);
const panels = document.querySelectorAll('[role="tabpanel"]');
function pendingValues(pending) {
  document.body.setAttribute('aria-busy', String(pending));
  $('summary-prompt').classList.toggle('sk', pending);
  const searchWrap = document.querySelector('.search-wrap');
  if (searchWrap) searchWrap.inert = pending;
  for (const panel of panels) panel.inert = pending;
}
for (const row of document.querySelectorAll('.row:not(#screen-audio), .asst')) {
  const sk = document.createElement('i');
  sk.className = row.querySelector(':scope > input') ? 'sk toggle' : row.querySelector(':scope > select') ? 'sk select' : row.querySelector(':scope > .seg') ? 'sk wide' : row.querySelector(':scope > .keys') ? 'sk keys' : row.querySelector(':scope > .chip, :scope > #use-defaults') ? 'sk chip' : row.id === 'version-row' ? 'sk text' : 'sk';
  sk.setAttribute('aria-hidden', 'true');
  row.append(sk);
}
// Remember only the height of wrapped text, never the prompt itself, for the next shell.
new ResizeObserver(() => {
  const prompt = $('summary-prompt');
  if (activePane && loaded && prompt.offsetHeight) window.callmd.send('settings', { type: 'prompt-height', height: prompt.offsetHeight });
}).observe($('summary-prompt'));
// Cache only the space the switcher occupied, including fractional widths at display scale.
const summaryEngines = document.querySelector('[data-feature="summary"] .engines');
const summaryPlaceholder = document.createElement('i');
summaryPlaceholder.className = 'sk summary-engines';
summaryPlaceholder.hidden = true;
summaryPlaceholder.setAttribute('aria-hidden', 'true');
summaryEngines.after(summaryPlaceholder);
new ResizeObserver(([entry]) => {
  const width = entry.borderBoxSize[0].inlineSize;
  if (activePane && loaded && width) window.callmd.send('settings', { type: 'summary-width', width });
}).observe(summaryEngines, { box: 'border-box' });
pendingValues(true);
if (platform === 'linux') {
  for (const id of ['calls-head', 'calls-card', 'call-row', 'stop-row', 'screen-row', 'quality-row']) $(id).hidden = true;
  $('screen-audio').hidden = false;
}

function explain(button, text) {
  button.dataset.tip = text;
  button.setAttribute('aria-label', text);
}
for (const button of document.querySelectorAll('.explain .info')) {
  button.append($('quiet-stop-info').firstElementChild.cloneNode(true));
  explain(button, button.dataset.tip);
}
for (const select of document.querySelectorAll('select')) {
  const wrap = document.createElement('span');
  wrap.className = 'sel-wrap';
  select.before(wrap);
  wrap.append(select);
  wrap.insertAdjacentHTML('beforeend', '<svg class="sel-caret" viewBox="0 0 256 256" aria-hidden="true"><path d="M216.49,104.49l-80,80a12,12,0,0,1-17,0l-80-80a12,12,0,0,1,17-17L128,159l71.51-71.52a12,12,0,0,1,17,17Z"/></svg>');
}
function setAdvanced(wrap, open) {
  if (!wrap) return;
  wrap.classList.toggle('open', open);
  wrap.querySelector('.adv-btn')?.setAttribute('aria-expanded', String(open));
  const drawer = wrap.querySelector('.adv-drawer');
  if (drawer) drawer.inert = !open;
}
for (const wrap of document.querySelectorAll('.adv-wrap')) {
  setAdvanced(wrap, false);
  wrap.querySelector('.adv-btn').addEventListener('click', () => setAdvanced(wrap, !wrap.classList.contains('open')));
}

function showPromptNote() {
  const value = $('coach-prompt').value.trim();
  const full = $('coach-prompt').value.length >= promptMax;
  const isDefault = !value || value === coachDefault;
  const reset = $('coach-default');
  reset.disabled = isDefault;
  if (isDefault) {
    reset.dataset.tip = 'Already the default';
    reset.setAttribute('aria-description', 'Already the default');
  } else {
    delete reset.dataset.tip;
    reset.removeAttribute('aria-description');
  }
  const note = $('prompt-note');
  note.hidden = !full;
  note.textContent = full ? `It can be up to ${promptMax.toLocaleString('en-US')} characters. Anything longer is cut.` : '';
}

// The platform's words (wording.js, shared with main.js): "⌥⇧C" or "Ctrl+Alt+Shift+C", the menu bar or the system tray.
const Wd = window.CallmdWording;
const label = (accel) => Wd.keyLabel(accel, platform);
const text = (accel) => Wd.keyText(accel, platform);

/** Two shortcuts that are the same keys, however they are written. */
function sameKeys(a, b) {
  const norm = (accel) => {
    const parts = String(accel || '').split('+').filter(Boolean).map((p) => p.toLowerCase());
    const key = parts.pop() || '';
    return [...new Set(parts.map((p) => ({ option: 'alt', ctrl: 'control', cmd: 'command', meta: 'super' })[p] || p))].sort().concat(key).join('+');
  };
  return Boolean(a) && Boolean(b) && norm(a) === norm(b);
}

function keyCaps(accel) {
  if (!accel) return [];
  const parts = String(accel).split('+').filter(Boolean);
  const rawKey = parts.pop() || '';
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const mac = platform === 'darwin';
  const named = { space: 'Space', return: mac ? '↩' : 'Enter', tab: mac ? '⇥' : 'Tab' }[rawKey.toLowerCase()] || (rawKey.length === 1 ? rawKey.toUpperCase() : rawKey);
  const out = [];
  if (mac) {
    if (mods.has('control') || mods.has('ctrl')) out.push('⌃');
    if (mods.has('alt') || mods.has('option')) out.push('⌥');
    if (mods.has('shift')) out.push('⇧');
    if (mods.has('command') || mods.has('cmd') || mods.has('commandorcontrol') || mods.has('cmdorctrl') || mods.has('super') || mods.has('meta')) out.push('⌘');
    if (named) out.push(named);
    return out;
  }
  if (mods.has('control') || mods.has('ctrl') || mods.has('commandorcontrol') || mods.has('cmdorctrl')) out.push('Ctrl');
  if (mods.has('alt') || mods.has('option')) out.push('Alt');
  if (mods.has('shift')) out.push('Shift');
  if (mods.has('super') || mods.has('meta') || mods.has('command') || mods.has('cmd')) out.push(platform === 'win32' ? 'Win' : 'Super');
  if (named) out.push(named === '.' ? 'Period' : named);
  return out;
}

// The button's accessible name keeps the action, so a screen reader hears what the keys do and not only the keys.
const KEY_ACTIONS = { record: 'Record shortcut', stop: 'Stop shortcut', minimise: 'Shrink shortcut' };

function showKeys() {
  for (const which of ['record', 'stop', 'minimise']) {
    const el = $(`key-${which}`);
    const isCapturing = capturing === which;
    el.classList.toggle('capturing', isCapturing);
    if (isCapturing) {
      el.textContent = 'Press the keys…';
      const tip = which === 'minimise' ? 'Press the keys, Delete to clear, Esc to cancel' : 'Press the keys, Esc to cancel';
      el.setAttribute('aria-label', `${KEY_ACTIONS[which]}: ${tip}`);
      el.title = tip;
    } else {
      const caps = keyCaps(keys[which]);
      if (caps.length) {
        el.replaceChildren(...caps.map((k) => {
          const cap = document.createElement('span');
          cap.className = 'cap';
          cap.setAttribute('aria-hidden', 'true');
          cap.textContent = k;
          return cap;
        }));
      } else {
        const cap = document.createElement('span');
        cap.className = 'cap empty';
        cap.setAttribute('aria-hidden', 'true');
        cap.textContent = 'None';
        el.replaceChildren(cap);
      }
      const spelled = Wd.keyName(keys[which], platform) || 'None · Click, then press the keys you want';
      el.setAttribute('aria-label', `${KEY_ACTIONS[which]}: ${spelled}`);
      el.title = spelled;
    }
  }
  const problem = notes.record || notes.stop || notes.minimise;
  $('keys-note').hidden = !problem;
  $('keys-note').textContent = problem || '';
  $('use-suggested').textContent = `Use ${label(suggested)} to record`;
  $('use-defaults').textContent = 'Restore defaults';
}

const CODE_KEYS = { Space: 'Space', Period: '.', Comma: ',', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=', Backquote: '`', Enter: 'Return', Tab: 'Tab' };

/** The physical key, so Option+R reads as R and not as the symbol Option types. Null for keys a shortcut can't use. */
function keyFromCode(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (/^Arrow(Up|Down|Left|Right)$/.test(code)) return code.slice(5);
  return CODE_KEYS[code] || null;
}

function startCapture(which) {
  capturing = which;
  message('');
  showKeys();
  window.callmd.invoke('settings', { type: 'keys-capture', on: true });
}

function endCapture() {
  if (!capturing) return;
  capturing = null;
  showKeys();
  window.callmd.invoke('settings', { type: 'keys-capture', on: false });
}

document.addEventListener(
  'keydown',
  (e) => {
    if (!capturing) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape' && !e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey) return endCapture();
    if (['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'OS', 'CapsLock', 'Fn'].includes(e.key)) return;
    if (capturing === 'minimise' && ['Delete', 'Backspace'].includes(e.key) && !(e.altKey || e.shiftKey || e.metaKey || e.ctrlKey)) {
      keys.minimise = '';
      endCapture();
      return saveKeys();
    }
    const key = keyFromCode(e.code);
    if (!key) {
      message(texts.unsupported, true);
      return;
    }
    if (!(e.ctrlKey || e.altKey || e.metaKey) && !/^F\d+$/.test(key)) {
      message(texts.needModifier, true);
      return;
    }
    const mods = [];
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push(platform === 'darwin' ? 'Command' : 'Super');
    const accel = [...mods, key].join('+');
    const other = Object.keys(keys).find(name => name !== capturing && sameKeys(accel, keys[name]));
    if (other) {
      message([other, capturing].includes('minimise') ? 'Shrink controls needs its own shortcut. Pick another one.' : texts.sameAsOther, true);
      return;
    }
    keys[capturing] = accel;
    endCapture();
    saveKeys();
  },
  true
);

for (const which of ['record', 'stop', 'minimise']) {
  $(`key-${which}`).addEventListener('click', () => (capturing === which ? endCapture() : startCapture(which)));
}
$('use-suggested').addEventListener('click', () => {
  endCapture();
  if (sameKeys(suggested, keys.minimise)) return message('Shrink controls already uses this shortcut.', true);
  if (sameKeys(suggested, keys.stop)) {
    message(texts.sameAsOther, true);
    return;
  }
  keys.record = suggested;
  saveKeys();
});
$('use-defaults').addEventListener('click', () => {
  endCapture();
  keys = { ...defaults };
  saveKeys();
});
window.addEventListener('blur', endCapture);

// Every change saves at once, like macOS System Settings. The coach prompt
// saves a moment after typing stops, when the box loses focus, and when the
// window closes.
let promptTimer = null;
let savedPrompt = '';
function promptValue() {
  return $('coach-prompt').value.trim() || coachDefault;
}
function savePrompt() {
  clearTimeout(promptTimer);
  const value = promptValue();
  if (value === savedPrompt) return;
  savedPrompt = value;
  save({ coach_prompt: value });
}
$('coach-prompt').addEventListener('input', () => {
  showPromptNote();
  clearTimeout(promptTimer);
  promptTimer = setTimeout(savePrompt, 900);
});
$('coach-prompt').addEventListener('blur', savePrompt);
$('coach-default').addEventListener('click', () => {
  $('coach-prompt').value = coachDefault;
  showPromptNote();
  savePrompt();
});
let summaryPromptTimer = null;
let savedSummaryPrompt = '';
function saveSummaryPrompt() {
  clearTimeout(summaryPromptTimer);
  const value = $('summary-prompt').value.trim();
  if (value === savedSummaryPrompt) return;
  savedSummaryPrompt = value;
  save({ summary_prompt: value });
}
$('summary-prompt').addEventListener('input', () => {
  clearTimeout(summaryPromptTimer);
  summaryPromptTimer = setTimeout(saveSummaryPrompt, 900);
});
$('summary-prompt').addEventListener('blur', saveSummaryPrompt);
$('open-during').addEventListener('change', () => save({ assistants: { open_during: $('open-during').checked } }));
function summaryFollows(on) {
  $('summary-prompt').hidden = !on;
  $('summary-language-row').hidden = !on;
}
// Navigation keeps the page alive. Window teardown can still happen before the hide message.
function flushPrompts() {
  clearTimeout(promptTimer);
  clearTimeout(summaryPromptTimer);
  if (!loaded) return;
  const patch = {};
  const coach = promptValue(), summary = $('summary-prompt').value.trim();
  if (coach !== savedPrompt) patch.coach_prompt = savedPrompt = coach;
  if (summary !== savedSummaryPrompt) patch.summary_prompt = savedSummaryPrompt = summary;
  if (Object.keys(patch).length) window.callmd.send('settings', { type: 'save-now', patch });
}
window.addEventListener('beforeunload', flushPrompts);
$('summary-language').addEventListener('change', () => save({ summary_language: $('summary-language').value }));
$('language').addEventListener('change', () => save({ language: $('language').value }));
$('reminders').addEventListener('change', () => {
  const minutes = Number($('reminders').value);
  save({ reminders: { enabled: minutes > 0, lead_minutes: minutes > 0 ? minutes : 2 } });
});
$('coaching').addEventListener('change', () => save({ coaching: $('coaching').checked }));
$('call-action').addEventListener('change', () => save({ call_action: $('call-action').value }));
$('stop-on-end').addEventListener('change', () => save({ stop_on_call_end: $('stop-on-end').checked }));
$('minimise-bar').addEventListener('change', () => save({ minimise_bar: $('minimise-bar').checked }));
$('sounds').addEventListener('change', () => save({ sounds: $('sounds').checked }));
$('show-tips').addEventListener('change', () => save({ show_tips: $('show-tips').checked }));
for (const b of $('appearance').querySelectorAll('button')) b.addEventListener('click', () => save({ appearance: b.dataset.v }));
// Where a call opens after Stop and from Recent calls: the browser page (default) or the Call.md window.
for (const b of $('open-calls').querySelectorAll('button')) b.addEventListener('click', () => save({ open_calls: b.dataset.v }));
$('names').addEventListener('change', () => option('names', $('names').checked));
$('login').addEventListener('change', () => option('login', $('login').checked));
$('show').addEventListener('change', () => option('show', $('show').value));

/** Pause cards and reminders: 1 hour, or until midnight tonight. */
$('dnd').addEventListener('change', () => {
  const v = $('dnd').value;
  const now = new Date();
  const until = v === 'hour' ? now.getTime() + 3_600_000 : v === 'tomorrow' ? new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() : 0;
  save({ dnd_until: until });
});
function showDnd(until) {
  const on = Number(until) > Date.now();
  // Which choice is on is read from the time itself (until tomorrow ends at tonight's midnight), so Settings opened again shows it.
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  if (document.activeElement !== $('dnd')) $('dnd').value = !on ? 'off' : Number(until) === midnight ? 'tomorrow' : 'hour';
  $('dnd').querySelector('[value="hour"]').textContent = on && Number(until) !== midnight
    ? `Until ${new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
    : 'For 1 hour';
}

/** Open at login, Show the controls and Speaker names live with the ⋮ list's options (main.js setOption). */
async function option(key, value) {
  try {
    const r = await window.callmd.invoke('settings', { type: 'option', key, value });
    if (r && r.settings) apply(r);
    message('Saved');
  } catch (error) {
    message(String((error && error.message) || error), true);
  }
}

/** The apps whose calls are not asked about (the call card's "Ignore this app"); a click takes one off. */
function showMuted(list) {
  const apps = Array.isArray(list) ? list : [];
  // Linux has no call detection, so neither the switch nor its muted apps show there.
  $('muted-row').hidden = apps.length === 0 || platform === 'linux';
  $('muted-apps').replaceChildren(
    ...apps.map((a) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = `${a.name} ✕`;
      b.title = `Ask about ${a.name} calls again`;
      b.addEventListener('click', () => save({ muted_apps: apps.filter((x) => x.id !== a.id).map((x) => x.id) }));
      return b;
    })
  );
}
$('review').addEventListener('change', () => save({ review: $('review').checked }));
$('captions').addEventListener('change', () => save({ captions: $('captions').checked }));
$('share').addEventListener('change', () => save({ controls_in_screen_share: $('share').checked }));
$('notice').addEventListener('change', () => save({ recording_notice: $('notice').checked }));
$('invite-note').addEventListener('change', () => save({ invite_note: $('invite-note').value }));

$('limit').addEventListener('change', () => save({ max_recording_minutes: Number($('limit').value) }));
$('quiet-stop').addEventListener('change', () => save({ quiet_stop_minutes: Number($('quiet-stop').value) }));
$('screen-default').addEventListener('change', () => save({ screen_default: $('screen-default').value }));
$('quality').addEventListener('change', () => save({ video_quality: $('quality').value }));
$('credits').addEventListener('click', () => window.callmd.invoke('settings', { type: 'credits' }));

// App and Web are independent of which assistant Ask opens.
const askSet = async (patch) => apply(await window.callmd.invoke('settings', { type: 'ask-set', ...patch }));
function closeOptions() {
  for (const b of document.querySelectorAll('.actions .more[aria-expanded="true"]')) {
    b.setAttribute('aria-expanded', 'false');
    $(b.getAttribute('aria-controls')).hidden = true;
  }
}
window.closeSettingsOptions = closeOptions;
document.addEventListener('click', (e) => { if (!e.target.closest('.actions .more')) closeOptions(); });
document.addEventListener('focusin', (e) => { if (!e.target.closest('.actions')) closeOptions(); });
document.addEventListener('keydown', (e) => {
  const open = document.querySelector('.actions .more[aria-expanded="true"]');
  if (open && e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeOptions();
    open.focus();
  }
}, true);

for (const row of document.querySelectorAll('.asst')) {
  const id = row.dataset.assistant;
  const logo = row.querySelector('.logo');
  logo.innerHTML = MARKS[id];
  const menu = row.querySelector('.acts');
  const more = row.querySelector('.more');
  const act = (type, choose = false) => window.callmd.invoke('settings', { type, assistant: id, choose }).then(apply);
  more.addEventListener('click', () => {
    const opening = menu.hidden;
    closeOptions();
    if (opening) {
      menu.hidden = false;
      more.setAttribute('aria-expanded', 'true');
      menu.querySelector('button:not([hidden])').focus();
    }
  });
  row.querySelector('.check').addEventListener('click', () => act('ask-check'));
  row.querySelector('.again').addEventListener('click', () => act('ask-connect'));
  row.querySelector('.get').addEventListener('click', () => act('ask-get-app'));
  for (const b of row.querySelectorAll('.opens button')) {
    b.addEventListener('click', () => askSet({ assistant: id, opens: b.dataset.v }));
  }
  row.addEventListener('click', (e) => {
    if (e.target.closest('.actions, .opens')) return;
    // While another app is the only one set up, keep Ask working there until this connection succeeds.
    if (logo.classList.contains('off') && (e.target.closest('.logo') || !$('open-during').disabled)) act('ask-connect', true);
    else askSet({ default: id });
  });
  row.querySelector('.nm').addEventListener('keydown', (e) => {
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    const next = document.querySelector('.asst:not([hidden]):not(#' + row.id + ') .nm');
    if (next) { e.preventDefault(); next.focus(); next.click(); }
  });
}
$('ask-copy').addEventListener('click', async () => {
  const r = await window.callmd.invoke('settings', { type: 'ask-copy' });
  message(r && r.copied ? 'MCP address copied.' : 'Could not copy the MCP address.', r && r.copied ? 'note' : 'error');
});

function showAsk(ask, account) {
  if (!ask) return;
  const out = !account?.signedIn;
  $('ask-default').hidden = out;
  $('ai-advanced').hidden = out;
  $('ask-signed-out').hidden = !out;
  if (out) return;
  const routes = ask.routes || [];
  const ready = routes.filter((r) => ['setup', 'connected'].includes(r.state));
  // Only the person's own pick counts: none is marked, or stored, until they choose one.
  const chosen = ready.find((r) => r.id === ask.default) || null;
  const picked = ask.default || null;
  for (const row of document.querySelectorAll('.asst')) {
    const route = routes.find((r) => r.id === row.dataset.assistant);
    row.hidden = !route;
    if (!route) continue;
    const on = route.id === picked;
    const connected = ready.includes(route);
    const logo = row.querySelector('.logo');
    logo.classList.toggle('off', !connected);
    logo.setAttribute('aria-label', connected ? route.name : 'Connect ' + route.name);
    row.querySelector('.nm').setAttribute('aria-pressed', String(on));
    row.querySelector('.def').hidden = !on;
    row.querySelector('.nm').title = on ? '' : 'Make default';
    row.querySelector('.check').hidden = !connected;
    row.querySelector('.again').hidden = !connected;
    row.querySelector('.get').hidden = route.app;
    row.querySelector('.actions').hidden = !connected && route.app;
    for (const b of row.querySelectorAll('.opens button')) {
      b.disabled = b.dataset.v === 'app' && !route.app;
      b.setAttribute('aria-pressed', String(b.dataset.v === (route.app ? route.opens : 'web')));
    }
  }
  $('ask-copy').textContent = (ask.address || '').replace(/^https?:\/\//, '');
  $('open-during-name').textContent = chosen ? 'Open ' + chosen.name : 'Open';
  $('open-during').disabled = !chosen;
  const row = $('open-during').closest('.row');
  if (chosen) {
    row.removeAttribute('tabindex');
    row.removeAttribute('aria-description');
  } else {
    row.tabIndex = 0;
    row.setAttribute('aria-description', picked ? 'Connect it first' : 'Set a default AI app above first');
  }
}
/** The About row's line on updates (the standalone app only): what the last check found. */
function updateLine(u) {
  if (!u) return '';
  if (u.state === 'checking') return 'Checking for updates…';
  if (u.state === 'downloading') return `Downloading ${u.version} · ${u.progress}%`;
  if (u.state === 'preparing') return `Preparing ${u.version}…`;
  if (u.state === 'ready') return u.queued ? 'Restarts after processing' : `${u.version} is ready`;
  if (u.state === 'unavailable') return platform === 'linux' ? 'Install Call.md from its package to get updates.' : 'Move Call.md to your Applications folder to get updates.';
  if (u.state === 'failed') return 'Could not check for updates. It tries again later.';
  if (u.state === 'current') {
    const min = u.checkedAt ? Math.round((Date.now() - u.checkedAt) / 60000) : null;
    if (min === null) return 'Up to date';
    return `Up to date · checked ${min < 1 ? 'just now' : min < 60 ? `${min} min ago` : `${Math.round(min / 60)} h ago`}`;
  }
  return 'Looks for updates by itself';
}

const updateButton = $('update-check');
let updateTimer;
function showUpdate(u) {
  clearTimeout(updateTimer);
  $('update-status').textContent = updateLine(u);
  const state = u?.state || 'idle';
  const downloading = state === 'downloading';
  const preparing = state === 'preparing';
  const ready = state === 'ready';
  const remaining = state === 'current' ? u.checkedAt + 3000 - Date.now() : 0;
  const button = updateButton;
  button.dataset.state = remaining > 0 ? 'current' : state === 'current' ? 'idle' : state;
  button.classList.toggle('tonal', ready && u.busy && !u.queued);
  button.hidden = state === 'unavailable';
  button.disabled = button.hidden || Boolean(u?.queued);
  button.textContent = state === 'checking' ? 'Checking…'
    : downloading ? `Downloading ${u.version}`
    : preparing ? 'Preparing…'
    : ready ? (u.busy || u.queued ? 'Restart when done' : 'Restart to update')
    : remaining > 0 ? 'Up to date'
    : state === 'failed' ? 'Try again' : 'Check for updates';
  button.style.setProperty('--progress', downloading ? u.progress + '%' : '0%');
  for (const key of ['aria-disabled', 'role', 'aria-valuenow', 'aria-label', 'aria-valuetext']) button.removeAttribute(key);
  if (state === 'checking' || downloading || preparing) button.setAttribute('aria-disabled', 'true');
  if (downloading || preparing) {
    button.setAttribute('role', 'progressbar');
    button.setAttribute('aria-valuenow', String(downloading ? u.progress : 100));
    if (downloading) button.setAttribute('aria-label', `Downloading ${u.version}, ${u.progress} percent`);
    else button.setAttribute('aria-valuetext', 'Preparing…');
  }
  if (remaining > 0) updateTimer = setTimeout(() => showUpdate(u), remaining);
}

updateButton.addEventListener('click', () => {
  if (updateButton.disabled || updateButton.getAttribute('aria-disabled') === 'true') return;
  const type = updateButton.dataset.state === 'ready' ? 'update-restart' : 'update-check';
  window.callmd.invoke('settings', { type }).catch(() => load());
});
$('update-quit').addEventListener('change', () => save({ update_on_quit: $('update-quit').checked }));
$('share-usage').addEventListener('change', () => save({ share_usage: $('share-usage').checked }));

$('diagnostics').addEventListener('click', async () => {
  const r = await window.callmd.invoke('settings', { type: 'diagnostics' }).catch(() => null);
  if (r && r.ok) message(`Saved diagnostics ${r.reportId}. ${platform === 'darwin' ? 'Finder' : 'File Explorer'} shows the file.`, 'note');
  else if (r && r.message) message(r.message, 'error');
});

/** Shows the account: who is signed in, or the ways to sign in. */
function showAccount(account) {
  signedIn = Boolean(account && account.signedIn);
  const pending = Boolean(account && account.pending);
  $('account').textContent = signedIn
    ? `Signed in${account.email ? ` as ${account.email}` : ''}`
    : pending
      ? account.via === 'console'
        ? 'Finish signing in in your browser'
        : 'Waiting for you to sign in in the browser'
      : 'Not signed in';
  $('auth').textContent = signedIn ? 'Sign out' : pending ? 'Open the page again' : 'Sign in';
  $('auth').classList.toggle('primary', !signedIn && !pending);
  $('credits-row').hidden = !signedIn;
}

/** Puts the saved values on screen. Leaves alone what the user is in the middle of: a prompt being typed, a shortcut being pressed. */
function apply(data, { initial = false } = {}) {
  if (!activePane || (!loaded && !initial) || !data?.settings) return;
  showAsk(data.ask, data.account);
  window.renderAgents?.(data);
  const s = data.settings;
  defaults = data.defaults || defaults;
  suggested = data.suggested || suggested;
  active = data.active || active;
  notes = data.keys_notes || { record: null, stop: null };
  texts = { ...texts, ...(data.capture_texts || {}) };
  if (!capturing) keys = { record: (s.hotkeys && s.hotkeys.record) || '', stop: (s.hotkeys && s.hotkeys.stop) || '', minimise: s.hotkeys?.minimise || '' };
  showKeys();
  if (initial) {
    for (const id of ['language', 'summary-language']) {
      $(id).replaceChildren(...data.languages.map(l => new Option(l.label, l.code)));
    }
  }
  $('language').value = s.language || 'auto';
  $('summary-language').value = s.summary_language || 'auto';
  $('reminders').value = String(s.reminders.enabled === false ? 0 : s.reminders.lead_minutes || 2);
  $('coaching').checked = s.coaching !== false;
  $('call-action').value = s.detect_calls === false ? 'off' : s.call_action === 'record' ? 'record' : 'ask';
  $('stop-on-end').checked = s.stop_on_call_end === true;
  $('minimise-bar').checked = s.minimise_bar === true;
  // Linux has no call detection: its section and rows go.
  $('calls-head').hidden = platform === 'linux';
  $('calls-card').hidden = platform === 'linux';
  $('call-row').hidden = platform === 'linux';
  $('stop-row').hidden = platform === 'linux';
  $('sounds').checked = s.sounds === true;
  showDnd(s.dnd_until);
  $('show-tips').checked = s.show_tips !== false;
  const theme = ['light', 'dark'].includes(s.appearance) ? s.appearance : 'system';
  for (const b of $('appearance').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === theme));
  const opens = s.open_calls === 'app' ? 'app' : 'browser';
  for (const b of $('open-calls').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === opens));
  const opts = data.options || {};
  $('show').value = opts.show === 'recording' ? 'recording' : 'always';
  $('login-row').hidden = !opts.loginAvailable;
  $('login').checked = Boolean(opts.openAtLogin);
  $('names').checked = s.speaker_names !== false;
  showMuted(data.mutedApps);
  $('summary').checked = s.summary !== false;
  summaryFollows($('summary').checked);
  $('open-during').checked = !$('open-during').disabled && s.assistants?.open_during === true;
  $('review').checked = s.review !== false;
  $('captions').checked = s.captions !== false;
  $('share').checked = s.controls_in_screen_share === true;
  $('notice').checked = s.recording_notice !== false;
  $('invite-note').value = s.invite_note === 'never' ? 'never' : 'ask';
  $('limit').value = String(s.max_recording_minutes || 90);
  $('quiet-stop').value = String(Number.isFinite(s.quiet_stop_minutes) ? s.quiet_stop_minutes : 0);
  $('screen-default').value = s.screen_default === 'off' ? 'off' : 'display';
  $('quality').value = s.video_quality === '1080p' ? '1080p' : '720p';
  // Windows records displays without window capture. Linux can only record audio.
  const screenOn = platform !== 'linux' && (data.window?.available || (platform === 'win32' && data.window?.reason === 'platform'));
  $('screen-audio').hidden = platform !== 'linux';
  $('screen-row').hidden = !screenOn;
  $('quality-row').hidden = !screenOn;
  showUpdate(data.updates);
  $('version').textContent = data.version || '';
  $('update-row').hidden = !data.updates;
  $('update-quit-row').hidden = !data.updates;
  $('update-quit').checked = s.update_on_quit !== false;
  $('share-usage').checked = s.share_usage !== false;
  coachDefault = data.coach_prompt_default || coachDefault;
  promptMax = Number(data.coach_prompt_max) || promptMax;
  $('coach-prompt').maxLength = promptMax;
  const box = $('coach-prompt');
  const typing = document.activeElement === box || box.value.trim() !== savedPrompt;
  if (initial || !typing) {
    box.value = s.coach_prompt || coachDefault;
    savedPrompt = box.value.trim();
  }
  const summaryBox = $('summary-prompt');
  if (initial || (document.activeElement !== summaryBox && summaryBox.value.trim() === savedSummaryPrompt)) {
    summaryBox.value = s.summary_prompt || '';
    savedSummaryPrompt = summaryBox.value.trim();
  }
  showPromptNote();
  showAccount(data.account || {});
  if (!loaded) {
    loaded = true;
    $('summary-prompt').style.removeProperty('height');
    pendingValues(false);
    if (['ai', 'calendar'].includes(currentTab)) window.settingsAskRefresh?.();
    pendingFocus?.();
    pendingFocus = null;
    if (pendingSeeIt) {
      const job = pendingSeeIt;
      pendingSeeIt = null;
      applySeeIt(job);
    }
  }
  if ($('settings-search').value.trim()) runSearch();
}

async function load() {
  const current = visit;
  let data;
  try {
    data = await window.callmd.invoke('settings', { type: 'load' });
  } catch (error) {
    if (current === visit && activePane) throw error;
    return;
  }
  if (current !== visit || !activePane) return;
  if (!data?.settings) throw new Error(Wd.saveError(platform));
  apply(data, { initial: !loaded });
}

/** Something changed elsewhere (the menu, a tip's x, sign-in finishing): show it. */
let refreshing = false;
let refreshAgain = false; // a change arrived while a load was under way: what that load shows may be from before it
async function refresh() {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  try {
    do {
      refreshAgain = false;
      await load();
    } while (refreshAgain && activePane);
  } catch (error) {
    if (activePane) message(String(error), true);
  } finally {
    refreshing = false;
  }
}

/** Eight sections in the sidebar; the others hide. */
const TABS = ['general', 'appearance', 'recording', 'transcript', 'ai', 'calendar', 'shortcuts', 'account'];
const TAB_ALIASES = { coach: 'transcript', assistants: 'ai', ask: 'ai', about: 'account' };
const FIELD_TABS = {
  apikey: 'account',
  'detect-calls': 'recording',
  'minimise-bar': 'appearance',
  'key-record': 'shortcuts',
  'open-calls': 'general',
  'answer-here': 'ai',
  'summary-prompt': 'ai',
  'summary-language': 'ai',
  'meetings-sync': 'calendar',
  'meetings-setup': 'calendar',
};
let currentTab = 'general';
const mainPane = document.querySelector('.settings-main');
const searchInput = $('settings-search');
const searchClear = $('settings-search-clear');
const searchHeading = $('search-heading');
const searchEmpty = $('search-empty');
const searchEmptyTitle = $('search-empty-title');
const searchStatus = $('search-status');
const searchChapters = new Map();
for (const t of TABS) {
  const ch = document.createElement('div');
  ch.className = 'search-chapter';
  ch.dataset.searchHead = t;
  ch.hidden = true;
  ch.textContent = $(`tabbtn-${t}`).textContent.trim();
  $(`tab-${t}`).before(ch);
  searchChapters.set(t, ch);
}
function unwrapMarks() {
  for (const m of document.querySelectorAll('mark.hl')) {
    const parent = m.parentNode;
    m.replaceWith(document.createTextNode(m.textContent));
    parent?.normalize();
  }
}
function highlightNode(nodeEl, q) {
  if (!nodeEl || !q) return;
  for (const node of [...nodeEl.childNodes]) {
    if (node.nodeType === 3) {
      const value = node.textContent;
      const idx = value.toLowerCase().indexOf(q);
      if (idx === -1) continue;
      const frag = document.createDocumentFragment();
      if (idx > 0) frag.append(value.slice(0, idx));
      const mark = document.createElement('mark');
      mark.className = 'hl';
      mark.textContent = value.slice(idx, idx + q.length);
      frag.append(mark);
      if (idx + q.length < value.length) frag.append(value.slice(idx + q.length));
      node.replaceWith(frag);
    } else if (node.nodeType === 1 && node.id === 'open-during-name') {
      highlightNode(node, q);
    }
  }
}
function labelTarget(item) {
  return item.querySelector('.nm') || item.querySelector('label') || item.querySelector(':scope > span:first-child:not(.value)') || null;
}
function primaryLabelText(item) {
  const target = labelTarget(item);
  if (!target) return '';
  if (target.matches('.nm')) return target.firstChild?.textContent.trim() || '';
  const clone = target.cloneNode(true);
  clone.querySelectorAll('.info, .hint, .def').forEach((n) => n.remove());
  return clone.textContent.trim();
}
function dynamicValueText(item) {
  if (item.id === 'meetings-row') return $('meetings-status').textContent;
  if (item.id === 'account-row') return $('account').textContent;
  if (item.id === 'update-row') return $('update-status').textContent;
  if (item.id === 'version-row') return $('version').textContent;
  return '';
}
// Search shows matching rows inside collapsed drawers (CSS), so those drawers must take focus and clicks too.
// The wrapper's own open class is never touched, so clearing search restores each drawer's open and inert state.
function syncDrawers(searching) {
  for (const wrap of document.querySelectorAll('.adv-wrap')) {
    const drawer = wrap.querySelector('.adv-drawer');
    if (!drawer) continue;
    const shown = searching && !wrap.hidden && wrap.querySelector('.row:not([hidden]):not([data-search-miss])');
    drawer.inert = shown ? false : !wrap.classList.contains('open');
  }
}
// Screen readers: the result count, in one live region that is in the page from the start and empty until a count is due.
// - One path: nothing else points at it (no aria-describedby on the field), or Orca reads it twice.
// - Assertive, not polite: VoiceOver on macOS drops polite changes made while focus is in a text field (it only echoes the typing).
// - Short spoken text ("12 results", "1 result", "No results"); the visible empty state keeps its own wording.
// - Speech follows INPUT only. Every input event (a letter, a space, a case change) empties the region and restarts one timer;
//   SEARCH_ANNOUNCE_MS after the last input the region is filled once, with the count at that moment.
// - A refresh (same query, data may differ) never moves the deadline and never fills a settled region: while a count is pending it
//   only updates the count that will be spoken; after the fill it does nothing.
// An empty query empties the region at once and drops a pending count. The look is untouched.
const SEARCH_ANNOUNCE_MS = 900; // no input for 0.9 s: VoiceOver's typing echo has finished, so the count is not cut off
let announceTimer = null, latestTotal = null;
const spokenCount = (total) => (total === 0 ? 'No results' : `${total} ${total === 1 ? 'result' : 'results'}`);
function announceSearch(total, typed = false) {
  latestTotal = total;
  if (total === null) {
    clearTimeout(announceTimer);
    announceTimer = null;
    searchStatus.replaceChildren();
    return;
  }
  if (!typed) return;
  clearTimeout(announceTimer);
  searchStatus.replaceChildren();
  announceTimer = setTimeout(() => { announceTimer = null; searchStatus.replaceChildren(document.createTextNode(spokenCount(latestTotal))); }, SEARCH_ANNOUNCE_MS);
}
function runSearch(typed = false) {
  const raw = searchInput.value.trim();
  const q = raw.toLowerCase();
  searchClear.hidden = !searchInput.value;
  unwrapMarks();
  if (!q) {
    document.body.classList.remove('searching');
    searchHeading.hidden = true;
    searchEmpty.hidden = true;
    for (const item of document.querySelectorAll('[data-search-miss]')) item.removeAttribute('data-search-miss');
    for (const t of TABS) {
      searchChapters.get(t).hidden = true;
      searchChapters.get(t).classList.remove('first');
      $(`tabbtn-${t}`).classList.remove('dim');
      $(`tab-${t}`).hidden = t !== currentTab;
    }
    if (loaded) {
      placeThumb(false);
      for (const g of $(`tab-${currentTab}`).querySelectorAll(SEGS)) slideSeg(g, false);
    }
    announceSearch(null);
    syncDrawers(false);
    return;
  }
  document.body.classList.add('searching');
  pendingSeeIt = null;
  clearSeeIt();
  searchHeading.hidden = false;
  let total = 0;
  let first = true;
  for (const t of TABS) {
    const panel = $(`tab-${t}`);
    const title = $(`tabbtn-${t}`).textContent.trim();
    const items = [...panel.querySelectorAll('.row, .asst')];
    let matches = 0;
    for (const item of items) {
      if (item.hidden || item.closest('.card[hidden], .adv-wrap[hidden]')) {
        item.removeAttribute('data-search-miss');
        continue;
      }
      const hay = `${primaryLabelText(item)} ${item.dataset.search || ''} ${title} ${dynamicValueText(item)}`.toLowerCase();
      const hit = hay.includes(q);
      if (hit) {
        item.removeAttribute('data-search-miss');
        highlightNode(labelTarget(item), q);
        matches++;
      } else {
        item.setAttribute('data-search-miss', '');
      }
    }
    const ch = searchChapters.get(t);
    ch.hidden = matches === 0;
    ch.classList.toggle('first', matches > 0 && first);
    if (matches > 0) first = false;
    panel.hidden = matches === 0;
    $(`tabbtn-${t}`).classList.toggle('dim', matches === 0);
    if (matches > 0) {
      for (const g of panel.querySelectorAll(SEGS)) slideSeg(g, false);
    }
    total += matches;
  }
  searchHeading.textContent = total ? `Results for “${raw}”` : 'Search';
  searchEmpty.hidden = total > 0;
  if (!total) searchEmptyTitle.textContent = `No settings match “${raw}”`;
  announceSearch(total, typed === true);
  syncDrawers(true);
  if (mainPane) mainPane.scrollTop = 0;
}
function clearSearch({ restoreTab = true } = {}) {
  const hadValue = Boolean(searchInput.value) || document.body.classList.contains('searching');
  if (!hadValue) return;
  searchInput.value = '';
  if (restoreTab) {
    runSearch();
    return;
  }
  searchClear.hidden = true;
  unwrapMarks();
  document.body.classList.remove('searching');
  searchHeading.hidden = true;
  searchEmpty.hidden = true;
  for (const item of document.querySelectorAll('[data-search-miss]')) item.removeAttribute('data-search-miss');
  for (const t of TABS) {
    searchChapters.get(t).hidden = true;
    searchChapters.get(t).classList.remove('first');
    $(`tabbtn-${t}`).classList.remove('dim');
  }
  announceSearch(null);
  syncDrawers(false);
}
searchInput.addEventListener('input', () => runSearch(true));
searchClear.addEventListener('click', () => { clearSearch(); searchInput.focus(); });
$('search-empty-clear').addEventListener('click', () => { clearSearch(); searchInput.focus(); });
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
    if (capturing || $('meetings-sheet').open || !searchInput.offsetWidth) return;
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
    return;
  }
  if (e.key === 'Escape' && searchInput.value !== '' && !capturing && !$('meetings-sheet').open && !document.querySelector('.actions .more[aria-expanded="true"]')) {
    e.preventDefault();
    const hadFocusInEmpty = searchEmpty.contains(document.activeElement);
    clearSearch();
    if (hadFocusInEmpty || !document.activeElement || document.activeElement === document.body || !document.activeElement.offsetWidth) {
      searchInput.focus();
    }
  }
});
function showTab(name) {
  name = TAB_ALIASES[name] || name;
  if (!TABS.includes(name)) return;
  cancelPendingFocus();
  if (searchInput.value || document.body.classList.contains('searching')) clearSearch({ restoreTab: false });
  if (name !== currentTab && activePane) window.callmd.send('settings', { type: 'tab', tab: name });
  if (name !== currentTab) {
    pendingSeeIt = null;
    clearSeeIt();
    if (mainPane) mainPane.scrollTop = 0;
    if (loaded) {
      const panel = $(`tab-${name}`);
      panel.classList.remove('enter');
      void panel.offsetWidth; // restart the fade
      panel.classList.add('enter');
    }
  }
  currentTab = name;
  for (const t of TABS) {
    $(`tab-${t}`).hidden = t !== name;
    $(`tabbtn-${t}`).setAttribute('aria-selected', String(t === name));
    $(`tabbtn-${t}`).tabIndex = t === name ? 0 : -1;
  }
  if (loaded) placeThumb();
  else requestAnimationFrame(() => placeThumb(false));
  // AI & summaries and Calendar & reminders look again for connected apps when shown.
  if (['ai', 'calendar'].includes(name) && loaded) {
    document.dispatchEvent(new CustomEvent('settings-shown', { detail: { tab: name } }));
  }
}
const tabRow = document.querySelector('.tabs');
const tabButtons = TABS.map(t => $(`tabbtn-${t}`));
for (const b of tabButtons) {
  b.setAttribute('aria-label', b.textContent.trim());
  b.tabIndex = b.id === 'tabbtn-general' ? 0 : -1;
}
const thumb = tabRow.querySelector('.tab-thumb');
/** The highlight eases only after its initial placement. */
function placeThumb(animate = true) {
  const b = $(`tabbtn-${currentTab}`);
  if (!b) return;
  const top = b.getBoundingClientRect().top - tabRow.getBoundingClientRect().top + tabRow.scrollTop;
  if (!animate) thumb.style.transition = 'none';
  thumb.style.height = `${b.offsetHeight}px`;
  thumb.style.transform = `translateY(${top}px)`;
  tabRow.classList.add('ready');
  if (!animate) { void thumb.offsetWidth; thumb.style.transition = ''; }
}
new ResizeObserver(() => placeThumb(false)).observe(tabRow);
window.addEventListener('resize', () => placeThumb(false));
document.fonts.ready.then(() => {
  requestAnimationFrame(() => placeThumb(false));
  requestAnimationFrame(() => thumb.classList.add('ease'));
});
window.showTab = showTab; // for the app check
for (const t of TABS) $(`tabbtn-${t}`).addEventListener('click', () => showTab(t));
// Up/down (and left/right) arrows, Home and End move between sections in the sidebar.
tabRow.addEventListener('keydown', (e) => {
  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const at = TABS.findIndex((t) => $(`tabbtn-${t}`).getAttribute('aria-selected') === 'true');
  const next = e.key === 'Home' ? TABS[0]
    : e.key === 'End' ? TABS.at(-1)
    : TABS[(at + (e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
  showTab(next);
  $(`tabbtn-${next}`).focus();
  e.preventDefault();
});

// Get started's ring on a Settings row (main.js educationPoint): one at a time, gone on unpoint or when Settings hides.
function clearGuideRing() {
  document.querySelectorAll('.edu-point').forEach((r) => r.classList.remove('edu-point'));
  if (pendingGuide) { pendingFocus = null; pendingGuide = false; }
  pendingSeeIt = null;
  clearSeeIt();
}
window.callmd.on('settings', (msg) => {
  if (!msg) return;
  if (msg.type === 'unpoint') { clearGuideRing(); return; }
  if (msg.type === 'update') return showUpdate(msg.updates);
  if (msg.type === 'hide') {
    clearGuideRing();
    flushPrompts();
    endCapture();
    closeOptions();
    clearSearch({ restoreTab: false });
    for (const w of document.querySelectorAll('.adv-wrap')) setAdvanced(w, false);
    $('meetings-sheet').close();
    document.activeElement?.blur();
    activePane = loaded = false;
    visit++;
    pendingFocus = null;
    pendingSeeIt = null;
    clearSeeIt();
    pendingValues(true);
    document.body.dataset.hidden = 'true';
    if (mainPane) mainPane.scrollTop = 0;
    window.scrollTo(0, 0);
    return;
  }
  if (msg.type === 'show') {
    activePane = true;
    clearSearch({ restoreTab: false });
    for (const w of document.querySelectorAll('.adv-wrap')) setAdvanced(w, false);
    if (msg.rows) {
      $('login-row').hidden = !msg.rows.login;
      $('update-row').hidden = !msg.rows.updates;
      $('update-quit-row').hidden = !msg.rows.updates;
      $('muted-row').hidden = !msg.rows.muted || platform === 'linux';
      $('credits-row').hidden = !msg.rows.credits;
      $('ask-default').hidden = !msg.rows.credits;
      $('ai-advanced').hidden = !msg.rows.credits;
      $('ask-signed-out').hidden = msg.rows.credits;
      summaryFollows(msg.rows.summary);
      $('summary-info').hidden = !msg.rows.summaryChoice;
      summaryPlaceholder.hidden = !msg.rows.summaryWidth;
      summaryPlaceholder.style.width = (msg.rows.summaryWidth || 0) + 'px';
      $('meetings-actions').hidden = !msg.rows.configured;
      $('meetings-info').hidden = !msg.rows.configured;
      $('summary-prompt').style.height = msg.rows.promptHeight + 'px';
    }
    delete document.body.dataset.hidden;
    pendingSeeIt = null;
    clearSeeIt();
    message('');
    currentTab = 'general';
    showTab('general');
    refresh();
    return;
  }
  if (!activePane) return;
  if (msg.type === 'changed') refresh();
  if (msg.type === 'see-it') {
    const tab = typeof msg.tab === 'string' ? msg.tab : null;
    if (tab) showTab(tab);
    pendingSeeIt = { tab, pulse: typeof msg.pulse === 'string' ? msg.pulse : null, note: typeof msg.note === 'string' ? msg.note : null };
    if (loaded) {
      const job = pendingSeeIt;
      pendingSeeIt = null;
      applySeeIt(job);
    }
    return;
  }
  if (msg.type !== 'focus') return;
  cancelPendingFocus();
  pendingGuide = false;
  if (typeof msg.tab === 'string') showTab(msg.tab);
  if (msg.field && FIELD_TABS[msg.field]) showTab(FIELD_TABS[msg.field]);
  if (msg.field === 'detect-calls') {
    pendingFocus = () => $('call-action').focus();
  } else if (msg.field === 'meetings-setup') {
    pendingFocus = () => window.openMeetingSetup();
  } else if (ROWS.has(msg.field)) {
    pendingGuide = msg.point === true;
    pendingFocus = () => {
      pendingGuide = false;
      focusRow(msg.field);
      // Get started's pointer (lib/education.js): the row keeps a ring until the step moves on or a recording starts.
      if (msg.point) { clearSeeIt(); document.querySelectorAll('.edu-point').forEach((r) => r.classList.remove('edu-point')); $(msg.field)?.closest('.row')?.classList.add('edu-point'); }
    };
  }
  if (loaded) {
    pendingFocus?.();
    pendingFocus = null;
  }
});

// The rows a tip points at (main.js useTip): its tab shows, the row comes into view and its control takes the focus.
const ROWS = new Set(['key-record', 'open-calls', 'answer-here', 'meetings-sync', 'summary-prompt', 'summary-language', 'minimise-bar']);
function focusRow(id) {
  const control = $(id);
  const tab = control && control.closest('[role="tabpanel"]');
  if (!tab) return;
  clearSearch({ restoreTab: false });
  showTab(tab.id.replace(/^tab-/, ''));
  const adv = control.closest('.adv-wrap');
  if (adv) setAdvanced(adv, true);
  const target = control.classList.contains('seg') ? control.querySelector('[aria-pressed="true"]') || control.querySelector('button') : control;
  target.scrollIntoView({ block: 'center' });
  target.focus({ preventScroll: true });
}

const IDLE_NOTE = 'Changes save as you make them.';
let noteTimer = null;
/** The footer: "Saved" for a moment, a note that stays a little longer, or an error that stays. */
function message(textValue, kind = false) {
  const mode = kind === true ? 'error' : kind || (textValue ? 'ok' : '');
  clearTimeout(noteTimer);
  $('msg').textContent = textValue || IDLE_NOTE;
  $('msg').className = mode;
  if (textValue && mode !== 'error') noteTimer = setTimeout(() => message(''), mode === 'note' ? 8000 : 2200);
}

/** Saves one change right away and says so. */
async function save(patch) {
  let result;
  try {
    result = await window.callmd.invoke('settings', { type: 'save', patch });
  } catch (error) {
    result = { ok: false, message: String((error && error.message) || error) };
  }
  if (!result || !result.ok) {
    message((result && result.message) || Wd.saveError(platform), true);
    return result;
  }
  if (result.settings) apply(result);
  if (result.warning) message(result.warning, true);
  else if (result.note) message(result.note, 'note');
  else message('Saved');
  return result;
}

function saveKeys() {
  showKeys();
  return save({ hotkeys: { ...keys } });
}

$('auth').addEventListener('click', async () => {
  const result = await window.callmd.invoke('settings', { type: signedIn ? 'signout' : 'signin' });
  message(result.message || '', !result.ok);
  if (result.settings) apply(result);
});

if (activePane) refresh();
else document.body.dataset.hidden = 'true';

// Segmented controls slide (settings.html .seg-thumb): every .seg and .engines group gets one thumb that moves to its
// picked segment, wherever the group is drawn or redrawn (settings-ask.js replaces the engine chips on each change, so
// the group keeps the thumb's last place and it slides on from there). Hidden groups are placed when they show.
const SEGS = '.seg, .engines';
function slideSeg(group, animate = true) {
  let thumb = group.querySelector(':scope > .seg-thumb');
  const fresh = !thumb;
  if (fresh) {
    thumb = document.createElement('i');
    thumb.className = 'seg-thumb';
    thumb.setAttribute('aria-hidden', 'true');
    group.prepend(thumb);
  }
  const on = group.querySelector(':scope > button:is([aria-pressed="true"], [aria-checked="true"])');
  thumb.hidden = !on;
  group.classList.toggle('sliding', Boolean(on));
  if (!on || !on.offsetWidth) return;
  const at = `${on.offsetLeft},${on.offsetWidth}`;
  const was = group.dataset.thumbAt;
  const set = (pos) => { const [x, w] = pos.split(','); thumb.style.width = `${w}px`; thumb.style.transform = `translateX(${x}px)`; };
  if (!was || !animate) {
    thumb.style.transition = 'none';
    set(at);
    void thumb.offsetWidth;
    thumb.style.transition = '';
  } else {
    if (fresh) { thumb.style.transition = 'none'; set(was); void thumb.offsetWidth; thumb.style.transition = ''; }
    set(at);
  }
  group.dataset.thumbAt = at;
}
const segsDue = new Set();
function slideLater(group, animate) {
  if (!group || segsDue.has(group)) return;
  segsDue.add(group);
  requestAnimationFrame(() => { segsDue.delete(group); slideSeg(group, animate); });
}
// A group that hides forgets its thumb's place, so it shows without a slide; a group that only changes width (a bold pick,
// a spinner) keeps sliding.
const segSizes = new ResizeObserver((entries) => {
  for (const e of entries) {
    if (!e.contentRect.width) delete e.target.dataset.thumbAt;
    else slideLater(e.target, true);
  }
});
function watchSegs(root = document) {
  for (const g of root.querySelectorAll(SEGS)) {
    if (g.dataset.thumbWatched) continue;
    g.dataset.thumbWatched = '1';
    segSizes.observe(g);
    slideLater(g, false);
  }
}
// In the observer's own turn, before the next paint: a redrawn group never shows a frame without its thumb.
new MutationObserver((list) => {
  const groups = new Set();
  for (const m of list) {
    const t = m.target instanceof Element ? m.target : null;
    if (!t) continue;
    if (m.type === 'childList' && t.matches(SEGS)) groups.add(t);
    else if (m.type === 'attributes' && t.closest(SEGS)) groups.add(t.closest(SEGS));
    if (m.addedNodes.length) watchSegs(t);
  }
  for (const g of groups) slideSeg(g, true);
}).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-pressed', 'aria-checked'] });
watchSegs();
// A change is acknowledged where it happens: the thumb moves at once to the segment clicked (not after main replies),
// then settles with a short press and a faint glow; a switch glows the same way. Reduce Motion keeps the glow only.
function ack(node) {
  if (!node) return;
  node.classList.remove('ack');
  void node.offsetWidth;
  node.classList.add('ack');
  clearTimeout(node.ackTimer);
  node.ackTimer = setTimeout(() => node.classList.remove('ack'), 600);
}
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('.seg > button, .engines > button');
  if (!b || b.disabled || b.classList.contains('off') || b.matches('[aria-pressed="true"], [aria-checked="true"]')) return;
  const group = b.parentElement;
  const thumb = group.querySelector(':scope > .seg-thumb');
  if (!thumb || !b.offsetWidth) return;
  thumb.hidden = false;
  thumb.style.width = `${b.offsetWidth}px`;
  thumb.style.transform = `translateX(${b.offsetLeft}px)`;
  group.dataset.thumbAt = `${b.offsetLeft},${b.offsetWidth}`;
  ack(thumb);
}, true);
document.addEventListener('change', (e) => { if (e.target.matches?.('input[type=checkbox]')) ack(e.target); }, true);
// A click's focus ring would sit on the clicked segment as if it were chosen; the keyboard keeps it.
document.addEventListener('pointerdown', (e) => e.target.closest?.(SEGS)?.classList.add('by-pointer'), true);
document.addEventListener('keydown', () => { for (const g of document.querySelectorAll('.by-pointer')) g.classList.remove('by-pointer'); }, true);
