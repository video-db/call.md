/*
 * The popped-out transcript's rules, apart from its page so each can be tested: search, Copy's text, the pins list,
 * the Coach tab's list, the notice line, coach tips kept inside a turn, and which assistant Ask opens. No DOM here:
 * the page's modules (sidepanel-*.js) draw what these work out. main.js requires it for Copy and Ask. Node tests
 * require it.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./captions'));
  else root.CallmdSideRules = factory(root.CallmdCaptions);
})(typeof self !== 'undefined' ? self : this, (CAP) => {
  'use strict';

  const MAX_HITS = 999; // more than anyone steps through; the count stays short
  // The questions under Ask, sent as they are written.
  const SUGGESTIONS = Object.freeze(['What did I miss?', 'Summarise so far', 'What should I ask next?']);

  // ----- Coach tips inside the turn

  /**
   * The transcript's groups (CallmdCaptions.groups) with each coach tip inside the turn it follows, so the speaker's
   * name is not written again after it: a tip goes into the turn before it as { tip }, and when the same speaker goes
   * on after the tip, their lines join that turn. A tip before any line stays a row of its own.
   */
  function nest(groups) {
    const out = [];
    for (const g of groups || []) {
      const last = out[out.length - 1];
      if (g.tip) {
        if (last && !last.tip) last.lines.push({ tip: g.tip });
        else out.push(g);
      } else if (last && !last.tip && last.key === g.key && last.lines.some((l) => l.tip)) {
        last.lines.push(...g.lines);
      } else {
        out.push({ ...g, lines: [...g.lines] });
      }
    }
    return out;
  }

  const spoken = (g) => (g && Array.isArray(g.lines) ? g.lines.filter((l) => l && !l.tip) : []);

  // ----- Search

  /** A line's words as they are drawn (ui/txview.js): split on any run of spaces, one space between. */
  function words(text) {
    return String(text || '').split(/\s+/).filter(Boolean).join(' ');
  }

  /**
   * Every place the search is found in the lines, oldest first: [{ uid, start, end }], start and end in the line's
   * words as drawn (words()). Any case, anywhere in a word, as written (no patterns); coach tips are not searched.
   */
  function findMatches(groups, q) {
    const want = words(q);
    if (!want) return [];
    const re = new RegExp(want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    const out = [];
    for (const g of groups || []) {
      for (const line of spoken(g)) {
        const text = words(line.text);
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text)) !== null) {
          out.push({ uid: line.uid, start: m.index, end: m.index + m[0].length });
          if (out.length >= MAX_HITS) return out;
        }
      }
    }
    return out;
  }

  const matchKey = (h) => `${h.uid}:${h.start}`;

  /**
   * The current match after finding again: the one it was on (key) while it is still found, else the nearest place,
   * else the first. Returns { at, key }; at is -1 with nothing found.
   */
  function keepMatch(hits, { at = -1, key = null } = {}) {
    if (!hits.length) return { at: -1, key: null };
    const kept = key ? hits.findIndex((h) => matchKey(h) === key) : -1;
    const i = kept >= 0 ? kept : Math.min(Math.max(at, 0), hits.length - 1);
    return { at: i, key: matchKey(hits[i]) };
  }

  /** The next (by 1) or previous (by -1) match, round from the last to the first. */
  function stepMatch(hits, at, by) {
    if (!hits.length) return { at: -1, key: null };
    const i = (((at + by) % hits.length) + hits.length) % hits.length;
    return { at: i, key: matchKey(hits[i]) };
  }

  /** "3/7" for the third of seven, "0/0" when nothing is found, '' with nothing searched for. */
  function countText(at, total, q) {
    if (!words(q)) return '';
    return total ? `${Math.min(Math.max(at, 0), total - 1) + 1}/${total}` : '0/0';
  }

  // ----- Copy, pins and the Coach tab

  /**
   * The transcript so far as plain text, for Copy: one paragraph per turn, "Name: what was said", the words still
   * being said included. Coach tips are left out. A speaker not yet told apart ("···") is "Them".
   */
  function copyText(groups) {
    const out = [];
    for (const g of groups || []) {
      const said = spoken(g).map((l) => words(l.text)).filter(Boolean).join(' ');
      if (!said) continue;
      out.push(`${g.wait || !g.name ? 'Them' : String(g.name)}: ${said}`);
    }
    return out.length ? `${out.join('\n\n')}\n` : '';
  }

  const CLIP = 60; // a pinned line in the pins list: this many characters, then …
  const clip = (text) => {
    const chars = Array.from(words(text));
    return chars.length > CLIP ? `${chars.slice(0, CLIP - 1).join('').trimEnd()}…` : chars.join('');
  };

  /** The pins list: each pinned line still kept, in the order said, with its time in the recording. */
  function pinRows(c) {
    return (c.pinned || [])
      .map((uid) => CAP.lineOf(c, uid))
      .filter(Boolean)
      .sort((a, b) => (a.at || 0) - (b.at || 0) || a.uid - b.uid)
      .map((l) => ({ uid: l.uid, time: CAP.atText(l.at), text: clip(l.text) }));
  }

  /** The Coach tab: every tip so far, newest first, with its time and what the transcript shows on its row. */
  function coachRows(c) {
    const kept = new Set((c.lines || []).map((l) => l.uid));
    return CAP.tipsNewestFirst(c).map((t) => ({ id: t.id, time: CAP.atText(t.at), text: t.text, ref: kept.has(t.ref) ? t.ref : null, seen: Boolean(t.seen), nice: Boolean(t.nice) }));
  }

  // ----- The notice line

  /** The short tips, one a time the window opens. name: the assistant Ask opens. */
  function tips(name) {
    return ['Click a line to pin that moment.', 'Press Enter in search for the next match.', name ? `Ask below opens ${name} about this call.` : 'Ask below opens Claude or ChatGPT.', 'All coach tips are in the Coach tab.', 'Drag the top to move this window.'];
  }

  /**
   * The notice line's own state: { note, hidden, tipsOff, opening }. note: the panel's state now (captions.js txNote:
   * 'listening', 'waiting', 'muted' or null); hidden: the note × hid; tipsOff: × on a tip; opening: how often the
   * window opened (a different tip each time).
   */
  function noticeStart(opening = 1) {
    return { note: null, hidden: null, tipsOff: false, opening: Number.isInteger(opening) && opening > 0 ? opening : 1 };
  }

  /** The panel's state changed: a note × hid shows again once the state is something else. */
  function noticeNote(n, note) {
    const next = note && CAP.NOTE_TEXT[note] ? note : null;
    return next === n.note ? n : { ...n, note: next, hidden: n.hidden === next ? n.hidden : null };
  }

  /**
   * What the line shows: a state always wins (until × hides it); with none, one short tip (until × turns tips off for
   * this window); else nothing. Returns { kind: 'state', note, text, breathe } | { kind: 'tip', text } | null.
   */
  function noticeView(n, name) {
    if (n.note && n.hidden !== n.note) return { kind: 'state', note: n.note, text: CAP.NOTE_TEXT[n.note], breathe: n.note !== 'muted' };
    if (n.note || n.tipsOff) return null;
    const list = tips(name);
    return { kind: 'tip', text: list[(n.opening - 1) % list.length] };
  }

  /** ×: on a state, hidden until the state changes; on a tip, tips off for this window. */
  function noticeDismiss(n, name) {
    const v = noticeView(n, name);
    if (!v) return n;
    return v.kind === 'state' ? { ...n, hidden: v.note } : { ...n, tipsOff: true };
  }

  // ----- Ask

  /**
   * Which assistant the popped-out transcript's Ask opens: the one picked (Settings, Assistants, or the first pick),
   * else none: { id: null } and Ask offers Claude and ChatGPT. state: the controls' state (askDefault). { id, name }.
   */
  function askWith(state) {
    const id = state && (state.askDefault === 'claude' || state.askDefault === 'chatgpt') ? state.askDefault : null;
    return { id, name: id === 'chatgpt' ? 'ChatGPT' : id ? 'Claude' : null };
  }

  /**
   * The pill and the popped-out transcript: { pop: true | false | null (leave it), forPill }. small: the bar became the
   * pill (true) or full again (false); popped: the transcript is in its side panel now; captions: Show Live Transcript;
   * live: recording or paused; forPill: the pill popped it, and the person hasn't moved or docked it since.
   */
  function pillPop({ small, popped, captions, live, forPill }) {
    if (small) return popped || captions === false || !live ? { pop: null, forPill } : { pop: true, forPill: true };
    if (!forPill) return { pop: null, forPill: false };
    return { pop: popped ? false : null, forPill: false };
  }

  return { pillPop, MAX_HITS, SUGGESTIONS, nest, words, findMatches, keepMatch, stepMatch, countText, copyText, pinRows, coachRows, noticeStart, noticeNote, noticeView, noticeDismiss, askWith };
});
