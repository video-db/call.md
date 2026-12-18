'use strict';

/** The only bridge the widget, settings, call card and transcript side panel pages get: five named channels, nothing else. */

const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = new Set(['widget', 'settings', 'card', 'transcript', 'app']);

contextBridge.exposeInMainWorld('callmd', {
  settingsPane: process.argv.includes('--settings-pane'),
  platform: process.platform,
  send(channel, message) {
    if (CHANNELS.has(channel)) ipcRenderer.send(channel, message);
  },
  on(channel, handler) {
    if (!CHANNELS.has(channel)) return;
    ipcRenderer.on(channel, (_event, message) => handler(message));
  },
  invoke(channel, message) {
    return CHANNELS.has(channel) ? ipcRenderer.invoke(`${channel}:invoke`, message) : Promise.reject(new Error('blocked'));
  },
});
