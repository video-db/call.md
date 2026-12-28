#!/usr/bin/env node
// Builds the disk addon (native/disk) for one target, from the source in this checkout and the
// recipe that recorder/lib/release.json names. Nothing is downloaded, and nothing is ever compiled
// on a person's computer.
//
//   node scripts/build-disk-native.mjs --target <darwin-arm64|darwin-x64|win32-x64|linux-x64> --out <new folder>
//     --inputs <folder>  where a pinned file that is no part of the computer is (Electron's node.lib, for Windows)
//
// Windows and Linux are built by .github/workflows/disk-addon.yml, the Mac's two on the release Mac.
// It refuses to start when a source file, the compiler, the linker, the SDK or a library differs
// from the recipe, or when the recipe has no value for one of them yet. It compiles twice in
// separate folders and stops unless both results are the same, byte for byte. Then the compiler and linker
// list every system header and library they read, and the SHA-256 of that list has to be the recipe's too. So does
// the SHA-256 of the result, before signing. Nothing here ever writes a pin. The output folder gets
// callmd_disk.node, unsigned, and provenance.json. Signing, the final SHA-256 in release.json and the copy in
// native/disk/release/ come after, on the release computers.
//
//   --candidate  Go on where the recipe has no SHA-256 for a tool or library yet, and write down the ones found.
//           Everything the recipe does say still has to match. The result is marked, and is for a review of
//           those values, never for a release. With no value open this is a release build.
//   --dev   Try the source with whatever compiler this computer has. The sources are still checked,
//           the tools are not. The result is marked as a development build and signed ad hoc on a Mac.
//           Never for a release: the final SHA-256 values cannot come from it.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { machineOf } from './lib/disk-package.mjs';
import { checkNeeds } from './lib/disk-runtime.mjs';

const require = createRequire(import.meta.url);
const { TARGETS, diskPin } = require('../recorder/lib/disk-native.js');
const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const NAME = 'callmd_disk.node';

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The recipe release.json names, read only when its SHA-256 is the one pinned there. */
export function readRecipe(root = ROOT, release = JSON.parse(fs.readFileSync(path.join(root, 'recorder', 'lib', 'release.json'), 'utf8'))) {
  const pin = diskPin(release);
  if (!pin) throw new Error('release.json has no usable "disk" entry');
  const file = path.join(root, pin.recipe);
  if (sha256(file) !== pin.recipe_sha256) throw new Error(`${pin.recipe} is not the recipe release.json pins`);
  const recipe = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (recipe.addon_version !== pin.version || recipe.napi !== pin.napi) throw new Error(`${pin.recipe} is for another version`);
  return { recipe, pin };
}

/** The recipe's sources, as shasum writes them ("<sha256>  <file>"): file -> SHA-256. */
export function sourceSums(recipe) {
  return new Map(recipe.sources.map((line) => {
    const [, sum, file] = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line) || [];
    if (!file) throw new Error(`the recipe has an unusable source line: ${line}`);
    return [file, sum];
  }));
}

/** Every source file is there with its pinned bytes, and native/disk/src and vendor hold nothing else. */
export function checkSources(recipe, root = ROOT) {
  const sums = sourceSums(recipe);
  const found = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (e.isFile()) found.push(rel);
      else throw new Error(`${rel} is not a regular file`);
    }
  };
  walk('native/disk/src');
  walk('native/disk/vendor');
  for (const file of found) if (!sums.has(file)) throw new Error(`${file} is not in the recipe`);
  for (const [file, sum] of sums) {
    if (!fs.existsSync(path.join(root, file))) throw new Error(`${file} is missing`);
    if (sha256(path.join(root, file)) !== sum) throw new Error(`${file} differs from the recipe`);
  }
}

/** Where in the recipe a value is still open: every null, by its path. */
export function openPins(value, at = '') {
  if (value === null) return [at];
  if (typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => openPins(v, at ? `${at}.${k}` : k));
}

function run(command, args, { env, cwd } = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', env, cwd, timeout: 120_000, windowsHide: true });
  if (r.error) throw new Error(`${command} could not run: ${r.error.code || r.error.message}`);
  if (r.status !== 0) throw new Error(`${path.basename(command)} failed: ${`${r.stderr}${r.stdout}`.trim().slice(-2000)}`);
  return `${r.stdout}${r.stderr}`;
}

/** The pinned tools, SDK files and libraries, checked on this computer. Throws on the first difference. */
export function checkToolchain(target, { exec = run, digest = sha256, candidate = false, env = process.env } = {}) {
  const open = openPins(target).filter((pin) => !(candidate && /^((tools|inputs)\..+|reads)\.sha256$|^unsigned_sha256$/.test(pin)));
  if (open.length) throw new Error(`the recipe has no verified value for ${open.join(', ')}`);
  if (target.image.runner && env.ImageOS !== target.image.runner) throw new Error(`this is not ${target.image.name}`);
  const found = {};
  const check = (name, { path: file, sha256: want }) => {
    found[name] = digest(file);
    if (want !== null && found[name] !== want) throw new Error(`${name} at ${file} is not the pinned one`);
  };
  for (const [name, tool] of Object.entries(target.tools)) {
    check(name, tool);
    if (tool.version_args && !exec(tool.path, tool.version_args, { env: { ...env, ...target.env } }).includes(tool.version)) throw new Error(`${name} is not version ${tool.version}`);
  }
  for (const [name, input] of Object.entries(target.inputs)) check(name, input);
  return found;
}

/** The newest GLIBC_ version a readelf listing asks for, or an error above the limit. */
export function newestGlibc(text, limit) {
  const parts = (v) => v.split('.').map(Number);
  const newer = (a, b) => parts(a).reduce((d, n, i) => d || n - (parts(b)[i] || 0), 0) || parts(a).length - parts(b).length;
  const found = [...text.matchAll(/GLIBC_(\d+(?:\.\d+)+)/g)].map((m) => m[1]).sort(newer).at(-1);
  if (!found) throw new Error('no GLIBC version is listed');
  if (newer(found, limit) > 0) throw new Error(`the result needs GLIBC_${found}, newer than GLIBC_${limit}`);
  return found;
}

function devTools(key) {
  if (key.startsWith('darwin')) {
    const env = { PATH: '/usr/bin:/bin' };
    return { tools: { clang: { path: run('/usr/bin/xcrun', ['--find', 'clang'], { env }).trim() } }, inputs: {}, sdk: run('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { env }).trim() };
  }
  if (key === 'linux-x64') return { tools: { gcc: { path: '/usr/bin/gcc' } }, inputs: {} };
  throw new Error(`there is no development build for ${key}: use the pinned tools`);
}

/** The files outside the build folder that one listing names. */
const LISTINGS = {
  // cc -M: "x.o: a.c b.h \\"
  make: (text) => text.replaceAll('\\\n', ' ').split(/\s+/).filter((f) => f && !f.endsWith(':')),
  // cl /showIncludes
  cl: (text) => [...text.matchAll(/^Note: including file:\s+(.+?)\s*$/gm)].map((m) => m[1]),
  // link /VERBOSE:LIB
  link: (text) => [...text.matchAll(/^\s*Searching (.+):\s*$/gm)].map((m) => m[1]),
  // ld -t: a path, also as "archive(member)" or "(archive)member"
  ld: (text) => [...text.matchAll(/^\(?(\/[^()\n]+)/gm)].map((m) => m[1].trim()),
};

/**
 * Every system header, library and object the compiler and linker say they read for this addon, sorted, as
 * shasum writes them, and the SHA-256 of that list. Run in a build folder, after the build.
 */
export function filesRead({ target, work, sdk, exec, digest = sha256 }) {
  const { fill, env } = settings({ target, work, sdk });
  const inside = fs.realpathSync.native(work) + path.sep;
  const found = new Set();
  for (const step of target.reads.steps) {
    const files = LISTINGS[step.listing](exec(target.tools[step.tool].path, step.args.map(fill), { env, cwd: work }))
      .map((f) => path.resolve(work, f)).filter((f) => !f.startsWith(work + path.sep) && !f.startsWith(inside)).map((f) => fs.realpathSync.native(f));
    if (!files.length) throw new Error(`${step.tool} listed no files`);
    for (const f of files) found.add(f);
  }
  const files = [...found].sort().map((f) => `${digest(f)}  ${f}`);
  return { sha256: crypto.createHash('sha256').update(`${files.join('\n')}\n`).digest('hex'), files };
}

const settings = ({ target, work, sdk }) => {
  const fill = (text) => text.replaceAll('{work}', work).replaceAll('{sdk}', sdk || '').replaceAll(/\{input:([^}]+)\}/g, (_, name) => target.inputs[name].path);
  return { fill, env: Object.fromEntries(Object.entries(target.env).map(([k, v]) => [k, fill(v)])) };
};

/** One build in its own folder: the recipe's steps, in order, with only the recipe's environment. */
function compile({ target, root, work, sdk, exec }) {
  fs.mkdirSync(work);
  // Every path in the recipe is relative to this folder, so where it is cannot reach the result.
  fs.cpSync(path.join(root, 'native', 'disk'), path.join(work, 'disk'), { recursive: true, filter: (f) => !/[\\/](release|recipes)$/.test(f) });
  const { fill, env } = settings({ target, work, sdk });
  for (const step of target.steps) exec(target.tools[step.tool].path, step.args.map(fill), { env, cwd: work });
  return path.join(work, NAME);
}

/** Two builds in separate folders with the same bytes, or an error. */
export function buildTwice({ key, target, root = ROOT, scratch, sdk = target.sdk, exec = run }) {
  const files = ['one', 'two-elsewhere'].map((name) => compile({ target, root, work: path.join(scratch, name), sdk, exec }));
  const digests = files.map(sha256);
  if (digests[0] !== digests[1]) throw new Error(`the two builds differ (${digests.join(' and ')}): nothing is kept`);
  const machine = machineOf(fs.readFileSync(files[0]));
  if (machine !== key) throw new Error(`the result is built for ${machine || 'an unknown machine'}, not ${key}`);
  return { file: files[0], digests };
}

/**
 * The build is the one the recipe pins (unsigned), on every computer. Windows and Linux ship it as it is, so
 * release.json has to pin the same one; the Mac's pins there are for the signed files. A new compiler or system
 * image that gives other bytes stops here: only a reviewed change of the pin gets past, and nothing here writes one.
 * Returns what is not pinned yet, in plain words, or null. An open unsigned pin only gets here with --candidate.
 */
export function checkPinnedDigest(key, digest, unsigned, pin) {
  if (unsigned !== null && digest !== unsigned) throw new Error(`this build (${digest}) is not the one the recipe pins for ${key} (${unsigned}). A new pin needs a review`);
  const shipped = pin.targets[key].sha256;
  if (shipped === null) return `release.json pins no final ${key} file yet: no release can be built`;
  if (!key.startsWith('darwin') && digest !== shipped) throw new Error(`this build (${digest}) is not the one release.json pins for ${key} (${shipped}). A new pin needs a review`);
  return null;
}

function main(args) {
  const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const key = flag('--target');
  const dev = args.includes('--dev');
  const candidate = args.includes('--candidate') && !dev;
  if (!Object.hasOwn(TARGETS, key || '') || !flag('--out')) throw new Error(`--target (${Object.keys(TARGETS).join(', ')}) and --out <new folder> are needed`);
  const out = path.resolve(flag('--out'));
  if (!path.relative(path.join(ROOT, 'native'), out).startsWith('..')) throw new Error('the output goes outside native/');
  if (fs.existsSync(out)) throw new Error(`${out} is already there`);
  const { recipe, pin } = readRecipe();
  checkSources(recipe);
  let target = recipe.targets[key];
  let found = {};
  const inputs = path.resolve(flag('--inputs') || '.');
  target = { ...target, inputs: Object.fromEntries(Object.entries(target.inputs).map(([name, i]) => [name, { ...i, path: i.path && i.path.replace('{inputs}', inputs) }])) };
  if (dev) target = { ...target, ...devTools(key) };
  else {
    if (target.host !== process.platform) throw new Error(`${key} is built on ${target.host}, not ${process.platform}`);
    found = checkToolchain(target, { candidate });
  }
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'callmd-disk-'));
  try {
    const built = buildTwice({ key, target, scratch });
    checkNeeds(fs.readFileSync(built.file), key, NAME);
    const unpinned = dev ? null : checkPinnedDigest(key, built.digests[0], target.unsigned_sha256, pin);
    const reads = dev ? null : filesRead({ target, work: path.dirname(built.file), sdk: target.sdk, exec: run });
    if (reads && target.reads.sha256 !== null && reads.sha256 !== target.reads.sha256) throw new Error(`the system headers and libraries are not the pinned ones (${reads.sha256}):\n${reads.files.join('\n')}`);
    const inspection = (target.inspect || []).filter((step) => !dev || fs.existsSync(step.path)).map((step) => {
      const text = run(step.path, step.args.map((a) => a.replaceAll('{file}', built.file)));
      const flags = step.ignore_case ? 'im' : 'm';
      if (!new RegExp(step.expect, flags).test(text)) throw new Error(`${path.basename(step.path)} does not show ${step.expect}:\n${text}`);
      if (step.refuse && new RegExp(step.refuse, flags).test(text)) throw new Error(`${path.basename(step.path)} shows ${step.refuse}:\n${text}`);
      const limit = step.max_glibc ? { newest_glibc: newestGlibc(text, step.max_glibc) } : {};
      return { tool: path.basename(step.path), ...limit, text: text.replaceAll(built.file, NAME) };
    });
    fs.mkdirSync(out, { recursive: true });
    const file = path.join(out, NAME);
    fs.copyFileSync(built.file, file);
    if (dev && process.platform === 'darwin') run('/usr/bin/codesign', ['--force', '--sign', '-', file]); // Apple silicon loads no unsigned code
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
    const provenance = {
      development: dev, open_pins: openPins(recipe.targets[key]), target: key, addon_version: pin.version, napi: pin.napi, source_head: head.status === 0 ? head.stdout.trim() : null,
      recipe: pin.recipe, recipe_sha256: pin.recipe_sha256, sources: recipe.sources, image: { ...target.image, os: `${os.version()} ${os.release()}`, version: process.env.ImageVersion || null },
      tools: Object.fromEntries(Object.entries(target.tools).map(([name, t]) => [name, dev ? { version: run(t.path, ['--version']).split('\n')[0] } : { path: t.path, version: t.version_args ? run(t.path, t.version_args, { env: { ...process.env, ...target.env } }).split('\n').find((line) => line.includes(t.version)).trim() : null, sha256: found[name] }])),
      inputs: Object.fromEntries(Object.entries(target.inputs).map(([name, i]) => [name, { path: path.basename(i.path), sha256: found[name] }])),
      reads, raw_builds: built.digests, inspection,
    };
    fs.writeFileSync(path.join(out, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`);
    process.stdout.write(`${dev ? 'Development build, never for a release: ' : provenance.open_pins.length ? 'Candidate for a review of its tools, never for a release: ' : 'Built, unsigned: '}${file}\n  raw sha256 ${built.digests[0]} (twice)\n${unpinned ? `  ${unpinned}\n` : ''}`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`The disk addon was not built: ${error.message}\n`);
    process.exitCode = 1;
  }
}
