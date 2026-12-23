'use strict';

/**
 * Call.md's local MCP server in Codex's own list of MCP servers (config.toml, in CODEX_HOME, else ~/.codex), which
 * the ChatGPT desktop app reads too. The entry starts scripts/mcp-desktop.mjs with the person's own Node.js (the app's
 * Electron can't run it: its RunAsNode fuse is off), and carries Codex's own token (lib/local-mcp.js createTokens).
 *
 * Created on Connect and refreshed only by its owning profile: one [mcp_servers.call-md] table under a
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
const { createHash } = require('node:crypto');
const { execFileSync } = require('child_process');
const P = require('./paths');
const { acquire } = require('./profile-lock');
const { privateReplace } = require('./private-config');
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
const OWNER = /^# Added by Call\.md v2 owner=(standalone|plugin|other):([a-f0-9]{64})$/;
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
  } catch {
    throw new Uncertain('config.toml: invalid document');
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

function lex(text, parsed) {
  // The whole document is parsed by a TOML 1.0 parser first: anything it refuses, Call.md refuses. This lexer only finds
  // where each statement is, so Call.md can change its own bytes and nothing else.
  if (!parsed) parseToml(text);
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
  const marker = plain && head.at > 0 && statements[head.at - 1].kind === 'comment' && statements[head.at - 1].text;
  if (marker !== MARK && !OWNER.test(marker)) return { ours: false };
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
  return { ours: true, marker, start: statements[head.at - 1].start, end: statements[last].end };
}

/** The text of Call.md's entry, in the file's line endings, ending with one. TOML basic strings take JSON's escapes. */
function entryText(node, script, token, eol = '\n', profile = null) {
  const marker = profile ? `# Added by Call.md v2 owner=${profile.kind}:${profile.id}` : MARK;
  const args = profile ? [script, profile.dir, profile.id] : [script];
  return [marker, `[mcp_servers.${NAME}]`, `command = ${JSON.stringify(node)}`, `args = ${JSON.stringify(args)}`,
    `env = { CALL_MD_ASSISTANT_TOKEN = ${JSON.stringify(token)} }`, ''].join(eol);
}

// ------------------------------------------------------------------ files

/** Codex's folder and config.toml, checked: neither may be a link. { dir, file, text, exists, stat? }. */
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
    return { dir, file, text: '', exists: false };
  }
  if (st.isSymbolicLink() || !st.isFile()) throw Object.assign(new Error('config.toml is a link'), { reason: 'link' });
  if (st.size > MAX_BYTES) throw Object.assign(new Error('config.toml is too big'), { reason: 'uncertain' });
  return { dir, file, text: fs.readFileSync(file, 'utf8'), exists: true, stat: st };
}

const eolOf = (text) => (/\r\n/.test(text) ? '\r\n' : '\n');
const fail = (reason) => ({ ok: false, reason });
const reasonOf = (e) => e instanceof Uncertain ? 'uncertain' : ['link', 'changed'].includes(e?.reason) ? e.reason : 'write';

function replace(read, next, env, onPublish) {
  if (Buffer.byteLength(next) > MAX_BYTES) throw new Uncertain('config.toml too large');
  privateReplace(read.file, next, () => {
    const now = readConfig(env);
    if (now.exists !== read.exists || now.text !== read.text ||
        (read.exists && (now.stat.dev !== read.stat.dev || now.stat.ino !== read.stat.ino))) {
      throw Object.assign(new Error('changed'), { reason: 'changed' });
    }
  }, { onPublish });
}

// A marker identifies the intended profile, never the assistant. Verify the
// exact generated bytes as well as the independent record of the last Add.
function cleanupProof(text, entry, profile) {
  return createHash('sha256').update(profile.id).update(text.slice(entry.start, entry.end)).digest('hex');
}

function inspect(text, profile, current, receipt, script, legacyNode) {
  const tree = parseToml(text);
  const entry = findEntry(lex(text, tree), tree);
  if (!entry) return { state: 'none' };
  if (!entry.ours) return { state: 'other' };
  const owner = OWNER.exec(entry.marker);
  if (owner && owner[2] !== profile.id) return { state: 'foreign', kind: owner[1] };
  // After revocation the old credential is gone. Only an exact match with
  // this profile's pre-revocation receipt permits retrying removal.
  if (!current && receipt.cleanup && receipt.cleanup === cleanupProof(text, entry, profile)) return { state: 'cleanup', entry };
  const unknown = { state: 'unverified' };
  const { command, args, env } = tree.mcp_servers[NAME];
  if (!current || env?.CALL_MD_ASSISTANT_TOKEN !== current || typeof command !== 'string' ||
      !Array.isArray(args) || typeof args[0] !== 'string' || typeof receipt.added_final_newline !== 'boolean') return unknown;
  // Legacy entries had no route. A copied key alone cannot identify their
  // owner. Require the original note, default route and both independently located paths.
  if (!owner) {
    if (!profile.legacy || receipt.owner || script !== args[0] || command !== legacyNode()?.file) return unknown;
  } else if (receipt.owner !== profile.id || receipt.command !== command || receipt.script !== args[0]) return unknown;
  const block = text.slice(entry.start, entry.end);
  // The saved label can outlive a change in how the same data folder was opened.
  const saved = owner ? { ...profile, kind: owner[1] } : null;
  if (block !== entryText(command, args[0], current, eolOf(block), saved)) return unknown;
  return { state: 'owned', entry, saved };
}

function createConnection({ data, kind, script, note, tokens, enabled, save, revokeGrant, env = process.env, node = findNode }) {
  const dir = P.realFolder(data);
  const profile = { dir, kind, id: P.profileId(dir), legacy: kind === 'standalone' && dir === P.realFolder(P.standaloneDataDir(env)) };
  // Avoid spawning Node on every state poll. Mutations always probe afresh.
  let statusNode;
  function legacyStatusNode() {
    if (statusNode === undefined) statusNode = node();
    return statusNode;
  }
  function proof(read, current, receipt, legacyNode) {
    // The same key under multiple assistants cannot identify a client.
    if (current && tokens.current('claude') === current) return { state: 'unverified' };
    return inspect(read.text, profile, current, receipt, script, legacyNode);
  }

  function status() {
    try {
      const current = tokens.current('codex');
      const result = proof(readConfig(env), current, note.read(), legacyStatusNode);
      const owned = result.state === 'owned';
      const cleanup = result.state === 'cleanup';
      const status = { added: owned && enabled(), canTurnOff: owned || cleanup, state: result.state };
      if (result.state === 'foreign') status.owner = result.kind === kind ? 'other' : result.kind;
      if (result.state === 'unverified') status.owner = 'other';
      return status;
    } catch {
      return { added: false, canTurnOff: false, state: 'other' };
    }
  }

  function update(action, program) {
    const read = readConfig(env);
    const wasEnabled = enabled();
    let current;
    try {
      current = tokens.current('codex');
    } catch {
      return fail('credential');
    }
    const receipt = note.read();
    const { state, entry, saved, kind: otherKind } = proof(read, current, receipt, action === 'off' ? node : () => program);
    if (action === 'refresh' && (!wasEnabled || state !== 'owned')) return { ok: true, skipped: true };
    if (action === 'off') {
      if (state === 'owned') note.write({ ...receipt, cleanup: cleanupProof(read.text, entry, profile) });
      revokeGrant();
      tokens.revoke('codex');
      const saved = save(false);
      if (entry) {
        let before = read.text.slice(0, entry.start);
        const after = read.text.slice(entry.end);
        if (receipt.added_final_newline && !after) before = before.replace(/\r?\n$/, '');
        try {
          replace(read, before + after, env);
          note.write({});
        } catch {
          return fail('cleanup');
        }
      } else if (state !== 'none') return fail('other');
      return saved ? { ok: true } : fail('settings');
    }
    if (state === 'cleanup') return fail('cleanup');
    if (state === 'foreign') return { ...fail(state), kind: otherKind === kind ? 'other' : otherKind };
    if (!entry && state !== 'none') return fail(state);
    if (!program?.file) return fail('node');
    if (!entry && current && current === tokens.current('claude')) return fail('unverified');

    const eol = eolOf(read.text);
    const needs = entry ? receipt.added_final_newline : Boolean(read.text && !read.text.endsWith('\n'));
    const before = entry ? read.text.slice(0, entry.start) : read.text + (needs ? eol : '');
    const after = entry ? read.text.slice(entry.end) : '';
    let committed = false, noted = false, published, next;
    try {
      const key = current || tokens.issue('codex');
      next = before + entryText(program.file, script, key, eol, saved || profile) + after;
      if (next !== read.text) {
        replace(read, next, env, (stat) => { published = stat; });
        note.write({ added_final_newline: needs, owner: profile.id, command: program.file, script });
        noted = true;
      }
      if (action === 'add' && !save(true)) return fail('settings');
      committed = true;
      return { ok: true };
    } finally {
      if (!committed) {
        try {
          if (published) replace({ ...read, text: next, exists: true, stat: published }, read.text, env);
          if (noted) note.write(receipt);
        } finally {
          if (!current) tokens.revoke('codex');
        }
      }
    }
  }

  function change(action) {
    if (!['add', 'off', 'refresh'].includes(action)) return fail('other');
    try {
      // Locate Node ahead of Add and refresh. No earlier state
      // check authorizes a write, including a delayed startup refresh.
      const program = action === 'off' ? null : node();
      const folder = path.dirname(configFile({ env }));
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(folder).isDirectory()) return fail('link');
      let release;
      try {
        release = acquire(path.join(folder, '.callmd-entry.lock'));
      } catch {
        return fail('busy');
      }
      if (!release) return fail('busy');
      try {
        return update(action, program);
      } finally {
        release();
      }
    } catch (error) {
      return fail(reasonOf(error));
    }
  }
  return { status, change };
}

function memoryNote() {
  let v = {};
  return { read: () => v, write: (x) => (v = x || {}) };
}

module.exports = { NAME, MARK, useRuntime, nodeOk, findNode, lex, parseToml, serverInTree, findEntry, entryText, createConnection, memoryNote };
