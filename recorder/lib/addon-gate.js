'use strict';

/**
 * The one way to call the disk module (disk-native.js). A crash inside it would end the whole app,
 * so none of its operations runs while a recording is starting, live or stopping. Every operation is
 * announced first and the recording flag checked after, so neither side can slip past the other.
 * Nothing uses it while Delete is off.
 */

// Places in the memory shared by the main thread and a call thread.
const OPERATION = 0; // odd while a disk operation runs, and different after every step inside it
const RECORDING = 1; // 1 from the press on Record until that call is finished
const ADDON = 2; // 1 from an operation's announcement until it has returned
const SIZE = 3;

const START_WAIT_MS = 1000;

function shared() {
  return new Int32Array(new SharedArrayBuffer(SIZE * Int32Array.BYTES_PER_ELEMENT));
}

let depth = 0;
/** Notes a disk operation of this thread. One made inside another goes up by two, so the number stays odd. */
function noted(memory, run) {
  return function (...args) {
    const by = depth++ ? 2 : 1;
    Atomics.add(memory, OPERATION, by);
    try { return Reflect.apply(run, this, args); } finally {
      depth--;
      Atomics.add(memory, OPERATION, by);
    }
  };
}

class AddonGate {
  /** allowed: false after a thread got stuck inside an operation. */
  constructor(memory, { allowed = true } = {}) {
    this.memory = memory;
    this.allowed = allowed;
  }

  /** Runs one operation in the call thread, or throws ERECORDING while a recording needs the app. */
  call(operation) {
    if (!this.allowed) throw Object.assign(new Error('The disk module is off for this launch'), { code: 'ENOADDON' });
    Atomics.store(this.memory, ADDON, 1);
    try {
      if (Atomics.load(this.memory, RECORDING)) throw Object.assign(new Error('A recording is running'), { code: 'ERECORDING' });
      return noted(this.memory, operation)();
    } finally {
      Atomics.store(this.memory, ADDON, 0);
    }
  }

  /** Main thread: the same for work with the module in a process of its own (delete-module.js), until that has ended. */
  async around(work) {
    if (!this.allowed) throw Object.assign(new Error('The disk module is off for this launch'), { code: 'ENOADDON' });
    if (this.busy) throw Object.assign(new Error('The disk module is in use'), { code: 'EBUSY' });
    Atomics.store(this.memory, ADDON, 1);
    try {
      if (Atomics.load(this.memory, RECORDING)) throw Object.assign(new Error('A recording is running'), { code: 'ERECORDING' });
      return await work();
    } finally {
      Atomics.store(this.memory, ADDON, 0);
    }
  }

  get busy() { return Atomics.load(this.memory, ADDON) === 1; }

  /** Main thread, the moment Record is pressed. Waits a moment for an operation under way, without blocking, then goes ahead. */
  async recordingStarts(waitMs = START_WAIT_MS) {
    Atomics.store(this.memory, RECORDING, 1);
    const until = performance.now() + waitMs;
    while (this.busy && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
    return !this.busy;
  }

  /** Main thread, once that call is finished or the start was called off. */
  recordingFinished() {
    Atomics.store(this.memory, RECORDING, 0);
  }
}

module.exports = { AddonGate, shared, noted, OPERATION, RECORDING, ADDON };
