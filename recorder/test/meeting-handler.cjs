'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const CC = require('../lib/callcard');

// Exercise the real event handler without Electron. Timers are available only when a test supplies them.
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const handlers = main.slice(main.indexOf('function onMeeting('), main.indexOf('function cardExpired('));

function harness(settings = {}, timers = {}) {
  const stopped = [];
  const cards = [];
  const recorder = { status: 'recording', fileClosing: () => false, stop: async (reason) => stopped.push(reason) };
  const context = vm.createContext({
    ...timers, recorder, CC, IS_MAC: false, quitting: false, quitPending: null, quitAsked: () => false, heldCall: null, waitingCall: null, savingLast: () => false, dropWaitingCall() {}, getSettings: () => settings, callCards: cards, notNow: new Map(),
    dndActive: () => false, upcomingMeetings: () => [], log() {}, report(error) { throw error; },
    putCard: (card) => cards.push(card), dropCard: (id) => { if (id === 'ended') cards.length = 0; },
    stopAction: () => stopped.push('manual'),
  });
  vm.runInContext(handlers, context);
  return {
    stopped, cards, onMeeting: context.onMeeting, stop: () => context.cardAction(cards[0], 'stop'),
    signal: (kind, extra = {}) => context.onMeeting({ kind, app: kind === 'detected' ? 'com.google.Chrome' : null },
      { busy: true, recording: true, micApp: 'com.google.Chrome', ...extra }),
  };
}

module.exports = { harness };
