#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nextVersion } from './next-version.mjs';
import { bump, readRelease, releaseNotes } from './lib/release-version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
try {
  if (process.argv.length === 3 && process.argv[2] === '--notes') {
    const { plugin, changelog } = readRelease(root);
    console.log(releaseNotes(changelog, plugin.version));
  } else if (process.argv.length === 2) {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const branch = git('branch', '--show-current');
    if (!branch || branch === 'main' || git('status', '--porcelain')) {
      throw Error('Prepare the bump on a clean working branch off the release branch');
    }
    const result = nextVersion();
    bump(root, result);
    console.log('Prepared ' + result.next + '. Review the diff before committing.');
  } else {
    throw Error('Usage: node scripts/bump-version.mjs [--notes]');
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
