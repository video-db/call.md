'use strict';

/**
 * The VideoDB theme, for the pages Call.md shows in the browser: the page at
 * the end of sign-in (auth.js) and the list of calls (review.js); a call's
 * own page has the app's look instead. The values
 * are the VideoDB website's: white paper, black type, warm greys, and one
 * orange that does every accent job. Dark bands and the dark colour scheme
 * use the "night" greys.
 *
 * The pages load no fonts from the network. They name Inter and Geist first,
 * so a computer that has them uses them, and fall back to the system font.
 */
const VIDEODB = Object.freeze({
  paper: '#FDFCFC',
  surface: '#FFFFFF',
  ink: '#000000',
  ink2: '#292524',
  graphite: '#44403B',
  ash: '#736E66',
  mist: '#F5F3F1',
  rule: '#EBE8E4',
  rule2: '#DDD8D2',
  signal: '#FF4F12', // the app's one orange (Settings, the controls, the call card)
  signalInk: '#C43400',
  signalWash: '#FFE9E2',
  night: '#141413',
  night2: '#1C1B19',
  night3: '#2A2826',
  night4: '#3D3A36',
  nightInk2: '#B8B2AA',
  sans: "'Inter', ui-sans-serif, 'Segoe UI Variable Text', system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  label: "'Geist', ui-sans-serif, 'Segoe UI Variable Display', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  mono: "'Geist Mono', ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
  radiusCard: '13px',
  radiusControl: '6px',
  radiusChip: '6px',
});

module.exports = { VIDEODB };
