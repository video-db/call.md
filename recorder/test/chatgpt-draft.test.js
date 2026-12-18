'use strict';

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { callsQuestion } = require('../lib/assistants');
const { SERVER_SETS } = require('../lib/release');
const { openDraft, copyDraft, linuxHandler } = require('../lib/chatgpt-draft');

const connectUrl = SERVER_SETS.production.chatgpt;
const question = callsQuestion({ connectUrl });

function fixture(platform) {
  const opened = [];
  const writes = [];
  const options = {
    platform, desktop: true, connectUrl,
    protocolApp: scheme => scheme === 'codex://' ? 'ChatGPT' : '',
    lookupLinux: async () => true,
    findApp: () => null,
    shell: {
      openExternal: async url => { opened.push(url); },
      openPath: async file => { opened.push(file); return ''; },
    },
    clipboard: { writeText: text => writes.push(text), readText: () => writes.at(-1) },
  };
  return { options, opened, writes };
}

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`${platform}: a registered ChatGPT handler gets one editable history draft without a clipboard write`, async () => {
    const { options, opened, writes } = fixture(platform);
    assert.equal(await openDraft(options), 'app');
    assert.deepEqual(opened, ['codex://new?prompt=' + encodeURIComponent(question)]);
    assert.equal(new URL(opened[0]).searchParams.get('prompt'), question);
    assert.ok(opened[0].length <= 2081);
    assert.deepEqual(writes, []);
  });

  test(`${platform}: Web preference, wrong handler and rejected launch each reach web once`, async () => {
    for (const scenario of ['web', 'other', 'reject']) {
      const { options, opened, writes } = fixture(platform);
      if (scenario === 'web') options.desktop = false;
      if (scenario === 'other') {
        options.protocolApp = () => 'Codex';
        options.lookupLinux = async () => false;
      }
      if (scenario === 'reject') {
        options.shell.openExternal = async url => {
          opened.push(url);
          if (url.startsWith('codex:')) throw new Error('rejected');
        };
      }
      assert.equal(await openDraft(options), 'web');
      assert.equal(opened.length, scenario === 'reject' ? 2 : 1);
      assert.equal(opened.at(-1), 'https://chatgpt.com/?q=' + encodeURIComponent(question));
      assert.deepEqual(writes, []);
    }
  });
}

test('manual desktop handoff confirms the clipboard only after launch', async () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const { options, opened, writes } = fixture(platform);
    options.protocolApp = scheme => scheme === 'chatgpt://' ? 'ChatGPT' : 'Codex';
    options.lookupLinux = async () => false;
    options.findApp = () => platform === 'darwin' ? '/Applications/ChatGPT.app' : platform === 'linux' ? '/usr/bin/chatgpt' : null;
    options.start = (file, args) => {
      assert.deepEqual(args, []);
      opened.push(file);
      const child = Object.assign(new EventEmitter(), { unref() {} });
      process.nextTick(() => child.emit('spawn'));
      return child;
    };
    assert.equal(await openDraft(options), 'copied');
    assert.deepEqual(opened, [options.findApp() || 'chatgpt://']);
    assert.deepEqual(writes, [question]);
  }
});

test('Linux program start error falls back to the browser without a copy', async () => {
  const { options, opened, writes } = fixture('linux');
  options.lookupLinux = async () => false;
  options.findApp = () => '/usr/bin/chatgpt';
  options.start = () => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    process.nextTick(() => child.emit('error', new Error('ENOENT')));
    return child;
  };
  assert.equal(await openDraft(options), 'web');
  assert.deepEqual(opened, ['https://chatgpt.com/?q=' + encodeURIComponent(question)]);
  assert.deepEqual(writes, []);
});

test('an oversized Windows URL never reaches the shell', async () => {
  const { options, opened } = fixture('win32');
  options.connectUrl = 'https://example.test/' + 'x'.repeat(2100);
  assert.equal(await openDraft(options), 'copied');
  assert.deepEqual(opened, ['codex://threads/new']);
});

test('total launch failure still offers a paste, and a denied or silent clipboard failure never reports success', async () => {
  const { options, writes } = fixture('darwin');
  options.shell.openExternal = async () => { throw new Error('unavailable'); };
  assert.equal(await openDraft(options), 'copied');
  assert.deepEqual(writes, [question]);
  assert.equal(copyDraft({ writeText() {}, readText: () => 'unchanged' }, connectUrl), 'failed');
  assert.equal(copyDraft({ writeText() { throw new Error('denied'); } }, connectUrl), 'failed');
});

test('Linux checks the codex scheme asynchronously and never treats standalone Codex as ChatGPT', async () => {
  for (const [entry, expected] of [['chatgpt.desktop\n', true], ['com.openai.chatgpt.desktop', true], ['codex.desktop', false], ['other-chatgpt.desktop', false], ['', false]]) {
    assert.equal(await linuxHandler((program, args, opts, done) => {
      assert.equal(program, 'xdg-mime');
      assert.deepEqual(args, ['query', 'default', 'x-scheme-handler/codex']);
      assert.ok(opts.timeout > 0);
      done(null, entry);
    }), expected);
  }
});

test('Windows CRLF clipboard conversion preserves the question', () => {
  assert.equal(copyDraft({ writeText() {}, readText: () => question.replace(/\n/g, '\r\n') }, connectUrl), 'copied');
});

test('a cancelled draft cannot launch after lookup or copy after a delayed manual handoff', async () => {
  for (const platform of ['linux', 'darwin']) {
    const { options, opened, writes } = fixture(platform);
    let active = true;
    options.current = () => active;
    options.lookupLinux = async () => true;
    options.protocolApp = () => '';
    options.findApp = () => '/Applications/ChatGPT.app';
    const pending = openDraft(options);
    active = false;
    assert.equal(await pending, null);
    assert.deepEqual(opened, platform === 'linux' ? [] : ['/Applications/ChatGPT.app']);
    assert.deepEqual(writes, []);
  }
});
