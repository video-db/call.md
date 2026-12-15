'use strict';

/* Each line is one seek target. Its speaker and time are available even while the time is faded out. */
(function (root) {
  const F = root && root.CallFormat ? root.CallFormat : require('./call-format');
  const { list, text, sec, clock } = F;

  const speaker = (line) => line.src === 'me' ? 'You' : text(line.name) || 'Them';
  const BATCH = 80;
  function indexLines(segments) {
    return list(segments).map((line, segment) => {
      if (!line || sec(line.start) === null || !text(line.text)) return null;
      const name = speaker(line);
      return { segment, start: line.start, text: line.text, src: line.src === 'me' ? 'me' : 'them', name,
        search: (name + ' ' + line.text).toLocaleLowerCase() };
    }).filter(Boolean).sort((a, b) => a.start - b.start);
  }
  function lineAt(index, at) {
    let lo = 0, hi = index.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (index[mid].start <= at + 0.01) lo = mid + 1;
      else hi = mid;
    }
    return index[lo - 1] || null;
  }
  function matching(index, query) {
    const q = text(query).trim().toLocaleLowerCase();
    return q ? index.filter(line => line.search.includes(q)) : index;
  }
  const sameTurn = (a, b) => a && a.src === b.src && a.name === b.name;
  function groupTurns(lines) {
    const turns = [];
    for (const line of lines) {
      const last = turns.at(-1);
      if (sameTurn(last, line)) last.lines.push(line);
      else turns.push({ src: line.src, name: line.name, start: line.start, lines: [line] });
    }
    return turns;
  }
  function transcriptTurns(segments, query = '') {
    return groupTurns(matching(indexLines(segments), query)).map(turn => ({
      ...turn, lines: turn.lines.map(({ start, text }) => ({ start, text })),
    }));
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
  function dispose(state) {
    state.transcriptObserver?.disconnect();
    state.transcriptObserver = state.transcript = null;
  }
  function fill(ctx, limit = BATCH) {
    const { doc, el, S } = ctx, pane = doc.getElementById('transcript-lines');
    S.transcriptObserver?.disconnect();
    pane.replaceChildren();
    const query = S.transcriptQuery, view = S.transcript;
    view.rows.clear();
    const matches = matching(view.index, query);
    if (!matches.length) { pane.append(el('p', 'quiet', 'No matching lines.')); return; }

    // One batch ahead of the viewport. The button also works without scrolling.
    const more = ctx.button('Show more lines', 'link', () => append(BATCH, true));
    const observer = S.transcriptObserver = new IntersectionObserver(entries => {
      if (more.isConnected && entries.some(entry => entry.isIntersecting)) append(BATCH);
    }, { root: doc.getElementById('content'), rootMargin: '500px' });
    function append(count, focus = false) {
      observer.disconnect();
      focus ||= doc.activeElement === more;
      more.remove();
      const start = view.rows.size;
      let previous = matches[start - 1], first;
      for (const turn of groupTurns(matches.slice(start, start + count))) {
        const box = sameTurn(previous, turn) ? pane.lastElementChild : el('div', 'turn');
        for (const line of turn.lines) {
          const row = ctx.seekTarget('bub', line.start, ', ' + turn.name + ': ' + line.text);
          first ||= row;
          view.rows.set(line, row);
          row.dataset.at = String(line.start);
          row.dataset.segment = String(line.segment);
          const name = el('span', 'who'), words = el('span'), at = el('span', 'at');
          if (!sameTurn(previous, line)) name.append(highlighted(ctx, turn.name, query));
          words.append(highlighted(ctx, line.text, query));
          if (row.matches('button')) at.append(ctx.icon('play'));
          at.append(clock(line.start));
          row.append(name, words, at); box.append(row);
          previous = line;
        }
        if (!box.parentNode) pane.append(box);
      }
      if (view.rows.size < matches.length) { pane.append(more); observer.observe(more); }
      if (focus) first?.focus();
    }
    append(limit);
  }
  function render(ctx, pane) {
    const { el, S } = ctx;
    const limit = Math.max(BATCH, S.transcript?.rows.size || 0);
    S.transcript = { index: indexLines(S.model.segments), rows: new Map() };
    // Keep the native search field, selection and expanded state across speaker and segment updates.
    if (pane.querySelector('#transcript-lines')) { fill(ctx, limit); return; }
    pane.replaceChildren();
    if (!S.transcript.index.length) { pane.append(el('p', 'quiet', 'No speech was transcribed in this call.')); return; }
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

  const api = { transcriptTurns, render, dispose, lineAt };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).transcript = api;
})(typeof window !== 'undefined' ? window : null);
