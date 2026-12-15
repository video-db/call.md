/* Calendar presentation and the recording window shared by Calls and main. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CallmdCalendar = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
  function range(start, end) {
    return Number.isFinite(end) ? clock.formatRange(start, end) : clock.format(start);
  }

  function tile(link) {
    try {
      const { hostname } = new URL(link);
      if (/(^|\.)zoom\.(us|com)$/.test(hostname)) return 'zoom';
      if (hostname === 'meet.google.com') return 'meet';
      if (/(^|\.)teams\.(microsoft|live)\.com$/.test(hostname)) return 'teams';
    } catch { /* No usable meeting link. */ }
    return null;
  }

  function names(attendees) {
    return Array.isArray(attendees) ? attendees.filter(a => typeof a === 'string' && a.trim() && !a.includes('@')) : [];
  }
  function people(attendees, full = false) {
    const all = names(attendees);
    const first = all.map(name => name.trim().split(/\s+/)[0]);
    const visible = all.slice(0, 2).map((name, i) =>
      full || first.indexOf(first[i]) !== first.lastIndexOf(first[i]) ? name : first[i]);
    const extra = (Array.isArray(attendees) ? attendees.length : 0) - visible.length;
    return [visible.join(', '), extra ? '+' + extra : ''].filter(Boolean).join(' ');
  }

  const minute = 60_000;
  const milliseconds = value => typeof value === 'number' ? value : Date.parse(value);
  function joinable(event, now) {
    return milliseconds(event.start) - now <= 2 * minute && milliseconds(event.end) > now;
  }

  function tomorrow(now) {
    const date = new Date(now);
    return date.setHours(24, 0, 0, 0);
  }
  function relative(start, now) {
    if (start <= now) return 'Now';
    const midnight = tomorrow(now);
    if (start >= midnight) return start < tomorrow(midnight) ? 'Tomorrow' : new Date(start).toLocaleDateString(undefined, { weekday: 'long' });
    const minutes = (start - now) / minute;
    return minutes < 60 ? `in ${Math.max(1, Math.round(minutes))} min` : `in ${Math.round(minutes / 60)} h`;
  }
  function upcoming(events, now, recordingId) {
    if (!Array.isArray(events)) return [];
    const midnight = tomorrow(now);
    const remaining = events.filter(e => e?.id && e.id !== recordingId)
      .map(e => ({ ...e, start: milliseconds(e.start), end: milliseconds(e.end) }))
      .filter(e => e.end > now && e.start < e.end)
      .sort((a, b) => a.start - b.start);
    const today = remaining.filter(e => e.start < midnight);
    return today.length ? today.slice(0, 3) : remaining.slice(0, 1);
  }

  return { clock, range, tile, names, people, joinable, relative, upcoming };
});
