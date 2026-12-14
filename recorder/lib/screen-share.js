'use strict';

/**
 * Whether the person is sharing their screen in a call, on a Mac, from the windows on screen: each call app puts up a
 * window of its own while it shares. Used by "During each call · Open Claude" (lib/during-call.js), so a chat never
 * opens on top of what everyone sees. Only the app and the title on this computer decide; titles are never logged.
 *
 * The windows come from macOS's window list (LIST_SCRIPT, run by osascript), not from the capture program's list
 * (capture.listWindows): that one offers windows to record, so it leaves out floating windows (any layer above 0),
 * and every sharing bar below floats. Window titles need Screen & System Audio Recording, which Call.md has for
 * recording; a list with no titles at all means it doesn't, and then sharing is 'unknown'.
 *
 * What each app shows while it shares (SHARE_WINDOWS):
 *   Zoom     "zoom share toolbar window" and "zoom share statusbar window", owned by zoom.us (window names in
 *            Zoom 7.2.5's own code; not seen live).
 *   Browsers Chromium's bar "<site> is sharing your screen." / "… a window." / "… a Chrome tab.", optionally
 *            "… and audio.", owned by the browser: Google Meet and every other web call in Chrome, Edge, Brave or
 *            Arc (seen live in Chrome 2026-12 for a window, at layer 25; the other wordings are Chrome's own strings).
 *            English only. Safari has no such window (it marks the tab), so Meet in Safari isn't seen.
 *   Teams    its sharing control bar, owned by Microsoft Teams (from Microsoft's name for it; not seen).
 *   Slack    a huddle's share draws a border panel round what is shared, a floating window with no title owned by
 *            Slack (from Slack's own code; not seen).
 * Windows and Linux: no window list here, so sharing is always 'unknown'.
 */

const BROWSERS = /^(Google Chrome( Beta| Dev| Canary)?|Chromium|Microsoft Edge( Beta| Dev| Canary)?|Brave Browser( Beta| Nightly)?|Arc)$/;

const SHARE_WINDOWS = Object.freeze([
  { id: 'zoom', app: /^zoom\.us$/i, title: /^zoom share (toolbar|statusbar) window$/i },
  { id: 'browser', app: BROWSERS, title: /\bis sharing (your screen|a window|an? [^.]{1,40} tab)( and audio)?\.$/i },
  { id: 'teams', app: /^Microsoft Teams\b/i, title: /\bsharing (control bar|toolbar)\b/i },
  // Large, so the huddle's own small windows don't count.
  { id: 'slack', app: /^Slack$/, title: /^$/, floats: true, minSide: 200 },
]);

/** How often the windows are looked at, at most, while the rest of the rule is due. */
const LOOK_MS = 3000;

/** The app whose sharing window is on screen ('zoom', 'browser', 'teams', 'slack'), or null. */
function sharingWindow(windows) {
  for (const w of Array.isArray(windows) ? windows : []) {
    if (!w || typeof w !== 'object') continue;
    const app = String(w.app || '');
    const title = String(w.title || '');
    const rule = SHARE_WINDOWS.find((r) => r.app.test(app) && r.title.test(title) && (!r.floats || Number(w.layer) > 0) && (!r.minSide || Math.min(Number(w.width) || 0, Number(w.height) || 0) >= r.minSide));
    if (rule) return rule.id;
  }
  return null;
}

/**
 * true, false, or 'unknown': not on a Mac, the list could not be read (windows null), or it has no titles at all
 * (no permission to read them).
 */
function sharingFrom({ platform = process.platform, windows = null } = {}) {
  if (platform !== 'darwin' || !Array.isArray(windows)) return 'unknown';
  if (windows.length && !windows.some((w) => w && String(w.title || '').trim())) return 'unknown';
  return sharingWindow(windows) !== null;
}

/** osascript -l JavaScript -e LIST_SCRIPT prints the windows on screen as JSON: [{ app, title, layer, width, height }]. */
const LIST_SCRIPT = [
  "ObjC.import('CoreGraphics');",
  'JSON.stringify((ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID))) || [])',
  '.map((w) => ({ app: w.kCGWindowOwnerName || "", title: w.kCGWindowName || "", layer: w.kCGWindowLayer || 0, width: (w.kCGWindowBounds || {}).Width || 0, height: (w.kCGWindowBounds || {}).Height || 0 })))',
].join('\n');

/** LIST_SCRIPT's output as windows, or null when it isn't a list. */
function parseList(text) {
  try {
    const list = JSON.parse(String(text || '').trim());
    return Array.isArray(list) ? list.filter((w) => w && typeof w === 'object') : null;
  } catch {
    return null;
  }
}

module.exports = { SHARE_WINDOWS, LOOK_MS, LIST_SCRIPT, sharingWindow, sharingFrom, parseList };
