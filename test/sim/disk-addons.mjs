// Stand-ins for the four builds of the disk addon: a program header for the right computer and the addon's mark, nothing that runs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { TARGETS } = createRequire(import.meta.url)('../../recorder/lib/disk-native.js');
export const KEYS = Object.keys(TARGETS);
export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

export function program(key, text = 'callmd-disk-addon', { minos = 0x000d0000, uuid = true, needed = ['libc.so.6'], versions = ['GLIBC_2.2.5', 'GLIBC_2.33'], extras = [], imports = ['KERNEL32.dll', 'ADVAPI32.dll'], delayed = ['node.exe'] } = {}) {
  const b = Buffer.alloc({ 'linux-x64': 1024, 'win32-x64': 1024 }[key] || 256);
  if (key.startsWith('darwin')) {
    b.writeUInt32LE(0xfeedfacf, 0);
    b.writeUInt32LE(key === 'darwin-arm64' ? 0x0100000c : 0x01000007, 4);
    b.writeUInt32LE(2, 16);
    [0x32, 24, 1, minos, 0x000f0400, 0, uuid ? 0x1b : 0x1d, 24].forEach((n, i) => b.writeUInt32LE(n, 32 + 4 * i));
  } else if (key === 'linux-x64') {
    b.writeUInt32BE(0x7f454c46, 0);
    b[4] = 2;
    b[5] = 1;
    b.writeUInt16LE(62, 18);
    // One loaded segment, and what it asks the system for: libraries, and the versions wanted of the first.
    const u64 = (n, at) => b.writeBigUInt64LE(BigInt(n), at);
    const base = 0x1000;
    let end = 512;
    const word = (s) => {
      b.write(`${s}\0`, end, 'latin1');
      end += s.length + 1;
      return end - s.length - 1 - 512;
    };
    word('');
    const dynamic = [...needed.map((n) => [1, word(n)]), ...extras.map((tag) => [tag, 0]), [5, base + 512], ...(versions.length ? [[0x6ffffffe, base + 400], [0x6fffffff, 1]] : []), [0, 0]];
    u64(64, 32);
    b.writeUInt16LE(56, 54);
    b.writeUInt16LE(2, 56);
    [[1, 0, base, 1024], [2, 184, base + 184, dynamic.length * 16]].forEach(([type, offset, address, size], i) => {
      b.writeUInt32LE(type, 64 + 56 * i);
      u64(offset, 72 + 56 * i);
      u64(address, 80 + 56 * i);
      u64(size, 96 + 56 * i);
    });
    dynamic.flat().forEach((n, i) => u64(n, 184 + 8 * i));
    b.writeUInt16LE(1, 400);
    b.writeUInt16LE(versions.length, 402);
    b.writeUInt32LE(16, 408);
    versions.forEach((v, i) => {
      b.writeUInt32LE(word(v), 416 + 16 * i + 8);
      b.writeUInt32LE(i + 1 < versions.length ? 16 : 0, 416 + 16 * i + 12);
    });
  } else {
    b.write('MZ', 0);
    b.writeUInt32LE(128, 0x3c);
    b.writeUInt32LE(0x4550, 128);
    b.writeUInt16LE(0x8664, 132);
    // One section, and in it the libraries loaded at once and at first use.
    b.writeUInt16LE(1, 134);
    b.writeUInt16LE(240, 148);
    b.writeUInt16LE(0x20b, 152);
    b.writeUInt32LE(16, 152 + 108);
    const base = 0x1000;
    [base, 512, 512].forEach((n, i) => b.writeUInt32LE(n, 392 + 12 + 4 * i));
    let end = 700;
    const list = (names, directory, at, size, name) => {
      if (names.length) b.writeUInt32LE(base + at - 512, 152 + 112 + 8 * directory);
      names.forEach((n, i) => {
        b.writeUInt32LE(base + end - 512, at + size * i + name);
        end += b.write(`${n}\0`, end, 'latin1');
      });
    };
    list(imports, 1, 512, 20, 12);
    list(delayed, 13, 620, 32, 4);
  }
  b.write(`${text} ${key}`, key.startsWith('darwin') ? 160 : 900);
  return b;
}

/** Writes the four into a source folder. Returns the release.json content with their pins. */
export function putAddons(root, release, bytes = (key) => program(key)) {
  const targets = {};
  for (const [key, rel] of Object.entries(TARGETS)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes(key));
    targets[key] = { path: rel, sha256: sha256(bytes(key)) };
  }
  return { ...release, disk: { ...release.disk, targets } };
}
