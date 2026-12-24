// Stand-ins for the four builds of the disk addon: a program header for the right computer and the addon's mark, nothing that runs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { TARGETS } = createRequire(import.meta.url)('../../recorder/lib/disk-native.js');
export const KEYS = Object.keys(TARGETS);
export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

export function program(key, text = 'callmd-disk-addon', { minos = 0x000d0000, uuid = true } = {}) {
  const b = Buffer.alloc(256);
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
  } else {
    b.write('MZ', 0);
    b.writeUInt32LE(128, 0x3c);
    b.writeUInt32LE(0x4550, 128);
    b.writeUInt16LE(0x8664, 132);
  }
  b.write(`${text} ${key}`, 160);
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
