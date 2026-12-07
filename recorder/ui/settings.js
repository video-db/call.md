'use strict';

const $ = (id) => document.getElementById(id);
let signedIn = false;
let platform = 'darwin';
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
let capturing = null; // 'record' or 'stop' while a new shortcut is being pressed
let coachDefault = '';
let promptMax = 2000;
let loaded = false;

function showPromptNote() {
  const value = $('coach-prompt').value.trim();
  const full = $('coach-prompt').value.length >= promptMax;
  const which = !value || value === coachDefault ? 'This is the default prompt.' : 'Your own prompt.';
  $('prompt-note').textContent = full ? `${which} It can be up to ${promptMax.toLocaleString('en-US')} characters. Anything longer is cut.` : which;
}

// The platform's words (wording.js, shared with main.js): "⌥⇧R" or "Ctrl+Alt+Shift+R", the menu bar or the system tray.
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

function showKeys() {
  for (const which of ['record', 'stop']) {
    const el = $(`key-${which}`);
    el.classList.toggle('capturing', capturing === which);
    el.textContent = capturing === which ? 'Press the keys…' : label(keys[which]) || 'None';
    // On macOS the hint spells out the symbols; on Windows the box already reads in words.
    $(`name-${which}`).textContent = capturing === which ? 'Press Esc to cancel' : Wd.shortcutHint(keys[which], platform);
  }
  const problem = notes.record || notes.stop;
  $('keys-note').textContent = problem || 'They work from any app.';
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
    const other = capturing === 'record' ? 'stop' : 'record';
    if (sameKeys(accel, keys[other])) {
      message(texts.sameAsOther, true);
      return;
    }
    keys[capturing] = accel;
    endCapture();
    saveKeys();
  },
  true
);

for (const which of ['record', 'stop']) {
  $(`key-${which}`).addEventListener('click', () => (capturing === which ? endCapture() : startCapture(which)));
}
$('use-suggested').addEventListener('click', () => {
  endCapture();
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
// Closing the window right after typing: the last words still save (without waiting for an answer).
window.addEventListener('beforeunload', () => {
  clearTimeout(promptTimer);
  const value = promptValue();
  if (loaded && value !== savedPrompt) {
    savedPrompt = value;
    window.callmd.send('settings', { type: 'save-now', patch: { coach_prompt: value } });
  }
});
$('language').addEventListener('change', () => save({ language: $('language').value }));
$('reminders').addEventListener('change', () => {
  const minutes = Number($('reminders').value);
  save({ reminders: { enabled: minutes > 0, lead_minutes: minutes > 0 ? minutes : 2 } });
});
$('coaching').addEventListener('change', () => save({ coaching: $('coaching').checked }));
$('call-action').addEventListener('change', () => save({ call_action: $('call-action').value }));
$('stop-on-end').addEventListener('change', () => save({ stop_on_call_end: $('stop-on-end').checked }));
$('sounds').addEventListener('change', () => save({ sounds: $('sounds').checked }));
for (const b of $('appearance').querySelectorAll('button')) b.addEventListener('click', () => save({ appearance: b.dataset.v }));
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
  $('dnd-note').textContent = on ? `Paused until ${new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : 'Do not disturb';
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

/** The apps whose calls are not asked about (the call card's "Don't ask for"); a click takes one off. */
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

const WINDOW_HINT = 'Choose a display or one window with the screen button.';

/**
 * Recording a window: a line on what the screen icon does, or why it can't work here. There is no switch: the icon decides,
 * one recording at a time. A release that records no window has no row for it.
 */
function showWindowLine(win) {
  const can = !win || win.available !== false;
  $('window-row').hidden = Boolean(win && win.reason === 'not_shipped');
  // Windows ('platform'): no window, but the main display unless Screen by default says Audio only.
  const instead = win && win.reason === 'platform' && platform === 'win32' ? 'Call.md records the main display, or audio only if you choose that under Screen.' : 'Call.md records audio only.';
  $('window-hint').textContent = can ? WINDOW_HINT : win.text ? `${win.text} ${instead}` : '';
}
$('limit').addEventListener('change', () => save({ max_recording_minutes: Number($('limit').value) }));
$('quiet-stop').addEventListener('change', () => save({ quiet_stop_minutes: Number($('quiet-stop').value) }));
$('screen-default').addEventListener('change', () => save({ screen_default: $('screen-default').value }));
$('quality').addEventListener('change', () => save({ video_quality: $('quality').value }));
$('credits').addEventListener('click', () => window.callmd.invoke('settings', { type: 'credits' }));

// Ask: which assistant Ask opens, in its app or on the web, Connect there, and a check that it sees VideoDB.
const askSet = async (patch) => apply(await window.callmd.invoke('settings', { type: 'ask-set', ...patch }));
for (const b of $('ask-default').querySelectorAll('button')) b.addEventListener('click', () => askSet({ default: b.dataset.v }));
for (const b of $('ask-surface').querySelectorAll('button')) b.addEventListener('click', () => askSet({ surface: b.dataset.v }));
$('ask-connect').addEventListener('click', () => window.callmd.invoke('settings', { type: 'ask-connect' }).then(apply));
$('ask-check').addEventListener('click', () => window.callmd.invoke('settings', { type: 'ask-check' }).then(apply));
// The assistants' marks beside their names on Ask in, as on the controls and in the menus (ui/marks.js).
for (const b of $('ask-default').querySelectorAll('button')) if (MARKS[b.dataset.v]) b.insertAdjacentHTML('afterbegin', MARKS[b.dataset.v]);
$('ask-others').addEventListener('click', () => window.callmd.invoke('settings', { type: 'ask-others' }));
function showAsk(ask) {
  if (!ask) return;
  const id = ask.default || 'claude';
  const route = (ask.routes || []).find((r) => r.id === id) || { name: 'Claude', state: 'none', app: false };
  for (const b of $('ask-default').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === id));
  const surface = route.app ? ask.surface : 'web';
  for (const b of $('ask-surface').querySelectorAll('button')) {
    b.setAttribute('aria-pressed', String(b.dataset.v === surface));
    if (b.dataset.v === 'app') b.disabled = !route.app;
  }
  $('ask-surface-hint').textContent = route.app ? '' : `The ${route.name} app isn't on this computer`;
  $('ask-name').textContent = route.name;
  // The words every surface uses: Connected once confirmed or used; before that, what is left to do.
  $('ask-state').textContent = route.state === 'setup' ? 'Connected' : route.state === 'opened' ? 'Finish connecting there, then click Check connection' : 'Not connected yet';
  $('ask-connect').textContent = `Connect ${route.name}`;
  $('ask-others-row').hidden = !ask.others; // a release only: VideoDB's page for every app
  $('ask-steps').textContent = `1. Click Connect: VideoDB's page opens in ${route.name}.\n2. Connect it there with the VideoDB account you use in Call.md.\n3. Click Check connection: ${route.name} says which VideoDB account it sees.`;
}
/** The About row's line on updates (the standalone app only): what the last check found. */
function updateLine(u) {
  if (!u) return '';
  if (u.state === 'checking') return 'Checking for updates…';
  if (u.state === 'downloading') return `Downloading ${u.version}…`;
  if (u.state === 'ready') return u.on_quit === false ? `${u.version} is ready. Check for updates to restart with it.` : `${u.version} is ready. It goes in when Call.md quits.`;
  if (u.state === 'unavailable') return platform === 'linux' ? 'Install Call.md from its package to get updates.' : 'Move Call.md to your Applications folder to get updates.';
  if (u.state === 'failed') return 'Could not check for updates. It tries again later.';
  if (u.state === 'current') {
    const min = u.checkedAt ? Math.round((Date.now() - u.checkedAt) / 60000) : null;
    if (min === null) return 'Up to date';
    return `Up to date · checked ${min < 1 ? 'just now' : min < 60 ? `${min} min ago` : `${Math.round(min / 60)} h ago`}`;
  }
  return 'Looks for updates by itself';
}

$('update-check').addEventListener('click', async () => {
  $('update-check').disabled = true;
  try {
    await window.callmd.invoke('settings', { type: 'update-check' }).catch(() => null);
  } finally {
    $('update-check').disabled = false;
    load();
  }
});
$('update-quit').addEventListener('change', () => save({ update_on_quit: $('update-quit').checked }));

$('diagnostics').addEventListener('click', async () => {
  const r = await window.callmd.invoke('settings', { type: 'diagnostics' }).catch(() => null);
  if (r && r.ok) message(`Saved diagnostics ${r.reportId}. ${platform === 'darwin' ? 'Finder' : 'File Explorer'} shows the file.`, 'note');
  else if (r && r.message) message(r.message, 'error');
});
$('open-folder').addEventListener('click', () => window.callmd.invoke('settings', { type: 'open-folder' }));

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
/** Once, at open: every tab's height is measured and the window fits the tallest, so none scrolls needlessly. */
let fitted = false;
function fitTallest() {
  if (fitted) return;
  fitted = true;
  requestAnimationFrame(() => {
    const panels = [...document.querySelectorAll('[role="tabpanel"]')];
    const shown = panels.map((p) => p.hidden);
    let tallest = 0;
    for (const p of panels) {
      panels.forEach((x) => (x.hidden = x !== p));
      // The page's own height: the document's scroll height never drops below the window's, so the window could only grow.
      tallest = Math.max(tallest, Math.ceil(document.body.getBoundingClientRect().height));
    }
    panels.forEach((x, i) => (x.hidden = shown[i]));
    window.callmd.invoke('settings', { type: 'fit', height: tallest }).catch(() => {});
  });
}

function apply(data, { initial = false } = {}) {
  if (!data || !data.settings) return;
  if (initial) fitTallest();
  showAsk(data.ask);
  const s = data.settings;
  platform = data.platform || platform;
  document.documentElement.classList.toggle('win', platform === 'win32'); // Windows-only styling (settings.html, html.win)
  defaults = data.defaults || defaults;
  suggested = data.suggested || suggested;
  active = data.active || active;
  notes = data.keys_notes || { record: null, stop: null };
  texts = { ...texts, ...(data.capture_texts || {}) };
  if (!capturing) keys = { record: (s.hotkeys && s.hotkeys.record) || '', stop: (s.hotkeys && s.hotkeys.stop) || '' };
  showKeys();
  if (initial) {
    $('language').replaceChildren(
      ...data.languages.map((l) => {
        const o = document.createElement('option');
        o.value = l.code;
        o.textContent = l.label;
        return o;
      })
    );
  }
  $('language').value = s.language || 'auto';
  $('reminders').value = String(s.reminders.enabled === false ? 0 : s.reminders.lead_minutes || 2);
  $('coaching').checked = s.coaching !== false;
  $('call-action').value = s.detect_calls === false ? 'off' : s.call_action === 'record' ? 'record' : 'ask';
  $('stop-on-end').checked = s.stop_on_call_end === true;
  // Linux has no call detection: its rows go.
  $('call-row').hidden = platform === 'linux';
  $('stop-row').hidden = platform === 'linux';
  $('sounds').checked = s.sounds === true;
  showDnd(s.dnd_until);
  const theme = ['light', 'dark'].includes(s.appearance) ? s.appearance : 'system';
  for (const b of $('appearance').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === theme));
  const opts = data.options || {};
  $('show').value = opts.show === 'recording' ? 'recording' : 'always';
  $('login-row').hidden = !opts.loginAvailable;
  $('login').checked = Boolean(opts.openAtLogin);
  $('names').checked = s.speaker_names !== false;
  showMuted(data.mutedApps);
  $('review').checked = s.review !== false;
  $('captions').checked = s.captions !== false;
  $('share').checked = s.controls_in_screen_share === true;
  showWindowLine(data.window);
  $('notice').checked = s.recording_notice !== false;
  $('invite-note').value = s.invite_note === 'never' ? 'never' : 'ask';
  $('limit').value = String(s.max_recording_minutes || 90);
  $('quiet-stop').value = String(Number.isFinite(s.quiet_stop_minutes) ? s.quiet_stop_minutes : 2);
  $('screen-default').value = s.screen_default === 'off' ? 'off' : 'display';
  $('quality').value = s.video_quality === '1080p' ? '1080p' : '720p';
  // Both are about the screen: gone where Call.md records no screen (data.window says why in its own row).
  // Windows ('platform') chooses no window but records a display, so it keeps both.
  const screenOn = Boolean(data.window && (data.window.available || (data.window.reason === 'platform' && platform === 'win32')));
  $('screen-row').hidden = !screenOn;
  $('quality-row').hidden = !screenOn;
  const line = updateLine(data.updates);
  if (data.version) $('version').textContent = line ? `Version ${data.version} · ${line}` : `Version ${data.version}`;
  $('update-check').hidden = !data.updates;
  $('update-quit-row').hidden = !data.updates;
  $('update-quit').checked = s.update_on_quit !== false;
  if (data.meetings_dir) $('meetings-dir').textContent = data.meetings_dir;
  coachDefault = data.coach_prompt_default || coachDefault;
  promptMax = Number(data.coach_prompt_max) || promptMax;
  $('coach-prompt').maxLength = promptMax;
  const box = $('coach-prompt');
  const typing = document.activeElement === box || box.value.trim() !== savedPrompt;
  if (initial || !typing) {
    box.value = s.coach_prompt || coachDefault;
    savedPrompt = box.value.trim();
  }
  showPromptNote();
  showAccount(data.account || {});
  loaded = true;
}

async function load() {
  apply(await window.callmd.invoke('settings', { type: 'load' }), { initial: !loaded });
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
      apply(await window.callmd.invoke('settings', { type: 'load' }));
    } while (refreshAgain);
  } catch {
    // the window is closing
  } finally {
    refreshing = false;
  }
}

/** One of the tabs (General, Coach, Recording, Account, About); the others hide. */
const TABS = ['general', 'coach', 'ask', 'recording', 'account', 'about'];
let currentTab = 'general';
function showTab(name) {
  if (!TABS.includes(name)) return;
  if (name !== currentTab) {
    const panel = $(`tab-${name}`);
    panel.classList.remove('enter');
    void panel.offsetWidth; // restart the fade
    panel.classList.add('enter');
  }
  currentTab = name;
  for (const t of TABS) {
    $(`tab-${t}`).hidden = t !== name;
    $(`tabbtn-${t}`).setAttribute('aria-selected', String(t === name));
    $(`tabbtn-${t}`).tabIndex = t === name ? 0 : -1;
  }
  if (chip) placeChip();
}
/** Puts the sliding chip under the selected tab; it eases only once it has been placed, so the window opens with it in place. */
const chip = document.querySelector('.tabs .chip');
function placeChip() {
  const b = $(`tabbtn-${currentTab}`);
  chip.style.width = `${b.offsetWidth}px`;
  chip.style.transform = `translateX(${b.offsetLeft}px)`;
}
placeChip();
document.fonts.ready.then(() => {
  placeChip();
  requestAnimationFrame(() => chip.classList.add('ease'));
});
window.showTab = showTab; // for the app check
for (const t of TABS) $(`tabbtn-${t}`).addEventListener('click', () => showTab(t));
// Left and right arrows move between the tabs, as macOS tab bars do.
document.querySelector('.tabs').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const at = TABS.findIndex((t) => $(`tabbtn-${t}`).getAttribute('aria-selected') === 'true');
  const next = TABS[(at + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
  showTab(next);
  $(`tabbtn-${next}`).focus();
  e.preventDefault();
});

window.callmd.on('settings', (msg) => {
  if (!msg) return;
  if (msg.type === 'changed') refresh();
  if (msg.type === 'focus' && typeof msg.tab === 'string') showTab(msg.tab);
  if (msg.type === 'focus' && msg.field === 'detect-calls') {
    showTab('general');
    $('call-action').focus();
  }
  // There is no API key field; a request for it opens the Account tab.
  if (msg.type === 'focus' && msg.field === 'apikey') showTab('account');
});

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
  return save({ hotkeys: { record: keys.record, stop: keys.stop } });
}

$('auth').addEventListener('click', async () => {
  const result = await window.callmd.invoke('settings', { type: signedIn ? 'signout' : 'signin' });
  message(result.message || '', !result.ok);
  if (result.settings) apply(result);
});

load().catch((e) => message(String(e), true));
