'use strict';
const { randomUUID, hash } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const store = require('./store');
const Info = require('./meeting-info');
const { MediaPaused } = require('./media-job');
const wait = require('node:timers/promises').setTimeout;

const digest = value => hash('sha256', JSON.stringify(value));

function canRetryLabelNameUpdate(error, saved, retry, delays) {
  return saved?.step === 'name' && error?.response?.status === 503 && retry < delays.length;
}

// A reservation is shared evidence of an outstanding operation. Only the
// dispatching request can retire its UUID, together with its local result.
function attempt(file, guard, video, field, index = false, delays = [], currentName) {
  let uuid, saved, namedRevision;
  const initial = guard();
  const revision = info => digest([info.title, info.title_source, info.title_revision, info.export?.video_id, info.label?.video_id]);
  const labels = field === 'label_attempts';
  const matchesTitle = info => revision(info) === (namedRevision ?? revision(initial));
  function validate(info) {
    if (Info.witness(info) !== Info.witness(initial) || info.started_at !== initial.started_at ||
        info.capture_session_id !== initial.capture_session_id || info.media_owner !== initial.media_owner ||
        info.collection_id !== initial.collection_id || info.export?.video_id !== initial.export?.video_id) throw new MediaPaused();
    if (saved && (!equal(info[field]?.[uuid], saved) || Info.witness(info) !== saved.source ||
        info.media_owner !== saved.owner || info.collection_id !== saved.collection)) throw new MediaPaused();
  }
  function reserve(step, input) {
    const info = guard();
    validate(info);
    if (!info.media_owner || !Info.witness(info)) throw new MediaPaused();
    if (step === 'name') {
      // A name may have been assigned during video lookup. Bind the first
      // send to the name actually resolved after that lookup.
      if (currentName ? input.name !== currentName(info).slice(0, 200) : revision(info) !== revision(initial)) throw new MediaPaused();
    }
    const request = digest([video, step, input]);
    const current = info[field] ?? {};
    const key = uuid || randomUUID();
    if (typeof current !== 'object' || Array.isArray(current)) throw new MediaPaused();
    for (const [id, other] of Object.entries(current)) {
      if (!other?.request || !other.video) throw new MediaPaused();
      if (id === key || other.video !== video) continue;
      if (other.request === request || (labels && other.index && index)) throw new MediaPaused();
    }
    const record = {
      source: Info.witness(info), capture: digest([info.meeting_id, info.started_at, info.capture_session_id]),
      owner: info.media_owner, collection: info.collection_id, video, request, step,
      revision: revision(info),
      ...(labels ? { index, ...(saved && { named: saved.request }) } : { start: input[0], end: input[1] }),
    };
    info[field] = { ...current, [key]: record };
    store.commitInfo(file, info, { intent: true, requires: [field, 'export', 'media_owner', ...(labels ? ['title','title_source','title_revision','label'] : [])] });
    uuid = key;
    if (step === 'name') namedRevision = record.revision;
    saved = record;
  }
  function complete(info, patch) {
    validate(info);
    const next = { ...info, ...patch };
    if (saved) {
      next[field] = { ...info[field] };
      delete next[field][uuid];
      if (!Object.keys(next[field]).length) delete next[field];
    }
    return next;
  }
  // Keep the same durable reservation across backoff. No retry here can
  // reach the paid index or clip calls, even after the last name failure.
  async function sendName(input, send) {
    if (!labels || !input.name || saved) throw new MediaPaused();
    reserve('name', input);
    for (let i = 0; ; i++) {
      try { return await send(); }
      catch (error) {
        if (!canRetryLabelNameUpdate(error, saved, i, delays)) throw error;
        await wait(delays[i]);
        const latest = guard();
        validate(latest);
        if (!matchesTitle(latest) || saved.request !== digest([video, 'name', input])) throw new MediaPaused();
        // Compare the full snapshot inside the gate before another send.
        store.commitInfo(file, latest, { strict: true });
      }
    }
  }
  return { reserve, sendName, complete, matchesTitle, id: () => uuid };
}

module.exports = { attempt };
