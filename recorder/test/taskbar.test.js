'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Taskbar = require('../lib/taskbar');

test('Windows tasks and red overlay follow recording state, including pause and stop', () => {
  const overlays = [], lists = [];
  const bar = Taskbar.createTaskbar({
    win: { setOverlayIcon: (...args) => overlays.push(args) },
    app: { setUserTasks: tasks => { lists.push(tasks); return true; } },
    nativeImage: { createFromBuffer: png => png }, program: 'Call.md.exe', args: ['"app folder/main.js"'], log: assert.fail,
  });
  for (const state of ['idle', 'idle', 'starting', 'recording', 'recording', 'paused', 'recording', 'stopping', 'idle']) bar.update(state);
  assert.deepEqual(lists.map(list => list.map(t => t.title)), [
    ['New Recording', 'Settings', 'Quit Call.md'], ['Stop Recording', 'Settings', 'Quit Call.md'],
    ['New Recording', 'Settings', 'Quit Call.md'],
  ]);
  for (const task of lists.flat()) {
    assert.equal(task.program, 'Call.md.exe');
    assert.equal(task.iconPath, task.program);
    assert.match(task.arguments, /^"app folder\/main.js" --taskbar-action=(start|stop|settings|quit)$/);
  }
  assert.deepEqual(overlays.map(([icon, text]) => [!!icon, text]), [
    [false, ''], [true, 'Recording'], [false, ''],
  ]);
  assert.equal(overlays[1][0].readUInt32BE(16), 16);
});

test('a jump list action during launch waits for the recorder, and Quit uses the same coordinator', () => {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const calls = [];
  const context = {
    Taskbar, IS_WIN: true, process: { argv: ['app', '--taskbar-action=settings'] },
    quitting: false, exiting: false, recorder: { status: 'idle' },
    openSettings: () => calls.push('settings'), recordAction: () => calls.push('start'),
    stopAction: () => calls.push('stop'), callOffQuit() {}, report: assert.fail,
    requestQuit: async options => calls.push(options.fromMenu ? 'quit' : 'wrong route'),
  };
  const fn = source.match(/const pendingTasks = [\s\S]*?function runTask\(action\) \{[\s\S]*?\n\}/)[0];
  vm.runInNewContext(fn, context);
  context.runTask('start');
  assert.deepEqual(calls, []);
  vm.runInNewContext(source.match(/tasksReady = true;\s*for \(const task of pendingTasks.*;/)[0], context);
  context.runTask('stop'); // stale
  context.recorder.status = 'recording';
  context.runTask('start'); // stale
  context.runTask('stop');
  context.runTask('quit');
  assert.deepEqual(calls, ['settings', 'start', 'stop', 'quit']);
  assert.equal(Taskbar.command(['app', '--taskbar-action=start', '--taskbar-action=quit']), null);
  assert.equal(Taskbar.command(['--taskbar-action=other']), null);
  assert.equal(Taskbar.command(['--taskbar-action=quit']), 'quit');
});
