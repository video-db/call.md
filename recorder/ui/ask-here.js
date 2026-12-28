'use strict';

/**
 * Answers in Call.md: a call's question answered here by the person's own agent on this computer, Codex or Claude
 * Code (main.js askHere; lib/acp.js, lib/claude-direct.js), in the call page's unified Ask box (ui/call-rail.js).
 * Loaded after app.js; works through these ids when they are there:
 *   #ask-target-app / #ask-target-here (target switcher between default AI app and local agent),
 *   #ask-form (the unified form), #ask-input (the input), #ask-here-stop,
 *   #ask-here-copy, #ask-here-open, #ask-here-fix (How to sign in / update / install: Settings › Assistants)
 *   #ask-here-answer (state classes: thinking, streaming, done, stopped, failed)
 *   #ask-here-q, #ask-here-body, #ask-here-meta (nothing from the agent is ever HTML: the answer's markdown becomes
 *   text nodes and <strong>/<code> made here, line breaks kept by the body's pre-wrap)
 *   #ask-here-consent (once per agent: the Codex disclosure on this page),
 *   #ask-here-consent-ok, #ask-here-consent-cancel
 *   suggestions: any [data-ask-here-question] inside #ask-box (active while #ask-box is in local-answer mode)
 * While an answer runs, #ask-input and the suggestions are disabled. Copy says "Copied" in #ask-here-meta for 1.5 s.
 * Off, or in app mode, it leaves external Ask to ui/call-rail.js.
 */
(() => {
  const root = window;
  const doc = document;
  const $ = (id) => doc.getElementById(id);
  const STATES = ['thinking', 'streaming', 'done', 'stopped', 'failed'];
  let token = null;
  let answerForm = null;
  let recording = false;
  const isHereMode = () => $('ask-box')?.dataset.hereOn === 'true' && $('ask-box')?.dataset.mode === 'here';
  const answering = () => answerForm && answerForm === $('ask-form');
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
    answerForm = on ? $('ask-form') : null;
    const stop = $('ask-here-stop');
    if (stop) stop.hidden = !on;
    const input = $('ask-input');
    if (input) input.disabled = on || (isHereMode() && recording);
    for (const b of doc.querySelectorAll('#ask-box [data-ask-here-question]')) b.disabled = on || (isHereMode() && recording);
    const appBtn = $('ask-target-app');
    if (appBtn) appBtn.disabled = on;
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

  const stateAgent = (s) => {
    const raw = s?.answerHere?.agent || s?.features?.chat?.selected; // the effective agent first (main.js answerHereState)
    if (!raw) return null;
    return raw === 'claude-code' || raw === 'claude' ? 'claude' : 'codex';
  };
  const activeAgent = () => $('ask-box')?.dataset.agent || 'codex';

  // The form belongs to one visit to one call. A delayed reply must never ask about another call.
  let waiting = null;
  function current(request) {
    const agent = request.agent || request.expectedAgent;
    return waiting === request && request.id === currentCall() && request.form === $('ask-form') &&
      isHereMode() && !$('ask-input')?.disabled && (!agent || agent === activeAgent());
  }
  function hideConsent() {
    const box = $('ask-here-consent');
    if (box) box.hidden = true;
    waiting = null;
  }
  root.callmdHideAskConsent = hideConsent;

  async function askQuestion(question) {
    const q = String(question || '').trim();
    const id = currentCall();
    const form = $('ask-form');
    if (!q || !id || !form || !isHereMode() || $('ask-input')?.disabled) return;
    hideConsent();
    const request = { id, form, question: q, expectedAgent: activeAgent() };
    waiting = request;
    const r = await root.callmd.invoke('app', { type: 'ask-here', id, question: q, agent: request.expectedAgent });
    // main answered for another agent than the one shown (Settings changed before this page heard): nothing was sent. The refreshed label then follows the usual rule for a changed assistant.
    if (r && r.mismatch) { hideConsent(); if (typeof root.callmdRefreshState === 'function') root.callmdRefreshState(); return; }
    if (!current(request)) return;
    const box = $('ask-here-consent');
    if (!box || !r || !r.needsConsent || !r.agent) return hideConsent();
    request.agent = r.agent;
    if (!current(request)) return hideConsent();
    const name = r.agent === 'codex' ? 'Codex' : 'Claude Code';
    const text = $('ask-here-consent-text');
    const where = r.agent === 'codex' ? 'OpenAI under your Codex account' : 'Anthropic under your Claude account';
    const reads = r.agent === 'codex' ? 'Codex works in this call’s folder on your computer and is asked to read only its transcript and notes.' : 'Claude Code can read only this call’s folder on your computer.';
    if (text) text.textContent = String(r.text || `${reads} What it reads goes to ${where}. It can’t change anything.`);
    const ok = $('ask-here-consent-ok');
    if (ok) ok.textContent = `Answer with ${name}`;
    box.hidden = false;
  }

  // Delegated: the markup is drawn and redrawn by app.js / call-rail.js.
  doc.addEventListener('input', (e) => {
    if (e.target === $('ask-input')) hideConsent();
  });
  doc.addEventListener('submit', (e) => {
    const input = $('ask-input');
    if (!input || !e.target.contains(input) || !isHereMode()) return;
    e.preventDefault();
    if (!answering()) askQuestion(input.value);
  }, true);
  doc.addEventListener('keydown', (e) => {
    const input = $('ask-input');
    if (e.key === 'Escape' && isHereMode() && input && (e.target === input || e.target.closest('#ask-here-consent')) && !answering()) {
      e.preventDefault();
      e.stopPropagation(); // app.js also uses Escape to leave the call
      hideConsent();
      const appBtn = $('ask-target-app'), switcher = $('ask-target');
      if (appBtn && switcher && !switcher.hidden) appBtn.click();
      return;
    }
    if (!isHereMode() || e.target !== input || e.key !== 'Enter' || e.shiftKey || input.closest('form')) return;
    e.preventDefault();
    if (!answering()) askQuestion(input.value);
  }, true);
  doc.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    if (t.closest('#ask-target-app')) {
      hideConsent();
      return;
    }
    const suggestion = t.closest('#ask-box [data-ask-here-question]');
    if (suggestion && isHereMode() && !answering()) {
      e.preventDefault();
      e.stopPropagation();
      return void askQuestion(suggestion.dataset.askHereQuestion);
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
      const nextAgent = stateAgent(m.state) || activeAgent();
      const staleAgent = Boolean(waiting && (waiting.agent || waiting.expectedAgent) && (waiting.agent || waiting.expectedAgent) !== nextAgent);
      if (!m.state.answerHere?.on || recording || staleAgent) hideConsent();
      if (!m.state.answerHere?.on && answering()) setAnswering(false);
    }
    if (m.type !== 'ask-here' || m.id !== currentCall() || $('ask-box')?.dataset.hereOn !== 'true') return;
    if (m.phase === 'start') {
      if (!isHereMode()) {
        const hereBtn = $('ask-target-here');
        if (hereBtn) hereBtn.click();
      }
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
      root.callmdRefreshAsk?.();
    }
  });
})();
