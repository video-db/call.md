'use strict';

// Read-only models for the app window. Opening a list must not rewrite every call's exports.
const fs = require('fs');
const path = require('path');
const P = require('./paths');
const store = require('./store');
const R = require('./review');
const speakers = require('./speakers');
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

function callInfo(dataDir, id) {
  const dir = callDir(dataDir, id);
  const info = dir && store.readJson(path.join(dir, 'info.json'), null);
  return info && typeof info === 'object' ? { dir, info } : null;
}

/*
 * The Calls list, read off the main process's critical path: asynchronous file reads, and each call's row cached by
 * its info.json and events.jsonl stamps, so a refresh while recording only stats the files and rereads a call that changed.
 */
const rowCache = new Map(); // dir -> { key, row }
const stampOf = async (file) => {
  try { const s = await fs.promises.stat(file); return `${s.mtimeMs}:${s.ctimeMs}:${s.size}`; } catch { return '-'; }
};
async function readJsonAsync(file) {
  try { return JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch { return null; }
}
async function readLinesAsync(file) {
  let text = '';
  try { text = await fs.promises.readFile(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { out.push(JSON.parse(line)); } catch { /* a half-written last line */ } }
  return out;
}
async function callRow(dataDir, id) {
  const dir = callDir(dataDir, id);
  if (!dir) return null;
  const infoFile = path.join(dir, 'info.json');
  const eventsFile = path.join(dir, 'events.jsonl');
  const key = `${await stampOf(infoFile)}|${await stampOf(eventsFile)}`;
  const cached = rowCache.get(dir);
  if (cached && cached.key === key) return cached.row;
  const info = await readJsonAsync(infoFile);
  let row = null;
  if (info && typeof info === 'object' && info.ended_at && info.status !== 'recording') {
    const exp = info.export || {};
    const startedAt = Date.parse(info.started_at);
    const ms = Date.parse(info.ended_at) - startedAt;
    const percent = exp.delivery && exp.delivery.percent;
    const named = speakers.view(speakers.fromEvents(await readLinesAsync(eventsFile))).map(p => p.label);
    row = {
      id, title: typeof info.title === 'string' ? info.title : 'Meeting',
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
      durationSec: Number.isFinite(info.duration_sec) ? info.duration_sec : Number.isFinite(ms) && ms >= 0 ? ms / 1000 : null,
      state: exp.status === 'ready' ? 'ready' : exp.status === 'failed' ? 'failed' : exp.status === 'pending' || info.status === 'processing' ? 'processing' : 'none',
      people: [...new Set([...named, ...(Array.isArray(info.attendees) ? info.attendees : []).map(a => typeof a === 'string' ? a : a && (a.name || a.email)).filter(Boolean)])],
      app: info.screen && info.screen.app || null,
      percent: typeof percent === 'number' && Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : null,
    };
  }
  rowCache.set(dir, { key, row });
  return row;
}
async function listCalls(dataDir) {
  const ids = P.listMeetingIds(dataDir);
  const rows = [];
  for (const id of ids) {
    const row = await callRow(dataDir, id); // one call at a time: never a burst of reads during a recording
    if (row) rows.push(row);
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
function ticked(dir, items) {
  const saved = store.readJson(path.join(dir, ACTIONS_JSON), null);
  return saved && Array.isArray(saved.done) ? [...new Set(saved.done.filter((t) => items.includes(t)))] : [];
}
/** A tick box clicked on the call's page: the item, as its words, is ticked (done true) or not. */
function setTick(dataDir, id, item, done) {
  const dir = callDir(dataDir, id);
  if (!dir || typeof item !== 'string' || typeof done !== 'boolean') return { ok: false };
  const items = actionItemsOf(store.readJson(path.join(dir, 'summary.json'), null));
  if (!items.includes(item)) return { ok: false, message: 'This action item is no longer in the summary.' };
  const kept = ticked(dir, items).filter((t) => t !== item);
  store.writeJson(path.join(dir, ACTIONS_JSON), { done: done ? [...kept, item] : kept });
  return { ok: true };
}

// Keep the desktop frame on the CSP-approved player even for older console links.
// The browser review continues to use its own embed policy.
function streamUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password ? u : null;
  } catch { return null; }
}

function callDetail(dataDir, id, options = {}) {
  const found = callInfo(dataDir, id);
  if (!found) return { ok: false, message: 'This call is no longer on this computer.' };
  const now = options.now || Date.now();
  const stamp = ['info.json', 'events.jsonl', 'summary.md', 'summary.json', 'coach.json', ACTIONS_JSON].map(name => {
    try { const s = fs.statSync(path.join(found.dir, name)); return `${s.mtimeMs}:${s.ctimeMs}:${s.size}`; } catch { return '-'; }
  }).join('|') + JSON.stringify(options);
  const cached = detailCache.get(found.dir);
  if (cached && cached.stamp === stamp && now < cached.until) return cached.model;
  const raw = R.loadMeeting(found.dir), exp = raw.info.export;
  let stream = null;
  if (exp?.status === 'ready') {
    const link = R.playerLink(exp.player_url, options.servers);
    const u = link && new URL(link);
    if (u?.host === 'console.videodb.io' && u.pathname === '/player') stream = streamUrl(u.searchParams.get('url'));
    if (u?.host === 'player.videodb.io' && u.pathname === '/watch') stream = streamUrl(u.searchParams.get('v'));
    if (!link || u.host === 'player.videodb.io' || u.host === 'console.videodb.io') {
      if (!stream && !R.embedUrl(link, options.servers)) stream = streamUrl(exp.stream_url);
      if (!link) exp.player_url = stream ? require('./videodb').playerUrlFor(stream.href) : null;
    }
  }
  const model = R.buildReview(raw, options);
  // Opaque stream URLs still have an external player, but only HLS gets inline controls.
  if (stream && /\.m3u8$/i.test(stream.pathname)) model.embed = 'https://player.videodb.io/embed?v=' + encodeURIComponent(stream.href);
  delete model.dir; // a renderer never needs a filesystem path
  model.meetingId = id;
  model.summaryData = store.readJson(path.join(found.dir, 'summary.json'), null);
  if (model.summaryData?.status === 'ready' && model.summaryData.markdown_hash !== summaryBodyHash(store.readText(path.join(found.dir, 'summary.md')))) {
    model.summaryData = { status: 'skipped', reason: 'existing', message: 'Your saved summary is kept.' };
  }
  model.ticks = ticked(found.dir, actionItemsOf(model.summaryData));
  if (detailCache.size >= 20) detailCache.delete(detailCache.keys().next().value);
  const waits = Object.values(model.waitUntil || {}).filter(v => Number.isFinite(v) && v > now);
  detailCache.set(found.dir, { stamp, model, until: Math.min(now + 60_000, ...waits) });
  return model;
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

module.exports = { playerLink, callDir, callInfo, listCalls, callDetail, askTarget, seekTime, summaryMarkdown, setTick };
