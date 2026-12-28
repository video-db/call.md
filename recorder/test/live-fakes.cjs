'use strict';

/**
 * A slow calls folder. Loaded into the live thread by its tests, before it notes disk operations, and used by them for the
 * main thread too: every disk operation on something inside the folder takes flags[0] ms. flags[1]: 1 makes the live thread
 * stand still in its next operation there until it is 0 again. flags[2] counts its operations there, and flags[3] ends the
 * thread at that one, or with flags[4] the whole process, at once. flags[5]: 1 refuses every write there, as a full disk does,
 * 2 every opening of the log, as another program that holds it, and 3 every move to info.json, as one that holds that. 4 is 1
 * from the second write into an open file on: the first leaves 12 bytes there. 5 refuses to remove what says whose a call's lock is.
 */
const fs = require('node:fs');
const path = require('node:path');
const real = { writeSync: fs.writeSync };

const PATHS = ['openSync', 'readFileSync', 'writeFileSync', 'renameSync', 'unlinkSync', 'statSync', 'lstatSync', 'existsSync', 'mkdirSync', 'readdirSync', 'realpathSync', 'linkSync', 'rmSync', 'accessSync', 'appendFileSync'];
const OPEN = ['writeSync', 'readSync', 'fstatSync', 'fsyncSync', 'closeSync'];

/**
 * Counts this thread's waits for the drive in counts[0], and the locks it takes in counts[1], until a record says that its call
 * has ended: counts[2] is 1 then, and Stop answers. The list, the summary and the page come after it. Answers how to undo it.
 */
function counted(counts) {
  const { fsyncSync, writeFileSync, renameSync } = fs;
  const add = (at) => { if (!Atomics.load(counts, 2)) Atomics.add(counts, at, 1); };
  let own = 0;
  fs.fsyncSync = (fd) => { own += 1; add(0); return fsyncSync(fd); };
  fs.writeFileSync = (file, data, options) => { // its own wait may go through fsyncSync
    const before = own, value = writeFileSync(file, data, options);
    if (options?.flush && own === before) add(0);
    return value;
  };
  fs.renameSync = (from, to) => {
    const value = renameSync(from, to);
    if (/^\.callmd-(lock-[0-9a-f]+|index\.lock)$/.test(path.basename(to))) add(1);
    if (path.basename(to) === 'info.json' && JSON.parse(fs.readFileSync(to, 'utf8')).status !== 'recording') Atomics.store(counts, 2, 1);
    return value;
  };
  return () => Object.assign(fs, { fsyncSync, writeFileSync, renameSync });
}

/** Answers how to undo it. */
function slowDown(root, before) {
  const real = {}, opened = new Set();
  const inside = (at) => (typeof at === 'number' ? opened.has(at) : typeof at === 'string' && (at === root || at.startsWith(root + path.sep)));
  for (const name of [...PATHS, ...OPEN]) {
    const run = real[name] = fs[name];
    fs[name] = Object.assign((...args) => {
      const ours = args.slice(0, 2).some(inside);
      if (ours) before(name, args);
      const value = run(...args);
      if (ours && name === 'openSync') opened.add(value);
      if (name === 'closeSync') opened.delete(args[0]);
      return value;
    }, run);
    if (run.native) fs[name].native = (...args) => { if (args.slice(0, 1).some(inside)) before(name, args); return run.native(...args); };
  }
  return () => Object.assign(fs, real);
}
const clock = new Int32Array(new SharedArrayBuffer(4));
const wait = (ms) => { if (ms > 0) Atomics.wait(clock, 0, 0, ms); };

let pieces = 0;
function refuse(how, name, args) {
  if (how === 4 && name === 'writeFileSync' && typeof args[0] === 'number' && !pieces++) real.writeSync(args[0], String(args[1]).slice(0, 12));
  if ((how === 1 || how === 4) && ['writeFileSync', 'writeSync'].includes(name)) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' });
  if (how === 2 && name === 'openSync' && path.basename(String(args[0])) === 'events.jsonl') throw Object.assign(new Error('EBUSY: resource busy, open'), { code: 'EBUSY', syscall: 'open' });
  if (how === 5 && name === 'unlinkSync' && path.basename(path.dirname(String(args[0]))).startsWith('.callmd-lock-')) throw Object.assign(new Error('EBUSY: resource busy, unlink'), { code: 'EBUSY', syscall: 'unlink' });
  if (how === 3 && name === 'renameSync' && path.basename(String(args[1])) === 'info.json') throw Object.assign(new Error('EBUSY: resource busy, rename'), { code: 'EBUSY', syscall: 'rename' });
}

module.exports = ({ root, flags, counts }) => {
  if (counts) counted(counts);
  slowDown(root, (name, args) => {
    Atomics.add(flags, 2, 1);
    if (Atomics.load(flags, 3) && Atomics.load(flags, 2) >= Atomics.load(flags, 3)) Atomics.load(flags, 4) ? process.kill(process.pid, 'SIGKILL') : process.exit(1);
    while (Atomics.load(flags, 1)) Atomics.wait(flags, 1, 1, 50);
    refuse(Atomics.load(flags, 5), name, args);
    wait(Atomics.load(flags, 0));
  });
  return {};
};
Object.assign(module.exports, { slowDown, wait, counted });
