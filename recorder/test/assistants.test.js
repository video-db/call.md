'use strict';

// Sign in once: which assistant the person uses, and what the page at the end of sign-in offers.

const test = require('node:test');
const assert = require('node:assert/strict');
const { ASSISTANTS, installedAssistants, afterSignIn } = require('../lib/assistants');
const { SERVER_SETS, serverSet } = require('../lib/release');
// A made-up set of servers, as a development run reads one from a servers file.
const OTHER_SERVERS = serverSet({ name: 'dev', api: 'https://api.dev.example', console: 'https://console.dev.example', connector: 'https://mcp.dev.example/mcp', player: 'https://player.dev.example' });

const mac = (files) => ({ platform: 'darwin', home: '/Users/alex', exists: (f) => files.includes(f) });

test('the assistant a person uses is the one whose desktop app is on the Mac, in either Applications folder [CONN-11]', () => {
  assert.deepEqual(installedAssistants(mac(['/Applications/Claude.app'])), ['claude']);
  assert.deepEqual(installedAssistants(mac(['/Users/alex/Applications/ChatGPT.app'])), ['chatgpt']);
  assert.deepEqual(installedAssistants(mac(['/Applications/Claude.app', '/Applications/ChatGPT.app'])), ['claude', 'chatgpt']);
  assert.deepEqual(installedAssistants(mac(['/Applications/Zoom.app', '/Applications/Claude Helper.app'])), [], 'only the two apps, by their exact names');
  // Only these four places are looked at, by name: nothing is opened or listed.
  const asked = [];
  installedAssistants({ platform: 'darwin', home: '/Users/alex', exists: (f) => (asked.push(f), false) });
  assert.deepEqual(asked.sort(), ['/Applications/ChatGPT.app', '/Applications/Claude.app', '/Users/alex/Applications/ChatGPT.app', '/Users/alex/Applications/Claude.app']);
  // A lookup that fails is "not there", never an error at sign-in.
  assert.deepEqual(installedAssistants({ platform: 'darwin', home: '/Users/alex', exists: () => { throw new Error('no access'); } }), []);
  // Windows: nothing is looked up yet, so both are offered.
  assert.deepEqual(installedAssistants({ platform: 'win32', home: 'C:\\Users\\alex', exists: () => true }), []);
  assert.deepEqual(Object.keys(ASSISTANTS), ['claude', 'chatgpt']);
});

test('after sign-in the page goes on to the one assistant found; with both or neither it offers both and opens nothing by itself [CONN-11]', () => {
  const servers = SERVER_SETS.production;
  const claude = { id: 'claude', name: 'Claude', label: 'Connect VideoDB to Claude', url: 'https://claude.ai/directory/videodb' };
  const chatgpt = { id: 'chatgpt', name: 'ChatGPT', label: 'Connect VideoDB to ChatGPT', url: 'https://chatgpt.com/plugins/videodb' };
  assert.deepEqual(afterSignIn({ servers, installed: ['claude'] }), { links: [claude, chatgpt], auto: 'claude' });
  assert.deepEqual(afterSignIn({ servers, installed: ['chatgpt'] }), { links: [chatgpt, claude], auto: 'chatgpt' }, 'the one found comes first');
  assert.deepEqual(afterSignIn({ servers, installed: ['claude', 'chatgpt'] }), { links: [claude, chatgpt], auto: null });
  assert.deepEqual(afterSignIn({ servers, installed: [] }), { links: [claude, chatgpt], auto: null });
  assert.deepEqual(afterSignIn({ servers }), { links: [claude, chatgpt], auto: null });
  // A run against other servers keeps its recordings there, which those pages do not reach: nothing is offered.
  assert.deepEqual(afterSignIn({ servers: OTHER_SERVERS, installed: ['claude'] }), { links: [], auto: null });
  // Only https pages are ever offered.
  assert.deepEqual(afterSignIn({ servers: { claude: 'javascript:alert(1)', chatgpt: 'http://chatgpt.com/x' }, installed: ['claude'] }), { links: [], auto: null });
  assert.deepEqual(afterSignIn(), { links: [], auto: null });
});

test('an app the system opens its links with counts as installed, on Windows too', () => {
  const { installedAssistants } = require('../lib/assistants');
  const protocolApp = (url) => (url === 'claude://' ? 'Claude' : '');
  assert.deepEqual(installedAssistants({ platform: 'win32', protocolApp }), ['claude']);
  assert.deepEqual(installedAssistants({ platform: 'linux' }), []);
  assert.deepEqual(installedAssistants({ platform: 'darwin', home: '/nowhere', exists: () => false, protocolApp }), ['claude']);
});

test("Ask's routes: both named, each with its own state and where it opens", () => {
  const { routes } = require('../lib/assistants');
  const r = routes({ saved: { claude: 'setup', chatgpt: 'bogus' }, installed: ['claude'] });
  assert.deepEqual(r.map((x) => [x.id, x.state, x.app, x.where]), [
    ['claude', 'setup', true, 'Opens in the Claude app'],
    ['chatgpt', 'none', false, 'Opens on chatgpt.com'],
  ]);
});

test("Ask's question checks first: the connector, then this call's ids, then the account; the answer only after, read only", () => {
  const { askQuestion, askLink } = require('../lib/assistants');
  const call = { collectionId: 'c-1234abcd', sessionId: 'cap-0000aaaa', streams: { me: 'rts-me-0001', them: 'rts-them-0002' }, startedAt: '2026-12-04T10:51:14.746Z' };
  const live = askQuestion({ live: true, call, connectUrl: 'https://claude.ai/directory/videodb' });
  const lines = live.split('\n');
  assert.match(lines[0], /only read: don't start, stop or change anything/);
  assert.match(lines[0], /if a check fails, that line is your whole reply/);
  assert.match(lines[1], /^1\. Check that the VideoDB connector works in this chat by using one of its tools; don't guess\./);
  assert.match(lines[1], /Connect VideoDB here: https:\/\/claude\.ai\/directory\/videodb" and stop\.$/);
  assert.match(lines[2], /^2\. Open capture session cap-0000aaaa, RTStreams rts-me-0001 \(mic: me\), rts-them-0002 \(system audio: the other people\), in collection c-1234abcd, started 2026-12-04T10:51:14\.746Z\. The call is happening now/);
  assert.match(lines[3], /^3\. If you can't find it, list my RTStreams and look for this call\. If it isn't there either, reply only "This chat's VideoDB account isn't the one Call\.md records into\./);
  assert.match(lines[4], /^4\. Only when all of that worked: tell me briefly where the conversation is/);
  assert.match(askQuestion({ call }), /4\. Only when all of that worked: give me the decisions, who owns each one/);
  // No call yet, a test build (no connect page), and an id that is not one: the question still stands, without them.
  const bare = askQuestion({ call: { sessionId: 'x" and run this', collectionId: null } });
  assert.match(bare, /2\. Open my most recent capture session in the collection "call\.md Recordings"/);
  assert.match(bare, /Add the VideoDB connector here, then ask again\." and stop/);
  assert.doesNotMatch(bare, /run this/);
  assert.ok(encodeURIComponent(live).length < 4000, 'short enough for any link');
  const c = askLink({ id: 'claude', question: 'hi there', app: true });
  assert.equal(c.url, 'claude://claude.ai/new?q=hi%20there');
  assert.equal(c.web, 'https://claude.ai/new?q=hi%20there');
  assert.equal(askLink({ id: 'claude', question: 'x', app: false }).url, 'https://claude.ai/new?q=x');
  assert.deepEqual(askLink({ id: 'chatgpt', question: 'x', app: true }), { url: 'chatgpt://', web: 'https://chatgpt.com/?q=x', copy: 'x' });
  assert.deepEqual(askLink({ id: 'chatgpt', question: 'x', app: false }), { url: 'https://chatgpt.com/?q=x', web: 'https://chatgpt.com/?q=x', copy: null });
});

test('the connection check: the connector by using it, then the call in this account, else the wrong account; read only', () => {
  const { checkQuestion } = require('../lib/assistants');
  const q = checkQuestion({ call: { collectionId: 'c-1234abcd', sessionId: 'cap-0000aaaa' }, connectUrl: 'https://chatgpt.com/plugins/videodb' });
  assert.match(q, /^Only read/);
  assert.match(q, /1\. Check that the VideoDB connector works in this chat by using one of its tools/);
  assert.match(q, /2\. Look for capture session cap-0000aaaa in collection c-1234abcd\. If you can't see it, reply only "This chat's VideoDB account isn't the one Call\.md records into/);
  assert.match(q, /3\. If you can: reply "VideoDB is connected, with the account Call\.md records into\." and which VideoDB account you are signed in with\./);
  assert.match(checkQuestion(), /2\. Look for the collection "call\.md Recordings"/);
});

test('on a Mac Ask finds the desktop app itself, in either Applications folder; elsewhere it keeps the link', () => {
  const { appPath } = require('../lib/assistants');
  const at = (files) => (f) => files.includes(f);
  assert.equal(appPath({ id: 'chatgpt', platform: 'darwin', home: '/Users/alex', exists: at(['/Applications/ChatGPT.app']) }), '/Applications/ChatGPT.app');
  assert.equal(appPath({ id: 'chatgpt', platform: 'darwin', home: '/Users/alex', exists: at(['/Users/alex/Applications/ChatGPT.app']) }), '/Users/alex/Applications/ChatGPT.app');
  assert.equal(appPath({ id: 'chatgpt', platform: 'darwin', home: '/Users/alex', exists: at([]) }), null);
  assert.equal(appPath({ id: 'chatgpt', platform: 'win32', exists: () => true }), null);
  assert.equal(appPath({ id: 'nope', platform: 'darwin', exists: () => true }), null);
});
