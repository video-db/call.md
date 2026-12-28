'use strict';

/**
 * The parts of a Delete on this computer: setting the call's folder aside, putting it back as long as nothing was
 * asked of VideoDB, and removing its files once everything online is gone. Each runs whole under the call's lock and
 * can be run again after a crash at any point. The journal says what may be done; the folder only has to agree.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: equal } = require('node:util');
const Gate = require('./meeting-guard');
const { stat, identify, absent, readText } = require('./file-id');
const { matches, lookAgain, namesIn, SYSTEM, lasting, refused } = require('./delete-files');
const { fail, flushNames } = require('./delete-disk');
const { judge, onlyHere } = require('./delete-checks');

const markerText = entry => JSON.stringify({ version: 1, generation: entry.generation });
/** Where the marker is written before it gets its name, so it is always whole. */
const markerStage = (c, entry) => path.join(c.root, '.callmd-marker-' + entry.generation + '.tmp');
const marked = (dir, entry) => readText(path.join(dir, Gate.MARKER)) === markerText(entry);

/** Where the call's folder is: 'here', 'aside', or null when neither name leads to it any more. */
function placeOf(c, entry) {
  if (c.source && lasting(c.source) === entry.folder) return 'here';
  return c.target && lasting(c.target) === entry.folder ? 'aside' : null;
}
/** Throws when another drive, or another calls folder, is in the place of the one the Delete began in. */
function sameRoot(c, entry) {
  if (lasting(Gate.fingerprint(c.root)) !== entry.root) fail('ESTALE');
}

// ------------------------------------------------------------------ aside

/**
 * Sets the call aside, after VideoDB has confirmed all of it. looked: what the check answered at the click.
 * assets: with those that finished work named since. Answers the journal's entry. On an error everything is put
 * back; when that isn't possible now, the error says { pending: true } and the next launch does it.
 */
function setAside(job, looked, assets, tools) {
  const { journal, disk } = tools;
  return Gate.withDelete(job.id, c => {
    const { left, ...now } = judge(c, job, tools);
    const { left: before, ...then } = looked;
    if (!equal(JSON.parse(JSON.stringify(now)), JSON.parse(JSON.stringify(then)))) throw refused('busy', 'changed since the click');
    onlyHere(c, [...assets, now.page]);
    clear(c, left);
    if (!matches(c.dir, now.files)) throw refused('busy', 'changing');
    const { id, root, folder, session, started, collection, owner, page, files, row } = now;
    let entry;
    try {
      entry = journal.begin({ id, root, folder, session, started, collection, owner, page, assets, files, row });
      mark(c, entry, disk);
      disk.move(c.dir, c.tombstone, c.source);
      return entry;
    } catch (error) {
      try {
        entry = journal.read(Gate.digest(id)); // it may be on the disk although begin() failed
        if (entry) undoLocked(look(c), entry, tools);
      } catch (cause) {
        throw Object.assign(new Error('The call could not be put back yet', { cause }), { code: 'EPENDING', pending: true });
      }
      throw error;
    }
  });
}

/** The places as they are now: a move under this lock has changed them. */
function look(c) {
  c.source = absent(c.dir) ? null : Gate.fingerprint(c.dir);
  c.target = absent(c.tombstone) ? null : Gate.fingerprint(c.tombstone);
  return c;
}

/** What a crash left of saves and requests, as the check found it. A folder goes only when nothing new is in it. */
function clear(c, left) {
  if (!Gate.sweepStages(c.id)) throw refused('failed', 'damaged leftover');
  for (const name of left) {
    const file = path.join(c.dir, name), s = stat(file);
    if (!s) continue; // the sweep had it
    if (!s.isDirectory()) fs.unlinkSync(file);
    else try { fs.rmdirSync(file); } catch { throw refused('busy', 'page request'); }
  }
}

function mark(c, entry, disk) {
  const stage = markerStage(c, entry);
  fs.writeFileSync(stage, markerText(entry), { flag: 'wx', mode: 0o600, flush: true });
  disk.move(stage, c.marker, identify(stat(stage)));
}

// -------------------------------------------------------------------- undo

/** Puts a call back that nothing was asked for. Answers true when no trace of the Delete is left. */
function undo(id, tools) {
  return Gate.withDelete(id, c => {
    const entry = tools.journal.read(c.key);
    if (entry) undoLocked(c, entry, tools);
    return true;
  });
}

function undoLocked(c, entry, { journal, disk }) {
  if (!['prepared', 'undoing'].includes(entry.phase)) fail('EINVAL');
  sameRoot(c, entry);
  if (entry.phase === 'prepared') entry = journal.save(entry, { phase: 'undoing' });
  if (placeOf(c, entry) === 'aside') {
    disk.move(c.tombstone, c.dir, c.target); // refused when the name is taken: then both stay
    look(c);
  } else if (c.target) fail('ESTALE'); // a folder that is aside and isn't the one of this Delete: nobody can tell
  // The marker names its Delete. Another one's stays.
  if (c.source && marked(c.dir, entry)) fs.unlinkSync(c.marker);
  fs.rmSync(markerStage(c, entry), { force: true });
  if (c.source) flushNames(c.dir);
  flushNames(c.root);
  journal.end(entry);
}

// ------------------------------------------------------------------- files

/**
 * A new list of the files, when the person tries a Delete again whose files changed after the click. Everything
 * online is gone by then. Never at a launch: a change nobody saw has to stop the Delete.
 */
function relist(id, { journal }) {
  return Gate.withDelete(id, c => {
    const entry = journal.read(c.key);
    if (!entry) return true;
    if (entry.phase !== 'files') fail('EINVAL');
    sameRoot(c, entry);
    if (placeOf(c, entry) !== 'aside') return true; // removeFiles says what that means
    if (matches(c.tombstone, entry.files, { partly: true })) return true;
    if (!marked(c.tombstone, entry)) fail('ESTALE');
    const files = lookAgain(c.tombstone, entry.files);
    if (Gate.fingerprint(c.tombstone) !== c.target) fail('ESTALE');
    journal.save(entry, { files });
    return true;
  });
}

/** index.md without this call's row. Other rows, text of the person's own and line ends stay as they are. */
function withoutRow(text, id) {
  return text.split(/(?<=\n)/).filter(line => {
    const links = line.startsWith('| ') ? [...line.matchAll(/\]\(([^)]*)\) \|/g)] : [];
    return links.at(-1)?.[1] !== id;
  }).join('');
}

/**
 * The end of a Delete: the listed files, the record last, then the row in index.md, the marker, the empty folder and
 * the journal. drop(entry): removes what this profile keeps elsewhere about the call, before the journal goes. The row
 * goes while the folder is still aside: until then no new call can have this name, so it can only be this one's. When
 * that folder is gone already, it goes unless a new call has the name.
 */
function removeFiles(id, tools, drop = () => {}) {
  const { journal } = tools;
  return Gate.withDelete(id, c => {
    const entry = journal.read(c.key);
    if (!entry) return true;
    if (entry.phase !== 'files') fail('EINVAL');
    sameRoot(c, entry);
    const place = placeOf(c, entry);
    if (place === 'here') fail('ESTALE'); // it was put back by hand: nothing in it is touched
    if (place === 'aside') {
      const dir = c.tombstone, names = () => namesIn(dir);
      // Without its marker only an empty folder is left of an earlier try.
      if (!marked(dir, entry) && (names().length || !absent(path.join(dir, Gate.MARKER)))) fail('ESTALE');
      if (!matches(dir, entry.files, { partly: true })) throw refused('failed', 'changed after the click');
      for (const name of names().sort((a, b) => Number(a === 'info.json') - Number(b === 'info.json'))) {
        if (Gate.fingerprint(dir) !== c.target || !matches(dir, entry.files, { partly: true })) throw refused('failed', 'changed after the click');
        fs.unlinkSync(path.join(dir, name));
      }
      if (names().length) fail('EBUSY'); // Windows keeps a name until the last program has closed the file
      if (!c.source) Gate.updateIndexLocked(c, text => withoutRow(text, id)); // an older version can have made a new call of this name
      fs.rmSync(path.join(dir, Gate.MARKER), { force: true });
      for (const name of SYSTEM) fs.rmSync(path.join(dir, name), { force: true }); // not a folder: that is refused
      fs.rmdirSync(dir);
      flushNames(c.root);
    } else if (c.target) fail('ESTALE'); // the folder that is aside isn't this Delete's
    else if (!c.source) Gate.updateIndexLocked(c, text => withoutRow(text, id));
    // A crash can have left an unfinished save of index.md, and after this nobody looks for it. It has only other calls'
    // rows, so one that can't go now doesn't hold up the end.
    try { Gate.sweepStages(id); } catch { /* it stays */ }
    drop(entry);
    journal.end(entry);
    return true;
  }, { index: true });
}

module.exports = { setAside, undo, relist, removeFiles, withoutRow };
