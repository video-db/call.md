'use strict';

// Signing in without a terminal (lib/agent-signin.js): the agent's own sign-in, in the background.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const S = require('../lib/agent-signin');

const fake = (code, waitMs = 0) => (file, args, opts) => {
  fake.calls.push({ file, args, stdio: opts.stdio });
  return spawn(process.execPath, ['-e', `setTimeout(() => process.exit(${code}), ${waitMs})`], opts);
};
fake.calls = [];

test("each agent's own sign-in, nothing typed into it and nothing it prints kept", async () => {
  assert.deepEqual(S.ARGS.codex, ['login']);
  assert.deepEqual(S.ARGS.claude, ['auth', 'login', '--claudeai'], 'the Claude subscription, never the API console');
  assert.deepEqual(await S.start('codex', '/bin/codex', { spawn: fake(0) }), { ok: true });
  assert.deepEqual(fake.calls.at(-1), { file: '/bin/codex', args: ['login'], stdio: ['ignore', 'ignore', 'ignore'] });
  assert.deepEqual(await S.start('claude', '/bin/claude', { spawn: fake(1) }), { ok: false, reason: 'failed' });
  assert.deepEqual(await S.start('other', '/bin/x', { spawn: fake(0) }), { ok: false, reason: 'failed' });
  assert.deepEqual(await S.start('codex', null, { spawn: fake(0) }), { ok: false, reason: 'failed' });
});

test('one at a time per agent: Sign in again replaces a waiting one; a sign-in left open ends at the limit', async () => {
  const first = S.start('codex', '/bin/codex', { spawn: fake(0, 60000), limitMs: 60000 });
  assert.equal(S.busy('codex'), true);
  assert.equal(S.busy('claude'), false);
  const second = S.start('codex', '/bin/codex', { spawn: fake(0, 60000), limitMs: 200 });
  assert.deepEqual(await first, { ok: false, reason: 'replaced' }, 'the waiting one ends, its browser closed or not');
  assert.equal(S.busy('codex'), true, 'the new one waits');
  assert.deepEqual(await second, { ok: false, reason: 'timeout' });
  assert.equal(S.busy('codex'), false);
  assert.deepEqual(await S.start('codex', '/bin/codex', { spawn: fake(0) }), { ok: true }, 'and a later one runs');
});

test('a sign-in that already opened the browser finishes separately from its replacement', async () => {
  const { EventEmitter } = require('node:events');
  const opened = Promise.withResolvers();
  const child = new EventEmitter();
  let stopped;
  const first = S.start('claude', 'first', { spawn: () => { opened.resolve(); return child; }, kill: (c) => { stopped = c; } });
  await opened.promise;
  const next = S.start('claude', 'second', { spawn: () => { throw new Error('unavailable'); } });
  assert.equal(stopped, child);
  child.emit('close', 0);
  assert.equal(S.busy('claude'), true, 'the late close keeps the new sign-in');
  assert.deepEqual(await first, { ok: false, reason: 'replaced' });
  assert.deepEqual(await next, { ok: false, reason: 'failed' });
});

test('main: sign-in runs it in the background, keeps the engine\'s Sign in meanwhile, then checks again', () => {
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /agentSignIn\.start\(agent, localFile\(agent\), \{ kill: meetingsJob\.killTree \}\)/);
  assert.doesNotMatch(main, /agentSignIn\.busy\(id\)/, 'a sign-in waiting on the browser is not shown as checking: the engine keeps its Sign in');
  assert.match(main, /checking: found && c\.running && c\.signedIn === null,/);
  assert.match(main, /checkLocal\(agent, \{ now: true \}\);\s*settingsChanged\(\);/);
});
