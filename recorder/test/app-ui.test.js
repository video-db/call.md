'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { until, tick } = require('./helpers');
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

test('app names match known table entries exactly and show unknown names as given without substring mapping', () => {
  const known = [
    ['Google Meet', { kind: 'meet', letter: 'M', name: 'Google Meet' }],
    ['meet', { kind: 'meet', letter: 'M', name: 'Google Meet' }],
    ['Zoom', { kind: 'zoom', letter: 'Z', name: 'Zoom' }],
    ['zoom.us', { kind: 'zoom', letter: 'Z', name: 'Zoom' }],
    ['Microsoft Teams', { kind: 'teams', letter: 'T', name: 'Microsoft Teams' }],
    ['Microsoft Teams (work or school)', { kind: 'teams', letter: 'T', name: 'Microsoft Teams' }],
    ['Webex', { kind: 'other', letter: 'W', name: 'Webex' }],
    ['Webex Meetings', { kind: 'other', letter: 'W', name: 'Webex Meetings' }],
    ['GoToMeeting', { kind: 'other', letter: 'G', name: 'GoToMeeting' }],
    ['Slack', { kind: 'slack', letter: 'S', name: 'Slack huddle' }],
    ['FaceTime', { kind: 'other', letter: 'F', name: 'FaceTime' }],
    ['WhatsApp', { kind: 'other', letter: 'W', name: 'WhatsApp' }],
    ['Discord', { kind: 'other', letter: 'D', name: 'Discord' }],
    ['Skype', { kind: 'other', letter: 'S', name: 'Skype' }],
    ['Jitsi Meet', { kind: 'other', letter: 'J', name: 'Jitsi Meet' }],
  ];
  for (const [input, expected] of known) {
    assert.deepEqual({ ...UI.appInfo(input) }, expected, input);
  }
  const nonMeet = ['Webex Meetings', 'Cisco Webex Meetings', 'Teams Meeting', 'GoToMeeting', 'Zoho Meeting', 'Zoomify', 'Custom Dialer'];
  for (const raw of nonMeet) {
    const info = UI.appInfo(raw);
    assert.equal(info.kind, 'other', raw);
    assert.equal(info.name, raw, raw);
    assert.equal(UI.rowSubtitle({ people: ['Taylor'], app: raw }).text, `You, Taylor · ${raw}`, raw);
    assert.equal(UI.rowAvatar({ app: raw, people: [] }).label, raw, raw);
    assert.equal(UI.liveRowModel({ recording: { active: true, app: raw, title: 'Sync' } }).subtitle, `You · ${raw}`, raw);
  }
  const calls = nonMeet.map((app, i) => ({ id: `c${i}`, title: 'Sync', startedAt: 1000 + i, app }));
  assert.deepEqual(UI.visibleCalls(calls, 'google meet'), []);
});

test('processing percentages are only shown for finite reported numbers', () => {
  assert.equal(UI.listStatus({ state: 'processing' }).text, 'Processing');
  assert.equal(UI.listStatus({ state: 'processing', percent: null }).text, 'Processing');
  assert.equal(UI.listStatus({ state: 'processing', percent: '42' }).text, 'Processing');
  // Main decides the number (lib/progress-display.js); the list shows what it was given, and never 0 or 100.
  assert.equal(UI.listStatus({ state: 'processing', percent: 42.4 }).text, 'Sending 42%');
  assert.equal(UI.listStatus({ state: 'processing', percent: 100 }).text, 'Processing');
  assert.equal(UI.listStatus({ state: 'processing', percent: 900 }).text, 'Processing');
  assert.equal(UI.listStatus({ state: 'processing', percent: 0 }).text, 'Processing');
  assert.equal(UI.listStatus({ state: 'failed' }).kind, 'failed');
  assert.equal(UI.listStatus({ state: 'failed' }).text, 'Couldn’t process');
  assert.equal(UI.listStatus({ state: 'none' }).text, '');
  assert.equal(UI.listStatus({ state: 'ready' }).text, '', 'a ready call needs no pill');
  assert.deepEqual(UI.listStatus({ deletion: 'deleting' }), { text: 'Deleting', kind: 'deleting' });
  assert.equal(UI.listStatus({ deletion: 'page' }).tip, 'Nothing deleted yet');
  assert.equal(UI.listStatus({ state: 'ready', deletion: 'media' }).tip, 'Page removed. Still in VideoDB');
  for (const platform of ['darwin', 'win32', 'linux']) {
    assert.equal(UI.listStatus({ deletion: 'local' }, platform).tip,
      platform === 'darwin' ? 'Removed online. Folder still on this Mac' : 'Removed online. Folder still on this computer');
  }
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
    Rail.playerPlaceholder({ recording: { status: 'pending', delivery: { state: 'sending', percent: 64 } } }, { summaryReady: true }),
    { kind: 'processing', title: 'Recording', percent: 64, spinner: false, note: null, action: null },
  );
  // Main gives no number (or 100): the calm spinner shows.
  for (const delivery of [{ state: 'sending', percent: 100 }, { state: 'sending', percent: null }, { percent: 0 }]) {
    assert.deepEqual(Rail.playerPlaceholder({ recording: { status: 'pending', delivery } }, { summaryReady: true }), { kind: 'processing', title: 'Processing recording', percent: null, spinner: true, note: null, action: null }, JSON.stringify(delivery));
  }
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
    speaking: false,
  });
  assert.equal(UI.liveRowModel({ ...state, namesHidden: true }).title, 'Meeting');
  assert.equal(UI.liveRowModel({ ...state, recording: { ...state.recording, paused: true } }).paused, true);
  assert.equal(UI.liveRowModel(state, 'product').title, 'Product Weekly');
  assert.equal(UI.liveRowModel(state, 'missing'), null);
});

function mountListApp(initialState, onAction = () => ({ ok: true })) {
  const theme = { matches: false, addEventListener(_, fn) { this.changed = fn; } };
  const byId = new Map();
  const matchesSimple = (node, sel) => {
    if (!node || !node.tagName || node.tagName === '#text') return false;
    let rest = sel.trim();
    if (!rest) return false;
    const notDisabled = rest.includes(':not(:disabled)');
    rest = rest.replace(':not(:disabled)', '');
    if (notDisabled && node.disabled) return false;
    const attrs = [];
    rest = rest.replace(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g, (_, name, val) => { attrs.push([name, val]); return ''; });
    const idMatch = /#([a-zA-Z0-9_-]+)/.exec(rest);
    if (idMatch) { if (node.id !== idMatch[1]) return false; rest = rest.replace(idMatch[0], ''); }
    const classes = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
    rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, '');
    if (rest && node.tagName !== rest.toUpperCase()) return false;
    for (const c of classes) if (!node.classList.contains(c)) return false;
    for (const [k, v] of attrs) {
      const got = node.getAttribute(k);
      if (got === null || (v !== undefined && got !== v)) return false;
    }
    return true;
  };
  const matches = (node, sel) => sel.split(',').some((part) => {
    const tokens = part.trim().split(/\s+/);
    if (!matchesSimple(node, tokens[tokens.length - 1])) return false;
    let cur = node.parentElement;
    for (let i = tokens.length - 2; i >= 0; i--) {
      while (cur && !matchesSimple(cur, tokens[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  });
  let doc;
  const resetFocusIfRemoved = (node) => {
    if (doc && doc.activeElement && node && node.contains && node.contains(doc.activeElement)) doc.activeElement = doc.body;
  };
  class Node {
    constructor(tag, id = '') {
      this.tagName = tag === '#text' ? '#text' : tag.toUpperCase();
      this._id = id;
      this.children = [];
      this.parentElement = null;
      this.attrs = id ? { id } : {};
      this.listeners = new Map();
      this.style = { setProperty() {} };
      this._classes = new Set();
      this._text = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.scrollTop = 0;
      this.tabIndex = tag === 'button' ? 0 : -1;
      const self = this;
      this.classList = {
        add: (...cs) => cs.forEach((c) => { if (c) self._classes.add(c); }),
        remove: (...cs) => cs.forEach((c) => self._classes.delete(c)),
        contains: (c) => self._classes.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !self._classes.has(c) : Boolean(force);
          if (on) self._classes.add(c); else self._classes.delete(c);
          return on;
        },
      };
      this.dataset = new Proxy({}, {
        get: (_, prop) => self.attrs[`data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`],
        set: (_, prop, val) => { self.attrs[`data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`] = String(val); return true; },
      });
      if (id) byId.set(id, this);
    }
    get id() { return this._id; }
    set id(v) {
      if (this._id && byId.get(this._id) === this) byId.delete(this._id);
      this._id = String(v);
      this.attrs.id = this._id;
      if (this._id) byId.set(this._id, this);
    }
    get className() { return [...this._classes].join(' '); }
    set className(v) { this._classes = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
    get childElementCount() { return this.children.filter(child => child.tagName !== "#text").length; }
    get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
    set textContent(v) { this.children.forEach(resetFocusIfRemoved); this._text = String(v); this.children = []; }
    get firstChild() { return this.children[0] || null; }
    get lastChild() { return this.children.at(-1) || null; }
    get isConnected() {
      let cur = this;
      while (cur) { if (cur === doc.body) return true; cur = cur.parentElement; }
      return false;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        const node = typeof n === 'string' ? Object.assign(new Node('#text'), { _text: n }) : n;
        if (node.parentElement) node.remove();
        node.parentElement = this;
        this.children.push(node);
      }
    }
    prepend(...nodes) {
      const items = nodes.filter(Boolean).map((n) => (typeof n === 'string' ? Object.assign(new Node('#text'), { _text: n }) : n));
      for (const node of items) { if (node.parentElement) node.remove(); node.parentElement = this; }
      this.children.unshift(...items);
    }
    insertBefore(node, before) {
      if (!before) return this.append(node);
      node.parentElement = this;
      this.children.splice(this.children.indexOf(before), 0, node);
    }
    replaceWith(node) {
      const parent = this.parentElement;
      parent.insertBefore(node, this);
      this.remove();
    }
    replaceChildren(...nodes) {
      this.children.forEach(resetFocusIfRemoved);
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    remove() {
      if (!this.parentElement) return;
      resetFocusIfRemoved(this);
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
    }
    getAttribute(k) { return this.attrs[k] ?? null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    async dispatch(type, ev = {}) {
      const event = { target: this, stopPropagation() {}, preventDefault() {}, ...ev };
      for (const fn of this.listeners.get(type) || []) await fn(event);
    }
    async click() { await this.dispatch('click'); }
    focus() { if (doc) doc.activeElement = this; }
    select() {}
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatch('close'); }
    scrollIntoView() {}
    getBoundingClientRect() { return { left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30 }; }
    getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()]; }
    closest(sel) {
      let cur = this;
      while (cur) { if (matches(cur, sel)) return cur; cur = cur.parentElement; }
      return null;
    }
    matches(sel) { return matches(this, sel); }
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains && c.contains(node));
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (matches(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }
  const body = new Node('body', 'body');
  const rootEl = new Node('html');
  const sidebar = new Node('aside');
  sidebar.classList.add('sidebar');
  const toolbar = new Node('div');
  toolbar.classList.add('toolbar');
  body.append(sidebar, toolbar);
  const ids = [
    'update-download', 'download-label', 'download-percent', 'download-fill', 'update-ready', 'update-version', 'update-restart', 'update-announcement',
    'nav-glide', 'nav-calls', 'nav-connect', 'get-started', 'tip-card', 'credit', 'credit-amount',
    'add-credit', 'nav-help', 'help-foot', 'help-menu', 'help-replay', 'help-whats-new', 'help-notes',
    'wn-dot', 'call-count', 'settings', 'avatar', 'account-label', 'back', 'view-title',
    'theme-toggle', 'search-label', 'call-search', 'search-shortcut', 'rec-pill', 'rec-label', 'rec-clock',
    'stop', 'record', 'content', 'notice', 'quote', 'edu-spot', 'edu-coach',
  ];
  for (const id of ids) {
    const tag = ['nav-calls', 'nav-connect', 'nav-help', 'help-replay', 'help-whats-new', 'help-notes', 'settings', 'add-credit', 'back', 'stop', 'record', 'theme-toggle'].includes(id) ? 'button' : id === 'call-search' ? 'input' : 'div';
    const n = new Node(tag, id);
    if (['get-started', 'help-menu', 'wn-dot', 'tip-card', 'credit', 'back', 'rec-pill', 'notice', 'quote', 'edu-spot', 'edu-coach'].includes(id)) n.hidden = true;
    if (['nav-help', 'nav-glide', 'get-started'].includes(id)) sidebar.append(n);
    else if (['help-replay', 'help-whats-new', 'help-notes'].includes(id)) byId.get('help-menu').append(n);
    else if (id === 'record') toolbar.append(n);
    else body.append(n);
  }
  const docListeners = new Map();
  doc = {
    documentElement: rootEl,
    body,
    activeElement: body,
    hidden: false,
    fonts: { ready: Promise.resolve() },
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new Node(tag),
    createElementNS: (_ns, tag) => new Node(tag),
    createTextNode: (t) => Object.assign(new Node('#text'), { _text: String(t) }),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    _emit: async (type, ev = {}) => {
      for (const fn of docListeners.get(type) || []) await fn({ stopPropagation() {}, preventDefault() {}, ...ev });
    },
  };
  let listener = null;
  let state = structuredClone(initialState);
  const win = {
    document: doc,
    navigator: { platform: 'MacIntel' },
    innerWidth: 1180,
    innerHeight: 720,
    matchMedia: query => query.includes('color-scheme') ? theme : { matches: false },
    requestAnimationFrame: (fn) => { fn(); return 1; },
    requestIdleCallback: () => 1,
    addEventListener: () => {},
    getComputedStyle: () => ({ borderTopLeftRadius: '8px' }),
    CallFormat: require('../ui/call-format'),
    CallmdInvitees: require('../lib/invitees'),
    CallmdCalendar: require('../ui/coming-up-rules'),
    CallPage: { summary: Summary, transcript: require('../ui/call-transcript'), coach: require('../ui/call-coach'), rail: Rail },
    callmd: {
      platform: 'darwin',
      send: (_ch, msg) => { if (msg.type === 'settings') onAction(msg); },
      on: (ch, fn) => { if (ch === 'app') listener = fn; },
      invoke: async (_ch, msg) => (msg.type === 'state' ? state : ['toggle-theme', 'update-restart', 'rename-call', 'copy-existing-page', 'delete-call', 'live-control', 'local-mcp-off', 'chatgpt-restart', 'chatgpt-later'].includes(msg.type) ? onAction(msg) : { ok: true }),
    },
  };
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
  vm.runInNewContext(src, {
    window: win,
    innerWidth: 1180,
    innerHeight: 720,
    addEventListener: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ borderTopLeftRadius: '8px' }),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
    Date,
    Intl,
    Math,
    JSON,
    Map,
    Set,
    Promise,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
  });
  return {
    doc,
    byId,
    setDark(dark) { theme.matches = dark; theme.changed(); },
    update: updates => listener({ type: 'update', updates }),
    speak: speaking => listener({ type: 'speaking', speaking }),
    pushState: (next) => { state = structuredClone(next); listener({ type: 'state', state }); },
    search: async (value) => {
      const input = byId.get('call-search');
      input.value = value;
      await input.dispatch('input');
    },
  };
}

test('Ask names one reader or Both and counts down to the first expiry', (t) => {
  const { doc } = mountListApp({ calls: [], recording: {} });
  const el = (tag, className, text = '') => Object.assign(doc.createElement(tag), { className, textContent: String(text) });
  const row = el('div', 'allow-row');
  row.id = 'allow-row';
  const grants = {};
  const localMcp = { claude: { added: true }, chatgpt: { added: true }, grants };
  const ctx = { doc, el, S: { selected: 'call', state: { localMcp } }, button: (name, cls) => el('button', cls, name), icon: name => el('svg', name) };
  t.after(() => { ctx.S.state = {}; Rail.updateAsk(ctx); }); // clear the countdown
  const label = () => {
    Rail.updateAsk(ctx);
    const text = row.querySelector('.allow-text');
    if (Object.keys(grants).length) {
      assert.equal(text.getAttribute('role'), 'status');
      assert.equal(text.getAttribute('aria-label'), text.textContent);
    }
    return text.textContent;
  };
  localMcp.claude.added = false;
  Rail.updateAsk(ctx);
  const connection = row.querySelector('.allow-who');
  assert.equal(connection.querySelector('.long').textContent, 'ChatGPT and Codex');
  assert.equal(connection.querySelector('.short').textContent, 'ChatGPT');
  assert.equal(connection.getAttribute('aria-label'), 'ChatGPT and Codex');
  localMcp.claude.added = true;
  Rail.updateAsk(ctx);
  const names = row.querySelector('.allow-who');
  assert.equal(names.querySelector('.long').textContent, 'Claude and ChatGPT');
  assert.equal(names.querySelector('.short').textContent, 'Both apps');
  assert.equal(names.getAttribute('aria-label'), 'Claude and ChatGPT');
  grants.codex = { id: 'call', until: Date.now() + 15 * 60000 };
  assert.equal(label(), 'ChatGPT can read · 15 min');
  grants.claude = { id: 'call', until: Date.now() + 15 * 60000 };
  assert.equal(label(), 'Both can read · 15 min');
  grants.claude.until -= 6 * 60000;
  assert.equal(label(), 'Both can read · 9 min');
  delete grants.codex;
  assert.equal(label(), 'Claude can read · 9 min');
});

test('Calls gets only throttled speech changes, including silence after the last caption', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const CAP = require('../ui/captions');
  const txModel = CAP.create(), txState = { running: true, muted: {} };
  const messages = [], timers = [];
  let now = 100;
  const ctx = vm.createContext({
    CAP, txModel, txState, recorder: { m: { live: true } }, Date: { now: () => now },
    appWindow: { post: msg => messages.push({ ...msg }) },
    setTimeout: (fn, ms) => { assert.equal(ms, 250); return timers.push(fn); },
  });
  vm.runInContext(main.match(/function callSpeaking\(now\)[\s\S]*?function scheduleSpeaking\(\) [\s\S]*?\n\}/)[0], ctx);
  txModel.speakingUntil.me = now + CAP.SPEAKING_MS;
  ctx.scheduleSpeaking();
  ctx.scheduleSpeaking();
  assert.equal(timers.length, 1);
  const tick = () => { now += 250; timers.shift()(); };
  tick();
  tick();
  txState.micSilent = true;
  assert.equal(ctx.callSpeaking(now), false);
  txModel.speakingUntil.them = now + CAP.SPEAKING_MS;
  assert.equal(ctx.callSpeaking(now), true);
  txState.muted.them = true;
  assert.equal(ctx.callSpeaking(now), false);
  txState.muted.them = false;
  now += CAP.SPEAKING_MS;
  tick();
  assert.deepEqual(messages, [{ type: 'speaking', speaking: true }, { type: 'speaking', speaking: false }]);
  assert.equal(timers.length, 0);
});

test('the live wave changes in place, pauses and keeps the timer accessible', async () => {
  const recording = { active: true, status: 'recording', elapsedSec: 104 };
  const app = mountListApp({ recording, calls: [] });
  await new Promise((resolve) => setImmediate(resolve));
  const wave = app.byId.get('live-wave');
  assert.equal(wave.children.length, 3);
  assert.equal(wave.classList.contains('speaking'), false);
  assert.equal(app.byId.get('live-row-clock').getAttribute('aria-label'), 'Recording, 1:44');
  app.speak(true);
  assert.equal(wave.classList.contains('speaking'), true);
  app.speak(false);
  assert.equal(wave.classList.contains('speaking'), false);
  app.pushState({ recording: { ...recording, paused: true, speaking: true }, calls: [] });
  app.speak(true);
  assert.equal(app.byId.get('live-wave').classList.contains('speaking'), false);
  assert.equal(app.byId.get('live-row-clock').getAttribute('aria-label'), 'Paused, 1:44');
});

test('the time stays beside the visible menu while status settles, instantly under Reduce Motion', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.css'), 'utf8');
  assert.doesNotMatch(css, /live-ring|\.disc(?:-wrap)?\.live::after|\.call-row\.live\s*\{[^}]*gradient/);
  assert.match(css, /prefers-reduced-motion: no-preference\)\s*\{\s*\.call-row:not\(\.paused\) \.live-wave i \{ animation-name: idle-breath;[\s\S]*?\.live-wave\.speaking i \{ animation-name: mic-activity;/);
  assert.match(css, /\.corner \{ flex: none; display: flex; align-items: center; gap: 8px;/);
  assert.match(css, /\.row-more \{[^}]*width: 20px; height: 28px; margin-left: -10px;/);
  assert.doesNotMatch(css, /\.row-(?:time|more)[^{)]*\{[^}]*opacity: 0/);
  assert.match(css, /\.settled \.status-slot[^}]*animation: settle 200ms ease-out/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*?\.settled \.status-slot[^}]*animation: none !important; opacity: 0;/);
});

test('filtering out the live row shows No calls match and never enables Record a call while a recording runs', async () => {
  const idleEmpty = UI.listViewMode({ calls: [], recording: { active: false, status: 'idle' } }, '');
  assert.equal(idleEmpty.kind, 'empty');
  assert.equal(idleEmpty.showRecord, true);
  assert.equal(idleEmpty.canRecord, true);

  const liveFiltered = UI.listViewMode({ calls: [], recording: { active: true, status: 'recording', title: 'Standup' } }, 'budget');
  assert.equal(liveFiltered.kind, 'no-match');
  assert.equal(liveFiltered.query, 'budget');
  assert.equal(liveFiltered.showRecord, false);
  assert.equal(liveFiltered.canRecord, false);

  for (const status of ['starting', 'signin', 'recording', 'paused', 'stopping']) {
    const active = status === 'recording' || status === 'paused';
    const mode = UI.listViewMode({ calls: [], recording: { active, status } }, '');
    assert.equal(mode.kind, active ? 'rows' : 'empty', status);
    assert.equal(mode.showRecord, !active, status);
    assert.equal(mode.canRecord, false, status);
  }
  const staleFlag = UI.listViewMode({ calls: [], recording: { active: false, status: 'recording' } }, '');
  assert.equal(staleFlag.kind, 'empty');
  assert.equal(staleFlag.showRecord, false);
  assert.equal(staleFlag.canRecord, false);

  const app = mountListApp({ calls: [], recording: { active: true, status: 'recording', elapsedSec: 12, title: 'Standup' } });
  await new Promise((r) => setImmediate(r));
  await app.search('budget');
  const content = app.byId.get('content');
  assert.equal(content.querySelectorAll('.empty').length, 0);
  assert.equal(content.querySelector('.no-match').textContent, 'No calls match “budget”');
  assert.equal(content.querySelectorAll('.record').length, 0);
  assert.equal(app.byId.get('record').hidden, true);
  assert.equal(app.byId.get('record').disabled, true);

  await app.search('');
  for (const status of ['starting', 'signin', 'recording', 'paused', 'stopping']) {
    const active = status === 'recording' || status === 'paused';
    app.pushState({ calls: [], recording: { active, status, elapsedSec: 5, title: 'Standup' } });
    const enabled = [app.byId.get('record'), ...content.querySelectorAll('.empty .record')].filter((b) => !b.hidden && !b.disabled);
    assert.equal(enabled.length, 0, `no enabled Record a call during ${status}`);
  }

  app.pushState({ calls: [], recording: { active: false, status: 'idle', elapsedSec: 0 } });
  assert.equal(app.byId.get('record').hidden, false);
  assert.equal(app.byId.get('record').disabled, false);
  assert.equal(content.querySelector('.empty .record').disabled, false);
});

test('Calls menus match each state and only offer an existing page link', () => {
  const menu = (state, extra) => UI.callMenuItems({ state, ...extra }, true).map(item => [item.label, item.hint || '', !!item.disabled]);
  const rename = ['Rename', '', false], remove = ['Delete', '', false], missing = ['Copy link', 'No page yet', true];
  assert.deepEqual(menu('ready', { hasPage: true }), [rename, ['Copy link', '', false], remove]);
  for (const state of ['ready', 'none']) assert.deepEqual(menu(state), [rename, missing, remove]);
  assert.deepEqual(menu('processing', { hasPage: true }), [rename, missing, ['Delete', 'When ready', true]]);
  assert.deepEqual(menu('failed'), [rename, remove]);
  for (const paused of [true, false]) assert.deepEqual(menu('live', { paused }), [[paused ? 'Resume' : 'Pause', '', false], ['Stop recording', '', false], rename]);
  const unavailable = ['Rename', '', true];
  assert.deepEqual(menu('ready', { deletion: 'deleting' }), [unavailable, ['Delete', 'Deleting', true]]);
  assert.deepEqual(menu('ready', { deletion: 'media' }), [unavailable, ['Delete', 'Try again', false]]);
});

test('inline title editing survives progress, refuses blank input, cancels on Escape and saves on Enter', async () => {
  const sent = [];
  const call = { id: 'p', state: 'processing', title: 'Sync', percent: 23 };
  const app = mountListApp({ calls: [call] }, message => sent.push({ ...message }));
  await new Promise(resolve => setImmediate(resolve));
  const edit = async () => {
    await app.doc.querySelector('.row-more').click();
    await app.doc.querySelector('.row-menu button').click();
    return app.doc.querySelector('.rename-call');
  };
  const input = await edit();
  input.value = '   ';
  await input.dispatch('keydown', { key: 'Enter' });
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  await input.dispatch('keydown', { key: 'Escape' });
  assert.equal(app.doc.querySelector('.rename-call'), null);
  assert.deepEqual(sent, []);
  (await edit()).value = ' Weekly sync ';
  app.pushState({ calls: [{ ...call, percent: 45 }] });
  await app.doc.querySelector('.rename-call').dispatch('keydown', { key: 'Enter' });
  assert.deepEqual(sent, [{ type: 'rename-call', id: 'p', title: 'Weekly sync' }]);
  app.pushState({ calls: [{ ...call, state: 'ready' }] });
  assert.equal(app.doc.querySelector('.settled .status-slot').getAttribute('aria-hidden'), 'true');
});

test('With Delete off, IPC and reconnect refuse work while Rename and Copy link remain available', async () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const flag = 'const DELETE_ENABLED = false;';
  for (const state of ['ready', 'failed', 'processing', 'none', 'live']) {
    assert.ok(!UI.callMenuItems({ state }, false).some(item => item.icon === 'trash'));
  }
  const action = main.match(/^async function appAction\(msg\)\s*\{[^]*?^\}/m)[0];
  const watch = main.match(/^function watchMeetingsNetwork\(\)\s*\{[^]*?^\}/m)[0];
  const calls = [];
  let check;
  const { run, reconnect } = vm.runInNewContext([flag, action, watch, '({ run: appAction, reconnect: watchMeetingsNetwork })'].join('\n'), {
    recorder: { deletes: { start() { assert.fail('Delete dispatched'); }, retry() { assert.fail('Delete resumed'); } },
      renameCall: (id, title) => { calls.push([id, title]); return { ok: true }; } },
    callPageState: () => ({ pageUrl: 'https://example.org/call' }),
    clipboard: { writeText: url => calls.push(url) },
    setInterval(fn) { check = fn; return { unref() {} }; },
    net: { online: true }, meetingsWasOnline: false, meetingsJobTick: reason => calls.push(reason),
  });
  for (const confirmed of [true, false]) assert.equal((await run({ type: 'delete-call', id: 'call', confirmed })).ok, false);
  reconnect();
  check();
  assert.ok((await run({ type: 'rename-call', id: 'call', title: 'Title' })).ok);
  assert.ok((await run({ type: 'copy-existing-page', id: 'call' })).ok);
  assert.deepEqual(calls, ['network', ['call', 'Title'], 'https://example.org/call']);
  assert.match(main, /recorder\.resumeExportPolls\(\{ resumeDeletions: DELETE_ENABLED \}\)/);
});

test('When enabled, Delete requires confirmation once, Cancel does nothing and a retry skips the confirm', async () => {
  const sent = [];
  const call = { id: 'f', state: 'failed', title: 'Sync' };
  const app = mountListApp({ deleteEnabled: true, calls: [call] }, message => sent.push({ ...message }));
  await new Promise(resolve => setImmediate(resolve));
  const remove = async () => {
    await app.doc.querySelector('.row-more').click();
    await app.doc.querySelector('.row-menu .danger').click();
  };
  assert.equal(app.doc.querySelector('.status-slot.failed').textContent, 'Couldn’t process');
  assert.equal(app.doc.querySelector('.row-act'), null);
  await remove();
  await app.doc.querySelector('.delete-call button').click();
  assert.deepEqual(sent, []);
  await remove();
  await app.doc.querySelector('.delete-call .danger').click();
  app.pushState({ deleteEnabled: true, calls: [{ ...call, deletion: 'page' }] });
  assert.equal(app.doc.querySelector('.status-slot').dataset.tip, 'Nothing deleted yet');
  await remove();
  assert.equal(app.doc.querySelector('.delete-call'), null);
  assert.deepEqual(sent, [true, false].map(confirmed => ({ type: 'delete-call', id: 'f', confirmed })));
});

test('Delete uses the action notice only for refused or unanswered confirmations', async () => {
  const call = { id: 'f', state: 'ready', title: 'Sync' };
  for (const [respond, expected] of [
    [() => ({ ok: false, accepted: false, reason: 'active_writer', message: 'Private error' }), "This call is still processing. Delete it when it's ready."],
    [() => ({ ok: false, accepted: false, reason: 'unknown_media' }), "Couldn't find this call's recording in VideoDB. Nothing was deleted."],
    [() => ({ ok: false, accepted: false, reason: 'unexpected', message: 'Private error' }), 'That action couldn’t be completed. Please try again.'],
    [() => undefined, 'That action couldn’t be completed. Please try again.'],
    [() => { throw new Error('Unavailable'); }, 'That action couldn’t be completed. Please try again.'],
    [() => ({ ok: false, accepted: true }), null],
    [() => ({ ok: false, pending: true }), null],
  ]) {
    const app = mountListApp({ deleteEnabled: true, calls: [call] }, respond);
    await new Promise(resolve => setImmediate(resolve));
    await app.doc.querySelector('.row-more').click();
    await app.doc.querySelector('.row-menu .danger').click();
    await app.doc.querySelector('.delete-call .danger').click();
    const notice = app.byId.get('notice');
    assert.equal(notice.hidden, expected === null);
    if (expected) assert.equal(notice.textContent, expected);
  }
});

test('a deleted row starts collapsing even when the other calls stay unchanged', async () => {
  const kept = { id: 'keep', state: 'ready', startedAt: 1000 };
  const deleting = { id: 'remove', state: 'ready', startedAt: 2000, deletion: 'deleting' };
  const app = mountListApp({ calls: [deleting, kept] });
  await new Promise(resolve => setImmediate(resolve));
  app.pushState({ calls: [kept] });
  assert.equal(app.doc.querySelector('.call-row.leaving')?.dataset.callId, deleting.id);
  await new Promise(resolve => setTimeout(resolve, 210));
  assert.deepEqual(app.doc.querySelectorAll('.call-row').map(row => row.dataset.callId), [kept.id]);
});

test('re-renders keep keyboard focus on the row more button by call id, including failed calls', async () => {
  const now = Date.now();
  const baseCalls = [
    { id: 'p1', title: 'Uploading call', startedAt: now - 1000, durationSec: 40, state: 'processing', percent: 42, people: [], app: null },
    { id: 'r1', title: 'Ready call', startedAt: now - 2000, durationSec: 120, state: 'ready', people: ['Priya'], app: 'Zoom' },
    { id: 'f1', title: 'Failed call', startedAt: now - 3000, durationSec: 37, state: 'failed', people: [], app: null },
  ];
  const app = mountListApp({ calls: baseCalls, recording: { active: false, status: 'idle', elapsedSec: 0 } });
  await new Promise((r) => setImmediate(r));

  assert.equal(app.doc.querySelector('[data-call-id="p1"] .status-slot').getAttribute('aria-label'), 'Processing 42%');
  const initialMore = app.doc.querySelector('[data-call-id="r1"] .row-more');
  assert.equal(initialMore.tabIndex, 0, 'row more button stays in natural Tab order');
  assert.equal(initialMore.getAttribute('aria-expanded'), 'false');

  // Focus the menu on failed call f1, force re-render via percent update on p1.
  app.doc.querySelector('[data-call-id="f1"] .row-more').focus();
  app.pushState({
    calls: baseCalls.map((c) => (c.id === 'p1' ? { ...c, percent: 55 } : c)),
    recording: { active: false, status: 'idle', elapsedSec: 0 },
  });
  assert.notEqual(app.doc.activeElement, app.doc.body);
  assert.equal(app.doc.activeElement, app.doc.querySelector('[data-call-id="f1"] .row-more'));

  // Focus ⋯ on ready call r1, force re-render via percent update on p1.
  app.doc.querySelector('[data-call-id="r1"] .row-more').focus();
  app.pushState({
    calls: baseCalls.map((c) => (c.id === 'p1' ? { ...c, percent: 68 } : c)),
    recording: { active: false, status: 'idle', elapsedSec: 0 },
  });
  assert.notEqual(app.doc.activeElement, app.doc.body);
  assert.equal(app.doc.activeElement, app.doc.querySelector('[data-call-id="r1"] .row-more'));

  // Open ⋯ menu on r1 (focus moves inside .row-menu), then force re-render.
  await app.doc.querySelector('[data-call-id="r1"] .row-more').click();
  assert.ok(app.doc.querySelector('.row-menu').contains(app.doc.activeElement));
  app.pushState({
    calls: baseCalls.map((c) => (c.id === 'p1' ? { ...c, percent: 79 } : c)),
    recording: { active: false, status: 'idle', elapsedSec: 0 },
  });
  assert.notEqual(app.doc.activeElement, app.doc.body);
  assert.equal(app.doc.activeElement, app.doc.querySelector('[data-call-id="r1"] .row-more'));
});

test('Calls switches the effective theme and tracks toolbar and Settings saves separately', async t => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const { loadSettings, saveSettingsFile, sanitizePatch } = require('../lib/settings');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'callmd-theme-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  const getSettings = () => loadSettings(file);
  const nativeTheme = { shouldUseDarkColors: false };
  const events = [];
  let write;
  const source = ['applyAppearance', 'toggleTheme', 'saveFromSettings']
    .map(name => main.match(new RegExp('^function ' + name + '[(][^]*?^}', 'm'))[0]).join('\n');
  const { toggleTheme, saveFromSettings } = vm.runInNewContext(source + '\n({ toggleTheme, saveFromSettings })', {
    nativeTheme, appWindow: null, sidePanel: null,
    Analytics: require('../lib/analytics'),
    sanitize: sanitizePatch, getSettings,
    trySettings: patch => saveSettingsFile(file, patch, { write }).ok,
    pushState() {}, refreshTray() {}, log() {},
    track: (name, props) => events.push([name, { ...props }]),
  });
  const app = mountListApp({ calls: [], recording: {} }, msg => {
    assert.equal(msg.type, 'toggle-theme');
    return toggleTheme();
  });
  await new Promise(resolve => setImmediate(resolve));
  const button = app.byId.get('theme-toggle');
  assert.equal(button.hidden, false);
  assert.equal(button.dataset.tip, 'Dark theme');
  assert.equal(button.getAttribute('aria-label'), 'Switch to dark theme');
  await button.click();
  assert.equal(getSettings().appearance, 'dark');
  assert.equal(nativeTheme.themeSource, 'dark');
  assert.deepEqual(events.splice(0), [['callmd_theme_toggled', { theme: 'dark' }]]);
  nativeTheme.shouldUseDarkColors = true;
  app.setDark(true);
  assert.equal(button.dataset.tip, 'Light theme');
  assert.equal(button.getAttribute('aria-label'), 'Switch to light theme');
  await button.click();
  assert.equal(getSettings().appearance, 'light');
  assert.deepEqual(events.splice(0), [['callmd_theme_toggled', { theme: 'light' }]]);
  app.setDark(false);
  assert.equal(button.dataset.tip, 'Dark theme');
  assert.equal(saveFromSettings({ appearance: 'system' }).ok, true);
  assert.deepEqual(events.splice(0), [['callmd_settings_changed', { setting: 'appearance', value: 'system' }]]);
  app.setDark(true);
  assert.equal(button.dataset.tip, 'Light theme');
  write = () => { throw new Error('Cannot write settings'); };
  assert.equal(toggleTheme().ok, false);
  assert.equal(getSettings().appearance, 'system');
  assert.equal(nativeTheme.themeSource, 'system');
  assert.deepEqual(events, []);
});

test('Coming up promotes the next joinable meeting, respecting skipped reminders', async () => {
  const now = Date.now();
  const upcoming = [{ id: 'next', title: 'Planning', start: now, end: now + 1800000, link: 'https://example.org/meeting', attendees: [] }];
  const state = { calls: [], recording: {}, account: { signedIn: true }, features: { meetings: { on: true, upcoming } } };
  const app = mountListApp(state);
  await new Promise(resolve => setImmediate(resolve));
  const row = app.doc.querySelector('.cu-row.next.joinable');
  assert.ok(row);
  assert.equal(row.querySelector('.cu-act').textContent, 'Join and record');
  assert.equal(row.querySelector('.cu-act').disabled, false);
  app.pushState({ ...state, reminders: { skipped: ['next'] } });
  assert.equal(row.classList.contains('joinable'), false);
  assert.equal(row.querySelector('.cu-act').disabled, true);
});

test('Calls shows only active downloads and ready updates, including a Debian install', async () => {
  const actions = [];
  const app = mountListApp({ platform: 'linux', calls: [], recording: {} }, m => actions.push({ ...m }));
  await new Promise(resolve => setImmediate(resolve));
  const get = id => app.byId.get(id);
  const download = get('update-download'), ready = get('update-ready'), restart = get('update-restart');
  assert.ok(download.hidden && ready.hidden);
  const version = '2.2.1';
  app.update({ state: 'downloading', version, progress: 42 });
  assert.ok(!download.hidden && ready.hidden);
  assert.equal(get('download-label').textContent, 'Downloading 2.2.1');
  assert.equal(get('download-fill').style.width, '42%');
  await download.click();
  assert.deepEqual(actions.shift(), { type: 'settings', tab: 'account' });
  for (const state of ['preparing', 'failed', 'idle', 'checking', 'current', 'unavailable']) {
    app.update({ state, version });
    assert.ok(download.hidden && ready.hidden, state);
  }
  app.update({ state: 'ready', version });
  assert.ok(download.hidden && !ready.hidden);
  assert.equal(get('update-announcement').textContent, 'Update available, 2.2.1');
  assert.equal(restart.textContent, 'Restart to update');
  app.update({ state: 'ready', version, busy: true });
  assert.equal(restart.textContent, 'Restart when done');
  await restart.click();
  assert.deepEqual(actions.shift(), { type: 'update-restart' });
  app.update({ state: 'ready', version, busy: true, queued: true });
  assert.equal(restart.textContent, 'Restarts after processing');
  assert.equal(restart.disabled, true);
});

// Local-only calls. No Electron, credentials, client or remote assets.
function deleteRecorder(dataDir, paths) {
  return {
    d: { dataDir }, paths, pages: { hasWork: () => false },
    clearLabelRetry() {}, indexRecording() {}, log() {},
    pendingRenames: new Map(), sessions: new Map(), mediaAnswers: new Map(),
    saveChecks: new Map(), exportChecks: new Map(), mediaWrites: new Set(),
  };
}

function deleteFixture(t) {
  const P = require('../lib/paths');
  const { CallDeletes } = require('../lib/call-delete');
  const { updateIndex } = require('../lib/export-md');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'delete-io-'));
  const previous = process.env.CALL_MD_MEETINGS_DIR;
  process.env.CALL_MD_MEETINGS_DIR = path.join(root, 'meetings');
  t.after(() => {
    if (previous === undefined) delete process.env.CALL_MD_MEETINGS_DIR;
    else process.env.CALL_MD_MEETINGS_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dataDir = path.join(root, 'profile');
  const paths = P.layout(dataDir);
  assert.equal(paths.meetings, path.join(root, 'meetings'));
  const id = '2026-01-12-1400-sample';
  const title = 'RC 2.2.1 test planning session';
  const dir = P.meetingDir(dataDir, id);
  const info = path.join(dir, 'info.json');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(info, JSON.stringify({
    meeting_id: id, title, status: 'complete', started_at: '2026-01-12T14:00:00Z',
    ended_at: '2026-01-12T14:12:00Z', capture_session_id: 'sample', collection_id: 'local',
  }));
  const other = '2026-01-12-1200-keep';
  const kept = updateIndex('', { date: '2026-01-12', name: 'Keep', duration: '05:00', path: other });
  fs.writeFileSync(paths.index, updateIndex(kept, { date: '2026-01-12', name: title, duration: '12:00', path: id }));
  const rec = deleteRecorder(dataDir, paths);
  const logs = [];
  rec.log = (level, msg, fields) => logs.push({ level, msg, ...fields });
  rec.deletes = new CallDeletes(rec);
  const journal = rec.deletes.file(id);
  // Bypass the application's fallback readers and the injected fault.
  const read = fs.readFileSync;
  const indexState = () => {
    const raw = read(paths.index, 'utf8');
    assert.ok(raw.includes(other), 'unrelated entry must survive');
    return { name: raw.includes(title), path: raw.includes(id) };
  };
  assert.deepEqual(indexState(), { name: true, path: true });
  const tomb = rec.deletes.tombstone(id);
  t.after(() => rec.deletes.close());
  return { rec, id, dir, title, info, journal, tomb, frozen: path.join(tomb, 'info.json'), logs, indexState };
}

function lockRead(t, target, { firstOnly = false, onBusy } = {}) {
  const read = fs.readFileSync;
  let faults = 0;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === target && (!firstOnly || !faults)) {
      faults++;
      onBusy?.();
      throw Object.assign(new Error('file busy'), { code: 'EBUSY' });
    }
    return read(file, ...args);
  });
  return () => {
    mock.mock.restore();
    assert.ok(faults > 0, 'expected the targeted read');
    return faults;
  };
}

test('Delete I/O: unlocked control removes only the confirmed entry', async t => {
  const f = deleteFixture(t);
  assert.deepEqual(await f.rec.deletes.start(f.id, true), { ok: true, accepted: true });
  assert.deepEqual(f.indexState(), { name: false, path: false });
  assert.equal(fs.existsSync(f.dir), false);
  assert.equal(fs.existsSync(f.journal), false);
  assert.ok(f.logs.some(line => line.msg === 'call delete finished' && line.outcome === 'ok'));
});

test('Delete I/O: first metadata read busy on confirmation leaves a journal, visible failure or diagnostic', async t => {
  const f = deleteFixture(t);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const source = main.match(/^const DELETE_ENABLED = .*;$/m)[0] + '\n' + main.match(/^async function appAction\(msg\)\s*\{[^]*?^\}/m)[0];
  const dispatch = vm.runInNewContext(source + '\nappAction', { recorder: f.rec });
  const call = { id: f.id, title: f.title, state: 'ready' };
  let reply, request;
  const app = mountListApp({ deleteEnabled: true, calls: [call] }, async msg => {
    request = { ...msg };
    reply = await dispatch(msg);
    return reply;
  });
  f.rec.d.callsChanged = () => app.pushState({ calls: [{ ...call, deletion: f.rec.deletes.state(f.id) }] });
  await new Promise(resolve => setImmediate(resolve));
  await app.doc.querySelector('.row-more').click();
  await app.doc.querySelector('.row-menu .danger').click();
  const unlock = lockRead(t, f.info, { firstOnly: true });
  await app.doc.querySelector('.delete-call .danger').click();
  assert.equal(unlock(), 1);
  assert.deepEqual(request, { type: 'delete-call', id: f.id, confirmed: true });
  const notice = app.byId.get('notice');
  assert.equal(reply.ok, false);
  assert.equal(reply.accepted, false);
  assert.equal(notice.hidden, false);
  assert.equal(notice.textContent, 'That action couldn’t be completed. Please try again.');
  assert.deepEqual(f.logs, [
    { level: 'warn', msg: 'call delete step', attempt: 1, step: 'confirm', outcome: 'failed', error_class: 'busy' },
  ]);
  assert.equal(fs.existsSync(f.journal), false);
  await relaunchDelete(f);
  assert.deepEqual(f.indexState(), { name: true, path: true });
  assert.equal(fs.existsSync(f.info), true);
  assert.equal(f.rec.deletes.state(f.id), undefined);
});

async function relaunchDelete(f) {
  const { CallDeletes } = require('../lib/call-delete');
  f.rec.deletes.close();
  const deletes = f.rec.deletes = new CallDeletes(f.rec);
  deletes.resume();
  await Promise.all(deletes.checking.values());
  await Promise.all(deletes.running.values());
}

test('Delete I/O: a failed initial journal write cannot queue a retry', async t => {
  const f = deleteFixture(t);
  const store = require('../lib/delete-journal');
  const write = store.save;
  t.mock.method(store, 'save', (file, value) => {
    if (file === f.journal) throw Object.assign(new Error('file busy'), { code: 'EBUSY' });
    return write(file, value);
  });
  assert.deepEqual(await f.rec.deletes.start(f.id, true), { ok: false, accepted: false });
  assert.equal(f.rec.deletes.state(f.id), undefined);
  assert.equal(fs.existsSync(f.journal), false);
  store.save.mock.restore();
  f.rec.deletes.retry();
  assert.equal(f.rec.deletes.running.size, 0);
  await relaunchDelete(f);
  assert.equal(fs.existsSync(f.info), true);
});

test('Rejected Delete never resumes', async t => {
  for (const landed of [false, true]) {
    const f = deleteFixture(t);
    const rename = fs.renameSync, stat = fs.lstatSync;
    let verifying = false, faults = 0;
    const busy = () => { faults++; throw Object.assign(new Error(), { code: 'EBUSY' }); };
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === f.journal && !landed) busy();
      rename(from, to);
      if (to === f.journal && !faults) verifying = true;
    });
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (file === f.journal && verifying) { verifying = false; busy(); }
      return stat(file, ...args);
    });
    const result = await f.rec.deletes.start(f.id, true);
    fs.renameSync.mock.restore();
    fs.lstatSync.mock.restore();
    assert.equal(faults, 1);
    assert.equal(result.accepted, landed);
    await relaunchDelete(f);
    assert.equal(fs.existsSync(f.info), !landed);
    assert.deepEqual(f.indexState(), { name: !landed, path: !landed });
    assert.equal(fs.existsSync(f.journal), false);
  }
});

test('Busy tombstone stays retryable', async t => {
  const f = deleteFixture(t);
  crashDelete(f, 'local');
  const unlock = lockRead(t, f.frozen);
  const d = f.rec.deletes;
  d.resume();
  await until(() => d.delayed.has(f.journal));
  await until(() => d.probes.size === 0 && d.delayed.size === 0, 5000);
  assert.equal(d.pending.size, 0, 'no writer cancellation before identity verification');
  const rows = d.rows([]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, f.id);
  assert.equal(rows[0].deletion, 'local');
  assert.equal(UI.callMenuItems(rows[0], true).find(item => item.icon === 'trash').hint, 'Try again');
  const replacement = { id: f.id, title: 'New recording' };
  assert.deepEqual(d.rows([replacement]), [replacement]);
  assert.ok(fs.existsSync(f.journal) && fs.existsSync(f.frozen));
  assert.equal(f.logs.length, 1);
  unlock();
  assert.deepEqual(await d.start(f.id), { ok: true, accepted: true });
  assert.deepEqual(d.rows([]), []);
  assert.equal(fs.existsSync(f.journal), false);
});

test('Broken summary cannot strand cleanup', async t => {
  const f = deleteFixture(t);
  fs.writeFileSync(path.join(f.dir, 'summary.json'), '{"summary":');
  fs.writeFileSync(path.join(f.dir, 'transcript.md'), 'Local transcript');
  crashDelete(f, 'local');
  const unlock = lockRead(t, f.rec.paths.index);
  await relaunchDelete(f);
  assert.equal(f.rec.deletes.detail(f.id).transcript, 'Local transcript');
  unlock();
  assert.ok((await f.rec.deletes.start(f.id)).ok);
  assert.equal(fs.existsSync(f.journal), false);
  assert.equal(fs.existsSync(f.tomb), false);
});

test('Interrupted Windows ACL setup recovers', t => {
  const f = deleteFixture(t);
  const J = require('../lib/delete-journal');
  const acl = require('../lib/delete-acl');
  const dir = path.dirname(f.journal);
  const tmp = path.join(dir, '.delete-' + path.basename(f.journal, '.json') + '-' +
    require('node:crypto').randomUUID() + '-' + require('node:crypto').randomUUID() + '.tmp');
  const secured = new Set();
  let owned = true;
  t.mock.method(acl, 'enabled', () => true);
  t.mock.method(acl, 'run', (file, repair, data) => {
    assert.equal(data, undefined);
    if (secured.has(file)) return;
    if (!owned || !repair) throw new Error('Denied');
    assert.ok(file === dir ? !fs.readdirSync(file).length : fs.statSync(file).size === 0);
    secured.add(file);
  });
  // Simulate exits between mkdir/open and applying the DACL.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  J.sweep(f.journal);
  assert.ok(secured.has(dir));
  fs.writeFileSync(tmp, '', { mode: 0o600 });
  owned = false;
  assert.throws(() => J.sweep(f.journal));
  assert.ok(fs.existsSync(tmp));
  owned = true;
  fs.writeFileSync(tmp, 'unverified');
  assert.throws(() => J.sweep(f.journal));
  assert.equal(fs.readFileSync(tmp, 'utf8'), 'unverified');
  fs.truncateSync(tmp);
  J.sweep(f.journal);
  assert.ok(secured.has(tmp));
  assert.equal(fs.existsSync(tmp), false);
  assert.equal(fs.existsSync(f.info), true);
  assert.equal(fs.existsSync(f.journal), false);
});

test('Slow ACL probe stays bounded', async t => {
  const f = deleteFixture(t);
  crashDelete(f, 'removed');
  const d = f.rec.deletes;
  const acl = require('../lib/delete-acl');
  const child = require('node:child_process');
  if (!process.env.SystemRoot) {
    process.env.SystemRoot = f.rec.d.dataDir;
    t.after(() => { delete process.env.SystemRoot; });
  }
  t.mock.method(acl, 'enabled', () => true);
  const sync = t.mock.method(child, 'spawnSync', () => { throw new Error('Synchronous probe'); });
  const budgets = [];
  let killed = 0;
  t.mock.method(child, 'execFile', (_exe, _args, opts, callback) => {
    budgets.push(opts.timeout);
    // A sharing violation, then a hung helper, then one fresh background pass.
    if (budgets.length === 1) setTimeout(() => callback(Object.assign(new Error(), { code: 3 })), 50);
    if (budgets.length === 3) setImmediate(() => callback(null));
    return { kill() { killed++; } };
  });
  const start = performance.now();
  d.resume();
  assert.equal(budgets.length, 1);
  await until(() => d.delayed.has(f.journal), 1500);
  assert.ok(performance.now() - start < 1200);
  assert.equal(d.probes.size, 0);
  assert.equal(killed, 1);
  assert.equal(budgets.length, 2);
  assert.ok(budgets[0] <= 500 && budgets[1] < budgets[0] && budgets[1] > 0);
  assert.ok(fs.existsSync(f.journal + '.finish'));
  assert.deepEqual(f.logs, []);
  await until(() => !fs.existsSync(f.journal + '.finish'), 4000);
  assert.ok(performance.now() - start >= 2500);
  assert.equal(budgets.length, 3);
  assert.ok(budgets[2] > budgets[1] && budgets[2] <= 500);
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(d.delayed.size, 0);
});

test('Delete rejects special metadata before opening it', async t => {
  const f = deleteFixture(t);
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    const s = stat(file, ...args);
    if (file === f.info) s.isFile = () => false;
    return s;
  });
  const read = fs.readFileSync;
  let opened = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === f.info) { opened = true; throw new Error('Unexpected FIFO read'); }
    return read(file, ...args);
  });
  assert.deepEqual(await f.rec.deletes.start(f.id, true), { ok: false, accepted: false });
  assert.equal(opened, false);
  assert.ok(!fs.existsSync(f.journal));
});

test('Delete confirmation cannot follow a replacement capture', async t => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const source = main.match(/^const DELETE_ENABLED = .*;$/m)[0] + '\n' + main.match(/^async function appAction\(msg\)\s*\{[^]*?^\}/m)[0];
  for (const change of ['capture', 'directory', 'page', 'video', 'track', 'unchanged']) {
    const f = deleteFixture(t);
    const info = JSON.parse(fs.readFileSync(f.info));
    const events = [];
    Object.assign(f.rec, { t: {}, client: async () => ({ deleteAsset: async (_, asset) => events.push(asset) }) });
    Object.assign(f.rec.pages, { owner: () => 'owner', deletionTarget: (_dir, _id, value) => value.shared_page.id,
      removeBound: async page => events.push(page) });
    Object.assign(info, { media_owner: 'owner', shared_page: { id: 'page' },
      export: { status: 'ready', video_id: 'video', tracks: [{ asset_id: 'track' }] } });
    fs.writeFileSync(f.info, JSON.stringify(info));
    const dispatch = vm.runInNewContext(source + '\nappAction', { recorder: f.rec });
    const calls = await require('../lib/app-data').listCalls(f.rec.d.dataDir);
    let result;
    const app = mountListApp({ deleteEnabled: true, calls }, async msg => (result = await dispatch(msg)));
    await tick();
    await app.doc.querySelector('.row-more').click();
    await app.doc.querySelector('.row-menu .danger').click();
    if (change === 'directory') {
      fs.renameSync(f.dir, f.dir + '-original');
      fs.mkdirSync(f.dir);
    }
    if (change === 'capture') info.capture_session_id = 'replacement';
    if (change === 'page') info.shared_page.id = 'replacement';
    if (change === 'video') info.export.video_id = 'replacement';
    if (change === 'track') info.export.tracks[0].asset_id = 'replacement';
    if (change !== 'unchanged') fs.writeFileSync(f.info, JSON.stringify(info));
    await app.doc.querySelector('.delete-call .danger').click();
    assert.equal(result.accepted, change === 'unchanged', change);
    assert.equal(app.byId.get('notice').hidden, change === 'unchanged');
    assert.deepEqual(events, change === 'unchanged' ? ['page', 'video', 'track'] : []);
    assert.equal(fs.existsSync(f.info), change !== 'unchanged');
    assert.ok(!fs.existsSync(f.journal));
  }
});

test('Busy prepared source stays retryable after unlock', async t => {
  const f = deleteFixture(t);
  fs.writeFileSync(path.join(f.dir, 'summary.md'), 'Original notes');
  crashDelete(f, 'prepared');
  const unlock = lockRead(t, f.info);
  const d = f.rec.deletes;
  d.resume();
  await until(() => d.delayed.has(f.journal));
  await until(() => !d.probes.size && !d.delayed.size, 5000);
  unlock();
  const rows = d.rows(await require('../lib/app-data').listCalls(f.rec.d.dataDir));
  assert.equal(rows[0].deletion, 'page');
  assert.equal(UI.callMenuItems(rows[0], true).find(item => item.icon === 'trash').hint, 'Try again');
  assert.equal(d.detail(f.id).readOnly, true);
  assert.match(d.detail(f.id).summary, /Original notes/);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const source = main.match(/^const DELETE_ENABLED = .*;$/m)[0] + '\n' + main.match(/^async function appAction\(msg\)\s*\{[^]*?^\}/m)[0];
  const dispatch = vm.runInNewContext(source + '\nappAction', { recorder: f.rec });
  const stale = await dispatch({ type: 'delete-call', id: f.id, confirmed: false, deleteProof: 'stale' });
  assert.equal(stale.accepted, false);
  let result;
  const app = mountListApp({ deleteEnabled: true, calls: rows }, async msg => (result = await dispatch(msg)));
  await tick();
  await app.doc.querySelector('.row-more').click();
  await app.doc.querySelector('.row-menu .danger').click();
  assert.ok(result.ok);
  assert.ok(!fs.existsSync(f.dir) && !fs.existsSync(f.journal));
});

test('Cleanup conflict keeps the checkpoint readable without unlinking survivors', async t => {
  for (const fault of ['extra', 'busy']) {
    const f = deleteFixture(t);
    fs.writeFileSync(path.join(f.dir, 'summary.md'), 'Last notes');
    fs.writeFileSync(path.join(f.dir, 'transcript.md'), 'Last transcript');
    crashDelete(f, 'marked');
    const extra = path.join(f.tomb, 'personal.pdf');
    if (fault === 'extra') fs.writeFileSync(extra, 'keep');
    const unlock = fault === 'busy' && lockRead(t, f.frozen);
    const d = f.rec.deletes;
    d.resume();
    if (unlock) await until(() => d.delayed.has(f.journal));
    const row = d.rows([])[0];
    assert.equal(row?.deletion, 'local', fault);
    const view = d.detail(f.id);
    assert.equal(view.readOnly, true);
    assert.match(view.summary, /Last notes/);
    assert.equal(view.transcript, 'Last transcript');
    assert.ok(fs.existsSync(f.frozen) && fs.existsSync(f.journal));
    if (unlock) unlock();
    else {
      assert.equal((await d.start(f.id)).ok, false);
      assert.equal(fs.readFileSync(extra, 'utf8'), 'keep');
      assert.ok(fs.existsSync(f.frozen));
      fs.unlinkSync(extra);
    }
    assert.ok((await d.start(f.id)).ok);
    assert.ok(!fs.existsSync(f.tomb) && !fs.existsSync(f.journal));
  }
});

test('Delete I/O: a busy index cannot report success with the name or path still present', async t => {
  const f = deleteFixture(t);
  let checkpoint;
  const unlock = lockRead(t, f.rec.paths.index, {
    onBusy() { checkpoint = JSON.parse(fs.readFileSync(f.journal, 'utf8')).step; },
  });
  const result = await f.rec.deletes.start(f.id, true);
  unlock();
  assert.equal(checkpoint, 'local');
  assert.deepEqual(result, { ok: false, accepted: true });
  assert.deepEqual(f.indexState(), { name: true, path: true });
  assert.equal(fs.existsSync(f.frozen), true);
  assert.equal(JSON.parse(fs.readFileSync(f.journal, 'utf8')).step, 'local');
  assert.deepEqual(f.logs.at(-2), {
    level: 'warn', msg: 'call delete step', attempt: 1, step: 'local', outcome: 'failed', error_class: 'busy',
  });
  assert.equal(f.logs.at(-1).outcome, 'failed');

  f.logs.length = 0;
  await relaunchDelete(f);
  assert.deepEqual(f.indexState(), { name: false, path: false });
  assert.equal(fs.existsSync(f.dir), false);
  assert.equal(fs.existsSync(f.journal), false);
  assert.deepEqual(f.logs.map(line => line.step || line.msg), ['call delete resumed', 'local', 'call delete finished']);
  assert.equal(f.logs.at(-1).outcome, 'ok');
});

test('Delete I/O: a missing index does not block deletion or create an index', async t => {
  const f = deleteFixture(t);
  fs.unlinkSync(f.rec.paths.index);
  assert.equal((await f.rec.deletes.start(f.id, true)).ok, true);
  assert.equal(fs.existsSync(f.rec.paths.index), false);
  assert.equal(fs.existsSync(f.dir), false);
  assert.equal(fs.existsSync(f.journal), false);
});

// Simulate an actual process exit, not an exception that would run cleanup.
function crashDelete(f, boundary) {
  const child = require('node:child_process').spawnSync(process.execPath, ['--test-name-pattern=crash', '-'], {
    cwd: __dirname, encoding: 'utf8', timeout: 30000,
    input: `
      const fs = require('node:fs');
      const { CallDeletes } = require('../lib/call-delete');
      const rec = (${deleteRecorder})(${JSON.stringify(f.rec.d.dataDir)}, ${JSON.stringify(f.rec.paths)});
      const boundary = ${JSON.stringify(boundary)};
      const J = require('../lib/delete-journal');
      const save = J.save;
      const native = require('../lib/delete-move');
      const publish = native.exclusive;
      native.exclusive = (from, to, ...args) => {
        publish(from, to, ...args);
        if (boundary === 'installed' && to.endsWith('.callmd-deleting')) process.exit(73);
        if (boundary === 'finish' && to.endsWith('.finish')) process.exit(73);
        if (boundary === 'rollback' && to.endsWith('.rollback')) process.exit(73);
      };
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (boundary === 'stray' && to === ${JSON.stringify(f.journal)} && JSON.parse(fs.readFileSync(from)).display) process.exit(73);
        rename(from, to);
      };
      J.save = (...args) => {
        if (boundary === 'before-disposition' && args[2]?.phase === 'never-published') process.exit(73);
        save(...args);
        if (args[1].phase === boundary) process.exit(73);
      };
      const local = require('../lib/delete-local');
      const move = local.exclusiveMove;
      local.exclusiveMove = (...args) => {
        move(...args);
        if (boundary === 'isolated') process.exit(73);
      };
      const unlink = fs.unlinkSync;
      fs.unlinkSync = file => {
        if (boundary === 'marked' && file === ${JSON.stringify(f.frozen)}) process.exit(73);
        unlink(file);
        if (boundary === 'after-proof' && file.includes('.callmd-marker-')) process.exit(73);
        if (boundary === 'released' && file.endsWith('.callmd-deleting')) process.exit(73);
        if (boundary === 'unlinked' && file === ${JSON.stringify(f.frozen)}) process.exit(73);
      };
      const rmdir = fs.rmdirSync;
      fs.rmdirSync = dir => {
        rmdir(dir);
        if (boundary === 'removed' && dir === ${JSON.stringify(f.tomb)}) process.exit(73);
      };
      const deletes = new CallDeletes(rec);
      if (['before-disposition', 'never-published', 'after-proof', 'rollback'].includes(boundary)) deletes.resume();
      else deletes.start(${JSON.stringify(f.id)}, true);
    `,
  });
  assert.equal(child.status, 73, child.stderr);
  if (!['marked', 'unlinked', 'removed'].includes(boundary)) return;
  assert.equal(fs.existsSync(f.frozen), boundary === 'marked');
  assert.equal(fs.existsSync(f.tomb), boundary !== 'removed');
  if (boundary === 'unlinked') assert.deepEqual(fs.readdirSync(f.tomb), ['.callmd-deleting']);
  const saved = JSON.parse(fs.readFileSync(boundary === 'removed' ? f.journal + '.finish' : f.journal, 'utf8'));
  assert.equal(saved.step, 'local');
  assert.equal(saved.phase, 'cleanup');
  assert.deepEqual(f.indexState(), { name: false, path: false });
}

for (const [boundary, label] of [
  ['marked', 'after marking before metadata unlink'],
  ['unlinked', 'after metadata unlink before rmdir'],
  ['removed', 'after rmdir before journal unlink'],
]) {
  test('Delete I/O: restart completes the local checkpoint ' + label, async t => {
    const f = deleteFixture(t);
    crashDelete(f, boundary);
    if (boundary === 'unlinked') {
      assert.deepEqual(fs.readdirSync(f.tomb), ['.callmd-deleting']);
      assert.equal(JSON.parse(fs.readFileSync(f.journal)).phase, 'cleanup');
    }
    await relaunchDelete(f);
    assert.equal(fs.existsSync(f.tomb), false);
    assert.equal(fs.existsSync(f.journal), false);
    assert.equal(fs.existsSync(f.journal + '.finish'), false);
    assert.deepEqual(f.indexState(), { name: false, path: false });
    assert.deepEqual(f.logs, [
      { level: 'info', msg: 'call delete resumed', attempt: 1 },
      { level: 'info', msg: 'call delete step', attempt: 1, step: 'local', outcome: 'ok' },
      { level: 'info', msg: 'call delete finished', attempt: 1, outcome: 'ok' },
    ]);
  });
}

for (const change of ['new file', 'subfolder', 'changed metadata', 'replaced metadata', 'index link', 'copied metadata']) {
  test('Delete I/O: a marked deletion stops at ' + change, async t => {
    const f = deleteFixture(t);
    const index = fs.readFileSync(f.rec.paths.index, 'utf8');
    crashDelete(f, 'marked');
    const file = path.join(f.tomb, 'personal.pdf');
    if (change === 'new file') fs.writeFileSync(file, 'keep');
    if (change === 'subfolder') {
      fs.mkdirSync(file);
      fs.writeFileSync(path.join(file, 'notes'), 'keep');
    }
    if (change === 'changed metadata') {
      const info = JSON.parse(fs.readFileSync(f.frozen, 'utf8'));
      fs.writeFileSync(f.frozen, JSON.stringify({ ...info, title: 'Changed' }));
    }
    if (change === 'replaced metadata') {
      fs.renameSync(f.frozen, f.tomb + '-original');
      fs.copyFileSync(f.tomb + '-original', f.frozen);
    }
    if (change === 'index link') fs.writeFileSync(f.rec.paths.index, index);
    if (change === 'copied metadata') {
      fs.renameSync(f.tomb, f.tomb + '-original');
      fs.mkdirSync(f.tomb);
      fs.copyFileSync(path.join(f.tomb + '-original', 'info.json'), f.frozen);
    }
    const before = [f.frozen, f.journal, f.rec.paths.index].map(file => fs.readFileSync(file, 'utf8'));
    await relaunchDelete(f);
    assert.deepEqual([f.frozen, f.journal, f.rec.paths.index].map(file => fs.readFileSync(file, 'utf8')), before);
    if (change === 'new file') assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
    if (change === 'subfolder') assert.equal(fs.readFileSync(path.join(file, 'notes'), 'utf8'), 'keep');
    assert.equal(f.logs.at(-1).outcome, 'failed');
  });
}

test('Delete I/O: a partial inventory resumes only its surviving originals', async t => {
  const f = deleteFixture(t);
  for (const name of ['a', 'b']) fs.writeFileSync(path.join(f.dir, name), name);
  let removed = 0;
  const rm = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (file, options) => {
    if (path.dirname(file) === f.tomb && ++removed === 2) throw Object.assign(new Error(), { code: 'EBUSY' });
    rm(file, options);
  });
  assert.equal((await f.rec.deletes.start(f.id, true)).ok, false);
  fs.unlinkSync.mock.restore();
  assert.equal(fs.readdirSync(f.tomb).length, 3);
  await relaunchDelete(f);
  assert.equal(fs.existsSync(f.tomb), false);
  assert.deepEqual(f.indexState(), { name: false, path: false });
});

test('Delete I/O: finishing a deletion cannot clear a successor journal', async t => {
  const f = deleteFixture(t);
  const rmdir = fs.rmdirSync;
  const successor = 'another-generation';
  t.mock.method(fs, 'rmdirSync', dir => {
    rmdir(dir);
    if (dir === f.tomb) {
      const entry = JSON.parse(fs.readFileSync(f.journal + '.finish', 'utf8'));
      fs.writeFileSync(f.journal, JSON.stringify({ ...entry, generation: successor }));
    }
  });
  assert.equal((await f.rec.deletes.start(f.id, true)).ok, false);
  fs.rmdirSync.mock.restore();
  assert.equal(JSON.parse(fs.readFileSync(f.journal, 'utf8')).generation, successor);
});

for (const boundary of ['marked', 'removed']) {
  test('Delete I/O: persistent busy journal parks after one delayed probe at ' + boundary, async t => {
    const f = deleteFixture(t);
    crashDelete(f, boundary);
    const d = f.rec.deletes;
    t.after(() => d.close());
    const reads = [];
    const target = boundary === 'removed' ? f.journal + '.finish' : f.journal;
    const unlock = lockRead(t, target, { onBusy: () => reads.push(performance.now()) });
    const begin = performance.now();
    d.resume();
    d.resume([f.id]); // overlapping orphan and ordinary probes
    assert.equal(reads.length, 1);
    await until(() => d.delayed.size === 1);
    assert.equal(d.probes.size, 0);
    assert.ok(performance.now() - begin < 1500);
    const first = reads.length;
    await until(() => f.logs.length, 5000);
    assert.ok(reads[first] - begin >= 2500);
    assert.equal(d.delayed.size, 0);
    assert.equal(d.probes.size, 0);
    assert.deepEqual(f.logs, [
      { level: 'warn', msg: 'call delete step', attempt: 1, step: 'resume', outcome: 'failed', error_class: 'busy' },
    ]);
    const total = reads.length;
    await tick(100);
    assert.equal(unlock(), total);
    assert.equal(fs.existsSync(target), true);
    d.retry();
    await Promise.all(d.running.values());
    assert.equal(fs.existsSync(target), false);
  });
}

test('Delete I/O: the one delayed probe recovers a lock lasting 1884 ms', async t => {
  const f = deleteFixture(t);
  crashDelete(f, 'marked');
  const d = f.rec.deletes;
  t.after(() => d.close());
  const unlock = lockRead(t, f.frozen);
  d.resume([f.id]);
  await tick(1884);
  assert.equal(d.delayed.size, 1);
  assert.equal(d.checking.size, 0);
  unlock();
  await until(() => !fs.existsSync(f.journal), 3500);
  assert.equal(d.delayed.size, 0);
  assert.equal(f.logs.at(-1).outcome, 'ok');
});

test('Delete disables Rename and dismisses an existing title draft through failure', async () => {
  const call = { id: 'p', state: 'ready', title: 'Sync' };
  const app = mountListApp({ calls: [call] });
  await new Promise(resolve => setImmediate(resolve));
  await app.doc.querySelector('.row-more').click();
  await app.doc.querySelector('.row-menu button').click();
  assert.ok(app.doc.querySelector('.rename-call'));
  for (const deletion of ['deleting', 'page', 'media', 'local']) {
    app.pushState({ calls: [{ ...call, deletion }] });
    assert.equal(app.doc.querySelector('.rename-call'), null);
    await app.doc.querySelector('.row-more').click();
    assert.equal(app.doc.querySelector('.row-menu button').disabled, true);
  }
});

test('Delete I/O: a rowless orphan retries a busy second journal read within the probe budget', async t => {
  const f = deleteFixture(t);
  crashDelete(f, 'removed');
  const d = f.rec.deletes;
  t.after(() => d.close());
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === f.journal + '.finish' && ++reads >= 2) throw Object.assign(new Error(), { code: 'EBUSY' });
    return read(file, ...args);
  });
  const start = performance.now();
  d.resume();
  assert.equal(reads, 2);
  assert.equal(d.pending.size, 0);
  assert.deepEqual(f.logs, []);
  await until(() => d.delayed.has(f.journal));
  assert.ok(performance.now() - start < 1500);
  assert.equal(d.probes.size, 0);
  assert.equal(d.running.size, 0);
  assert.ok(fs.existsSync(f.journal + '.finish'));
  fs.readFileSync.mock.restore();
  await until(() => !fs.existsSync(f.journal + '.finish'), 4000);
  assert.ok(performance.now() - start >= 2500);
  assert.equal(d.delayed.size, 0);
  assert.deepEqual(f.logs.filter(line => line.step).map(line => [line.step, line.outcome]), [['local', 'ok']]);
});

test('Delete resumes after a crash with a stray generation temp before rename', async t => {
  const f = deleteFixture(t);
  const note = 'Private transcript fixture';
  fs.writeFileSync(path.join(f.dir, 'transcript.md'), note);
  fs.writeFileSync(path.join(f.dir, 'info.json.abandoned.tmp'), note);
  crashDelete(f, 'stray');
  const entry = JSON.parse(fs.readFileSync(f.journal));
  const folder = path.dirname(f.journal);
  const stage = fs.readdirSync(folder).find(name => name.includes(entry.generation));
  const stray = path.join(folder, stage);
  assert.ok(fs.readFileSync(stray, 'utf8').includes(note));
  const unrelated = path.join(folder, 'keep.tmp');
  fs.writeFileSync(unrelated, 'keep');
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === stray) throw Object.assign(new Error(), { code: 'EBUSY' });
    return unlink(file);
  });
  await relaunchDelete(f);
  assert.ok(fs.existsSync(f.journal) && fs.existsSync(stray));
  assert.equal(f.logs.some(l => l.msg === 'call delete finished' && l.outcome === 'ok'), false);
  fs.unlinkSync.mock.restore();
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === f.journal + '.finish') {
      assert.deepEqual(fs.readdirSync(folder).sort(), [path.basename(file), 'keep.tmp'].sort());
      assert.equal(fs.existsSync(f.tomb), false);
    }
    return unlink(file);
  });
  await relaunchDelete(f);
  assert.deepEqual(fs.readdirSync(folder), ['keep.tmp']);
  assert.equal(f.logs.at(-1).outcome, 'ok');
  assert.ok(!JSON.stringify(f.logs).includes(note));
});

test('Delete refuses checkpoint writes when permission verification fails', async t => {
  const J = require('../lib/delete-journal');
  const write = J.writeStage;
  for (const platform of ['posix', 'win32']) for (const display of [false, true]) {
    await t.test(platform + (display ? ' display' : ' initial'), async t => {
      const f = deleteFixture(t);
      const text = 'Private transcript fixture';
      fs.writeFileSync(path.join(f.dir, 'transcript.md'), text);
      let stage;
      const stat = fs.fstatSync;
      t.mock.method(J, 'writeStage', (file, data) => {
        if (!!JSON.parse(data).display !== display) return write(file, data);
        stage = file;
        if (platform === 'posix') {
          t.mock.method(fs, 'fstatSync', (...args) => {
            const s = stat(...args);
            if (process.platform === 'win32') s.nlink = 2n;
            else s.mode |= 0o044n;
            return s;
          });
        }
        return write(file, data, platform, () => { throw new Error('Unverified ACL'); });
      });
      const result = await f.rec.deletes.start(f.id, true);
      assert.deepEqual(result, { ok: false, accepted: display });
      assert.equal(fs.statSync(stage).size, 0);
      assert.equal(fs.existsSync(f.journal), display);
      assert.equal(fs.readFileSync(path.join(display ? f.tomb : f.dir, 'transcript.md'), 'utf8'), text);
      assert.ok(!JSON.stringify(f.logs).includes(text));
      if (!display) assert.deepEqual(f.indexState(), { name: true, path: true });
    });
  }
});

for (const boundary of ['prepared', 'isolated', 'page', 'media', 'local', 'cleanup']) {
  test('Delete recovers process exit at ' + boundary, async t => {
    const f = deleteFixture(t);
    crashDelete(f, boundary);
    const restore = boundary === 'isolated';
    assert.equal(fs.existsSync(f.dir), boundary === 'prepared');
    await relaunchDelete(f);
    assert.equal(fs.existsSync(f.info), restore);
    assert.equal(fs.existsSync(f.tomb), false);
    assert.equal(fs.existsSync(f.journal), false);
    assert.deepEqual(f.indexState(), { name: restore, path: restore });
  });
}

for (const restore of [false, true]) {
  test('Delete bounds blocked ' + (restore ? 'rollback' : 'isolation') + ' and leaves a visible retry', async t => {
    const f = deleteFixture(t);
    const local = require('../lib/delete-local');
    if (restore) crashDelete(f, 'isolated');
    let moves = 0;
    t.mock.method(local, 'exclusiveMove', () => {
      const code = ['EBUSY', 'EACCES', 'EPERM'][moves++ % 3];
      throw Object.assign(new Error(), { code });
    });
    const begin = performance.now();
    if (restore) await relaunchDelete(f);
    else assert.deepEqual(await f.rec.deletes.start(f.id, true), { ok: false, accepted: true });
    const d = f.rec.deletes;
    assert.ok(performance.now() - begin < 1500 && moves >= 3);
    assert.equal(d.delayed.size, 1);
    assert.equal(d.rows([])[0].deletion, 'page');
    assert.ok(d.detail(f.id).readOnly);
    assert.ok(fs.existsSync(restore ? f.frozen : f.info));
    assert.deepEqual(f.indexState(), { name: true, path: true });
    local.exclusiveMove.mock.restore();
    await d.start(f.id);
    assert.equal(fs.existsSync(f.journal), false);
    assert.equal(fs.existsSync(f.info), restore);
    assert.equal(d.delayed.size, 0);
  });
}

test('Delete shows verified notes after the last local unlink until journal clearance', async t => {
  const f = deleteFixture(t);
  fs.writeFileSync(path.join(f.dir, 'summary.md'), 'Project decisions');
  fs.writeFileSync(path.join(f.dir, 'transcript.md'), 'Discussion');
  crashDelete(f, 'removed');
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === f.journal + '.finish') throw Object.assign(new Error(), { code: 'EBUSY' });
    return unlink(file);
  });
  await relaunchDelete(f);
  const d = f.rec.deletes;
  const notes = d.detail(f.id);
  assert.equal(d.rows([])[0].deletion, 'local');
  assert.equal(notes.readOnly, true);
  assert.match(notes.summary, /Project decisions/);
  assert.equal(notes.transcript, 'Discussion');
  assert.equal(notes.dir, undefined);
  assert.equal(fs.existsSync(f.dir), false);
  assert.equal(fs.existsSync(f.tomb), false);
});

test('Delete resumes a landed rollback without dispatching or deleting the restored call', async t => {
  const f = deleteFixture(t);
  crashDelete(f, 'isolated');
  const local = require('../lib/delete-local');
  const move = local.exclusiveMove;
  t.mock.method(local, 'exclusiveMove', (...args) => {
    move(...args);
    throw Object.assign(new Error(), { code: 'EBUSY' });
  });
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === f.journal + '.rollback') throw new Error('Interrupted after restore');
    unlink(file);
  });
  await relaunchDelete(f);
  assert.equal(JSON.parse(fs.readFileSync(f.journal + '.rollback')).phase, 'restoring');
  assert.ok(fs.existsSync(f.info));
  fs.unlinkSync.mock.restore();
  local.exclusiveMove.mock.restore();
  await relaunchDelete(f);
  assert.ok(fs.existsSync(f.info));
  assert.equal(fs.existsSync(f.journal + '.rollback'), false);
  assert.deepEqual(f.indexState(), { name: true, path: true });
});

test('Delete never overwrites an unrelated empty destination in either direction', async t => {
  const f = deleteFixture(t);
  const local = require('../lib/delete-local');
  fs.mkdirSync(f.tomb);
  assert.throws(() => local.exclusiveMove(f.dir, f.tomb));
  assert.equal(fs.existsSync(f.info), true);
  fs.rmdirSync(f.tomb);
  crashDelete(f, 'isolated');
  fs.mkdirSync(f.dir);
  assert.throws(() => local.exclusiveMove(f.tomb, f.dir));
  await relaunchDelete(f);
  assert.deepEqual(fs.readdirSync(f.dir), []);
  assert.ok(fs.existsSync(f.frozen) && fs.existsSync(f.journal));
});

test('a held deletion row shows Deleting without actions while other rows remain usable', async () => {
  const held = { id: 'held', startedAt: 2000, state: 'ready', deletion: 'deleting', deletionHeld: true, hasPage: true };
  const other = { id: 'other', startedAt: 1000, state: 'ready' };
  const app = mountListApp({ calls: [held, other] });
  await new Promise(resolve => setImmediate(resolve));
  const [first, second] = app.doc.querySelectorAll('.call-row');
  assert.equal(first.querySelector('.status-slot').textContent, 'Deleting');
  assert.equal(first.getAttribute('aria-disabled'), 'true');
  assert.equal(first.querySelector('.row-more').disabled, true);
  assert.deepEqual(UI.callMenuItems(held, true), []);
  assert.equal(second.querySelector('.row-more').disabled, false);
  await second.querySelector('.row-more').click();
  assert.ok(app.doc.querySelector('.row-menu'));
});

test('Connect keeps Turn off reachable for a disconnected owner before refresh', async () => {
  const app = mountListApp({ calls: [], localMcp: { chatgpt: { shown: true, added: false, canTurnOff: true } } });
  await new Promise(resolve => setImmediate(resolve));
  await app.byId.get('nav-connect').click();
  const row = app.doc.querySelector('.local-row');
  assert.deepEqual(row.querySelectorAll('.connect-actions button').map(b => b.textContent), ['Add', '⋯']);
  await row.querySelector('.more').click();
  assert.equal(app.doc.querySelector('.row-menu button').textContent, 'Turn off');
});

test('Connect explains ownership and manual recovery without offering a takeover', async () => {
  for (const [owner, label] of [['standalone', 'the standalone Call.md app'], ['plugin', 'Call.md for Claude Code'], ['other', 'another copy of Call.md']]) {
    const app = mountListApp({ calls: [], localMcp: { chatgpt: { shown: true, added: false, owner } } });
    await new Promise(resolve => setImmediate(resolve));
    await app.byId.get('nav-connect').click();
    const row = app.doc.querySelector('.local-row');
    assert.equal(row.querySelector('small').textContent, 'Connected to ' + label);
    assert.equal(row.querySelector('.connect-actions button'), null);
    const hint = row.querySelector('.info').getAttribute('aria-label');
    assert.ok(hint.startsWith(owner === 'other' ? 'Open the copy of Call.md' : 'Turn off the connection there first.'));
    assert.ok(hint.endsWith("remove only the call‑md server from Codex's MCP settings, then choose Add here."));
  }
});

test('Connect offers only Turn off after partial removal', async () => {
  const app = mountListApp({ calls: [], localMcp: { chatgpt: { shown: true, cleanup: true, canTurnOff: true } } });
  await new Promise(resolve => setImmediate(resolve));
  await app.byId.get('nav-connect').click();
  const row = app.doc.querySelector('.local-row');
  assert.equal(row.querySelector('small').textContent, 'Access is off. The entry is still in Codex');
  assert.ok(row.querySelector('.info').dataset.tip.endsWith('Try Turn off again, or remove call‑md there.'));
  assert.equal(row.querySelector('.button'), null);
  await row.querySelector('.more').click();
  assert.equal(app.doc.querySelector('.row-menu').textContent, 'Turn off');
});

test('Connect offers a single explicit restart with a quiet Later icon and no setup menu', async () => {
  const sent = [];
  const app = mountListApp({ calls: [], localMcp: { chatgpt: { shown: true, added: true, restart: { state: 'running', id: 14 } } } }, msg => sent.push({ ...msg }));
  await new Promise(resolve => setImmediate(resolve));
  await app.byId.get('nav-connect').click();
  const row = app.doc.querySelector('.local-row');
  assert.equal(row.querySelector('small').textContent, 'ChatGPT needs a restart to use Call.md');
  assert.equal(row.querySelector('.more'), null);
  const later = row.querySelector('.icon-button');
  assert.equal(later.getAttribute('aria-label'), 'Later');
  assert.equal(later.dataset.tip, 'Later');
  assert.ok(later.querySelector('svg'));
  assert.equal(later.textContent, '');
  assert.deepEqual(sent, []);
  await later.click();
  assert.deepEqual(sent, [{ type: 'chatgpt-later', offer: 14 }]);
  assert.equal(row.querySelector('.tonal').textContent, 'Restart ChatGPT');
  await row.querySelector('.tonal').click();
  assert.deepEqual(sent.at(-1), { type: 'chatgpt-restart', offer: 14 });
});

test('Connect keeps the menu for every passive restart line and hides it while restarting', async () => {
  for (const [state, line] of Object.entries({
    restarting: 'Restarting ChatGPT…', manual: 'Quit ChatGPT yourself, then reopen it', done: 'ChatGPT is ready',
    ready: 'Ready. Open ChatGPT to use Call.md', hint: 'Restart ChatGPT or Codex to use Call.md', codex: 'Start a new Codex session',
  })) {
    const app = mountListApp({ calls: [], localMcp: { chatgpt: { shown: true, added: true, restart: { state, id: 1 } } } });
    await new Promise(resolve => setImmediate(resolve));
    await app.byId.get('nav-connect').click();
    const row = app.doc.querySelector('.local-row');
    assert.equal(row.querySelector('small').textContent, line);
    const actions = row.querySelectorAll('.connect-actions button');
    assert.deepEqual(actions.map(b => b.textContent), state === 'restarting' ? [] : ['⋯']);
    assert.equal(Boolean(row.querySelector('.restart-arc')), state === 'restarting');
    assert.equal(Boolean(row.querySelector('.assistant-mark.off')), state !== 'done');
    if (state === 'manual') assert.equal(row.querySelector('small .info').dataset.tip, 'Clears once ChatGPT restarts');
  }
});

test('Connect can turn off a newly added connection before its first use', async () => {
  const sent = [];
  const chatgpt = { shown: true, added: true, reached: false, restart: { state: 'ready', id: 1 } };
  const app = mountListApp({ calls: [], localMcp: { chatgpt } }, msg => {
    sent.push({ ...msg });
    app.pushState({ calls: [], localMcp: { chatgpt: { shown: true, added: false } } });
    return { ok: true };
  });
  await new Promise(resolve => setImmediate(resolve));
  await app.byId.get('nav-connect').click();
  await app.doc.querySelector('.local-row .more').click();
  const items = app.doc.querySelectorAll('.row-menu button');
  assert.deepEqual(items.map(item => item.textContent), ['Add again', 'Turn off']);
  await items[1].click();
  assert.deepEqual(sent, [{ type: 'local-mcp-off', app: 'chatgpt' }]);
  assert.equal(app.doc.querySelector('.local-row .button').textContent, 'Add');
  assert.equal(app.doc.querySelector('.restart-line'), null);
});

test('Connect explains a rejected reopen and keeps only the menu until a verified launch', async () => {
  const { createRestart } = require('../lib/chatgpt-restart');
  const target = { product: 'ChatGPT', file: '/fixture/ChatGPT.app', pid: 37, started: 10 };
  const control = { inspect: async () => target, closeAndWait: async () => true, canReopen: async () => true };
  const state = () => ({ calls: [], localMcp: { chatgpt: { shown: true, added: true, restart: manager.state() } } });
  const manager = createRestart({
    platform: 'darwin', connected: () => true, installed: () => true, control, lock: () => () => {},
    reopen: async () => { throw new Error('launch rejected'); },
    changed: () => app.pushState(state()),
  });
  const app = mountListApp(state(), msg => manager.restart(msg.offer));
  await new Promise(resolve => setImmediate(resolve));
  await app.byId.get('nav-connect').click();
  await manager.afterAdd();
  await app.doc.querySelector('.local-row .tonal').click();
  const row = app.doc.querySelector('.local-row');
  assert.equal(row.querySelector('.restart-line.failed').textContent, 'ChatGPT closed. Open it to use Call.md');
  assert.equal(row.querySelector('small .info').dataset.tip, "Call.md couldn't reopen ChatGPT.");
  assert.deepEqual(row.querySelectorAll('.connect-actions button').map(b => b.textContent), ['⋯']);
  control.inspect = async () => ({ ...target, started: 11 });
  await manager.recheck();
  assert.equal(app.doc.querySelector('.restart-line'), null);
  assert.ok(app.doc.querySelector('.local-row .more'));
});
function otherProfile(t, f) {
  const { CallDeletes } = require('../lib/call-delete');
  const data = path.join(path.dirname(f.rec.d.dataDir), 'other-home');
  const other = new CallDeletes(deleteRecorder(data, require('../lib/paths').layout(data)));
  t.after(() => other.close());
  return other;
}

function gateChild(f, code, status) {
  const child = require('node:child_process').spawnSync(process.execPath, ['-'], {
    cwd: __dirname, encoding: 'utf8', timeout: 15000,
    input: `
      const fs = require('node:fs'), path = require('node:path');
      const G = require('../lib/meeting-guard');
      const id = ${JSON.stringify(f.id)};
      ${code}
    `,
  });
  assert.equal(child.status, status, child.stderr);
}

test('Unpublished pre-intent retires after another profile deletes and reuses the id', async t => {
  const G = require('../lib/meeting-guard');
  for (const reuse of [false, true]) for (const boundary of ['before-disposition', 'never-published', 'after-proof']) {
    await t.test(boundary + (reuse ? ' with successor' : ' without successor'), async t => {
      const f = deleteFixture(t);
      const successor = { ...JSON.parse(fs.readFileSync(f.info)), capture_session_id: 'other', title: 'RC 2.2.1 test successor' };
      crashDelete(f, 'pre-intent');
      const intent = JSON.parse(fs.readFileSync(f.journal));
      const tmp = path.join(f.rec.paths.meetings, '.callmd-marker-' + intent.generation + '.tmp');
      assert.equal(intent.phase, 'pre-intent');
      assert.ok(fs.existsSync(tmp));
      const other = otherProfile(t, f);
      assert.deepEqual(await other.start(f.id, true), { ok: true, accepted: true });
      if (reuse) {
        G.claimNew(f.id, c => fs.writeFileSync(path.join(c.dir, 'info.json'), JSON.stringify(successor)));
        G.withIndex(f.id, c => G.updateIndexLocked(c, text => text + 'Successor ' + f.id + '\n'));
      }
      const index = fs.readFileSync(f.rec.paths.index, 'utf8');
      crashDelete(f, boundary);
      assert.equal(JSON.parse(fs.readFileSync(f.journal)).phase, boundary === 'before-disposition' ? 'pre-intent' : 'never-published');
      assert.equal(fs.existsSync(tmp), boundary !== 'after-proof');
      await relaunchDelete(f);
      assert.ok(!fs.existsSync(f.journal) && !fs.existsSync(tmp));
      assert.equal(fs.readFileSync(f.rec.paths.index, 'utf8'), index);
      assert.equal(f.rec.deletes.state(f.id), undefined);
      assert.equal(f.logs.length, 0);
      assert.equal(fs.existsSync(f.dir), reuse);
      if (!reuse) return;
      assert.deepEqual(JSON.parse(fs.readFileSync(f.info)), successor);
      assert.equal(f.rec.deletes.rows([{ id: f.id, ...successor }])[0].title, successor.title);
      G.withMutation(f.id, () => fs.writeFileSync(path.join(f.dir, 'summary.md'), 'New notes'));
      assert.equal((await f.rec.deletes.start(f.id, true)).ok, true);
    });
  }
});

test('Pre-intent retirement requires intact private proof and no competing authority', async t => {
  for (const fault of ['missing', 'copied', 'matching marker', 'receipt', 'busy']) {
    const f = deleteFixture(t);
    crashDelete(f, 'pre-intent');
    const entry = JSON.parse(fs.readFileSync(f.journal));
    const tmp = path.join(f.rec.paths.meetings, '.callmd-marker-' + entry.generation + '.tmp');
    if (fault === 'missing') fs.unlinkSync(tmp);
    if (fault === 'copied') {
      fs.renameSync(tmp, tmp + '.old');
      fs.copyFileSync(tmp + '.old', tmp);
    }
    if (fault === 'matching marker') fs.copyFileSync(tmp, path.join(f.dir, '.callmd-deleting'));
    if (fault === 'receipt') fs.copyFileSync(f.journal, f.journal + '.rollback');
    const release = fault === 'busy' && lockRead(t, tmp);
    await relaunchDelete(f);
    if (release) release();
    assert.deepEqual(JSON.parse(fs.readFileSync(f.journal)), entry);
    assert.ok(fs.existsSync(f.info));
    assert.equal(fs.existsSync(tmp), fault !== 'missing');
    assert.equal(f.rec.deletes.pending.size, 0);
    f.rec.deletes.close();
  }
});

test('Crash after prepared publication cannot run pre-intent rollback', async t => {
  const f = deleteFixture(t);
  crashDelete(f, 'prepared');
  const marker = path.join(f.dir, '.callmd-deleting');
  const entry = JSON.parse(fs.readFileSync(f.journal));
  assert.deepEqual(JSON.parse(fs.readFileSync(marker)), { version: 1, generation: entry.generation });
  await relaunchDelete(f);
  assert.ok(!fs.existsSync(f.dir) && !fs.existsSync(f.tomb) && !fs.existsSync(f.journal));
  for (const landed of [false, true]) {
    const f = deleteFixture(t);
    const rename = fs.renameSync, read = fs.readFileSync;
    let uncertain = false;
    const denied = () => { throw Object.assign(new Error(), { code: 'EPERM' }); };
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to !== f.journal) return rename(from, to);
      if (landed) rename(from, to);
      uncertain = true;
      denied();
    });
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (uncertain && file === f.journal) denied();
      return read(file, ...args);
    });
    assert.deepEqual(await f.rec.deletes.start(f.id, true), { ok: false, pending: true });
    fs.renameSync.mock.restore();
    fs.readFileSync.mock.restore();
    assert.equal(JSON.parse(read(f.journal)).phase, landed ? 'prepared' : 'pre-intent');
    assert.ok(fs.existsSync(path.join(f.dir, '.callmd-deleting')));
    await relaunchDelete(f);
    assert.equal(fs.existsSync(f.info), !landed);
    assert.ok(!fs.existsSync(f.journal) && !fs.existsSync(path.join(f.dir, '.callmd-deleting')));
  }
});

test('Failed marker rollback remains recoverable without an accepted row', async t => {
  const f = deleteFixture(t);
  const G = require('../lib/meeting-guard');
  const marker = path.join(f.dir, G.MARKER);
  const unlink = fs.unlinkSync;
  const deny = () => { throw Object.assign(new Error(), { code: 'EACCES' }); };
  t.mock.method(G, 'sweepStages', deny);
  t.mock.method(fs, 'unlinkSync', file => file === marker ? deny() : unlink(file));
  const d = f.rec.deletes;
  assert.deepEqual(await d.start(f.id, true), { ok: false, pending: true });
  G.sweepStages.mock.restore();
  assert.ok(fs.existsSync(f.journal + '.rollback') && fs.existsSync(marker));
  assert.equal(d.rows([]).length, 0);
  await until(() => !d.delayed.size && !d.probes.size, 5000);
  assert.equal(d.pending.size, 0);
  fs.unlinkSync.mock.restore();
  const other = otherProfile(t, f);
  other.resume();
  assert.equal((await other.start(f.id, true)).accepted, false);
  assert.throws(() => G.withMutation(f.id, assert.fail), { code: 'EBUSY' });
  assert.ok(fs.existsSync(marker));
  assert.equal((await d.start(f.id, true)).ok, false);
  assert.ok(fs.existsSync(f.info) && !fs.existsSync(marker) && !fs.existsSync(f.journal + '.rollback'));
  assert.equal((await d.start(f.id, true)).ok, true);
  for (const boundary of ['installed', 'rollback']) {
    const f = deleteFixture(t);
    crashDelete(f, 'installed');
    if (boundary === 'rollback') crashDelete(f, 'rollback');
    await relaunchDelete(f);
    assert.ok(fs.existsSync(f.info) && !fs.existsSync(path.join(f.dir, G.MARKER)));
    assert.ok(!fs.existsSync(f.journal) && !fs.existsSync(f.journal + '.rollback'));
  }
});

test('Late page reservation cannot change prepared S even on crash', async t => {
  const f = deleteFixture(t);
  const G = require('../lib/meeting-guard');
  const local = require('../lib/delete-local');
  const original = G.fingerprint(f.dir);
  const info = JSON.parse(fs.readFileSync(f.info));
  fs.writeFileSync(f.info, JSON.stringify({ ...info, export: { status: 'ready' }, media_owner: 'owner',
    page_owner: 'owner', shared_page: { id: 'original' } }));
  f.rec.t = {};  f.rec.pages.owner = () => 'owner';
  f.rec.pages.deletionTarget = () => 'original';
  let removed = 0;
  f.rec.pages.removeBound = async () => { removed++; };
  t.mock.method(local, 'exclusiveMove', () => { throw Object.assign(new Error(), { code: 'EPERM' }); });
  assert.deepEqual(await f.rec.deletes.start(f.id, true), { ok: false, accepted: true });
  local.exclusiveMove.mock.restore();
  assert.equal(removed, 0);
  const before = fs.readFileSync(f.info);
  gateChild(f, `
    try { G.withMutation(id, c => fs.mkdirSync(path.join(c.dir, '.page-post.lock')), ${JSON.stringify(original)}); }
    catch (e) { if (e.code === 'EBUSY') process.exit(73); throw e; }
  `, 73);
  const other = otherProfile(t, f);
  assert.equal((await other.start(f.id, true)).accepted, false);
  const cli = require('node:child_process').spawnSync(process.execPath, [
    path.resolve(__dirname, '../../scripts/callmd.mjs'), 'review', '--refresh', '--json', '--data', other.rec.d.dataDir,
  ], { encoding: 'utf8', timeout: 15000 });
  assert.equal(JSON.parse(cli.stdout).ok, false);
  assert.equal(JSON.parse(cli.stdout).meeting_id, f.id);
  assert.deepEqual(fs.readFileSync(f.info), before);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), [G.MARKER, 'info.json']);
  assert.equal((await f.rec.deletes.start(f.id)).ok, true);
  assert.equal(removed, 1);
});

test('Delete A and Stop B preserve B and never resurrect A', async t => {
  const G = require('../lib/meeting-guard');
  for (const first of ['stop', 'delete']) {
    const f = deleteFixture(t);
    const b = '2026-01-12-1430-second';
    G.claimNew(b, () => {});
    const row = '| 2026-01-12 | [RC 2.2.1 test B](' + b + ') | 5:00 | B |\n';
    const note = 'Keep hand-edited link [' + f.id + '](' + f.id + ')\r\n';
    fs.appendFileSync(f.rec.paths.index, note);
    const compete = id => gateChild(f, `
      try { G.withIndex(${JSON.stringify(id)}, c => G.updateIndexLocked(c, () => 'stale')); }
      catch (e) { if (e.code === 'EBUSY') process.exit(73); throw e; }
    `, 73);
    const stop = () => G.withIndex(b, c => G.updateIndexLocked(c, text => {
      if (first === 'stop') compete(f.id);
      return text + row;
    }));
    let paused = false;
    const update = G.updateIndexLocked;
    if (first === 'stop') stop();
    else t.mock.method(G, 'updateIndexLocked', (c, transform) => update(c, text => {
      if (!paused) { paused = true; compete(b); }
      return transform(text);
    }));
    assert.equal((await f.rec.deletes.start(f.id, true)).ok, true);
    if (first === 'delete') {
      assert.equal(paused, true);
      G.updateIndexLocked.mock.restore();
      stop();
    }
    const final = fs.readFileSync(f.rec.paths.index, 'utf8');
    assert.ok(final.includes(note) && final.includes(row) && final.includes('1200-keep'));
    assert.equal(final.includes(f.title), false);
  }
});

test('Other profile refuses Delete through direct clip and label dispatch, reply and crash', async t => {
  const G = require('../lib/meeting-guard');
  const f = deleteFixture(t);
  const other = otherProfile(t, f);
  const capture = G.fingerprint(f.dir);
  const original = JSON.parse(fs.readFileSync(f.info));
  const commit = info => G.withMutation(f.id, c => G.replace(c, f.info, JSON.stringify(info), () => G.check(c)), capture);
  for (const [key, operation] of [
    ['direct_clip_attempts', 'generateStream'], ['label_attempts', 'update'], ['label_attempts', 'indexSpokenWords'],
  ]) {
    const attempt = require('node:crypto').randomUUID();
    const record = { operation, capture, video: 'original', owner: 'account' };
    const pending = { ...original, [key]: { [attempt]: record } };
    commit(pending);
    const log = path.join(f.rec.paths.meetings, operation + '.requests');
    for (const phase of ['dispatch', 'reply', 'lost reply']) {
      if (phase === 'reply') {
        // Simulate a provider accepting the call, followed by a process
        // exit before the reply can be committed to the shared metadata.
        gateChild(f, `
          const info = G.withMutation(id, c => JSON.parse(fs.readFileSync(path.join(c.dir, 'info.json'))));
          const attempt = ${JSON.stringify(attempt)};
          if (!info[${JSON.stringify(key)}][attempt]) process.exit(2);
          fs.appendFileSync(${JSON.stringify(log)}, attempt);
          process.exit(73);
        `, 73);
      }
      if (phase === 'lost reply') await relaunchDelete(f);
      const deletes = phase === 'lost reply' ? f.rec.deletes : other;
      assert.equal((await deletes.start(f.id, true)).accepted, false);
      assert.equal(fs.existsSync(deletes.file(f.id)), false);
      assert.deepEqual(JSON.parse(fs.readFileSync(f.info)), pending);
      assert.ok(!fs.existsSync(path.join(f.dir, G.MARKER)));
    }
    assert.equal(fs.readFileSync(log, 'utf8'), attempt);
    // Only the writer's matching receipt can retire this operation.
    const saved = JSON.parse(fs.readFileSync(f.info));
    assert.deepEqual(saved[key][attempt], record);
    delete saved[key][attempt];
    commit(saved);
  }
  for (const reservation of ['.callmd-recording', '.page-post.lock', '.clip-render.lock']) {
    const token = path.join(f.dir, reservation);
    fs.mkdirSync(token);
    assert.equal((await other.start(f.id, true)).accepted, false);
    assert.ok(!fs.existsSync(other.file(f.id)));
    fs.rmdirSync(token);
  }
  assert.equal((await other.start(f.id, true)).ok, true);
});

test('Delete closes every file descriptor before moving a file or directory', async t => {
  const f = deleteFixture(t);
  const native = require('../lib/delete-move');
  const local = require('../lib/delete-local');
  const { openSync, closeSync } = fs;
  const open = new Map();
  const moves = [];
  const leaks = [];
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = openSync(file, ...args);
    open.set(fd, path.resolve(file));
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    closeSync(fd);
    open.delete(fd);
  });

  // macOS allows renaming a directory containing an open file. Simulate
  // the Windows refusal and retain the evidence even if a retry succeeds.
  const watch = (api, method) => {
    const move = api[method];
    t.mock.method(api, method, (from, to, ...args) => {
      for (const endpoint of [path.resolve(from), path.resolve(to)]) {
        for (const file of open.values()) {
          if (file === endpoint || file.startsWith(endpoint + path.sep)) {
            leaks.push({ from, to, file });
            throw Object.assign(new Error('Open handle during rename'), { code: 'EPERM' });
          }
        }
      }
      const result = move(from, to, ...args);
      moves.push({ from, to });
      return result;
    });
  };
  watch(native, 'exclusive');
  watch(local, 'exclusiveMove');
  watch(fs, 'renameSync');

  // Recover a pre-dispatch crash, then confirm again and finish normally.
  crashDelete(f, 'isolated');
  await relaunchDelete(f);
  assert.deepEqual(leaks, []);
  assert.ok(fs.existsSync(f.info));
  const reply = await f.rec.deletes.start(f.id, true);
  assert.deepEqual(leaks, []);
  assert.deepEqual(reply, { ok: true, accepted: true });
  assert.equal(open.size, 0);
  assert.ok(moves.some(m => m.from === f.tomb && m.to === f.dir));
  assert.ok(moves.some(m => m.from === f.dir && m.to === f.tomb));
  assert.ok(moves.some(m => m.to === path.join(f.dir, '.callmd-deleting')));
  assert.ok(moves.filter(m => m.to === f.journal).length >= 2);
  assert.ok(moves.some(m => m.to === f.rec.paths.index));
  for (const kind of ['rollback', 'finish']) {
    assert.ok(moves.some(m => m.from === f.journal && m.to === f.journal + '.' + kind));
  }
});

test('Windows marker and receipt collisions preserve both files and reconcile landed EPERM', t => {
  const f = deleteFixture(t);
  const native = require('../lib/delete-move');
  const J = require('../lib/delete-journal');
  const move = native.exclusive;
  for (const name of ['.callmd-deleting', 'journal', 'journal.finish', 'journal.rollback']) {
    for (const fault of ['collision', 'unsupported', 'before', 'after']) {
      const root = fs.mkdtempSync(path.join(f.rec.paths.meetings, 'move-'));
      const from = path.join(root, 'original'), to = path.join(root, name);
      const bytes = Buffer.from('checkpoint');
      const identity = J.fingerprint(J.writeStage(from, bytes));
      let other;
      t.mock.method(native, 'exclusive', (a, b) => {
        if (fault === 'collision') other = J.fingerprint(J.writeStage(b, Buffer.from('other')));
        if (fault === 'after' || fault === 'collision') move(a, b);
        throw Object.assign(new Error(), { code: fault === 'unsupported' ? 'ENOTSUP' : 'EPERM' });
      });
      const publish = () => J.publish(from, to, identity, bytes);
      if (fault === 'after') {
        publish();
        assert.equal(fs.existsSync(from), false);
        J.verifyBytes(to, identity, bytes);
      } else {
        assert.throws(publish);
        J.verifyBytes(from, identity, bytes);
        if (fault === 'collision') J.verifyBytes(to, other, Buffer.from('other'));
        else assert.equal(fs.existsSync(to), false);
      }
      native.exclusive.mock.restore();
    }
  }
});

test('Delete release resumes only the receipt and preserves successor calls and markers', async t => {
  for (const boundary of ['finish', 'released', 'removed']) {
    const f = deleteFixture(t);
    crashDelete(f, boundary);
    const receipt = f.journal + '.finish';
    assert.ok(fs.existsSync(receipt) && !fs.existsSync(f.journal));
    const G = require('../lib/meeting-guard');
    if (boundary === 'removed') {
      G.claimNew(f.id, () => fs.writeFileSync(f.info, 'Successor'));
      fs.appendFileSync(f.rec.paths.index, 'New call ' + f.id);
    } else {
      assert.throws(() => G.claimNew(f.id, assert.fail), { code: 'EEXIST' });
      if (boundary === 'finish') {
        const marker = path.join(f.tomb, G.MARKER);
        fs.renameSync(marker, marker + '.original');
        fs.copyFileSync(marker + '.original', marker);
        await relaunchDelete(f);
        assert.ok(fs.existsSync(receipt) && fs.existsSync(marker));
        fs.unlinkSync(marker);
        fs.renameSync(marker + '.original', marker);
      }
    }
    const index = fs.readFileSync(f.rec.paths.index, 'utf8');
    if (boundary === 'removed') {
      const unlink = fs.unlinkSync;
      t.mock.method(fs, 'unlinkSync', file => {
        if (file === receipt) throw Object.assign(new Error(), { code: 'EBUSY' });
        return unlink(file);
      });
      await relaunchDelete(f);
      assert.equal(f.rec.deletes.state(f.id), undefined);
      assert.ok(fs.existsSync(receipt));
      assert.equal(f.rec.deletes.waitForProbe(f.id), undefined);
      fs.unlinkSync.mock.restore();
    }
    await relaunchDelete(f);
    assert.ok(!fs.existsSync(receipt) && !fs.existsSync(f.tomb));
    assert.equal(fs.readFileSync(f.rec.paths.index, 'utf8'), index);
    if (boundary === 'removed') {
      assert.equal(fs.readFileSync(f.info, 'utf8'), 'Successor');
      assert.equal(f.rec.deletes.state(f.id), undefined);
    }
  }
});

test('Delete sweeps only abandoned stages for the confirmed capture', async t => {
  const f = deleteFixture(t);
  const G = require('../lib/meeting-guard');
  const keep = path.join(f.rec.paths.meetings, 'other.tmp');
  fs.writeFileSync(keep, 'untouched');
  gateChild(f, `
    G.withMutation(id, c => G.replace(c, path.join(c.dir, 'info.json'), 'abandoned', () => process.exit(73)));
  `, 73);
  const stages = () => fs.readdirSync(f.rec.paths.meetings).filter(name => name.startsWith('.callmd-stage-'));
  assert.equal(stages().length, 1);
  const control = path.join(f.rec.paths.meetings, stages()[0], 'control');
  const evidence = JSON.parse(fs.readFileSync(control));
  fs.writeFileSync(control, JSON.stringify({ ...evidence, owner: require('../lib/meeting-lock').token() }));
  assert.equal((await f.rec.deletes.start(f.id, true)).accepted, false);
  assert.ok(fs.existsSync(f.info) && fs.existsSync(control));
  fs.writeFileSync(control, JSON.stringify(evidence));
  assert.equal((await f.rec.deletes.start(f.id, true)).ok, true);
  assert.deepEqual(stages(), []);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'untouched');
});
