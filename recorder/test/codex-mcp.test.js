'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const C = require('../lib/codex-mcp');
const P = require('../lib/paths');
const { acquire } = require('../lib/profile-lock');
const { privateReplace } = require('../lib/private-config');

// Every temporary folder these tests make goes when they end.
const made = [];
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
test.after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function home(text) {
  const dir = tmp('callmd-codex-mcp-');
  if (text !== undefined) fs.writeFileSync(path.join(dir, 'config.toml'), text);
  const data = P.realFolder(tmp('callmd-owner-'));
  const env = { CODEX_HOME: dir, CALL_MD_STANDALONE_DATA: data };
  const h = { dir, env, data, current: TOKEN, active: true, read: () => fs.readFileSync(path.join(dir, 'config.toml'), 'utf8'), note: C.memoryNote() };
  h.note.write({ added_final_newline: false });
  h.profile = { dir: data, id: P.profileId(data), kind: 'standalone' };
  return h;
}
const NODE = { file: '/opt/homebrew/bin/node', version: '22.22.2' };
const SCRIPT = '/Applications/Call.md.app/Contents/Resources/app/plugin/scripts/mcp-desktop.mjs';
const TOKEN = 'a'.repeat(48);
function connection(h, extra = {}) {
  return C.createConnection({
    data: h.data, kind: 'standalone', script: SCRIPT, node: () => NODE, env: h.env, note: h.note,
    tokens: { current: (who) => who === 'codex' ? h.current : null, issue: () => (h.current = TOKEN), revoke: () => { h.current = null; } },
    enabled: () => h.active, save: (on) => { h.active = on; return true; }, revokeGrant() {}, ...extra,
  });
}
const add = (h, { node = NODE, ...extra } = {}) => connection(h, { node: () => node, ...extra }).change('add');
const remove = (h) => connection(h).change('off');
const state = (h) => connection(h).status().state;

test('Node.js 22.12 or newer only', () => {
  for (const v of ['v22.12.0', '22.22.2', 'v23.0.0', 'v24.1.0']) assert.equal(C.nodeOk(v), true, v);
  for (const v of ['v22.11.9', 'v20.18.0', '', 'node', null]) assert.equal(C.nodeOk(v), false, String(v));
});

test('findNode asks each node found for its version and takes the first new enough one', () => {
  const asked = [];
  const r = C.findNode({ platform: 'linux', env: { PATH: '/a:/b:/c' }, exists: (f) => /^\/[abc]\//.test(f), version: (f) => (asked.push(f), f.startsWith('/a/') ? 'v20.1.0' : f.startsWith('/b/') ? 'v22.12.1' : 'v24.0.0') });
  assert.deepEqual(r, { file: '/b/node', version: '22.12.1' });
  assert.deepEqual(asked, ['/a/node', '/b/node']);
  assert.equal(C.findNode({ platform: 'linux', env: { PATH: '/a' }, exists: () => false }), null);
});

test('the entry carries Codex\'s own token, and adding keeps every other byte of the file', () => {
  const before = 'model = "gpt-5"\r\n\r\n# my servers\r\n[mcp_servers.videodb]\r\nurl = "https://mcp.videodb.io"\r\n';
  const h = home(before);
  assert.deepEqual(add(h), { ok: true });
  const after = h.read();
  assert.ok(after.startsWith(before));
  assert.ok(after.slice(before.length) === C.entryText(NODE.file, SCRIPT, TOKEN, '\r\n', h.profile), 'in the file\'s own line endings');
  assert.ok(C.parseToml(after).mcp_servers['call-md'].env.CALL_MD_ASSISTANT_TOKEN === TOKEN);
  assert.equal(state(h), 'owned');
  add(h);
  assert.ok(h.read() === after, 'again: nothing changes');
  assert.deepEqual(remove(h), { ok: true });
  assert.equal(h.read(), before, 'removed: the file is byte for byte as before');
});

test('a file without a final newline gets one only for the entry, and gets it back without', () => {
  for (const before of ['model = "gpt-5"', 'a = 1\n\n\n', '', '# only a comment']) {
    const h = home(before);
    add(h);
    remove(h);
    assert.equal(h.read(), before, JSON.stringify(before));
  }
});

test('bringing the entry up to date replaces only Call.md\'s bytes, with tables and comments after it', () => {
  const tail = '\n# theirs\n[mcp_servers.other]\ncommand = "x"\n';
  const h = home(`a = 1\n${C.entryText(NODE.file, SCRIPT, TOKEN)}${tail}`);
  add(h);
  assert.ok(h.read() === `a = 1\n${C.entryText(NODE.file, SCRIPT, TOKEN, '\n', h.profile)}${tail}`);
});

test('a call-md server Call.md didn\'t write is never touched, however it is spelled', () => {
  for (const before of [
    '[mcp_servers.call-md]\ncommand = "mine"\n',
    '[mcp_servers."call-md"]\ncommand = "mine"\n',
    '[ "mcp_servers" . \'call-md\' ]\ncommand = "mine"\n',
    'mcp_servers.call-md.command = "mine"\n',
    '[mcp_servers]\ncall-md = { command = "mine" }\n',
    '[mcp_servers]\n"call-md".command = "mine"\n',
    `${C.MARK}\n[mcp_servers.call-md]\ncommand = "x"\n\n[mcp_servers.call-md.env]\nX = "1"\n`,
  ]) {
    const h = home(before);
    assert.equal(state(h), 'other', before);
    assert.deepEqual(add(h), { ok: false, reason: 'other' }, before);
    assert.deepEqual(remove(h), { ok: false, reason: 'other' }, before);
    assert.equal(h.read(), before);
  }
});

test('anything uncertain is refused, never guessed: a file that doesn\'t read, mcp_servers inline, or Call.md\'s table holding more', () => {
  for (const before of [
    'a = "unterminated\n',
    'x = """never closed\n',
    'mcp_servers = { other = { command = "x" } }\n',
    '[[mcp_servers]]\nname = "x"\n',
    `${C.MARK}\n[mcp_servers.call-md]\ncommand = "x"\nmine = "keep me"\n`,
    `${C.MARK}\n[mcp_servers.call-md]\ncommand = "x"\n# my note\nargs = ["y"]\n`,
  ]) {
    const h = home(before);
    assert.deepEqual(add(h), { ok: false, reason: 'uncertain' }, before);
    assert.equal(h.read(), before);
  }
  // A comment after Call.md's keys belongs to what follows, and stays when the entry goes.
  const noted = home(`a = 1\n${C.entryText(NODE.file, SCRIPT, TOKEN)}# my note\n`);
  assert.deepEqual(remove(noted), { ok: true });
  assert.equal(noted.read(), 'a = 1\n# my note\n');
  // A marker inside a multi-line string is text, not Call.md's: Turn off leaves it alone.
  const quoted = `notes = """\n${C.MARK}\n[mcp_servers.call-md]\ncommand = "x"\n"""\n`;
  const h = home(quoted);
  assert.equal(state(h), 'none');
  assert.deepEqual(remove(h), { ok: true });
  assert.equal(h.read(), quoted);
  add(h);
  remove(h);
  assert.equal(h.read(), quoted, 'and adding then removing beside it leaves it as it was');
});

test('the whole file is checked before an edit: a table or key defined twice is refused', () => {
  for (const before of [
    'a = 1\na = 2\n',
    '[x]\nb = 1\n[x]\nc = 2\n',
    'x.y = 1\n[x.y]\nz = 2\n',
    't = { a = 1, a = 2 }\n',
    'model = invalid\n',
    'model = "gpt-5"\nmodel = "gpt-4"\n',
    'n = 1__0\n',
    'when = 2026-13\n',
    'when = 2026-02-29\n',
    'when = 2026-13-01\n',
    't = 24:75:99\n',
    't = 2026-12-21T15:00:00+33:00\n',
    '[mcp_servers.other]\ncommand = "x"\ncommand = "y"\n',
  ]) {
    const h = home(before);
    assert.deepEqual(add(h), { ok: false, reason: 'uncertain' }, before);
    assert.equal(h.read(), before);
  }
  // Arrays of tables may repeat keys, one per table.
  const h = home('[[p]]\nn = 1\n[[p]]\nn = 2\n');
  assert.deepEqual(add(h), { ok: true });
  // Every kind of value TOML allows still reads.
  const ok = home('a = true\nb = -17\nc = 0xDEAD_beef\nd = 0o755\ne = 0b1010\nf = 6.02e23\ng = -inf\nh = 1979-05-27T07:32:00Z\ni = 07:32:00\nj = 1_000\nk = 2026-12-21 15:00:00Z\nl = 2024-02-29\nm = [2026-12-21 15:00:00Z, 2]\n');
  assert.deepEqual(add(ok), { ok: true });
});

test('a key someone added to Call.md\'s env makes the entry not Call.md\'s: refused, never deleted', () => {
  const ours = C.entryText(NODE.file, SCRIPT, TOKEN).replace(' }\n', ', MINE = "keep" }\n');
  const h = home(`a = 1\n${ours}`);
  assert.equal(state(h), 'other');
  assert.deepEqual(add(h), { ok: false, reason: 'other' });
  assert.deepEqual(remove(h), { ok: false, reason: 'other' });
  assert.equal(h.read(), `a = 1\n${ours}`);
});

test('the parsed tree also decides: a key in Call.md\'s env however it was written (a subtable, a dotted key) makes the entry not Call.md\'s', () => {
  const ours = C.entryText(NODE.file, SCRIPT, TOKEN);
  assert.deepEqual(C.serverInTree(C.parseToml(ours)), { envOnlyToken: true });
  for (const extra of [`mcp_servers.call-md.env.MY_PREF = "keep"\n`]) {
    const before = `${extra}${ours}`;
    const h = home(before);
    assert.notDeepEqual(add(h), { ok: true }, extra);
    assert.equal(h.read(), before, 'never deleted');
  }
  assert.deepEqual(C.serverInTree(C.parseToml('[mcp_servers.call-md]\ncommand = "x"\nenv = { CALL_MD_ASSISTANT_TOKEN = "t", MY_PREF = "1" }\n')), { envOnlyToken: false });
  assert.equal(C.serverInTree(C.parseToml('[mcp_servers.other]\ncommand = "x"\n')), null);
});

test('a Windows path is written exactly', () => {
  const h = home('a = 1\n');
  const node = { file: 'C:\\Program Files\\nodejs\\node.exe', version: '22.22.0' };
  add(h, { node, script: 'C:\\Users\\me\\AppData\\Local\\Programs\\call-md\\resources\\app\\plugin\\scripts\\mcp-desktop.mjs' });
  assert.match(h.read(), /command = "C:\\\\Program Files\\\\nodejs\\\\node\.exe"\n/);
  const back = C.lex(h.read());
  assert.ok(back.some((s) => s.kind === 'header' && s.path.join('.') === 'mcp_servers.call-md'));
});

test('without Node.js 22.12 nothing is written', () => {
  const h = home();
  assert.deepEqual(add(h, { node: null }), { ok: false, reason: 'node' });
  assert.equal(fs.existsSync(path.join(h.dir, 'config.toml')), false);
});

test('a linked config.toml or Codex folder is never written, for Add or Turn off', { skip: process.platform === 'win32' && 'links need privileges on Windows' }, () => {
  const h = home();
  const real = path.join(h.dir, 'real.toml');
  fs.writeFileSync(real, 'a = 1\n');
  fs.symlinkSync(real, path.join(h.dir, 'config.toml'));
  assert.deepEqual(add(h), { ok: false, reason: 'link' });
  assert.deepEqual(remove(h), { ok: false, reason: 'link' });
  assert.equal(fs.readFileSync(real, 'utf8'), 'a = 1\n');
  const elsewhere = home(`a = 1\n`);
  const linked = path.join(tmp('callmd-codex-link-'), 'codex');
  fs.symlinkSync(elsewhere.dir, linked);
  for (const action of ['add', 'off']) assert.deepEqual(connection(h, { env: { CODEX_HOME: linked } }).change(action), { ok: false, reason: 'link' });
  assert.equal(elsewhere.read(), 'a = 1\n');
});

test('a change made while Call.md writes is kept: the write is dropped, not the other writer\'s', () => {
  const h = home('a = 1\n');
  const realRename = fs.renameSync;
  const realWrite = fs.writeFileSync;
  let raced = false;
  fs.writeFileSync = function (file, ...rest) {
    const r = realWrite.call(this, file, ...rest);
    if (!raced && typeof file === 'number') {
      raced = true;
      realWrite.call(this, path.join(h.dir, 'config.toml'), 'a = 2\n');
    }
    return r;
  };
  try {
    assert.deepEqual(add(h), { ok: false, reason: 'changed' });
  } finally {
    fs.writeFileSync = realWrite;
    fs.renameSync = realRename;
  }
  assert.equal(h.read(), 'a = 2\n');
  assert.deepEqual(fs.readdirSync(h.dir).filter((f) => f.endsWith('.tmp')), [], 'no temporary file left');
});

test('two profiles, including equal labels and copied credentials, never silently switch owners', () => {
  for (const [first, second] of [['plugin', 'standalone'], ['standalone', 'plugin'], ['other', 'other']]) {
    const h = home();
    const a = connection(h, { kind: first });
    const b = connection(h, { kind: second, data: tmp('callmd-owner-b-'), script: '/other/script', note: C.memoryNote() });
    assert.ok(a.change('add').ok);
    const original = h.read();
    assert.ok(a.status().added);
    assert.equal(b.status().added, false);
    assert.deepEqual(b.change('refresh'), { ok: true, skipped: true });
    assert.deepEqual(b.change('add'), { ok: false, reason: 'foreign', kind: first === second ? 'other' : first });
    fs.rmdirSync(h.data);
    assert.equal(b.change('add').reason, 'foreign', 'a removed owner cannot be silently claimed');
    assert.ok(h.read() === original);
  }
});

test('the same profile can refresh and remove its entry after a change of app label', () => {
  const h = home();
  assert.ok(add(h).ok);
  const script = '/updated/script';
  const reopened = connection(h, { kind: 'plugin', script });
  assert.equal(reopened.status().state, 'owned');
  assert.deepEqual(reopened.change('refresh'), { ok: true });
  assert.ok(h.read() === C.entryText(NODE.file, script, TOKEN, '\n', h.profile));
  assert.ok(reopened.status().canTurnOff);
  assert.deepEqual(reopened.change('off'), { ok: true });
  assert.ok(!h.read());
});

test('an edited or unverifiable legacy command prevents adoption and removal', () => {
  for (const program of [NODE, null]) {
    const original = C.entryText(program ? '/edited/node' : NODE.file, SCRIPT, TOKEN);
    const h = home(original);
    const c = connection(h, { node: () => program });
    assert.equal(c.status().state, 'unverified');
    assert.deepEqual(c.change('refresh'), { ok: true, skipped: true });
    assert.equal(c.change('add').reason, 'unverified');
    assert.equal(c.change('off').ok, false);
    assert.ok(h.read() === original);
  }
});

test('legacy proof needs an independent receipt, matching script, unambiguous key and original destination', () => {
  const legacy = C.entryText(NODE.file, SCRIPT, TOKEN);
  for (const extra of [
    { note: C.memoryNote() }, { data: tmp('callmd-copy-') }, { script: '/elsewhere' },
    { tokens: { current: () => TOKEN } }, { tokens: { current: () => null } },
  ]) {
    const h = home(legacy);
    const c = connection(h, extra);
    assert.equal(c.status().canTurnOff, false);
    assert.equal(c.change('add').reason, 'unverified');
    assert.equal(c.change('refresh').skipped, true);
    assert.ok(h.read() === legacy);
  }
  const h = home(legacy);
  h.active = false;
  assert.deepEqual(connection(h).status(), { state: 'owned', added: false, canTurnOff: true });
  assert.ok(remove(h).ok);
  assert.ok(!h.read());
  const fresh = home(legacy);
  assert.ok(connection(fresh).change('refresh').ok);
  assert.ok(fresh.read().startsWith('# Added by Call.md v2 owner='));
  const edited = fresh.read().replace('command = ', 'command  = ');
  fs.writeFileSync(path.join(fresh.dir, 'config.toml'), edited);
  assert.equal(add(fresh).reason, 'unverified');
  assert.ok(fresh.read() === edited);
});

test('a failed final check rolls back only the unchanged first Add and allows retry', (t) => {
  const { renameSync, lstatSync } = fs;
  let file, failNext, edit;
  t.mock.method(fs, 'renameSync', (from, to) => {
    renameSync(from, to);
    if (to === file && failNext === false) failNext = true;
  });
  t.mock.method(fs, 'lstatSync', (name, ...args) => {
    if (name === file && failNext) {
      failNext = null;
      if (edit) fs.writeFileSync(file, '# external edit\n');
      throw new Error('final check failed');
    }
    return lstatSync(name, ...args);
  });
  for (edit of [false, true]) {
    const h = home('# original\n');
    h.current = null;
    h.active = false;
    h.note = C.memoryNote();
    file = path.join(h.dir, 'config.toml');
    failNext = false;
    assert.equal(add(h).reason, edit ? 'changed' : 'write');
    assert.ok(!h.current && !h.active);
    assert.deepEqual(h.note.read(), {});
    assert.ok(h.read() === (edit ? '# external edit\n' : '# original\n'));
    assert.ok(add(h).ok);
    assert.equal(state(h), 'owned');
  }
});

test('one lock covers settings, competing cleanup, rollback and a refresh delayed past Turn off', () => {
  const h = home('a = 1\n');
  const other = connection(h);
  let collision;
  const c = connection(h, { save: () => { collision = other.change('off'); return false; } });
  assert.equal(c.change('add').reason, 'settings');
  assert.equal(collision.reason, 'busy');
  assert.ok(h.read() === 'a = 1\n');
  assert.ok(add(h).ok);
  const delayed = connection(h, { node: () => { assert.ok(remove(h).ok); return NODE; } });
  assert.ok(delayed.change('refresh').skipped);
  assert.ok(h.read() === 'a = 1\n');
  assert.ok(!h.current);
});

test('lock recovery handles an empty slot, dead holders and uncertain liveness without deleting a successor', () => {
  const dir = path.join(tmp('callmd-lock-'), 'slot');
  fs.mkdirSync(dir);
  const old = acquire(dir);
  assert.ok(old);
  const error = (code) => () => { throw Object.assign(new Error(), { code }); };
  for (const code of ['EPERM', 'EACCES', 'EBUSY', 'EINVAL']) assert.equal(acquire(dir, error(code)), null);
  const successor = acquire(dir, error('ESRCH'));
  assert.ok(successor);
  old();
  assert.equal(acquire(dir, () => true), null);
  successor();
  assert.ok(!fs.existsSync(dir));
});

test('a sharing violation on publish never authorizes takeover', (t) => {
  const dir = path.join(tmp('callmd-lock-'), 'slot');
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error(), { code: 'EPERM' }); });
  assert.equal(acquire(dir, () => assert.fail('must not probe on rename failure')), null);
  assert.ok(!fs.existsSync(dir));
});

test('the config is private before writing and after replacement, even if the old file was public', { skip: process.platform === 'win32' }, () => {
  const h = home('# public\n');
  const file = path.join(h.dir, 'config.toml');
  fs.chmodSync(file, 0o644);
  privateReplace(file, '# private\n', () => {
    const name = fs.readdirSync(h.dir).find((f) => f.endsWith('.tmp'));
    assert.equal(fs.statSync(path.join(h.dir, name)).mode & 0o777, 0o600);
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => privateReplace(file, 'ignored', () => assert.fail(), {
    platform: 'win32', acl: () => { throw new Error('unsafe'); },
  }), /unsafe/);
  assert.ok(h.read() === '# private\n');
});

test('errors disclose no config content or raw exception message', () => {
  const h = home();
  const c = connection(h, { note: { read: () => { throw new Error('private contents'); } } });
  assert.deepEqual(c.change('add'), { ok: false, reason: 'write' });
  assert.throws(() => C.parseToml('bad = private-contents'), { message: 'config.toml: invalid document' });
});

test('interrupted cleanup survives relaunch, grants no access and cannot remove edited bytes', () => {
  for (const edit of [false, true]) {
    const h = home();
    assert.ok(add(h).ok);
    const original = h.read();
    const c = connection(h, { save: () => { throw new Error('interrupted after revoke'); } });
    assert.ok(!c.change('off').ok);
    const after = connection(h);
    assert.deepEqual(after.status(), { state: 'cleanup', added: false, canTurnOff: true });
    assert.ok(after.change('refresh').skipped);
    if (edit) {
      const changed = original.replace('command = ', 'command  = ');
      fs.writeFileSync(path.join(h.dir, 'config.toml'), changed);
      assert.equal(after.status().canTurnOff, false);
      assert.equal(after.change('off').ok, false);
      assert.ok(h.read() === changed);
    } else {
      assert.equal(after.change('off').ok, true);
      assert.ok(!h.read());
    }
  }
});
