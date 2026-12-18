'use strict';

/*
 * The popped-out transcript (main process: sidepanel.js), its page's start: it keeps its own copy of the whole call's
 * transcript (captions.js, CALL_LINES), takes in what main.js sends (the transcript so far, then each line, pin, coach
 * tip and state), draws the lines with txview.js and hands the rest to its parts, each in a file of its own:
 *   sidepanel-tabs.js    Transcript and Coach
 *   sidepanel-tools.js   the time, search, pins and Copy
 *   sidepanel-notice.js  the notice line
 *   sidepanel-dock.js    Stop, Ask and the suggested questions
 * They share one state (sidepanel-state.js) and the rules in sidepanel-rules.js. This file also gives its fields the
 * keyboard when one is clicked, holds the lines still while the pointer is on them, and lets the system move the window by its tabs.
 */

const CAP = window.CallmdCaptions;
const R = window.CallmdSideRules;
const send = (msg) => window.callmd.send('transcript', msg);
const $ = (id) => document.getElementById(id);
const box = $('tx');
const caps = CAP.create({ maxLines: CAP.CALL_LINES });
const store = window.CallmdSideState.create({ notice: R.noticeStart() });
let groups = [];
document.documentElement.classList.toggle('win', /Win/.test(navigator.platform));

/** A coach tip pointed at, clicked or viewed here: seen in every window, so it no longer counts on the coach button. */
function seeTip(id) {
  if (!CAP.seeTip(caps, id)) return;
  send({ type: 'tip-seen', id });
  render();
}

const view = window.CallmdTxView.create(box, {
  // A click pins a line; on a pinned line it unpins it.
  onPin: (uid) => send({ type: caps.pinned.includes(uid) ? 'unpin' : 'pin', uid }),
  onSeen: seeTip,
  pin: 'push',
  flashMs: 2400,
});

// The tools and notice can change height as the window resizes.
window.addEventListener('resize', view.settle);

// Search and Ask have ordinary DOM focus, including keyboard navigation.
for (const field of [$('q'), $('ask')]) {
  field.addEventListener('focus', () => store.set({ typing: true }));
  field.addEventListener('blur', () => store.set({ typing: false }));
}

let toastTimer = null;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('on'), 1600);
}

const ctx = { $, store, send, view, caps, rules: R, groups: () => groups, seeTip };
const tabs = window.CallmdSideTabs.mount(ctx);
const tools = window.CallmdSideTools.mount(ctx);
const notice = window.CallmdSideNotice.mount(ctx);
window.CallmdSideDock.mount(ctx);

let drawnNote = null;
function render() {
  const now = Date.now();
  const app = store.get().app;
  tools.tick(now);
  const note = CAP.txNote(caps, app, now);
  notice.note(note);
  if (!caps.dirty && note === drawnNote) return;
  drawnNote = note;
  groups = R.nest(CAP.groups(caps, { names: Boolean(app.names), people: app.people || [] }));
  view.draw({ groups, note: null }); // the notes are in the notice line, not at the lines' foot
  caps.dirty = false;
  tabs.drawn();
  tools.drawn();
}

window.callmd.on('transcript', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  const now = Date.now();
  if (msg.type === 'snapshot') {
    CAP.restore(caps, msg.snapshot);
    store.set({ notice: R.noticeStart(msg.opening) });
    view.reset();
  } else if (msg.type === 'state' && msg.state) {
    const before = store.get().app;
    const first = !store.get().sentAt;
    // The first state is where the call already is, not a change: no "Listening…" as if the transcript just came on.
    CAP.applyState(caps, first ? msg.state : before, msg.state, now);
    if (before.names !== msg.state.names || JSON.stringify(before.people) !== JSON.stringify(msg.state.people)) caps.dirty = true;
    store.set({ app: msg.state, sentAt: now });
  } else if (msg.type === 'caption') {
    CAP.addCaption(caps, msg.caption, now);
  } else if (msg.type === 'pinned' && Number.isInteger(msg.uid)) {
    CAP.pin(caps, msg.uid);
  } else if (msg.type === 'unpinned' && Number.isInteger(msg.uid)) {
    CAP.unpin(caps, msg.uid);
  } else if (msg.type === 'tip' && msg.tip) {
    CAP.addTip(caps, msg.tip);
  } else if (msg.type === 'tip-seen' && Number.isInteger(msg.id)) {
    CAP.seeTip(caps, msg.id);
  } else if (msg.type === 'tip-nice' && Number.isInteger(msg.id)) {
    CAP.niceTip(caps, msg.id);
  } else if (msg.type === 'tip-go' && Number.isInteger(msg.id)) {
    // A tip picked in the coach button's list: the transcript, drawn first, then its row.
    store.set({ tab: 'tx' });
    render();
    view.goToTip(msg.id);
  } else if (msg.type === 'copied') {
    toast(msg.ok === true ? 'Transcript copied' : 'Nothing to copy yet');
  }
  render();
});
setInterval(render, 250); // the time, and "Listening…", change with time as well as with words

$('dock').addEventListener('click', (e) => {
  e.stopPropagation();
  send({ type: 'dock' });
});

// Read back: the lines hold still while the pointer is on them; leaving goes back to now, unless a search or a field
// is in use.
box.addEventListener('pointerenter', () => {
  view.hover(true);
});
box.addEventListener('pointerleave', () => {
  const s = store.get();
  view.hover(false, { keep: s.typing || Boolean(s.query) });
});
box.addEventListener('contextmenu', (e) => {
  if (e.target.closest('input') || String(window.getSelection())) return; // a field's own menu, or the words selected
  e.preventDefault();
  send({ type: 'menu' });
});

send({ type: 'ready' });
