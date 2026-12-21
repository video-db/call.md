'use strict';
require('./temp.cjs');

// A summary version is one commit across summary.md, summary.json and summary-versions.json (lib/summary-commit.js):
// a failed write puts everything back, a failed roll-back is finished on the next read (also after a restart), the
// history is seeded only when it doesn't exist, a hand edit to summary.md wins at every rename attempt, and only a
// Rewrite may add an extra section or an order, on every engine.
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
const FILES = ['summary.md', 'summary.json', V.VERSIONS_JSON, Commit.JOURNAL];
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
    remove: (file) => fs.unlinkSync(file),
  };
}

async function ready(t, opts) {
  const ctx = fixture(t, opts);
  await ctx.rec.summarizeMeeting(ctx.id);
  assert.equal(ctx.json().status, 'ready');
  return ctx;
}

for (const target of ['summary.md', V.VERSIONS_JSON, 'summary.json', Commit.JOURNAL]) {
  test(`a full disk at ${target} during a rewrite leaves every file exactly as it was, version 1 included`, async (t) => {
    const ctx = await ready(t, { replies: [first, rewritten] });
    const before = ctx.snapshot();
    ctx.rec.summaryIo = failingIo((file) => file === target);
    await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
    assert.deepEqual(ctx.snapshot(), before);
    assert.deepEqual(ctx.failed, ['Couldn’t save the rewritten summary. The current one is kept.']);
    assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 1);
    // And it works once there is room again.
    ctx.rec.summaryIo = null;
    await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
    assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 2);
    assert.equal(ctx.json().markdown_hash, S.summaryBodyHash(ctx.snapshot()['summary.md']));
  });
}

test('a failed switch between versions puts summary.md and the history back', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const before = ctx.snapshot();
  ctx.rec.summaryIo = failingIo((file) => file === 'summary.json');
  assert.deepEqual(ctx.rec.selectSummaryVersion(ctx.id, 0), { ok: false, message: 'Couldn’t switch to that version. Try again.' });
  assert.deepEqual(ctx.snapshot(), before);
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).current, 1);
});

test('when putting back fails too, the journal stays, and the next read after a restart undoes the commit', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const before = ctx.snapshot();
  // The disk fills after summary.md is written: the history fails, and so does restoring summary.md.
  ctx.rec.summaryIo = failingIo((file, n) => (file === V.VERSIONS_JSON) || (file === 'summary.md' && n > 1));
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const stuck = ctx.snapshot();
  assert.notEqual(stuck[Commit.JOURNAL], null, 'the journal is kept to finish later');
  assert.notEqual(stuck['summary.md'], before['summary.md'], 'summary.md could not be put back yet');
  // A restart: a new recorder, and the call page reading the call, with room on the disk again.
  const rec = ctx.restart();
  appData.callDetail(ctx.root, ctx.id);
  assert.deepEqual(ctx.snapshot(), before, 'everything is as it was before the rewrite');
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready', 'the summary shows, not "Your saved summary is kept"');
  ctx.queue.splice(0, ctx.queue.length, rewritten);
  await rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 2);
});

test('a crash after all three files were written only removes the journal on recovery', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, o), remove: (f) => { if (f.endsWith(Commit.JOURNAL)) throw enospc(); fs.unlinkSync(f); } };
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const written = ctx.snapshot();
  assert.notEqual(written[Commit.JOURNAL], null);
  assert.equal(Commit.recoverSummary(ctx.dir), 'completed');
  assert.deepEqual(ctx.snapshot(), { ...written, [Commit.JOURNAL]: null });
  assert.equal(ctx.json().summary.extra.title, 'Risks');
});

test('recovery never replaces a summary.md the person edited after a commit was interrupted', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const before = ctx.snapshot();
  ctx.rec.summaryIo = failingIo((file, n) => (file === V.VERSIONS_JSON) || (file === 'summary.md' && n > 1));
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  fs.writeFileSync(path.join(ctx.dir, 'summary.md'), 'My own notes.\n');
  assert.equal(Commit.recoverSummary(ctx.dir), 'rolled-back');
  const after = ctx.snapshot();
  assert.equal(after['summary.md'], 'My own notes.\n');
  assert.equal(after['summary.json'], before['summary.json']);
  assert.equal(after[Commit.JOURNAL], null);
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.reason, 'existing', 'their text is the summary now');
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

test('an edit to summary.md between two rename attempts aborts the commit, and the edit wins', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const before = ctx.snapshot();
  let attempts = 0;
  const busyOnce = (from, to) => {
    attempts++;
    if (attempts === 1) {
      fs.writeFileSync(to, 'Edited while Call.md was saving.\n'); // the person saves in their editor
      throw Object.assign(new Error('busy'), { code: 'EBUSY' }); // and the system refuses the first rename for a moment
    }
    fs.renameSync(from, to);
  };
  ctx.rec.summaryIo = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, { ...o, ...(f.endsWith('summary.md') ? { rename: busyOnce } : {}) }), remove: (f) => fs.unlinkSync(f) };
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.equal(attempts, 1, 'the second attempt never renames over the edit');
  const after = ctx.snapshot();
  assert.equal(after['summary.md'], 'Edited while Call.md was saving.\n');
  assert.equal(after['summary.json'], before['summary.json']);
  assert.equal(after[V.VERSIONS_JSON], null);
  assert.equal(after[Commit.JOURNAL], null);
  assert.deepEqual(ctx.failed, [], 'their edit is not a failure to report');
  assert.equal(fs.readdirSync(ctx.dir).some((f) => f.endsWith('.tmp')), false, 'no temp file left');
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

// ---- round 2

test('an interrupted commit whose new summary.md the person re-headed is finished, never rolled back: the history stays', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  ctx.rec.summaryIo = failingIo((file, n) => (file === V.VERSIONS_JSON) || (file === 'summary.md' && n > 1));
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const mdFile = path.join(ctx.dir, 'summary.md');
  const headed = fs.readFileSync(mdFile, 'utf8').replace(/^# Release$/m, '# Release (renamed by me)');
  fs.writeFileSync(mdFile, headed);
  assert.equal(Commit.recoverSummary(ctx.dir), 'completed');
  assert.equal(fs.readFileSync(mdFile, 'utf8'), headed, 'their header stays');
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 2, 'the history is kept, not deleted');
  assert.equal(ctx.json().markdown_hash, S.summaryBodyHash(headed), 'summary.json matches the body under their header');
  assert.equal(ctx.json().summary.extra.title, 'Risks');
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready');
});

test('a stale journal is never replayed over a later version: it is dropped and the files stay as they are', async (t) => {
  const third = { ...first, overview: [{ text: 'Third version.', source: 0 }] };
  const ctx = await ready(t, { replies: [first, rewritten, third] });
  const v1 = ctx.snapshot();
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const v2 = ctx.snapshot();
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Third' }).job;
  const v3 = ctx.snapshot();
  const pick = (snap) => ({ md: snap['summary.md'], versions: snap[V.VERSIONS_JSON], json: snap['summary.json'] });
  // A journal left from the v1 → v2 commit, now over v3.
  fs.writeFileSync(path.join(ctx.dir, Commit.JOURNAL), JSON.stringify({ at: 1, prev: pick(v1), next: pick(v2) }));
  assert.equal(Commit.recoverSummary(ctx.dir), 'stale');
  assert.deepEqual(ctx.snapshot(), v3, 'v3 untouched, and the journal gone');
  // The same through a read of the call, and through the next Rewrite.
  fs.writeFileSync(path.join(ctx.dir, Commit.JOURNAL), JSON.stringify({ at: 1, prev: pick(v1), next: pick(v2) }));
  appData.callDetail(ctx.root, ctx.id);
  assert.deepEqual(ctx.snapshot(), v3);
  assert.match(ctx.snapshot()['summary.md'], /Third version\./);
});

test('Copy summary, Share and Connect never get a commit\'s unfinished text', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  const before = ctx.snapshot();
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const after = ctx.snapshot();
  const plant = () => {
    // Mid-commit as a crash leaves it: the new summary.md written, the history and summary.json not yet.
    for (const [name, text] of [['summary.md', after['summary.md']], ['summary.json', before['summary.json']]]) fs.writeFileSync(path.join(ctx.dir, name), text);
    fs.rmSync(path.join(ctx.dir, V.VERSIONS_JSON), { force: true });
    fs.writeFileSync(path.join(ctx.dir, Commit.JOURNAL), JSON.stringify({ at: 1, prev: { md: before['summary.md'], versions: null, json: before['summary.json'] }, next: { md: after['summary.md'], versions: after[V.VERSIONS_JSON], json: after['summary.json'] } }));
  };
  const plain = (text) => text.replace(/\n---\n\*Exported on [^\n]+\*\s*$/, '').trim();
  plant();
  assert.doesNotMatch(appData.summaryMarkdown(ctx.root, ctx.id), /## Risks/, 'Copy summary');
  plant();
  assert.equal(require('../lib/review').loadMeeting(ctx.dir).summary, before['summary.md'], 'the page, Share and Connect read loadMeeting');
  // When the commit can't be settled yet (the disk is still full), readers get the text from before it.
  plant();
  const stuck = { write: () => { throw enospc(); }, remove: () => { throw enospc(); } };
  assert.equal(plain(Commit.committedMarkdown(ctx.dir, { io: stuck })), plain(before['summary.md']));
  assert.doesNotMatch(Commit.committedMarkdown(ctx.dir, { io: stuck }), /## Risks/);
});

test('a history with a null or malformed item anywhere is invalid: refused and left untouched', async (t) => {
  const ok = { overview: [{ text: 'x', at: 1, quote: 'q' }], keyPoints: [], decisions: [], actionItems: [] };
  const bad = [
    { ...ok, overview: [null] }, { ...ok, overview: [{ text: 'x', at: 1 }, null] }, { ...ok, decisions: [null] },
    { ...ok, actionItems: [{ text: '', at: 1 }] }, { ...ok, keyPoints: [{ text: 'x', at: 'soon' }] }, { ...ok, keyPoints: 'x' },
    { ...ok, extra: { title: 'Risks', items: [null] } }, { ...ok, extra: { title: '', items: [{ text: 'x', at: 1 }] } }, { ...ok, extra: [] },
    { ...ok, order: ['overview'] }, { ...ok, order: ['decisions', 'decisions'] },
  ];
  assert.ok(V.parseVersions({ versions: [{ summary: ok }], current: 0 }));
  for (const summary of bad) assert.equal(V.parseVersions({ versions: [{ summary: ok }, { summary }], current: 0 }), null, JSON.stringify(summary));
  assert.equal(V.parseVersions({ versions: [null], current: 0 }), null);
  const ctx = await ready(t, { replies: [first, rewritten] });
  const file = path.join(ctx.dir, V.VERSIONS_JSON);
  fs.writeFileSync(file, JSON.stringify({ versions: [{ summary: ok }, { summary: { ...ok, overview: [null] } }], current: 0 }));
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

// ---- round 3: a completed commit is only ever finished, never undone

function journalStuck(ctx) {
  // The commit itself succeeds, but removing its journal is refused (EBUSY): the journal stays behind.
  ctx.rec.summaryIo = { write: (f, text, o) => store.writeFileAtomic(f, text, undefined, o), remove: (f) => { if (f.endsWith(Commit.JOURNAL)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); fs.unlinkSync(f); } };
}

test('a completed rewrite whose journal stayed, then a recording link in the header: recovery keeps v2, its history and the link', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  journalStuck(ctx);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  assert.notEqual(ctx.snapshot()[Commit.JOURNAL], null);
  const done = ctx.snapshot();
  // linkRecordingInSummary's change, made before anything recovered (as Codex ran it): only the header moves.
  const mdFile = path.join(ctx.dir, 'summary.md');
  const linked = done['summary.md'].replace(/^(\*\*Duration:\*\*.*)$/m, '$1\n**Recording:** [Watch the recording](https://console.videodb.io/player/linked)');
  fs.writeFileSync(mdFile, linked);
  appData.callDetail(ctx.root, ctx.id);
  const after = ctx.snapshot();
  assert.equal(after['summary.md'], linked, 'the link stays');
  assert.equal(after['summary.json'], done['summary.json'], 'v2 stays');
  assert.equal(after[V.VERSIONS_JSON], done[V.VERSIONS_JSON], 'the history stays');
  assert.equal(after[Commit.JOURNAL], null);
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready', 'shown, not "Your saved summary is kept"');
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 2);
});

test('a completed rewrite whose journal stayed, then the person\'s own edit: their edit and the completed version both stay', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  journalStuck(ctx);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const done = ctx.snapshot();
  fs.writeFileSync(path.join(ctx.dir, 'summary.md'), `${done['summary.md']}\nMy own notes.\n`);
  assert.equal(Commit.recoverSummary(ctx.dir), 'completed');
  const after = ctx.snapshot();
  assert.match(after['summary.md'], /My own notes\./);
  assert.equal(after['summary.json'], done['summary.json'], 'the completed v2 is never put back to v1');
  assert.equal(after[V.VERSIONS_JSON], done[V.VERSIONS_JSON]);
  assert.equal(after[Commit.JOURNAL], null);
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.reason, 'existing', 'their file is the summary now');
});

test('the recording link waits while a commit can\'t be settled, and goes in once it is', async (t) => {
  const ctx = await ready(t, { replies: [first, rewritten] });
  journalStuck(ctx);
  await ctx.rec.rewriteSummary(ctx.id, { instruction: 'Add risks' }).job;
  const mdFile = path.join(ctx.dir, 'summary.md');
  const before = fs.readFileSync(mdFile, 'utf8');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (String(file).endsWith(V.VERSIONS_JSON)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return read.call(this, file, ...rest);
  });
  ctx.rec.linkRecordingInSummary(ctx.dir, 'https://console.videodb.io/player/linked');
  fs.readFileSync.mock.restore();
  assert.equal(fs.readFileSync(mdFile, 'utf8'), before, 'nothing written while the commit is pending');
  ctx.rec.linkRecordingInSummary(ctx.dir, 'https://console.videodb.io/player/linked');
  assert.match(fs.readFileSync(mdFile, 'utf8'), /\[Watch the recording\]\(https:\/\/console\.videodb\.io\/player\/linked\)/);
  assert.equal(ctx.snapshot()[Commit.JOURNAL], null);
  assert.equal(appData.callDetail(ctx.root, ctx.id).summaryData.status, 'ready');
  assert.equal(appData.summaryVersions(ctx.root, ctx.id).count, 2);
});
