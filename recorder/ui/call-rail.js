'use strict';

/* A call's page, the right column (app.html loads it before app.js): the player with the call's pins on a thin track
 * under it, Ask, who spoke and pinned moments (the coach's moments are on Coach). The player is VideoDB's own, embedded only from a link app.js has
 * checked (safeEmbed), and never reloaded by a refresh. Its page is another site's, so nothing can be drawn on its own
 * scrubber: the pins sit on a track of the call's length below it. */
(function (root) {
  const F = root && root.CallFormat ? root.CallFormat : require('./call-format');
  const { list, text, finite, sec, percent, clock } = F;

  /** Ask's three suggested questions about a call. */
  const ASK_SUGGESTIONS = Object.freeze(['Draft the follow-up email', 'What did we decide, and who owns it?', 'What questions are still open?']);
  /**
   * The assistant Ask opens: the one picked in Settings, Assistants, or by the first pick (state.askDefault), else
   * none: { id: null } and Ask offers Claude and ChatGPT, as the transcript side panel's Ask. { id, name }.
   */
  function askAssistant(state) {
    const id = state && (state.askDefault === 'claude' || state.askDefault === 'chatgpt') ? state.askDefault : null;
    return { id, name: id === 'chatgpt' ? 'ChatGPT' : id ? 'Claude' : null };
  }

  /**
   * Answers in Call.md (preview), from the window's state (answerHere, main.js): here, "Or answer here with Codex" can
   * answer on the page with Codex on this computer (ui/ask-here.js); later, a recording runs, so it waits for the call.
   */
  function answerHere(state) {
    const here = Boolean(state && state.answerHere && state.answerHere.on === true);
    return { here, later: here && Boolean(state.recording && state.recording.active) };
  }

  /** The call's pins that can be shown, in time order: [{ at, name, text }]. */
  function pinList(pins) {
    return list(pins).filter((p) => p && sec(p.at) !== null && text(p.text)).map((p) => ({ at: p.at, name: text(p.name), text: p.text })).sort((a, b) => a.at - b.at);
  }
  /** The pins as marks on a track as long as the recording: [{ at, left (percent), name, text }]. */
  function pinMarkers(pins, durationSec) {
    if (!finite(durationSec) || durationSec <= 0) return [];
    return pinList(pins).filter((p) => p.at < durationSec).map((p) => ({ ...p, left: Math.round((p.at / durationSec) * 10000) / 100 }));
  }

  function talkRows(model) {
    const metrics = model.metrics || {}, heard = metrics.heardSec || {};
    const me = Math.max(0, Number(heard.me) || 0), them = Math.max(0, Number(heard.them) || 0);
    const ratio = metrics.talkRatio && metrics.talkRatio.me;
    if (model.talkShareKnown === false || (!finite(ratio) && !(me + them))) return [];
    // Use the same unmuted-time share as the exported review. Named speakers split their side's share,
    // rather than making speech from a muted interval count against the other side.
    const mine = percent((finite(ratio) ? ratio : me / (me + them)) * 100);
    const rows = [{ name: 'You', percent: mine, me: true }];
    const named = list(model.people).filter((p) => p && finite(p.sec) && p.sec > 0);
    const total = named.reduce((sum, p) => sum + p.sec, 0);
    if (total > 0) rows.push(...named.map(p => ({ name: text(p.label) || 'Them', percent: percent((100 - mine) * p.sec / total) })));
    else rows.push({ name: 'Them', percent: 100 - mine });
    return rows;
  }

  /** Who spoke, compact: the rows by share (largest first, ties as they came), the top three in a line, and whether a list can open. */
  function talkSummary(rows) {
    const byShare = rows.map((row, i) => ({ row, i })).sort((a, b) => b.row.percent - a.row.percent || a.i - b.i).map(({ row }) => row);
    const top = byShare.slice(0, 3), more = byShare.length - top.length;
    return { byShare, line: top.map((r) => `${r.name} ${r.percent}%`).join(' · ') + (more ? ` · +${more} more` : ''), expandable: byShare.length > 2 };
  }

  function partialWarning({ recording, video }) {
    if (!recording?.partial) return null;
    // A general writer failure can also cut off the audio.
    if (video && recording.partialReason === 'video_dropout') {
      return 'The video stopped partway. The audio runs to the end.';
    }
    return 'The recording ended early. The end of this call may be missing.';
  }

  /** What the player slot shows when there is no embedded player frame: media progress, media failure, external ready link, or no recording. */
  function playerPlaceholder(model, { summaryReady = false } = {}) {
    const m = model || {}, recording = m.recording || {};
    const readyNote = m.hasSpeech && summaryReady
      ? 'Transcript & summary are ready'
      : m.hasSpeech
        ? 'Transcript is ready'
        : summaryReady
          ? 'Summary is ready'
          : null;
    if (recording.status === 'pending') {
      const p = percent(recording.delivery && recording.delivery.percent);
      return { kind: 'processing', title: p === null ? 'Processing recording' : 'Recording', percent: p, spinner: p === null, note: null, action: null };
    }
    if (recording.status === 'failed') {
      return { kind: 'failed', title: 'Couldn’t process the recording', percent: null, spinner: false, note: readyNote, action: { type: 'open-folder', label: 'Open folder', tonal: false } };
    }
    if (recording.status === 'ready' && recording.playerUrl) {
      return { kind: 'external', title: 'Recording ready', percent: null, spinner: false, note: null, action: { type: 'open-player', label: 'Open recording', tonal: true } };
    }
    if (recording.status === 'live') {
      return { kind: 'live', title: 'Recording in progress', percent: null, spinner: true, note: null, action: null };
    }
    return { kind: 'none', title: 'No recording', percent: null, spinner: false, note: readyNote, action: null };
  }

  function renderPlayer(ctx) {
    const { doc, el, button, S } = ctx, m = S.model, slot = doc.getElementById('player-slot'), url = ctx.safeEmbed(m);
    if (url && url === S.playerUrl && slot.querySelector('iframe')) return;
    S.playerUrl = url; slot.replaceChildren();
    if (url) {
      const frame = el('iframe', 'player'); frame.title = 'Call recording'; frame.id = 'recording-player';
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation'); frame.setAttribute('allow', 'autoplay; fullscreen'); frame.referrerPolicy = 'no-referrer'; frame.allowFullscreen = true; frame.src = url; slot.append(frame);
      const warning = partialWarning(m);
      if (warning) slot.append(el('p', 'fine failure', warning));
      return;
    }
    const summaryReady = Boolean(ctx.page && ctx.page.summary && ['ready', 'markdown'].includes(ctx.page.summary.summaryState(m).kind));
    const ph = playerPlaceholder(m, { summaryReady });
    const box = el('div', 'player-placeholder');
    if (ph.spinner) {
      const spin = el('span', 'status-spin'); spin.setAttribute('aria-hidden', 'true');
      box.append(spin);
    }
    const title = el('span', 'ph-title');
    if (ph.kind === 'processing' && ph.percent !== null) {
      title.id = 'player-percent';
      title.append(doc.createTextNode('Recording · '), ctx.counting('player', ph.percent));
      const bar = el('div', 'ph-bar'), fill = el('i');
      bar.setAttribute('aria-hidden', 'true');
      fill.style.width = `${ph.percent}%`;
      bar.append(fill);
      box.append(title, bar);
    } else {
      title.textContent = ph.title;
      box.append(title);
    }
    if (ph.note) box.append(el('span', 'ph-note', ph.note));
    if (ph.action) box.append(button(ph.action.label, ph.action.tonal ? 'act-btn tonal' : 'act-btn', () => ctx.action({ type: ph.action.type, id: S.selected })));
    slot.append(box);
  }
  /** The thin track under the player, with a mark at each pin: a click plays it, pointing at it shows its words. */
  function renderTrack(ctx) {
    const { doc, button, S } = ctx, m = S.model, track = doc.getElementById('pin-track');
    const marks = ctx.safeEmbed(m) ? pinMarkers(m.pins, m.durationSec) : [];
    track.replaceChildren(); track.hidden = !marks.length;
    for (const mark of marks) {
      const b = button('', 'pin-mark', () => ctx.seek(mark.at, b)); b.style.left = `${mark.left}%`;
      b.setAttribute('aria-label', `Play the pinned moment at ${clock(mark.at)}`);
      b.addEventListener('pointerenter', () => ctx.quoteShow(b, mark.text, mark.at)); b.addEventListener('pointerleave', () => ctx.quoteHide(b));
      b.addEventListener('focus', () => ctx.quoteShow(b, mark.text, mark.at)); b.addEventListener('blur', () => ctx.quoteHide(b));
      track.append(b);
    }
  }
  /** Pinned moments, each a row that plays it: the pin, the time and the words. */
  function renderPins(ctx, box) {
    const { el, button, S } = ctx, pins = pinList(S.model.pins);
    if (!pins.length) return;
    box.append(el('h3', '', 'Pinned moments'));
    for (const pin of pins) {
      const row = button('', 'pin-row', () => ctx.seek(pin.at, row)); row.setAttribute('aria-label', `Play from ${clock(pin.at)}: ${pin.text}`);
      row.append(ctx.icon('pin'), el('span', 'at', clock(pin.at)), el('span', 'said', `“${pin.text}”`));
      box.append(row);
    }
  }
  /**
   * Ask: a box for the person's question and three suggestions; each opens a new chat about this call in the chosen
   * assistant, with that question (main.js askIn). With Answers in Call.md on, a quieter "Or answer here with Codex"
   * under the suggestions opens a field of its own (ui/ask-here.js), which Codex answers on this computer after a
   * consent asked once. It is drawn once for the page, so a refresh never takes a question being typed; only the
   * names, Answers in Call.md and the account follow the state (updateAsk).
   */
  function renderAsk(ctx) {
    const { doc, el, button, S } = ctx, box = doc.getElementById('ask-box');
    if (box.childElementCount) { updateAsk(ctx); return; }
    const ask = (question) => { const q = question.trim(); if (q) ctx.action({ type: 'ask', assistant: askAssistant(S.state).id, id: S.selected, question: q }); return Boolean(q); };
    const field = el('div', 'askin'), input = el('input'); input.id = 'ask-input'; input.type = 'text'; input.maxLength = 500; input.autocomplete = 'off';
    const go = button('', 'go', () => { if (ask(input.value)) { input.value = ''; go.disabled = true; } }); go.disabled = true; go.setAttribute('aria-label', 'Ask'); go.append(ctx.icon('up'));
    input.addEventListener('input', () => { go.disabled = !input.value.trim(); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go.click(); } });
    field.append(input, go);
    const suggestions = el('div', 'sugg');
    for (const question of ASK_SUGGESTIONS) suggestions.append(button(question, '', () => ask(question)));
    const toggle = button('', 'link here-toggle'); toggle.id = 'ask-here-toggle'; toggle.hidden = true; toggle.setAttribute('aria-controls', 'ask-here-form'); toggle.setAttribute('aria-expanded', 'false');
    const foot = el('p', 'askfoot');
    const panel = el('div', 'askbox'); panel.append(field, suggestions, toggle, hereField(ctx), consentBox(ctx), answerCard(ctx, ask), foot);
    box.append(el('h3', '', 'Ask about this call'), panel);
    updateAsk(ctx);
  }
  /** Answers in Call.md's field: #ask-here, its send button, and Stop, which takes the send button's place while it answers. */
  function hereField(ctx) {
    const { doc, el, button } = ctx, form = doc.createElement('form'), input = el('input');
    form.className = 'askin'; form.id = 'ask-here-form'; form.hidden = true;
    input.id = 'ask-here'; input.type = 'text'; input.maxLength = 500; input.autocomplete = 'off'; input.setAttribute('aria-label', 'Ask Codex about this call');
    const go = el('button', 'go'); go.type = 'submit'; go.disabled = true; go.setAttribute('aria-label', 'Ask'); go.append(ctx.icon('up'));
    const stop = button('Stop', 'ask-stop'), mark = el('i'); stop.id = 'ask-here-stop'; stop.hidden = true; mark.setAttribute('aria-hidden', 'true'); stop.prepend(mark);
    input.addEventListener('input', () => { go.disabled = input.disabled || !input.value.trim(); });
    // ui/ask-here.js reads the question first, as the submit goes down to the form; the box then empties, unless
    // an answer is still coming and the question was not taken.
    form.addEventListener('submit', (e) => { e.preventDefault(); if (stop.hidden) { input.value = ''; go.disabled = true; } });
    form.append(input, go, stop);
    return form;
  }
  /**
   * The consent asked once before an engine's first answer (ui/ask-here.js shows it when main says needsConsent): what
   * it reads and where that goes, in main's words for that engine (lib/answer-here.js consentText), with Answer with …
   * and Not now.
   */
  function consentBox(ctx) {
    const { el, button } = ctx, box = el('div', 'here-consent'), text = el('p'), btns = el('div', 'here-consent-btns');
    box.id = 'ask-here-consent'; box.hidden = true; text.id = 'ask-here-consent-text';
    const ok = button('Answer', 'button primary small'), cancel = button('Not now', 'button small'); ok.id = 'ask-here-consent-ok'; cancel.id = 'ask-here-consent-cancel';
    btns.append(cancel, ok); box.append(text, btns);
    return box;
  }
  /** The chat engine in use on this computer (features.chat, lib/features.js): Codex or Claude Code. */
  function chatEngine(state) {
    const chat = state && state.features && state.features.chat;
    const e = chat && (chat.engines || []).find((x) => x.id === chat.selected);
    return e ? e.name : 'Codex';
  }
  /**
   * The answer from Codex, under the field: the question, the answer as it comes, and a quiet line saying who answered
   * and where it went, with a fix when it couldn't (How to sign in, update or install), Copy and Open in Claude (Ask,
   * with the same question). ui/ask-here.js fills it with text only and sets its state: thinking, streaming, done,
   * stopped or failed.
   */
  function answerCard(ctx, ask) {
    const { el, button } = ctx, card = el('div', 'answer'), dots = el('span', 'answer-dots'), said = el('span'), line = el('div', 'answer-meta');
    const q = el('p', 'answer-q'), body = el('p', 'answer-body');
    card.id = 'ask-here-answer'; card.hidden = true; q.id = 'ask-here-q'; body.id = 'ask-here-body'; said.id = 'ask-here-meta'; said.setAttribute('role', 'status');
    dots.setAttribute('aria-hidden', 'true'); dots.append(el('i'), el('i'), el('i'));
    const fix = button('', 'link'); fix.id = 'ask-here-fix'; fix.hidden = true;
    const copy = button('Copy', 'link'), open = button('', 'link', () => ask(q.textContent)), acts = el('span', 'answer-acts'); copy.id = 'ask-here-copy'; open.id = 'ask-here-open';
    acts.append(copy, open); line.append(said, fix, acts); card.append(q, body, dots, line);
    return card;
  }
  /** The chosen assistant's name in Ask's box and its line, Answers in Call.md's toggle, and the account. */
  function updateAsk(ctx) {
    const { doc, S } = ctx, $ = (id) => doc.getElementById(id), input = $('ask-input'), foot = doc.querySelector('#ask-box .askfoot');
    if (!input || !foot) return;
    const { name } = askAssistant(S.state), { here, later } = answerHere(S.state), field = $('ask-here'), stop = $('ask-here-stop');
    input.placeholder = name ? `Ask ${name} about this call` : 'Ask about this call'; input.setAttribute('aria-label', input.placeholder);
    foot.textContent = name ? `Opens a new chat in ${name} · change in Settings › Assistants` : 'Opens a new chat in Claude or ChatGPT';
    // Or answer here with Codex: only with Answers in Call.md on; the field it opens waits during a recording, and while
    // an answer comes (Stop shows), as ui/ask-here.js set it; a refresh never undoes that.
    const toggle = $('ask-here-toggle'), engine = chatEngine(S.state);
    toggle.hidden = !here; toggle.textContent = `Or answer here with ${engine}`;
    if (!here) { $('ask-here-form').hidden = true; $('ask-here-answer').hidden = true; $('ask-here-consent').hidden = true; toggle.setAttribute('aria-expanded', 'false'); }
    field.disabled = later || !stop.hidden; field.placeholder = later ? 'Available after the call' : `Ask ${engine} about this call`; field.setAttribute('aria-label', field.placeholder);
    doc.querySelector('#ask-here-form .go').disabled = later || !field.value.trim();
    // Signed out, Claude and ChatGPT can't read the account: Ask goes, unless Codex answers here on this computer.
    const out = !(S.state && S.state.account && S.state.account.signedIn);
    $('ask-box').hidden = out && !here;
    for (const n of [input.parentElement, doc.querySelector('#ask-box .sugg'), foot, $('ask-here-open')]) n.hidden = out;
    // A failed answer (main.js: fallback 'ask'): the same question to Claude or ChatGPT, as a button rather than a link.
    const open = $('ask-here-open'), instead = $('ask-here-answer').dataset.fallback === 'ask';
    const app = name || 'Claude or ChatGPT';
    open.textContent = instead ? `Ask ${app} instead` : `Open in ${app}`;
    open.className = instead ? 'button small' : 'link';
  }
  function renderRest(ctx) {
    const { doc, el, S } = ctx, box = doc.getElementById('rail-rest'), m = S.model; box.replaceChildren();
    const rows = talkRows(m);
    if (rows.length) renderTalk(ctx, box, rows);
    if (m.mutedNote) box.append(el('p', 'fine', m.mutedNote));
    renderPins(ctx, box);
  }
  /**
   * Who spoke: compact (one bar of everyone's share and the top three) and, with three or more, a click opens every row
   * by share. It opens compact each time a call is opened (S.talkOpen is cleared then); it stays open across refreshes.
   */
  function renderTalk(ctx, box, rows) {
    const { el, S } = ctx, sum = talkSummary(rows), head = el(sum.expandable ? 'button' : 'div', 'talk-sum'), stack = el('span', 'talk-stack');
    let step = 0;
    for (const row of sum.byShare.filter((r) => r.percent > 0)) {
      const seg = el('span', `talk-seg${row.me ? ' me' : ''}`);
      seg.style.flexGrow = String(row.percent); seg.title = `${row.name} ${row.percent}%`;
      if (!row.me) seg.style.setProperty('--step', String(step++));
      stack.append(seg);
    }
    head.append(stack, el('span', 'talk-line', sum.line));
    box.append(el('h3', '', 'Who spoke'), head);
    if (!sum.expandable) return;
    const list = el('div', 'talk-list'), chev = ctx.icon('back'), open = S.talkOpen === S.selected;
    list.id = 'talk-list'; list.hidden = !open; chev.classList.add('talk-chev');
    head.type = 'button'; head.setAttribute('aria-controls', 'talk-list'); head.setAttribute('aria-expanded', String(open)); head.append(chev);
    head.addEventListener('click', () => {
      const now = list.hidden; list.hidden = !now; head.setAttribute('aria-expanded', String(now)); S.talkOpen = now ? S.selected : null;
    });
    for (const row of sum.byShare) {
      const line = el('div', 'talk-row'), name = el('span', 'name', row.name), track = el('span', 'talk-track'), fill = el('span', `talk-fill${row.me ? ' me' : ''}`);
      name.title = row.name; fill.style.display = 'block'; fill.style.width = `${row.percent}%`; track.append(fill);
      line.append(name, track, el('span', 'talk-percent', `${row.percent}%`)); list.append(line);
    }
    box.append(list);
  }
  function render(ctx) { renderPlayer(ctx); renderTrack(ctx); renderAsk(ctx); renderRest(ctx); }

  const api = { ASK_SUGGESTIONS, askAssistant, answerHere, talkRows, talkSummary, pinList, pinMarkers, playerPlaceholder, renderPlayer, render, updateAsk };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).rail = api;
})(typeof window !== 'undefined' ? window : null);
