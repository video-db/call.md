'use strict';

// Run by probeAddon (disk-runtime.mjs) in a process of its own, plain Node or an Electron utility
// process: loads the addon from a runtime folder as the app does, and uses every operation in an empty
// folder. Prints one JSON answer. A refusal shows up as a missing step, never as a pass.
//   node disk-probe.cjs <runtime folder> <release.json> <empty folder>

const fs = require('node:fs');
const path = require('node:path');
const { load, operations } = require('../../recorder/lib/disk-native.js');

const [runtimeDir, releaseFile, work] = process.argv.slice(-3);
const { native, reason, digest, disk } = load({ runtimeDir, release: JSON.parse(fs.readFileSync(releaseFile, 'utf8')) });
const answer = { native, reason, digest, platform: process.platform, arch: process.arch, operations: operations(), steps: [] };

const at = (name) => path.join(work, name);
const id = (file) => {
  const { dev, ino } = fs.lstatSync(file, { bigint: true });
  return { dev, ino };
};
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const refused = (code, call) => {
  try {
    call();
  } catch (e) {
    return e.code === code;
  }
  return false;
};
const step = (name, call) => {
  if (call() !== true) throw new Error(name);
  answer.steps.push(name);
};

function moves() {
  step('volume', () => disk.verifyVolume(work) === undefined);
  const file = (name, text) => {
    fs.writeFileSync(at(name), text, { flag: 'wx' });
    return id(at(name));
  };
  const folder = (name, inside) => {
    fs.mkdirSync(at(name));
    if (inside) fs.writeFileSync(path.join(at(name), 'inside'), inside);
    return id(at(name));
  };
  const a = file('a', 'first é');
  step('move-file', () => disk.moveExclusive(at('a'), at('b ü'), a) === undefined && !fs.existsSync(at('a')) && same(id(at('b ü')), a) && fs.readFileSync(at('b ü'), 'utf8') === 'first é');
  const f = folder('folder', 'kept');
  step('move-folder', () => disk.moveExclusive(at('folder'), at('moved'), f) === undefined && !fs.existsSync(at('folder')) && same(id(at('moved')), f) && fs.readFileSync(path.join(at('moved'), 'inside'), 'utf8') === 'kept');
  const c = file('c', 'second');
  step('keep-file', () => refused('EEXIST', () => disk.moveExclusive(at('c'), at('b ü'), c)) && same(id(at('c')), c) && fs.readFileSync(at('b ü'), 'utf8') === 'first é');
  const g = folder('other', 'other');
  step('keep-folder', () => refused('EEXIST', () => disk.moveExclusive(at('other'), at('moved'), g)) && same(id(at('other')), g) && fs.readFileSync(path.join(at('moved'), 'inside'), 'utf8') === 'kept');
  const empty = folder('empty');
  step('keep-empty-folder', () => refused('EEXIST', () => disk.moveExclusive(at('other'), at('empty'), g)) && same(id(at('empty')), empty) && same(id(at('other')), g));
  step('refuse-changed', () => refused('ECHANGED', () => disk.moveExclusive(at('c'), at('never'), a)) && same(id(at('c')), c) && !fs.existsSync(at('never')));
  fs.linkSync(at('c'), at('c2'));
  step('refuse-link', () => refused('ECHANGED', () => disk.moveExclusive(at('c'), at('never'), c)) && !fs.existsSync(at('never')));
}

function privacy() {
  const dir = at('private');
  const made = disk.createPrivateDir(dir);
  step('private-folder', () => made.directory && same(made, id(dir)) && same(disk.verifyPrivate(dir, made), made) && refused('EEXIST', () => disk.createPrivateDir(dir)));
  const stage = path.join(dir, 'stage');
  const empty = disk.writePrivateStage(stage);
  step('private-stage', () => !empty.directory && empty.size === 0n && same(empty, id(stage)) && refused('EEXIST', () => disk.writePrivateStage(stage)));
  const live = path.join(dir, 'live');
  disk.moveExclusive(stage, live, empty);
  const bytes = Buffer.from('private é');
  const full = disk.writePrivateStage(live, empty, bytes);
  step('private-write', () => full.size === BigInt(bytes.length) && same(full, empty) && fs.readFileSync(live).equals(bytes) && same(disk.verifyPrivate(live, empty), empty) && refused('ECHANGED', () => disk.writePrivateStage(live, empty, bytes)));
  step('refuse-open', () => refused('ENOTPRIVATE', () => disk.verifyPrivate(at('b ü'))));
}

/** Every operation above Windows' old limit of 260 characters. */
function longPaths() {
  const folders = [work];
  while (folders.at(-1).length < 300) folders.push(path.join(folders.at(-1), 'l'.repeat(60)));
  const deep = folders.at(-1);
  fs.mkdirSync(deep, { recursive: true });
  const [from, to] = ['from', 'to'].map((name) => path.join(deep, name, 'item'));
  step('long-paths', () => {
    const made = ['from', 'to'].map((name) => disk.createPrivateDir(path.join(deep, name)));
    const stage = disk.writePrivateStage(from);
    const full = disk.writePrivateStage(from, stage, Buffer.from('deep'));
    disk.moveExclusive(from, to, full);
    return made.every((m) => m.directory) && disk.verifyVolume(to) === undefined && same(disk.verifyPrivate(to, full), id(to)) && !fs.existsSync(from) && fs.readFileSync(to, 'utf8') === 'deep';
  });
  // One by one: a recursive removal may stop at the old limit.
  fs.unlinkSync(to);
  for (const dir of [path.dirname(from), path.dirname(to), ...folders.slice(1).reverse()]) fs.rmdirSync(dir);
}

try {
  if (disk) {
    moves();
    if (process.platform === 'win32') {
      privacy();
      longPaths();
    }
  }
} catch (e) {
  answer.failed = String(e.code || e.message);
}
const done = Boolean(disk) && !answer.failed;
if (process.parentPort) process.parentPort.postMessage(answer);
else process.stdout.write(`${JSON.stringify(answer)}\n`, () => process.exit(done ? 0 : 1));
