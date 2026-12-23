'use strict';
// The call page's own logic (ui/call-*.js), without a window: what each part shows comes from real data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const Coach = require('../ui/call-coach');

test('Coach opens with the numbers the call’s speech gives, and counts its cards', () => {
  const model = { hasSpeech: true, talkShareKnown: true, metrics: { talkRatio: { me: 0.523 }, questions: { me: 6, them: 2 } }, longestTurn: { start: 850, end: 950, text: 'a long stretch' } };
  assert.deepEqual(Coach.coachNumbers(model), [{ value: '52%', label: 'You talked' }, { value: '6', label: 'Questions you asked' }, { value: '1:40', label: 'Longest stretch' }]);
  assert.deepEqual(Coach.coachNumbers({ ...model, talkShareKnown: false, longestTurn: null }), [{ value: '6', label: 'Questions you asked' }], 'no talk share when one side was muted; no stretch when you did not speak');
  assert.deepEqual(Coach.coachNumbers({ ...model, hasSpeech: false }), [], 'a silent call has no numbers');
  assert.deepEqual(Coach.coachNumbers(null), []);
  const coach = { strengths: [{ point: 'Clear close', at: 1502 }, { point: '' }], improvements: [{ point: 'Answer money questions sooner', at: 232, try: 'Answer when asked.' }], moments: [{ at: 298, title: 'The decision', note: 'Ship small' }, { at: null, title: 'No time' }, { at: 12, note: 'Only a note' }] };
  assert.deepEqual(Coach.coachCards(coach), [
    { label: 'What went well', text: 'Clear close', at: 1502 },
    { label: 'For your next call', text: 'Answer money questions sooner', more: 'Answer when asked.', at: 232 },
    { label: 'Moment', text: 'The decision', more: 'Ship small', at: 298 },
    { label: 'Moment', text: 'Only a note', more: '', at: 12 },
  ]);
  assert.equal(Coach.coachCount({ coach }), 4);
  assert.equal(Coach.coachCount({}), 0);
});

const Summary = require('../ui/call-summary');

test('Summary’s reading time counts the summary’s words at 200 a minute, at least one minute', () => {
  const words = (n) => Array(n).fill('word').join(' ');
  assert.equal(Summary.readingMinutes({ kind: 'ready', data: { overview: [{ text: 'Short.' }] } }), 1);
  assert.equal(Summary.readingMinutes({ kind: 'ready', data: { overview: [{ text: words(150) }], decisions: [{ text: words(40) }], actionItems: [{ text: words(10) }], keyPoints: [{ text: words(1) }, null, { at: 3 }] } }), 2, '201 words');
  assert.equal(Summary.readingMinutes({ kind: 'markdown', markdown: `# Notes\n\n${words(398)}` }), 2, "400 words with the heading");
  assert.equal(Summary.readingMinutes({ kind: 'pending' }), 1);
});

test('an action item shows an owner only when its words name one as “Owner: …”', () => {
  const cases = [
    ['The permissions fix, in review by Thursday (Owner: Dan)', 'The permissions fix, in review by Thursday', 'Dan'],
    ['Send the deck to finance. Owner: Priya Shah', 'Send the deck to finance', 'Priya Shah'],
    ['Send the deck \u2014 owner: You', 'Send the deck', 'You'],
    ['Owner: Dan \u2014 fix the permissions', 'fix the permissions', 'Dan'],
    ['Owner: Dan: fix the permissions', 'fix the permissions', 'Dan'],
  ];
  for (const [words, text, owner] of cases) assert.deepEqual(Summary.ownerOf(words), { text, owner }, words);
  for (const words of ['Dan to send the deck by Friday', 'Note: send the deck', 'Decide who owns the budget', 'Owner: ', '(Owner: Dan)', '']) assert.equal(Summary.ownerOf(words).owner, null, words);
  assert.equal(Summary.ownerOf(42).text, '');
});

const Rail = require('../ui/call-rail');

test('pins become marks along the recording, in time order; one outside it or without words is left out', () => {
  const pins = [{ at: 1104, name: 'Dan', text: 'In review by Thursday.' }, { at: 232, name: 'Priya', text: 'Under twenty thousand?' }, { at: 2000, text: 'After the end' }, { at: -1, text: 'Bad' }, { at: 'x', text: 'Bad' }, { at: 10, text: '' }, null];
  assert.deepEqual(Rail.pinMarkers(pins, 1924), [{ at: 232, name: 'Priya', text: 'Under twenty thousand?', left: 12.06 }, { at: 1104, name: 'Dan', text: 'In review by Thursday.', left: 57.38 }]);
  assert.deepEqual(Rail.pinList(pins).map((p) => p.at), [232, 1104, 2000], 'the list keeps a pin even where the player can’t show it');
  for (const duration of [0, -5, NaN, null, undefined]) assert.deepEqual(Rail.pinMarkers(pins, duration), []);
  assert.deepEqual(Rail.pinList(undefined), []);
});

test('Ask opens the assistant chosen in Settings, else offers both, and offers three questions', () => {
  const routes = [{ id: 'claude', state: 'none' }, { id: 'chatgpt', state: 'setup' }];
  assert.deepEqual(Rail.askAssistant({ routes, askDefault: 'claude' }), { id: 'claude', name: 'Claude' });
  assert.deepEqual(Rail.askAssistant({ routes, askDefault: null }), { id: null, name: null });
  assert.deepEqual(Rail.askAssistant({ routes: [{ id: 'claude', state: 'none' }], askDefault: 'other' }), { id: null, name: null });
  assert.deepEqual(Rail.askAssistant(null), { id: null, name: null });
  assert.deepEqual([...Rail.ASK_SUGGESTIONS], ['Draft the follow-up email', 'What did we decide, and who owns it?', 'What questions are still open?']);
});

test('Ask answers on the page only with Answer in Call.md on, and waits while a recording runs', () => {
  assert.deepEqual(Rail.answerHere({ answerHere: { on: true, ready: true }, recording: {} }), { here: true, later: false });
  assert.deepEqual(Rail.answerHere({ answerHere: { on: true }, recording: { active: true } }), { here: true, later: true });
  assert.deepEqual(Rail.answerHere({ answerHere: { on: false, ready: true }, recording: { active: true } }), { here: false, later: false }, 'off: Ask as today, recording or not');
  for (const state of [{}, { answerHere: { on: 'yes' } }, { answerHere: null }, null, undefined]) assert.deepEqual(Rail.answerHere(state), { here: false, later: false });
});

test('Ask unifies app and local agent targets based on sign-in and Answer in Call.md', () => {
  const signedIn = { account: { signedIn: true }, askDefault: 'claude', answerHere: { on: false } };
  assert.deepEqual(Rail.askTargetState(signedIn, 'ask'), {
    visible: true, signedIn: true, here: false, later: false, showSwitch: false, mode: 'ask',
    appId: 'claude', appMarkId: 'claude', appLabel: 'Claude', hereLabel: 'Codex', hereMarkId: 'codex', placeholder: 'Ask Claude about this call',
  });
  const both = { account: { signedIn: true }, askDefault: 'chatgpt', answerHere: { on: true }, features: { chat: { selected: 'claude-code', engines: [{ id: 'claude-code', name: 'Claude Code' }] } } };
  assert.deepEqual(Rail.askTargetState(both, 'ask'), {
    visible: true, signedIn: true, here: true, later: false, showSwitch: true, mode: 'ask',
    appId: 'chatgpt', appMarkId: 'chatgpt', appLabel: 'ChatGPT', hereLabel: 'Claude Code', hereMarkId: 'claude', placeholder: 'Ask ChatGPT about this call',
  });
  assert.deepEqual(Rail.askTargetState(both, 'here'), {
    visible: true, signedIn: true, here: true, later: false, showSwitch: true, mode: 'here',
    appId: 'chatgpt', appMarkId: 'chatgpt', appLabel: 'ChatGPT', hereLabel: 'Claude Code', hereMarkId: 'claude', placeholder: 'Ask Claude Code about this call',
  });
  assert.deepEqual(Rail.askTargetState({ ...both, recording: { active: true } }, 'here').placeholder, 'Available after the call');
  assert.deepEqual(Rail.askTargetState({ account: { signedIn: false }, answerHere: { on: true } }, 'ask'), {
    visible: true, signedIn: false, here: true, later: false, showSwitch: false, mode: 'here',
    appId: 'claude', appMarkId: 'sparkle', appLabel: 'AI app', hereLabel: 'Codex', hereMarkId: 'codex', placeholder: 'Ask Codex about this call',
  });
  assert.equal(Rail.askTargetState({ account: { signedIn: false }, answerHere: { on: false } }).visible, false);
});

test('Ask with no default AI app names the segment "AI app" with the sparkle, never a provider, and keeps Claude for routing', () => {
  for (const mode of ['ask', 'here']) {
    const none = { account: { signedIn: true }, askDefault: null, answerHere: { on: true } };
    const t = Rail.askTargetState(none, mode);
    assert.deepEqual([t.appLabel, t.appMarkId, t.appId], ['AI app', 'sparkle', 'claude']);
    assert.equal(t.placeholder, mode === 'ask' ? 'Ask about this call' : 'Ask Codex about this call');
    assert.doesNotMatch(JSON.stringify([t.appLabel, t.appMarkId, mode === 'ask' ? t.placeholder : '']), /Claude|ChatGPT|OpenAI|Anthropic/);
  }
  assert.deepEqual(['claude', 'chatgpt'].map((id) => { const t = Rail.askTargetState({ account: { signedIn: true }, askDefault: id, answerHere: { on: true } }); return [t.appLabel, t.appMarkId]; }), [['Claude', 'claude'], ['ChatGPT', 'chatgpt']]);
});

const Transcript = require('../ui/call-transcript');

test('the transcript groups one speaker’s lines in a row under their name, and a search keeps matching lines only', () => {
  const segments = [
    { src: 'them', name: 'Priya', start: 6, text: 'Can we ship small first?' },
    { src: 'me', start: 298, text: 'Yes, if the fix lands.' },
    { src: 'me', start: 305, text: 'Dan, can you take that?' },
    { src: 'them', name: 'Dan', start: 1104, text: 'In review by Thursday.' },
    { src: 'them', start: 1200, text: '<img src=x>' },
    { src: 'them', name: 'Dan', start: -1, text: 'bad time' },
    { src: 'me', start: 1300, text: '' },
  ];
  assert.deepEqual(Transcript.transcriptTurns(segments).map((t) => [t.name, t.start, t.lines.map((l) => l.start)]), [['Priya', 6, [6]], ['You', 298, [298, 305]], ['Dan', 1104, [1104]], ['Them', 1200, [1200]]]);
  assert.deepEqual(Transcript.transcriptTurns(segments, ' dan ').map((t) => [t.name, t.lines.map((l) => l.text)]), [['You', ['Dan, can you take that?']], ['Dan', ['In review by Thursday.']]], 'a name or the words match');
  assert.deepEqual(Transcript.transcriptTurns(segments, 'nothing like this'), []);
  assert.deepEqual(Transcript.transcriptTurns(undefined), []);
});

test('Summary supports extra sections, custom section order, and includes extra in readingMinutes', () => {
  const words = (n) => Array(n).fill('word').join(' ');
  const summary = {
    overview: [{ text: words(100), at: 10, quote: 'Overview quote' }],
    decisions: [{ text: words(50), at: 20, quote: 'Decision quote' }],
    actionItems: [{ text: 'Send draft (Owner: Maya)', at: 30, quote: 'Action quote' }],
    keyPoints: [{ text: words(20), at: 40, quote: 'Key point quote' }],
    extra: { title: 'Risks', items: [{ text: words(40), at: 50, quote: 'Risk quote' }] },
    order: ['actionItems', 'extra', 'decisions', 'unknown', 'extra'],
  };
  const state = Summary.summaryState({ summaryData: { status: 'ready', summary } });
  assert.equal(state.kind, 'ready');
  assert.deepEqual(Summary.orderedSections(state.data).map((sec) => [sec.key, sec.label, sec.action]), [
    ['actionItems', 'Action items', true],
    ['extra', 'Risks', false],
    ['decisions', 'Decisions', false],
    ['keyPoints', 'Key points', false],
  ]);
  assert.equal(Summary.readingMinutes(state), 2, '100 + 50 + 4 + 20 + 40 = 214 words');
  const onlyExtra = Summary.summaryState({ summaryData: { status: 'ready', summary: { extra: { title: 'Risks', items: [{ text: 'Permission drop-off.' }] } } } });
  assert.equal(onlyExtra.kind, 'ready', 'extra alone counts as a supported summary');
  assert.deepEqual(Summary.orderedSections({ decisions: [{ text: 'D1' }], actionItems: [{ text: 'A1' }], keyPoints: [{ text: 'K1' }], extra: { title: 'Risks', items: [{ text: 'R1' }] } }).map((s) => s.key), ['decisions', 'actionItems', 'keyPoints', 'extra']);
});

test('rewriteControlState and appendChipText cover button visibility, fade, versions, chips, engine note, low credit and shortcuts', () => {
  const ready = { summaryData: { status: 'ready', summary: { overview: [{ text: 'Overview.' }] } } };
  const baseApp = { platform: 'darwin', account: { email: 'alex@company.com' }, credit: { amount: '$0.40', low: true } };
  const openCtl = Summary.rewriteControlState({
    ...ready,
    summaryRewrite: { can: true, running: false, why: null },
    summaryVersions: { count: 2, current: 1, list: [{ at: 1, instruction: null }, { at: 2, instruction: 'Shorter, risks first' }] },
    summaryRecent: ['For sales', '', 'Executive brief', 'Risks first', 'Fourth dropped'],
    summaryEngine: { id: 'videodb', note: 'Uses your VideoDB credits, the same as one summary.' },
  }, baseApp);
  assert.equal(openCtl.showButton, true);
  assert.equal(openCtl.faded, false);
  assert.equal(openCtl.canOpen, true);
  assert.equal(openCtl.showVersions, true);
  assert.deepEqual(openCtl.usedLine, { kind: 'rewritten', instruction: 'Shorter, risks first', text: 'Rewritten · “Shorter, risks first”' });
  assert.deepEqual(openCtl.recentChips, ['For sales', 'Executive brief', 'Risks first']);
  assert.equal(openCtl.engineNote, 'Uses your VideoDB credits, the same as one summary.');
  assert.equal(openCtl.lowCredit, true);
  assert.equal(openCtl.shortcut, '⌘↩');

  const firstCtl = Summary.rewriteControlState({
    ...ready,
    summaryRewrite: { can: true, running: false, why: null },
    summaryVersions: { count: 2, current: 0, list: [{ at: 1, instruction: null }, { at: 2, instruction: 'Shorter' }] },
    summaryEngine: { id: 'codex', note: 'Uses your Codex on this computer.' },
  }, { ...baseApp, platform: 'win32' });
  assert.deepEqual(firstCtl.usedLine, { kind: 'first', instruction: '', text: 'First summary' });
  assert.equal(firstCtl.lowCredit, false, 'non-videodb engine hides low credit row');
  assert.equal(firstCtl.shortcut, 'Ctrl+Enter');

  const oneVersion = Summary.rewriteControlState({
    ...ready,
    summaryRewrite: { can: true, running: false, why: null },
    summaryVersions: { count: 1, current: 0, list: [{ at: 1, instruction: null }] },
  }, { ...baseApp, platform: 'linux' });
  assert.equal(oneVersion.showVersions, false);
  assert.equal(oneVersion.usedLine, null);
  assert.equal(oneVersion.shortcut, 'Ctrl+Enter');

  const running = Summary.rewriteControlState({
    ...ready,
    summaryRewrite: { can: false, running: true, why: null },
    summaryVersions: { count: 2, current: 1, list: [{ at: 1, instruction: null }, { at: 2, instruction: 'Shorter' }] },
  }, baseApp);
  assert.equal(running.running, true);
  assert.equal(running.canOpen, false);
  assert.equal(running.showVersions, false);
  assert.equal(running.usedLine, null);

  const signin = Summary.rewriteControlState({ ...ready, summaryRewrite: { can: false, running: false, why: 'signin' }, summaryEngine: { id: 'videodb', note: 'Note' } }, { ...baseApp, account: { signedIn: false } });
  assert.equal(signin.showButton, true);
  assert.equal(signin.faded, true);
  assert.equal(signin.title, 'Sign in to rewrite');
  assert.equal(signin.canOpen, false);
  assert.equal(signin.lowCredit, false);

  for (const why of ['edited', 'sample']) {
    assert.equal(Summary.rewriteControlState({ ...ready, summaryRewrite: { can: false, running: false, why } }, baseApp).showButton, false, why);
  }
  assert.equal(Summary.rewriteControlState({ ...ready, sample: true, summaryRewrite: { can: true, running: false, why: null } }, baseApp).showButton, false);
  assert.equal(Summary.rewriteControlState({ summaryData: { status: 'pending' }, summaryRewrite: { can: false, running: false, why: null } }, baseApp).showButton, false);
  assert.equal(Summary.rewriteControlState({ summary: '# Old markdown', summaryRewrite: { can: true, running: false, why: null } }, baseApp).showButton, false);

  assert.equal(Summary.appendChipText('', 'Shorter'), 'Shorter');
  assert.equal(Summary.appendChipText('Shorter', 'Add risks'), 'Shorter, add risks');
  assert.equal(Summary.appendChipText('Shorter', 'Q1 summary'), 'Shorter, Q1 summary');
});

test('Summary.render builds safe text nodes without innerHTML and renders the language picker', () => {
  function fakeNode(tag, cls = '', value = '') {
    const attrs = new Map();
    const classes = new Set(String(cls).split(/\s+/).filter(Boolean));
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      id: '',
      value: '',
      hidden: false,
      disabled: false,
      inert: false,
      textContent: value !== undefined ? String(value) : '',
      dataset: {},
      children: [],
      style: { setProperty() {} },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
        toggle: (n, on) => (on ? classes.add(n) : classes.delete(n)),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) || null,
      addEventListener: (k, fn) => listeners.set(k, fn),
      click: () => { const fn = listeners.get('click'); if (fn) fn({ preventDefault() {}, stopPropagation() {} }); },
      querySelector: () => null,
      append: (...kids) => node.children.push(...kids.filter(Boolean)),
      focus: () => {},
      set innerHTML(_v) { throw new Error('innerHTML must not be used'); },
    };
    return node;
  }
  const xss = '<img src=x onerror=alert(1)>';
  const ctx = {
    doc: { createElement: (t) => fakeNode(t), createElementNS: (_ns, t) => fakeNode(t) },
    S: {
      selected: 'call-1',
      ticks: new Map(),
      state: { platform: 'darwin', account: { email: 'alex@company.com' }, credit: { low: true } },
      model: {
        ticks: [],
        summaryData: {
          status: 'ready',
          summary: {
            overview: [{ text: 'Summary line.' }],
            decisions: [{ text: 'Decision line.' }],
            actionItems: [{ text: 'Action line.' }],
            extra: { title: xss, items: [{ text: xss }] },
            order: ['extra', 'actionItems', 'decisions'],
          },
        },
        summaryRewrite: { can: true, running: false, why: null },
        summaryVersions: { count: 2, current: 1, list: [{ at: 1, instruction: null }, { at: 2, instruction: xss }] },
        summaryRecent: [xss],
        summaryLanguage: { selected: 'fr', choices: require('../lib/languages').LANGUAGES },
        summaryEngine: { id: 'videodb', note: xss },
      },
    },
    RM: { matches: false },
    el: (t, c, v) => fakeNode(t, c, v),
    button: (l, c, fn) => { const b = fakeNode('button', c, l); if (fn) b.addEventListener('click', fn); return b; },
    icon: (name) => fakeNode('svg', name),
    infoMark: (tip) => { const b = fakeNode('button', 'info'); b.dataset.tip = tip; return b; },
    chip: () => null,
    invoke: async () => ({ ok: true }),
    action: async () => {},
    notice: () => {},
    changeTab: () => {},
  };
  const pane = fakeNode('section');
  Summary.render(ctx, pane);
  const all = [];
  const walk = (n) => { all.push(n); for (const c of n.children || []) walk(c); };
  walk(pane);
  const headings = all.filter((n) => n.tagName === 'H3').map((n) => n.textContent);
  assert.deepEqual(headings, [xss, 'Action items', 'Decisions']);
  assert.equal(all.find((n) => n.id === 'summary-used').children.map((n) => n.textContent).join(''), `Rewritten · “${xss}”`);
  assert.deepEqual(all.find((n) => n.id === 'rewrite-chips').children.map((n) => n.textContent), [...Summary.FIXED_CHIPS, xss]);
  assert.equal(all.find((n) => n.id === 'rewrite-cost-info').dataset.tip, xss);
  const crow = all.find((n) => n.classList.contains('crow'));
  const [lang, acts] = crow.children;
  assert.ok(lang.classList.contains('crow-lang'));
  assert.deepEqual(lang.children.map(n => n.id), ['rewrite-lang-slot', 'rewrite-cost-info']);
  assert.ok(acts.classList.contains('crow-acts'));
  assert.deepEqual(acts.children.map(n => n.textContent), ['⌘↩', 'Cancel', 'Rewrite']);
  const trigger = all.find((n) => n.id === 'rewrite-language');
  assert.equal(trigger.children[0].classList.contains('globe'), true);
  assert.equal(trigger.children[1].textContent, 'French');
  const menu = all.find((n) => n.id === 'rewrite-languages');
  assert.deepEqual(menu.children.map((n) => n.textContent), ctx.S.model.summaryLanguage.choices.map((l) => l.label));
  trigger.click();
  assert.equal(menu.hidden, false);
  menu.children[0].click();
  assert.equal(ctx.S.rewriteLanguage, 'auto');
  assert.equal(menu.hidden, true);
  assert.equal(trigger.children[1].textContent, 'Automatic');
  assert.deepEqual(Summary.usedLineOf({ at: 2, instruction: 'Shorter', language: 'es' }, 2, {}), { kind: 'rewritten', instruction: 'Shorter', text: 'Rewritten · “Shorter”' });
  assert.deepEqual(Summary.usedLineOf({ at: 1, instruction: null, language: null }, 2, {}), { kind: 'first', instruction: '', text: 'First summary' });
  assert.equal(Summary.usedLineOf({ at: 1, instruction: null, language: null }, 1, {}), null);
  // A chip that would take the words past 2,000 characters is refused, and said; the words stay as they were.
  const notices = [];
  ctx.notice = (m) => notices.push(m);
  const textarea = all.find((n) => n.tagName === 'TEXTAREA');
  const addRisks = all.find((n) => n.id === 'rewrite-chips').children.find((n) => n.textContent === 'Add risks');
  textarea.value = 'x'.repeat(1995);
  addRisks.click();
  assert.equal(textarea.value, 'x'.repeat(1995));
  assert.deepEqual(notices, ['Keep it under 2,000 characters.']);
  textarea.value = 'Shorter';
  addRisks.click();
  assert.equal(textarea.value, 'Shorter, add risks', 'within the limit it is added as before');
  // An explicit keyPoints-first order (as the reply gave it) is shown as given.
  assert.deepEqual(Summary.orderedSections({ order: ['keyPoints', 'decisions', 'actionItems'], keyPoints: [{ text: 'K' }], decisions: [{ text: 'D' }], actionItems: [{ text: 'A' }] }).map((x) => x.key), ['keyPoints', 'decisions', 'actionItems']);
});
