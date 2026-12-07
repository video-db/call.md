'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPreviews } = require('../lib/previews');

const shot = (url) => ({ isEmpty: () => !url, toDataURL: () => url });
function fakes({ allowed = true, sources = null } = {}) {
  const calls = [];
  const capturer = {
    getSources: async (opts) => {
      calls.push(opts);
      return (
        sources || [
          { id: 'screen:1:0', display_id: '1', name: 'Entire screen', thumbnail: shot('data:screen1') },
          { id: 'window:9:0', name: 'Zoom Meeting', thumbnail: shot('data:zoom') },
          { id: 'window:8:0', name: 'Inbox', thumbnail: shot('data:inbox-a') },
          { id: 'window:7:0', name: 'Inbox', thumbnail: shot('data:inbox-b') },
        ]
      );
    },
  };
  const screen = { getAllDisplays: () => [{ id: 1, size: { width: 1512, height: 982 }, scaleFactor: 2 }] };
  return { previews: createPreviews({ capturer, screen, allowed: () => allowed }), calls };
}

test('pictures of each display (with its size) and of each window whose title is its own', async () => {
  const { previews } = fakes();
  const got = await previews.capture([{ id: 'display:1' }], [
    { token: 'z', title: 'Zoom Meeting' },
    { token: 'i', title: 'Inbox' },
  ]);
  assert.deepEqual(got.displays['display:1'], { image: 'data:screen1', size: '3024 × 1964' });
  assert.equal(got.windows.z, 'data:zoom');
  assert.equal(got.windows.i, undefined, 'two windows called Inbox: no picture rather than maybe the wrong one');
});

test('without Screen Recording nothing is taken; fresh pictures are reused, and dropped when the chooser closes', async () => {
  const off = fakes({ allowed: false });
  assert.deepEqual(await off.previews.capture([{ id: 'display:1' }], []), { displays: {}, windows: {} });
  assert.equal(off.calls.length, 0);
  const { previews, calls } = fakes();
  await previews.capture([{ id: 'display:1' }], []);
  await previews.capture([{ id: 'display:1' }], []);
  assert.equal(calls.length, 1, 'taken once within a few seconds');
  previews.clear();
  await previews.capture([{ id: 'display:1' }], []);
  assert.equal(calls.length, 2);
});
