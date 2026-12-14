'use strict';

/**
 * Which app holds the VideoDB recorder when Call.md's cannot start because
 * another one runs (only one may run per person on a Mac). The capture
 * program runs from inside the app that started it
 * (/Applications/Record.md.app/Contents/.../VideoDBCapture.app/...), so the
 * outermost app in its path names that app. Only the process list's paths
 * are read; nothing is sent anywhere.
 */

const { execFile } = require('child_process');

const CAPTURE = '/VideoDBCapture.app/Contents/MacOS/capture';

/** The app's name from a capture program's path, or null when it runs outside an app (a development copy). */
function ownerOf(command) {
  const at = String(command || '').indexOf(CAPTURE);
  if (at < 0) return null;
  const outer = /\/([^/]+)\.app\/Contents\//.exec(String(command).slice(0, at));
  return outer && outer[1] !== 'VideoDBCapture' ? outer[1] : null;
}

/**
 * The app running a capture program that is not ours, or null. own: the path
 * of Call.md's own capture program, left out. list(): the process list's
 * command lines (ps), replaceable in tests.
 */
async function recorderOwner({ own = '', list = listCommands } = {}) {
  let lines = [];
  try {
    lines = await list();
  } catch {
    return null;
  }
  for (const line of lines) {
    if (!line.includes(CAPTURE) || (own && line.includes(own))) continue;
    const name = ownerOf(line);
    if (name) return name;
  }
  return null;
}

function listCommands() {
  return new Promise((resolve, reject) => {
    execFile('/bin/ps', ['-axo', 'command='], { maxBuffer: 4 * 1024 * 1024, timeout: 3000 }, (error, out) => (error ? reject(error) : resolve(String(out).split('\n'))));
  });
}

/** What the controls say: the app by name when it is known. */
function busyText(name) {
  return name
    ? `${name} is using the VideoDB recorder. Quit ${name}, then record.`
    : 'Another VideoDB recorder is already using the microphone. Quit Record.md, Pair Programmer or any other VideoDB recorder, then try again.';
}

module.exports = { recorderOwner, ownerOf, busyText };
