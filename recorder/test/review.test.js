'use strict';
const { RUN } = require('../lib/progress-display');

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const R = require('../lib/review');
const MIX = require('../lib/mix');
const renderFixture = require('./review-fixture');
const { renderHeader } = require('../lib/review-page/header');
const T = require('../lib/transcript');
const AI = require('../lib/coach-ai');

const T0 = Date.parse('2026-10-30T10:30:00Z');
const at = (sec) => T0 + sec * 1000;
const line = (src, startSec, endSec, text) => ({ t: 'transcript', ts: at(endSec + 1), src, text, start: at(startSec), end: at(endSec) });

function meeting({ coach = null, exported = true, extra = [], lines } = {}) {
  const events = [
    { t: 'started', ts: T0, started_at: new Date(T0).toISOString() },
    ...(lines || [
      line('me', 2, 12, 'Thanks for joining. What made you look at this now?'),
      line('them', 14, 40, 'Our reps spend hours on notes and the notes never reach the CRM. How much does it cost?'),
      line('me', 42, 160, 'Before pricing let me show you everything: live coaching, summaries, the CRM sync, live agents and the review page, which managers love.'),
      line('them', 162, 170, 'Okay.'),
      line('me', 172, 190, 'So next steps: I will send the proposal by Friday.'),
    ]),
    { t: 'nudge', ts: at(100), kind: 'monologue', message: "You've been speaking for 58 seconds straight. Check in with them." },
    { t: 'alert', ts: at(120), label: 'Pricing', text: 'They asked about price.', src: 'them' },
    ...extra,
    { t: 'ended', ts: at(200), reason: 'user', duration_sec: 200 },
  ];
  const info = {
    meeting_id: '2026-10-30-1030-pricing-call',
    title: 'Pricing call',
    started_at: new Date(T0).toISOString(),
    ended_at: new Date(at(200)).toISOString(),
    duration_sec: 200,
    attendees: ['Priya Shah'],
    capture_session_id: 'cap-1',
    collection_id: 'c-1',
    export: exported ? { status: 'ready', player_url: 'https://console.videodb.io/player?url=https%3A%2F%2Fs.example%2Fv.m3u8', length_sec: 200 } : { status: 'pending' },
  };
  return { info, events, summary: '', coach };
}

test('the review model measures the call', () => {
  const m = R.buildReview(meeting(), { now: at(300) });
  assert.equal(m.title, 'Pricing call');
  assert.equal(m.segments.length, 5);
  assert.equal(m.turns.length, 5);
  assert.equal(Math.round(m.metrics.talkRatio.me * 100), 81);
  assert.equal(m.longestTurn.start, 42);
  assert.ok(m.pace > 0);
  assert.equal(m.nudges.length, 1);
  assert.equal(m.alerts[0].label, 'Pricing');
  assert.equal(m.recording.status, 'ready');
  assert.equal(m.refresh, false);
  assert.ok(m.charts.buckets.length >= 1 && m.charts.buckets.length <= 20);
});

test('the quick take leads with the biggest problem and is plain about it', () => {
  const m = R.buildReview(meeting(), { now: at(300) });
  const c = m.rules;
  assert.equal(c.headline, 'You carried most of this call, with 81% of the talking.');
  // Their price question got a reply (you spoke), so it is not "unanswered"; the long pitch is.
  assert.ok(c.improvements.some((i) => /longest stretch ran 1m 58s/.test(i.point)));
  assert.match(c.summary, /you did 81% of the talking, asked one question, and replied to the one question they asked\./);
  assert.ok(c.moments.some((x) => x.kind === 'coach'));
  assert.ok(c.moments.some((x) => x.kind === 'alert'));
});

test('how often you asked reads as plain words: "one a minute", never "one every 1 minutes"', () => {
  // You ask a short question every `gapSec` seconds and they answer until the next one.
  const call = (questions, gapSec) => {
    const lines = [];
    for (let i = 0; i < questions; i += 1) {
      lines.push(line('me', i * gapSec + 2, i * gapSec + 6, `What about part ${i + 1}?`));
      lines.push(line('them', i * gapSec + 8, (i + 1) * gapSec - 2, 'It works well for us today and the team is happy with how it runs.'));
    }
    const end = questions * gapSec;
    return {
      info: { title: 'Check-in', started_at: new Date(T0).toISOString(), ended_at: new Date(at(end)).toISOString(), duration_sec: end, export: { status: 'pending' } },
      events: [{ t: 'started', ts: T0, started_at: new Date(T0).toISOString() }, ...lines, { t: 'ended', ts: at(end), reason: 'user', duration_sec: end }],
      summary: '',
      coach: null,
    };
  };
  const asked = (raw) => R.buildReview(raw, { now: at(3600) }).rules.strengths.map((s) => s.point).find((p) => /^You asked/.test(p));
  assert.equal(asked(call(12, 30)), 'You asked 12 questions, about one a minute.');
  assert.equal(asked(call(6, 120)), 'You asked 6 questions, about one every 2 minutes.');
});

test('a call with almost no speech says so instead of judging', () => {
  const m = R.buildReview(meeting({ lines: [line('me', 2, 6, 'Hello?')] }), { now: at(300) });
  assert.equal(m.rules.headline, 'Too little was said for a review.');
  assert.deepEqual(m.rules.improvements, []);
});

/** The page's own script is its only one: meeting text never adds a script, an image or a handler. */
const onlyOwnScript = (html) => {
  assert.equal((html.match(/<script\b/gi) || []).length, 1, 'one script');
  assert.match(html, /<\/main>\n<\/div>\n<script>/, 'the page script, after the page');
};

test('the page runs only its own script, escapes meeting text and only links https players', () => {
  const evil = meeting({ lines: [line('them', 2, 30, '<script>alert(1)</script> <img src=x onerror=alert(2)> what is "this"?'), line('me', 31, 60, 'Fine & dandy.')] });
  evil.info.title = 'Call <b>bold</b>';
  evil.info.export = { status: 'ready', player_url: 'javascript:alert(3)' };
  const html = renderFixture(R.buildReview(evil, { now: at(300) }));
  onlyOwnScript(html);
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Call &lt;b&gt;bold&lt;\/b&gt;/);
  // The content policy runs that script by its hash and no other.
  const { SCRIPT, SCRIPT_HASH } = require('../lib/review-page/script');
  const hash = require('crypto').createHash('sha256').update(SCRIPT).digest('base64');
  assert.equal(SCRIPT_HASH, `'sha256-${hash}'`);
  assert.ok(html.includes(`<script>${SCRIPT}</script>`));
  assert.match(html, new RegExp(`Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash.replace(/[+/]/g, '\\$&')}'; style-src 'unsafe-inline'`));
  assert.doesNotMatch(html, /<[^>]*\son[a-z]+=/i, 'no inline handlers');
  assert.match(html, /Fine &amp; dandy\./);
});

// ---- Ask Claude and Ask ChatGPT on the review page (ASK-01 to ASK-10)

const FOLDER = path.join(path.sep, 'Users', 'ada', 'Call.md', '2026-10-30-1030-pricing-call');
const withVideo = (raw, videoId) => {
  raw.info.export = { ...raw.info.export, video_id: videoId };
  return raw;
};
const asked = (raw, opts = {}) => R.askLinks(R.buildReview(raw, { now: at(300), claudeApp: true, ...opts }));
// The links as a browser reads them out of the page: the attribute's entities turned back into characters.
const unescapeAttr = (v) => v.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
// The links on the Ask card only (the Connect card below it, offered on the production servers, has its own).
const askCard = (html) => (html.match(/<section class="ask-card"[\s\S]*?<\/section>/) || [''])[0];
const askHrefs = (html) => [...askCard(html).matchAll(/<a[^>]* href="([^"]*)"/g)].map((m) => unescapeAttr(m[1]));

test('Claude with your files opens Cowork with the meeting folder and a question, and carries nothing that was said (ASK-01, ASK-02)', () => {
  const raw = { ...meeting(), dir: FOLDER };
  const links = asked(raw);
  assert.deepEqual(links.map((l) => l.id), ['claude-files']); // this recording is no video in VideoDB, so neither Claude chat nor ChatGPT is offered
  const u = new URL(links[0].href);
  assert.equal(`${u.protocol}//${u.host}${u.pathname}`, 'claude://cowork/new');
  assert.deepEqual([...u.searchParams.keys()], ['q', 'folder']);
  assert.equal(u.searchParams.get('folder'), FOLDER);
  assert.equal(u.searchParams.get('q'), 'This folder is my meeting "Pricing call", recorded with Call.md. Read transcript.md, then give me the decisions, who owns each one and the next steps.');
  // Not a word of the call, no attendee and no tip is in the link.
  for (const said of ['CRM', 'proposal', 'Priya', 'straight']) assert.ok(!decodeURIComponent(links[0].href).includes(said), said);
  const html = renderFixture(R.buildReview(raw, { now: at(300), claudeApp: true }));
  // Ask Claude opens in place (no new tab, which would stay behind empty once the app takes over).
  assert.match(askCard(html), /<h2 class="ask-title" id="ask-h">Ask about this call<\/h2>/);
  assert.match(askCard(html), /<a class="btn btn-app" href="claude:\/\/cowork\/new\?q=[^"]+" rel="noopener noreferrer">Ask Claude<\/a>/);
  assert.deepEqual(askHrefs(html), [links[0].href]);
  assert.match(html, /Get the decisions, owners and next steps\. Claude opens this meeting’s folder in Claude Cowork, on paid Claude plans, and asks you first\.<\/p>/);
  assert.doesNotMatch(html, /ChatGPT/);
});

test('Claude and ChatGPT show only when the recording is a video in VideoDB, Claude as a chat that works on every plan (ASK-03, ASK-04)', () => {
  const links = asked(withVideo({ ...meeting(), dir: FOLDER }, 'm-z-0123abcd-4567'));
  assert.deepEqual(links.map((l) => l.id), ['claude', 'claude-files', 'chatgpt']);
  const c = new URL(links[0].href);
  assert.equal(`${c.protocol}//${c.host}${c.pathname}`, 'claude://claude.ai/new', 'a new chat, not Cowork');
  assert.deepEqual([...c.searchParams.keys()], ['q']);
  // The same question as ChatGPT, but naming VideoDB's page in Claude, not ChatGPT's.
  assert.equal(c.searchParams.get('q'), new URL(links[2].href).searchParams.get('q').replace('https://chatgpt.com/plugins/videodb', 'https://claude.ai/directory/videodb'));
  // Without the Claude app (or with Settings' Open in: Web), the same chat on claude.ai.
  const web = new URL(asked(withVideo({ ...meeting(), dir: FOLDER }, 'm-z-0123abcd-4567'), { claudeApp: false })[0].href);
  assert.equal(web.origin + web.pathname, 'https://claude.ai/new');
  const u = new URL(links[2].href);
  assert.equal(u.origin + u.pathname, 'https://chatgpt.com/');
  assert.deepEqual([...u.searchParams.keys()], ['q']);
  assert.equal(
    u.searchParams.get('q'),
    'My meeting "Pricing call" was recorded with Call.md. It is in my VideoDB account as video m-z-0123abcd-4567. Use VideoDB to read its transcript, then give me the decisions, who owns each one and the next steps. If VideoDB is not connected here, tell me to add it first: https://chatgpt.com/plugins/videodb',
  );
  const html = renderFixture(R.buildReview(withVideo({ ...meeting(), dir: FOLDER }, 'm-z-0123abcd-4567'), { now: at(300), claudeApp: true }));
  // Ask Claude opens Cowork with the folder; the chat that works on every plan is a link in the line; ChatGPT has its button.
  assert.deepEqual(askHrefs(html), [links[0].href, links[1].href, links[2].href]);
  assert.match(askCard(html), /asks you first\. On any plan, <a href="claude:\/\/claude\.ai\/new\?q=[^"]+" rel="noopener noreferrer">ask in a Claude chat<\/a> with VideoDB connected there\. ChatGPT needs VideoDB connected \(below\)\./);
  assert.match(askCard(html), /<a class="btn btn-app" href="claude:\/\/cowork\/new\?q=[^"]+" rel="noopener noreferrer">Ask Claude<\/a><a class="btn btn-app" href="https:\/\/chatgpt\.com\/\?q=[^"]+" target="_blank" rel="noopener noreferrer">Ask ChatGPT<span class="sr-only"> \(opens in a new tab\)<\/span><\/a>/);
  // Call.md's mixed recording plays from a link until the recorder has saved it as a video: no ChatGPT link before that.
  const mix = { ...meeting(), dir: FOLDER };
  mix.info.export = { status: 'ready', source: 'mix', player_url: 'https://console.videodb.io/player?url=mix', stream_url: 'https://s.example/mix.m3u8', length_sec: 200, tracks: [] };
  assert.deepEqual(asked(mix).map((l) => l.id), ['claude-files']);
  // A video id is used only once the recording is ready.
  const pending = withVideo({ ...meeting({ exported: false }), dir: FOLDER }, 'm-z-0123abcd-4567');
  assert.deepEqual(asked(pending).map((l) => l.id), ['claude-files']);
});

test('Claude with your files shows only where the Claude app is there to open it', () => {
  const raw = () => ({ ...meeting({ exported: false }), dir: FOLDER });
  // With the app: the link, and the line about it.
  const app = R.buildReview(raw(), { now: at(300), claudeApp: true });
  assert.deepEqual(R.askLinks(app).map((l) => l.id), ['claude-files']);
  assert.match(renderFixture(app), /href="claude:\/\/cowork\/new\?[^"]+" rel="noopener noreferrer">Ask Claude<\/a>/);
  // Without it (always on Linux), no link that opens nothing, no line about it, and no Ask row when nothing else is offered.
  const none = R.buildReview(raw(), { now: at(300), claudeApp: false });
  assert.deepEqual(R.askLinks(none), []);
  const html = renderFixture(none);
  assert.doesNotMatch(html, /claude:\/\/cowork|Ask about this call|class="ask-card"/);
  // A recording that is a video in VideoDB still offers Claude on the web and ChatGPT.
  const video = R.buildReview(withVideo({ ...meeting(), dir: FOLDER }, 'm-z-0123abcd-4567'), { now: at(300), claudeApp: false });
  assert.deepEqual(R.askLinks(video).map((l) => l.id), ['claude', 'chatgpt']);
  assert.equal(new URL(R.askLinks(video)[0].href).origin, 'https://claude.ai');
  assert.doesNotMatch(renderFixture(video), /claude:\/\/cowork/);
  assert.match(askCard(renderFixture(video)), /<a class="btn btn-app" href="https:\/\/claude\.ai\/new\?q=[^"]+" target="_blank" rel="noopener noreferrer">Ask Claude<span class="sr-only"> \(opens in a new tab\)<\/span><\/a>/);
});

test('without the meeting folder there is no Ask Claude, and with neither there is no row at all (ASK-05)', () => {
  assert.deepEqual(asked(meeting()), []);
  assert.deepEqual(asked({ ...meeting(), dir: 'meetings/2026-10-30-1030-pricing-call' }), []); // a relative path is never handed to another app
  assert.deepEqual(asked({ ...meeting(), dir: 42 }), []);
  const html = renderFixture(R.buildReview(meeting(), { now: at(300) }));
  // (On the production servers the page still offers to connect VideoDB to Claude and ChatGPT: that row is not Ask.)
  assert.doesNotMatch(html, /Ask about this call|claude:\/\//);
  // Only ChatGPT: a video in VideoDB, and a page built without its folder.
  const only = renderFixture(R.buildReview(withVideo(meeting(), 'm-video'), { now: at(300) }));
  assert.deepEqual(askHrefs(only).map((h) => new URL(h).host), ['claude.ai', 'chatgpt.com']);
  assert.match(only, /<p class="ask-sub">Get the decisions, owners and next steps\. Claude and ChatGPT need VideoDB connected \(below\)\.<\/p>/);
});

test('Ask Claude is there while the call is still being recorded and before the recording link is ready (ASK-06)', () => {
  const pending = { ...meeting({ exported: false }), dir: FOLDER };
  assert.deepEqual(asked(pending).map((l) => l.id), ['claude-files']);
  const live = { ...meeting({ exported: false }), dir: FOLDER };
  live.info.status = 'recording';
  delete live.info.ended_at;
  live.events = live.events.filter((e) => e.t !== 'ended');
  const html = renderFixture(R.buildReview(live, { now: at(150), claudeApp: true }));
  assert.match(html, /Still recording/);
  assert.equal(askHrefs(html).length, 1);
});

test('a hostile title, folder or video id cannot break a link or add one (ASK-07, ASK-08)', () => {
  const evil = withVideo({ ...meeting(), dir: path.join(path.sep, 'Users', 'a"b', "it's <here>&folder=/etc", 'm') }, 'm-1" onclick="alert(1)');
  evil.info.title = 'Q3 "review"\n&folder=/etc&q=x <script>alert(1)</script> “quoted”';
  const model = R.buildReview(evil, { now: at(300), claudeApp: true });
  const links = R.askLinks(model);
  assert.deepEqual(links.map((l) => l.id), ['claude-files']); // the bad video id gives no Claude chat or ChatGPT link
  const u = new URL(links[0].href);
  // Still exactly two parameters: the title and the folder stay inside their own values.
  assert.deepEqual([...u.searchParams.keys()], ['q', 'folder']);
  assert.equal(u.searchParams.get('folder'), evil.dir);
  const q = u.searchParams.get('q');
  assert.match(q, /^This folder is my meeting "Q3 'review' &folder=\/etc&q=x <script>alert\(1\)<\/script> 'quoted'", recorded with Call\.md\./);
  assert.equal((q.match(/"/g) || []).length, 2); // the title cannot close its own quotes
  const html = renderFixture(model);
  onlyOwnScript(html);
  assert.doesNotMatch(html, /onclick/i);
  assert.deepEqual(askHrefs(html), [links[0].href]);
  for (const bad of ['m-', 'm-!', 'x-123', 'm-abc def', `m-${'a'.repeat(90)}`, 'javascript:alert(1)', null, 7]) {
    assert.deepEqual(asked(withVideo({ ...meeting() }, bad)), [], String(bad));
  }
});

test('a long title is cut in the question, and a meeting with no title is still asked about (ASK-09)', () => {
  const long = { ...meeting(), dir: FOLDER };
  long.info.title = `Weekly planning ${'and review '.repeat(30)}`;
  const q = new URL(asked(long)[0].href).searchParams.get('q');
  const name = q.match(/^This folder is my meeting "([^"]*)"/)[1];
  assert.ok(name.length <= 80 && name.endsWith('…'), name);
  const blank = { ...meeting(), dir: FOLDER };
  blank.info.title = '';
  assert.match(new URL(asked(blank)[0].href).searchParams.get('q'), /^This folder is my meeting "Meeting", recorded with Call\.md\./);
});

test('the line under Ask about this call says what each link needs, for the links there are', () => {
  const { askSub } = require('../lib/review-page/header');
  const files = { id: 'claude-files', href: 'claude://cowork/new?q=x&folder=%2Fa' };
  const chat = { id: 'claude', href: 'https://claude.ai/new?q=x' };
  const gpt = { id: 'chatgpt', href: 'https://chatgpt.com/?q=x' };
  const lead = 'Get the decisions, owners and next steps.';
  assert.equal(askSub([files], false), `${lead} Claude opens this meeting’s folder in Claude Cowork, on paid Claude plans, and asks you first.`);
  assert.equal(askSub([chat, gpt], false), `${lead} Claude and ChatGPT need VideoDB connected there.`);
  assert.equal(askSub([chat, gpt], true), `${lead} Claude and ChatGPT need VideoDB connected (below).`);
  assert.equal(askSub([gpt], true), `${lead} ChatGPT needs VideoDB connected (below).`);
  assert.equal(
    askSub([chat, files, gpt], true),
    `${lead} Claude opens this meeting’s folder in Claude Cowork, on paid Claude plans, and asks you first. On any plan, <a href="https://claude.ai/new?q=x" target="_blank" rel="noopener noreferrer">ask in a Claude chat<span class="sr-only"> (opens in a new tab)</span></a> with VideoDB connected there. ChatGPT needs VideoDB connected (below).`
  );
  // A link's address is escaped where it goes into the line.
  assert.match(askSub([files, { id: 'claude', href: 'claude://claude.ai/new?q="><b>' }], false), /href="claude:\/\/claude\.ai\/new\?q=&quot;&gt;&lt;b&gt;"/);
});

test('a Windows folder goes into the link whole (ASK-10)', () => {
  // path.isAbsolute follows the platform the recorder runs on, so this is checked with the Windows rules.
  const dir = 'C:\\Users\\Ada Lovelace\\Call.md\\2026-10-30-1030-pricing-call';
  const links = R.askLinks({ title: 'Pricing call', dir, claudeApp: true, recording: { status: 'none' } }, { isAbsolute: path.win32.isAbsolute });
  assert.equal(new URL(links[0].href).searchParams.get('folder'), dir);
});

test('the page refreshes itself only while the recording or the coach is on its way', () => {
  const pending = R.buildReview(meeting({ exported: false }), { now: at(260) });
  assert.equal(pending.refresh, true);
  assert.match(renderFixture(pending), /<meta http-equiv="refresh" content="15">/);
  assert.match(renderFixture(pending), /Processing the recording/);
  // A recording that never arrived does not keep the page refreshing forever: an hour, as long as the recorder asks VideoDB.
  assert.equal(R.buildReview(meeting({ exported: false }), { now: at(200) + 31 * 60 * 1000 }).refresh, true);
  const stale = R.buildReview(meeting({ exported: false }), { now: at(200) + 61 * 60 * 1000 });
  assert.equal(stale.refresh, false);
  const writing = R.buildReview(meeting({ coach: { status: 'pending', at: at(250) } }), { now: at(260) });
  assert.equal(writing.refresh, true);
  assert.match(renderFixture(writing), /The AI coach is writing its full review/);
  const done = R.buildReview(meeting(), { now: at(300) });
  assert.doesNotMatch(renderFixture(done), /http-equiv="refresh"/);
  assert.match(renderFixture(done), /Listen to the recording/);
});

test("the AI coach's review replaces the quick take and keeps the call's own moments", () => {
  const review = AI.parseCoachReview({
    headline: 'Strong open, then a long pitch.',
    summary: 'You opened with a good question.',
    strengths: [{ point: 'A good opening question.', at: '00:02' }],
    improvements: [{ point: 'You pitched for two minutes.', at: '00:42', try: 'Stop after one benefit and ask.' }],
    moments: [{ at: '00:14', title: 'Their pain', note: 'Notes never reach the CRM.' }],
    habits: ['Ask before you pitch.'],
  });
  const m = R.buildReview(meeting({ coach: { status: 'ready', at: at(260), prompt_custom: false, review } }), { now: at(300) });
  assert.equal(m.coachSource, 'ai');
  const html = R.renderSharedHtml(m);
  assert.match(html, /Strong open, then a long pitch\./);
  assert.match(html, /following the default coach prompt/);
  assert.match(html, /Try this: Stop after one benefit and ask\./);
  const md = R.renderCoachMarkdown(m);
  assert.match(md, /^# Coach's review: Pricing call/);
  assert.match(md, /- You pitched for two minutes\. \(00:42\) Try: Stop after one benefit and ask\./);
  assert.match(md, /\*\*\[00:14\] Their pain:\*\* Notes never reach the CRM\./);
  assert.match(md, /\*\*\[01:40\] Coach tip during the call:\*\*/, 'live tips stay in the moments');
  assert.match(md, /Talk share: You 81%, Them 19%/);
});

test('a written summary shows on the page through a small, safe markdown subset', () => {
  const html = R.miniMarkdown('## Overview\n\nWe agreed on **pricing**. [Deck](https://example.com/d) [bad](javascript:alert(1)) <i>x</i>\n\n## Action Items\n- [ ] Priya: send the deck\n- [x] Sam: done');
  assert.match(html, /<h3 dir="auto">Overview<\/h3>/);
  assert.match(html, /<strong>pricing<\/strong>/);
  assert.match(html, /<a href="https:\/\/example\.com\/d" target="_blank" rel="noopener noreferrer">Deck<\/a>/);
  assert.doesNotMatch(html, /href="javascript/);
  assert.match(html, /&lt;i&gt;x&lt;\/i&gt;/);
  assert.match(html, /<li class="todo" dir="auto">Priya: send the deck<\/li>/);
});

test('summary images become links, code shows as code, and all of it stays escaped', () => {
  const html = R.miniMarkdown(
    '## Notes\n\n![chart](https://example.com/c.png) ![x](javascript:alert(1)) Use `<b>npm ci</b>` with *care*.\n\n```\n<script>alert(1)</script>\n```\n\n1. First\n2. Second\n\n> Quoted "line"'
  );
  assert.match(html, /<a href="https:\/\/example\.com\/c\.png" target="_blank" rel="noopener noreferrer">chart<\/a>/);
  assert.doesNotMatch(html, /!<a|!\[/, 'no stray "!" or raw image syntax');
  assert.doesNotMatch(html, /javascript/);
  assert.match(html, /<code>&lt;b&gt;npm ci&lt;\/b&gt;<\/code>/);
  assert.match(html, /<em>care<\/em>/);
  assert.match(html, /<pre dir="auto"><code>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/code><\/pre>/);
  assert.match(html, /<ol><li dir="auto">First<\/li><li dir="auto">Second<\/li><\/ol>/);
  assert.match(html, /<blockquote dir="auto">Quoted &quot;line&quot;<\/blockquote>/);
  assert.doesNotMatch(html, /<script|<b>/i);
});

// ------------------------------------------------- edge cases from QA

const PLAYER = 'https://console.videodb.io/player?url=https%3A%2F%2Fs.example%2Fv.m3u8';
const iso = (ms) => new Date(ms).toISOString();

/** A meeting folder with only the events given, ending at endSec of wall time. */
function bare({ events = [], endSec = 300, durationSec = endSec, info = {}, coach = null, summary = '' } = {}) {
  return {
    info: { meeting_id: '2026-10-30-1030-weekly-sync', title: 'Weekly sync', started_at: iso(T0), ended_at: iso(at(endSec)), duration_sec: durationSec, capture_session_id: 'cap-1', export: { status: 'ready', player_url: PLAYER, length_sec: durationSec }, ...info },
    events: [{ t: 'started', ts: T0, started_at: iso(T0) }, ...events, { t: 'ended', ts: at(endSec), reason: 'user', duration_sec: durationSec }],
    summary,
    coach,
  };
}

test('a call with no speech says so, with no talk share, charts or empty transcript', () => {
  const m = R.buildReview(bare({ events: [{ t: 'notice', ts: at(80), level: 'warn', message: 'No speech transcribed yet.' }] }), { now: at(400) });
  assert.equal(m.hasSpeech, false);
  assert.equal(m.rules.headline, 'No speech was transcribed.');
  const html = R.renderSharedHtml(m);
  assert.match(html, /No speech was transcribed in this call\./);
  assert.doesNotMatch(html, /microphone/, 'no advice about permissions for a quiet call');
  assert.doesNotMatch(html, /You talked|>50%<|Them 50%/, 'no made-up 50/50');
  assert.doesNotMatch(html, /<section class="charts"|id="tape-h"|id="tr-h"/);
  const md = R.renderCoachMarkdown(m);
  assert.match(md, /No speech was transcribed in this call\./);
  assert.doesNotMatch(md, /Talk share/);
});

test('paused time is left out of every time on the page, so the times match the recording', () => {
  // Talk for a minute, pause for ten, talk again. The recording is 3m 20s long.
  const raw = bare({
    endSec: 800,
    durationSec: 200,
    events: [
      line('me', 2, 30, 'What made you look at this now?'),
      line('them', 32, 58, 'Our notes never reach the CRM. What does it cost?'),
      { t: 'paused', ts: at(60) },
      { t: 'resumed', ts: at(660) },
      line('me', 662, 700, 'It costs forty dollars a seat, and the first month is free for teams.'),
      { t: 'nudge', ts: at(705), kind: 'monologue', message: 'Check in with them.' },
      line('them', 702, 760, 'Okay, that works for us. Send the proposal and we will sign this week.'),
    ],
  });
  const m = R.buildReview(raw, { now: at(900) });
  assert.equal(m.spanSec, 200);
  assert.equal(m.durationSec, 200);
  assert.deepEqual(m.segments.map((s) => s.start), [2, 32, 62, 102]);
  assert.equal(m.nudges[0].at, 105);
  assert.deepEqual(m.pauses, [{ at: 60, sec: 600 }]);
  const html = R.renderSharedHtml(m);
  assert.match(html, /<span class="l-at">1:02<\/span>/);
  assert.doesNotMatch(html, /11:02|12:40/, 'no wall-clock positions');
  assert.match(html, /class="gap"[^>]*title="Paused for 10m"/);
  assert.match(html, /Paused once, for 10m\. Times match the recording, so paused time is left out\./);
  assert.match(html, /Length: <\/span>3m 20s/);
  // The AI coach sees the same positions, so its moments line up with the player too.
  assert.match(AI.reviewPrompt(m), /\[01:02\] You: It costs forty dollars a seat/);
  assert.match(AI.reviewPrompt(m), /- Paused once, for 10m\./);
  assert.match(R.renderCoachMarkdown(m), /- Paused once, for 10m\. Times match the recording/);
  // A pause breaks a stretch of talk: speech on both sides of it is not one long turn.
  const across = R.buildReview(
    bare({ endSec: 700, durationSec: 100, events: [line('me', 0, 50, 'a b c d e f g'), { t: 'paused', ts: at(50) }, { t: 'resumed', ts: at(650) }, line('me', 651, 700, 'h i j k l m n')] }),
    { now: at(800) }
  );
  assert.ok(across.metrics.longestMonologueSec <= 50, String(across.metrics.longestMonologueSec));
});

test('a recording stopped after the computer slept: the sleep is left out of the times, as a pause is, and is not called a pause', () => {
  // Talk for two minutes, then the lid closes for twenty; Call.md stops it on waking.
  const raw = bare({
    endSec: 1320,
    durationSec: 120,
    events: [
      line('me', 2, 50, 'Let us go over the plan for the launch.'),
      line('them', 52, 118, 'Sure. What is the date we are aiming for?'),
      { t: 'slept', ts: at(1320), from: at(120), to: at(1320) },
      { t: 'ended', ts: at(1320), reason: 'slept', duration_sec: 120 },
    ],
  });
  const m = R.buildReview(raw, { now: at(1400) });
  assert.equal(m.spanSec, 120, 'two minutes recorded, not twenty-two');
  assert.deepEqual(m.pauses, []);
  assert.equal(m.pausedNote, null);
  assert.doesNotMatch(R.renderSharedHtml(m), /Paused/);
});

/** Both sides talk for two minutes, the other side is muted for twelve while you keep going, then both talk again. */
function mutedCall({ mute = true } = {}) {
  const events = [];
  for (let s = 0; s < 120; s += 20) events.push(line(s % 40 ? 'them' : 'me', s, s + 18, 'We went through the plan for the next quarter together.'));
  if (mute) events.push({ t: 'muted', ts: at(120), src: 'them', muted: true });
  for (let s = 120; s < 840; s += 20) events.push(line('me', s, s + 18, 'More from me while their audio was off in Call.md.'));
  if (mute) events.push({ t: 'muted', ts: at(840), src: 'them', muted: false });
  for (let s = 840; s < 900; s += 20) events.push(line(s % 40 ? 'me' : 'them', s, s + 18, 'Back to both of us talking about the plan.'));
  return bare({ endSec: 900, events });
}

test('a muted side is left out of talk share, and the page says how long it was muted', () => {
  const plain = R.buildReview(mutedCall({ mute: false }), { now: at(1000) });
  assert.ok(plain.metrics.talkRatio.me > 0.85, 'without the mute events the muted stretch looks like all you');
  const m = R.buildReview(mutedCall(), { now: at(1000) });
  assert.ok(Math.abs(m.metrics.talkRatio.me - 0.5) < 0.15, String(m.metrics.talkRatio.me));
  assert.equal(m.mutedNote, 'The other side was muted for 12m, so talk share leaves that time out.');
  const html = R.renderSharedHtml(m);
  assert.match(html, /The other side was muted for 12m, so talk share leaves that time out\./);
  assert.match(html, /class="muted"[^>]*title="Muted for 12m"/);
  assert.match(m.rules.summary, /of the talking while both sides could be heard/);
  assert.match(R.renderCoachMarkdown(m), /- The other side was muted for 12m, so talk share leaves that time out\./);
  assert.match(AI.reviewPrompt(m), /- The other side was muted for 12m/);
  // Muted the whole time: there is no talk share to show.
  const whole = R.buildReview(
    bare({ endSec: 300, events: [{ t: 'muted', ts: at(1), src: 'them', muted: true }, line('me', 5, 120, 'Only my side was on all along.'), line('me', 125, 280, 'Still only me.')] }),
    { now: at(400) }
  );
  assert.equal(whole.talkShareKnown, false);
  const page = R.renderSharedHtml(whole);
  assert.match(page, /<p class="tile-value">–<\/p>/);
  assert.doesNotMatch(page, /You did 100%|with 100% of the talking/);
  assert.match(R.renderCoachMarkdown(whole), /Talk share: not measured/);
});

test('the page stops refreshing when the recording failed, and after the wait limits whatever the files say', () => {
  const failed = meeting({ exported: false });
  failed.info.export = { status: 'failed' };
  const fm = R.buildReview(failed, { now: at(260) });
  assert.equal(fm.recording.status, 'failed');
  assert.equal(fm.refresh, false);
  const fh = renderFixture(fm);
  assert.match(fh, /The recording could not be prepared\./);
  assert.doesNotMatch(fh, /http-equiv="refresh"|Processing the recording/);
  assert.match(R.renderCoachMarkdown(fm), /\*\*Recording:\*\* could not be prepared/);
  // An hour after the end it stops waiting for the recording and says what to do.
  const late = renderFixture(R.buildReview(meeting({ exported: false }), { now: at(200) + 61 * 60 * 1000 }));
  assert.doesNotMatch(late, /http-equiv="refresh"/);
  assert.match(late, /The recording link is not ready yet\. Open this call from Recent Calls in the Call\.md menu later/);
  // A coach "writing" with no time, a bad time or a time in the future never keeps it refreshing.
  for (const coach of [{ status: 'pending' }, { status: 'pending', at: 'soon' }, { status: 'pending', at: at(200) + 5 * 24 * 3600 * 1000 }]) {
    assert.equal(R.buildReview(meeting({ coach }), { now: at(300) }).refresh, false, JSON.stringify(coach));
  }
  // A coach that never finished says so, and the page stops.
  const cut = R.buildReview(meeting({ coach: { status: 'pending', at: at(250) } }), { now: at(250) + 11 * 60 * 1000 });
  assert.equal(cut.refresh, false);
  assert.match(renderFixture(cut), /The AI coach did not finish its review\. Open this call from Recent Calls in the Call\.md menu to try again\./);
  // A "ready" recording whose link the page cannot open does not wait forever either.
  const odd = meeting();
  odd.info.export = { status: 'ready', player_url: 'http://insecure.example/v' };
  assert.equal(R.buildReview(odd, { now: at(260) }).refresh, false);
  // No times at all: nothing to wait from.
  assert.equal(R.buildReview({ info: { capture_session_id: 'cap-1' }, events: [], summary: '', coach: null }, { now: at(260) }).refresh, false);
});

/** A two-hour call, 0:00 to 2:00:00 recorded, with a ten-minute pause in the middle. */
function twoHourCall() {
  const events = [];
  for (let s = 0; s < 7800; s += 60) {
    if (s >= 3000 && s < 3600) continue;
    events.push(line(s % 120 ? 'me' : 'them', s, s + 50, s % 120 ? 'I walked them through the plan for the next quarter in some detail.' : 'What about the timeline for the second team?'));
  }
  events.push({ t: 'paused', ts: at(3000) }, { t: 'resumed', ts: at(3600) });
  events.sort((a, b) => a.ts - b.ts);
  return bare({ endSec: 7800, durationSec: 7200, events });
}

test('a two-hour call says one length everywhere and keeps its axis labels apart on a phone', () => {
  const m = R.buildReview(twoHourCall(), { now: at(7900) });
  assert.equal(m.spanSec, 7200);
  const html = R.renderSharedHtml(m);
  const md = R.renderCoachMarkdown(m);
  assert.doesNotMatch(html + md, /2h 10m|130m/, 'the paused time never shows up as length');
  assert.match(m.rules.summary, /^Over 2h /);
  assert.ok(m.rules.improvements.some((i) => i.point === 'You asked no questions in 2h.'));
  // At most six labels under the tape, the last one kept inside it, every other one hidden on a phone.
  const axis = /<div class="track axis long">(.*?)<\/div>/.exec(html)[1];
  const labels = [...axis.matchAll(/>([^<]+)</g)].map((x) => x[1]);
  assert.ok(labels.length <= 6, labels.join(' '));
  assert.equal(labels[labels.length - 1], '2:00:00');
  assert.match(axis, /<span class="end"[^>]*>2:00:00</);
  assert.match(html, /@media \(max-width: 420px\) \{ \.axis\.long span:nth-child\(even\), \.xaxis\.long span:nth-child\(even\)/);
  assert.match(html, /\.axis span \{[^}]*white-space: nowrap/);
});

test('long words wrap, right-to-left lines read right to left, and a long title is cut at a word', () => {
  const raw = meeting({ lines: [line('them', 2, 30, 'مرحبا، هل يمكنكم سماعي؟'), line('me', 31, 60, `see ${'x'.repeat(300)}`)] });
  raw.info.title = 'Quarterly planning with the whole team '.repeat(8);
  const m = R.buildReview(raw, { now: at(300) });
  const html = R.renderSharedHtml(m);
  assert.match(html, /body \{[^}]*overflow-wrap: anywhere/);
  assert.match(html, /<p dir="auto">مرحبا، هل يمكنكم سماعي؟<\/p>/);
  assert.match(html, /<h1 dir="auto">/);
  assert.ok(m.title.length <= 200 && m.title.endsWith('…'), m.title);
  const kept = m.title.slice(0, -1);
  assert.ok(raw.info.title.startsWith(kept) && raw.info.title[kept.length] === ' ', 'cut between words');
});

test('a Japanese call counts its questions, measures pace, and is not judged on English phrases', () => {
  const ja = [];
  for (let s = 0; s < 600; s += 30) {
    // About six characters a second, a normal pace in Japanese.
    ja.push(s % 60 ? line('me', s, s + 8, 'はい、来週の木曜日までに見積もりをお送りします。チームの皆さんにも共有します。') : line('them', s, s + 5, '来週の木曜日までに見積もりを送っていただけますか？'));
  }
  const m = R.buildReview(bare({ endSec: 600, events: ja }), { now: at(700) });
  assert.equal(m.metrics.questions.them, 10);
  assert.ok(m.pace >= 100 && m.pace <= 220, `pace ${m.pace}`);
  assert.ok(!m.rules.improvements.some((i) => i.title === 'close with next steps'), 'no English-only verdict');
  // The same call in English without next steps is told so.
  const en = ja.map((e) => ({ ...e, text: e.src === 'me' ? 'Yes, I can do that for the team and we will look at it together.' : 'Could you tell me more about how the second team works?' }));
  const em = R.buildReview(bare({ endSec: 600, events: en }), { now: at(700) });
  assert.ok(em.rules.improvements.some((i) => i.title === 'close with next steps'));
});

test('times on the page follow the system locale', () => {
  const { execFileSync } = require('child_process');
  const script = `const R = require(${JSON.stringify(require.resolve('../lib/review'))}); const raw = ${JSON.stringify(meeting())}; process.stdout.write(R.renderSharedHtml(R.buildReview(raw, { now: ${at(300)} })));`;
  const env = { ...process.env, LC_ALL: 'de_DE.UTF-8', LANG: 'de_DE.UTF-8', TZ: 'UTC' };
  const html = execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  const date = new Intl.DateTimeFormat('de-DE', { dateStyle: 'full', timeZone: 'UTC' }).format(new Date(T0));
  const times = new Intl.DateTimeFormat('de-DE', { timeStyle: 'short', timeZone: 'UTC' }).formatRange(new Date(T0), new Date(at(200)));
  assert.ok(html.includes(`${R.esc(date)} · <span class="nowrap">${R.esc(times)}</span>`), `expected "${date} · ${times}"`);
  // The font written into the page is data, and the script's hash is no time.
  assert.doesNotMatch(html.replace(/data:[^)"']+/g, '').replace(/'sha256-[^']+'/g, ''), /AM|PM/);
});

test('meeting text in coach-review.md never starts HTML in a markdown viewer', () => {
  const raw = meeting();
  raw.info.title = 'Sync <img src=x onerror=alert(1)>';
  const md = R.renderCoachMarkdown(R.buildReview(raw, { now: at(300) }));
  assert.match(md, /^# Coach's review: Sync \\<img src=x onerror=alert\(1\)>/);
  assert.doesNotMatch(md, /[^\\]<img/);
});

test('writeReview writes only the coach review next to the transcript', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-review-'));
  const m = meeting();
  fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify(m.info));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), m.events.map((e) => JSON.stringify(e)).join('\n'));
  const out = R.writeReview(dir, { now: at(300) });
  assert.equal(fs.existsSync(path.join(dir, 'review.html')), false);
  assert.match(fs.readFileSync(out.md, 'utf8'), /## The numbers/);
});

test('turns merge one speaker across short gaps, and buckets stay at twenty or fewer', () => {
  const segs = [
    { src: 'me', start: 0, end: 5, text: 'a b c' },
    { src: 'me', start: 6, end: 9, text: 'd e' },
    { src: 'them', start: 10, end: 12, text: 'f' },
  ];
  assert.deepEqual(R.mergeTurns(segs).map((t) => [t.src, t.start, t.end]), [['me', 0, 9], ['them', 10, 12]]);
  const { size, buckets } = R.bucketize(segs, 3 * 3600);
  assert.ok(buckets.length <= 20);
  assert.equal(size, 600);
});

test('your longest stretch never runs across a muted or paused stretch', () => {
  // You talk without a break for ten minutes while the other side is muted for eight of them.
  const events = [line('them', 0, 20, 'Tell us about the plan for the quarter, please.')];
  for (let s = 21; s < 621; s += 10) events.push(line('me', s, s + 9.5, 'And then the next part of the plan, which matters a lot.'));
  events.push({ t: 'muted', ts: at(60), src: 'them', muted: true }, { t: 'muted', ts: at(540), src: 'them', muted: false });
  events.sort((a, b) => a.ts - b.ts);
  const m = R.buildReview(bare({ endSec: 700, events }), { now: at(800) });
  const longest = m.longestTurn.end - m.longestTurn.start;
  assert.ok(longest <= 90, `longest ${longest}`);
  assert.equal(Math.round(m.metrics.longestMonologueSec), Math.round(longest));
  assert.doesNotMatch(R.renderSharedHtml(m), /ran 10m|10m 0s/);
});

test('the mixed recording: a mix Call.md began later waits from then, a render waits up to two hours, and a time in the future stretches nothing (MIX-03, MIX-07)', () => {
  const H = 60 * 60 * 1000;
  const later = meeting({ exported: false });
  // A meeting from two days before an update: the mix began just now.
  later.info.export = { status: 'pending', stage: 'exporting', since: at(200) + 48 * H, tracks: [] };
  const lm = R.buildReview(later, { now: at(200) + 48 * H + 5 * 60 * 1000 });
  assert.equal(lm.pending.recording, true);
  assert.equal(lm.waitUntil.recording, at(200) + 49 * H);
  assert.match(renderFixture(lm), /Processing the recording<\/b><span class="btn-note">This usually takes a few minutes\. This page updates by itself\./);
  assert.equal(R.buildReview(later, { now: at(200) + 49 * H + 1000 }).refresh, false);

  const rendering = meeting({ exported: false });
  rendering.info.export = { status: 'pending', stage: 'mixing', since: at(210), tracks: [], render: { job_url: 'https://api.example/j', started_at: at(200) + 50 * 60 * 1000 } };
  const rm = R.buildReview(rendering, { now: at(200) + 90 * 60 * 1000 });
  assert.equal(rm.pending.recording, true, 'past the hour, while VideoDB renders');
  assert.equal(rm.waitUntil.recording, at(200) + 50 * 60 * 1000 + 2 * H);
  assert.equal(R.buildReview(rendering, { now: at(200) + 50 * 60 * 1000 + 2 * H + 1000 }).refresh, false);

  const future = meeting({ exported: false });
  future.info.export = { status: 'pending', stage: 'mixing', since: at(200) + 30 * 24 * H, render: { started_at: at(200) + 30 * 24 * H } };
  assert.equal(R.buildReview(future, { now: at(200) + 61 * 60 * 1000 }).refresh, false);

  const ready = meeting({ exported: false });
  ready.info.export = { status: 'ready', source: 'mix', player_url: 'https://console.videodb.io/player?url=mix', stream_url: 'https://s.example/mix.m3u8', length_sec: 200, tracks: [] };
  const done = R.buildReview(ready, { now: at(300) });
  assert.deepEqual([done.recording.status, done.recording.playerUrl, done.refresh], ['ready', 'https://console.videodb.io/player?url=mix', false]);
  assert.match(R.renderCoachMarkdown(done), /\*\*Recording:\*\* \[Listen in the VideoDB player\]\(https:\/\/console\.videodb\.io\/player\?url=mix\)/);
});

// ------------------------------------------------ a recording sent as a file from this computer

const { SERVER_SETS, serverSet } = require('../lib/release');
// A made-up set of servers, as a development run reads one from a servers file.
const OTHER_SERVERS = serverSet({ name: 'dev', api: 'https://api.dev.example', console: 'https://console.dev.example', connector: 'https://mcp.dev.example/mcp', player: 'https://player.dev.example' });

test('a recording still processing: the page says processing, how long, and that Call.md has to stay open [FILE-30]', () => {
  const H = 60 * 60 * 1000;
  const sending = (delivery, extra = {}) => {
    const raw = meeting({ exported: false });
    raw.info.capture_local = true;
    // Saved by this run (lib/progress-display.js RUN), unless a test says otherwise.
    raw.info.export = { status: 'pending', stage: 'delivering', since: at(200), delivery: delivery && typeof delivery === 'object' ? { run: RUN, ...delivery } : delivery, ...extra };
    return raw;
  };
  const page = (raw, now = at(260)) => renderFixture(R.buildReview(raw, { now }));
  const note = /This usually takes a few minutes\. Keep Call\.md open until it&#39;s ready\. This page updates by itself\./;
  assert.match(page(sending({ state: 'finishing', percent: null })), /<div class="player player-wait" role="status"><div><span class="ring" aria-hidden="true"><\/span><b>Processing the recording<\/b><span class="btn-note">/);
  assert.match(page(sending({ state: 'finishing', percent: null })), note);
  assert.match(page(sending({ state: 'waiting', percent: null })), /<b>Processing the recording<\/b>/);
  assert.match(page(sending({ state: 'sending', percent: 42.4 })), /<b>Processing: 42%<\/b>/);
  assert.match(page(sending({ state: 'retrying', percent: 42 })), /Waiting for a connection<\/b><span class="btn-note">Call\.md carries on by itself once VideoDB can be reached\./);
  for (const percent of [0, 100, null, 'x', -5]) assert.match(page(sending({ state: 'sending', percent })), /<b>Processing the recording<\/b>/);
  // Never where the recording is, or that it is sent.
  for (const state of ['finishing', 'waiting', 'sending', 'retrying']) assert.doesNotMatch(page(sending({ state, percent: 40 })), /this computer|your Mac|[Ss]ending|upload/);
  // What the files say is read carefully: an unknown state is a wait, a wild number stays within 0 to 100.
  assert.deepEqual(R.buildReview(sending({ state: 'nonsense', percent: 250 }), { now: at(260) }).recording.delivery, { state: 'waiting', percent: null });
  // One rule (lib/progress-display.js): no number once uploaded, from an earlier run, or rounded up to 100.
  // The exact state the hidden check found after a relaunch: saved with no run id, so not this run's.
  { const raw = sending({ state: 'sending', percent: 73 }); delete raw.info.export.delivery.run; assert.match(page(raw), /<b>Processing the recording<\/b>/); assert.doesNotMatch(page(raw), /73%/); }
  for (const d of [{ state: 'sending', percent: 70, uploaded: true }, { state: 'sending', percent: 42, run: 'an-earlier-run' }, { state: 'sending', percent: 99.6 }]) {
    assert.match(page(sending(d)), /<b>Processing the recording<\/b>/, JSON.stringify(d));
  }
  assert.deepEqual(R.buildReview(sending(null), { now: at(260) }).recording.delivery, { state: 'waiting', percent: null });

  // The page keeps looking for two hours, then stops refreshing and says where to look again.
  const m = R.buildReview(sending({ state: 'sending', percent: 10 }), { now: at(200) + 90 * 60 * 1000 });
  assert.deepEqual([m.pending.recording, m.refresh, m.waitUntil.recording], [true, true, at(200) + 2 * H]);
  const late = R.buildReview(sending({ state: 'waiting', percent: null }), { now: at(200) + 2 * H + 1000 });
  assert.equal(late.refresh, false);
  assert.match(renderFixture(late), /The recording is still processing\. It finishes while Call\.md is open\. Open this call from Recent Calls in the Call\.md menu later to check again\./);
  assert.match(R.renderCoachMarkdown(m), /\*\*Recording:\*\* processing/);

  // It could not be sent: said plainly, and the page stops waiting.
  const failed = meeting({ exported: false });
  failed.info.export = { status: 'failed', reason: 'delivery_failed', source: 'file', at: new Date(at(400)).toISOString() };
  const fm = R.buildReview(failed, { now: at(500) });
  assert.equal(fm.refresh, false);
  assert.match(renderFixture(fm), /The recording could not be processed\. The transcript and the notes are saved\./);
  assert.match(R.renderCoachMarkdown(fm), /\*\*Recording:\*\* could not be processed/);

  // It arrived, cut short: the link is there, and the page says the end may be missing.
  const partial = meeting({ exported: false });
  partial.info.export = { status: 'ready', source: 'file', video_id: 'm-part-1', player_url: 'https://console.videodb.io/player?url=p', stream_url: 'https://s.example/p.m3u8', length_sec: 150, partial: 'salvaged' };
  assert.match(renderFixture(R.buildReview(partial, { now: at(500) })), /Opens in the VideoDB player\. It stopped early, so the end of the call may be missing\./);
  const whole = meeting({ exported: false });
  whole.info.export = { ...partial.info.export, partial: undefined };
  assert.doesNotMatch(renderFixture(R.buildReview(whole, { now: at(500) })), /stopped early/);
});

test("a recording without a side's sound: the page says that, with a player, a link or shared (there never as “your microphone”), and nothing when that side was muted throughout", () => {
  const page = (extra, platform, url, options) => {
    const raw = meeting({ exported: false, extra });
    raw.info.export = { status: 'ready', source: 'file', video_id: 'm-part-1', player_url: url, length_sec: 200, partial: 'missing_audio_sources' };
    return renderHeader(R.buildReview(raw, { now: at(500), platform }), options);
  };
  const link = 'https://console.videodb.io/player?url=p';
  const player = 'https://player.videodb.io/watch?v=example';
  const notes = { win32: 'Your microphone isn&#39;t in this recording.', darwin: 'One side&#39;s sound isn&#39;t in this recording.', linux: 'One side&#39;s sound isn&#39;t in this recording.' };
  for (const [platform, note] of Object.entries(notes)) {
    assert.ok(page([], platform, link).includes(`Opens in the VideoDB player. ${note}</span>`), `${platform}, a link`);
    const embedded = page([], platform, player);
    assert.match(embedded, /<iframe/);
    assert.ok(embedded.includes(`<span class="btn-note">${note}</span>`), `${platform}, the player`);
    assert.ok(page([], platform, player, { shared: true }).includes(`<span class="btn-note" data-player-early hidden>${notes.darwin}</span>`), `${platform}, shared`);
    for (const url of [link, player]) {
      assert.doesNotMatch(page([], platform, url), /stopped early/);
      assert.doesNotMatch(page([{ t: 'muted', ts: at(0), src: 'me', muted: true }], platform, url), /stopped early|in this recording\./);
    }
  }
});

test('a recording that lacks a part of the call: the page says that first, with a player, a link or shared', () => {
  const notice = (sec, message, recording) => ({ t: 'notice', ts: at(sec), message, recording });
  const crash = [notice(60, MIX.CAPTURE_DOWN_NOTICE, 'live-1'), notice(62, MIX.CAPTURE_UP_NOTICE, 'live-2')];
  const page = (partial, url, options) => {
    const raw = meeting({ exported: false, extra: crash });
    raw.info.export = { status: 'ready', source: 'file', video_id: 'm-part-1', player_url: url, length_sec: 138, recording_id: 'live-2', ...(partial ? { partial } : {}) };
    return renderHeader(R.buildReview(raw, { now: at(500), platform: 'win32' }), options);
  };
  const part = 'Part of this call is missing from the recording.';
  const mic = `${part} Your microphone isn&#39;t in this recording.`, side = `${part} One side&#39;s sound isn&#39;t in this recording.`;
  for (const [partial, note, shared = note] of [[null, part], ['interrupted', part], ['missing_audio_sources', mic, side]]) {
    assert.ok(page(partial, 'https://console.videodb.io/player?url=p').includes(`Opens in the VideoDB player. ${note}</span>`), 'a link');
    assert.ok(page(partial, 'https://player.videodb.io/watch?v=example').includes(`<span class="btn-note">${note}</span>`), 'the player');
    assert.ok(page(partial, 'https://player.videodb.io/watch?v=example', { shared: true }).includes(`<span class="btn-note" data-player-early hidden>${shared}</span>`), 'shared');
  }
});

test('a published page that plays the recording itself says what is missing, right under its player', () => {
  const notice = (sec, message, recording) => ({ t: 'notice', ts: at(sec), message, recording });
  const crash = [notice(60, MIX.CAPTURE_DOWN_NOTICE, 'live-1'), notice(62, MIX.CAPTURE_UP_NOTICE, 'live-2')];
  // As pages.js publishes it, with the stream of the call's record.
  const page = (partial, extra) => {
    const raw = meeting({ exported: false, extra });
    raw.info.export = { status: 'ready', source: 'file', video_id: 'm-part-1', player_url: 'https://console.videodb.io/player?url=p', stream_url: 'https://play.videodb.io/v1/p.m3u8', length_sec: 138, recording_id: 'live-2', ...(partial && { partial }) };
    const html = R.renderSharedHtml(R.buildReview(raw, { now: at(500), platform: 'win32' }), { streamUrl: raw.info.export.stream_url });
    return html.match(/<div class="actions"><div class="player"><video [^>]*data-src="https:\/\/play\.videodb\.io\/v1\/p\.m3u8"[^>]*><\/video><\/div>(.*?)<\/div>/)[1];
  };
  const note = text => `<span class="btn-note">${text}</span>`;
  const part = 'Part of this call is missing from the recording.', side = 'One side&#39;s sound isn&#39;t in this recording.';
  assert.equal(page('interrupted', crash), note(part));
  assert.equal(page('missing_audio_sources', crash), note(`${part} ${side}`));
  assert.equal(page('missing_audio_sources', []), note(side));
  assert.equal(page('interrupted', []), note('It stopped early, so the end of the call may be missing.'));
  assert.equal(page(null, []), '', 'a whole recording has no note');
});

test('a video that stopped partway while the sound ran on: no page says that the end of the call is missing', () => {
  const notice = (sec, message, recording) => ({ t: 'notice', ts: at(sec), message, recording });
  const crash = [notice(60, MIX.CAPTURE_DOWN_NOTICE, 'live-1'), notice(62, MIX.CAPTURE_UP_NOTICE, 'live-2')];
  const link = 'https://console.videodb.io/player?url=p', player = 'https://player.videodb.io/watch?v=example', stream = 'https://play.videodb.io/v1/p.m3u8';
  const model = ({ url = link, recorded = true, source = 'file', extra = [] } = {}) => {
    const raw = meeting({ exported: false, extra });
    raw.info.screen = { recorded };
    raw.info.export = { status: 'ready', source, video_id: 'm-1', player_url: url, stream_url: stream, length_sec: 138, recording_id: 'live-2', partial: 'video_dropout' };
    return R.buildReview(raw, { now: at(500), platform: 'darwin' });
  };
  const published = given => R.renderSharedHtml(model(given), { streamUrl: stream });
  const dropout = 'The video stopped partway. The audio runs to the end.', early = 'It stopped early, so the end of the call may be missing.';
  assert.ok(published().includes(`</video></div><span class="btn-note">${dropout}</span>`), 'published, playing in the page');
  assert.ok(renderHeader(model(), { shared: true }).includes(`<span class="btn-note" data-player-early hidden>${dropout}</span>`), 'published, with a link');
  assert.ok(renderHeader(model()).includes(`Opens in the VideoDB player. ${dropout}</span>`), 'on this computer, with a link');
  assert.ok(renderHeader(model({ url: player })).includes(`<span class="btn-note">${dropout}</span>`), 'on this computer, with the player');
  assert.ok(published({ extra: crash }).includes(`<span class="btn-note">Part of this call is missing from the recording. ${dropout}</span>`), 'after a missing part');
  // Without a video of the screen the reason says nothing about the picture, as in the app.
  assert.ok(published({ recorded: false }).includes(`<span class="btn-note">${early}</span>`), 'sound only');
  assert.ok(published({ source: 'mix' }).includes(`<span class="btn-note">${early}</span>`), 'no video sent');
});

test('once the recording is a video in the account, the page offers to connect VideoDB to Claude and to ChatGPT; a test build names its own connector instead [CONN-02]', () => {
  const video = meeting({ exported: false });
  video.info.export = { status: 'ready', source: 'file', video_id: 'm-file-1', player_url: 'https://console.videodb.io/player?url=f', stream_url: 'https://s.example/f.m3u8', length_sec: 200 };
  const real = R.buildReview(video, { now: at(300), servers: SERVER_SETS.production });
  assert.deepEqual(real.connect, {
    links: [
      { id: 'claude', label: 'Connect VideoDB to Claude', href: 'https://claude.ai/directory/videodb' },
      { id: 'chatgpt', label: 'Connect VideoDB to ChatGPT', href: 'https://chatgpt.com/plugins/videodb' },
    ],
    note: 'This recording is in your VideoDB account. With VideoDB connected, Claude and ChatGPT find it in any chat, with all your other recordings.',
    account: 'Use the account you signed in to Call.md with.',
  });
  const html = renderFixture(real);
  // One Connect button under Ask, its menu with the two pages and the account to use.
  const card = (html.match(/<section class="connect-card"[\s\S]*?<\/section>/) || [''])[0];
  assert.match(card, /<h2 class="cc-title" id="connect-h">Find all your recordings in Claude and ChatGPT<\/h2><p class="cc-sub">This recording is in your VideoDB account\./);
  assert.match(card, /<button class="split-btn" type="button" popovertarget="connect-menu"><span class="sb-label">Connect<\/span>/);
  assert.deepEqual([...card.matchAll(/<a class="cc-item" href="([^"]*)" target="_blank" rel="noopener noreferrer">/g)].map((m) => m[1]), ['https://claude.ai/directory/videodb', 'https://chatgpt.com/plugins/videodb']);
  assert.match(card, /Connect VideoDB to Claude[\s\S]*Connect VideoDB to ChatGPT[\s\S]*<p class="cc-note">Use the account you signed in to Call\.md with\.<\/p>/);
  assert.ok(html.indexOf('class="ask-card"') < html.indexOf('class="connect-card"') && html.indexOf('class="player"') < html.indexOf('class="ask-card"'), 'Ask, then Connect, under the recording');
  onlyOwnScript(html);

  // A run against other servers: its recordings are there, which those pages do not reach.
  const dev = R.buildReview(video, { now: at(300), servers: OTHER_SERVERS });
  assert.deepEqual(dev.connect.links, []);
  const devHtml = renderFixture(dev);
  assert.match(devHtml, /<p class="cc-sub">To find this recording in Claude, add a custom connector there with the address https:\/\/mcp\.dev\.example\/mcp<\/p><\/div><\/section>/);
  assert.doesNotMatch(devHtml, /<button class="split-btn"/, 'nothing to pick from: no menu');
  assert.doesNotMatch(devHtml, /Test build/);
  assert.doesNotMatch(devHtml, /claude\.ai\/directory|chatgpt\.com\/plugins/);

  // Nothing is offered before there is a video in the account: a link that waits, a mix not saved yet, a recording that failed.
  const mix = meeting({ exported: false });
  mix.info.export = { status: 'ready', source: 'mix', player_url: 'https://console.videodb.io/player?url=mix', stream_url: 'https://s.example/mix.m3u8', length_sec: 200, tracks: [] };
  const failed = meeting({ exported: false });
  failed.info.export = { status: 'failed', reason: 'timeout' };
  for (const raw of [meeting({ exported: false }), meeting(), mix, failed]) {
    const m = R.buildReview(raw, { now: at(300), servers: SERVER_SETS.production });
    assert.equal(m.connect, null);
    assert.doesNotMatch(renderFixture(m), /class="connect-card"/);
  }
  // A mix that was saved as a video is one too.
  mix.info.export.video_id = 'm-mix-1';
  assert.deepEqual(R.buildReview(mix, { now: at(300), servers: SERVER_SETS.production }).connect.links.map((l) => l.id), ['claude', 'chatgpt']);
});

test("the call's page has Call.md's look: the window's warm greys, light and dark, Figtree written into the page, Lucide icons, one orange, and nothing loaded from the network", () => {
  const html = renderFixture(R.buildReview(meeting(), { now: at(300) }));
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  // Light and dark carry the app window's greys (ui/theme.css): its paper, fill and ink, and its dark text greys.
  const theme = fs.readFileSync(path.join(__dirname, '..', 'ui', 'theme.css'), 'utf8');
  const win = (name, dark) => {
    const block = dark ? theme.slice(0, theme.indexOf('@media (prefers-color-scheme: light)')) : theme.slice(theme.indexOf('@media (prefers-color-scheme: light)'));
    return new RegExp(`--win-${name}: (#[0-9a-f]{6})`).exec(block)[1];
  };
  assert.match(css, new RegExp(`:root \\{\\s*color-scheme: light;[^}]*--chrome: ${win('fill')};[^}]*--surface: ${win('bg')};[^}]*--ink: ${win('text')};`));
  const dark = /:root:has\(#theme-dark:checked\) \{ color-scheme: dark;([^}]*)\}/.exec(css)[1];
  assert.ok(dark.includes(`--ink-2: ${win('muted', true)};`) && dark.includes(`--muted: ${win('faint', true)};`) && dark.includes(`--grid: ${win('grid', true)};`));
  // Dark follows the computer unless Light is picked, and Dark from the menu wins over a light computer: one set of colours for both.
  assert.ok(css.includes(`@media (prefers-color-scheme: dark) { :root:not(:has(#theme-light:checked)) { color-scheme: dark;${dark}} }`));
  // One orange for You and the brand; no blue, green or amber.
  assert.match(css, /--brand: #ff4f12;[^}]*--you: #ff4f12;/);
  const rules = css.replace(/data:[^)"']+/g, '');
  for (const old of ['#2a78d6', '#1baf7a', '#eda100', '#ffb340', '#ff3b30']) assert.equal(rules.toLowerCase().includes(old), false, old);
  // Figtree only, from the file the app ships, inside the page: a page opened from its folder cannot load a font file.
  assert.equal(/Avenir|'Inter'|'Geist|"Inter"|"Geist/.test(rules), false);
  const font = fs.readFileSync(path.join(__dirname, '..', 'ui', 'fonts', 'FigtreeVariable.woff2')).toString('base64');
  assert.ok(css.includes(`@font-face { font-family: "Figtree"; src: url(data:font/woff2;base64,${font}) format("woff2");`));
  assert.match(css, /--sans: "Figtree", /);
  assert.match(html, /font-src data:; img-src data:;/);
  // Buttons: 40 px, 8 px corners, sentence case.
  assert.match(css, /\.btn \{[^}]*height: 40px;[^}]*border-radius: 8px;/);
  assert.equal(/\.btn \{[^}]*uppercase/.test(css), false);
  // Icons are Lucide line icons in the text's colour; no text symbols stand in for them.
  assert.match(css, /\.ic \{ fill: none; stroke: currentColor; stroke-width: 1\.7; stroke-linecap: round; stroke-linejoin: round; \}/);
  assert.equal(/[▸▶☐☑✓]/.test(html), false);
  // The Call.md wordmark is drawn in the page, in the text's colour, from the file the app ships.
  const mark = fs.readFileSync(path.join(__dirname, '..', 'ui', 'callmd-wordmark.svg'), 'utf8').trim();
  assert.ok(html.includes(mark.replace('<svg ', '<svg class="wordmark" aria-hidden="true" focusable="false" ')));
  // The only things the page loads are written into it: no stylesheet, file or image from anywhere, and its own script only.
  assert.equal(/@import|<link|<img/i.test(html), false);
  assert.doesNotMatch(html, /<script[^>]*\bsrc=/i);
  assert.deepEqual([...new Set([...html.matchAll(/url\(\s*"?([a-z]+):/gi)].map((m) => m[1]))], ['data']);
  // Nothing is forced: no !important anywhere.
  assert.equal(css.includes('!important'), false);
});

test('a ready recording plays on the page: VideoDB player links become an embedded player, the page stops reloading, other links keep the button', () => {
  const R2 = require('../lib/review.js');
  const html = (url, servers = SERVER_SETS.production) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-embed-'));
    fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ meeting_id: 'm', title: 'Weekly sync', status: 'complete', started_at: new Date(Date.now() - 120_000).toISOString(), ended_at: new Date().toISOString(), export: { status: 'ready', source: 'file', video_id: 'm-1', player_url: url, stream_url: 'https://s.example/v.m3u8', length_sec: 60 } }));
    fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
    return renderFixture(R2.buildReview(R2.loadMeeting(dir), { servers }));
  };
  const page = html('https://player.videodb.io/watch?v=EXAMPLE_vid');
  assert.match(page, /<div class="player"><p class="player-msg" id="player-msg" role="status"><\/p><iframe src="https:\/\/player\.videodb\.io\/embed\?v=EXAMPLE_vid"/);
  // The page's content policy allows VideoDB's player in a frame and no other site.
  assert.match(page, /frame-src https:\/\/player\.videodb\.io; /);
  assert.deepEqual(R2.playerHosts(SERVER_SETS.production), ['player.videodb.io']);
  // A link to any other player is a button on a page written on the real servers, never a frame.
  const elsewhere = html('https://player.dev.example/watch?v=EXAMPLE_vid');
  assert.doesNotMatch(elsewhere, /<iframe/);
  assert.doesNotMatch(elsewhere, /frame-src[^;]*example/);
  assert.match(elsewhere, /Watch the recording|Listen to the recording/);
  // A development run against other servers: the page it writes allows that set's player too, and embeds it.
  const devPage = html('https://player.dev.example/watch?v=EXAMPLE_vid', OTHER_SERVERS);
  assert.match(devPage, /<div class="player"><p class="player-msg" id="player-msg" role="status"><\/p><iframe src="https:\/\/player\.dev\.example\/embed\?v=EXAMPLE_vid"/);
  assert.match(devPage, /frame-src https:\/\/player\.videodb\.io https:\/\/player\.dev\.example; /);
  assert.deepEqual(R2.playerHosts(OTHER_SERVERS), ['player.videodb.io', 'player.dev.example']);
  assert.doesNotMatch(html('https://player.other.example/watch?v=EXAMPLE_vid', OTHER_SERVERS), /<iframe/, 'and no third site');
  assert.equal(R2.embedUrl('https://player.dev.example/watch?v=EXAMPLE_vid', SERVER_SETS.production), null);
  assert.equal(R2.embedUrl('https://player.dev.example/watch?v=EXAMPLE_vid', OTHER_SERVERS), 'https://player.dev.example/embed?v=EXAMPLE_vid');
  assert.doesNotMatch(page, /http-equiv="refresh"/, 'a reload would stop the recording mid-play');
  const other = html('https://console.videodb.io/player?url=https://s.example/v.m3u8');
  assert.doesNotMatch(other, /<iframe/);
  assert.match(other, /Watch the recording|Listen to the recording/);
  assert.doesNotMatch(html('javascript:alert(1)'), /<iframe/);
  // Copy link copies the recording's player link, only one the app window's Copy link would give out too.
  const copy = (h) => (/<button class="btn btn-ask top-open" type="button" data-copy="([^"]*)" aria-describedby="copy-tip">/.exec(h) || [])[1] || null;
  assert.equal(copy(page), 'https://player.videodb.io/watch?v=EXAMPLE_vid');
  assert.equal(copy(other), 'https://console.videodb.io/player?url=https://s.example/v.m3u8');
  assert.equal(copy(devPage), 'https://player.dev.example/watch?v=EXAMPLE_vid');
  for (const bad of [elsewhere, html('javascript:alert(1)'), html('https://user:pw@player.videodb.io/watch?v=EXAMPLE_vid')]) {
    assert.equal(copy(bad), null, 'no link to copy: no button');
  }
});

test('coaching needs some of you: 45 s of speech in all and 20 s of yours; a call you only listened to has no coach take', () => {
  assert.equal(R.coachable({ me: 20, them: 25 }), true);
  assert.equal(R.coachable({ me: 0, them: 600 }), false, 'a webinar you listened to');
  assert.equal(R.coachable({ me: 19, them: 600 }), false);
  assert.equal(R.coachable({ me: 40, them: 0 }), false, 'too little in all');
});

test('with speaker names, the page has a lane per person, splits who talked, and names transcript lines; transcript.md too', () => {
  const t0 = Date.parse('2026-11-26T10:00:00Z');
  const line = (src, who, text, s, e) => ({ t: 'transcript', ts: t0 + e * 1000, src, ...(who ? { who } : {}), text, start: t0 + s * 1000, end: t0 + e * 1000 });
  const events = [
    { t: 'started', ts: t0, started_at: new Date(t0).toISOString() },
    line('me', null, 'Shall we start?', 1, 4),
    line('them', '1A', 'Sure, the budget is almost ready.', 5, 11),
    line('them', '1B', 'Friday works for us.', 12, 15),
    line('them', '2A', 'Back again, I can do Thursday.', 40, 44),
    { t: 'speaker', ts: t0, who: '1A', name: 'Priya', by: 'ai', quote: 'x' },
    { t: 'speaker', ts: t0, who: '2A', name: 'Priya', by: 'you' },
    { t: 'ended', ts: t0 + 60000, duration_sec: 60 },
  ];
  const model = R.buildReview({ info: { title: 'Budget sync', started_at: new Date(t0).toISOString(), duration_sec: 60, status: 'done' }, events });
  assert.deepEqual(model.people.map((p) => [p.label, Math.round(p.sec)]), [['Priya', 10], ['Speaker B', 3]], 'Priya before and after a pause is one person');
  const html = R.renderSharedHtml(model);
  assert.match(html, /<span class="lane-name" title="Priya">Priya<\/span>/);
  assert.match(html, /<span class="lane-name" title="Speaker B">Speaker B<\/span>/);
  assert.doesNotMatch(html, /<span class="lane-name">Them<\/span>/);
  assert.match(html, /class="turn them s0"/);
  assert.match(html, /Priya 62% · Speaker B 19%/);
  assert.match(html, /<i class="key key-them s1"><\/i>Speaker B<\/span>/);
  const md = T.renderTranscriptMarkdown({ title: 'Budget sync', startedAt: t0, durationSec: 60 }, T.segmentsFrom(events, t0));
  assert.match(md, /\*\*\[00:05\] Priya:\*\* Sure, the budget is almost ready\./);
  assert.match(md, /\*\*\[00:12\] Speaker B:\*\* Friday works for us\./);
  // A call without labels reads as before.
  const plain = R.renderSharedHtml(R.buildReview({ info: { title: 'x', started_at: new Date(t0).toISOString(), status: 'done' }, events: events.filter((e) => e.t !== 'speaker').map(({ who, ...e }) => e) }));
  assert.match(plain, /<span class="lane-name">Them<\/span>/);
});

test('a pending summary refreshes a portable review until it arrives or times out', () => {
  const raw = meeting({ exported: false });
  raw.info.capture_session_id = null;
  raw.summaryData = { status: 'pending', at: at(201) };
  const m = R.buildReview(raw, { now: at(300) });
  assert.equal(m.pending.summary, true);
  assert.equal(m.refresh, true);
  assert.match(renderFixture(m), /Writing summary…/);
  const late = R.buildReview(raw, { now: at(900) });
  assert.equal(late.pending.summary, false);
  assert.equal(late.refresh, false);
  assert.match(renderFixture(late), /Open this call in Call.md to finish it/);
});

test('an edited summary keeps its text and discards stale structured references', () => {
  const S = require('../lib/summary-ai');
  const raw = meeting();
  raw.summary = '# Call\n\n## Overview\n\nOriginal summary with enough words.';
  raw.summaryData = { status: 'ready', summary: { overview: [{ text: 'Original', at: 2, quote: 'Hello' }] }, markdown_hash: S.summaryBodyHash(raw.summary) };
  assert.ok(R.buildReview(raw).summaryDetails);
  raw.summary = raw.summary.replace('Original summary', 'My edited summary');
  const m = R.buildReview(raw);
  assert.equal(m.summaryDetails, null);
  assert.match(m.summary, /My edited summary/);
  raw.summaryData = { status: 'pending', at: at(201) };
  assert.equal(R.buildReview(raw, { now: at(300) }).pending.summary, false);
});

test('a saved summary without the canonical headings is still visible', () => {
  const raw = meeting();
  raw.summary = 'My own notes, without generated headings.';
  raw.summaryData = { status: 'skipped', reason: 'existing' };
  const m = R.buildReview(raw);
  assert.equal(m.summary, raw.summary);
  assert.match(R.renderSharedHtml(m), /My own notes, without generated headings/);
});

test('pinned moments come from the call’s pin events, at their place in the recording, with who said them; an unpin takes one back', () => {
  const extra = [
    { t: 'transcript', ts: at(31), src: 'them', who: 'p1', text: 'How much does it cost?', start: at(25), end: at(30) },
    { t: 'speaker', who: 'p1', name: 'Priya', by: 'you' },
    { t: 'pin', ts: at(32), at_sec: 30, src: 'them', who: 'p1', text: 'How much does it cost?' },
    { t: 'pin', ts: at(60), at_sec: 58.4, src: 'me', text: '  Before pricing\nlet me show you  ' },
    { t: 'pin', ts: at(61), at_sec: 59, src: 'them', who: 'zz', text: 'Someone unnamed.' },
    { t: 'pin', ts: at(62), at_sec: 62, src: 'them', text: 'Taken back.' },
    { t: 'unpin', ts: at(63), at_sec: 62, src: 'them', text: 'Taken back.' },
    { t: 'unpin', ts: at(64), at_sec: 5, src: 'me', text: 'Never pinned.' },
    { t: 'pin', ts: at(65), at_sec: -1, src: 'me', text: 'Bad time' },
    { t: 'pin', ts: at(66), at_sec: 70, src: 'me', text: '   ' },
    { t: 'pin', ts: at(67), at_sec: 5000, src: 'me', text: 'Past the end' },
    { t: 'pin', ts: at(68), at_sec: 202, src: 'me', text: 'At the end' },
  ];
  const m = R.buildReview(meeting({ extra }), { now: at(300) });
  assert.deepEqual(m.pins, [
    { at: 30, src: 'them', name: 'Priya', text: 'How much does it cost?' },
    { at: 58.4, src: 'me', name: 'You', text: 'Before pricing let me show you' },
    { at: 59, src: 'them', name: 'Them', text: 'Someone unnamed.' },
    { at: m.spanSec, src: 'me', name: 'You', text: 'At the end' },
  ]);
  assert.deepEqual(R.buildReview(meeting(), { now: at(300) }).pins, [], 'a call with no pins has none');
});

test('the tab bar has a tab for each section the page shows, in the page’s order, and follows the scroll from the page’s script', () => {
  const P = require('../lib/review-page');
  const full = R.buildReview({ ...meeting(), summary: '# Pricing call\n\n## Overview\n\nWe went through the price and agreed a pilot.\n' }, { now: at(300) });
  assert.deepEqual(P.sectionsOf(full).map((s) => [s.id, s.label]), [['summary', 'Summary'], ['coach', 'Coach'], ['moments', 'Moments'], ['numbers', 'Numbers'], ['who', 'Who spoke when'], ['transcript', 'Transcript']]);
  const html = R.renderSharedHtml(full);
  const nav = /<nav class="jump" aria-label="On this page"><div class="jump-track"><ul>(.*?)<\/ul><\/div><\/nav>/.exec(html)[1];
  assert.deepEqual([...nav.matchAll(/href="#([a-z]+)"/g)].map((m) => m[1]), ['summary', 'coach', 'moments', 'numbers', 'who', 'transcript']);
  assert.ok(nav.startsWith('<li><a href="#summary" aria-current="true">Summary</a></li>'));
  assert.ok(html.includes('<a href="#top">Back to top ↑</a>'));
  assert.equal(P.jumpNav([]), '');
  // Every tab leads to a section on the page, and the sections come in the tabs' order.
  const where = ['top', 'summary', 'coach', 'moments', 'numbers', 'who', 'transcript'].map((id) => html.indexOf(` id="${id}"`));
  assert.ok(where.every((n, i) => n > 0 && (i === 0 || n > where[i - 1])), where.join(' '));
  // A call with no speech and no summary: no numbers, timeline, moments or transcript, so no tabs for them.
  const quiet = R.buildReview(bare({ events: [] }), { now: at(400) });
  assert.deepEqual(P.sectionsOf(quiet).map((s) => s.id), ['coach']);
  // A tab's name is the page's own words, escaped all the same.
  assert.equal(P.jumpNav([{ id: 'x', label: '<b>' }]), '<nav class="jump" aria-label="On this page"><div class="jump-track"><ul><li><a href="#x" aria-current="true">&lt;b&gt;</a></li></ul></div></nav>');
  // The bar sticks under the app bar; the script raises the tab of the section being read.
  assert.match(html, /\.jump \{ position: sticky; top: 56px;/);
  assert.match(require('../lib/review-page/script').SCRIPT, /function tabSpy\(\)/);
});

test('the sections: the summary first and warm, the coach on cards, moments with the pinned ones, numbers, the timeline, and the transcript closed with Copy', () => {
  const extra = [
    { t: 'pin', ts: at(33), at_sec: 30, src: 'them', text: 'How much <b>does</b> it cost?' },
    { t: 'pin', ts: at(61), at_sec: 58, src: 'me', text: 'Before pricing' },
  ];
  const raw = { ...meeting({ extra }), summary: '# Pricing call\n\n## Overview\n\nWe agreed a pilot.\n\n## Action items\n\n- [ ] Send the proposal\n- [x] Book the demo\n' };
  const html = R.renderSharedHtml(R.buildReview(raw, { now: at(300) }));
  assert.match(html, /<section class="summary box box-key" id="summary" aria-labelledby="summary-h"><div class="box-head"><span class="box-icon" aria-hidden="true"><svg class="ic"[^>]*>.*?<\/svg><\/span><h2 id="summary-h">Summary<\/h2><\/div><div class="sum-card"><div class="md">/);
  // Action items show as summary.md has them, ticked or not; ticking stays in the Call.md window (actions.json).
  assert.match(html, /<li class="todo" dir="auto">Send the proposal<\/li><li class="done" dir="auto">Book the demo<\/li>/);
  assert.match(html, /<section class="coach box box-soft" id="coach"[^>]*>.*?<div class="coach-card coach-overview"><p class="coach-headline" dir="auto">/s);
  assert.match(html, /<div class="coach-cols"><div class="coach-card"><h3>What went well<\/h3>|<div class="coach-cols"><div class="coach-card"><h3>What to work on<\/h3>/);
  // Times beside the coach's points read as quiet text: the browser page can't move the player to them.
  assert.match(html, /<span class="at">\d+:\d\d<\/span>/);
  assert.doesNotMatch(html, /<(a|button)[^>]*class="at"/);
  // The pinned moments are among the moments, in the recording's order, their words escaped.
  const moments = /<section class="moments box box-soft" id="moments"[\s\S]*?<\/section>/.exec(html)[0];
  assert.match(moments, /<span class="m-at">0:30<\/span><div class="m-body"><p class="m-title" dir="auto">Pinned · Them<\/p><p class="m-note" dir="auto">“How much &lt;b&gt;does&lt;\/b&gt; it cost\?”<\/p>/);
  assert.ok(moments.indexOf('Pinned · Them') < moments.indexOf('Pinned · You') && moments.indexOf('Pinned · You') < moments.indexOf('Coach tip during the call'));
  // Numbers: four tiles in the design's words, and the coach's tips as a fifth when there were any.
  const labels = [...html.matchAll(/<p class="tile-label">([^<]+)<\/p>/g)].map((m) => m[1]);
  assert.deepEqual(labels, ['You talked', 'Your questions', 'Longest stretch', 'Your pace', 'Coach tips']);
  const tipless = R.renderSharedHtml(R.buildReview({ ...meeting(), events: meeting().events.filter((e) => e.t !== 'nudge') }, { now: at(300) }));
  assert.equal((tipless.match(/<p class="tile-label">/g) || []).length, 4);
  assert.match(html, /<section class="numbers box box-soft" id="numbers" aria-labelledby="numbers-h">.*?<div class="tiles">.*?<div class="charts"><figure class="chart"/s);
  // The charts are pictures; their numbers are in the tables under them.
  assert.equal((html.match(/<div class="plot" aria-hidden="true">/g) || []).length, 2);
  assert.match(html, /<summary>Show as a table<span class="sr-only"> \(the chart’s numbers\)<\/span><\/summary>/);
  // The timeline: lanes name You and Them, so the legend keys only the marks.
  const tape = /<section class="tape-wrap box box-soft" id="who"[\s\S]*?<\/section>/.exec(html)[0];
  assert.match(tape, /<ul class="legend"><li><i class="key key-coach"><\/i>Coach tip<\/li><li><i class="key key-alert"><\/i>Live-agent alert<\/li><\/ul>/);
  assert.match(tape, /<i class="tz" style="left:calc\([\d.]+% - 4px\);width:calc\([\d.]+% \+ 8px\)"><\/i><span class="turn me"/);
  // The transcript is closed until Show, with Copy transcript outside the part that opens it, and a way to its end.
  const tr = /<section class="transcript box box-soft" id="transcript"[\s\S]*?<\/section>/.exec(html)[0];
  assert.match(tr, /^<section[^>]*><button class="tr-copy" type="button" aria-label="Copy the transcript">[\s\S]*?<\/button><span class="sr-only" id="tr-copy-status" role="status"><\/span><details><summary>/);
  assert.match(tr, /<h2 id="tr-h">Transcript<\/h2><span class="count">5 lines<\/span><span class="tr-toggle" aria-hidden="true"><span class="if-closed">Show<\/span><span class="if-open">Hide<\/span><\/span><\/summary>/);
  assert.match(tr, /<a class="tr-bottom" href="#tr-end" aria-label="Go to the end of the transcript">/);
  assert.doesNotMatch(tr, /<details open/);
});

test('too little of you to coach: the coach section says so in one line, and keeps its tab', () => {
  const raw = meeting({ lines: [line('them', 2, 80, 'A long talk from their side about the plan for the quarter and the budget.'), line('me', 81, 84, 'Okay.')] });
  const m = R.buildReview(raw, { now: at(300) });
  const html = R.renderSharedHtml(m);
  assert.match(html, /<section class="coach box box-soft" id="coach" aria-labelledby="coach-h">.*?<p class="coach-none">No coach&#39;s take: you spoke too little in this call for one\.<\/p><\/section>/s);
  assert.match(html, /<a href="#coach" aria-current="true">Coach<\/a>/);
});

test('the shared page escapes call text and plays HLS without local actions or a local content policy', () => {
  const raw = meeting({ lines: [line('them', 2, 12, '<script>transcript</script>')] });
  raw.info.title = '<script>title</script>';
  raw.info.attendees = ['<script>name</script>'];
  raw.info.export.video_id = 'video-123';
  raw.summary = '## Overview\n**<script>summary</script>**';
  const model = R.buildReview(raw, { now: at(300), claudeApp: true });
  model.refresh = true;
  const html = R.renderSharedHtml(model, { streamUrl: 'https://stream.example/a.m3u8?a=1&b=2' });
  for (const word of ['title', 'summary', 'transcript']) {
    assert.ok(html.includes(`&lt;script&gt;${word}&lt;/script&gt;`), word);
  }
  assert.ok(!html.includes('name&lt;/script&gt;') && !html.includes('name</script>'), 'an invitee is never on the shared page at all');
  assert.equal(html.match(/<script>/g).length, 1);
  assert.ok(/<video controls[^>]*data-src="https:\/\/stream.example\/a.m3u8\?a=1&amp;b=2"/.test(html));
  assert.ok(html.includes('new window.Hls()') && html.includes('video.src = src'));
  assert.ok(!/http-equiv|Content-Security-Policy|<iframe|Ask about|claude:|chatgpt.com|href="(?:file:|[^"]+\.md")|data-copy=/.test(html));
  assert.ok(!R.renderSharedHtml(model, { streamUrl: 'javascript:alert(1)' }).includes('<video'));
  const local = renderFixture(model);
  assert.ok(local.includes('Content-Security-Policy') && local.includes('http-equiv="refresh"') && local.includes('href="transcript.md"'));
});


test('console reload waits for playback, expires and disappears when both notes arrive', () => {
  const model = R.buildReview(meeting(), { now: at(300) });
  const render = pending => R.renderSharedHtml({ ...model, pending });
  assert.doesNotMatch(render({ video: true }), /location.reload/);
  for (const pending of [{ summary: true }, { coach: true }, { summary: true, coach: true }]) {
    const html = render(pending);
    const script = html.match(/[(]function refreshPending[\s\S]*?(?=<\/script>)/)[0];
    let now = model.generatedAt, tick, reloads = 0, stopped = false;
    const video = { paused: false };
    const window = {};
    window.parent = window;
    require('node:vm').runInNewContext(script, {
      window,
      Date: { now: () => now }, scrollY: 0, document: { querySelector: selector => selector === 'video' ? video : null }, location: { reload: () => reloads++ },
      setInterval: (fn, ms) => { assert.equal(ms, 20000); tick = fn; },
      clearInterval: () => { stopped = true; },
    });
    tick();
    assert.equal(reloads, 0);
    video.paused = true;
    tick();
    assert.equal(reloads, 1);
    const messages = [];
    window.parent = { postMessage: message => messages.push(message.kind) };
    tick();
    assert.deepEqual(messages, ['artifact:refresh']);
    assert.equal(reloads, 1, 'srcdoc asks the console to refetch instead of reloading stale HTML');
    now += 900000;
    tick();
    assert.equal(stopped, true);
    assert.equal(reloads, 1);
  }
});

test('the waiting page refreshes with only the escaped header and one status, even when notes exist', () => {
  const raw = meeting({ lines: [line('them', 2, 12, 'private transcript')] });
  raw.info.title = '<script>title</script>';
  raw.summary = '## Overview\nprivate notes';
  for (const uploaded of [false, true]) {
    raw.info.export = { status: 'pending', stage: 'delivering', delivery: { uploaded, percent: 54 } };
    const html = R.renderSharedHtml(R.buildReview(raw), { streamUrl: 'https://stream.example/early.m3u8' });
    assert.match(html, /&lt;script&gt;title&lt;\/script&gt;/);
    assert.match(html, uploaded ? /Processing your recording…/ : /Getting your recording ready…/);
    assert.match(html, /location.reload/);
    assert.ok(html.includes("window.parent.postMessage({ kind: 'artifact:refresh' }"));
    assert.doesNotMatch(html, /<script>title|<video|<iframe|window.Hls|early.m3u8|<nav|<section|private transcript|private notes|54%/);
  }
  raw.info.export = { status: 'failed' };
  const failed = R.renderSharedHtml(R.buildReview(raw));
  assert.match(failed, /The recording could not be prepared/);
  assert.doesNotMatch(failed, /location.reload|<video|private transcript/);
});

test('a placeholder summary.md saved with Windows line ends or a byte-order mark is still a placeholder, never a ready summary', () => {
  const md = require('../lib/export-md');
  const placeholder = md.renderSummaryMarkdown({ title: 'Pricing', startedAt: T0, durationSec: 60 });
  for (const [label, summary] of [['as written', placeholder], ['Windows line ends', placeholder.replace(/\n/g, '\r\n')], ['a byte-order mark and Windows line ends', '\uFEFF' + placeholder.replace(/\n/g, '\r\n')]]) {
    const model = R.buildReview({ ...meeting(), summary }, { now: at(300) });
    assert.equal(model.summary, null, label);
    assert.notEqual(model.summaryStatus, 'ready', label);
    assert.doesNotMatch(R.renderSharedHtml(model), /Not written yet/, `${label}: the page never shows the placeholder`);
  }
});

test('the call page names its copy: Copy recording link, a tip saying anyone with it can play the recording, and the confirmation', () => {
  const html = renderFixture(R.buildReview(meeting(), { now: at(300) }));
  assert.match(html, /<button class="btn btn-ask top-open" type="button" data-copy="[^"]+" aria-describedby="copy-tip">.*?<span class="lbl-copy">Copy recording link<\/span>/);
  assert.match(html, /<span class="tip tip-r copy-tip" id="copy-tip" role="tooltip">Anyone with this link can play the recording<\/span>/);
  assert.match(html, /'done', 'Recording link copied'/);
  assert.doesNotMatch(html, />Copy link</);
});

test('in VideoDB\'s frame, a refresh keeps the reader\'s place without touching history, and never skips the refresh', () => {
  const vm = require('node:vm');
  const raw = meeting({ lines: [line('them', 2, 12, 'Hello')] });
  raw.info.export = { status: 'pending' };
  const model = R.buildReview(raw, { now: at(300) });
  model.pending.summary = true;
  const html = R.renderSharedHtml({ ...R.buildReview(meeting({ lines: [line('them', 2, 12, 'Hello')] }), { now: at(300) }), pending: { summary: true } }, { streamUrl: 'https://stream.example/a.m3u8' });
  const script = html.match(/[(]function refreshPending[\s\S]*?(?=<\/script>)/)[0];
  const run = ({ nameThrows = false } = {}) => {
    let tick;
    const posted = [];
    const section = { id: 'summary', getBoundingClientRect: () => ({ top: 40 }) };
    const transcript = { id: 'transcript', getBoundingClientRect: () => ({ top: 900 }) };
    const win = { parent: { postMessage: (m) => posted.push(m.kind) } };
    let name = '';
    Object.defineProperty(win, 'name', { get: () => name, set: (v) => { if (nameThrows && v) throw new Error('denied'); name = v; } });
    const history = {};
    Object.defineProperty(history, 'scrollRestoration', { get: () => { throw new Error('history is not read in a frame'); } });
    vm.runInNewContext(script, {
      window: win, history, scrollY: 640, innerHeight: 600,
      Date: { now: () => model.generatedAt },
      document: {
        querySelector: (s) => (s === '#transcript details' ? { open: true } : null),
        querySelectorAll: () => [section],
        getElementById: (id) => (id === 'transcript' ? transcript : null),
      },
      location: { reload: () => posted.push('reload') },
      setInterval: (fn) => { tick = fn; }, clearInterval() {}, JSON,
    });
    tick();
    return { posted, name };
  };
  const saved = run();
  assert.deepEqual(saved.posted, ['artifact:refresh'], 'asks the console for the next version');
  const place = JSON.parse(saved.name.slice('call-position:'.length));
  assert.deepEqual(place, { open: true, y: 640, id: 'summary', top: 40 }, 'the place, and nothing read from history');
  assert.deepEqual(run({ nameThrows: true }).posted, ['artifact:refresh'], 'saving the place failed: the refresh still goes');
  // A host that denies every write, the empty one too, at the top of the page and scrolled.
  for (const y of [0, 640]) {
    let tick;
    const posted = [];
    const win = { parent: { postMessage: (m) => posted.push(m.kind) } };
    Object.defineProperty(win, 'name', { get: () => { throw new Error('denied'); }, set: () => { throw new Error('denied'); } });
    vm.runInNewContext(script, {
      window: win, history: {}, scrollY: y, innerHeight: 600, Date: { now: () => model.generatedAt }, JSON,
      document: { querySelector: () => null, querySelectorAll: () => [{ id: 'summary', getBoundingClientRect: () => ({ top: 40 }) }], getElementById: () => null },
      location: { reload: () => posted.push('reload') }, setInterval: (fn) => { tick = fn; }, clearInterval() {},
    });
    tick();
    assert.deepEqual(posted, ['artifact:refresh'], `scrollY ${y}, every name write denied: the refresh still goes`);
  }

  // The next version restores it: by the section when its offset is known, else by the saved scroll.
  const restoreSrc = require('../lib/review-page/script').SHARED_SCRIPT.match(/[(]function restoreReadingPosition\(\) \{[\s\S]*?\n\}[)][(][)];/)[0];
  const calls = [];
  const ctx = (stored, sectionTop) => {
    const win = { parent: {}, name: 'call-position:' + JSON.stringify(stored), addEventListener() {}, scrollTo: (o) => calls.push(o.top) };
    const details = { open: false };
    vm.runInNewContext(restoreSrc, {
      window: win, scrollY: 100, JSON, Number,
      history: { get state() { throw new Error('history is not read in a frame'); } },
      document: { querySelector: (s) => (s === '#transcript details' ? details : null), getElementById: (id) => (id === 'summary' ? { getBoundingClientRect: () => ({ top: sectionTop }) } : null) },
    });
    return { details, name: win.name };
  };
  const one = ctx({ open: true, y: 640, id: 'summary', top: 40 }, 300);
  assert.deepEqual(calls.splice(0), [360], 'by the section: scrollY + its top now - its top then');
  assert.equal(one.details.open, true, 'the transcript open again');
  assert.equal(one.name, '', 'the place is used once');
  ctx({ open: false, y: 640, id: 'summary' }, 300);
  assert.deepEqual(calls.splice(0), [640], 'no saved offset: the saved scroll, never NaN');
  ctx({ open: false, y: 640, id: 'summary', top: null }, 300);
  assert.deepEqual(calls.splice(0), [640]);
  // Denied: reading the name restores nothing and throws nothing; clearing it still restores.
  const denied = (get, set) => {
    const win = { parent: {}, addEventListener() {}, scrollTo: (o) => calls.push(o.top) };
    let name = 'call-position:' + JSON.stringify({ open: false, y: 640, id: 'summary', top: 40 });
    Object.defineProperty(win, 'name', { get: () => { if (get) throw new Error('denied'); return name; }, set: (v) => { if (set) throw new Error('denied'); name = v; } });
    vm.runInNewContext(restoreSrc, { window: win, scrollY: 100, JSON, Number, document: { querySelector: () => null, getElementById: () => ({ getBoundingClientRect: () => ({ top: 300 }) }) } });
  };
  assert.doesNotThrow(() => denied(true, false));
  assert.deepEqual(calls.splice(0), [], 'an unreadable name: nothing to restore');
  assert.doesNotThrow(() => denied(false, true));
  assert.deepEqual(calls.splice(0), [360], 'a name that cannot be cleared: the place is still restored');
});

test('the call page in VideoDB plays a stream, else links to a player Calls would open, else shows neither', () => {
  const page = (exp, streamUrl) => {
    const raw = meeting({ lines: [line('them', 2, 12, 'Hello')] });
    raw.info.export = { status: 'ready', length_sec: 200, ...exp };
    return R.renderSharedHtml(R.buildReview(raw, { now: at(300) }), { streamUrl });
  };
  const video = /<video controls playsinline preload="metadata" data-src=/;
  const link = /<a class="btn" href="([^"]+)" target="_blank" rel="noopener noreferrer" data-player="(watch|listen)" hidden>.*?<span>(Watch|Listen to) the recording<\/span><\/a><span class="btn-note" data-player-note hidden>Opens in the VideoDB player\.<\/span><p class="play-copy" id="play-copy" hidden>/;
  // A stream: the player, as before, with no link.
  const streamed = page({ player_url: 'https://player.videodb.io/watch?v=EXAMPLE_vid' }, 'https://stream.example/a.m3u8');
  assert.match(streamed, video);
  assert.doesNotMatch(streamed, link);
  // No stream, a player Calls opens: the link, in a new tab.
  for (const url of ['https://player.videodb.io/watch?v=EXAMPLE_vid', 'https://console.videodb.io/player?url=https%3A%2F%2Fs.example%2Fv.m3u8']) {
    const only = page({ player_url: url }, null);
    assert.doesNotMatch(only, video);
    const m = link.exec(only);
    assert.ok(m, url);
    assert.equal(m[1].replace(/&amp;/g, '&'), new URL(url).href);
  }
  // No stream and a player Calls would not open: neither.
  for (const url of ['https://evil.example/watch?v=x', 'http://player.videodb.io/watch?v=x', 'https://user:pw@player.videodb.io/watch?v=x', 'javascript:alert(1)', 'https://player.videodb.io/watch?v="x"']) {
    const none = page({ player_url: url }, null);
    assert.doesNotMatch(none, video, url);
    assert.doesNotMatch(none, /<a class="btn" href=/, url);
  }
  // Not ready yet: still the processing page, never the link.
  const raw = meeting({ lines: [line('them', 2, 12, 'Hello')] });
  raw.info.export = { status: 'pending', player_url: 'https://player.videodb.io/watch?v=EXAMPLE_vid' };
  assert.doesNotMatch(R.renderSharedHtml(R.buildReview(raw, { now: at(300) })), /<a class="btn" href=/);
});

test('one rule decides whether the page plays a stream itself: the page and the queue share it', () => {
  const P = require('../lib/player');
  const pages = fs.readFileSync(path.join(__dirname, '..', 'lib', 'pages.js'), 'utf8');
  const review = fs.readFileSync(path.join(__dirname, '..', 'lib', 'review.js'), 'utf8');
  assert.match(review, /renderSharedHtml: \(model, \{ streamUrl \} = \{\}\) => page\(\)\.renderSharedHtml\(\{ \.\.\.model, attendees: \[\] \}, pageStream\(streamUrl\)\)/);
  assert.match(pages, /const own = pageStream\(stream\);/);
  assert.doesNotMatch(pages, /validStream\(|safeUrl\(stream/, 'no second rule beside it');
  for (const [url, ok] of [['https://stream.example/a.m3u8', true], ['https://?missing-host', false], ['http://stream.example/a', false], ['https://s.example/a b', false], [null, false]]) assert.equal(Boolean(P.pageStream(url)), ok, String(url));
});

test('Indic text uses a local-only stack in the shared page and a Devanagari subset in the app', () => {
  const ui = path.join(__dirname, '..', 'ui');
  const html = renderFixture(R.buildReview(meeting(), { now: at(300) }));
  const local = fs.readFileSync(path.join(ui, 'fonts/indic-local.css'), 'utf8');
  assert.ok(html.includes(local));
  assert.doesNotMatch(local, /url\(|@import/);
  assert.match(html, /--sans: "Figtree", "Call.md Indic",/);
  assert.doesNotMatch(html, /Call\.md Devanagari|NotoSansDevanagari/);
  assert.equal((html.match(/data:font\/woff2/g) || []).length, 1);
  for (const script of ['0900', '0980', '0A00', '0A80', '0B00', '0B80', '0C00', '0C80', '0D00']) {
    assert.ok(local.includes('U+' + script + '-'), script);
  }
  for (const file of ['app.css', 'widget.html', 'card.html', 'settings.html', 'sidepanel.html']) {
    const css = fs.readFileSync(path.join(ui, file), 'utf8');
    assert.match(css, /--font: "?Figtree"?, "Call\.md Devanagari", "Call\.md Indic",/);
  }
});
