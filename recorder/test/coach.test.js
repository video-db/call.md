'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeMetrics, NudgeEngine, isQuestion, mutedSpansFrom, tipResolved, unansweredQuestions, words } = require('../lib/coach');

const seg = (src, start, end, text = 'words words words words') => ({ src, start, end, text });
const W = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

test('questions are detected by their question mark', () => {
  assert.equal(isQuestion('What is the price?'), true);
  assert.equal(isQuestion('Is it? I think so.'), true);
  assert.equal(isQuestion('No questions here.'), false);
});

test('metrics cover talk ratio overall and for the last five minutes', () => {
  const segs = [seg('them', 0, 200), seg('me', 300, 600)];
  const m = computeMetrics(segs, 600);
  assert.equal(Math.round(m.talkRatio.me * 100), 60);
  assert.equal(m.window.talkRatioMe, 1);
  assert.equal(m.speechSec.me, 300);
});

test('the longest monologue ends when the other side speaks', () => {
  const segs = [seg('me', 0, 20), seg('me', 21, 40), seg('them', 41, 45), seg('me', 46, 50)];
  const m = computeMetrics(segs, 50);
  assert.equal(m.longestMonologueSec, 40);
  assert.equal(m.currentMonologueSec, 4);
});

test('a question from them with no reply is reported', () => {
  const segs = [seg('them', 10, 14, 'What does pricing look like for teams?'), seg('them', 16, 30, 'Anyway, the roadmap.')];
  const m = computeMetrics(segs, 55);
  assert.equal(m.unanswered.length, 1);
  assert.equal(m.unanswered[0].text, 'What does pricing look like for teams?');
  const answered = computeMetrics([...segs.slice(0, 1), seg('me', 18, 25, 'Sure, it is ten dollars.')], 55);
  assert.equal(answered.unanswered.length, 0);
});

test('a question is judged from the end of their turn, and a later question in the turn replaces it', () => {
  // They asked, kept explaining for half a minute, then you answered: answered.
  const kept = [seg('them', 10, 14, 'How does pricing work?'), seg('them', 15, 45, 'We have ten people and two teams.'), seg('me', 50, 60, 'Per seat, forty dollars.')];
  assert.equal(computeMetrics(kept, 90).unanswered.length, 0);
  // Still talking: too early to judge.
  assert.equal(computeMetrics(kept.slice(0, 2), 50).unanswered.length, 0);
  // One person hands over to another, who asks the real question: only that one counts.
  const handover = [seg('them', 0, 5, 'Sam, did you want to ask about onboarding?'), seg('them', 8, 14, 'What does onboarding look like for ten people?'), seg('them', 15, 20, 'We are busy.')];
  const m = computeMetrics(handover, 60);
  assert.deepEqual(m.unanswered.map((q) => q.text), ['What does onboarding look like for ten people?']);
});

test('nudges respect the two-minute cooldown and do not repeat', () => {
  const engine = new NudgeEngine();
  const talky = [seg('them', 0, 30), seg('me', 31, 290, 'a b c d e f g h i j k l m n o p')];
  const first = engine.evaluate(talky, { now: 1_000_000, nowSec: 300 });
  assert.ok(first);
  assert.ok(['monologue', 'talk_ratio_hard'].includes(first.kind));
  assert.equal(engine.evaluate(talky, { now: 1_000_000 + 60_000, nowSec: 360 }), null);
  const third = engine.evaluate(talky, { now: 1_000_000 + 130_000, nowSec: 430 });
  if (third) assert.notEqual(third.kind, first.kind);
});

test('an unanswered question is the first nudge', () => {
  const engine = new NudgeEngine();
  const segs = [seg('me', 0, 10), seg('them', 11, 15, 'Can you send the security review?'), seg('them', 16, 40, 'Also we need it soon.')];
  const n = engine.evaluate(segs, { now: 5_000_000, nowSec: 60 });
  assert.equal(n.kind, 'unanswered');
  assert.match(n.message, /Can you send the security review\?/);
  assert.equal(n.question, 'Can you send the security review?', 'the question, for the transcript to point back to');
});

test('next steps nudge five minutes before the scheduled end', () => {
  const engine = new NudgeEngine();
  const segs = [seg('them', 0, 60, 'Is that clear?'), seg('me', 61, 120, 'Yes it is. What else?'), seg('them', 121, 1490, 'okay')];
  const n = engine.evaluate(segs, { now: 9_000_000, nowSec: 1500, scheduledEndSec: 1800 });
  assert.equal(n.kind, 'next_steps');
});

test('disabled coaching never nudges', () => {
  const engine = new NudgeEngine();
  assert.equal(engine.evaluate([seg('me', 0, 300)], { now: 1, nowSec: 300, enabled: false }), null);
});

// ------------------------------------------------- pace, mutes and other languages

test('pace is the words you spoke per minute of your own speaking time', () => {
  // You speak 30 s at exactly 150 wpm, then they speak 30 s, ten times over.
  const segs = [];
  for (let i = 0; i < 10; i += 1) segs.push(seg('me', i * 60, i * 60 + 30, W(75)), seg('them', i * 60 + 30, i * 60 + 60, W(60)));
  const m = computeMetrics(segs, 600);
  assert.equal(m.pace, 150, 'their talking time is not your speaking time');
  assert.equal(m.recentPace, 150);
  // Lines with no length have no speaking time to measure, so their words do not inflate it.
  assert.equal(computeMetrics([...segs, seg('me', 601, 601, W(500))], 602).pace, 150);
  // Too little of your speech: no number at all.
  assert.equal(computeMetrics([seg('me', 0, 10, W(40))], 60).pace, 0);
});

test('speaking fast (over 180 words a minute of your own speaking time) gets the pace nudge', () => {
  // A balanced call where you ask questions, but speak at 200 wpm.
  const segs = [];
  for (let s = 0; s < 300; s += 30) segs.push(seg('me', s, s + 15, `${W(49)} right?`), seg('them', s + 15, s + 30, W(30)));
  const n = new NudgeEngine().evaluate(segs, { now: 1e7, nowSec: 300 });
  assert.equal(n && n.kind, 'pace');
  const calm = segs.map((s) => (s.src === 'me' ? { ...s, text: `${W(39)} right?` } : s));
  assert.equal(new NudgeEngine().evaluate(calm, { now: 1e7, nowSec: 300 }), null, '160 wpm is fine');
});

/** Both talk for a minute, then you keep talking while the other side is muted for four minutes. */
function unmutedJustNow() {
  const segs = [seg('them', 2, 30, 'Hello there, thanks for having us today, lets get started.'), seg('me', 31, 59, 'Sure. Let me walk you through the plan for the quarter.')];
  for (let s = 60; s < 300; s += 20) segs.push(seg('me', s, s + 15, 'more words from me in this stretch of the call'));
  return segs;
}

test('right after unmuting, the muted stretch does not count toward talk share', () => {
  const segs = unmutedJustNow();
  const blind = new NudgeEngine().evaluate(segs, { now: 1e7, nowSec: 305 });
  assert.equal(blind.kind, 'talk_ratio_hard', 'without spans the muted stretch looks like all you');
  assert.equal(new NudgeEngine().evaluate(segs, { now: 1e7, nowSec: 305, mutedSpans: [{ from: 60, to: 300 }] }), null);
  // While a side is still muted (or the meeting paused), no rule judges at all.
  assert.equal(new NudgeEngine().evaluate(segs, { now: 1e7, nowSec: 305, mutedSpans: [{ from: 60, to: null }] }), null);
  // The window counts only the time both sides could be heard.
  const m = computeMetrics(segs, 305, { mutedSpans: [{ from: 60, to: 300 }] });
  assert.equal(m.window.audibleSec, 60);
  assert.ok(m.window.talkRatioMe < 0.6, String(m.window.talkRatioMe));
  // Once enough unmuted talk is in, the coach judges again.
  const later = [...segs];
  for (let s = 305; s < 420; s += 20) later.push(seg('me', s, s + 18, 'a long pitch about every feature we have built so far'));
  const n = new NudgeEngine().evaluate(later, { now: 1e7, nowSec: 425, mutedSpans: [{ from: 60, to: 300 }] });
  assert.ok(n && /talk_ratio|monologue/.test(n.kind), JSON.stringify(n));
});

test('a monologue does not run across a muted stretch', () => {
  const segs = [seg('me', 0, 30), seg('me', 31, 60), seg('me', 61, 90)];
  assert.equal(computeMetrics(segs, 90).currentMonologueSec, 90);
  const m = computeMetrics(segs, 90, { mutedSpans: [{ from: 40, to: 50 }] });
  assert.equal(m.currentMonologueSec, 40, 'only the part since the mute ended');
  assert.equal(m.longestMonologueSec, 40);
  assert.equal(m.speechSec.me, 88, 'all speech is still counted as speech');
  assert.equal(m.heardSec.me, 78);
});

test('the few-questions rule counts only the time both sides could be heard', () => {
  // Three minutes of talk with two questions, then a 30-minute pause, then a minute more.
  const segs = [seg('me', 0, 20, 'What brings you here? Who else is on the team?'), seg('me', 21, 25, 'And when?'), seg('them', 26, 170, 'A long story about our team.'), seg('them', 1970, 2030, 'And we are back.')];
  const blind = new NudgeEngine().evaluate(segs, { now: 1e7, nowSec: 2040 });
  assert.equal(blind && blind.kind, 'questions', 'paused time counted as time without questions');
  assert.equal(new NudgeEngine().evaluate(segs, { now: 1e7, nowSec: 2040, mutedSpans: [{ from: 180, to: 1960 }] }), null);
});

test('questions count with any question mark, in any script', () => {
  for (const q of ['見積もりを送っていただけますか？はい。', 'مرحبا، هل يمكنكم سماعي؟', '¿Qué hora es', 'Τι ώρα είναι;', 'Really?!', '"Is that right?"', 'Это правда?']) assert.equal(isQuestion(q), true, q);
  for (const q of ['See example.com/a?b=1 for details.', 'I think so; fine.', 'No questions here.']) assert.equal(isQuestion(q), false, q);
  // The question itself is quoted, in any script.
  const ja = computeMetrics([seg('them', 0, 5, '資料を拝見しました。来週までに見積もりを送っていただけますか？'), seg('them', 6, 10, 'よろしくお願いします。')], 60);
  assert.deepEqual(ja.unanswered.map((q) => q.text), ['来週までに見積もりを送っていただけますか？']);
});

test('words count Chinese and Japanese, which are written without spaces', () => {
  assert.equal(words('hello there - friend'), 3);
  assert.equal(words('来週の木曜日'), 3);
  assert.ok(words('来週の木曜日までに見積もりを送っていただけますか？') >= 10);
});

test('a short "Mm-hmm" from you while they ask is not an answer, but a short answer is', () => {
  const asking = [
    seg('them', 10, 14, 'How would this work with our security review?'),
    seg('me', 14.5, 15, 'Mm-hmm.'),
    seg('them', 15.5, 22, 'Because legal will want to see the data flow.'),
  ];
  assert.deepEqual(computeMetrics(asking, 80).unanswered.map((q) => q.at), [10]);
  const yes = [seg('them', 10, 13, 'Can you send the deck?'), seg('me', 14, 14.6, 'Yes.')];
  assert.equal(computeMetrics(yes, 80).unanswered.length, 0);
  const thanks = [seg('them', 10, 13, 'Can you send the deck?'), seg('me', 14, 14.6, 'Sure.'), seg('them', 15, 16, 'Thanks.')];
  assert.equal(computeMetrics(thanks, 80).unanswered.length, 0, 'a short "Thanks." after it means your line was the answer');
  // Works in any language: judged by length, not by English words.
  const ja = [seg('them', 10, 14, 'セキュリティの審査はどうなりますか？'), seg('me', 14.5, 15, 'はい。'), seg('them', 15.5, 22, '法務がデータの流れを確認したいと言っています。')];
  assert.equal(computeMetrics(ja, 80).unanswered.length, 1);
});

test('a question next to a muted or paused stretch is not judged: the reply may be missing', () => {
  const segs = [seg('them', 10, 14, 'Can you send the security review?'), seg('them', 50, 60, 'Next topic.')];
  assert.equal(unansweredQuestions(segs, 100, 20).length, 1);
  assert.equal(unansweredQuestions(segs, 100, 20, [{ from: 16, to: 40 }]).length, 0);
});

test('muted and paused stretches come from events.jsonl', () => {
  const T0 = 1_000_000;
  const at = (s) => T0 + s * 1000;
  const events = [
    { t: 'started', ts: T0 },
    { t: 'muted', ts: at(60), src: 'them', muted: true },
    { t: 'paused', ts: at(100) },
    { t: 'resumed', ts: at(160) },
    { t: 'muted', ts: at(300), src: 'them', muted: false },
    { t: 'muted', ts: at(400), src: 'me', muted: true },
  ];
  assert.deepEqual(mutedSpansFrom(events, T0), [
    { from: 60, to: 300, kind: 'muted', src: 'them' },
    { from: 100, to: 160, kind: 'paused', src: null },
    { from: 400, to: null, kind: 'muted', src: 'me' },
  ]);
  assert.equal(mutedSpansFrom([...events, { t: 'ended', ts: at(500) }], T0)[2].to, 500);
  const m = computeMetrics([seg('me', 0, 50), seg('them', 50, 59)], 500, { mutedSpans: mutedSpansFrom(events, T0, at(500)) });
  assert.deepEqual(m.mutedSec, { me: 100, them: 240 });
});

test('a tip is acted on when the call does what it asked; kinds with no clear sign never are', () => {
  const tip = (kind) => ({ kind, atSec: 100 });
  const them = seg('them', 104, 110, 'That makes sense, and the review comes first for us.');
  const mmhm = seg('them', 102, 103, 'Mm-hmm.');
  const mine = seg('me', 104, 110, 'On cost: twenty seats come to about four hundred a month.');
  const ask = seg('me', 104, 106, 'What does a good first month look like for you?');
  // Hand it over: they speak, more than a backchannel.
  for (const kind of ['monologue', 'talk_ratio_soft', 'talk_ratio_hard']) {
    assert.equal(tipResolved(tip(kind), [mmhm]), false, `${kind}: Mm-hmm is not handing it over`);
    assert.equal(tipResolved(tip(kind), [mmhm, them]), true, kind);
    assert.equal(tipResolved(tip(kind), [mine]), false, `${kind}: you carrying on is not it`);
  }
  // Circle back to their question: you speak.
  assert.equal(tipResolved(tip('unanswered'), [mine]), true);
  assert.equal(tipResolved(tip('unanswered'), [them, seg('me', 105, 106, 'Sure.')]), false, 'a short word is not the answer');
  // Ask a discovery question: you ask one.
  assert.equal(tipResolved(tip('questions'), [mine]), false);
  assert.equal(tipResolved(tip('questions'), [ask]), true);
  // No clear sign: never.
  for (const kind of ['pace', 'next_steps', 'ai', '']) assert.equal(tipResolved(tip(kind), [them, mine, ask]), false, kind);
});

test('only lines after the tip, and within two minutes of it, count as acting on it', () => {
  const tip = { kind: 'monologue', atSec: 100 };
  assert.equal(tipResolved(tip, [seg('them', 95, 101, 'We already said that the review comes first.')]), false, 'started before the tip');
  assert.equal(tipResolved(tip, [seg('them', 100 + 121, 230, 'Much later, something else entirely.')]), false, 'too long after');
  assert.equal(tipResolved(tip, [seg('them', 100 + 120, 225, 'Right at two minutes, that counts.')]), true);
  assert.equal(tipResolved({ kind: 'monologue' }, [seg('them', 104, 110, 'No time on the tip.')]), false);
});
