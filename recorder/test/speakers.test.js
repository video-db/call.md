'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const SP = require('../lib/speakers');
const T = require('../lib/transcript');
const { transcriptOptions } = require('../lib/languages');

// Three voices in English: Ada says her own name, Dana (B) thanks Priya, Priya (C) answers "Okay Dana".
const CALL = [
  { src: 'them', who: '1A', text: 'Hi everyone, Ada here. Friday works. I will talk to the design team today.', start: 1, end: 6 },
  { src: 'them', who: '1B', text: 'Thanks Priya, the budget plan is almost ready, but the marketing number is not final yet.', start: 7, end: 12 },
  { src: 'them', who: '1C', text: 'Okay Dana, can we close it by Friday? I need to reply to the client.', start: 13, end: 17 },
  { src: 'me', text: 'Sounds good to me.', start: 18, end: 19 },
];

function peopleOf(segments) {
  const people = SP.create();
  for (const s of segments) if (s.who) SP.see(people, s.who);
  return people;
}

test('options: pro on both sides, labels on the other side only; standard where pro has no support; names off asks for none', () => {
  assert.deepEqual(transcriptOptions('me', undefined), { languageCode: undefined, model: 'pro', speakerLabels: false });
  assert.deepEqual(transcriptOptions('them', undefined), { languageCode: undefined, model: 'pro', speakerLabels: true });
  assert.deepEqual(transcriptOptions('them', 'hi'), { languageCode: 'hi', model: 'pro', speakerLabels: true });
  assert.deepEqual(transcriptOptions('them', 'pl'), { languageCode: 'pl', model: undefined, speakerLabels: false }, 'standard cannot label Polish');
  assert.deepEqual(transcriptOptions('them', 'en', { names: false }), { languageCode: 'en', model: 'pro', speakerLabels: false });
  assert.deepEqual(transcriptOptions('them', 'en', { drop: { model: true } }), { languageCode: 'en', model: undefined, speakerLabels: true }, 'standard labels English');
  assert.deepEqual(transcriptOptions('them', 'en', { drop: { labels: true } }), { languageCode: 'en', model: 'pro', speakerLabels: false });
});

test('a final line from the other side keeps its speaker letter; partial lines and your microphone have none', () => {
  const msg = (data) => ({ channel: 'transcript', data: { start: 1795651800.12, end: 1795651802.48, is_final: true, ...data } });
  assert.equal(T.transcriptEventFromMessage(msg({ text: 'Buenas noches.', speaker: 'A' }), 'them').spk, 'A');
  assert.equal(T.transcriptEventFromMessage(msg({ text: 'Hello.', speaker: 'A' }), 'me').spk, undefined);
  assert.equal(T.transcriptEventFromMessage(msg({ text: 'Hello.', speaker: '<b>' }), 'them').spk, undefined);
  assert.equal(T.transcriptEventFromMessage(msg({ text: 'Hel', is_final: false, speaker: 'A' }), 'them'), null);
  const segs = T.segmentsFrom([{ t: 'started', started_at: new Date(1000).toISOString() }, { t: 'transcript', src: 'them', who: '2B', text: 'Hi.', start: 2000, end: 3000 }]);
  assert.equal(segs[0].who, '2B');
});

test('people are a run and a letter; they show as Speaker A until named, each in a shade, the same name keeps its shade across runs', () => {
  const people = SP.create();
  assert.equal(SP.keyOf(1, 'A'), '1A');
  assert.equal(SP.keyOf(0, 'A'), null);
  assert.equal(SP.see(people, '1A'), true);
  assert.equal(SP.see(people, '1A'), false);
  SP.see(people, '1B');
  SP.see(people, '2A');
  assert.equal(SP.displayName(people, '1B'), 'Speaker B');
  assert.deepEqual([SP.shadeOf(people, '1A'), SP.shadeOf(people, '1B'), SP.shadeOf(people, '2A')], [0, 1, 2]);
  SP.rename(people, '1A', 'Priya');
  SP.rename(people, '2A', 'priya');
  assert.equal(SP.shadeOf(people, '2A'), SP.shadeOf(people, '1A'), 'Priya after a pause keeps her shade');
  assert.equal(SP.rename(people, '1B', '12345'), null, 'not a name');
  assert.equal(SP.rename(people, '9Z', 'Ann'), null, 'nobody by that key');
});

test('the model is asked only while someone is unnamed, new lines came in and 45 s passed; at most 20 times', () => {
  const people = peopleOf(CALL);
  assert.equal(SP.shouldAsk(people, { now: 100_000, segments: CALL }), true);
  people.lastAskAt = 100_000;
  people.linesAtAsk = CALL.length;
  assert.equal(SP.shouldAsk(people, { now: 120_000, segments: CALL }), false, 'too soon');
  assert.equal(SP.shouldAsk(people, { now: 200_000, segments: CALL }), false, 'nothing new');
  const more = [...CALL, { src: 'them', who: '1A', text: 'One more thing.', start: 20, end: 21 }];
  assert.equal(SP.shouldAsk(people, { now: 200_000, segments: more }), true);
  assert.equal(SP.shouldAsk(people, { now: 200_000, segments: more, on: false }), false, 'names off');
  for (const k of ['1A', '1B', '1C']) SP.rename(people, k, `P${k}`);
  assert.equal(SP.shouldAsk(people, { now: 300_000, segments: [...more, { src: 'me', text: 'x', start: 30, end: 31 }] }), false, 'everyone named');
});

test('the prompt names each speaker by run and letter, says who You is, lists the invite and asks only about the unnamed', () => {
  const people = peopleOf(CALL);
  SP.rename(people, '1A', 'Ada');
  const prompt = SP.namingPrompt({ people, segments: CALL, title: 'Budget sync', attendees: ['Priya Shah', 'Dana Kim'], myNames: ['sam'] });
  assert.match(prompt, /Speaker 1B: Thanks Priya/);
  assert.match(prompt, /You: Sounds good to me\./);
  assert.match(prompt, /People invited: Priya Shah, Dana Kim\./);
  assert.match(prompt, /Already known: Speaker 1A is Ada\./);
  assert.match(prompt, /Name only these speakers: Speaker 1B, Speaker 1C\./);
  assert.match(prompt, /never give it to a speaker/);
});

test('names from the model apply only when sure, quoted from the call, not yours, and one per person in a run', () => {
  const people = peopleOf(CALL);
  const reply = {
    names: [
      { speaker: '1A', name: 'Ada', quote: 'Ada here', sure: 'high' },
      { speaker: '1B', name: 'Dana', quote: 'Okay Dana', sure: 'high' },
      { speaker: '1C', name: 'Priya', quote: 'thanks Priya!', sure: 'high' },
    ],
  };
  const picks = SP.parseNames(JSON.stringify(reply), { people, segments: CALL, myNames: ['sam'] });
  assert.deepEqual(picks.map((p) => [p.key, p.name]), [['1A', 'Ada'], ['1B', 'Dana'], ['1C', 'Priya']], 'quotes match without case or punctuation');
  // Not sure, a quote that is not in the call, the user's own name, a speaker not asked about, a name taken in the run.
  const bad = {
    names: [
      { speaker: '1A', name: 'Ada', quote: 'Ada here', sure: 'low' },
      { speaker: '1B', name: 'Dana', quote: 'my name is Dana', sure: 'high' },
      { speaker: '1C', name: 'Sam', quote: 'Okay Dana', sure: 'high' },
      { speaker: '3Z', name: 'Zed', quote: 'Okay Dana', sure: 'high' },
    ],
  };
  assert.deepEqual(SP.parseNames(bad, { people, segments: CALL, myNames: ['sam'] }), []);
  SP.rename(people, '1B', 'Dana');
  assert.deepEqual(SP.parseNames({ names: [{ speaker: '1C', name: 'Dana', quote: 'Okay Dana', sure: 'high' }] }, { people, segments: CALL }), [], 'Dana is taken in run 1');
  assert.deepEqual(SP.parseNames('not json', { people, segments: CALL }), []);
  assert.deepEqual(SP.parseNames('```json\n{"names": []}\n```', { people, segments: CALL }), []);
});

test('the model never overwrites a name, and your name wins in the saved events', () => {
  const people = peopleOf(CALL);
  SP.rename(people, '1A', 'Ada V');
  assert.deepEqual(SP.applyNames(people, [{ key: '1A', name: 'Ada', quote: 'Ada here' }]), []);
  const events = [
    { t: 'transcript', src: 'them', who: '1A', text: 'x' },
    { t: 'speaker', who: '1A', name: 'Priya', by: 'ai', quote: 'thanks Priya' },
    { t: 'speaker', who: '1A', name: 'Priyanka', by: 'you' },
    { t: 'speaker', who: '1A', name: 'Ana', by: 'ai', quote: 'x' },
    { t: 'transcript', src: 'them', who: '2B', text: 'y' },
  ];
  const back = SP.fromEvents(events);
  assert.deepEqual(SP.view(back).map((p) => [p.key, p.label, p.by]), [['1A', 'Priyanka', 'you'], ['2B', 'Speaker B', null]]);
});

test("the user's own name comes from their sign-in email", () => {
  assert.deepEqual(SP.myNamesFrom('sam.lee@example.com'), ['sam lee']);
  assert.deepEqual(SP.myNamesFrom('alex@example.com'), ['alex']);
  assert.deepEqual(SP.myNamesFrom(null), []);
});
