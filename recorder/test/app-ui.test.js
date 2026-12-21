'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const UI = require('../ui/app');
const Summary = require('../ui/call-summary');
const Rail = require('../ui/call-rail');
const { buildReview } = require('../lib/review');

test('calls sort by real start time and search title, people and app without mutating input', () => {
  const calls = [{ id: 'b', title: 'Older', startedAt: 1000, people: ['Ana'] }, { id: 'c', title: 'Newest', startedAt: 3000, app: 'Zoom' }, { id: 'a', title: 'Middle', startedAt: 2000, people: [{ label: 'Bo' }] }];
  assert.deepEqual(UI.visibleCalls(calls).map(c => c.id), ['c', 'a', 'b']);
  assert.deepEqual(calls.map(c => c.id), ['b', 'c', 'a']);
  assert.deepEqual(UI.visibleCalls(calls, 'ana').map(c => c.id), ['b']);
  assert.deepEqual(UI.visibleCalls(calls, ' bo ').map(c => c.id), ['a']);
  assert.deepEqual(UI.visibleCalls(calls, 'zoom').map(c => c.id), ['c']);
  assert.deepEqual(UI.visibleCalls(calls, '<img>'), []);
});

test('date groups follow local calendar days, with safe missing-date fallback', () => {
  const now = new Date(2026, 11, 10, 0, 1).getTime();
  assert.equal(UI.groupDate(new Date(2026, 11, 10, 0, 0).getTime(), now), 'Today');
  assert.equal(UI.groupDate(new Date(2026, 11, 9, 0, 0).getTime(), now), 'Yesterday');
  assert.equal(UI.groupDate(null, now), 'Earlier');
  assert.equal(UI.groupDate('bad', now), 'Earlier');
});

test('groups and row times follow the prototype: Today, Yesterday, Earlier this week from Monday, Earlier', () => {
  const wed = new Date(2026, 11, 9, 15, 0).getTime(); // Wednesday
  assert.equal(UI.groupDate(new Date(2026, 11, 7, 14, 0).getTime(), wed), 'Earlier this week');
  assert.equal(UI.groupDate(new Date(2026, 11, 6, 14, 0).getTime(), wed), 'Earlier', 'Sunday is last week');
  assert.equal(UI.groupDate(new Date(2026, 10, 20, 8, 45).getTime(), wed), 'Earlier');
  const mon = new Date(2026, 11, 7, 9, 0).getTime();
  assert.equal(UI.groupDate(new Date(2026, 11, 6, 9, 0).getTime(), mon), 'Yesterday', 'Yesterday wins over last week');
  assert.match(UI.rowWhen(new Date(2026, 11, 9, 11, 2).getTime(), wed), /11:02/);
  assert.equal(UI.rowWhen(new Date(2026, 11, 7, 14, 0).getTime(), wed), new Date(2026, 11, 7).toLocaleDateString(undefined, { weekday: 'short' }));
  assert.match(UI.rowWhen(new Date(2026, 10, 20, 8, 45).getTime(), wed), /20/);
  assert.match(UI.rowWhen(new Date(2025, 10, 20).getTime(), wed), /2025/);
  assert.equal(UI.rowWhen(null, wed), '');
});

test('call apps show as their tile and plain name', () => {
  assert.deepEqual({ ...UI.appInfo('zoom.us') }, { kind: 'zoom', letter: 'Z', name: 'Zoom' });
  assert.equal(UI.appInfo('Google Meet').kind, 'meet');
  assert.equal(UI.appInfo('Microsoft Teams (work or school)').name, 'Microsoft Teams');
  assert.equal(UI.appInfo('Slack').name, 'Slack huddle');
  assert.deepEqual({ ...UI.appInfo('Webex') }, { kind: 'other', letter: 'W', name: 'Webex' });
  assert.deepEqual({ ...UI.appInfo(null) }, { kind: 'other', letter: '', name: '' });
});

test('processing percentages are only shown for finite reported numbers', () => {
  assert.equal(UI.listStatus({ state: 'processing' }).text, 'Processing');
  assert.equal(UI.listStatus({ state: 'processing', percent: null }).text, 'Processing');
  assert.equal(UI.listStatus({ state: 'processing', percent: '42' }).text, 'Processing');
  // A number only while the recording is still being sent, below 100%: after that VideoDB's own processing has no
  // number, and a "100%" would look stuck.
  assert.equal(UI.listStatus({ state: 'processing', sending: true, percent: 42.4 }).text, 'Processing 42%');
  assert.equal(UI.listStatus({ state: 'processing', percent: 42.4 }).text, 'Processing', 'not sending: no number');
  assert.equal(UI.listStatus({ state: 'processing', sending: true, percent: 100 }).text, 'Processing');
  assert.equal(UI.listStatus({ state: 'processing', sending: true, percent: 900 }).text, 'Processing');
  assert.equal(UI.listStatus({ state: 'processing', sending: true, percent: 0 }).text, 'Processing');
  assert.equal(UI.listStatus({ state: 'failed' }).kind, 'failed');
  assert.equal(UI.listStatus({ state: 'failed' }).text, 'Couldn’t process');
  assert.equal(UI.listStatus({ state: 'none' }).text, '');
  assert.equal(UI.listStatus({ state: 'ready' }).text, '', 'a ready call needs no pill');
  assert.equal(UI.listStatus({ state: 'ready' }, { justReady: true }).text, 'Ready', 'only one that just finished says so');
});

test('player embeds require an allowed HTTPS host, embed path and a video id', () => {
  const model = { embedHosts: ['player.videodb.io'], embed: 'https://player.videodb.io/embed?v=abcd_123' };
  assert.equal(UI.safeEmbed(model), model.embed);
  for (const embed of ['javascript:alert(1)', 'http://player.videodb.io/embed?v=abcd', 'https://evil.example/embed?v=abcd', 'https://player.videodb.io.evil.example/embed?v=abcd', 'https://player.videodb.io/watch?v=abcd', 'https://user:pass@player.videodb.io/embed?v=abcd', 'https://player.videodb.io/embed?v=../secret']) assert.equal(UI.safeEmbed({ ...model, embed }), null, embed);
});

const early = 'The recording ended early. The end of this call may be missing.';
const dropout = 'The video stopped partway. The audio runs to the end.';

function playerNotes(model, platform) {
  const children = [];
  const slot = { replaceChildren() { children.length = 0; }, append(child) { children.push(child); } };
  Rail.renderPlayer({
    doc: { getElementById: () => slot }, S: { model, state: { platform } }, safeEmbed: UI.safeEmbed,
    el: (tag, className, text) => ({ tag, className, text, setAttribute() {} }),
  });
  assert.equal(children[0].tag, 'iframe');
  return children.slice(1).map(child => child.text);
}

for (const [reason, recorded, source, expected] of [
  ['video_dropout', true, 'file', dropout],
  ['video_dropout', false, 'file', early],
  ['video_dropout', true, 'mix', early],
  ['writer_failed', true, 'file', early],
  ['stopped_early', true, 'file', early],
  ['unknown', true, 'file', early],
]) {
  test(`partial recording warning for ${reason} with ${recorded ? 'screen' : 'audio only'} (${source}) is the same on every viewer`, () => {
    const model = buildReview({ info: {
      screen: { recorded },
      export: { status: 'ready', source, player_url: 'https://player.videodb.io/watch?v=example', partial: reason },
    } }, { claudeApp: false });
    assert.equal(model.recording.partial, true);
    assert.equal(model.recording.partialReason, reason);
    for (const platform of ['darwin', 'win32', 'linux']) {
      assert.deepEqual(playerNotes(model, platform), [expected], platform);
    }
  });
}

test('partial recording warning without a reason stays generic, complete recordings have none', () => {
  const model = { video: true, embed: 'https://player.videodb.io/embed?v=example', embedHosts: ['player.videodb.io'] };
  assert.deepEqual(playerNotes({ ...model, recording: { partial: true } }, 'darwin'), [early]);
  assert.deepEqual(playerNotes({ ...model, recording: {} }, 'win32'), []);
});

test('summary status preserves authored markdown, while pending and failed remain honest', () => {
  assert.equal(Summary.summaryState({ summaryData: { status: 'pending' } }).kind, 'pending');
  assert.equal(Summary.summaryState({ summaryData: { status: 'failed' } }).kind, 'failed');
  assert.equal(Summary.summaryState({ summaryData: { status: 'skipped', reason: 'disabled' } }).message, 'Automatic summaries were off for this call.');
  assert.equal(Summary.summaryState({ summary: 'My own notes', summaryData: { status: 'skipped', reason: 'existing' } }).markdown, 'My own notes');
  const summary = { overview: [{ text: 'A decision', at: 4, quote: 'Let’s do it.' }] };
  assert.equal(Summary.summaryState({ summaryData: { status: 'ready', summary } }).data, summary);
});

test('talk share uses known speech rather than inventing people or percentages', () => {
  assert.deepEqual(Rail.talkRows({}), []);
  assert.deepEqual(Rail.talkRows({ talkShareKnown: false, metrics: { heardSec: { me: 20, them: 80 } } }), []);
  const rows = Rail.talkRows({ metrics: { heardSec: { me: 20, them: 80 } }, people: [{ label: 'Ana', sec: 50 }, { label: 'Them', sec: 30 }] });
  assert.deepEqual(rows.map(({ name, percent }) => ({ name, percent })), [{ name: 'You', percent: 20 }, { name: 'Ana', percent: 50 }, { name: 'Them', percent: 30 }]);
});


test('talk shares exclude muted intervals and split named people within the other side', () => {
  const model = { talkShareKnown: true, mutedNote: 'Talk share leaves out muted time.', metrics: { speechSec: { me: 100, them: 60 }, heardSec: { me: 40, them: 60 }, talkRatio: { me: .4, them: .6 } }, people: [{ label: 'Ana', sec: 30 }, { label: 'Bo', sec: 70 }] };
  assert.deepEqual(Rail.talkRows(model).map(({ name, percent }) => ({ name, percent })), [{ name: 'You', percent: 40 }, { name: 'Ana', percent: 18 }, { name: 'Bo', percent: 42 }]);
});

test('Who spoke, compact: rows by share, the top three in a line with how many more, a list only from three rows', () => {
  const rows = [{ name: 'You', percent: 8, me: true }, { name: 'Speaker A', percent: 4 }, { name: 'Sarah', percent: 36 }, { name: 'Speaker D', percent: 13 }, { name: 'Bobby', percent: 26 }, { name: 'F', percent: 4 }, { name: 'Arjun', percent: 9 }];
  const sum = Rail.talkSummary(rows);
  assert.deepEqual(sum.byShare.map((r) => r.name), ['Sarah', 'Bobby', 'Speaker D', 'Arjun', 'You', 'Speaker A', 'F']);
  assert.equal(sum.line, 'Sarah 36% · Bobby 26% · Speaker D 13% · +4 more');
  assert.equal(sum.expandable, true);
  const two = Rail.talkSummary([{ name: 'You', percent: 58, me: true }, { name: 'Them', percent: 42 }]);
  assert.equal(two.line, 'You 58% · Them 42%');
  assert.equal(two.expandable, false);
  assert.equal(Rail.talkSummary([{ name: 'You', percent: 40, me: true }, { name: 'Ana', percent: 30 }, { name: 'Bo', percent: 30 }]).line, 'You 40% · Ana 30% · Bo 30%');
});

test('timed out and malformed saved summaries never appear as writing or blank-ready', () => {
  assert.equal(Summary.summaryState({ summaryTimedOut: true, summaryData: { status: 'pending' } }).kind, 'failed');
  for (const summary of ['not a summary', {}, { overview: ['text without a source object'] }]) assert.equal(Summary.summaryState({ summaryData: { status: 'ready', summary } }).kind, 'failed');
  assert.equal(Summary.summaryState({ summary: 'My notes', summaryData: { status: 'ready', summary: {} } }).kind, 'markdown');
  assert.match(Summary.summaryState({ summaryData: { status: 'failed', reason: 'signin', message: 'Sign in to VideoDB to write the summary.' } }).message, /Sign in/);
});

test('a test-server player outside this page CSP uses the external-player fallback', () => {
  assert.equal(UI.safeEmbed({ embed: 'https://test.example/embed?v=abcd1234', embedHosts: ['test.example'] }), null);
});

test('the inline status strip reports only pending summary or coach notes, hiding once both settle', () => {
  const readyNotes = { summaryData: { status: 'ready', summary: { overview: [{ text: 'Done', at: 1 }] } }, pending: {} };
  assert.deepEqual(Summary.notesStatus({ summaryData: { status: 'pending' }, pending: { summary: true, coach: true } }), { kind: 'processing', label: 'Writing summary & coach insights' });
  assert.deepEqual(Summary.notesStatus({ summaryData: { status: 'pending' }, pending: { summary: true, coach: false } }), { kind: 'processing', label: 'Writing summary' });
  assert.deepEqual(Summary.notesStatus({ ...readyNotes, pending: { coach: true } }), { kind: 'processing', label: 'Writing coach insights' });
  assert.equal(Summary.notesStatus({ ...readyNotes, recording: { status: 'pending', delivery: { percent: 64 } } }), null);
  assert.equal(Summary.notesStatus({ ...readyNotes, recording: { status: 'failed' } }), null);
  assert.equal(Summary.notesStatus({ summaryTimedOut: true, summaryData: { status: 'pending' }, pending: {} }), null);
});

test('the player slot owns media progress, failures and offline recording states', () => {
  assert.deepEqual(
    Rail.playerPlaceholder({ recording: { status: 'pending', delivery: { percent: 64 } } }, { summaryReady: true }),
    { kind: 'processing', title: 'Recording', percent: 64, spinner: false, note: null, action: null },
  );
  assert.deepEqual(
    Rail.playerPlaceholder({ recording: { status: 'pending' } }, { summaryReady: false }),
    { kind: 'processing', title: 'Processing recording', percent: null, spinner: true, note: null, action: null },
  );
  assert.deepEqual(
    Rail.playerPlaceholder({ hasSpeech: true, recording: { status: 'failed' } }, { summaryReady: true }),
    { kind: 'failed', title: 'Couldn’t process the recording', percent: null, spinner: false, note: 'Transcript & summary are ready', action: { type: 'open-folder', label: 'Open folder', tonal: false } },
  );
  assert.equal(Rail.playerPlaceholder({ hasSpeech: true, recording: { status: 'failed' } }, { summaryReady: false }).note, 'Transcript is ready');
  assert.equal(Rail.playerPlaceholder({ hasSpeech: false, recording: { status: 'failed' } }, { summaryReady: true }).note, 'Summary is ready');
  assert.equal(Rail.playerPlaceholder({ hasSpeech: false, recording: { status: 'failed' } }, { summaryReady: false }).note, null);
  assert.deepEqual(
    Rail.playerPlaceholder({ recording: { status: 'ready', playerUrl: 'https://player.videodb.io/watch?v=abc' } }),
    { kind: 'external', title: 'Recording ready', percent: null, spinner: false, note: null, action: { type: 'open-player', label: 'Open recording', tonal: true } },
  );
  assert.deepEqual(
    Rail.playerPlaceholder({ recording: { status: 'live' } }),
    { kind: 'live', title: 'Recording in progress', percent: null, spinner: true, note: null, action: null },
  );
  assert.deepEqual(
    Rail.playerPlaceholder({ hasSpeech: true, recording: { status: 'none' } }, { summaryReady: false }),
    { kind: 'none', title: 'No recording', percent: null, spinner: false, note: 'Transcript is ready', action: null },
  );
});

test('call header actions keep Share and Open in VideoDB disabled until ready and swap the menu link item once a page exists', () => {
  const readyNoPage = UI.callHeaderActions({
    recording: { status: 'ready', playerUrl: 'https://player.videodb.io/watch?v=abc' },
    hasPage: false,
    pageOffer: 'offer-1',
    pagePublishable: true,
  }, { summaryReady: true });
  assert.deepEqual(readyNoPage.share, { label: 'Share', disabled: false, tip: 'Copies a link to this call', kind: 'recording' });
  assert.deepEqual(readyNoPage.openVdb, { label: 'Open in VideoDB', disabled: false, tip: 'Opens the recording in VideoDB in your browser' });
  assert.deepEqual(readyNoPage.menu.map(({ id, label, disabled }) => ({ id, label, disabled })), [
    { id: 'copy-summary', label: 'Copy summary', disabled: false },
    { id: 'copy-call-page', label: 'Copy page link', disabled: false },
  ]);

  const readyWithPage = UI.callHeaderActions({
    recording: { status: 'ready', playerUrl: 'https://player.videodb.io/watch?v=abc' },
    hasPage: true,
    pageOffer: 'offer-2',
    pagePublishable: true,
  }, { summaryReady: false });
  assert.deepEqual(readyWithPage.share, { label: 'Share', disabled: false, tip: 'Copies a link to this call', kind: 'page' });
  assert.deepEqual(readyWithPage.menu.map(({ id, label, disabled }) => ({ id, label, disabled })), [
    { id: 'copy-summary', label: 'Copy summary', disabled: true },
    { id: 'copy-link', label: 'Copy recording link', disabled: false },
  ]);

  const processing = UI.callHeaderActions({ recording: { status: 'pending' }, hasPage: false, pageOffer: null, pagePublishable: false });
  assert.equal(processing.share.disabled, true);
  assert.equal(processing.share.tip, 'Ready when the recording finishes processing');
  assert.equal(processing.openVdb.disabled, true);
  assert.equal(processing.openVdb.tip, 'Ready when the recording finishes processing');
  assert.equal(processing.menu[1].disabled, true);

  for (const status of ['failed', 'none']) {
    const unavailable = UI.callHeaderActions({ recording: { status }, hasPage: false });
    assert.equal(unavailable.share.disabled, true);
    assert.equal(unavailable.share.tip, 'No recording to share');
    assert.equal(unavailable.openVdb.disabled, true);
    assert.equal(unavailable.openVdb.tip, 'No recording to share');
  }
});

test('appAction copy-call-page returns the conflict message with ok: false instead of swallowing it', async () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const match = main.match(/^async function appAction\(msg\)\s*\{[^]*?^\}/m);
  assert.ok(match, 'appAction exists in main.js');
  const copied = [];
  const conflictMessage = 'Call.md will check this page again next time it opens.';
  const recorder = {
    pages: {
      held: () => true,
      commitCopy: () => { throw new Error('must not commit on conflict'); },
    },
    async copyCallPage() {
      return { ok: false, status: 'conflict', message: conflictMessage };
    },
  };
  const appAction = vm.runInNewContext(`${match[0]}\nappAction`, {
    DATA: '/tmp/unused',
    appData: { callInfo: () => ({ info: { meeting_id: 'call-1' } }) },
    recorder,
    clipboard: { writeText: (value) => copied.push(value) },
    ui: () => {},
  });

  for (const msg of [
    { type: 'copy-call-page', id: 'call-1', pageOffer: 'offer-1', create: true },
    { type: 'copy-call-page', id: 'call-1', pageOffer: 'offer-1' },
  ]) {
    assert.deepEqual({ ...await appAction(msg) }, { ok: false, message: conflictMessage });
  }
  assert.deepEqual(copied, []);
});

test('row avatars prefer a safe app icon, else the first other person initial, else a quiet waveform', () => {
  const Format = require('../ui/call-format');
  assert.equal(Format.sendingPercent('sending', 42.4), 42);
  assert.equal(Format.sendingPercent('sending', 0), null);
  assert.equal(Format.sendingPercent('sending', 100), null);
  assert.equal(Format.sendingPercent('sending', 900), null);
  assert.equal(Format.sendingPercent('ready', 42), null);

  const iconUrl = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal(UI.safeAppIcon(iconUrl), iconUrl);
  assert.equal(UI.safeAppIcon('https://example.com/icon.png'), null);
  assert.equal(UI.safeAppIcon('javascript:alert(1)'), null);
  assert.equal(UI.safeAppIcon('data:image/svg+xml,<svg/>'), null);
  assert.deepEqual(UI.rowAvatar({ app: 'Zoom', appIcon: iconUrl, people: ['Taylor'] }), { kind: 'icon', src: iconUrl, label: 'Zoom' });
  assert.deepEqual(UI.rowAvatar({ app: 'Google Meet', appIcon: 'https://evil.example/x.png', people: ['You', 'Speaker A'] }), { kind: 'initial', initial: 'S', tint: UI.rowAvatar({ people: ['Speaker A'] }).tint, label: 'Speaker A' });
  const jordan = UI.rowAvatar({ app: 'Microsoft Teams', people: ['Jordan', 'Maya'] });
  assert.equal(jordan.kind, 'initial');
  assert.equal(jordan.initial, 'J');
  assert.ok(['sand', 'clay', 'sage', 'dusk', 'stone'].includes(jordan.tint));
  assert.deepEqual(UI.rowAvatar({ app: 'Zoom', people: ['You'] }), { kind: 'waveform', tint: 'stone', label: 'Zoom' });
  assert.deepEqual(UI.rowAvatar({ app: null, people: [] }), { kind: 'waveform', tint: 'stone', label: 'Call' });
});

test('row subtitles keep You, list other participants, and append the app name when known', () => {
  assert.deepEqual(UI.rowSubtitle({ people: [] }), { text: 'You', solo: true });
  assert.deepEqual(UI.rowSubtitle({ people: ['You'], app: 'Zoom' }), { text: 'You · Zoom', solo: true });
  assert.deepEqual(UI.rowSubtitle({ people: ['Taylor'], app: null }), { text: 'You, Taylor', solo: false });
  assert.deepEqual(UI.rowSubtitle({ people: ['Speaker A'], app: 'Google Meet' }), { text: 'You, Speaker A · Google Meet', solo: false });
  assert.deepEqual(UI.rowSubtitle({ people: [{ label: 'Jordan' }, { name: 'Maya' }], app: 'Microsoft Teams' }), { text: 'You, Jordan, Maya · Microsoft Teams', solo: false });
  // Searching matches displayed app names as well as raw app strings.
  const calls = [{ id: 'm1', title: 'Sync', startedAt: 1000, app: 'meet' }];
  assert.deepEqual(UI.visibleCalls(calls, 'google meet').map((c) => c.id), ['m1']);
});

test('live row model reflects active recording state, calendar match, paused state and search', () => {
  assert.equal(UI.liveRowModel({ recording: { active: false } }), null);
  assert.equal(UI.liveRowModel({}), null);
  const state = {
    recording: { active: true, paused: false, elapsedSec: 84, calendar_event: { id: 'ev1' } },
    features: { meetings: { upcoming: [{ id: 'ev1', title: 'Product Weekly' }] } },
  };
  assert.deepEqual(UI.liveRowModel(state), {
    title: 'Product Weekly',
    subtitle: 'You',
    solo: true,
    paused: false,
    elapsedSec: 84,
    timeLabel: 'Now',
  });
  assert.equal(UI.liveRowModel({ ...state, namesHidden: true }).title, 'Meeting');
  assert.equal(UI.liveRowModel({ ...state, recording: { ...state.recording, paused: true } }).paused, true);
  assert.equal(UI.liveRowModel(state, 'product').title, 'Product Weekly');
  assert.equal(UI.liveRowModel(state, 'missing'), null);
});
