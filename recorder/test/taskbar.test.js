'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Taskbar = require('../lib/taskbar');

test('Windows clears the overlay once at startup and only updates tasks as recording changes', () => {
  const overlays = [], lists = [];
  const bar = Taskbar.createTaskbar({
    win: { setOverlayIcon: (...args) => overlays.push(args) },
    app: { setUserTasks: tasks => { lists.push(tasks); return true; } },
    program: 'Call.md.exe', args: ['"app folder/main.js"'], log: assert.fail,
  });
  assert.deepEqual(overlays, [[null, '']]);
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
  assert.deepEqual(overlays, [[null, '']]);
});

test('a failed overlay clear does not block Windows tasks or retry during recording', () => {
  let clears = 0;
  const actions = [];
  const bar = Taskbar.createTaskbar({
    win: { setOverlayIcon() { clears++; throw new Error('unavailable'); } },
    app: { setUserTasks(tasks) { actions.push(tasks[0].title); return true; } },
    program: 'Call.md.exe', args: [], log() {},
  });
  bar.update('paused');
  bar.update('idle');
  assert.equal(clears, 1);
  assert.deepEqual(actions, ['Stop Recording', 'New Recording']);
});

test('a jump list action during launch waits for the recorder, and Quit uses the same coordinator', () => {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const calls = [];
  let cancelled = 0;
  const context = {
    Taskbar,
    quitting: false, exiting: false, recorder: { status: 'idle' },
    openSettings: () => calls.push('settings'), recordAction: () => calls.push('start'),
    stopAction: () => calls.push('stop'), callOffQuit() { cancelled++; }, report: assert.fail,
    requestQuit: async options => calls.push(options.fromMenu ? 'quit' : 'wrong route'),
  };
  const fn = source.match(/const pendingTasks = [\s\S]*?function runTask\(action\) \{[\s\S]*?\n\}/)[0];
  vm.runInNewContext(fn, context);
  context.runTask('settings');
  context.runTask('start');
  assert.deepEqual(calls, []);
  vm.runInNewContext(source.match(/tasksReady = true;\s*for \(const task of pendingTasks.*;/)[0], context);
  cancelled = 0;
  context.runTask('stop'); // stale
  context.recorder.status = 'recording';
  context.runTask('start'); // stale
  assert.equal(cancelled, 0);
  context.runTask('stop');
  context.runTask('quit');
  assert.deepEqual(calls, ['settings', 'start', 'stop', 'quit']);
  assert.equal(Taskbar.command(['app', '--taskbar-action=start', '--taskbar-action=quit']), null);
  assert.equal(Taskbar.command(['--taskbar-action=other']), null);
  assert.equal(Taskbar.command(['--taskbar-action=quit']), 'quit');
});

test('installed task links use the packaged executable and exit after handoff even if the app has quit', () => {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const execPath = 'C:\\Program Files\\Call.md\\Call.md.exe';
  const tasks = new Map();
  const context = {
    app: { setUserTasks(list) { for (const item of list) tasks.set(item.title, item); return true; } },
    IS_WIN: true, Taskbar, taskbar: null, standaloneAppPath: () => 'C:\\Program Files\\Call.md',
    appWindow: { window: () => ({ setOverlayIcon() {} }) },
    log: assert.fail, process: { execPath, defaultApp: true },
  };
  const config = source.match(/const args = standaloneAppPath\(\) [^\n]+\n +taskbar = Taskbar.createTaskbar\(.*;/)[0];
  vm.runInNewContext(config, context);
  context.taskbar.update('idle');
  context.taskbar.update('paused');
  assert.equal(tasks.size, 4);
  const branch = source.slice(source.indexOf('const taskbarAction ='), source.indexOf("  app.on('second-instance'")) + '  throw Error("Unexpected boot"); }';
  for (const { program, arguments: flag } of tasks.values()) {
    assert.equal(program, execPath);
    assert.match(flag, /^--taskbar-action=(start|stop|settings|quit)$/);
    for (const acquired of [true, false]) {
      const effects = [];
      const app = {
        requestSingleInstanceLock(data) { effects.push(data.taskbarAction); return acquired; },
        exit(code) { effects.push(code); },
      };
      vm.runInNewContext(branch, { Taskbar, IS_WIN: true, app, process: { argv: [program, 'main.js', flag] } });
      assert.deepEqual(effects, [flag.split('=')[1], 0]);
    }
  }
});

test('a rejected jump list retries on an unchanged tray refresh until published', () => {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  let attempts = 0;
  const overlays = [];
  const taskbar = Taskbar.createTaskbar({
    win: { setOverlayIcon: (...args) => overlays.push(args) }, app: { setUserTasks() { return ++attempts > 1; } },
    program: 'Call.md.exe', args: [], log() {},
  });
  const context = { taskbar, tray: {}, recorder: {}, auth: {}, trayKey: '{"status":"idle"}',
    menuState: () => ({ status: 'idle' }), report: assert.fail };
  vm.runInNewContext(source.slice(source.indexOf('function refreshTray('), source.indexOf('function dockMenuItems(')), context);
  context.refreshTray();
  context.refreshTray();
  context.refreshTray();
  assert.equal(attempts, 2);
  assert.deepEqual(overlays, [[null, '']]);
});

for (const [action, status] of [['start', 'starting'], ['start', 'stopping'], ['stop', 'stopping'], ['stop', 'idle']]) {
  test('a stale taskbar ' + action + ' while ' + status + ' leaves Stop and Quit pending', () => {
    const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
    const wait = { id: 2, timer: 72 };
    const context = {
      IS_WIN: true, Taskbar, tasksReady: true, quitting: false, exiting: false, recorder: { status },
      quitPending: wait, quitGeneration: 2, clearInterval: assert.fail, setPill: assert.fail,
      recordAction: assert.fail, stopAction: assert.fail, app: new (require('node:events').EventEmitter)(),
    };
    const run = source.match(/function runTask\(action\) \{[\s\S]*?\n\}/)[0];
    const cancel = source.match(/function callOffQuit\(why\) \{[\s\S]*?\n\}/)[0];
    const listener = source.slice(source.indexOf("app.on('second-instance'"), source.indexOf("app.on('window-all-closed'"));
    vm.runInNewContext([run, cancel, listener].join('\n'), context);
    context.app.emit('second-instance', {}, ['Call.md.exe'], '', { taskbarAction: action });
    assert.equal(context.quitPending, wait);
    assert.equal(context.quitGeneration, 2);
  });
}
