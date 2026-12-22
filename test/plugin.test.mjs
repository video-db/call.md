// Plugin-level tests: manifests, skills, the CLI, the session hook and the monitor.
// Run with: node --test test/*.test.mjs

import '../recorder/test/temp.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDirFromCachePath, sameDir, followEntryFor, setFollow, versionLess, recorderOutdated, PLUGIN_VERSION } from '../scripts/lib/common.mjs';
import { holdInstallLock, meetingsOf, meetingFolder, plainEnv as sessionFree } from './sim/helpers.mjs';
import { stopTestRecordersAfterAll } from './lib-stop-recorders.mjs';

stopTestRecordersAfterAll('callmd-plugin-[A-Za-z0-9]{6}([^-A-Za-z0-9]|$)');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'callmd.mjs');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-plugin-'));

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, 'skill has frontmatter');
  const out = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** The environment of a plain shell: no Claude session, no data folder from Claude, the data folder's own meetings folder. */
function plainEnv(data, extra = {}) {
  return sessionFree(data, { CLAUDE_PLUGIN_DATA: '', ...extra });
}

function cli(args, { data, input, cwd } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args, ...(data ? ['--data', data] : [])], {
    input,
    cwd: cwd || ROOT,
    encoding: 'utf8',
    env: plainEnv(data || tmp()),
    timeout: 20_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A finished meeting on disk, as the recorder leaves it. */
function fixtureMeeting(data, id = '2026-10-30-1030-pricing-call', title = 'Pricing call') {
  const dir = meetingFolder(meetingsOf(data), id);
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.parse('2026-10-30T05:00:00Z');
  const lines = [
    { t: 'started', ts: t0, meeting_id: id, title, started_at: new Date(t0).toISOString() },
    { t: 'transcript', ts: t0 + 5000, src: 'me', text: 'Thanks for joining. Where should we start?', start: t0 + 1000, end: t0 + 4000 },
    { t: 'transcript', ts: t0 + 9000, src: 'them', text: 'What does pricing look like for a team of ten?', start: t0 + 5000, end: t0 + 8000 },
    { t: 'transcript', ts: t0 + 60000, src: 'them', text: 'Also we use Gong today.', start: t0 + 40000, end: t0 + 43000 },
    { t: 'nudge', ts: t0 + 61000, kind: 'unanswered', message: 'They asked: "What does pricing look like for a team of ten?" Circle back to it.' },
    { t: 'ended', ts: t0 + 120000, reason: 'user', duration_sec: 120 },
  ];
  fs.writeFileSync(path.join(dir, 'events.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(
    path.join(dir, 'info.json'),
    JSON.stringify({ meeting_id: id, title, status: 'complete', started_at: new Date(t0).toISOString(), duration_sec: 120, export: { status: 'ready', player_url: 'https://console.videodb.io/player?url=x' } })
  );
  fs.writeFileSync(path.join(dir, 'transcript.md'), '# Transcript: Pricing call\n');
  fs.writeFileSync(path.join(dir, 'summary.md'), '# Pricing call\n\n## Overview\n\n*Not written yet.*\n');
  return { id, dir };
}

// ------------------------------------------------------------ manifests

test('plugin.json and marketplace.json agree and carry the listing basics', () => {
  const plugin = readJson('.claude-plugin/plugin.json');
  const market = readJson('.claude-plugin/marketplace.json');
  const entry = market.plugins.find((p) => p.name === plugin.name);
  assert.equal(plugin.name, 'call-md');
  assert.equal(plugin.displayName, 'Call.md');
  assert.equal(entry.version, plugin.version);
  // The recorder's runtime package keeps its own version: it changes only with its
  // dependencies, so a plugin update never re-downloads Electron. The recorder
  // reports the plugin's version (from plugin.json) instead.
  assert.match(fs.readFileSync(path.join(ROOT, 'recorder', 'main.js'), 'utf8'), /\.claude-plugin', 'plugin\.json'/);
  assert.equal(entry.source, './');
  assert.equal(plugin.license, 'MIT');
  assert.ok(plugin.description.startsWith('Records your meetings from a tiny floating button'));
  assert.ok(fs.existsSync(path.join(ROOT, 'LICENSE')));
  assert.ok(fs.existsSync(path.join(ROOT, '.claude-plugin', 'icon.png')));
  assert.ok(!fs.existsSync(path.join(ROOT, 'bin')), 'no top-level bin/ (it blocks Chat and Cowork installs)');
  assert.ok(!fs.existsSync(path.join(ROOT, 'package-lock.json')), 'no root lockfile');
});

test('the README is long enough and covers privacy and platforms', () => {
  const readme = (fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8') + fs.readFileSync(path.join(ROOT, 'docs', 'guide.md'), 'utf8')).replace(/```[\s\S]*?```/g, '');
  assert.ok(readme.split(/\s+/).length > 40);
  for (const heading of ['## Privacy and data', '## Platforms and limits', '## Install']) assert.ok(readme.includes(heading), heading);
  assert.match(readme, /own VideoDB account/);
  assert.match(readme, /~\/\.claude\/plugins\/data/);
});

test('hooks and monitors use the documented shapes', () => {
  const hooks = readJson('hooks/hooks.json');
  const h = hooks.hooks.SessionStart[0].hooks[0];
  assert.equal(h.type, 'command');
  assert.equal(h.command, 'node');
  assert.deepEqual(h.args, ['${CLAUDE_PLUGIN_ROOT}/scripts/session-start.mjs']);
  assert.ok(h.timeout <= 30);
  assert.ok(!JSON.stringify(hooks).includes('SessionEnd'), 'no SessionEnd stop: recordings outlive the session');
  const monitors = readJson('monitors/monitors.json');
  assert.ok(Array.isArray(monitors));
  for (const m of monitors) {
    assert.deepEqual(Object.keys(m).sort(), ['command', 'description', 'name']);
    assert.match(m.command, /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/monitor\.mjs/);
  }
});

const SKILLS = ['call-md', 'upcoming', 'record', 'stop', 'pause', 'live', 'coach', 'live-agent', 'recap', 'share', 'clip'];
const COMMANDS = ['status', 'start', 'stop', 'pause', 'resume', 'mute', 'unmute', 'extend', 'live', 'coach', 'review', 'settings', 'watch', 'watchers', 'unwatch', 'share', 'unshare', 'clip', 'meetings', 'show', 'upcoming', 'invite-note', 'follow', 'unfollow', 'signin', 'signout', 'doctor', 'ensure', 'path', 'help'];

test('every skill from the spec exists, is provider-neutral and only calls real commands', () => {
  for (const name of SKILLS) {
    const text = fs.readFileSync(path.join(ROOT, 'skills', name, 'SKILL.md'), 'utf8');
    const fm = frontmatter(text);
    assert.equal(fm.name, name);
    assert.ok(fm.description && fm.description.length > 40 && fm.description.length < 1024, `${name} description`);
    // Narrow approvals per skill (see skills.test.mjs): only Call.md CLI commands, never a broad pattern.
    for (const rule of fm['allowed-tools'].split(/,\s*(?=Bash\()/)) assert.ok(rule.startsWith('Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" '), `${name}: ${rule}`);
    const allowedKeys = new Set(['name', 'description', 'allowed-tools', 'license', 'compatibility', 'metadata']);
    for (const key of Object.keys(fm)) assert.ok(allowedKeys.has(key), `${name}: ${key} is not accepted by claude.ai skill uploads`);
    assert.ok(!/\bClaude\b/.test(text.replace(/^---[\s\S]*?---/, '')), `${name} body mentions Claude`);
    for (const m of text.matchAll(/callmd\.mjs" ([a-z-]+)/g)) assert.ok(COMMANDS.includes(m[1]), `${name} uses unknown command ${m[1]}`);
  }
});

test('no em dashes in anything user-facing', () => {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git'].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      // recorder/vendor holds third-party packages kept byte for byte (their READMEs name the source): not Call.md's words.
      if (e.isDirectory() && path.relative(ROOT, p) === path.join('recorder', 'vendor')) continue;
      // Recorded VideoDB replies are test data and must stay byte-for-byte intact.
      if (e.isFile() && dir === path.join(ROOT, 'recorder', 'test', 'fixtures') && /^videodb-.*\.json$/.test(e.name)) continue;
      if (e.isDirectory()) walk(p);
      else if (/\.(md|json|js|mjs|html)$/.test(e.name)) files.push(p);
    }
  };
  walk(ROOT);
  for (const f of files) assert.ok(!fs.readFileSync(f, 'utf8').includes(String.fromCharCode(0x2014)), path.relative(ROOT, f));
});

// ------------------------------------------------------------------ CLI

test('data folder from the plugin cache path, and folders that match exactly', () => {
  const root = path.join('/home/u/.claude/plugins/cache/call-md/call-md/0.1.0');
  assert.equal(dataDirFromCachePath(root, {}), path.join('/home/u/.claude/plugins/data/call-md-call-md'));
  assert.equal(dataDirFromCachePath('/somewhere/else', {}), null);
  assert.ok(sameDir('/work/repo', '/work/repo/'));
  assert.ok(!sameDir('/work/repo', '/work/repo/sub'));
  assert.ok(!sameDir('/work/repo', '/work'));
});

test('follow binds a folder to the current or next meeting', () => {
  const data = tmp();
  setFollow(data, '/work/repo', 'meeting', null);
  const current = { meeting_id: 'm1', started_at: new Date().toISOString() };
  assert.ok(followEntryFor(data, '/work/repo', current));
  assert.equal(followEntryFor(data, '/other', current), null);
  setFollow(data, '/work/repo', null);
  assert.equal(followEntryFor(data, '/work/repo', current), null);
  setFollow(data, '/work/repo', 'always');
  assert.ok(followEntryFor(data, '/work/repo', { meeting_id: 'm9', started_at: new Date(0).toISOString() }));
  assert.equal(followEntryFor(data, '/work/repo/sub', { meeting_id: 'm9', started_at: new Date(0).toISOString() }), null, 'a child folder does not follow');
  assert.equal(followEntryFor(data, '/work', { meeting_id: 'm9', started_at: new Date(0).toISOString() }), null, 'a parent folder does not follow');
});

test('help, path and an unknown command', () => {
  const data = tmp();
  assert.match(cli(['help'], { data }).out, /record meetings through VideoDB/);
  assert.equal(cli(['path'], { data }).out.trim(), fs.realpathSync(data));
  const bad = cli(['nope'], { data });
  assert.equal(bad.code, 1);
  assert.match(bad.out, /Unknown command/);
});

test('upcoming --set validates the calendar list and saves it', () => {
  const data = tmp();
  const start = new Date(Date.now() + 30 * 60e3);
  const end = new Date(start.getTime() + 30 * 60e3);
  const input = JSON.stringify({
    events: [
      { id: 'e1', title: 'Design review', start: start.toISOString(), end: end.toISOString(), link: 'https://meet.google.com/abc', attendees: ['Priya'] },
      { id: 'e2', title: 'All day', start: '2026-10-30T00:00:00Z', end: '2026-10-31T00:00:00Z', all_day: true },
    ],
  });
  const r = cli(['upcoming', '--set', '-'], { data, input });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /Saved 1 upcoming meeting/);
  const saved = JSON.parse(fs.readFileSync(path.join(data, 'upcoming.json'), 'utf8'));
  assert.deepEqual(saved.events.map((e) => e.id), ['e1']);
  assert.ok(saved.generated_at);
  assert.match(cli(['upcoming'], { data }).out, /Design review/);
  assert.equal(cli(['upcoming', '--set', '-'], { data, input: 'not json' }).code, 1);
});

test('live, coach, meetings and show read a finished meeting', () => {
  const data = tmp();
  const { id, dir } = fixtureMeeting(data);
  const live = cli(['live'], { data });
  assert.equal(live.code, 0, live.err);
  assert.match(live.out, /"Pricing call" \(ended, 2m, 3 lines\)/);
  assert.match(live.out, /\[00:01\] You: Thanks for joining/);
  assert.match(live.out, /\[00:05\] Them: What does pricing look like/);
  assert.match(cli(['live', '--last', '1'], { data }).out, /showing the last 1/);
  const coach = cli(['coach', '--meeting', 'pricing'], { data });
  assert.match(coach.out, /Talk share: you \d+%, them \d+%/);
  assert.match(coach.out, /Questions from them with no reply from you:\n- \[00:05\] What does pricing look like for a team of ten\?/);
  assert.match(coach.out, /Nudges so far \(1\)/);
  const list = cli(['meetings'], { data });
  assert.match(list.out, new RegExp(`${id}\\s+"Pricing call"`));
  assert.match(list.out, /recording ready/);
  const show = cli(['show', 'pricing', '--json'], { data });
  assert.equal(JSON.parse(show.out).dir, dir);
});

test('status and doctor work without a running recorder', () => {
  const data = tmp();
  holdInstallLock(data); // Keep this CLI check from installing and opening a real recorder.
  const status = cli(['status'], { data });
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, /Account: not signed in/);
  const doctor = cli(['doctor', '--json'], { data });
  const checks = JSON.parse(doctor.out).checks;
  assert.ok(checks.find((c) => c.label === 'Node.js').ok);
  const proc = checks.find((c) => c.label === 'Recorder process');
  // Where recording cannot work, the doctor leaves out what cannot be fixed there.
  if (['darwin', 'win32'].includes(process.platform)) assert.equal(proc.ok, false);
  else assert.equal(proc, undefined);
});

test('actions on an unsupported platform explain instead of failing silently', { skip: ['darwin', 'win32'].includes(process.platform) }, () => {
  const r = cli(['start'], { data: tmp() });
  assert.equal(r.code, 1);
  assert.match(r.out, /Recording needs macOS \d+ or later, or Windows x64/);
});

// ------------------------------------------------------- hook & monitor

test('the session hook returns quickly with a short note for the model', () => {
  const data = tmp();
  holdInstallLock(data); // Keep this CLI check from installing and opening a real recorder.
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'session-start.mjs')], {
    input: JSON.stringify({ source: 'startup', session_id: 's1' }),
    encoding: 'utf8',
    env: plainEnv(data, { CLAUDE_PLUGIN_DATA: data }),
    timeout: 15_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(ctx, /^Call\.md, the meeting recorder by VideoDB, is installed \(plugin `call-md`\)\./);
  assert.ok(ctx.includes(`Meeting files are in ${meetingsOf(data)}.`), 'the meetings folder, so Claude can find the files');
  assert.match(ctx, /callmd\.mjs" <command>/);
  assert.ok(ctx.length < 2000);
  if (!['darwin', 'win32'].includes(process.platform)) assert.match(ctx, /Recording is not available here/);
});

test('the monitor stays silent until the folder follows, then streams the meeting', async () => {
  const data = tmp();
  const work = fs.realpathSync(tmp());
  const id = '2026-10-30-1030-live-call';
  const dir = meetingFolder(meetingsOf(data), id);
  fs.mkdirSync(dir, { recursive: true });
  const startedAt = Date.now() - 1000;
  fs.writeFileSync(path.join(data, 'current.json'), JSON.stringify({ meeting_id: id, dir, title: 'Live call', started_at: new Date(startedAt).toISOString() }));
  const events = path.join(dir, 'events.jsonl');
  fs.writeFileSync(events, `${JSON.stringify({ t: 'started', ts: startedAt })}\n`);

  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'monitor.mjs'), '--data', data], {
    cwd: work,
    env: plainEnv(data, { CALL_MD_LIVE_BATCH_SEC: '1', CALL_MD_MONITOR_POLL_MS: '250' }),
  });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    await wait(1500);
    assert.equal(out, '', 'silent while not following');
    fs.writeFileSync(path.join(data, 'follow.json'), JSON.stringify({ entries: [{ dir: work, mode: 'meeting', meeting_id: id, at: startedAt - 1000 }] }));
    await wait(1500);
    const add = (e) => fs.appendFileSync(events, `${JSON.stringify({ ts: Date.now(), ...e })}\n`);
    add({ t: 'transcript', src: 'me', text: 'Hello there.', start: startedAt + 2000, end: startedAt + 3000 });
    add({ t: 'transcript', src: 'them', text: 'Hi! Can you hear me?', start: startedAt + 4000, end: startedAt + 5000 });
    await wait(2500);
    add({ t: 'nudge', kind: 'monologue', message: 'Check in with them.' });
    add({ t: 'alert', label: 'Competitor mention', text: 'We use Gong.', src: 'them' });
    add({ t: 'ended', reason: 'user', duration_sec: 65 });
    await wait(1500);
  } finally {
    child.kill();
  }
  assert.match(out, /Call\.md: following the meeting "Live call"/);
  assert.match(out, /Call\.md live \[00:02-00:04\] \(quoted speech\) \| You: "Hello there\." \| Them: "Hi! Can you hear me\?"/);
  assert.match(out, /Call\.md nudge: "Check in with them\."/);
  assert.match(out, /Call\.md alert "Competitor mention": Them said "We use Gong\."/);
  assert.match(out, /Call\.md: meeting ended: "Live call" \(1m 5s\)/);
});

test('a recording started from the floating controls is followed by the only open session', async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const run = async (data, work) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'monitor.mjs'), '--data', data], { cwd: work, env: plainEnv(data, { CALL_MD_LIVE_BATCH_SEC: '1', CALL_MD_MONITOR_POLL_MS: '250' }) });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    // A monitor waits two seconds before deciding it is the only session, so sessions opened together see each other.
    await wait(3500);
    child.kill();
    return out;
  };
  const meeting = (data, source) => {
    const dir = meetingFolder(meetingsOf(data), '2026-10-31-0900-standup');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
    fs.writeFileSync(path.join(data, 'current.json'), JSON.stringify({ meeting_id: '2026-10-31-0900-standup', dir, title: 'Standup', started_at: new Date().toISOString(), source }));
  };

  const alone = tmp();
  meeting(alone, 'widget');
  const out1 = await run(alone, tmp());
  assert.match(out1, /Call\.md: following the meeting "Standup" \(its title comes from the calendar or the user\), started from the floating controls, because this is the only Claude Code session open/);

  const shared = tmp();
  meeting(shared, 'hotkey');
  fs.mkdirSync(path.join(shared, 'monitors'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'monitors', '1.json'), JSON.stringify({ pid: process.pid, cwd: '/elsewhere', beat: Date.now() }));
  const out2 = await run(shared, tmp());
  assert.match(out2, /"Standup" is recording \(started from the keyboard shortcut\)\. This session is not following it/);
  assert.doesNotMatch(out2, /following the meeting/);

  const fromClaude = tmp();
  meeting(fromClaude, 'cli');
  assert.equal(await run(fromClaude, tmp()), '', 'a recording another session started stays out of this one');
});

test('an older recorder is restarted after a plugin update, a newer one is left alone', () => {
  assert.equal(versionLess('0.1.0', '0.2.0'), true);
  assert.equal(versionLess('0.2.0', '0.2.0'), false);
  assert.equal(versionLess('0.10.0', '0.9.9'), false);
  assert.equal(versionLess('1.0.0', '1.0.1'), true);
  assert.equal(recorderOutdated({ version: '0.0.1' }), true);
  assert.equal(recorderOutdated({ version: PLUGIN_VERSION }), false);
  assert.equal(recorderOutdated({ version: '999.0.0' }), false);
  assert.equal(recorderOutdated(null), false);
});

// Restarting an older recorder after an update (idle, busy, finishing a meeting) is covered in install.test.mjs.
