// The disk addon itself (native/disk/src), on this computer: the pinned build in native/disk/release, or the one
// CALL_MD_DISK_ADDON names (scripts/build-disk-native.mjs --dev makes one). Skipped when there is neither.
// The operations' full round, with Windows' owner-only files, is scripts/lib/disk-probe.cjs, which runs here too.
import '../recorder/test/temp.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { machineOf, probeAddon } from '../scripts/lib/disk-package.mjs';
import { sha256 } from './sim/disk-addons.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOADER = path.join(ROOT, 'recorder', 'lib', 'disk-native.js');
const { ADDON, TARGETS, load } = require(LOADER);
const RELEASE = require('../recorder/lib/release.json');
const key = `${process.platform}-${process.arch}`;
const source = [process.env.CALL_MD_DISK_ADDON, TARGETS[key] && path.join(ROOT, TARGETS[key])].find((f) => f && fs.existsSync(f));
const options = { skip: source ? false : 'no disk addon for this computer' };
const unix = { skip: options.skip || (process.platform === 'win32' ? 'POSIX permissions' : process.getuid() === 0 ? 'root may do everything' : false) };

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-disk-')));
const id = (file) => {
  const { dev, ino } = fs.lstatSync(file, { bigint: true });
  return { dev, ino };
};
let runtimeDir, release, disk;
if (source) {
  const bytes = fs.readFileSync(source);
  // Windows keeps a loaded addon's file until this process has ended, after the temp folder is removed. There it
  // gets one folder per build beside the temp folder, used again by the next run.
  runtimeDir = process.platform === 'win32' ? path.join(path.dirname(fs.realpathSync.native(os.tmpdir())), `callmd-disk-${sha256(bytes).slice(0, 16)}`) : tmp();
  fs.mkdirSync(path.join(runtimeDir, 'native'), { recursive: true });
  if (!fs.existsSync(path.join(runtimeDir, ADDON))) fs.writeFileSync(path.join(runtimeDir, ADDON), bytes);
  release = { disk: { ...RELEASE.disk, targets: { ...RELEASE.disk.targets, [key]: { path: TARGETS[key], sha256: sha256(bytes) } } } };
  const loaded = load({ runtimeDir, release });
  assert.equal(loaded.native, 'available', loaded.reason);
  disk = loaded.disk;
}
const code = (want, call) => assert.throws(call, (e) => {
  assert.equal(e.code, want);
  assert.match(e.message, /^callmd-disk-addon: [A-Z]+ \(\d+\)$/, 'fixed words, no path');
  assert.equal(typeof e.system, 'number');
  return true;
});

test('the full round in a process of its own', options, () => {
  assert.equal(machineOf(fs.readFileSync(source)), key);
  probeAddon({ runtimeDir, key, release });
});

test('arguments it cannot use are refused before the disk is touched', options, () => {
  const dir = tmp();
  const from = path.join(dir, 'from');
  const to = path.join(dir, 'to');
  fs.writeFileSync(from, 'x');
  const me = id(from);
  const bad = (...args) => code('EINVAL', () => disk.moveExclusive(...args));
  bad();
  bad(from, to);
  bad(from, to, me, true);
  for (const p of ['', 'from', './from', `${dir}/../x/from`, `${from}/`, `${dir}//from`, `${from}\0`, `${from}\0.txt`, `${from}\ud800`, `${dir}/\udc00\ud800`, path.parse(dir).root, null, 5, Buffer.from(from), 'a'.repeat(40_000)]) {
    bad(p, to, me);
    bad(from, p, me);
  }
  for (const who of [null, {}, { dev: me.dev }, { dev: Number(me.dev), ino: Number(me.ino) }, { dev: me.dev, ino: -1n }, { dev: me.dev, ino: 2n ** 64n }, Object.create(me), 'x', [me.dev, me.ino]]) bad(from, to, who);
  assert.deepEqual(fs.readdirSync(dir), ['from']);
  // A throwing getter keeps its own error and moves nothing.
  assert.throws(() => disk.moveExclusive(from, to, { ino: me.ino, get dev() { throw new RangeError('mine'); } }), RangeError);
  assert.deepEqual(fs.readdirSync(dir), ['from']);
});

test('links, missing items and other people\'s identities are refused, and an occupied name of any kind stays', options, () => {
  const dir = tmp();
  const at = (n) => path.join(dir, n);
  fs.writeFileSync(at('a'), 'a');
  fs.mkdirSync(at('folder'));
  fs.symlinkSync(at('folder'), at('link'), 'junction');
  code('ECHANGED', () => disk.moveExclusive(at('link'), at('new'), id(at('link'))));
  code('ENOENT', () => disk.moveExclusive(at('gone'), at('new'), id(at('a'))));
  code('ENOENT', () => disk.moveExclusive(at('a'), path.join(at('gone'), 'new'), id(at('a'))));
  code('ECHANGED', () => disk.moveExclusive(at('a'), at('new'), id(at('folder'))));
  code('EEXIST', () => disk.moveExclusive(at('a'), at('link'), id(at('a'))));
  fs.rmdirSync(at('folder'));
  code('EEXIST', () => disk.moveExclusive(at('a'), at('link'), id(at('a')))); // now it leads nowhere
  code('EEXIST', () => disk.moveExclusive(at('a'), at('a'), id(at('a'))));
  if (fs.existsSync(at('A'))) code('EEXIST', () => disk.moveExclusive(at('a'), at('A'), id(at('a')))); // the same name where case does not count
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a', 'link']);
  assert.equal(fs.readFileSync(at('a'), 'utf8'), 'a');
});

test('a folder that may not be changed gives its own refusal', unix, () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a'), 'a');
  const me = id(path.join(dir, 'a'));
  fs.chmodSync(dir, 0o500);
  try {
    code('EACCES', () => disk.moveExclusive(path.join(dir, 'a'), path.join(dir, 'b'), me));
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  assert.deepEqual(fs.readdirSync(dir), ['a']);
});

test('many processes moving to one name: one wins, the others keep their file', options, async () => {
  const dir = tmp();
  const target = path.join(dir, 'target');
  const code_ = `const fs = require('fs'); const { disk } = require(process.argv[1]).load({ runtimeDir: process.argv[2], release: JSON.parse(process.argv[3]) });
    const from = process.argv[4]; fs.writeFileSync(from, from); const s = fs.lstatSync(from, { bigint: true });
    process.stdout.write('ready'); process.stdin.once('data', () => { let r = 'moved'; try { disk.moveExclusive(from, process.argv[5], { dev: s.dev, ino: s.ino }); } catch (e) { r = e.code; } process.stdout.write(r, () => process.exit()); });`;
  const kids = Array.from({ length: 8 }, (_, i) => spawn(process.execPath, ['-e', code_, LOADER, runtimeDir, JSON.stringify(release), path.join(dir, `from-${i}`), target], { stdio: ['pipe', 'pipe', 'inherit'] }));
  const said = kids.map(() => '');
  await Promise.all(kids.map(async (k, i) => {
    k.stdout.on('data', (d) => { said[i] += d; });
    await once(k.stdout, 'data');
  }));
  const ended = kids.map((k) => once(k, 'close'));
  for (const k of kids) k.stdin.write('go');
  await Promise.all(ended);
  const winners = said.flatMap((s, i) => (s === 'readymoved' ? [i] : []));
  assert.equal(winners.length, 1, said.join());
  assert.equal(said.filter((s) => s === 'readyEEXIST').length, 7, said.join());
  assert.equal(fs.readFileSync(target, 'utf8'), path.join(dir, `from-${winners[0]}`));
  assert.equal(fs.readdirSync(dir).length, 8);
});

test('it works in worker threads: two at once beside this one, after they end, and where only a worker loads it', options, async () => {
  const dir = tmp();
  const body = `const fs = require('fs'); const { parentPort, workerData: w } = require('worker_threads');
    const { native, reason, disk } = require(w.loader).load(w); let said = native + ' ' + reason;
    if (disk) { fs.writeFileSync(w.from, w.from); const { dev, ino } = fs.lstatSync(w.from, { bigint: true }); disk.moveExclusive(w.from, w.to, { dev, ino });
      try { disk.moveExclusive(w.to, w.to, { dev, ino }); } catch (e) { said += ' ' + e.code; } }
    parentPort.postMessage(said); parentPort.once('message', () => process.exit(0));`;
  const start = (name) => new Worker(body, { eval: true, workerData: { loader: LOADER, runtimeDir, release, from: path.join(dir, `${name}-from`), to: path.join(dir, name) } });
  const both = ['one', 'two'].map(start);
  assert.deepEqual((await Promise.all(both.map((w) => once(w, 'message')))).map(([said]) => said), Array(2).fill('available ok EEXIST'));
  const ended = both.map((w) => once(w, 'exit'));
  both[0].postMessage('end');
  await both[1].terminate();
  await Promise.all(ended);
  code('EEXIST', () => disk.moveExclusive(path.join(dir, 'one'), path.join(dir, 'two'), id(path.join(dir, 'one')))); // still fine here
  const again = start('three');
  assert.equal((await once(again, 'message'))[0], 'available ok EEXIST');
  await again.terminate();
  assert.deepEqual(fs.readdirSync(dir).sort(), ['one', 'three', 'two']);
  // A process whose main thread never loads it, and which goes on after the worker has ended.
  const alone = `const { Worker } = require('worker_threads'); const data = JSON.parse(process.argv[1]); let said = '';
    const w = new Worker(data.body, { eval: true, workerData: data }); w.once('message', (m) => { said = m; w.terminate(); }); w.once('exit', () => setTimeout(() => process.stdout.write(said), 50));`;
  const kid = spawn(process.execPath, ['-e', alone, JSON.stringify({ body, loader: LOADER, runtimeDir, release, from: path.join(dir, 'four-from'), to: path.join(dir, 'four') })], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  kid.stdout.on('data', (d) => { out += d; });
  const [status, signal] = await once(kid, 'close');
  assert.deepEqual([status, signal, out], [0, null, 'available ok EEXIST']);
});
