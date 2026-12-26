/**
 * The container numbers a file has freed, and what a wrong reading of them costs.
 *
 *   npx vitest run engine/tests/container-free-list.ts
 *
 * The header's word at +0x18 is how many numbers are free and the one at +0x1c
 * the last one freed; each free number's slot in the position table holds the
 * next (DFFileHeader.free, read out of MDKitchen.exe 0x48f0a0 and 0x48ee90). It
 * was read here as a file TYPE with one or two gaps beside each other, which is
 * the same thing on a file whose freed numbers happen to be neighbours and not
 * otherwise: `dic.shop` of My Disney Kitchen frees 6 and 8, so #7, a sprite, was
 * dropped and #6 was read out of the file header.
 *
 * The fixtures delete containers the way the engine does, on the bytes. The last
 * test asks the rips, and skips LOUDLY when none is present.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { ContainerBuilder } from "@dreamfactory/engine/df/build";
import { readContainerFile, writeContainerFile } from "@dreamfactory/engine/df/container";

/** a file of `n` containers, each holding its own number */
function numbered(n: number): Uint8Array {
  const b = new ContainerBuilder();
  for (let i = 0; i < n; i++) new DataView(b.reserve(4).data.buffer).setUint32(0, i, true);
  return b.bytes();
}

/** delete container `n`, as MDKitchen.exe 0x48f0a0 does it to the header and the table */
function free(bytes: Uint8Array, n: number): void {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  v.setUint32(1024 + n * 4, v.getUint32(28, true), true); // the slot takes the old first
  v.setUint32(28, n, true); // n is the first now
  v.setUint32(24, v.getUint32(24, true) + 1, true);
}

/** which numbers have nothing behind them, and that every other one kept its bytes */
function gapsOf(bytes: Uint8Array): number[] {
  const { containers } = readContainerFile(bytes);
  containers.forEach((c, i) => {
    if (c.gap) return;
    expect([c.id, new DataView(c.data.buffer, c.data.byteOffset).getUint32(0, true)]).toEqual([i, i]);
  });
  return containers.flatMap((c, i) => (c.gap ? [i] : []));
}

test("two freed numbers that are not neighbours: the container between them is read", () => {
  // dic.shop, and eight more of the recipe cards: 12 containers, 6 freed, then 8
  const bytes = numbered(12);
  free(bytes, 6);
  free(bytes, 8);
  expect(gapsOf(bytes)).toEqual([6, 8]);
  expect(readContainerFile(bytes).header.free).toEqual([8, 6]);
});

test("any number of freed numbers, in the order they were freed", () => {
  // bpb.shop's twelve, which were not freed in counting order
  const order = [8, 6, 12, 7, 9, 13, 18, 17, 20, 24, 25, 26];
  const bytes = numbered(30);
  for (const n of order) free(bytes, n);
  expect(gapsOf(bytes)).toEqual([...order].sort((a, b) => a - b));
  expect(readContainerFile(bytes).header.free).toEqual([...order].reverse());
});

test("a free number past 1024 is not a place in the file", () => {
  // slot 1070 holds 1050, which is past the header; only the list says it is not an offset
  const bytes = numbered(1100);
  free(bytes, 1050);
  free(bytes, 1070);
  expect(gapsOf(bytes)).toEqual([1050, 1070]);
});

test("a list that lies stops: at 0, at a number it has been to, and off the end", () => {
  const header = (bytes: Uint8Array, count: number, first: number): number[] => {
    const v = new DataView(bytes.buffer);
    v.setUint32(24, count, true);
    v.setUint32(28, first, true);
    return readContainerFile(bytes).header.free;
  };
  // container 0 is the format's own header: never free, whatever the count says
  expect(header(numbered(4), 3, 0)).toEqual([]);
  const loop = numbered(6);
  free(loop, 2);
  free(loop, 4);
  new DataView(loop.buffer).setUint32(1024 + 2 * 4, 4, true); // 4 -> 2 -> 4 -> ...
  expect(header(loop, 1e9, 4)).toEqual([4, 2]);
  expect(header(numbered(4), 1, 99)).toEqual([]);
});

test("writing a file back keeps its free list, so the engine can still take from it", () => {
  const bytes = numbered(12);
  free(bytes, 3);
  free(bytes, 9);
  free(bytes, 5);
  const out = writeContainerFile(readContainerFile(bytes));
  expect(gapsOf(out)).toEqual([3, 5, 9]);
  const v = new DataView(out.buffer);
  expect([v.getUint32(24, true), v.getUint32(28, true)]).toEqual([3, 5]);
  expect([5, 9, 3].map((n) => v.getUint32(1024 + n * 4, true))).toEqual([9, 3, 0]);
  expect(writeContainerFile(readContainerFile(out))).toEqual(out);
});

test("a v5 disc repack keeps the reserved table and aligns records, including a grown payload", () => {
  const bytes = new Uint8Array(4096);
  bytes.set(numbered(6));
  free(bytes, 1);
  free(bytes, 4);
  bytes.set(new TextEncoder().encode("POHSDP5D"), 32);
  const h = new DataView(bytes.buffer);
  h.setUint32(4, bytes.length, true);
  h.setUint32(8, 64, true); // one hole in the old physical layout
  h.setUint32(12, 1, true);
  h.setUint32(16, 256, true);
  h.setUint32(512, 2560, true);
  h.setUint32(516, 64, true);
  h.setUint32(520, 42, true); // outside the active extent list
  const file = readContainerFile(bytes);
  file.containers[2].data = new Uint8Array(57); // 65 bytes with the record header
  file.containers[2].data[0] = 2;

  const out = writeContainerFile(file);
  const v = new DataView(out.buffer);
  const field = (off: number) => v.getUint32(off, true);
  expect(out).toHaveLength(2368);
  expect([4, 8, 12, 16, 20, 24, 28].map(field)).toEqual([2368, 0, 0, 256, 6, 2, 4]);
  expect([512, 516, 520].map(field)).toEqual([0, 0, 42]);
  expect([0, 1, 2, 3, 4, 5].map((n) => field(1024 + 4 * n))).toEqual([2048, 0, 2112, 2240, 1, 2304]);
  expect(field(2116)).toBe(57);
  expect(gapsOf(out)).toEqual([1, 4]);
  expect(writeContainerFile(readContainerFile(out))).toEqual(out);
  expect(h.getUint32(512, true)).toBe(2560);
});

test("v5 table growth rounds up by 128 slots, leaving the generic layout unchanged for other tags", () => {
  for (const tag of ["KARTTS5D", "EVOMEM5D", "GATSPF5D", "TOOBTR5D", "EVASTR5D", "POHS    "]) {
    const bytes = numbered(129);
    const v = new DataView(bytes.buffer);
    v.setUint32(16, 128, true);
    bytes.set(new TextEncoder().encode(tag), 32);
    const out = writeContainerFile(readContainerFile(bytes));
    if (tag === "EVASTR5D" || tag === "POHS    ") {
      expect(out).toEqual(bytes);
    } else {
      const saved = new DataView(out.buffer);
      expect(saved.getUint32(16, true)).toBe(256);
      expect(saved.getUint32(1024, true)).toBe(2048);
      expect(gapsOf(out)).toEqual([]);
    }
  }
});

test("a slot of 0 that no list names is a gap too, as the builder writes one", () => {
  const b = new ContainerBuilder();
  b.reserve(4);
  b.gap();
  b.reserve(4);
  const file = readContainerFile(b.bytes());
  expect(file.containers.map((c) => c.gap ?? false)).toEqual([false, true, false]);
  expect(file.header.free).toEqual([]);
});

// --- the shipped files ------------------------------------------------------

const RIPS = ["taoot", "dust", "timelapse", "skullcracker", "redjack", "lunicus", "jumpraven"]
  .map((pkg) => fileURLToPath(new URL(`../../${pkg}/gamefiles`, import.meta.url)))
  .filter(existsSync);

function* walk(dir: string): Generator<string> {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

/** how many numbers a container file says it has freed, or 0 for any other file */
function freedCount(path: string): number {
  const head = Buffer.alloc(32);
  const fd = openSync(path, "r");
  try {
    if (readSync(fd, head, 0, 32, 0) < 32 || head.readUInt32LE(0) !== 0x00010000) return 0;
  } finally {
    closeSync(fd);
  }
  return head.readUInt32LE(4) === statSync(path).size ? head.readUInt32LE(24) : 0;
}

test("every file in the rips: the list is as long as the header says", () => {
  if (!RIPS.length) {
    console.warn("no rip present — skipping the shipped files");
    return;
  }
  const wrong: string[] = [];
  for (const rip of RIPS) {
    for (const p of walk(rip)) {
      const count = freedCount(p);
      if (!count) continue;
      const got = readContainerFile(new Uint8Array(readFileSync(p))).header.free.length;
      if (got !== count) wrong.push(`${p}: ${got} of ${count}`);
    }
  }
  expect(wrong).toEqual([]);
});
