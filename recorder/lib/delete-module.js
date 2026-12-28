'use strict';

/**
 * Whether the disk module may be used in this launch. Only a Delete asks, so a launch without one never loads it. The
 * module first passes a trial in a process of its own (disk-trial.js), because a crash inside it would end the app. The
 * answer counts for the whole launch. "busy" is no answer: a recording needs the app, and nothing was tried.
 */

const path = require('node:path');
const { DiskNote } = require('./disk-note');

const TRIAL = path.join(__dirname, 'disk-trial.js');
const LIMIT_MS = 30_000; // a busy computer, or a virus scan of the module at its first start, can take over ten seconds

class DeleteModule {
  /** fork(file, args): starts a file of the app in a process of its own. It answers with a message. */
  constructor({ dataDir, version, runtimeDir, fork, writes, log = () => {}, limitMs = LIMIT_MS }) {
    Object.assign(this, { dataDir, version: String(version), runtimeDir, fork, writes, log, limitMs });
    this.answer = null;
  }

  /** { module: { runtimeDir, digest } }, or { refused: 'busy' | 'unavailable' }. Never throws. */
  open() {
    if (this.answer) return Promise.resolve(this.answer);
    return this.opening ??= this.tryOut().catch(error => {
      this.log('warn', 'the disk module was not tried', { error: String(error?.code || error?.name) });
      return { refused: 'unavailable' };
    }).then(answer => {
      if (answer.refused !== 'busy') this.answer = answer;
      return answer;
    }).finally(() => { this.opening = null; });
  }

  async tryOut() {
    const off = why => {
      this.log('warn', 'Delete is off for this launch', { why });
      return { refused: 'unavailable' };
    };
    if (!this.fork || !this.runtimeDir) return off('no runtime');
    const { writes } = this;
    await writes.start();
    if (writes.mode !== 'thread') return off('no call thread'); // the module never runs on the main thread
    try {
      return await writes.addon.around(async () => {
        this.may ??= new DiskNote(this.dataDir, this.version).launch();
        if (!this.may) return off('it did not end well twice');
        const said = await this.trial();
        if (said?.native !== 'available' || typeof said.digest !== 'string') return off(said ? 'trial: ' + String(said.reason) : 'the trial gave no answer');
        return { module: { runtimeDir: this.runtimeDir, digest: said.digest } };
      });
    } catch (error) {
      if (error.code === 'ERECORDING') return { refused: 'busy' };
      if (error.code === 'ENOADDON') return off('a disk operation got stuck');
      throw error;
    }
  }

  /** The trial's answer, or null when its process ended or was ended without one. */
  async trial() {
    const child = this.fork(TRIAL, [this.runtimeDir, this.dataDir, this.version]);
    let timer;
    const ended = new Promise(resolve => child.once('exit', () => resolve(null)));
    const said = await Promise.race([
      ended,
      new Promise(resolve => {
        child.once('message', resolve);
        child.once('error', () => resolve(null));
        timer = setTimeout(() => resolve(null), this.limitMs);
      }),
    ]);
    clearTimeout(timer);
    child.kill();
    return said;
  }
}

module.exports = { DeleteModule };
