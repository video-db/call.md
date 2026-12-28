'use strict';
/**
 * What Call.md knows of reminders.json beside the file itself (loadReminders and markHandled in main.js):
 *   - how long the file has been refused. For a moment another program holds it, and nothing may be written over it. Refused
 *     for REFUSED_MS it won't come back by itself (rights, a bad disk), and it counts as missing, or no reminder would ever
 *     show again. Once it can be read, it is read.
 *   - the reminders handled while they couldn't be saved, so that none of them shows again while the app runs.
 */
const REFUSED_MS = 3 * 60_000;
// The most that counts between two looks (checkReminders looks every 15 s): a longer gap is a sleep, not a refusal.
const LOOK_MS = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function createReminderMemory({ now = () => performance.now(), log = () => {} } = {}) {
  let refused = null; // { ms, at }: how long so far, and the last look
  let unsaved = null; // { handled, skippedAt }
  return {
    /** The file was refused at this look. True once that lasted so long that it counts as missing. */
    refused() {
      const at = now();
      const before = refused ? refused.ms : 0;
      const ms = before + (refused ? Math.min(at - refused.at, LOOK_MS) : 0);
      refused = { ms, at };
      if (ms >= REFUSED_MS && before < REFUSED_MS) log('warn', 'reminders.json has been refused for minutes: reminders go on without it');
      return ms >= REFUSED_MS;
    },
    /** The file could be read, or isn't there: the count starts again. */
    answered() {
      refused = null;
    },
    keep(doc) {
      if (!unsaved) log('warn', 'reminders.json could not be saved: what is handled is kept until the app quits');
      unsaved = { handled: doc.handled, skippedAt: doc.skippedAt };
    },
    saved() {
      unsaved = null;
    },
    /** What the file says, and what is only kept here. For the same reminder the file wins. */
    withUnsaved({ handled, skippedAt }) {
      if (!unsaved) return { handled, skippedAt };
      const recent = (entries) => Object.fromEntries(Object.entries(entries).filter(([, at]) => at > Date.now() - DAY_MS));
      return { handled: { ...recent(unsaved.handled), ...handled }, skippedAt: { ...recent(unsaved.skippedAt), ...skippedAt } };
    },
  };
}

module.exports = { createReminderMemory, REFUSED_MS, LOOK_MS };
