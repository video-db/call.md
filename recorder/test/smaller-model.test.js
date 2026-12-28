'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AuthenticationError, InvalidRequestError, VideodbError } = require('videodb');
const S = require('../lib/summary-ai');
const SP = require('../lib/speakers');
const credits = require('../lib/credits');
const md = require('../lib/export-md');
const store = require('../lib/store');
const { Recorder } = require('../lib/recorder');
const { useMeetingsDir } = require('./helpers');

const reply = { overview: [{ text: 'The team agreed on Friday.', source: 0 }] };
const review = { headline: 'Good call.', summary: 'Clear and short.' };
/** VideoDB's answer to a free account that asks for the larger model: at once with a 403, or while waiting, without a status. */
const body = (model = 'pro') => ({
  success: false, error_code: 'feature_requires_pro', min_topup: 7,
  message: `The '${model}' model is available once you add credits (from $7). On the free plan, use 'basic' or 'mini': https://console.example/billing`,
  data: { feature: 'model', model, allowed_models: ['basic', 'mini'], billing_url: 'https://console.example/billing' },
});
const refusedAtOnce = () => new InvalidRequestError({ status: 403, statusText: 'FORBIDDEN', data: body() });
const refusedWaiting = () => new VideodbError(body().message, undefined, { code: 'feature_requires_pro', data: body() });

function fixture(t, answer) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-smaller-'));
  useMeetingsDir(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = { summary: true, review: true, coaching: false };
  const asked = [];
  const logged = [];
  const rec = Object.create(Recorder.prototype);
  const client = { apiKey: 'first', generateText: async (_, prompt, options) => { asked.push(options.model); return answer(options, asked.length, prompt); } };
  Object.assign(rec, {
    d: { dataDir: root, getSettings: () => settings, auth: { status: () => ({ signedIn: true }) }, ui: { state() {} } },
    summaryJobs: new Map(), reviewJobs: new Map(), resumedWriting: new Set(), resumeQueue: Promise.resolve(), pendingRecordings: new Map(),
    client: async () => client, log: (...a) => logged.push(a), billingUrl: () => 'https://console.example', rerenderReview() {}, renderReview: () => null, publish() {},
    paths: { state: path.join(root, 'state.json'), meetings: root },
    delivery: { summary: () => null, finishing: () => false, startHeld: () => false, holdsUpdate: () => false },
  });
  const call = (id) => {
    const dir = path.join(root, id);
    fs.mkdirSync(dir);
    const at = Date.parse('2026-12-10T09:00:00Z');
    store.writeJson(path.join(dir, 'info.json'), { title: 'Release', started_at: new Date(at).toISOString(), ended_at: new Date(at + 60000).toISOString(), duration_sec: 60, status: 'complete', collection_id: 'collection', export: { status: 'ready', player_url: 'https://console.example/player' } });
    store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: at + 3000, src: 'me', start: 3, end: 8, text: 'We agreed to ship Friday.' });
    store.writeFileAtomic(path.join(dir, 'summary.md'), md.renderSummaryMarkdown({ title: 'Release', startedAt: at, durationSec: 60 }));
    return { id, dir, summary: () => store.readJson(path.join(dir, 'summary.json')), coach: () => store.readJson(path.join(dir, 'coach.json')) };
  };
  return { rec, settings, asked, logged, call, client };
}

const onlySmaller = (refusal, text = reply) => ({ model }) => {
  if (model === 'pro') throw refusal();
  return text;
};

for (const [how, refusal] of [['at once', refusedAtOnce], ['while waiting', refusedWaiting]]) {
  test(`a free account's summary comes from the smaller model when the larger one is refused ${how}`, async t => {
    const ctx = fixture(t, onlySmaller(refusal));
    const call = ctx.call('2026-12-10-0900-one');
    await ctx.rec.summarizeMeeting(call.id);
    assert.deepEqual(ctx.asked, ['pro', 'basic']);
    const { status, model, plan, min_topup, engine, summary } = call.summary();
    assert.deepEqual({ status, model, plan, min_topup, engine }, { status: 'ready', model: 'basic', plan: 'free', min_topup: 7, engine: 'videodb' });
    assert.equal(summary.overview[0].at, 3, 'the same source check as any summary');
    assert.match(fs.readFileSync(path.join(call.dir, 'summary.md'), 'utf8'), /The team agreed on Friday\./);
  });
}

test('the coach review does the same, and a refusal is remembered from one text to the next', async t => {
  const ctx = fixture(t, ({ model }, _, prompt) => {
    if (model === 'pro') throw refusedAtOnce();
    return /coach/i.test(prompt) ? review : reply;
  });
  const call = ctx.call('2026-12-10-0900-one');
  await ctx.rec.coachReview(call.id);
  assert.equal(call.coach().status, 'ready');
  assert.equal(call.coach().model, 'basic');
  await ctx.rec.summarizeMeeting(call.id);
  assert.deepEqual(ctx.asked, ['pro', 'basic', 'basic'], 'the larger model is not asked again');
  assert.equal(call.summary().plan, 'free');
});

test('a paid account keeps the larger model, with nothing about a plan saved', async t => {
  const ctx = fixture(t, () => reply);
  const call = ctx.call('2026-12-10-0900-one');
  await ctx.rec.summarizeMeeting(call.id);
  assert.deepEqual(ctx.asked, ['pro']);
  assert.equal(call.summary().model, 'pro');
  assert.equal('plan' in call.summary() || 'min_topup' in call.summary(), false);
});

test('a model VideoDB does not know falls back too, without calling the account free', async t => {
  const ctx = fixture(t, onlySmaller(() => new VideodbError('Invalid model tier: pro')));
  const call = ctx.call('2026-12-10-0900-one');
  await ctx.rec.summarizeMeeting(call.id);
  assert.equal(call.summary().model, 'basic');
  assert.equal('plan' in call.summary(), false);
});

test('no other failure asks the smaller model', async t => {
  const http = (status, message, extra = {}) => new InvalidRequestError({ status, statusText: message, data: { success: false, message, ...extra } });
  for (const [what, error, reason] of [
    ['no credit left', http(402, 'Insufficient credit balance'), 'credits'],
    ['a rate limit', http(429, 'Too many requests'), 'error'],
    ['a deleted collection', http(403, 'Collection not found in your account'), 'error'],
    ['a paid-only feature that is not the model', http(403, 'Deep search is available once you upgrade', { error_code: 'feature_requires_pro', data: { feature: 'deep_search' } }), 'error'],
    ['a lost connection', new VideodbError('Request failed: socket hang up'), 'error'],
  ]) {
    const ctx = fixture(t, () => { throw error; });
    const call = ctx.call('2026-12-10-0900-one');
    await ctx.rec.summarizeMeeting(call.id);
    assert.deepEqual(ctx.asked, ['pro'], what);
    assert.equal(call.summary().reason, reason, what);
    assert.equal(ctx.rec.refusedModel(), null, what);
  }
});

test('a smaller-model reply without transcript references fails, and Try again then writes it', async t => {
  let text = { overview: [{ text: 'Uncited.', source: 40 }] };
  const ctx = fixture(t, ({ model }) => { if (model === 'pro') throw refusedAtOnce(); return text; });
  const call = ctx.call('2026-12-10-0900-one');
  await ctx.rec.summarizeMeeting(call.id);
  assert.equal(call.summary().status, 'failed');
  assert.equal(S.hasSummaryPlaceholder(fs.readFileSync(path.join(call.dir, 'summary.md'), 'utf8')), true);
  text = reply;
  await ctx.rec.summarizeMeeting(call.id);
  assert.equal(call.summary().status, 'ready');
});

test('a call that failed earlier, when the refusal was read as missing credit, gets its summary from Try again', async t => {
  const ctx = fixture(t, onlySmaller(refusedAtOnce));
  const call = ctx.call('2026-12-10-0900-one');
  store.writeJson(path.join(call.dir, 'summary.json'), { status: 'failed', at: 1, reason: 'credits', message: 'Not enough VideoDB credits to write the summary.' });
  await ctx.rec.summarizeMeeting(call.id);
  assert.equal(call.summary().status, 'ready');
});

test('when the smaller model is refused as well, the summary fails and does not blame the credit', async t => {
  const ctx = fixture(t, () => { throw refusedAtOnce(); });
  const call = ctx.call('2026-12-10-0900-one');
  await ctx.rec.summarizeMeeting(call.id);
  assert.deepEqual(ctx.asked, ['pro', 'basic'], 'once each');
  assert.deepEqual([call.summary().status, call.summary().reason], ['failed', 'error']);
});

test('a larger balance, another account or ten minutes brings the larger model back', async t => {
  let paid = false;
  const ctx = fixture(t, ({ model }) => { if (model === 'pro' && !paid) throw refusedAtOnce(); return reply; });
  let n = 0;
  const next = async () => {
    const call = ctx.call(`2026-12-10-0900-${++n}`);
    ctx.asked.length = 0;
    await ctx.rec.summarizeMeeting(call.id);
    return ctx.asked.join();
  };
  ctx.rec.noteBalance({ credit_balance: 4 });
  assert.equal(await next(), 'pro,basic');
  ctx.rec.noteBalance({ credit_balance: 3.9 });
  assert.equal(await next(), 'basic', 'spending is no reason to ask again');
  paid = true;
  ctx.rec.noteBalance({ credit_balance: 10.9 });
  assert.equal(await next(), 'pro', 'credit was added');

  paid = false;
  assert.equal(await next(), 'pro,basic');
  ctx.rec.forgetCredits(false);
  assert.equal(await next(), 'pro,basic', 'signed out, or in as someone else');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
  assert.equal(await next(), 'pro,basic', 'ten minutes later');
});

test('a refusal that arrives after the account changed is not held against the new account', async t => {
  const ctx = fixture(t, ({ model }) => {
    if (model !== 'pro') return reply;
    ctx.rec.forgetCredits(false);
    throw refusedAtOnce();
  });
  await ctx.rec.summarizeMeeting(ctx.call('2026-12-10-0900-one').id);
  assert.equal(ctx.rec.refusedModel(), null);
});

test('Summaries turned off, or Quit, between the two requests sends nothing more', async t => {
  for (const [change, reason] of [[ctx => { ctx.settings.summary = false; }, 'disabled'], [ctx => { ctx.rec.quitting = true; }, 'interrupted']]) {
    const ctx = fixture(t, () => { change(ctx); throw refusedAtOnce(); });
    const call = ctx.call('2026-12-10-0900-one');
    await ctx.rec.summarizeMeeting(call.id);
    assert.deepEqual(ctx.asked, ['pro']);
    assert.equal(call.summary().reason, reason);
  }
});

test('speaker names: the refusal ends the asking for that call, and the smaller model is never asked', async t => {
  const ctx = fixture(t, () => { throw refusedAtOnce(); });
  const shouldAsk = t.mock.method(SP, 'shouldAsk', () => true);
  t.mock.method(SP, 'namingPrompt', () => 'names');
  const people = { asks: 0 };
  ctx.rec.vdbCall = (_, fn) => fn();
  assert.equal(ctx.rec.maybeNameSpeakers({ people, segments: [], vdb: ctx.client, collectionId: 'c' }, 1), true);
  await people.job;
  assert.deepEqual(ctx.asked, ['pro']);
  shouldAsk.mock.restore();
  assert.equal(people.asks, SP.NAME_MAX_ASKS);
});

test('the refusal is told by its code, never as missing credit', () => {
  for (const error of [refusedAtOnce(), refusedWaiting()]) {
    assert.deepEqual(credits.asModelRefusal(error), { free: true, minTopup: 7 });
    assert.equal(credits.asInsufficientCredit(error), null);
  }
  assert.equal(credits.asModelRefusal(null), null);
  assert.equal(credits.asModelRefusal(new Error('Not enough credits')), null);
});

/** The sign-in is renewed once: the first token is refused from then on, and the new one works unless `never`. */
function renewed(ctx, { never = false } = {}) {
  const used = [];
  const answer = ctx.client.generateText;
  const make = (apiKey) => ({
    apiKey,
    generateText: async (...a) => {
      used.push(apiKey);
      if (apiKey === 'first' || never) throw new AuthenticationError('Token expired', { status: 401 });
      return answer(...a);
    },
  });
  ctx.rec.client = async () => make('first');
  ctx.rec.newClient = make;
  ctx.rec.d.auth.credential = async ({ used: old }) => (old === 'first' ? 'second' : 'third');
  return used;
}

test('a sign-in renewed while a summary or a review is written: once more with the new token', async t => {
  for (const [job, file, text] of [['summarizeMeeting', 'summary', reply], ['coachReview', 'coach', review]]) {
    const ctx = fixture(t, () => text);
    const used = renewed(ctx);
    const call = ctx.call('2026-12-10-0900-one');
    await ctx.rec[job](call.id);
    assert.deepEqual(used, ['first', 'second']);
    assert.deepEqual([call[file]().status, call[file]().model], ['ready', 'pro']);
  }
});

test('a second refused sign-in ends it, with Try again as before', async t => {
  const ctx = fixture(t, () => reply);
  const used = renewed(ctx, { never: true });
  const call = ctx.call('2026-12-10-0900-one');
  await ctx.rec.summarizeMeeting(call.id);
  assert.deepEqual(used, ['first', 'second'], 'never a third request');
  assert.deepEqual([call.summary().status, call.summary().reason], ['failed', 'error']);
});

test('a free account whose sign-in is renewed: the smaller model is asked with the new token', async t => {
  const ctx = fixture(t, onlySmaller(refusedAtOnce));
  const used = renewed(ctx);
  const call = ctx.call('2026-12-10-0900-one');
  await ctx.rec.summarizeMeeting(call.id);
  assert.deepEqual(used, ['first', 'second', 'second']);
  assert.equal(call.summary().model, 'basic');
});

test('Quit while the sign-in is renewed sends nothing more', async t => {
  const ctx = fixture(t, () => reply);
  const used = renewed(ctx);
  ctx.rec.d.auth.credential = async () => { ctx.rec.quitting = true; return 'second'; };
  const call = ctx.call('2026-12-10-0900-one');
  await ctx.rec.summarizeMeeting(call.id);
  assert.deepEqual(used, ['first']);
  assert.equal(call.summary().reason, 'interrupted');
});

test('signed in as someone else meanwhile: the call is not sent to that account', async t => {
  const ctx = fixture(t, () => reply);
  const used = renewed(ctx);
  ctx.rec.d.auth.credential = async () => { ctx.rec.forgetCredits(false); return 'someone else'; };
  const call = ctx.call('2026-12-10-0900-one');
  await ctx.rec.summarizeMeeting(call.id);
  assert.deepEqual(used, ['first']);
  assert.equal(call.summary().status, 'failed');
});
