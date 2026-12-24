'use strict';

// A drive like exFAT mounted on macOS, on any disk: a file gets another (here negative) number with
// its first bytes, and has a "._name" file beside it that comes and goes with it.
const fs = require('node:fs');
const path = require('node:path');

const real = { ...fs };
const beside = file => path.join(path.dirname(file), '._' + path.basename(file));
const named = file => typeof file === 'string' && !path.basename(file).startsWith('._');
const renumber = s => {
  if (s && typeof s.ino === 'bigint' && s.isFile() && s.size === 0n) s.ino = -s.ino;
  return s;
};
fs.lstatSync = (...args) => renumber(real.lstatSync(...args));
fs.fstatSync = (...args) => renumber(real.fstatSync(...args));
const companion = file => { if (named(file) && real.existsSync(file) && !real.existsSync(beside(file))) real.writeFileSync(beside(file), 'x', { mode: 0o600 }); };
fs.openSync = (file, ...args) => { const fd = real.openSync(file, ...args); if (/[wa]/.test(String(args[0]))) companion(file); return fd; };
fs.writeFileSync = (file, ...args) => { real.writeFileSync(file, ...args); companion(file); };
fs.appendFileSync = (file, ...args) => { real.appendFileSync(file, ...args); companion(file); };
fs.unlinkSync = file => { real.unlinkSync(file); if (named(file)) real.rmSync(beside(file), { force: true }); };
fs.renameSync = (from, to) => { real.renameSync(from, to); if (named(from) && real.existsSync(beside(from))) real.renameSync(beside(from), beside(to)); };
