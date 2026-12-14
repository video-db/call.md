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
 *   ai: { use, state, other, otherState } // the assistant connected through Call.md ('claude' | 'chatgpt'), its state ('opened' | 'setup'), the other and its state ('none' | 'opened' | 'setup'); use null until one is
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
 * Claude and ChatGPT first, under the status line. Until one is connected
 * through Call.md: "Use Your Calls In" with Connect Claude… and Connect
 * ChatGPT…, each opening the page where the person adds VideoDB to it. Once
 * one is: "Ask Claude About the Last Call" (This Call while one runs), a new
 * chat there. Call.md has no plugin of its own; VideoDB's connector is how
 * they reach the recordings.
 */
function useItems(s) {
  const ai = s.ai || {};
  // Signed out there is no VideoDB account to connect: nothing here, as the ⋮ list on the controls.
  if (!s.signedIn) return [];
  if (!ai.use) {
    return [
      { label: 'Use Your Calls In', enabled: false },
      { label: 'Connect Claude…', icon: ICONS.claude, action: 'connect-claude' },
      { label: 'Connect ChatGPT…', icon: ICONS.chatgpt, action: 'connect-chatgpt' },
    ];
  }
  const which = recordingNow(s) || s.status === 'stopping' ? 'This Call' : 'the Last Call';
  return [{ label: `Ask ${AI_NAMES[ai.use]} About ${which}`, icon: ICONS[ai.use], action: `ask-${ai.use}` }];
}

/**
 * The VideoDB MCP server, for any other AI app (Cursor, Claude Code, any app
 * that takes an MCP server): a click copies its address, and a release adds
 * VideoDB's page with the steps app by app. In the menu bar menu only.
 */
function mcpItems(s) {
  const mcp = s.mcp || {};
  const items = [{ label: 'Copy MCP Server Address', icon: ICONS.copy, action: 'mcp-copy' }];
  if (mcp.docs) items.push({ label: 'How to Connect Other Apps…', icon: ICONS.steps, action: 'mcp-steps' });
  return items;
}

/**
 * "Other AI Apps ▸" before an assistant is connected: the MCP server. "AI
 * Apps ▸" after: each assistant, which a click asks once it is connected (or
 * connects, before), then the MCP server. Connected through Call.md: it
 * cannot see inside either account, so "Connected" only once the person
 * confirmed or used it, the word every surface uses.
 */
function aiAppsItem(s) {
  const ai = s.ai || {};
  if (!ai.use) return { label: 'Other AI Apps', icon: ICONS.aiApps, submenu: mcpItems(s) };
  const other = ai.other || (ai.use === 'claude' ? 'chatgpt' : 'claude');
  const row = (id, state) =>
    state && state !== 'none'
      ? { label: `Ask ${AI_NAMES[id]}${state === 'setup' ? ' · Connected' : ''}`, icon: ICONS[id], action: `ask-${id}` }
      : { label: `Connect ${AI_NAMES[id]}…`, icon: ICONS[id], action: `connect-${id}` };
  return { label: 'AI Apps', icon: ICONS.aiApps, submenu: [row(ai.use, ai.state), row(other, ai.otherState), SEP, ...mcpItems(s)] };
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
  // The newest call that is done: its page as a link anyone can open (lib/pages.js).
  const last = calls.find((c) => !c.processing);
  if (last) submenu.push(SEP, { label: "Share Last Call's Page", icon: ICONS.share, action: 'share-page', id: last.id });
  // Every call, on one page in the browser; the folder stays in Settings, About.
  if (folder) submenu.push(...(last ? [] : [SEP]), { label: 'All Calls…', icon: ICONS.list, action: 'all-calls' });
  return { label: 'Recent Calls', icon: ICONS.recent, submenu };
}

/** Recent Calls ▸ on its own, for the ⋯ list on the controls: the calls, then All Calls…. */
function recentCallsMenuItems(s) {
  return recentCallsItem(s, { folder: true }).submenu;
}

/** "Help ▸": setup again, a check for updates (the standalone app), a diagnostics report to send us, and a restart. Setup and restart wait while a recording starts, runs or is saved. */
function helpItem(s) {
  const idle = s.status === 'idle';
  return {
    label: 'Help',
    icon: ICONS.help,
    submenu: [
      // Setup on the controls again: Connect, Permissions and Ready, at the step that fits now.
      { label: 'Set Up Call.md…', icon: ICONS.setup, enabled: idle, action: 'setup' },
      ...(s.updates ? [{ label: 'Check for Updates…', icon: ICONS.updates, action: 'updates' }] : []),
      { label: 'Export Diagnostics…', icon: ICONS.diagnostics, action: 'diagnostics' },
      { label: 'Restart Call.md', icon: ICONS.restart, enabled: idle, action: 'restart' },
    ],
  };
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
  const items = [{ label: s.status === 'idle' && !s.signingIn ? `Call.md · ${header(s)}` : header(s), enabled: false }];
  const sending = sendingLine(s);
  if (sending) items.push({ label: sending, enabled: false });
  // Out of credits: the fix is on the first screen of the menu, not only in the account submenu.
  if (s.outOfCredits) items.push({ label: 'Add VideoDB Credits…', icon: ICONS.credits, action: 'credits' });
  // Claude and ChatGPT first. No Screen ▸ here: the screen is chosen on the controls.
  const use = useItems(s);
  items.push(SEP, ...(use.length ? [...use, SEP] : []), ...recordingItems(s), ...audioItems(s), SEP);
  if (!now) items.push(recentCallsItem(s, { folder: true }), aiAppsItem(s));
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

module.exports = { ICONS, ICON_BOX, header, shortTitle, sendingLine, useItems, mcpItems, aiAppsItem, trayMenu, controlsMenu, audioItems, recentCallsMenuItems, whenWord, timeLeft, flatItems, fitInBox, menuSymbolImage };
