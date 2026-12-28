'use strict';

/* A call's page, the Summary tab and inline notes/coach status (app.html loads it before app.js). The summary is text
 * from main, never markup; a time in it is a chip that moves the player (ctx.chip). */
(function (root) {
  const F = root && root.CallFormat ? root.CallFormat : require('./call-format');
  const { list, text } = F;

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
   * The single inline status strip for notes and coach progress: shown only while the summary or coach insights are
   * being written. Media progress and media failure live in the player slot only.
   */
  function notesStatus(model) {
    const m = model || {}, summary = summaryState(m), pending = m.pending || {};
    const summaryPending = summary.kind === 'pending', coachPending = Boolean(pending.coach);
    if (!summaryPending && !coachPending) return null;
    const label = summaryPending && coachPending
      ? 'Writing summary & coach insights'
      : summaryPending
        ? 'Writing summary'
        : 'Writing coach insights';
    return { kind: 'processing', label };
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
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 256 256'); svg.setAttribute('fill', 'currentColor'); svg.setAttribute('aria-hidden', 'true');
    const tick = doc.createElementNS(svg.namespaceURI, 'path'); tick.setAttribute('d', 'M232.49,80.49l-128,128a12,12,0,0,1-17,0l-56-56a12,12,0,1,1,17-17L96,183,215.51,63.51a12,12,0,0,1,17,17Z'); svg.append(tick); box.append(svg);
    return box;
  }
  /** Where a row comes from. unnamed_at: words nobody can say who spoke, kept apart from at (lib/summary-ai.js). */
  const timeOf = (row) => row.at ?? row.unnamed_at;
  /** One row of a section: a dot or the action item's tick box, the words, the owner and the time that plays it. */
  function item(ctx, row, action) {
    const { el } = ctx, line = el('li', 'item'), words = el('span', 'item-text');
    const said = action ? ownerOf(row.text) : { text: row.text, owner: null };
    let mark = null;
    if (action) mark = tickBox(ctx, row, said);
    else { mark = el('i', 'dot'); mark.setAttribute('aria-hidden', 'true'); }
    words.append(el('span', 'item-words', said.text));
    if (said.owner) words.append(el('span', 'owner', said.owner));
    const c = ctx.chip(timeOf(row), text(row.quote)); if (c) words.append(c);
    line.append(mark, words);
    return line;
  }
  function structured(ctx, pane, data) {
    const { el } = ctx;
    for (const row of rowsOf(data.overview)) {
      const p = el('p', 'outcome', row.text), c = ctx.chip(timeOf(row), text(row.quote)); if (c) p.append(c);
      pane.append(p);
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
  // What a paid account gets, from the comparison of both models. app.css has the widths these words need.
  const UPGRADE_LABEL = { long: 'Get speaker names and fuller summaries of long calls', short: 'Get speaker names' };
  const UPGRADE_LABEL_NO_NAMES = { long: 'Get fuller summaries of long calls', short: 'Fuller long-call summaries' }; // Speaker names is off in Settings
  const upgradeInfo = (minTopup, names = true) => `A free account becomes paid with its first top-up${Number(minTopup) > 0 ? `, from $${Number(minTopup)}` : ''}. ${names ? 'New calls then name speakers when their names come up, and long calls get fuller summaries.' : 'Long calls then get fuller summaries.'}`;
  /** The strip shows on a summary the Free plan's smaller model wrote, while main says the account is free (state.upgrade). */
  const upgradeShows = (model, state) => Boolean(state && state.upgrade === true && model && model.summaryData && model.summaryData.plan === 'free' && summaryState(model).kind === 'ready');
  /** On the page only: never in summaryData, so no copy, file, shared page or assistant has it. */
  function upgradeStrip(ctx) {
    const { el, button, S } = ctx, box = el('div', 'upgrade'), row = el('div', 'allow-row upgrade-row'), label = el('span', 'allow-text'), acts = el('span', 'upgrade-acts');
    const names = S.state.speakerNames !== false, words = names ? UPGRADE_LABEL : UPGRADE_LABEL_NO_NAMES;
    if (!names) box.classList.add('no-names');
    box.id = 'upgrade'; row.setAttribute('role', 'note'); row.setAttribute('aria-label', 'Summary model');
    label.append(el('span', 'long', words.long), el('span', 'short', words.short), ctx.infoMark(upgradeInfo(S.model.summaryData.min_topup, names)));
    const go = button('Upgrade', 'button tonal small', () => ctx.action({ type: 'upgrade' })); go.id = 'upgrade-go'; go.setAttribute('aria-label', 'Upgrade, opens billing in your browser');
    const hide = button('', 'icon-button tipped upgrade-hide', () => {
      S.state.upgrade = false; takeAway(ctx, box); // at once; main keeps it for 30 days
      ctx.action({ type: 'upgrade-hide' });
    });
    hide.id = 'upgrade-hide'; hide.dataset.tip = 'Hide for 30 days'; hide.setAttribute('aria-label', 'Hide for 30 days'); hide.append(ctx.icon('x'));
    acts.append(go, hide); row.append(label, acts); box.append(row);
    return box;
  }
  /** Focus inside the strip goes to the Summary tab, never to the top of the window. */
  function takeAway({ doc }, box) {
    const held = box.contains(doc.activeElement), tab = doc.getElementById('tab-Summary');
    box.remove();
    if (held && tab) tab.focus({ preventScroll: true });
  }
  /** Tells main what is on the page, for its events and the plan, once for each. Nothing while the window is hidden. */
  function sayShown(ctx, prompt) {
    const { doc, S } = ctx, data = S.model.summaryData, key = `${S.selected}:${prompt}`;
    if (!data || data.model !== 'basic' || !S.selected || (S.summaryShown ??= new Set()).has(key)) return;
    if (doc.hidden) {
      if (!S.shownWaits) { S.shownWaits = true; doc.addEventListener('visibilitychange', () => { S.shownWaits = false; updateUpgrade(ctx); }, { once: true }); }
      return;
    }
    S.summaryShown.add(key);
    ctx.invoke({ type: 'summary-shown', id: S.selected, prompt }).catch(() => {});
  }
  /** After a state from main: the strip arrives below the read line, or goes, without drawing the summary again. */
  function updateUpgrade(ctx) {
    const { doc, S } = ctx, pane = doc.getElementById('tab-content'), read = pane && pane.querySelector('.read');
    if (S.view !== 'call' || S.tab !== 'Summary' || !read || !S.model) return;
    const strip = doc.getElementById('upgrade'), shows = upgradeShows(S.model, S.state);
    if (strip && !shows) takeAway(ctx, strip);
    if (strip && shows && strip.classList.contains('no-names') !== (S.state.speakerNames === false)) { // the setting changed under it: its words too
      const at = strip.contains(doc.activeElement) ? doc.activeElement : null, box = upgradeStrip(ctx);
      strip.after(box); strip.remove();
      if (at) (at.id ? doc.getElementById(at.id) : box.querySelector('.info')).focus({ preventScroll: true });
    }
    if (!strip && shows) { const box = upgradeStrip(ctx); box.classList.add('arrives'); read.after(box); }
    if (summaryState(S.model).kind === 'ready') sayShown(ctx, shows);
  }

  function render(ctx, pane) {
    const { el, button, S } = ctx, s = summaryState(S.model);
    if (s.kind === 'ready' || s.kind === 'markdown') pane.append(el('div', 'read', `Summary · ${readingMinutes(s)} min read`));
    const upgrade = upgradeShows(S.model, S.state);
    if (upgrade) pane.append(upgradeStrip(ctx));
    if (s.kind === 'ready') sayShown(ctx, upgrade);
    if (s.kind === 'ready') structured(ctx, pane, s.data);
    else if (s.kind === 'markdown') markdown(ctx, pane, s.markdown);
    else if (s.kind === 'pending') ctx.skeleton(pane, [90, 70, 80]); // a shimmer where the summary will be
    else {
      pane.append(el('p', s.kind === 'failed' ? 'failure' : 'quiet', s.message));
      if (s.kind === 'failed' && S.selected) pane.append(button('Try again', 'button tonal', () => ctx.action({ type: 'retry-summary', id: S.selected })));
      if (S.model.hasSpeech) pane.append(button('Read transcript', 'button', () => ctx.changeTab('Transcript')));
    }
  }

  const api = { summaryState, readingMinutes, ownerOf, notesStatus, render, updateUpgrade, upgradeShows, upgradeInfo, UPGRADE_LABEL, UPGRADE_LABEL_NO_NAMES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).summary = api;
})(typeof window !== 'undefined' ? window : null);
