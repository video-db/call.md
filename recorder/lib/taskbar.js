'use strict';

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
function eligible(action, status) {
  if (action === 'start') return status === 'idle';
  if (action === 'stop') return live(status);
  return actions.has(action);
}

function createTaskbar({ app, win, program, args, log }) {
  // Clear any overlay left by an earlier version without blocking startup or the jump list.
  try { win.setOverlayIcon(null, ''); }
  catch (error) { log('warn', 'Could not clear the Windows taskbar overlay', { error: error.message }); }

  let previousTasks;
  function update(status) {
    const recording = live(status);
    if (previousTasks === recording) return;
    const commands = [recording ? ['stop', 'Stop Recording'] : ['start', 'New Recording'],
      ['settings', 'Settings'], ['quit', 'Quit Call.md']];
    const ok = app.setUserTasks(commands.map(([action, title]) => ({
      program, arguments: [...args, prefix + action].join(' '),
      iconPath: program, iconIndex: 0, title, description: title,
    })));
    if (ok) previousTasks = recording;
    else log('warn', 'Windows did not accept the taskbar tasks');
  }
  return { update };
}

module.exports = { command, eligible, createTaskbar, prefix };
