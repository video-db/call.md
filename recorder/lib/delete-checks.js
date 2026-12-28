'use strict';

/**
 * The first step of a Delete, as far as this computer can answer it: whether the call may be deleted, and what
 * that would remove. It runs under the call's lock and changes nothing, neither here nor in VideoDB. Every "no"
 * and every "can't tell" refuses, with a reason from a fixed list and never a file's name or the system's words.
 *
 *   busy         recording, saving or processing, a request that isn't settled, or somebody may still write it
 *   other        another computer was recording it and its claim is still there
 *   waiting      the capture program still has a recording of it that VideoDB didn't get
 *   drive        a network drive, or one that can't move a folder without replacing another
 *   unmatched    its record doesn't name what was made in VideoDB
 *   signed_out   nobody is signed in, and something of the call is online
 *   account      another account is signed in than the call's
 *   no_access    VideoDB refused, or the account changed meanwhile
 *   unavailable  the disk module is missing or off
 *   files        the person's own files are in its folder
 *   gone         there is no such call
 *   failed       anything else
 */

const fs = require('node:fs');
const path = require('node:path');
const Gate = require('./meeting-guard');
const Info = require('./meeting-info');
const Claim = require('./recording-owner');
const P = require('./paths');
const lock = require('./meeting-lock');
const lookup = require('./system-lookup');
const { stat, realPath, readText } = require('./file-id');
const { look, lasting, refused } = require('./delete-files');
const { madeFor, whatIs } = require('./delete-media');
const { renameOwed } = require('./call-attempts');
const { everybody } = require('./speakers');
const { readJsonLines } = require('./store');

/** The mark a call gets from the profile that records it, or null when this profile can't be told from another one. */
function ownMark() {
  const { profile, folder } = lock.holder();
  return profile === '0' || folder === '0' ? null : profile + '.' + folder;
}

// ------------------------------------------------------------------ drives

const local = new Map(); // folder -> { dev, is }, as the system said right before the step
/**
 * Asks whether these folders are on this computer's own drives. Outside every lock, before the step. Windows says
 * it with the folder's real path, and on Linux the disk module's check only knows drives of the computer itself.
 */
async function askDrives(dirs) {
  if (process.platform !== 'darwin') return;
  for (const dir of dirs) {
    local.delete(dir);
    try {
      const { dev } = stat(dir);
      const at = /%\s+(\/.*)$/.exec((await lookup.ask('/bin/df', ['-P', dir])).split('\n').at(-1))?.[1];
      const lines = (await lookup.ask('/sbin/mount', [])).split('\n');
      local.set(dir, { dev, is: Boolean(at) && isLocal(lines, at) });
    } catch { /* not known: refused */ }
  }
}

/** Whether mount's own list calls the drive at this place a local one. */
function isLocal(lines, at) {
  const flags = lines.filter(line => line.includes(` on ${at} (`)).map(line => line.slice(line.lastIndexOf('(') + 1, -1).split(', '));
  return flags.length === 1 && flags[0].includes('local');
}

function onOwnDrive(dir) {
  if (process.platform === 'win32') return !dir.startsWith('\\\\');
  if (process.platform !== 'darwin') return true;
  const said = local.get(dir);
  return Boolean(said?.is && said.dev === stat(dir)?.dev);
}

/** Throws unless Delete is safe on the drives of the calls and of the journal. */
function drives(c, dataDir, disk) {
  if (!disk) throw refused('unavailable', 'no disk module');
  for (const dir of [c.root, dataDir]) {
    if (!onOwnDrive(dir)) throw refused('drive', 'not local');
    disk.volume(dir);
  }
}

// ------------------------------------------------------------------ the call

/**
 * Refuses while the call's folder holds a recording claim, also a dead one: a Delete never judges one. The sweep at
 * launch removes that of a finished call (call-files.js), with one try each time.
 */
function noClaim(c) {
  const text = Claim.read(c);
  if (text === null) return;
  let owner = null;
  try { owner = JSON.parse(text)?.owner; } catch { /* damaged: it says nothing about who records */ }
  const made = typeof owner === 'string' && lock.parse(owner);
  throw made && !lock.thisComputer(made) ? refused('other', 'claim') : refused('busy', 'claim');
}

const CLIP_WAITS_MS = 24 * 60 * 60 * 1000;
const map = value => {
  if (value === undefined || value === null) return [];
  if (typeof value !== 'object' || Array.isArray(value)) throw refused('busy', 'damaged reservation');
  return Object.values(value);
};
/** Requests that were sent, or may have been, and that nobody knows the end of. */
function unsettled(info, now) {
  const page = info.page_pending;
  if (page && (page.post_in_flight || page.patch_id || page.conflict || page.status === 'uncertain')) return 'page';
  if (map(info.label_attempts).length && [info.export?.video_id, info.label?.video_id].some(id => id && renameOwed(info, id))) return 'rename';
  // A lost direct clip is only a link into the recording. After a day it no longer holds up a Delete.
  if (map(info.direct_clip_attempts).some(clip => !(now - Date.parse(clip?.at) >= CLIP_WAITS_MS))) return 'clip';
  if (map(info.clip_receipts).length || map(info.clip_attempts).some(clip => clip?.rejected !== true || clip.reserved || clip.previous) ||
      (Array.isArray(info.clips) && info.clips.some(clip => clip?.status === 'rendering'))) return 'clip';
  return null;
}

/** Whether the call has ended and nothing is being made of it. */
function atRest(info) {
  if (!info.ended_at || info.status === 'recording') return false;
  const state = info.export?.status;
  return !['pending', 'starting'].includes(state) && (info.status !== 'processing' || ['ready', 'failed'].includes(state));
}

const given = value => typeof value === 'string' && value ? value : null;
/**
 * The account a Delete of this call works with. { owner, confirm }: confirm says that the record doesn't name it,
 * so VideoDB has to confirm the call's session for this account first. owner is null when nothing is online.
 */
function accountOf(info, account, made) {
  const session = given(info.capture_session_id), page = given(info.shared_page?.id);
  const online = Boolean(made.assets.length || made.jobs.length);
  if (!session && !online && !page) {
    // The app makes no such record. One that speaks of a file or a page, and not of whose they are, isn't "nothing online".
    if (made.sent || (!info.page_removed && (info.page_creation || info.page_pending?.post_id))) throw refused('unmatched', 'nothing is named');
    return { owner: null, confirm: false };
  }
  if (!account) throw refused('signed_out', 'signed out');
  const media = given(info.media_owner), pageOwner = given(info.page_owner);
  if ((media && media !== account) || (page && pageOwner !== account)) throw refused('account', 'another account');
  if ((session || online) && !given(info.collection_id)) throw refused('unmatched', 'no collection');
  if (!media && !session) throw refused('unmatched', 'no owner');
  return { owner: account, confirm: !media };
}

/**
 * job: { id, source, account }. source: the folder's identity in the list the person clicked in. account: who is
 * signed in, or null. Answers { refused, why } or what a Delete would work on: the call's identity, its files, what
 * VideoDB has to be asked about, and the words of its row.
 */
function check(job, tools) {
  try { return Gate.withDelete(job.id, c => judge(c, job, tools)); }
  catch (error) { return answerOf(error); }
}

/** The same under a lock that is held already. Throws instead of answering { refused }. */
function judge(c, job, { dataDir, disk, journal, now = Date.now() }) {
  if (journal.has(job.id) || c.target) throw refused('busy', 'delete under way');
  if (!c.source) throw refused('gone', 'no folder');
  if (job.source && c.source !== job.source) throw refused('failed', 'another folder');
  drives(c, dataDir, disk);
  const file = path.join(c.dir, 'info.json');
  const info = Info.read(file);
  if (info.meeting_id !== c.id) throw refused('failed', 'record of another call');
  if (!atRest(info)) throw refused('busy', 'not finished');
  noClaim(c);
  const open = unsettled(info, now);
  if (open) throw refused('busy', open);
  if (Object.hasOwn(info, 'media_pending')) throw refused('busy', 'media request');
  const made = madeFor(info);
  if (!made) throw refused('unmatched', 'media');
  const { owner, confirm } = accountOf(info, given(job.account), made);
  const mark = ownMark();
  const own = Boolean(mark && info.made_by === mark);
  const { files, left } = look(c.dir, c.id, { own, now });
  // Read after the list: the record that was judged is the one that is on it.
  if (fs.readFileSync(file, 'utf8') !== Info.base(info)) throw refused('busy', 'changing');
  return {
    id: c.id, root: lasting(Gate.fingerprint(c.root)), folder: lasting(c.source), session: given(info.capture_session_id), started: given(info.started_at),
    collection: given(info.collection_id), owner, confirm, page: given(info.shared_page?.id),
    assets: made.assets, jobs: made.jobs, sent: made.sent, file: made.file, files, left,
    row: rowOf(info, c.dir),
  };
}

/** What the Calls list shows of a call whose folder is aside. */
function rowOf(info, dir) {
  return { title: typeof info.title === 'string' ? info.title : 'Meeting', startedAt: Date.parse(info.started_at) || null,
    durationSec: Number.isFinite(info.duration_sec) ? info.duration_sec : null, app: given(info.screen?.app), what: whatIs(info),
    people: everybody(info, readJsonLines(path.join(dir, 'events.jsonl'))) };
}

/**
 * Throws when the record of any other call names one of these recordings or the page, as in a call that was copied.
 * Its text is searched, so a damaged record counts too. One that can't be read now is thrown: nobody can tell.
 */
function onlyHere(c, targets) {
  const names = targets.filter(Boolean).map(target => JSON.stringify(target));
  if (!names.length) return;
  for (const name of fs.readdirSync(c.root)) {
    if (name === c.id || !P.isMeetingId(name)) continue;
    const text = readText(path.join(c.root, name, 'info.json'));
    if (text !== null && names.some(target => text.includes(target))) throw refused('failed', 'named by another call');
  }
}

const REASONS = { EREFUSED: null, ENOTSUP: 'drive', ENOADDON: 'unavailable', ERECORDING: 'busy', EBUSY: 'busy', EPERM: 'busy', EACCES: 'busy', EAGAIN: 'busy' };
/** Every way it can end other than "yes". The system's own words stay here. */
function answerOf(error) {
  if (error.code === 'EREFUSED') return { refused: error.reason, why: error.why };
  return { refused: REASONS[error.code] ?? 'failed', why: Object.hasOwn(REASONS, error.code) ? 'cannot look now' : 'error' };
}

/** Before the step, outside every lock. */
async function prepare(dataDir) {
  let root;
  try { root = realPath(P.userPath(P.meetingsRoot())); } catch { return; } // no calls folder
  await askDrives([root, dataDir]);
}

module.exports = { check, judge, rowOf, onlyHere, answerOf, prepare, ownMark, isLocal, CLIP_WAITS_MS };
