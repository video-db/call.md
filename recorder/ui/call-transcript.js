'use strict';

/* A call's page, the Transcript tab (app.html loads it before app.js): a search row, then the call's lines as bubbles
 * under each speaker's name, as the popped-out transcript draws them; a click on a line or its time plays it
 * (ctx.seek). Every name and word is a text node, so a transcript can never add markup. */
(function (root) {
  const F = root && root.CallFormat ? root.CallFormat : require('./call-format');
  const { list, text, sec, clock } = F;

  // unnamed: filled in after the call where nobody can say who spoke (lib/transcript.js linesFrom).
  const speaker = (line) => line.unnamed ? 'Unknown speaker' : line.src === 'me' ? 'You' : text(line.name) || 'Them';
  const UNNAMED_TIP = "These words were filled in after the call. Who said each line isn't known.";
  /**
   * The lines that match a search (in the speaker's name or the words), grouped into turns: one speaker's lines in a
   * row share a name. A line without a known speaker is always a turn of its own, since the next can be someone else's;
   * first marks the one a run of them begins with. [{ src, name, start, lines: [{ start, text }], unnamed?, first? }].
   */
  function transcriptTurns(segments, query = '') {
    const q = text(query).trim().toLocaleLowerCase(), turns = [];
    for (const line of list(segments)) {
      if (!line || sec(line.start) === null || !text(line.text)) continue;
      const name = speaker(line);
      if (q && !`${name} ${line.text}`.toLocaleLowerCase().includes(q)) continue;
      const last = turns[turns.length - 1], src = line.src === 'me' ? 'me' : 'them';
      if (line.unnamed) { turns.push({ src: null, unnamed: true, first: !last?.unnamed, name, start: line.start, lines: [{ start: line.start, text: line.text }] }); continue; }
      if (last && last.src === src && last.name === name) last.lines.push({ start: line.start, text: line.text });
      else turns.push({ src, name, start: line.start, lines: [{ start: line.start, text: line.text }] });
    }
    return turns;
  }
  function highlighted(ctx, value, query) {
    const { doc, el } = ctx, fragment = doc.createDocumentFragment(), source = text(value), q = query.trim().toLocaleLowerCase();
    if (!q) { fragment.append(doc.createTextNode(source)); return fragment; }
    let from = 0, at; const lower = source.toLocaleLowerCase();
    while ((at = lower.indexOf(q, from)) !== -1) {
      fragment.append(doc.createTextNode(source.slice(from, at)), el('mark', '', source.slice(at, at + q.length))); from = at + q.length;
    }
    fragment.append(doc.createTextNode(source.slice(from))); return fragment;
  }
  function fill(ctx) {
    const { doc, el, button, S } = ctx, pane = doc.getElementById('transcript-lines'); if (!pane) return; pane.replaceChildren();
    const query = S.transcriptQuery;
    for (const turn of transcriptTurns(S.model.lines, query)) {
      const box = el('div', 'turn'), who = el('div', `who${turn.unnamed ? ' unnamed' : turn.src === 'me' ? ' you' : ''}`), name = el('span');
      const total = turn.lines.length;
      if (who.style) who.style.zIndex = String(total + 1);
      name.append(highlighted(ctx, turn.name, query));
      const time = button(clock(turn.start), 't', () => ctx.seek(turn.start, box.querySelector('.bub'))); time.setAttribute('aria-label', `Play from ${clock(turn.start)}`);
      if (S.model.readOnly) time.disabled = true;
      who.append(name, time); if (turn.first) who.append(ctx.infoMark(UNNAMED_TIP)); box.append(who);
      for (let i = 0; i < total; i++) {
        const line = turn.lines[i];
        const bubble = button('', 'bub', () => ctx.seek(line.start, bubble)); bubble.dataset.at = String(line.start);
        if (S.model.readOnly) bubble.disabled = true;
        if (bubble.style) bubble.style.zIndex = String(total - i);
        bubble.append(highlighted(ctx, line.text, query)); box.append(bubble);
      }
      pane.append(box);
    }
    if (!pane.childElementCount) pane.append(el('p', 'quiet', 'No matching lines.'));
  }
  function render(ctx, pane) {
    const { el, S } = ctx;
    if (!list(S.model.lines).length) { pane.append(el('p', 'quiet', 'No speech was transcribed in this call.')); return; }
    const search = el('label', 'search transcript-search'), input = el('input');
    input.autocomplete = 'off'; input.spellcheck = false;
    input.id = 'transcript-search'; input.type = 'search'; input.placeholder = 'Search the transcript'; input.setAttribute('aria-label', 'Search the transcript'); input.value = S.transcriptQuery;
    search.append(ctx.icon('search'), input); const lines = el('div'); lines.id = 'transcript-lines';
    pane.append(search, lines); input.addEventListener('input', () => { S.transcriptQuery = input.value; fill(ctx); }); fill(ctx);
  }

  const api = { transcriptTurns, render };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).transcript = api;
})(typeof window !== 'undefined' ? window : null);
