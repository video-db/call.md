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
const SAVE_MS = 60_000; // far longer than a save takes

const TEMP = /^\.callmd-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/; // store.js
const PAGE_LOCK = /^\.page-(?:ack|post|delete-[0-9a-f]+|stage-[0-9a-f]+)\.lock$/; // pages.js
const HOLDER = /^([1-9]\d*)-[0-9a-f-]{36}$/;

const refused = (reason, why) => Object.assign(new Error('Delete refused: ' + why), { code: 'EREFUSED', reason, why });

/** An identity without its drive's number, which a Mac can give out anew at every start. It holds within one calls folder. */
const lasting = identity => identity.slice(identity.indexOf(':') + 1);
/** One file, as it is now. Its place and content can't change without changing this. */
function stampOf(s) {
  return [lasting(identify(s)), s.size, s.mtimeNs, s.ctimeNs].join(':');
}

/** A lock of a page request: a folder, empty or with its holder's folder in it. Whether its holder is dead. */
function deadPageLock(dir, age) {
  const names = fs.readdirSync(dir);
  if (!names.length) return age > SAVE_MS;
  const pid = names.length === 1 && Number(HOLDER.exec(names[0])?.[1]);
  if (!pid || !stat(path.join(dir, names[0]))?.isDirectory() || fs.readdirSync(path.join(dir, names[0])).length) return false;
  try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH'; }
  return false;
}

/**
 * What is in the call's folder: { files: [[name, stamp]], left: [name] }. left is what a crash left of a save or a
 * request, whose maker is gone: it is cleared under the call's lock before the list counts. Changes nothing.
 * own: this profile recorded the call. Without that somebody else may still be writing it, so it has to rest.
 * Throws EREFUSED for everything it can't tell.
 */
function look(dir, id, { own, now = Date.now(), claimed = false }) {
  const save = '.callmd-save-' + digest(id) + '-'; // meeting-guard.js
  const files = [], left = [];
  for (const name of fs.readdirSync(dir)) {
    if (name === MARKER) throw refused('busy', 'marker');
    const s = stat(path.join(dir, name));
    if (!s) throw refused('busy', 'changing'); // it went away just now
    const changed = Number(s.mtimeMs), age = changed > now ? 0 : now - changed; // a time in the future says nothing
    if (!own && age < (name === LOG ? LOG_RESTS_MS : FILE_RESTS_MS)) throw refused('busy', 'changed lately');
    if (s.isDirectory()) {
      if (!PAGE_LOCK.test(name)) throw refused('failed', 'folder');
      if (!deadPageLock(path.join(dir, name), age)) throw refused('busy', 'page request');
      left.push(name);
    } else if (!isOrdinary(s)) throw refused('failed', 'linked');
    else if (name === RECORDING) {
      if (!claimed) throw refused('busy', 'claim');
      left.push(name);
    } else if (name.startsWith(save) || TEMP.test(name)) {
      if (age < SAVE_MS) throw refused('busy', 'saving');
      left.push(name);
    } else if (name.startsWith('.callmd-')) throw refused('failed', 'unknown leftover');
    else files.push([name, stampOf(s)]);
  }
  if (!files.some(([name]) => name === 'info.json')) throw refused('busy', 'record');
  return { files, left };
}

/**
 * Whether the folder still holds what the list says. Every file in it has to be on the list with its stamp.
 * partly: some may be gone already, because an earlier try removed them; info.json goes last.
 */
function matches(dir, files, { partly = false } = {}) {
  const listed = new Map(files);
  const names = fs.readdirSync(dir).filter(name => name !== MARKER);
  if (!partly && names.length !== listed.size) return false;
  if (partly && names.length && !names.includes('info.json')) return false;
  return names.every(name => {
    const s = listed.has(name) && stat(path.join(dir, name));
    return Boolean(s && isOrdinary(s) && stampOf(s) === listed.get(name));
  });
}

module.exports = { look, matches, lasting, stampOf, refused, LOG_RESTS_MS, FILE_RESTS_MS, SAVE_MS };
