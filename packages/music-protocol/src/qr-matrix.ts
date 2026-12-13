// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level L, Versions 1–10).
// Produces a standard scannable boolean matrix (`true` = dark module) for pairing & Jam URIs up to 271 UTF-8 bytes.

// Version 1..10 capacities in bytes (EC Level L) and RS block geometry:
// [totalCodewords, ecPerBlock, group1Blocks, group1Data, group2Blocks, group2Data, alignmentCoords]
type VersionSpec = {
  version: number;
  size: number;
  totalCodewords: number;
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
  align: readonly number[];
};

const VERSIONS: readonly VersionSpec[] = [
  { version: 1, size: 21, totalCodewords: 26, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0, align: [] },
  { version: 2, size: 25, totalCodewords: 44, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0, align: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0, align: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0, align: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0, align: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0, align: [6, 34] },
  { version: 7, size: 45, totalCodewords: 196, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0, align: [6, 22, 38] },
  { version: 8, size: 49, totalCodewords: 242, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0, align: [6, 24, 42] },
  { version: 9, size: 53, totalCodewords: 292, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0, align: [6, 26, 46] },
  { version: 10, size: 57, totalCodewords: 346, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69, align: [6, 28, 50] },
];

// Version info bits (18-bit BCH(18,6) for versions 7..10)
const VERSION_INFO: Record<number, number> = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
};

// Format info bits (15-bit BCH(15,5) XOR 0x5412) for EC Level L (01) and masks 0..7
const FORMAT_INFO_L: readonly number[] = [
  0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
];

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let v = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = v;
    GF_LOG[v] = i;
    v = (v << 1) ^ (v & 0x80 ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalData = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
  const bits: number[] = [];
  const pushBits = (val: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  // Mode 0100 (Byte mode)
  pushBits(0b0100, 4);
  // Character count indicator: 8 bits for versions 1..9, 16 bits for version 10+
  pushBits(bytes.length, spec.version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);
  // Terminator (up to 4 zero bits)
  const capBits = totalData * 8;
  const term = Math.min(4, capBits - bits.length);
  pushBits(0, term);
  // Align to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(totalData);
  const byteLen = bits.length / 8;
  for (let i = 0; i < byteLen; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b]!;
    out[i] = v;
  }
  // Pad bytes 0xEC, 0x11
  let padToggle = 0;
  for (let i = byteLen; i < totalData; i++) {
    out[i] = padToggle++ % 2 === 0 ? 0xec : 0x11;
  }
  return out;
}

function buildFinalCodewords(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const blocks: Uint8Array[] = [];
  const eccs: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.g1Blocks; i++) {
    const slice = data.subarray(offset, offset + spec.g1Data);
    blocks.push(slice);
    eccs.push(rsComputeEcc(slice, spec.ecPerBlock));
    offset += spec.g1Data;
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const slice = data.subarray(offset, offset + spec.g2Data);
    blocks.push(slice);
    eccs.push(rsComputeEcc(slice, spec.ecPerBlock));
    offset += spec.g2Data;
  }

  const out = new Uint8Array(spec.totalCodewords);
  let pos = 0;
  const maxData = Math.max(spec.g1Data, spec.g2Data);
  for (let i = 0; i < maxData; i++) {
    for (const blk of blocks) {
      if (i < blk.length) out[pos++] = blk[i]!;
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of eccs) out[pos++] = ec[i]!;
  }
  return out;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function scorePenalty(grid: boolean[][]): number {
  const n = grid.length;
  let penalty = 0;
  // Rule 1: runs of >= 5 identical modules in row/col
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r]![c] === grid[r]![c - 1]) {
        run++;
        if (run === 5) penalty += 3;
        else if (run > 5) penalty += 1;
      } else run = 1;
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r]![c] === grid[r - 1]![c]) {
        run++;
        if (run === 5) penalty += 3;
        else if (run > 5) penalty += 1;
      } else run = 1;
    }
  }
  // Rule 2: 2x2 uniform blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r]![c];
      if (v === grid[r]![c + 1] && v === grid[r + 1]![c] && v === grid[r + 1]![c + 1]) penalty += 3;
    }
  }
  // Rule 4: dark ratio balance
  let dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (grid[r]![c]) dark++;
  const pct = (dark * 100) / (n * n);
  penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return penalty;
}

/**
 * Encodes a UTF-8 string into an ISO/IEC 18004 QR Code matrix (`boolean[][]`, `true` = dark).
 * Supports payloads up to 271 UTF-8 bytes (Versions 1–10, Error Correction Level L).
 */
export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSIONS.find((v) => {
    const capBytes = v.g1Blocks * v.g1Data + v.g2Blocks * v.g2Data;
    const headerBytes = v.version >= 10 ? 3 : 2; // 4 mode bits + 8/16 len bits (+ up to 4 bits)
    return bytes.length + headerBytes <= capBytes;
  });
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes; max 271 bytes)`);
  }

  const n = spec.size;
  const dataCw = encodeDataCodewords(bytes, spec);
  const codewords = buildFinalCodewords(dataCw, spec);

  // Build fixed function-pattern mask (`isFunc[r][c]`) and base values (`base[r][c]`)
  const isFunc = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  const base = Array.from({ length: n }, () => Array<boolean>(n).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    isFunc[r]![c] = true;
    base[r]![c] = dark;
  };

  // Finder patterns (7x7) + 1-module white separator
  const drawFinder = (tr: number, tc: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr;
        const c = tc + dc;
        if (r < 0 || c < 0 || r >= n || c >= n) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inCore));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  // Skipped only where they would sit on a finder corner: from version 7 the ones on row/column 6 overlap the timing pattern and are still drawn.
  const first = spec.align[0];
  const last = spec.align.at(-1);
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if ((ar === first && ac === first) || (ar === first && ac === last) || (ar === last && ac === first)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  // Reserve format info strips + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, n - 1 - i, false);
    if (i < 7) setFunc(n - 1 - i, 8, false);
  }
  setFunc(n - 8, 8, true); // Dark module

  // Version info blocks (versions 7..10)
  const vBits = VERSION_INFO[spec.version];
  if (vBits !== undefined) {
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  // Place data bits in standard zig-zag column pairs (right-to-left, skipping col 6)
  const dataGrid = Array.from({ length: n }, (_, r) => [...base[r]!]);
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunc[r]![c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >>> 3]!;
          dark = ((byte >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        dataGrid[r]![c] = dark;
      }
    }
    upward = !upward;
  }

  // Evaluate masks 0..7 and pick lowest penalty
  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = dataGrid;

  for (let m = 0; m < 8; m++) {
    const candidate = Array.from({ length: n }, (_, r) =>
      Array.from({ length: n }, (__, c) => (isFunc[r]![c] ? dataGrid[r]![c]! : dataGrid[r]![c]! !== maskBit(m, r, c))),
    );
    const fmt = FORMAT_INFO_L[m]!;
    // Write 15 format bits (MSB = bit 14) around top-left and split bottom-left/top-right
    const bit = (idx: number) => ((fmt >>> idx) & 1) === 1;
    for (let i = 0; i <= 5; i++) candidate[8]![i] = bit(14 - i);
    candidate[8]![7] = bit(8);
    candidate[8]![8] = bit(7);
    candidate[7]![8] = bit(6);
    for (let i = 0; i <= 5; i++) candidate[5 - i]![8] = bit(5 - i);
    for (let i = 0; i <= 7; i++) candidate[8]![n - 1 - i] = bit(i);
    for (let i = 0; i <= 6; i++) candidate[n - 1 - i]![8] = bit(14 - i);

    const score = scorePenalty(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = m;
      bestGrid = candidate;
    }
  }
  void bestMask;
  return bestGrid;
}
