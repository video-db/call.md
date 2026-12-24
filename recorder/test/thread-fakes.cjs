'use strict';

/**
 * Loaded into the call thread by its tests, before it notes disk operations:
 *   block  the disk operation on a file with this name really blocks the thread, until the file
 *          "wake" is there. Not with Atomics.wait: terminate() ends that at once, a disk call it can't
 *   slow   every read takes this many milliseconds
 *   die    the step "dies" ends the thread
 *   trace  a file that gets a line for every operation of the disk module
 * The step "addonHangs" really blocks the thread, and "addonCrash" really ends the whole process.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Ends by itself when the test is gone.
const WAITER = `const fs = require('node:fs'), parent = process.ppid, end = Date.now() + 60000;
  setInterval(() => { if (fs.existsSync(process.argv[1]) || process.ppid !== parent || Date.now() > end) process.exit(); }, 10);`;

module.exports = ({ block, slow, die, flags, wake, trace }) => {
  const note = text => { if (trace) fs.writeSync(fs.openSync(trace, 'a'), text + '\n'); };
  const park = at => {
    Atomics.store(flags, 0, at);
    spawnSync(process.execPath, ['-e', WAITER, wake], { stdio: 'ignore' });
  };
  if (block) {
    const real = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.basename(to) === block && Atomics.load(flags, 0) === 0) park(1); // once, not in the second thread
      real(from, to);
    };
  }
  if (slow) {
    const real = fs.lstatSync, clock = new Int32Array(new SharedArrayBuffer(4));
    fs.lstatSync = (...args) => { Atomics.wait(clock, 0, 0, slow); return real(...args); };
  }
  return {
    steps: {
      addon(job, gate) { return gate.call(() => { note('addon ' + job.id); return true; }); },
      addonHangs(job, gate) { return gate.call(() => { park(2); note('addon woke'); return true; }); },
      addonCrash(job, gate) { return gate.call(() => { park(3); process.kill(process.pid, 'SIGKILL'); }); },
      dies() { if (die) process.exit(1); },
    },
  };
};
