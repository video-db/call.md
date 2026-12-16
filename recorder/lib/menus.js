'use strict';

/**
 * The menu bar menu and the right-click menu on the floating controls, as
 * data: what each item says, when it shows, whether it can be clicked, its
 * icon (an SF Symbol name; macOS draws it, other systems show no icon) and
 * its submenu. main.js turns each `action` into a click (with the item, so an
 * item can carry what it is about, as a recent call carries its id) and each
 * `icon` into an image, so every state can be tested without Electron.
 * Labels are in Title Case, as macOS menus are written.
 *
 * state: {
 *   status: 'idle' | 'signin' | 'starting' | 'recording' | 'paused' | 'stopping',
 *   title,            // the meeting being recorded
 *   muted: { me, them },  // during a recording: muted; before one: what the next recording leaves out
 *   signedIn, email, outOfCredits,
 *   signingIn,        // a browser sign-in is waiting (from the button, the menu or a recording start)
 *   widgetVisible, captions, hasFinishedMeeting,
 *   recentCalls: [{ id, title, started_at, ended_at }],  // the newest finished calls, newest first
 *   now,                                // for "Today" in Recent Calls (tests pass it)
 *   keys: { record, stop },  // the active shortcuts, as Electron accelerators
 *   sending: { state, percent, endsAt, count }, // a recording file on its way to VideoDB (lib/delivery.js), or null
 *   mcp: { url, docs }                  // the VideoDB MCP server's address, and the page with the steps for each app (or null)
 *   ai: { use, state, other, otherState } // the chosen assistant and the other one, or { use: null, states: { claude, chatgpt } } before a choice
 *   updates,                            // this app updates itself (the standalone app): Help ▸ Check for Updates…
 * }
 */

const SEP = { type: 'separator' };

const ICONS = {
  record: 'record.circle',
  pause: 'pause.circle',
  resume: 'play.circle',
  stop: 'stop.circle',
  cancel: 'xmark.circle',
  reopen: 'arrow.up.right.square',
  ask: 'bubble.left.and.bubble.right',
  recent: 'clock',
  aiApps: 'sparkles',
  // Not SF Symbols: the assistants' own marks (ui/marks), drawn in their colours.
  claude: 'logo:claude',
  chatgpt: 'logo:chatgpt',
  connect: 'link',
  copy: 'doc.on.doc',
  share: 'square.and.arrow.up',
  steps: 'list.number',
  folder: 'folder',
  list: 'list.bullet.rectangle',
  settings: 'gearshape',
  help: 'questionmark.circle',
  about: 'info.circle',
  setup: 'checklist',
  updates: 'arrow.down.circle',
  diagnostics: 'stethoscope',
  restart: 'arrow.clockwise',
  credits: 'creditcard',
  account: 'person.crop.circle',
  signIn: 'person.crop.circle',
  signOut: 'rectangle.portrait.and.arrow.right',
  quit: 'power',
  // The checkmark lines have an icon too, so their words start where every other line's do.
  microphone: 'mic',
  speaker: 'speaker.wave.2',
  controls: 'macwindow',
  transcript: 'text.bubble',
};

// Help in the Mac app menu: VideoDB's documentation, and where to report a problem with Call.md. Opened in the browser.
const HELP_LINKS = { docs: 'https://docs.videodb.io', issues: 'https://github.com/video-db/call.md/issues' };

const SETTINGS_KEY = 'CommandOrControl+,';
const QUIT_KEY = 'CommandOrControl+Q';
const TITLE_MAX = 40;
const RECENT_TITLE_MAX = 32;

const recordingNow = (s) => s.status === 'recording' || s.status === 'paused';

/** A title short enough for a menu line or a button, cut at a word where it can be. */
function shortTitle(title, max = TITLE_MAX) {
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '')}…`;
}

/** What Call.md is doing, in a few words: the first line of the menu bar menu and the icon's tooltip. */
function header(s) {
  if (recordingNow(s)) return `${s.status === 'paused' ? 'Paused' : 'Recording'} · ${shortTitle(s.title || 'Meeting')}`;
  if (s.status === 'stopping') return 'Saving the recording';
  if (s.status === 'signin') return 'Waiting for sign-in';
  if (s.status === 'starting') return 'Starting';
  if (s.signingIn) return 'Waiting for sign-in';
  return s.signedIn ? 'Ready to record' : 'Not signed in';
}

/**
 * A recording file on its way to VideoDB from this computer, as one line
 * under the first: quitting or restarting now puts it off until the next
 * start. Null when nothing is on its way.
 */
function sendingLine(s) {
  const v = s.sending;
  if (!v || !v.state) return null;
  // Processing, as Record.md says it: never sending or where the recording is.
  const which = Number(v.count) > 1 ? `${v.count} recordings` : 'the last recording';
  if (v.state === 'retrying') return `Waiting for a connection to process ${which}`;
  const percent = Number.isFinite(Number(v.percent)) && v.percent !== null ? Math.round(Number(v.percent)) : null;
  const line = v.state === 'sending' && percent !== null && percent > 0 && percent < 100 ? `Processing ${which}: ${percent}%` : `Processing ${which}`;
  const left = timeLeft(v.endsAt, Number.isFinite(s.now) ? s.now : Date.now());
  return left ? `${line} · ${left}` : line;
}

/** The recorder's estimate of the time left on a file being sent, in words, or null: about 3 min left. */
function timeLeft(endsAt, now = Date.now()) {
  if (!Number.isFinite(endsAt) || endsAt === null) return null;
  const ms = endsAt - now;
  if (ms <= 0) return null;
  return ms < 60_000 ? 'less than a minute left' : `about ${Math.round(ms / 60_000)} min left`;
}

const AI_NAMES = { claude: 'Claude', chatgpt: 'ChatGPT' };

/**
 * Claude and ChatGPT first, under the status line. Until one is chosen, offer Ask or Connect for each. Once one is: "Ask Claude About the Last Call" (This Call while one runs, Your Calls an hour
 * after the last one ended): a new chat there, or the connect card until it is set up. Call.md has no plugin of its own;
 * VideoDB's connector is how they reach the recordings.
 */
function useItems(s) {
  const ai = s.ai || {};
  // Signed out there is no VideoDB account to connect: nothing here, as the ⋮ list on the controls.
  if (!s.signedIn) return [];
  if (!ai.use) {
    return ['claude', 'chatgpt'].map((id) => assistantItem(id, ai.states?.[id]));
  }
  // About the call running, or one that ended within the hour; after that Ask finds your calls (main.js askTopic).
  const which = recordingNow(s) || s.status === 'stopping' ? 'This Call' : s.askTopic === 'calls' ? 'Your Calls' : 'the Last Call';
  return [{ label: `Ask ${AI_NAMES[ai.use]} About ${which}`, icon: ICONS[ai.use], action: `ask-${ai.use}` }];
}

/**
 * Other apps (Cursor, Claude Code, any app that takes an MCP server): a click copies VideoDB's MCP address, and a
 * release adds VideoDB's page with the steps app by app. In the menu bar menu only.
 */
function mcpItems(s) {
  const mcp = s.mcp || {};
  const items = [{ label: 'Other Apps · Copy the MCP Address', icon: ICONS.copy, action: 'mcp-copy' }];
  if (mcp.docs) items.push({ label: 'Other Apps’ Setup…', icon: ICONS.steps, action: 'mcp-steps' });
  return items;
}

/**
 * "Assistants ▸": once one is chosen, each assistant (Ask once set up, else Connect…, which opens the connect card),
 * then other apps; before, other apps only. Call.md cannot see inside either account, so the menu never says Connected.
 */
function aiAppsItem(s) {
  const ai = s.ai || {};
  if (!ai.use) return { label: 'Assistants', icon: ICONS.aiApps, submenu: mcpItems(s) };
  const other = ai.other || (ai.use === 'claude' ? 'chatgpt' : 'claude');
  return { label: 'Assistants', icon: ICONS.aiApps, submenu: [assistantItem(ai.use, ai.state), assistantItem(other, ai.otherState), SEP, ...mcpItems(s)] };
}

function assistantItem(id, state) {
  return state === 'setup' || state === 'connected'
    ? { label: `Ask ${AI_NAMES[id]}`, icon: ICONS[id], action: `ask-${id}` }
    : { label: `Connect ${AI_NAMES[id]}…`, icon: ICONS[id], action: `connect-${id}` };
}
/** Sign-in under way: open the page again (the tab was closed), or stop waiting. */
function signInItems() {
  return [
    { label: 'Open the Sign-In Page Again', icon: ICONS.reopen, action: 'signin-reopen' },
    { label: 'Cancel Sign-In', icon: ICONS.cancel, action: 'signin-cancel' },
  ];
}

/** Record, pause or resume, and stop; or the way out of signing in or starting. */
function recordingItems(s) {
  const keys = s.keys || {};
  if (s.status === 'signin') return signInItems();
  if (s.status === 'starting') return [{ label: 'Cancel Recording', icon: ICONS.cancel, accelerator: keys.stop, action: 'stop' }];
  if (!recordingNow(s)) {
    return [{ label: 'Start Recording', icon: ICONS.record, accelerator: keys.record, enabled: s.status === 'idle', action: 'start' }];
  }
  return [
    { label: s.status === 'paused' ? 'Resume' : 'Pause', icon: s.status === 'paused' ? ICONS.resume : ICONS.pause, accelerator: keys.record, action: 'toggle-pause' },
    { label: 'Stop Recording', icon: ICONS.stop, accelerator: keys.stop, action: 'stop' },
  ];
}

/**
 * The microphone switch, as the bar's: before a recording it chooses whether
 * the next one takes it, during one it mutes.
 * Checked means on. Greyed out while a recording starts or is saved.
 */
function audioItems(s) {
  const muted = s.muted || {};
  const enabled = s.status === 'idle' || recordingNow(s);
  return [
    { label: 'Microphone', type: 'checkbox', icon: ICONS.microphone, checked: !muted.me, enabled, action: 'microphone' },
    // No Computer Audio switch; only when it was turned off
    // another way (Claude can), a way to turn it back on.
    ...(muted.them ? [{ label: 'Turn Computer Audio On', icon: ICONS.speaker, enabled, action: 'computer-audio' }] : []),
  ];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** When a call was, as a menu says it: Today 11:02, Yesterday, Mon, or 12 Nov. */
function whenWord(at, now) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const day = new Date(d);
  day.setHours(0, 0, 0, 0);
  const daysAgo = Math.round((today - day) / DAY_MS);
  if (daysAgo <= 0) return `Today ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (daysAgo === 1) return 'Yesterday';
  if (daysAgo < 7) return WEEKDAYS[d.getDay()];
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** One recent call: its title, when, and how long. A click opens its review page. */
function recentCallItem(c, now) {
  const parts = [shortTitle(c.title || 'Meeting', RECENT_TITLE_MAX)];
  if (c.processing) return { label: `${parts[0]} · Processing`, action: 'review-meeting', id: c.id };
  const when = c.started_at ? whenWord(c.started_at, now) : null;
  if (when) parts.push(when);
  const ms = Date.parse(c.ended_at) - Date.parse(c.started_at);
  if (Number.isFinite(ms) && ms > 0) parts.push(`${Math.max(1, Math.round(ms / 60000))} min`);
  return { label: parts.join(' · '), action: 'review-meeting', id: c.id };
}

/** "Recent Calls ▸": the last few calls, each to its page, then sharing the last one's page, and All Calls… for every one. */
function recentCallsItem(s, { folder }) {
  const calls = Array.isArray(s.recentCalls) ? s.recentCalls : [];
  const now = Number.isFinite(s.now) ? s.now : Date.now();
  const submenu = calls.length ? calls.map((c) => recentCallItem(c, now)) : [{ label: 'No Calls Yet', enabled: false }];
  // Stop publishes immediately. Never copy an older call while the latest one processes.
  const last = calls[0];
  if (last || folder) submenu.push(SEP);
  if (last) submenu.push({ label: "Copy Last Call's Page Link", icon: ICONS.share, action: 'copy-page', id: last.id });
  if (last && last.shared) submenu.push({ label: "Take Down Last Call's Page…", action: 'unshare-page', id: last.id });
  if (folder) submenu.push({ label: 'All Calls…', icon: ICONS.list, action: 'all-calls' });
  return { label: 'Recent Calls', icon: ICONS.recent, submenu };
}

/** Recent Calls ▸ on its own, for the ⋯ list on the controls: the calls, then All Calls…. */
function recentCallsMenuItems(s) {
  return recentCallsItem(s, { folder: true }).submenu;
}

// The Help items the menu bar menu and the Mac app menu share. Check for Updates… only in the standalone app, which
// updates itself; Restart waits while a recording starts, runs or is saved.
const updatesItems = (s) => (s.updates ? [{ label: 'Check for Updates…', icon: ICONS.updates, action: 'updates' }] : []);
const diagnosticsItem = () => ({ label: 'Export Diagnostics…', icon: ICONS.diagnostics, action: 'diagnostics' });
const restartItem = (s) => ({ label: 'Restart Call.md', icon: ICONS.restart, enabled: s.status === 'idle', action: 'restart' });

/** "Help ▸": About (Settings' About tab), setup again, a check for updates (the standalone app), a diagnostics report to send us, and a restart. Setup and restart wait while a recording starts, runs or is saved. */
function helpItem(s) {
  return {
    label: 'Help',
    icon: ICONS.help,
    submenu: [
      { label: 'About Call.md', icon: ICONS.about, action: 'about' },
      // Setup on the controls again: Connect, Permissions and Ready, at the step that fits now.
      { label: 'Set Up Call.md…', icon: ICONS.setup, enabled: s.status === 'idle', action: 'setup' },
      ...updatesItems(s),
      diagnosticsItem(),
      restartItem(s),
    ],
  };
}

/**
 * The Mac app menu (the menu bar while Call.md is the active app), as data like the others: Call.md, File, Edit, View,
 * Window and Help, in the order and words of a Mac app. An item with a role is the system's own (main.js passes it
 * through); menuKey: its shortcut is the menu's own, where the others only show a global shortcut registered
 * elsewhere (New Recording shows the record shortcut). No icons: Mac app menus have none. dev: a run from the
 * source, with Reload and the developer tools under View.
 */
function appMenu(s, { dev = false } = {}) {
  const plain = (it) => Object.fromEntries(Object.entries(it).filter(([k]) => k !== 'icon'));
  const keys = s.keys || {};
  return [
    {
      label: 'Call.md',
      submenu: [
        { label: 'About Call.md', action: 'about' },
        ...updatesItems(s).map(plain),
        SEP,
        { label: 'Settings…', accelerator: SETTINGS_KEY, menuKey: true, action: 'settings' },
        SEP,
        { role: 'services' },
        SEP,
        { role: 'hide', label: 'Hide Call.md' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        SEP,
        // Through the quit card, as the menu bar menu's Quit: during a recording it asks first.
        { label: 'Quit Call.md', accelerator: QUIT_KEY, menuKey: true, action: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        { label: 'Open Call.md Window', action: 'open-app' },
        // As Record on the bar, without its count-in (as the record shortcut it shows): only when a recording can start.
        { label: 'New Recording', ...(keys.record ? { accelerator: keys.record } : {}), enabled: s.status === 'idle' && Boolean(s.signedIn) && !s.signingIn, action: 'start' },
        SEP,
        // Not the system's Close: that would close the floating controls too, when a card's field has the keyboard.
        { label: 'Close Window', accelerator: 'CommandOrControl+W', menuKey: true, action: 'close-window' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Calls', action: 'all-calls' },
        { label: 'Connect', action: 'view-connect' },
        { label: 'Settings', action: 'settings' },
        ...(dev ? [SEP, { role: 'reload' }, { role: 'toggleDevTools' }] : []),
      ],
    },
    { role: 'window', label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, SEP, { label: 'Call.md', action: 'open-app' }, SEP, { role: 'front' }] },
    {
      role: 'help',
      label: 'Help',
      submenu: [
        { label: 'VideoDB Docs', action: 'docs' },
        { label: 'Report an Issue', action: 'report-issue' },
        SEP,
        plain(diagnosticsItem()),
        ...updatesItems(s).map(plain),
        SEP,
        plain(restartItem(s)),
      ],
    },
  ];
}

/** The account: its email with Add Credits… and Sign Out under it; or the way to sign in. */
function accountItems(s) {
  if (s.signedIn) {
    return [
      {
        label: s.email ? shortTitle(s.email) : 'VideoDB Account',
        icon: ICONS.account,
        submenu: [
          { label: 'Add Credits…', icon: ICONS.credits, action: 'credits' },
          // Signing out would cut a recording that is starting, running or saving.
          { label: 'Sign Out', icon: ICONS.signOut, enabled: s.status === 'idle', action: 'signout' },
        ],
      },
    ];
  }
  if (s.status === 'signin') return [];
  if (s.signingIn) return signInItems();
  return [{ label: 'Sign In with VideoDB…', icon: ICONS.signIn, action: 'signin' }];
}

/** The menu bar menu. */
function trayMenu(s) {
  const now = recordingNow(s);
  const items = [{ label: 'Open Call.md', icon: ICONS.controls, action: 'open-app' }, SEP, { label: s.status === 'idle' && !s.signingIn ? `Call.md · ${header(s)}` : header(s), enabled: false }];
  const sending = sendingLine(s);
  if (sending) items.push({ label: sending, enabled: false });
  // Out of credits: the fix is on the first screen of the menu, not only in the account submenu.
  if (s.outOfCredits) items.push({ label: 'Add VideoDB Credits…', icon: ICONS.credits, action: 'credits' });
  // Claude and ChatGPT first. No Screen ▸ here: the screen is chosen on the controls.
  const use = useItems(s);
  items.push(SEP, ...(use.length ? [...use, SEP] : []), ...recordingItems(s), ...audioItems(s), SEP);
  // Signed out, nothing to connect: the assistants and the MCP server wait for the account.
  if (!now) items.push(recentCallsItem(s, { folder: true }), ...(s.signedIn ? [aiAppsItem(s)] : []));
  items.push(SEP);
  items.push({ label: 'Show Floating Controls', type: 'checkbox', icon: ICONS.controls, checked: s.widgetVisible !== false, action: 'toggle-widget' });
  items.push({ label: 'Show Live Transcript', type: 'checkbox', icon: ICONS.transcript, checked: s.captions !== false, action: 'toggle-captions' });
  items.push(SEP, { label: 'Settings…', icon: ICONS.settings, accelerator: SETTINGS_KEY, action: 'settings' });
  if (!now) items.push(helpItem(s), ...accountItems(s));
  items.push(SEP, { label: 'Quit Call.md', icon: ICONS.quit, accelerator: QUIT_KEY, action: 'quit' });
  return items;
}

/** The right-click menu on the floating controls: the same actions, shorter, and nothing about the MCP server. */
function controlsMenu(s) {
  const items = [...recordingItems(s), ...audioItems(s)]; // the screen: on the controls' own button
  if (s.outOfCredits) items.push({ label: 'Add VideoDB Credits…', icon: ICONS.credits, action: 'credits' });
  const use = useItems(s);
  items.push(SEP, ...(use.length ? [...use, SEP] : []), recentCallsItem(s, { folder: false }), SEP);
  items.push({ label: 'Show Live Transcript', type: 'checkbox', icon: ICONS.transcript, checked: s.captions !== false, action: 'toggle-captions' });
  items.push({ label: 'Settings…', icon: ICONS.settings, action: 'settings' });
  items.push({ label: 'Hide Floating Controls', icon: 'eye.slash', action: 'hide-widget' });
  return items;
}

/** Every item of a menu, submenus included, in order: for tests and for looking an item up. */
function flatItems(items) {
  return items.flatMap((it) => (Array.isArray(it.submenu) ? [it, ...flatItems(it.submenu)] : [it]));
}

const ICON_BOX = 16; // menu icons fit in 16 by 16 points

/**
 * The size a symbol of this shape gets in the icon box: scaled by its longer
 * side, so it keeps its shape. A wide symbol stays wide and short (the two
 * speech bubbles), a round one fills the box (the record circle).
 */
function fitInBox(size, box = ICON_BOX) {
  const w = Math.max(1, Number(size && size.width) || 1);
  const h = Math.max(1, Number(size && size.height) || 1);
  const scale = box / Math.max(w, h);
  return { width: Math.min(box, Math.max(1, Math.round(w * scale))), height: Math.min(box, Math.max(1, Math.round(h * scale))) };
}

/**
 * A sized symbol in the middle of an empty box (raw pixels, 4 bytes each),
 * so every menu icon is the same size and the titles after them line up.
 * Null when the image gives no pixels to place.
 */
function inBox(image, box) {
  if (typeof image.toBitmap !== 'function' || typeof image.getSize !== 'function') return null;
  const { width: w, height: h } = image.getSize();
  const pixels = image.toBitmap();
  if (!w || !h || w > box || h > box || !pixels || pixels.length !== w * h * 4) return null;
  const out = Buffer.alloc(box * box * 4); // all clear
  const left = Math.floor((box - w) / 2);
  const top = Math.floor((box - h) / 2);
  for (let y = 0; y < h; y += 1) pixels.copy(out, ((top + y) * box + left) * 4, y * w * 4, (y + 1) * w * 4);
  return { width: box, height: box, buffer: out };
}

/**
 * A menu icon from an SF Symbol name (macOS only): the system image fitted
 * inside 16 by 16 points by its longer side, centred, at 1x and at 2x for
 * sharp Retina menus, and a template image so the menu tints it for light
 * and dark menus. Undefined when the system has no such symbol.
 */
function menuSymbolImage(nativeImage, name) {
  if (!name || !nativeImage || typeof nativeImage.createFromNamedImage !== 'function') return undefined;
  let img;
  try {
    img = nativeImage.createFromNamedImage(name);
  } catch {
    return undefined;
  }
  if (!img || img.isEmpty()) return undefined;
  const fit = fitInBox(typeof img.getSize === 'function' ? img.getSize() : null);
  const out = nativeImage.createEmpty();
  for (const scaleFactor of [1, 2]) {
    const sized = img.resize({ width: fit.width * scaleFactor, height: fit.height * scaleFactor, quality: 'best' });
    if (!sized || sized.isEmpty()) continue;
    const boxed = inBox(sized, ICON_BOX * scaleFactor);
    out.addRepresentation(boxed ? { scaleFactor, ...boxed } : { scaleFactor, buffer: sized.toPNG() });
  }
  if (out.isEmpty()) return undefined;
  out.setTemplateImage(true);
  return out;
}

module.exports = { ICONS, ICON_BOX, header, shortTitle, sendingLine, useItems, mcpItems, aiAppsItem, trayMenu, controlsMenu, appMenu, HELP_LINKS, audioItems, recentCallsMenuItems, whenWord, timeLeft, flatItems, fitInBox, menuSymbolImage };
