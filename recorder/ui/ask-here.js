'use strict';

/**
 * Answers in Call.md: a call's question answered here by the person's own agent on this computer, Codex or Claude
 * Code (main.js askHere; lib/acp.js, lib/claude-direct.js), in the call page's answer area (ui/call-rail.js). Ask stays
 * Claude or ChatGPT; with Answers on, "Or answer here with …" opens the field. Loaded after app.js; works through these
 * ids when they are there:
 *   #ask-here-toggle (opens #ask-here-form; again, or Esc, closes it), #ask-here (the input), #ask-here-stop,
 *   #ask-here-copy, #ask-here-open, #ask-here-fix (How to sign in / update / install: Settings › Assistants)
 *   #ask-here-answer (state classes: thinking, streaming, done, stopped, failed)
 *   #ask-here-q, #ask-here-body, #ask-here-meta (nothing from the agent is ever HTML: the answer's markdown becomes
 *   text nodes and <strong>/<code> made here, line breaks kept by the body's pre-wrap)
 *   #ask-here-consent (once per agent: the Codex disclosure on this page),
 *   #ask-here-consent-ok, #ask-here-consent-cancel
 *   suggestions: any [data-ask-here-question] inside #ask-box (none since Ask keeps its suggestions)
 * While an answer runs, #ask-here and the suggestions are disabled. Copy says "Copied" in #ask-here-meta for 1.5 s.
 * Off, or not ready, it does nothing: Ask opens Claude or ChatGPT as before.
 */
(() => {
  const root = window;
  const doc = document;
  const $ = (id) => doc.getElementById(id);
  const STATES = ['thinking', 'streaming', 'done', 'stopped', 'failed'];
  let token = null;
  let answerForm = null;
  let recording = false;
  const answering = () => answerForm && answerForm === $('ask-here-form');
  let answer = ''; // the answer's text as it came, redrawn into #ask-here-body

  // A safe subset of markdown, built with DOM methods only: **bold** and headings bold, `code` as code, list items
  // as bullets, everything else as text. Line breaks stay text (the body keeps them, white-space: pre-wrap).
  const INLINE = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;
  function addInline(parent, text) {
    let at = 0;
    for (const m of text.matchAll(INLINE)) {
      if (m.index > at) parent.append(text.slice(at, m.index));
      const node = doc.createElement(m[1] !== undefined ? 'strong' : 'code');
      node.textContent = m[1] !== undefined ? m[1] : m[2];
      parent.append(node);
      at = m.index + m[0].length;
    }
    if (at < text.length) parent.append(text.slice(at));
  }
  function drawAnswer() {
    const body = $('ask-here-body');
    if (!body) return;
    const parts = [];
    answer.split('\n').forEach((line, i) => {
      if (i) parts.push('\n');
      const heading = line.match(/^\s{0,3}#{1,6}\s+(.*)$/);
      const item = !heading && line.match(/^(\s*)[-*+]\s+(.*)$/);
      if (heading) {
        const strong = doc.createElement('strong');
        addInline(strong, heading[1].replace(/\*\*/g, ''));
        parts.push(strong);
      } else {
        const span = doc.createDocumentFragment();
        addInline(span, item ? `${item[1]}• ${item[2]}` : line);
        parts.push(span);
      }
    });
    body.replaceChildren(...parts);
  }
  let copied = null; // { timer, meta: the line Copied stands in for }
  const COPIED_MS = 1500;

  const setState = (state) => {
    const box = $('ask-here-answer');
    if (!box) return;
    box.hidden = false;
    for (const s of STATES) box.classList.toggle(s, s === state);
  };
  const setAnswering = (on) => {
    answerForm = on ? $('ask-here-form') : null;
    const stop = $('ask-here-stop');
    if (stop) stop.hidden = !on;
    const input = $('ask-here');
    if (input) input.disabled = on || recording;
    for (const b of doc.querySelectorAll('#ask-box [data-ask-here-question]')) b.disabled = on;
  };
  // The meta line, unless "Copied" is showing: then the line it goes back to.
  const setMeta = (text) => {
    const meta = $('ask-here-meta');
    if (copied) {
      clearTimeout(copied.timer);
      copied = null;
    }
    if (meta) meta.textContent = text;
  };
  const showCopied = () => {
    const meta = $('ask-here-meta');
    if (!meta) return;
    const back = copied ? copied.meta : meta.textContent;
    if (copied) clearTimeout(copied.timer);
    meta.textContent = 'Copied';
    copied = {
      meta: back,
      timer: setTimeout(() => {
        copied = null;
        const now = $('ask-here-meta');
        if (now && now.textContent === 'Copied') now.textContent = back;
      }, COPIED_MS),
    };
  };
  const currentCall = () => {
    const page = doc.getElementById('call-body');
    return page ? (root.callmdSelectedCall && root.callmdSelectedCall()) || null : null;
  };

  // The form belongs to one visit to one call. A delayed reply must never ask about another call.
  let waiting = null;
  function current(request) {
    return waiting === request && request.id === currentCall() && request.form === $('ask-here-form') &&
      !request.form.hidden && !$('ask-here').disabled;
  }
  function hideConsent() {
    const box = $('ask-here-consent');
    if (box) box.hidden = true;
    waiting = null;
  }

  async function askQuestion(question) {
    const q = String(question || '').trim();
    const id = currentCall();
    const form = $('ask-here-form');
    if (!q || !id || !form || form.hidden || $('ask-here').disabled) return;
    hideConsent();
    const request = { id, form, question: q };
    waiting = request;
    const r = await root.callmd.invoke('app', { type: 'ask-here', id, question: q });
    if (!current(request)) return;
    const box = $('ask-here-consent');
    if (!box || !r || !r.needsConsent || !r.agent) return hideConsent();
    request.agent = r.agent;
    const name = r.agent === 'codex' ? 'Codex' : 'Claude Code';
    const text = $('ask-here-consent-text');
    const where = r.agent === 'codex' ? 'OpenAI under your Codex account' : 'Anthropic under your Claude account';
    if (text) text.textContent = String(r.text || `${name} works in this call’s folder on your computer and is asked to read only its transcript and notes. What it reads goes to ${where}. It can’t change anything.`);
    const ok = $('ask-here-consent-ok');
    if (ok) ok.textContent = `Answer with ${name}`;
    box.hidden = false;
  }

  // "Or answer here with …" (#ask-here-toggle): opens the field under Ask's suggestions; again, or Esc, closes it.
  function setOpen(open) {
    const form = $('ask-here-form');
    const toggle = $('ask-here-toggle');
    if (!form) return;
    if (!open) hideConsent();
    form.hidden = !open;
    if (toggle) toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      const input = $('ask-here');
      if (input && !input.disabled) input.focus();
    }
  }

  // Delegated: the markup is drawn and redrawn by app.js.
  doc.addEventListener('input', (e) => {
    if (e.target === $('ask-here')) hideConsent();
  });
  doc.addEventListener('submit', (e) => {
    const input = $('ask-here');
    if (!input || !e.target.contains(input)) return;
    e.preventDefault();
    if (!answering()) askQuestion(input.value);
  }, true);
  doc.addEventListener('keydown', (e) => {
    const input = $('ask-here');
    if (e.key === 'Escape' && input && (e.target === input || e.target.closest('#ask-here-consent')) && !answering()) {
      e.preventDefault();
      e.stopPropagation(); // app.js also uses Escape to leave the call
      return void setOpen(false);
    }
    if (e.target !== input || e.key !== 'Enter' || e.shiftKey || input.closest('form')) return;
    e.preventDefault();
    if (!answering()) askQuestion(input.value);
  }, true);
  doc.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const suggestion = t.closest('#ask-box [data-ask-here-question]');
    if (suggestion && !answering()) {
      e.preventDefault();
      e.stopPropagation();
      return void askQuestion(suggestion.dataset.askHereQuestion);
    }
    if (t.closest('#ask-here-toggle')) {
      e.preventDefault();
      const form = $('ask-here-form');
      return void setOpen(Boolean(form && form.hidden));
    }
    if (t.closest('#ask-here-consent-ok')) {
      e.preventDefault();
      const w = waiting;
      if (!w || !w.agent || w.agreeing || !current(w)) return;
      w.agreeing = true;
      $('ask-here-consent').hidden = true;
      return void root.callmd.invoke('app', { type: 'answer-here-consent', agent: w.agent }).then((r) => {
        if (!current(w)) return;
        if (r && r.ok) askQuestion(w.question);
        else hideConsent();
      });
    }
    if (t.closest('#ask-here-consent-cancel')) {
      e.preventDefault();
      return void hideConsent();
    }
    if (t.closest('#ask-here-fix')) {
      // How to sign in, update or install: Settings › Assistants, at the agent's card.
      e.preventDefault();
      return void root.callmd.invoke('app', { type: 'settings', tab: 'assistants' });
    }
    if (t.closest('#ask-here-stop')) {
      e.preventDefault();
      return void root.callmd.invoke('app', { type: 'ask-here-stop' });
    }
    if (t.closest('#ask-here-copy')) {
      e.preventDefault();
      const body = $('ask-here-body');
      if (body && root.navigator.clipboard) root.navigator.clipboard.writeText(body.textContent || '').then(showCopied, () => {});
    }
  }, true);

  root.callmd.on('app', (m) => {
    if (!m) return;
    if (m.type === 'state' && m.state) {
      recording = Boolean(m.state.recording?.active);
      if (!m.state.answerHere?.on || recording) hideConsent();
      if (!m.state.answerHere?.on && answering()) setAnswering(false);
    }
    if (m.type !== 'ask-here' || m.id !== currentCall() || $('ask-here-toggle')?.hidden !== false) return;
    if (m.phase === 'start') {
      const card = $('ask-here-answer');
      if (card) card.dataset.fallback = '';
      token = m.token;
      hideConsent();
      const q = $('ask-here-q');
      const body = $('ask-here-body');
      if (q) q.textContent = m.question || '';
      answer = '';
      if (body) body.textContent = '';
      setMeta('');
      const fix = $('ask-here-fix');
      if (fix) fix.hidden = true;
      setState('thinking');
      setAnswering(true);
      return;
    }
    if (m.token !== token || !answering()) return; // a replaced question's last words
    if (m.phase === 'text') {
      answer += String(m.text || '');
      drawAnswer();
      setState('streaming');
      return;
    }
    if (m.phase === 'reset') {
      answer = '';
      drawAnswer();
      setState('thinking');
      return;
    }
    if (m.phase === 'end') {
      setMeta(String(m.meta || ''));
      const fix = $('ask-here-fix');
      if (fix) {
        const words = { signin: 'How to sign in', update: 'How to update', install: 'How to install' };
        fix.hidden = !words[m.fix];
        fix.textContent = words[m.fix] || '';
        fix.dataset.fix = m.fix || '';
      }
      setState(STATES.includes(m.state) ? m.state : 'failed');
      // Failed (not stopped): main offers Claude or ChatGPT instead; call-rail.js words the button from the window's state.
      const card = $('ask-here-answer');
      if (card) card.dataset.fallback = m.fallback === 'ask' ? 'ask' : '';
      root.callmdRefreshAsk?.();
      setAnswering(false);
    }
  });
})();
