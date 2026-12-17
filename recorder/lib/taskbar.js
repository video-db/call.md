'use strict';

const { encodePng } = require('./icons');

const prefix = '--taskbar-action=';
const actions = new Set(['start', 'stop', 'settings', 'quit']);

function command(argv) {
  const args = argv.filter(arg => arg.startsWith(prefix));
  const action = args.length === 1 && args[0].slice(prefix.length);
  return actions.has(action) ? action : null;
}

function live(status) {
  return status === 'recording' || status === 'paused';
}

// A task can be clicked just as the recording changes. Never reinterpret a stale Start as Pause.
function dispatch(action, status, handlers) {
  if (!actions.has(action)) return;
  if (action === 'start' && status !== 'idle') return;
  if (action === 'stop' && !live(status)) return;
  return handlers[action]();
}

function dot() {
  const pixels = Buffer.alloc(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const alpha = Math.max(0, Math.min(1, 6.5 - Math.hypot(x - 7.5, y - 7.5)));
      pixels.set([255, 59, 48, Math.round(255 * alpha)], 4 * (16 * y + x));
    }
  }
  return encodePng(16, 16, pixels);
}

function createTaskbar({ app, win, program, args, nativeImage, log }) {
  const overlay = nativeImage.createFromBuffer(dot());
  let previous;
  let previousTasks;
  function update(status) {
    const recording = live(status);
    if (previous !== recording) {
      win.setOverlayIcon(recording ? overlay : null, recording ? 'Recording' : '');
      previous = recording;
    }
    const stop = recording;
    if (previousTasks === stop) return;
    const commands = [stop ? ['stop', 'Stop Recording'] : ['start', 'New Recording'],
      ['settings', 'Settings'], ['quit', 'Quit Call.md']];
    const ok = app.setUserTasks(commands.map(([action, title]) => ({
      program, arguments: [...args, prefix + action].join(' '),
      iconPath: program, iconIndex: 0, title, description: title,
    })));
    if (ok) previousTasks = stop;
    else log('warn', 'Windows did not accept the taskbar tasks');
  }
  return { update };
}

module.exports = { command, dispatch, createTaskbar, prefix };
