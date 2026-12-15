'use strict';

/* The app window's small formatters, shared by app.js and the call page's modules (app.html loads this first): values
 * from main are checked here before they are shown, and times are written the way the player writes them. */
(function (root) {
  const list = (value) => Array.isArray(value) ? value : [];
  const text = (value) => typeof value === 'string' ? value : '';
  const finite = (value) => typeof value === 'number' && Number.isFinite(value);
  const time = (value) => finite(value) ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  const sec = (value) => finite(value) && value >= 0 ? value : null;
  // An export can stop before the transcript. Both the reader and the IPC seek guard use this limit.
  function playableDuration({ durationSec, recording }, mediaDuration) {
    const limits = [durationSec, recording?.lengthSec, mediaDuration].filter(value => sec(value) !== null);
    return limits.length ? Math.min(...limits) : 0;
  }
  const percent = (value) => finite(value) ? Math.min(100, Math.max(0, Math.round(value))) : null;
  /** A position in the recording, as the player shows it: "4:58", "1:02:05". */
  const clock = (value) => {
    const n = Math.floor(sec(value) || 0);
    return n >= 3600 ? `${Math.floor(n / 3600)}:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}` : `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
  };
  /** A transcript line's time: "04:58". */
  const stamp = (value) => {
    const n = Math.floor(sec(value) || 0);
    return n >= 3600 ? clock(n) : `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  };
  /** A call's length: "45 sec", "32 min", "1 h 5 min". */
  const duration = (value) => {
    if (sec(value) === null) return 'Unknown';
    if (value < 60) return `${Math.round(value)} sec`;
    const minutes = Math.round(value / 60);
    return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  };
  const api = { list, text, finite, time, sec, percent, clock, stamp, duration, playableDuration };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CallFormat = api;
})(typeof window !== 'undefined' ? window : null);
