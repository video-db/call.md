// Headless renderer checks. No Electron, installed agents, credentials or network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { test, before, after } from 'node:test';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { routes } = require('../recorder/lib/assistants');
const { cardView } = require('../recorder/lib/connect-card');
const { engineChoice } = require('../recorder/lib/summary-engines');
const { claudeFlags } = require('../recorder/lib/claude-direct');
const meetings = require('../recorder/lib/meetings-job');
const ready = { state: 'ready' };
const codex = { id: 'codex', name: 'Codex', allowed: true, found: true };
const claude = { id: 'claude', name: 'Claude Code', allowed: false, found: true };
const account = { signedIn: true };
const errors = [];
let browser;

before(async () => {
  assert.ok(Object.values(claudeFlags()).every(Boolean), 'Claude Code ships on in 2.0.10; these pages get their Claude state from the data below');
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  assert.deepEqual(errors, []);
});

async function page(t, surface, data, { deviceScaleFactor = 1, reducedMotion = 'reduce', pane = false, engine = browser } = {}) {
  const p = await engine.newPage({ offline: true, deviceScaleFactor, reducedMotion, serviceWorkers: 'block' });
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  p.on('pageerror', (e) => errors.push(e.message));
  await p.route(/^https?:/, (route) => { errors.push('unexpected network request'); return route.abort(); });
  await p.addInitScript(({ data, template, pane }) => {
    const handlers = [];
    const qa = window.qa = { data, sent: [], emit: (m) => handlers.forEach((fn) => fn(m)) };
    window.callmd = {
      platform: data.platform, settingsPane: pane,
      on: (_, fn) => handlers.push(fn),
      send: (_, m) => qa.sent.push(m),
      async invoke(channel, m) {
        qa.sent.push(m);
        if (qa.reply) {
          const result = qa.reply(m);
          if (result) return result;
        }
        if (m.type === 'settings-template') return template;
        if (channel === 'settings' || m.type === 'state') return qa.data;
        if (m.type === 'call') return { id: m.id, title: 'Example', durationSec: 60 };
        if (m.type === 'ask-here') return qa.agreed ? { ok: true, token: 'one' } : { needsConsent: true, agent: 'codex' };
        if (m.type === 'answer-here-consent') qa.agreed = true;
        return { ok: true };
      },
    };
  }, { data, pane, template: surface === 'app' ? fs.readFileSync(new URL('../recorder/ui/settings.html', import.meta.url), 'utf8') : null });
  await p.goto(new URL('../recorder/ui/' + surface + '.html', import.meta.url).href);
  if (surface === 'settings' && !pane) await p.evaluate(() => window.showTab('assistants'));
  return p;
}

function settings(ask) {
  return {
    account, languages: [], settings: { reminders: {} }, ask,
    assistants: { codex: ready, claude: null, claudeMcp: null },
    meetingsJob: { assistant: 'codex', assistants: [codex, claude], on: false, line: 'Off.' },
    answerHere: { on: false, ready: true, agent: 'codex' },
    summaryEngine: engineChoice({}), // VideoDB writes it; Claude Code and Codex are offered beside it
    features: features(),
  };
}

// The chat, meetings and summary card's state (lib/features.js), as the engine side sends it.
const NAMES = { videodb: 'VideoDB', codex: 'Codex', 'claude-code': 'Claude Code' };
const E = (id, state = 'ready', extra = {}) => ({ id, name: NAMES[id], state, fix: null, consented: true, last: null, ...extra });
function features(over = {}) {
  return {
    chat: { on: false, selected: 'codex', engines: [E('codex'), E('claude-code')], fallback: 'ask', ...over.chat },
    meetings: { on: false, selected: 'codex', engines: [E('codex'), E('claude-code')], fallback: null, ...over.meetings },
    summary: { on: true, selected: 'videodb', engines: [E('videodb'), E('codex'), E('claude-code')], fallback: 'videodb', ...over.summary },
  };
}
const card = (data, over) => ({ ...data, features: features(over) });
const chips = (s, f) => s.locator(`.feat[data-feature="${f}"] .engine`);

const open = async (p, id) => {
  await p.evaluate((id) => window.qa.emit({ type: 'open', id }), id);
  await p.waitForFunction((id) => window.callmdSelectedCall() === id && document.querySelector('#ask-input'), id);
};
const question = async (p) => {
  await p.locator('#ask-input').fill('Example question');
  await p.locator('#ask-input').press('Enter');
};
const asks = (p) => p.evaluate(() => window.qa.sent.filter((m) => ['ask-here', 'answer-here-consent'].includes(m.type)));
const call = async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), answerHere: { on: true } });
  await open(p, 'first');
  await p.locator('#ask-target-here').click();
  return p;
};

test('Codex first use, Not now, then agree once and retry the original question', async (t) => {
  const p = await call(t);
  await question(p);
  assert.match(await p.locator('#ask-here-consent').innerText(), /OpenAI under your Codex account/);
  await p.locator('#ask-here-consent-cancel').click();
  assert.equal((await asks(p)).length, 1);
  await question(p);
  await p.evaluate(() => {
    const ok = document.getElementById('ask-here-consent-ok');
    ok.click();
    ok.click();
  });
  const sent = await asks(p);
  assert.deepEqual(sent.map((m) => m.type), ['ask-here', 'ask-here', 'answer-here-consent', 'ask-here']);
  assert.deepEqual(sent[3], sent[1]);
  assert.equal(await p.locator('#ask-here-consent').isHidden(), true);
});

test('Escape returns Ask to the app target and dismisses consent without leaving the call', async (t) => {
  const p = await call(t);
  await question(p);
  await p.locator('#ask-input').press('Escape');
  assert.equal(await p.evaluate(() => window.callmdSelectedCall()), 'first');
  assert.equal(await p.locator('#ask-here-consent').isHidden(), true);
  assert.equal(await p.locator('#ask-target-app').getAttribute('aria-checked'), 'true');
  assert.equal((await asks(p)).length, 1);
});

test('pending consent cannot submit a question on a different call', async (t) => {
  const p = await call(t);
  await question(p);
  await p.evaluate(() => {
    window.qa.reply = (m) => m.type === 'answer-here-consent' && new Promise((resolve) => {
      window.qa.finish = () => resolve({ ok: true });
    });
  });
  await p.locator('#ask-here-consent-ok').click();
  await open(p, 'second');
  await p.evaluate(() => window.qa.finish());
  assert.equal((await asks(p)).length, 2);
});

test('an answer cannot follow the person to another call', async (t) => {
  const p = await call(t);
  await p.evaluate(() => window.qa.emit({ type: 'ask-here', phase: 'start', id: 'first', token: 'one' }));
  await open(p, 'second');
  await p.evaluate(() => window.qa.emit({ type: 'ask-here', phase: 'text', id: 'first', token: 'one', text: 'Private' }));
  assert.equal(await p.locator('#ask-here-answer').isHidden(), true);
  await p.locator('#ask-target-here').click();
  await question(p);
  assert.equal((await asks(p)).at(-1).id, 'second');
});

test('turning off local chat clears a local draft so Enter cannot send it to the app target', async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), askDefault: 'chatgpt', answerHere: { on: true } });
  await open(p, 'first');
  await p.locator('#ask-target-here').click();
  const input = p.locator('#ask-input');
  await input.focus();
  await input.fill('Private local draft');
  assert.equal(await p.locator('#ask-go').isDisabled(), false);
  assert.equal(await p.evaluate(() => document.activeElement === document.getElementById('ask-input')), true);
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { ...window.qa.data, answerHere: { on: false } } }));
  assert.equal(await p.locator('#ask-box').getAttribute('data-mode'), 'ask');
  assert.equal(await input.inputValue(), '');
  assert.equal(await p.evaluate(() => document.activeElement === document.getElementById('ask-input')), false);
  assert.equal(await p.locator('#ask-go').isDisabled(), true);
  await p.keyboard.press('Enter');
  await input.press('Enter');
  assert.deepEqual(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask' || m.type === 'ask-here')), []);
});

test('signing out with local chat on clears an app draft so Enter cannot send it to the local agent', async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), askDefault: 'claude', answerHere: { on: true } });
  await open(p, 'first');
  const input = p.locator('#ask-input');
  await input.fill('Intentional draft');
  await p.locator('#ask-target-here').click();
  assert.equal(await input.inputValue(), 'Intentional draft');
  await p.locator('#ask-target-app').click();
  assert.equal(await input.inputValue(), 'Intentional draft');
  await input.focus();
  await input.fill('Cloud draft before sign-out');
  assert.equal(await p.locator('#ask-box').getAttribute('data-mode'), 'ask');
  assert.equal(await p.locator('#ask-go').isDisabled(), false);
  assert.equal(await p.evaluate(() => document.activeElement === document.getElementById('ask-input')), true);
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { ...window.qa.data, account: { signedIn: false }, answerHere: { on: true } } }));
  assert.equal(await p.locator('#ask-box').getAttribute('data-mode'), 'here');
  assert.equal(await p.locator('#ask-target').isHidden(), true);
  assert.equal(await input.inputValue(), '');
  assert.equal(await p.evaluate(() => document.activeElement === document.getElementById('ask-input')), false);
  assert.equal(await p.locator('#ask-go').isDisabled(), true);
  await p.keyboard.press('Enter');
  await input.press('Enter');
  assert.deepEqual(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask' || m.type === 'ask-here')), []);
});

const ENGINES = [{ id: 'codex', name: 'Codex', state: 'ready' }, { id: 'claude-code', name: 'Claude Code', state: 'ready' }];
const draftGone = async (p, input) => {
  assert.equal(await input.inputValue(), '');
  assert.equal(await p.evaluate(() => document.activeElement === document.getElementById('ask-input')), false);
  assert.equal(await p.locator('#ask-go').isDisabled(), true);
  await p.keyboard.press('Enter');
  await input.press('Enter');
  assert.deepEqual(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask' || m.type === 'ask-here')), []);
};

test('changing the chat engine in Settings clears a local draft so Enter cannot send it to the other engine', async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), askDefault: 'claude', answerHere: { on: true } });
  await open(p, 'first');
  await p.locator('#ask-target-here').click();
  const input = p.locator('#ask-input');
  await input.focus();
  await input.fill('Draft for Codex');
  await p.evaluate((engines) => window.qa.emit({ type: 'state', state: { ...window.qa.data, answerHere: { on: true, agent: 'claude' }, features: { chat: { on: true, selected: 'claude-code', engines } } } }), ENGINES);
  assert.equal(await p.locator('#ask-box').getAttribute('data-mode'), 'here');
  assert.equal(await p.locator('#ask-target-here').innerText(), 'Claude Code');
  await draftGone(p, input);
});

test('changing the default AI app in Settings clears an app draft so Enter cannot send it to the other app', async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), askDefault: 'claude' });
  await open(p, 'first');
  const input = p.locator('#ask-input');
  await input.focus();
  await input.fill('Draft for Claude');
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { ...window.qa.data, askDefault: 'chatgpt' } }));
  assert.equal(await p.locator('#ask-box').getAttribute('data-mode'), 'ask');
  assert.equal(await input.getAttribute('placeholder'), 'Ask ChatGPT about this call');
  await draftGone(p, input);
});

test('a Settings change to the assistant behind the other target keeps the draft', async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), askDefault: 'claude', answerHere: { on: true } });
  await open(p, 'first');
  const input = p.locator('#ask-input');
  await input.fill('Draft for Claude');
  await p.evaluate((engines) => window.qa.emit({ type: 'state', state: { ...window.qa.data, answerHere: { on: true, agent: 'claude' }, features: { chat: { on: true, selected: 'claude-code', engines } } } }), ENGINES);
  assert.equal(await p.locator('#ask-box').getAttribute('data-mode'), 'ask');
  assert.equal(await input.inputValue(), 'Draft for Claude');
});

// The saved engine (features.chat.selected) can differ from the one that answers (answerHere.agent) when one is signed out.
test('a fallback to the other local agent clears the draft, and a change of only the saved choice keeps it', async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), askDefault: 'claude', answerHere: { on: true, agent: 'codex' }, features: features({ chat: { on: true, selected: 'codex' } }) });
  await open(p, 'first');
  await p.locator('#ask-target-here').click();
  const input = p.locator('#ask-input');
  await input.focus();
  await input.fill('Draft for Codex');
  // Only the saved choice changes (Claude Code is signed out, so Codex still answers): label, agent and draft stay.
  await p.evaluate((engines) => window.qa.emit({ type: 'state', state: { ...window.qa.data, answerHere: { on: true, agent: 'codex' }, features: { chat: { on: true, selected: 'claude-code', engines } } } }), ENGINES);
  assert.equal(await p.locator('#ask-target-here').innerText(), 'Codex');
  assert.equal(await p.locator('#ask-box').getAttribute('data-agent'), 'codex');
  assert.equal(await input.inputValue(), 'Draft for Codex');
  // Codex falls back to Claude Code while the saved choice stays Codex: the answering agent changed, so the draft goes.
  await p.evaluate((engines) => window.qa.emit({ type: 'state', state: { ...window.qa.data, answerHere: { on: true, agent: 'claude' }, features: { chat: { on: true, selected: 'codex', engines } } } }), ENGINES);
  assert.equal(await p.locator('#ask-target-here').innerText(), 'Claude Code');
  assert.equal(await p.locator('#ask-box').getAttribute('data-agent'), 'claude');
  await draftGone(p, input);
});

test('Enter before Settings reached the page sends nothing to the other agent, and the page then follows main', async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), askDefault: 'claude', answerHere: { on: true, agent: 'codex' }, features: features({ chat: { on: true, selected: 'codex' } }) });
  await open(p, 'first');
  await p.locator('#ask-target-here').click();
  const input = p.locator('#ask-input');
  await input.focus();
  await input.fill('Draft for Codex');
  // Main already answers with Claude Code (already consented), but the page has not heard. Main rejects a mismatch before dispatch.
  await p.evaluate((engines) => {
    window.qa.data = { ...window.qa.data, answerHere: { on: true, agent: 'claude' }, features: { chat: { on: true, selected: 'claude-code', engines } } };
    window.qa.reply = (m) => (m.type === 'ask-here' ? (m.agent === 'claude' ? { ok: true, token: 'one' } : { ok: false, mismatch: true }) : undefined);
  }, ENGINES);
  assert.equal(await p.locator('#ask-target-here').innerText(), 'Codex');
  await input.press('Enter');
  const sent = await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask-here'));
  assert.deepEqual(sent.map((m) => m.agent), ['codex'], 'the request names the agent the page shows');
  await p.waitForFunction(() => document.getElementById('ask-target-here').innerText === 'Claude Code');
  assert.equal(await p.locator('#ask-here-answer').isHidden(), true, 'nothing was answered');
  assert.equal(await p.locator('#ask-here-consent').isHidden(), true);
  assert.equal(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask-here').length), 1, 'nothing was sent again');
  // The refreshed page then treats it as a changed agent: the draft goes, so Enter cannot send it to Claude Code either.
  assert.equal(await input.inputValue(), '');
  await p.keyboard.press('Enter');
  await input.press('Enter');
  assert.equal(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask-here').length), 1);
});

test('with no default the page sends no assistant and says so, so main can refuse once a default exists', async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), askDefault: null });
  await open(p, 'first');
  const input = p.locator('#ask-input');
  await input.fill('Draft for the choice card');
  await input.press('Enter');
  assert.deepEqual(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask').at(-1)), { type: 'ask', assistant: null, unset: true, id: 'first', question: 'Draft for the choice card' });
  // With a default shown, the request names it and is not marked unset.
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { ...window.qa.data, askDefault: 'chatgpt' } }));
  await input.fill('Draft for ChatGPT');
  await input.press('Enter');
  assert.deepEqual(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask').at(-1)), { type: 'ask', assistant: 'chatgpt', id: 'first', question: 'Draft for ChatGPT' });
});

test('changing from no default to ChatGPT clears a draft written for Claude', async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), askDefault: null });
  await open(p, 'first');
  const input = p.locator('#ask-input');
  await input.focus();
  await input.fill('Draft for Claude');
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { ...window.qa.data, askDefault: 'chatgpt' } }));
  assert.equal(await input.getAttribute('placeholder'), 'Ask ChatGPT about this call');
  await draftGone(p, input);
});

// Signed in, local chat on, no default: both targets are visible and the app tab says Claude, but Enter sends the question unset.
const unsetBoth = async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), askDefault: null, answerHere: { on: true } });
  await open(p, 'first');
  assert.equal(await p.locator('#ask-target').isVisible(), true);
  assert.equal(await p.locator('#ask-target-app').innerText(), 'AI app');
  assert.equal(await p.locator('#ask-box').getAttribute('data-mode'), 'ask');
  return p;
};
const cloudAsks = (p) => p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask'));

test('with no default the app segment is the Ask sparkle named "AI app", in either selection, and never names a provider', async (t) => {
  const p = await unsetBoth(t);
  const seg = p.locator('#ask-target-app');
  const brandless = async (label) => {
    assert.equal(await seg.innerText(), 'AI app', label);
    assert.equal(await seg.locator('.target-mark svg').count(), 1, label);
    assert.equal(await seg.getAttribute('data-mark'), 'sparkle', label);
    const text = await p.evaluate(() => [document.getElementById('ask-target').textContent, document.getElementById('ask-input').placeholder, document.getElementById('ask-target-app').getAttribute('aria-label') || ''].join('|'));
    assert.doesNotMatch(text.replace('Claude Code', ''), /Claude|ChatGPT|OpenAI|Anthropic/, label);
    assert.equal(await p.locator('#ask-input').getAttribute('placeholder') === 'Ask about this call' || await p.locator('#ask-box').getAttribute('data-mode') === 'here', true, label);
  };
  await brandless('app selected');
  assert.equal(await seg.getAttribute('aria-checked'), 'true');
  await p.locator('#ask-target-here').click();
  assert.equal(await p.locator('#ask-box').getAttribute('data-mode'), 'here');
  assert.equal(await seg.getAttribute('aria-checked'), 'false');
  await brandless('local selected');
  // Choosing Claude or ChatGPT shows its mark and name, as before.
  for (const [id, name] of [['claude', 'Claude'], ['chatgpt', 'ChatGPT']]) {
    await p.evaluate((d) => window.qa.emit({ type: 'state', state: { ...window.qa.data, askDefault: d } }), id);
    assert.equal(await seg.innerText(), name);
    assert.equal(await seg.getAttribute('data-mark'), id);
  }
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { ...window.qa.data, askDefault: null } }));
  await brandless('unset again');
});

test('with both targets visible and no default, choosing Claude keeps the draft and Enter asks Claude', async (t) => {
  const p = await unsetBoth(t);
  const input = p.locator('#ask-input');
  await input.fill('Draft the tab said was for Claude');
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { ...window.qa.data, askDefault: 'claude' } }));
  assert.equal(await input.inputValue(), 'Draft the tab said was for Claude');
  await input.press('Enter');
  assert.deepEqual(await cloudAsks(p), [{ type: 'ask', assistant: 'claude', id: 'first', question: 'Draft the tab said was for Claude' }]);
});

test('with both targets visible and no default, choosing ChatGPT clears the draft', async (t) => {
  const p = await unsetBoth(t);
  const input = p.locator('#ask-input');
  await input.focus();
  await input.fill('Draft the tab said was for Claude');
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { ...window.qa.data, askDefault: 'chatgpt' } }));
  assert.equal(await p.locator('#ask-target-app').innerText(), 'ChatGPT');
  assert.equal(await input.inputValue(), '');
  assert.equal(await p.evaluate(() => document.activeElement === document.getElementById('ask-input')), false);
  await p.keyboard.press('Enter');
  await input.press('Enter');
  assert.deepEqual(await cloudAsks(p), []);
});

test('with both targets visible and no default, Enter names no assistant, so main offers the choice card', async (t) => {
  const p = await unsetBoth(t);
  const input = p.locator('#ask-input');
  await input.fill('Which dates?');
  await input.press('Enter');
  assert.deepEqual(await cloudAsks(p), [{ type: 'ask', assistant: null, unset: true, id: 'first', question: 'Which dates?' }]);
  assert.deepEqual(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask-here')), [], 'nothing goes to the local agent');
});

test('changing the local chat engine invalidates pending and in-flight consent', async (t) => {
  const p = await call(t);
  await question(p);
  assert.equal(await p.locator('#ask-here-consent').isHidden(), false);
  assert.equal(await p.locator('#ask-here-consent-ok').innerText(), 'Answer with Codex');
  await p.evaluate(() => {
    const engines = [{ id: 'codex', name: 'Codex', state: 'ready' }, { id: 'claude-code', name: 'Claude Code', state: 'ready' }];
    window.qa.emit({ type: 'state', state: { ...window.qa.data, answerHere: { on: true, agent: 'claude' }, features: { chat: { on: true, selected: 'claude-code', engines } } } });
  });
  assert.equal(await p.locator('#ask-here-consent').isHidden(), true);
  assert.equal(await p.locator('#ask-target-here').innerText(), 'Claude Code');
  await p.evaluate(() => document.getElementById('ask-here-consent-ok').click());
  assert.equal((await asks(p)).length, 1);

  await p.evaluate(() => {
    window.qa.reply = (m) => {
      if (m.type === 'ask-here') return { needsConsent: true, agent: 'claude' };
      if (m.type === 'answer-here-consent') return new Promise((resolve) => { window.qa.finishConsent = () => resolve({ ok: true }); });
    };
  });
  await question(p);
  await p.locator('#ask-here-consent-ok').waitFor({ state: 'visible' });
  await p.locator('#ask-here-consent-ok').click();
  await p.waitForFunction(() => typeof window.qa.finishConsent === 'function');
  await p.evaluate(() => {
    const engines = [{ id: 'codex', name: 'Codex', state: 'ready' }, { id: 'claude-code', name: 'Claude Code', state: 'ready' }];
    window.qa.emit({ type: 'state', state: { ...window.qa.data, answerHere: { on: true, agent: 'codex' }, features: { chat: { on: true, selected: 'codex', engines } } } });
  });
  await p.evaluate(() => window.qa.finishConsent());
  await p.waitForTimeout(30);
  assert.deepEqual((await asks(p)).map((m) => m.type), ['ask-here', 'ask-here', 'answer-here-consent']);
});

// Hold only the data reply. Tabs and the shell must work before that reply arrives.
async function delayedSettings(p, rows, tab, field) {
  await p.evaluate(({ rows, tab, field }) => {
    if (!document.body.dataset.hidden) qa.emit({ type: 'hide' });
    qa.reply = m => m.type === 'load' && new Promise(resolve => { qa.fill = () => resolve(qa.data); });
    qa.emit({ type: 'show', rows });
    qa.emit({ type: 'focus', tab });
    if (field) qa.emit({ type: 'focus', field });
  }, { rows, tab, field });
  await p.waitForFunction(() => typeof qa.fill === 'function');
}
async function fillSettings(p) {
  await p.evaluate(() => { qa.fill(); delete qa.fill; });
  await p.waitForFunction(() => document.body.getAttribute('aria-busy') === 'false');
}

test('a newer Settings choice cancels delayed shortcut focus and meeting setup', async t => {
  const p = await page(t, 'settings', settings({ routes: routes() }));
  for (const [tab, field] of [['general', 'key-record'], ['assistants', 'meetings-setup']]) {
    await delayedSettings(p, { credits: true, summary: true, promptHeight: 94 }, tab, field);
    await p.click('#tabbtn-account');
    await fillSettings(p);
    assert.equal(await p.locator('#tab-account').isVisible(), true);
    assert.equal(await p.locator('dialog[open]').count(), 0);
    assert.equal(await p.evaluate(() => document.activeElement.id), 'tabbtn-account');
    await delayedSettings(p, { credits: true, summary: true, promptHeight: 94 }, tab, field);
    await p.evaluate(() => qa.emit({ type: 'focus', tab: 'recording' }));
    await fillSettings(p);
    assert.equal(await p.locator('#tab-recording').isVisible(), true);
    assert.equal(await p.locator('dialog[open]').count(), 0);
  }
});

test('reopening Settings before the sheet close event keeps the new tab free of the previous setup', async t => {
  const p = await page(t, 'settings', settings({ routes: routes() }));
  const result = await p.evaluate(async () => {
    const sheet = document.getElementById('meetings-sheet');
    qa.emit({ type: 'focus', field: 'meetings-setup' });
    if (!sheet.open) throw new Error('Expected the setup sheet to open');
    const closed = new Promise(resolve => sheet.addEventListener('close', resolve, { once: true }));
    qa.emit({ type: 'hide' });
    qa.emit({ type: 'show' });
    qa.emit({ type: 'focus', tab: 'about' });
    await closed;
    return { stale: sheet.open, account: !document.getElementById('tab-account').hidden };
  });
  assert.deepEqual(result, { stale: false, account: true });
});

test('Settings selects its platform before the first load and keeps the Windows card edge fixed', async t => {
  // Headless Chromium normally hides the viewport scrollbar, but not the shell's nested scrollbar.
  const engine = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
  t.after(() => engine.close());
  for (const [platform, name] of [['win32', 'win'], ['darwin', 'mac'], ['linux', 'linux']]) {
    const data = { ...settings({ routes: routes() }), platform };
    const pane = await page(t, 'settings', data, { pane: true, deviceScaleFactor: 1.5, engine });
    assert.equal(await pane.evaluate(() => document.documentElement.className), name);
    const app = await page(t, 'app', data, { deviceScaleFactor: 1.5, engine });
    await app.setViewportSize({ width: 896, height: 604 });
    await pane.setViewportSize({ width: 684, height: 552 });
    const rows = { credits: true, summary: true, promptHeight: 94 };
    await app.evaluate(rows => qa.emit({ type: 'open', view: 'settings', tab: 'ai', rows }), rows);
    await delayedSettings(pane, rows, 'ai');
    const geometry = (page, selector) => page.locator(selector).first().evaluate(card => {
      const slot = document.getElementById('content');
      const scroller = document.querySelector('.settings-main') || slot || document.scrollingElement;
      return {
        gutter: getComputedStyle(scroller).scrollbarGutter,
        scrollbar: getComputedStyle(scroller, '::-webkit-scrollbar').width,
        right: card.getBoundingClientRect().right - (slot?.getBoundingClientRect().left || 0),
      };
    });
    const shell = await geometry(app, '.settings-loading section');
    const pending = await geometry(pane, '#tab-ai .card');
    await fillSettings(pane);
    assert.equal(shell.gutter, 'stable');
    if (platform === 'win32') assert.equal(shell.scrollbar, '8px');
    assert.deepEqual(pending, shell);
    assert.deepEqual(await geometry(pane, '#tab-ai .card'), shell);
    // A short page must keep the same edge even when no thumb is needed.
    await pane.setViewportSize({ width: 684, height: 1050 });
    assert.deepEqual(await geometry(pane, '#tab-ai .card'), shell);
  }
});

test('Settings sidebar items stay in place across normal and narrow pane breakpoints', async t => {
  const engine = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
  t.after(() => engine.close());
  const data = { ...settings({ routes: routes() }), platform: 'win32' };
  const app = await page(t, 'app', data, { deviceScaleFactor: 1.5, engine });
  const pane = await page(t, 'settings', data, { deviceScaleFactor: 1.5, engine, pane: true });
  const rows = { credits: true, summary: true, promptHeight: 94 };
  const positions = (page, selector) => page.locator(selector).evaluateAll(async tabs => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const box = document.getElementById('content')?.getBoundingClientRect() || { left: 0, top: 0 };
    return tabs.map(tab => {
      const r = tab.getBoundingClientRect();
      return [Math.round(r.left - box.left), Math.round(r.top - box.top), Math.round(r.height)];
    });
  });
  for (const width of [680, 720, 760, 768, 824, 896]) {
    await app.setViewportSize({ width, height: 1102 });
    await app.evaluate(rows => qa.emit({ type: 'open', view: 'settings', tab: 'account', rows }), rows);
    const rect = await app.locator('#content').boundingBox();
    await pane.setViewportSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
    await delayedSettings(pane, rows, 'account');
    const shell = await positions(app, '.settings-loading nav > :is(strong, span), .settings-loading nav .nav-foot > *');
    assert.equal(shell.length, 8);
    assert.deepEqual(await positions(pane, '.tabs button'), shell);
    await fillSettings(pane);
    assert.deepEqual(await positions(pane, '.tabs button'), shell);
  }
});

test('AI & summaries reserves the measured Summary choices on cold and reused visits', async t => {
  const engine = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
  t.after(() => engine.close());
  const opts = { deviceScaleFactor: 1.5, engine };
  const geometry = (page, shell = false) => page.evaluate(shell => {
    const row = document.querySelector(shell ? '.summary-card > div:nth-child(2)' : '[data-feature="summary"] .row');
    const card = document.querySelector(shell ? '.summary-card' : '#summary-card');
    return [row.offsetHeight, Math.round(card.getBoundingClientRect().bottom - (document.getElementById('content')?.getBoundingClientRect().top || 0))];
  }, shell);
  for (const signedIn of [true, false]) {
    const data = { ...settings({ routes: routes() }), account: { signedIn }, platform: 'win32' };
    const app = await page(t, 'app', data, opts);
    const rows = { credits: signedIn, summary: true, summaryChoice: false, promptHeight: 94 };
    // On the very first visit there is no measurement. A later cold document gets only the width.
    const first = await page(t, 'settings', data, { ...opts, pane: true });
    await first.setViewportSize({ width: 588, height: 820 });
    await delayedSettings(first, rows, 'ai');
    assert.equal(await first.locator('.summary-engines').isVisible(), false);
    await fillSettings(first);
    await first.waitForFunction(() => qa.sent.some(m => m.type === 'summary-width'));
    rows.summaryChoice = true;
    rows.summaryWidth = await first.evaluate(() => qa.sent.filter(m => m.type === 'summary-width').at(-1).width);
    const promptFor = async (paneWidth) => {
      await first.setViewportSize({ width: paneWidth, height: 820 });
      return first.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(document.getElementById('summary-prompt').offsetHeight)))));
    };
    const pane = await page(t, 'settings', data, { ...opts, pane: true });
    // Repeat the narrow open in the same document before widening the pane.
    for (const width of [824, 824, 1060, 1090]) {
      await app.setViewportSize({ width, height: 872 });
      const rect = await app.locator('#content').boundingBox();
      rows.promptHeight = await promptFor(Math.round(rect.width));
      await app.evaluate(rows => qa.emit({ type: 'open', view: 'settings', tab: 'ai', rows }), rows);
      await pane.setViewportSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
      await delayedSettings(pane, rows, 'ai');
      const shell = await geometry(app, true);
      assert.deepEqual(await geometry(pane), shell, 'pending at ' + width);
      await fillSettings(pane);
      assert.deepEqual(await geometry(pane), shell, 'filled at ' + width);
      assert.equal(shell[0] > 54, width === 824);
      await app.evaluate(() => qa.emit({ type: 'open', view: 'calls' }));
    }
  }
});

for (const signedIn of [false, true]) test('AI & summaries and Calendar & reminders keep their layout on cold and reused opens, signed ' + (signedIn ? 'in' : 'out'), async t => {
  const data = { ...settings({ routes: routes() }), account: { signedIn }, platform: 'darwin', routes: routes() };
  const app = await page(t, 'app', data);
  const p = await page(t, 'settings', data, { pane: true });
  const width = await app.locator('#content').evaluate(e => e.clientWidth);
  await p.setViewportSize({ width, height: 820 });
  const bounds = (page, selector) => page.locator(selector).evaluateAll(nodes => {
    const y = document.getElementById('content')?.getBoundingClientRect().top || 0;
    return nodes.filter(el => el.offsetHeight).map(el => [el.getBoundingClientRect().top - y, el.offsetHeight]);
  });
  for (const summary of [true, false]) {
    const rows = { credits: signedIn, summary, summaryChoice: true, promptHeight: 94, configured: !summary };
    await app.evaluate(rows => qa.emit({ type: 'open', view: 'settings', tab: 'ai', rows }), rows);
    await p.evaluate(on => { qa.data.features.summary.on = on; qa.data.settings.summary = on; qa.data.features.meetings.configured = !on; }, summary);
    await delayedSettings(p, rows, 'ai');
    const shell = await bounds(app, '.settings-loading section');
    const pending = await bounds(p, '#tab-ai .card');
    await fillSettings(p);
    const filled = await bounds(p, '#tab-ai .card');
    assert.equal(filled.length, signedIn ? 2 : 1);
    assert.deepEqual(shell, filled);
    assert.deepEqual(pending, filled);
    await app.evaluate(() => qa.emit({ type: 'open', view: 'calls' }));
  }
  for (const configured of [false, true]) {
    const calRows = { credits: signedIn, summary: true, summaryChoice: true, promptHeight: 94, configured, updated: configured };
    await app.evaluate(rows => qa.emit({ type: 'open', view: 'settings', tab: 'calendar', rows }), calRows);
    await p.evaluate((configured) => {
      qa.data.features.meetings.on = configured;
      qa.data.features.meetings.configured = configured;
      qa.data.features.meetings.run = configured ? { engine: 'codex', result: 'ok', updatedAt: Date.now(), count: 3, calendar_account: 'Workspace' } : null;
    }, configured);
    await delayedSettings(p, calRows, 'calendar');
    const calShell = await bounds(app, '.settings-loading section');
    const calPending = await bounds(p, '#tab-calendar .card');
    await fillSettings(p);
    const calFilled = await bounds(p, '#tab-calendar .card');
    assert.equal(calFilled.length, 3);
    assert.deepEqual(calShell, calFilled);
    assert.deepEqual(calPending, calFilled);
    await app.evaluate(() => qa.emit({ type: 'open', view: 'calls' }));
  }
});

test('Settings, Connect and Ask distinguish a config entry from a set-up account', async (t) => {
  const list = routes({ found: { chatgpt: 'codex' } });
  const s = await page(t, 'settings', settings({ routes: list, default: 'chatgpt' }));
  const p = await page(t, 'app', { account, routes: list, askDefault: 'chatgpt', agents: [codex] });
  assert.equal(await s.locator('#asst-chatgpt .logo').getAttribute('aria-label'), 'Connect ChatGPT');
  await p.locator('#nav-connect').click();
  const row = p.locator('.connect-row').filter({ hasText: 'ChatGPT' });
  assert.equal(await row.locator('.assistant-mark.off').getAttribute('data-tip'), 'Set up in Codex');
  assert.match(await row.innerText(), /ChatGPT\s*Connect$/);
  await row.getByRole('button', { name: 'Connect', exact: true }).click();
  assert.deepEqual(await p.evaluate(() => window.qa.sent.find((m) => m.type === 'connect')), { type: 'connect', assistant: 'chatgpt' });
  await open(p, 'first');
  await p.locator('#ask-box .sugg button').first().click();
  assert.equal(await p.evaluate(() => window.qa.sent.find((m) => m.type === 'ask').assistant), 'chatgpt');
  const accountRoutes = routes({ found: { chatgpt: 'account' } });
  await s.evaluate((routes) => { window.qa.data.ask = { routes }; window.qa.emit({ type: 'changed' }); }, accountRoutes);
  await p.evaluate((routes) => window.qa.emit({ type: 'state', state: { ...window.qa.data, routes, askDefault: null } }), accountRoutes);
  assert.equal(await p.locator('#ask-input').getAttribute('placeholder'), 'Ask about this call');
  await p.locator('#ask-input').fill('Which dates?');
  await p.locator('#ask-input').press('Enter');
  assert.deepEqual(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask').at(-1)), { type: 'ask', id: 'first', assistant: null, unset: true, question: 'Which dates?' });
  assert.equal(await s.locator('.asst .nm[aria-pressed=true]').count(), 0);
  assert.equal(await s.evaluate(() => window.qa.sent.some((m) => m.type === 'ask-set')), false);
});

test('a single set-up assistant leaves the saved default alone, both ready rows remain selectable', async (t) => {
  const one = routes({ saved: { chatgpt: 'setup' } });
  const s = await page(t, 'settings', settings({ routes: one, default: 'claude' }));
  assert.equal(await s.locator('#asst-claude .nm').getAttribute('aria-pressed'), 'true');
  assert.equal(await s.locator('#open-during').isDisabled(), true);
  assert.equal(await s.evaluate(() => window.qa.sent.some((m) => m.type === 'ask-set')), false);
  await s.locator('#asst-claude .logo').click();
  assert.ok(await s.evaluate(() => window.qa.sent.some((m) => m.type === 'ask-connect' && m.assistant === 'claude')));
  const both = routes({ saved: { chatgpt: 'setup', claude: 'setup' } });
  await s.evaluate((routes) => { window.qa.data.ask.routes = routes; return window.settingsAskRefresh(); }, both);
  await s.locator('#asst-chatgpt .nm').click();
  assert.equal(await s.evaluate(() => window.qa.sent.at(-1).default), 'chatgpt');
  const row = s.locator('#asst-chatgpt');
  await row.locator('.more').click();
  assert.deepEqual(await row.locator('.acts button:visible').allTextContents(), ['Check', 'Connect again', 'Get the app']);
  await s.keyboard.press('Escape');
  assert.equal(await row.locator('.acts').isHidden(), true);
});

test('A Settings refresh keeps an open assistant ⋯ menu and its focus while the calendar is not set up', async (t) => {
  const s = await page(t, 'settings', settings({ routes: routes({ saved: { chatgpt: 'setup' } }), default: 'claude' }));
  assert.equal(await s.locator('#meetings-actions').isHidden(), true);
  const row = s.locator('#asst-chatgpt');
  await row.locator('.more').click();
  const first = row.locator('.acts button:visible').first();
  await first.focus();
  await s.evaluate(() => window.settingsAskRefresh());
  assert.equal(await row.locator('.more').getAttribute('aria-expanded'), 'true');
  assert.equal(await row.locator('.acts').isVisible(), true);
  assert.equal(await first.evaluate((el) => el === document.activeElement), true, 'focus stays on the menu item');
});

test('Connect: the logo carries the state, and only a confirmed connection says Connected', async (t) => {
  const list = routes({ saved: { claude: 'setup' }, found: { chatgpt: 'account' } });
  const p = await page(t, 'app', { account, routes: list });
  await p.locator('#nav-connect').click();
  const marks = p.locator('.connect-row .assistant-mark[data-tip]');
  assert.deepEqual(await marks.evaluateAll((ms) => ms.map((m) => m.dataset.tip)), ['Set up', 'Set up · found in your ChatGPT account']);
  assert.equal(await p.locator('.setup-state').count(), 0, 'no status words on the rows');
  const verified = routes({ showConnected: true, connected: ['claude'] });
  await p.evaluate((routes) => window.qa.emit({ type: 'state', state: {
    account: { signedIn: true }, routes, connected: { claude: { line: '✓ Connected' } },
  } }), verified);
  assert.equal(await marks.first().getAttribute('data-tip'), 'Connected', 'no tick in the words');
});

test('Connect ⋯ reopens after Escape, a second click, an outside click or an action', async (t) => {
  const p = await page(t, 'app', { account, routes: routes({ saved: { claude: 'setup' } }) });
  await p.locator('#nav-connect').click();
  const more = p.getByRole('button', { name: 'More for Claude' });
  const again = p.getByRole('menuitem', { name: 'Connect again' });
  for (const close of [() => p.keyboard.press('Escape'), () => more.click(), () => p.locator('.connect .lede').click(), () => again.click()]) {
    await more.click();
    assert.ok(await again.isVisible(), 'the menu opens on the first click');
    await close();
    assert.equal(await again.count(), 0);
  }
  await more.click();
  assert.ok(await again.isVisible());
});

test('Connect explanations are accessible without expanding the rows', async (t) => {
  const connectCard = cardView({ card: { id: 'chatgpt', topic: 'call' } });
  const p = await page(t, 'app', { account: { ...account, email: 'qa@example.com' }, routes: routes(), agents: [codex], connectCard });
  await p.locator('#nav-connect').click();
  assert.doesNotMatch(await p.locator('#content').innerText(), /;|plan that allows apps/);
  assert.match(await p.locator('#connect-card .info').getAttribute('aria-label'), /plan that allows apps/);
  assert.equal(await p.locator('p.fine .info').count(), 0, 'the signed-in line is just that');
  const info = p.locator('.dev-tools .info');
  await info.hover();
  assert.equal(await info.evaluate((b) => getComputedStyle(b.closest('.connect-group')).overflow), 'visible');
  assert.match(await info.evaluate((b) => getComputedStyle(b, '::after').content), /find your calls/);
});

test('summary language follows the focus box, searches independently and opens focused from the window tip', async t => {
  const languages = require('../recorder/lib/languages').LANGUAGES;
  const data = { ...settings({ routes: routes() }), languages };
  data.settings.language = 'hi';
  const s = await page(t, 'settings', data);
  const select = s.locator('#summary-language');
  assert.equal(await select.inputValue(), 'auto');
  assert.deepEqual(await select.locator('option').allTextContents(), languages.map(l => l.label));
  assert.ok((await select.boundingBox()).y > (await s.locator('#summary-prompt').boundingBox()).y);
  const info = s.locator('#summary-language-info');
  await info.hover();
  assert.equal(await info.evaluate(b => getComputedStyle(b, '::after').content), JSON.stringify('Automatic follows the language spoken on the call. A chosen language is used for new summaries, even when people switch languages.'));
  await s.evaluate(() => {
    qa.reply = m => {
      if (m.type === 'feature-on') qa.data.features.summary.on = qa.data.settings.summary = m.on;
      if (m.type === 'save') {
        Object.assign(qa.data.settings, m.patch);
        return { ...qa.data, ok: true };
      }
    };
  });
  await s.locator('#settings-search').fill('summary language');
  assert.ok(await select.isVisible());
  assert.ok(await s.locator('#language').isHidden());
  await s.evaluate(() => qa.emit({ type: 'focus', field: 'summary-language' }));
  assert.equal(await select.evaluate(el => document.activeElement === el && getComputedStyle(el).outlineStyle !== 'none'), true);
  await select.selectOption('en');
  assert.deepEqual(await s.evaluate(() => qa.sent.find(m => m.type === 'save').patch), { summary_language: 'en' });
  assert.equal(await s.locator('#language').inputValue(), 'hi');
  await s.locator('#summary').uncheck();
  assert.ok(await select.isHidden());
  await s.locator('#summary').check();
  assert.equal(await select.inputValue(), 'en');
  await select.selectOption('auto');
  assert.equal(await s.evaluate(() => qa.data.settings.summary_language), 'auto');
});

test('the summary focus grows, hides with the switch and keeps its text', async (t) => {
  const s = await page(t, 'settings', settings({ routes: routes() }));
  await s.evaluate(() => { window.qa.reply = (m) => { if (m.type === 'feature-on') window.qa.data.features[m.feature].on = m.on; }; });
  const focus = s.locator('#summary-prompt');
  const before = (await focus.boundingBox()).height;
  await focus.fill('Decisions and owners. '.repeat(20));
  assert.ok((await focus.boundingBox()).height > before);
  await s.locator('#summary').uncheck();
  assert.equal(await focus.isHidden(), true);
  await s.locator('#summary').check();
  assert.match(await focus.inputValue(), /Decisions/);
});

test('signed-out controls on each platform', async (t) => {
  const data = settings({ routes: routes() });
  const cases = [
    ['darwin', 'signed-out', 'signin', 'Sign in to'],
    ['linux', 'needs-update', 'update', 'Update'],
    ['win32', 'not-found', 'install', 'Install'],
  ];
  for (const [platform, state, fix, words] of cases) {
    const s = await page(t, 'settings', { ...data, platform });
    for (const signedIn of [false, true]) {
      await s.evaluate(({ state, fix, signedIn }) => {
        const qa = window.qa;
        qa.data.account.signedIn = signedIn;
        qa.data.assistants.codex = { state, fix };
        qa.data.answerHere.ready = false;
        qa.emit({ type: 'changed' });
      }, { state, fix, signedIn });
      assert.equal(await s.locator('#summary-card .info:not(#summary-info, #summary-language-info)').count(), 0, 'only summary fallback and language have help');
      assert.equal(await s.locator('#ask-default').isVisible(), signedIn);
      assert.equal(await s.locator('#ask-signed-out').isVisible(), !signedIn);
      assert.doesNotMatch(await s.locator('#tab-ai').innerText(), /;|undefined|null/);
      if (signedIn) assert.equal(await s.locator('.opens [data-v=app]:disabled').count(), 2);
    }
  }
});

test('the floating connect card exposes the plan note on keyboard focus and hover', async (t) => {
  const p = await page(t, 'widget', {});
  const card = cardView({ card: { id: 'claude', topic: 'call' } });
  await p.evaluate((v) => {
    window.qa.emit({ type: 'state', state: { status: 'idle', visible: true, signedIn: true } });
    window.qa.emit({ type: 'pill', pill: { kind: 'setup', slot: 'connect', tag: 'Claude', text: v.title,
      dots: false, info: v.info, numbered: v.steps, actions: [{ id: 'cc-not-now', label: v.notNow }] } });
  }, card);
  const info = p.locator('#setup .su-info');
  await info.focus();
  assert.equal(await p.locator('#tip.show #tip-text').textContent(), card.info);
  await info.blur();
  assert.equal(await p.locator('#tip.show').count(), 0);
  await info.hover();
  assert.equal(await p.locator('#tip.show #tip-text').textContent(), card.info);
  assert.doesNotMatch(await p.locator('#setup').innerText(), /;|Free plan/);
});

test('switching back to the app target before the first reply prevents a late consent request', async (t) => {
  const p = await call(t);
  await p.evaluate(() => {
    window.qa.reply = (m) => m.type === 'ask-here' && new Promise((resolve) => {
      window.qa.finish = () => resolve({ needsConsent: true, agent: 'codex' });
    });
  });
  await question(p);
  await p.locator('#ask-target-app').click();
  await p.evaluate(() => window.qa.finish());
  await p.locator('#ask-target-here').click();
  assert.equal(await p.locator('#ask-here-consent').isHidden(), true);
  assert.equal((await asks(p)).length, 1);
});

test('a current answer streams, Stop cancels it, and a recording still locks the field', async (t) => {
  const p = await call(t);
  await p.evaluate(() => {
    const m = { type: 'ask-here', id: 'first', token: 'one' };
    window.qa.emit({ ...m, phase: 'start', question: 'Example' });
    window.qa.emit({ ...m, phase: 'text', text: '**Example answer**' });
  });
  assert.equal(await p.locator('#ask-here-body strong').innerText(), 'Example answer');
  await p.locator('#ask-here-stop').click();
  assert.equal(await p.evaluate(() => window.qa.sent.at(-1).type), 'ask-here-stop');
  await p.evaluate(() => {
    window.qa.emit({ type: 'state', state: { ...window.qa.data, recording: { active: true } } });
    window.qa.emit({ type: 'ask-here', id: 'first', token: 'one', phase: 'end', state: 'stopped', meta: 'Stopped' });
  });
  assert.equal(await p.locator('#ask-here-meta').innerText(), 'Stopped');
  assert.equal(await p.locator('#ask-input').isDisabled(), true);
  await p.evaluate(() => window.qa.emit({ type: 'state', state: window.qa.data }));
  assert.equal(await p.locator('#ask-input').isDisabled(), false);
});

test('Open during calls requires a chosen, set-up assistant and names it', async (t) => {
  for (const [id, state, name] of [[null, 'none', ''], ['claude', 'none', ''], ['claude', 'setup', 'Claude'], ['chatgpt', 'setup', 'ChatGPT']]) {
    const list = routes({ saved: id ? { [id]: state } : {} });
    const s = await page(t, 'settings', settings({ routes: list, default: id }));
    assert.equal(await s.locator('#open-during').isDisabled(), !name);
    assert.equal(await s.locator('#open-during').isChecked(), false);
    const row = s.locator('#during-row');
    if (!name) {
      const hint = id ? 'Connect it first' : 'Set a default AI app above first';
      await row.focus();
      assert.equal(await row.evaluate((el) => getComputedStyle(el, '::after').content), JSON.stringify(hint));
      await row.evaluate((el) => el.blur());
      await row.hover();
      assert.equal(await row.getAttribute('aria-description'), hint);
      assert.equal(await row.evaluate((el) => getComputedStyle(el, '::after').content), JSON.stringify(hint));
    } else assert.equal(await row.getAttribute('tabindex'), null);
    assert.equal(await s.locator('#open-during-name').textContent(), name ? `Open ${name}` : 'Open');
    assert.equal(await s.locator('#summary-card .info:not(#summary-info, #summary-language-info)').count(), 0, 'only summary fallback and language have help');
  }
});

test('the connect pair keeps short labels, accessible names, masks and the recommendation in both themes', async (t) => {
  const p = await page(t, 'widget', {});
  const assistants = routes({ found: { claude: 'account' } });
  await p.evaluate((assistants) => {
    window.qa.emit({ type: 'state', state: { status: 'idle', visible: true, signedIn: true, askDefault: null, assistants } });
  }, assistants);
  await p.locator('#more-btn').click();
  const buttons = p.locator('#more .su-choice');
  assert.deepEqual(await buttons.allInnerTexts(), ['Claude', 'ChatGPT']);
  assert.equal(await p.locator('#more .su-info').count(), 0);
  for (const colorScheme of ['light', 'dark']) {
    await p.emulateMedia({ colorScheme });
    const pair = await buttons.evaluateAll((items) => items.map((b) => {
      const css = getComputedStyle(b), icon = getComputedStyle(b, '::before');
      return { w: b.offsetWidth, h: b.offsetHeight, x: b.offsetLeft, border: css.borderWidth, mask: icon.maskImage !== 'none', mono: icon.backgroundColor === css.color, size: icon.width };
    }));
    assert.equal(pair[0].w, pair[1].w);
    assert.equal(pair[1].x - pair[0].x - pair[0].w, 6);
    assert.ok(pair.every((b) => b.h === 30 && b.border === '0px' && b.mask && b.mono && b.size === '14px'));
  }
  for (const label of ['Ask Claude', 'Connect ChatGPT']) {
    const b = p.getByRole('menuitem', { name: label, exact: true });
    const tip = label === 'Ask Claude' ? 'Ask Claude · Claude is recommended' : label;
    if (label === 'Ask Claude') {
      assert.equal(await p.locator('#' + await b.getAttribute('aria-describedby')).textContent(), 'Claude is recommended');
    }
    await b.hover();
    await p.waitForFunction(text => document.querySelector('#tip.show #tip-text')?.textContent === text, tip);
  }
  await buttons.last().click();
  assert.ok(await p.evaluate(() => window.qa.sent.some((m) => m.type === 'option-action' && m.id === 'connect-chatgpt')));
});

test('Inside Call.md: a feature names its engine only while on, and VideoDB alone needs no switcher', async (t) => {
  const s = await page(t, 'settings', settings({ routes: routes() }));
  assert.equal(await chips(s, 'chat').count(), 2);
  assert.equal(await s.locator('.feat[data-feature="chat"] .engines').isHidden(), true, 'off: the switch alone');
  assert.equal(await s.locator('#answer-here').isDisabled(), false, 'an off switch is off, not disabled');
  assert.deepEqual(await chips(s, 'summary').allInnerTexts(), ['VideoDB', 'Codex', 'Claude Code'], 'labelled, every installed engine');
  assert.equal(await chips(s, 'summary').first().getAttribute('aria-checked'), 'true');
  await s.evaluate(() => { window.qa.reply = (m) => { if (m.type === 'feature-on') window.qa.data.features[m.feature].on = m.on; }; });
  await s.locator('#answer-here').check();
  assert.deepEqual(await s.evaluate(() => window.qa.sent.find((m) => m.type === 'feature-on')), { type: 'feature-on', feature: 'chat', on: true });
  assert.equal(await s.locator('.feat[data-feature="chat"] .engines').isVisible(), true);
  assert.equal(await s.locator('.feat[data-feature="chat"] .engine[aria-checked="true"]').innerText(), 'Codex', 'the engine in use is named');
  // Nothing installed: the summary is VideoDB's, with no switcher (chat and meetings: the install help, below).
  await s.evaluate((f) => { window.qa.data.features = f; window.renderAgents(window.qa.data); }, features({ chat: { engines: [], selected: null }, meetings: { engines: [], selected: null }, summary: { engines: [E('videodb')] } }));
  assert.equal(await s.locator('#answer-here').isDisabled(), false, 'an off switch, not a faded one');
  assert.equal(await chips(s, 'summary').count(), 0, 'VideoDB alone: no switcher');
  assert.doesNotMatch(await s.locator('#summary-card').innerText(), /undefined|null|;/);
});

test('Chat with the meeting: choosing an engine asks consent once, then says what it uses', async (t) => {
  const data = card(settings({ routes: routes() }), { chat: { on: true, engines: [E('codex'), E('claude-code', 'ready', { consented: false })] } });
  const s = await page(t, 'settings', data);
  await s.evaluate(() => {
    const qa = window.qa;
    qa.reply = (m) => {
      if (m.type === 'feature-engine' && m.engine === 'claude-code' && !qa.agreed) return { ...qa.data, needsConsent: { feature: m.feature, engine: m.engine, text: 'Claude Code reads this call on this computer.' } };
      if (m.type === 'engine-consent') { qa.agreed = true; qa.data.features.chat.selected = 'claude-code'; return { ...qa.data, chosen: { feature: m.feature, engine: m.engine } }; }
    };
  });
  const claude = s.locator('.feat[data-feature="chat"] .engine[data-v="claude-code"]');
  await claude.click();
  const note = s.locator('.feat[data-feature="chat"] .engine-note');
  assert.match(await note.innerText(), /Claude Code reads this call on this computer\.[\s\S]*Not now[\s\S]*Allow/);
  await note.getByRole('button', { name: 'Not now' }).click();
  assert.equal(await note.isHidden(), true);
  assert.equal(await s.evaluate(() => window.qa.sent.some((m) => m.type === 'engine-consent')), false, 'Not now sends nothing');
  await claude.click();
  await note.getByRole('button', { name: 'Allow' }).click();
  assert.deepEqual(await s.evaluate(() => window.qa.sent.find((m) => m.type === 'engine-consent')), { type: 'engine-consent', engine: 'claude-code', feature: 'chat' });
  assert.equal(await claude.getAttribute('aria-checked'), 'true');
  assert.equal(await s.locator('#msg').innerText(), 'Uses Claude Code on this computer');
});

test('Summary: only installed engines, a choice switches at once with the window toast, a faded logo runs its fix, and an ⓘ names the fallback', async (t) => {
  const data = card(settings({ routes: routes() }), { summary: { on: true, engines: [E('videodb'), E('codex', 'signed-out', { fix: { action: 'sign-in' } }), E('claude-code')] } });
  const s = await page(t, 'settings', data);
  await s.evaluate(() => { window.qa.reply = (m) => { if (m.type === 'feature-engine') { window.qa.data.features.summary.selected = m.engine; return { ...window.qa.data, chosen: { feature: m.feature, engine: m.engine } }; } }; });
  const chip = (id) => s.locator(`.feat[data-feature="summary"] .engine[data-v="${id}"]`);
  assert.equal(await s.locator('#summary-info').getAttribute('data-tip'), "If Call.md can't use the app you chose, VideoDB writes the summary");
  assert.equal(await s.locator('#summary-info').isVisible(), true);
  await chip('claude-code').click();
  assert.equal(await chip('claude-code').getAttribute('aria-checked'), 'true', 'switched at once');
  assert.equal(await s.locator('.feat[data-feature="summary"] .engine-note').isHidden(), true, 'no card, no consent');
  assert.equal(await s.locator('#toast').innerText(), 'Summaries now use Claude Code · your Claude plan');
  assert.equal(await s.locator('#toast').isVisible(), true);
  // Signed out: a faded logo, its tip names the fix, and a click runs it rather than choosing it.
  assert.equal(await chip('codex').evaluate((b) => b.classList.contains('off')), true);
  assert.equal(await chip('codex').getAttribute('data-tip'), 'Sign in to Codex');
  assert.equal(await chip('codex').locator('.dot').count(), 0, 'state by logo, no dot');
  await chip('codex').click();
  assert.deepEqual(await s.evaluate(() => window.qa.sent.filter((m) => m.type === 'engine-fix').at(-1)), { type: 'engine-fix', engine: 'codex', action: 'sign-in' });
  assert.equal(await s.evaluate(() => window.qa.sent.filter((m) => m.type === 'feature-engine').length), 1);
  // VideoDB alone: no switcher, no bump beside the switch, and no ⓘ.
  await s.evaluate((f) => { window.qa.data.features = f; window.renderAgents(window.qa.data); }, features({ summary: { on: true, engines: [E('videodb')] } }));
  await s.waitForTimeout(100);
  assert.equal(await s.locator('.feat[data-feature="summary"] .engines').isVisible(), false);
  assert.equal(await s.locator('#summary-info').isVisible(), false);
});

test('Inside Call.md: each engine state on its chip, and one clear action for the engine in use', async (t) => {
  const s = await page(t, 'settings', settings({ routes: routes() }));
  const show = (over) => s.evaluate((f) => { window.qa.data.features = f; window.renderAgents(window.qa.data); }, features(over));
  const note = (f) => s.locator(`.feat[data-feature="${f}"] .engine-note`);
  const fixSent = (action) => s.evaluate((a) => window.qa.sent.filter((m) => m.type === 'engine-fix' && m.action === a).at(-1), action);
  // Signed out: a dot on the chip, and "Codex is signed out" with Sign in.
  await show({ chat: { on: true, engines: [E('codex', 'signed-out', { fix: { action: 'sign-in' } }), E('claude-code')] } });
  assert.equal(await s.locator('.feat[data-feature="chat"] .engine[data-v="codex"] .dot').count(), 1);
  assert.match(await note('chat').innerText(), /^Codex is signed out\s*Sign in$/, 'no account known: no second line');
  await note('chat').getByRole('button', { name: 'Sign in' }).click();
  assert.deepEqual(await fixSent('sign-in'), { type: 'engine-fix', engine: 'codex', action: 'sign-in' });
  // Needs an update: Update.
  await show({ chat: { on: true, engines: [E('codex', 'needs-update', { fix: { action: 'update', url: 'https://example.com' } }), E('claude-code')] } });
  await note('chat').getByRole('button', { name: 'Update' }).click();
  assert.deepEqual(await fixSent('update'), { type: 'engine-fix', engine: 'codex', action: 'update' });
  // Failed, with the fallback: a quiet dot and a tip that says what happened; no note.
  await show({ summary: { selected: 'codex', engines: [E('videodb'), E('codex', 'failed', { fix: { action: 'check-again' }, last: { ok: false, at: 1, reason: 'limit' } }), E('claude-code')] } });
  const codex = s.locator('.feat[data-feature="summary"] .engine[data-v="codex"]');
  assert.equal(await codex.locator('.dot').count(), 1);
  assert.equal(await codex.getAttribute('data-tip'), 'The last summary: Codex hit its usage limit, so VideoDB wrote it');
  assert.equal(await note('summary').isHidden(), true);
  // Choosing another engine sends the choice.
  await s.locator('.feat[data-feature="summary"] .engine[data-v="videodb"]').click();
  assert.deepEqual(await s.evaluate(() => window.qa.sent.filter((m) => m.type === 'feature-engine').at(-1)), { type: 'feature-engine', feature: 'summary', engine: 'videodb' });
  assert.doesNotMatch(await s.locator('#summary-card').innerText(), /undefined|null|;/);
});

test('Chat with Claude Code on a call page: named, asked once in its own words, and a failed answer offers Ask Claude instead', async (t) => {
  const chat = { on: true, selected: 'claude-code', engines: [{ id: 'codex', name: 'Codex', state: 'ready' }, { id: 'claude-code', name: 'Claude Code', state: 'ready' }], fallback: 'ask' };
  const p = await page(t, 'app', { account, routes: routes(), askDefault: 'claude', answerHere: { on: true }, features: { chat } });
  await p.evaluate(() => {
    const qa = window.qa;
    qa.reply = (m) => {
      if (m.type === 'ask-here') return qa.agreed ? { ok: true, token: 't1' } : { needsConsent: true, agent: 'claude', text: 'Claude Code reads this call on your computer. What it reads goes to Anthropic.' };
      if (m.type === 'answer-here-consent') { qa.agreed = true; return { ok: true }; }
    };
  });
  await open(p, 'first');
  assert.equal(await p.locator('#ask-target-here').innerText(), 'Claude Code');
  await p.locator('#ask-target-here').click();
  assert.equal(await p.locator('#ask-input').getAttribute('placeholder'), 'Ask Claude Code about this call');
  await question(p);
  assert.equal(await p.locator('#ask-here-consent-text').innerText(), 'Claude Code reads this call on your computer. What it reads goes to Anthropic.');
  assert.equal(await p.locator('#ask-here-consent-ok').innerText(), 'Answer with Claude Code');
  await p.locator('#ask-here-consent-ok').click();
  await p.waitForFunction(() => window.qa.sent.filter((m) => m.type === 'ask-here').length === 2);
  // The answer fails: Ask Claude instead, a button with the same question.
  const send = (m) => p.evaluate((m) => window.qa.emit({ type: 'ask-here', id: 'first', ...m }), m);
  await send({ phase: 'start', token: 't1', question: 'Example question' });
  await send({ phase: 'end', token: 't1', state: 'failed', meta: 'Claude Code took too long', fallback: 'ask' });
  const instead = p.locator('#ask-here-open');
  assert.equal(await instead.innerText(), 'Ask Claude instead');
  assert.equal(await instead.getAttribute('class'), 'button small');
  await instead.click();
  assert.deepEqual(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask').at(-1)), { type: 'ask', assistant: 'claude', id: 'first', question: 'Example question' });
  // Stopped is not failed: the quiet Open in Claude.
  await send({ phase: 'start', token: 't1', question: 'Another' });
  await send({ phase: 'end', token: 't1', state: 'stopped', meta: 'Stopped' });
  assert.equal(await instead.innerText(), 'Open in Claude');
});

test('every segmented control slides: one thumb moves through in-between places, and a click leaves no focus ring', async (t) => {
  const list = routes({ saved: { claude: 'setup', chatgpt: 'setup' } }).map((r) => ({ ...r, app: true, opens: 'web' }));
  const data = { ...settings({ routes: list, default: 'claude' }), features: features({ summary: { on: true } }) };
  const s = await page(t, 'settings', data);
  await s.evaluate(() => {
    const qa = window.qa;
    qa.reply = (m) => {
      if (m.type === 'ask-set' && m.opens) qa.data.ask.routes = qa.data.ask.routes.map((r) => (r.id === m.assistant ? { ...r, opens: m.opens } : r));
      if (m.type === 'feature-engine') { qa.data.features[m.feature].selected = m.engine; return { ...qa.data, chosen: { feature: m.feature, engine: m.engine } }; }
    };
  });
  await s.emulateMedia({ reducedMotion: 'no-preference' });
  await s.waitForTimeout(300);
  const slide = async (group, click) => {
    const frames = s.evaluate((sel) => new Promise((done) => {
      const xs = []; const t0 = performance.now();
      const tick = () => { const th = document.querySelector(sel + ' > .seg-thumb'); xs.push(th && !th.hidden ? Math.round(new DOMMatrix(getComputedStyle(th).transform).m41) : null); if (performance.now() - t0 < 400) requestAnimationFrame(tick); else done(xs); };
      requestAnimationFrame(tick);
    }), group);
    await s.locator(click).click();
    return frames;
  };
  const appWeb = await slide('#asst-claude .opens', '#asst-claude .opens [data-v="app"]');
  assert.ok(new Set(appWeb).size > 3 && !appWeb.includes(null), `App | Web slides: ${appWeb}`);
  const engines = await slide('.feat[data-feature="summary"] .engines', '.feat[data-feature="summary"] .engine[data-v="claude-code"]');
  assert.ok(new Set(engines).size > 3 && !engines.includes(null), `the engine switcher slides, with no frame missing its thumb: ${engines}`);
  assert.equal(await s.locator('#asst-claude .opens [data-v="app"]').evaluate((b) => getComputedStyle(b).outlineStyle), 'none', 'no ring after a click');
  assert.equal(await s.locator('#asst-claude .opens [data-v="app"]').evaluate((b) => getComputedStyle(b).backgroundColor), 'rgba(0, 0, 0, 0)', 'the thumb, not the segment, shows the pick');
});

// Upcoming meetings setup uses the same Settings messages in the app and in these offline fixtures.
const MISSING = [
  { id: 'codex', name: 'Codex', install: { command: 'npm install -g @openai/codex' } },
  { id: 'claude-code', name: 'Claude Code', install: { command: 'curl -fsSL https://example.com/install.sh | bash' } },
];
const CLAUDE = 'claude-code';
const EMAIL = 'alex@example.com';
const AT = new Date(2026, 11, 14, 10, 42).toISOString();
const PREVIEW = [
  { start: new Date(2026, 11, 14, 15).toISOString(), title: 'Design review', where: 'Meet', people: 4 },
  { start: new Date(2026, 11, 14, 17, 30).toISOString(), title: 'Weekly sync', where: 'Zoom', people: 6 },
  { start: new Date(2026, 11, 15, 10).toISOString(), title: 'Hiring: final round', where: 'Teams', people: 2 },
];
const EA = (id, state = 'ready', extra = {}) => E(id, state, { account: id === CLAUDE ? EMAIL : 'alex@chatgpt.example.com', ...extra });
const FOUND = { engine: CLAUDE, updatedAt: AT, result: 'ok', count: 3, preview: PREVIEW, calendar_account: 'sam@example.com' };
const setupSheet = (s) => s.getByRole('dialog');
const setupButton = (s, name) => setupSheet(s).getByRole('button', { name, exact: true });
const meetingSwitch = (s) => s.locator('#meetings-sync');
const messages = (s, type) => s.evaluate((type) => window.qa.sent.filter((m) => m.type === type), type);
const nextFrame = (s) => s.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
async function shot(s, name, locator = setupSheet(s)) {
  const dir = process.env.CALL_MD_MEETINGS_SHOTS;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  for (const scheme of ['light', 'dark']) {
    await s.emulateMedia({ colorScheme: scheme });
    await locator.screenshot({ path: path.join(dir, `${name}-${scheme}.png`), animations: 'disabled' });
  }
}

async function setup(t, over = {}) {
  const s = await page(t, 'settings', card(settings({ routes: routes() }), { meetings: {
    selected: CLAUDE, engines: [EA(CLAUDE)], missing: [MISSING[0]], ...over,
  } }));
  await s.evaluate(() => window.showTab('calendar'));
  return s;
}

test('Calls opens the Meeting integration sheet without enabling it', async t => {
  const s = await setup(t);
  await s.evaluate(() => window.qa.emit({ type: 'focus', field: 'meetings-setup' }));
  await setupSheet(s).waitFor();
  assert.equal(await meetingSwitch(s).isChecked(), false);
  assert.deepEqual(await messages(s, 'feature-on'), []);
});

async function deferFetch(s) {
  await s.evaluate(() => {
    window.qa.reply = (m) => {
      if (m.setup === 'fetch' || m.setup === 'retry') return new Promise((resolve) => { window.qa.finish = resolve; });
      return window.qa.data;
    };
  });
}

async function finish(s, changes) {
  await s.waitForFunction(() => Boolean(window.qa.finish));
  await s.evaluate((changes) => {
    const done = window.qa.finish;
    window.qa.finish = null;
    const data = window.qa.data;
    data.features.meetings = { ...data.features.meetings, ...changes };
    done(data);
  }, changes);
}

test('Upcoming meetings opens from its switch, preselects the installed engine, and cancels without enabling it', async (t) => {
  const s = await setup(t);
  assert.equal(await meetingSwitch(s).isChecked(), false);
  assert.equal(await s.locator('#meetings-actions').isHidden(), true);
  assert.equal(await s.locator('#meetings-card .engines').count(), 0);
  await shot(s, '00-section-before', s.locator('#meetings-card'));
  await meetingSwitch(s).click();
  assert.equal(await meetingSwitch(s).isChecked(), false);
  assert.match(await setupSheet(s).innerText(), /^Where's your calendar\?[\s\S]*alex@example\.com[\s\S]*Not installed/);
  assert.equal(await setupSheet(s).getByRole('img', { name: 'Step 1 of 3' }).count(), 1);
  assert.equal(await setupSheet(s).locator('[data-engine="claude-code"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await setupSheet(s).locator('[data-engine="codex"]').isDisabled(), true);
  assert.equal(await setupSheet(s).locator('details').count(), 0);
  await shot(s, '01-choose');
  await s.keyboard.press('Escape');
  await setupSheet(s).waitFor({ state: 'hidden' });
  assert.equal(await meetingSwitch(s).isChecked(), false);
  assert.equal(await meetingSwitch(s).evaluate((n) => document.activeElement === n), true);
  await meetingSwitch(s).click();
  await setupButton(s, 'Cancel').click();
  await setupSheet(s).waitFor({ state: 'hidden' });
  assert.deepEqual(await messages(s, 'feature-on'), []);
});

test('Calendar steps start with progress and end with actions, with only email under connected apps', async (t) => {
  const s = await setup(t, { engines: [EA(CLAUDE), EA('codex')], missing: [] });
  await deferFetch(s);
  await meetingSwitch(s).click();
  const sheet = setupSheet(s);
  assert.deepEqual(await sheet.locator('.sheet-card small').allTextContents(), [EMAIL, 'alex@chatgpt.example.com']);
  await sheet.locator('[data-engine="claude-code"]').click();
  await s.mouse.move(1, 1);
  await shot(s, '01-both-installed');
  for (const step of [1, 2, 3]) {
    if (step === 2) await sheet.getByRole('heading', { name: /Claude Code is signed in/ }).waitFor();
    assert.equal(await sheet.locator('.sheet-dots:first-child + h3').count(), 1);
    assert.equal(await sheet.locator('.btns:last-child').count(), 1);
    assert.equal(await sheet.getByRole('img', { name: `Step ${step} of 3` }).count(), 1);
    if (step < 3) await setupButton(s, 'Continue').click();
  }
  await finish(s, { run: FOUND, on: true, configured: true });
  await setupButton(s, 'Done').click();
});

for (const colorScheme of ['light', 'dark']) {
  test(`Delayed calendar emails and engine selection keep the chooser steady in ${colorScheme}`, async (t) => {
    const s = await setup(t, { engines: [EA(CLAUDE, 'checking', { account: null }), EA('codex', 'checking', { account: null })], missing: [] });
    await s.emulateMedia({ colorScheme });
    await meetingSwitch(s).click();
    const sheet = setupSheet(s);
    const cards = sheet.locator('.sheet-card');
    const next = setupButton(s, 'Continue');
    const update = async (id, account) => s.evaluate(({ id, account }) => {
      const data = window.qa.data;
      const model = data.features.meetings;
      model.engines = model.engines.map((e) => e.id === id ? { ...e, state: 'ready', account } : e);
      window.renderAgents(data);
    }, { id, account });
    const positions = () => sheet.locator('.sheet-card, .btns button').evaluateAll((buttons) =>
      buttons.map((b) => { const { x, y, width, height } = b.getBoundingClientRect(); return [x, y, width, height]; }));
    await s.evaluate(() => document.fonts.ready);
    const initial = await positions();
    assert.ok(await next.isDisabled());
    await cards.first().focus();
    const chooser = await sheet.locator('.sheet-page').elementHandle();
    const stable = async (focused, selected) => {
      await nextFrame(s);
      assert.ok(await chooser.evaluate((n) => n.isConnected));
      assert.ok(await focused.evaluate((n) => n === document.activeElement));
      assert.deepEqual(await positions(), initial);
      assert.deepEqual(await sheet.locator('[aria-pressed="true"]').evaluateAll((nodes) => nodes.map((n) => n.dataset.engine)), selected);
    };
    await update(CLAUDE, EMAIL);
    await stable(cards.first(), []);
    assert.deepEqual(await cards.locator('small').allTextContents(), [EMAIL, '']);
    await cards.last().click();
    await stable(cards.last(), ['codex']);
    assert.ok(await next.isEnabled());
    assert.match(await sheet.innerText(), /through Codex/);
    await next.focus();
    await update('codex', 'alex@chatgpt.example.com');
    await stable(next, ['codex']);
    assert.deepEqual(await cards.locator('small').allTextContents(), [EMAIL, 'alex@chatgpt.example.com']);
    await cards.first().click();
    await stable(cards.first(), [CLAUDE]);
    assert.match(await sheet.innerText(), /through Claude Code/);
    await update(CLAUDE, 'a.very.long.calendar.account.name.for.testing@example.com');
    await stable(cards.first(), [CLAUDE]);
    assert.deepEqual(await messages(s, 'feature-on'), []);
    await setupButton(s, 'Cancel').click();
  });
}

test('Missing engines are greyed and each folded install command can be copied', async (t) => {
  const s = await setup(t, { engines: [], selected: null, missing: MISSING });
  await meetingSwitch(s).click();
  assert.equal(await setupSheet(s).locator('.sheet-card:disabled').count(), 2);
  assert.equal(await setupSheet(s).locator('details:not([open])').count(), 2);
  await setupSheet(s).getByText('Install Codex', { exact: true }).click();
  assert.equal(await setupSheet(s).locator('code:visible').innerText(), MISSING[0].install.command);
  await setupButton(s, 'Copy').click();
  assert.equal((await messages(s, 'install-copy')).at(-1).engine, 'codex');
  await shot(s, '01-choose-none-installed');
  await setupButton(s, 'Check again').click();
  assert.ok((await messages(s, 'ask-recheck')).length);
});

test('Account checking runs automatically and keeps the switch off', async (t) => {
  const s = await setup(t);
  await s.evaluate(() => {
    window.qa.reply = (m) => m.type === 'meetings-set-up-again'
      ? new Promise((resolve) => { window.qa.finish = resolve; }) : window.qa.data;
  });
  await meetingSwitch(s).click();
  await setupButton(s, 'Continue').click();
  await setupSheet(s).getByRole('heading', { name: 'Checking your account' }).waitFor();
  await shot(s, '02-account-check');
  assert.equal(await setupSheet(s).locator('.primary').count(), 0);
  await finish(s, {});
  await setupButton(s, 'Continue').waitFor();
  assert.equal(await meetingSwitch(s).isChecked(), false);
});

test('Fetching meetings shows three decorative time and title rows that respect reduced motion', async (t) => {
  const s = await setup(t);
  await deferFetch(s);
  await meetingSwitch(s).click();
  await setupButton(s, 'Continue').click();
  await setupButton(s, 'Continue').click();
  const preview = setupSheet(s).locator('.sheet-preview.placeholder');
  assert.equal(await preview.getAttribute('aria-hidden'), 'true');
  assert.deepEqual(await preview.locator('.sheet-meeting').evaluateAll((rows) => rows.map((row) => row.childElementCount)), [2, 2, 2]);
  const bars = preview.locator('.sheet-meeting > span');
  for (const colorScheme of ['light', 'dark']) {
    await s.emulateMedia({ colorScheme, reducedMotion: 'no-preference' });
    assert.equal((await preview.boundingBox()).height, 120);
    assert.deepEqual(await bars.evaluateAll((nodes) => nodes.map((n) => getComputedStyle(n).animationName)), Array(6).fill('shimmer'));
    await s.emulateMedia({ reducedMotion: 'reduce' });
    assert.deepEqual(await bars.evaluateAll((nodes) => nodes.map((n) => getComputedStyle(n).animationName)), Array(6).fill('none'));
  }
  await finish(s, { run: FOUND, on: true, configured: true });
  await setupButton(s, 'Done').waitFor();
  assert.equal(await preview.count(), 0);
});

test('The first Continue checks the account; the second consents, fetches and shows a successful preview', async (t) => {
  const s = await setup(t);
  await deferFetch(s);
  await meetingSwitch(s).click();
  await setupButton(s, 'Continue').click();
  await setupSheet(s).getByRole('heading', { name: 'Claude Code is signed in' }).waitFor();
  assert.equal(await setupSheet(s).locator('.sheet-email').innerText(), 'alex@example.com');
  assert.match(await setupSheet(s).innerText(), /Call\.md reads the calendars connected to this Claude account\./);
  assert.equal(await setupSheet(s).getByRole('img', { name: 'Step 2 of 3' }).count(), 1);
  assert.deepEqual(await messages(s, 'feature-on'), []);
  await shot(s, '02-account-confirm');
  await setupButton(s, 'Continue').click();
  assert.equal(await setupSheet(s).getByRole('heading', { name: 'Fetching your meetings…' }).count(), 1);
  assert.equal(await setupSheet(s).getByRole('img', { name: 'Step 3 of 3' }).count(), 1);
  assert.equal(await setupSheet(s).locator('.primary').count(), 0);
  assert.equal(await setupSheet(s).locator('.spin').evaluate((n) => getComputedStyle(n).animationName), 'none', 'Reduce Motion');
  assert.equal(await meetingSwitch(s).isChecked(), false);
  assert.deepEqual(await messages(s, 'feature-on'), [{ type: 'feature-on', feature: 'meetings', engine: CLAUDE, confirmed: true, on: true, setup: 'fetch' }]);
  await shot(s, '03-fetch');
  await finish(s, { run: FOUND, on: true, configured: true });
  await setupSheet(s).getByRole('heading', { name: '3 meetings in the next 48 hours' }).waitFor();
  assert.deepEqual(await setupSheet(s).locator('.sheet-meeting > span:nth-child(2)').allTextContents(), PREVIEW.map((e) => e.title));
  assert.deepEqual(await setupSheet(s).locator('.sheet-meeting small').allTextContents(), ['Meet · 4 people', 'Zoom · 6 people', 'Teams · 2 people']);
  await shot(s, '03-success');
  await setupButton(s, 'Done').click();
  assert.match(await s.locator('#meetings-card').innerText(), /Upcoming meetings\s*sam@example\.com · Updated 10:42/);
  assert.equal(await s.locator('#meetings-info').isVisible(), true);
  assert.equal(await s.locator('#meetings-info').getAttribute('aria-label'), 'Read through Claude Code');
  assert.equal(await s.locator('#meetings-info').getAttribute('data-tip'), 'Read through Claude Code');
  assert.equal(await s.locator('#meetings-actions').isVisible(), true);
  assert.equal(await s.locator('#meetings-setup').isHidden(), true);
  assert.equal(await meetingSwitch(s).isChecked(), true);
  await shot(s, '04-section-after', s.locator('#meetings-card'));
  await s.locator('#meetings-more').click();
  assert.equal(await s.locator('#meetings-more').getAttribute('aria-expanded'), 'true');
  assert.equal(await s.locator('#meetings-setup').isVisible(), true);
  await s.keyboard.press('Escape');
  assert.equal(await s.locator('#meetings-more').getAttribute('aria-expanded'), 'false');
  assert.equal(await s.locator('#meetings-setup').isHidden(), true);
  assert.equal(await s.locator('#meetings-more').evaluate((n) => document.activeElement === n), true);
  await s.locator('#meetings-more').click();
  await s.locator('#meetings-setup').click();
  assert.equal(await s.locator('#meetings-more').getAttribute('aria-expanded'), 'false');
  assert.match(await setupSheet(s).innerText(), /^Where's your calendar\?/);
  await setupButton(s, 'Cancel').click();
  assert.equal(await meetingSwitch(s).isChecked(), true, 'Cancel keeps the working setup');
  await s.evaluate(() => {
    window.qa.reply = (m) => {
      if (m.type === 'feature-on') window.qa.data.features.meetings.on = m.on;
      return window.qa.data;
    };
  });
  await meetingSwitch(s).click();
  assert.equal(await meetingSwitch(s).isChecked(), false);
  await meetingSwitch(s).click();
  assert.equal(await meetingSwitch(s).isChecked(), true);
  assert.equal(await setupSheet(s).isHidden(), true, 'a configured switch turns sync off and on directly');
});

test('A configured account change is visible and offers Set up again', async (t) => {
  const s = await setup(t, { configured: true, on: true, needsSetup: true, run: FOUND });
  const status = await s.locator('#meetings-status').innerText();
  assert.equal(status, 'sam@example.com · Calendar account changed');
  await s.locator('#meetings-more').click();
  await s.locator('#meetings-setup').click();
  await setupSheet(s).getByRole('heading', { name: "Where's your calendar?" }).waitFor();
});

test('A recording defers the calendar fetch and lets the person retry', async (t) => {
  const s = await setup(t);
  await s.evaluate(() => {
    window.qa.reply = (m) => {
      if (m.setup === 'fetch') return { ...window.qa.data, meetingsFetchDeferred: 'recording' };
      if (m.setup === 'retry') {
        window.qa.data.features.meetings.on = true;
        return { ...window.qa.data };
      }
      return window.qa.data;
    };
  });
  await meetingSwitch(s).click();
  await setupButton(s, 'Continue').click();
  await setupButton(s, 'Continue').click();
  await setupSheet(s).getByRole('heading', { name: 'After your recording' }).waitFor();
  assert.equal(await meetingSwitch(s).isChecked(), false);
  await setupButton(s, 'Check now').click();
  assert.equal((await messages(s, 'meetings-set-up-again')).at(-1).setup, 'retry');
});

test('A refused setup fetch shows the main-process reason and keeps the switch off', async (t) => {
  const s = await setup(t);
  await s.evaluate(() => {
    window.qa.reply = (m) => m.setup === 'fetch'
      ? { ...window.qa.data, refused: true, refusedReason: "Call.md couldn't save that. Try again." }
      : window.qa.data;
  });
  await meetingSwitch(s).click();
  await setupButton(s, 'Continue').click();
  await setupButton(s, 'Continue').click();
  assert.equal(await setupSheet(s).getByRole('alert').innerText(), "Call.md couldn't save that. Try again.");
  assert.equal(await meetingSwitch(s).isChecked(), false);
});

test('Cancel while fetching leaves the switch off and ignores a late preview', async (t) => {
  const s = await setup(t);
  await deferFetch(s);
  await meetingSwitch(s).click();
  await setupButton(s, 'Continue').click();
  await setupButton(s, 'Continue').click();
  await setupButton(s, 'Cancel').click();
  await setupSheet(s).waitFor({ state: 'hidden' });
  await finish(s, { run: FOUND, on: true });
  await nextFrame(s);
  assert.equal(await meetingSwitch(s).isChecked(), false);
  assert.equal(await setupSheet(s).isHidden(), true);
  assert.equal((await messages(s, 'feature-meetings-cancel')).length, 1);
});

test('Choosing Codex names the ChatGPT account; background sign-in then rechecks the account', async (t) => {
  const s = await setup(t, { engines: [EA(CLAUDE), EA('codex', 'signed-out', { account: null })], missing: [] });
  await s.evaluate(() => {
    window.qa.reply = (m) => {
      if (m.action === 'sign-in') {
        const codex = window.qa.data.features.meetings.engines.find((e) => e.id === 'codex');
        codex.state = 'ready';
        codex.account = 'alex@chatgpt.example.com';
      }
      return window.qa.data;
    };
  });
  await meetingSwitch(s).click();
  await setupSheet(s).locator('[data-engine="codex"]').click();
  assert.equal(await setupSheet(s).locator('[data-engine="codex"]').getAttribute('aria-pressed'), 'true');
  await setupButton(s, 'Continue').click();
  await setupSheet(s).getByRole('heading', { name: "Codex isn't signed in" }).waitFor();
  await shot(s, '02-signed-out');
  await setupButton(s, 'Sign in').click();
  await setupSheet(s).getByRole('heading', { name: 'Codex is signed in' }).waitFor();
  assert.equal(await setupSheet(s).locator('.sheet-email').innerText(), 'alex@chatgpt.example.com');
  assert.match(await setupSheet(s).innerText(), /Call\.md reads the calendars connected to this ChatGPT account/);
  assert.deepEqual(await messages(s, 'engine-fix'), [{ type: 'engine-fix', feature: 'meetings', engine: 'codex', action: 'sign-in', setup: 'sign-in' }]);
  assert.equal((await messages(s, 'meetings-set-up-again')).length, 2);
  assert.deepEqual(await messages(s, 'feature-on'), []);
  await shot(s, '02-account-chatgpt');
});

test('The account check names an engine that needs an update', async (t) => {
  const s = await setup(t, { engines: [EA(CLAUDE, 'needs-update')] });
  await s.evaluate(() => {
    window.qa.reply = (m) => m.action === 'update' ? { ...window.qa.data, opened: true } : window.qa.data;
  });
  await meetingSwitch(s).click();
  await setupButton(s, 'Continue').click();
  await setupSheet(s).getByRole('heading', { name: 'Claude Code needs an update to work here' }).waitFor();
  await shot(s, '02-needs-update');
  await setupButton(s, 'Update').click();
  assert.equal((await messages(s, 'engine-fix')).at(-1).action, 'update');
  assert.deepEqual(await messages(s, 'feature-on'), []);
});

test('A missing calendar leads with Switch account, keeps connecting in the app as the quiet way, and focus retries', async (t) => {
  const s = await setup(t);
  await deferFetch(s);
  await meetingSwitch(s).click();
  await setupButton(s, 'Continue').click();
  await setupButton(s, 'Continue').click();
  const missing = { run: { engine: CLAUDE, result: 'no-calendar' } };
  await finish(s, missing);
  const heading = setupSheet(s).getByRole('heading', { name: 'No calendar found' });
  await heading.waitFor();
  const text = await setupSheet(s).innerText();
  assert.match(text, /Add your calendar in Claude, under Settings › Connectors, or switch to the Claude account that has it\./, 'both causes, in one line');
  assert.equal(await setupSheet(s).getByRole('link').count(), 0);
  assert.deepEqual(await setupSheet(s).locator('.btns button').allInnerTexts(), ['Cancel', 'Switch account']);
  await shot(s, '03-no-calendar');
  // Coming back to the window checks again by itself.
  await s.evaluate(() => window.dispatchEvent(new Event('focus')));
  await finish(s, { run: { ...FOUND, count: 0, preview: [] }, on: true });
  await setupSheet(s).getByRole('heading', { name: 'No meetings in the next 48 hours' }).waitFor();
  assert.equal(await setupSheet(s).locator('.sheet-meeting').count(), 0);
  await shot(s, '03-success-empty');
  assert.equal((await messages(s, 'meetings-set-up-again')).filter((m) => m.setup === 'retry').length, 1);
});

test('Switch account runs the engine sign-in and waits on the browser', async (t) => {
  const s = await setup(t);
  await deferFetch(s);
  await meetingSwitch(s).click();
  await setupButton(s, 'Continue').click();
  await setupButton(s, 'Continue').click();
  await finish(s, { run: { engine: CLAUDE, result: 'no-calendar' } });
  await setupSheet(s).getByRole('heading', { name: 'No calendar found' }).waitFor();
  await s.evaluate(() => { const prev = window.qa.reply; window.qa.reply = (m) => (m.setup === 'sign-in' ? new Promise(() => {}) : prev(m)); }); // the browser sign-in is still open
  await setupButton(s, 'Switch account').click();
  await setupSheet(s).getByRole('heading', { name: 'Choose the account with your calendar' }).waitFor();
  assert.match(await setupSheet(s).innerText(), /Sign in in your browser with that account\.[\s\S]*Waiting for the sign-in…/);
  await shot(s, '03-switch-account');
  const fix = (await messages(s, 'engine-fix')).at(-1);
  assert.deepEqual([fix.action, fix.engine], ['sign-in', CLAUDE]);
});

test('Meeting setup keeps Continue and Check now accented on hover in both themes', async (t) => {
  const s = await setup(t);
  await deferFetch(s);
  await meetingSwitch(s).click();
  const checkHover = async (name, screen) => {
    const button = setupButton(s, name);
    for (const colorScheme of ['light', 'dark']) {
      await s.emulateMedia({ colorScheme });
      assert.ok(await button.isEnabled());
      await button.hover();
      await nextFrame(s);
      const { actual, expected } = await button.evaluate(async (b) => {
        await Promise.all(b.getAnimations().map((a) => a.finished));
        const sample = document.createElement('span');
        sample.style.color = 'var(--accent-hover)';
        b.append(sample);
        const expected = getComputedStyle(sample).color;
        sample.remove();
        return { actual: getComputedStyle(b).backgroundColor, expected };
      });
      assert.equal(actual, expected, `${screen} in ${colorScheme}`);
    }
    await shot(s, screen);
  };
  await checkHover('Continue', '01-continue-hover');
  await setupButton(s, 'Continue').click();
  await checkHover('Continue', '02-continue-hover');
  await setupButton(s, 'Continue').click();
  await finish(s, { run: { engine: CLAUDE, result: 'failed', reason: 'took too long' } });
  await checkHover('Check now', '03-check-now-hover');
  await setupButton(s, 'Check now').click();
  await finish(s, { run: { engine: CLAUDE, result: 'no-calendar' } });
  await checkHover('Switch account', '03-no-calendar-hover');
});

test('A failed read can be retried, and calendar title markup stays text', async (t) => {
  const s = await setup(t);
  await deferFetch(s);
  await meetingSwitch(s).click();
  await setupButton(s, 'Continue').click();
  await setupButton(s, 'Continue').click();
  await finish(s, { run: { engine: CLAUDE, result: 'failed', reason: 'took too long' } });
  await setupSheet(s).getByRole('heading', { name: "Couldn't fetch your meetings" }).waitFor();
  assert.match(await setupSheet(s).innerText(), /Claude Code took too long/);
  await shot(s, '03-fetch-failed');
  await setupButton(s, 'Check now').click();
  const title = '<img src=x onerror=alert(1)>';
  await finish(s, { run: { ...FOUND, count: 1, preview: [{ ...PREVIEW[0], title }] }, on: true });
  await setupSheet(s).getByRole('heading', { name: '1 meeting in the next 48 hours' }).waitFor();
  assert.equal(await setupSheet(s).locator('.sheet-meeting img').count(), 0);
  assert.equal(await setupSheet(s).getByText(title, { exact: true }).count(), 1);
});

test('very narrow Settings collapses the sidebar to icons and restores all eight section names when wide enough', async (t) => {
  const p = await page(t, 'settings', { ...settings({ routes: routes() }), platform: 'win32' });
  await p.evaluate(() => document.fonts.ready);
  const tabs = p.getByRole('tab');
  const names = ['General', 'Appearance', 'Recording', 'Transcript & coaching', 'AI & summaries', 'Calendar & reminders', 'Shortcuts', 'Account & about'];
  for (const width of [580, 486, 446, 406, 580]) {
    await p.setViewportSize({ width, height: 460 });
    const compact = width <= 560;
    await p.waitForFunction(n => [...document.querySelectorAll('.tabs button span')].filter(el => el.offsetWidth).length === n, compact ? 0 : 8, { timeout: 2000 });
    for (const name of names) {
      const tab = p.getByRole('tab', { name, exact: true });
      await tab.click();
      assert.equal(await tab.getAttribute('aria-selected'), 'true');
      const labels = await p.locator('.tabs button span:visible').allTextContents();
      assert.deepEqual(labels, compact ? [] : names);
      if (!compact) continue;
      for (const button of await tabs.all()) {
        assert.ok(await button.evaluate(el => {
          const r = el.getBoundingClientRect();
          const midY = (r.top + r.bottom) / 2;
          return r.width >= 36 && r.height >= 36 && r.right <= document.body.clientWidth - 12 &&
            el.contains(document.elementFromPoint(r.left + 1, midY)) &&
            el.contains(document.elementFromPoint(r.right - 1, midY)) &&
            [r.left + 4, r.right - 4].every(x => [r.top + 4, r.bottom - 4].every(y => el.contains(document.elementFromPoint(x, y))));
        }));
      }
    }
    if (compact) {
      for (const tab of await tabs.all()) {
        const expected = await tab.getAttribute('aria-label');
        assert.ok(expected, 'every narrow icon rail item keeps its accessible label');
        await tab.hover();
        const tip = await tab.evaluate((el) => ({ content: getComputedStyle(el, '::after').content, rect: el.getBoundingClientRect().toJSON() }));
        assert.equal(tip.content, JSON.stringify(expected));
        assert.ok(tip.rect.height >= 36);
      }
      await tabs.last().focus();
      await p.keyboard.press('ArrowDown');
      assert.equal(await p.locator('.tabs button:focus').getAttribute('aria-label'), 'General');
      assert.equal(await p.locator('.tabs button:focus').evaluate(el => getComputedStyle(el, '::after').content), '"General"');
    }
  }
  for (const width of [580, 620, 640, 780]) {
    await p.setViewportSize({ width, height: 460 });
    await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await p.locator('.tabs button span:visible').allTextContents(), names, `full labels at ${width}`);
  }
});

test('Settings keeps every sidebar section clear of the scrollbar in wider and narrow panes', async (t) => {
  const p = await page(t, 'settings', { ...settings({ routes: routes() }), platform: 'win32' });
  await p.evaluate(() => document.fonts.ready);
  const tabs = p.getByRole('tab');
  assert.equal(await tabs.count(), 8);
  for (const width of [486, 540, 561, 580, 621, 780]) {
    await p.setViewportSize({ width, height: 460 });
    const expected = width <= 560 ? 0 : 8;
    await p.waitForFunction(n => [...document.querySelectorAll('.tabs button span')].filter(el => el.offsetWidth).length === n, expected);
    for (const tab of await tabs.all()) {
      const clear = await tab.evaluate(button => {
        const { left, right, top, bottom } = button.getBoundingClientRect();
        const midY = (top + bottom) / 2;
        return button.contains(document.elementFromPoint(left + 1, midY)) &&
          button.contains(document.elementFromPoint(right - 1, midY)) &&
          [left + 4, right - 4].every(x => [top + 4, bottom - 4].every(y => button.contains(document.elementFromPoint(x, y))));
      });
      assert.ok(clear, `${await tab.getAttribute('aria-label')} at ${width}`);
      await tab.click();
      assert.equal(await tab.getAttribute('aria-selected'), 'true');
    }
  }
});

test('a choice slides at once and stays smooth through main\'s reply and the redraw after it, with an acknowledgement', async (t) => {
  const data = card(settings({ routes: routes() }), { summary: { on: true, engines: [E('videodb'), E('codex'), E('claude-code')] } });
  const s = await page(t, 'settings', data);
  // As the app: main answers a choice after about 120 ms, and pushes "changed" (a full redraw) 150 ms after that.
  await s.evaluate(() => {
    window.qa.reply = (m) => {
      if (m.type !== 'feature-engine') return null;
      window.qa.data.features.summary.selected = m.engine;
      setTimeout(() => window.renderAgents({ ...window.qa.data }), 270);
      return new Promise((done) => setTimeout(() => done({ ...window.qa.data, chosen: { feature: m.feature, engine: m.engine } }), 120));
    };
  });
  await s.emulateMedia({ reducedMotion: 'no-preference' });
  await s.waitForTimeout(300);
  const sel = '.feat[data-feature="summary"] .engines';
  const frames = s.evaluate((sel) => new Promise((done) => {
    const xs = []; const t0 = performance.now();
    const tick = () => { const th = document.querySelector(sel + ' > .seg-thumb'); xs.push(th ? Math.round(new DOMMatrix(getComputedStyle(th).transform).m41) : null); if (performance.now() - t0 < 600) requestAnimationFrame(tick); else done(xs); };
    requestAnimationFrame(tick);
  }), sel);
  await s.locator(sel + ' .engine[data-v="claude-code"]').click();
  const xs = (await frames).filter((x) => x !== null);
  const end = xs.at(-1);
  const moving = xs.filter((x, i) => i && x !== xs[i - 1]);
  assert.ok(moving.length >= 5, `it slides through in-between places: ${xs}`);
  assert.ok(xs.every((x, i) => !i || x >= xs[i - 1]), `never jumps back or restarts: ${xs}`);
  assert.ok(xs.findIndex((x) => x > xs[0]) <= 6, `it starts moving within a few frames of the click, before main replies (about 7 frames): ${xs}`);
  assert.equal(await s.locator(sel + ' > .seg-thumb').count(), 1, 'one thumb, kept across the redraws');
  assert.ok(end > 100, `it ends on Claude Code: ${end}`);
  // A switch acknowledges a change the same way.
  await s.locator('#answer-here').evaluate((sw) => { sw.checked = !sw.checked; sw.dispatchEvent(new Event('change', { bubbles: true })); });
  assert.equal(await s.locator('#answer-here').evaluate((sw) => sw.classList.contains('ack')), true);
});

test('Open finished calls in shows VideoDB while keeping the browser preference', async t => {
  const p = await page(t, 'settings', settings({ routes: [], default: null }));
  await p.evaluate(() => window.showTab('general'));
  assert.deepEqual(await p.locator('#open-calls button').allTextContents(), ['VideoDB', 'Call.md app']);
  assert.equal(await p.locator('#open-calls [aria-pressed=true]').getAttribute('data-v'), 'browser');
});

test('Saved, Watch and page actions keep the selected call id, and Cancel leaves the page up', async t => {
  const p = await page(t, 'widget', {});
  const meeting = '2026-10-30-1030-weekly-sync';
  await p.evaluate(() => qa.emit({ type: 'state', state: { status: 'idle', visible: true, signedIn: true, options: {} } }));
  for (const [id, label, pageOffer] of [['open-review', 'Open'], ['open-review', 'Watch'], ['copy-page', 'Copy link'], ['copy-page', 'Copy link', 'offer-1'], ['take-down', 'Cancel'], ['take-down', 'Take down']]) {
    await p.evaluate(({ id, label, meeting, pageOffer }) => {
      qa.sent = [];
      qa.emit({ type: 'flash', flash: {
        kind: label === 'Open' ? 'saved' : 'hint', tag: 'Call', text: 'Weekly sync', meeting, ...(pageOffer ? { pageOffer } : {}),
        actions: [{ id, label: id === 'take-down' ? 'Take down' : label, quiet: true }],
      } });
    }, { id, label, meeting, pageOffer });
    if (label === 'Cancel') {
      await p.hover('#msg');
      await p.getByRole('button', { name: 'Cancel', exact: true }).click();
    } else await p.locator('#msg-actions button').click();
    const sent = await p.evaluate(() => qa.sent.filter(m => m.type === 'open-review' || m.type === 'page-action'));
    const wanted = id === 'open-review' ? { type: id, meeting } : { type: 'page-action', id, meeting, ...(id === 'copy-page' && pageOffer ? { pageOffer } : {}) };
    assert.deepEqual(sent, label === 'Cancel' ? [] : [wanted]);
  }
});

test('Screen has the right accessible hint before a call and stays hidden without screen capture', async (t) => {
  const p = await page(t, 'widget', {});
  const button = p.locator('#ch-screen');
  const show = screen => p.evaluate(screen => window.qa.emit({ type: 'state', state: { status: 'idle', visible: true, signedIn: true, screen } }), screen);
  await show({ available: false });
  assert.equal(await button.isVisible(), false);
  for (const [screen, title] of [
    [{ displaysOnly: true, state: 'off' }, 'Screen off'],
    [{ displaysOnly: true, state: 'next', display: 2 }, 'Records display 2 when you start'],
    [{ canPick: true, state: 'off' }, 'Screen off. Click to record a window.'],
  ]) {
    await show({ available: true, ...screen });
    await button.waitFor({ state: 'visible' });
    assert.equal(await button.getAttribute('data-tip'), title);
    assert.equal(await button.getAttribute('aria-label'), title);
  }
});

test('the live transcript stays with the pill and the full bar: Expand, the shortcut, and again', async (t) => {
  const p = await page(t, 'widget', {});
  const size = (s) => p.locator(`#bar[data-size="${s}"]`).waitFor({ timeout: 6000 });
  await p.evaluate(() => {
    const base = { visible: true, signedIn: true, captions: true, transcript: true, options: {} };
    window.qa.emit({ type: 'state', state: { ...base, status: 'idle' } });
    window.qa.emit({ type: 'state', state: { ...base, status: 'recording', minimised: true, elapsedMs: 0, running: true } });
  });
  await size('small');
  await p.locator('#tx').waitFor({ state: 'visible' });
  await p.locator('#expand').click();
  await size('peek');
  await p.locator('#tx').waitFor({ state: 'visible' });
  await p.evaluate(() => window.qa.emit({ type: 'toggle-minimise' })); // from the peek: the full bar
  await size('full');
  await p.locator('#tx').waitFor({ state: 'visible' }); // full again, without the coach button
  await p.evaluate(() => window.qa.emit({ type: 'toggle-minimise' }));
  await size('small');
  await p.locator('#tx').waitFor({ state: 'visible' });
  await p.evaluate(() => window.qa.emit({ type: 'toggle-minimise' }));
  await size('full');
  await p.locator('#tx').waitFor({ state: 'visible' });
});

test('shrink and peek leave a manual pop-out alone and respect disabled captions', async (t) => {
  for (const [captions, txPopped] of [[true, true], [false, false]]) {
    const p = await page(t, 'widget', {});
    const emit = (minimised) => p.evaluate((state) => window.qa.emit({ type: 'state', state }), {
      status: 'recording', running: true, visible: true, signedIn: true, transcript: true, options: {},
      minimised, txPopped, captions,
    });
    await emit(false);
    await emit(true);
    await p.locator('#bar[data-size="small"]').waitFor();
    await p.locator('#stop').hover();
    await p.locator('#bar[data-size="peek"]').waitFor();
    assert.equal(await p.locator('#tx').isVisible(), false);
    await emit(false);
    await p.locator('#bar[data-size="full"]').waitFor();
    assert.equal(await p.locator('#tx').isVisible(), false);
    assert.deepEqual(await p.evaluate(() => window.qa.sent.filter(m => ['tx-pop', 'pill-tx'].includes(m.type))), []);
    await p.close();
  }
});

test('Shrink while recording, switched on during a recording, shrinks the bar now; off brings it back', async (t) => {
  const p = await page(t, 'widget', {});
  const size = (s) => p.locator(`#bar[data-size="${s}"]`).waitFor({ timeout: 6000 });
  const base = { visible: true, signedIn: true, captions: true, transcript: true, options: {} };
  await p.evaluate((base) => {
    window.qa.emit({ type: 'state', state: { ...base, status: 'idle' } });
    window.qa.emit({ type: 'state', state: { ...base, status: 'recording', minimised: false, elapsedMs: 0, running: true } });
  }, base);
  await p.waitForTimeout(2500); // past the start's own delay: nothing shrinks while the setting is off
  assert.notEqual(await p.locator('#bar').getAttribute('data-size'), 'small');
  await p.evaluate((base) => window.qa.emit({ type: 'state', state: { ...base, status: 'recording', minimised: true, elapsedMs: 3000, running: true } }), base);
  await size('small');
  assert.equal(await p.locator('#tx').isVisible(), true);
  await p.evaluate((base) => window.qa.emit({ type: 'state', state: { ...base, status: 'recording', minimised: false, elapsedMs: 6000, running: true } }), base);
  await size('full');
  assert.equal(await p.locator('#tx').isVisible(), true);
  assert.deepEqual(await p.evaluate(() => window.qa.sent.filter(m => ['tx-pop', 'pill-tx'].includes(m.type))), []);
});

// Held full: the ⋮ list or the window picker keeps the bar full while it shows. Minimise turned on and then off in that
// time must leave no shrink pending: once it goes, the bar stays full.
for (const hold of ['list', 'picker']) {
  test(`Minimise on then off while the bar is held full (${hold}): it stays full once the hold ends`, async (t) => {
    const p = await page(t, 'widget', {});
    const base = { visible: true, signedIn: true, options: {} };
    const rec = (extra) => p.evaluate(({ base, extra }) => window.qa.emit({ type: 'state', state: { ...base, status: 'recording', elapsedMs: 3000, running: true, ...extra } }), { base, extra });
    await p.evaluate((base) => window.qa.emit({ type: 'state', state: { ...base, status: 'idle' } }), base);
    await rec({ minimised: false });
    await p.waitForTimeout(2300);
    if (hold === 'list') await p.locator('#more-btn').click();
    if (hold === 'picker') await p.evaluate(() => window.qa.emit({ type: 'pill', pill: { kind: 'window', mode: 'live', windows: [], text: 'Choose a window to record' } }));
    await rec({ minimised: true });
    await p.waitForTimeout(300);
    assert.notEqual(await p.locator('#bar').getAttribute('data-size'), 'small', 'held full while on');
    await rec({ minimised: false });
    // The hold ends.
    if (hold === 'list') await p.locator('#more-btn').click();
    if (hold === 'picker') await p.evaluate(() => window.qa.emit({ type: 'pill', pill: null }));
    await p.waitForTimeout(1500);
    assert.notEqual(await p.locator('#bar').getAttribute('data-size'), 'small', 'no shrink once the hold ends, with Minimise off');
  });
}

test('Minimise switched off during the shrink fade ends on the full bar', async (t) => {
  const p = await page(t, 'widget', {});
  const base = { visible: true, signedIn: true, options: {} };
  const rec = (minimised) => p.evaluate(({ base, minimised }) => window.qa.emit({ type: 'state', state: { ...base, status: 'recording', elapsedMs: 3000, running: true, minimised } }), { base, minimised });
  await p.evaluate((base) => window.qa.emit({ type: 'state', state: { ...base, status: 'idle' } }), base);
  await rec(false);
  await p.waitForTimeout(2300);
  await rec(true);
  await p.waitForTimeout(40); // mid-fade, before the bar is small
  await rec(false);
  await p.waitForTimeout(1500);
  assert.notEqual(await p.locator('#bar').getAttribute('data-size'), 'small');
});

// A Stop clicked during the shrink fade must still stop once, even when Minimise turns off before the fade ends (its
// size change waits behind the click, never in its place). Real mouse input, both motion settings.
for (const motion of ['reduce', 'no-preference']) {
  test(`Stop clicked during the shrink fade stops once, with Minimise turned off mid-fade (${motion})`, async (t) => {
    const p = await browser.newPage({ offline: true, reducedMotion: motion, serviceWorkers: 'block' });
    t.after(() => p.close());
    await p.addInitScript(() => {
      const h = [];
      window.qa = { sent: [], emit: (m) => h.forEach((fn) => fn(m)) };
      window.callmd = { on: (_, fn) => h.push(fn), send: (_, m) => window.qa.sent.push(m), invoke: async () => ({}) };
    });
    await p.goto(new URL('../recorder/ui/widget.html', import.meta.url).href);
    const base = { visible: true, signedIn: true, options: {} };
    const rec = (minimised) => p.evaluate(({ base, minimised }) => window.qa.emit({ type: 'state', state: { ...base, status: 'recording', elapsedMs: 3000, running: true, minimised } }), { base, minimised });
    await p.evaluate((base) => window.qa.emit({ type: 'state', state: { ...base, status: 'idle' } }), base);
    await rec(false);
    await p.waitForTimeout(2300);
    const box = await p.locator('#stop').boundingBox();
    await rec(true); // the shrink's fade begins
    await p.mouse.click(box.x + box.width / 2, box.y + box.height / 2); // Stop, during the fade
    await rec(false); // Minimise off before the fade ends
    await p.waitForTimeout(1500);
    const stops = await p.evaluate(() => window.qa.sent.filter((m) => m && m.type === 'stop').length);
    assert.equal(stops, 1, 'exactly one stop');
    assert.notEqual(await p.locator('#bar').getAttribute('data-size'), 'small', 'ends on the full bar');
  });
}

// Rapid changes of Minimise while the bar is changing size: the bar ends at the size the latest setting asks for.
for (const motion of ['reduce', 'no-preference']) {
  for (const [label, seq, want] of [['on, off, on', [true, false, true], 'small'], ['off, on, off', [false, true, false], 'full']]) {
    test(`Minimise ${label} in quick succession ends ${want} (${motion})`, async (t) => {
      const p = await browser.newPage({ offline: true, reducedMotion: motion, serviceWorkers: 'block' });
      t.after(() => p.close());
      await p.addInitScript(() => {
        const h = [];
        window.qa = { sent: [], emit: (m) => h.forEach((fn) => fn(m)) };
        window.callmd = { on: (_, fn) => h.push(fn), send: (_, m) => window.qa.sent.push(m), invoke: async () => ({}) };
      });
      await p.goto(new URL('../recorder/ui/widget.html', import.meta.url).href);
      const base = { visible: true, signedIn: true, options: {} };
      const rec = (minimised) => p.evaluate(({ base, minimised }) => window.qa.emit({ type: 'state', state: { ...base, status: 'recording', elapsedMs: 3000, running: true, minimised } }), { base, minimised });
      await p.evaluate((base) => window.qa.emit({ type: 'state', state: { ...base, status: 'idle' } }), base);
      const start = !seq[0];
      await rec(start);
      await p.waitForTimeout(2600); // a recording that starts with Minimise on becomes the pill about 2 s in
      await rec(seq[0]); await p.waitForTimeout(60);
      await rec(seq[1]); await p.waitForTimeout(100);
      await rec(seq[2]);
      await p.waitForTimeout(1300);
      const size = await p.locator('#bar').getAttribute('data-size');
      if (want === 'small') assert.equal(size, 'small');
      else assert.notEqual(size, 'small');
    });
  }
}

test('a new reminder gets its full timeout after a gap in timer ticks', async (t) => {
  const p = await page(t, 'card', {});
  await p.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await p.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await p.reload();
  await p.evaluate(() => {
    const card = id => ({ id, title: 'Meeting', action: { id: 'record', label: 'Record' }, ttlMs: 30000 });
    const show = ids => window.qa.emit({ type: 'cards', cards: ids.map(card) });
    show(['old']);
    const clock = Date.now;
    Date.now = () => clock() + 35000;
    show(['old', 'new']);
  });
  const expired = () => p.evaluate(() => window.qa.sent.filter(m => m.type === 'expired').map(m => m.card));
  await p.clock.runFor(100);
  assert.deepEqual(await expired(), ['old']);
  await p.clock.runFor(29800);
  assert.deepEqual(await expired(), ['old']);
  await p.clock.runFor(100);
  assert.deepEqual(await expired(), ['old', 'new']);
});

test('a hidden Windows card reports its current size and input region before another frame', async t => {
  const p = await page(t, 'card', {}, { reducedMotion: 'no-preference' });
  await p.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }));
  await p.setViewportSize({ width: 380, height: 120 });
  await p.reload();
  const { messages, sliding } = await p.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true });
    const cards = [{ id: 'first', title: 'Planning', action: { id: 'record', label: 'Record' } }];
    window.qa.emit({ type: 'cards', cards, revision: 7 });
    const sliding = document.getAnimations().some(a => a.animationName === 'card-in' && a.playState === 'running');
    return { messages: window.qa.sent.filter(m => m.revision === 7), sliding };
  });
  assert.ok(sliding);
  assert.deepEqual(messages.map(m => m.type), ['size', 'shape']);
  assert.equal(messages[1].parts.length, 1);
  assert.ok(messages[1].parts[0].x > 24);
  assert.equal(messages[1].parts[0].width, 344);
  await p.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished)));
  await p.waitForFunction(() => window.qa.sent.findLast(m => m.type === 'shape')?.parts[0]?.x === 24);
});

test('Windows reminders resume expiry after leaving, moving or replacing the card', async (t) => {
  const p = await page(t, 'card', {});
  await p.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }));
  await p.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await p.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await p.reload();
  const show = id => p.evaluate(id => {
    const cards = id ? [{ id, title: 'Planning', action: { id: 'join', label: 'Join and record' }, ttlMs: 1000 }] : [];
    window.qa.emit({ type: 'cards', cards });
  }, id);
  const expired = () => p.evaluate(() => window.qa.sent.filter(m => m.type === 'expired').map(m => m.card));
  await show('first');
  const box = await p.locator('.act').boundingBox();
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await p.mouse.move(point.x, point.y);
  await p.clock.runFor(1300);
  assert.deepEqual(await expired(), []);
  await p.mouse.move(2, 300);
  await p.clock.runFor(1100);
  assert.deepEqual(await expired(), ['first']);
  assert.equal(await p.evaluate(() => window.qa.sent.some(m => m.type === 'hit')), false);

  await show(null);
  await p.clock.runFor(250);
  await show('second');
  const move = pos => p.evaluate(pos => window.qa.emit({ type: 'pointer', ...pos }), pos);
  await move(point);
  await p.clock.runFor(1300);
  assert.deepEqual(await expired(), ['first'], 'a stationary pointer holds a newly placed card');
  await move({ x: -30, y: -10 });
  await p.clock.runFor(1100);
  assert.deepEqual(await expired(), ['first', 'second']);
  await move(point);
  await show(null);
  await show('third');
  await p.clock.runFor(1100);
  assert.deepEqual(await expired(), ['first', 'second', 'third'], 'no stale hold after the stack empties');
});

for (const deviceScaleFactor of [1, 1.5]) for (const reducedMotion of ['reduce', 'no-preference']) {
  test(`Windows card snapshots ignore a hidden close button and hold an exposed one (${deviceScaleFactor}x, ${reducedMotion})`, async t => {
    const p = await page(t, 'card', {}, { deviceScaleFactor, reducedMotion });
    await p.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }));
    await p.setViewportSize({ width: 380, height: 180 });
    await p.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await p.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
    await p.reload();
    const show = async ids => {
      await p.evaluate(ids => window.qa.emit({ type: 'cards', cards: ids.map(id => ({
        id, title: 'Planning', action: { id: 'join', label: 'Join and record' }, ttlMs: 1000,
      })) }), ids);
      await p.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished)));
      await p.clock.runFor(50);
    };
    const snapshot = y => p.evaluate(y => window.qa.emit({ type: 'pointer', x: 21, y }), y);
    const sent = type => p.evaluate(type => window.qa.sent.filter(m => m.type === type).map(m => m.card), type);

    await show(['one', 'two']);
    // This point is over the protruding button but outside the card. No mouseleave will follow.
    await snapshot(12);
    await p.clock.runFor(1200);
    assert.deepEqual(await sent('expired'), ['one', 'two']);

    await show(['upper', 'lower']);
    await p.clock.runFor(250);
    for (const card of await p.locator('.card').all()) {
      const box = await card.boundingBox();
      await p.mouse.move(150, box.y + 24);
      const y = box.y + 2;
      await p.mouse.move(21, y);
      await snapshot(y);
      await p.clock.runFor(1200);
      assert.deepEqual(await sent('expired'), ['one', 'two']);
      await p.mouse.click(21, y);
    }
    assert.deepEqual(await sent('close'), ['upper', 'lower']);
  });
}

test('Windows shapes the exposed close button on entry, switching cards and exit with reduced motion', async t => {
  const p = await page(t, 'card', {});
  await p.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }));
  await p.setViewportSize({ width: 380, height: 180 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.reload();
  await p.evaluate(() => window.qa.emit({ type: 'cards', cards: ['first', 'second'].map(id => ({
    id, title: 'Planning', action: { id: 'join', label: 'Join and record' },
  })) }));
  const cards = await p.locator('.card').evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()));
  const buttons = await p.locator('.x').evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()));
  const { widgetRects } = require('../recorder/windows');
  for (const index of [-1, 0, 1, -1]) {
    if (index === -1) await p.mouse.move(3, 3);
    else await p.mouse.move(150, cards[index].top + 20);
    await p.waitForFunction(() => window.qa.sent.some(m => m.type === 'shape'));
    const parts = await p.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return window.qa.sent.findLast(m => m.type === 'shape').parts;
    });
    const region = widgetRects(parts, p.viewportSize(), 'win32');
    const hit = (x, y) => region.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
    for (const [i, b] of buttons.entries()) assert.equal(hit(b.x + 4, b.y + 9), i === index);
    assert.equal(hit(150, (cards[0].bottom + cards[1].top) / 2), false);
  }
});

test('Windows reminders count down in the gap between cards and pause on re-entry', async (t) => {
  const p = await page(t, 'card', {});
  await p.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }));
  await p.setViewportSize({ width: 380, height: 180 });
  await p.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await p.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await p.reload();
  await p.evaluate(() => window.qa.emit({ type: 'cards', cards: ['one', 'two'].map(id => ({
    id, title: 'Planning', action: { id: 'join', label: 'Join and record' }, ttlMs: 1000,
  })) }));
  const [first, second] = await p.locator('.card').evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()));
  const gap = (first.bottom + second.top) / 2;
  const expired = () => p.evaluate(() => window.qa.sent.filter(m => m.type === 'expired').map(m => m.card));
  await p.mouse.move(150, first.y + 24);
  await p.clock.runFor(1200);
  await p.mouse.move(150, gap);
  await p.clock.runFor(600);
  await p.evaluate(y => window.qa.emit({ type: 'pointer', x: 150, y }), gap);
  await p.mouse.move(150, second.y + 24);
  await p.clock.runFor(1200);
  assert.deepEqual(await expired(), [], 're-entering a card after a gap snapshot pauses both');
  await p.mouse.move(150, gap);
  await p.clock.runFor(500);
  assert.deepEqual(await expired(), ['one', 'two'], 'both stays in the gap counted towards expiry');
});

for (const anchored of [false, true]) {
  test(`removing the upper reminder rechecks a stationary pointer (bottom anchored: ${anchored})`, async t => {
    const p = await page(t, 'card', {});
    await p.setViewportSize({ width: 380, height: 146 });
    await p.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }));
    await p.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await p.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
    await p.reload();
    await p.evaluate(() => {
      const item = { title: 'Planning', action: { id: 'join', label: 'Join and record' } };
      window.lower = { ...item, id: 'lower', ttlMs: 1200 };
      window.qa.emit({ type: 'cards', cards: [{ ...item, id: 'upper' }, lower] });
    });
    await p.clock.runFor(300);
    // Only screen-relative snapshots model a stationary cursor while the native window moves.
    await p.evaluate(() => window.qa.emit({ type: 'pointer', x: 150, y: 78 }));
    await p.evaluate(() => {
      window.qa.emit({ type: 'cards', cards: [lower] });
      window.qa.emit({ type: 'pointer', x: 150, y: 78 });
    });
    await p.clock.runFor(250);
    const [before, after] = await p.evaluate(() => {
      const heights = window.qa.sent.filter(m => m.type === 'size').map(m => m.height);
      return [heights[0], heights.at(-1)];
    });
    assert.ok(after < before, 'report final height after the outgoing card leaves layout');
    const y = 78 - (anchored ? before - after : 0);
    const target = await p.evaluate(y => {
      window.qa.emit({ type: 'pointer', x: 150, y });
      return document.elementFromPoint(150, y)?.closest('.card')?.dataset.id;
    }, y);
    assert.equal(target, anchored ? 'lower' : undefined);
    await p.clock.runFor(1900);
    assert.equal(await p.evaluate(() => window.qa.sent.some(m => m.type === 'expired')), !anchored);
  });
}

for (const theme of ['light', 'dark']) {
  test('pop-out Search keeps room for the query and controls at the minimum width, ' + theme, async t => {
    const p = await page(t, 'sidepanel', {}, { deviceScaleFactor: 1.5 });
    await p.emulateMedia({ colorScheme: theme });
    await p.setViewportSize({ width: 460, height: 420 });
    await p.evaluate(() => {
      const { emit } = window.qa;
      emit({ type: 'snapshot', opening: 1, snapshot: null });
      emit({ type: 'state', state: { status: 'recording', transcript: true, captions: true, elapsedMs: 3723000 } });
      for (let uid = 1; uid <= 120; uid++) {
        emit({ type: 'caption', caption: { uid, src: 'me', text: 'Project status', final: true, at: uid * 30000 } });
      }
      emit({ type: 'pinned', uid: 1 });
    });
    await p.locator('#q').fill('Project');
    await p.keyboard.press('Shift+Enter');
    await p.waitForFunction(() => document.getElementById('count').textContent === '120/120');
    for (const width of [460, 400, 360, 460]) {
      await p.setViewportSize({ width, height: 420 });
      await p.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const state = await p.evaluate(() => {
        const el = id => document.getElementById(id);
        const hit = ['q', 'prev', 'next', 'clear', 'pins', 'copy'].every(id => {
          const b = el(id).getBoundingClientRect();
          return el(id).contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
        });
        return { hit, query: el('q').value, width: el('q').getBoundingClientRect().width,
          clock: el('clock').textContent, time: !el('tm').hidden, pins: el('pins-n').checkVisibility(),
          label: el('pins').ariaLabel, title: el('pins').title, count: el('count').textContent };
      });
      assert.ok(state.hit && state.width >= 96, JSON.stringify(state));
      assert.equal(state.query, 'Project');
      assert.equal(state.count, '120/120');
      assert.equal(state.clock, '1:02:03');
      assert.equal(state.time, width === 460);
      if (width === 460) assert.ok(state.pins);
      if (!state.pins) assert.ok(state.label.includes('1') && state.title === state.label);
    }
    await p.setViewportSize({ width: 360, height: 320 });
    await p.keyboard.press('Escape');
    assert.equal(await p.locator('#q').inputValue(), '');
    assert.ok(await p.locator('#tm').isVisible());
  });
}

for (const theme of ['light', 'dark']) {
  test('the 400×440 transcript keeps three lines, suggestions and controls usable in ' + theme, async t => {
    const p = await page(t, 'sidepanel', {}, { deviceScaleFactor: 1.5 });
    await p.emulateMedia({ colorScheme: theme });
    await p.setViewportSize({ width: 400, height: 440 });
    // The snapshot may arrive after the initially hidden chips have finished layout.
    await p.evaluate(() => document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))));
    await p.evaluate(() => {
      const { emit } = window.qa;
      emit({ type: 'snapshot', opening: 1, snapshot: null });
      emit({ type: 'state', state: { status: 'recording', signedIn: true, transcript: true, captions: true, elapsedMs: 3723000 } });
      for (const [i, text] of ['Can we share the notes?', 'Yes, after the meeting.', 'Thanks for checking.'].entries()) {
        emit({ type: 'caption', caption: { uid: i + 1, src: i === 1 ? 'them' : 'me', text, final: true, at: 6000 * i } });
      }
    });
    await p.waitForSelector('.ut');
    await p.evaluate(() => document.fonts.ready.then(() => true));
    const visible = await p.evaluate(() => {
      const mid = document.querySelector('.mid').getBoundingClientRect();
      return [...document.querySelectorAll('.ut')].filter(row => {
        const r = row.getBoundingClientRect();
        return r.top >= mid.top && r.bottom <= mid.bottom &&
          row.contains(document.elementFromPoint(r.left + 5, r.top + 5));
      }).length;
    });
    assert.equal(visible, 3);
    assert.equal(await p.locator('#clock').innerText(), '1:02:03');
    assert.match(await p.locator('#band-t').innerText(), /^Tip/);
    for (const id of ['tab-tx', 'tab-coach', 'dock', 'q', 'copy', 'band-x', 'stop', 'ask']) {
      await p.locator('#' + id).click({ trial: true });
    }
    const chips = p.locator('#chips');
    assert.ok(await chips.locator('.chip').count() > 1);
    await p.waitForFunction(() => document.querySelector('#chips.more-end:not(.more-start)'));
    await chips.hover();
    await p.mouse.wheel(0, 300);
    await p.waitForFunction(() => document.querySelector('#chips.more-start:not(.more-end)'));
    assert.notEqual(await chips.evaluate(el => getComputedStyle(el).maskImage), 'none');
    const last = chips.locator('.chip').last();
    const end = await last.boundingBox();
    const strip = await chips.boundingBox();
    assert.ok(end.x >= strip.x && end.x + end.width <= strip.x + strip.width + 0.5);
    await last.click({ trial: true });
    await p.locator('#q').fill('notes');
    await p.waitForFunction(() => document.getElementById('count').textContent === '1/1');
    assert.ok((await p.locator('#q').boundingBox()).width >= 96);
  });
}

test('the transcript header drags the window and its buttons and fields keep their own input', async t => {
  const p = await page(t, 'sidepanel', {});
  const region = selector => p.locator(selector).first().evaluate(e => getComputedStyle(e).webkitAppRegion);
  assert.equal(await region('#txh'), 'drag');
  for (const selector of ['#tab-tx', '#tab-coach', '#dock', '#q', '#ask']) assert.equal(await region(selector), 'no-drag');
  await p.locator('#q').click();
  await p.keyboard.type('meeting');
  assert.equal(await p.locator('#q').inputValue(), 'meeting');
  await p.locator('#dock').click();
  assert.deepEqual(await p.evaluate(() => window.qa.sent.map(m => m.type)), ['ready', 'dock']);
});

for (const [width, height] of [[360, 320], [400, 440], [460, 632], [540, 420], [460, 800]]) {
  test(`pop-out Stop and Ask receive centre clicks with a live transcript at ${width}×${height}`, async t => {
    const panel = { width, height };
    const p = await page(t, 'sidepanel', {});
    await p.setViewportSize({ width: panel.width, height: panel.height });
    await p.evaluate(() => {
      const emit = window.qa.emit;
      emit({ type: 'snapshot', opening: 1, snapshot: null });
      emit({ type: 'state', state: { status: 'recording', signedIn: true, transcript: true, captions: true, elapsedMs: 12000 } });
      emit({ type: 'caption', caption: { uid: 1, src: 'me', text: 'When can we share the notes?', final: true, at: 4000 } });
      emit({ type: 'caption', caption: { uid: 2, src: 'them', text: 'I can send them this afternoon.', final: true, at: 6000 } });
    });
    await p.waitForSelector('.ut');
    assert.equal(await p.locator('.ut').count(), 2);
    const tip = await p.locator('#band-t').textContent();
    assert.match(tip, /^Tip/);
    assert.equal(await p.locator('#band').isVisible(), panel.height >= 272);
    assert.equal(await p.locator('.chips').isVisible(), panel.height >= 350);
    const clickCentre = async id => {
      const r = await p.locator('#' + id).boundingBox();
      await p.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
    };
    await clickCentre('stop');
    assert.equal(await p.evaluate(() => window.qa.sent.filter(m => m.type === 'stop').length), 1);
    await clickCentre('ask');
    assert.equal(await p.evaluate(() => document.activeElement.id), 'ask');
    await p.keyboard.type('What changed?');
    await clickCentre('send');
    assert.ok(await p.evaluate(() => window.qa.sent.some(m => m.type === 'ask' && m.question === 'What changed?')));
    assert.ok((await p.locator('.mid').boundingBox()).height >= 60);
    if (panel.height === 320) {
      const mid = await p.locator('.mid').boundingBox();
      for (const row of await p.locator('.ut').all()) {
        const line = await row.boundingBox();
        assert.ok(line.y >= mid.y && line.y + line.height <= mid.y + mid.height);
      }
      await p.setViewportSize({ width: panel.width, height: 400 });
      assert.ok(await p.locator('.chips').isVisible());
      assert.ok(await p.locator('#band').isVisible());
      assert.equal(await p.locator('#band-t').textContent(), tip, 'the notice was not dismissed');
    }
  });
}

for (const theme of ['light', 'dark']) {
  test(`pop-out transcript icons use Phosphor with 150% weight switch and pixel snapping in ${theme}`, async t => {
    const p = await page(t, 'sidepanel', {}, { deviceScaleFactor: 1 });
    await p.emulateMedia({ colorScheme: theme });
    await p.setViewportSize({ width: 460, height: 480 });
    await p.evaluate(() => {
      const { emit } = window.qa;
      emit({ type: 'snapshot', opening: 1, snapshot: null });
      emit({ type: 'state', state: { status: 'recording', signedIn: true, transcript: true, captions: true, elapsedMs: 3723000 } });
      for (let uid = 1; uid <= 20; uid++) {
        emit({ type: 'caption', caption: { uid, src: uid % 2 ? 'me' : 'them', text: 'Quarterly plan check-in item ' + uid, final: true, at: uid * 6000 } });
      }
      emit({ type: 'pinned', uid: 2 });
    });
    await p.locator('#q').fill('Quarterly');
    await p.waitForFunction(() => document.getElementById('count').textContent === '1/20');
    await p.locator('#txb').hover();
    await p.mouse.wheel(0, -400);
    await p.waitForFunction(() => document.getElementById('tx').classList.contains('behind'));
    await p.evaluate(() => {
      window.qa.emit({ type: 'caption', caption: { uid: 21, src: 'me', text: 'Following up on next week', final: true, at: 126000 } });
    });
    await p.waitForFunction(() => document.querySelector('#live-chip .n').textContent === '1');
    await p.locator('#ask').fill('Summarise next steps');
    await p.evaluate(() => document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))));

    const expectedIcons = [
      ['#tab-tx svg', 'transcript', 15],
      ['#tab-coach svg', 'lightbulb', 15],
      ['#dock svg', 'arrowSquareIn', 15],
      ['#tm svg', 'clock', 15],
      ['#tools > .ico', 'magnifyingGlass', 15],
      ['#prev svg', 'caretUp', 15],
      ['#next svg', 'caretDown', 15],
      ['#clear svg', 'x', 15],
      ['#pins svg', 'pushPin', 15],
      ['#copy svg', 'copy', 15],
      ['#band-x svg', 'x', 15],
      ['#live-chip svg', 'arrowDown', 14],
      ['#send svg', 'arrowUp', 14],
    ];

    const session = await p.context().newCDPSession(p);
    for (const [width, height, withSearch] of [[460, 480, true], [400, 440, true], [400, 440, false]]) {
      await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await p.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, { width, height });
      if (!withSearch) {
        await p.locator('#clear').click();
        await p.locator('#q').blur();
      }
      await p.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const activeIcons = expectedIcons.filter(([sel]) => {
        if (withSearch && width === 400 && sel === '#tm svg') return false;
        if (!withSearch && ['#prev svg', '#next svg', '#clear svg', '#live-chip svg'].includes(sel)) return false;
        return true;
      });
      let baselineBoxes = null;
      for (const dpr of [1, 1.25, 1.49, 1.5, 1.75, 2]) {
        await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false });
        const expected = dpr < 1.5 ? 'bold' : 'regular';
        await p.waitForFunction(({ list, dpr, expected }) => {
          if (Math.abs(devicePixelRatio - dpr) >= 1e-6) return false;
          return list.every(([sel, name]) => {
            const svg = document.querySelector(sel);
            if (!svg) return false;
            const r = svg.getBoundingClientRect();
            if (!r.width || !r.height) return false;
            const dOk = svg.firstElementChild?.getAttribute('d') === icon(name, expected).firstElementChild.getAttribute('d');
            const snapOk = Math.abs(r.left * dpr - Math.round(r.left * dpr)) < 0.03 && Math.abs(r.top * dpr - Math.round(r.top * dpr)) < 0.03;
            return dOk && snapOk;
          });
        }, { list: activeIcons, dpr, expected });

        const report = await p.evaluate(({ allList, list }) => {
          const oldSvgs = [...document.querySelectorAll('.ib svg, .ico, .live-chip svg, .send svg')].filter(s => s.getAttribute('viewBox') === '0 0 24 24');
          const allNames = allList.map(([sel, name]) => {
            const svg = document.querySelector(sel);
            return [sel, svg?.dataset.displayIcon, svg?.getAttribute('viewBox'), svg?.getAttribute('aria-hidden'), svg?.getAttribute('focusable')];
          });
          const boxes = {};
          for (const id of ['txh', 'tab-tx', 'tab-coach', 'dock', 'tools', 'prev', 'next', 'clear', 'pins', 'copy', 'band-x', 'live-chip', 'stop', 'ask', 'send']) {
            const b = document.getElementById(id).getBoundingClientRect();
            boxes[id] = [Math.round(b.width * 100) / 100, Math.round(b.height * 100) / 100];
          }
          return {
            oldCount: oldSvgs.length,
            allNames,
            boxes,
            icons: list.map(([sel, name, size]) => {
              const svg = document.querySelector(sel);
              const r = svg.getBoundingClientRect();
              return {
                sel,
                expectedName: name,
                expectedSize: size,
                displayIcon: svg.dataset.displayIcon,
                displayWeight: svg.dataset.displayWeight,
                size: [svg.clientWidth, svg.clientHeight],
                edges: [r.left, r.top, r.right, r.bottom].map(n => n * devicePixelRatio),
              };
            }),
          };
        }, { allList: expectedIcons, list: activeIcons });

        assert.equal(report.oldCount, 0);
        for (const [i, [sel, name]] of expectedIcons.entries()) {
          assert.deepEqual(report.allNames[i], [sel, name, '0 0 256 256', 'true', 'false']);
        }
        if (!baselineBoxes) baselineBoxes = report.boxes;
        else assert.deepEqual(report.boxes, baselineBoxes, `control sizes changed at ${width}x${height} @ ${dpr}x`);
        for (const glyph of report.icons) {
          assert.equal(glyph.displayIcon, glyph.expectedName, glyph.sel);
          assert.equal(glyph.displayWeight, expected, glyph.sel);
          assert.deepEqual(glyph.size, [glyph.expectedSize, glyph.expectedSize], glyph.sel);
          assert.ok(glyph.edges.slice(0, 2).every(n => Math.abs(n - Math.round(n)) < 0.03), JSON.stringify({ width, height, withSearch, dpr, glyph }));
          if (dpr === 1 || dpr === 2 || (dpr === 1.5 && glyph.expectedSize === 14)) {
            assert.ok(glyph.edges.every(n => Math.abs(n - Math.round(n)) < 0.03), JSON.stringify({ width, height, withSearch, dpr, glyph }));
          }
        }
      }
    }

    await session.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 440, deviceScaleFactor: 1.5, mobile: false });
    await p.locator('#tab-coach').click();
    await p.waitForFunction(() => !document.getElementById('pane-coach').hidden);
    await p.locator('#tab-tx').click();
    await p.waitForFunction(() => document.getElementById('pane-coach').hidden && Math.abs(document.querySelector('#tm svg').getBoundingClientRect().top * 1.5 - Math.round(document.querySelector('#tm svg').getBoundingClientRect().top * 1.5)) < 0.03);
    await session.detach();
  });
}

test('pop-out notice and live-chip icons settle to device pixels after transitions with motion enabled', async t => {
  const p = await page(t, 'sidepanel', {}, { deviceScaleFactor: 1.5, reducedMotion: 'no-preference' });
  await p.setViewportSize({ width: 400, height: 440 });
  assert.equal(await p.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), false);
  await p.evaluate(() => {
    const { emit } = window.qa;
    emit({ type: 'snapshot', opening: 1, snapshot: null });
    emit({ type: 'state', state: { status: 'recording', signedIn: true, transcript: true, captions: true, muted: { me: true }, elapsedMs: 120000 } });
    for (let uid = 1; uid <= 20; uid++) {
      emit({ type: 'caption', caption: { uid, src: uid % 2 ? 'me' : 'them', text: 'Quarterly update item ' + uid, final: true, at: uid * 6000 } });
    }
  });
  await p.waitForFunction(() => {
    const band = document.getElementById('band');
    const svg = document.querySelector('#band-x svg');
    if (!band || band.classList.contains('gone') || !svg) return false;
    if (band.getAnimations().some(a => a.playState === 'running')) return false;
    const r = svg.getBoundingClientRect();
    return r.width > 0 && Math.abs(r.left * 1.5 - Math.round(r.left * 1.5)) < 0.03 && Math.abs(r.top * 1.5 - Math.round(r.top * 1.5)) < 0.03;
  });
  await p.locator('#band-x').click();
  await p.waitForFunction(() => document.getElementById('band').classList.contains('gone') && !document.getElementById('band').getAnimations().some(a => a.playState === 'running'));
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { status: 'recording', signedIn: true, transcript: true, captions: true, muted: { me: false }, elapsedMs: 121000 } }));
  await p.locator('#txb').hover();
  await p.mouse.wheel(0, -400);
  await p.evaluate(() => window.qa.emit({ type: 'caption', caption: { uid: 21, src: 'me', text: 'Back to live check', final: true, at: 126000 } }));
  await p.waitForFunction(() => {
    const tx = document.getElementById('tx');
    const chip = document.getElementById('live-chip');
    const band = document.getElementById('band');
    const chipSvg = document.querySelector('#live-chip svg');
    const bandSvg = document.querySelector('#band-x svg');
    if (!tx.classList.contains('behind') || band.classList.contains('gone')) return false;
    if ([chip, band].some(el => el.getAnimations().some(a => a.playState === 'running'))) return false;
    return [chipSvg, bandSvg].every(svg => {
      const r = svg.getBoundingClientRect();
      return r.width > 0 && Math.abs(r.left * 1.5 - Math.round(r.left * 1.5)) < 0.03 && Math.abs(r.top * 1.5 - Math.round(r.top * 1.5)) < 0.03;
    });
  });
});

for (const kind of ['limit', 'window-gone']) {
  test(`X11 includes the whole ${kind} Skip chip alongside a tooltip and transcript until pointer exit`, async (t) => {
    const { Recorder } = require('../recorder/lib/recorder');
    const { widgetRects } = require('../recorder/windows');
    const pill = kind === 'limit'
      ? Recorder.prototype.limitPill.call({ limitMs: () => 3600000 }, { limit: {} })
      : Recorder.prototype.windowPromptPill({ windowPrompt: { app: 'Editor', kind: 'closed' } });
    const p = await page(t, 'widget', {});
    await p.setViewportSize({ width: 764, height: 720 });
    await p.evaluate((pill) => {
      window.qa.emit({ type: 'shape' });
      window.qa.emit({ type: 'state', state: { status: 'recording', signedIn: true, visible: true, running: true, transcript: true, captions: true, options: {} } });
      window.qa.emit({ type: 'pill', pill });
    }, pill);
    const shape = async () => widgetRects(await p.evaluate(() => window.qa.sent.findLast(m => m.type === 'shape').parts), p.viewportSize());
    const hits = (rects, x, y) => rects.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
    await p.locator('#tx.show').waitFor();
    await p.locator('#panel.show').hover();
    await p.locator('#msg-close').hover();
    await p.waitForFunction(() => getComputedStyle(document.querySelector('#tip')).opacity === '1');
    const { x, y, width, height } = await p.locator('#msg-close').boundingBox();
    assert.deepEqual([width, height], [20, 20]);
    const rects = await shape();
    const tip = await p.locator('#tip').boundingBox();
    const arrow = [x + 10, tip.y + tip.height + 2];
    assert.ok(hits(rects, ...arrow));
    assert.equal(hits(rects, tip.x, arrow[1]), false);
    assert.equal(await p.locator('#tip').evaluate(el => getComputedStyle(el, '::after').pointerEvents), 'none');
    let marked = 0, covered = 0;
    for (let i = 0; i < width; i++) for (let j = 0; j < height; j++) {
      if (Math.hypot(i + 0.5 - 10, j + 0.5 - 10) > 10) continue;
      marked++;
      if (hits(rects, x + i, y + j)) covered++;
    }
    assert.equal(covered, marked);
    assert.equal(hits(rects, x, y), false);
    await p.mouse.click(x + 2, y + 10);
    assert.ok(await p.evaluate(() => window.qa.sent.some(m => m.type === 'pill-action' && m.id === 'dismiss')));
    await p.mouse.move(-1, -1);
    await p.waitForFunction(() => window.qa.sent.findLast(m => m.type === 'shape').parts.length === 3);
    const left = await shape();
    assert.equal(hits(left, x + 2, y + 10), false);
    assert.equal(hits(left, ...arrow), false);
  });
}

test('the visible stop warning counts down in place and leaves the next message alone', async (t) => {
  const p = await page(t, 'widget', {});
  await p.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await p.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await p.reload(); // register the page's intervals on the test clock
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { status: 'recording', running: true, visible: true } }));
  const countdown = p.locator('#msg-text .countdown');
  for (const kind of ['limit', 'end']) {
    await p.evaluate((kind) => {
      const limit = kind === 'limit';
      window.qa.emit({ type: 'pill', pill: {
        kind, text: limit ? 'This recording stops at the 1-hour limit.' : 'Meeting over?',
        stopsAt: Date.now() + 61000, actions: [{ id: limit ? 'extend' : 'keep', label: limit ? 'Keep going' : 'Keep recording' }],
      } });
      window.qa.button = document.querySelector('#msg-actions button');
    }, kind);
    assert.equal(await countdown.textContent(), ' Stops in 1:01.');
    await p.clock.runFor(1000);
    assert.equal(await countdown.textContent(), ' Stops in 1:00.');
    await p.clock.runFor(1000);
    assert.equal(await countdown.textContent(), ' Stops in 0:59.');
    await p.clock.fastForward(61000);
    assert.equal(await countdown.textContent(), ' Stops in 0:00.');
    assert.ok(await p.evaluate(() => window.qa.button?.isConnected), 'the action was not rebuilt');
  }
  await p.evaluate(() => {
    window.qa.emit({ type: 'flash', flash: { kind: 'pin', text: 'Pinned a moment' } });
    window.qa.emit({ type: 'pill', pill: null });
  });
  await p.clock.runFor(1250);
  assert.equal(await p.locator('#msg-text').textContent(), 'Pinned a moment');
  await p.evaluate(() => window.qa.emit({ type: 'pill', pill: { kind: 'end', text: 'Meeting over?' } }));
  await p.clock.runFor(1250);
  assert.equal(await countdown.count(), 0, 'no automatic stop without a deadline');
});

for (const interruption of ['pause', 'sleep']) {
  test(`the limit warning excludes a three-minute ${interruption} from recording time`, async (t) => {
    const { Recorder } = require('../recorder/lib/recorder');
    const { RecordingClock } = require('../recorder/lib/schedule');
    const Q = require('../recorder/lib/prompts');
    const p = await page(t, 'widget', {});
    const start = Date.UTC(2026, 0, 1);
    const at = minute => start + minute * 60_000;
    let now = at(85);
    t.mock.method(Date, 'now', () => now);
    await p.clock.install({ time: new Date(now - 1000) });
    await p.clock.pauseAt(new Date(now));
    await p.reload();

    // Use main's card routing with its real question stack, without opening Electron.
    const pills = [];
    const questions = new Q.Questions();
    const main = fs.readFileSync(new URL('../recorder/main.js', import.meta.url), 'utf8');
    const routing = vm.createContext({ Q, questions, Date, lastRecorderPillAt: 0, renderPill: () => pills.push(questions.current()) });
    for (const fn of ['setPill', 'updatePill', 'onRecorderPill']) {
      vm.runInContext(main.match(new RegExp('function ' + fn + '\\([\\s\\S]*?\\n\\}'))[0], routing);
    }

    // Drive the real clock, pause and wake paths without opening capture devices or writing a meeting.
    const m = {
      live: true, clock: new RecordingClock(), limit: { warnedAt: 85 * 60_000, asking: true },
      muted: {}, ends: {}, notices: {}, sockets: {}, wakers: [], captureQueue: Promise.resolve(),
    };
    m.clock.start(start);
    const rec = Object.assign(Object.create(Recorder.prototype), {
      m, status: 'recording', d: { getSettings: () => ({}), ui: { pill: routing.onRecorderPill } },
      publish() {}, append() {}, syncTranscript() {}, log() {},
    });
    routing.recorder = rec;
    const countdown = p.locator('#msg-text .countdown');
    const flush = async () => {
      await p.evaluate(state => window.qa.emit({ type: 'state', state }), {
        status: rec.status, running: !m.paused && !m.sleptAt, elapsedMs: m.clock.elapsedMs(), visible: true,
      });
      for (const pill of pills.splice(0)) await p.evaluate(pill => window.qa.emit({ type: 'pill', pill }), pill);
    };
    const check = async (text) => {
      await flush();
      assert.equal((await countdown.allTextContents()).join(''), text);
    };
    rec.renderAsk(m);
    await check(' Stops in 5:00.');
    const card = p.locator('#panel');
    const cardHeight = async () => {
      await p.clock.runFor(32); // let the card enter before measuring its rendered bounds
      await p.evaluate(() => document.fonts.ready);
      return (await card.boundingBox()).height;
    };
    const runningHeight = await cardHeight();
    now = at(86);
    await p.clock.fastForward(60_000);
    if (interruption === 'pause') {
      routing.setPill('quit', Q.quitPill());
      await flush();
      await rec.pause();
      await flush();
      assert.equal(await p.locator('#msg-tag').textContent(), Q.quitPill().tag);
      routing.setPill('quit', null);
      await check(' Stops in 4:00.');
      assert.equal(await cardHeight(), runningHeight);
    } else {
      rec.onSleep();
      await check('');
    }
    now = at(89);
    await p.clock.fastForward(3 * 60_000);
    if (interruption === 'pause') {
      await check(' Stops in 4:00.');
      routing.setPill('quit', Q.quitPill());
      await flush();
      await rec.resume();
      await flush();
      assert.equal(await p.locator('#msg-tag').textContent(), Q.quitPill().tag);
      routing.setPill('quit', null);
    } else {
      await rec.onWake();
    }
    await check(' Stops in 4:00.');
    assert.equal(await cardHeight(), runningHeight);
    await p.clock.fastForward(60_000);
    assert.equal(await countdown.textContent(), ' Stops in 3:00.');
  });
}

test('Windows reports the painted bar for fallback through reveal, compact Stop and reload', async t => {
  const { widgetRects } = require('../recorder/windows');
  const p = await page(t, 'widget', {});
  await p.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }));
  await p.emulateMedia({ reducedMotion: 'no-preference' });
  await p.reload();
  const documentId = () => p.evaluate(() => window.qa.sent.find(m => m.type === 'ready').shapeId);
  const id = await documentId();
  assert.ok(id);
  await p.evaluate(() => {
    window.qa.emit({ type: 'state', state: {
      signedIn: true, status: 'recording', visible: true, captions: false,
      screen: { available: true, display: 1, state: 'recording', label: 'Display 1' },
    } });
    window.qa.emit({ type: 'shape' });
  });
  async function checkBar(selectors) {
    await p.waitForFunction(() => window.qa.sent.findLast(m => m.type === 'shape')?.moving === false);
    const shape = await p.evaluate(() => window.qa.sent.findLast(m => m.type === 'shape'));
    assert.equal(shape.shapeId, id);
    const surfaces = shape.parts.filter(part => part.surface);
    assert.equal(surfaces.length, 1);
    const rects = widgetRects(surfaces, p.viewportSize(), 'win32');
    for (const selector of selectors) {
      const button = await p.locator(selector).boundingBox();
      const x = button.x + button.width / 2;
      const y = button.y + button.height / 2;
      assert.ok(rects.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height), selector);
    }
  }
  await checkBar(['#stop', '#more-btn']);
  await p.evaluate(() => { window.qa.sent.length = 0; });
  await p.locator('#ch-screen').hover();
  await p.waitForFunction(() => window.qa.sent.some(m => m.type === 'shape' && m.moving));
  await checkBar(['#stop', '#more-btn']);
  await p.mouse.move(0, 0);
  await p.evaluate(() => window.qa.emit({ type: 'state', state: { minimised: true } }));
  await p.locator('#bar[data-size="small"]').waitFor();
  await checkBar(['#quick-stop:visible, #stop:visible', '#expand']);
  await p.reload();
  assert.notEqual(await documentId(), id);
});

test('Windows registers the bar shape even when hit testing already starts in native mode', async t => {
  const p = await page(t, 'widget', {});
  await p.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }));
  await p.reload();
  await p.evaluate(() => {
    window.qa.emit({ type: 'state', state: { signedIn: true, status: 'recording', visible: true } });
    window.qa.emit({ type: 'shape' });
    window.qa.emit({ type: 'shape' });
  });
  await p.waitForFunction(() => document.documentElement.classList.contains('shaped') &&
    window.qa.sent.some(m => m.type === 'shape' && m.parts[0]?.width > 0));
  const count = () => p.evaluate(() => window.qa.sent.filter(m => m.type === 'shape').length);
  // A replacement question can have exactly the same geometry as its predecessor.
  const latest = () => p.evaluate(() => window.qa.sent.findLast(m => m.type === 'shape'));
  const previous = await latest();
  const initial = await count();
  await p.evaluate(() => window.qa.emit({ type: 'shape', refresh: true }));
  await p.waitForFunction(n => window.qa.sent.filter(m => m.type === 'shape').length > n, initial);
  assert.deepEqual(await latest(), previous);
  const before = await count();
  await p.evaluate(() => {
    window.qa.emit({ type: 'shape' });
    window.dispatchEvent(new Event('resize'));
  });
  await p.waitForFunction(n => window.qa.sent.filter(m => m.type === 'shape').length > n, before);
  assert.equal(await p.evaluate(() => window.qa.sent.some(m => m.type === 'hit')), false);
});

test('Recording and AI Advanced sections expand cleanly and keep shell parity when collapsed', async (t) => {
  const data = { ...settings({ routes: routes({ saved: { claude: 'setup' } }), default: 'claude' }), platform: 'darwin', window: { available: true } };
  const app = await page(t, 'app', data);
  const p = await page(t, 'settings', data, { pane: true });
  const width = await app.locator('#content').evaluate(e => e.clientWidth);
  await p.setViewportSize({ width, height: 820 });
  const rows = { credits: true, summary: true, summaryChoice: true, promptHeight: 94 };
  const bounds = (target, sel) => target.locator(sel).evaluateAll(nodes => {
    const y = document.getElementById('content')?.getBoundingClientRect().top || 0;
    return nodes.filter(el => el.offsetHeight).map(el => [el.getBoundingClientRect().top - y, el.offsetHeight]);
  });
  await app.evaluate(r => qa.emit({ type: 'open', view: 'settings', tab: 'recording', rows: r }), rows);
  await p.evaluate(r => qa.emit({ type: 'show', rows: r }), rows);
  await p.evaluate(() => window.showTab('recording'));
  await p.waitForFunction(() => document.body.getAttribute('aria-busy') === 'false');
  assert.deepEqual(await bounds(p, '#tab-recording .card, #tab-recording .adv-wrap'), await bounds(app, '.settings-loading section, .settings-loading .adv-wrap'));
  const callActionStyle = await p.locator('#call-action').evaluate(el => {
    const cs = getComputedStyle(el);
    const caret = getComputedStyle(el.parentElement.querySelector('.sel-caret'));
    return { width: el.offsetWidth, height: cs.height, padding: cs.padding, borderRadius: cs.borderRadius, fontWeight: cs.fontWeight, fontSize: cs.fontSize, caretRight: caret.right, caretWidth: caret.width };
  });
  assert.equal(callActionStyle.height, '26px');
  assert.equal(callActionStyle.padding, '0px 24px 0px 9px');
  assert.equal(callActionStyle.borderRadius, '6px');
  assert.equal(callActionStyle.fontWeight, '560');
  assert.equal(callActionStyle.fontSize, '12px');
  assert.equal(callActionStyle.caretRight, '7px');
  assert.equal(callActionStyle.caretWidth, '12px');
  assert.ok((await p.locator('#quality').evaluate(el => el.offsetWidth)) < 90, 'compact Video quality select');
  assert.ok(callActionStyle.width < 184, 'content-sized When a call starts select');
  const recBtn = p.locator('#recording-advanced-btn');
  assert.equal(await recBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(await p.locator('#limit').isVisible(), false);
  await recBtn.click();
  assert.equal(await recBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(await p.locator('#limit').isVisible(), true);
  assert.equal(await p.locator('#quiet-stop').isVisible(), true);
  await p.selectOption('#limit', '120');
  await app.evaluate(r => { qa.emit({ type: 'settings-closed' }); qa.emit({ type: 'open', view: 'settings', tab: 'transcript', rows: r }); }, rows);
  await p.evaluate(() => window.showTab('transcript'));
  assert.deepEqual(await bounds(p, '#tab-transcript .card'), await bounds(app, '.settings-loading section'));
  const reset = p.locator('#coach-default');
  assert.equal(await reset.evaluate(el => Boolean(el.closest('.row.stack .row-top'))), true);
  assert.equal(await p.locator('#prompt-note').isHidden(), true);
  assert.equal(await reset.isDisabled(), true);
  assert.equal(await reset.getAttribute('data-tip'), 'Already the default');
  assert.equal(await reset.locator('.info').count(), 0);
  const resetBox = await reset.boundingBox();
  await p.mouse.move(resetBox.x + resetBox.width / 2, resetBox.y + resetBox.height / 2);
  const tip = await reset.evaluate(el => {
    const after = getComputedStyle(el, '::after');
    return { content: after.content, opacity: after.opacity };
  });
  assert.equal(tip.content, '"Already the default"');
  assert.equal(tip.opacity, '1');
  await p.mouse.move(0, 0);
  await p.locator('#coach-prompt').fill('Custom coaching focus');
  assert.equal(await reset.isDisabled(), false);
  assert.equal(await reset.getAttribute('data-tip'), null);
  assert.equal(await p.locator('#prompt-note').isHidden(), true);
  await reset.click();
  assert.equal(await reset.isDisabled(), true);
  assert.equal(await reset.getAttribute('data-tip'), 'Already the default');
  await p.locator('#tabbtn-ai').click();
  const aiBtn = p.locator('#ai-advanced-btn');
  assert.equal(await aiBtn.locator('.adv-hint').textContent(), 'Address for other apps');
  assert.equal(await aiBtn.getAttribute('aria-expanded'), 'false');
  await aiBtn.focus();
  await p.keyboard.press('Enter');
  assert.equal(await aiBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(await p.locator('#ask-copy').isVisible(), true);
  await p.evaluate(() => { qa.data.account = { signedIn: false }; qa.emit({ type: 'changed' }); });
  await p.waitForFunction(() => document.getElementById('ai-advanced').hidden);
});

test('Account, Calendar and Shortcuts keep single-action rows and shell parity', async (t) => {
  const base = { ...settings({ routes: routes({ saved: { claude: 'setup' } }), default: 'claude' }), platform: 'darwin', version: '2.1.1', updates: { state: 'current' } };
  const app = await page(t, 'app', base);
  const p = await page(t, 'settings', base, { pane: true });
  const width = await app.locator('#content').evaluate(e => e.clientWidth);
  await p.setViewportSize({ width, height: 820 });
  const bounds = (target, sel) => target.locator(sel).evaluateAll(nodes => {
    const y = document.getElementById('content')?.getBoundingClientRect().top || 0;
    return nodes.filter(el => el.offsetHeight).map(el => [el.getBoundingClientRect().top - y, el.offsetHeight]);
  });
  for (const updates of [true, false]) {
    const rows = { credits: true, updates, configured: true, updated: true, summary: true, summaryChoice: true, promptHeight: 94 };
    await app.evaluate(r => { qa.emit({ type: 'settings-closed' }); qa.emit({ type: 'open', view: 'settings', tab: 'account', rows: r }); }, rows);
    await p.evaluate(r => { qa.data.updates = r.updates ? { state: 'current' } : null; }, rows);
    await delayedSettings(p, rows, 'account');
    assert.deepEqual(await bounds(p, '#tab-account .card, #tab-account .row'), await bounds(app, '.settings-loading section, .settings-loading section > div'), `account pending updates=${updates}`);
    await fillSettings(p);
    assert.deepEqual(await bounds(p, '#tab-account .card, #tab-account .row'), await bounds(app, '.settings-loading section, .settings-loading section > div'), `account filled updates=${updates}`);
    assert.equal(await p.locator('#update-row').isVisible(), updates);
    assert.equal(await p.locator('#update-quit-row').isVisible(), updates);
    assert.equal(await p.locator('#version').textContent(), '2.1.1');
    if (updates) assert.equal(await p.locator('#update-status').textContent(), 'Up to date');
  }
  for (const configured of [false, true]) {
    const calRows = { credits: true, updates: true, configured, updated: configured };
    await app.evaluate(r => { qa.emit({ type: 'settings-closed' }); qa.emit({ type: 'open', view: 'settings', tab: 'calendar', rows: r }); }, calRows);
    await p.evaluate(on => {
      qa.data.features.meetings.on = on;
      qa.data.features.meetings.configured = on;
      qa.data.features.meetings.configuredEngine = on ? 'claude-code' : null;
      qa.data.features.meetings.run = on ? { engine: 'claude-code', result: 'ok', updatedAt: Date.now(), count: 3, calendar_account: 'user@example.com' } : null;
    }, configured);
    await delayedSettings(p, calRows, 'calendar');
    assert.deepEqual(await bounds(p, '#tab-calendar .card, #tab-calendar .row'), await bounds(app, '.settings-loading section, .settings-loading section > div'), `calendar pending configured=${configured}`);
    await fillSettings(p);
    assert.deepEqual(await bounds(p, '#tab-calendar .card, #tab-calendar .row'), await bounds(app, '.settings-loading section, .settings-loading section > div'), `calendar filled configured=${configured}`);
    assert.equal(await p.locator('#meetings-info').isVisible(), configured);
  }
  const shortcutRows = { credits: true, updates: true };
  await app.evaluate(r => { qa.emit({ type: 'settings-closed' }); qa.emit({ type: 'open', view: 'settings', tab: 'shortcuts', rows: r }); }, shortcutRows);
  await p.evaluate(() => { qa.data.settings.hotkeys = { record: 'Alt+Shift+C', stop: 'Alt+Shift+.', minimise: 'Alt+Shift+M' }; });
  await delayedSettings(p, shortcutRows, 'shortcuts');
  assert.deepEqual(await bounds(p, '#tab-shortcuts .card, #tab-shortcuts .row'), await bounds(app, '.settings-loading section, .settings-loading section > div'), 'shortcuts pending');
  await fillSettings(p);
  assert.deepEqual(await bounds(p, '#tab-shortcuts .card, #tab-shortcuts .row'), await bounds(app, '.settings-loading section, .settings-loading section > div'), 'shortcuts filled');
  assert.deepEqual(await p.locator('#key-record .cap').allTextContents(), ['⌥', '⇧', 'C']);
  const capStyle = await p.locator('#key-record .cap').first().evaluate(el => {
    const cs = getComputedStyle(el);
    const parent = getComputedStyle(el.parentElement);
    return { height: cs.height, borderRadius: cs.borderRadius, gap: parent.gap };
  });
  assert.deepEqual(capStyle, { height: '20px', borderRadius: '5px', gap: '4px' });
  assert.equal(await p.locator('#key-record').getAttribute('aria-label'), 'Record shortcut: Option+Shift+C');
  assert.equal(await p.locator('#key-record').getAttribute('title'), 'Option+Shift+C');
  assert.equal(await p.locator('#key-record').evaluate(el => el.closest('.row').getBoundingClientRect().height), 44);
  assert.equal(await p.locator('#key-stop').getAttribute('aria-label'), 'Stop shortcut: Option+Shift+Period');
  assert.equal(await p.locator('#key-minimise').getAttribute('aria-label'), 'Shrink shortcut: Option+Shift+M');
  await p.locator('#key-record').click();
  assert.equal(await p.locator('#key-record').textContent(), 'Press the keys…');
  assert.match(await p.locator('#key-record').getAttribute('aria-label'), /^Record shortcut: Press the keys/);
  await p.keyboard.press('Escape');
  assert.deepEqual(await p.locator('#key-record .cap').allTextContents(), ['⌥', '⇧', 'C']);
  assert.equal(await p.locator('#suggested-row #use-suggested').isVisible(), true);
  assert.equal(await p.locator('.row.quick #use-defaults').isVisible(), true);
  const win = await page(t, 'settings', { ...base, platform: 'win32', settings: { ...base.settings, hotkeys: { record: 'Control+Alt+Shift+C', stop: 'Control+Alt+Shift+.', minimise: 'Control+Alt+Shift+M' } } }, { pane: true });
  await win.setViewportSize({ width, height: 820 });
  await win.evaluate(r => qa.emit({ type: 'show', rows: r }), shortcutRows);
  await win.waitForFunction(() => document.body.getAttribute('aria-busy') === 'false');
  await win.evaluate(() => window.showTab('shortcuts'));
  assert.deepEqual(await win.locator('#key-record .cap').allTextContents(), ['Ctrl', 'Alt', 'Shift', 'C']);
  assert.equal(await win.locator('#key-record').getAttribute('aria-label'), 'Record shortcut: Ctrl+Alt+Shift+C');
});

test('Search results inside collapsed Advanced drawers take focus and clicks, and clearing restores the drawers', async (t) => {
  const base = { ...settings({ routes: routes({ saved: { claude: 'setup' } }), default: 'claude' }), platform: 'darwin', version: '2.1.1', updates: { state: 'current' } };
  const p = await page(t, 'settings', base, { pane: true });
  const rows = { login: true, credits: true, updates: true, summary: true, summaryChoice: true, promptHeight: 94 };
  await p.evaluate(r => qa.emit({ type: 'show', rows: r }), rows);
  await p.waitForFunction(() => document.body.getAttribute('aria-busy') === 'false');
  const drawers = () => p.evaluate(() => [...document.querySelectorAll('.adv-wrap')].map(w => [w.classList.contains('open'), w.querySelector('.adv-drawer').inert]));
  const before = await drawers();
  assert.ok(before.every(([open, inert]) => !open && inert), 'collapsed and inert before search');
  for (const [query, target] of [['silence', '#quiet-stop'], ['limit', '#limit'], ['address', '#ask-copy']]) {
    await p.locator('#settings-search').fill(query);
    const el = p.locator(target);
    assert.equal(await el.isVisible(), true, `${target} shown`);
    await el.focus();
    assert.equal(await el.evaluate(n => n === document.activeElement), true, `${target} takes focus`);
    await el.click({ timeout: 2000 });
    assert.equal(await el.evaluate(n => !n.closest('[inert]')), true, `${target} is not inert`);
    await p.locator('#settings-search').fill('');
    assert.deepEqual(await drawers(), before, `drawers restored after ${query}`);
  }
});

test('Settings search announces its result count once, assertively, after typing settles, and leaves the tabs\' state alone', async (t) => {
  const base = { ...settings({ routes: routes({ saved: { claude: 'setup' } }), default: 'claude' }), platform: 'darwin', version: '2.1.1', updates: { state: 'current' } };
  const p = await page(t, 'settings', base, { pane: true });
  await p.evaluate(r => qa.emit({ type: 'show', rows: r }), { login: true, credits: true, updates: true, summary: true, summaryChoice: true, promptHeight: 94 });
  await p.waitForFunction(() => document.body.getAttribute('aria-busy') === 'false');
  const status = p.locator('#search-status');
  const input = p.locator('#settings-search');
  const heard = (text) => p.waitForFunction((t) => document.getElementById('search-status').textContent === t, text, { timeout: 3000 });
  // VoiceOver drops polite changes made while a text field has focus, so the settled count is assertive.
  assert.equal(await status.getAttribute('aria-live'), 'assertive');
  assert.equal(await status.getAttribute('aria-atomic'), 'true');
  // One announcement path: the live region alone. Nothing refers to it, or a screen reader reads the count twice.
  assert.equal(await input.getAttribute('aria-describedby'), null);
  assert.equal(await p.evaluate(() => [...document.querySelectorAll('[aria-describedby],[aria-labelledby],[aria-owns],[aria-controls],[aria-details]')].filter((n) => ['aria-describedby', 'aria-labelledby', 'aria-owns', 'aria-controls', 'aria-details'].some((a) => (n.getAttribute(a) || '').split(/\s+/).includes('search-status'))).length), 0);
  assert.equal(await p.locator('.search-wrap [role="status"], .search-wrap [aria-live], .search-wrap [role="alert"]').count(), 1, 'one live region in the search block');
  assert.equal(await status.evaluate((el) => el.childNodes.length), 0, 'present and empty from the start');
  assert.equal(await status.textContent(), '', 'silent until a search');
  assert.equal(await p.evaluate(() => document.querySelectorAll('[aria-current]').length), 0);

  // Typing: nothing is announced per keystroke; the count follows once typing stops.
  await input.pressSequentially('silence', { delay: 20 });
  assert.equal(await status.textContent(), '', 'not announced while typing');
  const rows = await p.evaluate(() => document.querySelectorAll('.row:not([hidden]):not([data-search-miss]), .asst:not([hidden]):not([data-search-miss])').length);
  assert.ok(rows >= 1);
  await heard(rows === 1 ? '1 result' : `${rows} results`);
  assert.equal(await p.evaluate(() => document.querySelectorAll('[aria-current]').length), 0, 'no per-section signal');
  assert.equal(await p.locator('#tabbtn-general').getAttribute('aria-selected'), 'true', 'tab selection for arrow keys is untouched');
  assert.equal(await p.locator('.tabs [role="tab"][aria-selected="true"]').count(), 1);

  await input.fill('claude');
  await heard(await p.evaluate(() => {
    const n = document.querySelectorAll('.row:not([hidden]):not([data-search-miss]), .asst:not([hidden]):not([data-search-miss])').length;
    return n === 1 ? '1 result' : `${n} results`;
  }));

  await input.fill('zzzz');
  await heard('No results');
  assert.equal(await p.locator('#search-empty-title').textContent(), 'No settings match “zzzz”');

  // A count not yet announced is dropped when the search is cleared, and Esc and both Clear buttons still work.
  await input.fill('silence');
  await input.press('Escape');
  assert.equal(await status.textContent(), '', 'Esc empties the region at once');
  await p.waitForTimeout(1300);
  assert.equal(await status.textContent(), '', 'a pending count never lands after the search was cleared');
  assert.equal(await input.inputValue(), '');
  assert.equal(await p.evaluate(() => document.body.classList.contains('searching')), false);

  await input.fill('zzzz');
  await heard('No results');
  await p.locator('#search-empty-clear').click();
  assert.equal(await status.textContent(), '');
  await input.fill('silence');
  await heard(rows === 1 ? '1 result' : `${rows} results`);
  await p.locator('#settings-search-clear').click();
  assert.equal(await status.textContent(), '', 'Clear search empties the announcement');
  assert.equal(await p.evaluate(() => document.body.classList.contains('searching')), false);
  const box = await status.evaluate((el) => { const r = el.getBoundingClientRect(); return [r.width, r.height]; });
  assert.deepEqual(box, [1, 1], 'the live region takes no room');
});

test('Settings search fills the count region once per settled query: empty until the settle, equal counts and refreshes counted', async (t) => {
  const base = { ...settings({ routes: routes({ saved: { claude: 'setup' } }), default: 'claude' }), platform: 'darwin', version: '2.1.1', updates: { state: 'current' } };
  const p = await page(t, 'settings', base, { pane: true });
  await p.evaluate(r => qa.emit({ type: 'show', rows: r }), { login: true, credits: true, updates: true, summary: true, summaryChoice: true, promptHeight: 94 });
  await p.waitForFunction(() => document.body.getAttribute('aria-busy') === 'false');
  const input = p.locator('#settings-search');
  // The ACTUAL nodes: every text node added to the region and every removal, with times from the last keystroke.
  await p.evaluate(() => {
    const region = document.getElementById('search-status');
    const log = window.__live = [];
    window.__lastKey = performance.now();
    document.getElementById('settings-search').addEventListener('input', () => { window.__lastKey = performance.now(); });
    new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.addedNodes) if ((n.textContent || '').trim()) log.push({ kind: 'add', text: n.textContent, after: Math.round(performance.now() - window.__lastKey) });
        for (const n of r.removedNodes) if ((n.textContent || '').trim()) log.push({ kind: 'clear', after: Math.round(performance.now() - window.__lastKey) });
        if (r.type === 'characterData') log.push({ kind: 'mutated-in-place', text: r.target.textContent });
      }
    }).observe(region, { childList: true, characterData: true, subtree: true });
  });
  const log = () => p.evaluate(() => window.__live);
  const adds = async () => (await log()).filter((e) => e.kind === 'add');
  const region = () => p.locator('#search-status').textContent();
  const count = () => p.evaluate(() => { const n = document.querySelectorAll('.row:not([hidden]):not([data-search-miss]), .asst:not([hidden]):not([data-search-miss])').length; return n === 0 ? 'No results' : n === 1 ? '1 result' : `${n} results`; });

  // 1. A typing burst: empty through the settle, then exactly one node, filled no earlier than the settle.
  await input.pressSequentially('silence', { delay: 20 });
  await p.waitForTimeout(800);
  assert.equal(await region(), '', 'empty before the settle');
  assert.deepEqual(await log(), [], 'nothing added, nothing cleared, before the settle');
  await p.waitForFunction(() => window.__live.some((e) => e.kind === 'add'), null, { timeout: 3000 });
  const first = await count();
  await p.waitForTimeout(2000); // long enough for any second fill
  assert.deepEqual((await log()).map((e) => [e.kind, e.text]), [['add', first]], 'one node for the whole burst, nothing mutated in place');
  assert.ok((await adds())[0].after >= 880, `filled after the 900 ms settle (${(await adds())[0].after} ms)`);
  assert.match(first, /^(\d+ results|1 result)$/, 'short spoken text');
  assert.equal(await region(), first);

  // 2. A background refresh with the same query and count leaves the settled region alone, and one that lands during the settle adds no second fill.
  await p.evaluate(() => qa.emit({ type: 'changed' }));
  await p.waitForTimeout(1500);
  assert.deepEqual((await log()).map((e) => e.kind), ['add'], 'no clear and no second fill after a refresh');
  await input.fill('silenc');
  await input.fill('silence');
  await p.waitForTimeout(300);
  await p.evaluate(() => qa.emit({ type: 'changed' }));
  await p.waitForTimeout(1800);
  assert.deepEqual((await log()).map((e) => e.kind), ['add', 'clear', 'add'], 'the re-typed query settles once; the refresh in the middle added nothing');

  // 3. A NEW query with the same count is announced again: emptied, then filled once.
  const before = (await log()).length;
  await input.fill('silenc');
  assert.equal(await count(), first, 'the shorter query has the same count');
  await p.waitForTimeout(500);
  assert.equal(await region(), '', 'emptied on the change');
  await p.waitForTimeout(1800);
  assert.deepEqual((await log()).slice(before).map((e) => [e.kind, e.text ?? null]), [['clear', null], ['add', first]]);

  // 4. Esc empties it at once and a pending count never lands.
  await input.fill('silence');
  await input.press('Escape');
  await p.waitForTimeout(1500);
  assert.equal(await region(), '');
  assert.equal((await adds()).length, 3, 'nothing was added after Esc');
});

// The count region as the ACTUAL nodes added and removed, timed from the last input event.
const watchCountRegion = (p) => p.evaluate(() => {
  const log = window.__live = [];
  window.__lastKey = performance.now();
  document.getElementById('settings-search').addEventListener('input', () => { window.__lastKey = performance.now(); });
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) if ((n.textContent || '').trim()) log.push({ kind: 'add', text: n.textContent, after: Math.round(performance.now() - window.__lastKey) });
      for (const n of r.removedNodes) if ((n.textContent || '').trim()) log.push({ kind: 'clear' });
    }
  }).observe(document.getElementById('search-status'), { childList: true, characterData: true, subtree: true });
});
const settingsSearchPage = async (t, over = {}) => {
  const base = { ...settings({ routes: routes({ saved: { claude: 'setup' } }), default: 'claude' }), platform: 'darwin', version: '2.1.1', updates: { state: 'current' }, ...over };
  const p = await page(t, 'settings', base, { pane: true });
  await p.evaluate(r => qa.emit({ type: 'show', rows: r }), { login: true, credits: true, updates: true, summary: true, summaryChoice: true, promptHeight: 94 });
  await p.waitForFunction(() => document.body.getAttribute('aria-busy') === 'false');
  await watchCountRegion(p);
  return p;
};
const shownCount = (p) => p.evaluate(() => { const n = document.querySelectorAll('.row:not([hidden]):not([data-search-miss]), .asst:not([hidden]):not([data-search-miss])').length; return n === 0 ? 'No results' : n === 1 ? '1 result' : `${n} results`; });

test('Settings search: every input event restarts the 900 ms wait, spaces and case changes included', async (t) => {
  const p = await settingsSearchPage(t);
  const input = p.locator('#settings-search');
  const log = () => p.evaluate(() => window.__live);
  // "record", 680 ms, Space, 390 ms, "a": the count of "record" must not be spoken 208 ms after the Space.
  await input.pressSequentially('record', { delay: 20 });
  await p.waitForTimeout(680);
  await p.keyboard.press('Space');
  await p.waitForTimeout(390);
  assert.deepEqual(await log(), [], 'nothing spoken 390 ms after the space');
  await p.keyboard.type('a');
  await p.waitForTimeout(800);
  assert.deepEqual(await log(), [], 'nothing before 900 ms with no input');
  await p.waitForFunction(() => window.__live.some((e) => e.kind === 'add'), null, { timeout: 3000 });
  await p.waitForTimeout(1500);
  const adds = (await log()).filter((e) => e.kind === 'add');
  assert.equal(adds.length, 1, 'one count for the whole multi-word burst');
  assert.ok(adds[0].after >= 880, `spoken ${adds[0].after} ms after the last input`);
  assert.equal(adds[0].text, await shownCount(p), 'the count of the final query');

  // A case-only edit is input too.
  await input.press('Escape');
  await p.evaluate(() => { window.__live.length = 0; });
  await input.pressSequentially('silence', { delay: 20 });
  await p.waitForTimeout(600);
  await input.fill('SILENCE');
  await p.waitForTimeout(600);
  assert.deepEqual((await log()).filter((e) => e.kind === 'add'), [], 'a case-only edit restarted the wait');
  await p.waitForFunction(() => window.__live.some((e) => e.kind === 'add'), null, { timeout: 3000 });
  await p.waitForTimeout(1500);
  const again = (await log()).filter((e) => e.kind === 'add');
  assert.equal(again.length, 1);
  assert.ok(again[0].after >= 880);
});

test('Settings search: a refresh never speaks a settled count again, and only updates a pending one', async (t) => {
  const p = await settingsSearchPage(t);
  const input = p.locator('#settings-search');
  const log = () => p.evaluate(() => window.__live);
  const refresh = (updates) => p.evaluate((u) => { qa.data.updates = u; qa.emit({ type: 'changed' }); }, updates);
  // Settled "update": the count changes with the data (current to none to current), and the region stays exactly as it was.
  await input.pressSequentially('update', { delay: 20 });
  await p.waitForFunction(() => window.__live.some((e) => e.kind === 'add'), null, { timeout: 3000 });
  const settled = await shownCount(p);
  assert.deepEqual((await log()).map((e) => [e.kind, e.text ?? null]), [['add', settled]]);
  await refresh(null);
  await p.waitForTimeout(300);
  const changed = await shownCount(p);
  assert.notEqual(changed, settled, 'the refresh really changed the count');
  await p.waitForTimeout(1500);
  await refresh({ state: 'current' });
  await p.waitForTimeout(1800);
  assert.deepEqual((await log()).map((e) => [e.kind, e.text ?? null]), [['add', settled]], 'no clear and no new speech after any refresh');
  assert.equal(await p.locator('#search-status').textContent(), settled);

  // Pending: the refresh updates the count that will be spoken and does not move the deadline.
  await input.press('Escape');
  await p.evaluate(() => { window.__live.length = 0; });
  await input.pressSequentially('update', { delay: 20 });
  await p.waitForTimeout(300);
  await refresh(null);
  await p.waitForTimeout(100);
  assert.equal(await shownCount(p), changed);
  await p.waitForFunction(() => window.__live.some((e) => e.kind === 'add'), null, { timeout: 3000 });
  await p.waitForTimeout(1500);
  const adds = (await log()).filter((e) => e.kind === 'add');
  assert.equal(adds.length, 1);
  assert.equal(adds[0].text, changed, 'the updated count is spoken');
  assert.ok(adds[0].after >= 880 && adds[0].after <= 1200, `the deadline stayed at the last input (${adds[0].after} ms)`);
});

test('Headings are lighter on standard-density screens and unchanged on Retina', async (t) => {
  const weights = async (deviceScaleFactor) => {
    const st = await page(t, 'settings', settings({ routes: routes({ saved: { claude: 'setup' } }), default: 'claude' }), { deviceScaleFactor, pane: true });
    const w = {};
    for (const [key, sel] of [['pageTitle', '.page-title'], ['tab', '.tabs button[aria-selected="true"]'], ['tabIdle', '.tabs button:not([aria-selected="true"])'], ['segHead', '.seg-head']]) {
      w[key] = await st.locator(sel).first().evaluate(el => getComputedStyle(el).fontWeight);
    }
    w.strong = await st.evaluate(() => { const el = document.createElement('strong'); document.body.append(el); const v = getComputedStyle(el).fontWeight; el.remove(); return v; });
    const ap = await page(t, 'app', { account, routes: routes() }, { deviceScaleFactor });
    w.callTitle = await ap.evaluate(() => { const el = document.createElement('h1'); el.className = 'call-title'; document.body.append(el); const v = getComputedStyle(el).fontWeight; el.remove(); return v; });
    await st.evaluate(() => window.showTab('account'));
    w.footTab = await st.locator('#tabbtn-account').evaluate(el => getComputedStyle(el).fontWeight);
    const loading = await page(t, 'app', { account, routes: routes() }, { deviceScaleFactor });
    await loading.evaluate(() => { qa.reply = m => m.type === 'load' && new Promise(() => {}); qa.emit({ type: 'open', view: 'settings', tab: 'account', rows: { credits: true, updates: true } }); });
    await loading.waitForSelector('.settings-loading .nav-foot > strong');
    w.footShell = await loading.locator('.settings-loading .nav-foot > strong').evaluate(el => getComputedStyle(el).fontWeight);
    w.appStrong = await ap.evaluate(() => { const el = document.createElement('strong'); document.body.append(el); const v = getComputedStyle(el).fontWeight; el.remove(); return v; });
    return w;
  };
  const std = await weights(1);
  const retina = await weights(2);
  assert.deepEqual(retina, { pageTitle: '700', tab: '680', tabIdle: '550', segHead: '700', strong: '700', footTab: '680', footShell: '680', callTitle: '730', appStrong: '700' });
  assert.deepEqual(std, { pageTitle: '620', tab: '610', tabIdle: '520', segHead: '620', strong: '700', footTab: '610', footShell: '610', callTitle: '670', appStrong: '630' });
});

test('Settings search filters across sections, reveals Advanced rows flat, highlights matches, supports keyboard clearing and keeps shell parity', async (t) => {
  const base = { ...settings({ routes: routes({ saved: { claude: 'setup' } }), default: 'claude' }), platform: 'darwin', version: '2.1.1', updates: { state: 'current' } };
  const app = await page(t, 'app', base);
  const p = await page(t, 'settings', base, { pane: true });
  const width = await app.locator('#content').evaluate(e => e.clientWidth);
  await p.setViewportSize({ width, height: 820 });
  const rows = { login: true, credits: true, updates: true, summary: true, summaryChoice: true, promptHeight: 94 };
  await app.evaluate(r => qa.emit({ type: 'open', view: 'settings', tab: 'general', rows: r }), rows);
  await delayedSettings(p, rows, 'general');
  const box = (target, sel) => target.locator(sel).evaluate(el => {
    const baseRect = document.getElementById('content')?.getBoundingClientRect() || { left: 0, top: 0 };
    const r = el.getBoundingClientRect();
    return [Math.round(r.left - baseRect.left), Math.round(r.top - baseRect.top), Math.round(r.width), Math.round(r.height)];
  });
  assert.deepEqual(await box(p, '.search-box'), await box(app, '.settings-loading .search-box'), 'search box shell parity');
  await fillSettings(p);
  assert.deepEqual(await box(p, '.search-box'), await box(app, '.settings-loading .search-box'), 'search box filled parity');

  await p.keyboard.press('Meta+f');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'settings-search');
  await p.keyboard.type('silence');
  assert.equal(await p.evaluate(() => document.body.classList.contains('searching')), true);
  assert.equal(await p.locator('#search-heading').textContent(), 'Results for “silence”');
  assert.equal(await p.locator('#quiet-stop').isVisible(), true, 'Advanced row revealed in search');
  assert.equal(await p.locator('#recording-advanced-btn').isVisible(), false, 'Advanced trigger hidden during search');
  assert.equal(await p.locator('#recording-advanced .adv-inner').evaluate(el => getComputedStyle(el).borderLeftWidth), '0px');
  assert.equal(await p.locator('#tab-recording mark.hl').textContent(), 'silence');
  assert.equal(await p.locator('#tabbtn-recording').evaluate(el => el.classList.contains('dim')), false);
  assert.equal(await p.locator('#tabbtn-general').evaluate(el => el.classList.contains('dim')), true);
  await p.selectOption('#quiet-stop', '5');
  assert.deepEqual(await p.evaluate(() => qa.sent.filter(m => m.type === 'save').at(-1)?.patch), { quiet_stop_minutes: 5 }, 'search results remain live and save');
  assert.equal(await p.locator('#quiet-stop').isVisible(), true, 're-apply preserves search results');

  await p.locator('#settings-search').fill('zzzz');
  assert.equal(await p.locator('#search-empty').isVisible(), true);
  assert.equal(await p.locator('#search-empty-title').textContent(), 'No settings match “zzzz”');
  assert.equal(await p.locator('#search-heading').textContent(), 'Search');
  await p.locator('#settings-search').focus();
  await p.keyboard.press('Tab');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'settings-search-clear');
  await p.keyboard.press('Tab');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'tabbtn-general');
  await p.keyboard.press('Tab');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'search-empty-clear');
  await p.keyboard.press('Enter');
  assert.equal(await p.evaluate(() => document.body.classList.contains('searching')), false);
  assert.equal(await p.evaluate(() => document.activeElement.id), 'settings-search');
  assert.equal(await p.locator('#tab-general').isVisible(), true);

  await p.locator('#settings-search').fill('zzzz');
  await p.locator('#search-empty-clear').focus();
  await p.keyboard.press('Escape');
  assert.equal(await p.evaluate(() => document.body.classList.contains('searching')), false);
  assert.equal(await p.evaluate(() => document.activeElement.id), 'settings-search');

  await p.locator('#settings-search').fill('claude');
  await p.locator('#tabbtn-appearance').click();
  assert.equal(await p.evaluate(() => document.body.classList.contains('searching')), false);
  assert.equal(await p.locator('#settings-search').inputValue(), '');
  assert.equal(await p.locator('#tab-appearance').isVisible(), true);

  await p.evaluate(() => { delete qa.reply; qa.data.account = { signedIn: false }; qa.emit({ type: 'changed' }); });
  await p.waitForFunction(() => document.getElementById('ask-default').hidden);
  await p.locator('#settings-search').fill('other apps');
  assert.equal(await p.locator('#search-empty').isVisible(), true, 'signed-out hidden Advanced row is excluded');
  await p.keyboard.press('Escape');

  const linux = await page(t, 'settings', { ...base, platform: 'linux' }, { pane: true });
  await linux.setViewportSize({ width, height: 820 });
  await linux.evaluate(r => qa.emit({ type: 'show', rows: r }), rows);
  await linux.waitForFunction(() => document.body.getAttribute('aria-busy') === 'false');
  await linux.locator('#settings-search').fill('video quality');
  assert.equal(await linux.locator('#search-empty').isVisible(), true, 'Linux hidden Video quality row is excluded');
  await linux.locator('#settings-search').fill('capture');
  assert.equal(await linux.locator('#screen-audio').isVisible(), true, 'Linux read-only Capture row matches');
  assert.equal(await linux.locator('#screen-row').isVisible(), false);
});

test('Settings separates short names from explanations and live values', async t => {
  const s = await page(t, 'settings', settings({ routes: routes({ saved: { claude: 'setup' } }), default: 'claude' }));
  for (const id of ['account', 'version']) {
    assert.equal(await s.locator('#' + id).evaluate(node => node.parentNode.matches('.value') && !node.closest('label')), true, id);
  }
  for (const [id, text] of Object.entries({
    dnd: 'Do not disturb', 'call-action': 'In Zoom, Meet, Teams or Slack huddles',
    review: 'Opens in Call.md', 'coach-prompt': 'Uses a little VideoDB credit',
    notice: 'A reminder to tell people, with Copy', 'open-during': 'A chat follows the call, a few minutes in',
  })) {
    const info = s.locator('label[for="' + id + '"] + .info');
    assert.equal(await info.getAttribute('aria-label'), text);
    assert.equal(await info.getAttribute('data-tip'), text);
  }
  for (const info of await s.locator('button.info').all()) {
    assert.equal(await info.evaluate(b => b.closest('label, h2, [role="switch"]') === null), true);
    assert.equal(await info.getAttribute('aria-label'), await info.getAttribute('data-tip'));
    const label = info.locator('..').locator('label[for]');
    if (await label.count()) {
      const control = s.locator('#' + await label.getAttribute('for'));
      assert.equal(await s.getByLabel(await label.textContent(), { exact: true }).and(control).count(), 1);
    }
  }
  assert.equal(await s.locator('#keys-note').isHidden(), true);
  await s.evaluate(() => { window.qa.data.settings.dnd_until = Date.now() + 3600000; window.qa.emit({ type: 'changed' }); });
  await s.waitForFunction(() => document.querySelector('#dnd').value === 'hour');
  assert.match(await s.locator('#dnd option:checked').textContent(), /^Until /);
  const labels = await s.locator('.row label').evaluateAll(nodes => nodes.map(n => n.innerText.trim()));
  assert.deepEqual(labels.filter(name => name.endsWith('…') || name.split(/\s+/).length > 4), []);
  await s.locator('#tabbtn-ai').click();
  assert.ok(await s.locator('label[for="summary"] + #summary-info').isVisible());
  assert.equal(await s.getByRole('switch', { name: 'Summary after each call', exact: true }).count(), 1);
  await s.locator('#tabbtn-shortcuts').click();
  for (const role of ['heading', 'group']) {
    assert.equal(await s.getByRole(role, { name: 'Shortcuts', exact: true }).count(), 1, role);
  }
  assert.equal(await s.locator('#shortcuts-head + .info').getAttribute('aria-label'), 'They work from any app.');
});

test('mixed-script summary and transcript keep their line height and use the bundled Devanagari weights offline', async t => {
  const p = await page(t, 'app', { account, routes: routes() });
  const samples = await p.evaluate(async () => {
    const results = [];
    const summary = document.createElement('section');
    summary.className = 'tab-content';
    document.body.append(summary);
    for (const weight of [400, 500, 700]) {
      for (const cls of ['outcome', 'bub']) {
        const row = document.createElement('p');
        row.className = cls;
        row.style.fontWeight = weight;
        row.style.width = 'max-content';
        row.textContent = 'English';
        summary.append(row);
        const css = getComputedStyle(row);
        const font = weight + ' ' + css.fontSize + ' ' + css.fontFamily;
        await document.fonts.load(font, row.textContent);
        const height = row.offsetHeight;
        row.textContent = 'UI समीक्षा कि की कु कृ क् ड्राफ़्ट शुक्रवार ₹45,000';
        const faces = await document.fonts.load(font, row.textContent);
        results.push({ same: height === row.offsetHeight, line: css.lineHeight,
          devanagari: faces.some(f => f.family.includes('Call.md Devanagari') && f.status === 'loaded' && f.weight === '400 700') });
      }
    }
    return results;
  });
  assert.deepEqual(samples.map(r => r.line), ['26px', '20px', '26px', '20px', '26px', '20px']);
  for (const sample of samples) assert.ok(sample.same && sample.devanagari, JSON.stringify(sample));
});

test('transcript row hit boxes land on whole DIP and own whole-DIP and half-DIP boundaries at 1x and 2x', async (t) => {
  for (const deviceScaleFactor of [1, 2]) {
    const p = await page(t, 'app', { account, routes: routes() }, { deviceScaleFactor });
    await p.setViewportSize({ width: 1220, height: 780 });
    await p.route('https://player.videodb.io/**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>player</title>' }));
    await p.evaluate(() => {
      window.qa.reply = (m) => m.type === 'call' ? {
        id: m.id, title: 'Weekly sync', app: 'Zoom', startedAt: 1765270800000, durationSec: 60,
        embed: 'https://player.videodb.io/embed?v=fixture123', embedHosts: ['player.videodb.io'],
        recording: { status: 'ready', playerUrl: 'https://player.videodb.io/watch?v=fixture123' },
        segments: [
          { src: 'me', start: 0.5, text: 'Let’s ship the small version.' },
          { src: 'them', name: 'Taylor', start: 2, text: 'Agreed.' },
          { src: 'them', name: 'Taylor', start: 3.1, text: 'Finance can review the deck tomorrow morning.' },
          { src: 'them', name: 'Taylor', start: 4.2, text: 'Then we book the launch check for Friday.' },
        ],
      } : null;
    });
    await open(p, 'first');
    await p.locator('#tab-Transcript').click();
    await p.waitForFunction(() => document.querySelectorAll('#transcript-lines .bub').length === 4 && !document.getElementById('tab-content')?.style.viewTransitionName);
    const rows = await p.evaluate(() => [...document.querySelectorAll('#transcript-lines .bub')].map((row) => {
      const turn = row.closest('.turn');
      const turnRows = [...turn.querySelectorAll('.bub')];
      const idx = turnRows.indexOf(row);
      const isFirst = idx === 0, isLast = idx === turnRows.length - 1;
      const r = row.getBoundingClientRect();
      const hitTop = isFirst ? r.top - 3 : r.top;
      const hitBottom = isLast ? r.bottom + 8 : r.bottom;
      const x = r.left + 24;
      const owns = (y) => { const target = document.elementFromPoint(x, y); return Boolean(target && (target === row || row.contains(target))); };
      const who = turn.querySelector('.who');
      const whoTime = who.querySelector('.t');
      const whoClear = isFirst ? (() => {
        const wr = who.getBoundingClientRect(), tr = whoTime.getBoundingClientRect();
        const whoHit = document.elementFromPoint(wr.left + 4, wr.bottom - 0.5);
        const timeHit = document.elementFromPoint(tr.left + tr.width / 2, tr.bottom - 0.5);
        return wr.bottom <= hitTop + 0.05 && Boolean(whoHit && !whoHit.closest('.bub')) && Boolean(timeHit && timeHit.closest('.t') === whoTime);
      })() : true;
      return {
        at: Number(row.dataset.at),
        turnIndex: [...document.querySelectorAll('#transcript-lines .turn')].indexOf(turn),
        x, top: r.top, bottom: r.bottom, visibleHeight: r.height,
        hitTop, hitBottom, hitHeight: hitBottom - hitTop,
        intEdges: Number.isInteger(r.top) && Number.isInteger(r.bottom) && Number.isInteger(hitTop) && Number.isInteger(hitBottom),
        aboveWhole: owns(hitTop - 1),
        aboveHalf: owns(hitTop - 0.5),
        topWhole: owns(hitTop),
        topHalf: owns(hitTop + 0.5),
        mid: owns((hitTop + hitBottom) / 2),
        bottomWhole: owns(hitBottom - 1),
        bottomHalf: owns(hitBottom - 0.5),
        belowWhole: owns(hitBottom),
        belowHalf: owns(hitBottom + 0.5),
        whoClear,
      };
    }));
    assert.equal(rows.length, 4, `dpr=${deviceScaleFactor}`);
    const taylorRows = rows.filter((r) => r.turnIndex === 1);
    assert.equal(taylorRows.length, 3, `dpr=${deviceScaleFactor}`);
    for (let i = 0; i < taylorRows.length; i++) {
      assert.equal(taylorRows[i].visibleHeight, 26, `dpr=${deviceScaleFactor} row ${i} visible height`);
      if (i > 0) assert.equal(taylorRows[i].top - taylorRows[i - 1].top, 26, `dpr=${deviceScaleFactor} same-speaker pitch`);
    }
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      assert.ok(row.hitHeight >= 24, `dpr=${deviceScaleFactor} row ${i} hit height: ${JSON.stringify(row)}`);
      assert.deepEqual(
        {
          intEdges: row.intEdges,
          aboveWhole: row.aboveWhole,
          aboveHalf: row.aboveHalf,
          topWhole: row.topWhole,
          topHalf: row.topHalf,
          mid: row.mid,
          bottomWhole: row.bottomWhole,
          bottomHalf: row.bottomHalf,
          belowWhole: row.belowWhole,
          belowHalf: row.belowHalf,
          whoClear: row.whoClear,
        },
        {
          intEdges: true,
          aboveWhole: false,
          aboveHalf: false,
          topWhole: true,
          topHalf: true,
          mid: true,
          bottomWhole: true,
          bottomHalf: true,
          belowWhole: false,
          belowHalf: false,
          whoClear: true,
        },
        `dpr=${deviceScaleFactor} row ${i} ownership: ${JSON.stringify(row)}`,
      );
      if (i > 0) assert.ok(rows[i - 1].hitBottom <= row.hitTop, `dpr=${deviceScaleFactor} overlap between rows ${i - 1} and ${i}`);
      for (const y of [row.hitTop, row.hitTop + 0.5, row.hitBottom - 1, row.hitBottom - 0.5]) {
        const before = await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'seek').length);
        await p.mouse.click(row.x, y);
        await p.waitForFunction((n) => window.qa.sent.filter((m) => m.type === 'seek').length === n + 1, before);
        const last = await p.evaluate(() => window.qa.sent.findLast((m) => m.type === 'seek'));
        assert.equal(last.at, row.at, `dpr=${deviceScaleFactor} click at y=${y} for row ${row.at}s sought to ${last.at}s`);
      }
    }
  }
});

test('collapsing Advanced makes its drawer inert immediately during the transition', async (t) => {
  const p = await page(t, 'settings', settings({ routes: routes({ saved: { claude: 'setup' } }), default: 'claude' }), { reducedMotion: 'no-preference' });
  await p.evaluate(() => window.showTab('recording'));
  const recBtn = p.locator('#recording-advanced-btn');
  const recDrawer = p.locator('#recording-advanced-drawer');
  assert.equal(await recDrawer.evaluate(el => el.inert), true);
  await recBtn.click();
  assert.equal(await recBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(await recDrawer.evaluate(el => el.inert), false);
  await recBtn.focus();
  await p.keyboard.press('Tab');
  assert.equal(await p.evaluate(() => document.activeElement?.id), 'quiet-stop-info');
  await recBtn.click();
  assert.equal(await recBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(await recDrawer.evaluate(el => el.inert), true);
  assert.equal(await recDrawer.evaluate(el => getComputedStyle(el).visibility), 'visible');
  await recBtn.focus();
  await p.keyboard.press('Tab');
  assert.equal(await p.evaluate(() => document.getElementById('recording-advanced-drawer').contains(document.activeElement)), false);

  await p.evaluate(() => window.showTab('ai'));
  const aiBtn = p.locator('#ai-advanced-btn');
  const aiDrawer = p.locator('#ai-advanced-drawer');
  assert.equal(await aiDrawer.evaluate(el => el.inert), true);
  await aiBtn.click();
  assert.equal(await aiBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(await aiDrawer.evaluate(el => el.inert), false);
  await aiBtn.focus();
  await p.keyboard.press('Tab');
  assert.equal(await p.evaluate(() => document.activeElement?.id), 'ask-copy');
  await aiBtn.click();
  assert.equal(await aiBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(await aiDrawer.evaluate(el => el.inert), true);
  assert.equal(await aiDrawer.evaluate(el => getComputedStyle(el).visibility), 'visible');
  await aiBtn.focus();
  await p.keyboard.press('Tab');
  assert.equal(await p.evaluate(() => document.getElementById('ai-advanced-drawer').contains(document.activeElement)), false);
});
