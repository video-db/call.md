'use strict';

/**
 * VideoDB in Codex's own setup: Codex and the ChatGPT desktop app read the same list of MCP servers, Codex's
 * config.toml (in CODEX_HOME, else ~/.codex). Call.md looks there for VideoDB's address, to say "Set up in Codex" on
 * ChatGPT's row. It is a fact about the setup, not proof of use, and it says nothing about ChatGPT on the web or about
 * Claude, whose connectors live in Anthropic's cloud.
 *
 * Read only: the file is never written, and a missing, unreadable, oversized or malformed one simply finds nothing.
 */

const fs = require('fs');
const P = require('./paths');
const path = require('path');

const MAX_BYTES = 1024 * 1024; // a config.toml is a few kB; anything this big is not read

/** An address as compared: no trailing slash, the scheme and host in lower case. null for anything that isn't https. */
function normalUrl(value) {
  let u;
  try {
    u = new URL(String(value).trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  return `https://${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
}

/**
 * Whether config.toml text lists the address under mcp_servers: a [mcp_servers.<name>] table (or a key of an
 * [mcp_servers] table) holding it as a quoted string, as its url or among its args (mcp-remote). Only what TOML calls
 * tables and strings is looked at; comments are skipped. Never throws.
 */
function listsServer(text, address) {
  const want = normalUrl(address);
  if (!want || typeof text !== 'string') return false;
  let inServers = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const header = line.match(/^\[\[?\s*([^\]]*?)\s*\]\]?\s*(#.*)?$/);
    if (header) {
      inServers = /^mcp_servers(\s*\.|$)/.test(header[1]);
      continue;
    }
    if (!inServers) continue;
    for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)) {
      const value = m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2];
      if (normalUrl(value) === want) return true;
    }
  }
  return false;
}

/** Where Codex keeps config.toml: CODEX_HOME when set, else ~/.codex. */
function configFile({ env = process.env, home = P.userHome(env) } = {}) {
  const dir = env && typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : path.join(home, '.codex');
  return P.userPath(path.join(dir, 'config.toml'), env);
}

/**
 * 'codex' when Codex's config lists VideoDB's address, else null. stat and read stand in for fs in tests.
 */
function videodbInCodex({ address, env = process.env, home = P.userHome(env), stat = fs.statSync, read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  try {
    const file = configFile({ env, home });
    const s = stat(file);
    if (!s || !s.isFile() || s.size > MAX_BYTES) return null;
    return listsServer(read(file), address) ? 'codex' : null;
  } catch {
    return null;
  }
}

module.exports = { MAX_BYTES, normalUrl, listsServer, configFile, videodbInCodex };
