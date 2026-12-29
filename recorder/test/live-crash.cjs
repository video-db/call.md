'use strict';

/**
 * Records a call and is then ended by force, with a click whose mark isn't in the log yet or came late. Run by
 * live-muted.test.js: node live-crash.cjs <click> <when>, or at <n> to end it at the nth operation of a save, or slow <ms>
 * for a call that ends with Quit on a disk where every operation takes that long. Prints where
 * the call is, when the call began and when the click was.
 */
const fs = require('node:fs');
const { setup, events, said, settled, stick } = require('./live-fixture.cjs');
const { tick, until } = require('./helpers');

const [, , click, when] = process.argv;
const PRESS = {
  mute: (rec) => rec.setMuted('me', true),
  both: (rec) => Promise.all([rec.setMuted('me', true), rec.setMuted('them', true)]),
  pause: (rec) => rec.pause(),
};

/** Ends the process at an operation of the live thread, with a save under way and one that waits. */
async function saves({ rec, m, flags, dataDir }, at) {
  const say = (what) => fs.writeSync(1, JSON.stringify(what) + '\n');
  say({ dataDir, id: m.id, dir: m.dir });
  Atomics.store(flags, 2, 0);
  Atomics.store(flags, 4, 1);
  Atomics.store(flags, 3, at);
  const over = rec.turnOver.bind(rec);
  rec.turnOver = (...args) => {
    over(...args);
    say({ lines: m.log.lines.filter((line) => line.includes('"transcript"')).length });
  };
  for (let n = 0; n < 6; n += 1) {
    said(rec, m, 'me', `Line ${n}.`);
    if (n === 1) Promise.resolve(rec.renameCall(m.id, 'New name')).then(() => say({ named: true }));
    if (n === 3) rec.writeTranscript(m);
    if (n > 2) await settled(m);
  }
  await rec.setMuted('me', true);
  await settled(m);
  say({ done: true });
  process.kill(process.pid, 'SIGKILL');
}

async function slow({ rec, m, flags, dataDir }, ms) {
  Atomics.store(flags, 0, ms);
  for (let n = 0; n < 4; n += 1) said(rec, m, 'them', `Line ${n}.`);
  await rec.setMuted('me', true);
  await rec.shutdown({ deadline: performance.now() + 20_000 });
  fs.writeSync(1, JSON.stringify({ dataDir, id: m.id, dir: m.dir, log: events(m) }) + '\n');
  process.kill(process.pid, 'SIGKILL');
}

(async () => {
  if (click === 'slow') return slow(await setup({ after() {} }, { timing: { finishWaitMs: 5000 } }), Number(when));
  const { rec, m, flags, logs, dataDir } = await setup({ after() {} }, { timing: { finishWaitMs: 200 } });
  if (click === 'at') return saves({ rec, m, flags, dataDir }, Number(when));
  await tick(2600); // the live transcript begins late, so the call's first seconds are filled in later
  if (when !== 'late') {
    said(rec, m, 'them', 'This is certain.');
    await settled(m);
  }
  stick(flags, true);
  const at = Date.now();
  await PRESS[click](rec);
  if (when === 'late') {
    await tick(2600);
    said(rec, m, 'them', 'This is certain.', at + 2300, at + 2500);
    stick(flags, false);
    await settled(m);
  } else {
    said(rec, m, 'me', 'A secret that came live.', at + 5, at + 10);
    if (when === 'stuck') {
      await until(() => logs.some((l) => l.msg === 'events of the recording wait to be written'), 5000);
      await tick(Number(process.env.CALLMD_STUCK_MS || 500));
    }
  }
  const log = events(m).map((e) => e.t);
  fs.writeSync(1, JSON.stringify({ dataDir, id: m.id, dir: m.dir, startedAt: m.startedAt, at, log }) + '\n');
  process.kill(process.pid, 'SIGKILL');
})().catch((error) => { console.error(error); process.exit(2); });
