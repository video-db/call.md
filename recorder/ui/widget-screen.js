'use strict';

/*
 * Floating controls, part of widget.js (loaded in order by widget.html, sharing its top-level names): the screen
 * button on the bar.
 *
 * Before a call it names what the next recording records (a display, or a window's app) and a click opens the
 * chooser. During a call it is one compact 30 pt icon, the bar's own display or window icon, and ui/picker.js
 * screenIcon says which state it shows. Pointing at it opens it to the right with only the name, its width easing
 * and the name fading in just after (widenSmoothly); the tooltip then says what a click does. A click pauses or
 * resumes a display, opens the list of windows for a window, and does nothing with audio only. Paused, it is
 * amber with the slash drawn across, and stays compact even under the pointer.
 *
 * The recorder's state (state.screen) is the one source: the icon is one element, updated in place and never
 * rebuilt, so a click never makes it snap shut and open again.
 */

const SCREEN_OPEN_MS = 440; // a little over the icon's width transition in widget.html (.ch.screen.live, 0.42 s)
const SCREEN_TIP_MS = 600; // the tooltip waits until the icon has opened under the pointer
const SCREEN_LIST_LEAVE_MS = 1500; // the list of windows goes this long after the pointer leaves it, as the ⋮ list does
let screenPointed = false; // the pointer is on the screen button (widget-input.js hoverTo)
let screenSaid = null; // what the icon shows during a call (PICK.screenIcon), or null before one
let screenListTimer = null;
let screenLeftAt = null; // The pointer can leave before the first chooser card arrives.

/** The screen button before a call, or the screen icon during one; nothing while a recording starts or is saved. */
function renderScreen(v) {
  const available = state.screen && state.screen.available ? state.screen : null;
  const before = v === 'idle' || v === 'counting' || v === 'signin';
  const live = v === 'recording' || v === 'paused';
  const screen = available && (before || live) ? available : null;
  chScreen.hidden = !screen;
  chScreen.classList.toggle('live', Boolean(screen) && live);
  if (!screen) {
    screenSaid = null;
    return;
  }
  if (live) renderScreenIcon(screen);
  else renderScreenButton(screen);
}

/** Before a call: what the next recording records, by name beside its icon; a click opens the chooser (bar B). */
function renderScreenButton(screen) {
  screenSaid = null;
  chScreen.classList.remove('shows-name', 'paused', 'slashed', 'audio');
  delete chScreen.dataset.tipSettle;
  const said = PICK.iconText(screen);
  chScreen.classList.toggle('on', said.on);
  chScreen.classList.toggle('off', !said.on);
  chScreen.classList.toggle('suspended', said.on && said.away);
  chScreen.setAttribute('aria-pressed', String(said.on));
  setTip(chScreen, said.title);
  // What is recorded, by name beside its icon (a display or a window); nothing with audio only, unless the
  // screen permission is off: then "Audio only", since nothing on screen can be recorded.
  const label = (said.on || screen.state === 'no_screen') && screen.label ? String(screen.label) : '';
  if (screenName.textContent !== label) widenSmoothly(chScreen, () => (screenName.textContent = label));
  chScreen.classList.toggle('is-display', !said.on || !screen.app || Boolean(screen.display));
  chScreen.classList.toggle('no-screen', screen.state === 'no_screen');
}

/** During a call: the compact icon, opened to its name while the pointer is on it (unless paused). */
function renderScreenIcon(screen) {
  const said = PICK.screenIcon(screen);
  screenSaid = said;
  chScreen.classList.remove('on', 'off', 'suspended', 'no-screen');
  chScreen.classList.toggle('is-display', said.kind !== 'window');
  chScreen.classList.toggle('audio', said.kind === 'audio');
  chScreen.classList.toggle('paused', said.paused);
  // The slash draws across as it pauses (as the microphone's does), and stays on audio only.
  chScreen.classList.toggle('slashed', said.paused || said.kind === 'audio');
  chScreen.setAttribute('aria-pressed', String(said.paused));
  setTip(chScreen, said.tip);
  const name = `${said.paused ? `${said.label}, paused` : said.label}. ${said.tip}`;
  if (chScreen.getAttribute('aria-label') !== name) chScreen.setAttribute('aria-label', name);
  chScreen.dataset.tipSettle = String(SCREEN_TIP_MS);
  const open = screenPointed && said.opens && !bar.hasAttribute('data-icon-screen');
  const change = () => {
    chScreen.classList.toggle('shows-name', open);
    if (screenName.textContent !== said.label) screenName.textContent = said.label;
  };
  // Only a change of size eases; the name changing while folded is out of sight.
  const resized = open !== chScreen.classList.contains('shows-name') || (open && screenName.textContent !== said.label);
  if (resized) widenSmoothly(chScreen, change, SCREEN_OPEN_MS);
  else change();
}

/** The pointer came onto the screen button, or left it (widget-input.js hoverTo). */
function screenPointer(on) {
  if (on === screenPointed) return;
  screenPointed = on;
  if (on && !screenSaid) send({ type: 'screen-warm' }); // before a call the lists are fetched ahead of the click (recorder.js warmScreen)
  if (screenSaid && !frozenWidths) renderScreen(view());
}

/** The list of windows the icon opened during a call (the chooser in its compact mode) is showing. */
function screenListOpen() {
  return panelMode === 'picker' && pick.mode === 'call';
}

function displayPickerOpen() {
  return panelMode === 'picker' && pick.mode === 'next' && pick.displaysOnly;
}

// The Windows host never takes focus. A bar click dismisses the picker before the control acts.
bar.addEventListener('click', e => {
  if (!displayPickerOpen()) return;
  sendPicker({ type: 'window-pick', cancel: true });
  if (chScreen.contains(e.target)) e.stopPropagation(); // don't reopen it on the same click
}, true);

/** The pointer left the list and the bar: the list goes a moment later, as a click outside it would close it. */
function screenListLeft() {
  screenLeftAt = performance.now();
  scheduleScreenListClose();
}

function scheduleScreenListClose() {
  if (screenLeftAt === null || (!screenListOpen() && !displayPickerOpen())) return;
  clearTimeout(screenListTimer);
  const id = pick.id;
  screenListTimer = setTimeout(() => {
    if (id !== pick.id || pick.sent || hovered || overControls) return;
    if (screenListOpen() || displayPickerOpen()) sendPicker({ type: 'window-pick', cancel: true });
  }, Math.max(0, SCREEN_LIST_LEAVE_MS - (performance.now() - screenLeftAt)));
}

function screenListBack() {
  screenLeftAt = null;
  clearTimeout(screenListTimer);
}

chScreen.addEventListener('click', (e) => {
  e.stopPropagation();
  screenAction();
});
function screenAction() {
  const said = screenSaid;
  // Before a call, and a window during one: the chooser, or the list of windows (a second click closes it).
  if (!said || said.click === 'list') return send({ type: 'screen' });
  if (said.click !== 'pause' && said.click !== 'resume') return undefined; // audio only: a label
  // The tooltip goes with the click and stays away until the pointer leaves and comes back (widget-tooltips.js):
  // the bar's notice says what the click did, and the tooltip would cover it.
  send({ type: 'screen-pause', paused: said.click === 'pause' });
  return undefined;
}
