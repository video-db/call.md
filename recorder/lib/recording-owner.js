'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Gate = require('./meeting-guard');
const Info = require('./meeting-info');
const { token, abandoned, stat, fail } = require('./meeting-lock');

function read(c) {
  const file = path.join(c.dir, Gate.RECORDING);
  const s = stat(file);
  if (!s) return null;
  if (!s.isFile() || s.nlink !== 1n) fail();
  return fs.readFileSync(file, 'utf8');
}
function marker(c, info) {
  return JSON.stringify({ owner: token(), source: c.source, id: c.id, started: info.started_at, session: info.capture_session_id });
}
function matches(c, info, saved) {
  return saved.source === c.source && saved.id === c.id && saved.started === info.started_at &&
    saved.session === info.capture_session_id && (!info.meeting_id || info.meeting_id === c.id);
}
function begin(c, info) {
  const claim = marker(c, info);
  fs.writeFileSync(path.join(c.dir, Gate.RECORDING), claim, { mode: 0o600, flag: 'wx', flush: true });
  Info.publish(c, path.join(c.dir, 'info.json'), null, info, () => verify(c, claim));
  return claim;
}
function verify(c, claim) {
  if (!claim || read(c) !== claim) fail('ESTALE');
}
function release(c, claim) {
  verify(c, claim);
  fs.unlinkSync(path.join(c.dir, Gate.RECORDING));
}

// A missing claim cannot prove a legacy recorder has died. Prove death
// outside the gate, then compare the original claim again before takeover.
function recover(id, info) {
  const source = Info.witness(info);
  const raw = Gate.withMutation(id, read, source);
  if (!raw) return info.status === 'recording' ? false : true;
  const saved = JSON.parse(raw);
  if (!abandoned(saved.owner)) return false;
  return Gate.withMutation(id, c => {
    verify(c, raw);
    const current = Info.read(path.join(c.dir, 'info.json'));
    if (!matches(c, current, saved) || current.status !== info.status) return false;
    if (current.status !== 'recording') {
      release(c, raw);
      return true;
    }
    const claim = marker(c, current);
    Gate.replace(c, path.join(c.dir, Gate.RECORDING), claim, () => verify(c, raw));
    return claim;
  }, source);
}

function ended(id, claim, event) {
  return Gate.withMutation(id, c => {
    verify(c, claim);
    const file = path.join(c.dir, 'events.jsonl');
    const raw = fs.readFileSync(file, 'utf8');
    if (raw && !raw.endsWith('\n')) fail();
    const events = raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
    if (!events.some(row => row.t === 'ended')) {
      fs.appendFileSync(file, JSON.stringify(event) + '\n', { flag: 'a', mode: 0o600 });
      events.push(event);
    }
    return events;
  });
}

module.exports = { begin, verify, release, recover, ended };
