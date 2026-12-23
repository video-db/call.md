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
    d: { dataDir: root, auth: { status: () => ({ signedIn: true }) }, ui: { state() {} }, getSettings: () => ({ summary: true, review: false, coaching: false }), track() {} },
    pendingRecordings: new Map(), paths: { state: path.join(root, 'state.json'), meetings: root }, delivery: { summary: () => null },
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
  const read = async (output, rewrite = true) => S.parseSummary(await vdbReplying({ output }).generateText('collection', 'prompt', { json: true }), sources, { rewrite });
  const out = await read(withRewrite);
  assert.deepEqual(out.extra, { title: 'Risks', items: [{ text: 'text15', at: sources[4].at, quote: sources[4].quote }] });
  assert.deepEqual(out.order, ['actionItems', 'extra', 'decisions', 'keyPoints']);
  assert.deepEqual(await read(reversed), out, 'key order never matters');
  assert.deepEqual(await read(JSON.stringify(withRewrite)), out, 'an output sent as a JSON string reads the same');
  assert.deepEqual(await read(JSON.stringify(reversed)), out);
  const automatic = await read(withRewrite, false);
  assert.equal(automatic.extra, undefined, 'an automatic summary ignores extra');
  assert.equal(automatic.order, undefined, 'and order');
  // The section order in summary.md comes from "order", never from where the keys sat in the reply.
  const text = S.summaryMarkdown({ title: 'Release', startedAt: 0, durationSec: 120 }, out);
  const at = (h) => text.indexOf(h);
  assert.ok(at('## Action Items') < at('## Risks') && at('## Risks') < at('## Decisions') && at('## Decisions') < at('## Key Discussion Points'));
});

// The REAL reply to the Rewrite prompt (test/fixtures/videodb-generate-text-rewrite.json): recorded with the dev key
// through the videodb Node SDK 0.4.3 on a synthetic 8-line call (its sources are in the file), ids and urls redacted,
// text as returned. Its extra section is one object, and its order leaves out the overview.
const real = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'videodb-generate-text-rewrite.json'), 'utf8'));
const realReply = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'videodb-generate-text-rewrite.json'), 'utf8')).rewrite;

test('the real Rewrite reply: output is an object with one extra object and an order without the overview', () => {
  const out = real.rewrite.output;
  assert.deepEqual(Object.keys(real.rewrite), ['output']);
  assert.deepEqual(Object.keys(out).sort(), ['actionItems', 'decisions', 'extra', 'keyPoints', 'order', 'overview']);
  assert.equal(Array.isArray(out.extra), false);
  assert.deepEqual(Object.keys(out.extra).sort(), ['items', 'title']);
  assert.deepEqual(out.order, ['actionItems', 'extra', 'decisions', 'keyPoints']);
  assert.equal(out.order.includes('overview'), false);
});

test('the real Rewrite reply, unchanged through the wrapper, keeps its extra section and order; the overview still leads', async () => {
  const raw = await vdbReplying(realReply()).generateText('collection', 'prompt', { model: S.SUMMARY_MODEL, json: true });
  const out = S.parseSummary(raw, real.sources, { rewrite: true });
  assert.equal(out.extra.title, 'Risks');
  assert.equal(out.extra.items.length, real.rewrite.output.extra.items.length);
  for (const item of out.extra.items) assert.ok(real.sources.some((s) => s.at === item.at && s.quote === item.quote), 'cited to a real line');
  assert.deepEqual(out.order, ['actionItems', 'extra', 'decisions', 'keyPoints']);
  const text = S.summaryMarkdown({ title: 'Onboarding launch', startedAt: 0, durationSec: 100 }, out);
  const at = (h) => text.indexOf(h);
  assert.ok(at('## Overview') >= 0 && at('## Overview') < at('## Action Items'), 'the overview is never part of the order and always comes first');
  assert.ok(at('## Action Items') < at('## Risks') && at('## Risks') < at('## Decisions') && at('## Decisions') < at('## Key Discussion Points'));
  // A section the order leaves out still shows, after the ones it lists.
  const partial = S.parseSummary({ ...raw, order: ['extra'] }, real.sources, { rewrite: true });
  assert.deepEqual(partial.order, ['extra', 'keyPoints', 'decisions', 'actionItems']);
  const partialText = S.summaryMarkdown({ title: 'x', startedAt: 0, durationSec: 1 }, partial);
  for (const h of ['## Overview', '## Risks', '## Key Discussion Points', '## Decisions', '## Action Items']) assert.ok(partialText.includes(h), h);
  // An automatic summary reading the same reply ignores both.
  const automatic = S.parseSummary(raw, real.sources);
  assert.equal(automatic.extra, undefined);
  assert.equal(automatic.order, undefined);
  // The real automatic reply recorded alongside reads too.
  assert.ok(S.parseSummary(await vdbReplying(real.automatic).generateText('collection', 'prompt', { json: true }), real.sources).overview.length >= 1);
});

test('the real Rewrite reply, unchanged, through rewriteSummary: summary.json and summary.md follow its sections', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-recorded-'));
  useMeetingsDir(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '2026-12-10-0900-launch';
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  const startedAt = Date.parse('2026-12-10T09:00:00Z');
  store.writeJson(path.join(dir, 'info.json'), { title: 'Onboarding launch', started_at: new Date(startedAt).toISOString(), duration_sec: 100, status: 'complete', collection_id: 'collection', export: { status: 'ready', player_url: 'https://console.videodb.io/player/test' } });
  for (const row of real.sources) store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: startedAt + row.at * 1000, src: row.speaker === 'You' ? 'me' : 'them', start: row.at, end: row.at + 5, text: row.quote });
  store.writeFileAtomic(path.join(dir, 'summary.md'), md.renderSummaryMarkdown({ title: 'Onboarding launch', startedAt, durationSec: 100 }));
  let reply = real.automatic;
  const rec = Object.create(Recorder.prototype);
  Object.assign(rec, {
    d: { dataDir: root, auth: { status: () => ({ signedIn: true }) }, ui: { state() {} }, getSettings: () => ({ summary: true, review: false, coaching: false }), track() {} },
    pendingRecordings: new Map(), paths: { state: path.join(root, 'state.json'), meetings: root }, delivery: { summary: () => null },
    summaryJobs: new Map(), summaryRewrites: new Set(), reviewJobs: new Map(),
    client: async () => vdbReplying(reply), log() {}, billingUrl: () => 'https://console.videodb.io', rerenderReview() {},
  });
  await rec.summarizeMeeting(id);
  assert.equal(store.readJson(path.join(dir, 'summary.json')).summary.extra, undefined);
  reply = realReply();
  await rec.rewriteSummary(id, { instruction: 'Add risks. Put action items first. Owners and dates.' }).job;
  const state = store.readJson(path.join(dir, 'summary.json'));
  assert.equal(state.summary.extra.title, 'Risks');
  assert.deepEqual(state.summary.order, ['actionItems', 'extra', 'decisions', 'keyPoints']);
  const text = fs.readFileSync(path.join(dir, 'summary.md'), 'utf8');
  assert.equal(state.markdown_hash, S.summaryBodyHash(text));
  assert.ok(text.indexOf('## Overview') < text.indexOf('## Action Items') && text.indexOf('## Action Items') < text.indexOf('## Risks'));
  assert.equal(appData.summaryVersions(root, id).count, 2);
});

test('the real reply\'s exact order, ["actionItems","extra","decisions","keyPoints"]: the overview it leaves out still leads, and names the app doesn\'t know are ignored', async () => {
  const exact = ['actionItems', 'extra', 'decisions', 'keyPoints'];
  assert.deepEqual(real.rewrite.output.order, exact, 'the recorded value');
  const raw = await vdbReplying(realReply()).generateText('collection', 'prompt', { json: true });
  const out = S.parseSummary(raw, real.sources, { rewrite: true });
  assert.deepEqual(out.order, exact);
  assert.ok(out.overview.length > 0, 'the overview the order leaves out is still there');
  const text = S.summaryMarkdown({ title: 'x', startedAt: 0, durationSec: 1 }, out);
  const headings = text.match(/^## .+$/gm);
  assert.deepEqual(headings, ['## Overview', '## Action Items', '## Risks', '## Decisions', '## Key Discussion Points']);
  // Unknown names and "overview" itself are dropped; every known section still shows, unlisted ones after the listed.
  const odd = S.parseSummary({ ...raw, order: ['risks', 'extra', 'overview', 42, null, 'summary', 'decisions'] }, real.sources, { rewrite: true });
  assert.deepEqual(odd.order, ['extra', 'decisions', 'keyPoints', 'actionItems']);
  assert.deepEqual(S.summaryMarkdown({ title: 'x', startedAt: 0, durationSec: 1 }, odd).match(/^## .+$/gm), ['## Overview', '## Risks', '## Decisions', '## Key Discussion Points', '## Action Items']);
  // An order naming only unknown sections is the usual order.
  assert.equal(S.parseSummary({ ...raw, extra: undefined, order: ['risks'] }, real.sources, { rewrite: true }).order, undefined);
});
