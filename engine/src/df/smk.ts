/**
 * Smacker video (`SMK2` / `SMK4`) decoder — pure TypeScript, zero dependencies.
 *
 * Used by DreamFactory 5 titles that ship RAD Game Tools' `SmakPlug.dll` /
 * `Smackw32.dll` plugin (`plugin ("playsmacker", path, pt, flags [, vol])`),
 * such as *My Disney Kitchen*'s 30 recipe videos (`Assets/Recipe/* /V*.smk`).
 *
 * Format overview (all header integers little-endian):
 * - 104-byte header: magic (`SMK2`/`SMK4`), width, height, frame count,
 *   frame rate (`pts_inc`), flags (ring frame, Y-interlace, Y-double),
 *   per-track max audio sizes, packed Huffman tree byte length, decoded
 *   tree budgets, and 7 audio track rate/flag words.
 * - `FrameSizes[N]` (low 2 bits are flags; `size & ~3` is byte count) and
 *   `FrameTypes[N]` (bit 0 = palette chunk, bits 1..7 = audio tracks 0..6).
 * - Packed Huffman trees (`TreesSize` bytes, LSB-first bitstream): four
 *   16-bit symbol trees (`MMap`, `MClr`, `Full`, `Type`), each backed by
 *   two 8-bit byte trees and a 3-entry move-to-front cache (`last[0..2]`).
 * - Frame payloads: optional palette delta chunk, optional audio chunks
 *   (uncompressed PCM or Smacker 8/16-bit mono/stereo Huffman DPCM), and
 *   the 4×4 macroblock video bitstream (`mono`, `full`, `void`, `solid`).
 *
 * Credit: what is publicly known of the format is owed to the Smacker page of
 * the MultimediaWiki (https://wiki.multimedia.cx/index.php/Smacker) and to
 * FFmpeg's decoder (libavcodec/smacker.c, by Konstantin Shishkov, LGPL-2.1+).
 * This file was written from knowledge of that format rather than read out of
 * the DLL, and checked against the output of the `ffmpeg` program.
 */

import type { DecodedAudio } from "./audio";

const SMK_HEADER_SIZE = 104;
const SMK_MAX_DIMENSION = 4096;
const SMK_MAX_FRAMES = 200_000;
/** cumulative decoded pixel budget across all frames when decodeVideo is true (256 MiB) */
const SMK_MAX_TOTAL_PIXELS = 256 * 1024 * 1024;
/** cumulative decoded mono audio sample budget across all frames (64M samples ~ 48 min @ 22 kHz) */
const SMK_MAX_TOTAL_AUDIO_SAMPLES = 64 * 1024 * 1024;
/** maximum recursive depth when reading a packed Huffman tree (prevents stack blowup on corrupt data) */
const SMK_MAX_TREE_DEPTH = 64;
/** maximum nodes in a single unpacked Huffman tree */
const SMK_MAX_TREE_NODES = 65_536;

/**
 * Standard Smacker 6-bit (0..63) to 8-bit (0..255) palette ramp.
 */
const SMK_PAL_MAP = new Uint8Array([
  0x00, 0x04, 0x08, 0x0c, 0x10, 0x14, 0x18, 0x1c,
  0x20, 0x24, 0x28, 0x2c, 0x30, 0x34, 0x38, 0x3c,
  0x41, 0x45, 0x49, 0x4d, 0x51, 0x55, 0x59, 0x5d,
  0x61, 0x65, 0x69, 0x6d, 0x71, 0x75, 0x79, 0x7d,
  0x82, 0x86, 0x8a, 0x8e, 0x92, 0x96, 0x9a, 0x9e,
  0xa2, 0xa6, 0xaa, 0xae, 0xb2, 0xb6, 0xba, 0xbe,
  0xc3, 0xc7, 0xcb, 0xcf, 0xd3, 0xd7, 0xdb, 0xdf,
  0xe3, 0xe7, 0xeb, 0xef, 0xf3, 0xf7, 0xfb, 0xff,
]);

/**
 * Standard 64-entry Smacker block-run length table (`(typeCode >> 2) & 0x3f`).
 */
const SMK_BLOCK_RUNS = new Uint16Array([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
  17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48,
  49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 128, 256, 512, 1024, 2048,
]);

/** AudioRate header flag bits */
const AUD_PRESENT = 0x4000_0000;
const AUD_PACKED = 0x8000_0000;
const AUD_16BIT = 0x2000_0000;
const AUD_STEREO = 0x1000_0000;
const AUD_BINK_MASK = 0x0c00_0000;
const AUD_RATE_MASK = 0x00ff_ffff;

/** Header flags */
const FLAG_RING_FRAME = 1;
const FLAG_Y_INTERLACED = 2;
const FLAG_Y_DOUBLED = 4;

/** Decoded single frame from a Smacker file (indexed 8-bit pixels + RGBA palette). */
export interface SmkFrame {
  pixels: Uint8Array;
  /** 256 × 4 RGBA palette snapshot active on this frame */
  palette: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Parsed Smacker video header metadata. */
export interface SmkHeader {
  version: 2 | 4;
  width: number;
  /** display height (accounts for Y-interlaced / Y-doubled flags) */
  height: number;
  /** coded video height before Y-interlacing/Y-doubling */
  codedHeight: number;
  /** playable frame count (excluding optional trailing ring frame) */
  frames: number;
  /** duration of one frame in milliseconds */
  frameMs: number;
  flags: number;
  audioRates: Uint32Array;
}

/** Fully decoded Smacker clip ready for playback. */
export interface SmkMovie {
  header: SmkHeader;
  frames: SmkFrame[];
  /** primary decoded audio track (first present non-Bink track), or null if silent */
  audio: DecodedAudio | null;
}

/** LSB-first bitstream reader over a bounded slice of a Uint8Array. */
class BitReader {
  private pos: number;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(
    private readonly data: Uint8Array,
    start: number,
    private readonly end: number,
  ) {
    this.pos = start;
  }

  readBit(): number {
    if (this.bitCount === 0) {
      if (this.pos >= this.end) return 0;
      this.bitBuf = this.data[this.pos++];
      this.bitCount = 8;
    }
    const bit = this.bitBuf & 1;
    this.bitBuf >>>= 1;
    this.bitCount--;
    return bit;
  }

  readBits(n: number): number {
    let val = 0;
    let shift = 0;
    while (shift < n) {
      if (this.bitCount === 0) {
        if (this.pos >= this.end) break;
        this.bitBuf = this.data[this.pos++];
        this.bitCount = 8;
      }
      const take = Math.min(n - shift, this.bitCount);
      val |= (this.bitBuf & ((1 << take) - 1)) << shift;
      this.bitBuf >>>= take;
      this.bitCount -= take;
      shift += take;
    }
    return val;
  }
}

/**
 * Compact flat-array Huffman tree:
 * - If `left[node] === -1`, `node` is a leaf with value `val[node]`.
 * - Otherwise `left[node]` is the 0-branch child index and `right[node]` is the 1-branch child index.
 *
 * For big 16-bit trees, `val[node]` holds `0..65535` for literal symbols or
 * `-1`, `-2`, `-3` to reference the move-to-front cache slots `last[0]`,
 * `last[1]`, `last[2]`.
 */
interface HuffTree {
  left: Int32Array;
  right: Int32Array;
  val: Int32Array;
  /** 3-entry MTF cache (only used by big video trees) */
  last: Uint16Array;
}

interface VideoTrees {
  mmap: HuffTree;
  mclr: HuffTree;
  full: HuffTree;
  type: HuffTree;
}

function emptyTree(): HuffTree {
  return {
    left: new Int32Array([-1]),
    right: new Int32Array([-1]),
    val: new Int32Array([0]),
    last: new Uint16Array(3),
  };
}

/** Decode a small 8-bit Smacker Huffman tree. */
function readSmallTree(br: BitReader): HuffTree | null {
  if (!br.readBit()) return null;
  const left: number[] = [];
  const right: number[] = [];
  const val: number[] = [];

  const build = (depth: number): number => {
    if (depth > SMK_MAX_TREE_DEPTH || left.length >= SMK_MAX_TREE_NODES) {
      throw new Error("smk: Huffman tree exceeds depth/node limits");
    }
    const idx = left.length;
    left.push(-1);
    right.push(-1);
    val.push(0);
    if (!br.readBit()) {
      val[idx] = br.readBits(8);
      return idx;
    }
    left[idx] = build(depth + 1);
    right[idx] = build(depth + 1);
    return idx;
  };

  build(0);
  br.readBit();
  return {
    left: Int32Array.from(left),
    right: Int32Array.from(right),
    val: Int32Array.from(val),
    last: new Uint16Array(3),
  };
}

function decodeSmall(br: BitReader, tree: HuffTree | null): number {
  if (!tree) return 0;
  let node = 0;
  while (tree.left[node] !== -1) {
    node = br.readBit() ? tree.right[node] : tree.left[node];
  }
  return tree.val[node];
}

function mapEscapeLeaf(sym: number, esc0: number, esc1: number, esc2: number): number {
  if (sym === esc0) return -1;
  if (sym === esc1) return -2;
  if (sym === esc2) return -3;
  return sym;
}

/** Decode one of the 4 big 16-bit header trees (MMap, MClr, Full, Type). */
function readBigTree(br: BitReader): HuffTree {
  if (!br.readBit()) return emptyTree();
  const loTree = readSmallTree(br);
  const hiTree = readSmallTree(br);
  const esc0 = br.readBits(16);
  const esc1 = br.readBits(16);
  const esc2 = br.readBits(16);

  const left: number[] = [];
  const right: number[] = [];
  const val: number[] = [];

  const build = (depth: number): number => {
    if (depth > SMK_MAX_TREE_DEPTH || left.length >= SMK_MAX_TREE_NODES) {
      throw new Error("smk: big Huffman tree exceeds depth/node limits");
    }
    const idx = left.length;
    left.push(-1);
    right.push(-1);
    val.push(0);
    if (!br.readBit()) {
      const sym = decodeSmall(br, loTree) | (decodeSmall(br, hiTree) << 8);
      val[idx] = mapEscapeLeaf(sym, esc0, esc1, esc2);
      return idx;
    }
    left[idx] = build(depth + 1);
    right[idx] = build(depth + 1);
    return idx;
  };

  build(0);
  br.readBit();
  return {
    left: Int32Array.from(left),
    right: Int32Array.from(right),
    val: Int32Array.from(val),
    last: new Uint16Array(3),
  };
}

function decodeBig(br: BitReader, tree: HuffTree): number {
  let node = 0;
  const { left, right, val, last } = tree;
  while (left[node] !== -1) {
    node = br.readBit() ? right[node] : left[node];
  }
  const raw = val[node];
  const sym = raw < 0 ? last[-raw - 1] : raw;
  if (sym !== last[0]) {
    last[2] = last[1];
    last[1] = last[0];
    last[0] = sym;
  }
  return sym;
}

function frameDurationMs(ptsInc: number): number {
  if (ptsInc > 0) return ptsInc;
  if (ptsInc < 0) return -ptsInc / 100;
  return 100;
}

/** Parse only the 104-byte Smacker header. */
export function parseSmkHeader(data: Uint8Array): SmkHeader {
  if (data.byteLength < SMK_HEADER_SIZE) {
    throw new Error(`smk: truncated header (${data.byteLength} bytes)`);
  }
  const sig = String.fromCharCode(data[0], data[1], data[2], data[3]);
  if (sig !== "SMK2" && sig !== "SMK4") {
    throw new Error(`smk: unsupported signature "${sig}"`);
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const width = dv.getUint32(4, true);
  const codedHeight = dv.getUint32(8, true);
  const frames = dv.getUint32(12, true);
  const ptsInc = dv.getInt32(16, true);
  const flags = dv.getUint32(20, true);
  const audioRates = new Uint32Array(7);
  for (let i = 0; i < 7; i++) audioRates[i] = dv.getUint32(0x48 + i * 4, true);

  const doubled = (flags & (FLAG_Y_INTERLACED | FLAG_Y_DOUBLED)) !== 0;
  const height = doubled ? codedHeight * 2 : codedHeight;

  if (
    width === 0 ||
    codedHeight === 0 ||
    width > SMK_MAX_DIMENSION ||
    height > SMK_MAX_DIMENSION ||
    (width & 3) !== 0 ||
    (codedHeight & 3) !== 0
  ) {
    throw new Error(`smk: invalid dimensions ${width}x${codedHeight}`);
  }
  if (frames === 0 || frames > SMK_MAX_FRAMES) {
    throw new Error(`smk: invalid frame count ${frames}`);
  }

  return {
    version: sig === "SMK4" ? 4 : 2,
    width,
    height,
    codedHeight,
    frames,
    frameMs: frameDurationMs(ptsInc),
    flags,
    audioRates,
  };
}

function copyPaletteRun(
  pal: Uint8ClampedArray,
  oldPal: Uint8ClampedArray,
  idx: number,
  src: number,
  len: number,
): number {
  let d = idx;
  let s = src;
  for (let n = len; n > 0 && d < 256; n--, d++, s++) {
    const sOff = (s & 0xff) * 4;
    const dOff = d * 4;
    pal[dOff] = oldPal[sOff];
    pal[dOff + 1] = oldPal[sOff + 1];
    pal[dOff + 2] = oldPal[sOff + 2];
    pal[dOff + 3] = 255;
  }
  return d;
}

/** Decode a Smacker palette delta chunk into `pal` (256 × 4 RGBA), using `oldPal` as reference. */
function decodePaletteChunk(
  data: Uint8Array,
  pos: number,
  end: number,
  pal: Uint8ClampedArray,
  oldPal: Uint8ClampedArray,
): number {
  if (pos >= end) return pos;
  const chunkLen = data[pos] * 4;
  if (chunkLen < 4 || pos + chunkLen > end) {
    throw new Error(`smk: palette chunk out of bounds (${chunkLen} bytes at ${pos})`);
  }
  const palEnd = pos + chunkLen;
  let p = pos + 1;
  oldPal.set(pal);

  let idx = 0;
  while (idx < 256 && p < palEnd) {
    const b = data[p++];
    if (b & 0x80) {
      idx += (b & 0x7f) + 1;
    } else if (b & 0x40) {
      if (p >= palEnd) break;
      idx = copyPaletteRun(pal, oldPal, idx, data[p++], (b & 0x3f) + 1);
    } else {
      if (p + 1 >= palEnd) break;
      const dOff = idx * 4;
      pal[dOff] = SMK_PAL_MAP[b & 0x3f];
      pal[dOff + 1] = SMK_PAL_MAP[data[p++] & 0x3f];
      pal[dOff + 2] = SMK_PAL_MAP[data[p++] & 0x3f];
      pal[dOff + 3] = 255;
      idx++;
    }
  }
  return palEnd;
}

function decodeUncompressedPcm(
  data: Uint8Array,
  start: number,
  end: number,
  is16: boolean,
  isStereo: boolean,
): Float32Array {
  const bytesPerFrame = (is16 ? 2 : 1) * (isStereo ? 2 : 1);
  const sampleCount = Math.floor((end - start) / bytesPerFrame);
  const out = new Float32Array(sampleCount);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let p = start;
  if (is16) {
    for (let i = 0; i < sampleCount; i++) {
      const l = dv.getInt16(p, true) / 32768;
      p += 2;
      out[i] = isStereo ? (l + dv.getInt16(p, true) / 32768) * 0.5 : l;
      if (isStereo) p += 2;
    }
    return out;
  }
  for (let i = 0; i < sampleCount; i++) {
    const l = (data[p++] - 128) / 128;
    out[i] = isStereo ? (l + (data[p++] - 128) / 128) * 0.5 : l;
  }
  return out;
}

function decodeDpcm8(
  br: BitReader,
  trees: (HuffTree | null)[],
  sampleCount: number,
  isStereo: boolean,
): Float32Array {
  const out = new Float32Array(sampleCount);
  if (!isStereo) {
    let pred = br.readBits(8);
    out[0] = (pred - 128) / 128;
    const t0 = trees[0];
    for (let i = 1; i < sampleCount; i++) {
      pred = (pred + decodeSmall(br, t0)) & 0xff;
      out[i] = (pred - 128) / 128;
    }
    return out;
  }
  // Smacker stores right-channel seed first, then left-channel seed
  let predR = br.readBits(8);
  let predL = br.readBits(8);
  out[0] = ((predL - 128) + (predR - 128)) / 256;
  const [tL, tR] = trees;
  for (let i = 1; i < sampleCount; i++) {
    predL = (predL + decodeSmall(br, tL)) & 0xff;
    predR = (predR + decodeSmall(br, tR)) & 0xff;
    out[i] = ((predL - 128) + (predR - 128)) / 256;
  }
  return out;
}

function readSeed16(br: BitReader): number {
  return (((br.readBits(8) << 8) | br.readBits(8)) << 16) >> 16;
}

function decodeDpcm16(
  br: BitReader,
  trees: (HuffTree | null)[],
  sampleCount: number,
  isStereo: boolean,
): Float32Array {
  const out = new Float32Array(sampleCount);
  if (!isStereo) {
    let pred = readSeed16(br);
    out[0] = pred / 32768;
    const [tLo, tHi] = trees;
    for (let i = 1; i < sampleCount; i++) {
      // Smacker encodes low-byte delta BEFORE high-byte delta in the bitstream
      const lo = decodeSmall(br, tLo);
      const hi = decodeSmall(br, tHi);
      pred = (((pred + ((hi << 8) | lo)) & 0xffff) << 16) >> 16;
      out[i] = pred / 32768;
    }
    return out;
  }
  // 16-bit stereo: right seed first, then left seed (each high byte then low byte)
  let predR = readSeed16(br);
  let predL = readSeed16(br);
  out[0] = (predL + predR) / 65536;
  const [tLLo, tLHi, tRLo, tRHi] = trees;
  for (let i = 1; i < sampleCount; i++) {
    const lLo = decodeSmall(br, tLLo);
    const lHi = decodeSmall(br, tLHi);
    predL = (((predL + ((lHi << 8) | lLo)) & 0xffff) << 16) >> 16;
    const rLo = decodeSmall(br, tRLo);
    const rHi = decodeSmall(br, tRHi);
    predR = (((predR + ((rHi << 8) | rLo)) & 0xffff) << 16) >> 16;
    out[i] = (predL + predR) / 65536;
  }
  return out;
}

function checkSampleBudget(sampleCount: number, remainingSamples: number): void {
  if (sampleCount > remainingSamples) {
    throw new Error(`smk: audio exceeds sample limit (${SMK_MAX_TOTAL_AUDIO_SAMPLES})`);
  }
}

function decodePackedAudio(
  data: Uint8Array,
  start: number,
  end: number,
  remainingSamples: number,
): Float32Array | null {
  if (end - start < 4) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const unpackedBytes = dv.getUint32(start, true);
  if (unpackedBytes === 0 || unpackedBytes > 16 * 1024 * 1024) return null;

  const br = new BitReader(data, start + 4, end);
  if (!br.readBit()) return null;
  const isStereo = br.readBit() !== 0;
  const is16 = br.readBit() !== 0;
  const sampleCount = Math.floor(unpackedBytes / ((is16 ? 2 : 1) * (isStereo ? 2 : 1)));
  if (sampleCount === 0) return null;
  checkSampleBudget(sampleCount, remainingSamples);

  const treeCount = (isStereo ? 2 : 1) * (is16 ? 2 : 1);
  const trees: (HuffTree | null)[] = [];
  for (let i = 0; i < treeCount; i++) trees.push(readSmallTree(br));
  return is16
    ? decodeDpcm16(br, trees, sampleCount, isStereo)
    : decodeDpcm8(br, trees, sampleCount, isStereo);
}

/** Decode one Smacker audio chunk into mono float samples in [-1, 1]. */
function decodeAudioChunk(
  data: Uint8Array,
  start: number,
  end: number,
  rateWord: number,
  remainingSamples: number,
): Float32Array | null {
  if (end <= start || (rateWord & AUD_BINK_MASK) !== 0) return null;
  if ((rateWord & AUD_PACKED) !== 0) {
    return decodePackedAudio(data, start, end, remainingSamples);
  }
  const is16 = (rateWord & AUD_16BIT) !== 0;
  const isStereo = (rateWord & AUD_STEREO) !== 0;
  const sampleCount = Math.floor((end - start) / ((is16 ? 2 : 1) * (isStereo ? 2 : 1)));
  checkSampleBudget(sampleCount, remainingSamples);
  return decodeUncompressedPcm(data, start, end, is16, isStereo);
}

function drawMonoBlock(
  canvas: Uint8Array,
  dstStart: number,
  width: number,
  clr: number,
  mapBits: number,
): void {
  const c0 = clr & 0xff;
  const c1 = (clr >> 8) & 0xff;
  let map = mapBits;
  let dst = dstStart;
  for (let row = 0; row < 4; row++) {
    canvas[dst] = map & 1 ? c1 : c0;
    canvas[dst + 1] = map & 2 ? c1 : c0;
    canvas[dst + 2] = map & 4 ? c1 : c0;
    canvas[dst + 3] = map & 8 ? c1 : c0;
    map >>>= 4;
    dst += width;
  }
}

/**
 * Read the SMK4 `SMK_BLK_FULL` sub-mode prefix bits once per run:
 * - `1` -> mode 1 (`2×2` quad-doubled)
 * - `01` -> mode 2 (`4×2` line-doubled)
 * - `00` -> mode 0 (standard `4×4`)
 */
function readFullBlockMode(br: BitReader, version: 2 | 4): 0 | 1 | 2 {
  if (version !== 4) return 0;
  if (br.readBit()) return 1;
  return br.readBit() ? 2 : 0;
}

function drawFullBlock(
  canvas: Uint8Array,
  dstStart: number,
  width: number,
  br: BitReader,
  fullTree: HuffTree,
  mode: 0 | 1 | 2,
): void {
  let dst = dstStart;
  if (mode === 1) {
    for (let r = 0; r < 2; r++) {
      const pair = decodeBig(br, fullTree);
      const c0 = pair & 0xff;
      const c1 = (pair >> 8) & 0xff;
      canvas[dst] = canvas[dst + 1] = c0;
      canvas[dst + 2] = canvas[dst + 3] = c1;
      dst += width;
      canvas[dst] = canvas[dst + 1] = c0;
      canvas[dst + 2] = canvas[dst + 3] = c1;
      dst += width;
    }
    return;
  }
  if (mode === 2) {
    for (let r = 0; r < 2; r++) {
      const p1 = decodeBig(br, fullTree);
      const p0 = decodeBig(br, fullTree);
      const b0 = p0 & 0xff;
      const b1 = (p0 >> 8) & 0xff;
      const b2 = p1 & 0xff;
      const b3 = (p1 >> 8) & 0xff;
      canvas[dst] = b0;
      canvas[dst + 1] = b1;
      canvas[dst + 2] = b2;
      canvas[dst + 3] = b3;
      dst += width;
      canvas[dst] = b0;
      canvas[dst + 1] = b1;
      canvas[dst + 2] = b2;
      canvas[dst + 3] = b3;
      dst += width;
    }
    return;
  }
  for (let r = 0; r < 4; r++) {
    const p1 = decodeBig(br, fullTree);
    const p0 = decodeBig(br, fullTree);
    canvas[dst] = p0 & 0xff;
    canvas[dst + 1] = (p0 >> 8) & 0xff;
    canvas[dst + 2] = p1 & 0xff;
    canvas[dst + 3] = (p1 >> 8) & 0xff;
    dst += width;
  }
}

function drawSolidBlock(canvas: Uint8Array, dstStart: number, width: number, color: number): void {
  let dst = dstStart;
  for (let r = 0; r < 4; r++) {
    canvas[dst] = color;
    canvas[dst + 1] = color;
    canvas[dst + 2] = color;
    canvas[dst + 3] = color;
    dst += width;
  }
}

function decodeVideoBlocks(
  data: Uint8Array,
  start: number,
  end: number,
  canvas: Uint8Array,
  width: number,
  codedHeight: number,
  version: 2 | 4,
  trees: VideoTrees,
): void {
  trees.mmap.last.fill(0);
  trees.mclr.last.fill(0);
  trees.full.last.fill(0);
  trees.type.last.fill(0);

  const blocksW = width >> 2;
  const totalBlocks = blocksW * (codedHeight >> 2);
  const br = new BitReader(data, start, end);
  let blk = 0;

  while (blk < totalBlocks) {
    const typeVal = decodeBig(br, trees.type);
    const op = typeVal & 3;
    const run = Math.min(SMK_BLOCK_RUNS[(typeVal >> 2) & 0x3f], totalBlocks - blk);
    const chain = (typeVal >> 8) & 0xff;
    if (op === 2) {
      blk += run;
      continue;
    }
    const fullMode = op === 1 ? readFullBlockMode(br, version) : 0;
    for (let n = 0; n < run; n++, blk++) {
      const dst = (((blk / blocksW) | 0) << 2) * width + ((blk % blocksW) << 2);
      if (op === 0) {
        drawMonoBlock(canvas, dst, width, decodeBig(br, trees.mclr), decodeBig(br, trees.mmap));
      } else if (op === 1) {
        drawFullBlock(canvas, dst, width, br, trees.full, fullMode);
      } else {
        drawSolidBlock(canvas, dst, width, chain);
      }
    }
  }
}

function decodeFrameAudioTracks(
  data: Uint8Array,
  dv: DataView,
  frameIdx: number,
  fType: number,
  start: number,
  frameEnd: number,
  audioRates: Uint32Array,
  primaryTrack: number,
  chunksOut: Float32Array[],
  remainingSamples: number,
): { pos: number; samplesAdded: number } {
  let p = start;
  let samplesAdded = 0;
  for (let t = 0; t < 7; t++) {
    if ((fType & (1 << (t + 1))) === 0) continue;
    if (p + 4 > frameEnd) {
      throw new Error(`smk: frame ${frameIdx} track ${t} audio header truncated`);
    }
    const chunkLen = dv.getUint32(p, true);
    if (chunkLen < 4 || p + chunkLen > frameEnd) {
      throw new Error(`smk: frame ${frameIdx} track ${t} audio chunk out of bounds (${chunkLen})`);
    }
    if (t === primaryTrack) {
      const pcm = decodeAudioChunk(
        data, p + 4, p + chunkLen, audioRates[t], remainingSamples - samplesAdded,
      );
      if (pcm && pcm.length > 0) {
        chunksOut.push(pcm);
        samplesAdded += pcm.length;
      }
    }
    p += chunkLen;
  }
  return { pos: p, samplesAdded };
}

function findPrimaryAudioTrack(audioRates: Uint32Array): { track: number; rate: number } {
  for (let t = 0; t < 7; t++) {
    const ar = audioRates[t];
    if ((ar & AUD_PRESENT) !== 0 && (ar & AUD_BINK_MASK) === 0 && (ar & AUD_RATE_MASK) > 0) {
      return { track: t, rate: ar & AUD_RATE_MASK };
    }
  }
  return { track: -1, rate: 0 };
}

/** Expand coded indexed pixels vertically when Y-interlaced or Y-doubled header flags are set. */
function expandVertical(
  src: Uint8Array,
  width: number,
  codedHeight: number,
  flags: number,
): Uint8Array {
  if ((flags & (FLAG_Y_INTERLACED | FLAG_Y_DOUBLED)) === 0) {
    return src.slice();
  }
  const dst = new Uint8Array(width * codedHeight * 2);
  const doubleRows = (flags & FLAG_Y_DOUBLED) !== 0;
  for (let y = 0; y < codedHeight; y++) {
    const row = src.subarray(y * width, (y + 1) * width);
    const dstOff = y * 2 * width;
    dst.set(row, dstOff);
    if (doubleRows) dst.set(row, dstOff + width);
  }
  return dst;
}

function concatAudioChunks(
  chunks: Float32Array[],
  totalSamples: number,
  sampleRate: number,
): DecodedAudio | null {
  if (totalSamples <= 0 || sampleRate <= 0) return null;
  const samples = new Float32Array(totalSamples);
  let off = 0;
  for (const chunk of chunks) {
    samples.set(chunk, off);
    off += chunk.length;
  }
  return { sampleRate, samples };
}

function readSmkTables(
  data: Uint8Array,
  dv: DataView,
  header: SmkHeader,
): { frameSizes: Uint32Array; frameTypes: Uint8Array; trees: VideoTrees; framesDataOff: number } {
  const totalSlots = header.frames + ((header.flags & FLAG_RING_FRAME) !== 0 ? 1 : 0);
  const treesSize = dv.getUint32(0x34, true);
  const frameSizesOff = SMK_HEADER_SIZE;
  const frameTypesOff = frameSizesOff + totalSlots * 4;
  const treesOff = frameTypesOff + totalSlots;
  const framesDataOff = treesOff + treesSize;

  if (framesDataOff > data.byteLength) {
    throw new Error(`smk: truncated tables/trees (need ${framesDataOff}, have ${data.byteLength})`);
  }

  const frameSizes = new Uint32Array(totalSlots);
  for (let i = 0; i < totalSlots; i++) {
    frameSizes[i] = dv.getUint32(frameSizesOff + i * 4, true) & 0xffff_fffc;
  }
  const frameTypes = data.subarray(frameTypesOff, frameTypesOff + totalSlots);

  const treeReader = new BitReader(data, treesOff, framesDataOff);
  const trees: VideoTrees = {
    mmap: readBigTree(treeReader),
    mclr: readBigTree(treeReader),
    full: readBigTree(treeReader),
    type: readBigTree(treeReader),
  };
  return { frameSizes, frameTypes, trees, framesDataOff };
}

/**
 * Decode a complete Smacker (`SMK2` / `SMK4`) file into indexed frames + audio.
 *
 * When `decodeVideo` is false (e.g. headless runs that do not draw pictures),
 * frame pixel buffers are allocated as blank placeholders while audio and
 * header timing are still decoded cleanly.
 */
export function decodeSmk(data: Uint8Array, decodeVideo = true): SmkMovie {
  const header = parseSmkHeader(data);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const { frameSizes, frameTypes, trees, framesDataOff } = readSmkTables(data, dv, header);

  const { track: primaryTrack, rate: primaryRate } = findPrimaryAudioTrack(header.audioRates);
  const { width, codedHeight, height, flags, version } = header;

  if (decodeVideo && header.frames * width * height > SMK_MAX_TOTAL_PIXELS) {
    throw new Error(
      `smk: decoded video exceeds pixel budget (${header.frames} frames of ${width}x${height})`,
    );
  }

  const canvas = new Uint8Array(width * codedHeight);
  const pal = new Uint8ClampedArray(256 * 4);
  for (let i = 3; i < pal.length; i += 4) pal[i] = 255;
  const oldPal = new Uint8ClampedArray(256 * 4);

  const frames: SmkFrame[] = [];
  const audioChunks: Float32Array[] = [];
  let totalAudioSamples = 0;
  const blankPixels = decodeVideo ? null : new Uint8Array(width * height);

  let pos = framesDataOff;
  for (let f = 0; f < header.frames; f++) {
    const frameEnd = pos + frameSizes[f];
    if (frameEnd > data.byteLength) {
      throw new Error(`smk: frame ${f} truncated (need ${frameEnd}, have ${data.byteLength})`);
    }
    const fType = frameTypes[f];
    let p = fType & 1 ? decodePaletteChunk(data, pos, frameEnd, pal, oldPal) : pos;

    const aud = decodeFrameAudioTracks(
      data,
      dv,
      f,
      fType,
      p,
      frameEnd,
      header.audioRates,
      primaryTrack,
      audioChunks,
      SMK_MAX_TOTAL_AUDIO_SAMPLES - totalAudioSamples,
    );
    p = aud.pos;
    totalAudioSamples += aud.samplesAdded;

    if (decodeVideo && p < frameEnd) {
      decodeVideoBlocks(data, p, frameEnd, canvas, width, codedHeight, version, trees);
    }

    frames.push({
      pixels: decodeVideo ? expandVertical(canvas, width, codedHeight, flags) : blankPixels!,
      palette: pal.slice(),
      width,
      height,
    });
    pos = frameEnd;
  }

  return {
    header,
    frames,
    audio: concatAudioChunks(audioChunks, totalAudioSamples, primaryRate),
  };
}
