'use strict';
require('./temp.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { offerMove } = require('../lib/mac-move');

/** Stand-ins for Electron's app and dialog, and for main.js's settings, log and exit. */
function setup({ response = 0, moves = true, throws = false, inApplications = false, declined = null, isMac = true, installed = true } = {}) {
  const calls = [];
  const settings = { move_declined: declined };
  const app = {
    getPath: () => '/Users/me/Downloads/Call.md.app/Contents/MacOS/Call.md',
    isInApplicationsFolder: () => inApplications,
    focus: () => calls.push('focus'),
    // Electron's own mover: on success it asks this process to quit and schedules the copy's opening after exit. It
    // does not exit the process itself: main.js's before-quit handler may cancel that quit.
    moveToApplicationsFolder: () => {
      calls.push('move');
      if (throws) throw new Error('refused');
      return moves;
    },
  };
  const dialog = { showMessageBox: async () => { calls.push('ask'); return { response }; } };
  const input = { isMac, installed, app, dialog, getSettings: () => settings, setSettings: (p) => { calls.push('save'); Object.assign(settings, p); }, log: (...a) => calls.push(`log:${a[1]}`), exit: () => calls.push('exit') };
  return { calls, settings, run: () => offerMove(input) };
}

test('a successful move exits for real, so the copy in Applications opens at once', async () => {
  const t = setup();
  assert.equal(await t.run(), 'moved');
  assert.deepEqual(t.calls, ['focus', 'ask', 'move', 'log:moved to Applications; exiting so the copy there opens', 'exit']);
});

test('exit comes after the move and only once, and never when the move did not happen', async () => {
  const ok = setup();
  await ok.run();
  assert.equal(ok.calls.filter((c) => c === 'exit').length, 1);
  assert.ok(ok.calls.indexOf('exit') > ok.calls.indexOf('move'));
  for (const bad of [setup({ moves: false }), setup({ throws: true })]) {
    assert.equal(await bad.run(), 'failed');
    assert.ok(!bad.calls.includes('exit'), 'Call.md goes on starting from where it is');
  }
});

test('Not Now keeps this copy where it is and is not asked again for it', async () => {
  const t = setup({ response: 1 });
  assert.equal(await t.run(), 'declined');
  assert.deepEqual(t.calls, ['focus', 'ask', 'save']);
  assert.equal(t.settings.move_declined, '/Users/me/Downloads/Call.md.app/Contents/MacOS/Call.md');
  assert.equal(await setup({ response: 0, declined: t.settings.move_declined }).run(), null);
});

test('nothing is asked off the Mac, outside an installed app, or once the copy is in Applications', async () => {
  for (const t of [setup({ isMac: false }), setup({ installed: false }), setup({ inApplications: true })]) {
    assert.equal(await t.run(), null);
    assert.deepEqual(t.calls, []);
  }
});

test('main.js uses it, and leaves boot only after the exit it asks for', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /require\('\.\/lib\/mac-move'\)/);
  assert.match(src, /offerMove\(\{[^}]*exit: \(\) => \{ exiting = true; app\.exit\(0\); \}/s);
  assert.doesNotMatch(src, /app\.moveToApplicationsFolder\(\)\) return;/, 'a bare return would leave the process running');
});
