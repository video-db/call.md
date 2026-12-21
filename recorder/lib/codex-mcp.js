'use strict';

/**
 * Call.md's local MCP server in Codex's own list of MCP servers (config.toml, in CODEX_HOME, else ~/.codex), which
 * the ChatGPT desktop app reads too. The entry starts scripts/mcp-desktop.mjs with the person's own Node.js: the app's
 * Electron can't run it (its RunAsNode fuse is off), so without Node.js 22.12 or newer nothing is written.
 *
 * Written only on the person's click (Connect, a later change), and only Call.md's own entry: one
 * [mcp_servers.call-md] table under a marker line. Everything else in the file is kept byte for byte. A table of that
 * name without the marker is someone else's and is left alone. The file is written to a temporary file beside it and
 * renamed into place; a config.toml that is a link, unreadable or oversized is never written.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const P = require('./paths');
const { searchFolders } = require('./agent-programs');
const { configFile, MAX_BYTES } = require('./codex-config');

const NAME = 'call-md';
const MARK = '# Added by Call.md: remove from Call.md › Connect';
const MIN_NODE = [22, 12, 0];
const HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"call-md"|'call-md'|call-md)\s*(\.[^\]]*)?\]\s*(#.*)?$/;
const ANY_HEADER = /^\s*\[/;

/** Whether a version text ("v22.12.0") is 22.12 or newer. */
function nodeOk(version) {
  const m = String(version || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  const v = m.slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (v[i] !== MIN_NODE[i]) return v[i] > MIN_NODE[i];
  return true;
}

/**
 * The person's Node.js 22.12 or newer: { file, version } or null. Looked for where agent-programs.js looks for Codex
 * (the PATH, then the usual install folders); each candidate is asked its version, nothing else.
 */
function findNode({ platform = process.platform, env = process.env, exists = fs.existsSync, version = (file) => execFileSync(file, ['--version'], { encoding: 'utf8', timeout: 3000, windowsHide: true }) } = {}) {
  const seen = new Set();
  for (const dir of searchFolders({ platform, env })) {
    const file = path.join(dir, platform === 'win32' ? 'node.exe' : 'node');
    if (seen.has(file)) continue;
    seen.add(file);
    try {
      if (!exists(file)) continue;
      const v = String(version(file)).trim();
      if (nodeOk(v)) return { file, version: v.replace(/^v/, '') };
    } catch {
      // not runnable: the next
    }
  }
  return null;
}

/** The text of Call.md's entry. TOML basic strings take JSON's escapes, so a Windows path stays exact. */
function entryText(node, script) {
  return [MARK, `[mcp_servers.${NAME}]`, `command = ${JSON.stringify(node)}`, `args = [${JSON.stringify(script)}]`, ''].join('\n');
}

/** Where Call.md's entry is in the lines: { start, end, ours } (end exclusive), or null. */
function findEntry(lines) {
  const at = lines.findIndex((l) => HEADER.test(l) && !HEADER.exec(l)[1]);
  if (at < 0) return lines.some((l) => HEADER.test(l)) ? { start: -1, end: -1, ours: false } : null;
  let prev = at - 1;
  while (prev >= 0 && !lines[prev].trim()) prev--;
  const ours = prev >= 0 && lines[prev].trim() === MARK;
  let end = at + 1;
  while (end < lines.length && !(ANY_HEADER.test(lines[end]) && !(HEADER.test(lines[end]) && HEADER.exec(lines[end])[1]))) end++;
  // Blank lines and comments just before the next table belong to it.
  while (end > at + 1 && (!lines[end - 1].trim() || lines[end - 1].trim().startsWith('#'))) end--;
  return { start: ours ? prev : at, end, ours };
}

/** config.toml's text ('' when there is none), or throws when it must not be written. */
function readConfig(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
  if (!st.isFile()) throw new Error('config.toml is not a plain file');
  if (st.size > MAX_BYTES) throw new Error('config.toml is too big');
  return fs.readFileSync(file, 'utf8');
}

function writeConfig(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.config.toml.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** 'none', 'added' (Call.md's entry, for this script and a Node.js) or 'other' (that name, not Call.md's). */
function entryState({ env = process.env } = {}) {
  try {
    const e = findEntry(readConfig(configFile({ env })).split(/\r?\n/));
    return !e ? 'none' : e.ours ? 'added' : 'other';
  } catch {
    return 'none';
  }
}

/**
 * Adds (or brings up to date) Call.md's entry. script: the app's scripts/mcp-desktop.mjs. node: findNode()'s answer.
 * Returns { ok, reason? } with reason 'node' (no Node.js 22.12), 'other' (that name is someone else's) or 'write'.
 */
function addEntry({ script, node, env = process.env } = {}) {
  if (!node || !node.file) return { ok: false, reason: 'node' };
  try {
    const file = configFile({ env });
    const text = readConfig(file);
    const eol = /\r\n/.test(text) ? '\r\n' : '\n';
    const lines = text ? text.split(/\r?\n/) : [];
    const e = findEntry(lines);
    if (e && !e.ours) return { ok: false, reason: 'other' };
    const block = entryText(node.file, script).split('\n').slice(0, -1); // its lines, without the final newline
    let next;
    if (e) next = [...lines.slice(0, e.start), ...block, ...lines.slice(e.end)];
    else {
      const body = lines.length && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
      next = [...body, ...(body.length ? [''] : []), ...block, ''];
    }
    const out = next.join(eol);
    if (out !== text) writeConfig(file, out);
    return { ok: true };
  } catch {
    return { ok: false, reason: 'write' };
  }
}

/** Removes Call.md's entry, and only it. { ok, reason? }. */
function removeEntry({ env = process.env } = {}) {
  try {
    const file = configFile({ env });
    const text = readConfig(file);
    const lines = text.split(/\r?\n/);
    const e = findEntry(lines);
    if (!e) return { ok: true };
    if (!e.ours) return { ok: false, reason: 'other' };
    const eol = /\r\n/.test(text) ? '\r\n' : '\n';
    let { start, end } = e;
    while (start > 0 && !lines[start - 1].trim() && end < lines.length && !lines[end].trim()) start--; // one gap, not two
    writeConfig(file, [...lines.slice(0, start), ...lines.slice(end)].join(eol));
    return { ok: true };
  } catch {
    return { ok: false, reason: 'write' };
  }
}

module.exports = { NAME, MARK, nodeOk, findNode, entryText, findEntry, entryState, addEntry, removeEntry };
