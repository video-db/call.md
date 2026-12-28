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
    const lacks = [
      recording.partMissing && "Part of this call is missing from the recording.",
      recording.missingSound,
      // A general writer failure can also cut off the audio.
      video && recording.partialReason === 'video_dropout' && 'The video stopped partway. The audio runs to the end.',
    ].filter(Boolean);
    return lacks.join(' ') || 'The recording ended early. The end of this call may be missing.';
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
      // Already decided in main (lib/progress-display.js): a number only while it is being sent.
      const n = percent(recording.delivery && recording.delivery.percent);
      const p = n !== null && n > 0 && n < 100 ? n : null;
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
  /** Pinned moments directly under the player track: collapsible drawer (open by default on call open), amber time and words. */
  function renderPins(ctx) {
    const { doc, el, button, S } = ctx, box = doc.getElementById('pins-box');
    if (!box) return;
    const pins = pinList(S.model.pins);
    box.replaceChildren();
    if (!pins.length) { box.hidden = true; return; }
    box.hidden = false;
    const open = S.pinsOpen !== false;
    const wrap = el('div', `pins-wrap${open ? ' open' : ''}`);
    const toggle = button('', 'pins-toggle');
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-controls', 'pins-drawer');
    const pinIcon = ctx.icon('pin'); pinIcon.classList.add('pin-ico');
    const chev = ctx.icon('back'); chev.classList.add('chev');
    toggle.append(pinIcon, el('span', '', `Pinned moments · ${pins.length}`), chev);
    const drawer = el('div', 'pins-drawer'); drawer.id = 'pins-drawer'; drawer.hidden = !open;
    const inner = el('div', 'pins-inner');
    for (const pin of pins) {
      const row = button('', 'pin-row', () => ctx.seek(pin.at, row)); row.setAttribute('aria-label', `Play from ${clock(pin.at)}: ${pin.text}`);
      row.append(el('span', 'pin-at at', clock(pin.at)), el('span', 'said', `“${pin.text}”`));
      inner.append(row);
    }
    drawer.append(inner);
    toggle.addEventListener('click', () => {
      const next = drawer.hidden;
      S.pinsOpen = next;
      drawer.hidden = !next;
      wrap.classList.toggle('open', next);
      toggle.setAttribute('aria-expanded', String(next));
    });
    wrap.append(toggle, drawer);
    box.append(wrap);
  }
  const CODEX_MARK = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path fill-rule="evenodd" clip-rule="evenodd" d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"/></svg>';
  // The Ask sparkle (Phosphor, bold like the window's other icons): the app segment's mark while no default AI app is chosen.
  const SPARKLE_MARK = '<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true" focusable="false"><path d="M199,125.31l-49.88-18.39L130.69,57a19.92,19.92,0,0,0-37.38,0L74.92,106.92,25,125.31a19.92,19.92,0,0,0,0,37.38l49.88,18.39L93.31,231a19.92,19.92,0,0,0,37.38,0l18.39-49.88L199,162.69a19.92,19.92,0,0,0,0-37.38Zm-63.38,35.16a12,12,0,0,0-7.11,7.11L112,212.28l-16.47-44.7a12,12,0,0,0-7.11-7.11L43.72,144l44.7-16.47a12,12,0,0,0,7.11-7.11L112,75.72l16.47,44.7a12,12,0,0,0,7.11,7.11L180.28,144ZM140,40a12,12,0,0,1,12-12h12V16a12,12,0,0,1,24,0V28h12a12,12,0,0,1,0,24H188V64a12,12,0,0,1-24,0V52H152A12,12,0,0,1,140,40ZM252,88a12,12,0,0,1-12,12h-4v4a12,12,0,0,1-24,0v-4h-4a12,12,0,0,1,0-24h4V72a12,12,0,0,1,24,0v4h4A12,12,0,0,1,252,88Z"/></svg>';
  function targetMark(doc, id) {
    const span = doc.createElement('span'); span.className = 'target-mark'; span.setAttribute('aria-hidden', 'true');
    // Only these bundled brand assets are markup; no values from a call enter innerHTML.
    if (id === 'codex') span.innerHTML = CODEX_MARK;
    else if (id === 'sparkle') span.innerHTML = SPARKLE_MARK;
    else if (typeof MARKS !== 'undefined' && (id === 'claude' || id === 'chatgpt')) span.innerHTML = MARKS[id];
    return span;
  }
  /** Resolved targets and mode state for the unified Ask section. */
  function askTargetState(state, selectedMode = 'ask') {
    const assistant = askAssistant(state), { here, later } = answerHere(state), engineId = hereAgent(state);
    const engine = engineId === 'claude' ? 'Claude Code' : 'Codex';
    const signedIn = Boolean(state && state.account && state.account.signedIn);
    const mode = !here ? 'ask' : (!signedIn ? 'here' : (selectedMode === 'here' ? 'here' : 'ask'));
    // No default AI app: the segment is the Ask sparkle named "AI app", never a provider. appId stays 'claude' for routing and for the draft rule (unset to Claude keeps the draft).
    const appLabel = assistant.name || 'AI app', appId = assistant.id || 'claude', appMarkId = assistant.id || 'sparkle';
    const hereLabel = engine, hereMarkId = engineId;
    const placeholder = mode === 'here'
      ? (later ? 'Available after the call' : `Ask ${hereLabel} about this call`)
      : (assistant.name ? `Ask ${assistant.name} about this call` : 'Ask about this call');
    return { visible: signedIn || here, signedIn, here, later, showSwitch: signedIn && here, mode, appId, appMarkId, appLabel, hereLabel, hereMarkId, placeholder };
  }
  /**
   * Unified Ask section: one question field with an optional Claude/ChatGPT vs Codex/Claude Code switch when local
   * answering is enabled, plus three cardless suggestions, consent prompt, and streamed local answer below.
   */
  function renderAsk(ctx) {
    const { doc, el, button, S } = ctx, box = doc.getElementById('ask-box');
    if (box.childElementCount) { updateAsk(ctx); return; }
    // With no default the page shows no assistant and sends null (main offers the choice); `unset` lets main refuse if a default was set since, rather than send the draft to it.
    const ask = (question) => { const q = question.trim(); if (q) ctx.action({ type: 'ask', assistant: askAssistant(S.state).id, ...(askAssistant(S.state).id ? {} : { unset: true }), id: S.selected, question: q }); return Boolean(q); };
    const head = el('div', 'ask-head'), label = el('h3', 'rail-head', 'Ask ');
    if (ctx.infoMark) { const info = ctx.infoMark(ASK_INFO.ask); info.id = 'ask-info'; label.append(info); }
    const switcher = el('div', 'ask-target'); switcher.id = 'ask-target'; switcher.setAttribute('role', 'radiogroup'); switcher.setAttribute('aria-label', 'Ask with');
    const appBtn = button('', 'target-btn'); appBtn.id = 'ask-target-app'; appBtn.setAttribute('role', 'radio'); appBtn.dataset.target = 'ask';
    appBtn.append(targetMark(doc, 'sparkle'), el('span', '', 'AI app'));
    const hereBtn = button('', 'target-btn'); hereBtn.id = 'ask-target-here'; hereBtn.setAttribute('role', 'radio'); hereBtn.dataset.target = 'here';
    hereBtn.append(targetMark(doc, 'codex'), el('span', '', 'Codex'));
    switcher.append(appBtn, hereBtn);
    head.append(label, switcher);
    const form = doc.createElement('form'), input = el('input');
    form.className = 'ask-field askin'; form.id = 'ask-form';
    input.id = 'ask-input'; input.type = 'text'; input.maxLength = 500; input.autocomplete = 'off';
    const go = el('button', 'ask-go go'); go.id = 'ask-go'; go.type = 'submit'; go.disabled = true; go.setAttribute('aria-label', 'Ask'); go.append(ctx.icon('up'));
    const stop = button('Stop', 'ask-stop'), mark = el('i'); stop.id = 'ask-here-stop'; stop.hidden = true; mark.setAttribute('aria-hidden', 'true'); stop.prepend(mark);
    input.addEventListener('input', () => { go.disabled = input.disabled || !input.value.trim(); });
    // ui/ask-here.js captures submit in 'here' mode before this bubble handler empties the field.
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (box.dataset.mode === 'here') { if (stop.hidden) { input.value = ''; go.disabled = true; } return; }
      if (ask(input.value)) { input.value = ''; go.disabled = true; }
    });
    form.append(input, go, stop);
    const suggestions = el('div', 'sugg-list sugg');
    for (const question of ASK_SUGGESTIONS) {
      const b = button(question, 'sugg-btn', () => { if (box.dataset.mode !== 'here') ask(question); });
      b.dataset.sugg = question;
      suggestions.append(b);
    }
    const setTarget = (target, focusInput) => {
      if (target === 'ask' && !stop.hidden) return;
      S.askTarget = target;
      const consent = doc.getElementById('ask-here-consent');
      if (target === 'ask' && consent) consent.hidden = true;
      updateAsk(ctx, true);
      if (focusInput && !input.disabled) input.focus({ preventScroll: true });
    };
    appBtn.addEventListener('click', () => setTarget('ask', false));
    hereBtn.addEventListener('click', () => setTarget('here', true));
    const allow = el('div', 'allow-row'); allow.id = 'allow-row'; allow.hidden = true;
    box.append(el('div', 'rail-sep'), head, allow, form, suggestions, consentBox(ctx), answerCard(ctx, ask));
    updateAsk(ctx);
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
  /**
   * The local chat agent that will answer ('codex' or 'claude'): the effective one from main (answerHere.agent), which falls
   * back to the other agent when the saved choice is signed out or not ready. The saved choice (features.chat.selected) is
   * only a stand-in before main says. Label, consent and the draft's comparison all use this, never the saved choice alone.
   */
  function hereAgent(state) {
    const raw = (state && state.answerHere && state.answerHere.agent) || (state && state.features && state.features.chat && state.features.chat.selected);
    return raw === 'claude-code' || raw === 'claude' ? 'claude' : 'codex';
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
  const ASK_INFO = { ask: 'Nothing is shared until you ask', share: 'Nothing is shared until you ask or allow it.' };
  /** The desktop apps the Allow row speaks for: Connect's row id, its assistant, the row's name and the short one. */
  const LOCAL_APPS = [['claude', 'claude', 'Claude app', 'Claude'], ['chatgpt', 'codex', 'ChatGPT and Codex', 'ChatGPT']];
  let allowTimer = null;
  /** The ⓘ's name for these apps: Connect's name for one, Desktop apps for both. */
  const allowName = (list) => (list.length > 1 ? 'Desktop apps' : list[0][2]);
  /**
   * The Allow row atop Ask, once a desktop app is added on Connect (state.localMcp): the only way a call is shared
   * (main grants each app 15 minutes on its own timer). One app: its name and Allow. Both: Allow opens Claude app,
   * ChatGPT and Codex, Both. Allowed: "<who> can read · N min" with Stop, and ⋮ Also allow <the other>. Asking never
   * shares.
   */
  function updateAllow(ctx) {
    const { doc, el, button, S } = ctx, row = doc.getElementById('allow-row'), info = doc.getElementById('ask-info');
    if (!row) return;
    const local = (S.state && S.state.localMcp) || {};
    const grants = local.grants || {};
    const apps = LOCAL_APPS.filter(([id]) => local[id] && local[id].added);
    if (info) { const t = apps.length ? ASK_INFO.share : ASK_INFO.ask; info.dataset.tip = t; info.setAttribute('aria-label', t); }
    clearTimeout(allowTimer);
    row.hidden = !apps.length;
    row.replaceChildren();
    if (!apps.length) return;
    const now = Date.now();
    const reading = apps.filter(([, who]) => grants[who] && grants[who].id === S.selected && grants[who].until > now);
    const allow = (list) => ctx.action({ type: 'local-share', id: S.selected, apps: list });
    const marks = el('span', 'allow-marks');
    for (const [id] of reading.length ? reading : apps) marks.append(targetMark(doc, id));
    marks.classList.toggle('off', !reading.length);
    const label = el('span', 'allow-text');
    if (!reading.length) {
      const names = el('span', 'allow-who');
      const both = apps.length > 1;
      if (both || apps[0][0] === 'chatgpt') {
        const long = el('span', 'long', both ? 'Claude and ChatGPT' : apps[0][2]);
        const short = el('span', 'short', both ? 'Both apps' : apps[0][3]);
        names.setAttribute('role', 'group');
        names.setAttribute('aria-label', long.textContent);
        long.setAttribute('aria-hidden', 'true');
        short.setAttribute('aria-hidden', 'true');
        names.append(long, short);
      } else names.textContent = apps[0][3];
      label.append(names);
      if (ctx.infoMark) label.append(ctx.infoMark(`Lets ${allowName(apps)} on this computer read this call for 15 minutes.`));
      const go = button('Allow', 'button tonal small');
      if (apps.length > 1) go.addEventListener('click', () => ctx.openMenu && ctx.openMenu(go, [...apps.map(([, who, name]) => [name, () => allow([who])]), ['Both', () => allow(apps.map(([, who]) => who))]]));
      else go.addEventListener('click', () => allow([apps[0][1]]));
      go.setAttribute('aria-haspopup', apps.length > 1 ? 'menu' : 'false');
      row.append(marks, label, go);
      return;
    }
    const soonest = Math.min(...reading.map(([, who]) => grants[who].until));
    const left = Math.max(1, Math.ceil((soonest - now) / 60000));
    const who = reading.length > 1 ? 'Both' : reading[0][3];
    const time = el('span', 'allow-left');
    time.append('· ', el('span', 'n', left), ' min');
    const reader = el('span', 'allow-who', `${who} can read`);
    reader.setAttribute('aria-hidden', 'true');
    time.setAttribute('aria-hidden', 'true');
    label.setAttribute('role', 'status');
    label.append(reader, ' ', time);
    label.setAttribute('aria-label', label.textContent);
    if (ctx.infoMark) label.append(ctx.infoMark(`${allowName(reading)} can read this call's title, time, summary and transcript until then.`));
    const stop = button('Stop', 'button small', () => ctx.action({ type: 'local-unshare', id: S.selected }));
    row.append(marks, label, stop);
    const others = apps.filter((a) => !reading.includes(a));
    if (others.length) {
      const more = button('', 'more', () => ctx.openMenu && ctx.openMenu(more, others.map(([, who, name]) => [`Also allow ${name}`, () => allow([who])])));
      more.append(ctx.icon('more'));
      more.setAttribute('aria-label', 'More for sharing'); row.append(more);
    }
    // The countdown, and Allow again when the time is up.
    allowTimer = setTimeout(() => updateAllow(ctx), Math.min(30_000, Math.max(1000, soonest - now)));
  }
  /** Syncs Ask's target switcher, placeholder, suggestion dispatch and consent/answer visibility with state. */
  function updateAsk(ctx, chosen = false) {
    updateAllow(ctx);
    const { doc, S } = ctx, $ = (id) => doc.getElementById(id), box = $('ask-box'), input = $('ask-input'), switcher = $('ask-target');
    if (!box || !input || !switcher) return;
    const prevMode = box.dataset.mode || '', prevAgent = box.dataset.agent || '', prevApp = box.dataset.app || '', wanted = S.askTarget;
    if (!answerHere(S.state).here) S.askTarget = 'ask';
    const t = askTargetState(S.state, S.askTarget), stop = $('ask-here-stop'), go = $('ask-go');
    S.askTarget = t.mode;
    const agent = hereAgent(S.state);
    // Settings can also swap the assistant behind the active target (chat engine, default AI app): same rule, so Enter never sends a draft to a different one.
    const swapped = t.mode === 'here' ? Boolean(prevAgent) && prevAgent !== agent : Boolean(prevApp) && prevApp !== t.appId;
    const forcedFlip = (Boolean(prevMode) && prevMode !== t.mode && (!chosen || t.mode !== wanted)) || !t.visible || swapped;
    if (forcedFlip) {
      input.value = '';
      if (doc.activeElement === input && typeof input.blur === 'function') input.blur();
    }
    const busy = Boolean(stop && !stop.hidden);
    box.hidden = !t.visible;
    box.dataset.hereOn = String(t.here);
    box.dataset.mode = t.mode;
    box.dataset.agent = agent;
    box.dataset.app = t.appId;
    switcher.hidden = !t.showSwitch;
    const appBtn = $('ask-target-app'), hereBtn = $('ask-target-here');
    if (appBtn) {
      appBtn.classList.toggle('on', t.mode === 'ask');
      appBtn.setAttribute('aria-checked', String(t.mode === 'ask'));
      appBtn.disabled = busy;
      if (appBtn.dataset.mark !== t.appMarkId) {
        appBtn.dataset.mark = t.appMarkId;
        appBtn.querySelector('.target-mark')?.replaceWith(targetMark(doc, t.appMarkId));
      }
      const lbl = appBtn.querySelector('span:last-child'); if (lbl) lbl.textContent = t.appLabel;
    }
    if (hereBtn) {
      hereBtn.classList.toggle('on', t.mode === 'here');
      hereBtn.setAttribute('aria-checked', String(t.mode === 'here'));
      if (hereBtn.dataset.mark !== t.hereMarkId) {
        hereBtn.dataset.mark = t.hereMarkId;
        hereBtn.querySelector('.target-mark')?.replaceWith(targetMark(doc, t.hereMarkId));
      }
      const lbl = hereBtn.querySelector('span:last-child'); if (lbl) lbl.textContent = t.hereLabel;
    }
    if (!t.here || (prevAgent && prevAgent !== agent)) {
      if (!t.here) $('ask-here-answer').hidden = true;
      $('ask-here-consent').hidden = true;
      if (doc.defaultView && typeof doc.defaultView.callmdHideAskConsent === 'function') doc.defaultView.callmdHideAskConsent();
    }
    input.disabled = t.mode === 'here' && (t.later || busy);
    input.placeholder = t.placeholder;
    input.setAttribute('aria-label', t.placeholder);
    if (go) go.disabled = input.disabled || !input.value.trim();
    for (const b of doc.querySelectorAll('#ask-box .sugg button')) {
      if (t.mode === 'here') {
        b.dataset.askHereQuestion = b.dataset.sugg || b.textContent;
        b.disabled = t.later || busy;
      } else {
        delete b.dataset.askHereQuestion;
        b.disabled = false;
      }
    }
    // A failed answer (main.js: fallback 'ask'): the same question to Claude or ChatGPT, as a button rather than a link.
    const open = $('ask-here-open'), { name } = askAssistant(S.state);
    if (open) {
      open.hidden = !t.signedIn;
      const instead = $('ask-here-answer').dataset.fallback === 'ask', app = name || 'Claude or ChatGPT';
      open.textContent = instead ? `Ask ${app} instead` : `Open in ${app}`;
      open.className = instead ? 'button small' : 'link';
    }
  }
  function renderRest(ctx) {
    const { doc, el, S } = ctx, box = doc.getElementById('rail-rest'), m = S.model; box.replaceChildren();
    const rows = talkRows(m);
    box.hidden = !rows.length;
    if (!rows.length) return;
    box.append(el('div', 'rail-sep'));
    renderTalk(ctx, box, rows);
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
    const title = el('h3', 'rail-head', 'Who spoke ');
    const note = text(S.model && S.model.mutedNote);
    const tip = note ? `Speaker names and share are in beta. ${note}` : 'Speaker names and share are in beta';
    if (ctx.infoMark) title.append(ctx.infoMark(tip));
    box.append(title, head);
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
  function render(ctx) { renderPlayer(ctx); renderTrack(ctx); renderPins(ctx); renderRest(ctx); renderAsk(ctx); }

  const api = { ASK_SUGGESTIONS, askAssistant, answerHere, askTargetState, talkRows, talkSummary, pinList, pinMarkers, playerPlaceholder, renderPlayer, render, updateAsk };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).rail = api;
})(typeof window !== 'undefined' ? window : null);
