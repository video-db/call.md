'use strict';

// The journal can hold the last readable copy of a transcript. Never pass
// content in arguments, use the general JSON writer or log a storage error.
const fs = require('node:fs');
const path = require('node:path');
const { hash, randomUUID } = require('node:crypto');
const acl = require('./delete-acl');
const P = require('./paths');

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const stage = new RegExp('^\\.delete-([0-9a-f]{64})-(' + uuid + ')-' + uuid + '\\.tmp$');
const validGeneration = new RegExp('^' + uuid + '$');

function check(ok) {
  if (!ok) throw new Error('Unverified deletion checkpoint');
}

function stat(file) {
  return fs.lstatSync(P.userPath(file), { bigint: true, throwIfNoEntry: false });
}

function fingerprint(s) {
  return [s.dev, s.ino, s.birthtimeNs].join(':');
}

function privateStat(s, dir = false) {
  check(dir ? s?.isDirectory() : s?.isFile() && s.nlink === 1n);
  if (process.platform !== 'win32') {
    check(s.uid === BigInt(process.getuid()) && (s.mode & 0o7777n) === (dir ? 0o700n : 0o600n));
  }
}

// Cache only a verified Windows file version. ACL updates change ctime.
const checked = new Map();
const version = s => s && fingerprint(s) + ':' + s.ctimeNs;

// A synchronous recheck inside a probe must never start a fresh timeout.
let deadline;
function within(end, operation) {
  const previous = deadline;
  deadline = end;
  try { return operation(); } finally { deadline = previous; }
}

function preflight(file, end) {
  if (!acl.enabled()) return;
  const s = stat(file);
  if (!s) return;
  const dir = path.dirname(file), parent = stat(dir);
  privateStat(parent, true);
  privateStat(s);
  if (checked.get(dir) === version(parent) && checked.get(file) === version(s)) return;
  return acl.probe(file, end).then(() => {
    if (performance.now() >= end || version(stat(dir)) !== version(parent) || version(stat(file)) !== version(s)) throw acl.busy();
    if (checked.size > 128) checked.clear();
    checked.set(dir, version(parent));
    checked.set(file, version(s));
  });
}

function verify(file, dir = false, create = false) {
  const s = stat(file);
  privateStat(s, dir);
  if (acl.enabled()) {
    const key = version(s);
    if (create || checked.get(file) !== key) {
      // A crash before ACL setup can leave an empty directory or
      // an empty reserved stage. Never repair a populated checkpoint.
      const repair = dir ? !fs.readdirSync(file).length : s.size === 0n && stage.test(path.basename(file));
      acl.run(file, repair, undefined, deadline);
      const installed = stat(file);
      check(fingerprint(installed) === fingerprint(s));
      if (checked.size > 128) checked.clear();
      checked.set(file, version(installed));
    }
  }
  return s;
}

function read(file) {
  if (!stat(file)) return null;
  verify(path.dirname(file), true);
  const before = verify(file);
  const entry = JSON.parse(fs.readFileSync(P.userPath(file), 'utf8'));
  check(fingerprint(verify(file)) === fingerprint(before));
  check(P.isMeetingId(entry.id) && path.basename(file) === hash('sha256', entry.id) + '.json' &&
    validGeneration.test(entry.generation) && ['prepared', 'restoring', 'page', 'media', 'local', 'cleanup'].includes(entry.phase));
  // A saved status answer can only complete a job in this confirmation.
  // Render and download jobs never return an asset for deletion.
  check(Array.isArray(entry.jobs) && entry.resolved && typeof entry.resolved === 'object' && !Array.isArray(entry.resolved));
  const jobs = new Map(entry.jobs);
  check(jobs.size === entry.jobs.length);
  for (const [key, asset] of Object.entries(entry.resolved)) {
    const job = jobs.get(key);
    check(job && key === hash('sha256', job.kind + ':' + job.url));
    check(asset === null || (['upload', 'export'].includes(job.kind) && typeof asset === 'string' && /^[a-zA-Z0-9_-]+$/.test(asset)));
  }
  return entry;
}

function current(file, entry) {
  const saved = read(file);
  check(saved && saved.generation === entry.generation && saved.serial === entry.serial);
  // A serial alone cannot detect a changed target under the same generation.
  // Do not repeatedly serialize the transcript during local cleanup.
  const binding = ({ display, ...rest }) => JSON.stringify(rest);
  check(binding(saved) === binding(entry));
  return saved;
}

// Keep the verifier and the writer together so a failed check cannot
// fall through to a different platform's write path.
function writeStage(tmp, data, platform = process.platform, secure = acl.run) {
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let original;
  try {
    original = fs.fstatSync(fd, { bigint: true });
    privateStat(original);
    if (platform !== 'win32') {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    }
  } finally {
    fs.closeSync(fd);
  }
  check(fingerprint(stat(tmp)) === fingerprint(original));
  if (platform === 'win32') {
    secure(tmp, true, data, deadline);
    const written = stat(tmp);
    check(fingerprint(written) === fingerprint(original) && written.size === BigInt(data.length));
    checked.set(tmp, version(written));
  }
  return original;
}

function save(file, entry, patch) {
  const dir = path.dirname(file);
  const created = fs.mkdirSync(P.userPath(dir), { recursive: true, mode: 0o700 });
  verify(dir, true, !!created);
  const next = { ...entry, ...patch, serial: (entry.serial || 0) + 1 };
  const tmp = path.join(dir, '.delete-' + path.basename(file, '.json') + '-' + entry.generation + '-' + randomUUID() + '.tmp');
  const data = Buffer.from(JSON.stringify(next));
  const original = module.exports.writeStage(tmp, data);
  if (entry.serial) current(file, entry);
  else check(!stat(file));
  check(fingerprint(verify(tmp)) === fingerprint(original));
  fs.renameSync(tmp, file);
  // Publication commits the intent. A failed readback must stop work,
  // but cannot turn an installed confirmation into a rejection.
  Object.assign(entry, next);
  check(fingerprint(verify(file)) === fingerprint(original));
}

// A first-write orphan has no authority. Only the private stage itself
// may be reclaimed. Never promote its contents or consume a newer intent.
function sweep(file, entry) {
  const dir = path.dirname(file);
  if (!stat(dir)) return;
  verify(dir, true);
  const list = () => fs.readdirSync(dir).filter(name => {
    const match = stage.exec(name);
    return match && match[1] + '.json' === path.basename(file) && (!entry || match[2] === entry.generation);
  });
  for (const name of list()) {
    const tmp = path.join(dir, name);
    if (entry) current(file, entry);
    else check(!stat(file));
    verify(tmp);
    fs.unlinkSync(tmp);
  }
  check(!list().length);
}

module.exports = { preflight, within, check, stat, fingerprint, read, current, save, sweep, stage, writeStage };
