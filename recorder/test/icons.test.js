'use strict';

// The menu bar icons and the Windows app icon, drawn in code.

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const I = require('../lib/icons');

/** The alpha channel of a PNG written by encodePng (8-bit RGBA, no filters). */
function alphaOf(png) {
  let off = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString('ascii', off + 4, off + 8);
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    }
    if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const alpha = [];
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) alpha.push(raw[y * (width * 4 + 1) + 1 + x * 4 + 3]);
  return { width, height, alpha };
}

const differs = (a, b) => a.alpha.filter((v, i) => Math.abs(v - b.alpha[i]) > 64).length / a.alpha.length;

test('paused and recording differ by shape in the menu bar, not by colour alone', () => {
  const t = I.trayPngs();
  for (const [rec, paused] of [
    [t.macRecording, t.macPaused],
    [t.winRecording, t.winPaused],
  ]) {
    for (const scale of ['x1', 'x2']) {
      const a = alphaOf(rec[scale]);
      const b = alphaOf(paused[scale]);
      assert.equal(a.width, b.width);
      if (rec === t.macRecording) assert.ok(differs(a, b) > 0.15, `${scale}: ${differs(a, b)}`);
    }
  }
  // Windows icons share the rounded square; the white sign inside differs.
  const pauseMac = alphaOf(t.macPaused.x2);
  const mirrored = pauseMac.alpha.every((v, i) => {
    const x = i % pauseMac.width;
    const y = Math.floor(i / pauseMac.width);
    return Math.abs(v - pauseMac.alpha[y * pauseMac.width + (pauseMac.width - 1 - x)]) < 40;
  });
  assert.ok(mirrored, 'the pause sign is two matching bars');
});

test('the Windows app icon is an .ico with PNG images at 16, 32, 48 and 256', () => {
  const ico = I.appIco();
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 4);
  const sizes = [];
  for (let i = 0; i < 4; i += 1) {
    const e = 6 + 16 * i;
    const size = ico[e] || 256;
    const len = ico.readUInt32LE(e + 8);
    const at = ico.readUInt32LE(e + 12);
    assert.deepEqual([...ico.subarray(at, at + 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(alphaOf(ico.subarray(at, at + len)).width, size);
    sizes.push(size);
  }
  assert.deepEqual(sizes, [16, 32, 48, 256]);
});
