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
