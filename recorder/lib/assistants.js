'use strict';

/**
 * Claude and ChatGPT: whether their apps are installed, each one's state and where Ask opens it, and the questions
 * Ask opens a chat with.
 *
 * Call.md cannot add VideoDB inside someone's Claude or ChatGPT account: only they can, from there, with the same
 * VideoDB account Call.md records into. Call.md can only say what to do, and open the chat that uses it.
 */

const fs = require('fs');
const P = require('./paths');
const path = require('path');

/**
 * How each desktop app is recognised:
 *   Claude   claude:// on every system (Anthropic's "Open Claude desktop with a link"); Claude.app on a Mac;
 *            the MSIX package Claude, or %LOCALAPPDATA%\\AnthropicClaude (older installer), on Windows;
 *            claude-desktop on Linux (Anthropic's Linux build).
 *   ChatGPT  codex://, which the ChatGPT app answers since it took Codex's place in July 2026 ("keeps the codex:// URL
 *            scheme"), or chatgpt:// (older builds); ChatGPT.app on a Mac; the packages OpenAI.Codex (today's app) or
 *            OpenAI.ChatGPT-Desktop (ChatGPT Classic) on Windows; chatgpt on Linux.
 * A link handler counts only when its name is the app's own: a standalone Codex app also answers codex://.
 */
const ASSISTANTS = Object.freeze({
  claude: Object.freeze({ id: 'claude', name: 'Claude', macApps: Object.freeze(['Claude.app']), protocol: 'claude://', protocols: Object.freeze(['claude://']), handler: /claude/i, packages: Object.freeze(['Claude']), localFolders: Object.freeze(['AnthropicClaude']), linuxBins: Object.freeze(['claude-desktop']) }),
  // OpenAI.Codex is today's ChatGPT app, but a standalone Codex install not yet moved to it has the same package name
  // (as on a Mac, where both are com.openai.codex): it counts only beside a link handler named ChatGPT (linkedPackages).
  chatgpt: Object.freeze({ id: 'chatgpt', name: 'ChatGPT', macApps: Object.freeze(['ChatGPT.app']), protocol: 'codex://', protocols: Object.freeze(['codex://', 'chatgpt://']), handler: /chatgpt/i, packages: Object.freeze(['OpenAI.ChatGPT-Desktop']), linkedPackages: Object.freeze(['OpenAI.Codex']), localFolders: Object.freeze([]), linuxBins: Object.freeze(['chatgpt']) }),
});

/**
 * Where to get each app: the official download pages. Both have official Linux builds: Claude's (beta, Ubuntu and
 * Debian) is installed as https://code.claude.com/docs/en/desktop-linux says; ChatGPT's (preview) has its own
 * page, https://learn.chatgpt.com/docs/linux/linux-app.
 */
function downloadPage(id, platform = process.platform) {
  if (id === 'claude') return platform === 'linux' ? 'https://code.claude.com/docs/en/desktop-linux' : 'https://claude.ai/download';
  if (id === 'chatgpt') return platform === 'linux' ? 'https://learn.chatgpt.com/docs/linux/linux-app' : 'https://chatgpt.com/download';
  return null;
}

/**
 * Which of the two desktop apps are installed, by id. Only names and files are looked up: nothing is opened or
 * read, and nothing leaves the computer.
 *   protocolApp: the name of the app that answers a link (Electron's app.getApplicationNameForProtocol); not used
 *                on Linux, where that lookup runs xdg-mime on the main thread
 *   packages:    Windows package names found by a lookup that runs in the background (main.js), or null
 *   env:         for %LOCALAPPDATA% on Windows and PATH on Linux
 */
function installedAssistants({ platform = process.platform, env = process.env, home = P.userHome(env), exists = fs.existsSync, protocolApp = null, packages = null } = {}) {
  const there = (file) => {
    try {
      if (exists === fs.existsSync && platform === 'darwin') P.userPath(file, env);
      return Boolean(exists(file));
    } catch {
      return false;
    }
  };
  const byLink = (a) =>
    a.protocols.some((url) => {
      try {
        const name = protocolApp ? protocolApp(url) : '';
        return typeof name === 'string' && a.handler.test(name);
      } catch {
        return false;
      }
    });
  const found = (a) => {
    if (platform === 'darwin') return byLink(a) || a.macApps.some((app) => ['/Applications', path.join(home, 'Applications')].some((folder) => there(path.join(folder, app))));
    if (platform === 'win32') {
      const local = env && env.LOCALAPPDATA;
      if (local && exists === fs.existsSync) P.userPath(local, env);
      return byLink(a) || (Array.isArray(packages) && a.packages.some((p) => packages.includes(p))) || Boolean(local && a.localFolders.some((f) => there(path.join(local, f))));
    }
    const dirs = [...String((env && env.PATH) || '').split(path.delimiter), '/usr/bin', '/usr/local/bin', path.join(home, '.local', 'bin')].filter(Boolean);
    return a.linuxBins.some((bin) => dirs.some((d) => there(path.join(d, bin))));
  };
  return Object.values(ASSISTANTS).filter(found).map((a) => a.id);
}

/**
 * Each assistant's state, as stored in settings.assistants: 'setup' once the person said they finished connecting
 * VideoDB there (I've done it), else none (the key is absent). Call.md can't see inside either account, so Ask and
 * Check never change it. Before 2.0.10 it was 'added' (now 'setup') or 'opened' (a page opened, never confirmed: now
 * none), and one switch, surface, said app or web for both (now claude_opens and chatgpt_opens, one each).
 * Returns a new object; anything it doesn't know is kept.
 */
function migrateAssistants(saved) {
  const a = saved && typeof saved === 'object' && !Array.isArray(saved) ? { ...saved } : {};
  for (const id of Object.keys(ASSISTANTS)) {
    if (a[id] === 'added' || a[id] === 'setup') a[id] = 'setup';
    else delete a[id];
    const opens = `${id}_opens`;
    if (a[opens] !== 'app' && a[opens] !== 'web') {
      delete a[opens];
      if ('surface' in a) a[opens] = a.surface === 'web' ? 'web' : 'app';
    }
  }
  delete a.surface;
  return a;
}

/**
 * The default changes only in Settings, or on the first choice when none is set: what to save when the person picks
 * id anywhere else ({ default: id }, or nothing).
 */
function firstChoice(saved, id) {
  const chosen = saved && (saved.default === 'claude' || saved.default === 'chatgpt');
  return !chosen && Object.prototype.hasOwnProperty.call(ASSISTANTS, id) ? { default: id } : {};
}

// "Connected" can only come from VideoDB, which knows which app was authorised for the account and when it last used
// it. Until that is there, the state is off: with SHOW_CONNECTED false, Set up is the most any assistant shows.
const SHOW_CONNECTED = false;

/**
 * Ask's two routes, each named: Claude and ChatGPT.
 *   saved: settings.assistants (migrateAssistants)
 *   installed: ids whose desktop app is on this computer
 *   saved.claude_opens, saved.chatgpt_opens: each one's Open in ('app' | 'web'; app when not set)
 *   found: { chatgpt: 'account' | 'codex' | null } what ChatGPT's own setup says: in the person's ChatGPT account
 *          (set up, without I've done it), or in Codex's config (a fact shown, not a state)
 *   connected: ids VideoDB says were authorised for the account, shown only with SHOW_CONNECTED
 * Returns [{ id, name, state: 'none' | 'setup' | 'connected', found, app (installed), opens ('app' | 'web'), where }].
 */
function routes({ saved = {}, installed = [], found = {}, connected = [], showConnected = SHOW_CONNECTED } = {}) {
  const have = new Set(Array.isArray(installed) ? installed : []);
  const s = saved && typeof saved === 'object' ? saved : {};
  return Object.values(ASSISTANTS).map((a) => {
    const seen = found && (found[a.id] === 'account' || found[a.id] === 'codex') ? found[a.id] : null;
    const state = showConnected && Array.isArray(connected) && connected.includes(a.id) ? 'connected' : s[a.id] === 'setup' || seen === 'account' ? 'setup' : 'none';
    const app = have.has(a.id);
    // Where Ask opens it: the app when it is installed and its own Open in (Settings, Assistants) says App; else the web.
    const opens = app && s[`${a.id}_opens`] !== 'web' ? 'app' : 'web';
    return { id: a.id, name: a.name, state, found: seen, app, opens, where: opens === 'app' ? `Opens in the ${a.name} app` : `Opens on ${a.id === 'claude' ? 'claude.ai' : 'chatgpt.com'}` };
  });
}

/**
 * The question a new chat opens with: checks first, the answer last. In VideoDB's words (collection,
 * capture session, RTStreams) and with the call's ids, so the assistant can prove it sees the right
 * account: Call.md cannot see inside Claude or ChatGPT, so the chat itself checks, in order,
 *   1. the VideoDB connector is connected here (by using it, not by guessing);
 *   2. it opens this call's capture session and RTStreams in this collection;
 *   3. not found: it looks through all my RTStreams; still not there, the chat's VideoDB account is not
 *      the one Call.md records into;
 *   4. only then the answer.
 * A failed check is the whole reply: one line on what is wrong and how to fix it. Read only.
 *   call: { collectionId, sessionId, streams: { me, them }, startedAt } of the call (ids only; no title,
 *         which comes from calendar invites anyone can send), or null before any call
 *   live: the call is being recorded now
 *   connectUrl: the page that adds VideoDB to this assistant (none on a test build)
 */
const COLLECTION = 'call.md Recordings';
const SAFE_ID = /^[A-Za-z0-9_-]{3,80}$/;
const safeId = (v) => (typeof v === 'string' && SAFE_ID.test(v) ? v : null);

function connectorCheck(connectUrl) {
  const fix = connectUrl ? `Connect VideoDB here: ${connectUrl}` : 'Add the VideoDB connector here, then ask again.';
  return `1. Check that the VideoDB connector works in this chat by using one of its tools; don't guess. If it isn't connected, reply only "VideoDB isn't connected in this chat. ${fix}" and stop.`;
}
const WRONG_ACCOUNT = '"This chat\'s VideoDB account isn\'t the one Call.md records into. Reconnect VideoDB here with the account you use in Call.md."';

/**
 * A question the person typed (or a suggestion they clicked) in the transcript side panel, as it goes into the chat:
 * plain text on one line, control and direction-changing characters taken out, at most QUESTION_MAX characters.
 * '' when nothing is left.
 */
const QUESTION_MAX = 500;
function cleanQuestion(text) {
  if (typeof text !== 'string') return '';
  const plain = text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(plain);
  return chars.length > QUESTION_MAX ? `${chars.slice(0, QUESTION_MAX - 1).join('').trimEnd()}…` : plain;
}

/*
 * ask: the person's own question about the call (cleanQuestion), in place of the usual task: the checks before it and
 * the call's ids stay the same, so the chat still proves it reads the right call before it answers.
 */
function askQuestion({ live = false, call = null, connectUrl = null, ask = '' } = {}) {
  const c = call || {};
  const collection = safeId(c.collectionId);
  const session = safeId(c.sessionId);
  const me = safeId(c.streams && c.streams.me);
  const them = safeId(c.streams && c.streams.them);
  const started = typeof c.startedAt === 'string' && !Number.isNaN(Date.parse(c.startedAt)) ? new Date(c.startedAt).toISOString() : null;
  const streams = [me && `${me} (mic: me)`, them && `${them} (system audio: the other people)`].filter(Boolean).join(', ');
  const target = session
    ? `capture session ${session}${streams ? `, RTStreams ${streams}` : ''}${collection ? `, in collection ${collection}` : ''}${started ? `, started ${started}` : ''}`
    : `my most recent capture session in the collection "${COLLECTION}"`;
  const read = live ? 'The call is happening now: read the live transcripts.' : 'Read its transcripts.';
  const mine = cleanQuestion(ask);
  // A live call: VideoDB's own live transcript view follows it in the chat, so the person can keep reading as it goes.
  const view = live ? ` Then show me this call's live transcript with the VideoDB connector's live transcript view (show_live_transcript${me || them ? `, for ${[me, them].filter(Boolean).join(' and ')}` : ''}), so I can follow it here.` : '';
  const task = mine
    ? 'answer my question about this call, briefly.'
    : live
      ? 'tell me briefly where the conversation is, what is still open, and two or three good questions I could ask next.'
      : 'give me the decisions, who owns each one, and the next steps, briefly.';
  return [
    "Call.md recorded my call into my VideoDB account. Use only the VideoDB connector, and only read: don't start, stop or change anything. Do these in order; if a check fails, that line is your whole reply.",
    connectorCheck(connectUrl),
    `2. Open ${target}. ${read}`,
    `3. If you can't find it, list my RTStreams and look for this call. If it isn't there either, reply only ${WRONG_ACCOUNT} and stop.`,
    `4. Only when all of that worked: ${task} If one side has no transcript, say so in one line and use the other.${mine ? ` My question: "${mine}"` : ''}${view}`,
  ].join('\n');
}

/**
 * Where Ask opens a route: the desktop app when installed, else the web. The
 * Claude app takes the question in its link (claude://claude.ai/new?q=, as
 * Claude documents). The ChatGPT app is opened with codex:// (its link since
 * July 2026), with the question on the clipboard (copy). paste false (During each call, which never touches the
 * clipboard mid-call): an app that takes the question only that way opens on the web instead.
 * Returns { url, web, copy, app }: web is the fallback when the app cannot open; app, whether the app opens.
 */
function askLink({ id, question, app = false, paste = true }) {
  const q = encodeURIComponent(question);
  if (id === 'claude') {
    const web = `https://claude.ai/new?q=${q}`;
    return { url: app ? `claude://claude.ai/new?q=${q}` : web, web, copy: null, app: Boolean(app) };
  }
  const web = `https://chatgpt.com/?q=${q}`;
  return app && paste ? { url: 'codex://', web, copy: question, app: true } : { url: web, web, copy: null, app: false };
}

/**
 * Where an assistant's desktop app is, or null: on a Mac the app, on Linux its program. Ask opens ChatGPT's app
 * itself there, with the question on the clipboard. On Windows the app is reached by its link (codex://).
 */
function appPath({ id, platform = process.platform, env = process.env, home = P.userHome(env), exists = fs.existsSync } = {}) {
  const a = ASSISTANTS[id];
  if (!a) return null;
  const there = (file) => {
    try {
      if (exists === fs.existsSync && platform === 'darwin') P.userPath(file, env);
      return Boolean(exists(file));
    } catch {
      return false;
    }
  };
  if (platform === 'darwin') {
    for (const folder of ['/Applications', path.join(home, 'Applications')]) {
      for (const app of a.macApps) if (there(path.join(folder, app))) return path.join(folder, app);
    }
    return null;
  }
  if (platform === 'linux') {
    const dirs = [...String((env && env.PATH) || '').split(path.delimiter), '/usr/bin', '/usr/local/bin', path.join(home, '.local', 'bin')].filter(Boolean);
    for (const d of dirs) for (const bin of a.linuxBins) if (there(path.join(d, bin))) return path.join(d, bin);
  }
  return null;
}

// Ask is about one call while it runs and for an hour after it ends.
const ASK_AFTER_MS = 60 * 60 * 1000;

/**
 * Which question Ask opens: 'check' (Check), 'call' (a call chosen in the app window, the one running, or
 * one that ended within the hour), else 'calls' (find my calls).
 *   endedAt: when the last call ended (ms or an ISO string), or null when there is none
 */
function askAbout({ check = false, selected = false, live = false, endedAt = null, now = Date.now() } = {}) {
  if (check) return 'check';
  if (selected || live) return 'call';
  const ended = typeof endedAt === 'number' ? endedAt : Date.parse(endedAt || '');
  return Number.isFinite(ended) && ended > 0 && now - ended < ASK_AFTER_MS ? 'call' : 'calls';
}

/**
 * The question when Ask is about no one call (none running, none ended within the hour): find my calls. VideoDB has no
 * "call", so it says how Call.md's calls look there: one capture session each, its streams belonging together, and the
 * video named after the meeting once processed. Read only; the person sees every word before sending it.
 */
function callsQuestion({ connectUrl = null } = {}) {
  return [
    "Call.md records my calls into my VideoDB account. Use only the VideoDB connector, and only read: don't start, stop or change anything. Do these in order; if a check fails, that line is your whole reply.",
    connectorCheck(connectUrl),
    `2. My calls are in the collection "${COLLECTION}". Each call is one capture session: its mic, system-audio and screen streams belong together, and once processed its video is named after the meeting.`,
    `3. List my recent calls, newest first, one line each: the title (or "Untitled call"), the date and time, and the length. If that collection is missing or empty, reply only "No Call.md calls in this VideoDB account." and stop.`,
  ].join('\n');
}

/**
 * The question Check opens: the connector works, and which VideoDB account this chat sees. It doesn't look for Call.md's
 * calls, so someone who hasn't recorded yet isn't told it's the wrong account. email: the account Call.md is signed in
 * with, for the chat to compare, or null. The answer is the chat's; Call.md claims nothing more.
 */
const SAFE_EMAIL = /^[^\s"<>@]{1,64}@[^\s"<>@]{1,190}$/;
function checkQuestion({ connectUrl = null, email = null } = {}) {
  const mine = typeof email === 'string' && SAFE_EMAIL.test(email) ? email : null;
  return [
    "Only read: don't change anything. Do these in order; if a check fails, that line is your whole reply.",
    connectorCheck(connectUrl),
    "2. Say which VideoDB account this chat uses: its email or name, as the connector reports it. If you can't tell, say so; don't guess.",
    mine
      ? `3. Call.md records into the VideoDB account ${mine}. Say in one line whether this chat's account is the same one. If it isn't, say to reconnect VideoDB here with ${mine}.`
      : '3. Reply in one line: "VideoDB is connected." and the account.',
  ].join('\n');
}

/**
 * Looks the apps up again when asked (Call.md comes to the front, Settings opens), at most once in gapMs, and calls
 * onChange only when the list changed. Never on a timer: there is nothing here that runs by itself.
 */
/**
 * Whether the Windows package lookup (a PowerShell run of about a second) may run now: at most once a minute when
 * Call.md comes to the front, never during a recording, and at once when the Assistants tab shows (force).
 */
/**
 * Starts an app's program (Linux) and calls onFail once if it can't start: spawn reports ENOENT and EACCES on its
 * 'error' event, not by throwing, so both are handled.
 */
function launchProgram(file, { spawn, onFail }) {
  let failed = false;
  const fail = () => {
    if (failed) return;
    failed = true;
    onFail();
  };
  try {
    const child = spawn(file, [], { detached: true, stdio: 'ignore' });
    child.on('error', fail);
    child.unref();
    return child;
  } catch {
    fail();
    return null;
  }
}

function packagesDue({ now, last = -Infinity, force = false, recording = false, gapMs = 60_000 }) {
  if (force) return true;
  if (recording) return false;
  return now - last >= gapMs;
}

function installedWatcher({ lookup, onChange, gapMs = 2000, now = () => Date.now() }) {
  let last = null;
  let at = -Infinity;
  return function recheck({ force = false } = {}) {
    if (!force && now() - at < gapMs) return false;
    at = now();
    const ids = JSON.stringify(lookup());
    if (last !== null && ids !== last) {
      last = ids;
      onChange(JSON.parse(ids));
      return true;
    }
    last = ids;
    return false;
  };
}

module.exports = { migrateAssistants, firstChoice, SHOW_CONNECTED, launchProgram, packagesDue, installedWatcher, ASSISTANTS, ASK_AFTER_MS, COLLECTION, QUESTION_MAX, downloadPage, installedAssistants, appPath, routes, askAbout, askQuestion, cleanQuestion, callsQuestion, checkQuestion, askLink };
