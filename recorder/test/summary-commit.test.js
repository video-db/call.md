'use strict';
require('./temp.cjs');

// Summary versions are roll-forward only (lib/summary-commit.js): summary-versions.json is the pointer, written in one
// atomic step; summary.json and summary.md follow it forward and readers follow the pointer. Nothing is ever rolled
// back or deleted, the person's own summary.md always wins, and only a Rewrite may add an extra section or an order.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../lib/summary-ai');
const V = require('../lib/summary-versions');
const Commit = require('../lib/summary-commit');
const md = require('../lib/export-md');
const store = require('../lib/store');
const appData = require('../lib/app-data');
const { Recorder } = require('../lib/recorder');
const { useMeetingsDir } = require('./helpers');

const sources = S.summarySources([
  { start: 3, src: 'me', text: 'We agreed to ship Friday.' },
  { start: 22, src: 'them', text: 'I will check the release on Thursday.' },
  { start: 41, src: 'them', text: 'The pricing test might collide with the launch.' },
]);
const first = { overview: [{ text: 'The team agreed on Friday.', source: 0 }], decisions: [{ text: 'Ship Friday.', source: 0 }], actionItems: [{ text: 'Check the release Thursday.', source: 1 }] };
const rewritten = { ...first, overview: [{ text: 'Friday ship, one risk.', source: 0 }], extra: { title: 'Risks', items: [{ text: 'Pricing may collide.', source: 2 }] }, order: ['extra', 'actionItems'] };
const FILES = ['summary.md', 'summary.json', V.VERSIONS_JSON];
const enospc = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });

function fixture(t, { replies = [first], settings: patch = {}, codex = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-commit-'));
  useMeetingsDir(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '2026-12-10-0900-release';
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  const startedAt = Date.parse('2026-12-10T09:00:00Z');
  store.writeJson(path.join(dir, 'info.json'), { title: 'Release', started_at: new Date(startedAt).toISOString(), duration_sec: 60, status: 'complete', collection_id: 'collection', export: { status: 'ready', player_url: 'https://console.videodb.io/player/test' } });
  for (const row of sources) store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: startedAt + row.at * 1000, src: row.id ? 'them' : 'me', start: row.at, end: row.at + 5, text: row.quote });
  store.writeFileAtomic(path.join(dir, 'summary.md'), md.renderSummaryMarkdown({ title: 'Release', startedAt, durationSec: 60 }));
  const settings = { summary: true, review: false, coaching: false, ...patch };
  const tracked = [], failed = [];
  const queue = [...replies];
  const make = () => {
    const rec = Object.create(Recorder.prototype);
    Object.assign(rec, {
      d: { dataDir: root, getSettings: () => settings, track: (n, p) => tracked.push([n, p]), summaryRewriteFailed: (mid, m) => failed.push(m), ...(codex ? { codexText: codex } : {}) },
      summaryJobs: new Map(), summaryRewrites: new Set(), reviewJobs: new Map(),
      client: async () => ({ generateText: async () => (queue.length > 1 ? queue.shift() : queue[0]) }),
      log() {}, billingUrl: () => 'https://console.videodb.io', rerenderReview() {},
    });
    return rec;
  };
  const snapshot = () => Object.fromEntries(FILES.map((f) => [f, fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null]));
  return { rec: make(), restart: make, id, dir, root, settings, tracked, failed, queue, snapshot, json: () => store.readJson(path.join(dir, 'summary.json')) };
}

/** io that fails the writes `fail(file, n)` says to (n counts writes to that file), else writes as Call.md does. */
function failingIo(fail) {
  const counts = new Map();
  return {
    write: (file, text, opts) => {
      const n = (counts.get(path.basename(file)) || 0) + 1;
      counts.set(path.basename(file), n);
      if (fail(path.basename(file), n)) throw enospc();
      return store.writeFileAtomic(file, text, undefined, opts);
    },
  };
}

async function ready(t, opts) {
  const ctx = fixture(t, opts);
  await ctx.rec.summarizeMeeting(ctx.id);
  assert.equal(ctx.json().status, 'ready');
  return ctx;
}

const read = (dir, name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return null; } };
const plain = (text) => String(text).replace(/\n---\n\*Exported on [^\n]+\*\s*$/, '').trim();

test('a full disk at the pointer (summary-versions.json) changes nothing, says so, and works once there is room', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const before = ctx.snapshot();
  ctx.rec.summaryIo = failingIo((file) => file === V.VERSIONS_JSON);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.deepEqual(ctx.snapshot(), before);
  assert.deepEqual(ctx.failed, ['Couldn’t save the rewritten summary. The current one is kept.']);
  ctx.rec.summaryIo = null;
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 2);
  assert.equal(ctx.json().markdown_hash, S.summaryBodyHash(ctx.snapshot()['summary.md']));
});

for (const lagging of ['summary.json', 'summary.md']) {
  test(`a full disk at ${lagging} after the pointer is written: the new version is committed, readers follow it, the files catch up later, nothing is lost`, async (t) => {
    const ctx = await ready(t, { replies: [first, rewritten] });
    const v1 = ctx.snapshot();
    ctx.rec.summaryIo = failingIo((file) => file === lagging);
    await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
    assert.deepEqual(ctx.failed, [], 'committed: reported as written');
    const stuck = ctx.snapshot();
    assert.equal(stuck[lagging], v1[lagging], `${lagging} is behind`);
    // Every reader follows the pointer while a file is behind (the disk is still full: the readers' own writes fail too).
    const full = { io: failingIo(() => true) };
    assert.equal(Commit.committedJson(ctx.dir, full).summary.extra.title, 'Risks');
    assert.match(Commit.committedMarkdown(ctx.dir, full), /## Risks/);
    // Room again: the next read brings the files forward; version 1 is still in the history.
    ctx.rec.summaryIo = null;
    assert.match(appData.summaryMarkdown(ctx.root, ctx.id), /## Risks/);
    assert.match(require('../lib/review').loadMeeting(ctx.dir).summary, /## Risks/);
    assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready');
    const after = ctx.snapshot();
    assert.equal(JSON.parse(after['summary.json']).markdown_hash, S.summaryBodyHash(after['summary.md']));
    assert.deepEqual(appData.summaryVersions(ctx.root, ctx.id).list.map((v) => v.instruction), [null, 'Add risks']);
    assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true);
    assert.equal(plain(read(ctx.dir, 'summary.md')), plain(v1['summary.md']), 'version 1 comes back intact');
  });
}

test('a failed switch changes nothing', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const before = ctx.snapshot();
  ctx.rec.summaryIo = failingIo((file) => file === V.VERSIONS_JSON);
  assert.deepEqual(ctx.rec.selectSummaryVersion(ctx.id, 0), { ok: false, message: 'Couldn’t switch to that version. Try again.' });
  assert.deepEqual(ctx.snapshot(), before);
});

test('after a rewrite, the person\'s own note in summary.md: their file and the new version both stay, nothing goes back', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const done = ctx.snapshot();
  fs.writeFileSync(path.join(ctx.dir, 'summary.md'), `${done['summary.md']}\nMy own notes.\n`);
  assert.equal(Commit.derive(ctx.dir), 'edited');
  appData.callDetail(ctx.root, ctx.id);
  const after = ctx.snapshot();
  assert.match(after['summary.md'], /My own notes\./);
  assert.equal(after['summary.json'], done['summary.json']);
  assert.equal(after[V.VERSIONS_JSON], done[V.VERSIONS_JSON]);
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.reason, 'existing', 'their file is the summary now');
  assert.match(appData.summaryMarkdown(ctx.root, ctx.id), /My own notes\./, 'Copy gives their text');
  assert.equal(ctx.rec.rewriteSummary(ctx.id, { instruction: 'x' }).message, 'Your saved summary is kept.');
});

test('a recording link in the header, before or after the files caught up: kept, and the version still shows', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failingIo((file) => file === 'summary.md'); // summary.md stays behind at v1
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  ctx.rec.summaryIo = null;
  ctx.rec.linkRecordingInSummary(ctx.dir, 'https://console.videodb.io/player/linked');
  assert.match(read(ctx.dir, 'summary.md'), /player\/linked/);
  const detail = appData.callDetail(ctx.root, ctx.id);
  assert.equal(detail.summaryData.status, 'ready');
  const md = read(ctx.dir, 'summary.md');
  assert.match(md, /player\/linked/, 'the link stays');
  assert.match(md, /## Risks/, 'the body caught up under it');
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 2);
});

test('readers never get a mix: summary.md behind and unreadable now, or re-headed while the disk is full', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failingIo((file) => file === 'summary.md' || file === 'summary.json');
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const full = { io: failingIo(() => true) };
  // summary.md can't be read right now: readers get nothing rather than a guess.
  const fsRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) { if (String(file).endsWith('summary.md')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return fsRead.call(this, file, ...rest); });
  assert.equal(Commit.committedMarkdown(ctx.dir, full), '');
  fs.readFileSync.mock.restore();
  // Re-headed by the person while it is behind, disk still full: the committed version under their header.
  const mdFile = path.join(ctx.dir, 'summary.md');
  fs.writeFileSync(mdFile, fs.readFileSync(mdFile, 'utf8').replace(/^# Release$/m, '# Release (mine)'));
  const out = Commit.committedMarkdown(ctx.dir, full);
  assert.match(out, /^# Release \(mine\)$/m);
  assert.match(out, /## Risks/);
  assert.doesNotMatch(out, /The team agreed on Friday\./, 'never the old body');
});

test('a history replaced meanwhile (v3 from elsewhere) is never written over: the commit stops and changes nothing', async (t) => {
  const third = { ...first, overview: [{ text: 'Third version.', source: 0 }] };
  const ctx = await ready(t, { replies: [first, rewritten, third] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const ready2 = ctx.rec.summaryRewritable(ctx.id);
  assert.equal(ready2.ok, true);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Third' }).job;
  const v3 = ctx.snapshot();
  // A commit prepared against v2's history arrives after v3 was written.
  const out = ctx.rec.commitSummaryVersion(ready2, V.selectVersion(ready2.versions, 0));
  assert.deepEqual(out, { ok: false, reason: 'changed' });
  assert.deepEqual(ctx.snapshot(), v3);
});

test('an edit between two rename attempts of summary.md wins; the committed version waits behind it', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  let attempts = 0;
  const busyOnce = (from, to) => {
    attempts++;
    if (attempts === 1) {
      fs.writeFileSync(to, 'Edited while Call.md was saving.\n');
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    fs.renameSync(from, to);
  };
  ctx.rec.summaryIo = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, { ...o, ...(f.endsWith('summary.md') ? { rename: busyOnce } : {}) }) };
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.equal(attempts, 1, 'no second rename over the edit');
  assert.equal(read(ctx.dir, 'summary.md'), 'Edited while Call.md was saving.\n');
  assert.equal(fs.readdirSync(ctx.dir).some((f) => f.endsWith('.tmp')), false);
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.reason, 'existing');
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 2, 'the rewrite itself is kept in the history');
});

test('the history is seeded only when it doesn\'t exist; an unreadable or invalid one is refused and left untouched', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const file = path.join(ctx.dir, V.VERSIONS_JSON);
  for (const broken of ['{ not json', JSON.stringify({ versions: [], current: 0 }), JSON.stringify({ versions: [{ summary: { overview: [{ text: 'x' }] } }], current: 3 })]) {
    fs.writeFileSync(file, broken);
    const before = ctx.snapshot();
    assert.equal(ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).message, 'Call.md couldn’t read this call’s earlier summaries.');
    assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, false);
    assert.equal(appData.summaryVersions(ctx.root, ctx.id), null);
    assert.deepEqual(ctx.snapshot(), before, 'nothing overwritten');
  }
  // Unreadable (a folder where the file should be): the same.
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).ok, false);
  assert.ok(fs.statSync(file).isDirectory());
  fs.rmdirSync(file);
  // Missing: seeded from summary.json, as for any call never rewritten.
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 2);
});

test('only a Rewrite keeps an extra section and order: automatic summaries ignore them on VideoDB and on Codex', async (t) => {
  const vdb = await ready(t, { replies: [rewritten] });
  assert.equal(vdb.json().summary.extra, undefined);
  assert.equal(vdb.json().summary.order, undefined);
  assert.doesNotMatch(vdb.snapshot()['summary.md'], /## Risks/);
  const codex = async () => ({ ok: true, text: JSON.stringify(rewritten) });
  const viaCodex = await ready(t, { settings: { summary_engine: 'codex' }, codex });
  assert.equal(viaCodex.json().engine, 'codex');
  assert.equal(viaCodex.json().summary.extra, undefined);
  assert.equal(viaCodex.json().summary.order, undefined);
  await viaCodex.rec.rewriteSummary(viaCodex.id, { instruction: 'Add risks' }).job;
  assert.equal(viaCodex.json().summary.extra.title, 'Risks', 'a Rewrite on Codex keeps them');
  assert.deepEqual(viaCodex.json().summary.order, ['extra', 'actionItems', 'decisions']);
});

test('the version index in analytics never passes the number of versions kept', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  for (let n = 0; n < 7; n++) await ctx.rec.rewriteSummary(ctx.id, { instruction: `ask ${n}` }).job;
  const versions = ctx.tracked.filter(([n]) => n === 'callmd_summary_rewrite_started').map(([, p]) => p.version);
  assert.deepEqual(versions, [2, 3, 4, 5, 5, 5, 5]);
  assert.ok(versions.every((v) => v <= V.MAX_VERSIONS));
});

test('a busy history or summary read when the reply arrives fails the rewrite, reports it, and writes nothing', async (t) => {
  for (const name of [V.VERSIONS_JSON, 'summary.md']) {
    const ctx = await ready(t, { replies: [first, rewritten, { ...rewritten, overview: [{ text: 'Third.', source: 0 }] }] });
    await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job; // [v1, v2]
    const before = ctx.snapshot();
    const read = fs.readFileSync;
    let armed = false, thrown = 0;
    // Busy only on the first read after the reply arrives (the completion check), as on Windows with a scanner.
    const client = ctx.rec.client;
    ctx.rec.client = async () => { const c = await client(); return { generateText: async (...a) => { const r = await c.generateText(...a); armed = true; return r; } }; };
    t.mock.method(fs, 'readFileSync', function (file, ...rest) {
      if (armed && !thrown && String(file).endsWith(name)) { thrown++; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }
      return read.call(this, file, ...rest);
    });
    await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Shorter' }).job;
    fs.readFileSync.mock.restore();
    assert.equal(thrown, 1, `${name}: the completion read was the busy one`);
    assert.deepEqual(ctx.snapshot(), before, `${name}: nothing written, the history is still [v1, v2]`);
    assert.deepEqual(ctx.failed, ['Couldn’t save the rewritten summary. The current one is kept.'], name);
    assert.ok(ctx.tracked.some(([n, p]) => n === 'callmd_summary_rewrite_finished' && p.status === 'failed'), 'never reported as ready');
    assert.deepEqual(appData.summaryVersions(ctx.root, ctx.id).list.map((v) => v.instruction), [null, 'Add risks']);
  }
});

test('a history with a null or malformed item anywhere is invalid: refused and left untouched', async (t) => {
  const ok = { overview: [{ text: 'x', at: 1, quote: 'q' }], keyPoints: [], decisions: [], actionItems: [] };
  const bad = [
    { ...ok, overview: [null] }, { ...ok, overview: [{ text: 'x', at: 1 }, null] }, { ...ok, decisions: [null] },
    { ...ok, actionItems: [{ text: '', at: 1 }] }, { ...ok, keyPoints: [{ text: 'x', at: 'soon' }] }, { ...ok, keyPoints: 'x' },
    { ...ok, extra: { title: 'Risks', items: [null] } }, { ...ok, extra: { title: '', items: [{ text: 'x', at: 1 }] } }, { ...ok, extra: [] },
    { ...ok, order: ['overview'] }, { ...ok, order: ['decisions', 'decisions'] },
  ];
  const h = 'a'.repeat(64);
  assert.ok(V.parseVersions({ versions: [{ summary: ok, markdown_hash: h }], current: 0 }));
  for (const summary of bad) assert.equal(V.parseVersions({ versions: [{ summary: ok, markdown_hash: h }, { summary, markdown_hash: h }], current: 0 }), null, JSON.stringify(summary));
  assert.equal(V.parseVersions({ versions: [null], current: 0 }), null);
  assert.equal(V.parseVersions({ versions: [{ summary: { overview: ok.overview }, markdown_hash: h }], current: 0 }), null, 'missing arrays summary.md needs');
  const ctx = await ready(t, { replies: [first, rewritten] });
  const file = path.join(ctx.dir, V.VERSIONS_JSON);
  fs.writeFileSync(file, JSON.stringify({ versions: [{ summary: ok, markdown_hash: h }, { summary: { ...ok, overview: [null] }, markdown_hash: h }], current: 0 }));
  const before = ctx.snapshot();
  assert.equal(ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).ok, false);
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 1).ok, false);
  assert.equal(appData.summaryVersions(ctx.root, ctx.id), null);
  assert.deepEqual(ctx.snapshot(), before);
});

test('the automatic summary never renames over a note added while a busy rename is retried', async (t) => {
  const ctx = fixture(t);
  const mdFile = path.join(ctx.dir, 'summary.md');
  let attempts = 0;
  ctx.rec.summaryRename = (from, to) => {
    attempts++;
    if (attempts === 1) {
      fs.appendFileSync(to, '\nMy note, typed while Call.md was saving.\n');
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    fs.renameSync(from, to);
  };
  await ctx.rec.summarizeMeeting(ctx.id);
  assert.equal(attempts, 1, 'no second rename over the note');
  assert.match(fs.readFileSync(mdFile, 'utf8'), /My note, typed while Call\.md was saving\./);
  assert.doesNotMatch(fs.readFileSync(mdFile, 'utf8'), /The team agreed on Friday/);
  assert.deepEqual([ctx.json().status, ctx.json().reason], ['skipped', 'existing']);
  assert.equal(fs.readdirSync(ctx.dir).some((f) => f.endsWith('.tmp')), false);
});

// ---- Codex round 3, on the roll-forward shape: no data loss in any of its six scenarios, or at any failed step

const hashOf = (text) => S.summaryBodyHash(text);
function history(ctx) { try { return JSON.parse(fs.readFileSync(path.join(ctx.dir, V.VERSIONS_JSON), 'utf8')); } catch { return null; } }
/** No file is ever deleted, and every version the history had is still in it. */
function assertNoLoss(ctx, before) {
  for (const name of ['summary.md', 'summary.json']) assert.ok(fs.existsSync(path.join(ctx.dir, name)), `${name} still there`);
  const had = before && before[V.VERSIONS_JSON] ? JSON.parse(before[V.VERSIONS_JSON]).versions.map((v) => v.markdown_hash) : [];
  const now = (history(ctx) || { versions: [] }).versions.map((v) => v.markdown_hash);
  for (const h of had) assert.ok(now.includes(h), 'no version lost');
}
/** Once nothing fails, one read brings everything to one committed version: summary.json and summary.md agree. */
function assertConverges(ctx) {
  ctx.rec.summaryIo = null;
  appData.callDetail(ctx.root, ctx.id);
  const json = JSON.parse(fs.readFileSync(path.join(ctx.dir, 'summary.json'), 'utf8'));
  const md = fs.readFileSync(path.join(ctx.dir, 'summary.md'), 'utf8');
  const h = history(ctx);
  if (h) assert.equal(json.markdown_hash, h.versions[h.current].markdown_hash, 'summary.json is the pointer\'s version');
  assert.equal(hashOf(md), json.markdown_hash, 'summary.md is that version too');
  assert.equal(Commit.committedMarkdown(ctx.dir), md);
}
/** io that fails one file's write, with ENOSPC or with EBUSY while its before-hook reads the file. */
function failAt(target, kind, t) {
  return {
    write: (file, text, opts) => {
      if (path.basename(file) !== target) return store.writeFileAtomic(file, text, undefined, opts);
      if (kind === 'ENOSPC') throw enospc();
      const real = fs.readFileSync;
      const restore = t.mock.method(fs, 'readFileSync', function (f, ...rest) { if (String(f) === String(file)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real.call(this, f, ...rest); });
      try { return store.writeFileAtomic(file, text, undefined, opts); } finally { restore.mock.restore(); }
    },
  };
}

for (const step of [V.VERSIONS_JSON, 'summary.json', 'summary.md']) {
  for (const kind of ['ENOSPC', 'EBUSY']) {
    test(`rewrite then switch with ${kind} at ${step}: nothing lost, readers never mixed, and it converges`, async (t) => {
      const ctx = await ready(t, { replies: [first, rewritten] });
      let before = ctx.snapshot();
      ctx.rec.summaryIo = failAt(step, kind, t);
      await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
      assertNoLoss(ctx, before);
      if (step === V.VERSIONS_JSON) {
        assert.deepEqual(ctx.snapshot(), before, 'the pointer failed: nothing changed');
        assert.deepEqual(ctx.failed, ['Couldn’t save the rewritten summary. The current one is kept.']);
      } else {
        assert.deepEqual(ctx.failed, [], 'the pointer was written: committed');
        const md = Commit.committedMarkdown(ctx.dir, { io: failAt(step, kind, t) });
        assert.ok(/## Risks/.test(md) && !/The team agreed on Friday\./.test(md), 'readers get the whole committed version');
      }
      assertConverges(ctx);
      // And a switch back, failing at the same step.
      ctx.rec.summaryIo = null;
      if (step === V.VERSIONS_JSON) await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
      before = ctx.snapshot();
      ctx.rec.summaryIo = failAt(step, kind, t);
      const out = ctx.rec.selectSummaryVersion(ctx.id, 0);
      assertNoLoss(ctx, before);
      if (step === V.VERSIONS_JSON) { assert.equal(out.ok, false); assert.deepEqual(ctx.snapshot(), before); } else assert.equal(out.ok, true);
      assertConverges(ctx);
    });
  }
}

test('Codex 1: a rewrite succeeds, then the person writes a note in the body: the note and the whole history stay', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const before = ctx.snapshot();
  fs.appendFileSync(path.join(ctx.dir, 'summary.md'), '\nA note in the body.\n');
  for (let i = 0; i < 3; i++) { appData.callDetail(ctx.root, ctx.id); Commit.derive(ctx.dir); }
  assertNoLoss(ctx, before);
  assert.equal(ctx.snapshot()[V.VERSIONS_JSON], before[V.VERSIONS_JSON]);
  assert.equal(ctx.snapshot()['summary.json'], before['summary.json']);
  assert.match(ctx.snapshot()['summary.md'], /A note in the body\./);
});

test('Codex 2: the pointer can\'t be read right now: Copy and Share wait instead of showing either version', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t); // pointer at v2, summary.md still v1
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const real = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (f, ...rest) { if (String(f).endsWith(V.VERSIONS_JSON)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real.call(this, f, ...rest); });
  assert.equal(appData.summaryMarkdown(ctx.root, ctx.id), null, 'Copy waits');
  assert.equal(require('../lib/review').loadMeeting(ctx.dir).summary, '', 'Share and Connect wait');
  fs.readFileSync.mock.restore();
  assert.match(appData.summaryMarkdown(ctx.root, ctx.id), /## Risks/, 'then the committed version');
});

test('Codex 3: EBUSY while rechecking summary.md is never read as an edit: nothing removed, and it finishes later', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const before = ctx.snapshot();
  ctx.rec.summaryIo = failAt('summary.md', 'EBUSY', t);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.deepEqual(ctx.failed, []);
  assert.equal(ctx.snapshot()['summary.md'], before['summary.md'], 'left as it was, not treated as theirs');
  assertNoLoss(ctx, before);
  assertConverges(ctx);
  assert.match(ctx.snapshot()['summary.md'], /## Risks/);
});

test('Codex 4: a newer summary.md or history written by someone else meanwhile is never replaced or removed', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t); // summary.md behind
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  ctx.rec.summaryIo = null;
  // Between derive's read and its rename, someone writes summary.md.
  const mdFile = path.join(ctx.dir, 'summary.md');
  const io = { write: (file, text, opts) => { if (file === mdFile) fs.writeFileSync(mdFile, 'Theirs, written meanwhile.\n'); return store.writeFileAtomic(file, text, undefined, opts); } };
  assert.equal(Commit.derive(ctx.dir, { io }), 'pending');
  assert.equal(fs.readFileSync(mdFile, 'utf8'), 'Theirs, written meanwhile.\n');
  assertNoLoss(ctx, null);
});

test('Codex 5: a malformed history is refused and nothing at all is touched, summary.md included', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const file = path.join(ctx.dir, V.VERSIONS_JSON);
  const good = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const bad of [{ ...good, current: 7 }, { ...good, versions: good.versions.map((v) => ({ ...v, markdown_hash: undefined })) }, { ...good, versions: [null, ...good.versions] }, { versions: good.versions }]) {
    fs.writeFileSync(file, JSON.stringify(bad));
    const before = ctx.snapshot();
    assert.equal(Commit.derive(ctx.dir), 'unreadable');
    appData.callDetail(ctx.root, ctx.id);
    assert.equal(ctx.rec.rewriteSummary(ctx.id, { instruction: 'x' }).ok, false);
    assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, false);
    assert.deepEqual(ctx.snapshot(), before);
  }
});

test('Codex 6: a version missing any array summary.md needs is refused, and switching to it never throws', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const file = path.join(ctx.dir, V.VERSIONS_JSON);
  const good = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const key of ['overview', 'keyPoints', 'decisions', 'actionItems']) {
    const bad = { ...good, versions: good.versions.map((v, i) => (i ? v : { ...v, summary: { ...v.summary, [key]: undefined } })) };
    fs.writeFileSync(file, JSON.stringify(bad));
    const before = ctx.snapshot();
    assert.doesNotThrow(() => ctx.rec.selectSummaryVersion(ctx.id, 0));
    assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, false, key);
    assert.deepEqual(ctx.snapshot(), before);
  }
});

// ---- Codex round 4 (9605d24)

test('round 4 · 1: the version shown is never the one evicted at the cap; summary.md still follows the new one', async (t) => {
  const reply = (n) => ({ ...first, overview: [{ text: `Version ${n}.`, source: 0 }] });
  const ctx = await ready(t, { replies: [first, reply(2), reply(3), reply(4), reply(5), reply(6)] });
  for (let n = 2; n <= 5; n++) await ctx.rec.rewriteSummary(ctx.id, { instruction: `ask ${n}` }).job; // 5 versions
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 1).ok, true); // v2 shown
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t); // summary.md stays on v2 for now
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'ask 6' }).job;
  const list = appData.summaryVersions(ctx.root, ctx.id).list.map((v) => v.instruction);
  assert.deepEqual(list, [null, 'ask 2', 'ask 4', 'ask 5', 'ask 6'], 'v3 went, not the shown v2');
  assertConverges(ctx);
  assert.match(fs.readFileSync(path.join(ctx.dir, 'summary.md'), 'utf8'), /Version 6\./);
});

test('round 4 · 2: once summary.md has followed, an older version the person restores is theirs and stays', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const v1 = ctx.snapshot()['summary.md'];
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.equal(history(ctx).pending, null, 'settled: nothing pending');
  fs.writeFileSync(path.join(ctx.dir, 'summary.md'), v1); // they put version 1 back by hand
  assert.equal(Commit.derive(ctx.dir), 'edited');
  appData.callDetail(ctx.root, ctx.id);
  assert.equal(fs.readFileSync(path.join(ctx.dir, 'summary.md'), 'utf8'), v1, 'never overwritten');
});

test('round 4 · 3: while the pointer can\'t be read, ticks and the page wait instead of using summary.json', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const real = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (f, ...rest) { if (String(f).endsWith(V.VERSIONS_JSON)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real.call(this, f, ...rest); });
  assert.equal(Commit.committedJson(ctx.dir), undefined);
  assert.deepEqual(appData.setTick(ctx.root, ctx.id, 'Check the release Thursday.', true), { ok: false, message: 'Call.md couldn’t save that. Try again.' });
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'pending', 'the page waits');
  fs.readFileSync.mock.restore();
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready', 'not cached: the next read shows it');
  assert.equal(appData.setTick(ctx.root, ctx.id, 'Check the release Thursday.', true).ok, true);
});

test('round 4 · 5: re-heading a lagging summary.md to "# Release ## Overview for team" is still Call.md\'s: it moves forward, header kept', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t); // summary.md stays on v1
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const mdFile = path.join(ctx.dir, 'summary.md');
  fs.writeFileSync(mdFile, fs.readFileSync(mdFile, 'utf8').replace(/^# Release$/m, '# Release ## Overview for team'));
  assert.equal(Commit.markdownOwner(fs.readFileSync(mdFile, 'utf8'), V.parseVersions(history(ctx))), 'behind');
  assert.doesNotMatch(Commit.committedMarkdown(ctx.dir, { io: failAt('summary.md', 'ENOSPC', t) }), /The team agreed on Friday\./, 'v1 never shows');
  assertConverges(ctx);
  const md = fs.readFileSync(mdFile, 'utf8');
  assert.match(md, /^# Release ## Overview for team$/m);
  assert.match(md, /## Risks/);
});

test('round 4 · core: an instruction over 2,000 characters is refused visibly, never cut', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  assert.deepEqual(ctx.rec.rewriteSummary(ctx.id, { instruction: `${'x'.repeat(2000)}, add risks` }), { ok: false, message: 'Keep it under 2,000 characters.' });
  assert.equal(ctx.rec.rewriteSummary(ctx.id, { instruction: 'x'.repeat(2000) }).ok, true);
});


test('nothing in the summary module deletes a file except its own moved-aside copy', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'summary-commit.js'), 'utf8');
  const deletes = src.split('\n').filter((l) => /unlink|rmSync|\.remove\(/.test(l));
  assert.ok(deletes.length > 0);
  for (const line of deletes) assert.match(line, /unlinkSync\(aside\)/, line.trim());
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'lib', 'file-lock.js')), false, 'one writer: no cross-process lock to steal');
  assert.match(src, /single-instance lock/);
});

// ---- Codex round 5 (94908ae)

test('round 5 · 1–2: one writer and no lock file: readers never throw, even when every write fails, with or without history', async (t) => {
  const none = fixture(t);
  const ctx = await ready(t, { replies: [first, rewritten] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const full = { io: failAt('summary.json', 'ENOSPC', t) };
  for (const c of [none, ctx]) {
    assert.doesNotThrow(() => Commit.committedJson(c.dir, full));
    assert.doesNotThrow(() => Commit.committedMarkdown(c.dir, full));
    assert.doesNotThrow(() => appData.callDetail(c.root, c.id));
    assert.equal(fs.readdirSync(c.dir).some((f) => f.endsWith('.lock')), false);
  }
});

test('round 5 · 3: summary.md followed to v2, the pointer couldn\'t be cleared, then v1 put back by hand: it stays', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const v1 = ctx.snapshot()['summary.md'];
  let pointerWrites = 0;
  ctx.rec.summaryIo = { write: (file, text, opts) => { if (path.basename(file) === V.VERSIONS_JSON && ++pointerWrites > 1) throw enospc(); return store.writeFileAtomic(file, text, undefined, opts); } };
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.match(fs.readFileSync(path.join(ctx.dir, 'summary.md'), 'utf8'), /## Risks/, 'summary.md followed');
  assert.notEqual(history(ctx).pending, null, 'but the pointer still says pending');
  ctx.rec.summaryIo = null;
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(path.join(ctx.dir, 'summary.md'), v1); // put back exactly, by hand
  for (let i = 0; i < 2; i++) { Commit.derive(ctx.dir); appData.callDetail(ctx.root, ctx.id); }
  assert.equal(fs.readFileSync(path.join(ctx.dir, 'summary.md'), 'utf8'), v1, 'never overwritten');
});

test('round 5 · 4: an edit saved after the last recheck is never destroyed: moved back, and nothing is written over it', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t); // summary.md behind
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const mdFile = path.join(ctx.dir, 'summary.md');
  const io = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, o), beforeMove: (to) => fs.appendFileSync(to, '\nA note saved just now.\n') };
  assert.equal(Commit.derive(ctx.dir, { io }), 'pending');
  assert.match(fs.readFileSync(mdFile, 'utf8'), /A note saved just now\./, 'the note is in summary.md');
  assert.doesNotMatch(fs.readFileSync(mdFile, 'utf8'), /## Risks/, 'nothing written over it');
  assert.equal(fs.readdirSync(ctx.dir).some((f) => /aside|\.tmp/.test(f)), false, 'nothing left behind');
  assert.equal(Commit.derive(ctx.dir), 'edited', 'from then on it is theirs');
});

test('round 5 · 5: a warm cache is not reused while the pointer is busy, and a busy summary.md also waits', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready'); // warm
  for (const name of [V.VERSIONS_JSON, 'summary.md']) {
    const real = fs.readFileSync;
    const mock = t.mock.method(fs, 'readFileSync', function (f, ...rest) { if (String(f).endsWith(name)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real.call(this, f, ...rest); });
    assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'pending', name);
    mock.mock.restore();
  }
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready');
});

test('round 5 · 6: every version created gets its own id, even with the same words at 5 of 5', async (t) => {
  const same = { ...first, overview: [{ text: 'Same every time.', source: 0 }] };
  const ctx = await ready(t, { replies: [first, same] });
  for (let n = 0; n < 6; n++) await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Same' }).job;
  const ids = appData.summaryVersions(ctx.root, ctx.id).list.map((v) => v.id);
  assert.equal(ids.length, 5);
  assert.equal(new Set(ids).size, 5, 'identical bodies, distinct ids');
  const before = ids[4];
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Same' }).job;
  assert.notEqual(appData.summaryVersions(ctx.root, ctx.id).list[4].id, before, 'a replacement at 5 of 5 is a new version');
  assert.deepEqual(appData.summaryVersions(ctx.root, ctx.id).list.map((v) => v.id), appData.summaryVersions(ctx.root, ctx.id).list.map((v) => v.id), 'stable across reads');
});
