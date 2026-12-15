/* Invitee names shared by the call page, reminders and the Calls window. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CallmdInvitees = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  // Count address-only guests and names past the limit (six, for a window) without passing them on. A recording keeps
  // every name (limit: Infinity); only what a window shows is capped.
  function invitees(list, self = [], { limit = 6 } = {}) {
    const mine = new Set((self || []).map(v => String(v).trim().toLowerCase()).filter(Boolean));
    const seen = new Set();
    const attendees = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
      if (!name || mine.has(name.toLowerCase()) || /^(me|self|you)$/i.test(name) || seen.has(name)) continue;
      seen.add(name);
      if (!name.includes('@') && attendees.length < limit) attendees.push(name.slice(0, 80));
    }
    return { attendees, attendeeCount: seen.size };
  }

  function inviteeNames(list, self, options) {
    return invitees(list, self, options).attendees;
  }

  return { inviteeNames, invitees };
});
