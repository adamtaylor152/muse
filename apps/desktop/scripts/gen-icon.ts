// Generates a crisp 1024x1024 PNG icon for electron-builder (macOS, Windows, Linux) matching apps/web/public/icon.svg.
// Zero external dependencies (pure Node + node:zlib).
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const SIZE = 1024;
const SCALE = SIZE / 96;
const OUT = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'build', 'icon.png');

type Rgba = [number, number, number, number];
const pixels = new Uint8Array(SIZE * SIZE * 4);

function blend(idx: number, r: number, g: number, b: number, a: number) {
  if (a <= 0) return;
  const da = pixels[idx + 3]! / 255;
  const sa = Math.min(1, a);
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  pixels[idx] = Math.round((r * sa + pixels[idx]! * da * (1 - sa)) / outA);
  pixels[idx + 1] = Math.round((g * sa + pixels[idx + 1]! * da * (1 - sa)) / outA);
  pixels[idx + 2] = Math.round((b * sa + pixels[idx + 2]! * da * (1 - sa)) / outA);
  pixels[idx + 3] = Math.round(outA * 255);
}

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
  let ang = Math.atan2(dy, dx);
  const norm = (t: number) => ((t % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const n0 = norm(a0), n1 = norm(a1), na = norm(ang);
  const inside = n0 <= n1 ? (na >= n0 && na <= n1) : (na >= n0 || na <= n1);
  if (inside) return Math.abs(Math.hypot(dx, dy) - radius) - halfWidth;
  const d0 = Math.hypot(x - (cx + Math.cos(a0) * radius), y - (cy + Math.sin(a0) * radius));
  const d1 = Math.hypot(x - (cx + Math.cos(a1) * radius), y - (cy + Math.sin(a1) * radius));
  return Math.min(d0, d1) - halfWidth;
}

// Play triangle (41.5,35.6) -> (63.4,48) -> (41.5,60.4) with rounded corners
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

const aa = (sd: number) => Math.max(0, Math.min(1, 0.5 - sd * SCALE));

// Arc angles matching apps/web/public/icon.svg (center 48,48 radius 33)
const arcs: [number, number, Rgba][] = [
  [Math.atan2(25.08 - 48, 24.26 - 48), Math.atan2(25.08 - 48, 71.74 - 48), [100, 210, 255, 1]], // #64d2ff
  [Math.atan2(38.90 - 48, 79.72 - 48), Math.atan2(80.02 - 48, 55.98 - 48), [125, 122, 255, 1]], // #7d7aff
  [Math.atan2(80.02 - 48, 40.02 - 48), Math.atan2(38.90 - 48, 16.28 - 48), [191, 90, 242, 1]],  // #bf5af2
];

for (let py = 0; py < SIZE; py++) {
  const y = (py + 0.5) / SCALE;
  for (let px = 0; px < SIZE; px++) {
    const x = (px + 0.5) / SCALE;
    const idx = (py * SIZE + px) * 4;

    // Background rounded square (#08080e)
    const bgSd = sdRoundedRect(x, y, 48, 48, 47.5, 47.5, 22);
    const bgA = aa(bgSd);
    if (bgA <= 0) continue;
    blend(idx, 8, 8, 14, bgA);

    // Subtle outer border stroke
    const borderSd = Math.abs(sdRoundedRect(x, y, 48, 48, 46.75, 46.75, 21.25)) - 0.75;
    blend(idx, 255, 255, 255, aa(borderSd) * 0.14 * bgA);

    // Inner faint ring (r=22, stroke-width=2)
    const ringSd = Math.abs(Math.hypot(x - 48, y - 48) - 22) - 1.0;
    blend(idx, 255, 255, 255, aa(ringSd) * 0.12 * bgA);

    // Three colored 360 arcs (r=33, stroke-width=5.5)
    for (const [a0, a1, [r, g, b]] of arcs) {
      const d = sdArc(x, y, 48, 48, 33, a0, a1, 2.75);
      blend(idx, r, g, b, aa(d) * bgA);
    }

    // Center play glyph (#f5f5f7)
    const playSd = sdPlayTriangle(x, y);
    blend(idx, 245, 245, 247, aa(playSd) * bgA);
  }
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
  return Buffer.concat([len, t, data, crc]);
}

const raw = Buffer.alloc(SIZE * (1 + SIZE * 4));
for (let y = 0; y < SIZE; y++) {
  const rowOff = y * (1 + SIZE * 4);
  raw[rowOff] = 0; // filter None
  raw.set(pixels.subarray(y * SIZE * 4, (y + 1) * SIZE * 4), rowOff + 1);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  pngChunk('IHDR', ihdr),
  pngChunk('IDAT', deflateSync(raw, { level: 9 })),
  pngChunk('IEND', Buffer.alloc(0)),
]);

writeFileSync(OUT, png);
console.log(`Generated ${OUT} (${SIZE}x${SIZE}, ${(png.length / 1024).toFixed(1)} KB)`);
