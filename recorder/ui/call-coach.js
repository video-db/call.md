'use strict';

/* Coaching notes and speech metrics inside the Coach disclosure. */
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
  /** Number of coaching moments. */
  function coachCount(model) {
    return model && model.coach ? coachCards(model.coach).length : 0;
  }

  function render(ctx, pane) {
    const { el, S } = ctx, m = S.model, c = m.coach;
    if (m.pending?.coach) { pane.append(el('p', 'quiet', 'Coach processing')); return; }
    if (c?.headline) pane.append(el('p', '', c.headline));
    if (c?.summary) pane.append(el('p', '', c.summary));
    const numbers = coachNumbers(m);
    if (numbers.length) pane.append(el('p', 'quiet', numbers.map(n => `${n.label} ${n.value}`).join(' · ')));
    if (m.coachStatus === 'failed' || m.coachTimedOut) pane.append(el('p', 'quiet', 'Speech patterns only'));
    if (!c && !numbers.length) pane.append(el('p', 'quiet', 'No coaching notes'));
    let group;
    for (const card of coachCards(c)) {
      if (group !== card.label) {
        group = card.label;
        pane.append(el('h3', '', group === 'Moment' ? 'Moments' : group));
      }
      const words = el('span', '', card.text);
      if (card.more) words.append(' ', el('span', 'try', card.more));
      const row = card.at === null ? el('p', 'ctip') : ctx.seekTarget('ctip', card.at, '. ' + words.textContent);
      row.append(words);
      if (card.at !== null) {
        row.append(el('span', 'at', clock(card.at)));
      }
      pane.append(row);
    }
    for (const habit of list(c?.habits)) if (text(habit)) pane.append(el('p', '', habit));
  }

  const api = { coachNumbers, coachCards, coachCount, render };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).coach = api;
})(typeof window !== 'undefined' ? window : null);
