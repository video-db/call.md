'use strict';

/* Each line is one seek target. Its speaker and time are available even while the time is faded out. */
(function (root) {
  const F = root && root.CallFormat ? root.CallFormat : require('./call-format');
  const { list, text, sec, clock } = F;

  const speaker = (line) => line.src === 'me' ? 'You' : text(line.name) || 'Them';
  /**
   * The lines that match a search (in the speaker's name or the words), grouped into turns: one speaker's lines in a
   * row share a name. [{ src, name, start, lines: [{ start, text }] }].
   */
  function transcriptTurns(segments, query = '') {
    const q = text(query).trim().toLocaleLowerCase(), turns = [];
    for (const line of list(segments)) {
      if (!line || sec(line.start) === null || !text(line.text)) continue;
      const name = speaker(line);
      if (q && !`${name} ${line.text}`.toLocaleLowerCase().includes(q)) continue;
      const last = turns[turns.length - 1], src = line.src === 'me' ? 'me' : 'them';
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
    for (const turn of transcriptTurns(S.model.segments, query)) {
      const box = el('div', 'turn');
      for (const [index, line] of turn.lines.entries()) {
        const row = button('', 'bub', () => ctx.seek(line.start, row));
        row.dataset.at = String(line.start);
        const name = el('span', 'who'), words = el('span'), at = el('span', 'at');
        if (!index) name.append(highlighted(ctx, turn.name, query));
        words.append(highlighted(ctx, line.text, query));
        at.append(ctx.icon('play'), clock(line.start));
        row.setAttribute('aria-label', `Play from ${clock(line.start)}, ${turn.name}: ${line.text}`);
        row.append(name, words, at); box.append(row);
      }
      pane.append(box);
    }
    if (!pane.childElementCount) pane.append(el('p', 'quiet', 'No matching lines.'));
  }
  function render(ctx, pane) {
    const { el, S } = ctx;
    if (!list(S.model.segments).length) { pane.append(el('p', 'quiet', 'No speech was transcribed in this call.')); return; }
    const head = el('div', 'transcript-head'), search = el('label', 'search transcript-search'), input = el('input');
    const toggle = ctx.button('', 'icon-button', () => {
      search.hidden = !search.hidden;
      toggle.setAttribute('aria-expanded', String(!search.hidden));
      if (!search.hidden) input.focus();
      else if (input.value) { input.value = S.transcriptQuery = ''; fill(ctx); }
    });
    search.hidden = !S.transcriptQuery;
    toggle.setAttribute('aria-label', 'Search transcript');
    toggle.setAttribute('aria-expanded', String(!search.hidden));
    toggle.append(ctx.icon('search'));
    head.append(el('h2', '', 'Transcript'), toggle);
    input.autocomplete = 'off'; input.spellcheck = false;
    input.id = 'transcript-search'; input.type = 'search'; input.placeholder = 'Search the transcript'; input.setAttribute('aria-label', 'Search the transcript'); input.value = S.transcriptQuery;
    search.append(ctx.icon('search'), input); const lines = el('div'); lines.id = 'transcript-lines';
    pane.append(head, search, lines); input.addEventListener('input', () => { S.transcriptQuery = input.value; fill(ctx); }); fill(ctx);
  }

  const api = { transcriptTurns, render };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).transcript = api;
})(typeof window !== 'undefined' ? window : null);
