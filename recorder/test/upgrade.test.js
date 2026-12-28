'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUpgrade, DEFAULT, HIDE_MS, PLAN_MS } = require('../lib/upgrade');
const { DEFAULT_SETTINGS } = require('../lib/settings');
const { EVENTS } = require('../lib/analytics');
const Page = require('../ui/call-summary');
const S = require('../lib/summary-ai');
const store = require('../lib/store');
const appData = require('../lib/app-data');
const { loadMeeting, buildReview } = require('../lib/review');
const { renderSharedHtml } = require('../lib/review-page');
const { callContext } = require('../lib/local-mcp');
const { useMeetingsDir } = require('./helpers');

const FREE = { status: 'ready', engine: 'videodb', model: 'basic', plan: 'free', min_topup: 5 };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(plans = [], start = {}) {
  const s = { share_usage: true, upgrade_prompt: structuredClone(DEFAULT), ...start };
  const c = { s, now: Date.parse('2026-12-28T10:00:00Z'), user: 'u-1', reads: 0, events: [], props: [], drawn: 0 };
  c.make = () => createUpgrade({
    settings: () => s, save: (v) => { s.upgrade_prompt = v; }, user: () => c.user, now: () => c.now, track: (e, props) => { c.events.push(e); c.props.push(props); },
    readPlan: async () => { c.reads++; const p = plans.length > 1 ? plans.shift() : plans[0]; if (p instanceof Error) throw p; return p; },
  });
  c.up = c.make();
  c.look = async () => { c.up.state(() => { c.drawn++; }); await settle(); return c.up.state(); };
  return c;
}

test('the strip waits for a plan read, and is there at once the next time', async () => {
  const c = setup([{ limited: true }]);
  assert.deepEqual(DEFAULT_SETTINGS.upgrade_prompt, DEFAULT);
  assert.equal(await c.look(), false);
  assert.equal(c.reads, 0, 'nobody opened a free summary: the plan is not asked for');
  assert.equal(c.up.shown('one', FREE), true);
  assert.equal(await c.look(), true);
  assert.deepEqual([c.reads, c.drawn], [1, 1]);
  c.up = c.make();
  assert.equal(c.up.state(), true, 'from the plan kept, before any read');
  c.user = 'u-2';
  assert.equal(c.up.state(), false, 'another account');
  c.user = null;
  assert.equal(c.up.state(), false, 'signed out');
});

test('a read that says paid, or fails, takes it away; paid is not asked again', async () => {
  const kept = { ...structuredClone(DEFAULT), plan: { user: 'u-1', free: true } };
  for (const plan of [{ limited: false }, { limited: null }, null, new Error('offline')]) {
    const c = setup([plan], { upgrade_prompt: structuredClone(kept) });
    assert.equal(c.up.state(), true);
    c.up.shown('one', FREE);
    assert.equal(await c.look(), false);
    c.now += PLAN_MS;
    await c.look();
    assert.equal(c.reads, plan?.limited === false ? 1 : 2);
    assert.equal(c.s.upgrade_prompt.plan.free, plan?.limited !== false, 'only an answer changes what is kept');
  }
});

test('hidden for 30 days on every call, then it may return', async () => {
  const c = setup([{ limited: true }]);
  c.up.shown('one', FREE);
  assert.equal(await c.look(), true);
  c.up.hide();
  assert.equal(c.up.state(), false);
  c.up = c.make();
  c.now += HIDE_MS - 1;
  assert.equal(c.up.state(), false);
  c.now += 1;
  assert.equal(c.up.state(), true);
  c.now -= 2 * HIDE_MS;
  assert.equal(c.up.state(), true, 'a date saved by a wrong clock does not hide it for longer');
});

test('each event once per call, also after a restart and after Upgrade without paying', () => {
  const c = setup();
  c.up.shown('one', FREE); c.up.shown('one', FREE);
  assert.deepEqual(c.events, ['callmd_summary_basic_shown']);
  c.up.shown('one', FREE, true);
  c.up.clicked('summary');
  c.up.shown('one', FREE, true);
  c.up = c.make();
  c.up.shown('one', FREE, true);
  assert.deepEqual(c.events, ['callmd_summary_basic_shown', 'callmd_upgrade_prompt_shown', 'callmd_upgrade_clicked']);
  c.up.shown('two', { ...FREE, plan: undefined }, true);
  assert.deepEqual(c.events.slice(3), ['callmd_summary_basic_shown'], 'the smaller model on an account not known to be free');
  for (const other of [{ ...FREE, model: 'pro' }, { ...FREE, model: 'codex' }, { status: 'failed', model: 'basic' }, null]) c.up.shown('three', other, true);
  assert.equal(c.events.length, 4);
  assert.doesNotMatch(JSON.stringify(c.s), /"(one|two)"/, "a call's ID has its title in it");
  assert.deepEqual(c.props.slice(0, 3), [undefined, { place: 'summary' }, { place: 'summary' }]);
  assert.deepEqual(['callmd_summary_basic_shown', 'callmd_upgrade_prompt_shown', 'callmd_upgrade_clicked'].map((e) => Object.keys(EVENTS[e])), [[], ['place'], ['place']]);
  const off = setup([], { share_usage: false });
  off.up.shown('one', FREE, true);
  assert.deepEqual([off.events, off.s.upgrade_prompt.counted.basic], [[], []], 'Share usage data off: nothing counted');
});

const summary = { overview: [{ text: 'The team agreed on Friday.', at: 3, quote: 'We agreed to ship Friday.' }], decisions: [], actionItems: [], keyPoints: [] };

/** Just enough of a page for the summary: elements with children, classes, attributes and clicks. */
function page(model, upgrade, more = {}) {
  const all = [];
  const el = (tag, cls = '', text = '') => {
    const n = { tag, kids: [], attrs: {}, dataset: {}, style: {}, className: cls, text, parent: null, on: {}, id: '',
      classList: { add: (x) => { n.className += ` ${x}`; }, contains: (x) => n.className.split(' ').includes(x), toggle() {} },
      append: (...k) => { for (const x of k) { x.parent = n; n.kids.push(x); } },
      after: (x) => { x.parent = n.parent; n.parent.kids.splice(n.parent.kids.indexOf(n) + 1, 0, x); },
      remove: () => { n.parent.kids.splice(n.parent.kids.indexOf(n), 1); n.parent = null; },
      setAttribute: (k, v) => { n.attrs[k] = v; }, getAttribute: (k) => n.attrs[k],
      contains: (x) => x === n || n.kids.some((k) => k.contains(x)),
      querySelector: (q) => flat(n).find((x) => x !== n && x.className.split(' ').includes(q.slice(1))) || null,
      focus: () => { doc.activeElement = n; } };
    all.push(n);
    return n;
  };
  const flat = (n) => [n, ...n.kids.flatMap(flat)];
  const pane = el('div'); pane.id = 'tab-content';
  const tab = el('button'); tab.id = 'tab-Summary';
  const doc = { hidden: false, activeElement: null, getElementById: (id) => [...flat(pane), tab].find((n) => n.id === id) || null, addEventListener: (_, fn) => { doc.shown = fn; } };
  const sent = [];
  const ctx = {
    doc, el, S: { view: 'call', tab: 'Summary', selected: 'one', model, state: { upgrade, ...more } },
    button: (label, cls, fn) => { const b = el('button', cls, label); b.on.click = fn; return b; },
    icon: () => el('svg'), chip: () => null, infoMark: (tip) => { const b = el('button', 'info'); b.dataset.tip = tip; return b; },
    action: (m) => sent.push(m), invoke: async (m) => { sent.push(m); },
  };
  Page.render(ctx, pane);
  return { ctx, pane, doc, tab, sent, strip: () => doc.getElementById('upgrade'), find: (id) => doc.getElementById(id), order: () => pane.kids.map((k) => k.id || k.className) };
}
const freeModel = (patch = {}) => ({ summaryData: { ...FREE, summary, ...patch } });

test('the strip sits between the read line and the summary, with its three controls in order', () => {
  const p = page(freeModel(), true);
  assert.deepEqual(p.order(), ['read', 'upgrade', 'outcome']);
  const row = p.strip().kids[0];
  assert.deepEqual([row.attrs.role, row.attrs['aria-label'], row.attrs['aria-live']], ['note', 'Summary model', undefined]);
  const [label, acts] = row.kids;
  assert.deepEqual(label.kids.map((k) => k.className), ['long', 'short', 'info']);
  assert.deepEqual(label.kids.slice(0, 2).map((k) => k.text), [Page.UPGRADE_LABEL.long, Page.UPGRADE_LABEL.short]);
  assert.match(label.kids[2].dataset.tip, /first top-up, from \$5\. New calls/);
  assert.deepEqual(acts.kids.map((k) => k.attrs['aria-label']), ['Upgrade, opens billing in your browser', 'Hide for 30 days']);
  assert.deepEqual(p.sent, [{ type: 'summary-shown', id: 'one', prompt: true }]);
  p.find('upgrade-go').on.click();
  assert.deepEqual(p.sent.at(-1), { type: 'upgrade' });
  p.doc.activeElement = p.find('upgrade-hide');
  p.find('upgrade-hide').on.click();
  assert.equal(p.strip(), null);
  assert.equal(p.doc.activeElement, p.tab, 'focus is not lost');
  assert.deepEqual(p.sent.at(-1), { type: 'upgrade-hide' });
});

test('with Speaker names off, the strip promises only fuller summaries, and follows the setting while it shows', () => {
  const words = (p) => { const [long, short, info] = p.strip().kids[0].kids[0].kids; return [long.text, short.text, info.dataset.tip]; };
  const off = ['Get fuller summaries of long calls', 'Fuller long-call summaries', 'A free account becomes paid with its first top-up, from $5. Long calls then get fuller summaries.'];
  const on = [Page.UPGRADE_LABEL.long, Page.UPGRADE_LABEL.short, Page.upgradeInfo(5)];
  const p = page(freeModel(), true, { speakerNames: false });
  assert.deepEqual(words(p), off);
  assert.match(p.strip().className, /no-names/, 'its own widths');
  assert.deepEqual(words(page(freeModel(), true, { speakerNames: true })), on);
  const summary = p.pane.kids[2];
  for (const [speakerNames, want] of [[true, on], [false, off]]) {
    for (const held of [() => p.find('upgrade-hide'), () => p.strip().querySelector('.info')]) {
      p.doc.activeElement = held();
      p.ctx.S.state = { upgrade: true, speakerNames };
      Page.updateUpgrade(p.ctx);
      assert.deepEqual(words(p), want);
      assert.deepEqual(p.order().map((k) => k.split(' ')[0]), ['read', 'upgrade', 'outcome'], 'one strip, in its place');
      assert.equal(p.strip().contains(p.doc.activeElement), true, 'focus stays in it');
      p.ctx.S.state = { upgrade: true, speakerNames: !speakerNames }; Page.updateUpgrade(p.ctx);
    }
    p.ctx.S.state = { upgrade: true, speakerNames }; Page.updateUpgrade(p.ctx);
  }
  const strip = p.strip();
  Page.updateUpgrade(p.ctx);
  assert.equal(p.strip(), strip, 'nothing changed: the same strip');
  assert.equal(p.pane.kids[2], summary);
  assert.equal(p.sent.length, 1, 'counted once');
});

test('Speaker names switched in Settings reaches the open window at once', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  let kept = { speaker_names: true, widget: {} }, asked = 0;
  const save = require('node:vm').runInNewContext(`${main.match(/^function saveFromSettings[(][^]*?^}/m)[0]}\nsaveFromSettings`, {
    getSettings: () => kept, sanitize: (patch) => patch, trySettings: (rest) => { kept = { ...kept, ...rest }; return true; }, appWindow: { refresh: () => { asked++; } },
    dndActive: () => false, pushState() {}, refreshTray() {}, log() {}, track() {}, Analytics: { settingChanges: () => [] },
  });
  for (const [speaker_names, times] of [[true, 0], [false, 1], [false, 1], [true, 2]]) {
    assert.equal(save({ speaker_names }).ok, true);
    assert.equal(asked, times);
  }
});

test('no amount is made up when VideoDB named none', () => {
  for (const min of [undefined, null, 0, 'x']) assert.match(Page.upgradeInfo(min), /with its first top-up\. New calls/);
  assert.equal(Page.upgradeInfo(5), 'A free account becomes paid with its first top-up, from $5. New calls then name speakers when their names come up, and long calls get fuller summaries.');
  assert.match(Page.upgradeInfo(10), /from \$10\./);
});

test('no strip on anything but a ready summary of a free account', () => {
  for (const [model, upgrade] of [
    [freeModel(), false], [freeModel(), undefined], [freeModel({ plan: undefined }), true], [freeModel({ model: 'pro', plan: undefined }), true],
    [freeModel({ status: 'pending' }), true], [freeModel({ summary: {} }), true], [{ summary: 'My own notes', summaryData: { status: 'skipped' } }, true], [{}, true],
  ]) assert.equal(Page.upgradeShows(model, { upgrade }), false);
  assert.equal(page(freeModel({ model: 'pro', plan: undefined }), true).sent.length, 0);
});

test('a late answer adds it, a later one takes it away, and the summary is not drawn again', () => {
  const p = page(freeModel(), false);
  const words = p.pane.kids[1];
  Page.updateUpgrade(p.ctx);
  assert.deepEqual(p.sent, [{ type: 'summary-shown', id: 'one', prompt: false }], 'told once, not on every state');
  p.ctx.S.state = { upgrade: true };
  Page.updateUpgrade(p.ctx); Page.updateUpgrade(p.ctx);
  assert.deepEqual(p.order(), ['read', 'upgrade', 'outcome']);
  assert.match(p.strip().className, /arrives/);
  assert.deepEqual(p.sent.slice(1), [{ type: 'summary-shown', id: 'one', prompt: true }]);
  p.ctx.S.state = { upgrade: false };
  Page.updateUpgrade(p.ctx);
  assert.deepEqual(p.order(), ['read', 'outcome']);
  assert.equal(p.pane.kids[1], words);
  p.ctx.S.state = { upgrade: true }; p.ctx.S.tab = 'Coach';
  Page.updateUpgrade(p.ctx);
  assert.equal(p.strip(), null);
});

test('a window that is hidden has shown nothing yet', () => {
  const p = page(freeModel(), false);
  p.sent.length = 0; p.ctx.S.summaryShown.clear(); p.doc.hidden = true;
  Page.updateUpgrade(p.ctx);
  assert.deepEqual(p.sent, []);
  p.doc.hidden = false; p.doc.shown();
  assert.equal(p.sent.length, 1);
});

test('nothing of the strip reaches Copy summary, the saved file, the shared page or an assistant', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-upgrade-'));
  useMeetingsDir(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '2026-12-10-0900-release', dir = path.join(root, id), at = Date.parse('2026-12-10T09:00:00Z');
  fs.mkdirSync(dir);
  store.writeJson(path.join(dir, 'info.json'), { meeting_id: id, title: 'Release', started_at: new Date(at).toISOString(), ended_at: new Date(at + 60000).toISOString(), duration_sec: 60, status: 'complete' });
  store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'transcript', ts: at + 3000, src: 'me', start: 3, end: 8, text: 'We agreed to ship Friday.' });
  const markdown = S.summaryMarkdown({ title: 'Release', startedAt: at, durationSec: 60 }, summary);
  fs.writeFileSync(path.join(dir, 'summary.md'), markdown);
  store.writeJson(path.join(dir, 'summary.json'), { ...FREE, summary, markdown_hash: S.summaryBodyHash(markdown) });
  const model = appData.callDetail('', id);
  assert.equal(Page.upgradeShows(model, { upgrade: true }), true, 'the strip shows on this call');
  const outputs = {
    'Copy summary': appData.summaryMarkdown('', id),
    'the file': markdown,
    'the shared page': renderSharedHtml(buildReview(loadMeeting(dir), {})),
    'an assistant': JSON.stringify(callContext(id, { fields: ['title', 'time', 'summary', 'transcript'] })),
    'the page’s model': JSON.stringify(model.summaryData.summary),
  };
  const words = [Page.UPGRADE_LABEL.long, Page.UPGRADE_LABEL.short, ...Object.values(Page.UPGRADE_LABEL_NO_NAMES), Page.upgradeInfo(5), Page.upgradeInfo(5, false), 'Upgrade', 'Hide for 30 days', 'top-up', 'min_topup', '"plan"', 'fuller summaries'];
  for (const [where, text] of Object.entries(outputs)) {
    assert.match(text, /The team agreed on Friday/, where);
    for (const w of words) assert.equal(text.toLowerCase().includes(w.toLowerCase()), false, `${where}: ${w}`);
  }
});
