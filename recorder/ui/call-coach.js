'use strict';

/* A call's page, the Coach tab (app.html loads it before app.js): the call in three numbers, from its own speech
 * (talk share, your questions, your longest stretch), then the coach's take and each note as a card with Play the
 * moment (ctx.seek). A skeleton shows until the notes are written. */
(function (root) {
  const F = root && root.CallFormat ? root.CallFormat : require('./call-format');
  const { list, text, finite, sec, clock } = F;

  /**
   * The numbers Coach opens with, only those the call's speech gives: what share you talked (not when one side was
   * muted while the other spoke), how many questions you asked, and your longest stretch without them speaking.
   * [{ value, label }], none for a call without speech.
   */
  function coachNumbers(model) {
    const m = (model && model.metrics) || {}, out = [];
    if (!model || !model.hasSpeech) return out;
    if (model.talkShareKnown !== false && m.talkRatio && finite(m.talkRatio.me)) out.push({ value: `${Math.round(m.talkRatio.me * 100)}%`, label: 'You talked' });
    if (m.questions && Number.isInteger(m.questions.me) && m.questions.me >= 0) out.push({ value: String(m.questions.me), label: 'Questions you asked' });
    const lt = model.longestTurn;
    if (lt && finite(lt.start) && finite(lt.end) && lt.end > lt.start) out.push({ value: clock(lt.end - lt.start), label: 'Longest stretch' });
    return out;
  }
  /** The coach's notes as cards: what went well, for your next call (with what to try), then its moments. */
  function coachCards(coach) {
    const c = coach || {}, cards = [];
    for (const row of list(c.strengths)) if (row && text(row.point)) cards.push({ label: 'What went well', text: row.point, at: sec(row.at) });
    for (const row of list(c.improvements)) if (row && text(row.point)) cards.push({ label: 'For your next call', text: row.point, more: text(row.try), at: sec(row.at) });
    for (const row of list(c.moments)) if (row && sec(row.at) !== null && (text(row.title) || text(row.note))) cards.push({ label: 'Moment', text: text(row.title) || text(row.note), more: text(row.title) ? text(row.note) : '', at: row.at });
    return cards;
  }
  /** The number on the Coach tab: its cards. */
  function coachCount(model) {
    return model && model.coach ? coachCards(model.coach).length : 0;
  }

  function render(ctx, pane) {
    const { doc, el, button, S } = ctx, m = S.model, c = m.coach;
    if (m.pending && m.pending.coach) { ctx.skeleton(pane, [90, 76, 48]); return; }
    const numbers = coachNumbers(m);
    if (numbers.length) {
      const score = el('div', 'score');
      for (const n of numbers) { const tile = el('div'); tile.append(el('b', '', n.value), el('span', '', n.label)); score.append(tile); }
      pane.append(score);
    }
    if (m.coachStatus === 'failed' || m.coachTimedOut) pane.append(el('p', 'quiet', 'The written coach notes aren’t available. These observations come from the call’s speech patterns.'));
    if (!c) { pane.append(el('p', 'quiet', 'No coach’s take for this call.')); return; }
    const lede = el('div', 'coach-lede'); lede.append(el('div', 'read', m.coachSource === 'ai' ? 'Coach’s take' : 'From your speech patterns'));
    if (c.headline) lede.append(el('h2', '', c.headline)); if (c.summary) lede.append(el('p', '', c.summary));
    pane.append(lede);
    for (const card of coachCards(c)) {
      const box = el('div', 'ctip'), head = el('div', 'h', card.label);
      if (card.at !== null) head.append(el('span', '', clock(card.at)));
      box.append(head, el('p', '', card.text));
      if (card.more) box.append(el('p', 'try', card.more));
      if (card.at !== null) {
        const play = button('', 'play-moment', () => ctx.seek(card.at, play)); play.setAttribute('aria-label', `Play the moment at ${clock(card.at)}`);
        const tri = doc.createElementNS('http://www.w3.org/2000/svg', 'svg'); tri.setAttribute('viewBox', '0 0 256 256'); tri.setAttribute('fill', 'currentColor'); tri.setAttribute('aria-hidden', 'true');
        const path = doc.createElementNS(tri.namespaceURI, 'path'); path.setAttribute('d', 'M232.4,114.49,88.32,26.35a16,16,0,0,0-16.2-.3A15.86,15.86,0,0,0,64,39.87V216.13A15.94,15.94,0,0,0,80,232a16.07,16.07,0,0,0,8.36-2.35L232.4,141.51a15.81,15.81,0,0,0,0-27Z'); tri.append(path);
        play.append(tri, doc.createTextNode('Play the moment')); box.append(play);
      }
      pane.append(box);
    }
  }

  const api = { coachNumbers, coachCards, coachCount, render };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).coach = api;
})(typeof window !== 'undefined' ? window : null);
