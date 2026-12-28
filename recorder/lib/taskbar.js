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

// Windows can refuse the list for as long as Call.md runs, and state updates come about once a second. So a refused
// list is offered again after these waits (the last one repeats), or at once when the recording starts or ends.
const RETRY_MS = [10_000, 60_000, 600_000];

function createTaskbar({ app, win, program, args, log, now = () => performance.now() }) {
  // Clear any overlay left by an earlier version without blocking startup or the jump list.
  try { win.setOverlayIcon(null, ''); }
  catch (error) { log('warn', 'Could not clear the Windows taskbar overlay', { error: error.message }); }

  let previousTasks;
  let asked, tries = 0, nextAt = 0;
  let refusal = null; // why Windows refused last time: logged once, until its answer changes
  function update(status) {
    const recording = live(status);
    if (asked !== recording) {
      asked = recording;
      tries = 0;
      nextAt = 0;
    }
    if (previousTasks === recording || now() < nextAt) return;
    const commands = [recording ? ['stop', 'Stop Recording'] : ['start', 'New Recording'],
      ['settings', 'Settings'], ['quit', 'Quit Call.md']];
    let why = null;
    try {
      const ok = app.setUserTasks(commands.map(([action, title]) => ({
        program, arguments: [...args, prefix + action].join(' '),
        iconPath: program, iconIndex: 0, title, description: title,
      })));
      if (!ok) why = 'refused';
    } catch (error) {
      why = String(error?.message || 'failed');
    }
    if (why) {
      nextAt = now() + RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)];
      if (why !== refusal) log('warn', 'Windows did not accept the taskbar tasks', { error: why });
    } else {
      previousTasks = recording;
      if (refusal) log('info', 'Windows accepted the taskbar tasks again');
    }
    refusal = why;
  }
  return { update };
}

module.exports = { command, eligible, createTaskbar, prefix };
