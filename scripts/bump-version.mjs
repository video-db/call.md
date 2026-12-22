#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { releasePlan } from './next-version.mjs';
import { bump, releaseNotes } from './lib/release-version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
try {
  if (process.argv[2] === '--notes' && process.argv.length <= 4) {
    console.log(releaseNotes(root, process.argv[3]));
  } else if (process.argv.length === 2) {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const branch = git('branch', '--show-current');
    if (!branch || branch === 'main' || git('status', '--porcelain')) {
      throw Error('Prepare the bump on a clean working branch off the release branch');
    }
    const result = releasePlan();
    bump(root, result);
    console.log('Prepared ' + result.next + '. Review the diff before committing.');
  } else {
    throw Error('Usage: node scripts/bump-version.mjs [--notes [X.Y.Z]]');
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
