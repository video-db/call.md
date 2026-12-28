'use strict';

require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const os = require('node:os');
const path = require('node:path');
const { createRestart, EXIT_MS } = require('../lib/chatgpt-restart');
const { processControl } = require('../lib/chatgpt-process');
const { acquire } = require('../lib/profile-lock');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(platform = 'darwin', options = {}) {
  const target = { product: 'ChatGPT', file: platform === 'darwin' ? '/fixture/ChatGPT.app' : 'C:\\fixture\\ChatGPT.exe', pid: 37, started: 10 };
  const events = [];
  let time = 0;
  const timers = new Map();
  const advance = ms => {
    time += ms;
    for (const [fn, at] of timers) if (at <= time) { timers.delete(fn); fn(); }
  };
  const control = {
    inspect: async () => target,
    closeAndWait: async () => { events.push('close', 'exit'); return true; },
    canReopen: async () => { events.push('verify'); return true; },
  };
  const manager = createRestart({
    platform, control, installed: () => true, connected: () => true, changed() {},
    lock: () => () => {}, reopen: async file => { assert.equal(file, target.file); events.push('open'); return true; },
    schedule: (fn, ms) => { timers.set(fn, time + ms); return fn; },
    cancel: fn => timers.delete(fn), now: () => time, ...options,
  });
  return { ...manager, advance, control, events, target, click: () => manager.restart(manager.state()?.id) };
}

test.describe('macOS restart', () => {
  const platform = 'darwin';
  test('only a click on the newest offer can close the verified app and reopen once', async () => {
    const m = fixture(platform);
    await m.afterAdd();
    const first = m.state().id;
    await m.afterAdd();
    await m.restart(first);
    assert.deepEqual(m.events, []);
    assert.deepEqual(Object.keys(m.state()).sort(), ['id', 'state']);
    const id = m.state().id;
    await Promise.all([m.restart(id), m.restart(id)]);
    assert.deepEqual(m.events, ['close', 'exit', 'verify', 'open']);
    assert.equal(m.state().state, 'done');
    m.advance(4200);
    assert.equal(m.state(), null);
  });

  test('an absent app, a dismissed offer or a stale lookup cannot launch anything', async () => {
    const m = fixture(platform);
    const old = deferred();
    m.control.inspect = () => old.promise;
    const adding = m.afterAdd();
    m.control.inspect = async () => null;
    await m.afterAdd();
    old.resolve(m.target);
    await adding;
    assert.equal(m.state().state, 'ready');
    await m.click();
    m.control.inspect = async () => m.target;
    await m.afterAdd();
    const id = m.state().id;
    m.dismiss(id);
    await m.restart(id);
    assert.deepEqual(m.events, []);
  });

  test('rechecks product, PID, launch time and file, including a replacement after exit', async () => {
    for (const patch of [{ pid: 38 }, { product: 'Codex' }, { started: 11 }, { file: 'different' }]) {
      const m = fixture(platform);
      await m.afterAdd();
      m.control.inspect = async () => ({ ...m.target, ...patch });
      await m.click();
      assert.deepEqual(m.events, []);
      assert.equal(m.state().state, 'manual');
    }
    const m = fixture(platform);
    await m.afterAdd();
    m.control.canReopen = async () => false;
    await m.click();
    assert.deepEqual(m.events, ['close', 'exit']);
    assert.equal(m.state().state, 'manual');
  });

  test('a delivered close without exit never reopens, even after a late helper response', async () => {
    const m = fixture(platform);
    const work = deferred(), closing = deferred();
    m.control.closeAndWait = async (_, deadline, signal) => {
      assert.equal(deadline, EXIT_MS);
      closing.resolve(signal);
      return work.promise;
    };
    await m.afterAdd();
    const click = m.click();
    const signal = await closing.promise;
    m.advance(10000);
    await click;
    assert.equal(signal.aborted, true);
    work.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(m.state().state, 'manual');
    assert.deepEqual(m.events, []);
  });

  test('a verified late exit changes the hint without launching ChatGPT', async () => {
    const m = fixture(platform);
    const closing = deferred();
    m.control.closeAndWait = async (_, deadline, signal) => {
      closing.resolve();
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(false)));
    };
    await m.afterAdd();
    const click = m.click();
    await closing.promise;
    m.advance(EXIT_MS);
    await click;
    assert.equal(m.state().state, 'manual');
    m.control.inspect = async () => null;
    m.advance(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(m.state().state, 'failed');
    assert.deepEqual(m.events, []);
  });

  test('refuses a close denial and reports a failed reopen separately', async () => {
    const m = fixture(platform);
    m.control.closeAndWait = async () => false;
    await m.afterAdd();
    await m.click();
    assert.equal(m.state().state, 'manual');
    assert.deepEqual(m.events, []);
    const failed = fixture(platform, { reopen: async () => false });
    await failed.afterAdd();
    await failed.click();
    assert.equal(failed.state().state, 'failed');
    failed.reached();
    for (const active of [null, failed.target, { ...failed.target, started: 11, file: 'elsewhere' }]) {
      failed.control.inspect = async () => active;
      await failed.recheck();
      assert.equal(failed.state().state, 'failed');
    }
    failed.control.inspect = async () => ({ ...failed.target, started: 11 });
    await failed.recheck();
    assert.equal(failed.state(), null);
    assert.deepEqual(failed.events, ['close', 'exit', 'verify']);
  });

  test('native adapter uses only the requested graceful operation and requires exit', async () => {
    const m = fixture(platform);
    const calls = [];
    const control = processControl({ platform, systemRoot: 'C:\\Windows', execute(file, args, opts, reply) {
      const op = JSON.parse(opts.env.CALL_MD_OPERATION);
      calls.push(op.action);
      assert.equal(opts.windowsHide, true);
      assert.ok(!args.join(' ').includes(m.target.file));
      assert.equal(file, '/usr/bin/osascript');
      assert.match(args.at(-1), /app\.terminate/);
      assert.doesNotMatch(args.at(-1), /tell application|forceTerminate/i);
      reply(null, op.action === 'inspect' ? JSON.stringify(m.target) : 'false');
    } });
    assert.deepEqual(await control.inspect(), m.target);
    assert.equal(await control.closeAndWait(m.target, Date.now() + EXIT_MS), false);
    assert.equal(await control.canReopen(m.target), false);
    assert.deepEqual(calls, ['inspect', 'close', 'verify']);
  });
});

for (const id of ['com.openai.chat', 'com.openai.codex']) {
  test(`AppKit identifies ChatGPT with ${id} and only quits on a click`, async () => {
    const { target } = fixture();
    const events = [];
    const bundleURL = { URLByResolvingSymlinksInPath: { path: target.file } };
    const app = {
      bundleIdentifier: id, localizedName: 'ChatGPT', bundleURL,
      processIdentifier: target.pid, launchDate: { timeIntervalSince1970: target.started },
      get terminate() { events.push('quit'); this.isTerminated = true; return true; },
    };
    const apps = {
      get count() { return app.isTerminated ? 0 : 1; },
      objectAtIndex: () => app,
    };
    const bundle = {
      isNil: () => false, bundleIdentifier: id, bundleURL,
      objectForInfoDictionaryKey: key => key === 'CFBundleName' ? 'ChatGPT' : undefined,
    };
    // Run the shipped JavaScript against fake AppKit objects, without invoking osascript.
    const control = processControl({ platform: 'darwin', execute(file, args, opts, reply) {
      const $ = {
        NSProcessInfo: { processInfo: { environment: { objectForKey: name => opts.env[name] } } },
        NSWorkspace: { sharedWorkspace: { runningApplications: apps } },
        NSBundle: { bundleWithPath: path => path === target.file ? bundle : { isNil: () => true } },
        NSRunningApplication: { runningApplicationWithProcessIdentifier: pid => ({ isNil: () => pid === target.pid && app.isTerminated }) },
      };
      const ObjC = { import() {}, unwrap: value => value };
      reply(null, vm.runInNewContext(args.at(-1) + '\nrun()', { $, ObjC }));
    } });
    assert.deepEqual(await control.inspect(), target);
    app.localizedName = 'Codex';
    assert.equal(await control.inspect(), null);
    app.localizedName = 'ChatGPT';
    const m = fixture('darwin', { control, now: Date.now, reopen: async file => { events.push(file); return true; } });
    await m.afterAdd();
    await m.recheck();
    assert.equal(m.state().state, 'running');
    assert.deepEqual(events, []);
    await m.click();
    assert.deepEqual(events, ['quit', target.file]);
    assert.equal(m.state().state, 'done');
  });
}

test('Windows accepts only literal null as absent and never offers an unverified restart', async () => {
  for (const installed of [true, false]) {
    let locks = 0;
    const m = fixture('win32', { installed: () => installed, lock: () => { locks++; return () => {}; } });
    for (const value of [null, false, 0, '', 'null', undefined, [], {}, { product: 'ChatGPT' }, m.target,
      { ...m.target, started: '1234', family: 'OpenAI.Codex' }, { ...m.target, family: 'OpenAI.ChatGPT-Desktop' }]) {
      m.control.inspect = async () => value;
      await m.afterAdd();
      const expected = value === null ? (installed ? 'ready' : 'codex') : 'manual';
      assert.equal(m.state().state, expected);
      m.control.inspect = async () => null;
      await m.recheck();
      m.advance(EXIT_MS);
      await m.click();
      assert.equal(m.state().state, expected);
      assert.deepEqual(m.events, []);
    }
    m.control.inspect = async () => { throw new Error('incomplete scan'); };
    await m.afterAdd();
    await m.click();
    assert.equal(m.state().state, 'manual');
    assert.equal(locks, 0);
    assert.deepEqual(m.events, []);
  }
});

test('Windows inspection rejects failed or malformed scans and cannot dispatch process control', async () => {
  const target = fixture('win32').target;
  let scans = 0, output = 'null\r\n', error = null;
  const control = processControl({ platform: 'win32', systemRoot: 'C:\\Windows', execute(file, args, opts, reply) {
    scans++;
    assert.equal(opts.windowsHide, true);
    assert.doesNotMatch(args.at(-1), /CloseMainWindow|WaitForExit|taskkill|Stop-Process|Start-Process/i);
    assert.match(args.at(-1), /GetProcessesByName/);
    reply(error, output);
  } });
  assert.equal(await control.inspect(), null);
  error = new Error('incomplete scan');
  await assert.rejects(control.inspect(), /unverified/);
  error = null;
  for (output of [undefined, null, '', 'false', '0', '""', '"null"', 'null\nnull', '[]', '{', '{}', JSON.stringify(target)]) {
    await assert.rejects(control.inspect(), /unverified/);
  }
  const before = scans;
  assert.equal(await control.closeAndWait(target, Date.now() + EXIT_MS), false);
  assert.equal(await control.canReopen(target), false);
  assert.equal(scans, before);
});

test('two distinct offers for one instance across profiles cannot both observe exit and relaunch', async () => {
  const slot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'restart-')), 'instance');
  const options = { lock: () => acquire(slot) };
  const a = fixture('darwin', options), b = fixture('darwin', options);
  const work = deferred(), closing = deferred();
  a.control.closeAndWait = async () => { closing.resolve(); return work.promise; };
  await a.afterAdd();
  const click = a.click();
  await closing.promise;
  await b.afterAdd();
  await b.click();
  await a.afterAdd();
  assert.equal(a.state().state, 'restarting');
  assert.equal(b.state().state, 'manual');
  work.resolve(true);
  await click;
  await b.click();
  assert.deepEqual(a.events, ['verify', 'open']);
  assert.deepEqual(b.events, []);
  assert.ok(!fs.existsSync(slot));
});

test('Linux, Codex alone and disconnected profiles never control an app', async () => {
  for (const [platform, installed, connected, expected] of [
    ['linux', true, true, 'hint'], ['linux', false, true, 'codex'], ['win32', false, true, 'codex'], ['darwin', true, false, undefined],
  ]) {
    const m = fixture(platform, { installed: () => installed, connected: () => connected });
    let checks = 0;
    m.control.inspect = async () => { checks++; return null; };
    await m.afterAdd();
    assert.equal(m.state()?.state, expected);
    assert.equal(checks, platform === 'win32' ? 1 : 0);
    await m.click();
    assert.deepEqual(m.events, []);
  }
});

test('cancellation during final verification aborts the helper and suppresses late launch', async () => {
  const m = fixture();
  const late = deferred(), checking = deferred();
  m.control.canReopen = (_, signal) => { checking.resolve(signal); return late.promise; };
  await m.afterAdd();
  const click = m.click();
  const signal = await checking.promise;
  m.clear();
  late.resolve(true);
  await click;
  assert.equal(signal.aborted, true);
  assert.equal(m.state(), null);
  assert.deepEqual(m.events, ['close', 'exit']);
});

test('an active connection change can offer again after Later and use clears a ready hint', async () => {
  const m = fixture();
  await m.afterAdd();
  m.dismiss(m.state().id);
  assert.equal(m.state(), null);
  await m.afterAdd();
  assert.equal(m.state().state, 'running');
  m.control.inspect = async () => null;
  await m.afterAdd();
  assert.equal(m.state().state, 'ready');
  m.reached();
  assert.equal(m.state(), null);
  assert.deepEqual(m.events, []);
});

test('an observed manual restart clears the timeout hint without reopening the replacement', async () => {
  const m = fixture();
  m.control.closeAndWait = async () => false;
  await m.afterAdd();
  await m.click();
  await m.recheck();
  assert.equal(m.state().state, 'manual');
  m.control.inspect = async () => ({ ...m.target, started: 42 });
  await m.recheck();
  assert.equal(m.state(), null);
  assert.deepEqual(m.events, []);
});
