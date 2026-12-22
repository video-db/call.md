'use strict';

/* The app window only renders data supplied by main. Titles, transcripts, summary replies and account
 * details are text, never markup. Refreshes update the surrounding text without replacing the player. */
(function (root) {
  const { list, text, time, sec, percent, clock, stamp, duration } = root && root.CallFormat ? root.CallFormat : require('./call-format');
  const people = (call) => list(call.people || call.attendees).map((p) => typeof p === 'string' ? p : text(p && (p.label || p.name))).filter(Boolean).join(', ');
  const otherPeople = (call) => list(call && (call.people || call.attendees))
    .map((p) => (typeof p === 'string' ? p : text(p && (p.label || p.name))).trim())
    .filter((n) => n && !/^you$/i.test(n));
  const DISC_TINTS = ['sand', 'clay', 'sage', 'dusk', 'stone'];
  const discTint = (name) => DISC_TINTS[[...text(name)].reduce((a, c) => a + c.charCodeAt(0), 0) % DISC_TINTS.length];
  const SAFE_ICON_RE = /^data:image\/(?:png|svg\+xml|webp|jpeg);base64,[A-Za-z0-9+/=]+$/;
  const safeAppIcon = (value) => (typeof value === 'string' && value.length <= 131072 && SAFE_ICON_RE.test(value) ? value : null);
  // Calls group as the prototype: Today, Yesterday, Earlier this week (from Monday), Earlier.
  const dayStart = (value) => { const d = new Date(value); d.setHours(0, 0, 0, 0); return d.getTime(); };
  function groupDate(value, now = Date.now()) {
    const at = time(value);
    if (!Number.isFinite(at)) return 'Earlier';
    const today = dayStart(now), day = dayStart(at), monday = new Date(today);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    if (day === today) return 'Today';
    const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
    if (day === yesterday.getTime()) return 'Yesterday';
    if (day >= monday.getTime() && day < today) return 'Earlier this week';
    return 'Earlier';
  }
  /** A row's time: the clock today and yesterday, the weekday this week, else the date ("20 Nov"). */
  function rowWhen(value, now = Date.now()) {
    const at = time(value);
    if (!Number.isFinite(at)) return '';
    const group = groupDate(at, now), d = new Date(at);
    if (group === 'Today' || group === 'Yesterday') return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (group === 'Earlier this week') return d.toLocaleDateString(undefined, { weekday: 'short' });
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
  }
  /** Known call apps matched exactly (never by substring) so names like Webex Meetings stay as given. */
  const KNOWN_APPS = new Map([
    ['zoom', { kind: 'zoom', letter: 'Z', name: 'Zoom' }],
    ['zoom.us', { kind: 'zoom', letter: 'Z', name: 'Zoom' }],
    ['zoom.exe', { kind: 'zoom', letter: 'Z', name: 'Zoom' }],
    ['zoom workplace', { kind: 'zoom', letter: 'Z', name: 'Zoom' }],
    ['us.zoom.xos', { kind: 'zoom', letter: 'Z', name: 'Zoom' }],
    ['google meet', { kind: 'meet', letter: 'M', name: 'Google Meet' }],
    ['meet', { kind: 'meet', letter: 'M', name: 'Google Meet' }],
    ['meet.google.com', { kind: 'meet', letter: 'M', name: 'Google Meet' }],
    ['microsoft teams', { kind: 'teams', letter: 'T', name: 'Microsoft Teams' }],
    ['microsoft teams (work or school)', { kind: 'teams', letter: 'T', name: 'Microsoft Teams' }],
    ['microsoft teams classic', { kind: 'teams', letter: 'T', name: 'Microsoft Teams' }],
    ['teams', { kind: 'teams', letter: 'T', name: 'Microsoft Teams' }],
    ['ms-teams.exe', { kind: 'teams', letter: 'T', name: 'Microsoft Teams' }],
    ['teams.exe', { kind: 'teams', letter: 'T', name: 'Microsoft Teams' }],
    ['com.microsoft.teams', { kind: 'teams', letter: 'T', name: 'Microsoft Teams' }],
    ['com.microsoft.teams2', { kind: 'teams', letter: 'T', name: 'Microsoft Teams' }],
    ['slack', { kind: 'slack', letter: 'S', name: 'Slack huddle' }],
    ['slack huddle', { kind: 'slack', letter: 'S', name: 'Slack huddle' }],
    ['slack.exe', { kind: 'slack', letter: 'S', name: 'Slack huddle' }],
    ['com.tinyspeck.slackmacgap', { kind: 'slack', letter: 'S', name: 'Slack huddle' }],
    ['com.slack.slack', { kind: 'slack', letter: 'S', name: 'Slack huddle' }],
    ['webex', { kind: 'other', letter: 'W', name: 'Webex' }],
    ['webex.exe', { kind: 'other', letter: 'W', name: 'Webex' }],
    ['ciscowebexstart.exe', { kind: 'other', letter: 'W', name: 'Webex' }],
    ['cisco-systems.spark', { kind: 'other', letter: 'W', name: 'Webex' }],
    ['webex meetings', { kind: 'other', letter: 'W', name: 'Webex Meetings' }],
    ['com.cisco.webexmeetingsapp', { kind: 'other', letter: 'W', name: 'Webex Meetings' }],
    ['com.webex.meetingmanager', { kind: 'other', letter: 'W', name: 'Webex Meetings' }],
    ['gotomeeting', { kind: 'other', letter: 'G', name: 'GoToMeeting' }],
    ['goto meeting', { kind: 'other', letter: 'G', name: 'GoToMeeting' }],
    ['facetime', { kind: 'other', letter: 'F', name: 'FaceTime' }],
    ['com.apple.facetime', { kind: 'other', letter: 'F', name: 'FaceTime' }],
    ['whatsapp', { kind: 'other', letter: 'W', name: 'WhatsApp' }],
    ['whatsapp.exe', { kind: 'other', letter: 'W', name: 'WhatsApp' }],
    ['net.whatsapp.whatsapp', { kind: 'other', letter: 'W', name: 'WhatsApp' }],
    ['desktop.whatsapp', { kind: 'other', letter: 'W', name: 'WhatsApp' }],
    ['discord', { kind: 'other', letter: 'D', name: 'Discord' }],
    ['discord.exe', { kind: 'other', letter: 'D', name: 'Discord' }],
    ['com.hnc.discord', { kind: 'other', letter: 'D', name: 'Discord' }],
    ['skype', { kind: 'other', letter: 'S', name: 'Skype' }],
    ['skype.exe', { kind: 'other', letter: 'S', name: 'Skype' }],
    ['com.skype.skype', { kind: 'other', letter: 'S', name: 'Skype' }],
    ['whereby', { kind: 'other', letter: 'W', name: 'Whereby' }],
    ['jitsi', { kind: 'other', letter: 'J', name: 'Jitsi Meet' }],
    ['jitsi meet', { kind: 'other', letter: 'J', name: 'Jitsi Meet' }],
  ]);
  /** The call app, as its tile and name: exact table lookup, or the app's own name as given. */
  function appInfo(value) {
    const name = text(value).trim();
    const known = KNOWN_APPS.get(name.toLowerCase());
    if (known) return { ...known };
    return { kind: 'other', letter: name ? ([...name][0] || '').toUpperCase() : '', name };
  }
  function visibleCalls(calls, query = '') {
    const q = text(query).trim().toLocaleLowerCase();
    return list(calls).filter((c) => c && typeof c.id === 'string' && (!q || `${text(c.title)} ${people(c)} ${text(c.app)} ${appInfo(c.app).name}`.toLocaleLowerCase().includes(q)))
      .slice().sort((a, b) => (time(b.startedAt) || 0) - (time(a.startedAt) || 0));
  }
  /** The row's status: Processing with its percentage, Ready for a moment once it finished while the window was open, or what to do when it failed. */
  /** The once-only note for a hand edit set aside as a backup (lib/summary-commit.js): product words, no "error". */
  function keptEditLine(name) {
    return `Your edits are kept in “${text(name).slice(0, 80)}”.`;
  }
  function listStatus(call, { justReady = false } = {}) {
    if (call.state === 'failed') return { text: 'Couldn’t process', kind: 'failed' };
    // call.percent is already decided in main (lib/progress-display.js): a number only while it is being sent.
    if (call.state === 'processing') { const p = percent(call.percent); return { text: p === null || p <= 0 || p >= 100 ? 'Processing' : `Processing ${p}%`, kind: 'processing' }; }
    if (call.state === 'ready' && justReady) return { text: 'Ready', kind: 'ready' };
    return { text: '', kind: 'none' };
  }
  /** The row's leading disc: meeting app icon when supplied, else first other person's tinted initial, else waveform. */
  function rowAvatar(call) {
    const src = safeAppIcon(call && call.appIcon);
    const appName = appInfo(call && call.app).name;
    if (src) return { kind: 'icon', src, label: appName || 'Call' };
    const first = otherPeople(call)[0];
    if (first) return { kind: 'initial', initial: ([...first][0] || '').toUpperCase(), tint: discTint(first), label: first };
    return { kind: 'waveform', tint: 'stone', label: appName || 'Call' };
  }
  /** The row's second line: "You" or "You, <others>", followed by " · <app>" when known. */
  function rowSubtitle(call) {
    const others = otherPeople(call);
    const base = others.length ? `You, ${others.join(', ')}` : 'You';
    const appName = appInfo(call && call.app).name;
    return { text: appName ? `${base} · ${appName}` : base, solo: !others.length };
  }
  /** The live recording row derived purely from toolbar recording state, filtered by search. */
  function liveRowModel(state, query = '') {
    const r = state && state.recording;
    if (!r || !r.active) return null;
    const eventId = r.calendar_event && r.calendar_event.id;
    const upcoming = list(state.features && state.features.meetings && state.features.meetings.upcoming);
    const matched = eventId && !state.namesHidden ? upcoming.find((ev) => ev && ev.id === eventId) : null;
    const title = text(r.title).trim() || text(matched && matched.title).trim() || 'Meeting';
    const rawApp = text(r.app).trim() || (matched && matched.link && root && root.CallmdCalendar && root.CallmdCalendar.tile ? root.CallmdCalendar.tile(matched.link) : '');
    const sub = rowSubtitle({ people: r.people, app: rawApp });
    const q = text(query).trim().toLocaleLowerCase();
    if (q && !`${title} ${sub.text} ${text(rawApp)}`.toLocaleLowerCase().includes(q)) return null;
    return { title, subtitle: sub.text, solo: sub.solo, paused: Boolean(r.paused), elapsedSec: sec(r.elapsedSec) || 0, timeLabel: 'Now' };
  }
  /** Whether the Calls list shows rows, "No calls match" (including when search hides the live row), or the idle empty state. */
  function listViewMode(state, query = '') {
    const r = (state && state.recording) || {};
    const active = Boolean(r.active || r.status === 'recording' || r.status === 'paused');
    const busy = Boolean(active || (typeof r.status === 'string' && r.status !== 'idle'));
    const visible = visibleCalls(state && state.calls, query);
    const live = liveRowModel(state, query);
    const trimmed = text(query).trim();
    if (visible.length || live) return { kind: 'rows', visible, live, query: trimmed, showRecord: false, canRecord: false };
    if (trimmed || liveRowModel(state)) return { kind: 'no-match', visible, live, query: trimmed, showRecord: false, canRecord: false };
    return { kind: 'empty', visible, live, query: '', showRecord: !active, canRecord: !busy };
  }
  function safeEmbed(model) {
    try {
      const u = new URL(model.embed);
      if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/embed' || u.host !== 'player.videodb.io' || !list(model.embedHosts).includes(u.host)) return null;
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(u.searchParams.get('v') || '')) return null;
      return u.href;
    } catch { return null; }
  }
  function callMenuItems({ id, unresolvedPage, pageOffer }, open, act) {
    const items = [['Open', () => open(id)]];
    if (unresolvedPage) items.push(['Copy page link', () => act({ type: 'copy-call-page', id, pageOffer })]);
    items.push(['Show files', () => act({ type: 'open-folder', id })]);
    return items;
  }
  /** The call page's header actions: Share (existing link, never publishes), Open in VideoDB, and the ⋯ menu. */
  function callHeaderActions(model, { summaryReady = false } = {}) {
    const rec = (model && model.recording) || {};
    const linkReady = rec.status === 'ready' && Boolean(rec.playerUrl);
    const unavailableTip = rec.status === 'failed' || rec.status === 'none' ? 'No recording to share' : 'Ready when the recording finishes processing';
    const hasPage = Boolean(model && model.hasPage);
    const pagePublishable = Boolean(model && model.pagePublishable && typeof model.pageOffer === 'string');
    return {
      share: {
        label: 'Share',
        disabled: !linkReady,
        tip: linkReady ? 'Copies a link to this call' : unavailableTip,
        kind: hasPage ? 'page' : 'recording',
      },
      openVdb: {
        label: 'Open in VideoDB',
        disabled: !linkReady,
        tip: linkReady ? 'Opens the recording in VideoDB in your browser' : unavailableTip,
      },
      menu: [
        { id: 'copy-summary', icon: 'copy', label: 'Copy summary', disabled: !summaryReady },
        hasPage
          ? { id: 'copy-link', icon: 'link', label: 'Copy recording link', disabled: !linkReady }
          : { id: 'copy-call-page', icon: 'link', label: 'Copy page link', disabled: !pagePublishable },
      ],
    };
  }
  const helpers = { clock, stamp, duration, groupDate, rowWhen, appInfo, visibleCalls, listStatus, keptEditLine, safeEmbed, safeAppIcon, rowAvatar, rowSubtitle, liveRowModel, listViewMode, callMenuItems, callHeaderActions };
  if (typeof module !== 'undefined' && module.exports) module.exports = helpers;
  if (!root || !root.document || !root.callmd) return;

  const doc = root.document, page = root.CallPage;
  doc.documentElement.classList.toggle('mac', /Mac/.test(root.navigator.platform));
  doc.documentElement.classList.toggle('win', root.callmd.platform === 'win32');
  const $ = (id) => doc.getElementById(id);
  const invoke = (message) => root.callmd.invoke('app', message);
  const send = (message) => root.callmd.send('app', message);
  const ICONS = {
    refresh: 'M244,56v48a12,12,0,0,1-12,12H184a12,12,0,1,1,0-24H201.1l-19-17.38c-.13-.12-.26-.24-.38-.37A76,76,0,1,0,127,204h1a75.53,75.53,0,0,0,52.15-20.72,12,12,0,0,1,16.49,17.45A99.45,99.45,0,0,1,128,228h-1.37A100,100,0,1,1,198.51,57.06L220,76.72V56a12,12,0,0,1,24,0Z',
    calendar: 'M208,28H188V24a12,12,0,0,0-24,0v4H92V24a12,12,0,0,0-24,0v4H48A20,20,0,0,0,28,48V208a20,20,0,0,0,20,20H208a20,20,0,0,0,20-20V48A20,20,0,0,0,208,28ZM68,52a12,12,0,0,0,24,0h72a12,12,0,0,0,24,0h16V76H52V52ZM52,204V100H204V204Z',
    calls: 'M76,64A12,12,0,0,1,88,52H216a12,12,0,0,1,0,24H88A12,12,0,0,1,76,64Zm140,52H88a12,12,0,0,0,0,24H216a12,12,0,0,0,0-24Zm0,64H88a12,12,0,0,0,0,24H216a12,12,0,0,0,0-24ZM44,112a16,16,0,1,0,16,16A16,16,0,0,0,44,112Zm0-64A16,16,0,1,0,60,64,16,16,0,0,0,44,48Zm0,128a16,16,0,1,0,16,16A16,16,0,0,0,44,176Z',
    plug: 'M240.49,63.51a12,12,0,0,0-17,0L192,95,161,64l31.52-31.51a12,12,0,0,0-17-17L144,47,120.49,23.51a12,12,0,1,0-17,17L107,44,56.89,94.14a44,44,0,0,0,0,62.23l12.88,12.88L23.51,215.51a12,12,0,0,0,17,17l46.26-46.26,12.88,12.88a44,44,0,0,0,62.23,0L212,149l3.51,3.52a12,12,0,0,0,17-17L209,112l31.52-31.51A12,12,0,0,0,240.49,63.51Zm-95.6,118.63a20,20,0,0,1-28.29,0L73.86,139.4a20,20,0,0,1,0-28.29L124,61l71,71Z',
    link: 'M117.18,188.74a12,12,0,0,1,0,17l-5.12,5.12A58.26,58.26,0,0,1,70.6,228h0A58.62,58.62,0,0,1,29.14,127.92L63.89,93.17a58.64,58.64,0,0,1,98.56,28.11,12,12,0,1,1-23.37,5.44,34.65,34.65,0,0,0-58.22-16.58L46.11,144.89A34.62,34.62,0,0,0,70.57,204h0a34.41,34.41,0,0,0,24.49-10.14l5.11-5.12A12,12,0,0,1,117.18,188.74ZM226.83,45.17a58.65,58.65,0,0,0-82.93,0l-5.11,5.11a12,12,0,0,0,17,17l5.12-5.12a34.63,34.63,0,1,1,49,49L175.1,145.86A34.39,34.39,0,0,1,150.61,156h0a34.63,34.63,0,0,1-33.69-26.72,12,12,0,0,0-23.38,5.44A58.64,58.64,0,0,0,150.56,180h.05a58.28,58.28,0,0,0,41.47-17.17l34.75-34.75a58.62,58.62,0,0,0,0-82.91Z',
    search: 'M232.49,215.51,185,168a92.12,92.12,0,1,0-17,17l47.53,47.54a12,12,0,0,0,17-17ZM44,112a68,68,0,1,1,68,68A68.07,68.07,0,0,1,44,112Z',
    back: 'M168.49,199.51a12,12,0,0,1-17,17l-80-80a12,12,0,0,1,0-17l80-80a12,12,0,0,1,17,17L97,128Z',
    settings: 'M128,76a52,52,0,1,0,52,52A52.06,52.06,0,0,0,128,76Zm0,80a28,28,0,1,1,28-28A28,28,0,0,1,128,156Zm113.86-49.57A12,12,0,0,0,236,98.34L208.21,82.49l-.11-31.31a12,12,0,0,0-4.25-9.12,116,116,0,0,0-38-21.41,12,12,0,0,0-9.68.89L128,37.27,99.83,21.53a12,12,0,0,0-9.7-.9,116.06,116.06,0,0,0-38,21.47,12,12,0,0,0-4.24,9.1l-.14,31.34L20,98.35a12,12,0,0,0-5.85,8.11,110.7,110.7,0,0,0,0,43.11A12,12,0,0,0,20,157.66l27.82,15.85.11,31.31a12,12,0,0,0,4.25,9.12,116,116,0,0,0,38,21.41,12,12,0,0,0,9.68-.89L128,218.73l28.14,15.74a12,12,0,0,0,9.7.9,116.06,116.06,0,0,0,38-21.47,12,12,0,0,0,4.24-9.1l.14-31.34,27.81-15.81a12,12,0,0,0,5.85-8.11A110.7,110.7,0,0,0,241.86,106.43Zm-22.63,33.18-26.88,15.28a11.94,11.94,0,0,0-4.55,4.59c-.54,1-1.11,1.93-1.7,2.88a12,12,0,0,0-1.83,6.31L184.13,199a91.83,91.83,0,0,1-21.07,11.87l-27.15-15.19a12,12,0,0,0-5.86-1.53h-.29c-1.14,0-2.3,0-3.44,0a12.08,12.08,0,0,0-6.14,1.51L93,210.82A92.27,92.27,0,0,1,71.88,199l-.11-30.24a12,12,0,0,0-1.83-6.32c-.58-.94-1.16-1.91-1.7-2.88A11.92,11.92,0,0,0,63.7,155L36.8,139.63a86.53,86.53,0,0,1,0-23.24l26.88-15.28a12,12,0,0,0,4.55-4.58c.54-1,1.11-1.94,1.7-2.89a12,12,0,0,0,1.83-6.31L71.87,57A91.83,91.83,0,0,1,92.94,45.17l27.15,15.19a11.92,11.92,0,0,0,6.15,1.52c1.14,0,2.3,0,3.44,0a12.08,12.08,0,0,0,6.14-1.51L163,45.18A92.27,92.27,0,0,1,184.12,57l.11,30.24a12,12,0,0,0,1.83,6.32c.58.94,1.16,1.91,1.7,2.88A11.92,11.92,0,0,0,192.3,101l26.9,15.33A86.53,86.53,0,0,1,219.23,139.61Z',
    video: 'M249.45,69.31a12,12,0,0,0-12.51,1L212,88.43V72a20,20,0,0,0-20-20H32A20,20,0,0,0,12,72V184a20,20,0,0,0,20,20H192a20,20,0,0,0,20-20V167.57l24.94,18.14A12,12,0,0,0,256,176V80A12,12,0,0,0,249.45,69.31ZM188,180H36V76H188Zm44-27.57-20-14.54V118.11l20-14.54Z',
    folder: 'M216,68H133.39l-26-29.29a20,20,0,0,0-15-6.71H40A20,20,0,0,0,20,52V200.62A19.41,19.41,0,0,0,39.38,220H216.89A19.13,19.13,0,0,0,236,200.89V88A20,20,0,0,0,216,68ZM44,56H90.61l10.67,12H44ZM212,196H44V92H212Z',
    copy: 'M216,28H88A12,12,0,0,0,76,40V76H40A12,12,0,0,0,28,88V216a12,12,0,0,0,12,12H168a12,12,0,0,0,12-12V180h36a12,12,0,0,0,12-12V40A12,12,0,0,0,216,28ZM156,204H52V100H156Zm48-48H180V88a12,12,0,0,0-12-12H100V52H204Z',
    more: 'M112,60a16,16,0,1,1,16,16A16,16,0,0,1,112,60Zm16,52a16,16,0,1,0,16,16A16,16,0,0,0,128,112Zm0,68a16,16,0,1,0,16,16A16,16,0,0,0,128,180Z',
    pin: 'M238.15,78.54,177.46,17.86a20,20,0,0,0-28.3,0L97.2,70c-12.43-3.33-36.68-5.72-61.74,14.5a20,20,0,0,0-1.6,29.73l45.46,45.47-39.8,39.8a12,12,0,0,0,17,17l39.8-39.81,45.47,45.46A20,20,0,0,0,155.91,228c.46,0,.93,0,1.4-.05A20,20,0,0,0,171.87,220c4.69-6.23,11-16.13,14.44-28s3.45-22.88.16-33.4l51.7-51.87A20,20,0,0,0,238.15,78.54Zm-74.26,68.79a12,12,0,0,0-2.23,13.84c3.43,6.86,6.9,21-6.28,40.65L54.08,100.53c21.09-14.59,39.53-6.64,41-6a11.67,11.67,0,0,0,13.81-2.29l54.43-54.61,55,55Z',
    up: 'M208.49,120.49a12,12,0,0,1-17,0L140,69V216a12,12,0,0,1-24,0V69L64.49,120.49a12,12,0,0,1-17-17l72-72a12,12,0,0,1,17,0l72,72A12,12,0,0,1,208.49,120.49Z',
    x: 'M208.49,191.51a12,12,0,0,1-17,17L128,145,64.49,208.49a12,12,0,0,1-17-17L111,128,47.51,64.49a12,12,0,0,1,17-17L128,111l63.51-63.52a12,12,0,0,1,17,17L145,128Z',
    info: 'M108,84a16,16,0,1,1,16,16A16,16,0,0,1,108,84Zm128,44A108,108,0,1,1,128,20,108.12,108.12,0,0,1,236,128Zm-24,0a84,84,0,1,0-84,84A84.09,84.09,0,0,0,212,128Zm-72,36.68V132a20,20,0,0,0-20-20,12,12,0,0,0-4,23.32V168a20,20,0,0,0,20,20,12,12,0,0,0,4-23.32Z',
    clock: 'M128,20A108,108,0,1,0,236,128,108.12,108.12,0,0,0,128,20Zm0,192a84,84,0,1,1,84-84A84.09,84.09,0,0,1,128,212Zm68-84a12,12,0,0,1-12,12H128a12,12,0,0,1-12-12V72a12,12,0,0,1,24,0v44h44A12,12,0,0,1,196,128Z',
    user: 'M128,20A108,108,0,1,0,236,128,108.12,108.12,0,0,0,128,20ZM79.57,196.57a60,60,0,0,1,96.86,0,83.72,83.72,0,0,1-96.86,0ZM100,120a28,28,0,1,1,28,28A28,28,0,0,1,100,120ZM194,179.94a83.48,83.48,0,0,0-29-23.42,52,52,0,1,0-74,0,83.48,83.48,0,0,0-29,23.42,84,84,0,1,1,131.9,0Z',
    check: 'M232.49,80.49l-128,128a12,12,0,0,1-17,0l-56-56a12,12,0,1,1,17-17L96,183,215.51,63.51a12,12,0,0,1,17,17Z',
    mic: 'M128,176a48.05,48.05,0,0,0,48-48V64a48,48,0,0,0-96,0v64A48.05,48.05,0,0,0,128,176ZM96,64a32,32,0,0,1,64,0v64a32,32,0,0,1-64,0Zm40,143.6V240a8,8,0,0,1-16,0V207.6A80.11,80.11,0,0,1,48,128a8,8,0,0,1,16,0,64,64,0,0,0,128,0,8,8,0,0,1,16,0A80.11,80.11,0,0,1,136,207.6Z',
    waveform: 'M56,96v64a8,8,0,0,1-16,0V96a8,8,0,0,1,16,0ZM88,24a8,8,0,0,0-8,8V224a8,8,0,0,0,16,0V32A8,8,0,0,0,88,24Zm40,32a8,8,0,0,0-8,8V192a8,8,0,0,0,16,0V64A8,8,0,0,0,128,56Zm40,32a8,8,0,0,0-8,8v64a8,8,0,0,0,16,0V96A8,8,0,0,0,168,88Zm40-16a8,8,0,0,0-8,8v96a8,8,0,0,0,16,0V80A8,8,0,0,0,208,72Z',
    warn: 'M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm0,192a88,88,0,1,1,88-88A88.1,88.1,0,0,1,128,216Zm-8-80V80a8,8,0,0,1,16,0v56a8,8,0,0,1-16,0Zm20,36a12,12,0,1,1-12-12A12,12,0,0,1,140,172Z',
    globe: 'M128,24h0A104,104,0,1,0,232,128,104.12,104.12,0,0,0,128,24Zm88,104a87.61,87.61,0,0,1-3.33,24H174.16a157.44,157.44,0,0,0,0-48h38.51A87.61,87.61,0,0,1,216,128ZM102,168H154a115.11,115.11,0,0,1-26,45A115.27,115.27,0,0,1,102,168Zm-3.9-16a140.84,140.84,0,0,1,0-48h59.88a140.84,140.84,0,0,1,0,48ZM40,128a87.61,87.61,0,0,1,3.33-24H81.84a157.44,157.44,0,0,0,0,48H43.33A87.61,87.61,0,0,1,40,128ZM154,88H102a115.11,115.11,0,0,1,26-45A115.27,115.27,0,0,1,154,88Zm52.33,0H170.71a135.28,135.28,0,0,0-22.3-45.6A88.29,88.29,0,0,1,206.37,88ZM107.59,42.4A135.28,135.28,0,0,0,85.29,88H49.63A88.29,88.29,0,0,1,107.59,42.4ZM49.63,168H85.29a135.28,135.28,0,0,0,22.3,45.6A88.29,88.29,0,0,1,49.63,168Zm98.78,45.6a135.28,135.28,0,0,0,22.3-45.6h35.66A88.29,88.29,0,0,1,148.41,213.6Z',
    rewrite: 'M197.67,186.37a8,8,0,0,1,0,11.29C196.58,198.73,170.82,224,128,224c-37.39,0-64.53-22.4-80-39.85V208a8,8,0,0,1-16,0V160a8,8,0,0,1,8-8H88a8,8,0,0,1,0,16H55.44C67.76,183.35,93,208,128,208c36,0,58.14-21.46,58.36-21.68A8,8,0,0,1,197.67,186.37ZM216,40a8,8,0,0,0-8,8V71.85C192.53,54.4,165.39,32,128,32,85.18,32,59.42,57.27,58.34,58.34a8,8,0,0,0,11.3,11.34C69.86,69.46,92,48,128,48c35,0,60.24,24.65,72.56,40H168a8,8,0,0,0,0,16h48a8,8,0,0,0,8-8V48A8,8,0,0,0,216,40Z',
    sparkle: 'M199,125.31l-49.88-18.39L130.69,57a19.92,19.92,0,0,0-37.38,0L74.92,106.92,25,125.31a19.92,19.92,0,0,0,0,37.38l49.88,18.39L93.31,231a19.92,19.92,0,0,0,37.38,0l18.39-49.88L199,162.69a19.92,19.92,0,0,0,0-37.38Zm-63.38,35.16a12,12,0,0,0-7.11,7.11L112,212.28l-16.47-44.7a12,12,0,0,0-7.11-7.11L43.72,144l44.7-16.47a12,12,0,0,0,7.11-7.11L112,75.72l16.47,44.7a12,12,0,0,0,7.11,7.11L180.28,144ZM140,40a12,12,0,0,1,12-12h12V16a12,12,0,0,1,24,0V28h12a12,12,0,0,1,0,24H188V64a12,12,0,0,1-24,0V52H152A12,12,0,0,1,140,40ZM252,88a12,12,0,0,1-12,12h-4v4a12,12,0,0,1-24,0v-4h-4a12,12,0,0,1,0-24h4V72a12,12,0,0,1,24,0v4h4A12,12,0,0,1,252,88Z',
    // A call's tabs: lines for Summary, three waves for Transcript, a lightbulb for Coach.
    Summary: 'M208,28H48A20,20,0,0,0,28,48V208a20,20,0,0,0,20,20H208a20,20,0,0,0,20-20V48A20,20,0,0,0,208,28Zm-4,176H52V52H204ZM76,92A12,12,0,0,1,88,80h80a12,12,0,0,1,0,24H88A12,12,0,0,1,76,92Zm0,36a12,12,0,0,1,12-12h80a12,12,0,0,1,0,24H88A12,12,0,0,1,76,128Zm0,36a12,12,0,0,1,12-12h48a12,12,0,0,1,0,24H88A12,12,0,0,1,76,164Z',
    Transcript: [[61, 85, 30, 86, 15], [113, 45, 30, 166, 15], [165, 85, 30, 86, 15]],
    Coach: 'M180,232a12,12,0,0,1-12,12H88a12,12,0,0,1,0-24h80A12,12,0,0,1,180,232Zm40-128a91.51,91.51,0,0,1-35.17,72.35A12.26,12.26,0,0,0,180,186v2a20,20,0,0,1-20,20H96a20,20,0,0,1-20-20v-2a12,12,0,0,0-4.7-9.51A91.57,91.57,0,0,1,36,104.52C35.73,54.69,76,13.2,125.79,12A92,92,0,0,1,220,104Zm-24,0a68,68,0,0,0-69.65-68C89.56,36.88,59.8,67.55,60,104.38a67.71,67.71,0,0,0,26.1,53.19A35.87,35.87,0,0,1,100,184h56.1A36.13,36.13,0,0,1,170,157.49,67.68,67.68,0,0,0,196,104Z',
  };
  function el(tag, cls, value) {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (value !== undefined) e.textContent = String(value);
    return e;
  }
  function svg256(name, cls, size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 256 256');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('class', cls);
    svg.setAttribute('aria-hidden', 'true');
    if (size) { svg.setAttribute('width', String(size)); svg.setAttribute('height', String(size)); }
    const spec = ICONS[name] || ICONS.calls;
    if (Array.isArray(spec)) {
      for (const [x, y, width, height, rx] of spec) {
        const r = doc.createElementNS(ns, 'rect');
        r.setAttribute('x', String(x)); r.setAttribute('y', String(y)); r.setAttribute('width', String(width)); r.setAttribute('height', String(height)); r.setAttribute('rx', String(rx));
        svg.append(r);
      }
    } else {
      const p = doc.createElementNS(ns, 'path');
      p.setAttribute('d', spec);
      svg.append(p);
    }
    return svg;
  }
  const icon = (name) => svg256(name, 'icon');
  const headerIcon = (name, size = 14) => svg256(name, 'hdr-icon', size);
  function vdbIcon() {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 1056 1056');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('class', 'vdb');
    svg.setAttribute('aria-hidden', 'true');
    for (const points of ['12,86 628,86 320,688', '802,86 1046,86 582,942 338,942']) {
      const poly = doc.createElementNS(svg.namespaceURI, 'polygon');
      poly.setAttribute('points', points);
      svg.append(poly);
    }
    return svg;
  }
  /** An ⓘ that explains on hover or focus (app.css .info), reachable by keyboard. */
  function infoMark(text) {
    const b = el('button', 'info'); b.type = 'button'; b.dataset.tip = text; b.setAttribute('aria-label', text); b.append(icon('info'));
    return b;
  }
  /** A hover and focus tip with the same words as its accessible name (app.css [data-tip]). */
  function tipped(node, words) { node.dataset.tip = words; node.setAttribute('aria-label', words); node.classList.add('tipped'); return node; }
  function button(label, cls, action) {
    const b = el('button', cls, label); b.type = 'button'; if (action) b.addEventListener('click', action); return b;
  }
  function mark(id) {
    const span = el('span', 'assistant-mark');
    // Only these bundled brand assets are markup; no values from a call enter innerHTML.
    if (typeof MARKS !== 'undefined' && (id === 'claude' || id === 'chatgpt')) span.innerHTML = MARKS[id];
    else span.append(icon('link'));
    return span;
  }
  doc.querySelectorAll('[data-icon]').forEach((n) => n.append(icon(n.dataset.icon)));
  const S = { arrival: null, arrived: new Map(), knownIds: null, justReady: new Map(), processing: new Set(), view: 'calls', state: { calls: [], routes: [], recording: {} }, selected: null, model: null, tab: 'Summary', talkOpen: null, pinsOpen: true, askTarget: 'ask', query: '', transcriptQuery: '', ticks: new Map(), load: 0, pending: false, detailStamp: '', listStamp: '', connectStamp: '', whatsNewStamp: '', windowNote: '', seeItRun: 0, pendingPulse: '', pendingNotesScroll: false, pulseTimer: null, playerUrl: null, noticeTimer: null, shareTimer: null, vdbTimer: null, rewriteOpen: false, rewriteSettled: false, rewriteSubmitting: false, rewriteDraft: '', rewriteChips: [], rewriteLanguage: undefined, summaryAnim: '', prevRewriteState: null, pendingSlideDir: 0, pendingVersionFocus: '', announcedVersionKey: null };
  const recordingBusy = () => {
    const r = S.state.recording || {};
    return Boolean(r.active || (typeof r.status === 'string' && r.status !== 'idle'));
  };
  // A notice rises in; a thin line under it drains for the time it has left, and stops while the pointer is on it.
  function notice(message) {
    const box = $('notice'), line = el('i', 'toast-line'); line.setAttribute('aria-hidden', 'true');
    box.replaceChildren(el('span', '', message), line); box.hidden = false;
    box.classList.remove('leaving', 'show'); void box.offsetWidth; box.classList.add('show');
    clearTimeout(S.noticeTimer);
    line.addEventListener('animationend', hideNotice, { once: true });
    if (RM.matches) S.noticeTimer = setTimeout(hideNotice, 5500);
  }
  function hideNotice() {
    const box = $('notice'); clearTimeout(S.noticeTimer); box.classList.add('leaving');
    S.noticeTimer = setTimeout(() => { box.hidden = true; box.classList.remove('leaving', 'show'); }, 140);
  }
  async function action(message) {
    try {
      const reply = await invoke(message);
      if (reply?.refresh === 'queued-recording') notice('Checks after this recording');
      else if (reply?.refresh === 'cooldown') notice('Checked a moment ago');
      else if (reply && reply.message) notice(reply.message);
      else if (reply && reply.ok === false) notice('That action couldn’t be completed. Please try again.');
      await refreshState();
      if (S.view === 'call') await refreshCall();
    } catch { notice('That action couldn’t be completed. Please try again.'); }
  }
  async function seek(at, source = null) {
    if (!S.model || sec(at) === null) return;
    if (!safeEmbed(S.model)) { notice('The recording isn’t ready to play yet.'); return; }
    seen(at, source);
    try {
      const reply = await invoke({ type: 'seek', id: S.selected, at });
      if (reply && reply.ok === false) notice(reply.message || 'The player isn’t ready yet. Press play and try again.');
    } catch { notice('The player isn’t ready yet. Press play and try again.'); }
  }
  /** A time was clicked: the player glows once, the line it was on lights up, and on Transcript the line at that
   * time scrolls into view and lights up too. */
  function lightUp(node) {
    if (!node) return;
    node.classList.remove('hl'); void node.offsetWidth; node.classList.add('hl');
    clearTimeout(node.hlTimer); node.hlTimer = setTimeout(() => node.classList.remove('hl'), 1200);
  }
  function seen(at, source) {
    const slot = $('player-slot');
    if (slot && slot.querySelector('.player')) {
      const glow = slot.querySelector('.player-glow') || el('span', 'player-glow');
      glow.setAttribute('aria-hidden', 'true'); glow.remove(); slot.prepend(glow);
      glow.addEventListener('animationend', () => glow.remove(), { once: true });
      if (RM.matches) setTimeout(() => glow.remove(), 760);
    }
    if (source) lightUp(source.closest('.ctip, li, p, .pin-row, .bub'));
    if (S.tab !== 'Transcript' || (source && source.matches('.bub'))) return;
    let line = null;
    for (const node of doc.querySelectorAll('#transcript-lines .bub')) if (Number(node.dataset.at) <= at + 0.01) line = node;
    if (!line) return;
    const body = $('call-body'), b = body.getBoundingClientRect(), r = line.getBoundingClientRect();
    if (r.top < b.top + 4 || r.bottom > b.bottom - 4) body.scrollTo({ top: body.scrollTop + (r.top - b.top) - b.height / 3, behavior: RM.matches ? 'auto' : 'smooth' });
    lightUp(line);
  }
  /** The transcript line a time comes from: who said it and when, for the quote shown over a time. */
  function lineAt(at) {
    let found = null;
    for (const line of list(S.model && S.model.segments)) if (sec(line.start) !== null && line.start <= at + 0.01) found = line;
    return found;
  }
  function quoteShow(target, quote, at) {
    const box = $('quote'), line = sec(at) !== null ? lineAt(at) : null; box.replaceChildren();
    if (line) {
      const head = el('small'), who = el('b', line.src === 'me' ? 'me' : '', line.src === 'me' ? 'You' : text(line.name) || 'Them');
      head.append(who, doc.createTextNode(` · ${stamp(line.start)}`)); box.append(head);
    }
    box.append(doc.createTextNode(`“${quote}”`)); box.hidden = false;
    const r = target.getBoundingClientRect();
    const left = Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, r.left)), top = Math.max(8, r.top - box.offsetHeight - 8);
    box.style.left = `${left}px`; box.style.top = `${top}px`;
    // It grows out of the time it belongs to.
    box.style.transformOrigin = `${Math.round(r.left + r.width / 2 - left)}px ${top + box.offsetHeight <= r.top ? '100%' : '0'}`;
    target.setAttribute('aria-describedby', 'quote');
  }
  function quoteHide(target) { $('quote').hidden = true; if (target) target.removeAttribute('aria-describedby'); }
  function chip(at, quote) {
    if (sec(at) === null) return null;
    const b = button(clock(at), 'time-chip', () => seek(at, b));
    b.setAttribute('aria-label', `Play from ${clock(at)}`);
    if (quote) {
      b.addEventListener('pointerenter', () => quoteShow(b, quote, at));
      b.addEventListener('pointerleave', () => quoteHide(b));
      b.addEventListener('focus', () => quoteShow(b, quote, at));
      b.addEventListener('blur', () => quoteHide(b));
    }
    return b;
  }
  const callMenuOpen = () => Boolean($('call-more-menu')?.classList.contains('open'));
  function closeCallMenu() {
    $('call-more-menu')?.classList.remove('open');
    const btn = $('call-more');
    if (btn) { btn.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); }
  }
  const rewriteComposerOpen = () => Boolean(S.rewriteOpen && $('rewrite-composer')?.classList.contains('open'));
  function closeRewriteComposer(restoreFocus = false) {
    S.rewriteOpen = false;
    S.rewriteSettled = false;
    const comp = $('rewrite-composer'), btn = $('rewrite-btn');
    if (comp) { comp.classList.remove('open', 'settled'); comp.setAttribute('aria-hidden', 'true'); comp.inert = true; }
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (restoreFocus && btn) btn.focus({ preventScroll: true });
  }
  function openRewriteComposer() {
    closeRowMenu();
    closeCallMenu();
    closeHelpMenu();
    const comp = $('rewrite-composer'), btn = $('rewrite-btn');
    if (!comp || !btn || btn.disabled || btn.classList.contains('faded')) return;
    S.rewriteOpen = true;
    S.rewriteSettled = false;
    comp.classList.remove('settled');
    comp.classList.add('open');
    comp.setAttribute('aria-hidden', 'false');
    comp.inert = false;
    btn.setAttribute('aria-expanded', 'true');
    const input = $('rewrite-input');
    if (input) input.focus({ preventScroll: true });
    root.requestAnimationFrame(() => {
      if (S.rewriteOpen && $('rewrite-composer')) {
        S.rewriteSettled = true;
        $('rewrite-composer').classList.add('settled');
      }
    });
  }
  function toggleRewriteComposer() {
    if (rewriteComposerOpen()) closeRewriteComposer(true);
    else openRewriteComposer();
  }
  let navHelpPress = false;
  const helpMenuOpen = () => Boolean($('help-menu') && !$('help-menu').hidden);
  function closeHelpMenu() {
    navHelpPress = false;
    const menu = $('help-menu'), btn = $('nav-help');
    if (menu) menu.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  function toggleHelpMenu() {
    navHelpPress = false;
    const menu = $('help-menu'), btn = $('nav-help');
    if (!menu || !btn) return;
    if (recordingBusy()) { closeHelpMenu(); return; }
    const opening = menu.hidden;
    closeRowMenu();
    closeCallMenu();
    menu.hidden = !opening;
    btn.setAttribute('aria-expanded', String(opening));
    if (opening) menu.querySelector('button')?.focus();
  }
  function clearPulse() {
    const spot = $('edu-spot');
    if (spot) { spot.classList.remove('pulse'); if ($('edu-coach')?.hidden) spot.hidden = true; }
    clearTimeout(S.pulseTimer);
    S.pulseTimer = null;
  }
  function pulseInWindow(sel) {
    clearPulse();
    const spot = $('edu-spot'), node = sel && doc.querySelector(sel);
    if (!spot || !node || node.hidden || node.closest('[hidden]') || !node.getClientRects().length) return false;
    node.scrollIntoView({ block: 'nearest', behavior: RM.matches ? 'auto' : 'smooth' });
    const r = node.getBoundingClientRect(), pad = 6;
    spot.hidden = false;
    Object.assign(spot.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px` });
    void spot.offsetWidth;
    spot.classList.add('pulse');
    S.pulseTimer = setTimeout(clearPulse, RM.matches ? 2400 : 1000);
    return true;
  }
  /** The view changes: main is told, so Settings (its own page over the main area) closes when it is left. */
  function go(view, { sample = false, keepSeeIt = false } = {}) {
    const was = S.view; S.view = view;
    S.pendingNotesScroll = false;
    if (!keepSeeIt) S.seeItRun++;
    closeHelpMenu();
    if (was !== view) {
      closeCallMenu();
      closeRewriteComposer(false);
      clearPulse();
      clearTimeout(S.shareTimer); clearTimeout(S.vdbTimer);
      send({ type: 'view', view, ...(sample ? { sample: true } : {}) }); // the made-up sample is never counted
    }
  }
  function header() {
    const current = S.view === 'connect' ? 'nav-connect' : S.view === 'settings' ? 'settings' : S.view === 'whats-new' ? 'nav-help' : 'nav-calls';
    for (const id of ['nav-calls', 'nav-connect', 'nav-help', 'settings']) {
      const node = $(id);
      if (!node) continue;
      if (id === current) node.setAttribute('aria-current', 'page'); else node.removeAttribute('aria-current');
    }
    placeGlide(current);
    $('call-count').textContent = S.state.calls.length || '';
    $('view-title').textContent = S.view === 'connect' ? 'Connect' : S.view === 'settings' ? 'Settings' : S.view === 'whats-new' ? 'What’s new' : 'Calls';
    $('view-title').hidden = S.view === 'call';
    $('back').hidden = S.view !== 'call' && S.view !== 'whats-new';
    $('search-label').hidden = S.view !== 'calls';
    const dot = $('wn-dot');
    if (dot) dot.hidden = !(S.state.whatsNew && S.state.whatsNew.dot === true);
    // Record is on the Calls list; while a call records, every view shows the recording with Stop.
    const r = S.state.recording || {}, active = Boolean(r.active || r.status === 'recording' || r.status === 'paused');
    $('record').hidden = active || S.view !== 'calls';
    $('record').disabled = recordingBusy();
    $('rec-pill').hidden = !active;
    $('rec-pill').classList.toggle('paused', Boolean(r.paused));
    $('rec-label').textContent = r.paused ? 'Paused' : 'Recording';
    $('rec-clock').textContent = clock(r.elapsedSec);
    $('stop').disabled = r.status === 'stopping';
    // The sidebar's foot: the signed-in email beside the gear that is Settings.
    const email = text(S.state.account && S.state.account.email);
    $('account-label').textContent = email || 'Not signed in'; $('account-label').title = email;
    $('avatar').textContent = email ? email.slice(0, 1).toUpperCase() : '';
    $('avatar').classList.toggle('none', !email);
    // Above it, the credit balance and Add credit, only while it is known; low, the amount turns amber and Add credit a button.
    const credit = email && S.state.credit && typeof S.state.credit.amount === 'string' ? S.state.credit : null;
    $('credit').hidden = !credit;
    if (credit) { $('credit-amount').textContent = credit.amount; $('credit').classList.toggle('low', credit.low === true); }
    $('search-shortcut').textContent = S.state.platform === 'darwin' ? '⌘K' : 'Ctrl K';
    renderTip();
    renderGetStarted();
    placePointer();
  }
  /** The tip at the sidebar's foot (main.js windowTip): drawn again only when it changes, so it rises in once. */
  function renderTip() {
    const tip = S.state.tip && typeof S.state.tip.id === 'string' ? S.state.tip : null, box = $('tip-card');
    const key = tip ? JSON.stringify(tip) : '';
    if (box.dataset.key === key) return;
    box.dataset.key = key; box.hidden = !tip;
    if (!tip) { box.replaceChildren(); return; }
    const close = button('', 'tip-close', () => action({ type: 'tip-close', id: tip.id }));
    close.setAttribute('aria-label', 'Close tip'); close.title = 'Close'; close.append(icon('x'));
    const acts = list(tip.actions).filter((a) => a && typeof a.id === 'string').map((a) => button(text(a.label), 'button', () => action({ type: 'tip-action', id: tip.id, act: a.id })));
    box.replaceChildren(close, el('b', 'tip-title', text(tip.title)), el('span', 'tip-line', text(tip.line)), ...acts);
  }
  /**
   * Get started (lib/education.js): the checklist above the sidebar's foot, and one pointer at a time on the control a
   * step is about. A step opens its page first; Next marks it done and points at the next; recording always wins
   * (main.js closes the pointer). The sample call is opened only from here.
   */
  const EDU_VIEW = { record: 'calls', find: 'calls', transcript: 'call', ask: 'call', 'open-calls': 'settings' };
  function renderGetStarted() {
    const edu = S.state.education && Array.isArray(S.state.education.steps) ? S.state.education : null, box = $('get-started');
    const key = edu ? JSON.stringify(edu.steps) : '';
    if (box.dataset.key === key) return;
    box.dataset.key = key; box.hidden = !edu;
    const coach = $('edu-coach'); if (coach.parentNode === box) doc.body.append(coach);
    if (!edu) { box.replaceChildren(); return; }
    const done = edu.steps.filter((s) => s.done).length;
    const head = el('div', 'gs-head');
    const close = button('', 'gs-close', () => action({ type: 'education-dismiss' }));
    close.setAttribute('aria-label', 'Close Get started'); close.title = 'Close'; close.append(icon('x'));
    head.append(el('b', '', 'Get started'), el('span', 'gs-count', `${done}/${edu.steps.length}`), close);
    const rows = edu.steps.map((s) => {
      const row = button('', 'gs-step' + (s.done ? ' done' : ''), () => startStep(s.id));
      const tick = el('span', 'gs-tick'); tick.setAttribute('aria-hidden', 'true'); if (s.done) tick.append(icon('check'));
      row.append(tick, el('span', '', text(s.title)));
      row.setAttribute('aria-label', `${text(s.title)}${s.done ? ', done' : ''}`);
      return row;
    });
    const sample = button('', 'gs-sample', () => openCall(text(edu.sample)));
    sample.append(el('span', 'sample-badge', 'Sample'), el('span', '', 'Sample call'));
    box.replaceChildren(head, ...rows, sample);
  }
  async function startStep(step) {
    const view = EDU_VIEW[step];
    if (!view) return;
    if (view === 'calls' && S.view !== 'calls') showCalls();
    if (view === 'call' && !(S.view === 'call' && S.selected === S.state.education?.sample)) await openCall(text(S.state.education?.sample));
    if (view === 'call') changeTab(step === 'transcript' ? 'Summary' : S.tab);
    await action({ type: 'education-point', step });
  }
  async function stepDone(step) {
    const reply = await invoke({ type: 'education-done', step }).catch(() => null);
    await refreshState();
    if (reply && reply.next) startStep(reply.next);
  }
  function placePointer() {
    const p = S.state.education && S.state.education.pointer, spot = $('edu-spot'), coach = $('edu-coach');
    const target = p && p.view !== 'settings' && p.view === S.view ? doc.querySelector(p.sel) : null;
    if (!p || (p.view !== 'settings' && !target) || (p.view === 'settings' && S.view !== 'settings')) {
      if (!spot.classList.contains('pulse')) spot.hidden = true;
      coach.hidden = true; coach.dataset.step = ''; return;
    }
    clearPulse();
    const steps = S.state.education.steps, at = steps.findIndex((s) => s.id === p.step);
    if (coach.dataset.step !== p.step) {
      coach.dataset.step = p.step;
      const title = el('b', 'edu-title', text(p.title)); title.id = 'edu-coach-title';
      const back = button('Back', 'button quiet', () => startStep(steps[at - 1].id)); back.hidden = at <= 0;
      const next = button(at === steps.length - 1 ? 'Done' : 'Next', 'button primary', () => stepDone(p.step));
      const skip = button('Skip', 'button quiet', () => action({ type: 'education-skip' }));
      const acts = el('div', 'edu-acts'); acts.append(skip, el('span', 'edu-gap'), back, next);
      coach.replaceChildren(el('span', 'edu-step', `Get started · ${at + 1} of ${steps.length}`), title, el('p', 'edu-body', text(p.body)), acts);
      coach.classList.remove('lift'); void coach.offsetWidth; coach.classList.add('lift');
    }
    coach.hidden = false;
    if (!target) {
      // Settings is its own page over the main area, so nothing can float above it: the card opens inside the checklist,
      // and the row itself rings in Settings (settings.js).
      spot.hidden = true;
      if (coach.parentNode !== $('get-started')) $('get-started').append(coach);
      coach.classList.add('docked'); coach.style.left = ''; coach.style.top = '';
      return;
    }
    if (coach.parentNode !== doc.body) doc.body.append(coach);
    coach.classList.remove('docked');
    const vw = innerWidth, vh = innerHeight, cw = coach.offsetWidth, ch = coach.offsetHeight;
    const r = target.getBoundingClientRect(), pad = 6;
    spot.hidden = false;
    Object.assign(spot.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px` });
    const below = r.bottom + 12 + ch < vh;
    const left = Math.max(12, Math.min(vw - cw - 12, r.left + r.width / 2 - cw / 2));
    coach.style.left = `${Math.round(left)}px`;
    coach.style.top = `${Math.round(below ? r.bottom + 12 : Math.max(12, r.top - ch - 12))}px`;
  }
  addEventListener('resize', () => placePointer());
  // The call page draws after its data arrives: the pointer finds its control when it appears.
  new MutationObserver(() => { if (S.state.education?.pointer) placePointer(); }).observe($('content'), { childList: true, subtree: true });
  doc.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('edu-coach').hidden && !helpMenuOpen()) { e.stopPropagation(); action({ type: 'education-point', step: '' }); }
  }, true);
  /** The sidebar's one highlight slides to the current item; it is placed at once the first time and on a resize. */
  let glideAt = null;
  function placeGlide(id = glideAt, animate = true) {
    const glide = $('nav-glide'), target = id && $(id), side = glide && glide.parentElement;
    if (!target || !side) return;
    const s = side.getBoundingClientRect(), r = target.getBoundingClientRect();
    if (!r.width) return;
    const still = !animate || !glideAt || !side.classList.contains('gliding');
    if (still) glide.style.transition = 'none';
    Object.assign(glide.style, { width: `${r.width}px`, height: `${r.height}px`, transform: `translate(${r.left - s.left}px, ${r.top - s.top}px)`, borderRadius: getComputedStyle(target).borderTopLeftRadius });
    if (still) { void glide.offsetWidth; glide.style.transition = ''; }
    glideAt = id; side.classList.add('gliding');
  }
  function empty(title, message, record = false) {
    const box = el('div', 'empty'), glyph = el('div', 'empty-icon'); glyph.append(icon('waveform'));
    box.append(glyph, el('h2', '', title), el('p', '', message));
    if (record) {
      const r = S.state.recording || {};
      if (!(r.active || r.status === 'recording' || r.status === 'paused')) {
        const btn = button('Record a call', 'record', () => action({ type: 'record' }));
        btn.disabled = recordingBusy();
        const dot = el('span', 'record-dot'); dot.setAttribute('aria-hidden', 'true');
        btn.prepend(dot);
        box.append(btn);
      }
    }
    return box;
  }
  function glyph(app, small = false) {
    const info = appInfo(app), box = el('span', `app-glyph ${info.kind}${small ? ' small' : ''}`);
    if (info.letter) box.textContent = info.letter; else box.append(icon('video'));
    box.title = info.name || 'Call'; box.setAttribute('aria-hidden', 'true'); return box;
  }
  function renderRowAvatar(call) {
    const wrap = el('span', 'disc-wrap');
    wrap.setAttribute('aria-hidden', 'true');
    const av = rowAvatar(call);
    const disc = el('span', av.kind === 'icon' ? 'app-glyph disc icon-disc' : `app-glyph disc ${av.tint}`);
    if (av.kind === 'icon') {
      const img = el('img'); img.src = av.src; img.alt = ''; img.width = 26; img.height = 26;
      disc.append(img);
    } else if (av.kind === 'initial') {
      disc.textContent = av.initial;
    } else {
      disc.append(icon('waveform'));
    }
    disc.title = av.label;
    wrap.append(disc);
    return wrap;
  }
  const calendar = root.CallmdCalendar;
  const pieWindow = 15 * 60_000;
  const comingUp = el('section', 'cu');
  comingUp.setAttribute('aria-label', 'Coming up');
  const heading = el('h2', 'day cu-head');
  const checking = el('span', 'cu-checking', 'Checking your calendar…');
  checking.setAttribute('role', 'status');
  const refresh = button('', 'icon-button cu-refresh tipped', () => action({ type: 'meetings-refresh' }));
  refresh.setAttribute('aria-label', 'Check your calendar now');
  refresh.append(icon('refresh'));
  heading.append(el('span', '', 'Coming up'), checking, refresh);
  const meetings = el('div', 'cu-rows');
  comingUp.append(heading, meetings);
  const setup = el('div', 'cu-row setup');
  const setupTitle = el('span', 'row-title');
  setupTitle.append(el('strong', '', 'Connect your calendar'));
  const configure = button('Set up', 'cu-act always tipped', () => action({ type: 'settings', tab: 'assistants', focus: 'meetings-setup' }));
  configure.dataset.tip = 'Names your calls and shows your meetings here';
  const setupEnd = el('span', 'cu-end');
  setupEnd.append(configure);
  setup.append(meetingLead([]), setupTitle, setupEnd);
  const meetingSkeleton = el('div', 'skeleton');
  meetingSkeleton.setAttribute('aria-hidden', 'true');

  function checkTip(run) {
    const stamp = value => Number.isFinite(time(value)) ? calendar.clock.format(time(value)) : '';
    if (run.state === 'paused') return run.resetTime ? `Checks again after ${stamp(run.resetTime) || run.resetTime}` : 'Checks again later';
    if (run.state === 'no-calendar') return 'No calendar found. Settings › Meeting integration';
    const updated = stamp(run.lastSuccess?.at || (run.state === 'ok' && run.updatedAt));
    const next = stamp(run.nextAt);
    return [run.state === 'failed' && 'The last check didn’t finish', updated && `Updated ${updated}`, next && `Next check ${next}`]
      .filter(Boolean).join(' · ') || 'Check your calendar now';
  }

  function meetingLead(names) {
    const lead = el('span', 'disc-wrap');
    lead.setAttribute('aria-hidden', 'true');
    const front = el('span', 'disc ' + (names[0] ? discTint(names[0]) : 'stone'));
    if (names[0]) front.textContent = names[0].trim().split(/\s+/).slice(0, 2).map(word => [...word][0]).join('');
    else front.append(icon('calendar'));
    lead.append(front);
    return lead;
  }

  let joiningMeeting = false;
  function meetingRow(id) {
    const row = el('div', 'cu-row');
    row.setAttribute('role', 'listitem');
    const title = el('span', 'row-title'), name = el('strong'), sub = el('small');
    title.append(name, sub);
    const end = el('span', 'cu-end');
    const join = record => action({ type: 'meeting-join', id, record });
    let items;
    const more = button('', 'cu-more', () => openMenu(more, items));
    more.setAttribute('aria-haspopup', 'menu');
    more.append(icon('more'));
    const when = el('span', 'cu-when'), pie = el('span', 'cu-pie'), relative = el('span');
    when.setAttribute('role', 'time');
    pie.setAttribute('aria-hidden', 'true');
    when.append(pie, relative);
    const grow = el('span', 'cu-grow'), wrap = el('span');
    const act = button('', 'cu-act', async e => {
      if (e.detail > 1 || joiningMeeting || act.getAttribute('aria-disabled') === 'true') return;
      // Cover the gap before main reports starting or stopping.
      joiningMeeting = true;
      renderComingUp();
      try { await join(true); }
      finally {
        joiningMeeting = false;
        if (S.view === 'calls') renderComingUp();
      }
    });
    wrap.append(act);
    grow.append(wrap);
    end.append(more, when, grow);
    row.append(meetingLead([]), title, end);

    let details, lastStart, wasNext;
    function update(event, next, now, tick) {
      const { start, link, attendees } = event;
      const { recording, reminders } = S.state;
      const hidden = S.state.namesHidden ?? recording?.active;
      const guests = hidden ? [] : attendees;
      const count = hidden ? 0 : event.attendeeCount;
      const stamp = JSON.stringify([event.title, link, start, event.end, guests, count]);
      if (stamp !== details) {
        details = stamp;
        row.firstChild.replaceWith(meetingLead(root.CallmdInvitees.inviteeNames(guests)));
        name.textContent = event.title;
        const line = [calendar.range(start, event.end), calendar.people(guests, count)].filter(Boolean).join(' · ');
        sub.replaceChildren(el('span', 'cu-details', line));
        more.setAttribute('aria-label', `More for ${event.title}`);
      }
      const skipped = list(reminders?.skipped).includes(id);
      items = [];
      if (link) items.push(['Join without recording', () => join(false)]);
      if (!skipped && reminders?.enabled !== false && !reminders?.paused) items.push(['Skip reminder', () => action({ type: 'meeting-skip', id })]);
      more.hidden = !items.length;
      const joinable = calendar.joinable(event, now, reminders) && !skipped;
      const disabled = !joinable || joiningMeeting || recording?.status === 'starting' || recording?.status === 'stopping';
      const label = recording?.active ? 'Stop and record' : link ? 'Join and record' : 'Record';
      if (act.textContent !== label) act.textContent = label;
      act.setAttribute('aria-label', `${label}: ${event.title}`);
      // Disabling the focused button would send focus back to the document.
      if (doc.activeElement !== act || !disabled) act.disabled = disabled;
      act.setAttribute('aria-disabled', String(disabled));
      row.classList.toggle('joinable', joinable);
      row.classList.toggle('live', start <= now);
      row.classList.toggle('next', next);
      // Main also sends recording state every few seconds. Only the clock advances the pie.
      if (!tick && lastStart === start && wasNext === next && (start <= now) === (relative.textContent === 'Now')) return;
      lastStart = start;
      wasNext = next;
      const words = calendar.relative(start, now);
      if (relative.textContent !== words) relative.textContent = words;
      when.setAttribute('aria-label', next ? 'next, ' + words : words);
      when.title = start <= now ? 'Started ' + calendar.clock.format(start) : '';
      const remaining = start - now;
      pie.hidden = !next || remaining <= 0 || remaining > pieWindow || dayStart(start) !== dayStart(now);
      if (!pie.hidden) pie.style.setProperty('--deg', 360 * (1 - remaining / pieWindow) + 'deg');
    }
    return { row, update };
  }

  // Retain the controls across clock ticks, list refreshes and changes to calendar metadata.
  const meetingRows = new Map();
  function renderComingUp(tick = false) {
    const { account, features, recording } = S.state;
    const model = features?.meetings;
    if (!account?.signedIn || !model || (!model.on && model.configured) || S.query) {
      if (comingUp.querySelector('.cu-more.open')) closeRowMenu();
      comingUp.remove();
      meetingRows.clear();
      meetings.replaceChildren();
      return;
    }
    if (!comingUp.isConnected) $('content').prepend(comingUp);
    const run = model.run || {};
    const loading = run.state === 'running';
    const connect = !model.on || run.state === 'no-calendar';
    checking.hidden = !loading;
    refresh.hidden = !loading && connect && !run.lastSuccess;
    refresh.disabled = run.state === 'paused';
    refresh.classList.toggle('spin', loading);
    refresh.classList.toggle('lost', run.state === 'no-calendar' && !!run.lastSuccess);
    refresh.dataset.tip = checkTip(run);
    refresh.setAttribute('aria-description', refresh.dataset.tip);
    const placeholder = loading && !run.lastSuccess ? meetingSkeleton : connect ? setup : null;
    const now = Date.now();
    const recordedId = recording?.status === 'starting' ? null : recording?.calendar_event?.id;
    const events = placeholder ? [] : calendar.upcoming(model.upcoming, now, recordedId);
    if (placeholder) meetings.removeAttribute('role');
    else meetings.setAttribute('role', 'list');
    for (const [id, { row, update }] of meetingRows) {
      if (events.some(event => event.id === id)) continue;
      // Let a keyboard user finish interacting even if this meeting ends on the tick.
      const expired = list(model.upcoming).find(e => e.id === id && time(e.end) <= now);
      if (!placeholder && expired && row.matches(':focus-within, :has(.cu-more.open)')) {
        update({ ...expired, start: time(expired.start), end: time(expired.end) }, false, now, tick);
        continue;
      }
      if (row.querySelector('.cu-more.open')) closeRowMenu();
      row.remove();
      meetingRows.delete(id);
    }
    if (placeholder) {
      if (meetings.firstChild !== placeholder) meetings.replaceChildren(placeholder);
      return;
    }
    setup.remove();
    meetingSkeleton.remove();
    events.forEach((event, i) => {
      if (!meetingRows.has(event.id)) meetingRows.set(event.id, meetingRow(event.id));
      const { row, update } = meetingRows.get(event.id);
      update(event, i === 0, now, tick);
      const before = meetings.children[i] || null;
      if (!row.isConnected) meetings.insertBefore(row, before);
      else if (before !== row) meetings.moveBefore(row, before);
    });
  }
  setInterval(() => {
    if (S.view === 'calls' && comingUp.isConnected) renderComingUp(true);
  }, 30_000);

  // Calls, Coming up and Connect share one menu. Remember which button to reset on close.
  let rowMenu = null;
  function closeRowMenu() {
    if (!rowMenu) return;
    rowMenu.more.classList.remove('open');
    rowMenu.more.setAttribute('aria-expanded', 'false');
    rowMenu.menu.remove();
    rowMenu = null;
  }
  /** A ⋯ menu under its button: [label, run] items; a second click, Esc or a click elsewhere closes it. */
  function openMenu(more, items) {
    const wasOpen = rowMenu?.more === more; closeRowMenu(); if (wasOpen) return;
    const menu = el('div', 'row-menu'); menu.setAttribute('role', 'menu');
    for (const [label, run] of items) {
      const item = button(label, '', () => { closeRowMenu(); run(); }); item.setAttribute('role', 'menuitem'); menu.append(item);
    }
    const r = more.getBoundingClientRect();
    menu.style.top = `${r.bottom + 4}px`;
    doc.body.append(menu);
    if (more.matches('.cu-more')) menu.classList.add('calendar');
    menu.style.left = `${Math.max(8, r.right - menu.offsetWidth)}px`;
    if (r.bottom + 4 + menu.offsetHeight > root.innerHeight) menu.style.top = `${Math.max(8, r.top - menu.offsetHeight - 4)}px`;
    more.classList.add('open'); more.setAttribute('aria-expanded', 'true'); rowMenu = { menu, more }; menu.firstChild.focus();
  }
  // A call that appears while the window is open slides into the list once, within a few seconds of arriving.
  const arrived = (id) => S.arrived.has(id) && Date.now() - S.arrived.get(id) < 4000;
  let focusRow = null;
  function currentLiveSec() {
    const r = S.state.recording || {};
    const base = sec(r.elapsedSec) || 0;
    return r.active && !r.paused && sec(r.elapsedSec) !== null ? base + (Date.now() - (S.stateAt || Date.now())) / 1000 : base;
  }
  function renderList() {
    const view = listViewMode(S.state, S.query), { visible, live } = view, content = $('content');
    const fresh = (id) => S.justReady.has(id);
    const liveKey = live ? [live.title, live.subtitle, live.paused] : null;
    const stamp = JSON.stringify([view.kind, liveKey, view.showRecord, view.canRecord, visible, S.query, [...S.justReady.keys()], groupDate(Date.now())]);
    if (!content.classList.contains('list-content')) {
      content.className = 'content list-content';
      content.replaceChildren();
      S.listStamp = '';
    }
    renderComingUp();
    let noteBanner = $('see-it-note');
    if (S.windowNote && !S.query) {
      if (!noteBanner) {
        noteBanner = el('div', 'see-it-note'); noteBanner.id = 'see-it-note'; noteBanner.setAttribute('role', 'status');
        noteBanner.append(icon('info'), el('span', '', S.windowNote));
      } else {
        noteBanner.lastChild.textContent = S.windowNote;
      }
      if (!noteBanner.isConnected || $('content').firstChild !== noteBanner) $('content').prepend(noteBanner);
    } else if (noteBanner) {
      noteBanner.remove();
      noteBanner = null;
    }
    if (S.listStamp === stamp && !focusRow) {
      const liveClock = $('live-row-clock');
      if (liveClock && live) liveClock.textContent = clock(currentLiveSec());
      return;
    }
    const scroll = content.scrollTop;
    const activeNode = rowMenu && rowMenu.more && !rowMenu.more.matches('.cu-more') && doc.activeElement && rowMenu.menu.contains(doc.activeElement)
      ? rowMenu.more
      : doc.activeElement;
    const activeRowEl = activeNode && activeNode.closest && content.contains(activeNode) ? activeNode.closest('.call-row[data-call-id]') : null;
    const activeTarget = activeRowEl
      ? { id: activeRowEl.dataset.callId, action: activeNode.classList.contains('row-act') ? 'open-folder' : activeNode.classList.contains('row-more') ? 'more' : 'row' }
      : null;
    if (!content.querySelector('.cu-more.open')) closeRowMenu();
    for (const child of [...content.children]) if (child !== comingUp && child !== noteBanner) child.remove();
    S.listStamp = stamp;
    if (view.kind === 'empty') content.append(empty('Your calls will show up here', 'Record a call, or take one when Call.md asks. Each one gets a summary, the recording and the transcript.', view.showRecord));
    else if (view.kind === 'no-match') {
      const box = el('div', 'no-match'), q = el('b', '', `“${view.query}”`);
      box.append(doc.createTextNode('No calls match '), q); content.append(box);
    } else {
      let day = null;
      if (live) {
        content.append(el('h2', 'day', 'Today'));
        day = 'Today';
        const row = el('div', live.paused ? 'call-row live paused' : 'call-row live');
        const wrap = el('span', 'disc-wrap live'); wrap.setAttribute('aria-hidden', 'true');
        const disc = el('span', 'app-glyph disc live'); disc.append(icon('mic'));
        wrap.append(disc);
        const title = el('span', 'row-title');
        title.append(el('strong', '', live.title), el('small', live.solo ? 'solo' : '', live.subtitle));
        const slot = el('span', 'status-slot');
        const st = el('span', 'inline-st live');
        const ldot = el('span', 'ldot'); ldot.setAttribute('aria-hidden', 'true');
        st.append(ldot, doc.createTextNode(live.paused ? 'Paused' : 'Recording'));
        slot.append(st);
        const dur = el('span', 'row-duration', clock(currentLiveSec())); dur.id = 'live-row-clock';
        row.append(wrap, title, slot, dur, el('span', 'row-time', live.timeLabel));
        content.append(row);
      }
      for (const call of visible) {
        const group = groupDate(call.startedAt);
        if (group !== day) { content.append(el('h2', 'day', group)); day = group; }
        const status = listStatus(call, { justReady: fresh(call.id) });
        const isFailed = status.kind === 'failed';
        // A row is a button made of parts, so its status can hold a button of its own (Open folder).
        const row = el('div', [arrived(call.id) ? 'call-row enter' : 'call-row', isFailed ? 'failed' : ''].filter(Boolean).join(' '));
        row.dataset.callId = call.id; row.tabIndex = 0; row.setAttribute('role', 'button');
        row.addEventListener('click', () => openCall(call.id));
        row.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === row) { e.preventDefault(); openCall(call.id); } });
        const sub = rowSubtitle(call);
        const title = el('span', 'row-title'); title.append(el('strong', '', call.title || 'Meeting'), el('small', sub.solo ? 'solo' : '', sub.text));
        const slot = el('span', 'status-slot');
        if (status.kind === 'processing') {
          const st = el('span', 'inline-st proc');
          const arc = el('span', 'spin-arc'); arc.setAttribute('aria-hidden', 'true');
          const words = el('span');
          const pct = /^(.*?)(\d+)%$/.exec(status.text);
          if (pct) words.append(doc.createTextNode(pct[1]), counting(`row-${call.id}`, Number(pct[2])));
          else words.textContent = status.text;
          st.append(arc, words);
          slot.append(st);
        } else if (status.kind === 'ready') {
          const st = el('span', 'inline-st ready');
          st.append(icon('check'), doc.createTextNode(status.text));
          slot.append(st);
        } else if (isFailed) {
          const st = el('span', 'inline-st failed');
          st.id = `failed-st-${call.id}`;
          st.append(icon('warn'), doc.createTextNode(status.text));
          const actWrap = el('span', 'row-act-wrap');
          const actInner = el('span');
          const openDir = button('Open folder', 'row-act', (e) => { e.stopPropagation(); action({ type: 'open-folder', id: call.id }); });
          openDir.setAttribute('aria-describedby', st.id);
          actInner.append(openDir);
          actWrap.append(actInner);
          slot.append(st, actWrap);
        }
        row.append(renderRowAvatar(call), title, slot, el('span', 'row-duration', duration(call.durationSec)), el('span', 'row-time', rowWhen(call.startedAt)));
        if (!isFailed) {
          const more = button('', 'row-more', (e) => { e.stopPropagation(); openMenu(more, callMenuItems(call, openCall, action)); });
          more.setAttribute('aria-label', `More for ${call.title || 'this call'}`); more.setAttribute('aria-haspopup', 'menu'); more.setAttribute('aria-expanded', 'false'); more.append(icon('more'));
          row.append(more);
        }
        content.append(row); S.arrived.delete(call.id);
        if (activeTarget && activeTarget.id === call.id && !focusRow) {
          const nextFocus = (activeTarget.action === 'open-folder' && row.querySelector('.row-act'))
            || (activeTarget.action === 'more' && row.querySelector('.row-more'))
            || row;
          nextFocus.focus({ preventScroll: true });
        }
      }
      if (activeTarget && !focusRow && (!doc.activeElement || doc.activeElement === doc.body)) {
        const firstRow = content.querySelector('.call-row[data-call-id]');
        if (firstRow) firstRow.focus({ preventScroll: true });
      }
    }
    content.scrollTop = scroll;
    if (focusRow) {
      const row = [...content.querySelectorAll('.call-row')].find((node) => node.dataset.callId === focusRow);
      if (row) {
        focusRow = null;
        row.focus();
        row.scrollIntoView({ block: 'nearest' });
      }
    }
  }
  function showCalls(focusSearch = false, { keepNote = false, keepSeeIt = false } = {}) {
    const from = S.view, id = S.selected;
    if (!keepNote) S.windowNote = '';
    const run = () => {
      go('calls', { keepSeeIt }); S.selected = null; S.model = null; S.load++; S.detailStamp = ''; S.playerUrl = null; quoteHide();
      header(); renderList();
      if (focusSearch) { $('call-search').focus(); $('call-search').select(); }
    };
    if (from === 'call') pageVT(run, 'back', id);
    else { run(); if (from !== 'calls') rise(); }
  }
  // Page changes. The page rises in; between the list and a call's page, a View Transition morphs the row's title
  // and app tile into the page's (and back). Without the API the page only rises; with Reduce Motion it only fades.
  const RM = root.matchMedia ? root.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  function rise() { const c = $('content'); c.classList.remove('vfin'); void c.offsetWidth; c.classList.add('vfin'); }
  let vtSeq = 0;
  const vtNamed = () => doc.querySelectorAll('.row-title strong, .app-glyph, .call-title');
  async function pageVT(update, dir, id) {
    if (RM.matches || typeof doc.startViewTransition !== 'function') { await update(); rise(); return; }
    const html = doc.documentElement, content = $('content'), bar = doc.querySelector('.toolbar'), seq = ++vtSeq;
    const name = () => {
      const row = id && [...content.querySelectorAll('.call-row')].find(r => r.dataset.callId === id);
      if (row) { row.querySelector('.row-title strong').style.viewTransitionName = 'vt-title'; row.querySelector('.app-glyph').style.viewTransitionName = 'vt-glyph'; }
      const title = content.querySelector('.call-title'), tile = content.querySelector('.call-meta .app-glyph');
      if (title) title.style.viewTransitionName = 'vt-title';
      if (tile) tile.style.viewTransitionName = 'vt-glyph';
    };
    name(); content.style.viewTransitionName = 'vt-page'; bar.style.viewTransitionName = 'vt-bar';
    html.classList.remove('vt-fwd', 'vt-back'); html.classList.add(dir === 'back' ? 'vt-back' : 'vt-fwd');
    const vt = doc.startViewTransition(async () => { await update(); name(); });
    vt.ready.catch(() => {});
    vt.finished.catch(() => {}).then(() => {
      if (seq !== vtSeq) return;
      html.classList.remove('vt-fwd', 'vt-back');
      vtNamed().forEach((node) => { node.style.viewTransitionName = ''; });
      content.style.viewTransitionName = ''; bar.style.viewTransitionName = '';
    });
    await vt.updateCallbackDone.catch(() => {});
  }
  function detailShell() {
    clearTimeout(S.shareTimer); clearTimeout(S.vdbTimer);
    $('content').className = 'content detail-content';
    const head = el('section', 'call-header'); head.id = 'call-head';
    const titleWrap = el('div', 'call-title-wrap');
    const title = el('h1', 'call-title'); title.id = 'call-title';
    const meta = el('div', 'call-meta'); meta.id = 'call-meta';
    titleWrap.append(title, meta);
    const actions = el('div', 'call-actions');
    const shareBtn = el('button', 'act-btn tonal tipped'); shareBtn.type = 'button'; shareBtn.id = 'share-call'; shareBtn.dataset.copyLink = '';
    shareBtn.append(headerIcon('link', 14), el('span', '', 'Share'));
    shareBtn.addEventListener('click', async () => {
      closeCallMenu();
      if (shareBtn.disabled || !S.selected) return;
      const id = S.selected;
      try {
        const reply = await invoke({ type: 'share-call', id });
        if (S.selected !== id || S.view !== 'call') return;
        if (!reply || reply.ok === false) {
          notice(reply?.message || 'Could not copy the link. Try again later.');
          await refreshState();
          await refreshCall();
          return;
        }
        clearTimeout(S.shareTimer);
        shareBtn.classList.add('copied');
        shareBtn.querySelector('svg')?.replaceWith(headerIcon('check', 14));
        shareBtn.querySelector('span').textContent = 'Link copied';
        S.shareTimer = setTimeout(() => {
          if (S.selected !== id) return;
          const b = $('share-call');
          if (!b) return;
          b.classList.remove('copied');
          b.querySelector('svg')?.replaceWith(headerIcon('link', 14));
          b.querySelector('span').textContent = 'Share';
        }, 1800);
        await refreshState();
        if (S.view === 'call') await refreshCall();
      } catch {
        if (S.selected === id && S.view === 'call') notice('Could not copy the link. Try again later.');
      }
    });
    const vdbBtn = el('button', 'act-btn tipped'); vdbBtn.type = 'button'; vdbBtn.id = 'open-videodb'; vdbBtn.dataset.openVdb = '';
    vdbBtn.append(vdbIcon(), el('span', '', 'Open in VideoDB'));
    vdbBtn.addEventListener('click', async () => {
      closeCallMenu();
      if (vdbBtn.disabled || !S.selected) return;
      const id = S.selected;
      clearTimeout(S.vdbTimer);
      vdbBtn.classList.add('opening');
      vdbBtn.querySelector('span').textContent = 'Opening in browser…';
      S.vdbTimer = setTimeout(() => {
        if (S.selected !== id) return;
        const b = $('open-videodb');
        if (!b) return;
        b.classList.remove('opening');
        b.querySelector('span').textContent = 'Open in VideoDB';
      }, 1600);
      try {
        const reply = await invoke({ type: 'open-videodb', id });
        if (S.selected === id && (!reply || reply.ok === false)) {
          clearTimeout(S.vdbTimer);
          vdbBtn.classList.remove('opening');
          vdbBtn.querySelector('span').textContent = 'Open in VideoDB';
          notice(reply?.message || 'Could not open VideoDB in your browser.');
        }
      } catch {
        if (S.selected === id) {
          clearTimeout(S.vdbTimer);
          vdbBtn.classList.remove('opening');
          vdbBtn.querySelector('span').textContent = 'Open in VideoDB';
          notice('Could not open VideoDB in your browser.');
        }
      }
    });
    const moreBtn = el('button', 'dots-btn'); moreBtn.type = 'button'; moreBtn.id = 'call-more'; moreBtn.dataset.moreBtn = '';
    moreBtn.setAttribute('aria-label', 'More call actions'); moreBtn.setAttribute('aria-haspopup', 'menu'); moreBtn.setAttribute('aria-expanded', 'false');
    moreBtn.append(headerIcon('more', 16));
    const moreMenu = el('div', 'pop-menu'); moreMenu.id = 'call-more-menu'; moreMenu.dataset.moreMenu = ''; moreMenu.setAttribute('role', 'menu');
    const sumItem = el('button'); sumItem.type = 'button'; sumItem.id = 'call-menu-summary'; sumItem.setAttribute('role', 'menuitem');
    sumItem.append(headerIcon('copy', 14), el('span', '', 'Copy summary'));
    sumItem.addEventListener('click', () => {
      closeCallMenu();
      if (S.selected) action({ type: 'copy-summary', id: S.selected });
    });
    const linkItem = el('button'); linkItem.type = 'button'; linkItem.id = 'call-menu-link'; linkItem.setAttribute('role', 'menuitem');
    linkItem.append(headerIcon('link', 14), el('span', '', 'Copy page link'));
    linkItem.addEventListener('click', () => {
      closeCallMenu();
      if (!S.selected || !S.model) return;
      if (S.model.hasPage) action({ type: 'copy-link', id: S.selected });
      else action({ type: 'copy-call-page', id: S.selected, pageOffer: S.model.pageOffer, create: true });
    });
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeRowMenu();
      const open = !moreMenu.classList.contains('open');
      moreMenu.classList.toggle('open', open);
      moreBtn.classList.toggle('open', open);
      moreBtn.setAttribute('aria-expanded', String(open));
      if (open) moreMenu.querySelector('button:not(:disabled)')?.focus();
    });
    moreMenu.append(sumItem, linkItem);
    actions.append(shareBtn, vdbBtn, moreBtn, moreMenu);
    head.append(titleWrap, actions);
    const strip = el('div', 'status-strip'); strip.id = 'status-strip'; strip.dataset.statusStrip = ''; strip.setAttribute('role', 'status'); strip.hidden = true;
    const spin = el('span', 'status-spin'); spin.setAttribute('aria-hidden', 'true');
    const stripText = el('span'); stripText.id = 'status-text'; stripText.dataset.statusText = '';
    strip.append(spin, stripText);
    const grid = el('div', 'call-grid'), body = el('section', 'call-body'), rail = el('aside', 'rail');
    body.id = 'call-body'; rail.id = 'call-rail'; rail.setAttribute('aria-label', 'Recording and moments');
    body.addEventListener('scroll', closeCallMenu);
    rail.addEventListener('scroll', closeCallMenu);
    const tabs = el('div', 'tabs'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Call views');
    const thumb = el('i', 'tab-thumb'); thumb.setAttribute('aria-hidden', 'true'); tabs.append(thumb);
    for (const name of ['Summary', 'Transcript', 'Coach']) {
      const tab = button('', '', () => changeTab(name)); tab.id = `tab-${name}`; tab.dataset.tab = name; tab.append(icon(name), doc.createTextNode(name));
      tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', 'tab-content'); tabs.append(tab);
    }
    const pane = el('section', 'tab-content'); pane.id = 'tab-content'; pane.setAttribute('role', 'tabpanel');
    const summaryLive = el('div', 'sr'); summaryLive.id = 'summary-live'; summaryLive.setAttribute('aria-live', 'polite'); summaryLive.setAttribute('aria-atomic', 'true');
    const recHead = el('h3', 'rail-head first', 'Recording');
    const player = el('div'); player.id = 'player-slot';
    const track = el('div', 'pin-track'); track.id = 'pin-track'; track.setAttribute('aria-label', 'Pinned moments in the recording'); track.hidden = true;
    const pins = el('div'); pins.id = 'pins-box'; pins.hidden = true;
    const rest = el('div'); rest.id = 'rail-rest';
    const ask = el('div'); ask.id = 'ask-box';
    body.append(strip, tabs, pane, summaryLive); rail.append(recHead, player, track, pins, rest, ask); grid.append(body, rail); $('content').replaceChildren(head, grid);
    S.playerUrl = null; S.detailStamp = '';
  }
  async function openCall(id, { keepSeeIt = false } = {}) {
    if (typeof id !== 'string' || !id) { showCalls(false, { keepSeeIt }); return; }
    const fromList = S.view === 'calls' && [...$('content').querySelectorAll('.call-row')].some(r => r.dataset.callId === id);
    const run = async () => {
      go('call', { sample: id === S.state.education?.sample, keepSeeIt }); S.selected = id; S.model = null; S.talkOpen = null; S.pinsOpen = true; S.askTarget = 'ask'; S.arrival = null; counts.delete('player'); S.tab = 'Summary'; S.transcriptQuery = ''; S.ticks = new Map(); S.detailStamp = ''; S.rewriteOpen = false; S.rewriteSettled = false; S.rewriteSubmitting = false; S.rewriteDraft = ''; S.rewriteChips = []; S.rewriteLanguage = undefined; S.summaryAnim = ''; S.prevRewriteState = null; S.pendingSlideDir = 0; S.pendingVersionFocus = ''; S.announcedVersionKey = null; quoteHide();
      header(); $('content').className = 'content'; $('content').replaceChildren(empty('Opening call…', '')); $('content').setAttribute('aria-busy', 'true');
      await refreshCall(true);
    };
    if (fromList) await pageVT(run, 'fwd', id);
    else { await run(); rise(); }
  }
  async function refreshCall(initial = false) {
    const id = S.selected; if (S.view !== 'call' || !id) return;
    const request = ++S.load;
    try {
      const model = await invoke({ type: 'call', id, open: initial });
      if (request !== S.load || S.selected !== id || S.view !== 'call') return;
      if (!model || model.error || model.ok === false) {
        S.model = null; S.detailStamp = ''; S.playerUrl = null;
        $('content').replaceChildren(empty('This call couldn’t be opened', model && model.message || 'Go back to Calls and try again.'));
        return;
      }
      const first = !S.model;
      S.model = model;
      if (first || !$('call-body')) detailShell();
      renderCall();
    } catch {
      if (request !== S.load || S.selected !== id) return;
      if (initial) $('content').replaceChildren(empty('This call couldn’t be opened', 'Go back to Calls and try again.'));
    } finally { if (request === S.load) $('content').setAttribute('aria-busy', 'false'); }
  }
  /** A percentage that counts up to each new value instead of jumping; screen readers get the value once. */
  const counts = new Map();
  function counting(key, value) {
    const box = el('span', 'counting'), shown = el('span', '', `${value}%`), said = el('span', 'sr', `${value}%`);
    shown.setAttribute('aria-hidden', 'true'); box.append(shown, said);
    const c = counts.get(key) || { at: value };
    c.node = shown; c.target = value; counts.set(key, c);
    if (RM.matches || value <= c.at) { c.at = value; return box; }
    shown.textContent = `${Math.floor(c.at)}%`;
    if (!c.frame) {
      const tick = () => {
        c.at = Math.min(c.target, c.at + Math.max(0.25, (c.target - c.at) * 0.1));
        c.node.textContent = `${Math.floor(c.at)}%`;
        c.frame = c.at < c.target ? root.requestAnimationFrame(tick) : 0;
      };
      c.frame = root.requestAnimationFrame(tick);
    }
    return box;
  }
  function keepFocus(container) {
    const focused = doc.activeElement;
    if (!container || !container.contains(focused) || focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA') return () => {};
    const key = node => [node.tagName, node.getAttribute('aria-label'), node.textContent].join('|');
    const wanted = key(focused);
    const matches = () => [...container.querySelectorAll('button, [tabindex]')].filter(node => key(node) === wanted);
    const index = matches().indexOf(focused);
    return () => { const replacement = matches()[index]; if (replacement) replacement.focus({ preventScroll: true }); };
  }
  function renderCallHeader(m) {
    const meta = $('call-meta'), parts = [], date = time(m.startedAt);
    if (Number.isFinite(date)) {
      const d = new Date(date);
      parts.push(el('span', '', `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) })}, ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`));
    }
    const len = duration(m.durationSec);
    if (len) parts.push(el('span', '', len));
    const app = appInfo(m.windowApp);
    if (app.name) {
      const where = el('span');
      where.append(glyph(m.windowApp, true), doc.createTextNode(app.name));
      parts.push(where);
    }
    if (m.sample) parts.unshift(el('span', 'sample-badge', 'Sample'));
    const nodes = [];
    parts.forEach((part, i) => {
      if (i > 0) nodes.push(el('span', '', '·'));
      nodes.push(part);
    });
    $('call-title').textContent = m.title || 'Meeting';
    meta.replaceChildren(...nodes);
    const summaryReady = ['ready', 'markdown'].includes(page.summary.summaryState(m).kind);
    const actions = callHeaderActions(m, { summaryReady });
    const shareBtn = $('share-call');
    if (shareBtn) {
      shareBtn.disabled = actions.share.disabled;
      shareBtn.dataset.tip = actions.share.tip;
      shareBtn.setAttribute('aria-description', actions.share.tip);
      if (actions.share.disabled && shareBtn.classList.contains('copied')) {
        clearTimeout(S.shareTimer);
        shareBtn.classList.remove('copied');
        shareBtn.querySelector('svg')?.replaceWith(headerIcon('link', 14));
        shareBtn.querySelector('span').textContent = 'Share';
      } else if (!shareBtn.classList.contains('copied')) {
        shareBtn.querySelector('span').textContent = actions.share.label;
      }
    }
    const vdbBtn = $('open-videodb');
    if (vdbBtn) {
      vdbBtn.disabled = actions.openVdb.disabled;
      vdbBtn.dataset.tip = actions.openVdb.tip;
      vdbBtn.setAttribute('aria-description', actions.openVdb.tip);
      if (actions.openVdb.disabled && vdbBtn.classList.contains('opening')) {
        clearTimeout(S.vdbTimer);
        vdbBtn.classList.remove('opening');
        vdbBtn.querySelector('span').textContent = 'Open in VideoDB';
      } else if (!vdbBtn.classList.contains('opening')) {
        vdbBtn.querySelector('span').textContent = actions.openVdb.label;
      }
    }
    const sumItem = $('call-menu-summary');
    if (sumItem) sumItem.disabled = actions.menu[0].disabled;
    const linkItem = $('call-menu-link');
    if (linkItem) {
      linkItem.disabled = actions.menu[1].disabled;
      linkItem.dataset.action = actions.menu[1].id;
      linkItem.querySelector('span').textContent = actions.menu[1].label;
    }
  }
  function renderStatusStrip(m) {
    const strip = $('status-strip'), stripText = $('status-text');
    if (!strip || !stripText) return;
    const status = page.summary.notesStatus(m);
    strip.hidden = !status;
    stripText.textContent = status ? status.label : '';
  }
  /**
   * A hand edit Call.md set aside while it put a summary version in place: said once, calmly, then acknowledged for
   * that backup only. A failed acknowledgement is retried quietly (never said again); the file stays.
   */
  function tellKeptEdit(m) {
    const name = m && typeof m.summaryKeptEdit === 'string' && m.summaryKeptEdit ? m.summaryKeptEdit : null;
    if (!name) return;
    const id = S.selected, key = `${id}|${name}`;
    if (S.keptEditShown !== key) { S.keptEditShown = key; notice(keptEditLine(name)); }
    if (S.keptEditAcking === key) return;
    S.keptEditAcking = key;
    const retry = () => { S.keptEditAcking = null; clearTimeout(S.keptEditRetry); S.keptEditRetry = setTimeout(() => { if (S.selected === id && S.model) tellKeptEdit(S.model); }, 5000); };
    invoke({ type: 'summary-kept-seen', id, name }).then((r) => { if (!r || r.ok !== true) retry(); }, retry);
  }
  function renderCall() {
    const m = S.model;
    tellKeptEdit(m); // before the unchanged-page return: a new backup alone still says so
    const signedOut = Boolean(S.state.account && (S.state.account.signedIn === false || (S.state.account.email !== undefined && !text(S.state.account.email).trim())));
    const signature = JSON.stringify([m.title, m.startedAt, m.durationSec, m.windowApp, m.attendees, m.summaryData, m.summary, m.segments, m.metrics, m.mutedNote, m.people, m.coach, m.coachStatus, m.summaryTimedOut, m.pending, m.recording, m.embed, m.ticks, m.pins, m.hasPage, m.pageOffer, m.pagePublishable, m.summaryVersions, m.summaryRewrite, m.summaryRecent, m.summaryLanguage, m.summaryEngine, !signedOut, Boolean(S.state.credit && S.state.credit.low), S.state.platform]);
    if (signature === S.detailStamp) return;
    S.detailStamp = signature;
    const restoreFocus = keepFocus($('content'));
    quoteHide();
    renderCallHeader(m);
    renderStatusStrip(m);
    // Do not disturb a transcript search or rewrite draft caret when processing status changes.
    const focused = doc.activeElement;
    const editingId = focused && (focused.id === 'transcript-search' || focused.id === 'rewrite-input') ? focused.id : '';
    const cursorStart = editingId ? focused.selectionStart : 0;
    const cursorEnd = editingId ? focused.selectionEnd : 0;
    const scroll = $('call-body').scrollTop;
    const rw = m.summaryRewrite && typeof m.summaryRewrite === 'object' ? m.summaryRewrite : null;
    const running = Boolean(rw && rw.running);
    const sv = m.summaryVersions && typeof m.summaryVersions === 'object' ? m.summaryVersions : null;
    const vList = sv ? list(sv.list) : [];
    const vCount = sv ? Math.max(Number(sv.count) || 0, vList.length) : 0;
    const vCurrent = vCount > 0 ? Math.min(Math.max(0, Number(sv.current) || 0), vCount - 1) : 0;
    const vIds = vList.map((v) => (v && typeof v.id === 'string' ? v.id : '')).filter(Boolean);
    const vId = (vList[vCurrent] && typeof vList[vCurrent].id === 'string' && vList[vCurrent].id) || '';
    const prevRw = S.prevRewriteState;
    if (running) {
      S.rewriteOpen = false;
      S.rewriteSettled = false;
      S.summaryAnim = '';
      S.pendingSlideDir = 0;
    } else if (prevRw && prevRw.id === S.selected) {
      // By the versions' ids, not their count: at the cap of five a new version replaces one and the count stays.
      const isNew = vId && vId !== prevRw.vid && !(prevRw.ids || []).includes(vId);
      if (isNew || (prevRw.running && vCurrent !== prevRw.current)) {
        S.summaryAnim = 'enter';
        S.pendingSlideDir = 0;
      } else if (vId !== prevRw.vid || vCurrent !== prevRw.current) {
        const dir = S.pendingSlideDir || (vCurrent > prevRw.current ? 1 : -1);
        S.summaryAnim = dir > 0 ? 'slide-left' : 'slide-right';
        S.pendingSlideDir = 0;
      }
    }
    S.prevRewriteState = { id: S.selected, running, count: vCount, current: vCurrent, vid: vId, ids: vIds };
    const vKey = vCount > 1 ? `${vId || vCurrent + 1}/${vCurrent + 1}/${vCount}` : '1/1';
    if (S.announcedVersionKey === null) {
      S.announcedVersionKey = vKey;
    } else if (!running && vKey !== S.announcedVersionKey) {
      S.announcedVersionKey = vKey;
      const live = $('summary-live'), said = `Version ${vCurrent + 1} of ${vCount}`;
      // Any re-announcement still waiting is for a version no longer shown: cancelled, so it can't overwrite this one.
      clearTimeout(S.liveTimer);
      if (vCount > 1 && live) {
        // A version that replaced another at the cap reads the same "n of m": clear first so it's announced again,
        // but only if that version, on that call, is still the one shown when the timer fires.
        if (live.textContent === said) {
          live.textContent = '';
          const call = S.selected, key = vKey;
          S.liveTimer = setTimeout(() => { if (live.isConnected && S.selected === call && S.announcedVersionKey === key) live.textContent = said; }, 60);
        } else live.textContent = said;
      }
    }
    // The summary (or the coach's notes) arrives while its tab shows: its lines rise in, then each time glows once.
    const now = { summary: page.summary.summaryState(m).kind, coach: Boolean(m.pending && m.pending.coach) }, was = S.arrival;
    const arrive = Boolean(was) && ((S.tab === 'Summary' && !['ready', 'markdown'].includes(was.summary) && ['ready', 'markdown'].includes(now.summary)) || (S.tab === 'Coach' && was.coach && !now.coach));
    S.arrival = now;
    renderTab(arrive); page.rail.render(ctx);
    $('call-body').scrollTop = scroll;
    restoreFocus();
    if (S.pendingVersionFocus) {
      const want = $(`summary-${S.pendingVersionFocus}`);
      const fallback = $(`summary-${S.pendingVersionFocus === 'prev' ? 'next' : 'prev'}`);
      const target = want && !want.disabled ? want : fallback && !fallback.disabled ? fallback : null;
      if (target) target.focus({ preventScroll: true });
      S.pendingVersionFocus = '';
    }
    if (editingId && $(editingId) && !(editingId === 'rewrite-input' && !S.rewriteOpen)) {
      const node = $(editingId);
      node.focus({ preventScroll: true });
      try { node.setSelectionRange(cursorStart, cursorEnd); } catch {}
    }
  }
  const TABS = ['Summary', 'Transcript', 'Coach'];
  let tabSeq = 0;
  function changeTab(name) {
    if (!TABS.includes(name) || !S.model || name === S.tab) return;
    if (name !== 'Summary') closeRewriteComposer(false);
    const dir = TABS.indexOf(name) > TABS.indexOf(S.tab) ? 1 : -1, html = doc.documentElement, pane = $('tab-content');
    S.tab = name; quoteHide(); html.style.setProperty('--dir', dir);
    if (name === 'Transcript' && S.state.education?.pointer?.step === 'transcript') stepDone('transcript'); // the step's own action
    if (RM.matches || typeof doc.startViewTransition !== 'function') {
      renderTab(); pane.classList.remove('tab-in'); void pane.offsetWidth; pane.classList.add('tab-in'); return;
    }
    // The content's snapshots are drawn over the page, so they are clipped to the column's visible part.
    const clip = () => {
      const body = $('call-body').getBoundingClientRect(), r = $('tab-content').getBoundingClientRect();
      html.style.setProperty('--vt-clip-top', `${Math.max(0, body.top - r.top)}px`);
      html.style.setProperty('--vt-clip-height', `${Math.max(0, body.bottom - Math.max(body.top, r.top))}px`);
    };
    const seq = ++tabSeq; clip(); pane.style.viewTransitionName = 'vt-tab';
    const vt = doc.startViewTransition(() => { renderTab(); clip(); });
    vt.ready.catch(() => {});
    vt.finished.catch(() => {}).then(() => { if (seq === tabSeq && $('tab-content')) $('tab-content').style.viewTransitionName = ''; });
  }
  /** The thumb sits under the picked tab; it slides there, except the first time. */
  function moveThumb() {
    const thumb = doc.querySelector('.tab-thumb'), on = doc.querySelector(`[data-tab="${S.tab}"]`);
    if (!thumb || !on || !on.offsetWidth) return;
    const first = !thumb.dataset.placed;
    if (first) thumb.style.transition = 'none';
    thumb.style.width = `${on.offsetWidth}px`; thumb.style.transform = `translateX(${on.offsetLeft}px)`;
    if (first) { void thumb.offsetWidth; thumb.style.transition = ''; thumb.dataset.placed = '1'; thumb.parentElement.classList.add('sliding'); }
  }
  function renderTab(arrive = false) {
    const pane = $('tab-content'); pane.replaceChildren();
    doc.querySelectorAll('[data-tab]').forEach((tab) => { const selected = tab.dataset.tab === S.tab; tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1; });
    // Coach waits with a small dot until its notes are written, then counts them.
    const coachTab = $('tab-Coach'), waiting = Boolean(S.model.pending && S.model.pending.coach), count = waiting ? 0 : page.coach.coachCount(S.model);
    if (coachTab && waiting !== Boolean(coachTab.querySelector('.tab-dot'))) {
      if (waiting) { const dot = el('i', 'tab-dot'); dot.setAttribute('aria-label', 'Not ready yet'); coachTab.append(dot); } else coachTab.querySelector('.tab-dot').remove();
    }
    if (coachTab) {
      const shown = coachTab.querySelector('.tab-count');
      if (!count) { if (shown) shown.remove(); } else if (shown) shown.textContent = String(count); else coachTab.append(el('span', 'tab-count', count));
    }
    moveThumb();
    pane.setAttribute('aria-labelledby', `tab-${S.tab}`);
    if (S.tab === 'Summary') page.summary.render(ctx, pane);
    else if (S.tab === 'Transcript') page.transcript.render(ctx, pane);
    else page.coach.render(ctx, pane);
    if (arrive) {
      const lines = [...pane.querySelectorAll('.read, p, h3, li, .score, .coach-lede > *, .ctip')].filter((n) => !n.parentElement.closest('li, .ctip'));
      lines.forEach((n, i) => { n.classList.add('rv'); n.style.animationDelay = `${i * 40}ms`; });
      pane.querySelectorAll('.rv .time-chip').forEach((c, i) => { c.style.animationDelay = `${lines.length * 40 + 160 + i * 40}ms`; });
    }
  }
  function skeleton(pane, widths) {
    const box = el('div', 'skeleton'); box.setAttribute('aria-label', 'Writing…');
    for (const w of widths) { const line = el('div', 'sk'); line.style.width = `${w}%`; box.append(line); }
    pane.append(box);
  }
  /** The call page's modules (call-*.js) get what they share with this file: its builders, the player's seek and the state. */
  const ctx = { doc, S, RM, el, button, icon, infoMark, mark, chip, seek, action, invoke, notice, quoteShow, quoteHide, changeTab, skeleton, counting, safeEmbed, page, openMenu, refreshCall, openRewriteComposer, closeRewriteComposer, toggleRewriteComposer };
  // The button shimmers while its step runs, then morphs into the setup state.
  function connecting(label, id, message) {
    const b = button(label, 'button primary', async () => {
      if (b.classList.contains('busy')) return;
      b.classList.add('busy'); b.setAttribute('aria-busy', 'true');
      try { await action(message); } finally { b.classList.remove('busy'); b.removeAttribute('aria-busy'); }
    });
    return b;
  }
  /**
   * The window's connect card (lib/connect-card.js cardView, from main), in the Connect page's style: one grouped list
   * of numbered steps, each with its button; the choice of Claude or ChatGPT first when none is chosen; Try it once
   * set up. Its buttons go to main as { type: 'card', act, value }.
   */
  function connectCard(v) {
    if (!v || typeof v !== 'object') return null;
    const box = el('section', 'connect-card'), group = el('div', 'connect-group'), card = (act, value) => action({ type: 'card', act, ...(value ? { value } : {}) });
    const head = el('h3', '', text(v.title)); if (text(v.info)) head.append(' ', infoMark(text(v.info)));
    box.id = 'connect-card'; box.append(head);
    if (v.step === 'done') {
      const foot = el('div', 'connect-card-foot');
      foot.append(button('Later', 'button small', () => card('not-now')), button(v.tryIt, 'button primary small', () => card('try')));
      box.append(foot);
      return box;
    }
    if (v.step === 'choice') {
      for (const c of list(v.choices)) {
        const row = el('div', 'connect-row'), label = el('span', 'connect-label');
        label.append(el('strong', '', text(c.label)));
        row.append(mark(c.id), label, button('Make default', 'button outline small', () => card('pick', c.id))); group.append(row);
      }
    } else {
      for (const step of list(v.steps)) {
        const row = el('div', `connect-row${step.done ? ' done' : ''}`), label = el('span', 'connect-label');
        label.append(el('strong', '', text(step.title)));
        row.append(el('span', 'step-n', step.done ? '✓' : String(step.n)), label);
        if (step.action) row.append(button(text(step.action.label), step.n === 3 ? 'button primary small' : 'button outline small', () => card(step.action.id)));
        group.append(row);
      }
    }
    box.append(group);
    const foot = el('div', 'connect-card-foot');
    foot.append(button(text(v.notNow) || 'Not now', 'button small', () => card('not-now')));
    box.append(foot);
    if (v.nudge) { const p = el('p', 'fine', `${text(v.nudge.text)} `); p.append(button(text(v.nudge.label), 'button small', () => card('get-claude'))); box.append(p); }
    return box;
  }
  /** Whether Claude Code found VideoDB in the Claude account waiting for its sign-in (assistants.claudeMcp, behind its flag). */
  function claudeSignIn(assistants) {
    const m = assistants && assistants.claudeMcp;
    return Boolean(m && m.account && m.accountHealth === 'needs-auth');
  }
  /** "10:42" today, else "Dec 20": when a desktop app last read Call.md. */
  function lastUsed(iso) {
    const d = new Date(iso || '');
    if (Number.isNaN(d.getTime())) return 'recently';
    const today = new Date().toDateString() === d.toDateString();
    return today ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  function renderConnect() {
    const email = text(S.state.account && S.state.account.email), signedIn = Boolean(S.state.account && S.state.account.signedIn);
    const stamp = JSON.stringify([S.state.routes, S.state.assistants && S.state.assistants.claudeMcp, S.state.connected, S.state.agents, email, signedIn, S.state.connectCard, S.state.others, S.state.localMcp]);
    if (S.connectStamp === stamp && $('content').classList.contains('connect-content')) return;
    const restoreFocus = keepFocus($('content'));
    S.connectStamp = stamp; $('content').className = 'content connect-content';
    // One grouped list: Claude, ChatGPT and other apps, each with its state and its buttons on the right; then
    // Developer tools, quietly, when Claude Code or Codex is here.
    const wrap = el('section', 'connect'), group = el('div', 'connect-group');
    // Signed out, Claude, ChatGPT and other apps need the account: one line in their place; Developer tools stay.
    const lede = el('p', 'lede', signedIn ? 'Ask about any call in Claude or ChatGPT' : 'Sign in to use your calls in Claude or ChatGPT');
    if (signedIn) lede.append(' ', infoMark('Nothing is shared until you ask. Your calls stay in your VideoDB account.'));
    wrap.append(lede);
    const card = signedIn ? connectCard(S.state.connectCard) : null;
    if (card) wrap.append(card);
    const connected = S.state.connected && typeof S.state.connected === 'object' ? S.state.connected : {};
    // One row each: the logo says the state (faded until set up; its tip says what it is), one quiet action, and ⋯ for
    // the rest. No status words on the row.
    for (const id of signedIn ? ['claude', 'chatgpt'] : []) {
      const route = list(S.state.routes).find((r) => r.id === id) || { id, name: id === 'claude' ? 'Claude' : 'ChatGPT', state: 'none' };
      const row = el('div', 'connect-row'), label = el('span', 'connect-label'), actions = el('div', 'connect-actions');
      const setUp = route.state === 'setup' || route.state === 'connected';
      const signIn = !setUp && id === 'claude' && claudeSignIn(S.state.assistants);
      const logo = mark(id);
      const line = route.state === 'connected' && text(connected[id]?.line);
      tipped(logo, setUp ? (line ? line.replace(/^✓\s*/, '') : route.found === 'account' ? `Set up · found in your ${route.name} account` : 'Set up')
        : signIn ? 'Sign in to VideoDB in Claude' : route.found === 'codex' ? 'Set up in Codex' : `Connect ${route.name}`);
      logo.tabIndex = 0;
      if (!setUp) logo.classList.add('off');
      label.append(el('strong', '', route.name));
      if (setUp) {
        actions.append(button('Check', 'button small', () => action({ type: 'ask', assistant: id, check: true })));
        const more = button('⋯', 'more', () => openMenu(more, [['Connect again', () => action({ type: 'connect', assistant: id })]]));
        more.setAttribute('aria-label', `More for ${route.name}`); actions.append(more);
      } else if (signIn) {
        // Claude Code sees VideoDB in the Claude account, not signed in there yet: VideoDB's page in Claude's directory.
        actions.append(button('Open Claude', 'button tonal small', () => action({ type: 'claude-connectors' })));
      } else {
        const go = connecting('Connect', id, { type: 'connect', assistant: id }); go.className = 'button tonal small'; actions.append(go);
      }
      row.append(logo, label, actions); group.append(row);
    }
    if (signedIn) {
      const other = el('div', 'connect-row'), label = el('span', 'connect-label'), actions = el('div', 'connect-actions');
      const name = el('strong', '', 'Other apps'); name.append(' ', infoMark('Cursor, Claude Code and any app that takes an MCP server'));
      label.append(name);
      actions.append(button('Copy MCP address', 'button small', () => action({ type: 'copy-address' })));
      other.append(mark('other'), label, actions); group.append(other);
    }
    // On this computer: the Claude app (Call.md's extension, with Claude's own install dialog), then Developer tools.
    // Shown signed in or out: they don't use the VideoDB account. The logo says the state: faded until added and first
    // used (its tip gives the action), then full colour with when it was last used. Sharing a call is on the call's page.
    const here = el('div', 'connect-group');
    const local = S.state.localMcp || {};
    for (const [id, nm, app, tip] of [
      ['claude', 'Claude app', 'Claude', 'Lets the Claude app on this computer read a call you allow.'],
      ['chatgpt', 'ChatGPT and Codex', 'ChatGPT and Codex', 'Lets ChatGPT and Codex on this computer read a call you allow.'],
    ]) {
      const r = local[id];
      if (!r || !r.shown) continue;
      const row = el('div', 'connect-row local-row'), label = el('span', 'connect-label'), actions = el('div', 'connect-actions');
      const name = el('strong', '', nm); name.append(' ', infoMark(tip));
      label.append(name);
      const logo = mark(id); logo.tabIndex = 0;
      if (!(r.added && r.reached)) logo.classList.add('off');
      const state = !r.added ? `Add to ${app}` : r.reached ? `Added · last used ${lastUsed(r.usedAt)}` : 'Added · not used yet';
      tipped(logo, state); row.setAttribute('aria-label', `${nm}: ${state}`); row.setAttribute('role', 'group');
      if (r.added) {
        const more = button('⋯', 'more', () => openMenu(more, [['Add again', () => action({ type: 'local-mcp-add', app: id })], ['Turn off', () => action({ type: 'local-mcp-off', app: id })]]));
        more.setAttribute('aria-label', `More for ${nm}`); actions.append(more);
      } else {
        actions.append(button('Add', 'button tonal small', () => action({ type: 'local-mcp-add', app: id })));
      }
      row.append(logo, label, actions); here.append(row);
    }
    // Developer tools: a Call.md skill in Claude Code or Codex on this computer tells it where your calls are. One
    // quiet toggle each, its name only; the tip says what a click does.
    const agents = list(S.state.agents);
    if (agents.length) {
      const dev = el('div', 'connect-row dev-tools'), label = el('span', 'connect-label'), actions = el('div', 'connect-actions');
      const name = el('strong', '', 'Developer tools'); name.append(' ', infoMark('A Call.md skill lets Claude Code or Codex find your calls on this computer.'));
      label.append(name);
      for (const agent of agents) {
        const nm = text(agent.name);
        const b = button(nm, 'button small agent-toggle', agent.plugin || agent.other ? null : () => action({ type: agent.added ? 'skill-remove' : 'skill-add', agent: agent.id }));
        b.setAttribute('aria-pressed', String(Boolean(agent.added || agent.plugin)));
        if (agent.plugin || agent.other) b.disabled = true;
        tipped(b, agent.plugin ? `${nm}: Call.md plugin` : agent.other ? `${nm}: another skill has this name` : agent.added ? `Remove from ${nm}` : `Add to ${nm}`);
        actions.append(b);
      }
      dev.append(mark('other'), label, actions); here.append(dev);
    }
    if (group.childElementCount) wrap.append(group);
    if (here.childElementCount) wrap.append(el('h2', 'connect-chapter', 'On this computer'), here);
    if (signedIn && email) wrap.append(el('p', 'fine', `Signed in as ${email}`));
    $('content').replaceChildren(wrap); restoreFocus();
  }
  function showConnect() {
    const from = S.view;
    go('connect'); S.selected = null; S.model = null; S.load++; S.playerUrl = null; quoteHide(); header(); renderConnect();
    if (from !== 'connect') rise();
  }
  // Parse the bundled page once, off the open path. Only static labels and SVGs are copied.
  let settingsPage;
  invoke({ type: 'settings-template' }).then(html => {
    if (typeof html !== 'string') return;
    settingsPage = new DOMParser().parseFromString(html, 'text/html');
    if (S.view === 'settings') paintSettingsShell();
  });
  let requestedTab, settingsRows;
  function paintSettingsShell() {
    const shell = el('div', 'settings-loading');
    shell.setAttribute('aria-hidden', 'true');
    if (!settingsPage) {
      shell.append(el('div', 'sk'));
      $('content').replaceChildren(shell);
      return;
    }
    const page = settingsPage;
    const panel = page.getElementById('tab-' + requestedTab) || page.getElementById('tab-general');
    const rail = el('aside', 'settings-rail');
    const searchWrap = el('div', 'search-wrap');
    const searchBox = el('div', 'search-box');
    const searchIco = page.querySelector('.search-ico');
    if (searchIco) searchBox.append(searchIco.cloneNode(true));
    searchBox.append(el('span', '', page.getElementById('settings-search')?.getAttribute('placeholder') || 'Search settings'));
    searchWrap.append(searchBox);
    const tabs = el('nav');
    const navButtons = [...page.querySelectorAll('.tabs button')];
    const navItem = (button) => {
      const label = el(button.getAttribute('aria-controls') === panel.id ? 'strong' : 'span');
      label.append(button.querySelector('svg').cloneNode(true), el('span', '', button.textContent));
      return label;
    };
    for (const button of navButtons.slice(0, -1)) tabs.append(navItem(button));
    tabs.append(el('div', 'nav-spacer'));
    const foot = el('div', 'nav-foot');
    if (navButtons.length) foot.append(navItem(navButtons.at(-1)));
    tabs.append(foot);
    const main = el('div', 'settings-main');
    const panelWrap = el('div', 'settings-panel');
    const linux = root.callmd.platform === 'linux';
    const rows = settingsRows || {};
    const visible = {
      'summary-language-row': rows.summary,
      'login-row': rows.login, 'update-row': rows.updates, 'update-quit-row': rows.updates, 'credits-row': rows.credits,
      'muted-row': rows.muted && !linux, 'calls-head': !linux, 'calls-card': !linux, 'call-row': !linux, 'stop-row': !linux,
      'screen-row': !linux, 'quality-row': !linux, 'screen-audio': linux, 'ask-signed-out': !rows.credits, 'ask-default': rows.credits, 'ai-advanced': rows.credits,
    };
    for (const group of panel.children) {
      if (!(visible[group.id] ?? !group.hidden)) continue;
      if (group.classList.contains('page-title')) {
        const heading = el('h1', '', (group.querySelector('h1') || group).textContent);
        if (group.querySelector('.info')) heading.append(page.querySelector('#quiet-stop-info svg').cloneNode(true));
        panelWrap.append(heading);
        continue;
      }
      if (group.classList.contains('adv-wrap')) {
        const adv = el('div', 'adv-wrap');
        const btn = group.querySelector('.adv-btn');
        const head = el('div', 'adv-btn');
        head.append(
          btn.querySelector('svg').cloneNode(true),
          el('span', '', group.querySelector('[id$="-advanced-head"]').textContent),
          el('span', 'adv-hint', btn.querySelector('.adv-hint').textContent)
        );
        adv.append(head);
        panelWrap.append(adv);
        continue;
      }
      if (group.matches('.seg-head, .lede')) {
        const heading = el(group.matches('.lede') ? 'p' : 'h2', '', group.textContent);
        if (group.querySelector('.info')) heading.append(page.querySelector('#quiet-stop-info svg').cloneNode(true));
        panelWrap.append(heading);
        continue;
      }
      const card = el('section', group.id);
      for (const assistant of group.querySelectorAll('.asst')) {
        const row = el('div', 'assistant', assistant.querySelector('.nm').firstChild.textContent.trim());
        row.prepend(mark(assistant.dataset.assistant));
        row.append(el('i', 'sk'));
        card.append(row);
      }
      for (const source of group.querySelectorAll('.row')) {
        if (!(visible[source.id] ?? !source.hidden)) continue;
        const label = source.querySelector('label') || source.firstElementChild;
        const row = el('div', source.classList.contains('stack') ? 'stack' : '', label.firstChild?.textContent || '');
        if (source.querySelector('.row-title')) row.classList.add('with-sub');
        if (source.id === 'during-row') row.textContent = label.textContent;
        if (source.querySelector('#summary-info') && rows.summaryChoice) {
          const name = el('span', 'summary-name', row.textContent);
          const info = el('i');
          info.append(source.querySelector('#summary-info svg').cloneNode(true));
          name.append(info);
          row.replaceChildren(name);
          if (rows.summaryWidth) {
            const engines = el('i', 'sk summary-engines');
            engines.style.width = rows.summaryWidth + 'px';
            row.append(engines);
          }
        } else if (source.querySelector('.info:not(#summary-info, #meetings-info)') || (source.id === 'meetings-row' && rows.configured)) row.append(page.querySelector('#quiet-stop-info svg').cloneNode(true));
        if (source.id === 'screen-audio') row.append(el('span', '', source.lastElementChild.textContent));
        else {
          const kind = source.querySelector(':scope > input') ? 'toggle' : source.querySelector(':scope > select') ? 'select' : source.querySelector(':scope > .seg') ? 'wide' : source.querySelector(':scope > .keys') ? 'keys' : source.querySelector(':scope > .chip, :scope > #use-defaults') ? 'chip' : source.id === 'version-row' ? 'text' : '';
          row.append(el('i', 'sk ' + kind));
        }
        card.append(row);
        if (source.querySelector('#summary') && rows.summary) {
          const prompt = el('i', 'sk prompt');
          prompt.style.height = rows.promptHeight + 'px';
          card.append(prompt);
        }
      }
      if (card.childElementCount) panelWrap.append(card);
    }
    main.append(panelWrap, el('footer', '', page.getElementById('msg').textContent));
    rail.append(searchWrap, tabs);
    shell.append(rail, main);
    $('content').replaceChildren(shell);
  }
  function settingsBounds() {
    const r = $('content').getBoundingClientRect();
    send({ type: 'settings-bounds', rect: { x: r.left, y: r.top, width: r.width, height: r.height } });
  }
  function appendChangelogBlocks(listEl, blocks) {
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.kind === 'heading') {
        listEl.append(el('li', 'wn-note-subhead', text(block.text)));
        continue;
      }
      const li = el('li', block.sub ? 'wn-note-item sub' : 'wn-note-item');
      const runs = list(block.runs);
      if (runs.length) {
        for (const run of runs) {
          if (!run || !run.text) continue;
          if (run.bold) li.append(el('b', '', run.text));
          else li.append(doc.createTextNode(run.text));
        }
      } else {
        li.textContent = text(block.text);
      }
      listEl.append(li);
    }
  }
  function renderWhatsNew() {
    const wn = S.state.whatsNew && typeof S.state.whatsNew === 'object' ? S.state.whatsNew : {};
    const version = text(wn.version) || '2.3.0';
    const items = list(wn.items).filter((i) => i && typeof i.title === 'string' && typeof i.target === 'string');
    const notes = list(wn.notes).map(text).filter(Boolean);
    const changelog = list(wn.changelog);
    const stamp = JSON.stringify([version, items, notes, changelog]);
    const content = $('content');
    if (S.whatsNewStamp === stamp && content.classList.contains('whats-new-content')) return;
    const restoreFocus = keepFocus(content);
    S.whatsNewStamp = stamp;
    content.className = 'content whats-new-content';
    const wrap = el('section', 'whats-new');
    wrap.id = 'whats-new-page';
    const title = el('h1', 'wn-title', items.length ? `What’s new in ${version}` : `Nothing new to show in ${version}`);
    title.id = 'wn-heading';
    wrap.append(title);
    if (items.length) {
      const box = el('div', 'wn-items');
      box.id = 'wn-items';
      for (const item of items) {
        const row = el('div', 'wn-item');
        const copy = el('div', 'wn-item-copy');
        copy.append(el('b', '', item.title));
        if (text(item.body)) copy.append(el('span', '', text(item.body)));
        const see = button('See it', 'button tonal small wn-see-it', () => runSeeIt(item.target));
        see.dataset.target = item.target;
        row.append(copy, see);
        box.append(row);
      }
      wrap.append(box);
    }
    if (notes.length) {
      const sec = el('section', 'wn-notes');
      sec.id = 'all-changes';
      sec.append(el('h2', 'wn-notes-head', `All changes in ${version}`));
      const ul = el('ul', 'wn-notes-list');
      for (const line of notes) ul.append(el('li', 'wn-note-item', line));
      sec.append(ul);
      wrap.append(sec);
    }
    if (changelog.length) {
      const sec = el('section', 'wn-notes');
      sec.id = notes.length ? 'release-notes' : 'all-changes';
      sec.append(el('h2', 'wn-notes-head', notes.length ? 'Release notes' : `All changes in ${version}`));
      const ul = el('ul', 'wn-notes-list');
      appendChangelogBlocks(ul, changelog);
      sec.append(ul);
      wrap.append(sec);
    }
    content.replaceChildren(wrap);
    restoreFocus();
  }
  function scrollToReleaseNotes() {
    if (!S.pendingNotesScroll || S.view !== 'whats-new' || recordingBusy()) return false;
    const target = $('release-notes') || $('all-changes');
    if (!target) return false;
    S.pendingNotesScroll = false;
    target.scrollIntoView({ block: 'start', behavior: RM.matches ? 'auto' : 'smooth' });
    return true;
  }
  function showWhatsNew(scrollToNotes = false) {
    if (recordingBusy()) return;
    const from = S.view;
    S.windowNote = '';
    go('whats-new'); S.pendingNotesScroll = Boolean(scrollToNotes); S.selected = null; S.model = null; S.load++; S.playerUrl = null; S.listStamp = ''; S.connectStamp = ''; S.whatsNewStamp = ''; quoteHide();
    if (S.state.whatsNew && S.state.whatsNew.dot) S.state.whatsNew = { ...S.state.whatsNew, dot: false };
    header();
    renderWhatsNew();
    $('content').setAttribute('aria-busy', 'false');
    if (from !== 'whats-new') rise();
    invoke({ type: 'education-page' }).then((res) => {
      if (res && res.ok === false && res.reason === 'recording') {
        S.pendingNotesScroll = false;
        const cur = S.state.recording || {};
        S.state = { ...S.state, recording: { ...cur, status: cur.status && cur.status !== 'idle' ? cur.status : 'starting' } };
        if (S.view === 'whats-new') showCalls();
      }
      return refreshState();
    }).catch(() => {});
    $('content').scrollTop = 0;
    if (S.pendingNotesScroll) {
      root.requestAnimationFrame(() => { scrollToReleaseNotes(); });
    }
  }
  async function runSeeIt(target) {
    if (recordingBusy()) return;
    const run = ++S.seeItRun;
    try {
      const res = await invoke({ type: 'education-see-it', target });
      if (run !== S.seeItRun || recordingBusy() || !res || typeof res !== 'object' || res.reason === 'recording' || res.reason === 'superseded' || res.reason === 'unknown') return;
      if (res.view === 'settings') {
        if (S.view !== 'settings') showSettings(res.section, settingsRows, { keepSeeIt: true });
        return;
      }
      if (res.view === 'call' && res.id) {
        S.windowNote = '';
        await openCall(res.id, { keepSeeIt: true });
        if (run !== S.seeItRun || recordingBusy()) return;
        if (res.ok && res.pulse) root.requestAnimationFrame(() => { if (run === S.seeItRun && !recordingBusy()) pulseInWindow(res.pulse); });
        return;
      }
      S.query = $('call-search').value = '';
      S.windowNote = !res.ok && res.note ? text(res.note) : '';
      S.listStamp = '';
      showCalls(false, { keepNote: Boolean(S.windowNote), keepSeeIt: true });
      if (res.ok && res.pulse) root.requestAnimationFrame(() => { if (run === S.seeItRun && !recordingBusy()) pulseInWindow(res.pulse); });
    } catch {
      notice('That action couldn’t be completed. Please try again.');
    }
  }
  function showSettings(tab, rows, { keepSeeIt = false } = {}) {
    requestedTab = { ask: 'ai', assistants: 'ai', coach: 'transcript', about: 'account' }[tab] || tab;
    settingsRows = rows;
    S.windowNote = '';
    go('settings', { keepSeeIt }); S.selected = null; S.model = null; S.load++; S.playerUrl = null; S.listStamp = ''; S.connectStamp = ''; quoteHide(); header();
    $('content').className = 'content settings-content'; $('content').setAttribute('aria-busy', 'false');
    paintSettingsShell();
    settingsBounds();
  }
  new ResizeObserver(() => { if (S.view === 'settings') settingsBounds(); }).observe($('content'));
  new ResizeObserver(() => placeGlide(glideAt, false)).observe(doc.querySelector('.sidebar'));
  if (doc.fonts) doc.fonts.ready.then(() => { placeGlide(glideAt, false); if (S.view === 'call') moveThumb(); });
  function receiveState(state) {
    if (!state || typeof state !== 'object') return;
    S.state = { ...state, calls: list(state.calls), routes: list(state.routes) }; S.stateAt = Date.now();
    const ids = new Set(S.state.calls.map((c) => c && c.id));
    if (S.knownIds) for (const id of ids) if (!S.knownIds.has(id)) S.arrived.set(id, Date.now());
    S.knownIds = ids;
    // A call that finishes processing while the window is open says Ready for a moment, and once in a notice.
    for (const call of S.state.calls) {
      if (call.state === 'processing') S.processing.add(call.id);
      else if (S.processing.delete(call.id) && call.state === 'ready') {
        S.justReady.set(call.id, Date.now());
        if (S.view !== 'call' || S.selected !== call.id) notice(`${call.title || 'Your call'} is ready`);
        setTimeout(() => { S.justReady.delete(call.id); if (S.view === 'calls') renderList(); }, 3200);
      }
    }
    if (recordingBusy()) {
      S.seeItRun++;
      S.pendingPulse = '';
      S.pendingNotesScroll = false;
      clearPulse();
      closeHelpMenu();
      S.windowNote = '';
      if (S.view === 'whats-new') {
        showCalls();
        $('content').setAttribute('aria-busy', 'false');
        return;
      }
    }
    header();
    if (S.view === 'calls') renderList(); else if (S.view === 'connect') renderConnect(); else if (S.view === 'whats-new') renderWhatsNew(); else if (S.view === 'call') { if (S.model) renderCall(); page.rail.updateAsk(ctx); }
    $('content').setAttribute('aria-busy', 'false');
    if (S.pendingNotesScroll && S.view === 'whats-new' && !recordingBusy()) {
      root.requestAnimationFrame(() => { scrollToReleaseNotes(); });
    }
    if (S.pendingPulse && !recordingBusy()) {
      const sel = S.pendingPulse;
      S.pendingPulse = '';
      root.requestAnimationFrame(() => pulseInWindow(sel));
    }
  }
  async function refreshState() {
    if (S.pending) return; S.pending = true;
    try { receiveState(await invoke({ type: 'state' })); }
    catch { if (!S.state.calls.length && S.view === 'calls') { S.listStamp = ''; $('content').replaceChildren(empty('Calls couldn’t be loaded', 'Try closing and reopening this window.')); } }
    finally { S.pending = false; $('content').setAttribute('aria-busy', 'false'); }
  }
  $('nav-calls').addEventListener('click', () => showCalls()); $('back').addEventListener('click', () => showCalls());
  $('nav-connect').addEventListener('click', showConnect);
  $('nav-help')?.addEventListener('pointerdown', () => { navHelpPress = true; });
  $('nav-help')?.addEventListener('click', toggleHelpMenu);
  $('help-menu')?.addEventListener('focusout', (e) => {
    if (!helpMenuOpen() || navHelpPress) return;
    if (e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('#help-menu')) return;
    if (!e.relatedTarget) {
      Promise.resolve().then(() => {
        if (helpMenuOpen() && !navHelpPress && !(doc.activeElement && doc.activeElement.closest && doc.activeElement.closest('#help-menu'))) closeHelpMenu();
      });
      return;
    }
    closeHelpMenu();
  });
  doc.addEventListener('focusin', (e) => {
    if (helpMenuOpen() && !navHelpPress && !(e.target && e.target.closest && e.target.closest('#help-menu'))) closeHelpMenu();
    if (rowMenu && !rowMenu.menu.contains(e.target) && !rowMenu.more.contains(e.target)) closeRowMenu();
  });
  doc.addEventListener('pointercancel', () => { navHelpPress = false; }, true);
  $('help-replay')?.addEventListener('click', () => { closeHelpMenu(); if (!recordingBusy()) action({ type: 'education-replay' }); });
  $('help-whats-new')?.addEventListener('click', () => { closeHelpMenu(); showWhatsNew(false); });
  $('help-notes')?.addEventListener('click', () => { closeHelpMenu(); showWhatsNew(true); });
  $('settings').addEventListener('click', () => { S.pendingNotesScroll = false; S.seeItRun++; send({ type: 'settings' }); });
  $('add-credit').addEventListener('click', () => action({ type: 'credits' }));
  $('record').addEventListener('click', () => action({ type: 'record' }));
  $('stop').addEventListener('click', () => action({ type: 'stop' }));
  $('call-search').addEventListener('input', (e) => { S.query = e.target.value; if (S.query) S.windowNote = ''; renderList(); });
  doc.addEventListener('pointerdown', (e) => {
    if (!e.target.closest || !e.target.closest('#nav-help')) navHelpPress = false;
    if (rowMenu && !rowMenu.menu.contains(e.target) && !rowMenu.more.contains(e.target)) closeRowMenu();
    if (callMenuOpen() && !e.target.closest('#call-more, #call-more-menu')) closeCallMenu();
    if (rewriteComposerOpen() && !e.target.closest('#rewrite-composer, #rewrite-btn')) closeRewriteComposer(false);
    if (helpMenuOpen() && !e.target.closest('#help-foot')) closeHelpMenu();
  });
  $('content').addEventListener('scroll', () => { closeRowMenu(); closeCallMenu(); });
  doc.addEventListener('keydown', () => { navHelpPress = false; }, true);
  doc.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); showCalls(true); }
    // ⌘, (Ctrl+, on Windows and Linux) opens Settings here; on a Mac the menu's Settings catches it first.
    else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === ',') { e.preventDefault(); S.pendingNotesScroll = false; S.seeItRun++; send({ type: 'settings' }); }
    else if (e.key === 'Escape') {
      quoteHide();
      if (helpMenuOpen()) { $('nav-help')?.focus({ preventScroll: true }); closeHelpMenu(); }
      else if (rewriteComposerOpen()) { e.preventDefault(); closeRewriteComposer(true); }
      else if (callMenuOpen()) { $('call-more')?.focus({ preventScroll: true }); closeCallMenu(); }
      else if (rowMenu) { rowMenu.more.focus({ preventScroll: true }); closeRowMenu(); }
      else if (S.view === 'call' || S.view === 'whats-new') showCalls();
    } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key) && e.target.closest('#help-menu')) {
      const items = [...$('help-menu').querySelectorAll('button:not(:disabled)')];
      const idx = items.indexOf(e.target);
      if (items.length) {
        e.preventDefault();
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      }
    } else if (['ArrowUp', 'ArrowDown'].includes(e.key) && e.target.closest('#call-more-menu')) {
      const items = [...$('call-more-menu').querySelectorAll('button:not(:disabled)')];
      const idx = items.indexOf(e.target);
      if (items.length) {
        e.preventDefault();
        items[(idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
      }
    } else if (['ArrowUp', 'ArrowDown'].includes(e.key) && e.target.closest('.row-menu')) {
      const items = [...e.target.closest('.row-menu').querySelectorAll('button:not(:disabled)')];
      const idx = items.indexOf(e.target);
      if (items.length) {
        e.preventDefault();
        items[(idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
      }
    } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) && e.target.matches('[role=tab]')) {
      const tabs = [...doc.querySelectorAll('[role=tab]')], index = tabs.indexOf(e.target);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (index + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      e.preventDefault(); changeTab(tabs[next].dataset.tab); tabs[next].focus();
    } else if (['ArrowUp', 'ArrowDown'].includes(e.key) && e.target.matches('.call-row[data-call-id]')) {
      const rows = [...doc.querySelectorAll('.call-row[data-call-id]')], next = rows.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1);
      if (rows[next]) { e.preventDefault(); rows[next].focus(); }
    }
  });
  // The call shown, for ui/ask-here.js (Answer in Call.md).
  root.callmdSelectedCall = () => (S.view === 'call' ? S.selected : null);
  root.callmdRefreshState = () => { refreshState(); }; // ui/ask-here.js, when main says the shown agent is out of date
  root.callmdRefreshAsk = () => { if (S.view === 'call') page.rail.updateAsk(ctx); }; // ui/ask-here.js, after an answer ends
  root.callmd.on('app', (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'state') receiveState(message.state);
    else if (message.type === 'open') {
      if (message.row) {
        focusRow = message.row;
        S.query = $('call-search').value = '';
        showCalls();
      } else if (message.id) {
        const pulse = typeof message.pulse === 'string' && !recordingBusy() ? message.pulse : '';
        S.pendingPulse = '';
        Promise.resolve(openCall(message.id)).then(() => {
          if (!pulse || recordingBusy()) return;
          root.requestAnimationFrame(() => { if (!recordingBusy() && !pulseInWindow(pulse)) S.pendingPulse = pulse; });
        });
      } else if (message.view === 'connect') showConnect();
      else if (message.view === 'whats-new') { if (recordingBusy()) showCalls(); else showWhatsNew(message.notes === true); }
      else if (message.view === 'settings') { if (S.view !== 'settings') showSettings(message.tab, message.rows); }
      else {
        const note = typeof message.note === 'string' && !recordingBusy() ? text(message.note) : '';
        const pulse = typeof message.pulse === 'string' && !recordingBusy() ? message.pulse : '';
        S.pendingPulse = '';
        if (note) { S.windowNote = note; S.listStamp = ''; }
        showCalls(message.search === true, { keepNote: Boolean(note) });
        if (pulse) root.requestAnimationFrame(() => { if (!recordingBusy() && !pulseInWindow(pulse)) S.pendingPulse = pulse; });
      }
    } else if (message.type === 'education-interrupt') {
      const cur = S.state.recording || {};
      S.state = { ...S.state, recording: { ...cur, status: cur.status && cur.status !== 'idle' ? cur.status : 'starting' } };
      S.seeItRun++;
      S.pendingPulse = '';
      S.pendingNotesScroll = false;
      clearPulse();
      closeHelpMenu();
      S.windowNote = '';
      if (S.view === 'whats-new') showCalls();
      refreshState();
    } else if (message.type === 'settings-closed') { if (S.view === 'settings') showCalls(); }
    else if (message.type === 'refresh') { refreshState(); if (S.view === 'call') refreshCall(); }
    else if (message.type === 'notice' || message.type === 'error') notice(message.message || 'Please try again.');
  });
  // The recording's time counts on between state updates.
  setInterval(() => {
    const r = S.state.recording || {};
    if (r.active && !r.paused && sec(r.elapsedSec) !== null) {
      const elapsed = clock(r.elapsedSec + (Date.now() - (S.stateAt || Date.now())) / 1000);
      $('rec-clock').textContent = elapsed;
      const liveClock = $('live-row-clock');
      if (liveClock) liveClock.textContent = elapsed;
    }
  }, 1000);
  send({ type: 'ready' });
  root.requestIdleCallback(() => send({ type: 'warm-settings' }), { timeout: 1000 });
  refreshState();
  // Main refreshes the visible window every three seconds; do not run a second disk poll here.
  doc.addEventListener('visibilitychange', () => { if (!doc.hidden) { refreshState(); if (S.view === 'call') refreshCall(); } });
})(typeof window !== 'undefined' ? window : null);
