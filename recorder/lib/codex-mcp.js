'use strict';

/**
 * Call.md's local MCP server in Codex's own list of MCP servers (config.toml, in CODEX_HOME, else ~/.codex), which
 * the ChatGPT desktop app reads too. The entry starts scripts/mcp-desktop.mjs with the person's own Node.js (the app's
 * Electron can't run it: its RunAsNode fuse is off), and carries Codex's own token (lib/local-mcp.js createTokens).
 *
 * Written only on the person's click on Connect, and only Call.md's own entry: one [mcp_servers.call-md] table under a
 * marker line, with command, args and env. The file is read with a TOML lexer (strings of every kind, arrays, inline
 * tables, comments), so its tables and keys are found exactly. Anything uncertain is refused with a reason, never
 * guessed: a file that doesn't lex, a call-md server defined any other way (quoted or dotted keys, an inline table, a
 * subtable), or Call.md's table holding anything it didn't write. Every byte Call.md didn't write stays as it was,
 * line endings included; a final newline it had to add is remembered (note) and taken out again with the entry. A
 * config.toml or Codex folder that is a link is never written, and a file that changed while Call.md was writing is
 * left as the other writer made it.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const P = require('./paths');
const { searchFolders } = require('./agent-programs');
const { configFile, MAX_BYTES } = require('./codex-config');
const { createRequire } = require('module');

/**
 * The TOML parser, loaded the first time a config is read, never at startup: in a built app it is in the runtime folder
 * (beside the plugin, as the VideoDB SDK is), so useRuntime(dir) points here; a development checkout finds it in its own
 * node_modules. When it can't be loaded, every change is refused ("Couldn't change Codex's settings.") and nothing breaks.
 */
let runtimeDir = null;
let parser = null;
function useRuntime(dir) {
  runtimeDir = typeof dir === 'string' && dir ? dir : null;
  parser = null;
}
function tomlParser() {
  if (parser) return parser;
  const tries = [runtimeDir && (() => createRequire(path.join(runtimeDir, 'package.json'))('smol-toml')), () => require('smol-toml')];
  for (const load of tries) {
    if (!load) continue;
    try {
      parser = load();
      return parser;
    } catch {
      // not there: the next place
    }
  }
  throw new Uncertain('the TOML parser is not available');
}

const NAME = 'call-md';
const MARK = '# Added by Call.md: remove from Call.md › Connect';
const MIN_NODE = [22, 12, 0];
const OWN_KEYS = Object.freeze(['command', 'args', 'env']);

class Uncertain extends Error {}

/**
 * Whether a date is on the calendar (2026-02-29 is not). The TOML parser checks a date's form; this checks its day.
 */
function realDate(y, m, d) {
  return m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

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

// ------------------------------------------------------------------ TOML

/**
 * The statements of a TOML text, with where each starts and ends (end: after its line ending): headers
 * { kind: 'header', path, array }, key/values { kind: 'kv', table, key }, comments { kind: 'comment', text } and
 * blank lines. Throws Uncertain on anything that isn't TOML as far as this reads it.
 */
/** The document as a TOML 1.0 parser reads it; any parse error (a duplicate table or key included) is Uncertain. */
function parseToml(text) {
  const TOML = tomlParser(); // Uncertain when it can't be loaded: the change is refused
  try {
    return TOML.parse(text);
  } catch (error) {
    throw new Uncertain(`config.toml: ${String((error && error.message) || error).split('\n')[0].slice(0, 120)}`);
  }
}

/**
 * The parsed tree's verdict on Call.md's server: null (none), or whether its env holds Call.md's token and nothing
 * else ({ envOnlyToken }). The lexer's statements still decide which bytes are Call.md's.
 */
function serverInTree(tree) {
  const servers = tree && typeof tree.mcp_servers === 'object' ? tree.mcp_servers : null;
  const server = servers && Object.prototype.hasOwnProperty.call(servers, NAME) ? servers[NAME] : null;
  if (!server) return null;
  const env = server.env;
  const envOnlyToken = env === undefined || (env && typeof env === 'object' && !Array.isArray(env) && Object.keys(env).length === 1 && typeof env.CALL_MD_ASSISTANT_TOKEN === 'string');
  return { envOnlyToken: Boolean(envOnlyToken) };
}

function lex(text) {
  // The whole document is parsed by a TOML 1.0 parser first: anything it refuses, Call.md refuses. This lexer only finds
  // where each statement is, so Call.md can change its own bytes and nothing else.
  parseToml(text);
  let i = 0;
  const n = text.length;
  const out = [];
  const fail = (why) => {
    throw new Uncertain(`config.toml: ${why} at ${i}`);
  };
  const ws = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
  };
  const eol = () => {
    // Optional comment, then the line ending (or the end of the text). Returns the comment's text.
    ws();
    let comment = null;
    if (text[i] === '#') {
      const s = i;
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i++;
      comment = text.slice(s, i);
    }
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
    else if (text[i] === '\n') i += 1;
    else if (i < n) fail('unexpected text');
    return comment;
  };
  const basic = () => {
    // "..." with escapes; returns the value.
    i++;
    let v = '';
    while (i < n && text[i] !== '"') {
      if (text[i] === '\n' || text[i] === '\r') fail('newline in a string');
      if (text[i] === '\\') {
        const c = text[i + 1];
        const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
        if (c in simple) { v += simple[c]; i += 2; continue; }
        const len = c === 'u' ? 4 : c === 'U' ? 8 : 0;
        if (!len || !/^[0-9a-fA-F]+$/.test(text.slice(i + 2, i + 2 + len)) || text.slice(i + 2, i + 2 + len).length !== len) fail('bad escape');
        v += String.fromCodePoint(parseInt(text.slice(i + 2, i + 2 + len), 16));
        i += 2 + len;
        continue;
      }
      v += text[i++];
    }
    if (text[i] !== '"') fail('unterminated string');
    i++;
    return v;
  };
  const literal = () => {
    i++;
    const s = i;
    while (i < n && text[i] !== "'") {
      if (text[i] === '\n' || text[i] === '\r') fail('newline in a string');
      i++;
    }
    if (text[i] !== "'") fail('unterminated string');
    return text.slice(s, i++);
  };
  const multiline = (q) => {
    i += 3;
    for (;;) {
      if (i >= n) fail('unterminated multi-line string');
      if (q === '"' && text[i] === '\\') { i += 2; continue; }
      if (text.startsWith(q.repeat(3), i)) {
        i += 3;
        while (text[i] === q && i < n) i++; // up to two quotes may close it
        return;
      }
      i++;
    }
  };
  const keyPart = () => {
    if (text[i] === '"') return basic();
    if (text[i] === "'") return literal();
    const s = i;
    while (i < n && /[A-Za-z0-9_-]/.test(text[i])) i++;
    if (i === s) fail('expected a key');
    return text.slice(s, i);
  };
  const key = () => {
    const parts = [];
    for (;;) {
      ws();
      parts.push(keyPart());
      ws();
      if (text[i] !== '.') return parts;
      i++;
    }
  };
  const skipBlankAndComments = () => {
    // Inside arrays: spaces, line endings and comments.
    for (;;) {
      ws();
      if (text[i] === '#') while (i < n && text[i] !== '\n') i++;
      else if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
      else if (text[i] === '\n') i += 1;
      else return;
    }
  };
  const value = () => {
    if (text.startsWith('"""', i)) return multiline('"');
    if (text.startsWith("'''", i)) return multiline("'");
    if (text[i] === '"') return void basic();
    if (text[i] === "'") return void literal();
    if (text[i] === '[') {
      i++;
      for (;;) {
        skipBlankAndComments();
        if (text[i] === ']') { i++; return undefined; }
        value();
        skipBlankAndComments();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return undefined; }
        fail('bad array');
      }
    }
    if (text[i] === '{') {
      // An inline table: its keys, each once.
      i++;
      ws();
      const keys = [];
      if (text[i] === '}') { i++; return { keys }; }
      for (;;) {
        const k = key();
        const id = k.join('\u0000');
        if (keys.some((x) => x.join('\u0000') === id)) fail('a key defined twice');
        keys.push(k);
        if (text[i] !== '=') fail('expected =');
        i++;
        ws();
        value();
        ws();
        if (text[i] === ',') { i++; ws(); continue; }
        if (text[i] === '}') { i++; return { keys }; }
        fail('bad inline table');
      }
    }
    // Numbers, booleans, dates and times (the TOML parser has already checked them): read to their end, a date and its
    // time joined by a space too, and a date checked against the calendar.
    const s = i;
    while (i < n && !/[\s,\]}#]/.test(text[i])) i++;
    if (/^\d{4}-\d{2}-\d{2}$/.test(text.slice(s, i)) && text[i] === ' ' && /^\d{2}:\d{2}/.test(text.slice(i + 1, i + 6))) {
      i++;
      while (i < n && !/[\s,\]}#]/.test(text[i])) i++;
    }
    const v = text.slice(s, i);
    if (!v) fail('bad value');
    const date = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (date && !realDate(Number(date[1]), Number(date[2]), Number(date[3]))) fail('a date not on the calendar');
    return undefined;
  };
  // The whole file is checked before anything is edited: a table or key defined twice is not TOML.
  let table = [];
  let tableId = '';
  let arrays = 0;
  const tables = new Set();
  const keysSeen = new Set();
  while (i < n) {
    const start = i;
    ws();
    if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] === '\n') || i >= n) {
      eol();
      out.push({ kind: 'blank', start, end: i });
      continue;
    }
    if (text[i] === '#') {
      const comment = eol();
      out.push({ kind: 'comment', text: comment, start, end: i });
      continue;
    }
    if (text[i] === '[') {
      const array = text[i + 1] === '[';
      i += array ? 2 : 1;
      const p = key();
      if (array ? !text.startsWith(']]', i) : text[i] !== ']') fail('bad table header');
      i += array ? 2 : 1;
      eol();
      table = p;
      const id = p.join('\u0000');
      if (array) tableId = `${id}\u0001${arrays++}`;
      else {
        if (tables.has(id) || keysSeen.has(id)) fail('a table defined twice');
        tables.add(id);
        tableId = id;
      }
      out.push({ kind: 'header', path: p, array, start, end: i });
      continue;
    }
    const k = key();
    if (text[i] !== '=') fail('expected =');
    i++;
    ws();
    const v = value();
    eol();
    const full = `${tableId}\u0000${k.join('\u0000')}`.replace(/^\u0000/, '');
    if (keysSeen.has(full) || tables.has(full)) fail('a key defined twice');
    keysSeen.add(full);
    out.push({ kind: 'kv', table, key: k, inline: v && v.keys ? v.keys : null, start, end: i });
  }
  return out;
}

const startsWith = (a, b) => b.every((x, j) => a[j] === x);
const SERVER = ['mcp_servers', NAME];

/**
 * Call.md's entry in the statements: null (none), { ours: true, start, end } (its bytes), or { ours: false } (a
 * call-md server Call.md didn't write). Throws Uncertain when it can't be told.
 */
function findEntry(statements, tree = null) {
  // The parser's tree first: a server whose env holds anything but Call.md's token isn't Call.md's to rewrite.
  const inTree = tree ? serverInTree(tree) : null;
  if (inTree && !inTree.envOnlyToken) return { ours: false };
  const defs = [];
  statements.forEach((s, at) => {
    if (s.kind === 'header') {
      if (s.path[0] === 'mcp_servers' && s.array) throw new Uncertain('config.toml: mcp_servers as an array of tables');
      if (startsWith(s.path, SERVER)) defs.push({ at, s });
    } else if (s.kind === 'kv') {
      const full = [...s.table, ...s.key];
      if (startsWith(full, SERVER)) defs.push({ at, s });
      // mcp_servers = { … } as one inline table: what it holds isn't read, so nothing is written beside it.
      else if (full.length < SERVER.length && startsWith(SERVER, full)) throw new Uncertain('config.toml: mcp_servers as an inline table');
    }
  });
  if (!defs.length) return null;
  const head = defs[0];
  const plain = head.s.kind === 'header' && head.s.path.length === 2 && !head.s.array;
  // The marker: the statement just before the header, blank lines between not allowed (Call.md writes none).
  const marked = plain && head.at > 0 && statements[head.at - 1].kind === 'comment' && statements[head.at - 1].text === MARK;
  if (!marked) return { ours: false };
  // Its body: key/values Call.md writes, up to the next header; nothing else may be in it.
  let end = head.at + 1;
  while (end < statements.length && statements[end].kind !== 'header') end++;
  // Blank lines and comments after its keys belong to what follows; a key after them would be someone else's.
  let last = head.at;
  let trailing = false;
  for (let j = head.at + 1; j < end; j++) {
    const s = statements[j];
    if (s.kind === 'blank' || s.kind === 'comment') {
      trailing = true;
      continue;
    }
    if (trailing || s.kind !== 'kv' || s.key.length !== 1 || !OWN_KEYS.includes(s.key[0])) throw new Uncertain('config.toml: Call.md\'s table holds something it didn\'t write');
    // Its env holds Call.md's token and nothing else: a key someone added there makes it not Call.md's to rewrite.
    if (s.key[0] === 'env' && !(s.inline && s.inline.length === 1 && s.inline[0].length === 1 && s.inline[0][0] === 'CALL_MD_ASSISTANT_TOKEN')) return { ours: false };
    last = j;
  }
  // No other definition anywhere (a subtable, a dotted key elsewhere).
  if (defs.some((d) => d.at < head.at || d.at > last)) return { ours: false };
  return { ours: true, start: statements[head.at - 1].start, end: statements[last].end };
}

/** The text of Call.md's entry, in the file's line endings, ending with one. TOML basic strings take JSON's escapes. */
function entryText(node, script, token, eol = '\n') {
  const lines = [MARK, `[mcp_servers.${NAME}]`, `command = ${JSON.stringify(node)}`, `args = [${JSON.stringify(script)}]`];
  if (token) lines.push(`env = { CALL_MD_ASSISTANT_TOKEN = ${JSON.stringify(token)} }`);
  return lines.map((l) => `${l}${eol}`).join('');
}

// ------------------------------------------------------------------ files

/** Codex's folder and config.toml, checked: neither may be a link. { dir, file, text, mode, exists }. */
function readConfig(env) {
  const file = configFile({ env });
  const dir = path.dirname(file);
  let dst;
  try {
    dst = fs.lstatSync(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (dst && (dst.isSymbolicLink() || !dst.isDirectory())) throw Object.assign(new Error('the Codex folder is a link'), { reason: 'link' });
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { dir, file, text: '', mode: 0o600, exists: false };
  }
  if (st.isSymbolicLink() || !st.isFile()) throw Object.assign(new Error('config.toml is a link'), { reason: 'link' });
  if (st.size > MAX_BYTES) throw Object.assign(new Error('config.toml is too big'), { reason: 'uncertain' });
  return { dir, file, text: fs.readFileSync(file, 'utf8'), mode: st.mode & 0o777, exists: true };
}

/** Writes next in place of what was read, unless the file changed meanwhile (then nothing is written). */
function writeConfig(read, next) {
  fs.mkdirSync(read.dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(read.dir, `.config.toml.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, next, { mode: read.mode, flag: 'wx' });
    fs.chmodSync(tmp, read.mode);
    // Checked again just before it is replaced: another writer's change is never overwritten.
    let now = '';
    let there = false;
    try {
      const st = fs.lstatSync(read.file);
      if (st.isSymbolicLink() || !st.isFile()) throw Object.assign(new Error('config.toml is a link'), { reason: 'link' });
      there = true;
      now = fs.readFileSync(read.file, 'utf8');
    } catch (error) {
      if (error.reason) throw error;
      if (error.code !== 'ENOENT') throw error;
    }
    if (there !== read.exists || now !== read.text) throw Object.assign(new Error('config.toml changed'), { reason: 'changed' });
    fs.renameSync(tmp, read.file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const eolOf = (text) => (/\r\n/.test(text) ? '\r\n' : '\n');
const reasonOf = (error) => (error instanceof Uncertain ? 'uncertain' : error && error.reason ? error.reason : 'write');

/** 'none', 'added' (Call.md's entry) or 'other' (a call-md server Call.md didn't write, or a file it can't read). */
function entryState({ env = process.env } = {}) {
  try {
    const { text } = readConfig(env);
    const e = findEntry(lex(text), parseToml(text));
    return !e ? 'none' : e.ours ? 'added' : 'other';
  } catch {
    return 'other';
  }
}

/**
 * Adds (or brings up to date) Call.md's entry. script: the app's scripts/mcp-desktop.mjs. node: findNode()'s answer.
 * token: Codex's own token. note: { read(), write(v) } where Call.md remembers a final newline it added.
 * Returns { ok, reason? } with reason 'node', 'other', 'uncertain', 'link', 'changed' or 'write'.
 */
function addEntry({ script, node, token, env = process.env, note = memoryNote() } = {}) {
  if (!node || !node.file) return { ok: false, reason: 'node' };
  try {
    const read = readConfig(env);
    const { text } = read;
    const e = findEntry(lex(text), parseToml(text));
    if (e && !e.ours) return { ok: false, reason: 'other' };
    const eol = eolOf(text);
    const block = entryText(node.file, script, token, eol);
    let next;
    if (e) next = text.slice(0, e.start) + block + text.slice(e.end);
    else {
      const needs = text.length > 0 && !/\r?\n$/.test(text);
      next = text + (needs ? eol : '') + block;
      note.write({ added_final_newline: needs });
    }
    if (next !== text) writeConfig(read, next);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: reasonOf(error) };
  }
}

/** Removes Call.md's entry, and only its bytes. { ok, reason? }. */
function removeEntry({ env = process.env, note = memoryNote() } = {}) {
  try {
    const read = readConfig(env);
    const { text } = read;
    const e = findEntry(lex(text), parseToml(text));
    if (!e) return { ok: true };
    if (!e.ours) return { ok: false, reason: 'other' };
    let before = text.slice(0, e.start);
    const after = text.slice(e.end);
    const n = note.read() || {};
    // The final newline Call.md added before its entry, when the entry was the end of the file.
    if (n.added_final_newline && !after && /\r?\n$/.test(before)) before = before.replace(/\r?\n$/, '');
    writeConfig(read, before + after);
    note.write({});
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: reasonOf(error) };
  }
}

function memoryNote() {
  let v = {};
  return { read: () => v, write: (x) => (v = x || {}) };
}

module.exports = { NAME, MARK, useRuntime, nodeOk, findNode, lex, parseToml, serverInTree, findEntry, entryText, entryState, addEntry, removeEntry, memoryNote, Uncertain };
