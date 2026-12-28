'use strict';

/**
 * What a call's record says was made for it in VideoDB. Nothing here asks VideoDB or changes anything.
 * A record that doesn't name what was made is never read as "there is nothing".
 */

// Earlier versions discarded the track list on a failed mix and the
// upload handle on timeout. Absence in those records is not proof of removal.
function unknownMedia(exp) {
  if (!exp) return false;
  if (exp.media_unknown) return true;
  if (exp.reason === 'mix_failed' && !exp.tracks?.some(track => track.asset_id)) return true;
  if (exp.source === 'mix' && exp.reason === 'no_audio' && !exp.tracks) return true;
  return exp.save?.reason === 'timeout' && !exp.video_id && !exp.save.job_url && !exp.save.no_job;
}

const { renamedVideos } = require('./call-attempts');

const validAsset = value => typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);

function validJob(url) {
  if (typeof url !== 'string' || !url.startsWith('https://') || !URL.canParse(url)) return false;
  const { username, password, search, hash } = new URL(url);
  return !username && !password && !search && !hash;
}

/**
 * { assets, jobs, sent, file }, or null when the record doesn't name everything that was made.
 * assets: the ids of its video and sound files. jobs: { kind, url } of finished or lost work whose answer names
 * one more, or says that there is none. sent: it was recorded into a file that was to be sent, so the capture program
 * may still have one. file: the same, and no video is named.
 */
function madeFor(info) {
  const assets = new Set(), jobs = new Map();
  let whole = true, sent = Boolean(info.capture_local || info.capture_unsure);
  const asset = id => {
    if (id === undefined || id === null) return;
    if (validAsset(id)) assets.add(id);
    else whole = false;
  };
  const job = (kind, url) => {
    if (validJob(url)) jobs.set(kind + ' ' + url, { kind, url });
    else whole = false;
  };
  const collect = exp => {
    if (!exp) return;
    if (exp.status === 'starting' || unknownMedia(exp)) whole = false;
    if (exp.source === 'file' || exp.stage === 'delivering') sent = true;
    asset(exp.video_id);
    asset(exp.label?.video_id);
    for (const track of exp.tracks || []) {
      asset(track.asset_id);
      if (track.asset_id) continue;
      if (track.job_url) job('export', track.job_url);
      else if (track.state === 'pending' || unknownMedia(track)) whole = false;
    }
    if (exp.render?.job_url) job('render', exp.render.job_url);
    const { save } = exp;
    if (save?.stage === 'file') {
      if (save.job_url) job('download', save.job_url);
    } else if (save && !exp.video_id && !save.no_job && (save.stage === 'video' || save.reason === 'timeout')) job('upload', save.job_url);
    collect(exp.resume);
    collect(exp.result);
  };
  collect(info.export);
  collect(info.label);
  for (const id of renamedVideos(info)) asset(id); // one that another video of this call replaced since
  if (!whole) return null;
  return { assets: [...assets], jobs: [...jobs.values()], sent, file: sent && !info.export?.video_id };
}

/**
 * What the dialog and the notices of a Delete may say about this call (ui/delete-words.js), by the ids in its record.
 * page: it has a call page. video, sounds: what is in VideoDB of it. links: a link to the recording or a clip was made.
 * session: it was transcribed live. file: it was sent as a file, so VideoDB never kept its live sound.
 * late: its record names no video, and VideoDB may have made one all the same. A Delete asks the session (confirm).
 */
function whatIs(info) {
  const all = [];
  for (const add of [info.export, info.label]) for (let exp = add; exp && !all.includes(exp); exp = exp.resume || exp.result) all.push(exp, exp.result);
  const of = all.filter(Boolean), exp = info.export;
  const file = exp?.source === 'file' || Boolean(info.capture_local || info.capture_unsure || exp?.stage === 'delivering');
  const tracks = of.flatMap(from => (Array.isArray(from.tracks) ? from.tracks : []));
  const video = file || of.some(from => from.video_id || from.label?.video_id || from.save?.job_url), session = Boolean(info.capture_session_id);
  return {
    page: Boolean(info.shared_page?.id),
    video,
    sounds: tracks.some(track => track?.asset_id || track?.job_url),
    links: of.some(from => from.stream_url || from.player_url) || Boolean(info.clips?.length),
    session,
    file,
    late: session && !video,
  };
}

module.exports = { unknownMedia, madeFor, whatIs };
