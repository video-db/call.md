'use strict';

/**
 * The steps of a Delete that work on the disk. They run in the call thread (call-thread.js), one at a time with every
 * write into a call, and only there: the main thread never loads the disk module. Main sends the first one once the
 * module has passed its trial (delete-module.js). job.module: { runtimeDir, digest } of the module that passed.
 */

const { isDeepStrictEqual: equal } = require('node:util');
const Native = require('./disk-native');
const Checks = require('./delete-checks');
const Steps = require('./delete-steps');
const { DeleteDisk, fail } = require('./delete-disk');
const { DeleteJournal } = require('./delete-journal');
const { DiskNote } = require('./disk-note');
const { digest } = require('./meeting-guard');

module.exports = function deleteSteps(gate, { dataDir, version, load = Native.load }) {
  const note = new DiskNote(dataDir, version);
  let opened = null;

  /** What a Delete works with. Loads the module at the first use. */
  function tools({ module: tried }) {
    if (opened) return opened;
    const found = gate.call(() => {
      try { return load({ runtimeDir: tried.runtimeDir, entering: sum => note.enter(sum) }); }
      finally { note.leave(); }
    });
    if (!found.disk || found.digest !== tried.digest) fail('ENOADDON', 'The disk module is not the one that was tried');
    const run = operation => gate.call(() => {
      note.enter(found.digest);
      try { return operation(); } finally { note.leave(); }
    });
    const disk = new DeleteDisk(found.disk, run);
    opened = { dataDir, disk, journal: new DeleteJournal(dataDir, disk) };
    return opened;
  }
  const entryOf = (job, { journal }) => journal.read(digest(job.id));

  const steps = {
    /** Every Delete that was begun, at launch: { entries, damaged }. damaged: keys of journals nobody may act on. */
    deleteList(job) {
      const { journal } = tools(job), entries = [], damaged = [];
      const keys = new Set(journal.keys());
      journal.sweepAll();
      for (const key of keys) {
        try { entries.push(journal.read(key)); }
        catch (error) { if (error.code !== 'EDAMAGED') throw error; damaged.push(key); }
      }
      return { entries: entries.filter(Boolean), damaged };
    },
    /** { refused, why }, or what the Delete would work on. */
    deleteCheck(job) {
      try { return Checks.check(job, tools(job)); } catch (error) { return Checks.answerOf(error); }
    },
    /** { entry }, { refused, why }, or { pending } when the call couldn't be put back yet. */
    deleteAside(job) {
      try { return { entry: Steps.setAside(job, job.looked, job.assets, tools(job)) }; }
      catch (error) { return error.pending ? { pending: true, entry: entryAfter(job) } : Checks.answerOf(error); }
    },
    /** The next state. number: the state it follows. */
    deleteSave(job) {
      const at = tools(job), entry = entryOf(job, at);
      if (!entry || entry.generation !== job.generation) fail('ESTALE');
      // The try before this one saved it, and only its answer was lost.
      if (entry.number === job.number + 1 && Object.entries(job.change).every(([name, value]) => equal(entry[name], value))) return entry;
      if (entry.number !== job.number) fail('ESTALE');
      return at.journal.save(entry, job.change);
    },
    deleteUndo: job => Steps.undo(job.id, tools(job)),
    deleteRelist: job => Steps.relist(job.id, tools(job)),
    deleteFiles: job => Steps.removeFiles(job.id, tools(job)),
  };
  const entryAfter = job => { try { return entryOf(job, tools(job)); } catch { return null; } };

  return {
    steps,
    /** Asks what only the system can say, outside every lock. */
    prepare: name => (['deleteCheck', 'deleteAside'].includes(name) ? Checks.prepare(dataDir) : null),
  };
};
