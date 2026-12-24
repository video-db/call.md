'use strict';

/**
 * Everything written into a call's folder once its recording has ended. It runs in the call thread
 * (call-thread.js), or on the main thread when no thread can start.
 *
 * Each step is told which call it is for: { id, source, session, started }. source is the call's
 * original folder. When the folder or the recording in it is another one by the time the step runs,
 * it writes nothing and answers false. A step throws while a file is held, and can be tried again.
 */

const fs = require('node:fs');
const path = require('node:path');
const Gate = require('./meeting-guard');
const Info = require('./meeting-info');
const Claim = require('./recording-owner');
const { addRow } = require('./meeting-index');
const { prepareStages } = require('./meeting-stage');
const lock = require('./meeting-lock');
const P = require('./paths');
const store = require('./store');
const T = require('./transcript');
const md = require('./export-md');
const { computeMetrics, mutedSpansFrom } = require('./coach');

const EVENTS = 'events.jsonl';

/** Whether a folder or a recording in it is gone, not only held. */
function replaced(error) {
  return error.code === 'ENOENT' || error.code === 'ESTALE';
}

function sameCall(job, info) {
  return (info.meeting_id == null || info.meeting_id === job.id) &&
    (job.session === undefined || (info.capture_session_id ?? null) === (job.session ?? null)) &&
    (job.started === undefined || info.started_at === job.started);
}

/** Runs a step on the original call, under its lock. */
function onCall(job, run) {
  if (!job.source) throw Object.assign(new Error('A call step needs its folder'), { code: 'EINVAL' });
  try {
    return Gate.withMutation(job.id, c => {
      const info = Info.read(path.join(c.dir, 'info.json'));
      return sameCall(job, info) ? run(c, info) : false;
    }, job.source);
  } catch (error) {
    if (replaced(error)) return false;
    throw error;
  }
}

function put(c, name, text) {
  Gate.replace(c, path.join(c.dir, name), text, () => Gate.check(c));
}

function commit(c, base, next, options) {
  return Info.commit(path.join(c.dir, 'info.json'), next, { ...options, base, context: c });
}

function textOf(c, name) {
  try { return fs.readFileSync(path.join(c.dir, name), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/** The events, read strictly: a log that is held is not an empty call. */
function eventsOf(c) {
  const text = textOf(c, EVENTS) ?? '';
  const events = [];
  for (const line of text.split('\n')) {
    try { if (line.trim()) events.push(JSON.parse(line)); } catch { /* cut short by a crash */ }
  }
  return { text, events };
}

/** Adds lines to the log. A last line cut short stays on a line of its own. */
function addEvents(c, text, events) {
  Gate.check(c);
  const file = path.join(c.dir, EVENTS);
  const lines = events.map(event => JSON.stringify(event) + '\n').join('');
  fs.appendFileSync(file, (text && !text.endsWith('\n') ? '\n' : '') + lines, { mode: store.FILE_MODE, flush: true });
}

function transcript(info, segments, durationSec = Number(info.duration_sec) || 0) {
  return T.renderTranscriptMarkdown({ title: info.title, startedAt: Date.parse(info.started_at), durationSec, live: false }, segments);
}

// ------------------------------------------------------------------ the list

let hintFile = null;
/** The calls whose row in index.md may still wait. Only a hint for the next launch: the mark in the call is the truth. */
function hinted() {
  const ids = hintFile && store.readJson(hintFile, null)?.ids;
  return Array.isArray(ids) ? ids.filter(P.isMeetingId) : [];
}
function hint(id, on) {
  if (!hintFile) return;
  const ids = hinted();
  if (ids.includes(id) === on) return;
  try { store.writeJson(hintFile, { ids: on ? [...ids, id] : ids.filter(other => other !== id) }); }
  catch { /* the row then waits until the call is next worked on */ }
}

/** The call's row in index.md. */
function row(job) {
  const done = addRow(job.id, job.source);
  hint(job.id, false);
  return done;
}

/** At launch: a row an earlier launch could not add. */
function waitingRow({ id }) {
  let source;
  try { source = lock.fingerprint(path.join(P.meetingsRoot(), id)); }
  catch (error) { if (!replaced(error)) throw error; hint(id, false); return false; }
  return row({ id, source });
}

// ------------------------------------------------------- finish and recover

/** The files of a call that has ended, and the one record that says so. Everything is under one lock, so a crash leaves all of it to do again. */
function finishLocked(c, info, { claim, ended, exported, page, text, events, endedAt }) {
  const startedAt = Date.parse(info.started_at);
  const durationSec = ended.duration_sec;
  const segments = T.segmentsFrom(events, startedAt);
  const metrics = computeMetrics(segments, (endedAt - startedAt) / 1000, { mutedSpans: mutedSpansFrom(events, startedAt, endedAt) });
  const meta = { title: info.title, startedAt, durationSec, attendees: info.attendees || [], recordingPending: true };
  put(c, 'transcript.md', transcript(info, segments, durationSec));
  put(c, 'metrics.md', md.renderMetricsMarkdown(meta, metrics));
  if (textOf(c, 'summary.md') === null) put(c, 'summary.md', md.renderSummaryMarkdown(meta));
  hint(c.id, true);
  const next = { ...info, ...ended, status: 'processing', index_pending: true };
  next.export ||= exported;
  if (page) next.page_pending ||= {};
  // Written last: until the record says "processing", the next launch finishes this call from its events.
  const saved = commit(c, info, next, claim && { validate: ctx => Claim.verify(ctx, claim) });
  if (claim) {
    try { Claim.release(c, claim); } catch { /* the next launch removes it: its call is finished */ }
  }
  return { info: saved, speech: speechOf(segments) };
}

function speechOf(segments) {
  const out = { me: 0, them: 0 };
  for (const s of segments) if (s.src === 'me' || s.src === 'them') out[s.src] += Math.max(0, s.end - s.start);
  return out;
}

/** After Stop. "ended" is in the log already. */
function finish(job) {
  return onCall(job, (c, info) => {
    if (info.status !== 'recording') return { info, already: true };
    Claim.verify(c, job.claim);
    const { events } = eventsOf(c);
    if (!events.some(event => event?.t === 'ended')) throw Object.assign(new Error('The recording has not ended'), { code: 'EINVAL' });
    return finishLocked(c, info, { ...job, events, endedAt: Date.parse(job.ended.ended_at) });
  });
}

/**
 * At launch: a call that nobody records any more is finished from its log. { held: true } while somebody
 * may; again: when to ask next, for a call of an earlier version that only has to rest.
 */
function recover(job) {
  return onCall(job, (c, info) => {
    const claim = Claim.leftBehind(c, info);
    if (claim === undefined) return Claim.read(c) === null ? { held: true, again: Claim.restLeft(c) } : { held: true };
    Gate.sweepStages(c.id, c.source);
    if (info.status !== 'recording') {
      if (claim) Claim.release(c, claim);
      Claim.dropProof(c.id);
      return { info, already: true };
    }
    const { text, events } = eventsOf(c);
    const startedAt = Date.parse(info.started_at);
    const lastTs = events.reduce((t, e) => (Number.isFinite(e?.ts) ? Math.max(t, e.ts) : t), startedAt);
    // A stop that wrote its "ended" line before it was cut off keeps it: one "ended" per meeting.
    const last = events.findLast(e => e?.t === 'ended');
    const durationSec = last && Number.isFinite(Number(last.duration_sec)) ? Number(last.duration_sec) : Math.max(0, Math.round((lastTs - startedAt) / 1000));
    if (!last) {
      const event = { ts: Date.now(), t: 'ended', reason: 'interrupted', duration_sec: durationSec };
      addEvents(c, text, [event]);
      events.push(event);
    }
    const done = finishLocked(c, info, { ...job, claim, events, endedAt: lastTs,
      ended: { ended_at: new Date(lastTs).toISOString(), duration_sec: durationSec } });
    Claim.dropProof(c.id);
    return done;
  });
}

// ------------------------------------------------------------- later changes

/** One more event. onlyIf: the outcome the record must still have for it to be true. */
function event(job) {
  return onCall(job, (c, info) => {
    if (job.onlyIf && info.export?.status !== job.onlyIf) return true;
    const { text, events } = eventsOf(c);
    addEvents(c, text, [job.event]);
    if (job.event.t === 'transcript' && info.status !== 'recording') {
      put(c, 'transcript.md', transcript(info, T.segmentsFrom([...events, job.event], Date.parse(info.started_at))));
    }
    return true;
  });
}

/** The first words of a call, read back from its recording. Lines that are there already are not added again. */
function fill(job) {
  return onCall(job, (c, info) => {
    const startedAt = Date.parse(info.started_at);
    const { text, events } = eventsOf(c);
    const lines = job.words ? T.headLines(job.words, events, startedAt) : [];
    const keyOf = e => `${e.start}|${e.end}|${e.text}`;
    const had = new Set(events.filter(e => e?.filled).map(keyOf));
    const add = lines.filter(line => !had.has(keyOf(line)));
    // A tail without its newline is a line cut short. Refuse: the boundary is unknown.
    if (add.length && text && !text.endsWith('\n')) throw Object.assign(new Error('The log does not end at a line'), { code: 'EINVAL' });
    if (add.length) addEvents(c, text, add);
    if (lines.length) {
      // What counts is what is in the file now.
      const now = eventsOf(c).events;
      const saved = new Set(now.filter(e => e?.filled).map(keyOf));
      if (!lines.every(line => saved.has(keyOf(line)))) throw Object.assign(new Error('The filled lines were not all saved'), { code: 'EINVAL' });
      const segments = T.segmentsFrom(now, startedAt);
      if (segments.length) put(c, 'transcript.md', transcript(info, segments));
    }
    return { info: commit(c, info, { ...info, transcript_head: { at: new Date().toISOString(), lines: lines.length } }), lines: lines.length };
  });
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
  });
}

/** A name written from the transcript, while the call still has the one it replaces. */
function autoTitle(job) {
  return onCall(job, (c, info) => {
    if (info.title !== job.was || info.title_source !== job.wasSource) return false;
    const { events } = eventsOf(c);
    const saved = commit(c, info, { ...info, title: job.title, title_was: info.title, title_source: 'ai', title_revision: job.titleRevision });
    put(c, 'transcript.md', transcript(saved, T.segmentsFrom(events, Date.parse(saved.started_at))));
    return { info: saved };
  });
}

/** One of the call's small state files: summary.json, coach.json, actions.json, delivery-tokens.json. */
const STATES = new Set(['summary.json', 'coach.json', 'actions.json', 'delivery-tokens.json']);
function state(job) {
  if (!STATES.has(job.name)) throw Object.assign(new Error('Not a state file: ' + job.name), { code: 'EINVAL' });
  return onCall(job, c => { put(c, job.name, JSON.stringify(job.value, null, 2) + '\n'); return true; });
}

/** The recording's link in summary.md. */
function link(job) {
  return onCall(job, c => {
    const text = textOf(c, 'summary.md');
    if (!text) return true;
    const line = `**Recording:** [Watch the recording](${job.url})`;
    const next = /^\*\*Recording:\*\*.*$/m.test(text)
      ? text.replace(/^\*\*Recording:\*\*.*$/m, () => line)
      : text.replace(/^(\*\*Duration:\*\*.*)$/m, (duration) => `${duration}\n${line}`);
    if (next !== text) put(c, 'summary.md', next);
    return true;
  });
}

/** The written summary, under the person's own text. { kept: true } when summary.md is theirs. */
function summary(job) {
  const SUMMARY = require('./summary-ai');
  return onCall(job, (c, info) => {
    const generated = SUMMARY.summaryMarkdown({ title: info.title, startedAt: Date.parse(info.started_at), durationSec: info.duration_sec, attendees: info.attendees,
      playerUrl: info.export?.player_url, recordingPending: info.export?.status !== 'ready' }, job.summary);
    const merged = SUMMARY.mergeSummaryMarkdown(textOf(c, 'summary.md') ?? '', generated);
    if (merged === null) return { kept: true };
    put(c, 'summary.md', merged);
    return { hash: SUMMARY.summaryBodyHash(merged) };
  });
}

/** coach-review.md, from what the folder says now. */
function review(job) {
  const R = require('./review');
  return onCall(job, (c, info) => {
    const { name, text, model } = R.reviewFile(c.dir, { ...job.options, info: job.info ?? info });
    put(c, name, text);
    return { md: path.join(P.meetingDir(null, c.id), name), model };
  });
}

/** What a crash left beside the call's files. */
function sweep(job) {
  return onCall(job, c => Gate.sweepStages(c.id, c.source));
}

const STEPS = { finish, recover, row, waitingRow, event, fill, change, rename, autoTitle, state, link, summary, review, sweep };

/** Asks what only the system can say, before a step and outside every lock. */
async function prepare(job) {
  let root;
  try { root = fs.realpathSync.native(P.userPath(P.meetingsRoot())); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  await prepareStages(root);
  await Gate.investigate(job.id);
  const owner = Claim.ownerOf(path.join(P.meetingsRoot(), job.id));
  if (owner) await lock.investigate(owner);
}

function step(name, job) {
  if (!Object.hasOwn(STEPS, name)) throw Object.assign(new Error('Unknown call step: ' + name), { code: 'EINVAL' });
  return STEPS[name](job);
}

/** dataDir: this profile's data folder. */
function useData(dataDir) {
  hintFile = path.join(dataDir, 'index-pending.json');
  Claim.useProofs(dataDir);
}

module.exports = { step, prepare, useData, waiting: hinted, STEPS: Object.keys(STEPS) };
