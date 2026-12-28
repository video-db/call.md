'use strict';

/**
 * Who may write into a call's folder. The app's source is read for every use of the store's write functions, and for
 * every direct use of fs to write: whatever isn't guarded by a writer's name, and whatever can't be told, has to be
 * in one of the lists below with its reason.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { folders, record } = require('./call-fixture.cjs');
const store = require('../lib/store');
const Gate = require('../lib/meeting-guard');
const Info = require('../lib/meeting-info');
const { CallWrites } = require('../lib/call-writes');

const ROOT = path.join(__dirname, '..', '..');
const A = '2026-01-01-1010-a-call';

// Not part of the app: they build and publish it.
const TOOLS = /^scripts\/((build-|publish-|release-|bump-|next-|assemble-|check-)|lib\/(release-version|disk-))/;

function sources() {
  const files = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const name = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!['node_modules', 'test', 'dist', 'vendor'].includes(entry.name)) walk(name);
      } else if (/\.[cm]?js$/.test(entry.name) && !TOOLS.test(name)) files[name] = fs.readFileSync(path.join(ROOT, name), 'utf8');
    }
  };
  walk('recorder');
  walk('scripts');
  return files;
}

function scan(files) {
  const run = spawnSync(process.execPath, ['--expose-internals', path.join(__dirname, 'write-scan.cjs')],
    { input: JSON.stringify({ writers: [...store.WRITERS], files }), encoding: 'utf8', maxBuffer: 1e8, timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

/** How often each entry is there, for lists that must match exactly. */
const counted = keys => {
  const all = {};
  for (const key of keys.sort()) all[key] = (all[key] || 0) + 1;
  return all;
};

// A file whose place says that it isn't in a call: one of the data folder's own (lib/paths.js layout), or one with a
// fixed name in the data or runtime folder.
const ELSEWHERE = /^(L|this\.paths|rec\.paths)\.(state|current|upcoming|recorderJson|index)$|^path\.join\((DATA|dataDir|runtime), '[\w.-]+\.json'\)$/;

const UNNAMED = {
  // The data folder, under a variable's name.
  "recorder/lib/disk-note.js writeJson path.join(this.dataDir, 'disk-module.json')": [1, 'the note that the disk module is in use, in the data folder'],
  'recorder/lib/call-files.js writeJson hintFile': [1, 'the list of rows still to be added, in the data folder'],
  'recorder/lib/recording-owner.js writeJson proofFile': [2, 'what current.json said at launch, in the data folder'],
  'recorder/lib/clip-attempt.js writeJson file': [1, "a clip's receipt under media/ in the data folder: the line above it takes info.json"],
  'recorder/lib/media-job.js writeJson store.writeJson, passed on': [1, "how a receipt under media/ is written: its only target is the receipt's own file"],
  'recorder/lib/recorder.js writeJson file': [2, 'follow.json and owed.json in the data folder'],
  'recorder/lib/recorder.js writeJson notice': [1, 'private-page-notice.json in the data folder'],
  'recorder/lib/credentials.js writeFileAtomic file': [2, 'the sealed sign-in, in the data folder'],
  'recorder/lib/secret-file.js writeFileAtomic file': [1, 'the key of the sealed sign-in, in the data folder'],
  'recorder/lib/local-mcp.js writeJson f': [1, "the assistants' tokens, in the data folder"],
  'recorder/lib/settings.js writeJson writeJson, passed on': [1, 'settings.json in the data folder'],
  'recorder/main.js writeJson file': [1, "the reminders' state, in the data folder"],
  'recorder/main.js writeJson codexReceipt': [1, "the note of Codex's entry, in the data folder"],
  'recorder/main.js writeFileAtomic file': [1, "the assistant's copy of the extension, in the data folder"],
  'recorder/main.js writeFileAtomic icon': [1, "the shortcut's icon, in the data folder"],
  'scripts/lib/common.mjs writeFileAtomic file': [1, "the install lock's beat, in the data folder"],
  'scripts/lib/common.mjs writeJson file': [2, 'install.json and launch.json in the data folder'],
  'scripts/lib/common.mjs writeJson diskRepairFile(dataDir)': [1, 'in the data folder'],
  'scripts/lib/common.mjs writeJson appStateFile(dataDir)': [1, 'in the data folder'],
  'scripts/lib/common.mjs writeJson launchStateFile(dataDir)': [2, 'in the data folder'],
  'scripts/lib/common.mjs writeJson followFile(dataDir)': [2, 'in the data folder'],
  'scripts/monitor.mjs writeJson beatFile': [1, "the monitor's beat, in the data folder"],
  // A call's folder.
  'recorder/lib/review.js writeFileAtomic md': [1, 'writeReview, which only tests call: the app writes this file on the call thread'],
  // Delete, which is off in this version.
  'recorder/lib/call-delete.js writeJson this.file(id)': [1, "a Delete's journal, in the data folder"],
  'recorder/lib/call-delete.js writeJson file': [1, 'puts the record back when the folder of a deleted call could not be removed. Delete is off'],
};

const UNKNOWN = {
  "recorder/boot/boot.js | require(path.basename(__dirname) === 'app' ? './paths.js' : '../lib/paths.js')": 'lib/paths.js either way',
  'recorder/boot/boot.js | require(plan.main)': "starts the app's main.js, which is read itself",
  "recorder/boot/standalone.js | require(path.join(here, 'plugin', 'recorder', 'lib', 'paths.js'))": 'lib/paths.js',
  'recorder/boot/standalone.js | require(plan.main)': "starts the app's main.js, which is read itself",
  'recorder/lib/acp-host.js | import(pathToFileURL(adapter).href)': "an assistant's own adapter",
  'recorder/lib/call-thread.js | require(test.file)': "a test's own disk operations: the app passes no test",
  "recorder/lib/meetings-job.js | require('fs')": 'a default a test can replace: it removes run folders from the temp folder',
  "recorder/lib/updates.js | require('original-fs')": 'the updates folder, in the data folder',
  "recorder/lib/updates.js | require('node:fs')": 'the updates folder, in the data folder',
  "scripts/install-runtime.mjs | require(paths.userPath(path.join(dir, 'lib', 'installer.js')))": "the capture package's installer, for the runtime folder",
};

// Every direct use of fs to write, counted: a new one in any file makes this test fail until somebody has looked at it.
const GUARDED = 'inside the guard, or part of it';
const DATA = 'only the data, runtime or program folders';
const DIRECT = {
  'recorder/lib/meeting-guard.js': [19, GUARDED],
  'recorder/lib/meeting-lock.js': [5, GUARDED],
  'recorder/lib/recording-owner.js': [5, GUARDED],
  'recorder/lib/call-files.js': [2, GUARDED],
  'recorder/lib/call-log.js': [7, GUARDED + ': opened without creating, then checked'],
  'recorder/lib/call-thread.js': [5, 'wraps every operation to note its start and end'],
  'recorder/lib/drive.js': [11, "tries the drive out in a folder of its own beside the calls"],
  'recorder/lib/store.js': [17, 'the store itself'],
  'recorder/lib/pages.js': [8, "the page's lock folders, made in a folder that has to be there, and its replies, moved inside the guard"],
  'recorder/lib/recorder.js': [3, 'a start that failed removes its new folder inside the guard, and Quit flushes a log it opens without creating'],
  'recorder/lib/call-delete.js': [4, 'Delete, which is off in this version'],
  'recorder/lib/delete-disk.js': [3, "Delete's own folder and files in the data folder, and its marker beside the calls"],
  'recorder/lib/delete-journal.js': [5, "Delete's journal, in the data folder"],
  'recorder/lib/delete-steps.js': [9, 'Delete itself, under the lock of its call'],
  'recorder/lib/disk-trial.js': [2, 'a folder of its own in the data folder'],
  'recorder/lib/media-job.js': [1, "removes a receipt in the data folder"],
  'recorder/boot/boot.js': [2, DATA],
  'recorder/boot/standalone.js': [3, DATA],
  'recorder/lib/agent-skills.js': [7, "the assistants' own skill folders"],
  'recorder/lib/analytics.js': [6, DATA],
  'recorder/lib/app-icon.js': [1, DATA],
  'recorder/lib/claude-direct.js': [2, DATA],
  'recorder/lib/codex-mcp.js': [1, "Codex's own settings"],
  'recorder/lib/credentials.js': [1, DATA],
  'recorder/lib/disk-native.js': [1, DATA],
  'recorder/lib/log-files.js': [5, DATA],
  'recorder/lib/paths.js': [2, 'folders of a test run'],
  'recorder/lib/private-config.js': [4, DATA],
  'recorder/lib/profile-lock.js': [5, DATA],
  'recorder/lib/settings.js': [1, DATA],
  'recorder/lib/tidy.js': [1, DATA],
  'recorder/main.js': [18, DATA],
  'scripts/callmd.mjs': [2, DATA],
  'scripts/install-runtime.mjs': [19, DATA],
  'scripts/lib/common.mjs': [35, DATA],
  'scripts/monitor.mjs': [3, DATA],
  'scripts/session-start.mjs': [1, DATA],
};

test('Every write into a call names its writer', () => {
  const found = scan(sources());
  const unnamed = found.store.filter(one => !one.writer && !(one.target && ELSEWHERE.test(one.target) && !one.passed));
  const key = one => `${one.name} ${one.fn} ${one.target}${one.passed ? ', passed on' : ''}`;
  assert.deepEqual(counted(unnamed.map(key)), counted(Object.entries(UNNAMED).flatMap(([name, [times]]) => Array(times).fill(name))));
  assert.deepEqual([...new Set(found.unknown.map(one => `${one.name} | ${one.code}`))].sort(), Object.keys(UNKNOWN).sort());
  assert.deepEqual(new Set(found.store.map(one => one.writer).filter(Boolean)), store.WRITERS, 'every writer in the list writes');
});

test('Every direct write to the disk is in a file somebody has looked at', () => {
  const { fs: direct } = scan(sources());
  assert.deepEqual(counted(direct.map(one => one.name)), Object.fromEntries(Object.entries(DIRECT).map(([name, [times]]) => [name, times]).sort(([a], [b]) => a < b ? -1 : 1)));
});

// Each of these hides a write into a call from a plain search for store.writeJson(. The scan has to list every one.
const PLANTED = {
  'without a writer': "const store = require('./store'); store.writeJson(file, info);",
  'with an unknown writer': "const store = require('./store'); store.writeJson(file, info, undefined, { writer: 'somebody' });",
  'with a writer nobody can tell': "const store = require('./store'); store.writeJson(file, info, undefined, { writer: who });",
  'with options nobody can tell': "const store = require('./store'); store.writeJson(file, info, undefined, options);",
  'with a spread after the writer': "const store = require('./store'); store.writeJson(file, info, undefined, { writer: 'page', ...options });",
  'with spread arguments': "const store = require('./store'); store.writeJson(...args);",
  'the module under another name': "const disk = require('./store'); disk.writeJson(file, info);",
  'taken apart': "const { writeJson } = require('./store'); writeJson(file, info);",
  'taken apart and renamed': "const { writeJson: save } = require('./store'); save(file, info);",
  'taken apart with a rest': "const { readJson, ...rest } = require('./store'); rest.writeJson(file, info);",
  'taken apart later': "const store = require('./store'); const { writeJson } = store; writeJson(file, info);",
  'through a variable': "const store = require('./store'); const save = store.writeJson; save(file, info);",
  'a line with a writer nobody can tell': "const store = require('./store'); store.appendJsonLine(file, event, options);",
  'a line for a capture, without a writer': "const store = require('./store'); store.appendJsonLine(file, event, origin.read);",
  'as a callback': "const store = require('./store'); files.forEach(store.appendJsonLine);",
  'as a default': "const store = require('./store'); function save(write = store.writeJson) { write(file, info); }",
  'bound': "const store = require('./store'); const save = store.writeJson.bind(null, file);",
  'by a name in brackets': "const store = require('./store'); store['writeJson'](file, info);",
  'by a name put together': "const store = require('./store'); store['write' + 'Json'](file, info);",
  'by a name in a variable': "const store = require('./store'); const how = 'writeJson'; store[how](file, info);",
  'the store under a second name': "const store = require('./store'); const disk = store; disk[how](file, info);",
  'the store handed on': "const store = require('./store'); save(store);",
  'the store spread': "const store = require('./store'); const disk = { ...store };",
  'the store passed on by a module': "module.exports = require('./store');",
  'without a name for the module': "require('./store').writeJson(file, info);",
  'required under another name': "const load = require; load('./store').writeFileAtomic(file, text);",
  'a module nobody can tell': "const disk = require('./st' + 'ore');",
  'imported': { module: true, code: "import { writeJson as save } from './store.js'; save(file, info);" },
  'imported whole': { module: true, code: "import * as disk from './store.js'; disk.appendJsonLine(file, event);" },
  'exported again': { module: true, code: "export * from './store.js';" },
  'imported later': "import('./store.js').then(disk => disk.writeJson(file, info));",
  'fs under another name': "const { writeFileSync: save } = require('node:fs'); save(file, text);",
  'fs by a name in a variable': "const fs = require('node:fs'); fs[how](file, text);",
  'fs handed on': "const fs = require('node:fs'); save(fs);",
  'fs with promises': "const fs = require('node:fs'); fs.promises.writeFile(file, text);",
  'source that can not be read': 'const = ;',
};

test('The scan finds a write into a call however it is hidden', () => {
  const names = Object.keys(PLANTED);
  const files = Object.fromEntries(names.map(name => PLANTED[name].module ? [`${name}.mjs`, PLANTED[name].code] : [`${name}.js`, PLANTED[name]]));
  const found = scan(files);
  const listed = new Set([...found.store.filter(one => !one.writer), ...found.fs, ...found.unknown].map(one => one.name));
  assert.deepEqual(Object.keys(files).filter(name => !listed.has(name)), []);
  // And it doesn't list everything.
  const good = scan({ 'good.js': "const store = require('./store'); const HOW = { writer: 'page', strict: true }; store.writeJson(file, info, undefined, { ...HOW, tries: 1 }); store.readJson(file);" });
  assert.deepEqual([good.store.map(one => one.writer), good.fs, good.unknown], [['page'], [], []]);
});

/** requireWriters is for the whole process, so each use of it has a process of its own. */
function apart(at, code) {
  const run = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs'), path = require('node:path'), store = require('../lib/store');
    const dir = path.join(process.env.CALL_MD_MEETINGS_DIR, '${A}'), file = path.join(dir, 'info.json'), said = [];
    const failed = run => { try { run(); return null; } catch (error) { return error.code; } };
    const answer = (() => { ${code} })();
    console.log(JSON.stringify(answer));`], { cwd: __dirname, env: { ...process.env, CALL_MD_MEETINGS_DIR: at.root }, encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('A write that names no writer throws in a development run, and a release logs it once and saves it', () => {
  const at = folders();
  record(A);
  const file = path.join(at.root, A, 'info.json');
  const before = fs.readFileSync(file, 'utf8');
  assert.deepEqual(apart(at, `
    store.requireWriters({ throws: true, log: text => said.push(text) });
    return [failed(() => store.writeJson(file, { title: 'x' })), failed(() => store.appendJsonLine(path.join(dir, 'events.jsonl'), {})),
      failed(() => store.writeFileAtomic(path.join(dir, 'summary.md'), 'x')), failed(() => store.writeJson(path.join(dir, '..', 'index.json'), {})), said];`),
  ['EINVAL', 'EINVAL', 'EINVAL', null, []]);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(apart(at, `
    store.requireWriters({ throws: false, log: text => said.push(text) });
    const next = { ...store.readJson(file), title: 'Saved as before' };
    store.writeJson(file, next);
    store.writeJson(path.join(dir, 'other.json'), {});
    return [store.readJson(file).title, fs.existsSync(path.join(dir, 'other.json')), said];`),
  ['Saved as before', true, ['a write into a call did not name its writer']]);
  // Only the start of a recording makes a call's folder, in a release too.
  const other = path.join(at.root, '2026-01-02-1010-b-call');
  assert.deepEqual(apart(at, `
    store.requireWriters({ throws: false, log() {} });
    return [${JSON.stringify([other, path.join(other, 'media')])}.map(at => failed(() => store.ensureDir(at))), failed(() => store.ensureDir(path.join(dir, '..')))];`),
  [['EINVAL', 'EINVAL'], null]);
  assert.equal(fs.existsSync(other), false);
});

test('A write that names no writer never brings back a call that was deleted', () => {
  const at = folders();
  record(A);
  const dir = path.join(at.root, A);
  const tries = `[() => store.writeJson(file, {}), () => store.appendJsonLine(path.join(dir, 'events.jsonl'), {}), () => store.writeFileAtomic(path.join(dir, 'summary.md'), 'x')].map(failed)`;
  const release = 'store.requireWriters({ throws: false, log: text => said.push(text) });';
  // While it is being deleted: also where nothing asked for names.
  const marker = path.join(dir, Gate.MARKER);
  fs.writeFileSync(marker, '');
  assert.deepEqual(apart(at, `return ${tries};`), ['EBUSY', 'EBUSY', 'EBUSY']);
  assert.deepEqual(apart(at, `${release} return ${tries};`), ['EBUSY', 'EBUSY', 'EBUSY']);
  fs.rmSync(marker);
  fs.renameSync(dir, Gate.tombstonePath(A));
  assert.deepEqual(apart(at, `return ${tries};`), ['EBUSY', 'EBUSY', 'EBUSY']);
  assert.equal(fs.existsSync(dir), false);
  // Once it is gone.
  fs.rmSync(Gate.tombstonePath(A), { recursive: true });
  assert.deepEqual(apart(at, `${release} return ${tries};`), ['ENOENT', 'ENOENT', 'ENOENT']);
  assert.equal(fs.existsSync(dir), false);
});

// One case for every writer's name, tried by another process against a Delete stopped at each of its steps.
const TRIES = {
  export: "save('info.json', { ...info, x: 1 }, { writer, base: info, requires: ['export'] })",
  delivery: "save('delivery-tokens.json', { r: 1 }, { writer, info })",
  label: "save('info.json', { ...info, label: { named: true } }, { writer, base: info, requires: ['title'] })",
  page: `save('info.json', { ...info, page_step: 'x' }, { writer, base: info, strict: true, intent: true }), save('page-ack.json', { a: 1 }, { writer, info }),
    save('.page-reply-x.json', { a: 1 }, { writer, info, reply: true }), failed(() => store.appendJsonLine(path.join(dir, 'events.jsonl'), { t: 'page_created' }, { writer, info, reply: true }))`,
  clip: "save('info.json', { ...info, clips: [{ id: 1 }] }, { writer, base: info })",
  media: "save('info.json', { ...info, media_pending: 'x' }, { writer, base: info, intent: true })",
};
test('No writer on the list brings back a call or changes it, wherever its Delete stands', () => {
  assert.deepEqual(new Set(Object.keys(TRIES)), store.WRITERS, 'every writer has a case');
  /** What each try of each writer came to in another process, with what it had read before the Delete. */
  const tries = (at, info, names = Object.keys(TRIES)) => apart(at, `
    require('./call-fixture.cjs').tryNow(process.env.CALL_MD_MEETINGS_DIR);
    store.requireWriters({ throws: true, log() {} });
    const Info = require('../lib/meeting-info');
    const save = (name, value, options) => failed(() => store.writeJson(path.join(dir, name), value, undefined, options));
    const all = {};
    ${names.map(writer => `{ const writer = '${writer}', info = Info.restore(${JSON.stringify(Info.base(info))}, ${JSON.stringify(Info.witness(info))}); all[writer] = [${TRIES[writer]}]; }`).join('\n')}
    return all;`);
  const shot = dir => fs.existsSync(dir) ? fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]) : null;

  for (const writer of Object.keys(TRIES)) {
    const free = folders(), results = tries(free, record(A).read(), [writer])[writer];
    assert.deepEqual(results, results.map(() => null), `${writer} writes when nothing is deleted`);
  }

  const at = folders(), info = record(A).read(), dir = path.join(at.root, A), tomb = Gate.tombstonePath(A);
  const before = shot(dir);
  const refused = (what, there) => {
    const all = tries(at, info);
    for (const [writer, results] of Object.entries(all)) {
      assert.ok(results.length > 0);
      for (const code of results) assert.ok(['EBUSY', 'ENOENT', 'ESTALE'].includes(code), `${writer}, ${what}: ${code}`);
    }
    assert.deepEqual(shot(dir), there, what);
  };
  Gate.withDelete(A, c => {
    refused('Delete holds the call', before);
    fs.writeFileSync(c.marker, '');
    refused('marked, and still held', [[Gate.MARKER, ''], ...before].sort(([a], [b]) => a < b ? -1 : 1));
  });
  refused('marked, after a crash', [[Gate.MARKER, ''], ...before].sort(([a], [b]) => a < b ? -1 : 1));
  Gate.withDelete(A, c => {
    fs.renameSync(c.dir, c.tombstone);
    refused('moved away, and still held', null);
  });
  refused('moved away, after a crash', null);
  fs.rmSync(tomb, { recursive: true });
  refused('deleted', null);
});

test('The call thread asks for names as the main thread does', async t => {
  const at = folders();
  // No requireWriters in this process: the thread is told nothing either.
  const writes = new CallWrites({ dataDir: at.data });
  t.after(() => writes.close());
  await writes.start();
  assert.equal(writes.thread.naming, null);
  for (const throws of [true, false]) {
    const run = spawnSync(process.execPath, ['-e', `
      const store = require('../lib/store'), { CallWrites } = require('../lib/call-writes');
      store.requireWriters({ throws: ${throws}, log() {} });
      const writes = new CallWrites({ dataDir: ${JSON.stringify(at.data)} });
      writes.start().then(async () => { console.log(writes.mode, store.writersRequired(), writes.thread.naming); await writes.close(); });`],
    { cwd: __dirname, env: { ...process.env, CALL_MD_MEETINGS_DIR: at.root }, encoding: 'utf8', timeout: 20_000 });
    const how = throws ? 'throw' : 'log';
    assert.equal(run.stdout.trim(), `thread ${how} ${how}`, run.stderr);
  }
});
