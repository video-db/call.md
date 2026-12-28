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
 * { assets, jobs, file }, or null when the record doesn't name everything that was made.
 * assets: the ids of its video and sound files. jobs: { kind, url } of finished or lost work whose answer names
 * one more, or says that there is none. file: the recording was to be sent as a file, and no video is named.
 */
function madeFor(info) {
  const assets = new Set(), jobs = new Map();
  let whole = true;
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
  const exp = info.export;
  const file = !exp?.video_id && Boolean(info.capture_local || info.capture_unsure || exp?.source === 'file' || exp?.stage === 'delivering');
  return { assets: [...assets], jobs: [...jobs.values()], file };
}

module.exports = { unknownMedia, madeFor };
