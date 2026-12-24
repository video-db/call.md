#!/usr/bin/env node
// Native app-window walkthrough with synthetic calls; no account, recordings or VideoDB requests.
// ELECTRON=/path/to/electron node test/app-window-check.mjs
// Optional CALL_MD_SCREENSHOTS saves dark/light captures to a local evidence directory.
import '../recorder/test/temp.cjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { summaryBodyHash } = require('../recorder/lib/summary-ai');
const { SUMMARY_PLACEHOLDER } = require('../recorder/lib/export-md');
process.env.CALL_MD_ANALYTICS = '0';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.ELECTRON) throw new Error('Set ELECTRON to the Electron binary.');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-window-'));
const meetings = path.join(data, 'Calls'); fs.mkdirSync(meetings);
const id = '2026-12-09-0900-design-review';
const dir = path.join(meetings, id); fs.mkdirSync(dir);
const started = Date.parse('2026-12-09T09:00:00Z');
const markdown = '# Design review\n\n## Overview\nWe agreed to ship the small version.\n';
const info = { meeting_id: id, title: 'Design review', status: 'ended', started_at: new Date(started).toISOString(), ended_at: new Date(started + 60000).toISOString(), duration_sec: 60, collection_id: 'c123', capture_session_id: 'session123', export: { status: 'pending', stage: 'delivering', since: Date.now(), delivery: { state: 'sending', percent: 42 } } };
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
write(path.join(dir, 'info.json'), info);
fs.writeFileSync(path.join(dir, 'summary.md'), markdown);
const said = { at: 0.5, quote: 'Let’s ship the small version.' };
const summaryJson = { status: 'ready', at: Date.now(), markdown_hash: summaryBodyHash(markdown), summary: { overview: [{ text: 'We agreed to ship the small version.', ...said }], decisions: [{ text: 'Ship the small version first', ...said }],
  actionItems: [{ text: 'Send the deck to finance (Owner: Taylor)', ...said }, { text: 'Book the review room', ...said }], keyPoints: Array.from({ length: 12 }, (_, i) => ({ text: `Key point ${i + 1} about the pilot and its budget, written long enough to wrap`, ...said })) } };
write(path.join(dir, 'summary.json'), summaryJson);
fs.writeFileSync(path.join(dir, 'events.jsonl'), [
  { t: 'started', ts: started },
  { t: 'transcript', ts: started + 500, src: 'me', start: started + 500, end: started + 2000, text: 'Let’s ship the small version.' },
  { t: 'transcript', ts: started + 2000, src: 'them', start: started + 2000, end: started + 4000, who: 'speaker_a', text: 'Agreed. <img src=x onerror=alert(1)>' },
  { t: 'speaker', who: 'speaker_a', name: 'Taylor', by: 'you' },
  { t: 'pin', ts: started + 4500, at_sec: 1.5, src: 'them', who: 'speaker_a', text: 'Agreed. <img src=x onerror=alert(1)>' },
  { t: 'ended', ts: started + 60000 },
].map(JSON.stringify).join('\n'));
// A stand-in VideoDB on this computer, for the sidebar foot's credit balance once the check signs in with a key near its end.
const KEY = 'window-check-key-0123456789';
let usage = { credit_balance: 12.4 }, usageReads = 0;
const api = http.createServer((req, res) => {
  const ok = req.headers['x-access-token'] === KEY;
  const body = !ok ? null : req.url.startsWith('/user') ? { user_id: 'qa-user', email: 'qa@example.com', name: 'QA' } : req.url.startsWith('/billing/usage') ? (usageReads++, usage) : null;
  res.writeHead(body ? 200 : ok ? 404 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body ? { success: true, data: body } : { success: false, message: 'not here' }));
});
await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
// Claude saved as added by 2.0.9: it is set up (Call.md can't see inside the assistant), never Connected.
// Tips off until their own check at the end: a tip in the sidebar would come and go between the other checks.
write(path.join(data, 'settings.json'), { auth: { api_base: `http://127.0.0.1:${api.address().port}` }, appearance: 'dark', signin_prompted: true, summary: false, review: false, widget: { visible: true }, assistants: { claude: 'added', offered: true }, show_tips: false });
write(path.join(data, 'quit.json'), { at: new Date().toISOString() });
// Claude Code and Codex are on this computer (a home of their own, never the real one).
const agentsHome = path.join(data, 'home');
fs.mkdirSync(path.join(agentsHome, '.claude'), { recursive: true });
// Claude Code ships on, and this Mac's own Claude Code would answer for its signed-in account (`claude mcp list`):
// this walkthrough checks the windows with its fixtures, so its Claude Code uses stay off here. Their on state is
// checked against fakes in recorder/test (features, claude-direct, meetings-job) and test/assistants-check.mjs.
const CLAUDE_OFF = { CALL_MD_CLAUDE_MEETINGS: '0', CALL_MD_CLAUDE_MCP_CHECK: '0', CALL_MD_CLAUDE_ANSWERS: '0', CALL_MD_CLAUDE_SUMMARY: '0' };
fs.mkdirSync(path.join(agentsHome, '.codex'), { recursive: true });
// Codex's config, in that home, lists VideoDB's MCP server: ChatGPT's row says "Set up in Codex" (lib/codex-config.js).
fs.writeFileSync(path.join(agentsHome, '.codex', 'config.toml'), '[mcp_servers.videodb]\nurl = "https://mcp.videodb.io/mcp"\n');
const codexConfigBefore = fs.readFileSync(path.join(agentsHome, '.codex', 'config.toml'), 'utf8');
// Connected, while this file holds VideoDB's stand-in answer (development only; VideoDB has no such route yet).
const clientsFile = path.join(data, 'qa-connected-clients.json');
const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const child = spawn(process.env.ELECTRON, [`--remote-debugging-port=${port}`, path.join(ROOT, 'recorder'), `--data-dir=${data}`, `--runtime=${path.join(ROOT, 'recorder')}`, '--memory-credentials'], {
  env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'CLAUDE_CONFIG_DIR' && k !== 'CODEX_HOME')), CALL_MD_DEV: '1', CALL_MD_QA_NO_BROWSER: '1', ...CLAUDE_OFF, CALL_MD_MEETINGS_DIR: meetings, CALL_MD_APPS_DIR: path.join(data, 'Applications'), CALL_MD_AGENTS_HOME: agentsHome, CODEX_HOME: path.join(agentsHome, '.codex'), CALL_MD_QA_CONNECTED_CLIENTS: clientsFile, CALL_MD_ASSISTANT_APPS: 'chatgpt' }, stdio: 'ignore',
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser;
let page;
const shots = process.env.CALL_MD_SCREENSHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
// A capture of the window's pages: Settings is a page of its own over the main area, so it is drawn in where it shows.
async function shot(name) {
  if (!shots) return;
  await sleep(700); // page, tab and arrival motion settles
  const settings = page.context().pages().find(p => !p.isClosed() && p.url().endsWith('/settings.html'));
  const file = path.join(shots, `${name}.png`);
  if (!settings || !(await page.locator('.settings-content').count())) { await page.screenshot({ path: file }); return; }
  await sleep(500); // the tab's page fades in
  const image = (await settings.screenshot()).toString('base64');
  await page.evaluate(src => new Promise(done => {
    const img = document.createElement('img'), r = document.getElementById('content').getBoundingClientRect();
    img.id = 'shot-overlay'; Object.assign(img.style, { position: 'fixed', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, zIndex: 99 });
    img.onload = done; img.src = `data:image/png;base64,${src}`; document.body.append(img);
  }), image);
  await page.screenshot({ path: file });
  await page.evaluate(() => document.getElementById('shot-overlay').remove());
}
/**
 * Answer in Call.md (preview) on a call's page, and Who spoke with eight speakers and with two. Whether Answer in
 * Call.md is on comes from main in the window's state (answerHere), so the page runs in a window of its own with a
 * stand-in bridge that gives the call and the state wanted. The answer's states are set directly, as ui/ask-here.js
 * sets them.
 */
async function answerHereCheck(model, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-ask-here-'));
  fs.writeFileSync(path.join(dir, 'preload.cjs'), `// A stand-in for ui/preload.js: the page's questions are answered from window.qa, which the check sets.
const qa = window.qa = { state: null, model: null, asked: [], handlers: [] };
qa.emit = (message) => qa.handlers.forEach((handler) => handler(message));
window.callmd = {
  send(channel, message) { qa.asked.push(message); },
  on(channel, handler) { if (channel === 'app') qa.handlers.push(handler); },
  invoke(channel, message) {
    qa.asked.push(message);
    // Answers in Call.md: main's answer to a question (qa.askReply: a consent to ask first, or a token), and the
    // consent given, after which the question goes through.
    if (message.type === 'ask-here') return Promise.resolve(qa.askReply || { ok: true, token: 't1' });
    if (message.type === 'answer-here-consent') { qa.askReply = { ok: true, token: 't2' }; return Promise.resolve({ ok: true }); }
    if (message.type === 'summary-kept-seen') return Promise.resolve(qa.keptReply || { ok: true });
    return Promise.resolve(message.type === 'state' ? qa.state : message.type === 'call' ? qa.model : { ok: true });
  },
};`);
  fs.writeFileSync(path.join(dir, 'main.cjs'), `const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => new BrowserWindow({ width: 1120, height: 780, webPreferences: { preload: ${JSON.stringify(path.join(dir, 'preload.cjs'))}, contextIsolation: false, sandbox: false } })
  .loadFile(${JSON.stringify(path.join(ROOT, 'recorder', 'ui', 'app.html'))}));`);
  const harnessPort = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const harness = spawn(process.env.ELECTRON, [`--remote-debugging-port=${harnessPort}`, path.join(dir, 'main.cjs')], { stdio: 'ignore' });
  let cdp;
  try {
    for (let i = 0; i < 60; i++) { try { cdp = await chromium.connectOverCDP(`http://127.0.0.1:${harnessPort}`); break; } catch { await sleep(250); } }
    assert.ok(cdp, 'the stand-in window starts');
    let p;
    for (let i = 0; i < 40 && !(p = cdp.contexts()[0]?.pages().find(x => x.url().endsWith('/app.html'))); i++) await sleep(100);
    assert.ok(p);
    const pageErrors = []; p.on('pageerror', error => pageErrors.push(String(error)));
    await p.waitForFunction(() => window.qa && window.qa.handlers.length);
    const on = { on: true, ready: true, reason: null };
    const give = (patch) => p.evaluate(([state, patch]) => { window.qa.state = { ...state, ...patch }; window.qa.emit({ type: 'state', state: window.qa.state }); }, [state, patch]);
    await p.evaluate(([model, id]) => { window.qa.model = { ...model, embed: null }; window.qa.emit({ type: 'open', id }); }, [model, id]);
    await give({});
    await p.locator('#ask-form').waitFor();
    const rail = p.locator('#call-rail');
    // Both rail widths must leave the timer, info icon and actions on one line.
    const viewport = await p.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    for (const width of [340, 260]) {
      await p.setViewportSize({ ...viewport, width: width === 260 ? 880 : 1120 });
      assert.equal((await rail.boundingBox()).width, width);
      for (const both of [false, true]) {
        const grant = { id, until: Date.now() + 15 * 60000 };
        await give({ localMcp: { claude: { added: true }, chatgpt: { added: true }, grants: { codex: grant, ...(both && { claude: grant }) } } });
        const layout = await p.locator('#allow-row').evaluate(async row => {
          await document.fonts.ready;
          const rect = row.getBoundingClientRect();
          const who = row.querySelector('.allow-who');
          const parts = row.querySelectorAll('.target-mark, .allow-who, .allow-left, .info, .button, .more');
          return {
            height: rect.height, fits: row.scrollWidth <= row.clientWidth, clipped: who.scrollWidth > who.clientWidth,
            named: who.getClientRects().length > 0,
            centred: [...parts].filter(part => part.getClientRects().length).every(part => {
              const r = part.getBoundingClientRect();
              return Math.abs(r.top + r.height / 2 - rect.top - rect.height / 2) < 1;
            }),
          };
        });
        assert.equal(layout.height, 44);
        assert.ok(layout.fits && layout.centred, `Ask share row at ${width}px, both reading: ${both}`);
        assert.equal(layout.named, width === 340);
        if (width === 340) assert.equal(layout.clipped, false);
      }
    }
    await give({ localMcp: { chatgpt: { added: true }, grants: {} } });
    const connection = p.locator('#allow-row .allow-who');
    for (const width of [879, 880, 1120]) {
      await p.setViewportSize({ ...viewport, width });
      assert.equal(await connection.innerText(), width <= 880 ? 'ChatGPT' : 'ChatGPT and Codex');
      assert.equal(await connection.getAttribute('aria-label'), 'ChatGPT and Codex');
      assert.ok(await connection.evaluate(node => node.scrollWidth <= node.clientWidth));
    }
    await p.setViewportSize(viewport);
    await give({});
    const railShot = async (name) => { if (!shots) return; await sleep(400); await rail.screenshot({ path: path.join(shots, `${name}.png`) }); };
    const look = () => p.evaluate(() => {
      const $ = (id) => document.getElementById(id), seen = (n) => Boolean(n) && n.getClientRects().length > 0;
      const appBtn = $('ask-target-app'), hereBtn = $('ask-target-here');
      return {
        switchVisible: seen($('ask-target')), mode: $('ask-box').dataset.mode,
        appChecked: appBtn.getAttribute('aria-checked'), hereChecked: hereBtn.getAttribute('aria-checked'),
        appLabel: appBtn.textContent, hereLabel: hereBtn.textContent,
        disabled: $('ask-input').disabled, placeholder: $('ask-input').placeholder,
        suggestions: [...document.querySelectorAll('#ask-box .sugg button')].map((b) => b.disabled),
        hasFoot: Boolean(document.querySelector('#ask-box .askfoot')), hasOldToggle: Boolean($('ask-here-toggle')),
      };
    });
    // Off: single Ask field for Claude, with no target switch.
    assert.deepEqual(await look(), { switchVisible: false, mode: 'ask', appChecked: 'true', hereChecked: 'false', appLabel: 'Claude', hereLabel: 'Codex', disabled: false, placeholder: 'Ask Claude about this call', suggestions: [false, false, false], hasFoot: false, hasOldToggle: false });
    // On: one question field with a Claude | Codex switch in the Ask header.
    await give({ answerHere: on });
    const ids = await p.evaluate(() => ['ask-target', 'ask-target-app', 'ask-target-here', 'ask-form', 'ask-input', 'ask-go', 'ask-here-stop', 'ask-here-consent', 'ask-here-consent-ok', 'ask-here-consent-cancel', 'ask-here-answer', 'ask-here-q', 'ask-here-body', 'ask-here-meta', 'ask-here-fix', 'ask-here-copy', 'ask-here-open'].filter((id) => !document.querySelector(`#ask-box #${id}`)));
    assert.deepEqual(ids, [], 'every id ui/ask-here.js uses is in the Ask box');
    assert.equal(await p.locator('#ask-here-consent-text').count(), 1, 'one consent block, worded by main for the engine asking');
    assert.deepEqual(await look(), { switchVisible: true, mode: 'ask', appChecked: 'true', hereChecked: 'false', appLabel: 'Claude', hereLabel: 'Codex', disabled: false, placeholder: 'Ask Claude about this call', suggestions: [false, false, false], hasFoot: false, hasOldToggle: false });
    await p.locator('#ask-target-here').click();
    assert.deepEqual(await look(), { switchVisible: true, mode: 'here', appChecked: 'false', hereChecked: 'true', appLabel: 'Claude', hereLabel: 'Codex', disabled: false, placeholder: 'Ask Codex about this call', suggestions: [false, false, false], hasFoot: false, hasOldToggle: false });
    assert.equal(await p.locator('#ask-here-answer').isHidden(), true, 'no answer until a question');
    assert.equal(await p.locator('#ask-go').isDisabled(), true, 'Ask needs a question');
    // First use, every Claude flag off: main asks for Codex's consent first. Not now sends nothing; Answer with Codex
    // agrees once, and the question goes through.
    const asks = () => p.evaluate(() => window.qa.asked.filter((m) => m.type === 'ask-here' || m.type === 'answer-here-consent').map((m) => m.type));
    const CONSENT = 'Codex works in this call’s folder on your computer and is asked to read only its transcript and notes. What it reads goes to OpenAI under your Codex account. It can’t change anything.';
    await p.evaluate((text) => { window.qa.askReply = { ok: false, needsConsent: true, agent: 'codex', text }; }, CONSENT);
    await p.locator('#ask-input').fill('Who owns the deck?');
    await p.locator('#ask-input').press('Enter');
    await p.locator('#ask-here-consent').waitFor();
    assert.equal(await p.locator('#ask-here-consent-text').innerText(), CONSENT);
    assert.equal(await p.locator('#ask-here-consent-ok').innerText(), 'Answer with Codex');
    for (const scheme of ['light', 'dark']) { await p.emulateMedia({ colorScheme: scheme }); await railShot(`ask-here-consent-${scheme}`); }
    await p.locator('#ask-here-consent-cancel').click();
    await p.locator('#ask-here-consent').waitFor({ state: 'hidden' });
    assert.deepEqual(await asks(), ['ask-here'], 'Not now runs nothing');
    await p.locator('#ask-input').fill('Who owns the deck?');
    await p.locator('#ask-input').press('Enter');
    await p.locator('#ask-here-consent').waitFor();
    await p.locator('#ask-here-consent-ok').click();
    await p.locator('#ask-here-consent').waitFor({ state: 'hidden' });
    assert.deepEqual(await asks(), ['ask-here', 'ask-here', 'answer-here-consent', 'ask-here'], 'Answer with Codex agrees once, then the question goes through');
    await p.evaluate((text) => { window.qa.askReply = { ok: false, needsConsent: true, agent: 'codex', text }; }, CONSENT);
    await p.locator('#ask-input').fill('Engine switch check');
    await p.locator('#ask-input').press('Enter');
    await p.locator('#ask-here-consent').waitFor();
    await give({ answerHere: { ...on, agent: 'claude' }, features: { chat: { on: true, selected: 'claude-code', engines: [{ id: 'codex', name: 'Codex', state: 'ready' }, { id: 'claude-code', name: 'Claude Code', state: 'ready' }] } } });
    assert.equal(await p.locator('#ask-here-consent').isHidden(), true, 'engine change hides stale consent');
    await p.evaluate(() => document.getElementById('ask-here-consent-ok').click());
    assert.equal((await asks()).length, 5, 'stale consent cannot submit after engine change');
    await give({ answerHere: on });
    await p.evaluate(() => { window.qa.askReply = { ok: true, token: 't2' }; });
    assert.ok(p.url().endsWith('/app.html'), 'the form never leaves the page');
    for (const scheme of ['light', 'dark']) { await p.emulateMedia({ colorScheme: scheme }); await railShot(`ask-here-on-${scheme}`); }
    // The answer's states, as ui/ask-here.js sets them: its look comes from the class alone.
    const ANSWER = 'You agreed to ship the small version first.\n\n• Taylor sends the deck to finance (0:01).\n• The pilot\'s budget is still open.';
    const answer = (cls, { body = ANSWER, meta = '', stop = false } = {}) => p.evaluate(([cls, body, meta, stop]) => {
      const $ = (id) => document.getElementById(id), card = $('ask-here-answer'), seen = (n) => n.getClientRects().length > 0;
      card.hidden = false; card.className = `answer ${cls}`; $('ask-here-q').textContent = 'What did we decide, and who owns it?'; $('ask-here-body').textContent = body; $('ask-here-meta').textContent = meta; $('ask-here-stop').hidden = !stop;
      const color = (v) => { const i = document.createElement('i'); i.style.color = `var(${v})`; document.body.append(i); const c = getComputedStyle(i).color; i.remove(); return c; };
      const caret = getComputedStyle($('ask-here-body'), '::after'), dot = document.querySelector('.answer-dots i');
      return { dots: seen(dot) && getComputedStyle(dot).animationName, caret: caret.content !== 'none' && caret.animationName, body: seen($('ask-here-body')), line: seen($('ask-here-meta')),
        copy: seen($('ask-here-copy')), open: seen($('ask-here-open')) && $('ask-here-open').textContent, stop: seen($('ask-here-stop')), go: seen($('ask-go')),
        tone: { [color('--faint')]: 'faint', [color('--muted')]: 'muted', [color('--win-bad')]: 'bad' }[getComputedStyle($('ask-here-meta')).color] };
    }, [cls, body, meta, stop]);
    // Who answered, and where it went, is said once, on the answer's line.
    const looks = {
      thinking: [{ body: '', stop: true }, { dots: 'thinking', caret: false, body: false, line: false, copy: false, open: false, stop: true, go: false, tone: 'faint' }],
      streaming: [{ body: ANSWER.slice(0, 60), stop: true }, { dots: false, caret: 'caret', body: true, line: false, copy: false, open: false, stop: true, go: false, tone: 'faint' }],
      done: [{ meta: 'Answered by Codex · sent to OpenAI under your account' }, { dots: false, caret: false, body: true, line: true, copy: true, open: 'Open in Claude', stop: false, go: true, tone: 'faint' }],
      stopped: [{ body: ANSWER.slice(0, 60), meta: 'Stopped' }, { dots: false, caret: false, body: true, line: true, copy: true, open: 'Open in Claude', stop: false, go: true, tone: 'muted' }],
      failed: [{ body: '', meta: 'Sign in to Codex, then ask again.' }, { dots: false, caret: false, body: false, line: true, copy: false, open: 'Open in Claude', stop: false, go: true, tone: 'bad' }],
    };
    for (const scheme of ['light', 'dark']) {
      await p.emulateMedia({ colorScheme: scheme });
      for (const [cls, [given, expected]] of Object.entries(looks)) {
        assert.deepEqual(await answer(cls, given), expected, `${cls} (${scheme})`);
        await railShot(`ask-here-${cls}-${scheme}`);
      }
    }
    assert.equal((await answer('stopped', { body: '', meta: 'Stopped' })).copy, false, 'nothing to copy when stopped before any words');
    // Reduce Motion: the dots and the caret stay still.
    await p.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal((await answer('thinking', { body: '', stop: true })).dots, 'none');
    assert.equal((await answer('streaming', { body: ANSWER.slice(0, 60), stop: true })).caret, 'none');
    await p.emulateMedia({ reducedMotion: null });
    // Open in Claude: today's Ask, with the question asked here.
    await answer('done', { meta: 'Answered by Codex · sent to OpenAI under your account' });
    await p.locator('#ask-here-open').click();
    assert.ok(await p.evaluate((id) => window.qa.asked.some((m) => m.type === 'ask' && m.assistant === 'claude' && m.id === id && m.question === 'What did we decide, and who owns it?'), id), 'Open in Claude asks there');
    // A recording runs: the box waits for the call to end.
    await give({ answerHere: on, recording: { active: true, status: 'recording', elapsedSec: 754 } });
    assert.deepEqual(await look(), { switchVisible: true, mode: 'here', appChecked: 'false', hereChecked: 'true', appLabel: 'Claude', hereLabel: 'Codex', disabled: true, placeholder: 'Available after the call', suggestions: [true, true, true], hasFoot: false, hasOldToggle: false });
    assert.equal(await p.locator('#ask-go').isDisabled(), true);
    for (const scheme of ['light', 'dark']) { await p.emulateMedia({ colorScheme: scheme }); await railShot(`ask-here-recording-${scheme}`); }
    // Signing out with local chat on clears a cloud draft so Enter cannot send it to Codex.
    await give({ answerHere: on });
    await p.locator('#ask-target-app').click();
    await p.locator('#ask-input').focus();
    await p.locator('#ask-input').fill('Cloud draft before sign-out');
    assert.equal(await p.evaluate(() => document.activeElement === document.getElementById('ask-input')), true);
    await give({ account: { signedIn: false }, answerHere: on });
    assert.equal(await p.locator('#ask-box').getAttribute('data-mode'), 'here');
    assert.equal(await p.locator('#ask-input').inputValue(), '', 'signing out with local chat on clears a cloud draft');
    assert.equal(await p.evaluate(() => document.activeElement === document.getElementById('ask-input')), false, 'forced flip to local blurs Ask input');
    assert.equal(await p.locator('#ask-go').isDisabled(), true);
    await p.keyboard.press('Enter');
    await p.locator('#ask-input').press('Enter');
    assert.equal(await p.evaluate(() => window.qa.asked.some((m) => (m.type === 'ask' || m.type === 'ask-here') && m.question === 'Cloud draft before sign-out')), false, 'Enter cannot send cleared cloud draft to Codex');
    // Off again: single Ask field for Claude, local draft cleared, and no answer left on the page.
    await give({ answerHere: on });
    await p.locator('#ask-target-here').click();
    await p.locator('#ask-input').focus();
    await p.locator('#ask-input').fill('Local draft before disable');
    assert.equal(await p.evaluate(() => document.activeElement === document.getElementById('ask-input')), true);
    await give({});
    assert.equal(await p.locator('#ask-input').inputValue(), '', 'turning off local chat clears a local draft');
    assert.equal(await p.evaluate(() => document.activeElement === document.getElementById('ask-input')), false, 'forced flip to app blurs Ask input');
    assert.equal(await p.locator('#ask-go').isDisabled(), true);
    await p.keyboard.press('Enter');
    await p.locator('#ask-input').press('Enter');
    assert.equal(await p.evaluate(() => window.qa.asked.some((m) => m.type === 'ask' && m.question === 'Local draft before disable')), false, 'Enter cannot send cleared local draft to Claude');
    assert.deepEqual(await look(), { switchVisible: false, mode: 'ask', appChecked: 'true', hereChecked: 'false', appLabel: 'Claude', hereLabel: 'Codex', disabled: false, placeholder: 'Ask Claude about this call', suggestions: [false, false, false], hasFoot: false, hasOldToggle: false });
    assert.equal(await p.locator('#ask-here-answer').isHidden(), true);
    // Who spoke with eight speakers: compact (one bar, the top three and "+5 more"); a click opens every row by share,
    // another closes it; opening the call again starts compact. Two speakers: the compact form only, nothing to open.
    const openWith = async (m, line) => {
      await p.evaluate(([m, id]) => { window.qa.model = { ...m, embed: null }; window.qa.emit({ type: 'open', id }); }, [m, id]);
      await p.waitForFunction((line) => document.querySelector('#rail-rest .talk-line')?.textContent === line, line);
    };
    const talk = () => p.evaluate(() => {
      const head = document.querySelector('#rail-rest .talk-sum'), list = document.getElementById('talk-list'), seen = (n) => Boolean(n) && n.getClientRects().length > 0;
      return { button: head.tagName === 'BUTTON', expanded: head.getAttribute('aria-expanded'), chevron: seen(head.querySelector('.talk-chev')), segments: head.querySelectorAll('.talk-seg').length,
        you: Boolean(head.querySelector('.talk-seg.me')),
        list: seen(list), rows: list ? [...list.querySelectorAll('.talk-row .name')].map((n) => n.textContent) : [], height: Math.round(head.getBoundingClientRect().height) };
    });
    const speakers = [['Speaker A', 4], ['Speaker B', 4], ['Sarah', 36], ['Speaker D', 13], ['Bobby', 26], ['F', 4], ['Arjun', 5]];
    const many = { ...model, talkShareKnown: true, metrics: { heardSec: { me: 8, them: 92 }, talkRatio: { me: 0.08, them: 0.92 } }, people: speakers.map(([label, sec]) => ({ label, sec })) };
    const BY_SHARE = ['Sarah', 'Bobby', 'Speaker D', 'You', 'Arjun', 'Speaker A', 'Speaker B', 'F'];
    await openWith(many, 'Sarah 36% · Bobby 26% · Speaker D 13% · +5 more');
    const compact = await talk();
    assert.deepEqual({ ...compact, height: undefined }, { button: true, expanded: 'false', chevron: true, segments: 8, you: true, list: false, rows: BY_SHARE, height: undefined }, 'Who spoke opens compact');
    assert.ok(compact.height <= 48, `the compact form is short: ${compact.height}px`);
    for (const scheme of ['light', 'dark']) { await p.emulateMedia({ colorScheme: scheme }); await railShot(`who-spoke-compact-${scheme}`); }
    await p.locator('#rail-rest .talk-sum').click();
    assert.deepEqual(await talk().then(({ expanded, list }) => ({ expanded, list })), { expanded: 'true', list: true }, 'a click opens the rows, by share');
    for (const scheme of ['light', 'dark']) { await p.emulateMedia({ colorScheme: scheme }); await railShot(`who-spoke-open-${scheme}`); }
    await p.locator('#rail-rest .talk-sum').click();
    assert.deepEqual(await talk().then(({ expanded, list }) => ({ expanded, list })), { expanded: 'false', list: false }, 'another click closes them');
    await p.locator('#rail-rest .talk-sum').click();
    await openWith({ ...many, title: 'Design review again' }, 'Sarah 36% · Bobby 26% · Speaker D 13% · +5 more');
    assert.equal((await talk()).expanded, 'false', 'opening the call again starts compact');
    const two = { ...model, talkShareKnown: true, metrics: { heardSec: { me: 58, them: 42 }, talkRatio: { me: 0.58, them: 0.42 } }, people: [{ label: 'Taylor', sec: 42 }] };
    await openWith(two, 'You 58% · Taylor 42%');
    assert.deepEqual(await talk().then(({ button, chevron, segments, list }) => ({ button, chevron, segments, list })), { button: false, chevron: false, segments: 2, list: false }, 'two speakers: compact only');
    for (const scheme of ['light', 'dark']) { await p.emulateMedia({ colorScheme: scheme }); await railShot(`who-spoke-two-${scheme}`); }
    assert.deepEqual(pageErrors, []);
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    harness.kill('SIGTERM');
    await Promise.race([new Promise(resolve => harness.exitCode !== null || harness.signalCode !== null ? resolve() : harness.once('exit', resolve)), sleep(5000)]);
    if (harness.exitCode === null && harness.signalCode === null) harness.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/**
 * Calls list refresh (Option B): live recording row at the top of Today (even when empty), pill-free inline status
 * (sending < 100%, indeterminate Processing, status fade and failure), warm
 * 5-tint discs with app-icon hook, " · <app>" subtitles, grouped day sheets, Coming up and empty state.
 */
async function callsListRefreshCheck() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-list-refresh-'));
  fs.writeFileSync(path.join(dir, 'preload.cjs'), `const qa = window.qa = { state: null, sent: [], handlers: [] };
qa.emit = (message) => qa.handlers.forEach((handler) => handler(message));
window.callmd = {
  platform: 'darwin',
  send(channel, message) { qa.sent.push(message); },
  on(channel, handler) { if (channel === 'app') qa.handlers.push(handler); },
  invoke(channel, message) { qa.sent.push(message); return Promise.resolve(message.type === 'state' ? qa.state : { ok: true }); },
};`);
  fs.writeFileSync(path.join(dir, 'main.cjs'), `const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => new BrowserWindow({ width: 1180, height: 720, webPreferences: { preload: ${JSON.stringify(path.join(dir, 'preload.cjs'))}, contextIsolation: false, sandbox: false } })
  .loadFile(${JSON.stringify(path.join(ROOT, 'recorder', 'ui', 'app.html'))}));`);
  const harnessPort = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const harness = spawn(process.env.ELECTRON, [`--remote-debugging-port=${harnessPort}`, path.join(dir, 'main.cjs')], { stdio: 'ignore' });
  let cdp;
  try {
    for (let i = 0; i < 60; i++) { try { cdp = await chromium.connectOverCDP(`http://127.0.0.1:${harnessPort}`); break; } catch { await sleep(250); } }
    assert.ok(cdp, 'the calls list check window starts');
    let p;
    for (let i = 0; i < 40 && !(p = cdp.contexts()[0]?.pages().find(x => x.url().endsWith('/app.html'))); i++) await sleep(100);
    assert.ok(p);
    const pageErrors = []; p.on('pageerror', error => pageErrors.push(String(error)));
    await p.waitForFunction(() => window.qa && window.qa.handlers.length);
    const now = Date.now();
    const min = 60_000, day = 86_400_000;
    const svgIcon = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#2d8cff"/><circle cx="12" cy="12" r="5" fill="#fff"/></svg>').toString('base64');
    const calls = [
      { id: 'p1', title: 'Meeting at 10:44 PM', startedAt: now - 4 * min, durationSec: 62, state: 'processing', percent: 100, people: [], app: null },
      { id: 'r1', title: 'Email automation and storage migration', startedAt: now - 90 * min, durationSec: 1500, state: 'ready', hasPage: true, people: ['Speaker A'], app: 'Google Meet' },
      { id: 'r2', title: 'Zoom architecture check', startedAt: now - 120 * min, durationSec: 480, state: 'ready', people: ['Priya'], app: 'Zoom', appIcon: svgIcon },
      { id: 'f1', title: 'Meeting at 11:12 AM', startedAt: now - 180 * min, durationSec: 37, state: 'failed', people: [], app: null },
      { id: 'y1', title: 'Meeting at 6:57 PM', startedAt: now - day, durationSec: 60, state: 'ready', people: [], app: 'Zoom' },
      { id: 'e1', title: 'Launch call with Jordan', startedAt: now - 5 * day, durationSec: 720, state: 'ready', people: ['Jordan', 'Maya'], app: 'Microsoft Teams' },
      { id: 'w1', title: 'Vendor check-in', startedAt: now - 6 * day, durationSec: 540, state: 'ready', people: ['Nadia'], app: 'Webex Meetings' },
      { id: 't1', title: 'Support handoff', startedAt: now - 7 * day, durationSec: 420, state: 'ready', people: ['Sam'], app: 'Teams Meeting' },
    ];
    const meetings = {
      on: true,
      run: { state: 'ok', lastSuccess: { at: now - 2 * min, count: 2 }, nextAt: null },
      upcoming: [
        { id: 'ev1', title: 'Product Weekly', start: now + 12 * min, end: now + 42 * min, link: 'https://meet.google.com/abc-defg-hij', attendees: [{ name: 'Maya Lin' }, { name: 'Samir Rao' }], attendeeCount: 2 },
        { id: 'ev2', title: 'Customer Onboarding Review', start: now + day, end: now + day + 30 * min, link: 'https://zoom.us/j/123456', attendees: [{ name: 'Jordan Lee' }, { name: 'Priya Nair' }], attendeeCount: 2 },
      ],
    };
    const baseState = { account: { signedIn: true, email: 'alex@company.com' }, platform: 'darwin', features: { meetings }, calls, recording: { active: false, status: 'idle', elapsedSec: 0 } };
    const push = (patch) => p.evaluate((next) => { window.qa.state = next; window.qa.emit({ type: 'state', state: next }); }, { ...baseState, ...patch });
    const save = async (name) => { if (!shots) return; await sleep(220); await p.screenshot({ path: path.join(shots, `${name}.png`) }); };

    // 1. Live recording row + Coming up + Processing (no stuck 100%) + Failed + Avatars + grouped day sheets.
    await push({ recording: { active: true, paused: false, status: 'recording', elapsedSec: 84, title: 'Meeting at 10:48 PM' } });
    await p.locator('.call-row.live').waitFor();
    const liveInfo = await p.evaluate(() => {
      const row = document.querySelector('.call-row.live');
      const sheet = row.closest('.day-sheet');
      const dayHead = sheet.previousElementSibling;
      const afterStyle = getComputedStyle(dayHead, '::after');
      const proc = document.querySelector('[data-call-id="p1"] .status-slot.processing');
      const failed = document.querySelector('[data-call-id="f1"]');
      const spk = document.querySelector('[data-call-id="r1"]');
      const iconRow = document.querySelector('[data-call-id="r2"]');
      return {
        dayText: dayHead.textContent,
        hasHairline: afterStyle.height === '1px' && afterStyle.content !== 'none',
        liveRole: row.getAttribute('role'),
        liveHasRing: getComputedStyle(row.querySelector('.disc.live'), '::after').content !== 'none',
        wash: getComputedStyle(row).backgroundImage,
        timer: row.querySelector('.row-time').getAttribute('aria-label'),
        liveText: row.innerText,
        liveTime: row.querySelector('.row-time').textContent,
        procText: proc.textContent,
        procBg: getComputedStyle(proc).backgroundColor,
        failedMore: failed.querySelectorAll('.row-more').length,
        failedText: failed.querySelector('.status-slot.failed').textContent,
        spkDisc: spk.querySelector('.disc').textContent,
        spkSub: spk.querySelector('.row-title small').textContent,
        webexSub: document.querySelector('[data-call-id="w1"] .row-title small').textContent,
        teamsSub: document.querySelector('[data-call-id="t1"] .row-title small').textContent,
        iconImg: Boolean(iconRow.querySelector('.disc.icon-disc img')),
        soloWave: Boolean(document.querySelector('[data-call-id="p1"] .disc.stone svg')),
      };
    });
    assert.equal(liveInfo.dayText, 'Today');
    assert.equal(liveInfo.hasHairline, false, 'day headers end at their labels');
    assert.equal(liveInfo.liveRole, null, 'live row is not clickable');
    assert.equal(liveInfo.liveHasRing, false);
    assert.equal(liveInfo.wash, 'none');
    assert.doesNotMatch(liveInfo.liveText, /Recording|Now/);
    assert.equal(liveInfo.timer, `Recording, ${liveInfo.liveTime}`);
    const times = () => p.locator('.call-row').evaluateAll(rows => rows.map(row => {
      const time = row.querySelector('.row-time').getBoundingClientRect();
      const more = row.querySelector('.row-more');
      const rect = more.getBoundingClientRect();
      return [time.right, rect.x - time.right, getComputedStyle(more).opacity, getComputedStyle(row.querySelector('.row-time')).opacity];
    }));
    const before = await times();
    for (const row of before) assert.deepEqual(row, [before[0][0], 2, '1', '1']);
    const saved = p.locator('[data-call-id="r1"]');
    await saved.hover();
    assert.deepEqual(await times(), before);
    await p.locator('.call-row.live .row-more').click();
    assert.deepEqual(await p.locator('.row-menu button').allInnerTexts(), ['Pause', 'Stop recording', 'Rename']);
    assert.deepEqual(await times(), before);
    await p.keyboard.press('Escape');
    await p.mouse.move(0, 0);
    const wave = () => p.locator('.live-wave i').evaluateAll(bars => bars.map(n => getComputedStyle(n).animationName));
    assert.deepEqual(await wave(), Array(3).fill('idle-breath'));
    await p.evaluate(() => window.qa.emit({ type: 'speaking', speaking: true }));
    assert.deepEqual(await wave(), Array(3).fill('mic-activity'));
    await p.emulateMedia({ reducedMotion: 'reduce' });
    assert.deepEqual(await wave(), Array(3).fill('none'));
    await p.emulateMedia({ reducedMotion: 'no-preference' });
    await push({ recording: { active: true, paused: true, status: 'paused', elapsedSec: 84, speaking: true } });
    assert.deepEqual(await wave(), Array(3).fill('none'));
    await push({ recording: { active: true, paused: false, status: 'recording', elapsedSec: 84, title: 'Meeting at 10:48 PM' } });
    assert.equal(liveInfo.procText, 'Processing', 'no stuck 100%');
    assert.equal(liveInfo.procBg, 'rgba(0, 0, 0, 0)', 'processing status is pill-free');
    assert.equal(liveInfo.failedMore, 1);
    assert.equal(liveInfo.failedText, 'Couldn’t process');
    assert.equal(liveInfo.spkDisc, 'S', 'uses the first other person initial');
    assert.equal(liveInfo.spkSub, '25 min·You, Speaker A · Google Meet');
    assert.equal(liveInfo.webexSub, '9 min·You, Nadia · Webex Meetings');
    assert.equal(liveInfo.teamsSub, '7 min·You, Sam · Teams Meeting');
    assert.equal(liveInfo.iconImg, true, 'appIcon hook renders an image disc');
    assert.equal(liveInfo.soloWave, true, 'solo row without app icon uses the quiet waveform disc');

    const clockBefore = await p.locator('#live-row-clock').textContent();
    await p.waitForFunction((before) => {
      const el = document.getElementById('live-row-clock');
      return Boolean(el && el.textContent !== before);
    }, clockBefore, { timeout: 4000 });
    const clockAfter = await p.locator('#live-row-clock').textContent();
    assert.notEqual(clockAfter, clockBefore, 'live row elapsed time counts up');

    const callsBeforeClick = await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'call').length);
    await p.locator('.call-row.live').click();
    assert.equal(await p.locator('#view-title').textContent(), 'Calls', 'clicking live row stays on Calls');
    assert.equal(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'call').length), callsBeforeClick);
    await p.mouse.move(0, 0);

    for (const scheme of ['dark', 'light']) { await p.emulateMedia({ colorScheme: scheme }); await save(`calls-list-live-${scheme}`); }

    // 2. Sending includes progress. No number at 0 or 100%.
    const sendingCalls = calls.map((c) => c.id === 'p1' ? { ...c, percent: 42 } : c.id === 'y1' ? { ...c, state: 'processing', percent: 0 } : c);
    await push({ calls: sendingCalls });
    await p.waitForFunction(() => /42%/.test(document.querySelector('[data-call-id="p1"] .status-slot.processing')?.textContent || ''));
    assert.equal(await p.locator('[data-call-id="y1"] .status-slot.processing').textContent(), 'Processing', '0% shows no number');
    const procLayout = await p.locator('[data-call-id="p1"] .status-slot.processing').evaluate((n) => ({
      bg: getComputedStyle(n).backgroundColor,
      label: n.getAttribute('aria-label'), text: n.textContent,
    }));
    assert.deepEqual(procLayout, { bg: 'rgba(0, 0, 0, 0)', label: 'Processing 42%', text: 'Sending 42%' });
    await p.mouse.move(0, 0);
    for (const scheme of ['dark', 'light']) { await p.emulateMedia({ colorScheme: scheme }); await save(`calls-list-sending-${scheme}`); }

    // 3. Both failed and processing rows have a menu.
    const failedRow = p.locator('[data-call-id="f1"]');
    const pending = p.locator('[data-call-id="p1"]');
    const timeRight = () => pending.locator('.row-time').evaluate(n => n.getBoundingClientRect().right);
    const anchor = await timeRight();
    await pending.locator('.row-more').click();
    assert.deepEqual(await p.locator('.row-menu button:disabled small').allInnerTexts(), ['No page yet']);
    await p.keyboard.press('Escape');
    await failedRow.locator('.row-more').click();
    assert.deepEqual(await p.locator('.row-menu button').allInnerTexts(), ['Rename']);
    await p.keyboard.press('Escape');
    assert.equal(await p.evaluate(() => window.qa.sent.some(m => m.type === 'delete-call')), false);
    await saved.locator('.row-more').click();
    await p.locator('.row-menu button').first().click();
    await p.locator('.rename-call').fill('Draft');
    await p.keyboard.press('Escape');
    assert.equal(await p.locator('.rename-call').count(), 0);

    // 3b. ⋯ is reachable with Tab, opens with Enter or Space, and re-renders keep focus on the same action by call id.
    const r1Row = p.locator('[data-call-id="r1"]');
    await r1Row.focus();
    await p.keyboard.press('Tab');
    assert.equal(await p.evaluate(() => document.activeElement === document.querySelector('[data-call-id="r1"] .row-more')), true, 'Tab reaches ⋯ on a saved row');
    await p.keyboard.press('Enter');
    assert.deepEqual(await p.locator('.row-menu button').allInnerTexts(), ['Rename', 'Copy link'], 'Enter opens ⋯ menu');
    await p.keyboard.press('Escape');
    assert.equal(await p.evaluate(() => document.activeElement === document.querySelector('[data-call-id="r1"] .row-more')), true, 'Escape returns focus to ⋯');
    await p.keyboard.press('Space');
    assert.deepEqual(await p.locator('.row-menu button').allInnerTexts(), ['Rename', 'Copy link'], 'Space opens ⋯ menu');
    await p.keyboard.press('Escape');
    await push({ calls: sendingCalls.map((c) => (c.id === 'p1' ? { ...c, percent: 55 } : c)) });
    await p.waitForFunction(() => /55%/.test(document.querySelector('[data-call-id="p1"] .status-slot.processing')?.textContent || ''));
    assert.equal(await p.evaluate(() => document.activeElement === document.querySelector('[data-call-id="r1"] .row-more')), true, 're-render keeps focus on ⋯ for r1');
    await failedRow.locator('.row-more').focus();
    await push({ calls: sendingCalls.map((c) => (c.id === 'p1' ? { ...c, percent: 68 } : c)) });
    await p.waitForFunction(() => /68%/.test(document.querySelector('[data-call-id="p1"] .status-slot.processing')?.textContent || ''));
    assert.equal(await p.evaluate(() => document.activeElement === document.querySelector('[data-call-id="f1"] .row-more')), true, 're-render keeps focus on ⋮ for f1');

    // 4. Ready settle (status alone fades) and Coming up not-connected card.
    const readyCalls = calls.map((c) => c.id === 'p1' ? { ...c, state: 'ready', percent: 100 } : c);
    await push({ calls: readyCalls, features: { meetings: { on: false, configured: false } } });
    assert.equal(await timeRight(), anchor);
    const status = pending.locator('.status-slot');
    assert.equal(await status.evaluate(n => getComputedStyle(n).animationDuration), '0.2s');
    await sleep(260);
    assert.equal(await status.evaluate(n => getComputedStyle(n).opacity), '0');
    assert.equal(await timeRight(), anchor);
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await push({ calls: sendingCalls });
    await push({ calls: readyCalls, features: { meetings: { on: false, configured: false } } });
    assert.deepEqual(await status.evaluate(n => [getComputedStyle(n).animationName, getComputedStyle(n).opacity]), ['none', '0']);
    assert.equal(await timeRight(), anchor);
    await p.emulateMedia({ reducedMotion: 'no-preference' });
    assert.equal(await p.locator('.cu-row.setup').count(), 1, 'Coming up shows Connect your calendar');
    for (const scheme of ['dark', 'light']) { await p.emulateMedia({ colorScheme: scheme }); await save(`calls-list-setup-ready-${scheme}`); }

    // 5. Live row with no saved calls shows Today + live row instead of empty state, and filtering it out shows "No calls match".
    await push({ calls: [], recording: { active: true, paused: false, status: 'recording', elapsedSec: 12, title: 'Meeting' } });
    await p.locator('.call-row.live').waitFor();
    assert.equal(await p.locator('.empty').count(), 0, 'first live recording replaces empty state');
    await p.locator('#call-search').fill('budget');
    assert.equal(await p.locator('.empty').count(), 0, 'filtered live row never falls back to idle empty state');
    assert.equal(await p.locator('.no-match').textContent(), 'No calls match “budget”');
    assert.equal(await p.locator('.record:enabled').count(), 0, 'no enabled Record a call button while recording runs');
    await p.mouse.move(0, 0);
    for (const scheme of ['dark', 'light']) { await p.emulateMedia({ colorScheme: scheme }); await save(`calls-list-filtered-live-${scheme}`); }
    await p.locator('#call-search').fill('');

    // 6. Starting with no saved calls never enables Record a call; idle empty state enables it.
    await push({ calls: [], recording: { active: false, status: 'starting', elapsedSec: 0 }, features: { meetings: { on: false, configured: false } } });
    await p.locator('.empty').waitFor();
    assert.equal(await p.locator('.record:enabled').count(), 0, 'Record a call stays disabled while starting');
    await push({ calls: [], recording: { active: false, status: 'idle', elapsedSec: 0 }, features: { meetings: { on: false, configured: false } } });
    await p.locator('.empty').waitFor();
    assert.match(await p.locator('.empty h2').textContent(), /Your calls will show up here/);
    assert.equal(await p.locator('#record').isEnabled(), true);
    assert.equal(await p.locator('.empty .record').isEnabled(), true);
    for (const scheme of ['dark', 'light']) { await p.emulateMedia({ colorScheme: scheme }); await save(`calls-list-empty-${scheme}`); }

    // At minimum size only the cards scroll. Tab must bring the top of the checklist back into view.
    await p.setViewportSize({ width: 880, height: 440 });
    const steps = require('../recorder/lib/education').STEPS;
    const sidebarState = { calls: [], education: { steps }, updates: { state: 'ready', version: '2.3.0' }, credit: { amount: '$0.50', low: true } };
    await push(sidebarState);
    const cards = p.locator('.sidebar-cards');
    await p.waitForFunction(() => document.querySelector('.sidebar-cards').scrollTop > 0);
    const reachable = selector => p.locator(selector).evaluate(el => {
      const r = el.getBoundingClientRect();
      const clip = el.closest('.sidebar-cards')?.getBoundingClientRect();
      return r.top >= (clip?.top ?? 0) - 1 && r.bottom <= (clip?.bottom ?? innerHeight) + 1 &&
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });
    for (const sel of ['#update-restart', '#add-credit', '#nav-help', '#settings']) assert.ok(await reachable(sel), sel);
    const bottom = await cards.evaluate(c => c.scrollTop);
    const resize = async height => {
      await p.setViewportSize({ width: 880, height });
      await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    };
    await cards.evaluate(c => { c.scrollTop = 0; });
    await resize(688);
    await resize(440);
    assert.equal(await cards.evaluate(c => c.scrollTop), 0, 'resizing preserves the checklist reader’s position');
    await cards.evaluate(c => { c.scrollTop = c.scrollHeight; });
    await p.locator('#nav-connect').focus();
    for (const sel of ['.gs-close', ...steps.map(() => '.gs-step'), '.gs-sample', '#update-restart', '#add-credit', '#nav-help', '#settings']) {
      await p.keyboard.press('Tab');
      assert.ok(await reachable(sel + ':focus'), sel);
      if (sel === '.gs-close') {
        assert.ok(await cards.evaluate(c => c.scrollTop) < bottom);
        await resize(480);
        await resize(440);
        assert.ok(await reachable('.gs-close:focus'), 'resizing keeps the focused checklist control visible');
      }
      if (sel === '#nav-help') {
        await p.keyboard.press('Enter');
        assert.ok(await reachable('#help-menu'));
        await p.keyboard.press('Escape');
      }
    }
    await p.keyboard.press('Enter');
    assert.equal(await p.evaluate(() => window.qa.sent.at(-1).type), 'settings');

    // Settings coach visible on open at minimum height. A Playwright click would scroll its target into view.
    await cards.evaluate(c => { c.scrollTop = 0; });
    const step = p.getByRole('button', { name: 'Choose where calls open' });
    assert.ok(await reachable('.gs-step[aria-label="Choose where calls open"]'));
    await step.evaluate(el => { el.focus({ preventScroll: true }); el.click(); });
    assert.ok(await p.evaluate(() => window.qa.sent.some(m => m.type === 'education-point' && m.step === 'open-calls')));
    const { POINTERS } = require('../recorder/lib/education');
    const pointer = { step: 'open-calls', view: 'settings', ...POINTERS['open-calls'] };
    await p.evaluate(() => window.qa.emit({ type: 'open', view: 'settings', tab: 'general' }));
    await push({ ...sidebarState, education: { steps, pointer } });
    const coach = cards.locator('#edu-coach.docked');
    await coach.waitFor();
    assert.equal(await coach.locator('.button.primary').textContent(), 'Done');
    assert.ok(await reachable('#edu-coach .edu-body'), 'Settings coach body is visible on open');
    assert.ok(await reachable('#edu-coach .button.primary'), 'Done is visible on open');
    assert.ok(await step.evaluate(el => document.activeElement === el), 'revealing the coach leaves focus in place');
    await cards.evaluate(c => { c.scrollTop = 0; });
    await push({ ...sidebarState, education: { steps, pointer } });
    await push({ ...sidebarState, education: { steps: steps.map(s => ({ ...s, done: s.id === 'record' })), pointer } });
    await resize(440);
    assert.equal(await cards.evaluate(c => c.scrollTop), 0, 'refresh and checklist rebuild respect the reader’s scroll');

    await push({ calls: [], tip: { id: 'connect', title: 'Ask about any call', line: 'Connect Claude or ChatGPT to your calls.' } });
    assert.equal(await cards.locator('.tip-close').getAttribute('title'), 'Close', 'native tooltip escapes the scroller');
    assert.equal(await cards.locator('.info, .tipped, [role="menu"], [role="tooltip"]').count(), 0);

    assert.deepEqual(pageErrors, []);
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    harness.kill('SIGTERM');
    await Promise.race([new Promise(resolve => harness.exitCode !== null || harness.signalCode !== null ? resolve() : harness.once('exit', resolve)), sleep(5000)]);
    if (harness.exitCode === null && harness.signalCode === null) harness.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/**
 * Rewrite the summary on a call's page: composer open, chip append, submit, running spinner and sweep, version 2
 * arrival with extra section and custom order, switching back to version 1 (click and arrows), failure notice,
 * edited/sample hide, signed-out fade, low-credit row, keyboard shortcuts, and the language picker.
 */
async function summaryRewriteCheck(baseState) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-rewrite-ui-'));
  fs.writeFileSync(path.join(dir, 'preload.cjs'), `const qa = window.qa = { state: null, model: null, asked: [], handlers: [] };
qa.emit = (message) => qa.handlers.forEach((handler) => handler(message));
window.callmd = {
  send(channel, message) { qa.asked.push(message); },
  on(channel, handler) { if (channel === 'app') qa.handlers.push(handler); },
  invoke(channel, message) {
    qa.asked.push(message);
    if (message.type === 'rewrite-summary') return Promise.resolve(qa.rewriteReply || { ok: true });
    if (message.type === 'summary-version') return Promise.resolve(qa.versionReply || { ok: true });
    if (message.type === 'summary-kept-seen') return Promise.resolve(qa.keptReply || { ok: true });
    return Promise.resolve(message.type === 'state' ? qa.state : message.type === 'call' ? qa.model : { ok: true });
  },
};`);
  fs.writeFileSync(path.join(dir, 'main.cjs'), `const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => new BrowserWindow({ width: 1180, height: 760, webPreferences: { preload: ${JSON.stringify(path.join(dir, 'preload.cjs'))}, contextIsolation: false, sandbox: false } })
  .loadFile(${JSON.stringify(path.join(ROOT, 'recorder', 'ui', 'app.html'))}));`);
  const harnessPort = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const harness = spawn(process.env.ELECTRON, [`--remote-debugging-port=${harnessPort}`, path.join(dir, 'main.cjs')], { stdio: 'ignore' });
  let cdp;
  try {
    for (let i = 0; i < 60; i++) { try { cdp = await chromium.connectOverCDP(`http://127.0.0.1:${harnessPort}`); break; } catch { await sleep(250); } }
    assert.ok(cdp, 'the rewrite stand-in window starts');
    let p;
    for (let i = 0; i < 40 && !(p = cdp.contexts()[0]?.pages().find(x => x.url().endsWith('/app.html'))); i++) await sleep(100);
    assert.ok(p);
    const pageErrors = []; p.on('pageerror', error => pageErrors.push(String(error)));
    await p.waitForFunction(() => window.qa && window.qa.handlers.length);

    const callId = 'rewrite-fixture-1';
    const v1Summary = {
      overview: [{ text: 'Agreed to shorten first-run setup from five steps to two, connect calendar early, and review activation cohorts on Friday.', at: 158, quote: 'Let us shorten setup to two steps and review cohorts Friday.' }],
      decisions: [
        { text: 'Lead with calendar connection, then an inline microphone check.', at: 258, quote: 'Calendar first, then inline mic check.' },
        { text: 'Roll out the guided checklist behind a beta flag on Tuesday.', at: 1270, quote: 'Beta flag on Tuesday.' },
      ],
      actionItems: [
        { text: 'Trim onboarding copy for the two-step flow (Owner: Maya Lin)', at: 45, quote: 'Maya will trim onboarding copy.' },
        { text: 'Wire guided checklist beta flag (Owner: Samir Patel)', at: 810, quote: 'Samir is wiring the beta flag.' },
      ],
      keyPoints: [
        { text: 'Trial activation lifts 34% when calendar syncs on day one.', at: 765, quote: 'Activation lifts 34 percent with day-one sync.' },
      ],
    };
    const v2Summary = {
      overview: [{ text: 'La configuración se reduce a dos pasos, empezando por el calendario. La versión beta llega el martes.', at: 158, quote: 'Shorten setup to two steps.' }],
      decisions: [
        { text: 'Conectar primero el calendario y comprobar el micrófono en el mismo paso.', at: 258, quote: 'Calendar first, then inline mic check.' },
      ],
      actionItems: [
        { text: 'Acortar las instrucciones de configuración a dos pasos.', at: 45, quote: 'Trim onboarding copy.' },
        { text: 'Activar la lista de comprobación guiada antes del martes.', at: 810, quote: 'Wire the beta flag.' },
      ],
      keyPoints: [],
      extra: {
        title: 'Riesgos',
        items: [
          { text: 'Los permisos del calendario podrían reducir la tasa de finalización del primer día.', at: 362, quote: 'Prompts could drop completion.' },
          { text: 'El lanzamiento de la beta coincide con la prueba de precios.', at: 1184, quote: 'Watch the pricing test overlap.' },
        ],
      },
      order: ['actionItems', 'extra', 'decisions'],
    };
    const baseModel = {
      id: callId,
      title: 'Q1 Onboarding & Trial Flow',
      startedAt: Date.parse('2026-12-21T15:00:00Z'),
      durationSec: 1680,
      windowApp: 'Google Meet',
      attendees: ['Maya Lin', 'Samir Patel'],
      hasSpeech: true,
      segments: [],
      metrics: null,
      recording: { status: 'ready', playerUrl: 'https://player.videodb.io/watch?v=fixture123' },
      embed: null,
      ticks: [],
      pins: [],
      summaryData: { status: 'ready', summary: v1Summary },
      summaryVersions: { count: 1, current: 0, list: [{ at: 1000, instruction: null }] },
      summaryRewrite: { can: true, running: false, why: null },
      summaryRecent: ['For the sales team'],
      summaryLanguage: { selected: 'fr', choices: require('../recorder/lib/languages').LANGUAGES },
      summaryEngine: { id: 'videodb', note: 'Uses your VideoDB credits, the same as one summary.' },
    };
    const stateBase = {
      ...baseState,
      platform: 'darwin',
      account: { email: 'alex@company.com', signedIn: true },
      credit: { amount: '$12.40', low: false },
      calls: [{ id: callId, title: baseModel.title, startedAt: baseModel.startedAt, durationSec: baseModel.durationSec, app: 'Google Meet', state: 'ready' }],
      education: { ...baseState.education, dismissed: true, pointer: null },
    };
    const setModel = (patch) => p.evaluate((next) => { window.qa.model = next; window.qa.emit({ type: 'refresh' }); }, { ...baseModel, ...patch });
    const setState = (patch) => p.evaluate((next) => { window.qa.state = next; window.qa.emit({ type: 'state', state: next }); }, { ...stateBase, ...patch });
    const saveShot = async (name) => {
      if (!shots) return;
      await sleep(360);
      await p.screenshot({ path: path.join(shots, `${name}.png`) });
    };

    await p.evaluate(([model, state, callId]) => {
      window.qa.model = model;
      window.qa.state = state;
      window.qa.emit({ type: 'state', state });
      window.qa.emit({ type: 'open', id: callId });
    }, [baseModel, stateBase, callId]);
    await p.locator('#rewrite-btn').waitFor();
    assert.equal(await p.locator('#summary-versions').isHidden(), true, 'single version hides switcher');
    assert.equal(await p.locator('#rewrite-composer').evaluate((n) => n.inert), true, 'closed composer is inert');

    // Open composer, check chips, engine note, shortcut, language picker, and low-credit row.
    await p.locator('#rewrite-btn').click();
    await p.waitForFunction(() => document.getElementById('rewrite-composer').classList.contains('open'));
    const language = p.locator('#rewrite-language');
    const menu = p.locator('#rewrite-languages');
    assert.equal(await language.getAttribute('aria-label'), 'Summary language: French');
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await language.press('Enter');
    assert.equal(await language.evaluate((n) => n.offsetHeight), 28);
    assert.deepEqual(await menu.evaluate((n) => [n.offsetWidth, n.offsetHeight, n.scrollHeight > n.clientHeight, getComputedStyle(n).animationName]), [190, 220, true, 'none']);
    await p.emulateMedia({ reducedMotion: 'no-preference' });
    assert.equal(await menu.locator('[aria-selected=true]').innerText(), 'French');
    await p.keyboard.press('Escape');
    assert.ok(await menu.isHidden());
    assert.ok(await p.locator('#rewrite-input').isVisible());
    await language.click();
    await p.locator('#rewrite-input').click({ position: { x: 300, y: 20 } });
    assert.ok(await menu.isHidden());
    assert.deepEqual(await p.locator('#rewrite-chips .chip').allTextContents(), ['Shorter', 'Add risks', 'Owners and dates', 'Action items first', 'For the sales team']);
    assert.equal(await p.locator('#rewrite-cost-info').getAttribute('data-tip'), 'Uses your VideoDB credits, the same as one summary.');
    assert.equal(await p.locator('#rewrite-kbd').textContent(), '⌘↩');
    assert.equal(await p.locator('#rewrite-low-credit').isHidden(), true);

    await setState({ credit: { amount: '$0.40', low: true } });
    await p.waitForFunction(() => !document.getElementById('rewrite-low-credit').hidden);
    await setModel({ summaryEngine: { id: 'codex', note: 'Uses your Codex on this computer.' } });
    await p.waitForFunction(() => document.getElementById('rewrite-low-credit').hidden);
    await setModel({ summaryEngine: { id: 'videodb', note: 'Uses your VideoDB credits, the same as one summary.' } });
    await p.waitForFunction(() => !document.getElementById('rewrite-low-credit').hidden);
    await setState({ platform: 'win32', credit: { amount: '$0.40', low: true } });
    assert.equal(await p.locator('#rewrite-kbd').textContent(), 'Ctrl+Enter');
    // The composer wraps by available space. Exercise both sides of the call grid's width change.
    const viewport = await p.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const email = 'product.research.and.development@example.com';
    await setState({ platform: 'win32', account: { signedIn: true, email }, credit: { amount: '$12.40', low: false } });
    await language.press('Enter');
    await p.keyboard.press('Home');
    await p.keyboard.press('Enter');
    assert.equal(await language.getAttribute('aria-label'), 'Summary language: Automatic');
    for (const width of [721, 881, 1180]) {
      await p.setViewportSize({ width, height: 760 });
      const layout = await p.locator('#rewrite-composer').evaluate(async card => {
        await document.fonts.ready;
        const pane = card.closest('.call-body'), box = card.getBoundingClientRect();
        const lang = card.querySelector('.rewrite-language-label'), acts = card.querySelector('.crow-acts');
        const controls = card.querySelectorAll('#rewrite-language, #rewrite-cost-info, #rewrite-kbd, .rewrite-cancel, #rewrite-submit');
        return {
          paneFits: pane.scrollWidth === pane.clientWidth,
          tabsFit: [...pane.querySelectorAll('[role=tab]')].every(tab => {
            const r = tab.getBoundingClientRect(), left = pane.getBoundingClientRect().left;
            return r.left >= left && r.right <= left + pane.clientWidth;
          }),
          controlsFit: controls.length === 5 && [...controls].every(el => {
            if (el.id === 'rewrite-kbd' && !el.offsetWidth) return true;
            const r = el.getBoundingClientRect();
            return r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom;
          }),
          fullLabel: lang.scrollWidth === lang.clientWidth && getComputedStyle(lang).whiteSpace === 'nowrap',
          hint: Boolean(card.querySelector('#rewrite-kbd').offsetWidth),
          wrapped: acts.getBoundingClientRect().top >= lang.getBoundingClientRect().bottom,
        };
      });
      assert.deepEqual(layout, { paneFits: true, tabsFit: true, controlsFit: true, fullLabel: true, hint: width !== 721, wrapped: width !== 1180 }, 'Rewrite at ' + width);
      if (width === 721) {
        assert.ok(await p.locator('#account-label').evaluate(label =>
          label.closest('.sidebar').getBoundingClientRect().width <= 181 &&
          label.scrollWidth > label.clientWidth && getComputedStyle(label).textOverflow === 'ellipsis'
        ), 'a long address truncates inside the sidebar');
        assert.equal(await p.locator('#account-label').getAttribute('title'), email);
        await language.press('Enter');
        assert.ok(await menu.evaluate(el => {
          const r = el.getBoundingClientRect(), box = el.closest('.composer').getBoundingClientRect();
          return r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom;
        }), 'the language list fits inside the composer');
        await p.keyboard.press('Escape');
      }
    }
    await p.setViewportSize(viewport);
    await language.press('Enter');
    await menu.getByRole('option', { name: 'French' }).click();
    await setState({ platform: 'darwin', credit: { amount: '$0.40', low: true } });
    await p.locator('#rewrite-add-credit').click();
    assert.equal(await p.evaluate(() => window.qa.asked.some((m) => m.type === 'credits')), true, 'Add credit uses sidebar credits action');

    // Light & dark composer captures (with low-credit row visible).
    for (const scheme of ['light', 'dark']) {
      await p.emulateMedia({ colorScheme: scheme });
      await saveShot(`rewrite-composer-${scheme}`);
    }
    await setState({ credit: { amount: '$12.40', low: false } });

    // Esc closes composer, keeps the call page open, and returns focus to Rewrite.
    await p.keyboard.press('Escape');
    await p.waitForFunction(() => !document.getElementById('rewrite-composer').classList.contains('open'));
    assert.equal(await p.locator('#call-title').isVisible(), true, 'Esc does not leave the call page');
    assert.equal(await p.evaluate(() => document.activeElement?.id), 'rewrite-btn');

    // Reopen, click two chips, and submit via Meta+Enter.
    await p.locator('#rewrite-btn').click();
    await p.waitForFunction(() => document.getElementById('rewrite-composer').classList.contains('open'));
    await p.locator('#rewrite-chips .chip', { hasText: 'Add risks' }).click();
    await p.locator('#rewrite-chips .chip', { hasText: 'Action items first' }).click();
    assert.equal(await p.locator('#rewrite-input').inputValue(), 'Add risks, action items first');
    await language.press('Enter');
    await p.keyboard.press('ArrowUp');
    await p.keyboard.press('Enter');
    assert.equal(await language.getAttribute('aria-label'), 'Summary language: Spanish');
    const platforms = [['darwin', 'mac'], ['win32', 'win'], ['linux', 'linux']];
    for (const [platform, name] of platforms) {
      await setState({ platform });
      await language.click();
      assert.equal(await menu.locator('[aria-selected=true]').innerText(), 'Spanish');
      for (const scheme of ['light', 'dark']) {
        await p.emulateMedia({ colorScheme: scheme });
        await saveShot(`rewrite-menu-${name}-${scheme}`);
      }
      await p.keyboard.press('Escape');
    }
    await setState({ platform: 'darwin' });
    await p.locator('#rewrite-input').press('Meta+Enter');
    await p.waitForFunction(() => !document.getElementById('rewrite-composer').classList.contains('open'));
    const submitted = await p.evaluate(() => window.qa.asked.find((m) => m.type === 'rewrite-summary'));
    assert.deepEqual(submitted, { type: 'rewrite-summary', id: callId, instruction: 'Add risks, action items first', chips: ['Add risks', 'Action items first'], language: 'es' });

    // Running state: spinner, dimmed body with sweep, Rewrite disabled.
    await setModel({ summaryRewrite: { can: false, running: true, why: null } });
    await p.waitForFunction(() => !document.getElementById('rewrite-status').hidden && document.getElementById('summary-body').classList.contains('busy') && document.getElementById('rewrite-btn').disabled);
    assert.equal(await p.locator('#rewrite-status').innerText(), 'Rewriting…');
    for (const scheme of ['light', 'dark']) {
      await p.emulateMedia({ colorScheme: scheme });
      await saveShot(`rewrite-running-${scheme}`);
    }

    // Version 2 arrives: custom order, extra section with dot rows, Rewritten subline, aria-live once.
    const v2Model = {
      summaryData: { status: 'ready', summary: v2Summary },
      summaryVersions: { count: 2, current: 1, list: [{ id: 'v1aaaaaaaaaaaaaa', at: 1000, instruction: null }, { id: 'v2bbbbbbbbbbbbbb', at: 2000, instruction: 'Add risks, action items first', language: 'es' }] },
      summaryRewrite: { can: true, running: false, why: null },
    };
    await setModel(v2Model);
    await p.waitForFunction(() => !document.getElementById('summary-versions').hidden && document.getElementById('summary-version-label').textContent === '2 of 2');
    assert.equal(await p.locator('#summary-used').textContent(), 'Rewritten · “Add risks, action items first” · Spanish');
    assert.deepEqual(await p.locator('#summary-body h3').allTextContents(), ['Action items', 'Riesgos', 'Decisions']);
    assert.equal(await p.locator('#summary-extra + ul .dot').count(), 2, 'extra section uses dot rows');
    assert.equal(await p.locator('#summary-actionItems + ul .tick').count(), 2, 'action items keep tick boxes');
    assert.equal(await p.locator('#summary-live').textContent(), 'Version 2 of 2');
    for (const [platform, name] of platforms) {
      await setState({ platform });
      for (const scheme of ['light', 'dark']) {
        await p.emulateMedia({ colorScheme: scheme });
        await saveShot(`rewrite-used-${name}-${scheme}`);
      }
    }
    await setState({ platform: 'darwin' });
    await p.locator('#rewrite-btn').click();
    assert.equal(await language.getAttribute('aria-label'), 'Summary language: French');
    await p.keyboard.press('Escape');

    // Switch back to version 1 via button, then forward again with ArrowRight.
    await p.locator('#summary-prev').click();
    assert.ok(await p.evaluate((id) => window.qa.asked.some((m) => m.type === 'summary-version' && m.id === id && m.index === 0), callId));
    await setModel({
      summaryData: { status: 'ready', summary: v1Summary },
      summaryVersions: { count: 2, current: 0, list: [{ id: 'v1aaaaaaaaaaaaaa', at: 1000, instruction: null }, { id: 'v2bbbbbbbbbbbbbb', at: 2000, instruction: 'Add risks, action items first', language: 'es' }] },
      summaryRewrite: { can: true, running: false, why: null },
    });
    await p.waitForFunction(() => document.getElementById('summary-version-label').textContent === '1 of 2');
    assert.equal(await p.locator('#summary-used').textContent(), 'First summary');
    assert.equal(await p.locator('#summary-live').textContent(), 'Version 1 of 2');
    for (const scheme of ['light', 'dark']) {
      await p.emulateMedia({ colorScheme: scheme });
      await saveShot(`rewrite-v1-${scheme}`);
    }
    await p.locator('#summary-versions').dispatchEvent('keydown', { key: 'ArrowRight' });
    assert.ok(await p.evaluate((id) => window.qa.asked.some((m) => m.type === 'summary-version' && m.id === id && m.index === 1), callId));

    // At the cap of five, a new version replaces one: the count stays, yet it rises in and is announced again.
    const five = (ids, current) => ({ summaryData: { status: 'ready', summary: v2Summary }, summaryVersions: { count: 5, current, list: ids.map((id, i) => ({ id, at: 1000 + i, instruction: i ? `ask ${i}` : null })) }, summaryRewrite: { can: true, running: false, why: null } });
    await setModel(five(['v1aaaaaaaaaaaaaa', 'c2', 'c3', 'c4', 'c5'], 4));
    await p.waitForFunction(() => document.getElementById('summary-version-label').textContent === '5 of 5');
    await setModel({ ...five(['v1aaaaaaaaaaaaaa', 'c2', 'c3', 'c4', 'c5'], 4), summaryRewrite: { can: false, running: true, why: null } });
    await setModel(five(['v1aaaaaaaaaaaaaa', 'c3', 'c4', 'c5', 'c6'], 4));
    await p.waitForFunction(() => document.getElementById('summary-live').textContent === 'Version 5 of 5' && document.getElementById('summary-used').textContent.includes('ask 4'));
    const entered = await p.evaluate(() => document.getElementById('summary-body').classList.contains('enter') || matchMedia('(prefers-reduced-motion: reduce)').matches);
    assert.ok(entered, 'the replacing version rises in');
    // A replacement, then a switch to 4 of 5 within the 60 ms re-announcement: "Version 4 of 5" stays.
    await setModel({ ...five(['v1aaaaaaaaaaaaaa', 'c3', 'c4', 'c5', 'c6'], 4), summaryRewrite: { can: false, running: true, why: null } });
    await setModel(five(['v1aaaaaaaaaaaaaa', 'c4', 'c5', 'c6', 'c7'], 4));
    await setModel(five(['v1aaaaaaaaaaaaaa', 'c4', 'c5', 'c6', 'c7'], 3));
    await p.waitForTimeout(150);
    assert.equal(await p.locator('#summary-live').textContent(), 'Version 4 of 5', 'the old timer never overwrites it');

    // A hand edit set aside while a version was put in place: said once on the page, even when nothing else on the
    // page changed, and acknowledged for that kept copy by name.
    const kept = 'summary (kept 2026-12-22 10.15.07 #3).md';
    await setModel({ ...v2Model, summaryKeptEdit: kept });
    await p.waitForFunction((k) => document.getElementById('notice').textContent.includes(`Your edits are kept in “${k}”.`), kept);
    assert.ok(await p.evaluate(([id, k]) => window.qa.asked.some((m) => m.type === 'summary-kept-seen' && m.id === id && m.name === k), [callId, kept]));
    const seen = await p.evaluate(() => window.qa.asked.filter((m) => m.type === 'summary-kept-seen').length);
    await setModel({ ...v2Model, summaryKeptEdit: kept });
    assert.equal(await p.evaluate(() => window.qa.asked.filter((m) => m.type === 'summary-kept-seen').length), seen, 'said and acknowledged once');
    // An acknowledgement that fails is retried quietly: the notice isn't said again.
    const kept2 = 'summary (kept 2026-12-22 10.20.00 #4).md';
    await p.evaluate(() => { window.qa.keptReply = { ok: false }; });
    await setModel({ ...v2Model, summaryKeptEdit: kept2 });
    await p.waitForFunction((k) => document.getElementById('notice').textContent.includes(k), kept2);
    const tries = () => p.evaluate((k) => window.qa.asked.filter((m) => m.type === 'summary-kept-seen' && m.name === k).length, kept2);
    const first = await tries();
    await p.evaluate(() => { window.qa.keptReply = { ok: true }; document.getElementById('notice').textContent = ''; });
    await p.waitForFunction(([k, n]) => window.qa.asked.filter((m) => m.type === 'summary-kept-seen' && m.name === k).length > n, [kept2, first], { timeout: 9000 });
    assert.equal(await p.evaluate(() => document.getElementById('notice').textContent), '', 'retried without saying it again');

    // Failure notice keeps current version intact.
    await setModel({ ...v2Model, summaryRewrite: { can: false, running: true, why: null } });
    await p.waitForFunction(() => !document.getElementById('rewrite-status').hidden);
    await setModel(v2Model);
    await p.evaluate(() => window.qa.emit({ type: 'notice', message: 'Couldn’t rewrite the summary. The current one is kept.' }));
    await p.waitForFunction(() => !document.getElementById('notice').hidden && document.getElementById('notice').textContent.includes('Couldn’t rewrite the summary. The current one is kept.'));
    assert.equal(await p.locator('#summary-version-label').textContent(), '2 of 2');
    for (const scheme of ['light', 'dark']) {
      await p.emulateMedia({ colorScheme: scheme });
      await saveShot(`rewrite-failed-${scheme}`);
    }

    // Edited and sample hide the button.
    await setModel({ summaryRewrite: { can: false, running: false, why: 'edited' } });
    assert.equal(await p.locator('#rewrite-btn').count(), 0, 'edited hides Rewrite');
    await setModel({ summaryRewrite: { can: false, running: false, why: 'sample' } });
    assert.equal(await p.locator('#rewrite-btn').count(), 0, 'sample hides Rewrite');

    // Signed out fades the button and refuses to open.
    await setState({ account: { signedIn: false }, credit: null });
    await setModel({ summaryRewrite: { can: false, running: false, why: 'signin' } });
    await p.locator('#rewrite-btn.faded').waitFor();
    assert.equal(await p.locator('#rewrite-btn').getAttribute('title'), 'Sign in to rewrite');
    await p.locator('#rewrite-btn').click({ force: true });
    assert.equal(await p.locator('#rewrite-composer').evaluate((n) => n.classList.contains('open')), false);
    for (const scheme of ['light', 'dark']) {
      await p.emulateMedia({ colorScheme: scheme });
      await saveShot(`rewrite-signin-${scheme}`);
    }
    assert.deepEqual(pageErrors, []);
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    harness.kill('SIGTERM');
    await Promise.race([new Promise(resolve => harness.exitCode !== null || harness.signalCode !== null ? resolve() : harness.once('exit', resolve)), sleep(5000)]);
    if (harness.exitCode === null && harness.signalCode === null) harness.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/**
 * Settings › Assistants and the Connect page on Windows and Linux with nothing installed, signed in and signed out: the
 * real pages in a window of their own, whose stand-in bridge answers with what main sent this check, the platform, the
 * apps found and the account changed. Detection differs on each system; what the pages draw from it must not break.
 */
async function platformCheck(settingsData, appState) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-platforms-'));
  const dataFile = path.join(dir, 'data.json');
  fs.writeFileSync(path.join(dir, 'preload.cjs'), `// A stand-in for ui/preload.js: every answer comes from data.json, which the check writes.
const fs = require('fs');
const read = () => JSON.parse(fs.readFileSync(${JSON.stringify(dataFile)}, 'utf8'));
window.callmd = {
  get platform() { return read().settings.platform; },
  send() {},
  on() {},
  invoke(channel, message) {
    const d = read();
    if (channel === 'settings') return Promise.resolve(['load', 'ask-recheck', 'engines-check', 'ask-set'].includes(message.type) ? d.settings : { ok: true });
    if (channel === 'app') return Promise.resolve(message.type === 'state' ? d.app : { ok: true });
    return Promise.resolve({ ok: true });
  },
};`);
  fs.writeFileSync(path.join(dir, 'main.cjs'), `const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => new BrowserWindow({ width: 1000, height: 900, webPreferences: { preload: ${JSON.stringify(path.join(dir, 'preload.cjs'))}, contextIsolation: false, sandbox: false } }).loadURL('about:blank'));`);
  const harnessPort = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const harness = spawn(process.env.ELECTRON, [`--remote-debugging-port=${harnessPort}`, path.join(dir, 'main.cjs')], { stdio: 'ignore' });
  let cdp;
  try {
    for (let i = 0; i < 60; i++) { try { cdp = await chromium.connectOverCDP(`http://127.0.0.1:${harnessPort}`); break; } catch { await sleep(250); } }
    assert.ok(cdp, 'the stand-in window starts');
    let p;
    for (let i = 0; i < 40 && !(p = cdp.contexts()[0]?.pages()[0]); i++) await sleep(100);
    const pageErrors = []; p.on('pageerror', error => pageErrors.push(String(error)));
    const nothing = (routes) => (routes || []).map((r) => ({ ...r, app: false, opens: 'web', where: `Opens on ${r.id === 'claude' ? 'claude.ai' : 'chatgpt.com'}` }));
    // Visible words with no undefined, null or NaN, and no button without words.
    const broken = (root) => p.evaluate((root) => {
      const box = document.querySelector(root), seen = (n) => n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
      const blank = [...box.querySelectorAll('button, label')].filter((n) => seen(n) && !n.innerText.trim() && !n.getAttribute('aria-label') && !n.querySelector('svg, input')).map((n) => n.id || n.className);
      return { bad: /\bundefined\b|\bnull\b|\bNaN\b|\[object /.test(box.innerText), blank, text: box.innerText };
    }, root);
    // The same Settings renderer with known app, account and agent facts. No installed software required.
    for (const state of ['normal', 'none', 'one']) {
      const none = state === 'none';
      const selected = state === 'normal' ? 'claude' : 'chatgpt';
      const routes = nothing(settingsData.ask.routes).map((r) => ({
        ...r, state: !none && selected === r.id ? 'setup' : 'none',
        ...(state === 'normal' && r.id === 'claude' ? { app: true, opens: 'app' } : {}),
      }));
      const settings = {
        ...settingsData, account: { signedIn: true }, ask: { ...settingsData.ask, routes, default: 'claude' },
        settings: { ...settingsData.settings, assistants: { open_during: !none }, summary: true, summary_prompt: none ? '' : 'Decisions, owners and dates' },
        assistants: { codex: none ? { state: 'not-found', fix: 'install' } : { state: 'ready' } },
        answerHere: { ready: !none, on: true },
        meetingsJob: { assistant: 'codex', assistants: [{ id: 'codex', allowed: true, found: !none }], on: true },
        features: (() => {
          const codex = { id: 'codex', name: 'Codex', state: 'ready', fix: null, consented: true, last: null };
          const local = none ? [] : [codex];
          return {
            chat: { on: !none, selected: none ? null : 'codex', engines: local, fallback: 'ask' },
            meetings: { on: !none, selected: none ? null : 'codex', engines: local, fallback: null },
            summary: { on: true, selected: 'videodb', engines: [{ ...codex, id: 'videodb', name: 'VideoDB' }, ...local], fallback: 'videodb' },
          };
        })(),
      };
      fs.writeFileSync(dataFile, JSON.stringify({ settings }));
      await p.goto(`file://${path.join(ROOT, 'recorder', 'ui', 'settings.html')}`);
      await p.waitForFunction(() => document.getElementById('language').options.length > 0);
      await p.evaluate(() => window.showTab('ai'));
      const tab = p.locator('#tab-ai');
      assert.equal(await tab.locator('.asst .logo.off').count(), none ? 2 : 1);
      assert.equal(await tab.locator('.nm[aria-pressed=true]').innerText(), 'Claude'); // the default row (marked by the ring on its logo)
      assert.equal(await tab.locator('#open-during-name').innerText(), state === 'normal' ? 'Open Claude' : 'Open');
      assert.equal(await tab.locator('#open-during').isDisabled(), state !== 'normal');
      for (const id of ['meetings-sync', 'answer-here']) {
        assert.equal(await p.locator('#' + id).isDisabled(), false, 'an off switch is off, never faded');
        assert.equal(await p.locator('#' + id).isChecked(), !none);
      }
      for (const scheme of ['light', 'dark']) {
        await p.emulateMedia({ colorScheme: scheme });
        await p.mouse.move(1, 1);
        await sleep(350);
        if (shots) await tab.screenshot({ path: path.join(shots, `assistants-${state}-${scheme}.png`) });
        if (!none) continue;
        // Nothing installed: chat and meetings say what they need, in words, and no engine shows.
        // Nothing installed: turning chat on keeps it off and says how to install Codex or Claude Code.
        await tab.locator('#answer-here').click();
        assert.equal(await tab.locator('#answer-here').isChecked(), false);
        assert.match(await tab.locator('.feat[data-feature="chat"] .engine-note').innerText(), /^Chat with the meeting needs Codex or Claude Code on this computer/);
        await tab.locator('.feat[data-feature="chat"] .engine-note').getByRole('button', { name: 'Cancel' }).click();
        assert.equal(await tab.locator('.engine:visible').count(), 0);
      }
    }
    for (const platform of ['win32', 'linux']) {
      for (const signedIn of [true, false]) {
        const settings = { ...settingsData, platform, account: { ...settingsData.account, signedIn }, ask: { ...settingsData.ask, routes: nothing(settingsData.ask.routes), nudge: false } };
        const app = { ...appState, platform, account: { ...appState.account, signedIn }, routes: nothing(appState.routes), agents: [], connectCard: null, tip: null };
        fs.writeFileSync(dataFile, JSON.stringify({ settings, app }));
        const label = `${platform}, ${signedIn ? 'signed in' : 'signed out'}`;
        await p.goto(`file://${path.join(ROOT, 'recorder', 'ui', 'settings.html')}`);
        await p.waitForFunction(() => typeof window.showTab === 'function' && document.getElementById('language').options.length > 0);
        await p.evaluate(() => window.showTab('ai'));
        await sleep(300);
        const look = await broken('#tab-ai');
        assert.equal(look.bad, false, `${label}: Settings › Assistants has no undefined or null: ${look.text}`);
        assert.deepEqual(look.blank, [], `${label}: no button without words`);
        assert.equal(await p.evaluate(() => document.getElementById('ask-signed-out').getClientRects().length > 0), !signedIn, `${label}: the signed-out line`);
        if (signedIn) {
          const rows = await p.evaluate(() => ['claude', 'chatgpt'].map((id) => { const r = document.getElementById(`asst-${id}`); return [r.getClientRects().length > 0, r.querySelector('.opens [data-v="app"]').disabled, r.querySelector('.opens [data-v="web"]').getAttribute('aria-pressed')]; }));
          assert.deepEqual(rows, [[true, true, 'true'], [true, true, 'true']], `${label}: both assistants, on the web, App unavailable`);
        }
        await p.goto(`file://${path.join(ROOT, 'recorder', 'ui', 'app.html')}`);
        await p.locator('#nav-connect').click();
        await p.waitForFunction(() => document.getElementById('content').classList.contains('connect-content'));
        const connect = await broken('#content');
        assert.equal(connect.bad, false, `${label}: the Connect page has no undefined or null: ${connect.text}`);
        assert.deepEqual(connect.blank, [], `${label}: the Connect page has no button without words`);
        assert.equal(/Sign in to use your calls in Claude or ChatGPT/.test(connect.text), !signedIn, `${label}: the Connect page's signed-out line`);
      }
    }
    assert.deepEqual(pageErrors, [], 'no page error on Windows or Linux');
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    harness.kill();
    await Promise.race([new Promise(resolve => harness.exitCode !== null || harness.signalCode !== null ? resolve() : harness.once('exit', resolve)), sleep(5000)]);
    if (harness.exitCode === null && harness.signalCode === null) harness.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
try {
  for (let i = 0; i < 60; i++) { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); break; } catch { await sleep(250); } }
  assert.ok(browser, 'Electron starts');
  const context = browser.contexts()[0];
  let widget;
  for (let i = 0; i < 40; i++) { widget = context.pages().find(p => p.url().endsWith('/widget.html')); if (widget) break; await sleep(100); }
  assert.ok(widget);
  await widget.waitForFunction(() => window.callmd);
  await widget.evaluate(() => window.callmd.invoke('widget', { type: 'recent-run', action: 'all-calls' }));
  for (let i = 0; i < 40; i++) { page = context.pages().find(p => p.url().endsWith('/app.html')); if (page) break; await sleep(100); }
  assert.ok(page, 'All Calls opens native app');
  const errors = []; page.on('pageerror', error => errors.push(String(error)));
  await page.emulateMedia({ colorScheme: null });
  await page.getByRole('button', { name: /^Design review/ }).waitFor();
  // Processing keeps Copy link unavailable.
  assert.match(await page.locator('.call-row .row-title small').innerText(), /·You, Taylor$/);
  await page.locator('.call-row').hover();
  await page.locator('.row-more').click();
  assert.deepEqual(await page.locator('.row-menu button:disabled small').allInnerTexts(), ['No page yet']);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.row-menu').count(), 0);
  // The fixture's 42% was saved by another run (the check writes it before Call.md starts): not live, so no number
  // shows until a fresh update arrives (lib/progress-display.js), never a stale or stuck percent.
  assert.match(await page.locator('.call-row').innerText(), /Processing/);
  assert.doesNotMatch(await page.locator('.call-row').innerText(), /\d+%/);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  assert.equal(await page.locator('#call-search').evaluate(el => document.activeElement === el), true);
  await page.locator('#call-search').fill('Taylor');
  assert.equal(await page.locator('.call-row').count(), 1, 'speaker names searchable');
  await page.locator('#call-search').fill('missing');
  assert.match(await page.locator('#content').innerText(), /No calls match “missing”/);
  await page.locator('#call-search').fill('');
  assert.equal(await page.locator('#credit').isHidden(), true, 'no credit balance while signed out');
  await shot('calls-dark');
  const settingsPage = async () => { for (let i = 0; i < 60; i++) { const p = context.pages().find(p => !p.isClosed() && p.url().endsWith('/settings.html')); if (p) return p; await sleep(100); } return null; };
  const settingsPages = () => context.pages().filter(p => !p.isClosed() && p.url().endsWith('/settings.html')).length;
  const hiddenSettings = p => p.waitForFunction(() => document.body.dataset.hidden === 'true', null, { polling: 50 });
  const loadedSettings = async p => { await p.emulateMedia({ colorScheme: null }); await p.waitForFunction(() => document.body.getAttribute('aria-busy') === 'false'); };
  // Exercise the actual buttons once the plugin ships the 2.3.0 bundle. The fixture starts signed out with summaries off.
  if (await page.evaluate(async () => (await window.callmd.invoke('app', { type: 'state' })).whatsNew.version === '2.3.0')) {
    const see = async target => {
      await page.locator('#nav-help').click();
      await page.locator('#help-whats-new').click();
      await page.locator(`.wn-see-it[data-target="${target}"]`).click();
    };
    await see('sidebar.help');
    await page.waitForFunction(() => {
      const spot = document.querySelector('#edu-spot.pulse')?.getBoundingClientRect();
      const help = document.getElementById('nav-help').getBoundingClientRect();
      return spot && Math.abs(spot.left + 6 - help.left) < 1 && Math.abs(spot.top + 6 - help.top) < 1;
    });
    assert.equal(await page.locator('#view-title').textContent(), 'Calls');
    await see('settings.ai.summaryLanguage');
    const pane = await settingsPage();
    await pane.locator('.row.edu-pulse #summary').waitFor();
    assert.equal(await pane.locator('#summary').isChecked(), false);
    const summaries = on => pane.evaluate(on => window.callmd.invoke('settings', { type: 'feature-on', feature: 'summary', on }), on);
    const leave = async () => {
      const closed = hiddenSettings(pane);
      await page.locator('#nav-calls').click();
      await closed;
    };
    await summaries(true);
    await leave();
    await see('settings.ai.summaryLanguage');
    await pane.locator('#summary-language-row.edu-pulse').waitFor();
    await summaries(false);
    await leave();
    await see('settings.search');
    await pane.locator('.search-box.edu-pulse #settings-search').waitFor();
    await leave();
  }
  // The Calls button writes through Settings and follows the resulting native theme.
  const themeButton = page.locator('#theme-toggle');
  for (const mode of ['light', 'dark']) {
    await page.getByRole('button', { name: 'Switch to ' + mode + ' theme' }).click();
    await page.waitForFunction(m => matchMedia(`(prefers-color-scheme: ${m})`).matches, mode);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).appearance, mode);
    await page.locator('#settings').click();
    const s = await settingsPage(); await loadedSettings(s);
    assert.ok(await themeButton.isHidden());
    await s.waitForFunction(m => document.querySelector('#appearance [aria-pressed="true"]')?.dataset.v === m, mode);
    const closed = hiddenSettings(s); await page.locator('#nav-calls').click(); await closed;
  }
  const account = async (message) => {
    await page.locator('#settings').click();
    const s = await settingsPage(); await loadedSettings(s);
    const reply = await s.evaluate((m) => window.callmd.invoke('settings', m), message);
    const closed = hiddenSettings(s); await page.locator('#nav-calls').click(); await closed;
    return reply;
  };
  // Signed out, Claude and ChatGPT need the account: the Connect page, a call's page and Settings › Assistants offer
  // neither, and say so once; Claude Code and Codex, the Codex rows and the summary stay.
  await page.locator('#nav-connect').click();
  await page.waitForFunction(() => /Sign in to use your calls in Claude or ChatGPT/.test(document.getElementById('content').innerText));
  const connectOut = await page.locator('#content').innerText();
  assert.doesNotMatch(connectOut, /Ask about any call in|Copy MCP address|Other apps/, 'no Claude, ChatGPT or other apps signed out');
  assert.match(connectOut, /Developer tools\s*Claude Code\s*Codex/, 'Developer tools stay, in one quiet row');
  assert.deepEqual(await page.locator('.dev-tools .agent-toggle').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label'))), ['Add to Claude Code', 'Add to Codex'], 'what a click does is in the tip');
  assert.equal(await page.locator('.connect-group .connect-row').count(), 2, 'signed out: On this computer stays (ChatGPT and Codex, Developer tools; the Claude app is not on this test computer)');
  assert.deepEqual(await page.locator('.connect-chapter').allTextContents(), ['On this computer']);
  assert.doesNotMatch(connectOut, /Signed in as/, 'no account footer signed out');
  await shot('connect-signed-out-dark');
  await page.locator('#nav-calls').click(); await page.locator('.call-row').click();
  await page.locator('.time-chip').first().waitFor();
  assert.equal(await page.locator('#ask-box').isHidden(), true, 'no Ask on a call\'s page signed out');
  await page.locator('#back').click();
  await page.locator('.call-row').waitFor();
  await page.locator('#settings').click();
  {
    const s = await settingsPage(); await loadedSettings(s);
    await s.evaluate(() => window.showTab('assistants'));
    const out = await s.evaluate(() => {
      const shown = (id) => document.getElementById(id).getClientRects().length > 0;
      const ai = { line: shown('ask-signed-out') && document.getElementById('ask-signed-out').innerText.trim(), rows: shown('ask-default'), during: shown('open-during'), summary: shown('summary') };
      window.showTab('calendar');
      const meetings = shown('meetings-sync');
      window.showTab('ai');
      return { ...ai, meetings };
    });
    assert.deepEqual(out, { line: 'Sign in to use your calls in Claude or ChatGPT', rows: false, during: false, summary: true, meetings: true });
    for (const mode of ['light', 'dark']) {
      await s.evaluate((m) => window.callmd.invoke('settings', { type: 'save', patch: { appearance: m } }), mode);
      await page.waitForFunction((m) => matchMedia(`(prefers-color-scheme: ${m})`).matches, mode);
      await shot(`settings-assistants-signed-out-${mode}`);
    }
    const closed = hiddenSettings(s); await page.locator('#nav-calls').click(); await closed;
  }
  // Signed in from here on (the credit checks at the end sign out and in again).
  assert.equal((await account({ type: 'apikey', key: KEY })).ok, true, 'signed in to the stand-in');
  await page.waitForFunction(() => document.getElementById('account-label').textContent === 'qa@example.com');
  // Motion mechanics: the sidebar's one highlight sits on the current item, and every View Transition is recorded
  // with the names it captured before and after its change, whether its animation ran, and that the names are cleared.
  const glideOn = async (id) => page.evaluate((id) => {
    const g = document.getElementById('nav-glide').getBoundingClientRect(), t = document.getElementById(id).getBoundingClientRect();
    return document.querySelector('.sidebar').classList.contains('gliding') && Math.abs(g.top - t.top) < 1 && Math.abs(g.left - t.left) < 1 && Math.abs(g.width - t.width) < 1;
  }, id);
  await page.waitForFunction(() => document.getElementById('nav-glide').getAnimations().length === 0);
  assert.ok(await glideOn('nav-calls'), 'the sidebar highlight sits on Calls');
  await page.evaluate(() => {
    const real = document.startViewTransition.bind(document), names = () => [...document.querySelectorAll('*')].map(n => getComputedStyle(n).viewTransitionName).filter(n => n && n !== 'none' && n !== 'root');
    window.transitions = [];
    document.startViewTransition = (change) => {
      const record = { before: names() }; window.transitions.push(record);
      const vt = real(async () => { await change(); record.after = names(); });
      vt.ready.then(() => { record.ran = true; }, (error) => { record.error = String(error); });
      vt.finished.then(() => setTimeout(() => { record.left = names(); }, 0));
      return vt;
    };
  });
  const lastTransition = async () => { await page.waitForFunction(() => window.transitions.at(-1)?.left); return page.evaluate(() => window.transitions.at(-1)); };
  await page.locator('.call-row').click();
  await page.locator('.time-chip').first().waitFor();
  await page.locator('.time-chip').first().hover();
  assert.match(await page.locator('#quote').innerText(), /^You · 00:00\s+“Let’s ship the small version\.”$/, 'a time shows who said it, when, and the words');
  let vt = await lastTransition();
  assert.ok(vt.ran && ['vt-title', 'vt-glyph', 'vt-page', 'vt-bar'].every(n => vt.before.includes(n)) && ['vt-title', 'vt-page', 'vt-bar'].every(n => vt.after.includes(n)) && !vt.left.length, `a row opens its call through a View Transition: ${JSON.stringify(vt)}`);
  const thumbOn = () => page.evaluate(() => {
    const thumb = document.querySelector('.tab-thumb'), on = document.querySelector('[role=tab][aria-selected=true]');
    return new DOMMatrix(getComputedStyle(thumb).transform).m41 === on.offsetLeft && thumb.offsetWidth === on.offsetWidth;
  });
  assert.ok(await thumbOn(), 'the tabs\' underline sits under Summary');
  // The call page as approved: media progress stays in the player slot, with the reading time,
  // hairline sections, an owner only from "Owner: …", tonal-ember ticks kept in the call's folder, Copy summary, Coach's numbers, pins.
  assert.equal(await page.locator('.steps').count(), 0);
  assert.equal(await page.locator('#status-strip').isHidden(), true, 'notes are ready, so no status strip');
  // The same saved 42% on the call page: the calm spinner, no number.
  await page.waitForFunction(() => /Processing recording/.test(document.querySelector('#player-slot .player-placeholder')?.innerText || '') && !/\d+%/.test(document.querySelector('#player-slot .player-placeholder')?.innerText || ''));
  await shot('call-processing-dark');
  assert.match(await page.locator('.read').innerText(), /^Summary · \d+ min read$/i);
  assert.equal(await page.locator('.jump').count(), 0, 'no jump chip row in Summary');
  assert.equal(await page.locator('.owner').count(), 1);
  assert.equal(await page.locator('.owner').innerText(), 'Taylor', 'the owner comes only from "Owner: …"');
  const ticks = path.join(dir, 'actions.json');
  const tick = page.getByRole('checkbox', { name: 'Done: Send the deck to finance' });
  assert.equal(await tick.getAttribute('aria-checked'), 'false');
  const tickBox = await tick.boundingBox();
  assert.ok(tickBox && tickBox.width >= 16 && tickBox.height >= 16, `action checkbox hit target stays at least 16x16 DIP: ${JSON.stringify(tickBox)}`);
  await tick.click({ position: { x: 15.6, y: 8 } });
  assert.equal(await tick.getAttribute('aria-checked'), 'true', 'a tick shows at once');
  await page.waitForFunction(() => {
    const t = [...document.querySelectorAll('.tick[aria-checked=true]')].find((n) => n.getAttribute('aria-label') === 'Done: Send the deck to finance');
    if (!t) return false;
    const i = document.createElement('i'); i.style.color = 'var(--sw-on)'; document.body.append(i);
    const expected = getComputedStyle(i).color; i.remove();
    const box = getComputedStyle(t, '::before');
    return box.backgroundColor === expected && box.width === '15px' && box.height === '15px';
  });
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.tabs svg')].map((s) => s.getAttribute('viewBox'))), ['0 0 256 256', '0 0 256 256', '0 0 256 256']);
  const iconCheck = await page.evaluate(() => {
    const gear = document.querySelector('#settings svg path');
    const info = document.querySelector('#rail-rest .rail-head .info svg path');
    const search = document.querySelector('#search-label svg path');
    return {
      gearStroke: gear && getComputedStyle(gear).stroke,
      gearCounters: Boolean(gear && gear.getAttribute('d').includes('M128,76a52,52') && gear.getAttribute('d').includes('219.23,139.61Z')),
      infoStroke: info && getComputedStyle(info).stroke,
      searchStroke: search && getComputedStyle(search).stroke,
    };
  });
  assert.deepEqual(iconCheck, { gearStroke: 'none', gearCounters: true, infoStroke: 'none', searchStroke: 'none' });
  for (let i = 0; i < 30 && !fs.existsSync(ticks); i++) await sleep(100);
  assert.deepEqual(JSON.parse(fs.readFileSync(ticks, 'utf8')), { done: ['Send the deck to finance (Owner: Taylor)'] }, 'and is kept in the call\'s folder');
  await page.waitForFunction(() => document.querySelector('[role=checkbox][aria-label="Done: Send the deck to finance"]')?.getAttribute('aria-checked') === 'true');
  await tick.click();
  for (let i = 0; i < 30 && JSON.parse(fs.readFileSync(ticks, 'utf8')).done.length; i++) await sleep(100);
  assert.deepEqual(JSON.parse(fs.readFileSync(ticks, 'utf8')), { done: [] }, 'unticking is kept too');
  assert.equal(await page.locator('#share-call').isDisabled(), true, 'Share waits while the recording is processing');
  assert.equal(await page.locator('#open-videodb').isDisabled(), true, 'Open in VideoDB waits while the recording is processing');
  const clipboard = process.platform === 'darwin' ? { read: () => spawnSync('pbpaste').stdout.toString(), write: (t) => spawnSync('pbcopy', { input: t }) } : null;
  const clipBefore = clipboard && clipboard.read();
  await page.locator('#call-more').click();
  await page.locator('#call-menu-summary').click();
  await page.locator('#notice', { hasText: 'Summary copied as Markdown.' }).waitFor();
  if (clipboard) assert.equal(clipboard.read(), markdown, 'Copy summary copies summary.md');
  assert.match(await page.locator('#pins-box').innerText(), /Pinned moments · 1[\s\S]*0:01[\s\S]*“Agreed\. <img src=x onerror=alert\(1\)>”/i);
  assert.equal(await page.locator('#pins-box .pin-at').first().evaluate((n) => getComputedStyle(n).color === (() => { const i = document.createElement('i'); i.style.color = 'var(--pin-fg)'; document.body.append(i); const c = getComputedStyle(i).color; i.remove(); return c; })()), true, 'pinned time uses tonal ember (--pin-fg)');
  assert.equal(await page.locator('#pins-box .pins-toggle').getAttribute('aria-expanded'), 'true');
  await page.locator('#pins-box .pins-toggle').click();
  assert.equal(await page.locator('#pins-box .pins-toggle').getAttribute('aria-expanded'), 'false');
  await page.locator('#pins-box .pins-toggle').click();
  assert.equal(await page.locator('#pins-box .pins-toggle').getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await page.evaluate(() => [...document.getElementById('call-rail').children].map((n) => n.id || n.tagName)), ['H3', 'player-slot', 'pin-track', 'pins-box', 'rail-rest', 'ask-box']);
  assert.equal(await page.locator('#rail-rest .rail-head .info').getAttribute('data-tip'), 'Speaker names and share are in beta');
  assert.equal(await page.locator('#ask-box .rail-head .info').getAttribute('data-tip'), 'Nothing is shared until you ask');
  assert.equal(await page.locator('#ask-box .askfoot').count(), 0);
  assert.equal(await page.locator('#call-rail img').count(), 0, 'a pin\'s words are text');
  assert.equal(await page.locator('#pin-track').isHidden(), true, 'no track without the player');
  // A sole ready assistant still needs a choice. Preserve the suggestion through it.
  assert.equal(await page.locator('#ask-input').getAttribute('placeholder'), 'Ask about this call');
  // The bridge is frozen, so what main received is read from its log: an ask with a question of the person's own
  // (own: true, only for a non-empty question), never the question itself.
  const logFile = path.join(data, 'logs', 'recorder.log');
  const ownAsks = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '').split('\n').filter((l) => /"msg":"ask"/.test(l) && /"own":true/.test(l));
  await page.getByRole('button', { name: 'Draft the follow-up email', exact: true }).click();
  const chooser = page.locator('#connect-card');
  await chooser.waitFor();
  assert.equal(await chooser.getByRole('button', { name: 'Make default' }).count(), 2);
  assert.equal(ownAsks().length, 0);
  const chosenAssistant = 'Claude';
  await chooser.locator('.connect-row').filter({ hasText: chosenAssistant }).getByRole('button', { name: 'Make default' }).click();
  await chooser.waitFor({ state: 'detached' });
  await page.locator('#nav-calls').click();
  await page.locator('.call-row').first().click();
  assert.equal(await page.locator('#ask-input').getAttribute('placeholder'), `Ask ${chosenAssistant} about this call`);
  for (let i = 0; i < 50 && ownAsks().length < 1; i++) await sleep(100);
  assert.equal(ownAsks().length, 1, 'the suggestion asked its question about this call');
  assert.match(ownAsks()[0], /"assistant":"claude"/);
  assert.match(fs.readFileSync(logFile, 'utf8'), /a chat would open here/, 'no chat opens in the check');
  assert.doesNotMatch(fs.readFileSync(logFile, 'utf8'), /follow-up/, 'the question itself is never logged');
  assert.equal(await page.locator('#ask-go').isDisabled(), true, 'Ask needs a question');
  await page.locator('#ask-input').fill('Who owns the deck?');
  await page.locator('#ask-input').press('Enter');
  for (let i = 0; i < 50 && ownAsks().length < 2; i++) await sleep(100);
  assert.equal(ownAsks().length, 2, 'a typed question is asked too');
  assert.equal(await page.locator('#ask-input').inputValue(), '', 'the box empties once asked');
  await shot('call-summary-dark');
  await page.getByRole('tab', { name: 'Transcript', exact: true }).click();
  vt = await lastTransition();
  assert.ok(vt.ran && vt.before.includes('vt-tab') && vt.after.includes('vt-tab') && !vt.left.length, `a tab's content changes through a View Transition: ${JSON.stringify(vt)}`);
  await page.waitForFunction(() => document.querySelector('.tab-thumb').getAnimations().length === 0);
  assert.ok(await thumbOn(), 'the underline slid under Transcript');
  assert.match(await page.locator('#transcript-lines').innerText(), /<img src=x/);
  assert.equal(await page.locator('#transcript-lines img').count(), 0, 'transcript is escaped');
  assert.deepEqual(await page.locator('#transcript-lines .turn .who > span').allInnerTexts(), ['You', 'Taylor'], 'speaker lines under each name');
  assert.equal(await page.locator('#transcript-lines .bub').count(), 2);
  assert.equal(await page.locator('#transcript-lines .bub').first().evaluate((n) => getComputedStyle(n).backgroundColor), 'rgba(0, 0, 0, 0)', 'transcript rows have no bubble background');
  const singleTurnHits = await page.evaluate(() => [...document.querySelectorAll('#transcript-lines .bub')].map((n) => {
    const r = n.getBoundingClientRect(), x = r.left + 24;
    const hitTop = r.top - 3, hitBottom = r.bottom + 8;
    const owns = (y) => { const t = document.elementFromPoint(x, y); return Boolean(t && (t === n || n.contains(t))); };
    return {
      visibleHeight: r.height,
      hitHeight: hitBottom - hitTop,
      intEdges: Number.isInteger(r.top) && Number.isInteger(r.bottom),
      aboveWhole: owns(hitTop - 1),
      aboveHalf: owns(hitTop - 0.5),
      topWhole: owns(hitTop),
      topHalf: owns(hitTop + 0.5),
      mid: owns((hitTop + hitBottom) / 2),
      bottomWhole: owns(hitBottom - 1),
      bottomHalf: owns(hitBottom - 0.5),
      belowWhole: owns(hitBottom),
      belowHalf: owns(hitBottom + 0.5),
    };
  }));
  assert.deepEqual(singleTurnHits, [
    { visibleHeight: 26, hitHeight: 37, intEdges: true, aboveWhole: false, aboveHalf: false, topWhole: true, topHalf: true, mid: true, bottomWhole: true, bottomHalf: true, belowWhole: false, belowHalf: false },
    { visibleHeight: 26, hitHeight: 37, intEdges: true, aboveWhole: false, aboveHalf: false, topWhole: true, topHalf: true, mid: true, bottomWhole: true, bottomHalf: true, belowWhole: false, belowHalf: false },
  ]);
  await shot('call-transcript-dark');
  await page.getByRole('tab', { name: /^Coach/ }).click();
  await page.locator('.tab-content .score, .tab-content .quiet').first().waitFor();
  await shot('call-coach-dark');
  await page.getByRole('tab', { name: 'Summary', exact: true }).click();
  await page.locator('#back').click();
  vt = await lastTransition();
  assert.ok(vt.ran && vt.before.includes('vt-title') && vt.after.includes('vt-title') && vt.after.includes('vt-glyph') && !vt.left.length, `back to Calls reverses the transition into the row: ${JSON.stringify(vt)}`);
  await page.locator('#nav-connect').click();
  await page.waitForFunction(() => document.getElementById('nav-glide').getAnimations().length === 0);
  assert.ok(await glideOn('nav-connect'), 'the sidebar highlight slid to Connect');
  assert.equal(await page.locator('#content').getByRole('button', { name: 'Connect', exact: true }).count(), 1, 'ChatGPT only: Claude is set up');
  const claudeRow = page.locator('.connect-row').filter({ has: page.locator('.connect-label strong', { hasText: /^Claude$/ }) });
  assert.equal(await claudeRow.locator('.assistant-mark').getAttribute('data-tip'), 'Set up', 'the logo says the state, in its tip');
  assert.equal(await claudeRow.locator('.assistant-mark.off').count(), 0, 'set up: in full colour');
  assert.equal(await claudeRow.getByRole('button', { name: 'Check', exact: true }).count(), 1);
  await claudeRow.getByRole('button', { name: 'More for Claude', exact: true }).click();
  assert.deepEqual(await page.locator('.row-menu button').allTextContents(), ['Connect again'], 'Connect stays reachable, in ⋯');
  await page.keyboard.press('Escape');
  const chatgptRow = page.locator('.connect-row').filter({ has: page.locator('.connect-label strong', { hasText: /^ChatGPT$/ }) });
  assert.equal(await chatgptRow.locator('.assistant-mark.off').getAttribute('data-tip'), 'Set up in Codex', 'VideoDB in Codex\'s config: said in the faded logo\'s tip');
  assert.match(await chatgptRow.innerText(), /ChatGPT\s*Connect$/, 'one action on the row, no status words');
  const connectText = await page.locator('#content').innerText();
  assert.doesNotMatch(connectText, /Connected|Added|Open again|Done|AI Apps|Copy address|How to connect/, 'one name per thing; never Connected while VideoDB can\'t say so');
  assert.equal(await page.locator('.connect-group .connect-row').count(), 5, 'Connect: Claude, ChatGPT and other apps, then On this computer: ChatGPT and Codex, Developer tools');
  assert.deepEqual(await page.locator('.connect-chapter').allTextContents(), ['On this computer']);
  // Developer tools: Add to Codex puts a Call.md skill in Codex; Remove from Codex takes it out. Nothing is written before the click.
  const codexSkill = path.join(agentsHome, '.agents', 'skills', 'call-md-calls', 'SKILL.md');
  assert.equal(fs.existsSync(codexSkill), false);
  const devRow = page.locator('.connect-row.dev-tools');
  await devRow.getByRole('button', { name: 'Add to Codex', exact: true }).click();
  await devRow.getByRole('button', { name: 'Remove from Codex', exact: true }).waitFor();
  assert.equal(await devRow.getByRole('button', { name: 'Remove from Codex', exact: true }).getAttribute('aria-pressed'), 'true', 'added: the toggle is on');
  assert.match(fs.readFileSync(codexSkill, 'utf8'), /^---\nname: call-md-calls\ndescription: [^\n]+\n---\n\n<!-- written by Call\.md/);
  assert.equal(fs.existsSync(path.join(agentsHome, '.claude', 'skills')), false, 'Claude Code untouched');
  await devRow.getByRole('button', { name: 'Remove from Codex', exact: true }).click();
  await devRow.getByRole('button', { name: 'Add to Codex', exact: true }).waitFor();
  assert.equal(fs.existsSync(codexSkill), false);
  assert.match(await page.locator('#content').innerText(), /Ask about any call in Claude or ChatGPT[\s\S]*Copy MCP address[\s\S]*Developer tools[\s\S]*Signed in as qa@example\.com/);
  assert.match(await page.locator('.connect .lede .info').getAttribute('aria-label'), /^Nothing is shared until you ask\./, 'the rest in an ⓘ');
  assert.doesNotMatch(await page.locator('#content').innerText(), /;/, 'the Connect page has no semicolons');
  // Copy MCP address says it once, in the window.
  await page.getByRole('button', { name: 'Copy MCP address', exact: true }).click();
  await page.locator('#notice', { hasText: 'MCP address copied.' }).waitFor();
  assert.equal(fs.readFileSync(path.join(agentsHome, '.codex', 'config.toml'), 'utf8'), codexConfigBefore, 'Codex\'s config is only read');
  // Connected, while VideoDB's stand-in answer says Claude used it 2 minutes ago: the words show, and go with it.
  fs.writeFileSync(clientsFile, JSON.stringify({ clients: [{ connection_id: 'x1', client: { family: 'claude', confidence: 0.9 }, connected_at: new Date(Date.now() - 86400000).toISOString(), last_api_used_at: null, last_tool_call_at: new Date(Date.now() - 120000).toISOString(), authorization_state: 'active' }] }));
  await page.locator('#nav-calls').click(); await page.locator('#nav-connect').click();
  await page.waitForFunction(() => document.querySelector('.connect-row .assistant-mark')?.dataset.tip === 'Connected · used 2 min ago');
  await shot('connect-connected-dark');
  fs.rmSync(clientsFile);
  await page.locator('#nav-calls').click(); await page.locator('#nav-connect').click();
  await page.waitForFunction(() => !/Connected/.test(document.querySelector('.connect-row .assistant-mark')?.dataset.tip || ''));
  // ChatGPT isn't set up: its Connect opens the window's connect card in the Connect page, in three steps; Not now closes it.
  await page.locator('.connect-row').filter({ hasText: 'ChatGPT' }).getByRole('button', { name: 'Connect', exact: true }).click();
  await page.locator('#connect-card').waitFor();
  const windowCard = await page.locator('#connect-card').innerText();
  assert.match(windowCard, /^Ask about your calls in ChatGPT\s*\n[\s\S]*1\s*Open ChatGPT's connector page\s*Open[\s\S]*2\s*Connect VideoDB as qa@example\.com[\s\S]*3\s*Come back here\s*I've done it[\s\S]*Not now$/);
  assert.match(await page.locator('#connect-card h3 .info').getAttribute('aria-label'), /Use the same ChatGPT account as your app\.\nNeeds a ChatGPT plan that allows apps\./, 'the rest in its ⓘ');
  assert.doesNotMatch(windowCard, /;/, 'no semicolons');
  assert.doesNotMatch(windowCard, /undefined|null|Get Claude/);
  for (const mode of ['light', 'dark']) {
    await account({ type: 'save', patch: { appearance: mode } });
    await page.locator('#nav-connect').click(); await page.locator('#connect-card').waitFor();
    await shot(`connect-card-window-${mode}`);
  }
  await page.locator('#connect-card').getByRole('button', { name: 'Not now', exact: true }).click();
  await page.locator('#connect-card').waitFor({ state: 'detached' });
  // Asked from a call's page while ChatGPT isn't set up: the window's card, about this call.
  await page.evaluate((id) => window.callmd.invoke('app', { type: 'ask', assistant: 'chatgpt', id, question: 'What did we decide?' }), id);
  await page.locator('#connect-card').waitFor();
  assert.match(await page.locator('#connect-card h3').innerText(), /^Ask about this call in ChatGPT\s*$/);
  const beforeTry = ownAsks().length;
  await page.locator('#connect-card').getByRole('button', { name: "I've done it" }).click();
  await page.locator('#connect-card').getByRole('button', { name: 'Try it' }).click();
  await page.locator('#connect-card').waitFor({ state: 'detached' });
  assert.equal(ownAsks().length, beforeTry + 1);
  assert.match(ownAsks().at(-1), /"assistant":"chatgpt"/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'))).assistants.default, 'claude');
  await page.locator('#nav-calls').click(); await page.locator('.call-row').click();
  // Serve a tiny native video element at the real player origin to exercise frame isolation and seeking.
  const wav = Buffer.alloc(44 + 8000 * 2 * 6); wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  await context.route('https://player.videodb.io/**', route => route.fulfill({ contentType: 'text/html', body: `<html><body style="margin:0;overflow:hidden;background:#18191b;color:white;font:14px sans-serif"><video style="width:100%;height:110px" controls src="data:audio/wav;base64,${wav.toString('base64')}"></video><p>Test recording</p></body></html>` }));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), [
    { t: 'started', ts: started },
    { t: 'transcript', ts: started + 500, src: 'me', start: started + 500, end: started + 1800, text: 'Let’s ship the small version.' },
    { t: 'transcript', ts: started + 2000, src: 'them', start: started + 2000, end: started + 2900, who: 'speaker_a', text: 'Agreed. <img src=x onerror=alert(1)>' },
    { t: 'transcript', ts: started + 3100, src: 'them', start: started + 3100, end: started + 4000, who: 'speaker_a', text: 'Finance can review the deck tomorrow morning.' },
    { t: 'transcript', ts: started + 4200, src: 'them', start: started + 4200, end: started + 5200, who: 'speaker_a', text: 'Then we book the launch check for Friday.' },
    { t: 'speaker', who: 'speaker_a', name: 'Taylor', by: 'you' },
    { t: 'pin', ts: started + 4500, at_sec: 1.5, src: 'them', who: 'speaker_a', text: 'Agreed. <img src=x onerror=alert(1)>' },
    { t: 'ended', ts: started + 60000 },
  ].map(JSON.stringify).join('\n'));
  info.export = { status: 'ready', player_url: 'https://player.videodb.io/watch?v=fixture123', video_id: 'video123' }; write(path.join(dir, 'info.json'), info);
  await page.locator('#recording-player').waitFor();
  // The page may still be in its View Transition when the player is added; its frame navigates a moment later.
  let frame;
  for (let i = 0; i < 50 && !(frame = page.frames().find(f => f.url().includes('player.videodb.io/embed'))); i++) await sleep(100);
  assert.ok(frame);
  await frame.waitForFunction(() => document.querySelector('video')?.readyState >= 1);
  const result = await page.evaluate(id => window.callmd.invoke('app', { type: 'seek', id, at: 0.5 }), id);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(await frame.evaluate(() => document.querySelector('video').currentTime >= 0.5));
  await frame.evaluate(() => document.querySelector('video').pause());
  for (const bad of [{ id: '2026-12-09-0901-other', at: 0.5 }, { id, at: 60 }, { id, at: -1 }, { id, at: '1' }]) assert.equal((await page.evaluate(m => window.callmd.invoke('app', { type: 'seek', ...m }), bad)).ok, false, `seek refused: ${JSON.stringify(bad)}`);
  await frame.evaluate(() => { document.querySelector('video').currentTime = 2.5; });
  await page.locator('.outcome .time-chip').click();
  await frame.waitForFunction(() => Math.abs(document.querySelector('video').currentTime - 0.5) < 0.3);
  await frame.evaluate(() => document.querySelector('video').pause());
  await page.locator('#pin-track .pin-mark').waitFor();
  await page.locator('#pin-track .pin-mark').click();
  await frame.waitForFunction(() => Math.abs(document.querySelector('video').currentTime - 1.5) < 0.3);
  await frame.evaluate(() => document.querySelector('video').pause());
  await page.getByRole('tab', { name: 'Transcript', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('#transcript-lines .turn:nth-child(2) .bub').length === 3 && !document.getElementById('tab-content')?.style.viewTransitionName);
  // Check 26 DIP same-speaker pitch, non-overlapping >=24 DIP hit boxes via elementFromPoint, and speaker-line clearance.
  const layoutCheck = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#transcript-lines .bub')];
    const hitBoxes = [];
    for (const row of rows) {
      const turn = row.closest('.turn');
      const turnRows = [...turn.querySelectorAll('.bub')];
      const idx = turnRows.indexOf(row);
      const isFirst = idx === 0, isLast = idx === turnRows.length - 1;
      const r = row.getBoundingClientRect();
      const hitTop = isFirst ? r.top - 3 : r.top;
      const hitBottom = isLast ? r.bottom + 8 : r.bottom;
      const x = r.left + 24;
      const owns = (y) => { const t = document.elementFromPoint(x, y); return Boolean(t && (t === row || row.contains(t))); };
      const who = turn.querySelector('.who');
      const whoBottom = who.getBoundingClientRect().bottom;
      const whoTime = who.querySelector('.t');
      const whoClear = isFirst ? (() => {
        const wr = who.getBoundingClientRect(), tr = whoTime.getBoundingClientRect();
        const whoHit = document.elementFromPoint(wr.left + 4, wr.bottom - 1);
        const timeHit = document.elementFromPoint(tr.left + tr.width / 2, tr.bottom - 1);
        return whoBottom <= hitTop + 0.05 && Boolean(whoHit && !whoHit.closest('.bub')) && Boolean(timeHit && timeHit.closest('.t') === whoTime);
      })() : true;
      hitBoxes.push({
        at: row.dataset.at,
        turnIndex: [...document.querySelectorAll('#transcript-lines .turn')].indexOf(turn),
        isFirst, isLast,
        top: r.top, visibleHeight: r.height,
        hitTop, hitBottom, hitHeight: hitBottom - hitTop,
        intEdges: Number.isInteger(r.top) && Number.isInteger(r.bottom) && Number.isInteger(hitTop) && Number.isInteger(hitBottom),
        hitAboveWhole: owns(hitTop - 1),
        hitAboveHalf: owns(hitTop - 0.5),
        hitTopWhole: owns(hitTop),
        hitTopHalf: owns(hitTop + 0.5),
        hitSampleMid: owns((hitTop + hitBottom) / 2),
        hitBottomWhole: owns(hitBottom - 1),
        hitBottomHalf: owns(hitBottom - 0.5),
        hitBelowWhole: owns(hitBottom),
        hitBelowHalf: owns(hitBottom + 0.5),
        whoClear,
      });
    }
    return hitBoxes;
  });
  assert.equal(layoutCheck.length, 4);
  const taylorRows = layoutCheck.filter((r) => r.turnIndex === 1);
  assert.equal(taylorRows.length, 3);
  for (let i = 0; i < taylorRows.length; i++) {
    assert.ok(Math.abs(taylorRows[i].visibleHeight - 26) < 0.05, `row ${i} visible box is 26 DIP: ${JSON.stringify(taylorRows[i])}`);
    if (i > 0) assert.ok(Math.abs((taylorRows[i].top - taylorRows[i - 1].top) - 26) < 0.05, `same-speaker pitch is 26 DIP: ${JSON.stringify([taylorRows[i - 1], taylorRows[i]])}`);
  }
  for (let i = 0; i < layoutCheck.length; i++) {
    const row = layoutCheck[i];
    assert.ok(row.hitHeight >= 24, `row ${i} hit box is at least 24 DIP tall: ${JSON.stringify(row)}`);
    assert.deepEqual(
      {
        intEdges: row.intEdges,
        topWhole: row.hitTopWhole,
        topHalf: row.hitTopHalf,
        mid: row.hitSampleMid,
        bottomWhole: row.hitBottomWhole,
        bottomHalf: row.hitBottomHalf,
        aboveWhole: row.hitAboveWhole,
        aboveHalf: row.hitAboveHalf,
        belowWhole: row.hitBelowWhole,
        belowHalf: row.hitBelowHalf,
        whoClear: row.whoClear,
      },
      {
        intEdges: true,
        topWhole: true,
        topHalf: true,
        mid: true,
        bottomWhole: true,
        bottomHalf: true,
        aboveWhole: false,
        aboveHalf: false,
        belowWhole: false,
        belowHalf: false,
        whoClear: true,
      },
      `row ${i} hit ownership failed: ${JSON.stringify(row)}`
    );
    if (i > 0) assert.ok(layoutCheck[i - 1].hitBottom <= row.hitTop + 0.01, `rows ${i - 1} and ${i} hit boxes do not overlap: ${JSON.stringify([layoutCheck[i - 1], row])}`);
  }
  // Click-seeks: single-line turn bottom extension (0.5s) and all 3 consecutive same-speaker rows (2.0s, 3.1s, 4.2s), including half-DIP boundaries.
  const seekTargets = [
    { sel: '#transcript-lines .turn:nth-child(1) .bub', yOffset: 32, target: 0.5 },
    { sel: '#transcript-lines .turn:nth-child(2) .bub >> nth=0', yOffset: 24, target: 2 },
    { sel: '#transcript-lines .turn:nth-child(2) .bub >> nth=0', yOffset: 25.5, target: 2 },
    { sel: '#transcript-lines .turn:nth-child(2) .bub >> nth=1', yOffset: 0.5, target: 3.1 },
    { sel: '#transcript-lines .turn:nth-child(2) .bub >> nth=1', yOffset: 24, target: 3.1 },
    { sel: '#transcript-lines .turn:nth-child(2) .bub >> nth=1', yOffset: 25.5, target: 3.1 },
    { sel: '#transcript-lines .turn:nth-child(2) .bub >> nth=2', yOffset: 0.5, target: 4.2 },
    { sel: '#transcript-lines .turn:nth-child(2) .bub >> nth=2', yOffset: 32, target: 4.2 },
  ];
  for (const { sel, yOffset, target } of seekTargets) {
    await frame.evaluate(() => { document.querySelector('video').pause(); document.querySelector('video').currentTime = 0; });
    const row = page.locator(sel);
    await row.scrollIntoViewIfNeeded();
    const box = await row.boundingBox();
    assert.ok(box && Math.abs(box.height - 26) < 0.05);
    await page.mouse.click(box.x + 24, box.y + yOffset);
    await frame.waitForFunction((t) => Math.abs(document.querySelector('video').currentTime - t) < 0.3, target, { timeout: 5000 }).catch(async (err) => {
      const state = await frame.evaluate(() => ({ currentTime: document.querySelector('video').currentTime, duration: document.querySelector('video').duration, readyState: document.querySelector('video').readyState }));
      throw new Error(`${sel} expected ${target}s, got ${JSON.stringify(state)}: ${err.message}`);
    });
    await frame.evaluate(() => document.querySelector('video').pause());
  }
  await page.getByRole('tab', { name: 'Summary', exact: true }).click();
  await page.locator('.outcome .time-chip').waitFor();
  assert.deepEqual(page.frames().map(f => new URL(f.url()).host).filter(h => h !== '').sort(), ['player.videodb.io'], 'the only other frame is VideoDB\'s player');
  assert.equal(await page.locator('#share-call').isDisabled(), false, 'Share is enabled once the recording has a link');
  assert.equal(await page.locator('#share-call').getAttribute('data-tip'), 'Copies a link to this call');
  assert.equal(await page.locator('#open-videodb').isDisabled(), false, 'Open in VideoDB is enabled once the recording has a link');
  assert.equal(await page.locator('#open-videodb').getAttribute('data-tip'), 'Opens the recording in VideoDB in your browser');
  await page.locator('#share-call').click();
  await page.locator('#share-call.copied', { hasText: 'Link copied' }).waitFor();
  if (clipboard) { assert.equal(clipboard.read(), 'https://player.videodb.io/watch?v=fixture123'); clipboard.write(clipBefore); }
  assert.equal(await frame.evaluate(() => typeof window.callmd), 'undefined', 'remote iframe has no preload bridge');
  await shot('call-dark');
  // Settings: in the window's main area (a page of its own over it), not a window of its own.
  await page.locator('#settings').click();
  let settings = await settingsPage();
  assert.ok(settings, 'the gear opens Settings');
  await loadedSettings(settings);
  assert.equal(await page.locator('#view-title').innerText(), 'Settings');
  assert.equal(await page.locator('#settings').getAttribute('aria-current'), 'page', 'the gear is the current item');
  await page.waitForFunction(() => document.getElementById('nav-glide').getAnimations().length === 0);
  assert.ok(await glideOn('settings'), 'the sidebar highlight slid to the Settings gear');
  const fits = async () => {
    const slot = await page.locator('#content').boundingBox();
    const inner = await settings.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    return Math.abs(inner.width - slot.width) <= 2 && Math.abs(inner.height - slot.height) <= 2;
  };
  assert.ok(await fits(), 'Settings fills the main area below the toolbar');
  // The app's loading layer stays behind the pane. Check its geometry against the real controls.
  const shellRows = await page.locator('.settings-loading section').first().locator('div').evaluateAll(rows => rows.map(r => [r.offsetTop, r.offsetHeight]));
  const filledRows = await settings.locator('#tab-general .card').first().locator('.row:not([hidden])').evaluateAll(rows => rows.map(r => [r.offsetTop, r.offsetHeight]));
  assert.equal(shellRows.length, 3);
  assert.deepEqual(shellRows.map(([y, h]) => [y - shellRows[0][0], h]), filledRows.map(([y, h]) => [y - filledRows[0][0], h]));
  await shot('settings-dark');
  // A menu entry for a tab (the AI list's Coaching style) shows that tab in the same page.
  await widget.evaluate(() => window.callmd.send('widget', { type: 'option-action', id: 'coach' }));
  await settings.waitForFunction(() => !document.getElementById('tab-transcript').hidden);
  assert.equal(settingsPages(), 1, 'one Settings page');
  await settings.evaluate(() => window.callmd.invoke('settings', { type: 'save', patch: { appearance: 'light' } }));
  await page.waitForFunction(() => matchMedia('(prefers-color-scheme: light)').matches);
  await settings.evaluate(() => window.showTab('general'));
  // Settings' sidebar sections: the highlight sits behind the picked item and slides vertically
  // to the next one, by click or by the arrow keys, and the picked item's icon takes the accent.
  const lineOn = (id) => settings.evaluate((id) => {
    const line = document.querySelector('.tabs .tab-thumb'), b = document.getElementById(id).getBoundingClientRect(), t = line.getBoundingClientRect();
    return !line.getAnimations().length && Math.abs(t.top - b.top) < 1 && Math.abs(t.left - b.left) < 1 && Math.abs(t.width - b.width) < 1 && Math.abs(t.height - b.height) < 1;
  }, id);
  await settings.waitForFunction(() => !document.getAnimations().length);
  const tabLook = await settings.evaluate(() => {
    const row = getComputedStyle(document.querySelector('.tabs')), on = document.getElementById('tabbtn-general'), off = document.getElementById('tabbtn-appearance');
    return { chip: document.querySelectorAll('.tabs .chip').length, hairline: row.borderRightWidth, on: getComputedStyle(on).color, off: getComputedStyle(off).color, icon: getComputedStyle(on.querySelector('svg')).color, accent: (() => { const i = document.createElement('i'); i.style.color = 'var(--accent-ink)'; document.body.append(i); const c = getComputedStyle(i).color; i.remove(); return c; })() };
  });
  assert.equal(tabLook.chip, 0, 'no segmented chip left');
  assert.equal(tabLook.hairline, '1px', 'a hairline beside the sidebar');
  assert.notEqual(tabLook.on, tabLook.off, 'the picked section is darker');
  assert.equal(tabLook.icon, tabLook.accent, 'the picked section\'s icon is in the accent');
  await settings.waitForFunction(() => !document.querySelector('.tabs .tab-thumb').getAnimations().length);
  assert.ok(await lineOn('tabbtn-general'), 'the highlight sits on General');
  await settings.locator('#tabbtn-general').focus();
  await settings.keyboard.press('ArrowDown');
  assert.equal(await settings.evaluate(() => document.activeElement.id + ':' + document.getElementById('tabbtn-appearance').getAttribute('aria-selected') + ':' + !document.getElementById('tab-appearance').hidden), 'tabbtn-appearance:true:true', 'the down arrow picks and focuses Appearance');
  await settings.waitForFunction(() => !document.querySelector('.tabs .tab-thumb').getAnimations().length);
  assert.ok(await lineOn('tabbtn-appearance'), 'the highlight slid to Appearance');
  await settings.keyboard.press('ArrowUp');
  await settings.locator('#tabbtn-account').click();
  await settings.waitForFunction(() => !document.querySelector('.tabs .tab-thumb').getAnimations().length);
  assert.ok(await lineOn('tabbtn-account'), 'a click slides the highlight to Account & about');
  // Share usage data (lib/analytics.js): beside Export Diagnostics, on by default, its line says what is never sent.
  assert.deepEqual(await settings.evaluate(() => {
    const box = document.getElementById('share-usage');
    const row = box.closest('.row');
    return { on: box.checked, label: row.querySelector('label').firstChild.textContent.trim(), hint: row.querySelector('.info').dataset.tip, after: row.previousElementSibling.querySelector('#diagnostics') !== null };
  }), { on: true, label: 'Share usage data', hint: 'Which features are used, never what is said', after: true });
  await shot('settings-about');
  await settings.evaluate(() => window.showTab('general'));
  await shot('settings-light');
  // Assistants (it was Ask): a row per assistant with a radio for where Ask opens, and the summary, which left Coach.
  const shown = settings.evaluate(() => new Promise((resolve) => document.addEventListener('settings-shown', (e) => resolve(e.detail.tab), { once: true })));
  await settings.evaluate(() => window.showTab('ask')); // the old name still finds the tab
  assert.equal(await shown, 'ai', 'showing the tab tells settings-ask.js');
  const tab = settings.locator('#tab-ai');
  assert.deepEqual(await tab.locator('h2').allTextContents(), ['Default AI app', 'In Call.md']);
  assert.doesNotMatch(await tab.innerText(), /;|Not set up|App installed|Ready|Preview|Ask opens here/);
  assert.equal(await tab.locator('#summary-card .info:not(#summary-info, #summary-language-info), .badge, .tag, .opens svg').count(), 0, 'only summary fallback and language have help');
  assert.equal(await tab.evaluate((t) => [...t.querySelectorAll('*')].some((n) => getComputedStyle(n).textDecorationLine.includes('underline'))), false);
  const loaded = await settings.evaluate(() => window.callmd.invoke('settings', { type: 'load' }));
  assert.equal(loaded.assistants.chatgpt.found, 'codex');
  await tab.locator('#ai-advanced-btn').click();
  assert.equal(await tab.locator('#ask-copy').textContent(), loaded.ask.address.replace(/^https?:\/\//, ''));
  await tab.locator('#ask-copy').click();
  await settings.locator('#msg', { hasText: 'MCP address copied.' }).waitFor();
  assert.equal(await tab.locator('#asst-chatgpt .logo').getAttribute('aria-label'), 'ChatGPT', 'confirmed from the question card');
  await tab.locator('#asst-claude .more').click();
  assert.deepEqual(await tab.locator('.acts button:visible').allTextContents(), ['Check', 'Connect again', 'Get the app']);
  await tab.locator('#ask-get-claude').click();
  assert.match(fs.readFileSync(logFile, 'utf8'), /"msg":"get the app".*"assistant":"claude"/);
  // App or web for each assistant, in its own row: ChatGPT's app is here, Claude's isn't (so Claude is on the web).
  const opens = () => settings.evaluate(() => Object.fromEntries(['claude', 'chatgpt'].map((id) => [id, [...document.querySelectorAll(`#asst-${id} .opens button`)].map((b) => `${b.dataset.v}:${b.getAttribute('aria-pressed')}:${b.disabled}`).join(' ')])));
  assert.deepEqual(await opens(), { claude: 'app:false:true web:true:false', chatgpt: 'app:true:false web:false:false' });
  await settings.locator('#asst-chatgpt .opens [data-v="web"]').click();
  await settings.waitForFunction(() => document.querySelector('#asst-chatgpt .opens [data-v="web"]').getAttribute('aria-pressed') === 'true');
  const savedOpens = JSON.parse(fs.readFileSync(path.join(data, 'settings.json'))).assistants;
  assert.deepEqual([savedOpens.chatgpt_opens, savedOpens.claude_opens, 'surface' in savedOpens], ['web', undefined, false], 'only ChatGPT\'s choice changes');
  assert.equal(await settings.evaluate(() => document.querySelector('#asst-claude .nm').getAttribute('aria-pressed')), 'true', 'and the default stays');
  await settings.locator('#asst-chatgpt .opens [data-v="app"]').click();
  await settings.waitForFunction(() => document.querySelector('#asst-chatgpt .opens [data-v="app"]').getAttribute('aria-pressed') === 'true');
  assert.equal(await settings.locator('#tab-transcript #summary').count(), 0);
  await settings.locator('#summary').uncheck();
  assert.equal(await settings.locator('#summary-prompt').isHidden(), true);
  assert.equal(await tab.locator('.feat[data-feature="summary"] .engines').isHidden(), true, 'summary off: the switch alone');
  await settings.locator('#summary').check();
  assert.equal(await settings.locator('#summary-prompt').isVisible(), true);
  assert.match(await settings.locator('#summary-prompt').getAttribute('placeholder'), /^For example:\n/, 'an example prompt, over several lines');
  // On: VideoDB writes it; with Codex or Claude Code here, a labelled switcher names the one in use.
  const summaryEngines = await tab.locator('.feat[data-feature="summary"] .engine').allInnerTexts();
  assert.ok(!summaryEngines.length || summaryEngines[0] === 'VideoDB', `summary engines: ${summaryEngines}`);
  assert.equal(await settings.locator('label[for="open-during"]').innerText(), 'Open Claude during calls');
  assert.equal(await settings.locator('#open-during').isChecked(), false, 'off by default');
  await settings.locator('#open-during').check();
  for (let i = 0; i < 30 && JSON.parse(fs.readFileSync(path.join(data, 'settings.json'))).assistants.open_during !== true; i++) await sleep(100);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'))).assistants.open_during, true, 'the switch saves at once');
  await shot('settings-assistants');
  await settings.locator('#summary-prompt').fill('Focus on decisions and owners.');
  await settings.locator('#summary').uncheck();
  // Leaving Settings flushes the prompt without destroying the page.
  const firstSettings = settings;
  let settingsClosed = hiddenSettings(settings);
  await page.locator('#nav-calls').click();
  await settingsClosed;
  for (let i = 0; i < 30; i++) {
    if (JSON.parse(fs.readFileSync(path.join(data, 'settings.json'))).summary_prompt === 'Focus on decisions and owners.') break;
    await sleep(100);
  }
  const savedSettings = JSON.parse(fs.readFileSync(path.join(data, 'settings.json')));
  assert.equal(savedSettings.summary, false);
  assert.equal(savedSettings.summary_prompt, 'Focus on decisions and owners.', 'leaving Settings saves the latest summary prompt');
  assert.equal(savedSettings.assistants.claude, 'setup', 'an assistant saved as added (or 2.0.7\'s setup) is saved as set up');
  assert.equal(await page.locator('#view-title').innerText(), 'Calls');
  await shot('calls-light');
  await page.locator('.call-row').click();
  await page.locator('#recording-player').waitFor();
  await shot('call-light');
  await shot('call-summary-light');
  for (const name of ['Transcript', 'Coach']) { await page.getByRole('tab', { name: new RegExp(`^${name}`) }).click(); await shot(`call-${name.toLowerCase()}-light`); }
  await page.getByRole('tab', { name: 'Summary', exact: true }).click();
  // The summary being written (the recorder settles a stale one as the call opens, so it is marked after that).
  fs.writeFileSync(path.join(dir, 'summary.md'), `# Design review\n\n## Overview\n\n${SUMMARY_PLACEHOLDER}\n`);
  write(path.join(dir, 'summary.json'), { status: 'pending', at: Date.now() });
  await page.waitForFunction(() => !document.getElementById('status-strip')?.hidden && /Writing summary/.test(document.getElementById('status-strip')?.innerText || '') && Boolean(document.querySelector('.skeleton')));
  await shot('call-processing-light');
  fs.writeFileSync(path.join(dir, 'summary.md'), markdown);
  write(path.join(dir, 'summary.json'), summaryJson);
  await page.locator('.outcome').waitFor();
  assert.equal(await page.locator('#status-strip').isHidden(), true);
  // This call's page and the window's state as main gives them, for the Answer in Call.md check below.
  const askPage = await page.evaluate((id) => Promise.all([window.callmd.invoke('app', { type: 'call', id }), window.callmd.invoke('app', { type: 'state' })]), id);
  await page.locator('#nav-connect').click();
  await shot('connect-light');
  // Assistants on a call's page uses the same Settings › Assistants destination.
  await page.evaluate(() => window.callmd.invoke('app', { type: 'settings', tab: 'assistants' }));
  settings = await settingsPage(); await loadedSettings(settings);
  assert.equal(settings, firstSettings, 'returning to Settings reuses the page');
  await settings.waitForFunction(() => !document.getElementById('tab-ai').hidden);
  settingsClosed = hiddenSettings(settings);
  await page.locator('#nav-connect').click();
  await settingsClosed;
  // ⌘, (Ctrl+, elsewhere) in the window opens Settings; a page closing itself returns to Calls.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
  settings = await settingsPage();
  assert.ok(settings, 'the shortcut opens Settings');
  await loadedSettings(settings);
  await page.waitForFunction(() => document.getElementById('view-title').textContent === 'Settings');
  settingsClosed = settings.waitForEvent('close');
  await settings.evaluate(() => window.close());
  await settingsClosed;
  await page.waitForFunction(() => document.getElementById('view-title').textContent === 'Calls');
  // Closing the window closes Settings with it; Settings opens the window again, on Settings.
  await page.locator('#settings').click();
  settings = await settingsPage(); await loadedSettings(settings);
  settingsClosed = settings.waitForEvent('close');
  const appClosed = page.waitForEvent('close');
  await page.evaluate(() => window.close());
  await Promise.all([appClosed, settingsClosed]);
  await widget.evaluate(() => window.callmd.send('widget', { type: 'option-action', id: 'coach' }));
  for (let i = 0; i < 50 && !(page = context.pages().find(p => !p.isClosed() && p.url().endsWith('/app.html'))); i++) await sleep(100);
  assert.ok(page, 'Settings opens the window when it was closed');
  page.on('pageerror', error => errors.push(String(error)));
  await page.emulateMedia({ colorScheme: null });
  settings = await settingsPage(); await loadedSettings(settings);
  await settings.waitForFunction(() => !document.getElementById('tab-transcript').hidden);
  await page.waitForFunction(() => document.getElementById('view-title').textContent === 'Settings');
  assert.ok(await fits(), 'Settings fills the main area of a window it opened');
  await settings.evaluate(() => window.callmd.invoke('settings', { type: 'save', patch: { appearance: 'dark' } }));
  await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches);
  await page.locator('#nav-connect').click();
  await shot('connect-dark');
  await page.locator('#nav-calls').click();
  await page.locator('.call-row').click();
  await page.locator('#recording-player').waitFor();
  fs.rmSync(dir, { recursive: true });
  await page.getByText('This call couldn’t be opened', { exact: true }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('iframe').count(), 0, 'deleted call removes stale player');
  // The sidebar foot's credit balance, signed in with a key against the stand-in VideoDB: nothing while the balance is
  // unknown, "$12.40 credit" with Add credit at the line's end (a quiet button that opens billing), and under $1 the amount in amber and Add credit the ember button.
  const settingsTheme = async (mode) => {
    await account({ type: 'save', patch: { appearance: mode } });
    await page.waitForFunction((m) => matchMedia(`(prefers-color-scheme: ${m})`).matches, mode);
  };
  const signedInWith = async (balance) => {
    usage = balance; const reads = usageReads;
    assert.equal((await account({ type: 'apikey', key: KEY })).ok, true, 'signed in to the stand-in');
    for (let i = 0; i < 50 && usageReads === reads; i++) await sleep(100);
    assert.ok(usageReads > reads, 'the balance is read once signed in');
  };
  assert.equal((await account({ type: 'signout' })).ok, true);
  await signedInWith({});
  await page.waitForFunction(() => document.getElementById('account-label').textContent === 'qa@example.com');
  await sleep(800); // the read lands and the window is refreshed
  assert.equal(await page.locator('#credit').isHidden(), true, 'no balance shown when VideoDB gives none');
  assert.equal((await account({ type: 'signout' })).ok, true);
  await signedInWith({ credit_balance: 12.4 });
  await page.waitForFunction(() => !document.getElementById('credit').hidden);
  assert.equal((await page.locator('#credit').innerText()).replace(/\s+/g, ' ').trim(), '$12.40 credit Add credit');
  assert.equal(await page.locator('#credit').evaluate((n) => n.classList.contains('low')), false);
  // Add credit as the window's buttons draw it: beside the balance the neutral fill (.button), compact; under $1 the ember (.button.primary).
  const looksLike = (cls) => page.locator('#add-credit').evaluate((b, c) => {
    const probe = Object.assign(document.createElement('button'), { className: c });
    document.body.append(probe);
    const s = getComputedStyle(b), p = getComputedStyle(probe);
    const r = { fill: s.backgroundColor === p.backgroundColor, ink: s.color === p.color, height: b.getBoundingClientRect().height };
    probe.remove();
    return r;
  }, cls);
  const quiet = await looksLike('button');
  assert.ok(quiet.fill && quiet.ink && quiet.height >= 22 && quiet.height <= 26, `Add credit is a quiet button beside the balance: ${JSON.stringify(quiet)}`);
  await shot('credit-dark');
  const opened = () => (fs.readFileSync(logFile, 'utf8').match(/a web page would open here/g) || []).length;
  const before = opened();
  await page.locator('#add-credit').click();
  for (let i = 0; i < 30 && opened() === before; i++) await sleep(100);
  assert.equal(opened(), before + 1, 'Add credit opens the billing page');
  await settingsTheme('light');
  await shot('credit-light');
  assert.equal((await account({ type: 'signout' })).ok, true);
  await page.waitForFunction(() => document.getElementById('credit').hidden);
  await signedInWith({ credit_balance: 0.5 });
  await page.waitForFunction(() => document.getElementById('credit').classList.contains('low') && !document.getElementById('credit').hidden);
  assert.equal(await page.locator('#credit-amount').innerText(), '$0.50');
  const ember = await looksLike('button primary');
  assert.ok(ember.fill && ember.ink && ember.height === 28, `under $1 Add credit is the full-width ember button: ${JSON.stringify(ember)}`);
  await shot('credit-low-light');
  await settingsTheme('dark');
  await shot('credit-low-dark');
  // Settings: Open finished calls in (General) saves at once, and the Meetings row is drawn for settings-ask.js to fill.
  {
    await page.locator('#settings').click();
    const s2 = await settingsPage(); await loadedSettings(s2);
    await s2.evaluate(() => window.showTab('general'));
    assert.equal(await s2.locator('#open-calls button[aria-pressed="true"]').getAttribute('data-v'), 'browser', 'calls open in the browser by default');
    await s2.locator('#open-calls button[data-v="app"]').click();
    await s2.waitForFunction(() => document.querySelector('#open-calls button[data-v="app"]').getAttribute('aria-pressed') === 'true');
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).open_calls, 'app', 'Open finished calls in saves');
    await s2.locator('#open-calls button[data-v="browser"]').click();
    await s2.evaluate(() => window.showTab('calendar'));
    assert.equal(await s2.locator('#meetings-sync').count(), 1, 'the Meetings switch is drawn');
    assert.equal(await s2.locator('#meetings-sync').getAttribute('data-key'), null, 'it is not part of the generic save');
    assert.equal(await s2.locator('#meetings-sync').isChecked(), false);
    assert.equal(await s2.locator('#meetings-card .engines').count(), 0, 'the section has no engine switcher');
    assert.equal(await s2.locator('#meetings-status').innerText(), 'Reminders and call names from your calendar');
    assert.equal(await s2.locator('#meetings-setup').isHidden(), true, 'no separate setup button');
    await s2.locator('#meetings-sync').click();
    await s2.getByRole('heading', { name: "Where's your calendar?" }).waitFor();
    await s2.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await s2.locator('#meetings-sync').isChecked(), false);
    assert.deepEqual(await s2.locator('#tab-calendar .seg-head').allInnerTexts(), ['CALENDAR', 'REMINDERS']);
    assert.equal(await s2.locator('#meetings-card #meetings-sync').count(), 1, 'Upcoming meetings in its own section');
    await s2.evaluate(() => window.showTab('ai'));
    assert.equal(await s2.locator('#summary-card .logo').count(), 0, 'no faded-logo controls in this card');
    assert.deepEqual(await s2.locator('#tab-ai .seg-head').allInnerTexts(), ['DEFAULT AI APP', 'IN CALL.MD']);
    assert.equal(await s2.locator('#tab-ai .card').count(), 2, 'Default AI app, chat and summary');
    await shot('settings-open-calls-meetings');
    const closed = hiddenSettings(s2); await page.locator('#nav-calls').click(); await closed;
  }
  // Settings › General: Show tips, right after Start and stop sounds, with its line; it saves at once.
  {
    await page.locator('#settings').click();
    const s3 = await settingsPage(); await loadedSettings(s3);
    await s3.evaluate(() => window.showTab('general'));
    const row = await s3.evaluate(() => {
      const box = document.getElementById('show-tips'), r = box.closest('.row');
      return { label: r.querySelector('label').firstChild.textContent, hint: r.querySelector('.info').dataset.tip, after: Boolean(r.previousElementSibling.querySelector('#sounds')), checked: box.checked };
    });
    assert.deepEqual(row, { label: 'Show tips', hint: 'Now and then, a short tip about something Call.md can do', after: true, checked: false }, 'the Show tips row (off in this check until now)');
    await s3.locator('#show-tips').check();
    for (let i = 0; i < 30 && JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).show_tips !== true; i++) await sleep(100);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).show_tips, true, 'Show tips saves');
    await s3.evaluate(() => document.getElementById('show-tips').closest('.row').scrollIntoView({ block: 'center' }));
    await shot('settings-show-tips');
    const closed = hiddenSettings(s3); await page.locator('#nav-calls').click(); await closed;
  }
  // The window's tip (lib/tips.js): with no assistant set up to ask in, a few days after the Saved card offered it, the window opening shows "Ask about any call" at
  // the foot of the sidebar, above the credit; × closes it, and the × counts.
  {
    const TIPS = ['live-ask', 'shortcut', 'pop-out', 'pin', 'screen-pause', 'answer-here', 'open-calls', 'connect', 'meetings', 'summary-focus', 'summary-language'];
    const seen = Object.fromEntries(TIPS.filter((t) => t !== 'connect').map((t) => [t, { shown: 1, done: true, closed: 0, last: 0 }]));
    const saved = JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'));
    // The connect tip is the second unasked offer, a few days after the first Saved card's (lib/connect-card.js).
    write(path.join(data, 'settings.json'), { ...saved, assistants: { asked: { count: 1, last: Date.now() - 4 * 86400000 } }, tips: { ...saved.tips, seen, idle_at: Date.now() } });
    const gone = page.waitForEvent('close'); await page.evaluate(() => window.close()); await gone;
    await widget.evaluate(() => window.callmd.invoke('widget', { type: 'recent-run', action: 'all-calls' }));
    for (let i = 0; i < 40; i++) { page = context.pages().find(p => !p.isClosed() && p.url().endsWith('/app.html')); if (page) break; await sleep(100); }
    assert.ok(page, 'the window opens again');
    await page.emulateMedia({ colorScheme: null });
    await page.waitForFunction(() => !document.getElementById('tip-card').hidden);
    const card = await page.evaluate(() => {
      const c = document.getElementById('tip-card'), r = c.getBoundingClientRect(), credit = document.getElementById('credit').getBoundingClientRect();
      return { title: c.querySelector('.tip-title').textContent, line: c.querySelector('.tip-line').textContent, actions: [...c.querySelectorAll('.button')].map((b) => b.textContent), close: c.querySelector('.tip-close').getAttribute('aria-label'), aboveCredit: r.bottom <= credit.top + 1, inSidebar: Boolean(c.closest('.sidebar')) };
    });
    assert.deepEqual(card, { title: 'Ask about any call', line: 'Connect Claude or ChatGPT to your calls.', actions: ['Connect'], close: 'Close tip', aboveCredit: true, inSidebar: true });
    for (const mode of ['dark', 'light']) { await settingsTheme(mode); await page.waitForFunction(() => !document.getElementById('tip-card').hidden); await shot(`window-tip-${mode}`); }
    await page.locator('#tip-card .tip-close').click();
    await page.waitForFunction(() => document.getElementById('tip-card').hidden);
    const counts = JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).tips.seen.connect;
    assert.deepEqual([counts.shown, counts.closed, counts.done], [1, 1, false], 'shown once, closed once');
    assert.deepEqual(fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => l.includes('"msg":"tip"')).map((l) => JSON.parse(l)).map((e) => `${e.id}:${e.what}`), ['connect:shown', 'connect:closed']);
  }
  // Get started (lib/education.js): the checklist above the sidebar's foot, the sample call opened only from it, one
  // pointer at a time on a real control, the Settings step docked in the checklist with the row ringed, and × closing it.
  {
    // Dev Electron builds have no macOS TCC capture grants, so close Setup via its real × button before checking pointers.
    await widget.evaluate(() => window.callmd.send('widget', { type: 'pill-action', id: 'dismiss', slot: 'setup' }));
    await sleep(150);
    const saved = JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'));
    write(path.join(data, 'settings.json'), { ...saved, education: { firstRun: 'offered', steps: {}, lastVersion: null, highlights: {} } });
    const gone = page.waitForEvent('close'); await page.evaluate(() => window.close()); await gone;
    await widget.evaluate(() => window.callmd.invoke('widget', { type: 'recent-run', action: 'all-calls' }));
    for (let i = 0; i < 40; i++) { page = context.pages().find(p => !p.isClosed() && p.url().endsWith('/app.html')); if (page) break; await sleep(100); }
    assert.ok(page, 'the window opens again');
    await page.emulateMedia({ colorScheme: null });
    await page.waitForFunction(() => !document.getElementById('get-started').hidden);
    const list = await page.evaluate(() => [...document.querySelectorAll('#get-started .gs-step')].map((b) => b.textContent));
    assert.deepEqual(list, ['Record a call', 'Find a call', 'Read the transcript', 'Ask about a call', 'Choose where calls open']);
    const st = await page.evaluate(() => window.callmd.invoke('app', { type: 'state' }));
    assert.ok(!st.calls.some((c) => c.id === 'sample'), 'the sample is never in Calls');
    assert.equal((await page.evaluate(() => window.callmd.invoke('app', { type: 'share-call', id: 'sample' }))).ok, false, 'nothing on the sample is shared');
    for (const mode of ['dark', 'light']) { await settingsTheme(mode); await page.waitForFunction(() => !document.getElementById('get-started').hidden); await shot(`get-started-${mode}`); }
    await page.locator('#get-started .gs-step', { hasText: 'Read the transcript' }).click();
    await page.waitForFunction(() => !document.getElementById('edu-coach').hidden && !document.getElementById('edu-spot').hidden);
    assert.equal(await page.locator('.call-header .sample-badge, #call-meta .sample-badge').count() > 0, true, 'the sample is marked');
    const ring = await page.evaluate(() => { const s = document.getElementById('edu-spot').getBoundingClientRect(), t = document.getElementById('tab-Transcript').getBoundingClientRect(); return Math.abs(s.left + 6 - t.left) < 2 && Math.abs(s.width - 12 - t.width) < 2; });
    assert.ok(ring, 'the spotlight sits on the Transcript tab');
    await shot('get-started-transcript'); // in the current theme: changing it goes through Settings, which would leave this page
    await page.locator('#tab-Transcript').click();
    await page.waitForFunction(() => document.getElementById('edu-coach').dataset.step === 'ask');
    await shot('get-started-ask'); // in the current theme: changing it goes through Settings, which would leave this page
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).education.steps.transcript, true, 'its own action ticks the step');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('edu-coach').hidden);
    await page.locator('#get-started .gs-step', { hasText: 'Choose where calls open' }).click();
    const s = await settingsPage(); await loadedSettings(s);
    await s.waitForFunction(() => document.querySelector('.row.edu-point') !== null);
    await page.waitForFunction(() => document.getElementById('edu-coach').classList.contains('docked'));
    await shot('get-started-settings'); // in the current theme: changing it goes through Settings, which would leave this page
    await page.locator('#edu-coach .button.primary').click();
    await s.waitForFunction(() => document.querySelector('.row.edu-point') === null);
    // A pointer cancelled before its row was focused leaves no ring and no late focus; hiding Settings clears a ring.
    await page.evaluate(async () => { const a = window.callmd.invoke('app', { type: 'education-point', step: 'open-calls' }); await window.callmd.invoke('app', { type: 'education-point', step: '' }); await a; });
    await sleep(800);
    assert.equal(await s.evaluate(() => document.querySelector('.row.edu-point') === null), true, 'unpoint cancels a pending ring');
    await page.evaluate(() => window.callmd.invoke('app', { type: 'education-point', step: 'open-calls' }));
    await s.waitForFunction(() => document.querySelector('.row.edu-point') !== null);
    const closed = hiddenSettings(s); await page.locator('#nav-calls').click(); await closed;
    assert.equal(await s.evaluate(() => document.querySelector('.row.edu-point') === null), true, 'hiding Settings clears the ring');
    await page.evaluate(() => window.callmd.invoke('app', { type: 'education-point', step: '' }));
    await page.locator('#get-started .gs-close').click();
    await page.waitForFunction(() => document.getElementById('get-started').hidden);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).education.dismissed, true, '× closes it for good');
  }
  // Help & what's new (lib/whats-new-page.js): sidebar order, menu, Replay guide, What's new page with bundled
  // CHANGELOG.md rendered without links or raw markdown, and See it pulsing Settings without changing preferences.
  {
    await page.waitForFunction(() => !document.getElementById('nav-help').hidden);
    await page.locator('#nav-help').click();
    await page.waitForFunction(() => !document.getElementById('help-menu').hidden);
    const menuItems = await page.evaluate(() => [...document.querySelectorAll('#help-menu button')].map((b) => b.textContent.trim()));
    assert.deepEqual(menuItems, ['Replay guide', 'What’s new', 'Release notes']);
    await page.locator('#help-replay').click();
    await page.waitForFunction(() => !document.getElementById('get-started').hidden);
    const ordered = await page.evaluate(() => {
      const gs = document.getElementById('get-started').getBoundingClientRect();
      const help = document.getElementById('help-foot').getBoundingClientRect();
      const account = document.querySelector('.account').getBoundingClientRect();
      return gs.bottom <= help.top + 1 && help.bottom <= account.top + 1;
    });
    assert.ok(ordered, 'Get started sits above Help & what’s new, directly above account');
    await page.locator('#nav-help').click();
    await page.waitForFunction(() => !document.getElementById('help-menu').hidden);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.waitForFunction(() => !document.getElementById('help-menu').hidden && document.activeElement.id === 'help-notes');
    await page.keyboard.press('Tab');
    await page.waitForFunction(() => document.getElementById('help-menu').hidden && document.getElementById('nav-help').getAttribute('aria-expanded') === 'false');
    await page.locator('#nav-help').click();
    await page.waitForFunction(() => !document.getElementById('help-menu').hidden);
    await page.locator('#help-whats-new').click();
    await page.waitForFunction(() => document.getElementById('whats-new-page') !== null);
    assert.equal(await page.locator('#view-title').textContent(), 'What’s new');
    assert.equal(await page.locator('#back').isVisible(), true, 'back arrow shown on What’s new');
    const st = await page.evaluate(() => window.callmd.invoke('app', { type: 'state' }));
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).education.seenPage, st.whatsNew.version, 'seenPage saved');
    const pageCheck = await page.evaluate(() => {
      const root = document.getElementById('whats-new-page');
      return {
        links: root.querySelectorAll('a').length,
        bullets: root.querySelectorAll('.wn-note-item').length,
        rawBold: /\*\*/.test(root.textContent || ''),
      };
    });
    assert.equal(pageCheck.links, 0, 'no underlined link tags');
    assert.ok(pageCheck.bullets > 0, 'bundled CHANGELOG.md bullets rendered');
    assert.equal(pageCheck.rawBold, false, 'no raw markdown bold markers');
    const beforeOpenCalls = JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).open_calls;
    const seeSettings = await page.evaluate(() => window.callmd.invoke('app', { type: 'education-see-it', target: 'settings.general.openCalls' }));
    assert.equal(seeSettings.ok, true);
    assert.equal(seeSettings.view, 'settings');
    const s = await settingsPage(); await loadedSettings(s);
    await s.waitForFunction(() => document.querySelector('#open-calls-row.edu-pulse') !== null);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).open_calls, beforeOpenCalls, 'See it never changes open_calls');
    const seeCall = await page.evaluate(() => window.callmd.invoke('app', { type: 'education-see-it', target: 'call.transcript' }));
    assert.equal(seeCall.ok, true);
    assert.equal(seeCall.view, 'call');
    assert.equal(seeCall.pulse, '#tab-Transcript');
    const closed = hiddenSettings(s); await page.locator('#nav-calls').click(); await closed;
    await page.locator('#get-started .gs-close').click();
    await page.waitForFunction(() => document.getElementById('get-started').hidden);
  }
  assert.deepEqual(errors, []);
  await answerHereCheck(...askPage);
  await callsListRefreshCheck();
  await summaryRewriteCheck(await page.evaluate(() => window.callmd.invoke('app', { type: 'state' })));
  // The same pages on Windows and Linux, with nothing installed, signed in and out (main's own answers, changed).
  {
    await page.locator('#settings').click();
    const s = await settingsPage(); await loadedSettings(s);
    const settingsData = await s.evaluate(() => window.callmd.invoke('settings', { type: 'load' }));
    const closed = hiddenSettings(s); await page.locator('#nav-calls').click(); await closed;
    await platformCheck(settingsData, await page.evaluate(() => window.callmd.invoke('app', { type: 'state' })));
  }
  console.log('PASS native app: Settings › Assistants and the Connect page on Windows and Linux with nothing installed, signed in and out, Settings Open finished calls in and the Meetings row, Show tips in Settings and the window\'s tip with its ×, list, search, Calls list refresh (live row, pill-free processing/sending/ready/failed, avatars, Coming up, empty), motion (page and tab View Transitions, sidebar highlight, tab underline), source quotes, transcript escaping, tabs, Connect, processing-to-ready, scoped seeking, isolated iframe, themes, the call page (processing steps, jump chips, owner, ticks kept, Copy summary, Copy link, Ask with a suggestion and a typed question, pins on the track and in the rail, time chips and pins seek, transcript bubbles, Coach), Settings in the window (gear, ⌘, underlined tabs with arrow keys, tab routing, leaving saves, window closed, Answers), deleted call, the credit balance in the sidebar foot (unknown, shown, Add credit, low), Answer in Call.md on a call\'s page (on, off, during a recording, each state of the answer, said once, Reduce Motion), Who spoke (compact, open by share, two speakers)');
} finally {
  if (browser) await browser.close().catch(() => {});
  api.close();
  child.kill('SIGTERM');
  await Promise.race([new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve)), sleep(5000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  fs.rmSync(data, { recursive: true, force: true });
}
