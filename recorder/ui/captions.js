/*
 * The live transcript's rules, kept apart from the page so every case can
 * be tested. The floating controls load this file before widget.js; node
 * tests require it.
 *
 * What people see:
 *   - Recording: a panel above the bar (below it near the top of the screen)
 *     holds the transcript, about five lines, the newest at the bottom. Lines
 *     in a row from one speaker sit under one name: You, a person's name, or
 *     Them. Unfinished words are grey. The panel stays while the recording
 *     runs or is paused, and goes when it stops. It keeps the last 200 lines:
 *     with the pointer on it, it holds still to be scrolled back through, and
 *     "Live ↓" returns to now.
 *   - A tip counts on the coach button (a small teal number) until its card or
     its row is pointed at or clicked, in either window. As a tip arrives, the
     bar's top edge pulses once in teal (not with Reduce Motion). Pointing at
     the coach button lists the tips so far, newest first, with their times;
     a click on one goes to its row and sees it. A click on the button still
     opens its list of switches.
   - A tip that was acted on (they speak after "Check in with them") gets a
     small "✓ Nice" on its row and in the list, and its card, if still
     showing, fades out.
   - Clicking a line pins that moment: a small pin on the line, and the toast
 *     "Pinned 3:12", the line's time in the recording. The pin is kept with
 *     the call (main.js, recorder.js pin).
 *   - Recording starts, the recording resumes, or a muted side is unmuted:
 *     "Listening…" at the foot of the panel until the first words arrive (after
 *     a resume or unmute, at most 8 seconds, and not when words came in the
 *     last 15 seconds), so it is clear the transcript is on again.
 *   - Your microphone muted while recording: a dim "You're muted" at the foot
 *     of the transcript, where your new lines would come, until you unmute.
 *   - You have spoken and nothing has come from the other side yet: a dim
 *     "Waiting to hear them…" at the foot of the transcript (not while you are
 *     still mid-sentence, nor with their side muted), gone when their first
 *     words arrive.
 *   - The bar's time slot says "Listening…" from the start of a recording
 *     until the first words from either side arrive (at most 20 seconds of
 *     recording), then the time.
 *   - Paused, or a side muted: that side's unfinished words go; the lines
 *     already said stay.
 *   - Live transcript turned off in the menu: no panel. Turned back on: the
 *     lines so far show again.
 *   - Questions with buttons, short messages and the lists open above the
 *     transcript, which stays where it is.
 *   - Short messages never replace each other unseen. A more important one
 *     goes first (a live-agent alert, then the recording notice or the Saved
 *     card after Stop, then a coach
 *     tip, then a hint, then a tip about Call.md); the others wait their turn. A
 *     message waits while a question covers it or the controls are hidden,
 *     and its time stops while the pointer is over it. One that waited too
 *     long to still matter is dropped. A tip about Call.md never waits: what
 *     pushes it away or covers it ends it.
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

  const RECENT_MS = 15000; // words this recent already show the transcript is on: no "Listening…" after a short mute
  const LISTEN_MS = 8000; // "Listening…" after a start, resume or unmute, until the first words
  const SPEAKING_MS = 1800; // a channel icon pulses this long after its last words
  const MAX_LINES = 200; // the lines kept: about the last ten minutes or more, to read back by scrolling
  // The lines kept for the whole call (main.js, and the popped-out transcript): about four hours of talk, a few
  // hundred kilobytes. The panel above the bar keeps MAX_LINES of them.
  const CALL_LINES = 4000;
  const MAX_TIPS = 50; // coach tips kept in the transcript: far more than a call gets, at one every two minutes
  // The transcript panel's height, in px (widget.html #tx): its header, the room round the lines, and one line.
  const TX = { HEAD_PX: 32, PAD_PX: 24, LINE_PX: 20, LINES: 5 };
  const SIDES = ['me', 'them'];
  // The words of txNote's notes, wherever they show: the transcript's foot above the bar, the popped-out one's notice line.
  const NOTE_TEXT = Object.freeze({ listening: 'Listening…', waiting: 'Waiting to hear them…', muted: "You're muted" });

  /** maxLines: the lines it keeps (MAX_LINES unless given; CALL_LINES for the whole call). */
  function create({ maxLines = MAX_LINES } = {}) {
    const max = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : MAX_LINES;
    return { lines: [], interim: { me: null, them: null }, pinned: [], tips: [], said: { me: false, them: false }, lastCaptionAt: 0, speakingUntil: { me: 0, them: 0 }, listeningUntil: 0, heard: false, dirty: true, uid: 0, max };
  }

  function clear(c) {
    c.lines = [];
    c.interim.me = null;
    c.interim.them = null;
    c.pinned = [];
    c.tips = [];
    c.said = { me: false, them: false };
    c.lastCaptionAt = 0;
    c.listeningUntil = 0;
    c.heard = false;
    c.dirty = true;
  }

  const mutedOf = (state, side) => Boolean(state && state.muted && state.muted[side]);

  /** Something can be heard: recording, with at least one side open. */
  function hearing(state) {
    return Boolean(state) && state.status === 'recording' && !(mutedOf(state, 'me') && mutedOf(state, 'them'));
  }

  /**
   * A caption from the recorder: { src: 'me' | 'them', text, final }, with labelled and who ("1B") when the other
   * side's speakers are labelled. main.js numbers each utterance (uid) and gives its time in the recording (at, ms)
   * before the controls get it, so every window means the same line by the same number; without them this model
   * numbers it, and elapsedMs (the recording's time now) is the time of its first words.
   * said: when a final line was said (ms), for the place of a line that comes late (addLate). known: a final line that
   * shows already, since it was read before it came live: only the unfinished words go.
   * Returns the line as kept, or false.
   */
  function addCaption(c, caption, now, elapsedMs) {
    if (!caption || typeof caption.text !== 'string' || !caption.text.trim()) return false;
    const src = caption.src === 'me' ? 'me' : 'them';
    const text = caption.text.trim();
    c.speakingUntil[src] = now + SPEAKING_MS;
    c.lastCaptionAt = now;
    c.listeningUntil = 0;
    c.heard = true;
    if (!c.said) c.said = { me: false, them: false };
    c.said[src] = true;
    if (caption.final && caption.known) {
      c.interim[src] = null;
      c.dirty = true;
      return false;
    }
    const tag = src === 'them' && caption.labelled ? { labelled: true, ...(caption.final && caption.who ? { who: String(caption.who) } : {}) } : {};
    // One id per utterance: the unfinished words and the final line that completes them share it, so the
    // controls know the words already shown and do not raise them again.
    const given = Number.isInteger(caption.uid) && caption.uid > 0 ? caption.uid : 0;
    const before = c.interim[src];
    const uid = given || (before ? before.uid : (c.uid = (c.uid || 0) + 1));
    if (given > (c.uid || 0)) c.uid = given;
    const atOf = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null);
    const at = atOf(caption.at) ?? (before && before.uid === uid ? atOf(before.at) : null) ?? atOf(elapsedMs);
    const line = { src, text, uid, ...(at !== null ? { at } : {}), ...(caption.final && Number.isFinite(caption.said) ? { said: caption.said } : {}), ...tag };
    if (caption.final) {
      c.lines.push(line);
      trim(c);
      c.interim[src] = null;
    } else {
      c.interim[src] = line;
    }
    c.dirty = true;
    return line;
  }

  /**
   * A final line that comes late, read from what VideoDB stored: { src, text, said, at, until }, said being when it was
   * said, at and until its times in the recording. It goes to its place among the lines, without a word about it. It is no
   * sign that someone speaks now. Unfinished words of its side that it completes become this line; newer ones stay.
   * uid as for addCaption. Returns the line as kept, or false (malformed, or older than all that is kept).
   */
  function addLate(c, late) {
    if (!late || typeof late.text !== 'string' || !late.text.trim() || !Number.isFinite(late.said)) return false;
    const src = late.src === 'me' ? 'me' : 'them';
    const max = c.max || MAX_LINES;
    let i = c.lines.length;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (!Number.isFinite(c.lines[j].said)) continue;
      if (c.lines[j].said <= late.said) break;
      i = j;
    }
    if (i === 0 && c.lines.length >= max) return false;
    const given = Number.isInteger(late.uid) && late.uid > 0 ? late.uid : 0;
    const words = c.interim[src];
    const done = words && Number.isFinite(words.at) && Number.isFinite(late.until) && late.until > words.at ? words : null;
    const uid = given || (done ? done.uid : (c.uid = (c.uid || 0) + 1));
    if (given > (c.uid || 0)) c.uid = given;
    if (done) c.interim[src] = null;
    const line = { src, text: late.text.trim(), uid, ...(Number.isFinite(late.at) ? { at: Math.max(0, Math.round(late.at)) } : {}), said: late.said, late: true };
    c.lines.splice(i, 0, line);
    trim(c);
    c.heard = true;
    if (!c.said) c.said = { me: false, them: false };
    c.said[src] = true;
    c.dirty = true;
    return line;
  }

  /** Who the newest line is from that came as it was said ({ src, who }), or null: a line that came late says nothing about now. */
  function newestLive(c) {
    for (let i = c.lines.length - 1; i >= 0; i -= 1) if (!c.lines[i].late) return c.lines[i];
    return null;
  }

  /** The oldest line goes when there are more than are kept, and its pin with it. */
  function trim(c) {
    if (c.lines.length <= (c.max || MAX_LINES)) return;
    const gone = c.lines.shift();
    c.pinned = c.pinned.filter((u) => u !== gone.uid);
  }

  /** A line kept, by its number: a final line, or words still being said. */
  function lineOf(c, uid) {
    for (let i = c.lines.length - 1; i >= 0; i -= 1) if (c.lines[i].uid === uid) return c.lines[i];
    for (const src of SIDES) if (c.interim[src] && c.interim[src].uid === uid) return c.interim[src];
    return null;
  }

  /**
   * Pins a line's moment. Returns { uid, src, who, text, at, again } (again: it was pinned already), or null for a
   * line no longer kept.
   */
  function pin(c, uid) {
    const line = lineOf(c, uid);
    if (!line) return null;
    const again = c.pinned.includes(uid);
    if (!again) {
      c.pinned.push(uid);
      c.dirty = true;
    }
    return { uid, src: line.src, ...(line.who ? { who: line.who } : {}), text: line.text, at: Number.isFinite(line.at) ? line.at : null, again };
  }

  /** A pinned line unpinned (a second click on it in the popped-out transcript). True when it was pinned. */
  function unpin(c, uid) {
    if (!c.pinned.includes(uid)) return false;
    c.pinned = c.pinned.filter((u) => u !== uid);
    c.dirty = true;
    return true;
  }

  const tipOf = (c, id) => (Array.isArray(c.tips) ? c.tips.find((t) => t.id === id) : null) || null;

  /** A tip was pointed at or clicked, on its card or its row: it no longer counts on the coach button. True when it changed. */
  function seeTip(c, id) {
    const t = tipOf(c, id);
    if (!t || t.seen) return false;
    t.seen = true;
    c.dirty = true;
    return true;
  }

  /** A tip was acted on: "✓ Nice" on its row and in the coach button's list. True when it changed. */
  function niceTip(c, id) {
    const t = tipOf(c, id);
    if (!t || t.nice) return false;
    t.nice = true;
    c.dirty = true;
    return true;
  }

  /** The tips not seen yet: the number on the coach button. */
  function unseenTips(c) {
    return (c.tips || []).filter((t) => !t.seen).length;
  }

  /** The coach button's list: the tips so far, newest first. */
  function tipsNewestFirst(c) {
    return [...(c.tips || [])].sort((a, b) => b.at - a.at || b.id - a.id);
  }

  /** A time in the recording as people read it: 3:12, or 1:02:05 past an hour. */
  function atText(atMs) {
    const total = Math.max(0, Math.floor((Number(atMs) || 0) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return `${h > 0 ? `${h}:${String(m).padStart(2, '0')}` : m}:${s}`;
  }

  /** The toast after a pin: "Pinned 3:12", the line's time in the recording. */
  function pinnedText(atMs) {
    return `Pinned ${atText(atMs)}`;
  }

  const squash = (t) => String(t || '').replace(/\s+/g, ' ').trim();

  /**
   * The line a "They asked: …" tip points back to: their newest line holding the question (the coach quotes the
   * question's sentence, cut with … when long), or null when no line kept holds it.
   */
  function questionLine(c, question) {
    const q = squash(question).replace(/…$/, '').trim();
    if (!q) return null;
    for (let i = c.lines.length - 1; i >= 0; i -= 1) if (c.lines[i].src === 'them' && squash(c.lines[i].text).includes(q)) return c.lines[i].uid;
    return null;
  }

  /**
   * A coach tip, kept in the transcript at its moment: { id, kind, text, at, after, ref, seen, nice }. id: the recorder's
   * number for it in this call; at: its time in the recording (ms); after: the final line it follows (0 before any);
   * ref: the question's line, for "They asked: …"; seen: its card or its row was pointed at or clicked; nice: it was
   * acted on (lib/coach.js tipResolved). main.js works out after and ref from its copy and sends them on,
   * so every window places the tip alike; given only question (its words), ref is looked up here.
   * Returns the tip as kept, or null (malformed, or kept already).
   */
  function addTip(c, tip) {
    if (!tip || typeof tip !== 'object' || !Number.isInteger(tip.id) || tip.id <= 0 || typeof tip.text !== 'string' || !tip.text.trim()) return null;
    if (!Array.isArray(c.tips)) c.tips = [];
    if (c.tips.some((t) => t.id === tip.id)) return null;
    const at = typeof tip.at === 'number' && Number.isFinite(tip.at) ? Math.max(0, Math.round(tip.at)) : 0;
    const after = Number.isInteger(tip.after) && tip.after >= 0 ? tip.after : c.lines.length ? c.lines[c.lines.length - 1].uid : 0;
    const ref = Number.isInteger(tip.ref) && tip.ref > 0 ? tip.ref : tip.question ? questionLine(c, tip.question) : null;
    const kept = { id: tip.id, kind: typeof tip.kind === 'string' ? tip.kind : '', text: tip.text.trim(), at, after, ref, seen: tip.seen === true, nice: tip.nice === true };
    c.tips.push(kept);
    if (c.tips.length > MAX_TIPS) c.tips.shift();
    c.dirty = true;
    return kept;
  }

  /** What the transcript has so far, for a window that opens during the recording (the side panel) or reloads. */
  function snapshot(c) {
    return { lines: c.lines.map((l) => ({ ...l })), interim: { me: c.interim.me && { ...c.interim.me }, them: c.interim.them && { ...c.interim.them } }, pinned: [...c.pinned], tips: (c.tips || []).map((t) => ({ ...t })), said: { ...c.said }, heard: c.heard, uid: c.uid || 0 };
  }

  /** Takes in a snapshot: the lines and pins so far. Anything malformed in it is left out. */
  function restore(c, snap) {
    if (!snap || typeof snap !== 'object') return false;
    const ok = (l) => l && typeof l === 'object' && typeof l.text === 'string' && l.text && Number.isInteger(l.uid) && (l.src === 'me' || l.src === 'them');
    c.lines = (Array.isArray(snap.lines) ? snap.lines : []).filter(ok).slice(-(c.max || MAX_LINES)).map((l) => ({ ...l }));
    const im = snap.interim && typeof snap.interim === 'object' ? snap.interim : {};
    c.interim = { me: ok(im.me) ? { ...im.me } : null, them: ok(im.them) ? { ...im.them } : null };
    c.pinned = (Array.isArray(snap.pinned) ? snap.pinned : []).filter((u) => Number.isInteger(u));
    c.tips = [];
    for (const t of Array.isArray(snap.tips) ? snap.tips.slice(-MAX_TIPS) : []) addTip(c, t);
    c.heard = Boolean(snap.heard) || c.lines.length > 0;
    const said = snap.said && typeof snap.said === 'object' ? snap.said : {};
    const has = (src) => c.lines.some((l) => l.src === src) || Boolean(c.interim[src]);
    c.said = { me: said.me === true || has('me'), them: said.them === true || has('them') };
    c.uid = Math.max(Number.isInteger(snap.uid) ? snap.uid : 0, ...c.lines.map((l) => l.uid));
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
   * What the panel above the transcript shows: 'msg' (a question with buttons), 'flash' (a short message), or
   * null for nothing. The transcript has its own panel (txShown).
   */
  function panelMode({ pill, flash }) {
    if (pill) return 'msg';
    if (flash) return 'flash';
    return null;
  }

  const live = (state) => Boolean(state) && (state.status === 'recording' || state.status === 'paused');
  const hasWords = (c) => c.lines.length > 0 || Boolean(c.interim.me || c.interim.them);

  /** The transcript's panel shows: a recording runs or is paused, the transcript is on, and there is something to show. */
  function txShown(state, c) {
    if (!live(state) || state.captions === false) return false;
    return Boolean(state.transcript) || hasWords(c);
  }

  /**
   * The dim line at the foot of the transcript, or null: 'muted' while your microphone is muted during a recording;
   * 'listening' until the first words of a recording, and for a moment after a resume or an unmute; 'waiting' once
   * you have spoken and nothing has come from the other side yet.
   */
  function txNote(c, state, now) {
    if (!state || state.captions === false || !state.transcript) return null;
    if (state.status === 'recording' && mutedOf(state, 'me')) return 'muted';
    if (!hearing(state)) return null;
    if ((now < c.listeningUntil && now - c.lastCaptionAt >= RECENT_MS) || (!c.heard && !hasWords(c))) return 'listening';
    const said = c.said || {};
    if (said.me && !said.them && !c.interim.me && !mutedOf(state, 'them')) return 'waiting';
    return null;
  }

  /** The transcript panel's height: the one asked for (or about five lines), at least one line, at most 45% of the screen. */
  function txHeight(px, screenHeight) {
    const min = TX.HEAD_PX + TX.PAD_PX + TX.LINE_PX;
    const max = Math.max(min, Math.round((Number(screenHeight) || 0) * 0.45));
    const want = Number.isFinite(Number(px)) && Number(px) > 0 ? Number(px) : TX.HEAD_PX + TX.PAD_PX + TX.LINES * TX.LINE_PX;
    return Math.round(Math.min(Math.max(want, min), max));
  }

  /**
   * The transcript as the panel shows it: lines in a row from one speaker under one name, oldest first.
   * names: the other side's speakers are named (labels on and the switch on); people: [{ key, label }].
   * With names, a line still being said has no speaker yet ("···") and stays on its own until it settles.
   * A coach tip is a row of its own ({ key, tip }) after the line it followed, so the lines after it start a new group.
   */
  function groups(c, { names = false, people = [] } = {}) {
    const segs = [...c.lines];
    for (const src of ['them', 'me']) if (c.interim[src]) segs.push({ ...c.interim[src], interim: true });
    const out = [];
    // Coach tips sit after the line they followed; one whose line is no longer kept (or that came first) at the top.
    const kept = new Set(c.lines.map((l) => l.uid));
    const after = new Map();
    const tipRow = (t) => ({ key: `tip${t.id}`, tip: { id: t.id, kind: t.kind, text: t.text, ref: kept.has(t.ref) ? t.ref : null, seen: Boolean(t.seen), nice: Boolean(t.nice) } });
    for (const t of c.tips || []) {
      if (t.after && kept.has(t.after)) after.set(t.after, [...(after.get(t.after) || []), t]);
      else out.push(tipRow(t));
    }
    for (const s of segs) {
      let key;
      let name;
      let wait = false;
      if (s.src === 'me') {
        key = 'me';
        name = 'You';
      } else if (!names || !s.labelled) {
        key = 'them';
        name = 'Them';
      } else if (!s.who) {
        key = `u${s.uid}`;
        name = '···';
        wait = true;
      } else {
        const p = (people || []).find((x) => x && x.key === s.who);
        key = `p${s.who}`;
        name = p && p.label ? String(p.label) : 'Speaker';
      }
      const line = { uid: s.uid, text: s.text, ...(s.interim ? { interim: true } : {}), ...(s.late ? { late: true } : {}), ...(c.pinned.includes(s.uid) ? { pinned: true } : {}) };
      const last = out[out.length - 1];
      if (last && last.key === key) last.lines.push(line);
      else out.push({ key, src: s.src, name, ...(wait ? { wait: true } : {}), lines: [line] });
      if (!s.interim && after.has(s.uid)) for (const t of after.get(s.uid)) out.push(tipRow(t));
    }
    return out;
  }

  /** Whether a channel icon pulses: that side spoke a moment ago, and is not muted. */
  function speaking(c, state, side, now) {
    return Boolean(state && state.running) && !mutedOf(state, side) && c.speakingUntil[side] > now;
  }

  // ------------------------------------------------------- short messages

  // saved: the Saved card after Stop, which comes before the hints left over from the recording. pin: "Pinned 3:12",
  // the answer to a click on a line of the transcript, so it shows at once; what it covers waits and comes back.
  // following: "Claude is following this call", the one-line notice once the assistant opened on the call; it says what
  // just happened, so it goes before the recording notice, which comes back after.
  const RANK = { pin: 5, alert: 4, following: 4, notice: 3, saved: 3, nudge: 2, hint: 1, whatsnew: 0, tip: 0 };
  // A message that waited this long (unseen) no longer matters: a coach tip is about the moment it came.
  const STALE_MS = { pin: 5000, alert: 120000, notice: 120000, saved: 120000, following: 60000, nudge: 45000, hint: 60000, whatsnew: 120000, tip: 20000 };
  /*
   * How long a message stays: a confirmation 4 s, a coach
   * tip 12 s (it stays in the transcript after), a tip about Call.md (lib/tips.js) 10 s, the recording notice 10 s, something to fix 8 s (10 s when the caller
   * asked for 10 s or more, as for a recording that stopped by itself). Something to fix: a live
   * agent's alert, a message marked warn, or a hint its caller gave 8 s or more. A message with
   * buttons stays at least 8 s, so there is time to use them. The pointer over it still holds it.
   */
  // A coach tip is read during a call, so it stays a little longer than a tip about Call.md.
  const SHOW_MS = { confirm: 4000, tip: 10000, coach: 12000, notice: 10000, following: 6000, warn: 8000, warnLong: 10000, withActions: 8000 };
  function showFor(kind, f, hasActions) {
    if (kind === 'whatsnew') return { ms: 0, warn: false };
    const asked = Number(f.ms) || 0;
    const warn = f.warn === true || kind === 'alert' || (kind === 'hint' && asked >= 8000);
    let ms = kind === 'notice' ? SHOW_MS.notice : kind === 'nudge' ? SHOW_MS.coach : kind === 'tip' ? SHOW_MS.tip : warn ? (asked >= 10000 ? SHOW_MS.warnLong : SHOW_MS.warn) : SHOW_MS.confirm;
    // The following notice's Show is there for later too (the dot on Ask), so it keeps its short 6 s.
    if (kind === 'following') ms = SHOW_MS.following;
    else if (hasActions) ms = Math.max(ms, SHOW_MS.withActions);
    return { ms, warn };
  }
  const WAITS = new Set(['notice', 'whatsnew']); // kinds that never push the message on screen away: they come next
  const COPIED_MS = 1500; // "Copied" after the Copy button
  const MAX_WAITING = 6;
  const HELD_RANK = 3.5; // over the notices, cards and hints; an alert or a pin covers it for a moment
  const WARN_RANK = 3.6; // while a message lasts, so does something to fix: behind it, it would never be seen
  const rankOf = (q, m) => (m.stays ? HELD_RANK : q.held && m.kind === 'hint' && m.warn ? WARN_RANK : RANK[m.kind] === undefined ? RANK.hint : RANK[m.kind]);
  const stale = (m, now) => !m.stays && now - m.at >= STALE_MS[m.kind];

  function createMessages() {
    return { current: null, waiting: [], lastTick: null, held: null };
  }

  /** The buttons a message may carry ({ id, label, title, primary, quiet }), at most two. */
  function cleanActions(actions) {
    if (!Array.isArray(actions)) return [];
    return actions
      .filter((a) => a && typeof a.id === 'string' && a.id && typeof a.label === 'string' && a.label.trim())
      .slice(0, 2)
      .map((a) => ({ id: a.id, label: a.label.trim(), ...(typeof a.title === 'string' && a.title ? { title: a.title } : {}), ...(a.primary === true ? { primary: true } : {}), ...(a.quiet === true ? { quiet: true } : {}) }));
  }

  /** The highlights carried on a What's new bar card, at most three. */
  function cleanWhatsNewItems(items) {
    if (!Array.isArray(items)) return [];
    return items
      .filter((it) => it && typeof it.id === 'string' && it.id && typeof it.title === 'string' && it.title.trim() && typeof it.target === 'string' && it.target)
      .slice(0, 3)
      .map((it) => ({ id: it.id, title: it.title.trim(), body: typeof it.body === 'string' ? it.body.trim() : '', target: it.target }));
  }

  /**
   * A new short message: { kind, tag, text, ms, actions, slot, meeting }. Shown now, or queued behind
   * something more important. A slot names a message that says the current state of one thing
   * (the next recording's switches): a newer one takes its place, showing or waiting, so the
   * stale ones never pile up.
   */
  function pushMessage(q, f, now, { held = false } = {}) {
    if (!f) return false;
    const kind = RANK[f.kind] === undefined ? 'hint' : f.kind;
    const items = kind === 'whatsnew' ? cleanWhatsNewItems(f.items) : [];
    if (kind === 'whatsnew' ? !items.length : (typeof f.text !== 'string' || !f.text.trim())) return false;
    const actions = cleanActions(f.actions);
    const { ms, warn } = showFor(kind, f, actions.length > 0);
    const slot = typeof f.slot === 'string' && f.slot ? f.slot : null;
    const meeting = typeof f.meeting === 'string' && f.meeting ? f.meeting : null; // which call a Watch or Open button opens
    const tip = kind === 'nudge' && Number.isInteger(f.tip) ? f.tip : null; // the coach tip it shows (addTip's id)
    const id = kind === 'tip' && typeof f.id === 'string' && f.id ? f.id : null; // a tip about Call.md: which (lib/tips.js)
    const version = kind === 'whatsnew' && typeof f.version === 'string' && f.version.trim() ? f.version.trim() : null;
    const offerId = kind === 'whatsnew' && typeof f.offerId === 'string' && f.offerId.trim() ? f.offerId.trim() : null;
    // inline: its button sits on the line beside the words (Ask's notice), never on a row of its own.
    const msg = {
      kind,
      tag: f.tag || '',
      text: typeof f.text === 'string' ? f.text.trim() : '',
      ms: f.stays ? 0 : ms, // stays: no time of its own (holdMessage)
      left: f.stays ? Infinity : ms,
      at: now,
      closable: true,
      warn,
      actions,
      ...(f.stays === true ? { stays: true } : {}),
      ...(f.inline === true ? { inline: true } : {}),
      ...(f.failed === true ? { failed: true } : {}),
      ...(slot ? { slot } : {}),
      ...(meeting ? { meeting } : {}),
      ...(f.pageOffer ? { pageOffer: f.pageOffer } : {}),
      ...(tip ? { tip } : {}),
      ...(id ? { id } : {}),
      ...(kind === 'whatsnew' ? { items, ...(version ? { version } : {}), ...(offerId ? { offerId } : {}) } : {}),
    };
    const same = (m) => Boolean(m) && m.kind === msg.kind && (kind === 'whatsnew' ? m.version === msg.version : m.text === msg.text);
    if (kind === 'whatsnew') {
      if (same(q.current)) {
        if (!offerId || q.current.offerId === offerId) return false;
        q.current = msg;
        return true;
      }
      const idx = q.waiting.findIndex(same);
      if (idx !== -1) {
        if (!offerId || q.waiting[idx].offerId === offerId) return false;
        q.waiting[idx] = msg;
        return true;
      }
    }
    if (slot) {
      q.waiting = q.waiting.filter((m) => m.slot !== slot);
      if (q.current && q.current.slot === slot) {
        q.current = msg; // in place: the panel shows the new words at once
        return true;
      }
    }
    if (same(q.current)) {
      if (ms > 0) q.current.left = Math.max(q.current.left, ms);
      return false;
    }
    if (q.waiting.some(same)) return false;
    if (!q.current) {
      q.current = msg;
      return true;
    }
    const preempts = !held && !WAITS.has(kind) && rankOf(q, msg) > rankOf(q, q.current);
    if (preempts && q.current.kind !== 'tip' && q.current.kind !== 'whatsnew' && !q.current.done) q.waiting.unshift(q.current); // what it covers waits (a tip, whatsnew, or a "Copied", just goes)
    if (preempts) q.current = null;
    q.waiting.push(msg);
    q.waiting.sort((a, b) => rankOf(q, b) - rankOf(q, a)); // stable: the same rank keeps arrival order
    // More important: it goes first, unless something more important still waits (the recording notice).
    if (!q.current) q.current = q.waiting.shift();
    while (q.waiting.length > MAX_WAITING) {
      let low = 0;
      for (let i = 1; i < q.waiting.length; i += 1) if (rankOf(q, q.waiting[i]) <= rankOf(q, q.waiting[low])) low = i;
      q.waiting.splice(low, 1);
    }
    return true;
  }

  /**
   * Moves the clock on and returns the message to show (or null).
   * held: the pointer is over it, so its time stops.
   * covered: a question is in front of it or the controls are hidden, so it waits (and may go stale); a tip or whatsnew goes.
   */
  function tickMessages(q, now, { held = false, covered = false } = {}) {
    const dt = q.lastTick == null ? 0 : Math.max(0, now - q.lastTick);
    q.lastTick = now;
    q.waiting = q.waiting.filter((m) => !stale(m, now));
    // A message that lasts never ends by itself: what came before it while the pointer was over it shows now.
    if (q.current && q.current.stays && !held && q.waiting.length && rankOf(q, q.waiting[0]) > HELD_RANK) {
      const lasting = q.current;
      q.current = q.waiting.shift();
      q.waiting.push(lasting);
      q.waiting.sort((a, b) => rankOf(q, b) - rankOf(q, a));
    }
    if (q.current) {
      if (covered) {
        if (q.current.kind === 'tip' || q.current.kind === 'whatsnew' || stale(q.current, now)) q.current = null;
      } else if ((!held || q.current.done) && (q.current.ms > 0 || q.current.done)) {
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

  /**
   * held: what is so right now ({ slot, tag, text }, from the state, which comes again and again), or null. Its
   * message stays until it is over.
   */
  function holdMessage(q, held, now) {
    const slot = held ? held.slot : null;
    if (q.held === slot) return;
    if (q.held) clearSlot(q, q.held);
    q.held = slot;
    if (held) pushMessage(q, { kind: 'hint', warn: true, ...held, stays: true }, now);
  }

  /** A coach tip's card goes, showing or waiting: the tip was acted on, so it no longer needs saying. */
  function dropTip(q, id) {
    const was = Boolean(q.current && q.current.tip === id) || q.waiting.some((m) => m.tip === id);
    if (q.current && q.current.tip === id) q.current = null;
    q.waiting = q.waiting.filter((m) => m.tip !== id);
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
  const RECENT_ROWS = {
    'No Calls Yet': 'No calls yet',
    'All Calls': 'All calls',
    "Copy Last Call Link": "Copy last call link",
  };

  /** A row in the Recent calls pane that is not a call: its words in sentence case. */
  function recentRow(label) {
    return RECENT_ROWS[label] || label;
  }

  return {
    LISTEN_MS,
    SPEAKING_MS,
    MAX_LINES,
    CALL_LINES,
    MAX_TIPS,
    NOTE_TEXT,
    TX,
    RANK,
    STALE_MS,
    SHOW_MS,
    COPIED_MS,
    create,
    clear,
    hearing,
    addCaption,
    addLate,
    newestLive,
    lineOf,
    pin,
    unpin,
    pinnedText,
    atText,
    questionLine,
    addTip,
    seeTip,
    niceTip,
    unseenTips,
    tipsNewestFirst,
    snapshot,
    restore,
    applyState,
    panelMode,
    txShown,
    txNote,
    txHeight,
    groups,
    speaking,
    createMessages,
    pushMessage,
    tickMessages,
    dismissMessage,
    doneMessage,
    dropMessages,
    holdMessage,
    dropTip,
    clearSlot,
    recentCard,
    recentRow,
  };
});
