#!/usr/bin/env node
// Check the external interface guide against the release tree, even on a merged main checkout.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// Keep the release parsers out of paths that only import preflight helpers.
const require = createRequire(import.meta.url);
const tree = 'https://github.com/video-db/call.md/tree/';

function guidePin(guide) {
  const { marked } = require('marked');
  const { parseFragment } = require('parse5');
  const pins = [];
  function destination(url) {
    if (!url) return;
    const dest = URL.parse(url, 'https://github.com/');
    if (dest && /^(www\.)?github\.com$/i.test(dest.hostname) &&
        /^\/video-db\/call\.md\/tree(?:\/|$)/i.test(dest.pathname)) pins.push(url);
  }
  function anchors(node) {
    if (node.tagName === 'a') destination(node.attrs.find(a => a.name === 'href')?.value);
    for (const child of node.childNodes || []) anchors(child);
  }
  // Markdown resolves reference links, bracketed destinations and optional titles.
  marked.walkTokens(marked.lexer(guide), token => {
    if (token.type === 'link') destination(token.href);
    if (token.type === 'html') anchors(parseFragment(token.text));
  });
  const pin = pins[0]?.slice(tree.length);
  if (pins.length !== 1 || !pins[0].startsWith(tree) || !/^[a-f0-9]{40}$/.test(pin)) {
    throw Error('Expected one Call.md tree link with a full commit SHA in ui-states.md');
  }
  return pin;
}

function runtimeStrings(git, pin) {
  const { parse, tokTypes } = require('acorn');
  const html = require('parse5');
  const strings = new Set();
  function javascript(code, sourceType) {
    // The parser handles regexes, escaped quotes and nested template expressions.
    parse(code, { ecmaVersion: 'latest', sourceType, onToken({ type, value }) {
      if (type === tokTypes.string || type === tokTypes.template) strings.add(value);
    } });
  }
  function visit(node) {
    if (node.tagName === 'style') return;
    if (node.tagName === 'script') {
      for (const child of node.childNodes) javascript(child.value, 'module');
      return;
    }
    if (node.nodeName === '#text') strings.add(node.value);
    for (const { name, value } of node.attrs || []) {
      if (['title', 'alt', 'aria-label', 'aria-description', 'placeholder', 'data-tip'].includes(name)) strings.add(value);
    }
    for (const child of node.childNodes || []) visit(child);
  }

  // Read each complete file from the pin. Only the app and plugin entry points
  // belong here. Build, signing, publishing and test scripts cannot supply copy.
  const files = git('ls-tree', '-r', '--name-only', pin, '--', 'recorder', 'scripts').split('\n');
  const plugin = new Set(['scripts/callmd.mjs', 'scripts/install-runtime.mjs', 'scripts/lib/common.mjs',
    'scripts/mcp-server.mjs', 'scripts/monitor.mjs', 'scripts/session-start.mjs']);
  for (const file of files) {
    if (!plugin.has(file) && !/^recorder\/(?!vendor\/).+\.(js|html)$/.test(file)) continue;
    if (file.split('/').some(part => ['test', 'node_modules', '.dev-data'].includes(part))) continue;
    if (file === 'recorder/lib/review-page/styles.js') continue; // CSS stored in template strings
    const code = git('show', pin + ':' + file);
    if (file.endsWith('.html')) visit(html.parse(code));
    else javascript(code, file.endsWith('.mjs') ? 'module' : 'script');
  }
  return [...strings];
}

export function checkGuide(guide, releaseHead, source) {
  const pin = guidePin(guide);
  if (pin !== releaseHead) throw Error(`ui-states.md pins ${pin}, expected release head ${releaseHead}`);
  const values = source(pin);
  const literals = typeof values === 'string' ? [values] : values;
  const missing = [];
  let count = 0;
  let fence = null;
  for (const [index, line] of guide.split(/\r?\n/).entries()) {
    // Double quotes delimit Mermaid nodes. Quoted UI copy uses curly quotes in charts.
    const marker = /^ {0,3}(`{3,}|~{3,})\s*(.*)$/.exec(line);
    if (marker && !fence && marker[2].trim() === 'mermaid') fence = marker[1];
    else if (marker && fence && marker[1].startsWith(fence) && !marker[2]) fence = null;
    const prose = fence ? line.replaceAll('"', '') : line;
    const quotes = /“([^”]+)”|"([^"]+)"/g;
    for (const match of prose.matchAll(quotes)) {
      const text = match[1] ?? match[2];
      count++;
      if (!literals.some(literal => literal.includes(text))) missing.push(`ui-states.md:${index + 1} missing “${text}”`);
    }
    if (/[“”"]/.test(prose.replace(quotes, ''))) throw Error(`ui-states.md:${index + 1} unmatched quote`);
  }
  if (!count) throw Error('No quoted interface text found in ui-states.md');
  if (missing.length) throw Error(missing.join('\n'));
  return `${count} interface strings checked at ${pin}`;
}

export function checkUiStates({ file = process.env.CALL_MD_UI_STATES, fetch = true, cwd = root } = {}) {
  if (!file) throw Error('Set CALL_MD_UI_STATES to the path of ui-states.md');
  const guide = readFileSync(file, 'utf8');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', maxBuffer: 32 * 1024 * 1024 }).trim();
  const { version } = JSON.parse(readFileSync(resolve(cwd, '.claude-plugin/plugin.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected a stable release version');
  const branch = 'release/' + version;
  const ref = 'refs/remotes/origin/' + branch;
  if (fetch) git('fetch', '-q', 'origin', 'refs/heads/' + branch + ':' + ref);
  const head = git('rev-parse', '--verify', ref + '^{commit}');
  return checkGuide(guide, head, pin => runtimeStrings(git, pin));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(checkUiStates({ fetch: !process.argv.includes('--no-fetch') }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
