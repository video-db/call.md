'use strict';

// The connect card (lib/connect-card.js): which assistant, its words, and the two unasked offers.

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../lib/connect-card');

const DAY = 24 * 60 * 60 * 1000;

test('which assistant the card opens on: the one asked for, else the default, else the choice even with a single app installed', () => {
  assert.equal(C.cardAssistant({ asked: 'chatgpt', saved: { default: 'claude' } }), 'chatgpt');
  assert.equal(C.cardAssistant({ saved: { default: 'chatgpt' }, installed: ['claude'] }), 'chatgpt');
  assert.equal(C.cardAssistant({ installed: ['claude'] }), null);
  assert.equal(C.cardAssistant({ installed: ['chatgpt'] }), null);
  assert.equal(C.cardAssistant({ installed: ['claude', 'chatgpt'] }), null, 'both: the choice');
  assert.equal(C.cardAssistant({ installed: [] }), null, 'neither: the choice');
  assert.equal(C.cardAssistant(), null);
  assert.equal(C.cardAssistant({ asked: 'codex', saved: { default: 'bogus' }, installed: ['bogus'] }), null);
});

test('the card in steps: the title, Open, the account, I\'ve done it and Not now; what needs explaining is in its ⓘ', () => {
  const v = C.cardView({ card: { id: 'claude', topic: 'call' }, email: 'alex@example.com' });
  assert.deepEqual(v, {
    step: 'steps',
    id: 'claude',
    title: 'Ask about this call in Claude',
    steps: [
      { n: 1, title: "Open Claude's connector page", action: { id: 'open', label: 'Open' }, done: false },
      { n: 2, title: 'Connect VideoDB as alex@example.com' },
      { n: 3, title: 'Come back here', action: { id: 'done', label: "I've done it" } },
    ],
    info: "Opens in your browser. Use the same Claude account as your app.\nFree plans hold a limited number of connectors. On Team or Enterprise your admin may need to add VideoDB.",
    notNow: 'Not now',
    nudge: null,
  });
  const gpt = C.cardView({ card: { id: 'chatgpt', topic: 'calls', opened: true }, email: '' });
  assert.equal(gpt.title, 'Ask about your calls in ChatGPT');
  assert.equal(gpt.steps[0].done, true, 'Open was clicked: step 1 is ticked, and Open stays');
  assert.equal(gpt.steps[0].action.label, 'Open');
  assert.equal(gpt.steps[1].title, 'Connect VideoDB with your VideoDB account', 'no email: the account in words');
  assert.match(gpt.info, /Use the same ChatGPT account as your app\.\nNeeds a ChatGPT plan that allows apps\./);
});

test('the choice first, Claude recommended; I\'ve done it brings Try it; no card, no view', () => {
  assert.deepEqual(C.cardView({ card: { id: null, topic: 'call' } }), {
    step: 'choice',
    title: 'Ask about this call in Claude or ChatGPT',
    choices: [{ id: 'claude', label: 'Claude · recommended' }, { id: 'chatgpt', label: 'ChatGPT' }],
    notNow: 'Not now',
  });
  assert.deepEqual(C.cardView({ card: { id: 'claude', done: true, topic: 'call' } }), { step: 'done', id: 'claude', title: 'Claude is set up', tryIt: 'Try it' });
  assert.equal(C.cardView({ card: null }), null);
  assert.equal(C.cardView(), null);
});

test('"Claude works best in its app. Get Claude" only on Claude\'s card, when asked for', () => {
  const nudge = { url: 'https://claude.ai/download' };
  assert.deepEqual(C.cardView({ card: { id: 'claude' }, nudge }).nudge, { text: 'Claude works best in its app.', label: 'Get Claude', url: 'https://claude.ai/download' });
  assert.equal(C.cardView({ card: { id: 'chatgpt' }, nudge }).nudge, null);
  assert.equal(C.cardView({ card: { id: 'claude' }, nudge: {} }).nudge, null);
});

test('the words: no "Done", "Added", "Open again" or "finish connecting there", and nothing empty, in any step', () => {
  const views = [
    C.cardView({ card: { id: null } }),
    C.cardView({ card: { id: 'claude' } }),
    C.cardView({ card: { id: 'chatgpt', opened: true }, nudge: { url: 'x' } }),
    C.cardView({ card: { id: 'claude', done: true } }),
  ];
  const words = JSON.stringify(views);
  assert.doesNotMatch(words, /"Done"|Added|Open again|finish connecting|undefined|null"|;/);
  assert.doesNotMatch(words, /""/, 'no empty words');
});

test('the unasked offers: the first Saved card, then one tip at least three days later; never more, never once set up', () => {
  const now = Date.parse('2026-12-12T10:00:00Z');
  assert.deepEqual(C.savedCardAsk({ signedIn: true, saved: {} }), { id: null, label: 'Ask', offer: true }, 'the first Saved card: an offer');
  assert.deepEqual(C.savedCardAsk({ signedIn: true, saved: { default: 'chatgpt', asked: { count: 1, last: now } } }), { id: 'chatgpt', label: 'Ask ChatGPT', offer: false }, 'later Saved cards keep Ask, without counting');
  assert.equal(C.savedCardAsk({ signedIn: true, saved: { default: 'claude' }, setUp: true }), null, 'set up: just Open');
  assert.equal(C.savedCardAsk({ signedIn: false, saved: {} }), null, 'signed out: nothing');
  const first = C.offered(undefined, now);
  assert.deepEqual(first, { count: 1, last: now });
  assert.equal(C.connectTipDue({ asked: first, now: now + 2 * DAY }), false, 'too soon');
  assert.equal(C.connectTipDue({ asked: first, now: now + C.TIP_AFTER_MS }), true, 'a few days later');
  assert.equal(C.connectTipDue({ asked: first, now: now + 9 * DAY, setUp: true }), false);
  const second = C.offered(first, now + 4 * DAY);
  assert.deepEqual(second, { count: 2, last: now + 4 * DAY });
  assert.equal(C.connectTipDue({ asked: second, now: now + 30 * DAY }), false, 'two offers: no more');
  assert.equal(C.connectTipDue({ asked: { count: 0, last: 0 }, now }), false, 'never before the Saved card');
  assert.deepEqual(C.offered({ count: 2, last: 1 }, now), { count: 2, last: now }, 'never past two');
});

test('after Skip, the first Saved card still has Ask and uses the last offer', () => {
  const saved = { setup_offered: true, asked: C.offered(null, 100) };
  assert.deepEqual(C.savedCardAsk({ signedIn: true, saved }), { id: null, label: 'Ask', offer: true });
  saved.asked = C.offered(saved.asked, 200);
  assert.equal(saved.asked.count, 2);
  assert.equal(C.savedCardAsk({ signedIn: true, saved }).offer, false);
  assert.equal(C.connectTipDue({ asked: saved.asked, now: 7 * DAY }), false);
});

test('the offers saved before 2.0.10 carry over, and broken values are cleaned', () => {
  assert.deepEqual(C.cleanAsked(undefined), { count: 0, last: 0 });
  assert.deepEqual(C.cleanAsked({ count: 7, last: -1 }), { count: 2, last: 0 });
  assert.deepEqual(C.cleanAsked({ count: 'x', last: 'y' }), { count: 0, last: 0 });
  assert.deepEqual(C.cleanAsked(null, { connect: { asked: 1 } }), { count: 1, last: 0 });
  assert.deepEqual(C.cleanAsked(null, { offered: true }), { count: 1, last: 0 });
  assert.deepEqual(C.cleanAsked(null, { connect: { asked: 2 }, offered: true }), { count: 2, last: 0 });
  assert.deepEqual(C.cleanAsked(null, { connect: { opened: true } }), { count: 2, last: 0 });
  assert.deepEqual(C.cleanAsked([], { connect: 'junk' }), { count: 0, last: 0 });
});
