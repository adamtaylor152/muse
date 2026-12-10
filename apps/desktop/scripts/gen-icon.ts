// Generates crisp PNG app and tray icons (1024px app icon, 22px & 44px @2x trayTemplate + color tray PNGs)
// matching apps/web/public/icon.svg. Zero external dependencies (pure Node + node:zlib).
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const BUILD_DIR = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'build');
type Rgba = [number, number, number, number];

function sdRoundedRect(x: number, y: number, cx: number, cy: number, hw: number, hh: number, r: number) {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const pax = px - ax, pay = py - ay;
  const bax = bx - ax, bay = by - ay;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay)));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function sdArc(x: number, y: number, cx: number, cy: number, radius: number, a0: number, a1: number, halfWidth: number) {
  const dx = x - cx, dy = y - cy;
  const ang = Math.atan2(dy, dx);
  const norm = (t: number) => ((t % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const n0 = norm(a0), n1 = norm(a1), na = norm(ang);
  const inside = n0 <= n1 ? (na >= n0 && na <= n1) : (na >= n0 || na <= n1);
  if (inside) return Math.abs(Math.hypot(dx, dy) - radius) - halfWidth;
  const d0 = Math.hypot(x - (cx + Math.cos(a0) * radius), y - (cy + Math.sin(a0) * radius));
  const d1 = Math.hypot(x - (cx + Math.cos(a1) * radius), y - (cy + Math.sin(a1) * radius));
  return Math.min(d0, d1) - halfWidth;
}

function sdPlayTriangle(x: number, y: number) {
  const ax = 43.2, ay = 36.7, bx = 61.5, by = 48.0, cx = 43.2, cy = 59.3;
  const d1 = sdSegment(x, y, ax, ay, bx, by);
  const d2 = sdSegment(x, y, bx, by, cx, cy);
  const d3 = sdSegment(x, y, cx, cy, ax, ay);
  const edge = Math.min(d1, d2, d3);
  const s1 = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
  const s2 = (cx - bx) * (y - by) - (cy - by) * (x - bx);
  const s3 = (ax - cx) * (y - cy) - (ay - cy) * (x - cx);
  const inside = s1 >= 0 && s2 >= 0 && s3 >= 0;
  return (inside ? -edge : edge) - 1.9;
}

function encodePng(size: number, pixels: Uint8Array): Buffer {
  const pngChunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0;
    raw.set(pixels.subarray(y * size * 4, (y + 1) * size * 4), rowOff + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const ARCS: [number, number, Rgba][] = [
  [Math.atan2(25.08 - 48, 24.26 - 48), Math.atan2(25.08 - 48, 71.74 - 48), [100, 210, 255, 1]],
  [Math.atan2(38.90 - 48, 79.72 - 48), Math.atan2(80.02 - 48, 55.98 - 48), [125, 122, 255, 1]],
  [Math.atan2(80.02 - 48, 40.02 - 48), Math.atan2(38.90 - 48, 16.28 - 48), [191, 90, 242, 1]],
];

function renderIcon(size: number, mode: 'app' | 'tray-color' | 'tray-template'): Buffer {
  const scale = size / 96;
  const pixels = new Uint8Array(size * size * 4);
  const aa = (sd: number) => Math.max(0, Math.min(1, 0.5 - sd * scale));
  const blend = (idx: number, r: number, g: number, b: number, a: number) => {
    if (a <= 0) return;
    const da = pixels[idx + 3]! / 255;
    const sa = Math.min(1, a);
    const outA = sa + da * (1 - sa);
    if (outA <= 0) return;
    pixels[idx] = Math.round((r * sa + pixels[idx]! * da * (1 - sa)) / outA);
    pixels[idx + 1] = Math.round((g * sa + pixels[idx + 1]! * da * (1 - sa)) / outA);
    pixels[idx + 2] = Math.round((b * sa + pixels[idx + 2]! * da * (1 - sa)) / outA);
    pixels[idx + 3] = Math.round(outA * 255);
  };

  for (let py = 0; py < size; py++) {
    const y = (py + 0.5) / scale;
    for (let px = 0; px < size; px++) {
      const x = (px + 0.5) / scale;
      const idx = (py * size + px) * 4;

      if (mode === 'tray-template') {
        // High-contrast monochrome black template (macOS automatically inverts for light/dark menu bars).
        for (const [a0, a1] of ARCS) {
          const d = sdArc(x, y, 48, 48, 35, a0, a1, 4.5);
          blend(idx, 0, 0, 0, aa(d));
        }
        blend(idx, 0, 0, 0, aa(sdPlayTriangle(x, y)));
        continue;
      }

      const bgSd = sdRoundedRect(x, y, 48, 48, 47.5, 47.5, 22);
      const bgA = aa(bgSd);
      if (bgA <= 0) continue;
      blend(idx, 8, 8, 14, bgA);

      if (mode === 'app') {
        const borderSd = Math.abs(sdRoundedRect(x, y, 48, 48, 46.75, 46.75, 21.25)) - 0.75;
        blend(idx, 255, 255, 255, aa(borderSd) * 0.14 * bgA);
        const ringSd = Math.abs(Math.hypot(x - 48, y - 48) - 22) - 1.0;
        blend(idx, 255, 255, 255, aa(ringSd) * 0.12 * bgA);
      }

      const halfW = mode === 'tray-color' ? 4.2 : 2.75;
      for (const [a0, a1, [r, g, b]] of ARCS) {
        const d = sdArc(x, y, 48, 48, 33, a0, a1, halfW);
        blend(idx, r, g, b, aa(d) * bgA);
      }

      blend(idx, 245, 245, 247, aa(sdPlayTriangle(x, y)) * bgA);
    }
  }
  return encodePng(size, pixels);
}

const outputs: [string, number, 'app' | 'tray-color' | 'tray-template'][] = [
  ['icon.png', 1024, 'app'],
  ['tray.png', 22, 'tray-color'],
  ['tray@2x.png', 44, 'tray-color'],
  ['trayTemplate.png', 22, 'tray-template'],
  ['trayTemplate@2x.png', 44, 'tray-template'],
];

for (const [name, size, mode] of outputs) {
  const buf = renderIcon(size, mode);
  const out = join(BUILD_DIR, name);
  writeFileSync(out, buf);
  console.log(`Generated ${out} (${size}x${size}, ${(buf.length / 1024).toFixed(1)} KB)`);
}
