'use strict';

require('./temp.cjs');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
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

function runFixture(args, input) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'temp-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: temp, TMP: temp, TEMP: temp };
  for (const key of ['NODE_TEST_CONTEXT', 'CALL_MD_DEV', 'CALL_MD_MEETINGS_DIR', 'CALL_MD_STANDALONE_DATA', 'CLAUDE_PLUGIN_DATA', 'CALL_MD_DATA']) delete env[key];
  const result = spawnSync(process.execPath, args, { cwd: __dirname, env, encoding: 'utf8', input });
  assert.deepEqual(fs.readdirSync(home), []);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('stdin test flags alone keep meeting, plugin and standalone writes in temp', () => {
  for (const args of [['--test-name-pattern=fixture', '-'], ['--test-name-pattern', 'fixture', '-']]) {
    runFixture(args, `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const os = require('node:os');
      const P = require('../lib/paths');
      assert.equal(process.env.NODE_TEST_CONTEXT, undefined);
      assert.equal(process.env.CALL_MD_DEV, undefined);
      const temp = fs.realpathSync(os.tmpdir()) + path.sep;
      function write(dir) {
        assert.ok(P.realFolder(dir).startsWith(temp), dir);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'fixture.json'), '{}');
      }
      write(P.meetingsRoot({}));
      write(P.resolveDataDir([], {}));
      write(P.standaloneDataDir({}));
      const { useMeetingsDir } = require('./helpers');
      const dir = useMeetingsDir(path.join(os.tmpdir(), 'fixture'));
      assert.equal(P.meetingsRoot(), dir);
      write(P.meetingDir(P.resolveDataDir(), '2026-12-01-1200-fixture'));
    `);
  }
});

test('the shared fixture refuses plain stdin before running fixture code', () => {
  runFixture(['-'], `
    const assert = require('node:assert/strict');
    assert.throws(() => require('./helpers'), /stdin fixtures/);
  `);
});

test('application arguments never select test paths', () => {
  for (const args of [[], ['start', '--title', '--testing'], ['start', '--title', '--test'], ['--', '--test-name-pattern=fixture']]) {
    runFixture(['-', ...args], `
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const os = require('node:os');
      const P = require('../lib/paths');
      const dir = path.join(os.tmpdir(), 'meetings');
      assert.equal(P.isTestRun(), false);
      assert.equal(require('../lib/agent-skills').homeFolder({ CALL_MD_AGENTS_HOME: dir }), os.homedir());
      assert.equal(P.meetingsRoot({ CALL_MD_MEETINGS_DIR: dir }), path.join(os.homedir(), 'Call.md'));
      assert.equal(P.meetingsRoot({ CALL_MD_MEETINGS_DIR: dir, CALL_MD_DEV: '1' }), dir);
      assert.equal(P.resolveDataDir(process.argv, {}), P.realFolder(path.join(os.homedir(), '.claude', 'plugins', 'data', 'call-md')));
    `);
  }
});

test('a runner rejects non-temp paths, including links and missing descendants', () => {
  const outside = os.tmpdir() + '-sibling';
  const link = path.join(os.tmpdir(), 'escape');
  fs.symlinkSync(path.dirname(os.tmpdir()), link, 'junction');
  assert.throws(() => P.userPath([link, '..', 'file'].join(path.sep)), /os.tmpdir/);
  const dangling = path.join(os.tmpdir(), 'dangling');
  fs.symlinkSync(outside, dangling, 'junction');
  for (const dir of [outside, path.join(link, 'missing'), path.join(dangling, 'missing'), os.tmpdir()]) {
    const env = { CALL_MD_DEV: '1', CALL_MD_MEETINGS_DIR: dir, CALL_MD_STANDALONE_DATA: dir };
    assert.throws(() => P.meetingsRoot(env), /os.tmpdir/);
    assert.throws(() => P.standaloneDataDir(env), /os.tmpdir/);
    assert.throws(() => P.resolveDataDir([], { CALL_MD_DATA: dir }), /os.tmpdir/);
    assert.throws(() => P.resolveDataDir([], { CLAUDE_PLUGIN_DATA: dir }), /os.tmpdir/);
    assert.throws(() => P.resolveDataDir([`--data-dir=${dir}`]), /os.tmpdir/);
    assert.throws(() => P.layout(dir), /os.tmpdir/);
  }
});

test('a file another process makes during the check is not taken for a dangling link', (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'made-')), 'app.lock');
  const real = fs.realpathSync;
  let made = false;
  t.mock.method(fs, 'realpathSync', (target, ...rest) => {
    try {
      return real(target, ...rest);
    } catch (error) {
      if (target === file && !made) fs.writeFileSync(file, '');
      made ||= target === file;
      throw error;
    }
  });
  assert.equal(P.userPath(file), file);
  assert.ok(made);
});

test('a logs link cannot take a fixture outside its data tree into the parent of temp', () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'app-'));
  fs.symlinkSync(path.dirname(os.tmpdir()), path.join(data, 'logs'), 'junction');
  assert.throws(() => P.layout(data), /os.tmpdir/);
});

test('a rename retry rechecks both the source and destination', (t) => {
  const store = require('../lib/store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  t.mock.method(os, 'tmpdir', () => root);
  for (const side of ['from', 'to']) {
    const dir = path.join(root, side);
    fs.mkdirSync(dir);
    const moved = path.join(dir, 'file');
    const other = path.join(root, 'other');
    const rename = t.mock.fn(() => {
      fs.rmdirSync(dir);
      fs.symlinkSync(outside, dir, 'junction');
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    const [from, to] = side === 'from' ? [moved, other] : [other, moved];
    assert.throws(() => store.renameRetrying(from, to, { rename }), /os.tmpdir/);
    assert.equal(rename.mock.callCount(), 1);
  }
});

test('a linked data file cannot redirect shared reads, writes or appends', (t) => {
  const store = require('../lib/store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'));
  const target = path.join(os.tmpdir(), 'outside.json');
  fs.writeFileSync(target, '{"outside":true}\n');
  t.mock.method(os, 'tmpdir', () => root);
  const data = fs.mkdtempSync(path.join(root, 'data-'));
  const file = path.join(data, 'settings.json');
  fs.symlinkSync(target, file, 'file');
  assert.equal(store.readJson(file), null);
  assert.throws(() => store.writeJson(file, {}), /os.tmpdir/);
  assert.throws(() => store.appendJsonLine(file, {}), /os.tmpdir/);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"outside":true}\n');
});

test('the assistants\' working folders are made in the temporary folder, and on Linux in a private one in the data folder', () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-work-'));
  try {
    for (const platform of ['darwin', 'win32']) assert.equal(P.workFolder(data, platform), os.tmpdir());
    assert.deepEqual(fs.readdirSync(data), []);
    const dir = P.workFolder(data, 'linux');
    assert.equal(dir, path.join(data, 'work'));
    assert.equal(P.workFolder(data, 'linux'), dir, 'there already');
    if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, '');
    assert.throws(() => P.workFolder(data, 'linux'), 'no other folder instead');
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  assert.equal(read('main.js').match(/mkdtempSync\(P\.userPath\(path\.join\(P\.workFolder\(DATA\), /g).length, 2, 'answers, Codex summaries and the meetings job');
  assert.doesNotMatch(read('main.js'), /mkdtempSync\([^\n]*os\.tmpdir/);
  assert.match(read('lib/recorder.js'), /claudeDirect\.complete\(\{[^\n]*tmp: P\.workFolder\(dataDir\)/, "Claude Code's summaries");
});
