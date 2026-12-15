'use strict';

/* Inline playback, Ask, speakers and pins. Keep the validated player frame alive across call updates. */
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
   * Answers in Call.md (preview), from the window's state (answerHere, main.js): here, "Answer here with Codex" can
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

  // Speech coverage in each time bin, not audio amplitude.
  function speechBars(segments, duration, count = 144) {
    const bars = Array(count).fill(0);
    if (!finite(duration) || duration <= 0) return bars;
    const step = duration / count;
    for (const line of list(segments)) {
      if (!line || sec(line.start) === null || sec(line.end) === null || line.end <= line.start) continue;
      const start = line.start / step, end = Math.min(count, line.end / step);
      for (let i = Math.floor(start); i < end; i++) {
        bars[i] = Math.min(1, bars[i] + Math.min(end, i + 1) - Math.max(start, i));
      }
    }
    return bars;
  }

  function videoFrame(ctx, slot, frame, controls) {
    const { el, button, icon, RM } = ctx;
    const screen = el('div', 'screen'), thumb = button('', 'thumbnail', toggle), expand = button('', 'expand', toggle);
    screen.append(frame, thumb);
    thumb.setAttribute('aria-label', 'Expand video');
    expand.setAttribute('aria-controls', frame.id);
    function setOpen(open) {
      slot.classList.toggle('expanded', open);
      frame.inert = !open;
      thumb.hidden = open;
      expand.setAttribute('aria-expanded', String(open));
      expand.setAttribute('aria-label', open ? 'Collapse video' : 'Expand video');
      expand.replaceChildren(icon(open ? 'collapse' : 'expand'));
    }
    let fading = false;
    async function toggle() {
      if (fading) return;
      const open = !slot.classList.contains('expanded');
      const ms = parseFloat(getComputedStyle(slot).getPropertyValue('--t-view')) / 2;
      fading = RM.matches;
      if (fading) await slot.animate([{ opacity: 1 }, { opacity: 0 }], ms).finished;
      setOpen(open);
      expand.focus({ preventScroll: true });
      if (fading) await slot.animate([{ opacity: 0 }, { opacity: 1 }], ms).finished;
      fading = false;
    }
    setOpen(false);
    controls.append(expand);
    slot.prepend(screen);
  }

  function mountPlayer(ctx, slot, url) {
    const { el, button, S, icon, invoke } = ctx, id = S.selected, { signal } = S.playerEvents;
    const frame = el('iframe', 'player'); frame.title = 'Call recording'; frame.id = 'recording-player';
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
    frame.setAttribute('allow', 'autoplay; fullscreen'); frame.referrerPolicy = 'no-referrer'; frame.allowFullscreen = true;
    const loading = el('div', 'processing');
    loading.setAttribute('role', 'status');
    loading.append(el('span', 'spinner'), 'Loading recording');
    slot.append(loading);
    let retry, deadline;
    function fallback() {
      if (!signal.aborted) ctx.playerFailed();
    }
    function clearWatch() { clearTimeout(retry); clearTimeout(deadline); }
    signal.addEventListener('abort', clearWatch, { once: true });
    // The frame can finish loading before its player has mounted the media element.
    async function attach() {
      const reply = await invoke({ type: 'watch-playback', id }).catch(() => null);
      if (signal.aborted) return;
      if (!reply?.ok) { retry = setTimeout(attach, 350); return; }
      clearWatch();
      loading.remove();
      controls.hidden = false;
      if (S.model.video) slot.querySelector('.screen').hidden = false;
    }
    deadline = setTimeout(fallback, 8000);
    frame.addEventListener('load', attach, { once: true });
    frame.src = url;
    const controls = el('div', 'listen'), track = el('div', 'track'), bars = el('div', 'bars'), marks = el('div');
    marks.id = 'pin-track';
    controls.hidden = true;
    S.transport = async (type, at) => {
      if (loading.isConnected) { ctx.notice('Loading recording'); return; }
      const timeout = setTimeout(fallback, 10000);
      try {
        const result = await invoke({ type, id, at });
        if (signal.aborted) return;
        if (result?.reason === 'stale-seek') {
          ctx.mediaDurationChanged(result.duration);
          ctx.refreshCall();
        } else if (!result?.ok) fallback();
      } catch { fallback(); }
      finally { clearTimeout(timeout); }
    };
    const play = button('', 'play-toggle', () => S.transport('toggle-playback'));
    function playing(on) {
      play.classList.toggle('playing', on);
      play.setAttribute('aria-label', on ? 'Pause recording' : 'Play recording');
      play.replaceChildren(icon(on ? 'pause' : 'play'));
    }
    playing(false);
    const range = el('input');
    range.type = 'range'; range.step = '0.1'; range.value = '0';
    range.setAttribute('aria-label', 'Recording position');
    range.addEventListener('input', () => range.setAttribute('aria-valuetext', clock(Number(range.value))));
    range.addEventListener('change', () => ctx.seek(Number(range.value), range));
    track.append(bars, range, marks);
    controls.append(play, track, el('span', 'length'));
    slot.append(controls);
    if (S.model.video) {
      videoFrame(ctx, slot, frame, controls);
      slot.querySelector('.screen').hidden = true;
    } else { frame.inert = true; frame.classList.add('audio-only'); slot.prepend(frame); }
    // A message may only update this frame's transport display. It never issues an app action.
    const origin = new URL(url).origin;
    root.addEventListener('message', e => {
      if (e.source !== frame.contentWindow || e.origin !== origin || e.data?.type !== 'playback') return;
      if (e.data.error === true) { fallback(); return; }
      const { paused, position } = e.data;
      if (typeof paused !== 'boolean' || sec(position) === null) return;
      ctx.mediaDurationChanged(e.data.duration);
      if (play.classList.contains('playing') === paused) playing(!paused);
      if (!range.matches(':active') && S.playableSec > 0) {
        range.value = String(position);
        range.setAttribute('aria-valuetext', clock(Math.min(position, S.playableSec)));
        bars.style.setProperty('--played', `${Math.min(100, 100 * position / S.playableSec)}%`);
      }
    }, { signal: S.playerEvents.signal });
  }

  function renderPlayer(ctx) {
    const { doc, el, button, S } = ctx, m = S.model, slot = doc.getElementById('player-slot'), url = m.embed === S.failedUrl ? null : ctx.safeEmbed(m), recording = m.recording || {};
    if (url && url === S.playerUrl && slot.querySelector('iframe') && Boolean(slot.querySelector('.screen')) === Boolean(m.video)) return;
    S.playerEvents?.abort();
    S.mediaDuration = null;
    S.transport = null;
    S.playerUrl = url; slot.replaceChildren(); slot.classList.remove('expanded');
    if (url) {
      S.playerEvents = new AbortController();
      mountPlayer(ctx, slot, url);
      return;
    }
    const box = el('div', 'processing');
    box.setAttribute('role', 'status');
    if (recording.status === 'pending') {
      box.append(el('span', 'spinner'), m.video ? 'Video processing' : 'Audio processing');
      const p = percent(recording.delivery?.percent);
      if (p !== null) box.append(ctx.counting('player', p));
    } else if (recording.status === 'failed') {
      box.append('Recording unavailable', button('Open folder', 'link', () => ctx.action({ type: 'open-folder', id: S.selected })));
    } else if (recording.status === 'ready' && recording.playerUrl) {
      box.append(button('Open recording', 'link', () => ctx.action({ type: 'open-player', id: S.selected })));
    } else box.append(recording.status === 'live' ? 'Recording in progress' : 'No recording');
    slot.append(box);
  }

  /** The thin track under the player, with a mark at each pin: a click plays it, pointing at it shows its words. */
  function renderTrack(ctx) {
    const { doc, button, S } = ctx, m = S.model, track = doc.getElementById('pin-track');
    if (!track) return;
    const limit = S.playableSec, controls = track.closest('.listen');
    const partial = controls.querySelector('.info');
    if (m.recording?.partial && !partial) controls.append(ctx.infoMark('Recording ended early'));
    if (!m.recording?.partial) partial?.remove();
    const bars = track.parentElement.querySelector('.bars'), range = track.parentElement.querySelector('input');
    bars.replaceChildren();
    for (const amount of speechBars(m.segments, limit)) {
      const bar = ctx.el('i'); bar.style.height = `${Math.round(3 + amount * 15)}px`; bars.append(bar);
    }
    range.disabled = !limit;
    range.max = String(Math.max(0, Math.ceil(limit * 10) - 1) / 10);
    bars.style.setProperty('--played', limit ? (100 * Number(range.value) / limit) + '%' : '0%');
    range.setAttribute('aria-valuetext', clock(Number(range.value)));
    controls.querySelector('.length').textContent = clock(limit);
    const marks = pinMarkers(m.pins, limit);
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
    const { el, S } = ctx, pins = pinList(S.model.pins);
    if (!pins.length) return;
    const section = ctx.disclosure('pinned', 'Pinned moments', 'pin'); box.append(section);
    for (const pin of pins) {
      const row = ctx.seekTarget('pin-row', pin.at, ': ' + pin.text);
      row.append(el('span', 'said', pin.text), el('span', 'at', clock(pin.at)));
      section.append(row);
    }
  }
  /**
   * Ask: a box for the person's question and three suggestions; each opens a new chat about this call in the chosen
   * assistant, with that question (main.js askIn). With Answers in Call.md on, a quieter "Answer here with Codex"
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
    const foot = ctx.infoMark('New chat'); foot.classList.add('askfoot');
    const panel = el('div', 'askbox'); panel.append(field, suggestions, toggle, hereField(ctx), consentBox(ctx), answerCard(ctx, ask));
    const heading = el('h3'), label = el('span'); label.id = 'ask-heading';
    heading.append(label, ' ', foot); box.append(heading, panel);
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
    $('ask-heading').textContent = name ? `Ask ${name}` : 'Ask about this call';
    input.placeholder = 'Ask a question'; input.setAttribute('aria-label', $('ask-heading').textContent);
    foot.dataset.tip = name ? `New chat in ${name} · Settings › Assistants` : 'New chat in Claude or ChatGPT';
    foot.setAttribute('aria-label', foot.dataset.tip);
    // Answer here with Codex: only with Answers in Call.md on; the field it opens waits during a recording, and while
    // an answer comes (Stop shows), as ui/ask-here.js set it; a refresh never undoes that.
    const toggle = $('ask-here-toggle'), engine = chatEngine(S.state);
    toggle.hidden = !here; toggle.textContent = `Answer here with ${engine}`;
    if (!here) { $('ask-here-form').hidden = true; $('ask-here-answer').hidden = true; $('ask-here-consent').hidden = true; toggle.setAttribute('aria-expanded', 'false'); }
    field.disabled = later || !stop.hidden; field.placeholder = later ? 'Available after the call' : `Ask ${engine} about this call`; field.setAttribute('aria-label', field.placeholder);
    doc.querySelector('#ask-here-form .go').disabled = later || !field.value.trim();
    // Signed out, Claude and ChatGPT can't read the account: Ask goes, unless Codex answers here on this computer.
    const out = !(S.state && S.state.account && S.state.account.signedIn);
    $('ask-toggle').hidden = out && !here;
    if (out && !here) { $('ask-box').hidden = true; $('ask-toggle').setAttribute('aria-expanded', 'false'); }
    for (const n of [input.parentElement, doc.querySelector('#ask-box .sugg'), foot, $('ask-here-open')]) n.hidden = out;
    // A failed answer (main.js: fallback 'ask'): the same question to Claude or ChatGPT, as a button rather than a link.
    const open = $('ask-here-open'), instead = $('ask-here-answer').dataset.fallback === 'ask';
    const app = name || 'Claude or ChatGPT';
    open.textContent = instead ? `Ask ${app} instead` : `Open in ${app}`;
    open.className = instead ? 'button small' : 'link';
  }
  function render(ctx, metadata) {
    const { el, doc, S } = ctx, m = S.model;
    renderPlayer(ctx);
    S.playableSec = F.playableDuration(m, S.mediaDuration);
    renderTrack(ctx); renderAsk(ctx);
    const invited = [...new Set(list(m.attendees).map(text).filter(Boolean))];
    const rows = talkSummary(talkRows(m)).byShare.filter(row => row.percent > 0);
    const names = new Set();
    if (list(m.segments).some(line => line?.src === 'me') || m.metrics?.heardSec?.me > 0) names.add('You');
    for (const p of list(m.people)) if (text(p?.label)) names.add(p.label);
    for (const row of rows) names.add(row.name);
    if (names.size || invited.length || m.mutedNote) {
      const speakers = [...names];
      const compact = speakers.length <= 3 && speakers.every(name => !/^Speaker [A-Z]+/.test(name) && name !== 'Them');
      const label = !names.size ? (invited.length ? 'Invited' : 'Who spoke') : compact ? speakers.join(', ') : 'Who spoke';
      const people = el('details', 'people'), head = el('summary', '', label), listBox = el('div', 'talk-list');
      people.id = 'people'; head.append(ctx.icon('back'));
      listBox.setAttribute('aria-label', 'Who spoke');
      for (const row of rows) listBox.append(el('span', '', row.name + ' ' + row.percent + '%'));
      for (const name of names) if (!rows.some(row => row.name === name)) listBox.append(el('span', '', name));
      if (m.mutedNote) listBox.append(el('span', '', m.mutedNote));
      people.append(head);
      if (listBox.childElementCount) people.append(listBox);
      if (invited.length) {
        const guests = el('div', 'invitees');
        if (names.size) guests.append(el('strong', '', 'Invited'));
        guests.append(invited.join(', '));
        people.append(guests);
      }
      metadata.append(people);
    }
    const pins = doc.getElementById('call-pins'); pins.replaceChildren();
    renderPins(ctx, pins);
  }

  const api = { ASK_SUGGESTIONS, askAssistant, answerHere, talkRows, talkSummary, pinList, pinMarkers, speechBars, render, updateAsk };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).rail = api;
})(typeof window !== 'undefined' ? window : null);
