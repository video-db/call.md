// Headless renderer checks. No Electron, installed agents, credentials or network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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

async function page(t, surface, data) {
  const p = await browser.newPage({ offline: true, reducedMotion: 'reduce', serviceWorkers: 'block' });
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  p.on('pageerror', (e) => errors.push(e.message));
  await p.route(/^https?:/, (route) => { errors.push('unexpected network request'); return route.abort(); });
  await p.addInitScript((data) => {
    const handlers = [];
    const qa = window.qa = { data, sent: [], emit: (m) => handlers.forEach((fn) => fn(m)) };
    window.callmd = {
      on: (_, fn) => handlers.push(fn),
      send: (_, m) => qa.sent.push(m),
      async invoke(channel, m) {
        qa.sent.push(m);
        if (qa.reply) {
          const result = qa.reply(m);
          if (result) return result;
        }
        if (channel === 'settings' || m.type === 'state') return qa.data;
        if (m.type === 'call') return { id: m.id, title: 'Example', durationSec: 60 };
        if (m.type === 'ask-here') return qa.agreed ? { ok: true, token: 'one' } : { needsConsent: true, agent: 'codex' };
        if (m.type === 'answer-here-consent') qa.agreed = true;
        return { ok: true };
      },
    };
  }, data);
  await p.goto(new URL('../recorder/ui/' + surface + '.html', import.meta.url).href);
  if (surface === 'settings') await p.evaluate(() => window.showTab('assistants'));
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
  await p.locator('#ask-toggle').click();
};
const question = async (p) => {
  await p.locator('#ask-here').fill('Example question');
  await p.locator('#ask-here').press('Enter');
};
const asks = (p) => p.evaluate(() => window.qa.sent.filter((m) => ['ask-here', 'answer-here-consent'].includes(m.type)));
const call = async (t) => {
  const p = await page(t, 'app', { account, routes: routes(), answerHere: { on: true } });
  await open(p, 'first');
  await p.locator('#ask-here-toggle').click();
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

test('Escape dismisses the field and consent without leaving the call', async (t) => {
  const p = await call(t);
  await question(p);
  await p.locator('#ask-here').press('Escape');
  assert.equal(await p.evaluate(() => window.callmdSelectedCall()), 'first');
  assert.equal(await p.locator('#ask-here-consent').isHidden(), true);
  assert.equal(await p.locator('#ask-here-form').isHidden(), true);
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
  await p.locator('#ask-here-toggle').click();
  await question(p);
  assert.equal((await asks(p)).at(-1).id, 'second');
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
  assert.equal(await p.locator('#ask-heading').innerText(), 'Ask about this call');
  await p.locator('#ask-input').fill('Which dates?');
  await p.locator('#ask-input').press('Enter');
  assert.deepEqual(await p.evaluate(() => window.qa.sent.filter((m) => m.type === 'ask').at(-1)), { type: 'ask', id: 'first', assistant: null, question: 'Which dates?' });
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
  const s = await page(t, 'settings', data);
  const cases = [
    ['darwin', 'signed-out', 'signin', 'Sign in to'],
    ['linux', 'needs-update', 'update', 'Update'],
    ['win32', 'not-found', 'install', 'Install'],
  ];
  for (const [platform, state, fix, words] of cases) {
    for (const signedIn of [false, true]) {
      await s.evaluate(({ platform, state, fix, signedIn }) => {
        const qa = window.qa;
        qa.data.platform = platform;
        qa.data.account.signedIn = signedIn;
        qa.data.assistants.codex = { state, fix };
        qa.data.answerHere.ready = false;
        qa.emit({ type: 'changed' });
      }, { platform, state, fix, signedIn });
      assert.equal(await s.locator('#tab-assistants .info:not(#summary-info)').count(), 0, 'one ⓘ only, the summary fallback');
      assert.equal(await s.locator('#ask-default').isVisible(), signedIn);
      assert.equal(await s.locator('#ask-signed-out').isVisible(), !signedIn);
      assert.doesNotMatch(await s.locator('#tab-assistants').innerText(), /;|undefined|null/);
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

test('closing the field before the first reply prevents a late consent request', async (t) => {
  const p = await call(t);
  await p.evaluate(() => {
    window.qa.reply = (m) => m.type === 'ask-here' && new Promise((resolve) => {
      window.qa.finish = () => resolve({ needsConsent: true, agent: 'codex' });
    });
  });
  await question(p);
  await p.locator('#ask-here-toggle').click();
  await p.evaluate(() => window.qa.finish());
  await p.locator('#ask-here-toggle').click();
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
  assert.equal(await p.locator('#ask-here').isDisabled(), true);
  await p.evaluate(() => window.qa.emit({ type: 'state', state: window.qa.data }));
  assert.equal(await p.locator('#ask-here').isDisabled(), false);
});

test('Open during each call requires a chosen, set-up assistant and names it', async (t) => {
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
    assert.equal(await s.locator('#tab-assistants .info:not(#summary-info)').count(), 0, 'one ⓘ only, the summary fallback');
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
  assert.deepEqual(await buttons.allTextContents(), ['Claude', 'ChatGPT']);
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
  for (const label of ['Ask Claude about the last call', 'Connect ChatGPT', 'Claude is recommended']) {
    const b = p.getByRole('menuitem', { name: label, exact: true });
    assert.equal(await b.getAttribute('data-tip'), label);
    await b.hover();
    await p.waitForFunction((label) => document.querySelector('#tip.show #tip-text')?.textContent === label, label);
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
  assert.equal(await p.locator('#ask-here-toggle').innerText(), 'Answer here with Claude Code');
  await p.locator('#ask-here-toggle').click();
  assert.equal(await p.locator('#ask-here').getAttribute('placeholder'), 'Ask Claude Code about this call');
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
const FOUND = { engine: CLAUDE, updatedAt: AT, result: 'ok', count: 3, preview: PREVIEW, calendar_account: 'lalit@gmail.example' };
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
  return page(t, 'settings', card(settings({ routes: routes() }), { meetings: {
    selected: CLAUDE, engines: [EA(CLAUDE)], missing: [MISSING[0]], ...over,
  } }));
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
  assert.equal(await s.locator('#meetings-setup').isHidden(), true);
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
  assert.match(await s.locator('#meetings-card').innerText(), /lalit@gmail\.example's calendar\s*Updated 10:42 · 3 meetings · via Claude Code \(alex@example\.com\)\s*Set up again/);
  assert.equal(await meetingSwitch(s).isChecked(), true);
  await shot(s, '04-section-after', s.locator('#meetings-card'));
  await s.locator('#meetings-setup').click();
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
  const status = await s.locator('#meetings-updated').innerText();
  assert.equal(status, 'Calendar account changed');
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

test('Open calls in shows VideoDB while keeping the browser preference', async t => {
  const p = await page(t, 'settings', settings({ routes: [], default: null }));
  await p.evaluate(() => window.showTab('general'));
  assert.deepEqual(await p.locator('#open-calls button').allTextContents(), ['VideoDB', 'Call.md app']);
  assert.equal(await p.locator('#open-calls [aria-pressed=true]').getAttribute('data-v'), 'browser');
});

test('Saved, Watch and page actions keep the selected call id, and Cancel leaves the page up', async t => {
  const p = await page(t, 'widget', {});
  const meeting = '2026-10-30-1030-weekly-sync';
  await p.evaluate(() => qa.emit({ type: 'state', state: { status: 'idle', visible: true, signedIn: true, options: {} } }));
  for (const [id, label] of [['open-review', 'Open'], ['open-review', 'Watch'], ['copy-page', 'Copy link'], ['take-down', 'Cancel'], ['take-down', 'Take down']]) {
    await p.evaluate(({ id, label, meeting }) => {
      qa.sent = [];
      qa.emit({ type: 'flash', flash: {
        kind: label === 'Open' ? 'saved' : 'hint', tag: 'Call', text: 'Weekly sync', meeting,
        actions: [{ id, label: id === 'take-down' ? 'Take down' : label, quiet: true }],
      } });
    }, { id, label, meeting });
    if (label === 'Cancel') {
      await p.hover('#msg');
      await p.getByRole('button', { name: 'Cancel', exact: true }).click();
    } else await p.locator('#msg-actions button').click();
    const sent = await p.evaluate(() => qa.sent.filter(m => m.type === 'open-review' || m.type === 'page-action'));
    const wanted = id === 'open-review' ? { type: id, meeting } : { type: 'page-action', id, meeting };
    assert.deepEqual(sent, label === 'Cancel' ? [] : [wanted]);
  }
});

test('the live transcript comes back with the full bar after the pill: Expand, the shortcut, and again', async (t) => {
  const p = await page(t, 'widget', {});
  const size = (s) => p.locator(`#bar[data-size="${s}"]`).waitFor({ timeout: 6000 });
  await p.evaluate(() => {
    const base = { visible: true, signedIn: true, captions: true, transcript: true, options: {} };
    window.qa.emit({ type: 'state', state: { ...base, status: 'idle' } });
    window.qa.emit({ type: 'state', state: { ...base, status: 'recording', minimised: true, elapsedMs: 0, running: true } });
  });
  await size('small');
  await p.locator('#tx').waitFor({ state: 'hidden' }); // the pill hides it, after its short fade
  await p.locator('#expand').click();
  await size('peek');
  await p.locator('#tx').waitFor({ state: 'visible' });
  await p.evaluate(() => window.qa.emit({ type: 'toggle-minimise' })); // from the peek: the full bar
  await size('full');
  await p.locator('#tx').waitFor({ state: 'visible' }); // full again, without the coach button
  await p.evaluate(() => window.qa.emit({ type: 'toggle-minimise' }));
  await size('small');
  await p.locator('#tx').waitFor({ state: 'hidden' });
  await p.evaluate(() => window.qa.emit({ type: 'toggle-minimise' }));
  await size('full');
  await p.locator('#tx').waitFor({ state: 'visible' });
});

test('the pill moves the live transcript to its own window, and back with the full bar; with it off, nothing pops', async (t) => {
  for (const captions of [true, false]) {
    const p = await page(t, 'widget', {});
    const size = (s) => p.locator(`#bar[data-size="${s}"]`).waitFor({ timeout: 6000 });
    const pops = () => p.evaluate(() => window.qa.sent.filter((m) => m.type === 'pill-tx').map((m) => m.small));
    await p.evaluate((captions) => {
      const base = { visible: true, signedIn: true, captions, transcript: true, options: {} };
      window.qa.emit({ type: 'state', state: { ...base, status: 'idle' } });
      window.qa.emit({ type: 'state', state: { ...base, status: 'recording', minimised: true, elapsedMs: 0, running: true } });
    }, captions);
    await size('small');
    assert.deepEqual(await pops(), [true], 'the pill asks for the popped window (main.js pops it only with the transcript on)');
    await p.locator('#expand').click();
    await size('peek');
    assert.deepEqual(await pops(), [true], 'a peek leaves the popped window alone');
    await p.evaluate(() => window.qa.emit({ type: 'toggle-minimise' }));
    await size('full');
    assert.deepEqual(await pops(), [true, false], 'the full bar takes it back');
    await p.close();
  }
});

test('the reader keeps the focused transcript line in place when the summary arrives', async (t) => {
  const p = await page(t, 'app', { account });
  await p.evaluate(() => {
    const model = qa.model = {
      title: '<b>Call</b>', durationSec: 120, summaryData: { status: 'pending' },
      segments: Array.from({ length: 60 }, (_, i) => ({ src: 'me', start: i * 2, end: i * 2 + 1, text: 'Example' })),
      coach: { strengths: [{ at: 4, point: 'A clear outcome.' }], improvements: [{ point: 'Confirm the next step.' }] },
    };
    qa.reply = m => m.type === 'call' && model;
    qa.emit({ type: 'open', id: 'first' });
  });
  await p.locator('#call-summary .processing').waitFor();
  assert.equal(await p.locator('.call-title b').count(), 0);
  assert.ok(await p.locator('#ask-box').isHidden());
  await p.locator('#coach summary').click();
  assert.deepEqual(await p.locator('#coach h3:visible').allTextContents(), ['What went well', 'For your next call']);
  const line = p.locator('#transcript-lines .bub').nth(24);
  await line.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await line.focus();
  await p.keyboard.press('Tab');
  const focused = p.locator('#transcript-lines .bub:focus-visible');
  await p.waitForFunction(() => getComputedStyle(document.querySelector('.bub:focus-visible .at')).opacity === '1');
  assert.match(await focused.getAttribute('aria-label'), /0:50, You: Example/);
  const top = (await focused.boundingBox()).y;
  await p.evaluate(() => {
    qa.model.summaryData = { status: 'ready', summary: { overview: [{ text: 'Outcome' }], actionItems: [{ text: 'Next step' }] } };
    qa.emit({ type: 'refresh' });
  });
  await p.getByRole('checkbox', { name: 'Done: Next step' }).waitFor();
  assert.ok(Math.abs((await focused.boundingBox()).y - top) < 1);
  assert.equal(await p.locator('#coach .ctip:visible').count(), 2);
  assert.equal(await p.locator('#call-body').evaluate(el => getComputedStyle(el).overflowY), 'visible');
});

test('the reader explains a missing summary and only requests another on an explicit click', async t => {
  const p = await page(t, 'app', { account });
  for (const [status, detail, reason] of [
    ['failed', { message: 'The connection closed.' }, 'The connection closed.'],
    ['failed', { reason: 'interrupted' }, 'Call.md closed before the summary finished.'],
    ['pending', {}, 'The summary is taking longer than expected.'],
  ]) {
    await p.evaluate(({ status, detail }) => {
      qa.sent = [];
      qa.reply = m => m.type === 'call' && { title: 'Call', summaryData: { status, ...detail }, summaryTimedOut: status === 'pending' };
      qa.emit({ type: 'open', id: 'example' });
    }, { status, detail });
    await p.getByText(reason, { exact: true }).waitFor();
    const retries = () => p.evaluate(() => qa.sent.filter(m => m.type === 'retry-summary'));
    assert.deepEqual(await retries(), []);
    await p.getByRole('button', { name: 'Try again' }).click();
    assert.deepEqual(await retries(), [{ type: 'retry-summary', id: 'example' }]);
  }
});

async function openRecording(t, video) {
  const p = await page(t, 'app', { account });
  await p.route('https://player.videodb.io/**', route => route.fulfill({ contentType: 'text/html', body: '<video></video>' }));
  await p.evaluate(video => {
    qa.model = {
      title: 'Example', durationSec: 60, video, embedHosts: ['player.videodb.io'],
      embed: 'https://player.videodb.io/embed?v=abcd', recording: { status: 'ready', playerUrl: 'https://player.videodb.io/watch?v=abcd' },
      segments: [{ start: 4, text: 'Example' }], pins: [{ at: 4, text: 'Moment' }],
      summaryData: { status: 'ready', summary: { overview: [{ text: 'Outcome', at: 4 }] } },
    };
    qa.reply = m => {
      if (m.type === 'call') return qa.model;
      if (m.type === 'watch-playback') return { ok: Boolean(qa.attached) };
      if (m.type === 'toggle-playback') return { ok: false };
    };
    qa.emit({ type: 'open', id: 'example' });
  }, video);
  await p.waitForFunction(() => qa.sent.some(m => m.type === 'watch-playback'));
  await p.getByText('Loading recording').waitFor();
  return p;
}

test('the reader waits for media, expands the same frame, follows playback and scrubs', async t => {
  const p = await openRecording(t, true);
  await p.evaluate(() => { qa.attached = true; });
  await p.locator('.thumbnail').click();
  await p.locator('.expand[aria-expanded=true]').waitFor();
  await p.locator('#player-slot').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const frame = p.frame({ url: /player\.videodb\.io/ });
  assert.equal(await p.locator('.expand').getAttribute('aria-expanded'), 'true');
  await p.locator('.expand').click();
  await p.locator('.expand[aria-expanded=false]').waitFor();
  assert.equal(await p.locator('.expand').getAttribute('aria-expanded'), 'false');
  assert.equal(frame, p.frame({ url: /player\.videodb\.io/ }));
  await frame.evaluate(() => parent.postMessage({ type: 'playback', paused: false, position: 12 }, '*'));
  await p.getByRole('button', { name: 'Pause recording' }).waitFor();
  const slider = p.getByRole('slider');
  assert.equal(await slider.inputValue(), '12');
  await slider.press('ArrowRight');
  assert.equal(await p.evaluate(() => qa.sent.find(m => m.type === 'seek').at), 12.1);
});

test('the reader offers an external player without dead seeks on attachment and playback errors', async t => {
  for (const attached of [false, true]) {
    const p = await openRecording(t, false);
    if (attached) {
      await p.evaluate(() => { qa.attached = true; });
      await p.getByRole('button', { name: 'Play recording' }).click();
    } else {
      await p.clock.install();
      await p.evaluate(() => qa.emit({ type: 'open', id: 'example' }));
      await p.waitForFunction(() => qa.sent.filter(m => m.type === 'watch-playback').length >= 2);
      await p.clock.fastForward(8500);
    }
    await p.getByRole('button', { name: 'Open recording' }).click();
    assert.ok(await p.evaluate(() => qa.sent.some(m => m.type === 'open-player')));
    assert.equal(await p.locator('iframe, .listen, button.bub, button.pin-row, button.time-chip').count(), 0);
    assert.equal(await p.locator('.bub, .pin-row, .time-chip').count(), 3);
    await p.close();
  }
});

test('the reader batches turns and keeps the search field and selection during speaker updates', async t => {
  const p = await page(t, 'app', { account });
  await p.evaluate(() => {
    qa.model = { title: 'Call', segments: Array.from({ length: 5000 }, (_, i) => ({
      text: 'Line ' + i, start: i, name: 'Speaker A',
    })) };
    qa.reply = m => m.type === 'call' && qa.model;
    qa.emit({ type: 'open', id: 'example' });
  });
  const rows = p.locator('#transcript-lines .bub');
  await rows.first().waitFor();
  const firstBatch = await rows.count();
  assert.ok(firstBatch > 0 && firstBatch < 200);
  await rows.last().scrollIntoViewIfNeeded();
  await rows.nth(firstBatch).waitFor();
  assert.equal(await p.locator('.turn').count(), 1);
  await p.locator('.transcript-head button').click();
  const input = p.locator('#transcript-search');
  await input.fill('Line');
  assert.equal(await rows.count(), firstBatch);
  await input.fill('Line 4999');
  assert.equal(await rows.count(), 1);
  await input.evaluate(el => {
    qa.field = el;
    el.setSelectionRange(1, 5, 'backward');
    qa.model.segments[4999].name = 'Speaker B';
    qa.model.segments.push({ start: 5000, text: 'Line 4999 continued' });
    qa.emit({ type: 'refresh' });
  });
  await rows.nth(1).waitFor();
  assert.equal(await rows.first().locator('.who').textContent(), 'Speaker B');
  assert.deepEqual(await input.evaluate(el => [
    el === qa.field, el === document.activeElement, el.value, el.selectionStart, el.selectionEnd, el.selectionDirection,
  ]), [true, true, 'Line 4999', 1, 5, 'backward']);
  assert.equal(await p.locator('.transcript-head button').getAttribute('aria-expanded'), 'true');
});

test('the reader keeps the reading position across Ask and returns focus after More', async t => {
  const p = await page(t, 'app', { account });
  await p.evaluate(() => {
    qa.reply = m => m.type === 'call' && {
      title: 'Example', segments: Array.from({ length: 60 }, (_, i) => ({
        src: 'me', start: i, text: 'The support team will run the pilot and review the first results at the end of the week.',
      })),
    };
    qa.emit({ type: 'open', id: 'example' });
  });
  for (const width of [1280, 900]) {
    await p.setViewportSize({ width, height: 800 });
    const line = p.locator('.bub').nth(25);
    await line.evaluate(el => el.scrollIntoView({ block: 'start' }));
    const y = (await line.boundingBox()).y;
    await p.locator('#ask-toggle').click();
    assert.ok(Math.abs((await line.boundingBox()).y - y) < 1);
    assert.ok((await p.locator('#ask-input').boundingBox()).y > 0);
    await p.keyboard.press('Escape');
    assert.ok(Math.abs((await line.boundingBox()).y - y) < 1);
    await p.locator('#call-more').click();
    await p.keyboard.press('Escape');
    assert.ok(await p.locator('#call-more:focus').count());
  }
});

test('the reader distinguishes invited people from speakers on a listen-only call', async t => {
  const p = await page(t, 'app', { account });
  await p.evaluate(() => {
    qa.reply = m => m.type === 'call' && {
      title: 'Example', attendees: ['<b>Guest</b>'], people: [{ label: 'Speaker A', sec: 20 }],
      metrics: { heardSec: { me: 0, them: 20 } }, segments: [{ src: 'them', start: 0, text: 'Example' }],
    };
    qa.emit({ type: 'open', id: 'example' });
  });
  await p.locator('#people summary').click();
  assert.equal(await p.locator('.talk-list').textContent(), 'Speaker A 100%');
  assert.equal(await p.locator('.invitees').textContent(), 'Invited<b>Guest</b>');
  assert.equal(await p.locator('.invitees b').count(), 0);
  assert.doesNotMatch(await p.locator('#people').textContent(), /You/);
});

test('the reader keeps focus on the same transcript line when it becomes playable', async t => {
  const p = await openRecording(t, false);
  await p.evaluate(() => {
    qa.attached = true;
    Object.assign(qa.model.recording, { partial: true, lengthSec: 8 });
    qa.model.segments = [{ start: 4, end: 5, text: 'Recorded' }, { start: 30, end: 31, text: 'Transcript only' }];
    qa.model.pins.push({ at: 8, text: 'End' }, { at: 30, text: 'Later' });
    qa.model.coach = { strengths: [{ at: 30, point: 'Example' }] };
    qa.model.summaryData.summary.overview[0].at = 30;
    qa.emit({ type: 'refresh' });
  });
  const slider = p.getByRole('slider');
  await slider.waitFor();
  assert.equal(await slider.getAttribute('max'), '7.9');
  assert.equal(await p.locator('.listen .length').textContent(), '0:08');
  assert.deepEqual(await p.locator('.pin-mark').evaluateAll(marks => marks.map(m => m.style.left)), ['50%']);
  assert.equal(await p.locator('.bars i').nth(72).evaluate(bar => bar.style.height), '18px');
  assert.equal(await p.locator('button.pin-row').count(), 1);
  assert.equal(await p.locator('button.time-chip, button.ctip').count(), 0);
  assert.equal(await p.locator('button.bub').count(), 1);
  const later = p.locator('.bub').last();
  await later.focus();
  assert.equal(await later.getAttribute('aria-label'), '0:30, Them: Transcript only');
  await p.waitForFunction(() => getComputedStyle(document.querySelector('.bub:focus .at')).opacity === '1');
  await p.keyboard.press('Enter');
  assert.equal(await p.evaluate(() => qa.sent.some(m => m.type === 'seek')), false);
  await p.evaluate(() => {
    Object.assign(qa.model.recording, { partial: false, lengthSec: 60 });
    qa.emit({ type: 'refresh' });
  });
  await p.locator('button.bub').nth(1).waitFor();
  assert.equal(await slider.getAttribute('max'), '59.9');
  assert.equal(await p.locator('.listen .info').count(), 0);
  assert.equal(await p.locator('.pin-mark').count(), 3);
  assert.equal(await p.locator('button.time-chip, button.ctip').count(), 2);
  assert.ok(await later.evaluate(row => row === document.activeElement && row.matches('button')));
  await p.keyboard.press('Enter');
  assert.equal(await p.evaluate(() => qa.sent.find(m => m.type === 'seek').at), 30);
});

async function disabledSummary(t) {
  const p = await page(t, 'app', { account, features: features({ summary: { on: false } }) });
  await p.evaluate(() => {
    qa.model = { title: 'Example', summaryData: { status: 'failed' }, recording: { status: 'pending', delivery: { percent: 40 } } };
    qa.reply = m => {
      if (m.type === 'call') return qa.model;
      if (m.type === 'retry-summary') return { ok: false, reason: 'disabled', message: 'Summaries are off' };
    };
    qa.emit({ type: 'open', id: 'example' });
  });
  await p.getByRole('button', { name: 'Try again' }).click();
  const issue = p.locator('#call-summary .summary-issue');
  await issue.getByText('Summaries are off', { exact: true }).waitFor();
  return p;
}

test('the reader keeps the summaries-off notice and Settings focus through export progress', async t => {
  const p = await disabledSummary(t);
  const issue = p.locator('#call-summary .summary-issue');
  await p.evaluate(() => {
    qa.focused = document.activeElement;
    qa.model.recording.delivery.percent = 45;
    qa.emit({ type: 'refresh' });
  });
  await p.locator('#player-slot .counting .sr').filter({ hasText: '45%' }).waitFor({ state: 'attached' });
  assert.deepEqual(await issue.locator(':scope > *').allTextContents(), ['Summaries are off', 'Settings']);
  assert.ok(await p.evaluate(() => qa.focused === document.activeElement));
  assert.equal(await issue.locator('button:focus').textContent(), 'Settings');
  await p.keyboard.press('Enter');
  const target = await p.evaluate(() => qa.sent.find(m => m.type === 'settings'));
  assert.equal(target.focus, 'summary');
  const data = card(settings({ routes: routes() }), { summary: { on: false } });
  data.settings.summary = false;
  const s = await page(t, 'settings', data);
  await s.evaluate(field => { window.showTab('general'); qa.emit({ type: 'focus', field }); }, target.focus);
  await s.locator('#summary:focus').waitFor();
  assert.equal(await s.locator('#summary').isChecked(), false);
});

test('the reader clears the summaries-off notice when summaries are enabled again', async t => {
  const p = await disabledSummary(t);
  await p.evaluate(() => {
    const state = structuredClone(qa.data);
    state.features.summary.on = true;
    qa.emit({ type: 'state', state });
  });
  await p.getByRole('button', { name: 'Try again' }).waitFor();
});

test('the reader clears the summaries-off notice for a new summary or another call', async t => {
  const p = await disabledSummary(t);
  await p.evaluate(() => {
    qa.model.summaryData = { status: 'failed', at: 2, message: 'The connection closed.' };
    qa.emit({ type: 'refresh' });
  });
  await p.getByText('The connection closed.', { exact: true }).waitFor();
  await p.getByRole('button', { name: 'Try again' }).click();
  await p.getByText('Summaries are off', { exact: true }).waitFor();
  await p.evaluate(() => qa.emit({ type: 'open', id: 'another' }));
  await p.getByRole('button', { name: 'Try again' }).waitFor();
});

async function partialPlayer(t, lengthSec) {
  const p = await openRecording(t, false);
  await p.evaluate(lengthSec => {
    qa.attached = true;
    qa.model.recording.lengthSec = lengthSec;
    qa.model.segments = [{ start: 3, text: 'Early' }, { start: 30, text: 'Later' }];
    qa.emit({ type: 'refresh' });
  }, lengthSec);
  await p.getByRole('slider').waitFor();
  return p;
}

test('the reader keeps the frame after a stale 30 second seek when the export shrinks from 60 to 8 seconds', async t => {
  const p = await partialPlayer(t, 60);
  const frame = p.frame({ url: /player\.videodb\.io/ });
  await p.evaluate(() => {
    const reply = qa.reply;
    qa.reply = m => {
      if (m.type !== 'seek') return reply(m);
      if (m.at < 8) return { ok: true };
      // Main has the shorter export before the reader has received its next refresh.
      qa.model.recording.lengthSec = 8;
      return { ok: false, reason: 'stale-seek' };
    };
  });
  await p.locator('button.bub').last().click();
  await p.locator('.track input[max="7.9"]').waitFor();
  assert.equal(frame, p.frame({ url: /player\.videodb\.io/ }));
  assert.equal(await p.locator('button.bub').count(), 1);
  assert.equal(await p.locator('span.bub').getAttribute('data-at'), '30');
  await p.locator('button.bub').click();
  assert.deepEqual(await p.evaluate(() => qa.sent.filter(m => m.type === 'seek').map(m => m.at)), [30, 3]);
});

test('the reader keeps the 8 second media limit when the same URL reports a 60 second export', async t => {
  const p = await partialPlayer(t, 8);
  const frame = p.frame({ url: /player\.videodb\.io/ });
  const report = duration => frame.evaluate(duration => parent.postMessage({ type: 'playback', position: 4, paused: false, duration }, '*'), duration);
  await report(8);
  await p.getByRole('button', { name: 'Pause recording' }).waitFor();
  await p.evaluate(() => {
    qa.model.recording.lengthSec = 60;
    qa.model.title = 'Updated export';
    qa.emit({ type: 'refresh' });
  });
  await p.getByText('Updated export').waitFor();
  assert.equal(frame, p.frame({ url: /player\.videodb\.io/ }));
  assert.equal(await p.getByRole('slider').getAttribute('max'), '7.9');
  assert.equal(await p.locator('span.bub').getAttribute('data-at'), '30');
  await report(60);
  await p.locator('button.bub').nth(1).waitFor();
  assert.equal(await p.getByRole('slider').getAttribute('max'), '59.9');
});

// A mono PCM file. Serve it over the intercepted player origin so
// Chromium honours preload="none" and learns the duration from the file.
function shortRecording(seconds) {
  const wav = Buffer.alloc(44 + 8000 * 2 * seconds);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

async function coldPlayer(t, lengthSec, mediaSec = 8) {
  const p = await page(t, 'app', { account });
  const { harness } = require('../recorder/test/appwin-harness');
  const recording = { status: 'ready', lengthSec };
  const h = harness({ recording });
  h.controller.open('example');
  const remote = h.addFrame();
  await p.route(h.embed, route => route.fulfill({
    contentType: 'text/html', body: '<audio preload="none" src="/clip.wav"></audio>',
  }));
  const wav = shortRecording(mediaSec);
  await p.route('https://player.videodb.io/clip.wav', route => {
    const range = route.request().headers().range;
    if (!range) return route.fulfill({ contentType: 'audio/wav', body: wav });
    const start = Number(range.match(/^bytes=(\d+)-/)[1]);
    return route.fulfill({ status: 206, contentType: 'audio/wav', body: wav.subarray(start),
      headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${wav.length - 1}/${wav.length}` } });
  });
  remote.executeJavaScript = source => p.frame({ url: h.embed }).evaluate(source);
  await p.exposeFunction('transport', message => h.invoke(message));
  await p.evaluate(() => {
    const model = {
      title: 'Example', embedHosts: ['player.videodb.io'],
      segments: [{ start: 3, text: 'Early' }, { start: 30, text: 'Later' }],
    };
    qa.reply = m => {
      if (m.type === 'call') return window.transport(m).then(detail => ({ ...model, ...detail }));
      if (['watch-playback', 'toggle-playback', 'seek'].includes(m.type)) return window.transport(m).then(result => {
        if (m.type !== 'watch-playback') qa.result = result;
        return result;
      });
    };
    qa.emit({ type: 'open', id: 'example' });
  });
  await p.getByRole('button', { name: 'Play recording' }).waitFor();
  const frame = p.frame({ url: h.embed });
  const media = frame.locator('audio');
  assert.deepEqual(await media.evaluate(v => [v.preload, v.readyState, Number.isNaN(v.duration)]), ['none', 0, true]);
  const firstPlayback = async () => {
    await frame.waitForFunction(() => document.querySelector('audio').played.length > 0);
    return media.evaluate(v => v.played.start(0));
  };
  return { p, media, firstPlayback, recording };
}

for (const lengthSec of [60, null]) {
  const reported = lengthSec ? 'a 60 second export' : 'no export length';
  test('the reader rejects a cold 30 second seek on 8 second media with ' + reported, async t => {
    const { p, media } = await coldPlayer(t, lengthSec);
    await p.locator('button.bub[data-at="30"]').press('Enter');
    await p.waitForFunction(() => qa.result);
    assert.deepEqual(await p.evaluate(() => qa.result), { ok: false, reason: 'stale-seek', duration: 8 });
    assert.deepEqual(await media.evaluate(v => [v.currentTime, v.paused, v.ended, v.played.length]), [0, true, false, 0]);
    await p.locator('span.bub[data-at="30"]').waitFor();
    assert.equal(await p.getByRole('slider').getAttribute('max'), '7.9');
    assert.equal(await p.getByRole('slider').inputValue(), '0');
    await p.keyboard.press('Enter');
    assert.equal(await p.evaluate(() => qa.sent.filter(m => m.type === 'seek').length), 1);
  });
}

test('the reader plays a cold 3 second seek when the export has no length', async t => {
  const { p, firstPlayback } = await coldPlayer(t, null);
  await p.locator('button.bub[data-at="3"]').press('Enter');
  await p.waitForFunction(() => qa.result);
  assert.ok(await p.evaluate(() => qa.result.ok));
  assert.ok(Math.abs(await firstPlayback() - 3) < 0.1);
  assert.equal(await p.getByRole('slider').getAttribute('max'), '7.9');
});

test('the reader starts plain Play without waiting for metadata first', async t => {
  const { p, firstPlayback } = await coldPlayer(t, null);
  await p.getByRole('button', { name: 'Play recording' }).press('Enter');
  await p.waitForFunction(() => qa.result);
  assert.ok(await p.evaluate(() => qa.result.ok));
  assert.equal(await firstPlayback(), 0);
});

test('the reader rejects a pending seek when the export shrinks during metadata loading', async t => {
  const { p, media, firstPlayback, recording } = await coldPlayer(t, 60, 60);
  const url = 'https://player.videodb.io/clip.wav';
  const metadata = Promise.withResolvers();
  await p.route(url, async route => { await metadata.promise; await route.fallback(); });
  const requested = p.waitForRequest(url);
  await p.locator('button.bub[data-at="30"]').press('Enter');
  await requested;
  recording.lengthSec = 8;
  metadata.resolve();
  await p.waitForFunction(() => qa.result);
  assert.deepEqual(await p.evaluate(() => qa.result), { ok: false, reason: 'stale-seek' });
  assert.deepEqual(await media.evaluate(v => [v.duration, v.currentTime, v.paused, v.played.length]), [60, 0, true, 0]);
  await p.locator('span.bub[data-at="30"]').waitFor();
  assert.equal(await p.getByRole('slider').getAttribute('max'), '7.9');
  await p.locator('button.bub[data-at="3"]').press('Enter');
  assert.ok(Math.abs(await firstPlayback() - 3) < 0.1);
});
