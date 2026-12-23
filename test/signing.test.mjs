// Release signing (scripts/build-standalone.mjs finish, notarize; scripts/lib/signing.mjs): with the
// Developer ID every piece of code is signed inside out under the hardened runtime with a secure
// timestamp, then notarised and stapled; without it, ad hoc as before.
import '../recorder/test/temp.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { notaryProfileProblem } from '../scripts/release-preflight.mjs';
import { finish, codeToSign, notarize, runtimePackages } from '../scripts/build-standalone.mjs';
import { signingIdentity, isDeveloperIdRequirement, developerIdRequirement, SIGNING_NAME, TEAM_ID } from '../scripts/lib/signing.mjs';

const require = createRequire(import.meta.url);

const calls = (answers = {}) => {
  const list = [];
  return {
    list,
    run: (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      list.push(line);
      for (const [start, answer] of Object.entries(answers)) if (line.startsWith(start)) return typeof answer === 'function' ? answer(line) : answer;
      return '';
    },
  };
};

test('notary preflight advises unlocking the Mac without exposing keychain output', () => {
  const fake = calls({
    '/usr/bin/xcrun notarytool history --keychain-profile': () => { throw new Error('No Keychain password item found'); },
  });
  assert.equal(notaryProfileProblem(fake.run),
    'The notary profile could not be read. It may still be present. Have the owner unlock the Mac and retry while their session is active.');
  assert.equal(notaryProfileProblem(calls().run), null);
});

const machO = (file, magic = 'cffaedfe00000000') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(magic, 'hex'));
};

test('the Developer ID is the team the updater accepts, and only a valid identity with that exact name is used', () => {
  assert.equal(TEAM_ID, require('../recorder/lib/updates.js').DEVELOPER_ID_TEAM);
  assert.equal(SIGNING_NAME, `Developer ID Application: SPEXT LABS INDIA PRIVATE LIMITED (${TEAM_ID})`);
  const hash = 'A'.repeat(40);
  assert.deepEqual(signingIdentity({ find: () => `  1) ${hash} "${SIGNING_NAME}"\n     1 valid identities found\n` }), { hash, team: TEAM_ID });
  assert.equal(signingIdentity({ find: () => `  1) ${hash} "Call.md Release Signing"\n` }), null, 'the old self-signed certificate is no release identity');
  assert.equal(signingIdentity({ find: () => `  1) ${hash} "Developer ID Application: Someone Else (ABCDE12345)"\n` }), null);
});

test('a requirement counts as Developer ID only with Apple\'s markers and this team', () => {
  assert.ok(isDeveloperIdRequirement(`designated => ${developerIdRequirement('com.videodb.call-md')}`));
  assert.ok(!isDeveloperIdRequirement('designated => identifier "com.videodb.call-md" and certificate root = H"7b4727d78dd2e47db2073fd73ce6cf9ad5a751c4"'));
  assert.ok(!isDeveloperIdRequirement(developerIdRequirement('com.videodb.call-md').replace(TEAM_ID, 'ABCDE12345')));
  assert.ok(!isDeveloperIdRequirement('designated => cdhash H"0a1b"'));
});

test('with the Developer ID: every piece of code is signed on its own, deepest first, then the app, all with the hardened runtime and a timestamp', () => {
  const app = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-sign-')), 'Call.md.app');
  const res = path.join(app, 'Contents', 'Resources');
  const capture = path.join(res, 'app', 'runtime', 'node_modules', 'videodb', 'bin', 'VideoDBCapture.app');
  const captureExe = path.join(capture, 'Contents', 'MacOS', 'capture');
  const captureLib = path.join(capture, 'Contents', 'MacOS', 'librecorder.dylib');
  machO(captureExe);
  machO(captureLib);
  const native = path.join(res, 'app', 'runtime', 'node_modules', 'x', 'index.node');
  machO(native, 'cafebabe00000000');
  fs.writeFileSync(path.join(path.dirname(native), 'index.js'), 'module.exports = 1;');
  const framework = path.join(app, 'Contents', 'Frameworks', 'Electron Framework.framework');
  const frameworkExe = path.join(framework, 'Versions', 'A', 'Electron Framework');
  machO(frameworkExe);
  fs.symlinkSync('A', path.join(framework, 'Versions', 'Current'));
  fs.symlinkSync('Versions/Current/Electron Framework', path.join(framework, 'Electron Framework'));
  const helper = path.join(app, 'Contents', 'Frameworks', 'Call.md Helper.app');
  machO(path.join(helper, 'Contents', 'MacOS', 'Call.md Helper'));
  machO(path.join(app, 'Contents', 'MacOS', 'Electron'));

  const order = codeToSign(app);
  for (const code of [captureExe, captureLib, capture, native, framework, frameworkExe, helper]) assert.ok(order.includes(code), `${path.basename(code)} is signed`);
  assert.ok(!order.some((p) => p.endsWith(path.join('Versions', 'Current')) || p === path.join(framework, 'Electron Framework')), 'links are not signed twice');
  const at = (p) => order.indexOf(p);
  assert.ok(at(captureLib) < at(capture) && at(captureExe) < at(capture), 'the capture program\'s code before the capture program');
  assert.ok(at(frameworkExe) < at(framework), 'the framework\'s binary before the framework');
  assert.ok(!order.includes(app));

  const r = calls();
  assert.equal(finish({ app, version: '2.0.10', run: r.run, identity: { hash: 'ABC' }, entitlements: '/e.plist' }), 'developer-id');
  const signs = r.list.filter((l) => l.startsWith('codesign --force'));
  assert.equal(signs.length, order.length + 1);
  assert.ok(signs.every((l) => l.includes('--options runtime --timestamp --entitlements /e.plist --sign ABC ')), 'hardened runtime, secure timestamp, entitlements, the Developer ID');
  assert.ok(!signs.some((l) => l.includes('--deep') || l.includes('--timestamp=none') || l.includes('--keychain')));
  assert.ok(signs.at(-1).endsWith(` ${app}`), 'the app last, sealing them');
  assert.ok(r.list.includes(`codesign --verify --deep --strict ${app}`));
  assert.ok(!r.list.some((l) => l.includes('--sign -')), 'nothing ad hoc');
});

test('without it: ad hoc with the fixed identifier, as the app the plugin builds', () => {
  const r = calls();
  assert.equal(finish({ app: '/x/Call.md.app', version: '2.0.1', run: r.run }), 'adhoc');
  assert.ok(r.list.some((l) => /^codesign --force --sign - --requirements/.test(l)));
});

test('notarising: the app goes up as a zip, Accepted is stapled and checked, anything else stops the build with Apple\'s reasons', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'callmd-notary-'));
  const ok = calls({ 'xcrun notarytool submit': '{"id":"abc-1","status":"Accepted","message":"Processing complete"}\n' });
  assert.equal(notarize({ file: '/x/Call.md.app', work, run: ok.run, profile: 'p' }), 'abc-1');
  assert.ok(ok.list[0].startsWith(`ditto -c -k --keepParent /x/Call.md.app ${path.join(work, 'Call.md-notarize.zip')}`));
  assert.match(ok.list[1], /^xcrun notarytool submit .*Call\.md-notarize\.zip --keychain-profile p --wait --timeout 90m --output-format json$/);
  assert.deepEqual(ok.list.slice(2), ['xcrun stapler staple /x/Call.md.app', 'xcrun stapler validate /x/Call.md.app']);

  const dmg = calls({ 'xcrun notarytool submit': '{"id":"abc-2","status":"Accepted"}' });
  notarize({ file: '/x/Call.md.dmg', work, run: dmg.run, profile: 'p' });
  assert.match(dmg.list[0], /^xcrun notarytool submit \/x\/Call\.md\.dmg /, 'a disk image goes up as it is');

  const refused = calls({
    'xcrun notarytool submit': '{"id":"abc-3","status":"Invalid"}',
    'xcrun notarytool log': JSON.stringify({ issues: [{ path: 'Call.md.zip/Call.md.app/Contents/MacOS/x', message: 'The binary is not signed.' }] }),
  });
  assert.throws(() => notarize({ file: '/x/Call.md.app', work, run: refused.run, profile: 'p' }), /Invalid, submission abc-3\): .*The binary is not signed/);
  assert.ok(!refused.list.some((l) => l.includes('stapler')), 'nothing refused is stapled');

  // The connection to Apple drops after the upload: the build waits on that submission, never uploads twice.
  const dropped = calls({
    'xcrun notarytool submit': () => {
      const error = new Error('xcrun exited with code 1: Could not connect to the server. https://appstoreconnect.apple.com/notary/v2/submissions/6b8cbca3-63e8-4004-91df-cc26cb12fa48?');
      error.stdout = '';
      throw error;
    },
    'xcrun notarytool wait': '{"id":"6b8cbca3-63e8-4004-91df-cc26cb12fa48","status":"Accepted"}',
  });
  assert.equal(notarize({ file: '/x/Call.md.app', work, run: dropped.run, profile: 'p' }), '6b8cbca3-63e8-4004-91df-cc26cb12fa48');
  assert.equal(dropped.list.filter((l) => l.startsWith('xcrun notarytool submit')).length, 1);
  assert.ok(dropped.list.some((l) => l.startsWith('xcrun notarytool wait 6b8cbca3-63e8-4004-91df-cc26cb12fa48 --keychain-profile p')));
  assert.ok(dropped.list.includes('xcrun stapler staple /x/Call.md.app'));

  // The upload itself times out (no submission exists): it is sent again, and stops after three tries.
  let uploads = 0;
  const flaky = calls({
    'xcrun notarytool submit': () => {
      uploads += 1;
      if (uploads === 1) {
        const error = new Error('xcrun exited with code 1: HTTPClientError.deadlineExceeded');
        error.stdout = '';
        throw error;
      }
      return '{"id":"abc-9","status":"Accepted"}';
    },
  });
  assert.equal(notarize({ file: '/x/Call.md.app', work, run: flaky.run, profile: 'p' }), 'abc-9');
  assert.equal(uploads, 2);
  const down = calls({ 'xcrun notarytool submit': () => { const e = new Error('xcrun exited with code 1: offline'); e.stdout = ''; throw e; } });
  assert.throws(() => notarize({ file: '/x/Call.md.app', work, run: down.run, profile: 'p' }), /offline/);
  assert.equal(down.list.filter((l) => l.startsWith('xcrun notarytool submit')).length, 3);
});

test('the app carries the packages the recorder reaches, never Electron\'s download chain', () => {
  const recorder = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-'));
  for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(new URL('../recorder/' + file, import.meta.url), path.join(recorder, file));
  const { packages, known } = runtimePackages(recorder);
  assert.ok(packages.has('node_modules/videodb'));
  assert.ok(packages.has('node_modules/ws'), 'the SDK\'s own dependencies');
  for (const left of ['node_modules/electron', 'node_modules/@electron/get', 'node_modules/@electron-internal/extract-zip', 'node_modules/sumchecker']) {
    assert.ok(known.has(left) && !packages.has(left), `${left} stays out`);
  }
});
