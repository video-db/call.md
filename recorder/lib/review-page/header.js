'use strict';

/**
 * The top of the browser call page: the app bar (Call.md, Powered by VideoDB, the theme menu), the call's title and
 * when it was, Copy link, the recording, and the links to ask about the call.
 */

const { askLinks, dur, playerLink, NO_MICROPHONE, NO_SIDE } = require('../review');
const { timeLeft } = require('../menus'); // the same words as the menu's sending line
const { MARKS } = require('../../ui/marks'); // the assistants' marks, as on the controls
const { esc, ICONS, embeddedAssets, listNames } = require('./util');

/** A link that leaves the page: https opens a new tab; the Claude app's link opens in place, as a new tab would stay behind empty. */
function outLink(href, cls, html) {
  const web = href.startsWith('https://');
  return `<a${cls ? ` class="${cls}"` : ''} href="${esc(href)}"${web ? ' target="_blank"' : ''} rel="noopener noreferrer">${html}${web ? '<span class="sr-only"> (opens in a new tab)</span>' : ''}</a>`;
}

/**
 * The line under "Ask about this call", for the links there are (askLinks): what Claude opens with, and what needs
 * VideoDB connected (the Connect card below says how, when it is there).
 */
function askSub(links, connectBelow) {
  const of = (id) => links.find((l) => l.id === id);
  const files = of('claude-files');
  const chat = of('claude');
  const gpt = of('chatgpt');
  const where = connectBelow ? ' (below)' : ' there';
  const parts = ['Get the decisions, owners and next steps.'];
  if (files) parts.push('Claude opens this meeting\u2019s folder in Claude Cowork, on paid Claude plans, and asks you first.');
  if (files && chat) parts.push(`On any plan, ${outLink(chat.href, '', 'ask in a Claude chat')} with VideoDB connected there.`);
  const needs = [!files && chat ? 'Claude' : null, gpt ? 'ChatGPT' : null].filter(Boolean);
  if (needs.length) parts.push(`${needs.join(' and ')} ${needs.length > 1 ? 'need' : 'needs'} VideoDB connected${where}.`);
  return parts.join(' ');
}

/** Ask about this call: Claude (with the meeting's folder where it can) and ChatGPT, under the recording. */
function renderAsk(model) {
  const links = askLinks(model);
  if (!links.length) return '';
  const claude = links.find((l) => l.id === 'claude-files') || links.find((l) => l.id === 'claude');
  const gpt = links.find((l) => l.id === 'chatgpt');
  const marks = [claude ? 'claude' : null, gpt ? 'chatgpt' : null].filter(Boolean);
  const icons = marks.map((id, i) => `<span class="lg ${i ? 'ai-badge' : marks.length > 1 ? 'ai-main' : 'ai-solo'}">${MARKS[id]}</span>`).join('');
  const buttons = [claude ? outLink(claude.href, 'btn btn-app', 'Ask Claude') : '', gpt ? outLink(gpt.href, 'btn btn-app', 'Ask ChatGPT') : ''].join('');
  const connectBelow = Boolean(model.connect && model.connect.links.length);
  return `<section class="ask-card" aria-labelledby="ask-h"><div class="ask-row"><span class="ask-icons" aria-hidden="true">${icons}</span><div class="ask-text"><h2 class="ask-title" id="ask-h">Ask about this call</h2><p class="ask-sub">${askSub(links, connectBelow)}</p></div><div class="ask-btns">${buttons}</div></div><p class="ask-fallback" id="ask-fallback" role="status"></p></section>`;
}

/** Once the recording is a video in the account: connect VideoDB to Claude and ChatGPT, from one Connect menu. */
function renderConnect(model) {
  const c = model.connect;
  if (!c) return '';
  const menu = c.links.length
    ? `<button class="split-btn" type="button" popovertarget="connect-menu"><span class="sb-label">Connect</span><span class="sb-caret">${ICONS.down}</span></button><div class="menu cc-menu" id="connect-menu" popover>${c.links
        .map((l) => `<a class="cc-item" href="${esc(l.href)}" target="_blank" rel="noopener noreferrer"><span class="lg" aria-hidden="true">${MARKS[l.id] || ''}</span>${esc(l.label)}<span class="cc-ext">${ICONS.external}</span><span class="sr-only"> (opens in a new tab)</span></a>`)
        .join('')}${c.account ? `<p class="cc-note">${esc(c.account)}</p>` : ''}</div>`
    : '';
  return `<section class="connect-card" id="connect" aria-labelledby="connect-h"><span class="cc-icon" aria-hidden="true">${ICONS.plug}</span><div class="cc-text"><h2 class="cc-title" id="connect-h">Find all your recordings in Claude and ChatGPT</h2><p class="cc-sub">${esc(c.note)}</p></div>${menu}</section>`;
}

/** The bar over the page: the wordmark, and the theme menu (System follows the computer; Light and Dark keep). */
function renderAppBar() {
  const option = (value, label, glyph, checked) =>
    `<label class="menu-item"><input type="radio" name="theme" id="theme-${value}" value="${value}"${checked ? ' checked' : ''}><span class="mi-check">${ICONS.check}</span>${glyph}<span class="mi-label">${label}</span></label>`;
  return `<header class="appbar"><div class="brandbar"><a class="logo" href="#top" aria-label="Call.md">${embeddedAssets().wordmark}</a><span class="brand-sep" aria-hidden="true"></span><p class="presented"><span class="presented-k">Powered by</span> <span class="presented-by">VideoDB</span></p></div><div class="theme"><button class="icon-btn" type="button" popovertarget="theme-menu" aria-label="Theme"><span class="ti ti-sun">${ICONS.sun}</span><span class="ti ti-moon">${ICONS.moon}</span></button><div class="menu" id="theme-menu" popover><fieldset><legend class="menu-label">Theme</legend>${option('light', 'Light', ICONS.sun)}${option('dark', 'Dark', ICONS.moon)}${option('system', 'System', ICONS.monitor, true)}</fieldset></div></div></header>`;
}

/** When the call was: the date and the time it ran, in the reader's own format (system locale). */
function whenLine(model) {
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(new Date(model.startedAt));
  const times = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).formatRange(new Date(model.startedAt), new Date(Math.max(model.startedAt, model.endedAt)));
  const item = (glyph, html) => `<span class="when-item">${glyph}<span>${html}</span></span>`;
  return [
    item(ICONS.calendar, `${esc(date)} · <span class="nowrap">${esc(times)}</span>`),
    item(ICONS.clock, `<span class="sr-only">Length: </span>${esc(dur(model.durationSec))}`),
    model.attendees.length ? item(ICONS.users, `<span class="sr-only">With: </span>${esc(listNames(model.attendees))}`) : '',
  ].join(' ');
}

/**
 * Copy recording link, when the recording has a link that may be given out (the same check as the app window's). Its
 * tip says what that link is: anyone with it can play the recording, whoever the page itself is shared with.
 */
function copyLinkButton(model) {
  const link = model.recording.status === 'ready' ? playerLink(model.recording.playerUrl, model.servers) : null;
  if (!link) return '';
  return `<span class="copy-wrap"><button class="btn btn-ask top-open" type="button" data-copy="${esc(link)}" aria-describedby="copy-tip">${ICONS.link}${ICONS.copied}<span class="lbl-copy">Copy recording link</span><span class="lbl-done" aria-hidden="true">Copied</span></button><span class="tip tip-r copy-tip" id="copy-tip" role="tooltip">Anyone with this link can play the recording</span></span><span class="sr-only" id="link-copy-status" role="status"></span>`;
}

/** What a recording that isn't whole lacks: a part of the call, a side's sound, the rest of its video, or else its end. "Your microphone" would speak to every reader of a shared page. */
const partialNote = ({ recording, video }, shared) => {
  if (!recording.partial) return '';
  const lacks = [
    recording.partMissing && 'Part of this call is missing from the recording.',
    shared && recording.missingSound === NO_MICROPHONE ? NO_SIDE : recording.missingSound,
    video && recording.partialReason === 'video_dropout' && 'The video stopped partway. The audio runs to the end.',
  ].filter(Boolean);
  return lacks.join(' ') || 'It stopped early, so the end of the call may be missing.';
};

function renderHeader(model, { shared = false, streamUrl, statusLine } = {}) {
  let action = '';
  const lacks = model.recording.status === 'ready' ? partialNote(model, shared) : '';
  if (shared) {
    if (statusLine) {
      const ring = model.pageStage === 'failed' ? '' : '<span class="ring" aria-hidden="true"></span>';
      action = `<div class="player player-wait" role="status"><div>${ring}<b>${esc(statusLine)}</b></div></div>`;
    } else if (streamUrl) action = `<div class="player"><video controls playsinline preload="metadata" data-src="${esc(streamUrl)}" title="Recording"></video></div>${lacks ? `<span class="btn-note">${esc(lacks)}</span>` : ''}`;
    else {
      // No stream to play here but a player link Calls would open too. The page's script shows it and opens it in a new
      // tab; where the frame allows no new tab (VideoDB's, today), it shows the link to copy instead (sharedPlayerLink).
      const player = model.recording.status === 'ready' ? playerLink(model.recording.playerUrl, model.servers) : null;
      if (player) {
        const verb = model.video ? 'Watch the recording' : 'Listen to the recording';
        // The warning about what is missing stays when the player note hides (the link to copy then replaces only the note).
        const early = lacks ? `<span class="btn-note" data-player-early hidden>${esc(lacks)}</span>` : '';
        action = `<a class="btn" href="${esc(player)}" target="_blank" rel="noopener noreferrer" data-player="${model.video ? 'watch' : 'listen'}" hidden>${ICONS.play}<span>${verb}</span></a><span class="btn-note" data-player-note hidden>Opens in the VideoDB player.</span>${early}<p class="play-copy" id="play-copy" hidden><span class="play-hint" role="status" aria-live="polite"></span><span class="play-url"></span></p>`;
      }
    }
  } else if (model.recording.status === 'ready') {
    const verb = model.video ? 'Watch the recording' : 'Listen to the recording';
    const early = lacks ? ` ${lacks}` : '';
    if (model.embed) {
      const coachNote = model.pending.coach ? " The coach's take is still being written: reload this page in a minute to see it." : '';
      const note = `${early}${coachNote}`.trim();
      action = `<div class="player"><p class="player-msg" id="player-msg" role="status"></p><iframe src="${esc(model.embed)}" title="${esc(verb)}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="no-referrer"></iframe></div>${note ? `<span class="btn-note">${esc(note)}</span>` : ''}`;
    } else {
      action = `<a class="btn" href="${esc(model.recording.playerUrl)}" target="_blank" rel="noopener noreferrer">${ICONS.play}<span>${verb}</span></a><span class="btn-note">Opens in the VideoDB player.${esc(early)}</span>`;
    }
  } else if (model.recording.status === 'pending' && model.pending.recording && model.recording.delivery) {
    // The player's place, while it processes: the page swaps the player in by itself.
    action = `<div class="player player-wait" role="status"><div><span class="ring" aria-hidden="true"></span><b>${esc(deliveryLabel(model.recording.delivery))}</b><span class="btn-note">${esc(deliveryNote(model.recording.delivery))}</span></div></div>`;
  } else if (model.recording.status === 'pending' && model.pending.recording) {
    action = `<div class="player player-wait" role="status"><div><span class="ring" aria-hidden="true"></span><b>Processing the recording</b><span class="btn-note">This usually takes a few minutes. This page updates by itself.</span></div></div>`;
  } else if (model.recording.status === 'pending' && model.recording.delivery) {
    action = '<span class="btn-note">The recording is still processing. It finishes while Call.md is open. Open this call from Recent Calls in the Call.md menu later to check again.</span>';
  } else if (model.recording.status === 'pending') {
    action = '<span class="btn-note">The recording link is not ready yet. Open this call from Recent Calls in the Call.md menu later to check again.</span>';
  } else if (model.recording.status === 'failed') {
    action = model.recording.file
      ? '<span class="btn-note">The recording could not be processed. The transcript and the notes are saved.</span>'
      : '<span class="btn-note">The recording could not be prepared.</span>';
  } else if (model.recording.status === 'live') {
    action = '<span class="btn btn-wait" aria-disabled="true"><span class="rec-dot"></span><span>Still recording</span></span>';
  }
  return `<header class="top" id="top">
  <div class="top-head"><div class="top-text"><p class="brand"><span class="brand-dot"></span>Call review</p>
  <h1 dir="auto">${esc(model.title)}</h1>
  <p class="when">${whenLine(model)}</p></div>${shared ? '' : copyLinkButton(model)}</div>
  ${action ? `<div class="actions">${action}</div>` : ''}
  ${shared ? '' : renderAsk(model) + renderConnect(model)}
</header>`;
}

/**
 * The waiting button after Stop. Call.md says processing, as Record.md and Call.md 1.1.0 do: never
 * sending, uploading or where the recording is.
 */
function deliveryLabel(d) {
  if (d.state === 'retrying') return 'Waiting for a connection';
  if (d.state === 'sending') {
    const line = d.percent !== null && d.percent > 0 && d.percent < 100 ? `Processing: ${d.percent}%` : 'Processing the recording';
    const left = timeLeft(d.endsAt, Number.isFinite(d.now) ? d.now : Date.now());
    return left ? `${line} · ${left}` : line;
  }
  return 'Processing the recording';
}

/** And the line beside it: how long, and that Call.md has to stay open for it. */
function deliveryNote(d) {
  if (d.state === 'retrying') return 'Call.md carries on by itself once VideoDB can be reached. This page updates by itself.';
  return "This usually takes a few minutes. Keep Call.md open until it's ready. This page updates by itself.";
}

module.exports = { renderAppBar, renderHeader, askSub };
