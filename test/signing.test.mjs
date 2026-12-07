// Release signing (scripts/build-standalone.mjs finish, scripts/lib/signing.mjs): with Call.md's
// certificate every part is signed with it under the hardened runtime; without it, ad hoc as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { finish, nestedCode } from '../scripts/build-standalone.mjs';
import { withSigningKeychain } from '../scripts/lib/signing.mjs';

const calls = () => {
  const list = [];
  return { list, run: (cmd, args) => list.push([cmd, ...args].join(' ')) };
};

test('with the certificate: one deep signature under the hardened runtime and the entitlements, then a strict check', () => {
  const r = calls();
  const how = finish({ app: '/x/Call.md.app', version: '2.0.1', run: r.run, identity: { hash: 'ABC', keychain: '/k/call-md-signing.keychain-db' }, entitlements: '/e.plist' });
  assert.equal(how, 'certificate');
  const sign = r.list.find((l) => l.startsWith('codesign --force'));
  assert.match(sign, /--deep --options runtime --timestamp=none --entitlements \/e\.plist --keychain \/k\/call-md-signing\.keychain-db --sign ABC \/x\/Call\.md\.app$/);
  assert.ok(r.list.includes('codesign --verify --deep --strict /x/Call.md.app'));
  assert.ok(!r.list.some((l) => l.includes('--sign -')), 'nothing ad hoc');
});

test('with the certificate, the capture program and native modules in Contents/Resources are signed first, inside out, so nothing in the app stays ad hoc', () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-sign-')) + '/Call.md.app';
  const res = path.join(app, 'Contents', 'Resources');
  const capture = path.join(res, 'runtime', 'node_modules', 'videodb', 'bin', 'VideoDBCapture.app');
  fs.mkdirSync(path.join(capture, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(capture, 'Contents', 'MacOS', 'capture'), Buffer.from('cffaedfe00000000', 'hex'));
  const native = path.join(res, 'runtime', 'node_modules', 'x', 'index.node');
  fs.mkdirSync(path.dirname(native), { recursive: true });
  fs.writeFileSync(native, Buffer.from('cafebabe00000000', 'hex'));
  fs.writeFileSync(path.join(res, 'runtime', 'node_modules', 'x', 'index.js'), 'module.exports = 1;');
  assert.deepEqual(nestedCode(app), [native, capture].sort());
  const r = calls();
  finish({ app, version: '2.0.1', run: r.run, identity: { hash: 'ABC', keychain: '/k/k.keychain-db' }, entitlements: '/e.plist' });
  const signs = r.list.filter((l) => l.startsWith('codesign --force'));
  assert.equal(signs.length, 3);
  assert.ok(signs.slice(0, 2).every((l) => l.includes('--options runtime') && l.includes('--sign ABC')));
  assert.ok(signs.slice(0, 2).some((l) => l.endsWith(capture) && l.includes('--deep')), 'the capture program, whole');
  assert.ok(signs.slice(0, 2).some((l) => l.endsWith(native) && !l.includes('--deep')));
  assert.ok(signs[2].endsWith(` ${app}`), 'the app last, sealing them');
});

test('without it: ad hoc with the fixed identifier, as the app the plugin builds', () => {
  const r = calls();
  assert.equal(finish({ app: '/x/Call.md.app', version: '2.0.1', run: r.run }), 'adhoc');
  assert.ok(r.list.some((l) => /^codesign --force --sign - --requirements/.test(l)));
});

test('the keychain is on the search list only while signing, and the list is put back even when signing fails', () => {
  const seen = [];
  const security = (...args) => {
    seen.push(args.join(' '));
    return args.includes('-s') ? '' : '    "/Users/me/Library/Keychains/login.keychain-db"\n';
  };
  const identity = { hash: 'ABC', keychain: '/k/call-md.keychain-db' };
  assert.throws(() => withSigningKeychain(identity, () => { throw new Error('codesign failed'); }, { security }), /codesign failed/);
  assert.deepEqual(seen, [
    'list-keychains -d user',
    'list-keychains -d user -s /Users/me/Library/Keychains/login.keychain-db /k/call-md.keychain-db',
    'list-keychains -d user -s /Users/me/Library/Keychains/login.keychain-db',
  ]);
});
