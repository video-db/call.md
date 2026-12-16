#!/usr/bin/env node
// Check the external interface guide against the release tree, even on a merged main checkout.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const normalize = text => text.replaceAll('&amp;', '&').replaceAll('&#39;', "'").replaceAll("\\'", "'").replaceAll('\\"', '"');

export function checkGuide(guide, releaseHead, source) {
  const pins = [...guide.matchAll(/https:\/\/github\.com\/video-db\/call\.md\/tree\/([a-f0-9]{40})\)/g)];
  if (pins.length !== 1) throw Error('Expected one Call.md tree link with a full commit SHA in ui-states.md');
  const pin = pins[0][1];
  if (pin !== releaseHead) throw Error(`ui-states.md pins ${pin}, expected release head ${releaseHead}`);
  const code = normalize(source(pin));
  const missing = [];
  let count = 0;
  let mermaid = false;
  for (const [index, line] of guide.split(/\r?\n/).entries()) {
    // Double quotes delimit Mermaid nodes. Quoted UI copy uses curly quotes in charts.
    if (line.startsWith('```')) mermaid = line.trim() === '```mermaid';
    const prose = mermaid ? line.replaceAll('"', '') : line;
    const quotes = /“([^”]+)”|"([^"]+)"/g;
    for (const match of prose.matchAll(quotes)) {
      const text = match[1] ?? match[2];
      count++;
      if (!code.includes(normalize(text))) missing.push(`ui-states.md:${index + 1} missing “${text}”`);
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
  // Read committed runtime code only. A fixture, a local edit or the guide itself cannot satisfy a quote.
  return checkGuide(guide, head, pin => git('grep', '-Ih', '-e', '.', pin, '--',
    'recorder/*.js', 'recorder/*.html', 'scripts/*.mjs', ':!recorder/test/**', ':!recorder/vendor/**', ':!scripts/check-ui-states.mjs')
    .split('\n').filter(line => !/^\s*(?:\/\/|\/\*|\*|<!--)/.test(line)).join('\n'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(checkUiStates({ fetch: !process.argv.includes('--no-fetch') }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
