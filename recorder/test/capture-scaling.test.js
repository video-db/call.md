'use strict';

// Windows: the capture program must see a scaled display's real pixels from its first run, and only that program gets
// the setting for it. These run the pinned SDK's own start with a stand-in program, so they also fail when an SDK
// starts it in another way. What Windows makes of the setting is checked on Windows itself.
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { BinaryManager } = require(path.join(__dirname, '../node_modules/videodb/dist/capture/binaryManager.js')); // not in its exports
const { parseLine } = require('../lib/capture-log');
const { withCapturePin } = require('../lib/capture');

const NAME = '__COMPAT_LAYER';
// Answers the SDK's first command with the setting it was started with, then waits to be ended.
const PROGRAM = `
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { commandId } = JSON.parse(line.slice('videodb_recorder|'.length));
    const result = { capabilities: { layer: process.env.${NAME} ?? null } };
    console.log('videodb_recorder|' + JSON.stringify({ type: 'response', commandId, status: 'success', result }));
  });`;
/** What another program started now would get. */
const other = () => spawnSync(process.execPath, ['-p', `process.env.${NAME} ?? null`], { encoding: 'utf8' }).stdout.trim();

function setLayer(t, value) {
  const was = process.env[NAME];
  const put = (v) => (v === undefined ? delete process.env[NAME] : (process.env[NAME] = v));
  put(value);
  t.after(() => put(was));
}

/** Ends the stand-in program and waits for the SDK to notice. */
async function end(binary) {
  binary.stopping = true;
  binary.stopHealthCheck();
  if (!binary.process) return;
  const closed = new Promise((resolve) => binary.once('shutdown', resolve));
  binary.process.kill('SIGKILL');
  await closed;
}

function manager(t, { platform = 'win32', command = process.execPath, installed = true, pin = withCapturePin } = {}) {
  for (const name of ['log', 'warn', 'error']) if (!console[name].mock) t.mock.method(console, name, () => {});
  const binaryManager = new BinaryManager({ restartOnError: false });
  binaryManager.installer.isInstalled = () => installed;
  binaryManager.installer.install = async () => {};
  binaryManager.getBinaryCommand = () => ({ command, args: ['-e', PROGRAM] });
  pin?.({ binaryManager }, platform);
  t.after(() => end(binaryManager));
  return binaryManager;
}

test('Windows: the capture program starts with HighDpiAware, and a program started right after it does not', async (t) => {
  setLayer(t, undefined);
  const binary = manager(t);
  const started = binary.start();
  assert.equal(NAME in process.env, false, 'put back in the same step');
  assert.equal(other(), 'null');
  await started;
  assert.equal(binary.capabilities.layer, 'HighDpiAware');
});

test('Windows: compatibility settings that are there already are kept, and put back as they were', async (t) => {
  for (const [old, given] of [['RunAsInvoker', 'RunAsInvoker HighDpiAware'], ['RunAsInvoker highdpiaware', 'RunAsInvoker highdpiaware']]) {
    setLayer(t, old);
    const binary = manager(t);
    const started = binary.start();
    assert.equal(process.env[NAME], old);
    await started;
    assert.equal(binary.capabilities.layer, given);
  }
});

test('Windows: a capture program that cannot be started leaves nothing behind', async (t) => {
  for (const old of [undefined, 'RunAsInvoker']) {
    setLayer(t, old);
    const failed = manager(t, { command: 'not\0possible' }).start(); // spawn itself throws
    assert.equal(process.env[NAME], old, 'before anything else runs');
    await assert.rejects(failed);
    // The SDK installs the program first: the failure comes later, on its own.
    await assert.rejects(manager(t, { command: 'not\0possible', installed: false }).start());
    assert.equal(process.env[NAME], old);
  }
});

test('Windows: every start of one client gets the setting, also after the SDK installed the program first', async (t) => {
  setLayer(t, undefined);
  const binary = manager(t, { installed: false });
  for (let i = 0; i < 2; i += 1) {
    await binary.start();
    assert.equal(binary.capabilities.layer, 'HighDpiAware');
    assert.equal(NAME in process.env, false);
    await end(binary);
  }
});

test('Windows: an SDK that starts the program in another way still starts it, with one line in the log a launch', async (t) => {
  setLayer(t, undefined);
  const says = () => console.warn.mock.calls.map((c) => parseLine(c.arguments)).filter((l) => /scaled displays/.test(l?.line));
  const file = require.resolve('../lib/capture');
  const fresh = () => {
    delete require.cache[file]; // a new launch
    return require(file).withCapturePin;
  };
  t.after(() => delete require.cache[file]);

  // It works out the program's path itself.
  const pin = fresh();
  for (let i = 0; i < 2; i += 1) {
    const binary = manager(t, { pin: null });
    Object.defineProperty(binary, 'getBinaryCommand', { value: undefined, writable: true });
    pin({ binaryManager: binary }, 'win32');
    await null;
    assert.equal(binary.getBinaryCommand, undefined);
    assert.equal(says().length, 1);
  }

  // It asks for the command, and starts the program some time later.
  console.warn.mock.resetCalls();
  const late = manager(t, { pin: null });
  late.start = async function start() {
    this.getBinaryCommand();
    await new Promise((resolve) => setImmediate(resolve));
    this.process = null;
    return NAME in process.env;
  };
  fresh()({ binaryManager: late }, 'win32');
  const started = late.start();
  assert.equal(NAME in process.env, false, 'not left behind while the SDK waits');
  assert.equal(await started, false);
  assert.equal(says().length, 1);
});

test('every client Call.md makes goes through withCapturePin, whatever it is for', () => {
  const lib = path.join(__dirname, '../lib');
  const made = fs.readdirSync(lib).filter((f) => f.endsWith('.js')).flatMap((f) => fs.readFileSync(path.join(lib, f), 'utf8').match(/.*new [\w.]*CaptureClient\(.*/g) || []);
  assert.ok(made.length >= 4, 'a call, the list of displays and windows, the call watch, and sending after a launch');
  for (const line of made) assert.match(line, /withCapturePin\(new /);
});

test('a Mac and Linux start the capture program as before', async (t) => {
  setLayer(t, undefined);
  for (const platform of ['darwin', 'linux']) {
    const binary = manager(t, { platform });
    await binary.start();
    assert.equal(binary.capabilities.layer, null);
  }
});
