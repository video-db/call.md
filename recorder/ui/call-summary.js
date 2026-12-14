'use strict';

/* A call's page, the Summary tab and the processing steps (app.html loads it before app.js). The summary is text from
 * main, never markup; a time in it is a chip that moves the player (ctx.chip). */
(function (root) {
  const F = root && root.CallFormat ? root.CallFormat : require('./call-format');
  const { list, text, percent } = F;

  function summaryState(model) {
    const s = model.summaryData;
    const supported = s && s.summary && typeof s.summary === 'object' && ['overview', 'decisions', 'actionItems', 'keyPoints'].some(key => list(s.summary[key]).some(row => row && text(row.text)));
    if (s && s.status === 'ready' && supported) return { kind: 'ready', data: s.summary };
    if (model.summary) return { kind: 'markdown', markdown: model.summary };
    if (s && s.status === 'ready' && !supported) return { kind: 'failed', message: 'The saved summary couldn’t be read. Your transcript is still here.' };
    if (model.summaryTimedOut) return { kind: 'failed', message: 'The summary is taking longer than expected.' };
    if (s && s.status === 'pending') return { kind: 'pending', message: 'Writing summary…' };
    if (s && s.status === 'failed') return { kind: 'failed', message: text(s.message).slice(0, 400) || 'The summary couldn’t be written. Your transcript is still here.' };
    if (s && s.status === 'skipped') return { kind: 'none', message: s.reason === 'disabled' ? 'Automatic summaries were off for this call.' : 'There wasn’t enough transcript to write a summary.' };
    return { kind: 'none', message: 'No written summary for this call. You can read the transcript or ask Claude or ChatGPT.' };
  }

  /**
   * The processing steps, named, from real state: done, now (spinning), waiting or failed. Each has a key that stays as
   * its words change ("Writing the summary…" becomes "Summary written"), and a step that runs says which of how many
   * it is ({ at, of }).
   */
  function stepItems(model) {
    const items = [], summary = summaryState(model), recording = model.recording || {}, pending = model.pending || {};
    items.push(model.hasSpeech ? { key: 'transcript', label: 'Transcript saved', kind: 'done' } : { key: 'transcript', label: 'No speech was transcribed', kind: 'wait' });
    if (summary.kind === 'ready' || summary.kind === 'markdown') items.push({ key: 'summary', label: 'Summary written', kind: 'done' });
    else if (summary.kind === 'pending') items.push({ key: 'summary', label: 'Writing the summary…', kind: 'now' });
    else if (summary.kind === 'failed') items.push({ key: 'summary', label: 'No summary', kind: 'wait' }); // the reason is in the Summary view
    if (pending.coach) items.push(pending.summary ? { key: 'coach', label: 'The coach’s notes', kind: 'wait' } : { key: 'coach', label: 'Writing the coach’s notes…', kind: 'now' });
    else if (model.coachSource === 'ai') items.push({ key: 'coach', label: 'Coach’s notes written', kind: 'done' });
    const media = model.video ? 'video' : 'audio';
    if (recording.status === 'ready') items.push({ key: 'media', label: model.video ? 'Video ready' : 'Audio ready', kind: 'done' });
    else if (recording.status === 'pending') {
      const p = percent(recording.delivery && recording.delivery.percent);
      items.push({ key: 'media', label: `Processing the ${media}…${p === null ? '' : ` ${p}%`}`, kind: 'now' });
    } else if (recording.status === 'failed') items.push({ key: 'media', label: 'Couldn’t process the recording', kind: 'bad', folder: true });
    items.forEach((item, i) => { if (item.kind === 'now') item.step = { at: i + 1, of: items.length }; });
    return items;
  }
  /** Shown while a call processes (and until the page is left, so the last steps tick in place). */
  function processing(model) {
    const summary = summaryState(model), recording = model.recording || {}, pending = model.pending || {};
    return summary.kind === 'pending' || Boolean(pending.coach) || recording.status === 'pending' || recording.status === 'failed';
  }

  /** The steps as a card, one a line; a check draws only as a step turns done while the page shows. */
  function steps(ctx, model) {
    const { doc, el, button, S } = ctx;
    const out = el('div', 'steps'); out.setAttribute('role', 'status');
    stepItems(model).forEach((item) => {
      const key = item.key, fresh = item.kind === 'done' && S.stepsWas[key] !== undefined && S.stepsWas[key] !== 'done';
      S.stepsWas[key] = item.kind;
      const step = el('span', `step ${item.kind}${fresh ? ' fresh' : ''}`);
      if (item.kind !== 'bad') {
        const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'step-icon'); svg.setAttribute('aria-hidden', 'true');
        const arc = doc.createElementNS(svg.namespaceURI, 'circle'); arc.setAttribute('class', 'arc'); arc.setAttribute('cx', '12'); arc.setAttribute('cy', '12'); arc.setAttribute('r', '8');
        const tick = doc.createElementNS(svg.namespaceURI, 'path'); tick.setAttribute('class', 'tick'); tick.setAttribute('d', 'm6 12.5 4 4L18 8');
        svg.append(arc, tick); step.append(svg);
      }
      const counted = item.kind === 'now' && /^(.*?)(\d+)%$/.exec(item.label);
      if (counted) step.append(doc.createTextNode(counted[1]), ctx.counting(`step-${key}`, Number(counted[2])));
      else step.append(doc.createTextNode(item.label));
      if (item.step) step.append(el('span', 'step-count', `step ${item.step.at} of ${item.step.of}`));
      if (item.folder) step.append(button('Open folder', 'step-link', () => ctx.action({ type: 'open-folder', id: S.selected })));
      out.append(step);
    });
    return out;
  }

  const rowsOf = (rows) => list(rows).filter((row) => row && text(row.text));
  const SECTIONS = [['decisions', 'Decisions'], ['actionItems', 'Action items'], ['keyPoints', 'Key points']];
  const wordCount = (value) => (text(value).match(/\S+/g) || []).length;
  /** "N min read" for a summary (summaryState): its words at 200 a minute, at least one. */
  function readingMinutes(state) {
    const words = state.kind === 'ready' ? ['overview', ...SECTIONS.map(([key]) => key)].reduce((n, key) => n + rowsOf(state.data[key]).reduce((m, row) => m + wordCount(row.text), 0), 0)
      : state.kind === 'markdown' ? wordCount(state.markdown) : 0;
    return Math.max(1, Math.ceil(words / 200));
  }
  /** The jump chips: each section with items, in page order, with its count. */
  function jumpCounts(data) {
    return SECTIONS.map(([key, label]) => ({ key, label, count: rowsOf(data && data[key]).length })).filter((s) => s.count);
  }
  /**
   * An action item's owner, only when its words name one as "Owner: Dan" (at the end, or in brackets): { text, owner },
   * the text without the owner. Otherwise the text as it is and no owner: an owner is never guessed from the words.
   */
  function ownerOf(value) {
    const words = text(value).trim();
    const found = /^(.*?)[\s,;.\u2013\u2014-]*[([]?\s*owner:\s*([^()[\]\n,;.]{1,40}?)\s*[)\]]?[.]?$/i.exec(words);
    if (found && found[1].trim() && found[2].trim()) return { text: found[1].trim(), owner: found[2].trim() };
    const first = /^owner:\s*([^()[\]\n,;.\u2013\u2014-]{1,40}?)\s*[\u2013\u2014:-]\s*(.+)$/i.exec(words);
    if (first) return { text: first[2].trim(), owner: first[1].trim() };
    return { text: words, owner: null };
  }

  /**
   * An action item's tick box: it ticks at once, and main keeps it in the call's folder (actions.json); if that fails,
   * it unticks and says so. S.ticks holds a click until the call's next model has it.
   */
  function tickBox(ctx, row, said) {
    const { doc, button, S } = ctx, done = S.ticks.has(row.text) ? S.ticks.get(row.text) : list(S.model.ticks).includes(row.text);
    const box = button('', 'tick', async () => {
      const now = box.getAttribute('aria-checked') !== 'true';
      const set = (on) => { box.setAttribute('aria-checked', String(on)); box.classList.toggle('fresh', on); S.ticks.set(row.text, on); };
      set(now);
      try {
        const reply = await ctx.invoke({ type: 'tick', id: S.selected, item: row.text, done: now });
        if (reply && reply.ok === false) { set(!now); ctx.notice(reply.message || 'That action couldn’t be completed. Please try again.'); }
      } catch { set(!now); ctx.notice('That action couldn’t be completed. Please try again.'); }
    });
    box.setAttribute('role', 'checkbox'); box.setAttribute('aria-checked', String(done)); box.setAttribute('aria-label', `Done: ${said.text}`);
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const tick = doc.createElementNS(svg.namespaceURI, 'path'); tick.setAttribute('d', 'm5.5 12.5 4 4L18.5 8'); svg.append(tick); box.append(svg);
    return box;
  }
  /** One row of a section: a dot or the action item's tick box, the words, the owner and the time that plays it. */
  function item(ctx, row, action) {
    const { el } = ctx, line = el('li', 'item'), words = el('span', 'item-text');
    const said = action ? ownerOf(row.text) : { text: row.text, owner: null };
    let mark = null;
    if (action) mark = tickBox(ctx, row, said);
    else { mark = el('i', 'dot'); mark.setAttribute('aria-hidden', 'true'); }
    words.append(said.text);
    if (said.owner) words.append(el('span', 'owner', said.owner));
    const c = ctx.chip(row.at, text(row.quote)); if (c) words.append(c);
    line.append(mark, words);
    return line;
  }
  /** A jump chip scrolls the column to its section, whose heading takes the focus for the keyboard. */
  function jump(ctx, key) {
    const { doc, RM } = ctx, body = doc.getElementById('call-body'), heading = doc.getElementById(`summary-${key}`);
    if (!body || !heading) return;
    const top = body.scrollTop + heading.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
    body.scrollTo({ top: Math.max(0, top), behavior: RM.matches ? 'auto' : 'smooth' });
    heading.focus({ preventScroll: true });
  }
  function structured(ctx, pane, data) {
    const { el, button } = ctx;
    for (const row of rowsOf(data.overview)) {
      const p = el('p', 'outcome', row.text), c = ctx.chip(row.at, text(row.quote)); if (c) p.append(c);
      pane.append(p);
    }
    const counts = jumpCounts(data);
    if (counts.length) {
      const chips = el('div', 'jump'); chips.setAttribute('aria-label', 'Go to');
      for (const s of counts) { const b = button(s.label, '', () => jump(ctx, s.key)); b.dataset.jump = s.key; b.append(el('b', '', s.count)); chips.append(b); }
      pane.append(chips);
    }
    for (const [key, label] of SECTIONS) {
      const rows = rowsOf(data[key]);
      if (!rows.length) continue;
      const heading = el('h3', '', label); heading.id = `summary-${key}`; heading.tabIndex = -1;
      const ul = el('ul', 'items');
      for (const row of rows) ul.append(item(ctx, row, key === 'actionItems'));
      pane.append(heading, ul);
    }
  }
  function markdown(ctx, pane, value) {
    const { el } = ctx;
    // Earlier calls may have a human-written Markdown summary. A deliberately small text-only subset
    // keeps it readable without giving links, HTML or model output a way to navigate this app.
    let ul = null;
    for (const line of String(value).split('\n')) {
      if (!line.trim()) { ul = null; continue; }
      const h = /^#{1,6}\s+(.+)$/.exec(line), item = /^\s*[-*]\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(line);
      if (h) { pane.append(el('h3', '', h[1])); ul = null; }
      else if (item) { if (!ul) { ul = el('ul'); pane.append(ul); } ul.append(el('li', '', item[1])); }
      else { pane.append(el('p', '', line)); ul = null; }
    }
  }
  function render(ctx, pane) {
    const { el, button, S } = ctx, s = summaryState(S.model);
    // While the call processes (and until the page is left, so the last steps tick in place), its steps come first.
    if (S.showSteps) pane.append(steps(ctx, S.model));
    if (s.kind === 'ready' || s.kind === 'markdown') pane.append(el('div', 'read', `Summary · ${readingMinutes(s)} min read`));
    if (s.kind === 'ready') structured(ctx, pane, s.data);
    else if (s.kind === 'markdown') markdown(ctx, pane, s.markdown);
    else if (s.kind === 'pending') ctx.skeleton(pane, [90, 70, 80]); // a shimmer where the summary will be
    else {
      pane.append(el('p', s.kind === 'failed' ? 'failure' : 'quiet', s.message));
      if (s.kind === 'failed' && S.selected) pane.append(button('Try again', 'button tonal', () => ctx.action({ type: 'retry-summary', id: S.selected })));
      if (S.model.hasSpeech) pane.append(button('Read transcript', 'button', () => ctx.changeTab('Transcript')));
    }
  }

  const api = { summaryState, readingMinutes, jumpCounts, ownerOf, stepItems, processing, render };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).summary = api;
})(typeof window !== 'undefined' ? window : null);
