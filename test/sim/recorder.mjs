// Test harness only: stands in for Electron running recorder/main.js, so the installer, the
// session hook and the CLI can be run on Linux. On "macOS" the fake open(1) starts it with
// --sim-app <app>: then it goes through the starter copied into that app (boot.js), the way
// Call.md.app does. It keeps one instance per data folder, writes recorder.json, answers
// GET /status from <data>/sim-recorder.json (status, meeting, busy, last_meeting, refuse_quit,
// start_delay_ms, and routes: fixed replies by path) and quits on POST /quit. It records what it was
// started with in <data>/sim-started.jsonl.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let args = process.argv.slice(2);
const appAt = args.indexOf('--sim-app');
let starter = null;
if (appAt >= 0) {
  const app = args[appAt + 1];
  args = args.filter((_, i) => i !== appAt && i !== appAt + 1);
  const here = path.join(app, 'Contents', 'Resources', 'app');
  if (!fs.existsSync(path.join(here, 'boot.js'))) starter = 'none'; // plain Electron.app: its default app runs main.js as given
  else {
    const boot = require(path.join(here, 'boot.js'));
    const plan = boot.planStart(['/sim/Electron', ...args], here);
    starter = plan.main ? 'started' : `${plan.refused ? 'refused' : plan.removed ? 'removed' : 'not started'}: ${plan.reason}`;
    if (!plan.main) {
      if (plan.dataDir) fs.appendFileSync(path.join(plan.dataDir, 'sim-started.jsonl'), `${JSON.stringify({ starter, args })}\n`);
      process.exit(0);
    }
    args = plan.argv.slice(1);
  }
}
const get = (k) => {
  const a = args.find((x) => x.startsWith(`--${k}=`));
  return a ? a.slice(k.length + 3) : null;
};
const main = args.find((a) => /[\\/]recorder[\\/]main\.js$/.test(a)) || null;
const data = get('data-dir');
if (!data) process.exit(0); // run without arguments (a test runner picking up this file): nothing to do
const control = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(data, 'sim-recorder.json'), 'utf8'));
  } catch {
    return {};
  }
};
let version = process.env.SIM_RECORDER_VERSION || '0.0.0';
if (!process.env.SIM_RECORDER_VERSION && main) {
  try {
    version = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(main)), '.claude-plugin', 'plugin.json'), 'utf8')).version;
  } catch {
    // keep 0.0.0
  }
}
fs.mkdirSync(path.join(data, 'electron'), { recursive: true });
const single = path.join(data, 'electron', 'sim-instance.json');
try {
  const held = JSON.parse(fs.readFileSync(single, 'utf8'));
  process.kill(held.pid, 0);
  process.exit(0); // a second instance quits, like requestSingleInstanceLock
} catch {
  // no other instance
}
fs.writeFileSync(single, JSON.stringify({ pid: process.pid }));
const env = Object.fromEntries(['VIDEO_DB_BASE_URL', 'CALL_MD_AUTH_ISSUER', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].filter((k) => k in process.env).map((k) => [k, process.env[k]]));
fs.appendFileSync(path.join(data, 'sim-started.jsonl'), `${JSON.stringify({ pid: process.pid, starter, main, runtime: get('runtime'), version, env })}\n`);

function quit() {
  try {
    const cur = JSON.parse(fs.readFileSync(path.join(data, 'recorder.json'), 'utf8'));
    if (cur.pid === process.pid) fs.unlinkSync(path.join(data, 'recorder.json'));
  } catch {
    // gone
  }
  try {
    fs.unlinkSync(single);
  } catch {
    // gone
  }
  process.exit(0);
}

setTimeout(() => {
  const token = crypto.randomBytes(24).toString('hex');
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end('{"error":"unauthorized"}');
      return;
    }
    const c = control();
    if (req.url === '/status') {
      const base = { status: c.status || 'idle', meeting: c.meeting || null, last_meeting: c.last_meeting || null, version };
      res.end(JSON.stringify({ ...base, busy: Boolean(c.busy) }));
      return;
    }
    if (req.url === '/quit') {
      if (c.refuse_quit) {
        res.end('{"ok":false,"busy":true}');
        return;
      }
      res.end('{"ok":true}');
      setTimeout(quit, 50);
      return;
    }
    if (c.routes && c.routes[req.url]) {
      res.end(JSON.stringify(c.routes[req.url]));
      return;
    }
    res.end('{"ok":true}');
  });
  srv.listen(0, '127.0.0.1', () => {
    // Like main.js: the program and the runtime it runs from (an "old recorder" may be given a runtime that is not there).
    const runtime = get('runtime');
    const info = { pid: process.pid, exe: process.execPath, port: srv.address().port, token, version, ...(runtime && fs.existsSync(runtime) ? { runtime } : {}), started_at: new Date().toISOString(), data_dir: data };
    const tmp = path.join(data, `recorder.json.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(info));
    fs.renameSync(tmp, path.join(data, 'recorder.json'));
  });
}, Number(control().start_delay_ms || 0));
process.on('SIGTERM', quit);
setTimeout(quit, Number(process.env.SIM_RECORDER_LIFETIME_MS || 60_000)).unref();
