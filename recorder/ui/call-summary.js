'use strict';

/* A call's page, the Summary tab and inline notes/coach status (app.html loads it before app.js). The summary is text
 * from main, never markup; a time in it is a chip that moves the player (ctx.chip). */
(function (root) {
  const F = root && root.CallFormat ? root.CallFormat : require('./call-format');
  const { list, text } = F;

  const FIXED_CHIPS = Object.freeze(['Shorter', 'Add risks', 'Owners and dates', 'Action items first']);
  const MAX_INSTRUCTION = 2000; // as main allows (lib/summary-versions.js): over it is refused and said, never cut
  const TOO_LONG = 'Keep it under 2,000 characters.';
  const SECTION_LABELS = { decisions: 'Decisions', actionItems: 'Action items', keyPoints: 'Key points' };
  const SECTION_KEYS = ['keyPoints', 'decisions', 'actionItems', 'extra'];
  const DEFAULT_ORDER = ['decisions', 'actionItems', 'keyPoints', 'extra'];
  const rowsOf = (rows) => list(rows).filter((row) => row && text(row.text));

  function extraSection(summary) {
    if (!summary || !summary.extra || typeof summary.extra !== 'object') return null;
    const title = text(summary.extra.title).trim();
    const rows = rowsOf(summary.extra.items);
    return title && rows.length ? { key: 'extra', label: title, rows, action: false } : null;
  }

  function orderedSections(data) {
    if (!data || typeof data !== 'object') return [];
    const seen = new Set();
    const keys = [];
    if (Array.isArray(data.order) && data.order.length) {
      for (const raw of data.order) {
        if (typeof raw === 'string' && SECTION_KEYS.includes(raw) && !seen.has(raw)) {
          seen.add(raw);
          keys.push(raw);
        }
      }
      for (const key of DEFAULT_ORDER) {
        if (!seen.has(key)) keys.push(key);
      }
    } else {
      keys.push(...DEFAULT_ORDER);
    }
    const out = [];
    for (const key of keys) {
      if (key === 'extra') {
        const extra = extraSection(data);
        if (extra) out.push(extra);
      } else {
        const rows = rowsOf(data[key]);
        if (rows.length) out.push({ key, label: SECTION_LABELS[key], rows, action: key === 'actionItems' });
      }
    }
    return out;
  }

  function summaryState(model) {
    const s = model.summaryData;
    const supported = s && s.summary && typeof s.summary === 'object' && (
      ['overview', 'decisions', 'actionItems', 'keyPoints'].some(key => rowsOf(s.summary[key]).length > 0) ||
      Boolean(extraSection(s.summary))
    );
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

  const wordCount = (value) => (text(value).match(/\S+/g) || []).length;
  /** "N min read" for a summary (summaryState): its words at 200 a minute, at least one. */
  function readingMinutes(state) {
    const extraRows = state.kind === 'ready' ? (extraSection(state.data)?.rows || []) : [];
    const words = state.kind === 'ready'
      ? ['overview', 'decisions', 'actionItems', 'keyPoints'].reduce((n, key) => n + rowsOf(state.data[key]).reduce((m, row) => m + wordCount(row.text), 0), 0)
        + extraRows.reduce((m, row) => m + wordCount(row.text), 0)
      : state.kind === 'markdown' ? wordCount(state.markdown) : 0;
    return Math.max(1, Math.ceil(words / 200));
  }

  /**
   * The faint line under the Summary heading row: "First summary" on version 1 when there are later versions, or
   * "Rewritten · “<instruction>”" on a rewrite with a suffix only for an explicit language choice.
   */
  function usedLineOf(entry, count, model) {
    const instruction = text(entry && entry.instruction).trim();
    if (instruction) {
      const picked = entry.language && entry.language !== 'auto' && list(model?.summaryLanguage?.choices).find((l) => l.code === entry.language);
      const suffix = picked ? ` · ${picked.label}` : '';
      return { kind: 'rewritten', instruction, text: `Rewritten · \u201c${instruction}\u201d${suffix}`, ...(suffix ? { suffix } : {}) };
    }
    if (count > 1) return { kind: 'first', instruction: '', text: 'First summary' };
    return null;
  }

  function buildUsedLine(el, usedLine) {
    const used = el('div', 'used');
    used.id = 'summary-used';
    used.hidden = !usedLine;
    if (!usedLine) return used;
    used.classList.add('show');
    if (usedLine.kind === 'rewritten') {
      used.append(el('span', '', 'Rewritten · '), el('span', 'used-q', `\u201c${usedLine.instruction}\u201d`));
      if (usedLine.suffix) used.append(el('span', '', usedLine.suffix));
    } else {
      used.textContent = usedLine.text;
    }
    return used;
  }

  function rewriteControlState(model, appState) {
    const m = model || {};
    const s = summaryState(m);
    const rw = m.summaryRewrite && typeof m.summaryRewrite === 'object' ? m.summaryRewrite : null;
    const why = rw && typeof rw.why === 'string' ? rw.why : (m.sample ? 'sample' : null);
    const running = Boolean(rw && rw.running);
    const showButton = s.kind === 'ready' && Boolean(rw) && why !== 'edited' && why !== 'sample' && !m.sample;
    const faded = showButton && why === 'signin';
    const sv = m.summaryVersions && typeof m.summaryVersions === 'object' ? m.summaryVersions : null;
    const vList = sv ? list(sv.list) : [];
    const count = sv ? Math.max(Number(sv.count) || 0, vList.length) : 0;
    const current = count > 0 ? Math.min(Math.max(0, Number(sv.current) || 0), count - 1) : 0;
    const showVersions = s.kind === 'ready' && count > 1 && !running;
    const curEntry = count > 0 && vList[current] && typeof vList[current] === 'object' ? vList[current] : null;
    const usedLine = s.kind !== 'ready' || running ? null : usedLineOf(curEntry, count, m);
    const recentChips = list(m.summaryRecent).map((v) => text(v).trim()).filter(Boolean).slice(0, 3);
    const engineId = text(m.summaryEngine && m.summaryEngine.id).trim();
    const engineNote = text(m.summaryEngine && m.summaryEngine.note).trim();
    const signedOut = Boolean(appState && appState.account && (appState.account.signedIn === false || (appState.account.email !== undefined && !text(appState.account.email).trim())));
    const lowCredit = Boolean(!signedOut && appState && appState.credit && appState.credit.low === true && engineId === 'videodb');
    const isMac = Boolean(appState && appState.platform === 'darwin');
    return {
      showButton,
      faded,
      title: faded ? 'Sign in to rewrite' : '',
      canOpen: showButton && !faded && !running && rw.can !== false,
      running,
      count,
      current,
      showVersions,
      usedLine,
      recentChips,
      engineId,
      engineNote,
      lowCredit,
      shortcut: isMac ? '⌘↩' : 'Ctrl+Enter',
      keyShortcut: isMac ? 'Meta+Enter' : 'Control+Enter',
    };
  }

  function appendChipText(currentValue, chipLabel) {
    const cur = text(currentValue).trim();
    const chip = text(chipLabel).trim();
    if (!chip) return cur;
    if (!cur) return chip;
    const next = /^[A-Z][A-Z0-9]/.test(chip) ? chip : chip.replace(/^./, (m) => m.toLowerCase());
    return `${cur}, ${next}`;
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
  /** One row of a section: a dot or the action item's tick box, the words, the owner and the time that plays it. */
  function item(ctx, row, action) {
    const { el } = ctx, line = el('li', 'item'), words = el('span', 'item-text');
    const said = action ? ownerOf(row.text) : { text: row.text, owner: null };
    let mark = null;
    if (action) mark = tickBox(ctx, row, said);
    else { mark = el('i', 'dot'); mark.setAttribute('aria-hidden', 'true'); }
    words.append(el('span', 'item-words', said.text));
    if (said.owner) words.append(el('span', 'owner', said.owner));
    const c = ctx.chip(row.at, text(row.quote)); if (c) words.append(c);
    line.append(mark, words);
    return line;
  }
  function structured(ctx, pane, data, { running = false } = {}) {
    const { el } = ctx;
    let i = 0;
    const add = (node) => {
      node.style.setProperty('--i', String(i++));
      pane.append(node);
    };
    for (const row of rowsOf(data.overview)) {
      const p = el('p', 'outcome', row.text), c = ctx.chip(row.at, text(row.quote)); if (c) p.append(c);
      add(p);
    }
    for (const sec of orderedSections(data)) {
      const heading = el('h3', '', sec.label); heading.id = `summary-${sec.key}`; heading.tabIndex = -1;
      const ul = el('ul', 'items');
      for (const row of sec.rows) {
        const li = item(ctx, row, sec.action);
        li.style.setProperty('--i', String(i++));
        if (running) {
          const box = li.querySelector('.tick');
          if (box) box.disabled = true;
        }
        ul.append(li);
      }
      add(heading);
      pane.append(ul);
    }
  }
  async function switchVersion(ctx, index, dir) {
    const { S } = ctx;
    if (!S.selected || !Number.isInteger(index) || index < 0) return;
    S.pendingSlideDir = dir;
    S.pendingVersionFocus = dir < 0 ? 'prev' : 'next';
    try {
      const reply = await ctx.invoke({ type: 'summary-version', id: S.selected, index });
      if (reply && reply.ok === false) {
        S.pendingSlideDir = 0;
        S.pendingVersionFocus = '';
        ctx.notice(reply.message || 'That action couldn’t be completed. Please try again.');
        return;
      }
      if (ctx.refreshCall) await ctx.refreshCall();
    } catch {
      S.pendingSlideDir = 0;
      S.pendingVersionFocus = '';
      ctx.notice('That action couldn’t be completed. Please try again.');
    }
  }
  async function submitRewrite(ctx, textarea, submitBtn) {
    const { S } = ctx;
    if (S.rewriteSubmitting || !S.selected) return;
    const id = S.selected;
    const instruction = text(textarea.value).trim();
    if (instruction.length > MAX_INSTRUCTION) { ctx.notice(TOO_LONG); textarea.focus({ preventScroll: true }); return; }
    const lower = instruction.toLocaleLowerCase();
    const chips = list(S.rewriteChips).filter((name) => {
      const label = text(name).trim().toLocaleLowerCase();
      return label && lower.includes(label);
    });
    S.rewriteSubmitting = true;
    if (submitBtn) submitBtn.disabled = true;
    try {
      const reply = await ctx.invoke({ type: 'rewrite-summary', id, instruction, chips, language: S.rewriteLanguage });
      if (S.selected !== id) return;
      if (reply && reply.ok === false) {
        if (submitBtn) submitBtn.disabled = false;
        textarea.focus({ preventScroll: true });
        ctx.notice(reply.message || 'Couldn’t rewrite the summary. The current one is kept.');
        return;
      }
      S.rewriteLanguage = undefined;
      S.rewriteDraft = '';
      S.rewriteChips = [];
      if (ctx.closeRewriteComposer) ctx.closeRewriteComposer(false);
      if (ctx.refreshCall) await ctx.refreshCall();
    } catch {
      if (S.selected === id) {
        if (submitBtn) submitBtn.disabled = false;
        textarea.focus({ preventScroll: true });
        ctx.notice('Couldn’t rewrite the summary. The current one is kept.');
      }
    } finally {
      if (S.selected === id) S.rewriteSubmitting = false;
    }
  }
  function languagePicker(ctx) {
    const { el, button, S } = ctx;
    const slot = el('div', 'rewrite-lang-slot');
    slot.id = 'rewrite-lang-slot';
    const language = S.model.summaryLanguage;
    const choices = list(language?.choices);
    if (!choices.length) return slot;

    const label = el('span', 'rewrite-language-label');
    const menu = el('div', 'rewrite-languages');
    menu.id = 'rewrite-languages';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', 'Summary language');
    menu.hidden = true;
    const trigger = button('', 'rewrite-language', () => toggle(menu.hidden));
    trigger.id = 'rewrite-language';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-controls', menu.id);
    trigger.setAttribute('aria-expanded', 'false');
    trigger.append(ctx.icon('globe'), label, el('span', '', '▾'));
    slot.append(trigger, menu);

    const options = choices.map(({ code, label: name }) => {
      const option = button(name, '', () => {
        S.rewriteLanguage = code;
        update();
        toggle(false);
        trigger.focus();
      });
      option.setAttribute('role', 'option');
      option.tabIndex = -1;
      menu.append(option);
      return option;
    });
    function update() {
      const current = S.rewriteLanguage || language.selected || 'auto';
      choices.forEach(({ code, label: name }, i) => {
        options[i].setAttribute('aria-selected', String(code === current));
        if (code === current) {
          label.textContent = name;
          trigger.setAttribute('aria-label', `Summary language: ${name}`);
        }
      });
    }
    function toggle(open) {
      menu.hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
      if (open) (options.find((o) => o.getAttribute('aria-selected') === 'true') || options[0]).focus();
    }
    slot.addEventListener('focusout', (e) => {
      if (!slot.contains(e.relatedTarget)) toggle(false);
    });
    slot.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !menu.hidden) {
        e.preventDefault();
        e.stopPropagation();
        toggle(false);
        trigger.focus();
      } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
        e.preventDefault();
        if (menu.hidden) return toggle(true);
        const i = options.indexOf(e.target);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1 : i + (e.key === 'ArrowDown' ? 1 : -1);
        options[(next + options.length) % options.length].focus();
      }
    });
    update();
    return slot;
  }

  function buildComposer(ctx, ctl) {
    const { el, button, S } = ctx;
    if (S.rewriteOpen && !ctl.canOpen) { S.rewriteOpen = false; S.rewriteSettled = false; }
    const open = Boolean(S.rewriteOpen && ctl.canOpen);
    const comp = el('div', 'composer');
    comp.id = 'rewrite-composer';
    comp.setAttribute('role', 'dialog');
    comp.setAttribute('aria-label', 'Rewrite the summary');
    comp.setAttribute('aria-hidden', String(!open));
    comp.inert = !open;
    if (open) comp.classList.add('open');
    if (open && S.rewriteSettled) comp.classList.add('settled');
    if (ctl.lowCredit) comp.classList.add('low');

    const textarea = el('textarea');
    textarea.id = 'rewrite-input';
    textarea.maxLength = 2000;
    textarea.placeholder = 'What should change? For example: shorter, risks first';
    textarea.value = typeof S.rewriteDraft === 'string' ? S.rewriteDraft : '';
    textarea.addEventListener('input', () => {
      S.rewriteDraft = textarea.value;
      if (!textarea.value.trim()) S.rewriteChips = [];
    });

    const chips = el('div', 'chips');
    chips.id = 'rewrite-chips';
    const addChip = (label, recent) => {
      const chip = button(label, recent ? 'chip recent' : 'chip', () => {
        const next = appendChipText(textarea.value, label);
        // A chip never pushes the words past the limit unseen: the text stays as it was, and the reason is said.
        if (next.length > MAX_INSTRUCTION) { ctx.notice(TOO_LONG); textarea.focus({ preventScroll: true }); return; }
        textarea.value = next;
        S.rewriteDraft = textarea.value;
        if (!Array.isArray(S.rewriteChips)) S.rewriteChips = [];
        if (!S.rewriteChips.includes(label)) S.rewriteChips.push(label);
        textarea.focus({ preventScroll: true });
      });
      chips.append(chip);
    };
    for (const label of FIXED_CHIPS) addChip(label, false);
    for (const label of ctl.recentChips) addChip(label, true);

    const crow = el('div', 'crow');
    const lang = el('div', 'crow-lang');
    lang.append(languagePicker(ctx));
    if (ctl.engineNote) {
      const info = ctx.infoMark(ctl.engineNote);
      info.id = 'rewrite-cost-info';
      lang.append(info);
    }
    const acts = el('div', 'crow-acts');
    const kbd = el('span', 'rewrite-kbd', ctl.shortcut);
    kbd.id = 'rewrite-kbd';
    const cancel = button('Cancel', 'rewrite-cancel', () => {
      if (ctx.closeRewriteComposer) ctx.closeRewriteComposer(true);
    });
    const submit = button('Rewrite', 'button primary', () => submitRewrite(ctx, textarea, submit));
    submit.id = 'rewrite-submit';
    submit.setAttribute('aria-keyshortcuts', ctl.keyShortcut);
    submit.title = ctl.shortcut;
    submit.disabled = Boolean(S.rewriteSubmitting);
    acts.append(kbd, cancel, submit);
    crow.append(lang, acts);

    comp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        submitRewrite(ctx, textarea, submit);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (ctx.closeRewriteComposer) ctx.closeRewriteComposer(true);
      }
    });

    const lowrow = el('div', 'lowrow');
    lowrow.id = 'rewrite-low-credit';
    lowrow.hidden = !ctl.lowCredit;
    const addCredit = button('Add credit', 'button tonal', () => ctx.action({ type: 'credits' }));
    addCredit.id = 'rewrite-add-credit';
    lowrow.append(el('span', '', 'Credit is low'), el('span', 'shead-grow'), addCredit);

    comp.append(textarea, chips, crow, lowrow);
    return comp;
  }
  function buildSummaryHeader(ctx, minutes, ctl) {
    const { el, button, S } = ctx;
    const head = el('div', 'shead');
    head.append(el('span', 'read', `Summary · ${minutes} min read`));

    const vers = el('span', 'vers');
    vers.id = 'summary-versions';
    vers.hidden = !ctl.showVersions;
    if (ctl.showVersions) vers.classList.add('show');
    const prev = button('‹', '', () => switchVersion(ctx, ctl.current - 1, -1));
    prev.id = 'summary-prev';
    prev.setAttribute('aria-label', 'Previous version');
    prev.disabled = ctl.current <= 0;
    const lab = el('span', 'vers-lab', `${ctl.current + 1} of ${ctl.count}`);
    lab.id = 'summary-version-label';
    const next = button('›', '', () => switchVersion(ctx, ctl.current + 1, 1));
    next.id = 'summary-next';
    next.setAttribute('aria-label', 'Next version');
    next.disabled = ctl.current >= ctl.count - 1;
    vers.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' && ctl.current > 0) {
        e.preventDefault();
        e.stopPropagation();
        switchVersion(ctx, ctl.current - 1, -1);
      } else if (e.key === 'ArrowRight' && ctl.current < ctl.count - 1) {
        e.preventDefault();
        e.stopPropagation();
        switchVersion(ctx, ctl.current + 1, 1);
      }
    });
    vers.append(prev, lab, next);
    head.append(vers);

    const status = el('span', 'rewrite-status');
    status.id = 'rewrite-status';
    status.setAttribute('role', 'status');
    status.hidden = !ctl.running;
    const spin = el('span', 'status-spin');
    spin.setAttribute('aria-hidden', 'true');
    status.append(spin, el('span', '', 'Rewriting…'));
    head.append(status);

    head.append(el('span', 'shead-grow'));

    if (ctl.showButton) {
      const btn = button('', ctl.faded ? 'rewrite-btn faded' : 'rewrite-btn', () => {
        if (!ctl.canOpen) return;
        if (ctx.toggleRewriteComposer) ctx.toggleRewriteComposer();
      });
      btn.id = 'rewrite-btn';
      btn.disabled = ctl.running;
      btn.setAttribute('aria-haspopup', 'dialog');
      btn.setAttribute('aria-expanded', String(Boolean(S.rewriteOpen && ctl.canOpen)));
      if (ctl.faded) {
        btn.setAttribute('aria-disabled', 'true');
        btn.title = ctl.title;
      }
      btn.append(ctx.icon('rewrite'), el('span', '', 'Rewrite'));
      head.append(btn, buildComposer(ctx, ctl));
    }
    return head;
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
    if (s.kind === 'ready') {
      const ctl = rewriteControlState(S.model, S.state);
      pane.append(buildSummaryHeader(ctx, readingMinutes(s), ctl));
      pane.append(buildUsedLine(el, ctl.usedLine));
      const body = el('div', 'summary-body');
      body.id = 'summary-body';
      if (ctl.running) body.classList.add('busy');
      if (!ctx.RM?.matches && S.summaryAnim) body.classList.add(S.summaryAnim);
      S.summaryAnim = '';
      structured(ctx, body, s.data, { running: ctl.running });
      pane.append(body);
    } else if (s.kind === 'markdown') {
      pane.append(el('div', 'read', `Summary · ${readingMinutes(s)} min read`));
      markdown(ctx, pane, s.markdown);
    } else if (s.kind === 'pending') ctx.skeleton(pane, [90, 70, 80]); // a shimmer where the summary will be
    else {
      pane.append(el('p', s.kind === 'failed' ? 'failure' : 'quiet', s.message));
      if (s.kind === 'failed' && S.selected) pane.append(button('Try again', 'button tonal', () => ctx.action({ type: 'retry-summary', id: S.selected })));
      if (S.model.hasSpeech) pane.append(button('Read transcript', 'button', () => ctx.changeTab('Transcript')));
    }
  }

  const api = { FIXED_CHIPS, extraSection, orderedSections, summaryState, readingMinutes, ownerOf, notesStatus, usedLineOf, rewriteControlState, appendChipText, render };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) (root.CallPage = root.CallPage || {}).summary = api;
})(typeof window !== 'undefined' ? window : null);
