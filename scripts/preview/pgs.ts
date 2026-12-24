// Test media made here, not taken from anywhere: an image subtitle track (PGS, as on Blu-ray discs), which ffmpeg
// cannot write itself. Used by the preview seed and by the transcoder's tests.

/** A white box across the lower middle of a W by H canvas, shown for two seconds in every four, the first time at `from` seconds. */
export function pgsTrack(seconds: number, W: number, H: number, from = 0): Buffer {
  const [x, y, w, h] = [W / 4, (H * 3) / 4, W / 2, Math.round(H / 8)];
  const u16 = (...n: number[]) => Buffer.from(n.flatMap((v) => [v >> 8, v & 255]));
  const seg = (at: number, kind: number, body: Buffer) => { const head = Buffer.alloc(13); head.write('PG'); head.writeUInt32BE(at * 90_000, 2); head[10] = kind; head.writeUInt16BE(body.length, 11); return Buffer.concat([head, body]); };
  const line = Buffer.from([0, 0xc0 | (w >> 8), w & 255, 1, 0, 0]); // a run of colour 1, then end of line
  const picture = Buffer.concat([u16(w, h), ...Array.from({ length: h }, () => line)]);
  const hide = (t: number, n: number) => [
    seg(t, 0x16, Buffer.concat([u16(W, H), Buffer.from([0x10]), u16(n), Buffer.from([0, 0, 0, 0])])),
    seg(t, 0x17, Buffer.concat([Buffer.from([1, 0]), u16(0, 0, 8, 8)])),
    seg(t, 0x80, Buffer.alloc(0)),
  ];
  // A track that starts later begins with nothing on screen at zero, so its times are kept when it is put in a file.
  const out: Buffer[] = from > 0 ? hide(0, 0) : [];
  for (let t = from, n = 1; t + 2 < seconds; t += 4, n += 2) {
    out.push(
      seg(t, 0x16, Buffer.concat([u16(W, H), Buffer.from([0x10]), u16(n), Buffer.from([0x80, 0, 0, 1]), u16(0), Buffer.from([0, 0]), u16(x, y)])),
      seg(t, 0x17, Buffer.concat([Buffer.from([1, 0]), u16(x, y, w, h)])),
      seg(t, 0x14, Buffer.from([0, 0, 1, 235, 128, 128, 255])), // colour 1: white, opaque
      seg(t, 0x15, Buffer.concat([u16(0), Buffer.from([0, 0xc0, 0]), u16(picture.length), picture])),
      seg(t, 0x80, Buffer.alloc(0)),
      ...hide(t + 2, n + 1),
    );
  }
  return Buffer.concat(out);
}
