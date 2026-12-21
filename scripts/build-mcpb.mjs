#!/usr/bin/env node
// Builds Call.md's desktop extension for Claude Desktop (an MCPB file: a zip with manifest.json at its root) from
// build/mcpb/manifest.json and the local MCP server (scripts/mcp-desktop.mjs), with only the files that server
// loads. No dependencies: Claude Desktop runs it with its own Node.js.
//
// Every release build puts one in the app (assemble() in scripts/build-standalone.mjs: plugin/extension/), where
// Connect's Add opens it, and says whether it is signed. 2.2.0 ships it unsigned: leave CALL_MD_MCPB_CERT and
// CALL_MD_MCPB_KEY unset, and Claude Desktop installs it as an unsigned private extension. The signing path stays for
// later: with both set to PEM files outside the repository (a signing certificate of its own, never an export of the
// Apple Developer ID key), the file is signed and checked with the MCPB command line.
//
// Usage: node scripts/build-mcpb.mjs [--out <folder>]      (default: dist/)

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { zip } = require('../recorder/lib/diagnostics.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST = path.join(ROOT, 'build', 'mcpb', 'manifest.json');
/** Where the extension is inside the app's plugin folder, for main.js. */
export const MCPB_IN_APP = path.join('extension', 'call-md.mcpb');
/** The MCPB command line that signs, pinned. */
export const MCPB_CLI = '@anthropic-ai/mcpb@2.1.2';

/** What goes in, under server/: the server, the protocol code it shares, and what those two read. */
export const SERVER_FILES = ['scripts/mcp-desktop.mjs', 'scripts/mcp-server.mjs', 'recorder/lib/paths.js', 'recorder/lib/release.json', '.claude-plugin/plugin.json'];

export function mcpbName(version) {
  return `call-md-${version}.mcpb`;
}

/**
 * The extension's files, { name: Buffer }, with the manifest's version set (the plugin's unless given). root: where
 * the server's files come from (an assembled app's plugin folder, too); the manifest and icon are always this
 * repository's build/ folder, as the app icon is.
 */
export function mcpbFiles(root = ROOT, { version } = {}) {
  const v = version || JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version;
  const manifest = { ...JSON.parse(fs.readFileSync(MANIFEST, 'utf8')), version: v };
  const files = { 'manifest.json': Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) };
  files['icon.png'] = fs.readFileSync(path.join(ROOT, 'build', 'icon-512.png'));
  files.LICENSE = fs.readFileSync(path.join(root, 'LICENSE'));
  for (const file of SERVER_FILES) files[`server/${file}`] = fs.readFileSync(path.join(root, file));
  return { version: v, files };
}

/**
 * The PEM files to sign with, from the environment, or null. Both or neither. A problem names the variable only, never
 * its value: a key pasted in place of its path must not reach a log.
 */
export function signingFiles(env = process.env) {
  const value = (name) => (typeof env[name] === 'string' ? env[name].trim() : '');
  const files = { cert: value('CALL_MD_MCPB_CERT'), key: value('CALL_MD_MCPB_KEY') };
  if (!files.cert && !files.key) return null;
  if (!files.cert || !files.key) throw new Error('Set both CALL_MD_MCPB_CERT and CALL_MD_MCPB_KEY to sign the extension, or neither.');
  for (const [field, name] of [['cert', 'CALL_MD_MCPB_CERT'], ['key', 'CALL_MD_MCPB_KEY']]) {
    const f = files[field];
    let isFile = false;
    try {
      isFile = !/[\r\n]/.test(f) && fs.statSync(f).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) throw new Error(`${name} must be the path of a PEM file.`);
    if (path.resolve(f).startsWith(`${ROOT}${path.sep}`)) throw new Error(`${name} names a file inside the repository; keep signing files outside it.`);
  }
  return files;
}

/**
 * Writes the extension to file. Signed and verified when signingFiles() names a certificate; run is the command
 * runner (tests replace it). Returns { file, signed }.
 */
export function writeMcpb(file, { root = ROOT, version, env = process.env, run = spawnSync } = {}) {
  const { files } = mcpbFiles(root, { version });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zip(files));
  const signing = signingFiles(env);
  if (!signing) return { file, signed: false };
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  for (const args of [['sign', file, '--cert', signing.cert, '--key', signing.key], ['verify', file]]) {
    // The signer's own output stays here: it can repeat paths or key details.
    const r = run(npx, ['--yes', MCPB_CLI, ...args], { encoding: 'utf8', stdio: 'pipe' });
    if (r.status !== 0) throw new Error(`mcpb ${args[0]} failed (${r.status === null ? `stopped by ${r.signal || 'a signal'}` : `exit status ${r.status}`}).`);
  }
  return { file, signed: true };
}

/** The build's line about the extension: writeMcpb's answer. */
export function extensionLine({ signed } = {}) {
  return signed ? 'Claude Desktop extension: signed with CALL_MD_MCPB_CERT.' : 'Claude Desktop extension: unsigned.';
}

function main(argv) {
  const at = argv.indexOf('--out');
  const out = path.resolve(at >= 0 && argv[at + 1] ? argv[at + 1] : path.join(ROOT, 'dist'));
  const { version } = mcpbFiles();
  const { file, signed } = writeMcpb(path.join(out, mcpbName(version)));
  process.stdout.write(`${file}\n${extensionLine({ signed })}\n`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
