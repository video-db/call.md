'use strict';

// One case on one drive. drives.cjs starts this with its folders on that drive.
if (process.env.CALLMD_FAKE_DRIVE) require('./fake-drive.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const paths = require('../lib/paths');
paths.assertTempDir(paths.meetingsRoot()); // never a real calls folder
fs.mkdirSync(paths.meetingsRoot(), { recursive: true });
const G = require('../lib/meeting-guard');
const { withoutCompanions } = require('../lib/file-id');

const id = '2026-01-01-1010-alpha';
const root = () => fs.realpathSync.native(paths.meetingsRoot());
const file = name => path.join(root(), id, name);
const save = (name, text, before = () => {}) => G.withMutation(id, c => G.replace(c, file(name), text, () => { G.check(c); before(); }));
const left = () => [root(), path.join(root(), id)].flatMap(dir => withoutCompanions(fs.readdirSync(dir)))
  .filter(name => name.startsWith('.callmd') && name !== '.callmd-writes');

const cases = {
  save() {
    G.claimNew(id, () => {});
    save('info.json', '{"a":1}');
    save('info.json', '{"a":2}');
    save('transcript.md', 'words');
    G.withIndex(id, c => G.updateIndexLocked(c, () => 'row'));
    assert.equal(fs.readFileSync(file('info.json'), 'utf8'), '{"a":2}');
    assert.equal(fs.readFileSync(path.join(root(), 'index.md'), 'utf8'), 'row');
    assert.deepEqual(left(), []);
  },
  die() { // killed with the gate, the list lock and a written stage in its hands
    G.withIndex(id, c => G.replace(c, file('info.json'), 'half', () => process.kill(process.pid, 'SIGKILL')));
  },
  crash() {
    G.claimNew(id, () => {});
    save('info.json', 'whole');
    const died = spawnSync(process.execPath, [__filename, 'die'], { env: process.env, encoding: 'utf8', timeout: 60000 });
    assert.ok(died.signal === 'SIGKILL' || (process.platform === 'win32' && died.status), died.stderr);
    assert.equal(left().length, 3, 'a gate, the list lock and an unfinished save: ' + left());
    assert.equal(fs.readFileSync(file('info.json'), 'utf8'), 'whole');
  },
  sweep() { // a later launch, maybe after the drive was mounted again
    save('info.json', 'later');
    G.withIndex(id, c => G.updateIndexLocked(c, () => 'row'));
    G.withMutation(id, c => G.sweepStages(id, c.source));
    assert.deepEqual(left(), []);
    assert.equal(fs.readFileSync(file('info.json'), 'utf8'), 'later');
  },
  kind() { // what the app takes this drive for, and that Delete goes by it
    G.claimNew(id, () => {});
    const steady = require('../lib/drive').steady(root());
    if (steady) G.withDelete(id, () => {});
    else assert.throws(() => G.withDelete(id, assert.fail), { code: 'ENOTSUP' });
    const list = fs.readdirSync(root()).filter(name => name.startsWith('.callmd-test') || name.startsWith('.callmd-drive'));
    assert.deepEqual(list, [], 'nothing of the try is left');
    process.stdout.write(steady ? 'steady' : 'plain');
  },
};
cases[process.argv[2]]();
