'use strict';

/**
 * The VideoDB calls call-md makes, in one place. The SDK module is injected
 * (it lives in the runtime folder, not next to this file).
 *
 * Recordings go into the user's own account, in the same "call.md
 * Recordings" collection the Call.md desktop app uses.
 */

const credits = require('./credits');
const MIX = require('./mix');
const { deadline } = require('./deadline');
const { PLAYER_BASE, playerUrlFor, playbackLinks } = require('./player');

const COLLECTION_NAME = 'call.md Recordings';
// What the collection says it is: Claude, ChatGPT and other assistants read it when they list the person's collections.
const COLLECTION_DESCRIPTION = 'Calls recorded with Call.md, one video per call, named with its date. Use this collection when the person asks about their calls or meetings.';
// Descriptions Call.md wrote before: these are replaced. Any other is the person's own and stays, an empty one too (they
// may have cleared it).
const OLD_DESCRIPTIONS = ['Meeting recordings from Call.md', 'Meeting recordings from Call.md app'];
/** Whether a collection's description is Call.md's earlier one, so the current one may replace it. */
function describeNeeded(description) {
  const d = typeof description === 'string' ? description.trim() : '';
  return d !== COLLECTION_DESCRIPTION && OLD_DESCRIPTIONS.includes(d);
}
const LIVE_INDEX_PROMPT =
  'Summarize what was said in this part of a meeting in one or two sentences. Keep names, companies, products, numbers, dates and questions exactly as spoken.';

const WS_CONNECT_MS = 15_000; // a live connection that is not up by then is not coming
const WS_CLOSE_MS = 3_000; // a polite close that takes longer is cut
const PING_EVERY_MS = 15_000;
const SILENT_AFTER_MS = 45_000; // no pong (or message) this long after pongs came: the connection is dead
const STORED_PAGE = 200; // transcript lines asked for at once: well below 500, where VideoDB's store may cap an answer
const STORED_ANSWERS = 500; // this many answers at most for one read
const LANGUAGE_START_MS = 15_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The end user Call.md records as: its capture sessions and the recorder's tokens must name the same one. */
const END_USER = 'call-md';

/** Rejects with message when a promise takes longer than ms. */
const timed = (promise, ms, message) => deadline(promise, ms, message);

/** The ws socket inside the SDK's WebSocketConnection, when the SDK exposes one. */
function rawSocket(ws) {
  const raw = ws && ws._connection;
  return raw && typeof raw === 'object' ? raw : null;
}

/** Drops a connection at once, without waiting for the other end. */
function terminate(ws) {
  const raw = rawSocket(ws);
  try {
    if (raw && typeof raw.terminate === 'function') raw.terminate();
    else if (ws && typeof ws.close === 'function') Promise.resolve().then(() => ws.close()).catch(() => {});
  } catch {
    // already gone
  }
}

/**
 * Closes a live connection, waiting at most ms for the other end. On a dead
 * network a polite close waits 30 s; this cuts it instead.
 */
async function closeSocket(ws, ms = WS_CLOSE_MS) {
  if (!ws || typeof ws.close !== 'function') return;
  try {
    await timed(Promise.resolve().then(() => ws.close()), ms, 'close timed out');
  } catch {
    terminate(ws);
  }
}

/**
 * Pings a connection and calls onDead (with its last sign of life) when it stops answering, so a socket
 * left half-open by a wifi or VPN switch is noticed. It only judges once a
 * pong has come back, so a server that never answers pings is never cut.
 * Returns null when the SDK gives no way to ping.
 */
function watchSocket(ws, { everyMs = PING_EVERY_MS, deadAfterMs = SILENT_AFTER_MS, onDead = () => {} } = {}) {
  const raw = rawSocket(ws);
  if (!raw || typeof raw.ping !== 'function' || typeof raw.on !== 'function') return null;
  let lastSeen = Date.now();
  let pongs = 0;
  const seen = () => {
    lastSeen = Date.now();
  };
  const onPong = () => {
    pongs += 1;
    seen();
  };
  raw.on('pong', onPong);
  raw.on('message', seen);
  const timer = setInterval(() => {
    if (raw.readyState !== undefined && raw.readyState !== 1) return; // only an open socket is pinged
    if (pongs > 0 && Date.now() - lastSeen > deadAfterMs) {
      watcher.stop();
      terminate(ws);
      onDead(lastSeen);
      return;
    }
    try {
      raw.ping();
    } catch {
      // a failing ping shows up as a close
    }
  }, everyMs);
  if (timer.unref) timer.unref();
  const watcher = {
    stop() {
      clearInterval(timer);
      if (typeof raw.off === 'function') {
        raw.off('pong', onPong);
        raw.off('message', seen);
      }
    },
    get pongs() {
      return pongs;
    },
    get lastSeen() {
      return lastSeen;
    },
  };
  return watcher;
}

/** True for VideoDB's "not signed in" answers (an expired or revoked credential). */
function isAuthError(error) {
  if (!error) return false;
  const status = (error.response && Number(error.response.status)) || Number(error.status);
  if (status === 401) return true;
  const name = error.name || (error.constructor && error.constructor.name) || '';
  return name === 'AuthenticationError' || /^Authentication Error/i.test(String(error.message || ''));
}

/**
 * The video or collection isn't there for this account: deleted (404), or another account's (403, "not found in your
 * account"). Asking again won't change that, unlike a network failure or a 5xx. A 401 (signed out) isn't this.
 */
function isGoneError(error) {
  if (!error) return false;
  const status = (error.response && Number(error.response.status)) || Number(error.status) || 0;
  if (status === 404 || status === 403) return !/credit|quota|limit/i.test(String(error.message || ''));
  if (status) return false;
  return /^(Error|.*HTTP) ?\(?(403|404)\)?[: ]|not found in your account/i.test(String(error.message || ''));
}

/**
 * Transcript lines from VideoDB's transcription endpoint, as
 * [{ text, start, end }] in epoch ms. The response shape is not documented,
 * so this takes the first list of items with text and readable times, and
 * skips anything else.
 */
function transcriptLines(response) {
  const epochMs = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 1e9) return null;
    return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
  };
  const out = [];
  for (const item of transcriptItems(response)) {
    if (!item || typeof item !== 'object') continue;
    if (item.is_final === false || item.isFinal === false) continue;
    const text = String(item.text ?? item.transcript ?? '').replace(/\s+/g, ' ').trim();
    const start = epochMs(item.start ?? item.startTime ?? item.start_time ?? item.timestamp);
    const end = epochMs(item.end ?? item.endTime ?? item.end_time) ?? start;
    if (!text || start === null) continue;
    out.push({ text, start, end: Math.max(start, end) });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** The list of lines in an answer of the transcription endpoint, as it came. */
function transcriptItems(response) {
  const lists = [];
  const visit = (value, depth) => {
    if (depth > 4 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      if (value.some((v) => v && typeof v === 'object' && typeof (v.text ?? v.transcript) === 'string')) lists.push(value);
      return;
    }
    for (const v of Object.values(value)) visit(v, depth + 1);
  };
  visit(response, 0);
  return lists[0] || [];
}

/**
 * What VideoDB said about a render: the start, or a later look at its job.
 * The SDK's client, asked not to wait, hands back the body as it came (only
 * its data camel-cased): status "processing" (or "in progress") with the
 * job's output_url while it runs, then the video's stream and player links,
 * in data or in response.data. A body that says it failed throws, in the
 * shape of an SDK error, so out-of-credit answers are recognised.
 */
function renderAnswer(res) {
  const r = jobAnswer(res, 'VideoDB could not render the video.');
  if (r.status !== 'done') return r;
  const out = r.data;
  const streamUrl = out.streamUrl || out.stream_url || null;
  if (!streamUrl) r.fail('VideoDB did not return the rendered video.');
  return { status: 'done', streamUrl, playerUrl: out.playerUrl || out.player_url || playerUrlFor(streamUrl) };
}

/**
 * The answer to any job VideoDB runs in the background, asked without the
 * SDK's wait: { status: 'processing', jobUrl } while it runs, or { status:
 * 'done', data } with the job's own answer, which sits in data when VideoDB
 * answers at once and in response.data when the job's address is asked. A
 * body that says it failed throws, in the shape of an SDK error, so
 * out-of-credit answers are recognised.
 */
function jobAnswer(res, failText) {
  const body = res && typeof res === 'object' ? res : {};
  const status = String(body.status || '').toLowerCase();
  const terminalJob = status === 'failed' || status === 'error' || body.response?.success === false;
  const fail = (message, unknownOutcome = false) => {
    throw Object.assign(new Error(message || failText), { terminalJob, unknownOutcome, response: { status: Number(body.status_code || body.statusCode) || 400, data: body } });
  };
  if (body.success === false) fail(body.message);
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  if (status === 'processing' || status === 'in progress' || status === 'pending' || status === 'queued') {
    return { status: 'processing', jobUrl: data.outputUrl || data.output_url || null };
  }
  if (status === 'failed' || status === 'error') fail(body.message || (body.response && body.response.message));
  const inner = body.response && typeof body.response === 'object' ? body.response : null;
  if (inner && inner.success === false) fail(inner.message);
  return { status: 'done', data: (inner && inner.data && typeof inner.data === 'object' ? inner.data : null) || data, fail: message => fail(message, true) };
}

/** The answer to "make a file of this rendered recording": processing, or done with the file's https link. */
function downloadAnswer(res) {
  const r = jobAnswer(res, 'VideoDB could not make a file of the recording.');
  if (r.status !== 'done') return r;
  const url = [r.data.downloadUrl, r.data.download_url, r.data.url].find((v) => typeof v === 'string' && /^https:\/\/[^\s"'<>]+$/i.test(v));
  if (!url) r.fail('VideoDB did not return the file of the recording.');
  return { status: 'done', downloadUrl: url };
}

/** The answer to "take this file in as a video": processing, or done with the new video's id and links. */
function uploadAnswer(res) {
  const r = jobAnswer(res, 'VideoDB could not save the recording as a video.');
  if (r.status !== 'done') return r;
  const d = r.data;
  const videoId = [d.id, d.videoId, d.video_id].find((v) => typeof v === 'string' && /^m-[A-Za-z0-9][A-Za-z0-9-]{2,79}$/.test(v));
  if (!videoId) r.fail('VideoDB did not return the saved video.');
  const length = Number(d.length);
  return { status: 'done', videoId, streamUrl: d.streamUrl || d.stream_url || null, playerUrl: d.playerUrl || d.player_url || null, lengthSec: Number.isFinite(length) && length > 0 ? length : null };
}

/**
 * VideoDB's answers to an export that has nothing to hand over yet:
 * 'pending' while the recording is still being finished after the capture
 * stopped ("Recording is still finalizing. Try again shortly."), 'none' for
 * a stream that recorded nothing ("No recording found for this stream."),
 * or null for anything else.
 */
function exportRefusal(text) {
  const s = String(text || '');
  if (/\brecording (?:is )?(?:still finali[sz]ing|being finali[sz]ed|not finished yet)\b/i.test(s)) return 'pending';
  if (/no recording found|no recordings? (?:for|on) this stream|nothing (?:was )?recorded/i.test(s)) return 'none';
  return null;
}

/** The words of a VideoDB error, wherever the SDK put them. */
function errorText(error) {
  if (!error) return '';
  const body = error.response && error.response.data;
  return [credits.apiDetail(error), error.message, body && body.message].filter((s) => typeof s === 'string').join(' ');
}

/**
 * An export answer (the SDK's client, without its wait): { state: 'ready',
 * assetId, duration, startMs, fields }, { state: 'processing', jobUrl } for an accepted job, { state: 'pending' } while VideoDB
 * is still on it, or { state: 'none' }. duration is null when the answer
 * has none (VideoDB leaves it out when asked again). fields: the answer's
 * field names, for the log. A body that says it failed throws, in the shape
 * of an SDK error, so out-of-credit answers are recognised.
 */
function exportAnswer(res) {
  const body = res && typeof res === 'object' ? res : {};
  if (body.success === false) {
    const code = Number(body.status_code || body.statusCode);
    const state = (!code || code === 400) && exportRefusal(body.message);
    if (state) return { state };
  }
  const result = jobAnswer(body, 'VideoDB could not export the recording.');
  if (result.status === 'processing') return { state: 'processing', jobUrl: result.jobUrl };
  const data = result.data;
  const assetId = [data.videoId, data.audioId, data.assetId, data.mediaId, data.id].find((v) => typeof v === 'string' && v.trim());
  if (!assetId) throw new Error('VideoDB did not confirm the exported asset.');
  const duration = Number(data.duration ?? data.length);
  return { state: 'ready', assetId, duration: Number.isFinite(duration) && duration > 0 ? duration : null, startMs: MIX.recordingStartOf(data), fields: MIX.exportFields(data) };
}

function streamKind(stream) {
  const id = String(stream.channelId || stream.channel_id || stream.name || '').toLowerCase();
  if (id.startsWith('mic')) return 'me';
  if (id.includes('system_audio') || id.includes('system-audio') || id.includes('systemaudio')) return 'them';
  return null;
}

class VideoDB {
  constructor({ sdk, apiKey, baseUrl, fetch: fetchImpl, log }) {
    this.sdk = sdk;
    this.apiKey = apiKey;
    this.baseUrl = (baseUrl || 'https://api.videodb.io').replace(/\/+$/, '');
    this.fetch = fetchImpl || globalThis.fetch;
    this.log = log || (() => {});
    this.conn = sdk.connect({ apiKey, baseUrl: this.baseUrl });
  }

  usage() {
    return this.conn.checkUsage();
  }

  /** The account's plan: { limited, recordings }, limited true on Free, recordings { limit, remaining } there or null. */
  async plan() {
    const { data } = await this.conn.vhttp.get(['billing', 'usage_limits']);
    const used = (data?.actions?.captureSession ?? data?.actions?.capture_session)?.total;
    const recordings = Number.isInteger(used?.limit) && Number.isInteger(used?.remaining) ? { limit: used.limit, remaining: used.remaining } : null;
    return { limited: typeof data?.limited === 'boolean' ? data.limited : null, recordings };
  }

  /** The recordings collection's id; create: false looks only, and gives null when there is none yet. */
  async collectionId(cachedId, { create = true } = {}) {
    if (cachedId) {
      try {
        const c = await this.conn.getCollection(cachedId);
        if (c && c.id) return c.id;
      } catch (error) {
        if (isAuthError(error)) throw error;
        this.log('warn', 'cached collection not found', { cachedId, error: String(error) });
      }
    }
    const all = await this.conn.getCollections();
    const found = all.find((c) => c.name === COLLECTION_NAME);
    if (found) {
      this.describeLater(found);
      return found.id;
    }
    if (!create) return null;
    return this.createRecordingCollection();
  }

  async createRecordingCollection() {
    const created = await this.conn.createCollection(COLLECTION_NAME, COLLECTION_DESCRIPTION, false);
    return created.id;
  }

  /**
   * A live connection with its connection id. Gives up after ms (VideoDB
   * never sent the id, or the network is gone) and drops the half-open socket.
   */
  async websocket(collectionId, { timeoutMs = WS_CONNECT_MS } = {}) {
    let ws = null;
    let gaveUp = false;
    const open = (async () => {
      ws = await this.conn.connectWebsocket(collectionId);
      if (gaveUp) throw new Error('gave up');
      // A close before the connection id arrives would leave connect() waiting for ever.
      const closedEarly = new Promise((_, reject) => {
        if (typeof ws.onClose === 'function') ws.onClose(() => reject(new Error('VideoDB closed the live connection while it was opening.')));
      });
      closedEarly.catch(() => {});
      const connected = await Promise.race([ws.connect(), closedEarly]);
      if (gaveUp) {
        // It opened after all, too late: close it straight away.
        terminate(connected);
        throw new Error('gave up');
      }
      return connected;
    })();
    open.catch(() => {});
    try {
      return await timed(open, timeoutMs, 'VideoDB did not open the live connection in time.');
    } catch (error) {
      gaveUp = true;
      if (ws) terminate(ws);
      throw error;
    }
  }

  async createCaptureSession(collectionId, { wsConnectionId, name, metadata } = {}) {
    const coll = await this.conn.getCollection(collectionId);
    const cleanName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : null;
    const nextMeta = {
      ...(metadata || {}),
      ...(cleanName ? { title: (metadata && metadata.title) || cleanName, name: (metadata && metadata.name) || cleanName } : {}),
    };
    return coll.createCaptureSession({ endUserId: END_USER, wsConnectionId, ...(cleanName ? { name: cleanName } : {}), metadata: nextMeta });
  }

  clientToken(seconds = 6 * 60 * 60) {
    // For the same end user as the session: VideoDB refuses a recording into a file whose token
    // belongs to another end user ("Unauthorized access to session", capture 0.3.4).
    return this.conn.generateClientToken(seconds, END_USER);
  }

  // The SDK substitutes request IDs for omitted response fields. Migration
  // needs positive proof from the server, including the owning user.
  async ownsCapture(sessionId, collectionId, userId) {
    const response = await this.conn.vhttp.get(['collection', collectionId, 'capture', 'session', sessionId]);
    const data = response?.data;
    if (response?.success === false || data?.id !== sessionId || data.collectionId !== collectionId) return null;
    if (data.userId && userId) return String(data.userId) === String(userId);
    return data.exportedVideoId ? { videoId: data.exportedVideoId } : null;
  }

  /** The session's mic and system audio streams found so far: { me, them } (the newest of each, after a capture restart). */
  async sessionStreams(sessionId, collectionId) {
    const all = await this.everyStream(sessionId, collectionId);
    const found = {};
    for (const kind of ['me', 'them']) {
      for (const s of all[kind]) if (!found[kind] || Number(s.createdAt) > Number(found[kind].createdAt)) found[kind] = s;
    }
    return found;
  }

  /** All of the session's audio streams: { me: [], them: [] }. A capture that began again has more than one for a side. */
  async everyStream(sessionId, collectionId) {
    const session = await this.conn.getCaptureSession(sessionId, collectionId);
    await session.refresh();
    const all = { me: [], them: [] };
    for (const s of session.rtstreams || []) {
      const kind = streamKind(s);
      if (kind) all[kind].push(s);
    }
    return all;
  }

  /**
   * Waits until VideoDB opens the mic and system audio streams for a session.
   * With only one of them, returns it once settleMs has passed.
   */
  async audioStreams(sessionId, collectionId, { timeoutMs = 5 * 60_000, settleMs = 30_000, everyMs = 2000, isCancelled = () => false } = {}) {
    const began = performance.now(); // a clock that never jumps
    const waited = () => performance.now() - began;
    let lastError = null;
    while (waited() < timeoutMs && !isCancelled()) {
      try {
        const found = await this.sessionStreams(sessionId, collectionId);
        if (found.me && found.them) return found;
        if ((found.me || found.them) && waited() > settleMs) return found;
      } catch (error) {
        if (isAuthError(error)) throw error;
        lastError = error;
      }
      await sleep(everyMs);
    }
    if (isCancelled()) return {};
    throw lastError || new Error('VideoDB did not open the audio streams in time.');
  }

  /** The capture session's status ("active", "failed" and so on), or null. */
  async captureStatus(sessionId, collectionId) {
    const session = await this.conn.getCaptureSession(sessionId, collectionId);
    await session.refresh();
    return session.status || null;
  }

  /**
   * Start live transcription on a stream. The SDK's startTranscript cannot
   * pass a language, a model or speaker labels, so with any of them this
   * makes the same request itself (Call.md 1.x does the same for the
   * language). model: 'pro' (finds the language by itself, labels speakers
   * in any language it supports) or undefined for VideoDB's standard model.
   * A refusal throws, so the caller can try again with fewer options.
   */
  async startTranscript(stream, { wsConnectionId, languageCode, model, speakerLabels = false, timeoutMs = LANGUAGE_START_MS }) {
    if (!languageCode && !model && !speakerLabels) return stream.startTranscript(wsConnectionId);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const request = (async () => {
      const res = await this.fetch(`${this.baseUrl}/rtstream/${encodeURIComponent(stream.id)}/transcription`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-access-token': this.apiKey, 'x-videodb-client': 'call-md' },
        body: JSON.stringify({
          action: 'start',
          engine: 'assemblyai',
          ...(languageCode ? { language_code: languageCode } : {}),
          ...(model ? { model_name: model } : {}),
          ...(speakerLabels ? { speaker_labels: true } : {}),
          ws_connection_id: wsConnectionId,
        }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      const body = await Promise.resolve(res.json ? res.json() : {}).catch(() => ({}));
      const message = (body && typeof body.message === 'string' && body.message) || `HTTP ${res.status}`;
      // Same shape as an SDK error, so out-of-credit and sign-in answers are recognised.
      if (!res.ok) throw Object.assign(new Error(message), { response: { status: res.status, data: body } });
      if (body && body.success === false) throw Object.assign(new Error(message), { response: { status: res.status, data: body } });
      return (body && body.data) || body || {};
    })();
    try {
      return await timed(request, timeoutMs, 'VideoDB did not answer the transcript request in time.');
    } catch (error) {
      if (controller) controller.abort();
      throw error;
    }
  }

  /** Pause live transcription on a stream (a side was muted or the recording paused). */
  stopTranscript(stream) {
    return stream.stopTranscript('graceful');
  }

  /**
   * Final lines VideoDB transcribed between two times (epoch ms; all of them without the times), for what the live
   * connection missed. Empty when the SDK cannot fetch them.
   *
   * VideoDB answers with the first lines from a time on. It ignores the page asked for, counts only the lines in the answer
   * (totalCount), and may cap an answer below what was asked for without saying so. So the next lines are asked for by
   * time, from a second before the last one: that line comes again and counts once, and an answer with nothing new is the
   * end. An empty answer there is none: VideoDB's store failed, as it then answers with an empty list too. That throws,
   * with the lines so far in error.lines. What stays unknown is an empty first answer: nobody spoke, or the store failed.
   *
   * quick: VideoDB's word that there are no more lines is enough. For a side read again and again, where the next read
   * goes on from the last line anyway.
   */
  async transcriptBetween(stream, fromMs = 0, toMs = Infinity, { quick = false } = {}) {
    if (!stream || typeof stream.getTranscript !== 'function') return [];
    const lines = new Map();
    const found = () => [...lines.values()].filter((l) => l.end >= fromMs - 1000 && l.start <= toMs + 1000).sort((a, b) => a.start - b.start);
    const cut = (why) => Object.assign(new Error(`VideoDB did not give all the stored lines: ${why}`), { answered: true, lines: found() });
    let start = Math.max(0, Math.floor(fromMs / 1000));
    let floor = 0; // never asked for from before this again
    let last = null; // the start of the last line that came (ms)
    for (let n = 0; ; n += 1) {
      if (n >= STORED_ANSWERS) throw cut('too many answers');
      const res = (await stream.getTranscript({ ...(start > 0 ? { start } : {}), ...(toMs < Infinity ? { end: Math.ceil(toMs / 1000) } : {}), page: 1, pageSize: STORED_PAGE })) || {};
      const part = transcriptLines(res);
      const more = res.nextPage ?? res.next_page;
      if (!part.length) {
        if (more === true || (last !== null && last >= start * 1000)) throw cut('an empty answer');
        return found();
      }
      const before = lines.size;
      for (const l of part) lines.set(`${l.start}|${l.end}|${l.text}`, l);
      if (quick && more === false) return found();
      last = part[part.length - 1].start;
      if (lines.size > before) start = Math.max((last - 1000) / 1000, floor);
      else if (more === true && (last + 1) / 1000 > floor) start = floor = (last + 1) / 1000; // a whole answer of lines begun in one second: on after them
      else return found();
    }
  }

  /**
   * Whether VideoDB transcribes a stream now: { status: 'running' | 'stopped' | 'not_configured', at: when it stopped
   * (epoch ms) or null, reason }. Null when the answer says nothing.
   */
  async transcriptStatus(stream) {
    const res = await this.conn.vhttp.get(['rtstream', stream.id, 'transcription', 'status']);
    const d = (res && res.data) || {};
    if (typeof d.status !== 'string') return null;
    const at = Date.parse(d.end || d.stoppedAt || d.stopped_at || '');
    return { status: d.status, at: Number.isFinite(at) ? at : null, reason: String(d.stoppedReason || d.stopped_reason || '') };
  }

  /**
   * VideoDB's own export of the capture session, once it has made one. It
   * builds that export around a screen, so a call with audio only never gets
   * one, and Call.md mixes the two sides itself (mix.js). Until then this
   * gives the session's audio streams: [{ id, side, createdAt, status }],
   * every one of them, since a capture that restarted has more than one per side.
   */
  async exportedRecording(sessionId, collectionId, guard = () => {}) {
    const session = await this.conn.getCaptureSession(sessionId, collectionId);
    guard();
    await session.refresh();
    if (!session.exportedVideoId) {
      const streams = (session.rtstreams || [])
        .map((s) => ({ id: s.id, side: streamKind(s), createdAt: s.createdAt ?? null, status: s.status ?? null }))
        .filter((s) => s.id && s.side);
      return { ready: false, status: session.status || null, streams };
    }
    guard();
    const coll = await this.conn.getCollection(collectionId);
    guard();
    const video = await coll.getVideo(session.exportedVideoId);
    return {
      ready: true,
      videoId: video.id,
      ...playbackLinks(video),
      lengthSec: Number(video.length) || null,
    };
  }

  /**
   * Asks VideoDB to export what one audio stream recorded, as an asset in the
   * account. It goes through the SDK's own HTTP client, without its wait, so
   * the whole answer is kept (the SDK's export() keeps only some of it) and
   * a check never waits on a job. Returns what exportAnswer gives: ready
   * with the asset, pending (still being finished after the capture
   * stopped) or none (nothing recorded). Anything else throws.
   */
  async exportStream(rtstreamId) {
    const http = this.conn && this.conn.vhttp;
    if (!http || typeof http.post !== 'function') throw new Error('This version of the VideoDB SDK cannot export a recording.');
    let res;
    try {
      res = await http.post(['rtstream', rtstreamId, 'export'], {}, {}, { wait: false });
    } catch (error) {
      const state = Number(error.response?.status) === 400 && exportRefusal(errorText(error));
      if (state) return { state };
      throw error;
    }
    return exportAnswer(res);
  }

  async exportStatus(jobUrl) {
    return exportAnswer(await this.conn.vhttp.get([jobUrl], {}, { wait: false }));
  }

  /** An exported asset's length in seconds, for an export answer that left it out; null when VideoDB does not say. */
  /** The links of a video in the account: { streamUrl, playerUrl, lengthSec }, or null when it has none yet. */
  async videoLinks(collectionId, videoId, guard = () => {}) {
    const coll = await this.conn.getCollection(collectionId);
    guard();
    const video = await coll.getVideo(videoId);
    const { streamUrl, playerUrl } = playbackLinks(video);
    if (!streamUrl && !playerUrl) return null;
    return { streamUrl, playerUrl, lengthSec: Number(video.length) || null };
  }

  /**
   * Makes a recording findable from Claude, ChatGPT or any MCP app reading the account:
   * names the video, and asks VideoDB to index its spoken words. { named, indexed }.
   */
  /** The description, in the background: a lookup never waits for it. */
  describeLater(collection) {
    if (this.describing || !collection || !describeNeeded(collection.description)) return;
    this.describeCollection(collection.id).then(
      (changed) => changed && this.log('info', 'the recordings collection describes itself to assistants'),
      (error) => this.log('warn', 'could not describe the recordings collection', { error: String((error && error.message) || error).slice(0, 200) })
    );
  }

  /** Gives the recordings collection the current description, unless the person wrote their own. true when changed. */
  describeCollection(collectionId) {
    // Once per client: the lookup and the launch's tidy-up both ask, and VideoDB is told once.
    if (!this.describing) {
      this.describing = (async () => {
        const c = await this.conn.getCollection(collectionId);
        if (!c || !describeNeeded(c.description)) return false;
        await this.conn.vhttp.patch(['collection', collectionId], { description: COLLECTION_DESCRIPTION });
        return true;
      })();
      this.describing.catch(() => {
        this.describing = null; // tried again next time
      });
    }
    return this.describing;
  }

  /** A video's name in VideoDB, or null. */
  async videoName(collectionId, videoId, guard = () => {}) {
    const coll = await this.conn.getCollection(collectionId);
    guard();
    const video = await coll.getVideo(videoId);
    return video && typeof video.name === 'string' ? video.name : null;
  }

  /**
   * Deletes one video or sound file. Both ids come from the Delete's own journal: VideoDB finds the file by its id alone,
   * also when it is in another collection. "There is no such file" (404) counts as deleted too, but only right after the
   * collection answered as itself, because a file of another account gets the same answer. A collection that is gone or
   * not this account's answers 403: refused, and nothing changed.
   */
  async deleteAsset(collectionId, assetId, guard) {
    if (![collectionId, assetId].every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id))) throw new Error('Invalid recording');
    const collection = await this.ownCollection(collectionId);
    guard();
    try {
      const result = await (/^m-/.test(assetId) ? collection.deleteVideo(assetId) : collection.deleteAudio(assetId));
      if (result === false || result?.success === false) {
        throw Object.assign(new Error('Could not delete recording'), { status: result?.statusCode || result?.status_code });
      }
    } catch (error) {
      // A lost DELETE reply is safe to retry. A 403, unlike a 404, must keep the local call.
      const status = Number(error.response?.status || error.status || error.statusCode);
      if (status !== 404 && (status || !/^(Error|.*HTTP) ?[(]?404[): ]/i.test(error.message))) throw error;
    }
  }

  /** The collection with exactly this id, as VideoDB has it now. */
  async ownCollection(collectionId) {
    const collection = await this.conn.getCollection(collectionId);
    if (collection?.id !== collectionId) throw Object.assign(new Error('Another collection answered'), { code: 'unknown_media' });
    return collection;
  }

  /** The id of the one video VideoDB made of a capture session's recording, or null. It is still named after it was deleted. */
  async sessionVideo(sessionId, collectionId) {
    const response = await this.conn.vhttp.get(['collection', collectionId, 'capture', 'session', sessionId]);
    const data = response?.data;
    if (response?.success === false || data?.id !== sessionId || data.collectionId !== collectionId) {
      throw Object.assign(new Error('Another session answered'), { code: 'unknown_media' });
    }
    if (data.exportedVideoId) return data.exportedVideoId;
    if (data.exportStatus === 'exporting') throw Object.assign(new Error('VideoDB is still making the video'), { code: 'busy' });
    return null;
  }

  async labelVideo(collectionId, videoId, { name = null, desiredName, metadata = null, index = true, languageCode = null, guard = () => {} } = {}) {
    const coll = await this.conn.getCollection(collectionId);
    guard();
    const video = await coll.getVideo(videoId);
    let named = false;
    let indexed = false;
    const rawMeta = metadata && typeof metadata === 'object'
      ? Object.fromEntries(Object.entries(metadata).filter(([, v]) => v !== undefined && v !== null && v !== ''))
      : null;
    const cleanMeta = rawMeta && Object.keys(rawMeta).length ? rawMeta : null;
    if (name || desiredName || cleanMeta) {
      guard();
      const resolved = name || desiredName ? String(desiredName ? desiredName() : name).slice(0, 200) : '';
      const payload = { ...(resolved ? { name: resolved } : {}), ...(cleanMeta ? { metadata: cleanMeta } : {}) };
      if (Object.keys(payload).length) {
        if (cleanMeta && this.sdk && this.sdk.Video && video instanceof this.sdk.Video && this.conn && this.conn.vhttp && typeof this.conn.vhttp.patch === 'function') {
          await this.conn.vhttp.patch(['video', videoId], payload);
          if (resolved) video.name = resolved;
          video.metadata = { ...(video.metadata || {}), ...cleanMeta };
          named = Boolean(resolved);
        } else if (typeof video.update === 'function') {
          await video.update(payload);
          named = Boolean(resolved);
        }
      }
    }
    if (index && typeof video.indexSpokenWords === 'function') {
      guard();
      const r = await video.indexSpokenWords(languageCode || undefined);
      indexed = !r || r.success !== false;
    }
    return { named, indexed };
  }

  /**
   * The words of a video that has its spoken words indexed already, [{ word, start, end }] in seconds. A read of what
   * the index made: it asks VideoDB for nothing to be made, so the caller must know the video is indexed.
   */
  async videoWords(collectionId, videoId, guard = () => {}) {
    guard();
    const coll = await this.conn.getCollection(collectionId);
    guard();
    const video = await coll.getVideo(videoId);
    guard(); // the last look before the read: getTranscript is plain, never with force, and the caller has seen it is indexed
    const transcript = await video.getTranscript();
    const words = transcript && Array.isArray(transcript.wordTimestamps) ? transcript.wordTimestamps : [];
    // VideoDB's items are { start, end, text, speaker? } (text is the word; older shapes said word). A token with no letter
    // or digit ("-") is left out, so it never lands in a line.
    return words
      .map((w) => ({ word: String((w && (typeof w.text === 'string' ? w.text : w.word)) ?? '').trim(), start: Number(w && w.start), end: Number(w && w.end), ...(w && typeof w.speaker === 'string' && w.speaker ? { speaker: w.speaker } : {}) }))
      .filter((w) => /[\p{L}\p{N}]/u.test(w.word));
  }

  async assetLength(collectionId, assetId, guard = () => {}) {
    const coll = await this.conn.getCollection(collectionId);
    guard();
    const asset = /^m-/.test(assetId) ? await coll.getVideo(assetId) : await coll.getAudio(assetId);
    const n = Number(asset && asset.length);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /**
   * Starts rendering an editor timeline (placeholder.js builds it, as the
   * SDK's EditorTimeline would send it). Rendering is a job: this returns
   * { status: 'processing', jobUrl }, or { status: 'done', streamUrl, playerUrl }
   * when VideoDB answers at once. It goes through the SDK's own HTTP client,
   * without its wait, so the job's address can be kept and asked again after
   * a restart.
   */
  async startRender(body) {
    const http = this.conn && this.conn.vhttp;
    if (!http || typeof http.post !== 'function') throw new Error('This version of the VideoDB SDK cannot render a video.');
    return renderAnswer(await http.post(['editor'], body, {}, { wait: false }));
  }

  /** Asks about a render job again: { status: 'processing' } or { status: 'done', streamUrl, playerUrl }; a failed job throws. */
  async renderStatus(jobUrl) {
    const http = this.conn && this.conn.vhttp;
    if (!http || typeof http.get !== 'function') throw new Error('This version of the VideoDB SDK cannot render a video.');
    return renderAnswer(await http.get([jobUrl], {}, { wait: false }));
  }

  /**
   * Starts making an MP4 file of a recording the editor rendered (the
   * editor's download, what the SDK's EditorTimeline.downloadStream asks).
   * A job like a render: { status: 'processing', jobUrl }, or { status:
   * 'done', downloadUrl } when VideoDB answers at once.
   */
  async startDownload(streamUrl) {
    const http = this.conn && this.conn.vhttp;
    if (!http || typeof http.post !== 'function') throw new Error('This version of the VideoDB SDK cannot make a file of a recording.');
    return downloadAnswer(await http.post(['editor', 'download'], { stream_url: streamUrl }, {}, { wait: false }));
  }

  /** Asks about a download job again. */
  async downloadStatus(jobUrl) {
    const http = this.conn && this.conn.vhttp;
    if (!http || typeof http.get !== 'function') throw new Error('This version of the VideoDB SDK cannot make a file of a recording.');
    return downloadAnswer(await http.get([jobUrl], {}, { wait: false }));
  }

  /**
   * Starts taking a file at a link in as a video in the collection (what the
   * SDK's uploadURL asks). A job too: { status: 'processing', jobUrl }, or
   * { status: 'done', videoId, streamUrl, playerUrl, lengthSec }.
   */
  async startUpload(collectionId, { url, name, description, metadata = null }) {
    const http = this.conn && this.conn.vhttp;
    if (!http || typeof http.post !== 'function') throw new Error('This version of the VideoDB SDK cannot save a video.');
    const rawMeta = metadata && typeof metadata === 'object'
      ? Object.fromEntries(Object.entries(metadata).filter(([, v]) => v !== undefined && v !== null && v !== ''))
      : null;
    const cleanMeta = rawMeta && Object.keys(rawMeta).length ? rawMeta : null;
    return uploadAnswer(await http.post(['collection', collectionId, 'upload'], { url, name, description, media_type: 'video', ...(cleanMeta ? { metadata: cleanMeta } : {}) }, {}, { wait: false }));
  }

  /** Asks about an upload job again. */
  async uploadStatus(jobUrl) {
    const http = this.conn && this.conn.vhttp;
    if (!http || typeof http.get !== 'function') throw new Error('This version of the VideoDB SDK cannot save a video.');
    return uploadAnswer(await http.get([jobUrl], {}, { wait: false }));
  }

  /** A clip of the exported recording between two offsets (seconds). */
  /** sending: called right before the request that makes it. When it throws, nothing is made. */
  async clip(collectionId, videoId, start, end, guard = () => {}, sending = () => {}) {
    const coll = await this.conn.getCollection(collectionId);
    guard();
    const video = await coll.getVideo(videoId);
    guard();
    sending();
    const streamUrl = await video.generateStream([[start, end]]);
    return playbackLinks({ streamUrl, playerUrl: playerUrlFor(streamUrl, video.playerUrl) });
  }

  /**
   * VideoDB's text generation, billed to the user's own account: the AI
   * coach's tips and reviews. Returns the model's output (text, or an object
   * when json is set).
   */
  async generateText(collectionId, prompt, { model = 'basic', json = false, maxTokens, temperature, guard = () => {} } = {}) {
    const coll = await this.conn.getCollection(collectionId);
    guard();
    if (!coll || typeof coll.generateText !== 'function') throw new Error('This version of the VideoDB SDK cannot generate text.');
    const out = await coll.generateText(prompt, model, json ? 'json' : 'text', { maxTokens, temperature });
    return out && typeof out === 'object' && !Array.isArray(out) && 'output' in out ? out.output : out;
  }

  /**
   * A spoken-word index on a live stream, the base that alerts attach to.
   * autoStartTranscript false keeps VideoDB from transcribing a side that is muted.
   */
  liveIndex(stream, wsConnectionId, { autoStartTranscript = true } = {}) {
    return stream.indexAudio({
      prompt: LIVE_INDEX_PROMPT,
      batchConfig: { type: 'sentence', value: 2 },
      name: 'Call.md live agents', // shown in the VideoDB console
      socketId: wsConnectionId,
      ...(autoStartTranscript ? {} : { autoStartTranscript: false }),
    });
  }

  createEvent(prompt, label) {
    return this.conn.createEvent(prompt, label);
  }

  /** Alerts go to the websocket only, so the callback URL is empty (VideoDB documents this). */
  createAlert(index, eventId, wsConnectionId) {
    return index.createAlert(eventId, '', wsConnectionId);
  }
}

module.exports = {
  VideoDB,
  COLLECTION_NAME,
  PLAYER_BASE,
  WS_CONNECT_MS,
  WS_CLOSE_MS,
  playerUrlFor,
  renderAnswer,
  jobAnswer,
  downloadAnswer,
  uploadAnswer,
  exportAnswer,
  exportRefusal,
  streamKind,
  closeSocket,
  terminate,
  watchSocket,
  isAuthError,
  isGoneError,
  transcriptLines,
  timed,
  LIVE_INDEX_PROMPT, COLLECTION_DESCRIPTION, describeNeeded };
