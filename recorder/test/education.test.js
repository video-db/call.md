'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../lib/education');

const idle = { on: true, dnd: false, recording: false, sharing: false, setupOpen: false, cardOpen: false, question: false };
const content = {
  version: '2.3.0',
  items: [
    { id: 'chat', title: 'Chat with the meeting', body: 'Ask Codex or Claude Code on any call page.', target: 'settings.ai.chat' },
    { id: 'capture', title: 'Pause just your screen', body: 'Audio keeps recording.', target: 'settings.recording.capture' },
    { id: 'search', title: 'Search across Settings', body: 'Filter all eight sections.', target: 'settings.search' },
  ],
};

test('versions compare numerically, and bad ones sort first', () => {
  assert.equal(E.compareVersions('2.10.0', '2.9.9'), 1);
  assert.equal(E.compareVersions('2.3.0', '2.3.0'), 0);
  assert.equal(E.compareVersions('x', '0.0.0'), -1);
});

test('cleanEducation keeps only known values and the newest 12 receipts', () => {
  const highlights = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`2.${i}.0`, 'shown']));
  const s = E.cleanEducation({ firstRun: 'weird', steps: { record: true, nope: true, find: 'yes' }, highlights, lastVersion: '2.3', seenPage: '2.3.0' });
  assert.equal(s.firstRun, 'none');
  assert.deepEqual(s.steps, { record: true });
  assert.equal(s.lastVersion, null);
  assert.equal(Object.keys(s.highlights).length, 12);
  assert.ok(s.highlights['2.14.0'] && !s.highlights['2.0.0']);
  assert.equal(s.seenPage, '2.3.0');
  assert.deepEqual(E.cleanEducation(null).steps, {});
});

test('a fresh install offers the checklist later and shows no highlights', () => {
  const s = E.atLaunch({}, { version: '2.3.0', fresh: true });
  assert.equal(s.firstRun, 'none');
  assert.equal(s.highlights['2.3.0'], 'quiet');
  assert.equal(E.showCard(s, '2.3.0', content, { ...idle, platform: 'darwin' }), false);
  assert.equal(E.offerChecklist(s, { ...idle, setUp: true }), true);
  assert.equal(E.offerChecklist(s, { ...idle, setUp: false }), false);
});

test('a forward update marks highlights pending once; repeat launches and downgrades stay quiet', () => {
  const s = E.atLaunch({}, { version: '2.3.0', fresh: false, prior: '2.2.0', setUp: true });
  assert.equal(s.highlights['2.3.0'], 'pending');
  assert.equal(s.firstRun, 'done', 'an existing install is never offered the checklist automatically');
  const seen = E.mark(s, 'card', '2.3.0');
  assert.equal(E.atLaunch(seen, { version: '2.3.0', fresh: false, setUp: true }).highlights['2.3.0'], 'shown');
  const down = E.atLaunch({ lastVersion: '2.4.0' }, { version: '2.3.0', fresh: false, setUp: true });
  assert.equal(down.highlights['2.3.0'], 'quiet');
  const first = E.atLaunch(undefined, { version: '2.3.0', fresh: false, prior: null, setUp: true });
  assert.equal(first.highlights['2.3.0'], 'pending', 'set up before education existed: an update');
  const unknown = E.atLaunch({ firstRun: 'done' }, { version: '2.3.0', fresh: false, prior: null, setUp: true });
  assert.equal(unknown.highlights['2.3.0'], 'quiet', 'education saved but no version: quiet');
  assert.equal(E.atLaunch(undefined, { version: '2.3.0', fresh: false, setUp: false }).highlights['2.3.0'], 'quiet', 'never set up: quiet');
});

test('the bar card shows once, only when idle, and only with items for this platform', () => {
  const s = E.atLaunch({}, { version: '2.3.0', fresh: false, prior: '2.2.0', setUp: true });
  const mac = { ...idle, platform: 'darwin', signedIn: true };
  assert.equal(E.showCard(s, '2.3.0', content, mac), true);
  for (const k of ['recording', 'sharing', 'setupOpen', 'cardOpen', 'question', 'dnd']) assert.equal(E.showCard(s, '2.3.0', content, { ...mac, [k]: true }), false, k);
  assert.equal(E.showCard(s, '2.3.0', content, { ...mac, on: false }), false, 'Show tips off');
  assert.equal(E.showCard(E.mark(s, 'card', '2.3.0'), '2.3.0', content, mac), false, 'once');
  const linuxOnly = { version: '2.3.0', items: [content.items[1]] };
  assert.equal(E.showCard(s, '2.3.0', linuxOnly, { ...idle, platform: 'linux' }), false, 'nothing for Linux: quiet');
});

test('highlights keep signed-out targets (See it explains) but drop other platforms', () => {
  const linux = E.highlightsFor(content, { platform: 'linux', signedIn: false }).map((i) => i.id);
  assert.deepEqual(linux, ['chat', 'search']);
  assert.deepEqual(E.targetState('settings.ai.chat', { platform: 'linux', signedIn: false }), { ok: false, reason: 'signedIn' });
  assert.deepEqual(E.targetState('settings.recording.capture', { platform: 'linux' }), { ok: false, reason: 'platform' });
  assert.deepEqual(E.targetState('nowhere', {}), { ok: false, reason: 'unknown' });
});

test('content drops unknown targets, duplicate or bad ids, markup-free text, at most three items', () => {
  const c = E.cleanContent({
    version: '2.3.0',
    items: [
      { id: 'a', title: '  One\n line ', target: 'settings.search' },
      { id: 'a', title: 'Dup', target: 'settings.search' },
      { id: 'b', title: 'Link', target: 'https://example.com' },
      { id: 'Bad', title: 'Caps', target: 'settings.search' },
      { id: 'c', title: '', target: 'settings.search' },
      { id: 'd', title: 'Two', target: 'calls.credit' },
      { id: 'e', title: 'Three', target: 'call.ask' },
      { id: 'f', title: 'Four', target: 'call.share' },
    ],
    notes: ['Fixes', '', 42],
  });
  assert.deepEqual(c.items.map((i) => [i.id, i.title]), [['a', 'One line'], ['d', 'Two'], ['e', 'Three']]);
  assert.deepEqual(c.notes, ['Fixes']);
  assert.equal(E.cleanContent({ version: 'latest' }), null);
});

test('the checklist: offered, steps tick, finishes, skip and dismiss hide it, replay starts over', () => {
  let s = E.mark({}, 'offered');
  assert.equal(E.checklistVisible(s), true);
  assert.equal(E.nextStep(s).id, 'record');
  s = E.mark(s, 'interrupt');
  assert.equal(s.interrupted, true);
  s = E.mark(s, 'step', 'record');
  assert.equal(s.interrupted, false);
  assert.equal(E.nextStep(s).id, 'find');
  for (const st of E.STEPS) s = E.mark(s, 'step', st.id);
  assert.equal(s.firstRun, 'done');
  assert.equal(E.checklistVisible(s), false);
  assert.equal(E.nextStep(s), null);
  assert.equal(E.checklistVisible(E.mark(E.mark({}, 'offered'), 'skip')), false);
  assert.equal(E.checklistVisible(E.mark(E.mark({}, 'offered'), 'dismiss')), false);
  const again = E.mark(s, 'replay');
  assert.equal(E.checklistVisible(again), true);
  assert.equal(E.nextStep(again).id, 'record');
  assert.deepEqual(E.mark(s, 'step', 'nope'), E.cleanEducation(s), 'an unknown step changes nothing');
});

test('the page dot shows until the page is opened, never for a quiet version', () => {
  const s = E.atLaunch({}, { version: '2.3.0', fresh: false, prior: '2.2.0', setUp: true });
  const mac = { platform: 'darwin', signedIn: true };
  assert.equal(E.pageDot(s, '2.3.0', content, mac), true);
  const opened = E.mark(s, 'page', '2.3.0');
  assert.equal(E.pageDot(opened, '2.3.0', content, mac), false);
  assert.equal(opened.highlights['2.3.0'], 'shown', 'opening the page also retires the card');
  assert.equal(E.pageDot(E.atLaunch({}, { version: '2.3.0', fresh: true }), '2.3.0', content, mac), false);
});

test('every step points at a known target', () => {
  for (const st of E.STEPS) assert.ok(E.TARGETS[st.target], st.id);
});

test('replay survives a settings merge: every step is written false, then cleaned away', () => {
  const { mergeDeep } = require('../lib/settings');
  let saved = E.cleanEducation({ firstRun: 'done', steps: Object.fromEntries(E.STEPS.map((s) => [s.id, true])) });
  const patch = E.mark(saved, 'replay');
  saved = E.cleanEducation(mergeDeep(saved, patch));
  assert.deepEqual(saved.steps, {});
  assert.equal(E.nextStep(saved).id, 'record');
});

test('all three 2.3.0 highlights have available See it targets on every platform', () => {
  const { items } = E.loadContent('2.3.0');
  assert.equal(items.length, 3);
  for (const { target } of items) {
    assert.ok(Object.hasOwn(E.TARGETS, target), target);
    for (const platform of ['darwin', 'win32', 'linux']) {
      assert.ok(E.targetState(target, { platform, signedIn: false }).ok, `${target} on ${platform}`);
    }
  }
});

test('bundled content loads by version; missing, broken or mismatched files are a quiet release', () => {
  const path = require('path');
  const fs = require('fs');
  const dir = path.join(path.sep, 'c');
  const files = {
    [path.join(dir, '2.3.0.json')]: JSON.stringify({ version: '2.3.0', items: [{ id: 'a', title: 'A', target: 'settings.search' }] }),
    [path.join(dir, '2.3.1.json')]: '{oops',
    [path.join(dir, '2.3.2.json')]: JSON.stringify({ version: '2.3.9', items: [] }),
  };
  const read = (p) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; };
  assert.deepEqual(E.loadContent('2.3.0', dir, read).items.map((i) => i.id), ['a']);
  for (const v of ['2.3.1', '2.3.2', '2.3.3']) assert.deepEqual(E.loadContent(v, dir, read), { version: v, items: [], notes: [] });
  // The real bundled file is there, reads, and is what loadContent returns (not the quiet fallback for a missing file).
  const bundled = path.join(__dirname, '..', 'lib', 'whats-new', '2.3.0.json');
  assert.ok(fs.existsSync(bundled), 'the 2.3.0 file is bundled');
  assert.deepEqual(E.loadContent('2.3.0'), E.cleanContent(JSON.parse(fs.readFileSync(bundled, 'utf8'))));
});

test('an existing install migrated to done never shows the checklist; only offered and unfinished does', () => {
  const migrated = E.atLaunch(undefined, { version: '2.3.0', fresh: false, prior: '2.2.0', setUp: true });
  assert.equal(migrated.firstRun, 'done');
  assert.deepEqual(migrated.steps, {});
  assert.equal(E.checklistVisible(migrated), false);
  assert.equal(E.checklistVisible(E.mark({}, 'offered')), true);
  assert.equal(E.checklistVisible(E.mark(migrated, 'replay')), true, 'Replay brings it back');
});

test('a downgrade quiets a version still pending, so no card shows', () => {
  let s = E.atLaunch(undefined, { version: '2.3.0', fresh: false, prior: '2.2.0', setUp: true });
  assert.equal(s.highlights['2.3.0'], 'pending');
  s = E.atLaunch(s, { version: '2.4.0', fresh: false, setUp: true });
  s = E.atLaunch(s, { version: '2.3.0', fresh: false, setUp: true });
  assert.equal(s.highlights['2.3.0'], 'quiet');
  const items = { version: '2.3.0', items: [{ id: 'a', title: 'A', target: 'settings.search' }] };
  assert.equal(E.showCard(s, '2.3.0', items, { platform: 'darwin' }), false);
});

test('values that are not strings are never coerced: a saved object with a throwing toString cleans safely', () => {
  const bad = { toString: null };
  assert.doesNotThrow(() => E.cleanEducation({ lastVersion: bad, seenPage: bad, highlights: { '2.3.0': 'pending' } }));
  assert.equal(E.cleanEducation({ lastVersion: bad }).lastVersion, null);
  assert.equal(E.compareVersions(bad, '2.3.0'), -1);
  assert.doesNotThrow(() => E.atLaunch({ lastVersion: bad }, { version: bad, fresh: false, setUp: true }));
  assert.doesNotThrow(() => E.cleanContent({ version: '2.3.0', items: [{ id: bad, title: 'A', target: bad }, { id: 'b', title: 'B', target: bad }] }));
  assert.deepEqual(E.cleanContent({ version: '2.3.0', items: [{ id: 'b', title: 'B', target: bad }] }).items, []);
  // Settings load at boot with such a value saved (JSON can hold an own toString of null): no throw, and it cleans away.
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { loadSettings } = require('../lib/settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-education-'));
  try {
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ education: { lastVersion: { toString: null }, seenPage: { toString: null }, firstRun: 'done' } }));
    let loaded;
    assert.doesNotThrow(() => { loaded = loadSettings(file); });
    assert.equal(loaded.education.lastVersion, null);
    assert.equal(loaded.education.firstRun, 'done');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only targets the allowlist owns count: inherited names such as constructor are unknown', () => {
  for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.deepEqual(E.targetState(id, {}), { ok: false, reason: 'unknown' }, id);
  assert.deepEqual(E.targetState({ toString: null }, {}), { ok: false, reason: 'unknown' });
  assert.equal(E.cleanContent({ version: '2.3.0', items: [{ id: 'a', title: 'A', target: 'constructor' }] }).items.length, 0);
});

test('the next step follows the one just done, then wraps to the first left', () => {
  let s = E.mark({}, 'offered');
  s = E.mark(s, 'step', 'transcript');
  assert.equal(E.nextStep(s, 'transcript').id, 'ask');
  s = E.mark(E.mark(s, 'step', 'ask'), 'step', 'open-calls');
  assert.equal(E.nextStep(s, 'open-calls').id, 'record', 'wraps to the first left');
});

test('every allowlisted target is one See it can show: no bar menus it cannot open', () => {
  assert.equal(Object.hasOwn(E.TARGETS, 'bar.recent'), false);
  for (const [id, t] of Object.entries(E.TARGETS)) assert.ok(t.surface === 'window' || id === 'bar.record', id);
});
