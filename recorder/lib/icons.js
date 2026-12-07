'use strict';

/**
 * Tray icons drawn in code (the Call.md mark), encoded as PNG with zlib, so
 * the recorder never loads image files from the plugin folder.
 */

const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** RGBA pixels (width x height x 4) to a PNG buffer. */
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * The Call.md mark (the blocky "C" and its accent stroke) as polygons, in
 * the coordinates of the 1066 px app icon artwork.
 */
const MARK = {
  box: [276, 366, 747, 698],
  shapes: [
    [[384, 366], [654, 366], [654, 461], [384, 461]],
    [[276, 461], [384, 461], [384, 603], [276, 603]],
    [[384, 603], [592, 603], [547, 698], [384, 698]],
  ],
  accent: [[701, 560], [747, 560], [747, 698], [639, 698]],
};

function insidePolygon(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function insideRoundedSquare(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius);
  const cy = Math.min(Math.max(y, radius), size - radius);
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

/**
 * The mark as a square RGBA PNG, anti-aliased by supersampling.
 * fg: colour of the C; accent: colour of the stroke (defaults to fg);
 * bg: rounded-square background colour or null; width: the mark's width as
 * a fraction of the icon; radius: background corner radius as a fraction.
 */
function markPng(size, { fg, accent = fg, bg = null, width = 0.92, radius = 0.22 } = {}) {
  const [bx0, by0, bx1, by1] = MARK.box;
  const scale = (size * width) / (bx1 - bx0);
  const ox = (size - (bx1 - bx0) * scale) / 2;
  const oy = (size - (by1 - by0) * scale) / 2;
  const place = (poly) => poly.map(([x, y]) => [ox + (x - bx0) * scale, oy + (y - by0) * scale]);
  const shapes = MARK.shapes.map(place);
  const accentShape = place(MARK.accent);
  const rgba = Buffer.alloc(size * size * 4);
  const n = 4;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let hits = 0;
      for (let sy = 0; sy < n; sy += 1) {
        for (let sx = 0; sx < n; sx += 1) {
          const px = x + (sx + 0.5) / n;
          const py = y + (sy + 0.5) / n;
          let c = null;
          if (insidePolygon(px, py, accentShape)) c = accent;
          else if (shapes.some((s) => insidePolygon(px, py, s))) c = fg;
          else if (bg && insideRoundedSquare(px, py, size, size * radius)) c = bg;
          if (c) {
            r += c[0];
            g += c[1];
            b += c[2];
            hits += 1;
          }
        }
      }
      const i = (y * size + x) * 4;
      if (hits) {
        rgba[i] = Math.round(r / hits);
        rgba[i + 1] = Math.round(g / hits);
        rgba[i + 2] = Math.round(b / hits);
      }
      rgba[i + 3] = Math.round((hits / (n * n)) * 255);
    }
  }
  return encodePng(size, size, rgba);
}

/**
 * The pause sign (two upright bars) as a square RGBA PNG, so a paused
 * recording differs from a running one by shape, not only by colour.
 * fg: bar colour; bg: rounded-square background colour or null.
 */
function pausePng(size, { fg, bg = null, height = 0.62, radius = 0.22 } = {}) {
  const barW = size * 0.19;
  const gap = size * 0.16;
  const barH = size * height;
  const left = (size - (2 * barW + gap)) / 2;
  const top = (size - barH) / 2;
  const bars = [left, left + barW + gap].map((x0) => ({ x0, x1: x0 + barW, y0: top, y1: top + barH, r: barW * 0.32 }));
  const insideBar = (px, py, b) => {
    const cx = Math.min(Math.max(px, b.x0 + b.r), b.x1 - b.r);
    const cy = Math.min(Math.max(py, b.y0 + b.r), b.y1 - b.r);
    return px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1 && (px - cx) ** 2 + (py - cy) ** 2 <= b.r ** 2;
  };
  const rgba = Buffer.alloc(size * size * 4);
  const n = 4;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let hits = 0;
      for (let sy = 0; sy < n; sy += 1) {
        for (let sx = 0; sx < n; sx += 1) {
          const px = x + (sx + 0.5) / n;
          const py = y + (sy + 0.5) / n;
          let c = null;
          if (bars.some((bar) => insideBar(px, py, bar))) c = fg;
          else if (bg && insideRoundedSquare(px, py, size, size * radius)) c = bg;
          if (c) {
            r += c[0];
            g += c[1];
            b += c[2];
            hits += 1;
          }
        }
      }
      const i = (y * size + x) * 4;
      if (hits) {
        rgba[i] = Math.round(r / hits);
        rgba[i + 1] = Math.round(g / hits);
        rgba[i + 2] = Math.round(b / hits);
      }
      rgba[i + 3] = Math.round((hits / (n * n)) * 255);
    }
  }
  return encodePng(size, size, rgba);
}

/** A Windows .ico holding PNG images (Windows Vista and later read these). images: [{ size, png }] */
function icoFromPngs(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // icon
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = images.map(({ size, png }) => {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size; // width (0 means 256)
    e[1] = size >= 256 ? 0 : size; // height
    e[2] = 0; // no palette
    e[3] = 0; // reserved
    e.writeUInt16LE(1, 4); // colour planes
    e.writeUInt16LE(32, 6); // bits per pixel
    e.writeUInt32LE(png.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += png.length;
    return e;
  });
  return Buffer.concat([header, ...entries, ...images.map((i) => i.png)]);
}

const COLORS = {
  black: [0, 0, 0],
  white: [246, 246, 246],
  orange: [255, 91, 13],
  red: [255, 59, 48],
  amber: [255, 159, 10],
};

const APP_ICON = { fg: COLORS.white, accent: COLORS.orange, bg: COLORS.black, width: 0.62 };

/**
 * Tray icons at 1x and 2x. macOS: the mark as a template image while idle
 * (the system tints it for light and dark menu bars), red while recording,
 * an amber pause sign while paused. Windows: the app icon, on red while
 * recording, and a pause sign on amber while paused.
 */
function trayPngs() {
  const mac = (opts) => ({ x1: markPng(18, { width: 0.96, ...opts }), x2: markPng(36, { width: 0.96, ...opts }) });
  const win = (opts) => ({ x1: markPng(16, { width: 0.68, ...opts }), x2: markPng(32, { width: 0.68, ...opts }) });
  return {
    macIdle: mac({ fg: COLORS.black }),
    macRecording: mac({ fg: COLORS.red }),
    macPaused: { x1: pausePng(18, { fg: COLORS.amber }), x2: pausePng(36, { fg: COLORS.amber }) },
    winIdle: win({ fg: COLORS.white, accent: COLORS.orange, bg: COLORS.black }),
    winRecording: win({ fg: COLORS.white, bg: COLORS.red }),
    winPaused: { x1: pausePng(16, { fg: COLORS.white, bg: COLORS.amber, height: 0.5 }), x2: pausePng(32, { fg: COLORS.white, bg: COLORS.amber, height: 0.5 }) },
    app: { x1: markPng(64, APP_ICON) },
  };
}

/** The app icon as a Windows .ico, for the Start Menu shortcut that lets Windows show Call.md's notifications. */
function appIco() {
  return icoFromPngs([16, 32, 48, 256].map((size) => ({ size, png: markPng(size, APP_ICON) })));
}

module.exports = { encodePng, markPng, pausePng, icoFromPngs, appIco, trayPngs, crc32, MARK };
