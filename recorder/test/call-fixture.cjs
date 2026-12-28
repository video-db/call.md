'use strict';

/** A call being recorded, made with the app's own Start steps and no recorder around it. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Gate = require('../lib/meeting-guard');
const Claim = require('../lib/recording-owner');
const Info = require('../lib/meeting-info');
const drive = require('../lib/drive');
const { stat, identify } = require('../lib/file-id');
const { CallLog } = require('../lib/call-log');

const T0 = Date.parse('2026-01-01T10:10:00Z');

/** The app's own question about this drive, asked and answered at once. steady: another answer than the real one. */
function tryNow(calls, steady = drive.tryOut(fs.realpathSync.native(calls))) {
  const root = fs.realpathSync.native(calls);
  drive.take({ root, id: identify(stat(root)), steady });
}

function folders() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'calls-'));
  process.env.CALL_MD_MEETINGS_DIR = root;
  tryNow(root);
  return { root: fs.realpathSync.native(root), data: fs.mkdtempSync(path.join(os.tmpdir(), 'data-')) };
}

const line = (sec, src, text) => ({ t: 'transcript', ts: T0 + sec * 1000 + 500, src, text, start: T0 + (sec - 4) * 1000, end: T0 + sec * 1000 });
const TALK = [line(10, 'me', 'We should talk about the price.'), line(20, 'them', 'What does it cost for ten people?')];

/** Start: folder, claim, record and log. */
function record(id, { events = TALK, info = {} } = {}) {
  const row = { meeting_id: id, title: id.slice(16), title_source: 'time', status: 'recording', started_at: new Date(T0).toISOString(), ended_at: null,
    capture_session_id: 'cap-' + id, collection_id: 'c-1', attendees: [], watchers: [], clips: [], export: null, ...info };
  let log, claim, source;
  const dir = Gate.claimNew(id, c => {
    claim = Claim.begin(c, row);
    log = new CallLog(c, () => row);
    source = c.source;
    return c.dir;
  });
  for (const event of [{ t: 'started', ts: T0 }, ...events]) log.append(JSON.stringify(event));
  return { id, dir, log, claim, source, job: { id, source, session: row.capture_session_id, started: row.started_at },
    file: name => path.join(dir, name), read: () => Info.read(path.join(dir, 'info.json')), text: name => fs.readFileSync(path.join(dir, name), 'utf8') };
}

/** What a step has to know of a call, from its folder as it is now. */
function jobOf(id) {
  const dir = path.join(process.env.CALL_MD_MEETINGS_DIR, id);
  return { id, source: Gate.fingerprint(dir), ...Gate.whoIs(Info.read(path.join(dir, 'info.json'))) };
}

const END_SEC = 60;
const ending = { t: 'ended', ts: T0 + END_SEC * 1000, reason: 'user', duration_sec: END_SEC };
/** Stop, up to and including "ended", and the step that finishes the call. */
function finishing(call) {
  call.log.append(JSON.stringify(ending));
  return { ...call.job, claim: call.claim, ended: { ended_at: new Date(ending.ts).toISOString(), duration_sec: END_SEC, watchers: [], muted_spans: [] },
    exported: { status: 'pending' }, page: true };
}

/** Another process on this computer, with the same calls folder. */
function other(script, { data, timeout = 20000, env = {} } = {}) {
  const home = data || fs.mkdtempSync(path.join(os.tmpdir(), 'other-'));
  const code = `const fs = require('node:fs'), path = require('node:path'), F = require('./call-files'), Gate = require('./meeting-guard'), Claim = require('./recording-owner'), Info = require('./meeting-info');
    F.useData(${JSON.stringify(home)}); require(${JSON.stringify(__filename)}).tryNow(process.env.CALL_MD_MEETINGS_DIR); ${script}`;
  return spawnSync(process.execPath, ['-e', code], { cwd: path.join(__dirname, '../lib'), env: { ...process.env, CALL_MD_DEV: '1', HOME: home, CALL_MD_DATA: home, ...env }, encoding: 'utf8', timeout });
}

module.exports = { T0, TALK, END_SEC, ending, tryNow, folders, line, record, jobOf, finishing, other };
