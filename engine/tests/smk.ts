/**
 * Smacker (`SMK2`/`SMK4`) decoder (engine/src/df/smk.ts) and `plugin("playsmacker")`
 * playback through `MoviePlayer` / `ScreenDirector`.
 *
 *   npx vitest run engine/tests/smk.ts
 *
 * Uses synthetic Smacker fixtures; needs no game data.
 */
import { describe, expect, test } from "vitest";
import { buildMovBytes } from "@dreamfactory/engine/df/mov-build";
import { decodeSmk, parseSmkHeader } from "@dreamfactory/engine/df/smk";
import type { DecodedAudio } from "@dreamfactory/engine/df/audio";
import { NullAudioSink, type AudioChannel, type AudioSink, type PlayHandle, type PlayOpts } from "@dreamfactory/engine/runtime/audio";
import { packPoint } from "@dreamfactory/engine/runtime/point";
import {
  SMK_ABORT_CLICK,
  SMK_ABORT_ESC,
  SMK_ABORT_SPACE,
  SMK_CENTER,
  SMK_FLAG_STRETCH,
  smackerVolume,
} from "@dreamfactory/engine/runtime/plugins";
import { GameSession } from "@dreamfactory/engine/runtime/session";
import { ScreenDirector } from "@dreamfactory/engine/web/screen-director";

/** LSB-first bit writer for building synthetic Smacker streams. */
class BitWriter {
  private readonly bytes: number[] = [];
  private buf = 0;
  private bits = 0;

  writeBit(b: number): void {
    this.buf |= (b & 1) << this.bits;
    if (++this.bits === 8) {
      this.bytes.push(this.buf);
      this.buf = 0;
      this.bits = 0;
    }
  }

  writeBits(val: number, n: number): void {
    for (let i = 0; i < n; i++) this.writeBit((val >>> i) & 1);
  }

  finish(): Uint8Array {
    if (this.bits > 0) this.bytes.push(this.buf);
    return new Uint8Array(this.bytes);
  }
}

/** Write a small 8-bit Huffman tree with `values` arranged as a balanced binary tree. */
function writeSmallTree(bw: BitWriter, values: number[]): Map<number, number[]> {
  const codes = new Map<number, number[]>();
  bw.writeBit(1); // tree present
  const emit = (vals: number[], prefix: number[]): void => {
    if (vals.length === 1) {
      bw.writeBit(0); // leaf
      bw.writeBits(vals[0], 8);
      codes.set(vals[0], prefix);
      return;
    }
    bw.writeBit(1); // internal
    const mid = vals.length >> 1;
    emit(vals.slice(0, mid), [...prefix, 0]);
    emit(vals.slice(mid), [...prefix, 1]);
  };
  emit(values, []);
  bw.writeBit(0); // trailing end-of-tree bit
  return codes;
}

/** Write a big 16-bit Huffman tree for an explicit set of 16-bit symbols (plus optional escape slots). */
function writeBigTree(
  bw: BitWriter,
  symbols: number[],
  escapes: [number, number, number] = [0xffff, 0xfffe, 0xfffd],
): Map<number, number[]> {
  const codes = new Map<number, number[]>();
  if (!symbols.length) {
    bw.writeBit(0); // empty tree
    return codes;
  }
  bw.writeBit(1); // big tree present
  const loVals = [...new Set(symbols.map((s) => s & 0xff))];
  const hiVals = [...new Set(symbols.map((s) => (s >> 8) & 0xff))];
  const loCodes = writeSmallTree(bw, loVals);
  const hiCodes = writeSmallTree(bw, hiVals);
  bw.writeBits(escapes[0], 16);
  bw.writeBits(escapes[1], 16);
  bw.writeBits(escapes[2], 16);

  const emit = (syms: number[], prefix: number[]): void => {
    if (syms.length === 1) {
      bw.writeBit(0); // leaf
      for (const b of loCodes.get(syms[0] & 0xff)!) bw.writeBit(b);
      for (const b of hiCodes.get((syms[0] >> 8) & 0xff)!) bw.writeBit(b);
      codes.set(syms[0], prefix);
      return;
    }
    bw.writeBit(1); // branch
    const mid = syms.length >> 1;
    emit(syms.slice(0, mid), [...prefix, 0]);
    emit(syms.slice(mid), [...prefix, 1]);
  };
  emit(symbols, []);
  bw.writeBit(0); // trailing end-of-tree bit
  return codes;
}

function writeCode(bw: BitWriter, codes: Map<number, number[]>, sym: number): void {
  const bits = codes.get(sym);
  if (!bits) throw new Error(`missing code for 0x${sym.toString(16)}`);
  for (const b of bits) bw.writeBit(b);
}

interface SynthFrame {
  palette?: Uint8Array;
  audio0?: Uint8Array;
  video?: Uint8Array;
}

function encodeSynthFrame(f: SynthFrame): { type: number; bytes: Uint8Array } {
  let type = 0;
  const parts: Uint8Array[] = [];
  if (f.palette) {
    type |= 1;
    parts.push(f.palette);
  }
  if (f.audio0) {
    type |= 2;
    const chunk = new Uint8Array(4 + f.audio0.length);
    new DataView(chunk.buffer).setUint32(0, chunk.length, true);
    chunk.set(f.audio0, 4);
    parts.push(chunk);
  }
  if (f.video) parts.push(f.video);
  const rawLen = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array((rawLen + 3) & ~3);
  let off = 0;
  for (const p of parts) {
    buf.set(p, off);
    off += p.length;
  }
  return { type, bytes: buf };
}

function buildSmkFile(opts: {
  version?: "SMK2" | "SMK4";
  width: number;
  height: number;
  ptsInc?: number;
  flags?: number;
  audioRate0?: number;
  trees: Uint8Array;
  frames: SynthFrame[];
}): Uint8Array {
  const {
    version = "SMK2",
    width,
    height,
    ptsInc = -6666,
    flags = 0,
    audioRate0 = 0,
    trees,
    frames,
  } = opts;

  const hdr = new Uint8Array(104);
  const hdv = new DataView(hdr.buffer);
  for (let i = 0; i < 4; i++) hdr[i] = version.charCodeAt(i);
  hdv.setUint32(4, width, true);
  hdv.setUint32(8, height, true);
  hdv.setUint32(12, frames.length, true);
  hdv.setInt32(16, ptsInc, true);
  hdv.setUint32(20, flags, true);
  hdv.setUint32(0x18, audioRate0 ? 4096 : 0, true);
  hdv.setUint32(0x34, trees.length, true);
  hdv.setUint32(0x48, audioRate0, true);

  const encodedFrames = frames.map(encodeSynthFrame);

  const totalFramesBytes = encodedFrames.reduce((n, f) => n + f.bytes.length, 0);
  const out = new Uint8Array(104 + frames.length * 4 + frames.length + trees.length + totalFramesBytes);
  out.set(hdr, 0);
  const dv = new DataView(out.buffer);
  let pos = 104;
  for (let i = 0; i < encodedFrames.length; i++) {
    dv.setUint32(pos, encodedFrames[i].bytes.length | (i === 0 ? 1 : 0), true);
    pos += 4;
  }
  for (const f of encodedFrames) out[pos++] = f.type;
  out.set(trees, pos);
  pos += trees.length;
  for (const f of encodedFrames) {
    out.set(f.bytes, pos);
    pos += f.bytes.length;
  }
  return out;
}

/** Build a packed 2-frame 8x4 SMK2 clip exercising palette delta/copy, all 4 video opcodes, MTF, and 8-bit mono DPCM audio. */
function makeRichSmk2(): Uint8Array {
  // 8x4 -> 2 blocks (blk 0 at x=0..3, blk 1 at x=4..7)
  // Frame 0:
  //   palette: idx 0 = (0,0,0), idx 1 = (63,0,0) -> (255,0,0), idx 2 = (0,63,0) -> (0,255,0), idx 3 = (0,0,63) -> (0,0,255)
  //   blk 0: solid colour 1 (typeVal = 3 | (0<<2) | (1<<8) = 0x0103)
  //   blk 1: mono c0=2, c1=3 (mclr = 0x0302), checker map = 0x5a5a (typeVal = 0)
  // Frame 1:
  //   palette: skip 0..1 (0x81), copy 1 entry from oldPal[1] into idx 2 (0x40, 1) -> idx 2 becomes red (255,0,0)!
  //   blk 0: void/skip (typeVal = 2) -> stays colour 1
  //   blk 1: full 4x4 using fullTree symbols 0x0201 (right) and 0x0300 (left) per row -> [0,3,1,2] repeated, using MTF escape0 for rows 1..3!
  const typeSolid1 = 0x0103;
  const typeMono = 0x0000;
  const typeVoid = 0x0002;
  const typeFull = 0x0001;
  const mclrVal = 0x0302;
  const mmapVal = 0x5a5a;
  const fullRight = 0x0201;
  const fullLeft = 0x0300;
  const esc0 = 0xaaaa;
  const esc1 = 0xbbbb;
  const esc2 = 0xcccc;

  const tbw = new BitWriter();
  const mmapCodes = writeBigTree(tbw, [mmapVal]);
  const mclrCodes = writeBigTree(tbw, [mclrVal]);
  const fullCodes = writeBigTree(tbw, [fullRight, fullLeft, esc0, esc1], [esc0, esc1, esc2]);
  const typeCodes = writeBigTree(tbw, [typeMono, typeFull, typeVoid, typeSolid1]);
  const trees = tbw.finish();

  // Frame 0 palette: sizeByte=4 -> 16 bytes total (1 size byte + 12 literal RGB bytes + 3 padding/skip)
  const pal0 = new Uint8Array(16);
  pal0[0] = 4; // 4 * 4 = 16 bytes
  pal0.set([0, 0, 0, 63, 0, 0, 0, 63, 0, 0, 0, 63, 0x80 | 127], 1);

  // Frame 1 palette: skip 2 entries (0x81), copy 1 from oldPal[1] (0x40, 1) -> 4 bytes total
  const pal1 = new Uint8Array([1, 0x81, 0x40, 1]);

  // Frame 0 audio: 8-bit mono Huffman DPCM, 4 samples: seed=128, delta=+16 -> 128, 144, 160, 176
  const abw = new BitWriter();
  abw.writeBit(1); // present
  abw.writeBit(0); // mono
  abw.writeBit(0); // 8-bit
  writeSmallTree(abw, [16]);
  abw.writeBits(128, 8);
  const abits = abw.finish();
  const audio0 = new Uint8Array(4 + abits.length);
  new DataView(audio0.buffer).setUint32(0, 4, true); // 4 unpacked bytes
  audio0.set(abits, 4);

  // Frame 0 video
  const v0 = new BitWriter();
  writeCode(v0, typeCodes, typeSolid1);
  writeCode(v0, typeCodes, typeMono);
  writeCode(v0, mclrCodes, mclrVal);
  writeCode(v0, mmapCodes, mmapVal);

  // Frame 1 video: void blk 0, full blk 1 (row 0 uses literals fullRight & fullLeft; rows 1..3 use esc1 which returns previous-previous = last[1]!)
  const v1 = new BitWriter();
  writeCode(v1, typeCodes, typeVoid);
  writeCode(v1, typeCodes, typeFull);
  // Row 0: p1 = fullRight (last=[fullRight,0,0]), p0 = fullLeft (last=[fullLeft,fullRight,0])
  writeCode(v1, fullCodes, fullRight);
  writeCode(v1, fullCodes, fullLeft);
  // Rows 1..3: p1 = esc1 -> fullRight (last=[fullRight,fullLeft,fullRight]), p0 = esc1 -> fullLeft
  for (let r = 1; r < 4; r++) {
    writeCode(v1, fullCodes, esc1);
    writeCode(v1, fullCodes, esc1);
  }

  return buildSmkFile({
    width: 8,
    height: 4,
    ptsInc: -6666, // 66.66 ms/frame
    audioRate0: 0xc0005622, // packed + present + 8-bit mono @ 22050 Hz
    trees,
    frames: [
      { palette: pal0, audio0, video: v0.finish() },
      { palette: pal1, video: v1.finish() },
    ],
  });
}

describe("Smacker decoder (df/smk.ts)", () => {
  test("decodes SMK2 palette delta/copy, solid/mono/void/full blocks, MTF cache, and 8-bit mono DPCM audio", () => {
    const bytes = makeRichSmk2();
    const smk = decodeSmk(bytes);

    expect(smk.header.version).toBe(2);
    expect(smk.header.width).toBe(8);
    expect(smk.header.height).toBe(4);
    expect(smk.header.frames).toBe(2);
    expect(smk.header.frameMs).toBeCloseTo(66.66, 2);
    expect(smk.frames).toHaveLength(2);

    // Frame 0 palette
    const f0 = smk.frames[0];
    expect([f0.palette[0], f0.palette[1], f0.palette[2], f0.palette[3]]).toEqual([0, 0, 0, 255]);
    expect([f0.palette[4], f0.palette[5], f0.palette[6]]).toEqual([255, 0, 0]);
    expect([f0.palette[8], f0.palette[9], f0.palette[10]]).toEqual([0, 255, 0]);
    expect([f0.palette[12], f0.palette[13], f0.palette[14]]).toEqual([0, 0, 255]);

    // Frame 0 pixels: left 4x4 is solid 1; right 4x4 is mono c0=2, c1=3 with map 0x5a5a
    // Row 0 nibble = 0xa (1010b -> bits 0..3 = 0,1,0,1 -> [2,3,2,3])
    // Row 1 nibble = 0x5 (0101b -> bits 0..3 = 1,0,1,0 -> [3,2,3,2])
    expect(Array.from(f0.pixels.subarray(0, 8))).toEqual([1, 1, 1, 1, 2, 3, 2, 3]);
    expect(Array.from(f0.pixels.subarray(8, 16))).toEqual([1, 1, 1, 1, 3, 2, 3, 2]);
    expect(Array.from(f0.pixels.subarray(16, 24))).toEqual([1, 1, 1, 1, 2, 3, 2, 3]);
    expect(Array.from(f0.pixels.subarray(24, 32))).toEqual([1, 1, 1, 1, 3, 2, 3, 2]);

    // Frame 1 palette: idx 2 copied from oldPal[1] -> red (255, 0, 0)
    const f1 = smk.frames[1];
    expect([f1.palette[8], f1.palette[9], f1.palette[10]]).toEqual([255, 0, 0]);
    // Frame 1 pixels: left 4x4 skipped (still 1); right 4x4 full [0, 3, 1, 2] across all 4 rows via MTF
    for (let r = 0; r < 4; r++) {
      expect(Array.from(f1.pixels.subarray(r * 8, r * 8 + 8))).toEqual([1, 1, 1, 1, 0, 3, 1, 2]);
    }

    // Audio: 4 samples [128, 144, 160, 176] -> [0, 0.125, 0.25, 0.375] @ 22050 Hz
    expect(smk.audio).not.toBeNull();
    expect(smk.audio!.sampleRate).toBe(22050);
    expect(Array.from(smk.audio!.samples)).toEqual([0, 0.125, 0.25, 0.375]);
  });

  test("decodes multi-leaf 16-bit mono/stereo Huffman DPCM, uncompressed PCM, and all SMK4 sub-block modes", () => {
    // 16-bit mono Huffman DPCM with 2-leaf trees so lo-before-hi order is actively verified:
    // tLo = [0x01, 0x02] (bit 0 -> 0x01, bit 1 -> 0x02)
    // tHi = [0x03, 0x04] (bit 0 -> 0x03, bit 1 -> 0x04)
    // seed hi=0x01 lo=0x00 (0x0100)
    // sample 1 bits: lo=0 (0x01), hi=1 (0x04) -> delta +0x0401 -> 0x0501
    // sample 2 bits: lo=1 (0x02), hi=0 (0x03) -> delta +0x0302 -> 0x0803
    const abw = new BitWriter();
    abw.writeBit(1);
    abw.writeBit(0); // mono
    abw.writeBit(1); // 16-bit
    writeSmallTree(abw, [0x01, 0x02]);
    writeSmallTree(abw, [0x03, 0x04]);
    abw.writeBits(0x01, 8);
    abw.writeBits(0x00, 8);
    abw.writeBit(0); // s1 lo=0x01
    abw.writeBit(1); // s1 hi=0x04
    abw.writeBit(1); // s2 lo=0x02
    abw.writeBit(0); // s2 hi=0x03
    const abits = abw.finish();
    const audio16 = new Uint8Array(4 + abits.length);
    new DataView(audio16.buffer).setUint32(0, 6, true); // 3 samples * 2 bytes
    audio16.set(abits, 4);

    // 16-bit stereo Huffman DPCM with 2-leaf trees verifying L(lo,hi) then R(lo,hi):
    // seedR=0x0010, seedL=0x0020 -> avg 24
    // sample 1: lLo=0(1), lHi=1(4) -> +0x0401 (L=0x0421=1057); rLo=0(5), rHi=1(8) -> +0x0805 (R=0x0815=2069) -> avg 1563
    const sbw = new BitWriter();
    sbw.writeBit(1);
    sbw.writeBit(1); // stereo
    sbw.writeBit(1); // 16-bit
    writeSmallTree(sbw, [0x01, 0x02]); // tLLo
    writeSmallTree(sbw, [0x03, 0x04]); // tLHi
    writeSmallTree(sbw, [0x05, 0x06]); // tRLo
    writeSmallTree(sbw, [0x07, 0x08]); // tRHi
    sbw.writeBits(0x00, 8); sbw.writeBits(0x10, 8); // seedR = 0x0010
    sbw.writeBits(0x00, 8); sbw.writeBits(0x20, 8); // seedL = 0x0020
    sbw.writeBit(0); sbw.writeBit(1); // L delta = 0x0401
    sbw.writeBit(0); sbw.writeBit(1); // R delta = 0x0805
    const sbits = sbw.finish();
    const audio16Stereo = new Uint8Array(4 + sbits.length);
    new DataView(audio16Stereo.buffer).setUint32(0, 8, true); // 2 stereo samples * 4 bytes
    audio16Stereo.set(sbits, 4);

    // SMK4 16x4 (4 blocks) exercising ALL 3 bitstream sub-modes + multi-block run=2:
    //   run 1 (blks 0..1, run=2 -> typeVal = 1 | (1<<2) = 0x0005): bit `1` -> mode 1 (2x2 doubled)
    //   run 2 (blk 2, run=1 -> typeVal = 0x0001): bits `0, 1` -> mode 2 (4x2 line-doubled)
    //   run 3 (blk 3, run=1 -> typeVal = 0x0001): bits `0, 0` -> mode 0 (4x4 full)
    const tbw = new BitWriter();
    writeBigTree(tbw, []);
    writeBigTree(tbw, []);
    const fullCodes = writeBigTree(tbw, [0x0201, 0x0403, 0x0605, 0x0807]);
    const typeCodes = writeBigTree(tbw, [0x0001, 0x0005]);
    const vbw = new BitWriter();
    // Run 1: 2 blocks of mode 1 (bit `1` read ONCE for both blocks!)
    writeCode(vbw, typeCodes, 0x0005);
    vbw.writeBit(1);
    writeCode(vbw, fullCodes, 0x0201);
    writeCode(vbw, fullCodes, 0x0403);
    writeCode(vbw, fullCodes, 0x0605);
    writeCode(vbw, fullCodes, 0x0807);
    // Run 2: 1 block of mode 2 (bits `0, 1`) -> top 2 rows [1,2,3,4], bottom 2 rows [5,6,7,8]
    writeCode(vbw, typeCodes, 0x0001);
    vbw.writeBit(0);
    vbw.writeBit(1);
    writeCode(vbw, fullCodes, 0x0403); // right pair [3,4]
    writeCode(vbw, fullCodes, 0x0201); // left pair [1,2]
    writeCode(vbw, fullCodes, 0x0807); // right pair [7,8]
    writeCode(vbw, fullCodes, 0x0605); // left pair [5,6]
    // Run 3: 1 block of mode 0 (bits `0, 0`) -> 4 rows of [1,2,3,4]
    writeCode(vbw, typeCodes, 0x0001);
    vbw.writeBit(0);
    vbw.writeBit(0);
    for (let r = 0; r < 4; r++) {
      writeCode(vbw, fullCodes, 0x0403);
      writeCode(vbw, fullCodes, 0x0201);
    }

    const smk4 = decodeSmk(
      buildSmkFile({
        version: "SMK4",
        width: 16,
        height: 4,
        ptsInc: 50,
        audioRate0: 0xe0005622,
        trees: tbw.finish(),
        frames: [{ audio0: audio16, video: vbw.finish() }],
      }),
    );
    expect(smk4.header.version).toBe(4);
    expect(smk4.header.frameMs).toBe(50);
    // Row 0 across all 4 blocks: blk0 [1,1,2,2], blk1 [5,5,6,6], blk2 [1,2,3,4], blk3 [1,2,3,4]
    expect(Array.from(smk4.frames[0].pixels.subarray(0, 16))).toEqual([
      1, 1, 2, 2, 5, 5, 6, 6, 1, 2, 3, 4, 1, 2, 3, 4,
    ]);
    // Row 2 across all 4 blocks: blk0 [3,3,4,4], blk1 [7,7,8,8], blk2 [5,6,7,8], blk3 [1,2,3,4]
    expect(Array.from(smk4.frames[0].pixels.subarray(32, 48))).toEqual([
      3, 3, 4, 4, 7, 7, 8, 8, 5, 6, 7, 8, 1, 2, 3, 4,
    ]);
    expect(Array.from(smk4.audio!.samples, (x) => Math.round(x * 32768))).toEqual([
      0x0100, 0x0501, 0x0803,
    ]);

    // 16-bit stereo verification
    const stereoSmk = decodeSmk(
      buildSmkFile({
        width: 4,
        height: 4,
        audioRate0: 0xf0005622,
        trees: new Uint8Array([0]),
        frames: [{ audio0: audio16Stereo, video: new Uint8Array(4) }],
      }),
    );
    expect(Array.from(stereoSmk.audio!.samples, (x) => Math.round(x * 32768))).toEqual([24, 1563]);

    // Uncompressed 8-bit PCM + Y-doubled (flags=4) & Y-interlaced (flags=2) + ring frame (flags=1)
    const pcmRaw = new Uint8Array([128, 192, 64]);
    const yDbl = decodeSmk(
      buildSmkFile({
        width: 4,
        height: 4,
        ptsInc: 0, // default 100 ms/frame
        flags: 4,
        audioRate0: 0x40002b11,
        trees: new Uint8Array([0]),
        frames: [{ audio0: pcmRaw, video: new Uint8Array(4) }],
      }),
    );
    expect(yDbl.header.frameMs).toBe(100);
    expect(yDbl.header.codedHeight).toBe(4);
    expect(yDbl.header.height).toBe(8);
    expect(yDbl.frames[0].pixels).toHaveLength(32);
    expect(yDbl.audio!.sampleRate).toBe(11025);
    expect(Array.from(yDbl.audio!.samples)).toEqual([0, 0.5, -0.5]);

    // Y-interlaced (flags=2): odd scanlines stay zeroed while even scanlines carry coded pixels
    const tbwSolid = new BitWriter();
    writeBigTree(tbwSolid, []);
    writeBigTree(tbwSolid, []);
    writeBigTree(tbwSolid, []);
    const tcSolid = writeBigTree(tbwSolid, [0x0703, 0x0002]); // solid color 7 (bit 0) vs void (bit 1)
    const vSolid = new BitWriter();
    writeCode(vSolid, tcSolid, 0x0703);
    const yInt = decodeSmk(
      buildSmkFile({
        width: 4,
        height: 4,
        flags: 2,
        trees: tbwSolid.finish(),
        frames: [{ video: vSolid.finish() }],
      }),
    );
    expect(yInt.header.height).toBe(8);
    expect(Array.from(yInt.frames[0].pixels.subarray(0, 8))).toEqual([7, 7, 7, 7, 0, 0, 0, 0]);
  });

  test("handles FLAG_RING_FRAME, decodeVideo=false fast path, and rejects malformed or oversized inputs", () => {
    const smk = decodeSmk(makeRichSmk2(), false);
    expect(smk.frames).toHaveLength(2);
    expect(smk.frames[0].pixels.every((b) => b === 0)).toBe(true);
    expect(smk.audio!.samples).toHaveLength(4);

    // FLAG_RING_FRAME (bit 0): header.frames playable frames + 1 trailing ring slot in tables
    const ringBase = buildSmkFile({
      width: 4,
      height: 4,
      flags: 0,
      trees: new Uint8Array([0]),
      frames: [{ video: new Uint8Array(4) }, { video: new Uint8Array(4) }],
    });
    const ringDv = new DataView(ringBase.buffer);
    ringDv.setUint32(12, 1, true); // 1 playable frame + 1 ring frame = 2 table slots
    ringDv.setUint32(20, 1, true); // FLAG_RING_FRAME
    const ringSmk = decodeSmk(ringBase);
    expect(ringSmk.frames).toHaveLength(1);

    expect(() => parseSmkHeader(new Uint8Array(10))).toThrow(/truncated header/);
    const badMagic = new Uint8Array(104);
    badMagic.set([66, 73, 75, 105]);
    expect(() => parseSmkHeader(badMagic)).toThrow(/unsupported signature/);

    const badDims = new Uint8Array(104);
    badDims.set([83, 77, 75, 50]);
    new DataView(badDims.buffer).setUint32(4, 5, true); // not multiple of 4
    new DataView(badDims.buffer).setUint32(8, 4, true);
    new DataView(badDims.buffer).setUint32(12, 1, true);
    expect(() => parseSmkHeader(badDims)).toThrow(/invalid dimensions/);

    // Cumulative pixel DoS guard: 1024x1024 x 300 frames = 314 MB > 256 MB cap
    const hugeHeader = new Uint8Array(104 + 300 * 5 + 1);
    hugeHeader.set([83, 77, 75, 50]);
    const hdv = new DataView(hugeHeader.buffer);
    hdv.setUint32(4, 1024, true);
    hdv.setUint32(8, 1024, true);
    hdv.setUint32(12, 300, true);
    hdv.setUint32(0x34, 1, true);
    expect(() => decodeSmk(hugeHeader, true)).toThrow(/pixel budget/);
  });

  test("smackerVolume matches SmakPlug.dll jump table", () => {
    expect(smackerVolume(0)).toBe(0);
    expect(smackerVolume(1)).toBe(0.5);
    expect(smackerVolume(2)).toBe(0.75);
    expect(smackerVolume(9)).toBe(1);
    expect(smackerVolume(18000)).toBe(1);
    expect(smackerVolume(-1)).toBe(1);
  });
});

class RecordingAudioSink extends NullAudioSink implements AudioSink {
  plays: { channel: AudioChannel; audio: DecodedAudio; opts?: PlayOpts; stopped: boolean }[] = [];

  override play(channel: AudioChannel, audio: DecodedAudio, opts?: PlayOpts): PlayHandle {
    const rec = { channel, audio, opts, stopped: false };
    this.plays.push(rec);
    return {
      get done() {
        return rec.stopped;
      },
      stop() {
        rec.stopped = true;
      },
    };
  }
}

describe("plugin('playsmacker') + ScreenDirector / MoviePlayer", () => {
  test("resolves colon-separated paths by basename, paces frames from t=0, and resolves on end", async () => {
    const clip = makeRichSmk2();
    const files = new Map<string, Uint8Array>([["v001.smk", clip]]);
    const audio = new RecordingAudioSink();
    const session = new GameSession((name) => files.get(name.toLowerCase()) ?? null, audio);
    session.modalMovies = true;
    const dir = new ScreenDirector(session, { width: 640, height: 480 });

    const call = (name: string, ...args: (string | number)[]) =>
      session.interp.builtins.get(name)!(session.interp, args, {} as never, undefined as never);

    let done = false;
    const p = Promise.resolve(
      call("plugin", "playsmacker", "MDKitchen:Assets:Recipe:bbr:V001.smk", packPoint(89, 84), 3),
    ).then((v) => {
      done = true;
      return v;
    });

    expect(dir.moviePlaying).toBe(true);
    expect(dir.movieFile).toBe("v001.smk");
    expect(dir.screenOwner()).toBe("movie");
    expect(dir.movies.frame).toMatchObject({ width: 8, height: 4, originX: 89, originY: 84 });
    expect(audio.plays).toHaveLength(1);
    expect(audio.plays[0].channel).toBe("voice");
    expect(audio.plays[0].opts?.volume).toBe(1);

    // Anchor at t=0 -> frame 0
    dir.tick(0);
    expect(dir.movies.framePos).toBe(0);
    expect(done).toBe(false);

    // Advance past 66.66ms -> frame 1
    dir.tick(70);
    expect(dir.movies.framePos).toBe(1);
    expect(done).toBe(false);

    // Advance past 2 * 66.66ms -> clip finishes naturally, audio stopped, overlay cleared
    dir.tick(140);
    expect(await p).toBe(0);
    expect(done).toBe(true);
    expect(dir.moviePlaying).toBe(false);
    expect(audio.plays[0].stopped).toBe(true);
    // Picture-in-picture overlay does not leave the screen stuck in "held"
    expect(dir.screenOwner()).toBe("world");
  });

  test("enforces SmakPlug abort flags (Space/click/Escape), (-1000,-1000) centering, and abandonMovie", async () => {
    const clip = makeRichSmk2();
    const audio = new RecordingAudioSink();
    const session = new GameSession((name) => (name === "v001.smk" ? clip : null), audio);
    session.modalMovies = true;
    const dir = new ScreenDirector(session, { width: 640, height: 480 });

    // 1. Centering + Space-only abort (flags = SMK_ABORT_SPACE)
    const p1 = dir.playSmacker("v001.smk", {
      x: SMK_CENTER,
      y: SMK_CENTER,
      flags: SMK_ABORT_SPACE,
      volume: 0.5,
    });
    expect(dir.movies.frame).toMatchObject({ originX: 316, originY: 238 });
    expect(dir.movies.clickableAt(10, 10)).toBe(false);
    // Click and Escape are ignored when only Space is armed
    dir.movies.click(10, 10);
    expect(dir.movies.key(".", true)).toBe(false);
    expect(dir.moviePlaying).toBe(true);
    // Space aborts
    expect(dir.movies.key(" ", false)).toBe(true);
    await p1;
    expect(dir.moviePlaying).toBe(false);

    // 2. Click abort (flags = SMK_ABORT_CLICK)
    const p2 = dir.playSmacker("v001.smk", { x: 0, y: 0, flags: SMK_ABORT_CLICK, volume: 1 });
    expect(dir.movies.clickableAt(10, 10)).toBe(true);
    expect(dir.movies.key(" ", false)).toBe(false);
    dir.movies.click(10, 10);
    await p2;
    expect(dir.moviePlaying).toBe(false);

    // 3. Escape abort (flags = SMK_ABORT_ESC)
    const p3 = dir.playSmacker("v001.smk", { x: 0, y: 0, flags: SMK_ABORT_ESC, volume: 0 });
    // volume=0 plays silently (no audio handle created)
    expect(audio.plays).toHaveLength(2);
    expect(dir.movies.key(".", true)).toBe(true);
    await p3;
    expect(dir.moviePlaying).toBe(false);

    // 4. abandonMovie resolves pending modal play
    const p4 = dir.playSmacker("v001.smk", { x: 0, y: 0, flags: 0, volume: 1 });
    expect(dir.moviePlaying).toBe(true);
    dir.abandonMovie();
    await p4;
    expect(dir.moviePlaying).toBe(false);

    // 5. SMK_FLAG_STRETCH (bit 3): fits 8x4 aspect-preservingly into 640x480 -> 640x320 at (0, 80)
    const p5 = dir.playSmacker("v001.smk", {
      x: 10,
      y: 20,
      flags: SMK_FLAG_STRETCH | SMK_ABORT_CLICK,
      volume: 0,
    });
    expect(dir.movies.frame).toMatchObject({ width: 640, height: 320, originX: 0, originY: 80 });
    expect(dir.movies.frame!.pixels).toHaveLength(640 * 320);
    // Top-left quadrant comes from solid block 0 (colour index 1)
    expect(dir.movies.frame!.pixels[0]).toBe(1);
    dir.movies.click(0, 0);
    await p5;
  });

  test("a late movie fetch cannot replace a clip of the other format", async () => {
    const native = buildMovBytes({
      palette: new Uint8Array([0, 0, 0, 255, 255, 255]),
      width: 2, height: 2, minHoldTicks: 4,
      frames: [6, 1].map((type) => ({
        name: "frame" + type, art: new Uint8Array(4).fill(1), type, flags: 0, holdTicks: 0,
      })),
    });
    const clip = makeRichSmk2();
    const files = new Map([["new.smk", clip], ["new.mov", native]]);
    const audio = new RecordingAudioSink();
    const session = new GameSession((name) => files.get(name) ?? null, audio);
    const dir = new ScreenDirector(session, { width: 640, height: 480 });
    const opts = { x: 0, y: 0, flags: SMK_ABORT_CLICK, volume: 1 };
    let deliver!: (bytes: Uint8Array) => void;
    session.ensureFile = (name) => new Promise<void>((resolve) => {
      deliver = (bytes) => {
        files.set(name, bytes);
        resolve();
      };
    });

    const oldMovie = dir.playMovie("old.mov");
    dir.abandonMovie();
    const newClip = dir.playSmacker("new.smk", opts);
    expect(dir.movieFile).toBe("new.smk");
    deliver(native);
    await Promise.resolve();
    dir.tick(0);
    dir.tick(70);
    expect(dir.movieFile).toBe("new.smk");
    dir.movies.click(12, 12);
    expect(dir.moviePlaying).toBe(false);
    expect(audio.plays[0].stopped).toBe(true);
    await Promise.all([oldMovie, newClip]);

    const oldClip = dir.playSmacker("old.smk", opts);
    const newMovie = dir.playMovie("new.mov");
    expect(dir.movieFile).toBe("new.mov");
    deliver(clip);
    await oldClip;
    expect(dir.movieFile).toBe("new.mov");
    expect(audio.plays).toHaveLength(1);
    dir.abandonMovie();
    await newMovie;
  });

  test("an abandoned Smacker lookup stops before the second path fetch", async () => {
    const session = new GameSession(() => null, new NullAudioSink());
    const requested: string[] = [];
    session.ensureFile = async (name) => { requested.push(name); };
    const dir = new ScreenDirector(session, { width: 640, height: 480 });
    const p = dir.playSmacker("Recipe:bbr:v001.smk", { x: 0, y: 0, flags: 0, volume: 1 });
    dir.abandonMovie();
    await p;
    expect(requested).toEqual(["v001.smk"]);
    expect(dir.moviePlaying).toBe(false);
  });

  test("guards against async fetch races on abandonMovie and concurrent playSmacker", async () => {
    const clip = makeRichSmk2();
    const cache = new Map<string, Uint8Array>();
    const pendingFetches = new Map<string, () => void>();
    const audio = new RecordingAudioSink();
    const session = new GameSession((name) => cache.get(name.toLowerCase()) ?? null, audio);
    session.ensureFile = (name) =>
      new Promise<void>((resolve) => {
        pendingFetches.set(name.toLowerCase(), () => {
          cache.set(name.toLowerCase(), clip);
          resolve();
        });
      });
    const dir = new ScreenDirector(session, { width: 640, height: 480 });

    // Case 1: abandonMovie arrives while A.smk is still fetching -> late arrival must not start playback
    const pA = dir.playSmacker("a.smk", { x: 0, y: 0, flags: 0, volume: 1 });
    expect(pendingFetches.has("a.smk")).toBe(true);
    dir.abandonMovie();
    pendingFetches.get("a.smk")!();
    await pA;
    expect(dir.moviePlaying).toBe(false);
    expect(audio.plays).toHaveLength(0);

    // Case 2: cached B.smk starts while C.smk is fetching -> C.smk arriving must not hijack B.smk
    cache.set("b.smk", clip);
    const pC = dir.playSmacker("c.smk", { x: 0, y: 0, flags: 0, volume: 1 });
    const pB = dir.playSmacker("b.smk", { x: 10, y: 20, flags: SMK_ABORT_CLICK, volume: 1 });
    expect(dir.movieFile).toBe("b.smk");
    pendingFetches.get("c.smk")!();
    await pC;
    // B.smk is still playing untouched with its single audio handle
    expect(dir.movieFile).toBe("b.smk");
    expect(audio.plays).toHaveLength(1);
    dir.movies.click(0, 0);
    await pB;
    expect(dir.moviePlaying).toBe(false);
    expect(audio.plays[0].stopped).toBe(true);
  });
});
