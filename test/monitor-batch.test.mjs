// The live feed's batching when CALL_MD_LIVE_BATCH_SEC is not a number: it falls back to a minute
// (the first lines after 20 seconds) instead of never sending by time. In its own file because it
// waits 20 seconds, so it runs beside the other tests. [CL-78]

import '../recorder/test/temp.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { meetingsOf, meetingFolder, plainEnv } from './sim/helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-batch-')));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a batch setting that is not a number falls back to the default timing [CL-78]', async () => {
  const data = tmp();
  const work = tmp();
  const id = '2026-10-31-0900-standup';
  const dir = meetingFolder(meetingsOf(data), id);
  fs.mkdirSync(dir, { recursive: true });
  const startedAt = Date.now() - 1000;
  const events = path.join(dir, 'events.jsonl');
  fs.writeFileSync(events, `${JSON.stringify({ t: 'started', ts: startedAt })}\n`);
  fs.writeFileSync(path.join(data, 'current.json'), JSON.stringify({ meeting_id: id, dir, title: 'Standup', started_at: new Date(startedAt).toISOString(), source: 'cli' }));
  fs.writeFileSync(path.join(data, 'follow.json'), JSON.stringify({ entries: [{ dir: work, mode: 'meeting', meeting_id: id, at: startedAt - 1000 }] }));
  const env = plainEnv(data, { CALL_MD_LIVE_BATCH_SEC: 'abc', CALL_MD_MONITOR_POLL_MS: '200' });
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'monitor.mjs'), '--data', data], { cwd: work, env });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  try {
    await wait(1000);
    fs.appendFileSync(events, `${JSON.stringify({ ts: Date.now(), t: 'transcript', src: 'me', text: 'Hello there.', start: Date.now() - 1000, end: Date.now() })}\n`);
    await wait(8000);
    assert.doesNotMatch(out, /Hello there/, 'the first batch waits up to 20 seconds');
    const end = Date.now() + 16_000;
    while (!/Hello there/.test(out) && Date.now() < end) await wait(250);
  } finally {
    child.kill();
  }
  assert.match(out, /Call\.md live \[\d\d:\d\d-\d\d:\d\d\] \(quoted speech\) \| You: "Hello there\."/);
});
