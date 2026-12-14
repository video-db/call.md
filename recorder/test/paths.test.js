'use strict';

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const P = require('../lib/paths');
const { useMeetingsDir } = require('./helpers');

/** A throwaway data folder whose meetings folder (<data>/Call.md) holds these meetings. */
function dataDir(meetings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-paths-'));
  useMeetingsDir(path.join(dir, 'Call.md'));
  for (const [id, title, startedAt] of meetings) {
    const folder = P.meetingDir(dir, id);
    fs.mkdirSync(folder, { recursive: true });
    if (title) fs.writeFileSync(path.join(folder, 'info.json'), JSON.stringify({ meeting_id: id, title, started_at: startedAt }));
  }
  return dir;
}

test('meetings are newest first by when they started, across time zones (REC-161, CL-12)', () => {
  // A 9:00 call in Bengaluru, then an 8:00 call in San Francisco eleven and a half hours later: ids alone sort them wrong.
  const dir = dataDir([
    ['2026-10-31-0900-bengaluru-standup', 'Bengaluru standup', '2026-10-31T03:30:00Z'],
    ['2026-10-31-0800-sf-investor-call', 'SF investor call', '2026-10-31T15:00:00Z'],
    ['2026-10-30-1000-older', 'Older', '2026-10-30T05:00:00Z'],
  ]);
  assert.deepEqual(P.listMeetingIds(dir), ['2026-10-31-0800-sf-investor-call', '2026-10-31-0900-bengaluru-standup', '2026-10-30-1000-older']);
  assert.equal(P.findMeetingId(dir, 'latest'), '2026-10-31-0800-sf-investor-call');
  assert.equal(P.findMeetingId(dir, 'last'), '2026-10-31-0800-sf-investor-call');
  assert.equal(P.findMeetingId(dir, ''), '2026-10-31-0800-sf-investor-call');
});

test('meetings without info.json sort by the time in their id', () => {
  const dir = dataDir([['2026-10-29-0900-a'], ['2026-10-30-1030-b'], ['2026-10-30-0800-c']]);
  assert.deepEqual(P.listMeetingIds(dir), ['2026-10-30-1030-b', '2026-10-30-0800-c', '2026-10-29-0900-a']);
});

test('a meeting is found by its id, or by words from its title (CL-06, CL-07, CL-08, CL-09, CL-10, CL-11)', () => {
  const dir = dataDir([
    ['2026-10-31-1000-reunion-q4-s-plan', 'Réunion: Q4’s plan', '2026-10-31T05:00:00Z'],
    ['2026-10-30-1100-review-of-the-design-system', 'Review of the design system', '2026-10-30T06:00:00Z'],
    ['2026-10-30-1000-design-review', 'Design review', '2026-10-30T05:00:00Z'],
    ['2026-10-29-0900-pricing-call-with-acme-and-a-very-long-title-that-is-cut-short-in', 'Pricing call with Acme and a very long title that is cut short in the id, Globex', '2026-10-29T04:00:00Z'],
    ['2026-10-28-0900-pricing-call', 'Pricing call', '2026-10-28T04:00:00Z'],
  ]);
  assert.equal(P.findMeetingId(dir, '2026-10-30-1000-design-review'), '2026-10-30-1000-design-review', 'an exact id');
  assert.equal(P.findMeetingId(dir, 'design review'), '2026-10-30-1000-design-review', 'words as typed, with a space');
  assert.equal(P.findMeetingId(dir, 'Design Review'), '2026-10-30-1000-design-review');
  assert.equal(P.findMeetingId(dir, 'review design'), '2026-10-30-1100-review-of-the-design-system', 'all the words, newest first');
  assert.equal(P.findMeetingId(dir, 'Réunion'), '2026-10-31-1000-reunion-q4-s-plan', 'accents');
  assert.equal(P.findMeetingId(dir, 'reunion'), '2026-10-31-1000-reunion-q4-s-plan');
  assert.equal(P.findMeetingId(dir, "Q4's plan"), '2026-10-31-1000-reunion-q4-s-plan', 'punctuation');
  assert.equal(P.findMeetingId(dir, 'globex'), '2026-10-29-0900-pricing-call-with-acme-and-a-very-long-title-that-is-cut-short-in', 'title words past the id');
  assert.equal(P.findMeetingId(dir, 'pricing call'), '2026-10-29-0900-pricing-call-with-acme-and-a-very-long-title-that-is-cut-short-in', 'several matches: the newest');
  assert.equal(P.findMeetingId(dir, 'ghost'), null, 'no match');
  assert.equal(P.findMeetingId(dir, '2026-01-01-0000-ghost'), null, 'a well-formed id that does not exist');
  assert.equal(P.findMeetingId(dir, '!!!'), null);
  assert.equal(P.findMeetingId(dataDir([]), 'latest'), null);
});

test('recent meetings come with their titles, for "did you mean" lists', () => {
  const dir = dataDir([
    ['2026-10-31-1000-a', 'A', '2026-10-31T05:00:00Z'],
    ['2026-10-30-1000-b', 'B', '2026-10-30T05:00:00Z'],
    ['2026-10-29-1000-c'],
  ]);
  assert.deepEqual(P.recentMeetings(dir, 2), [
    { id: '2026-10-31-1000-a', title: 'A', started_at: '2026-10-31T05:00:00Z' },
    { id: '2026-10-30-1000-b', title: 'B', started_at: '2026-10-30T05:00:00Z' },
  ]);
  assert.deepEqual(P.recentMeetings(dir, 5)[2], { id: '2026-10-29-1000-c', title: null, started_at: null });
});

test('matchKey drops case, accents and punctuation', () => {
  assert.equal(P.matchKey('Réunion: Q4’s plan!'), 'reunion-q4-s-plan');
  assert.equal(P.matchKey('  नमस्ते  दुनिया '), P.matchKey('नमस्ते-दुनिया'));
  assert.equal(P.matchKey(''), '');
});

test('the recorder takes its data folder by its real path, through a link too, also before the folder exists (review finding 2)', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-link-')));
  fs.mkdirSync(path.join(base, 'dotfiles', 'claude', 'plugins', 'data', 'call-md-mkt'), { recursive: true });
  fs.symlinkSync(path.join(base, 'dotfiles', 'claude'), path.join(base, '.claude'));
  const real = path.join(base, 'dotfiles', 'claude', 'plugins', 'data', 'call-md-mkt');
  const viaLink = path.join(base, '.claude', 'plugins', 'data', 'call-md-mkt');
  assert.equal(P.resolveDataDir([`--data-dir=${viaLink}`], {}), real);
  assert.equal(P.resolveDataDir([], { CLAUDE_PLUGIN_DATA: viaLink }), real);
  assert.equal(P.resolveDataDir([], { CLAUDE_PLUGIN_DATA: path.join(base, '.claude', 'plugins', 'data', 'call-md-new') }), path.join(base, 'dotfiles', 'claude', 'plugins', 'data', 'call-md-new'), 'not made yet');
  assert.equal(P.realFolder(path.join(base, 'nothing', 'here')), path.join(base, 'nothing', 'here'));
});

test('the meetings folder override is honoured only with CALL_MD_DEV=1 or in a test run, so a project cannot redirect meetings', () => {
  const P2 = require('../lib/paths');
  const os2 = require('node:os');
  const p2 = require('node:path');
  assert.equal(P2.meetingsRoot({ CALL_MD_MEETINGS_DIR: '/work/repo/meetings' }), p2.join(os2.homedir(), 'Call.md'));
  assert.equal(P2.meetingsRoot({ CALL_MD_MEETINGS_DIR: '/work/repo/meetings', CALL_MD_DEV: '1' }), p2.resolve('/work/repo/meetings'));
  assert.equal(P2.meetingsRoot({ CALL_MD_MEETINGS_DIR: '/tmp/m', NODE_TEST_CONTEXT: 'child-v8' }), p2.resolve('/tmp/m'));
});
