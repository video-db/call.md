'use strict';

// Calls, recording recovery and video reads share the same player policy.
const { SERVERS, SERVER_SETS } = require('./release');
const PLAYER_BASE = 'https://console.videodb.io/player';

function safeUrl(u) {
  return typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : null;
}

/**
 * The sites a call's page may embed a player from: VideoDB's own player, and the player of the
 * servers this copy runs against when those are another set (a development run). The page's
 * content policy lists the same hosts and no other, so a page written on the real servers can
 * frame nothing but VideoDB's player.
 */
function playerHosts(servers = SERVERS) {
  const hosts = [];
  for (const set of [SERVER_SETS.production, servers]) {
    try {
      const u = new URL(set && set.player);
      if (u.protocol === 'https:' && !hosts.includes(u.host)) hosts.push(u.host);
    } catch {
      // a set without a player adds nothing
    }
  }
  return hosts;
}

/**
 * The recording's own link as Copy link gives it out (here, on the browser call page, and in the app window), or null:
 * https on VideoDB's player or console, or the servers this copy runs against, with no user name or password.
 */
function playerLink(url, servers = SERVERS) {
  if (!safeUrl(url)) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    const watch = playerHosts(servers).includes(u.host) && ['/watch', '/embed'].includes(u.pathname);
    const consoleHost = u.host === 'console.videodb.io' || (servers?.console && u.host === new URL(servers.console).host);
    if (!watch && !(consoleHost && u.pathname === '/player')) return null;
    const targets = u.searchParams.getAll(watch ? 'v' : 'url');
    if (targets.length !== 1) return null;
    const [target] = targets;
    return /^[A-Za-z0-9_-]+$/.test(target) || validStream(target) ? u.href : null;
  } catch {
    return null;
  }
}

function playable(record) {
  return record?.status === 'ready' && Boolean(playerLink(record.player_url));
}

function validStream(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return false;
  try {
    return Boolean(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * The stream a call's page may play itself, or null: an https address with a host. One rule for the page that draws the
 * player (lib/review.js renderSharedHtml) and for the queue that checks what was drawn (lib/pages.js), so a stream the
 * one would draw is never one the other refuses.
 */
function pageStream(value) {
  return safeUrl(value) && validStream(value) ? value : null;
}

/** A player link for any stream, in the same player the account's own links use. */
function playerUrlFor(streamUrl, examplePlayerUrl) {
  if (!validStream(streamUrl)) return null;
  if (examplePlayerUrl) {
    try {
      const u = new URL(examplePlayerUrl);
      if (u.searchParams.has('v')) {
        u.searchParams.set('v', streamUrl);
        return u.toString();
      }
      if (u.searchParams.has('url')) {
        u.searchParams.set('url', streamUrl);
        return u.toString();
      }
    } catch {
      // fall through to the default player
    }
  }
  return `${PLAYER_BASE}?url=${encodeURIComponent(streamUrl)}`;
}

function playbackLinks(video) {
  const streamUrl = validStream(video?.streamUrl) ? video.streamUrl : null;
  const playerUrl = playerLink(video?.playerUrl) || playerUrlFor(streamUrl);
  return { streamUrl, playerUrl };
}

module.exports = { safeUrl, playerHosts, playerLink, playable, validStream, pageStream, PLAYER_BASE, playerUrlFor, playbackLinks };
