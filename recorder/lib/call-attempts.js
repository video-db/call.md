'use strict';

/**
 * Requests about a call's video that VideoDB may have carried out although no answer came: a new name, and a clip cut
 * from the recording. Each is noted in the call's record before it is sent, and the note goes with a clear answer.
 * Delete waits for them (delete-checks.js).
 *   label_attempts        { <video id>: { at } }   the same name twice does no harm, so it is sent again
 *   direct_clip_attempts  { <uuid>: { at } }       never sent again by itself
 */

const { randomUUID } = require('node:crypto');

const mapOf = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

const has = (info, field, key) => Object.hasOwn(mapOf(info?.[field]), key);
const noted = (info, field, key, at) => ({ ...info, [field]: { ...mapOf(info[field]), [key]: { at: new Date(at).toISOString() } } });
/** The record without this note. */
function settled(info, field, key) {
  if (!has(info, field, key)) return info;
  const { [key]: _, ...rest } = info[field];
  const next = { ...info, [field]: rest };
  if (!Object.keys(rest).length) delete next[field];
  return next;
}

const LABEL = 'label_attempts', CLIP = 'direct_clip_attempts';
module.exports = {
  renameOwed: (info, video) => has(info, LABEL, video),
  noteRename: (info, video, at = Date.now()) => noted(info, LABEL, video, at),
  renameSettled: (info, video) => settled(info, LABEL, video),
  /** Videos this call had before, whose name was on its way when another took their place. */
  renamedVideos: info => Object.keys(mapOf(info[LABEL])),
  newClip: () => randomUUID(),
  noteClip: (info, id, at = Date.now()) => noted(info, CLIP, id, at),
  clipSettled: (info, id) => settled(info, CLIP, id),
};
