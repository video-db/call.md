'use strict';

/**
 * A slow calls folder. Loaded into the live thread by its tests, before it notes disk operations, and used by them for the
 * main thread too: every disk operation on something inside the folder takes flags[0] ms. flags[1]: 1 makes the live thread
 * stand still in its next operation there until it is 0 again. flags[2] counts its operations there, and flags[3] ends the
 * thread at that one, or with flags[4] the whole process, at once.
 */
const fs = require('node:fs');
const path = require('node:path');

const PATHS = ['openSync', 'readFileSync', 'writeFileSync', 'renameSync', 'unlinkSync', 'statSync', 'lstatSync', 'existsSync', 'mkdirSync', 'readdirSync', 'realpathSync', 'linkSync', 'rmSync', 'accessSync', 'appendFileSync'];
const OPEN = ['writeSync', 'readSync', 'fstatSync', 'fsyncSync', 'closeSync'];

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

module.exports = ({ root, flags }) => {
  slowDown(root, () => {
    Atomics.add(flags, 2, 1);
    if (Atomics.load(flags, 3) && Atomics.load(flags, 2) >= Atomics.load(flags, 3)) Atomics.load(flags, 4) ? process.kill(process.pid, 'SIGKILL') : process.exit(1);
    while (Atomics.load(flags, 1)) Atomics.wait(flags, 1, 1, 50);
    wait(Atomics.load(flags, 0));
  });
  return {};
};
Object.assign(module.exports, { slowDown, wait });
