'use strict';
// Test harness only: run the call-md scripts as if on another computer.
// Loaded with NODE_OPTIONS=--require; the CALL_MD_SIM_* variables say what to pretend.
const os = require('os');
const env = process.env;
if (env.CALL_MD_SIM_PLATFORM) Object.defineProperty(process, 'platform', { value: env.CALL_MD_SIM_PLATFORM });
if (env.CALL_MD_SIM_ARCH) Object.defineProperty(process, 'arch', { value: env.CALL_MD_SIM_ARCH });
if (env.CALL_MD_SIM_RELEASE) os.release = () => env.CALL_MD_SIM_RELEASE;
if (env.CALL_MD_SIM_NODE) Object.defineProperty(process.versions, 'node', { value: env.CALL_MD_SIM_NODE });

// Faults a test asks for, in the process that builds the app. A path may start with "*" to match any
// path that ends with the rest ("*/old.app").
//   SIM_FAIL_RENAME_FROM=<code>:<path>  renaming that path fails with that code (macOS App Management says EPERM)
//   SIM_FAIL_RENAME_TO=<code>:<path>    renaming onto that path fails with that code
//   SIM_KILL_RENAME_TO=<path>           the process dies at the first rename onto that path (a power cut in the swap)
const fs = require('fs');
const path = require('path');
const split = (v) => {
  const i = v.indexOf(':');
  return [v.slice(0, i), v.slice(i + 1)];
};
const matches = (p, want) => (want.startsWith('*') ? String(p).endsWith(want.slice(1)) : path.resolve(String(p)) === path.resolve(want));
const fail = (code, what) => Object.assign(new Error(`${code}: operation not permitted, ${what}`), { code });
if (env.SIM_FAIL_RENAME_FROM || env.SIM_FAIL_RENAME_TO || env.SIM_KILL_RENAME_TO) {
  const rename = fs.renameSync;
  fs.renameSync = function renameSync(from, to) {
    for (const [name, side] of [['SIM_FAIL_RENAME_FROM', from], ['SIM_FAIL_RENAME_TO', to]]) {
      if (!env[name]) continue;
      const [code, want] = split(env[name]);
      if (matches(side, want)) throw fail(code, `rename '${from}' -> '${to}'`);
    }
    if (env.SIM_KILL_RENAME_TO && matches(to, env.SIM_KILL_RENAME_TO)) process.kill(process.pid, 'SIGKILL');
    return rename.apply(this, arguments);
  };
}

// SIM_ADDON=ok|broken: a stand-in disk addon (test/sim/disk-addons.mjs) loads as the real one for a Mac would, or not at all.
if (env.SIM_ADDON) {
  const refuse = (code) => Object.assign(new Error(`callmd-disk-addon: ${code} (0)`), { code, system: 0 });
  process.dlopen = (mod) => {
    if (env.SIM_ADDON !== 'ok') throw new Error('dlopen: no suitable image found');
    mod.exports.moveExclusive = (from, to, who) => {
      if (typeof from !== 'string' || typeof to !== 'string' || !who) throw refuse('EINVAL');
      const st = fs.lstatSync(from, { bigint: true });
      if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1n) || st.dev !== who.dev || st.ino !== who.ino) throw refuse('ECHANGED');
      if (fs.lstatSync(to, { throwIfNoEntry: false })) throw refuse('EEXIST');
      fs.renameSync(from, to);
    };
    mod.exports.verifyVolume = (dir) => {
      if (typeof dir !== 'string') throw refuse('EINVAL');
      fs.lstatSync(dir);
    };
  };
}
