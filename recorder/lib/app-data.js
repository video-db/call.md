'use strict';

// Read-only models for the app window. Opening a list must not rewrite every call's exports.
const fs = require('fs');
const path = require('path');
const { shownPercent, shownEndsAt } = require('./progress-display');
const P = require('./paths');
const { hasPage } = require('./pages');
const { whatIs } = require('./delete-media');
const store = require('./store');
const R = require('./review');
const speakers = require('./speakers');
const Info = require('./meeting-info');
const { fingerprint } = require('./meeting-lock');
const detailCache = new Map();
const { summaryBodyHash, hasSummaryPlaceholder } = require('./summary-ai');

function callDir(dataDir, id) {
  if (!P.isMeetingId(id)) return null;
  const dir = P.meetingDir(dataDir, id);
  try {
    if (fs.realpathSync(dir) !== path.join(fs.realpathSync(P.meetingsRoot()), id)) return null;
    if (!fs.statSync(dir).isDirectory()) return null;
    return dir;
  } catch { return null; }
}

function callInfo(dataDir, id, read = store.readJson) {
  const dir = callDir(dataDir, id);
  const info = dir && read(path.join(dir, 'info.json'));
  return info && typeof info === 'object' ? { dir, info } : null;
}

/*
 * The Calls list, read off the main process's critical path: asynchronous file reads, and each call's row cached by
 * its info.json and events.jsonl stamps, so a refresh while recording only stats the files and rereads a call that changed.
 */
const rowCache = new Map(); // dir -> { key, row, pending }
const stampOf = async (file) => {
  try { const s = await fs.promises.stat(P.userPath(file)); return `${s.mtimeMs}:${s.ctimeMs}:${s.size}`; } catch { return '-'; }
};
async function readJsonAsync(file) {
  try { return JSON.parse(await fs.promises.readFile(P.userPath(file), 'utf8')); } catch { return null; }
}
async function readLinesAsync(file) {
  let text = '';
  try { text = await fs.promises.readFile(P.userPath(file), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { out.push(JSON.parse(line)); } catch { /* a half-written last line */ } }
  return out;
}
const folderProof = dir => { try { return fingerprint(P.userPath(dir)); } catch { return null; } };
async function callRow(dataDir, id) {
  const dir = callDir(dataDir, id);
  if (!dir) return null;
  const infoFile = path.join(dir, 'info.json');
  const eventsFile = path.join(dir, 'events.jsonl');
  const proof = folderProof(dir); // before the call is read: another one that takes its place has another
  const key = `${proof}|${await stampOf(infoFile)}|${await stampOf(eventsFile)}`;
  const cached = rowCache.get(dir);
  if (cached && cached.key === key) return cached;
  const info = await readJsonAsync(infoFile);
  let row = null;
  if (info && typeof info === 'object' && info.ended_at && info.status !== 'recording') {
    const exp = info.export || {};
    const startedAt = Date.parse(info.started_at);
    const ms = Date.parse(info.ended_at) - startedAt;
    const named = speakers.view(speakers.fromEvents(await readLinesAsync(eventsFile))).map(p => p.label);
    row = {
      ...(hasPage(info) && { hasPage: true }),
      id, title: typeof info.title === 'string' ? info.title : 'Meeting',
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
      durationSec: Number.isFinite(info.duration_sec) ? info.duration_sec : Number.isFinite(ms) && ms >= 0 ? ms / 1000 : null,
      state: exp.status === 'ready' ? 'ready' : exp.status === 'failed' ? 'failed' : exp.status === 'pending' || info.status === 'processing' ? 'processing' : 'none',
      people: [...new Set([...named, ...(Array.isArray(info.attendees) ? info.attendees : []).map(a => typeof a === 'string' ? a : a && (a.name || a.email)).filter(Boolean)])],
      app: info.screen && info.screen.app || null,
      // The number beside Processing, already decided (lib/progress-display.js): null unless this run is sending it.
      percent: exp.status === 'pending' ? shownPercent(exp.delivery, { saved: true }) : null,
    };
  }
  const page = info?.page_pending && {
    meeting_id: id, page_owner: info.page_owner, media_owner: info.media_owner, collection_id: info.collection_id,
    started_at: info.started_at, capture_session_id: info.capture_session_id, export: info.export,
    shared_page: info.shared_page, page_pending: info.page_pending, page_creation: info.page_creation, page_removed: info.page_removed,
  };
  const sessionId = info?.export?.status === 'pending' && info.export.stage === 'delivering' ? info.capture_session_id : null;
  const entry = { key, row, page, sessionId, proof, deletes: row && whatIs(info) };
  rowCache.set(dir, entry);
  return entry;
}
/** proofs: each row also says which folder it was read from and what a Delete removes, for one that is clicked in it. */
async function listCalls(dataDir, pages, delivery, { proofs = false } = {}) {
  const ids = P.listMeetingIds(dataDir);
  const rows = [];
  for (const id of ids) {
    const entry = await callRow(dataDir, id); // one call at a time: never a burst of reads during a recording
    if (!entry?.row) continue;
    // Check live creates outside the disk cache. A lost reply and an in-flight create share a marker.
    const held = entry.page && pages?.held(id, entry.page);
    const pageOffer = held && pages.copyOffer(id, entry.page);
    const job = entry.sessionId && delivery?.job(entry.sessionId);
    const row = { ...entry.row, ...(job && { percent: shownPercent(job) }), ...(proofs && entry.proof && { deleteProof: entry.proof, deletes: entry.deletes }) };
    rows.push(pageOffer ? { ...row, unresolvedPage: true, pageOffer } : row);
  }
  const live = new Set(ids.map(id => P.meetingDir(dataDir, id)));
  for (const dir of rowCache.keys()) if (!live.has(dir)) rowCache.delete(dir);
  return rows.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0) || b.id.localeCompare(a.id));
}

/*
 * The action items ticked on a call's page, by their words: actions.json in the call's folder, { "done": [text, …] }.
 * Only items of the call's own summary are kept, so a summary written again starts with no ticks for items it dropped.
 */
const ACTIONS_JSON = 'actions.json';
const actionItemsOf = (summaryData) => (summaryData && summaryData.status === 'ready' && summaryData.summary && Array.isArray(summaryData.summary.actionItems) ? summaryData.summary.actionItems : [])
  .map((row) => row && row.text).filter((t) => typeof t === 'string' && t);
const tickedIn = (saved, items) => (saved && Array.isArray(saved.done) ? [...new Set(saved.done.filter((t) => items.includes(t)))] : []);
/** The items ticked, or READ_BUSY while another program holds the file: never taken for "none ticked". */
function ticked(dir, items, { tries } = {}) {
  const saved = store.readJsonHeld(path.join(dir, ACTIONS_JSON), { tries });
  if (saved === store.READ_BUSY) return saved;
  return tickedIn(saved, items);
}
const TICK_WAIT_MS = 5000; // the tick shows at once, and goes away again when it couldn't be saved by then
/**
 * A tick box clicked on the call's page: the item, as its words, is ticked (done true) or not.
 * run: the call's queue (call-writes.js), so a tick waits for what is being written into the call.
 */
async function setTick(dataDir, id, item, done, run) {
  const dir = callDir(dataDir, id);
  if (!dir || typeof item !== 'string' || typeof done !== 'boolean') return { ok: false };
  const info = store.readJsonHeld(path.join(dir, 'info.json'));
  if (!info || info === store.READ_BUSY) return { ok: false };
  try {
    return await run('tick', { id, ...Info.caller(info), item, done }, { waitMs: TICK_WAIT_MS, fromNow: true }) || { ok: false };
  } catch {
    return { ok: false };
  }
}
/** What to save for that click, from what the two files say under the call's lock, so two quick clicks both count. */
function ticksWith(summary, saved, item, done) {
  const items = actionItemsOf(summary);
  if (!items.includes(item)) return { ok: false, message: 'This action item is no longer in the summary.' };
  const kept = tickedIn(saved, items).filter((t) => t !== item);
  return { ok: true, ticks: { done: done ? [...kept, item] : kept } };
}

function callDetail(dataDir, id, options = {}, delivery) {
  const found = callInfo(dataDir, id);
  if (!found) return { ok: false, message: 'This call is no longer on this computer.' };
  const overlay = model => {
    const job = model.recording?.delivery && delivery?.job(found.info.capture_session_id);
    if (!job) return model;
    const endsAt = shownEndsAt(job, job.endsAt);
    const live = { state: job.state, percent: shownPercent(job), ...(endsAt !== null ? { endsAt } : {}) };
    return { ...model, recording: { ...model.recording, delivery: live } };
  };
  const now = options.now || Date.now();
  const stamp = ['info.json', 'events.jsonl', 'summary.md', 'summary.json', 'coach.json', ACTIONS_JSON].map(name => {
    try { const s = fs.statSync(P.userPath(path.join(found.dir, name))); return `${s.mtimeMs}:${s.ctimeMs}:${s.size}`; } catch { return '-'; }
  }).join('|') + JSON.stringify(options);
  const cached = detailCache.get(found.dir);
  if (cached && cached.stamp === stamp && now < cached.until) return overlay(cached.model);
  const model = R.buildReview(R.loadMeeting(found.dir), options);
  delete model.dir; // a renderer never needs a filesystem path
  model.meetingId = id;
  model.summaryData = store.readJson(path.join(found.dir, 'summary.json'), null);
  if (model.summaryData?.status === 'ready' && model.summaryData.markdown_hash !== summaryBodyHash(store.readText(path.join(found.dir, 'summary.md')))) {
    model.summaryData = { status: 'skipped', reason: 'existing', message: 'Your saved summary is kept.' };
  }
  const ticks = ticked(found.dir, actionItemsOf(model.summaryData), { tries: 1 });
  if (ticks === store.READ_BUSY) {
    // Held just now: the ticks last seen, and nothing kept, so the next look reads the file again.
    model.ticks = cached?.model.ticks || [];
    return overlay(model);
  }
  model.ticks = ticks;
  if (detailCache.size >= 20) detailCache.delete(detailCache.keys().next().value);
  const waits = Object.values(model.waitUntil || {}).filter(v => Number.isFinite(v) && v > now);
  detailCache.set(found.dir, { stamp, model, until: Math.min(now + 60_000, ...waits) });
  return overlay(model);
}

function askTarget(dataDir, id) {
  const found = callInfo(dataDir, id);
  if (!found) return null;
  const info = found.info;
  // Never silently ask about the newest call when the selected older call has no capture ID.
  if (typeof info.capture_session_id !== 'string' || !/^[A-Za-z0-9_-]{3,80}$/.test(info.capture_session_id)) return null;
  return { collectionId: info.collection_id || null, sessionId: info.capture_session_id, streams: info.rtstreams || {}, startedAt: info.started_at || null };
}

/**
 * The call's summary as Markdown, for Copy summary on its page: summary.md as Call.md wrote it (lib/export-md.js), or
 * as a person or Claude edited it, without its "Exported on" line. null while it holds no summary.
 */
function summaryMarkdown(dataDir, id) {
  const dir = callDir(dataDir, id);
  const text = dir ? store.readText(path.join(dir, 'summary.md')) : '';
  if (!text || hasSummaryPlaceholder(text)) return null;
  return `${text.replace(/\n---\n\*Exported on [^\n]+\*\s*$/, '').trim()}\n`;
}

function seekTime(at, duration) {
  return typeof at === 'number' && Number.isFinite(at) && at >= 0 && Number.isFinite(duration) && duration > 0 && at < duration ? at : null;
}

const { playerLink } = R; // Copy link and Open recording check a link as the browser call page's Copy link does

module.exports = { playerLink, callDir, callInfo, listCalls, callDetail, askTarget, seekTime, summaryMarkdown, setTick, ticksWith, ACTIONS_JSON };
