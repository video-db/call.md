'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { InvalidRequestError, JobTimeoutError, VideodbError, connect } = require('videodb');
const credits = require('../lib/credits');
const md = require('../lib/export-md');
const store = require('../lib/store');
const { Recorder } = require('../lib/recorder');
const { atLaunch, useMeetingsDir } = require('./helpers');

const ID = '2026-12-10-0900-one';
const EMPTY = 'Failed to generate text response';
const BROKEN = 'Failed to generate text.';
const reply = { overview: [{ text: 'The team agreed on Friday.', source: 0 }] };
/** A failed text as the SDK passes it on: VideoDB's body, with a code or a status only when the body has one. */
const said = (message, extra = {}) => {
  const data = { success: false, message, ...extra };
  return new VideodbError(message, undefined, { code: extra.error_code, data });
};
const refused = () => said("The 'pro' model is available once you add credits.", { error_code: 'feature_requires_pro', data: { feature: 'model' } });
const until = async (what) => { for (let i = 0; i < 1000 && !what(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(what()); };

/** One finished call. answer(n, model, client) stands in for VideoDB's nth reply; wait is the pause before the second try. */
function fixture(t, answer, { wait = 20 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-retry-'));
  useMeetingsDir(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = { summary: true, review: true, coaching: false };
  const asked = [], logged = [], tracked = [];
  const rec = Object.create(Recorder.prototype);
  const client = { apiKey: 'first', generateText: async (_, prompt, { model }) => { asked.push(model); return answer(asked.length, model); } };
  Object.assign(rec, {
    t: { summaryRetryMs: wait },
    d: { dataDir: root, getSettings: () => settings, auth: { status: () => ({ signedIn: true }) }, ui: { state() {} }, track: (name, props) => tracked.push([name, props.status]) },
    summaryJobs: new Map(), reviewJobs: new Map(), resumedWriting: new Set(), resumeQueue: Promise.resolve(), pendingRecordings: new Map(),
    client: async () => client, log: (level, msg, fields) => logged.push([msg, fields]), billingUrl: () => 'https://console.example', rerenderReview() {}, renderReview: () => null, publish() {},
    paths: { state: path.join(root, 'state.json'), meetings: root },
    delivery: { summary: () => null, finishing: () => false, startHeld: () => false, holdsUpdate: () => false },
  });
  atLaunch(rec);
  const dir = path.join(root, ID);
  fs.mkdirSync(dir);
  const at = Date.parse('2026-12-10T09:00:00Z');
  store.writeJson(path.join(dir, 'info.json'), { title: 'Release', started_at: new Date(at).toISOString(), ended_at: new Date(at + 60000).toISOString(), duration_sec: 60, status: 'complete', collection_id: 'collection', export: { status: 'ready', player_url: 'https://console.example/player' } });
  store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: at + 3000, src: 'me', start: 3, end: 8, text: 'We agreed to ship Friday.' });
  store.writeFileAtomic(path.join(dir, 'summary.md'), md.renderSummaryMarkdown({ title: 'Release', startedAt: at, durationSec: 60 }));
  const lines = (msg) => logged.filter(([m]) => m === msg).map(([, fields]) => fields);
  return { rec, settings, asked, logged, tracked, client, dir, lines, summary: () => store.readJson(path.join(dir, 'summary.json')), write: () => rec.summarizeMeeting(ID) };
}

for (const [what, error, cause] of [
  ['the model answered with nothing', () => said(EMPTY), 'empty answer'],
  ['the model broke off', () => said(BROKEN), 'broke off'],
  ['VideoDB names it with a code', () => said('Something else.', { error_code: 'operation_failed' }), 'operation_failed'],
]) {
  test(`${what}: the summary is asked for once more and written`, async t => {
    const ctx = fixture(t, (n) => { if (n === 1) throw error(); return reply; });
    await ctx.write();
    assert.deepEqual(ctx.asked, ['pro', 'pro']);
    assert.equal(ctx.summary().status, 'ready');
    assert.deepEqual(ctx.lines('summary tried again'), [{ meetingId: ID, cause }]);
    assert.deepEqual(ctx.lines('summary failed'), []);
    assert.deepEqual(ctx.tracked, [['callmd_summary_finished', 'ready']], 'the first failure is no outcome of its own');
  });

  test(`${what} twice: it fails as before, and is not asked a third time`, async t => {
    const ctx = fixture(t, () => { throw error(); });
    await ctx.write();
    assert.equal(ctx.asked.length, 2);
    const { status, reason, message } = ctx.summary();
    assert.deepEqual({ status, reason, message }, { status: 'failed', reason: 'error', message: 'The summary could not be written.' });
    assert.deepEqual(ctx.lines('summary failed'), [{ meetingId: ID, reason: 'error', cause }]);
    assert.deepEqual(ctx.tracked, [['callmd_summary_finished', 'failed']]);
    await ctx.write(); // Try again, by the person: a new summary, with its own second try
    assert.equal(ctx.asked.length, 4);
  });
}

test('no request for a summary has a length limit: the first, the second try, and the one to the smaller model', async t => {
  const limits = [];
  const ctx = fixture(t, (n) => { if (n === 1) throw said(EMPTY); if (n === 2) throw refused(); return reply; });
  const { generateText } = ctx.client;
  ctx.client.generateText = (collection, prompt, options) => { limits.push('maxTokens' in options ? options.maxTokens : 'none'); return generateText(collection, prompt, options); };
  await ctx.write();
  assert.deepEqual(ctx.asked, ['pro', 'pro', 'basic']);
  assert.deepEqual(limits, ['none', 'none', 'none']);
  assert.equal(ctx.summary().status, 'ready');
});

test('no other failure is tried again, and the log says which it was without its sentence', async t => {
  const status = (code, message) => new InvalidRequestError({ status: code, statusText: message, data: { success: false, message } });
  for (const [what, error, cause, reason = 'error'] of [
    ['no credit left', status(402, 'Insufficient credit balance'), 'other', 'credits'],
    ['a rate limit', status(429, 'Too many requests'), 'other'],
    ['one of the two sentences, with a status', status(500, BROKEN), 'other'],
    ['one of the two sentences, with another code', said(EMPTY, { error_code: 'low_quota' }), 'low_quota'],
    ['a code that is no code', said(EMPTY, { error_code: 'We agreed to ship Friday' }), 'other'],
    ['a prompt VideoDB could not read', said('Prompt is missing: We agreed to ship Friday'), 'other'],
    ['a sentence with more in it', said(`${BROKEN} We agreed to ship Friday`), 'other'],
    ['no internet', new VideodbError('Request failed: getaddrinfo ENOTFOUND'), 'offline'],
    ['no answer in time, by the SDK', new JobTimeoutError('Polling timed out', {}), 'timeout'],
    ['no answer in time, by the app', Object.assign(new Error('The summary took longer than 180 s.'), { code: 'timeout' }), 'timeout'],
    ['something else', new Error('We agreed to ship Friday'), 'other'],
  ]) {
    const ctx = fixture(t, () => { throw error; });
    await ctx.write();
    assert.equal(ctx.asked.length, 1, what);
    assert.deepEqual(ctx.lines('summary failed'), [{ meetingId: ID, reason, cause }], what);
    assert.equal(ctx.summary().reason, reason, what);
    assert.doesNotMatch(JSON.stringify(ctx.logged), /ship Friday|Failed to generate|credit balance/, what);
  }
});

test('a reply without a usable summary is not asked for again', async t => {
  const ctx = fixture(t, () => ({ overview: [{ text: 'Uncited.', source: 40 }] }));
  await ctx.write();
  assert.equal(ctx.asked.length, 1);
  assert.deepEqual(ctx.lines('summary failed'), [{ meetingId: ID, reason: 'error', cause: 'unusable reply' }]);
});

test('the second try fails in another way: that is the cause in the log', async t => {
  const ctx = fixture(t, (n) => { throw n === 1 ? said(EMPTY) : new VideodbError('Request failed: socket hang up'); });
  await ctx.write();
  assert.equal(ctx.asked.length, 2);
  assert.equal(ctx.lines('summary failed')[0].cause, 'offline');
});

test('a free account: the second try asks the larger model first again, then the smaller one', async t => {
  const ctx = fixture(t, (n, model) => { if (model === 'pro') throw refused(); if (n === 2) throw said(EMPTY); return reply; });
  await ctx.write();
  assert.deepEqual(ctx.asked, ['pro', 'basic', 'pro', 'basic']);
  assert.deepEqual([ctx.summary().status, ctx.summary().model, ctx.summary().plan], ['ready', 'basic', 'free']);
});

test('the person\'s own Claude Code could not write it, and VideoDB\'s first try fails: once more, still marked as a fallback', async t => {
  const ctx = fixture(t, (n) => { if (n === 1) throw said(BROKEN); return reply; });
  ctx.settings.summary_engine = 'claude';
  let own = 0;
  ctx.rec.d.claudeText = async () => { own += 1; return { ok: false, reason: 'limit' }; };
  await ctx.write();
  assert.deepEqual([own, ctx.asked.length], [1, 2], 'only VideoDB is asked twice');
  const { status, engine, fell_back_from, fallback_reason } = ctx.summary();
  assert.deepEqual({ status, engine, fell_back_from, fallback_reason }, { status: 'ready', engine: 'videodb', fell_back_from: 'claude', fallback_reason: 'limit' });
});

/** The first try has failed and the wait before the second one runs; what() happens then. */
async function meanwhile(t, what) {
  const ctx = fixture(t, () => { throw said(EMPTY); }, { wait: 60_000 }); // only an early end finishes the test in time
  const job = ctx.write();
  await until(() => ctx.asked.length === 1);
  await new Promise((r) => setTimeout(r, 30));
  await what(ctx, job);
  await job;
  assert.equal(ctx.asked.length, 1, 'nothing more is sent');
  assert.deepEqual(ctx.lines('summary tried again'), []);
  return ctx;
}

test('Quit during the wait ends it at once', { timeout: 30_000 }, async t => {
  const ctx = await meanwhile(t, ({ rec }) => { rec.quitting = true; });
  assert.equal(ctx.summary().reason, 'interrupted');
});

test('Summaries turned off during the wait: nothing more is sent', { timeout: 30_000 }, async t => {
  const ctx = await meanwhile(t, ({ settings }) => { settings.summary = false; });
  assert.deepEqual([ctx.summary().status, ctx.summary().reason], ['skipped', 'disabled']);
});

test('the call is deleted during the wait: nothing more is sent, and nothing is written in its place', { timeout: 30_000 }, async t => {
  const ctx = await meanwhile(t, ({ dir }) => fs.rmSync(dir, { recursive: true }));
  assert.equal(fs.existsSync(ctx.dir), false);
  assert.deepEqual(ctx.tracked, []);
});

test('the call is opened during the wait: it says the summary is being written, and no other try starts beside it', async t => {
  const ctx = fixture(t, (n) => { if (n === 1) throw said(EMPTY); return reply; }, { wait: 300 });
  const job = ctx.write();
  await until(() => ctx.asked.length === 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ctx.summary().status, 'pending');
  ctx.rec.startSummary(ID, { retryOnly: true });
  assert.equal(ctx.rec.summaryJobs.get(ID), job);
  assert.equal(ctx.write(), job);
  await job;
  assert.equal(ctx.asked.length, 2);
  assert.equal(ctx.summary().status, 'ready');
});

test('signed in as someone else during the wait: the call is not sent to that account', async t => {
  const ctx = fixture(t, () => { throw said(EMPTY); }, { wait: 300 });
  const job = ctx.write();
  await until(() => ctx.asked.length === 1);
  ctx.rec.forgetCredits(false);
  await job;
  assert.equal(ctx.asked.length, 1);
  assert.equal(ctx.summary().status, 'failed');
});

test('the two sentences are known as the SDK really passes them on, at once or after waiting', async t => {
  let failure, waiting;
  const sent = [];
  const server = http.createServer((req, res) => {
    sent.push(`${req.method} ${req.url.replace(/\/$/, '')}`);
    const out = `http://127.0.0.1:${server.address().port}/out`;
    const answer = req.url === '/out' ? { status: 'done', response: failure }
      : req.method !== 'POST' ? { success: true, data: { id: 'c', name: 'Calls' } }
        : waiting ? { success: true, status: 'processing', request_type: 'sync', data: { output_url: out } } : failure;
    res.setHeader('content-type', 'application/json');
    req.resume().on('end', () => res.end(JSON.stringify(answer)));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const conn = connect({ apiKey: 'test', baseUrl: `http://127.0.0.1:${server.address().port}` });
  for (waiting of [false, true]) {
    for (const [message, cause] of [[EMPTY, 'empty answer'], [BROKEN, 'broke off']]) {
      failure = { success: false, message };
      sent.length = 0;
      const collection = await conn.getCollection('c');
      const error = await collection.generateText('Hello', 'pro', 'json').then(() => null, (e) => e);
      assert.equal(sent.at(-1), waiting ? 'GET /out' : 'POST /collection/c/generate/text');
      assert.deepEqual(credits.textFailure(error), { cause, again: true }, `${message} ${waiting}`);
    }
  }
});
