'use strict';

/**
 * The browser call page's stylesheet, in parts: the colour tokens (light and dark, chosen by the computer or the
 * page's theme menu), the page and its app bar, the header with the recording, and the sections below it.
 * Warm greys as the Call.md window's (ui/theme.css), one orange for You and the brand, Figtree throughout.
 */

const { BOX, BOX_DONE } = require('./util');

// Light: the window's paper (--win-bg), fill (--win-fill), hairline and ink, with the design's darker secondary text.
const LIGHT = `
  --chrome: #f5f4f1; --page: #faf9f7; --surface: #fcfcfb; --soft: #f2f1ee; --ink: #1a1a19; --ink-2: #44403b; --muted: #6e6961;
  --grid: #eceae5; --axis: #ddd8d2; --ring: #eeebe4; --sheet-edge: #eeebe4; --soft-edge: #e9e7e2; --soft-line: #e2dfd9;
  --key-bg: #fdf4ed; --key-edge: #f5e1d2; --hover: #eeedea; --pressed: #e7e6e3; --lane: #f2f1ee; --lane-grid: #dcd8d1;
  --tabs-track: #efede8; --tabs-active: #ffffff; --tabs-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
  --shadow-menu: 0 4px 6px -2px rgba(0, 0, 0, 0.03), 0 12px 16px -4px rgba(0, 0, 0, 0.08); --dash: rgba(0, 0, 0, 0.34);
  --brand: #ff4f12; --brand-hover: #e8440c; --accent-ink: #d93d04; --wash: #ffe9e0; --band: rgba(255, 79, 18, 0.08);
  --you: #ff4f12; --them: #736e66; --coach: #000000; --alert: #44403b; --paused: #eceae5;
  --btn: #1a1a19; --btn-ink: #ffffff; --btn-line: rgba(0, 0, 0, 0.2);
  --tip-bg: #141413; --tip-ink: #ffffff; --tip-2: #b8b2aa;
  --s0: #a88e6d; --s1: #7996aa; --s2: #799a75; --s3: #a987a7;
  --ti-sun: none; --ti-moon: block;`;
// Dark: the window's dark secondary and faint text (--win-muted, --win-faint) and its track grey (--win-grid).
const DARK = `
  --chrome: #0f0f0e; --page: #141413; --surface: #1c1b19; --soft: #201f1c; --ink: #ffffff; --ink-2: #b2aea6; --muted: #8a867e;
  --grid: #2a2825; --axis: #3d3a36; --ring: #3d3a36; --sheet-edge: #2a2825; --soft-edge: #2c2a27; --soft-line: #34312d;
  --key-bg: #261c16; --key-edge: #3a2a1f; --hover: #2a2825; --pressed: #34312d; --lane: #262422; --lane-grid: #3d3a36;
  --tabs-track: #232220; --tabs-active: #3a3733; --tabs-shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
  --shadow-menu: 0 4px 6px -2px rgba(0, 0, 0, 0.3), 0 12px 16px -4px rgba(0, 0, 0, 0.5); --dash: rgba(255, 255, 255, 0.4);
  --accent-ink: #ff4f12; --wash: rgba(255, 79, 18, 0.12); --band: rgba(255, 79, 18, 0.14);
  --them: #77726a; --coach: #ffffff; --alert: #b2aea6; --paused: #2a2825;
  --btn: #ffffff; --btn-ink: #000000; --btn-line: rgba(255, 255, 255, 0.24);
  --tip-bg: #ffffff; --tip-ink: #000000; --tip-2: #44403b;
  --s0: #b9a48a; --s1: #8fa7b8; --s2: #9db59a; --s3: #b79ab5;
  --ti-sun: block; --ti-moon: none;`;

// System follows the computer; Light or Dark in the theme menu (radio buttons in the app bar) overrides it.
const TOKENS = `
:root {
  color-scheme: light;${LIGHT}
  --sans: "Figtree", "Call.md Indic", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) { :root:not(:has(#theme-light:checked)) { color-scheme: dark;${DARK} } }
:root:has(#theme-dark:checked) { color-scheme: dark;${DARK} }
`;

// The page: the app bar stays at the top, and the call sits on a sheet over the app's frame. The window scrolls (not
// the sheet), so a page that refreshes itself while the recording processes keeps its place.
const PAGE = `
* { box-sizing: border-box; margin: 0; padding: 0; }
html { background: var(--chrome); }
body { font: 15px/1.55 var(--sans); letter-spacing: 0.01em; color: var(--ink); background: var(--chrome); -webkit-font-smoothing: antialiased; overflow-wrap: anywhere; }
main { max-width: 1000px; margin: 0 auto; padding: 40px 32px 64px; }
a { color: inherit; }
b, strong { font-weight: 600; }
h2 { font-size: 20px; line-height: 1.3; font-weight: 500; letter-spacing: -0.01em; }
h3 { font-size: 16px; line-height: 1.4; font-weight: 500; }
.ic { fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.ic-fill { fill: currentColor; }
.sheet { margin: 0 12px 12px; border: 1px solid var(--sheet-edge); border-radius: 16px; background: var(--page); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.skip { position: absolute; left: 16px; top: -60px; z-index: 50; padding: 10px 14px; border-radius: 8px; background: var(--btn); color: var(--btn-ink); font: 500 13px/1 var(--sans); text-decoration: none; }
.skip:focus { top: 12px; outline: 2px solid var(--you); outline-offset: 2px; }
.appbar { position: sticky; top: 0; z-index: 30; display: flex; align-items: center; justify-content: space-between; height: 56px; padding: 0 16px 0 22px; background: var(--chrome); }
.brandbar { display: flex; align-items: center; gap: 14px; min-width: 0; }
.logo { display: flex; align-items: center; height: 40px; border-radius: 6px; color: var(--ink); text-decoration: none; }
.logo:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--chrome), 0 0 0 4px var(--brand); }
.wordmark { display: block; height: 22px; width: auto; }
.wordmark-text { font: 700 18px/1 var(--sans); }
.brand-sep { flex: none; width: 1px; height: 28px; background: var(--axis); }
.presented { display: flex; flex-direction: column; gap: 1px; white-space: nowrap; }
.presented-k { font-size: 10px; line-height: 1.2; color: var(--muted); }
.presented-by { font-size: 15px; line-height: 1.2; font-weight: 500; letter-spacing: -0.005em; color: var(--ink); }
.icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px; padding: 0; border: 0; border-radius: 8px; background: transparent; color: var(--ink-2); cursor: pointer; transition: background-color 150ms, color 150ms; }
.icon-btn:hover { background: var(--hover); color: var(--ink); }
.icon-btn:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--chrome), 0 0 0 4px var(--brand); }
.theme:has(.menu:popover-open) .icon-btn { background: var(--pressed); color: var(--ink); }
.appbar .ic, .menu .ic { display: block; width: 20px; height: 20px; stroke-width: 1.6; }
/* The button shows the other mode: a moon on a light page, a sun on a dark one. */
.ti-sun { display: var(--ti-sun); } .ti-moon { display: var(--ti-moon); }
.menu { position: fixed; inset: 52px 16px auto auto; margin: 0; min-width: 200px; padding: 4px; border: 1px solid var(--ring); border-radius: 12px; background: var(--surface); color: var(--ink); box-shadow: var(--shadow-menu); }
.menu fieldset { border: 0; min-width: 0; }
.menu-label { padding: 8px 12px 4px; font: 500 12px/1.4 var(--sans); color: var(--muted); }
.menu-item { position: relative; display: flex; align-items: center; gap: 8px; height: 36px; margin-top: 2px; padding: 0 12px 0 10px; border-radius: 8px; font: 500 14px/20px var(--sans); color: var(--ink-2); cursor: pointer; user-select: none; }
.menu-item:hover { background: var(--hover); color: var(--ink); }
.menu-item:has(input:focus-visible) { background: var(--hover); box-shadow: inset 0 0 0 2px var(--brand); }
.menu-item input { position: absolute; width: 1px; height: 1px; margin: 0; opacity: 0; pointer-events: none; }
.menu-item .mi-check { width: 16px; visibility: hidden; }
.menu-item .mi-check .ic { width: 16px; height: 16px; stroke-width: 2; }
.menu-item:has(input:checked) { color: var(--ink); font-weight: 600; }
.menu-item:has(input:checked) .mi-check { visibility: visible; }
.menu-item .mi-label { flex: 1; }
footer { margin-top: 56px; padding-top: 18px; border-top: 1px solid var(--grid); font-size: 13px; color: var(--muted); display: grid; gap: 4px; }
footer a { color: var(--ink-2); }
@media (max-width: 640px) {
  main { padding: 24px 16px 48px; }
  .appbar { padding: 0 8px 0 16px; }
  .menu { right: 8px; }
  .sheet { margin: 0 6px 6px; border-radius: 12px; }
  .brandbar { gap: 10px; } .brand-sep { height: 24px; }
}
`;

// The header: the call's title and when, Copy link, and the recording (the player, or where it will be).
const HEADER = `
.brand { display: flex; align-items: center; gap: 9px; font: 500 12px/1.4 var(--sans); letter-spacing: 0.06em; text-transform: uppercase; color: var(--ink-2); }
.brand-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--brand); }
h1 { margin-top: 14px; font-size: 40px; line-height: 1.08; font-weight: 500; letter-spacing: -0.02em; max-width: 26ch; text-wrap: balance; }
.top-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px 24px; }
.top-text { flex: 1 1 auto; min-width: 0; }
.when { margin-top: 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 20px; color: var(--ink-2); font-size: 15px; }
.when-item { display: inline-flex; align-items: flex-start; gap: 8px; line-height: 1.5; }
.when .nowrap { white-space: nowrap; }
.when .ic { flex: none; width: 16px; height: 16px; margin-top: calc((1.5em - 16px) / 2); stroke: var(--muted); stroke-width: 1.8; }
.actions { margin-top: 24px; display: flex; flex-wrap: wrap; align-items: center; gap: 12px 14px; }
/* One button: 40 px, 8 px corners; ink for the main action, outlined for the others. */
.btn { display: inline-flex; align-items: center; gap: 8px; height: 40px; padding: 0 16px; border: 1px solid var(--btn); border-radius: 8px; background: var(--btn); color: var(--btn-ink); text-decoration: none; font: 500 14px/1 var(--sans); white-space: nowrap; cursor: pointer; }
.btn .ic { width: 16px; height: 16px; stroke-width: 1.8; }
.btn .ic:not(.ic-fill) { fill: none; }
.btn:hover { opacity: 0.86; }
.btn:active { transform: translateY(1px); }
.btn:focus-visible, summary:focus-visible { outline: 2px solid var(--you); outline-offset: 3px; }
.btn-ask { background: var(--surface); color: var(--ink); border-color: var(--btn-line); }
.btn-ask:hover { opacity: 1; border-color: var(--ink); }
.btn-ask:active { background: var(--grid); }
.btn-wait { background: transparent; color: var(--ink-2); border: 1px dashed var(--dash); cursor: default; }
.btn-note { font-size: 13px; color: var(--muted); }
.btn-note a { color: inherit; }
.actions .btn[hidden], .actions .btn-note[hidden], .play-copy[hidden] { display: none; }
/* Where no new tab may open: the player's link, one click selects all of it, with a line saying what to do. */
.play-copy { flex-basis: 100%; margin: 0; display: grid; gap: 4px; font-size: 13px; color: var(--muted); }
.play-url { user-select: all; -webkit-user-select: all; font: 13px/1.5 var(--mono); color: var(--ink); overflow-wrap: anywhere; cursor: text; }
.rec-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--brand); }
/* Copy link: the same width for "Copy link" and "Copied". */
.top-open { flex: none; min-width: 120px; justify-content: center; }
/* Its tip, under the button: what the recording link lets anyone do. */
.copy-wrap { position: relative; flex: none; display: inline-flex; }

.top-open:hover { background: var(--hover); }
.top-open .ic-done, .top-open .lbl-done, .top-open[data-state="done"] .ic-link, .top-open[data-state="done"] .lbl-copy { display: none; }
.top-open[data-state="done"] .ic-done { display: block; stroke-width: 2.2; }
.top-open[data-state="done"] .lbl-done { display: inline; }
/* The player: the recording plays on this page. */
.player { position: relative; flex: 1 1 100%; max-width: 960px; aspect-ratio: 16 / 9; border-radius: 12px; overflow: hidden; background: #111; }
.player iframe, .player video { display: block; width: 100%; height: 100%; border: 0; }
.player-msg { position: absolute; inset: 0; z-index: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 24px; margin: 0; background: #111; color: #f2f1ee; font: 400 15px/1.5 var(--sans); text-align: center; }
.player-msg b { display: block; font-weight: 500; color: #fff; }
.player-msg:empty { display: none; }
.player-wait { background: var(--soft); display: grid; place-items: center; text-align: center; padding: 20px; }
.player-wait > div { display: flex; flex-direction: column; align-items: center; gap: 8px; max-width: 44ch; }
.player-wait b { font: 500 15px/1.3 var(--sans); color: var(--ink); }
.player-wait .ring { width: 28px; height: 28px; border-radius: 50%; border: 3px solid var(--grid); border-top-color: var(--brand); animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (max-width: 640px) {
  h1 { font-size: 28px; }
  .top-head { flex-direction: column; align-items: flex-start; }
}
@media (prefers-reduced-motion: reduce) { .player-wait .ring { animation: none; } .btn:active { transform: none; } }
`;

// Under the recording: Ask about this call (a soft card), and Connect (quieter, page-coloured, one menu button).
const CARDS = `
.ask-card { margin-top: 24px; padding: 24px; border-radius: 16px; background: var(--soft); box-shadow: 0 0 0 1px var(--soft-edge); }
.ask-row { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
.ask-icons { position: relative; flex: none; width: 56px; height: 56px; border-radius: 12px; background: var(--surface); box-shadow: 0 0 0 1px var(--ring); }
.lg { display: grid; place-items: center; flex: none; width: 20px; height: 20px; border-radius: 8px; background: var(--surface); color: var(--ink); }
.lg svg { width: 70%; height: 70%; }
.ai-main, .ai-badge, .ai-solo { position: absolute; width: 28px; height: 28px; box-shadow: 0 0 0 1px var(--ring); }
.ai-main { left: 7px; top: 7px; } .ai-badge { left: 21px; top: 21px; box-shadow: 0 0 0 2px var(--surface), 0 0 0 3px var(--ring); } .ai-solo { left: 14px; top: 14px; }
.ask-text { flex: 1 1 320px; min-width: 0; }
.ask-title { margin: 0; font: 500 16px/1.35 var(--sans); letter-spacing: 0; color: var(--ink); }
.ask-sub { margin-top: 3px; font-size: 13px; line-height: 1.5; color: var(--ink-2); max-width: 62ch; }
.ask-sub a { color: var(--ink); }
.ask-btns { display: flex; gap: 10px; flex: none; }
/* Shown only if the Claude app didn't open. */
.ask-fallback { margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--soft-line); font-size: 13px; line-height: 1.5; color: var(--ink-2); }
.ask-fallback:empty { display: none; }
.ask-fallback a { color: var(--ink); font-weight: 500; }
.connect-card { margin-top: 12px; display: flex; align-items: center; gap: 16px; flex-wrap: wrap; padding: 20px 24px; border-radius: 16px; background: var(--surface); box-shadow: 0 0 0 1px var(--ring); }
.cc-icon { flex: none; display: grid; place-items: center; width: 48px; height: 48px; border-radius: 50%; background: var(--page); box-shadow: 0 0 0 1px var(--ring); color: var(--ink-2); }
.cc-icon .ic { width: 20px; height: 20px; stroke-width: 1.8; }
.cc-text { flex: 1 1 320px; min-width: 0; }
.cc-title { margin: 0; font: 500 16px/1.4 var(--sans); letter-spacing: -0.005em; color: var(--ink); }
.cc-sub { margin-top: 2px; font-size: 13px; line-height: 1.5; color: var(--ink-2); max-width: 62ch; }
/* One dropdown button, "Connect | v". */
.split-btn { flex: none; display: inline-flex; align-items: stretch; height: 40px; padding: 0; border: 1px solid var(--btn-line); border-radius: 8px; background: var(--surface); color: var(--ink); font: 500 14px/1 var(--sans); cursor: pointer; overflow: hidden; transition: background-color 0.15s; }
.split-btn .sb-label { display: flex; align-items: center; padding: 0 16px; }
.split-btn .sb-caret { display: flex; align-items: center; justify-content: center; width: 38px; border-left: 1px solid var(--btn-line); }
.split-btn .ic { width: 16px; height: 16px; stroke-width: 1.8; transition: transform 0.15s; }
.split-btn:hover { background: var(--hover); }
.split-btn:active, .connect-card:has(.cc-menu:popover-open) .split-btn { background: var(--pressed); }
.connect-card:has(.cc-menu:popover-open) .split-btn .ic { transform: rotate(180deg); }
.split-btn:focus-visible { outline: 2px solid var(--you); outline-offset: 3px; }
/* The menu: centred if scripts are off; the page's script places it under the button. */
.cc-menu { inset: 0; margin: auto; width: max-content; height: max-content; min-width: 260px; }
.cc-item { display: flex; align-items: center; gap: 10px; height: 40px; padding: 0 12px 0 10px; border-radius: 8px; color: var(--ink); text-decoration: none; font: 500 14px/1 var(--sans); white-space: nowrap; }
.cc-item:hover { background: var(--hover); }
.cc-item:focus-visible { outline: none; background: var(--hover); box-shadow: inset 0 0 0 2px var(--brand); }
.cc-item .lg { box-shadow: 0 0 0 1px var(--ring); border-radius: 4px; }
.cc-ext { margin-left: auto; padding-left: 16px; color: var(--muted); }
.cc-ext .ic { display: block; width: 14px; height: 14px; }
.cc-note { margin: 4px 0 0; padding: 8px 10px 6px; border-top: 1px solid var(--grid); font-size: 12px; line-height: 1.4; color: var(--muted); }
@media (max-width: 640px) {
  .ask-card { padding: 18px 16px; }
  .ask-row { align-items: flex-start; }
  .ask-text { flex-basis: calc(100% - 72px); }
  .ask-btns { width: 100%; }
  .btn-app { flex: 1; justify-content: center; }
  .connect-card { padding: 18px 16px; align-items: flex-start; }
  .cc-text { flex-basis: calc(100% - 64px); }
  .split-btn { width: 100%; }
  .split-btn .sb-label { flex: 1; justify-content: center; }
}
`;

// The tab bar: it sticks under the app bar while you scroll, and the tab of the section you are reading is raised.
const TABS = `
html { scroll-behavior: smooth; }
main > section, header.top { scroll-margin-top: 128px; }
.jump { position: sticky; top: 56px; z-index: 20; margin: 28px -32px 0; padding: 10px 32px; background: color-mix(in srgb, var(--page) 90%, transparent); -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); }
.jump-track { display: inline-flex; vertical-align: top; max-width: 100%; padding: 2px; border-radius: 8px; background: var(--tabs-track); }
.jump ul { display: flex; min-width: 0; gap: 2px; margin: 0; padding: 2px; list-style: none; border-radius: 6px; overflow-x: auto; scrollbar-width: none; }
.jump ul::-webkit-scrollbar { display: none; }
/* More tabs to one side: that edge of the tabs fades over 24px inside the track (the script sets fade-start and fade-end only when the row scrolls). */
.jump ul.fade-end { -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 24px), transparent); mask-image: linear-gradient(to right, #000 calc(100% - 24px), transparent); }
.jump ul.fade-start { -webkit-mask-image: linear-gradient(to left, #000 calc(100% - 24px), transparent); mask-image: linear-gradient(to left, #000 calc(100% - 24px), transparent); }
.jump ul.fade-start.fade-end { -webkit-mask-image: linear-gradient(to right, transparent, #000 24px, #000 calc(100% - 24px), transparent); mask-image: linear-gradient(to right, transparent, #000 24px, #000 calc(100% - 24px), transparent); }
.jump a { display: flex; align-items: center; height: 28px; padding: 0 12px; font: 500 14px/20px var(--sans); color: var(--ink-2); text-decoration: none; white-space: nowrap; border-radius: 8px; transition: color 0.15s, background-color 0.15s, box-shadow 0.15s; }
.jump a[aria-current] { color: var(--ink); background: var(--tabs-active); box-shadow: var(--tabs-shadow); }
.jump a:hover { color: var(--ink); }
.jump a:active:not([aria-current]) { background: color-mix(in srgb, var(--tabs-active) 55%, transparent); }
.jump a:focus-visible { outline: 2px solid var(--you); outline-offset: -2px; }
@media (max-width: 640px) { .jump { margin: 20px -16px 0; padding: 8px 16px; } }
`;

// The sections: one container each, with a title and its icon. The summary is the warm one (read first), the rest
// warm grey; charts, tiles and the timeline sit on white cards so they read cleanly.
const SECTIONS = `
.box { margin-top: 24px; padding: 24px; border-radius: 16px; }
.box-key { background: var(--key-bg); box-shadow: 0 0 0 1px var(--key-edge); }
.box-soft { background: var(--soft); box-shadow: 0 0 0 1px var(--soft-edge); }
.box-head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.box-head h2, .transcript summary a { color: inherit; }
b, strong { font-weight: 600; }
h2 { font-size: 20px; line-height: 1.3; font-weight: 500; letter-spacing: -0.01em; color: var(--ink); }
.box-icon { flex: none; display: flex; color: var(--ink-2); }
.box-icon .ic { display: block; width: 20px; height: 20px; }
.box-key .box-icon { color: var(--brand); }
.section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 20px; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 16px; list-style: none; font-size: 13px; color: var(--ink-2); }
.legend li { display: inline-flex; align-items: center; gap: 6px; }
.key { display: inline-block; width: 10px; height: 10px; border-radius: 4px; background: var(--muted); }
.key-me { background: var(--you); } .key-them { background: var(--them); }
.key-coach { background: var(--coach); border-radius: 50%; } .key-alert { background: var(--alert); transform: rotate(45deg) scale(0.85); border-radius: 2px; }
.key-muted { background: repeating-linear-gradient(45deg, var(--paused) 0 3px, transparent 3px 6px); box-shadow: inset 0 0 0 1px var(--axis); }
.key-gap { width: 4px; height: 12px; border-radius: 1px; background: repeating-linear-gradient(0deg, var(--muted) 0 3px, transparent 3px 5px); }
.key-away { background: var(--paused); box-shadow: inset 0 0 0 1px var(--axis); }
.key-moved { width: 3px; height: 12px; border-radius: 1px; background: var(--ink-2); }
.key.s0, .seg-them.s0, .turn.them.s0 { background: var(--s0); } .key.s1, .seg-them.s1, .turn.them.s1 { background: var(--s1); }
.key.s2, .seg-them.s2, .turn.them.s2 { background: var(--s2); } .key.s3, .seg-them.s3, .turn.them.s3 { background: var(--s3); }
.tile, .chart, .coach-card, .tape-wrap .tape { padding: 20px; background: var(--surface); border-radius: 12px; box-shadow: 0 0 0 1px var(--ring); }

/* Summary */
.sum-card { margin-top: 16px; }
.md { max-width: 72ch; }
.md > :first-child { margin-top: 0; }
.md h3 { margin: 20px 0 6px; font-size: 16px; } .md h4 { margin: 14px 0 4px; font-size: 15px; }
.md p { margin: 6px 0; } .md p, .md li { line-height: 1.6; }
.md ul { margin: 6px 0 6px 20px; } .md ol { margin: 6px 0 6px 22px; } .md li { margin: 3px 0; }
.md li::marker { color: var(--muted); }
.md strong { font-weight: 600; }
/* Action items as summary.md has them, ticked or not: the page shows them and leaves ticking to the Call.md window. */
.md li.todo, .md li.done { position: relative; list-style: none; }
.md li.todo::before, .md li.done::before { content: ""; position: absolute; left: -21px; top: 0.25em; width: 15px; height: 15px; background: var(--muted); -webkit-mask: ${BOX} center / contain no-repeat; mask: ${BOX} center / contain no-repeat; }
.md li.done::before { background: var(--brand); -webkit-mask-image: ${BOX_DONE}; mask-image: ${BOX_DONE}; }
.md code, .md pre { font: 13px/1.5 var(--mono); background: var(--grid); border-radius: 4px; }
.md code { padding: 1px 5px; } .md pre { margin: 8px 0; padding: 10px 12px; white-space: pre-wrap; } .md pre code { padding: 0; background: none; }
.md blockquote { margin: 6px 0; padding-left: 12px; border-left: 3px solid var(--axis); color: var(--ink-2); }
.empty-card { margin-top: 16px; padding: 20px; border-radius: 12px; border: 1px dashed var(--dash); }
.empty-title { font-weight: 500; }

/* The coach's take */
.coach-overview { margin-top: 16px; }
.coach-headline { font-size: 24px; line-height: 1.18; font-weight: 500; letter-spacing: -0.015em; max-width: 30ch; text-wrap: balance; }
.coach-summary { margin-top: 12px; font-size: 16px; line-height: 1.6; color: var(--ink-2); max-width: 68ch; }
.coach-cols { margin-top: 12px; display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
.coach-habits { margin-top: 12px; }
.coach h3 { margin-bottom: 14px; color: var(--ink); }
.coach ul { list-style: none; display: grid; gap: 10px; }
.coach li { position: relative; padding-left: 16px; font-size: 15px; line-height: 24px; }
.coach li::before { content: ""; position: absolute; left: 0; top: 10px; width: 5px; height: 5px; background: var(--you); }
.coach .at { margin-left: 6px; color: var(--muted); font: 12px/24px var(--mono); font-variant-numeric: tabular-nums; }
.coach .try { display: block; margin-top: 3px; color: var(--ink-2); }
.coach-foot { margin-top: 22px; font-size: 13px; line-height: 1.5; color: var(--muted); }
.coach-foot a { color: var(--accent-ink); }
.coach-none { margin-top: 16px; color: var(--ink-2); }
.coach.is-pending .box-head h2::after { content: "  writing…"; color: var(--muted); }

/* Moments */
.moments ol { margin-top: 3px; list-style: none; }
.moment { display: grid; grid-template-columns: 58px minmax(0, 1fr); align-items: start; gap: 10px; padding: 13px 0; }
.moment + .moment { border-top: 1px solid var(--soft-line); }
.m-at { font: 12px/22px var(--mono); color: var(--ink-2); font-variant-numeric: tabular-nums; white-space: nowrap; }
.m-title { font-weight: 500; line-height: 22px; }
.m-note { color: var(--ink-2); margin-top: 2px; }
.k-coach .m-note { color: var(--ink); }

/* Numbers */
.tiles { margin-top: 16px; display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
.tile { display: grid; grid-row: span 3; grid-template-rows: subgrid; row-gap: 0; }
.tile-label { font: 500 13px/1.4 var(--sans); color: var(--ink-2); }
.tile-value { margin-top: 8px; font-size: 28px; line-height: 1.12; font-weight: 500; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.tile-note { margin-top: 8px; font-size: 13px; color: var(--muted); line-height: 1.4; }
.seg { margin-top: 10px; display: flex; gap: 2px; height: 8px; }
.seg span { display: block; height: 100%; border-radius: 4px; min-width: 2px; }
.seg-me { background: var(--you); } .seg-them { background: var(--them); }
/* Wide: five tiles as two and three; four as two and two. */
@media (min-width: 641px) {
  .tiles { grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .tile { grid-column: span 2; } .tile:nth-child(-n+2) { grid-column: span 3; }
  .tiles:has(> .tile:nth-child(4):last-child) > .tile { grid-column: span 3; }
}
.charts { margin-top: 12px; display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 12px; }
.chart figcaption { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 16px; }
.cap-note { font-size: 13px; color: var(--muted); }
.plot { position: relative; display: grid; grid-template-columns: 40px minmax(0, 1fr); grid-template-rows: 170px 24px; margin-top: 16px; }
.yaxis { position: relative; }
.yaxis span { position: absolute; right: 8px; transform: translateY(50%); font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.area { position: relative; }
.hline { position: absolute; left: 0; right: 0; height: 1px; background: var(--grid); }
.hline.base { background: var(--axis); }
.xaxis { grid-column: 2; position: relative; }
.xaxis span { position: absolute; top: 6px; transform: translateX(-50%); font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cols { position: absolute; inset: 0; display: flex; }
.col { position: relative; flex: 1 1 0; display: flex; justify-content: center; height: 100%; }
.stack { display: flex; flex-direction: column; justify-content: flex-end; gap: 2px; width: min(24px, 64%); height: 100%; }
.s { display: block; width: 100%; min-height: 1px; }
.stack .s:first-child { border-radius: 2px 2px 0 0; }
.col:hover .stack { filter: brightness(1.1); }
.s-me { background: var(--you); } .s-them { background: var(--them); }
.band { position: absolute; left: 0; right: 0; background: var(--band); }
.pace-path { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.pace-path path { fill: none; stroke: var(--you); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; vector-effect: non-scaling-stroke; }
.dot { position: absolute; width: 8px; height: 8px; margin: 0 0 -4px -4px; border-radius: 50%; background: var(--you); box-shadow: 0 0 0 2px var(--surface); }
.hit { position: absolute; top: 0; bottom: 0; }
.cross { display: none; position: absolute; top: 0; bottom: 0; left: 50%; width: 1px; background: var(--axis); }
.hit:hover .cross { display: block; }
.hit .tip { bottom: auto; top: -6px; transform: translateY(-100%); }
.hit .tip-c { transform: translate(-50%, -100%); }
.empty { margin-top: 16px; color: var(--muted); }
.table-view { margin-top: 6px; font-size: 13px; color: var(--ink-2); }
.table-view summary { padding: 4px 0; cursor: pointer; color: var(--muted); width: max-content; }
.table-view summary:hover { color: var(--ink); }
.table-view table { margin-top: 8px; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.table-view th, .table-view td { padding: 3px 16px 3px 0; text-align: left; border-bottom: 1px solid var(--grid); }
.table-view th { font-weight: 500; color: var(--ink); }

/* Who spoke when: a soft lane per speaker, rounded bars, a dashed time grid through the gaps */
.tape { margin-top: 16px; }
.track-row { display: grid; grid-template-columns: 58px minmax(0, 1fr); align-items: center; }
.track-row + .track-row { margin-top: 6px; }
.lane-name { font-size: 13px; font-weight: 500; color: var(--ink-2); white-space: nowrap; }
.tape.named .track-row { grid-template-columns: 96px minmax(0, 1fr); }
.tape.named .lane-name { overflow: hidden; text-overflow: ellipsis; padding-right: 8px; }
.track { position: relative; height: 26px; }
.lane { height: 30px; }
.lane::before { content: ""; position: absolute; inset: 0 -6px; border-radius: 8px; background: var(--lane); }
.pins-row .track, .axis-row .track { height: 22px; }
.pins-row:not(:has(.pin)) { display: none; }
.vline { position: absolute; top: 0; bottom: 0; z-index: 1; border-left: 1px dashed var(--lane-grid); }
.lane .vline { top: -3px; bottom: -3px; }
.lane .vline:first-child, .pins-row .vline:first-child { display: none; }
.turn { position: absolute; top: 6px; height: 18px; z-index: 2; border-radius: 4px; min-width: 2px; }
.turn.me { background: var(--you); } .turn.them { background: var(--them); }
.turn:hover { filter: brightness(1.12); z-index: 3; }
.tz { position: absolute; top: 0; bottom: 0; z-index: 1; }
.tz:hover + .turn { z-index: 3; filter: brightness(1.12); }
.muted { position: absolute; top: 3px; bottom: 3px; z-index: 1; border-radius: 3px; background: repeating-linear-gradient(45deg, var(--paused) 0 4px, transparent 4px 8px); box-shadow: inset 0 0 0 1px var(--grid); }
.away { position: absolute; top: 6px; height: 18px; z-index: 2; border-radius: 4px; min-width: 2px; background: var(--paused); box-shadow: inset 0 0 0 1px var(--axis); }
.moved { position: absolute; top: 3px; bottom: 3px; width: 3px; margin-left: -1.5px; z-index: 2; border-radius: 1px; background: var(--ink-2); }
.gap { position: absolute; top: 0; bottom: 0; width: 4px; margin-left: -2px; z-index: 2; background: repeating-linear-gradient(0deg, var(--muted) 0 3px, transparent 3px 6px); }
.tape-note { margin-top: 10px; font-size: 13px; color: var(--muted); }
.pin { position: absolute; top: 5px; width: 24px; height: 24px; margin-left: -12px; display: grid; place-items: center; cursor: default; }
.pin::before { content: ""; width: 10px; height: 10px; border-radius: 50%; background: var(--coach); box-shadow: 0 0 0 2px var(--surface); }
.pin-alert::before { border-radius: 2px; transform: rotate(45deg); background: var(--alert); }
.pin:focus-visible { outline: 2px solid var(--you); outline-offset: 3px; border-radius: 6px; }
.axis span { position: absolute; top: 4px; transform: translateX(-50%); font: 12px/1.5 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.axis span.start { transform: none; } .axis span.end { transform: translateX(-100%); }

/* Hover details, CSS only */
.tip { display: none; position: absolute; bottom: calc(100% + 8px); z-index: 10; width: max-content; max-width: 280px; padding: 8px 10px; border-radius: 8px; background: var(--tip-bg); color: var(--tip-ink); font-size: 13px; line-height: 1.45; text-align: left; pointer-events: none; }
.tip b { font-weight: 600; }
.tip-c { left: 50%; transform: translateX(-50%); } .tip-l { left: 0; } .tip-r { right: 0; }
/* Copy recording link's tip: under the button, lined up with its end, and never wider than the window allows. */
.tip.copy-tip { bottom: auto; top: calc(100% + 8px); left: auto; right: 0; max-width: min(280px, calc(100vw - 24px)); white-space: normal; }
.tip.copy-tip.tip-start { left: 0; right: auto; } /* the header wrapped and the button sits at the start */
.copy-wrap:hover .copy-tip, .copy-wrap:focus-within .copy-tip { display: block; }
.tip-quote { display: block; margin-top: 3px; color: var(--tip-2); }
.tip-row { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
.tip-sub { display: block; margin-top: 2px; color: var(--tip-2); white-space: nowrap; }
.lk { display: inline-block; width: 12px; height: 2px; border-radius: 1px; } .lk-me { background: var(--you); } .lk-them { background: var(--them); }
.turn:hover .tip, .tz:hover + .turn .tip, .pin:hover .tip, .pin:focus .tip, .col:hover .tip, .hit:hover .tip { display: block; }

/* Transcript: closed until Show; Copy transcript beside the title, outside the part that opens it */
.transcript { position: relative; }
.transcript summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding-right: 46px; cursor: pointer; list-style: none; }
.transcript summary::-webkit-details-marker { display: none; }
.count { margin-left: 4px; font-size: 13px; color: var(--muted); }
.tr-toggle { display: inline-flex; align-items: center; height: 32px; margin-left: auto; padding: 0 12px; border: 1px solid var(--btn-line); border-radius: 8px; background: var(--surface); font: 500 13px/1 var(--sans); color: var(--ink); }
.transcript summary:hover .tr-toggle { border-color: var(--ink); }
.transcript details:not([open]) .if-open, .transcript details[open] .if-closed { display: none; }
.transcript ol { margin-top: 16px; list-style: none; }
.tr-row { display: grid; grid-template-columns: 58px 76px minmax(0, 1fr); align-items: start; gap: 10px; padding: 9px 0; border-top: 1px solid var(--soft-line); }
.transcript.named .tr-row { grid-template-columns: 58px 104px minmax(0, 1fr); }
.transcript.unnamed .tr-row { grid-template-columns: 58px 128px minmax(0, 1fr); }
.l-at { font: 12px/24px var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.l-who { display: inline-flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 500; line-height: 24px; color: var(--ink-2); }
.transcript.named .l-who { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.transcript.named .l-who .key { flex: none; }
.l-unnamed .l-who { color: var(--muted); white-space: nowrap; } .key-unnamed { background: none; }
.tr-row p { max-width: 75ch; line-height: 24px; }
.l-coach { background: var(--wash); }
.l-coach p { color: var(--ink); }
.l-alert p { color: var(--ink-2); }
.tr-copy { position: absolute; top: 24px; right: 22px; z-index: 2; display: flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 8px; background: transparent; color: var(--ink-2); cursor: pointer; transition: background-color 150ms, color 150ms; }
.tr-copy:hover { background: var(--hover); color: var(--ink); }
.tr-copy:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--soft), 0 0 0 4px var(--brand); }
.tr-copy .ic { width: 18px; height: 18px; }
.tr-copy .ic-done, .tr-copy[data-state] .ic-copy { display: none; }
.tr-copy[data-state] .ic-done { display: block; }
.tr-copy[data-state="done"] { color: var(--ink); }
.tr-copy-tip { position: absolute; bottom: calc(100% + 6px); right: 0; padding: 5px 8px; border-radius: 8px; background: var(--tip-bg); color: var(--tip-ink); font: 500 12px/1 var(--sans); white-space: nowrap; opacity: 0; pointer-events: none; transition: opacity 120ms; }
.tr-copy:hover .tr-copy-tip, .tr-copy:focus-visible .tr-copy-tip, .tr-copy[data-state] .tr-copy-tip { opacity: 1; }
.tr-copy-tip > span { display: none; }
.tr-copy:not([data-state]) .t-copy, .tr-copy[data-state="done"] .t-done, .tr-copy[data-state="fail"] .t-fail { display: inline; }
/* Open, a round button stays at the bottom-right while you read, and goes to the last line. */
.tr-end-bar { position: sticky; bottom: 20px; z-index: 5; height: 0; display: flex; justify-content: flex-end; pointer-events: none; }
.tr-bottom { pointer-events: auto; display: flex; align-items: center; justify-content: center; width: 40px; height: 40px; margin-right: -8px; border-radius: 50%; background: var(--surface); color: var(--ink-2); box-shadow: 0 0 0 1px var(--ring), var(--shadow-menu); transform: translateY(-100%); transition: background-color 150ms, color 150ms; }
.tr-bottom:hover { background: var(--hover); color: var(--ink); }
.tr-bottom:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--soft), 0 0 0 4px var(--brand); }
.tr-bottom .ic { width: 20px; height: 20px; stroke-width: 1.8; }
#tr-end { display: block; scroll-margin-top: 55vh; }

@media (max-width: 640px) {
  .box { padding: 18px 16px; }
  .tile, .chart, .coach-card, .tape-wrap .tape { padding: 16px; }
  .coach-headline { font-size: 20px; }
  .charts { grid-template-columns: minmax(0, 1fr); }
  .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .tile:first-child, .tiles:has(> .tile:nth-child(4):last-child) > .tile:last-child { grid-column: 1 / -1; }
  .tr-row, .transcript.named .tr-row, .transcript.unnamed .tr-row { grid-template-columns: 58px minmax(0, 1fr); gap: 2px 10px; }
  .l-who, .tr-row p { grid-column: 2; }
  .moment { padding: 10px 0; }
  .track-row { grid-template-columns: 52px minmax(0, 1fr); }
  .tr-copy { top: 18px; right: 12px; }
}
@media (max-width: 420px) { .axis.long span:nth-child(even), .xaxis.long span:nth-child(even) { visibility: hidden; } }
`;

// Still or printed: nothing moves, and the controls and hover details are left off paper.
const QUIET = `
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } .icon-btn, .menu-item, .btn, .split-btn, .split-btn .ic, .jump a, .tr-copy, .tr-copy-tip, .tr-bottom { transition: none; } }
@media print { .appbar, .skip, .jump, .tip, .table-view summary, .top-open, .ask-card, .connect-card, .tr-copy, .tr-end-bar { display: none; } .table-view table { display: table; } html, body, .sheet { background: #fff; } .sheet { border: 0; margin: 0; } }
`;

const CSS = [TOKENS, PAGE, HEADER, CARDS, TABS, SECTIONS, QUIET].join('');

module.exports = { CSS };
