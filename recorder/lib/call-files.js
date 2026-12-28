'use strict';

/**
 * Everything written into a call's folder once its recording has ended. It runs in the call thread
 * (call-thread.js), or on the main thread when no thread can start.
 *
 * Each step is told which call it is for: { id, source, session, started }. source is the identity its
 * folder had; session and started are null when its record has none. When the call is really gone, or
 * another recording is in its folder, a step writes nothing and answers false. In every other case where it can't do its work it throws, and
 * can be tried again: a file that is held, or that can't be found for a moment, is never taken for a
 * missing or an empty one. Trying again never does a part twice.
 */

const fs = require('node:fs');
const path = require('node:path');
const Gate = require('./meeting-guard');
const Info = require('./meeting-info');
const Claim = require('./recording-owner');
const { addRow } = require('./meeting-index');
const lock = require('./meeting-lock');
const { readText, missingFor } = require('./file-id');
const P = require('./paths');
const store = require('./store');
const { CallLog, turn } = require('./call-log');
const Marks = require('./call-marks');
const T = require('./transcript');
const md = require('./export-md');
const { computeMetrics, mutedSpansFrom } = require('./coach');

const EVENTS = 'events.jsonl';
const { O_APPEND, O_WRONLY, O_NOFOLLOW = 0 } = fs.constants;
const LOG_FLAGS = O_APPEND | O_WRONLY | O_NOFOLLOW; // never makes one

/** What the system answered while a file was in the way, as something to try again. */
function busy(error) {
  if (error.code === 'EBUSY' || !(error.syscall || ['ENOENT', 'ESTALE'].includes(error.code))) return error;
  return Object.assign(new Error('The call is held: ' + error.message, { cause: error }), { code: 'EBUSY', system: error.code });
}

const refuse = message => { throw Object.assign(new Error(message), { code: 'EINVAL' }); };
const wait = message => { throw Object.assign(new Error(message), { code: 'EBUSY' }); };

let notes = []; // for the app's log: no names, no words
function note(text, detail) {
  if (!notes.some(one => one.text === text)) notes.push({ text, detail });
}

/** The answer of a step: false when it is another call, or when this one is really gone. job.tell: says which. */
function answerOf(job, run) {
  try { return run(); }
  catch (error) {
    if (error.code === 'EANOTHER') return job.tell ? { another: true } : false;
    if (error.code === 'ENOENT' && Gate.gone(job.id)) return false;
    throw busy(error);
  }
}

const numbers = new Map(); // call -> another number its folder got while it is the same call
/** Runs a step on the call, under its lock. settled: something is deleted or marked as done once it answers. */
function onCall(job, run, { person, settled } = {}) {
  return answerOf(job, () => Gate.withMutation(job.id, c => {
    if (c.steady && job.source && c.source !== job.source && numbers.get(job.id) !== c.source) {
      numbers.set(job.id, c.source);
      note('a call\'s folder has another number than before');
    }
    const answer = run(c, Info.read(path.join(c.dir, 'info.json')));
    if (settled) Gate.settle(c);
    return answer;
  }, { ...job, person }));
}

// ------------------------------------------------------------------ files

const SPOKEN = /^\*\*\[([\d:]+)\] .*?:\*\* /gm;
/** The spoken lines a transcript has, and the second of the last one. */
function spokenIn(text) {
  const clocks = [...(text ?? '').matchAll(SPOKEN)].map(found => found[1].split(':').reduce((sum, part) => sum * 60 + Number(part), 0));
  return { lines: clocks.length, lastSec: Math.max(0, ...clocks) };
}

const FROM_LOG = new Set(['transcript.md', 'metrics.md', 'coach-review.md']);
/**
 * The one way a file of a call is written.
 * log: a file built from the log is only written when the log was there and read, and never when it has
 * fewer spoken lines than the transcript already has: nothing the app does makes a call shorter, so then
 * the log has lost some. The files stay as they are, and the step goes on. Answers whether it was written.
 * was: a file the person may have open is only written when it still is what the new text was made from.
 */
function put(c, name, text, { log, was } = {}) {
  if (FROM_LOG.has(name)) {
    if (!log) refuse(name + ' is only written from the log');
    if (log.text === null) wait('The log is missing');
    const had = spokenIn(textOf(c, 'transcript.md')).lines, has = log.lines.length;
    if (has < had) {
      note('a call\'s files were kept: its log has fewer lines than its transcript', { log: has, transcript: had });
      return false;
    }
  }
  if (name === 'summary.md' && was === undefined) refuse('summary.md is only written over the text it was made from');
  Gate.replace(c, path.join(c.dir, name), text, () => {
    if (was !== undefined && textOf(c, name) !== was) wait('The file was changed meanwhile');
  });
  return true;
}

function commit(c, base, next, options) {
  return Info.commit(path.join(c.dir, 'info.json'), next, { ...options, base, context: c });
}

function textOf(c, name) {
  return readText(path.join(c.dir, name));
}

/** A small file's value. null when it is missing or damaged, never because it is held. */
function jsonOf(c, name) {
  const text = textOf(c, name);
  try { return JSON.parse(text ?? 'null'); } catch { return null; }
}

/** The log. text is null when it is missing: that is never the same as a call without events. */
function logOf(c, info, more = []) {
  const text = textOf(c, EVENTS);
  const events = [];
  for (const line of (text ?? '').split('\n')) {
    try { if (line.trim()) events.push(JSON.parse(line)); } catch { /* cut short by a crash */ }
  }
  events.push(...more);
  const startedAt = Date.parse(info.started_at);
  // lines: with the ones nobody can say who spoke. They are read, and never counted for a side.
  return { text, events, segments: T.segmentsFrom(events, startedAt), lines: T.linesFrom(events, startedAt) };
}
/** For a change to a call that has ended: its log has to be there, and a new one is never started. */
function wholeLog(c, info, more) {
  const log = logOf(c, info, more);
  if (log.text === null) wait('The log is missing');
  return log;
}

let dataFolder = null; // this profile's
let logWaitMs;
const LOOKS = 5, EVENT_LOG_MS = 2000;
/** To finish a call: a log that is missing is looked for again and again first. After that its call is finished without it. */
function logToFinish(c, info) {
  const log = logOf(c, info);
  if (log.text !== null) return log;
  const missing = missingFor(path.join(c.dir, EVENTS));
  if (!missing || missing.looks < LOOKS || missing.ms < logWaitMs) wait('The log is missing');
  note('a call is finished without its log');
  return log;
}

/**
 * Adds lines to the log, as a step's last work on it. A last line cut short stays on a line of its own.
 * They are read back: a copy can take the log's name meanwhile, and then the step is tried again on that one.
 * Lines that can't be read back count as written, so they are never there twice.
 */
function addEvents(c, text, events) {
  const file = path.join(c.dir, EVENTS);
  let size;
  const lines = (text && !text.endsWith('\n') ? '\n' : '') + events.map(event => JSON.stringify(event) + '\n').join('');
  // Opened first, then checked: whatever comes into the folder's place meanwhile doesn't get them.
  const fd = fs.openSync(file, LOG_FLAGS);
  try {
    Gate.check(c);
    size = fs.fstatSync(fd).size;
    fs.writeFileSync(fd, lines, { flush: true });
  } catch (error) {
    // Refused after the lines were in: adding them again would double them.
    if (textOf(c, EVENTS) !== text + lines) throw error;
  } finally { fs.closeSync(fd); }
  const held = store.holdsLine(file, Buffer.from(lines), size);
  if (!held) wait('The log was replaced meanwhile');
  if (held === store.UNREAD) note('an event was written but could not be read back', { event: events[0].t });
}

/** Waits until the drive has all of a file. Windows asks for the right to write it. */
function onDrive(file) {
  const fd = fs.openSync(file, process.platform === 'win32' ? 'r+' : 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function transcript(info, lines, durationSec = Number(info.duration_sec) || 0) {
  return T.renderTranscriptMarkdown({ title: info.title, startedAt: Date.parse(info.started_at), durationSec, live: false }, lines);
}

/** transcript.md and metrics.md, always both and from the same lines. False when they were kept (put). settled: something is marked as done after them. */
function talk(c, info, log, { durationSec = Number(info.duration_sec) || 0, ended_at = info.ended_at, settled } = {}) {
  if (!put(c, 'transcript.md', transcript(info, log.lines, durationSec), { log })) return false;
  const startedAt = Date.parse(info.started_at), endedAt = Date.parse(ended_at) || startedAt + durationSec * 1000;
  const metrics = computeMetrics(log.segments, (endedAt - startedAt) / 1000, { mutedSpans: mutedSpansFrom(log.events, startedAt, endedAt) });
  const written = put(c, 'metrics.md', md.renderMetricsMarkdown({ title: info.title, startedAt, durationSec }, metrics), { log });
  if (settled) Gate.settle(c);
  return written;
}

// ------------------------------------------------------------------ the list

let hintFile = null;
const hintChanges = new Map(); // not saved yet
/** The calls whose row in index.md may still wait. Only a hint for the next launch: the mark in the call is the truth. Throws while it is held. */
function hinted() {
  let ids = [];
  const text = hintFile && readText(hintFile);
  try { ids = JSON.parse(text || 'null')?.ids; } catch { /* damaged: those rows wait until their call is next worked on */ }
  const all = new Set(Array.isArray(ids) ? ids.filter(P.isMeetingId) : []);
  for (const [id, on] of hintChanges) all[on ? 'add' : 'delete'](id);
  return [...all];
}
function hint(id, on) {
  if (!hintFile) return;
  hintChanges.set(id, on);
  saveHints();
}
function saveHints() {
  try {
    store.writeJson(hintFile, { ids: hinted() });
    hintChanges.clear();
  } catch { /* the next step tries again */ }
}

/** The call's row in index.md. */
function row(job) {
  const done = answerOf(job, () => addRow(job));
  if (done || Gate.gone(job.id)) hint(job.id, false);
  return done;
}

/** At launch: a row an earlier launch could not add. */
function waitingRow({ id }) {
  let source, info;
  try {
    source = Gate.look(id);
    info = Info.read(path.join(P.meetingsRoot(), id, 'info.json'));
  } catch (error) {
    if (!Gate.gone(id)) throw busy(error);
    hint(id, false);
    return false;
  }
  return row({ id, ...Info.caller(info), source });
}

// ------------------------------------------------------- finish and recover

const begun = new Set(); // calls this launch has started to finish: a try can fail after its record was saved
/** The files of a call that has ended, and the one record that says so. Everything is under one lock, so a crash leaves all of it to do again. settled: something is deleted once it answers.
 * placed: the drive is known to have the call's folder in the calls folder (recording-owner.js onDrive). */
function finishLocked(c, info, { ended, exported, page, log, settled, placed }) {
  begun.add(c.id);
  const startedAt = Date.parse(info.started_at);
  const durationSec = ended.duration_sec;
  const meta = { title: info.title, startedAt, durationSec, attendees: info.attendees || [], recordingPending: true };
  if (log.text !== null) talk(c, info, log, { durationSec, ended_at: ended.ended_at });
  if (textOf(c, 'summary.md') === null) put(c, 'summary.md', md.renderSummaryMarkdown(meta), { was: null });
  hint(c.id, true);
  const next = { ...info, ...ended, status: 'processing', index_pending: true };
  next.export ||= exported;
  if (page) next.page_pending ||= {};
  // The page and the summary are made from the log, so its last lines are on the drive too, "ended" with them.
  if (log.text !== null) onDrive(path.join(c.dir, EVENTS));
  Gate.settle(c);
  if (!placed) Gate.settle(c, c.root);
  // Written last: until the record says "processing", the next launch finishes this call from its events.
  const saved = commit(c, info, next);
  clearClaim(c, saved);
  if (settled) Gate.settle(c);
  begun.delete(c.id); // when anything before this fails, the next try still answers as the one that finished the call
  return { info: saved, speech: speechOf(log.segments) };
}

/** Held now: the call's row in the list comes next and tries again, and so does the next launch. */
function clearClaim(c, info) {
  try { Claim.clear(c, info); } catch { /* the call is saved all the same */ }
}

/** The call was finished before this step. When that was an earlier try of it, the answer is the same as that one's. */
function finishedBefore(c, info) {
  clearClaim(c, info);
  if (!begun.has(c.id)) return { info, already: true };
  const speech = speechOf(logOf(c, info).segments);
  begun.delete(c.id);
  return { info, speech };
}

function speechOf(segments) {
  const out = { me: 0, them: 0 };
  for (const s of segments) if (s.src === 'me' || s.src === 'them') out[s.src] += Math.max(0, s.end - s.start);
  return out;
}

/** After Stop. "ended" is in the log already. */
function finish(job) {
  return onCall(job, (c, info) => {
    if (info.status !== 'recording') return finishedBefore(c, info);
    const log = logToFinish(c, info);
    if (log.text !== null && !log.events.some(event => event?.t === 'ended')) refuse('The recording has not ended');
    return finishLocked(c, info, { ...job, log });
  });
}

/**
 * At launch: a call that nobody records any more is finished from its log. { held: true } while somebody
 * may; again: when to ask next, for a call of an earlier version that only has to rest.
 */
function recover(job) {
  return onCall(job, (c, info) => {
    const { over, claim, again } = Claim.leftBehind(c, info);
    if (!over) return again ? { held: true, again } : { held: true };
    c.claim = claim;
    sweepUp(c);
    if (info.status !== 'recording') {
      Gate.settle(c);
      Claim.dropProof(c.id);
      Marks.drop(dataFolder, c.id, info, path.join(c.dir, EVENTS));
      return finishedBefore(c, info);
    }
    let log = logToFinish(c, info);
    // It ended with a Stop whose last lines couldn't be written any more: what they said is added first.
    const left = log.text === null ? null : Marks.missing(dataFolder, { id: c.id, info, events: log.events });
    if (left) {
      addEvents(c, log.text, left);
      log = logToFinish(c, info);
      note('a call gets the end its log lacked', { marks: left.length - 1 });
    }
    const { text, events } = log;
    const startedAt = Date.parse(info.started_at);
    // The end an earlier try wrote for a crash has that try's time, not the recording's.
    const lastTs = events.reduce((t, e) => (Number.isFinite(e?.ts) && e.reason !== 'interrupted' && e.t !== 'quiet' ? Math.max(t, e.ts) : t),
      // A log that lost lines ends too early: the call lasted at least until the last line its transcript has.
      startedAt + spokenIn(textOf(c, 'transcript.md')).lastSec * 1000);
    // A stop that wrote its "ended" line before it was cut off keeps it: one "ended" per meeting.
    const last = events.findLast(e => e?.t === 'ended');
    const durationSec = last && Number.isFinite(Number(last.duration_sec)) ? Number(last.duration_sec) : Math.max(0, Math.round((lastTs - startedAt) / 1000));
    if (!last && text !== null) {
      const event = { ts: Date.now(), t: 'ended', reason: 'interrupted', duration_sec: durationSec };
      addEvents(c, text, [event]);
      events.push(event);
    }
    const done = finishLocked(c, info, { ...job, log, settled: true,
      ended: { ended_at: new Date(lastTs).toISOString(), duration_sec: durationSec } });
    Claim.dropProof(c.id);
    Marks.drop(dataFolder, c.id, info, path.join(c.dir, EVENTS));
    return done;
  });
}

// ------------------------------------------------------------- later changes

/** One more event. onlyIf: the outcome the record must still have for it to be true. once: not when the log has one of its kind. */
function event(job) {
  return onCall(job, (c, info) => {
    if (job.onlyIf && info.export?.status !== job.onlyIf) return true;
    const missing = missingFor(path.join(c.dir, EVENTS));
    if (missing?.looks >= LOOKS && missing.ms >= EVENT_LOG_MS) refuse('The log is gone'); // a person may wait for this. The line stays owed
    const log = wholeLog(c, info, [job.event]);
    if (job.once && log.text.includes(`"t":"${job.event.t}"`)) return true;
    if (job.event.t === 'transcript' && info.status !== 'recording') talk(c, info, log, { settled: true });
    addEvents(c, log.text, [job.event]); // last: until the line is in the log, all of this is done again
    return true;
  });
}

/** The first words of a call, and the lines its live transcript missed, read back from its recording. Lines that are there already are not added again. */
function fill(job) {
  return onCall(job, (c, info) => {
    const startedAt = Date.parse(info.started_at);
    const { text, events } = wholeLog(c, info);
    const gaps = T.missedLines(events, info, startedAt);
    const words = T.certainWords(job.words, events, startedAt);
    const missed = gaps ? T.gapLines(words, events, startedAt) : { lines: [] };
    const lines = [...T.headLines(words, events, startedAt), ...missed.lines];
    const keyOf = e => `${e.start}|${e.end}|${e.text}`;
    const had = new Set(events.filter(e => e?.filled).map(keyOf));
    const add = lines.filter(line => !had.has(keyOf(line)));
    // A tail without its newline is a line cut short. Refuse: the boundary is unknown.
    if (add.length && text && !text.endsWith('\n')) refuse('The log does not end at a line');
    if (add.length) addEvents(c, text, add);
    if (lines.length) {
      // What counts is what is in the file now.
      const now = wholeLog(c, info);
      const saved = new Set(now.events.filter(e => e?.filled).map(keyOf));
      if (!lines.every(line => saved.has(keyOf(line)))) refuse('The filled lines were not all saved');
      talk(c, info, now, { settled: true });
    }
    return { info: commit(c, info, { ...info, transcript_head: { at: new Date().toISOString(), lines: lines.length } }), lines: lines.length,
      missed: gaps ? { lines: missed.lines.length, unplaced: missed.unplaced, why: missed.why } : null };
  });
}

const storedAnswers = new Map(); // call -> the answer of a try that saved its record and then failed
/**
 * The lines VideoDB stored for one side and the app never got. status: what the record says about them from now on, 'read'
 * after the last side or 'failed'. Once it says so nothing is added any more: the recording's own words may be there by then.
 * whole: everything VideoDB has. none: it has nothing, though it sent lines during the call.
 */
function stored(job) {
  const done = onCall(job, (c, info) => {
    if (info.stored_lines?.status !== 'pending') return storedAnswers.get(c.id) ?? { added: 0 };
    const { side, status, before = 0 } = job;
    const add = [];
    let had = 0, leftOut = 0, none = false; // had: added by an earlier try of this step
    const log = side ? wholeLog(c, info) : logOf(c, info);
    const { text, events, segments } = log;
    if (side) {
      const startedAt = Date.parse(info.started_at);
      const ended = Date.parse(info.ended_at);
      const known = new T.LineSet();
      for (const line of segments) known.add(line.src, line.text, line.start);
      const out = T.mustStayOut(events, side, job.edgeMs);
      for (const line of job.lines) {
        const start = Math.max(0, (line.start - startedAt) / 1000);
        if (known.has(side, line.text, start)) {
          if (events.some(e => e?.backfill && e.src === side && e.start === line.start && e.text === line.text && e.ts >= ended)) had += 1;
          continue;
        }
        if (out(line)) {
          leftOut += 1;
          continue;
        }
        known.add(side, line.text, start);
        add.push({ t: 'transcript', ts: Date.now(), src: side, text: line.text, start: line.start, end: line.end, backfill: true });
      }
      none = job.whole && !job.lines.length && events.some(e => e?.t === 'transcript' && e.src === side);
    }
    // Also for lines that are in the log already: an earlier version could end between the log and the files made from it.
    const now = add.length ? wholeLog(c, info, add) : log;
    if (now.text !== null && now.events.some(e => e?.backfill)) talk(c, info, now, { settled: true });
    if (add.length) addEvents(c, text, add); // last: until the lines are in the log, all of this is done again
    const answer = { added: had + add.length, leftOut, none };
    if (!status || none) return answer;
    storedAnswers.set(c.id, answer);
    commit(c, info, { ...info, stored_lines: { status, ...(status === 'read' ? { lines: before + had + add.length } : {}), at: new Date().toISOString() } });
    return answer;
  });
  storedAnswers.delete(job.id);
  return done;
}

/** A change to the record worked out from base: only what it changed is put on top of the record as it is now. */
function change(job) {
  return onCall(job, (c, info) => {
    const base = Info.restore(job.base, job.source);
    const { requires, strict, intent } = job;
    return { info: commit(c, base, job.next, { requires, strict, intent }) };
  });
}

/** A name the person gave a call. Once it has ended, the video and the page follow. */
function rename(job) {
  return onCall(job, (c, info) => {
    const ended = info.status !== 'recording';
    if (ended && !info.ended_at) return false;
    const { title, titleRevision, pageEdit } = job;
    const follow = ended && !job.deleting; // what the video and the page are told
    const next = { ...info, title, title_source: 'given', title_revision: titleRevision };
    const video = info.export?.video_id || info.label?.video_id;
    if (video && follow) next.video_title_pending = video;
    const page = follow && !info.page_removed && Boolean(info.shared_page || info.page_pending);
    if (page) {
      // Same playback step, new title. An earlier PATCH can acknowledge only its own edit.
      next.page_title_edit = pageEdit;
      next.page_pending = info.page_pending || {};
    }
    return { info: commit(c, info, next), video: follow && video ? video : null, page };
  }, { person: true });
}

/** A name written from the transcript, while the call still has the one it replaces. */
function autoTitle(job) {
  return onCall(job, (c, info) => {
    const log = wholeLog(c, info);
    const titled = title => put(c, 'transcript.md', transcript({ ...info, title }, log.lines), { log });
    if (job.titleRevision && info.title_revision === job.titleRevision) return { info }; // saved by an earlier try
    if (info.title !== job.was || info.title_source !== job.wasSource) {
      // The person named it between two tries: the transcript goes back to their name.
      if (info.title !== job.title && textOf(c, 'transcript.md')?.startsWith('# Transcript: ' + job.title + '\n')) titled(info.title);
      return false;
    }
    titled(job.title);
    Gate.settle(c);
    // Last: until the record has the new title, all of this is done again.
    return { info: commit(c, info, { ...info, title: job.title, title_was: info.title, title_source: 'ai', title_revision: job.titleRevision }) };
  });
}

/** A summary or review that a launch may write: none yet, one being written, or one that Quit or a crash cut short. */
function unfinished(state) {
  return !state || state.status === 'pending' || (state.status === 'failed' && state.reason === 'interrupted');
}

/** The state that a new one must not take the place of. keep: 'ready' for a finished one, 'repair' (a launch's own work) for any that isn't unfinished. */
function keptState(c, name, keep) {
  const now = keep && jsonOf(c, name);
  return now && (now.status === 'ready' || (keep === 'repair' && !unfinished(now))) ? now : null;
}

/** One of the call's small state files: summary.json, coach.json, delivery-tokens.json. { kept } when the one there stays. */
const STATES = new Set(['summary.json', 'coach.json', 'delivery-tokens.json']);
function state(job) {
  if (!STATES.has(job.name)) refuse('Not a state file: ' + job.name);
  return onCall(job, c => {
    const text = JSON.stringify(job.value, null, 2) + '\n';
    if (job.keep && textOf(c, job.name) === text) return true; // written by an earlier try
    const kept = keptState(c, job.name, job.keep);
    if (kept) return { kept };
    put(c, job.name, text);
    return true;
  }, { settled: true });
}

/** An action item ticked, or not any more, on the call's page. */
function tick(job) {
  return onCall(job, c => {
    const D = require('./app-data');
    const { ticks, ...answer } = D.ticksWith(jsonOf(c, 'summary.json'), jsonOf(c, D.ACTIONS_JSON), job.item, job.done);
    if (ticks) put(c, D.ACTIONS_JSON, JSON.stringify(ticks, null, 2) + '\n');
    return answer;
  });
}

// Only Call.md's own Recording line is replaced: one that a person wrote stays.
const WAITING_LINE = /^\*\*Recording:\*\* being prepared on VideoDB[ \t]*$/m;
const OWN_LINE = /^\*\*Recording:\*\* (?:being prepared on VideoDB|\[Watch the recording\]\([^)\r\n]*\))[ \t]*$/m;
/** The recording's link in summary.md. repair: a later launch writes it, and a link that is there stays. */
function link(job) {
  return onCall(job, c => {
    const text = textOf(c, 'summary.md');
    if (!text) return true;
    const line = `**Recording:** [Watch the recording](${job.url})`;
    const next = /^\*\*Recording:\*\*/m.test(text)
      ? text.replace(job.repair ? WAITING_LINE : OWN_LINE, () => line)
      : text.replace(/^(\*\*Duration:\*\*.*)$/m, (duration) => `${duration}\n${line}`);
    if (next !== text) put(c, 'summary.md', next, { was: text });
    return true;
  }, { settled: true });
}

/** The written summary, under the person's own text. { kept: true } when summary.md is theirs, { saved } when another summary was finished first. */
function summary(job) {
  const SUMMARY = require('./summary-ai');
  return onCall(job, (c, info) => {
    const saved = keptState(c, SUMMARY.SUMMARY_JSON, job.keep);
    if (saved) return { saved };
    const generated = SUMMARY.summaryMarkdown({ title: info.title, startedAt: Date.parse(info.started_at), durationSec: info.duration_sec, attendees: info.attendees,
      playerUrl: info.export?.player_url, recordingPending: info.export?.status !== 'ready' }, job.summary);
    const was = textOf(c, 'summary.md'), text = was ?? '';
    const merged = SUMMARY.mergeSummaryMarkdown(text, generated);
    if (merged === null) {
      const hash = SUMMARY.summaryBodyHash(generated);
      return SUMMARY.summaryBodyHash(text) === hash ? { hash } : { kept: true }; // the same: written by an earlier try
    }
    put(c, 'summary.md', merged, { was });
    return { hash: SUMMARY.summaryBodyHash(merged) };
  }, { settled: true });
}

/** What the person's own assistant wrote for summary.md: the sections, under the header lines that are there now. */
function recap(job) {
  return onCall(job, (c, info) => {
    if (info.status === 'recording') refuse('The call is still being recorded');
    const was = textOf(c, 'summary.md');
    const header = was?.split(/^## /m)[0] ?? md.renderSummaryMarkdown({ title: info.title, startedAt: Date.parse(info.started_at), durationSec: info.duration_sec, attendees: info.attendees || [],
      playerUrl: info.export?.player_url, recordingPending: info.export?.status !== 'ready' }).split(/^## /m)[0];
    put(c, 'summary.md', `${header.trimEnd()}\n\n${job.text.trim()}\n`, { was });
    return true;
  }, { settled: true });
}

/** coach-review.md, from what the folder says now. Without the log the one that is there stays, and the call still opens. */
function review(job) {
  const R = require('./review');
  return onCall(job, (c, info) => {
    const log = logOf(c, info);
    if (log.text === null) return { md: textOf(c, 'coach-review.md') === null ? null : path.join(P.meetingDir(null, c.id), 'coach-review.md'), title: info.title, written: false };
    // A file beside the log that can't be read at all is left out. One that is only held is waited for.
    const read = file => {
      if (path.basename(file) === EVENTS) return log.text;
      try { return readText(file); }
      catch (error) { if (error.code === 'ENOENT' || store.TRANSIENT_IO.has(error.code)) throw error; return null; }
    };
    const { name, text, model } = R.reviewFile(c.dir, { ...job.options, info: job.info ?? info, read });
    const written = put(c, name, text, { log });
    return { md: path.join(P.meetingDir(null, c.id), name), title: model.title, written };
  }, { settled: true });
}

function sweepUp(c) {
  if (!Gate.sweepStages(c.id)) note('a damaged unfinished save was left in the calls folder');
}
/** What a crash or a refused clean-up left beside the call's files. Not while the call is recorded: then `recover` does it. */
function sweep(job) {
  return onCall(job, (c, info) => {
    if (info.status === 'recording') return true;
    sweepUp(c);
    Claim.clear(c, info);
    return true;
  });
}

let writing = null; // the log of the call being recorded, in the one thread that writes it
/** A turn of the live thread (live-saves.js). log: comes with the first one, and when the call goes on in another folder. */
function live({ log, ...job }) {
  if (log) writing = CallLog.over(log);
  return turn(writing, job);
}

const STEPS = { finish, recover, row, waitingRow, event, fill, stored, change, rename, autoTitle, state, tick, link, summary, recap, review, sweep };

/** Asks what only the system can say, before a step and outside every lock. What can't be asked now stays unknown. */
async function prepare(job) {
  await Gate.investigate(job.id);
  const owner = Claim.ownerOf(path.join(P.meetingsRoot(), job.id));
  if (owner) await lock.investigate(owner);
}

function step(name, job) {
  if (!Object.hasOwn(STEPS, name)) refuse('Unknown call step: ' + name);
  if (hintChanges.size) saveHints();
  return STEPS[name](job);
}

/** dataDir: this profile's data folder. waitMs: how long a missing log is looked for (tests). */
function useData(dataDir, waitMs = 20000) {
  logWaitMs = waitMs;
  dataFolder = dataDir;
  hintFile = path.join(dataDir, 'index-pending.json');
  hintChanges.clear();
  Claim.useProofs(dataDir);
}

/** What the steps so far have to say in the app's log. */
function takeNotes() {
  const taken = notes;
  notes = [];
  return taken;
}

module.exports = { live, unfinished, note, takeNotes, step, prepare, useData, waiting: hinted, STEPS: Object.keys(STEPS) };
