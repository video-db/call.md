'use strict';
require('./temp.cjs');

// The summary and Rewrite read VideoDB's REAL generate-text reply. test/fixtures/videodb-generate-text-summary.json is
// one reply to collection.generateText(summaryPrompt(...), 'pro', 'json', { maxTokens: 4000, temperature: 0.2 }) through
// the videodb Node SDK 0.4.3, on a synthetic 10-line transcript. Every string was replaced by text<N>; keys, key order,
// nesting, numbers (the cited line ids) and types are as returned. It is fed here unchanged, never reshaped.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../lib/summary-ai');
const md = require('../lib/export-md');
const store = require('../lib/store');
const appData = require('../lib/app-data');
const { VideoDB } = require('../lib/videodb');
const { Recorder } = require('../lib/recorder');
const { useMeetingsDir } = require('./helpers');

const FIXTURE = path.join(__dirname, 'fixtures', 'videodb-generate-text-summary.json');
const recorded = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const payload = () => JSON.parse(fs.readFileSync(FIXTURE, 'utf8')).reply; // a fresh, untouched copy each time

// Ten synthetic lines, so the reply's cited ids 0 to 9 are real lines, as in the recording.
const LINES = Array.from({ length: 10 }, (_, i) => ({ start: 5 + i * 9, src: i % 2 ? 'them' : 'me', text: `Synthetic line ${i}.` }));
const sources = S.summarySources(LINES);

/**
 * The app's own VideoDB wrapper, over a stand-in SDK whose collection answers with the recorded reply. Nothing reaches
 * the network: connect is a stub, given an explicit unroutable base URL so no test ever relies on the SDK's production
 * default.
 */
const NO_NETWORK = 'https://videodb.invalid';
function vdbReplying(reply) {
  const coll = { generateText: async () => reply };
  const sdk = { connect: ({ baseUrl }) => { assert.equal(baseUrl, NO_NETWORK); return { getCollection: async () => coll }; } };
  return new VideoDB({ sdk, apiKey: 'test', baseUrl: NO_NETWORK, log() {} });
}

test('the recording: one top-level key, output, holding an object (not a JSON string) of cited items', () => {
  assert.deepEqual(Object.keys(recorded.reply), ['output']);
  const out = recorded.reply.output;
  assert.equal(typeof out, 'object');
  assert.deepEqual(Object.keys(out).sort(), ['actionItems', 'decisions', 'keyPoints', 'overview']);
  for (const rows of Object.values(out)) {
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ['source', 'text']);
      assert.ok(Number.isInteger(row.source) && row.source >= 0 && row.source < LINES.length);
      assert.equal(typeof row.text, 'string');
    }
  }
  // VideoDB returned the keys alphabetically, not in the prompt's order: nothing may depend on key order.
  assert.deepEqual(Object.keys(out), ['actionItems', 'decisions', 'keyPoints', 'overview']);
});

test('the real reply, through the app\'s VideoDB wrapper, parses into every section with times from the transcript', async () => {
  const raw = await vdbReplying(payload()).generateText('collection', 'prompt', { model: S.SUMMARY_MODEL, json: true });
  assert.deepEqual(raw, recorded.reply.output, 'the wrapper hands on output, untouched');
  const out = S.parseSummary(raw, sources);
  assert.deepEqual(['overview', 'keyPoints', 'decisions', 'actionItems'].map((k) => out[k].length), [2, 6, 4, 2]);
  const byId = new Map(sources.map((s) => [s.id, s]));
  for (const key of ['overview', 'keyPoints', 'decisions', 'actionItems']) {
    raw[key].forEach((row, i) => {
      assert.equal(out[key][i].text, row.text);
      assert.equal(out[key][i].at, byId.get(row.source).at, 'the time comes from the cited line, never the reply');
      assert.equal(out[key][i].quote, byId.get(row.source).quote);
    });
  }
  assert.equal(out.extra, undefined);
  assert.equal(out.order, undefined, 'alphabetical keys are not an order the person asked for');
  // The same reply as a JSON string (a shape VideoDB may also send) reads the same.
  const asString = await vdbReplying({ output: JSON.stringify(payload().output) }).generateText('collection', 'prompt', { json: true });
  assert.deepEqual(S.parseSummary(asString, sources), out);
});

test('the real reply, unchanged, through Rewrite: it becomes version 2 in summary.json and summary.md', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-recorded-'));
  useMeetingsDir(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '2026-12-10-0900-release';
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  const startedAt = Date.parse('2026-12-10T09:00:00Z');
  const info = { title: 'Release', started_at: new Date(startedAt).toISOString(), duration_sec: 120, status: 'complete', collection_id: 'collection', export: { status: 'ready', player_url: 'https://console.videodb.io/player/test' } };
  store.writeJson(path.join(dir, 'info.json'), info);
  for (const row of sources) store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: startedAt + row.at * 1000, src: row.id % 2 ? 'them' : 'me', start: row.at, end: row.at + 5, text: row.quote });
  store.writeFileAtomic(path.join(dir, 'summary.md'), md.renderSummaryMarkdown({ title: info.title, startedAt, durationSec: 120 }));
  const first = { overview: [{ text: 'First summary.', source: 0 }], decisions: [], actionItems: [] };
  let reply = { output: first };
  const prompts = [];
  const rec = Object.create(Recorder.prototype);
  Object.assign(rec, {
    d: { dataDir: root, getSettings: () => ({ summary: true, review: false, coaching: false }), track() {} },
    summaryJobs: new Map(), summaryRewrites: new Set(), reviewJobs: new Map(),
    client: async () => { const v = vdbReplying(reply); const ask = v.generateText.bind(v); v.generateText = (c, prompt, o) => { prompts.push(prompt); return ask(c, prompt, o); }; return v; },
    log() {}, billingUrl: () => 'https://console.videodb.io', rerenderReview() {},
  });
  await rec.summarizeMeeting(id);
  assert.equal(store.readJson(path.join(dir, 'summary.json')).summary.overview[0].text, 'First summary.');
  reply = payload();
  const r = rec.rewriteSummary(id, { instruction: 'Owners and dates' });
  assert.equal(r.ok, true);
  await r.job;
  assert.match(prompts[1], /for this call only: Owners and dates/);
  const state = store.readJson(path.join(dir, 'summary.json'));
  assert.deepEqual(['overview', 'keyPoints', 'decisions', 'actionItems'].map((k) => state.summary[k].length), [2, 6, 4, 2]);
  const text = fs.readFileSync(path.join(dir, 'summary.md'), 'utf8');
  assert.equal(state.markdown_hash, S.summaryBodyHash(text));
  for (const heading of ['## Overview', '## Key Discussion Points', '## Decisions', '## Action Items']) assert.ok(text.includes(heading), heading);
  assert.ok(text.indexOf('## Key Discussion Points') < text.indexOf('## Decisions') && text.indexOf('## Decisions') < text.indexOf('## Action Items'), 'the usual order, whatever order the keys arrived in');
  assert.equal(appData.summaryVersions(root, id).count, 2);
});

test('a rewrite\'s extra section and order read the same whatever the key order, and from a JSON-string output', async () => {
  // The recorded reply with what a Rewrite may add, keys placed alphabetically as VideoDB returned them.
  const real = payload().output;
  const withRewrite = Object.fromEntries(Object.entries({ ...real, extra: { items: [{ source: 4, text: 'text15' }], title: 'Risks' }, order: ['actionItems', 'extra', 'decisions'] }).sort(([a], [b]) => a.localeCompare(b)));
  assert.deepEqual(Object.keys(withRewrite), ['actionItems', 'decisions', 'extra', 'keyPoints', 'order', 'overview']);
  const reversed = Object.fromEntries(Object.entries(withRewrite).reverse());
  const read = async (output) => S.parseSummary(await vdbReplying({ output }).generateText('collection', 'prompt', { json: true }), sources);
  const out = await read(withRewrite);
  assert.deepEqual(out.extra, { title: 'Risks', items: [{ text: 'text15', at: sources[4].at, quote: sources[4].quote }] });
  assert.deepEqual(out.order, ['actionItems', 'extra', 'decisions', 'keyPoints']);
  assert.deepEqual(await read(reversed), out, 'key order never matters');
  assert.deepEqual(await read(JSON.stringify(withRewrite)), out, 'an output sent as a JSON string reads the same');
  assert.deepEqual(await read(JSON.stringify(reversed)), out);
  // The section order in summary.md comes from "order", never from where the keys sat in the reply.
  const text = S.summaryMarkdown({ title: 'Release', startedAt: 0, durationSec: 120 }, out);
  const at = (h) => text.indexOf(h);
  assert.ok(at('## Action Items') < at('## Risks') && at('## Risks') < at('## Decisions') && at('## Decisions') < at('## Key Discussion Points'));
});
