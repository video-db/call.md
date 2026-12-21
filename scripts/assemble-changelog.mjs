#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { releasePlan } from './next-version.mjs';
import { assembleChangelog } from './lib/release-version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
try {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--check') || args.length > 1) {
    throw Error('Usage: node scripts/assemble-changelog.mjs [--check]');
  }
  const check = args[0] === '--check';
  const { updated, fragments } = assembleChangelog(root, { check, getSources: () => releasePlan().sources });
  for (const { name, text } of fragments) {
    const words = text.slice(2).split(/\s+/).length;
    if (words > 15) console.warn(name + ' has ' + words + ' words. Shorten the outcome to 15 words or fewer.');
  }
  if (check) {
    console.log(fragments.length
      ? 'Checked ' + fragments.length + ' changelog fragment(s): ' + fragments.map(f => f.name).join(', ')
      : 'No pending changelog fragments.');
  } else {
    console.log(updated
      ? 'Assembled ' + fragments.length + ' changelog fragment(s) into CHANGELOG.md.'
      : 'No pending changelog fragments.');
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
