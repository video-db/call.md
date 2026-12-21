#!/usr/bin/env node
// Builds Call.md's desktop extension for Claude Desktop (an MCPB file: a zip with manifest.json at its root) from
// build/mcpb/manifest.json and the local MCP pilot's server (scripts/mcp-desktop.mjs), with only the files that
// server loads. No dependencies: Claude Desktop runs it with its own Node.js.
//
// Not part of a release yet: no release build calls this, and the file is not signed. It is for trying the pilot
// with a development build (settings.local_mcp on).
//
// Usage: node scripts/build-mcpb.mjs [--out <folder>]      (default: dist/)

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { zip } = require('../recorder/lib/diagnostics.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST = path.join(ROOT, 'build', 'mcpb', 'manifest.json');

/** What goes in, under server/: the server, the protocol code it shares, and what those two read. */
export const SERVER_FILES = ['scripts/mcp-desktop.mjs', 'scripts/mcp-server.mjs', 'recorder/lib/paths.js', 'recorder/lib/release.json', '.claude-plugin/plugin.json'];

export function mcpbName(version) {
  return `call-md-${version}.mcpb`;
}

/** The extension's files, { name: Buffer }, with the manifest's version set to the plugin's. */
export function mcpbFiles(root = ROOT) {
  const version = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version;
  const manifest = { ...JSON.parse(fs.readFileSync(path.join(root, 'build', 'mcpb', 'manifest.json'), 'utf8')), version };
  const files = { 'manifest.json': Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) };
  files['icon.png'] = fs.readFileSync(path.join(root, '.claude-plugin', 'icon.png'));
  files.LICENSE = fs.readFileSync(path.join(root, 'LICENSE'));
  for (const file of SERVER_FILES) files[`server/${file}`] = fs.readFileSync(path.join(root, file));
  return { version, files };
}

function main(argv) {
  const at = argv.indexOf('--out');
  const out = path.resolve(at >= 0 && argv[at + 1] ? argv[at + 1] : path.join(ROOT, 'dist'));
  const { version, files } = mcpbFiles();
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, mcpbName(version));
  fs.writeFileSync(file, zip(files));
  process.stdout.write(`${file}\n`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
