'use strict';

/**
 * The invitees a card may name: names only (an entry that is just an email address is left out), never the person
 * themselves (self: their own names and addresses, lower case), at most 6.
 */
function inviteeNames(list, self = []) {
  const mine = new Set((self || []).map((v) => String(v).trim().toLowerCase()).filter(Boolean));
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    if (!name || /^[^\s@]+@[^\s@]+$/.test(name) || mine.has(name.toLowerCase()) || /^(me|self|you)$/i.test(name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out.slice(0, 6);
}

module.exports = { inviteeNames };
