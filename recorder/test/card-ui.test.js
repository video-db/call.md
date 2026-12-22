'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const CC = require('../lib/callcard');
const Calendar = require('../ui/coming-up-rules');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const main = source('main.js');
const now = +new Date(2026, 1, 1, 15);
const meeting = { id: 'event', title: 'Weekly sync', start: new Date(now).toISOString(), end: new Date(now + 1800000).toISOString(), link: 'https://zoom.us/j/123456789' };
const mic = { kind: 'detected', microphone: true, app: 'us.zoom.xos' };

function present(signal, events = [], iconFor = async () => null) {
  const callCards = [];
  const show = vm.runInNewContext(main.slice(main.indexOf('const serviceIcons ='), main.indexOf('/** A meeting signal from the capture program')) + 'showDetected', {
    CC, Calendar, URL, process: { platform: 'darwin' }, appIcons: { iconFor }, callCards, cardWin: null,
    putCard: card => callCards.push(card),
  });
  const context = { now, events };
  show(CC.detectedCard(signal, context), signal, context);
  return callCards[0];
}

// Just enough DOM to exercise the real renderer and its click handlers without Electron.
class Element {
  constructor(tag) { this.tag = tag; }
  dataset = {};
  children = [];
  classList = { add: name => { this.className = [this.className, name].filter(Boolean).join(' '); } };
  append(...nodes) { this.children.push(...nodes); for (const node of nodes) node.parentElement = this; }
  prepend(node) { this.children.unshift(node); }
  replaceChildren(node) { this.children = [node]; }
  remove() { this.parentElement.children = this.parentElement.children.filter(el => el !== this); }
  setAttribute(key, value) { this[key] = value; }
  addEventListener(type, fn) { this[type] = fn; }
  querySelector(sel) {
    for (const child of this.children) {
      if (child.className?.split(' ').includes(sel.slice(1))) return child;
      const match = child.querySelector(sel);
      if (match) return match;
    }
  }
}

function render(card) {
  const stack = new Element('div');
  const sent = [];
  const build = vm.runInNewContext(source('ui/card.js') + '\ncardElement', {
    window: { callmd: { on() {}, send: (_, msg) => sent.push(msg) } },
    document: { documentElement: new Element('html'), getElementById: () => stack, createElement: tag => new Element(tag) },
    requestAnimationFrame() {}, setInterval() {},
  });
  const el = build(card);
  stack.append(el);
  const get = sel => el.querySelector('.' + sel);
  get('more').click();
  return { get, el, sent, choices: get('menu').children.filter(node => node.tag === 'button') };
}

test('live card names the device and app, offers Record and the three choices, and × snoozes', () => {
  const card = present(mic);
  const { get, el, sent, choices } = render(card);
  assert.equal(el['aria-label'], 'Meeting detected. Zoom is using your microphone.');
  assert.equal(get('name').textContent, 'Meeting detected');
  assert.equal(get('t2').textContent, 'Now');
  assert.ok(get('live'));
  assert.equal(get('ico').title, 'Zoom');
  assert.equal(get('act').textContent, 'Record');
  assert.deepEqual(choices.map(b => b.textContent), ['Not now', 'Ignore this app', 'Notification settings']);
  choices[0].click();
  assert.equal(sent.at(-1).id, 'not-now');
  get('x').click({ stopPropagation() {} });
  assert.equal(sent.at(-1).type, 'close');
  assert.equal(card.close, 'not-now');
  get('act').click();
  assert.equal(sent.at(-1).id, 'record');
  assert.equal(card.ttlMs, 30000);
});

test('camera guesses and unnamed apps have a fallback icon and cannot be ignored', () => {
  for (const guess of [null, 'com.google.chrome']) {
    const { get, choices } = render(present({ kind: 'detected', camera: true, guess }));
    assert.equal(get('ico').title, guess ? 'Google Chrome' : 'An app');
    assert.match(get('ph').innerHTML, /<svg/);
    assert.deepEqual(choices.map(b => b.textContent), ['Not now', 'Notification settings']);
  }
});

test('calendar cards keep the range and Record, trying the installed service before the browser', async () => {
  for (const installed of [true, false]) {
    const requests = [];
    const card = present({ ...mic, app: 'com.google.chrome' }, [meeting], async id => {
      requests.push(id);
      return installed || id === 'com.google.chrome' ? id : null;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, installed ? ['us.zoom.xos'] : ['us.zoom.xos', 'com.google.chrome']);
    assert.equal(card.appIcon, requests.at(-1));
    const { get } = render(card);
    assert.equal(get('name').textContent, meeting.title);
    assert.equal(get('t2').textContent, 'Zoom · ' + Calendar.range(now, now + 1800000).replace(/\s*–\s*/, '–'));
    assert.ok(!get('live'));
    assert.equal(get('act').textContent, 'Record');
    assert.equal(card.app, 'com.google.chrome');
  }
});

const meet = { ...meeting, id: 'other', link: 'https://meet.google.com/abc-defg-hij' };

async function browserCard(events) {
  const requests = [];
  const card = present({ ...mic, app: 'com.google.chrome' }, events, async id => {
    requests.push(id);
    return id;
  });
  await new Promise(resolve => setImmediate(resolve));
  return { requests, icon: card.appIcon, label: render(card).get('t2').textContent.split(' · ')[0] };
}

test('conflicting calendar matches retain the browser icon and label in either order', async () => {
  for (const events of [[meeting, meet], [meet, meeting]]) {
    assert.deepEqual(await browserCard(events), { requests: ['com.google.chrome'], icon: 'com.google.chrome', label: 'Google Chrome' });
  }
});

test('a service website without a join link cannot override the browser', async () => {
  for (const link of ['https://support.zoom.us/hc/en-us', 'https://zoom.us/j/', 'https://meet.google.com/about',
    'https://teams.microsoft.com/l/chat', 'https://www.webex.com/', 'https://zoom.us.example.org/j/123456789']) {
    assert.deepEqual(await browserCard([{ ...meeting, link }]), { requests: ['com.google.chrome'], icon: 'com.google.chrome', label: 'Google Chrome' }, link);
  }
});

test('join-shaped paths on help and non-meeting hosts keep the browser icon and label', async () => {
  const chrome = { requests: ['com.google.chrome'], icon: 'com.google.chrome', label: 'Google Chrome' };
  for (const subdomain of ['support', 'community', 'explore', 'blog', 'developers', 'marketplace', 'status', 'learn']) {
    for (const domain of ['zoom.us', 'zoom.com']) {
      const link = `https://${subdomain}.${domain}/j/123456789`;
      assert.deepEqual(await browserCard([{ ...meeting, link }]), chrome, link);
    }
  }
  for (const link of [
    'https://support.google.com/abc-defg-hij',
    'https://support.microsoft.com/l/meetup-join/meeting/0',
    'https://support.teams.microsoft.com/l/meetup-join/meeting/0',
    'https://help.webex.com/meet/room',
    'https://support.webex.com/join/room',
  ]) {
    assert.deepEqual(await browserCard([{ ...meeting, link }]), chrome, link);
  }
});

test('matching join links can identify the service, ignoring events outside the matching window', async () => {
  const later = { ...meet, start: new Date(now + 20 * 60000).toISOString() };
  for (const [link, label] of [
    ['https://acme.zoom.us/j/123456789', 'Zoom'],
    ['https://example.zoom.us/wc/join/123456789', 'Zoom'],
    ['https://zoom.us/wc/123456789/join?from=calendar', 'Zoom'],
    [meet.link, 'Meet'],
    ['https://teams.microsoft.com/l/meetup-join/meeting/0', 'Teams'],
    ['https://example.webex.com/meet/room', 'Webex'],
  ]) {
    const result = await browserCard([{ ...meeting, link }, later]);
    assert.equal(result.label, label);
    assert.notEqual(result.icon, 'com.google.chrome');
  }
  assert.equal((await browserCard([meeting, { ...meeting, id: 'duplicate' }])).label, 'Zoom');
});
