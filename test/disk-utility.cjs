'use strict';

// Uses the disk addon in an Electron utility process, where the app will run it. No window, no app code, a temporary profile.
//   CALL_MD_ANALYTICS=0 electron test/disk-utility.cjs <callmd_disk.node>
// Prints what scripts/lib/disk-probe.cjs answered, and ends with 0 only when every step passed.

const { app, utilityProcess } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ADDON, TARGETS } = require('../recorder/lib/disk-native.js');
const { disk } = require('../recorder/lib/release.json');

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-disk-utility-')));
app.setPath('userData', path.join(root, 'profile'));
app.dock?.hide();

const finish = (code, text) => {
  process.stdout.write(`${text}\n`, () => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    app.exit(code);
  });
};

app.whenReady().then(() => {
  const bytes = fs.readFileSync(process.argv.at(-1));
  const key = `${process.platform}-${process.arch}`;
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.mkdirSync(path.join(root, 'runtime', 'native'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'runtime', ADDON), bytes);
  fs.writeFileSync(path.join(root, 'release.json'), JSON.stringify({ disk: { ...disk, targets: { ...disk.targets, [key]: { path: TARGETS[key], sha256 } } } }));
  const child = utilityProcess.fork(path.join(__dirname, '..', 'scripts', 'lib', 'disk-probe.cjs'), [path.join(root, 'runtime'), path.join(root, 'release.json'), path.join(root, 'work')], { stdio: 'inherit' });
  let done = false;
  const end = (code, text) => {
    if (done) return;
    done = true;
    child.kill();
    finish(code, text);
  };
  child.once('message', async (answer) => {
    const { probeSteps } = await import('../scripts/lib/disk-package.mjs');
    const passed = answer.native === 'available' && answer.digest === sha256 && !answer.failed && answer.steps.join() === probeSteps(process.platform).join();
    end(passed ? 0 : 1, JSON.stringify({ electron: process.versions.electron, node: process.versions.node, process: 'utility', analytics: process.env.CALL_MD_ANALYTICS === '0' ? 'off' : 'not set', ...answer }));
  });
  child.once('exit', (code) => end(1, `the utility process ended with ${code} and no answer`));
  setTimeout(() => end(1, 'no answer in 30 s'), 30_000);
}).catch((e) => finish(1, e.message));
