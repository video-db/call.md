'use strict';

// Screen sharing on a Mac, from the windows on screen: each call app's own sharing window, and nothing else.

const test = require('node:test');
const assert = require('node:assert/strict');
const SS = require('../lib/screen-share');

const call = [
  { app: 'zoom.us', title: 'Zoom Meeting', layer: 0, width: 1280, height: 800 },
  { app: 'Google Chrome', title: 'Weekly sync - Google Meet', layer: 0, width: 1440, height: 900 },
  { app: 'Slack', title: 'Huddle: #design - Slack', layer: 0, width: 1200, height: 800 },
  { app: 'Window Server', title: 'Menubar', layer: 24, width: 1920, height: 30 },
];
const sharing = (w) => SS.sharingFrom({ platform: 'darwin', windows: [...call, w] });

test('Zoom: its share toolbar or status bar window', () => {
  assert.equal(sharing({ app: 'zoom.us', title: 'zoom share toolbar window', layer: 3, width: 420, height: 52 }), true);
  assert.equal(sharing({ app: 'zoom.us', title: 'zoom share statusbar window', layer: 3, width: 300, height: 30 }), true);
  assert.equal(SS.sharingWindow([{ app: 'zoom.us', title: 'zoom share toolbar window' }]), 'zoom');
  assert.equal(sharing({ app: 'zoom.us', title: 'zoom floating video window', layer: 3, width: 300, height: 200 }), false, 'a minimised meeting is not a share');
  assert.equal(sharing({ app: 'Notes', title: 'zoom share toolbar window' }), false, 'only Zoom’s own window');
});

test("Meet and other web calls: the browser's \"… is sharing\" bar, in Chrome, Edge, Brave or Arc", () => {
  // As Chrome titled it in a real share of a window (layer 25).
  assert.equal(sharing({ app: 'Google Chrome', title: 'http://127.0.0.1:8765 is sharing a window.', layer: 25, width: 401, height: 55 }), true);
  for (const title of ['meet.google.com is sharing your screen.', 'meet.google.com is sharing your screen and audio.', 'meet.google.com is sharing a window and audio.', 'meet.google.com is sharing a Chrome tab.', 'teams.microsoft.com is sharing a Microsoft Edge tab.']) {
    assert.equal(SS.sharingWindow([{ app: 'Google Chrome', title }]), 'browser', title);
  }
  for (const app of ['Microsoft Edge', 'Brave Browser', 'Arc', 'Google Chrome Canary', 'Chromium']) {
    assert.equal(SS.sharingWindow([{ app, title: 'meet.google.com is sharing your screen.' }]), 'browser', app);
  }
  assert.equal(sharing({ app: 'Google Chrome', title: 'Choose what to share with meet.google.com', layer: 0 }), false, 'the picker is not a share yet');
  assert.equal(sharing({ app: 'Google Chrome', title: 'Who is sharing your screen? - Google Search', layer: 0 }), false, 'a page about sharing');
  assert.equal(sharing({ app: 'Safari', title: 'meet.google.com is sharing your screen.' }), false, 'Safari has no such bar');
});

test("Teams: its sharing control bar", () => {
  assert.equal(SS.sharingWindow([{ app: 'Microsoft Teams', title: 'Sharing control bar | Microsoft Teams', layer: 3 }]), 'teams');
  assert.equal(SS.sharingWindow([{ app: 'Microsoft Teams (work or school)', title: 'Sharing toolbar' }]), 'teams');
  assert.equal(SS.sharingWindow([{ app: 'Microsoft Teams', title: 'Meeting with Ana | Microsoft Teams' }]), null);
});

test("Slack: a huddle's border panel, large, floating and untitled", () => {
  assert.equal(sharing({ app: 'Slack', title: '', layer: 3, width: 1440, height: 900 }), true);
  assert.equal(sharing({ app: 'Slack', title: '', layer: 0, width: 1440, height: 900 }), false, 'a normal window');
  assert.equal(sharing({ app: 'Slack', title: '', layer: 3, width: 320, height: 90 }), false, 'a small floating window');
});

test("not sharing, or can't tell: Windows and Linux, a list that can't be read, or one with no titles", () => {
  assert.equal(SS.sharingFrom({ platform: 'darwin', windows: call }), false);
  assert.equal(SS.sharingFrom({ platform: 'darwin', windows: [] }), false, 'nothing on screen');
  assert.equal(SS.sharingFrom({ platform: 'win32', windows: [...call, { app: 'zoom.us', title: 'zoom share toolbar window' }] }), 'unknown');
  assert.equal(SS.sharingFrom({ platform: 'linux', windows: [] }), 'unknown');
  assert.equal(SS.sharingFrom({ platform: 'darwin', windows: null }), 'unknown');
  assert.equal(SS.sharingFrom({ platform: 'darwin', windows: call.map((w) => ({ ...w, title: '' })) }), 'unknown', 'no permission to read titles');
  assert.equal(SS.sharingWindow(null), null);
  assert.equal(SS.sharingWindow([null, 'x', {}]), null);
});

test("the window list: osascript's JSON, or null", () => {
  assert.deepEqual(SS.parseList('[{"app":"zoom.us","title":"Zoom Meeting","layer":0,"width":10,"height":10}]\n'), [{ app: 'zoom.us', title: 'Zoom Meeting', layer: 0, width: 10, height: 10 }]);
  assert.equal(SS.parseList(''), null);
  assert.equal(SS.parseList('execution error'), null);
  assert.equal(SS.parseList('{"a":1}'), null);
  assert.deepEqual(SS.parseList('[null, 3, {"app":"x"}]'), [{ app: 'x' }]);
  assert.match(SS.LIST_SCRIPT, /CGWindowListCopyWindowInfo/);
  assert.equal(SS.LOOK_MS, 3000);
});
