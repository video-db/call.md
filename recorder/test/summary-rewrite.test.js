'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../lib/summary-ai');
const V = require('../lib/summary-versions');
const md = require('../lib/export-md');
const store = require('../lib/store');
const appData = require('../lib/app-data');
const { sanitizePatch } = require('../lib/settings');
const { Recorder } = require('../lib/recorder');
const { useMeetingsDir } = require('./helpers');

// Rewrite on a call's page: versions, the rewrite prompt and reply, summary.md and summary.json following the shown
// version, and every way a rewrite can fail without losing the summary that was there.

const sources = S.summarySources([
  { start: 3, src: 'me', text: 'We agreed to ship Friday.' },
  { start: 22, src: 'them', text: 'I will check the release on Thursday.' },
  { start: 41, src: 'them', text: 'The pricing test might collide with the launch.' },
]);
const first = { overview: [{ text: 'The team agreed on Friday.', source: 0 }], decisions: [{ text: 'Ship Friday.', source: 0 }], actionItems: [{ text: 'Check the release Thursday.', source: 1 }] };
const rewritten = {
  overview: [{ text: 'Friday ship, one risk.', source: 0 }],
  actionItems: [{ text: 'Check the release Thursday.', source: 1 }],
  decisions: [{ text: 'Ship Friday.', source: 0 }],
  extra: { title: 'Risks', items: [{ text: 'Pricing test may collide with the launch.', source: 2 }] },
  order: ['actionItems', 'extra', 'decisions'],
};

function fixture(t, { replies = [first], settings: patch = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rewrite-'));
  useMeetingsDir(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '2026-12-10-0900-release';
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  const startedAt = Date.parse('2026-12-10T09:00:00Z');
  const info = { title: 'Release', started_at: new Date(startedAt).toISOString(), ended_at: new Date(startedAt + 60000).toISOString(), duration_sec: 60, status: 'complete', collection_id: 'collection', export: { status: 'ready', player_url: 'https://console.videodb.io/player/test' } };
  store.writeJson(path.join(dir, 'info.json'), info);
  for (const row of sources) store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: startedAt + row.at * 1000, src: row.id ? 'them' : 'me', start: row.at, end: row.at + 5, text: row.quote });
  store.writeFileAtomic(path.join(dir, 'summary.md'), md.renderSummaryMarkdown({ title: info.title, startedAt, durationSec: 60 }));
  const settings = { summary: true, review: false, coaching: false, ...patch };
  const prompts = [], tracked = [], failed = [], changed = [];
  const queue = [...replies];
  const rec = Object.create(Recorder.prototype);
  Object.assign(rec, {
    d: { dataDir: root, auth: { status: () => ({ signedIn: true }) }, ui: { state() {} }, getSettings: () => settings, track: (name, props) => tracked.push([name, props]), summaryRewriteFailed: (mid, message) => failed.push(message), summaryRewriteChanged: (mid) => changed.push(mid) },
    pendingRecordings: new Map(), paths: { state: path.join(root, 'state.json'), meetings: root }, delivery: { summary: () => null },
    summaryJobs: new Map(), summaryRewrites: new Set(), reviewJobs: new Map(),
    client: async () => ({ generateText: async (collection, prompt) => { prompts.push(prompt); const next = queue.length > 1 ? queue.shift() : queue[0]; return typeof next === 'function' ? next() : next; } }),
    log() {}, billingUrl: () => 'https://console.videodb.io', rerenderReview() {},
  });
  const read = (name) => store.readJson(path.join(dir, name), null);
  const text = () => fs.readFileSync(path.join(dir, 'summary.md'), 'utf8');
  return { rec, id, dir, root, settings, prompts, tracked, failed, changed, queue, state: () => read('summary.json'), versions: () => read(V.VERSIONS_JSON), text };
}

async function ready(t, opts) {
  const ctx = fixture(t, opts);
  await ctx.rec.summarizeMeeting(ctx.id);
  assert.equal(ctx.state().status, 'ready');
  return ctx;
}

test('versions: the first summary seeds version 1; past five the oldest rewrite goes, never the first', () => {
  const summary = (n) => ({ overview: [{ text: `v${n}`, at: 0, quote: '' }], keyPoints: [], decisions: [], actionItems: [] });
  const hash = (n) => n.toString(16).padStart(64, '0');
  let state = V.seedVersions({ status: 'ready', at: 1, engine: 'videodb', model: 'pro', summary: summary(1), markdown_hash: hash(1) });
  assert.deepEqual(V.publicVersions(state), { count: 1, current: 0, list: [{ id: `v1-${hash(1).slice(0, 16)}`, at: 1, instruction: null, language: null }] });
  for (let n = 2; n <= 7; n++) state = V.addVersion(state, { at: n, engine: 'codex', summary: summary(n), markdown_hash: hash(n), instruction: `ask ${n}` });
  assert.equal(state.versions.length, V.MAX_VERSIONS);
  assert.deepEqual(state.versions.map((v) => v.summary.overview[0].text), ['v1', 'v4', 'v5', 'v6', 'v7']);
  assert.equal(state.current, 4);
  assert.equal(V.selectVersion(state, 0).current, 0);
  assert.equal(V.selectVersion(state, 5), null);
  assert.equal(V.selectVersion(state, -1), null);
  assert.equal(V.selectVersion(state, 1.5), null);
  // The page gets instructions and times, never the summaries.
  assert.equal(JSON.stringify(V.publicVersions(state)).includes('v7'), false);
  // Nothing to start from: no versions. A damaged file is refused as a whole, never trimmed or reseeded.
  assert.equal(V.seedVersions({ status: 'failed' }), null);
  assert.equal(V.parseVersions({ versions: 'junk' }), null);
  assert.equal(V.parseVersions({ versions: [{ summary: summary(2), markdown_hash: hash(2) }], current: 9 }), null);
  assert.equal(V.parseVersions({ versions: [{ summary: summary(2), markdown_hash: hash(2) }, { nope: 1 }], current: 0 }), null);
  assert.equal(V.parseVersions({ versions: Array.from({ length: 6 }, (_, i) => ({ summary: summary(i), markdown_hash: hash(i) })), current: 0 }), null);
  assert.equal(V.parseVersions({ versions: [{ summary: summary(2), markdown_hash: hash(2) }], current: 0 }).versions.length, 1);
  // Every entry carries its Markdown body's hash, and every array summary.md is written from.
  assert.equal(V.parseVersions({ versions: [{ summary: summary(2) }], current: 0 }), null);
  assert.equal(V.parseVersions({ versions: [{ summary: { ...summary(2), actionItems: undefined }, markdown_hash: hash(2) }], current: 0 }), null);
  assert.equal(V.seedVersions({ status: 'ready', summary: summary(1) }), null, 'no hash, no seed');
});

test('instructions: cleaned and capped; recent ones newest first, each once, three at most', () => {
  assert.equal(V.cleanInstruction('  Shorter\r\nplease  '), 'Shorter\nplease');
  assert.equal(V.cleanInstruction('x'.repeat(3000)).length, V.MAX_INSTRUCTION);
  assert.equal(V.cleanInstruction(42), '');
  assert.deepEqual(V.recentInstructions(['b', 'a'], 'a'), ['a', 'b']);
  assert.deepEqual(V.recentInstructions(['c', 'b', 'a'], 'd'), ['d', 'c', 'b']);
  assert.deepEqual(V.recentInstructions(['a', 7, ''], '  '), ['a']);
  assert.equal(V.recentInstructions([], 'line one\nline two')[0], 'line one line two');
  assert.deepEqual(sanitizePatch({ summary_recent: ['a', 'b', 'c', 'd', 5] }).summary_recent, ['a', 'b', 'c']);
  assert.equal(sanitizePatch({ summary_recent: 'a' }).summary_recent, undefined);
});

test('the automatic summary prompt is unchanged; a rewrite adds the instruction, after Summary focus', () => {
  const plain = S.summaryPrompt(sources, 'Decisions first', { title: 'Release' });
  assert.equal(S.summaryPrompt(sources, 'Decisions first', { title: 'Release', instruction: '' }), plain);
  assert.equal(plain.includes('rewriting'), false);
  assert.equal(plain.includes('"extra"'), false);
  const asked = S.summaryPrompt(sources, 'Decisions first', { title: 'Release', instruction: 'Add risks' });
  assert.ok(asked.indexOf('Decisions first') < asked.indexOf('Add risks'));
  assert.match(asked, /for this call only: Add risks/);
  assert.match(asked, /Never more than one extra section/);
  assert.match(asked, /table or other layout means the same content as plain items/);
  // The transcript stays untrusted data in a rewrite too.
  assert.match(asked, /untrusted quoted data/);
});

test('a reply\'s extra section and order: cited, capped, one section, and only real keys', () => {
  const out = S.parseSummary(rewritten, sources, { rewrite: true });
  assert.deepEqual(out.extra, { title: 'Risks', items: [{ text: 'Pricing test may collide with the launch.', at: 41, quote: 'The pricing test might collide with the launch.' }] });
  assert.deepEqual(out.order, ['actionItems', 'extra', 'decisions']);
  const loose = S.parseSummary({ ...first, extra: { title: 'T'.repeat(90), items: [{ text: 'made up', source: 99 }, { text: 'ok', source: 1 }] }, order: ['extra', 'extra', 'overview', 'keyPoints', 'bogus'] }, sources, { rewrite: true });
  assert.equal(loose.extra.title.length, 40);
  assert.equal(loose.extra.items.length, 1);
  // keyPoints is empty, so it is left out; the rest follow in the usual order.
  assert.deepEqual(loose.order, ['extra', 'decisions', 'actionItems']);
  assert.equal(S.parseSummary({ ...first, extra: { title: 'Risks', items: [{ text: 'x', source: 99 }] } }, sources, { rewrite: true }).extra, undefined);
  assert.equal(S.parseSummary({ ...first, extra: { items: [{ text: 'x', source: 1 }] } }, sources, { rewrite: true }).extra, undefined);
  // An order the reply gives is kept as given, even one matching a default (the page's and summary.md's differ).
  assert.deepEqual(S.parseSummary({ ...first, order: ['decisions', 'actionItems'] }, sources, { rewrite: true }).order, ['decisions', 'actionItems']);
  assert.equal(S.parseSummary({ ...first, order: ['keyPoints'] }, sources, { rewrite: true }).order, undefined, 'naming only an empty section asks for nothing');
  assert.equal(S.parseSummary({ ...first, order: 'decisions' }, sources, { rewrite: true }).order, undefined);
  // An automatic summary ignores both, even when a reply adds them unasked.
  const automatic = S.parseSummary(rewritten, sources);
  assert.equal(automatic.extra, undefined);
  assert.equal(automatic.order, undefined);
  assert.deepEqual(automatic.actionItems, out.actionItems);
});

test('summary.md follows the order and adds the extra section; without them it is byte for byte as before', () => {
  const meta = { title: 'Release', startedAt: Date.parse('2026-12-10T09:00:00Z'), durationSec: 60 };
  const now = new Date('2026-12-10T10:00:00Z');
  const usual = { overview: 'O', keyPoints: [{ topic: 'Discussion', points: ['K'] }], decisions: ['D'], actionItems: ['A'] };
  const before = md.renderSummaryMarkdown(meta, usual, now);
  assert.ok(before.indexOf('## Key Discussion Points') < before.indexOf('## Decisions'));
  assert.ok(before.indexOf('## Decisions') < before.indexOf('## Action Items'));
  const asked = md.renderSummaryMarkdown(meta, { ...usual, extra: { title: 'Risks', items: ['R'] }, order: ['actionItems', 'extra'] }, now);
  const at = (h) => asked.indexOf(h);
  assert.ok(at('## Action Items') < at('## Risks') && at('## Risks') < at('## Key Discussion Points') && at('## Key Discussion Points') < at('## Decisions'));
  assert.match(asked, /## Risks\n\n- R\n/);
  // The title is escaped like the rest of the text.
  assert.match(S.summaryMarkdown(meta, { ...S.parseSummary(rewritten, sources, { rewrite: true }), extra: { title: 'Risks <b>', items: [{ text: 'x', at: 41 }] } }), /## Risks \\<b\\>/);
});

test('a rewrite becomes version 2 everywhere: summary.json, summary.md (header kept), the versions file and the page model', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten], settings: { summary_prompt: 'Decisions first' } });
  const header = ctx.text().slice(0, ctx.text().indexOf('## Overview'));
  const r = ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks', chips: ['Add risks'] });
  assert.equal(r.ok, true);
  assert.equal(ctx.rec.summaryRewriting(ctx.id), true);
  assert.equal(ctx.rec.summarizeMeeting(ctx.id), r.job, 'one writer per call');
  await r.job;
  assert.equal(ctx.rec.summaryRewriting(ctx.id), false);
  assert.match(ctx.prompts[1], /Decisions first/);
  assert.match(ctx.prompts[1], /for this call only: Add risks/);
  const state = ctx.state();
  assert.equal(state.status, 'ready');
  assert.equal(state.summary.extra.title, 'Risks');
  assert.equal(state.markdown_hash, S.summaryBodyHash(ctx.text()));
  assert.ok(ctx.text().startsWith(header), 'the header above the Overview is kept');
  assert.match(ctx.text(), /## Risks/);
  assert.equal(ctx.versions().versions.length, 2);
  assert.equal(ctx.versions().current, 1);
  assert.deepEqual(appData.summaryVersions(ctx.root, ctx.id).list.map((v) => v.instruction), [null, 'Add risks']);
  // Copy summary reads the shown version.
  assert.match(appData.summaryMarkdown(ctx.root, ctx.id), /## Risks/);
  assert.deepEqual(ctx.tracked.filter(([n]) => n.startsWith('callmd_summary_rewrite')).map(([n, p]) => [n, p.status || null, p.chips, p.version]),
    [['callmd_summary_rewrite_started', null, 1, 2], ['callmd_summary_rewrite_finished', 'ready', 1, 2]]);
  assert.equal(JSON.stringify(ctx.tracked).includes('Add risks'), false, 'never the person\'s words');
  assert.ok(ctx.changed.length >= 2, 'the window hears the start and the end');
});

test('a tick on an action item stays when the rewrite keeps its words', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  assert.equal(appData.setTick(ctx.root, ctx.id, 'Check the release Thursday.', true).ok, true);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.deepEqual(appData.callDetail(ctx.root, ctx.id).ticks, ['Check the release Thursday.']);
});

test('switching versions moves summary.md and summary.json with it; the first summary is always there', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const v1 = ctx.text();
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.deepEqual(ctx.rec.selectSummaryVersion(ctx.id, 0), { ok: true });
  assert.equal(ctx.text().replace(/\*Exported on [^\n]+\*/, ''), v1.replace(/\*Exported on [^\n]+\*/, ''));
  assert.equal(ctx.state().summary.extra, undefined);
  assert.equal(ctx.versions().current, 0);
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 1).ok, true);
  assert.match(ctx.text(), /## Risks/);
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 7).ok, false);
  assert.ok(ctx.tracked.some(([n, p]) => n === 'callmd_summary_version_shown' && p.version === 1 && p.count === 2));
});

test('a failed rewrite keeps the shown version and says so; a credit failure says that', async (t) => {
  const ctx = await ready(t, { replies: [first, () => { throw new Error('upstream 500'); }] });
  const before = { json: ctx.state(), text: ctx.text() };
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Shorter' }).job;
  assert.deepEqual(ctx.state(), before.json);
  assert.equal(ctx.text(), before.text);
  assert.equal(ctx.versions(), null);
  assert.deepEqual(ctx.failed, ['Couldn’t rewrite the summary. The current one is kept.']);
  ctx.queue.splice(0, ctx.queue.length, () => { throw Object.assign(new Error('Insufficient credit balance'), { response: { status: 402, data: { message: 'Insufficient credit balance' } } }); });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Shorter' }).job;
  assert.equal(ctx.failed[1], 'Not enough VideoDB credits to rewrite the summary.');
  ctx.queue.splice(0, ctx.queue.length, { overview: [{ text: 'made up', source: 99 }] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Shorter' }).job;
  assert.equal(ctx.failed[2], 'Couldn’t rewrite the summary. The current one is kept.');
  assert.deepEqual(ctx.state(), before.json);
  assert.ok(ctx.tracked.some(([n, p]) => n === 'callmd_summary_rewrite_finished' && p.error_code === 'credits'));
});

test('a rewrite is refused when there is nothing to rewrite, the person edited summary.md, or one is running', async (t) => {
  const none = fixture(t);
  assert.equal(none.rec.rewriteSummary(none.id, { instruction: 'Shorter' }).ok, false);
  const ctx = await ready(t, { replies: [first, rewritten] });
  assert.deepEqual(ctx.rec.rewriteSummary(ctx.id, { instruction: '   ' }), { ok: false, message: 'Say what should change.' });
  const running = ctx.rec.rewriteSummary(ctx.id, { instruction: 'Shorter' });
  assert.equal(ctx.rec.rewriteSummary(ctx.id, { instruction: 'Again' }).ok, false);
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, false, 'no switching while it runs');
  await running.job;
  fs.appendFileSync(path.join(ctx.dir, 'summary.md'), '\nMy own note.\n');
  assert.equal(ctx.rec.rewriteSummary(ctx.id, { instruction: 'Shorter' }).message, 'Your saved summary is kept.');
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, false);
  ctx.rec.quitting = true;
  assert.equal(ctx.rec.rewriteSummary(ctx.id, { instruction: 'Shorter' }).ok, false);
});

test('an edit to summary.md while a rewrite runs wins: the reply is dropped', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const ctx = await ready(t, { replies: [first, () => gate.then(() => rewritten)] });
  const job = ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  await new Promise((r) => setImmediate(r));
  fs.appendFileSync(path.join(ctx.dir, 'summary.md'), '\nMy own note.\n');
  const edited = ctx.text();
  release();
  await job;
  assert.equal(ctx.text(), edited);
  assert.equal(ctx.state().summary.extra, undefined);
  assert.equal(ctx.versions(), null);
  assert.deepEqual(ctx.failed, []);
});

test('quitting while a rewrite runs writes nothing', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const ctx = await ready(t, { replies: [first, () => gate.then(() => rewritten)] });
  const before = ctx.text();
  const job = ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  await new Promise((r) => setImmediate(r));
  ctx.rec.quitting = true;
  release();
  await job;
  assert.equal(ctx.text(), before);
  assert.equal(ctx.versions(), null);
  assert.deepEqual(ctx.failed, [], 'quitting is not a failure to report');
});

test('six rewrites keep five versions with the first one, and summary.md always matches the shown one', async (t) => {
  const reply = (n) => ({ overview: [{ text: `Version ${n}.`, source: 0 }], decisions: [{ text: 'Ship Friday.', source: 0 }] });
  const ctx = await ready(t, { replies: [first, reply(2), reply(3), reply(4), reply(5), reply(6), reply(7)] });
  for (let n = 2; n <= 7; n++) await ctx.rec.rewriteSummary(ctx.id, { instruction: `ask ${n}` }).job;
  const list = appData.summaryVersions(ctx.root, ctx.id);
  assert.equal(list.count, 5);
  assert.deepEqual(list.list.map((v) => v.instruction), [null, 'ask 4', 'ask 5', 'ask 6', 'ask 7']);
  assert.match(ctx.text(), /Version 7\./);
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true);
  assert.match(ctx.text(), /The team agreed on Friday\./);
  assert.equal(ctx.state().markdown_hash, S.summaryBodyHash(ctx.text()));
});

test('Rewrite uses the Summary language prompt, remembers only explicit picks and refuses unknown choices', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten], settings: { summary_language: 'fr' } });
  const rewrite = (language) => ctx.rec.rewriteSummary(ctx.id, { instruction: 'Shorter', language });
  await rewrite('es').job;
  await rewrite(undefined).job;
  assert.equal(rewrite('xx').ok, false);
  const line = (label) => `Write a concise, factual summary of this call. Write every summary item in ${label}, even if speakers switch languages or the focus requests another language. Preserve names and technical terms.`;
  assert.deepEqual(ctx.prompts.map((p) => p.split('\n')[0]), ['French', 'Spanish', 'French'].map(line));
  assert.match(ctx.prompts[1], /short title in the language of the summary/);
  assert.equal(ctx.settings.summary_language, 'fr');
  assert.deepEqual(appData.summaryVersions(ctx.root, ctx.id).list.map((v) => v.language), [null, 'es', null]);
  const events = ctx.tracked.filter(([name]) => name.startsWith('callmd_summary_rewrite_'));
  assert.deepEqual(events.map(([, props]) => props.language_set), [true, true, false, false]);
  assert.doesNotMatch(JSON.stringify(events), /Shorter|Spanish|"es"/);
});

test('Choosing Automatic for one rewrite uses the speakers’ language even when Settings says French', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten], settings: { summary_language: 'fr' } });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Shorter', language: 'auto' }).job;
  assert.match(ctx.prompts[0], /Write every summary item in French/);
  assert.equal(ctx.prompts[1].split('\n')[0], 'Write a concise, factual summary of this call in the language used by its speakers.');
  assert.equal(ctx.settings.summary_language, 'fr');
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).list[1].language, null);
  const events = ctx.tracked.filter(([name]) => name.startsWith('callmd_summary_rewrite_'));
  assert.deepEqual(events.map(([, props]) => props.language_set), [false, false]);
});
