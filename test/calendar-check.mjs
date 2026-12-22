// Offline renderer checks. Set CALL_MD_SCREENSHOTS to save both themes.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test, before, after } from 'node:test';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { invitees } = require('../recorder/lib/invitees');
const { buildReview, renderSharedHtml } = require('../recorder/lib/review');
const now = new Date(2026, 11, 15, 12, 51).getTime();
const at = minutes => new Date(now + minutes * 60000).toISOString();
const meeting = { id: 'one', title: 'Design review', start: at(2), end: at(32), link: 'https://meet.google.com/abc',
  ...invitees(['A One', 'B Two', 'C Three', 'd@example.org']) };
const errors = [];
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); assert.deepEqual(errors, []); });

async function page(t, surface, colorScheme, data, options = {}) {
  const p = await browser.newPage({ offline: true, colorScheme, reducedMotion: 'reduce', locale: 'en-US',
    viewport: { width: 900, height: 720 }, deviceScaleFactor: 2, ...options });
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  p.on('pageerror', e => errors.push(e.message));
  await p.clock.setFixedTime(now);
  await p.addInitScript(data => {
    const handlers = [];
    const qa = window.qa = { data, sent: [], emit: message => handlers.forEach(fn => fn(message)) };
    const interval = window.setInterval;
    window.setInterval = (fn, ms, ...args) => {
      if (ms === 30000) qa.tick = fn;
      return interval(fn, ms, ...args);
    };
    window.callmd = {
      on: (_, fn) => handlers.push(fn),
      send: (_, m) => qa.sent.push(m),
      invoke: async (_, m) => {
        if (m.type === 'state') return qa.data;
        qa.sent.push(m);
        return { ok: true, refresh: qa.refresh };
      },
    };
  }, data);
  if (surface) await p.goto(new URL('../recorder/ui/' + surface + '.html', import.meta.url).href);
  return p;
}

async function shot(p, name, theme, clip) {
  if (!process.env.CALL_MD_SCREENSHOTS) return;
  await p.screenshot({ path: path.join(process.env.CALL_MD_SCREENSHOTS, name + '-' + theme + '.png'), clip, animations: 'disabled' });
}

for (const theme of ['light', 'dark']) {
  test('the call page in VideoDB names no invitees, ' + theme, async t => {
    const p = await page(t, null, theme);
    const info = { meeting_id: 'review', title: meeting.title, started_at: at(-6), ended_at: at(-1), duration_sec: 300 };
    const show = async attendees => {
      const model = buildReview({ info: { ...info, attendees }, events: [], summary: '' }, { now, claudeApp: false });
      await p.setContent(renderSharedHtml(model));
    };
    for (const attendees of [['A One', '<b>Team</b>', 'b@example.org', 'Team <team@example.org>', 'Me'], ['A One', 'B Two', 'c@example.org'], ['b@example.org']]) {
      await show(attendees);
      const page = await p.content();
      assert.doesNotMatch(await p.textContent('.when'), /With:/);
      assert.doesNotMatch(page, /A One|B Two|Team|example\.org/, 'anyone with the link: no invitee, by name or address');
    }
    await shot(p, '3-page', theme);
  });
}

const calls = [
  { id: 'c1', title: 'Weekly sync', startedAt: at(-120), durationSec: 1860, app: 'Google Meet', people: ['A One', 'B Two'], state: 'ready' },
  { id: 'c2', title: 'Pricing call with Acme', startedAt: at(-240), durationSec: 1320, app: 'Zoom', people: ['C Three'], state: 'ready' },
];
const later = { id: 'two', title: 'Pilot kickoff with Northwind', start: at(180), end: at(210), link: 'https://zoom.us/j/123', ...invitees(['D Four', 'E Five']) };
const tomorrow = { id: 'three', title: '1:1 with Design', start: at(1209), end: at(1239), ...invitees(['F Six']) };
const run = { state: 'ok', lastSuccess: { at: at(-21), count: 3, calendar_account: null }, pausedUntil: null, nextAt: null, trigger: null };
const model = { on: true, run, upcoming: [meeting, later, tomorrow] };
const data = { calls, account: { signedIn: true }, features: { meetings: model }, platform: 'darwin' };

for (const theme of ['light', 'dark']) {
  test('Coming up without hover, ' + theme, async t => {
    const p = await page(t, 'app', theme, data, { hasTouch: true, viewport: { width: 680, height: 440 } });
    await p.waitForSelector('.cu-row.joinable');
    assert.ok(await p.evaluate(() => matchMedia('(hover: none)').matches));
    const act = p.locator('.cu-row.joinable .cu-act');
    assert.equal(await act.evaluate(b => getComputedStyle(b).opacity), '1');
    assert.ok(await act.evaluate(b => b.getBoundingClientRect().right < innerWidth));
    await shot(p, 'A-touch', theme);
  });

  test('Coming up rows, actions and focus, ' + theme, async t => {
    const p = await page(t, 'app', theme, data);
    const state = (changes, extra = {}) => p.evaluate(state => {
      qa.data = state;
      qa.emit({ type: 'state', state });
    }, { ...data, ...extra, features: { meetings: { ...model, ...changes } } });
    const rows = p.locator('.cu-rows [role=listitem]');
    const first = rows.first(), more = first.locator('.cu-more'), act = first.locator('.cu-act');
    const rest = () => p.mouse.move(0, 0);
    const save = async name => {
      const clip = await p.evaluate(() => {
        const c = document.querySelector('#content').getBoundingClientRect();
        const bottom = document.querySelectorAll('.call-row')[1]?.getBoundingClientRect().bottom;
        return { x: c.x, y: c.y, width: c.width, height: bottom ? bottom - c.y + 14 : c.height };
      });
      await shot(p, 'A-' + name, theme, clip);
    };
    const visible = locator => locator.evaluate(async e => {
      await Promise.all(e.getAnimations().map(a => a.finished));
      return e.getBoundingClientRect().width > 0 && getComputedStyle(e).opacity === '1';
    });
    const last = () => p.evaluate(() => qa.sent.at(-1));
    await first.waitFor();
    assert.equal(await rows.count(), 2);
    assert.equal(await first.locator('.cu-when').textContent(), 'in 2 min');
    assert.match(await first.locator('small').textContent(), /A, B \+2/);
    assert.equal(await first.locator('.cu-pie').evaluate(e => e.style.getPropertyValue('--deg')), '312deg');
    assert.equal(await visible(more), false);
    const ember = theme === 'light' ? 'rgb(166, 61, 22)' : 'rgb(255, 176, 138)';
    const muted = await rows.last().locator('.cu-when').evaluate(e => getComputedStyle(e).color);
    const checkCue = async (color, pie) => {
      assert.equal(await first.locator('.cu-when').evaluate(e => getComputedStyle(e).color), color);
      assert.equal(await first.locator('.cu-pie').isVisible(), pie);
    };
    assert.notEqual(muted, ember);
    assert.deepEqual(await first.locator('.cu-lead .av').allTextContents(), ['BT', 'AO']);
    assert.equal(await first.locator('strong').evaluate(e => getComputedStyle(e).color), ember);
    assert.equal(await rows.last().locator('strong').evaluate(e => getComputedStyle(e).color), muted);
    assert.equal(await visible(p.locator('.cu-refresh')), false);
    assert.equal(await first.locator('.cu-lead .av').last().evaluate(e => getComputedStyle(e).animationName), 'none', 'Reduce Motion stops the pulse');
    assert.ok(await visible(act), 'the next joinable meeting needs no hover');
    await checkCue(ember, true);
    await save('rest');
    await state({ upcoming: [later] });
    await checkCue(ember, false);
    await save('hours');
    await state({ upcoming: [{ ...meeting, start: at(16) }] });
    await checkCue(ember, false);
    await p.clock.setFixedTime(now + 60000);
    await p.evaluate(() => qa.tick());
    await checkCue(ember, true);
    await save('fifteen');
    await p.clock.setFixedTime(now);
    for (const lead_minutes of [1, 2, 5]) {
      const reminders = { enabled: true, lead_minutes };
      await state({ upcoming: [{ ...meeting, start: at(lead_minutes + 1) }] }, { reminders });
      await checkCue(ember, true);
      assert.ok(await act.isDisabled());
      await state({ upcoming: [{ ...meeting, start: at(lead_minutes) }] }, { reminders });
      await checkCue(ember, true);
      assert.ok(await act.isEnabled());
      if (lead_minutes === 5) await save('five-minute-lead');
    }
    await state({}, { reminders: { enabled: false, lead_minutes: 1 } });
    await checkCue(ember, true);
    assert.ok(await act.isEnabled());
    await state({ upcoming: [meeting, later, { ...tomorrow, start: at(300), end: at(330) }] });
    assert.equal(await rows.count(), 3);
    await save('three-today');
    await state({});
    await first.hover();
    assert.ok(await visible(more));
    assert.ok(await visible(act));
    assert.equal(await act.getAttribute('aria-label'), 'Join and record: Design review');
    await save('hover');
    await rows.last().hover();
    assert.ok(await visible(rows.last().locator('.cu-more')));
    assert.equal(await rows.last().locator('.cu-act').isDisabled(), true);
    await save('hover-later');
    await rest();
    const refresh = p.locator('.cu-refresh');
    await refresh.focus();
    assert.ok(await visible(refresh));
    await p.keyboard.press('Tab');
    assert.ok(await more.evaluate(e => e === document.activeElement));
    await p.keyboard.press('Tab');
    assert.ok(await act.evaluate(e => e === document.activeElement));
    await save('keyboard');
    // Hold the reply until both clicks arrive, then let main report the transition.
    await p.evaluate(() => {
      const invoke = window.callmd.invoke;
      window.callmd.invoke = async (channel, msg) => {
        const result = await invoke(channel, msg);
        if (msg.type === 'meeting-join' && msg.record) await new Promise(resolve => { qa.finishJoin = resolve; });
        return result;
      };
    });
    await act.dblclick();
    const requests = () => p.evaluate(() => qa.sent.filter(m => m.type === 'meeting-join'));
    assert.deepEqual(await requests(), [{ type: 'meeting-join', id: 'one', record: true }]);
    assert.ok(await act.isDisabled());
    await state({}, { recording: { status: 'starting', calendar_event: { id: meeting.id } } });
    assert.equal(await first.locator('strong').textContent(), meeting.title);
    await p.evaluate(() => qa.finishJoin());
    for (const status of ['starting', 'stopping']) {
      await state({}, { recording: { status, active: status === 'stopping' } });
      assert.equal(await act.getAttribute('aria-disabled'), 'true');
      assert.ok(await visible(act));
      await act.evaluate(b => b.click());
      assert.equal((await requests()).length, 1);
      await save(status);
    }
    for (const status of ['recording', 'idle']) {
      await state({}, { recording: { status, active: status === 'recording' } });
      assert.ok(await act.isEnabled());
    }
    await more.click();
    await save('menu');
    await p.evaluate(() => { qa.focus = document.activeElement; });
    await p.clock.setFixedTime(now + 60000);
    await p.evaluate(() => qa.tick());
    assert.equal(await first.locator('.cu-when').textContent(), 'in 1 min');
    assert.ok(await p.evaluate(() => qa.focus === document.activeElement && qa.focus.matches('[role=menuitem]')));
    await p.getByText('Join without recording').click();
    assert.deepEqual(await last(), { type: 'meeting-join', id: 'one', record: false });
    await more.click();
    await p.getByText('Skip reminder').click();
    assert.equal((await last()).type, 'meeting-skip');
    await p.clock.setFixedTime(now);
    await state({}, { reminders: { skipped: ['one'] } });
    assert.ok(await act.isDisabled());
    await save('skipped');
    await state({}, { reminders: { paused: true } });
    await more.click();
    assert.equal(await p.getByText('Skip reminder').count(), 0);
    await p.keyboard.press('Escape');
    await p.evaluate(() => document.activeElement.blur());
    await rest();
    await state({ upcoming: [{ ...meeting, start: at(-5), end: at(25) }, later] });
    assert.equal(await first.locator('.cu-when').textContent(), 'Now');
    assert.match(await first.locator('.cu-when').getAttribute('title'), /^Started /);
    await checkCue(ember, false);
    await save('now');
    await first.hover();
    await save('now-hover');
    const long = { ...meeting, title: 'Quarterly planning with Northwind, Acme and the pilot partners: roadmap, pricing and support',
      link: 'https://teams.microsoft.com/l/meetup-join', ...invitees(['D Four', 'E Five', ...meeting.attendees, 'F Six', 'G Seven', 'H Eight', 'I Nine']) };
    await rest();
    await state({ upcoming: [long, later] });
    assert.match(await first.locator('small').textContent(), /D, E \+7/);
    await save('long');
    await first.hover();
    await save('long-hover');
    await state({}, { namesHidden: true, recording: { active: true } });
    assert.doesNotMatch(await first.textContent(), /A, B|AO/);
    assert.equal(await act.textContent(), 'Stop and record');
    assert.doesNotMatch(await first.locator('small').textContent(), /\+/);
    await save('names-hidden');
    await state({}, { recording: { active: true, calendar_event: { id: 'one' } } });
    assert.equal(await rows.count(), 1);
    assert.equal(await first.locator('strong').textContent(), later.title);
    await state({ upcoming: [{ ...meeting, ...invitees(['a@example.org']), link: null }] });
    assert.doesNotMatch(await first.textContent(), /@/);
    assert.equal(await act.textContent(), 'Record');
    assert.match(await first.locator('small').textContent(), /\+1/);
    await save('record');
    await act.focus();
    await p.clock.setFixedTime(now + 32 * 60000);
    await p.evaluate(() => qa.tick());
    assert.ok(await act.evaluate(e => e === document.activeElement && e.getAttribute('aria-disabled') === 'true'));
    await p.keyboard.press('Tab');
    await p.evaluate(() => qa.tick());
    assert.equal(await rows.count(), 0);
    await p.clock.setFixedTime(now);
    await state({ upcoming: [{ ...meeting, title: '<b>Topic</b>', ...invitees(['<i>Team</i>']) }] });
    assert.equal(await first.locator('b, i').count(), 0);
    assert.equal(await first.locator('strong').textContent(), '<b>Topic</b>');
    await rest();
    await p.evaluate(() => document.activeElement.blur());
    await state({ upcoming: [tomorrow] });
    assert.equal(await first.locator('.cu-when').textContent(), 'Tomorrow');
    await checkCue(ember, false);
    await save('tomorrow');
    await state({ upcoming: [{ ...tomorrow, start: at(3000), end: at(3030) }] });
    await checkCue(ember, false);
    await save('weekday');
    await state({}, { calls: [] });
    await save('empty-calls');
    await p.fill('#call-search', 'abc');
    assert.equal(await rows.count(), 0);
    await p.fill('#call-search', '');
    await state({}, { account: { signedIn: false } });
    assert.equal(await p.locator('.cu').count(), 0);
    await save('signed-out');
    await state({ on: false, configured: true });
    assert.equal(await p.locator('.cu').count(), 0);
    await state({ on: false, configured: false, run: null });
    await save('nocal');
    await p.getByText('Set up', { exact: true }).click();
    assert.equal((await last()).focus, 'meetings-setup');
    await rest();
    await state({ run: { state: 'running' }, upcoming: undefined });
    assert.equal(await p.locator('.cu .skeleton').count(), 1);
    assert.equal(await p.locator('.cu .setup').count(), 0);
    await save('loading');
    const spin = p.locator('.cu-refresh svg');
    assert.equal(await spin.evaluate(svg => getComputedStyle(svg).animationName), 'none');
    await p.emulateMedia({ reducedMotion: 'no-preference' });
    assert.equal(await spin.evaluate(svg => getComputedStyle(svg).animationName), 'spin');
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await state({ run: { ...run, state: 'running' } });
    assert.ok(await p.locator('.cu-refresh.spin').isVisible());
    await save('checking');
    await state({ run: { ...run, nextAt: at(9) } });
    await refresh.hover();
    assert.match(await refresh.getAttribute('data-tip'), /Updated .*Next check/);
    await save('tooltip');
    for (const [status, tip] of [['paused', 'Checks again after'], ['failed', 'didn’t finish'], ['no-calendar', 'No calendar found']]) {
      await state({ run: { ...run, state: status, resetTime: '3:30 PM' } });
      assert.ok((await refresh.getAttribute('data-tip')).includes(tip));
      assert.equal(await refresh.isDisabled(), status === 'paused');
      await save(status);
    }
    await state({ upcoming: [] });
    await rest();
    await save('empty-calendar');
    await state({});
    for (const [refreshState, message] of [['queued-recording', 'Checks after this recording'], ['cooldown', 'Checked a moment ago']]) {
      await p.evaluate(value => { qa.refresh = value; }, refreshState);
      await refresh.click();
      assert.equal((await last()).type, 'meetings-refresh');
      await rest();
      await p.getByText(message).waitFor();
      await shot(p, 'A-' + refreshState, theme);
    }
  });
}

test('meetings setup: Continue is faded and inert until an app is chosen, then goes on to the account check', async t => {
  const { DEFAULT_SETTINGS } = require('../recorder/lib/settings');
  const engines = ['claude-code', 'codex'].map(id => ({ id, name: id === 'codex' ? 'Codex' : 'Claude Code', state: 'ready', account: `${id}@example.org`, consented: true }));
  const data = { settings: { ...DEFAULT_SETTINGS }, platform: 'darwin', account: { signedIn: true }, ask: { routes: [], default: 'claude' },
    features: { chat: { on: false, engines, selected: null }, summary: { on: true, engines: [{ id: 'videodb', name: 'VideoDB', state: 'ready' }, ...engines], selected: 'videodb' },
      meetings: { on: false, configured: false, selected: null, configuredEngine: null, engines, missing: [], run: null } } };
  const p = await browser.newPage({ offline: true, reducedMotion: 'reduce' });
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  p.on('pageerror', e => errors.push(e.message));
  await p.addInitScript(data => {
    window.qa = { sent: [] };
    // As over IPC: answers come a moment later, once every script has loaded.
    window.callmd = { on() {}, send: (_, m) => window.qa.sent.push(m), invoke: (_, m) => new Promise(r => setTimeout(() => { window.qa.sent.push(m); r(m.type === 'load' ? data : { ok: true }); }, 5)) };
  }, data);
  await p.goto(new URL('../recorder/ui/settings.html', import.meta.url).href);
  await p.waitForFunction(() => window.qa.sent.some(m => m.type === 'load'));
  await p.evaluate(() => window.showTab('calendar'));
  await p.locator('#meetings-sync').evaluate(sw => sw.click());
  const sheet = p.locator('#meetings-sheet[open]');
  const next = sheet.getByRole('button', { name: 'Continue' });
  const look = () => next.evaluate(b => [b.disabled, getComputedStyle(b).opacity, getComputedStyle(b).cursor]);
  assert.deepEqual(await look(), [true, '0.45', 'default'], 'no app chosen: faded, never looking clickable');
  const sent = await p.evaluate(() => window.qa.sent.length);
  await next.click({ force: true });
  assert.equal(await p.evaluate(() => window.qa.sent.length), sent, 'a click sends nothing');
  assert.equal(await sheet.locator('h3').innerText(), "Where's your calendar?");
  await sheet.locator('.sheet-card[data-engine="codex"]').click();
  assert.deepEqual(await look(), [false, '1', 'pointer'], 'an app chosen: Continue as usual');
  await next.click();
  await p.waitForFunction(() => window.qa.sent.some(m => m.type === 'meetings-set-up-again' && m.engine === 'codex'));
});

test('inside a sandboxed srcdoc frame, as VideoDB shows a call page, links within the page scroll and focus there and never navigate', async t => {
  const p = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 900, height: 600 } });
  t.after(() => p.close());
  p.setDefaultTimeout(5000);
  p.on('pageerror', e => errors.push(e.message));
  const host = 'https://console.example/artifact/test';
  await p.route('https://console.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Host</title><iframe sandbox="allow-scripts" style="width:880px;height:560px;border:0"></iframe>' }));
  await p.route(/^(?!https:\/\/console\.example\/).*/, route => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
  const t0 = now - 30 * 60000;
  const line = (src, text, s) => ({ t: 'transcript', ts: t0 + (s + 4) * 1000, src, text, start: t0 + s * 1000, end: t0 + (s + 4) * 1000 });
  const events = [{ t: 'started', ts: t0, started_at: new Date(t0).toISOString() }];
  for (let i = 0; i < 40; i++) events.push(line(i % 2 ? 'them' : 'me', `Line ${i} of a synthetic call, long enough to fill the page.`, i * 6));
  events.push({ t: 'ended', ts: t0 + 300000, duration_sec: 300 });
  const info = (exp) => ({ meeting_id: 'frame', title: 'Synthetic frame check', started_at: new Date(t0).toISOString(), ended_at: new Date(t0 + 300000).toISOString(), duration_sec: 300, status: 'done', export: exp });
  const ready = renderSharedHtml(buildReview({ info: info({ status: 'ready', stream_url: 'https://stream.example/a.m3u8', player_url: 'https://console.videodb.io/player' }), events, summary: '## Overview\n\nA synthetic summary.' }, { now, claudeApp: false }), { streamUrl: 'https://stream.example/a.m3u8' });
  const processing = renderSharedHtml(buildReview({ info: { ...info({ status: 'pending' }), status: 'processing' }, events: [], summary: '' }, { now, claudeApp: false }));
  for (const [label, html] of [['ready page', ready], ['processing page', processing]]) {
    await p.goto(host);
    await p.locator('iframe').evaluate((f, html) => { f.srcdoc = html; }, html);
    const frame = await (await p.locator('iframe').elementHandle()).contentFrame();
    await frame.waitForSelector('main#content');
    const stays = async (what) => {
      assert.equal(p.url(), host, `${label}, ${what}: the host page stays`);
      assert.equal(frame.url(), 'about:srcdoc', `${label}, ${what}: the frame never navigates`);
      assert.equal(await frame.locator('main#content').count(), 1, `${label}, ${what}: the call page is still there`);
      if (label === 'ready page') assert.equal(await frame.locator('video').count(), 1, `${label}, ${what}: the video is still there`);
    };
    const focused = () => frame.evaluate(() => document.activeElement && document.activeElement.id);
    const top = (id) => frame.evaluate(id => Math.round(document.getElementById(id).getBoundingClientRect().top), id);
    // Skip to the call, by keyboard.
    await frame.locator('a.skip').focus();
    await p.keyboard.press('Enter');
    await stays('Skip to the call');
    assert.equal(await focused(), 'content');
    if (label === 'ready page') {
      // A section tab, by keyboard: Numbers.
      await frame.locator('nav.jump a[href="#numbers"]').focus();
      await p.keyboard.press('Enter');
      await stays('the Numbers tab');
      assert.equal(await focused(), 'numbers');
      assert.ok(Math.abs(await top('numbers')) < 200, 'Numbers is brought into view');
      assert.ok(await frame.evaluate(() => scrollY > 0));
      // Back to top, by click.
      await frame.locator('footer a[href="#top"]').click();
      await stays('Back to top');
      assert.equal(await frame.evaluate(() => scrollY), 0);
      assert.equal(await focused(), 'top');
    }
    // The logo, by click.
    await frame.evaluate(() => scrollTo(0, 200));
    await frame.locator('a.logo').click();
    await stays('the logo');
    assert.equal(await frame.evaluate(() => scrollY), 0);
    assert.equal(await focused(), 'top');
  }
});

for (const theme of ['light', 'dark']) {
  test('the call\'s Share and Open in VideoDB show tooltips on hover and focus, ' + theme, async t => {
    const p = await page(t, null, theme, data);
    await p.addInitScript(() => {
      const orig = window.callmd.invoke;
      window.callmd.invoke = async (ch, m) => {
        if (m.type === 'call') {
          return {
            meetingId: m.id,
            title: 'Weekly sync',
            startedAt: Date.now() - 7200000,
            durationSec: 1860,
            windowApp: 'Google Meet',
            recording: { status: 'ready', playerUrl: 'https://player.videodb.io/watch?v=fixture123' },
            summaryData: { status: 'ready', summary: { overview: [{ text: 'Done.', at: 1 }] } },
            hasPage: false,
            pageOffer: 'offer-1',
            pagePublishable: true,
          };
        }
        return orig(ch, m);
      };
    });
    await p.goto(new URL('../recorder/ui/app.html', import.meta.url).href);
    await p.evaluate(() => qa.emit({ type: 'open', id: 'c1' }));
    const share = p.locator('#share-call');
    await share.waitFor();
    assert.equal((await share.innerText()).trim(), 'Share');
    assert.equal(await share.getAttribute('aria-description'), 'Copies a link to this call');
    const tip = (loc) => loc.evaluate((b) => getComputedStyle(b, '::after').content);
    await share.hover();
    assert.equal(await tip(share), '"Copies a link to this call"', 'the tip on hover');
    const fits = await share.evaluate((b) => { const r = b.getBoundingClientRect(); const after = getComputedStyle(b, '::after'); return after.right === '0px' && r.right <= innerWidth; });
    assert.ok(fits, 'the tip lines up with the button\'s end, inside the window');
    const box = await share.boundingBox();
    const width = p.viewportSize().width;
    await shot(p, 'copy-recording-link', theme, { x: width - 460, y: Math.max(0, box.y - 12), width: 460, height: box.height + 70 });
    await p.mouse.move(0, 0);
    await share.focus();
    await p.keyboard.press('Shift+Tab');
    await p.keyboard.press('Tab');
    assert.equal(await tip(share), '"Copies a link to this call"', 'and on keyboard focus');
    const vdb = p.locator('#open-videodb');
    await vdb.hover();
    assert.equal(await tip(vdb), '"Opens the recording in VideoDB in your browser"');
  });
}

test('in a sandboxed srcdoc frame whose name is denied, the waiting page still asks VideoDB for its next version, scrolled or not', async t => {
  const p = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 900, height: 600 } });
  t.after(() => p.close());
  p.setDefaultTimeout(5000);
  p.on('pageerror', e => errors.push(e.message));
  await p.route('https://console.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Host</title><iframe sandbox="allow-scripts" style="width:880px;height:560px;border:0"></iframe><script>window.got = []; addEventListener("message", (e) => got.push(e.data && e.data.kind));</script>' }));
  await p.route(/^(?!https:\/\/console\.example\/).*/, route => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
  const t0 = now - 10 * 60000;
  const events = [{ t: 'started', ts: t0, started_at: new Date(t0).toISOString() }];
  for (let i = 0; i < 40; i++) events.push({ t: 'transcript', ts: t0 + (i * 6 + 4) * 1000, src: i % 2 ? 'them' : 'me', text: `Line ${i} of a synthetic call, long enough to fill the page.`, start: t0 + i * 6000, end: t0 + (i * 6 + 4) * 1000 });
  events.push({ t: 'ended', ts: t0 + 300000, duration_sec: 300 });
  const model = buildReview({ info: { meeting_id: 'deny', title: 'Synthetic denial check', started_at: new Date(t0).toISOString(), ended_at: new Date(t0 + 300000).toISOString(), duration_sec: 300, status: 'done', export: { status: 'ready', stream_url: 'https://stream.example/a.m3u8' } }, events, summary: '' }, { now: Date.now(), claudeApp: false });
  const html = renderSharedHtml({ ...model, generatedAt: Date.now(), pending: { ...model.pending, summary: true } }, { streamUrl: 'https://stream.example/a.m3u8' });
  assert.match(html, /artifact:refresh/, 'a waiting page');
  // A host that denies the frame's name, set up before the page's own scripts; its 20-second timer runs at once.
  const denial = `<script>Object.defineProperty(window, 'name', { get() { throw new Error('denied'); }, set() { throw new Error('denied'); } });
    const every = window.setInterval; window.setInterval = (fn, ms) => (ms === 20000 ? (window.runRefresh = fn, 0) : every(fn, ms));</script>`;
  for (const y of [0, 400]) {
    await p.goto('https://console.example/artifact/test');
    await p.locator('iframe').evaluate((f, html) => { f.srcdoc = html; }, html.replace('<head>', '<head>' + denial));
    const frame = await (await p.locator('iframe').elementHandle()).contentFrame();
    await frame.waitForFunction(() => typeof window.runRefresh === 'function');
    await frame.evaluate((y) => { scrollTo(0, y); window.runRefresh(); }, y);
    await p.waitForFunction(() => window.got.includes('artifact:refresh'));
    assert.equal(frame.url(), 'about:srcdoc', `scrollY ${y}: the frame stays`);
  }
  const reported = errors.slice(); // read only: the suite's own check at the end still sees every error
  assert.ok(reported.every((m) => !/denied/.test(m)), 'no denial escapes the page: ' + reported.join(' | '));
});

test('the page header\'s Copy recording link tip stays inside the window and holds its words, from narrow to wide', async t => {
  const renderFixture = require('../recorder/test/review-fixture');
  const t0 = now - 10 * 60000;
  const model = buildReview({ info: { meeting_id: 'tip', title: 'Synthetic tip check', started_at: new Date(t0).toISOString(), ended_at: new Date(t0 + 120000).toISOString(), duration_sec: 120, status: 'done', export: { status: 'ready', player_url: 'https://player.videodb.io/watch?v=EXAMPLE_vid' } }, events: [], summary: '' }, { now, claudeApp: false });
  const html = renderFixture(model);
  assert.match(html, /copy-tip/);
  for (const width of [680, 900, 1344]) {
    const p = await browser.newPage({ offline: true, reducedMotion: 'reduce', viewport: { width, height: 700 } });
    t.after(() => p.close());
    p.on('pageerror', e => errors.push(e.message));
    await p.setContent(html);
    await p.locator('.copy-wrap .top-open').hover();
    const box = await p.locator('#copy-tip').evaluate((n) => { const r = n.getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height, scroll: n.scrollHeight, shown: getComputedStyle(n).display }; });
    assert.equal(box.shown, 'block', `${width}: shown on hover`);
    assert.ok(box.left >= 0 && box.right <= width, `${width}: inside the window (${Math.round(box.left)}–${Math.round(box.right)})`);
    assert.ok(box.scroll <= box.height + 1, `${width}: its box holds its words (${box.scroll} in ${box.height})`);
  }
  // Kept open by keyboard focus while the window narrows until the header wraps: placed again, still inside.
  const p = await browser.newPage({ offline: true, reducedMotion: 'reduce', viewport: { width: 1344, height: 700 } });
  t.after(() => p.close());
  p.on('pageerror', e => errors.push(e.message));
  await p.setContent(html);
  await p.locator('.copy-wrap .top-open').focus();
  await p.setViewportSize({ width: 680, height: 700 });
  await p.waitForFunction(() => document.getElementById('copy-tip').getBoundingClientRect().left >= 0);
  const left = await p.locator('#copy-tip').evaluate((n) => n.getBoundingClientRect().left);
  assert.ok(left >= 0, `focused, then narrowed to 680: inside the window (${Math.round(left)})`);
});

test('a recording with a player but no stream: in VideoDB\'s frame the link opens a new tab where allowed, else shows itself to copy', async t => {
  const t0 = now - 10 * 60000;
  const player = 'https://player.videodb.io/watch?v=EXAMPLE_vid';
  const info = (exp) => ({ meeting_id: 'pl', title: 'Synthetic player check', started_at: new Date(t0).toISOString(), ended_at: new Date(t0 + 200000).toISOString(), duration_sec: 200, status: 'done', screen: { recorded: true }, export: { status: 'ready', length_sec: 200, ...exp } });
  const events = [{ t: 'started', ts: t0, started_at: new Date(t0).toISOString() }, { t: 'transcript', ts: t0 + 8000, src: 'them', text: 'A synthetic line.', start: t0 + 4000, end: t0 + 8000 }, { t: 'ended', ts: t0 + 200000, duration_sec: 200 }];
  const htmlFor = (exp, streamUrl) => renderSharedHtml(buildReview({ info: info(exp), events, summary: '' }, { now, claudeApp: false }), { streamUrl });
  const frameOf = async (p, sandbox, html) => {
    await p.goto('https://console.example/artifact/test');
    await p.locator('iframe').evaluate((f, [sandbox, html]) => { f.setAttribute('sandbox', sandbox); f.srcdoc = html; }, [sandbox, html]);
    return (await p.locator('iframe').elementHandle()).contentFrame();
  };
  const setup = async (theme = 'light') => {
    const ctx = await browser.newContext({ colorScheme: theme, reducedMotion: 'reduce', viewport: { width: 900, height: 520 } });
    t.after(() => ctx.close());
    // Every page in this context, the player's new tab included, is served here: nothing reaches the network.
    await ctx.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith('https://console.example/')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Host</title><style>body{margin:0}iframe{width:880px;height:500px;border:0}</style><iframe></iframe>' });
      if (url.startsWith('https://player.videodb.io/')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Stub player</title><p id="stub">stub player page</p>' });
      if (url.startsWith('data:')) return route.continue();
      return route.abort();
    });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    return { ctx, p };
  };
  const only = htmlFor({ player_url: player }, null);

  // Popups allowed (what VideoDB's frame needs): a click opens the player in a new tab, with no way back to the page.
  {
    const { ctx, p } = await setup();
    const frame = await frameOf(p, 'allow-scripts allow-popups allow-popups-to-escape-sandbox', only);
    const link = frame.locator('a[data-player]');
    await link.waitFor();
    assert.equal(await link.innerText(), 'Watch the recording');
    const [tab] = await Promise.all([ctx.waitForEvent('page'), link.click()]);
    await tab.waitForLoadState();
    assert.equal(tab.url(), player);
    assert.equal(await tab.title(), 'Stub player', 'the stub served, not a live page or an error page');
    assert.equal(await tab.locator('#stub').innerText(), 'stub player page');
    assert.equal(await tab.evaluate(() => window.opener), null, 'opener cleared');
    assert.equal(await frame.locator('#play-copy').isHidden(), true, 'nothing else shows');
    assert.equal(frame.url(), 'about:srcdoc');
  }
  // VideoDB's frame today, scripts only: nothing opens; the link shows in place, selected, to copy into a new tab.
  for (const theme of ['light', 'dark']) {
    const { ctx, p } = await setup(theme);
    let tabs = 0;
    ctx.on('page', () => tabs++);
    const frame = await frameOf(p, 'allow-scripts', only);
    const link = frame.locator('a[data-player]');
    await link.waitFor();
    await shot(p, 'player-link', theme, { x: 0, y: 0, width: 880, height: 420 });
    await link.click();
    await frame.locator('#play-copy').waitFor();
    assert.equal(tabs, 0, 'no tab opened');
    assert.equal(frame.url(), 'about:srcdoc', 'the frame stays');
    assert.equal(await frame.locator('.play-url').innerText(), player);
    assert.match(await frame.locator('.play-hint').innerText(), /^(Copy this link into a new tab to watch\.|Link copied\. Paste it into a new tab to watch\.)$/);
    assert.equal(await frame.evaluate(() => String(getSelection())), player, 'selected for the person');
    assert.equal(await frame.locator('.play-url').evaluate(n => getComputedStyle(n).userSelect), 'all');
    assert.equal(await frame.locator('[data-player-note]').isHidden(), true, 'the player note goes once the link shows');
    assert.equal(await frame.locator('.play-hint').getAttribute('aria-live'), 'polite');
    let opens = 0;
    await frame.evaluate(() => { const open = window.open; window.open = (...a) => { window.opened = (window.opened || 0) + 1; return open.apply(window, a); }; });
    await frame.evaluate(() => getSelection().removeAllRanges());
    await link.click();
    opens = await frame.evaluate(() => window.opened || 0);
    assert.equal(opens, 0, 'a second click offers the link again, never another new tab');
    assert.equal(await frame.evaluate(() => String(getSelection())), player, 'selected again');
    assert.equal(tabs, 0);
    await shot(p, 'player-link-blocked', theme, { x: 0, y: 0, width: 880, height: 420 });
  }
  // Narrow (a phone): a long player link wraps inside the card.
  {
    const ctx = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 360, height: 640 } });
    t.after(() => ctx.close());
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    await p.route('https://console.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>body{margin:0}iframe{width:360px;height:640px;border:0}</style><iframe></iframe>' }));
    await p.route(/^(?!https:\/\/console\.example\/).*/, route => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
    const long = 'https://console.videodb.io/player?url=' + encodeURIComponent('https://stream.videodb.io/v3/published/manifests/' + 'a1b2c3d4e5f6'.repeat(6) + '.m3u8');
    const frame = await frameOf(p, 'allow-scripts', htmlFor({ player_url: long }, null));
    await frame.locator('a[data-player]').click();
    await frame.locator('#play-copy').waitFor();
    const fit = await frame.evaluate(() => {
      const url = document.querySelector('.play-url').getBoundingClientRect();
      const card = document.querySelector('header.top').getBoundingClientRect();
      return { url: [url.left, url.right], card: [card.left, card.right], page: document.documentElement.scrollWidth, width: innerWidth };
    });
    assert.ok(fit.url[1] <= fit.card[1] + 0.5 && fit.url[0] >= fit.card[0] - 0.5, 'the link stays inside the card: ' + JSON.stringify(fit));
    assert.ok(fit.page <= fit.width, 'no sideways scroll');
    await shot(p, 'player-link-blocked-360', 'light', { x: 0, y: 0, width: 360, height: 560 });
  }
  // A recording that stopped early keeps its warning when the link shows; and a clipboard that took the link once and
  // refuses it the next time never leaves "Link copied." behind.
  {
    const { p } = await setup();
    const frame = await frameOf(p, 'allow-scripts', htmlFor({ player_url: player, partial: 'stopped early' }, null));
    await frame.locator('a[data-player]').waitFor();
    await frame.evaluate(() => {
      let n = 0;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => (++n === 1 ? Promise.resolve() : Promise.reject(new Error('denied'))) } });
    });
    await frame.locator('a[data-player]').click();
    await frame.locator('.play-hint', { hasText: 'Link copied. Paste it into a new tab to watch.' }).waitFor();
    assert.equal(await frame.locator('[data-player-note]').isHidden(), true);
    assert.equal(await frame.locator('[data-player-early]').isVisible(), true, 'the early-stop warning stays');
    assert.equal(await frame.locator('[data-player-early]').innerText(), 'It stopped early, so the end of the call may be missing.');
    await frame.locator('a[data-player]').click();
    await frame.waitForTimeout(50);
    assert.equal(await frame.locator('.play-hint').innerText(), 'Copy this link into a new tab to watch.', 'a refused copy says what to do, not "copied"');
  }
  // A stream: the video, no link. A player Calls would not open: neither.
  {
    const { p } = await setup();
    let frame = await frameOf(p, 'allow-scripts', htmlFor({ player_url: player }, 'https://stream.example/a.m3u8'));
    await frame.locator('video').waitFor({ state: 'attached' });
    assert.equal(await frame.locator('a[data-player]').count(), 0);
    frame = await frameOf(p, 'allow-scripts', htmlFor({ player_url: 'https://evil.example/watch?v=x' }, null));
    await frame.locator('main#content').waitFor();
    assert.equal(await frame.locator('a[data-player], video, #play-copy').count(), 0);
  }
});

test('the section tabs fade at the edge with more tabs behind it, and only there; the tab being read is never under the fade', async t => {
  const t0 = now - 10 * 60000;
  const events = [{ t: 'started', ts: t0, started_at: new Date(t0).toISOString() }];
  for (let i = 0; i < 30; i++) events.push({ t: 'transcript', ts: t0 + (i * 6 + 4) * 1000, src: i % 2 ? 'them' : 'me', text: `Line ${i} of a synthetic call with enough words in it.`, start: t0 + i * 6000, end: t0 + (i * 6 + 4) * 1000 });
  events.push({ t: 'ended', ts: t0 + 200000, duration_sec: 200 });
  const html = renderSharedHtml(buildReview({ info: { meeting_id: 'tabs', title: 'Synthetic tabs check', started_at: new Date(t0).toISOString(), ended_at: new Date(t0 + 200000).toISOString(), duration_sec: 200, status: 'done', export: { status: 'ready', stream_url: 'https://stream.example/a.m3u8' } }, events, summary: '## Overview\n\nA synthetic summary of the call.' }, { now, claudeApp: false }), { streamUrl: 'https://stream.example/a.m3u8' });
  const open = async (theme, width) => {
    const ctx = await browser.newContext({ colorScheme: theme, reducedMotion: 'reduce', viewport: { width, height: 640 }, hasTouch: width < 600, isMobile: width < 600 });
    t.after(() => ctx.close());
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    await p.route('**/*', route => route.abort());
    await p.setContent(html);
    return p;
  };
  const state = (p) => p.locator('nav.jump ul').evaluate((u) => ({ start: u.classList.contains('fade-start'), end: u.classList.contains('fade-end'), mask: getComputedStyle(u).maskImage || getComputedStyle(u).webkitMaskImage, left: u.scrollLeft, max: u.scrollWidth - u.clientWidth }));
  const nav = async (p) => { const b = await p.locator('nav.jump').boundingBox(); return { x: 0, y: Math.max(0, b.y - 8), width: p.viewportSize().width, height: b.height + 16 }; };
  for (const theme of ['light', 'dark']) {
    const p = await open(theme, 360);
    const ul = p.locator('nav.jump ul');
    let s = await state(p);
    assert.ok(s.max > 0, 'the tabs do not all fit at 360 px');
    assert.deepEqual([s.start, s.end], [false, true], 'at the start: the end fades');
    assert.notEqual(s.mask, 'none');
    await p.locator('nav.jump').scrollIntoViewIfNeeded();
    await shot(p, 'tabs-360-start', theme, await nav(p));
    await ul.evaluate((u) => { u.scrollLeft = (u.scrollWidth - u.clientWidth) / 2; });
    await p.waitForFunction(() => document.querySelector('nav.jump ul').classList.contains('fade-start'));
    s = await state(p);
    assert.deepEqual([s.start, s.end], [true, true], 'in the middle: both edges');
    const track = await p.locator('nav.jump .jump-track').evaluate((n) => ({ mask: getComputedStyle(n).maskImage || getComputedStyle(n).webkitMaskImage, radius: getComputedStyle(n).borderTopLeftRadius, bg: getComputedStyle(n).backgroundColor }));
    assert.equal(track.mask, 'none', 'the track itself never fades: only the tabs inside it');
    assert.equal(track.radius, '8px');
    assert.notEqual(track.bg, 'rgba(0, 0, 0, 0)');
    await shot(p, 'tabs-360-middle', theme, await nav(p));
    await ul.evaluate((u) => { u.scrollLeft = u.scrollWidth; });
    await p.waitForFunction(() => !document.querySelector('nav.jump ul').classList.contains('fade-end'));
    s = await state(p);
    assert.deepEqual([s.start, s.end], [true, false], 'at the end: the start fades');
    await shot(p, 'tabs-360-end', theme, await nav(p));
    // The tab being read moves clear of the fade: here, the last one, then back to the first.
    for (const id of ['transcript', 'summary']) {
      await p.evaluate((id) => document.querySelector(`nav.jump a[href="#${id}"]`).click(), id);
      await p.waitForTimeout(50);
      const clear = await p.evaluate((id) => {
        const u = document.querySelector('nav.jump ul').getBoundingClientRect();
        const a = document.querySelector(`nav.jump a[href="#${id}"]`).getBoundingClientRect();
        return a.left >= u.left + 24 - 1 || document.querySelector('nav.jump ul').scrollLeft === 0 ? a.right <= u.right - 24 + 1 || document.querySelector('nav.jump ul').scrollLeft >= document.querySelector('nav.jump ul').scrollWidth - document.querySelector('nav.jump ul').clientWidth - 1 : false;
      }, id);
      assert.ok(clear, `${theme}: ${id} is clear of the fade`);
    }
    // A wide window: everything fits, no fade.
    const wide = await open(theme, 1280);
    s = await state(wide);
    assert.equal(s.max <= 1, true);
    assert.deepEqual([s.start, s.end], [false, false], 'nothing to scroll: no fade');
    assert.equal(s.mask, 'none');
    await wide.locator('nav.jump').scrollIntoViewIfNeeded();
    await shot(wide, 'tabs-desktop', theme, await nav(wide));
  }
});

test('the tab being read comes back clear of the fade after the window narrows, and when clicked again; a free swipe is left alone', async t => {
  const t0 = now - 10 * 60000;
  const events = [{ t: 'started', ts: t0, started_at: new Date(t0).toISOString() }];
  for (let i = 0; i < 30; i++) events.push({ t: 'transcript', ts: t0 + (i * 6 + 4) * 1000, src: i % 2 ? 'them' : 'me', text: `Line ${i} of a synthetic call with enough words in it.`, start: t0 + i * 6000, end: t0 + (i * 6 + 4) * 1000 });
  events.push({ t: 'ended', ts: t0 + 200000, duration_sec: 200 });
  const html = renderSharedHtml(buildReview({ info: { meeting_id: 'tabs2', title: 'Synthetic tabs check', started_at: new Date(t0).toISOString(), ended_at: new Date(t0 + 200000).toISOString(), duration_sec: 200, status: 'done', export: { status: 'ready', stream_url: 'https://stream.example/a.m3u8' } }, events, summary: '## Overview\n\nA synthetic summary of the call.' }, { now, claudeApp: false }), { streamUrl: 'https://stream.example/a.m3u8' });
  const open = async (width, theme = 'light') => {
    const ctx = await browser.newContext({ colorScheme: theme, reducedMotion: 'reduce', viewport: { width, height: 640 } });
    t.after(() => ctx.close());
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    await p.route('**/*', route => route.abort());
    await p.setContent(html);
    return p;
  };
  // Room between the tab and each edge, less the fade where that edge fades: both at least 0 means whole and unfaded.
  const clearOf = (p, id) => p.evaluate((id) => {
    const list = document.querySelector('nav.jump ul');
    const u = list.getBoundingClientRect();
    const a = document.querySelector(`nav.jump a[href="#${id}"]`).getBoundingClientRect();
    return { left: a.left - u.left - (list.classList.contains('fade-start') ? 24 : 0), right: u.right - a.right - (list.classList.contains('fade-end') ? 24 : 0) };
  }, id);
  const nav = async (p) => { const b = await p.locator('nav.jump').boundingBox(); return { x: 0, y: Math.max(0, b.y - 8), width: p.viewportSize().width, height: b.height + 16 }; };
  const click = (p, id) => p.evaluate((id) => document.querySelector(`nav.jump a[href="#${id}"]`).click(), id);
  // Chosen wide, then the window narrows: the tab comes back clear of the 24 px fade, whole.
  for (const [id, width] of [['who', 440], ['transcript', 360]]) {
    for (const theme of ['light', 'dark']) {
      const p = await open(1280, theme);
      await click(p, id);
      await p.waitForTimeout(50);
      await p.setViewportSize({ width, height: 640 });
      await p.waitForFunction(() => true);
      await p.waitForTimeout(50);
      const c = await clearOf(p, id);
      assert.ok(c.left >= -1 && c.right >= -1, `${id} at 1280 then ${width}: whole and clear of any fade (${Math.round(c.left)}, ${Math.round(c.right)})`);
      await p.locator('nav.jump').scrollIntoViewIfNeeded();
      await shot(p, `tabs-resized-${id}-${width}`, theme, await nav(p));
    }
  }
  // At 360: a free swipe of the row stays where it was put, until the tab being read is clicked again.
  const p = await open(360);
  const ul = p.locator('nav.jump ul');
  await click(p, 'summary');
  await ul.evaluate((u) => { u.scrollLeft = 16; });
  await p.evaluate(() => window.dispatchEvent(new Event('scroll')));
  await p.waitForTimeout(80);
  assert.equal(await ul.evaluate((u) => Math.round(u.scrollLeft)), 16, 'a swipe is left alone');
  await click(p, 'summary');
  await p.waitForTimeout(50);
  const c = await clearOf(p, 'summary');
  assert.ok(c.left >= 0, `clicked again while active: brought back into view (${Math.round(c.left)})`);
  assert.equal(await ul.evaluate((u) => u.scrollLeft), 0, 'the first tab sits at the start of the row');
});
