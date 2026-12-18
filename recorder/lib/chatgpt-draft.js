'use strict';

const { execFile, spawn } = require('node:child_process');
const { appPath, launchProgram, callsQuestion } = require('./assistants');

// Linux's synchronous Electron lookup runs xdg-mime on the UI thread.
function linuxHandler(run = execFile) {
  return new Promise(resolve => {
    run('xdg-mime', ['query', 'default', 'x-scheme-handler/codex'], { timeout: 1500 }, (error, out) => {
      resolve(!error && /^(?:com\.openai\.)?chatgpt\.desktop$/i.test(out.trim()));
    });
  });
}

function handles(protocolApp, scheme) {
  try {
    return /^ChatGPT(?:\.app|\.exe)?$/i.test(protocolApp(scheme));
  } catch {
    return false;
  }
}

function copyDraft(clipboard, connectUrl) {
  const question = callsQuestion({ connectUrl });
  try {
    clipboard.writeText(question);
    return clipboard.readText().replace(/\r\n/g, '\n') === question ? 'copied' : 'failed';
  } catch {
    return 'failed';
  }
}

// Only generic history can enter a desktop URI. Never accept call data or user text here.
async function openDraft({ desktop, connectUrl, shell, clipboard, protocolApp, platform = process.platform,
  findApp = appPath, lookupLinux = linuxHandler, start = spawn, current = () => true }) {
  const encoded = encodeURIComponent(callsQuestion({ connectUrl }));
  const native = `codex://new?prompt=${encoded}`;
  const web = `https://chatgpt.com/?q=${encoded}`;
  const fits = url => platform !== 'win32' || url.length <= 2081;
  const copy = () => current() ? copyDraft(clipboard, connectUrl) : null;

  if (desktop) {
    try {
      const registered = platform === 'linux' ? await lookupLinux() : handles(protocolApp, 'codex://');
      if (!current()) return null;
      if (registered && fits(native)) {
        await shell.openExternal(native);
        return 'app';
      }
      // A package or program alone cannot tell us who owns codex://.
      if (registered) {
        await shell.openExternal('codex://threads/new');
        return copy();
      }
      const file = findApp({ id: 'chatgpt', platform });
      if (platform === 'darwin' && file) {
        if (!await shell.openPath(file)) return copy();
      } else if (platform === 'linux' && file) {
        const launched = await new Promise(resolve => {
          const child = launchProgram(file, { spawn: start, onFail: () => resolve(false) });
          child?.once('spawn', () => resolve(true));
        });
        if (launched) return copy();
      } else if (platform !== 'linux' && handles(protocolApp, 'chatgpt://')) {
        await shell.openExternal('chatgpt://');
        return copy();
      }
    } catch {
      // A rejected launch falls through to the browser once. Never log a URL from an OS error.
    }
  }
  if (!current()) return null;
  try {
    await shell.openExternal(fits(web) ? web : 'https://chatgpt.com/');
    if (fits(web)) return 'web';
  } catch {
    // With no browser, the prompt can still be pasted manually.
  }
  return copy();
}

module.exports = { openDraft, copyDraft, linuxHandler };
