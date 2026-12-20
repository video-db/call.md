'use strict';

// Settings › Assistants: the chat and summary controls, and the Upcoming meetings setup sheet.
// Reads `features` (lib/features.js).
(() => {
  const $ = (id) => document.getElementById(id);
  /* Codex mark from https://github.com/lobehub/lobe-icons (packages/static-svg/icons/codex.svg).
   * MIT License
   *
   * Copyright (c) 2023 LobeHub
   *
   * Permission is hereby granted, free of charge, to any person obtaining a copy
   * of this software and associated documentation files (the "Software"), to deal
   * in the Software without restriction, including without limitation the rights
   * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
   * copies of the Software, and to permit persons to whom the Software is
   * furnished to do so, subject to the following conditions:
   *
   * The above copyright notice and this permission notice shall be included in all
   * copies or substantial portions of the Software.
   *
   * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
   * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
   * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
   * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
   * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
   * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
   * SOFTWARE.
   */
  const logos = {
    codex: '<svg aria-hidden="true" viewBox="0 0 24 24" fill-rule="evenodd"><path clip-rule="evenodd" d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"></path></svg>',
    'claude-code': '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 5l7 7-7 7 2 2 9-9-9-9zm9 13h10v2H12z"/></svg>',
    // VideoDB's mark from https://videodb.io/favicon.svg
    videodb: '<svg aria-hidden="true" viewBox="0 0 1056 1056"><polygon points="12,86 628,86 320,688"/><polygon points="802,86 1046,86 582,942 338,942"/></svg>',
  };
  let data;
  const FEATURES = { chat: 'answer-here', summary: 'summary' };
  const LABELS = { chat: 'Chat with the meeting' };
  const REASONS = { limit: 'hit its usage limit', offline: 'was offline', timeout: 'took too long', failed: "didn't finish" };
  // Why a read failed, in a few words. Check now on the page already says "try again", so a line says so only when it
  // adds when: after a usage limit resets, or in a few minutes.
  function meetingFailure(name, run) {
    const place = name === 'Codex' ? 'ChatGPT' : 'Claude';
    switch (run?.reason) {
      case 'limit': return `${name}’s usage limit has been reached. Try again after it resets${run.resetTime ? ' at ' + run.resetTime : ''}.`;
      case 'rate limit': return `${name} is getting too many requests. Try again in a few minutes.`;
      case 'invalid output':
      case 'not JSON': return `${name} sent a reply Call.md couldn't read.`;
      case 'calendar unavailable': return `${name} couldn't read your calendar. Check its connector in ${place}, under Settings › Connectors.`;
      case 'not found': return `Call.md couldn't find ${name} on this computer.`;
      case 'offline': return `${name} couldn't connect. Check your internet connection.`;
      case 'took too long': return `${name} took too long.`;
      default: return "The calendar check didn't finish.";
    }
  }
  const consent = {}; // feature → { engine, text } while its one-time consent is asked
  // The install help can be opened without turning chat on.
  const asking = {};
  const feat = (f) => document.querySelector(`.feat[data-feature="${f}"]`);
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const button = (label, cls, onClick) => { const b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', onClick); return b; };
  const where = (id) => (id === 'claude-code' ? 'Claude' : 'ChatGPT'); // whose account the engine's calendar lives in
  const time = (at) => { const d = new Date(at); return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); };
  const engineOf = (model, id) => (model.engines || []).find((x) => x.id === id);
  const localEngines = (model) => (model.engines || []).filter((e) => e.id !== 'videodb' && e.state !== 'off-by-terms');

  /** What an engine's chip says on hover: nothing when it's simply ready. */
  function tipFor(f, e) {
    if (e.state === 'checking' || e.state === 'verifying') return `Checking ${e.name}…`;
    if (e.state === 'signed-out') return `Sign in to ${e.name} to use it here`;
    if (e.state === 'needs-update') return `Update ${e.name} to use it here`;
    if (e.state === 'failed' || (e.last && e.last.ok === false)) {
      const why = REASONS[e.last?.reason] || REASONS.failed;
      if (f === 'summary') return `The last summary: ${e.name} ${why}, so VideoDB wrote it`;
      return `The last answer: ${e.name} ${why}`;
    }
    return '';
  }

  /** Install help: the feature needs Codex or Claude Code; each one's command to copy, its page, and Check again. */
  function installCard(f, model) {
    const missing = model.missing || data.features.meetings?.missing || [];
    return {
      kind: 'card',
      title: `${LABELS[f]} needs Codex or Claude Code on this computer`,
      sub: 'Install either one, then check again.',
      installs: missing,
      actions: [['Cancel', '', () => { delete asking[f]; draw(); }], ['Check again', 'primary', () => send({ type: 'engines-check' })]],
    };
  }

  /** The note under a feature's row: the step the person is in, or what the engine in use needs, or its status. */
  function noteFor(f, model) {
    const ask = asking[f];
    if (ask && ask.kind === 'install') return installCard(f, model);
    const asked = consent[f];
    if (asked) {
      return { text: asked.text, actions: [['Not now', '', () => { delete consent[f]; draw(); }], ['Allow', 'primary', () => { delete consent[f]; send({ type: 'engine-consent', engine: asked.engine, feature: f }); }]] };
    }
    const e = engineOf(model, model.selected);
    if (!model.on || !e) return null;
    const act = (action) => () => send({ type: 'engine-fix', engine: e.id, action });
    if (e.state === 'signed-out') return { text: `${e.name} is signed out`, sub: e.account ? `last signed in as ${e.account}` : '', actions: [['Sign in', 'primary', act('sign-in')]] };
    if (e.state === 'needs-update') return { text: `${e.name} needs an update to work here`, actions: [['Update', 'primary', act('update')]] };
    return null;
  }

  function drawNote(holder, note) {
    holder.hidden = !note;
    if (!note) return;
    holder.className = 'engine-note' + (note.kind === 'card' ? ' card-note' : '');
    const kids = [];
    const what = el('span', 'what');
    what.append(el('span', 'title', note.title || note.text));
    if (note.sub) what.append(el('small', '', note.sub));
    kids.push(what);
    if (note.installs && note.installs.length) {
      const list = el('div', 'installs');
      for (const m of note.installs) {
        const row = el('div', 'install');
        const name = el('strong', '', m.name);
        if (m.install?.needs) name.append(el('small', '', ` · needs ${m.install.needs}`));
        const code = el('div', 'cmd');
        code.append(el('code', '', m.install?.command || ''));
        code.append(button('Copy', '', () => send({ type: 'install-copy', engine: m.id })));
        row.append(name, code);
        if (m.install?.alt) row.append(el('small', 'alt', `or ${m.install.alt}`));
        row.append(button('Install page', 'quiet', () => send({ type: 'install-open', engine: m.id })));
        list.append(row);
      }
      kids.push(list);
    }
    if (note.actions && note.actions.length) {
      const btns = el('span', 'btns');
      for (const [label, cls, run] of note.actions) btns.append(button(label, cls, run));
      kids.push(btns);
    }
    holder.replaceChildren(...kids);
  }

  function drawFeature(f, model) {
    const box = feat(f);
    if (!box || !model) return;
    const sw = $(FEATURES[f]);
    // off-by-terms: a Claude Code use switched off in this build; it isn't offered, rather than shown as coming soon.
    const engines = (model.engines || []).filter((e) => e.state !== 'off-by-terms');
    const local = localEngines(model);
    // Chat runs only on this computer's Codex or Claude Code: with neither, the switch stays off and turning
    // it on explains how to install one (asking.install), rather than fading.
    const none = f !== 'summary' && !local.length;
    if (!none && asking[f]?.kind === 'install') delete asking[f];
    sw.disabled = false;
    sw.checked = !none && model.on === true;
    const need = box.querySelector('.need');
    if (need) need.hidden = true;
    // A switcher only when there's a choice or something to see: VideoDB alone needs none.
    const shown = f === 'summary' ? (local.length ? engines : []) : engines;
    const picked = model.selected;
    const group = box.querySelector('.engines');
    // The sliding thumb (settings.js slideSeg) stays across redraws: a refresh a moment after a choice must not cut its slide.
    // Only the chips are swapped: moving the thumb out and back in, even to the same place, would cancel its transition.
    for (const old of [...group.children]) if (!old.classList.contains('seg-thumb')) old.remove();
    group.append(...shown.map((e) => {
      // Summary: an engine that needs signing in or updating is a faded logo; a click does that, never a card.
      const fix = f === 'summary' && e.fix && (e.state === 'signed-out' || e.state === 'needs-update') ? e.fix.action : null;
      const b = button('', 'engine', () => {
        if (fix) return send({ type: 'engine-fix', engine: e.id, action: fix });
        if (e.id !== model.selected) send({ type: 'feature-engine', feature: f, engine: e.id });
      });
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(e.id === picked));
      b.dataset.v = e.id;
      b.dataset.state = e.state;
      const busy = e.state === 'checking' || e.state === 'verifying';
      b.insertAdjacentHTML('beforeend', busy ? '<span class="spin" aria-hidden="true"></span>' : logos[e.id] || '');
      b.append(e.name);
      const tip = tipFor(f, e);
      if (tip) {
        b.dataset.tip = tip;
        b.setAttribute('aria-label', `${e.name}: ${tip}`);
      }
      if (fix) {
        b.classList.add('off');
        b.dataset.tip = `${fix === 'update' ? 'Update' : 'Sign in to'} ${e.name}`;
        b.setAttribute('aria-label', b.dataset.tip);
      } else if (e.state !== 'ready' && !busy) b.append(el('span', 'dot'));
      return b;
    }));
    drawNote(box.querySelector('.engine-note'), f === 'summary' ? null : noteFor(f, model)); // Summary never opens a card
    if (f === 'summary') {
      $('summary-prompt').hidden = !sw.checked;
      $('summary-info').hidden = !shown.length; // the fallback is worth saying only when there's a choice
    }
  }

  function draw() {
    const features = data && data.features;
    if (!features) return;
    for (const f of Object.keys(FEATURES)) drawFeature(f, features[f]);
    drawMeetings(features.meetings);
  }

  // After a summary engine is chosen: the window's toast at the bottom, with its logo, gone by itself (as app.js notice).
  let toastTimer = null;
  function toast(logo, words) {
    const box = $('toast');
    if (!box) return;
    const line = el('i', 'toast-line');
    line.setAttribute('aria-hidden', 'true');
    box.replaceChildren();
    if (logo) box.insertAdjacentHTML('beforeend', logo);
    box.append(el('span', '', words), line);
    box.hidden = false;
    box.classList.remove('leaving', 'show');
    void box.offsetWidth;
    box.classList.add('show');
    const hide = () => { box.classList.add('leaving'); setTimeout(() => { box.hidden = true; box.classList.remove('leaving', 'show'); }, 120); };
    clearTimeout(toastTimer);
    line.addEventListener('animationend', hide, { once: true });
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) toastTimer = setTimeout(hide, 5500);
  }
  function popUnder(e) {
    const plan = e.id === 'videodb' ? 'your VideoDB credits' : e.id === 'codex' ? 'your Codex plan' : 'your Claude plan';
    toast(logos[e.id], `Summaries now use ${e.name} · ${plan}`);
  }

  function render(next) {
    if (!activePane || !next?.features) return;
    data = next;
    if (next.needsConsent) consent[next.needsConsent.feature] = { engine: next.needsConsent.engine, text: next.needsConsent.text };
    if (next.chosen) {
      const e = (next.features[next.chosen.feature]?.engines || []).find((x) => x.id === next.chosen.engine);
      if (e && next.chosen.feature === 'summary') popUnder(e);
      else if (e && next.chosen.feature !== 'meetings') message(e.id === 'videodb' ? 'Uses your VideoDB credits' : `Uses ${e.name} on this computer`, 'note');
    }
    if (next.copied) message('Copied. Paste it in Terminal.', 'note');
    // A turn-on or switch the main process refused says why; it never just closes (refusedReason, main.js).
    if (next.refused && typeof next.refusedReason === 'string' && next.refusedReason) message(next.refusedReason, true);
    draw();
  }

  async function send(m) {
    render(await window.callmd.invoke('settings', m));
  }
  for (const [f, id] of Object.entries(FEATURES)) {
    $(id).addEventListener('change', (e) => {
      delete consent[f];
      const model = data?.features?.[f];
      const on = e.target.checked;
      if (on && model && f !== 'summary' && !localEngines(model).length) {
        // Nothing to run it with: it stays off, and says how to get Codex or Claude Code.
        e.target.checked = false;
        asking[f] = { kind: 'install' };
        return draw();
      }
      delete asking[f];
      send({ type: 'feature-on', feature: f, on });
    });
  }
  const sheet = $('meetings-sheet');
  const sw = $('meetings-sync');
  const meetingsActions = $('meetings-actions');
  const meetingsMore = $('meetings-more');
  const meetingsMenu = $('actions-meetings');
  const setupButton = $('meetings-setup');
  const meetingModel = () => data?.features?.meetings;
  const engineNames = { 'claude-code': 'Claude Code', codex: 'Codex' };
  let flow = null;
  window.openMeetingSetup = () => {
    if (meetingModel() && !sheet.open) openSheet(meetingsActions.hidden ? sw : meetingsMore);
  };
  window.callmd.on('settings', msg => {
    if (msg?.type !== 'hide') return;
    // close fires in a later task. Discard this visit before a fast reopen can redraw the old choices.
    // Main already cancels the setup when it hides the pane.
    clearSheet();
    data = null;
    for (const state of [asking, consent]) for (const key of Object.keys(state)) delete state[key];
    clearTimeout(toastTimer);
    $('toast').hidden = true;
  });

  function drawMeetings(model) {
    if (!model) return;
    const source = model.configuredEngine || model.selected;
    const e = engineOf(model, source);
    const run = model.run?.engine === source ? model.run : null;
    const configured = model.configured ?? (model.on || run?.result === 'ok');
    const account = model.account || e?.account;
    const last = run?.result === 'ok' ? run : run?.lastSuccess;
    sw.checked = model.on === true;
    meetingsActions.hidden = !configured;
    // Only this row's own menu closes with it; other rows' open menus and their focus survive a refresh.
    if (!configured && meetingsMore.getAttribute('aria-expanded') === 'true') {
      meetingsMore.setAttribute('aria-expanded', 'false');
      meetingsMenu.hidden = true;
    }
    // One muted line for the account and last update; source moves to the ⓘ tooltip on the label.
    const info = $('meetings-info');
    const sourceName = e?.name || engineNames[source] || '';
    const showInfo = Boolean(configured && sourceName);
    info.hidden = !showInfo;
    if (showInfo) {
      const tip = `Read through ${sourceName}`;
      info.dataset.tip = tip;
      info.setAttribute('aria-label', tip);
    }
    if (!configured || !source) {
      $('meetings-status').textContent = 'Reminders and call names from your calendar';
    } else {
      const owner = last?.calendar_account || run?.calendar_account || null;
      const who = (owner && owner.includes('@') ? owner : null) || account || owner || '';
      if (model.needsSetup) {
        $('meetings-status').textContent = [who, 'Calendar account changed'].filter(Boolean).join(' · ');
      } else {
        const updated = last?.updatedAt ? `Updated ${time(last.updatedAt)}` : '';
        $('meetings-status').textContent = [who, updated].filter(Boolean).join(' · ') || 'Your calendar';
      }
    }
    if (sheet.open && flow?.page === 'choose') drawChoices();
  }

  const invokeMeetings = (m) => window.callmd.invoke('settings', { feature: 'meetings', ...m });
  const action = (label, callback, primary = false) => button(label, primary ? 'primary' : '', callback);
  const sub = (line) => el('p', 'sheet-sub', line);
  const spinner = () => { const n = el('span', 'spin'); n.setAttribute('aria-hidden', 'true'); return n; };

  function showPage(page, title, content, actions, error = '') {
    flow.page = page;
    const heading = el('h3', '', title);
    heading.id = 'meetings-sheet-title';
    heading.tabIndex = -1;
    const footer = el('div', 'btns');
    footer.append(...actions);
    const step = page === 'choose' ? 1 : ['account-check', 'account', 'sign-in', 'update', 'switching'].includes(page) ? 2 : 3;
    const dots = el('div', 'sheet-dots');
    dots.setAttribute('role', 'img');
    dots.setAttribute('aria-label', `Step ${step} of 3`);
    for (let i = 1; i <= 3; i++) dots.append(el('i', i === step ? 'current' : ''));
    const body = el('div', 'sheet-page');
    body.append(dots, heading, ...content);
    if (error) {
      const alert = el('p', 'sheet-error', error);
      alert.setAttribute('role', 'alert');
      body.append(alert);
    }
    body.append(footer);
    sheet.replaceChildren(body);
    if (!sheet.open) sheet.showModal();
    heading.focus({ preventScroll: true });
  }

  function drawChoices(error = '') {
    const model = meetingModel();
    const { engines = [], missing = [] } = model;
    const installed = localEngines(model);
    if (!installed.some((e) => e.id === flow.engine)) {
      flow.engine = installed.length === 1 ? installed[0].id : installed.find((e) => e.id === model.configuredEngine)?.id;
    }
    // Only a change to the available cards or install help needs a new page.
    const choices = Object.keys(engineNames).map((id) => {
      const enabled = installed.some((e) => e.id === id);
      const absent = missing.find((e) => e.id === id);
      if (!enabled && !absent && engines.some((e) => e.id === id)) return null; // disabled in this build
      const install = !installed.length && absent?.install?.command;
      return { id, enabled, install, name: install && absent.name };
    }).filter(Boolean);
    const key = JSON.stringify(choices);
    if (flow.choiceKey === key && sheet.open) return flow.updateChoices(installed);
    flow.choiceKey = key;
    const cards = el('div', 'sheet-cards');
    for (const { id, enabled, install, name } of choices) {
      const card = action('', () => {
        flow.engine = id;
        sheet.querySelector('.sheet-error')?.remove();
        drawChoices();
      });
      card.dataset.engine = id;
      card.className = 'sheet-card';
      card.disabled = !enabled;
      card.insertAdjacentHTML('beforeend', logos[id]);
      const label = el('span', '', engineNames[id]);
      label.append(el('small'));
      card.append(label);
      cards.append(card);
      if (install) {
        const details = el('details', 'sheet-install');
        details.append(el('summary', '', `Install ${name}`));
        const command = el('div', 'sheet-command');
        command.append(el('code', '', install), action('Copy', () => send({ type: 'install-copy', engine: id })));
        details.append(command);
        cards.append(details);
      }
    }
    const title = sub('Call.md reads it through an app on this computer');
    const content = [title, cards];
    const note = sub('');
    if (installed.length > 1) note.classList.add('sheet-choice');
    if (installed.length) content.push(note);
    const next = action('Continue', () => checkAccount(), true);
    flow.updateChoices = (available) => {
      for (const card of cards.querySelectorAll('.sheet-card')) {
        const id = card.dataset.engine;
        const e = available.find((engine) => engine.id === id);
        const detail = !e ? 'Not installed' : e.state === 'signed-out' ? 'Sign in required' : e.account || '';
        const line = card.querySelector('small');
        if (line.textContent !== detail) line.textContent = detail;
        card.setAttribute('aria-pressed', String(flow.engine === id));
      }
      const text = flow.engine ? `Call.md reads the next 48 hours of meetings through ${engineNames[flow.engine]}` : '';
      if (note.textContent !== text) note.textContent = text;
      next.disabled = !flow.engine;
    };
    flow.updateChoices(installed);
    const actions = [action('Cancel', () => sheet.close())];
    if (!installed.length) actions.push(action('Check again', recheck, true));
    else actions.push(next);
    showPage('choose', "Where's your calendar?", content, actions, error);
  }

  const accountLine = (prefix, e) => `${prefix} ${e.name}${e.account ? ' · ' + e.account : ''}`;
  const countLine = (n) => (n ? `${n} meeting${n === 1 ? '' : 's'} in the next 48 hours` : 'No meetings in the next 48 hours');
  function meetingTime(start) {
    const d = new Date(start);
    const day = d.toDateString() === new Date().toDateString() ? 'Today' : d.toLocaleDateString([], { weekday: 'short' });
    return `${day} ${time(start)}`;
  }

  const cancel = () => action('Cancel', () => sheet.close());

  async function checkAccount() {
    const current = flow;
    const engine = flow.engine;
    const line = sub(`Checking ${engineNames[engine]}…`);
    line.prepend(spinner());
    showPage('account-check', 'Checking your account', [line], [cancel()]);
    const reply = await invokeMeetings({ type: 'meetings-set-up-again', engine }).catch(() => null);
    if (flow !== current || !sheet.open) return;
    const checked = reply?.features?.meetings && engineOf(reply.features.meetings, engine);
    if (!checked || reply.refused) {
      flow.choiceKey = null;
      return drawChoices("Call.md couldn't check your account. Try again.");
    }
    if (reply.accountChecked === false && !['signed-out', 'needs-update'].includes(checked.state)) {
      flow.choiceKey = null;
      return drawChoices("Call.md couldn't check your account. Try again.");
    }
    flow.checkedEngine = checked;
    drawAccount();
  }

  function drawAccount(error = '') {
    const e = flow.checkedEngine;
    if (e.state === 'signed-out') {
      return showPage('sign-in', `${e.name} isn't signed in`, [sub(e.account ? `Last signed in as ${e.account}. Sign in opens your browser.` : 'Sign in opens your browser, then Call.md checks again.')],
        [cancel(), action('Sign in', signIn, true)], error);
    }
    if (e.state === 'needs-update') {
      return showPage('update', `${e.name} needs an update to work here`, [], [cancel(), action('Update', async () => {
        const current = flow;
        flow.openedUpdate = true;
        const reply = await invokeMeetings({ type: 'engine-fix', engine: e.id, action: 'update' }).catch(() => null);
        if (flow === current && current.page === 'update' && !reply?.opened) drawAccount("Call.md couldn't open the update page. Try again.");
      }, true)], error);
    }
    // The email on its own line: a title with a real address wrapped onto two lines.
    const email = e.account ? [el('p', 'sheet-email', e.account)] : [];
    showPage('account', `${e.name} is signed in`, [...email, sub(`Call.md reads the calendars connected to this ${where(e.id)} account.`)],
      [cancel(), action('Continue', () => fetchCalendar(), true)], error);
  }

  async function signIn() {
    const current = flow;
    const attempt = (current.signInAttempt || 0) + 1;
    current.signInAttempt = attempt;
    const reply = await invokeMeetings({ type: 'engine-fix', action: 'sign-in', setup: 'sign-in', engine: current.engine }).catch(() => null);
    if (flow !== current || current.signInAttempt !== attempt || !sheet.open) return;
    if (reply && !reply.refused) return checkAccount();
    drawAccount(reply?.refusedReason || "Sign-in didn't finish. Try again.");
  }

  // Switch account: the engine's own sign-in in the browser, where the person picks the account with the calendar; then
  // the account page shows the new email and Continue fetches again.
  function switchAccount() {
    const line = sub('Waiting for the sign-in…');
    line.prepend(spinner());
    showPage('switching', 'Choose the account with your calendar', [sub('Sign in in your browser with that account.'), line], [cancel()]);
    return signIn();
  }

  async function fetchCalendar(retry = false) {
    const current = flow;
    const engine = flow.engine;
    const line = sub(accountLine('In', flow.checkedEngine));
    line.prepend(spinner());
    const placeholder = el('div', 'sheet-preview placeholder');
    placeholder.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i++) {
      const row = el('div', 'sheet-meeting');
      row.append(el('span'), el('span'));
      placeholder.append(row);
    }
    showPage('fetch', 'Fetching your meetings…', [line, placeholder], [cancel()]);
    const msg = retry ? { type: 'meetings-set-up-again', setup: 'retry' } : { type: 'feature-on', on: true, confirmed: true, setup: 'fetch' };
    const reply = await invokeMeetings({ ...msg, engine }).catch(() => null);
    if (flow !== current || !sheet.open) return;
    if (reply?.accountChanged) return checkAccount();
    const model = reply?.features?.meetings;
    const e = model && engineOf(model, engine);
    const run = !reply?.refused && model?.run?.engine === engine ? model.run : null;
    if (e?.state === 'signed-out' || run?.reason === 'signed out') {
      flow.checkedEngine = { ...flow.checkedEngine, state: 'signed-out' };
      return drawAccount();
    }
    if (e?.state === 'needs-update') {
      flow.checkedEngine = e;
      return drawAccount();
    }
    if (run?.result === 'ok' && Number.isInteger(run.count) && run.count >= 0) {
      flow.completed = true;
      render(reply);
      const preview = el('div', 'sheet-preview');
      for (const { start, title, where: place, people } of run.preview || []) {
        const row = el('div', 'sheet-meeting');
        row.append(el('span', 'meeting-time', meetingTime(start)), el('span', '', title));
        const details = [place, people == null ? null : `${people} ${people === 1 ? 'person' : 'people'}`].filter(Boolean);
        if (details.length) row.append(el('small', '', details.join(' · ')));
        preview.append(row);
      }
      // Whose calendar it is, and quietly which engine account read it: the two are often different accounts.
      const via = sub(accountLine('Read by', e || flow.checkedEngine));
      via.classList.add('sheet-quiet');
      const lines = run.calendar_account ? [el('p', 'sheet-email', `${run.calendar_account}'s calendar`), via] : [via];
      // No meetings: say which ones count, so a solo event that doesn't show isn't a surprise.
      const counted = run.count ? [] : [sub('Call.md shows meetings with a call link or other people.')];
      showPage('success', countLine(run.count), [...lines, ...counted, ...(preview.childElementCount ? [preview] : [])],
        [action('Done', () => sheet.close(), true)]);
      flow.timer = setTimeout(() => { if (flow === current && sheet.open) sheet.close(); }, 4500);
      return;
    }
    if (run?.result === 'no-calendar') {
      // Most often the calendar is in another account, the one the person uses in the Claude app or ChatGPT: switching
      // the engine's account is the main way out. Connecting a calendar to this account stays as the quiet alternative.
      const app = engine === 'claude-code' ? 'the Claude app' : 'ChatGPT';
      const name = (e || flow.checkedEngine).name;
      const account = e?.account || flow.checkedEngine.account;
      const again = sub('Checks again when you come back');
      again.prepend(spinner());
      const place = engine === 'claude-code' ? 'Claude' : 'ChatGPT';
      return showPage('missing', 'No calendar found', [
        ...(account ? [el('p', 'sheet-email', `${name} · ${account}`)] : []),
        // A connector that exists but can't be read says so (run.reason 'unreadable'); otherwise both usual causes, in one line.
        sub(run.reason === 'unreadable'
          ? `${name} found a calendar connector but couldn't read it. Check it in ${place}, under Settings › Connectors.`
          : `Add your calendar in ${place}, under Settings › Connectors, or switch to the ${where(engine)} account that has it.`), again],
        [cancel(), action('Switch account', switchAccount, true)]);
    }
    if (reply?.meetingsFetchDeferred === 'recording') {
      return showPage('failed', 'After your recording', [sub('Call.md fetches your meetings when the recording ends.')],
        [cancel(), action('Check now', () => fetchCalendar(true), true)]);
    }
    if (reply?.meetingsFetchDeferred === 'engine-not-ready') return checkAccount();
    const reason = meetingFailure(flow.checkedEngine.name, run);
    showPage('failed', "Couldn't fetch your meetings", reply?.refusedReason ? [] : [sub(reason)],
      [cancel(), action('Check now', () => fetchCalendar(true), true)], reply?.refusedReason);
  }

  function openSheet(opener) {
    const current = flow = { opener };
    if (opener === meetingsMore || opener === setupButton) invokeMeetings({ type: 'meetings-set-up-again', setup: 'open' }).then(reply => {
      if (flow === current && sheet.open) render(reply);
    }).catch(() => null);
    drawChoices();
  }
  meetingsMore.addEventListener('click', () => {
    const opening = meetingsMenu.hidden;
    window.closeSettingsOptions?.();
    if (opening) {
      meetingsMenu.hidden = false;
      meetingsMore.setAttribute('aria-expanded', 'true');
      setupButton.focus();
    }
  });
  setupButton.addEventListener('click', () => {
    window.closeSettingsOptions?.();
    openSheet(meetingsMore);
  });
  sw.addEventListener('change', () => {
    if (sw.checked && meetingsActions.hidden) {
      sw.checked = false;
      return openSheet(sw);
    }
    send({ type: 'feature-on', feature: 'meetings', on: sw.checked });
  });
  function clearSheet() {
    clearTimeout(flow?.timer);
    flow = null;
    sheet.replaceChildren();
  }
  sheet.addEventListener('close', () => {
    if (sheet.open || !flow) return;
    const { completed, page, opener } = flow;
    if (!completed && (page !== 'choose' || opener === meetingsMore || opener === setupButton)) invokeMeetings({ type: 'feature-meetings-cancel' }).catch(() => null);
    clearSheet();
    if (activePane) {
      const target = (opener === meetingsMore || opener === setupButton) && meetingsActions.hidden ? sw : opener;
      target?.focus({ preventScroll: true });
    }
  });

  async function recheck() {
    if (!activePane || !loaded) return;
    const next = await window.callmd.invoke('settings', { type: flow ? 'ask-recheck' : 'engines-check' });
    if (next && next.settings) apply(next); // a reply without the settings changes nothing
  }
  document.addEventListener('settings-shown', recheck);
  window.addEventListener('focus', () => {
    if (flow?.page === 'missing') fetchCalendar(true);
    else if (flow?.page === 'update' && flow.openedUpdate) checkAccount();
    else recheck();
  });
  window.settingsAskRefresh = recheck;
  window.renderAgents = render;
})();
