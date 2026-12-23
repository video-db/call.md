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

function makeTrash(root) {
  const dir = path.join(root, '.trash');
  const items = [];
  let seq = 0;
  const trash = async (file) => {
    fs.mkdirSync(dir, { recursive: true });
    const to = path.join(dir, `${++seq}-${path.basename(file)}`);
    fs.renameSync(file, to);
    items.push({ from: file, to });
  };
  return { dir, items, trash };
}

function fixture(t, { replies = [first], settings: patch = {}, codex = null, trash = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-commit-'));
  useMeetingsDir(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const trashBox = trash === true ? makeTrash(root) : null;
  const trashFn = trash === true ? trashBox.trash : (typeof trash === 'function' ? trash : null);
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
      d: { dataDir: root, auth: { status: () => ({ signedIn: true }) }, ui: { state() {} }, getSettings: () => settings, track: (n, p) => tracked.push([n, p]), summaryRewriteFailed: (mid, m) => failed.push(m), ...(codex ? { codexText: codex } : {}), ...(trashFn ? { trash: trashFn } : {}) },
      pendingRecordings: new Map(), paths: { state: path.join(root, 'state.json'), meetings: root }, delivery: { summary: () => null },
      summaryJobs: new Map(), summaryRewrites: new Set(), reviewJobs: new Map(),
      client: async () => ({ generateText: async () => (queue.length > 1 ? queue.shift() : queue[0]) }),
      log() {}, billingUrl: () => 'https://console.videodb.io', rerenderReview() {},
    });
    return rec;
  };
  const snapshot = () => Object.fromEntries(FILES.map((f) => [f, fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null]));
  return { rec: make(), restart: make, id, dir, root, settings, tracked, failed, queue, snapshot, trash: trashBox, json: () => store.readJson(path.join(dir, 'summary.json')) };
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

test('the recording link waits while a replacement is pending, then goes in; the version still shows', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failingIo((file) => file === 'summary.md'); // summary.md stays behind at v1
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  ctx.rec.summaryIo = null;
  const before = read(ctx.dir, 'summary.md');
  ctx.rec.linkRecordingInSummary(ctx.dir, 'https://console.videodb.io/player/linked');
  assert.equal(read(ctx.dir, 'summary.md'), before, 'Call.md\'s own header change waits: it would make the file look touched');
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready');
  assert.match(read(ctx.dir, 'summary.md'), /## Risks/, 'the read brought it forward');
  ctx.rec.linkRecordingInSummary(ctx.dir, 'https://console.videodb.io/player/linked');
  assert.match(read(ctx.dir, 'summary.md'), /player\/linked/, 'then the link goes in');
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready', 'and the summary is still Call.md\'s');
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 2);
});
test('readers never get a mix: summary.md unreadable gives nothing; re-headed while pending is the person\'s, never written over', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failingIo((file) => file === 'summary.md' || file === 'summary.json');
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const full = { io: failingIo(() => true) };
  const fsRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) { if (String(file).endsWith('summary.md')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return fsRead.call(this, file, ...rest); });
  assert.equal(Commit.committedMarkdown(ctx.dir, full), '');
  fs.readFileSync.mock.restore();
  const mdFile = path.join(ctx.dir, 'summary.md');
  const theirs = fs.readFileSync(mdFile, 'utf8').replace(/^# Release$/m, '# Release (mine)');
  fs.writeFileSync(mdFile, theirs);
  ctx.rec.summaryIo = null;
  appData.callDetail(ctx.root, ctx.id);
  assert.equal(fs.readFileSync(mdFile, 'utf8'), theirs, 'touched while pending: theirs, untouched by Call.md');
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.reason, 'existing');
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

test('round 4 · 5 under (b): the body hash uses the standalone heading; a re-headed file while pending is the person\'s', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const mdFile = path.join(ctx.dir, 'summary.md');
  // Settled: a header naming "## Overview" in its title is still Call.md's (the body hash starts at the real heading).
  fs.writeFileSync(mdFile, fs.readFileSync(mdFile, 'utf8').replace(/^# Release$/m, '# Release ## Overview for team'));
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready');
  assert.equal(ctx.rec.summaryRewritable(ctx.id).ok, true, 'Rewrite stays available');
});
test('round 4 · core: an instruction over 2,000 characters is refused visibly, never cut', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  assert.deepEqual(ctx.rec.rewriteSummary(ctx.id, { instruction: `${'x'.repeat(2000)}, add risks` }), { ok: false, message: 'Keep it under 2,000 characters.' });
  assert.equal(ctx.rec.rewriteSummary(ctx.id, { instruction: 'x'.repeat(2000) }).ok, true);
});


test('the summary module never deletes a displaced file: only extra names of files kept elsewhere and empty placeholders (pruned copies go to Trash)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'summary-commit.js'), 'utf8');
  const deletes = src.split('\n').filter((l) => /unlink|rmSync|\.remove\(/.test(l));
  assert.equal(deletes.length, 4, deletes.join('\n'));
  assert.ok(deletes.some((l) => /fs\.unlinkSync\(userPath\(from\)\); \/\/ the backup holds the same file now/.test(l)), 'the old name, once hard-linked as a kept file');
  assert.ok(deletes.some((l) => /fs\.unlinkSync\(userPath\(file\)\); \/\/ 0-byte O_EXCL placeholder/.test(l)), '0-byte O_EXCL placeholder left by an interrupted rename');
  assert.ok(deletes.some((l) => /fs\.unlinkSync\(userPath\(aside\)\); \/\/ summary\.md holds the same file now/.test(l)), 'the moved name, once summary.md is that same file');
  assert.ok(deletes.some((l) => /if \(placed\) \{ try \{ fs\.unlinkSync\(from\)/.test(l)), 'the temp name, once linked as summary.md');
  assert.equal(/require\(['"]electron['"]\)/.test(src), false, 'never import electron into lib');
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'lib', 'file-lock.js')), false);
  assert.match(src, /single-instance lock/);
});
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

test('round 5 · 4 under (b): an edit saved while the file is swapped is kept as a "kept" copy, told once', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t); // summary.md behind
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const mdFile = path.join(ctx.dir, 'summary.md');
  const io = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, o), beforeMove: (to) => fs.appendFileSync(to, '\nA note saved just now.\n') };
  assert.equal(Commit.derive(ctx.dir, { io }), 'settled');
  assert.match(fs.readFileSync(mdFile, 'utf8'), /## Risks/, 'the new version is in place');
  const kept = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  assert.equal(kept.length, 1);
  assert.match(fs.readFileSync(path.join(ctx.dir, kept[0]), 'utf8'), /A note saved just now\./, 'the note is kept, beside it');
  assert.equal(fs.existsSync(path.join(ctx.dir, Commit.IN_FLIGHT)), false);
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), kept[0], 'to tell the person');
  assert.equal(appData.summaryKeptEditSeen(ctx.root, ctx.id, kept[0]), true);
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null, 'told once');
  assert.ok(fs.existsSync(path.join(ctx.dir, kept[0])), 'the file itself stays');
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

// ---- option (b): every displaced hand edit kept beside summary.md, unknown means don't write, one writer

test('(b) every Call.md writer on an ordinary call keeps the summary Call.md\'s and Rewrite available', async (t) => {
  const ctx = fixture(t, { replies: [first, rewritten, { ...first, overview: [{ text: 'Third.', source: 0 }] }] });
  // The placeholder (written at the start) and the automatic summary.
  await ctx.rec.summarizeMeeting(ctx.id);
  const ok = () => { assert.equal(ctx.rec.summaryRewritable(ctx.id).ok, true); assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready'); };
  ok();
  ctx.rec.linkRecordingInSummary(ctx.dir, 'https://console.videodb.io/player/one'); ok();
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job; ok();
  ctx.rec.linkRecordingInSummary(ctx.dir, 'https://console.videodb.io/player/two'); ok();
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true); ok();
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Third' }).job; ok();
  assert.match(read(ctx.dir, 'summary.md'), /player\/two/);
  assert.equal(fs.readdirSync(ctx.dir).some((f) => f === Commit.IN_FLIGHT), false, 'no in-flight file left');
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null, 'no non-matching kept copies without hand edits');
});

test('(b) a crash right after the move-aside: the next read puts summary.md back; after the swap: the moved file is kept', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job; // pointer at v2, summary.md behind
  const mdFile = path.join(ctx.dir, 'summary.md'), aside = path.join(ctx.dir, Commit.IN_FLIGHT);
  fs.renameSync(mdFile, aside); // killed after the move-aside
  assert.equal(Commit.committedMarkdown(ctx.dir, { readOnly: true }), '', 'readers wait; nothing is guessed');
  ctx.rec.summaryIo = null;
  appData.callDetail(ctx.root, ctx.id);
  assert.equal(fs.existsSync(aside), false);
  assert.match(fs.readFileSync(mdFile, 'utf8'), /## Risks/, 'put back, then brought forward');
  // Killed after the swap: the moved file is kept once as "summary (kept … #n).md", told only when it held a hand edit.
  for (const handEdit of [false, true]) {
    const c = await ready(t, { replies: [first, rewritten] });
    c.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
    await c.rec.rewriteSummary(c.id, { instruction: 'Add risks' }).job;
    c.rec.summaryIo = null;
    const md = path.join(c.dir, 'summary.md');
    const own = fs.readFileSync(md, 'utf8');
    fs.writeFileSync(path.join(c.dir, Commit.IN_FLIGHT), handEdit ? `${own}\nMine.\n` : own);
    fs.writeFileSync(md, own);
    Commit.derive(c.dir);
    assert.equal(fs.existsSync(path.join(c.dir, Commit.IN_FLIGHT)), false);
    const kept = fs.readdirSync(c.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
    assert.equal(kept.length, 1, 'kept once under the neutral name');
    if (handEdit) {
      assert.match(fs.readFileSync(path.join(c.dir, kept[0]), 'utf8'), /Mine\./);
      assert.equal(appData.summaryKeptEdit(c.root, c.id), kept[0]);
    } else {
      assert.equal(appData.summaryKeptEdit(c.root, c.id), null);
    }
  }
});
test('(b) unknown means don\'t write: a stat that fails, a CRLF save or a new title while pending', async (t) => {
  for (const touch of ['stat', 'crlf', 'title']) {
    const ctx = await ready(t, { replies: [first, rewritten] });
    ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
    await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
    ctx.rec.summaryIo = null;
    const mdFile = path.join(ctx.dir, 'summary.md');
    if (touch === 'crlf') fs.writeFileSync(mdFile, fs.readFileSync(mdFile, 'utf8').replace(/\n/g, '\r\n'));
    if (touch === 'title') fs.writeFileSync(mdFile, fs.readFileSync(mdFile, 'utf8').replace(/^# Release$/m, '# Release, renamed'));
    const before = fs.readFileSync(mdFile, 'utf8');
    if (touch === 'stat') {
      const real = fs.statSync;
      const m = t.mock.method(fs, 'statSync', function (f, ...rest) { if (String(f).endsWith('summary.md')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real.call(this, f, ...rest); });
      assert.equal(Commit.derive(ctx.dir), 'pending', 'unknown: nothing decided');
      m.mock.restore();
      assert.notEqual(history(ctx).pending, null, 'still pending, so it can follow once known');
      assert.equal(Commit.derive(ctx.dir), 'settled');
      assert.match(fs.readFileSync(mdFile, 'utf8'), /## Risks/);
    } else {
      assert.equal(Commit.derive(ctx.dir), 'edited', touch);
      assert.equal(fs.readFileSync(mdFile, 'utf8'), before, `${touch}: never written over`);
    }
  }
});

test('(b) backups: a growing sequence, non-matching kept copies are always kept by sequence (not by clock)', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  // Seven old kept copies with hand edits, their clock later than now (a clock that went back), and someone's own file.
  const name = (n) => `summary (kept 2030-01-01 10.15.00 #${n}).md`;
  for (let n = 1; n <= 7; n++) fs.writeFileSync(path.join(ctx.dir, name(n)), `edit ${n}\n`);
  fs.writeFileSync(path.join(ctx.dir, 'summary (edited by me).md'), 'not a Call.md backup\n');
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  ctx.rec.summaryIo = null;
  const io = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, o), beforeMove: (to) => fs.appendFileSync(to, '\nNote.\n') };
  Commit.derive(ctx.dir, { io }); // a new kept copy, #8, written now with an earlier clock
  const left = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  const seqs = left.map((f) => Number(/#(\d+)\)/.exec(f)[1])).sort((a, b) => a - b);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8], 'all non-matching kept copies are kept');
  assert.ok(fs.existsSync(path.join(ctx.dir, 'summary (edited by me).md')), 'a file not named exactly like a kept copy is never touched');
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), left.find((f) => f.includes('#8)')), 'the notice names the new one');
});

// ---- Codex round on (b): the four losses

test('(b) 1: an editor recreating summary.md after the move keeps its file; ours and the moved one are kept as backups', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const mdFile = path.join(ctx.dir, 'summary.md');
  const before = fs.readFileSync(mdFile, 'utf8');
  const io = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, o), afterMove: (to) => fs.writeFileSync(to, 'Recreated by my editor.\n') };
  assert.equal(Commit.derive(ctx.dir, { io }), 'pending');
  assert.equal(fs.readFileSync(mdFile, 'utf8'), 'Recreated by my editor.\n', 'their new file stays as summary.md');
  const all = fs.readdirSync(ctx.dir);
  const kept = all.filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f)).map((f) => fs.readFileSync(path.join(ctx.dir, f), 'utf8'));
  assert.ok(kept.includes(before), 'the moved file is kept');
  assert.ok(kept.some((p) => /## Risks/.test(p)), 'and ours is kept too, not written over theirs');
  assert.equal(all.some((f) => f.endsWith('.tmp') || f === Commit.IN_FLIGHT), false);
});

test('(b) 2: a moved file is never deleted or renamed twice; written to through an open handle during the move, it is kept and noticed', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  ctx.rec.summaryIo = null;
  const rename = fs.renameSync, link = fs.linkSync;
  let once = false;
  const appendOnce = (from, to) => {
    // The editor appends through its open handle just as the moved file is moved once to a kept copy.
    if (!once && String(from).endsWith(Commit.IN_FLIGHT) && String(to).includes('summary (kept ')) { once = true; fs.appendFileSync(from, '\nAppended through an open handle.\n'); }
  };
  t.mock.method(fs, 'linkSync', function (from, to) { appendOnce(from, to); return link.call(this, from, to); });
  t.mock.method(fs, 'renameSync', function (from, to) { appendOnce(from, to); return rename.call(this, from, to); });
  Commit.derive(ctx.dir);
  fs.linkSync.mock.restore();
  fs.renameSync.mock.restore();
  const kept = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  assert.equal(kept.length, 1);
  assert.match(fs.readFileSync(path.join(ctx.dir, kept[0]), 'utf8'), /Appended through an open handle\./);
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), kept[0], 'and the person is told');
});

test('(b) 4: an unknown read or stat while preparing a version stops before the history changes', async (t) => {
  const reply = (n) => ({ ...first, overview: [{ text: `Version ${n}.`, source: 0 }] });
  const ctx = await ready(t, { replies: [first, reply(2), reply(3), reply(4), reply(5), reply(6)] });
  for (let n = 2; n <= 5; n++) await ctx.rec.rewriteSummary(ctx.id, { instruction: `ask ${n}` }).job;
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 1).ok, true);
  const before = ctx.snapshot();
  const real = fs.statSync;
  let armed = false;
  const client = ctx.rec.client;
  ctx.rec.client = async () => { const c = await client(); return { generateText: async (...a) => { const r = await c.generateText(...a); armed = true; return r; } }; };
  t.mock.method(fs, 'statSync', function (f, ...rest) { if (armed && String(f).endsWith('summary.md')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real.call(this, f, ...rest); });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'ask 6' }).job;
  fs.statSync.mock.restore();
  assert.deepEqual(ctx.snapshot(), before, 'v2 still shown, nothing evicted, nothing written');
  assert.deepEqual(ctx.failed.at(-1), 'Couldn’t save the rewritten summary. The current one is kept.');
});

test('(b) notice: found from the kept file itself, so a crash before it was noted still tells; told only for a non-matching file', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const v1Bytes = fs.readFileSync(path.join(ctx.dir, 'summary.md'));
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const a = 'summary (kept 2026-12-22 10.15.07 #11).md', b = 'summary (kept 2026-12-22 10.15.09 #12).md', own = 'summary (kept 2026-12-22 10.15.07 #13).md';
  fs.writeFileSync(path.join(ctx.dir, a), 'edit a\n'); // kept, then a crash before anything else
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), a, 'recovered after the crash');
  fs.writeFileSync(path.join(ctx.dir, b), 'edit b\n');
  assert.equal(appData.summaryKeptEditSeen(ctx.root, ctx.id, a), true, 'the older one told');
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), b, 'the newer one is still to tell');
  fs.writeFileSync(path.join(ctx.dir, own), v1Bytes);
  assert.equal(appData.summaryKeptEditSeen(ctx.root, ctx.id, own), false, 'a copy matching a version in history is refused');
  assert.equal(appData.summaryKeptEditSeen(ctx.root, ctx.id, b), true);
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null);
});

test('copy fallback (linkSync ENOTSUP) never deletes the original file, keeping an append after the copy in a kept file', async (t) => {
  // Case A: append lands right after COPYFILE_EXCL copies summary.md.in-flight to summary.md.
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  ctx.rec.summaryIo = null;
  const mdFile = path.join(ctx.dir, 'summary.md'), aside = path.join(ctx.dir, Commit.IN_FLIGHT);
  fs.renameSync(mdFile, aside);
  const realLink = fs.linkSync, realCopy = fs.copyFileSync;
  const mLink = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); });
  let copied = false;
  const mCopy = t.mock.method(fs, 'copyFileSync', function (from, to, flags) {
    realCopy.call(this, from, to, flags);
    if (!copied && String(from) === aside && String(to) === mdFile) {
      copied = true;
      fs.appendFileSync(aside, '\nAppended after copy.\n');
    }
  });
  Commit.derive(ctx.dir);
  mCopy.mock.restore();
  mLink.mock.restore();
  assert.equal(copied, true, 'copy fallback ran');
  assert.match(fs.readFileSync(mdFile, 'utf8'), /The team agreed on Friday\./, 'summary.md restored');
  assert.equal(fs.existsSync(aside), false);
  const kept = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  assert.equal(kept.length, 1, 'original kept as a kept copy');
  assert.match(fs.readFileSync(path.join(ctx.dir, kept[0]), 'utf8'), /Appended after copy\./);
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), kept[0]);

  // Case B: an open file handle writes after settleInFlight returns; the kept copy is the same inode and is noticed.
  const c2 = await ready(t, { replies: [first, rewritten] });
  c2.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await c2.rec.rewriteSummary(c2.id, { instruction: 'Add risks' }).job;
  c2.rec.summaryIo = null;
  const md2 = path.join(c2.dir, 'summary.md'), aside2 = path.join(c2.dir, Commit.IN_FLIGHT);
  fs.renameSync(md2, aside2);
  const fd = fs.openSync(aside2, 'a');
  const mLink2 = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); });
  try {
    Commit.derive(c2.dir);
    fs.writeSync(fd, '\nLate fd append.\n');
  } finally {
    fs.closeSync(fd);
    mLink2.mock.restore();
  }
  assert.equal(fs.existsSync(aside2), false);
  const kept2 = fs.readdirSync(c2.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  assert.equal(kept2.length, 1, 'original kept once');
  assert.match(fs.readFileSync(path.join(c2.dir, kept2[0]), 'utf8'), /Late fd append\./, 'same inode preserved for open handle');
  assert.equal(appData.summaryKeptEdit(c2.root, c2.id), kept2[0], 'late write through open handle makes bytes mismatch and triggers notice');
  assert.ok(realLink);
});

test('two edits in the same second with an EBUSY listing on the second: defers without replacing #1, saves #2, and keptEdit names #2', async (t) => {
  const third = { ...first, overview: [{ text: 'Third version.', source: 0 }] };
  const ctx = await ready(t, { replies: [first, rewritten, third] });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T10:15:07Z') });
  t.after(() => t.mock.timers.reset());

  // First edit saved during v1 -> v2 swap, then acknowledged.
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  ctx.rec.summaryIo = null;
  const io1 = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, o), beforeMove: (to) => fs.appendFileSync(to, '\nEdit one.\n') };
  assert.equal(Commit.derive(ctx.dir, { io: io1 }), 'settled');
  const edit1 = appData.summaryKeptEdit(ctx.root, ctx.id);
  assert.match(edit1, / #1\)\.md$/);
  assert.equal(appData.summaryKeptEditSeen(ctx.root, ctx.id, edit1), true);
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null);

  // Second edit in the same second while readdirSync fails with EBUSY: defers and leaves #1 untouched.
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Third' }).job;
  ctx.rec.summaryIo = null;
  const realReaddir = fs.readdirSync;
  const mRead = t.mock.method(fs, 'readdirSync', function (p, ...rest) {
    if (String(p) === ctx.dir) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return realReaddir.call(this, p, ...rest);
  });
  const io2 = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, o), beforeMove: (to) => fs.appendFileSync(to, '\nEdit two.\n') };
  assert.equal(Commit.derive(ctx.dir, { io: io2 }), 'pending', 'defers instead of falling back to #1');
  assert.equal(fs.existsSync(path.join(ctx.dir, Commit.IN_FLIGHT)), true, 'in-flight file kept for retry');
  assert.match(fs.readFileSync(path.join(ctx.dir, edit1), 'utf8'), /Edit one\./, 'first backup untouched');
  mRead.mock.restore();

  // Once listing works (still the same second), the second edit settles under #2 and keptEdit names #2.
  assert.equal(Commit.derive(ctx.dir), 'settled');
  const edit2 = appData.summaryKeptEdit(ctx.root, ctx.id);
  assert.match(edit2, / #2\)\.md$/, 'second edit gets higher sequence #2');
  assert.notEqual(edit2, edit1);
  assert.match(fs.readFileSync(path.join(ctx.dir, edit1), 'utf8'), /Edit one\./);
  assert.match(fs.readFileSync(path.join(ctx.dir, edit2), 'utf8'), /Edit two\./);

  // Stale listing causing EEXIST on #1 and #2 bumps to #3 without replacing either existing backup.
  fs.writeFileSync(path.join(ctx.dir, Commit.IN_FLIGHT), 'Edit three.\n');
  let staleOnce = true;
  const mStale = t.mock.method(fs, 'readdirSync', function (p, ...rest) {
    if (staleOnce && String(p) === ctx.dir) { staleOnce = false; return []; }
    return realReaddir.call(this, p, ...rest);
  });
  assert.equal(Commit.derive(ctx.dir), 'settled');
  mStale.mock.restore();
  const edit3 = appData.summaryKeptEdit(ctx.root, ctx.id);
  assert.match(edit3, / #3\)\.md$/, 'EEXIST bumps sequence past #1 and #2');
  assert.match(fs.readFileSync(path.join(ctx.dir, edit1), 'utf8'), /Edit one\./);
  assert.match(fs.readFileSync(path.join(ctx.dir, edit2), 'utf8'), /Edit two\./);
  assert.match(fs.readFileSync(path.join(ctx.dir, edit3), 'utf8'), /Edit three\./);
});

test('interrupted backup move (link OK, unlink fails, retry): edit 1 survives, no duplicates, no empty files, keptEdit names newest', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const editName = (n) => `summary (kept 2026-12-22 10.15.0${n} #${n}).md`;
  for (let n = 1; n <= 4; n++) fs.writeFileSync(path.join(ctx.dir, editName(n)), `edit ${n}\n`);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.equal(appData.summaryKeptEditSeen(ctx.root, ctx.id, editName(4)), true);
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null);

  const aside = path.join(ctx.dir, Commit.IN_FLIGHT);
  fs.writeFileSync(aside, 'edit 5\n');
  const realUnlink = fs.unlinkSync;
  let failedOnce = false;
  const mUnlink = t.mock.method(fs, 'unlinkSync', function (target) {
    if (!failedOnce && String(target) === aside) {
      failedOnce = true;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return realUnlink.call(this, target);
  });
  assert.equal(Commit.derive(ctx.dir), 'pending', 'defers when removing the extra linked name fails');
  mUnlink.mock.restore();
  assert.equal(failedOnce, true);
  assert.ok(fs.existsSync(path.join(ctx.dir, editName(1))), 'edit 1 still exists');

  assert.equal(Commit.derive(ctx.dir), 'settled');
  const kept = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  const seqs = kept.map((f) => Number(/#(\d+)\)/.exec(f)[1])).sort((a, b) => a - b);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6], 'no duplicate kept file after retry (rewrite created #5)');
  assert.equal(fs.existsSync(aside), false);
  assert.equal(fs.readdirSync(ctx.dir).filter((f) => fs.statSync(path.join(ctx.dir, f)).size === 0).length, 0, 'no empty files');
  assert.equal(fs.readFileSync(path.join(ctx.dir, editName(1)), 'utf8'), 'edit 1\n');
  const newest = kept.find((f) => f.includes('#6)'));
  assert.equal(fs.readFileSync(path.join(ctx.dir, newest), 'utf8'), 'edit 5\n');
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), newest);
});

test('interrupted copy fallback (ENOTSUP, O_EXCL, rename fails, retry): edit 1 survives, placeholder filled, no duplicates or empty files', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten], trash: true });
  const v1Bytes = fs.readFileSync(path.join(ctx.dir, 'summary.md'));
  const editName = (n) => `summary (kept 2026-12-22 10.15.0${n} #${n}).md`;
  for (let n = 1; n <= 4; n++) fs.writeFileSync(path.join(ctx.dir, editName(n)), `edit ${n}\n`);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.equal(appData.summaryKeptEditSeen(ctx.root, ctx.id, editName(4)), true);

  const aside = path.join(ctx.dir, Commit.IN_FLIGHT);
  fs.writeFileSync(aside, 'edit 5\n');
  const realRename = fs.renameSync;
  let renameFailed = false;
  const mLink = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); });
  const mRename = t.mock.method(fs, 'renameSync', function (from, to) {
    if (!renameFailed && String(from) === aside && /summary \(kept .* #6\)\.md$/.test(String(to))) {
      renameFailed = true;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return realRename.call(this, from, to);
  });
  assert.equal(Commit.derive(ctx.dir), 'pending', 'defers when rename onto O_EXCL placeholder fails');
  mRename.mock.restore();
  assert.equal(renameFailed, true);
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null, '0-byte placeholder is never counted as a kept copy');
  assert.ok(fs.existsSync(path.join(ctx.dir, editName(1))), 'edit 1 still exists');

  assert.equal(Commit.derive(ctx.dir), 'settled');
  mLink.mock.restore();
  const kept = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  const seqs = kept.map((f) => Number(/#(\d+)\)/.exec(f)[1])).sort((a, b) => a - b);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6], 'placeholder reused with no duplicate (rewrite created #5)');
  assert.equal(fs.existsSync(aside), false);
  assert.equal(fs.readdirSync(ctx.dir).filter((f) => fs.statSync(path.join(ctx.dir, f)).size === 0).length, 0, 'no empty files left');
  assert.equal(fs.readFileSync(path.join(ctx.dir, editName(1)), 'utf8'), 'edit 1\n');
  const newest = kept.find((f) => f.includes('#6)'));
  assert.equal(fs.readFileSync(path.join(ctx.dir, newest), 'utf8'), 'edit 5\n');
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), newest);

  // An orphaned 0-byte placeholder blocks pruning of matching kept copies while present and is cleared on settle.
  const ownName = (n) => `summary (kept 2026-12-22 10.16.00 #${n}).md`;
  for (let n = 10; n <= 15; n++) fs.writeFileSync(path.join(ctx.dir, ownName(n)), v1Bytes);
  const orphan = path.join(ctx.dir, 'summary (kept 2026-12-22 10.16.00 #9).md');
  fs.writeFileSync(orphan, '');
  const realUnlink = fs.unlinkSync;
  const mBlock = t.mock.method(fs, 'unlinkSync', function (target) {
    if (String(target) === orphan) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return realUnlink.call(this, target);
  });
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true);
  ctx.rec.summaryIo = null;
  assert.equal(Commit.derive(ctx.dir, { trash: ctx.trash.trash }), 'pending', 'does not settle or prune while an empty placeholder remains');
  assert.equal(fs.existsSync(path.join(ctx.dir, ownName(10))), true, 'oldest matching copy untouched while placeholder remains');
  mBlock.mock.restore();
  assert.equal(Commit.derive(ctx.dir, { trash: ctx.trash.trash }), 'settled');
  await Commit.pruneIdle(ctx.dir);
  assert.equal(fs.existsSync(orphan), false, 'orphaned empty placeholder cleared on settle');
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 1).ok, true);
  await Commit.pruneIdle(ctx.dir);
  const ownSeqs = fs.readdirSync(ctx.dir)
    .filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f))
    .map((f) => ({ seq: Number(/#(\d+)\)/.exec(f)[1]), text: fs.readFileSync(path.join(ctx.dir, f), 'utf8') }))
    .filter((e) => !/^edit \d+\n$/.test(e.text))
    .map((e) => e.seq)
    .sort((a, b) => a - b);
  assert.deepEqual(ownSeqs, [13, 14, 15, 16, 17], 'once cleared, matching kept copies move to Trash leaving the top 5 by sequence');
});

test('12 hand-edited kept files plus 5 newest matching are retained; a 6th matching file goes to Trash', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten], trash: true });
  const v1Bytes = fs.readFileSync(path.join(ctx.dir, 'summary.md'));
  const keptName = (stamp, n) => `summary (kept ${stamp} #${n}).md`;
  for (let n = 1; n <= 12; n++) fs.writeFileSync(path.join(ctx.dir, keptName('2026-12-22 10.15.00', n)), `edit ${n}\n`);
  for (let n = 13; n <= 18; n++) fs.writeFileSync(path.join(ctx.dir, keptName('2030-01-01 10.15.00', n)), v1Bytes);
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  ctx.rec.summaryIo = null;
  assert.equal(Commit.derive(ctx.dir, { trash: ctx.trash.trash }), 'settled'); // writes 7th matching copy (#19)
  await Commit.pruneIdle(ctx.dir);
  const files = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  const editedSeqs = [], ownSeqs = [];
  for (const f of files) {
    const seq = Number(/#(\d+)\)/.exec(f)[1]);
    if (/^edit \d+\n$/.test(fs.readFileSync(path.join(ctx.dir, f), 'utf8'))) editedSeqs.push(seq);
    else ownSeqs.push(seq);
  }
  editedSeqs.sort((a, b) => a - b);
  ownSeqs.sort((a, b) => a - b);
  assert.deepEqual(editedSeqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 'all 12 hand-edited kept copies remain');
  assert.deepEqual(ownSeqs, [15, 16, 17, 18, 19], 'only the newest 5 matching copies remain');

  // Adding a 6th matching copy (#20) moves the oldest matching copy (#15) to Trash while retaining all 12 edits.
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true);
  await Commit.pruneIdle(ctx.dir);
  const after = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  const afterEditSeqs = [], afterOwnSeqs = [];
  for (const f of after) {
    const seq = Number(/#(\d+)\)/.exec(f)[1]);
    if (/^edit \d+\n$/.test(fs.readFileSync(path.join(ctx.dir, f), 'utf8'))) afterEditSeqs.push(seq);
    else afterOwnSeqs.push(seq);
  }
  assert.deepEqual(afterEditSeqs.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(afterOwnSeqs.sort((a, b) => a - b), [16, 17, 18, 19, 20]);
  assert.equal(ctx.trash.items.length, 3, '3 older matching copies moved to Trash');
});

test('Codex replay: append through old handle during move with ENOTSUP/O_EXCL/EBUSY survives 6+ later switches', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten], trash: true });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true);
  const mdFile = path.join(ctx.dir, 'summary.md'), aside = path.join(ctx.dir, Commit.IN_FLIGHT);
  const fd = fs.openSync(mdFile, 'a');
  const realRename = fs.renameSync;
  const mLink = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); });
  let failedOnce = false;
  const mRename = t.mock.method(fs, 'renameSync', function (from, to) {
    if (!failedOnce && String(from) === aside && /summary \(kept .* #\d+\)\.md$/.test(String(to))) {
      failedOnce = true;
      fs.writeSync(fd, '\nAppended through old handle during move.\n');
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return realRename.call(this, from, to);
  });
  try {
    // Switch v1 -> v2 while link fails with ENOTSUP, fd appends during move, and rename onto O_EXCL placeholder hits EBUSY.
    assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 1).ok, true);
    mRename.mock.restore();
    assert.equal(failedOnce, true);
    assert.equal(Commit.derive(ctx.dir, { trash: ctx.trash.trash }), 'settled');
    fs.writeSync(fd, '\nAppended again after settle.\n');
  } finally {
    fs.closeSync(fd);
    mLink.mock.restore();
  }
  const noticed = appData.summaryKeptEdit(ctx.root, ctx.id);
  assert.ok(noticed && /^summary \(kept .* #\d+\)\.md$/.test(noticed), 'kept edit noticed under neutral name');
  // Run 6 more switches (creating 6 more matching kept copies) and confirm the edited copy survives untouched.
  for (let i = 0; i < 6; i++) assert.equal(ctx.rec.selectSummaryVersion(ctx.id, i % 2).ok, true);
  await Commit.pruneIdle(ctx.dir);
  const savedPath = path.join(ctx.dir, noticed);
  assert.equal(fs.existsSync(savedPath), true, 'edited kept file survives 6+ later switches');
  const body = fs.readFileSync(savedPath, 'utf8');
  assert.match(body, /Appended through old handle during move\./);
  assert.match(body, /Appended again after settle\./);
  // Matching kept copies moved to Trash beyond 5 while the edited kept file remained.
  const allKept = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  assert.equal(allKept.length, 6, '5 matching kept copies + 1 edited kept copy');
});

test('failed unlink leaves exactly one name on retry (both moveToBackup and restore links)', async (t) => {
  // Site 1: moveToBackup hard-links IN_FLIGHT to summary (kept ... #n).md, then unlinkSync(IN_FLIGHT) fails once.
  const c1 = await ready(t, { replies: [first, rewritten] });
  await c1.rec.rewriteSummary(c1.id, { instruction: 'Add risks' }).job;
  const aside1 = path.join(c1.dir, Commit.IN_FLIGHT);
  fs.writeFileSync(aside1, 'single copy test\n');
  const realUnlink = fs.unlinkSync;
  let failed1 = false;
  const m1 = t.mock.method(fs, 'unlinkSync', function (target) {
    if (!failed1 && String(target) === aside1) { failed1 = true; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }
    return realUnlink.call(this, target);
  });
  assert.equal(Commit.derive(c1.dir), 'pending');
  m1.mock.restore();
  assert.equal(failed1, true);
  assert.equal(Commit.derive(c1.dir), 'settled');
  assert.equal(fs.existsSync(aside1), false);
  const matches1 = fs.readdirSync(c1.dir).filter((f) => f.includes('summary (kept ') && fs.readFileSync(path.join(c1.dir, f), 'utf8') === 'single copy test\n');
  assert.equal(matches1.length, 1, 'exactly one kept name remains');

  // Site 2: settleInFlight hard-links IN_FLIGHT back to missing summary.md, then unlinkSync(IN_FLIGHT) fails once.
  const c2 = await ready(t, { replies: [first, rewritten] });
  c2.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await c2.rec.rewriteSummary(c2.id, { instruction: 'Add risks' }).job;
  c2.rec.summaryIo = null;
  const md2 = path.join(c2.dir, 'summary.md'), aside2 = path.join(c2.dir, Commit.IN_FLIGHT);
  fs.renameSync(md2, aside2);
  let failed2 = false;
  const m2 = t.mock.method(fs, 'unlinkSync', function (target) {
    if (!failed2 && String(target) === aside2) { failed2 = true; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }
    return realUnlink.call(this, target);
  });
  assert.equal(Commit.derive(c2.dir), 'pending');
  m2.mock.restore();
  assert.equal(failed2, true);
  assert.equal(fs.existsSync(md2), true);
  assert.equal(fs.existsSync(aside2), true);
  assert.equal(Commit.derive(c2.dir), 'settled');
  assert.equal(fs.existsSync(aside2), false, 'extra in-flight name removed on retry');
  assert.equal(fs.readdirSync(c2.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f)).length, 1, 'only the swap kept copy exists; no duplicate from restore');
});

test('an unreadable or unstatable kept file defers pruning until readable again', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten], trash: true });
  const v1Bytes = fs.readFileSync(path.join(ctx.dir, 'summary.md'));
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const name = (n) => `summary (kept 2026-12-22 10.20.00 #${n}).md`;
  for (let n = 2; n <= 8; n++) fs.writeFileSync(path.join(ctx.dir, name(n)), v1Bytes);
  const blocked = path.join(ctx.dir, name(4));

  // Unreadable (EACCES) defers pruning completely.
  const realRead = fs.readFileSync;
  const mRead = t.mock.method(fs, 'readFileSync', function (target, ...rest) {
    if (String(target) === blocked) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return realRead.call(this, target, ...rest);
  });
  assert.equal(Commit.derive(ctx.dir, { trash: ctx.trash.trash }), 'settled');
  await Commit.pruneIdle(ctx.dir);
  mRead.mock.restore();
  assert.equal(fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f)).length, 8, 'nothing pruned while one kept file cannot be read');

  // Unstatable (EBUSY) also defers pruning completely.
  const realStat = fs.statSync;
  const mStat = t.mock.method(fs, 'statSync', function (target, ...rest) {
    if (String(target) === blocked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return realStat.call(this, target, ...rest);
  });
  assert.equal(Commit.derive(ctx.dir, { trash: ctx.trash.trash }), 'settled');
  await Commit.pruneIdle(ctx.dir);
  mStat.mock.restore();
  assert.equal(fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f)).length, 8, 'nothing pruned while one kept file cannot be stat\'d');

  // Once readable again, pruning moves older matching kept files to Trash, leaving the newest 5.
  assert.equal(Commit.derive(ctx.dir, { trash: ctx.trash.trash }), 'settled');
  await Commit.pruneIdle(ctx.dir);
  const leftSeqs = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f)).map((f) => Number(/#(\d+)\)/.exec(f)[1])).sort((a, b) => a - b);
  assert.deepEqual(leftSeqs, [4, 5, 6, 7, 8]);
});

test('byte-for-byte: a one-character edit in body, title, footer, or line endings is never pruned', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten], trash: true });
  const v1 = fs.readFileSync(path.join(ctx.dir, 'summary.md'), 'utf8');
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const variants = [
    ['summary (kept 2026-12-22 10.25.00 #10).md', v1.replace('Friday.', 'Friday!')],
    ['summary (kept 2026-12-22 10.25.00 #11).md', v1.replace('# Release', '# ReleasE')],
    ['summary (kept 2026-12-22 10.25.00 #12).md', v1.replace('Exported on', 'exported on')],
    ['summary (kept 2026-12-22 10.25.00 #13).md', `${v1}\n`],
    ['summary (kept 2026-12-22 10.25.00 #14).md', v1.replace(/\n/g, '\r\n')],
  ];
  for (const [name, text] of variants) fs.writeFileSync(path.join(ctx.dir, name), text);
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), variants[4][0], 'non-matching kept file is noticed');
  for (let i = 0; i < 6; i++) assert.equal(ctx.rec.selectSummaryVersion(ctx.id, i % 2).ok, true);
  await Commit.pruneIdle(ctx.dir);
  for (const [name, text] of variants) {
    assert.equal(fs.existsSync(path.join(ctx.dir, name)), true, `${name} must never be pruned`);
    assert.equal(fs.readFileSync(path.join(ctx.dir, name), 'utf8'), text);
  }
  const allKept = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  assert.equal(allKept.length, variants.length + 5, 'all 5 one-char edits plus 5 newest matching kept files remain');
});

test('own_hashes ledger: 10 rewrites with switches and no hand edit give no notice ever and keep at most 5 copies', async (t) => {
  const version = (n) => ({ ...first, overview: [{ text: `Rewrite ${n}.`, source: 0 }] });
  const replies = [first, ...Array.from({ length: 10 }, (_, i) => version(i + 2))];
  const ctx = await ready(t, { replies, trash: true });
  const keptFiles = () => fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  const check = async (step) => {
    await Commit.pruneIdle(ctx.dir);
    assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null, `${step}: never show a false kept-edit notice`);
    assert.ok(keptFiles().length <= Commit.KEEP_BACKUPS, `${step}: kept copies stay <= ${Commit.KEEP_BACKUPS} (got ${keptFiles().length})`);
  };
  for (let n = 1; n <= 10; n++) {
    await ctx.rec.rewriteSummary(ctx.id, { instruction: `ask ${n}` }).job;
    await check(`after rewrite ${n}`);
    if (n % 2 === 0) {
      assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true);
      await check(`after switch to v1 (${n})`);
      assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 2).ok, true);
      await check(`after switch to index 2 (${n})`);
      assert.equal(ctx.rec.selectSummaryVersion(ctx.id, appData.summaryVersions(ctx.root, ctx.id).count - 1).ok, true);
      await check(`after switch back to latest (${n})`);
    }
  }
  assert.equal(keptFiles().length, Commit.KEEP_BACKUPS);
});

test('own_hashes ledger: 10 rewrites with switches and one hand edit notices only that file and keeps it', async (t) => {
  const version = (n) => ({ ...first, overview: [{ text: `Edit run ${n}.`, source: 0 }] });
  const replies = [first, ...Array.from({ length: 10 }, (_, i) => version(i + 2))];
  const ctx = await ready(t, { replies, trash: true });
  const keptFiles = () => fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  // Produce one real hand edit during the v1 -> v2 swap.
  ctx.rec.summaryIo = failAt('summary.md', 'ENOSPC', t);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'ask 1' }).job;
  ctx.rec.summaryIo = null;
  const io = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, o), beforeMove: (to) => fs.appendFileSync(to, '\nMy one hand edit.\n') };
  assert.equal(Commit.derive(ctx.dir, { io, trash: ctx.trash.trash }), 'settled');
  await Commit.pruneIdle(ctx.dir);
  const editedName = appData.summaryKeptEdit(ctx.root, ctx.id);
  assert.ok(editedName && /^summary \(kept .* #\d+\)\.md$/.test(editedName));
  // Leave the hand edit unacknowledged across evictions: it remains the only noticed file.
  for (let n = 2; n <= 6; n++) {
    await ctx.rec.rewriteSummary(ctx.id, { instruction: `ask ${n}` }).job;
    await Commit.pruneIdle(ctx.dir);
    assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), editedName, `rewrite ${n}: still only the hand edit`);
    assert.ok(keptFiles().length <= Commit.KEEP_BACKUPS + 1);
  }
  assert.equal(appData.summaryKeptEditSeen(ctx.root, ctx.id, editedName), true);
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null);
  // Continue past 10 total rewrites and version switches: no other notice fires and the edited copy stays.
  for (let n = 7; n <= 10; n++) {
    await ctx.rec.rewriteSummary(ctx.id, { instruction: `ask ${n}` }).job;
    await Commit.pruneIdle(ctx.dir);
    assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null, `rewrite ${n}: no false notice`);
    assert.equal(ctx.rec.selectSummaryVersion(ctx.id, n % 3).ok, true);
    await Commit.pruneIdle(ctx.dir);
    assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null, `switch ${n}: no false notice`);
    assert.ok(keptFiles().length <= Commit.KEEP_BACKUPS + 1);
  }
  const saved = path.join(ctx.dir, editedName);
  assert.equal(fs.existsSync(saved), true, 'hand-edited copy survives');
  assert.match(fs.readFileSync(saved, 'utf8'), /My one hand edit\./);
});

test('own_hashes ledger: shrinks as evicted copies are pruned, and an invalid ledger defers pruning and notices', async (t) => {
  const version = (n) => ({ ...first, overview: [{ text: `Ledger v${n}.`, source: 0 }] });
  const replies = [first, ...Array.from({ length: 6 }, (_, i) => version(i + 2))];
  const ctx = await ready(t, { replies, trash: true });
  const v1Bytes = fs.readFileSync(path.join(ctx.dir, 'summary.md'));
  for (let n = 2; n <= 5; n++) {
    await ctx.rec.rewriteSummary(ctx.id, { instruction: `v${n}` }).job;
    await Commit.pruneIdle(ctx.dir);
  }
  assert.equal(history(ctx).own_hashes, undefined, 'no evictions yet');

  // Evict v2 while its kept copy (#2) is still among the newest 5 on disk.
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'v6' }).job;
  await Commit.pruneIdle(ctx.dir);
  const v2Copy = fs.readdirSync(ctx.dir).find((f) => /^summary \(kept .* #2\)\.md$/.test(f));
  assert.ok(v2Copy, '#2 (v2) still on disk');
  const v2Hash = Commit.fullHash(fs.readFileSync(path.join(ctx.dir, v2Copy)));
  const afterV6 = history(ctx).own_hashes || [];
  assert.ok(afterV6.includes(v2Hash), 'evicted v2 digest moved into own_hashes');

  // Evict v3 while both #2 (v2) and #3 (v3) stay among the newest 5 on disk.
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'v7' }).job;
  await Commit.pruneIdle(ctx.dir);
  const v3Copy = fs.readdirSync(ctx.dir).find((f) => /^summary \(kept .* #3\)\.md$/.test(f));
  assert.ok(v3Copy, '#3 (v3) still on disk');
  const v3Hash = Commit.fullHash(fs.readFileSync(path.join(ctx.dir, v3Copy)));
  const afterV7 = history(ctx).own_hashes || [];
  assert.ok(afterV7.includes(v2Hash) && afterV7.includes(v3Hash), 'both evicted digests tracked');
  assert.equal(afterV7.length, 2, 'Phase 2 keeps only evicted digests present on disk');

  // Switch once -> #2 (v2) moves to Trash, so v2Hash drops from own_hashes while v3Hash remains.
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true);
  await Commit.pruneIdle(ctx.dir);
  assert.equal(fs.existsSync(path.join(ctx.dir, v2Copy)), false, '#2 moved to Trash');
  const afterPrune1 = history(ctx).own_hashes || [];
  assert.equal(afterPrune1.includes(v2Hash), false, 'pruned v2 digest dropped from ledger');
  assert.equal(afterPrune1.includes(v3Hash), true, 'still-present v3 digest kept in ledger');
  assert.ok(afterPrune1.length < afterV7.length, 'ledger shrank after prune');

  // One more switch -> #3 (v3) moves to Trash too, so own_hashes shrinks to empty and is omitted.
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 4).ok, true);
  await Commit.pruneIdle(ctx.dir);
  assert.equal(fs.existsSync(path.join(ctx.dir, v3Copy)), false, '#3 moved to Trash');
  assert.equal(history(ctx).own_hashes, undefined, 'ledger emptied once no evicted copy remains');
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null);

  // Invalid own_hashes ledger is rejected by parseVersions, suppresses notices, and defers pruning.
  const file = path.join(ctx.dir, V.VERSIONS_JSON);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const extra = (n) => `summary (kept 2026-12-22 10.30.00 #${n}).md`;
  for (let n = 20; n <= 23; n++) fs.writeFileSync(path.join(ctx.dir, extra(n)), v1Bytes);
  const beforeCount = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f)).length;
  assert.ok(beforeCount > Commit.KEEP_BACKUPS);
  for (const bad of [['not-a-hash'], 'corrupt']) {
    const raw = { ...saved, own_hashes: bad };
    assert.equal(V.parseVersions(raw), null);
    fs.writeFileSync(file, JSON.stringify(raw, null, 2));
    assert.equal(Commit.derive(ctx.dir, { trash: ctx.trash.trash }), 'unreadable');
    await Commit.pruneIdle(ctx.dir);
    assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null);
    assert.equal(fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f)).length, beforeCount, 'nothing pruned with invalid ledger');
  }
});

test('trash: resolves asynchronously without blocking and coalesces rapid triggers to one active prune per folder', async (t) => {
  let active = 0, maxActive = 0, calls = 0;
  const ctx = await ready(t, {
    replies: [first, rewritten],
    trash: async (file) => {
      calls++;
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      const trashDir = path.join(path.dirname(file), '..', '.trash');
      fs.mkdirSync(trashDir, { recursive: true });
      fs.renameSync(file, path.join(trashDir, `${calls}-${path.basename(file)}`));
      active--;
    },
  });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  for (let i = 0; i < 8; i++) assert.equal(ctx.rec.selectSummaryVersion(ctx.id, i % 2).ok, true);
  // Switches return immediately without blocking on async trash.
  assert.equal(active <= 1, true);
  await Commit.pruneIdle(ctx.dir);
  assert.equal(maxActive, 1, 'at most one active prune pass per call folder');
  const left = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  assert.equal(left.length, Commit.KEEP_BACKUPS);
  assert.ok(calls >= 4, 'older copies moved to Trash');
  assert.equal(fs.readdirSync(path.join(ctx.root, '.trash')).length, calls, 'all moved copies exist intact in Trash');
});

test('trash: rejection keeps the file and own_hashes digest and stays silent', async (t) => {
  const version = (n) => ({ ...first, overview: [{ text: `Reject v${n}.`, source: 0 }] });
  const replies = [first, ...Array.from({ length: 6 }, (_, i) => version(i + 2))];
  let rejected = 0;
  const ctx = await ready(t, {
    replies,
    trash: async () => { rejected++; throw new Error('no trash daemon'); },
  });
  for (let n = 2; n <= 7; n++) await ctx.rec.rewriteSummary(ctx.id, { instruction: `v${n}` }).job;
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true);
  await Commit.pruneIdle(ctx.dir);
  assert.ok(rejected > 0, 'trash was attempted and rejected');
  const kept = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  assert.equal(kept.length, 7, 'all kept copies stay on disk after rejection');
  assert.ok(Array.isArray(history(ctx).own_hashes) && history(ctx).own_hashes.length >= 2, 'own_hashes digests retained');
  assert.deepEqual(ctx.failed, [], 'trash rejection stays silent');
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null, 'no false kept-edit notice');
});

test('trash: without trash injected (CLI, MCP, Linux without trash), keeps every copy and digest', async (t) => {
  const version = (n) => ({ ...first, overview: [{ text: `NoTrash v${n}.`, source: 0 }] });
  const replies = [first, ...Array.from({ length: 6 }, (_, i) => version(i + 2))];
  const ctx = await ready(t, { replies }); // no trash option
  for (let n = 2; n <= 7; n++) await ctx.rec.rewriteSummary(ctx.id, { instruction: `v${n}` }).job;
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true);
  await Commit.pruneIdle(ctx.dir);
  const kept = fs.readdirSync(ctx.dir).filter((f) => /^summary \(kept .* #\d+\)\.md$/.test(f));
  assert.equal(kept.length, 7, 'all copies stay when no trash is available');
  assert.ok(Array.isArray(history(ctx).own_hashes) && history(ctx).own_hashes.length >= 2, 'own_hashes digests stay');
  assert.equal(appData.summaryKeptEdit(ctx.root, ctx.id), null);
});

test('trash: own_hashes shrinks only after trash resolves and stat confirms ENOENT', async (t) => {
  const version = (n) => ({ ...first, overview: [{ text: `Confirm v${n}.`, source: 0 }] });
  const replies = [first, ...Array.from({ length: 6 }, (_, i) => version(i + 2))];
  let mode = 'noop';
  let releasePending = null, pendingStarted = null;
  const started = new Promise((r) => { pendingStarted = r; });
  const trashDir = () => path.join(ctx.root, '.trash');
  let heldOnce = false;
  const ctx = await ready(t, {
    replies,
    trash: async (file) => {
      if (mode === 'hold' && !heldOnce) {
        heldOnce = true;
        pendingStarted();
        await new Promise((r) => { releasePending = r; });
        fs.mkdirSync(trashDir(), { recursive: true });
        fs.renameSync(file, path.join(trashDir(), path.basename(file)));
        return;
      }
      if (mode === 'noop') return; // resolves without removing the file
      fs.mkdirSync(trashDir(), { recursive: true });
      fs.renameSync(file, path.join(trashDir(), path.basename(file)));
    },
  });
  for (let n = 2; n <= 7; n++) await ctx.rec.rewriteSummary(ctx.id, { instruction: `v${n}` }).job;
  await Commit.pruneIdle(ctx.dir);
  const v2Copy = fs.readdirSync(ctx.dir).find((f) => /^summary \(kept .* #2\)\.md$/.test(f));
  const v2Hash = Commit.fullHash(fs.readFileSync(path.join(ctx.dir, v2Copy)));

  // 1. Resolve with file still present (no ENOENT): digest stays.
  assert.equal(ctx.rec.selectSummaryVersion(ctx.id, 0).ok, true);
  await Commit.pruneIdle(ctx.dir);
  assert.equal(fs.existsSync(path.join(ctx.dir, v2Copy)), true);
  assert.equal((history(ctx).own_hashes || []).includes(v2Hash), true, 'digest retained when stat does not report ENOENT');

  // 2. While trash is still pending: digest stays.
  mode = 'hold';
  const p = Commit.pruneBackups(ctx.dir, { trash: ctx.rec.d.trash });
  await started;
  assert.equal((history(ctx).own_hashes || []).includes(v2Hash), true, 'digest retained while trash is pending');
  releasePending();
  await p;

  // 3. Once trash resolved and ENOENT was confirmed: digest drops.
  assert.equal(fs.existsSync(path.join(ctx.dir, v2Copy)), false);
  assert.equal((history(ctx).own_hashes || []).includes(v2Hash), false, 'digest dropped after resolved trash and ENOENT');
});

test('trash: Codex race (append after pruneBackups read) moves the appended copy to Trash instead of deleting it', async (t) => {
  const trashBox = { dir: '', items: [] };
  const ctx = await ready(t, { replies: [first, rewritten], trash: true });
  trashBox.dir = ctx.trash.dir;
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const v1Bytes = fs.readFileSync(path.join(ctx.dir, 'summary.md'));
  const targetName = 'summary (kept 2026-12-22 10.40.00 #2).md';
  const targetPath = path.join(ctx.dir, targetName);
  fs.writeFileSync(targetPath, v1Bytes);
  for (let n = 3; n <= 7; n++) fs.writeFileSync(path.join(ctx.dir, `summary (kept 2026-12-22 10.40.00 #${n}).md`), v1Bytes);

  const fd = fs.openSync(targetPath, 'a');
  let appended = false;
  const trashWithRace = async (file) => {
    if (!appended && path.basename(file) === targetName) {
      appended = true;
      // Append lands after pruneBackups already read matching bytes, right before trash moves the file.
      fs.writeSync(fd, '\nAppended between read and trash.\n');
    }
    return ctx.trash.trash(file);
  };
  try {
    await Commit.pruneBackups(ctx.dir, { trash: trashWithRace });
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(appended, true, 'race append ran between read and trash');
  assert.equal(fs.existsSync(targetPath), false, 'moved out of call folder');
  const trashed = ctx.trash.items.find((e) => path.basename(e.from) === targetName);
  assert.ok(trashed && fs.existsSync(trashed.to), 'file exists in Trash, never deleted');
  assert.match(fs.readFileSync(trashed.to, 'utf8'), /Appended between read and trash\./, 'appended edit survived in Trash');
});
