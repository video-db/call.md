/*
 * The window picker's rules, kept apart from the page so every case can be
 * tested. The floating controls load this file before widget.js; the
 * recorder and node tests require it.
 *
 * What people see when they click the screen icon on the controls (before
 * or during a call), or when Claude starts a recording with --window:
 *   - The open, visible windows the recorder can record, in the order the
 *     recorder lists them; minimized windows and those on other desktops
 *     are left out (listed), and so are Call.md's own windows.
 *   - The window recorded now is marked and selected. Otherwise the app
 *     chosen last time comes first, and its first window is selected. Only
 *     the app's name is remembered on disk, never a window title.
 *   - A search box narrows the list by app name or title, in any case and
 *     with or without accents. Every word typed must match.
 *   - One click on a window (or a display, or Audio only) chooses it; there
 *     is no confirm button. Stop recording the screen while a window is on.
 *     Cancel leaves everything as it was; while a recording starts from
 *     Claude, Cancel calls it off and Audio only records without a window.
 *
 * Also here: how a window picked earlier is found again in a new capture
 * process (matchWindow), what the screen button says before a call
 * (iconText), and the screen icon during one (screenIcon) with the list of
 * windows it opens (callList).
 *
 * Window titles stay on this computer: they are shown here and nowhere else.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CallmdPicker = api;
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  /** Call.md's own app (and Electron.app, which it runs as before its own app is built). */
  const OWN_BUNDLES = ['com.videodb.call-md', 'io.videodb.callmd.recorder', 'com.github.Electron'];
  const MAX_WINDOWS = 200;
  const MAX_APP = 80;
  const MAX_TITLE = 300;
  const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

  const TEXT = Object.freeze({
    heading: 'Choose a window to record',
    stale: 'That window is gone. Choose it again, or record audio only.',
    staleCall: 'That window is gone. Choose another one.',
    empty: 'No windows to record. Open your meeting window, then refresh.',
    noMatch: 'No window matches.',
    note: "Open windows only; minimized ones and those on other desktops aren't listed.",
    untitled: 'Untitled window',
    search: 'Search windows',
    audioOnly: 'Audio only',
    off: 'Stop recording the screen',
    current: 'Recording',
    paused: 'Paused',
    chosen: 'Chosen',
    cancel: 'Cancel',
    refresh: 'Refresh',
    calls: 'Call windows',
    looking: 'Looking for windows…',
    lookingDisplays: 'Looking for displays…',
    noDisplays: 'No displays to record.',
    tabAudio: 'Audio only',
    tabDisplay: 'Display',
    tabWindow: 'Window',
    displayNote: 'Everything on this display is recorded, including notifications.',
    // Before a display is picked (from Audio only): the same note, about the one you pick.
    displayPickNote: 'Everything on the display you pick is recorded, including notifications.',
    audioNote: 'Only your microphone and the computer audio are recorded.',
    // A macOS permission off: what Audio only records then, and why Display and Window are greyed.
    audioMicOnly: 'Your microphone only. Display and Window need Screen & System Audio Recording.',
    audioTheirs: 'Their side only. Allow the microphone to record yours.',
    needsScreen: 'Needs Screen & System Audio Recording',
    noScreen: 'No screen permission', // the screen button when Call.md cannot record at all
    micOnly: 'Mic only', // the screen button when only the microphone records (no screen permission, capture 0.3.8)
    withAudio: 'Record with the audio',
    others: 'Other windows',
    call: 'Call',
    // The screen icon's tooltips during a call: what a click does.
    pauseDisplay: 'Pause recording the display',
    displayPaused: 'Display paused · click to record it again',
    chooseWindow: 'Choose a window or pause it',
    pauseWindow: 'Pause recording the window', // also the foot of the list of windows
    windowPaused: 'Window paused · click to choose',
    windowPausedFixed: 'Window paused · click to record it again',
    nothingRecorded: 'Nothing on screen is recorded',
    // The bar's notice after a click on a recorded display.
    displayPausedSaid: 'Display paused. Your microphone and their audio keep recording.',
    displayAgainSaid: 'Recording the display again.',
    // The list the screen icon opens on a window during a call: its heading, and its foot while the window is paused.
    windows: 'Windows',
    recordAgain: 'Record this window again',
  });

  /** One line of text, without control characters, at most max characters. */
  function line(value, max) {
    return String(value == null ? '' : value)
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);
  }

  const size = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : null);

  /**
   * The recorder's list, made safe to show and to send back: a usable token
   * each (the channel id is "window:" and the token), no duplicates, no
   * windows of Call.md itself, short one-line names.
   */
  function cleanWindows(list, { ownBundles = OWN_BUNDLES } = {}) {
    const out = [];
    const seen = new Set();
    for (const w of Array.isArray(list) ? list : []) {
      if (!w || typeof w !== 'object') continue;
      const channelId = typeof w.channelId === 'string' ? w.channelId : typeof w.channel_id === 'string' ? w.channel_id : '';
      const token = typeof w.token === 'string' && w.token ? w.token : channelId.startsWith('window:') ? channelId.slice('window:'.length) : '';
      if (!TOKEN.test(token) || seen.has(token)) continue;
      if (channelId && channelId !== `window:${token}`) continue;
      const bundleId = line(w.bundleId !== undefined ? w.bundleId : w.bundle_id, 200);
      if (bundleId && ownBundles.includes(bundleId)) continue;
      seen.add(token);
      // The binary's names (appName, isOnScreen), or this function's own, so a list cleaned twice stays the same.
      const pickOf = (...values) => values.find((v) => v !== undefined);
      const onScreen = pickOf(w.isOnScreen, w.is_on_screen, w.onScreen) !== false;
      out.push({
        token,
        app: line(pickOf(w.appName, w.app_name, w.app), MAX_APP) || 'Unknown app',
        title: line(w.title, MAX_TITLE),
        bundleId,
        width: size(w.width),
        height: size(w.height),
        onScreen,
      });
      if (out.length >= MAX_WINDOWS) break;
    }
    return out;
  }

  /** A display's name as the screen button shows it: short ("Built-in Display"), or "Display N" without one. */
  function displayLabel(name, index) {
    const n = line(name, 60).replace(/\bRetina\s+/i, '');
    return n && !/^main display$/i.test(n) ? n : `Display ${index || 1}`;
  }

  /** Lower case, accents taken off, so "reunion" finds "Réunion". */
  function fold(s) {
    return String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  function matches(w, query) {
    const words = fold(query).split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const hay = fold(`${w.app} ${w.title}`);
    return words.every((q) => hay.includes(q));
  }

  /** The windows that match the search, grouped by app; the app chosen last time first. */
  function groups(windows, { query = '', lastApp = null } = {}) {
    const out = [];
    const byApp = new Map();
    for (const w of Array.isArray(windows) ? windows : []) {
      if (!matches(w, query)) continue;
      let g = byApp.get(w.app);
      if (!g) {
        g = { app: w.app, windows: [] };
        byApp.set(w.app, g);
        out.push(g);
      }
      g.windows.push(w);
    }
    const last = lastApp ? out.findIndex((g) => g.app === lastApp) : -1;
    if (last > 0) out.unshift(...out.splice(last, 1));
    return out;
  }

  /** The window selected when the picker opens: the first of the app chosen last time, on screen if it has one. */
  function preselect(windows, lastApp) {
    if (!lastApp) return null;
    const mine = (Array.isArray(windows) ? windows : []).filter((w) => w.app === lastApp);
    const pick = mine.find((w) => w.onScreen) || mine[0];
    return pick ? pick.token : null;
  }


  /**
   * Call windows: what people mean to record. A call app's own window
   * (Zoom, Teams, Slack, FaceTime, WhatsApp, Discord, Skype, Webex), or a
   * browser tab whose title says it is a call (Google Meet, a Zoom or Teams
   * web call, Whereby, Jitsi, a Slack huddle). Only the app and the title on
   * this computer decide; nothing is sent anywhere.
   *
   * The apps are the call card's (lib/callcard.js APPS) without the browsers.
   * This file also loads in the controls' page, which cannot require that
   * list, so it keeps its own (bundle ids in lower case); window.test.js fails
   * when a call app of the card is missing here.
   */
  const CALL_BUNDLES = ['us.zoom.xos', 'com.microsoft.teams', 'com.microsoft.teams2', 'com.tinyspeck.slackmacgap', 'com.slack.slack', 'com.apple.facetime', 'net.whatsapp.whatsapp', 'desktop.whatsapp', 'com.hnc.discord', 'com.skype.skype', 'com.cisco.webexmeetingsapp', 'cisco-systems.spark', 'com.webex.meetingmanager'];
  const CALL_APPS = /^(zoom\.us|zoom|microsoft teams|slack|facetime|whatsapp|discord|skype|webex)$/i;
  const CALL_TITLES = /google meet|(^|\s)meet\s[\u2013\u2014-]\s|meet\.google\.com|zoom meeting|microsoft teams|webex|whereby|jitsi|huddle/i;
  function isCall(w) {
    if (!w || typeof w !== 'object') return false;
    if (w.bundleId && CALL_BUNDLES.includes(String(w.bundleId).toLowerCase())) return true;
    if (CALL_APPS.test(String(w.app || ''))) return true;
    return CALL_TITLES.test(String(w.title || ''));
  }

  /**
   * The picker's two sections: call windows first, then every other window,
   * each row naming its app. Within each, the app chosen last time comes
   * first, then the recorder's order (on-screen windows first). Same shape as
   * groups(), so visible, keepSelection and move work on it.
   */
  function sections(windows, { query = '', lastApp = null } = {}) {
    const shown = (Array.isArray(windows) ? windows : []).filter((w) => matches(w, query));
    const lastFirst = (list) => (lastApp ? [...list.filter((w) => w.app === lastApp), ...list.filter((w) => w.app !== lastApp)] : list);
    const calls = lastFirst(shown.filter(isCall));
    const others = lastFirst(shown.filter((w) => !isCall(w)));
    const out = [];
    if (calls.length) out.push({ app: TEXT.calls, call: true, windows: calls });
    if (others.length) out.push({ app: calls.length ? TEXT.others : null, call: false, windows: others });
    return out;
  }

  /** The window selected when the picker opens: the app chosen last time, else the first call window on screen. */
  function preselectCall(windows, lastApp) {
    const last = preselect(windows, lastApp);
    if (last) return last;
    const calls = (Array.isArray(windows) ? windows : []).filter(isCall);
    const pick = calls.find((w) => w.onScreen) || calls[0];
    return pick ? pick.token : null;
  }

  /** The rows in the order they show. */
  function visible(gs) {
    return gs.flatMap((g) => g.windows);
  }

  /** After a search: the selection stays if it still shows, otherwise the first row that does (or none). */
  function keepSelection(gs, selected) {
    const rows = visible(gs);
    if (rows.some((w) => w.token === selected)) return selected;
    return rows.length ? rows[0].token : null;
  }

  /** The arrow keys: the row above or below the selected one, stopping at the ends. */
  function move(gs, selected, delta) {
    const rows = visible(gs);
    if (!rows.length) return null;
    const at = rows.findIndex((w) => w.token === selected);
    if (at < 0) return rows[delta < 0 ? rows.length - 1 : 0].token;
    return rows[Math.max(0, Math.min(rows.length - 1, at + delta))].token;
  }

  /**
   * What a row says: the title (or "Untitled window"), and its size.
   * current: the label of the window that is on now ("Recording" or
   * "Paused" during a call, "Chosen" before a recording).
   */
  function rowText(w, { current = null } = {}) {
    const title = w.title || TEXT.untitled;
    const detail = current || (w.width && w.height ? `${w.width} × ${w.height}` : '');
    return { title, detail };
  }

  /**
   * The windows the chooser lists: open, visible ones only. A minimized
   * window, or one on another desktop, is left out, unless it is the one
   * recorded (or chosen) now.
   */
  function listed(windows, current = null) {
    return (Array.isArray(windows) ? windows : []).filter((w) => w.onScreen || (current && w.token === current));
  }

  /**
   * The list the screen icon opens during a call while a window is recorded
   * (or paused): the window recorded now on top, marked "Recording" or
   * "Paused", then the other open windows in the recorder's order. Without
   * canSwitch (a capture program that cannot switch, or one restarting) only
   * the window recorded now shows, and it is not clickable. The foot pauses
   * the window, or records it again while it is paused.
   * Resolves to { heading, rows: [{ window, status, disabled }], foot }.
   */
  function callList(windows, { current = null, paused = false, canSwitch = true } = {}) {
    const shown = listed(windows, current);
    const mine = shown.filter((w) => w.token === current);
    const others = canSwitch ? shown.filter((w) => w.token !== current) : [];
    const rows = [...mine, ...others].map((w) => ({ window: w, status: w.token === current ? (paused ? TEXT.paused : TEXT.current) : '', disabled: !canSwitch }));
    return { heading: canSwitch ? TEXT.windows : TEXT.current, rows, foot: !mine.length ? null : paused ? TEXT.recordAgain : TEXT.pauseWindow };
  }

  // A window being recorded, minimized or hidden (a gray card), or coming back as the capture restarts.
  const WINDOW_ON = new Set(['recording', 'minimized', 'hidden', 'away', 'reattaching']);

  /**
   * The screen icon on the bar during a call, from what the recorder shares
   * with the controls (recorder.js screenView): one compact icon that opens
   * to its name under the pointer. Resolves to
   *   kind: 'display', 'window', or 'audio' (the display icon slashed: nothing on screen is recorded);
   *   paused: amber and slashed, and it stays compact even under the pointer;
   *   label: the name it opens to (the display's, the window's app, never a title, or "Audio only");
   *   tip: what a click does;
   *   opens: it opens to show the name under the pointer;
   *   click: 'pause' or 'resume' (a display), 'list' (a window: the list of windows), or null.
   */
  function screenIcon(screen) {
    const s = screen && typeof screen === 'object' ? screen : {};
    if (s.display && (s.state === 'recording' || s.state === 'paused')) {
      const paused = s.state === 'paused';
      return { kind: 'display', paused, label: line(s.label, 60) || `Display ${s.display}`, tip: paused ? TEXT.displayPaused : TEXT.pauseDisplay, opens: !paused, click: paused ? 'resume' : 'pause' };
    }
    const app = line(s.app, MAX_APP);
    if (app && !s.display && (s.paused === true || WINDOW_ON.has(s.state))) {
      const paused = s.paused === true;
      const canPick = s.canPick === true;
      const tip = paused ? (canPick ? TEXT.windowPaused : TEXT.windowPausedFixed) : canPick ? TEXT.chooseWindow : TEXT.pauseWindow;
      return { kind: 'window', paused, label: app, tip, opens: !paused, click: 'list' };
    }
    return { kind: 'audio', paused: false, label: TEXT.audioOnly, tip: TEXT.nothingRecorded, opens: true, click: null };
  }

  /**
   * The window picked earlier, in a list from a new capture process (tokens
   * die with the process that listed them): the one window of the same app
   * (bundle id, or the app's name when there is none) with the same title;
   * otherwise the app's only window. Two with that title, or several and
   * none with it, is not a match: the picker asks instead of guessing.
   * Resolves to { window, reason }: reason 'title', 'only', 'ambiguous' or 'none'.
   */
  function matchWindow(windows, wanted) {
    if (!wanted || typeof wanted !== 'object') return { window: null, reason: 'none' };
    const list = Array.isArray(windows) ? windows : [];
    const sameApp = list.filter((w) => (wanted.bundleId ? w.bundleId === wanted.bundleId : w.app === wanted.app));
    const exact = sameApp.filter((w) => w.title === (wanted.title || ''));
    if (exact.length === 1) return { window: exact[0], reason: 'title' };
    if (exact.length > 1) return { window: null, reason: 'ambiguous' };
    if (sameApp.length === 1) return { window: sameApp[0], reason: 'only' };
    return { window: null, reason: sameApp.length ? 'ambiguous' : 'none' };
  }

  /**
   * What the screen icon on the controls says, from what the recorder shares
   * with them (no title): { title, on, away }. on: a window is chosen or
   * recorded. away: it shows a gray card (minimized, hidden) or is gone.
   */
  function iconText(screen) {
    const s = screen && typeof screen === 'object' ? screen : {};
    const app = s.app || 'that app';
    if (s.settings && !s.live) {
      const on = Boolean(s.display);
      const source = on ? `Records display ${s.display} when you start` : 'Screen off';
      return { title: `${source}. Click to change it in Settings.`, on, away: false };
    }
    // A whole display: its number, as macOS numbers displays.
    if (s.display && (s.state === 'next' || s.state === 'recording' || s.state === 'starting')) {
      return { title: s.state === 'next' ? `Records display ${s.display} when you start` : `Recording display ${s.display}`, on: true, away: false };
    }
    switch (s.state) {
      case 'next':
        return { title: `Records the ${app} window when you start`, on: true, away: false };
      case 'recording':
        return { title: `Recording the ${app} window`, on: true, away: false };
      case 'minimized':
      case 'hidden':
        return { title: `${app} is ${s.state}. The video shows a gray card until it's back.`, on: true, away: true };
      case 'away':
        return { title: `${app} is minimized or hidden. The video shows a gray card until it's back.`, on: true, away: true };
      case 'reattaching':
        return { title: `The ${app} window comes back as the capture restarts`, on: true, away: true };
      case 'closed':
      case 'lost':
        return { title: s.canPick ? `The ${app} window closed. Click to pick another window.` : `The ${app} window closed`, on: false, away: true };
      case 'failed':
        return { title: s.canPick ? `Call.md could not record the ${app} window. Click to pick another window.` : `Call.md could not record the ${app} window`, on: false, away: true };
      case 'choosing':
      case 'starting':
        return { title: 'Choose a window on the controls', on: false, away: false };
      case 'no_screen':
        return { title: s.micOnly ? 'Only your microphone records. Click to allow screen permission.' : 'Call.md needs screen permission to record. Click to allow.', on: false, away: false };
      default:
        return { title: s.live && !s.canPick ? 'Screen off' : 'Screen off. Click to record a window.', on: false, away: false };
    }
  }

  return { OWN_BUNDLES, TEXT, displayLabel, cleanWindows, fold, matches, groups, sections, isCall, preselect, preselectCall, visible, keepSelection, move, rowText, listed, callList, screenIcon, matchWindow, iconText };
});
