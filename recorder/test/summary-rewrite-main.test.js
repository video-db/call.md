'use strict';

// Rewrite in main.js: the call page's state (why Rewrite can't run, its engine's note, the last instructions) and the
// two window actions, which only pass the person's words on and never start a rewrite for a call that isn't there.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const SummaryVersions = require('../lib/summary-versions');
const summaryEngines = require('../lib/summary-engines');
const { LANGUAGES } = require('../lib/languages');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const stateSource = main.match(/function summaryRewriteState\(id, model\) \{[\s\S]*?\n\}/)[0];
const actionCases = main.match(/    case 'rewrite-summary': \{[\s\S]*?\n    case 'retry-summary':/)[0].replace(/\n    case 'retry-summary':$/, '');

function context({ settings = {}, signedIn = true, running = false, versions = null, here = true, rewrite = { ok: true }, select = { ok: true } } = {}) {
  const calls = [];
  let saved = { ...settings };
  const ctx = vm.createContext({
    SummaryVersions, summaryEngines, LANGUAGES, DATA: '/data',
    getSettings: () => saved,
    setSettings: (patch) => { calls.push(['setSettings', patch]); saved = { ...saved, ...patch }; },
    auth: { status: () => ({ signedIn }) },
    recorder: {
      summaryRewriting: () => running, reviewOptions: () => ({}),
      rewriteSummary: (id, opts) => { calls.push(['rewrite', id, opts]); return rewrite; },
      selectSummaryVersion: (id, index) => { calls.push(['select', id, index]); return select; },
    },
    appData: { summaryVersions: () => versions, summaryKeptEdit: () => null, callDir: () => (here ? '/data/call' : null), callDetail: () => ({ summaryData: { status: 'ready' } }) },
  });
  vm.runInContext(stateSource, ctx);
  vm.runInContext(`async function inner(msg) { switch (msg.type) {\n${actionCases}\n } }`, ctx);
  // The reply as the window gets it: plain data (and objects from this test's realm, so deepEqual compares them).
  ctx.act = async (msg) => JSON.parse(JSON.stringify(await ctx.inner(msg)));
  return { ctx, calls, saved: () => saved };
}

test('the page state: ready and signed in can rewrite; signed out on VideoDB fades it; an edited summary hides it', () => {
  const ready = { summaryData: { status: 'ready' } };
  const a = context({ settings: { summary_recent: ['Shorter'] }, versions: { count: 2, current: 1, list: [] } });
  const s = a.ctx.summaryRewriteState('id', ready);
  const plain = JSON.parse(JSON.stringify(s));
  assert.deepEqual(plain.summaryLanguage.choices[0], { code: 'auto', label: 'Automatic' });
  assert.equal(plain.summaryLanguage.choices.length, LANGUAGES.length);
  delete plain.summaryLanguage;
  assert.deepEqual(plain, { summaryVersions: { count: 2, current: 1, list: [] }, summaryRewrite: { can: true, running: false, why: null }, summaryEngine: { id: 'videodb', note: 'Uses your VideoDB credits.' }, summaryRecent: ['Shorter'], summaryKeptEdit: null });
  assert.equal(s.summaryLanguage.selected, 'auto');
  assert.equal(context({ settings: { summary_language: 'hi' } }).ctx.summaryRewriteState('id', ready).summaryLanguage.selected, 'hi');
  assert.equal(context({ settings: { summary_language: 'klingon' } }).ctx.summaryRewriteState('id', ready).summaryLanguage.selected, 'auto');
  assert.equal(context({ signedIn: false }).ctx.summaryRewriteState('id', ready).summaryRewrite.why, 'signin');
  // Codex writes it on the person's own plan: signed out doesn't stop it.
  assert.equal(context({ signedIn: false, settings: { summary_engine: 'codex' } }).ctx.summaryRewriteState('id', ready).summaryRewrite.why, null);
  const edited = context().ctx.summaryRewriteState('id', { summaryData: { status: 'skipped', reason: 'existing' } }).summaryRewrite;
  assert.equal(edited.why, 'edited');
  assert.equal(edited.can, false);
  const running = context({ running: true }).ctx.summaryRewriteState('id', ready).summaryRewrite;
  assert.deepEqual([running.can, running.running], [false, true]);
  assert.equal(context().ctx.summaryRewriteState('id', { summaryData: { status: 'pending' } }).summaryRewrite.can, false);
  assert.deepEqual(Array.from(context().ctx.summaryRewriteState('id', ready).summaryRecent), []);
});

test('rewrite-summary passes the words on, keeps them as a recent instruction, and refuses a missing call or signed-out VideoDB', async () => {
  const a = context({ settings: { summary_recent: ['Shorter'] } });
  assert.deepEqual(await a.ctx.act({ type: 'rewrite-summary', id: 'id', instruction: 'Add risks', chips: ['Add risks', 7] }), { ok: true });
  assert.equal(a.calls[0][0], 'rewrite');
  assert.equal(a.calls[0][2].instruction, 'Add risks');
  assert.deepEqual(Array.from(a.calls[0][2].chips), ['Add risks']);
  assert.deepEqual(Array.from(a.saved().summary_recent), ['Add risks', 'Shorter']);
  assert.equal(a.calls[0][2].language, undefined, 'no language sent: the recorder uses Settings');
  const lang = context({ settings: { summary_language: 'fr' } });
  await lang.ctx.act({ type: 'rewrite-summary', id: 'id', instruction: 'x', language: 'ja' });
  assert.equal(lang.calls[0][2].language, 'ja');
  assert.equal(lang.saved().summary_language, 'fr');
  const gone = context({ here: false });
  assert.equal((await gone.ctx.act({ type: 'rewrite-summary', id: 'id', instruction: 'x' })).ok, false);
  assert.equal(gone.calls.length, 0);
  const out = context({ signedIn: false });
  assert.deepEqual(await out.ctx.act({ type: 'rewrite-summary', id: 'id', instruction: 'x' }), { ok: false, message: 'Sign in to rewrite the summary.' });
  assert.equal(out.calls.length, 0);
  const refused = context({ rewrite: { ok: false, message: 'The summary is already being written.' } });
  assert.deepEqual(await refused.ctx.act({ type: 'rewrite-summary', id: 'id', instruction: 'x' }), { ok: false, message: 'The summary is already being written.' });
  assert.equal(refused.calls.some(([n]) => n === 'setSettings'), false, 'a refused rewrite is not remembered');
  const odd = context();
  await odd.ctx.act({ type: 'rewrite-summary', id: 'id', instruction: { toString: () => 'x' }, chips: 'all' });
  assert.equal(odd.calls[0][2].instruction, '');
  assert.deepEqual(Array.from(odd.calls[0][2].chips), []);
});

test('summary-version passes the index on and returns the recorder\'s answer', async () => {
  const a = context();
  assert.deepEqual(await a.ctx.act({ type: 'summary-version', id: 'id', index: 0 }), { ok: true });
  assert.deepEqual(a.calls[0], ['select', 'id', 0]);
  const b = context({ select: { ok: false, message: 'That version is no longer there.' } });
  assert.deepEqual(await b.ctx.act({ type: 'summary-version', id: 'id', index: 9 }), { ok: false, message: 'That version is no longer there.' });
  assert.equal((await context({ here: false }).ctx.act({ type: 'summary-version', id: 'id', index: 0 })).ok, false);
});
