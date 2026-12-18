#!/usr/bin/env node
// Check the external interface guide against the committed release tree.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// Keep the release parsers out of paths that only import preflight helpers.
const require = createRequire(new URL('../tools/ui-states/package.json', import.meta.url));
const tree = 'https://github.com/video-db/call.md/tree/';

function guidePin(tokens) {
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
  marked.walkTokens(tokens, token => {
    if (token.type === 'link') destination(token.href);
    if (token.type === 'html') anchors(parseFragment(token.text));
  });
  const pin = pins[0]?.slice(tree.length);
  if (pins.length !== 1 || !pins[0].startsWith(tree) || !/^[a-f0-9]{40}$/.test(pin)) {
    throw Error('Expected one Call.md tree link with a full commit SHA in ui-states.md');
  }
  return pin;
}

function mermaidLines(guide, tokens) {
  const { marked } = require('marked');
  const lines = new Set();
  // Marked drops link definitions and strips container prefixes. Locate each block
  // in its parent's source, keeping the line offset through lists and blockquotes.
  function visit(text, blocks, base) {
    let cursor = 0;
    for (const block of blocks) {
      const start = text.indexOf(block.raw, cursor);
      if (start < 0) throw Error('Cannot locate Markdown block in ui-states.md');
      cursor = start + block.raw.length;
      const chart = block.type === 'code' && block.lang === 'mermaid';
      if (!chart && !['list', 'list_item', 'blockquote'].includes(block.type)) continue;
      const first = base + text.slice(0, start).split('\n').length - 1;
      if (chart) {
        // Marked allows EOF to end a fence. Only an unfinished block consumes
        // an extra line when the same token is lexed with text after it.
        if (marked.lexer(block.raw + '\n\nend')[0].text !== block.text) {
          throw Error(`ui-states.md:${first} unclosed Mermaid fence`);
        }
        const last = first + block.raw.trimEnd().split('\n').length - 1;
        for (let line = first + 1; line < last; line++) lines.add(line);
      } else if (block.type === 'list') {
        visit(block.raw, block.items, first);
      } else {
        visit(block.text, block.tokens, first);
      }
    }
  }
  visit(guide, tokens, 1);
  return lines;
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
  // Terminate the last line so even a lone opener can interrupt a paragraph.
  guide = guide.replace(/\r\n?/g, '\n') + '\n';
  const tokens = require('marked').marked.lexer(guide);
  const pin = guidePin(tokens);
  if (pin !== releaseHead) throw Error(`ui-states.md pins ${pin}, expected release head ${releaseHead}`);
  const chartLines = mermaidLines(guide, tokens);
  const values = source(pin);
  const literals = typeof values === 'string' ? [values] : values;
  const missing = [];
  let count = 0;
  for (const [index, line] of guide.split('\n').entries()) {
    // Double quotes delimit Mermaid nodes. Quoted UI copy uses curly quotes in charts.
    const prose = chartLines.has(index + 1) ? line.replaceAll('"', '') : line;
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

export function releaseHead(git, version, fetch) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected a stable release version');
  const branch = 'release/' + version;
  const ref = 'refs/remotes/origin/' + branch;
  if (fetch) git('fetch', '-q', 'origin', 'refs/heads/' + branch + ':' + ref);
  return git('rev-parse', '--verify', ref + '^{commit}');
}

export function checkUiStates({ file = process.env.CALL_MD_UI_STATES, fetch = true, cwd = root } = {}) {
  if (!file) throw Error('Set CALL_MD_UI_STATES to the path of ui-states.md');
  const guide = readFileSync(file, 'utf8');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', maxBuffer: 32 * 1024 * 1024 }).trim();
  const { version } = JSON.parse(readFileSync(resolve(cwd, '.claude-plugin/plugin.json'), 'utf8'));
  const head = releaseHead(git, version, fetch);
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
