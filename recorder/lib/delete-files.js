'use strict';

/**
 * The files of a call that Delete may remove: exactly those in its folder at the click, each with a stamp.
 * A file that was added or changed after that has another stamp, or is not on the list, and stays.
 */

const fs = require('node:fs');
const path = require('node:path');
const { stat, identify, isOrdinary } = require('./file-id');
const { digest, MARKER, RECORDING } = require('./meeting-guard');

const LOG = 'events.jsonl';
const LOG_RESTS_MS = 4 * 60 * 60 * 1000; // as long as file safety waits before it finishes a call without a claim
const FILE_RESTS_MS = 10 * 60 * 1000;
const LOCK_RESTS_MS = 10 * 60 * 1000; // a page request takes far less; another computer can hold a lock in a synced folder
const NUMBER_COUNTS_MS = 24 * 60 * 60 * 1000; // after that another program may have got a dead holder's process number
const SAVE_MS = 60_000; // far longer than a save takes

const TEMP = /^\.callmd-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/; // store.js
const PAGE_LOCK = /^\.page-(?:ack|post|delete-[0-9a-f]+|stage-[0-9a-f]+)\.lock$/; // pages.js
const HOLDER = /^([1-9]\d*)-[0-9a-f-]{36}$/;

/** What the system puts in a folder by itself. It says nothing about the call, and goes with its folder. */
const SYSTEM = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
/** Every name that this or an earlier version, or the recap skill, writes in a call's folder. Any other file is the person's own. */
const WRITTEN = new Set(['info.json', LOG, 'transcript.md', 'summary.md', 'summary.json', 'summary-versions.json', 'actions.json', 'metrics.md', 'coach-review.md',
  'coach.json', 'delivery-tokens.json', 'page-ack.json']);
const PAGE_FILE = /^\.page-(?:reply|removed)-[0-9a-f][0-9a-f-]*\.json$/; // pages.js

const refused = (reason, why) => Object.assign(new Error('Delete refused: ' + why), { code: 'EREFUSED', reason, why });

/** An identity without its drive's number, which a Mac can give out anew at every start. It holds within one calls folder. */
const lasting = identity => identity.slice(identity.indexOf(':') + 1);
/** One file, as it is now. Its place and content can't change without changing this. */
function stampOf(s) {
  return [lasting(identify(s)), s.size, s.mtimeNs, s.ctimeNs].join(':');
}

const since = (at, now) => (at > now ? 0 : now - Number(at)); // a time in the future says nothing

/**
 * A lock of a page request: a folder, empty or with its holder's folder in it. Its holder's name, '' for an empty
 * one, or null while it may be alive.
 */
function deadPageLock(dir, now) {
  const names = fs.readdirSync(dir), [holder = ''] = names;
  const pid = Number(HOLDER.exec(holder)?.[1]);
  if (names.length > 1 || (holder && !pid)) return null;
  const s = holder && stat(path.join(dir, holder));
  if (holder && (!s?.isDirectory() || fs.readdirSync(path.join(dir, holder)).length)) return null;
  const age = Math.min(...[stat(dir), s].filter(Boolean).map(one => since(one.mtimeMs, now)));
  if (age < LOCK_RESTS_MS) return null;
  if (holder && age < NUMBER_COUNTS_MS) try { process.kill(pid, 0); return null; } catch (error) { if (error.code !== 'ESRCH') return null; }
  return holder;
}

/**
 * What is in the call's folder: { files: [[name, stamp]], left: [name] }. left is what a crash left of a save or a
 * request, whose maker is gone: it is cleared under the call's lock before the list counts, in this order. Changes nothing.
 * own: this profile recorded the call. Without that somebody else may still be writing it, so it has to rest: from
 * its last change of content, and ten minutes from any change, as when a synced folder has just delivered a file.
 * Throws EREFUSED for everything it can't tell.
 */
function look(dir, id, { own, now = Date.now(), claimed = false }) {
  const save = '.callmd-save-' + digest(id) + '-'; // meeting-guard.js
  const files = [], left = [];
  for (const name of fs.readdirSync(dir)) {
    if (name === MARKER) throw refused('busy', 'marker');
    const s = stat(path.join(dir, name));
    if (!s) throw refused('busy', 'changing'); // it went away just now
    if (SYSTEM.has(name)) {
      if (!isOrdinary(s)) throw refused('failed', 'linked');
      continue;
    }
    const age = since(s.mtimeMs, now);
    if (!own && since(s.ctimeMs, now) < FILE_RESTS_MS) throw refused('busy', 'changed lately');
    if (!own && age < (name === LOG ? LOG_RESTS_MS : FILE_RESTS_MS)) throw refused('busy', 'changed lately');
    if (s.isDirectory()) {
      if (!PAGE_LOCK.test(name)) throw refused('failed', 'folder');
      const holder = deadPageLock(path.join(dir, name), now);
      if (holder === null) throw refused('busy', 'page request');
      left.push(...(holder ? [name + '/' + holder] : []), name);
    } else if (!isOrdinary(s)) throw refused('failed', 'linked');
    else if (name === RECORDING) {
      if (!claimed) throw refused('busy', 'claim');
      left.push(name);
    } else if (name.startsWith(save) || TEMP.test(name)) {
      if (age < SAVE_MS) throw refused('busy', 'saving');
      left.push(name);
    } else if (name.startsWith('.callmd-')) throw refused('failed', 'unknown leftover');
    else if (!WRITTEN.has(name) && !PAGE_FILE.test(name)) throw refused('files', 'own file'); // until the dialog can say it goes too
    else files.push([name, stampOf(s)]);
  }
  if (!files.some(([name]) => name === 'info.json')) throw refused('busy', 'record');
  return { files, left };
}

/** The names in a call's folder, without the marker and what the system puts there. */
const namesIn = dir => fs.readdirSync(dir).filter(name => name !== MARKER && !SYSTEM.has(name));

/**
 * The files that are in the folder of a call that is aside, for a Delete the person tries again. Throws while one of
 * them was changed in the last minute, and for everything that isn't an ordinary file with a name this app writes or
 * that was on the list before.
 */
function lookAgain(dir, before, now = Date.now()) {
  const known = new Set(before.map(([name]) => name));
  return namesIn(dir).map(name => {
    const s = stat(path.join(dir, name));
    if (!s) throw refused('busy', 'changing');
    if (!isOrdinary(s)) throw refused('failed', 'linked');
    if (!known.has(name) && !WRITTEN.has(name) && !PAGE_FILE.test(name)) throw refused('files', 'own file');
    if (Math.min(since(s.mtimeMs, now), since(s.ctimeMs, now)) < SAVE_MS) throw refused('busy', 'changed lately');
    return [name, stampOf(s)];
  });
}

/**
 * Whether the folder still holds what the list says. Every file in it has to be on the list with its stamp.
 * partly: some may be gone already, because an earlier try removed them; info.json goes last.
 */
function matches(dir, files, { partly = false } = {}) {
  const listed = new Map(files);
  const names = namesIn(dir);
  if (!partly && names.length !== listed.size) return false;
  if (partly && names.length && listed.has('info.json') && !names.includes('info.json')) return false;
  return names.every(name => {
    const s = listed.has(name) && stat(path.join(dir, name));
    return Boolean(s && isOrdinary(s) && stampOf(s) === listed.get(name));
  });
}

module.exports = { look, lookAgain, namesIn, matches, SYSTEM, lasting, stampOf, refused, LOG_RESTS_MS, FILE_RESTS_MS, SAVE_MS };
