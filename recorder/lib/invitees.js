/* Invitee names shared by the call page, reminders and the Calls window. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CallmdInvitees = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  // Count address-only guests and names past the six-name limit without passing them to a window.
  function invitees(list, self = []) {
    const mine = new Set((self || []).map(v => String(v).trim().toLowerCase()).filter(Boolean));
    const seen = new Set();
    const attendees = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
      if (!name || mine.has(name.toLowerCase()) || /^(me|self|you)$/i.test(name) || seen.has(name)) continue;
      seen.add(name);
      if (!name.includes('@') && attendees.length < 6) attendees.push(name.slice(0, 80));
    }
    return { attendees, attendeeCount: seen.size };
  }

  function inviteeNames(list, self) {
    return invitees(list, self).attendees;
  }

  return { inviteeNames, invitees };
});
