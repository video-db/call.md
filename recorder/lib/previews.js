'use strict';

/**
 * Small live pictures of each display and window for the chooser, as
 * Record.md's (src/main/source-previews.js), so people pick what they see
 * rather than a name. Taken only while the chooser is open, at most every few
 * seconds, and sent to the controls only: never stored or sent anywhere.
 *
 *   capturer: Electron's desktopCapturer; screen: Electron's screen
 *   allowed(): Screen & System Audio Recording is granted (without it the chooser keeps its plain tiles)
 */
const FRESH_MS = 4000;
const SIZE = { width: 400, height: 250 };

function createPreviews({ capturer, screen, allowed }) {
  let latest = null;
  let takenAt = 0;
  let takenOf = '';
  let inFlight = null;
  let round = 0; // counts the times the chooser closed, so pictures taken before are dropped

  // displays: [{ id: 'display:<n>' }] as the capture program lists them; windows: [{ token, title }] (picker.js cleanWindows).
  async function take(displays, windows) {
    const empty = { displays: {}, windows: {} };
    if (!allowed()) return empty;
    let sources = [];
    try {
      sources = await capturer.getSources({ types: ['screen', 'window'], thumbnailSize: SIZE });
    } catch {
      return empty;
    }
    const picture = (s) => (s && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : null);
    const all = screen.getAllDisplays();
    const out = { displays: {}, windows: {} };
    for (const d of displays) {
      // The capture program's 'display:<n>' carries the system's display id, as Electron's does.
      const id = String(d.id).split(':')[1];
      const sys = all.find((x) => String(x.id) === id);
      out.displays[d.id] = {
        image: picture(sources.find((s) => s.display_id === id)),
        size: sys ? `${Math.round(sys.size.width * sys.scaleFactor)} × ${Math.round(sys.size.height * sys.scaleFactor)}` : '',
      };
    }
    // Windows are matched by title, the one thing both lists share: a title that names more than one window gets no picture.
    const shots = sources.filter((s) => String(s.id).startsWith('window:'));
    for (const w of windows) {
      if (!w.title || windows.filter((x) => x.title === w.title).length !== 1) continue;
      const hits = shots.filter((s) => s.name === w.title);
      const image = hits.length === 1 ? picture(hits[0]) : null;
      if (image) out.windows[w.token] = image;
    }
    return out;
  }

  return {
    /** The pictures for these lists: the last ones while fresh and of the same lists, else new ones. */
    capture(displays = [], windows = []) {
      const of = JSON.stringify([displays.map((d) => d.id), windows.map((w) => w.token)]);
      if (latest && of === takenOf && Date.now() - takenAt < FRESH_MS) return Promise.resolve(latest);
      const mine = round;
      inFlight =
        inFlight ||
        take(displays, windows)
          .then((result) => {
            if (mine === round) {
              latest = result;
              takenAt = Date.now();
              takenOf = of;
            }
            return result;
          })
          .finally(() => {
            inFlight = null;
          });
      return inFlight;
    },
    /** The chooser closed: the pictures are not kept. */
    clear() {
      round += 1;
      latest = null;
    },
  };
}

module.exports = { createPreviews };
