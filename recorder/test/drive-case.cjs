'use strict';

// One case on one drive. drives.cjs starts this with its folders on that drive.
if (process.env.CALLMD_FAKE_DRIVE) require('./fake-drive.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync, execSync } = require('node:child_process');
const paths = require('../lib/paths');
paths.assertTempDir(paths.meetingsRoot()); // never a real calls folder
fs.mkdirSync(paths.meetingsRoot(), { recursive: true });
const G = require('../lib/meeting-guard');
const F = require('../lib/call-files');
const drive = require('../lib/drive');
const { withoutCompanions } = require('../lib/file-id');
const { record, jobOf, finishing, line } = require('./call-fixture.cjs');

const id = '2026-01-01-1010-alpha';
const who = { source: null, session: 's', started: '2026-01-01T10:10:00.000Z' };
const root = () => fs.realpathSync.native(paths.meetingsRoot());
const file = name => path.join(root(), id, name);
const text = name => fs.readFileSync(file(name), 'utf8');
const make = () => G.claimNew(id, c => G.replace(c, file('info.json'), JSON.stringify({ meeting_id: id, capture_session_id: 's', started_at: who.started })));
const save = (name, words) => G.withMutation(id, c => G.replace(c, file(name), words), who);
const left = () => [root(), path.join(root(), id)].flatMap(dir => withoutCompanions(fs.readdirSync(dir)))
  .filter(name => name.startsWith('.callmd') && name !== '.callmd-writes');
const HANDS = 4, EACH = 25;
async function patiently(run) {
  for (let n = 0; ; n++) {
    try { return run(); } catch (error) { if (error.code !== 'EBUSY' || n > 3000) throw error; }
    await new Promise(resolve => setTimeout(resolve, 2 + Math.random() * 10));
  }
}
const SUMMARY = { overview: [{ text: 'We talked about the price.', at: 10 }], keyPoints: [], decisions: [], actionItems: [] };

const cases = {
  save() {
    make();
    save('summary.md', 'one');
    save('summary.md', 'two');
    save('transcript.md', 'words');
    G.withIndex(id, c => G.updateIndexLocked(c, () => 'row'), who);
    assert.equal(text('summary.md'), 'two');
    assert.equal(fs.readFileSync(path.join(root(), 'index.md'), 'utf8'), 'row');
    assert.deepEqual(left(), []);
  },
  die() { // killed with the gate, the list lock and a written save in its hands
    G.withIndex(id, c => G.replace(c, file('summary.md'), 'half', () => process.kill(process.pid, 'SIGKILL')), who);
  },
  crash() {
    make();
    save('summary.md', 'whole');
    const died = spawnSync(process.execPath, [__filename, 'die'], { env: process.env, encoding: 'utf8', timeout: 60000 });
    assert.ok(died.signal === 'SIGKILL' || (process.platform === 'win32' && died.status), died.stderr);
    assert.equal(left().length, 3, 'a gate, the list lock and an unfinished save: ' + left());
    assert.equal(text('summary.md'), 'whole');
  },
  sweep() { // a later launch, maybe after the drive was mounted again
    save('summary.md', 'later');
    G.withIndex(id, c => G.updateIndexLocked(c, () => 'row'), who);
    G.withMutation(id, () => G.sweepStages(id), who);
    assert.deepEqual(left(), []);
    assert.equal(text('summary.md'), 'later');
  },
  kind() { // what the app takes this drive for, and that Delete goes by it
    make();
    const steady = drive.verdict(root())?.steady === true;
    if (steady) G.withDelete(id, () => {});
    else assert.throws(() => G.withDelete(id, assert.fail), { code: 'ENOTSUP' });
    const list = fs.readdirSync(root()).filter(name => name.startsWith('.callmd-test') || name.startsWith('.callmd-drive'));
    assert.deepEqual(list, [], 'nothing of the try is left');
    process.stdout.write(steady ? 'steady' : 'plain');
  },
  cycle() { // a whole call; the drive is mounted again while it is recorded, where that is possible
    const call = record(id);
    if (process.env.CALLMD_REMOUNT) {
      const { TMPDIR, ...env } = process.env;
      execSync(process.env.CALLMD_REMOUNT, { env, stdio: 'inherit' });
    }
    call.log.append(JSON.stringify(line(30, 'me', 'After the drive came back.')));
    assert.equal(F.step('finish', finishing(call)).info.status, 'processing');
    assert.equal(F.step('rename', { ...call.job, title: 'Mine', titleRevision: 'r' }).info.title, 'Mine');
    assert.ok(F.step('summary', { ...call.job, summary: SUMMARY }).hash);
    assert.equal(F.step('row', call.job), true);
    assert.match(text('transcript.md'), /What does it cost[^]*After the drive came back/);
    assert.match(text('summary.md'), /We talked about the price/);
    assert.match(fs.readFileSync(path.join(root(), 'index.md'), 'utf8'), /Mine/);
    assert.equal(text('events.jsonl').split('\n').filter(Boolean).map(JSON.parse).length, 5);
    assert.deepEqual(left(), []);
  },
  async add() { // one of the hands of "heavy"
    const job = jobOf(id), hand = Number(process.argv[3]);
    for (let n = 0; n < EACH; n++) await patiently(() => F.step('event', { ...job, event: { t: 'note', hand, n } }));
  },
  async heavy() { // several processes add to one call at once
    F.step('finish', finishing(record(id)));
    const ends = await Promise.all(Array.from({ length: HANDS }, (_, hand) => new Promise(resolve => {
      spawn(process.execPath, [__filename, 'add', String(hand)], { env: process.env, stdio: ['ignore', 'inherit', 'inherit'] }).once('exit', resolve);
    })));
    assert.deepEqual(ends, ends.map(() => 0));
    const found = text('events.jsonl').split('\n').filter(Boolean).map(JSON.parse).filter(event => event.t === 'note').map(event => event.hand + ':' + event.n);
    const all = Array.from({ length: HANDS * EACH }, (_, i) => Math.floor(i / EACH) + ':' + i % EACH);
    assert.deepEqual(found.sort(), all.sort(), 'every event exactly once');
    await patiently(() => F.step('sweep', jobOf(id)));
    assert.deepEqual(left(), []);
  },
};
F.useData(paths.resolveDataDir());
drive.ask(root()).then(() => cases[process.argv[2]]());
