'use strict';

// The popped-out transcript's rules (ui/sidepanel-rules.js) and its one state (ui/sidepanel-state.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../ui/sidepanel-rules');
const S = require('../ui/sidepanel-state');
const CAP = require('../ui/captions');

const TIP = { id: 1, text: 'Ask about 20 Jan.', ref: 2, seen: false, nice: false };
const GROUPS = [
  { key: 'me', src: 'me', name: 'You', lines: [{ uid: 1, text: 'Can we ship  the small version first?' }, { uid: 2, text: 'Ship it by 20 Jan.' }] },
  { key: 'tip1', tip: TIP },
  { key: 'me', src: 'me', name: 'You', lines: [{ uid: 3, text: 'Or the week after.' }] },
  { key: 'pA', src: 'them', name: 'Priya', lines: [{ uid: 4, text: '20 jan works; 20 JAN it is.' }] },
  { key: 'u5', src: 'them', name: '···', wait: true, lines: [{ uid: 5, text: 'and the', interim: true }] },
];

test('coach tips sit inside the turn they follow, so the name is not written again after one', () => {
  const nested = R.nest(GROUPS);
  assert.deepEqual(nested.map((g) => g.key), ['me', 'pA', 'u5']);
  assert.deepEqual(nested[0].lines, [GROUPS[0].lines[0], GROUPS[0].lines[1], { tip: TIP }, GROUPS[2].lines[0]]);
  // A tip before any line is a row of its own; another speaker after a tip starts their own turn.
  assert.deepEqual(R.nest([{ key: 'tip9', tip: { id: 9, text: 'x' } }, GROUPS[3]]).map((g) => g.key), ['tip9', 'pA']);
  assert.deepEqual(R.nest([GROUPS[0], GROUPS[1], GROUPS[3]]).map((g) => [g.key, g.lines.length]), [['me', 3], ['pA', 1]]);
  // Without tips, the groups are as they were; the groups given are not changed.
  assert.deepEqual(R.nest([GROUPS[0], GROUPS[3]]), [GROUPS[0], GROUPS[3]]);
  assert.equal(GROUPS[0].lines.length, 2);
  assert.deepEqual(R.nest(null), []);
});

test('search: every place it is found in the lines, any case, oldest first, in the words as drawn; tips are not searched', () => {
  const nested = R.nest(GROUPS);
  assert.deepEqual(R.findMatches(nested, '20 jan'), [
    { uid: 2, start: 11, end: 17 },
    { uid: 4, start: 0, end: 6 },
    { uid: 4, start: 14, end: 20 },
  ]);
  // Spaces in the line or the search count as one, as the words are drawn one space apart.
  assert.deepEqual(R.findMatches(nested, '  ship   the '), [{ uid: 1, start: 7, end: 15 }]);
  assert.equal(R.words('Can we ship  the small').slice(7, 15), 'ship the');
  assert.deepEqual(R.findMatches(nested, 'version first?'), [{ uid: 1, start: 22, end: 36 }], 'searched for as written, not as a pattern');
  assert.deepEqual(R.findMatches(nested, '.*'), []);
  assert.deepEqual(R.findMatches(nested, '   '), []);
  assert.deepEqual(R.findMatches(nested, 'ask about'), [], "the coach's words are not the transcript's");
  assert.deepEqual(R.findMatches(nested, 'AND THE'), [{ uid: 5, start: 0, end: 7 }], 'words still being said too');
  assert.equal(R.findMatches([{ key: 'me', lines: [{ uid: 9, text: 'a '.repeat(2000) }] }], 'a').length, R.MAX_HITS);
});

test('search steps: the count, next and previous round the ends, and the current match stays put as words arrive', () => {
  const hits = R.findMatches(GROUPS, '20 jan');
  assert.deepEqual(R.keepMatch(hits, { at: 0, key: null }), { at: 0, key: '2:11' });
  assert.deepEqual(R.stepMatch(hits, 0, 1), { at: 1, key: '4:0' });
  assert.deepEqual(R.stepMatch(hits, 2, 1), { at: 0, key: '2:11' }, 'after the last, the first');
  assert.deepEqual(R.stepMatch(hits, 0, -1), { at: 2, key: '4:14' }, 'before the first, the last');
  // A new match before the current one: the current one is still the one it was on.
  const more = [{ uid: 1, start: 0, end: 2 }, ...hits];
  assert.deepEqual(R.keepMatch(more, { at: 1, key: '4:0' }), { at: 2, key: '4:0' });
  assert.deepEqual(R.keepMatch([], { at: 1, key: '4:0' }), { at: -1, key: null });
  assert.deepEqual(R.keepMatch(hits, { at: 9, key: 'gone' }), { at: 2, key: '4:14' }, 'gone: the nearest place');
  assert.equal(R.countText(2, 7, 'jan'), '3/7');
  assert.equal(R.countText(-1, 0, 'jan'), '0/0');
  assert.equal(R.countText(0, 0, '  '), '');
});

test("Copy: the transcript so far as plain text, a paragraph a turn with the speaker's name, without the coach", () => {
  assert.equal(R.copyText(R.nest(GROUPS)), 'You: Can we ship the small version first? Ship it by 20 Jan. Or the week after.\n\nPriya: 20 jan works; 20 JAN it is.\n\nThem: and the\n');
  assert.equal(R.copyText([]), '');
  assert.equal(R.copyText([{ key: 'tip1', tip: TIP }]), '', 'nothing said yet');
  const c = CAP.create();
  CAP.addCaption(c, { src: 'me', text: 'Hello there', final: true }, 1000, 0);
  CAP.addCaption(c, { src: 'them', text: 'Hi', final: true, labelled: true, who: 'A' }, 2000, 1000);
  CAP.addCaption(c, { src: 'them', text: '<b>not markup</b>', final: true, labelled: true, who: 'A' }, 3000, 2000);
  assert.equal(R.copyText(CAP.groups(c, { names: true, people: [{ key: 'A', label: 'Ana' }] })), 'You: Hello there\n\nAna: Hi <b>not markup</b>\n');
  assert.equal(R.copyText(CAP.groups(c, { names: false })), 'You: Hello there\n\nThem: Hi <b>not markup</b>\n');
});

test('the pins list: each pinned line still kept, in the order said, with its time; long lines cut', () => {
  const c = CAP.create();
  CAP.addCaption(c, { src: 'me', text: 'First thing.', final: true, uid: 1, at: 192_400 }, 0);
  CAP.addCaption(c, { src: 'them', text: `A very long line ${'that goes on '.repeat(10)}`, final: true, uid: 2, at: 61_000 }, 0);
  CAP.addCaption(c, { src: 'me', text: 'Not pinned.', final: true, uid: 3, at: 200_000 }, 0);
  CAP.pin(c, 1);
  CAP.pin(c, 2);
  c.pinned.push(99); // a line no longer kept
  const rows = R.pinRows(c);
  assert.deepEqual(rows.map((r) => [r.uid, r.time]), [[2, '1:01'], [1, '3:12']]);
  assert.equal(rows[1].text, 'First thing.');
  assert.equal(Array.from(rows[0].text).length, 60);
  assert.ok(rows[0].text.endsWith('…'));
  CAP.unpin(c, 2);
  assert.deepEqual(R.pinRows(c).map((r) => r.uid), [1]);
});

test('the Coach tab: every tip, newest first, with its time, the question it points to while kept, seen and Nice', () => {
  const c = CAP.create();
  CAP.addCaption(c, { src: 'them', text: 'What is the budget?', final: true, uid: 1, at: 60_000 }, 0);
  CAP.addTip(c, { id: 1, text: 'They asked: what is the budget?', at: 61_000, ref: 1 });
  CAP.addTip(c, { id: 2, text: 'Check in with them.', at: 130_000, ref: 77, nice: true, seen: true });
  assert.deepEqual(R.coachRows(c), [
    { id: 2, time: '2:10', text: 'Check in with them.', ref: null, seen: true, nice: true },
    { id: 1, time: '1:01', text: 'They asked: what is the budget?', ref: 1, seen: false, nice: false },
  ]);
  assert.deepEqual(R.coachRows(CAP.create()), []);
});

test('the notice line: a state always wins; with none, one tip, another each opening; × hides a state until it changes, or ends tips for the window', () => {
  assert.equal(R.noticeView(R.noticeStart(3), null).text, 'Ask below opens Claude or ChatGPT.');
  let n = R.noticeStart(1);
  assert.deepEqual(R.noticeView(n, 'Claude'), { kind: 'tip', text: 'Click a line to pin that moment.' });
  assert.deepEqual(R.noticeView(R.noticeStart(3), 'ChatGPT'), { kind: 'tip', text: 'Ask below opens ChatGPT about this call.' });
  assert.deepEqual(R.noticeView(R.noticeStart(6), 'Claude'), R.noticeView(R.noticeStart(1), 'Claude'), 'round again after the last');
  assert.equal(new Set([1, 2, 3, 4, 5].map((i) => R.noticeView(R.noticeStart(i), 'Claude').text)).size, 5, 'five different tips');
  assert.deepEqual(R.noticeStart(0), R.noticeStart(1));
  // A state wins over the tip, and breathes unless it is "You're muted".
  n = R.noticeNote(n, 'listening');
  assert.deepEqual(R.noticeView(n, 'Claude'), { kind: 'state', note: 'listening', text: 'Listening…', breathe: true });
  n = R.noticeNote(n, 'waiting');
  assert.equal(R.noticeView(n, 'Claude').text, 'Waiting to hear them…');
  n = R.noticeNote(n, 'muted');
  assert.deepEqual(R.noticeView(n, 'Claude'), { kind: 'state', note: 'muted', text: "You're muted", breathe: false });
  assert.equal(R.noticeNote(n, 'muted'), n, 'the same state: nothing changes');
  assert.equal(R.noticeNote(n, 'bogus').note, null, 'a state it does not know is none');
  // × on a state: hidden (no tip in its place) until the state changes; the same state later shows again.
  n = R.noticeDismiss(n, 'Claude');
  assert.equal(R.noticeView(n, 'Claude'), null);
  n = R.noticeNote(n, null);
  assert.equal(R.noticeView(n, 'Claude').kind, 'tip');
  n = R.noticeNote(n, 'muted');
  assert.equal(R.noticeView(n, 'Claude').text, "You're muted", 'muted again: it shows again');
  // × on a tip: no more tips in this window; states still show.
  n = R.noticeDismiss(R.noticeNote(n, null), 'Claude');
  assert.equal(n.tipsOff, true);
  assert.equal(R.noticeView(n, 'Claude'), null);
  assert.equal(R.noticeView(R.noticeNote(n, 'waiting'), 'Claude').kind, 'state');
  assert.equal(R.noticeDismiss(n, 'Claude'), n, 'nothing shown: × does nothing');
});

test('Ask in the popped-out transcript opens the assistant chosen, else offers both', () => {
  const routes = [{ id: 'claude', name: 'Claude', state: 'none' }, { id: 'chatgpt', name: 'ChatGPT', state: 'setup' }];
  assert.deepEqual(R.askWith({ askDefault: 'claude', assistants: routes }), { id: 'claude', name: 'Claude' });
  assert.deepEqual(R.askWith({ askDefault: null, assistants: routes }), { id: null, name: null });
  assert.deepEqual(R.askWith({ askDefault: 'other', assistants: [] }), { id: null, name: null });
  assert.deepEqual(R.askWith(null), { id: null, name: null });
  assert.deepEqual(R.SUGGESTIONS, ['What did I miss?', 'Summarise so far', 'What should I ask next?']);
});

test("the popped-out transcript's one state: a change is merged, and listeners hear only the keys that changed", () => {
  const s = S.create({ notice: R.noticeStart() });
  const heard = [];
  s.on((state, changed) => heard.push([...changed]));
  assert.equal(s.get().tab, 'tx');
  s.set({ tab: 'coach', query: '' });
  s.set({ tab: 'coach' });
  s.set({ query: 'jan', match: { at: 0, key: null } });
  assert.deepEqual(heard, [['tab'], ['query', 'match']]);
  assert.equal(s.get().tab, 'coach');
  assert.equal(s.get().query, 'jan');
});

test('the pill pops the live transcript out only when it is on, and docks only a pop it made', () => {
  const on = { popped: false, captions: true, live: true, forPill: false };
  assert.deepEqual(R.pillPop({ ...on, small: true }), { pop: true, forPill: true });
  assert.deepEqual(R.pillPop({ ...on, small: true, captions: false }), { pop: null, forPill: false }, 'Show Live Transcript off: nothing pops');
  assert.deepEqual(R.pillPop({ ...on, small: true, popped: true }), { pop: null, forPill: false }, 'already popped by the person: theirs');
  assert.deepEqual(R.pillPop({ ...on, small: true, live: false }), { pop: null, forPill: false });
  assert.deepEqual(R.pillPop({ ...on, small: false, popped: true, forPill: true }), { pop: false, forPill: false }, 'full again: docked');
  assert.deepEqual(R.pillPop({ ...on, small: false, popped: true, forPill: false }), { pop: null, forPill: false }, 'moved or popped by the person: stays');
  assert.deepEqual(R.pillPop({ ...on, small: false, popped: false, forPill: true }), { pop: null, forPill: false }, 'docked by the person meanwhile');
});
