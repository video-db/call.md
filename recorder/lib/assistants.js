'use strict';

/**
 * Claude and ChatGPT, for the end of sign-in.
 *
 * Call.md cannot add VideoDB inside someone's Claude or ChatGPT account: only
 * they can, from there. What it can do is make that the same trip as signing
 * in. The browser has just signed in to VideoDB for Call.md, so the page at
 * the end of sign-in sends it on to VideoDB's page in the assistant the
 * person uses, where they connect it with that same account.
 *
 * Which assistant: the one whose desktop app is on this computer. Both, or
 * neither: the page offers both and opens nothing by itself.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ASSISTANTS = Object.freeze({
  claude: Object.freeze({ id: 'claude', name: 'Claude', macApps: Object.freeze(['Claude.app']), protocol: 'claude://' }),
  chatgpt: Object.freeze({ id: 'chatgpt', name: 'ChatGPT', macApps: Object.freeze(['ChatGPT.app']), protocol: 'chatgpt://' }),
});

/**
 * Which of the two desktop apps are installed, by id. Any system: the app the
 * system opens its links with (protocolApp, Electron's
 * app.getApplicationNameForProtocol), which finds a Windows Store install too.
 * On a Mac also: an app of that name in /Applications or in the home
 * folder's Applications. Only names are looked up; nothing is opened or read,
 * and nothing leaves the computer.
 */
function installedAssistants({ platform = process.platform, home = os.homedir(), exists = fs.existsSync, protocolApp = null } = {}) {
  const byLink = (a) => {
    try {
      return Boolean(protocolApp && protocolApp(a.protocol));
    } catch {
      return false;
    }
  };
  if (platform !== 'darwin') return Object.values(ASSISTANTS).filter(byLink).map((a) => a.id);
  const folders = ['/Applications', path.join(home, 'Applications')];
  const there = (file) => {
    try {
      return Boolean(exists(file));
    } catch {
      return false;
    }
  };
  return Object.values(ASSISTANTS)
    .filter((a) => byLink(a) || a.macApps.some((app) => folders.some((folder) => there(path.join(folder, app)))))
    .map((a) => a.id);
}

/**
 * What the page at the end of a browser sign-in offers.
 *   links: [{ id, name, label, url }]   VideoDB's page in each assistant, the installed ones first
 *   auto:  the id of the one the page goes on to by itself, or null
 * A build whose servers have no such pages (a team test build) offers nothing.
 */
function afterSignIn({ servers, installed = [] } = {}) {
  const have = new Set(Array.isArray(installed) ? installed : []);
  const links = Object.values(ASSISTANTS)
    .filter((a) => servers && typeof servers[a.id] === 'string' && /^https:\/\//.test(servers[a.id]))
    .map((a) => ({ id: a.id, name: a.name, label: `Connect VideoDB to ${a.name}`, url: servers[a.id] }));
  const found = links.filter((l) => have.has(l.id));
  const auto = found.length === 1 ? found[0].id : null;
  links.sort((a, b) => Number(have.has(b.id)) - Number(have.has(a.id)));
  return { links, auto };
}

/**
 * Ask's two routes, each named: Claude and ChatGPT. A route is set up once the
 * person said so (setup's Done, or Ask's Done after Connect); "opened" means
 * Connect was clicked and not yet confirmed. Call.md cannot see inside either
 * account, so it never says "connected".
 *   saved: settings.assistants ({ claude: 'opened' | 'setup', chatgpt: … })
 *   installed: ids whose desktop app is on this computer
 *   surface: Settings, Ask's Open in ('app' | 'web')
 * Returns [{ id, name, state: 'none' | 'opened' | 'setup', app (installed), opens ('app' | 'web'), where }].
 */
function routes({ saved = {}, installed = [], surface = 'app' } = {}) {
  const have = new Set(Array.isArray(installed) ? installed : []);
  return Object.values(ASSISTANTS).map((a) => {
    const state = saved && (saved[a.id] === 'setup' || saved[a.id] === 'opened') ? saved[a.id] : 'none';
    const app = have.has(a.id);
    // Where Ask opens it: the app when it is installed and Settings, Ask says App; else the web.
    const opens = app && surface !== 'web' ? 'app' : 'web';
    return { id: a.id, name: a.name, state, app, opens, where: opens === 'app' ? `Opens in the ${a.name} app` : `Opens on ${a.id === 'claude' ? 'claude.ai' : 'chatgpt.com'}` };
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

function askQuestion({ live = false, call = null, connectUrl = null } = {}) {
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
  const task = live
    ? 'tell me briefly where the conversation is, what is still open, and two or three good questions I could ask next.'
    : 'give me the decisions, who owns each one, and the next steps, briefly.';
  return [
    "Call.md recorded my call into my VideoDB account. Use only the VideoDB connector, and only read: don't start, stop or change anything. Do these in order; if a check fails, that line is your whole reply.",
    connectorCheck(connectUrl),
    `2. Open ${target}. ${read}`,
    `3. If you can't find it, list my RTStreams and look for this call. If it isn't there either, reply only ${WRONG_ACCOUNT} and stop.`,
    `4. Only when all of that worked: ${task} If one side has no transcript, say so in one line and use the other.`,
  ].join('\n');
}

/**
 * Where Ask opens a route: the desktop app when installed, else the web. The
 * Claude app takes the question in its link (claude://claude.ai/new?q=, as
 * Claude documents). ChatGPT's app has no documented link that carries one,
 * so it opens with the question on the clipboard (copy).
 * Returns { url, web, copy }: web is the fallback when the app cannot open.
 */
function askLink({ id, question, app = false }) {
  const q = encodeURIComponent(question);
  if (id === 'claude') {
    const web = `https://claude.ai/new?q=${q}`;
    return { url: app ? `claude://claude.ai/new?q=${q}` : web, web, copy: null };
  }
  const web = `https://chatgpt.com/?q=${q}`;
  return app ? { url: 'chatgpt://', web, copy: question } : { url: web, web, copy: null };
}

/**
 * Where an assistant's desktop app is on a Mac, or null: Ask opens the app itself there. The ChatGPT app
 * (bundle com.openai.codex since late 2026) answers `codex://` and not `chatgpt://`, so a link alone would
 * fall back to the web while the app is installed.
 */
function appPath({ id, platform = process.platform, home = os.homedir(), exists = fs.existsSync } = {}) {
  const a = ASSISTANTS[id];
  if (!a || platform !== 'darwin') return null;
  for (const folder of ['/Applications', path.join(home, 'Applications')]) {
    for (const app of a.macApps) {
      const file = path.join(folder, app);
      try {
        if (exists(file)) return file;
      } catch {
        // unreadable: try the next place
      }
    }
  }
  return null;
}

/** The question that checks a connection: the connector works, and this chat's account is the one Call.md records into. */
function checkQuestion({ call = null, connectUrl = null } = {}) {
  const c = call || {};
  const collection = safeId(c.collectionId);
  const session = safeId(c.sessionId);
  const proof = session ? `capture session ${session}${collection ? ` in collection ${collection}` : ''}` : `the collection "${COLLECTION}"`;
  return [
    "Only read: don't change anything. Do these in order; if a check fails, that line is your whole reply.",
    connectorCheck(connectUrl),
    `2. Look for ${proof}. If you can't see it, reply only ${WRONG_ACCOUNT}`,
    '3. If you can: reply "VideoDB is connected, with the account Call.md records into." and which VideoDB account you are signed in with.',
  ].join('\n');
}

module.exports = { ASSISTANTS, installedAssistants, appPath, afterSignIn, routes, askQuestion, checkQuestion, askLink };
