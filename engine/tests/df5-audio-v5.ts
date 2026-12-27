/**
 * DreamFactory 5 SOUN block decoding (engine/src/df/audio.ts) and AudioLibrary
 * exact-then-stripped `.wav` lookup (engine/src/runtime/audio.ts), pinned
 * against MDKitchen.exe `wave.c` (`0x4704e9..0x470ce0`, `0x4728f0..0x472a40`).
 *
 *   npx vitest run engine/tests/df5-audio-v5.ts
 *
 * Needs no game data.
 */
import { expect, test } from "vitest";
import { decodeAudioContainer } from "@dreamfactory/engine/df/audio";
import { buildBankBytes } from "@dreamfactory/engine/df/banks-build";
import { i16, i32 } from "@dreamfactory/engine/df/build";
import { AudioLibrary } from "@dreamfactory/engine/runtime/audio";

function v5Soun(
  opts: { ima: number; codec: number; rate: number; blockBytes: number; totalBytes: number },
  blocks: Uint8Array[],
): Uint8Array {
  const tableStart = 0x2c;
  const payloadStart = tableStart + (blocks.length + 1) * 4;
  const totalLen = payloadStart + blocks.reduce((s, b) => s + b.length, 0);
  const d = new Uint8Array(totalLen);
  d[2] = 5;
  d.set([0x4e, 0x55, 0x4f, 0x53], 4); // "NUOS"
  i16(d, 0x18, opts.ima);
  i16(d, 0x1a, opts.codec);
  i32(d, 0x1c, opts.rate);
  i32(d, 0x20, opts.blockBytes);
  i32(d, 0x24, opts.totalBytes);
  i32(d, 0x28, blocks.length);
  let off = payloadStart;
  for (let i = 0; i < blocks.length; i++) {
    i32(d, tableStart + i * 4, off);
    d.set(blocks[i], off);
    off += blocks[i].length;
  }
  i32(d, tableStart + blocks.length * 4, off);
  return d;
}

test("v5 IMA ADPCM caps each block at blockBytes >> 1 so trailing padding nibbles do not drift", () => {
  // 2 blocks of 4 samples each (blockBytes = 8 -> 4 samples = 1 predictor + 3 nibbles,
  // packed into 3 + 2 = 5 bytes where byte 4's high nibble is unused padding).
  const b0 = new Uint8Array(5);
  i16(b0, 0, 100);
  b0[2] = 0; // step index 0 -> step 7
  b0[3] = 0x04; // low nibble 4 (+7 -> 107, idx 2), high nibble 0 (+1 -> 108, idx 1)
  b0[4] = 0x74; // low nibble 4 (+9 -> 117), high nibble 7 (padding — must NOT be emitted)

  const b1 = new Uint8Array(5);
  i16(b1, 0, -500);
  b1[2] = 0;
  b1[3] = 0x00;
  b1[4] = 0x00;

  const chunk = v5Soun(
    { ima: 1, codec: 2, rate: 22050, blockBytes: 8, totalBytes: 16 },
    [b0, b1],
  );
  const decoded = decodeAudioContainer(chunk);
  expect(decoded.sampleRate).toBe(22050);
  expect(decoded.samples).toHaveLength(8);
  expect(decoded.samples[0]).toBe(100 / 32768);
  expect(decoded.samples[1]).toBe(107 / 32768);
  expect(decoded.samples[2]).toBe(108 / 32768);
  expect(decoded.samples[3]).toBe(117 / 32768);
  // Block 1 starts right at index 4 with its predictor (-500), with zero drift
  expect(decoded.samples[4]).toBe(-500 / 32768);
});

test("v5 V40 decodes per block at full 16-bit scale ((state - 0x40) << 9)", () => {
  // Block 0: initial 0x40 (0), literal 0x3f (-512), repeat 2x (-512, -512) -> 4 samples
  const b0 = new Uint8Array([0x40, 0x3f, 0xc1]);
  // Block 1: initial 0x41 (+512), 1 nibble pair 0x1f (+1 -> 0x42 = +1024, -1 -> 0x41 = +512), literal 0x00 (-32768)
  const b1 = new Uint8Array([0x41, 0x80, 0x1f, 0x00]);
  const chunk = v5Soun(
    { ima: 0, codec: 1, rate: 22050, blockBytes: 4, totalBytes: 8 },
    [b0, b1],
  );
  const decoded = decodeAudioContainer(chunk);
  expect(Array.from(decoded.samples)).toEqual([
    0,
    -512 / 32768,
    -512 / 32768,
    -512 / 32768,
    512 / 32768,
    1024 / 32768,
    512 / 32768,
    -32768 / 32768,
  ]);
});

test("v5 V41 resets running sample to 0 at each block boundary", () => {
  // Block 0: absolute 0x81 (+512), delta +1 (+544)
  const b0 = new Uint8Array([0x81, 0x01]);
  // Block 1 starts with a delta (+1): running sample must reset to 0 -> +32, not 544 + 32
  const b1 = new Uint8Array([0x01, 0x01]);
  const chunk = v5Soun(
    { ima: 0, codec: 2, rate: 22050, blockBytes: 4, totalBytes: 8 },
    [b0, b1],
  );
  const decoded = decodeAudioContainer(chunk);
  expect(Array.from(decoded.samples)).toEqual([
    512 / 32768,
    544 / 32768,
    32 / 32768,
    64 / 32768,
  ]);
});

test("AudioLibrary.sound matches literal .wav identifiers before stripping .wav", () => {
  const toneA = { sampleRate: 22050, samples: new Float32Array([0.25, 0.25]) };
  const toneB = { sampleRate: 22050, samples: new Float32Array([0.5, 0.5]) };
  const lib = new AudioLibrary();
  lib.openBank(
    "signin.trak",
    buildBankBytes({
      singles: [
        { identifier: "click1.wav", audio: toneA },
        { identifier: "bell", audio: toneB },
      ],
    }),
  );
  expect(lib.sound("click1.wav")?.samples[0]).toBeCloseTo(0.25, 2);
  expect(lib.sound("CLICK1.WAV")?.samples[0]).toBeCloseTo(0.25, 2);
  expect(lib.sound("bell")?.samples[0]).toBeCloseTo(0.5, 2);
  expect(lib.sound("bell.wav")?.samples[0]).toBeCloseTo(0.5, 2);
  expect(lib.sound("click1")).toBeNull();
  expect(lib.soundPriorityV4("click1.wav")).toBe(1);
  expect(lib.soundPriorityV4("bell.wav")).toBe(2);
});

test("v5 IMA ADPCM tolerates truncated tables, negative offsets, and skips bad stepIndex without drifting", () => {
  // Block 0 has invalid stepIndex 99 (skipped -> 4 silence samples); block 1 still lands at index 4
  const bad = new Uint8Array(5);
  i16(bad, 0, 1234);
  bad[2] = 99;
  const good = new Uint8Array(5);
  i16(good, 0, -400);
  good[2] = 0;
  const chunk = v5Soun(
    { ima: 1, codec: 2, rate: 22050, blockBytes: 8, totalBytes: 16 },
    [bad, good],
  );
  const decoded = decodeAudioContainer(chunk);
  expect(decoded.samples).toHaveLength(8);
  expect(Array.from(decoded.samples.slice(0, 4))).toEqual([0, 0, 0, 0]);
  expect(decoded.samples[4]).toBe(-400 / 32768);

  // Truncated block table returns empty instead of throwing RangeError
  const trunc = chunk.slice(0, 0x30);
  expect(decodeAudioContainer(trunc).samples).toHaveLength(0);

  // Negative block offset breaks safely instead of throwing RangeError
  const neg = chunk.slice();
  i32(neg, 0x2c, -4);
  expect(decodeAudioContainer(neg).samples).toHaveLength(0);
});
