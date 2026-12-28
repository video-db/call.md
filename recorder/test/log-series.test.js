'use strict';

/**
 * Random series of failed writes to the log of a live call, with the same numbers in every run: a full disk that takes part of
 * a write or nothing, a log that is held, can't be read back, is cut short or gone, a folder nobody can tell, and a thread that
 * ends at any operation. Whatever happens, once the disk is good again every line is there, once and in order, and nothing in it
 * is in doubt. And at any time before that, no line is missing before the place up to which a reader takes the log for certain.
 * CALLMD_SERIES: how many. CALLMD_SEED: another start.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { recorderDied } = require('./helpers');
const { T0, folders, record } = require('./call-fixture.cjs');
const { CallLog, turn } = require('../lib/call-log');
const { readLog } = require('../lib/log-lines');

const SERIES = Number(process.env.CALLMD_SERIES || 40), SEED = Number(process.env.CALLMD_SEED || 5);
const TEXTS = ['Straße, €5?', '日本語です', 'plain words', '🙂🙂 fine'];
const error = (code) => Object.assign(new Error(code), { code, syscall: 'test' });

function numbers(seed) {
  let s = seed;
  const next = () => {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n) => Math.floor(next() * n);
  return { below, pick: (all) => all[below(all.length)], chance: (p) => next() < p };
}

test(`${SERIES} random series of failed writes: every line is in the log, once and in order`, (t) => {
  const { below, pick, chance } = numbers(SEED), real = { ...fs }, opened = new Set();
  let fault = null, file = '';
  const now = () => { try { return real.readFileSync(file); } catch { return null; } };
  /** From here on nothing the thread does counts: what the file is at this moment is put back after the turn. */
  const end = () => { if (!fault.dead) Object.assign(fault, { dead: true, left: now() }); };
  const step = () => { if (fault?.die && !fault.dead && ++fault.steps === fault.die) end(); };
  const cut = (data) => { const bytes = Buffer.from(data); return bytes.subarray(0, below(bytes.length + 1)); };
  t.mock.method(fs, 'openSync', (at, ...rest) => {
    step();
    if (fault?.held && at === file) throw error('EBUSY');
    const fd = real.openSync(at, ...rest);
    if (at === file) opened.add(fd);
    return fd;
  });
  t.mock.method(fs, 'closeSync', (fd) => { step(); opened.delete(fd); return real.closeSync(fd); });
  t.mock.method(fs, 'readFileSync', (at, ...rest) => { step(); if (fault?.unread && at === file) throw error('EIO'); return real.readFileSync(at, ...rest); });
  t.mock.method(fs, 'renameSync', (...args) => { step(); return real.renameSync(...args); });
  t.mock.method(fs, 'writeFileSync', (at, data, ...rest) => {
    const log = opened.has(at);
    if (log && fault?.die && !fault.dead && fault.steps + 1 === fault.die) {
      real.writeSync(at, cut(data)); // the thread ends in the middle of the write
      return end();
    }
    step();
    if (fault?.full && log) real.writeSync(at, fault.full === 'part' ? cut(data) : Buffer.alloc(0));
    if (fault?.full) throw error('ENOSPC');
    return real.writeFileSync(at, data, ...rest);
  });
  const { sure } = CallLog.prototype;
  t.mock.method(CallLog.prototype, 'sure', function () { return fault?.unsure ? false : sure.call(this); });

  const FAULTS = {
    part: () => ({ full: 'part' }), nothing: () => ({ full: 'nothing' }), held: () => ({ held: true }), unsure: () => ({ unsure: true }),
    unread: () => ({ unread: true, full: pick(['part', 'nothing']) }), dies: () => ({ die: 1 + below(26), steps: 0 }),
  };
  for (let n = 1; n <= SERIES; n += 1) {
    folders();
    const call = record(`2026-01-01-1010-s${n}`, { events: [] }), info = call.read(), trace = [];
    file = call.file('events.jsonl');
    const all = now().toString('utf8').split('\n').filter(Boolean);
    let thread = chance(0.85) ? CallLog.over(structuredClone(call.log.state())) : null;
    let lines = [], part = false, again = false, ts = T0;
    const say = (event) => { const line = JSON.stringify({ ts: ts += 1, ...event }); lines.push(line); all.push(line); };
    /** One turn, with the bookkeeping of live-saves.js and recorder.js around it. */
    const save = (what) => {
      fault = what;
      const job = { info, lines: [...lines], afterPart: part };
      let out = turn(thread ?? call.log, { ...job, again });
      if (fault?.dead) {
        const { left } = fault;
        fault = null;
        if (left) real.writeFileSync(file, left); else real.rmSync(file, { force: true });
        thread = null;
        out = turn(call.log, { ...job, again: true });
      } else if (thread) call.log.took(job.lines.slice(0, out.written), out.size);
      fault = null;
      lines.splice(0, out.written);
      ({ part, again } = out);
    };
    for (let left = 1 + below(5); left > 0; left -= 1) {
      for (let more = 1 + below(3); more > 0; more -= 1) say(chance(0.5) ? { t: 'muted', src: pick(['me', 'them']), muted: chance(0.5) } : { t: 'transcript', src: 'me', text: pick(TEXTS) });
      const kinds = Object.keys(FAULTS).filter((kind) => kind !== 'dies' || thread), kind = pick([...kinds, 'cut', 'gone']);
      let next = FAULTS[kind]?.();
      if (!next) {
        if (kind === 'gone') real.rmSync(file, { force: true });
        else if (now()) real.truncateSync(file, below(now().length + 1));
        const with_ = chance(0.5) ? pick(kinds) : null;
        next = with_ && FAULTS[with_]();
        trace.push(kind + (with_ ? '+' + with_ : ''));
      } else trace.push(kind);
      save(next);
      const read = now() && readLog(now().toString(), now);
      if (read) assert.deepEqual(read.slice(0, read.unsure).map((e) => JSON.stringify(e)), all.slice(0, Math.min(read.length, read.unsure ?? Infinity)), `series ${n}, what is certain after ${trace.join(', ')}`);
    }
    say({ t: 'ended', reason: 'user', duration_sec: 60 });
    for (let tries = 0; tries < 4 && (lines.length || part); tries += 1) save(null);
    const read = readLog(now().toString(), now);
    assert.deepEqual(read.map((e) => JSON.stringify(e)), all, `series ${n}: ${trace.join(', ')}`);
    assert.equal(read.unsure, undefined, `series ${n}: ${trace.join(', ')}`);
    recorderDied(call.dir);
  }
});
