/**
 * Audio container decoding — port of DFfile::audioDecoder_v40 / _v41 and
 * the AudioBlockInfos bank structure (dfet DFfile.cpp / DFfile.h).
 *
 * Sound container layout: i32 0x00010000 magic, codec flag i16 @0x1A
 * (1 = v40 8-bit, 2 = v41 16-bit), sample rate i32 @28, uncompressed byte
 * size i32 @36, data start offset i32 @44.
 *
 * The way back — {@link encodeAudioContainer}, for the track editor's WAV
 * import — is at the bottom of this file.
 *
 * Only the HEADER is endianness-sensitive. Both codecs read one byte at a time —
 * v40 in int8 space, v41 as a delta/absolute selector — so the compressed stream
 * of a Macintosh chunk is the same stream, and the sound comes out identical
 * once the four header fields are read the right way round.
 */

import { ByteOrder, PC, little } from "./byte-order";

export interface DecodedAudio {
  sampleRate: number;
  /** mono samples in [-1, 1] */
  samples: Float32Array;
}

/** chunk-header fields the reader interprets — and the writer patches */
const MAGIC = 0x00010000;
const OFF_CODEC = 0x1a;
const OFF_RATE = 28;
const OFF_SIZE = 36;
const OFF_DATA_START = 44;
/** the smallest header the writer will synthesize when there is no template */
const MIN_HEADER = 48;

/** v40 codec step tables (256 entries each), as in the original engine */
const STEP_SIZE = new Int8Array(256);
const INDEX_TAB = new Int8Array(256);
for (let i = 0; i < 256; i++) {
  // step: 16 entries each of 0..7, then -8..-1 (sign-extended nibble of i>>4)
  const hi = i >> 4;
  STEP_SIZE[i] = hi < 8 ? hi : hi - 16;
  // index: repeating 0..7, -8..-1 (sign-extended nibble of i&0xf)
  const lo = i & 0x0f;
  INDEX_TAB[i] = lo < 8 ? lo : lo - 16;
}

/**
 * Linearly resample PCM from one rate to another.
 *
 * The game mixes rates INSIDE a single file: the loop chunks of one bank, or
 * the soundtrack segments of one movie, are not all recorded at the same rate,
 * and the split differs per language — `bedrad1.trk`, the bedsit radio, is two
 * chunks of 11025 among thirteen of 22050 in English and nine among fifteen in
 * German. Anything that joins chunks end to end has to bring them to a common
 * rate first, because a buffer can only be played at one: an 11025 chunk left
 * at 22050 plays at double speed, which is what the German radio voice did.
 */
export function resampleTo(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to || samples.length === 0) return samples;
  const ratio = to / from;
  const out = new Float32Array(Math.max(1, Math.round(samples.length * ratio)));
  for (let i = 0; i < out.length; i++) {
    const src = i / ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const f = src - i0;
    out[i] = samples[i0] * (1 - f) + samples[i1] * f;
  }
  return out;
}

/** what a sound container's header says about itself, before decoding it */
export interface AudioChunkHeader {
  /** 1 = v40 (8-bit), otherwise v41 (16-bit) */
  codec: number;
  sampleRate: number;
  /** uncompressed size in bytes: v40 samples are 8-bit, v41 samples 16-bit */
  byteSize: number;
  dataStart: number;
  /** DreamFactory 5 `SOUN` container (`00 00 05 00 "NUOS"`) with a block table at 0x28 */
  v5?: boolean;
  /** DreamFactory 5's IMA ADPCM, which only a v5 `SOUN` chunk can say it is */
  ima?: boolean;
}

/**
 * DreamFactory 5's sound chunk: `00 00 05 00 "NUOS"` — the v5 tag and the
 * fourCC SOUN written backwards — in front of the SAME header v4 has at the SAME
 * offsets (codec 0x1a, rate 0x1c, block uncompressed size 0x20, size 0x24,
 * block count 0x28, block offsets from 0x2c). RedJack.exe's / MDKitchen.exe's
 * streamer (0x46ff40 / 0x4704e9, `wave.c`) decodes three ways off it, a block
 * at a time:
 *
 *   - codec 1: v4's V40 nibble-delta/RLE stream per block, shifted up by 9 bits
 *     into full-range signed 16-bit PCM (`(state - 0x40) << 9`, 0x470538 /
 *     0x470685 / 0x470784);
 *   - codec 2 with the word at 0x18 clear: v4's V41 per block, resetting the
 *     running sample to 0 at each block boundary (0x470bf8);
 *   - codec 2 with it set: IMA ADPCM, which v4 never had (0x470729 / 0x47086c,
 *     the standard 89-step table at 0x4c1618 / 0x4c1648). Each block opens with
 *     a 3-byte header (i16 predictor, u8 step index) followed by low-first
 *     nibbles and emits at most `blockBytes >> 1` samples (the last byte's high
 *     nibble is padding when `blockBytes >> 1` is even).
 */
const V5_MAGIC = 0x00050000;
const V5_SOUN = 0x534f554e;
const OFF_V5_IMA = 0x18;
const OFF_V5_BLOCK_SIZE = 0x20;
const OFF_V5_BLOCKS = 0x28;

/** null when the bytes are not a sound container — the editor's probe */
export function readAudioHeader(
  data: Uint8Array,
  order: ByteOrder = PC,
): AudioChunkHeader | null {
  if (data.length < MIN_HEADER) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const le = little(order);
  const magic = view.getInt32(0, le);
  if (magic === V5_MAGIC && view.getUint32(4, le) === V5_SOUN) {
    return {
      codec: view.getInt16(OFF_CODEC, le),
      sampleRate: view.getInt32(OFF_RATE, le),
      byteSize: view.getInt32(OFF_SIZE, le),
      dataStart: view.getInt32(OFF_DATA_START, le),
      v5: true,
      ima: view.getInt16(OFF_CODEC, le) === 2 && view.getInt16(OFF_V5_IMA, le) !== 0,
    };
  }
  if (magic !== MAGIC) return null;
  return {
    codec: view.getInt16(OFF_CODEC, le),
    sampleRate: view.getInt32(OFF_RATE, le),
    byteSize: view.getInt32(OFF_SIZE, le),
    dataStart: view.getInt32(OFF_DATA_START, le),
  };
}

export function decodeAudioContainer(data: Uint8Array, order: ByteOrder = PC): DecodedAudio {
  const header = readAudioHeader(data, order);
  if (!header) {
    throw new Error("audio container: bad magic");
  }
  const { codec, sampleRate, byteSize, dataStart } = header;
  if (byteSize <= 0) return { sampleRate, samples: new Float32Array(0) };
  if (header.ima) return { sampleRate, samples: decodeIma(data, byteSize >> 1, order) };

  if (codec === 1) {
    return {
      sampleRate,
      samples: header.v5 ? decodeV40V5(data, byteSize, order) : decodeV40(data, dataStart, byteSize),
    };
  }
  return {
    sampleRate,
    samples: header.v5 ? decodeV41V5(data, byteSize >> 1, order) : decodeV41(data, dataStart, byteSize),
  };
}

/**
 * DreamFactory 0 (*Lunicus*, 1994) plays every sample in blocks of this many —
 * a voice line's length, and a sound bank's, is stored as a count of them.
 */
export const V0_BLOCK_SAMPLES = 370;

/**
 * The rate LUNIRES.DLL opens the wave device at (0x1677: mono, 8-bit PCM, 22050
 * Hz). LUNICUS.EXE imports no wave calls of its own; all output goes through it.
 */
export const V0_SAMPLE_RATE = 22050;

/**
 * A DreamFactory 0 sound: a talk file's voice line, or one entry of a sound bank
 * (`citysoun.`, `moonsoun.`).
 *
 * No chunk header at all — no magic, no rate, no codec flag. The container is a
 * u16 count of {@link V0_BLOCK_SAMPLES}-sample blocks and then the v40 stream,
 * so it is Dust's 8-bit codec with the 48-byte header v1 added in front of it
 * not yet invented. A block is about 16.8 ms, and a puppet track keys one
 * frame per two of them ({@link file://./talk-v0.ts}).
 */
export function decodeAudioV0(data: Uint8Array): DecodedAudio {
  if (data.length < 3) throw new Error(`v0 sound: ${data.length} bytes`);
  return { sampleRate: V0_SAMPLE_RATE, samples: decodeV40(data, 2, blocksV0(data) * V0_BLOCK_SAMPLES) };
}

/**
 * A v0 sound's block count, in whichever byte order it was written.
 *
 * Every sound Lunicus itself plays stores it little-endian. Some are
 * big-endian — `00 24` for 36 blocks — with the v40 stream behind them the
 * same: 60 of the 502 frame sounds in *Jump Raven*'s films, and the demo films
 * in both rips' `previews/`, which is what a Macintosh-authored sound put into
 * a PC file looks like. The stream settles it: only one of the two counts
 * lands its last sample on the container's last byte. Little-endian wins when
 * both or neither do.
 */
export function blocksV0(data: Uint8Array): number {
  const le = data[0] | (data[1] << 8);
  const be = (data[0] << 8) | data[1];
  if (le === be) return le;
  const n = v40Samples(data, 2);
  return n !== le * V0_BLOCK_SAMPLES && n === be * V0_BLOCK_SAMPLES ? be : le;
}

/** how many samples a v40 stream from `start` decodes to, or -1 if it does not end on the last byte */
function v40Samples(data: Uint8Array, start: number): number {
  let p = start + 1;
  let n = 1;
  while (p < data.length) {
    const b = data[p++];
    if (!(b & 0x80)) n++;
    else if (!(b & 0x40)) {
      const k = (b & 0x3f) + 1;
      p += k;
      n += 2 * k;
    } else n += (b & 0x3f) + 1;
  }
  return p === data.length ? n : -1;
}

/** wrap to signed 8-bit, the original decoder's arithmetic space */
const i8 = (n: number): number => (n << 24) >> 24;

/** 8-bit codec: literal / step-pair / repeat modes, output centred at 0x40 */
function decodeV40(data: Uint8Array, start: number, byteSize: number): Float32Array {
  const out = new Float32Array(byteSize);
  // decode in int8 space exactly like the original, convert at the end
  const raw = new Int8Array(byteSize + 2); // slack: mode II writes pairs
  let inPos = start;
  let outPos = 0;

  let next = i8(data[inPos++]);
  raw[outPos++] = next + 0x40;
  let prev = next;

  while (outPos < byteSize) {
    next = i8(data[inPos++]);
    if ((next & 0x80) === 0) {
      raw[outPos++] = next + 0x40;
      prev = next;
    } else if ((next & 0x40) === 0) {
      // step-table pairs; low bits encode count-1, like the repeat mode below
      const pairs = (next & 0x3f) + 1;
      for (let i = 0; i < pairs; i++) {
        const b = data[inPos++];
        const step = i8(prev + STEP_SIZE[b]);
        const index = i8(step + INDEX_TAB[b]);
        raw[outPos++] = i8(step + 0x40);
        raw[outPos++] = i8(index + 0x40);
        prev = index;
      }
    } else {
      // repeat previous
      const count = (next & 0x3f) + 1;
      const v = i8(prev + 0x40);
      for (let i = 0; i < count; i++) raw[outPos++] = v;
    }
  }
  // raw holds unsigned-8-style values in int8 space: reinterpret as u8, centre 128
  for (let i = 0; i < byteSize; i++) out[i] = ((raw[i] & 0xff) - 128) / 128;
  return out;
}

/**
 * The v41 alphabet: one byte per sample, the high bit selecting which of the
 * two forms it is. Both scale the low 7 bits read as a two's-complement 7-bit
 * number (0x40 and up being the negative half) — which is what
 * `sign-extend (b << 9) as i16` comes to, delta then shifted down by 4:
 *
 *   0x00..0x7f  delta    — multiples of 32 in [-2048, 2016]
 *   0x80..0xff  absolute — multiples of 512 in [-32768, 32256]
 */
const IMA_STEP = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66,
  73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408,
  449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630,
  9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
];
const IMA_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

const v40V5Sample = (s: number): number => ((((s - 0x40) << 9) << 16) >> 16) / 32768;

/** v5's V40 blocks (MDKitchen.exe 0x4704f7..0x470845): 7-bit stream shifted up by 9 into full i16 range */
function decodeV40V5Block(
  data: Uint8Array,
  start: number,
  end: number,
  out: Float32Array,
  outPos: number,
  limit: number,
): number {
  if (start < 0 || start >= end || end > data.length || outPos >= limit) return outPos;
  let pos = start;
  let n = outPos;
  let state = data[pos++];
  out[n++] = v40V5Sample(state);
  while (n < limit && pos < end) {
    const ctrl = data[pos++];
    if ((ctrl & 0x80) === 0) {
      state = ctrl;
      out[n++] = v40V5Sample(state);
    } else if ((ctrl & 0x40) === 0) {
      const pairs = (ctrl & 0x3f) + 1;
      for (let i = 0; i < pairs && n < limit && pos < end; i++) {
        const b = data[pos++];
        state += STEP_SIZE[b];
        out[n++] = v40V5Sample(state);
        if (n < limit) {
          state += INDEX_TAB[b];
          out[n++] = v40V5Sample(state);
        }
      }
    } else {
      const fillEnd = Math.min(limit, n + (ctrl & 0x3f) + 1);
      out.fill(v40V5Sample(state), n, fillEnd);
      n = fillEnd;
    }
  }
  return n;
}

function decodeV40V5(data: Uint8Array, numSamples: number, order: ByteOrder): Float32Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const le = little(order);
  const blocks = view.getInt32(OFF_V5_BLOCKS, le);
  const blockBytes = view.getInt32(OFF_V5_BLOCK_SIZE, le);
  const out = new Float32Array(numSamples);
  if (blocks <= 0 || OFF_DATA_START + (blocks + 1) * 4 > data.length) {
    const start = view.getInt32(OFF_DATA_START, le);
    const n = decodeV40V5Block(data, start, data.length, out, 0, numSamples);
    return n === numSamples ? out : out.subarray(0, n);
  }
  const blockSamples = blockBytes > 0 ? blockBytes : numSamples;
  let n = 0;
  for (let b = 0; b < blocks && n < numSamples; b++) {
    const start = view.getInt32(OFF_DATA_START + b * 4, le);
    const end = Math.min(data.length, view.getInt32(OFF_DATA_START + (b + 1) * 4, le));
    const limit = Math.min(numSamples, n + blockSamples);
    n = decodeV40V5Block(data, start, end, out, n, limit);
  }
  return n === numSamples ? out : out.subarray(0, n);
}

/** v5's V41 blocks (MDKitchen.exe 0x470be8..0x470ce0): running sample resets to 0 at each block */
function decodeV41V5(data: Uint8Array, numSamples: number, order: ByteOrder): Float32Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const le = little(order);
  const blocks = view.getInt32(OFF_V5_BLOCKS, le);
  const blockBytes = view.getInt32(OFF_V5_BLOCK_SIZE, le);
  if (blocks <= 0 || OFF_DATA_START + (blocks + 1) * 4 > data.length) {
    return decodeV41(data, view.getInt32(OFF_DATA_START, le), numSamples * 2);
  }
  const blockSamples = blockBytes > 0 ? blockBytes >> 1 : numSamples;
  const out = new Float32Array(numSamples);
  let n = 0;
  for (let b = 0; b < blocks && n < numSamples; b++) {
    const start = view.getInt32(OFF_DATA_START + b * 4, le);
    const end = Math.min(data.length, view.getInt32(OFF_DATA_START + (b + 1) * 4, le));
    const limit = Math.min(numSamples, n + blockSamples);
    if (start < 0 || start >= end) {
      n = limit;
      continue;
    }
    let current = 0;
    for (let pos = start; pos < end && n < limit; pos++) {
      const byte = data[pos];
      current = (byte & 0x80) === 0 ? ((current + v41Delta(byte)) << 16) >> 16 : v41Absolute(byte);
      out[n++] = current / 32768;
    }
  }
  return n === numSamples ? out : out.subarray(0, n);
}

function decodeImaBlock(
  data: Uint8Array,
  view: DataView,
  le: boolean,
  start: number,
  end: number,
  out: Float32Array,
  outPos: number,
  limit: number,
): number {
  let pred = view.getInt16(start, le);
  const rawIndex = data[start + 2];
  // Invalid step index skips the block, leaving silence for its slot so later
  // blocks stay aligned (MDKitchen.exe 0x4708af / 0x470a5e / 0x472913).
  if (rawIndex > 88) return limit;
  let index = rawIndex;
  let n = outPos;
  out[n++] = pred / 32768;
  const nibble = (code: number): void => {
    const step = IMA_STEP[index];
    let diff = step >> 3;
    if (code & 4) diff += step;
    if (code & 2) diff += step >> 1;
    if (code & 1) diff += step >> 2;
    pred = Math.max(-32768, Math.min(32767, code & 8 ? pred - diff : pred + diff));
    index = Math.min(88, Math.max(0, index + IMA_INDEX[code]));
    out[n++] = pred / 32768;
  };
  for (let at = start + 3; at < end && n < limit; at++) {
    nibble(data[at] & 0xf);
    if (n < limit) nibble(data[at] >> 4);
  }
  return n;
}

/** v5's IMA ADPCM blocks, as RedJack.exe 0x470729 / MDKitchen.exe 0x47086c..0x472a40 decode them */
function decodeIma(data: Uint8Array, numSamples: number, order: ByteOrder): Float32Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const le = little(order);
  const blocks = view.getInt32(OFF_V5_BLOCKS, le);
  if (blocks <= 0 || OFF_DATA_START + (blocks + 1) * 4 > data.length) return new Float32Array(0);
  const blockBytes = view.getInt32(OFF_V5_BLOCK_SIZE, le);
  // Each block emits at most blockBytes >> 1 samples (1 initial predictor + blockSamples - 1
  // nibbles; the final byte's high nibble is unused padding when blockSamples is even).
  // Synthetic 1-block fixtures that omit +0x20 fall back to numSamples.
  const blockSamples = blockBytes > 0 ? blockBytes >> 1 : numSamples;
  const out = new Float32Array(numSamples);
  let n = 0;
  for (let b = 0; b < blocks && n < numSamples; b++) {
    const at = view.getInt32(OFF_DATA_START + b * 4, le);
    const end = Math.min(data.length, view.getInt32(OFF_DATA_START + (b + 1) * 4, le));
    const limit = Math.min(numSamples, n + blockSamples);
    if (at < 0 || at + 3 > end) break;
    n = decodeImaBlock(data, view, le, at, end, out, n, limit);
  }
  return n === numSamples ? out : out.subarray(0, n);
}

const v41Delta = (b: number): number => (b < 0x40 ? b : b - 0x80) * 32;
const v41Absolute = (b: number): number => {
  const n = b & 0x7f;
  return (n < 0x40 ? n : n - 0x80) * 512;
};

/** 16-bit codec: high bit selects delta vs absolute, 9-bit shifted */
function decodeV41(data: Uint8Array, start: number, byteSize: number): Float32Array {
  const numSamples = byteSize >> 1;
  const out = new Float32Array(numSamples);
  let current = 0;
  for (let i = 0; i < numSamples; i++) {
    const b = data[start + i];
    // the sum wraps as an i16, as the original decoder's register did
    current = (b & 0x80) === 0 ? ((current + v41Delta(b)) << 16) >> 16 : v41Absolute(b);
    out[i] = current / 32768;
  }
  return out;
}

/**
 * Encode samples with the v41 codec: for each sample take the closer of the
 * nearest reachable delta and the nearest absolute value, which is what makes
 * this lossy — a waveform is tracked in steps of 32 (of 32768) and re-anchored
 * whenever a jump outruns them. `current` is kept inside the i16 range the
 * decoder wraps at, so a loud passage never wraps to the opposite rail.
 */
export function encodeV41(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length);
  let current = 0;
  for (let i = 0; i < samples.length; i++) {
    const target = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768)));

    // nearest delta: rounding can overshoot the i16 rails by up to 16, and the
    // decoder would wrap there, so step back one notch when it does
    let d = Math.max(-0x40, Math.min(0x3f, Math.round((target - current) / 32)));
    while (d !== 0 && (current + d * 32 > 32767 || current + d * 32 < -32768)) d -= Math.sign(d);
    const viaDelta = current + d * 32;

    // nearest absolute
    const a = Math.max(-0x40, Math.min(0x3f, Math.round(target / 512)));
    const viaAbsolute = a * 512;

    if (Math.abs(viaDelta - target) <= Math.abs(viaAbsolute - target)) {
      out[i] = d & 0x7f;
      current = viaDelta;
    } else {
      out[i] = 0x80 | (a & 0x7f);
      current = viaAbsolute;
    }
  }
  return out;
}

/**
 * Pack decoded samples back into a sound container — the import path of the
 * track editor (editors/tracks.html). Always writes the v41 codec (the v40 literal
 * mode reaches only half the sample range, so it is a decoder-only format
 * here); a bank may mix codecs, since the flag is per chunk.
 *
 * `template` is the container being replaced: its header is kept verbatim
 * apart from the fields this format layer knows — codec, sample rate,
 * uncompressed size — so whatever else a shipped header carries survives the
 * round trip. A header i32 that held the OLD compressed length is rewritten to
 * the new one: which field that is (if any) isn't known, but a stale length is
 * the one wrong answer we can rule out. Without a template a minimal 48-byte
 * header is synthesized.
 */
export function encodeAudioContainer(audio: DecodedAudio, template?: Uint8Array): Uint8Array {
  const payload = encodeV41(audio.samples);

  let header: Uint8Array;
  let oldPayloadLength = -1;
  const templateStart =
    template && template.length >= MIN_HEADER
      ? new DataView(template.buffer, template.byteOffset, template.byteLength).getInt32(
          OFF_DATA_START,
          true,
        )
      : -1;
  if (template && templateStart >= MIN_HEADER && templateStart <= template.length) {
    header = template.slice(0, templateStart);
    oldPayloadLength = template.length - templateStart;
  } else {
    header = new Uint8Array(MIN_HEADER);
  }

  const out = new Uint8Array(header.length + payload.length);
  out.set(header);
  out.set(payload, header.length);
  const view = new DataView(out.buffer);
  if (oldPayloadLength > 0) {
    // the i32 header slots that don't overlap a field we interpret
    for (const off of [4, 8, 12, 16, 20, 32, 40]) {
      if (view.getInt32(off, true) === oldPayloadLength) view.setInt32(off, payload.length, true);
    }
  }
  view.setInt32(0, MAGIC, true);
  view.setInt16(OFF_CODEC, 2, true);
  view.setInt32(OFF_RATE, Math.round(audio.sampleRate), true);
  view.setInt32(OFF_SIZE, audio.samples.length * 2, true);
  view.setInt32(OFF_DATA_START, header.length, true);
  return out;
}
