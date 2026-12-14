// What may be said in public, and the copy of the tree that goes public: every tracked file except
// the folder docs/internal/. The names that must stay out are the team's own list
// (docs/internal/private-names.json), so neither this file nor a test names one of them. The public
// copy has no such list: there the checks that name nothing still run, and the rest is skipped.
//
// By hand: node test/lib-public-copy.mjs <an empty folder>   writes the public copy there.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const INTERNAL = path.join('docs', 'internal');
export const HAS_INTERNAL = fs.existsSync(path.join(ROOT, INTERNAL));
export const NO_INTERNAL = 'docs/internal is not in this copy of the repository: the checks that need the VideoDB team\'s own pages and its list of private names run only where that folder is';

/** The checks that name nothing private, so they run in the public copy too. */
export const PUBLIC_SAFE = [
  /\bPR #\d+/, // an internal pull request
  /\bADR \d{4}\b/, // a decision number
  /\b(?!support@|contact@)[\w.-]+@videodb\.io\b/, // a colleague's address: only the two public ones are named
  /\bdev\.videodb\.io\b/, // a development server: the code names the production servers only
  // Somebody's real home folder. The stand-in people of the tests and the docs are the only ones allowed.
  /[\\/]Users[\\/]+(?!(?:a|x|me|someone|ada|ana|anabel|alex|josé)(?![\p{L}\p{N}_.-]))\p{L}[\p{L}\p{N}_.-]*[\\/]/iu,
];

/**
 * The team's list of private names as regular expressions, or null in the public copy. The folder
 * without its list is a mistake, not a public copy: that throws.
 */
export function privateNames(root = ROOT) {
  if (!fs.existsSync(path.join(root, INTERNAL))) return null;
  const { patterns } = JSON.parse(fs.readFileSync(path.join(root, INTERNAL, 'private-names.json'), 'utf8'));
  if (!Array.isArray(patterns) || !patterns.length) throw new Error('docs/internal/private-names.json lists no pattern');
  return patterns.map((p) => new RegExp(p.source, p.flags || ''));
}

/** The first place a file's text matches one of the patterns ("file:line"), or null. */
export function firstMatch(rel, text, patterns) {
  for (const [i, line] of text.split('\n').entries()) {
    if (patterns.some((pattern) => pattern.test(line))) return `${rel}:${i + 1}`;
  }
  return null;
}

/** The tracked files of this checkout that go public, or null where this is not a git checkout. */
export function publicFiles(root = ROOT) {
  let out;
  try {
    out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
  return out.split('\0').filter((f) => f && !f.startsWith('docs/internal/') && fs.existsSync(path.join(root, f)));
}

/** Writes the public copy into dest: the working tree's tracked files, without docs/internal/. Returns their paths. */
export function exportPublicCopy(dest, root = ROOT) {
  const files = publicFiles(root);
  if (!files) throw new Error('not a git checkout: the public copy is made from the tracked files');
  for (const rel of files) {
    const from = path.join(root, rel);
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (fs.lstatSync(from).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.copyFileSync(from, to);
  }
  return files;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dest = process.argv[2];
  if (!dest || (fs.existsSync(dest) && fs.readdirSync(dest).length)) {
    console.error('Usage: node test/lib-public-copy.mjs <an empty folder>');
    process.exit(2);
  }
  fs.mkdirSync(dest, { recursive: true });
  console.log(`${exportPublicCopy(path.resolve(dest)).length} files written to ${path.resolve(dest)}, without docs/internal/.`);
}
