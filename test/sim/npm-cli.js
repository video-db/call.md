#!/usr/bin/env node
'use strict';
// Test harness only: npm for the installer tests (CALL_MD_NPM_CLI). "npm ci" lays down a tiny
// runtime: a videodb package with a capture installer shaped like the real one, and an electron
// package whose install.js makes Electron.app (with a fuse wire) and electron.exe.
// SIM_NPM=fail|integrity|silent (the cause only in npm's own log, like npm 10 offline), SIM_NPM_SLEEP_MS, SIM_ELECTRON=fail|stall and SIM_CAPTURE_URL change what happens.
// SIM_ELECTRON=noloader: Electron's unpacker does not load, as on a Windows without the Visual C++ Redistributable.
// Its downloader then gives a stand-in zip that tar.cjs reads; SIM_ELECTRON_GET=damaged|empty|offline|403|404 changes that.
// SIM_ELECTRON_ARCH=arm64|x64 gives Electron.app a program header for that Mac.

const fs = require('fs');
const path = require('path');

const log = (m) => process.env.SIM_LOG && fs.appendFileSync(process.env.SIM_LOG, `npm ${m}\n`);
log(`${process.argv.slice(2).join(' ')} cwd=${process.cwd()}`);
if (process.argv[2] !== 'ci') process.exit(0);
if (process.env.SIM_NPM_SLEEP_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.SIM_NPM_SLEEP_MS));
if (process.env.SIM_NPM === 'fail') {
  console.error('npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/electron failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org');
  process.exit(1);
}
if (process.env.SIM_NPM === 'integrity') {
  console.error('npm error code EINTEGRITY\nnpm error sha512-abc integrity checksum failed when using sha512');
  process.exit(1);
}

if (process.env.SIM_NPM === 'silent') {
  const dir = process.env.npm_config_logs_dir;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '2026-01-01T00_00_00_000Z-debug-0.log'), '149 http fetch GET https://registry.npmjs.org/ws/-/ws-8.23.2.tgz attempt 3 failed with ENOTFOUND\n150 verbose exit 1\n');
  console.error('npm error Exit handler never called!\nnpm error This is an error with npm itself. Please report this error at:\nnpm error   <https://github.com/npm/cli/issues>');
  process.exit(1);
}

const SIM = __dirname;
const nm = path.join(process.cwd(), 'node_modules');
fs.rmSync(nm, { recursive: true, force: true });
const write = (rel, text, mode) => {
  const f = path.join(nm, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  if (mode) fs.chmodSync(f, mode);
};

write('videodb/package.json', JSON.stringify({ name: 'videodb', version: '0.3.2', main: 'dist/index.js', exports: { '.': './dist/index.js', './capture': './dist/capture/index.js' }, binaryConfig: { baseUrl: 'sim', version: '0.0.0', checksums: {} } }));
write('videodb/dist/index.js', 'module.exports = { connect() { throw new Error("fake sdk"); } };\n');
write('videodb/dist/capture/index.js', 'module.exports = { CaptureClient: class {} };\n');
write(
  'videodb/lib/installer.js',
  `'use strict';
const fs = require('fs');
const path = require('path');
class Installer {
  constructor(config) { this.config = config; this.binDir = path.join(__dirname, '..', 'bin'); }
  getBinaryPath() {
    if (process.platform === 'darwin') return path.join(this.binDir, 'VideoDBCapture.app', 'Contents', 'MacOS', 'capture');
    return path.join(this.binDir, process.platform === 'win32' ? 'capture.exe' : 'capture');
  }
  async downloadFile() { throw new Error('the plain download should have been replaced'); }
  async install() {
    try {
      const url = process.env.SIM_CAPTURE_URL;
      fs.mkdirSync(this.binDir, { recursive: true });
      if (url) {
        const tar = path.join(this.binDir, 'capture.tar.gz');
        await this.downloadFile(url, tar);
        if (fs.readFileSync(tar, 'utf8') !== 'capture-ok') throw new Error('Checksum mismatch: expected abc, got def');
        fs.unlinkSync(tar);
      }
      const bin = this.getBinaryPath();
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, 'capture');
    } catch (error) {
      // Like the real one: it says so and carries on.
      console.warn(\`VideoDB Capture binary download failed (\${error.message}).\`);
    }
  }
}
module.exports = Installer;
`
);
write('electron/package.json', JSON.stringify({ name: 'electron', version: '42.11.18' }));
write(
  'electron/install.js',
  `'use strict';
const fs = require('fs');
const path = require('path');
if (process.env.SIM_LOG) fs.appendFileSync(process.env.SIM_LOG, 'electron install.js tmp=' + require('os').tmpdir() + '\\n');
if (process.env.SIM_ELECTRON === 'noloader') require('@electron-internal/extract-zip');
if (process.env.SIM_ELECTRON === 'fail') { console.error('HTTPError: Response code 403 (Forbidden) for https://github.com/electron/electron/releases/download/v42.11.18/electron-v42.11.18-darwin-arm64.zip'); process.exit(1); }
if (process.env.SIM_ELECTRON === 'stall') { setInterval(() => {}, 1000); return; }
const dist = path.join(__dirname, 'dist');
// like the real one: installed means the version file and the program are there
if (fs.existsSync(path.join(dist, 'version')) && fs.existsSync(path.join(dist, 'electron.exe')) && fs.existsSync(path.join(dist, 'Electron.app', 'Contents', 'MacOS', 'Electron'))) process.exit(0);
fs.rmSync(dist, { recursive: true, force: true });
const app = path.join(dist, 'Electron.app', 'Contents');
const framework = path.join(app, 'Frameworks', 'Electron Framework.framework');
fs.mkdirSync(path.join(app, 'MacOS'), { recursive: true });
fs.mkdirSync(path.join(framework, 'Versions', 'A'), { recursive: true });
fs.writeFileSync(path.join(app, 'Info.plist'), '<plist/>');
const cpu = { arm64: 0x0c, x64: 0x07 }[process.env.SIM_ELECTRON_ARCH];
fs.writeFileSync(path.join(app, 'MacOS', 'Electron'), cpu ? Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe, cpu, 0, 0, 1]), Buffer.alloc(64)]) : 'electron');
fs.writeFileSync(path.join(framework, 'Versions', 'A', 'Electron Framework'), Buffer.concat([Buffer.alloc(64, 7), Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'latin1'), Buffer.from([1, 9]), Buffer.from('101100011', 'latin1'), Buffer.alloc(64, 7)]));
fs.symlinkSync(path.join('Versions', 'A', 'Electron Framework'), path.join(framework, 'Electron Framework'));
fs.writeFileSync(path.join(dist, 'electron.exe'), '#!/bin/sh\\nexec node ${JSON.stringify(path.join(SIM, 'recorder.mjs'))} "$@"\\n');
fs.chmodSync(path.join(dist, 'electron.exe'), 0o755);
fs.writeFileSync(path.join(dist, 'version'), '42.11.18');
`
);
if (process.env.SIM_ELECTRON === 'noloader') {
  const zip = JSON.stringify({ 'electron.exe': `#!/bin/sh\nexec node ${JSON.stringify(path.join(SIM, 'recorder.mjs'))} "$@"\n`, version: '42.11.18' });
  const sum = require('crypto').createHash('sha256').update(zip).digest('hex');
  write('electron/checksums.json', JSON.stringify({ 'electron-v42.11.18-win32-x64.zip': sum }));
  write('@electron-internal/extract-zip/package.json', JSON.stringify({ name: '@electron-internal/extract-zip', version: '1.0.8', main: 'index.js' }));
  // The real one's words and its order: the cause that matters is two errors down.
  write(
    '@electron-internal/extract-zip/index.js',
    `const real = Object.assign(new Error('Das angegebene Modul wurde nicht gefunden.\\r\\n' + require('path').join(__dirname, 'index.win32-x64-msvc.node')), { code: 'ERR_DLOPEN_FAILED' });
throw new Error('Cannot find native binding. npm has a bug related to optional dependencies', { cause: new Error('prebuild for this platform is not bundled', { cause: real }) });
`
  );
  write('@electron/get/package.json', JSON.stringify({ name: '@electron/get', version: '5.0.0', main: 'index.js' }));
  write(
    '@electron/get/index.js',
    `const fs = require('fs');
const path = require('path');
exports.downloadArtifact = async (d) => {
  if (process.env.SIM_LOG) fs.appendFileSync(process.env.SIM_LOG, 'electron get ' + [d.version, d.artifactName, d.platform, d.arch, d.force, d.cacheRoot].join(' ') + '\\n');
  const how = process.env.SIM_ELECTRON_GET;
  if (how === 'empty') throw new Error('Response body is empty');
  if (how === 'offline') throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), { code: 'ENOTFOUND' }) });
  // The real one's error keeps the whole answer. Words in it are not the cause, and its cookies are nobody's business.
  if (how === '403' || how === '404') {
    const headers = { 'set-cookie': 'session=cookie-of-the-proxy', 'x-policy': 'network certificate' };
    const response = new Response('', { status: Number(how), statusText: how === '403' ? 'Forbidden' : 'Not Found', headers });
    throw Object.assign(new Error('Response code ' + how + ' (' + response.statusText + ') for https://github.com/electron/electron/releases/download/v' + d.version + '/electron.zip', { cause: Object.assign(new Error('refused'), { code: 'E_ANSWER', response }) }), { name: 'HTTPError', response });
  }
  const name = 'electron-v' + d.version + '-' + d.platform + '-' + d.arch + '.zip';
  const file = path.join(fs.mkdtempSync(path.join(d.tempDirectory, 'electron-download-')), name);
  fs.writeFileSync(file, ${JSON.stringify(zip)} + (how === 'damaged' ? ' ' : ''));
  const sum = require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (d.checksums && d.checksums[name] !== sum) throw new Error('Generated checksum for "' + name + '" did not match expected checksum.');
  return file;
};
`
  );
}
fs.writeFileSync(path.join(nm, '.package-lock.json'), '{}');
log('ci done');
