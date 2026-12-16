#!/usr/bin/env node
// Render call pages as VideoDB shows them, with a fake console and stream. No account, Electron or external requests.
// NODE_PATH=<a node_modules with playwright> node test/review-page-check.mjs
// Optional CALL_MD_SCREENSHOTS saves light and dark captures of each part of the page to that folder.
import '../recorder/test/temp.cjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
process.env.CALL_MD_ANALYTICS = '0';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const R = require(path.join(ROOT, 'recorder', 'lib', 'review'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-review-page-'));
const write = (file, value) => fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));

/** A made-up call written as Call.md keeps one: every name and line here is invented. */
function call(id, { ready }) {
  const dir = path.join(data, id);
  fs.mkdirSync(dir);
  const T0 = ready ? Date.parse('2026-12-08T15:00:00Z') : Date.now() - 15 * 60 * 1000;
  const at = (s) => T0 + s * 1000;
  const lines = [
    ['me', 'Thanks for making time. What would make this pilot a success for your team?'],
    ['A', 'Mostly fewer hours on notes. Our reps write everything up twice.'],
    ['me', 'That makes sense. Where do the notes end up today?'],
    ['B', 'In a shared doc, and then someone copies them into the tracker. How much would a team of twelve cost?'],
    ['me', 'For twelve seats it is the team plan, and the first month is free while you try it.'],
    ['A', 'Good. Can it handle calls in two languages?'],
    ['me', 'Yes, the transcript follows whichever language is spoken, line by line.'],
    ['B', 'And the summaries, who can see them? <img src=x onerror=alert(1)>'],
    ['me', 'Only the person who recorded the call, unless they share the link.'],
    ['A', 'Okay. I think we should try it with the support team first.'],
    ['me', 'Great. Next steps: I will send the pilot plan by Friday, and we meet again next Tuesday.'],
    ['B', 'Sounds good. I will book the room for the review.'],
  ];
  const events = [{ t: 'started', ts: T0, started_at: new Date(T0).toISOString() }];
  let s = 4;
  for (let round = 0; round < 3; round += 1) {
    for (const [who, text] of lines) {
      const len = who === 'me' ? 5 + (text.length % 4) : 4 + (text.length % 3);
      events.push({ t: 'transcript', ts: at(s + len + 1), src: who === 'me' ? 'me' : 'them', ...(who === 'me' ? {} : { who: `p${who}` }), text, start: at(s), end: at(s + len) });
      s += len + 2;
    }
  }
  const end = s + 10;
  events.push(
    { t: 'speaker', ts: T0, who: 'pA', name: 'Jordan Vale', by: 'you' },
    { t: 'speaker', ts: T0, who: 'pB', name: 'Sam Ortiz', by: 'you' },
    { t: 'nudge', ts: at(60), kind: 'monologue', message: 'You have been speaking for a while. Check in with them.' },
    { t: 'alert', ts: at(130), label: 'Pricing', text: 'They asked about the price for twelve seats.' },
    { t: 'pin', ts: at(40), at_sec: 38, src: 'them', who: 'pB', text: 'How much would a team of twelve cost?' },
    { t: 'pin', ts: at(200), at_sec: 196, src: 'me', text: 'Next steps: I will send the pilot plan by Friday.' },
    { t: 'paused', ts: at(150) }, { t: 'resumed', ts: at(170) },
    { t: 'ended', ts: at(end), reason: 'user', duration_sec: end - 20 },
  );
  write(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n'));
  write(path.join(dir, 'info.json'), {
    meeting_id: id, title: 'Pilot kickoff with Northwind', status: 'ended', started_at: new Date(T0).toISOString(), ended_at: new Date(at(end)).toISOString(), duration_sec: end - 20,
    attendees: ['Jordan Vale', 'Sam Ortiz'], capture_session_id: 'cap-example-1', collection_id: 'c-example',
    export: { status: 'ready', source: 'file', player_url: 'https://player.videodb.io/watch?v=EXAMPLEvid01', video_id: 'm-example-0001', length_sec: end - 20, stream_url: 'https://stream.example/v.m3u8' },
  });
  if (ready) {
    write(path.join(dir, 'summary.md'), '# Pilot kickoff with Northwind\n\n## Overview\n\nThe team wants fewer hours on notes. We agreed to start a pilot with the support team, on the team plan with the first month free.\n\n## Key points\n\n- Reps write their notes twice today: a shared doc, then the tracker.\n- Calls in two languages are transcribed line by line.\n- Summaries stay private unless the link is shared.\n\n## Decisions\n\n1. Start with the support team.\n2. Use the team plan for twelve seats.\n\n## Action items\n\n- [ ] Send the pilot plan by Friday\n- [x] Book the room for the review\n');
    write(path.join(dir, 'coach.json'), { status: 'ready', at: at(end + 60), prompt_custom: false, review: {
      headline: 'A clear, friendly call that ended with real next steps.',
      summary: 'You opened with a question about their goals and kept answers short. Next time, check in sooner when you explain pricing.',
      strengths: [{ point: 'You opened with an open question about success.', at: 4 }, { point: 'You closed with owners and dates.', at: 196 }],
      improvements: [{ point: 'Your pricing answer ran long without a check-in.', at: 38, try: 'After the price, ask: "Does that fit your budget?"' }],
      moments: [{ at: 38, title: 'Pricing question', note: 'A good place to ask what budget they had in mind.' }],
      habits: ['Ask one open question in the first two minutes.', 'Say the next steps back before you hang up.'],
    } });
  } else {
    write(path.join(dir, 'summary.json'), { status: 'pending', at: Date.now() - 30_000 });
    write(path.join(dir, 'coach.json'), { status: 'pending', at: Date.now() - 30_000 });
  }
  const now = ready ? at(end + 3600) : Date.now();
  return R.renderSharedHtml(R.buildReview(R.loadMeeting(dir), { now }), { streamUrl: 'https://stream.example/v.m3u8' });
}

const readyPage = call('2026-12-08-1500-pilot-kickoff', { ready: true });
const processingPage = call('2026-12-10-0900-pilot-follow-up', { ready: false });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shots = process.env.CALL_MD_SCREENSHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(4000);
  const url = 'https://console.example/artifact/call';
  let content = readyPage;
  let loads = 0;
  const asked = [];
  await page.route('**/*', route => {
    if (route.request().url() === url) {
      loads++;
      return route.fulfill({ contentType: 'text/html', body: content });
    }
    asked.push(route.request().url());
    return route.abort('internetdisconnected');
  });
  await page.addInitScript(() => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { copied = text; }, readText: async () => copied,
    } });
    window.Hls = class {
      static isSupported() { return true; }
      loadSource(url) { this.url = url; }
      attachMedia(video) { video.dataset.loaded = this.url; }
    };
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (m) => { if (m.type() === 'error' && !/ERR_INTERNET_DISCONNECTED|net::ERR_FAILED/.test(m.text())) errors.push(m.text()); });
  const shot = async (name) => { if (shots) { await sleep(300); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
  const scrollTo = (sel, gap = 130) => page.evaluate(([s, g]) => { document.documentElement.style.scrollBehavior = 'auto'; const el = document.querySelector(s); window.scrollTo(0, window.scrollY + el.getBoundingClientRect().top - g); }, [sel, gap]);

  // Accelerate the pending page's interval, leaving normal page initialization alone.
  await page.addInitScript(() => {
    const original = window.setInterval;
    window.setInterval = (fn, delay, ...args) => {
      if (delay !== 20000) return original(fn, delay, ...args);
      window.checkNotes = fn;
    };
  });
  const advance = () => Promise.all([page.waitForEvent('load'), page.evaluate(() => window.checkNotes())]);
  for (const stage of ['uploading', 'processing']) {
    const raw = R.loadMeeting(path.join(data, '2026-12-08-1500-pilot-kickoff'));
    raw.info.export = { status: 'pending', stage: 'delivering', delivery: { uploaded: stage === 'processing' } };
    content = R.renderSharedHtml(R.buildReview(raw));
    if (stage === 'uploading') await page.goto(url);
    else await advance();
    assert.equal(await page.locator('video, iframe, #transcript, .jump').count(), 0);
    assert.equal(await page.locator('[role=status]').innerText(), stage === 'uploading' ? 'Getting your recording ready…' : 'Processing your recording…');
    await shot(stage);
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot(stage + '-dark');
    await page.emulateMedia({ colorScheme: 'light' });
  }
  content = processingPage;
  await advance();
  assert.equal(await page.locator('video').count(), 1);
  await shot('ready');
  content = readyPage;
  await advance();
  await shot('notes');
  assert.equal(await page.locator('video').getAttribute('data-loaded'), 'https://stream.example/v.m3u8');
  assert.equal(await page.locator('iframe,.top-open,.ask-card').count(), 0);
  assert.equal(await page.locator('img').count(), 0, 'meeting text adds no image');
  assert.equal(await page.evaluate(() => document.fonts.check('16px Figtree')), true, 'Figtree from the page itself');

  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(`ready-${scheme}-01-top`);
    const tabs = ['summary', 'coach', 'moments', 'numbers', 'who', 'transcript'];
    for (const [i, id] of tabs.entries()) {
      // Scrolled to, the section's tab is raised; the last one, which the page can't scroll up to the bar, by its tab.
      if (id === 'transcript') await page.locator('.jump a[href="#transcript"]').click();
      else await scrollTo(`#${id}`);
      await page.waitForFunction((want) => document.querySelector('.jump a[aria-current]').getAttribute('href') === `#${want}`, id);
      // The bar stays under the app bar while the page scrolls.
      assert.equal(Math.round((await page.locator('.jump').boundingBox()).y), 56);
      await shot(`ready-${scheme}-${String(i + 4).padStart(2, '0')}-${id}`);
    }
    await page.locator('#transcript summary').click();
    assert.equal(await page.locator('#transcript details').evaluate((d) => d.open), true, 'Show opens the transcript');
    await scrollTo('#transcript');
    await shot(`ready-${scheme}-10-transcript-open`);
    await page.locator('#transcript summary').click();
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // A tab goes to its section and stays raised.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator('.jump a[href="#numbers"]').click();
  await page.waitForFunction(() => Math.abs(document.getElementById('numbers').getBoundingClientRect().top - 128) < 4);
  assert.equal(await page.locator('.jump a[aria-current]').getAttribute('href'), '#numbers');

  await page.locator('.tr-copy').click();
  await page.waitForFunction(() => document.querySelector('.tr-copy').dataset.state === 'done');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /^\[0:04\] You: Thanks for making time\./);
  assert.match(copied, /Sam Ortiz: And the summaries, who can see them\? <img src=x onerror=alert\(1\)>/, 'the words as said, as text');

  // Dark from the theme menu holds on a light computer, and for the next page opened.
  await page.locator('.icon-btn[popovertarget="theme-menu"]').click();
  await page.locator('label.menu-item', { hasText: 'Dark' }).click();
  const paper = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--page').trim());
  assert.equal(await paper(), '#141413');
  await page.reload();
  assert.equal(await paper(), '#141413', 'the choice is kept');
  await page.locator('.icon-btn[popovertarget="theme-menu"]').click();
  await page.locator('label.menu-item', { hasText: 'System' }).click();
  assert.equal(await paper(), '#faf9f7');

  content = processingPage;
  await page.reload();
  const before = loads;
  await page.evaluate(() => {
    const video = document.querySelector('video');
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    window.checkNotes();
  });
  await sleep(100);
  assert.equal(loads, before, 'playing');
  const reading = await page.evaluate(async () => {
    const details = document.querySelector('#transcript details');
    details.open = true;
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    const line = details.querySelector('li:nth-child(5)');
    line.scrollIntoView({ block: 'center', behavior: 'instant' });
    return line.getBoundingClientRect().top;
  });
  content = readyPage;
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => {
    delete document.querySelector('video').paused;
    window.checkNotes();
  })]);
  await page.waitForFunction(() => document.querySelector('#transcript details').open);
  await sleep(300);
  const after = await page.locator('#transcript li:nth-child(5)').boundingBox();
  assert.ok(Math.abs(after.y - reading) < 2, `reading position changed from ${reading} to ${after.y}`);
  assert.equal(loads, before + 1);
  assert.equal(await page.evaluate(() => typeof window.checkNotes), 'undefined');
  assert.deepEqual(asked, []);
  assert.deepEqual(errors, []);
  console.log('PASS console page, simulated playback, pending refresh, transcript, theme and tabs');
} finally {
  if (browser) await browser.close().catch(() => {});
  fs.rmSync(data, { recursive: true, force: true });
}
