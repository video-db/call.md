/*
 * The live caption strip's rules, kept apart from the page so every case can
 * be tested. The floating controls load this file before widget.js; node
 * tests require it.
 *
 * What people see:
 *   - Recording, someone speaks: their words show at once, unfinished words in
 *     grey. After 15 seconds of silence the strip fades; the next words bring
 *     it back.
 *   - Recording starts, the recording resumes, or a muted side is unmuted:
 *     "Listening…" shows until the first words arrive (at most 8 seconds), so
 *     it is clear the transcript is on again.
 *   - Paused, or both sides muted: no strip, since nothing is heard. Muting
 *     one side keeps the other side's words; the muted side's unfinished
 *     words go.
 *   - Live transcript turned off in the menu: no strip. Turned back on: the
 *     latest words show if they are recent.
 *   - A question with buttons (a reminder, "Meeting over?") comes first, then
 *     a short message (a coach tip, an alert, a hint), then the strip.
 *   - Short messages never replace each other unseen. A more important one
 *     goes first (a live-agent alert, then the recording notice, then a coach
 *     tip, then a hint, then a shortcut tip); the others wait their turn. A
 *     message waits while a question covers it or the controls are hidden,
 *     and its time stops while the pointer is over it. One that waited too
 *     long to still matter is dropped.
 *   - The recording notice ("Let people know you're recording", with Copy)
 *     comes when a recording starts. It waits for the message on screen to
 *     finish rather than pushing it away, stays about 30 seconds, says
 *     "Copied" for a moment after Copy, and goes when the recording ends.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CallmdCaptions = api;
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const HOLD_MS = 15000; // the strip fades after this much silence
  const LISTEN_MS = 8000; // "Listening…" after a start, resume or unmute, until the first words
  const SPEAKING_MS = 1800; // a channel icon pulses this long after its last words
  const MAX_LINES = 8;
  const SIDES = ['me', 'them'];

  function create() {
    return { lines: [], interim: { me: null, them: null }, lastCaptionAt: 0, speakingUntil: { me: 0, them: 0 }, listeningUntil: 0, dirty: true, uid: 0 };
  }

  function clear(c) {
    c.lines = [];
    c.interim.me = null;
    c.interim.them = null;
    c.lastCaptionAt = 0;
    c.listeningUntil = 0;
    c.dirty = true;
  }

  const mutedOf = (state, side) => Boolean(state && state.muted && state.muted[side]);

  /** Something can be heard: recording, with at least one side open. */
  function hearing(state) {
    return Boolean(state) && state.status === 'recording' && !(mutedOf(state, 'me') && mutedOf(state, 'them'));
  }

  /** A caption from the recorder: { src: 'me' | 'them', text, final }, with labelled and who ("1B") when the other side's speakers are labelled. */
  function addCaption(c, caption, now) {
    if (!caption || typeof caption.text !== 'string' || !caption.text.trim()) return false;
    const src = caption.src === 'me' ? 'me' : 'them';
    const text = caption.text.trim();
    c.speakingUntil[src] = now + SPEAKING_MS;
    c.lastCaptionAt = now;
    c.listeningUntil = 0;
    const tag = src === 'them' && caption.labelled ? { labelled: true, ...(caption.final && caption.who ? { who: String(caption.who) } : {}) } : {};
    // One id per utterance: the unfinished words and the final line that completes them share it, so the
    // controls know the words already shown and do not raise them again.
    const uid = c.interim[src] ? c.interim[src].uid : (c.uid = (c.uid || 0) + 1);
    if (caption.final) {
      c.lines.push({ src, text, uid, ...tag });
      if (c.lines.length > MAX_LINES) c.lines.shift();
      c.interim[src] = null;
    } else {
      c.interim[src] = { src, text, uid, ...tag };
    }
    c.dirty = true;
    return true;
  }

  /** The recorder's state changed from prev to next. */
  function applyState(c, prev, next, now) {
    const p = prev || {};
    if (next.status !== p.status && (next.status === 'starting' || next.status === 'idle')) {
      clear(c);
      return;
    }
    // Unfinished words of a side that went quiet on purpose would hang there in grey.
    for (const side of SIDES) {
      if (!mutedOf(p, side) && mutedOf(next, side) && c.interim[side]) {
        c.interim[side] = null;
        c.dirty = true;
      }
    }
    if (next.status === 'paused' && p.status !== 'paused' && (c.interim.me || c.interim.them)) {
      c.interim.me = null;
      c.interim.them = null;
      c.dirty = true;
    }
    const resumed = p.status === 'paused' && next.status === 'recording';
    const unmuted = SIDES.some((side) => mutedOf(p, side) && !mutedOf(next, side));
    const transcriptOn = !p.transcript && Boolean(next.transcript);
    if ((resumed || unmuted || transcriptOn) && hearing(next)) {
      c.listeningUntil = now + LISTEN_MS;
      c.dirty = true;
    }
  }

  /**
   * What the panel above the controls shows: 'msg' (a question with buttons),
   * 'flash' (a short message), 'caps' (the caption strip), 'listening', or
   * null for nothing.
   */
  function panelMode({ pill, flash, state, captions: c, now }) {
    if (pill) return 'msg';
    if (flash) return 'flash';
    return stripMode({ state, captions: c, now });
  }

  /** What the caption strip shows on its own: 'caps', 'listening' or null. */
  function stripMode({ state, captions: c, now }) {
    if (!state || state.captions === false || !hearing(state)) return null;
    const any = c.lines.length > 0 || Boolean(c.interim.me || c.interim.them);
    if (any && now - c.lastCaptionAt < HOLD_MS) return 'caps';
    if (now < c.listeningUntil) return 'listening';
    return null;
  }

  /**
   * A short message with the transcript showing: the strip stays in its card and
   * the message floats just above it. 'caps' or 'listening' when both show, else null. A question with
   * buttons still takes the card.
   */
  function stackedStrip({ pill, flash, state, captions: c, now }) {
    if (pill || !flash) return null;
    return stripMode({ state, captions: c, now });
  }

  /**
   * Lines and unfinished words grouped into speaker turns, oldest first. With labels, each line from the
   * other side is its own turn: words still being spoken have no speaker yet ("···"), and when they settle
   * under a name they stay where they are rather than joining that person's line before.
   */
  function turns(c) {
    const segs = [...c.lines];
    for (const src of ['them', 'me']) if (c.interim[src]) segs.push({ ...c.interim[src], interim: true });
    const out = [];
    const keyOf = (s) => (s.labelled ? `${s.src}|u${s.uid}` : s.src);
    for (const s of segs) {
      const last = out[out.length - 1];
      if (last && last.key === keyOf(s)) last.parts.push(s);
      else out.push({ key: keyOf(s), src: s.src, ...(s.labelled ? { labelled: true, uid: s.uid } : {}), ...(s.who ? { who: s.who } : {}), parts: [s] });
    }
    return out;
  }

  /** Whether a channel icon pulses: that side spoke a moment ago, and is not muted. */
  function speaking(c, state, side, now) {
    return Boolean(state && state.running) && !mutedOf(state, side) && c.speakingUntil[side] > now;
  }

  // ------------------------------------------------------- short messages

  const RANK = { alert: 4, notice: 3, nudge: 2, hint: 1, tip: 0 };
  // A message that waited this long (unseen) no longer matters: a coach tip is about the moment it came.
  const STALE_MS = { alert: 120000, notice: 120000, nudge: 45000, hint: 60000, tip: 20000 };
  /*
   * How long a message stays: a confirmation 4 s, a coach
   * tip 9 s, a shortcut tip 6 s, the recording notice 10 s, something to fix 8 s (10 s when the caller
   * asked for 10 s or more, as for a recording that stopped by itself). Something to fix: a live
   * agent's alert, a message marked warn, or a hint its caller gave 8 s or more. A message with
   * buttons stays at least 8 s, so there is time to use them. The pointer over it still holds it.
   */
  // A coach tip is read during a call, so it stays longer than the shortcut tip.
  const SHOW_MS = { confirm: 4000, tip: 6000, coach: 9000, notice: 10000, warn: 8000, warnLong: 10000, withActions: 8000 };
  function showFor(kind, f, hasActions) {
    const asked = Number(f.ms) || 0;
    const warn = f.warn === true || kind === 'alert' || (kind === 'hint' && asked >= 8000);
    let ms = kind === 'notice' ? SHOW_MS.notice : kind === 'nudge' ? SHOW_MS.coach : kind === 'tip' ? SHOW_MS.tip : warn ? (asked >= 10000 ? SHOW_MS.warnLong : SHOW_MS.warn) : SHOW_MS.confirm;
    if (hasActions) ms = Math.max(ms, SHOW_MS.withActions);
    return { ms, warn };
  }
  const WAITS = new Set(['notice']); // kinds that never push the message on screen away: they come next
  const COPIED_MS = 1500; // "Copied" after the Copy button
  const MAX_WAITING = 6;
  const rankOf = (kind) => (RANK[kind] === undefined ? RANK.hint : RANK[kind]);

  function createMessages() {
    return { current: null, waiting: [], lastTick: null };
  }

  /** The buttons a message may carry ({ id, label, title }), at most two. */
  function cleanActions(actions) {
    if (!Array.isArray(actions)) return [];
    return actions
      .filter((a) => a && typeof a.id === 'string' && a.id && typeof a.label === 'string' && a.label.trim())
      .slice(0, 2)
      .map((a) => ({ id: a.id, label: a.label.trim(), ...(typeof a.title === 'string' && a.title ? { title: a.title } : {}) }));
  }

  /**
   * A new short message: { kind, tag, text, ms, actions, slot }. Shown now, or queued behind
   * something more important. A slot names a message that says the current state of one thing
   * (the next recording's switches): a newer one takes its place, showing or waiting, so the
   * stale ones never pile up.
   */
  function pushMessage(q, f, now, { held = false } = {}) {
    if (!f || typeof f.text !== 'string' || !f.text.trim()) return false;
    const kind = RANK[f.kind] === undefined ? 'hint' : f.kind;
    const actions = cleanActions(f.actions);
    const { ms, warn } = showFor(kind, f, actions.length > 0);
    const slot = typeof f.slot === 'string' && f.slot ? f.slot : null;
    const meeting = typeof f.meeting === 'string' && f.meeting ? f.meeting : null; // which call a Watch button opens
    const msg = { kind, tag: f.tag || '', text: f.text.trim(), ms, left: ms, at: now, closable: true, warn, actions, ...(slot ? { slot } : {}), ...(meeting ? { meeting } : {}) };
    if (slot) {
      q.waiting = q.waiting.filter((m) => m.slot !== slot);
      if (q.current && q.current.slot === slot) {
        q.current = msg; // in place: the panel shows the new words at once
        return true;
      }
    }
    const same = (m) => Boolean(m) && m.kind === msg.kind && m.text === msg.text;
    if (same(q.current)) {
      q.current.left = Math.max(q.current.left, ms);
      return false;
    }
    if (q.waiting.some(same)) return false;
    if (!q.current) {
      q.current = msg;
      return true;
    }
    const preempts = !held && !WAITS.has(kind) && rankOf(kind) > rankOf(q.current.kind);
    if (preempts && q.current.kind !== 'tip' && !q.current.done) q.waiting.unshift(q.current); // what it covers waits (a shortcut tip, or a "Copied", just goes)
    if (preempts) q.current = null;
    q.waiting.push(msg);
    q.waiting.sort((a, b) => rankOf(b.kind) - rankOf(a.kind)); // stable: the same rank keeps arrival order
    // More important: it goes first, unless something more important still waits (the recording notice).
    if (!q.current) q.current = q.waiting.shift();
    while (q.waiting.length > MAX_WAITING) {
      let low = 0;
      for (let i = 1; i < q.waiting.length; i += 1) if (rankOf(q.waiting[i].kind) <= rankOf(q.waiting[low].kind)) low = i;
      q.waiting.splice(low, 1);
    }
    return true;
  }

  /**
   * Moves the clock on and returns the message to show (or null).
   * held: the pointer is over it, so its time stops.
   * covered: a question is in front of it or the controls are hidden, so it waits (and may go stale).
   */
  function tickMessages(q, now, { held = false, covered = false } = {}) {
    const dt = q.lastTick == null ? 0 : Math.max(0, now - q.lastTick);
    q.lastTick = now;
    q.waiting = q.waiting.filter((m) => now - m.at < STALE_MS[m.kind]);
    if (q.current) {
      if (covered) {
        if (now - q.current.at >= STALE_MS[q.current.kind]) q.current = null;
      } else if (!held || q.current.done) {
        q.current.left -= dt;
        if (q.current.left <= 0) q.current = null;
      }
    }
    if (!q.current && q.waiting.length) q.current = q.waiting.shift();
    return q.current;
  }

  /** The x on a message: it goes, and the next one shows. */
  function dismissMessage(q) {
    const was = q.current;
    q.current = null;
    return was;
  }

  /**
   * A button on the message showing did its job (Copy): the message says so
   * ("Copied") for a moment, without buttons, then goes, even under the pointer.
   * A new object, so the page fills the panel again.
   */
  function doneMessage(q, text, ms = COPIED_MS) {
    if (!q.current) return null;
    q.current = { ...q.current, tag: '', text, actions: [], ms, left: ms, done: true };
    return q.current;
  }

  /** The message in a slot goes, showing or waiting (the state it described is over). */
  function clearSlot(q, slot) {
    const was = Boolean(q.current && q.current.slot === slot) || q.waiting.some((m) => m.slot === slot);
    if (q.current && q.current.slot === slot) q.current = null;
    q.waiting = q.waiting.filter((m) => m.slot !== slot);
    return was;
  }

  /** Messages of one kind go, the one showing and those waiting (the recording notice, once the recording ends). */
  function dropMessages(q, kind) {
    const was = Boolean(q.current && q.current.kind === kind) || q.waiting.some((m) => m.kind === kind);
    if (q.current && q.current.kind === kind) q.current = null;
    q.waiting = q.waiting.filter((m) => m.kind !== kind);
    return was;
  }

  // The ⋮ list's Recent calls pane. Each call comes as one line from the menus (lib/menus.js): its title, then
  // when and how long, or Processing, joined with " · ". A title can hold " · " too, so only the end is split off.
  const RECENT_WHEN = /^(Today \d{1,2}:\d{2}|Yesterday|Sun|Mon|Tue|Wed|Thu|Fri|Sat|\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))$/;

  /** A recent call's card: its title, and under it when and how long (or Processing). */
  function recentCard(label) {
    const parts = String(label || '').split(' · ');
    let cut = parts.length;
    if (cut > 1 && parts[cut - 1] === 'Processing') cut -= 1;
    else {
      if (cut > 1 && /^\d+ min$/.test(parts[cut - 1])) cut -= 1;
      if (cut > 1 && RECENT_WHEN.test(parts[cut - 1])) cut -= 1;
    }
    return { title: parts.slice(0, cut).join(' · '), meta: parts.slice(cut).join(' · ') };
  }

  // The native menus use Title Case; the pane on the controls reads in sentence case, as the rest of the list.
  const RECENT_ROWS = { 'No Calls Yet': 'No calls yet', 'All Calls…': 'All calls…' };

  /** A row in the Recent calls pane that is not a call: its words in sentence case. */
  function recentRow(label) {
    return RECENT_ROWS[label] || label;
  }

  return {
    HOLD_MS,
    LISTEN_MS,
    SPEAKING_MS,
    MAX_LINES,
    RANK,
    STALE_MS,
    SHOW_MS,
    COPIED_MS,
    create,
    clear,
    hearing,
    addCaption,
    applyState,
    panelMode,
    stripMode,
    stackedStrip,
    turns,
    speaking,
    createMessages,
    pushMessage,
    tickMessages,
    dismissMessage,
    doneMessage,
    dropMessages,
    clearSlot,
    recentCard,
    recentRow,
  };
});
