'use strict';

/**
 * Drives with other rules, on any disk. CALLMD_FAKE_DRIVE names one:
 *   mac      exFAT on macOS: a file gets another (here negative) number with its first bytes, and has a
 *            "._name" file beside it that comes and goes with it
 *   windows  FAT32 on Windows: the number is the entry's place in its folder, so another folder or a name
 *            of another length gives another number
 *   linux    FAT32 on Linux: one mode for the whole drive, and numbers handed out as files are looked at
 *   private  the same, mounted for its owner only, so only a refused mode change shows it
 *   share    a share on Windows of such a drive: the try goes well and the calls folder keeps its number, but a
 *            call's folder and its files get another one at every look
 *   nameless a RAM disk on Windows that can't say a real path
 *   refuses  nothing can be tried out on it
 */
const fs = require('node:fs');
const path = require('node:path');

const kind = process.env.CALLMD_FAKE_DRIVE;
const real = { ...fs };
const looks = change => {
  for (const name of ['lstatSync', 'fstatSync', 'statSync']) fs[name] = (...args) => { const s = real[name](...args); return s && change(s); };
};

if (kind === 'mac') {
  const beside = file => path.join(path.dirname(file), '._' + path.basename(file));
  const named = file => typeof file === 'string' && !path.basename(file).startsWith('._');
  looks(s => {
    if (typeof s.ino === 'bigint' && s.isFile() && s.size === 0n) s.ino = -s.ino;
    return s;
  });
  const companion = file => { if (named(file) && real.existsSync(file) && !real.existsSync(beside(file))) real.writeFileSync(beside(file), 'x', { mode: 0o600 }); };
  fs.openSync = (file, ...args) => { const fd = real.openSync(file, ...args); if (/[wa]/.test(String(args[0]))) companion(file); return fd; };
  fs.writeFileSync = (file, ...args) => { real.writeFileSync(file, ...args); companion(file); };
  fs.appendFileSync = (file, ...args) => { real.appendFileSync(file, ...args); companion(file); };
  fs.unlinkSync = file => { real.unlinkSync(file); if (named(file)) real.rmSync(beside(file), { force: true }); };
  fs.renameSync = (from, to) => { real.renameSync(from, to); if (named(from) && real.existsSync(beside(from))) real.renameSync(beside(from), beside(to)); };
}

if (kind === 'windows') {
  const places = new Map(); // the disk's number -> this drive's
  let next = 900000000000n;
  looks(s => {
    if (typeof s.ino === 'bigint' && places.has(s.ino)) s.ino = places.get(s.ino);
    return s;
  });
  fs.renameSync = (from, to) => {
    const { ino } = real.lstatSync(from, { bigint: true });
    real.renameSync(from, to);
    if (path.dirname(from) !== path.dirname(to) || path.basename(from).length !== path.basename(to).length) places.set(ino, next++);
  };
}

if (kind === 'linux' || kind === 'private') {
  const mode = kind === 'linux' ? 0o755 : 0o700;
  let next = BigInt(process.pid) * 1000000n;
  looks(s => {
    if (typeof s.ino === 'bigint') {
      s.ino = next++;
      s.mode = (s.mode & ~0o777n) | BigInt(mode);
    } else s.mode = (s.mode & ~0o777) | mode;
    return s;
  });
  fs.chmodSync = () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); };
}

if (kind === 'share') {
  const SHARE = '\\\\server';
  const local = at => typeof at === 'string' && at.startsWith(SHARE) ? at.slice(SHARE.length) : at;
  for (const name of Object.keys(real)) {
    if (name.endsWith('Sync')) fs[name] = Object.assign((...args) => real[name](...args.map(local)), real[name]);
  }
  fs.realpathSync.native = at => SHARE + real.realpathSync.native(local(at));
  let next = 900000000000n;
  for (const name of ['lstatSync', 'statSync']) fs[name] = (at, ...args) => {
    const s = real[name](local(at), ...args);
    if (typeof s?.ino === 'bigint' && /[\\/]\d{4}-\d\d-\d\d-\d{4}-/.test(String(at))) s.ino = next++;
    return s;
  };
}

if (kind === 'nameless') fs.realpathSync.native = () => { throw Object.assign(new Error('refused'), { code: 'EISDIR' }); };

if (kind === 'refuses') {
  const { mkdirSync } = fs;
  fs.mkdirSync = (dir, ...args) => {
    if (path.basename(String(dir)).startsWith('.callmd-test-')) throw Object.assign(new Error('refused'), { code: 'EACCES' });
    return mkdirSync(dir, ...args);
  };
}
